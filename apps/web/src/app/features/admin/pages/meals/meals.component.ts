import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import {
  Component,
  type ElementRef,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import {
  Observable,
  Subject,
  catchError,
  filter,
  firstValueFrom,
  map,
  of,
  switchMap,
  tap,
} from 'rxjs';
import { addDays, addMonths, endOfMonth, format, parseISO, subDays } from 'date-fns';

import { ButtonModule } from 'primeng/button';
import { TooltipModule } from 'primeng/tooltip';
import { MessageService, type MenuItem } from 'primeng/api';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import { DialogService } from 'primeng/dynamicdialog';

import type { RouteObj } from '@core/smart-enums/routes-catalog';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import {
  MealsService,
  MEAL_BATCH_MAX_ROWS,
  type MealRosterRow,
  type MealSummary,
} from '@core/meals.service';
import type { Student } from '@core/students.service';
import { SessionsService } from '@core/sessions.service';
import { OverlayContainerService } from '@core/overlay-container.service';

import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';

import {
  aggregateMonth,
  aggregateStudentMonths,
  type MonthDayRow,
  changedCount,
  chapterOrdered,
  dayLabel,
  draftSnapshot,
  draftTotals,
  mealRangeCsv,
  monthDay,
  draftToBatchRows,
  isEditable,
  mealTables,
  mealDayChapters,
  monthLabel,
  rosterToDraft,
  unhandledCount,
  weekdayLabel,
  type MealDraftRow,
} from './meals.util';
import { SystemClockService } from '@core/system-clock.service';
import { CampusContextService } from '@core/campus-context.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { extractErrorMessage } from '@shared/utils/api-error.util';
import { MealDateDialogComponent } from './meal-date-dialog/meal-date-dialog.component';
import {
  FilterBarComponent,
  type FilterBarChange,
  type FilterBarField,
} from '@shared/components/filter-bar/filter-bar.component';
import { StudentAutocompleteComponent } from '@shared/components/student-autocomplete/student-autocomplete.component';
import { StudentsService } from '@core/students.service';
import { DatePickerModule } from 'primeng/datepicker';
import { currentSemester, rangeLabel } from '../grades/overview/student-view/semester.util';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { CampusScopeLineComponent } from '@shared/components/campus-scope-line/campus-scope-line.component';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

/** 區間模式的每頁筆數。後端 pageSize 上限 100 */
const RANGE_PAGE_SIZE = 50;
/** 匯出逐頁撈：後端 pageSize 上限 */
const EXPORT_PAGE_SIZE = 100;

const SESSION_PAGE_SIZE = 500;

type Mode = 'day' | 'month' | 'range' | 'student';
type StudentPeriod = 'semester' | 'month' | 'last-month' | '30' | 'custom';
/** 查學生的期間（#3118）：同區間查詢那組，這學期在前（預設） */
const STUDENT_PERIODS: { label: string; value: StudentPeriod }[] = [
  { label: '這學期', value: 'semester' },
  { label: '這個月', value: 'month' },
  { label: '上個月', value: 'last-month' },
  { label: '最近 30 天', value: '30' },
  { label: '自訂', value: 'custom' },
];
const RECENT_KEY = 'clessia.meals.recent-students';

/** 查學生的「最近看過」：壞掉或沒有就是空的 */
function readRecent(): { id: string; name: string }[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(v)
      ? v.filter((x) => typeof x?.id === 'string' && typeof x?.name === 'string').slice(0, 3)
      : [];
  } catch {
    return [];
  }
}

/** 逐頁撈到滿：一頁不滿、或已撈到 `meta.total` 就停（餐記錄與課表共用，月份再大也不漏） */
async function fetchAllPages<T>(
  pageSize: number,
  fetch: (page: number) => Observable<{ data: T[]; meta: { total: number } }>,
): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; ; page++) {
    const res = await firstValueFrom(fetch(page));
    all.push(...res.data);
    if (res.data.length < pageSize || all.length >= res.meta.total) return all;
  }
}

/**
 * 餐費管理 —— 見 kb/wiki/rules/meal-rules.md 與 kb/wiki/specs/admin/finance/meals.md。
 *
 * **每日名單勾選，不是逐筆記帳。** 課表產生候選名單（今天有課的學生），
 * 學生的 `mealDefault` 決定誰預設勾起，行政確認後寫成 `meal_records`。
 *
 * **「收不收費」是人工開關不是規則**（規則 3）：「便當已經送到了才請假」那種狀況
 * 是人工裁量 —— 這裡**沒有任何自動化的截止時間邏輯**，只有一個行政可以翻的開關。
 *
 * **三個分頁，只有每日名單能編輯**（#3085：每日名單是落地頁，開在今天）。單日回的是「課表候選 + 既有記錄」；區間模式
 * 只回**實際存在的餐記錄**，`classNames` 是空的、`mealDefault` 是 false ——
 * 後端刻意的不對稱（要知道三個月前某天誰「應該」訂餐得把當天課表重推一次）。
 * 而且 `POST /batch` 吃的是**單一 date**，跨天的修改沒有對應的端點。
 * 所以區間是**唯讀檢視**：欄位全部 disabled，沒有確認按鈕。
 *
 * **已結算的列鎖住。** 結算後改收費會讓已開出的帳單金額對不上；要改得走帳單作廢
 * （item 刪除 → FK SET NULL 自動解除標記）或下期 adjustment。後端也擋，
 * 而且會回 `lockedStudentIds` —— 那個要顯示出來，行政才知道哪幾筆沒改到。
 */
@Component({
  selector: 'app-admin-meals',
  standalone: true,
  imports: [
    CampusScopeLineComponent,
    TextSwapDirective,
    SkeletonComponent,
    PageOpenComponent,
    DecimalPipe,
    RouterLink,
    FormsModule,
    ButtonModule,
    TooltipModule,
    EmptyStateComponent,
    FilterBarComponent,
    PopupMenuComponent,
    StudentAutocompleteComponent,
    DatePickerModule,
  ],
  templateUrl: './meals.component.html',
})
export class MealsComponent {
  readonly page = input.required<RouteObj>();

