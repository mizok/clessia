import { Injectable, Injector, computed, inject, signal } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { catchError, filter, forkJoin, of, timeout } from 'rxjs';
import { AuthService } from './auth.service';
import { ChildrenService, type Child } from './children.service';
import { FamilyDueService, pickDefaultChild } from './family-due.service';
import { UserSettingsService } from './user-settings.service';

/** 開 app 選預設孩子時，等全家摘要最多這麼久；超時就用上次看的，晚到不再切（計畫席裁 2） */
export const DEFAULT_CHILD_WAIT_MS = 1500;

/**
 * 上次選的孩子（#2449）：重新整理／重開 app 不回到第一個。key 帶 user id，換帳號不沿用。
 * 便利而已，讀寫都包 try/catch（同 `CampusContextService`）。
 */
const storageKey = (userId: string) => `clessia.activeChild.${userId}`;

function readSaved(userId: string | undefined): string | null {
  if (!userId) return null;
  try {
    return localStorage.getItem(storageKey(userId));
  } catch {
    return null;
  }
}

/**
 * 家長端「目前在看哪個孩子」的狀態 —— 授權範圍(`studentScope`)在後端已經限定好，
 * 這裡只決定畫面上顯示哪一個。沒有 APP_INITIALIZER（同族教訓見
 * `OrgSettingsService`），呼叫端要自己叫一次 `load()`。
 *
 * **網址帶 `?child=<學生 id>` 就切到那個孩子**（#2497）：通知的連結（站內與推播）由 API 帶上，
 * 多孩子家長點「逾期帳單」才不會落在目前選的、沒有帳單的那個孩子。讀完就從網址拿掉，
 * 之後家長自己切孩子、重新整理都不會被網址拉回去。不是他的孩子（解除綁定）就不理。
 */
