import {
  Component,
  HostListener,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter, map } from 'rxjs';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { AuthService, type UserRole } from '@core/auth.service';
import { InboxBadgeService } from '@core/inbox-badge.service';
import { NavigationService } from '@core/navigation.service';
import { CampusContextService } from '@core/campus-context.service';
import { ChildScopeService } from '@core/child-scope.service';
import { InheritSizeDirective } from '@shared/directives/inherit-size.directive';
import { ValueArriveDirective } from '@shared/directives/value-arrive.directive';
import { OverlayContainerService } from '@core/overlay-container.service';
import { OverlayContainerDirective } from '@shared/directives/overlay-container.directive';
import { ConfirmDialogComponent } from '@shared/components/confirm-dialog/confirm-dialog.component';
import { AccountSettingsDialogComponent } from '@shared/components/account-settings-dialog/account-settings-dialog.component';
import { GlobalSearchComponent } from '@shared/components/layout/global-search/global-search.component';
import { UpdatePillComponent } from '@shared/components/update-pill/update-pill.component';
import { BrandMarkComponent } from '@shared/components/brand-mark/brand-mark.component';
import {
  ParentIdentityDialogComponent,
  type ParentIdentityDialogResult,
} from './parent-identity-dialog/parent-identity-dialog.component';

/** A6 的手機／桌機切換（tailwind.css 的 `--breakpoint-wide`） */
const WIDE = '(min-width: 861px)';

