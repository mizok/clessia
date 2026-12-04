import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { CampusContextService } from '@core/campus-context.service';
import type { Session } from '@core/sessions.service';
import { blockAction, isLive, type BlockActionKey, type StartGroup } from '../../schedule-day.util';
import { PickClickDirective, type SchedulePickRequest } from '../pick-click.directive';
import type { ScheduleMenuRequest } from '../schedule-gantt/schedule-gantt.component';
import { SessionTagsComponent } from '../session-tags/session-tags.component';

/**
 * 依開始時間分組的課堂清單（A6 `list()`）：手機日視圖、「篩選結果」、週視圖的每一欄共用（#1174 G1／G2）。
 */
@Component({
  selector: 'app-schedule-list',
  imports: [SessionTagsComponent, PickClickDirective],
  templateUrl: './schedule-list.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScheduleListComponent {
  readonly groups = input.required<readonly StartGroup[]>();
  readonly selectedIds = input<ReadonlySet<string>>(new Set<string>());
  readonly clashIds = input<ReadonlySet<string>>(new Set<string>());
  readonly now = input.required<Date>();
  /** 週視圖的窄欄：只寫結束時間與老師（A6 `list(ss, true)`） */
  readonly compact = input(false);
  /** 批次模式：勾選框實起來（桌機平常淡淡的，#2621 C-26；手機平常沒有） */
  readonly picking = input(false);

  /** 頂欄只看某一分校時，每列寫分校名是重複的（A6 沒畫）；看全部分校才需要區分 */
  private readonly campusCtx = inject(CampusContextService);
  protected readonly showCampus = computed(() => this.campusCtx.id() === null);

  readonly pickToggle = output<SchedulePickRequest>();
  readonly menu = output<ScheduleMenuRequest>();
  /** 課塊上露出的動作（#2621 C-26） */
  readonly act = output<{ key: BlockActionKey; session: Session }>();
  /** 手機長按一堂（A6）：頁面勾起它、進批次模式 */
  readonly longPress = output<string>();

  /** 長按已觸發：接下來那一下 click 不再開選單 */
  protected pressed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  protected pressStart(event: PointerEvent, id: string): void {
    this.pressed = false;
    // 滑鼠沒有長按這回事；捲動時瀏覽器會發 pointercancel，計時就取消
    if (event.pointerType === 'mouse') return;
    this.timer = setTimeout(() => {
      this.pressed = true;
      this.longPress.emit(id);
    }, 500);
  }

  protected pressEnd(): void {
    clearTimeout(this.timer);
  }

  /**
   * 長按中才擋系統選單。**不能寫成模板裡的 `pressed && $event.preventDefault()`** ——
   * 事件綁定的值是 `false` 時 Angular 會自己 preventDefault，沒長按反而全擋（#1786）
   */
  protected onContextMenu(event: Event): void {
    if (this.pressed) event.preventDefault();
  }

  protected onMain(event: Event, s: Session): void {
    if (this.pressed) {
      this.pressed = false;
      return;
    }
    this.menu.emit({ event, session: s });
  }

  protected blockAction(s: Session) {
    return blockAction(s, this.now());
  }

  protected live(s: Session): boolean {
    return isLive(s, this.now());
  }
}
