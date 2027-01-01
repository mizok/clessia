import { MobileMoreComponent } from '@shared/components/mobile-more/mobile-more.component';
import { AuthService } from '@core/auth.service';
import { Router, RouterLink } from '@angular/router';
import { TabsModule } from 'primeng/tabs';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import {
  AUDIT_LOG_PERMISSION,
  AuditLogButtonComponent,
} from '@shared/components/audit-log-button/audit-log-button.component';
import {
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  signal,
  viewChild,
  effect,
  untracked,
} from '@angular/core';
import { ReloadVeilComponent } from '@shared/components/reload-veil/reload-veil.component';
import { injectOptimisticRemove } from '@shared/utils/optimistic-remove.util';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { EMPTY, Subject, catchError, concat, defer, forkJoin, switchMap, tap, toArray } from 'rxjs';
import { DecimalPipe } from '@angular/common';

import { ButtonModule } from 'primeng/button';
import { MessageService } from 'primeng/api';
import type { MenuItem } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { Dialog } from 'primeng/dialog';

import { RouteObj } from '@core/smart-enums/routes-catalog';
import { OverlayContainerService } from '@core/overlay-container.service';
import {
  BILLING_MODE_LABELS,
  FeeTemplatesService,
  type FeeTemplate,
  type FeeTemplateListItem,
} from '@core/fee-templates.service';
import {
  BillingPeriodsService,
  type BillingPeriod,
  type BillingPeriodListItem,
} from '@core/billing-periods.service';
import { BillingCalendarsService, type BillingCalendar } from '@core/billing-calendars.service';

import {
  PageActionsComponent,
  type PageAction,
} from '@shared/components/page-actions/page-actions.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import { ConfirmDialogComponent } from '@shared/components/confirm-dialog/confirm-dialog.component';
import type { ConfirmDialogData } from '@shared/components/confirm-dialog/confirm-dialog.component';
import { ChapterHeadComponent } from '@shared/components/chapter-head/chapter-head.component';

import { AuditLogDialogComponent } from '@shared/components/audit-log-dialog/audit-log-dialog.component';
import { FeeTemplateFormDialogComponent } from './fee-template-form-dialog/fee-template-form-dialog.component';
import { BillingPeriodFormDialogComponent } from './billing-period-form-dialog/billing-period-form-dialog.component';
import { BillingCalendarFormDialogComponent } from './billing-calendar-form-dialog/billing-calendar-form-dialog.component';
import {
  FilterBarComponent,
  type FilterBarField,
} from '@shared/components/filter-bar/filter-bar.component';
import { SearchFieldComponent } from '@shared/components/search-field/search-field.component';
import { inUseLabel, periodUsageLabel, amountUnit } from './fee-templates.util';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import { SystemClockService } from '@core/system-clock.service';
import {
  PERIOD_TEMPLATES,
  periodsFromTemplate,
  type PeriodTemplateKey,
} from './period-templates.util';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { HeightFollowDirective } from '@shared/directives/height-follow.directive';
import { PeriodTimelineComponent } from './period-timeline/period-timeline.component';
import { StatusPillComponent } from '../../../../shared/components/status/status-pill/status-pill.component';

/**
 * 三種繳費制說明的三張卡（#3064，擁有者 12-16）：同一個例子（小明 9/15 報名、讀到 1 月底）套三張。
 * 時間軸是純靜態示意：`at`／`from`／`to` 是沿軸的百分比；`half`＝折算那張（半色）。
 */
