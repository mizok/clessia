import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';

import { environment } from '@env/environment';
import type { CampusCounts } from './campus-context.service';
import type { BillingMode } from './fee-templates.service';
import type { SessionMealChoice, SessionMealPlan } from './sessions.service';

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
  /** 報名：申請的班；試聽：家長申請時選的班（擁有者 12-08，安排時可改）；續課 null */
  classId: string | null;
  /** 報名：那個班的結束日，生效起不能晚於它（#3392）；沒設、試聽、續課 null */
  classEndDate: string | null;
  /** 家長在 app 選的計費模式（#1745）；沒選 null */
  billingMode: BillingMode | null;
  /** 班級預設價目表（只用於預選，#1727 B (b)） */
  defaultFeeTemplateId: string | null;
  /** 試聽才有：申請的課程（安排對話框用它列班）；報名、續課是 null */
  courseId: string | null;
  /** 試聽安排過才有（12-07 提案第二段）：試聽哪一班、哪幾堂（日期排序）、試聽單 */
  trial: TrialPlan | null;
  /** 續課異動才有（#1122）：轉班／停課（不續報）／變更繳費方式、想怎麼改、結案備註 */
  renewalKind: 'transfer' | 'stop' | 'billing_mode' | null;
  detail: string | null;
  resolutionNote: string | null;
}

export interface TrialSession {
  id: string;
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM */
  startTime: string;
  endTime: string;
  /** 安排之後那堂被取消了（列還在） */
  cancelled: boolean;
}

export interface TrialPlan {
  classId: string;
  className: string;
  invoiceId: string | null;
  sessions: TrialSession[];
}

/** `POST /trial/:id/schedule`：掛班、勾堂、開試聽單；已安排再送＝改安排（作廢舊單、開新單） */
export interface ScheduleTrialInput {
  classId: string;
  sessionIds: string[];
  /** 不給或 0 = 免費試聽；要收錢需要財務權限 */
  fee?: number;
  /** 預覽列出來的便當怎麼選（#3765）；沒有要問的不帶 */
  meals?: SessionMealChoice;
}

export interface ScheduleTrialResult {
  className: string;
  sessions: Omit<TrialSession, 'cancelled'>[];
  invoiceId: string;
  invoiceNo: string | null;
  amount: number;
  dueDate: string;
  /** 改安排：他已經報名原本那班（#3489） */
  enrolled: boolean;
  /** 預覽（`dryRun`）才有：要問行政的便當（#3765） */
  meals?: SessionMealPlan;
}

/** 試聽完成、取消、退回待處理的回應；預覽才有 `meals` */
export interface TrialStatusResult {
  data: ParentRequest;
  /** 拿掉的試聽，他已經報名那班（#3489） */
  enrolled: boolean;
  meals?: SessionMealPlan;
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

  /** 完成（手動標）、取消、退回待處理；取消與退回待處理會作廢試聽單（收過錢 409）。排定走 scheduleTrial */
  setTrialStatus(
    id: string,
    status: Exclude<TrialRequestStatus, 'scheduled'>,
    meals?: SessionMealChoice,
  ): Observable<TrialStatusResult> {
    return this.http.patch<TrialStatusResult>(`${this.endpoint}/trial/${id}`, { status, meals });
  }

  /** 取消、退回待處理前先看那天的便當，什麼都不寫（#3765） */
  previewTrialStatus(
    id: string,
    status: Exclude<TrialRequestStatus, 'scheduled'>,
  ): Observable<TrialStatusResult> {
    return this.http.patch<TrialStatusResult>(`${this.endpoint}/trial/${id}`, {
      status,
      dryRun: true,
    });
  }

  /** 安排試聽＝一個交易掛班、勾堂、開試聽單、申請轉已排定 */
  scheduleTrial(id: string, body: ScheduleTrialInput): Observable<{ data: ScheduleTrialResult }> {
    return this.http.post<{ data: ScheduleTrialResult }>(
      `${this.endpoint}/trial/${id}/schedule`,
      body,
    );
  }

  /** 安排、改安排前先看那幾天的便當，什麼都不寫（#3765） */
  previewScheduleTrial(
    id: string,
    body: Pick<ScheduleTrialInput, 'classId' | 'sessionIds'>,
  ): Observable<{ data: ScheduleTrialResult }> {
    return this.http.post<{ data: ScheduleTrialResult }>(`${this.endpoint}/trial/${id}/schedule`, {
      ...body,
      dryRun: true,
    });
  }
}
