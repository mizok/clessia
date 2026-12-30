import type { SupabaseClient } from '@supabase/supabase-js';

import { backfillCheckinAttendance, type CheckinEvent } from './checkin-attendance';
import type { Queryable } from './identity-sql';
import { inChunks } from './in-chunks';
import { leaveCoversSession, toLeaveWindow, type LeaveWindow } from './leave-covers-session';
import { revertLeaveAttendance, writeLeaveAttendance } from './leave-write';
import { hasSessionEndedByNow } from './session-end-time';
import { ENROLLED_ON_SESSION_SQL } from './session-roster';
import { getCurrentTaipeiDateString } from './taipei-date';
import type { AttendanceMark } from './waived-attended';

/**
 * 課堂改日期／時間對出勤的處理（#3238，擁有者 2026-12-24 R7）。單堂調課與三條批次（批次調課、批次改時間、
 * 班級頁批次改時間）共用這一份：
 *
 * | 情況 | 處理 |
 * | --- | --- |
 * | 已上完且點過名 | 不能改（{@link isSessionHeld}），補課另外加開 |
 * | 改到別天 | 出勤、點名時間、completed 由觸發器 `sync_session_event_datetime` 在同一筆交易清掉；這裡依新日期重算請假 |
 * | 同一天換時間 | 出勤留著；只動「請假蓋不蓋得到」因新時間而改變的人 |
 *
 * 請假重算跟改課堂**同一筆交易**（{@link recalcLeaveAttendance}），刷卡回補在 COMMIT 之後（{@link backfillMovedSessions}）。
 */

interface ClearedRecord {
  readonly student_id: string;
  readonly status: 'present' | 'absent' | 'on_leave';
  readonly recorded_by: string | null;
  readonly recorded_by_role: string | null;
}

export interface SessionAttendance {
  readonly takenAt: string | null;
  readonly records: readonly ClearedRecord[];
}

/** 改之前的時段 */
export interface SessionSlot {
  readonly id: string;
  readonly sessionDate: string;
  readonly startTime: string;
  readonly endTime: string;
}

export const toSlot = (row: {
  readonly id: string;
  readonly session_date: string;
  readonly start_time: string;
  readonly end_time: string;
}): SessionSlot => ({
  id: row.id,
  sessionDate: row.session_date,
  startTime: row.start_time,
  endTime: row.end_time,
});

export const SESSION_HELD_MESSAGE = '這堂已上完並點過名，不能改日期或時間。補課請另外加開一堂';

const NO_ATTENDANCE: SessionAttendance = { takenAt: null, records: [] };

/** 讀這幾堂現有的點名時間與出勤（只讀） */
export async function loadSessionAttendance(
  supabase: SupabaseClient,
  orgId: string,
  sessionIds: readonly string[],
): Promise<{
  of: (sessionId: string) => SessionAttendance;
  error: { message: string } | null;
}> {
  const { data, error } = await inChunks<Record<string, unknown>>(sessionIds, (part) =>
    supabase
      .from('sessions')
      .select(
        'id, events!event_id(attendance_taken_at, attendance_records(student_id, status, recorded_by, recorded_by_role))',
      )
      .eq('org_id', orgId)
      .in('id', part),
  );
  const byId = new Map(
    data.map((row) => {
      const event = row['events'] as {
        attendance_taken_at: string | null;
        attendance_records: ClearedRecord[] | null;
      } | null;
      return [
        row['id'] as string,
        { takenAt: event?.attendance_taken_at ?? null, records: event?.attendance_records ?? [] },
      ];
    }),
  );
  return { of: (id) => byId.get(id) ?? NO_ATTENDANCE, error };
}

/** 點過名＝老師點過，或有任何出席／缺席（日到班沒有點名動作，刷卡寫的也算）。只有請假紀錄不算 */
export function isAttendanceTaken(attendance: SessionAttendance): boolean {
  return attendance.takenAt !== null || attendance.records.some((r) => r.status !== 'on_leave');
}

/** 已上完且點過名 —— 不能改日期或時間 */
export function isSessionHeld(
  session: SessionSlot & { readonly status: string },
  attendance: SessionAttendance,
  now?: Date,
): boolean {
  return (
    (session.status === 'completed' || isAttendanceTaken(attendance)) &&
    hasSessionEndedByNow(
      {
        date: session.sessionDate,
        startTime: session.startTime.slice(0, 5),
        endTime: session.endTime.slice(0, 5),
      },
      now,
    )
  );
}

/** 稽核用：改到別天會清掉的原紀錄（沒有紀錄的堂不列） */
export function clearedAttendanceDetails(
  sessionIds: readonly string[],
  of: (sessionId: string) => SessionAttendance,
) {
  return sessionIds.flatMap((sessionId) => {
    const { takenAt, records } = of(sessionId);
    return takenAt || records.length > 0 ? [{ sessionId, takenAt, records }] : [];
  });
}

/**
 * 照課堂的**新**日期時間重算 `on_leave`。在改課堂那筆交易裡、改完之後呼叫。
 *
 * 只動「蓋不蓋得到」有變的人：同一天換時間時，老師對請假學生按過的「有來」、沒有假單的手動請假都維持不動。
 * 改到別天的出勤已被觸發器清空，一律當原本沒蓋到。
 * 回傳撤掉請假的那幾筆：可能還原成出席，COMMIT 之後要看是不是不收的堂（#3475）。
 */
