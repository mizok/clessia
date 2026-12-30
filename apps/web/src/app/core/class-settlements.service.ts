import { HttpClient, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { environment } from '@env/environment';
import { catchError, map, of, type Observable } from 'rxjs';

import type { UnpaidArrivals } from './invoices.service';

/** 班結束後要處理（#3404，R49）：名單、單人表單、決定、取消報名。只有財務管理進得來 */
export interface ClassSettleInvoice {
  readonly id: string;
  readonly invoiceNo: string | null;
  readonly months: readonly string[];
  readonly periodNames: readonly string[];
  readonly total: number;
  readonly netPaid: number;
  /** 最多能少收多少＝這班在這張剩下的學費（改決定時已加回上次的） */
  readonly feeLeft: number;
  /** 之前已經少收過多少 */
  readonly waived: number;
  /** 收了錢沒上到的日期 */
  readonly missed: readonly string[];
  /** 停權期間沒來的日期 */
  readonly suspended: readonly string[];
  /** 之後的課沒排過，數不出幾堂 */
  readonly uncounted: boolean;
  readonly packLeft: number;
  /** 要填少收或照收的；false＝只是還欠錢 */
  readonly asked: boolean;
}

export interface ClassSettleUnbilled {
  readonly periodMonth: string | null;
  readonly billingPeriodId: string | null;
  readonly periodName: string | null;
}

export interface ClassSettleRow {
  readonly enrollmentId: string;
  readonly studentId: string;
  readonly studentName: string;
  readonly classId: string;
  readonly className: string;
  readonly endDate: string;
  readonly needsDecision: boolean;
  readonly pending: boolean;
  readonly packLeft: number | null;
  readonly invoices: readonly ClassSettleInvoice[];
  readonly unbilled: readonly ClassSettleUnbilled[];
  readonly meals: ReadonlyArray<{
    readonly date: string;
    readonly amount: number;
    readonly invoiceId: string;
    readonly campusNames: readonly string[];
  }>;
  /** 有看不到那一校的帳單或班：只能看 */
  readonly otherCampus: boolean;
}

export interface ClassSettleFormInvoice extends ClassSettleInvoice {
  /** 上次填的；`waive` null＝照收 */
  readonly previous: { readonly waive: number | null; readonly note: string | null } | null;
}

export interface ClassSettleForm extends ClassSettleRow {
  readonly invoices: readonly ClassSettleFormInvoice[];
  /** null＝還沒處理過 */
  readonly settledAt: string | null;
}

export interface SettledRow {
  readonly enrollmentId: string;
  readonly studentName: string;
  readonly className: string;
  readonly endDate: string;
  /** 現在還少收多少；0＝都照收 */
  readonly waived: number;
}

export interface ClassSettleInput {
  readonly settledAt: string | null;
  readonly invoices: ReadonlyArray<{
    readonly id: string;
    readonly waive: number | null;
    readonly total: number;
    readonly netPaid: number;
  }>;
  readonly unbilled: ReadonlyArray<{
    readonly periodMonth: string | null;
    readonly billingPeriodId: string | null;
    readonly amount: number;
  }>;
  readonly note: string | null;
}

/** 指定班時不看分校：從通知、班級頁點進來，頂欄可能停在別校 */
export interface ClassSettleFilter {
  readonly classId?: string;
  readonly campusId?: string;
}

/** 要人處理的：要決定，或有餐要退。只差繳費的不算，欠費本來就會催 */
export const needsWork = (r: Pick<ClassSettleRow, 'needsDecision' | 'meals'>): boolean =>
  r.needsDecision || r.meals.length > 0;

@Injectable({ providedIn: 'root' })
export class ClassSettlementsService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/class-settlements`;

  list(filter: ClassSettleFilter = {}): Observable<readonly ClassSettleRow[]> {
    return this.http
      .get<{ data: ClassSettleRow[] }>(this.endpoint, { params: paramsOf(filter) })
      .pipe(map((r) => r.data));
  }

  settled(filter: ClassSettleFilter = {}): Observable<readonly SettledRow[]> {
    return this.http
      .get<{ data: SettledRow[] }>(`${this.endpoint}/settled`, { params: paramsOf(filter) })
      .pipe(map((r) => r.data));
  }

  form(enrollmentId: string): Observable<ClassSettleForm> {
    return this.http
      .get<{ data: ClassSettleForm }>(`${this.endpoint}/${enrollmentId}`)
      .pipe(map((r) => r.data));
  }

  /** 還沒決定少收或照收的帳單 → 哪一班（連到名單時帶上，不受頂欄分校影響）：待退清單、退費視窗用來提醒。只是提醒，讀不到就當沒有 */
  undecidedInvoices(): Observable<ReadonlyMap<string, string>> {
    return this.list().pipe(
      map(
        (rows) =>
          new Map(
            rows.flatMap((r) =>
              r.invoices.flatMap((i) => (i.asked ? [[i.id, r.classId] as const] : [])),
            ),
          ),
      ),
      catchError(() => of(new Map<string, string>())),
    );
  }

  /** `arrivalsToMark`：同一張帳單付清讓別班轉正式，繳費前有刷卡、要行政自己點「有來」的堂；null＝讀不到（#3490） */
  decide(
    enrollmentId: string,
    body: ClassSettleInput,
  ): Observable<{ readonly arrivalsToMark: UnpaidArrivals[] | null }> {
    return this.http.post<{ readonly arrivalsToMark: UnpaidArrivals[] | null }>(
      `${this.endpoint}/${enrollmentId}`,
      body,
    );
  }

  cancel(enrollmentId: string, body: { cancelTodayMeal?: boolean }): Observable<unknown> {
    return this.http.post(`${this.endpoint}/${enrollmentId}/cancel`, body);
  }
}

const paramsOf = ({ classId, campusId }: ClassSettleFilter): HttpParams => {
  const params = new HttpParams();
  if (classId) return params.set('classId', classId);
  return campusId ? params.set('campusId', campusId) : params;
};
