import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter, map } from 'rxjs';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { AuthService, type UserRole } from '@core/auth.service';
import { InboxBadgeService } from '@core/inbox-badge.service';
import { ListReturnService } from '@core/list-return.service';
import { NavigationService } from '@core/navigation.service';
import { SetupProgressService } from '@core/setup-progress.service';
import { CampusContextService } from '@core/campus-context.service';
import { ChildScopeService } from '@core/child-scope.service';
import { handheldSignal } from '@shared/utils/handheld.util';
import { AuthProvidersService, PROVIDER_NAMES } from '@core/auth-providers.service';
import { InheritSizeDirective } from '@shared/directives/inherit-size.directive';
import { ValueArriveDirective } from '@shared/directives/value-arrive.directive';
import { OverlayContainerService } from '@core/overlay-container.service';
import { OverlayContainerDirective } from '@shared/directives/overlay-container.directive';
import { ConfirmDialogComponent } from '@shared/components/confirm-dialog/confirm-dialog.component';
import { GlobalSearchComponent } from '@shared/components/layout/global-search/global-search.component';
import { UpdateDialogComponent } from '@shared/components/update-dialog/update-dialog.component';
import { UpdatePillComponent } from '@shared/components/update-pill/update-pill.component';
import { BrandMarkComponent } from '@shared/components/brand-mark/brand-mark.component';
import { ScrollHintComponent } from '@shared/components/scroll-hint/scroll-hint.component';
import { TabSwipeDirective } from '@shared/directives/tab-swipe.directive';
import type { TabLifecycle } from '@core/tab-reuse.strategy';
import { motionMs } from '@shared/utils/motion.util';
import { changingPage, onPathChange } from '@shared/utils/on-path-change.util';
import { cancelLeave, leaveOverlay } from '@shared/utils/overlay-enter.util';
import {
  ParentIdentityDialogComponent,
  type ParentIdentityDialogResult,
} from './parent-identity-dialog/parent-identity-dialog.component';

/** A6 的手機／桌機切換（tailwind.css 的 `--breakpoint-wide`） */
const WIDE = '(min-width: 861px)';

/** 換完頁停多久才判斷要不要出現往下捲的箭頭：骨架畫面先閃一下很吵 */
const HINT_SETTLE_MS = 300;

/**
 * 三個角色共用的殼（A6 頂欄，#991 殼切片 S3）：頂欄＋main。桌機導覽在頂欄，其餘項目進「更多」；
 * 手機（<wide）是底部分頁列＋☰ 左側抽屜（擁有者 12-12 定案 D），頂欄只剩字標與工具。
 * 選單資料來自 `NavigationService` 的 `topItems`／`moreGroups`（桌機）、`bottomItems`／`drawerGroups`
 * （手機），權限過濾在那裡。
 *
 * **main 自己捲、頂欄不動**（不是 A6 稿的文件捲動＋sticky，#991 裁定 Q1）：
 * `--shell-layout-body-*`（對話框尺寸）、overlay container、`shell-content` 容器查詢、
 * view-transition 都依賴 main 是捲動容器。
 *
 * 「更多」與帳戶浮層用原生 popover：點外面、Esc、焦點回到觸發鈕都是瀏覽器給的。
 */
