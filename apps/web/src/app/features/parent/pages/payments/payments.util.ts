import type {
  ParentInvoice,
  ParentPaidLine,
  ParentInvoiceItemType,
  ParentInvoiceListResponse,
  ParentPaymentMethod,
} from '@core/parent-billing.service';
import { isFreeInvoice } from '@core/invoices.service';
import { taipeiDateString } from '@core/system-clock.service';
import {
  daysBetween,
  dueLine,
  money,
  monthDay,
  soonLabel,
  SOON_DAYS,
} from '../../shared/pay-due.util';

/**
 * 家長繳費頁的狀態判斷（規格 kb/wiki/specs/parent/payments.md ③）。全部是純函式：
 * 輸入帳單、全家摘要、今天（台北日曆日）→ 輸出畫面上的字。逾期判準與字跟首頁同一支（`pay-due.util`）。
 */

export { monthDay };

export const INVOICE_ITEM_TYPE_LABELS: Record<
  Exclude<ParentInvoiceItemType, 'adjustment'>,
  string
> = {
  tuition: '學費',
  meal: '餐費',
  session_pack: '堂數包',
  misc: '雜項',
  trial: '試聽',
};

/** 明細類型的字（同管理端 `invoiceItemLabel`）：調整負數寫「折扣」、正數寫「補收」（擁有者 12-08），退班減的寫「退班」（#3300），不收的堂寫「沒上的課」（#3455） */
export function itemTypeLabel(item: {
  type: ParentInvoiceItemType;
  amount: number;
  isWithdrawal?: boolean;
  isWaived?: boolean;
}): string {
  if (item.isWithdrawal) return '退班';
  if (item.isWaived) return '沒上的課';
  if (item.type === 'adjustment') return item.amount < 0 ? '折扣' : '補收';
  return INVOICE_ITEM_TYPE_LABELS[item.type];
}

export const PAYMENT_METHOD_LABELS: Record<ParentPaymentMethod, string> = {
  cash: '現金',
  transfer: '轉帳',
};

type Meta = ParentInvoiceListResponse['meta'];

export interface InvoiceGroups {
  readonly pending: ParentInvoice[];
  readonly paid: ParentInvoice[];
  readonly voided: ParentInvoice[];
}

/**
 * 待繳（unpaid/partial）／已繳清（paid、多退）／作廢三組（#898）。
 * 多退（淨額 < 0，#1034）不是待繳 —— 以前被算成「尚欠 = 應繳 − 負數」，叫家長再繳一次。
 */
export function groupInvoices(invoices: readonly ParentInvoice[]): InvoiceGroups {
  const pending: ParentInvoice[] = [];
  const paid: ParentInvoice[] = [];
  const voided: ParentInvoice[] = [];
  for (const invoice of invoices) {
    if (invoice.status === 'void') voided.push(invoice);
    else if (invoice.status === 'paid' || invoice.status === 'overrefunded') paid.push(invoice);
    else pending.push(invoice);
  }
  return { pending, paid, voided };
}

/** ③E 繳清日：最晚一筆**收款**（退款不算：退了錢的帳單不是「退款那天繳清」） */
export function paidOn(invoice: ParentInvoice): string | null {
  const dates = invoice.payments.filter((p) => p.kind === 'payment').map((p) => p.paidAt);
  return dates.length ? dates.reduce((a, b) => (b > a ? b : a)) : null;
}

/** ③F 作廢日：`voidedAt` 是時間戳，換台北日期（不准 slice，也不准 getDate：差一天） */
export function voidedOn(invoice: ParentInvoice): string | null {
  return invoice.voidedAt ? taipeiDateString(Date.parse(invoice.voidedAt)) : null;
}

/**
 * 列的主行（PP2）：班名（去重）；沒有就退回項目種類（餐費、堂數包…）。
 * 折扣／補收（DB 的調整）不進標題 ——「國二數學 A 班、折扣」讀起來像兩個班；整張只有它們時才寫「折扣」／「補收」
 */
