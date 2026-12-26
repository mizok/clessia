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
import { StaffService } from '@core/staff.service';
import { CoursesService } from '@core/courses.service';
import { forkJoin } from 'rxjs';
import { format, startOfWeek, endOfWeek } from 'date-fns';

interface TeacherOption {
  readonly id: string;
  readonly displayName: string;
  readonly weeklySessionCount: number;
  /** 這個時段已有課（同 API 的 TEACHER_CONFLICT 口徑）：鎖住、排最後，標籤寫撞到哪一堂 */
  readonly disabled: boolean;
  readonly busyLabel: string | null;
}

/** 跟 API 同一份（`lib/session-occupancy.ts` OCCUPYING_SESSION_STATUSES）：停課不佔老師 */
const OCCUPYING = new Set(['scheduled', 'completed']);
/** 同課表頁的 FETCH_LIMIT：一週／一天的課不會超過這個數 */
const FETCH_LIMIT = 500;

/**
 * 代課老師在 `target` 這堂的時段撞到哪一堂（#2735 F）。口徑同 API substitute 的 409：
 * 同一天、佔用中的課、不是這堂自己、時間重疊（接續不算），**不分分校**。
 */
export function conflictingSession(
  teacherId: string,
  target: Pick<Session, 'id' | 'sessionDate' | 'startTime' | 'endTime'>,
  sameDay: readonly Session[],
): Session | undefined {
  return sameDay.find(
    (p) =>
      p.teacherId === teacherId &&
      p.id !== target.id &&
      p.sessionDate === target.sessionDate &&
      OCCUPYING.has(p.status) &&
      p.startTime.slice(0, 5) < target.endTime.slice(0, 5) &&
      target.startTime.slice(0, 5) < p.endTime.slice(0, 5),
  );
}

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
  private readonly staffService = inject(StaffService);
  private readonly coursesService = inject(CoursesService);
  private readonly messageService = inject(MessageService);
  private readonly fb = inject(FormBuilder);

  readonly session = signal<Session | null>(null);
  readonly teacherOptions = signal<TeacherOption[]>([]);
  readonly loadingTeachers = signal(false);
  readonly isSubmitting = signal(false);
  protected readonly allBusy = computed(
    () => this.teacherOptions().length > 0 && this.teacherOptions().every((t) => t.disabled),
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
      teachersRes: this.staffService.list({ role: 'teacher', campusIds: [s.campusId] }),
      courseRes: this.coursesService.get(s.courseId),
      weekSessions: this.sessionsService.list({
        from: format(weekStart, 'yyyy-MM-dd'),
        to: format(weekEnd, 'yyyy-MM-dd'),
        campusIds: [s.campusId],
        pageSize: FETCH_LIMIT,
      }),
      // 撞堂不分分校（API 也不分）：當天整個機構的課另拉一次
      daySessions: this.sessionsService.list({
        from: s.sessionDate,
        to: s.sessionDate,
        statuses: [...OCCUPYING],
        pageSize: FETCH_LIMIT,
      }),
    }).subscribe({
      next: ({ teachersRes, courseRes, weekSessions, daySessions }) => {
        const subjectId = courseRes.data.subjectId;
        const countMap = new Map<string, number>();
        weekSessions.data.forEach((session) => {
          if (session.teacherId && session.status === 'scheduled') {
            countMap.set(session.teacherId, (countMap.get(session.teacherId) ?? 0) + 1);
          }
        });
        const available = teachersRes.data
          .filter(
            (t) =>
              t.id !== s.teacherId &&
              t.campusIds.includes(s.campusId) &&
              t.subjectIds.includes(subjectId),
          )
          .map((t): TeacherOption => {
            const busy = conflictingSession(t.id, s, daySessions.data);
            return {
              id: t.id,
              displayName: t.displayName,
              weeklySessionCount: countMap.get(t.id) ?? 0,
              disabled: !!busy,
              // 別校有課帶校名：主任要知道去哪一校調那堂
              busyLabel: busy
                ? `${busy.campusId === s.campusId ? '' : busy.campusName + ' '}${busy.startTime.slice(0, 5)}–${busy.endTime.slice(0, 5)} 有課`
                : null,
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
