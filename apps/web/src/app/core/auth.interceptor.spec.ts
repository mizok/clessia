import { TestBed } from '@angular/core/testing';
import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { environment } from '@env/environment';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { authInterceptor } from './auth.interceptor';
import { AuthService } from './auth.service';

const API = environment.apiUrl;

/**
 * #3351：開著頁面時帳號被停用，下一支請求回 403 ACCOUNT_DISABLED → 回登入頁說明停用，
 * 不是各頁自己的「載入失敗，可能是連線問題」。
 */
describe('authInterceptor：開著頁面時帳號被停用（#3351）', () => {
  function setup() {
    const handleAccountDisabled = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([authInterceptor])),
        provideHttpClientTesting(),
        { provide: AuthService, useValue: { handleAccountDisabled } },
      ],
    });
    return {
      http: TestBed.inject(HttpClient),
      ctrl: TestBed.inject(HttpTestingController),
      handleAccountDisabled,
    };
  }

  function fail403(
    t: ReturnType<typeof setup>,
    url: string,
    body: object | null,
  ): { error: unknown } {
    const seen: { error: unknown } = { error: null };
    t.http.get(url).subscribe({ error: (e) => (seen.error = e) });
    t.ctrl.expectOne(url).flush(body, { status: 403, statusText: 'Forbidden' });
    return seen;
  }

  it('一般頁面的請求回 ACCOUNT_DISABLED → 交給 AuthService 處理，錯誤照樣傳給頁面', () => {
    const t = setup();
    const seen = fail403(t, `${API}/api/me/sessions?childId=x`, {
      error: '帳號已停用，請聯繫管理員',
      code: 'ACCOUNT_DISABLED',
    });
    expect(t.handleAccountDisabled).toHaveBeenCalledTimes(1);
    expect(seen.error).not.toBeNull();
  });

  it('其他 403（沒權限、不是負責點名的人）不會被登出', () => {
    const t = setup();
    fail403(t, `${API}/api/students/1`, { error: '沒有權限', code: 'FORBIDDEN' });
    fail403(t, `${API}/api/attendance/batch`, { error: 'x', code: 'NOT_RESPONSIBLE' });
    fail403(t, `${API}/api/students/2`, null);
    expect(t.handleAccountDisabled).not.toHaveBeenCalled();
  });

  it('/api/me 自己的 403 不在這裡處理（AuthService 判斷、guard 帶 reason 導頁）', () => {
    const t = setup();
    fail403(t, `${API}/api/me`, { code: 'ACCOUNT_DISABLED' });
    expect(t.handleAccountDisabled).not.toHaveBeenCalled();
  });

  it('不是打自己 API 的請求不碰', () => {
    const t = setup();
    fail403(t, 'https://example.com/x', { code: 'ACCOUNT_DISABLED' });
    expect(t.handleAccountDisabled).not.toHaveBeenCalled();
  });
});

describe('AuthService.handleAccountDisabled（#3351）', () => {
  afterEach(() => vi.restoreAllMocks());

  it('清掉身分、導到登入頁帶 reason=account-disabled；同時好幾支 403 只導一次', () => {
    TestBed.configureTestingModule({
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    const auth = TestBed.inject(AuthService);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    auth.setActiveRole('parent');

    auth.handleAccountDisabled();
    auth.handleAccountDisabled();
    auth.handleAccountDisabled();

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith(['/login'], {
      queryParams: { reason: 'account-disabled' },
    });
    expect(auth.accountDisabled()).toBe(true);
    expect(auth.activeRole()).toBeNull();
    expect(auth.isAuthenticated()).toBe(false);
  });
});
