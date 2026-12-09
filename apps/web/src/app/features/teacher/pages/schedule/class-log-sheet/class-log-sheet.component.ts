import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { switchMap } from 'rxjs';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { ClassLogsService, type ClassLog } from '@core/class-logs.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { fmtDay } from '../schedule.util';

/** 開啟這個面板需要的最小資料 —— 課堂卡上都有 */
export interface ClassLogSheetInput {
  readonly classId: string;
  readonly className: string;
  readonly logDate: string;
}

/**
 * 教務日誌撰寫面板（v1a）。設計見 `kb/wiki/architecture/teacher-class-log.md`。
 *
 * **v1b 起有發布按鈕。** v1a 刻意不放（不是 disabled，是不存在）——
 * 那時發布不可逆而家長端沒有任何畫面讀 `class_logs`，那顆按鈕會承諾一件不會發生的事。
 * `#381` 之後家長真的看得到，條件滿足了才放。
 *
 * **確認文案只說現在為真的事**：家長看得到、收不回。
 * **不提 LINE 推播** —— 規則把它排在 P4，而全 repo 至今沒有任何 LINE Messaging 實作。
 */
@Component({
  selector: 'app-class-log-sheet',
  imports: [DialogFrameComponent, FormsModule, ButtonModule, LoadFailedComponent],
  templateUrl: './class-log-sheet.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ClassLogSheetComponent {
  private readonly config = inject(DynamicDialogConfig);
  private readonly ref = inject(DynamicDialogRef);
  private readonly classLogs = inject(ClassLogsService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly input = this.config.data as ClassLogSheetInput;
  /** 副標的日期：「12/9（三）」，不寫 ISO（#2924 T3） */
  protected readonly day = fmtDay(this.input.logDate);

  protected readonly loading = signal(true);
  protected readonly saving = signal(false);
  protected readonly loadError = signal(false);
  protected readonly saveError = signal<string | null>(null);

  protected readonly teachingRecord = signal('');
  protected readonly homework = signal('');

  /**
   * 這一天**本來就有**日誌 —— 決定畫面說「編輯」還是「新增」。
   *
   * 同一班同一天可能有兩場課（`sessions` 唯一鍵含 `start_time`，
   * `class_logs` 不含），兩張卡會開到同一篇。第二場的老師必須知道
   * 自己在編輯既有內容，否則存檔就是覆蓋。
   */
  protected readonly existing = signal<ClassLog | null>(null);

  /** 載入（或存過）當下的兩欄內容 —— 判斷「有沒有還沒存的變更」的基準 */
  private readonly baseline = signal({ teachingRecord: '', homework: '' });

  /** 兩欄跟載入當下不同 —— 此時關掉會丟字（#2621 C-32） */
  protected readonly dirty = computed(
    () =>
      this.teachingRecord() !== this.baseline().teachingRecord ||
      this.homework() !== this.baseline().homework,
  );
  protected readonly confirmingDiscard = signal(false);

  /** 兩欄都空、而且本來也沒有日誌 —— 沒有東西可存 */
  protected readonly nothingToSave = computed(
    () => !this.existing() && !this.teachingRecord().trim() && !this.homework().trim(),
  );

  constructor() {
    this.load();
  }

  protected load(): void {
    this.loadError.set(false);
    this.loading.set(true);
    this.classLogs
      .list({ classId: this.input.classId, from: this.input.logDate, to: this.input.logDate })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          // 一班一天一篇，所以最多一筆
          const log = res.data[0] ?? null;
          this.existing.set(log);
          this.teachingRecord.set(log?.teachingRecord ?? '');
          this.homework.set(log?.homework ?? '');
          this.baseline.set({
            teachingRecord: this.teachingRecord(),
            homework: this.homework(),
          });
          this.loading.set(false);
        },
        error: () => {
          this.loadError.set(true);
          this.loading.set(false);
        },
      });
  }

  protected save(): void {
    if (this.saving() || this.nothingToSave()) return;
    this.saving.set(true);
    this.saveError.set(null);

    this.classLogs
      .upsert({
        classId: this.input.classId,
        logDate: this.input.logDate,
        teachingRecord: this.teachingRecord(),
        homework: this.homework(),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.ref.close(true),
        error: () => {
          this.saving.set(false);
          this.saveError.set('存檔失敗，請稍後再試。');
        },
      });
  }

  /** 已發布的不能再發一次（也沒必要）——後端重複呼叫會保留第一次的時間 */
  protected readonly published = computed(() => this.existing()?.publishedAt != null);

  /**
   * 要求至少一欄有內容：發布一篇空日誌對家長是純雜訊。
   * **第一次寫就能發**（#2924 第五輪 T1）——以前要存完再打開一次才有，老師以為存了就是發了
   */
  protected readonly canPublish = computed(
    () =>
      !this.published() &&
      (this.teachingRecord().trim().length > 0 || this.homework().trim().length > 0),
  );

  protected readonly confirmingPublish = signal(false);

  protected askPublish(): void {
    this.confirmingDiscard.set(false);
    this.confirmingPublish.set(true);
  }

  protected cancelPublish(): void {
    this.confirmingPublish.set(false);
  }

  /**
   * 發布。**先存再發** —— 老師可能改了字才按發布，
   * 不先存的話發出去的是他剛剛編輯前的版本，而畫面上看到的是編輯後的；
   * 第一次寫的也靠這一步才有 id。
   */
  protected confirmPublish(): void {
    if (this.saving() || !this.canPublish()) return;
    this.saving.set(true);
    this.saveError.set(null);

    this.classLogs
      .upsert({
        classId: this.input.classId,
        logDate: this.input.logDate,
        teachingRecord: this.teachingRecord(),
        homework: this.homework(),
      })
      .pipe(
        // 第一次寫的還沒有 id —— 用存檔回來的那篇
        switchMap((saved) => this.classLogs.publish(saved.id)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () => this.ref.close(true),
        error: () => {
          this.saving.set(false);
          this.confirmingPublish.set(false);
          this.saveError.set('發布失敗，請稍後再試。');
        },
      });
  }

  /** ✕、Esc、取消都走這裡：有未存的變更先在框內問，不直接丟（C-32） */
  protected close(): void {
    if (this.dirty() && !this.saving()) {
      this.confirmingPublish.set(false);
      this.confirmingDiscard.set(true);
      return;
    }
    this.ref.close(false);
  }

  protected keepWriting(): void {
    this.confirmingDiscard.set(false);
  }

  protected discard(): void {
    this.ref.close(false);
  }
}
