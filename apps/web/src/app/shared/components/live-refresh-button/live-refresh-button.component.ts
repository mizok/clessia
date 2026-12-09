import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import type { LiveRefresh } from '@core/live-refresh';

/**
 * 看現況頁的倒數重整鈕（擁有者 12-05，#2800 後改藥丸：「看不懂用途」）：⟳ 圖示＋文字，圖示外圍一圈 2px 進度環走滿。
 *
 * - 桌機「25 秒後更新」、手機「25 秒」（#2924 S10：「s」不是他們的話），每秒變；按下＝立刻重讀、倒數歸零重起
 * - 重讀中圖示轉、文字「更新中…」（至少 400ms，由 `liveRefresh` 保證）；分頁隱藏／離線／暫停「暫停」
 * - 「已是最新／已更新」在藥丸正下方、靠右對齊，absolute 不推擠版面，1.5 秒淡出
 * - `prefers-reduced-motion`：沒有圈、不轉
 * - 按壓態用 `active:`（觸控也有），100ms 縮到 .96 並加深底色
 */
const R = 11;
const C = 2 * Math.PI * R;

@Component({
  selector: 'app-live-refresh-button',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'relative inline-flex' },
  template: `
    <!-- 點擊區 44px（觸控下限），看得到的藥丸 40px -->
    <button
      type="button"
      class="group inline-flex h-11 shrink-0 cursor-pointer touch-manipulation items-center border-0 bg-transparent p-0 text-band-ink disabled:cursor-default"
      [attr.aria-label]="'每 ' + live().everyMs / 1000 + ' 秒自動更新，按一下立即更新'"
      data-testid="refresh"
      [disabled]="live().refreshing()"
      [attr.aria-busy]="live().refreshing()"
      (click)="live().refresh()"
    >
      <span
        class="relative inline-flex h-10 items-center justify-center gap-1.5 rounded-full pr-3.5 pl-2.5 text-sm font-semibold tabular-nums transition-[transform,background-color] duration-100 group-active:scale-[.96] wide:min-w-[8.5rem]"
        [class]="
          plain()
            ? 'bg-zinc-900/10 group-hover:bg-zinc-900/15 group-active:bg-zinc-900/25'
            : 'bg-white/35 group-hover:bg-white/50 group-active:bg-white/60'
        "
      >
        <!-- 圖示外圍一圈 2px 圓環：倒數走滿；重讀中變成轉圈（圖示不動）；減少動態不畫圈 -->
        <span class="relative inline-grid size-6 shrink-0 place-items-center">
          @if (!reduced) {
            <svg class="absolute inset-0 size-6 -rotate-90" viewBox="0 0 24 24" aria-hidden="true">
              <circle
                cx="12"
                cy="12"
                [attr.r]="r"
                fill="none"
                stroke="rgb(26 22 20 / 18%)"
                stroke-width="2"
              />
              <circle
                data-testid="ring"
                class="origin-center [transform-box:fill-box]"
                [class]="live().refreshing() ? 'animate-[spin_0.8s_linear_infinite]' : ''"
                cx="12"
                cy="12"
                [attr.r]="r"
                fill="none"
                stroke="#1a1614"
                stroke-width="2"
                stroke-linecap="round"
                [attr.stroke-dasharray]="live().refreshing() ? '16 200' : c"
                [attr.stroke-dashoffset]="live().refreshing() ? 0 : offset()"
                [style.transition]="live().refreshing() ? 'none' : 'stroke-dashoffset 1s linear'"
              />
            </svg>
          }
          <i class="pi pi-refresh text-xs" data-testid="icon" aria-hidden="true"></i>
        </span>
        <span data-testid="label" aria-hidden="true">
          @if (live().refreshing()) {
            更新中…
          } @else if (live().remaining() === null) {
            暫停
          } @else {
            <span class="max-wide:hidden">{{ live().remaining() }} 秒後更新</span
            ><span class="wide:hidden">{{ live().remaining() }} 秒</span>
          }
        </span>
      </span>
    </button>
    <!-- 手動重讀回來才出（自動輪詢不出字）；浮在藥丸正下方、靠右對齊，不推擠版面。live region 一直在，字進來才會被唸 -->
    <span
      class="pointer-events-none absolute top-full right-0 z-10 -mt-1 whitespace-nowrap"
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
  `,
})
export class LiveRefreshButtonComponent {
  protected readonly r = R;
  protected readonly c = C;
  readonly live = input.required<LiveRefresh>();
  /** 放在灰／白底的工具列（不是橘色面）：底色改成深色半透明 */
  readonly plain = input(false);

  protected readonly reduced = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  protected offset(): number {
    return C * (1 - this.live().progress());
  }
}
