import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { ActivatedRoute, provideRouter, Router } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { AuthService } from '@core/auth.service';
import { AuthProvidersService } from '@core/auth-providers.service';

import { LinkLineComponent } from './link-line.component';

interface Harness {
  link: (provider: 'line' | 'google') => Promise<void>;
  skip: () => void;
  submitting: () => string | null;
  error: () => string | null;
}

function setup(
  linkResult: string | null | Error,
  roles: string[] = ['parent'],
  providers: ('line' | 'google')[] = ['line'],
  query: [string, string][] = [],
  /** 'pending'＝綁定清單一直沒回來 */
  linked: string[] | null | 'pending' = null,
) {
  const auth = {
    roles: () => roles,
    user: signal<{ id: string; name?: string } | null>({ id: 'u1', name: '王小明' }),
    profile: signal<{ display_name: string } | null>(null),
    navigateToRoleShell: vi.fn(),
    linkProvider: vi.fn(() =>
      linkResult instanceof Error ? Promise.reject(linkResult) : Promise.resolve(linkResult),
    ),
    linkedProviders: vi.fn(() =>
      linked === 'pending' ? new Promise<never>(() => undefined) : Promise.resolve(linked),
    ),
    linkLineInline: vi.fn(() =>
      linkResult instanceof Error ? Promise.reject(linkResult) : Promise.resolve(linkResult),
    ),
  };

  TestBed.configureTestingModule({
    imports: [LinkLineComponent],
    providers: [
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: AuthService, useValue: auth },
      { provide: AuthProvidersService, useValue: { providers: signal(providers) } },
      { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: new Map(query) } } },
    ],
  });

  const fixture: ComponentFixture<LinkLineComponent> = TestBed.createComponent(LinkLineComponent);
  return { fixture, auth, c: fixture.componentInstance as unknown as Harness };
}

describe('LinkLineComponent', () => {
  // #1127：機台是平板不是人，沒有 LINE 可綁 —— 一次性連結兌換完直接進打卡頁
  it('純掃碼機台帳號：不問綁 LINE，直接進打卡頁', () => {
    const { auth } = setup(null, ['kiosk']);
    expect(auth.navigateToRoleShell).toHaveBeenCalledWith('kiosk');
  });

  it('一般帳號照舊停在綁定頁', () => {
    const { auth } = setup(null, ['parent']);
    expect(auth.navigateToRoleShell).not.toHaveBeenCalled();
  });

  it('按下綁定會把使用者交給 LINE', async () => {
    const { auth, c } = setup(null);

    await c.link('line');

    expect(auth.linkProvider).toHaveBeenCalledWith('line', null);
  });

  it('失敗時顯示訊息並解鎖', async () => {
    const { c } = setup('綁定失敗');

    await c.link('line');

    expect(c.error()).toBe('綁定失敗');
    expect(c.submitting()).toBeNull();
  });

  it('丟例外時也要解鎖', async () => {
    const { c } = setup(new Error('offline'));

    await c.link('line');

    expect(c.submitting()).toBeNull();
    expect(c.error()).toBeTruthy();
  });

  // 破窗進來的人（供應商幫客戶處理問題）不會想把自己的 LINE 綁上客戶的帳號
  it('「先進入系統」直接進系統，不強迫綁定', () => {
    const { fixture, c } = setup(null);
    const router = TestBed.inject(Router);
    const spy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    fixture.detectChanges();

    c.skip();

    expect(spy).toHaveBeenCalledWith(['/select-role'], { queryParams: {} });
  });
});

