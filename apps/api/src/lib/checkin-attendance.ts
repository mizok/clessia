import type { SupabaseClient } from '@supabase/supabase-js';

import { loadAttendanceModes, type AttendanceModes } from './attendance-mode';
import { isCancelledSession, toSessionRows } from './cancelled-session';
import {
  enrolledEventIds,
  type ClassEnrollmentRow,
  type EnrolledEventInput,
} from './enrolled-events';
import { inChunks } from './in-chunks';
import {
  LEAVE_WINDOW_COLUMNS,
  leaveCoversSession,
  toLeaveWindow,
  type LeaveWindow,
} from './leave-covers-session';
import { checkinCoversSession } from './session-arrivals';
import { ENROLLED_STATUSES, ENROLLED_STATUS_OR, ENROLLMENT_RANGE_COLUMNS } from './session-roster';
import { getCurrentTaipeiDateString, taipeiDateOf, taipeiTimeOf } from './taipei-date';
import { TRIAL_ROSTER_STATUSES } from './trial-roster';
import { noticeWaivedAttended } from './waived-attended';

export interface CheckinEvent extends EnrolledEventInput {
  campus_id?: string | null;
}

/** 一張到班卡，與判斷「它蓋到哪幾堂」要的原料 */
export interface CheckinCard {
  studentId: string;
  campusId: string | null;
  recordedBy: string | null;
  /**
   * 哪幾堂算他有來（擁有者 12-24，#3227）：到班時刻 → 只算那時還沒下課的課；
   * 堂次清單 → 行政補登時勾的那幾堂；`'all'` → 過去日期的補登沒帶清單
   */
  cameTo: { at: string } | { sessionIds: readonly string[] } | 'all';
  /** 行政代刷時沒勾的堂（#3318）：不自動寫出席；人點名、老師按「他到了」照舊 */
  untickedSessionIds: readonly string[];
  /** 他的在籍報名（呼叫端先濾 `ENROLLED_STATUSES`） */
  enrollments: ReadonlyArray<ClassEnrollmentRow>;
  /** 他當天試聽的堂（#3230）：沒報名也寫出席；試聽不能請假，不看假單 */
  trialSessionIds: readonly string[];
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
  modes: Pick<AttendanceModes, 'ofSession'>;
  cards: readonly CheckinCard[];
}

const CARD_COLUMNS = 'campus_id, checked_in_by, checked_in_at, unticked_session_ids';

/** `CARD_COLUMNS` 的一列 → `date` 那天的卡本身那幾欄 */
export const fromCardRow = (card: Record<string, any>, date: string) => ({
  campusId: (card['campus_id'] as string | null) ?? null,
  recordedBy: (card['checked_in_by'] as string | null) ?? null,
  // 過去日期的補登，卡上記的是按補登那一刻，不是到班時刻，不能拿來比下課時間（同打卡那支的 `'all'`）
  cameTo:
    taipeiDateOf(card['checked_in_at']) === date
      ? { at: card['checked_in_at'] as string }
      : ('all' as const),
  untickedSessionIds: (card['unticked_session_ids'] as string[] | null) ?? [],
});

/** 這堂是不是刷卡的課：看它的下課時刻（#3493） */
const isDailyEvent = (
  modes: Pick<AttendanceModes, 'ofSession'>,
  date: string,
  event: CheckinEvent,
): boolean =>
  modes.ofSession(event.campus_id, { date, endTime: event.end_time ?? null }) === 'daily_checkin';

/** 試聽的那幾堂；停課的不算 */
function trialEventIds(events: readonly CheckinEvent[], trialSessionIds: readonly string[]) {
  return events
    .filter((event) =>
      toSessionRows<{ id?: string; status?: string | null }>(event.sessions as never).some(
        (s) => !!s.id && trialSessionIds.includes(s.id) && !isCancelledSession(s),
      ),
    )
    .map((event) => event.id);
}

