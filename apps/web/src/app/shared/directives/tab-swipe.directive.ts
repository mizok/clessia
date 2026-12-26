import { Directive, ElementRef, inject, input } from '@angular/core';
import { Router } from '@angular/router';

import { SWIPE_DIR_INFO, TAB_PAGER_INFO, type SwipeDirection } from '@core/route-transition';
import { TabReuseStrategy } from '@core/tab-reuse.strategy';
import { MOTION_BASE_MS, motionMs } from '@shared/utils/motion.util';

/** 放手時水平位移至少這麼多才換頁（同課表週列） */
export const TAB_SWIPE_THRESHOLD_PX = 40;
/** 甩：放手前的速度（px/ms）到這麼快、且至少走了 MIN_FLING_PX，距離不到門檻也換頁 */
export const FLING_PX_PER_MS = 0.5;
const MIN_FLING_PX = 12;
/** 兩端沒有鄰居：橡皮筋，手指走 3px 內容走 1px、最多 48 */
const EDGE_MAX_PX = 48;
/** iOS 從左緣往右滑是「上一頁」，那 24px 讓給系統 */
export const EDGE_GUARD_PX = 24;
/** `--arrive`（motion.md 的進場曲線）`cubic-bezier(0.23, 1, 0.32, 1)` 的起始斜率＝1/0.23 */
const ARRIVE_X1 = 0.23;
/**
 * 頁內 `position: fixed` 的停靠列（page-actions 的手機停靠列、課表批次列）：main／預覽層一上 transform，
 * 它們就改相對 main 定位、還跟著 main 的捲動走。起手時量一次、暫時釘成 absolute 在當下的畫面位置，
 * 跟著頁面一起滑；收場還原（#3200）。只列舉這個屬性，不掃 computed style。
 * **前提**：停靠列到 main（或預覽層）之間沒有定位祖先——位置是拿 main 的框算的，
 * 包在 `relative` 容器裡的停靠列加這個屬性會釘錯位置
 */
const FIXED_DOCK = '[data-fixed-dock]';
/** 底部列只在這個寬度以下出現（tailwind.css 的 `--breakpoint-wide`，同 shell-layout 的 WIDE） */
const WIDE = '(min-width: 861px)';
/** 這些地方起手的水平拖曳是它們自己的：課表週列換週、輸入欄選字、滑桿 */
const OWN_GESTURE = '[data-part="dtabs"], input, textarea, select, [contenteditable]';

interface TabItem {
  readonly route: string;
  readonly label: string;
}

