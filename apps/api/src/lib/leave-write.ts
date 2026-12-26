import type { CheckinAttendanceRow } from './checkin-attendance';
import type { Queryable } from './identity-sql';
import { leavesConflict, toLeaveWindow, type LeaveWindow } from './leave-covers-session';

/**
 * 請假單的寫入：**取鎖 → 查重疊 → 寫入**，全在同一條 pg 連線、同一筆交易裡（#1957）。呼叫端用 `withTx` 包。
 *
 * **為什麼**：原本是「先用 supabase-js 查有沒有重疊，沒有才 insert」—— 兩支 REST 各自一個連線一個交易，
 * 兩個請求同時進來都會查到「沒有」，於是同一個學生同一段時間有兩張假（連點、網路重送、批次請假都會踩到）。
 *
 * **為什麼不是 DB 排除約束**（#1957 計畫席裁定 B）：「重疊」的判準是業務規則（`leavesConflict`，
 * #1114 裁定 4）—— 同一天不同堂的兩張綁定假合法、綁定假的外框跟整天假重疊但整天落在空檔也合法，
 * `daterange &&` 表達不了，硬上會擋掉合法的請假。
 *
 * 鎖是 `pg_advisory_xact_lock`，鍵＝org＋學生：同一個學生的請假排隊，別的學生不受影響；交易結束自動放。
 * 管理端的寫入路徑（POST、PATCH、DELETE）都取鎖 —— 截短、銷假造不出新的重疊，但它們也在同一筆交易裡
 * 改出勤（#2237），排隊才不會跟同一個學生的另一張假交錯寫 on_leave。
 *
 * **出勤連動的寫入也在這筆交易裡**（#2237）：原本 COMMIT 之後才同步，同步失敗回 500 但假已經在，
 * 重送撞 409、出勤永遠沒蓋到。「蓋到哪幾堂」在交易**外**用 PostgREST 算（只讀），交易裡只執行
 * `writeLeaveAttendance`／`revertLeaveAttendance`。通知、稽核仍在 COMMIT 之後（交易裡不做對外 I/O）。
 */

export async function lockStudentLeaves(
  db: Queryable,
  orgId: string,
  studentId: string,
): Promise<void> {
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended('leave:' || $1::text || ':' || $2::text, 0))",
    [orgId, studentId],
  );
}

/**
 * 跟 `routes/leaves.ts` 的 `findConflictingLeave`（REST）**同一組候選、同一支判準**：
 * SQL 只撈「區間有交集」的候選（必要條件），細分交給 `leavesConflict`。
 * 列的形狀照 REST 的 `LEAVE_WINDOW_COLUMNS`，所以 `toLeaveWindow` 兩邊共用。
 */
export async function findConflictingLeaveViaSql(
  db: Queryable,
  orgId: string,
  studentId: string,
  next: LeaveWindow,
  excludeId?: string,
): Promise<{ start_date: string; end_date: string } | null> {
  const { rows } = await db.query(
    `select l.id, l.start_date::text as start_date, l.end_date::text as end_date,
            l.start_time::text as start_time, l.end_time::text as end_time,
            coalesce(
              (select json_agg(json_build_object(
                        'session_id', ls.session_id,
                        'sessions', case when s.id is null then null
                                         else json_build_object('session_date', s.session_date::text) end))
                 from public.leave_request_sessions ls
                 left join public.sessions s on s.id = ls.session_id
                where ls.leave_request_id = l.id),
              '[]'::json) as leave_request_sessions
       from public.leave_requests l
      where l.org_id = $1::uuid and l.student_id = $2::uuid
        and ($3::uuid is null or l.id <> $3::uuid)
        and l.start_date <= $4::date and l.end_date >= $5::date`,
    [orgId, studentId, excludeId ?? null, next.endDate, next.startDate],
  );
  const hit = (rows as Array<Record<string, unknown>>).find((row) =>
    leavesConflict(toLeaveWindow(row), next),
  );
  return hit
    ? { start_date: hit['start_date'] as string, end_date: hit['end_date'] as string }
    : null;
}

/**
 * 回應用的列：照 REST 的 `*, leave_request_sessions(...), students(name), ba_user!submitted_by(name)`
 * （日期時間在 SQL 裡就轉成字串；pg 會把 date 變成 JS `Date`）。綁定堂次是寫入前的快照 —— 同一筆交易裡呼叫端再改綁定的話，用它自己知道的那份
 */
