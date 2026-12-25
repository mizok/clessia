/**
 * 收款、開單、訂餐的日期邊界（擁有者 12-25 R31，#3368）。回 null＝可以；其他是 400 的回應內容。
 * `today` 是台北日期（`getCurrentTaipeiDateString()`）。
 */

const slash = (date: string) => date.split('-').map(Number).join('/');

/** 收款日、退費日、帳單開立日不晚於今天 */
export function futureDateError(
  field: 'paidAt' | 'issuedAt',
  date: string,
  today: string,
): { error: string; code: string } | null {
  if (date <= today) return null;
  const label = field === 'paidAt' ? '收款日期' : '開立日期';
  return {
    error: `${label}最晚只能填今天（${slash(today)}）`,
    code: field === 'paidAt' ? 'PAID_AT_IN_FUTURE' : 'ISSUED_AT_IN_FUTURE',
  };
}

/** 繳費期限不早於開立日。重開的帳單（#3296）例外：那條路徑不呼叫這支 */
export function dueBeforeIssueError(
  dueDate: string | null | undefined,
  issuedAt: string,
): { error: string; code: string } | null {
  if (!dueDate || dueDate >= issuedAt) return null;
  return { error: `繳費期限不能早於開立日（${slash(issuedAt)}）`, code: 'DUE_BEFORE_ISSUE' };
}

/** 訂餐最多到下個月底 */
export function mealDateTooFarError(
  date: string,
  today: string,
): { error: string; code: string } | null {
  const [year, month] = today.split('-').map(Number);
  // `month` 是 1 起算，這裡當 0 起算的「下個月」用；再下個月的第 0 天＝下個月底
  const latest = new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);
  if (date <= latest) return null;
  return { error: `訂餐最多只能填到下個月底（${slash(latest)}）`, code: 'MEAL_DATE_TOO_FAR' };
}
