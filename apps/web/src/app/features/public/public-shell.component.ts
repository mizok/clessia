import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { DOCUMENT, Location } from '@angular/common';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter, map, startWith } from 'rxjs';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { FlowFieldComponent } from '@shared/components/flow-field/flow-field.component';
import { UpdatePillComponent } from '@shared/components/update-pill/update-pill.component';
import { BrandMarkComponent } from '@shared/components/brand-mark/brand-mark.component';
import { enterOverlay } from '@shared/utils/overlay-enter.util';
import { onPathChange } from '@shared/utils/on-path-change.util';
import { PublicFormsService } from './pages/application-form/public-forms.service';
import { AuthProvidersService } from '@core/auth-providers.service';
import { LoginButtonsComponent } from './pages/login/login-buttons.component';
import { SystemClockService } from '@core/system-clock.service';

/** 手機的右面（表單面）用網址片段表示：重新整理、瀏覽器返回鍵都跟著同一個狀態走 */
const FORM_FRAGMENT = 'form';

/**
 * 公開頁外框（A6 #990 批 6，#1636）。
 *
 * 桌機：左 40% 橘色品牌面＋右邊白色表單面。
 * 手機（≤1024）：**橫向兩面**，一次只看一面。第一屏是整片品牌面；點入口整條軌道往左平移
 * 露出表單面，表單面頂端「← 返回＋頁名」移回來。兩面寬度都是 `--window-width`（c6 不用 vw）。
 * 登入頁：手機首屏只有色面＋底部連結，點「登入」才開置中面板（#2685；面板在這支元件裡）。
 * 選擇身分一進頁就在表單面，而且沒有返回列 —— 彈窗關不掉，看得到按不到的「返回」是死路。
 */
@Component({
  selector: 'app-public-shell',
  imports: [
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    FlowFieldComponent,
    BrandMarkComponent,
    LoginButtonsComponent,
    UpdatePillComponent,
  ],
  templateUrl: './public-shell.component.html',
})
export class PublicShellComponent {
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly content = viewChild.required<ElementRef<HTMLElement>>('content');
  protected readonly publicRoutes = RoutesCatalog.values.filter((r) => !r.role && r.showInMenu);
  protected readonly formFragment = FORM_FRAGMENT;
  protected readonly loginPath = RoutesCatalog.PUBLIC_LOGIN.absolutePath;

