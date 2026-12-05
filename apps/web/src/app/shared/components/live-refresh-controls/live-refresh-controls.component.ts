import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import type { LiveRefresh } from '@core/live-refresh';

/**
 * 看現況四頁色面裡的重整入口（擁有者 12-04）：放在 `app-page-open` 的預設插槽、`openSub` 之後。
 *
 * - 倒數藥丸在 `app-live-refresh-button`（放 `openAction` 插槽，副行那列右端）
 * - 「資料舊了」：只在離線或連續 2 輪失敗時一行「上次更新 N 分鐘前 · 點此重試」；正常什麼都不顯示，
 *   倒數在鈕裡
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
  `,
})
export class LiveRefreshControlsComponent {
  readonly live = input.required<LiveRefresh>();

  protected ago(): string {
    const n = this.live().staleMinutes() ?? 0;
    return n < 1 ? '不到 1 分鐘前' : ` ${n} 分鐘前`;
  }
}
