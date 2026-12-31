import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { TextareaModule } from 'primeng/textarea';
import { DatePickerModule } from 'primeng/datepicker';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { Session, SessionsService } from '@core/sessions.service';
import { SystemClockService } from '@core/system-clock.service';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { format, parse, parseISO } from 'date-fns';
import { switchMap, timer } from 'rxjs';

import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { operationErrorMessage } from '@shared/utils/api-error.util';
import { SessionMealPicksComponent } from '../../components/session-meal-picks/session-meal-picks.component';
import {
  SessionMealsState,
  isMealsChanged,
} from '../../components/session-meal-picks/session-meals-state';
@Component({
  selector: 'app-session-reschedule-dialog',
  imports: [
    DialogFrameComponent,
    ReactiveFormsModule,
    TextareaModule,
    DatePickerModule,
    InlineNoticeComponent,
    SessionMealPicksComponent,
  ],
  templateUrl: './session-reschedule-dialog.component.html',
  // 確認框從這個對話框裡開（#3238），元件層提供（同 uninvoiced-dialog）
  providers: [DialogService],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionRescheduleDialogComponent implements OnInit {
  private readonly config = inject(DynamicDialogConfig);
  private readonly ref = inject(DynamicDialogRef);
  private readonly dialogService = inject(DialogService);
  private readonly sessionsService = inject(SessionsService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly fb = inject(FormBuilder);

  readonly session = signal<Session | null>(null);
  readonly isSubmitting = signal(false);
  readonly submitError = signal<string | null>(null);
  /** 原本那天的餐（#3479）：改到別天才查，查完才能按調課 */
  protected readonly meals = new SessionMealsState();
  /** 新日期的餐不會自動訂，例：「2/3 的餐要另外訂」 */
  protected readonly reorder = signal('');
  /** 台灣的今天（R34，#3371） */
  readonly minDate = parseISO(inject(SystemClockService).todayTaipei());

  readonly targetDateSessions = signal<
    Array<{
      courseName: string;
      className: string;
      campusName: string;
      startTime: string;
      endTime: string;
      teacherId: string | null;
      teacherName: string | null;
    }>
  >([]);
  readonly loadingTargetDate = signal(false);
  readonly targetCampusSessions = computed(() => {
    const session = this.session();
    if (!session) return [];
    return this.targetDateSessions().filter((item) => item.campusName === session.campusName);
  });
  readonly targetTeacherSessions = computed(() => {
    const session = this.session();
    if (!session?.teacherId) return [];
    return this.targetDateSessions().filter((item) => item.teacherId === session.teacherId);
  });

  readonly form = this.fb.group({
    newSessionDate: [<Date | null>null, Validators.required],
    newStartTime: [<Date | null>null, Validators.required],
    newEndTime: [<Date | null>null, Validators.required],
    reason: [''],
  });

  ngOnInit() {
    if (this.config.data?.session) {
      const s = this.config.data.session as Session;
      this.session.set(s);

      const sessionDate = parse(s.sessionDate, 'yyyy-MM-dd', new Date());
      const startTime = parse(s.startTime.substring(0, 5), 'HH:mm', new Date());
      const endTime = parse(s.endTime.substring(0, 5), 'HH:mm', new Date());
      this.form.patchValue({
        newSessionDate: sessionDate,
        newStartTime: startTime,
        newEndTime: endTime,
      });
    }

    this.form
      .get('newSessionDate')!
      .valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((date) => {
        if (!date) {
          this.targetDateSessions.set([]);
          return;
        }
        this.loadTargetDateSessions(date);
      });
    this.form.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.loadMeals());
  }

  /** 日期或時間改了就重查；還在選的時候不送 */
  private loadMeals(): void {
    const s = this.session();
    const { newSessionDate, newStartTime, newEndTime } = this.form.value;
    const date = newSessionDate ? format(newSessionDate, 'yyyy-MM-dd') : '';
    const start = newStartTime ? format(newStartTime, 'HH:mm') : '';
    const end = newEndTime ? format(newEndTime, 'HH:mm') : '';
    const key = `${date} ${start} ${end}`;
    // 只改原因不用重查，查不到時也一樣
    if (key === this.mealsKey) return;
    this.mealsKey = key;
    if (!s || !date || date === s.sessionDate || !start || start >= end) {
      this.meals.clear();
      return;
    }
    this.reorder.set(`${format(newSessionDate!, 'M/d')} 的餐要另外訂`);
    this.meals.load(
      timer(300).pipe(
        switchMap(() => this.sessionsService.previewReschedule(s.id, date, start, end)),
      ),
    );
  }
  private mealsKey = '';

  /** 日期時間沒改也重查：按「再試一次」、送出時名單變了 */
  protected reloadMeals(): void {
    this.mealsKey = '';
    this.loadMeals();
  }

  private loadTargetDateSessions(date: Date): void {
    const s = this.session();
    if (!s) return;
    const dateStr = format(date, 'yyyy-MM-dd');
    this.loadingTargetDate.set(true);
    this.sessionsService.list({ from: dateStr, to: dateStr }).subscribe({
      next: (res) => {
        this.targetDateSessions.set(
          res.data
            .filter((session) => session.status === 'scheduled' && session.id !== s.id)
            .map((session) => ({
              courseName: session.courseName,
              className: session.className,
              campusName: session.campusName,
              startTime: session.startTime,
              endTime: session.endTime,
              teacherId: session.teacherId,
              teacherName: session.teacherName,
            })),
        );
        this.loadingTargetDate.set(false);
      },
      error: () => this.loadingTargetDate.set(false),
    });
  }

  protected closeDialog(): void {
    this.ref.close();
  }

  protected submit(): void {
    this.submitError.set(null);

    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    const s = this.session();
    if (!s || !this.meals.ready()) return;

    const formValue = this.form.value;

    const formattedDate = format(formValue.newSessionDate!, 'yyyy-MM-dd');
    const formattedStartTime = format(formValue.newStartTime!, 'HH:mm');
    const formattedEndTime = format(formValue.newEndTime!, 'HH:mm');
    if (formattedStartTime >= formattedEndTime) {
      this.submitError.set('開始時間需早於結束時間');
      return;
    }

    const send = () =>
      this.send(s.id, formattedDate, formattedStartTime, formattedEndTime, formValue.reason);
    // 改到別天會清掉點名（#3238）：先說清楚幾個人再送；同一天換時間出勤留著，不用問
    const marked = (s.attendancePresentCount ?? 0) + (s.attendanceAbsentCount ?? 0);
    if (formattedDate === s.sessionDate || (!s.attendanceTakenAt && marked === 0)) {
      send();
      return;
    }
    this.dialogService
      .open(ConfirmDialogComponent, {
        header: '清掉點名並調課',
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        data: {
          message: `這堂已點名${marked > 0 ? ` ${marked} 人` : ''}，改到別天會清掉點名紀錄，新日期要重新點名。`,
          acceptLabel: '清掉並調課',
          rejectLabel: '不調課',
        } satisfies ConfirmDialogData,
      })
      ?.onClose.subscribe((ok) => {
        if (ok) send();
      });
  }

  private send(
    sessionId: string,
    date: string,
    startTime: string,
    endTime: string,
    reason?: string | null,
  ): void {
    this.isSubmitting.set(true);
    this.meals.changed.set(false);

    this.sessionsService
      .reschedule(sessionId, date, startTime, endTime, reason || undefined, this.meals.choice())
      .subscribe({
        next: () => {
          this.ref.close('refresh');
        },
        error: (err: unknown) => {
          this.isSubmitting.set(false);
          if (isMealsChanged(err)) {
            this.meals.changed.set(true);
            this.reloadMeals();
          } else {
            this.submitError.set(operationErrorMessage(err, '調課'));
          }
        },
      });
  }
}
