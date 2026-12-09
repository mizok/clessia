import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { AuthService } from '@core/auth.service';
import { AuthProvidersService } from '@core/auth-providers.service';
import { AppVersionService } from '@core/app-version.service';

import { LoginComponent } from './login.component';
import { LoginButtonsComponent } from './login-buttons.component';

function setupWithQueryParams(params: [string, string][]) {
  TestBed.configureTestingModule({
    imports: [LoginComponent],
    providers: [
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: AuthService, useValue: { signInWith: vi.fn(() => Promise.resolve(null)) } },
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { queryParamMap: new Map(params) } },
      },
    ],
  });

  const fixture = TestBed.createComponent(LoginComponent);
  fixture.detectChanges();

  return {
    c: fixture.componentInstance as unknown as {
      error: () => string | null;
      showRegisterHint: () => boolean;
      showRetry: () => boolean;
    },
    // **看真的 DOM**：signal 對了不代表畫面上有東西。
    // 這個測試原本只斷言 signal，結果 template 裡的 @if 區塊根本沒被加進去，
    // 那條連結從來沒有渲染過，而測試一直是綠的。
    enrollLink: () => (fixture.nativeElement as HTMLElement).querySelector('.login__enroll-link'),
    registerHint: () =>
      (fixture.nativeElement as HTMLElement).querySelector('.login__register-hint'),
    retryBtn: () => (fixture.nativeElement as HTMLElement).querySelector('.login__retry-btn'),
  };
}

function setupWithQueryError(errorCode: string) {
  return setupWithQueryParams([['error', errorCode]]);
}

interface Harness {
  signIn: (provider: 'line' | 'google') => Promise<string | null>;
  submitting: () => string | null;
  error: () => string | null;
}

function setup(signInResult: string | null | Error) {
  const auth = {
    signInWith: vi.fn(() =>
      signInResult instanceof Error ? Promise.reject(signInResult) : Promise.resolve(signInResult),
    ),
  };

  TestBed.configureTestingModule({
    imports: [LoginButtonsComponent],
    providers: [
      provideRouter([]),
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: AuthService, useValue: auth },
    ],
  });

  const fixture: ComponentFixture<LoginButtonsComponent> =
    TestBed.createComponent(LoginButtonsComponent);
  return { fixture, auth, c: fixture.componentInstance as unknown as Harness };
}

describe('LoginButtonsComponent（登入鍵組）', () => {
  it('should create', () => {
    const { fixture } = setup(null);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('按下按鈕會把使用者交給 LINE', async () => {
    const { auth, c } = setup(null);

    await c.signIn('line');

    expect(auth.signInWith).toHaveBeenCalledWith('line', null);
  });

  // 導向 LINE 期間畫面要有回應，否則使用者會連按好幾次
  it('進行中會鎖住按鈕', async () => {
    const { c } = setup(null);
    const pending = c.signIn('line');

    expect(c.submitting()).toBe('line');
    await pending;
  });

  it('失敗時顯示訊息並解鎖', async () => {
    const { c } = setup('LINE 登入失敗');

    await c.signIn('line');

    expect(c.error()).toBe('LINE 登入失敗');
    expect(c.submitting()).toBeNull();
  });

  // #1718：失敗的是我們的 API（連線層），不是 LINE；而使用者實際上是重新整理之後就好了
  it('連不上伺服器（fetch 丟 TypeError）：叫人重新整理，不說「無法連線到 LINE」', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { c } = setup(new TypeError('Failed to fetch'));

    await c.signIn('line');

    expect(c.error()).toBe('連不上伺服器，請重新整理頁面後再試');
    expect(c.error()).not.toContain('LINE');
    expect(warn).toHaveBeenCalledWith('[line-login]', 'TypeError: Failed to fetch');
    warn.mockRestore();
  });

  // 計畫席：log 時不要把 token 或網址的 query 印出來
  it('記下原始錯誤時，網址的 query 遮掉', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { c } = setup(
      new Error('boom at https://api.x/api/auth/sign-in/social?state=abc&token=SECRET more'),
    );

    await c.signIn('line');

    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).not.toContain('SECRET');
    expect(logged).not.toContain('state=abc');
    expect(logged).toContain('https://api.x/api/auth/sign-in/social?…');
    warn.mockRestore();
  });

  it('舊版 chunk（將來 auth client 改 lazy 時）：亮新版提示條，不顯示業務錯誤', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { c } = setup(
      new TypeError('Failed to fetch dynamically imported module: https://x/chunk-A.js'),
    );

    await c.signIn('line');

    expect(TestBed.inject(AppVersionService).isStale()).toBe(true);
    expect(c.error()).toBeNull();
    expect(c.submitting()).toBeNull();
    vi.restoreAllMocks();
  });

  // 例外沒被接住的話按鈕會永遠卡在「登入中」
  it('丟例外時也要解鎖，不能卡在登入中', async () => {
    const { c } = setup(new Error('network down'));

    await c.signIn('line');

    expect(c.submitting()).toBeNull();
    expect(c.error()).toBeTruthy();
  });
});

