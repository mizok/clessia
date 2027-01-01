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

import type { BillableCounts } from './period-sessions';

export interface DateRange {
  start: string;
  end: string;
}

export interface ActiveRange {
  from: string;
  /** null = 還在讀，涵蓋到期末 */
  to: string | null;
}

/** 班從哪天上到哪天（`lib/class-days.ts`）；null＝沒設 */
export interface ClassDays {
  readonly start: string | null;
  /** 現在的結束日：讀的天數只到這天 */
  readonly end: string | null;
  /** 收班之前的結束日：分母算到這天 */
  readonly originalEnd: string | null;
  /** 收掉又重開、中間停的那幾段，不收、不重疊。`planned`＝本來就排到那天，不是臨時收掉 */
  readonly closed: readonly (DateRange & { readonly planned: boolean })[];
  /**
   * 開課日：班開始日與第一堂取晚的，都沒有＝null（#3529）。只拿來挑第一張帳單歸哪一期、判斷這期開不開，
   * 分母不看它
   */
  readonly opensOn: string | null;
}

/** 整期都在開課日以前：不開（跟 R26「整期都在班結束日之後不開」對稱） */
export function notOpenYet(cls: ClassDays | null, period: DateRange): boolean {
  return !!cls?.opensOn && cls.opensOn > period.end;
}

/** 一筆學費從哪天起算：改方式之前開的那張（整期都在起算日以前）照報名日，其餘照 `billable_from` */
export const billedFrom = (
  enrollment: { readonly billable_from: string; readonly effective_from: string },
  period: DateRange,
): string =>
  enrollment.billable_from <= period.end ? enrollment.billable_from : enrollment.effective_from;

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

const latest = (day: string, ...others: Array<string | null | undefined>): string =>
  others.reduce<string>((a, b) => (b && b > a ? b : a), day);
const earliest = (day: string, ...others: Array<string | null | undefined>): string =>
  others.reduce<string>((a, b) => (b && b < a ? b : a), day);

/** 區間內、落在 [from, to] 裡的天數（區間可多段，不重疊） */
function daysWithin(ranges: readonly DateRange[], from: string, to: string): number {
  return ranges.reduce((n, r) => {
    const a = r.start > from ? r.start : from;
    const b = r.end < to ? r.end : to;
    return a > b ? n : n + days(a, b);
  }, 0);
}

/** 按天：這期算幾天、他讀幾天（`active` null＝這期完全沒讀）。開帳折算與退班視窗（#3580）同一份 */
export function countDays(
  period: DateRange,
  active: ActiveRange,
  /** 班的起訖。分母＝這期裡班本來有上的天數，不是整個月（#3501）；null＝不看班 */
  cls: ClassDays | null = null,
  /** 他試聽的那幾天：試聽費已經收了，不算進讀的天數，總天數不變（#3489） */
  trialDays: readonly string[] = [],
): { readonly total: number; readonly active: number | null } {
  const first = latest(period.start, cls?.start);
  const last = earliest(period.end, cls?.originalEnd);
  // 停的那段留在分母；只有本來就排到那天、結束日又在這期裡的，分母也不算（那期照原價）
  const closed = cls?.closed ?? [];
  const planned = closed.filter((r) => r.planned && r.start > first);
  const total = days(first, last) - daysWithin(planned, first, last);
  const from = latest(first, active.from);
  const to = earliest(last, active.to, cls?.end);
  if (from > to) return { total, active: null };

  // 停的那段已經扣過，同一天兩堂試聽也只扣一次
  const trials = [...new Set(trialDays)]
    .map((day) => ({ start: day, end: day }))
    .filter((t) => daysWithin(closed, t.start, t.end) === 0);
  return { total, active: days(from, to) - daysWithin([...closed, ...trials], from, to) };
}

export function prorateByDays(
  fullAmount: number,
  period: DateRange,
  active: ActiveRange,
  cls: ClassDays | null = null,
  trialDays: readonly string[] = [],
): { amount: number; note: string | null } {
  const { total: totalDays, active: activeDays } = countDays(period, active, cls, trialDays);
  // 這一期完全沒讀。呼叫端看到 0 該整筆跳過，不要開一列 0 元的學費
  if (activeDays === null) return { amount: 0, note: null };
  if (activeDays >= totalDays) return { amount: fullAmount, note: null };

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
 * 歸期看原本那天、補課跟停掉那堂算一堂，#3480）。按天時只用它的 `trialDays`。
 */
export function prorate(
  basis: ProrationBasis,
  fullAmount: number,
  period: DateRange,
  active: ActiveRange,
  sessions: BillableCounts | null,
  /** 班的起訖，按天（與退回按天）用。沒有班的才給 null */
  cls: ClassDays | null,
): { amount: number; note: string | null } {
  if (notOpenYet(cls, period)) return { amount: 0, note: null };
  if (basis === 'days') return prorateByDays(fullAmount, period, active, cls, sessions?.trialDays);

  if (!sessions || sessions.total === 0) {
    // 課表還沒排出來：退回按天，不擋開單
    const byDays = prorateByDays(fullAmount, period, active, cls, sessions?.trialDays);
    if (!byDays.note) return byDays;
    return {
      ...byDays,
      note: sessions?.openEnded
        ? byDays.note.replace('依剩餘天數折算', '後面的課還沒排，照天數算')
        : `這段期間還沒排課，${byDays.note}`,
    };
  }

  const { total, payable, unscheduled = 0 } = sessions;
  if (payable >= total) return { amount: fullAmount, note: null };

  const amount = sessionsFee(fullAmount, payable, total);
  const label = isWholeMonth(period) ? `${Number(period.start.slice(5, 7))} 月` : '這期';
  return {
    amount,
    note: `依剩餘堂數折算：${label} ${total} 堂${unscheduled > 0 ? `（其中 ${unscheduled} 堂還沒排，照固定課表數）` : ''}中上 ${payable} 堂，${money(fullAmount)} × ${payable} ÷ ${total} ＝ ${money(amount)}`,
  };
}

function isWholeMonth(period: DateRange): boolean {
  const month = monthRange(period.start);
  return month.start === period.start && month.end === period.end;
}