/**
 * 三個角色共用的殼（A6 頂欄，#991 殼切片 S3）：頂欄＋main。側欄與手機底部分頁已拿掉 ——
 * 導覽全在頂欄（≤860 掉到第二列橫捲），其餘項目進「更多」。選單資料來自 `NavigationService`
 * 的 `topItems`／`moreGroups`，權限過濾在那裡。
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
    UpdatePillComponent,
  ],
  providers: [DialogService],
  templateUrl: './shell-layout.component.html',
  host: { class: 'block' },
})
export class ShellLayoutComponent {
  public readonly auth = inject(AuthService);
  protected readonly nav = inject(NavigationService);
  private readonly injector = inject(Injector);
  protected readonly campus = inject(CampusContextService);
  protected readonly badge = inject(InboxBadgeService);
  private readonly dialogService = inject(DialogService);
  private readonly messages = inject(MessageService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly childScope = inject(ChildScopeService);
  private readonly router = inject(Router);

  private readonly url = toSignal(
    this.router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map((e) => e.urlAfterRedirects),
    ),
    { initialValue: this.router.url },
  );
  /** 目前頁在哪一群（管理端四群）：群鈕畫底線 */
  protected readonly activeGroup = computed(() => {
    const path = this.url().split(/[?#]/)[0];
    return (
      this.nav
        .menuGroups()
        .find((g) => g.items.some((i) => path === i.route || path.startsWith(i.route + '/')))
        ?.label ?? null
    );
  });

  protected readonly roleLabels: Record<UserRole, string> = {
    admin: '管理員',
    teacher: '任課老師',
    parent: '家長',
    kiosk: '掃碼機台',
    student: '學生',
  };
  /** 跟 `/select-role` 的角色卡片用同一組圖示，兩個入口看起來是同一件事 */
  protected readonly roleIcons: Record<UserRole, string> = {
    admin: 'pi-shield',
    teacher: 'pi-book',
    parent: 'pi-users',
    kiosk: 'pi-qrcode',
    student: 'pi-user',
  };

  protected readonly displayName = computed(
    () => this.auth.profile()?.display_name || this.auth.user()?.email || '',
  );
  /** 頭像圓章的字（A6）：名字第一個字；空名顯示「?」。`Array.from` 不把代理對拆半 */
  protected readonly avatarInitial = computed(
    () => Array.from(this.displayName().trim())[0]?.toUpperCase() ?? '?',
  );
  /** 多身分才出「切換身分」那一組；目前的那個也列、打勾標「使用中」（使用者 11-02） */
  protected readonly hasOtherRoles = computed(() =>
    this.auth.roles().some((role) => role !== this.auth.activeRole()),
  );
  /**
   * 「＋ 開啟家長身分」那一列（計畫席 12-05）：有管理員或老師身分、還沒有家長身分的人。
   * 只有一個身分的人原本看不到「切換身分」那一組 —— 有這一列時那一組照樣出現
   */
  protected readonly canOpenParent = computed(() => {
    const roles = this.auth.roles();
    return roles.some((r) => r === 'admin' || r === 'teacher') && !roles.includes('parent');
  });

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
  protected readonly menuOpen = signal(false);
  /** 開著的群下拉（index），沒有開的是 null */
  protected readonly openGroup = signal<number | null>(null);
  protected readonly accountOpen = signal(false);
  protected readonly campusOpen = signal(false);
  /** 「全部分校」只給報表頁（#1607）；日常頁一次只看一間 */
  protected readonly campusChoices = computed(() => [
    ...(this.campus.allowAll() ? [{ id: null as string | null, name: '全部分校' }] : []),
    ...this.campus.campuses().map((c) => ({ id: c.id as string | null, name: c.name })),
  ]);

  protected onScroll(event: Event) {
    this.scrolled.set((event.target as HTMLElement).scrollTop > 0);
  }

  /**
   * popover 預設開在畫面正中，這裡讓它貼著觸發鈕（A6 同一招）。帳戶浮層在手機是 CSS 的底部抽屜，
   * 不給位置；「更多」兩種寬度都貼著鈕，往左貼齊不超出畫面；分校兩種寬度都貼著鈕、往右貼齊。
   */
  protected onPopoverToggle(
    event: Event,
    which: 'more' | 'account' | 'campus' | 'menu' | 'group',
    group?: number,
  ) {
    const pop = event.target as HTMLElement;
    const open = (event as ToggleEvent).newState === 'open';
    if (which === 'group') {
      if (open) this.openGroup.set(group!);
      else if (this.openGroup() === group) this.openGroup.set(null);
    } else {
      ({
        more: this.moreOpen,
        account: this.accountOpen,
        campus: this.campusOpen,
        menu: this.menuOpen,
      })[which].set(open);
    }
    if (!open) return;
    // 主選單抽屜只在手機出現，位置是 CSS 的底部抽屜
    if (which === 'menu') return;
    this.anchor(pop, which);
  }

  /**
   * 常用頁釘選（易用性第 7 線⑤）。在群下拉裡釘：常用連結插在群鈕前面、群鈕往右移，
   * 開著的下拉要在下一次渲染後重新貼著它的鈕，不然會留在原地、指著別的群。
   */
  protected togglePin(route: string, popId?: string) {
    this.nav.togglePin(route);
    if (!popId) return;
    afterNextRender(
      () => {
        const pop = document.getElementById(popId);
        if (pop?.matches(':popover-open')) this.anchor(pop, 'group');
      },
      { injector: this.injector },
    );
  }

  private anchor(pop: HTMLElement, which: 'more' | 'account' | 'campus' | 'group') {
    pop.removeAttribute('style');
    if (which === 'account' && !window.matchMedia(WIDE).matches) return;
    const opener = document.querySelector(`[popovertarget="${pop.id}"]`);
    if (!opener) return;
    const r = opener.getBoundingClientRect();
    const header = (opener.closest('header') ?? opener).getBoundingClientRect();
    const anchorLeft = which === 'more' || which === 'group';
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
    document.getElementById(id)?.hidePopover?.();
  }

  /** 位置是開的那一刻算的，視窗一變就失準 —— 直接關掉 */
  @HostListener('window:resize')
  onResize() {
    this.hide('shell-more');
    this.hide('shell-account');
    this.hide('shell-campus');
    this.hide('shell-menu');
    this.nav.menuGroups().forEach((_, i) => this.hide(`shell-group-${i}`));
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

  protected openParentIdentity() {
    this.hide('shell-account');
    const ref = this.dialogService.open(ParentIdentityDialogComponent, {
      width: 'var(--dlg-w-sm)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainerService.getContainer() ?? 'body',
    });
    // 人員資料沒手機：對話框的「去帳號設定」接著開帳號設定
    ref?.onClose.subscribe((result: ParentIdentityDialogResult) => {
      if (result === 'settings') this.openAccountSettings();
    });
  }

  protected openAccountSettings() {
    this.hide('shell-account');
    this.dialogService.open(AccountSettingsDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainerService.getContainer() ?? 'body',
    });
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
