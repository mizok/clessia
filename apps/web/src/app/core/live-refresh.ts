import { DestroyRef, computed, inject, signal, type Signal } from '@angular/core';
import { defer, finalize, tap, type Observable } from 'rxjs';

/** 「看現況」頁的自動刷新間隔（擁有者 12-04）：管理端儀表板、老師課表 */
export const LIVE_REFRESH_STAFF_MS = 30_000;
/** 家長首頁、家長到班頁 */
export const LIVE_REFRESH_PARENT_MS = 60_000;

/** 連續幾輪失敗才說「資料舊了」（擁有者 12-04：一次網路失誤不吵人） */
const STALE_AFTER_FAILURES = 2;

export interface LiveRefresh {
  /** 手動重讀（下拉、標題列鈕、「點此重試」）；上一輪還沒回就等它，不另打 */
  refresh(): void;
  /** 手動重讀還沒回完（鈕轉、disabled；下拉指示轉）。自動那幾輪不算 —— 畫面不寫「自動更新中」（H10） */
  readonly refreshing: Signal<boolean>;
  /**
   * 「資料舊了」：離線或連續 2 輪失敗時，離最後一次成功幾分鐘；正常＝`null`（什麼都不顯示）。
   * 從沒成功過也是 `null` —— 那時頁面自己的讀取失敗狀態在講。
   */
  readonly staleMinutes: Signal<number | null>;
  /**
   * 包住頁面的每一支請求：數還沒回的（上一輪沒回完就跳過這輪），全部回完算一輪；
   * 其中有一支 error 就算這輪失敗。**要放在頁面自己的 `catchError` 之前**，不然看不到失敗。
   */
  track<T>(source: Observable<T>): Observable<T>;
}

/**
 * 頁面開著時每 `everyMs` 呼叫一次 `run`（重讀；呼叫端負責「安靜」——不清成讀取中）。
 * 在注入情境呼叫，頁面銷毀時自動收掉。
 *
 * - 分頁看不到（`visibilityState !== 'visible'`）就停；看得到時**立刻一次**並重起計時
 * - 離線（`navigator.onLine === false`）不打；連回線上立刻一次
 * - 上一輪 `track` 的請求還沒回完就跳過這輪 —— 慢網路不堆請求
 *
 * 畫面上不寫「自動更新中」（H10）。資料沒變時不重排靠的是 `etag.interceptor.ts` 回同一份 body。
 */
export function liveRefresh(everyMs: number, run: () => void): LiveRefresh {
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight = 0;
  let roundFailed = false;
  /** 這輪有請求出去過、還沒收 —— 同一拍回來好幾支時只收一次 */
  let roundOpen = false;
  const offline = signal(!navigator.onLine);
  const failures = signal(0);
  const lastOkAt = signal<number | null>(null);
  const now = signal(Date.now());
  const refreshing = signal(false);

  const tick = () => {
    now.set(Date.now());
    if (document.visibilityState !== 'visible' || !navigator.onLine || inFlight > 0) return;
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
  const onNetwork = () => {
    offline.set(!navigator.onLine);
    tick();
  };
  sync();
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', onNetwork);
  window.addEventListener('offline', onNetwork);
  inject(DestroyRef).onDestroy(() => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', onNetwork);
    window.removeEventListener('offline', onNetwork);
  });

  const settle = () => {
    if (!roundOpen || inFlight > 0) return;
    roundOpen = false;
    if (roundFailed) failures.update((n) => n + 1);
    else {
      failures.set(0);
      lastOkAt.set(Date.now());
    }
    roundFailed = false;
    now.set(Date.now());
    refreshing.set(false);
  };

  return {
    refresh() {
      refreshing.set(true);
      if (inFlight === 0) run();
      // run 沒發任何請求（例如還沒選孩子）就沒有回來的那一刻，直接收
      if (inFlight === 0) refreshing.set(false);
    },
    refreshing: refreshing.asReadonly(),
    staleMinutes: computed(() => {
      const ok = lastOkAt();
      if (ok === null || (!offline() && failures() < STALE_AFTER_FAILURES)) return null;
      return Math.max(0, Math.floor((now() - ok) / 60_000));
    }),
    track: <T>(source: Observable<T>) =>
      defer(() => {
        inFlight++;
        roundOpen = true;
        return source.pipe(
          tap({ error: () => (roundFailed = true) }),
          // 晚一拍再收：switchMap 換新請求時舊的先 finalize、新的才進來，同一拍收會把「被取消」算成一輪成功
          finalize(() => {
            inFlight--;
            queueMicrotask(settle);
          }),
        );
      }),
  };
}
