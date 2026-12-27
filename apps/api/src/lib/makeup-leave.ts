import type { Queryable } from './identity-sql';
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
