import type {
  WithdrawalPlan,
  WithdrawalPlanInvoice,
  WithdrawalUnbilled,
} from '@core/enrollments.service';

/** 這張還有沒有可以少收的：課都上過、之後也沒有堂的，不問、照收（#3477 (d)） */
export function canWaive(
  invoice: Pick<WithdrawalPlanInvoice, 'usage' | 'laterSessions' | 'maxWaive'>,
): boolean {
  const { used, total } = invoice.usage;
  return invoice.maxWaive > 0 && (invoice.laterSessions > 0 || used < total);
}

/** 「12 月學費」「秋季班學費」「堂數」；手動開、看不出哪一期的附上帳單編號 */
export function invoiceTitle(
  invoice: Pick<WithdrawalPlanInvoice, 'periodMonth' | 'periodName'> &
    Partial<Pick<WithdrawalPlanInvoice, 'type' | 'invoiceNo'>>,
): string {
  if (invoice.type === 'session_pack') return '堂數';
  if (invoice.periodMonth) return `${Number(invoice.periodMonth.slice(5, 7))} 月學費`;
  if (invoice.periodName) return `${invoice.periodName}學費`;
  return ['學費', invoice.invoiceNo ?? null].filter(Boolean).join(' ');
}

export function usageText({
  type,
  usage,
}: Pick<WithdrawalPlanInvoice, 'usage'> & Partial<Pick<WithdrawalPlanInvoice, 'type'>>): string {
  const { used, total, unit } = usage;
  if (total === 0) return type === 'session_pack' ? '看不出用了幾堂' : '看不出上了幾堂';
  if (type === 'session_pack') return `用掉 ${used} 堂、剩 ${total - used} 堂`;
  if (used === 0) return '還沒開始上';
  if (used >= total) return '課都上過了';
  return unit === 'day' ? `讀了 ${used}／${total} 天` : `上了 ${used}／${total} 堂`;
}

/**
 * 退班之後的合計，算法同伺服器（`withdraw-settlement.ts`）。一張多繳不拿去抵另一張：兩邊分開加。
 * `waiveOf` 回這張少收多少（全部照收＝0）；還沒開帳的月照填的金額算進還要收。
 * 取消的餐只扣在它所在的那張；在別張帳單上的不算進來（畫面另外寫）。
 */
export function settle(
  plan: Pick<WithdrawalPlan, 'invoices' | 'meals' | 'unbilledMeals'>,
  waiveOf: (invoice: WithdrawalPlanInvoice) => number,
  unbilledTotal: number,
  isCancelled: (date: string) => boolean,
): { readonly due: number; readonly refund: number } {
  const mealsOff = (id: string) =>
    plan.meals
      .filter((meal) => meal.invoiceId === id && isCancelled(meal.date))
      .reduce((sum, meal) => sum + meal.unitPrice, 0);
  // 還沒開進帳單、又不取消的餐，之後會收
  // 吃過、還沒開進帳單的餐照收（#3521）
  let due =
    unbilledTotal +
    plan.meals
      .filter((meal) => meal.invoiceId === null && !isCancelled(meal.date))
      .reduce((sum, meal) => sum + meal.unitPrice, plan.unbilledMeals.amount);
  let refund = 0;
  for (const invoice of plan.invoices) {
    const rest =
      invoice.amount -
      waiveOf(invoice) +
      invoice.othersAmount -
      mealsOff(invoice.id) -
      invoice.netPaid;
    if (rest > 0) due += rest;
    else refund -= rest;
  }
  return { due, refund };
}

/**
 * 照收／少收原因那一格的標題（#3477 (d)）：填了少收、沒開帳的月填 0、或全部照收而還有課沒上，有一種就要寫；
 * 都沒有回 null＝不問。照收而還有課沒上的優先寫明幾堂。
 */
export function keepNoteLabel(
  picks: ReadonlyArray<{ readonly invoice: WithdrawalPlanInvoice; readonly waive: number | null }>,
  unbilled: ReadonlyArray<{ readonly row: WithdrawalUnbilled; readonly amount: number | null }>,
): string | null {
  const kept = picks.filter((p) => p.waive === null && canWaive(p.invoice));
  const left = kept.reduce((n, p) => n + p.invoice.laterSessions, 0);
  if (left > 0) return `還有 ${left} 堂沒上，照收的原因`;
  if (kept.length > 0) return '照收的原因';
  if (picks.some((p) => (p.waive ?? 0) > 0)) return '少收的原因';
  if (unbilled.some((u) => u.amount === 0)) return '不收的原因';
  return null;
}
