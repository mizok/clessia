import { DAILY_SESSION_SQL } from './attendance-mode';
import { CARD_ON_DAY_SQL, SESSION_ENDED_SQL } from './card-days';
import type { Queryable } from './identity-sql';
import { leaveCoversSession } from './leave-covers-session';
import {
  afterClassEndSql,
  leftBeforeMakeup,
  SESSION_START_SQL,
  studentLeaves,
} from './makeup-leave';
import { remainingSessions, type AttendanceStatus } from './session-pack';
import {
  COVERS_SESSION_SQL,
  ENROLLED_ON_SESSION_SQL,
  ENROLLED_STATUS_SQL,
  LEFT_WITH_CLASS_SQL,
  ORIGINAL_DAY_SQL,
  studentPausedSql,
} from './session-roster';

/**
 * `s` 這堂不是這個學生（`$3`，機構 `$1`）的試聽（R35，#3231）：以試聽身分上的堂（`trial_sessions`，
 * 申請已排定或已完成，同 `lib/trial-roster.ts`）不扣堂，之後報名同一班也不回頭扣。
 * 不能用報名開始日分 —— 可以試聽當天就報名。有紀錄、沒紀錄的兩支都要帶
 */
const NOT_OWN_TRIAL_SQL = `not exists (
  select 1
    from public.trial_sessions ts
    join public.trial_requests tr on tr.id = ts.trial_request_id
   where ts.session_id = s.id
     and tr.org_id = $1::uuid
     and tr.student_id = $3::uuid
     and tr.status in ('scheduled', 'completed'))`;

interface PackScope {
  readonly orgId: string;
  readonly classId: string;
  readonly studentId: string;
  /** 替哪一筆報名數：同一班退掉又重報的有兩筆，一堂只扣一筆（#3471） */
  readonly enrollmentId: string;
  /** 改成堂數制的起算日（#3373）：之前照月繳或期繳上的課不扣堂。null＝從頭算 */
  readonly since: string | null;
  /** 只算到這天；`before` 有給時，那天只算這時刻之前開始的課（退班，#3300） */
  readonly until?: { readonly date: string; readonly before: string | null };
}

/**
 * 剩餘堂數從哪天以後的課開始扣（`PackScope.since`，#3503）；null＝從頭算。`asOf`＝算到哪天（今天，退班是最後上課日）。
 * 還在用的那包，收掉了（含排定改走、還沒到那天）看它自己記的 `counts_from`，沒收掉看報名的 `billing_from`。
 * 數剩幾堂的都走這支，而且包也要用同一個條件挑：`closed_on is null or closed_on > asOf`。
 */
export async function packSince(
  db: Queryable,
  p: { readonly orgId: string; readonly enrollmentId: string; readonly asOf: string },
): Promise<string | null> {
  const { rows } = await db.query(
    `select (case when p.closed_on is not null then p.counts_from
                  when e.billing_mode = 'session_pack' then e.billing_from end)::text as since
       from public.enrollments e
       left join lateral (
         select sp.closed_on, sp.counts_from from public.session_packs sp
          where sp.org_id = e.org_id and sp.enrollment_id = e.id
            and (sp.closed_on is null or sp.closed_on > $3::date)
          order by sp.purchased_at, sp.created_at, sp.id limit 1) p on true
      where e.org_id = $1::uuid and e.id = $2::uuid`,
    [p.orgId, p.enrollmentId, p.asOf],
  );
  return (rows[0] as { since: string | null } | undefined)?.since ?? null;
}

/**
 * `s` 這堂算在這筆報名（`e`）：他跟著班結束、原本那天在他的報名期間（#3471 定案甲，跟 `payableSessions` 同一條）。
 * 例外：上課那一刻，財務在班結束名單上的決定全是少收（剩的堂已經收回），那堂不再扣它。
 * 有一張是照收、或還沒處理，就還扣舊的。用上課當時有效的決定判，之後改決定不會讓上過的課跳包
 */
const OLD_KEEPS_SQL = `(${LEFT_WITH_CLASS_SQL}
  and ${ORIGINAL_DAY_SQL} between e.effective_from and e.effective_to
  and not coalesce((
    select bool_and(exists (select 1 from public.invoice_items ri
                             where ri.refund_action_id = ra.id and ri.amount < 0))
      from public.refund_actions ra
      join public.enrollment_end_snapshots rx on rx.enrollment_id = e.id and ra.created_at >= rx.created_at
     where ra.enrollment_id = e.id and ra.reason = 'class_end_settle'
       and ra.created_at <= ${SESSION_START_SQL}
       and (ra.revoked_at is null or ra.revoked_at > ${SESSION_START_SQL})
       and exists (select 1 from public.invoice_items pi join public.session_packs rp on rp.invoice_item_id = pi.id
                    where pi.invoice_id = ra.invoice_id and rp.enrollment_id = e.id)), false))`;

