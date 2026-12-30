import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { environment } from '@env/environment';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthService } from './auth.service';
import { CampusContextService } from './campus-context.service';
import { PushService } from './push.service';
import { UserSettingsService } from './user-settings.service';

/**
 * #1663：登出前先刪這台裝置的推播訂閱，否則上一個人的繳費提醒會跳到下一個人的裝置上。
 * DELETE 要帶登入 cookie，所以**順序**是這支要守的東西 —— 登出之後才刪就刪不掉了。
 *
 * better-auth 的 client 是 Proxy，spyOn 不上它的 `signOut`，底層的 fetch 也在載入時就抓好了 ——
 * 所以看登出流程的最後一步（導回 /login）：訂閱還沒刪完之前，整個登出不能往下走。
 * 「先打 DELETE」那半段由 push.service.spec 守。
 */
describe('AuthService.signOut：推播訂閱（#1663）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('先刪這台裝置的訂閱，等它做完登出才往下走', async () => {
    // better-auth 的 signOut 會真的打 API；不替身的話，這支只在 8787 剛好有人起著 API 時才綠（#1679 撞到）。
    // 替身得到是因為 auth-client.ts 每次呼叫才取 fetch
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } })),
    );
    let finish!: () => void;
    const forget = vi.fn(() => new Promise<void>((done) => (finish = done)));
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: PushService, useValue: { forgetThisDevice: forget } },
      ],
    });
    const service = TestBed.inject(AuthService);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    const out = service.signOut();
    // push.service 是動態載入（#3031），要多等幾個 tick 才會呼叫到
    await vi.waitFor(() => expect(forget).toHaveBeenCalledTimes(1));
    expect(navigate).not.toHaveBeenCalled();

    finish();
    await out;
    expect(navigate).toHaveBeenCalledWith(['/login']);
  });

  // #3031：push.service 改成登出時才動態載入；那一步出錯也不能讓人登不出去
  it('刪訂閱那一步拋錯 → 照樣登出、導回登入頁', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } })),
    );
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: PushService,
          useValue: { forgetThisDevice: vi.fn(async () => Promise.reject(new Error('boom'))) },
        },
      ],
    });
    const service = TestBed.inject(AuthService);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    await service.signOut();
    expect(navigate).toHaveBeenCalledWith(['/login']);
  });

  // 審核 #2943：被停用的人之後，下一位登出也不能帶著「帳號已停用」的旗標
  it('登出清掉 accountDisabled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } })),
    );
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: PushService, useValue: { forgetThisDevice: vi.fn(async () => undefined) } },
      ],
    });
    const service = TestBed.inject(AuthService);
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    TestBed.inject(HttpTestingController)
      .expectOne(`${environment.apiUrl}/api/me`)
      .flush({ code: 'ACCOUNT_DISABLED' }, { status: 403, statusText: 'Forbidden' });
    await service.ready;
    expect(service.accountDisabled()).toBe(true);

    await service.signOut();
    expect(service.accountDisabled()).toBe(false);
  });
});

describe('AuthService.signOutEverywhere', () => {
  afterEach(() => vi.unstubAllGlobals());

  const run = async (revoke: 'ok' | 'error' | 'reject') => {
    const urls: string[] = [];
    const events: string[] = [];
    const inits: { revoke?: RequestInit } = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (req: Request | URL | string, init?: RequestInit) => {
        const url = req instanceof Request ? req.url : String(req);
        urls.push(url);
        const isRevoke = url.includes('revoke-sessions');
        if (isRevoke) {
          events.push('revoke');
          inits.revoke = init;
          if (revoke === 'reject') throw new TypeError('Failed to fetch');
        }
        const fail = isRevoke && revoke === 'error';
        return new Response(fail ? '{"message":"x"}' : '{}', {
          status: fail ? 500 : 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const forget = vi.fn(async () => void events.push('forget'));
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: PushService, useValue: { forgetThisDevice: forget } },
      ],
    });
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const ok = await TestBed.inject(AuthService).signOutEverywhere();
    return { ok, urls, navigate, events, inits, forget };
  };

  it('先撤銷全部工作階段，再走本機登出', async () => {
    const { ok, urls, navigate } = await run('ok');
    expect(ok).toBe(true);
    expect(urls.findIndex((u) => u.includes('revoke-sessions'))).toBeGreaterThanOrEqual(0);
    expect(urls.findIndex((u) => u.includes('revoke-sessions'))).toBeLessThan(
      urls.findIndex((u) => u.includes('sign-out')),
    );
    expect(navigate).toHaveBeenCalledWith(['/login']);
  });

  it('撤銷失敗（伺服器回錯）仍登出這台，並回 false', async () => {
    const { ok, urls, navigate } = await run('error');
    expect(ok).toBe(false);
    expect(urls.some((u) => u.includes('sign-out'))).toBe(true);
    expect(navigate).toHaveBeenCalledWith(['/login']);
  });

  it('撤銷直接 reject（斷網、CORS）仍登出這台，並回 false', async () => {
    const { ok, urls, navigate } = await run('reject');
    expect(ok).toBe(false);
    expect(urls.some((u) => u.includes('sign-out'))).toBe(true);
    expect(navigate).toHaveBeenCalledWith(['/login']);
  });

  it('撤銷前先刪這台的推播訂閱（撤銷後 cookie 就沒了）', async () => {
    const { forget, events } = await run('ok');
    expect(forget).toHaveBeenCalled();
    expect(events.slice(0, 2)).toEqual(['forget', 'revoke']);
  });

  it('撤銷要帶登入 cookie（本機 web 與 api 不同源）', async () => {
    const { inits } = await run('ok');
    expect(inits.revoke?.credentials).toBe('include');
  });
});

