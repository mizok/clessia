import type { RevenueGroup, RevenueGroupBy } from '@core/reports.service';

/**
 * 報表的顯示輔助。
 *
 * **這裡沒有任何加總** —— spec 的 🔴 實作陷阱：前端加總分頁明細會在量大的月份
 * 悄悄少算而且錯得沒有徵兆。所有數字都來自 `/api/reports/revenue`。
 */

/**
 * 後端**明著標出來的模糊桶**（`apps/api/src/routes/reports.ts` 的常數）。
 *
 * 一張帳單可以跨班（同一個學生修兩科）也可以完全沒有班（純餐費帳單）。後端刻意
 * 不做比例拆分（拆出來的數字沒有人能跟收據對得起來）也不重複計入多個組
 * （那會讓小計加起來大於總計）—— 代價是多一列，換來**小計永遠加得回總計**。
 *
 * 字串是跟後端的契約，集中在這裡才改得動。
 */
export const AMBIGUOUS_GROUP_KEYS = ['（跨分校）', '（跨課程）', '（未分類）'] as const;

const AMBIGUOUS = new Set<string>(AMBIGUOUS_GROUP_KEYS);

/** 用來給那幾列一個註記 —— 它們是刻意的模糊，要看得見而不是被藏起來 */
export function isAmbiguousKey(key: string): boolean {
  return AMBIGUOUS.has(key);
}

const MONTH_KEY = /^(\d{4})-(\d{2})$/;

/**
 * 月份分組的鍵是 `YYYY-MM`，補成人看的樣子。
 *
 * 對不上格式就**原樣顯示** —— 後端若回了非預期的字串（例如模糊桶），
 * 原樣顯示比顯示 NaN 或爆掉好。
 */
export function groupKeyLabel(key: string, groupBy: RevenueGroupBy): string {
  if (groupBy !== 'month') return key;

  const match = MONTH_KEY.exec(key);
  if (!match) return key;

  return `${match[1]} 年 ${Number(match[2])} 月`;
}

/** 預設區間：這個月一號到今天 */
export function defaultRange(today: string): { from: string; to: string } {
  return { from: `${today.slice(0, 7)}-01`, to: today };
}

/**
 * 模糊桶為什麼自成一列（A6：直接寫在那一列名稱底下，不藏在 tooltip）。
 * 文案跟後端契約無關，只是給人看的；key 是上面 `AMBIGUOUS_GROUP_KEYS` 那三個。
 */
const AMBIGUOUS_REASONS: Record<string, string> = {
  '（跨分校）':
    '同一張帳單有兩個分校的課，或帳單上沒有課、學生在兩個分校都有報名。不拆比例、也不重複算，自成一組，小計才加得回總計。',
  '（跨課程）': '同一張帳單有兩門以上的課（例如同時修數學和英文）。理由同上。',
  '（未分類）': '帳單上沒有任何課（例如只有講義費、餐費）。',
};
/** 依分校看時，沒有課的帳單歸到學生報名的分校（#3218）；剩下的是學生也沒有報名 */
const UNCLASSIFIED_BY_CAMPUS = '帳單上沒有任何課，學生也沒有報名任何班。';

export function ambiguousReason(key: string, groupBy: RevenueGroupBy): string | null {
  if (key === '（未分類）' && groupBy === 'campus') return UNCLASSIFIED_BY_CAMPUS;
  return AMBIGUOUS_REASONS[key] ?? null;
}

/**
 * 一列的比例條（A6）：這一組的已開帳佔整體已開帳的幾 %。**顯示用的除法，不是加總** ——
 * 兩個數字都由後端給。整體 `<= 0` 回 0（不除以 0）；夾在 0–100，避免畫出超出的條。
 */
export function billedShare(groupBilled: number, totalBilled: number): number {
  if (totalBilled <= 0) return 0;
  return Math.min(Math.max((groupBilled / totalBilled) * 100, 0), 100);
}

/** 期間下拉的一個選項（RP1，#1314）。`value` 是穩定的鍵，`from`／`to` 直接送 API */
export interface ReportPeriod {
  readonly value: string;
  readonly label: string;
  /** 色面句裡的名字：「9 月」「近三個月」「10 月」（本月不帶「（到今天）」） */
  readonly short: string;
  readonly from: string;
  readonly to: string;
}

/** 預設期間＝上個完整月：月初開頁時「本月」整頁是 0（A6 預設上個完整月） */
export const DEFAULT_PERIOD = 'prev1';

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** `today`（台北曆日）往前 `back` 個月的整月：1 號到月底 */
function fullMonth(today: string, back: number): { from: string; to: string; label: string } {
  const index = Number(today.slice(0, 4)) * 12 + (Number(today.slice(5, 7)) - 1) - back;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    from: `${year}-${pad2(month)}-01`,
    to: `${year}-${pad2(month)}-${pad2(lastDay)}`,
    label: `${month} 月`,
  };
}

/**
 * 期間下拉：前三個完整月、近三個月（＝那三個月合起來）、本月（到今天）。
 * 行政是按月對帳，所以沒有任意日期區間（A6 稿拿掉了）。
 * **`today` 由呼叫端傳台北曆日**，月份邊界不能靠瀏覽器時區（見 `ReportsPage`）。
 */
