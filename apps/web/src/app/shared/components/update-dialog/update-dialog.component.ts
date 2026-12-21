import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import { AppVersionService } from '@core/app-version.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { BackdropCloseDirective } from '@shared/directives/backdrop-close.directive';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

/** 桌機（≥861）頂欄有藥丸，不開對話框 */
const WIDE = '(min-width: 861px)';

/** 別的對話框開著時，多久再看一次它關了沒 */
export const UPDATE_DIALOG_RETRY_MS = 1000;

/**
 * 手機的「有新版本」（#3086，擁有者 12-17：藥丸「也不好看，我寧可換成有圖片的 dialog」）。
 * 桌機照舊是頂欄的 `app-update-pill`；這裡只在 <wide 開。
 *
 * 時機：`showBanner()` 轉 true 時開，但畫面上已有別的對話框／drawer 開著就先不開（同
 * `AppVersionService.hasOpenOverlay()`，那裡面可能有填到一半的表單），等它關了再開。
 * 「稍後」／Esc／點外面＝`dismiss()`（這一版不再問）；`recoveryFailed()` 只有「知道了」，按了這次不再開。
 * 原生 `<dialog>`＋`showModal()`；手機貼底 sheet、方角。
 */
@Component({
  selector: 'app-update-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BackdropCloseDirective, DialogFrameComponent],
  template: `
    <dialog
      #dialog
      class="overlay-motion overlay-motion--from-bottom-narrow inset-x-0 top-auto bottom-0 m-0 max-h-[calc(100%-24px-var(--top-chrome))] w-full max-w-none overflow-y-auto overscroll-contain rounded-none border-0 bg-(--sheet-bg) outline-none p-0 text-zinc-900 backdrop:bg-zinc-900/40"
      data-testid="update-dialog"
      (backdropClose)="later()"
      (cancel)="$event.preventDefault(); later()"
      (close)="open.set(false)"
    >
      @if (open()) {
        <app-dialog-frame [title]="failed() ? '仍是舊版本' : '有新版本'" (closed)="later()">
          <div class="flex flex-col items-center gap-4 pb-2 text-center">
            <!-- 裝飾圖：標題已經說話，alt 空；不加陰影色塊 -->
            <img
              class="size-18"
              src="/illustrations/empty/update-ready-256.png"
              srcset="/illustrations/empty/update-ready-512.png 2x"
              alt=""
              decoding="async"
              data-testid="update-dialog-illustration"
            />
            <p class="m-0 text-base text-zinc-700" data-testid="update-dialog-text">
              {{
                failed()
                  ? '請手動重新整理（Cmd/Ctrl + Shift + R）'
                  : '更新後會重新整理這一頁，填到一半的內容會不見。'
              }}
            </p>
          </div>
          <ng-container dialogFoot>
            @if (failed()) {
              <button
                type="button"
                class="inline-flex h-11 flex-1 cursor-pointer items-center justify-center rounded-md border-0 bg-accent-vivid px-4 text-base font-semibold text-zinc-900"
                data-testid="update-dialog-ok"
                (click)="later()"
              >
                知道了
              </button>
            } @else {
              <button
                type="button"
                class="inline-flex h-11 flex-1 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-base font-semibold text-zinc-900"
                data-testid="update-dialog-later"
                (click)="later()"
              >
                稍後
              </button>
              <button
                type="button"
                class="inline-flex h-11 flex-1 cursor-pointer items-center justify-center rounded-md border-0 bg-accent-vivid px-4 text-base font-semibold text-zinc-900"
                data-testid="update-dialog-reload"
                (click)="version.reloadNow()"
              >
                立即更新
              </button>
            }
          </ng-container>
        </app-dialog-frame>
      }
    </dialog>
  `,
})
export class UpdateDialogComponent {
  protected readonly version = inject(AppVersionService);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  protected readonly open = signal(false);
  /** 開的當下是不是「仍是舊版本」——開著時不跟著狀態換字 */
  protected readonly failed = signal(false);
  /** 「仍是舊版本」按過知道了：這次不再開（recoveryFailed 不會自己變回 false） */
  private failedAcked = false;
  private retry: ReturnType<typeof setInterval> | null = null;

  constructor() {
    effect(() => {
      const want = this.version.showBanner();
      untracked(() => (want ? this.tryOpen() : this.stopRetry()));
    });
    inject(DestroyRef).onDestroy(() => this.stopRetry());
  }

  private tryOpen(): void {
    if (!this.version.showBanner() || this.open()) return this.stopRetry();
    if (this.version.recoveryFailed() && this.failedAcked) return this.stopRetry();
    if (globalThis.matchMedia?.(WIDE).matches) return this.stopRetry();
    if (this.version.hasOpenOverlay()) {
      // ponytail: 輪詢等別的對話框關；要省就改 MutationObserver 盯 dialog[open]／.p-drawer
      this.retry ??= setInterval(() => this.tryOpen(), UPDATE_DIALOG_RETRY_MS);
      return;
    }
    this.stopRetry();
    this.failed.set(this.version.recoveryFailed());
    this.open.set(true);
    this.dialog().nativeElement.showModal();
  }

  private stopRetry(): void {
    if (this.retry !== null) clearInterval(this.retry);
    this.retry = null;
  }

  /** 稍後／知道了／Esc／點外面／✕ */
  protected later(): void {
    if (this.failed()) this.failedAcked = true;
    else this.version.dismiss();
    // open 等 close 事件（退場完）才收：先收的話內容在退場第一格就空了（#3175）
    leaveOverlay(this.dialog().nativeElement);
  }
}
