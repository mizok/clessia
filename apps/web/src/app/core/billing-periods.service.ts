import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { environment } from '@env/environment';

/**
 * 收費期間：機構自訂的具名日期區間（「2026 上學期 + 暑假」），期繳用。
 *
 * **「期」不是 enum** —— 受訪公司一年兩期，別的機構可能一年一期或照學期制
 * （billing-rules 規則 1）。**沒有分頁**，回的是裸的 `{ data }`。
 */
export interface BillingPeriod {
  id: string;
  orgId: string;
  /** 所屬期制；建了就不能換 */
  calendarId: string;
  name: string;
  /** YYYY-MM-DD */
  startDate: string;
  /** YYYY-MM-DD */
  endDate: string;
  createdAt: string;
  updatedAt: string;
}

/** `GET /billing-periods` 列表專用（#1341）：create／update 的回應不帶計數 */
export interface BillingPeriodListItem extends BillingPeriod {
  /** 這期會收到的在讀期繳報名數（方案期制＝這期期制、日期重疊）。**不代表刪不掉** —— 擋刪除的是已開的帳單明細 */
  overlappingEnrollmentCount: number;
}

/** 儀表板「待開單」（#1293）：14 天內開始、有期繳生卻還沒開單的期 */
export interface UpcomingUnbilledPeriod {
  periodId: string;
  name: string;
  /** YYYY-MM-DD */
  startDate: string;
  endDate: string;
  /** 1＝明天開始；0 或負數＝已開始 */
  daysUntil: number;
  /** upcoming：還沒開始；started：已進入繳費期間；ended：已結束還沒開（開帳入口搬家④） */
  stage: 'upcoming' | 'started' | 'ended';
  pendingEnrollmentCount: number;
}

/**
 * 待開單的期的狀態那半句（#3073，擁有者 12-17）：儀表板待處理列的副行（標題是期名）。
 * 還沒開始「{M}/{D} 起繳費，還沒開帳」、已開始「繳費期間已開始，還沒開帳」、已結束「已結束，還沒開帳」
 */
export function periodRunSub(p: Pick<UpcomingUnbilledPeriod, 'startDate' | 'stage'>) {
  if (p.stage === 'ended') return '已結束，還沒開帳';
  if (p.stage === 'started') return '繳費期間已開始，還沒開帳';
  const [, m, d] = p.startDate.split('-');
  return `${Number(m)}/${Number(d)} 起繳費，還沒開帳`;
}

/**
 * 帳務頁待辦那一行（#3073 收短）：已開始「{期名} 還沒開帳」、
 * 還沒開始「{期名} {M}/{D} 起繳費，還沒開帳」、已結束「{期名} 已結束，還沒開帳」
 */
export function periodRunLine(p: Pick<UpcomingUnbilledPeriod, 'name' | 'startDate' | 'stage'>) {
  return p.stage === 'started' ? `${p.name} 還沒開帳` : `${p.name} ${periodRunSub(p)}`;
}

/**
 * 開帳的說法（易用性第 2 線，擁有者 12-10）：「開 12 月的帳單」「開寒假班的帳單」——
 * 對話框標題、帳務頁工具列鈕同一句（儀表板待處理列 #3073 收成「去開帳單」）。數字前後留空白（全站「12 月」寫法）
 */
export const runTitle = (name: string) => `開${/^\d/.test(name) ? ' ' : ''}${name}的帳單`;
/** 這個月的說法（工具列鈕、空狀態、儀表板本月待辦）：`yyyy-MM` →「開 12 月的帳單」 */
export const monthRunTitle = (month: string) => runTitle(`${Number(month.slice(5, 7))} 月`);

/**
 * 「期制裡沒有涵蓋這天的期」提示旁的連結（易用性第 2 線②）：直連費用方案頁的收費期間分頁。
 * 開新分頁（target=_blank）—— 提示都在填到一半的對話框裡，換頁會把填好的丟掉。
 * 只給有 `manage_finance` 的人看（那頁的權限）
 */
export const PERIODS_TAB_URL = '/admin/fee-templates?tab=periods';

export interface CreateBillingPeriodInput {
  calendarId: string;
  name: string;
  startDate: string;
  endDate: string;
}

export interface UpdateBillingPeriodInput {
  name?: string;
  startDate?: string;
  endDate?: string;
}

@Injectable({ providedIn: 'root' })
export class BillingPeriodsService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/billing-periods`;

  list(): Observable<{ data: BillingPeriodListItem[] }> {
    return this.http.get<{ data: BillingPeriodListItem[] }>(this.endpoint);
  }

  /** `campusId`：只看這間分校（後端跟受限範圍取交集，#1314 DB-campus） */
  upcomingUnbilled(params?: { campusId?: string }): Observable<{ data: UpcomingUnbilledPeriod[] }> {
    const query: Record<string, string> = {};
    if (params?.campusId) query['campusId'] = params.campusId;
    return this.http.get<{ data: UpcomingUnbilledPeriod[] }>(`${this.endpoint}/upcoming-unbilled`, {
      params: query,
    });
  }

  create(input: CreateBillingPeriodInput): Observable<{ data: BillingPeriod }> {
    return this.http.post<{ data: BillingPeriod }>(this.endpoint, input);
  }

  update(id: string, input: UpdateBillingPeriodInput): Observable<{ data: BillingPeriod }> {
    return this.http.put<{ data: BillingPeriod }>(`${this.endpoint}/${id}`, input);
  }

  delete(id: string): Observable<{ success: boolean }> {
    return this.http.delete<{ success: boolean }>(`${this.endpoint}/${id}`);
  }
}
