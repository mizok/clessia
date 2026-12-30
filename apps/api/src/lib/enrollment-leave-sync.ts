import type { SupabaseClient } from '@supabase/supabase-js';
import type { Pool } from 'pg';

import { isCancelledSession, toSessionRows, type CancellableSession } from './cancelled-session';
import { splitReplacedRecords } from './leave-attendance';
import { LEAVE_WINDOW_COLUMNS, leaveCoversSession, toLeaveWindow } from './leave-covers-session';
import {
  ENROLLED_STATUSES,
  ENROLLED_STATUS_OR,
  ENROLLMENT_RANGE_COLUMNS,
  isOnSessionRoster,
  toEnrollmentRange,
  type EnrollmentRangeRow,
} from './session-roster';

/**
 * 報名轉成在籍時，把既有的假回補成 `on_leave`（從 `routes/enrollments.ts` 搬來，#1778）。
 * 轉在籍有兩條路 —— 報名建立／編輯／手動改狀態（`routes/enrollments.ts`）與第一筆收款
 * （`routes/invoices.ts`，`lib/record-payment.ts`）—— 兩條的副作用要一樣，所以放 lib 共用。
 */

interface EnrollmentLeaveRequestRow {
  start_date: string;
  end_date: string;
  start_time?: string | null;
  end_time?: string | null;
  /** 綁定堂次（#1114）。有綁定的假不回補 —— 它綁的是具體那幾堂，新報名班的堂不在意圖內 */
  leave_request_sessions?: ReadonlyArray<{ session_id: string }> | null;
}

interface LeaveSyncSession extends CancellableSession {
  /** 補課名單（#3471） */
  readonly attendee_ids?: readonly string[] | null;
}

interface EnrollmentEventRow {
  id: string;
  event_date: string;
  start_time?: string | null;
  end_time?: string | null;
  /** 停課的課堂不回補 `on_leave`（#568）—— 規則與退化方向見 `lib/cancelled-session.ts` */
  sessions?: LeaveSyncSession | LeaveSyncSession[] | null;
}

/**
 * 報名建立／編輯時，把既有假單回補成 `on_leave`。
 *
 * **停課的課堂不回補**（#568）：這是「停課只改一個欄位」那族的第三個寫入點 ——
 * 觸發路徑跟 `routes/leaves.ts` 不同（那邊是建立請假，這邊是建立報名），
 * 但寫出來的是同一種語意矛盾的紀錄。規則與「沒帶 status 就照舊寫」的理由
 * 都在 `lib/cancelled-session.ts`。
 *
 * **單日假有寫時段的，只補時段蓋到的堂**（#3537）：判斷跟建立請假、點名名單共用 `leaveCoversSession`。
 */
export function buildEnrollmentLeaveAttendanceUpserts(input: {
  orgId: string;
  studentId: string;
  recordedBy: string | null;
  events: ReadonlyArray<EnrollmentEventRow>;
  leaves: ReadonlyArray<EnrollmentLeaveRequestRow>;
}) {
  // 綁定堂次的假綁的是具體那幾堂，不回補
  const windows = input.leaves
    .map((leaveRow) => toLeaveWindow({ ...leaveRow }))
    .filter((leave) => leave.boundSessions.length === 0);
  return input.events
    .filter(
      (eventRow) =>
        !toSessionRows(eventRow.sessions).some(isCancelledSession) &&
        windows.some((leave) =>
          leaveCoversSession(leave, {
            sessionId: null,
            date: eventRow.event_date,
            startTime: eventRow.start_time ?? null,
            endTime: eventRow.end_time ?? null,
          }),
        ),
    )
    .map((eventRow) => ({
      org_id: input.orgId,
      student_id: input.studentId,
      event_id: eventRow.id,
      status: 'on_leave' as const,
      recorded_by: input.recordedBy,
      recorded_by_role: 'system' as const,
    }));
}

