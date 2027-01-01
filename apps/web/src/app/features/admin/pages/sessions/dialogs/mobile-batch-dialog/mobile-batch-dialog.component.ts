import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  OnInit,
  signal,
  type WritableSignal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SelectModule } from 'primeng/select';
import { InputTextModule } from 'primeng/inputtext';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { MessageService } from 'primeng/api';
import type { BatchActionResult, BatchAssignResult } from '@core/sessions.service';
import type { Session } from '@core/sessions.service';
import type { Staff } from '@core/staff.service';
import { batchAction } from '../../components/session-batch/session-batch.component';
import { SessionsActionsService } from '../../services/sessions-actions.service';
import type { Subscription } from 'rxjs';
import { SessionMealPicksComponent } from '../../components/session-meal-picks/session-meal-picks.component';
import {
  SessionMealsState,
  isMealsChanged,
} from '../../components/session-meal-picks/session-meals-state';

export type MobileBatchMode = 'assign' | 'time' | 'cancel' | 'uncancel' | 'move' | 'sub';

export interface MobileBatchDialogData {
  readonly sessionIds: string[];
  /** 送出前再列一次用（勾了但沒資料的不列，照樣送） */
  readonly sessions: readonly Session[];
  readonly teachers: Staff[];
  readonly mode: MobileBatchMode;
}

export type MobileBatchDialogResult =
  | {
      readonly action: 'applied';
      readonly updated: number;
      readonly skipped: number;
      readonly mode: MobileBatchMode;
      /** 恢復上課時出席沒補到幾位（#3229），見 BatchActionResult */
      readonly attendanceBackfillFailed?: number | null;
    }
  /** 「上一步」：回批次面板 */
  | { readonly action: 'back' };

