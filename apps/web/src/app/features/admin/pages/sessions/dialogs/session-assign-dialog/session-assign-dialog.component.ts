import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { SelectModule } from 'primeng/select';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { MessageService } from 'primeng/api';
import { SessionsService, type Session } from '@core/sessions.service';
import { type BusyEntry, firstClash } from '@clessia/schedule-rules';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';

interface SessionAssignDialogData {
  readonly session?: Session;
}

interface TeacherOption {
  readonly id: string;
  readonly displayName: string;
  /** 這個時段已有課：鎖住、排最後，`busyLabel` 寫撞到哪一堂 */
  readonly disabled: boolean;
  readonly busyLabel: string | null;
}

/** 撞到哪一段課：別校有課帶校名；看不到的分校只說有課，不露細節（同代課視窗，#3556） */
const busyLabel = (b: BusyEntry, campusId: string): string =>
  b.className === null
    ? '這個時段在別的分校有課'
    : `${b.campusId === campusId ? '' : b.campusName + ' '}${b.start}–${b.end} 有課`;

import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { operationErrorMessage } from '@shared/utils/api-error.util';
@Component({
  selector: 'app-session-assign-dialog',
  imports: [DialogFrameComponent, ReactiveFormsModule, SelectModule, InlineNoticeComponent],
  templateUrl: './session-assign-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionAssignDialogComponent implements OnInit {
  private readonly config = inject(DynamicDialogConfig);
  private readonly ref = inject(DynamicDialogRef);
  private readonly sessionsService = inject(SessionsService);
  private readonly messageService = inject(MessageService);
  private readonly fb = inject(FormBuilder);

  readonly session = signal<Session | null>(null);
  readonly teachers = signal<TeacherOption[]>([]);
  readonly loadingTeachers = signal(false);
  readonly isSubmitting = signal(false);
  readonly submitError = signal<string | null>(null);
  protected readonly allBusy = computed(
    () => this.teachers().length > 0 && this.teachers().every((t) => t.disabled),
  );

  readonly form = this.fb.group({
    teacherId: ['', Validators.required],
  });

  ngOnInit(): void {
    const data = this.config.data as SessionAssignDialogData | undefined;
    if (!data?.session) {
      this.submitError.set('缺少課堂資料，無法指派老師');
      return;
    }

    this.session.set(data.session);
    this.loadTeachers();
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

    const currentSession = this.session();
    const teacherId = this.form.value.teacherId;
    if (!currentSession || !teacherId) {
      return;
    }

    this.isSubmitting.set(true);
    this.sessionsService
      .batchAssignTeacher({
        sessionIds: [currentSession.id],
        teacherId,
      })
      .subscribe({
        next: (result) => {
          if (result.updated > 0) {
            this.messageService.add({
              severity: 'success',
              summary: '成功',
              detail: '已完成老師指派',
            });
            this.ref.close('refresh');
            return;
          }

          const conflictMessage =
            result.skippedNotEligible > 0
              ? '該老師未具備此課程科目或分校資格'
              : result.conflicts.length > 0
                ? '該老師於此時段已有其他課堂，請改選其他老師'
                : '沒有可更新的課堂';
          this.submitError.set(conflictMessage);
          this.isSubmitting.set(false);
        },
        error: (err: unknown) => {
          this.submitError.set(operationErrorMessage(err, '指派老師'));
          this.isSubmitting.set(false);
        },
      });
  }

  private loadTeachers(): void {
    const currentSession = this.session();
    if (!currentSession) {
      this.teachers.set([]);
      return;
    }

    this.loadingTeachers.set(true);
    // 誰可以排、誰那天哪些時段有課：跟代課、安排補課同一支。停用的不列、別校的課也算有課（#3556）
    this.sessionsService
      .teacherAvailability(currentSession.sessionDate, [currentSession.id])
      .subscribe({
        next: (day) => {
          const target = day.targets[0]!;
          this.teachers.set(
            day.teachers
              .filter(
                (t) =>
                  t.campusIds.includes(target.campusId) && t.subjectIds.includes(target.subjectId),
              )
              .map((t): TeacherOption => {
                const clash = firstClash(
                  day.teacherBusy.filter((b) => b.teacherId === t.id),
                  { start: target.startTime, end: target.endTime },
                );
                return {
                  id: t.id,
                  displayName: t.name,
                  disabled: !!clash,
                  busyLabel: clash && busyLabel(clash, target.campusId),
                };
              })
              .sort((a, b) => Number(a.disabled) - Number(b.disabled)),
          );
          this.loadingTeachers.set(false);
        },
        error: () => {
          this.submitError.set('無法載入老師清單，請稍後再試');
          this.loadingTeachers.set(false);
        },
      });
  }
}
