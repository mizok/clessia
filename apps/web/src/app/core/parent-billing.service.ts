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
  /** 退班時減的那筆（#3300） */
  isWithdrawal?: boolean;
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
  total: number;
  netPaid: number;
  items: ParentInvoiceItem[];
  payments: ParentPaymentRecord[];
  /** 最新一筆「我已轉帳」回報（R5-7）：pending 等櫃檯確認、dismissed 櫃檯沒對到；沒回報過或已確認 → null */
  report: ParentPaymentReport | null;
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
    /** 已繳清但收的比應繳多的部分加總（多繳，#3219），不分頁截斷；多退、作廢不算 */
    overpaid: number;
    /** 全量張數（#2446），不受分頁截斷 */
    counts: { pending: number; paid: number; voided: number };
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
    /** 本期已繳（#1314 PP1）：明細屬於本期（期繳掛本期，或月繳月份落在期內，#2735）的帳單淨收；沒有涵蓋今天的收費期間 → null */
    term?: { name: string; startDate: string; endDate: string; paid: number } | null;
  };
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
