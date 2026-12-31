import type { DialogService } from 'primeng/dynamicdialog';
import { map, of, switchMap, type Observable } from 'rxjs';

import type { ClassesService } from '@core/classes.service';
import {
  ClassReopenDialogComponent,
  type ClassReopenDialogData,
  type ClassReopenResult,
} from './class-reopen-dialog.component';

interface ClassReopenDeps {
  readonly dialogService: DialogService;
  readonly classesService: ClassesService;
  readonly appendTo?: HTMLElement | 'body';
}

export interface ClassReopened {
  readonly endDate: string | null;
  /** 這次排回的課（接著要恢復上課的，這幾堂已經不是停課，#3471）；沒有是 [] */
  readonly sessionIds: readonly string[];
}

export interface ClassReopenOptions {
  /** 已經選好的新結束日（編輯班級）；null＝不設。不給＝視窗自己問 */
  readonly endDate?: string | null;
  /** 視窗自己問時，最早只能選這天，先填好（調課到結束日之後，#3471） */
  readonly minDate?: string;
  /** 給了才有〔去排課〕：恢復完、之後的月份還沒排課時用 */
  readonly onGenerate?: (endDate: string | null) => void;
}

/**
 * 恢復開班、延長、改結束日（#3469）共用的入口：先抓預覽，再開視窗；視窗自己送出、自己提示。
 * 回新的結束日與排回的課＝處理完了（呼叫端重抓），`null`＝取消、什麼都沒動。
 * 打不開（例如課程停用著）照 HTTP 錯誤丟出，呼叫端自己提示
 */
export function openClassReopen(
  deps: ClassReopenDeps,
  classId: string,
  { onGenerate, ...options }: ClassReopenOptions = {},
): Observable<ClassReopened | null> {
  const start = options.endDate !== undefined ? options.endDate : (options.minDate ?? null);
  return deps.classesService.reopenPreview(classId, start).pipe(
    switchMap(({ data: preview }) => {
      const ref = deps.dialogService.open(ClassReopenDialogComponent, {
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: deps.appendTo ?? 'body',
        data: {
          classId,
          preview,
          ...options,
          canGenerate: !!onGenerate,
        } satisfies ClassReopenDialogData,
      });
      return ref ? ref.onClose : of(undefined);
    }),
    map((result: ClassReopenResult | undefined) => {
      if (!result) return null;
      if (result.generate) onGenerate?.(result.endDate);
      return { endDate: result.endDate, sessionIds: result.sessionIds };
    }),
  );
}
