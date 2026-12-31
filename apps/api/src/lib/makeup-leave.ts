import type { Queryable } from './identity-sql';
import { ENDED_WITH_CLASS_BEFORE_SQL } from './session-roster';
import {
  leaveCoversSession,
  toLeaveWindow,
  type LeaveWindow,
  type SessionWindow,
} from './leave-covers-session';

/** 一張假：蓋到哪、什麼時候建立的 */
export interface StudentLeave {
  readonly window: LeaveWindow;
  readonly createdAt: Date;
}

/** 這位學生的每一張假 */
export async function studentLeaves(
  db: Queryable,
  p: { readonly orgId: string; readonly studentId: string },
): Promise<StudentLeave[]> {
  // 欄位形狀跟 REST 撈的一樣，才能共用 `toLeaveWindow`
  const { rows } = await db.query(
    `select l.start_date::text as start_date, l.end_date::text as end_date,
            l.start_time::text as start_time, l.end_time::text as end_time, l.created_at,
            (select coalesce(json_agg(json_build_object('session_id', b.session_id,
                      'sessions', json_build_object('session_date', bs.session_date))), '[]'::json)
               from public.leave_request_sessions b
               join public.sessions bs on bs.id = b.session_id
              where b.leave_request_id = l.id) as leave_request_sessions
       from public.leave_requests l
      where l.org_id = $1::uuid and l.student_id = $2::uuid`,
    [p.orgId, p.studentId],
  );
  return (rows as Array<Record<string, unknown>>).map((r) => ({
    window: toLeaveWindow(r),
    createdAt: new Date(r['created_at'] as string),
  }));
}

/** `s` 這堂的上課時刻（台北）；沒有時間的當那天 0 點 */
export const SESSION_START_SQL =
  "((s.session_date + coalesce(s.start_time, time '00:00')) at time zone 'Asia/Taipei')";

/**
 * 補課「上課前就請假」（#3471，擁有者 12-26）：不扣堂、回到停課沒補課的清單。回最早那張假的建立時間；沒有＝null。
 * 上課以後才建立的假不算（那堂照收、照班級的請假設定扣）。假單事後改長由 `coversPastMakeup` 擋。
 */
export function leftBeforeMakeup(
  leaves: readonly StudentLeave[],
  session: SessionWindow & { readonly startsAt: Date },
): Date | null {
  const times = leaves
    .filter((l) => l.createdAt < session.startsAt && leaveCoversSession(l.window, session))
    .map((l) => l.createdAt.getTime());
  return times.length > 0 ? new Date(Math.min(...times)) : null;
}

/**
 * 改假單會不會多蓋到一堂他已經開始上的補課（#3471）：建立時間不會變，放行就等於事後補的假也算上課前請的。
 * 另外新增一張就好，那張的建立時間在上課後。
 */
export async function coversPastMakeup(
  db: Queryable,
  p: {
    readonly orgId: string;
    readonly studentId: string;
    readonly previous: LeaveWindow;
    readonly next: LeaveWindow;
  },
): Promise<boolean> {
  const { rows } = await db.query(
    `select s.id as "sessionId", s.session_date::text as date,
            to_char(s.start_time, 'HH24:MI') as "startTime", to_char(s.end_time, 'HH24:MI') as "endTime"
       from public.sessions s
      where s.org_id = $1::uuid and $2::uuid = any(s.attendee_ids) and s.status <> 'cancelled'
        and s.session_date between $3::date and $4::date and ${SESSION_START_SQL} <= now()`,
    [p.orgId, p.studentId, p.next.startDate, p.next.endDate],
  );
  return (rows as SessionWindow[]).some(
    (s) => leaveCoversSession(p.next, s) && !leaveCoversSession(p.previous, s),
  );
}

export const PAST_MAKEUP = {
  error: '這堂補課已經上過了，請另外新增一張假單',
  code: 'MAKEUP_ALREADY_STARTED',
};

/** `s` 這堂在這位的結束日之後，他是跟著班結束的（`studentId` 是 SQL 運算式） */
export const afterClassEndSql = (studentId: string) => `exists (
  select 1 from public.enrollments e
   where e.class_id = s.class_id and e.student_id = ${studentId} and ${ENDED_WITH_CLASS_BEFORE_SQL})`;

export interface MakeupLeave {
  readonly makeupSessionId: string;
  /** 最早那張假的建立時間；之後才請的可能要再問一次 */
  readonly leaveAt: Date;
}

/**
 * 排到補課、上課前就請假、也沒有來的人（#3471）：對他來說那堂停課還是沒補。
 * 調到（或恢復在）他結束日之後的課也是補課；班期內的照一般請假，不在這裡。
 * 鍵＝`${原本那堂 id}|${學生 id}`。停課名單、退班結算共用這一份，不各自查假單。
 * ponytail: 一位學生查一次假單；只查名單上、假單日期蓋到補課那天的人，量大了再改一次撈完
 */
export async function makeupLeaves(
  db: Queryable,
  p: { readonly orgId: string; readonly sessionIds: readonly string[] },
): Promise<Map<string, MakeupLeave>> {
  const out = new Map<string, MakeupLeave>();
  if (p.sessionIds.length === 0) return out;
  const { rows } = await db.query(
    `select s.id as "sessionId", coalesce(s.makeup_for_session_id, s.id) as target, a.student_id,
            s.session_date::text as date, to_char(s.start_time, 'HH24:MI') as "startTime",
            to_char(s.end_time, 'HH24:MI') as "endTime", ${SESSION_START_SQL} as "startsAt"
       from public.sessions s
       cross join lateral unnest(s.attendee_ids) a(student_id)
      where s.org_id = $1::uuid and s.status <> 'cancelled'
        and (s.makeup_for_session_id = any($2::uuid[])
             or (s.id = any($2::uuid[]) and s.makeup_for_session_id is null
                 and ${afterClassEndSql('a.student_id')}))
        and exists (select 1 from public.leave_requests l
                     where l.org_id = s.org_id and l.student_id = a.student_id
                       and s.session_date between l.start_date and l.end_date)
        and not exists (select 1 from public.attendance_records ar
                         where ar.event_id = s.event_id and ar.student_id = a.student_id
                           and ar.status = 'present')`,
    [p.orgId, p.sessionIds],
  );
  const leavesOf = new Map<string, StudentLeave[]>();
  for (const r of rows as Array<
    SessionWindow & { sessionId: string; target: string; student_id: string; startsAt: Date }
  >) {
    const studentId = r.student_id;
    const leaves =
      leavesOf.get(studentId) ?? (await studentLeaves(db, { orgId: p.orgId, studentId }));
    leavesOf.set(studentId, leaves);
    const leaveAt = leftBeforeMakeup(leaves, r);
    if (leaveAt) out.set(`${r.target}|${studentId}`, { makeupSessionId: r.sessionId, leaveAt });
  }
  return out;
}