/**
 * `s` 這堂是別筆報名的（`$7`＝這筆）：先看 `OLD_KEEPS_SQL`，沒有的算那天有效的那筆；都有的算先報名的。
 * 班結束後靠名單才算到的，排在報名期間真的蓋到那天的後面（2/8 調到 2/10 有勾他，扣新的）。兩筆都沒蓋到的照舊算。
 * 待繳費的也認：繳費前「有來」照扣，不認的話舊的那包也會扣
 */
const enrollmentRank = `(case when ${OLD_KEEPS_SQL} then 3
  when not ${COVERS_SESSION_SQL} then 0
  when e.effective_to is null or s.session_date <= e.effective_to then 2 else 1 end)`;
const OTHER_ENROLLMENT_SQL = `exists (
  select 1 from (
    select ${enrollmentRank} as rank, e.effective_from, e.created_at, e.id from public.enrollments e
     where e.class_id = s.class_id and e.student_id = $3::uuid and e.id <> $7::uuid
       and (e.status = 'pending_payment' or (${ENROLLED_STATUS_SQL}))) o
    join (select ${enrollmentRank} as rank, e.effective_from, e.created_at, e.id
            from public.enrollments e where e.id = $7::uuid) own on o.rank > own.rank
      or (o.rank = own.rank and o.rank > 0
          and (o.effective_from, o.created_at, o.id) < (own.effective_from, own.created_at, own.id)))`;

/** `s` 這堂在要算的範圍裡。有紀錄、沒紀錄的兩支都要帶 */
const IN_SCOPE_SQL = `($6::date is null or s.session_date >= $6::date)
  and ($4::date is null or s.session_date < $4::date
  or (s.session_date = $4::date and ($5::time is null or s.start_time < $5::time)))
  and not ${OTHER_ENROLLMENT_SQL}`;
const scopeParams = (p: PackScope) => [
  p.orgId,
  p.classId,
  p.studentId,
  p.until?.date ?? null,
  p.until?.before ?? null,
  p.since,
  p.enrollmentId,
];

/**
 * 堂數帳「這個學生在這個班、沒停課的課堂上有哪些出勤」，改走 pg（#1928）。
 *
 * 原本兩步：先撈這個班**歷來所有**沒停課課堂的 event_id，再 `.in('event_id', 那一串)` 撈出勤。
 * 班開越久清單越長 → 414 → 錯誤被吞 → 已扣 0、剩餘＝已購；超過 1000 堂還會被 `max_rows` 截斷。
 * 這裡一條 SQL：子查詢挑課堂（條件跟原本一字不差：同班、`status <> 'cancelled'`、有 event），
 * 依狀態數好回傳。**扣不扣的規則不在這裡**：呼叫端照舊交給 `countDeductedSessions`。
 *
 * 用 `event_id in (子查詢)` 而不是 join：跟原本的 `.in()` 同一個語意（同一個 event 被兩堂課指到也只算一次）。
 * 試聽的堂不算（`NOT_OWN_TRIAL_SQL`）；停權期間、繳費前的堂只算出席（`studentPausedSql`，#3402）。日到班沒來的堂沒有紀錄，由 `unrecordedAbsences` 補進來（#3281）——
 * 收在這裡，行政、家長端、退班結算、改計費四處算剩幾堂才會是同一個數字。
 *
 * 失敗一律丟例外，呼叫端回 500。
 */
export async function attendanceStatusesViaSql(
  db: Queryable,
  p: PackScope,
): Promise<AttendanceStatus[]> {
  const { rows } = await db.query(
    `select ar.status, count(*)::int as n
       from public.attendance_records ar
      where ar.student_id = $3::uuid
        and ar.event_id in (
          select s.event_id from public.sessions s
           where s.org_id = $1::uuid
             and s.class_id = $2::uuid
             and s.status <> 'cancelled'
             and s.event_id is not null
             and ${IN_SCOPE_SQL}
             and ${NOT_OWN_TRIAL_SQL}
             and (ar.status = 'present' or not ${studentPausedSql('ar.student_id')}))
      group by ar.status`,
    scopeParams(p),
  );
  const recorded = (rows as Array<{ status: AttendanceStatus; n: number }>).flatMap((r) =>
    Array<AttendanceStatus>(r.n).fill(r.status),
  );
  const free = recorded.some((status) => status !== 'present') ? await freeMakeups(db, p) : [];
  for (const status of free) recorded.splice(recorded.indexOf(status), 1);
  return [...recorded, ...(await unrecordedAbsences(db, p))];
}