  private readonly clock = inject(SystemClockService);
  private readonly campusCtx = inject(CampusContextService);
  private readonly service = inject(MealsService);
  private readonly messageService = inject(MessageService);
  private readonly dialogService = inject(DialogService);
  private readonly sessionsService = inject(SessionsService);
  private readonly overlayContainerService = inject(OverlayContainerService);

  protected readonly MEAL_BATCH_MAX_ROWS = MEAL_BATCH_MAX_ROWS;

  /**
   * 四個分頁（#3085；查學生 #3118）：每日名單（預設、開在今天）／月總覽／區間查詢／查學生；
   * 月總覽點一列、查學生點日期＝切到每日名單那天
   */
  protected readonly modeOptions = [
    { value: 'day' as const, label: '每日名單' },
    { value: 'month' as const, label: '月總覽' },
    { value: 'range' as const, label: '區間查詢' },
    { value: 'student' as const, label: '查學生' },
  ];

  protected readonly rows = signal<MealDraftRow[]>([]);
  protected readonly loading = signal(true);
  protected readonly failed = signal(false);
  protected readonly saving = signal(false);
  protected readonly defaultUnitPrice = signal(0);
  protected readonly summary = signal<MealSummary | null>(null);

  /**
   * 月總覽的月摘要（開帳入口搬家 12-07）：這個月訂幾份、幾份要收費、合計、幾份已開進帳單，帶去帳務頁開帳單。
   * 數字取區間 API 的 meta（整個月算的，不是當頁）；讀不到就不畫這行。每日名單不畫（#3085：錢只在儲存列出現一次）
   */
  protected readonly monthSummary = signal<{
    month: string;
    campusId?: string;
    meta: MealSummary;
  } | null>(null);
  private readonly monthRequest$ = new Subject<{ month: string; campusId?: string }>();
  /** 還有要收費、沒開進帳單的份數 —— 有才接「去帳務頁開帳單」 */
  protected readonly monthUnbilled = computed(() => {
    const m = this.monthSummary()?.meta;
    return m ? m.chargeableCount - m.settledCount : 0;
  });
  /** 存檔鈕：「存今天的名單」；名單日期不是今天就寫那天（「存今天」會說錯） */
  protected readonly saveLabel = computed(() => {
    const date = this.dateStr();
    if (date === this.clock.todayTaipei()) return '存今天的名單';
    return `存 ${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))} 的名單`;
  });

  /** `day`（進頁預設，開在今天）可編輯；`month` 一天一列；`range`、`student` 唯讀 —— 見類別註解 */
  protected readonly mode = signal<Mode>('day');
  protected readonly isStudent = computed(() => this.mode() === 'student');
  protected readonly isRange = computed(() => this.mode() === 'range');
  protected readonly isMonth = computed(() => this.mode() === 'month');
  protected readonly isDay = computed(() => this.mode() === 'day');

  // ── 月總覽 ─────────────────────────────────────────────────────────
  /** 總覽看的月份，`yyyy-MM` */
  protected readonly monthStr = signal(this.clock.todayTaipei().slice(0, 7));
  protected readonly monthTitle = computed(() => monthLabel(this.monthStr()));
  protected readonly monthDays = signal<MonthDayRow[]>([]);
  protected readonly monthLoading = signal(true);
  protected readonly monthFailed = signal(false);
  private monthToken = 0;
  protected readonly today = computed(() => this.clock.todayTaipei());
  /** 單日 chip 上的字：「今天 12/17（三）」；別天「12/16（二）」，不是今年帶年（#3085） */
  protected readonly dayChipLabel = computed(() => {
    const label = dayLabel(this.dateStr(), this.today());
    return this.dateStr() === this.today() ? `今天 ${label}` : label;
  });
  /** 這個月有餐記錄的日子：日曆對話框在格子上畫小點 */
  private readonly markedDates = computed(() =>
    this.monthDays()
      .filter((d) => d.recorded > 0)
      .map((d) => d.date),
  );
  /** 月總覽合計列（#3085）：還有要收費、沒開進帳單的才接「去帳務頁開帳單」；讀不到月摘要就不畫 */
  protected readonly monthFoot = computed(() => {
    const sum = this.monthSummary();
    return sum && sum.month === this.monthStr() ? sum : null;
  });
  /** 這個月到今天為止還沒處理（一筆都沒存）的有課日；之後的日子還沒到，不算待辦 */
  protected readonly monthPendingDays = computed(
    () => this.monthDays().filter((d) => d.state === 'unhandled' && d.date <= this.today()).length,
  );

  /**
   * **這一次實際送出去的區間**（#710）。
   *
   * 空狀態要講的是「剛才查了什麼」，所以記的是 `load()` 當下送出去的那一組，
   * 不是 `dateFrom`／`dateTo` 即時的值 —— 兩者只在載入途中不同，但空狀態只在載完後才畫。
   */
  /** 剛查的區間，帶年（#3080 寫法：跨年「2026/8/1–2027/1/31」、同年「2027/2/1–7/31」；擁有者 12-17） */
  protected readonly rangeText = computed(() => {
    const r = this.queriedRange();
    return r ? rangeLabel({ from: r.dateFrom, to: r.dateTo }) : '';
  });
  protected readonly queriedRange = signal<{ dateFrom: string; dateTo: string } | null>(null);

  /** 名單日期，`YYYY-MM-DD`（台北）。**字串，不經 `new Date()`** —— 原生日期欄給的就是這個形狀 */
  protected readonly dateStr = signal(this.clock.todayTaipei());
  /** 區間起訖，`YYYY-MM-DD`（台北）。跟名單日期一樣是字串、不經 `new Date()` */
  protected readonly dateFrom = signal('');
  protected readonly dateTo = signal('');
  protected readonly currentPage = signal(1);

