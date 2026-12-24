import type { SupabaseClient } from '@supabase/supabase-js';

import { resolveAttendanceModes, type AttendanceMode } from './attendance-mode';
import { toSessionRows } from './cancelled-session';
import {
  enrolledEventIds,
  type EnrolledEventInput,
  type EnrollmentRangeRow,
} from './enrolled-events';
import { inChunks } from './in-chunks';
import {
  LEAVE_WINDOW_COLUMNS,
  leaveCoversSession,
  toLeaveWindow,
  type LeaveWindow,
} from './leave-covers-session';
import { checkinCoversSession } from './session-arrivals';
import { ENROLLED_STATUSES, ENROLLED_STATUS_OR } from './session-roster';
import { getCurrentTaipeiDateString } from './taipei-date';

export interface CheckinEvent extends EnrolledEventInput {
  campus_id?: string | null;
  start_time?: string | null;
  end_time?: string | null;
}

/** 一張到班卡，與判斷「它蓋到哪幾堂」要的原料 */
export interface CheckinCard {
  studentId: string;
  campusId: string | null;
  recordedBy: string | null;
  /** 他的在籍報名（呼叫端先濾 `ENROLLED_STATUSES`） */
  enrollments: ReadonlyArray<EnrollmentRangeRow>;
  leaves: ReadonlyArray<LeaveWindow>;
}

/** 到班卡要寫的一筆出勤 */
export interface CheckinAttendanceRow {
  readonly org_id: string;
  readonly student_id: string;
  readonly event_id: string;
  readonly status: 'on_leave' | 'present';
  readonly recorded_by: string | null;
  readonly recorded_by_role: 'system';
}

interface CheckinAttendanceInput {
  orgId: string;
  date: string;
  events: readonly CheckinEvent[];
  modeOf: (campusId: string | null | undefined) => AttendanceMode;
  cards: readonly CheckinCard[];
}

/**
 * 到班卡該寫當天哪幾堂的出勤 —— **「一張卡寫哪幾堂」只有這一份**（#3210）。
 * 打卡當下（`writeDailyCheckin`）、打卡後才建出 event 的課（`backfillCheckinAttendance`）、
 * 復課的堂（`lib/uncancel-attendance.ts`）、撤假的堂（`routes/leaves.ts`，#3256）都走它。
 *
 * - 隨堂點名分校的課不寫（rules/attendance-rules.md 1.2），只寫實際有報名、沒停課的課（`enrolledEventIds`）
 * - 被假單蓋到的寫 `on_leave` 不寫 `present`（#1201）：請假連動只寫得到建單當下**已經存在**的 event
 * - **只補沒有的，不動已經存在的**：掃碼是機器讀到一張卡，不該推翻老師的判斷。
 *   取消打卡只刪 `present`，這裡寫的 `on_leave` 跟著假單走
 */
function checkinAttendanceRows(input: CheckinAttendanceInput): CheckinAttendanceRow[] {
  const daily = input.events.filter((e) => input.modeOf(e.campus_id) === 'daily_checkin');
  const eventById = new Map(daily.map((event) => [event.id, event]));

  return input.cards.flatMap((card) => {
    const covered = daily.filter((e) => checkinCoversSession(card.campusId, e.campus_id ?? null));
    return enrolledEventIds(covered, card.enrollments, input.date).map((eventId): CheckinAttendanceRow => {
      const event = eventById.get(eventId);
      const window = {
        sessionId: toSessionRows<{ id?: string }>(event?.sessions as never)[0]?.id ?? null,
        date: input.date,
        startTime: event?.start_time ?? null,
        endTime: event?.end_time ?? null,
      };
      return {
        org_id: input.orgId,
        student_id: card.studentId,
        event_id: eventId,
        status: card.leaves.some((leave) => leaveCoversSession(leave, window))
          ? 'on_leave'
          : 'present',
        recorded_by: card.recordedBy,
        recorded_by_role: 'system',
      };
    });
  });
}

/** 寫進去（只補沒有的）。回傳蓋到的 event id 與學生，都含本來就有紀錄的 */
export async function writeCheckinAttendance(
  supabase: SupabaseClient,
  input: CheckinAttendanceInput,
): Promise<{ eventIds: string[]; studentIds: string[]; error: { message: string } | null }> {
  return insertRows(supabase, checkinAttendanceRows(input));
}

async function insertRows(supabase: SupabaseClient, rows: readonly CheckinAttendanceRow[]) {
  if (rows.length === 0) return { eventIds: [], studentIds: [], error: null };

  const { error } = await supabase
    .from('attendance_records')
    .upsert([...rows], { onConflict: 'student_id,event_id', ignoreDuplicates: true });
  return {
    eventIds: rows.map((row) => row.event_id),
    studentIds: [...new Set(rows.map((row) => row.student_id))],
    error,
  };
}

