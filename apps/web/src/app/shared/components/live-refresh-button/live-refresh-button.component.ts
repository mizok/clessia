import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import type { LiveRefresh } from '@core/live-refresh';

/**
 * 看現況頁的倒數重整鈕（擁有者 12-05，#2800 後改藥丸：「看不懂用途」）：⟳ 圖示＋文字，底緣一條細進度線走滿。
 *
 * - 桌機「25 秒後更新」、手機「25s」，每秒變；按下＝立刻重讀、倒數歸零重起
 * - 重讀中圖示轉、文字「更新中…」（至少 400ms，由 `liveRefresh` 保證）；分頁隱藏／離線／暫停「暫停」
 * - 「已是最新／已更新」在藥丸正下方、靠右對齊，absolute 不推擠版面，1.5 秒淡出
 * - `prefers-reduced-motion`：沒有進度線、不轉
 * - 按壓態用 `active:`（觸控也有），100ms 縮到 .96 並加深底色
 */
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
        class="relative inline-flex h-10 items-center justify-center gap-1.5 overflow-hidden rounded-full px-3.5 text-sm font-semibold tabular-nums transition-[transform,background-color] duration-100 group-active:scale-[.96] wide:min-w-[8.5rem]"
        [class]="
          plain()
            ? 'bg-zinc-900/10 group-hover:bg-zinc-900/15 group-active:bg-zinc-900/25'
            : 'bg-white/35 group-hover:bg-white/50 group-active:bg-white/60'
        "
      >
        <i
          class="pi pi-refresh text-xs"
          [class.pi-spin]="live().refreshing() && !reduced"
          data-testid="icon"
          aria-hidden="true"
        ></i>
        <span data-testid="label" aria-hidden="true">
          @if (live().refreshing()) {
            更新中…
          } @else if (live().remaining() === null) {
            暫停
          } @else {
            <span class="max-wide:hidden">{{ live().remaining() }} 秒後更新</span
            ><span class="wide:hidden">{{ live().remaining() }}s</span>
          }
        </span>
        @if (!reduced) {
          <span
            data-testid="bar"
            class="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-band-ink/60"
            [style.transform]="'scaleX(' + (live().refreshing() ? 0 : live().progress()) + ')'"
            [style.transition]="live().refreshing() ? 'none' : 'transform 1s linear'"
          ></span>
        }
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
  readonly live = input.required<LiveRefresh>();
  /** 放在灰／白底的工具列（不是橘色面）：底色改成深色半透明 */
  readonly plain = input(false);

  protected readonly reduced = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}
