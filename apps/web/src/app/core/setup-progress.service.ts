import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { environment } from '@env/environment';

export type SetupStepKey =
  | 'campuses'
  | 'courses'
  | 'classes'
  | 'feeTemplates'
  | 'schools'
  | 'staff'
  | 'students'
  | 'enrollments';

export interface SetupStepState {
  readonly key: SetupStepKey;
  readonly done: boolean;
  readonly skipped: boolean;
}

export interface SetupProgress {
  readonly steps: readonly SetupStepState[];
  readonly complete: boolean;
}

/** 建置進度（`GET /api/setup-progress`）：數的是全機構，不受分校範圍影響 */
@Injectable({ providedIn: 'root' })
export class SetupProgressService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/api/setup-progress`;

  get(): Observable<SetupProgress> {
    return this.http.get<SetupProgress>(this.url);
  }

  setSkipped(key: 'schools' | 'staff', skipped: boolean): Observable<SetupProgress> {
    return this.http.put<SetupProgress>(`${this.url}/skipped`, { key, skipped });
  }
}
