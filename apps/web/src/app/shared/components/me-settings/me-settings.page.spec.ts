import { Component, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { of } from 'rxjs';
import { vi } from 'vitest';

import { AuthService, type UserRole } from '@core/auth.service';
import { AuthProvidersService } from '@core/auth-providers.service';
import { ChildScopeService } from '@core/child-scope.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { PushSettingsComponent } from '@shared/components/push-settings/push-settings.component';
import { HANDHELD_QUERY } from '@shared/utils/handheld.util';
import { MeSettingsPage } from './me-settings.page';

/** push-settings 自己有 spec；這一層只驗「家長／學生才掛它」 */
@Component({ selector: 'app-push-settings', template: '' })
class PushSettingsStub {}

const CAMPUSES = [
  { id: 'c-1', name: '文山旗艦校' },
  { id: 'c-2', name: '景美分校' },
];
const KIDS = [
  { id: 'k-1', name: '王小明', grade: 'g4', school: null },
  { id: 'k-2', name: '王小美', grade: 'g6', school: null },
];

interface Opts {
  role?: UserRole;
  roles?: UserRole[];
  me?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  providers?: ('line' | 'google')[];
  linked?: string[] | null;
  /** 觸控裝置（#3033，看 `(pointer: coarse)`）；預設 true —— 慣用手只在觸控裝置出現 */
  handheld?: boolean;
}

afterEach(() => vi.unstubAllGlobals());

async function setup(o: Opts = {}) {
  const role = o.role ?? 'admin';
  const handheld = o.handheld ?? true;
  vi.stubGlobal('matchMedia', (q: string) => ({
    // 寬度斷點一律回 true：判斷不能看寬度（桌機縮窄視窗也會中，計畫席 12-12）
    matches: q === HANDHELD_QUERY ? handheld : true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const add = vi.fn();
  const auth = {
    activeRole: signal<UserRole>(role),
    roles: signal<UserRole[]>(o.roles ?? [role]),
    refreshRoles: vi.fn(),
    profile: () => null,
    user: () => null,
    linkedProviders: vi.fn(async () => (o.linked === undefined ? ['line'] : o.linked)),
    linkProvider: vi.fn(async () => null),
    unlinkProvider: vi.fn(async () => null as string | null),
  };
  const childScope = { children: signal(KIDS), load: vi.fn() };
  TestBed.configureTestingModule({
    imports: [MeSettingsPage],
    providers: [
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: AuthService, useValue: auth },
      { provide: AuthProvidersService, useValue: { providers: signal(o.providers ?? ['line']) } },
      { provide: MessageService, useValue: { add } },
      {
        provide: ReferenceDataService,
        useValue: { campuses: signal(CAMPUSES), loadCampuses: vi.fn() },
      },
      { provide: ChildScopeService, useValue: childScope },
    ],
  });
  TestBed.overrideComponent(MeSettingsPage, {
    remove: { imports: [PushSettingsComponent] },
    add: { imports: [PushSettingsStub] },
  });
  const fixture = TestBed.createComponent(MeSettingsPage);
  const http = TestBed.inject(HttpTestingController);
  fixture.detectChanges();
  http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/me')).flush(o.me ?? {});
  http
    .expectOne((r) => r.method === 'GET' && r.url.endsWith('/api/me/settings'))
    .flush(o.settings ?? {});
  await settle(fixture);
  const el = fixture.nativeElement as HTMLElement;
  return { fixture, http, el, add, auth, childScope };
}

/** loadMe 是 firstValueFrom（多一個 microtask），ngModel 寫值又是非同步：等兩輪 */
async function settle(fixture: ComponentFixture<unknown>) {
  for (let i = 0; i < 2; i++) {
    await fixture.whenStable();
    fixture.detectChanges();
  }
}

const headings = (el: HTMLElement) =>
  [...el.querySelectorAll('h2')].map((h) => h.textContent!.trim());
const buttons = (el: HTMLElement, scope: string) =>
  [...el.querySelectorAll<HTMLButtonElement>(`${scope} button`)].map((b) => b.textContent!.trim());
const ci = (fixture: ComponentFixture<MeSettingsPage>) =>
  fixture.componentInstance as unknown as Record<string, string>;
const submit = (el: HTMLElement) =>
  // jsdom 的 form 屬性鈕不會觸發 submit，直接送 submit 事件（同其他表單的 spec）
  el
    .querySelector('form#me-account-form')!
    .dispatchEvent(new Event('submit', { cancelable: true }));
function confirmSpy(fixture: ComponentFixture<MeSettingsPage>, ok: boolean) {
  // 元件自己 provide DialogService，從元件的 injector 拿那一份
  return vi
    .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
    .mockImplementation(() => ({ onClose: of(ok) }) as never);
}

describe('MeSettingsPage —— 依身分出段落（計畫席 12-12）', () => {
  it('管理員：帳號、登入方式、外觀、預設分校；沒有預設孩子、沒有通知', async () => {
    const { el } = await setup({ role: 'admin' });
    expect(headings(el)).toEqual(['帳號', '登入方式', '外觀', '預設分校']);
    expect(el.querySelector('app-push-settings')).toBeNull();
  });

  it('老師：沒有預設分校、預設孩子、通知', async () => {
    const { el } = await setup({ role: 'teacher' });
    expect(headings(el)).toEqual(['帳號', '登入方式', '外觀']);
  });

  it('家長（兩個孩子）：多預設孩子與通知；通知段掛 push-settings', async () => {
    const { el, childScope } = await setup({ role: 'parent' });
    expect(headings(el)).toEqual(['帳號', '登入方式', '外觀', '預設孩子', '通知']);
    expect(el.querySelector('#notify app-push-settings')).not.toBeNull();
    expect(childScope.load).toHaveBeenCalled();
  });

  it('家長只有一個孩子：沒有預設孩子那段（沒得選）', async () => {
    const { el, childScope, fixture } = await setup({ role: 'parent' });
    childScope.children.set([KIDS[0]]);
    fixture.detectChanges();
    expect(headings(el)).not.toContain('預設孩子');
  });

  it('學生：有通知、帳號唯讀（沒有編輯鈕，寫洽櫃檯），沒有預設孩子', async () => {
    const { el } = await setup({ role: 'student' });
    expect(headings(el)).toEqual(['帳號', '登入方式', '外觀', '通知']);
    expect(el.querySelector('[data-testid="me-edit"]')).toBeNull();
    expect(el.querySelector('#account')!.textContent).toContain('資料要改，請洽補習班櫃檯。');
  });

  it('外觀只有慣用手，沒有深色選項（沒有樣式就不給選，#3024）', async () => {
    const { el } = await setup();
    expect(el.querySelector('#appearance')!.textContent).not.toContain('深');
    expect(
      [...el.querySelectorAll<HTMLInputElement>('input[name="me-hand"]')].map((i) => i.value),
    ).toEqual(['right', 'left']);
  });
});

// #3033 擁有者 12-12 桌機截圖：桌機切慣用手出現底部灰塊、頁首被切。桌機沒有東西跟著換邊，不給選
describe('MeSettingsPage —— 慣用手只在觸控裝置', () => {
  it.each(['admin', 'parent'] as const)(
    '桌機（%s）：沒有「外觀」那段、沒有慣用手選項',
    async (role) => {
      const { el } = await setup({ role, handheld: false });
      expect(headings(el)).not.toContain('外觀');
      expect(el.querySelector('#appearance')).toBeNull();
      expect(el.querySelector('input[name="me-hand"]')).toBeNull();
    },
  );

  it('滑鼠為主但有觸控點（navigator.maxTouchPoints > 0）也算觸控裝置', async () => {
    vi.stubGlobal('navigator', { ...navigator, maxTouchPoints: 5 });
    const { el } = await setup({ handheld: false });
    expect(el.querySelector('input[name="me-hand"]')).not.toBeNull();
  });

  it('手機：慣用手的 radio 包在有定位的 label 裡（sr-only 是 absolute，不能跳出 main 的捲動容器撐高整頁）', async () => {
    const { el } = await setup();
    for (const input of el.querySelectorAll<HTMLInputElement>('input[name="me-hand"]')) {
      expect(input.classList).toContain('sr-only');
      expect(input.parentElement!.tagName).toBe('LABEL');
      expect(input.parentElement!.classList).toContain('relative');
    }
  });
});

describe('MeSettingsPage —— 慣用手、預設分校、預設孩子', () => {
  it('慣用手預設右手；點左手 → 整份 PUT（帶著其他設定），成功 toast「已儲存」', async () => {
    const { el, http, add, fixture } = await setup({ settings: { defaultCampusId: 'c-2' } });
    const [right, left] = el.querySelectorAll<HTMLInputElement>('input[name="me-hand"]');
    expect(right.checked).toBe(true);
    left.click();
    const req = http.expectOne((r) => r.method === 'PUT' && r.url.endsWith('/api/me/settings'));
    expect(req.request.body).toEqual({ defaultCampusId: 'c-2', hand: 'left' });
    req.flush(req.request.body);
    fixture.detectChanges();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '已儲存' }));
    expect(left.checked).toBe(true);
  });

  it('存不進去：寫「沒有存成功」，選項回到原值', async () => {
    const { el, http, fixture } = await setup({ settings: { hand: 'right' } });
    const [right, left] = el.querySelectorAll<HTMLInputElement>('input[name="me-hand"]');
    left.click();
    fixture.detectChanges(); // 瀏覽器裡 zone 在 click 後會跑一次：畫面先顯示「左手」
    http.expectOne((r) => r.method === 'PUT').flush({}, { status: 500, statusText: 'boom' });
    fixture.detectChanges();
    expect(el.querySelector('[role="alert"]')!.textContent).toContain('沒有存成功，請再試一次');
    expect(right.checked).toBe(true);
    expect(left.checked).toBe(false);
  });

  it('預設分校：選項是「上次看的那間」＋各分校；選了存 id、選回第一項存 null', async () => {
    const { el, http, fixture } = await setup({ settings: { defaultCampusId: 'c-1' } });
    const select = el.querySelector<HTMLSelectElement>('[data-testid="me-default-campus"]')!;
    expect([...select.options].map((o) => o.textContent!.trim())).toEqual([
      '上次看的那間',
      '文山旗艦校',
      '景美分校',
    ]);
    expect(select.value).toBe('c-1');
    select.value = '';
    select.dispatchEvent(new Event('change'));
    const req = http.expectOne((r) => r.method === 'PUT');
    expect(req.request.body).toEqual({ defaultCampusId: null });
    req.flush(req.request.body);
    fixture.detectChanges();
  });

  it('預設孩子：選了存孩子 id', async () => {
    const { el, http } = await setup({ role: 'parent' });
    const select = el.querySelector<HTMLSelectElement>('[data-testid="me-default-child"]')!;
    expect([...select.options].map((o) => o.textContent!.trim())).toEqual([
      '有帳單逾期或今天有課的先看',
      '王小明',
      '王小美',
    ]);
    select.value = 'k-2';
    select.dispatchEvent(new Event('change'));
    expect(http.expectOne((r) => r.method === 'PUT').request.body).toEqual({
      defaultChildId: 'k-2',
    });
  });
});

