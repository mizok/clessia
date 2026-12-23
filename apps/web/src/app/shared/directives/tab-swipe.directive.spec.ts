import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { SWIPE_DIR_INFO } from '@core/route-transition';
import { TabSwipeDirective } from './tab-swipe.directive';

const TABS = [
  { route: '/admin/dashboard' },
  { route: '/admin/students' },
  { route: '/admin/sessions' },
  { route: '/admin/billing' },
];

@Component({
  imports: [TabSwipeDirective],
  template: `
    <main [appTabSwipe]="tabs">
      <div data-t="row"><span data-t="name">王小明</span></div>
      <div data-part="dtabs"><button data-t="day">一</button></div>
      <input data-t="input" />
      <div data-t="editor" contenteditable="true"></div>
      <div data-t="wide" style="overflow-x: auto"><table data-t="cell"></table></div>
    </main>
  `,
})
class HostComponent {
  readonly tabs = TABS;
}

describe('TabSwipeDirective（#3189 手機內容區左右滑切到底部列鄰居）', () => {
  let router: { url: string; navigateByUrl: ReturnType<typeof vi.fn> };
  let el: HTMLElement;
  let wide = false;
  let reduce = false;

  beforeEach(() => {
    wide = false;
    reduce = false;
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: (wide && q.includes('min-width')) || (reduce && q.includes('reduce')),
    }));
    router = { url: '/admin/dashboard', navigateByUrl: vi.fn(() => Promise.resolve(true)) };
    TestBed.configureTestingModule({ providers: [{ provide: Router, useValue: router }] });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    el = fixture.nativeElement;
  });

  afterEach(() => vi.unstubAllGlobals());

  const q = (t: string) => el.querySelector<HTMLElement>(`[data-t="${t}"]`)!;
  const main = () => el.querySelector('main')!;

  function ptr(
    type: string,
    target: Element,
    x: number,
    y: number,
    pointerType = 'touch',
    pointerId = 1,
  ) {
    const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
    Object.defineProperties(e, {
      pointerType: { value: pointerType },
      pointerId: { value: pointerId },
    });
    target.dispatchEvent(e);
  }

  /** 從 (x0, 300) 起手，水平走 dx、垂直走 dy 後放手 */
  function swipe(dx: number, { from = q('row'), x0 = 200, dy = 0, pointerType = 'touch' } = {}) {
    ptr('pointerdown', from, x0, 300, pointerType);
    ptr('pointermove', from, x0 + dx, 300 + dy, pointerType);
    ptr('pointerup', from, x0 + dx, 300 + dy, pointerType);
  }

  const wentTo = () =>
    router.navigateByUrl.mock.calls.map((c) => [c[0], c[1]?.info?.[SWIPE_DIR_INFO]]);

  it('儀表板左滑 → 學生，方向 next 帶在這次導航的 info', () => {
    swipe(-60);
    expect(wentTo()).toEqual([['/admin/students', 'next']]);
  });

  it('課表右滑 → 學生，方向 prev', () => {
    router.url = '/admin/sessions';
    swipe(60);
    expect(wentTo()).toEqual([['/admin/students', 'prev']]);
  });

  it('網址帶 query 也算站在那一頁（課表 ?date=…）', () => {
    router.url = '/admin/sessions?date=2026-12-23#changes';
    swipe(-60);
    expect(wentTo()).toEqual([['/admin/billing', 'next']]);
  });

  it('兩端不循環：帳單左滑、儀表板右滑都不動', () => {
    router.url = '/admin/billing';
    swipe(-60);
    router.url = '/admin/dashboard';
    swipe(60);
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('門檻：39px 不動、40px 換頁', () => {
    swipe(-39);
    expect(router.navigateByUrl).not.toHaveBeenCalled();
    swipe(-40);
    expect(wentTo()).toEqual([['/admin/students', 'next']]);
  });

  it('垂直比水平多（捲動）不換頁', () => {
    swipe(-60, { dy: 61 });
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('深層頁（學生詳情）不接', () => {
    router.url = '/admin/students/123';
    swipe(-60);
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('滑鼠拖曳不接', () => {
    swipe(-60, { pointerType: 'mouse' });
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('桌機寬度（沒有底部列）不接', () => {
    wide = true;
    swipe(-60);
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('起手在左緣 24px 內（iOS 返回手勢）不接；24px 起接', () => {
    router.url = '/admin/students';
    swipe(60, { x0: 23 });
    expect(router.navigateByUrl).not.toHaveBeenCalled();
    swipe(60, { x0: 24 });
    expect(wentTo()).toEqual([['/admin/dashboard', 'prev']]);
  });

  it.each(['day', 'input', 'editor'])('起手在自己吃水平拖曳的地方（%s）不接', (t) => {
    swipe(-60, { from: q(t) });
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('起手在真的能橫捲的容器（寬表）裡不接', () => {
    Object.defineProperty(q('wide'), 'scrollWidth', { value: 800 });
    Object.defineProperty(q('wide'), 'clientWidth', { value: 300 });
    swipe(-60, { from: q('cell') });
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('被截斷的名字（overflow hidden、scrollWidth 較大）不算橫捲容器，照樣換頁', () => {
    const name = q('name');
    name.style.overflow = 'hidden';
    Object.defineProperty(name, 'scrollWidth', { value: 300 });
    Object.defineProperty(name, 'clientWidth', { value: 120 });
    swipe(-60, { from: name });
    expect(wentTo()).toEqual([['/admin/students', 'next']]);
  });

  it('跟手：拖動時內容區最多位移 48px，放手後歸位', () => {
    ptr('pointerdown', q('row'), 200, 300);
    ptr('pointermove', q('row'), 400, 300);
    expect(main().style.left).toBe('48px');
    ptr('pointermove', q('row'), 180, 300);
    expect(main().style.left).toBe('-10px');
    ptr('pointerup', q('row'), 180, 300);
    expect(main().style.left).toBe('');
  });

  // 真機前提：不宣告的話瀏覽器把水平拖曳當自己的手勢、送 pointercancel，永遠滑不過去（jsdom 看不出來）
  it('main 宣告 touch-action: pan-y pinch-zoom', () => {
    // jsdom 的 CSSStyleDeclaration 不認得 touchAction，讀 style 屬性原文
    expect(main().getAttribute('style')).toMatch(/touch-action:\s*pan-y pinch-zoom/);
  });

  it('第一指按住時，第二指的 move 不讓內容位移', () => {
    ptr('pointerdown', q('row'), 200, 300, 'touch', 1);
    ptr('pointermove', q('row'), 100, 300, 'touch', 2);
    expect(main().style.left).toBe('');
    ptr('pointermove', q('row'), 180, 300, 'touch', 1);
    expect(main().style.left).toBe('-10px');
  });

  it('被取消（瀏覽器接手捲動）：歸位、放手也不換頁', () => {
    ptr('pointerdown', q('row'), 200, 300);
    ptr('pointermove', q('row'), 120, 300);
    ptr('pointercancel', q('row'), 120, 300);
    expect(main().style.left).toBe('');
    ptr('pointerup', q('row'), 120, 300);
    expect(router.navigateByUrl).not.toHaveBeenCalled();
  });

  it('減少動態：照換頁，但不跟手', () => {
    reduce = true;
    ptr('pointerdown', q('row'), 200, 300);
    ptr('pointermove', q('row'), 120, 300);
    expect(main().style.left).toBe('');
    ptr('pointerup', q('row'), 120, 300);
    expect(wentTo()).toEqual([['/admin/students', 'next']]);
  });

  it('滑完放手那一下的 click 被吞掉（不會點進起手的那一列）', () => {
    const clicked = vi.fn();
    q('row').addEventListener('click', clicked);
    swipe(-60);
    q('row').click();
    expect(clicked).not.toHaveBeenCalled();
    q('row').click();
    expect(clicked).toHaveBeenCalledTimes(1);
  });
});
