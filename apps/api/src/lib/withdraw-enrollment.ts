import type { Pool } from 'pg';

import type { Queryable } from './identity-sql';
import { withTx } from './pg-tx';
import { ENROLLED_STATUSES } from './session-roster';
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
        and s.session_date = $3::date and s.status <> 'cancelled'`,
    [orgId, enrollmentId, today],
  );
  return (rows as Array<{ start_time: string; event_id: string | null }>).map((row) => ({
    startTime: row.start_time,
    eventId: row.event_id,
  }));
}

export type WithdrawResult =
  | { readonly ok: true; readonly plan: WithdrawalPlan; readonly attendanceCleared: number }
  /** 退班日會早於報名日：還沒上過課，該走「移除」；`changed`＝別人先改了狀態 */
  | { readonly ok: false; readonly reason: 'before-start' | 'changed' };

/**
 * 退班：寫狀態、生效日，並清掉「不上了」那幾堂的出勤。同一筆交易 ——
 * 狀態改了出席沒清，那幾堂會繼續算堂數，而名單上已經沒有他。別班的出席、到班卡都不動。
 */
export async function withdrawEnrollment(
  pool: Pool,
  input: {
    readonly orgId: string;
    readonly enrollmentId: string;
    readonly today: string;
    readonly now: string;
    readonly finishToday: boolean;
    readonly reason: string;
  },
): Promise<WithdrawResult> {
  const { orgId, enrollmentId, today } = input;
  return withTx(pool, async (db): Promise<WithdrawResult> => {
    const { rows } = await db.query(
      `select student_id, class_id, effective_from::text as effective_from
         from public.enrollments
        where org_id = $1::uuid and id = $2::uuid and status not in ('withdrawal', 'void')
          for update`,
      [orgId, enrollmentId],
    );
    const enrollment = rows[0] as
      { student_id: string; class_id: string; effective_from: string } | undefined;
    if (!enrollment) return { ok: false, reason: 'changed' };

    const plan = planWithdrawal({
      today,
      now: input.now,
      sessions: await withdrawalSessions(db, orgId, enrollmentId, today),
      finishToday: input.finishToday,
    });
    if (plan.effectiveTo < enrollment.effective_from) return { ok: false, reason: 'before-start' };

    await db.query(
      `update public.enrollments
          set status = 'withdrawal', status_changed_at = $3::date, status_reason = $4,
              effective_to = $5::date, last_day_until = $6::time
        where org_id = $1::uuid and id = $2::uuid`,
      [orgId, enrollmentId, today, input.reason, plan.effectiveTo, plan.lastDayUntil],
    );
    const cleared = await db.query(
      `delete from public.attendance_records
        where org_id = $1::uuid and student_id = $2::uuid and event_id = any($3::uuid[])`,
      [orgId, enrollment.student_id, plan.droppedEventIds],
    );
    return { ok: true, plan, attendanceCleared: cleared.rowCount ?? 0 };
  });
}

export interface CardEnrollment {
  readonly status: string;
  readonly effective_to: string | null;
  readonly last_day_until: string | null;
  readonly campusId: string;
}

/**
 * 這張卡該不該拒刷（刷卡會通知家長，已經不讀的人不該再發）：
 *
 * - `CARD_BLOCKED`：在這個範圍內沒有還算數的報名，而且有一筆是**退班或停權**（擁有者 R15、R38，#3277）。
 * - `NOT_ENROLLED`：**整個機構**都沒有還算數的報名（例如報名被移除，#3280）。在別的分校還有班就照收。
 *
 * 待繳費、還沒開課的都算「還有」。「不上了」的人生效日雖然是今天，今天就不收了。
 * 當天有試聽的照刷，由呼叫端另外查（`trialSessionsOfStudentOn`）。
 */
export function cardRefusal(
  enrollments: readonly CardEnrollment[],
  date: string,
  campusIds: readonly string[] | null,
): 'CARD_BLOCKED' | 'NOT_ENROLLED' | null {
  const open = (e: CardEnrollment) => {
    if (e.status === 'void' || e.status === 'suspended') return false;
    if (!ENROLLED_STATUSES.includes(e.status)) return true;
    if (e.effective_to === null) return e.status === 'active';
    return e.effective_to > date || (e.effective_to === date && e.last_day_until === null);
  };
  const here = campusIds ? enrollments.filter((e) => campusIds.includes(e.campusId)) : enrollments;
  if (here.some(open)) return null;
  if (here.some((e) => ['withdrawal', 'suspended'].includes(e.status))) return 'CARD_BLOCKED';
  return enrollments.some(open) ? null : 'NOT_ENROLLED';
}
