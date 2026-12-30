import {
  attendanceModes,
  parseCardPeriods,
  type AttendanceMode,
  type AttendanceModes,
} from '../lib/attendance-mode';

/** 假資料用：一直是這種點名方式的分校，`campuses.card_periods` 讀回來的樣子（#3493） */
export const cardPeriodsOf = (mode: AttendanceMode): string =>
  mode === 'daily_checkin' ? '{("1999-12-31 16:00:00+00",)}' : '{}';

/** 假資料用：這幾間一直是刷卡，其他的都是隨堂點名 */
export const modesWithDaily = (...campusIds: string[]): AttendanceModes =>
  attendanceModes(
    new Map(campusIds.map((id) => [id, parseCardPeriods(cardPeriodsOf('daily_checkin'))])),
  );
