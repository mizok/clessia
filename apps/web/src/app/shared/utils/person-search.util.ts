import { DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { Observable, Subscription } from 'rxjs';

import { operationErrorMessage } from './api-error.util';

/**
 * 表單裡邊打邊搜既有的人（家長、學生）。欄位初始化時叫（要在注入環境裡）。
 *
 * **沒搜成不是找不到**（#3725、#3726）：寫成找不到，使用者會再建一位重複的。所以分開寫：
 * 搜成功且 0 筆才是找不到；沒有權限、連不上、伺服器出錯各寫一句，由畫面放在欄位下方。
 * `taken`：已經在名單上、不用再列的人。搜到的都是這種時，也不能說找不到；
 * 一次只抓前幾筆，他要找的可能排在後面，所以請他多打幾個字。
 */
export function injectPersonSearch<T>(
  who: '家長' | '學生',
  list: (search: string) => Observable<{ readonly data: T[] }>,
  taken: (person: T) => boolean = () => false,
) {
  const destroyRef = inject(DestroyRef);
  const suggestions = signal<T[]>([]);
  const error = signal<string | null>(null);
  const allTaken = signal(false);
  const searched = signal(false);
  let running: Subscription | undefined;

  const reset = () => {
    running?.unsubscribe();
    error.set(null);
    allTaken.set(false);
    searched.set(false);
    suggestions.set([]);
  };

  return {
    suggestions: suggestions.asReadonly(),
    /** 沒搜成的原因；有值時不要顯示 `emptyText` */
    error: error.asReadonly(),
    /** 這次真的查完了；清單是空的時候，查完才能說找不到 */
    searched: searched.asReadonly(),
    emptyText: computed(() =>
      allTaken()
        ? `搜到的${who}都已經在名單上了。要找別人，請多打幾個字。`
        : `找不到這位${who}，換個字再找一次。`,
    ),
    clearError: () => error.set(null),
    /** 回到還沒搜的樣子，還沒回來的那次也丟掉（清空、重開對話框、換了搜尋範圍） */
    reset,
    search(query: string): void {
      // 丟掉上一次還沒回來的，不然舊的失敗會蓋掉新的結果
      running?.unsubscribe();
      running = list(query)
        .pipe(takeUntilDestroyed(destroyRef))
        .subscribe({
          next: ({ data }) => {
            const rest = data.filter((person) => !taken(person));
            error.set(null);
            searched.set(true);
            allTaken.set(data.length > 0 && rest.length === 0);
            suggestions.set(rest);
          },
          error: (err: { status?: number } | null) => {
            searched.set(false);
            error.set(
              err?.status === 0 || err?.status === 403
                ? operationErrorMessage(err, `搜尋${who}`)
                : `系統出了點問題，還不知道有沒有這位${who}。請稍後再搜尋一次。`,
            );
            suggestions.set([]);
          },
        });
    },
  };
}

export type PersonSearch<T> = ReturnType<typeof injectPersonSearch<T>>;
