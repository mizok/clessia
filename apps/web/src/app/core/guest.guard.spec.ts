import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  convertToParamMap,
  provideRouter,
  type ActivatedRouteSnapshot,
  type RouterStateSnapshot,
} from '@angular/router';

import { AuthService, type UserRole } from './auth.service';
import { guestGuard } from './guest.guard';

function stubAuth(over: { authed?: boolean; roles?: UserRole[]; activeRole?: UserRole | null }) {
  const authed = over.authed ?? false;
  return {
    // guard 只透過這支問結果 —— 它自己保證「等首次載入完成」
    isAuthenticatedWhenReady: async () => authed,
    isAuthenticated: signal(authed),
    roles: signal<UserRole[]>(over.roles ?? []),
    activeRole: signal<UserRole | null>(over.activeRole ?? null),
  };
}

async function run(auth: ReturnType<typeof stubAuth>, query: Record<string, string> = {}) {
  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: AuthService, useValue: auth }],
  });
  return TestBed.runInInjectionContext(() =>
    guestGuard(
      { queryParamMap: convertToParamMap(query) } as ActivatedRouteSnapshot,
      {} as RouterStateSnapshot,
    ),
  );
}

describe('guestGuard —— 登入後該去哪', () => {
  it('沒登入就讓他留在公開頁', async () => {
    expect(await run(stubAuth({ authed: false }))).toBe(true);
  });

  it('單一角色：已經有 activeRole，直接進該角色的 shell', async () => {
    const result = await run(stubAuth({ authed: true, roles: ['teacher'], activeRole: 'teacher' }));

    expect(String(result)).toBe('/teacher');
  });

  // #2868：機台沒有 shell，`/kiosk` 不是路由 —— 組成 `/${role}` 會被 wildcard 送回 /login，無限轉址
  it('機台：進打卡頁 /kiosk/checkin，不是不存在的 /kiosk', async () => {
    const result = await run(stubAuth({ authed: true, roles: ['kiosk'], activeRole: 'kiosk' }));

    expect(String(result)).toBe('/kiosk/checkin');
  });

  /**
   * 這條在 `/select-role` 還是 dialog 的時候是壞的：guard 導向一條沒有註冊的路由，
   * 被 wildcard 收去 `/login`，guestGuard 再把人送回 `/select-role` —— 無限重導向。
   */
  it('多重角色且還沒選過：導向 /select-role，而且那條路由必須真的存在', async () => {
    const result = await run(
      stubAuth({ authed: true, roles: ['admin', 'teacher'], activeRole: null }),
    );

    expect(String(result)).toBe('/select-role');
  });

  // #2735 H：已登入的人被帶回 /login?returnUrl=…（例如舊分頁）—— 直接去那頁，不繞回首頁
  describe('登入頁帶著 returnUrl', () => {
    it('那頁是他目前身分的：直接過去（含 query）', async () => {
      const result = await run(
        stubAuth({ authed: true, roles: ['parent'], activeRole: 'parent' }),
        {
          returnUrl: '/parent/payments?child=a',
        },
      );

      expect(String(result)).toBe('/parent/payments?child=a');
    });

    it('不是他目前身分的範圍：進自己的首頁', async () => {
      const result = await run(
        stubAuth({ authed: true, roles: ['teacher'], activeRole: 'teacher' }),
        {
          returnUrl: '/admin/billing',
        },
      );

      expect(String(result)).toBe('/teacher');
    });

    it('還沒選身分：帶著 returnUrl 去選', async () => {
      const result = await run(
        stubAuth({ authed: true, roles: ['admin', 'parent'], activeRole: null }),
        { returnUrl: '/parent/payments' },
      );

      expect(String(result)).toBe('/select-role?returnUrl=%2Fparent%2Fpayments');
    });

    it('站外網址當沒有', async () => {
      const result = await run(
        stubAuth({ authed: true, roles: ['parent'], activeRole: 'parent' }),
        {
          returnUrl: '//evil.example/parent',
        },
      );

      expect(String(result)).toBe('/parent');
    });
  });
});
