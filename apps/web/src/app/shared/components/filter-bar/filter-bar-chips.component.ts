import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

import type { ActiveFilter } from '../active-filters/active-filters.component';

/**
 * 總數行後面的生效篩選（#3062 第 4 條）：寫全名，✕ 一鍵清掉。方角。
 * 只在桌機：手機的已套用顯示是 app-filter-bar 自己的條件 chip 列（#3081 擁有者 12-17）。
 * 跟 `app-active-filters`（只在手機、圓膠囊，#2206）不同支：那支還在其他頁用，這張不動它。
 */
@Component({
  selector: 'app-filter-bar-chips',
  template: `
    @for (f of filters(); track f.key) {
      <button
        type="button"
        class="filter-bar-chips__chip inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-sm border border-solid border-zinc-300 bg-white px-2 text-sm font-medium text-zinc-900 hover:border-zinc-400 wide:min-h-6"
        data-testid="filter-chip-remove"
        [attr.aria-label]="'移除篩選：' + f.label"
        (click)="removed.emit(f.key)"
      >
        {{ f.label }}<i class="pi pi-times text-xs text-zinc-500" aria-hidden="true"></i>
      </button>
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'filter-bar-chips hidden flex-wrap items-center gap-1.5 wide:inline-flex' },
})
export class FilterBarChipsComponent {
  readonly filters = input.required<readonly ActiveFilter[]>();
  readonly removed = output<string>();
}