/**
 * 手機內容區左右滑切到底部列的鄰居頁（#3189，擁有者 12-23「像 iPod 那樣」；#3192 改成真內容跟手的 pager）。
 * 掛在殼的 `<main>`，傳 `nav.bottomItems()`：左滑到下一個、右滑到上一個，兩端不循環。
 *
 * - 只在站在底部列那幾頁本身時才接（網址路徑就是其中一項）；深層頁（學生詳情等）不接
 * - 不接：滑鼠、桌機寬度（沒有底部列）、起手在 `OWN_GESTURE`、起手點到 main 之間有橫捲容器、左緣 24px
 * - **1:1 跟手**：目前頁跟著手指走，鄰居頁從滑動方向的邊緣一起進來（預覽層 `[data-part=tab-pager]`）。
 *   鄰居有快取（`TabReuseStrategy`）就把**那個 instance 的 host element** 放進預覽層，不複製；沒去過放骨架卡
 * - 預覽層是 main 的兄弟、`position: fixed` 疊在 main 的框上、自己 `overflow: hidden`，捲到那頁記下的位置
 * - **位移用 `transform: translate3d`**、手勢期間 `will-change: transform`，拖動中不碰 layout（#3200）。
 *   transform 會讓 main／預覽層變成 fixed 後代的 containing block：頁內停靠列（`FIXED_DOCK`）起手時釘成
 *   absolute、收場還原
 * - pointermove 合併到 rAF：一幀只寫一次 transform，用最後一個座標
 * - 放手的滑完／彈回：時長依放手速度算（`settleMotion`），曲線是 `--arrive` 的變形，起始速度接手指的速度
 * - 放手 ≥ 40px 或甩得夠快：滑完再導航，`extras.info` 帶 `TAB_PAGER_INFO` 讓這次換頁 VT skip（pager 已經動完）。
 *   **不先把 host 從預覽層拿出來**——那會閃一幀舊頁；router attach 時 `ViewContainerRef.insert` 自己把節點搬回 outlet，
 *   殼在 outlet 的 `(attach)`／`(activate)` 呼叫 `settle()` 收掉預覽層
 * - 放手不到門檻：彈回
 * - 減少動態：不跟手、沒有預覽，放手照換頁（VT 那邊本來就 skip）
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
    '(pointercancel)': 'cancel($event)',
    '(window:resize)': 'resized()',
  },
})
export class TabSwipeDirective {
  readonly items = input.required<readonly TabItem[]>({ alias: 'appTabSwipe' });

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly router = inject(Router);
  private readonly tabs = inject(TabReuseStrategy);
  private from: { id: number; x: number; y: number; index: number } | null = null;
  /** 最近一次 move 的位置與時間（算放手速度） */
  private last = { x: 0, t: 0, v: 0 };
  /** 起手時量的 main 框（拖動中 main 自己在動，不能邊拖邊量） */
  private box: DOMRect | null = null;
  private layer: HTMLElement | null = null;
  private layerFor: string | null = null;
  /** 預覽層在 main 的哪一邊：+1＝右（下一頁）、-1＝左（上一頁） */
  private side: 1 | -1 = 1;
  /** 滑完、導航中：再起手不接，等 settle */
  private busy = false;
  /** 目前畫上去的位移（transform 的 x） */
  private shown = 0;
  /** rAF 合併：還沒畫的最新位移 */
  private pendingDx = 0;
  private frame = 0;
  /** 這一拖已經開始動了（停靠列釘好、will-change 掛上） */
  private moving = false;
  /** 被釘住的停靠列與它原本的 style 屬性（main 那邊、預覽層那邊分開收） */
  private mainPins: Pin[] = [];
  private layerPins: Pin[] = [];

  protected start(e: PointerEvent, el: EventTarget | null = e.target): void {
    this.from = null;
    if (this.busy || e.pointerType === 'mouse' || e.clientX < EDGE_GUARD_PX) return;
    if (globalThis.matchMedia?.(WIDE).matches) return;
    const target = el instanceof Element ? el : null;
    if (!target || target.closest(OWN_GESTURE) || this.inSideScroller(target)) return;
    const path = this.router.url.split(/[?#]/)[0];
    const index = this.items().findIndex((i) => i.route === path);
    if (index < 0) return;
    this.from = { id: e.pointerId, x: e.clientX, y: e.clientY, index };
    this.last = { x: e.clientX, t: e.timeStamp, v: 0 };
    this.box = this.host.getBoundingClientRect();
  }

  protected move(e: PointerEvent): void {
    const from = this.from;
    if (!from || from.id !== e.pointerId) return;
    const dt = e.timeStamp - this.last.t;
    if (dt > 0) this.last = { x: e.clientX, t: e.timeStamp, v: (e.clientX - this.last.x) / dt };
    const dx = e.clientX - from.x;
    if (Math.abs(dx) <= Math.abs(e.clientY - from.y)) return;
    if (reducedMotion()) return;
    this.pendingDx = dx;
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      if (this.from) this.follow(this.pendingDx);
    });
  }

  private dropFrame(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  protected end(e: PointerEvent): void {
    const from = this.from;
    // 別根手指（或滑完導航中）的 pointerup 不關這次拖動的事
    if (!from || from.id !== e.pointerId) return;
    this.from = null;
    this.dropFrame();
    const dx = e.clientX - from.x;
    const horizontal = Math.abs(dx) > Math.abs(e.clientY - from.y);
    const flung =
      Math.abs(this.last.v) >= FLING_PX_PER_MS &&
      Math.abs(dx) >= MIN_FLING_PX &&
      Math.sign(this.last.v) === Math.sign(dx);
    const swiped = horizontal && (Math.abs(dx) >= TAB_SWIPE_THRESHOLD_PX || flung);
    const target = swiped ? this.items()[from.index + (dx < 0 ? 1 : -1)] : undefined;
    if (swiped) this.swallowClick();
    if (!target) return this.rebound();
    const dir: SwipeDirection = dx < 0 ? 'next' : 'prev';
    if (reducedMotion() || !this.box) {
      this.clearMain();
      void this.router.navigateByUrl(target.route, { info: { [SWIPE_DIR_INFO]: dir } });
      return;
    }
    void this.commit(target, dir);
  }

  protected cancel(e: PointerEvent): void {
    // 只認起手那根手指：滑完導航中第二指的 pointercancel 不能把 main 往回拉（#3196 二讀）
    if (!this.from || this.from.id !== e.pointerId) return;
    this.from = null;
    this.dropFrame();
    this.rebound();
  }

  /** 拖到一半旋轉（#3433）：起手量的框是舊寬度，預覽層與釘住的停靠列都對不上了 —— 不接著拖，直接歸位 */
  protected resized(): void {
    if (!this.from || this.host.getBoundingClientRect().width === this.box?.width) return;
    this.from = null;
    this.dropFrame();
    this.settle();
  }

  /**
   * 新頁已經接進 outlet（殼的 `(attach)`／`(activate)`）：收掉預覽層、main 歸位。
   * 接回的 host element 已被 router 搬進 main，預覽層這時是空的或只剩骨架卡。
   */
  settle(): void {
    this.busy = false;
    this.removeLayer();
    this.clearMain();
  }

  /** 放手過門檻：main 與預覽層一起滑到底，滑完才導航 */
  private async commit(target: TabItem, dir: SwipeDirection): Promise<void> {
    this.busy = true;
    this.ensureLayer(target, dir === 'next' ? 1 : -1);
    // 收尾那一碰要落在新頁上（穿到外框的話，點擊沒有對象、再滑一次會被瀏覽器當成自己的手勢）
    if (this.layer) {
      Object.assign(this.layer.style, { pointerEvents: 'auto', touchAction: 'pan-y pinch-zoom' });
    }
    const w = this.box!.width;
    const touch = await this.untilTouch(this.slide(dir === 'next' ? -w : w, this.last.v));
    const ok = await this.router
      .navigateByUrl(target.route, { info: { [SWIPE_DIR_INFO]: dir, [TAB_PAGER_INFO]: true } })
      .catch(() => false);
    // 導航沒成（被 guard 擋、被取消）：outlet 不會 attach，自己收
    if (!ok || this.busy) this.settle();
    if (touch) this.resume(touch);
  }

  /**
   * 滑完之前手指又碰了螢幕：不等動畫，馬上收尾換頁（#3201）。不然吸附多長、那段時間的操作就被吞多久
   * （再滑一次沒反應；點底部列會先換過去、再被這次的導航蓋掉）。沒碰就等滑完，回傳 undefined
   */
  private untilTouch(slid: Promise<void>): Promise<PointerEvent | undefined> {
    return new Promise((done) => {
      const onTouch = (e: PointerEvent) => finish(e);
      const finish = (e?: PointerEvent) => {
        document.removeEventListener('pointerdown', onTouch, true);
        done(e);
      };
      document.addEventListener('pointerdown', onTouch, true);
      void slid.then(() => finish());
    });
  }

  /** 收尾那一碰的手指還在螢幕上：接成下一次滑動（它按下時碰到的是舊頁，move 不會自己送到 main） */
  private resume(e: PointerEvent): void {
    try {
      this.host.setPointerCapture(e.pointerId);
    } catch {
      return; // 已經放開了
    }
    this.start(e, document.elementFromPoint(e.clientX, e.clientY));
  }

  /** 拖動中：dx 是手指走的距離 */
  private follow(dx: number): void {
    if (!this.moving) this.beginMove();
    const neighbor = this.items()[this.from!.index + (dx < 0 ? 1 : -1)];
    if (!neighbor) {
      this.removeLayer();
      this.place(Math.max(-EDGE_MAX_PX, Math.min(EDGE_MAX_PX, dx / 3)));
      return;
    }
    this.ensureLayer(neighbor, dx < 0 ? 1 : -1);
    this.place(dx);
  }

  /** 這一拖第一次要動：先量、釘 main 裡的停靠列（main 還沒 transform），再掛 will-change */
  private beginMove(): void {
    this.moving = true;
    if (this.box) this.mainPins = pinDocks(this.host, this.box);
    this.host.style.willChange = 'transform';
  }

  /** main 位移 dx，預覽層接在它的左／右邊；`motion` 給了就是放手後的動畫 */
  private place(dx: number, motion?: { ms: number; easing: string }): void {
    const t = motion ? `transform ${motion.ms}ms ${motion.easing}` : '';
    this.shown = dx;
    this.host.style.transition = t;
    this.host.style.transform = `translate3d(${dx}px, 0, 0)`;
    if (this.layer && this.box) {
      this.layer.style.transition = t;
      this.layer.style.transform = `translate3d(${this.side * this.box.width + dx}px, 0, 0)`;
    }
  }

  /** 動畫到 dx 為止，結束時 resolve（transitionend 不可靠，用計時）。`v`：放手時手指的速度（px/ms） */
  private slide(dx: number, v: number): Promise<void> {
    const distance = dx - this.shown;
    // 朝目標方向的速度；手指往反方向甩的那種當 0
    const toward = distance === 0 ? 0 : Math.max(0, v * Math.sign(distance));
    const motion = settleMotion(Math.abs(distance), toward);
    this.place(dx, motion);
    return new Promise((r) => setTimeout(r, motion.ms));
  }

  private rebound(): void {
    if (!this.host.style.transform) return;
    if (reducedMotion()) return this.settle();
    this.busy = true;
    void this.slide(0, this.last.v).then(() => this.settle());
  }

  private ensureLayer(item: TabItem, side: 1 | -1): void {
    if (this.layerFor === item.route && this.layer) return;
    this.removeLayer();
    this.side = side;
    const box = this.box;
    if (!box) return;
    const layer = document.createElement('div');
    layer.dataset['part'] = 'tab-pager';
    layer.setAttribute('aria-hidden', 'true');
    // 抄 main 的 class：has-[app-page-open] 決定的留白與底色、@container 查詢都照那一頁自己算。
    // shell-content 拿掉：它帶 view-transition-name，兩個同名會讓 VT 失敗
    layer.className = this.host.className;
    layer.classList.remove('shell-content');
    Object.assign(layer.style, {
      position: 'fixed',
      top: `${box.top}px`,
      left: `${box.left}px`,
      willChange: 'transform',
      width: `${box.width}px`,
      height: `${box.height}px`,
      overflow: 'hidden',
      pointerEvents: 'none',
      viewTransitionName: 'none',
    });
    const cached = this.tabs.peek(item.route);
    layer.append(cached?.host ?? skeletonCard(item.label));
    (this.host.parentElement ?? document.body).append(layer);
    if (cached) layer.scrollTop = cached.scrollTop;
    // 快取頁的停靠列：預覽層還沒 transform 時它還黏在畫面上，這時量、釘在層裡，跟著層一起滑
    this.layerPins = pinDocks(layer, { top: box.top, left: box.left });
    this.layer = layer;
    this.layerFor = item.route;
  }

  private removeLayer(): void {
    unpin(this.layerPins);
    this.layerPins = [];
    this.layer?.remove();
    this.layer = null;
    this.layerFor = null;
  }

  private clearMain(): void {
    unpin(this.mainPins);
    this.mainPins = [];
    this.moving = false;
    this.shown = 0;
    this.host.style.transform = '';
    this.host.style.transition = '';
    this.host.style.willChange = '';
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
    const off = () => this.host.removeEventListener('click', stop, { capture: true });
    setTimeout(off, 300);
    // 手指又按下＝接下來的 click 是新的一下，不是滑完那一下
    document.addEventListener('pointerdown', off, { capture: true, once: true });
  }
}

