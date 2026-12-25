import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { map, switchMap } from 'rxjs';

import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';

import {
  ATTENDANCE_STATUS_LABELS,
  AttendanceService,
  type AttendanceListItem,
  type StudentDay,
} from '@core/attendance.service';
import { LeaveService } from '@core/leave.service';
import { StudentsService, type Student } from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';
import { HeightFollowDirective } from '@shared/directives/height-follow.directive';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';

/** 結果卡要求儀表板開點名名單時帶的資料 —— 跟 `openAttendance` 開對話框要的同一組 */
export interface PhoneLeaveRosterRequest {
  eventId: string;
  className: string | null;
  eventDate: string;
  startTime: string | null;
  endTime: string | null;
}

/** 原因 chip（#3047 稿）：三欄等寬；「其他」只表示要自己寫，送出時不帶這兩個字 */
const REASON_CHIPS = ['生病', '家裡有事', '學校活動', '補習衝堂', '其他'] as const;
const WEEKDAYS = '日一二三四五六';

/** 一次只做一件事（#3047）：課列＋原因 → 結果。一律從該到沒到的列帶著學生開（#3172 拿掉頁頂入口、#3180 刪找人頁） */
type PhoneLeavePage = 'lessons' | 'done';

/**
 * 「接到電話 → 不換頁請假」（#964，UI 實驗；設計見 issue）。
 *
 * **這是資訊架構的實驗，不是視覺的。** 刻意只用既有元件與 tokens —— 使用者要分辨「平庸」
 * 出在視覺還是流程，這裡若也更漂亮，實驗就混了變數。
 *
 * 一條由上而下的線：預覽這位今天的課 → 原因 → 送出 → 結果。
 * **只處理今天**（#2035，使用者 10-24）：明天、其他日期、換人都拿掉 —— 其他日期到請假頁。
 * - 寫入**只呼叫**既有 `POST /api/leaves`（請假連動是保留類，只呼叫不改）
 * - 結果卡顯示 `GET /api/attendance` 回來的**實際寫入**，不是自己預測的；預覽與實際有差就寫出來
 * - ⚠️ `POST /api/leaves` 目前沒有分校範圍檢查（#966）—— 這裡**不補、不繞**，照現狀呼叫。
 *   前端搜得到誰不是保護，那條要在伺服器修。
 */
