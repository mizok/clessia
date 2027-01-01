import type { SupabaseClient } from '@supabase/supabase-js';

import { ensureAttendanceSessionEvents } from './attendance-session-events';
import { fillAttendanceFromCards, type CheckinEvent } from './checkin-attendance';
import { inChunks } from './in-chunks';
import type { ActivatedRow } from './record-payment';
import { getCurrentTaipeiDateString } from './taipei-date';
import { taipeiTimeNow } from './withdraw-enrollment';

/**
 * 復課的堂，替當天已經打過卡的在籍學生補出勤（#3229）。停課期間刷卡只記到班、不寫這堂的出席，
 * 而那張卡不會再刷第二次 —— 不補的話他人到了卻沒有出席，也不扣堂。沒卡的不動。
 *
 * 跟 #3210 的加開不同，**過去的日子也補**：停課誤按常常隔天才發現。還沒到的日子沒有卡，不用看。
 * 失敗不擋復課：課已經恢復，回 500 會讓人以為沒恢復，而重按也不會再走到這裡。改回**幾位沒補到**讓前端
 * 請人重刷或補點：`undefined` 全部補好、`null` 有失敗但不知道幾位（還沒讀到是哪些人就壞了）。
 */
export async function fillUncancelledAttendance(
  supabase: SupabaseClient,
  orgId: string,
  restored: ReadonlyArray<{ id: string; class_id: string; session_date: string }>,
  only?: { readonly studentId: string },
): Promise<number | null | undefined> {
  const today = getCurrentTaipeiDateString();
  const past = restored.filter((session) => session.session_date <= today);
  if (past.length === 0) return undefined;
  const dates = [...new Set(past.map((session) => session.session_date))].sort();

  // 停課期間不建 event（#123），所以先補；範圍是呼叫端已經授權過的那幾個班
  const ensured = await ensureAttendanceSessionEvents({
    supabase,
    orgId,
    campusScope: null,
    courseIdList: [],
    classIdList: [...new Set(past.map((session) => session.class_id))],
    statusList: ['scheduled', 'completed'],
    dateFromValue: dates[0],
    dateToValue: dates[dates.length - 1],
  });
  if (ensured.error) {
    console.error('[uncancel-attendance] 補出勤事件失敗:', ensured.error);
    return null;
  }

  const { data, error } = await inChunks<Record<string, any>>(
    past.map((session) => session.id),
    (part) =>
      supabase
        .from('sessions')
        .select(
          'id, class_id, status, attendee_ids, session_date, start_time, end_time, events!event_id(id, campus_id)',
        )
        .eq('org_id', orgId)
        .in('id', part)
        .not('event_id', 'is', null),
  );
  if (error) {
    console.error('[uncancel-attendance] 讀復課的堂失敗:', error.message);
    return null;
  }

  const failed = new Set<string>();
  let unknown = false;
  for (const date of dates) {
    const events = data
      .filter((row) => row['session_date'] === date)
      .map((row): CheckinEvent => ({
        id: row['events'].id,
        campus_id: row['events'].campus_id,
        start_time: row['start_time'],
        end_time: row['end_time'],
        sessions: row as CheckinEvent['sessions'],
      }));
    const filled = await fillAttendanceFromCards(supabase, orgId, date, events, only);
    if (filled.error) {
      console.error(`[uncancel-attendance] ${date} 補打卡出勤失敗:`, filled.error.message);
      if (filled.studentIds) filled.studentIds.forEach((id) => failed.add(id));
      else unknown = true;
    }
  }
  if (unknown) return null;
  return failed.size > 0 ? failed.size : undefined;
}

/**
 * 刷過卡的人當天繳費轉正式、或停權當天恢復（#3534）：**這一刻還沒下課**的課照卡補出席（擁有者 R38，#3376）。
 * 之前已經上完的課、之前幾天的不在這裡補：收款時列給行政勾（`lib/unpaid-arrivals.ts`，#3490）。失敗丟出來，由呼叫端記 log（收款、恢復已經成立）。
 */
export async function fillActivatedAttendance(
  supabase: SupabaseClient,
  orgId: string,
  activated: Pick<ActivatedRow, 'studentId' | 'classId'>,
): Promise<void> {
  const { data, error } = await supabase
    .from('sessions')
    .select('id, class_id, session_date')
    .eq('org_id', orgId)
    .eq('class_id', activated.classId)
    .eq('session_date', getCurrentTaipeiDateString())
    .in('status', ['scheduled', 'completed'])
    .gt('end_time', taipeiTimeNow());
  if (error) throw error;
  const failed = await fillUncancelledAttendance(supabase, orgId, data ?? [], {
    studentId: activated.studentId,
  });
  if (failed !== undefined) throw new Error('補出席失敗');
}
