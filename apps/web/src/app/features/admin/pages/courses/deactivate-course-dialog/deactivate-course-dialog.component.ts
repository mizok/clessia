import { Component, inject, signal } from '@angular/core';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { CoursesService, type Course } from '@core/courses.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { saveErrorText } from '../course-form-dialog.component';

/**
 * 「⋯ → 停用課程」（#3060）：原本在編輯表單裡的「停用模式」搬到這裡，跟停用班級同款（一個「停用方式」radio＋單一送出）。
 * 預設「僅停用課程」：停課未來課堂會連開班中的班一起停，是要主動選的那一個（規格 ③：停用課程不停班）。
 */
@Component({
  selector: 'app-deactivate-course-dialog',
  imports: [DialogFrameComponent],
  templateUrl: './deactivate-course-dialog.component.html',
})
export class DeactivateCourseDialogComponent {
  private readonly coursesService = inject(CoursesService);
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig);

  protected readonly course: Course = this.config.data.course;
  /** 這門課開班中的班數（開窗端算好帶進來） */
  protected readonly openCount: number = this.config.data.openCount ?? 0;
  protected readonly loading = signal(false);

  protected readonly modes = [
    { value: 'keep_sessions', label: '僅停用課程' },
    { value: 'cancel_future_sessions', label: '停用並停課未來課堂' },
  ] as const;
  protected readonly mode = signal<'keep_sessions' | 'cancel_future_sessions'>('keep_sessions');

  protected submit(): void {
    const mode = this.mode();
    const name = this.course.name;
    this.loading.set(true);
    this.coursesService
      .update(this.course.id, { isActive: false, deactivateMode: mode })
      .subscribe({
        next: (res) => {
          const n = res.cancelledFutureSessions ?? 0;
          this.messageService.add({
            severity: 'success',
            summary: '已停用',
            detail:
              mode === 'keep_sessions'
                ? `已停用「${name}」`
                : n > 0
                  ? `「${name}」已停用，已停課 ${n} 堂未來課堂`
                  : `「${name}」已停用，沒有要停課的未來課堂`,
          });
          this.ref.close(true);
        },
        error: (err) => {
          this.loading.set(false);
          this.messageService.add({
            severity: 'error',
            summary: '停用失敗',
            detail: saveErrorText(err),
          });
        },
      });
  }

  protected cancel(): void {
    this.ref.close();
  }
}