export function invoiceTitle(invoice: ParentInvoice): string {
  const main = invoice.items.filter((i) => i.type !== 'adjustment');
  const names = (main.length ? main : invoice.items).map((i) => i.className ?? itemTypeLabel(i));
  return [...new Set(names)].join('、');
}

/** 一項的期別：月繳「11 月」、期繳「2026 年 9 月–2027 年 1 月期」（Q3）、都沒有 null */
export function itemPeriod(item: ParentInvoice['items'][number]): string | null {
  if (item.periodMonth) return `${Number(item.periodMonth.slice(5, 7))} 月`;
  return item.billingPeriodName;
}

/**
 * 這張帳單收的是哪一期（#2446）：字同管理端 `invoicePeriodLabel`（#2316）——
 * 「11 月學費」、期繳「2026 年 9 月–2027 年 1 月期學費」（Q3），去重，超過兩種「X 等 N 項」。
 */
export function invoicePeriodLabel(invoice: Pick<ParentInvoice, 'items'>): string {
  const labels = [
    ...new Set(invoice.items.map((item) => (itemPeriod(item) ?? '') + itemTypeLabel(item))),
  ];
  return labels.length <= 2 ? labels.join('、') : `${labels[0]} 等 ${labels.length} 項`;
}

export type DueTone = 'overdue' | 'soon' | 'inactive';

/**
 * ③B 待繳列的標籤：逾期 N 天／N 天後到期（3 天內）／今天到期；> 3 天或沒期限不畫（副行已有繳費期限）。
 * 部分繳前綴「部分繳 · 」，沒其他字時只剩「部分繳」。每一列自己的期限，不寫「最早一張」。
 */
export function dueTag(
  invoice: Pick<ParentInvoice, 'dueDate' | 'status'>,
  today: string,
): { tone: DueTone; label: string } | null {
  const partial = invoice.status === 'partial';
  if (invoice.dueDate !== null) {
    const left = daysBetween(today, invoice.dueDate);
    const part = partial ? '部分繳 · ' : '';
    if (left < 0) return { tone: 'overdue', label: `${part}逾期 ${-left} 天` };
    if (left <= SOON_DAYS) return { tone: 'soon', label: part + soonLabel(left) };
  }
  return partial ? { tone: 'inactive', label: '部分繳' } : null;
}

/** 退了、帳還沒結完（#3512）：「國二數學已退班，結算中」 */
const settlingText = (classNames: readonly string[]) => `${classNames.join('、')}已退班，結算中`;

/** ③G 對話框的狀態行：同列上的標籤；待繳沒標籤時「待繳」 */
export function statusText(invoice: ParentInvoice, today: string): string {
  switch (invoice.status) {
    case 'paid':
      // 0 元、一筆收退款都沒有（#3469）：不是繳了，是不用繳
      if (isFreeInvoice(invoice)) return '不用繳';
      // 退班造成的多繳不寫金額、不叫家長去問（#3512）
      if (invoice.withdrawal)
        return invoice.withdrawal.kept ? '已繳清' : settlingText(invoice.withdrawal.classNames);
      return invoice.netPaid > invoice.total
        ? `已繳清 · 多繳 ${money(invoice.netPaid - invoice.total)} 元`
        : '已繳清';
    case 'overrefunded':
      return `多退 ${money(-invoice.netPaid)} 元`;
    case 'void':
      return '已作廢';
    default:
      return dueTag(invoice, today)?.label ?? '待繳';
  }
}