const LEAVE_ROW_JSON = `to_jsonb(l)
  || jsonb_build_object(
       'students', (select jsonb_build_object('name', st.name) from public.students st where st.id = l.student_id),
       'ba_user', (select jsonb_build_object('name', u.name) from public.ba_user u where u.id = l.submitted_by),
       'leave_request_sessions', coalesce(
         (select jsonb_agg(jsonb_build_object(
                   'session_id', ls.session_id,
                   'sessions', jsonb_build_object('session_date', s.session_date::text)))
            from public.leave_request_sessions ls
            left join public.sessions s on s.id = ls.session_id
           where ls.leave_request_id = l.id),
         '[]'::jsonb))`;

export interface NewLeave {
  readonly orgId: string;
  readonly studentId: string;
  readonly window: LeaveWindow;
  readonly reason: string | null;
  readonly userId: string;
  /** 誰送的：管理端 `admin`、家長端 `parent`（#1970） */
  readonly role: 'admin' | 'parent';
}

/** 新增一張假（含綁定堂次）。回傳 REST 形狀的列 */
export async function insertLeave(db: Queryable, p: NewLeave): Promise<Record<string, unknown>> {
  const { rows } = await db.query(
    `with l as (
       insert into public.leave_requests
         (org_id, student_id, start_date, end_date, start_time, end_time, reason, submitted_by, submitted_by_role)
       values ($1::uuid, $2::uuid, $3::date, $4::date, $5::time, $6::time, $7, $8, $9)
       returning *)
     select ${LEAVE_ROW_JSON} as row from l`,
    [
      p.orgId,
      p.studentId,
      p.window.startDate,
      p.window.endDate,
      p.window.startTime,
      p.window.endTime,
      p.reason,
      p.userId,
      p.role,
    ],
  );
  const row = (rows[0] as { row: Record<string, unknown> }).row;
  await bindSessions(
    db,
    p.orgId,
    row['id'] as string,
    p.window.boundSessions.map((b) => b.sessionId),
  );
  return row;
}

export async function bindSessions(
  db: Queryable,
  orgId: string,
  leaveId: string,
  sessionIds: readonly string[],
): Promise<void> {
  if (sessionIds.length === 0) return;
  await db.query(
    `insert into public.leave_request_sessions (leave_request_id, session_id, org_id)
     select $1::uuid, s, $2::uuid from unnest($3::uuid[]) s`,
    [leaveId, orgId, [...sessionIds]],
  );
}

export async function unbindSessions(
  db: Queryable,
  orgId: string,
  leaveId: string,
  sessionIds: readonly string[],
): Promise<void> {
  if (sessionIds.length === 0) return;
  await db.query(
    `delete from public.leave_request_sessions
      where org_id = $1::uuid and leave_request_id = $2::uuid and session_id = any($3::uuid[])`,
    [orgId, leaveId, [...sessionIds]],
  );
}

/** PATCH 可以改的欄位（白名單：SQL 欄名不吃外部字串） */
const UPDATABLE = ['start_date', 'end_date', 'start_time', 'end_time', 'reason'] as const;
const CAST: Record<(typeof UPDATABLE)[number], string> = {
  start_date: '::date',
  end_date: '::date',
  start_time: '::time',
  end_time: '::time',
  reason: '',
};

