import type {
  WithdrawalPlan,
  WithdrawalPlanInvoice,
  WithdrawInput,
} from '@core/enrollments.service';

export type InvoiceChoice = WithdrawInput['invoices'][number]['choice'];

export interface InvoiceOption {
  readonly value: InvoiceChoice;
  readonly label: string;
  readonly amount: number;
}

/**
 * 這張帳單能選什麼。結果一樣的選項只留一個：課都上過的舊月份，「只收已上的」就是「全部照收」；
 * 一堂都沒上的月份，「只收已上的」就是「都不收了」。第一個是預設。
 */
export function invoiceOptions(
  invoice: Pick<WithdrawalPlanInvoice, 'amount' | 'usedAmount'>,
): InvoiceOption[] {
  const used = { value: 'used' as const, label: '只收已上的', amount: invoice.usedAmount };
  const full = { value: 'full' as const, label: '全部照收', amount: invoice.amount };
  const none = { value: 'none' as const, label: '都不收了', amount: 0 };
  if (invoice.amount === 0) return [full];
  if (invoice.usedAmount >= invoice.amount) return [full, none];
  if (invoice.usedAmount === 0) return [none, full];
  return [used, full, none];
}

/** 「12 月學費」「秋季班學費」「堂數」；手動開、看不出哪一期的附上帳單編號 */
export function invoiceTitle(invoice: WithdrawalPlanInvoice): string {
  if (invoice.type === 'session_pack') return '堂數';
  if (invoice.periodMonth) return `${Number(invoice.periodMonth.slice(5, 7))} 月學費`;
  if (invoice.periodName) return `${invoice.periodName}學費`;
  return ['學費', invoice.invoiceNo].filter(Boolean).join(' ');
}

export function usageText({ type, usage }: Pick<WithdrawalPlanInvoice, 'type' | 'usage'>): string {
  const { used, total, unit, missed } = usage;
  if (total === 0) return type === 'session_pack' ? '看不出用了幾堂' : '看不出上了幾堂';
  if (type === 'session_pack') return `用掉 ${used} 堂、剩 ${total - used} 堂`;
  if (missed > 0) return `讀了 ${used}／${total} 天，扣掉沒來的 ${missed} 堂`;
  if (used === 0) return '還沒開始上';
  if (used >= total) return '課都上過了';
  return unit === 'day' ? `讀了 ${used}／${total} 天` : `上了 ${used}／${total} 堂`;
}

/**
 * 退班之後的合計，算法同伺服器（`withdraw-settlement.ts`）。一張多繳不拿去抵另一張：兩邊分開加。
 * 取消的餐只扣在它所在的那張；在別張帳單上的不算進來（畫面另外寫）。
 */
export function settle(
  plan: Pick<WithdrawalPlan, 'open' | 'refundable' | 'meals' | 'unbilledMeals'>,
  choiceOf: (invoice: WithdrawalPlanInvoice) => InvoiceOption,
  isCancelled: (date: string) => boolean,
): { readonly due: number; readonly refund: number } {
  const mealsOff = (id: string) =>
    plan.meals
      .filter((meal) => meal.invoiceId === id && isCancelled(meal.date))
      .reduce((sum, meal) => sum + meal.unitPrice, 0);
  // 還沒開進帳單、又不取消的餐，之後會收
  let due = plan.meals
    .filter((meal) => meal.invoiceId === null && !isCancelled(meal.date))
    .reduce((sum, meal) => sum + meal.unitPrice, plan.unbilledMeals.amount);
  let refund = 0;
  for (const invoice of plan.open) {
    const rest =
      choiceOf(invoice).amount + invoice.othersAmount - mealsOff(invoice.id) - invoice.netPaid;
    if (rest > 0) due += rest;
    else refund -= rest;
  }
  for (const invoice of plan.refundable) refund += invoice.refund + mealsOff(invoice.id);
  return { due, refund };
}