/** ③B 列的可及名稱（S8）：單號、期限、已收應繳不進名稱 */
export function rowLabel(invoice: ParentInvoice, today: string): string {
  const head = `${invoiceTitle(invoice)} ${invoicePeriodLabel(invoice)}`;
  if (invoice.status === 'void') return `${head}，已作廢，不用繳`;
  if (isFreeInvoice(invoice)) return `${head}，不用繳`;
  if (invoice.status === 'paid' || invoice.status === 'overrefunded')
    return `${head}，${money(invoice.total)} 元，${statusText(invoice, today)}`;
  const tag = dueTag(invoice, today);
  const reported = invoice.report?.status === 'pending' ? `，${REPORTED_TAG}` : '';
  return `${head}，還要繳 ${money(invoice.total - invoice.netPaid)} 元${tag ? `，${tag.label}` : ''}${reported}`;
}

// ── 「我已轉帳」回報（R5-7）────────────────────────────────────────────────────

/** ③B 列上：有一筆在等櫃檯確認 */
export const REPORTED_TAG = '已回報，等確認';

const isOpen = (invoice: Pick<ParentInvoice, 'status'>) =>
  invoice.status === 'unpaid' || invoice.status === 'partial';

/** 還能按「我已轉帳」：待繳、而且沒有一筆在等確認（被標沒收到的可以再報） */
export function canReport(invoice: Pick<ParentInvoice, 'status' | 'report'>): boolean {
  return isOpen(invoice) && invoice.report?.status !== 'pending';
}

/** ③G5 待繳帳單明細的灰底那句：沒回報／等確認／櫃檯沒對到 */
export function reportNotice(invoice: Pick<ParentInvoice, 'report'>): string {
  const r = invoice.report;
  if (!r) return '轉帳之後按「我已轉帳」，櫃檯對完帳這裡會更新。';
  const day = monthDay(taipeiDateString(Date.parse(r.reportedAt)));
  if (r.status === 'dismissed') return `櫃檯沒有對到你 ${day} 回報的轉帳，請打電話問櫃檯。`;
  const amount = r.amount !== null ? ` ${money(r.amount)} 元` : '';
  const last5 = r.last5 ? `，末五碼 ${r.last5}` : '';
  return `你 ${day} 回報已轉帳${amount}${last5}，等櫃檯確認。`;
}

/** 「我已轉帳」表單驗證：都選填；末五碼要嘛空、要嘛 5 個數字；金額要嘛空、要嘛正整數。回錯誤字或 null */
export function reportFormError(form: { last5: string; amount: string }): string | null {
  const last5 = form.last5.trim();
  if (last5 && !/^\d{5}$/.test(last5)) return '末五碼請填 5 個數字，或留空';
  const amount = form.amount.trim();
  if (amount && !/^[1-9]\d*$/.test(amount)) return '金額請填數字，或留空';
  return null;
}

/** 全家摘要（`FamilyDueService`）讀到哪：`settled`＝每個其他孩子都有結果 */
export interface FamilyView {
  readonly settled: boolean;
  /** 其他孩子裡有待繳的 */
  readonly anyDue: boolean;
  /** 其他孩子裡帳單讀不到的 */
  readonly anyFailed: boolean;
}

export interface Band {
  /** h1 兩行 */
  readonly title: readonly [string, string];
  /** 副行；null＝還在讀（骨架），'' ＝不寫 */
  readonly sub: string | null;
  /** 數字列畫不畫 */
  readonly stats: boolean;
}

