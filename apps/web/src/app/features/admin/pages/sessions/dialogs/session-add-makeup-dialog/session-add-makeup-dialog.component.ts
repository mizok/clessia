import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { DatePickerModule } from 'primeng/datepicker';
import { TextareaModule } from 'primeng/textarea';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { format, parse, parseISO } from 'date-fns';
import { firstValueFrom, merge } from 'rxjs';

import { type Session, SessionsService } from '@core/sessions.service';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { operationErrorMessage } from '@shared/utils/api-error.util';
import { MakeupRosterListComponent } from '../makeup-roster-list.component';
import { type RosterChange, callText, makeupRoster, rosterEffects, toCall } from '../makeup-roster';

/** 關窗時回給課表的結果 */
export interface AddMakeupResult {
  date: string;
}

const md = (iso: string) => format(parse(iso, 'yyyy-MM-dd', new Date()), 'M/d');

/**
 * 停課那堂「加開一堂補課」（#1314 S7，A6 schedule 單堂 ⋯；設計經計畫席 11-13 gate）。
 *
 * 一支 `POST /sessions` 把課、連結、名單一次寫完（#3471）：失敗＝什麼都沒建，錯誤留在對話框。
 * 誰要來由後端判，行政可以拿掉、加別人。
 */
@Component({
  selector: 'app-session-add-makeup-dialog',
  imports: [
    DialogFrameComponent,
    ReactiveFormsModule,
    DatePickerModule,
    TextareaModule,
    InlineNoticeComponent,
    MakeupRosterListComponent,
  ],
  templateUrl: './session-add-makeup-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionAddMakeupDialogComponent {
  private readonly config = inject(DynamicDialogConfig);
  private readonly ref = inject(DynamicDialogRef);
  private readonly sessions = inject(SessionsService);
  private readonly fb = inject(FormBuilder);
  private readonly messageService = inject(MessageService);

  protected readonly cancelled = this.config.data.session as Session;
  protected readonly isSubmitting = signal(false);
  protected readonly submitError = signal<string | null>(null);
  /** 台灣的今天（R34，#3371） */
  protected readonly minDate = parseISO(inject(SystemClockService).todayTaipei());
  /** 「補 10/2 18:00 數學 A 的停課」 */
  protected readonly target = `補 ${md(this.cancelled.sessionDate)} ${this.cancelled.startTime.slice(0, 5)} ${this.cancelled.className} 的停課`;

  protected readonly form = this.fb.group({
    date: [<Date | null>null, Validators.required],
    start: [parse(this.cancelled.startTime.slice(0, 5), 'HH:mm', new Date()), Validators.required],
    end: [parse(this.cancelled.endTime.slice(0, 5), 'HH:mm', new Date()), Validators.required],
    /** 原老師或未指派（停課那堂沒老師時只有未指派） */
    keepTeacher: [this.cancelled.teacherId !== null],
    reason: [`補 ${md(this.cancelled.sessionDate)} 停課`],
  });
  protected readonly roster = makeupRoster();
  /** 最早只能排今天，今天已經下課的時段很少見，不另外判 */
  private readonly change = computed((): RosterChange => ({
    people: this.roster.people(),
    isOn: this.roster.isOn,
    kind: 'add',
    before: null,
    date: '',
    today: '',
    ended: false,
    swap: null,
  }));
  protected readonly effects = computed(() => rosterEffects(this.change()));
  /** 時間填好了、名單還沒讀到或沒有人可以排。結束早於開始時不關，按了會說原因 */
  protected noRoster(): boolean {
    return this.slot() !== null && this.roster.attendeeIds().length === 0;
  }

  constructor() {
    merge(
      this.form.controls.date.valueChanges,
      this.form.controls.start.valueChanges,
      this.form.controls.end.valueChanges,
    )
      .pipe(takeUntilDestroyed())
      .subscribe(() => this.loadRoster());
  }

  /** 表單上的日期與時間；還沒填好、結束早於開始＝null */
  private slot(): { date: string; startTime: string; endTime: string } | null {
    const { date, start, end } = this.form.getRawValue();
    if (!date || !start || !end) return null;
    const startTime = format(start, 'HH:mm');
    const endTime = format(end, 'HH:mm');
    return startTime < endTime ? { date: format(date, 'yyyy-MM-dd'), startTime, endTime } : null;
  }

  private loadRoster(): void {
    const query = this.slot();
    this.roster.load(query && { cancelledId: this.cancelled.id, query });
  }

  protected closeDialog(): void {
    this.ref.close();
  }

  protected async submit(): Promise<void> {
    // 送出中擋重送（同 #2479）：送出鈕 disabled 擋得住滑鼠，擋不住 Enter 再送一次表單
    if (this.isSubmitting()) return;
    this.submitError.set(null);
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const v = this.form.getRawValue();
    const slot = this.slot();
    if (!slot) {
      this.submitError.set('開始時間需早於結束時間');
      return;
    }
    // 名單還沒讀到、或沒有人可以排：原因寫在視窗那一行，送出鈕也是關的
    const attendeeIds = this.roster.attendeeIds();
    if (attendeeIds.length === 0) return;
    const call = toCall(this.change());
    this.isSubmitting.set(true);

    try {
      await firstValueFrom(
        this.sessions.create({
          classId: this.cancelled.classId,
          sessionDate: slot.date,
          startTime: slot.startTime,
          endTime: slot.endTime,
          teacherId: v.keepTeacher ? this.cancelled.teacherId : null,
          reason: v.reason?.trim() || undefined,
          makeupForSessionId: this.cancelled.id,
          attendeeIds,
        }),
      );
      if (call.length > 0) {
        this.messageService.add({
          severity: 'warn',
          summary: '補課已經加開，還要打電話',
          detail: callText(call),
          life: 10000,
        });
      }
      this.ref.close({ date: slot.date } satisfies AddMakeupResult);
    } catch (err) {
      this.submitError.set(operationErrorMessage(err, '加開補課'));
      this.isSubmitting.set(false);
      // 名單可能在這段時間變了（有人退班、退費），重讀才不會一直送同一份
      this.loadRoster();
    }
  }
}