@Component({
  selector: 'app-phone-leave',
  imports: [
    DialogFrameComponent,
    NgTemplateOutlet,
    FormsModule,
    ButtonModule,
    InputTextModule,
    RouterLink,
    HeightFollowDirective,
  ],
  templateUrl: './phone-leave.component.html',
  host: { class: 'block' },
})
export class PhoneLeaveComponent {
  private readonly studentsService = inject(StudentsService);
  private readonly attendanceService = inject(AttendanceService);
  private readonly leaveService = inject(LeaveService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly systemClock = inject(SystemClockService);

  /** 日到班模式沒有逐堂點名，結果卡不給「點名名單」 */
  readonly rosterAvailable = input(false);

  /** 哪一位：一律從「該到沒到」的列帶進來（#1314 D、#3180） */
  readonly presetStudentId = input.required<string>();

  /** 送出成功 —— 儀表板據此重抓「今日」，讓結果也出現在底下的看板上 */
  /** 送出成功：哪一位、伺服器寫入的時間（列上「已登記請假 · HH:mm」用它，不猜，G1） */
  readonly completed = output<{ studentId: string; createdAt: string }>();
  readonly rosterRequested = output<PhoneLeaveRosterRequest>();
  readonly closed = output<void>();

  constructor() {
    effect(() => {
      const id = this.presetStudentId();
      untracked(() => {
        this.presetLoading.set(true);
        this.studentsService
          .get(id)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: (res) => {
              this.presetLoading.set(false);
              this.student.set(res.data);
              this.loadPreview();
            },
            // 讀不到：不卡在骨架，寫出來（送出鈕因為沒有學生而停用）
            error: () => {
              this.presetLoading.set(false);
              this.error.set('讀不到這位學生的資料，請關掉再開一次。');
            },
          });
      });
    });
  }

  protected readonly ATTENDANCE_STATUS_LABELS = ATTENDANCE_STATUS_LABELS;
  protected readonly REASON_CHIPS = REASON_CHIPS;

  /** 台北的今天，不是瀏覽器的 —— 見 SystemClockService */
  protected readonly today = this.systemClock.todayTaipei;

  protected readonly student = signal<Student | null>(null);
  /** 預帶的學生還在載（#2037）：畫骨架 */
  protected readonly presetLoading = signal(false);
  protected readonly chip = signal<string | null>(null);
  protected readonly note = signal('');
  /** 送出的原因：chip（「其他」不算）＋補的一句 */
  protected readonly reason = computed(() =>
    [this.chip() === '其他' ? null : this.chip(), this.note().trim()].filter(Boolean).join('，'),
  );
  protected readonly preview = signal<StudentDay | 'error' | null>(null);
  protected readonly submitting = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly result = signal<{ records: AttendanceListItem[]; expected: number } | null>(
    null,
  );

  /** 課落在兩間以上分校、或有別校的：每筆標校名（#3279） */
  protected readonly showCampus = computed(() => {
    const records = this.result()?.records ?? [];
    return new Set(records.map((r) => r.campusName)).size > 1 || records.some((r) => !r.canEdit);
  });

  /** 只有今天（#2035） */
  protected readonly date = this.today;
  /** 標頭下那行：「今天 12/12（六）」 */
  protected readonly dateLabel = computed(() => {
    const [, m, d] = this.date().split('-').map(Number);
    const wd = WEEKDAYS[new Date(`${this.date()}T00:00:00`).getDay()];
    return `今天 ${m}/${d}（${wd}）`;
  });

  protected readonly page = computed<PhoneLeavePage>(() =>
    this.result() !== null ? 'done' : 'lessons',
  );

  protected readonly previewDay = computed(() => {
    const p = this.preview();
    return p === 'error' || p === null ? null : p;
  });

  /** 預覽說「送出後會標成請假」的堂數：沒停課、也還沒被別張假蓋到的 */
  protected readonly expectedCount = computed(
    () =>
      this.previewDay()?.sessions.filter((s) => !s.cancelled && s.existingLeave === null).length ??
      0,
  );

  /** 已經有假蓋到這天的某一堂 —— 送出會撞 409（請假時間重疊），提前擋 */
  protected readonly overlapping = computed(
    () => this.previewDay()?.sessions.find((s) => s.existingLeave !== null) ?? null,
  );

  /** 送出鈕寫堂數；今天沒有會被標掉的課寫「仍要登記」；預覽讀不到就只寫「登記請假」 */
  protected readonly submitLabel = computed(() => {
    if (this.submitting()) return '登記中…';
    if (this.previewDay() === null) return '登記請假';
    const n = this.expectedCount();
    return n > 0 ? `登記請假 · ${n} 堂` : '仍要登記 · 不影響點名';
  });

  protected readonly canSubmit = computed(
    () =>
      this.student() !== null &&
      !this.submitting() &&
      this.result() === null &&
      this.overlapping() === null,
  );

  protected toggleReason(chip: string): void {
    this.chip.set(this.chip() === chip ? null : chip);
  }

  protected submit(): void {
    const student = this.student();
    if (!student || !this.canSubmit()) return;

    const startDate = this.date();
    const endDate = startDate;
    const expected = this.expectedCount();
    this.submitting.set(true);
    this.error.set(null);

    this.leaveService
      .create({
        studentId: student.id,
        startDate,
        endDate,
        reason: this.reason() || null,
      })
      .pipe(
        // 結果卡要的是**伺服器實際寫入的**：請假連動在 POST 裡同步完成，接著撈回來
        switchMap((leave) =>
          this.attendanceService
            .list({
              studentId: student.id,
              dateFrom: startDate,
              dateTo: endDate,
              status: 'on_leave',
              pageSize: 100,
            })
            .pipe(map((res) => ({ res, leave }))),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: ({ res, leave }) => {
          this.result.set({ records: res.data, expected });
          this.submitting.set(false);
          this.completed.emit({ studentId: student.id, createdAt: leave.createdAt });
        },
        error: (err: { error?: { error?: string } }) => {
          // 電話還沒掛 —— 錯誤留在原地，選好的東西不清空，可以直接重送
          this.error.set(err?.error?.error ?? '登記失敗，請再試一次');
          this.submitting.set(false);
        },
      });
  }

  protected openRoster(record: AttendanceListItem): void {
    this.rosterRequested.emit({
      eventId: record.eventId,
      className: record.className,
      eventDate: record.eventDate,
      startTime: record.startTime,
      endTime: record.endTime,
    });
  }

  private loadPreview(): void {
    const student = this.student();
    if (!student) return;
    this.preview.set(null);
    this.attendanceService
      .studentDay(student.id, this.date())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.preview.set(res.data),
        // 預覽失敗不擋送出 —— 它只是預覽，送出後的結果卡才是真相
        error: () => this.preview.set('error'),
      });
  }
}
