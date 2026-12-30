import {
  invoiceItemLabel,
  INVOICE_STATUS_LABELS,
  isOpenInvoice,
  type Invoice,
  type InvoiceParentReport,
  type PrintHeader,
  type ReceiptInfo,
} from '@core/invoices.service';
import { taipeiDateString } from '@core/system-clock.service';

/**
 * 帳單顯示的邊界計算。狀態本身由後端推導（`@core/invoices.service`），
 * 這裡只處理後端沒回、但畫面需要的三件事。
 *
 * 抽成純函式是因為跨月、null 到期日、退費這些邊界在元件測試裡很難測乾淨
 * （charter 先例：`dashboard.util.ts`、`enrollment-event.util.ts`）。
 */

/**
 * 逾期是**衍生標記不是狀態**（billing-rules **規則 7**「欠繳：可見性，不強制」）：
 * 過了到期日且還沒繳清。（原本引成規則 4，那條是「帳單與收款一對多」。）
 *
 * 日期一律用 `YYYY-MM-DD` 字串比較，不轉 `Date` —— 這兩個值都是純日期，
 * 轉成 Date 會帶進本地時區，跨日的那幾小時會答錯一天。字典序在等長零填的
 * ISO 日期上等同時間序。
 *
 * **但這道防線只擋得住「轉 Date」，擋不住 `today` 本身就算錯**（#467）：
 * 呼叫端拿瀏覽器本地日期進來的話，這裡每一步都對，答案還是錯的。
 * `today` 一律從 `SystemClockService.todayTaipei` 來，不要自己 `new Date()`。
 */
export function isOverdue(invoice: Invoice, today: string): boolean {
  if (invoice.dueDate === null) return false;
  if (!isOpenInvoice(invoice.status)) return false;

  return invoice.dueDate < today;
}

/**
 * 收款寫入失敗的 toast（J9）。**沒有回應**（斷線、逾時：`status` 0）時伺服器可能已經記上了 ——
 * 收款 API 沒有冪等鍵，叫人「再按一次」會重複收款，所以請他先看收款記錄
 */
export function paymentWriteFailedToast(err: { status?: number; error?: { error?: string } }) {
  if (!err.status) {
    return {
      severity: 'error',
      summary: '沒有連上伺服器',
      detail: '這筆可能已經記上了。關掉這個視窗，看那張帳單的收款記錄再決定。',
      life: 10_000,
    };
  }
  return {
    severity: 'error',
    summary: '記錄失敗',
    detail: err.error?.error || `伺服器回了錯誤（${err.status}）`,
  };
}

/** 還欠多少。溢繳（收的比應繳多）回負數 —— 夾成 0 會讓「該退多少」看不見 */
export function outstanding(invoice: Invoice): number {
  // 作廢單不欠（#898）—— 淨額歸零才能作廢，但 total 還在，不擋的話會算成欠全額
  if (invoice.status === 'void') return 0;
  // 多退（淨額 < 0，#1034）也不算欠：以前 `total − 負數` 會報成比應繳還大的欠款
  if (invoice.status === 'overrefunded') return 0;
  return invoice.total - invoice.netPaid;
}

/** 溢繳多少（繳清、收的比應繳多）；其他回 0。跟「多退」相反：多退是退多了 */
export function overpaid(invoice: Invoice): number {
  return invoice.status === 'paid' ? Math.max(0, -outstanding(invoice)) : 0;
}

/** 多退了多少（淨額 < 0 的那一段）；不是多退的帳單回 0 */
export function overRefunded(invoice: Invoice): number {
  return invoice.status === 'overrefunded' ? -invoice.netPaid : 0;
}

/**
 * 收據號取**最近一次收款**的。`receipt_no` 由 DB trigger 取號，收款與退費共用同一個流水號；
 * 退費那筆的號碼是**退費證明**的（#3505），拿去印收據會印出一張不存在的收款憑證，所以濾掉。
 */
export function receiptNoOf(invoice: Invoice): number | null {
  const receipts = invoice.payments
    .filter((payment) => payment.kind === 'payment' && payment.receiptNo !== null)
    .sort((a, b) => a.paidAt.localeCompare(b.paidAt));

  return receipts.at(-1)?.receiptNo ?? null;
}

/**
 * 逾期第幾天。兩個值都是 `YYYY-MM-DD` 純日期，用 UTC 日數相減 —— 不走本地時區，
 * 跟 `isOverdue` 同一個理由。沒到期日或還沒逾期回 0。
 */
export function daysOverdue(invoice: Invoice, today: string): number {
  if (invoice.dueDate === null || invoice.dueDate >= today) return 0;
  const day = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  return Math.round((day(today) - day(invoice.dueDate)) / 86_400_000);
}

/** 最近一次收款的日期（`M/D`）；沒有收款回 null。退費不算 */
export function lastPaidOn(invoice: Invoice): string | null {
  const last = invoice.payments
    .filter((payment) => payment.kind === 'payment')
    .sort((a, b) => a.paidAt.localeCompare(b.paidAt))
    .at(-1);
  if (!last) return null;
  return `${+last.paidAt.slice(5, 7)}/${+last.paidAt.slice(8, 10)}`;
}

