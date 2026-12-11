import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { tap, type Observable } from 'rxjs';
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

  /**
   * 最後一次讀到的「建置完成了沒」；還沒讀過（或讀失敗）是 null。
   * 選單（「開始使用」列不列）與兩支 guard 共用：完成過一次就不再問（完成不會倒退回未完成，
   * 資料刪光是極端情況，不值得每次多一支請求）。
   */
  readonly complete = signal<boolean | null>(null);

  get(): Observable<SetupProgress> {
    return this.http.get<SetupProgress>(this.url).pipe(tap((p) => this.complete.set(p.complete)));
  }

  setSkipped(key: 'schools' | 'staff', skipped: boolean): Observable<SetupProgress> {
    return this.http
      .put<SetupProgress>(`${this.url}/skipped`, { key, skipped })
      .pipe(tap((p) => this.complete.set(p.complete)));
  }
}