describe('MeSettingsPage —— 帳號：編輯→一顆儲存（原帳號設定對話框，#2396）', () => {
  async function editing(o: Opts) {
    const s = await setup(o);
    s.el.querySelector<HTMLButtonElement>('[data-testid="me-edit"]')!.click();
    await settle(s.fixture);
    return s;
  }

  it('平常是唯讀檢視：沒有輸入框，空的寫「未填」，只有「編輯」', async () => {
    const { el } = await setup({ me: { displayName: '林主任', phone: null } });
    expect(el.querySelector('#me-name')).toBeNull();
    expect(el.querySelector('[data-testid="me-name-value"]')!.textContent!.trim()).toBe('林主任');
    expect(el.querySelector('[data-testid="me-phone-value"]')!.textContent!.trim()).toBe('未填');
    expect(buttons(el, '#account')).toEqual(['編輯']);
  });

  it('按「編輯」：欄位變輸入框、焦點到第一欄，鈕是 取消＋儲存（submit 指回表單）', async () => {
    const { el } = await editing({ me: { displayName: '林主任' } });
    expect(el.querySelector<HTMLInputElement>('#me-name')!.value).toBe('林主任');
    expect(document.activeElement?.id).toBe('me-name');
    expect(buttons(el, '#account')).toEqual(['取消', '儲存']);
    const save = el.querySelector<HTMLButtonElement>('[data-testid="me-save"]')!;
    expect(save.type).toBe('submit');
    expect(save.getAttribute('form')).toBe('me-account-form');
  });

  it('只送改過的欄位、一次 PATCH；成功 toast「已儲存」回到檢視', async () => {
    const { fixture, http, el, add } = await editing({
      me: { displayName: '林主任', phone: '0911' },
    });
    ci(fixture)['phone'] = ' 0922 ';
    submit(el);
    submit(el); // 送出中再按一次不會重送
    const reqs = http.match((r) => r.method === 'PATCH' && r.url.endsWith('/api/me'));
    expect(reqs).toHaveLength(1);
    expect(reqs[0].request.body).toEqual({ phone: '0922' });
    reqs[0].flush({});
    fixture.detectChanges();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '已儲存' }));
    expect(buttons(el, '#account')).toEqual(['編輯']);
  });

  it('沒改任何東西按儲存：不打 API，直接回到檢視', async () => {
    const { fixture, http, el } = await editing({ me: { displayName: '林主任' } });
    submit(el);
    http.expectNone((r) => r.method === 'PATCH');
    fixture.detectChanges();
    expect(buttons(el, '#account')).toEqual(['編輯']);
  });

  it('取消：改到一半的值丟掉，回到上次存好的', async () => {
    const { fixture, el } = await editing({ me: { displayName: '林主任' } });
    ci(fixture)['displayName'] = '亂打的';
    [...el.querySelectorAll<HTMLButtonElement>('#account button')]
      .find((b) => b.textContent!.includes('取消'))!
      .click();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="me-name-value"]')!.textContent!.trim()).toBe('林主任');
  });

  it('顯示名稱清空：不送，寫「顯示名稱不能空白」', async () => {
    const { fixture, http, el } = await editing({ me: { displayName: '林主任' } });
    ci(fixture)['displayName'] = '  ';
    submit(el);
    fixture.detectChanges();
    http.expectNone((r) => r.method === 'PATCH');
    expect(el.querySelector('#account [role="alert"]')!.textContent).toContain('顯示名稱不能空白');
  });

  it('改了 Email：先確認；確認後送一次，Email 跟其他改過的欄位一起', async () => {
    const { fixture, http, el } = await editing({
      me: { displayName: '林主任', email: 'a@x.tw', phone: '0911' },
    });
    const open = confirmSpy(fixture, true);
    ci(fixture)['email'] = 'b@x.tw';
    ci(fixture)['phone'] = '0922';
    submit(el);
    expect(open).toHaveBeenCalledTimes(1);
    const reqs = http.match((r) => r.method === 'PATCH');
    expect(reqs).toHaveLength(1);
    expect(reqs[0].request.body).toEqual({ email: 'b@x.tw', phone: '0922' });
  });

  it('改了 Email 但在確認時取消：不送任何東西，留在編輯', async () => {
    const { fixture, http, el } = await editing({ me: { displayName: '林主任', email: 'a@x.tw' } });
    confirmSpy(fixture, false);
    ci(fixture)['email'] = 'b@x.tw';
    submit(el);
    http.expectNone((r) => r.method === 'PATCH');
    fixture.detectChanges();
    expect(buttons(el, '#account')).toEqual(['取消', '儲存']);
  });

  it('Email 被別人用了：寫「此 Email 已被使用」', async () => {
    const { fixture, http, el } = await editing({ me: { displayName: '林主任', email: 'a@x.tw' } });
    confirmSpy(fixture, true);
    ci(fixture)['email'] = 'b@x.tw';
    submit(el);
    http
      .expectOne((r) => r.method === 'PATCH')
      .flush({ code: 'EMAIL_ALREADY_IN_USE' }, { status: 409, statusText: 'Conflict' });
    fixture.detectChanges();
    expect(el.querySelector('#account [role="alert"]')!.textContent).toContain('此 Email 已被使用');
  });

  it('生日：帶出 yyyy-MM-dd；清空送 null', async () => {
    const { fixture, http, el } = await editing({
      me: { displayName: '林主任', birthday: '1990-05-01T00:00:00Z' },
    });
    expect(el.querySelector<HTMLInputElement>('#me-birthday')!.value).toBe('1990-05-01');
    ci(fixture)['birthday'] = '';
    submit(el);
    expect(http.expectOne((r) => r.method === 'PATCH').request.body).toEqual({ birthday: null });
  });

  it('對外暱稱只給人員身分；純家長沒有這欄', async () => {
    const staff = await setup({ role: 'teacher', me: { nickname: '王老師' } });
    expect(staff.el.querySelector('[data-testid="me-nickname-value"]')!.textContent!.trim()).toBe(
      '王老師',
    );
    TestBed.resetTestingModule();
    const parent = await setup({ role: 'parent' });
    expect(parent.el.querySelector('[data-testid="me-nickname-value"]')).toBeNull();
  });
});

