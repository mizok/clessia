import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, UrlTree, provideRouter } from '@angular/router';

import { AuthService, type UserRole } from './auth.service';
import { anyPermission, permissionGuard } from './permission.guard';
import type { PagePermission } from './smart-enums/routes-catalog';

function run(permissions: string[], permission: PagePermission = 'manage_staff') {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: AuthService,
        useValue: {
          activeRole: signal<UserRole | null>('admin'),
          isAuthenticatedWhenReady: () => Promise.resolve(true),
          hasPermission: (p: string) => permissions.includes(p) || permissions.includes('*'),
        },
      },
    ],
  });
  return TestBed.runInInjectionContext(() =>
    permissionGuard(permission)({} as never, {} as never),
  ) as Promise<boolean | UrlTree>;
}

/**
 * #1059：人員管理頁只有 `manage_staff` 的管理員進得了。藏選單擋不住直接打網址，
 * 所以要看 guard 本身的行為，不只是「路由上掛了它」（那條在 app.routes.spec.ts）。
 */
describe('permissionGuard', () => {
  it('沒有權限的管理員被導回自己角色的首頁', async () => {
    const result = await run([]);

    expect(result).toBeInstanceOf(UrlTree);
    expect(TestBed.inject(Router).serializeUrl(result as UrlTree)).toBe('/admin');
  });

  it('有權限就放行', async () => {
    expect(await run(['manage_staff'])).toBe(true);
  });

  it('萬用權限 `*` 也放行', async () => {
    expect(await run(['*'])).toBe(true);
  });

  // #2735 H：未登入帶原網址去登入頁，登入完回來
  it('未登入：導去 /login 並帶 returnUrl＝原網址', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        {
          provide: AuthService,
          useValue: {
            isAuthenticatedWhenReady: () => Promise.resolve(false),
            connectionError: () => false,
            accountDisabled: () => false,
          },
        },
      ],
    });
    const result = (await TestBed.runInInjectionContext(() =>
      permissionGuard('manage_staff')({} as never, { url: '/admin/staff?tab=x' } as never),
    )) as UrlTree;

    expect(TestBed.inject(Router).serializeUrl(result)).toBe(
      '/login?returnUrl=%2Fadmin%2Fstaff%3Ftab%3Dx',
    );
  });
});

/** #3472：停課頁課程管理或財務管理任一個就進得來；只有一個權限的頁面照舊 */
describe('permissionGuard 吃多個權限（任一個就過）', () => {
  const both = ['manage_courses', 'manage_finance'] as const;
  it('只有其中一個就放行', async () => {
    expect(await run(['manage_courses'], both)).toBe(true);
    TestBed.resetTestingModule();
    expect(await run(['manage_finance'], both)).toBe(true);
  });
  it('兩個都沒有被導回自己角色的首頁', async () => {
    const result = await run(['manage_staff'], both);
    expect(result).toBeInstanceOf(UrlTree);
    expect(TestBed.inject(Router).serializeUrl(result as UrlTree)).toBe('/admin');
  });
  it('單一權限照舊：只看那一個', async () => {
    expect(await run(['manage_courses'], 'manage_finance')).toBeInstanceOf(UrlTree);
  });
});

describe('anyPermission', () => {
  const has = (p: string) => p === 'manage_courses';
  it('沒宣告＝不限；一個看那一個；幾個任一個；空陣列誰都不行', () => {
    expect(anyPermission(undefined, has)).toBe(true);
    expect(anyPermission('manage_courses', has)).toBe(true);
    expect(anyPermission('manage_finance', has)).toBe(false);
    expect(anyPermission(['manage_finance', 'manage_courses'], has)).toBe(true);
    expect(anyPermission(['manage_finance', 'view_reports'], has)).toBe(false);
    expect(anyPermission([], has)).toBe(false);
  });
});