@Injectable({ providedIn: 'root' })
export class ChildScopeService {
  private readonly childrenService = inject(ChildrenService);
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);

  private readonly _children = signal<Child[]>([]);
  private readonly _activeChildId = signal<string | null>(null);
  private readonly _loading = signal(false);
  /**
   * 載入狀態。**`failed` 必須跟「這個帳號沒有孩子」分開** ——
   * 兩者都會讓 `children()` 是空陣列，而切換器對空陣列的反應是整個不渲染，
   * 家長端三頁的 effect 也因為 `activeChildId` 是 null 而不打 API。
   * 結果是一個**完全空白、沒有任何訊息**的家長端，跟「還沒綁孩子」一模一樣（#484 M4）。
   *
   * 形狀跟 `OrgSettingsService.status` 刻意一致 —— 同一種問題不要有兩種寫法。
   */
  private readonly _status = signal<'unloaded' | 'ready' | 'failed'>('unloaded');
  private loaded = false;
  /** 網址要求的孩子；清單還沒到就先記著，`load()` 完再套 */
  private requestedChildId: string | null = null;

  readonly children = this._children.asReadonly();
  readonly status = this._status.asReadonly();
  readonly activeChildId = this._activeChildId.asReadonly();
  readonly loading = this._loading.asReadonly();

  readonly activeChild = computed(
    () => this._children().find((c) => c.id === this._activeChildId()) ?? null,
  );

  /** 只有一個以上的孩子才有東西可切——跟角色徽章「單一角色不給互動」同一條規則 */
  readonly canSwitch = computed(() => this._children().length > 1);

  /**
   * 學生帳號 v1：登入的就是這個孩子本人（學生身分，範圍只有自己）。家長端文案的共用判斷點 ——
   * 色面不寫名字（他就是本人）、「孩子」換「我的」、錢與申請不出現。
   */
  readonly isSelf = computed(() => this.auth.activeRole() === 'student');

  /** 色面開頭的稱呼：家長看到孩子名字；學生本人不寫（空字串）。還沒讀到孩子也是空字串 */
  readonly bandName = computed(() => (this.isSelf() ? '' : (this.activeChild()?.name ?? '')));

  constructor() {
    // 第一次導頁時這支常常還沒建出來（頁面元件才 inject 它）：先看一次現在的網址，之後每次導頁再看
    this.takeChildParam();
    this.router.events
      .pipe(filter((e) => e instanceof NavigationEnd))
      .subscribe(() => this.takeChildParam());
  }

  load(): void {
    if (this.loaded || this._loading()) return;
    this.loaded = true;
    this._loading.set(true);
    // 個人設定的預設孩子一起讀（它自己讀不到回 {}，不擋孩子清單）
    forkJoin([this.childrenService.list(), this.injector.get(UserSettingsService).get()]).subscribe(
      {
        next: ([res, settings]) => {
          const kids = res.data;
          /** 個人設定的「預設孩子」：還在清單裡就優先於全家摘要與上次看的（計畫席 12-12） */
          const preferred = kids.find((c) => c.id === settings.defaultChildId)?.id ?? null;
          const saved = readSaved(this.auth.user()?.id);
          const settle = (pick: string | null) => {
            this._children.set(kids);
            // 空清單不記成已載入：剛設為家長、孩子還沒掛時讀到空的，
            // 下一次進頁要再讀 —— 不然要整頁重載才看得到孩子（12-05 擁有者實機）
            if (kids.length === 0) this.loaded = false;
            if (this._activeChildId() === null && kids.length > 0) {
              // 存著的孩子還在清單（沒被解除綁定）就選它，不然第一個
              this._activeChildId.set(pick ?? kids.find((c) => c.id === saved)?.id ?? kids[0].id);
            }
            this._status.set('ready');
            this._loading.set(false);
            this.applyRequestedChild();
          };
          // #2651 N-16：多孩子、網址沒指定孩子 → 先看全家摘要，有逾期／今天有課的優先（只在開 app 時）
          if (
            kids.length < 2 ||
            preferred !== null ||
            this.requestedChildId !== null ||
            this._activeChildId() !== null
          ) {
            settle(preferred);
            return;
          }
          this.injector
            .get(FamilyDueService)
            .summarize(kids)
            .pipe(
              timeout(DEFAULT_CHILD_WAIT_MS),
              catchError(() => of(null)),
            )
            .subscribe((rows) => settle(rows ? pickDefaultChild(kids, rows, saved) : null));
        },
        error: () => {
          this._status.set('failed');
          // 失敗不算「已載入過」——允許呼叫端之後重試，不然一次網路抖動就永久卡死
          this.loaded = false;
          this._loading.set(false);
        },
      },
    );
  }

  /**
   * 就地切換到家長身分時呼叫（殼層 `switchRole`）：下一次 `load()` 重讀孩子清單。
   * 切換身分不重載頁面，而這支是 root service —— 不重設的話，在管理端替自己掛的孩子
   * 要整頁重載才出現。清單先留著（不閃空），讀回來再換
   */
  reset(): void {
    this.loaded = false;
  }

  setActiveChild(id: string): void {
    this._activeChildId.set(id);
    const userId = this.auth.user()?.id;
    if (!userId) return;
    try {
      localStorage.setItem(storageKey(userId), id);
    } catch {
      // 存不了就只在這次瀏覽有效
    }
  }

  private takeChildParam(): void {
    const tree = this.router.parseUrl(this.router.url);
    const id = tree.queryParams['child'];
    if (typeof id !== 'string') return;
    delete tree.queryParams['child'];
    void this.router.navigateByUrl(tree, { replaceUrl: true });
    this.requestedChildId = id;
    this.applyRequestedChild();
  }

  private applyRequestedChild(): void {
    const id = this.requestedChildId;
    if (id === null || this._status() !== 'ready') return;
    this.requestedChildId = null;
    if (this._children().some((c) => c.id === id)) this.setActiveChild(id);
  }
}
