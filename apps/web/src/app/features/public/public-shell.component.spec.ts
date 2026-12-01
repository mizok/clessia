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

  it('桌機不平移、沒有返回列', async () => {
    const { go, isRight, hasBackBar } = await setup(false);

    await go('/trial#form');

    expect(isRight()).toBe(false);
    expect(hasBackBar()).toBe(false);
  });
  // #1858：品牌面主標＝補習班名稱（GET /api/public/org）；讀不到就收著，不擋入口
  describe('登入頁（#2621 C-49／C-51／C-52／C-53）', () => {
    const aside = (f: { fixture: { nativeElement: unknown } }) =>
      (f.fixture.nativeElement as HTMLElement).querySelector('aside')!;
    const navLabels = (el: HTMLElement) =>
      [...el.querySelectorAll('nav a')].map((a) => a.textContent?.trim());

    it('手機首屏的品牌面就有「使用 LINE 登入」，沒有彈窗，nav 裡沒有「登入」', async () => {
      const h = await setup(true);
      await h.go('/login');
      const el = aside(h);
      expect(el.textContent).toContain('使用 LINE 登入');
      expect(el.querySelector('[popover]')).toBeNull();
      expect(navLabels(el)).not.toContain('登入');
      expect(navLabels(el)).toContain('試聽申請');
      expect(el.textContent).toContain('第一次使用？請向補習班櫃檯索取專屬連結。');
    });

    it('沒有任何登入方式：品牌面只有「登入還沒開放」，不印「第一次使用」', async () => {
      const h = await setup(true, []);
      await h.go('/login');
      expect(aside(h).textContent).toContain('登入還沒開放，請洽補習班櫃檯。');
      expect(aside(h).textContent).not.toContain('第一次使用');
    });

    it('桌機登入頁的左下 nav 也不放「登入」；品牌面的登入鍵只給手機', async () => {
      const h = await setup(false);
      await h.go('/login');
      const el = aside(h);
      expect(navLabels(el)).not.toContain('登入');
      expect(el.querySelector('app-login-buttons')!.parentElement!.className).toContain(
        'min-[1025px]:hidden',
      );
    });

    it('其他公開頁：nav 照舊有「登入」，品牌面沒有登入鍵', async () => {
      const h = await setup(true);
      await h.go('/trial');
      const el = aside(h);
      expect(navLabels(el)).toContain('登入');
      expect(el.querySelector('app-login-buttons')).toBeNull();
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
