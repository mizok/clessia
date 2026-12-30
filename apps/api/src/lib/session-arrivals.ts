import type { SupabaseClient } from '@supabase/supabase-js';

import { loadAttendanceModes, type AttendanceMode } from './attendance-mode';

/**
 * 一筆到班打卡算不算到「這一堂」：打卡沒帶分校、或帶的就是這堂課的分校。
 *
 * 跟寫入那側（`writeDailyCheckin`）同一條：指名分校的打卡只替那個分校的課堂寫出勤，
 * 沒指名的寫當天全部。讀這側不照它走的話，A 校的卡會在 B 校老師的名單上變成「到了」，
 * 而 B 校那堂並沒有被寫成出席。
 */
export function checkinCoversSession(
  checkinCampusId: string | null,
  sessionCampusId: string | null,
): boolean {
  return checkinCampusId === null || checkinCampusId === sessionCampusId;
}

interface ArrivalSession {
  campusId: string | null;
  eventDate: string;
  endTime: string | null;
  /** 在籍、這堂紀錄是出席的人數（`summariseSessionsWithArrived`） */
  arrivedCount: number;
}

/**
 * 課堂列表每一列補上出勤模式與日到班的到班數（#1314 TS3）。
 *
 * **到班數讀出勤紀錄，不拿卡推**（#3227，擁有者 R1）：人改過的以人為準，跟到班名單、作業台、
 * 學生頁、家長端同一個答案。卡只回答「幾點到班」。隨堂點名的堂沒有這個數（null）。
 */
export async function annotateArrivals<T extends ArrivalSession>(
  supabase: SupabaseClient,
  orgId: string,
  sessions: readonly T[],
): Promise<
  | {
      data: Array<
        Omit<T, 'arrivedCount'> & { attendanceMode: AttendanceMode; checkedInCount: number | null }
      >;
      error: null;
    }
  | { data: null; error: { message: string } }
> {
  const campusIds = [
    ...new Set(sessions.map((s) => s.campusId).filter((id): id is string => !!id)),
  ];
  const { modes, error } = await loadAttendanceModes(supabase, orgId, campusIds);
  if (error) return { data: null, error };

  return {
    data: sessions.map(({ arrivedCount, ...s }) => {
      const attendanceMode = modes.ofSession(s.campusId, { date: s.eventDate, endTime: s.endTime });
      return {
        ...s,
        attendanceMode,
        checkedInCount: attendanceMode === 'daily_checkin' ? arrivedCount : null,
      };
    }),
    error: null,
  };
}
