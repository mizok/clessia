import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { TextareaModule } from 'primeng/textarea';
import { SelectModule } from 'primeng/select';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { MessageService } from 'primeng/api';
import { Session, SessionsService } from '@core/sessions.service';
import { type BusyEntry, firstClash } from '@clessia/schedule-rules';
import { forkJoin } from 'rxjs';
import { format, startOfWeek, endOfWeek } from 'date-fns';

interface TeacherOption {
  readonly id: string;
  readonly displayName: string;
  readonly weeklySessionCount: number;
  /** 這個時段已有課或已停用：鎖住、排最後，`lockedLabel` 寫原因 */
  readonly disabled: boolean;
  readonly lockedLabel: string | null;
  /** 只有這堂原本的老師停用了才會列出來 */
  readonly inactive: boolean;
}

/** 同課表頁的 FETCH_LIMIT：一週的課不會超過這個數 */
const FETCH_LIMIT = 500;

/** 撞到哪一段課：別校有課帶校名，主任要知道去哪一校調那堂。看不到的分校只說有課，不露細節（#3556） */
const busyLabel = (b: BusyEntry, campusId: string): string =>
  b.className === null
    ? '這個時段在別的分校有課'
    : `${b.campusId === campusId ? '' : b.campusName + ' '}${b.start}–${b.end} 有課`;

import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { operationErrorMessage } from '@shared/utils/api-error.util';
@Component({
  selector: 'app-session-substitute-dialog',
  imports: [DialogFrameComponent, ReactiveFormsModule, TextareaModule, SelectModule],
  templateUrl: './session-substitute-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionSubstituteDialogComponent implements OnInit {
  private readonly config = inject(DynamicDialogConfig);
  private readonly ref = inject(DynamicDialogRef);
  private readonly sessionsService = inject(SessionsService);
  private readonly messageService = inject(MessageService);
  private readonly fb = inject(FormBuilder);

  readonly session = signal<Session | null>(null);
  readonly teacherOptions = signal<TeacherOption[]>([]);
  readonly loadingTeachers = signal(false);
  readonly isSubmitting = signal(false);
  /** 符合分校與科目的（不含停用的原老師） */
  protected readonly eligible = computed(() => this.teacherOptions().filter((t) => !t.inactive));
  protected readonly allBusy = computed(
    () => this.eligible().length > 0 && this.eligible().every((t) => t.disabled),
  );

  readonly form = this.fb.group({
    teacherId: ['', Validators.required],
    reason: [''],
  });

  ngOnInit() {
    if (this.config.data?.session) {
      this.session.set(this.config.data.session);
    }
    this.loadTeachers();
  }

  private loadTeachers() {
    const s = this.session();
    if (!s) {
      this.teacherOptions.set([]);
      return;
    }

    this.loadingTeachers.set(true);
    const weekStart = startOfWeek(new Date(`${s.sessionDate}T00:00:00`), { weekStartsOn: 1 });
    const weekEnd = endOfWeek(weekStart, { weekStartsOn: 1 });

    forkJoin({
      // 誰可以排、誰那天哪些時段有課：跟安排補課同一支。停用的不列、別校的課也算有課（#3556）
      day: this.sessionsService.teacherAvailability(s.sessionDate, [s.id]),
      weekSessions: this.sessionsService.list({
        from: format(weekStart, 'yyyy-MM-dd'),
        to: format(weekEnd, 'yyyy-MM-dd'),
        campusIds: [s.campusId],
        pageSize: FETCH_LIMIT,
      }),
    }).subscribe({
      next: ({ day, weekSessions }) => {
        const target = day.targets[0]!;
        const countMap = new Map<string, number>();
        weekSessions.data.forEach((session) => {
          if (session.teacherId && session.status === 'scheduled') {
            countMap.set(session.teacherId, (countMap.get(session.teacherId) ?? 0) + 1);
          }
        });
        const available = day.teachers
          .filter((t) =>
            t.id === target.teacherId
              ? t.status !== 'active'
              : t.campusIds.includes(target.campusId) && t.subjectIds.includes(target.subjectId),
          )
          .map((t): TeacherOption => {
            const inactive = t.status !== 'active';
            const clash = firstClash(
              day.teacherBusy.filter((b) => b.teacherId === t.id),
              { start: target.startTime, end: target.endTime },
            );
            return {
              id: t.id,
              displayName: t.name,
              weeklySessionCount: countMap.get(t.id) ?? 0,
              disabled: inactive || !!clash,
              lockedLabel: inactive ? '已停用' : clash && busyLabel(clash, target.campusId),
              inactive,
            };
          })
          .sort(
            (a, b) =>
              Number(a.disabled) - Number(b.disabled) ||
              a.weeklySessionCount - b.weeklySessionCount,
          );
        this.teacherOptions.set(available);
        this.loadingTeachers.set(false);
      },
      error: () => this.loadingTeachers.set(false),
    });
  }

  protected closeDialog(): void {
    this.ref.close();
  }

  protected submit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    const s = this.session();
    if (!s) return;

    this.isSubmitting.set(true);
    const formValue = this.form.value;

    this.sessionsService
      .substitute(s.id, formValue.teacherId!, formValue.reason || undefined)
      .subscribe({
        next: () => {
          this.messageService.add({
            severity: 'success',
            summary: '成功',
            detail: '已成功安排代課',
          });
          this.ref.close('refresh');
        },
        error: (error: { error?: { error?: string } }) => {
          this.messageService.add({
            severity: 'error',
            summary: '沒能安排代課',
            detail: operationErrorMessage(error, '安排代課'),
          });
          this.isSubmitting.set(false);
        },
      });
  }
}