const ROW_LIMIT = 500;
const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { operationErrorMessage } from '@shared/utils/api-error.util';
@Component({
  selector: 'app-mobile-batch-dialog',
  imports: [
    DialogFrameComponent,
    InlineNoticeComponent,
    FormsModule,
    SelectModule,
    InputTextModule,
    SessionMealPicksComponent,
  ],
  templateUrl: './mobile-batch-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MobileBatchDialogComponent implements OnInit {
  private readonly config = inject(DynamicDialogConfig<MobileBatchDialogData>);
  private readonly ref = inject(DynamicDialogRef);
  private readonly sessionsActionsService = inject(SessionsActionsService);
  private readonly messageService = inject(MessageService);

  protected readonly teachers = signal<Staff[]>([]);
  protected readonly sessionIds = signal<string[]>([]);
  protected readonly selectedCount = computed(() => this.sessionIds().length);
  protected readonly sessions = signal<readonly Session[]>([]);
  protected readonly rowLimit = ROW_LIMIT;
  protected readonly shownSessions = computed(() => this.sessions().slice(0, ROW_LIMIT));

  protected readonly batchMode = signal<MobileBatchMode | null>(null);
  /** 便當那塊的字：要取消嗎、課還沒有停／改／恢復 */
  protected readonly mealAction = computed(() => {
    const mode = this.batchMode();
    return mode === 'move' ? '調課' : mode === 'uncancel' ? '恢復上課' : '停課';
  });
  protected readonly batchTeacherId = signal<string | null>(null);
  protected readonly batchStartTime = signal('09:00');
  protected readonly batchEndTime = signal('11:00');
  protected readonly batchReason = signal('');
  /** 改到別天：週一…週六（A6 的選項） */
  protected readonly batchWeekday = signal(1);
  protected readonly weekdayOptions = [1, 2, 3, 4, 5, 6].map((value) => ({
    label: `週${'一二三四五六'[value - 1]}`,
    value,
  }));
  protected readonly batchPreview = signal<BatchAssignResult | BatchActionResult | null>(null);
  protected readonly batchLoading = signal(false);
  /** 預覽帶回來的餐（#3479） */
  protected readonly meals = new SessionMealsState();

  protected readonly processableCount = computed(() => {
    const preview = this.batchPreview();
    if (!preview) return 0;
    if ('skippedConflicts' in preview) return preview.updated;
    return preview.processableIds.length;
  });

  protected readonly skippedCount = computed(() => {
    const preview = this.batchPreview();
    if (!preview) return 0;
    if ('skippedConflicts' in preview) return preview.skippedConflicts + preview.skippedNotEligible;
    return preview.skipped;
  });

  /** 改到別天會清掉點名的堂數（#3238） */
  protected readonly clearedCount = computed(() => {
    const preview = this.batchPreview();
    return preview && 'attendanceClearedCount' in preview
      ? (preview.attendanceClearedCount ?? 0)
      : 0;
  });

  protected readonly title = computed(() => {
    const mode = this.batchMode();
    return `${mode ? batchAction(mode).label : '批次處理'} · ${this.selectedCount()} 堂`;
  });

  ngOnInit(): void {
    const data = this.config.data;
    if (!data) return;
    this.sessionIds.set([...data.sessionIds]);
    this.sessions.set(data.sessions);
    this.teachers.set(data.teachers);
    this.batchMode.set(data.mode);
  }

  protected goBack(): void {
    this.ref.close({ action: 'back' } satisfies MobileBatchDialogResult);
  }

  protected dayLabel(date: string): string {
    const [y, m, d] = date.split('-').map(Number);
    return `${m}/${d} 週${WEEKDAY[new Date(y, m - 1, d).getDay()]}`;
  }

  /** 要改成什麼變了，剛才的預覽就不算數，要重新按「預覽」 */
  protected change<T>(field: WritableSignal<T>, value: T): void {
    field.set(value);
    // 還在讀的也不算數，不然晚到的舊結果會蓋回來
    if (this.previewing && !this.previewing.closed) {
      this.previewing.unsubscribe();
      this.batchLoading.set(false);
    }
    this.batchPreview.set(null);
    this.meals.clear();
  }

  private previewing: Subscription | undefined;

  protected runPreview(): void {
    const ids = this.sessionIds();
    if (ids.length === 0) return;
    this.batchLoading.set(true);

    const obs = this.sessionsActionsService.previewBatch(this.toBatchRequest());
    if (!obs) return;

    this.previewing = obs.subscribe({
      next: (result) => {
        this.batchPreview.set(result);
        this.meals.show('meals' in result ? result.meals : undefined);
        this.batchLoading.set(false);
      },
      error: (err: unknown) => {
        this.batchLoading.set(false);
        this.batchPreview.set(null); // 重查失敗時，舊的預覽不能再送
        const detail = operationErrorMessage(err, '預覽');
        this.messageService.add({ severity: 'error', summary: '沒能預覽', detail });
      },
    });
  }

  protected apply(): void {
    const ids = this.sessionIds();
    if (ids.length === 0) return;
    this.batchLoading.set(true);

    this.meals.changed.set(false);
    const obs = this.sessionsActionsService.applyBatch({
      ...this.toBatchRequest(),
      meals: this.meals.choice(),
    });
    if (!obs) return;

    obs.subscribe({
      next: (result) => {
        this.batchLoading.set(false);
        const updated = 'updated' in result ? result.updated : 0;
        const skipped = this.skippedCount();
        const mode = this.batchMode() ?? 'cancel';
        this.ref.close({
          action: 'applied',
          updated,
          skipped,
          mode,
          ...('attendanceBackfillFailed' in result
            ? { attendanceBackfillFailed: result.attendanceBackfillFailed }
            : {}),
        } satisfies MobileBatchDialogResult);
      },
      error: (err: unknown) => {
        this.batchLoading.set(false);
        if (isMealsChanged(err)) {
          this.meals.changed.set(true);
          this.runPreview();
          return;
        }
        const detail = operationErrorMessage(err, '批次操作');
        this.messageService.add({ severity: 'error', summary: '批次操作沒有完成', detail });
      },
    });
  }

  private toBatchRequest() {
    return {
      mode: this.batchMode(),
      sessionIds: this.sessionIds(),
      teacherId: this.batchTeacherId(),
      startTime: this.batchStartTime(),
      endTime: this.batchEndTime(),
      reason: this.batchReason(),
      targetWeekday: this.batchWeekday(),
    } as const;
  }

  /** 殼的 ✕：不帶結果關窗（同按遮罩、Esc） */
  protected close(): void {
    this.ref.close();
  }
}