// OAuth 失敗是被導回來時寫在網址上的。純函式對了不代表接上了 ——
// #19 的 CORS 事故就是「函式寫對但沒接上」。
describe('LoginComponent 讀網址上的 OAuth 錯誤', () => {
  /**
   * #694：原本這裡是一條「還沒報名？前往報名」→ `/enrollment`。
   *
   * **而 `/enrollment` 是純佔位殼**（模板 9 行、`<main>` 內零互動元素，
   * PR #692 逐頁量過）—— 被擋在門外的家長，唯一的出路是一扇畫在牆上的門。
   *
   * 使用者裁定：**連結拿掉，換成一句「請洽補習班櫃檯登記」。**
   *
   * 這不是冗贅：既有的錯誤訊息覆蓋的是「**已經**報名」那半
   * （「如果你已經報名，請向補習班索取專屬連結」），
   * **而被拿掉的連結服務的是「還沒報名」那半** —— 新句子補的正是那一半。
   */
  it('未登記的帳號會顯示訊息，並改用「請洽補習班櫃檯登記」而不是連到空殼頁', () => {
    const { c, enrollLink, registerHint } = setupWithQueryError('signup_disabled');

    expect(c.error()).toContain('還沒有被登記');
    // 連結必須消失 —— 它指向的那一頁什麼都做不了
    expect(enrollLink()).toBeNull();
    expect(registerHint()?.textContent).toContain('請洽補習班櫃檯登記');
  });

  /**
   * **反向對照**：那句話是條件式的，不是每次都印。
   * 只有「這個 LINE 帳號還沒被登記」才需要它；
   * 使用者自己取消（`access_denied`）或別的失敗印出來只會是噪音。
   */
  it('其他錯誤時不出現那句話（也仍然沒有報名連結）', () => {
    const { c, enrollLink, registerHint } = setupWithQueryError('state_mismatch');

    expect(c.error()).toBeTruthy();
    expect(enrollLink()).toBeNull();
    expect(registerHint()).toBeNull();
  });
});

// guard 判斷 /api/me 是暫時性錯誤（5xx、斷線）而非真的未登入時，帶
// ?reason=connection-error 導來這裡（見 auth.guard.ts）。這不是「登入失敗」，
// 訊息跟一般未登入不同，且要給重試按鈕 —— 這是本次事故裡「登入頁沒有任何
// 說明」最傷的部分。
describe('LoginComponent 讀網址上的連線異常標記', () => {
  it('顯示連線異常訊息，且畫面上真的出現重試按鈕', () => {
    const { c, retryBtn } = setupWithQueryParams([['reason', 'connection-error']]);

    expect(c.error()).toContain('連線異常');
    expect(c.showRetry()).toBe(true);
    expect(retryBtn()).not.toBeNull();
  });

  // #2924 S4：帳號被停用的人下一次換頁回到這裡，要說為什麼，且不是給「重試」
  it('reason=account-disabled：說帳號已停用、找補習班櫃檯，沒有重試按鈕', () => {
    const { c, retryBtn } = setupWithQueryParams([['reason', 'account-disabled']]);

    expect(c.error()).toBe('這個帳號已停用。需要再使用請聯絡補習班櫃檯。');
    expect(retryBtn()).toBeNull();
  });

  it('一般進站（沒有任何 query）不顯示重試按鈕', () => {
    const { c, retryBtn } = setupWithQueryParams([]);

    expect(c.showRetry()).toBe(false);
    expect(retryBtn()).toBeNull();
  });
});