/**
 * 離到期日還有幾天（今天到期＝0）。`daysOverdue` 的反方向，同樣是純日期字串、UTC 日數相減。
 * 沒到期日或已逾期回 0 —— 呼叫端自己先排掉沒到期日的情況（那種帳單不談「還有幾天」）。
 */
export function daysUntilDue(invoice: Invoice, today: string): number {
  if (invoice.dueDate === null || invoice.dueDate < today) return 0;
  const day = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  return Math.round((day(invoice.dueDate) - day(today)) / 86_400_000);
}

/** 能不能收款：還欠錢（作廢單不欠、多退不欠，見 `outstanding`） */
export function canCollect(invoice: Invoice): boolean {
  return outstanding(invoice) > 0;
}

/**
 * 收款框的一行（R19，#3295）：一張帳單有好幾班還在待繳費時，第一筆收款會讓它們一起變正式，收之前要看得到。
 * 只有一班就不寫 —— 收完的結果畫面會說。
 */
export function pendingClassesNote(invoice: Pick<Invoice, 'items'>): string | null {
  const names = [
    ...new Set(
      invoice.items
        .filter((item) => item.enrollmentStatus === 'pending_payment')
        .map((item) => item.className ?? '未知班級'),
    ),
  ];
  if (names.length < 2) return null;
  return `這張帳單有 ${names.length} 班還在待繳費：${names.join('、')}。收到第一筆（含定金），就都可以開始上課。`;
}

/** 能不能印收據：至少有一筆收款（收據號由收款觸發，退費沒有） */
export function canReceipt(invoice: Invoice): boolean {
  return invoice.status !== 'void' && receiptNoOf(invoice) !== null;
}

/** 匯出範圍：對應 A6 匯出面板的三個選項 */
export type ExportScope = 'all' | 'overdue' | 'outstanding';

export const EXPORT_SCOPE_LABELS: Readonly<Record<ExportScope, string>> = {
  all: '全部帳單',
  overdue: '只有逾期',
  outstanding: '還沒繳清',
};

/**
 * 匯出的一列（Excel 欄位順序＝物件鍵順序）。金額是整數元；「逾期」用跟畫面同一個判準
 * （`isOverdue`），不另外算一份。
 */
export function invoiceExportRow(invoice: Invoice, today: string): Record<string, string | number> {
  return {
    帳單編號: invoice.invoiceNo ?? '',
    學生: invoice.studentName ?? '',
    年級: invoice.studentGrade ?? '',
    開立日: invoice.issuedAt,
    繳費期限: invoice.dueDate ?? '',
    應繳: invoice.total,
    已收: invoice.netPaid,
    尚欠: outstanding(invoice),
    狀態: INVOICE_STATUS_LABELS[invoice.status],
    逾期: isOverdue(invoice, today) ? '是' : '',
  };
}

/**
 * 這張帳單收的是哪一期（#2316）：同一位學生好幾張帳單長得一樣、收錯張的根源就是看不出期別。
 * 月結的明細帶 `periodMonth` → 「11 月學費」；其他用類型＋備註（「學費（展示用）」）。
 * 多筆明細去重後用「、」接，超過兩種寫「等 N 項」—— 列上只有一行的空間。
 * 沒有任何明細帶月份時補到期日（#2621 C-15）：「學費（展示用）· 7/15 到期」，同字的幾張才分得開。
 */
export function invoicePeriodLabel(
  invoice: Pick<Invoice, 'items'> & { dueDate?: string | null },
): string {
  const labels = [
    ...new Set(
      invoice.items.map((item) => {
        const type = invoiceItemLabel(item);
        if (item.periodMonth) return `${Number(item.periodMonth.slice(5, 7))} 月${type}`;
        // 試聽明細的 note 本身就是「試聽 2 堂 · 班名 · 12/10」（④），再包一層會「試聽（試聽…）」
        if (item.type === 'trial') return item.note ?? type;
        // 退班的備註是算式，標題只要「退班」（#3300）
        return item.note && type !== '退班' ? `${type}（${item.note}）` : type;
      }),
    ),
  ];
  const label = labels.length <= 2 ? labels.join('、') : `${labels[0]} 等 ${labels.length} 項`;
  const due = invoice.dueDate;
  if (!due || invoice.items.some((item) => item.periodMonth)) return label;
  return `${label} · ${Number(due.slice(5, 7))}/${Number(due.slice(8, 10))} 到期`;
}

/** 上次聯絡家長是幾天前（台北日期相減，不用毫秒差：昨晚 23:50 打的，今早看是 1 天）；時間讀不懂回 null */
export function daysSinceContact(at: string, today: string): number | null {
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return null;
  return Math.max(
    0,
    Math.round((Date.parse(today) - Date.parse(taipeiDateString(ms))) / 86_400_000),
  );
}

