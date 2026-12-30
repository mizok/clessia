import type { Pool } from 'pg';

import type { CampusScope } from './campus-scope';
import { undecidedSessions } from './cancelled-unmade';
import type { Queryable } from './identity-sql';
import { CLASS_END_RUN_ID_SQL } from './period-sessions';
import { withTx } from './pg-tx';
import { formatAuditSessionResourceName } from '../utils/audit';

/**
 * 課堂「刪除（排錯了）」（#3481，擁有者 12-30 定案、反方席審查 B）：直接刪掉那一堂，不通知任何人。
 *
 * 擋下來、請改用停課的（`DeleteBlock`，每種寫原因）：
 * - `started`：已經開始上課（台北現在 ≥ 那堂開始；停課的不看時間）。老師忘了點名的課不能當排錯刪
 * - `taken`：點過名（`events.attendance_taken_at`）或狀態已完成
 * - `attendance`：有到班、缺席的出勤列；`leave`：有人請假（請假單勾到那堂，或整天假寫成的出勤列）
 * - `checkin`：那天這班有人刷卡（含還沒算成出勤的）
 * - `trial`：有人排了這堂試聽
 * - `makeup`：補課連結（補別堂，或被別堂補）
 * - `waiver`：有「不收」紀錄（停課名單決定過退或不退）
 * - `notified`：還要上的課有任何課務異動（加開、調課、改時間、復課、代課都會通知家長）。
 *   現在是停課的不看：家長最後收到的是停課
 * - `class_end`：收班時取消的（待退名單會用到）
 * - `class_log`：老師寫過那天的教學紀錄或作業（一班一天一篇，沒連到課堂）
 *
 * 開過帳**不擋**：帳單不重算，視窗寫「這個月已經開帳 N 位，帳單不會變」。
 *
 * 刪的時候在同一筆交易：鎖那堂 → 檢查 → 寫稽核（**刪之前**：之後用課堂 id 反查不到分校，受限的管理員會看不到）
 * → 記「這班這天刪過」（`session_skips`，之後產生課堂不再排）→ 刪課 → 清沒人用的 event
 * → `sessions_through` 往後推到那天（刪的是最後一堂時，學費分母的預估不會把那天算回來）。
 */

export type DeleteBlock =
  | 'started'
  | 'taken'
  | 'attendance'
  | 'leave'
  | 'checkin'
  | 'trial'
  | 'makeup'
  | 'waiver'
  | 'notified'
  | 'class_end'
  | 'class_log';

export interface SessionDeleteCheck {
  readonly sessionId: string;
  readonly classId: string;
  readonly className: string;
  readonly courseName: string | null;
  readonly sessionDate: string;
  /** `HH:MM` */
  readonly startTime: string;
  readonly endTime: string;
  readonly cancelled: boolean;
  readonly blocks: readonly DeleteBlock[];
  /** 這堂那個月（期繳看那一期）已經開帳的人數 */
  readonly billedCount: number;
  /** 那天有訂餐的學生（餐跟著學生和日期，不跟課堂）；行政決定要不要取消 */
  readonly mealStudents: readonly { readonly studentId: string; readonly name: string }[];
  /** 停課名單上這堂還沒決定退不退的人數（只有停課的才可能有） */
  readonly undecided: number;
}

interface Row {
  id: string;
  class_id: string;
  class_name: string;
  course_name: string | null;
  session_date: string;
  start_time: string;
  end_time: string;
  status: string;
  event_id: string | null;
  started: boolean;
  taken: boolean;
  attendance: boolean;
  leave: boolean;
  checkin: boolean;
  trial: boolean;
  makeup: boolean;
  waiver: boolean;
  notified: boolean;
  class_end: boolean;
  class_log: boolean;
  billed: number;
}

