import type { Pool } from 'pg';

import type { CampusScope } from './campus-scope';
import { undecidedSessions } from './cancelled-unmade';
import type { Queryable } from './identity-sql';
import { CLASS_END_RUN_ID_SQL } from './period-sessions';
import { withTx } from './pg-tx';
import {
  checkDecision,
  planFix,
  writeFixInTx,
  writeFixNoticesInTx,
  type FixDecision,
  type FixPlan,
  type FixProblem,
} from './session-delete-fix';
import { formatAuditSessionResourceName } from '../utils/audit';

/**
 * 課堂「刪除（排錯了）」（#3481，擁有者 12-30 定案、反方席審查 B）：刪掉那一堂，通知家長「課表更正」，照堂數算學費的當場少收；有少收的一定通知（不在班上、已停課的只寫金額），錢已經算過的退班生不少收。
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
 * - `undecided`：停課了、停課名單上還有人沒決定退不退：先到停課名單決定
 *
 * 不擋、當場更正的（擁有者 12-30 定案，`session-delete-fix.ts`）：照堂數折算的人少收、那天的餐、通知家長「課表更正」。
 * 預覽與刪除都要課程管理＋財務管理（擁有者 12-31，#3705；在 `routes/sessions.ts` 擋）。
 *
 * 刪的時候在同一筆交易：鎖帳單 → 報名 → 那堂（同停課名單存檔的鎖序）→ 檢查、比對送來的決定 → 少收、取消餐
 * → 寫通知（課刪了就查不到誰在那堂）→ 寫稽核（**刪之前**：之後用課堂 id 反查不到分校，受限的管理員會看不到）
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
  | 'class_log'
  | 'undecided';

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
  /** 停課名單上這堂還沒決定退不退的人數（只有停課的才可能有；有就擋） */
  readonly undecided: number;
  /** 少收的人、那天的餐（擋下來的不算，給空的） */
  readonly fix: FixPlan;
  /** 會不會通知那天在班上的人課表更正：已停課的不發（家長收過停課通知）；有少收或取消餐的不管這個都會通知家長金額 */
  readonly notifies: boolean;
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
              where cl.class_id = s.class_id and cl.org_id = s.org_id and cl.log_date = s.session_date) as class_log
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
  const undecided =
    r.status === 'cancelled'
      ? (await undecidedSessions(db, { orgId: input.orgId, sessionIds: [r.id] })).length
      : 0;
  const blocks = [
    ...flags.filter((f) => r[f as keyof Row]),
    ...(undecided > 0 ? (['undecided'] as const) : []),
  ];
  return {
    sessionId: r.id,
    classId: r.class_id,
    className: r.class_name,
    courseName: r.course_name,
    sessionDate: r.session_date,
    startTime: r.start_time,
    endTime: r.end_time,
    cancelled: r.status === 'cancelled',
    blocks,
    undecided,
    fix:
      blocks.length > 0
        ? {
            rows: [],
            meals: [],
            manual: [],
            basis: 'sessions' as const,
            billing: 'monthly' as const,
          }
        : await planFix(db, input.orgId, {
            id: r.id,
            classId: r.class_id,
            sessionDate: r.session_date,
            startTime: r.start_time,
          }),
    notifies: r.status !== 'cancelled',
    eventId: r.event_id,
  };
}

/** 刪之前先看（視窗用）：擋不擋、為什麼、少收的人、那天的餐、會不會通知 */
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
  | { readonly status: 'rejected'; readonly problem: FixProblem }
  | { readonly status: 'done'; readonly check: SessionDeleteCheck };

export async function deleteSession(
  pool: Pool,
  input: {
    readonly orgId: string;
    readonly sessionId: string;
    readonly scope: CampusScope;
    readonly userId: string;
    readonly userName: string | null;
    /** 台北今天（少收到付清時，報名轉正式的日子） */
    readonly today: string;
    readonly decision: FixDecision;
  },
): Promise<SessionDeleteOutcome> {
  return withTx(pool, async (db) => {
    // 鎖序同停課名單存檔（saveDecisionsInTx）：先帳單、再報名、最後那堂；先不鎖看會動到哪幾張
    const peek = await inspect(db, input, false);
    if (!peek) return { status: 'not-found' } as const;
    const invoices = [
      ...new Set([
        ...peek.fix.rows.map((x) => x.invoiceId),
        ...peek.fix.meals.flatMap((m) => (m.invoiceId ? [m.invoiceId] : [])),
      ]),
    ];
    await db.query(
      'select id from public.invoices where org_id = $1::uuid and id = any($2::uuid[]) order by id for update',
      [input.orgId, invoices],
    );
    await db.query(
      'select id from public.enrollments where org_id = $1::uuid and id = any($2::uuid[]) order by id for update',
      [input.orgId, peek.fix.rows.map((x) => x.enrollmentId)],
    );
    const r = await inspect(db, input, true);
    if (!r) return { status: 'not-found' } as const;
    if (r.blocks.length > 0) return { status: 'blocked', blocks: r.blocks } as const;
    const problem = checkDecision(r.fix, input.decision);
    if (problem) return { status: 'rejected', problem } as const;
    const { eventId, ...check } = r;

    const written = await writeFixInTx(db, {
      orgId: input.orgId,
      userId: input.userId,
      date: r.sessionDate,
      today: input.today,
      plan: r.fix,
      decision: input.decision,
    });
    // 已停課的：班上的人收過停課通知，只通知有少收或取消餐的（反方席 8226674054）
    const notified = await writeFixNoticesInTx(db, {
      orgId: input.orgId,
      actorUserId: input.userId,
      session: {
        id: r.sessionId,
        classId: r.classId,
        sessionDate: r.sessionDate,
        className: r.className,
        startTime: r.startTime,
        endTime: r.endTime,
      },
      written,
      cancelled: !r.notifies,
    });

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
          notified,
          // 〔改〕過的兩個數字都留（建議多少、實際少收多少）
          lowered: written.rows.map((x) => ({
            enrollment_id: x.enrollmentId,
            student_name: x.studentName,
            invoice_id: x.invoiceId,
            suggested: x.suggested,
            amount: x.amount,
            refund_action_id: x.actionId,
          })),
          meals: r.fix.meals.map((m) => ({
            student_id: m.studentId,
            student_name: m.name,
            cancelled: written.meals.some((w) => w.studentId === m.studentId),
            lowered: written.meals.find((w) => w.studentId === m.studentId)?.lowered ?? 0,
          })),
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
