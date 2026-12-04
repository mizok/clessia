import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuthService } from './auth.service';

/**
 * #2063 實驗：iOS 主畫面 App 的 LINE 登入整段留在 App 裡。不讓 Better Auth 自動跳轉，
 * 拿到授權網址後加 `disable_auto_login=true`（不跳 LINE App），再由這個視窗頂層導航。
 * better-auth 的 client 是 Proxy spy 不到 —— 替身 fetch（auth-client.ts 每次呼叫才取）。
 */
describe('AuthService.signInWithLineInline（#2063 實驗）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setup(response: Response) {
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal('fetch', fetchMock);
    TestBed.configureTestingModule({
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    const service = TestBed.inject(AuthService);
    const navigate = vi
      .spyOn(service as unknown as { navigate: (url: string) => void }, 'navigate')
      .mockImplementation(() => undefined);
    return { service, fetchMock, navigate };
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('要 Better Auth 不跳轉，拿到授權網址加 disable_auto_login=true，由這個視窗導航（原本的參數都在）', async () => {
    const { service, fetchMock, navigate } = setup(
      json({
        url: 'https://access.line.me/oauth2/v2.1/authorize?response_type=code&state=s1&client_id=c',
        redirect: false,
      }),
    );

    expect(await service.signInWithLineInline()).toBeNull();

    const init = (fetchMock.mock.calls[0] as unknown[])[1] as RequestInit;
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ provider: 'line', disableRedirect: true });
    expect(body.callbackURL).toBe(`${window.location.origin}/select-role`);
    const url = new URL(navigate.mock.calls[0]![0]);
    expect(url.origin + url.pathname).toBe('https://access.line.me/oauth2/v2.1/authorize');
    expect(url.searchParams.get('disable_auto_login')).toBe('true');
    expect(url.searchParams.get('state')).toBe('s1');
    expect(url.searchParams.get('client_id')).toBe('c');
  });

  it('發起失敗（API 錯誤）：回訊息、不導航', async () => {
    const { service, navigate } = setup(json({ message: 'boom' }, 500));
    expect(await service.signInWithLineInline()).toBe('LINE 登入失敗，請稍後再試或聯繫補習班');
    expect(navigate).not.toHaveBeenCalled();
  });
});

/**
 * 綁定頁同一個問題（擁有者 12-04 實機）：職員用 LINE 掃 QR 開綁定連結、按「綁定 LINE 帳號」→
 * LINE 在 App 內自動登入後回來不在同一個 cookie jar，state 對不上。綁定也改走同一個視窗。
 */
describe('AuthService.linkLineInline（LINE 內建瀏覽器的綁定）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setup(response: Response) {
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal('fetch', fetchMock);
    TestBed.configureTestingModule({
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    const service = TestBed.inject(AuthService);
    const navigate = vi
      .spyOn(service as unknown as { navigate: (url: string) => void }, 'navigate')
      .mockImplementation(() => undefined);
    return { service, fetchMock, navigate };
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('link-social 不跳轉，授權網址加 disable_auto_login=true 由這個視窗導航；失敗導回綁定頁', async () => {
    const { service, fetchMock, navigate } = setup(
      json({
        url: 'https://access.line.me/oauth2/v2.1/authorize?response_type=code&state=s2&client_id=c',
        redirect: false,
      }),
    );

    expect(await service.linkLineInline('/parent/payments')).toBeNull();

    const [input, init] = fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit];
    expect(String(input instanceof Request ? input.url : input)).toContain('/link-social');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ provider: 'line', disableRedirect: true });
    expect(body.callbackURL).toContain(`${window.location.origin}/select-role`);
    expect(body.callbackURL).toContain(encodeURIComponent('/parent/payments'));
    expect(body.errorCallbackURL).toContain(`${window.location.origin}/link-line?provider=line`);
    const url = new URL(navigate.mock.calls[0]![0]);
    expect(url.origin + url.pathname).toBe('https://access.line.me/oauth2/v2.1/authorize');
    expect(url.searchParams.get('disable_auto_login')).toBe('true');
    expect(url.searchParams.get('state')).toBe('s2');
  });

  it('發起失敗：回跟原本一樣的「綁定 LINE 失敗」、不導航', async () => {
    const { service, navigate } = setup(json({ message: 'boom' }, 500));
    expect(await service.linkLineInline()).toBe('綁定 LINE 失敗，請稍後再試');
    expect(navigate).not.toHaveBeenCalled();
  });
});
