import {
  DestroyRef,
  Directive,
  ElementRef,
  Injector,
  afterNextRender,
  effect,
  inject,
  input,
} from '@angular/core';

import type { LiveRefresh } from '@core/live-refresh';

/** 放手觸發的拉距（已乘阻尼） */
export const PULL_THRESHOLD_PX = 64;
const PULL_MAX_PX = 96;
/** 手指拉 1px、指示走 0.5px —— 拉起來有「重量」 */
const DAMPING = 0.5;

/**
 * 手機下拉重新整理（擁有者 12-04，看現況四頁）：掛在頁面的色面 `app-page-open` 上，傳那頁的 `liveRefresh`。
 *
 * - 手勢聽的是**捲動容器**（往上找第一個 overflow-y 可捲的祖先，殼的 `main`；找不到用 `document.scrollingElement`），
 *   所以從頁面任何地方往下拉都算；只有 `scrollTop === 0` 時按下才啟動
 * - 拉動時頂端一個小圓（旋轉圖示跟著拉距走，不寫字）；過閾值放手跑 `live.refresh()`，轉到 `refreshing` 變 false
 * - 桌機（`pointer: fine`）不掛 —— 有標題列鈕
 *
 * 不擋原生捲動（passive listener）：殼的 `main` 不是根捲動容器，瀏覽器自己的下拉重整本來就不會在這裡觸發。
 */
@Directive({
  selector: '[appPullToRefresh]',
  host: { style: 'position: relative' },
})
export class PullToRefreshDirective {
  readonly live = input.required<LiveRefresh>({ alias: 'appPullToRefresh' });

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly destroyRef = inject(DestroyRef);
  private indicator?: HTMLElement;
  private icon?: HTMLElement;

  constructor() {
    if (globalThis.matchMedia?.('(pointer: fine)').matches) return;
    const injector = inject(Injector);
    afterNextRender(() => this.attach(), { injector });
    effect(() => {
      if (!this.live().refreshing()) this.show(0, false);
    });
  }

  private attach(): void {
    const scroller = scrollParent(this.host);
    let startY: number | null = null;
    let pull = 0;
    const start = (e: TouchEvent) => {
      // 彈層（原生 dialog）裡往下拉是捲彈層自己的內容，不是重整底下的頁（#3670）
      const inDialog = e.target instanceof Element && e.target.closest('dialog') !== null;
      startY =
        !inDialog && scroller.scrollTop <= 0 && !this.live().refreshing()
          ? e.touches[0].clientY
          : null;
      pull = 0;
    };
    const move = (e: TouchEvent) => {
      if (startY === null) return;
      pull = Math.min(PULL_MAX_PX, Math.max(0, (e.touches[0].clientY - startY) * DAMPING));
      this.show(pull, false);
    };
    const end = () => {
      if (startY === null) return;
      startY = null;
      if (pull < PULL_THRESHOLD_PX) {
        this.show(0, false);
        return;
      }
      this.show(PULL_THRESHOLD_PX, true);
      this.live().refresh();
      // 沒發出請求就同步收掉了（effect 看不到 true→false），自己收
      if (!this.live().refreshing()) this.show(0, false);
    };
    const opts = { passive: true };
    scroller.addEventListener('touchstart', start, opts);
    scroller.addEventListener('touchmove', move, opts);
    scroller.addEventListener('touchend', end, opts);
    scroller.addEventListener('touchcancel', end, opts);
    this.destroyRef.onDestroy(() => {
      scroller.removeEventListener('touchstart', start);
      scroller.removeEventListener('touchmove', move);
      scroller.removeEventListener('touchend', end);
      scroller.removeEventListener('touchcancel', end);
      this.indicator?.remove();
    });
  }

  /** 指示：0＝收起；`spinning`＝觸發後轉到重讀完成 */
  private show(pull: number, spinning: boolean): void {
    if (!this.indicator && pull === 0) return;
    if (!this.indicator) {
      this.indicator = document.createElement('div');
      this.indicator.setAttribute('aria-hidden', 'true');
      this.indicator.dataset['pull'] = '';
      Object.assign(this.indicator.style, {
        position: 'absolute',
        top: '0',
        left: '50%',
        zIndex: '20',
        width: '36px',
        height: '36px',
        marginLeft: '-18px',
        display: 'grid',
        placeItems: 'center',
        borderRadius: '9999px',
        background: '#fff',
        color: 'var(--color-zinc-900, #18181b)',
        boxShadow: '0 4px 12px -4px rgb(26 22 20 / 30%)',
        pointerEvents: 'none',
      });
      this.icon = document.createElement('i');
      this.icon.className = 'pi pi-refresh';
      this.indicator.append(this.icon);
      this.host.append(this.indicator);
    }
    const ind = this.indicator;
    ind.dataset['pull'] = spinning ? 'refreshing' : String(Math.round(pull));
    ind.style.opacity = String(Math.min(1, pull / PULL_THRESHOLD_PX));
    ind.style.transform = `translateY(${pull - 40}px)`;
    ind.style.transition =
      pull === 0 || spinning
        ? 'transform var(--motion-enter), opacity var(--motion-enter)'
        : 'none';
    this.icon!.classList.toggle('pi-spin', spinning);
    this.icon!.style.transform = spinning ? '' : `rotate(${pull * 4}deg)`;
  }
}

function scrollParent(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(p).overflowY)) return p;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}