export function reportPeriods(today: string): ReportPeriod[] {
  const [m1, m2, m3] = [1, 2, 3].map((back) => fullMonth(today, back));
  const thisMonth = defaultRange(today);
  return [
    { value: 'prev1', label: m1.label, short: m1.label, from: m1.from, to: m1.to },
    { value: 'prev2', label: m2.label, short: m2.label, from: m2.from, to: m2.to },
    { value: 'prev3', label: m3.label, short: m3.label, from: m3.from, to: m3.to },
    { value: 'last3', label: '近三個月', short: '近三個月', from: m3.from, to: m1.to },
    {
      value: 'current',
      label: `${Number(today.slice(5, 7))} 月（到今天）`,
      short: `${Number(today.slice(5, 7))} 月`,
      ...thisMonth,
    },
  ];
}

/**
 * 開帳摘要的占比（A6 三段條與三個數字塊）。**只用 billed / outstanding / overdueOutstanding 這一組**
 * （同一批帳單，見 `splitBilled`）：已收回＝billed − outstanding，占 billed 的幾 %；
 * 應收未收、其中逾期也各占 billed 的幾 %。**`received` 不進來**（收款日，不同的集合）。
 *
 * 百分比四捨五入到 0.1（整數運算 `x * 1000 / billed`，不靠浮點乘 100），
 * **應收未收＝100 − 已收回**（兩塊加起來一定是 100.0，不會因為各自進位變成 99.9／100.1）。
 * `billed <= 0` 回 `null`：沒有開帳就沒有占比，只留金額，不除以 0。
 */
export interface BilledBreakdown {
  /** 已收回的金額（billed − 夾住後的 outstanding） */
  readonly collected: number;
  readonly collectedPct: number;
  readonly outstandingPct: number;
  readonly overduePct: number;
  /** 色面副行用的整數 % */
  readonly collectedPctInt: number;
}

export function billedBreakdown(figures: {
  billed: number;
  outstanding: number;
  overdueOutstanding: number;
}): BilledBreakdown | null {
  const { billed, outstanding, overdueOutstanding } = figures;
  if (billed <= 0) return null;
  const owed = Math.min(Math.max(outstanding, 0), billed);
  const collected = billed - owed;
  const overdue = Math.min(Math.max(overdueOutstanding, 0), owed);
  const collectedTenths = Math.round((collected * 1000) / billed);
  return {
    collected,
    collectedPct: collectedTenths / 10,
    outstandingPct: (1000 - collectedTenths) / 10,
    overduePct: Math.round((overdue * 1000) / billed) / 10,
    collectedPctInt: Math.round((collected * 100) / billed),
  };
}

const money = (n: number): string => n.toLocaleString('en-US');

/**
 * 色面句（A6）：「9 月開帳 NT$ 498,600，／還有 NT$ 323,500 沒收到。」＋副行
 * 「已收回 35%；沒收到的裡面，逾期 NT$ 81,350。」數字全部來自後端 summary。
 *
 * `billed <= 0`：「9 月還沒有開帳。」、沒有副行（`sub` 為 null，頁面退回預設副行）。
 * 沒有未收（`outstanding <= 0`）：「都收到了。」；沒有逾期：「沒有逾期。」
 * 有 0 元單（免收，報名一律開單 12-07）：副行尾巴加「免收 N 張，不算營收。」—— 金額全是 0，
 * 不動上面任何一個數字。
 */
export function revenueHeadline(
  figures: {
    billed: number;
    outstanding: number;
    overdueOutstanding: number;
    waivedCount?: number;
  },
  periodShort: string,
): { first: string; second: string | null; sub: string | null } {
  const split = billedBreakdown(figures);
  const waived = figures.waivedCount ? `免收 ${figures.waivedCount} 張，不算營收。` : '';
  if (!split) {
    return { first: `${periodShort}還沒有開帳。`, second: null, sub: waived || null };
  }
  const owes = figures.outstanding > 0;
  const overdue =
    figures.overdueOutstanding > 0
      ? `沒收到的裡面，逾期 NT$ ${money(figures.overdueOutstanding)}。`
      : '沒有逾期。';
  return {
    first: `${periodShort}開帳 NT$ ${money(figures.billed)}，`,
    second: owes ? `還有 NT$ ${money(figures.outstanding)} 沒收到。` : '都收到了。',
    sub: `已收回 ${split.collectedPctInt}%${owes ? `；${overdue}` : '。'}${waived}`,
  };
}

/**
 * 分組列的顯示順序（A6）：月份新到舊；其餘模糊桶放最後、一般列依已開帳由大到小
 * （已開帳相同就維持後端的名稱順序 —— `sort` 是穩定的）。**只換順序，不動任何數字。**
 */
export function sortGroups(groups: RevenueGroup[], groupBy: RevenueGroupBy): RevenueGroup[] {
  if (groupBy === 'month') return [...groups].sort((a, b) => b.key.localeCompare(a.key));
  return [...groups].sort(
    (a, b) => Number(isAmbiguousKey(a.key)) - Number(isAmbiguousKey(b.key)) || b.billed - a.billed,
  );
}