interface Pin {
  readonly el: HTMLElement;
  readonly style: string | null;
}

/**
 * 把 `root` 裡的停靠列釘成 absolute、留在當下的畫面位置（`root` 等一下會上 transform、成為它們的 containing block）。
 * 先全部量完再寫，不交錯讀寫。`origin`：`root` 的框左上角（畫面座標）
 */
function pinDocks(root: HTMLElement, origin: { top: number; left: number }): Pin[] {
  const docks = [...root.querySelectorAll<HTMLElement>(FIXED_DOCK)];
  const rects = docks.map((el) => el.getBoundingClientRect());
  return docks.map((el, i) => {
    const r = rects[i];
    const pin = { el, style: el.getAttribute('style') };
    Object.assign(el.style, {
      position: 'absolute',
      top: `${r.top - origin.top + root.scrollTop}px`,
      left: `${r.left - origin.left + root.scrollLeft}px`,
      width: `${r.width}px`,
      right: 'auto',
      bottom: 'auto',
    });
    return pin;
  });
}

function unpin(pins: readonly Pin[]): void {
  for (const { el, style } of pins) {
    if (style === null) el.removeAttribute('style');
    else el.setAttribute('style', style);
  }
}

/**
 * 放手後的動畫（#3200）：曲線是 `--arrive` `cubic-bezier(0.23, 1, 0.32, 1)` 的變形，起始速度接手指的速度。
 * `--arrive` 起始速度是平均速度的 1/0.23 倍，所以時長＝距離／速度 × (1/0.23)，
 * 夾在 `--motion-settle-min`／`-max`（300–540ms）之間。整段都乘全站倍率（#3201），不只上下限；
 * 夾到邊了，改調 x1 讓起始速度仍接得上（太快的甩 x1 變小、慢放 x1 變大但最多 0.5，不往回彈）。
 * `v`：朝目標方向的速度（px/ms，≥ 0）
 */
