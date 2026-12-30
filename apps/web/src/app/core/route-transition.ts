import { inject } from '@angular/core';
import { Router } from '@angular/router';
import type { ActivatedRouteSnapshot, ViewTransitionInfo } from '@angular/router';

/**
 * 換頁的方向感（#1641，設計稿 kb/wiki/architecture/motion.md「換頁」）。
 *
 * 方向只看**網址段數**：`/admin/students`（2）→ `/admin/students/:id`（3）是往深一層，
 * 反過來是返回，段數一樣是同層（選單切換、設定頁的 tab）。刻意不另外維護層級表 ——
 * 新增路由不用記得多填一欄，瀏覽器的「上一頁」也照段數走，跟使用者看到的層級一致。
 */
export type RouteDirection = 'forward' | 'back' | 'lateral' | SwipeDirection;

/**
 * 手機內容區左右滑切到底部列鄰居（#3189，TabSwipeDirective）：next＝下一個分頁（新內容從右進）、prev 相反。
 * 段數一樣（同層），但使用者是用手指「推」過去的，動畫跟往深／返回同一組（styles.css 併在 forward／back）。
 */
export type SwipeDirection = 'next' | 'prev';

/**
 * 滑動方向跟著**那一次導航**走：`router.navigateByUrl(url, { info: { [SWIPE_DIR_INFO]: 'next' } })`。
 * 不寫全域旗標 —— 被取消或被搶（滑完馬上點別的分頁）的導航，方向不會殘留到下一次。
 */
export const SWIPE_DIR_INFO = 'swipeDir';

/**
 * 跟手預覽（#3192）已經把新頁滑到定位才導航：同一個 `extras.info` 帶 `{ [TAB_PAGER_INFO]: true }`，
 * 這次換頁的 VT 直接 skip——再疊一段 VT 會抖。
 */
export const TAB_PAGER_INFO = 'tabPager';

/** 手機選完身分、logo 的蓋板正在播（#3562）：同一個用法帶 `{ [ROLE_LAUNCH_INFO]: true }`，換頁的 VT 也 skip。 */
export const ROLE_LAUNCH_INFO = 'roleLaunch';

/**
 * 選完身分的蓋板還蓋著嗎（#3664）。`app-root` 的 `inert` 只有它會加，從蓋上到收掉都在。
 * 蓋著時不播任何 VT：`route-content` 是單獨一層，會畫在蓋板上面 —— 首頁先露出來、播完蓋板又跑回來。
 */
export const launchCoverUp = (): boolean => document.querySelector('app-root[inert]') !== null;

function swipeDirOf(info: unknown): SwipeDirection | null {
  const v = (info as Record<string, unknown> | null | undefined)?.[SWIPE_DIR_INFO];
  return v === 'next' || v === 'prev' ? v : null;
}

/** 方向寫在 `<html data-route-dir>` 上，styles.css 的 `::view-transition-*(route-content)` 讀它 */
export const ROUTE_DIR_ATTR = 'data-route-dir';

/**
 * 最後一次換頁 VT 的序號。快速連續換頁時，前一個被新的 `startViewTransition` 以 AbortError 跳過，
 * 它的 `finished` 晚於後一個寫上方向才結束 —— 不比對的話會把後一個的方向拿掉（#1642 審核席抓到）。
 */
let latestRouteVt = 0;

/** 從根往下走到最深的那一層，把每一層的網址段數加總 */
export function urlDepth(snapshot: ActivatedRouteSnapshot | null | undefined): number {
  let depth = 0;
  for (let r = snapshot; r; r = r.firstChild) depth += r.url.length;
  return depth;
}

/**
 * 路徑一樣（只差 query 或 hash）：人沒離開這一頁，不是換頁。播換頁 VT 的話，同一頁的新舊畫面錯開 12px 疊在一起，
 * 整頁都是雙影（#3665：儀表板點逾期進帳單頁，再點底部「帳單」）。頁內要有過程的自己用 `injectViewTransition`
 */
export function samePage(
  from: ActivatedRouteSnapshot | null | undefined,
  to: ActivatedRouteSnapshot | null | undefined,
): boolean {
  if (!from || !to) return false;
  const path = (s: ActivatedRouteSnapshot | null) => {
    const segs: string[] = [];
    for (let r = s; r; r = r.firstChild) segs.push(...r.url.map((u) => u.path));
    return segs.join('/');
  };
  return path(from) === path(to);
}

