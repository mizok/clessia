import { HttpHeaders, HttpRequest, HttpResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { environment } from '@env/environment';
import { NEVER, firstValueFrom, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { etagInterceptor } from './etag.interceptor';
import { liveRefresh, type LiveRefresh } from './live-refresh';

describe('liveRefresh（看現況頁自動刷新）', () => {
  let visibility: DocumentVisibilityState;
  let online: boolean;
  let live: LiveRefresh;
  let run: ReturnType<typeof vi.fn<() => void>>;

  const setVisibility = (v: DocumentVisibilityState) => {
    visibility = v;
    document.dispatchEvent(new Event('visibilitychange'));
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    visibility = 'visible';
    online = true;
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
    run = vi.fn<() => void>();
    live = TestBed.runInInjectionContext(() => liveRefresh(30_000, run));
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('看得到時每 30 秒一次', () => {
    vi.advanceTimersByTime(29_999);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(30_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('切走就停；切回來立刻一次、再重新計時', () => {
    setVisibility('hidden');
    vi.advanceTimersByTime(120_000);
    expect(run).not.toHaveBeenCalled();
    setVisibility('visible');
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('離線不打', () => {
    online = false;
    vi.advanceTimersByTime(90_000);
    expect(run).not.toHaveBeenCalled();
  });

  it('上一輪 track 的請求還沒回就跳過這輪', () => {
    const sub = live.track(NEVER).subscribe();
    vi.advanceTimersByTime(60_000);
    expect(run).not.toHaveBeenCalled();
    sub.unsubscribe();
    vi.advanceTimersByTime(30_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('頁面銷毀後不再打', () => {
    TestBed.resetTestingModule();
    vi.advanceTimersByTime(60_000);
    setVisibility('visible');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('liveRefresh 倒數與手動結果（12-05）', () => {
  let visibility: DocumentVisibilityState;
  let online: boolean;
  let live: LiveRefresh;
  let reply: unknown;
  let runs: number;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    vi.setSystemTime(new Date('2026-12-05T10:00:00+08:00'));
    visibility = 'visible';
    online = true;
    runs = 0;
    reply = { n: 1 };
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
    live = TestBed.runInInjectionContext(() =>
      liveRefresh(30_000, () => {
        runs++;
        const body = reply;
        live.track(of(body)).subscribe();
      }),
    );
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const settle = async () => {
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
  };

  it('倒數每秒遞減一', () => {
    expect(live.remaining()).toBe(30);
    vi.advanceTimersByTime(1000);
    expect(live.remaining()).toBe(29);
    vi.advanceTimersByTime(4000);
    expect(live.remaining()).toBe(25);
  });

  it('按下去倒數歸零重起（回到 30）', async () => {
    vi.advanceTimersByTime(12_000);
    expect(live.remaining()).toBe(18);
    live.refresh();
    await settle();
    await vi.advanceTimersByTimeAsync(400);
    expect(live.remaining()).toBe(30);
    expect(live.progress()).toBe(0);
  });

  it('分頁隱藏或離線：倒數停住（null＝顯示「—」）；回來重起', () => {
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(live.remaining()).toBeNull();
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(live.remaining()).toBe(30);
    online = false;
    window.dispatchEvent(new Event('offline'));
    expect(live.remaining()).toBeNull();
  });

  it('paused 時不自動重讀、倒數 null；手動照常', () => {
    TestBed.resetTestingModule();
    let paused = true;
    let n = 0;
    const l = TestBed.runInInjectionContext(() =>
      liveRefresh(
        30_000,
        () => n++,
        () => paused,
      ),
    );
    vi.advanceTimersByTime(60_000);
    expect(n).toBe(0);
    expect(l.remaining()).toBeNull();
    l.refresh();
    expect(n).toBe(1);
    paused = false;
    vi.advanceTimersByTime(30_400); // 手動那輪 400ms 後倒數重起
    expect(n).toBe(2);
  });

  it('按下後 400ms 內維持重讀中外觀，API 再快也一樣；之後才收', async () => {
    live.refresh();
    await settle();
    expect(runs).toBe(1);
    expect(live.refreshing()).toBe(true);
    await vi.advanceTimersByTimeAsync(399);
    expect(live.refreshing()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(live.refreshing()).toBe(false);
  });

  it('手動重讀、body 還是同一份引用 → lastResult＝same，1.5 秒後消失', async () => {
    live.refresh(); // 第一輪：沒有上一輪可比
    await vi.advanceTimersByTimeAsync(400);
    expect(live.lastResult()).toBe('changed');
    await vi.advanceTimersByTimeAsync(1500);
    expect(live.lastResult()).toBeNull();
    live.refresh();
    await vi.advanceTimersByTimeAsync(400);
    expect(live.lastResult()).toBe('same');
    await vi.advanceTimersByTimeAsync(1500);
    expect(live.lastResult()).toBeNull();
  });

  it('手動重讀、body 換了份 → changed', async () => {
    live.refresh();
    await vi.advanceTimersByTimeAsync(400);
    reply = { n: 2 };
    live.refresh();
    await vi.advanceTimersByTimeAsync(400);
    expect(live.lastResult()).toBe('changed');
  });

  it('自動輪詢（沒按）不設 lastResult', async () => {
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runs).toBe(2);
    expect(live.lastResult()).toBeNull();
  });
});

describe('etagInterceptor', () => {
  const req = new HttpRequest('GET', `${environment.apiUrl}/api/workbench/today?date=2026-12-04`);
  const reply = (etag: string, body: unknown) =>
    TestBed.runInInjectionContext(() =>
      firstValueFrom(
        etagInterceptor(req, () =>
          of(new HttpResponse({ body, headers: new HttpHeaders({ ETag: etag }) })),
        ),
      ),
    ) as Promise<HttpResponse<unknown>>;

  it('同一個網址 ETag 沒變 → 交回上次那份 body（引用相同）；變了 → 新的', async () => {
    const first = await reply('W/"a"', { total: 1 });
    const same = await reply('W/"a"', { total: 1 });
    expect(same.body).toBe(first.body);
    const changed = await reply('W/"b"', { total: 2 });
    expect(changed.body).toEqual({ total: 2 });
    expect(changed.body).not.toBe(first.body);
  });
});