/** 改一張假；找不到（別的請求先刪了）回 null。回傳 REST 形狀的列，含綁定堂次 */
export async function updateLeave(
  db: Queryable,
  orgId: string,
  leaveId: string,
  updates: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown> | null> {
  const cols = UPDATABLE.filter((col) => col in updates);
  const values: unknown[] = [orgId, leaveId];
  const sets = cols.map((col) => {
    values.push(updates[col] ?? null);
    return `${col} = $${values.length}${CAST[col]}`;
  });
  // updated_at 由既有的 leave_requests_updated_at trigger 寫
  if (sets.length === 0) throw new Error('updateLeave：沒有要改的欄位');
  const { rows } = await db.query(
    `with l as (
       update public.leave_requests set ${sets.join(', ')}
        where org_id = $1::uuid and id = $2::uuid
       returning *)
     select ${LEAVE_ROW_JSON} as row from l`,
    values,
  );
  return (rows[0] as { row: Record<string, unknown> } | undefined)?.row ?? null;
}

/**
 * 把這張假蓋到的課堂寫成 `on_leave`（#2237，跟請假同一筆交易）。`eventIds` 由呼叫端在交易外算好
 * （`routes/leaves.ts` 的 `planLeaveAttendance`）。覆蓋既有紀錄是業務規則允許的，理由見那支的註解。
 *
 * **蓋掉的原值記在 `replaced_*`**（#3228），撤假時還原。本來就是 `on_leave` 的那筆保留第一次記的原值。
 */
export async function writeLeaveAttendance(
  db: Queryable,
  p: { orgId: string; studentId: string; recordedBy: string; eventIds: readonly string[] },
): Promise<void> {
  if (p.eventIds.length === 0) return;
  await db.query(
    `insert into public.attendance_records as r
       (org_id, event_id, student_id, status, recorded_by, recorded_by_role)
     select $1::uuid, e, $2::uuid, 'on_leave', $3, 'system' from unnest($4::uuid[]) e
     on conflict (event_id, student_id) do update
       set status = excluded.status, recorded_by = excluded.recorded_by,
           recorded_by_role = excluded.recorded_by_role,
           replaced_status = case when r.status = 'on_leave' then r.replaced_status else r.status end,
           replaced_by = case when r.status = 'on_leave' then r.replaced_by else r.recorded_by end,
           replaced_by_role =
             case when r.status = 'on_leave' then r.replaced_by_role else r.recorded_by_role end
       where r.org_id = $1::uuid`,
    [p.orgId, p.studentId, p.recordedBy, [...p.eventIds]],
  );
}

/**
 * 撤銷這張假寫下的 `on_leave`（#2237，跟請假同一筆交易），回傳動了幾筆。`recordIds` 在交易外算好；
 * 「還是 `on_leave`」在這裡再判一次 —— 算完到寫之間有人把他改成有來的話，那一筆維持不動。
 *
 * 請假前有紀錄的還原成原值，沒有的刪掉（#3228）。點過名的堂也一樣：假沒了，`on_leave` 就沒有依據。
 */
export async function revertLeaveAttendance(
  db: Queryable,
  orgId: string,
  studentId: string,
  recordIds: readonly string[],
): Promise<number> {
  if (recordIds.length === 0) return 0;
  const { rows } = await db.query(
    `with restored as (
       update public.attendance_records r
          set status = r.replaced_status, recorded_by = r.replaced_by,
              recorded_by_role = r.replaced_by_role,
              replaced_status = null, replaced_by = null, replaced_by_role = null
        where r.org_id = $1::uuid and r.student_id = $2::uuid and r.status = 'on_leave'
          and r.id = any($3::uuid[]) and r.replaced_status is not null
       returning r.id),
     cleared as (
       delete from public.attendance_records r
        where r.org_id = $1::uuid and r.student_id = $2::uuid and r.status = 'on_leave'
          and r.id = any($3::uuid[]) and r.replaced_status is null
       returning r.id)
     select id from restored union all select id from cleared`,
    [orgId, studentId, [...recordIds]],
  );
  return rows.length;
}

/**
 * 撤假後，當天有到班卡的堂寫回出席（#3256，跟請假同一筆交易）。先請假、後來才刷卡的堂沒有原值可還原，
 * 不補的話人到了卻沒有出席、也不扣堂。`rows` 由 `planAttendanceFromCards` 在交易外算好；只補沒有的。
 */
export async function restoreCheckinAttendance(
  db: Queryable,
  rows: readonly CheckinAttendanceRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await db.query(
    `insert into public.attendance_records
       (org_id, event_id, student_id, status, recorded_by, recorded_by_role)
     select r.org_id, r.event_id, r.student_id, r.status, r.recorded_by, r.recorded_by_role
       from jsonb_to_recordset($1::jsonb) as r(
         org_id uuid, event_id uuid, student_id uuid, status public.attendance_status,
         recorded_by text, recorded_by_role text)
     on conflict (event_id, student_id) do nothing`,
    [JSON.stringify(rows)],
  );
}

/** 整張刪掉（綁定列 ON DELETE CASCADE） */
export async function deleteLeave(db: Queryable, orgId: string, leaveId: string): Promise<void> {
  await db.query(`delete from public.leave_requests where org_id = $1::uuid and id = $2::uuid`, [
    orgId,
    leaveId,
  ]);
}
