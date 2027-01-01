import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MessageService, type ToastMessageOptions } from 'primeng/api';
import { motionMs } from '@shared/utils/motion.util';

type Kind = 'success' | 'error' | 'warn' | 'info';

/** `warning`／`danger` 不是 PrimeNG 的值，但 repo 裡有人這樣寫（#1615 盤點）；照意思歸位 */
const KIND: Record<string, Kind> = {
  success: 'success',
  error: 'error',
  danger: 'error',
  warn: 'warn',
  warning: 'warn',
  info: 'info',
};

/** A6 a6.js 的 16px 線條圖示（check／x／alert／info） */
const ICON_PATH: Record<Kind, string> = {
  success: 'M3.5 8.5l3 3 6-7',
  error: 'M4 4l8 8M12 4l-8 8',
  warn: 'M8 4.8v3.6M8 11h.01',
  info: 'M8 7.2v3.8M8 5h.01',
};

/** 退場動畫跑完才移除，多留一格的餘裕 */
const LEAVE_SLACK_MS = 20;
const MAX = 3;
/**
 * 提示要避開的底部列。整頁表單的取消／儲存列出自 `app-dialog-frame`，那個樣板對話框也在用：
 * 在樣板上加標記，電腦寬的對話框會把提示頂到畫面中間，所以只認整頁的（#3750）
 */
const DOCKS = '[data-toast-dock], .form-page .form-dialog__footer';

interface Item {
  readonly id: number;
  readonly kind: Kind;
  readonly title: string;
  readonly detail: string | null;
  readonly undo: (() => void) | null;
  /** `data.action`：自訂字的動作鈕（課程管理 K6「產生課堂」）；按了關掉 toast 再執行，不發「已復原」 */
  readonly action: { readonly label: string; readonly run: () => void } | null;
  readonly sticky: boolean;
  readonly leaving: boolean;
}

