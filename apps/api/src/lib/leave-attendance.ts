import { addMonthsToDateString, getCurrentTaipeiDateString } from './taipei-date';
import type { SupabaseClient } from '@supabase/supabase-js';

import { isCancelledSession, toSessionRows, type CancellableSession } from './cancelled-session';
import { leaveCoversSession, type LeaveWindow } from './leave-covers-session';
import { isOnSessionRoster, toEnrollmentRange, type EnrollmentRangeRow } from './session-roster';

/**
 * 請假的**判準**（#1695）：管理端（`routes/leaves.ts`）與家長端（`routes/parent/leaves.ts`）共用。
 *
 * 共用的是「這張假蓋到哪幾堂、要寫哪些 `on_leave`」，**不是讀寫**：管理端用原始 client，
 * 家長端一律走 `childDb`（A19）。出勤連動已經有好幾條寫入路徑，判準要是兩邊各寫一份，
 * 「請假蓋到哪幾堂」不同步的症狀會出現在扣堂和月結，離原因很遠（`20260902020758` 檔頭）。
 */

export interface LeaveValidationInput {
  readonly startDate: string;
  readonly endDate: string;
  readonly startTime?: string | null;
  readonly endTime?: string | null;
}

export interface LeaveAttendanceSessionRow extends CancellableSession {
  /** 查詢有選就有；單元測試的 fixture 可以省略 */
  readonly id?: string;
  readonly class_id: string;
  /** 補課名單（#3471）。**漏撈會替沒排的人寫請假** */
  readonly attendee_ids?: readonly string[] | null;
}

export interface LeaveAttendanceEventRow {
  readonly id: string;
  readonly event_date: string;
  readonly start_time: string | null;
  readonly end_time: string | null;
  readonly sessions: LeaveAttendanceSessionRow | LeaveAttendanceSessionRow[] | null;
}

export interface LeaveAttendanceEnrollmentRow extends EnrollmentRangeRow {
  readonly class_id: string;
}

export interface BuildLeaveAttendanceUpsertsInput {
  readonly orgId: string;
  readonly studentId: string;
  readonly recordedBy: string;
  readonly events: ReadonlyArray<LeaveAttendanceEventRow>;
  readonly enrollments: ReadonlyArray<LeaveAttendanceEnrollmentRow>;
}

/** 請假結束日最多到今天起幾個月（擁有者 12-25 R27，#3363）；更久的停課由行政辦停權 */
const LEAVE_MAX_MONTHS = 3;

/** 結束日超過上限 → 寫出最晚哪天；沒超過回 null。家長、行政、勾堂次的假同一支 */
export function leaveTooFarError(endDate: string): string | null {
  const latest = addMonthsToDateString(getCurrentTaipeiDateString(), LEAVE_MAX_MONTHS);
  if (endDate <= latest) return null;
  const [y, m, d] = latest.split('-').map(Number);
  return `請假最晚只能請到 ${y}/${m}/${d}（今天起 ${LEAVE_MAX_MONTHS} 個月）`;
}

export function getLeaveValidationError(input: LeaveValidationInput): string | null {
  if (input.endDate < input.startDate) {
    return '結束日期不可早於開始日期';
  }

  if (
    input.startDate === input.endDate &&
    input.startTime &&
    input.endTime &&
    input.endTime < input.startTime
  ) {
    return '同一天請假的結束時間不可早於開始時間';
  }

  return leaveTooFarError(input.endDate);
}

export function buildLeaveAttendanceUpserts(input: BuildLeaveAttendanceUpsertsInput) {
  return input.events
    .filter((eventRow) =>
      input.enrollments.some((enrollment) => {
        const sessionRows = toSessionRows(eventRow.sessions);

        return sessionRows.some(
          (sessionRow) =>
            enrollment.class_id === sessionRow.class_id &&
            !isCancelledSession(sessionRow) &&
            isOnSessionRoster(toEnrollmentRange(enrollment), input.studentId, {
              date: eventRow.event_date,
              startTime: eventRow.start_time,
              endTime: eventRow.end_time,
              attendeeIds: sessionRow.attendee_ids,
            }),
        );
      }),
    )
    .map((eventRow) => ({
      org_id: input.orgId,
      student_id: input.studentId,
      event_id: eventRow.id,
      status: 'on_leave' as const,
      recorded_by: input.recordedBy,
      recorded_by_role: 'system',
    }));
}

/** 這張假蓋不蓋得到這個 event（跟 roster 推導同一支判斷：綁定堂次、單日時間窗） */
export function coversEvent(window: LeaveWindow, ev: Record<string, any>): boolean {
  return leaveCoversSession(window, {
    sessionId: toSessionRows(ev['sessions'] as { id: string } | null)[0]?.id ?? null,
    date: ev['event_date'] as string,
    startTime: (ev['start_time'] as string | null) ?? null,
    endTime: (ev['end_time'] as string | null) ?? null,
  });
}

interface OnLeaveRow {
  readonly org_id: string;
  readonly event_id: string;
  readonly student_id: string;
  readonly status: 'on_leave';
  readonly recorded_by: string | null;
  readonly recorded_by_role: 'system';
}

/**
 * 走 PostgREST 補寫 `on_leave` 的兩條路（批次點名、報名連動）寫之前先分兩批（#3228）：
 * 會蓋掉既有紀錄的帶上 `replaced_*` 原值，其他的不提那三欄。**兩批要分開 upsert** ——
 * 混在同一批的話，沒帶的那幾列會被補成 NULL，把請假當下記的原值洗掉。
 *
 * `only: 'system'`：只把系統寫的（刷卡）當原值。點名時取消「有來」也會走到補寫，
 * 那筆 `present` 是人剛剛收回的標記，撤假時不該還原回去。
 */
export async function splitReplacedRecords(
  supabase: SupabaseClient,
  orgId: string,
  rows: readonly OnLeaveRow[],
  only?: 'system',
): Promise<{
  plain: OnLeaveRow[];
  replacing: Array<
    OnLeaveRow & {
      replaced_status: string;
      replaced_by: string | null;
      replaced_by_role: string | null;
    }
  >;
  error: { message: string } | null;
}> {
  if (rows.length === 0) return { plain: [], replacing: [], error: null };
  let query = supabase
    .from('attendance_records')
    .select('event_id, student_id, status, recorded_by, recorded_by_role')
    .eq('org_id', orgId)
    .in('event_id', [...new Set(rows.map((r) => r.event_id))])
    .in('student_id', [...new Set(rows.map((r) => r.student_id))])
    .neq('status', 'on_leave');
  if (only) query = query.eq('recorded_by_role', only);
  const { data, error } = await query;
  if (error) return { plain: [], replacing: [], error };

  const key = (r: { event_id: string; student_id: string }) => `${r.event_id}:${r.student_id}`;
  const existing = new Map(
    (
      (data ?? []) as Array<{
        event_id: string;
        student_id: string;
        status: string;
        recorded_by: string | null;
        recorded_by_role: string | null;
      }>
    ).map((r) => [key(r), r]),
  );
  return {
    plain: rows.filter((r) => !existing.has(key(r))),
    replacing: rows.flatMap((r) => {
      const old = existing.get(key(r));
      return old
        ? [
            {
              ...r,
              replaced_status: old.status,
              replaced_by: old.recorded_by,
              replaced_by_role: old.recorded_by_role,
            },
          ]
        : [];
    }),
    error: null,
  };
}