function cameToSession(
  cameTo: CheckinCard['cameTo'],
  session: { sessionId: string | null; endTime: string | null },
): boolean {
  if (cameTo === 'all') return true;
  if ('sessionIds' in cameTo) {
    return session.sessionId !== null && cameTo.sessionIds.includes(session.sessionId);
  }
  return session.endTime === null || taipeiTimeOf(cameTo.at) < session.endTime;
}

/**
 * 到班卡該寫當天哪幾堂的出勤 —— **「一張卡寫哪幾堂」只有這一份**（#3210）。
 * 打卡當下（`writeDailyCheckin`）、打卡後才建出 event 的課（`backfillCheckinAttendance`）、
 * 復課的堂（`lib/uncancel-attendance.ts`）、撤假的堂（`routes/leaves.ts`，#3256）都走它。
 *
 * - 隨堂點名的課不寫（rules/attendance-rules.md 1.2），只寫實際有報名（`enrolledEventIds`）或試聽、沒停課的課
 * - 被假單蓋到的寫 `on_leave` 不寫 `present`（#1201）：請假連動只寫得到建單當下**已經存在**的 event
 * - 他沒來上的（`cameTo` 不含、或行政代刷時沒勾）不寫出席，留著沒有紀錄
 * - **只補沒有的，不動已經存在的**：掃碼是機器讀到一張卡，不該推翻老師的判斷。
 *   取消打卡只刪 `present`，這裡寫的 `on_leave` 跟著假單走
 */
