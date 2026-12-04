import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NEVER, Subject, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { liveRefresh } from '@core/live-refresh';

import { LiveRefreshControlsComponent } from './live-refresh-controls.component';

/** 真的 liveRefresh：每輪 run 發一支請求，由測試決定它成功或失敗 */
@Component({
  imports: [LiveRefreshControlsComponent],
  template: `<app-live-refresh-controls [live]="live" />`,
})
class HostComponent {
  runs = 0;
  reply = new Subject<void>();
  readonly live = liveRefresh(30_000, () => {
    this.runs++;
    this.live.track(this.reply).subscribe({ error: () => undefined });
  });
}

describe('LiveRefreshControlsComponent（重整鈕＋資料舊了）', () => {
  const T0 = new Date('2026-12-04T10:00:00+08:00').getTime();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const setup = () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    const host = fixture.componentInstance;
    const button = () => el.querySelector<HTMLButtonElement>('[data-testid="refresh"]')!;
    const stale = () =>
      el.querySelector('[data-testid="stale"]')?.textContent?.replace(/\s+/g, ' ').trim();
    /** 這一輪回來：ok＝成功；收輪在下一個 microtask */
    const answer = async (ok: boolean) => {
      const r = host.reply;
      host.reply = new Subject<void>();
      if (ok) r.complete();
      else r.error(new Error('offline'));
      await Promise.resolve();
      fixture.detectChanges();
    };
    /** 按鈕觸發一輪並回應 */
    const round = async (ok: boolean) => {
      button().click();
      fixture.detectChanges();
      await answer(ok);
    };
    return { fixture, host, el, button, stale, answer, round };
  };

  it('按重新整理鈕 → 跑一次 run', () => {
    const { host, button } = setup();
    expect(button().getAttribute('aria-label')).toBe('重新整理');
    button().click();
    expect(host.runs).toBe(1);
  });

  it('手動那輪還沒回：鈕 disabled、圖示轉；回來後恢復', async () => {
    const { fixture, button, answer } = setup();
    button().click();
    fixture.detectChanges();
    expect(button().disabled).toBe(true);
    expect(button().querySelector('i')!.classList).toContain('pi-spin');
    await answer(true);
    expect(button().disabled).toBe(false);
    expect(button().querySelector('i')!.classList).not.toContain('pi-spin');
  });

  it('正常（成功過、只失敗一次）不顯示舊了提示', async () => {
    const { stale, round } = setup();
    await round(true);
    expect(stale()).toBeUndefined();
    await round(false);
    expect(stale()).toBeUndefined();
  });

  it('連續 2 次失敗 → 「上次更新 N 分鐘前 · 點此重試」，點了跑 run', async () => {
    const { host, el, stale, round } = setup();
    await round(true);
    vi.setSystemTime(T0 + 3 * 60_000);
    await round(false);
    await round(false);
    expect(stale()).toBe('上次更新 3 分鐘前 · 點此重試');
    const runs = host.runs;
    el.querySelector<HTMLButtonElement>('[data-testid="stale"] button')!.click();
    expect(host.runs).toBe(runs + 1);
  });

  it('舊了之後恢復成功 → 提示消失', async () => {
    const { stale, round } = setup();
    await round(true);
    await round(false);
    await round(false);
    expect(stale()).toBe('上次更新不到 1 分鐘前 · 點此重試');
    await round(true);
    expect(stale()).toBeUndefined();
  });

  it('離線（成功過）→ 立刻出提示；online 回來立刻重打一次、提示消失', async () => {
    const { fixture, host, stale, round } = setup();
    await round(true);
    let online = true;
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
    online = false;
    window.dispatchEvent(new Event('offline'));
    fixture.detectChanges();
    expect(stale()).toBe('上次更新不到 1 分鐘前 · 點此重試');

    const runs = host.runs;
    online = true;
    window.dispatchEvent(new Event('online'));
    fixture.detectChanges();
    expect(host.runs).toBe(runs + 1); // 不等下一個 30 秒
    expect(stale()).toBeUndefined();
  });

  it('從沒成功過：連續失敗也不出「上次更新 N 分鐘前」（頁面自己的讀取失敗在講）', async () => {
    const { stale, round } = setup();
    await round(false);
    await round(false);
    await round(false);
    expect(stale()).toBeUndefined();
  });

  it('switchMap 換請求（舊的被取消、新的失敗）算失敗，不把「取消」當成一輪成功', async () => {
    const { fixture, host, stale, round } = setup();
    await round(true);
    for (let i = 0; i < 2; i++) {
      const old = host.live.track(NEVER).subscribe();
      old.unsubscribe(); // switchMap：舊的先 finalize，新的同一拍才進來
      host.live.track(throwError(() => new Error('boom'))).subscribe({ error: () => undefined });
      await Promise.resolve();
      fixture.detectChanges();
    }
    expect(stale()).toBe('上次更新不到 1 分鐘前 · 點此重試');
  });

  it('run 沒發任何請求（例如還沒選孩子）→ 按了不會一直轉', () => {
    const live = TestBed.runInInjectionContext(() => liveRefresh(30_000, () => undefined));
    live.refresh();
    expect(live.refreshing()).toBe(false);
  });
});
