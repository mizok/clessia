import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { Component, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { SWIPE_DIR_INFO, TAB_PAGER_INFO } from '@core/route-transition';
import { TabReuseStrategy } from '@core/tab-reuse.strategy';
import { MOTION_BASE_MS } from '@shared/utils/motion.util';
import { TabSwipeDirective, settleMotion } from './tab-swipe.directive';

const SETTLE_MIN_MS = MOTION_BASE_MS['--motion-settle-min'];
const SETTLE_MAX_MS = MOTION_BASE_MS['--motion-settle-max'];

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
        <dialog open><p data-t="panel">面板內容</p></dialog>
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
    autoFrame = true;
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
    // pointermove 合併到 rAF（#3200）：預設每個 move 之後推一幀，讓位移畫上去
    if (type === 'pointermove' && autoFrame) vi.advanceTimersByTime(16);
  }
  let autoFrame = true;
  /** transform 的 x（沒有 transform 回 null） */
  const tx = (node: HTMLElement) => {
    const m = /translate3d\((-?[\d.]+)px/.exec(node.style.transform);
    return m ? Number(m[1]) : null;
  };

  /** 從 (x0, 300) 起手，水平走 dx、垂直走 dy 後放手 */
  function swipe(
    dx: number,
    { from = q('row'), x0 = 200, dy = 0, pointerType = 'touch', dt = 1000 } = {},
  ) {
    ptr('pointerdown', from, x0, 300, pointerType);
    ptr('pointermove', from, x0 + dx, 300 + dy, pointerType, dt);
    ptr('pointerup', from, x0 + dx, 300 + dy, pointerType, 0);
  }

  /** 滑完（時長上限 SETTLE_MAX_MS）＋導航的 promise */
  const finish = () => vi.advanceTimersByTimeAsync(SETTLE_MAX_MS + 1);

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

    it.each(['day', 'input', 'editor', 'panel'])(
      '起手在自己吃水平拖曳的地方（%s）不接',
      async (t) => {
        swipe(-60, { from: q(t) });
        await finish();
        expect(router.navigateByUrl).not.toHaveBeenCalled();
      },
    );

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
      expect(main().style.transform).toBe('');
      ptr('pointermove', q('row'), 180, 300, 'touch', 1000, 1);
      expect(tx(main())).toBe(-20);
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
      expect(tx(main())).toBe(-200);
      expect(tx(layer()!)).toBe(390 - 200);
      expect(layer()!.style.top).toBe('48px');
      expect(layer()!.style.width).toBe('390px');
    });

    it('往右拖：上一頁的預覽層接在左邊', () => {
      router.url = '/admin/students';
      ptr('pointerdown', q('row'), 100, 300);
      ptr('pointermove', q('row'), 180, 300);
      expect(tx(main())).toBe(80);
      expect(tx(layer()!)).toBe(-390 + 80);
    });

    it('鄰居有快取：預覽層放的是那個 instance 的 host element（同一個節點，不複製）', () => {
      const cached = document.createElement('app-students-page');
      tabs.peek.mockImplementation((path: string) => (path === '/admin/students' ? cached : null));
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 200, 300);
      expect(layer()!.firstElementChild).toBe(cached);
      // 從最上面露出來（#3551）
      expect(layer()!.scrollTop).toBe(0);
    });

    it('滑一半放回來：原頁捲到的位置不變（#3551）', async () => {
      main().scrollTop = 400;
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 270, 300);
      expect(main().scrollTop).toBe(400);
      ptr('pointerup', q('row'), 270, 300, 'touch', 0);
      await finish();
      expect(main().scrollTop).toBe(400);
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
      expect(tx(main())).toBe(-20);
      ptr('pointermove', q('row'), 0, 300);
      expect(tx(main())).toBe(-48);
      expect(layer()).toBeNull();
    });

    it('放手不到門檻：彈回，滑完收掉預覽層、main 歸位，不導航', async () => {
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 270, 300);
      ptr('pointerup', q('row'), 270, 300, 'touch', 0);
      expect(tx(main())).toBe(0);
      expect(layer()).not.toBeNull();
      await finish();
      expect(layer()).toBeNull();
      expect(main().style.transform).toBe('');
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('commit：滑到底才導航，info 帶方向與 VT skip 記號；導航當下快取 host 仍在預覽層（不先拿出來）', async () => {
      const cached = document.createElement('app-students-page');
      tabs.peek.mockReturnValue(cached);
      let inLayerAtNav: boolean | null = null;
      router.navigateByUrl.mockImplementation(() => {
        inLayerAtNav = layer()?.contains(cached) ?? false;
        return new Promise(() => undefined); // 導航進行中
      });
      swipe(-60);
      expect(router.navigateByUrl).not.toHaveBeenCalled();
      expect(tx(main())).toBe(-390);
      expect(tx(layer()!)).toBe(0);
      await finish();
      expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/students', {
        info: { [SWIPE_DIR_INFO]: 'next', [TAB_PAGER_INFO]: true },
      });
      expect(inLayerAtNav).toBe(true);
      // outlet 接回後殼呼叫 settle
      host.swipe().settle();
      expect(layer()).toBeNull();
      expect(main().style.transform).toBe('');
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

    describe('滑完之前手指又碰了（#3201：吸附放慢後，那段時間的操作不能被吞）', () => {
      /** 換到新頁：殼的 (attach) 會呼叫 settle */
      const arrives = () =>
        router.navigateByUrl.mockImplementation((url) => {
          router.url = url;
          host.swipe().settle();
          return Promise.resolve(true);
        });

      it('馬上收尾換頁，不等動畫；之後不會再導航一次蓋掉使用者點的', async () => {
        arrives();
        swipe(-60);
        await vi.advanceTimersByTimeAsync(50);
        expect(router.navigateByUrl).not.toHaveBeenCalled();
        ptr('pointerdown', el, 200, 760); // main 外面（底部列）
        await vi.advanceTimersByTimeAsync(0);
        expect(wentTo()).toEqual([['/admin/students', 'next']]);
        await finish();
        expect(router.navigateByUrl).toHaveBeenCalledTimes(1);
      });

      it('那一碰接成下一次滑動：連滑兩次＝換兩頁', async () => {
        arrives();
        const capture = vi.fn();
        Object.assign(main(), { setPointerCapture: capture });
        Object.assign(document, { elementFromPoint: () => q('row') });
        swipe(-60);
        await vi.advanceTimersByTimeAsync(50);
        ptr('pointerdown', layer()!, 200, 300, 'touch', 1000, 2);
        await vi.advanceTimersByTimeAsync(0);
        expect(capture).toHaveBeenCalledWith(2);
        ptr('pointermove', main(), 140, 300, 'touch', 1000, 2);
        expect(tx(main())).toBe(-60);
        ptr('pointerup', main(), 140, 300, 'touch', 0, 2);
        await finish();
        expect(wentTo().map((c) => c[0])).toEqual(['/admin/students', '/admin/sessions']);
      });

      it('手指已經放開（點一下）：只收尾，不當成滑動', async () => {
        arrives();
        Object.assign(main(), {
          setPointerCapture: () => {
            throw new DOMException('', 'NotFoundError');
          },
        });
        swipe(-60);
        await vi.advanceTimersByTimeAsync(50);
        ptr('pointerdown', layer()!, 200, 300);
        await vi.advanceTimersByTimeAsync(0);
        ptr('pointermove', main(), 100, 300);
        expect(tx(main())).toBeNull();
      });

      it('那一下的 click 不會被當成滑完的 click 吞掉', async () => {
        arrives();
        const clicked = vi.fn();
        q('row').addEventListener('click', clicked);
        swipe(-60);
        await vi.advanceTimersByTimeAsync(50);
        ptr('pointerdown', layer()!, 200, 300);
        q('row').click();
        expect(clicked).toHaveBeenCalledTimes(1);
      });

      it('滑動期間預覽層接得到手指（穿到外框的話點擊沒有對象）；拖動中不接', () => {
        ptr('pointerdown', q('row'), 300, 300);
        ptr('pointermove', q('row'), 200, 300);
        expect(layer()!.style.pointerEvents).toBe('none');
        ptr('pointerup', q('row'), 200, 300, 'touch', 0);
        expect(layer()!.style.pointerEvents).toBe('auto');
      });
    });

    it('滑完導航中第二指的 pointercancel：main 不被拉回（只認起手那根）', async () => {
      router.navigateByUrl.mockImplementation(() => new Promise(() => undefined));
      swipe(-60);
      await finish();
      const left = main().style.transform;
      expect(left).not.toBe('');
      ptr('pointercancel', q('row'), 120, 300, 'touch', 1000, 2);
      ptr('pointerup', q('row'), 120, 300, 'touch', 1000, 2);
      await finish();
      expect(main().style.transform).toBe(left);
      expect(layer()).not.toBeNull();
    });

    it('導航沒成（guard 擋、取消）：自己收掉預覽層、main 歸位', async () => {
      router.navigateByUrl.mockResolvedValue(false);
      swipe(-60);
      await finish();
      expect(layer()).toBeNull();
      expect(main().style.transform).toBe('');
    });

    it('被取消（瀏覽器接手捲動）：彈回、放手也不換頁', async () => {
      ptr('pointerdown', q('row'), 200, 300);
      ptr('pointermove', q('row'), 120, 300);
      ptr('pointercancel', q('row'), 120, 300);
      await finish();
      expect(main().style.transform).toBe('');
      expect(layer()).toBeNull();
      ptr('pointerup', q('row'), 120, 300);
      await finish();
      expect(router.navigateByUrl).not.toHaveBeenCalled();
    });

    it('拖到一半旋轉（寬度變了）：預覽層收掉、main 歸位，放手不換頁；下一次滑用新寬度（#3433）', () => {
      ptr('pointerdown', q('row'), 200, 300);
      ptr('pointermove', q('row'), 120, 300);
      // 寬度沒變的 resize（工具列收放）照樣跟手
      window.dispatchEvent(new Event('resize'));
      expect(main().style.transform).toBe('translate3d(-80px, 0, 0)');

      main().getBoundingClientRect = () => ({ ...BOX, width: 844, right: 844 }) as DOMRect;
      window.dispatchEvent(new Event('resize'));
      expect(layer()).toBeNull();
      expect(main().style.transform).toBe('');
      ptr('pointerup', q('row'), 100, 300);
      expect(router.navigateByUrl).not.toHaveBeenCalled();

      ptr('pointerdown', q('row'), 200, 300);
      ptr('pointermove', q('row'), 120, 300);
      expect(layer()!.style.transform).toBe('translate3d(764px, 0, 0)');
    });

    it('減少動態：不跟手、沒有預覽，放手直接換頁（不帶 pager 記號，VT 本來就 skip）', () => {
      reduce = true;
      ptr('pointerdown', q('row'), 200, 300);
      ptr('pointermove', q('row'), 120, 300);
      expect(main().style.transform).toBe('');
      expect(layer()).toBeNull();
      ptr('pointerup', q('row'), 120, 300, 'touch', 0);
      expect(router.navigateByUrl).toHaveBeenCalledWith('/admin/students', {
        info: { [SWIPE_DIR_INFO]: 'next' },
      });
    });
  });

  describe('拖動不碰 layout、放手延續速度（#3200）', () => {
    it('pointermove 合併到 rAF：一幀內連來三個 move 只寫一次 transform，用最後一個座標', () => {
      autoFrame = false;
      let writes = 0;
      const style = main().style;
      const real = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(style), 'transform')!;
      Object.defineProperty(style, 'transform', {
        configurable: true,
        get: () => real.get!.call(style),
        set: (v: string) => {
          writes++;
          real.set!.call(style, v);
        },
      });
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 280, 300);
      ptr('pointermove', q('row'), 250, 300);
      ptr('pointermove', q('row'), 210, 300);
      expect(writes).toBe(0);
      vi.advanceTimersByTime(16);
      expect(writes).toBe(1);
      expect(tx(main())).toBe(-90);
    });

    it('拖動期間 main 與預覽層掛 will-change: transform；彈回收場後拿掉', async () => {
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 270, 300);
      expect(main().style.willChange).toBe('transform');
      expect(layer()!.style.willChange).toBe('transform');
      ptr('pointerup', q('row'), 270, 300, 'touch', 0);
      await finish();
      expect(main().style.willChange).toBe('');
      expect(layer()).toBeNull();
    });

    it('commit 收場（殼呼叫 settle）後 will-change 也拿掉', async () => {
      router.navigateByUrl.mockImplementation(() => new Promise(() => undefined));
      swipe(-60);
      await finish();
      expect(main().style.willChange).toBe('transform');
      host.swipe().settle();
      expect(main().style.willChange).toBe('');
      expect(main().style.transform).toBe('');
    });

    it('放手時長依速度：快甩短（300）、慢放長（540），中間照「距離／速度」', () => {
      expect(settleMotion(300, 10).ms).toBe(SETTLE_MIN_MS);
      expect(settleMotion(300, 0).ms).toBe(SETTLE_MAX_MS);
      expect(settleMotion(300, 0.01).ms).toBe(SETTLE_MAX_MS);
      // 300px、3px/ms：300/3/0.23 ≈ 435ms
      expect(settleMotion(300, 3).ms).toBe(435);
    });

    it('曲線是 --arrive 的變形，起始速度接手指：沒夾到邊時就是 --arrive 的 x1（0.23）', () => {
      expect(settleMotion(300, 3).easing).toBe('cubic-bezier(0.230, 1, 0.32, 1)');
      // 慢放：x1 變大（起步慢一點）但最多 0.5
      expect(settleMotion(300, 0).easing).toBe('cubic-bezier(0.500, 1, 0.32, 1)');
    });

    it('全站倍率放慢時整段跟著放慢，起始速度仍等於手指的速度（#3201）', () => {
      const root = document.documentElement.style;
      root.setProperty('--motion-settle-min', 'calc(0.3s * 1.5)');
      root.setProperty('--motion-settle-max', 'calc(0.54s * 1.5)');
      try {
        expect(settleMotion(300, 10).ms).toBe(450);
        expect(settleMotion(300, 0).ms).toBe(810);
        const { ms, easing } = settleMotion(300, 3); // 1.0 倍是 435
        expect(ms).toBe(652);
        const x1 = Number(/cubic-bezier\(([\d.]+)/.exec(easing)![1]);
        expect(300 / ms / x1).toBeCloseTo(3, 1); // 起始斜率 1/x1 × 平均速度
      } finally {
        root.removeProperty('--motion-settle-min');
        root.removeProperty('--motion-settle-max');
      }
    });

    it('實際放手：快甩的 transition 比慢放短', () => {
      router.navigateByUrl.mockImplementation(() => new Promise(() => undefined));
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 290, 300, 'touch', 100);
      ptr('pointermove', q('row'), 200, 300, 'touch', 10); // 9px/ms
      ptr('pointerup', q('row'), 200, 300, 'touch', 0);
      const fast = Number(/transform (\d+)ms/.exec(main().style.transition)![1]);
      expect(fast).toBe(SETTLE_MIN_MS);
    });

    it('往遠離目標的方向甩、沒到甩的距離而彈回：不帶速度（當 0），時長是 SETTLE_MAX_MS', () => {
      ptr('pointerdown', q('row'), 300, 300);
      ptr('pointermove', q('row'), 305, 300, 'touch', 100);
      ptr('pointermove', q('row'), 290, 300, 'touch', 3); // 往左 5px/ms，dx −10 不到 MIN_FLING_PX
      ptr('pointerup', q('row'), 290, 300, 'touch', 0);
      expect(tx(main())).toBe(0); // 彈回
      expect(main().style.transition).toContain(`transform ${SETTLE_MAX_MS}ms`);
    });

    describe('頁內 fixed 停靠列：起手釘住、收場還原', () => {
      const DOCK_RECT = {
        top: 700,
        left: 0,
        width: 390,
        height: 48,
        right: 390,
        bottom: 748,
        x: 0,
        y: 700,
      };
      const addDock = (parent: HTMLElement) => {
        const dock = document.createElement('div');
        dock.setAttribute('data-fixed-dock', '');
        dock.getBoundingClientRect = () => DOCK_RECT as DOMRect;
        parent.append(dock);
        return dock;
      };
      /** 手勢中停靠列的畫面座標：containing block（框）左上角＋top/left－捲動＋位移 */
      const screen = (
        dock: HTMLElement,
        box: { top: number; left: number },
        scrollTop: number,
        dx: number,
      ) => ({
        y: box.top + parseFloat(dock.style.top) - scrollTop,
        x: box.left + parseFloat(dock.style.left) + dx,
      });

      it('main 裡的：手勢中改 absolute、畫面位置不變（差 ≤1px）；彈回（取消那條）收場還原 position 與 bottom', async () => {
        const dock = addDock(main());
        main().scrollTop = 120;
        const before = {
          attr: dock.getAttribute('style'),
          position: dock.style.position,
          bottom: dock.style.bottom,
        };
        ptr('pointerdown', q('row'), 300, 300);
        ptr('pointermove', q('row'), 250, 300);
        expect(dock.style.position).toBe('absolute');
        const p = screen(dock, BOX, main().scrollTop, tx(main())!);
        expect(Math.abs(p.y - DOCK_RECT.top)).toBeLessThanOrEqual(1);
        expect(Math.abs(p.x - (DOCK_RECT.left - 50))).toBeLessThanOrEqual(1);
        ptr('pointercancel', q('row'), 250, 300);
        await finish();
        expect(dock.getAttribute('style')).toBe(before.attr);
        expect(dock.style.position).toBe(before.position);
        expect(dock.style.bottom).toBe(before.bottom);
      });

      it('釘住時寫上量到的寬（停靠列是 inset-x-0，改 absolute 不帶寬會縮成內容寬）', () => {
        const dock = addDock(main());
        ptr('pointerdown', q('row'), 300, 300);
        ptr('pointermove', q('row'), 250, 300);
        expect(dock.style.width).toBe(`${DOCK_RECT.width}px`);
      });

      it('拖好幾幀再收場：只在起手釘一次，style 跟起手前相同', async () => {
        const dock = addDock(main());
        const before = dock.getAttribute('style');
        ptr('pointerdown', q('row'), 300, 300);
        ptr('pointermove', q('row'), 280, 300);
        ptr('pointermove', q('row'), 260, 300);
        ptr('pointermove', q('row'), 250, 300);
        ptr('pointercancel', q('row'), 250, 300);
        await finish();
        expect(dock.getAttribute('style')).toBe(before);
      });

      it('收場後再拖一次：停靠列照樣被釘、will-change 照樣掛上', async () => {
        const dock = addDock(main());
        ptr('pointerdown', q('row'), 300, 300);
        ptr('pointermove', q('row'), 270, 300);
        ptr('pointerup', q('row'), 270, 300, 'touch', 0);
        await finish();
        expect(dock.getAttribute('style')).toBeNull();
        ptr('pointerdown', q('row'), 300, 300);
        ptr('pointermove', q('row'), 270, 300);
        expect(dock.style.position).toBe('absolute');
        expect(main().style.willChange).toBe('transform');
      });

      it('main 裡的：commit（完成那條）殼 settle 後也還原', async () => {
        const dock = addDock(main());
        dock.style.zIndex = '5'; // 原本就有 inline style 的也要原樣還
        const before = dock.getAttribute('style');
        router.navigateByUrl.mockImplementation(() => new Promise(() => undefined));
        swipe(-60);
        await finish();
        expect(dock.style.position).toBe('absolute');
        host.swipe().settle();
        expect(dock.getAttribute('style')).toBe(before);
      });

      it('預覽層裡快取頁的：釘在層裡、跟著層滑（畫面 y 不變、x 隨層）；接回後還原', async () => {
        const cached = document.createElement('app-students-page');
        const dock = addDock(cached);
        tabs.peek.mockReturnValue(cached);
        const before = {
          attr: dock.getAttribute('style'),
          position: dock.style.position,
          bottom: dock.style.bottom,
        };
        router.navigateByUrl.mockImplementation(() => new Promise(() => undefined));
        ptr('pointerdown', q('row'), 300, 300);
        ptr('pointermove', q('row'), 200, 300);
        expect(dock.style.position).toBe('absolute');
        const p = screen(dock, BOX, layer()!.scrollTop, tx(layer()!)!);
        expect(Math.abs(p.y - DOCK_RECT.top)).toBeLessThanOrEqual(1);
        expect(Math.abs(p.x - (DOCK_RECT.left + 390 - 100))).toBeLessThanOrEqual(1);
        ptr('pointerup', q('row'), 200, 300, 'touch', 0);
        await finish();
        main().append(cached); // router attach 把 host 搬回 outlet
        host.swipe().settle();
        expect(dock.getAttribute('style')).toBe(before.attr);
        expect(dock.style.position).toBe(before.position);
        expect(dock.style.bottom).toBe(before.bottom);
      });

      it('預覽層換方向（快取頁被拿出層）：它的停靠列當下就還原', () => {
        const cached = document.createElement('app-students-page');
        const dock = addDock(cached);
        tabs.peek.mockImplementation((r: string) => (r === '/admin/students' ? cached : null));
        router.url = '/admin/sessions';
        ptr('pointerdown', q('row'), 200, 300);
        ptr('pointermove', q('row'), 260, 300); // 往右：上一頁＝學生
        expect(dock.style.position).toBe('absolute');
        ptr('pointermove', q('row'), 140, 300); // 改往左：換成下一頁
        expect(dock.getAttribute('style')).toBeNull();
      });
    });
  });
});
