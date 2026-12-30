import type {
  WithdrawalPlan,
  WithdrawalPlanInvoice,
  WithdrawalUnbilled,
} from '@core/enrollments.service';

/** 這張還有沒有可以少收的：課都上過、之後也沒有堂、停權沒來的都處理過，不問、照收（#3477 (d)、#3580） */
export function canWaive(
  invoice: Pick<WithdrawalPlanInvoice, 'usage' | 'laterSessions' | 'maxWaive'>,
): boolean {
  const { used, total, suspended } = invoice.usage;
  return invoice.maxWaive > 0 && (invoice.laterSessions > 0 || suspended > 0 || used < total);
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

/** 停權沒來的堂分開寫（#3580）：只把數字變小的話，看不出另外幾堂是缺席還是停權 */
export function usageText({
  type,
  usage,
}: Pick<WithdrawalPlanInvoice, 'usage'> & Partial<Pick<WithdrawalPlanInvoice, 'type'>>): string {
  const { used, total, unit, suspended, handled } = usage;
  const missed = [
    suspended > 0 ? `停權沒來 ${suspended} 堂` : '',
    handled > 0 ? `停權沒來 ${handled} 堂（之前處理過）` : '',
  ].filter(Boolean);
  if (total === 0) {
    if (type === 'session_pack') return '看不出用了幾堂';
    if (used === 0) return '看不出上了幾堂';
    return [`上了 ${used} 堂`, ...missed, '後面的課還沒排，看不出共幾堂'].join('，');
  }
  if (type === 'session_pack') return `用掉 ${used} 堂、剩 ${total - used} 堂`;
  if (missed.length > 0) {
    return unit === 'day'
      ? `讀了 ${used}／${total} 天，其中${missed.join('、')}`
      : [`上了 ${used - handled} 堂`, ...missed, `這期共 ${total} 堂`].join('，');
  }
  if (used === 0) return '還沒開始上';
  if (used >= total) return '課都上過了';
  return unit === 'day' ? `讀了 ${used}／${total} 天` : `上了 ${used}／${total} 堂`;
}

/**
 * 退班之後的合計，算法同伺服器（`withdraw-settlement.ts`）。一張多繳不拿去抵另一張：兩邊分開加。
 * `waiveOf` 回這張少收多少（全部照收＝0）；還沒開帳的月照填的金額算進還要收。
 * 取消的餐只扣在它所在的那張；在別張帳單上的不算進來（畫面另外寫）。
 * `mealsInRefund`：可以退的那幾張裡真的有取消的餐，畫面才寫「（含取消的餐）」（#3603 二讀）。
 */
export function settle(
  plan: Pick<WithdrawalPlan, 'invoices' | 'meals' | 'unbilledMeals'>,
  waiveOf: (invoice: WithdrawalPlanInvoice) => number,
  unbilledTotal: number,
  isCancelled: (date: string) => boolean,
): { readonly due: number; readonly refund: number; readonly mealsInRefund: boolean } {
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
  let mealsInRefund = false;
  for (const invoice of plan.invoices) {
    const meals = mealsOff(invoice.id);
    const rest = invoice.amount - waiveOf(invoice) + invoice.othersAmount - meals - invoice.netPaid;
    if (rest > 0) due += rest;
    else refund -= rest;
    if (rest < 0 && meals > 0) mealsInRefund = true;
  }
  return { due, refund, mealsInRefund };
}

/** 整張帳單（含別班、餐）繳了多少：沒繳、繳清、繳一部分（#3578 第 1 點，同停課頁） */
export type PaidState = 'none' | 'full' | 'part';

export function paidState(
  invoice: Pick<WithdrawalPlanInvoice, 'amount' | 'othersAmount' | 'netPaid'>,
): PaidState {
  if (invoice.netPaid <= 0) return 'none';
  return invoice.netPaid >= invoice.amount + invoice.othersAmount ? 'full' : 'part';
}

/** 第一個選項的名字；原因欄標題也用它（「退錢的原因」） */
export const WAIVE_OPTION: Readonly<Record<PaidState, string>> = {
  none: '少收',
  full: '退錢',
  part: '退錢或少收',
};

/** 金額欄、上限、還差什麼用的動詞（「退多少」「最多可以退」「要不要退」） */
export const WAIVE_VERB: Readonly<Record<PaidState, string>> = {
  none: '少收',
  full: '退',
  part: '退或少收',
};

/**
 * 原因那一格的標題（#3578 第 2 點）。還沒選（`waive` undefined）或還沒開帳的月還沒填：null＝還不出原因欄。
 * 要問的：選了退或少收、全部照收而還有課沒上、還沒開帳的月填 0；都沒有回 null。
 * 只有一種選法寫那一種，混在一起（或還有沒開帳的月填 0）寫「帳單這樣處理的原因」，只有沒開帳的月填 0 寫「不收的原因」。
 */
export function keepNoteLabel(
  picks: ReadonlyArray<{
    readonly invoice: WithdrawalPlanInvoice;
    readonly waive: number | null | undefined;
  }>,
  unbilled: ReadonlyArray<{ readonly row: WithdrawalUnbilled; readonly amount: number | null }>,
): string | null {
  if (picks.some((p) => p.waive === undefined) || unbilled.some((u) => u.amount === null)) {
    return null;
  }
  const kinds = new Set<string>();
  for (const { invoice, waive } of picks) {
    if (waive === null && canWaive(invoice)) kinds.add('照收');
    else if ((waive ?? 0) > 0) kinds.add(WAIVE_OPTION[paidState(invoice)]);
  }
  const zero = unbilled.some((u) => u.amount === 0);
  if (kinds.size === 0) return zero ? '不收的原因' : null;
  if (kinds.size === 1 && !zero) return `${[...kinds][0]}的原因`;
  return '帳單這樣處理的原因';
}