interface Clock {
  left: number;
  start: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * 全站**唯一**的 toast 出口（#1615）：掛在 `App`，所有 `MessageService.add()` 都到這裡。
 *
 * 樣式與行為照 A6（`kit.html`、`a6.css:674-689`、`a6.js:284-315`）：底部置中、灰面一種、
 * 最多 3 則、滑過或鍵盤移入暫停倒數、有 `data.undo` 給「復原」。A6 沒畫的三點由使用者裁：
 * 四種 severity 同一個灰面只換圖示色；標題一行、內文一行；錯誤 6 秒、其餘照 A6。
 *
 * **不用 `p-toast`**：root component 不加 PrimeNG UI 依賴（見 `app.component.ts`），
 * 而且它的版型、數量上限、暫停都要拆掉重做。這裡只吃 `MessageService` 的兩個 observable。
 *
 * **蓋得過對話框**：看得見的那層是 `popover="manual"`，每則新訊息都重新 `showPopover()`，
 * 才會排在最後打開的那層之上（A6 同一招）。
 *
 * **不蓋住底部那一列**：手機底部選單、頁面的動作列、整頁表單的取消／儲存列（`DOCKS`），提示一律浮在它上面。
 * 留著的提示會跟著人換頁，所以還有提示時就盯著那些列，出現、消失、變高都重量（#3750）。
 *
 * **報讀器念的是另一塊**（#2187）：popover 關著是 `display: none`、不在無障礙樹裡，而且每則訊息
 * 都先 hide 再 show —— live region 剛冒出來就帶內容，VoiceOver 常當成初始內容不念。所以 live region
 * 是常駐的 `sr-only` 區塊，不跟 popover 開關，只加減裡面的段落（新的一則＝新的一段，同字也會念）。
 */
@Component({
  selector: 'app-toast',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="toasts__live sr-only" role="status" aria-live="polite" data-testid="toast-live">
      @for (t of announced(); track t.id) {
        <p>{{ t.title }}{{ t.detail ? '，' + t.detail : '' }}</p>
      }
    </div>
    <div
      #pop
      class="toasts pointer-events-none fixed z-[25000] m-0 flex w-max max-w-[calc(100%-32px)] -translate-x-1/2 flex-col items-center gap-2 overflow-visible border-0 bg-transparent p-0 [inset:auto_auto_16px_50%]"
      popover="manual"
    >
      @for (t of items(); track t.id) {
        <div
          class="toast pointer-events-auto flex min-h-11 items-center gap-2 rounded-lg border border-zinc-300 bg-zinc-200 pl-4 text-base font-medium text-zinc-900 shadow-[0_14px_32px_-12px_rgb(26_22_20/38%),0_2px_6px_-2px_rgb(26_22_20/12%)] transition-[opacity,translate] duration-(--motion-enter) ease-[cubic-bezier(0.23,1,0.32,1)] starting:translate-y-3 starting:opacity-0 data-leaving:translate-y-1.5 data-leaving:opacity-0 data-leaving:duration-(--motion-exit) data-leaving:ease-[cubic-bezier(0.4,0,1,1)] motion-reduce:starting:translate-y-0 motion-reduce:data-leaving:translate-y-0"
          [class.pr-4]="!hasAction(t)"
          [class.pr-2]="hasAction(t)"
          [class.py-2]="!!t.detail"
          [class.toast--leaving]="t.leaving"
          [attr.data-leaving]="t.leaving ? '' : null"
          (pointerenter)="hold(t.id)"
          (pointerleave)="run(t.id)"
          (focusin)="hold(t.id)"
          (focusout)="run(t.id)"
        >
          <svg
            class="shrink-0"
            [class]="'toast__icon toast__icon--' + t.kind + ' ' + iconColor[t.kind]"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            @if (t.kind === 'warn' || t.kind === 'info') {
              <circle cx="8" cy="8" r="6.2" />
            }
            <path [attr.d]="iconPath[t.kind]" />
          </svg>
          <span class="flex min-w-0 flex-col">
            <span class="toast__title">{{ t.title }}</span>
            @if (t.detail) {
              <span class="toast__detail text-md font-normal text-zinc-600">{{ t.detail }}</span>
            }
          </span>
          @if (hasAction(t)) {
            <button
              class="toast__action min-h-11 shrink-0 wide:h-8 wide:min-h-0 cursor-pointer rounded-md border-0 bg-transparent px-3 font-bold text-zinc-900 underline underline-offset-3 hover:bg-zinc-300 focus-visible:bg-zinc-300 focus-visible:outline-none"
              type="button"
              (click)="act(t)"
            >
              {{ t.action?.label ?? (t.undo ? '復原' : '關閉') }}
            </button>
          }
        </div>
      }
    </div>
  `,
})
export class ToastComponent {
  private readonly messages = inject(MessageService);
  private readonly pop = viewChild.required<ElementRef<HTMLElement>>('pop');
  private readonly clocks = new Map<number, Clock>();
  private nextId = 0;
  private readonly docks = new Set<Element>();
  private readonly dockSize =
    typeof ResizeObserver === 'function' ? new ResizeObserver(() => this.lift()) : null;
  /** 換頁、資料到了才長出來的列。ponytail: 有提示時才開，每批 DOM 變動查一次選擇器 */
  private readonly dockAdded = new MutationObserver(() => this.watchDocks());

  protected readonly items = signal<Item[]>([]);
  /** live region 的內容：還沒走的那幾則（離場中的不算，免得念完又像是新的） */
  protected readonly announced = computed(() => this.items().filter((t) => !t.leaving));
  protected readonly iconPath = ICON_PATH;
  protected readonly iconColor: Record<Kind, string> = {
    success: 'text-success-600',
    error: 'text-error-600',
    warn: 'text-warning-600',
    info: 'text-zinc-600',
  };

  constructor() {
    inject(DestroyRef).onDestroy(() => this.unwatchDocks());
    this.messages.messageObserver
      .pipe(takeUntilDestroyed())
      .subscribe((m) => (Array.isArray(m) ? m : [m]).forEach((x) => this.show(x)));
    this.messages.clearObserver
      .pipe(takeUntilDestroyed())
      .subscribe(() => this.items().forEach((t) => this.close(t.id)));
  }

  protected hasAction(t: Item): boolean {
    return t.undo !== null || t.action !== null || t.sticky;
  }

  private show(m: ToastMessageOptions): void {
    const undo = typeof m.data?.undo === 'function' ? (m.data.undo as () => void) : null;
    const a = m.data?.action;
    const action =
      a && typeof a.label === 'string' && typeof a.run === 'function'
        ? { label: a.label as string, run: a.run as () => void }
        : null;
    const kind = KIND[m.severity ?? ''] ?? 'info';
    const item: Item = {
      id: this.nextId++,
      kind,
      title: m.summary || m.detail || '',
      detail: m.summary && m.detail ? m.detail : null,
      undo,
      action,
      sticky: !!m.sticky,
      leaving: false,
    };

    this.place();
    this.dockAdded.observe(document.body, { childList: true, subtree: true });
    const kept = this.items().filter((t) => !t.leaving);
    for (const old of kept.slice(0, Math.max(0, kept.length - MAX + 1))) this.remove(old.id);
    this.items.update((list) => [...list, item]);

    if (item.sticky) return;
    this.clocks.set(item.id, {
      left: m.life ?? (undo || action || kind === 'error' ? 6000 : 4000),
      start: 0,
    });
    this.run(item.id);
  }

  /** 重新放進頂層（蓋過最後打開的對話框） */
  private place(): void {
    const host = this.pop().nativeElement;
    if (host.matches?.(':popover-open')) host.hidePopover?.();
    host.showPopover?.();
    this.watchDocks();
  }

  /** 底部有列時浮在它上面 12px（A6 a6.js:296-300）；收起來的（電腦寬的選單）不算 */
  private lift(): void {
    const shown = [...this.docks].filter((d) => d.getClientRects().length > 0);
    const top = Math.min(window.innerHeight, ...shown.map((d) => d.getBoundingClientRect().top));
    this.pop().nativeElement.style.bottom = `${Math.max(16, window.innerHeight - top + 12)}px`;
  }

  private watchDocks(): void {
    const now = new Set(document.querySelectorAll(DOCKS));
    for (const d of this.docks) if (!now.has(d)) this.dockSize?.unobserve(d);
    // 已經在看的不能再 observe：會再通知一次
    for (const d of now) if (!this.docks.has(d)) this.dockSize?.observe(d);
    this.docks.clear();
    for (const d of now) this.docks.add(d);
    this.lift();
  }

  private unwatchDocks(): void {
    this.dockAdded.disconnect();
    this.dockSize?.disconnect();
    this.docks.clear();
  }

  protected run(id: number): void {
    const c = this.clocks.get(id);
    if (!c) return;
    clearTimeout(c.timer);
    c.start = Date.now();
    c.timer = setTimeout(() => this.close(id), c.left);
  }

  protected hold(id: number): void {
    const c = this.clocks.get(id);
    if (!c) return;
    clearTimeout(c.timer);
    c.left -= Date.now() - c.start;
  }

  protected act(t: Item): void {
    this.close(t.id);
    if (t.action) {
      t.action.run();
      return;
    }
    if (!t.undo) return;
    t.undo();
    this.show({ severity: 'success', summary: '已復原' });
  }

  private close(id: number): void {
    clearTimeout(this.clocks.get(id)?.timer);
    this.clocks.delete(id);
    this.items.update((list) => list.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
    setTimeout(() => this.remove(id), motionMs('--motion-exit') + LEAVE_SLACK_MS);
  }

  private remove(id: number): void {
    clearTimeout(this.clocks.get(id)?.timer);
    this.clocks.delete(id);
    this.items.update((list) => list.filter((t) => t.id !== id));
    if (this.items().length === 0) this.unwatchDocks();
  }
}
