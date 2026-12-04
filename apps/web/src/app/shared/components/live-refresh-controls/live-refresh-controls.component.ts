import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import type { LiveRefresh } from '@core/live-refresh';

/**
 * 看現況四頁色面裡的重整入口（擁有者 12-04）：放在 `app-page-open` 的預設插槽、`openSub` 之後。
 *
 * - 重整鈕：桌機釘在色面右上（標題那一行），手機排在副行下面那一列的右邊（下拉之外的第二入口）。
 *   按了跑 `live.refresh()`；手動那輪還沒回完圖示轉、disabled
 * - 「資料舊了」：只在離線或連續 2 輪失敗時一行「上次更新 N 分鐘前 · 點此重試」；正常什麼都不顯示，
 *   不倒數、不寫下次更新時間（擁有者明確不要）
 */
@Component({
  selector: 'app-live-refresh-controls',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'mt-3 flex min-h-11 items-center gap-3 wide:contents' },
  template: `
    @if (live().staleMinutes() !== null) {
      <p class="m-0 flex-1 text-md font-medium text-band-ink wide:mt-3" data-testid="stale">
        上次更新{{ ago() }} ·
        <button
          type="button"
          class="min-h-11 cursor-pointer border-0 bg-transparent p-0 font-semibold text-band-ink underline underline-offset-[3px] wide:min-h-0"
          (click)="live().refresh()"
        >
          點此重試
        </button>
      </p>
    }
    <button
      type="button"
      class="ml-auto inline-grid size-11 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-band-ink hover:bg-white/15 disabled:cursor-default disabled:hover:bg-transparent wide:absolute wide:top-12 wide:right-[clamp(16px,4%,48px)]"
      aria-label="重新整理"
      data-testid="refresh"
      [disabled]="live().refreshing()"
      (click)="live().refresh()"
    >
      <i class="pi pi-refresh text-lg" [class.pi-spin]="live().refreshing()" aria-hidden="true"></i>
    </button>
  `,
})
export class LiveRefreshControlsComponent {
  readonly live = input.required<LiveRefresh>();

  protected ago(): string {
    const n = this.live().staleMinutes() ?? 0;
    return n < 1 ? '不到 1 分鐘前' : ` ${n} 分鐘前`;
  }
}
