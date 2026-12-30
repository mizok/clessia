import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';
import { providePrimeNG } from 'primeng/config';

import { AppVersionService } from '@core/app-version.service';
import { AuthService, type UserRole } from '@core/auth.service';
import { NARROW_QUERY, ROLE_LAUNCH_INFO } from '@core/route-transition';
import { SelectRoleComponent } from './select-role.component';

/**
 * 手機選完身分的 logo 動畫（#3562）。從「選了身分」走到底，看得到的結果：蓋板在不在、首頁點不點得到、
 * 失敗後有沒有東西可按。jsdom 沒有 Web Animations，替身照時長結束；擦字的樣子、長名字截在哪由瀏覽器逐格量。
 */
const PLAY_MS = 1800;
const FADE_MS = 160;

interface Options {
  narrow?: boolean;
  reduced?: boolean;
  roles?: UserRole[];
  name?: string | null;
}

/** Web Animations 的替身：照 delay＋duration×輪數結束；一直循環的要等 `updateTiming` 改了輪數才會結束 */
class FakeAnimation {
  static live = new Set<FakeAnimation>();
  private readonly start = Date.now();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private done!: () => void;
  readonly finished = new Promise<void>((resolve) => (this.done = resolve));
  readonly effect = {
    updateTiming: ({ iterations = 1 }: OptionalEffectTiming) => this.run(iterations),
  };
  constructor(
    readonly keyframes: Keyframe[],
    readonly timing: KeyframeAnimationOptions,
  ) {
    FakeAnimation.live.add(this);
    this.run(timing.iterations ?? 1);
  }
  get currentTime() {
    return Date.now() - this.start;
  }
  private run(iterations: number) {
    clearTimeout(this.timer);
    if (iterations === Infinity) return;
    const end = Number(this.timing.delay ?? 0) + Number(this.timing.duration) * iterations;
    this.timer = setTimeout(() => {
      FakeAnimation.live.delete(this);
      this.done();
    }, end - this.currentTime);
  }
  cancel() {
    clearTimeout(this.timer);
    FakeAnimation.live.delete(this);
  }
}
const looping = () => [...FakeAnimation.live].filter((a) => a.timing.iterations === Infinity);

