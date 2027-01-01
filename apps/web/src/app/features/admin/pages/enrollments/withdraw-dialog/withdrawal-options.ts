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

/** 「11 月」「秋季班」；都沒有的寫「這期」 */
export const periodLabel = (row: Pick<WithdrawalUnbilled, 'periodMonth' | 'periodName'>): string =>
  row.periodMonth ? `${Number(row.periodMonth.slice(5, 7))} 月` : (row.periodName ?? '這期');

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

// 這一段的字是擁有者看圖後討論席定的（#3580，PR #3683 issuecomment-8270729473）：每個元素一句、畫面一行

/** 逗號串成一句；空的那段不寫 */
const sentence = (...parts: readonly string[]) => `${parts.filter(Boolean).join('，')}。`;
const COUNTED = '（請假、缺席也算）';
const missed = (n: number) => `有 ${n} 堂因為停權沒有來`;
/** 按天的停權用堂數寫：天數沒有扣停權的日子 */
const missedInDays = (days: number, n: number) =>
  n > 0 ? [`這 ${days} 天裡，有 ${n} 堂課因為停權沒有來。`] : [];
/** 後面的課還沒排：要算幾堂數得出來，一共幾堂數不出來 */
const openEnded = (counted: number, suspended: number) => [
  ...(counted > 0 ? [`要算 ${counted} 堂${COUNTED}。`] : []),
  ...(suspended > 0 ? [`${missed(suspended)}。`] : []),
  '後面的課還沒有排，所以看不出一共有幾堂。',
];

/**
 * 已經開的帳單算了幾堂。`total` 只有他要付的那段，所以寫「這張帳單」不寫「這個月」；
 * `used` 含停權沒來、之前決定過的（`handled`），寫「要算」要先扣掉。
 * `ask`：這張要不要選；`leave`：退班或轉班。
 */
export function billedUsage(
  invoice: Pick<WithdrawalPlanInvoice, 'type' | 'usage' | 'laterSessions'>,
  ask: boolean,
  leave: string,
): string[] {
  const { used, total, unit, suspended, handled } = invoice.usage;
  const pack = invoice.type === 'session_pack';
  if (total === 0 && used === 0 && suspended === 0) {
    const unknown = `系統看不出${pack ? '用' : '他上'}了幾堂`;
    return ask
      ? [`${unknown}。`]
      : [`${unknown}，所以金額先不變。`, `要退錢的話，${leave}以後請到帳單按「退費」。`];
  }
  if (pack) {
    return used >= total
      ? ['這包的堂數都用完了，金額不變。']
      : [
          sentence(
            `這包可以用 ${total} 堂`,
            used > 0 ? `用掉 ${used} 堂` : '',
            `還剩 ${total - used} 堂`,
          ),
        ];
  }
  const decided =
    handled > 0
      ? [
          `${suspended > 0 ? `另外有 ${handled} 堂也是` : `有 ${handled} 堂`}因為停權沒有來，之前已經決定過怎麼算了。`,
        ]
      : [];
  const counted = used - handled;
  if (total === 0) return [...openEnded(counted, suspended), ...decided];
  // 真的算完才寫「金額不變」；只是沒有錢可以少收、還有課沒上的，照一般那句寫
  if (!ask && used >= total && suspended === 0 && invoice.laterSessions === 0) {
    return ['這張帳單的課都算完了，金額不變。', ...decided];
  }
  if (unit === 'day') {
    return [
      `這張帳單一共算 ${total} 天，到最後上課日是 ${used} 天。`,
      ...missedInDays(used, suspended),
      ...decided,
    ];
  }
  if (suspended >= total) return [`這張帳單一共算 ${total} 堂課，因為停權沒有來。`];
  const left = total - used - suspended;
  const rest = left > 0 ? `還有 ${left} 堂沒有上` : '';
  const count = counted > 0 ? `要算 ${counted} 堂${COUNTED}` : '';
  const upTo = suspended > 0 ? [count] : [count, rest];
  return [
    `這張帳單一共算 ${total} 堂課。`,
    ...(upTo.some(Boolean) ? [sentence('到最後上課日', ...upTo)] : []),
    ...(suspended > 0 ? [sentence(missed(suspended), rest)] : []),
    ...decided,
  ];
}

/** 還沒開帳單的月或期。`total` 是整班這一期的，中途加入的比較少，所以他有幾堂另外寫、不寫還有幾堂沒上 */
export function unbilledUsage(
  row: Pick<WithdrawalUnbilled, 'periodMonth' | 'periodName' | 'usage'>,
): string[] {
  const { used, total, unit, suspended } = row.usage;
  if (total === 0) return openEnded(used, suspended);
  const whole = `${periodLabel(row)}這班一共 ${total} ${unit === 'day' ? '天' : '堂課'}`;
  if (unit === 'day') return [`${whole}，要算他 ${used} 天。`, ...missedInDays(used, suspended)];
  return [
    suspended === 0
      ? `${whole}，要算他 ${used} 堂${COUNTED}。`
      : `${whole}，他有 ${used + suspended} 堂：要算 ${used} 堂${COUNTED}，${missed(suspended)}。`,
  ];
}

/**
 * 這張帳單多少錢、家長繳了沒。還有別的項目的，繳了多少看的是整張。
 * `hasMeals`：這張裡的餐列在下面可以勾取消，取消了會從這張扣。
 */
export function moneyLines(
  invoice: Pick<WithdrawalPlanInvoice, 'type' | 'amount' | 'othersAmount' | 'netPaid'>,
  hasMeals: boolean,
  money: (amount: number) => string,
): string[] {
  const { type, amount, othersAmount, netPaid } = invoice;
  const meals = hasMeals ? ['下面打勾取消的便當，會從這張帳單扣掉。'] : [];
  const whole = amount + othersAmount;
  if (whole <= 0 && netPaid <= 0) return ['這張帳單是 0 元，不用繳。', ...meals];
  const paid =
    netPaid > whole
      ? `家長已經繳了 ${money(netPaid)}，比帳單多 ${money(netPaid - whole)}。`
      : {
          none: '家長還沒有繳。',
          full: '家長已經繳清了。',
          part: `家長已經繳了 ${money(netPaid)}。`,
        }[paidState(invoice)];
  const pack = type === 'session_pack';
  if (othersAmount <= 0) {
    return [`${pack ? '這包堂數' : '學費'} ${money(amount)}，${paid}`, ...meals];
  }
  return [
    `${pack ? '這包堂數' : '這班的學費'} ${money(amount)}，同一張帳單還有其他項目 ${money(othersAmount)}。`,
    `整張帳單${paid}`,
    ...meals,
  ];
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

/** 第一個選項；原因欄標題（「退錢的原因」）、底部「要不要退錢」也用它 */
export const WAIVE_OPTION: Readonly<Record<PaidState, string>> = {
  none: '少收',
  full: '退錢',
  part: '退錢或少收',
};

/** 第二個選項：不動這張；原因欄標題也用它（「不退的原因」） */
export const KEEP_OPTION: Readonly<Record<PaidState, string>> = {
  none: '不少收',
  full: '不退',
  part: '不退也不少收',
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
    if (waive === null && canWaive(invoice)) kinds.add(KEEP_OPTION[paidState(invoice)]);
    else if ((waive ?? 0) > 0) kinds.add(WAIVE_OPTION[paidState(invoice)]);
  }
  const zero = unbilled.some((u) => u.amount === 0);
  if (kinds.size === 0) return zero ? '不收的原因' : null;
  if (kinds.size === 1 && !zero) return `${[...kinds][0]}的原因`;
  return '帳單這樣處理的原因';
}
