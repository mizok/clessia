import { SystemClockService } from '@core/system-clock.service';
import { Component, signal } from '@angular/core';
import { AuthProvidersService } from '@core/auth-providers.service';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideNoopAnimations } from '@angular/platform-browser/animations';

import { AppVersionService } from '@core/app-version.service';
import { PublicShellComponent } from './public-shell.component';

@Component({ template: '' })
class BlankComponent {}

/**
 * 手機橫向兩面（#1636）：哪一面在畫面上完全由網址決定 ——
 * `#form` 片段、登入錯誤的查詢參數、選擇身分頁。重新整理與瀏覽器返回鍵因此跟著同一個狀態走。
 */
async function setup(mobile: boolean, providers: ('line' | 'google')[] = ['line']) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: mobile, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  TestBed.configureTestingModule({
    imports: [PublicShellComponent],
    providers: [
      provideRouter([
        { path: 'login', component: BlankComponent },
        { path: 'trial', component: BlankComponent },
        { path: 'enrollment', component: BlankComponent },
        { path: 'select-role', component: BlankComponent },
        { path: 'join', component: BlankComponent },
        { path: 'link-line', component: BlankComponent },
      ]),
      provideHttpClient(),
      provideHttpClientTesting(),
      provideNoopAnimations(),
      { provide: AuthProvidersService, useValue: { providers: signal(providers) } },
    ],
  });
  const fixture = TestBed.createComponent(PublicShellComponent);
  const router = TestBed.inject(Router);
  const go = async (url: string) => {
    await router.navigateByUrl(url);
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const isRight = () =>
    (fixture.nativeElement as HTMLElement).querySelector('section')!.classList.contains('is-right');
  const hasBackBar = () =>
    [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')].some((b) =>
      b.textContent?.includes('返回'),
    );
  return { go, isRight, hasBackBar, fixture };
}

