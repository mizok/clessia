import { DestroyRef, inject } from '@angular/core';

/** 「看現況」頁的自動刷新間隔（擁有者 12-04）：管理端儀表板、老師課表 */
export const LIVE_REFRESH_STAFF_MS = 30_000;
/** 家長首頁、家長到班頁 */
export const LIVE_REFRESH_PARENT_MS = 60_000;

/**
 * 頁面開著時每 `everyMs` 呼叫一次 `run`（重讀；呼叫端負責「安靜」——不清成讀取中）。
 * 在注入情境呼叫，頁面銷毀時自動收掉。
 *
 * - 分頁看不到（`visibilityState !== 'visible'`）就停；看得到時**立刻一次**並重起計時
 * - 離線（`navigator.onLine === false`）不打
 * - `busy()` 為真（上一輪還沒回）跳過這輪 —— 慢網路不堆請求
 *
 * 畫面上不寫「自動更新中」（H10）。資料沒變時不重排靠的是 `etag.interceptor.ts` 回同一份 body。
 */
export function liveRefresh(everyMs: number, run: () => void, busy: () => boolean): void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const tick = () => {
    if (document.visibilityState !== 'visible' || !navigator.onLine || busy()) return;
    run();
  };
  const sync = () => {
    clearInterval(timer);
    timer = undefined;
    if (document.visibilityState !== 'visible') return;
    timer = setInterval(tick, everyMs);
  };
  const onVisibility = () => {
    sync();
    tick();
  };
  sync();
  document.addEventListener('visibilitychange', onVisibility);
  inject(DestroyRef).onDestroy(() => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  });
}