describe('MeSettingsPage —— 登入方式（#1842 G-3）', () => {
  afterEach(() => vi.unstubAllGlobals());

  const rows = (el: HTMLElement) =>
    [...el.querySelectorAll('#login li')].map((li) => li.textContent!.replace(/\s+/g, ''));
  const button = (el: HTMLElement, label: string) =>
    [...el.querySelectorAll<HTMLButtonElement>('#login button')].find((b) =>
      b.textContent?.includes(label),
    );

  it('只綁一個：寫已綁定、沒有解除鍵，並說至少要留一個', async () => {
    const { el } = await setup({ providers: ['line', 'google'], linked: ['line'] });
    expect(rows(el)).toEqual(['LINE已綁定', 'Google綁定Google']);
    expect(button(el, '解除綁定')).toBeUndefined();
    expect(el.textContent).toContain('至少要留一個登入方式。');
  });

  it('綁兩個：每列都有解除鍵；解除先確認，確認後 unlinkProvider 並重讀', async () => {
    const { el, fixture, auth } = await setup({
      providers: ['line', 'google'],
      linked: ['line', 'google'],
    });
    expect(rows(el)).toEqual(['LINE已綁定解除綁定', 'Google已綁定解除綁定']);
    const open = confirmSpy(fixture, true);
    el.querySelectorAll<HTMLElement>('#login li')[1].querySelector('button')!.click();
    await fixture.whenStable();
    expect(open).toHaveBeenCalledOnce();
    expect(auth.unlinkProvider).toHaveBeenCalledWith('google');
    expect(auth.linkedProviders).toHaveBeenCalledTimes(2);
  });

  it('沒綁的按「綁定」走 linkProvider', async () => {
    const { el, auth } = await setup({ providers: ['line', 'google'], linked: ['line'] });
    button(el, '綁定 Google')!.click();
    expect(auth.linkProvider).toHaveBeenCalledWith('google');
  });

  it('LINE 內建瀏覽器：沒綁的 Google 是提示，不給綁定鍵', async () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      userAgent: 'Mozilla/5.0 (iPhone) Safari Line/14.17.0',
    });
    const { el } = await setup({ providers: ['line', 'google'], linked: ['line'] });
    expect(button(el, '綁定 Google')).toBeUndefined();
    expect(el.querySelector('#login')!.textContent).toContain('請用 Safari 或 Chrome 打開');
  });

  it('部署沒設任何登入方式：寫「登入還沒開放」，沒有任何列', async () => {
    const { el } = await setup({ providers: [] });
    expect(el.querySelector('#login')!.textContent).toContain('登入還沒開放，請洽補習班櫃檯。');
    expect(rows(el)).toEqual([]);
  });

  it('讀不到已綁清單：說讀不到，不給綁定／解除', async () => {
    const { el } = await setup({ providers: ['line', 'google'], linked: null });
    expect(el.textContent).toContain('讀不到登入方式');
    expect(button(el, '綁定')).toBeUndefined();
  });
});
