import { HttpHeaders, HttpRequest, HttpResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { environment } from '@env/environment';
import { NEVER, firstValueFrom, forkJoin, merge, of, type Observable } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { etagInterceptor, onEtagResult } from './etag.interceptor';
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

  // #3192 底部列分頁常駐：頁被收進快取時不銷毀，計時器照走；頁面把 paused 接到自己的 tabActive
  describe('常駐頁離開時（paused 讀 tabActive）', () => {
    let tabActive: boolean;
    let kept: ReturnType<typeof vi.fn<() => void>>;
    beforeEach(() => {
      tabActive = true;
      kept = vi.fn<() => void>();
      TestBed.runInInjectionContext(() => liveRefresh(30_000, kept, () => !tabActive));
    });

    it('tabActive=false 時 interval 到了不打；切回瀏覽器分頁也不立刻打', () => {
      tabActive = false;
      vi.advanceTimersByTime(90_000);
      setVisibility('hidden');
      setVisibility('visible');
      expect(kept).not.toHaveBeenCalled();
    });

    it('resume（tabActive=true）後下一拍照打', () => {
      tabActive = false;
      vi.advanceTimersByTime(30_000);
      tabActive = true;
      vi.advanceTimersByTime(30_000);
      expect(kept).toHaveBeenCalledTimes(1);
    });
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
  let runs: number;
  /** 這一輪 run 要打哪幾支 GET（網址＋ETag）；形狀由各條測試決定 */
  let plan: (get: (path: string, etag: string) => Observable<unknown>) => Observable<unknown>;
  let seq = 0;
  let base = '';

  /** 走真的 etagInterceptor：回應會報 same／changed 給 liveRefresh */
  const get = (path: string, etag: string) =>
    TestBed.runInInjectionContext(() =>
      etagInterceptor(new HttpRequest('GET', `${environment.apiUrl}/${base}${path}`), () =>
        of(new HttpResponse({ body: {}, headers: new HttpHeaders({ ETag: etag }) })),
      ),
    ) as Observable<unknown>;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    vi.setSystemTime(new Date('2026-12-05T10:00:00+08:00'));
    visibility = 'visible';
    online = true;
    runs = 0;
    base = `t${++seq}/`; // etag 比對記在模組裡：每條測試用自己的網址
    plan = (g) => g('a', 'W/"1"');
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
    live = TestBed.runInInjectionContext(() =>
      liveRefresh(30_000, () => {
        runs++;
        live.track(plan(get)).subscribe();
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
  /** 手動按一下、等收完 */
  const press = async () => {
    live.refresh();
    await vi.advanceTimersByTimeAsync(400);
  };

  it('倒數從 30 起、每秒遞減一', () => {
    expect(live.remaining()).toBe(30);
    vi.advanceTimersByTime(1000);
    expect(live.remaining()).toBe(29);
    vi.advanceTimersByTime(4000);
    expect(live.remaining()).toBe(25);
  });

  it('秒數往上進位：剩 28.5 秒顯示 29', () => {
    vi.setSystemTime(Date.now() + 500); // 計時器晚了半秒
    vi.advanceTimersByTime(1000);
    expect(live.remaining()).toBe(29);
  });

  it('外圈進度走了幾成：0 → 一半 → 近滿', () => {
    expect(live.progress()).toBe(0);
    vi.advanceTimersByTime(15_000);
    expect(live.progress()).toBeCloseTo(0.5, 2);
    vi.advanceTimersByTime(14_000);
    expect(live.progress()).toBeCloseTo(29 / 30, 2);
  });

  it('按下去當下倒數就歸零重起（不等重讀結束）', () => {
    vi.advanceTimersByTime(12_000);
    expect(live.remaining()).toBe(18);
    live.refresh();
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

  it('手動：第一次 changed、ETag 沒變再按 → same；1.5 秒後消失', async () => {
    await press();
    expect(live.lastResult()).toBe('changed');
    await vi.advanceTimersByTimeAsync(1500);
    expect(live.lastResult()).toBeNull();
    await press();
    expect(live.lastResult()).toBe('same');
    await vi.advanceTimersByTimeAsync(1500);
    expect(live.lastResult()).toBeNull();
  });

  it('手動：有一個 ETag 換了 → changed', async () => {
    await press();
    plan = (g) => g('a', 'W/"2"');
    await press();
    expect(live.lastResult()).toBe('changed');
  });

  it('家長到班的 forkJoin 形狀：每輪新陣列、但三支 ETag 都沒變 → same', async () => {
    plan = (g) => forkJoin([g('records', 'W/"r"'), g('checkins', 'W/"c"'), g('today', 'W/"t"')]);
    await press();
    await press();
    expect(live.lastResult()).toBe('same');
    plan = (g) => forkJoin([g('records', 'W/"r"'), g('checkins', 'W/"c2"'), g('today', 'W/"t"')]);
    await press();
    expect(live.lastResult()).toBe('changed');
  });

  it('家長首頁七支各自 track、每輪到達順序不同、都沒變 → same；順序一換不影響', async () => {
    const paths = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    let order = paths;
    plan = (g) => merge(...order.map((p) => g(p, `W/"${p}"`)));
    await press();
    order = [...paths].reverse();
    await press();
    expect(live.lastResult()).toBe('same');
    order = ['d', 'a', 'g', 'b', 'f', 'c', 'e'];
    await press();
    expect(live.lastResult()).toBe('same');
  });

  it('這輪一個 GET 都沒發 → 不出字', async () => {
    plan = () => of(null);
    await press();
    await press();
    expect(live.lastResult()).toBeNull();
  });

  it('回應沒帶 ETag：算 changed（看不出有沒有變，不能當 same）', async () => {
    const noEtag = (path: string) =>
      TestBed.runInInjectionContext(() =>
        etagInterceptor(new HttpRequest('GET', `${environment.apiUrl}/${base}${path}`), () =>
          of(new HttpResponse({ body: {} })),
        ),
      ) as Observable<unknown>;
    plan = () => noEtag('x');
    await press();
    await press(); // 同一網址再來一次，仍不是 same
    expect(live.lastResult()).toBe('changed');
    // 攔截器本身也會報
    const seen: string[] = [];
    const off = onEtagResult((r) => seen.push(r));
    noEtag('y').subscribe();
    off();
    expect(seen).toEqual(['changed']);
  });

  it('頁面銷毀後不再收 ETag 標記（offEtag 有取消監聽）', async () => {
    TestBed.resetTestingModule(); // 銷毀頁面
    plan = (g) => g('a', 'W/"1"');
    await press(); // 銷毀後手動重讀：若監聽還在，會收到標記而出字
    expect(live.lastResult()).toBeNull();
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