/** 補課（含調到他結束日之後的）、上課前就請假、也沒有來的（老師點成缺席也一樣）：不扣堂，不看班級的請假設定（#3471）。回那幾堂記的狀態 */
async function freeMakeups(db: Queryable, p: PackScope): Promise<AttendanceStatus[]> {
  const { rows } = await db.query(
    `select s.id as "sessionId", s.session_date::text as date,
            to_char(s.start_time, 'HH24:MI') as "startTime", to_char(s.end_time, 'HH24:MI') as "endTime",
            ${SESSION_START_SQL} as "startsAt", ar.status
       from public.sessions s
       join public.attendance_records ar on ar.event_id = s.event_id and ar.student_id = $3::uuid
      where s.org_id = $1::uuid and s.class_id = $2::uuid and s.status <> 'cancelled'
        and s.attendee_ids is not null and ar.status <> 'present'
        and (s.makeup_for_session_id is not null or ${afterClassEndSql('$3::uuid')})
        and ${IN_SCOPE_SQL}
        and ${NOT_OWN_TRIAL_SQL}
        and not ${studentPausedSql('ar.student_id')}`,
    scopeParams(p),
  );
  if (rows.length === 0) return [];
  const leaves = await studentLeaves(db, p);
  return (
    rows as Array<{
      sessionId: string;
      date: string;
      startTime: string | null;
      endTime: string | null;
      startsAt: Date;
      status: AttendanceStatus;
    }>
  )
    .filter((s) => leftBeforeMakeup(leaves, s))
    .map((s) => s.status);
}

/**
 * 日到班的課上完了、他在籍、沒有紀錄也沒請假 → 缺席，照扣一堂（擁有者 2026-12-24 裁 R8 補充，#3281）。
 * 那天整間分校沒有任何一張卡就不算（`CARD_ON_DAY_SQL`）。跟學生頁、家長端寫「沒到」的那幾堂是同一批；
 * 不寫 `absent` 進 `attendance_records`，補登成出席後改由紀錄扣那一堂。
 *
 * 假單蓋到的堂不在這裡扣（請假扣不扣看班級設定，由出勤紀錄的 `on_leave` 算）。
 */
async function unrecordedAbsences(db: Queryable, p: PackScope): Promise<AttendanceStatus[]> {
  const { rows } = await db.query(
    `select s.id as "sessionId", s.session_date::text as date,
            to_char(s.start_time, 'HH24:MI') as "startTime", to_char(s.end_time, 'HH24:MI') as "endTime"
       from public.sessions s
       join public.classes c on c.id = s.class_id
       join public.campuses ca on ca.id = c.campus_id and ${DAILY_SESSION_SQL}
      where s.org_id = $1::uuid
        and s.class_id = $2::uuid
        and s.status <> 'cancelled'
        and ${SESSION_ENDED_SQL}
        and ${IN_SCOPE_SQL}
        and ${CARD_ON_DAY_SQL}
        and ${NOT_OWN_TRIAL_SQL}
        and exists (
          select 1 from public.enrollments e
           where e.class_id = s.class_id
             and e.student_id = $3::uuid
             and ${ENROLLED_ON_SESSION_SQL})
        and not exists (
          select 1 from public.attendance_records ar
           where ar.event_id = s.event_id and ar.student_id = $3::uuid)`,
    scopeParams(p),
  );
  if (rows.length === 0) return [];
  const leaves = await studentLeaves(db, p);
  return (
    rows as Array<{
      sessionId: string;
      date: string;
      startTime: string | null;
      endTime: string | null;
    }>
  )
    .filter((s) => !leaves.some((leave) => leaveCoversSession(leave.window, s)))
    .map(() => 'absent');
}

/**
 * 這幾筆報名今天還剩幾堂（收班的「還剩 N 堂」、排補課的名單共用）；沒有還在用的包就不在回傳裡。
 * 有沒有堂數看包、不看現在的計費方式：排定改走的當下 billing_mode 就換了，包用到那天才收掉（#3503）。
 * 收掉的那幾包不算；從哪天起扣堂走 `packSince`，挑包的條件同它。收回的堂數不算剩（#3300 released_count）
 */
export async function packsLeft(
  db: Queryable,
  p: { readonly orgId: string; readonly enrollmentIds: readonly string[]; readonly today: string },
): Promise<Map<string, number>> {
  const { rows } = await db.query(
    `select e.id, e.class_id, e.student_id, c.leave_deducts_session, p.purchased, p.released
       from public.enrollments e join public.classes c on c.id = e.class_id
       cross join lateral (
         select coalesce(sum(sp.purchased_count), 0)::int as purchased,
                coalesce(sum(sp.released_count), 0)::int as released
           from public.session_packs sp
          where sp.enrollment_id = e.id and (sp.closed_on is null or sp.closed_on > $3::date)) p
      where e.org_id = $1::uuid and e.id = any($2::uuid[])`,
    [p.orgId, [...p.enrollmentIds], p.today],
  );
  const out = new Map<string, number>();
  for (const r of rows as Array<{
    id: string;
    class_id: string;
    student_id: string;
    leave_deducts_session: boolean;
    purchased: number;
    released: number;
  }>) {
    if (r.purchased <= 0) continue;
    const statuses = await attendanceStatusesViaSql(db, {
      orgId: p.orgId,
      classId: r.class_id,
      studentId: r.student_id,
      enrollmentId: r.id,
      since: await packSince(db, { orgId: p.orgId, enrollmentId: r.id, asOf: p.today }),
    });
    out.set(
      r.id,
      remainingSessions(
        [{ purchasedCount: r.purchased, releasedCount: r.released }],
        statuses,
        r.leave_deducts_session,
      ),
    );
  }
  return out;
}