  private readonly url = toSignal(
    this.router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map(() => this.router.parseUrl(this.router.url)),
      startWith(this.router.parseUrl(this.router.url)),
    ),
    { requireSync: true },
  );
  private readonly path = computed(
    () =>
      '/' +
      (this.url()
        .root.children['primary']?.segments.map((s) => s.path)
        .join('/') ?? ''),
  );

  protected readonly isLogin = computed(
    () => this.path() === RoutesCatalog.PUBLIC_LOGIN.absolutePath,
  );
  /**
   * 手機直接落在表單面、不給返回列：
   * - 選擇身分：彈窗必選、關不掉，看得到按不到的「返回」是死路
   * - 綁定（/link-line）：兌換完連結的落點（擁有者 12-04 實機：先給品牌面＋分頁列多一個「綁定 LINE」，人以為沒轉到）
   */
  protected readonly isLocked = computed(() =>
    [
      RoutesCatalog.PUBLIC_SELECT_ROLE.absolutePath,
      RoutesCatalog.PUBLIC_LINK_LINE.absolutePath,
    ].includes(this.path()),
  );
  protected readonly page = computed(() => RoutesCatalog.findByAbsolutePath(this.path()));
  /** 一次性登入連結的落點：卡蓋在殼層上（手機停在品牌面），白面不能 inert，卡才按得到 */
  protected readonly isJoin = computed(
    () => this.path() === RoutesCatalog.PUBLIC_JOIN.absolutePath,
  );
  protected readonly isMobile = signal(false);
  /** 不在四條入口裡的頁（選擇身分）：手機上多一條本頁連結，否則從品牌面回不到它 */
  protected readonly navItems = computed(() => {
    const page = this.page();
    // 登入頁自己不放「登入」入口：桌機右側就是登入（#2621 C-52）
    // 手機的「登入」是開面板的鈕（#2685），所以只有桌機濾掉
    const routes =
      this.isLogin() && !this.isMobile()
        ? this.publicRoutes.filter((r) => r.absolutePath !== this.loginPath)
        : this.publicRoutes;
    // 落點頁（/join）是蓋在殼層上的卡、綁定頁一進來就在表單面：都不插進分頁列（擁有者 12-04）
    return this.isMobile() &&
      page &&
      !this.publicRoutes.includes(page) &&
      !this.isJoin() &&
      page !== RoutesCatalog.PUBLIC_LINK_LINE
      ? [page, ...routes]
      : routes;
  });
  /** 手機登入面板的內容要不要渲染（#2685）：beforetoggle 開 → true、toggle 關完 → false */
  protected readonly loginSheetOpen = signal(false);
  /** 開之前就渲染內容：進場動畫從第一格就是完整的面板 */
  protected onSheetBeforeToggle(newState: string): void {
    if (newState === 'open') this.loginSheetOpen.set(true);
  }
  /**
   * 出場動畫跑完才拆（toggle closed 時出場才剛開始，這時拆掉就是動一個只剩標頭的空盒子）。
   * 沒有動畫（測試環境、瀏覽器不支援）＝陣列空，立刻拆。拆掉是為了下次開重新渲染（送出中、錯誤字歸零）
   */
  protected onSheetToggle(event: Event): void {
    const el = event.target as HTMLElement;
    if ((event as ToggleEvent).newState === 'open') {
      enterOverlay(el);
      return;
    }
    el.classList.remove('overlay-motion--in');
    void Promise.all(
      (el.getAnimations?.() ?? []).map((a) => a.finished.catch(() => undefined)),
    ).then(() => {
      if (!el.matches(':popover-open')) this.loginSheetOpen.set(false);
    });
  }
  protected readonly year = inject(SystemClockService).todayTaipei().slice(0, 4);
  /** 沒有任何登入方式時不印「第一次使用…」（那句在講綁定，沒有可綁的就是誤導） */
  protected readonly hasProviders = computed(() => this.authProviders.providers().length > 0);
  private readonly authProviders = inject(AuthProvidersService);
  /**
   * 試聽、報名：連結直接打開（分享出去的、表單裡「填報名表」）就落在表單面（#2924 第五輪 U2）——
   * 人點連結是來填表的，不是來看主視覺的。品牌面要靠返回列回去：返回時帶 `publicBrand` 這筆
   * history state，同一個網址才分得出「剛打開」與「按了返回」，重新整理也停在原面。
   */
  private readonly isFormLanding = computed(() =>
    [
      RoutesCatalog.PUBLIC_TRIAL.absolutePath,
      RoutesCatalog.PUBLIC_ENROLLMENT.absolutePath,
    ].includes(this.path()),
  );
  private readonly brandRequested = toSignal(
    this.router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map(() => this.readBrandState()),
      startWith(this.readBrandState()),
    ),
    { requireSync: true },
  );
  private readBrandState(): boolean {
    return !!(this.location.getState() as { publicBrand?: boolean } | null)?.publicBrand;
  }

  protected readonly isRight = computed(() => {
    if (!this.isMobile()) return false;
    const url = this.url();
    // 登入失敗被導回來（?error= / ?reason=）：要看的是錯誤訊息，直接落在表單面
    return (
      this.isLocked() ||
      url.fragment === FORM_FRAGMENT ||
      (this.isFormLanding() && !this.brandRequested()) ||
      (this.isLogin() && ('error' in url.queryParams || 'reason' in url.queryParams))
    );
  });

  /** 品牌面的主標（#1858）。讀不到（沒開放公開頁、斷線）就不顯示，不擋任何入口 */
  protected readonly orgName = signal<string | null>(null);

  /** 入口連結推進歷史時帶的記號：返回列看到它就 back（跟瀏覽器返回鍵同一條路） */
  protected readonly pushedState = { publicForm: true };

  constructor() {
    onPathChange(() => (this.content().nativeElement.scrollTop = 0));
    const forms = inject(PublicFormsService);
    forms.org().then(
      ({ name }) => this.orgName.set(name),
      () => undefined,
    );
    const mq = matchMedia('(max-width: 1024px)');
    const sync = () => this.isMobile.set(mq.matches);
    sync();
    // 不預抓課程目錄：表單每次打開都重抓（擁有者 12-08 取代 12-04 的預抓），預抓只會多打一次
    mq.addEventListener('change', sync);
    // iOS 26 主畫面 app 的狀態列顏色（#3144）：index.html 的 .status-bar-sample 讀這個變數。
    // 手機品牌面橘、其他（表單面、桌機）zinc-900 —— 跟殼層頂欄、#3136 白面頂端那條黑帶同一個黑
    const root = inject(DOCUMENT).documentElement.style;
    effect(() =>
      root.setProperty(
        '--status-bar-color',
        this.isMobile() && !this.isRight() ? 'var(--accent-vivid)' : 'var(--zinc-900)',
      ),
    );
    inject(DestroyRef).onDestroy(() => {
      mq.removeEventListener('change', sync);
      root.removeProperty('--status-bar-color');
    });
  }

  protected back(): void {
    if ((history.state as { publicForm?: boolean } | null)?.publicForm) {
      this.location.back();
      return;
    }
    // 深連結進來的（含登入錯誤的查詢參數）：換掉網址，移回品牌面
    // 試聽／報名直接開時網址本來就沒有 #form：同網址導航 router 預設會忽略，要 reload 才換 state
    void this.router.navigateByUrl(this.path(), {
      replaceUrl: true,
      state: { publicBrand: true },
      onSameUrlNavigation: 'reload',
    });
  }
}
