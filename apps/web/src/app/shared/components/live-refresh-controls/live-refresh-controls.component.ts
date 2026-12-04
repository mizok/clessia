import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import type { LiveRefresh } from '@core/live-refresh';

/**
 * 看現況四頁色面裡的重整入口（擁有者 12-04）：放在 `app-page-open` 的預設插槽、`openSub` 之後。
 *
 * - 重整鈕：釘在色面第一列的右端（桌機＝標題那一行；手機＝第一列，家長頁是孩子 chip 那列），不另起一列
 *   （計畫席 12-05）。第一列就是標題的頁（管理端、老師課表）手機要給 h1 留右側空間（`max-wide:[&_h1]:pr-12`）。
 *   按了跑 `live.refresh()`；手動那輪還沒回完圖示轉、disabled
 * - 「資料舊了」：只在離線或連續 2 輪失敗時一行「上次更新 N 分鐘前 · 點此重試」；正常什麼都不顯示，
 *   不倒數、不寫下次更新時間（擁有者明確不要）
 */
@Component({
  selector: 'app-live-refresh-controls',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    @if (live().staleMinutes() !== null) {
      <p class="mt-3 mb-0 text-md font-medium text-band-ink" data-testid="stale">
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
      class="absolute top-5 right-[clamp(16px,4%,48px)] inline-grid size-11 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-band-ink hover:bg-white/15 disabled:cursor-default disabled:hover:bg-transparent wide:top-12"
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