  protected readonly pagination = computed(() => ({
    first: Math.max((this.currentPage() - 1) * RANGE_PAGE_SIZE, 0),
    rows: RANGE_PAGE_SIZE,
    totalRecords: this.summary()?.total ?? 0,
  }));
  protected readonly totalPages = computed(() =>
    Math.max(1, Math.ceil(this.pagination().totalRecords / RANGE_PAGE_SIZE)),
  );

  protected readonly totals = computed(() => draftTotals(this.rows()));
  /**
   * 色面句（A6）。每日：「今天 N 位有課，／M 位訂便當，K 位還沒確認。」（K＝0「都確認了。」；不是今天就把「今天」換成
   * M/D（週））；區間：「9/1–10/1／N 份便當，NT$ X。」月總覽：「2026 年 12 月 N 份便當，／NT$ X。」數字取後端的 meta。
   * 還沒載到、失敗、空名單回 `null`，退回頁名。「還沒確認」＝這天還沒存過的人（`recordId === null`，#3085 D），
   * 跟「收不收費」的開關無關；「訂便當」照二段式目前的選擇算（含建議）。
   */
  protected readonly headline = computed<{ first: string; second: string } | null>(() => {
    if (this.isStudent()) {
      const st = this.pickedStudent();
      if (!st) return { first: '查一位學生的餐費。', second: '' };
      const t = this.studentTotals();
      if (!t || !st.name) return null;
      return {
        first: `${st.name} ${this.studentPeriodWord()}訂了 ${t.ordered} 份，`,
        second: `NT$ ${t.amount.toLocaleString('en-US')}。`,
      };
    }
    // 月總覽用月的數字（#2924 A6）：rows 是上一個畫面（當日／區間）留下的，不能拿來講這個月
    if (this.isMonth()) {
      // 色面只講待辦（#3085）：錢收到清單底下的合計列
      const sum = this.monthFoot();
      if (!sum || this.monthLoading() || this.monthFailed()) return null;
      const pending = this.monthPendingDays();
      return {
        first: `${this.monthTitle()} ${sum.meta.orderedCount} 份便當，`,
        second: pending > 0 ? `還有 ${pending} 天沒處理。` : '都處理了。',
      };
    }
    if (this.loading() || this.failed() || this.rows().length === 0) return null;
    if (this.isRange()) {
      const range = this.queriedRange();
      const meta = this.summary();
      if (!range || !meta) return null;
      return {
        first: this.rangeText(),
        second: `${meta.total} 份便當，NT$ ${meta.totalAmount.toLocaleString('en-US')}。`,
      };
    }
    const day =
      this.dateStr() === this.clock.todayTaipei() ? '今天' : dayLabel(this.dateStr(), this.today());
    const withClass = this.rows().filter((row) => row.chapter !== '').length;
    const unhandled = this.unhandled();
    return {
      first: `${day} ${withClass} 位有課，`,
      second: `${this.totals().ordered} 位訂便當，${unhandled > 0 ? `${unhandled} 位還沒確認。` : '都確認了。'}`,
    };
  });
  protected readonly chapterOrdered = chapterOrdered;
  protected readonly weekdayLabel = weekdayLabel;
  protected readonly monthDay = monthDay;
  protected readonly dayLabel = dayLabel;
  protected readonly monthLabel = monthLabel;
  /** 當日依班分章；區間依日期分章（A6 `.chap`），章內的列各自寫在模板的兩個 @if 裡 */
  /** 頂欄分校是日到班（#3100）：每日名單不分班章，一張按姓名的名單 */
  protected readonly dailyCheckin = computed(
    () =>
      this.campusCtx.campuses().find((c) => c.id === this.campusCtx.id())?.attendanceMode ===
      'daily_checkin',
  );
  protected readonly classChapters = computed(() => mealTables(this.rows(), this.dailyCheckin()));
  protected readonly dayChapters = computed(() => mealDayChapters(this.rows()));
  protected readonly chapterGrid = 'wide:grid-cols-[13rem_minmax(0,1fr)] wide:gap-8';

  /**
   * 載入當下的快照。確認列只在「改了」或「還有人沒處理」時出現（A6）：
   * 沒處理的列帶的是預設值、沒人動過也一樣要能確認，所以不能只看 diff。
   */
  private readonly baseline = signal<ReadonlyMap<string, string>>(new Map());
  protected readonly changed = computed(() => changedCount(this.rows(), this.baseline()));
  protected readonly unhandled = computed(() => unhandledCount(this.rows()));
  protected readonly showSaveBar = computed(() => this.changed() > 0 || this.unhandled() > 0);
  protected readonly settledCount = computed(() => this.rows().filter((r) => r.settled).length);
  /** 別校已經訂了的人：看得到、不算這校的份數 */
  protected readonly otherCampusCount = computed(
    () => this.rows().filter((r) => r.otherCampusName !== null).length,
  );
  protected readonly editableCount = computed(() => this.rows().filter(isEditable).length);
  /** 儲存列大字：還有沒存過的人就講「N 位還沒確認」，不然講改了幾位 */
  protected readonly saveLead = computed(() =>
    this.unhandled() > 0 ? `${this.unhandled()} 位還沒確認` : `改了 ${this.changed()} 位`,
  );
  /** 儲存列小字：錢只在這裡出現一次（#3085）。「今天 4 份、NT$ 300」；別天寫 M/D */
  protected readonly saveDetail = computed(() => {
    const day = this.dateStr() === this.today() ? '今天' : monthDay(this.dateStr());
    const changed =
      this.unhandled() > 0 && this.changed() > 0 ? `改了 ${this.changed()} 位 · ` : '';
    return `${changed}${day} ${this.totals().ordered} 份、NT$ ${this.totals().amount.toLocaleString('en-US')}`;
  });
  /** 請假提示只對「今天」說（A6 `st.date === T`）：別天寫「今天請假」說不通 */
  protected readonly showLeaveHint = computed(
    () => !this.isRange() && this.dateStr() === this.clock.todayTaipei(),
  );
  /** 例外面板正在改的那一列（單價、收不收費、備註，#3085） */
  private readonly editingId = signal<string | null>(null);
  protected readonly editingRow = computed(
    () => this.rows().find((row) => row.studentId === this.editingId()) ?? null,
  );
  /** 超過後端上限就擋在送出之前 —— 靜靜截斷會讓一部分學生沒有記錄 */
  protected readonly overBatchLimit = computed(
    () => draftToBatchRows(this.rows()).length > MEAL_BATCH_MAX_ROWS,
  );