/** #2027 iOS 主畫面 PWA：進頁、回前景都去換交接；還在等就提示回 Safari 完成；失效就請他重按 */
/**
 * #2063（使用者 10-28 iPhone 實測後裁定）：iOS 主畫面 App 的 LINE 登入整段留在 App 裡
 * （`signInWithLineInline`：不跳 LINE App，發起與回呼同一個視窗）。其他平台照舊。
 * 原本的號碼交接（#2027）前端整段拿掉了。
 */
describe('LoginButtonsComponent × iOS 主畫面 App', () => {
  afterEach(() => {
    delete (navigator as unknown as Record<string, unknown>)['standalone'];
  });

  async function pressWith(standalone: boolean, provider: 'line' | 'google' = 'line') {
    if (standalone)
      Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
    const signInWith = vi.fn(async () => null);
    const signInWithLineInline = vi.fn(async () => null);
    TestBed.configureTestingModule({
      imports: [LoginButtonsComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthService, useValue: { signInWith, signInWithLineInline } },
      ],
    });
    const fixture = TestBed.createComponent(LoginButtonsComponent);
    fixture.detectChanges();
    await (fixture.componentInstance as unknown as { signIn: (p: string) => Promise<void> }).signIn(
      provider,
    );
    fixture.detectChanges();
    return { el: fixture.nativeElement as HTMLElement, signInWith, signInWithLineInline };
  }

  it('iOS 主畫面 App：LINE 鍵走 signInWithLineInline（留在 App 裡）', async () => {
    const { signInWith, signInWithLineInline } = await pressWith(true);
    expect(signInWithLineInline).toHaveBeenCalledTimes(1);
    expect(signInWith).not.toHaveBeenCalled();
  });

  it('其他平台（含 Android 的 PWA）：照舊 signInWith', async () => {
    const { signInWith, signInWithLineInline } = await pressWith(false);
    expect(signInWith).toHaveBeenCalledExactlyOnceWith('line', null);
    expect(signInWithLineInline).not.toHaveBeenCalled();
  });

  // #1842：Google 不會被 iOS 交給別的 App，一般流程就是同一個視窗；disable_auto_login 是 LINE 的參數
  it('iOS 主畫面 App 的 Google：走一般 signInWith，不走 LINE 的 inline', async () => {
    const { signInWith, signInWithLineInline } = await pressWith(true, 'google');
    expect(signInWith).toHaveBeenCalledExactlyOnceWith('google', null);
    expect(signInWithLineInline).not.toHaveBeenCalled();
  });

  it('沒有號碼交接、也沒有實驗入口的痕跡', async () => {
    const { el } = await pressWith(true);
    for (const id of [
      'handoff-code',
      'handoff-start-link',
      'handoff-fallback',
      'line-inline-experiment',
    ]) {
      expect(el.querySelector(`[data-testid="${id}"]`), id).toBeNull();
    }
  });
});

