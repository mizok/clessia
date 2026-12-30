import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { environment } from '@env/environment';

import { AuthService, EARLY_ME_TIMEOUT_MS } from './auth.service';
import { CampusContextService } from './campus-context.service';
import { UserSettingsService, type UserSettings } from './user-settings.service';
import { of } from 'rxjs';
import { vi } from 'vitest';

/** 個人設定（預設分校）另有自己的那幾條；其餘測試當作沒設 */
let userSettings: UserSettings = {};
const settingsGet = vi.fn(() => of(userSettings));

const ME = {
  userId: 'u1',
  orgId: 'o1',
  displayName: '王主任',
  email: 'a@example.com',
  phone: null,
  birthday: null,
  roles: ['admin'],
  permissions: ['*'],
  orgName: '晨曦文理補習班',
};

const ME_URL = `${environment.apiUrl}/api/me`;

function setup() {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      {
        provide: UserSettingsService,
        useValue: { get: settingsGet, reset: vi.fn(), settings: () => null },
      },
    ],
  });

  const http = TestBed.inject(HttpTestingController);
  const service = TestBed.inject(AuthService);

  return { service, http };
}

describe('AuthService 個人設定的預設分校（計畫席 12-12）', () => {
  afterEach(() => {
    userSettings = {};
    settingsGet.mockClear();
  });

  it('管理員設了預設分校：開站選它；之後 refreshRoles 不再蓋回去', async () => {
    userSettings = { defaultCampusId: 'c-2' };
    const { service, http } = setup();
    const select = vi.spyOn(TestBed.inject(CampusContextService), 'select');
    http.expectOne(ME_URL).flush(ME);
    await service.ready;
    expect(select).toHaveBeenCalledExactlyOnceWith('c-2');

    const again = service.refreshRoles();
    http.expectOne(ME_URL).flush(ME);
    await again;
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('沒設：不動分校（照舊用上次選的）；不是管理員：連設定都不讀', async () => {
    const { service, http } = setup();
    const select = vi.spyOn(TestBed.inject(CampusContextService), 'select');
    http.expectOne(ME_URL).flush(ME);
    await service.ready;
    expect(select).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
    settingsGet.mockClear();

    const parent = setup();
    parent.http.expectOne(ME_URL).flush({ ...ME, roles: ['parent'] });
    await parent.service.ready;
    expect(settingsGet).not.toHaveBeenCalled();
  });
});

/** 讓建構子的 init() 以「未登入」收尾，之後的測試才從乾淨狀態開始 */
async function setupSignedOut() {
  const { service, http } = setup();
  http.expectOne(ME_URL).flush(null, { status: 401, statusText: 'Unauthorized' });
  await service.ready;
  return { service, http };
}

// ── 開站 ─────────────────────────────────────────────────────────────────────
// 原本是 getSession() 打一趟、再 await /api/me 打第二趟，兩趟序列都是
// Worker → 東京 Postgres 的往返，而 guard 在期間輪詢空轉 —— 已登入的人整頁白屏一兩秒。
// 現在只打 /api/me：200 就是已登入，401 就是未登入。

describe('AuthService 開站', () => {
  it('只打一趟 /api/me，不再先問 session', async () => {
    const { service, http } = setup();

    http.expectOne(ME_URL).flush(ME);
    await service.ready;

    http.verify(); // 沒有第二趟
  });

  it('200：一趟就把身分、角色、權限填齊', async () => {
    const { service, http } = setup();

    http.expectOne(ME_URL).flush(ME);
    await service.ready;

    expect(service.isAuthenticated()).toBe(true);
    expect(service.user()?.id).toBe('u1');
    expect(service.user()?.email).toBe('a@example.com');
    expect(service.profile()?.display_name).toBe('王主任');
    expect(service.roles()).toEqual(['admin']);
    expect(service.permissions()).toEqual(['*']);
    expect(service.orgName()).toBe('晨曦文理補習班');
    expect(service.activeRole()).toBe('admin');
    expect(service.loading()).toBe(false);

    http.verify();
  });

  it('401：當成未登入，不丟例外，loading 一樣要收掉', async () => {
    const { service, http } = setup();

    http.expectOne(ME_URL).flush(null, { status: 401, statusText: 'Unauthorized' });
    await expect(service.ready).resolves.toBeUndefined();

    expect(service.isAuthenticated()).toBe(false);
    expect(service.roles()).toEqual([]);
    expect(service.loading()).toBe(false);

    http.verify();
  });

  // 連不上跟「沒登入」在畫面上是同一件事（都得去登入頁），但不能是「整個 app 卡住」
  it('連線失敗也要讓 ready 完成 —— 不然 guard 會永遠等下去', async () => {
    const { service, http } = setup();

    http.expectOne(ME_URL).error(new ProgressEvent('network error'));
    await expect(service.ready).resolves.toBeUndefined();

    expect(service.loading()).toBe(false);
    http.verify();
  });
});

// ── refreshRoles ─────────────────────────────────────────────────────────────

// #1607：頂欄日常頁的預設分校看「自己被指派的」；舊版 API 沒這欄時退回清單第一間
describe('AuthService — 被指派的分校交給頂欄', () => {
  const campuses = [
    { id: 'a', name: '總校' },
    { id: 'b', name: '二校' },
  ];

  async function dailyDefault(me: object) {
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    const { service, http } = setup();
    http.expectOne(ME_URL).flush(me);
    await service.ready;
    const ctx = TestBed.inject(CampusContextService);
    ctx['refData'].campuses.set(campuses as never);
    ctx['dailyUsers'].set(1);
    return ctx.id();
  }

  it('/api/me 帶 assignedCampusIds：日常頁預設是指派的那間', async () => {
    expect(await dailyDefault({ ...ME, assignedCampusIds: ['b'] })).toBe('b');
  });

  it('/api/me 沒帶這欄：退回清單第一間', async () => {
    expect(await dailyDefault(ME)).toBe('a');
  });
});

describe('AuthService — 讀不到 profile vs 沒有角色', () => {
  it('讀到資料時回 true，並把角色寫進 signal', async () => {
    const { service, http } = await setupSignedOut();

    const result = service.refreshRoles();
    http.expectOne(ME_URL).flush(ME);

    expect(await result).toBe(true);
    expect(service.roles()).toEqual(['admin']);
    http.verify();
  });

  // 這是本次事故的核心：跨站 cookie 沒送出去 → /api/me 401，
  // 原本會被靜靜地當成「這個帳號沒有角色」
  it('401 時回 false —— 不能跟「沒有角色」混為一談', async () => {
    const { service, http } = await setupSignedOut();

    const result = service.refreshRoles();
    http
      .expectOne(ME_URL)
      .flush({ error: 'Unauthorized' }, { status: 401, statusText: 'Unauthorized' });

    expect(await result).toBe(false);
    expect(service.roles()).toEqual([]);
    http.verify();
  });

  it('帳號真的沒有角色時回 true，角色是空的', async () => {
    const { service, http } = await setupSignedOut();

    const result = service.refreshRoles();
    http.expectOne(ME_URL).flush({ ...ME, roles: [], permissions: [] });

    expect(await result).toBe(true);
    expect(service.roles()).toEqual([]);
    http.verify();
  });
});

// ── 500 不等於未登入 ──────────────────────────────────────────────────────────
// 原本 catch 不分青紅皂白一律清空 profile/roles，於是後端偶發 5xx 會讓行政人員
// 被彈去 /login，以為自己被登出（見 auth.guard.ts 的 unauthenticatedRedirect）。

describe('AuthService — 500 vs 401', () => {
  it('開站時 5xx：connectionError 為 true，不是「確定沒登入」', async () => {
    const { service, http } = setup();

    http.expectOne(ME_URL).flush(null, { status: 500, statusText: 'Internal Server Error' });
    await service.ready;

    expect(service.isAuthenticated()).toBe(false);
    expect(service.connectionError()).toBe(true);
    http.verify();
  });

  it('開站時 401：connectionError 維持 false（是確定沒登入，不是暫時性錯誤）', async () => {
    const { service, http } = setup();

    http.expectOne(ME_URL).flush(null, { status: 401, statusText: 'Unauthorized' });
    await service.ready;

    expect(service.connectionError()).toBe(false);
    http.verify();
  });

  // #2924 S4：停用是確定沒登入，但要記下原因給登入頁說
  it('開站時 403 ACCOUNT_DISABLED：accountDisabled 為 true；一般 401 不是', async () => {
    const { service, http } = setup();

    http
      .expectOne(ME_URL)
      .flush({ code: 'ACCOUNT_DISABLED' }, { status: 403, statusText: 'Forbidden' });
    await service.ready;

    expect(service.isAuthenticated()).toBe(false);
    expect(service.connectionError()).toBe(false);
    expect(service.accountDisabled()).toBe(true);
    http.verify();
  });

  it('403 但不是停用（例如權限不足）：accountDisabled 維持 false', async () => {
    const { service, http } = setup();

    http.expectOne(ME_URL).flush({ code: 'FORBIDDEN' }, { status: 403, statusText: 'Forbidden' });
    await service.ready;

    expect(service.isAuthenticated()).toBe(false);
    expect(service.accountDisabled()).toBe(false);
    http.verify();
  });

  // 審核 #2943：共用平板上被停用的學生之後，下一位登入成功要把旗標清掉
  it('被停用之後同一台換人登入成功：accountDisabled 清掉', async () => {
    const { service, http } = setup();
    http
      .expectOne(ME_URL)
      .flush({ code: 'ACCOUNT_DISABLED' }, { status: 403, statusText: 'Forbidden' });
    await service.ready;
    expect(service.accountDisabled()).toBe(true);

    const result = service.refreshRoles();
    http.expectOne(ME_URL).flush(ME);
    expect(await result).toBe(true);
    expect(service.accountDisabled()).toBe(false);
    http.verify();
  });

  it('網路中斷（status 0）也算暫時性錯誤，不是確定沒登入', async () => {
    const { service, http } = setup();

    http.expectOne(ME_URL).error(new ProgressEvent('network error'));
    await service.ready;

    expect(service.connectionError()).toBe(true);
    http.verify();
  });

  // 核心情境：已登入的人在使用中，refreshRoles() 撞到一次暫時性 500，
  // 不能把他手上正在編輯的畫面直接判定成登出
  it('已登入時 refreshRoles() 撞到 5xx：不清空現有 profile/roles', async () => {
    const { service, http } = setup();
    http.expectOne(ME_URL).flush(ME);
    await service.ready;
    expect(service.isAuthenticated()).toBe(true);

    const result = service.refreshRoles();
    http.expectOne(ME_URL).flush(null, { status: 500, statusText: 'Internal Server Error' });

    expect(await result).toBe(false);
    expect(service.connectionError()).toBe(true);
    expect(service.roles()).toEqual(['admin']); // 沒被清空
    expect(service.profile()?.display_name).toBe('王主任');
    http.verify();
  });

  it('成功讀到之後 connectionError 會被清掉', async () => {
    const { service, http } = setup();
    http.expectOne(ME_URL).flush(null, { status: 500, statusText: 'Internal Server Error' });
    await service.ready;
    expect(service.connectionError()).toBe(true);

    const result = service.refreshRoles();
    http.expectOne(ME_URL).flush(ME);

    expect(await result).toBe(true);
    expect(service.connectionError()).toBe(false);
    http.verify();
  });
});

// ── index.html 先發的 /api/me（#1595 P3a）──────────────────────────────────────
// 開站的 /api/me 提早到 HTML 解析時就發。用得上就不再打第二趟；用不上（失敗、逾時、
// 5xx、不是 JSON）一律退回原本的 HttpClient 請求，開站不能因為它卡住。

function setupWithEarly(early: Promise<Response>) {
  (window as { __clessiaEarlyMe?: Promise<Response> }).__clessiaEarlyMe = early;
  return setup();
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('AuthService — 開站先發的 /api/me', () => {
  afterEach(() => {
    delete (window as { __clessiaEarlyMe?: unknown }).__clessiaEarlyMe;
    vi.useRealTimers();
  });

  it('200：直接用它，不再打第二趟', async () => {
    const { service, http } = setupWithEarly(Promise.resolve(json(ME)));
    await service.ready;

    expect(service.isAuthenticated()).toBe(true);
    expect(service.permissions()).toEqual(['*']);
    http.expectNone(ME_URL);
  });

  it('401：就是未登入（伺服器的確定答案），不再多問一趟、不算連線異常', async () => {
    const { service, http } = setupWithEarly(Promise.resolve(json({}, 401)));
    await service.ready;

    expect(service.isAuthenticated()).toBe(false);
    expect(service.connectionError()).toBe(false);
    http.expectNone(ME_URL);
  });

  // 停用的人第一次載入走的就是這條（審核 #2943 A3）：要讀 body 的 code
  it('403 ACCOUNT_DISABLED：accountDisabled 為 true，不再多問一趟', async () => {
    const { service, http } = setupWithEarly(
      Promise.resolve(json({ code: 'ACCOUNT_DISABLED' }, 403)),
    );
    await service.ready;

    expect(service.isAuthenticated()).toBe(false);
    expect(service.accountDisabled()).toBe(true);
    http.expectNone(ME_URL);
  });

  it('連線失敗：退回原流程', async () => {
    const { service, http } = setupWithEarly(Promise.reject(new TypeError('Failed to fetch')));
    await vi.waitFor(() => http.expectOne(ME_URL).flush(ME));
    await service.ready;

    expect(service.isAuthenticated()).toBe(true);
  });

  it('5xx 或不是 JSON（本機 dev server 回 index.html）：退回原流程', async () => {
    for (const res of [json({}, 502), new Response('<!doctype html>', { status: 200 })]) {
      TestBed.resetTestingModule();
      const { service, http } = setupWithEarly(Promise.resolve(res));
      await vi.waitFor(() => http.expectOne(ME_URL).flush(ME));
      await service.ready;
      expect(service.isAuthenticated()).toBe(true);
    }
  });

  it('逾時：放棄它、退回原流程，開站不會卡住', async () => {
    vi.useFakeTimers();
    const { service, http } = setupWithEarly(new Promise<Response>(() => undefined));
    await vi.advanceTimersByTimeAsync(EARLY_ME_TIMEOUT_MS);
    http.expectOne(ME_URL).flush(ME);
    await service.ready;

    expect(service.isAuthenticated()).toBe(true);
  });

  it('只用一次：之後的 refreshRoles() 要打新的請求', async () => {
    const { service, http } = setupWithEarly(Promise.resolve(json(ME)));
    await service.ready;

    // 拿走就清掉：留著的話，下一個讀它的人（重建的 AuthService、別的程式）拿到的是開站那份舊回應
    expect((window as { __clessiaEarlyMe?: unknown }).__clessiaEarlyMe).toBeUndefined();

    const result = service.refreshRoles();
    http.expectOne(ME_URL).flush(ME);
    expect(await result).toBe(true);
  });
});

// ── openParentIdentity ───────────────────────────────────────────────────────
// 開啟後帳戶選單要馬上出現「家長」：POST 完必須重讀 /api/me（審核席 #2830 M13）
describe('AuthService — 開啟家長身分', () => {
  it('POST 成功後重讀 /api/me，roles 立刻多出 parent', async () => {
    const { service, http } = setup();
    http.expectOne(ME_URL).flush(ME);
    await service.ready;

    const done = service.openParentIdentity();
    http
      .expectOne({ method: 'POST', url: `${ME_URL}/parent-identity` })
      .flush({ parentId: 'p1', created: true }, { status: 201, statusText: 'Created' });
    await new Promise((r) => setTimeout(r));
    http.expectOne(ME_URL).flush({ ...ME, roles: ['admin', 'parent'] });
    await done;

    expect(service.roles()).toEqual(['admin', 'parent']);
    http.verify();
  });

  it('關閉（#3278）：DELETE 成功後重讀，roles 少掉 parent', async () => {
    const { service, http } = setup();
    http.expectOne(ME_URL).flush({ ...ME, roles: ['admin', 'parent'] });
    await service.ready;

    const done = service.closeParentIdentity();
    http.expectOne({ method: 'DELETE', url: `${ME_URL}/parent-identity` }).flush({ success: true });
    await new Promise((r) => setTimeout(r));
    http.expectOne(ME_URL).flush({ ...ME, roles: ['admin'] });
    await done;

    expect(service.roles()).toEqual(['admin']);
    http.verify();
  });
});