  /**
   * 載入走 switchMap：連切日期／起訖／分頁、或存完立刻重載時，**後發的蓋掉先發的**，
   * 慢回來的舊回應不會把畫面換回舊日期的名單（那份名單還能被「確認名單」寫進新日期之外的資料）。
   */
  private readonly loadRequest$ = new Subject<ReturnType<MealsService['roster']>>();

  constructor() {
    this.loadRequest$
      .pipe(
        switchMap((request) => request.pipe(catchError(() => of(null)))),
        takeUntilDestroyed(),
      )
      .subscribe((res) => {
        if (!res) {
          this.rows.set([]);
          this.summary.set(null);
          this.failed.set(true);
          this.loading.set(false);
          return;
        }
        this.defaultUnitPrice.set(res.defaultUnitPrice);
        const draft = rosterToDraft(res.data, res.defaultUnitPrice);
        this.rows.set(draft);
        this.baseline.set(draftSnapshot(draft));
        this.summary.set(res.meta);
        this.loading.set(false);
      });

    this.monthRequest$
      .pipe(
        switchMap(({ month, campusId }) => {
          const first = parseISO(`${month}-01`);
          return this.service
            .range({
              dateFrom: `${month}-01`,
              dateTo: format(endOfMonth(first), 'yyyy-MM-dd'),
              campusId,
              page: 1,
              pageSize: 1,
            })
            .pipe(
              map((res) => ({ month, campusId, meta: res.meta })),
              catchError(() => of(null)),
            );
        }),
        takeUntilDestroyed(),
      )
      .subscribe((summary) => this.monthSummary.set(summary));

    this.applyEntryParams();

    // 頂欄分校（K4，#1314 盤點）：分校定下來（頂欄選的或預設那間）才載，頂欄換了重載（同成績總覽）。
    // ponytail: 換分校跟換日期一樣不攔未儲存的勾選 —— 兩者都會丟掉草稿；要攔的話一起加
    this.campusCtx.use();
    inject(ReferenceDataService).loadCampuses();
    toObservable(this.campusCtx.id)
      .pipe(filter(Boolean), takeUntilDestroyed())
      .subscribe(() => this.load());
  }

  private get dateString(): string {
    return this.dateStr();
  }

  /**
   * 換月份或換分校：舊的月摘要先清掉，新回應回來前不畫那行（不然露出上個月／別間的數字，#2962 第 4 列）。
   * 同月同分校重抓（存檔後）保留舊數字，不閃。
   */
  private requestMonthSummary(month: string, campusId?: string): void {
    const cur = this.monthSummary();
    if (cur && (cur.month !== month || cur.campusId !== campusId)) this.monthSummary.set(null);
    this.monthRequest$.next({ month, campusId });
  }

  protected load(): void {
    const campusId = this.campusCtx.id() ?? undefined;
    if (this.isStudent()) {
      this.queriedRange.set(null);
      void this.loadStudent();
      return;
    }
    if (this.isMonth()) {
      this.queriedRange.set(null);
      this.requestMonthSummary(this.monthStr(), campusId);
      void this.loadMonthDays(campusId);
      return;
    }
    this.loading.set(true);
    this.failed.set(false);

    let request;
    if (this.isRange()) {
      const range = { dateFrom: this.dateFrom(), dateTo: this.dateTo() };
      // 跟送出去的是同一個物件 —— 這樣空狀態上的日期不可能跟查詢漂掉
      this.queriedRange.set(range);
      request = this.service.range({
        ...range,
        campusId,
        page: this.currentPage(),
        pageSize: RANGE_PAGE_SIZE,
      });
    } else {
      this.queriedRange.set(null);
      request = this.service.roster(this.dateString, campusId);
    }

    this.loadRequest$.next(request);
  }

  private get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  /**
   * 整個月的餐記錄＋有課的日子 → 一天一列（`aggregateMonth`）。區間 API 一頁最多 100 筆，逐頁撈完在前端聚合
   * （同匯出 CSV；ponytail: 一個月幾千筆以內夠用，量大再請後端出按日彙總）。
   * 後發蓋先發：切月連按時，慢回來的舊月份不能蓋掉新的。
   */
  private async loadMonthDays(campusId: string | undefined): Promise<void> {
    const token = ++this.monthToken;
    const dateFrom = `${this.monthStr()}-01`;
    const dateTo = format(endOfMonth(parseISO(dateFrom)), 'yyyy-MM-dd');
    this.monthLoading.set(true);
    this.monthFailed.set(false);
    try {
      const records = await fetchAllPages(EXPORT_PAGE_SIZE, (page) =>
        this.service.range({ dateFrom, dateTo, campusId, page, pageSize: EXPORT_PAGE_SIZE }),
      );
      const sessions = await fetchAllPages(SESSION_PAGE_SIZE, (page) =>
        this.sessionsService.list({
          from: dateFrom,
          to: dateTo,
          campusIds: campusId ? [campusId] : undefined,
          statuses: ['scheduled', 'completed'],
          page,
          pageSize: SESSION_PAGE_SIZE,
        }),
      );
      if (token !== this.monthToken) return;
      this.monthDays.set(
        aggregateMonth(
          records,
          sessions.map((s) => s.sessionDate),
        ),
      );
    } catch {
      if (token !== this.monthToken) return;
      this.monthDays.set([]);
      this.monthFailed.set(true);
    } finally {
      if (token === this.monthToken) this.monthLoading.set(false);
    }
  }

