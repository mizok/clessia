import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { environment } from '@env/environment';

/** 停課沒補課的一列：一堂一人（#3472，`GET /api/cancelled-unmade`） */
export interface UnmadeRow {
  sessionId: string;
  classId: string;
  className: string;
  /** 停掉那堂現在的日期（名單照它排） */
  sessionDate: string;
  date: string;
  startTime: string;
  enrollmentId: string;
  studentId: string;
  studentName: string;
  billingMode: 'monthly' | 'period';
  periodKey: string;
  periodLabel: string;
  /** 涵蓋這堂的學費帳單；還沒開帳＝null */
  invoiceId: string | null;
  source: 'cancel' | 'class_end';
}

/** 一張帳單上這位的錢（有財務權限才有） */
export interface UnmadeMoney {
  invoiceId: string;
  enrollmentId: string;
  /** 這張帳單上這位的學費 */
  tuition: number;
  /** 還能退的上限 */
  left: number;
  total: number;
  netPaid: number;
}

export interface UnmadeList {
  data: UnmadeRow[];
  /** 沒有財務權限＝沒有這個 key */
  money?: UnmadeMoney[];
  /** 停課退過、多繳還沒退給家長的 */
  owed?: Array<{ invoiceId: string; studentName: string; amount: number }>;
}

export interface RefundDecisionRow {
  enrollmentId: string;
  invoiceId: string;
  sessionIds: string[];
  amount: number;
  /** 畫面上看到的應收、已繳：送出時不同後端回 409 */
  expected: { total: number; netPaid: number };
}

export type DecisionBody =
  | { choice: 'refund'; reason: string; rows: RefundDecisionRow[] }
  | { choice: 'keep'; reason: string; rows: Array<{ enrollmentId: string; sessionIds: string[] }> };

@Injectable({ providedIn: 'root' })
export class CancelledUnmadeService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/cancelled-unmade`;

  list(): Observable<UnmadeList> {
    return this.http.get<UnmadeList>(this.endpoint);
  }

  /** 整批全存或全不存；回這幾堂還剩幾位沒決定 */
  decide(body: DecisionBody): Observable<{ left: number }> {
    return this.http.post<{ left: number }>(`${this.endpoint}/decisions`, body);
  }
}
