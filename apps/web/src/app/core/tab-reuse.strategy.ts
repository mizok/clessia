import { Injectable, Injector, inject, type ComponentRef } from '@angular/core';
import {
  BaseRouteReuseStrategy,
  destroyDetachedRouteHandle,
  type ActivatedRouteSnapshot,
  type DetachedRouteHandle,
} from '@angular/router';

import { AuthService } from './auth.service';
import { NavigationService } from './navigation.service';

/**
 * 底部列分頁常駐（#3192）的頁面鉤子。頁面**實作 `onTabResume` 才會被保留**——沒實作的照舊每次重建，
 * 免得某頁被留著卻沒人負責回來時重抓。由殼的 `<router-outlet (attach)／(detach)>` 呼叫，一次導航恰一次。
 */
export interface TabLifecycle {
  /** 回到這一頁（快取被接回）：靜默重抓——舊內容留在畫面上，資料回來才換，不出骨架 */
  onTabResume(): void;
  /** 離開（被收進快取）：停掉看不到時不該跑的東西（輪詢等） */
  onTabPause?(): void;
}

/** 路由 `ActivatedRouteSnapshot` → 完整路徑（`/admin/students`），對得上 `NavItem.route` */
export function fullPath(route: ActivatedRouteSnapshot): string {
  return '/' + route.pathFromRoot.flatMap((r) => r.url.map((u) => u.path)).join('/');
}

function hasQuery(route: ActivatedRouteSnapshot): boolean {
  return Object.keys(route.queryParams ?? {}).length > 0;
}

/** 頁面類別有沒有實作 `onTabResume`（opt-in） */
function optsIn(route: ActivatedRouteSnapshot): boolean {
  const proto = (route.component as { prototype?: Partial<TabLifecycle> } | null)?.prototype;
  return typeof proto?.onTabResume === 'function';
}

/** 底部列只在這個寬度以下出現（tailwind.css 的 `--breakpoint-wide`）；桌機不保留，行為跟以前一樣 */
const WIDE = '(min-width: 861px)';

/** router 的 DetachedRouteHandle 內部形狀（`destroyDetachedRouteHandle` 也這樣讀） */
interface HandleInternal {
  componentRef?: ComponentRef<unknown>;
}

/**
 * 只保留**目前角色底部列那幾頁**（`NavigationService.bottomItems()`）：離開時 detach 收進快取、回來 attach 同一個 instance；
 * 深層頁與其他頁照舊銷毀。只在手機寬度（有底部列）保留。
 *
 * **怎麼讓一頁加入**：頁面類別實作 `TabLifecycle`——
 * - `onTabResume()` 必備：用那頁既有的安靜重抓（liveRefresh 的 run、`quiet` 參數），**不要**呼叫 `live.refresh()`（會轉圈）
 * - `onTabPause()`：停掉看不到時不該跑的——liveRefresh 的 `paused` 閉包讀 `tabActive`、`document` 的監聽也擋；
 *   有呼叫 `CampusContextService.use()` 的頁要留著回傳值，pause／resume 放與拿回分校計數
 * 沒實作 `onTabResume` 的頁不保留（每次重建，跟以前一樣），跟手預覽顯示骨架卡。
 *
 * - key＝角色＋完整路徑，不含 query
 * - **進來的網址帶 query**（儀表板的 `?due=overdue`、課表 `?day=`／focus 深連結）：銷毀快取、重建——
 *   這幾頁都在建構時讀 `snapshot.queryParams`，接回舊 instance 會吃不到深連結
 * - 登出、換角色（使用者＋角色變了）：下一次 router 問到時全部銷毀。不用 effect 盯——
 *   Router 建構時就要這個 strategy，而 AuthService 又注入 Router，提早 inject 會循環，所以都在呼叫當下才取
 */
@Injectable({ providedIn: 'root' })
export class TabReuseStrategy extends BaseRouteReuseStrategy {
  private readonly injector = inject(Injector);
  private readonly cache = new Map<string, DetachedRouteHandle>();
  /** 每個快取 instance 離開時 main 捲到哪（殼在 detach 時記、attach 時還原；預覽層也讀） */
  private readonly scrolls = new WeakMap<object, number>();
  private scope: string | null = null;

  override shouldDetach(route: ActivatedRouteSnapshot): boolean {
    this.syncScope();
    if (!optsIn(route) || globalThis.matchMedia?.(WIDE).matches) return false;
    const path = fullPath(route);
    return this.injector
      .get(NavigationService)
      .bottomItems()
      .some((i) => i.route === path);
  }

  override store(route: ActivatedRouteSnapshot, handle: DetachedRouteHandle | null): void {
    const key = this.key(route);
    if (handle) this.cache.set(key, handle);
    else this.cache.delete(key); // router attach 後會 store(null)：交還給 outlet，不銷毀
  }

  override shouldAttach(route: ActivatedRouteSnapshot): boolean {
    this.syncScope();
    const key = this.key(route);
    const handle = this.cache.get(key);
    if (!handle) return false;
    if (hasQuery(route)) {
      this.cache.delete(key);
      destroyDetachedRouteHandle(handle);
      return false;
    }
    return true;
  }

  override retrieve(route: ActivatedRouteSnapshot): DetachedRouteHandle | null {
    return this.cache.get(this.key(route)) ?? null;
  }

  /** router 清 lazy 路由的 injector 時，不清掉還在快取裡的頁面用的那些 */
  retrieveStoredRouteHandles(): DetachedRouteHandle[] {
    return [...this.cache.values()];
  }

  /** 預覽層用：某條路徑的快取 instance 的 host element 與它記下的捲動位置；沒快取＝null */
  peek(path: string): { host: HTMLElement; scrollTop: number } | null {
    this.syncScope();
    const ref = (this.cache.get(this.keyOf(path)) as HandleInternal | undefined)?.componentRef;
    if (!ref) return null;
    return {
      host: ref.location.nativeElement as HTMLElement,
      scrollTop: this.scrolls.get(ref.instance as object) ?? 0,
    };
  }

  rememberScroll(instance: object, top: number): void {
    this.scrolls.set(instance, top);
  }

  scrollOf(instance: object): number {
    return this.scrolls.get(instance) ?? 0;
  }

  /** 全部銷毀（登出、換角色） */
  clear(): void {
    for (const handle of this.cache.values()) destroyDetachedRouteHandle(handle);
    this.cache.clear();
  }

  private syncScope(): void {
    const auth = this.injector.get(AuthService);
    const scope = `${auth.user()?.id ?? ''}|${auth.activeRole() ?? ''}`;
    if (scope !== this.scope) {
      this.clear();
      this.scope = scope;
    }
  }

  private key(route: ActivatedRouteSnapshot): string {
    return this.keyOf(fullPath(route));
  }

  private keyOf(path: string): string {
    return `${this.injector.get(AuthService).activeRole() ?? ''}|${path}`;
  }
}
