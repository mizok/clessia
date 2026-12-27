import type { DialogService } from 'primeng/dynamicdialog';
import { catchError, forkJoin, map, of, switchMap, type Observable } from 'rxjs';

import type { Course, CoursesService } from '@core/courses.service';
import {
  DeactivateCourseDialogComponent,
  type DeactivateCourseDialogData,
} from './deactivate-course-dialog.component';

/**
 * 停用課程的入口（#3463）：先抓預覽再開視窗，視窗自己送出。回 `true`＝停用了，`false`＝取消。
 * 「班也一起停用」算不出來（超過 50 班）不擋開窗，原因寫在那個選項裡，還可以選「只是不再開新班」。
 */
export function openCourseDeactivate(
  deps: {
    readonly dialogService: DialogService;
    readonly coursesService: CoursesService;
    readonly appendTo?: HTMLElement | 'body';
  },
  course: Course,
  note?: string,
): Observable<boolean> {
  return forkJoin({
    keep: deps.coursesService.deactivatePreview(course.id, { mode: 'keep_classes', endDates: [] }),
    end: deps.coursesService.deactivatePreview(course.id, { mode: 'end_classes' }).pipe(
      map(({ data }) => ({ data })),
      catchError((err: { error?: { error?: string } }) =>
        of({ error: err.error?.error ?? '讀不到要處理的課與報名，請關掉重開' }),
      ),
    ),
  }).pipe(
    switchMap(({ keep, end }) => {
      const data: DeactivateCourseDialogData = {
        course,
        note,
        openClasses: keep.data.openClasses,
        end,
      };
      const ref = deps.dialogService.open(DeactivateCourseDialogComponent, {
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: deps.appendTo ?? 'body',
        data,
      });
      return ref ? ref.onClose : of(undefined);
    }),
    map((result: unknown) => result === true),
  );
}
