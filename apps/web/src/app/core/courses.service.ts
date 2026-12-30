import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '@env/environment';
import type { BatchClassEnd } from './classes.service';

export interface Course {
  id: string;
  orgId: string;
  campusId: string;
  campusName?: string;
  name: string;
  subjectId: string;
  subjectName: string;
  description: string | null;
  isActive: boolean;
  gradeLevels: string[];
  createdAt: string;
  updatedAt: string;
  /** 列表才有（#1314 (c)）：進行中的班數（啟用且未結束，套分校範圍）。單筆不帶 */
  activeClassCount?: number;
  /** 列表才有：已結束的班數（`end_date` 早於台北今天，套分校範圍）。給「另有 N 個已結束的班」提示 */
  endedClassCount?: number;
}

export interface CourseListResponse {
  data: Course[];
  meta: {
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  };
  /** 依科目分章的章名張數（#1314 C1）：依科目排序、含 0 門的科目；跟列表吃同一組 isActive／search，不吃 subjectId */
  summary: {
    bySubject: { subjectId: string; subjectName: string; count: number }[];
  };
}

export interface CourseQueryParams {
  page?: number;
  pageSize?: number;
  search?: string;
  campusId?: string;
  subjectId?: string;
  isActive?: boolean;
}

export interface CreateCourseInput {
  campusId: string;
  name: string;
  subjectId: string;
  description?: string | null;
  gradeLevels: string[];
  isActive?: boolean;
}

export interface UpdateCourseInput {
  name?: string;
  subjectId?: string;
  description?: string | null;
  /** 只能啟用；停用走 `deactivate`（#3463） */
  isActive?: true;
  gradeLevels?: string[];
}

/** 停用課程時，底下開班中的班怎麼辦（#3463） */
export type CourseDeactivateChoice =
  /** 班也一起停用；`classIds`＝視窗看到的那幾班（預覽不用帶） */
  | { readonly mode: 'end_classes'; readonly classIds?: readonly string[] }
  /** 班繼續上到結束日：沒有結束日的班各填一天（預覽可以先不填） */
  | { readonly mode: 'keep_classes'; readonly endDates: readonly ClassEndDate[] };

export interface ClassEndDate {
  readonly classId: string;
  readonly endDate: string;
}

export interface CourseDeactivatePreview extends BatchClassEnd {
  /** 這門課所有開班中的班 */
  readonly openClasses: readonly {
    readonly classId: string;
    readonly className: string;
    readonly endDate: string | null;
    /** 沒有結束日的先帶入：最後一堂已經排的課；沒有就 null */
    readonly suggestedEndDate: string | null;
  }[];
}

/** 篩選下拉裡的課程名：停用的課也列（底下的班可能還在上），標出來（#3463） */
export const courseFilterLabel = (c: Pick<Course, 'name' | 'isActive'>): string =>
  c.isActive ? c.name : `${c.name}（停用）`;

@Injectable({
  providedIn: 'root',
})
export class CoursesService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = environment.apiUrl;
  private readonly endpoint = `${this.baseUrl}/api/courses`;

  list(params?: CourseQueryParams): Observable<CourseListResponse> {
    return this.http.get<CourseListResponse>(this.endpoint, {
      params: this.toListParams(params),
    });
  }

  get(id: string): Observable<{ data: Course }> {
    return this.http.get<{ data: Course }>(`${this.endpoint}/${id}`);
  }

  create(input: CreateCourseInput): Observable<{ data: Course }> {
    return this.http.post<{ data: Course }>(this.endpoint, input);
  }

  update(id: string, input: UpdateCourseInput): Observable<{ data: Course }> {
    return this.http.put<{ data: Course }>(`${this.endpoint}/${id}`, input);
  }

  /** 停用前的預覽：什麼都不寫、不通知 */
  deactivatePreview(
    id: string,
    choice: CourseDeactivateChoice,
  ): Observable<{ data: CourseDeactivatePreview }> {
    return this.http.post<{ data: CourseDeactivatePreview }>(
      `${this.endpoint}/${id}/deactivate-preview`,
      choice,
    );
  }

  /** 停用課程，連底下的班一次處理；一班失敗全部不動 */
  deactivate(
    id: string,
    choice: CourseDeactivateChoice,
    cancelMealIds: readonly string[] = [],
  ): Observable<{ data: CourseDeactivatePreview }> {
    return this.http.post<{ data: CourseDeactivatePreview }>(`${this.endpoint}/${id}/deactivate`, {
      ...choice,
      ...(cancelMealIds.length > 0 ? { cancelMealIds } : {}),
    });
  }

  delete(id: string): Observable<{ success: boolean }> {
    return this.http.delete<{ success: boolean }>(`${this.endpoint}/${id}`);
  }

  private toListParams(params?: CourseQueryParams): Record<string, string | number | boolean> {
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

    if (params.campusId !== undefined) {
      query['campusId'] = params.campusId;
    }

    if (params.subjectId !== undefined) {
      query['subjectId'] = params.subjectId;
    }

    if (params.isActive !== undefined) {
      query['isActive'] = params.isActive;
    }

    return query;
  }
}
