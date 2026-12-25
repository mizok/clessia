import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';

import { environment } from '@env/environment';
import type { CampusCounts } from './campus-context.service';
import type { GradeLevel } from './students.service';

/** 公開表單送進來的申請的聯絡狀態（#1245）。不是報名狀態機 —— 任意切換 */
export type PublicApplicationStatus = 'new' | 'contacted' | 'converted' | 'rejected' | 'spam';

export interface PublicApplication {
  id: string;
  kind: 'enrollment' | 'trial';
  status: PublicApplicationStatus;
  createdAt: string;
  parent: {
    name: string;
    email: string | null;
    phone: string | null;
    relation: 'father' | 'mother' | 'other';
  };
  student: { name: string; grade: GradeLevel; school: string };
  preferredStartDate: string | null;
  preferredTimes: string | null;
  note: string | null;
  staffNote: string | null;
  targets: Array<{
    type: 'class' | 'course';
    /** 班或課程被刪了 → null，`deleted: true` */
    name: string | null;
    campusName: string | null;
    isWaitlist: boolean;
    deleted: boolean;
    /** 轉入預填（#2899）：班目標帶班，課程＝班的課程或目標課程；被刪了是 null */
    classId: string | null;
    courseId: string | null;
  }>;
}

@Injectable({ providedIn: 'root' })
export class PublicApplicationsService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/public-applications`;

  list(params: {
    statuses: readonly PublicApplicationStatus[];
    kind?: 'enrollment' | 'trial' | null;
    /** 分校 chip（多選，目標班／課程所在分校）：只能縮小範圍，後端取交集 */
    campusIds?: readonly string[];
    /** 「未指派」chip：目標班／課程全被刪的申請（只對不受分校限制的人生效） */
    includeUnassigned?: boolean;
  }): Observable<{ data: PublicApplication[]; campusCounts: CampusCounts }> {
    const query: Record<string, string> = { status: params.statuses.join(',') };
    if (params.kind) query['kind'] = params.kind;
    if (params.campusIds?.length) query['campusIds'] = params.campusIds.join(',');
    if (params.includeUnassigned) query['includeUnassigned'] = 'true';
    return this.http.get<{ data: PublicApplication[]; campusCounts: CampusCounts }>(this.endpoint, {
      params: query,
    });
  }

  update(
    id: string,
    patch: { status?: PublicApplicationStatus; staffNote?: string | null; studentId?: string },
  ): Observable<{ data: PublicApplication }> {
    return this.http.patch<{ data: PublicApplication }>(`${this.endpoint}/${id}`, patch);
  }
}
