import { HttpHeaders, HttpRequest, HttpResponse } from '@angular/common/http';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { environment } from '@env/environment';

import { etagInterceptor } from '@core/etag.interceptor';
import { liveRefresh } from '@core/live-refresh';

import { LiveRefreshButtonComponent } from './live-refresh-button.component';

@Component({
  imports: [LiveRefreshButtonComponent],
  template: `<app-live-refresh-button [live]="live" />`,
})
class HostComponent {
  /** 還沒回的那一輪（`etag` 為 null 時 run 發這支）；回來時才算一輪 */
  reply = new Subject<object>();
  /** 這輪 GET 的 ETag；null＝請求懸著、等測試放行 */
  etag: string | null = null;
  runs = 0;
  readonly url = `${environment.apiUrl}/button-spec/${Math.random()}`;
  readonly live = liveRefresh(30_000, () => {
    this.runs++;
    const source =
      this.etag === null
        ? this.reply
        : etagInterceptor(new HttpRequest('GET', this.url), () =>
            of(new HttpResponse({ body: {}, headers: new HttpHeaders({ ETag: this.etag! }) })),
          );
    this.live.track(source as never).subscribe();
  });
}

describe('LiveRefreshButtonComponent（倒數重整鈕）', () => {
  let visibility: DocumentVisibilityState;
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    vi.setSystemTime(new Date('2026-12-05T10:00:00+08:00'));
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const setup = (reduced = false) => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: reduced && q.includes('reduce') }));
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    const q = (id: string) => el.querySelector(`[data-testid="${id}"]`);
    const text = (id: string) => q(id)?.textContent?.trim();
    const tick = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      fixture.detectChanges();
    };
    return { fixture, host: fixture.componentInstance, q, text, tick };
  };

  const desktop = (el: HTMLElement) => el.querySelector('[data-testid="label"] .max-wide\\:hidden');
  const mobile = (el: HTMLElement) => el.querySelector('[data-testid="label"] .wide\\:hidden');

  it('文字依秒數：桌機「25 秒後更新」、手機「25s」，每秒變；aria-label 講清楚用途', async () => {
    const { fixture, q, tick } = setup();
    const el: HTMLElement = fixture.nativeElement;
    expect(desktop(el)!.textContent).toBe('30 秒後更新');
    expect(mobile(el)!.textContent).toBe('30s');
    await tick(5000);
    expect(desktop(el)!.textContent).toBe('25 秒後更新');
    expect(mobile(el)!.textContent).toBe('25s');
    expect(q('refresh')!.getAttribute('aria-label')).toBe('每 30 秒自動更新，按一下立即更新');
  });

  it('按下去：立刻重讀、倒數歸零重起；重讀中文字「更新中…」、圖示轉、鈕不能再按', async () => {
    const { fixture, host, q, text, tick } = setup();
    const el: HTMLElement = fixture.nativeElement;
    await tick(10_000);
    expect(desktop(el)!.textContent).toBe('20 秒後更新');
    q('refresh')!.dispatchEvent(new Event('click'));
    fixture.detectChanges();
    expect(host.runs).toBe(1);
    expect(text('label')).toBe('更新中…');
    expect(q('icon')!.classList).toContain('pi-spin');
    expect((q('refresh') as HTMLButtonElement).disabled).toBe(true);
    host.reply.next({});
    host.reply.complete();
    await tick(400);
    expect(desktop(el)!.textContent).toBe('30 秒後更新');
  });

  it('按下後 400ms 內維持「更新中…」（API 很快回也一樣），之後才變回倒數', async () => {
    const { host, q, text, tick } = setup();
    host.etag = 'W/"1"'; // 同一拍就回來
    q('refresh')!.dispatchEvent(new Event('click'));
    await tick(399);
    expect(text('label')).toBe('更新中…');
    await tick(1);
    expect(text('label')).toContain('秒後更新');
  });

  it('分頁隱藏時倒數停住，顯示「暫停」', async () => {
    const { text, tick } = setup();
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(5000);
    expect(text('label')).toBe('暫停');
  });

  it('減少動態：沒有進度線；重讀中圖示不轉', async () => {
    const { host, q, text, tick } = setup(true);
    expect(q('bar')).toBeNull();
    expect(text('label')).toContain('30 秒後更新');
    host.etag = 'W/"1"';
    q('refresh')!.dispatchEvent(new Event('click'));
    await tick(10);
    expect(q('icon')!.classList).not.toContain('pi-spin');
  });

  it('手動按、資料沒變 → 藥丸正下方出「已是最新」，1.5 秒後消失；有變 → 「已更新」', async () => {
    const { host, q, text, tick } = setup();
    const click = async () => {
      q('refresh')!.dispatchEvent(new Event('click'));
      await tick(400);
    };
    host.etag = 'W/"1"';
    await click(); // 第一輪沒有可比的上一輪
    expect(text('result')).toBe('已更新');
    // 在藥丸「下方」：浮在鈕之後、absolute、靠右，不佔版面
    const result = q('result') as HTMLElement;
    expect(
      q('refresh')!.compareDocumentPosition(result) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(result.className).toContain('absolute');
    expect(result.className).toContain('top-full');
    expect(result.className).toContain('right-0');
    await tick(1500);
    expect(text('result')).toBe('');
    await click();
    expect(text('result')).toBe('已是最新');
    expect(q('result')!.getAttribute('aria-live')).toBe('polite');
    await tick(1500);
    expect(text('result')).toBe('');
    host.etag = 'W/"2"';
    await click();
    expect(text('result')).toBe('已更新');
  });

  it('自動輪詢（變或沒變）都不出字', async () => {
    const { host, text, tick } = setup();
    host.etag = 'W/"1"';
    await tick(30_000);
    await tick(30_000);
    expect(host.runs).toBe(2);
    expect(text('result')).toBe('');
  });

  it('底緣進度線隨秒數走：scaleX 隨之變大', async () => {
    const { q, tick } = setup();
    const x = () =>
      Number(/scaleX\(([\d.]+)\)/.exec((q('bar') as HTMLElement).style.transform)![1]);
    const start = x();
    await tick(15_000);
    expect(x()).toBeCloseTo(start + 0.5, 1);
  });

  it('更新中：進度線歸零（不留著走到一半的長度）、不做過場動畫', async () => {
    const { q, tick } = setup();
    await tick(15_000);
    const bar = () => q('bar') as HTMLElement;
    expect(bar().style.transform).not.toBe('scaleX(0)');
    q('refresh')!.dispatchEvent(new Event('click'));
    await tick(3000); // 請求還沒回：倒數時鐘照走，線也不能跟著長
    expect(bar().style.transform).toBe('scaleX(0)');
    expect(bar().style.transition).toBe('none');
  });

  it('按壓回饋：圓縮 .96 並加深底色（用 active，觸控也有，不只 hover）', () => {
    const { q } = setup();
    const circle = q('refresh')!.firstElementChild!; // 藥丸
    expect(circle.className).toContain('group-active:scale-[.96]');
    expect(circle.className).toContain('group-active:bg-white/60');
    expect(circle.className).toContain('duration-100');
  });
});
