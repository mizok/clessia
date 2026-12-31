/**
 * 營收報表的聚合。
 *
 * 數字的定義釘死在 `kb/wiki/specs/admin/finance/reports.md`：
 *
 * | 數字 | 定義 |
 * | --- | --- |
 * | 實收 | 區間內 `payment_records` 的正向金額總和 |
 * | 退款 | 區間內的 `refund` 總和，**單獨列不要淨額混算** |
 * | 應收未收 | 區間內開出的帳單應繳總額 − 已收；其中**逾期**的另外標出 |
 * | 免收 | 區間內開出的 0 元帳單張數（免收生，報名一律開單 12-07）；不進營收，只讓老闆看得到 |
 * | 轉班折抵 | 區間內 `class_transfer` 的收款（#3299）：沒有現金經手，不算實收、退款。分組時舊班記負、新班記正 |
 *
 * 退款不淨額的理由：「這個月收了 10 萬、退了 3 萬」與「這個月收了 7 萬」是兩個不同的
 * 經營訊號，壓成一個數字就看不出退費在發生。
 *
 * **這支存在的理由是 spec 的 🔴 實作陷阱**：列表 API 的 `pageSize` 上限是 100，
 * 抓一頁明細自己加總會在量大的月份**悄悄少算，而且錯得沒有任何徵兆** ——
 * 報表看起來完全正常，只是數字是錯的。所以每個摘要數字都從這裡出來。
 */

import { isOverdueOn } from './invoice-overdue';

export interface RevenuePayment {
  kind: 'payment' | 'refund';
  amount: number;
  /** 轉班折抵（#3299）另列，不進實收、退款 */
  classTransfer?: boolean;
  /** 分組鍵（分校名／課程名／月份）。不分組時全部給同一個值 */
  groupKey: string;
}

export interface RevenueInvoice {
  /** 這張帳單的應繳總額（明細加總） */
  billed: number;
  /** 這張帳單**至今**收到的淨額（收款 − 退款）—— 不限區間內 */
  paid: number;
  dueDate: string | null;
  groupKey: string;
  /** 0 元帳單（有明細、應繳 0）—— 算進「免收」張數，金額本來就是 0 */
  waived: boolean;
}

export interface RevenueFigures {
  received: number;
  refunded: number;
  /** 轉班折抵：摘要是抵了多少；分組是淨額（舊班負、新班正，合起來 0） */
  transferred: number;
  billed: number;
  outstanding: number;
  overdueOutstanding: number;
  /** 免收（0 元）帳單張數 */
  waivedCount: number;
}

export interface RevenueGroup extends RevenueFigures {
  key: string;
}

const zero = (): RevenueFigures => ({
  received: 0,
  refunded: 0,
  transferred: 0,
  billed: 0,
  outstanding: 0,
  overdueOutstanding: 0,
  waivedCount: 0,
});

export function aggregateRevenue(input: {
  payments: RevenuePayment[];
  invoices: RevenueInvoice[];
  /** 判斷逾期的基準日 */
  today: string;
}): { summary: RevenueFigures; groups: RevenueGroup[] } {
  const summary = zero();
  const byGroup = new Map<string, RevenueFigures>();

  const bucket = (key: string): RevenueFigures => {
    const existing = byGroup.get(key);
    if (existing) return existing;
    const created = zero();
    byGroup.set(key, created);
    return created;
  };

  for (const payment of input.payments) {
    if (payment.classTransfer) {
      if (payment.kind === 'payment') summary.transferred += payment.amount;
      bucket(payment.groupKey).transferred +=
        payment.kind === 'refund' ? -payment.amount : payment.amount;
      continue;
    }
    const target = payment.kind === 'refund' ? 'refunded' : 'received';
    summary[target] += payment.amount;
    bucket(payment.groupKey)[target] += payment.amount;
  }

  for (const invoice of input.invoices) {
    // **溢繳不產生負的未收。** 不夾的話一張多收的帳單會去抵銷另一張真正的欠款，
    // 而「還有多少沒收到」就會少報 —— 又是一個沒有徵兆的錯
    //
    // **淨額為負（多退，#1034）也不產生未收**：以前 `billed − 負數` 會把它算成比應繳還大的欠款
    const unpaid = invoice.paid < 0 ? 0 : Math.max(0, invoice.billed - invoice.paid);
    // 「欠」的定義是**過了 due_date 未繳清**（billing-rules 規則 7）。日期那一半的
    // 判斷在 lib/invoice-overdue.ts —— 繳費頁列表（routes/invoices.ts）下在 SQL 上的
    // 是同一支，兩邊不會再各自漂移
    const overdue = isOverdueOn(invoice.dueDate, input.today) ? unpaid : 0;

    const group = bucket(invoice.groupKey);
    summary.billed += invoice.billed;
    summary.outstanding += unpaid;
    summary.overdueOutstanding += overdue;
    group.billed += invoice.billed;
    group.outstanding += unpaid;
    group.overdueOutstanding += overdue;
    if (invoice.waived) {
      summary.waivedCount += 1;
      group.waivedCount += 1;
    }
  }

  const groups = Array.from(byGroup.entries())
    .map(([key, figures]) => ({ key, ...figures }))
    // 順序穩定，不然每次重整報表的列都在跳
    .sort((a, b) => a.key.localeCompare(b.key, 'zh-Hant'));

  return { summary, groups };
}
