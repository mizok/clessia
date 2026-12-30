import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LiveRefresh } from '@core/live-refresh';

import { PULL_THRESHOLD_PX, PullToRefreshDirective } from './pull-to-refresh.directive';

const refreshing = signal(false);
const refresh = vi.fn(() => refreshing.set(true));
const live = {
  refresh,
  refreshing,
  staleMinutes: signal(null),
  track: (s: unknown) => s,
} as unknown as LiveRefresh;

@Component({
  imports: [PullToRefreshDirective],
  template: `
    <div data-scroller style="overflow-y: auto">
      <section [appPullToRefresh]="live"><p>色面</p></section>
      <p data-body>頁面本體</p>
      <dialog open><p data-panel>面板內容</p></dialog>
    </div>
  `,
})
class HostComponent {
  readonly live = live;
}

describe('PullToRefreshDirective（手機下拉重新整理）', () => {
  beforeEach(() => {
    refresh.mockClear();
    refreshing.set(false);
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const setup = async (scrollTop: number) => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const el: HTMLElement = fixture.nativeElement;
    Object.defineProperty(el.querySelector('[data-scroller]')!, 'scrollTop', {
      value: scrollTop,
    });
    // 從頁面本體（不是色面）拉：手勢聽的是捲動容器
    const body = el.querySelector('[data-body]')!;
    const touch = (type: string, clientY?: number, on: Element = body) => {
      const e = new Event(type, { bubbles: true });
      Object.defineProperty(e, 'touches', {
        value: clientY === undefined ? [] : [{ clientY }],
      });
      on.dispatchEvent(e);
    };
    /** 手指往下拉 `fingerPx` 後放手 */
    const pull = (fingerPx: number) => {
      touch('touchstart', 100);
      touch('touchmove', 100 + fingerPx);
      touch('touchend');
    };
    return { fixture, el, touch, pull };
  };

  it('不在頂端（scrollTop > 0）往下拉 → 不啟動、不觸發', async () => {
    const { el, touch, pull } = await setup(40);
    touch('touchstart', 100);
    touch('touchmove', 400);
    expect(el.querySelector('[data-pull]')).toBeNull();
    pull(400);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('在彈出的面板（dialog）裡往下拉 → 是捲面板，不重整底下的頁（#3670）；面板外照舊', async () => {
    const { el, touch, pull } = await setup(0);
    touch('touchstart', 100, el.querySelector('[data-panel]')!);
    touch('touchmove', 100 + PULL_THRESHOLD_PX * 3);
    touch('touchend');
    expect(refresh).not.toHaveBeenCalled();
    pull(PULL_THRESHOLD_PX * 3);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('在頂端但沒拉過閾值就放手 → 指示跟著拉距走、不觸發', async () => {
    const { el, touch } = await setup(0);
    touch('touchstart', 100);
    touch('touchmove', 100 + PULL_THRESHOLD_PX); // 阻尼一半，只走到閾值一半
    expect(el.querySelector<HTMLElement>('[data-pull]')!.dataset['pull']).toBe(
      String(PULL_THRESHOLD_PX / 2),
    );
    touch('touchend');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('在頂端拉過閾值放手 → 觸發一次，指示轉到重讀完成', async () => {
    const { fixture, el, pull } = await setup(0);
    pull(PULL_THRESHOLD_PX * 3);
    expect(refresh).toHaveBeenCalledTimes(1);
    const indicator = el.querySelector<HTMLElement>('[data-pull]')!;
    expect(indicator.dataset['pull']).toBe('refreshing');
    refreshing.set(false);
    fixture.detectChanges();
    expect(indicator.dataset['pull']).toBe('0');
  });

  it('桌機（pointer: fine）不掛：拉了不出指示、不觸發', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(pointer: fine)' }));
    const { el, touch, pull } = await setup(0);
    touch('touchstart', 100);
    touch('touchmove', 400);
    expect(el.querySelector('[data-pull]')).toBeNull();
    pull(400);
    expect(refresh).not.toHaveBeenCalled();
  });
});