/**
 * 剛建出來的 event 裡屬於**今天**的，替已經打過卡的在籍學生補出勤（#3210）：打完卡才加開的課，
 * 打卡當下還不存在，之後沒有別的地方會補。過去的日子不補 —— 那些課由人點名或補登。
 */
export async function backfillCheckinAttendance(
  supabase: SupabaseClient,
  orgId: string,
  created: ReadonlyArray<CheckinEvent & { event_date: string }>,
): Promise<{ error: { message: string } | null }> {
  const date = getCurrentTaipeiDateString();
  return fillAttendanceFromCards(
    supabase,
    orgId,
    date,
    created.filter((event) => event.event_date === date),
  );
}

/**
 * `date` 這天的 `events`，替當天有卡、在籍的學生補出勤（只補沒有的）。加開（#3210）與復課（#3229）共用。
 * `studentIds` 只在寫入那一步失敗時有：是哪些人沒補到；更早就失敗的不知道是誰。
 */
export async function fillAttendanceFromCards(
  supabase: SupabaseClient,
  orgId: string,
  date: string,
  events: ReadonlyArray<CheckinEvent>,
): Promise<{ error: { message: string } | null; studentIds?: string[] }> {
  const planned = await planAttendanceFromCards(supabase, orgId, date, events);
  if (planned.error) return { error: planned.error };
  const written = await insertRows(supabase, planned.rows);
  return written.error ? { error: written.error, studentIds: written.studentIds } : { error: null };
}

/**
 * 上面那支的**只讀**那半：讀當天的卡，算出該寫哪幾筆。撤假要跟改假單同一筆交易寫，所以分開（#3256）。
 * `only`：只算這一位，而且當作 `withoutLeaveId` 那張假已經不在。
 */
export async function planAttendanceFromCards(
  supabase: SupabaseClient,
  orgId: string,
  date: string,
  events: ReadonlyArray<CheckinEvent>,
  only?: { readonly studentId: string; readonly withoutLeaveId: string },
): Promise<{ rows: CheckinAttendanceRow[]; error: { message: string } | null }> {
  if (events.length === 0) return { rows: [], error: null };

  const campusIds = [...new Set(events.flatMap((e) => (e.campus_id ? [e.campus_id] : [])))];
  const modes = await resolveAttendanceModes(supabase, orgId, campusIds);
  if (modes.error) return { rows: [], error: modes.error };
  const daily = events.filter((e) => modes.modeOf(e.campus_id) === 'daily_checkin');
  if (daily.length === 0) return { rows: [], error: null };

  const classIds = [
    ...new Set(
      daily.flatMap((e) =>
        toSessionRows(e.sessions).flatMap((s) => (s.class_id ? [s.class_id] : [])),
      ),
    ),
  ];
  // 從這些班的報名出發、打卡用 `!inner` 篩：不必把一整天的打卡撈回來
  const { data, error } = await inChunks<Record<string, any>>(classIds, (part) => {
    const query = supabase
      .from('enrollments')
      .select(
        `student_id, class_id, effective_from, effective_to, last_day_until,
         students!inner(daily_checkins!inner(campus_id, checked_in_by), leave_requests(id, ${LEAVE_WINDOW_COLUMNS}))`,
      )
      .eq('org_id', orgId)
      .in('status', ENROLLED_STATUSES)
      .or(ENROLLED_STATUS_OR)
      .in('class_id', part)
      .eq('students.daily_checkins.checkin_date', date)
      .lte('students.leave_requests.start_date', date)
      .gte('students.leave_requests.end_date', date);
    return only ? query.eq('student_id', only.studentId) : query;
  });
  if (error) return { rows: [], error };

  const cards = data.flatMap((row): CheckinCard[] => {
    const student = Array.isArray(row['students']) ? row['students'][0] : row['students'];
    const leaves = ((student?.leave_requests ?? []) as Record<string, unknown>[])
      .filter((leave) => leave['id'] !== only?.withoutLeaveId)
      .map(toLeaveWindow);
    return ((student?.daily_checkins ?? []) as Array<Record<string, string | null>>).map(
      (card) => ({
        studentId: row['student_id'] as string,
        campusId: card['campus_id'] ?? null,
        recordedBy: card['checked_in_by'] ?? null,
        enrollments: [row as EnrollmentRangeRow],
        leaves,
      }),
    );
  });
  return {
    rows: checkinAttendanceRows({ orgId, date, events: daily, modeOf: modes.modeOf, cards }),
    error: null,
  };
}
