import { DestroyRef, computed, inject, signal, type Signal } from '@angular/core';
import { defer, finalize, tap, type Observable } from 'rxjs';

import { onEtagResult, type EtagResult } from './etag.interceptor';

/** 「看現況」頁的自動刷新間隔（擁有者 12-04）：管理端儀表板、老師課表 */
export const LIVE_REFRESH_STAFF_MS = 30_000;
/** 家長首頁、家長到班頁 */
export const LIVE_REFRESH_PARENT_MS = 60_000;

/** 手動重讀的轉圈最少顯示多久：API 很快回也要看得出「有動」 */
export const MIN_REFRESHING_MS = 400;
/** 「已是最新／已更新」顯示多久 */
export const RESULT_SHOWN_MS = 1500;

/** 連續幾輪失敗才說「資料舊了」（擁有者 12-04：一次網路失誤不吵人） */
const STALE_AFTER_FAILURES = 2;

export interface LiveRefresh {
  /** 自動重讀的間隔（毫秒），給藥丸的 aria-label 說「每 N 秒」 */
  readonly everyMs: number;
  /** 手動重讀（下拉、標題列鈕、「點此重試」）；上一輪還沒回就等它，不另打 */
  refresh(): void;
  /** 手動重讀還沒回完（鈕轉、disabled；下拉指示轉）。自動那幾輪不算 —— 畫面不寫「自動更新中」（H10） */
  readonly refreshing: Signal<boolean>;
  /**
   * 距下次自動重讀還有幾秒（每秒更新）；分頁看不到、離線、`paused` 時＝`null`（鈕顯示「—」）。
   * 手動重讀完會歸零重起。
   */
  readonly remaining: Signal<number | null>;
  /** 倒數走了幾成（0～1），給外圈進度環；暫停時 0 */
  readonly progress: Signal<number>;
  /**
   * **手動**重讀回來後的結果，顯示 1.5 秒就回 `null`：`'same'`＝這輪每個 GET 的 ETag 都跟上次相同，
   * `'changed'`＝至少一個換了；這輪沒有任何 GET 就不設（`etag.interceptor.ts` 的 `onEtagResult`）。自動輪詢不設。
   */
  readonly lastResult: Signal<'same' | 'changed' | null>;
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
export function liveRefresh(
  everyMs: number,
  run: () => void,
  /** 回 true 時不自動重讀、倒數顯示「—」（例：管理端課表批次模式，免得勾選被清掉）；手動重讀照常 */
  paused: () => boolean = () => false,
): LiveRefresh {
  let timer: ReturnType<typeof setInterval> | undefined;
  let clockTimer: ReturnType<typeof setInterval> | undefined;
  let spinTimer: ReturnType<typeof setTimeout> | undefined;
  let manualAt = 0;
  let resultTimer: ReturnType<typeof setTimeout> | undefined;
  /** 這輪期間每個 API GET 回應的 ETag 比對結果（`etag.interceptor.ts` 報的），跟頁面怎麼包請求無關 */
  let roundMarks: EtagResult[] = [];
  let roundResult: 'same' | 'changed' | null = null;
  let inFlight = 0;
  let roundFailed = false;
  /** 這輪有請求出去過、還沒收 —— 同一拍回來好幾支時只收一次 */
  let roundOpen = false;
  const offline = signal(!navigator.onLine);
  const failures = signal(0);
  const lastOkAt = signal<number | null>(null);
  const now = signal(Date.now());
  const refreshing = signal(false);
  /** 下次自動重讀的時刻；每秒走的時鐘讓倒數秒數跟著動 */
  const nextAt = signal<number | null>(null);
  const clock = signal(Date.now());
  const lastResult = signal<'same' | 'changed' | null>(null);

  const tick = () => {
    now.set(Date.now());
    if (document.visibilityState === 'visible') nextAt.set(Date.now() + everyMs);
    if (document.visibilityState !== 'visible' || !navigator.onLine || inFlight > 0 || paused())
      return;
    run();
  };
  const sync = () => {
    clearInterval(timer);
    clearInterval(clockTimer);
    timer = clockTimer = undefined;
    if (document.visibilityState !== 'visible') {
      nextAt.set(null);
      return;
    }
    nextAt.set(Date.now() + everyMs);
    clock.set(Date.now());
    timer = setInterval(tick, everyMs);
    clockTimer = setInterval(() => clock.set(Date.now()), 1000);
  };
  /** 手動那輪收尾：轉圈至少顯示 MIN_REFRESHING_MS，收完倒數從頭走 */
  const endManual = () => {
    clearTimeout(spinTimer);
    const wait = Math.max(0, manualAt + MIN_REFRESHING_MS - Date.now());
    const done = () => {
      refreshing.set(false);
      if (roundResult) {
        lastResult.set(roundResult);
        clearTimeout(resultTimer);
        resultTimer = setTimeout(() => lastResult.set(null), RESULT_SHOWN_MS);
      }
      sync();
    };
    if (wait === 0) done();
    else spinTimer = setTimeout(done, wait);
  };
  const onVisibility = () => {
    sync();
    tick();
  };
  const onNetwork = () => {
    offline.set(!navigator.onLine);
    tick();
  };
  const offEtag = onEtagResult((r) => {
    if (roundOpen) roundMarks.push(r);
  });
  sync();
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', onNetwork);
  window.addEventListener('offline', onNetwork);
  inject(DestroyRef).onDestroy(() => {
    clearInterval(timer);
    clearInterval(clockTimer);
    clearTimeout(spinTimer);
    clearTimeout(resultTimer);
    offEtag();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', onNetwork);
    window.removeEventListener('offline', onNetwork);
  });

  const settle = () => {
    if (!roundOpen || inFlight > 0) return;
    roundOpen = false;
    if (roundFailed) {
      failures.update((n) => n + 1);
      roundResult = null;
    } else {
      failures.set(0);
      lastOkAt.set(Date.now());
      // 任一個 changed → 有更新；全 same → 已是最新；一個 GET 都沒有 → 不出字
      roundResult =
        roundMarks.length === 0 ? null : roundMarks.includes('changed') ? 'changed' : 'same';
    }
    roundMarks = [];
    roundFailed = false;
    now.set(Date.now());
    if (refreshing()) endManual();
  };

  return {
    everyMs,
    refresh() {
      manualAt = Date.now();
      refreshing.set(true);
      sync(); // 按下去倒數歸零重起
      if (inFlight === 0) run();
      // run 沒發任何請求（例如還沒選孩子）就沒有回來的那一刻，直接收
      if (inFlight === 0) endManual();
    },
    refreshing: refreshing.asReadonly(),
    lastResult: lastResult.asReadonly(),
    remaining: computed(() => {
      const at = nextAt();
      if (at === null || offline() || paused()) return null;
      return Math.max(0, Math.ceil((at - clock()) / 1000));
    }),
    progress: computed(() => {
      const at = nextAt();
      if (at === null || offline() || paused()) return 0;
      return Math.min(1, Math.max(0, 1 - (at - clock()) / everyMs));
    }),
    staleMinutes: computed(() => {
      const ok = lastOkAt();
      if (ok === null || (!offline() && failures() < STALE_AFTER_FAILURES)) return null;
      return Math.max(0, Math.floor((now() - ok) / 60_000));
    }),
    track: <T>(source: Observable<T>) =>
      defer(() => {
        inFlight++;
        if (!roundOpen) roundMarks = []; // 一輪開始前清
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
