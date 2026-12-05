import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import type { LiveRefresh } from '@core/live-refresh';

const R = 18;
const C = 2 * Math.PI * R;

/**
 * 看現況頁的倒數重整鈕（擁有者 12-05）：40px 圓，中間是距下次自動重讀的秒數，外圈 2px 進度環走滿。
 *
 * - 按下＝立刻重讀、倒數歸零重起；重讀中環轉、數字換 pi-refresh（至少 400ms，由 `liveRefresh` 保證）
 * - 分頁隱藏／離線／暫停時倒數停住，顯示「—」
 * - `prefers-reduced-motion`：沒有環、不轉，只留數字（重讀中換成靜態圖示）
 * - 按壓態用 `active:`（觸控也有），100ms 縮到 .96 並加深底色
 */
@Component({
  selector: 'app-live-refresh-button',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'relative inline-flex' },
  template: `
    <!-- 手動重讀回來才出（自動輪詢不出字）；浮在鈕左邊不推擠副行。live region 一直在，字進來才會被唸 -->
    <span
      class="pointer-events-none absolute top-1/2 right-full mr-2 -translate-y-1/2 whitespace-nowrap"
      role="status"
      aria-live="polite"
      data-testid="result"
    >
      @if (live().lastResult(); as result) {
        <span
          class="rounded-full motion-safe:animate-[vt-fade-out_1.5s_ease-in_forwards] bg-white/80 px-2.5 py-1 text-sm font-medium text-band-ink"
          >{{ result === 'same' ? '已是最新' : '已更新' }}</span
        >
      }
    </span>
    <!-- 點擊區 44px（觸控下限），看得到的圓 40px -->
    <button
      type="button"
      class="group inline-grid size-11 shrink-0 cursor-pointer touch-manipulation place-items-center border-0 bg-transparent p-0 text-band-ink disabled:cursor-default"
      aria-label="重新整理"
      data-testid="refresh"
      [disabled]="live().refreshing()"
      [attr.aria-busy]="live().refreshing()"
      (click)="live().refresh()"
    >
      <span
        class="relative inline-grid size-10 place-items-center rounded-full transition-[transform,background-color] duration-100 group-active:scale-[.96]"
        [class]="
          plain()
            ? 'bg-zinc-900/10 group-hover:bg-zinc-900/15 group-active:bg-zinc-900/25'
            : 'bg-white/35 group-hover:bg-white/50 group-active:bg-white/60'
        "
      >
        @if (!reduced) {
          <svg class="absolute inset-0 size-10 -rotate-90" viewBox="0 0 40 40" aria-hidden="true">
            <circle
              cx="20"
              cy="20"
              [attr.r]="r"
              fill="none"
              stroke="rgb(26 22 20 / 18%)"
              stroke-width="2"
            />
            <circle
              data-testid="ring"
              class="origin-center [transform-box:fill-box]"
              [class.animate-spin]="live().refreshing()"
              cx="20"
              cy="20"
              [attr.r]="r"
              fill="none"
              stroke="#1a1614"
              stroke-width="2"
              stroke-linecap="round"
              [attr.stroke-dasharray]="live().refreshing() ? '28 200' : c"
              [attr.stroke-dashoffset]="live().refreshing() ? 0 : offset()"
              [style.transition]="live().refreshing() ? 'none' : 'stroke-dashoffset 1s linear'"
            />
          </svg>
        }
        @if (live().refreshing()) {
          <i
            class="pi pi-refresh text-sm"
            [class.pi-spin]="!reduced"
            data-testid="spinner"
            aria-hidden="true"
          ></i>
        } @else {
          <span class="text-sm font-semibold tabular-nums" data-testid="count" aria-hidden="true">{{
            live().remaining() ?? '—'
          }}</span>
        }
      </span>
    </button>
  `,
})
export class LiveRefreshButtonComponent {
  readonly live = input.required<LiveRefresh>();
  /** 放在灰／白底的工具列（不是橘色面）：底色改成深色半透明 */
  readonly plain = input(false);

  protected readonly r = R;
  protected readonly c = C;
  protected readonly reduced = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  protected offset(): number {
    return C * (1 - this.live().progress());
  }
}
