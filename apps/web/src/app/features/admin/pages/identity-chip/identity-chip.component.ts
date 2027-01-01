import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';

/**
 * 「也是家長」／「也是人員」（#2920）：同一個帳號的另一個身分。
 *
 * - `id` 是 null＝沒有另一個身分，什麼都不畫
 * - `linkable`：呼叫者看得到那一頁才連（受限管理員看不到就只標字），連到那頁並直接打開那一位（`?open=`）
 * - 放在對話框裡時接 `(navigated)` 關掉對話框：動態對話框不會跟著換頁關
 */
@Component({
  selector: 'app-identity-chip',
  imports: [RouterLink],
  template: `
    @if (id(); as targetId) {
      @if (linkable()) {
        <!-- 點擊區 ≥44px（手機）；寬版回到膠囊高度，同人員列姓名鈕的 min-h-11 wide:min-h-0 -->
        <a
          class="group/chip inline-flex min-h-11 items-center align-middle no-underline focus-visible:outline-2 focus-visible:outline-accent-500 wide:min-h-0"
          data-testid="identity-chip"
          [routerLink]="path()"
          [queryParams]="{ open: targetId }"
          [attr.aria-label]="label() + '：打開' + target() + '詳情'"
          (click)="navigated.emit()"
          ><span
            class="inline-flex h-5.5 items-center gap-1 rounded-full bg-zinc-100 px-2 text-sm font-semibold whitespace-nowrap text-zinc-800 group-hover/chip:bg-zinc-200"
            ><span class="group-hover/chip:underline">{{ label() }}</span
            ><i class="pi pi-arrow-right text-[10px]" aria-hidden="true"></i></span
        ></a>
      } @else {
        <span
          class="inline-flex h-5.5 items-center rounded-full bg-zinc-100 px-2 text-sm font-semibold whitespace-nowrap text-zinc-800"
          data-testid="identity-chip"
          >{{ label() }}</span
        >
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class IdentityChipComponent {
  /** 對方是哪一種身分 */
  readonly kind = input.required<'parent' | 'staff'>();
  readonly id = input<string | null | undefined>(null);
  readonly linkable = input<boolean | undefined>(false);
  readonly navigated = output<void>();

  protected readonly label = computed(() => (this.kind() === 'parent' ? '也是家長' : '也是人員'));
  protected readonly target = computed(() => (this.kind() === 'parent' ? '家長' : '人員'));
  protected readonly path = computed(() =>
    this.kind() === 'parent' ? '/admin/parents' : '/admin/staff',
  );
}
