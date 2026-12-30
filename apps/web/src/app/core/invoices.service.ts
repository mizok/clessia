import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { map, type Observable } from 'rxjs';
import type { RemovalMeal, TodayMealChoice } from './enrollments.service';
import { environment } from '@env/environment';
import type { EnrollmentStatus } from './enrollments.service';

/**
 * 帳單與收款。見 kb/wiki/specs/admin/finance/payments.md 與
 * kb/wiki/architecture/admin-payments-page.md。
 *
 * **狀態不是欄位** —— `status` / `total` / `netPaid` 全由後端從 items 與 payments
 * 推導後回傳（`apps/api/src/lib/invoice-status.ts`）。前端照呈現，不要自己再算一次：
 * 兩邊各算一次就會有兩個版本的真相。
 */

/**
 * 三態推導 ＋ 作廢。逾期是**正交的衍生標記**，不是狀態（billing-rules 規則 4）。
 * `void` 不是推導的，它來自 `voidedAt`（#898）。
 */
/** `overrefunded`：淨額 < 0（退的比收的多，#1034）—— 不在等錢，跟後端同名狀態同一個定義 */
export type InvoiceStatus = 'unpaid' | 'partial' | 'paid' | 'void' | 'overrefunded';

/** `trial`＝試聽單（④）：只由安排試聽開，手開與加明細不收 */
export type InvoiceItemType = 'tuition' | 'meal' | 'session_pack' | 'misc' | 'adjustment' | 'trial';
export type PaymentKind = 'payment' | 'refund';
export type PaymentMethod = 'cash' | 'transfer';

/** 待退清單的一列（#3477 PR2）：沒作廢、已繳比應繳多、還沒退也沒決定不退 */
export interface OverpaidRow {
  invoiceId: string;
  invoiceNo: string | null;
  studentId: string;
  studentName: string;
  classNames: string[];
  total: number;
  netPaid: number;
  overpaid: number;
  /** 退班造成的：決定不退之後家長會在帳單看到 `WITHDRAW_KEPT_TEXT`（#3512） */
  fromWithdrawal: boolean;
}

/** 退費送出的回應：退到錢才有 paymentId／receiptNo（退費證明，#3505） */
/** 一堂課（#3490） */
export interface ArrivalSession {
  readonly sessionId: string;
  readonly date: string;
  readonly startTime: string | null;
}

/** 一筆報名繳費前後的堂，後端算好分成四份（#3490，規則見 `kb/wiki/rules/attendance-rules.md`） */
export interface UnpaidArrivals {
  readonly enrollmentId: string;
  readonly classId: string;
  readonly studentName: string;
  readonly className: string;
  readonly toConfirm: readonly ArrivalSession[];
  readonly present: readonly ArrivalSession[];
  readonly absent: readonly ArrivalSession[];
  readonly unmarked: readonly ArrivalSession[];
}

export type ArrivalsPreviewInput =
  | {
      readonly kind: 'payment';
      readonly invoiceIds: readonly string[];
      readonly amount: number;
      readonly paidAt: string;
    }
  | {
      readonly kind: 'reopen';
      readonly invoiceId: string;
      readonly amounts: ReadonlyArray<{ readonly itemId: string; readonly amount: number }>;
    };

/** 畫面上看到的與勾的；跟伺服器重算的不同回 409 `ARRIVALS_STALE` */
export interface ArrivalsInput {
  readonly toConfirm: readonly string[];
  readonly present: readonly string[];
  readonly ticked: readonly string[];
}

export interface RefundResult {
  readonly data: Invoice;
  readonly refund: RefundPlan;
  readonly actionId: string;
  readonly paymentId: string | null;
  readonly receiptNo: number | null;
  /** 繳費前有刷卡、要行政自己點「有來」的堂；null＝讀不到（#3490） */
  readonly arrivalsToMark: UnpaidArrivals[] | null;
}

/** 退費證明（#3505）：全是退費當下存的快照＋收款紀錄 */
export interface RefundProof {
  readonly receiptNo: number;
  readonly lines: readonly string[];
  readonly handlerName: string;
  readonly amount: number;
  readonly method: string;
  readonly paidAt: string;
  readonly revokedAt: string | null;
  readonly invoiceNo: string | null;
  readonly invoiceVoided: boolean;
  readonly reissuedAs: string | null;
  readonly studentName: string;
  readonly orgName: string;
  readonly campus: {
    readonly name: string;
    readonly address: string | null;
    readonly phone: string | null;
  };
}