/** ③A 色面（A1–A9c、A12）。讀取中、換孩子（A10、A11）與沒孩子（A13）由元件處理 */
export function bandText(name: string, meta: Meta | null, family: FamilyView, today: string): Band {
  if (meta === null) return { title: [name, '帳單沒讀到。'], sub: '', stats: false };
  const over = meta.overpaid > 0 ? `多繳了 ${money(meta.overpaid)} 元，可以問補習班怎麼處理。` : '';
  if (meta.totalDue > 0) {
    const due = dueLine(meta, meta.counts.pending, today);
    return {
      title: [`${name} 還要繳`, `${money(meta.totalDue)} 元。`],
      sub: over ? `${due && `${due}。`}另外${over}` : due,
      stats: true,
    };
  }
  // 全部都是 0 元單（作廢的不算，#3469）：跟沒有帳單一樣說「沒有要繳的帳單」
  const allFree =
    meta.counts.pending === 0 && meta.counts.free > 0 && meta.counts.free === meta.counts.paid;
  if (meta.total > 0 && !allFree) {
    const settling = meta.settlingClasses.length ? `${settlingText(meta.settlingClasses)}。` : '';
    return {
      title: [`${name} 的帳單`, '都繳清了。'],
      sub: settling + (settling && over ? '另外' : '') + over,
      stats: true,
    };
  }
  const sub = !family.settled
    ? null
    : family.anyDue
      ? '其他孩子還要繳，在下面。'
      : family.anyFailed
        ? '其他孩子的帳單有的沒讀到，在下面。'
        : allFree
          ? // 已經有單了，「開單後會出現」不對（#3469）；null 是骨架，不能用。
            // 多繳照寫：API 的 free 要求沒收過錢，正常不會同時成立，萬一有也不能吞掉
            over
          : '補習班開單後會出現在這裡。';
  // 全是 0 元單：數字列與摘要行照畫（最上面那行寫「不收學費」，家長要看得到）
  return { title: [name, '沒有要繳的帳單。'], sub, stats: allFree };
}

type PaymentInfo = ReadonlyArray<{ campusName: string | null; text: string }>;
type Contacts = ReadonlyArray<{ campusName: string; phone: string; businessHours: string | null }>;

/**
 * 「怎麼繳」的帳戶看全家（#2651 N-17）：各孩子在籍分校的帳戶以內容去重。
 * 只有一種內容 → 不標；多種 → 每段標是誰的（多孩子時「孩子（分校）」，分校名 API 有才帶；
 * 只有一個孩子時沿用 API 的分校名）。
 */
