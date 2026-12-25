import { afterEach, beforeEach, vi } from 'vitest';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { WindowSizeDirective } from './window-size.directive';

@Component({
  standalone: true,
  imports: [WindowSizeDirective],
  template: '<div class="app" appWindowSize></div>',
})
class HostComponent {}

/**
 * 這支 directive 的**唯一重點是變數寫在哪裡**。
 *
 * 原本寫在 host（`.app`）上，而三支底部抽屜是硬寫 `[appendTo]="'body'"` 的 ——
 * 它們掛在 `.app` 外面，繼承鏈上沒有那個變數，於是永遠吃 `.drawer-auto` 的
 * fallback `calc(var(--window-height, 667px) * 0.8)` = **533.6px，鎖死**。
 *
 * 而 fallback 剛好是 iPhone SE 的高度，**所以在那台機器上這個 bug 是隱形的** ——
 * 它只在比 667px 高的螢幕上顯形，也就是幾乎每一台現代手機。
 */
describe('WindowSizeDirective', () => {
  afterEach(() => {
    document.documentElement.style.removeProperty('--window-width');
    document.documentElement.style.removeProperty('--window-height');
    document.documentElement.style.removeProperty('--keyboard-inset');
    document.documentElement.removeAttribute('data-keyboard-open');
  });

  function render() {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    return fixture.nativeElement.querySelector('.app') as HTMLElement;
  }

  it('變數寫在 documentElement 上，不是 host', () => {
    const host = render();

    expect(document.documentElement.style.getPropertyValue('--window-height')).toBe(
      `${window.innerHeight}px`,
    );
    expect(document.documentElement.style.getPropertyValue('--window-width')).toBe(
      `${window.innerWidth}px`,
    );
    // host 自己不設 —— 它靠繼承拿到同一個值
    expect(host.style.getPropertyValue('--window-height')).toBe('');
  });

  /**
   * **「.app 外面的元素也解得到」這件事沒有在這裡測，是刻意的。**
   *
   * jsdom 不傳播 CSS 自訂屬性 —— `getComputedStyle(el).getPropertyValue('--window-height')`
   * 對 `<html>` 以外的元素一律回空字串，也算不出帶自訂屬性的 `calc()`。在這裡寫那條
   * 斷言，測到的是 jsdom 的限制而不是這支 directive。
   *
   * 那一半用**瀏覽器 harness** 量了（同源 iframe 給真實 viewport 高度）：
   *
   * | 螢幕高 | 變數寫在 `.app`（修前） | 寫在 `documentElement`（修後） |
   * | --- | --- | --- |
   * | 900px | 533.6px（吃 fallback） | **720px** |
   * | 667px | 533.6px | 533.6px（fallback 剛好等於正確值） |
   *
   * 矮螢幕那一列正是這個 bug 隱形這麼久的原因：**fallback 就是 iPhone SE 的高度**。
   */
  it('視窗改變時跟著更新', () => {
    render();
    document.documentElement.style.setProperty('--window-height', '1px');

    window.dispatchEvent(new Event('resize'));

    expect(document.documentElement.style.getPropertyValue('--window-height')).toBe(
      `${window.innerHeight}px`,
    );
  });

  /**
   * 手機鍵盤（#1776）：版面視窗（innerHeight）不跟著鍵盤縮，visual viewport 會。
   * 底部抽屜要讓出「被鍵盤蓋住的那一截」，不然送出鈕在鍵盤底下。
   */
  it('--keyboard-inset＝版面視窗高 − visual viewport 的高與位移；沒有鍵盤是 0', () => {
    const vv = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0 });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    render();
    const inset = () => document.documentElement.style.getPropertyValue('--keyboard-inset');
    expect(inset()).toBe('0px');

    vv.height = window.innerHeight - 300; // 鍵盤升起
    vv.dispatchEvent(new Event('resize'));
    expect(inset()).toBe('300px');

    vv.offsetTop = 40; // iOS 捲動時 visual viewport 往下移
    vv.dispatchEvent(new Event('scroll'));
    expect(inset()).toBe('260px');
  });

  /**
   * #3168：殼層底部列看 `<html data-keyboard-open>` 收起來。原本看「輸入欄 :focus」，打卡站一進頁就
   * 程式 focus 卡號欄（掃碼器要打進去）——不開鍵盤，底部列卻永遠藏著。改成量：鍵盤真的升起才標。
   */
  it('data-keyboard-open：鍵盤升起才標、收起清掉；幾 px 的捨入抖動不算', () => {
    const vv = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0 });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    render();
    const open = () => document.documentElement.hasAttribute('data-keyboard-open');
    expect(open()).toBe(false);

    vv.height = window.innerHeight - 2; // 工具列／捨入的幾 px
    vv.dispatchEvent(new Event('resize'));
    expect(open()).toBe(false);

    vv.height = window.innerHeight - 300; // 鍵盤升起
    vv.dispatchEvent(new Event('resize'));
    expect(open()).toBe(true);

    vv.height = window.innerHeight; // 鍵盤收起
    vv.dispatchEvent(new Event('resize'));
    expect(open()).toBe(false);
  });

  // #1905：iOS 搜尋面板高度歸 0 的根源 —— 變數一旦寫成 0，用它算 max-height 的面板與對話框都塌成 0
  it('量到 0 或非有限值就不寫，保留上一個值', () => {
    render();
    const height = () => document.documentElement.style.getPropertyValue('--window-height');
    const width = () => document.documentElement.style.getPropertyValue('--window-width');
    const before = { h: height(), w: width() };
    expect(before.h).not.toBe('');

    for (const bad of [0, NaN, Infinity]) {
      const h = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(bad);
      const w = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(bad);
      window.dispatchEvent(new Event('resize'));
      expect(height()).toBe(before.h);
      expect(width()).toBe(before.w);
      h.mockRestore();
      w.mockRestore();
    }

    // 正常值照寫
    const h = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(700);
    window.dispatchEvent(new Event('resize'));
    expect(height()).toBe('700px');
    h.mockRestore();
  });

  /**
   * #2033（使用者 iPhone 實機）：主畫面 PWA 按 LINE 登入跳到 Safari，再回來，底部多一塊白。
   * iOS 在 PWA 背景期間改了視窗高，回到前景**不一定發 resize** → --window-height 停在舊值。
   * 回到前景（visibilitychange→visible、pageshow、focus）都要在下一幀重量一次。
   */
  describe('回到前景重量高度（#2033）', () => {
    const height = () => document.documentElement.style.getPropertyValue('--window-height');
    let raf: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      // rAF 立刻執行：等 iOS 版面穩定那一幀在這裡不用真的等
      raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        cb(0);
        return 0;
      });
    });
    afterEach(() => raf.mockRestore());

    for (const [name, fire] of [
      [
        'visibilitychange（回到 visible）',
        () => document.dispatchEvent(new Event('visibilitychange')),
      ],
      ['pageshow', () => window.dispatchEvent(new Event('pageshow'))],
      ['focus', () => window.dispatchEvent(new Event('focus'))],
    ] as const) {
      it(`${name}：高度變了、沒有 resize，也會更新`, () => {
        render();
        const h = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(812);
        try {
          fire();
          expect(height()).toBe('812px');
        } finally {
          h.mockRestore();
        }
      });
    }

    it('visibilitychange 變成 hidden 時不量（背景裡的高度不可信）', () => {
      render();
      const before = height();
      const vis = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      const h = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(300);
      try {
        document.dispatchEvent(new Event('visibilitychange'));
        expect(height()).toBe(before);
      } finally {
        h.mockRestore();
        vis.mockRestore();
      }
    });

    it('visualViewport 的 resize 也重量視窗高', () => {
      const vv = Object.assign(new EventTarget(), { height: 700, offsetTop: 0 });
      Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
      try {
        render();
        const h = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(790);
        try {
          vv.dispatchEvent(new Event('resize'));
          expect(height()).toBe('790px');
        } finally {
          h.mockRestore();
        }
      } finally {
        Object.defineProperty(window, 'visualViewport', { value: undefined, configurable: true });
      }
    });
  });

  /**
   * #3433：主畫面 app 旋轉後整個畫面往上跑（頂欄被切、底部列下面多一塊）——根元素被捲走了。
   * jsdom 不會真的捲：給 scrollY 一個值，看有沒有捲回 0
   */
  describe('根元素被捲走就歸零（#3433）', () => {
    let y: number;
    let scrollTo: ReturnType<typeof vi.spyOn>;
    let scrollY: ReturnType<typeof vi.spyOn>;
    const setVv = (height: number | null, offsetTop = 0) =>
      Object.defineProperty(window, 'visualViewport', {
        value:
          height === null ? undefined : Object.assign(new EventTarget(), { height, offsetTop }),
        configurable: true,
      });
    beforeEach(() => {
      y = 0;
      setVv(null);
      scrollY = vi.spyOn(window, 'scrollY', 'get').mockImplementation(() => y);
      scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(((_x: number, top: number) => {
        y = top;
      }) as typeof window.scrollTo);
    });
    afterEach(() => {
      scrollTo.mockRestore();
      scrollY.mockRestore();
      setVv(null);
    });

    it('旋轉（resize）後根停在 62 → 捲回 0', () => {
      render();
      y = 62;
      window.dispatchEvent(new Event('resize'));
      expect(y).toBe(0);
    });

    it('resize 之後系統才捲（只有 scroll 事件）→ 也捲回 0', () => {
      render();
      y = 62;
      window.dispatchEvent(new Event('scroll'));
      expect(y).toBe(0);
    });

    it('鍵盤開著不動（iOS 靠捲根讓出輸入欄），捲到底、inset 算出來是 0 也一樣；收起後歸零', () => {
      setVv(window.innerHeight - 300, 300);
      render();
      y = 200;
      window.dispatchEvent(new Event('resize'));
      window.dispatchEvent(new Event('scroll'));
      expect(y).toBe(200);

      Object.assign(window.visualViewport!, { height: window.innerHeight, offsetTop: 0 });
      window.visualViewport!.dispatchEvent(new Event('resize'));
      expect(y).toBe(0);
    });

    it('鍵盤還在升起（輸入欄剛拿到焦點、visual viewport 還沒縮）時的 scroll 不動', () => {
      render();
      const input = document.body.appendChild(document.createElement('input'));
      try {
        input.focus();
        y = 200;
        window.dispatchEvent(new Event('scroll'));
        expect(y).toBe(200);
      } finally {
        input.remove();
      }
    });
  });

  /**
   * #3132：iPhone 主畫面 PWA 旋轉。resize 發出那一刻 innerHeight 還是轉之前的值，之後也不一定再發 ——
   * 殼層高度停在舊方向，貼底的 fixed 行動列卻照新方向，底部列錯位。量的是 fixed inset:0 的量尺
   * （＝fixed 元件的包含區塊），ResizeObserver 在版面算完後通知。
   */
  describe('旋轉：量 fixed 量尺，不信 resize 當下的 innerHeight', () => {
    let notify: () => void;
    let observed: Element[];
    const Original = globalThis.ResizeObserver;
    beforeEach(() => {
      observed = [];
      globalThis.ResizeObserver = class {
        constructor(cb: ResizeObserverCallback) {
          notify = () => cb([], this as unknown as ResizeObserver);
        }
        observe(el: Element) {
          observed.push(el);
        }
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    });
    afterEach(() => {
      globalThis.ResizeObserver = Original;
    });
    const vars = () => {
      const s = document.documentElement.style;
      return `${s.getPropertyValue('--window-width')}×${s.getPropertyValue('--window-height')}`;
    };

    it('直向 390×844 轉橫向：resize 時 innerHeight 還是舊值，量尺通知後換成 844×390', () => {
      const w = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(390);
      const h = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(844);
      try {
        render();
        const ruler = observed[0] as HTMLElement;
        expect(ruler.style.position).toBe('fixed');
        const rect = vi.spyOn(ruler, 'getBoundingClientRect');
        rect.mockReturnValue({ width: 390, height: 844 } as DOMRect);
        notify();
        expect(vars()).toBe('390px×844px');

        // 轉了：fixed 的包含區塊已經是橫向，innerWidth／innerHeight 還停在直向
        rect.mockReturnValue({ width: 844, height: 390 } as DOMRect);
        window.dispatchEvent(new Event('resize'));
        notify();
        expect(vars()).toBe('844px×390px');

        // 轉回直向
        rect.mockReturnValue({ width: 390, height: 844 } as DOMRect);
        notify();
        expect(vars()).toBe('390px×844px');
      } finally {
        w.mockRestore();
        h.mockRestore();
      }
    });

    it('量尺量不到（還沒排版）就退回 innerWidth／innerHeight', () => {
      const w = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(375);
      const h = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(667);
      try {
        render();
        vi.spyOn(observed[0] as HTMLElement, 'getBoundingClientRect').mockReturnValue({
          width: 0,
          height: 0,
        } as DOMRect);
        notify();
        expect(vars()).toBe('375px×667px');
      } finally {
        w.mockRestore();
        h.mockRestore();
      }
    });

    it('元件銷毀時量尺一起拿掉', () => {
      const fixture = TestBed.createComponent(HostComponent);
      fixture.detectChanges();
      const ruler = observed[0];
      expect(document.body.contains(ruler)).toBe(true);
      fixture.destroy();
      expect(document.body.contains(ruler)).toBe(false);
    });
  });
});