/**
 * 路由 `data` 上的記號：這個殼層在窄螢幕（≤1024）自己有換頁轉場，換頁 VT 不再疊一層。
 * 目前只有公開頁殼層 —— 手機上點「登入／試聽申請／我要報名」是整條軌道從品牌面滑到白面；
 * VT 同時把整頁凍成快照再交叉淡化，兩段動畫打架（擁有者 12-04 錄幀：字疊影、白面閃一下舊頁）。
 * 桌機兩面並排不滑，照常走 VT（白面內容同層淡入）。
 */
export const NARROW_OWN_TRANSITION = 'narrowOwnTransition';
export const NARROW_QUERY = '(max-width: 1024px)';

function ownsNarrowTransition(snapshot: ActivatedRouteSnapshot | null | undefined): boolean {
  for (let r = snapshot; r; r = r.firstChild) if (r.data?.[NARROW_OWN_TRANSITION]) return true;
  return false;
}

export function routeDirection(fromDepth: number, toDepth: number): RouteDirection {
  if (toDepth > fromDepth) return 'forward';
  if (toDepth < fromDepth) return 'back';
  return 'lateral';
}

/**
 * `withViewTransitions({ onViewTransitionCreated })` 的 callback。
 *
 * - **減少動態**：直接 `skipTransition()` —— 畫面照樣換，只是不走過程（設計稿 Q3，照 A6 全關）。
 * - **路徑一樣、只改 query 或 hash**（`samePage`）：也 `skipTransition()`。課表「全部異動」的 `#changes` 面板自己有進退場（#1634）；
 *   換頁 VT 會在面板動到一半時把整頁凍成快照、再把內容區淡進來 —— 看起來是外框瞬間出現、
 *   內容慢慢變實（#2292，使用者 11-05 錄影）。
 * - **窄螢幕、前後都在自己有轉場的殼層裡**（`NARROW_OWN_TRANSITION`）：也 `skipTransition()`。
 * - **跟手預覽已滑完、選完身分的蓋板在播**（`extras.info` 帶 `TAB_PAGER_INFO`／`ROLE_LAUNCH_INFO`，或蓋板還在）：也 `skipTransition()`。
 * - 其餘情況：把方向寫到 `<html>`，transition 結束後拿掉。這次導航的 `extras.info` 帶了滑動方向
 *   （`SWIPE_DIR_INFO`）就用它，沒有照段數算。本函式在注入情境裡跑（router 的約定），所以能 `inject(Router)`。
 *
 * 用 data 屬性而不是 VT types（`:active-view-transition-type()`）：Safari 18.0–18.1
 * 有 VT 但沒有 types；屬性在所有支援 VT 的瀏覽器上都成立。
 */
export function onRouteViewTransition({ transition, from, to }: ViewTransitionInfo): void {
  const info = inject(Router).currentNavigation()?.extras.info as
    Record<string, unknown> | null | undefined;
  if (
    info?.[TAB_PAGER_INFO] === true ||
    info?.[ROLE_LAUNCH_INFO] === true ||
    launchCoverUp() ||
    samePage(from, to) ||
    matchMedia('(prefers-reduced-motion: reduce)').matches ||
    (ownsNarrowTransition(from) && ownsNarrowTransition(to) && matchMedia(NARROW_QUERY).matches)
  ) {
    transition.skipTransition();
    return;
  }
  const root = document.documentElement;
  const mine = ++latestRouteVt;
  const swipe = swipeDirOf(info);
  root.setAttribute(ROUTE_DIR_ATTR, swipe ?? routeDirection(urlDepth(from), urlDepth(to)));
  // 不管成敗都要拿掉，但只在自己還是最後一個的時候（見 latestRouteVt）
  // then(成功, 失敗) 兩條都收：finished 在 update 拋例外時會 reject，`.finally` 會把它原樣傳成 unhandled rejection
  const clear = () => {
    if (mine === latestRouteVt) root.removeAttribute(ROUTE_DIR_ATTR);
  };
  transition.finished.then(clear, clear);
}