/** 管理端家長端同一組字（#2621 C-39，rules/ui-wording「帳單狀態」） */
export const INVOICE_STATUS_LABELS: Readonly<Record<InvoiceStatus, string>> = {
  unpaid: '待繳',
  partial: '部分繳',
  paid: '已繳清',
  void: '已作廢',
  // 多退＝退費退超過已收（淨額 < 0，billing-rules #1034），不是「多收」；ui-wording 的「多收，將退還」方向相反，待計畫席裁
  overrefunded: '多退',
};

/**
 * 「還在等錢」的唯一定義，跟後端 `lib/invoice-status.ts` 的 `isOpenInvoice` 同一條。
 * 列舉「是」而不是排除「不是」—— `status !== 'paid'` 會把作廢單算成欠全額（#898）。
 */
export function isOpenInvoice(status: InvoiceStatus): boolean {
  return status === 'unpaid' || status === 'partial';
}

export interface VoidPreview {
  /** 作廢後就沒有帳單可收的待繳費報名；空的＝不用選 */
  readonly pending: ReadonlyArray<{ id: string; className: string; studentName: string }>;
  /** 不能選「他不報了」的原因 */
  readonly removalBlocked: string | null;
  /** 上過課或收過錢的那一筆：改開退班視窗（#3488） */
  readonly withdrawFirst: {
    readonly id: string;
    readonly className: string;
    readonly studentName: string;
    readonly reason: 'attended' | 'paid';
  } | null;
  /** 選「他不報了」之後這張單還留著的金額；null＝整張作廢 */
  readonly remaining: number | null;
  /** 同上，今天的餐也選取消的話 */
  readonly remainingIfTodayCancelled: number | null;
  readonly lastClassWithCard: boolean;
  /** 作廢不重開會一起取消的少收（重開帳單後要再填） */
  readonly waived: number;
  /** 開帳時扣過停權的學費明細各扣幾堂 */
  readonly suspendedDeducted: ReadonlyArray<{ readonly itemId: string; readonly count: number }>;
  /** 選「他不報了」之後那天就沒有課的餐（#3494） */
  readonly meals: readonly RemovalMeal[];
}

/** 待繳費的報名怎麼辦：重開一張（只帶改過的），或他不報了 */
export type VoidPendingChoice =
  | {
      readonly kind: 'reopen';
      readonly amounts: ReadonlyArray<{ readonly itemId: string; readonly amount: number }>;
      /** 改過才帶；沒帶＝沿用原本的繳費期限 */
      readonly dueDate?: string;
      readonly arrivals?: ArrivalsInput;
    }
  | { readonly kind: 'remove'; readonly todayMeal?: TodayMealChoice };

export interface VoidResult {
  readonly data: Invoice;
  /** 重開的那一張；沒有重開是 null */
  readonly reopened: Invoice | null;
}

/** 「調整」不在這裡 —— 依正負寫「折扣」／「補收」（擁有者 12-08），一律走 `invoiceItemLabel` */
export const INVOICE_ITEM_TYPE_LABELS: Readonly<
  Record<Exclude<InvoiceItemType, 'adjustment'>, string>
> = {
  tuition: '學費',
  meal: '餐費',
  session_pack: '堂數包',
  misc: '雜項',
  trial: '試聽',
};

/** 退班時調整的明細，伺服器寫的備註開頭（`withdraw-settlement.ts`） */
const WITHDRAW_NOTE = '退班：';
/** 班結束後調整的（`class-settle-decide.ts`，#3404） */
const CLASS_END_NOTE = '班結束：';

/** 明細類型的字：調整（DB 的 adjustment）負數寫「折扣」、正數寫「補收」（擁有者 12-08），退班減的寫「退班」（#3300），不收的堂寫「沒上的課」（#3455） */
export function invoiceItemLabel(item: {
  type: InvoiceItemType;
  amount: number;
  note?: string | null;
  waiverRole?: InvoiceItem['waiverRole'];
}): string {
  if (item.waiverRole === 'waive') return '沒上的課';
  if (item.type === 'adjustment' && item.note?.startsWith(WITHDRAW_NOTE)) return '退班';
  if (item.type === 'adjustment' && item.note?.startsWith(CLASS_END_NOTE)) return '班結束';
  if (item.type === 'adjustment') return item.amount < 0 ? '折扣' : '補收';
  return INVOICE_ITEM_TYPE_LABELS[item.type];
}

