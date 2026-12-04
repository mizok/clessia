import { Component, signal } from '@angular/core';
import { AuthProvidersService } from '@core/auth-providers.service';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideNoopAnimations } from '@angular/platform-browser/animations';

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

  it('手機第一屏是品牌面；#form 移到表單面', async () => {
    const { go, isRight } = await setup(true);

    await go('/trial');
    expect(isRight()).toBe(false);

    await go('/trial#form');
    expect(isRight()).toBe(true);
  });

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
        .dispatchEvent(Object.assign(new Event('toggle'), { newState }));
      h.fixture.detectChanges();
    };
    const openSheet = (h: Awaited<ReturnType<typeof setup>>) => toggleSheet(h, 'open');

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

    it('tagline 寫家長關心的事；版權行是「© 今年 補習班名」，名稱沒到就印 Clessia', async () => {
      const h = await setup(false);
      await h.go('/login');
      const year = new Date().getFullYear();
      expect(aside(h).textContent).toContain('出缺席、聯絡簿、成績，都在這裡看');
      expect(aside(h).textContent).not.toContain('讓學習旅程更輕鬆');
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
