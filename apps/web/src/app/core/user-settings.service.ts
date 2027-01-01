import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Observable, catchError, of, shareReplay, tap } from 'rxjs';
import { environment } from '@env/environment';

/** `GET/PUT /api/me/settings`（`user_settings`）。整份覆寫，沒設的鍵就是預設 */
export interface UserSettings {
  /** 慣用手：手機底部列靠哪一邊（先只存值） */
  hand?: 'left' | 'right';
  /** 管理員：開 app 先停在哪間分校 */
  defaultCampusId?: string | null;
  /** 家長：進家長端先看哪個孩子 */
  defaultChildId?: string | null;
}

/**
 * 自己的個人設定。讀一次快取起來（預設分校、預設孩子、設定頁都要），讀不到就當全部預設 ——
 * 設定是便利，不該擋任何一頁。換帳號（登出）要 `reset()`。
 */
@Injectable({ providedIn: 'root' })
export class UserSettingsService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/api/me/settings`;
  private cached$: Observable<UserSettings> | null = null;

  /** 最後一次讀到／存好的；還沒讀到、讀失敗是 null（跟「讀到了、什麼都沒設」的 `{}` 分得開） */
  readonly settings = signal<UserSettings | null>(null);

  get(): Observable<UserSettings> {
    this.cached$ ??= this.http.get<UserSettings>(this.url).pipe(
      tap((s) => this.settings.set(s)),
      catchError(() => of({} as UserSettings)),
      shareReplay(1),
    );
    return this.cached$;
  }

  save(next: UserSettings): Observable<UserSettings> {
    return this.http.put<UserSettings>(this.url, next).pipe(
      tap((s) => {
        this.settings.set(s);
        this.cached$ = of(s);
      }),
    );
  }

  reset(): void {
    this.cached$ = null;
    this.settings.set(null);
  }
}
