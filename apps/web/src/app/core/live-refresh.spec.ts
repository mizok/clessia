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
