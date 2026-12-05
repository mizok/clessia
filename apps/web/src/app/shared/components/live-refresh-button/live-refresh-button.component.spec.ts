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

  it('中間顯示距下次自動重讀的秒數，每秒更新', async () => {
    const { text, tick } = setup();
    expect(text('count')).toBe('30');
    await tick(1000);
    expect(text('count')).toBe('29');
  });

  it('按下去：立刻重讀、倒數歸零重起；重讀中環轉、數字換成 pi-refresh 圖示、鈕不能再按', async () => {
    const { fixture, host, q, text, tick } = setup();
    await tick(10_000);
    expect(text('count')).toBe('20');
    q('refresh')!.dispatchEvent(new Event('click'));
    fixture.detectChanges();
    expect(host.runs).toBe(1);
    expect(q('count')).toBeNull();
    expect(q('spinner')!.classList).toContain('pi-refresh');
    expect(q('ring')!.classList.contains('animate-spin')).toBe(true);
    expect((q('refresh') as HTMLButtonElement).disabled).toBe(true);
    host.reply.next({});
    host.reply.complete();
    await tick(400);
    expect(text('count')).toBe('30');
  });

  it('按下後 400ms 內維持重讀中外觀（API 很快回也一樣），之後才變回數字', async () => {
    const { fixture, host, q, tick } = setup();
    host.etag = 'W/"1"'; // 同一拍就回來
    q('refresh')!.dispatchEvent(new Event('click'));
    await tick(399);
    expect(q('spinner')).not.toBeNull();
    expect(q('count')).toBeNull();
    await tick(1);
    fixture.detectChanges();
    expect(q('spinner')).toBeNull();
    expect(q('count')).not.toBeNull();
  });

  it('分頁隱藏時倒數停住，顯示「—」', async () => {
    const { text, tick } = setup();
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(5000);
    expect(text('count')).toBe('—');
  });

  it('減少動態：沒有外圈，只留數字；重讀中圖示不轉', async () => {
    const { host, q, text, tick } = setup(true);
    expect(q('ring')).toBeNull();
    expect(text('count')).toBe('30');
    host.etag = 'W/"1"';
    q('refresh')!.dispatchEvent(new Event('click'));
    await tick(10);
    expect(q('spinner')!.classList).not.toContain('pi-spin');
  });

  it('手動按、資料沒變 → 鈕旁出「已是最新」，1.5 秒後消失；有變 → 「已更新」', async () => {
    const { host, q, text, tick } = setup();
    const click = async () => {
      q('refresh')!.dispatchEvent(new Event('click'));
      await tick(400);
    };
    host.etag = 'W/"1"';
    await click(); // 第一輪沒有可比的上一輪
    expect(text('result')).toBe('已更新');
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

  it('外圈進度環隨秒數走：dashoffset 隨之變小', async () => {
    const { q, tick } = setup();
    const off = () => Number(q('ring')!.getAttribute('stroke-dashoffset'));
    const start = off();
    await tick(15_000);
    expect(off()).toBeCloseTo(start / 2, 0);
  });

  it('按壓回饋：圓縮 .96 並加深底色（用 active，觸控也有，不只 hover）', () => {
    const { q } = setup();
    const circle = q('refresh')!.firstElementChild!;
    expect(circle.className).toContain('group-active:scale-[.96]');
    expect(circle.className).toContain('group-active:bg-white/60');
    expect(circle.className).toContain('duration-100');
  });
});
