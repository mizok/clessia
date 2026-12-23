import { Directive, ElementRef, inject, input } from '@angular/core';
import { Router } from '@angular/router';

import { SWIPE_DIR_INFO, type SwipeDirection } from '@core/route-transition';

/** 放手時水平位移至少這麼多才換頁（同課表週列） */
export const TAB_SWIPE_THRESHOLD_PX = 40;
/** 跟手位移上限（手指走 2px、內容走 1px） */
const FOLLOW_MAX_PX = 48;
/** iOS 從左緣往右滑是「上一頁」，那 24px 讓給系統 */
export const EDGE_GUARD_PX = 24;
/** 底部列只在這個寬度以下出現（tailwind.css 的 `--breakpoint-wide`，同 shell-layout 的 WIDE） */
const WIDE = '(min-width: 861px)';
/** 這些地方起手的水平拖曳是它們自己的：課表週列換週、輸入欄選字、滑桿 */
const OWN_GESTURE = '[data-part="dtabs"], input, textarea, select, [contenteditable]';

/**
 * 手機內容區左右滑切到底部列的鄰居頁（#3189，擁有者 12-23「像 iPod 那樣」）。掛在殼的 `<main>`，
 * 傳 `nav.bottomItems()`：左滑到下一個、右滑到上一個，兩端不循環。
 *
 * - 只在站在底部列那幾頁本身時才接（網址路徑就是其中一項）；深層頁（學生詳情等）不接
 * - 不接：滑鼠、桌機寬度（沒有底部列）、起手在 `OWN_GESTURE`、起手點到 main 之間有橫捲容器、左緣 24px
 * - 跟手位移用 `position: relative; left`，不用 transform —— transform 會讓 main 變成頁面裡
 *   fixed 元素（課表批次列、page-actions 底列）的定位框，拖的時候它們會跳位
 * - 換頁動畫交給現有 VT：方向帶在這次導航的 `extras.info`，route-transition.ts 讀它
 * - 減少動態：照切頁、不跟手（VT 那邊本來就 skip）
 *
 * `touch-action: pan-y pinch-zoom`：不宣告的話瀏覽器會把水平拖曳當成自己的手勢、送 pointercancel。
 * 橫捲表格是自己的捲動容器，觸控行為只算到它為止，不受這條影響。
 */
@Directive({
  selector: '[appTabSwipe]',
  host: {
    style: 'touch-action: pan-y pinch-zoom',
    '(pointerdown)': 'start($event)',
    '(pointermove)': 'move($event)',
    '(pointerup)': 'end($event)',
    '(pointercancel)': 'reset()',
  },
})
export class TabSwipeDirective {
  readonly items = input.required<readonly { route: string }[]>({ alias: 'appTabSwipe' });

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly router = inject(Router);
  private from: { id: number; x: number; y: number; index: number } | null = null;
  private dx = 0;

  protected start(e: PointerEvent): void {
    this.from = null;
    if (e.pointerType === 'mouse' || e.clientX < EDGE_GUARD_PX) return;
    if (globalThis.matchMedia?.(WIDE).matches) return;
    const target = e.target instanceof Element ? e.target : null;
    if (!target || target.closest(OWN_GESTURE) || this.inSideScroller(target)) return;
    const path = this.router.url.split(/[?#]/)[0];
    const index = this.items().findIndex((i) => i.route === path);
    if (index < 0) return;
    this.from = { id: e.pointerId, x: e.clientX, y: e.clientY, index };
  }

  protected move(e: PointerEvent): void {
    const from = this.from;
    if (!from || from.id !== e.pointerId) return;
    const dx = e.clientX - from.x;
    if (Math.abs(dx) <= Math.abs(e.clientY - from.y)) return;
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    this.follow(Math.max(-FOLLOW_MAX_PX, Math.min(FOLLOW_MAX_PX, dx / 2)));
  }

  protected end(e: PointerEvent): void {
    const from = this.from;
    if (!from || from.id !== e.pointerId) return this.reset();
    const dx = e.clientX - from.x;
    const swiped =
      Math.abs(dx) >= TAB_SWIPE_THRESHOLD_PX && Math.abs(dx) > Math.abs(e.clientY - from.y);
    const target = swiped ? this.items()[from.index + (dx < 0 ? 1 : -1)] : undefined;
    if (swiped) this.swallowClick();
    if (target) {
      // 換頁：跟手位移直接歸零，接下來的動作是 VT 的
      this.follow(0);
      this.from = null;
      const dir: SwipeDirection = dx < 0 ? 'next' : 'prev';
      void this.router.navigateByUrl(target.route, { info: { [SWIPE_DIR_INFO]: dir } });
      return;
    }
    this.reset();
  }

  /** 放手沒換頁（距離不夠、兩端、被取消）：滑回原位 */
  protected reset(): void {
    this.from = null;
    const was = this.dx;
    this.follow(0);
    if (was) {
      this.host.animate?.(
        [
          { position: 'relative', left: `${was}px` },
          { position: 'relative', left: '0px' },
        ],
        { duration: 150, easing: 'ease-out' },
      );
    }
  }

  private follow(px: number): void {
    this.dx = px;
    this.host.style.position = px ? 'relative' : '';
    this.host.style.left = px ? `${px}px` : '';
  }

  /** 起手點到 main 之間有真的能橫捲的容器（寬表）：那一拖是捲它。只看 overflow-x 可捲的，`truncate` 的名字不算 */
  private inSideScroller(target: Element): boolean {
    for (let el: Element | null = target; el && el !== this.host; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth && /(auto|scroll)/.test(getComputedStyle(el).overflowX)) {
        return true;
      }
    }
    return false;
  }

  /** 滑完放手那一下，部分瀏覽器仍會對起手的列送 click（點進學生詳情）；吞掉這一下 */
  private swallowClick(): void {
    const stop = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    this.host.addEventListener('click', stop, { capture: true, once: true });
    setTimeout(() => this.host.removeEventListener('click', stop, { capture: true }), 300);
  }
}
