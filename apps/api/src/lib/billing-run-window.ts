import { addDaysToDateString } from './taipei-date';

/** 期繳：開始日在今天起幾天內的期才開得了帳（跟前端對話框列期的窗一致） */
export const PERIOD_BILLING_LEAD_DAYS = 45;

/** 月繳最多開到「下個月」：月份（`yyyy-MM` 或 `yyyy-MM-dd`）晚於今天所在月的下個月就是太早 */
export function monthTooFarAhead(periodMonth: string, today: string): boolean {
  const [y, m] = today.split('-').map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  return periodMonth.slice(0, 7) > next;
}

/** 期繳：開始日晚於今天＋45 天就是太早 */
export function periodTooFarAhead(startDate: string, today: string): boolean {
  return startDate > addDaysToDateString(today, PERIOD_BILLING_LEAD_DAYS);
}