/** #1842：依部署掛了哪些畫「綁定 ○○」；路由維持 /link-line（舊連結不能落空） */
describe('LinkLineComponent × 登入方式清單', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** 等綁定清單回來（`linkedProviders`）再看畫面 */
  const view = async (fixture: ComponentFixture<LinkLineComponent>) => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return {
      el,
      title: el.querySelector('h1')?.textContent?.trim(),
      buttons: [...el.querySelectorAll('button')].map((b) => b.textContent?.trim()),
    };
  };

  // 擁有者 12-04 實機：以為還沒登入，按「稍後再說」卻進了系統 —— 頁面要先說「你已經登入了」
  it('標題下第一句：叫名字、說已經登入了、綁了以後用 LINE 直接登入', async () => {
    const { el } = await view(setup(null).fixture);
    expect(el.querySelector('header + p')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '王小明，你已經登入了。綁定 LINE 之後，以後用 LINE 就能直接登入，不必再向櫃檯索取連結。',
    );
  });

  it('標題上方沒有「最後一步」小字（擁有者 12-04）', async () => {
    const { el } = await view(setup(null).fixture);
    expect(el.textContent).not.toContain('最後一步');
  });

  it('帳號沒有名字（ba_user.name 空）：改叫 profile 的顯示名', async () => {
    const { fixture, auth } = setup(null);
    auth.user.set({ id: 'u1' });
    auth.profile.set({ display_name: '陳美玲' });
    const { el } = await view(fixture);
    expect(el.querySelector('header + p')?.textContent?.trim()).toMatch(/^陳美玲，你已經登入了。/);
  });

  it('沒有名字：照樣說已經登入了，不留空的稱呼', async () => {
    const { fixture, auth } = setup(null);
    auth.user.set({ id: 'u1' });
    const { el } = await view(fixture);
    expect(el.querySelector('header + p')?.textContent?.trim()).toMatch(/^你已經登入了。/);
  });

  // #2924 S12：自架沒設登入方式時，原本句子空掉成「綁定 之後，以後用 就能直接登入」
  it('部署沒有任何登入方式：不出綁定鈕、不出空句子，說下次找櫃檯索取連結', async () => {
    const { title, buttons, el } = await view(setup(null, ['parent'], []).fixture);
    expect(title).toBe('已經登入');
    expect(buttons).toEqual(['進入系統']);
    expect(el.querySelector('header + p')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '王小明，你已經登入了。下次要登入，請再向補習班櫃檯索取連結。',
    );
  });

  it('只有 LINE：標題只寫「綁定」（擁有者 12-04）', async () => {
    const { title, buttons } = await view(setup(null).fixture);
    expect(title).toBe('綁定');
    expect(buttons).toEqual(['綁定 LINE 帳號', '先進入系統']);
  });

  it('兩個都有：每家一顆，按 Google 綁 Google', async () => {
    const { fixture, auth } = setup(null, ['parent'], ['line', 'google']);
    const { title, buttons, el } = await view(fixture);
    expect(title).toBe('綁定');
    expect(buttons).toEqual(['綁定 LINE 帳號', '綁定 Google 帳號', '先進入系統']);
    expect(el.textContent).toContain('以後用 LINE 或 Google 就能直接登入');

    [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('Google'))!.click();
    expect(auth.linkProvider).toHaveBeenCalledWith('google', null);
  });

  // 擁有者 12-04：連結在兌換前就被 /join 送出 LINE，這裡不會在 LINE 裡打開 —— 不另畫 LINE 內版本
  it('LINE 的 UA 也照一般畫法：兩顆綁定鈕都在', async () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      userAgent: 'Mozilla/5.0 (iPhone) Safari Line/14.17.0',
    });
    const { buttons, el } = await view(setup(null, ['parent'], ['line', 'google']).fixture);
    expect(buttons).toEqual(['綁定 LINE 帳號', '綁定 Google 帳號', '先進入系統']);
    expect(el.textContent).not.toContain('請用手機的瀏覽器打開');
  });

  it('綁定失敗被導回來（?error=&provider=google）：說清楚是哪一家、為什麼', () => {
    const { c } = setup(
      null,
      ['parent'],
      ['line', 'google'],
      [
        ['error', 'account_already_linked_to_different_user'],
        ['provider', 'google'],
      ],
    );
    expect(c.error()).toContain('這個 Google 帳號已經綁定在別的帳號上了');
  });
});

// #2735 H：推播點進來、第一次登入走綁定 —— 綁完或「先進入系統」都帶著原網址去 /select-role
describe('LinkLineComponent × returnUrl（#2735 H）', () => {
  it('綁定：returnUrl 交給 linkProvider（進 callbackURL）', async () => {
    const { c, auth } = setup(null, ['parent'], ['line'], [['returnUrl', '/parent/payments']]);
    await c.link('line');

    expect(auth.linkProvider).toHaveBeenCalledWith('line', '/parent/payments');
  });

  it('先進入系統：帶著 returnUrl 去選身分', () => {
    const { c } = setup(null, ['parent'], ['line'], [['returnUrl', '/parent/payments']]);
    const spy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    c.skip();

    expect(spy).toHaveBeenCalledWith(['/select-role'], {
      queryParams: { returnUrl: '/parent/payments' },
    });
  });

  it('站外的 returnUrl 當沒有', async () => {
    const { c, auth } = setup(null, ['parent'], ['line'], [['returnUrl', '//evil.example']]);
    await c.link('line');

    expect(auth.linkProvider).toHaveBeenCalledWith('line', null);
  });
});

/**
 * iOS 主畫面 App 綁 LINE 走 linkLineInline（#2063），其餘照舊。
 * **LINE 內建瀏覽器不走 inline**（擁有者 12-04 二次實機）：留在視窗裡 LINE 要帳密＋顯示在 LINE App 的驗證碼，
 * 人在 LINE 的瀏覽器裡看不到。連結改在兌換前就由 /join 送出 LINE（join.util.ts）。
 */
