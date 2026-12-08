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
        <a
          class="inline-flex h-[22px] items-center gap-1 rounded-full bg-zinc-100 px-2 text-sm font-semibold whitespace-nowrap text-zinc-800 no-underline hover:bg-zinc-200 hover:underline focus-visible:outline-2 focus-visible:outline-accent-500"
          data-testid="identity-chip"
          [routerLink]="path()"
          [queryParams]="{ open: targetId }"
          [attr.aria-label]="label() + '：打開' + target() + '詳情'"
          (click)="navigated.emit()"
          >{{ label() }}<i class="pi pi-arrow-right text-[10px]" aria-hidden="true"></i
        ></a>
      } @else {
        <span
          class="inline-flex h-[22px] items-center rounded-full bg-zinc-100 px-2 text-sm font-semibold whitespace-nowrap text-zinc-800"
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