export function settleMotion(distance: number, v: number): { ms: number; easing: string } {
  const min = motionMs('--motion-settle-min');
  const max = motionMs('--motion-settle-max');
  if (distance <= 0) return { ms: min, easing: 'var(--arrive)' };
  const scale = max / MOTION_BASE_MS['--motion-settle-max'];
  const raw = v > 0 ? (distance / v / ARRIVE_X1) * scale : max;
  const ms = Math.round(Math.min(max, Math.max(min, raw)));
  // 起始斜率要是 v × ms / distance；cubic-bezier(x1, 1, …) 的起始斜率是 1/x1
  const slope = (v * ms) / distance;
  const x1 = slope > 0 ? Math.min(0.5, Math.max(0.05, 1 / slope)) : 0.5;
  return { ms, easing: `cubic-bezier(${x1.toFixed(3)}, 1, 0.32, 1)` };
}

function reducedMotion(): boolean {
  return !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 沒去過的鄰居頁：色面＋頁名＋三條骨架列。外層用 `app-page-open` 標籤（不是 Angular 元件，只是名字）：
 * 預覽層抄了 main 的 `has-[app-page-open]` 規則，這樣留白與底色跟有色面的頁一致。
 */
function skeletonCard(label: string): HTMLElement {
  const card = document.createElement('app-page-open');
  card.dataset['part'] = 'tab-pager-skeleton';
  card.className = 'block';
  card.innerHTML = `
    <section class="bg-accent-vivid bg-linear-150 from-accent-vivid to-accent-vivid-2 px-4 pt-6 pb-8 text-band-ink">
      <h1 class="m-0 text-2xl font-bold"></h1>
    </section>
    <div class="grid gap-4 px-4 pt-6">
      <span class="skeleton block h-5 w-3/4 rounded-sm"></span>
      <span class="skeleton block h-5 w-2/3 rounded-sm"></span>
      <span class="skeleton block h-5 w-1/2 rounded-sm"></span>
    </div>`;
  card.querySelector('h1')!.textContent = label;
  return card;
}
