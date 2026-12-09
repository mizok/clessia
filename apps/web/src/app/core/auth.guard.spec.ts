import { TestBed } from '@angular/core/testing';
import {
  provideRouter,
  type ActivatedRouteSnapshot,
  type RouterStateSnapshot,
} from '@angular/router';

import { authGuard } from './auth.guard';
import { AuthService } from './auth.service';

/**
 * guard 只透過 `isAuthenticatedWhenReady()` 問結果 —— 它自己保證「等首次載入完成」。
 * 這個 stub 刻意讓 promise 晚一拍 resolve：guard 若不等就會讀到還沒填好的狀態。
 */
function stubAuth(authed: boolean, connectionError = false, accountDisabled = false) {
  let settled = false;
  return {
    settledWhenAsked: () => settled,
    isAuthenticatedWhenReady: async () => {
      await Promise.resolve();
      settled = true;
      return authed;
    },
    connectionError: () => connectionError,
    accountDisabled: () => accountDisabled,
  };
}

async function run(auth: ReturnType<typeof stubAuth>, url?: string) {
  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: AuthService, useValue: auth }],
  });
  return TestBed.runInInjectionContext(() =>
    authGuard({} as ActivatedRouteSnapshot, { url } as RouterStateSnapshot),
  );
}

describe('authGuard', () => {
  it('已登入就放行', async () => {
    const auth = stubAuth(true);

    expect(await run(auth)).toBe(true);
    expect(auth.settledWhenAsked()).toBe(true);
  });

  // 回歸點：原本是 while (loading()) 每 50ms 輪詢一次。改寫時若忘了等，
  // 已登入的人在首次載入完成前會被判定未登入、彈去 /login。
  it('沒登入導向 /login，而且是等首次載入完成之後才判定', async () => {
    const auth = stubAuth(false);
    const result = await run(auth);

    expect(String(result)).toBe('/login');
    expect(auth.settledWhenAsked()).toBe(true);
  });

  // 500 不等於未登入：這種情況不能靜靜彈去普通登入頁，要帶標記讓登入頁
  // 顯示「連線異常，請重試」而不是一般的登入畫面
  it('是暫時性連線錯誤（非 401/403）時，導向 /login 要帶 reason=connection-error', async () => {
    const auth = stubAuth(false, true);
    const result = await run(auth);

    expect(String(result)).toBe('/login?reason=connection-error');
  });

  // #2924 S4：被停用的人回登入頁要看得到原因，不是默默被登出
  it('帳號被停用（403 ACCOUNT_DISABLED）時，導向 /login 帶 reason=account-disabled', async () => {
    const result = await run(stubAuth(false, false, true));

    expect(String(result)).toBe('/login?reason=account-disabled');
  });
});

// #1595 P3a：等 /api/me 的時間先把整串路由的 chunk 抓下來 —— 但放不放行照舊看結果
describe('authGuard 先抓 lazy chunk', () => {
  function stateWith(...loaders: (() => Promise<unknown>)[]) {
    const nodes = loaders.map((loadComponent) => ({ routeConfig: { loadComponent } }));
    nodes.forEach((n, i) => Object.assign(n, { firstChild: nodes[i + 1] ?? null }));
    return { root: nodes[0] } as unknown as RouterStateSnapshot;
  }

  async function runWith(auth: ReturnType<typeof stubAuth>, state: RouterStateSnapshot) {
    TestBed.configureTestingModule({
      providers: [provideRouter([]), { provide: AuthService, useValue: auth }],
    });
    return TestBed.runInInjectionContext(() => authGuard({} as ActivatedRouteSnapshot, state));
  }

  it('在 /api/me 回來之前就叫起每一層的 loadComponent', async () => {
    const shell = vi.fn(() => Promise.resolve());
    const page = vi.fn(() => Promise.resolve());
    const auth = stubAuth(true);

    const pending = runWith(auth, stateWith(shell, page));
    expect(shell).toHaveBeenCalled();
    expect(page).toHaveBeenCalled();
    expect(auth.settledWhenAsked()).toBe(false);
    expect(await pending).toBe(true);
  });

  it('未登入照樣導走：抓 chunk 不等於放行；chunk 載入失敗也不影響判定', async () => {
    const result = await runWith(
      stubAuth(false),
      stateWith(() => Promise.reject(new Error('chunk 404'))),
    );
    expect(String(result)).toBe('/login');
  });

  // #2735 H：從推播點進來、沒登入 —— 原網址帶去登入頁，登入完回來
  it('沒登入：原網址（含 query）帶成 returnUrl', async () => {
    const result = await run(stubAuth(false), '/parent/payments?invoice=a1');

    expect(String(result)).toBe('/login?returnUrl=%2Fparent%2Fpayments%3Finvoice%3Da1');
  });

  it('連線錯誤時 returnUrl 也帶著（重試後登入仍回原頁）', async () => {
    const result = await run(stubAuth(false, true), '/admin/sessions');

    expect(String(result)).toBe('/login?returnUrl=%2Fadmin%2Fsessions&reason=connection-error');
  });

  it('登入流程本身的頁不帶（不繞圈）', async () => {
    expect(String(await run(stubAuth(false), '/select-role'))).toBe('/login');
  });
});