/** 檢查一堂能不能刪；`lock` 時鎖那堂（刪的交易用）。不在範圍內或不存在＝null */
async function inspect(
  db: Queryable,
  input: { readonly orgId: string; readonly sessionId: string; readonly scope: CampusScope },
  lock: boolean,
): Promise<(SessionDeleteCheck & { readonly eventId: string | null }) | null> {
  const { rows } = await db.query(
    `select s.id, s.class_id, c.name as class_name, co.name as course_name,
            s.session_date::text as session_date, to_char(s.start_time, 'HH24:MI') as start_time,
            to_char(s.end_time, 'HH24:MI') as end_time, s.status, s.event_id,
            s.status <> 'cancelled'
              and (s.session_date + s.start_time) <= (now() at time zone 'Asia/Taipei') as started,
            s.status = 'completed' or exists (select 1 from public.events e
              where e.id = s.event_id and e.org_id = s.org_id and e.attendance_taken_at is not null) as taken,
            exists (select 1 from public.attendance_records a
              where a.event_id = s.event_id and a.org_id = s.org_id and a.status <> 'on_leave') as attendance,
            exists (select 1 from public.leave_request_sessions l where l.session_id = s.id)
              or exists (select 1 from public.attendance_records a
                where a.event_id = s.event_id and a.org_id = s.org_id and a.status = 'on_leave') as leave,
            exists (select 1 from public.daily_checkins dc
                     join public.enrollments en on en.student_id = dc.student_id
                      and en.class_id = s.class_id and en.org_id = s.org_id
                    where dc.org_id = s.org_id and dc.checkin_date = s.session_date)
              or exists (select 1 from public.daily_checkins dc
                          where dc.org_id = s.org_id and s.id = any(dc.unticked_session_ids)) as checkin,
            exists (select 1 from public.trial_sessions t where t.session_id = s.id) as trial,
            s.makeup_for_session_id is not null
              or exists (select 1 from public.sessions x
                          where x.makeup_for_session_id = s.id and x.org_id = s.org_id) as makeup,
            exists (select 1 from public.session_waivers w
              where w.session_id = s.id and w.org_id = s.org_id) as waiver,
            s.status <> 'cancelled' and exists (select 1 from public.schedule_changes sc
              where sc.session_id = s.id and sc.org_id = s.org_id) as notified,
            (${CLASS_END_RUN_ID_SQL}) is not null as class_end,
            exists (select 1 from public.class_logs cl
              where cl.class_id = s.class_id and cl.org_id = s.org_id and cl.log_date = s.session_date) as class_log,
            (select count(distinct ii.enrollment_id)::int
               from public.invoice_items ii
               join public.invoices i on i.id = ii.invoice_id and i.org_id = s.org_id and i.voided_at is null
               join public.enrollments en on en.id = ii.enrollment_id and en.class_id = s.class_id
               left join public.billing_periods bp on bp.id = ii.billing_period_id
              where ii.type = 'tuition'
                and (ii.period_month = date_trunc('month', s.session_date)::date
                     or s.session_date between bp.start_date and bp.end_date)) as billed
       from public.sessions s
       join public.classes c on c.id = s.class_id and c.org_id = s.org_id
       left join public.courses co on co.id = c.course_id
      where s.id = $1::uuid and s.org_id = $2::uuid
        and ($3::uuid[] is null or c.campus_id = any($3::uuid[]))
      ${lock ? 'for update of s' : ''}`,
    [input.sessionId, input.orgId, input.scope],
  );
  const r = rows[0] as Row | undefined;
  if (!r) return null;
  const flags: DeleteBlock[] = [
    'started',
    'taken',
    'attendance',
    'leave',
    'checkin',
    'trial',
    'makeup',
    'waiver',
    'notified',
    'class_end',
    'class_log',
  ];
  const { rows: meals } = await db.query(
    `select distinct st.id as student_id, st.name
       from public.meal_records m
       join public.students st on st.id = m.student_id
       join public.enrollments en on en.student_id = m.student_id and en.class_id = $3::uuid
      where m.org_id = $1::uuid and m.meal_date = $2::date and m.ordered and m.cancelled_batch_id is null
      order by st.name`,
    [input.orgId, r.session_date, r.class_id],
  );
  const undecided =
    r.status === 'cancelled'
      ? (await undecidedSessions(db, { orgId: input.orgId, sessionIds: [r.id] })).length
      : 0;
  return {
    sessionId: r.id,
    classId: r.class_id,
    className: r.class_name,
    courseName: r.course_name,
    sessionDate: r.session_date,
    startTime: r.start_time,
    endTime: r.end_time,
    cancelled: r.status === 'cancelled',
    blocks: flags.filter((f) => r[f]),
    billedCount: r.billed,
    mealStudents: (meals as { student_id: string; name: string }[]).map((m) => ({
      studentId: m.student_id,
      name: m.name,
    })),
    undecided,
    eventId: r.event_id,
  };
}

