import { SlicePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { ButtonModule } from 'primeng/button';

import type { Class } from '@core/classes.service';
import { StatusPillComponent } from '../../../../../shared/components/status/status-pill/status-pill.component';

const ROW_BASE = 'grid items-center gap-y-1 border-t border-zinc-100 py-3 wide:gap-x-5 gap-x-3';

/**
 * 名稱｜時段｜容量與提示｜⋯。勾選欄不是 grid 的一欄：批次時列的左內距撐出 28px＋欄距，勾選框絕對定位在裡面 ——
 * grid 的欄距每一欄都有，0 寬的欄仍然留一條空（#3061 平常不留空欄），內距才能真的縮到 0 又能過渡。
 */
const LAYOUT = {
  row: `${ROW_BASE} relative grid-cols-[minmax(0,1fr)_44px] wide:grid-cols-[minmax(0,1.3fr)_minmax(0,1.6fr)_minmax(0,1fr)_44px] transition-[padding] duration-(--motion-short) motion-reduce:transition-none`,
  name: 'col-start-1 row-start-1 flex min-w-0 items-center gap-0.5',
  schedules: 'col-start-1 text-md text-zinc-700 tabular-nums wide:col-start-2 wide:row-start-1',
  info: 'col-start-1 flex flex-wrap items-center gap-x-3 gap-y-1 wide:col-start-3 wide:row-start-1',
  menu: 'col-start-2 row-start-1 justify-self-end wide:col-start-4',
  dates: 'col-[1/span_2] text-sm text-zinc-600 tabular-nums wide:col-[1/span_3]',
} as const;

/**
 * 開課班列表的一列。
 *
 * 從 `courses.page` 抽出來的理由原本是樣式（`.class-row` 佔頁面 SCSS 近一半）；A6 換版後樣式是 utility（#991 courses C1）。
 *
 * **輸出刻意只帶最小酬載**。原本的標記依賴 `group.course.id`（外層 `@for` 的變數）
 * 與 `actionMenu`（頁面層共用的 popup 參考）—— 那些是頁面的脈絡，不是這一列的。
 * 元件只說「有人點了導覽」，由頁面決定導去哪。
 */
@Component({
  selector: 'app-class-row',
  imports: [StatusPillComponent, SlicePipe, ButtonModule],
  // 批次模式點列的空白處＝勾選：滑鼠捷徑，鍵盤的對應是列上的 checkbox 本身。掛在 host 而不是 template 的 `(click)`（後者會被 a11y lint 要求鍵盤對應）
  host: { '(click)': 'onRowClick($event)' },
  templateUrl: './class-row.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ClassRowComponent {
  readonly cls = input.required<Class>();
  /** 批次處理模式（#3061）：平常沒有勾選框、點列不勾 */
  readonly selectable = input(false);
  readonly selected = input(false);
  readonly historical = input(false);
  readonly scheduleSummary = input('');
  readonly mobile = input(false);
  /**
   * 版面 class **整串寫在 TS 裡、用 `[class]` 綁** —— 任意值 class 不能寫成 `[class.xxx-[..]]`（靜默失效）。
   * 勾選框只在批次處理模式出現（#3061 更正 #3051 的常駐）。
   */
  protected readonly layout = LAYOUT;

  readonly toggleSelection = output<MouseEvent>();
  readonly navigate = output<void>();
  readonly navigateUnassigned = output<void>();
  readonly generateSessions = output<void>();
  /** K1「沒有時段 · 加時段」 */
  readonly addSchedule = output<void>();
  /** K5「n 堂撞課」→ 課表看這班 */
  readonly navigateSessions = output<void>();
  readonly openMenu = output<MouseEvent>();

  /** 點列的空白處＝勾選；點在勾選框（含它的 44px 觸控區 label）上交給 checkbox 自己的 change（不然會勾兩次） */
  protected onRowClick(event: MouseEvent): void {
    if (!this.selectable()) return;
    if ((event.target as Element | null)?.closest('[data-part="select"]')) return;
    this.toggleSelection.emit(event);
  }
}
