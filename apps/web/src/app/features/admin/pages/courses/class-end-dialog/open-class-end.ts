import type { DialogService } from 'primeng/dynamicdialog';
import { map, of, switchMap, type Observable } from 'rxjs';

import type { ClassEndTarget, ClassesService } from '@core/classes.service';
import { ClassEndDialogComponent, type ClassEndDialogResult } from './class-end-dialog.component';

/**
 * 停用班級、把結束日改早（R29，#3365）共用的入口：先抓預覽，再開視窗；視窗自己送出。
 * 回 `true`＝處理完了（呼叫端重抓），`false`＝取消。抓預覽失敗照 HTTP 錯誤丟出，呼叫端自己提示
 */
export function openClassEnd(
  deps: {
    readonly dialogService: DialogService;
    readonly classesService: ClassesService;
    readonly appendTo?: HTMLElement | 'body';
  },
  classId: string,
  target: ClassEndTarget,
): Observable<boolean> {
  return deps.classesService.endPreview(classId, target).pipe(
    switchMap(({ data: p }) => {
      const deactivate = 'deactivate' in target;
      const ref = deps.dialogService.open(ClassEndDialogComponent, {
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: deps.appendTo ?? 'body',
        data: {
          mode: 'end',
          classId,
          via: deactivate ? 'deactivate' : 'shorten',
          className: p.className,
          campusName: p.campusName,
          fromDate: p.fromDate,
          toDate: p.endDate,
          sessions: p.sessions,
          unscheduled: p.unscheduled,
          missedDates: p.missedDates,
          ending: p.ending,
          meals: p.meals,
          todayMeals: p.todayMeals,
          elsewhereMeals: p.elsewhereMeals,
          trials: p.trials,
          requests: p.requests,
          requestCount: p.requestCount,
          paidAfter: p.paidAfter,
          paidAfterCount: p.paidAfterCount,
        },
      });
      return ref ? ref.onClose : of(undefined);
    }),
    map((result: ClassEndDialogResult | undefined) => result?.mode === 'end'),
  );
}
