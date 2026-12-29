import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuthService } from './auth.service';

/**
 * #2735 H：登入完回原本那一頁。returnUrl 跟著 OAuth 的 callbackURL 走（`/select-role?returnUrl=`），
 * 失敗回登入頁時也帶著；選定角色後落在該角色範圍才回去。
 * better-auth 的 client 是 Proxy spy 不到 —— 替身 fetch（同 line-inline spec）。
 */
describe('AuthService：登入後回原頁（#2735 H）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setup() {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            url: 'https://access.line.me/oauth2/v2.1/authorize?state=s',
            redirect: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);
    TestBed.configureTestingModule({
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    const service = TestBed.inject(AuthService);
    vi.spyOn(
      service as unknown as { navigate: (url: string) => void },
      'navigate',
    ).mockImplementation(() => undefined);
    const body = () =>
      JSON.parse(String(((fetchMock.mock.calls[0] as unknown[])[1] as RequestInit).body)) as {
        callbackURL: string;
        errorCallbackURL: string;
      };
    return { service, body };
  }

  it('callbackURL 與 errorCallbackURL 都帶 returnUrl', async () => {
    const { service, body } = setup();
    await service.signInWithLineInline('/parent/payments?invoice=a1');

    const o = window.location.origin;
    expect(body().callbackURL).toBe(
      `${o}/select-role?returnUrl=%2Fparent%2Fpayments%3Finvoice%3Da1`,
    );
    expect(body().errorCallbackURL).toBe(
      `${o}/login?provider=line&returnUrl=%2Fparent%2Fpayments%3Finvoice%3Da1`,
    );
  });

  // 審核席二讀：一般流程（Google、非 iOS 主畫面 App 的 LINE）走 signInWith，綁定走 linkProvider
  it('signInWith：callbackURL 與 errorCallbackURL 都帶 returnUrl', async () => {
    const { service, body } = setup();
    await service.signInWith('google', '/parent/payments');

    const o = window.location.origin;
    expect(body().callbackURL).toBe(`${o}/select-role?returnUrl=%2Fparent%2Fpayments`);
    expect(body().errorCallbackURL).toBe(
      `${o}/login?provider=google&returnUrl=%2Fparent%2Fpayments`,
    );
  });

  it('linkProvider：callbackURL 與 errorCallbackURL 都帶 returnUrl', async () => {
    const { service, body } = setup();
    await service.linkProvider('line', '/parent/payments');

    const o = window.location.origin;
    expect(body().callbackURL).toBe(`${o}/select-role?returnUrl=%2Fparent%2Fpayments`);
    expect(body().errorCallbackURL).toBe(
      `${o}/link-line?provider=line&returnUrl=%2Fparent%2Fpayments`,
    );
  });

  it('站外的 returnUrl 不帶進 callbackURL', async () => {
    const { service, body } = setup();
    await service.signInWithLineInline('//evil.example/parent');

    expect(body().callbackURL).toBe(`${window.location.origin}/select-role`);
  });

  describe('navigateToRoleShell', () => {
    function nav() {
      TestBed.configureTestingModule({
        providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
      });
      const router = TestBed.inject(Router);
      const byUrl = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);
      const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
      return { service: TestBed.inject(AuthService), byUrl, navigate };
    }

    it('returnUrl 在這個角色範圍：回那頁', async () => {
      const { service, byUrl, navigate } = nav();
      await service.navigateToRoleShell('parent', '/parent/payments');

      expect(byUrl).toHaveBeenCalledWith('/parent/payments', {});
      expect(navigate).not.toHaveBeenCalled();
      expect(service.activeRole()).toBe('parent');
    });

    it('選了別的角色：進那個角色的首頁', async () => {
      const { service, byUrl, navigate } = nav();
      await service.navigateToRoleShell('admin', '/parent/payments');

      expect(byUrl).not.toHaveBeenCalled();
      expect(navigate).toHaveBeenCalledWith(['/admin'], {});
    });

    it('沒有 returnUrl：照舊進 shell', async () => {
      const { service, navigate } = nav();
      await service.navigateToRoleShell('teacher');

      expect(navigate).toHaveBeenCalledWith(['/teacher'], {});
    });

    // #3562：選身分頁播動畫時帶記號跳過換頁轉場；沒帶的呼叫端（上面三則）照舊
    it('帶了導航的 info：兩條路都原樣交給 router', async () => {
      const { service, byUrl, navigate } = nav();
      const extras = { info: { roleLaunch: true } };
      await service.navigateToRoleShell('parent', '/parent/payments', extras);
      await service.navigateToRoleShell('teacher', null, extras);

      expect(byUrl).toHaveBeenCalledWith('/parent/payments', extras);
      expect(navigate).toHaveBeenCalledWith(['/teacher'], extras);
    });
  });
});