describe('手機選完身分的 logo 動畫（#3562）', () => {
  let nav: { resolve(ok: boolean): void; reject(err: unknown): void };
  let auth: { navigateToRoleShell: ReturnType<typeof vi.fn> };
  let fixture: ComponentFixture<SelectRoleComponent>;
  let app: HTMLElement;
  let home: HTMLElement;
  const recoveryFailed = signal(false);
  const originalAnimate = Element.prototype.animate;

  const cover = () => document.querySelector<HTMLElement>('[data-testid="role-launch"]');
  const picker = () => document.querySelector<HTMLElement>('.role-picker');
  const brand = () => (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('p')!;
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** router 換頁完成：先拆掉這一頁，導航才回來 */
  const arrive = async () => {
    fixture.destroy();
    nav.resolve(true);
    await tick(0);
  };

  async function setup({
    narrow = true,
    reduced = false,
    roles = ['admin', 'parent'],
    name = '王主任',
  }: Options = {}) {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === NARROW_QUERY ? narrow : query.includes('reduced-motion') && reduced,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));
    auth = {
      navigateToRoleShell: vi.fn(
        () => new Promise<boolean>((resolve, reject) => (nav = { resolve, reject })),
      ),
    };
    TestBed.configureTestingModule({
      imports: [SelectRoleComponent],
      providers: [
        provideRouter([]),
        provideAnimationsAsync(),
        providePrimeNG({}),
        { provide: AppVersionService, useValue: { recoveryFailed } },
        {
          provide: AuthService,
          useValue: {
            ...auth,
            roles: signal(roles),
            activeRole: signal(null),
            profile: signal(
              name === null ? null : { id: 'u1', display_name: name, branch_id: null },
            ),
            user: signal({ id: 'u1', email: 'a@example.com' }),
          },
        },
      ],
    });
    fixture = TestBed.createComponent(SelectRoleComponent);
    fixture.detectChanges();
    if (roles.length > 1) await vi.waitFor(() => expect(picker()).toBeTruthy(), 3000);
    vi.useFakeTimers();
  }
  const choose = (role: UserRole = 'admin') => void fixture.componentInstance.onRoleChosen(role);
  /** 重開彈窗走動態 import，要真的時間 */
  const reopened = async () => {
    vi.useRealTimers();
    await vi.waitFor(
      () =>
        expect(document.querySelector('.role-picker [role="alert"]')?.textContent?.trim()).toBe(
          '沒有載入成功，請再選一次',
        ),
      3000,
    );
  };

  beforeEach(() => {
    recoveryFailed.set(false);
    app = document.createElement('app-root');
    home = document.createElement('main');
    home.className = 'shell-content';
    app.append(home);
    document.body.append(app);
    FakeAnimation.live.clear();
    Element.prototype.animate = vi.fn(
      (k: Keyframe[], o: KeyframeAnimationOptions) => new FakeAnimation(k, o),
    ) as never;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Element.prototype.animate = originalAnimate;
    app.remove();
    document
      .querySelectorAll('.p-dialog-mask, .p-dialog, [data-testid="role-launch"]')
      .forEach((n) => n.remove());
  });

  it('選了就開始載首頁，帶記號跳過換頁轉場；蓋著時點不到、念不到', async () => {
    await setup();
    choose();
    expect(auth.navigateToRoleShell).toHaveBeenCalledWith('admin', null, {
      info: { [ROLE_LAUNCH_INFO]: true },
    });
    expect(cover()?.textContent).toContain('Clessia');
    expect(app.hasAttribute('inert')).toBe(true);
    expect(brand().style.visibility).toBe('hidden');
  });

  it('蓋板在對話框遮罩下面一層；三片各自一個，形狀跟原本的 logo 一樣', async () => {
    await setup();
    const mask = document.querySelector<HTMLElement>('.p-dialog-mask')!;
    mask.style.zIndex = '1102';
    const shapes = [...brand().querySelectorAll('polygon')].map((p) => p.getAttribute('points'));
    choose();
    expect(cover()!.style.zIndex).toBe('1101');
    const svgs = [...cover()!.querySelectorAll('svg')];
    expect(
      svgs.map((s) => [...s.querySelectorAll('polygon')].map((p) => p.getAttribute('points'))),
    ).toEqual(shapes.map((points) => [points]));
  });

  it('首頁先到：等動畫播完才淡出，淡出後首頁點得到、焦點在首頁', async () => {
    await setup();
    choose();
    await arrive();
    await tick(PLAY_MS - 1);
    expect(cover()).toBeTruthy();
    await tick(1 + FADE_MS - 1);
    expect(cover()).toBeTruthy();
    expect(app.hasAttribute('inert')).toBe(true);
    await tick(2);
    expect(cover()).toBeNull();
    expect(app.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(home);
    home.blur();
    expect(home.hasAttribute('tabindex')).toBe(false);
  });

  it.each([
    ['王小明', '你好！王小明'],
    ['  王小明 ', '你好！王小明'],
    ['', '你好！'],
    ['   ', '你好！'],
    [null, '你好！'],
    ['<b>王</b>', '你好！<b>王</b>'],
  ])('招呼：名字 %j 寫「%s」，沒有名字也不寫 email', async (name, text) => {
    await setup({ name });
    choose();
    expect(cover()?.querySelector('[data-testid="role-launch-hello"]')?.textContent).toBe(text);
    expect(cover()?.textContent).not.toContain('a@example.com');
    expect(cover()?.querySelector('b')).toBeNull();
  });

  // 整段 1.8 秒（#3612）：三片全亮是 1,530ms；之後每停 900ms 再做一輪 1,080ms
  it.each([
    ['停著時到', 2250, 0],
    ['第二輪做到一半時到', 2850, 1530 + 1980 - 2850],
    ['第二輪做完、又停著時到', 3600, 0],
    ['第三輪做到一半時到', 5250, 1530 + 3960 - 5250],
  ])('首頁慢，%s：等三片都亮回來才淡出', async (_, at, wait) => {
    await setup();
    choose();
    await tick(at);
    await arrive();
    await tick(wait + FADE_MS - 1);
    expect(cover()).toBeTruthy();
    await tick(2);
    expect(cover()).toBeNull();
    expect(looping()).toHaveLength(0);
  });

  it('首頁一直沒到，最後載入失敗：不管做到第幾輪都馬上收掉，重開彈窗可以再選', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await setup();
    choose();
    await tick(9000);
    expect(cover()?.querySelector('[role="status"]')?.textContent).toBe('載入中…');
    expect(looping().length).toBeGreaterThan(0);
    nav.reject(new Error('boom'));
    await tick(0);
    expect(cover()).toBeNull();
    expect(looping()).toHaveLength(0);
    expect(app.hasAttribute('inert')).toBe(false);
    expect(brand().style.visibility).toBe('');
    expect(brand().textContent?.trim()).toBe('Clessia');
    await reopened();
  });

  it('首頁慢：logo 停在中間，2.3 秒才寫「載入中…」（整段播完、淡出之後）；到了就淡出', async () => {
    await setup();
    choose();
    await tick(PLAY_MS + FADE_MS);
    expect(cover()?.querySelector('[role="status"]')?.textContent).toBe('');
    await tick(2299 - PLAY_MS - FADE_MS);
    expect(cover()?.querySelector('[role="status"]')?.textContent).toBe('');
    await tick(1);
    expect(cover()?.querySelector('[role="status"]')?.textContent).toBe('載入中…');
    await arrive();
    await tick(FADE_MS);
    expect(cover()).toBeNull();
  });

  it('時長跟著 --motion-* 走：放慢一倍，蓋板也多留一倍', async () => {
    const root = document.documentElement.style;
    root.setProperty('--motion-launch', 'calc(1.8s * 2)');
    root.setProperty('--motion-launch-fade', 'calc(0.16s * 2)');
    try {
      await setup();
      choose();
      await arrive();
      await tick((PLAY_MS + FADE_MS) * 2 - 1);
      expect(cover()).toBeTruthy();
      await tick(2);
      expect(cover()).toBeNull();
    } finally {
      root.removeProperty('--motion-launch');
      root.removeProperty('--motion-launch-fade');
    }
  });

  it('動畫被取消：蓋板一樣收掉，首頁點得到', async () => {
    await setup();
    Element.prototype.animate = vi.fn(() => {
      const finished = Promise.reject(new DOMException('cancelled', 'AbortError'));
      // 瀏覽器會把被取消的 finished 標成已處理，沒人等也不報錯
      finished.catch(() => undefined);
      return { finished, cancel: vi.fn() };
    }) as never;
    const entering = fixture.componentInstance.onRoleChosen('admin').catch(() => undefined);
    await arrive();
    await entering;
    expect(cover()).toBeNull();
    expect(app.hasAttribute('inert')).toBe(false);
  });

  it('首頁在 2.25 秒到：淡出途中跨過 2.3 秒，也不會閃出「載入中…」', async () => {
    await setup();
    choose();
    await tick(2250);
    await arrive();
    await tick(100);
    expect(cover()).toBeTruthy();
    expect(cover()?.querySelector('[role="status"]')?.textContent).toBe('');
  });

  it('首頁比彈窗淡出還早到：彈窗留著自己淡完，不跟著這一頁被切掉', async () => {
    await setup();
    choose();
    await arrive();
    expect(picker()).toBeTruthy();
  });

  it.each([
    ['被擋', () => nav.resolve(false)],
    ['又導回選身分頁（router 也回 true）', () => nav.resolve(true)],
    ['載入失敗', () => nav.reject(new Error('boom'))],
  ])('%s：蓋板拿掉、logo 回原位、重開彈窗說清楚，可以再選', async (_, fail) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await setup();
    choose();
    fail();
    await tick(0);
    expect(cover()).toBeNull();
    expect(app.hasAttribute('inert')).toBe(false);
    expect(brand().style.visibility).toBe('');
    await reopened();
    choose('parent');
    expect(auth.navigateToRoleShell).toHaveBeenCalledTimes(2);
  });

  it('新版本造成的載入失敗：正在自動重載，蓋板留著、不重開彈窗；重載過還是失敗才重開', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stale = new TypeError('Failed to fetch dynamically imported module: /x.js');
    await setup();
    choose();
    nav.reject(stale);
    await tick(100);
    expect(cover()).toBeTruthy();
    expect(document.querySelector('.role-picker [role="alert"]')).toBeNull();
    cover()!.remove();

    TestBed.resetTestingModule();
    document.querySelectorAll('.p-dialog-mask').forEach((n) => n.remove());
    vi.useRealTimers();
    recoveryFailed.set(true);
    await setup();
    choose();
    nav.reject(stale);
    await tick(0);
    expect(cover()).toBeNull();
    await reopened();
  });

  it('途中按了上一頁：只拿掉蓋板，不重開彈窗', async () => {
    await setup();
    vi.spyOn(TestBed.inject(Router), 'currentNavigation').mockReturnValue({} as never);
    choose();
    nav.resolve(false);
    await tick(100);
    expect(cover()).toBeNull();
    expect(app.hasAttribute('inert')).toBe(false);
    expect(document.querySelector('.role-picker [role="alert"]')).toBeNull();
  });

  it('連點兩次：只進一次、只有一塊蓋板', async () => {
    await setup();
    choose('admin');
    choose('parent');
    expect(auth.navigateToRoleShell).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[data-testid="role-launch"]')).toHaveLength(1);
  });

  it.each<[string, Options]>([
    ['減少動態效果', { reduced: true }],
    ['桌機', { narrow: false }],
    ['單一身分', { roles: ['parent'] }],
  ])('%s：不播、不等，照原本的呼叫；失敗一樣重開彈窗', async (_, options) => {
    await setup(options);
    if (options.roles === undefined) choose('parent');
    expect(auth.navigateToRoleShell.mock.calls).toEqual([['parent', null]]);
    expect(cover()).toBeNull();
    expect(app.hasAttribute('inert')).toBe(false);
    nav.resolve(false);
    await reopened();
  });
});