/**
 * 審核 #3027 W3：個人設定（預設分校／孩子）讀一次就快取。登出不清的話，同一台換人登入會拿到上一個人的設定。
 * 用真的 UserSettingsService：拿掉 signOut 裡的 `userSettings.reset()`（或預設分校旗標沒歸零），
 * 第二次登入就不會再打 /api/me/settings，這條紅。
 */
describe('AuthService.signOut：個人設定快取（#3027）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('登出後再登入，會重新讀 /api/me/settings（不沿用上一個人的）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } })),
    );
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: PushService, useValue: { forgetThisDevice: vi.fn(async () => undefined) } },
      ],
    });
    const http = TestBed.inject(HttpTestingController);
    const service = TestBed.inject(AuthService);
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const settings = TestBed.inject(UserSettingsService);
    const ME = `${environment.apiUrl}/api/me`;
    const admin = (userId: string) => ({
      userId,
      orgId: 'o1',
      displayName: userId,
      email: null,
      phone: null,
      birthday: null,
      roles: ['admin'],
      permissions: [],
    });

    http.expectOne(ME).flush(admin('first'));
    await service.ready;
    http.expectOne(`${ME}/settings`).flush({ defaultCampusId: 'c-first' });
    expect(settings.settings()).toEqual({ defaultCampusId: 'c-first' });

    await service.signOut();
    expect(settings.settings()).toBeNull();

    const again = service.refreshRoles();
    http.expectOne(ME).flush(admin('second'));
    await again;
    http.expectOne(`${ME}/settings`).flush({});
    expect(settings.settings()).toEqual({});
    http.verify();
  });
});

// #3665：個人設定比頁面晚回來 → 先抓上次那間、畫出它的待辦提示，再清掉換成預設那間
describe('預設分校記在這台裝置（#3665）', () => {
  const ME = `${environment.apiUrl}/api/me`;
  const admin = (userId: string) => ({
    userId,
    orgId: 'o1',
    displayName: userId,
    email: null,
    phone: null,
    birthday: null,
    roles: ['admin'],
    permissions: [],
  });

  // 登出會真的打 API：不替身的話只在 8787 剛好有人起著時才綠
  const fetchStub = vi.fn(
    async () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
  );
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('clessia.campusContext', 'last');
    vi.stubGlobal('fetch', fetchStub);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** 開一次 app（整頁重新載入）；個人設定還沒回來 */
  async function open(userId: string) {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: PushService, useValue: { forgetThisDevice: vi.fn(async () => undefined) } },
      ],
    });
    const http = TestBed.inject(HttpTestingController);
    const service = TestBed.inject(AuthService);
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    http.expectOne(ME).flush(admin(userId));
    await service.ready;
    const ctx = TestBed.inject(CampusContextService);
    const settings = () => http.expectOne(`${ME}/settings`);
    const reply = (body: object) => {
      settings().flush(body);
      TestBed.tick();
    };
    return { service, http, ctx, settings, reply };
  }

  it('第一次等個人設定；之後一打開就是預設那間，不必等', async () => {
    const first = await open('u1');
    expect(first.ctx.id()).toBe('last');
    first.reply({ defaultCampusId: 'home' });
    expect(first.ctx.id()).toBe('home');
    first.ctx.select('last');

    const next = await open('u1');
    expect(next.ctx.id()).toBe('home');
    next.ctx.select('last'); // 個人設定還沒回來就自己換了：不蓋回去
    next.reply({ defaultCampusId: 'home' });
    expect(next.ctx.id()).toBe('last');
  });

  it('別台改過預設：換成新的，下次直接是新的；別台拿掉預設：回到上次看的', async () => {
    localStorage.setItem('clessia.defaultCampus.u1', 'old');
    const a = await open('u1');
    expect(a.ctx.id()).toBe('old');
    a.reply({ defaultCampusId: 'new' });
    expect(a.ctx.id()).toBe('new');
    a.ctx.select('last');

    const b = await open('u1');
    expect(b.ctx.id()).toBe('new');
    b.reply({});
    expect(b.ctx.id()).toBe('last');
    expect(localStorage.getItem('clessia.defaultCampus.u1')).toBeNull();
  });

  it('在這台改了預設：存好就記住', async () => {
    const a = await open('u1');
    a.reply({});
    TestBed.inject(UserSettingsService).save({ defaultCampusId: 'home' }).subscribe();
    a.reply({ defaultCampusId: 'home' });
    expect((await open('u1')).ctx.id()).toBe('home');
  });

  it('個人設定讀失敗：留著記得的，下次照用', async () => {
    localStorage.setItem('clessia.defaultCampus.u1', 'home');
    const a = await open('u1');
    a.settings().flush(null, { status: 500, statusText: 'x' });
    TestBed.tick();
    expect(a.ctx.id()).toBe('home');
    expect(localStorage.getItem('clessia.defaultCampus.u1')).toBe('home');
  });

  it('換人登入同一台：不用上一個人的預設；登出清掉', async () => {
    localStorage.setItem('clessia.defaultCampus.u1', 'home');
    // 沒登出就換人（例如工作階段過期）
    const other = await open('u2');
    expect(other.ctx.id()).toBe('last');

    const a = await open('u1');
    expect(a.ctx.id()).toBe('home');
    a.reply({ defaultCampusId: 'home' });
    await a.service.signOut();
    expect(fetchStub).toHaveBeenCalled();
    TestBed.tick();
    expect(localStorage.getItem('clessia.defaultCampus.u1')).toBeNull();
    // 不重新載入，下一位直接登入
    const again = a.service.refreshRoles();
    a.http.expectOne(ME).flush(admin('u2'));
    await again;
    expect(a.ctx.id()).toBe('last');
  });
});
