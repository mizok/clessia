import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { AppVersionService } from '@core/app-version.service';

/**
 * 「有新版本 · 更新」小藥丸（#2808 的提示條改版，12-05）：放在殼層頂欄裡（ShellLayout 的頂欄、
 * PublicShell 的右上角），不再是蓋在頂欄上面的整條黃條。位置由放它的那一頁用 `class` 決定，
 * 這裡只管藥丸本身：32px 高的橘底藥丸＋小 ✕；點擊區各 44px（觸控下限），看得到的只有 32px。
 *
 * 沒有任何 PrimeNG 依賴（圖示是全域 primeicons 的 class），所以兩個殼層各掛一份不會讓初始 bundle 變大。
 */
@Component({
  selector: 'app-update-pill',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex items-center justify-center gap-0.5', role: 'status' },
  template: `
    @if (version.showBanner()) {
      @if (version.recoveryFailed()) {
        <span class="px-3 text-sm font-medium"
          >仍是舊版本，請手動重新整理（Cmd/Ctrl + Shift + R）</span
        >
      } @else {
        <button
          type="button"
          class="group inline-flex min-h-11 shrink-0 cursor-pointer items-center border-0 bg-transparent p-0"
          data-testid="update-reload"
          (click)="version.reloadNow()"
        >
          <span
            class="inline-flex h-8 items-center rounded-full bg-accent-vivid px-3 text-sm font-semibold whitespace-nowrap text-zinc-900 transition-transform duration-100 group-hover:bg-accent-vivid-2 group-active:scale-[.96]"
            >有新版本 · 更新</span
          >
        </button>
        <button
          type="button"
          class="inline-grid size-11 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-inherit opacity-70 hover:opacity-100"
          aria-label="關閉"
          (click)="version.dismiss()"
        >
          <i class="pi pi-times text-xs" aria-hidden="true"></i>
        </button>
      }
    }
  `,
})
export class UpdatePillComponent {
  protected readonly version = inject(AppVersionService);
}
