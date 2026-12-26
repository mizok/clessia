import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { environment } from '@env/environment';

export interface LeaveRequest {
  id: string;
  orgId: string;
  studentId: string;
  studentName: string;
  startDate: string;
  endDate: string;
  startTime: string | null;
  endTime: string | null;
  reason: string | null;
  submittedBy: string;
  submittedByRole: 'parent' | 'admin';
  submittedByName: string | null;
  createdAt: string;
  /** 勾選的堂次（#1114）；空陣列＝沒綁堂（日期區間／整天的假） */
  sessionIds?: string[];
}

/** 列表的列（#1314 LV2）：多帶年級與蓋到的堂；只填日期區間的假也由 API 照點名面板同一支判斷算出 */
export interface LeaveListItem extends LeaveRequest {
  studentGrade: string | null;
  coveredSessions: {
    id: string;
    date: string;
    startTime: string;
    endTime: string;
    className: string;
  }[];
}

export interface LeaveListResponse {
  data: LeaveListItem[];
  meta: { total: number; page: number; pageSize: number; totalPages: number };
}

export interface LeaveQueryParams {
  campusId?: string;
  studentId?: string;
  /** 課程／開課班（#1100 #31）：學生在那個班（那門課的任一班）有報名的假 */
  classId?: string;
  courseId?: string;
  dateFrom?: string;
  dateTo?: string;
  coverDate?: string;
  /** 還沒結束的假（`end_date >= endFrom`）。管理端「待處理」＝台北今天（#1314 LV1） */
  endFrom?: string;
  /** 預設最近建立的在前；`start_asc`／`start_desc` 依開始日 */
  order?: 'created_desc' | 'start_asc' | 'start_desc';
  page?: number;
  pageSize?: number;
}

// PATCH：每個欄位都是 optional，沒帶的維持原值。
// **沒有 `studentId`** —— 換學生等於撤掉再開一張，走刪除＋新增那條路。
export interface UpdateLeaveInput {
  startDate?: string;
  endDate?: string;
  startTime?: string | null;
  endTime?: string | null;
  reason?: string | null;
  /** 給了就整組替換綁定的堂次（#1114）；綁定型的假改日期只能走這裡 */
  sessionIds?: string[];
}

export interface CreateLeaveInput {
  studentId: string;
  startDate: string;
  endDate: string;
  startTime?: string | null;
  endTime?: string | null;
  reason?: string | null;
  /** 只請這幾堂（#1114）；給了就由後端從堂次算日期 */
  sessionIds?: string[];
}

/** 送出前的堂數（#3363）：這段請假會請掉幾堂 */
export interface LeavePreview {
  data: { sessionCount: number };
}

@Injectable({ providedIn: 'root' })
export class LeaveService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/api/leaves`;

  list(params: LeaveQueryParams): Observable<LeaveListResponse> {
    let httpParams = new HttpParams();
    if (params.campusId) httpParams = httpParams.set('campusId', params.campusId);
    if (params.studentId) httpParams = httpParams.set('studentId', params.studentId);
    if (params.classId) httpParams = httpParams.set('classId', params.classId);
    if (params.courseId) httpParams = httpParams.set('courseId', params.courseId);
    if (params.dateFrom) httpParams = httpParams.set('dateFrom', params.dateFrom);
    if (params.dateTo) httpParams = httpParams.set('dateTo', params.dateTo);
    if (params.coverDate) httpParams = httpParams.set('coverDate', params.coverDate);
    if (params.endFrom) httpParams = httpParams.set('endFrom', params.endFrom);
    if (params.order) httpParams = httpParams.set('order', params.order);
    if (params.page) httpParams = httpParams.set('page', params.page);
    if (params.pageSize) httpParams = httpParams.set('pageSize', params.pageSize);
    return this.http.get<LeaveListResponse>(this.baseUrl, { params: httpParams });
  }

  preview(input: CreateLeaveInput): Observable<LeavePreview> {
    let params = new HttpParams()
      .set('studentId', input.studentId)
      .set('startDate', input.startDate)
      .set('endDate', input.endDate);
    if (input.startTime) params = params.set('startTime', input.startTime);
    if (input.endTime) params = params.set('endTime', input.endTime);
    return this.http.get<LeavePreview>(`${this.baseUrl}/preview`, { params });
  }

  create(input: CreateLeaveInput): Observable<LeaveRequest> {
    return this.http.post<LeaveRequest>(this.baseUrl, input);
  }

  update(id: string, input: UpdateLeaveInput): Observable<LeaveRequest & BrokenStreaksResult> {
    return this.http.patch<LeaveRequest & BrokenStreaksResult>(`${this.baseUrl}/${id}`, input);
  }

  /**
   * 取消前的影響（#1100 #33）：幾堂恢復成請假前的出缺席、幾堂因為有到班卡記成出席、幾堂回到「還沒點名」。
   * 範圍與 DELETE 共用同一個判斷（後端 `cancelPlan`）
   */
  impact(
    id: string,
    mode: 'truncate' | 'full',
  ): Observable<{ data: { clearCount: number; restoreCount: number; presentCount: number } }> {
    return this.http.get<{
      data: { clearCount: number; restoreCount: number; presentCount: number };
    }>(`${this.baseUrl}/${id}/impact`, { params: new HttpParams().set('mode', mode) });
  }

  delete(id: string, mode: 'truncate' | 'full' = 'truncate'): Observable<BrokenStreaksResult> {
    return this.http.delete<BrokenStreaksResult>(`${this.baseUrl}/${id}`, {
      params: new HttpParams().set('mode', mode),
    });
  }
}

/**
 * 刪假或改短之後被拆掉的「已處理」連續請假段（R11，擁有者 12-24）。API 只回給自己有財務權限的人；
 * 沒有的人拿到空陣列（有財務權限的管理員會收到通知）。
 */
export interface BrokenStreaksResult {
  readonly brokenStreaks?: ReadonlyArray<{ readonly firstDay: string; readonly lastDay: string }>;
}

/** 被拆掉的段 → 當場提示的 toast；沒有就 null。文案不寫「財務」角色（系統沒有這個角色） */
export function brokenStreaksNotice(
  res: BrokenStreaksResult | null | undefined,
): { severity: 'warn'; summary: string; detail: string; life: number } | null {
  const list = res?.brokenStreaks ?? [];
  if (list.length === 0) return null;
  const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  const ranges = list.map((s) => `${md(s.firstDay)}–${md(s.lastDay)}`).join('、');
  return {
    severity: 'warn',
    summary: '連續請假不成立了',
    detail: `${ranges}標過已處理，先前調過的費用可能要改回。到學生的帳單看明細。`,
    life: 10_000,
  };
}
