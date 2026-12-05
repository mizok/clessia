import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';

import { environment } from '@env/environment';
import type { CampusCounts } from './campus-context.service';
import type { BillingMode } from './fee-templates.service';

/** 頁面分組 → 伺服器把報名、試聽兩套狀態對到同一組（#1707） */
export type ParentRequestGroup = 'pending' | 'active' | 'done' | 'rejected' | 'cancelled';
export type TrialRequestStatus = 'pending' | 'scheduled' | 'completed' | 'cancelled';

/** 家長登入後在 app 送的報名／試聽申請（`/api/parent-requests`） */
export interface ParentRequest {
  id: string;
  kind: 'enrollment' | 'trial' | 'renewal';
  /** 報名：pending／waitlist／awaiting_payment／completed／rejected／cancelled／expired；試聽見 TrialRequestStatus */
  status: string;
  createdAt: string;
  student: { id: string; name: string };
  parent: { name: string | null; phone: string | null };
  target: { name: string; campusName: string | null };
  preferredStartDate: string | null;
  preferredTimes: string | null;
  note: string | null;
  rejectReason: string | null;
  /** 報名才有：申請的班（試聽是 null） */
  classId: string | null;
  /** 家長在 app 選的計費模式（#1745）；沒選 null */
  billingMode: BillingMode | null;
  /** 班級預設價目表（只用於預選，#1727 B (b)） */
  defaultFeeTemplateId: string | null;
  /** 試聽才有（#1747）：排定日期 YYYY-MM-DD、時間 HH:MM；還沒排或報名都是 null */
  scheduledDate: string | null;
  scheduledStartTime: string | null;
  scheduledEndTime: string | null;
  /** 續課異動才有（#1122）：轉班／停課（不續報）／變更繳費方式、想怎麼改、結案備註 */
  renewalKind: 'transfer' | 'stop' | 'billing_mode' | null;
  detail: string | null;
  resolutionNote: string | null;
}

/** 試聽轉「已排定」：日期必填、時間選填（後端也擋）；已排定再送一次＝改期 */
export interface TrialSchedule {
  scheduledDate: string;
  scheduledStartTime?: string;
  scheduledEndTime?: string;
}

/** `POST /enrollment/:id/approve`（#1726）：沒給的欄位由伺服器決定（試算金額、機構預設期限） */
export interface ApproveEnrollmentRequestInput {
  billingMode: BillingMode;
  feeTemplateId: string;
  agreedAmount?: number;
  /** 填了 agreedAmount 必填 */
  adjustmentNote?: string;
  /** YYYY-MM-DD */
  effectiveFrom: string;
  /** 行政改過的首期金額；跟試算不同要附 amountNote */
  amount?: number;
  amountNote?: string;
  /** YYYY-MM-DD；不給 = 開帳日 + 機構設定天數 */
  dueDate?: string;
  /** 堂數制必填 */
  sessionCount?: number;
  skipConflictCheck?: boolean;
}

export interface ApproveEnrollmentRequestResult {
  enrollmentId: string;
  invoiceId: string;
  invoiceNo: string | null;
  amount: number;
  dueDate: string;
}

@Injectable({ providedIn: 'root' })
export class ParentRequestsService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/parent-requests`;

  list(params: {
    group: ParentRequestGroup;
    kind?: 'enrollment' | 'trial' | 'renewal' | null;
    /** 分校 chip（多選，目標班／課程所在分校）：只能縮小範圍，後端取交集 */
    campusIds?: readonly string[];
    includeUnassigned?: boolean;
  }): Observable<{ data: ParentRequest[]; campusCounts: CampusCounts }> {
    const query: Record<string, string> = { group: params.group };
    if (params.kind) query['kind'] = params.kind;
    if (params.campusIds?.length) query['campusIds'] = params.campusIds.join(',');
    if (params.includeUnassigned) query['includeUnassigned'] = 'true';
    return this.http.get<{ data: ParentRequest[]; campusCounts: CampusCounts }>(this.endpoint, {
      params: query,
    });
  }

  /** 續課異動標為已處理（＝解除這個學生的暫停開單，#1122）；備註選填 */
  resolveRenewal(id: string, resolutionNote?: string): Observable<{ data: ParentRequest }> {
    return this.http.patch<{ data: ParentRequest }>(`${this.endpoint}/renewal/${id}`, {
      status: 'resolved',
      ...(resolutionNote ? { resolutionNote } : {}),
    });
  }

  /** 拒絕（原因家長看得到） */
  reject(id: string, rejectReason: string): Observable<{ data: ParentRequest }> {
    return this.http.patch<{ data: ParentRequest }>(`${this.endpoint}/enrollment/${id}`, {
      status: 'rejected',
      rejectReason,
    });
  }

  /** 核准＝一個交易建待繳費報名、開帳單、申請轉待付款（#1726）；要 manage_finance */
  approve(
    id: string,
    body: ApproveEnrollmentRequestInput,
  ): Observable<{ data: ApproveEnrollmentRequestResult }> {
    return this.http.post<{ data: ApproveEnrollmentRequestResult }>(
      `${this.endpoint}/enrollment/${id}/approve`,
      body,
    );
  }

  setTrialStatus(
    id: string,
    status: TrialRequestStatus,
    schedule?: TrialSchedule,
  ): Observable<{ data: ParentRequest }> {
    return this.http.patch<{ data: ParentRequest }>(`${this.endpoint}/trial/${id}`, {
      status,
      ...schedule,
    });
  }
}