/** 刪之前先看（視窗用）：擋不擋、為什麼、開帳幾位、那天訂餐的人、停課名單還沒決定幾位 */
export async function checkSessionDelete(
  db: Queryable,
  input: { readonly orgId: string; readonly sessionId: string; readonly scope: CampusScope },
): Promise<SessionDeleteCheck | null> {
  const r = await inspect(db, input, false);
  if (!r) return null;
  const { eventId: _e, ...check } = r;
  return check;
}

export type SessionDeleteOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'blocked'; readonly blocks: readonly DeleteBlock[] }
  | { readonly status: 'done'; readonly check: SessionDeleteCheck };

export async function deleteSession(
  pool: Pool,
  input: {
    readonly orgId: string;
    readonly sessionId: string;
    readonly scope: CampusScope;
    readonly userId: string;
    readonly userName: string | null;
  },
): Promise<SessionDeleteOutcome> {
  return withTx(pool, async (db) => {
    const r = await inspect(db, input, true);
    if (!r) return { status: 'not-found' } as const;
    if (r.blocks.length > 0) return { status: 'blocked', blocks: r.blocks } as const;
    const { eventId, ...check } = r;

    // 刪之前寫：trigger 這時還查得到這堂的分校
    await db.query(
      `insert into public.audit_logs
         (org_id, user_id, user_name, resource_type, resource_id, resource_name, action, details)
       values ($1::uuid, $2, $3, 'session', $4, $5, 'delete_session', $6::jsonb)`,
      [
        input.orgId,
        input.userId,
        input.userName,
        r.sessionId,
        formatAuditSessionResourceName({
          courseName: r.courseName,
          className: r.className,
          sessionDate: r.sessionDate,
          startTime: r.startTime,
        }),
        JSON.stringify({
          class_id: r.classId,
          session_date: r.sessionDate,
          start_time: r.startTime,
          end_time: r.endTime,
          was_cancelled: r.cancelled,
          billed_count: r.billedCount,
          undecided: r.undecided,
        }),
      ],
    );
    await db.query(
      `insert into public.session_skips (org_id, class_id, session_date, start_time, end_time, deleted_by)
       values ($1::uuid, $2::uuid, $3::date, $4::time, $5::time, $6)
       on conflict (class_id, session_date) do update
         set start_time = excluded.start_time, end_time = excluded.end_time,
             deleted_by = excluded.deleted_by, deleted_at = now()`,
      [input.orgId, r.classId, r.sessionDate, r.startTime, r.endTime, input.userId],
    );
    await db.query('delete from public.sessions where id = $1::uuid and org_id = $2::uuid', [
      r.sessionId,
      input.orgId,
    ]);
    // sessions.event_id 是 SET NULL：刪課堂不會帶走 event，沒人用的要自己清（同 schedule-split）
    if (eventId)
      await db.query(
        `delete from public.events e where e.id = $1::uuid and e.org_id = $2::uuid
           and e.attendance_taken_at is null
           and not exists (select 1 from public.attendance_records a where a.event_id = e.id)
           and not exists (select 1 from public.sessions x where x.event_id = e.id)`,
        [eventId, input.orgId],
      );
    await db.query(
      `update public.classes set sessions_through = greatest(sessions_through, $3::date)
        where id = $1::uuid and org_id = $2::uuid`,
      [r.classId, input.orgId, r.sessionDate],
    );
    return { status: 'done', check } as const;
  });
}
