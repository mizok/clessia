import type { Queryable } from './identity-sql';
import {
  ENDED_WITH_CLASS_BEFORE_SQL,
  ENROLLED_STATUSES,
  ON_ATTENDEE_LIST_SQL,
} from './session-roster';
import { addDaysToDateString } from './taipei-date';

/** 退班那天這班的一堂課（停課的不算） */
export interface WithdrawalSession {
  readonly startTime: string;
  readonly eventId: string | null;
}

export interface WithdrawalPlan {
  readonly effectiveTo: string;
  /** 只有「不上了、但今天已經上過這班的課」才有：`effectiveTo` 那天只算這時刻之前開始的課 */
  readonly lastDayUntil: string | null;
  /** 不上了的那幾堂：已經算的出席要清掉 */
  readonly droppedEventIds: readonly string[];
}

/** 台北現在幾點幾分（`HH:MM`） */
export function taipeiTimeNow(now = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Taipei',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now);
}

/** 今天還沒開始的堂（依開始時間） */
export function upcomingSessions(
  sessions: readonly WithdrawalSession[],
  now: string,
): WithdrawalSession[] {
  return sessions
    .filter((s) => s.startTime.slice(0, 5) > now)
    .sort((a, b) => a.startTime.localeCompare(b.startTime));
}

/**
 * 退班的生效日（擁有者 2026-12-24 R15，#3277）。
 *
 * | 今天這班的課 | 不上了 | 會上完再走 |
 * | --- | --- | --- |
 * | 沒有還沒開始的 | 今天（沒得選） | 今天 |
 * | 還沒上過、有還沒開始的 | 昨天 | 今天 |
 * | 上過了、還有沒開始的 | 今天，只算到下一堂開始前 | 今天 |
 */
export function planWithdrawal(input: {
  readonly today: string;
  readonly now: string;
  readonly sessions: readonly WithdrawalSession[];
  readonly finishToday: boolean;
}): WithdrawalPlan {
  const { today, sessions } = input;
  const upcoming = upcomingSessions(sessions, input.now);
  if (input.finishToday || upcoming.length === 0) {
    return { effectiveTo: today, lastDayUntil: null, droppedEventIds: [] };
  }
  const attendedToday = upcoming.length < sessions.length;
  return {
    effectiveTo: attendedToday ? today : addDaysToDateString(today, -1),
    lastDayUntil: attendedToday ? upcoming[0]!.startTime : null,
    droppedEventIds: upcoming.flatMap((s) => (s.eventId ? [s.eventId] : [])),
  };
}

/** 這筆報名的班今天的課（停課的不算） */
export async function withdrawalSessions(
  db: Queryable,
  orgId: string,
  enrollmentId: string,
  today: string,
): Promise<WithdrawalSession[]> {
  const { rows } = await db.query(
    `select s.start_time::text as start_time, s.event_id
       from public.enrollments e
       join public.sessions s on s.class_id = e.class_id and s.org_id = e.org_id
      where e.org_id = $1::uuid and e.id = $2::uuid
        and s.session_date = $3::date and s.status <> 'cancelled'
        and ${ON_ATTENDEE_LIST_SQL}`,
    [orgId, enrollmentId, today],
  );
  return (rows as Array<{ start_time: string; event_id: string | null }>).map((row) => ({
    startTime: row.start_time,
    eventId: row.event_id,
  }));
}

/** 這次報名期間、這個班的出勤；試聽那堂不算（#3231 同一個判準：試聽是另一件事，留著） */
export const ATTENDANCE_OF_ENROLLMENT = `
  from public.enrollments e
  join public.sessions s on s.class_id = e.class_id and s.org_id = e.org_id
   and s.session_date >= e.effective_from
   and (e.effective_to is null or s.session_date <= e.effective_to
        or (e.student_id = any(s.attendee_ids) and ${ENDED_WITH_CLASS_BEFORE_SQL}))
  join public.attendance_records ar
    on ar.event_id = s.event_id and ar.student_id = e.student_id and ar.org_id = e.org_id
 where e.org_id = $1::uuid and e.id = $2::uuid
   and not exists (
     select 1 from public.trial_sessions ts
       join public.trial_requests tr on tr.id = ts.trial_request_id
      where ts.session_id = s.id and tr.org_id = e.org_id and tr.student_id = e.student_id
        and tr.status in ('scheduled', 'completed'))`;

/**
 * 收過錢（含已退掉的）、有出席：移除因為這兩個擋，退班就因為這兩個放行「一堂都不上」（#3539）。
 * 兩邊一定要用同一支，不然會有人兩邊都被推去另一邊。
 */
export async function paidOrAttended(
  db: Queryable,
  orgId: string,
  enrollmentId: string,
): Promise<{ readonly paid: boolean; readonly attended: boolean }> {
  const { rows } = await db.query(
    `select
       exists (select 1 from public.payment_records p
                 join public.invoice_items ii on ii.invoice_id = p.invoice_id
                where p.org_id = $1::uuid and ii.enrollment_id = $2::uuid) as paid,
       exists (select 1 ${ATTENDANCE_OF_ENROLLMENT} and ar.status = 'present') as attended`,
    [orgId, enrollmentId],
  );
  return rows[0] as { paid: boolean; attended: boolean };
}

export interface CardEnrollment {
  readonly status: string;
  readonly effective_to: string | null;
  readonly last_day_until: string | null;
  readonly campusId: string;
}

/**
 * 這張卡該不該拒刷（刷卡會通知家長，已經不讀的人不該再發）。兩種情況，機台都是同一句（擁有者 R38）：
 *
 * - 在這個範圍內沒有還算數的報名，而且有一筆是**退班或停權**（R15、R38，#3277）。
 * - **整個機構**都沒有還算數的報名（被移除、讀到期滿、從來沒報名，R18 #3280）。在別的分校還有班就照收。
 *
 * 待繳費、還沒開課的都算「還有」。「不上了」的人生效日雖然是今天，今天就不收了。
 * 當天有試聽的照刷，由呼叫端另外查（`trialSessionsOfStudentOn`）。
 */
export function isCardBlockedOn(
  enrollments: readonly CardEnrollment[],
  date: string,
  campusIds: readonly string[] | null,
): boolean {
  const open = (e: CardEnrollment) => {
    if (e.status === 'void' || e.status === 'suspended') return false;
    if (!ENROLLED_STATUSES.includes(e.status)) return true;
    if (e.effective_to === null) return e.status === 'active';
    return e.effective_to > date || (e.effective_to === date && e.last_day_until === null);
  };
  const here = campusIds ? enrollments.filter((e) => campusIds.includes(e.campusId)) : enrollments;
  if (here.some(open)) return false;
  return (
    here.some((e) => ['withdrawal', 'suspended'].includes(e.status)) || !enrollments.some(open)
  );
}
