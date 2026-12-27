import { inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';

const pathOf = (url: string) => url.split(/[?#]/)[0];

/**
 * 網址的路徑變了就呼叫 `run`（#3551：換頁從最上面開始）；只改 query（篩選、換孩子）或 # 不算換頁。
 * 要在 injection context 呼叫。
 *
 * - 不用 outlet 的 `(activate)`：內層 outlet 換頁（系統設定、成績）、同一頁換人（學生 A → B）它都不發
 * - 在訂閱裡同步跑，不放 `effect`：晚一拍會蓋掉頁面自己捲到錨點的位置
 */
export function onPathChange(run: (from: string, to: string) => void): void {
  const router = inject(Router);
  let path = pathOf(router.url);
  router.events.pipe(takeUntilDestroyed()).subscribe((e) => {
    if (!(e instanceof NavigationEnd)) return;
    const next = pathOf(e.urlAfterRedirects);
    if (next === path) return;
    const from = path;
    path = next;
    run(from, next);
  });
}
