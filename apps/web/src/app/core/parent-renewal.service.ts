import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '@env/environment';

/** `GET /api/me/renewal-preview`（#1121）：下一期會續的期繳課、預估金額或已開帳單 */
export interface ParentRenewalItem {
  enrollmentId: string;
  courseName: string | null;
  currentClassName: string;
  nextClassName: string;
  /** 下期換到原班設定的下一班 */
  upgraded: boolean;
  /** 1=週一 … 7=週日 */
  schedules: Array<{ weekday: number; startTime: string; endTime: string }>;
  teacherNames: string[];
  /** 算不出來 → null（前端寫「待確認」） */
  estimatedAmount: number | null;
  estimateSource: 'enrollment' | 'next_class_default' | null;
  /** 這列是哪一期（同一個孩子的班可能用不同期制） */
  period: { name: string; startDate: string; endDate: string };
  /** 那一期的學費已經開單：不給預估，看帳單 */
  billed: boolean;
  /** 報名還沒繳費；不能申請異動 */
  pendingPayment: boolean;
}

export type RenewalRequestKind = 'transfer' | 'stop' | 'billing_mode';

/** 續課異動申請（#1122）；`pending`＝這個孩子暫停自動開單 */
export interface ParentRenewalRequest {
  id: string;
  enrollmentId: string;
  /** 申請那門課現在的班名 */
  className: string;
  kind: RenewalRequestKind;
  detail: string;
  note: string | null;
  status: 'pending' | 'resolved' | 'withdrawn';
  createdAt: string;
}

export interface CreateRenewalRequestInput {
  childId: string;
  enrollmentId: string;
  kind: RenewalRequestKind;
  /** 想怎麼改（1～500） */
  detail: string;
  note?: string | null;
}

export interface ParentRenewalPreview {
  items: ParentRenewalItem[];
  /** 有在讀的月繳報名（月繳不列在預覽裡） */
  hasMonthlyEnrollments: boolean;
  /** 處理中的續課異動（#1122） */
  pendingRequest: ParentRenewalRequest | null;
}

@Injectable({ providedIn: 'root' })
export class ParentRenewalService {
  private readonly http = inject(HttpClient);

  preview(childId: string): Observable<{ data: ParentRenewalPreview }> {
    return this.http.get<{ data: ParentRenewalPreview }>(
      `${environment.apiUrl}/api/me/renewal-preview`,
      { params: { childId } },
    );
  }

  createRequest(input: CreateRenewalRequestInput): Observable<ParentRenewalRequest> {
    return this.http.post<ParentRenewalRequest>(
      `${environment.apiUrl}/api/me/renewal-requests`,
      input,
    );
  }

  withdrawRequest(id: string): Observable<{ success: boolean }> {
    return this.http.post<{ success: boolean }>(
      `${environment.apiUrl}/api/me/renewal-requests/${id}/withdraw`,
      {},
    );
  }
}
