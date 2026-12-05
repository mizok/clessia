import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  computed,
  effect,
  input,
  model,
  output,
  viewChild,
} from '@angular/core';
import type { Session } from '@core/sessions.service';
import type { Staff } from '@core/staff.service';
import {
  SessionConditionsComponent,
  type SessionConditionClass,
  type SessionConditions,
} from '@shared/components/session-conditions/session-conditions.component';
import { BackdropCloseDirective } from '../../../../../../shared/directives/backdrop-close.directive';
import {
  BATCH_ACTIONS,
  batchAction,
  type BatchMode,
} from '../session-batch/session-batch.component';

export interface BatchRow {
  readonly session: Session;
  /** 課表上手動勾的（不在條件裡） */
  readonly manual: boolean;
}

/** 清單一次最多畫幾列；超過的照樣勾著、照樣送出 */
export const BATCH_ROW_LIMIT = 500;
/** 批次 API 一次最多幾堂 */
export const BATCH_MAX = 1000;

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

/**
 * 批次處理面板（12-04 擁有者：從目的開始）。手機從底部升起、桌機右側抽屜，原生 `<dialog>`。
 * 步驟 1 選要做的事 → 步驟 2（沒有回步驟 1 的鈕，換事就「取消」重來） 條件＋清單（預設全勾、可逐堂取消、課表上勾的也在）→ 下一步進該動作的表單。
 * 收起面板（✕、Esc、點外面）不會離開批次模式；離開只有「取消」。
 */
@Component({
  selector: 'app-schedule-batch-sheet',
  imports: [BackdropCloseDirective, SessionConditionsComponent],
  templateUrl: './schedule-batch-sheet.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScheduleBatchSheetComponent {
  readonly open = input(false);
  readonly action = input<BatchMode | null>(null);
  readonly conditions = model.required<SessionConditions>();
  readonly campusIds = input<readonly string[]>([]);
  readonly teachers = input<readonly Staff[]>([]);
  readonly classes = input<readonly SessionConditionClass[]>([]);
  readonly timeOptions = input<readonly string[]>([]);
  readonly rows = input.required<readonly BatchRow[]>();
  /** 條件符合幾堂（null＝還沒下日期，不查） */
  readonly matchTotal = input<number | null>(null);
  readonly loading = input(false);
  readonly selectedIds = input.required<ReadonlySet<string>>();

  readonly chooseAction = output<BatchMode>();
  readonly toggleRow = output<string>();
  readonly next = output<void>();
  readonly exitBatch = output<void>();
  readonly closed = output<void>();

  protected readonly actions = BATCH_ACTIONS;
  protected readonly rowLimit = BATCH_ROW_LIMIT;
  protected readonly batchMax = BATCH_MAX;
  protected readonly title = computed(() => {
    const a = this.action();
    return a ? `${batchAction(a).label} · 選課堂` : '批次處理';
  });
  protected readonly overflow = computed(() => (this.matchTotal() ?? 0) > BATCH_MAX);
  protected readonly shownRows = computed(() => this.rows().slice(0, BATCH_ROW_LIMIT));

  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  constructor() {
    effect(() => {
      const d = this.dialog().nativeElement;
      if (this.open() && !d.open) d.showModal();
      if (!this.open() && d.open) d.close();
    });
  }

  protected dayLabel(date: string): string {
    const [y, m, d] = date.split('-').map(Number);
    return `${m}/${d} 週${WEEKDAY[new Date(y, m - 1, d).getDay()]}`;
  }

  protected collapse(): void {
    this.dialog().nativeElement.close();
  }
}
