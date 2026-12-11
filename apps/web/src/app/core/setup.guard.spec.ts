import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  provideRouter,
  Router,
  UrlTree,
  type ActivatedRouteSnapshot,
  type CanActivateFn,
  type RouterStateSnapshot,
} from '@angular/router';
import { firstValueFrom, isObservable, of, tap, throwError, type Observable } from 'rxjs';
import { vi } from 'vitest';
import { AuthService } from './auth.service';
import { SetupProgressService } from './setup-progress.service';
import { gettingStartedGuard, setupGuard } from './setup.guard';

/** 替身照真的服務：get 成功時把 complete 寫進 signal（兩支 guard 的「完成過就不再問」靠它） */
async function run(
  guard: CanActivateFn,
  opts: { perms?: string[]; complete?: boolean; fail?: boolean; known?: boolean | null },
) {
  const complete = signal<boolean | null>(opts.known ?? null);
  const get = vi.fn(() =>
    opts.fail
      ? throwError(() => new Error('x'))
      : of({ steps: [], complete: !!opts.complete }).pipe(tap((p) => complete.set(p.complete))),
  );
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: SetupProgressService, useValue: { get, complete } },
      {
        provide: AuthService,
        useValue: { hasPermission: (p: string) => (opts.perms ?? []).includes(p) },
      },
    ],
  });
  const out = TestBed.runInInjectionContext(() =>
    guard({} as ActivatedRouteSnapshot, {} as RouterStateSnapshot),
  );
  const result = isObservable(out) ? await firstValueFrom(out as Observable<unknown>) : out;
  const url = result instanceof UrlTree ? TestBed.inject(Router).serializeUrl(result) : result;
  return { url, get, complete };
}

describe('setupGuard：建置未完成時首頁導去「開始使用」', () => {
  it('有 manage_org_settings、未完成 → 導到 /admin/getting-started', async () => {
    expect((await run(setupGuard, { perms: ['manage_org_settings'] })).url).toBe(
      '/admin/getting-started',
    );
  });

  it('已完成 → 放行，並記下完成（之後不再問）', async () => {
    const r = await run(setupGuard, { perms: ['manage_org_settings'], complete: true });
    expect(r.url).toBe(true);
    expect(r.complete()).toBe(true);
  });

  it('早就知道完成 → 放行，不查進度', async () => {
    const r = await run(setupGuard, { perms: ['manage_org_settings'], known: true });
    expect(r.url).toBe(true);
    expect(r.get).not.toHaveBeenCalled();
  });

  it('沒有 manage_org_settings（受限主任）→ 放行，不查進度', async () => {
    const r = await run(setupGuard, { perms: ['manage_students'] });
    expect(r.url).toBe(true);
    expect(r.get).not.toHaveBeenCalled();
  });

  it('讀失敗 → 放行，不擋首頁', async () => {
    expect((await run(setupGuard, { perms: ['manage_org_settings'], fail: true })).url).toBe(true);
  });
});

describe('gettingStartedGuard：「開始使用」只在建置未完成時存在（擁有者 12-11）', () => {
  it('未完成 → 進得去（不分權限）', async () => {
    expect((await run(gettingStartedGuard, {})).url).toBe(true);
  });

  it('已完成 → 導回儀表板', async () => {
    expect((await run(gettingStartedGuard, { complete: true })).url).toBe('/admin/dashboard');
  });

  it('早就知道完成 → 直接導回儀表板，不查進度', async () => {
    const r = await run(gettingStartedGuard, { known: true });
    expect(r.url).toBe('/admin/dashboard');
    expect(r.get).not.toHaveBeenCalled();
  });

  it('讀失敗 → 進得去（頁面自己顯示讀取失敗、可重試）', async () => {
    expect((await run(gettingStartedGuard, { fail: true })).url).toBe(true);
  });
});
