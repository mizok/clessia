import { TestBed } from '@angular/core/testing';
import { Component } from '@angular/core';
import {
  ActivatedRoute,
  NavigationCancel,
  NavigationEnd,
  Router,
  convertToParamMap,
  provideRouter,
  type ActivatedRouteSnapshot,
} from '@angular/router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { environment } from '@env/environment';

import { JoinComponent } from './join.component';
import { joinRedirectGuard } from './join.guard';
import { externalBrowserHref, joinNav, verifyUrlFor } from './join.util';

/**
 * 一次性登入連結的落點 `/join?t=`（擁有者 12-04 實機）：LINE 內建瀏覽器不兌換、請人改用手機的瀏覽器開；
 * 一般瀏覽器在路由啟用前就導去 verify。token 原樣、callbackURL＝同源 /link-line
 * （API `login-link.util.spec.ts` 守抽 token 那一半，兩邊用同一個 token 字串）。
 */
const TOKEN = 'aB3-_~.xYz09';
const LINE_UA = 'Mozilla/5.0 (iPhone) Safari Line/14.17.0';

const snapshot = (t: string | null) =>
  ({ queryParamMap: convertToParamMap(t === null ? {} : { t }) }) as ActivatedRouteSnapshot;
const runGuard = (t: string | null) =>
  TestBed.runInInjectionContext(() => joinRedirectGuard(snapshot(t), {} as never));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('verifyUrlFor', () => {
  it('token 原樣、callbackURL＝同源 /link-line、走 apiUrl 的 verify', () => {
    const url = new URL(verifyUrlFor(TOKEN, 'https://api.example.com', 'https://app.example.com'));
    expect(url.origin + url.pathname).toBe('https://api.example.com/api/auth/magic-link/verify');
    expect(url.searchParams.get('token')).toBe(TOKEN);
    expect(url.searchParams.get('callbackURL')).toBe('https://app.example.com/link-line');
  });

  it('需要編碼的 token 讀回來一樣', () => {
    const url = new URL(verifyUrlFor('a+b/c=d', 'https://api.example.com', 'https://x.example'));
    expect(url.searchParams.get('token')).toBe('a+b/c=d');
  });
});

describe('joinRedirectGuard', () => {
  it('一般瀏覽器：路由啟用前就導去 verify（token 原樣、同源 /link-line），不畫頁', () => {
    const assign = vi.spyOn(joinNav, 'assign').mockImplementation(() => undefined);
    expect(runGuard(TOKEN)).toBeInstanceOf(Promise);
    expect(assign).toHaveBeenCalledTimes(1);
    const url = new URL(assign.mock.calls[0]![0], window.location.origin);
    expect(url.pathname).toBe('/api/auth/magic-link/verify');
    expect(url.searchParams.get('token')).toBe(TOKEN);
    expect(url.searchParams.get('callbackURL')).toBe(`${window.location.origin}/link-line`);
    expect(assign.mock.calls[0]![0].startsWith(`${environment.apiUrl}/api/`)).toBe(true);
  });

  // 擁有者 12-04 實機：「繼續」到了外部瀏覽器卻沒進綁定頁。guard 回 false ＝ router 取消初次導航、
  // 把網址換回 `/` —— 這個收尾發生在 assign 還在進行中，會把它蓋掉。導走之後 router 必須什麼都不做
  it('一般瀏覽器經 router：只導去 verify 一次，router 不取消、不收尾（網址不被換掉）', async () => {
    @Component({ template: '' })
    class Blank {}
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'join', canActivate: [joinRedirectGuard], component: Blank },
          { path: '**', component: Blank },
        ]),
      ],
    });
    const assign = vi.spyOn(joinNav, 'assign').mockImplementation(() => undefined);
    const router = TestBed.inject(Router);
    const settled: string[] = [];
    router.events.subscribe((e) => {
      if (e instanceof NavigationCancel || e instanceof NavigationEnd)
        settled.push(e.constructor.name);
    });
    void router.navigateByUrl(`/join?t=${TOKEN}`);
    await new Promise((r) => setTimeout(r, 20));
    expect(assign).toHaveBeenCalledTimes(1);
    expect(settled).toEqual([]);
  });

  it('LINE 內建瀏覽器：不兌換（不導航），放行讓頁面講話', () => {
    vi.stubGlobal('navigator', { ...navigator, userAgent: LINE_UA });
    const assign = vi.spyOn(joinNav, 'assign').mockImplementation(() => undefined);
    expect(runGuard(TOKEN)).toBe(true);
    expect(assign).not.toHaveBeenCalled();
  });

  it('沒有 t：不導航', () => {
    const assign = vi.spyOn(joinNav, 'assign').mockImplementation(() => undefined);
    expect(runGuard(null)).toBe(true);
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('JoinComponent', () => {
  const render = (t: string | null) => {
    TestBed.configureTestingModule({
      imports: [JoinComponent],
      providers: [{ provide: ActivatedRoute, useValue: { snapshot: snapshot(t) } }],
    });
    const fixture = TestBed.createComponent(JoinComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return {
      title: el.querySelector('[data-testid="join-title"]')?.textContent?.trim(),
      message: el.querySelector('[data-testid="join-message"]')?.textContent?.trim(),
      dialog: el.querySelector('[role="dialog"]'),
      button: el.querySelector<HTMLAnchorElement>('[data-testid="join-open-external"]'),
    };
  };

  // 擁有者 12-04：對話框式的卡（標題＋一句＋「繼續」），不是一整頁
  it('LINE 內建瀏覽器：卡「即將轉至系統瀏覽器」＋「繼續」，鈕帶 openExternalBrowser=1、保留 t', () => {
    vi.stubGlobal('navigator', { ...navigator, userAgent: LINE_UA });
    history.replaceState(null, '', `/join?t=${TOKEN}`);
    const { title, message, button, dialog } = render(TOKEN);
    expect(title).toBe('即將轉至系統瀏覽器');
    expect(message).toBe('在 LINE 裡沒辦法綁定，接下來會用手機的瀏覽器打開這個連結。');
    expect(button?.textContent?.trim()).toBe('繼續');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    const href = new URL(button!.href);
    expect(href.pathname).toBe('/join');
    expect(href.searchParams.get('openExternalBrowser')).toBe('1');
    expect(href.searchParams.get('t')).toBe(TOKEN);
  });

  it('沒有 t：說連結不完整，沒有鈕', () => {
    const { title, message, button } = render(null);
    expect(title).toBe('連結不完整');
    expect(message).toBe('這個連結不完整，請向補習班再要一次。');
    expect(button).toBeNull();
  });

  it('不碰 storage（token 不外流）', () => {
    const set = vi.spyOn(Storage.prototype, 'setItem');
    vi.stubGlobal('navigator', { ...navigator, userAgent: LINE_UA });
    render(TOKEN);
    expect(set).not.toHaveBeenCalled();
  });
});

describe('externalBrowserHref', () => {
  it('已經有參數也只多加一個 openExternalBrowser=1', () => {
    expect(externalBrowserHref('https://app.example.com/join?t=x')).toBe(
      'https://app.example.com/join?t=x&openExternalBrowser=1',
    );
  });
});