export async function syncLeaveAttendanceForEnrollment(params: {
  supabase: SupabaseClient;
  orgId: string;
  studentId: string;
  classId: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  recordedBy: string | null;
}) {
  const { supabase, orgId, studentId, classId, effectiveFrom, effectiveTo, recordedBy } = params;

  let leaveQuery = supabase
    .from('leave_requests')
    .select(LEAVE_WINDOW_COLUMNS)
    .eq('org_id', orgId)
    .eq('student_id', studentId)
    .gte('end_date', effectiveFrom);

  if (effectiveTo) {
    leaveQuery = leaveQuery.lte('start_date', effectiveTo);
  }

  const { data: leaves, error: leaveError } = await leaveQuery;
  if (leaveError || !leaves || leaves.length === 0) {
    return;
  }

  const overlappingLeaves = (leaves as EnrollmentLeaveRequestRow[]).filter(
    (leaveRow) => !effectiveTo || leaveRow.start_date <= effectiveTo,
  );
  if (overlappingLeaves.length === 0) {
    return;
  }

  const firstLeaveDate = overlappingLeaves.map((leaveRow) => leaveRow.start_date).sort()[0];
  const lastLeaveDate = overlappingLeaves
    .map((leaveRow) => leaveRow.end_date)
    .sort()
    .at(-1);

  const dateFrom = effectiveFrom > firstLeaveDate ? effectiveFrom : firstLeaveDate;
  const dateTo = effectiveTo
    ? effectiveTo < (lastLeaveDate ?? effectiveTo)
      ? effectiveTo
      : (lastLeaveDate ?? effectiveTo)
    : lastLeaveDate;

  if (!dateTo || dateFrom > dateTo) {
    return;
  }

  // 停權期間、繳費前的堂不補（R47，#3402）：剛恢復、剛繳費時起訖已經寫好，那幾堂不算請假
  const { data: enrollments, error: enrollmentError } = await supabase
    .from('enrollments')
    .select(ENROLLMENT_RANGE_COLUMNS)
    .eq('org_id', orgId)
    .eq('student_id', studentId)
    .eq('class_id', classId)
    .in('status', ENROLLED_STATUSES)
    .or(ENROLLED_STATUS_OR);
  if (enrollmentError || !enrollments) {
    return;
  }
  const ranges = (enrollments as unknown as EnrollmentRangeRow[]).map(toEnrollmentRange);

  const { data: events, error: eventError } = await supabase
    .from('events')
    // `status` 是給 `isCancelledSession` 排除停課用的 —— 少撈它不會報錯，
    // 只會讓那道過濾靜靜地什麼都不做。理由見 `lib/cancelled-session.ts`。
    .select('id, event_date, start_time, end_time, sessions!inner(class_id, status, attendee_ids)')
    .eq('org_id', orgId)
    .eq('event_type', 'session')
    .eq('sessions.class_id', classId)
    .gte('event_date', dateFrom)
    .lte('event_date', dateTo);

  if (eventError || !events || events.length === 0) {
    return;
  }

  const attendanceUpserts = buildEnrollmentLeaveAttendanceUpserts({
    orgId,
    studentId,
    recordedBy,
    // `sessions` 要一起傳下去 —— 這裡是最容易把 status 弄丟的地方
    events: (events as EnrollmentEventRow[]).filter((ev) =>
      ranges.some((range) =>
        // 補課沒排他的不寫（#3471）
        toSessionRows(ev.sessions).some((s) =>
          isOnSessionRoster(range, studentId, {
            date: ev.event_date,
            startTime: ev.start_time ?? null,
            endTime: ev.end_time ?? null,
            attendeeIds: s.attendee_ids,
          }),
        ),
      ),
    ),
    leaves: overlappingLeaves,
  });

  if (attendanceUpserts.length === 0) {
    return;
  }

  // 蓋掉的原值要記下來，撤假時還原（#3228）
  const {
    plain,
    replacing,
    error: readError,
  } = await splitReplacedRecords(supabase, orgId, attendanceUpserts);
  if (readError) throw readError;
  for (const rows of [plain, replacing]) {
    if (rows.length === 0) continue;
    const { error: attendanceError } = await supabase
      .from('attendance_records')
      .upsert(rows, { onConflict: 'event_id,student_id' });
    if (attendanceError) throw attendanceError;
  }
}

/**
 * 整批直接正式時補請假出勤（#3592）。先用一句 SQL 找出有假的人，只對他們補：
 * 逐人跑的話 Workers 免費方案一次請求 50 個 subrequest 不夠。
 * ponytail: 有假的人仍逐位補（每位約 5 個），同一批超過八、九位有假會不夠；真的遇到再整批寫成 SQL
 */
export async function syncLeaveAttendanceForBatch(
  pool: Pool,
  params: {
    supabase: SupabaseClient;
    orgId: string;
    studentIds: readonly string[];
    classId: string;
    effectiveFrom: string;
    recordedBy: string | null;
  },
): Promise<void> {
  const { studentIds, ...rest } = params;
  const { rows } = await pool.query<{ student_id: string }>(
    `SELECT DISTINCT student_id FROM leave_requests
      WHERE org_id = $1 AND student_id = ANY($2::uuid[]) AND end_date >= $3::date`,
    [params.orgId, studentIds, params.effectiveFrom],
  );
  for (const { student_id: studentId } of rows) {
    await syncLeaveAttendanceForEnrollment({ ...rest, studentId, effectiveTo: null });
  }
}
