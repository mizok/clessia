import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '@env/environment';

/** `void` 來自作廢（#898），不是推導。家長端看得到作廢單但不計應繳 */
export type ParentInvoiceStatus = 'unpaid' | 'partial' | 'paid' | 'void' | 'overrefunded';
export type ParentInvoiceItemType =
  'tuition' | 'meal' | 'session_pack' | 'misc' | 'adjustment' | 'trial';
export type ParentPaymentKind = 'payment' | 'refund';
export type ParentPaymentMethod = 'cash' | 'transfer';

export interface ParentInvoiceItem {
  id: string;
  type: ParentInvoiceItemType;
  amount: number;
  periodMonth: string | null;
  /** 班名（#1314 PP2）：掛在報名的明細才有；餐費等 → null */
  className: string | null;
  /** 期繳明細的收費期間名（家長繳費重做 Q3）；月繳、餐費 → null */
  billingPeriodName: string | null;
  /** 班延期改過期的學費（#3529）：原本哪期、班哪天開課 */
  movedFrom?: { label: string; opensOn: string } | null;
  /** 退班時減的那筆（#3300） */
  isWithdrawal?: boolean;
  /** 沒上的課不收，減的那筆（#3455） */
  isWaived?: boolean;
}

export interface ParentPaymentRecord {
  id: string;
  kind: ParentPaymentKind;
  amount: number;
  method: ParentPaymentMethod;
  paidAt: string;
  receiptNo: number | null;
}

export interface ParentInvoice {
  id: string;
  /** INV-YYMM-NNN（#1459）；回填前的舊單 → null */
  invoiceNo: string | null;
  issuedAt: string;
  dueDate: string | null;
  status: ParentInvoiceStatus;
  /** 只給時間 —— 作廢理由與經手人是行政內部，後端不外流 */
  voidedAt: string | null;
  /** 這張帳單屬於哪間分校（#3298） */
  campusName: string | null;
  total: number;
  netPaid: number;
  items: ParentInvoiceItem[];
  payments: ParentPaymentRecord[];
  /** 最新一筆「我已轉帳」回報（R5-7）：pending 等櫃檯確認、dismissed 櫃檯沒對到；沒回報過或已確認 → null */
  report: ParentPaymentReport | null;
  /** 多繳是退班造成的（#3512）：哪幾班、財務決定不退了沒；其他 → null */
  withdrawal: { classNames: string[]; kept: boolean } | null;
  createdAt: string;
}

export interface ParentPaymentReport {
  status: 'pending' | 'dismissed';
  /** timestamptz */
  reportedAt: string;
  last5: string | null;
  amount: number | null;
}

export interface ParentPaymentReportInput {
  last5?: string;
  amount?: number;
  note?: string;
}

export interface ParentInvoiceListResponse {
  data: ParentInvoice[];
  meta: {
    total: number;
    page: number;
    pageSize: number;
    /** 這個孩子全部未繳清帳單的 (total − netPaid) 加總，不分頁截斷 */
    totalDue: number;
    /** 已繳清但收的比應繳多的部分加總（多繳，#3219），不分頁截斷；多退、作廢、退班造成的（#3512）不算 */
    overpaid: number;
    /** 退了、帳還沒結完的班（#3512）；財務決定不退的不算 */
    settlingClasses: string[];
    /** 全量張數（#2446），不受分頁截斷 */
    /** `free`＝不用繳的張數（#3469），算在 `paid` 裡面 */
    counts: { pending: number; paid: number; voided: number; free: number };
    /** 待繳裡最早、已過的期限；沒有 → null */
    overdueSince: string | null;
    /** 待繳裡最早、還沒過的期限（今天到期算這邊）；沒有 → null */
    nextDue: string | null;
    /**
     * 補習班帳戶資訊（#1073）：這個孩子在籍分校的生效值，以內容去重。
     * 多筆時 `campusName` 標分校；全都沒設定 → `[]`。
     */
    paymentInfo: Array<{ campusName: string | null; text: string }>;
    /** 在籍分校的電話（#2672），以電話去重；沒帳戶資訊時「怎麼繳」退回請洽櫃檯＋撥號 */
    contacts: Array<{ campusName: string; phone: string; businessHours: string | null }>;
    /**
     * 上方摘要（R40，#3378）：現在的報名照繳費方式一行一筆，不加總。`paid` 是這筆報名本月（月繳）、
     * 涵蓋今天那一期（期繳）或堂數包（堂數）的已收，跨班合開的單照比例分攤
     */
    lines: ParentPaidLine[];
  };
}

export interface ParentPaidLine {
  enrollmentId: string;
  className: string;
  mode: 'monthly' | 'period' | 'session_pack';
  /** 停權中：照列，前面多寫「停權中」（#3495） */
  suspended: boolean;
  /** 月繳：本月 YYYY-MM；其他 null */
  month: string | null;
  /** 期繳：涵蓋今天的收費期間；沒有那一期或不是期繳 → null */
  period: { name: string; startDate: string; endDate: string } | null;
  paid: number;
  /** 這個月（月繳）／這期（期繳）開了學費、全部是 0（#3469）；堂數制一律 false */
  free: boolean;
  /** 堂數制：買了幾堂、還剩幾堂（負的＝超上）；其他 null */
  purchased: number | null;
  remaining: number | null;
  /** 堂數制：退掉幾堂；其他 null */
  released: number | null;
  /** 堂數制：已繳是扣掉退款之後的 */
  refunded: boolean;
  /** 課結束了、堂數還有剩（#3404）：class＝跟著班結束、withdrawn＝自己退班；還在上＝null */
  ended: 'class' | 'withdrawn' | null;
  /** 結束後財務已經決定把剩的堂數留著；還沒決定是 false */
  kept: boolean;
  /** 結束後，同一班又重新報名了 */
  reenrolled: boolean;
  /** 結束後還要來上的補課 YYYY-MM-DD，早的在前 */
  makeups: string[];
  /** 結束的那個班的分校電話；還在上、沒填 → [] */
  contacts: Array<{ campusName: string; phone: string; businessHours: string | null }>;
}

export interface ParentInvoiceListParams {
  childId: string;
  page?: number;
  pageSize?: number;
}

@Injectable({ providedIn: 'root' })
export class ParentBillingService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/api/me/billing`;

  list(params: ParentInvoiceListParams): Observable<ParentInvoiceListResponse> {
    const query: Record<string, string | number> = { childId: params.childId };
    if (params.page !== undefined) query['page'] = params.page;
    if (params.pageSize !== undefined) query['pageSize'] = params.pageSize;

    return this.http.get<ParentInvoiceListResponse>(this.base, { params: query });
  }

  /** 「我已轉帳」（R5-7）：寫一筆待確認單給櫃檯。409 `ALREADY_REPORTED`＝已有一筆在等確認 */
  report(
    invoiceId: string,
    body: ParentPaymentReportInput,
  ): Observable<{ data: ParentPaymentReport }> {
    return this.http.post<{ data: ParentPaymentReport }>(`${this.base}/${invoiceId}/reports`, body);
  }

  /** 帳單詳情的訂餐表（同管理端收費單，擁有者 12-08）；沒餐費明細回空 */
  mealRecords(invoiceId: string): Observable<{ data: { date: string; unitPrice: number }[] }> {
    return this.http.get<{ data: { date: string; unitPrice: number }[] }>(
      `${this.base}/${invoiceId}/meal-records`,
    );
  }
}