@Component({
  selector: 'app-shell-layout',
  imports: [
    BrandMarkComponent,
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    InheritSizeDirective,
    OverlayContainerDirective,
    GlobalSearchComponent,
    ValueArriveDirective,
    UpdateDialogComponent,
    UpdatePillComponent,
    ScrollHintComponent,
    TabSwipeDirective,
  ],
  providers: [DialogService],
  templateUrl: './shell-layout.component.html',
  host: { class: 'block' },
})
export class ShellLayoutComponent {
  public readonly auth = inject(AuthService);
  protected readonly nav = inject(NavigationService);
  protected readonly campus = inject(CampusContextService);
  protected readonly badge = inject(InboxBadgeService);
  /** 裝置時區不是台灣（R34）；換時區重開頁面就會更新 */
  protected readonly outsideTaiwan =
    new Intl.DateTimeFormat().resolvedOptions().timeZone !== 'Asia/Taipei';
  private readonly dialogService = inject(DialogService);
  private readonly messages = inject(MessageService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly childScope = inject(ChildScopeService);
  private readonly router = inject(Router);
  private readonly setup = inject(SetupProgressService);
  private readonly listReturn = inject(ListReturnService);
  private readonly tabSwipe = viewChild(TabSwipeDirective);
  private readonly content = viewChild.required<ElementRef<HTMLElement>>('content');

  private readonly changingPage = changingPage(HINT_SETTLE_MS);
  /** 往下捲的箭頭先不出現：換頁還沒停穩，或返回名單、還在等資料捲回原位（#3552） */
  protected readonly hintPaused = computed(
    () => this.changingPage() || this.listReturn.pending() !== null,
  );

  private readonly url = toSignal(
    this.router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map((e) => e.urlAfterRedirects),
    ),
    { initialValue: this.router.url },
  );
  /** 每次導航記一筆「最近去過」（只記「更多」裡的頁，NavigationService 判斷）；untracked：寫入不回頭觸發自己 */
  constructor() {
    // capture：要搶在 RouterLink 自己的 click 之前，掛在祖先上攔
    const host: HTMLElement = inject(ElementRef).nativeElement;
    const onClick = (e: MouseEvent) => this.onDrawerLinkClick(e);
    host.addEventListener('click', onClick, true);
    inject(DestroyRef).onDestroy(() => host.removeEventListener('click', onClick, true));
    effect(() => {
      const url = this.url();
      untracked(() => {
        this.nav.recordVisit(url);
        // manual popover 不會「點外面就關」：點底部列換頁時這裡收起抽屜（#3038）
        this.closeDrawer();
      });
    });
    this.listReturn.clear();
    onPathChange((from, to) => this.onPageChange(from, to));
    // 「更多」要不要列「開始使用」看建置進度：切到管理員、還不知道進度時讀一次（讀失敗就不列，不重試）
    effect(() => {
      if (this.auth.activeRole() !== 'admin' || untracked(this.setup.complete) !== null) return;
      this.setup.get().subscribe({ error: () => undefined });
    });
  }

