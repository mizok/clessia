import { Injectable, Injector, afterNextRender, effect, inject, signal } from '@angular/core';
import { Router } from '@angular/router';

/** 按「返回」要接回原位的名單（#3551，擁有者 12-27 選甲）。只記這三個，記的份數也就到三筆為止 */
const LISTS: readonly string[] = ['/admin/students', '/admin/parents', '/admin/courses'];

const LIST_RETURN_INFO = 'listReturn';
/** 詳情頁自己的返回連結帶這個（`[info]`／`navigate` 的 extras），才跟選單、底部列的同一個網址分得開 */
export const LIST_RETURN = { [LIST_RETURN_INFO]: true } as const;

/**
 * 按返回回到名單時，接回離開前捲到的地方（#3551）。殼在換頁時問 `topFor`、交給 `apply`；
 * 名單頁用 `restoreListScroll` 說「畫好了」。篩選、頁碼、展開由各名單的 filter-state service 還原。
 */
@Injectable({ providedIn: 'root' })
export class ListReturnService {
  private readonly router = inject(Router);
  private readonly tops = new Map<string, number>();
  /** 現在這頁是從哪個名單點進來的；離開那個名單底下就清掉 */
  private origin: string | null = null;

  /** 等名單畫好要捲到哪；null＝沒有 */
  readonly pending = signal<{ main: HTMLElement; top: number } | null>(null);
  private waiting: AbortController | null = null;

  /** `NavigationEnd` 當下叫：`from` 離開時捲到 `leftAt`，回傳 `to` 要從哪裡開始 */
  topFor(from: string, to: string, leftAt: number): number {
    if (LISTS.includes(from)) {
      this.tops.set(from, leftAt);
      this.origin = from;
    }
    const nav = this.router.lastSuccessfulNavigation();
    const info = nav?.extras.info as Record<string, unknown> | undefined;
    const back =
      nav?.trigger === 'popstate' || (info?.[LIST_RETURN_INFO] === true && this.origin === to);
    if (this.origin && !to.startsWith(`${this.origin}/`)) this.origin = null;
    return back ? (this.tops.get(to) ?? 0) : 0;
  }

  /** 捲到 `top`。資料還沒回來、內容不夠高就先停在最上面，等名單畫好；使用者先動了就算了 */
  apply(main: HTMLElement, top: number): void {
    this.cancel();
    main.scrollTop = top;
    if (top === 0) return;
    if (main.scrollTop !== top) main.scrollTop = 0;
    this.pending.set({ main, top });
    this.waiting = new AbortController();
    for (const type of ['wheel', 'pointerdown', 'keydown']) {
      main.ownerDocument.addEventListener(type, () => this.cancel(), {
        capture: true,
        passive: true,
        signal: this.waiting.signal,
      });
    }
  }

  finish(): void {
    const target = this.pending();
    this.cancel();
    if (target) target.main.scrollTop = target.top;
  }

  /** 外框重建（登出、換身分）就全部忘掉 */
  clear(): void {
    this.cancel();
    this.tops.clear();
    this.origin = null;
  }

  private cancel(): void {
    this.waiting?.abort();
    this.waiting = null;
    this.pending.set(null);
  }
}

/** 名單頁在 constructor 叫：`ready` 變 true、畫好之後，該接回原位的就捲過去（一次） */
export function restoreListScroll(ready: () => boolean): void {
  const service = inject(ListReturnService);
  const injector = inject(Injector);
  effect(() => {
    if (!service.pending() || !ready()) return;
    afterNextRender(() => service.finish(), { injector });
  });
}