describe('PublicShellComponent', () => {
  afterEach(() => vi.unstubAllGlobals());

  // #3551：公開頁有自己的捲動容器，規則跟登入後一樣
  it.each([false, true])(
    '換頁從最上面開始；左右兩面切換（#form）不動（手機 %s）',
    async (mobile) => {
      const { go, fixture } = await setup(mobile);
      const main = (fixture.nativeElement as HTMLElement).querySelector('main')!;
      await go('/login');
      main.scrollTop = 300;
      await go('/login#form');
      expect(main.scrollTop).toBe(300);
      await go('/trial');
      expect(main.scrollTop).toBe(0);
    },
  );

  it('頁尾年份是台灣的今年，不看裝置日期（R34，#3371）', async () => {
    await setup(false);
    Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
      value: signal('2031-08-01'),
    });
    const f = TestBed.createComponent(PublicShellComponent);
    f.detectChanges();
    expect((f.nativeElement as HTMLElement).textContent).toContain('© 2031 ');
  });

  it('新版本藥丸（#2808 改版）：在殼層裡、固定右上角、不推版面；沒新版時是空的', async () => {
    const { fixture } = await setup(false);
    const el = fixture.nativeElement as HTMLElement;
    const pill = el.querySelector('app-update-pill') as HTMLElement;
    expect(pill.textContent?.trim()).toBe('');
    expect(pill.classList).toContain('fixed');
    // 沒新版時是空的，靠 empty:hidden 收掉（不留一塊深色空膠囊）
    expect(pill.classList).toContain('empty:hidden');
    TestBed.inject(AppVersionService).markStale('main-NEW222.js');
    fixture.detectChanges();
    expect(pill.textContent).toContain('有新版本 · 更新');
  });

  // #3133：--top-chrome 出口（#3144 拿掉 black-translucent 後各處為 0，出口保留）
  it('狀態列：白面頂端那截塗深色、白面與品牌面讓出 --top-chrome、新版本藥丸下移', async () => {
    const { fixture } = await setup(true);
    const el = fixture.nativeElement as HTMLElement;
    const cls = (sel: string) => el.querySelector(sel)!.className.split(/\s+/);
    // 深色那一截畫在軌道上、只蓋白面（桌機右欄／手機軌道右半），高＝--top-chrome
    const track = cls('section');
    expect(track).toContain('before:bg-zinc-900');
    expect(track).toContain('before:h-(--top-chrome)');
    expect(track).toContain('before:top-0');
    expect(track).toContain('before:left-[max(340px,40%)]');
    expect(track).toContain('max-[1024px]:before:left-1/2');
    // 白面內容從深色那截下緣開始
    expect(cls('main')).toContain('max-[1024px]:pt-(--top-chrome)');
    expect(cls('main')).not.toContain('max-[1024px]:pt-0');
    // 品牌面橘底延伸到頂、內容讓出狀態列（手機不再另寫 pt-8 蓋掉它）
    const brand = cls('aside');
    expect(brand).toContain('pt-[calc(var(--space-8)+var(--top-chrome))]');
    expect(brand).not.toContain('max-[1024px]:pt-8');
    const pill = cls('app-update-pill');
    expect(pill).toContain('top-[calc(var(--top-chrome)+8px)]');
    expect(pill).not.toContain('top-2');
  });

  // #3144：iOS 26 主畫面 app 的狀態列採 index.html .status-bar-sample 的顏色，它讀 --status-bar-color
  it('狀態列顏色：手機品牌面橘、表單面黑；桌機黑；離開公開頁就交回預設', async () => {
    const color = () => document.documentElement.style.getPropertyValue('--status-bar-color');
    const { go, fixture } = await setup(true);
    await go('/login');
    await go('/login#form');
    expect(color()).toBe('var(--zinc-900)');
    await go('/login');
    expect(color()).toBe('var(--accent-vivid)');
    fixture.destroy();
    expect(color()).toBe('');

    TestBed.resetTestingModule();
    const desktop = await setup(false);
    await desktop.go('/login');
    expect(color()).toBe('var(--zinc-900)');
    desktop.fixture.destroy();
  });

  it('手機第一屏是品牌面；#form 移到表單面', async () => {
    const { go, isRight } = await setup(true);

    await go('/login');
    expect(isRight()).toBe(false);

    await go('/login#form');
    expect(isRight()).toBe(true);
  });

  // #2924 第五輪 U2：分享出去的連結、試聽表單裡的「填報名表」沒帶 #form，以前只看到主視覺
  it.each(['/trial', '/enrollment'])(
    '手機直接開 %s（沒帶 #form）就落在表單面；按返回到品牌面、停得住',
    async (url) => {
      const { go, isRight, fixture } = await setup(true);

      await go(url);
      expect(isRight()).toBe(true);

      [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')]
        .find((b) => b.textContent?.includes('返回'))!
        .click();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(isRight()).toBe(false);
      expect(TestBed.inject(Router).url).toBe(url);
    },
  );

  it('登入失敗被導回來（?error=）直接落在表單面，錯誤訊息才看得到', async () => {
    const { go, isRight } = await setup(true);

    await go('/login?error=access_denied');

    expect(isRight()).toBe(true);
  });

  it('選擇身分一進頁就在表單面，而且沒有返回列（彈窗關不掉，返回是死路）', async () => {
    const { go, isRight, hasBackBar } = await setup(true);

    await go('/select-role');

    expect(isRight()).toBe(true);
    expect(hasBackBar()).toBe(false);
  });

  // 擁有者 12-04：/join 是蓋在殼層上的卡，不是一頁 —— 分頁列只有原本三個；白面不 inert，卡才按得到
  it('落點頁（/join）：手機分頁列不多「轉到瀏覽器」，停在品牌面，白面不 inert', async () => {
    const { go, isRight, fixture } = await setup(true);

    await go('/join?t=abc');

    const el = fixture.nativeElement as HTMLElement;
    const nav = [...el.querySelectorAll('nav a, nav button')].map((a) => a.textContent?.trim());
    expect(nav).toEqual(['登入', '試聽申請', '我要報名']);
    expect(isRight()).toBe(false);
    expect(el.querySelector('main')!.inert).toBe(false);
  });

  it('對照：選擇身分（不在入口裡的頁）手機上照舊插進分頁列', async () => {
    const { go, fixture } = await setup(true);
    await go('/select-role');
    const nav = [...(fixture.nativeElement as HTMLElement).querySelectorAll('nav a, nav button')];
    expect(nav.map((a) => a.textContent?.trim())).toContain('選擇身分');
  });

  // 擁有者 12-04 實機：兌換完落到 /link-line，手機先給品牌面＋分頁列多一個「綁定 LINE」，人以為沒轉到
  it('綁定頁（/link-line）：手機一進來就在綁定那一面、沒有返回列、分頁列不多「綁定 LINE」', async () => {
    const { go, isRight, hasBackBar, fixture } = await setup(true);

    await go('/link-line');

    const nav = [...(fixture.nativeElement as HTMLElement).querySelectorAll('nav a, nav button')];
    expect(isRight()).toBe(true);
    expect(hasBackBar()).toBe(false);
    expect(nav.map((a) => a.textContent?.trim())).toEqual(['登入', '試聽申請', '我要報名']);
  });

  it('桌機不平移、沒有返回列', async () => {
    const { go, isRight, hasBackBar } = await setup(false);

    await go('/trial#form');

    expect(isRight()).toBe(false);
    expect(hasBackBar()).toBe(false);
  });
  // #1858：品牌面主標＝補習班名稱（GET /api/public/org）；讀不到就收著，不擋入口
  describe('登入頁（#2685 手機首屏簡約；#2621 C-51／C-52）', () => {
    const aside = (f: { fixture: { nativeElement: unknown } }) =>
      (f.fixture.nativeElement as HTMLElement).querySelector('aside')!;
    const navLabels = (el: HTMLElement) =>
      [...el.querySelectorAll('nav a, nav button')].map((a) => a.textContent?.trim());
    const toggleSheet = (h: Awaited<ReturnType<typeof setup>>, newState: 'open' | 'closed') => {
      aside(h)
        .querySelector('[popover]')!
        // 開：beforetoggle（開之前就渲染內容）；關：toggle（出場跑完才拆，見 settle）—— 同瀏覽器實際送的那一個
        .dispatchEvent(
          Object.assign(new Event(newState === 'open' ? 'beforetoggle' : 'toggle'), { newState }),
        );
      h.fixture.detectChanges();
    };
    const openSheet = (h: Awaited<ReturnType<typeof setup>>) => toggleSheet(h, 'open');
    /** 關完等出場動畫（`getAnimations().finished`）才拆 —— 測試環境沒有動畫，等一個 tick */
    const settle = async (h: Awaited<ReturnType<typeof setup>>) => {
      await new Promise((r) => setTimeout(r));
      h.fixture.detectChanges();
    };

    it('手機首屏：沒有登入鍵、沒有提示句；nav 是「登入、試聽申請、我要報名」，登入是開面板的鈕', async () => {
      const h = await setup(true);
      await h.go('/login');
      const el = aside(h);
      expect(el.textContent).not.toContain('使用 LINE 登入');
      expect(el.textContent).not.toContain('第一次使用');
      expect(el.querySelector('app-login-buttons')).toBeNull();
      expect(navLabels(el)).toEqual(['登入', '試聽申請', '我要報名']);
      expect(el.querySelector('nav button')!.getAttribute('popovertarget')).toBe('login-sheet');
    });

    // 擁有者 12-04：開關要有動畫 —— 全站 overlay-motion（淡入＋scale 0.97），減少動態只淡入淡出
    it('面板掛 overlay-motion、置中縮放、減少動態不縮放', async () => {
      const h = await setup(true);
      await h.go('/login');
      const sheet = aside(h).querySelector('[popover]')!;
      expect(sheet.classList).toContain('overlay-motion');
      expect(sheet.classList).toContain('[--pop-from:scale(0.97)]');
      expect(sheet.classList).toContain('motion-reduce:[--pop-from:none]');
    });

    it('內容在開之前（beforetoggle）就渲染、關的途中還在、出場跑完才拆', async () => {
      const h = await setup(true);
      await h.go('/login');
      const sheet = aside(h).querySelector('[popover]')!;
      sheet.dispatchEvent(Object.assign(new Event('beforetoggle'), { newState: 'open' }));
      h.fixture.detectChanges();
      expect(sheet.querySelector('app-login-buttons')).not.toBeNull();
      sheet.dispatchEvent(Object.assign(new Event('beforetoggle'), { newState: 'closed' }));
      h.fixture.detectChanges();
      expect(sheet.querySelector('app-login-buttons')).not.toBeNull();
      sheet.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'closed' }));
      await settle(h);
      expect(sheet.querySelector('app-login-buttons')).toBeNull();
    });

    /** 出場動畫的替身：`finished` 由測試決定何時結束 */
    const stubExit = (sheet: Element) => {
      let finish!: () => void;
      const finished = new Promise<void>((r) => (finish = r));
      (sheet as HTMLElement).getAnimations = () => [{ finished } as unknown as Animation];
      return () => finish();
    };

    // 審核席二讀：關完不能立刻拆 —— 出場途中內容要在
    it('出場動畫還沒跑完：內容還在；跑完才拆', async () => {
      const h = await setup(true);
      await h.go('/login');
      openSheet(h);
      const sheet = aside(h).querySelector('[popover]')!;
      const finish = stubExit(sheet);
      toggleSheet(h, 'closed');
      await settle(h);
      expect(sheet.querySelector('app-login-buttons')).not.toBeNull();
      finish();
      await settle(h);
      expect(sheet.querySelector('app-login-buttons')).toBeNull();
    });

    it('出場途中又打開：出場跑完也不拆（面板已經開著）', async () => {
      const h = await setup(true);
      await h.go('/login');
      openSheet(h);
      const sheet = aside(h).querySelector('[popover]')! as HTMLElement;
      const finish = stubExit(sheet);
      toggleSheet(h, 'closed');
      await settle(h);
      // 重開：瀏覽器這時 :popover-open 成立
      const matches = sheet.matches.bind(sheet);
      sheet.matches = (sel: string) => sel === ':popover-open' || matches(sel);
      openSheet(h);
      finish();
      await settle(h);
      expect(sheet.querySelector('app-login-buttons')).not.toBeNull();
    });

    // 擁有者 12-04 iPhone：一開面板 LINE 鈕就亮一圈框，看起來像被選了
    it('開面板（toggle open）：焦點在面板本身，不在 LINE 鈕', async () => {
      const h = await setup(true);
      await h.go('/login');
      openSheet(h);
      const sheet = aside(h).querySelector<HTMLElement>('[popover]')!;
      sheet.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' }));
      expect(document.activeElement).toBe(sheet);
      expect(document.activeElement?.textContent).not.toBe(
        sheet.querySelector('app-login-buttons button')?.textContent,
      );
    });

    // 擁有者 12-04 iPhone「沒有進場動畫」：開了先停在起點，畫面順了才起跑；關了回到起點，下次開重來
    it('開：畫面順兩格後才起跑；關：回到起點', async () => {
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
      const h = await setup(true);
      await h.go('/login');
      openSheet(h);
      const sheet = aside(h).querySelector<HTMLElement>('[popover]')!;
      const started = () => sheet.classList.contains('overlay-motion--in');
      sheet.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' }));
      expect(started()).toBe(false);
      // 佇列裡也可能有 Angular 自己排的格：每格把當下排著的全部送出
      const frame = (t: number) => frames.splice(0).forEach((cb) => cb(t));
      const t0 = performance.now();
      frame(t0 + 16);
      frame(t0 + 33);
      expect(started()).toBe(true);
      toggleSheet(h, 'closed');
      expect(started()).toBe(false);
    });

    it('點「登入」開面板後：LINE 鍵與「第一次使用」一行', async () => {
      const h = await setup(true);
      await h.go('/login');
      openSheet(h);
      const sheet = aside(h).querySelector('[popover]')!;
      expect(sheet.textContent).toContain('使用 LINE 登入');
      expect(sheet.textContent).toContain('第一次使用？請向補習班櫃檯索取專屬連結。');
      expect(sheet.textContent).not.toContain('請用你當初綁定');
    });

    it('面板關掉後，登入鍵組不在 DOM（再開才重新渲染）', async () => {
      const h = await setup(true);
      await h.go('/login');
      openSheet(h);
      expect(aside(h).querySelector('app-login-buttons')).not.toBeNull();
      toggleSheet(h, 'closed');
      await settle(h);
      expect(aside(h).querySelector('app-login-buttons')).toBeNull();
      openSheet(h);
      expect(aside(h).querySelector('app-login-buttons')).not.toBeNull();
    });

    it('兩個登入方式：面板內有 Google 與「請用你當初綁定的那一個登入」', async () => {
      const h = await setup(true, ['line', 'google']);
      await h.go('/login');
      openSheet(h);
      const t = aside(h).querySelector('[popover]')!.textContent;
      expect(t).toContain('使用 Google 帳戶登入');
      expect(t).toContain('請用你當初綁定的那一個登入');
    });

    it('沒有任何登入方式：面板只有「登入還沒開放」，不印「第一次使用」', async () => {
      const h = await setup(true, []);
      await h.go('/login');
      openSheet(h);
      const t = aside(h).querySelector('[popover]')!.textContent;
      expect(t).toContain('登入還沒開放，請洽補習班櫃檯。');
      expect(t).not.toContain('第一次使用');
    });

    it('桌機登入頁：nav 沒有「登入」、沒有面板、品牌面沒有登入鍵', async () => {
      const h = await setup(false);
      await h.go('/login');
      const el = aside(h);
      expect(navLabels(el)).not.toContain('登入');
      expect(el.querySelector('[popover]')).toBeNull();
      expect(el.querySelector('app-login-buttons')).toBeNull();
    });

    it('其他公開頁：nav 照舊有「登入」（連結），沒有面板', async () => {
      const h = await setup(true);
      await h.go('/trial');
      const el = aside(h);
      expect(navLabels(el)).toContain('登入');
      expect(el.querySelector('nav button')).toBeNull();
      expect(el.querySelector('[popover]')).toBeNull();
    });

    it('品牌面 logo 三片全墨（--zinc-900），不是白', async () => {
      const h = await setup(true);
      await h.go('/login');
      const cls = aside(h).querySelector('app-brand-mark')!.className;
      expect(cls).toContain('[--mark-side:var(--zinc-900)]');
      expect(cls).toContain('[--mark-base:var(--zinc-900)]');
    });

    // 擁有者 12-08：tagline 改回 A6 原句（取代 12-01 的「出缺席、聯絡簿、成績，都在這裡看」）
    it('tagline 是 A6 原句；版權行是「© 今年 補習班名」，名稱沒到就印 Clessia', async () => {
      const h = await setup(false);
      await h.go('/login');
      // 跟元件同一個來源（台北日期）：測試跑 UTC，跨年那 8 小時 `new Date()` 還是去年（#3711）
      const year = TestBed.inject(SystemClockService).todayTaipei().slice(0, 4);
      expect(aside(h).textContent).toContain('讓學習旅程更輕鬆');
      expect(aside(h).textContent).not.toContain('出缺席、聯絡簿、成績，都在這裡看');
      expect(aside(h).textContent).toContain(`© ${year} Clessia`);
      expect(aside(h).textContent).not.toContain('Clessia Academy');

      TestBed.inject(HttpTestingController)
        .expectOne((r) => r.url.endsWith('/api/public/org'))
        .flush({ name: 'Demo 補習班' });
      await Promise.resolve();
      h.fixture.detectChanges();
      expect(aside(h).textContent).toContain(`© ${year} Demo 補習班`);
    });
  });

  // 擁有者 12-08：表單每次打開自己重抓目錄，殼層不預抓（取代 12-04 的手機預抓）
  it.each([
    ['手機', true],
    ['桌機', false],
  ])('%s：殼層不抓課程目錄', async (_label, mobile) => {
    const { go } = await setup(mobile);
    await go('/login');
    expect(
      TestBed.inject(HttpTestingController).match((r) => r.url.endsWith('/api/public/catalog')),
    ).toHaveLength(0);
  });

  describe('補習班名稱', () => {
    const orgReq = () =>
      TestBed.inject(HttpTestingController).expectOne((r) => r.url.endsWith('/api/public/org'));
    const title = (el: HTMLElement) => el.querySelector('aside h2');

    it('回來就顯示、外層滑開', async () => {
      const { go, fixture } = await setup(false);
      await go('/login');
      orgReq().flush({ name: 'Demo 補習班' });
      await Promise.resolve(); // org() 是 Promise：flush 之後下一個 microtask 才套上
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      expect(title(el)?.textContent?.trim()).toBe('Demo 補習班');
      expect(title(el)!.closest('.grid')!.classList).toContain('is-on');
    });

    it('404（沒開放公開頁）：不顯示名稱、入口照常', async () => {
      const { go, fixture } = await setup(false);
      await go('/login');
      orgReq().flush({ code: 'PUBLIC_DISABLED' }, { status: 404, statusText: 'Not Found' });
      // org() reject 也是下一個 microtask 才跑：不等就檢查，看到的是 reject 之前的畫面（二讀：塞預設名稱的突變照樣綠）
      await Promise.resolve();
      await Promise.resolve();
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      expect(title(el)).toBeNull();
      expect(el.querySelector('aside .grid')!.classList).not.toContain('is-on');
      expect(el.querySelectorAll('nav a').length).toBeGreaterThan(0);
    });

    it('斷線（org() reject）：一樣不渲染標題、外層不滑開', async () => {
      const { go, fixture } = await setup(false);
      await go('/login');
      orgReq().error(new ProgressEvent('error'));
      await Promise.resolve();
      await Promise.resolve();
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      expect(title(el)).toBeNull();
      expect(el.querySelector('aside .grid')!.classList).not.toContain('is-on');
    });

    it('手機也有 copyright', async () => {
      const { go, fixture } = await setup(true);
      await go('/login');
      const c = [...(fixture.nativeElement as HTMLElement).querySelectorAll('aside p')].find((p) =>
        p.textContent?.includes('©'),
      )!;
      expect(c.className).not.toContain('hidden');
    });
  });
});
