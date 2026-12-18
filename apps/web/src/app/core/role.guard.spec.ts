import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, UrlTree, provideRouter } from '@angular/router';

import { AuthService, type UserRole } from './auth.service';
import { MessageService } from 'primeng/api';
import { roleGuard } from './role.guard';
import { parentOnlyGuard } from './parent-only.guard';

function run(
  auth: { authed: boolean; roles?: UserRole[]; activeRole?: UserRole | null },
  url: string,
  ...allowed: UserRole[]
) {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: AuthService,
        useValue: {
          isAuthenticatedWhenReady: () => Promise.resolve(auth.authed),
          connectionError: () => false,
          accountDisabled: () => false,
          roles: signal<UserRole[]>(auth.roles ?? []),
          activeRole: signal<UserRole | null>(auth.activeRole ?? null),
        },
      },
    ],
  });
  return TestBed.runInInjectionContext(() =>
    roleGuard(...allowed)({} as never, { url } as never),
  ) as Promise<boolean | UrlTree>;
}

const serialized = (r: boolean | UrlTree) => TestBed.inject(Router).serializeUrl(r as UrlTree);

/** #2735 H：從推播點進來的那頁，不管是沒登入還是身分不對，登入／選完身分都回得來 */
describe('roleGuard', () => {
  it('目前身分在允許清單：放行', async () => {
    expect(
      await run({ authed: true, roles: ['parent'], activeRole: 'parent' }, '/parent', 'parent'),
    ).toBe(true);
  });

  it('未登入：導去 /login 並帶 returnUrl＝原網址', async () => {
    const result = await run({ authed: false }, '/parent/payments?invoice=a1', 'parent');

    expect(serialized(result)).toBe('/login?returnUrl=%2Fparent%2Fpayments%3Finvoice%3Da1');
  });

  it('已登入但目前身分進不了：帶著 returnUrl 去選身分', async () => {
    const result = await run(
      { authed: true, roles: ['admin', 'parent'], activeRole: 'admin' },
      '/parent/payments',
      'parent',
    );

    expect(serialized(result)).toBe('/select-role?returnUrl=%2Fparent%2Fpayments');
  });

  it('已登入但沒有任何身分：去登入頁', async () => {
    const result = await run({ authed: true, roles: [], activeRole: null }, '/parent', 'parent');

    expect(serialized(result)).toBe('/login');
  });
});

describe('parentOnlyGuard（學生帳號 v1：錢與申請只給家長）', () => {
  const add = vi.fn();
  const check = (activeRole: UserRole) => {
    add.mockClear();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: AuthService, useValue: { activeRole: signal<UserRole | null>(activeRole) } },
        { provide: MessageService, useValue: { add } },
      ],
    });
    return TestBed.runInInjectionContext(() => parentOnlyGuard({} as never, {} as never)) as
      boolean | UrlTree;
  };

  it('家長：放行，不跳提示', () => {
    expect(check('parent')).toBe(true);
    expect(add).not.toHaveBeenCalled();
  });

  it('學生：直接回家長端首頁，不去選身分（只有一個身分，returnUrl 又在 /parent 內 → 會無限轉址）', () => {
    expect(serialized(check('student'))).toBe('/parent/dashboard');
  });

  // #2924 S5：回首頁時要說為什麼，不是默默換頁
  it('學生：回首頁時跳一句「這一頁只有家長看得到」', () => {
    check('student');
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '這一頁只有家長看得到' }));
  });
});

describe('roleGuard(parent, student)：家長端根', () => {
  it('學生身分放行', async () => {
    expect(
      await run(
        { authed: true, roles: ['student'], activeRole: 'student' },
        '/parent/schedule',
        'parent',
        'student',
      ),
    ).toBe(true);
  });
});