  protected shiftMonth(delta: -1 | 1): void {
    this.monthStr.set(format(addMonths(parseISO(`${this.monthStr()}-01`), delta), 'yyyy-MM'));
    this.load();
  }

  /** 點某一天（總覽的列、日曆、單日 chip 的前後一天）→ 每日名單那天（分頁跟著切） */
  protected openDay(date: string): void {
    this.dateStr.set(date);
    this.monthStr.set(date.slice(0, 7));
    this.mode.set('day');
    this.load();
  }

  protected shiftDay(delta: -1 | 1): void {
    this.openDay(format(addDays(parseISO(this.dateStr()), delta), 'yyyy-MM-dd'));
  }

  /** 日曆鈕：月曆對話框跳任一天，有餐記錄的日子畫小點 */
  protected openCalendar(): void {
    const ref = this.dialogService.open(MealDateDialogComponent, {
      header: '選日期',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      closable: true,
      closeOnEscape: true,
      dismissableMask: true,
      appendTo: this.overlayContainer ?? 'body',
      data: {
        date: this.isDay() ? this.dateStr() : `${this.monthStr()}-01`,
        markedDates: this.markedDates(),
      },
    });
    ref?.onClose.subscribe((date?: string) => {
      if (date) this.openDay(date);
    });
  }

  // ── 區間查詢的篩選列（#3085：「查詢條件」對話框換成共用 app-filter-bar）──
  private readonly studentsService = inject(StudentsService);
  /** 期間下拉選中的那一項；`custom` 時多一個日期區間欄 */
  protected readonly periodPick = signal<
    'month' | 'last-month' | 'semester' | '7' | '30' | 'custom'
  >('month');
  protected readonly studentSuggestions = signal<Student[]>([]);
  /** 自訂期間的 p-datepicker 值（range 模式：選第一下時第二個是 null） */
  protected readonly customRange = signal<(Date | null)[] | null>(null);
  protected readonly rangeFields = computed<FilterBarField[]>(() => [
    {
      key: 'period',
      label: '期間',
      options: [
        { label: '這個月', value: 'month' },
        { label: '上個月', value: 'last-month' },
        { label: '這學期', value: 'semester' },
        { label: '最近 7 天', value: '7' },
        { label: '最近 30 天', value: '30' },
        { label: '自訂', value: 'custom' },
      ],
      value: this.periodPick(),
      always: true,
    },
  ]);

  /** 期間 → 起訖字串（台北今天為準）；`custom` 回 null（等日期區間欄選完） */
  private periodRange(pick: string): { dateFrom: string; dateTo: string } | null {
    const today = this.clock.todayTaipei();
    const day = (d: Date) => format(d, 'yyyy-MM-dd');
    if (pick === 'month') return this.defaultRange();
    if (pick === 'last-month') {
      const first = addMonths(parseISO(`${today.slice(0, 7)}-01`), -1);
      return { dateFrom: day(first), dateTo: day(endOfMonth(first)) };
    }
    if (pick === 'semester') {
      // 固定校曆（上學期 8/1–1/31、下學期 2/1–7/31），同成績總覽（#3102）
      const { from, to } = currentSemester(today);
      return { dateFrom: from, dateTo: to };
    }
    if (pick === '7' || pick === '30') {
      return { dateFrom: day(subDays(parseISO(today), Number(pick) - 1)), dateTo: today };
    }
    return null;
  }

  protected onRangeFieldChange({ key, value }: FilterBarChange): void {
    if (key !== 'period') return;
    const pick = value as ReturnType<typeof this.periodPick>;
    this.periodPick.set(pick);
    const range = this.periodRange(pick);
    if (!range) {
      // 自訂：日期欄先帶目前的區間，選完兩端才查
      this.customRange.set([parseISO(this.dateFrom()), parseISO(this.dateTo())]);
      return;
    }
    this.applyRange(range);
  }

  protected onCustomRange(value: (Date | null)[] | null): void {
    this.customRange.set(value);
    if (!value?.[0] || !value[1]) return;
    this.applyRange({
      dateFrom: format(value[0], 'yyyy-MM-dd'),
      dateTo: format(value[1], 'yyyy-MM-dd'),
    });
  }

