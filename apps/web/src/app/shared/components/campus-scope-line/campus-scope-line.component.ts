import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';

import { CampusContextService } from '@core/campus-context.service';

/**
 * 清單頂端的一行：「只顯示 {分校} 的人員 · 切換分校」／「全部分校」（報表這類可選全部分校的頁；不加動詞，#3114 計畫席 12-18）。
 *
 * 清單依頂欄分校過濾，但頂欄在手機只是一個小字，使用者常看不出「少的人是被分校濾掉了」。
 * 「切換分校」是原生 popover invoker（`popovertarget="shell-campus"`），直接打開殼層頂欄那個
 * 分校選單，不另做一份切換器；只有一間分校時殼層沒有選單，所以不寫連結。
 * 分校清單還沒載到之前不顯示（不然會閃一下「全部分校」）。
 */
@Component({
  selector: 'app-campus-scope-line',
  template: `
    @if (text(); as t) {
      <p
        class="m-0 mt-3 text-sm font-medium text-band-ink-muted wide:text-base"
        data-testid="campus-scope-line"
      >
        {{ t }}
        @if (canSwitch()) {
          ·
          <button
            type="button"
            popovertarget="shell-campus"
            class="inline-flex min-h-11 cursor-pointer items-center border-0 bg-transparent p-0 font-[inherit] text-band-ink underline underline-offset-[3px] wide:min-h-0"
          >
            切換分校
          </button>
        }
      </p>
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CampusScopeLineComponent {
  private readonly campus = inject(CampusContextService);

  /** 「人員」「家長」 */
  readonly noun = input.required<string>();

  protected readonly text = computed(() => {
    if (this.campus.campuses().length === 0) return null;
    if (this.campus.id() === null) return '全部分校';
    const name = this.campus.name();

    return name ? `只顯示 ${name} 的${this.noun()}` : null;
  });

  protected readonly canSwitch = computed(() => this.campus.campuses().length > 1);
}