/** 對話框裡的上次聯絡：`null`＝真的沒聯絡過；沒帶或讀不懂回空字串，不說「還沒聯絡過」（#3596） */
export function lastContactText(at: string | null | undefined, today: string): string {
  if (at === null) return '還沒聯絡過';
  const days = at === undefined ? null : daysSinceContact(at, today);
  if (days === null) return '';
  return `上次聯絡：${days === 0 ? '今天' : `${days} 天前`}`;
}

/** 家長回報的日期（台北，`M/D`）：`reportedAt` 是時間戳，不准 slice（晚上回報的會差一天） */
function reportDay(report: Pick<InvoiceParentReport, 'reportedAt'>): string {
  const d = taipeiDateString(Date.parse(report.reportedAt));
  return `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
}

const yuan = (n: number) => `${n.toLocaleString('en-US')} 元`;

/**
 * 列上那一行（R5-7）：「家長回報已轉帳 12/3 · 4,800 元 · 末五碼 12345」。回報不等於收款，
 * 只是提醒櫃檯去對帳；家長沒填的段不寫（都選填）
 */
export function parentReportLine(report: InvoiceParentReport): string {
  return [
    `家長回報已轉帳 ${reportDay(report)}`,
    report.amount !== null ? yuan(report.amount) : '',
    report.last5 ? `末五碼 ${report.last5}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** 收款／詳情對話框頂端那一塊（R5-7）：「家長 12/3 回報已轉帳 4,800 元 · 末五碼 12345 · 備註」 */
export function parentReportBlock(report: InvoiceParentReport): string {
  return [
    `家長 ${reportDay(report)} 回報已轉帳${report.amount !== null ? ' ' + yuan(report.amount) : ''}`,
    report.last5 ? `末五碼 ${report.last5}` : '',
    report.note ?? '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** 作廢之後的提示（#3296）：重開了、移除了、還是單純作廢 */
export function voidedToast(result: {
  readonly data: Pick<Invoice, 'voidedAt' | 'total'>;
  readonly reopened: Pick<Invoice, 'total'> | null;
  readonly choice: 'reopen' | 'remove' | null;
}) {
  const money = (n: number) => `${n.toLocaleString('en-US')} 元`;
  if (result.reopened) {
    const { total } = result.reopened;
    return {
      severity: 'success',
      summary: '已作廢並重開一張',
      detail:
        total === 0 ? '新帳單 0 元，報名已經變正式' : `新帳單 ${money(total)}，請跟家長說一聲`,
    };
  }
  if (result.choice === 'remove') {
    return {
      severity: 'success',
      summary: '報名已移除',
      detail: result.data.voidedAt
        ? '這張帳單也一起作廢了'
        : `帳單拿掉這班，還有 ${money(result.data.total)}`,
    };
  }
  // 手動開沒寫月份時整批開帳認不出來，會再開一張（#3434 反方席條件）
  return {
    severity: 'success',
    summary: '帳單已作廢',
    detail: '學費要重開，請到「開帳」選那個月，不要手動開',
  };
}

/**
 * 收款日早於開立日（補登以前收的錢）：可以存，但先確認一次（擁有者 12-25 R31，#3368）。不早就回 null。
 * 幾張一起收時跟最晚開的那張比；兩個日期跨年才寫年份
 */
export function paidBeforeIssueMessage(
  paidAt: string,
  issuedAts: readonly string[],
): string | null {
  const issuedAt = [...issuedAts].filter(Boolean).sort().at(-1);
  if (!issuedAt || paidAt >= issuedAt) return null;
  const from = paidAt.slice(0, 4) === issuedAt.slice(0, 4) ? 1 : 0;
  const day = (d: string) => d.split('-').map(Number).slice(from).join('/');
  return `收款日 ${day(paidAt)} 早於開立日 ${day(issuedAt)}，確定？`;
}

/** 'YYYY-MM-DD' → 'M/D' */
const shortDay = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;

type Period = ReceiptInfo['periods'][number];

/** 收據一筆明細的修業期間：「10/5–10/31」，沒有結束日寫「10/5 起」 */
export function periodText(p: Pick<Period, 'from' | 'to'>): string {
  return p.to ? `${shortDay(p.from)}–${shortDay(p.to)}` : `${shortDay(p.from)} 起`;
}

/** 整張收據的修業期間：最早到最晚；有一筆沒有結束日就只寫「起」；沒有學費回 null（不印那行） */
export function periodSpan(periods: readonly Period[]): string | null {
  if (periods.length === 0) return null;
  const from = periods.map((p) => p.from).sort()[0]!;
  const ends = periods.map((p) => p.to);
  if (ends.includes(null)) return `${from} 起`;
  return `${from} 至 ${(ends as string[]).sort().at(-1)}`;
}

/** 收據抬頭少了什麼（法規要載明的）；印得出來，只提示去補 */
export function headerMissing(h: PrintHeader): string[] {
  return [
    ...(h.legalNameMissing ? ['立案名稱'] : []),
    ...(h.address ? [] : ['地址']),
    ...(h.licenseNo ? [] : ['立案證號']),
  ];
}