/** 退班多繳、決定不退之後，家長帳單裡的那句（擁有者 12-30 定）；財務按〔決定不退〕時的預告同一句（#3512） */
export const WITHDRAW_KEPT_TEXT = '退班已結算，不另外退費。有問題請洽櫃檯。';

/** 班延期改過期的學費（#3529）：「原 10–12 月，班改到 1/5 開課」；後台與家長同一句 */
export function movedFromText(moved: { label: string; opensOn: string }): string {
  const [, month, day] = moved.opensOn.split('-').map(Number);
  return `原 ${moved.label}，班改到 ${month}/${day} 開課`;
}

/**
 * 明細的「說明」：班名 · 備註或月份（#2924 A16：同一張兩班學費「學費 4,800 · 2026-11-01」一模一樣，靠班名分）。
 * 詳情的明細表與收費單同一個寫法；都沒有回 null
 */
export function invoiceItemDescription(
  item: Pick<InvoiceItem, 'className' | 'note' | 'periodMonth' | 'billingPeriodName' | 'movedFrom'>,
): string | null {
  // 12-11 重排：期繳寫期名、月繳寫「10 月」（不寫 2026-10-01）；堂數包等沒有期別的照舊
  const when =
    item.billingPeriodName ??
    (item.periodMonth ? `${Number(item.periodMonth.slice(5, 7))} 月` : null);
  const note = item.note?.replace(WITHDRAW_NOTE, '').replace(CLASS_END_NOTE, '');
  // 改過期的（#3529）：原本的備註是舊那期的算式，照留；前面先寫現在是哪期、為什麼
  const describe = item.movedFrom ? [when, movedFromText(item.movedFrom), note] : [note ?? when];
  // 「退班」寫在類型那格了，說明不再重複
  const parts = [item.className, ...describe].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

export const PAYMENT_METHOD_LABELS: Readonly<Record<PaymentMethod, string>> = {
  cash: '現金',
  transfer: '轉帳',
};

/** 訂餐表的一天（`GET /api/invoices/:id/meal-records`） */
export interface InvoiceMealRecord {
  date: string;
  unitPrice: number;
}

export interface InvoiceItem {
  id: string;
  type: InvoiceItemType;
  enrollmentId: string | null;
  /** 整數。`adjustment` 可以是負數 */
  amount: number;
  billingPeriodId: string | null;
  periodMonth: string | null;
  note: string | null;
  /** 明細所屬報名的班名（#2924 A16）；沒有報名（餐費、雜項、折扣…）是 null */
  className?: string | null;
  /** 明細所屬報名的狀態；沒有報名是 null */
  enrollmentStatus?: EnrollmentStatus | null;
  /** 期繳明細的收費期間名；月繳、餐費等是 null */
  billingPeriodName?: string | null;
  /** 班延期改過期的學費（#3529）：原本哪期、班哪天開課 */
  movedFrom?: { label: string; opensOn: string } | null;
  /** 少收、補收寫的明細：作廢重開時照抄、不能手改（#3434） */
  waiverRole?: 'waive' | 'recharge' | null;
}

export interface PaymentRecord {
  id: string;
  /** 退費是**負向收款**，不是帳單狀態也不是另一張帳單 */
  kind: PaymentKind;
  /** 恆正 —— 正負由 `kind` 決定 */
  amount: number;
  method: PaymentMethod;
  paidAt: string;
  proofPath: string | null;
  /** DB trigger 取號。沒有收款就沒有收據可印 */
  receiptNo: number | null;
  note: string | null;
  recordedBy: string | null;
}

export interface Invoice {
  id: string;
  orgId: string;
  /** 這張帳單屬於哪間分校（一張只屬於一間，#3298） */
  campusId?: string;
  campusName?: string | null;
  studentId: string;
  /** INV-YYMM-NNN（#1459）。null 只會是回填前的舊單 */
  invoiceNo: string | null;
  studentName: string | null;
  /** #1314 (a)：帳單列表的年級欄 */
  studentGrade: string | null;
  issuedAt: string;
  /** 可為 null —— 沒有到期日就不會逾期 */
  dueDate: string | null;
  note: string | null;
  /** 推導值 */
  status: InvoiceStatus;
  /** 明細加總 */
  total: number;
  /** 收款減退費 */
  netPaid: number;
  /** #898。作廢不可撤銷；三個欄位同進同出（voidedBy 可能因帳號被刪而是 null） */
  voidedAt: string | null;
  voidedBy: string | null;
  voidReason: string | null;
  items: InvoiceItem[];
  payments: PaymentRecord[];
  createdAt: string;
  updatedAt: string;
  /**
   * #2651 N-10：這位學生的家長最近一次被聯絡（contact_logs 最新一筆，不綁帳單）。
   * **只有列表帶**；沒聯絡過是 null，單張與收款回應沒有這個欄位（undefined）
   */
  lastContactAt?: string | null;
  /**
   * R5-7：家長「我已轉帳」回報、等櫃檯確認的那一筆（一張同時只有一筆）。列表、依學生分組、單張詳情帶；
   * 只在未繳清的帳單上有。收款回應沒有這個欄位（undefined）。回報不等於收款
   */
  parentReport?: InvoiceParentReport | null;
}

export interface InvoiceParentReport {
  id: string;
  last5: string | null;
  amount: number | null;
  note: string | null;
  /** timestamptz */
  reportedAt: string;
}

/** 帳單學生的一位家長（#1625 快速聯絡）。沒有留電話／email 是 null，不是整列消失 */
export interface InvoiceParentContact {
  id: string;
  name: string;
  relation: string | null;
  phone: string | null;
  email: string | null;
  isPrimary: boolean;
}

/** 匯款資料（分校覆寫優先、以內容去重）；多筆時 `campusName` 標是哪個分校 */
export interface InvoicePaymentInfo {
  campusName: string | null;
  text: string;
}

/** **只有單張 GET 回**（#1625）：列表不帶家長個資 */
export interface InvoiceDetail extends Invoice {
  parents: InvoiceParentContact[];
  paymentInfo: InvoicePaymentInfo[];
}

export type DueState = 'overdue' | 'dueSoon' | 'notDue';

export interface InvoiceQueryParams {
  /** 只吃 uuid；姓名關鍵字用 `search` */
  studentId?: string;
  /**
   * 只看這間分校的帳單（#1314 DB-campus）。後端跟受限範圍取交集；一張帳單只屬於一間分校（#3298），
   * 各校加總＝全部分校
   */
  campusId?: string;
  /** 學生姓名、任一位家長姓名、或帳單編號（部分比對；#1314 (a)、#1459） */
  search?: string;
  /**
   * 催繳的三個子集(#639)。**同一個母體(未繳清)、差別只在日期那一半**,
   * 所以 UI 做成三選一;並用的話是交集,不是聯集。
   *
   * | | 語意 | 沒有到期日的帳單 |
   * | --- | --- | --- |
   * | `outstanding` | 未繳清 —— **催繳母體** | **含** |
   * | `overdue` | 已逾期未繳清 | 不含 |
   * | `dueWithin` | N 天內到期且未繳清 | 不含 |
   *
   * 「沒有到期日 = 還沒發收費袋」那一欄是使用者 2026-09-07 裁的:
   * **帳單存在 = 這筆錢記下來了**(所以算未繳清),**但沒告訴家長期限就不該去催**。
   */
  outstanding?: boolean;
  /** 過了 due_date 且還沒繳清。行政的追繳清單 */
  overdue?: boolean;
  /** N 天內到期且未繳清。今天與第 N 天都含;`0` = 只看今天到期 */
  dueWithin?: number;
  /** 推導出來的狀態（PR #64 加的）。**與 `overdue` 可並用** —— 「部分繳 + 逾期」是常見組合 */
  status?: InvoiceStatus;
  /**
   * 未繳清的互斥章（#1314 P1）。判準在後端 `lib/invoice-overdue.ts` 的 `dueStateOn`：
   * `dueSoon` = 今天到第 `summary.dueSoon.days` 天（含）；`notDue` 含沒有到期日的。
   * 與上面三者並用是交集
   */
  dueState?: DueState;
  /** 'YYYY-MM' = 只看這個月開立的（匯出，#1314 P4） */
  issuedMonth?: string;
  /** 只看有家長回報已轉帳、等確認的未繳清帳單（R5-7） */
  reported?: boolean;
  page?: number;
  pageSize?: number;
}

export interface InvoiceListMeta {
  /**
   * **篩後全體的筆數**，兩條查詢路徑都是（PR #64 修正）：沒帶推導條件時是 DB 的
   * `count: 'exact'`，帶了 `status` / `overdue` 時是後端全撈篩完之後、
   * `sliceDerivedPage` 切頁**之前**的筆數。可以拿來算總頁數。
   */
  total: number;
  page: number;
  pageSize: number;
}

export interface InvoiceListResponse {
  data: Invoice[];
  meta: InvoiceListMeta;
}

/** 依學生分組的一組（#2651 N-9）：組內依到期日，`invoices[0]` 是最早到期的那張 */
export interface InvoiceStudentGroup {
  studentId: string;
  studentName: string | null;
  studentGrade: string | null;
  count: number;
  oldestDueDate: string | null;
  outstanding: number;
  /** 這位學生最近一次聯絡家長（#2651 N-10）；組內各張也帶同一個值 */
  lastContactAt: string | null;
  invoices: Invoice[];
}

/**
 * `meta.total` 是學生數；`invoiceCount` 是帳單張數；`outstanding` 是全部組（不是這一頁）的尚欠合計
 * —— 三個數同一支回應，逾期章頭不跟 summary 混讀（#2735）
 */
export interface InvoiceByStudentResponse {
  data: InvoiceStudentGroup[];
  meta: InvoiceListMeta & { invoiceCount: number; outstanding: number };
}

export interface CreateInvoiceItemInput {
  type: InvoiceItemType;
  enrollmentId?: string;
  amount: number;
  billingPeriodId?: string;
  periodMonth?: string;
  note?: string;
}

export interface CreateInvoiceInput {
  studentId: string;
  /** 算哪間分校（#3298） */
  campusId?: string;
  issuedAt?: string;
  /** 沒給的話後端用 org 的 `invoice_due_days` 算（預設 14 天） */
  dueDate?: string | null;
  note?: string;
  items?: CreateInvoiceItemInput[];
}

/** 收款時一併轉正式的報名／繳清而完成的申請（#1778）；退費兩個都是空陣列 */
export interface PaymentSideEffectRow {
  id: string;
  studentId: string;
  studentName: string;
  className: string;
}

export interface RecordPaymentResult {
  data: Invoice;
  activatedEnrollments?: PaymentSideEffectRow[];
  completedRequests?: PaymentSideEffectRow[];
}

/** 收款（退費改走 `refund()`：先問原因、少收多少由財務填，#3434） */
export interface RecordPaymentInput {
  amount: number;
  method: PaymentMethod;
  paidAt?: string;
  proofPath?: string;
  note?: string;
  /** 帶入的家長回報（R5-7）：收款成功時同一交易標成已確認 */
  paymentReportId?: string;
  arrivals?: ArrivalsInput;
}

/** 退費先問原因（#3434 R22）。`withdrawn`／`class_ended` 是已退班、已結束的多繳，由系統帶 */
export type RefundReason =
  | 'overpaid'
  | 'withdrawn'
  | 'class_ended'
  | 'sessions'
  | 'item'
  | 'mistake'
  | 'transfer'
  | 'withdrawal_settle'
  /** 班結束後處理時的決定（#3404） */
  | 'class_end_settle'
  /** 決定不退多繳的（#3477 PR2）：amount＝當時多繳的金額，不是退出去的錢 */
  | 'keep_overpaid';

export interface RefundRequest {
  reason: RefundReason;
  enrollmentId?: string;
  /** 選填：哪幾堂不收（只當紀錄） */
  sessionIds?: string[];
  /** 堂數制：退幾堂 */
  packCount?: number;
  itemId?: string;
  /** 少收多少（已繳清＝退多少），財務自己填（擁有者 12-27） */
  amount?: number;
}

/**
 * `attended` 出席、`future` 還沒上、`absent` 缺席、`on_leave` 請假、`open` 沒點名、
 * `cancelled` 停課沒補（到停課名單改）、`class_ended` 收班取消
 */
export type RefundSessionState =
  'attended' | 'future' | 'absent' | 'on_leave' | 'open' | 'cancelled' | 'class_ended';

export type RefundSessionMark =
  'waived' | 'recharged' | 'kept' | 'class_cancel' | 'deducted' | 'handled' | 'suspended';

export interface RefundOptions {
  total: number;
  netPaid: number;
  overpaid: number;
  enrollments: Array<{ id: string; studentName: string; className: string; pack: boolean }>;
  enrollmentId: string | null;
  ended: 'withdrawn' | 'class_ended' | null;
  sessions: Array<{
    id: string;
    date: string;
    startTime: string;
    state: RefundSessionState;
    /** 已經不收多少（null＝沒問過；0＝問過、照收） */
    waivedAmount: number | null;
    pickable: boolean;
    defaultOn: boolean;
    /** 那堂旁邊寫什麼；文字在退費視窗的 `markLabel` */
    mark: RefundSessionMark | null;
  }>;
  /** 列不出這期的堂（沒排課、手動開的帳單…）：不給勾，金額照樣能填 */
  sessionsError: string | null;
  packRemaining: number | null;
  /** 選的那班在這張帳單還剩的學費＝少收的上限 */
  feeLeft: number | null;
  items: Array<{ id: string; type: 'misc' | 'meal'; label: string; amount: number }>;
  actions: Array<{
    id: string;
    reason: RefundReason;
    amount: number;
    createdAt: string;
    revokedAt: string | null;
    /** 撤不了的原因（null＝可以撤） */
    block: string | null;
    /** 退的錢記在作廢的舊單上：撤回只能選「給了，家長要再繳」 */
    moneyOnVoided: boolean;
    /** 退費證明號碼（退到錢的才有，#3505） */
    receiptNo: number | null;
    /** 補印用；撤回選「還沒給」後是 null（不能再印） */
    paymentId: string | null;
    /** 退班時少收、列不出堂的：還能整筆補收多少（#3477）；其他是 null */
    rechargeable: number | null;
  }>;
}

export interface RefundPlan {
  reason: RefundReason;
  enrollmentId: string | null;
  total: number;
  netPaid: number;
  /** 這次帳單減多少 */
  lowerBy: number;
  /** 這次退多少（0＝只減帳單） */
  refund: number;
  lines: Array<{ label: string; amount: number }>;
}

/** 同一位學生幾張一次收（#2651 N-9）：依到期日先後沖，每張各一筆收款 */
export interface RecordPaymentsBatchInput {
  invoiceIds: string[];
  amount: number;
  method: PaymentMethod;
  paidAt?: string;
  note?: string;
  arrivals?: ArrivalsInput;
}

export interface RecordPaymentsBatchResult {
  data: Invoice[];
  allocations: Array<{ invoiceId: string; amount: number; paymentId: string }>;
}

interface SummaryBucket {
  count: number;
  outstanding: number;
}

/**
 * `GET /invoices/summary`（#1382）。金額與張數都由後端加總，前端只顯示。
 *
 * 未繳清的三章 `overdue`／`dueSoon`／`notDue`（#1314 P1）互斥、聯集＝ `unpaid`＋`partial`。
 * **章名的天數讀 `dueSoon.days`**，不要在前端另存一份
 */
export interface InvoiceSummary {
  byStatus: {
    unpaid: SummaryBucket;
    partial: SummaryBucket;
    /** `received`＝繳清帳單的淨收（收款 − 退費，同 `month.received` 定義；已繳清章的「收到 NT$」） */
    paid: { count: number; received: number };
    overrefunded: { count: number };
    void: { count: number };
  };
  overdue: SummaryBucket;
  dueSoon: SummaryBucket & { days: number };
  notDue: SummaryBucket;
  /** 未繳清總待收（#1314 P3）＝三章 outstanding 和；不含作廢與多退 */
  outstanding: number;
  /** 本月（台北）開立的非作廢帳單：應收＝明細合計、已收＝至今淨收 */
  month: { month: string; billed: number; received: number };
}

@Injectable({ providedIn: 'root' })
export class InvoicesService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/invoices`;

  list(params?: InvoiceQueryParams): Observable<InvoiceListResponse> {
    return this.http.get<InvoiceListResponse>(this.endpoint, { params: toQuery(params) });
  }

  /** 同一組條件，依學生分組、分頁單位是學生（#2651 N-9） */
  listByStudent(params?: InvoiceQueryParams): Observable<InvoiceByStudentResponse> {
    return this.http.get<InvoiceByStudentResponse>(`${this.endpoint}/by-student`, {
      params: toQuery(params),
    });
  }

  /**
   * 學生檔案帳單章（#2962 第 6 列）：這位學生的全部帳單＋由同一份清單加總的摘要，一次回應（不設 200 張上限）。
   * 契約釘 summary＝data 聚合（kb/wiki/rules/single-source-numbers.md）
   */
  forStudent(studentId: string): Observable<{ data: Invoice[]; summary: InvoiceSummary }> {
    return this.http.get<{ data: Invoice[]; summary: InvoiceSummary }>(
      `${this.endpoint}/student/${studentId}`,
    );
  }

  /** 帶 `studentId` 只算該生（學生檔案帳單章，#1314 P3）；`campusId` 同列表 */
  summary(params?: { studentId?: string; campusId?: string }): Observable<InvoiceSummary> {
    const query: Record<string, string> = {};
    if (params?.studentId) query['studentId'] = params.studentId;
    if (params?.campusId) query['campusId'] = params.campusId;
    return this.http.get<InvoiceSummary>(`${this.endpoint}/summary`, { params: query });
  }

  get(id: string): Observable<{ data: InvoiceDetail }> {
    return this.http.get<{ data: InvoiceDetail }>(`${this.endpoint}/${id}`);
  }

  /** 收費單附的訂餐表：這張餐費明細開進去的那幾天（擁有者 12-08） */
  mealRecords(id: string): Observable<{ data: InvoiceMealRecord[] }> {
    return this.http.get<{ data: InvoiceMealRecord[] }>(`${this.endpoint}/${id}/meal-records`);
  }

  create(input: CreateInvoiceInput): Observable<{ data: Invoice }> {
    return this.http.post<{ data: Invoice }>(this.endpoint, input);
  }

  addItem(id: string, input: CreateInvoiceItemInput): Observable<{ data: Invoice }> {
    return this.http.post<{ data: Invoice }>(`${this.endpoint}/${id}/items`, input);
  }

  /**
   * 作廢（#898）。**不可撤銷**。淨額 ≠ 0、已作廢、連到堂數包時後端回 409，
   * `error` 是給行政看的完整句子（含下一步該做什麼），直接顯示即可。
   */
  /** 作廢前：有沒有待繳費的報名會沒有帳單（#3296） */
  voidPreview(id: string): Observable<{ data: VoidPreview }> {
    return this.http.get<{ data: VoidPreview }>(`${this.endpoint}/${id}/void-preview`);
  }

  voidInvoice(id: string, reason: string, pending?: VoidPendingChoice): Observable<VoidResult> {
    return this.http.post<VoidResult>(`${this.endpoint}/${id}/void`, {
      reason,
      ...(pending ? { pending } : {}),
    });
  }

  removeItem(id: string, itemId: string): Observable<{ data: Invoice }> {
    return this.http.delete<{ data: Invoice }>(`${this.endpoint}/${id}/items/${itemId}`);
  }

  /**
   * 收款走這支（退費走 `refund()`）。回的是**整張帳單**（狀態已重新推導），
   * 收款時另帶這次轉正式的報名、完成的申請（#1778）
   */
  recordPayment(id: string, input: RecordPaymentInput): Observable<RecordPaymentResult> {
    return this.http.post<RecordPaymentResult>(`${this.endpoint}/${id}/payments`, input);
  }

  /** 退費視窗要的選項；`enrollmentId` 選了哪一班（多班時） */
  refundOptions(id: string, enrollmentId?: string): Observable<{ data: RefundOptions }> {
    // 多班時選了哪一班；沒選由伺服器挑（只有一班時）
    const query: Record<string, string> = {};
    if (enrollmentId) query['enrollmentId'] = enrollmentId;
    return this.http.get<{ data: RefundOptions }>(`${this.endpoint}/${id}/refund-options`, {
      params: query,
    });
  }

  previewRefund(id: string, request: RefundRequest): Observable<{ data: RefundPlan }> {
    return this.http.post<{ data: RefundPlan }>(`${this.endpoint}/${id}/refunds/preview`, request);
  }

  /** 送出：寫少收、減帳單、有錢才記退費；回整張帳單 */
  refund(
    id: string,
    input: RefundRequest & {
      method: PaymentMethod;
      paidAt?: string;
      note?: string;
      /** 畫面上看到的應收、已繳：不同就回 409（視窗開著時有人收款或改過帳） */
      expected: { total: number; netPaid: number };
    },
  ): Observable<RefundResult> {
    return this.http.post<RefundResult>(`${this.endpoint}/${id}/refunds`, input);
  }

  /** 退費證明要印的內容（退費當下的快照；`id` 是錢所在的舊單或動作搬去的新單都可以，#3505） */
  refundProof(id: string, paymentId: string): Observable<RefundProof> {
    return this.http
      .get<{ data: RefundProof }>(`${this.endpoint}/${id}/refund-proofs/${paymentId}`)
      .pipe(map((r) => r.data));
  }

  /** 撤回最近一筆退費；`moneyReturned`＝錢已經給家長了（退費留著、家長要再繳） */
  revokeRefund(
    id: string,
    actionId: string,
    input: { moneyReturned: boolean; note: string },
  ): Observable<{ data: Invoice }> {
    return this.http.post<{ data: Invoice }>(
      `${this.endpoint}/${id}/refunds/${actionId}/revoke`,
      input,
    );
  }

  /** 補收不收過的堂 */
  recharge(
    id: string,
    input:
      | { enrollmentId: string; sessionIds: string[]; note: string }
      | { actionId: string; note: string },
  ): Observable<{ data: Invoice }> {
    return this.http.post<{ data: Invoice }>(`${this.endpoint}/${id}/recharges`, input);
  }

  /** 收款、作廢重開之前：會轉正式的報名，繳費前有刷卡來上課的是哪幾堂（#3490） */
  previewArrivals(input: ArrivalsPreviewInput): Observable<UnpaidArrivals[]> {
    return this.http
      .post<{ data: UnpaidArrivals[] }>(`${this.endpoint}/payments/arrivals-preview`, input)
      .pipe(map((res) => res.data));
  }

  recordPaymentsBatch(input: RecordPaymentsBatchInput): Observable<RecordPaymentsBatchResult> {
    return this.http.post<RecordPaymentsBatchResult>(`${this.endpoint}/payments/batch`, input);
  }

  /** 待退清單；待辦列的數字就是這支的筆數（同一支查詢） */
  overpaidQueue(campusId?: string): Observable<OverpaidRow[]> {
    return this.http
      .get<{ data: OverpaidRow[] }>(`${this.endpoint}/overpaid-queue`, {
        params: campusId ? { campusId } : {},
      })
      .pipe(map((res) => res.data));
  }

  /** 多繳的決定不退：409 `STALE`＝帳單剛被改過 */
  keepOverpaid(
    id: string,
    input: { note: string; expected: { total: number; netPaid: number } },
  ): Observable<{ actionId: string }> {
    return this.http.post<{ actionId: string }>(`${this.endpoint}/${id}/keep-overpaid`, input);
  }

  /** 家長回報已轉帳、等確認的未繳清帳單張數（R5-7 待處理列）：同一支列表，只取 `meta.total` */
  countReported(campusId?: string): Observable<number> {
    return this.list({ reported: true, campusId, pageSize: 1 }).pipe(map((res) => res.meta.total));
  }

  /** 家長回報「沒收到」（R5-7）：家長端那張會寫「櫃檯沒有對到」，可以再報。409 `REPORT_RESOLVED`＝已處理過 */
  dismissReport(id: string, reportId: string): Observable<void> {
    return this.http.post<void>(`${this.endpoint}/${id}/reports/${reportId}/dismiss`, {});
  }
}

/** `overdue: false` 被當成「沒給」是這種轉換最典型的錯法，所以只在 true 時送 */
function toQuery(params?: InvoiceQueryParams): Record<string, string> {
  if (!params) return {};

  const query: Record<string, string> = {};
  if (params.studentId) query['studentId'] = params.studentId;
  if (params.campusId) query['campusId'] = params.campusId;
  if (params.search) query['search'] = params.search;
  if (params.outstanding) query['outstanding'] = 'true';
  if (params.overdue) query['overdue'] = 'true';
  if (params.reported) query['reported'] = 'true';
  // `dueWithin: 0` 是有效值(只看今天到期)—— 用 `!= null` 不是 truthy,
  // 否則「今天到期」那一批會靜靜變成「沒篩」
  if (params.dueWithin !== undefined && params.dueWithin !== null) {
    query['dueWithin'] = String(params.dueWithin);
  }
  if (params.status) query['status'] = params.status;
  if (params.dueState) query['dueState'] = params.dueState;
  if (params.issuedMonth) query['issuedMonth'] = params.issuedMonth;
  if (params.page !== undefined) query['page'] = String(params.page);
  if (params.pageSize !== undefined) query['pageSize'] = String(params.pageSize);
  return query;
}