/** #1842：要畫哪幾顆由 /api/auth-providers 決定；這裡直接給清單 */
describe('LoginComponent × 登入方式清單', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function render(providers: ('line' | 'google')[], query: [string, string][] = []) {
    const signInWith = vi.fn(async () => null);
    TestBed.configureTestingModule({
      imports: [LoginComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthService, useValue: { signInWith } },
        { provide: AuthProvidersService, useValue: { providers: signal(providers) } },
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: new Map(query) } } },
      ],
    });
    const fixture = TestBed.createComponent(LoginComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const buttons = () =>
      [...el.querySelectorAll('button')].map((b) => b.textContent?.trim()).filter(Boolean);
    return { el, buttons, signInWith, text: () => el.textContent ?? '' };
  }

  describe('LINE 內建瀏覽器（#2651 N-18）', () => {
    const LINE_UA =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.5.0';
    afterEach(() => {
      vi.restoreAllMocks();
      history.replaceState(null, '', '/');
    });

    it('Google 位置換成可按的出口：帶 openExternalBrowser=1、保留原本的 query；下面一行手動備援', () => {
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(LINE_UA);
      history.replaceState(null, '', '/login?redirect=%2Fparent');
      const { el, buttons, text } = render(['line', 'google']);
      expect(buttons()).toEqual(['使用 LINE 登入']);
      const out = el.querySelector<HTMLAnchorElement>('a.login__google-in-line')!;
      expect(out.textContent?.trim()).toBe('用瀏覽器開啟，再用 Google 登入');
      const url = new URL(out.href);
      expect(url.pathname).toBe('/login');
      expect(url.searchParams.get('redirect')).toBe('/parent');
      expect(url.searchParams.get('openExternalBrowser')).toBe('1');
      expect(text()).toContain('沒有跳出去的話：點右上角 ⋯，選「用預設瀏覽器開啟」。');
      expect(text()).not.toContain('請用 Safari 或 Chrome');
    });

    it('不是 LINE：沒有那個出口，照常是 Google 鍵', () => {
      const { el, buttons } = render(['line', 'google']);
      expect(el.querySelector('a.login__google-in-line')).toBeNull();
      expect(buttons()).toContain('使用 Google 帳戶登入');
    });
  });

  it('只有 LINE：只有 LINE 鍵、字樣跟以前一樣', () => {
    const { buttons, text } = render(['line']);
    expect(buttons()).toEqual(['使用 LINE 登入']);
    // 「用 LINE 登入，不需要記密碼。」拿掉（使用者 11-03，R5）
    expect(text()).not.toContain('不需要記密碼');
    // 只有一顆時不用提醒「哪一個」
    expect(text()).not.toContain('請用你當初綁定的那一個登入');
    expect(text()).not.toContain('Google');
  });

  // 擁有者 12-04 iPhone 覆決 12-01 裁定 B：LINE 的深綠框一開面板就是一圈綠，被當成「被選中」。兩顆同一個框，品牌由圖示扛
  it('兩個都有：LINE 與 Google 同一個框（成對），沒有哪一顆像被選中', async () => {
    const { el } = render(['line', 'google']);
    const [line, google] = [...el.querySelectorAll('button')].filter((b) =>
      /使用 (LINE|Google)/.test(b.textContent ?? ''),
    );
    expect(line.textContent).toContain('使用 LINE 登入');
    expect(google.textContent).toContain('使用 Google 帳戶登入');
    expect(line.className).toBe(google.className);
  });

  it('兩個都有：LINE 在上、Google 在下，字樣不點名漏掉的', async () => {
    const { buttons, text, el, signInWith } = render(['line', 'google']);
    expect(buttons()).toEqual(['使用 LINE 登入', '使用 Google 帳戶登入']);
    expect(text()).not.toContain('不需要記密碼');

    [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('Google'))!.click();
    expect(signInWith).toHaveBeenCalledWith('google', null);
  });

  // 12-05 擁有者：說明收進標題旁的 ⓘ（login-help-proposal）；標題下、鍵下的說明段落與分隔線全拿掉
  describe('ⓘ 說明', () => {
    it('標題下與按鈕下的說明段落都不在 DOM', () => {
      const { el, text } = render(['line', 'google']);
      for (const cls of [
        '.login__route',
        '.login__first-time',
        '.login__which',
        '.login__staff-hint',
      ])
        expect(el.querySelector(cls)).toBeNull();
      expect(text()).not.toContain('家長第一次使用：先點');
      expect(text()).not.toContain('老師、行政第一次使用：請向管理者索取專屬連結。');
    });

    // 擁有者 12-08：標題下小副標「請選擇登入方式」，再一條分隔線，才是登入鍵
    it('標題下是副標「請選擇登入方式」、接一條分隔線，分隔線在登入鍵之前', () => {
      const { el } = render(['line', 'google']);
      const sub = el.querySelector('[data-testid="login-subtitle"]')!;
      expect(sub.textContent!.trim()).toBe('請選擇登入方式');
      const hr = el.querySelectorAll('hr');
      expect(hr).toHaveLength(1);
      expect(sub.nextElementSibling).toBe(hr[0]);
      const buttons = el.querySelector('app-login-buttons')!;
      expect(
        hr[0]!.compareDocumentPosition(buttons) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it('ⓘ 是小的灰底圓形白字「i」（擁有者 12-08）', () => {
      const { el } = render(['line', 'google']);
      const dot = el.querySelector('[data-testid="login-info"] [data-part="info-dot"]')!;
      expect([...dot.classList]).toEqual(
        expect.arrayContaining(['rounded-full', 'bg-zinc-500', 'text-white']),
      );
      expect(dot.querySelector('.pi-info')).not.toBeNull();
    });

    it('標題旁有 ⓘ 鈕：aria-label「第一次使用？」、可點區 44px、指向說明卡', () => {
      const { el } = render(['line', 'google']);
      const info = el.querySelector<HTMLButtonElement>('[data-testid="login-info"]')!;
      expect(info.getAttribute('aria-label')).toBe('第一次使用？');
      expect(info.classList).toContain('size-11');
      expect(info.getAttribute('popovertarget')).toBe('login-first-time');
      const h1 = el.querySelector('h1')!;
      expect(h1.parentElement!.contains(info)).toBe(true); // 跟「登入」標題同一列
    });

    it('說明卡文字：兩行，三句合成兩行', () => {
      const { el } = render(['line']);
      const pop = el.querySelector('[data-testid="login-info-popover"]')!;
      const lines = [...pop.querySelectorAll('p')].map((p) => p.textContent!.replace(/\s+/g, ''));
      expect(lines).toEqual([
        '第一次使用？家長、學生請點櫃檯給的專屬連結完成綁定；老師、行政請向管理者索取。',
        '綁定過的人，按你當時選的那一個登入。',
      ]);
      // 手機小卡有 ✕
      expect(pop.querySelector('button[aria-label="關閉"]')).not.toBeNull();
    });

    describe('開關與定位邏輯（替身 matchMedia＋popover API）', () => {
      function tipSetup(hover: boolean) {
        vi.stubGlobal('matchMedia', (q: string) => ({ matches: hover && q === '(hover: hover)' }));
        const r = render(['line', 'google']);
        document.body.appendChild(r.el);
        const info = r.el.querySelector<HTMLButtonElement>('[data-testid="login-info"]')!;
        const tip = r.el.querySelector<HTMLElement>('[data-testid="login-info-popover"]')!;
        let open = false;
        const realMatches = tip.matches.bind(tip);
        tip.matches = (sel: string) => (sel === ':popover-open' ? open : realMatches(sel));
        const show = vi.fn(() => (open = true));
        const hide = vi.fn(() => (open = false));
        const toggle = vi.fn();
        Object.assign(tip, { showPopover: show, hidePopover: hide, togglePopover: toggle });
        return {
          ...r,
          info,
          tip,
          show,
          hide,
          toggle,
          fire: (t: Element, n: string) => t.dispatchEvent(new Event(n)),
        };
      }

      it('桌機（有 hover）：滑入開、滑出關；鍵盤 focus 開、blur 關', () => {
        const { info, fire, show, hide } = tipSetup(true);
        fire(info, 'mouseenter');
        expect(show).toHaveBeenCalledTimes(1);
        fire(info, 'mouseleave');
        expect(hide).toHaveBeenCalledTimes(1);
        fire(info, 'focus');
        expect(show).toHaveBeenCalledTimes(2);
        fire(info, 'blur');
        expect(hide).toHaveBeenCalledTimes(2);
      });

      it('觸控（沒有 hover）：滑入／focus 不開、blur 不關（點一下才開，點小卡內容失焦不能把它關掉）', () => {
        const { info, tip, fire, show, hide } = tipSetup(false);
        fire(info, 'mouseenter');
        fire(info, 'focus');
        expect(show).not.toHaveBeenCalled();
        tip.showPopover(); // 點按開了
        show.mockClear();
        fire(info, 'blur');
        fire(info, 'mouseleave');
        expect(hide).not.toHaveBeenCalled();
      });

      it('鍵盤 focus 在 ⓘ 上時，滑鼠移開不關（focus 還在）', () => {
        const { info, fire, hide } = tipSetup(true);
        info.focus();
        expect(document.activeElement).toBe(info);
        fire(info, 'mouseleave');
        expect(hide).not.toHaveBeenCalled();
      });

      it('已開著再滑入：不重複開、不用 toggle 關掉它；點鈕只開不關（show）', () => {
        const { info, fire, show, toggle } = tipSetup(true);
        fire(info, 'mouseenter');
        fire(info, 'mouseenter');
        fire(info, 'focus');
        expect(show).toHaveBeenCalledTimes(1);
        expect(toggle).not.toHaveBeenCalled();
        expect(info.getAttribute('popovertargetaction')).toBe('show');
      });

      it('開啟時貼在 ⓘ 下方 4px，左右夾在視窗內（右邊放不下往左縮、左邊至少留 16px）', () => {
        const { info, tip } = tipSetup(true);
        Object.defineProperty(document.documentElement, 'clientWidth', {
          configurable: true,
          value: 390,
        });
        Object.defineProperty(tip, 'offsetWidth', { configurable: true, value: 300 });
        const place = (left: number) => {
          info.getBoundingClientRect = () => ({ left, bottom: 100 }) as DOMRect;
          const e = new Event('toggle') as ToggleEvent;
          Object.assign(e, { newState: 'open' });
          tip.dispatchEvent(e);
          return tip.style;
        };
        let st = place(200); // 200+300 > 390-16 → 夾到 74
        expect(st.left).toBe('74px');
        expect(st.top).toBe('104px');
        st = place(4); // 太靠左 → 16
        expect(st.left).toBe('16px');
        st = place(40); // 放得下 → 貼 ⓘ
        expect(st.left).toBe('40px');
      });
    });

    it('沒有登入方式（清單空）：沒有 ⓘ（只有「登入還沒開放」一句）', () => {
      const { el } = render([]);
      expect(el.querySelector('[data-testid="login-info"]')).toBeNull();
    });
  });

  it('不再有手機登入彈窗（A6 稿沒畫）：沒有 #login-sheet；唯一的 popover 是 ⓘ 說明卡', () => {
    const { el } = render(['line', 'google']);
    expect(document.getElementById('login-sheet')).toBeNull();
    expect(el.querySelectorAll('[popover]')).toHaveLength(1);
  });

  it('清單是空的：沒有登入鍵，說清楚找誰', () => {
    const { buttons, text } = render([]);
    expect(buttons().filter((b) => b?.includes('登入') && b !== '登入')).toEqual([]);
    expect(text()).toContain('登入還沒開放，請洽補習班櫃檯。');
    // 工程用語不外洩，空清單也不再叫人「綁定 登入方式」
    expect(text()).not.toContain('部署');
    expect(text()).not.toContain('系統管理員');
    expect(text()).not.toContain('綁定');
    expect(text()).not.toContain('第一次使用');
  });

  // Google 一律擋 LINE 內建瀏覽器（403 disallowed_useragent）—— 使用者 11-02：不畫按鈕，改一行提示
  it('LINE 內建瀏覽器：Google 不是按鈕（換成外部瀏覽器出口，#2651 N-18）；LINE 鍵照常', () => {
    vi.stubGlobal('navigator', {
      ...navigator,
      userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148 Safari Line/14.17.0',
    });
    const { buttons, el, text } = render(['line', 'google']);
    expect(buttons()).toEqual(['使用 LINE 登入']);
    expect(el.querySelector('.login__google-in-line')?.tagName).toBe('A');
    // #2679：Google 那顆是外開連結，仍是一個選項 —— 綁 Google 的家長最需要這一句（12-05 起收在 ⓘ 說明卡裡）
    expect(text()).toContain('綁定過的人，按你當時選的那一個登入。');
  });

  it('#2679 錯誤訊息「改按」的鍵名就是畫面上那顆鍵的字（一般瀏覽器、LINE 內各一）', () => {
    const lineFailed: [string, string][] = [
      ['error', 'signup_disabled'],
      ['provider', 'line'],
    ];
    const named = (el: HTMLElement) =>
      /改按「(.+?)」/.exec(el.querySelector('app-inline-notice')?.textContent ?? '')?.[1];

    const normal = render(['line', 'google'], lineFailed);
    expect(named(normal.el)).toBe('使用 Google 帳戶登入');
    expect(normal.buttons()).toContain(named(normal.el));

    TestBed.resetTestingModule();
    vi.stubGlobal('navigator', {
      ...navigator,
      userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148 Safari Line/14.17.0',
    });
    const inLine = render(['line', 'google'], lineFailed);
    expect(named(inLine.el)).toBe('用瀏覽器開啟，再用 Google 登入');
    expect(inLine.el.querySelector('a.login__google-in-line')?.textContent?.trim()).toBe(
      named(inLine.el),
    );
  });

  it('Google 失敗回來（?provider=google）：訊息寫 Google', () => {
    const { el } = render(
      ['line', 'google'],
      [
        ['error', 'signup_disabled'],
        ['provider', 'google'],
      ],
    );
    // 斷言範圍限在「錯誤訊息那格」與「登記提示」：整頁文字下方「第一次使用？請向補習班櫃檯…」會讓它們變成假綠
    const notice = el.querySelector('app-inline-notice')?.textContent ?? '';
    const hint = el.querySelector('.login__register-hint')?.textContent ?? '';
    expect(notice).toContain('這個 Google 帳號還沒有被登記');
    // 聯絡對象統一補習班櫃檯（C-22）：訊息本身與登記提示都不能退回「補習班」或「系統管理員」
    expect(notice).toContain('請向補習班櫃檯索取專屬連結');
    expect(hint).toContain('請洽補習班櫃檯登記');
    // 兩家都有：提醒他可能綁在另一家，而且放在「請向補習班櫃檯索取」之前
    expect(notice).toContain('如果你之前是用 LINE 綁定的，請改按「使用 LINE 登入」');
    expect(notice.indexOf('改按')).toBeLessThan(notice.indexOf('索取專屬連結'));
  });

  it('只有一家時，未登記訊息不提「另一家」', () => {
    const { text } = render(['line'], [['error', 'signup_disabled']]);
    expect(text()).toContain('這個 LINE 帳號還沒有被登記');
    expect(text()).not.toContain('改按');
  });
});

// #2735 H：guard 帶來的 returnUrl 交給 OAuth（進 callbackURL），登入完回原頁
describe('LoginButtonsComponent × returnUrl（#2735 H）', () => {
  it('按 LINE：returnUrl 一起交給 signInWith', async () => {
    const auth = { signInWith: vi.fn(() => Promise.resolve(null)) };
    TestBed.configureTestingModule({
      imports: [LoginButtonsComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthService, useValue: auth },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: new Map([['returnUrl', '/parent/payments']]) } },
        },
      ],
    });
    const c = TestBed.createComponent(LoginButtonsComponent)
      .componentInstance as unknown as Harness;
    await c.signIn('line');

    expect(auth.signInWith).toHaveBeenCalledWith('line', '/parent/payments');
  });
});