export function familyPaymentInfo(
  kids: ReadonlyArray<{ name: string; paymentInfo: PaymentInfo }>,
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

export interface HowKid {
  readonly name: string;
  readonly totalDue: number;
  readonly paymentInfo: PaymentInfo;
  readonly contacts: Contacts;
}

export interface HowToPay {
  readonly accounts: { label: string | null; text: string }[];
  readonly contacts: Contacts;
  /** 「複製金額」的數；不畫 → null */
  readonly copyAmount: number | null;
}

/**
 * ③D 怎麼繳：目前孩子有待繳、或有其他孩子待繳／讀不到時出現（讀不到不等於不用繳）。
 * **帳戶與電話來自同一組孩子**（Q6）；只因為有孩子讀不到才出現時，用目前孩子的（同機構，帳戶多半一樣）。
 * 複製金額只給目前孩子（Q1：不給全家合計），多種帳戶不給（不知道該轉哪個）。
 */
export function howToPay(
  current: HowKid,
  siblingsDue: readonly HowKid[],
  anySiblingFailed: boolean,
): HowToPay | null {
  if (current.totalDue <= 0 && siblingsDue.length === 0 && !anySiblingFailed) return null;
  const owing = [...(current.totalDue > 0 ? [current] : []), ...siblingsDue];
  const kids = owing.length ? owing : [current];
  const accounts = familyPaymentInfo(kids);
  const contacts = [
    ...new Map(kids.flatMap((k) => k.contacts).map((c) => [c.phone, c] as const)).values(),
  ];
  const copyAmount = accounts.length === 1 && current.totalDue > 0 ? current.totalDue : null;
  return { accounts, contacts, copyAmount };
}

/**
 * ③E 章尾「看更多」：已繳清還沒載完寫已繳清，只剩作廢沒載寫作廢；都寫還有幾張（全量 counts − 已載入）
 */
export function moreLabel(counts: Meta['counts'], groups: InvoiceGroups): string {
  const paidLeft = counts.paid - groups.paid.length;
  return paidLeft > 0
    ? `看更早的已繳清（還有 ${paidLeft} 張）`
    : `看其餘作廢的帳單（還有 ${counts.voided - groups.voided.length} 張）`;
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

/**
 * ③A 色面摘要一行（R40，#3378，擁有者 12-25）：班名＋方式寫清楚，期繳寫是哪一期，不加總。
 * - 月繳 `國二英文班（月繳）`：`12 月已繳 4,000 元`
 * - 期繳 `國二自然班（期繳・2027 上學期 2/1–6/30）`：`已繳 15,000 元`；現在不在任何一期 → `現在不在收費期間`
 * - 堂數 `國二數學班（堂數）`：`還剩 9 堂，買了 12 堂，已繳 6,000 元`；剩餘是負的寫 `已超上 N 堂`
 * - 結束後堂數還有剩（#3404）：見 `endedDetail`；`ask` 時下面放可以按的電話
 */
export function paidLine(
  line: ParentPaidLine,
  childName: string,
): { label: string; detail: string; ask?: boolean } {
  if (line.ended) return { label: `${line.className}（堂數）`, ...endedDetail(line, childName) };
  // 這個月（期）開了學費、全部是 0（#3469）：不寫「已繳 0 元」。堂數制照舊寫剩幾堂
  const paid = `已繳 ${money(line.paid)} 元`;
  const paused = line.suspended ? '停權中，' : '';
  if (line.mode === 'monthly') {
    return {
      label: `${line.className}（月繳）`,
      detail: `${paused}${Number(line.month!.slice(5, 7))} 月${line.free ? '不收學費' : paid}`,
    };
  }
  if (line.mode === 'period') {
    const p = line.period;
    return p
      ? {
          label: `${line.className}（期繳・${p.name} ${monthDay(p.startDate)}–${monthDay(p.endDate)}）`,
          detail: `${paused}${line.free ? '這期不收學費' : paid}`,
        }
      : { label: `${line.className}（期繳）`, detail: `${paused}現在不在收費期間` };
  }
  const remaining = line.remaining ?? 0;
  const left = remaining < 0 ? `已超上 ${-remaining} 堂` : `還剩 ${remaining} 堂`;
  return {
    label: `${line.className}（堂數）`,
    detail: `${paused}${left}，買了 ${line.purchased ?? 0} 堂，${paid}`,
  };
}

/**
 * 結束後堂數還有剩的那一段（#3404 定案，https://github.com/mizok/clessia/issues/3404#issuecomment-8267289600 ）：
 * 課怎麼了 → 堂數 → 錢 → 剩下的堂數怎麼辦。補課會把剩的用完時，不寫最後那句。
 */
function endedDetail(line: ParentPaidLine, childName: string): { detail: string; ask: boolean } {
  const { makeups } = line;
  const days = makeups.map(monthDay).join('、');
  const start =
    line.ended === 'withdrawn' && !line.reenrolled
      ? `${childName}已經退班`
      : line.reenrolled
        ? `${childName}之前報名的這一期已經結束`
        : `${childName}在這個班的課已經結束`;
  const toCome = makeups.length
    ? `，${days} 還有${makeups.length === 1 ? '一' : ` ${makeups.length} `}堂補課`
    : '';
  const remaining = line.remaining ?? 0;
  const sessions =
    `買了 ${line.purchased ?? 0} 堂，${line.released ? `退了 ${line.released} 堂，` : ''}目前還剩 ${remaining} 堂。` +
    (makeups.length ? `${days} 來補課會用掉 ${makeups.length} 堂。` : '');
  const paid = `${line.refunded ? '扣掉退給您的錢，' : ''}已繳 ${money(line.paid)} 元。`;
  const usedUp = makeups.length >= remaining;
  const next = usedUp
    ? ''
    : line.kept
      ? '剩下的堂數會幫您留著，要用的時候請跟補習班說一聲。'
      : '想知道剩下的堂數怎麼處理，可以問補習班。';
  return { detail: `${start}${toCome}。${sessions}${paid}${next}`, ask: !usedUp && !line.kept };
}
