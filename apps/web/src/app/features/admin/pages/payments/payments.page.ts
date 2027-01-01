import { AuthService } from '@core/auth.service';
import {
  AUDIT_LOG_PERMISSION,
  AuditLogButtonComponent,
} from '@shared/components/audit-log-button/audit-log-button.component';
import { ValueArriveDirective } from '@shared/directives/value-arrive.directive';
import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { ReloadVeilComponent } from '@shared/components/reload-veil/reload-veil.component';
import { HeightFollowDirective } from '@shared/directives/height-follow.directive';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import {
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import {
  EMPTY,
  Subject,
  type Subscription,
  firstValueFrom,
  catchError,
  debounceTime,
  distinctUntilChanged,
  filter,
  map,
  combineLatest,
  forkJoin,
  of,
  skip,
  switchMap,
} from 'rxjs';
import { DecimalPipe, NgTemplateOutlet } from '@angular/common';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { Router, RouterLink } from '@angular/router';
import { LeaveStreaksService } from '@core/leave-streaks.service';
import { OrgSettingsService } from '@core/org-settings.service';
import { SettingSourceComponent } from '@shared/components/setting-source/setting-source.component';
import { FormsModule } from '@angular/forms';

import { ButtonModule } from 'primeng/button';
import { IconFieldModule } from 'primeng/iconfield';
import { InputIconModule } from 'primeng/inputicon';
import { InputTextModule } from 'primeng/inputtext';
import {
  FilterBarComponent,
  type FilterBarField,
} from '@shared/components/filter-bar/filter-bar.component';
import { PagerComponent } from '@shared/components/pager/pager.component';
import { MessageService } from 'primeng/api';
import type { MenuItem } from 'primeng/api';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import { AppVersionService } from '@core/app-version.service';
import { DialogService } from 'primeng/dynamicdialog';

import { RouteObj } from '@core/smart-enums/routes-catalog';
import { OverlayContainerService } from '@core/overlay-container.service';
import {
  InvoicesService,
  type Invoice,
  type InvoiceStatus,
  type InvoiceStudentGroup,
  type InvoiceSummary,
} from '@core/invoices.service';
import { GRADE_LEVEL_LABELS, type GradeLevel } from '@core/students.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { TAIPEI_TIME_NOTE, SystemClockService } from '@core/system-clock.service';
import { CampusContextService, type CampusUse } from '@core/campus-context.service';
import { ClassSettlementsService, needsWork } from '@core/class-settlements.service';
import type { TabLifecycle } from '@core/tab-reuse.strategy';
import { ReferenceDataService } from '@core/reference-data.service';

import { PageActionsComponent } from '@shared/components/page-actions/page-actions.component';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';

import { AuditLogDialogComponent } from '@shared/components/audit-log-dialog/audit-log-dialog.component';
import {
  ContactParentDialogComponent,
  type ContactParentDialogData,
  type ContactParentDialogResult,
} from './contact-parent-dialog/contact-parent-dialog.component';
import { InvoiceDetailDialogComponent } from './invoice-detail-dialog/invoice-detail-dialog.component';
import { InvoiceActionsComponent } from './invoice-actions/invoice-actions.component';
import { PaymentFormDialogComponent } from './payment-form-dialog/payment-form-dialog.component';
import { BatchPaymentDialogComponent } from './batch-payment-dialog/batch-payment-dialog.component';
import { InvoiceFormDialogComponent } from './invoice-form-dialog/invoice-form-dialog.component';
import { UninvoicedDialogComponent } from './uninvoiced-dialog/uninvoiced-dialog.component';
import {
  OverpaidDialogComponent,
  type OverpaidDialogResult,
} from './overpaid-dialog/overpaid-dialog.component';
import {
  BillingRunDialogComponent,
  byDue,
  hasPending,
  runButtonLabel,
  runChoices,
  type BillingRunDialogData,
  type RunCandidate,
} from './billing-run-dialog/billing-run-dialog.component';
import { BillingRunsService } from '@core/billing-runs.service';
import {
  BillingPeriodsService,
  periodRunLine,
  type UpcomingUnbilledPeriod,
} from '@core/billing-periods.service';
import {
  EXPORT_SCOPE_LABELS,
  invoiceExportRow,
  type ExportScope,
  daysOverdue,
  daysSinceContact,
  daysUntilDue,
  invoicePeriodLabel,
  isOverdue,
  lastPaidOn,
  outstanding,
  overpaid,
  overRefunded,
  parentReportLine,
} from './payments.util';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { LIST_PAGE_SIZE } from '@shared/utils/list-page-size';
import { TodoBannerComponent } from '@shared/components/todo-banner/todo-banner.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { CampusScopeLineComponent } from '@shared/components/campus-scope-line/campus-scope-line.component';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

const PAGE_SIZE = LIST_PAGE_SIZE;

type ChapterKey = 'dueSoon' | 'notDue' | 'paid';
/** 篩選單選（#2621 C-44）；paid／void 對到後端 status，其餘是催繳三批 */
type ListFilter = 'all' | 'outstanding' | 'dueSoon' | 'overdue' | 'reported' | 'paid' | 'void';
const CHAPTER_KEYS: readonly ChapterKey[] = ['dueSoon', 'notDue', 'paid'];

/** 逾期章頭：位、張、金額（by-student 的 meta） */
interface OverdueTally {
  students: number;
  invoices: number;
  outstanding: number;
}

interface ChapterState {
  open: boolean;
  loading: boolean;
  failed: boolean;
  rows: Invoice[];
  total: number;
  page: number;
}

// 還沒抓過就是「載入中」：給 false 的話 reload-veil 會當成已經載入過，第一次展開就走「重抓」——
// 載入中膠囊疊在空列表上、被下一章切掉（#1853）。第一次要顯示骨架
const emptyChapter = (): ChapterState => ({
  open: false,
  loading: true,
  failed: false,
  rows: [],
  total: 0,
  page: 1,
});

/** 一張一組（不分組的列表也走同一份模板） */
function singleGroup(invoice: Invoice): InvoiceStudentGroup {
  return {
    studentId: invoice.studentId,
    studentName: invoice.studentName,
    studentGrade: invoice.studentGrade,
    count: 1,
    oldestDueDate: invoice.dueDate,
    outstanding: outstanding(invoice),
    lastContactAt: invoice.lastContactAt ?? null,
    invoices: [invoice],
  };
}

/**
 * 繳費紀錄 —— 見 kb/wiki/specs/admin/finance/payments.md 與
 * kb/wiki/architecture/admin-payments-page.md。
 *
 * **篩選一律打後端，前端不自己篩。** `status` 是推導值 DB 濾不掉，所以後端在帶了
 * `status` / `overdue` 時走「全撈 → 篩 → 自己切頁」那條路徑（`lib/derived-page.ts`）。
 * 前端要是自己篩就只篩得到當頁那 20 筆 —— 使用者會看到「未繳 3 筆」而真相是 47 筆。
 *
 * `status` 與 `overdue` **可以並用**：「部分繳 + 逾期」是常見組合，逾期是衍生標記
 * 不是第四種狀態（billing-rules 規則 4）。
 *
 * **分頁用 `meta.total`**（PR #64 之後兩條路徑的 total 都是篩後全體筆數）。
 */
@Component({
  selector: 'app-payments',
  standalone: true,
  imports: [
    CampusScopeLineComponent,
    AuditLogButtonComponent,
    ValueArriveDirective,
    TextSwapDirective,
    SkeletonComponent,
    ReloadVeilComponent,
    HeightFollowDirective,
    InvoiceActionsComponent,
    NgTemplateOutlet,
    FilterBarComponent,
    RouterLink,
    DecimalPipe,
    FormsModule,
    ButtonModule,
    PagerComponent,
    PageActionsComponent,
    PageOpenComponent,
    EmptyStateComponent,
    LoadFailedComponent,
    IconFieldModule,
    InputIconModule,
    InputTextModule,
    TodoBannerComponent,
    SettingSourceComponent,
    PopupMenuComponent,
  ],
  providers: [DialogService],
  templateUrl: './payments.page.html',
  host: {
    '(document:keydown)': 'focusSearchOnSlash($event)',
    '(document:visibilitychange)': 'onVisibilityChange()',
  },
})
export class PaymentsPage implements OnInit, TabLifecycle {
  /** 沒權限看的人，工具列與 ⋯ 都不放操作紀錄（#3394） */
  private readonly canViewAuditLog = inject(AuthService).hasPermission(AUDIT_LOG_PERMISSION);
  readonly page = input.required<RouteObj>();
  /** 營收報表的「看逾期帳單」帶過來的（#1314 RP3）：`?due=overdue|outstanding|dueSoon` */
  readonly due = input<string | undefined>();
  /**
   * 一進頁就打開開帳對話框（開帳入口搬家 12-07）：`?billingRun=month`（餐費頁月結鈕）、
   * `?billingRun=period&periodId=…`（儀表板待開單卡片，#1293：卡片說的那一期就是點進來開的那一期）
   */
  readonly billingRun = input<string | undefined>();
  readonly periodId = input<string | undefined>();
  /** `?billingRun=month&month=yyyy-MM`（餐費頁月摘要）：預選那個月 */
  readonly month = input<string | undefined>();
  /** 全站搜尋點帳單帶過來的 `?invoice=<id>`（易用性第 7 線④）：直接開那張的詳情；讀不到就停在列表 */
  readonly invoice = input<string | undefined>();

  private readonly service = inject(InvoicesService);
  private readonly router = inject(Router);
  /** 重抓的資料平滑換上；帳本變動造成的重抓帶 rows（#1641 5b） */
  private readonly viewTransition = injectViewTransition();
  private reloadRows = false;
  /** 這一輪是切回分頁的安靜重抓：直接套，不包 VT（VT 期間點擊會被吞，#3408） */
  private reloadPlain = false;
  private readonly chapterPlain = new Set<ChapterKey>();
  /** 這一輪重抓要帶 rows 的章（`loadChapter` 設、回應套上時取走） */
  private readonly chapterReloadRows = new Set<ChapterKey>();
  private readonly destroyRef = inject(DestroyRef);
  private readonly enrollmentsService = inject(EnrollmentsService);
  private readonly campusCtx = inject(CampusContextService);
  private readonly classSettlements = inject(ClassSettlementsService);
  /**
   * 搜尋沒中（#2924 A19）：帳單跟頂欄分校走，搜別分校的帳單編號會落空 —— 有兩間以上分校時講出只找了哪一間
   */
  protected readonly searchMissDescription = computed(() => {
    const line = `沒有學生、家長或帳單編號符合「${this.searchQuery()}」`;
    const campus = this.campusCtx.name();
    return campus && this.campusCtx.campuses().length > 1
      ? `${line}。這裡只找${campus}的帳單，可能在別的分校：切換頂欄分校再找`
      : line;
  });
  private readonly refData = inject(ReferenceDataService);

  /**
   * 頂欄選的分校（#1314 帳單殼層）。帳務是日常頁，`null` 只會是機構沒有分校（C2b）——不帶參數；
   * 範圍仍由後端判（c1）
   */
  private campusId(): string | undefined {
    return this.campusCtx.id() ?? undefined;
  }
  private readonly messageService = inject(MessageService);
  private readonly version = inject(AppVersionService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);

  /** 畫面上的列（#2651 N-9）：分組時一位學生一組；不分組時一張一組 */
  protected readonly groups = signal<InvoiceStudentGroup[]>([]);
  /** 同一批列攤平成一張一張，由 `groups` 算出來，不另存 */
  protected readonly invoices = computed(() => this.groups().flatMap((g) => g.invoices));
  /**
   * 章列的期別（#2621 C-15）：沒有月份時補到期日 —— 但右邊 `dueText` 已經寫「M/D 到期」（未到期章）時不補，
   * 同一列不印兩次到期日（#2625 二讀）
   */
  protected chapterPeriod(invoice: Invoice): string {
    const dueShown = /^\d+\/\d+ 到期$/.test(this.dueText(invoice));
    return invoicePeriodLabel(dueShown ? { items: invoice.items } : invoice);
  }
  protected readonly loading = signal(true);
  protected readonly failed = signal(false);

  /**
   * 篩選單選一組（#2621 C-44：原本「帳單狀態」與催繳三選一兩組合成一組）。
   * 未繳清／快到期／逾期是同一個母體的子集（#639：**舊的「只看欠繳」做的是逾期且未繳清，照它催繳會漏掉
   * 還沒到期的未繳**），已繳清與已作廢是看帳本用的；一次只看一種，所以是單選不是開關。
   */
  protected readonly listFilter = signal<ListFilter>('all');
  /**
   * 「快到期」的天數**讀後端**（`summary.dueSoon.days`），前端不另存一份 —— 判準只有一個來源
   * （`lib/invoice-overdue.ts` 的 `DUE_SOON_DAYS`）。彙總還沒回來時不寫數字。
   */
  protected readonly dueSoonLabel = computed(() => {
    const days = this.sum()?.dueSoon.days;
    return days === undefined ? '快到期' : `${days} 天內到期`;
  });

  /**
   * 還沒到期章（#2735 D）：dueSoon 是「今天 ～ 今天＋days」閉區間，這章從 days+1 天起。
   * 以前叫「7 天後到期」，讀成「第 7 天到期」；口徑句又寫「7 天內到期含今天」，兩處各說各的。
   * 天數只出現在兩個章名（7 天內到期／8 天以上才到期），互補。
   * ponytail: 沒有到期日的帳單也在這章（筆數極少，不另開章）
   */
  protected readonly notDueLabel = computed(() => {
    const days = this.sum()?.dueSoon.days;
    return days === undefined ? '還早' : `${days + 1} 天以上才到期`;
  });

  /** 順序：全部 → 催繳三批（母體、快到期、逾期）→ 看帳本的兩種。用字跟章名（#2621 C-44） */
  protected readonly filterOptions = computed<{ label: string; value: ListFilter }[]>(() => [
    { label: '全部', value: 'all' },
    { label: '未繳清', value: 'outstanding' },
    { label: this.dueSoonLabel(), value: 'dueSoon' },
    { label: '逾期', value: 'overdue' },
    // R5-7：家長按了「我已轉帳」、櫃檯還沒對的
    { label: '家長回報待確認', value: 'reported' },
    { label: '已繳清', value: 'paid' },
    { label: '已作廢', value: 'void' },
  ]);

  /** 空狀態要說清楚**是哪一個篩選**空了 —— 「沒有欠繳的帳單」對三個子集都成立,
   *  而它們空的意思完全不同(未繳清空=全收齊了;快到期空=這週沒有要收的) */
  /** 「沒有待收／快到期／逾期」才是好消息的那張圖；已繳清、作廢是中性事實，不配圖（#2701） */
  protected readonly emptyStateIllustration = computed(() =>
    ['outstanding', 'dueSoon', 'overdue'].includes(this.listFilter()) ? 'no-dues' : undefined,
  );
  protected readonly emptyStateTitle = computed(() => {
    switch (this.listFilter()) {
      case 'outstanding':
        return '沒有未繳清的帳單';
      case 'dueSoon':
        return `沒有${this.dueSoonLabel()}的帳單`;
      case 'overdue':
        return '沒有逾期的帳單';
      case 'paid':
        return '沒有已繳清的帳單';
      case 'reported':
        return '沒有家長回報待確認的帳單';
      case 'void':
        return '沒有作廢的帳單';
      default:
        return '沒有帳單';
    }
  });

  protected readonly emptyStateDescription = computed(() => {
    switch (this.listFilter()) {
      case 'outstanding':
        return '所有已開立的帳單都收齊了';
      case 'dueSoon':
        return `目前沒有${this.dueSoonLabel()}又還沒繳清的帳單`;
      case 'overdue':
        return '目前沒有過期又還沒繳清的帳單';
      default:
        return '';
    }
  });
  /**
   * 搜尋框（學生名、家長名、帳單編號；後端 `search`）。節流 + 去重之後才進 `load()`。
   * 取代原本的學生自動完成：它只能選學生，搜不到家長與帳單編號。
   */
  protected readonly searchQuery = signal('');
  private readonly searchInput = new Subject<string>();
  /**
   * **所有**取數都經過這裡再 `switchMap`：搜尋是逐字打的，慢的那支後到會蓋掉新的結果，
   * 而畫面上輸入框顯示的是最新的字（見 students.page 的同款說明）。
   */
  private readonly loadRequests = new Subject<void>();
  protected readonly pageIndex = signal(1);
  protected readonly totalRecords = signal(0);

  /**
   * **不要寫成 `format(new Date(), 'yyyy-MM-dd')`。** 那是瀏覽器本地日期，而
   * `overdue=true` 的**篩選**是伺服器用台北日期做的 —— 管理員的機器不在
   * `Asia/Taipei`、時間又落在台北凌晨的話，伺服器把某張帳單當逾期撈進清單，
   * 而那一列的逾期標記不會亮（#467）。
   *
   * `isOverdue()` 自己是對的（它的檔頭甚至專門解釋了為什麼不轉 `Date`），
   * **時區是從它的參數走進來的** —— 函式擋得住呼叫端傳錯型別，擋不住呼叫端
   * 傳一個算錯的值。
   */
  private readonly systemClock = inject(SystemClockService);
  protected readonly today = this.systemClock.todayTaipei;

  /**
   * 匯出（A6 匯出面板）：月份預設**今天所在的台北月**，範圍三選一。
   * **匯出範圍不跟畫面上的篩選走**——面板上寫什麼就匯什麼，避免「畫面是逾期、檔案是全部」的落差。
   */
  protected readonly exportMonth = signal(this.systemClock.todayTaipei().slice(0, 7));
  protected readonly exportScope = signal<ExportScope>('all');
  protected readonly exporting = signal(false);
  protected readonly exportScopeOptions = (Object.keys(EXPORT_SCOPE_LABELS) as ExportScope[]).map(
    (value) => ({ value, label: EXPORT_SCOPE_LABELS[value] }),
  );
  /**
   * 範圍旁的張數（A6 `.xp__n`，#2381）：跟匯出同一支查詢（`exportQuery`）帶 pageSize 1、只取 meta.total。
   * 開面板、改月份時打；還沒回來或失敗就沒有那一格（不寫 0），不擋匯出
   */
  protected readonly exportCounts = signal<Partial<Record<ExportScope, number>>>({});
  /** 這個範圍確定 0 張（#2444）：匯出鈕停用並寫原因。張數還沒回來或失敗不算 */
  protected readonly exportEmpty = computed(() => this.exportCounts()[this.exportScope()] === 0);
  private readonly exportCountMonth = new Subject<string>();
  private readonly exportCountLoader = this.exportCountMonth
    .pipe(
      switchMap((month) => {
        this.exportCounts.set({});
        if (!/^\d{4}-\d{2}$/.test(month)) return EMPTY;
        const count = (scope: ExportScope) =>
          this.service.list(this.exportQuery(month, scope, 1, 1)).pipe(
            map((res) => res.meta.total),
            catchError(() => of(undefined)),
          );
        return forkJoin({
          all: count('all'),
          overdue: count('overdue'),
          outstanding: count('outstanding'),
        });
      }),
      takeUntilDestroyed(),
    )
    .subscribe((counts) => this.exportCounts.set(counts));

  /**
   * 已經生效、但從來沒開過帳單的報名數。
   *
   * **這是 B3「決定 4」（報名與帳單不同事務）的可見性那一半** —— 開帳失敗時報名保留，
   * 而那個決定成立的前提是殘留看得見。沒有這個數字，「報名在、帳單不在」
   * 就只是一個沒人查得到的狀態。
   *
   * 取的是 `meta.total`（篩後全體）不是 `data.length`（當頁）—— charter 坑 #4。
   * 還沒回來（null）、讀不到（'error'）、0 筆都不畫那一行（D0）：**不擋主列表**，它是提醒不是前提；
   * 但讀不到不能被當成 0（「都開過帳單了」）
   */
  protected readonly uninvoicedCount = signal<number | 'error' | null>(null);
  protected readonly uninvoicedShown = computed(() => {
    const n = this.uninvoicedCount();
    // 全是月繳的可能會併進「本月開帳」：那份還沒回來（跟彙總同一拍）就先不畫，不然畫了又收掉（#3665）
    if (this.uninvoicedAllMonthly() && this.summary() === null) return 0;
    return typeof n === 'number' && !this.uninvoicedInMonthRun() ? n : 0;
  });
  /** 未開單報名是不是全是月繳（只看前 100 筆；超過 100 筆當不是，兩條都留） */
  private readonly uninvoicedAllMonthly = signal(false);
  /**
   * #2924 A12：未開單報名全是月繳、這個月的開帳又還沒跑 → 它們就是月開帳那批（開帳會開出它們的第一張），
   * 兩條提醒指同一件事：收成月待辦一條，句尾帶「（含 N 筆還沒開過帳單的報名）」。有期繳的兩條都留
   */
  private readonly uninvoicedInMonthRun = computed(() => {
    const n = this.uninvoicedCount();
    return typeof n === 'number' && n > 0 && this.uninvoicedAllMonthly() && !!this.monthRunDue();
  });

  /**
   * 家長回報已轉帳、等櫃檯確認的張數（R5-7）：同「還沒開帳單」那行的讀法（`meta.total`、讀不到不當 0、
   * 0 不畫）。點了切到「家長回報待確認」篩選。跟著彙總一起重讀（收款、沒收到之後都會變）
   */
  protected readonly parentReportLine = parentReportLine;
  protected readonly reportedCount = signal<number | 'error' | null>(null);
  protected readonly reportedShown = computed(() => {
    const n = this.reportedCount();
    return typeof n === 'number' ? n : 0;
  });
  private readonly reportedRequests = new Subject<void>();
  /** 多繳待退（#3477 PR2）：跟點開的清單同一支查詢，數字＝筆數；跟著彙總一起重讀 */
  protected readonly overpaidCount = signal<number | null>(null);
  protected readonly overpaidShown = computed(() => this.overpaidCount() ?? 0);
  private readonly overpaidRequests = new Subject<void>();
  /** 班結束後要處理（#3404）：幾個班。讀不到就不列 */
  protected readonly classSettleCount = signal(0);

  /** 工具列的欄位（#3082，app-filter-bar）：只有一組單選；搜尋不算 */
  protected readonly filterFields = computed<FilterBarField[]>(() => [
    {
      key: 'filter',
      label: '帳單',
      options: this.filterOptions(),
      value: this.listFilter(),
      resetValue: 'all',
    },
  ]);

  protected readonly hasFilters = computed(
    () => this.listFilter() !== 'all' || this.searchQuery() !== '',
  );

  /**
   * 帳本彙總（#1314 P1／P2）。**金額與張數全由後端加總**，這裡只顯示；
   * 失敗就當沒有 —— 色面退回頁名、章名不帶數字，不擋主列表。
   */
  protected readonly summary = signal<InvoiceSummary | 'error' | null>(null);
  /** 讀到的彙總；還沒回來或讀不到都是 null —— 要分這兩種的地方直接看 `summary()` */
  protected readonly sum = computed(() => {
    const s = this.summary();
    return s === null || s === 'error' ? null : s;
  });
  protected readonly summaryFailed = computed(() => this.summary() === 'error');
  /** 本月開帳預計會開多少（學費＋餐費）；跟彙總一起讀、一起到，色面不會晚一拍補字 */
  private readonly monthEstimate = signal<number | null>(null);
  /** A5／L：這間分校一張帳單都沒開過（五態張數全 0）—— 跟「都收齊了」分開說 */
  protected readonly neverBilled = computed(() => {
    const b = this.sum()?.byStatus;
    return (
      !!b &&
      b.unpaid.count + b.partial.count + b.paid.count + b.overrefunded.count + b.void.count === 0
    );
  });
  /**
   * 逾期章頭的位、張、金額（E）：**同一支** by-student 回應的 meta（#2735 資料審查 P1-2）。
   * 原本張數與金額讀 summary、列讀 by-student，收款後重讀那一拍兩支先後回來會對不上
   */
  protected readonly overdueTally = signal<OverdueTally | null>(null);

  /**
   * 沒有任何篩選時是 A6 的「章」：逾期章（攤開）＋其餘各章（收著）。
   * 篩選或搜尋後是同一種列（章列）的一條清單＋分頁 —— 八欄平面表在 #2621 C-44 拿掉
   * （開立日、已收兩欄的檢視由匯出承擔；部分繳的列寫「已收 X / Y」）。
   */
  protected readonly chapterMode = computed(() => !this.hasFilters());
  /** 逾期章 E0：讀完、沒讀壞、0 筆。載入中與讀不到不算（照舊畫章頭） */
  protected readonly overdueEmpty = computed(
    () => !this.loading() && !this.failed() && this.invoices().length === 0,
  );
  /**
   * 依學生分組的時候（#2651 N-9）：逾期章、篩「逾期」「未繳清」—— 催繳與收款都是對一位學生（家長）。
   * 搜尋時不分組：找的是某一張。
   */
  protected readonly grouped = computed(
    () =>
      !this.searchQuery() &&
      (this.chapterMode() ||
        this.listFilter() === 'overdue' ||
        this.listFilter() === 'outstanding'),
  );

  protected readonly monthLabel = computed(() => {
    const month = this.sum()?.month.month;
    return month ? `${Number(month.slice(5, 7))} 月` : '';
  });
  /**
   * 本月開出的已收幾成。**唯一的前端除法**；本月沒開出（billed=0）不除。
   * 無條件捨去、上限 100：還沒收齊不准寫 100%（999／1,000 是 99%）；溢繳寫 100%（B）
   */
  protected readonly receivedPct = computed(() => {
    const month = this.sum()?.month;
    if (!month || month.billed <= 0) return null;
    return Math.min(100, Math.floor((month.received / month.billed) * 100));
  });
  /**
   * 色面那句話（A，h1）：講**目前待收**（#2621 C-01：本月應收在月初是 0，拿它當頭條會把有逾期的頁說成沒事）。
   * 由上往下第一個成立的就用。桌機在逗號後換行（line2），手機自然折行。待收與逾期都是後端加總，這裡只排字
   */
  protected readonly bandTitle = computed((): { line1: string; line2: string } => {
    const raw = this.summary();
    // A-0：還沒回來 —— 留一行高、不寫字（不退回頁名：頁名在殼的導覽列）
    if (raw === null) return { line1: '\u00a0', line2: '' };
    if (raw === 'error') return { line1: '待收金額沒有讀到。', line2: '' };
    if (this.neverBilled()) return { line1: '還沒有開過帳單。', line2: '' };
    // ≤ 0：只有負調整、淨收 0 的帳單會讓待收 < 0，不寫成「待收 NT$ -500」
    if (raw.outstanding <= 0) return { line1: '目前沒有待收的帳單。', line2: '' };
    const line1 = `目前待收 ${money(raw.outstanding)}，`;
    const late = raw.overdue.outstanding;
    if (late <= 0) return { line1, line2: '沒有逾期。' };
    if (late >= raw.outstanding) return { line1, line2: '全部已經逾期。' };
    return { line1, line2: `其中逾期 ${money(late)}。` };
  });
  /**
   * 色面副行（B）：本月**開出**的（開立日在台北本月，不是「12 月學費」—— X1），已收幾成。
   * 不寫「還差」（跟頭條的待收是兩個「欠多少」並排）、不寫已收金額；句後不接動作（開帳單在工具列）
   */
  protected readonly monthLine = computed(() => {
    const month = this.sum()?.month;
    if (!month || this.neverBilled()) return '';
    if (month.billed <= 0) {
      // 開帳入口搬家③：還沒開的月份多接「預計約」（預覽端點，跟頂欄分校）；0 或讀不到就不接
      const est = this.monthEstimate();
      return `${this.monthLabel()}還沒開出帳單${est ? `，預計約 ${money(est)}` : ''}`;
    }
    return `${this.monthLabel()}開出 ${money(month.billed)}，已收 ${this.receivedPct()}%`;
  });
  /**
   * 收著的三章（A6：逾期攤開，其餘摘要列、展開才抓）。三章共用一組狀態與載入函式，
   * 不寫三份；各章展開、分頁彼此獨立。
   */
  protected readonly chapters = signal<Record<ChapterKey, ChapterState>>({
    dueSoon: emptyChapter(),
    notDue: emptyChapter(),
    paid: emptyChapter(),
  });

  /**
   * 畫面上的章，順序照 A6：7 天內到期 → 8 天以上才到期 → 已繳清。**0 張也畫**（G1'／G3'：對照組不能消失，D3）；
   * 沒有彙總（還沒回來、讀不到）一章都不畫 —— 讀不到另有一列 G-x
   */
  protected readonly chapterList = computed(() => {
    const s = this.sum();
    if (!s) return [];
    const state = this.chapters();
    return [
      {
        key: 'dueSoon' as const,
        title: this.dueSoonLabel(),
        count: s.dueSoon.count,
        outstanding: s.dueSoon.outstanding as number | null,
        received: null as number | null,
        state: state.dueSoon,
      },
      {
        key: 'notDue' as const,
        // #2651：原本「未到期」跟「7 天內到期」語意重疊（7 天內也是未到期）
        title: this.notDueLabel(),
        count: s.notDue.count,
        outstanding: s.notDue.outstanding as number | null,
        received: null as number | null,
        state: state.notDue,
      },
      {
        key: 'paid' as const,
        title: '已繳清',
        // 繳清＋多退（整數相加，不是金額）
        count: s.byStatus.paid.count + s.byStatus.overrefunded.count,
        outstanding: null,
        // 「合計」＝**已繳清**帳單的淨收（後端加總；原名「累計收到」名不符實，部分繳收到的不在內）
        received: s.byStatus.paid.received as number | null,
        // 張數含多退、金額不含 —— 母體不同要寫出來（G3）
        overrefunded: s.byStatus.overrefunded.count,
        state: state.paid,
      },
    ].map((chapter) => ({ overrefunded: 0, ...chapter }));
  });
  protected readonly PAGE_SIZE = PAGE_SIZE;

  /**
   * #1732：畫面上出現的學生 → 未處理的連續請假天數（帳單頁名字旁的「連請 N 天」小標）。
   * 讀取時現算、只回有沒有＋天數，明細在學生檔案。失敗就不畫（提醒，不擋帳單頁）。
   */
  protected readonly streakDays = signal<ReadonlyMap<string, number>>(new Map());
  private readonly leaveStreaksService = inject(LeaveStreaksService);
  private readonly orgSettings = inject(OrgSettingsService);
  /**
   * #2991 第 11 列：逾期章頭寫「連請」從哪來（計畫席裁：章標題旁一行看得到的字，不只 aria-label）。
   * 只在逾期清單裡真的有「連請」時出現。ponytail: 其餘三章與篩選清單沒有章頭，「連請」只出現在那裡時不寫來源
   */
  protected readonly streakSource = computed(() => {
    const days = this.streakDays();
    if (!this.groups().some((g) => days.has(g.studentId))) return null;
    const n = this.orgSettings.settings()?.leaveWaiverDays;
    return n === undefined ? '連續請假提醒' : `連續請假滿 ${n} 個上課日標「連請」`;
  });
  private readonly visibleStudentIds = computed(() => {
    const ids = new Set(this.invoices().map((i) => i.studentId));
    for (const key of CHAPTER_KEYS) for (const i of this.chapters()[key].rows) ids.add(i.studentId);
    return [...ids].sort().join(',');
  });

  constructor() {
    toObservable(this.visibleStudentIds)
      .pipe(
        debounceTime(50),
        distinctUntilChanged(),
        switchMap((joined) => {
          const ids = joined ? joined.split(',') : [];
          // API 一次最多 100 個
          const batches = Array.from({ length: Math.ceil(ids.length / 100) }, (_, n) =>
            this.leaveStreaksService.flags(ids.slice(n * 100, n * 100 + 100)),
          );
          return batches.length === 0
            ? of([])
            : forkJoin(batches).pipe(
                map((all) => all.flatMap((res) => res.data)),
                catchError(() => of([])),
              );
        }),
        takeUntilDestroyed(),
      )
      .subscribe((flags) => {
        const days = new Map<string, number>();
        for (const f of flags) days.set(f.studentId, Math.max(days.get(f.studentId) ?? 0, f.days));
        this.streakDays.set(days);
      });

    this.campus = this.campusCtx.use();
    // 分校清單載到之前不發任何本頁請求（C2a）：不然存著的分校失效、或第一次進來沒存時，
    // 會先不帶分校打一輪全機構的數字、清單到了再被換分校重打。第一次有值是初次載入，之後是換分校（C3）
    let first = true;
    toObservable(
      // 讀 campus.id 不讀 campusCtx.id：常駐離開期間停在原值，不在背後清畫面（#3196）
      computed(() => (this.refData.campusesLoaded() ? (this.campus.id() ?? '') : undefined)),
    )
      .pipe(
        filter((id) => id !== undefined),
        distinctUntilChanged(),
        takeUntilDestroyed(),
      )
      .subscribe(() => {
        const initial = first;
        if (!first) this.clearForCampus();
        first = false;
        this.load();
        this.loadSummary();
        this.loadUninvoicedCount();
        // 工具列開帳鈕的 N 也跟頂欄分校（#2924 A2：對話框只開這間）
        this.loadPendingRuns();
        if (initial) this.openDeepLinkRun();
      });
    // 跨午夜（I）：「今天」變了，逾期、快到期、本月全都換了 —— 安靜重讀，不清畫面、不跑過場（#3416）
    toObservable(this.today)
      .pipe(skip(1), distinctUntilChanged(), takeUntilDestroyed())
      .subscribe(() => this.rereadAll({ quiet: true }));
  }

  /**
   * `?billingRun=` 深連結（#3034）：等分校清單載到（跟本頁其他請求同一拍）才開 —— 早開的話對話框拿到的
   * campusId 是空的、候選卻用頂欄分校算，列尾「補開 4 位」對上預覽「會開 6 張」
   */
  private openDeepLinkRun(): void {
    if (this.billingRun() === 'month') {
      const month = this.month();
      this.openBillingRun(month && /^\d{4}-\d{2}$/.test(month) ? { month } : {});
    }
    if (this.billingRun() === 'period') {
      this.openBillingRun({ mode: 'period', periodId: this.periodId() });
    }
  }

  /**
   * 換分校（C3）：所有區塊同一拍清回「還不知道」再各自重讀 —— 上一間的數字不能掛到新的回來之前。
   * 展開中的章收回去並清空
   */
  private clearForCampus(): void {
    this.summary.set(null);
    this.runCandidates.set(null);
    this.runsRequested = false;
    this.monthRunDue.set(null);
    this.periodRunsDue.set([]);
    this.monthEstimate.set(null);
    this.uninvoicedCount.set(null);
    this.reportedCount.set(null);
    this.overpaidCount.set(null);
    this.classSettleCount.set(0);
    this.overdueTally.set(null);
    this.groups.set([]);
    this.totalRecords.set(0);
    this.pageIndex.set(1);
    for (const key of CHAPTER_KEYS) this.chapterRequests[key].next(false);
    this.chapters.set({ dueSoon: emptyChapter(), notDue: emptyChapter(), paid: emptyChapter() });
  }

  /** 底部列分頁常駐（#3192）：被收進快取時 false——回前景重讀、按 / 找搜尋框都不接 */
  private tabActive = true;
  private campus!: CampusUse;

  onTabPause(): void {
    this.tabActive = false;
    this.campus.pause();
  }

  /**
   * 回來（#3192）：整頁**安靜**重讀——帳本與章節留在畫面上，不變淡、不出「載入中」，回應到了才換。
   * 離開期間頂欄真的換了分校：交給分校訂閱走換分校那條（清掉再讀）
   */
  onTabResume(): void {
    this.tabActive = true;
    if (!this.campus.resume()) this.rereadAll({ quiet: true });
  }

  /** 帳本可能被別人改了（跨午夜、回到前景）：整頁重讀，不清畫面、不閃骨架 */
  private rereadAll({ quiet = false }: { quiet?: boolean } = {}): void {
    this.refreshAll({ quiet });
    this.loadUninvoicedCount();
    this.loadPendingRuns();
  }

  /** 上次讀帳本的時間（I：回到前景超過 5 分鐘重讀 —— 另一台櫃台可能剛收了錢） */
  private lastReadAt = Date.now();
  private static readonly STALE_MS = 5 * 60_000;
  protected onVisibilityChange(): void {
    if (!this.tabActive || document.visibilityState !== 'visible') return;
    // 系統自己重讀：直接換資料、不跑過場（過場期間點擊會被吞，#3416）
    if (Date.now() - this.lastReadAt > PaymentsPage.STALE_MS) this.rereadAll({ quiet: true });
  }

  private readonly searchBox = viewChild<ElementRef<HTMLInputElement>>('searchBox');
  /** 桌機按 `/` 到搜尋框（收款第一步是找學生；同學生列表頁） */
  protected focusSearchOnSlash(event: KeyboardEvent): void {
    if (!this.tabActive || event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey)
      return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]'))
      return;
    const box = this.searchBox()?.nativeElement;
    if (!box) return;
    event.preventDefault();
    box.focus();
  }

  ngOnInit(): void {
    if (this.orgSettings.status() === 'unloaded') this.orgSettings.load();
    this.setupLoadPipeline();
    this.searchInput
      .pipe(
        debounceTime(300),
        // 對照目前生效的查詢（不是上一次輸入）：清除篩選會直接清掉 searchQuery，之後再打同一個字要送得出去
        filter((value) => value !== this.searchQuery()),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((value) => {
        this.searchQuery.set(value);
        this.reload();
      });
    const due = this.due();
    if (due === 'overdue' || due === 'outstanding' || due === 'dueSoon') this.listFilter.set(due);
    const invoiceId = this.invoice();
    if (invoiceId) {
      // 打開後把參數拿掉，重新整理不會再開一次（同家長頁的 `?open=`）
      void this.router.navigate([], {
        queryParams: { invoice: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
      this.service
        .get(invoiceId)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({ next: (res) => this.openDetail(res.data), error: () => {} });
    }
    // 第一輪請求等分校清單（建構子裡那條），這裡不發
  }

  /**
   * 摘要／各章／待開帳數都走 `switchMap`：頂欄快切分校時，慢的舊分校回應不能蓋掉新的
   * （畫面上頂欄顯示的是最新的分校，數字卻是上一間的，是最糟的騙法）。
   */
  private readonly summaryRequests = new Subject<void>();
  private readonly uninvoicedRequests = new Subject<void>();
  /** true＝抓這一章；false＝丟掉還在路上的那支（換分校收回去時，舊分校晚到的章不能套上） */
  private readonly chapterRequests: Record<ChapterKey, Subject<boolean>> = {
    dueSoon: new Subject<boolean>(),
    notDue: new Subject<boolean>(),
    paid: new Subject<boolean>(),
  };

  protected loadSummary(): void {
    this.lastReadAt = Date.now();
    this.summaryRequests.next();
    this.reportedRequests.next();
    this.overpaidRequests.next();
  }

  private patchChapter(key: ChapterKey, patch: Partial<ChapterState>): void {
    this.chapters.update((all) => ({ ...all, [key]: { ...all[key], ...patch } }));
  }

  /**
   * `<details name>` 的 toggle（#1705）：使用者點開、或瀏覽器因為同組互斥把它收起來，都走這裡。
   * 跟狀態一樣就不動 —— `[open]` 綁定自己寫回去的那一次也會發 toggle，不能因此重抓。
   */
  protected onChapterToggle(key: ChapterKey, open: boolean): void {
    if (this.chapters()[key].open === open) return;
    this.patchChapter(key, { open });
    if (open) this.loadChapter(key);
  }

  /** 逾期章的分頁（章節模式下 `invoices()` 就是逾期那張清單） */
  protected onChapterPage(page: number): void {
    this.pageIndex.set(page);
    this.load();
  }

  protected onChapterPageOf(key: ChapterKey, page: number): void {
    this.patchChapter(key, { page });
    this.loadChapter(key);
  }

  /**
   * 某一章展開後的列。到期兩章是 `dueState`（後端互斥章篩選）；已繳清章第 1 頁前面接全部多退
   * （通常寥寥幾張、`pageSize` 取上限）、後面才是繳清的分頁，分頁器只數繳清的 ——
   * 列表一次只收一個 `status`，所以是兩支請求。多退只在第 1 頁出現，翻頁不重複。
   */
  /** `rows`：帳本變動後的重抓，那一列淡入、淡出或就地更新（#1641 5b）；展開、換頁不帶 */
  protected loadChapter(
    key: ChapterKey,
    { rows = false, quiet = false }: { rows?: boolean; quiet?: boolean } = {},
  ): void {
    if (rows) this.chapterReloadRows.add(key);
    else this.chapterReloadRows.delete(key);
    if (quiet) this.chapterPlain.add(key);
    else this.chapterPlain.delete(key);
    this.patchChapter(key, quiet ? { failed: false } : { loading: true, failed: false });
    this.chapterRequests[key].next(true);
  }

  private chapterRequest(key: ChapterKey) {
    const page = this.chapters()[key].page;
    const campusId = this.campusId();
    return key === 'paid'
      ? forkJoin([
          this.service.list({ status: 'paid', campusId, page, pageSize: PAGE_SIZE }),
          page === 1 && (this.sum()?.byStatus.overrefunded.count ?? 1) > 0
            ? this.service.list({ status: 'overrefunded', campusId, page: 1, pageSize: 200 })
            : of(null),
        ])
      : forkJoin([
          this.service.list({ dueState: key, campusId, page, pageSize: PAGE_SIZE }),
          of(null),
        ]);
  }

  /** 姓名旁的年級（A6「林沛晴 · 國三」）。API 沒給或不認得就不顯示，不顯示原始代碼 */
  protected gradeLabel(grade: string | null | undefined): string | null {
    return grade ? (GRADE_LEVEL_LABELS[grade as GradeLevel] ?? null) : null;
  }

  /** 章裡每列的「到期」那一欄文字 */
  protected dueText(invoice: Invoice): string {
    if (invoice.status === 'void') return '已作廢';
    if (invoice.status === 'overrefunded') return '多退';
    if (invoice.status === 'paid') {
      const on = lastPaidOn(invoice);
      const over = overpaid(invoice);
      return (
        (on ? `${on} 繳清` : '已繳清') +
        (over > 0 ? ` · 溢繳 ${over.toLocaleString('en-US')} 元` : '')
      );
    }
    const late = daysOverdue(invoice, this.today());
    if (late > 0) return `逾期 ${late} 天`;
    // 行政的說法；它在「8 天以上才到期」章裡，字要看得出不是 8 天以上
    if (!invoice.dueDate) return '還沒設到期日';
    const left = daysUntilDue(invoice, this.today());
    const soon = this.sum()?.dueSoon.days;
    if (soon !== undefined && left <= soon) return left === 0 ? '今天到期' : `${left} 天後到期`;
    return `${+invoice.dueDate.slice(5, 7)}/${+invoice.dueDate.slice(8, 10)} 到期`;
  }

  /** 章裡每列右邊的金額：待收是還欠多少；繳清、作廢是帳單金額；多退是退多少 */
  protected chapterAmount(invoice: Invoice): number {
    if (invoice.status === 'overrefunded') return overRefunded(invoice);
    if (invoice.status === 'paid' || invoice.status === 'void') return invoice.total;
    return outstanding(invoice);
  }

  /** 做了任何會改變帳本的事之後：列表、彙總、（展開中的）已繳清章都要重抓 */
  /** `quiet`：回到分頁（#3192）——不設讀取中，畫面不變淡 */
  private refreshAll({ quiet = false }: { quiet?: boolean } = {}): void {
    this.load({ rows: true, quiet });
    this.loadSummary();
    this.reloadOpenChapters({ rows: true, quiet });
  }

  private reloadOpenChapters(options: { rows?: boolean; quiet?: boolean } = {}): void {
    for (const key of CHAPTER_KEYS) {
      if (this.chapters()[key].open) this.loadChapter(key, options);
    }
  }

  private loadUninvoicedCount(): void {
    this.uninvoicedRequests.next();
  }

  protected openClassSettle(): void {
    void this.router.navigateByUrl(RoutesCatalog.ADMIN_CLASS_SETTLE.absolutePath);
  }

  protected openOverpaid(): void {
    this.dialogService
      .open(OverpaidDialogComponent, {
        width: 'var(--dlg-w-lg)',
        modal: true,
        showHeader: false,
        appendTo: this.overlayContainer || 'body',
      })
      ?.onClose.subscribe((result: OverpaidDialogResult | undefined) => {
        // 退了或決定不退：帳單列表、彙總與這個數字都變了
        if (result?.changed) this.refreshAll();
        this.overpaidRequests.next();
      });
  }

  protected openUninvoiced(): void {
    const ref = this.dialogService.open(UninvoicedDialogComponent, {
      width: 'var(--dlg-w-lg)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
    });

    ref?.onClose.subscribe((result: { issued: number } | undefined) => {
      if (!result) return;
      // 開了帳單 → 帳單列表與待開帳數字都變了
      this.refreshAll();
      this.loadUninvoicedCount();
      this.messageService.add({
        severity: 'success',
        summary: '已開帳單',
        detail: `開了 ${result.issued} 張`,
      });
    });
  }

  /**
   * 匯出面板的位置：桌機貼著匯出鈕往下開、靠右對齊；手機交給 CSS 當底部面板。
   * ponytail: 第三份（reports、parent meals 各一份同樣的幾行）；再多一處就抽到 shared
   */
  protected placeExport(event: Event, trigger: HTMLElement): void {
    const popover = event.target as HTMLElement;
    if ((event as ToggleEvent).newState !== 'open') return;
    if (matchMedia('(max-width: 860px)').matches) {
      popover.removeAttribute('style');
      return;
    }
    const box = trigger.getBoundingClientRect();
    Object.assign(popover.style, {
      position: 'fixed',
      left: `${Math.max(16, box.right - popover.offsetWidth)}px`,
      top: `${box.bottom + 8}px`,
    });
  }

  protected loadExportCounts(event?: Event): void {
    if (event && (event as ToggleEvent).newState !== 'open') return;
    this.exportCountMonth.next(this.exportMonth());
  }

  private exportQuery(month: string, scope: ExportScope, page: number, pageSize: number) {
    return {
      // 「只有逾期」不分月份（#2444）：月底拿催收名單，6～10 月開立、現在逾期的都要在裡面
      issuedMonth: scope === 'overdue' ? undefined : month,
      overdue: scope === 'overdue' || undefined,
      outstanding: scope === 'outstanding' || undefined,
      campusId: this.campusId(),
      page,
      pageSize,
    };
  }

  protected async exportInvoices(popover: HTMLElement): Promise<void> {
    const month = this.exportMonth();
    if (this.exporting() || !/^\d{4}-\d{2}$/.test(month)) return;
    this.exporting.set(true);
    try {
      const scope = this.exportScope();
      const rows: Invoice[] = [];
      // 一頁最多 200 筆；用 meta.total 判斷收完了沒
      for (let page = 1; ; page++) {
        const res = await firstValueFrom(
          this.service.list(this.exportQuery(month, scope, page, 200)),
        );
        rows.push(...res.data);
        if (res.data.length === 0 || rows.length >= res.meta.total) break;
      }
      if (rows.length === 0) {
        this.messageService.add({
          severity: 'info',
          summary: '沒有可匯出的帳單',
          detail: `${month} 沒有符合的帳單`,
        });
        return;
      }
      const XLSX = await import('xlsx');
      const sheet = XLSX.utils.json_to_sheet(
        rows.map((row) => invoiceExportRow(row, this.today())),
      );
      XLSX.utils.sheet_add_aoa(sheet, [[TAIPEI_TIME_NOTE]], { origin: -1 });
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, sheet, '帳單');
      const name =
        scope === 'overdue'
          ? `帳單_${EXPORT_SCOPE_LABELS.overdue}_${this.today()}`
          : `帳單_${month}${scope === 'all' ? '' : `_${EXPORT_SCOPE_LABELS[scope]}`}`;
      XLSX.writeFile(book, `${name}.xlsx`);
      leaveOverlay(popover);
      this.messageService.add({
        severity: 'success',
        summary: '已匯出',
        detail: `${rows.length} 張帳單（Excel）`,
      });
    } catch (err) {
      // 舊分頁要不到 xlsx 的 chunk（#1718）：亮新版提示條，不說「匯出失敗、請稍後再試」（再試也一樣）
      if (this.version.recoverFromImportFailure(err)) return;
      this.messageService.add({ severity: 'error', summary: '匯出失敗', detail: '請稍後再試' });
    } finally {
      this.exporting.set(false);
    }
  }

  /**
   * 手機（≤640）搜尋那一行的「⋯」（#3156 盤點表：手動開一張、匯出、操作紀錄折）。桌機這三顆攤在工具列，
   * 選單只在手機有入口；字寫全名（工具列手機短字「紀錄」，選單寫「操作紀錄」）
   */
  protected readonly pageMenuItems: MenuItem[] = [
    { label: '手動開一張', icon: 'pi pi-plus', command: () => this.openCreateDialog() },
    { label: '匯出', icon: 'pi pi-download', command: () => this.openExport() },
    {
      label: '退費紀錄',
      icon: 'pi pi-replay',
      command: () => this.openRefundLog(),
    },
    ...(this.canViewAuditLog
      ? [{ label: '操作紀錄', icon: 'pi pi-clock', command: () => this.openAuditLog() }]
      : []),
  ];
  private readonly exportPopover = viewChild<ElementRef<HTMLElement>>('exportPopover');
  /** 從選單開匯出面板（工具列那顆走 popovertarget）；手機是底部面板，`placeExport` 不定位 */
  protected openExport(): void {
    this.exportPopover()?.nativeElement.showPopover();
  }

  /** 退費紀錄（#3560）：另一頁，手機從 ⋯ 進（桌機是工具列那顆連結） */
  protected openRefundLog(): void {
    void this.router.navigateByUrl('/admin/payments/refunds');
  }

  protected openAuditLog(): void {
    this.dialogService.open(AuditLogDialogComponent, {
      // A6 操作紀錄是 .acset.fdlg（寬 520）
      width: '520px',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        resourceTypes: ['invoice', 'payment_record'],
      },
    });
  }

  private get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  /** `rows`：帳本變動後的重抓，那一列淡入、淡出或就地更新（#1641 5b）；篩選、換頁不帶 */
  protected load({ rows = false, quiet = false }: { rows?: boolean; quiet?: boolean } = {}): void {
    this.reloadRows = rows;
    this.reloadPlain = quiet;
    if (!quiet) this.loading.set(true);
    this.failed.set(false);
    this.loadRequests.next();
  }

  private setupLoadPipeline(): void {
    this.summaryRequests
      .pipe(
        switchMap(() =>
          // combineLatest 不是 forkJoin：兩支都發第一筆就畫（HTTP 只發一筆，等同 forkJoin 但不等 complete）
          combineLatest({
            sum: this.service.summary({ campusId: this.campusId() }).pipe(
              // 讀不到 ≠ 還沒回來（K）：'error' 讓色面說「沒有讀到」，不是空著或說成沒有
              catchError(() => of('error' as const)),
            ),
            // 本月預覽（帶頂欄分校）一支算兩件：B2「預計約」、待辦「還有帳單沒開」
            month: this.billingRuns
              .preview({ periodMonth: this.today().slice(0, 7) }, this.campusId())
              .pipe(catchError(() => of(null))),
            // 期繳待開單（④）：同一拍到、換分校同一拍清；讀不到就不列（不是「沒有待辦」的保證）
            periods: this.billingPeriods.upcomingUnbilled({ campusId: this.campusId() }).pipe(
              map((res) => res.data),
              catchError(() => of([] as UpcomingUnbilledPeriod[])),
            ),
          }),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ sum, month, periods }) => {
        this.periodRunsDue.set(periods);
        this.monthEstimate.set(month ? month.tuitionTotal + month.mealTotal : null);
        // 這間分校這個月的開帳還沒跑過（只認開帳開出的單，手動的不算）而且有要開的 → 待辦一行
        this.monthRunDue.set(
          month && month.invoicesAlreadyOpened === 0 && hasPending(month)
            ? this.today().slice(0, 7)
            : null,
        );
        this.summary.set(sum);
      });

    this.uninvoicedRequests
      .pipe(
        switchMap(() =>
          this.enrollmentsService
            .list({
              hasInvoice: false,
              status: 'active',
              includeEnded: true,
              campusId: this.campusId(),
              pageSize: 100,
            })
            .pipe(
              map((res) => ({
                n: res.meta.total as number | 'error',
                // A12：要判斷是不是全是月繳才拿 100 筆；超過 100 筆沒看全，不合併
                allMonthly:
                  res.meta.total <= res.data.length &&
                  res.data.every((e) => e.billingMode === 'monthly'),
              })),
              catchError(() => of({ n: 'error' as const, allMonthly: false })),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ n, allMonthly }) => {
        this.uninvoicedAllMonthly.set(allMonthly);
        this.uninvoicedCount.set(n);
      });

    this.reportedRequests
      .pipe(
        switchMap(() =>
          this.service.countReported(this.campusId()).pipe(
            map((n) => n as number | 'error'),
            catchError(() => of('error' as const)),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((n) => this.reportedCount.set(n));

    this.overpaidRequests
      .pipe(
        switchMap(() =>
          this.service.overpaidQueue(this.campusId()).pipe(
            map((rows) => rows.length),
            catchError(() => of(null)),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((n) => this.overpaidCount.set(n));

    // 跟待退清單同一拍重讀：退了餐費、改了帳單，名單也會變
    this.overpaidRequests
      .pipe(
        switchMap(() =>
          this.classSettlements.list({ campusId: this.campusId() }).pipe(
            map((rows) => new Set(rows.filter(needsWork).map((r) => r.classId)).size),
            catchError(() => of(0)),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((n) => this.classSettleCount.set(n));

    for (const key of CHAPTER_KEYS) {
      this.chapterRequests[key]
        .pipe(
          switchMap((go) =>
            (go ? this.chapterRequest(key) : EMPTY).pipe(
              catchError(() => {
                this.patchChapter(key, { rows: [], failed: true, loading: false });
                return EMPTY;
              }),
            ),
          ),
          takeUntilDestroyed(this.destroyRef),
        )
        .subscribe(([main, over]) => {
          const apply = () =>
            this.patchChapter(key, {
              rows: [...(over?.data ?? []), ...main.data],
              total: main.meta.total,
              loading: false,
            });
          const reloadRows = this.chapterReloadRows.delete(key);
          // 沒有舊內容（第一次、或上次失敗）：骨架換列表，高度由 appHeightFollow 滑開，不需要 VT 換場（#1853）
          // 切回分頁的安靜重抓也直接套（#3408）
          if (this.chapterPlain.has(key) || this.chapters()[key].rows.length === 0) apply();
          // 舊內容（變淡中）平滑換成新資料（#1641 5b）
          else this.viewTransition(apply, { rows: reloadRows });
        });
    }

    this.loadRequests
      .pipe(
        switchMap(() => {
          const query = {
            search: this.searchQuery() || undefined,
            outstanding: this.listFilter() === 'outstanding' || undefined,
            reported: this.listFilter() === 'reported' || undefined,
            // 章節模式下這張表就是逾期章
            overdue: this.listFilter() === 'overdue' || this.chapterMode() || undefined,
            // 同一個閉區間，判準在後端 `dueStateOn`；前端不再帶天數
            dueState: this.listFilter() === 'dueSoon' ? ('dueSoon' as const) : undefined,
            status: this.filterStatus(),
            campusId: this.campusId(),
            page: this.pageIndex(),
            pageSize: PAGE_SIZE,
          };
          // 逾期／未繳清依學生分組（#2651 N-9）：催繳與收款的單位是學生，分頁單位跟著是學生
          const request = this.grouped()
            ? this.service.listByStudent(query).pipe(
                map((res) => ({
                  groups: res.data,
                  total: res.meta.total,
                  tally: {
                    students: res.meta.total,
                    invoices: res.meta.invoiceCount,
                    outstanding: res.meta.outstanding,
                  } as OverdueTally | null,
                })),
              )
            : this.service.list(query).pipe(
                map((res) => ({
                  // 未分組＝一張一組，模板只走一條路
                  groups: res.data.map((invoice) => singleGroup(invoice)),
                  total: res.meta.total,
                  tally: null as OverdueTally | null,
                })),
              );
          return (
            request
              // catchError 必須在內層：外層的 error 會終止整條管線，一次失敗就讓這頁再也載不了
              .pipe(
                catchError(() => {
                  this.groups.set([]);
                  this.overdueTally.set(null);
                  this.totalRecords.set(0);
                  this.failed.set(true);
                  this.loading.set(false);
                  return EMPTY;
                }),
              )
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        // 舊內容（變淡中）平滑換成新資料（#1641 5b）
        const apply = () => {
          this.groups.set(res.groups);
          this.totalRecords.set(res.total);
          this.overdueTally.set(this.chapterMode() ? res.tally : null);
          this.loading.set(false);
          this.restoreFocus();
        };
        if (this.reloadPlain) apply();
        else this.viewTransition(apply, { rows: this.reloadRows });
        this.reloadRows = false;
      });
  }

  /** 任何篩選變動都要回到第 1 頁 —— 留在第 3 頁換條件會看到空白而不是結果 */
  private reload(): void {
    this.pageIndex.set(1);
    this.load();
  }

  private filterStatus(): InvoiceStatus | undefined {
    const f = this.listFilter();
    return f === 'paid' || f === 'void' ? f : undefined;
  }

  /** 篩選一律打後端 —— 狀態是推導值，前端篩只篩得到當頁 */
  protected setFilter(value: ListFilter): void {
    this.listFilter.set(value);
    this.reload();
  }

  protected onSearchChange(value: string): void {
    this.searchInput.next(value.trim());
  }

  /** 頁面上的「清除篩選」：搜尋一起清。sheet 的「清除」只清條件（app-filter-bar 自己的草稿清除，計畫席 11-03） */
  protected clearFilters(): void {
    this.searchQuery.set('');
    this.setFilter('all');
  }

  protected isOverdue(invoice: Invoice): boolean {
    return isOverdue(invoice, this.today());
  }

  /**
   * 收款後焦點回到觸發的鈕（J1）；那一列已經不在（收清了離開逾期章）就回逾期章的 h2。
   * 等重讀的列表套上之後才做，不然鈕還在、焦點落到一顆馬上要消失的鈕上
   */
  private pendingFocus: HTMLElement | null = null;
  private readonly overdueHeading = viewChild<ElementRef<HTMLElement>>('overdueHeading');
  private restoreFocus(): void {
    const el = this.pendingFocus;
    if (!el) return;
    this.pendingFocus = null;
    setTimeout(() => (el.isConnected ? el : this.overdueHeading()?.nativeElement)?.focus());
  }
  private rememberFocus(): HTMLElement | null {
    return document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }

  /** 學生一列的〔收 N 張〕（#2651 N-9）：這位學生這幾張一次收。收到錢就整頁重抓 */
  protected collectGroup(group: InvoiceStudentGroup): void {
    const trigger = this.rememberFocus();
    const ref = this.dialogService.open(BatchPaymentDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { invoices: group.invoices },
    });
    ref?.onClose.subscribe((paid: boolean | undefined) => {
      if (!paid) return;
      this.pendingFocus = trigger;
      this.refreshAll();
    });
  }

  /** 學生一列的摘要：「20 張 · 逾期最久 149 天」；組裡沒有逾期的不寫天數 */
  protected groupLine(group: InvoiceStudentGroup): string {
    const late = Math.max(0, ...group.invoices.map((i) => daysOverdue(i, this.today())));
    return late > 0 ? `${group.count} 張 · 逾期最久 ${late} 天` : `${group.count} 張`;
  }

  /** 學生一列裡有幾張家長回報已轉帳、等確認（R5-7）；0 不畫 */
  protected groupReported(group: InvoiceStudentGroup): number {
    return group.invoices.filter((i) => i.parentReport).length;
  }

  /** 學生一列有逾期的才寫上次聯絡、給〔聯絡家長〕（同單張列的口徑，#2651 N-10） */
  protected groupOverdue(group: InvoiceStudentGroup): boolean {
    return group.invoices.some((i) => isOverdue(i, this.today()));
  }

  /** 列上「收款」：直接開收款表單（不必先開帳單詳情）。收完整頁重抓 */
  protected collect(invoice: Invoice): void {
    const trigger = this.rememberFocus();
    const ref = this.dialogService.open(PaymentFormDialogComponent, {
      header: '記錄收款',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { invoice, kind: 'payment' },
    });
    ref?.onClose.subscribe((updated: Invoice | undefined) => {
      if (!updated) return;
      this.pendingFocus = trigger;
      this.refreshAll();
    });
  }

  /**
   * 逾期列的「還沒聯絡／今天聯絡過／N 天前聯絡」（#2651 N-10）。天數用台北日期相減，
   * 不用毫秒差 —— 昨晚 23:50 打的，今早 8 點看要是「1 天前」不是「今天」
   */
  protected contactLine(row: { lastContactAt?: string | null }): string {
    const days = row.lastContactAt ? daysSinceContact(row.lastContactAt, this.today()) : null;
    if (days === null) return '還沒聯絡';
    return days === 0 ? '今天聯絡過' : `${days} 天前聯絡`;
  }

  /** 列上「聯絡家長」（#3596）：開小視窗，它自己查這位學生全部沒繳的；要看某一張再開詳情 */
  protected openContact(row: { studentId: string; studentName: string | null }): void {
    const data: ContactParentDialogData = {
      studentId: row.studentId,
      studentName: row.studentName,
      onContacted: (studentId, at) => this.markContacted(studentId, at),
    };
    this.dialogService
      .open(ContactParentDialogComponent, {
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: this.overlayContainer || 'body',
        data,
      })
      ?.onClose.subscribe((result: ContactParentDialogResult) => {
        if (result && result !== 'leave') this.openDetail(result);
      });
  }

  protected openDetail(invoice: Invoice): void {
    const ref = this.dialogService.open(InvoiceDetailDialogComponent, {
      width: 'var(--dlg-w-lg)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        invoice,
        onContacted: (studentId: string, at: string) => this.markContacted(studentId, at),
      },
    });

    ref?.onClose.subscribe((updated: Invoice | undefined) => {
      // 只有真的動過才重新取數 —— 純瀏覽關掉不該讓整張表閃一次
      if (updated) this.refreshAll();
    });
  }

  /**
   * 小視窗「記下已聯絡」成功的那一刻，列上就換成「今天聯絡過」（#3219）—— 不等關窗後整頁重讀。
   * 聯絡記在學生身上，所以這位學生的每一列都換
   */
  private markContacted(studentId: string, lastContactAt: string): void {
    const patch = <T extends { studentId: string }>(rows: readonly T[]): T[] =>
      rows.map((row) => (row.studentId === studentId ? { ...row, lastContactAt } : row));
    this.groups.update((groups) =>
      patch(groups).map((group) => ({ ...group, invoices: patch(group.invoices) })),
    );
    for (const key of CHAPTER_KEYS) {
      this.patchChapter(key, { rows: patch(this.chapters()[key].rows) });
    }
  }

  /**
   * 對話框「要開哪一筆」清單（這個月與前兩個月＋ 45 天內的期）裡還有要開的那幾筆的名字，最早到期的在前（#3013）。
   * 讀不到是 null。跟頂欄分校（#2924 A2：對話框只開這間）：換分校先清成 null 再重讀，
   * 舊的請求取消 —— 慢回來的上一間不能蓋掉這一間（#2962 第 19 列）
   */
  protected readonly runCandidates = signal<readonly RunCandidate[] | 'error' | null>(null);
  protected readonly pendingRunNames = computed(() => {
    const all = this.runCandidates();
    return Array.isArray(all)
      ? byDue(all.filter((c) => hasPending(c.preview))).map((c) => c.name)
      : null;
  });
  /**
   * 工具列鈕、空狀態鈕（#3013：跟對話框同一份候選；#3023，擁有者 12-12：手機桌機同一個做法）：
   * 只一筆「開 12 月的帳單」／「開〔期名〕的帳單」，其他一律「開帳單」
   */
  protected readonly runTitle = computed(() => runButtonLabel(this.pendingRunNames() ?? []));
  /** 工具列鈕的數字徽章：兩筆以上要開才有（#3023） */
  protected readonly pendingRunCount = computed(() => {
    const n = this.pendingRunNames()?.length ?? 0;
    return n > 1 ? n : null;
  });
  /**
   * 待辦「12 月已進入繳費期間，還有帳單沒開」：還沒開的那個月（`yyyy-MM`），開過或不用開是 null。
   * 說「還有」不說「還沒開」（#3218）：報名首張、手動開的不算開過，但色面的「12 月開出 NT$ X」算 ——
   * 寫「帳單還沒開」兩句會打架。
   * **跟頂欄分校**（計畫席 12-07 裁定，同儀表板）：跟彙總一起讀（`setupLoadPipeline`）、換分校同一拍清掉；
   * 對話框本身照舊按權限範圍開整批
   */
  protected readonly monthRunDue = signal<string | null>(null);
  protected readonly monthRunLine = computed(() => {
    const m = this.monthRunDue();
    if (!m) return '';
    const line = `${Number(m.slice(5, 7))} 月已進入繳費期間，還有帳單沒開`;
    return this.uninvoicedInMonthRun()
      ? `${line}（含 ${this.uninvoicedCount()} 筆還沒開過帳單的報名）`
      : line;
  });
  /**
   * 待辦「每期一行」（開帳入口搬家④）：開始前 N 天起到開帳跑過為止（含已結束還沒開的）。
   * 跟頂欄分校，同 `monthRunDue`
   */
  protected readonly periodRunsDue = signal<UpcomingUnbilledPeriod[]>([]);
  protected readonly periodRunLine = periodRunLine;
  private readonly billingRuns = inject(BillingRunsService);
  private readonly billingPeriods = inject(BillingPeriodsService);
  private pendingRunsSub?: Subscription;
  /** 這個分校的開帳試算讀過（或正在讀）沒有 */
  private runsRequested = false;
  private loadPendingRuns(forDialog = false): void {
    this.pendingRunsSub?.unsubscribe();
    // 手機（≤640）沒有開帳鈕（#3156），試算等到真的開對話框才讀（#3220）
    if (!forDialog && !this.runsRequested && globalThis.matchMedia?.('(max-width: 640px)').matches)
      return;
    this.runsRequested = true;
    const today = this.today();
    // 同對話框的候選（runChoices）；期讀不到就只數月。整份連預覽傳進對話框，打開就畫得出（#3017）
    this.pendingRunsSub = this.billingPeriods
      .list()
      .pipe(
        catchError(() => of({ data: [] })),
        switchMap((res) => {
          const choices = runChoices(res.data, today);
          return forkJoin(
            choices.map((c) => this.billingRuns.preview(c.input, this.campusId())),
          ).pipe(map((previews) => choices.map((c, i) => ({ ...c, preview: previews[i]! }))));
        }),
      )
      .subscribe({
        next: (all) => this.candidatesReady(all),
        error: () => this.candidatesReady('error'),
      });
  }

  private candidatesReady(all: readonly RunCandidate[] | 'error'): void {
    this.runCandidates.set(all);
  }

  /**
   * 候選整份（signal）傳進去（#3023）：還在讀（剛進頁就 `?billingRun=`、剛換分校）對話框照開、整塊骨架，
   * 讀到同一拍整份換上；對話框不自己再問一次（#3017）
   */
  protected openBillingRun(data: BillingRunDialogData = {}): void {
    if (!this.runsRequested) this.loadPendingRuns(true);
    const ref = this.dialogService.open(BillingRunDialogComponent, {
      data: {
        ...data,
        campusId: this.campusId(),
        campusName: this.campusCtx.name() ?? undefined,
        candidates: this.runCandidates.asReadonly(),
      } satisfies BillingRunDialogData,
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
    });
    ref?.onClose.subscribe((ran: boolean | undefined) => {
      if (!ran) return;
      this.refreshAll();
      this.loadPendingRuns();
    });
  }

  protected openCreateDialog(): void {
    const ref = this.dialogService.open(InvoiceFormDialogComponent, {
      width: 'var(--dlg-w-lg)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
    });

    ref?.onClose.subscribe((created: Invoice | undefined) => {
      if (!created) return;
      this.reload();
      this.loadSummary();
      this.reloadOpenChapters();
      // 開完帳最常見的下一步就是收錢（新生報名當場繳定金）。原本要關掉這個 dialog、
      // 回列表、再把剛開的那張找出來點進去 —— 三個動作換一件本來就連著的事。
      this.openDetail(created);
    });
  }
}

const money = (n: number) => `NT$ ${n.toLocaleString('en-US')}`;
