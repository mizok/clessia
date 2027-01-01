import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Observable, tap } from 'rxjs';
import { environment } from '@env/environment';
import type { AttendanceMode } from './org-settings.service';

/** 分校的點名方式（#3493）。日期是台北的 `YYYY-MM-DD` */
export interface CampusAttendanceMode {
  mode: AttendanceMode;
  /** 已預約、還沒到的切換 */
  scheduled: { mode: AttendanceMode; from: string } | null;
  /** 這個月已有出勤紀錄：不能現在改 */
  locked: boolean;
  /** 下個月 1 號，預約時原樣送回去 */
  nextMonth: string;
  /** 在籍、沒有有效到班卡的學生 */
  withoutCard: number;
  /** 今天還沒下課的堂數 */
  remainingToday: number;
}

export interface Campus {
  id: string;
  orgId: string;
  name: string;
  address: string | null;
  phone: string | null;
  /** 立案名稱（#3506），印在收據抬頭。null = 沒填，印機構名稱 */
  legalName: string | null;
  /** 立案證號（#3506） */
  licenseNo: string | null;
  /** 營業時間（櫃台時間），單行自由文字（#2677）。null = 沒填 */
  businessHours: string | null;
  isActive: boolean;
  /** 帳戶資訊覆寫（#1073）。null = 沿用機構預設 */
  paymentInfo: string | null;
  /** 點名方式。只有分校一層（12-05），一定有值 */
  attendanceMode: 'per_session' | 'daily_checkin';
  /** 門口照網址（#2695）。null = 沒圖 */
  photoUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 分校的教室（#1314 SE3） */
export interface Classroom {
  id: string;
  campusId: string;
  name: string;
  /** 只顯示，不擋班級人數上限；null = 沒填 */
  capacity: number | null;
  equipment: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ClassroomInput {
  name: string;
  capacity?: number | null;
  equipment?: string | null;
}

export interface CampusListResponse {
  /** 列表才帶 `classroomCount`（列上的「N 間教室」） */
  data: Array<Campus & { classroomCount: number }>;
  summary: {
    total: number;
    activeCount: number;
    inactiveCount: number;
  };
  meta: {
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  };
}

export interface CampusQueryParams {
  page?: number;
  pageSize?: number;
  search?: string;
  isActive?: boolean;
}

export interface CreateCampusInput {
  name: string;
  address?: string | null;
  phone?: string | null;
  legalName?: string | null;
  licenseNo?: string | null;
  businessHours?: string | null;
  isActive?: boolean;
  /** 要 `manage_org_settings`，沒有的人不要送這個 key。之後要換走 `changeAttendanceMode` */
  attendanceMode?: 'per_session' | 'daily_checkin';
  /** 要 `manage_finance`，沒有的人不要送這個 key */
  paymentInfo?: string | null;
}

export interface UpdateCampusInput {
  name?: string;
  address?: string | null;
  phone?: string | null;
  legalName?: string | null;
  licenseNo?: string | null;
  businessHours?: string | null;
  isActive?: boolean;
  /** null／空白 = 改回沿用機構預設。要 `manage_finance`，沒有的人不要送這個 key */
  paymentInfo?: string | null;
}

@Injectable({
  providedIn: 'root',
})
export class CampusesService {
  private readonly http = inject(HttpClient);
  /**
   * 寫入成功（新增、修改、刪除）就 +1：設定殼的標題與分頁筆數靠它重抓，不等切分頁（#2962 第 18 列）
   */
  private readonly _changed = signal(0);
  readonly changed = this._changed.asReadonly();
  private readonly bump = <T>() => tap<T>(() => this._changed.update((n) => n + 1));

  private readonly baseUrl = environment.apiUrl;
  private readonly endpoint = `${this.baseUrl}/api/campuses`;

  /** 門口照的上傳／移除端點（#2695，給 image-upload-field） */
  photoEndpoint(id: string): string {
    return `${this.endpoint}/${id}/photo`;
  }

  list(params?: CampusQueryParams): Observable<CampusListResponse> {
    return this.http.get<CampusListResponse>(this.endpoint, {
      params: this.toListParams(params),
    });
  }

  attendanceMode(id: string): Observable<{ data: CampusAttendanceMode }> {
    return this.http.get<{ data: CampusAttendanceMode }>(`${this.endpoint}/${id}/attendance-mode`);
  }

  /** `from`：`now`，或畫面上寫的下個月 1 號（`nextMonth`）。`checkToday`＝請行政看今天的名單 */
  changeAttendanceMode(
    id: string,
    input: { mode: AttendanceMode; from: string },
  ): Observable<{ checkToday: boolean }> {
    return this.http
      .post<{ checkToday: boolean }>(`${this.endpoint}/${id}/attendance-mode`, input)
      .pipe(this.bump());
  }

  /** `mode`：畫面上寫「之後改成」的那一種 */
  cancelAttendanceModeChange(id: string, mode: AttendanceMode): Observable<unknown> {
    return this.http
      .delete(`${this.endpoint}/${id}/attendance-mode/scheduled`, { params: { mode } })
      .pipe(this.bump());
  }

  create(input: CreateCampusInput): Observable<{ data: Campus }> {
    return this.http.post<{ data: Campus }>(this.endpoint, input).pipe(this.bump());
  }

  update(id: string, input: UpdateCampusInput): Observable<{ data: Campus }> {
    return this.http.put<{ data: Campus }>(`${this.endpoint}/${id}`, input).pipe(this.bump());
  }

  delete(id: string): Observable<{ success: boolean }> {
    return this.http.delete<{ success: boolean }>(`${this.endpoint}/${id}`).pipe(this.bump());
  }

  listClassrooms(campusId: string): Observable<{ data: Classroom[] }> {
    return this.http.get<{ data: Classroom[] }>(`${this.endpoint}/${campusId}/classrooms`);
  }

  createClassroom(campusId: string, input: ClassroomInput): Observable<{ data: Classroom }> {
    return this.http.post<{ data: Classroom }>(`${this.endpoint}/${campusId}/classrooms`, input);
  }

  updateClassroom(
    campusId: string,
    roomId: string,
    input: ClassroomInput,
  ): Observable<{ data: Classroom }> {
    return this.http.put<{ data: Classroom }>(
      `${this.endpoint}/${campusId}/classrooms/${roomId}`,
      input,
    );
  }

  /** `affectedSchedules`：指定這間教室、改回「不指定」的時段數 */
  deleteClassroom(
    campusId: string,
    roomId: string,
  ): Observable<{ success: boolean; affectedSchedules: number }> {
    return this.http.delete<{ success: boolean; affectedSchedules: number }>(
      `${this.endpoint}/${campusId}/classrooms/${roomId}`,
    );
  }

  private toListParams(params?: CampusQueryParams): Record<string, string | number | boolean> {
    if (!params) {
      return {};
    }

    const query: Record<string, string | number | boolean> = {};

    if (params.page !== undefined) {
      query['page'] = params.page;
    }

    if (params.pageSize !== undefined) {
      query['pageSize'] = params.pageSize;
    }

    if (params.search !== undefined) {
      query['search'] = params.search;
    }

    if (params.isActive !== undefined) {
      query['isActive'] = params.isActive;
    }

    return query;
  }
}