export async function recalcLeaveAttendance(
  db: Queryable,
  p: {
    orgId: string;
    recordedBy: string;
    before: readonly SessionSlot[];
    /** 剛加進補課名單的人（#3471）：只算他們，而且當作原本沒蓋到 */
    added?: readonly string[];
  },
): Promise<AttendanceMark[]> {
  if (p.before.length === 0) return [];
  const { rows } = await db.query(
    `select s.id as session_id, s.event_id, s.session_date::text as session_date,
            s.start_time::text as session_start, s.end_time::text as session_end,
            e.student_id, r.id as record_id, r.status::text as record_status,
            l.start_date::text as start_date, l.end_date::text as end_date,
            l.start_time::text as start_time, l.end_time::text as end_time,
            coalesce(
              (select json_agg(json_build_object(
                        'session_id', ls.session_id,
                        'sessions', json_build_object('session_date', bs.session_date::text)))
                 from public.leave_request_sessions ls
                 join public.sessions bs on bs.id = ls.session_id
                where ls.leave_request_id = l.id),
              '[]'::json) as leave_request_sessions
       from public.sessions s
       join public.enrollments e
         on e.org_id = $1::uuid and e.class_id = s.class_id and ${ENROLLED_ON_SESSION_SQL}
       join public.leave_requests l
         on l.org_id = $1::uuid and l.student_id = e.student_id
        and l.start_date <= s.session_date and l.end_date >= s.session_date
       left join public.attendance_records r
         on r.event_id = s.event_id and r.student_id = e.student_id
      where s.org_id = $1::uuid and s.id = any($2::uuid[]) and s.event_id is not null
        and ($3::uuid[] is null or e.student_id = any($3::uuid[]))`,
    [p.orgId, p.before.map((s) => s.id), p.added ?? null],
  );

  const before = new Map(p.before.map((s) => [s.id, s]));
  // 同一人同一堂可能有好幾張假：任何一張蓋到就算蓋到
  const pairs = new Map<string, { row: Record<string, string | null>; leaves: LeaveWindow[] }>();
  for (const row of rows as Array<Record<string, string | null>>) {
    const key = `${row['session_id']}:${row['student_id']}`;
    const pair = pairs.get(key) ?? { row, leaves: [] };
    pair.leaves.push(toLeaveWindow(row));
    pairs.set(key, pair);
  }

  const reverted: AttendanceMark[] = [];
  const byStudent = new Map<string, { write: string[]; revert: string[] }>();
  for (const { row, leaves } of pairs.values()) {
    const sessionId = row['session_id'] as string;
    const date = row['session_date'] as string;
    const old = before.get(sessionId)!;
    const covers = (startTime: string | null, endTime: string | null) =>
      leaves.some((leave) => leaveCoversSession(leave, { sessionId, date, startTime, endTime }));
    const now = covers(row['session_start'] ?? null, row['session_end'] ?? null);
    const was = old.sessionDate === date && covers(old.startTime, old.endTime);
    if (now === was) continue;

    const studentId = row['student_id'] as string;
    const todo = byStudent.get(studentId) ?? { write: [], revert: [] };
    if (now) todo.write.push(row['event_id'] as string);
    else if (row['record_status'] === 'on_leave') {
      todo.revert.push(row['record_id'] as string);
      reverted.push({ eventId: row['event_id'] as string, studentId });
    }
    byStudent.set(studentId, todo);
  }
  for (const [studentId, todo] of byStudent) {
    await writeLeaveAttendance(db, {
      orgId: p.orgId,
      studentId,
      recordedBy: p.recordedBy,
      eventIds: todo.write,
    });
    await revertLeaveAttendance(db, p.orgId, studentId, todo.revert);
  }
  return reverted;
}

/**
 * 改完落在**今天**的堂，替今天已經刷卡的人補出勤（#3210 的同一支）。COMMIT 之後呼叫；
 * 只補沒有的，所以排在請假重算後面。失敗不擋調課（課已經改了），記 log。
 */
export async function backfillMovedSessions(
  supabase: SupabaseClient,
  orgId: string,
  moved: ReadonlyArray<{ readonly id: string; readonly newDate: string }>,
): Promise<void> {
  const today = getCurrentTaipeiDateString();
  const ids = moved.filter((m) => m.newDate === today).map((m) => m.id);
  if (ids.length === 0) return;
  const { data, error } = await inChunks<Record<string, any>>(ids, (part) =>
    supabase
      .from('sessions')
      .select(
        'id, class_id, status, attendee_ids, events!event_id(id, event_date, start_time, end_time, campus_id)',
      )
      .eq('org_id', orgId)
      .in('id', part),
  );
  const events = data.flatMap((row): Array<CheckinEvent & { event_date: string }> =>
    row['events']
      ? [
          {
            ...row['events'],
            sessions: {
              id: row['id'],
              class_id: row['class_id'],
              status: row['status'],
              attendee_ids: row['attendee_ids'],
            } as CheckinEvent['sessions'],
          },
        ]
      : [],
  );
  const failed = error ?? (await backfillCheckinAttendance(supabase, orgId, events)).error;
  if (failed) console.error('[sessions/move] 補打卡出勤失敗:', failed.message);
}