  /** 「更多」的內容（管理員是六群，上面多一段「最近去過」） */
  protected readonly moreSections = this.nav.moreGroups;
  /** 目前頁在「更多」裡（含詳情子路徑）：「更多」鈕畫底線 */
  protected readonly moreActive = computed(() => {
    const path = this.url().split(/[?#]/)[0];
    return this.moreSections().some((g) =>
      g.items.some((i) => path === i.route || path.startsWith(i.route + '/')),
    );
  });

  protected readonly roleLabels: Record<UserRole, string> = {
    admin: '管理員',
    teacher: '任課老師',
    parent: '家長',
    kiosk: '掃碼機台',
    student: '學生',
  };
  protected readonly displayName = computed(
    () => this.auth.profile()?.display_name || this.auth.user()?.email || '',
  );
  /** 頭像圓章的字（A6）：名字第一個字；空名顯示「?」。`Array.from` 不把代理對拆半 */
  protected readonly avatarInitial = computed(
    () => Array.from(this.displayName().trim())[0]?.toUpperCase() ?? '?',
  );
  protected readonly currentRoleLabel = computed(() => {
    const role = this.auth.activeRole();
    return role ? this.roleLabels[role] : '';
  });
  /**
   * 身分膠囊（擁有者 12-12 提案）：全部身分各一顆，有管理員或老師、還沒有家長身分的人多一顆虛線
   * 「＋ 家長」（開啟家長身分，計畫席 12-05）。只有一顆時整排不出 —— 沒得切
   */
  protected readonly roleChips = computed(() => {
    const roles = this.auth.roles();
    const canOpenParent =
      roles.some((r) => r === 'admin' || r === 'teacher') && !roles.includes('parent');
    // 固定順序（跟 roleLabels 同序：管理員、老師、家長…），不跟著伺服器回的順序跳
    const order = Object.keys(this.roleLabels) as UserRole[];
    return [
      ...[...roles]
        .sort((a, b) => order.indexOf(a) - order.indexOf(b))
        .map((role) => ({ role, add: false })),
      ...(canOpenParent ? [{ role: 'parent' as UserRole, add: true }] : []),
    ];
  });
  /** 第二行「· 〔在哪〕」：管理員／老師寫分校（讀得到才寫），家長寫孩子數，學生不寫 */
  protected readonly whereText = computed(() => {
    const role = this.auth.activeRole();
    if (role === 'parent') {
      const n = this.childScope.children().length;
      return n > 0 ? `${n} 個孩子` : null;
    }
    if (role === 'student') return null;
    return this.campus.name();
  });
  /** 「個人設定」右側小字：寫那頁有什麼（通知只有家長／學生那頁有） */
  /** 「個人設定」右側寫那頁有什麼；慣用手只在觸控裝置有（#3033） */
  private readonly handheld = handheldSignal();
  protected readonly settingsHint = computed(() => {
    const role = this.auth.activeRole();
    const family = role === 'parent' || role === 'student';
    if (!this.handheld()) return family ? '通知' : '帳號';
    return family ? '慣用手、通知' : '帳號、慣用手';
  });
  private readonly providers = inject(AuthProvidersService).providers;
  /** 綁了哪些；選單第一次打開才讀（不是每頁都要），null＝還沒讀到 */
  private readonly linked = signal<readonly string[] | null>(null);
  /**
   * 「登入方式」右側：這個部署第一家 provider（通常是 LINE）綁了沒 ——「LINE 已綁定」／「還沒綁 LINE」，
   * 沒綁的人從這裡去綁。還沒讀到、讀不到、部署沒有任何 provider 就不寫
   */
  protected readonly loginHint = computed(() => {
    const linked = this.linked();
    const first = this.providers()[0];
    if (!linked || !first) return null;
    const name = PROVIDER_NAMES[first];
    return linked.includes(first) ? `${name} 已綁定` : `還沒綁 ${name}`;
  });
  /** 底部左邊的機構名（`/api/me` 帶的，三個身分都有） */
  protected readonly orgName = computed(() => this.auth.orgName() ?? '');

  /** 鈴鐺角標：超過 99 寫 99+ */
  protected readonly badgeText = computed(() => {
    const n = this.badge.unread();
    return n > 99 ? '99+' : String(n);
  });
  /** 螢幕閱讀器念的：角標本身 aria-hidden，數字寫在這裡 */
  protected readonly bellLabel = computed(() => {
    const n = this.badge.unread();
    if (n > 0) return `通知，${n} 則未讀`;
    return '通知，沒有未讀';
  });

  protected readonly scrolled = signal(false);
  protected readonly moreOpen = signal(false);
  protected readonly drawerOpen = signal(false);
  protected readonly accountOpen = signal(false);
  protected readonly campusOpen = signal(false);
  /** 「全部分校」只給報表頁（#1607）；日常頁一次只看一間 */
  protected readonly campusChoices = computed(() => [
    ...(this.campus.allowAll() ? [{ id: null as string | null, name: '全部分校' }] : []),
    ...this.campus.campuses().map((c) => ({ id: c.id as string | null, name: c.name })),
  ]);

  /**
   * 底部列分頁常駐（#3192，`TabReuseStrategy`）：頁面被收進快取／接回時，outlet 發 `(detach)`／`(attach)`，一次導航恰一次。
   * 捲動不在這裡管（`onPageChange`）；接回時呼叫頁面的 `onTabResume()` 靜默重抓。
   * 跟手預覽滑完才導航，新頁接進 outlet 的這一拍收掉預覽層（`(activate)` 是沒快取、新建的那種）。
   */
  protected onTabDetach(page: unknown): void {
    (page as Partial<TabLifecycle>).onTabPause?.();
  }

  protected onTabAttach(page: unknown): void {
    this.tabSwipe()?.settle();
    (page as Partial<TabLifecycle>).onTabResume?.();
  }

  protected onTabActivate(): void {
    this.tabSwipe()?.settle();
  }

  /**
   * 換頁從最上面開始（#3551，取代 #3192 的「回到分頁：捲動位置保留」）；按返回回到學生、家長、課程名單
   * 才接回離開時的位置（`ListReturnService`）。陰影與記下的位置一起換，不等 scroll 事件（晚一拍陰影才變）
   */
  private onPageChange(from: string, to: string): void {
    const main = this.content().nativeElement;
    this.listReturn.apply(main, this.listReturn.topFor(from, to, this.lastScrollTop));
    this.lastScrollTop = main.scrollTop;
    this.scrolled.set(main.scrollTop > 0);
  }

  /** main 最後捲到哪（每次 scroll 記）：換頁當下舊頁已經拿掉、main 被夾回 0，讀不到離開前的位置 */
  private lastScrollTop = 0;

  protected onScroll(event: Event) {
    const top = (event.target as HTMLElement).scrollTop;
    this.scrolled.set(top > 0);
    this.lastScrollTop = top;
  }

  /**
   * popover 預設開在畫面正中，這裡讓它貼著觸發鈕（A6 同一招）。帳戶浮層在手機是 CSS 的底部抽屜，
   * 不給位置；「更多」兩種寬度都貼著鈕，往左貼齊不超出畫面；分校兩種寬度都貼著鈕、往右貼齊。
   */
  protected onPopoverToggle(event: Event, which: 'more' | 'account' | 'campus' | 'drawer') {
    const pop = event.target as HTMLElement;
    const open = (event as ToggleEvent).newState === 'open';
    ({
      more: this.moreOpen,
      account: this.accountOpen,
      campus: this.campusOpen,
      drawer: this.drawerOpen,
    })[which].set(open);
    if (open && which === 'account') this.loadAccountExtras();
    // 側邊抽屜的位置是 CSS 給的（貼左、停在底部列上緣），不跟著鈕
    if (!open || which === 'drawer') return;
    this.anchor(pop, which);
  }

  /** 帳戶選單第一次打開才讀綁定狀態（讀不到就不寫，不擋選單） */
  private loadAccountExtras() {
    if (this.canCloseParent()) {
      void this.auth.parentHasChildren().then((has) => this.parentHasChildren.set(has));
    }
    if (this.linked() !== null) return;
    this.auth
      .linkedProviders()
      .then((list) => this.linked.set(list))
      .catch(() => undefined);
  }

  private anchor(pop: HTMLElement, which: 'more' | 'account' | 'campus') {
    pop.removeAttribute('style');
    if (which === 'account' && !window.matchMedia(WIDE).matches) return;
    const opener = document.querySelector(`[popovertarget="${pop.id}"]`);
    if (!opener) return;
    const r = opener.getBoundingClientRect();
    const header = (opener.closest('header') ?? opener).getBoundingClientRect();
    const anchorLeft = which === 'more';
    const left = !anchorLeft
      ? Math.max(16, r.right - pop.offsetWidth)
      : Math.max(16, Math.min(r.left, window.innerWidth - pop.offsetWidth - 16));
    // 「更多」貼著按鈕下緣往下 8px（A6 a6.js）。帳戶／分校仍從頁首下緣算：按鈕在頁首裡置中，
    // 從它算會黏著頁首邊緣。「更多」鈕桌機縮成 27px 高（#1314 殼層）後不再有這個問題，照稿
    const top = (anchorLeft ? r.bottom : header.bottom) + 8;
    Object.assign(pop.style, { position: 'fixed', left: `${left}px`, top: `${top}px` });
    const scroller =
      which === 'more' && pop.querySelector<HTMLElement>('[data-part="more-scroll"]');
    if (scroller) {
      // #1701：項目多的角色在矮手機上會被切掉。選單底到可視區底部留 16px，超出就裡面那層自己捲。
      // 用 innerHeight 算成 px（不用 vh，c6）；扣掉 popover 的內距與框線。開著時改視窗大小會直接關掉（見下）
      const chrome = pop.offsetHeight - scroller.offsetHeight;
      scroller.style.maxHeight = `${Math.max(120, window.innerHeight - top - 16 - chrome)}px`;
      this.markMoreBelow(scroller);
    }
  }

  /** 下面還有東西沒捲到：底部淡出（看得出「還有」，不會以為到底了）。到底就拿掉 */
  protected markMoreBelow(target: EventTarget | null) {
    const el = target as HTMLElement | null;
    if (!el) return;
    el.toggleAttribute('data-more-below', el.scrollTop + el.clientHeight < el.scrollHeight - 1);
  }

  /** 原生 popover 裡點連結不會自己關 */
  protected hide(id: string) {
    leaveOverlay(document.getElementById(id));
  }

  /**
   * ☰ 抽屜一律從這裡關（#3173）：先滑出、滑完才 hidePopover（WebKit 沒有 overlay，直接 hide 就是瞬間不見）。
   * 遮罩看 drawerOpen，所以起點就設 false，遮罩跟抽屜同時淡出。沒開著就不動（換頁時每次都會呼叫）
   */
  protected closeDrawer() {
    if (!this.drawerOpen()) return;
    const drawer = document.getElementById('shell-drawer');
    this.drawerOpen.set(false);
    if (drawer) leaveOverlay(drawer);
  }

  /**
   * 抽屜選項目（#3220）：先滑出、真的關了才導航。同時做的話，換頁載 chunk 佔住主執行緒，抽屜會卡一下才動；
   * 換頁的淡入平移（#3484）也會把還開著的抽屜凍成快照。帶修飾鍵的點擊（開新分頁）照瀏覽器原本的行為
   */
  private onDrawerLinkClick(e: MouseEvent): void {
    const link = (e.target as Element).closest<HTMLAnchorElement>(
      '#shell-drawer a:is([data-part="drawer-item"], [data-part="drawer-recent"])',
    );
    if (!link || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    const drawer = link.closest<HTMLElement>('#shell-drawer')!;
    const url = link.getAttribute('href')!;
    this.closeDrawer();
    let gone = false;
    const go = () => {
      if (gone) return;
      gone = true;
      clearTimeout(timer);
      drawer.removeEventListener('toggle', onToggle);
      drawer.hidePopover?.(); // 上限先到（過渡被打斷、又按了 ☰）時還開著
      void this.router.navigateByUrl(url);
    };
    const onToggle = (t: Event) => {
      if ((t as ToggleEvent).newState === 'closed') go();
    };
    // 上限要比退場長：短了就是抽屜滑到一半被關掉
    const timer = setTimeout(go, motionMs('--motion-drawer-exit') + 100);
    drawer.addEventListener('toggle', onToggle);
    // 沒有退場過渡（減少動態效果）時 closeDrawer 當下就關了，不等
    if (!drawer.classList.contains('overlay-motion--leaving')) go();
  }

  /**
   * ☰：開是原生的（`popovertargetaction="show"`：☰ 是 invoker，Tab 順序接在它後面、關了焦點回它）；
   * 開著時原生 show 什麼都不做，這裡關；正在滑出時再按＝倒回來（不重新進場）
   */
  protected toggleDrawer() {
    const drawer = document.getElementById('shell-drawer');
    if (!drawer) return;
    if (cancelLeave(drawer)) this.drawerOpen.set(true);
    else this.closeDrawer();
  }

  private lastWidth = globalThis.innerWidth ?? 0;
  /**
   * 位置是開的那一刻算的，視窗一變就失準 —— 直接關掉。
   * ☰ 抽屜：寬度變了才關（跨到桌機斷點、旋轉，#3038）；只有高度變（手機鍵盤收放）不關
   */
  @HostListener('window:resize')
  onResize() {
    this.hide('shell-more');
    this.hide('shell-account');
    this.hide('shell-campus');
    const width = globalThis.innerWidth;
    if (width !== this.lastWidth) this.closeDrawer();
    this.lastWidth = width;
  }

  /** ☰ 抽屜是 manual popover（點遮罩不能穿透，#3038），Esc 要自己關 */
  @HostListener('document:keydown.escape')
  onEscape() {
    this.closeDrawer();
  }

  /** 頂欄分校（#1138 H2）：寫進 CampusContextService，接上的頁面自己跟著重查 */
  protected selectCampus(id: string | null) {
    this.hide('shell-campus');
    this.campus.select(id);
  }

  /** 就地切換身分：零導航、零動態載入（`/select-role` 是登入後的初選，另一個場景） */
  protected switchRole(role: UserRole) {
    if (role === this.auth.activeRole()) return;
    this.hide('shell-account');
    // 孩子清單在管理端可能剛改過（替自己掛孩子、剛開啟家長身分）：進家長端重讀
    if (role === 'parent') this.childScope.reset();
    // 只有真的切過去才提示（被擋下的導航不說「已切換」）；toast 出口是 role=status 的 live region
    void this.auth.navigateToRoleShell(role).then((ok) => {
      if (ok)
        this.messages.add({ severity: 'success', summary: `已切換到 ${this.roleLabels[role]}` });
    });
  }

  /** 教職員兼家長才有「關閉家長身分」（#3278）；只有家長身分的人關了就沒有身分可登入 */
  protected readonly canCloseParent = computed(() => {
    const roles = this.auth.roles();
    return roles.includes('parent') && roles.some((r) => r === 'admin' || r === 'teacher');
  });
  /** 掛著孩子就不能自己關；每次打開選單重讀（櫃台可能剛掛上或拿掉），null＝還沒讀到 */
  protected readonly parentHasChildren = signal<boolean | null>(null);
  protected readonly closingParent = signal(false);

  protected async closeParentIdentity(): Promise<void> {
    if (this.closingParent() || this.parentHasChildren()) return;
    this.closingParent.set(true);
    const wasParent = this.auth.activeRole() === 'parent';
    try {
      await this.auth.closeParentIdentity();
      this.hide('shell-account');
      this.messages.add({
        severity: 'success',
        summary: '家長身分已關閉',
        detail: '之後可以從同一個選單再開',
      });
      // 正在家長端：那個身分已經沒有了，換到剩下的第一個
      const next = this.roleChips().find((chip) => !chip.add)?.role;
      if (wasParent && next) void this.auth.navigateToRoleShell(next);
    } catch (err) {
      const server =
        err instanceof HttpErrorResponse ? (err.error?.error as string | undefined) : undefined;
      this.messages.add({
        severity: 'error',
        summary: '家長身分沒有關閉',
        detail: server ?? '可能是連線問題，請再試一次',
      });
    } finally {
      this.closingParent.set(false);
    }
  }

  protected openParentIdentity() {
    this.hide('shell-account');
    const ref = this.dialogService.open(ParentIdentityDialogComponent, {
      width: 'var(--dlg-w-sm)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainerService.getContainer() ?? 'body',
    });
    // 人員資料沒手機：對話框的「去個人設定」接著到個人設定頁的帳號段補
    ref?.onClose.subscribe((result: ParentIdentityDialogResult) => {
      if (result === 'settings') this.openSettings('account');
    });
  }

  /** 個人設定頁（三個身分各一條路徑、同一個元件）；`fragment` 捲到那一段 */
  protected openSettings(fragment?: string) {
    this.hide('shell-account');
    const role = this.auth.activeRole();
    // 學生走家長端那棵路由樹（同 /parent/**）
    const base = role === 'admin' ? 'admin' : role === 'teacher' ? 'teacher' : 'parent';
    void this.router.navigate([`/${base}/me`], fragment ? { fragment } : {});
  }

  protected signOut() {
    this.hide('shell-account');
    // signOut 的失敗（推播訂閱刪不掉已在裡面吞了）不該安靜消失
    this.auth.signOut().catch((e: unknown) => console.error('登出失敗', e));
  }

  protected confirmSignOutEverywhere() {
    this.hide('shell-account');
    const ref = this.dialogService.open(ConfirmDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainerService.getContainer() ?? 'body',
      data: {
        message: '其他手機、電腦上的登入會在 5 分鐘內失效，要繼續嗎？',
        acceptLabel: '登出所有裝置',
        rejectLabel: '取消',
        acceptSeverity: 'danger',
      },
    });
    ref?.onClose.subscribe((ok) => {
      if (!ok) return;
      this.auth
        .signOutEverywhere()
        .then((revoked) => {
          this.messages.add(
            revoked
              ? { severity: 'success', summary: '已登出所有裝置，其他裝置最晚 5 分鐘內失效' }
              : {
                  severity: 'warn',
                  summary: '只登出了這一台，其他裝置沒登出成功，請再試一次',
                },
          );
        })
        .catch((e: unknown) => console.error('登出所有裝置失敗', e));
    });
  }
}
