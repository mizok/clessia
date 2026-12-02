import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '@env/environment';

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
  /** 課程封面網址（#2695）。null = 沒圖 */
  coverUrl: string | null;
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
  isActive?: boolean;
  gradeLevels?: string[];
  deactivateMode?: 'keep_sessions' | 'cancel_future_sessions';
}

export interface UpdateCourseResult {
  data: Course;
  cancelledFutureSessions?: number;
}

@Injectable({
  providedIn: 'root',
})
export class CoursesService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = environment.apiUrl;
  private readonly endpoint = `${this.baseUrl}/api/courses`;

  /** 封面的上傳／移除端點（#2695，給 image-upload-field） */
  coverEndpoint(id: string): string {
    return `${this.endpoint}/${id}/cover`;
  }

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

  update(id: string, input: UpdateCourseInput): Observable<UpdateCourseResult> {
    return this.http.put<UpdateCourseResult>(`${this.endpoint}/${id}`, input);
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
