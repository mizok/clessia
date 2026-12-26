/**
 * 插班／退班的比例試算。
 *
 * billing-rules 規則 3：期中插班按當期**剩餘比例**收、退班按剩餘比例退 —— 同一套算法
 * 的正反面。而且**試算是開單時的建議值，不是死規則**：行政可以改（規則 2 的人工覆寫）。
 *
 * 所以這裡回傳的 `note` 跟金額一樣重要：只給一個數字的話沒有人知道它怎麼來的，
 * 也就沒有人敢改它。
 *
 * 基準二選一（天數／堂數）由 `organizations.proration_basis` 決定，**預設堂數**（擁有者 12-10，#2961）。
 * 按堂依賴該班課表已經排出來；這段期間一堂都沒排時退回按天，note 寫明（計畫席 12-10）。
 */

export interface DateRange {
  start: string;
  end: string;
}

export interface ActiveRange {
  from: string;
  /** null = 還在讀，涵蓋到期末 */
  to: string | null;
}

/**
 * 某個月的第一天到最後一天。`'2026-03'` 與 `'2026-03-01'` 都收。
 *
 * 原本是 `routes/billing-runs.ts` 的私有函式。第二個消費者出現時搬過來
 * （報名的比例試算也要吃月份）—— **兩邊各留一份的話，「二月有幾天」這種事
 * 遲早會在其中一份算錯，而且是錢**。
 *
 * 用 UTC 走日曆：日期在這裡是字串上的 `YYYY-MM-DD`，拿本地時區推進會在
 * 夏令時或跨時區部署時差一天。
 */
export function monthRange(periodMonth: string): DateRange {
  const start = `${periodMonth.slice(0, 7)}-01`;
  const startDate = new Date(`${start}T00:00:00Z`);
  // 下個月的第 0 天 = 這個月的最後一天，閏年與大小月都不用自己判斷
  const endDate = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth() + 1, 0));
  return { start, end: endDate.toISOString().slice(0, 10) };
}

const DAY_MS = 24 * 60 * 60 * 1000;

function days(from: string, to: string): number {
  // 含頭含尾 —— 3/1 到 3/31 是 31 天不是 30 天
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
}

/** 區間內、落在 [from, to] 裡的天數（區間可多段，不重疊） */
function daysWithin(ranges: readonly DateRange[], from: string, to: string): number {
  return ranges.reduce((n, r) => {
    const a = r.start > from ? r.start : from;
    const b = r.end < to ? r.end : to;
    return a > b ? n : n + days(a, b);
  }, 0);
}

export function prorateByDays(
  fullAmount: number,
  period: DateRange,
  active: ActiveRange,
  /** 不收的日期區間：留在分母、不算讀（同月收掉又重開，擁有者定案⑫第 3 題） */
  notCharged: readonly DateRange[] = [],
): { amount: number; note: string | null } {
  const totalDays = days(period.start, period.end);
  const from = active.from > period.start ? active.from : period.start;
  const to = active.to && active.to < period.end ? active.to : period.end;

  if (from > to) {
    // 這一期完全沒讀。呼叫端看到 0 該整筆跳過，不要開一列 0 元的學費
    return { amount: 0, note: null };
  }

  const activeDays = days(from, to) - daysWithin(notCharged, from, to);
  if (activeDays >= totalDays) {
    return { amount: fullAmount, note: null };
  }

  const amount = Math.round((fullAmount * activeDays) / totalDays);
  return {
    amount,
    // 算式永遠印出來（易用性第 2 線）
    note: `依剩餘天數折算：${totalDays} 天中讀 ${activeDays} 天，${money(fullAmount)} × ${activeDays} ÷ ${totalDays} ＝ ${money(amount)}`,
  };
}

/**
 * 每堂金額 × 堂數：`round(學費 × 堂數 ÷ 分母)`。按堂折算、「有幾堂不收」（#3434）都用這支；
 * 按天計價的機構「一堂」也一律是學費÷堂數（擁有者 12-26）
 */
export function sessionsFee(fee: number, count: number, denominator: number): number {
  return denominator > 0 ? Math.round((fee * count) / denominator) : 0;
}

const money = (n: number) => n.toLocaleString('en-US');

export type ProrationBasis = 'days' | 'sessions';

/**
 * 按機構的折算依據分派 —— 試算、第一張帳單、月結／期 run、續課預估、退班結算都走這支，
 * 同一位學生不會在兩個地方算出兩種金額。
 *
 * `sessions`：這期的堂的分母、分子（`lib/period-sessions.ts` 的 `sessionCounts`：停課留在分母、
 * 歸期看原本那天、補課跟停掉那堂算一堂，#3480）。按天時不用給。
 */
export function prorate(
  basis: ProrationBasis,
  fullAmount: number,
  period: DateRange,
  active: ActiveRange,
  sessions: { readonly total: number; readonly payable: number } | null = null,
  notCharged: readonly DateRange[] = [],
): { amount: number; note: string | null } {
  if (basis === 'days') return prorateByDays(fullAmount, period, active, notCharged);

  if (!sessions || sessions.total === 0) {
    // 課表還沒排出來：退回按天，不擋開單
    const byDays = prorateByDays(fullAmount, period, active, notCharged);
    return byDays.note ? { ...byDays, note: `這段期間還沒排課，${byDays.note}` } : byDays;
  }

  const { total, payable } = sessions;
  if (payable >= total) return { amount: fullAmount, note: null };

  const amount = sessionsFee(fullAmount, payable, total);
  const label = isWholeMonth(period) ? `${Number(period.start.slice(5, 7))} 月` : '這期';
  return {
    amount,
    note: `依剩餘堂數折算：${label} ${total} 堂中上 ${payable} 堂，${money(fullAmount)} × ${payable} ÷ ${total} ＝ ${money(amount)}`,
  };
}

/**
 * 從算到最後上課日的學費裡，減掉**不收的那幾堂**（停權期間、繳費前沒來的；擁有者 2026-12-26 定案，#3402）。
 * 按天、按堂同一條：每堂＝學費 ÷ 這期堂數，全部算完才四捨五入。
 * 該收的堂一堂都不剩就是 0；還有該收的就不會被減成 0，最低照該收的堂數佔比算。
 */
export function chargeAfterAbsence(input: {
  /** 照按天或按堂算到最後上課日的金額，**不要先取整數** */
  readonly base: number;
  /** 這班在這張帳單上的學費；插班的用自己那張 */
  readonly fee: number;
  /** 這張帳單涵蓋的堂數 */
  readonly denominator: number;
  /** 其中到最後上課日為止的堂數 */
  readonly toDate: number;
  /** `toDate` 裡不收的堂數，**可以有小數**（恢復停權時只減了一部分的錢，#3455）。同一堂只能減一次，由呼叫端保證 */
  readonly absent: number;
}): number {
  const { base, fee, denominator, toDate, absent } = input;
  if (absent <= 0) return Math.round(base);
  if (absent >= toDate) return 0;
  return Math.round(
    Math.max(base - (fee * absent) / denominator, (base * (toDate - absent)) / toDate),
  );
}

function isWholeMonth(period: DateRange): boolean {
  const month = monthRange(period.start);
  return month.start === period.start && month.end === period.end;
}
