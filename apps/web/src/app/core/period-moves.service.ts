import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';

import { environment } from '@env/environment';

export interface PeriodRef {
  label: string;
  billingPeriodId: string | null;
  periodMonth: string | null;
}

/** 班延期後，一筆要改到新開課那期的學費（#3529，`GET /api/period-moves`） */
export interface PeriodMove {
  itemId: string;
  invoiceId: string;
  invoiceNo: string | null;
  enrollmentId: string;
  studentName: string;
  classId: string;
  className: string;
  amount: number;
  /** 帳單收過錢沒 */
  paid: boolean;
  from: PeriodRef;
  /** 新那期；還沒建＝null */
  to: PeriodRef | null;
  opensOn: string;
  /** 新那期要包含這天（開課日與報名起算日取晚的） */
  startsOn: string;
  dueDate: string | null;
  /** 還沒繳清才有 */
  suggestedDueDate: string | null;
  /** 同一張帳單上的別班、餐費：改期限會一起動 */
  sharedWith: string[];
  /** 已經少收多少；大於 0 的預設不勾 */
  waivedAmount: number;
  /** 中途加入、只收部分的（只標示） */
  partial: { amount: number; fullAmount: number } | null;
  blocked:
    'NO_BILLING_PERIOD' | 'TARGET_BILLED' | 'BILLING_CHANGED' | 'LEAVES_BEFORE_OPENING' | null;
  /** 佔住新那期的那張 */
  otherInvoice: { id: string; invoiceNo: string | null; paid: boolean } | null;
}

export interface PeriodMoveInput {
  itemId: string;
  billingPeriodId: string | null;
  periodMonth: string | null;
  dueDate?: string | null;
}

@Injectable({ providedIn: 'root' })
export class PeriodMovesService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/period-moves`;

  list(classId: string): Observable<{ data: PeriodMove[] }> {
    return this.http.get<{ data: PeriodMove[] }>(this.endpoint, { params: { classId } });
  }

  confirm(items: readonly PeriodMoveInput[]): Observable<{ moved: number }> {
    return this.http.post<{ moved: number }>(this.endpoint, { items });
  }
}
