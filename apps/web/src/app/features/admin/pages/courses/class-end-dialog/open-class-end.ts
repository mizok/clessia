import type { DialogService } from 'primeng/dynamicdialog';
import { map, of, switchMap, type Observable } from 'rxjs';

import type { ClassEndTarget, ClassesService } from '@core/classes.service';
import {
  ClassEndDialogComponent,
  type ClassEndDialogData,
  type ClassEndDialogResult,
} from './class-end-dialog.component';

interface ClassEndDeps {
  readonly dialogService: DialogService;
  readonly classesService: ClassesService;
  readonly appendTo?: HTMLElement | 'body';
}

function openDialog(deps: ClassEndDeps, data: ClassEndDialogData): Observable<boolean> {
  const ref = deps.dialogService.open(ClassEndDialogComponent, {
    width: 'var(--dlg-w-md)',
    modal: true,
    showHeader: false,
    appendTo: deps.appendTo ?? 'body',
    data,
  });
  return (ref ? ref.onClose : of(undefined)).pipe(
    map((result: ClassEndDialogResult | undefined) => result?.mode === 'end'),
  );
}

/**
 * 停用班級、把結束日改早（R29，#3365）共用的入口：先抓預覽，再開視窗；視窗自己送出。
 * 回 `true`＝處理完了（呼叫端重抓），`false`＝取消。抓預覽失敗照 HTTP 錯誤丟出，呼叫端自己提示
 */
export function openClassEnd(
  deps: ClassEndDeps,
  classId: string,
  target: ClassEndTarget,
  note?: string,
): Observable<boolean> {
  return deps.classesService.endPreview(classId, target).pipe(
    switchMap(({ data: p }) => {
      const deactivate = 'deactivate' in target;
      return openDialog(deps, {
        mode: 'end',
        classId,
        via: deactivate ? 'deactivate' : 'shorten',
        note,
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
        trialMeals: p.trialMeals,
        trials: p.trials,
        requests: p.requests,
        requestCount: p.requestCount,
        paidAfter: p.paidAfter,
        paidAfterCount: p.paidAfterCount,
      });
    }),
  );
}

/** 停用幾個班（批次列、刪除被擋時的改為停用，#3454）：一班開單班視窗，兩班以上開總表、確認一次 */
export function openClassesDeactivate(
  deps: ClassEndDeps,
  classIds: readonly string[],
  note?: string,
): Observable<boolean> {
  if (classIds.length === 1) return openClassEnd(deps, classIds[0]!, { deactivate: true }, note);
  return deps.classesService
    .batchEndPreview(classIds)
    .pipe(switchMap(({ data }) => openDialog(deps, { mode: 'end-many', note, ...data })));
}