describe('LinkLineComponent × 留在同一個視窗綁 LINE', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (navigator as unknown as Record<string, unknown>)['standalone'];
  });
  const inLine = () =>
    vi.stubGlobal('navigator', {
      ...navigator,
      userAgent: 'Mozilla/5.0 (iPhone) Safari Line/14.17.0',
    });
  const standalone = () =>
    Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });

  it('LINE 內建瀏覽器：綁 LINE 走一般 linkProvider，不走 inline', async () => {
    inLine();
    const { auth, c } = setup(null, ['staff'], ['line'], [['returnUrl', '/admin']]);
    await c.link('line');
    expect(auth.linkProvider).toHaveBeenCalledWith('line', '/admin');
    expect(auth.linkLineInline).not.toHaveBeenCalled();
  });

  it('iOS 主畫面 App：綁 LINE 走 linkLineInline', async () => {
    standalone();
    const { auth, c } = setup(null);
    await c.link('line');
    expect(auth.linkLineInline).toHaveBeenCalledWith(null);
    expect(auth.linkProvider).not.toHaveBeenCalled();
  });

  it('一般瀏覽器：照舊 linkProvider', async () => {
    const { auth, c } = setup(null);
    await c.link('line');
    expect(auth.linkProvider).toHaveBeenCalledWith('line', null);
    expect(auth.linkLineInline).not.toHaveBeenCalled();
  });

  it('iOS 主畫面 App 綁 Google：照舊 linkProvider（disable_auto_login 是 LINE 的參數）', async () => {
    standalone();
    const { auth, c } = setup(null, ['parent'], ['line', 'google']);
    await c.link('google');
    expect(auth.linkProvider).toHaveBeenCalledWith('google', null);
    expect(auth.linkLineInline).not.toHaveBeenCalled();
  });

  it('inline 發起失敗：顯示同一句「綁定 LINE 失敗」並解鎖', async () => {
    standalone();
    const { c } = setup('綁定 LINE 失敗，請稍後再試');
    await c.link('line');
    expect(c.error()).toBe('綁定 LINE 失敗，請稍後再試');
    expect(c.submitting()).toBeNull();
  });
});

/** 擁有者 12-04 實機：已綁 LINE 的人落到這裡仍看到「綁定 LINE 帳號」，再按會重綁 */
describe('LinkLineComponent × 已經綁了什麼', () => {
  const render = async (providers: ('line' | 'google')[], linked: string[] | null | 'pending') => {
    const { fixture } = setup(null, ['parent'], providers, [], linked);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return {
      el,
      title: el.querySelector('h1')?.textContent?.trim(),
      buttons: [...el.querySelectorAll('button')].map((b) => b.textContent?.trim()),
      linkedLines: [...el.querySelectorAll('[data-testid="link-line-linked"]')].map((p) =>
        p.textContent?.trim(),
      ),
    };
  };

  it('已綁 LINE、還有 Google 可綁：LINE 不給鈕、一行已綁定；Google 照常', async () => {
    const { title, buttons, linkedLines } = await render(['line', 'google'], ['line']);
    expect(title).toBe('綁定');
    expect(buttons).toEqual(['綁定 Google 帳號', '先進入系統']);
    expect(linkedLines).toEqual(['LINE 已綁定，以後用 LINE 就能直接登入']);
  });

  it('可用的都綁了：整頁「都綁好了」＋「進入系統」，按了去選身分', async () => {
    const { title, buttons, el } = await render(['line'], ['line', 'credential']);
    expect(title).toBe('都綁好了');
    expect(buttons).toEqual(['進入系統']);
    // 全綁那面也先說已經登入了（擁有者 12-04）
    expect(el.querySelector('[data-testid="link-line-all-linked"]')?.textContent?.trim()).toBe(
      '王小明，你已經登入了。以後用 LINE 就能直接登入。',
    );
    const spy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    el.querySelector('button')!.click();
    expect(spy).toHaveBeenCalledWith(['/select-role'], { queryParams: {} });
  });

  // 審核席二讀：部署沒掛任何登入方式時 every() 對空陣列是 true —— 不能因此說「都綁好了」
  it('零家 provider：不算全綁，是「已經登入」那一版、只有進入系統（#2924 S12）', async () => {
    const { title, buttons, el } = await render([], ['credential']);
    expect(title).toBe('已經登入');
    expect(buttons).toEqual(['進入系統']);
    // 零登入方式時這顆是唯一的出口（審核席 K3）：要真的點得出去
    const spy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    el.querySelector('button')!.click();
    expect(spy).toHaveBeenCalledWith(['/select-role'], { queryParams: {} });
  });

  it('綁定清單還沒回來：不出任何鈕（不先畫再換掉）', async () => {
    const { title, buttons } = await render(['line', 'google'], 'pending');
    expect(title).toBe('綁定');
    expect(buttons).toEqual([]);
  });

  it('讀不到綁定清單（null）：照舊給鈕', async () => {
    const { title, buttons, linkedLines } = await render(['line'], null);
    expect(title).toBe('綁定');
    expect(buttons).toEqual(['綁定 LINE 帳號', '先進入系統']);
    expect(linkedLines).toEqual([]);
  });
});