interface GuideMark {
  readonly at: number;
  readonly half?: boolean;
}
interface GuideCard {
  readonly key: string;
  readonly title: string;
  readonly glyph: string;
  readonly rule: string;
  readonly bills: readonly GuideMark[];
  readonly span?: { readonly from: number; readonly to: number };
  readonly labels: readonly { readonly at: number; readonly text: string }[];
  readonly total: string;
  readonly example: string;
}
const BILLING_GUIDE: readonly GuideCard[] = [
  {
    key: 'monthly',
    title: '月繳',
    glyph: '月',
    rule: '每個月一張。報名時開第一張（加入的那個月按剩下的部分折算），之後每月在帳單頁按「開 12 月的帳單」。',
    bills: [{ at: 10, half: true }, { at: 30 }, { at: 50 }, { at: 70 }, { at: 90 }],
    labels: [
      { at: 10, text: '9 月' },
      { at: 30, text: '10' },
      { at: 50, text: '11' },
      { at: 70, text: '12' },
      { at: 90, text: '1 月' },
    ],
    total: '共 5 張',
    example: '9 月那張折算，10、11、12、1 月各一張。',
  },
  {
    key: 'period',
    title: '期繳',
    glyph: '期',
    rule: '每一期一張。期由「收費期間」分頁的期制決定；報名時開當期那張（按剩下的部分折算），下一期在帳單頁按「開〔期名〕的帳單」。',
    bills: [{ at: 16, half: true }],
    span: { from: 4, to: 96 },
    labels: [
      { at: 16, text: '9/15 報名' },
      { at: 66, text: '上學期 9/1–1/31' },
    ],
    total: '共 1 張',
    example: '報名時開上學期那張（折算）。',
  },
  {
    key: 'session',
    title: '堂數制',
    glyph: '堂',
    rule: '買一包堂數開一張，不跟月份或期走。報名時開，上完要續買時再開下一張。',
    bills: [{ at: 14 }, { at: 66 }],
    span: { from: 14, to: 66 },
    labels: [
      { at: 14, text: '報名' },
      { at: 40, text: '20 堂' },
      { at: 70, text: '上完・續買' },
    ],
    total: '共 2 張',
    example: '報名時 1 張；20 堂上完續買再 1 張。',
  },
];

/**
 * 費用方案管理 —— 見 kb/wiki/specs/admin/finance/fee-templates.md。
 *
 * 一頁兩個實體：**價目表**（org 層定價）與**收費期間**（機構自訂的具名日期區間，依**期制**分章 ——
 * billing-rules 規則 1：同期制的期不重疊，不同期制互不影響）。
 * 收費期間是個位數到十幾筆、只有期繳用得到，另開一頁不划算，所以放在同一頁的第二區塊。
 *
 * 兩支 API 都**沒有分頁**（十幾筆的量級），所以這裡沒有 pagination 狀態，
 * 搜尋與篩選直接打後端。兩個區塊**各自取數、各自失敗** —— 收費期間掛了不該讓價目表空白。
 */
@Component({
  selector: 'app-admin-fee-templates',
  standalone: true,
  imports: [
    MobileMoreComponent,
    StatusPillComponent,
    DialogFrameComponent,
    AuditLogButtonComponent,
    RouterLink,
    SkeletonComponent,
    HeightFollowDirective,
    ReloadVeilComponent,
    ChapterHeadComponent,
    DecimalPipe,
    ButtonModule,
    PageActionsComponent,
    PageOpenComponent,
    EmptyStateComponent,
    LoadFailedComponent,
    PopupMenuComponent,
    FilterBarComponent,
    SearchFieldComponent,
    Dialog,
    TabsModule,
    PeriodTimelineComponent,
  ],
  providers: [DialogService],
  templateUrl: './fee-templates.component.html',
})
export class FeeTemplatesComponent implements OnInit {
  /** 沒權限看的人，工具列與 ⋯ 都不放操作紀錄（#3394） */
  private readonly canViewAuditLog = inject(AuthService).hasPermission(AUDIT_LOG_PERMISSION);
  readonly page = input.required<RouteObj>();
  /** `?tab=periods` 直連收費期間分頁（報名、建期的提示連這裡）；其他值或沒帶＝價目表 */
  readonly tab = input<string | undefined>();
  /**
   * 畫面上的分頁。網址換好（`tab` 進來）那一刻才切，包在頁內淡入淡出裡（#3665）——
   * 點擊當下就起的話，會被這次導覽自己的 VT 截掉。上一頁／下一頁也走這裡；剛進頁直接是對的那一頁
   */
  protected readonly activeTab = signal<'prices' | 'periods' | undefined>(undefined);
  private readonly tabInUrl = computed(() => (this.tab() === 'periods' ? 'periods' : 'prices'));
  private readonly syncTab = effect(() => {
    const next = this.tabInUrl();
    untracked(() => {
      if (this.activeTab() === undefined) this.activeTab.set(next);
      // 上一段還在播時這次會排隊：輪到時讀當下的網址，不用先算好的（連切幾次會停在跟網址不同的分頁）
      else if (this.activeTab() !== next)
        this.viewTransition(() => this.activeTab.set(this.tabInUrl()));
    });
  });
  private readonly router = inject(Router);

