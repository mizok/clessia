import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { environment } from '@env/environment';

/**
 * 到班卡（#1100 #42）：一張卡一個可作廢的代碼（`CK1-`＋16 碼）。
 * 權限在後端分：重印 `basic_operations`；新開、補發、作廢 `manage_students`。
 */
export interface PrintedCheckinCard {
  studentId: string;
  studentName: string;
  code: string;
  /** 這次才開的（之前沒有有效卡）；false＝重印同一張 */
  issued: boolean;
}

export interface StudentCheckinCard {
  /** 只有後 4 碼 —— 代碼就是打卡憑證，完整碼只在印卡時出現 */
  active: { last4: string; issuedAt: string } | null;
  /** 印過新卡（舊版 QR＝學生 id 的卡已失效） */
  hasAnyCard: boolean;
  /** 不用到班卡的原因；要卡則 null */
  cardBlockedReason: CardBlockedReason | null;
}

/** 不用到班卡的原因碼（後端判，#3241）。加原因只要加在這裡與下面的文案表 */
export type CardBlockedReason = 'PER_SESSION_ONLY' | 'TRIAL_ONLY';

/** 原因碼 → 給行政看的話；學生列表、學生詳情、批次發卡都讀這張表 */
export const CARD_BLOCKED_TEXT: Record<CardBlockedReason, string> = {
  PER_SESSION_ONLY: '這間分校採隨堂點名，不用到班卡',
  TRIAL_ONLY: '試聽生不發卡，報名後再發',
};

/** 印卡時被略過的人 */
export interface SkippedCheckinCard {
  studentId: string;
  studentName: string;
  reason: 'STUDENT_INACTIVE' | CardBlockedReason;
}

/** 選單項：不能發卡就反灰，原因寫在項目旁 */
export function cardMenuState(
  label: string,
  reason: CardBlockedReason | null | undefined,
): { label: string; disabled: boolean } {
  return reason
    ? { label: `${label}（${CARD_BLOCKED_TEXT[reason]}）`, disabled: true }
    : { label, disabled: false };
}

@Injectable({ providedIn: 'root' })
export class CheckinCardsService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/api/checkin-cards`;

  /** 有有效卡就回那張（重印不換碼），沒有就開新卡。有人沒卡而沒有 manage_students → 403 */
  print(studentIds: readonly string[]): Observable<{
    data: PrintedCheckinCard[];
    /** 這批裡停用（#2706）或不用到班卡（#3241）、沒有印的人 */
    skipped: SkippedCheckinCard[];
  }> {
    return this.http.post<{
      data: PrintedCheckinCard[];
      skipped: SkippedCheckinCard[];
    }>(`${this.base}/print`, { studentIds });
  }

  get(studentId: string): Observable<StudentCheckinCard> {
    return this.http.get<StudentCheckinCard>(`${this.base}/students/${studentId}`);
  }

  /** 補發：舊卡立即作廢＋開新卡 */
  reissue(
    studentId: string,
    reason: string,
  ): Observable<{ studentId: string; studentName: string; code: string }> {
    return this.http.post<{ studentId: string; studentName: string; code: string }>(
      `${this.base}/${studentId}/reissue`,
      { reason },
    );
  }

  revoke(studentId: string, reason: string): Observable<void> {
    return this.http.post<void>(`${this.base}/${studentId}/revoke`, { reason });
  }
}

/** 卡面的分組顯示：`CK1-XXXX-XXXX-XXXX-XXXX`（DB 存不分組的） */
export function formatCardCode(code: string): string {
  return `CK1-${(code.slice(4).match(/.{1,4}/g) ?? []).join('-')}`;
}
