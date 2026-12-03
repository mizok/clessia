import type {
  ParentInvoice,
  ParentInvoiceItemType,
  ParentInvoiceStatus,
  ParentPaymentMethod,
} from '@core/parent-billing.service';

export const INVOICE_ITEM_TYPE_LABELS: Record<ParentInvoiceItemType, string> = {
  tuition: '學費',
  meal: '餐費',
  session_pack: '堂數包',
  adjustment: '調整',
};

export const PAYMENT_METHOD_LABELS: Record<ParentPaymentMethod, string> = {
  cash: '現金',
  transfer: '轉帳',
};

export const INVOICE_STATUS_LABELS: Record<ParentInvoiceStatus, string> = {
  unpaid: '待繳',
  partial: '部分繳',
  paid: '已繳清',
  void: '已作廢',
  overrefunded: '多退',
};

export interface InvoiceGroups {
  readonly pending: ParentInvoice[];
  readonly paid: ParentInvoice[];
  readonly voided: ParentInvoice[];
}

/**
 * 待付款（unpaid/partial，優先顯示）／已付款／已作廢三組。
 *
 * 2026-09-30 前這裡寫「不做已取消，全系統只有三態」—— 那個前提在 #898 帳單作廢
 * 之後不成立了。作廢單自成一組（畫面預設收合）：它**不是**待付款（不該叫家長繳），
 * 也**不是**已付款（多半一毛沒收）。家長手上有紙本收費袋，帳單憑空消失比標示作廢更會引來電話。
 */
export function groupInvoices(invoices: readonly ParentInvoice[]): InvoiceGroups {
  const pending: ParentInvoice[] = [];
  const paid: ParentInvoice[] = [];
  const voided: ParentInvoice[] = [];
  for (const invoice of invoices) {
    if (invoice.status === 'void') {
      voided.push(invoice);
    } else if (invoice.status === 'paid' || invoice.status === 'overrefunded') {
      // 多退（淨額 < 0，#1034）不是待付款 —— 以前被算成「尚欠 = 應繳 − 負數」，叫家長再繳一次
      paid.push(invoice);
    } else {
      pending.push(invoice);
    }
  }
  return { pending, paid, voided };
}

/** 最近一次付款日期——「已付款」列表顯示用，取最晚的一筆 payment（退費也算，日期還是日期） */
export function latestPaymentDate(invoice: ParentInvoice): string | null {
  if (invoice.payments.length === 0) return null;
  return invoice.payments.reduce((latest, p) => (p.paidAt > latest ? p.paidAt : latest), '');
}

/** 列的主行（PP2）：家長認得的是「哪個班的錢」。有班名用班名（去重），沒有就退回項目種類（餐費、堂數包…） */
export function invoiceTitle(invoice: ParentInvoice): string {
  const names = invoice.items.map((i) => i.className ?? INVOICE_ITEM_TYPE_LABELS[i.type]);
  return [...new Set(names)].join('、');
}

/**
 * 這張帳單收的是哪一期（#2446）：字同管理端 `invoicePeriodLabel`（#2316）——
 * 有 `periodMonth` →「11 月學費」，否則類型名；去重，超過兩種「X 等 N 項」。
 * c5 不跨 feature import，所以這裡另寫一份；家長端明細沒有 note，少了「（備註）」那支。
 */
export function invoicePeriodLabel(invoice: Pick<ParentInvoice, 'items'>): string {
  const labels = [
    ...new Set(
      invoice.items.map((item) => {
        const type = INVOICE_ITEM_TYPE_LABELS[item.type];
        return item.periodMonth ? `${Number(item.periodMonth.slice(5, 7))} 月${type}` : type;
      }),
    ),
  ];
  return labels.length <= 2 ? labels.join('、') : `${labels[0]} 等 ${labels.length} 項`;
}

export type DueTone = 'overdue' | 'soon' | 'inactive';

const day = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));

/**
 * 待繳列的期限標籤（A6 `statusTag`）：逾期 N 天／N 天後到期（7 天內）／未到期。
 * `today` 由呼叫端傳（台北日曆日），這裡不碰時鐘。沒有期限日回 null。
 */
export function dueTag(
  invoice: ParentInvoice,
  today: string,
): { tone: DueTone; label: string } | null {
  if (invoice.dueDate === null) return null;
  const part = invoice.status === 'partial' ? '部分繳 · ' : '';
  const left = Math.round((day(invoice.dueDate) - day(today)) / 86_400_000);
  if (left < 0) return { tone: 'overdue', label: `${part}逾期 ${-left} 天` };
  if (left === 0) return { tone: 'soon', label: `${part}今天到期` };
  if (left <= 7) return { tone: 'soon', label: `${part}${left} 天後到期` };
  return { tone: 'inactive', label: `${part}未到期` };
}

/**
 * 色面副行（#2446）：「最久的逾期 6/10（155 天）。下一張 11/13 到期」—— 兩個日期都是 API 的全量
 * （`meta.overdueSince`／`meta.nextDue`），不是已載入那幾頁裡挑的。
 */
export function dueSummary(overdueSince: string | null, nextDue: string | null, today: string) {
  const parts: string[] = [];
  if (overdueSince) {
    const late = Math.round((day(today) - day(overdueSince)) / 86_400_000);
    parts.push(`最久的逾期 ${monthDay(overdueSince)}（${late} 天）`);
  }
  if (nextDue) parts.push(`下一張 ${monthDay(nextDue)} 到期`);
  return parts.join('。');
}

/** `YYYY-MM-DD` → `M/D`（A6 `md`） */
export function monthDay(date: string): string {
  return `${+date.slice(5, 7)}/${+date.slice(8, 10)}`;
}

/**
 * 「怎麼繳」看全家（#2651 N-17）：目前孩子＋有待繳的手足，各自在籍分校的帳戶資訊以內容去重。
 * 只有一種內容 → 不標；多種 → 每段標是誰的（多孩子時「孩子（分校）」，單孩子沿用 API 的分校名），
 * 跨分校的手足才看得出哪個帳戶對哪個孩子。
 */
export function familyPaymentInfo(
  kids: ReadonlyArray<{
    name: string;
    paymentInfo: ReadonlyArray<{ campusName: string | null; text: string }>;
  }>,
): { label: string | null; text: string }[] {
  const byText = new Map<string, string[]>();
  for (const k of kids) {
    for (const p of k.paymentInfo) {
      const who =
        kids.length > 1 ? (p.campusName ? `${k.name}（${p.campusName}）` : k.name) : p.campusName;
      const list = byText.get(p.text) ?? [];
      if (who && !list.includes(who)) list.push(who);
      byText.set(p.text, list);
    }
  }
  const entries = [...byText];
  return entries.map(([text, who]) => ({
    label: entries.length > 1 && who.length > 0 ? who.join('、') : null,
    text,
  }));
}

/**
 * 從行政填的自由文字抓帳號（#2735 E）：網銀帳號欄只收數字，整段貼進去會失敗。
 * ponytail: 啟發式——取最長一串「數字／連字號／空白」且至少 8 碼數字，去掉非數字；
 * 抓不到回 null（不畫「複製帳號」）。銀行代號（3 碼）不夠長不會被抓。
 * 帳戶資訊要是改成結構化欄位（銀行代號／帳號／戶名），這支就可以拿掉。
 */
export function accountNumber(text: string): string | null {
  const digits = (text.match(/\d[\d\s-]*\d/g) ?? []).map((run) => run.replace(/\D/g, ''));
  const longest = digits.reduce((a, b) => (b.length > a.length ? b : a), '');
  return longest.length >= 8 ? longest : null;
}
