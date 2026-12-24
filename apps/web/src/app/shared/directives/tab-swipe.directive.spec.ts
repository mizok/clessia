import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { Component, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { SWIPE_DIR_INFO, TAB_PAGER_INFO } from '@core/route-transition';
import { TabReuseStrategy } from '@core/tab-reuse.strategy';
import { SETTLE_MS, TabSwipeDirective } from './tab-swipe.directive';

const TABS = [
  { route: '/admin/dashboard', label: '儀表板' },
  { route: '/admin/students', label: '學生' },
  { route: '/admin/sessions', label: '課表' },
  { route: '/admin/payments', label: '帳單' },
];

@Component({
  imports: [TabSwipeDirective],
  template: `
    <div data-t="shell">
      <main class="shell-content p-3 bg-zinc-50" [appTabSwipe]="tabs">
        <div data-t="row"><span data-t="name">王小明</span></div>
        <div data-part="dtabs"><button data-t="day">一</button></div>
        <input data-t="input" />
        <div data-t="editor" contenteditable="true"></div>
        <div data-t="wide" style="overflow-x: auto"><table data-t="cell"></table></div>
      </main>
    </div>
  `,
})
class HostComponent {
  readonly tabs = TABS;
  readonly swipe = viewChild.required(TabSwipeDirective);
}

const BOX = { left: 0, top: 48, width: 390, height: 700, right: 390, bottom: 748, x: 0, y: 48 };

describe('TabSwipeDirective（#3189 左右滑切底部列鄰居；#3192 真內容跟手 pager）', () => {
  let router: {
    url: string;
    navigateByUrl: Mock<
      (url: string, extras?: { info?: Record<string, unknown> }) => Promise<boolean>
    >;
  };
  let tabs: { peek: ReturnType<typeof vi.fn> };
  let el: HTMLElement;
  let host: HostComponent;
  let wide = false;
  let reduce = false;
  let clock = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    wide = false;
    reduce = false;
    clock = 0;
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: (wide && q.includes('min-width')) || (reduce && q.includes('reduce')),
    }));
    router = { url: '/admin/dashboard', navigateByUrl: vi.fn(() => Promise.resolve(true)) };
    tabs = { peek: vi.fn(() => null) };
    TestBed.configureTestingModule({
      providers: [
        { provide: Router, useValue: router },
        { provide: TabReuseStrategy, useValue: tabs },
      ],
    });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    el = fixture.nativeElement;
    host = fixture.componentInstance;
    main().getBoundingClientRect = () => BOX as DOMRect;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const q = (t: string) => el.querySelector<HTMLElement>(`[data-t="${t}"]`)!;
  const main = () => el.querySelector('main')!;
  const layer = () => el.querySelector<HTMLElement>('[data-part="tab-pager"]');

  /** 預設每一步隔 1 秒（慢慢拖，不算甩）；`dt` 可改 */
  function ptr(
    type: string,
    target: Element,
    x: number,
    y: number,
    pointerType = 'touch',
    dt = 1000,
    pointerId = 1,
  ) {
    const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
    clock += type === 'pointerdown' ? 0 : dt;
    Object.defineProperties(e, {
      pointerType: { value: pointerType },
      pointerId: { value: pointerId },
      timeStamp: { value: clock },
    });
    target.dispatchEvent(e);
  }

  /** 從 (x0, 300) 起手，水平走 dx、垂直走 dy 後放手 */
  function swipe(
    dx: number,
    { from = q('row'), x0 = 200, dy = 0, pointerType = 'touch', dt = 1000 } = {},
  ) {
    ptr('pointerdown', from, x0, 300, pointerType);
    ptr('pointermove', from, x0 + dx, 300 + dy, pointerType, dt);
    ptr('pointerup', from, x0 + dx, 300 + dy, pointerType, 0);
  }

  /** 滑完（SETTLE_MS）＋導航的 promise */
  const finish = () => vi.advanceTimersByTimeAsync(SETTLE_MS + 1);

  const wentTo = () =>
    router.navigateByUrl.mock.calls.map((c) => [c[0], c[1]?.info?.[SWIPE_DIR_INFO]]);

  describe('換不換頁（#3189 的規則照舊）', () => {
    it('儀表板左滑 → 學生（next）；課表右滑 → 學生（prev）', async () => {
      swipe(-60);
      await finish();
      router.url = '/admin/sessions';
      host.swipe().settle();
      swipe(60);
      await finish();
      expect(wentTo()).toEqual([
        ['/admin/students', 'next'],
        ['/admin/students', 'prev'],
      ]);
    });

    it('網址帶 query 也算站在那一頁（課表 ?date=…）', async () => {
      router.url = '/admin/sessions?date=2026-12-23#changes';
      swipe(-60);
      await finish();
      expect(wentTo()).toEqual([['/admin/payments', 'next']]);
    });

    it('兩端不循環：帳單左滑、儀表板右滑都不動', async () => {
      router.url = '/admin/payments';
      swipe(-60);
      await finish();
      router.url = '/admin/dashboard';
      swipe(60);
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('門檻：慢慢拖 39px 不動、40px 換頁', async () => {
      swipe(-39);
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
      swipe(-40);
      await finish();
      expect(wentTo()).toEqual([['/admin/students', 'next']]);
    });

    it('甩：距離不到 40 但夠快（≥ 0.5px/ms、≥ 12px）也換頁；太短或太慢不算', async () => {
      swipe(-11, { dt: 5 }); // 2.2px/ms 但只有 11px
      await finish();
      swipe(-20, { dt: 1000 }); // 20px、0.02px/ms
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
      swipe(-20, { dt: 20 }); // 1px/ms
      await finish();
      expect(wentTo()).toEqual([['/admin/students', 'next']]);
    });

    it('垂直比水平多（捲動）不換頁', async () => {
      swipe(-60, { dy: 61 });
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('深層頁（學生詳情）不接', async () => {
      router.url = '/admin/students/123';
      swipe(-60);
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('滑鼠拖曳不接', async () => {
      swipe(-60, { pointerType: 'mouse' });
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('桌機寬度（沒有底部列）不接', async () => {
      wide = true;
      swipe(-60);
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('起手在左緣 24px 內（iOS 返回手勢）不接；24px 起接', async () => {
      router.url = '/admin/students';
      swipe(60, { x0: 23 });
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
      swipe(60, { x0: 24 });
      await finish();
      expect(wentTo()).toEqual([['/admin/dashboard', 'prev']]);
    });

    it.each(['day', 'input', 'editor'])('起手在自己吃水平拖曳的地方（%s）不接', async (t) => {
      swipe(-60, { from: q(t) });
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('起手在真的能橫捲的容器（寬表）裡不接', async () => {
      Object.defineProperty(q('wide'), 'scrollWidth', { value: 800 });
      Object.defineProperty(q('wide'), 'clientWidth', { value: 300 });
      swipe(-60, { from: q('cell') });
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('被截斷的名字（overflow hidden、scrollWidth 較大）不算橫捲容器，照樣換頁', async () => {
      const name = q('name');
      name.style.overflow = 'hidden';
      Object.defineProperty(name, 'scrollWidth', { value: 300 });
      Object.defineProperty(name, 'clientWidth', { value: 120 });
      swipe(-60, { from: name });
      await finish();
      expect(wentTo()).toEqual([['/admin/students', 'next']]);
    });

    // 真機前提：不宣告的話瀏覽器把水平拖曳當自己的手勢、送 pointercancel，永遠滑不過去（jsdom 看不出來）
    it('main 宣告 touch-action: pan-y pinch-zoom', () => {
      // jsdom 的 CSSStyleDeclaration 不認得 touchAction，讀 style 屬性原文
      expect(main().getAttribute('style')).toMatch(/touch-action:\s*pan-y pinch-zoom/);
    });

    it('第一指按住時，第二指的 move 不讓內容位移', () => {
      ptr('pointerdown', q('row'), 200, 300, 'touch', 0, 1);
      ptr('pointermove', q('row'), 100, 300, 'touch', 1000, 2);
      expect(main().style.left).toBe('');
      ptr('pointermove', q('row'), 180, 300, 'touch', 1000, 1);
      expect(main().style.left).toBe('-20px');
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

  describe('跟手預覽（#3192）', () => {
    it('1:1 跟手：main 跟著手指走、不設上限；鄰居預覽層接在右邊', () => {
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 100, 300);
      expect(main().style.left).toBe('-200px');
      expect(layer()!.style.left).toBe(`${390 - 200}px`);
      expect(layer()!.style.top).toBe('48px');
      expect(layer()!.style.width).toBe('390px');
    });

    it('往右拖：上一頁的預覽層接在左邊', () => {
      router.url = '/admin/students';
      ptr('pointerdown', q('row'), 100, 300);
      ptr('pointermove', q('row'), 180, 300);
      expect(main().style.left).toBe('80px');
      expect(layer()!.style.left).toBe(`${-390 + 80}px`);
    });

    it('鄰居有快取：預覽層放的是那個 instance 的 host element（同一個節點，不複製）', () => {
      const cached = document.createElement('app-students-page');
      tabs.peek.mockImplementation((path: string) =>
        path === '/admin/students' ? { host: cached, scrollTop: 120 } : null,
      );
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 200, 300);
      expect(layer()!.firstElementChild).toBe(cached);
    });

    it('鄰居沒去過：骨架卡（頁名＋三條骨架列）', () => {
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 200, 300);
      const card = layer()!.querySelector('[data-part="tab-pager-skeleton"]')!;
      expect(card.querySelector('h1')!.textContent).toBe('學生');
      expect(card.querySelectorAll('.skeleton')).toHaveLength(3);
    });

    it('預覽層抄 main 的 class（留白、底色照那頁算），但拿掉帶 VT 名字的 shell-content', () => {
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 200, 300);
      expect(layer()!.classList.contains('p-3')).toBe(true);
      expect(layer()!.classList.contains('shell-content')).toBe(false);
      expect(layer()!.style.overflow).toBe('hidden');
      expect(layer()!.parentElement).toBe(q('shell'));
    });

    it('拖動中改方向：預覽層換成另一邊的鄰居', () => {
      router.url = '/admin/students';
      ptr('pointerdown', q('row'), 200, 300);
      ptr('pointermove', q('row'), 150, 300);
      expect(layer()!.textContent).toContain('課表');
      ptr('pointermove', q('row'), 260, 300);
      expect(layer()!.textContent).toContain('儀表板');
      expect(el.querySelectorAll('[data-part="tab-pager"]')).toHaveLength(1);
    });

    it('兩端沒有鄰居：橡皮筋（手指 3px 走 1px、最多 48）、沒有預覽層', () => {
      router.url = '/admin/payments';
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 240, 300);
      expect(main().style.left).toBe('-20px');
      ptr('pointermove', q('row'), 0, 300);
      expect(main().style.left).toBe('-48px');
      expect(layer()).toBeNull();
    });

    it('放手不到門檻：彈回，滑完收掉預覽層、main 歸位，不導航', async () => {
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 270, 300);
      ptr('pointerup', q('row'), 270, 300, 'touch', 0);
      expect(main().style.left).toBe('0px');
      expect(layer()).not.toBeNull();
      await finish();
      expect(layer()).toBeNull();
      expect(main().style.left).toBe('');
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('commit：滑到底才導航，info 帶方向與 VT skip 記號；導航當下快取 host 仍在預覽層（不先拿出來）', async () => {
      const cached = document.createElement('app-students-page');
      tabs.peek.mockReturnValue({ host: cached, scrollTop: 0 });
      let inLayerAtNav: boolean | null = null;
      router.navigateByUrl.mockImplementation(() => {
        inLayerAtNav = layer()?.contains(cached) ?? false;
        return new Promise(() => undefined); // 導航進行中
      });
      swipe(-60);
      expect(router.navigateByUrl).not.toHaveBeenCalled();
      expect(main().style.left).toBe('-390px');
      expect(layer()!.style.left).toBe('0px');
      await finish();
      expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/students', {
        info: { [SWIPE_DIR_INFO]: 'next', [TAB_PAGER_INFO]: true },
      });
      expect(inLayerAtNav).toBe(true);
      // outlet 接回後殼呼叫 settle
      host.swipe().settle();
      expect(layer()).toBeNull();
      expect(main().style.left).toBe('');
    });

    it('滑完導航中再起手不接（等 settle）', async () => {
      router.navigateByUrl.mockImplementation(() => new Promise(() => undefined));
      swipe(-60);
      await finish();
      router.url = '/admin/students';
      swipe(-60);
      await finish();
      expect(router.navigateByUrl).toHaveBeenCalledTimes(1);
    });

    it('滑完導航中第二指的 pointercancel：main 不被拉回（只認起手那根）', async () => {
      router.navigateByUrl.mockImplementation(() => new Promise(() => undefined));
      swipe(-60);
      await finish();
      const left = main().style.left;
      expect(left).not.toBe('');
      ptr('pointercancel', q('row'), 120, 300, 'touch', 1000, 2);
      ptr('pointerup', q('row'), 120, 300, 'touch', 1000, 2);
      await finish();
      expect(main().style.left).toBe(left);
      expect(layer()).not.toBeNull();
    });

    it('導航沒成（guard 擋、取消）：自己收掉預覽層、main 歸位', async () => {
      router.navigateByUrl.mockResolvedValue(false);
      swipe(-60);
      await finish();
      expect(layer()).toBeNull();
      expect(main().style.left).toBe('');
    });

    it('被取消（瀏覽器接手捲動）：彈回、放手也不換頁', async () => {
      ptr('pointerdown', q('row'), 200, 300);
      ptr('pointermove', q('row'), 120, 300);
      ptr('pointercancel', q('row'), 120, 300);
      await finish();
      expect(main().style.left).toBe('');
      expect(layer()).toBeNull();
      ptr('pointerup', q('row'), 120, 300);
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('減少動態：不跟手、沒有預覽，放手直接換頁（不帶 pager 記號，VT 本來就 skip）', () => {
      reduce = true;
      ptr('pointerdown', q('row'), 200, 300);
      ptr('pointermove', q('row'), 120, 300);
      expect(main().style.left).toBe('');
      expect(layer()).toBeNull();
      ptr('pointerup', q('row'), 120, 300, 'touch', 0);
      expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/students', {
        info: { [SWIPE_DIR_INFO]: 'next' },
      });
    });
  });
});
