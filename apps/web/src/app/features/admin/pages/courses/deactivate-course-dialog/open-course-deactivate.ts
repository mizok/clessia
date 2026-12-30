import type { DialogService } from 'primeng/dynamicdialog';
import { catchError, map, of, switchMap, type Observable } from 'rxjs';

import type { Course, CourseDeactivateChoice, CoursesService } from '@core/courses.service';
import {
  DeactivateCourseDialogComponent,
  type DeactivateCourseDialogData,
} from './deactivate-course-dialog.component';

/**
 * 停用課程的入口（#3463）：先抓預覽再開視窗，視窗自己送出。回 `true`＝停用了，`false`＝取消。
 * 「班也一起停用」算不出來（超過 50 班）不擋開窗，原因寫在那個選項裡，還可以選「班繼續上到結束日」。
 *
 * 兩個預覽**一個回來再送下一個**：後端都要鎖同一門課，班多時一起送，後到的那個等不到鎖就回 409，視窗打不開。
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
  const preview = (choice: CourseDeactivateChoice) =>
    deps.coursesService.deactivatePreview(course.id, choice);
  return preview({ mode: 'keep_classes', endDates: [] }).pipe(
    switchMap((keep) =>
      preview({ mode: 'end_classes' }).pipe(
        map(({ data }) => ({ data })),
        catchError((err: { error?: { error?: string } }) =>
          of({ error: err.error?.error ?? '讀不到要處理的課與報名，請關掉重開' }),
        ),
        map((end) => ({ keep, end })),
      ),
    ),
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
