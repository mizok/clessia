import type { SupabaseClient } from '@supabase/supabase-js';

import { ensureAttendanceSessionEvents } from './attendance-session-events';
import { fillAttendanceFromCards, type CheckinEvent } from './checkin-attendance';
import { inChunks } from './in-chunks';
import { getCurrentTaipeiDateString } from './taipei-date';

/**
 * 復課的堂，替當天已經打過卡的在籍學生補出勤（#3229）。停課期間刷卡只記到班、不寫這堂的出席，
 * 而那張卡不會再刷第二次 —— 不補的話他人到了卻沒有出席，也不扣堂。沒卡的不動。
 *
 * 跟 #3210 的加開不同，**過去的日子也補**：停課誤按常常隔天才發現。還沒到的日子沒有卡，不用看。
 * 失敗只記 log：課已經恢復，回 500 會讓人以為沒恢復，而重按也不會再走到這裡。
 */
export async function fillUncancelledAttendance(
  supabase: SupabaseClient,
  orgId: string,
  restored: ReadonlyArray<{ id: string; class_id: string; session_date: string }>,
): Promise<void> {
  const today = getCurrentTaipeiDateString();
  const past = restored.filter((session) => session.session_date <= today);
  if (past.length === 0) return;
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
    return;
  }

  const { data, error } = await inChunks<Record<string, any>>(
    past.map((session) => session.id),
    (part) =>
      supabase
        .from('sessions')
        .select(
          'id, class_id, status, session_date, start_time, end_time, events!event_id(id, campus_id)',
        )
        .eq('org_id', orgId)
        .in('id', part)
        .not('event_id', 'is', null),
  );
  if (error) {
    console.error('[uncancel-attendance] 讀復課的堂失敗:', error.message);
    return;
  }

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
    const filled = await fillAttendanceFromCards(supabase, orgId, date, events);
    if (filled.error) {
      console.error(`[uncancel-attendance] ${date} 補打卡出勤失敗:`, filled.error.message);
    }
  }
}