export function checkinAttendanceRows(input: CheckinAttendanceInput): CheckinAttendanceRow[] {
  const daily = input.events.filter((e) => isDailyEvent(input.modes, input.date, e));
  const eventById = new Map(daily.map((event) => [event.id, event]));

  return input.cards.flatMap((card) => {
    const covered = daily.filter((e) => checkinCoversSession(card.campusId, e.campus_id ?? null));
    const enrolled = new Set(
      enrolledEventIds(covered, card.enrollments, input.date, card.studentId),
    );
    const eventIds = new Set([...enrolled, ...trialEventIds(covered, card.trialSessionIds)]);
    return [...eventIds].flatMap((eventId): CheckinAttendanceRow[] => {
      const event = eventById.get(eventId);
      const window = {
        sessionId: toSessionRows<{ id?: string }>(event?.sessions as never)[0]?.id ?? null,
        date: input.date,
        startTime: event?.start_time ?? null,
        endTime: event?.end_time ?? null,
      };
      const onLeave =
        enrolled.has(eventId) && card.leaves.some((leave) => leaveCoversSession(leave, window));
      const unticked =
        window.sessionId !== null && card.untickedSessionIds.includes(window.sessionId);
      if (!onLeave && (unticked || !cameToSession(card.cameTo, window))) return [];
      return [
        {
          org_id: input.orgId,
          student_id: card.studentId,
          event_id: eventId,
          status: onLeave ? 'on_leave' : 'present',
          recorded_by: card.recordedBy,
          recorded_by_role: 'system',
        },
      ];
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

  const { data: inserted, error } = await supabase
    .from('attendance_records')
    .upsert([...rows], { onConflict: 'student_id,event_id', ignoreDuplicates: true })
    .select('event_id, student_id, status');
  // 只回真的補進去的：本來就有紀錄的不算「變成」出席（#3475）
  await noticeWaivedAttended(
    supabase,
    rows[0]!.org_id,
    ((inserted ?? []) as Array<{ event_id: string; student_id: string; status: string }>)
      .filter((r) => r.status === 'present')
      .map((r) => ({ eventId: r.event_id, studentId: r.student_id })),
  );
  return {
    eventIds: rows.map((row) => row.event_id),
    studentIds: [...new Set(rows.map((row) => row.student_id))],
    error,
  };
}

/**
 * 剛建出來的 event 裡屬於**今天**的，替已經打過卡的在籍學生與試聽生補出勤（#3210、#3230）：打完卡才加開的課，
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
 * `date` 這天的 `events`，替當天有卡、在籍的學生補出勤（只補沒有的）。加開（#3210）、復課（#3229）、繳費轉正式（#3376，`only` 那一位）共用。
 * `studentIds` 只在寫入那一步失敗時有：是哪些人沒補到；更早就失敗的不知道是誰。
 */
export async function fillAttendanceFromCards(
  supabase: SupabaseClient,
  orgId: string,
  date: string,
  events: ReadonlyArray<CheckinEvent>,
  only?: { readonly studentId: string },
): Promise<{ error: { message: string } | null; studentIds?: string[] }> {
  const planned = await planAttendanceFromCards(supabase, orgId, date, events, only);
  if (planned.error) return { error: planned.error };
  const written = await insertRows(supabase, planned.rows);
  return written.error ? { error: written.error, studentIds: written.studentIds } : { error: null };
}

/**
 * 上面那支的**只讀**那半：讀當天的卡，算出該寫哪幾筆。撤假要跟改假單同一筆交易寫，所以分開（#3256）。
 * `only`：只算這一位的在籍報名；撤假時另外當作 `withoutLeaveId` 那張假已經不在。
 */
export async function planAttendanceFromCards(
  supabase: SupabaseClient,
  orgId: string,
  date: string,
  events: ReadonlyArray<CheckinEvent>,
  only?: { readonly studentId: string; readonly withoutLeaveId?: string },
): Promise<{ rows: CheckinAttendanceRow[]; error: { message: string } | null }> {
  if (events.length === 0) return { rows: [], error: null };

  const campusIds = [...new Set(events.flatMap((e) => (e.campus_id ? [e.campus_id] : [])))];
  const { modes, error: modeError } = await loadAttendanceModes(supabase, orgId, campusIds);
  if (modeError) return { rows: [], error: modeError };
  const daily = events.filter((e) => isDailyEvent(modes, date, e));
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
        `student_id, class_id, ${ENROLLMENT_RANGE_COLUMNS},
         students!inner(daily_checkins!inner(${CARD_COLUMNS}), leave_requests(id, ${LEAVE_WINDOW_COLUMNS}))`,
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
  // 撤假只看這一位的在籍報名：試聽不能請假，沒有假可撤
  const trialSessions = only
    ? []
    : daily.flatMap((e) =>
        toSessionRows<{ id?: string }>(e.sessions as never).flatMap((s) => (s.id ? [s.id] : [])),
      );
  const trials = await inChunks<Record<string, any>>(trialSessions, (part) =>
    supabase
      .from('trial_sessions')
      .select(
        `session_id, trial_requests!inner(student_id,
           students!inner(daily_checkins!inner(${CARD_COLUMNS})))`,
      )
      .eq('trial_requests.org_id', orgId)
      .in('trial_requests.status', TRIAL_ROSTER_STATUSES)
      .in('session_id', part)
      .eq('trial_requests.students.daily_checkins.checkin_date', date),
  );
  if (trials.error) return { rows: [], error: trials.error };

  const cards = data.flatMap((row): CheckinCard[] => {
    const student = Array.isArray(row['students']) ? row['students'][0] : row['students'];
    const leaves = ((student?.leave_requests ?? []) as Record<string, unknown>[])
      .filter((leave) => leave['id'] !== only?.withoutLeaveId)
      .map(toLeaveWindow);
    return ((student?.daily_checkins ?? []) as Array<Record<string, unknown>>).map((card) => ({
      ...fromCardRow(card, date),
      studentId: row['student_id'] as string,
      enrollments: [row as ClassEnrollmentRow],
      trialSessionIds: [],
      leaves,
    }));
  });
  // 排在報名後面：同一堂兩邊都有時以在籍那筆為準（`ignoreDuplicates` 留第一筆）
  for (const row of trials.data) {
    const request = row['trial_requests'];
    for (const card of request.students.daily_checkins as Array<Record<string, unknown>>) {
      cards.push({
        ...fromCardRow(card, date),
        studentId: request.student_id as string,
        enrollments: [],
        trialSessionIds: [row['session_id'] as string],
        leaves: [],
      });
    }
  }
  return {
    rows: checkinAttendanceRows({ orgId, date, events: daily, modes, cards }),
    error: null,
  };
}
