import type { AttendanceMode } from '../lib/attendance-mode';

/** 假資料用：一直是這種點名方式的分校，`campuses.card_periods` 讀回來的樣子（#3493） */
export const cardPeriodsOf = (mode: AttendanceMode): string =>
  mode === 'daily_checkin' ? '{("1999-12-31 16:00:00+00",)}' : '{}';