  protected selectTab(value: string | number | undefined): void {
    void this.router.navigate([], {
      queryParams: { tab: value === 'periods' ? 'periods' : null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** 三種繳費制的說明：不固定放頁上，色面下一顆鈕開對話框（擁有者 12-17，#3075） */
  protected readonly billingGuide = BILLING_GUIDE;
  protected readonly guideDialogOpen = signal(false);

  /** 新增價目表要 manage_finance（API 寫入門檻） */
  protected readonly canManageFinance = inject(AuthService).hasPermission('manage_finance');
  private readonly feeTemplatesService = inject(FeeTemplatesService);
  private readonly billingPeriodsService = inject(BillingPeriodsService);
  private readonly billingCalendarsService = inject(BillingCalendarsService);
  private readonly messageService = inject(MessageService);
  private readonly clock = inject(SystemClockService);
  protected readonly today = this.clock.todayTaipei;
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);

  protected readonly BILLING_MODE_LABELS = BILLING_MODE_LABELS;

  protected readonly inUseLabel = inUseLabel;
  protected readonly periodUsageLabel = periodUsageLabel;
  protected readonly amountUnit = amountUnit;

  protected readonly primaryAction: PageAction = { label: '新增價目表', icon: 'pi pi-plus' };
  protected readonly secondaryAction: PageAction = { label: '新增期制', icon: 'pi pi-plus' };

  protected readonly templates = signal<FeeTemplateListItem[]>([]);
  protected readonly templatesLoading = signal(true);

  /**
   * 取數失敗。**跟「清單長度 0」是兩件事** —— 錯誤被吃掉之後兩者在狀態上相同，
   * 而畫面只看狀態，於是失敗被渲染成「尚未有資料」（#788）。
   */
  protected readonly loadFailed = signal(false);
  protected readonly searchQuery = signal('');

  /**
   * **所有**取數都經過這裡，然後 `switchMap` 出去。
   *
   * 搜尋改在前端過濾後不再有輸入打出的請求，但重整（儲存、停用、刪除之後）仍可能連發，
   * 讓每一個取數都走同一條 `switchMap`，新的一發就取消舊的那一支。
   */
  private readonly loadRequests = new Subject<void>();
  private readonly destroyRef = inject(DestroyRef);
  /** 頁內模式切換的同文件 VT（#1641 項 4） */
  private readonly viewTransition = injectViewTransition();
  private readonly optimisticRemove = injectOptimisticRemove();
  /** 這一輪重抓是新增／刪除／停用造成的 —— 回應套上時列表帶名字（篩選不帶，#1641 5b） */
  private templatesReloadRows = false;
  private periodsReloadRows = false;
  protected readonly showInactive = signal(false);

  /**
   * 價目表一次取全部（含停用）、搜尋與「顯示停用」都在前端過濾（#1314 F0）：色面的「N 種／M 種」
   * 與「顯示停用方案（N）」要含停用的數字，而 API 本來就沒分頁、量級十幾筆。
   */
  protected readonly activeCount = computed(
    () => this.templates().filter((t) => t.isActive).length,
  );
  protected readonly inactiveCount = computed(() => this.templates().length - this.activeCount());
  /** 只有一個開關：變了就是它，頁面直接 toggle */
  protected readonly filterFields = computed<FilterBarField[]>(() => [
    {
      key: 'inactive',
      label: '停用的方案',
      kind: 'switch',
      options: [
        { label: '不顯示', value: false },
        { label: `顯示停用方案（${this.inactiveCount()}）`, value: true },
      ],
      value: this.showInactive(),
      resetValue: false,
    },
  ]);
  protected readonly visibleTemplates = computed(() => {
    const q = this.searchQuery().trim();
    return this.templates().filter(
      (t) => (this.showInactive() || t.isActive) && (!q || t.name.includes(q)),
    );
  });

  /** 依計費模式分章（A6 F0）：沒有列的章不顯示；章內啟用在前、再依定價由低到高 */
  protected readonly chapters = computed(() => {
    const rows = this.visibleTemplates();
    return (['monthly', 'period', 'session_pack'] as const)
      .map((mode) => ({
        mode,
        label: BILLING_MODE_LABELS[mode],
        rows: rows
          .filter((t) => t.billingMode === mode)
          .sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.amount - b.amount),
      }))
      .filter((c) => c.rows.length > 0);
  });

  protected readonly periods = signal<BillingPeriodListItem[]>([]);
  protected readonly calendars = signal<BillingCalendar[]>([]);

  /** 期制分章：啟用的在前（再依名稱，API 已排）；章內的期照 API 的開始日新到舊 */
  protected readonly calendarGroups = computed(() =>
    [...this.calendars()]
      .sort((a, b) => Number(b.isActive) - Number(a.isActive))
      .map((calendar) => ({
        calendar,
        periods: this.periods().filter((p) => p.calendarId === calendar.id),
      })),
  );

  /** 時間軸的軌：同章的順序（啟用在前） */
  protected readonly calendarTimelineOrder = computed(() =>
    this.calendarGroups().map((g) => g.calendar),
  );

  /** 期繳方案列上帶期制名（其他模式沒有期制） */
  protected calendarName(calendarId: string | null): string | null {
    return this.calendars().find((c) => c.id === calendarId)?.name ?? null;
  }

  /**
   * 用模板建立（#1100 #35③；使用者 11-02 從系統設定搬來、改成 radio＋送出鈕，R5）。
   * 每個模板預覽會照「下一個學年」建出哪幾個期間；同名的已經有了，標出來、送出時略過。
   */
  protected readonly templatePreviews = computed(() => {
    const today = this.clock.todayTaipei();
    const existing = new Set(this.periods().map((p) => p.name));
    return PERIOD_TEMPLATES.map((t) => ({
      ...t,
      rows: periodsFromTemplate(t.value, today).map((p) => ({
        ...p,
        exists: existing.has(p.name),
      })),
    }));
  });
  protected readonly periodTemplatePick = signal<PeriodTemplateKey | null>(null);
  protected readonly creatingFromTemplate = signal(false);
  /**
   * 用模板建立的彈窗（#2235）。建立中**不擋關閉**（#2238 二讀）：p-dialog 的 close() 先改內部 visible
   * 再發 visibleChange，擋 signal 擋不住關、只會讓 signal 停在 true 之後再也打不開。
   * 關了請求照跑完，成功／失敗 toast 照出；建立中主鈕寫「建立中…」就夠了
   */
  protected readonly periodTemplateDialogOpen = signal(false);
  /** 模板建在哪個期制（從那個期制的章裡打開） */
  protected readonly periodTemplateCalendar = signal<BillingCalendar | null>(null);

  protected openPeriodTemplateDialog(calendar: BillingCalendar): void {
    this.periodTemplateCalendar.set(calendar);
    this.periodTemplatePick.set(null);
    this.periodTemplateDialogOpen.set(true);
  }

  protected setPeriodTemplateDialog(open: boolean): void {
    this.periodTemplateDialogOpen.set(open);
  }
  /** 送出鈕上的 N：選中的模板裡還沒有的那幾個 */
  protected readonly templateTodoCount = computed(() => {
    const pick = this.templatePreviews().find((t) => t.value === this.periodTemplatePick());
    return pick ? pick.rows.filter((r) => !r.exists).length : 0;
  });

  protected formatRange(period: Pick<BillingPeriod, 'startDate' | 'endDate'>): string {
    return `${period.startDate.replaceAll('-', '/')} — ${period.endDate.replaceAll('-', '/')}`;
  }
  protected readonly periodsLoading = signal(true);

  protected readonly actionMenu = viewChild.required<PopupMenuComponent>('actionMenu');
  protected readonly selectedTemplate = signal<FeeTemplateListItem | null>(null);
  protected readonly periodMenu = viewChild.required<PopupMenuComponent>('periodMenu');
  protected readonly selectedPeriod = signal<BillingPeriod | null>(null);
  protected readonly calendarMenu = viewChild.required<PopupMenuComponent>('calendarMenu');
  protected readonly selectedCalendar = signal<BillingCalendar | null>(null);

  /** 期制只改名與停用／啟用，不刪（期與方案都指著它） */
  protected readonly calendarMenuItems = computed<MenuItem[]>(() => {
    const target = this.selectedCalendar();
    if (!target) return [];
    return [
      { label: '編輯', icon: 'pi pi-pencil', command: () => this.openCalendarDialog(target) },
      { separator: true },
      {
        label: target.isActive ? '停用' : '啟用',
        icon: target.isActive ? 'pi pi-lock' : 'pi pi-unlock',
        command: () => this.setCalendarActive(target, !target.isActive),
      },
    ];
  });

  /** 手機（<640）工具列 ⋯：兩顆新增與操作紀錄（#3204） */
  protected readonly mobileMenuItems: MenuItem[] = [
    { label: '新增價目表', icon: 'pi pi-plus', command: () => this.openTemplateDialog() },
    { label: '新增期制', icon: 'pi pi-plus', command: () => this.openCalendarDialog() },
    ...(this.canViewAuditLog
      ? [{ label: '操作紀錄', icon: 'pi pi-clock', command: () => this.openAuditLog() }]
      : []),
  ];

  protected readonly actionMenuItems = computed<MenuItem[]>(() => {
    const target = this.selectedTemplate();
    if (!target) return [];
    return [
      { label: '編輯', icon: 'pi pi-pencil', command: () => this.openTemplateDialog(target) },
      { separator: true },
      {
        label: target.isActive ? '停用' : '啟用',
        icon: target.isActive ? 'pi pi-lock' : 'pi pi-unlock',
        command: () => this.setTemplateActive(target, !target.isActive),
      },
      // F2：有人在用就直接說明、不給刪除（後端 FK RESTRICT 本來就會擋；這裡不讓人白按一次）
      target.inUseCount > 0
        ? {
            label: `${target.inUseCount} 筆報名在用，無法刪除`,
            icon: 'pi pi-trash',
            disabled: true,
          }
        : {
            label: '刪除',
            icon: 'pi pi-trash',
            danger: true,
            command: () => this.confirmDeleteTemplate(target),
          },
    ];
  });

  protected readonly periodMenuItems = computed<MenuItem[]>(() => {
    const target = this.selectedPeriod();
    if (!target) return [];
    return [
      { label: '編輯', icon: 'pi pi-pencil', command: () => this.openPeriodDialog(target) },
      { separator: true },
      {
        label: '刪除',
        icon: 'pi pi-trash',
        danger: true,
        command: () => this.confirmDeletePeriod(target),
      },
    ];
  });

  ngOnInit(): void {
    this.setupLoadPipeline();

    // 搜尋：節流 + 去重，然後才觸發取數。
    // 去重比對的是 `searchQuery` signal 而不是 `distinctUntilChanged` ——
    // 後者的記憶是這個狀態的第二份複本，任何不經過這條管線的重設都會讓它
    // 跟畫面脫鉤，然後靜靜吞掉下一次同樣的字。
    this.loadTemplates();
    this.loadPeriods();
  }

  private get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  protected openAuditLog(): void {
    this.dialogService.open(AuditLogDialogComponent, {
      // A6 操作紀錄是 .acset.fdlg（寬 520）
      width: '520px',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        resourceTypes: ['fee_template'],
      },
    });
  }

  // ── 價目表 ────────────────────────────────────────────────────────────────

  /** 觸發取數。實際的請求在 `ngOnInit` 的那條 `switchMap` 管線裡（#661） */
  /** `quiet`：刪除成功後的背景重抓，不再變淡；`rows`：新增／刪除／停用造成的，那一列淡入或淡出（#1641 5b） */
  protected loadTemplates({
    quiet = false,
    rows = false,
  }: { quiet?: boolean; rows?: boolean } = {}): void {
    this.templatesReloadRows = rows;
    if (!quiet) this.templatesLoading.set(true);
    this.loadFailed.set(false);
    this.loadRequests.next();
  }

  private setupLoadPipeline(): void {
    this.loadRequests
      .pipe(
        switchMap(() =>
          this.feeTemplatesService

            .list()
            // **`catchError` 必須在內層，不能掛在外層 `pipe` 上。**
            // 所有取數收進單一管線之後，內層的 error 會終止外層 ——
            // **一次網路錯誤就讓這一頁再也載入不了任何東西**，而畫面上只有一則
            // toast，看起來像「這次失敗了」不是「這一頁壞了」。
            // 由 spec 的「一次請求失敗之後…」那條釘住（#689）。
            .pipe(
              catchError(() => {
                // **不再發 toast** —— 主體現在有常駐的失敗狀態（照 /admin/payments）。
                // 會消失的 toast + 留著的錯誤畫面＝兩個互相矛盾的訊號（#788）。
                this.loadFailed.set(true);
                this.templatesLoading.set(false);
                // `EMPTY` 照舊 —— #689 的修法，拆掉整條管線會死在第一次錯誤上。
                return EMPTY;
              }),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        this.viewTransition(
          () => {
            this.templates.set(res.data);
            this.templatesLoading.set(false);
          },
          { rows: this.templatesReloadRows },
        );
        this.templatesReloadRows = false;
      });
  }

  protected onSearchChange(value: string): void {
    this.searchQuery.set(value);
  }

  protected toggleShowInactive(): void {
    this.viewTransition(() => this.showInactive.update((v) => !v));
  }

  protected openTemplateActionMenu(event: MouseEvent, target: FeeTemplateListItem): void {
    this.selectedTemplate.set(target);
    this.actionMenu().toggle(event);
  }

  protected openTemplateDialog(target?: FeeTemplate): void {
    const ref = this.dialogService.open(FeeTemplateFormDialogComponent, {
      header: target ? '編輯價目表' : '新增價目表',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { template: target ?? null },
    });
    ref?.onClose.subscribe((saved) => {
      if (saved) this.loadTemplates({ rows: true });
    });
  }

  private setTemplateActive(target: FeeTemplate, isActive: boolean): void {
    this.feeTemplatesService.update(target.id, { isActive }).subscribe({
      next: () => {
        this.messageService.add({
          severity: 'success',
          summary: isActive ? '已啟用' : '已停用',
          detail: `「${target.name}」${isActive ? '已重新啟用' : '不會再出現在報名選單'}`,
          // #1314 F3（A6 fee-templates：停用／啟用 → toast 可復原）。「已復原」由 toast 自己出，
          // 這裡只打反向的 PATCH、重抓；失敗才說
          data: {
            undo: () =>
              this.feeTemplatesService.update(target.id, { isActive: !isActive }).subscribe({
                next: () => this.loadTemplates({ rows: true }),
                error: () =>
                  this.messageService.add({ severity: 'error', summary: '復原失敗，請再試一次' }),
              }),
          },
        });
        this.loadTemplates({ rows: true });
      },
      error: (err) => {
        this.messageService.add({
          severity: 'error',
          summary: '操作失敗',
          detail: err.error?.error || '請稍後再試',
        });
      },
    });
  }

  protected confirmDeleteTemplate(target: FeeTemplate): void {
    this.confirm(
      '確認刪除',
      {
        message: `確定要刪除「${target.name}」嗎？此操作無法復原。已經被報名引用過的價目表刪不掉，請改為停用。`,
        acceptLabel: '刪除',
        rejectLabel: '取消',
        acceptSeverity: 'danger',
      },
      () => this.deleteTemplate(target),
    );
  }

  /**
   * **等伺服器確認才淡出**（悲觀刪除）—— 全站刪除是樂觀的（#1641 5b 第 1 點），**這一頁是例外**。
   *
   * 計畫席 10-16 14:3x 裁定：FK 是 RESTRICT，被報名引用過的價目表後端會回 409 `IN_USE`，
   * 而價目表幾乎都被引用過 —— 樂觀版會常常「先淡出又回來」，看起來像壞掉。
   * 所以成功回來才淡出、其餘補位（動畫照舊）；失敗時那一列一直都在，只說明原因。
   */
  private deleteTemplate(target: FeeTemplate): void {
    this.feeTemplatesService.delete(target.id).subscribe({
      next: () => {
        this.viewTransition(
          () => this.templates.update((list) => list.filter((t) => t.id !== target.id)),
          { rows: true },
        );
        this.messageService.add({
          severity: 'success',
          summary: '刪除成功',
          detail: `「${target.name}」已刪除`,
        });
        this.loadTemplates({ quiet: true, rows: true });
      },
      error: (err) => {
        if (err.error?.code === 'IN_USE') {
          this.confirm(
            '無法刪除',
            {
              message: `「${target.name}」已經被報名引用，不能刪除。是否改為停用？停用後它不會出現在報名選單，但歷史報名仍看得懂。`,
              acceptLabel: '改為停用',
              rejectLabel: '取消',
              acceptSeverity: 'warn',
            },
            () => this.setTemplateActive(target, false),
          );
          return;
        }
        this.messageService.add({
          severity: 'error',
          summary: '刪除失敗',
          detail: err.error?.error || '請稍後再試',
        });
      },
    });
  }

  // ── 收費期間 ──────────────────────────────────────────────────────────────

  /**
   * 一筆一筆建，中途失敗就停並說清楚建了幾個 —— 不能讓人以為整組都沒建、再按一次又建一份。
   * 同名的略過（同 org 不得同名，開帳時行政用名字認期間）。
   */
  protected createFromTemplate(): void {
    const key = this.periodTemplatePick();
    if (!key || this.creatingFromTemplate()) return;
    const preview = this.templatePreviews().find((t) => t.value === key)!;
    const todo = preview.rows.filter((r) => !r.exists);
    if (todo.length === 0) return;
    const skipped = preview.rows.length - todo.length;
    let created = 0;
    const done = () => {
      this.creatingFromTemplate.set(false);
      this.loadPeriods({ quiet: true, rows: true });
    };
    this.creatingFromTemplate.set(true);
    const calendarId = this.periodTemplateCalendar()!.id;
    concat(
      ...todo.map(({ name, startDate, endDate }) =>
        defer(() => this.billingPeriodsService.create({ calendarId, name, startDate, endDate })),
      ),
    )
      .pipe(
        tap(() => created++),
        toArray(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () => {
          this.messageService.add({
            severity: 'success',
            summary: `已建立 ${created} 個期間，日期可以再改`,
            detail: skipped ? `略過 ${skipped} 個同名的` : undefined,
          });
          this.periodTemplatePick.set(null);
          done();
          this.periodTemplateDialogOpen.set(false);
        },
        error: (err: { error?: { error?: string } }) => {
          const reason = err.error?.error || '請稍後再試';
          this.messageService.add({
            severity: 'error',
            summary: '建立失敗',
            detail: created
              ? `${reason}。已經建好 ${created} 個，請看清單再決定要不要重試`
              : reason,
          });
          done();
        },
      });
  }

  /** 同 `loadTemplates` 的 `quiet`／`rows`（#1641 5b） */
  protected loadPeriods({
    quiet = false,
    rows = false,
  }: { quiet?: boolean; rows?: boolean } = {}): void {
    this.periodsReloadRows = rows;
    if (!quiet) this.periodsLoading.set(true);
    // 期制與期一起到：章靠期制、列靠期，只到一半會先畫出「這個期制還沒有期」
    forkJoin([this.billingCalendarsService.list(), this.billingPeriodsService.list()]).subscribe({
      next: ([calendars, periods]) => {
        this.viewTransition(
          () => {
            this.calendars.set(calendars.data);
            this.periods.set(periods.data);
            this.periodsLoading.set(false);
          },
          { rows: this.periodsReloadRows },
        );
        this.periodsReloadRows = false;
      },
      error: () => {
        this.messageService.add({
          severity: 'error',
          summary: '載入失敗',
          detail: '無法載入收費期間',
        });
        this.periodsLoading.set(false);
      },
    });
  }

  protected openPeriodActionMenu(event: MouseEvent, target: BillingPeriod): void {
    this.selectedPeriod.set(target);
    this.periodMenu().toggle(event);
  }

  /** 新增要帶期制（從期制的章裡開）；編輯沿用期的期制，期建了就不換期制 */
  protected openPeriodDialog(target?: BillingPeriod, calendar?: BillingCalendar): void {
    const calendarOf = calendar ?? this.calendars().find((c) => c.id === target?.calendarId);
    const ref = this.dialogService.open(BillingPeriodFormDialogComponent, {
      header: target ? '編輯收費期間' : '新增收費期間',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { period: target ?? null, calendar: calendarOf ?? null },
    });
    ref?.onClose.subscribe((saved) => {
      if (saved) this.loadPeriods({ rows: true });
    });
  }

  protected openCalendarActionMenu(event: MouseEvent, target: BillingCalendar): void {
    this.selectedCalendar.set(target);
    this.calendarMenu().toggle(event);
  }

  protected openCalendarDialog(target?: BillingCalendar): void {
    const ref = this.dialogService.open(BillingCalendarFormDialogComponent, {
      header: target ? '編輯期制' : '新增期制',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { calendar: target ?? null },
    });
    ref?.onClose.subscribe((saved) => {
      if (saved) this.loadPeriods({ rows: true });
    });
  }

  private setCalendarActive(target: BillingCalendar, isActive: boolean): void {
    this.billingCalendarsService.update(target.id, { isActive }).subscribe({
      next: () => {
        this.messageService.add({
          severity: 'success',
          summary: isActive ? '已啟用' : '已停用',
          detail: isActive
            ? `「${target.name}」可以再新增期、被新方案選`
            : `「${target.name}」不能再新增期、不能被新方案選；已有的期與方案照舊`,
        });
        this.loadPeriods({ quiet: true, rows: true });
      },
      error: (err) => {
        this.messageService.add({
          severity: 'error',
          summary: '操作失敗',
          detail: err.error?.error || '請稍後再試',
        });
      },
    });
  }

  protected confirmDeletePeriod(target: BillingPeriod): void {
    this.confirm(
      '確認刪除',
      {
        message: `確定要刪除「${target.name}」嗎？此操作無法復原。`,
        acceptLabel: '刪除',
        rejectLabel: '取消',
        acceptSeverity: 'danger',
      },
      () => this.deletePeriod(target),
    );
  }

  /** 樂觀刪除：先淡出，失敗就放回去並跳 toast（#1641 5b 第 1 點） */
  private deletePeriod(target: BillingPeriod): void {
    this.optimisticRemove(
      this.periods,
      (p) => p.id === target.id,
      this.billingPeriodsService.delete(target.id),
      {
        next: () => {
          this.messageService.add({
            severity: 'success',
            summary: '刪除成功',
            detail: `「${target.name}」已刪除`,
          });
          this.loadPeriods({ quiet: true, rows: true });
        },
        error: (err: any) => {
          this.messageService.add({
            severity: 'error',
            summary: '刪除失敗',
            detail: err.error?.error || '請稍後再試',
          });
        },
      },
    );
  }

  private confirm(header: string, data: ConfirmDialogData, onAccept: () => void): void {
    const ref = this.dialogService.open(ConfirmDialogComponent, {
      header,
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data,
    });
    ref?.onClose.subscribe((result) => {
      if (result) onAccept();
    });
  }
}