  // ── 查學生（#3118，擁有者 12-18）：先選人，再看這段期間按月一列、點開逐日 ──
  /** 選定的學生；名字可能晚到（網址只帶 id）。null＝還沒選人，內容區正中放搜尋 */
  protected readonly pickedStudent = signal<{ id: string; name: string } | null>(null);
  /** 搜尋框的值：打字中是字串、選了是學生 */
  protected readonly studentQuery = signal<Student | string | null>(null);
  protected readonly studentPeriod = signal<StudentPeriod>('semester');
  protected readonly studentRange = signal(this.periodRange('semester')!);
  protected readonly studentCustom = signal<(Date | null)[] | null>(null);
  protected readonly studentRecords = signal<MealRosterRow[]>([]);
  protected readonly studentLoading = signal(false);
  protected readonly studentFailed = signal(false);
  private studentToken = 0;
  /** 補習班的預設單價（區間 API 回的）：逐日單價跟它不同就標「改價」 */
  private readonly studentDefaultPrice = signal<number | null>(null);
  /** 展開逐日的那個月，一次只開一個 */
  protected readonly openMonth = signal<string | null>(null);
  protected readonly studentFields = computed<FilterBarField[]>(() => [
    {
      key: 'period',
      label: '期間',
      options: STUDENT_PERIODS,
      value: this.studentPeriod(),
      always: true,
    },
  ]);
  protected readonly studentMonths = computed(() =>
    aggregateStudentMonths(
      this.studentRecords(),
      this.studentRange().dateFrom,
      this.studentRange().dateTo,
    ),
  );
  /** 這段期間的合計；還沒載到、失敗回 null（色面退回頁名） */
  protected readonly studentTotals = computed(() => {
    if (!this.pickedStudent() || this.studentLoading() || this.studentFailed()) return null;
    const months = this.studentMonths();
    const sum = (k: 'ordered' | 'amount' | 'billed' | 'unbilled') =>
      months.reduce((n, m) => n + m[k], 0);
    // 開帳單連去最後一個還有沒開的月（帳務頁按月開）
    const unbilledMonth = months.filter((m) => m.unbilled > 0).at(-1)?.month ?? null;
    return {
      ordered: sum('ordered'),
      amount: sum('amount'),
      billed: sum('billed'),
      unbilled: sum('unbilled'),
      unbilledMonth,
    };
  });
  /** 主句與合計的期間叫法：選項的字（「這學期」）；自訂寫起訖（帶年） */
  protected readonly studentPeriodWord = computed(() => {
    const pick = this.studentPeriod();
    if (pick === 'custom') {
      const r = this.studentRange();
      return `${rangeLabel({ from: r.dateFrom, to: r.dateTo })} `;
    }
    return STUDENT_PERIODS.find((o) => o.value === pick)!.label;
  });
  /** 色面副行（只放資料）：區間（帶年）· 已開帳單 N 份 · 還有 M 份沒開 */
  protected readonly studentSub = computed(() => {
    const t = this.studentTotals();
    if (!t || !this.pickedStudent()?.name) return '';
    const r = this.studentRange();
    return [
      rangeLabel({ from: r.dateFrom, to: r.dateTo }),
      t.billed > 0 ? `已開帳單 ${t.billed} 份` : '',
      t.unbilled > 0 ? `還有 ${t.unbilled} 份沒開` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  });
  /** 最近看過（本機這個瀏覽器，新的在前、最多三位） */
  protected readonly recentStudents = signal<{ id: string; name: string }[]>(readRecent());

  protected pickStudent(st: { id: string; name: string }): void {
    this.pickedStudent.set(st);
    this.studentQuery.set(st as Student);
    this.openMonth.set(null);
    if (st.name) this.rememberStudent(st);
    this.load();
  }

  protected onStudentChange(value: Student | string | null): void {
    this.studentQuery.set(value);
    // 打字中（字串）不查；清掉＝回到選人
    if (typeof value === 'string') return;
    if (value === null) {
      this.pickedStudent.set(null);
      this.studentRecords.set([]);
      return;
    }
    this.pickStudent({ id: value.id, name: value.name });
  }

  protected onStudentQuery(query: string): void {
    if (!query.trim()) {
      this.studentSuggestions.set([]);
      return;
    }
    this.studentsService
      .list({ search: query, searchScope: 'student_name', pageSize: 20 })
      .subscribe({
        next: (res) => this.studentSuggestions.set(res.data),
        error: () => this.studentSuggestions.set([]),
      });
  }

  protected onStudentFieldChange({ key, value }: FilterBarChange): void {
    if (key !== 'period') return;
    const pick = value as StudentPeriod;
    this.studentPeriod.set(pick);
    const range = this.periodRange(pick);
    if (!range) {
      const r = this.studentRange();
      this.studentCustom.set([parseISO(r.dateFrom), parseISO(r.dateTo)]);
      return;
    }
    this.studentRange.set(range);
    this.load();
  }

  protected onStudentCustom(value: (Date | null)[] | null): void {
    this.studentCustom.set(value);
    if (!value?.[0] || !value[1]) return;
    this.studentRange.set({
      dateFrom: format(value[0], 'yyyy-MM-dd'),
      dateTo: format(value[1], 'yyyy-MM-dd'),
    });
    this.load();
  }

  /**
   * 逐日列的例外 tag：備註（「素食」）、不收費、改價。
   * ponytail: 改價比的是現在的預設單價 —— 預設漲過價，舊的餐會全標改價；要準得讓後端回當時的預設
   */
  protected dayTags(d: MealRosterRow): string[] {
    if (!d.ordered) return [];
    const price = this.studentDefaultPrice();
    return [
      d.note?.trim() ?? '',
      d.chargeable ? '' : '不收費',
      price !== null && d.unitPrice !== null && d.unitPrice !== price ? '改價' : '',
    ].filter(Boolean);
  }

  protected toggleMonth(month: string): void {
    this.openMonth.update((m) => (m === month ? null : month));
  }

  /**
   * 一位學生整段期間的餐記錄：區間 API 帶 studentId 逐頁撈完、按月在前端聚合（同月總覽）。
   * 不帶頂欄分校 —— 問的是「這個學生」，不是「這間分校的這個學生」。後發蓋先發
   */
  private async loadStudent(): Promise<void> {
    const st = this.pickedStudent();
    const token = ++this.studentToken;
    if (!st) {
      this.studentLoading.set(false);
      return;
    }
    const { dateFrom, dateTo } = this.studentRange();
    this.studentLoading.set(true);
    this.studentFailed.set(false);
    try {
      let price: number | null = null;
      const records = await fetchAllPages(EXPORT_PAGE_SIZE, (page) =>
        this.service
          .range({ dateFrom, dateTo, studentId: st.id, page, pageSize: EXPORT_PAGE_SIZE })
          .pipe(tap((res) => (price = res.defaultUnitPrice))),
      );
      if (token !== this.studentToken) return;
      this.studentDefaultPrice.set(price);
      this.studentRecords.set(records);
    } catch {
      if (token !== this.studentToken) return;
      this.studentRecords.set([]);
      this.studentFailed.set(true);
    } finally {
      if (token === this.studentToken) this.studentLoading.set(false);
    }
  }

  // ponytail: 不分使用者的一個 key（同一台電腦的行政共用最近看過）；要分人再接 AuthService 的 user id
  private rememberStudent(st: { id: string; name: string }): void {
    const next = [st, ...this.recentStudents().filter((r) => r.id !== st.id)].slice(0, 3);
    this.recentStudents.set(next);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch {
      // 無痕模式寫不進就算了
    }
  }

  /**
   * 用網址帶學生進來（學生檔案帳務章「看明細 →」，#3118）：`?mode=student&studentId=…`，期間預設這學期。
   * 先用 id 查（名字晚點補上）
   */
  private applyEntryParams(): void {
    const q = inject(ActivatedRoute).snapshot.queryParamMap;
    if (q.get('mode') !== 'student') return;
    this.mode.set('student');
    const studentId = q.get('studentId');
    if (!studentId) return;
    this.pickedStudent.set({ id: studentId, name: '' });
    this.studentsService.get(studentId).subscribe({
      next: ({ data }) => {
        if (this.pickedStudent()?.id !== studentId) return;
        this.pickedStudent.set({ id: data.id, name: data.name });
        this.studentQuery.set(data);
        this.rememberStudent({ id: data.id, name: data.name });
      },
      error: () => undefined,
    });
  }

  private applyRange(range: { dateFrom: string; dateTo: string }): void {
    this.dateFrom.set(range.dateFrom);
    this.dateTo.set(range.dateTo);
    this.currentPage.set(1);
    this.load();
  }

  /** 預設區間：本月 1 日～今天（切到區間時的預設，也是〔清除〕回到的樣子） */
  private defaultRange(): { dateFrom: string; dateTo: string } {
    const today = this.clock.todayTaipei();
    return { dateFrom: `${today.slice(0, 7)}-01`, dateTo: today };
  }

  /** 匯出面板從哪顆鈕開（區間、查學生各一顆，面板共用）：桌機貼著它往下開 */
  protected exportTrigger: HTMLElement | null = null;
  /** 匯出中（逐頁撈完才下載）：鈕轉圈、不能連按 */
  protected readonly exporting = signal(false);

  /**
   * #1314 ME3（A6 meals「匯出 CSV」）：匯出**目前篩選**（同一個區間、學生、頂欄分校）的全部餐記錄。
   * 畫面只有當頁，所以照後端上限 100 筆一頁撈完再組檔；撈到一半失敗就不下載半份。
   * ponytail: 前端逐頁撈，一個區間幾千筆以內夠用；量大到要等很久再改成後端出檔（同 reports 的 revenue.csv）
   */
  protected async exportCsv(popover: HTMLElement): Promise<void> {
    const student = this.isStudent() ? this.pickedStudent() : null;
    const range = student ? this.studentRange() : this.queriedRange();
    if (!range || this.exporting()) return;
    this.exporting.set(true);
    try {
      // 查學生：整段已經撈在手上，直接組檔
      const rows = student
        ? this.studentRecords()
        : await fetchAllPages(EXPORT_PAGE_SIZE, (page) =>
            this.service.range({
              ...range,
              campusId: this.campusCtx.id() ?? undefined,
              page,
              pageSize: EXPORT_PAGE_SIZE,
            }),
          );
      const url = URL.createObjectURL(
        new Blob([mealRangeCsv(rows)], { type: 'text/csv;charset=utf-8' }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = `餐費-${student ? student.name + '-' : ''}${range.dateFrom}_${range.dateTo}.csv`;
      link.click();
      URL.revokeObjectURL(url);
      leaveOverlay(popover);
      this.messageService.add({
        severity: 'success',
        summary: '已匯出',
        detail: `${student ? student.name + ' ' : ''}${monthDay(range.dateFrom)}–${monthDay(range.dateTo)} 的餐記錄 ${rows.length} 筆（CSV）`,
      });
    } catch (err) {
      this.messageService.add({
        severity: 'error',
        summary: '匯出失敗',
        detail: extractErrorMessage(err, '請稍後再試'),
      });
    } finally {
      this.exporting.set(false);
    }
  }

  /** 匯出面板上的筆數 */
  protected readonly exportCount = computed(() =>
    this.isStudent() ? this.studentRecords().length : (this.summary()?.total ?? 0),
  );

  /** A6：桌機貼著觸發鈕右緣往下開；手機是底部面板（CSS 管）—— 同家長餐費頁。匯出與例外面板共用 */
  protected placePopover(event: Event, trigger: HTMLElement | null): void {
    const popover = event.target as HTMLElement;
    if ((event as ToggleEvent).newState !== 'open' || !trigger) return;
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

  /** 點列尾那格：記下是哪一列、從那格旁邊開例外面板 */
  private exceptionTrigger: HTMLElement | null = null;
  protected openException(row: MealDraftRow, trigger: HTMLElement, popover: HTMLElement): void {
    this.editingId.set(row.studentId);
    this.exceptionTrigger = trigger;
    popover.showPopover();
  }

  protected placeException(event: Event): void {
    this.placePopover(event, this.exceptionTrigger);
  }

  /**
   * 手機分頁列的 ⋯（#3157 手機減法）：攤不下的分頁（不含每日名單與正在看的那頁）、
   * 每日名單的全部訂／全部不訂、區間與查學生的匯出 CSV。桌機這些各在原位，這顆 ⋯ 不出現
   */
  private readonly exportPopover = viewChild<ElementRef<HTMLElement>>('exportPopover');
  protected readonly mobileMenuItems = computed<MenuItem[]>(() => {
    const tabs: MenuItem[] = this.modeOptions
      .filter((o) => o.value !== 'day' && o.value !== this.mode())
      .map((o) => ({ label: o.label, command: () => this.switchMode(o.value) }));
    const ready = !this.loading() && !this.failed() && this.rows().length > 0;
    const acts: MenuItem[] = [];
    if (this.mode() === 'day' && ready && this.editableCount() > 0) {
      acts.push(
        { label: '全部訂', command: () => this.setAllOrdered(true) },
        { label: '全部不訂', command: () => this.setAllOrdered(false) },
      );
    }
    if ((this.isRange() && ready) || (this.isStudent() && this.pickedStudent())) {
      acts.push({
        label: '匯出 CSV',
        icon: 'pi pi-download',
        command: () => {
          // 手機的匯出面板是底部 sheet，不用貼著觸發鈕
          this.exportTrigger = null;
          this.exportPopover()?.nativeElement.showPopover();
        },
      });
    }
    return acts.length ? [...tabs, { separator: true }, ...acts] : tabs;
  });

  protected switchMode(mode: Mode): void {
    if (this.mode() === mode) return;
    this.mode.set(mode);
    this.currentPage.set(1);
    // 切到區間時給一個預設區間 —— 不給的話後端會回 400
    if (mode === 'range' && !this.dateFrom()) {
      const d = this.defaultRange();
      this.dateFrom.set(d.dateFrom);
      this.dateTo.set(d.dateTo);
    }
    if (mode === 'month') this.monthStr.set(this.dateStr().slice(0, 7));
    this.load();
  }

  /** 單價原生輸入框：只收非負整數；清空或亂打就還原成目前的單價（不送 null 給後端） */
  protected onPriceInput(row: MealDraftRow, input: HTMLInputElement): void {
    const digits = input.value.replace(/\D/g, '');
    if (!digits) {
      input.value = String(row.unitPrice);
      return;
    }
    const price = Number(digits);
    input.value = String(price);
    this.updateRow(row.studentId, 'unitPrice', price);
  }

  protected goPage(delta: -1 | 1): void {
    const next = this.currentPage() + delta;
    if (next < 1 || next > this.totalPages()) return;
    this.currentPage.set(next);
    this.load();
  }

  protected updateRow<K extends keyof MealDraftRow>(
    studentId: string,
    field: K,
    value: MealDraftRow[K],
  ): void {
    this.rows.update((list) =>
      list.map((row) => (row.studentId === studentId ? { ...row, [field]: value } : row)),
    );
  }

  /**
   * 二段式一段的樣子：沒選＝白底；選了但還沒確認（沒存過、也還沒按）＝建議樣式（淡灰底、灰字，不用橘——
   * 一頁大半是建議，橘框會像整頁都在警告，計畫席 12-17）；
   * 確認了＝實心（訂黑底、不訂灰底）
   */
  protected segClass(row: MealDraftRow, value: boolean): string {
    if (row.ordered !== value) return 'bg-white text-zinc-600 hover:bg-zinc-50';
    if (!row.confirmed) return 'bg-zinc-100 text-zinc-600';
    return value ? 'bg-zinc-900 text-white' : 'bg-zinc-200 text-zinc-900';
  }

  /** 按二段式的一段：選那個值，並且從建議樣式變實心（確認了）。按跟建議一樣的那段也算確認 */
  protected setOrdered(studentId: string, ordered: boolean): void {
    this.rows.update((list) =>
      list.map((row) => (row.studentId === studentId ? { ...row, ordered, confirmed: true } : row)),
    );
  }

  /** 全部訂／全部不訂（＝每列都按了那段）。改不了的（已開帳單、別校訂的）不動 */
  protected setAllOrdered(ordered: boolean): void {
    this.rows.update((list) =>
      list.map((row) => (isEditable(row) ? { ...row, ordered, confirmed: true } : row)),
    );
  }

  protected save(): void {
    const batchRows = draftToBatchRows(this.rows());

    if (batchRows.length === 0) {
      this.messageService.add({
        severity: 'warn',
        summary: '沒有可以寫入的列',
        detail: '這天的名單都已開帳單或在別的分校訂了，或名單是空的',
      });
      return;
    }

    if (batchRows.length > MEAL_BATCH_MAX_ROWS) {
      this.messageService.add({
        severity: 'warn',
        summary: '一次寫不了這麼多',
        detail: `後端一次最多 ${MEAL_BATCH_MAX_ROWS} 筆，這天有 ${batchRows.length} 位。請回報，別讓它靜靜少寫`,
      });
      return;
    }

    this.saving.set(true);
    this.service.batch(this.dateString, batchRows, this.campusCtx.id() ?? undefined).subscribe({
      next: (res) => {
        this.saving.set(false);

        // 被鎖住而沒寫進去的要講出來 —— 不然行政以為改成功了
        const namesOf = (ids: readonly string[]) =>
          this.rows()
            .filter((row) => ids.includes(row.studentId))
            .map((row) => row.studentName)
            .join('、');
        const missed = [
          res.lockedStudentIds.length > 0 &&
            `${namesOf(res.lockedStudentIds)} 已經開進帳單，要改得走帳單作廢或下期調整`,
          res.otherCampusStudentIds.length > 0 &&
            `${namesOf(res.otherCampusStudentIds)} 已經在別的分校訂了`,
        ].filter(Boolean);
        if (missed.length > 0) {
          this.messageService.add({
            severity: 'warn',
            summary: `已寫入 ${res.updated} 筆，${res.lockedStudentIds.length + res.otherCampusStudentIds.length} 筆沒改到`,
            detail: missed.join('；'),
            life: 8000,
          });
        } else {
          this.messageService.add({
            severity: 'success',
            summary: '名單已存',
            detail: `${this.dateString} 寫入 ${res.updated} 筆`,
          });
        }

        // 重新取數：settled 與 recordId 由後端決定，不要自己猜
        this.load();
      },
      error: (err) => {
        // extractErrorMessage() 接三種形狀：這個專案自己的 { error: string } 慣例、
        // Zod 驗證失敗的巢狀物件 { error: { message } }、以及完全沒回 JSON 的情況 ——
        // 單純 typeof 檢查只接得住第一種，Zod 那條路徑照樣會塞出 [object Object]。
        this.messageService.add({
          severity: 'error',
          summary: '名單沒有存',
          detail: extractErrorMessage(err, '請稍後再試，或聯絡系統管理員'),
          // 失敗訊息不能幾秒後自己消失——使用者要有時間看到並決定要不要重試
          sticky: true,
        });
        this.saving.set(false);
      },
    });
  }
}
