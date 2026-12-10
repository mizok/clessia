import { TestBed } from '@angular/core/testing';
import {
  provideRouter,
  Router,
  UrlTree,
  type ActivatedRouteSnapshot,
  type RouterStateSnapshot,
} from '@angular/router';
import { firstValueFrom, isObservable, of, throwError, type Observable } from 'rxjs';
import { vi } from 'vitest';
import { AuthService } from './auth.service';
import { SetupProgressService } from './setup-progress.service';
import { resetSetupGuardMemo, setupGuard } from './setup.guard';

async function run(opts: { perms: string[]; complete?: boolean; fail?: boolean }) {
  const get = vi.fn(() =>
    opts.fail ? throwError(() => new Error('x')) : of({ steps: [], complete: !!opts.complete }),
  );
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: SetupProgressService, useValue: { get } },
      { provide: AuthService, useValue: { hasPermission: (p: string) => opts.perms.includes(p) } },
    ],
  });
  const out = TestBed.runInInjectionContext(() =>
    setupGuard({} as ActivatedRouteSnapshot, {} as RouterStateSnapshot),
  );
  const result = isObservable(out) ? await firstValueFrom(out as Observable<unknown>) : out;
  return { result, get };
}

describe('setupGuard：建置未完成時首頁導去建置進度', () => {
  beforeEach(() => resetSetupGuardMemo());

  it('有 manage_org_settings、未完成 → 導到 /admin/settings/setup', async () => {
    const { result } = await run({ perms: ['manage_org_settings'] });
    expect(result).toBeInstanceOf(UrlTree);
    expect(TestBed.inject(Router).serializeUrl(result as UrlTree)).toBe('/admin/settings/setup');
  });

  it('已完成 → 放行，之後不再問', async () => {
    const first = await run({ perms: ['manage_org_settings'], complete: true });
    expect(first.result).toBe(true);
    TestBed.resetTestingModule();
    const second = await run({ perms: ['manage_org_settings'] });
    expect(second.result).toBe(true);
    expect(second.get).not.toHaveBeenCalled();
  });

  it('沒有 manage_org_settings（受限主任）→ 放行，不查進度', async () => {
    const { result, get } = await run({ perms: ['manage_students'] });
    expect(result).toBe(true);
    expect(get).not.toHaveBeenCalled();
  });

  it('讀失敗 → 放行，不擋首頁', async () => {
    expect((await run({ perms: ['manage_org_settings'], fail: true })).result).toBe(true);
  });
});
