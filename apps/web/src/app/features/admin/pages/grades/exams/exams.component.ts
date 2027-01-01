import { injectCanOpen } from '@core/page-access';
import { MobileMoreComponent } from '@shared/components/mobile-more/mobile-more.component';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  untracked,
  OnInit,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { ReloadVeilComponent } from '@shared/components/reload-veil/reload-veil.component';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router, RouterModule } from '@angular/router';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { map, type Observable, skip, type Subscription } from 'rxjs';
import { CampusContextService } from '@core/campus-context.service';
import { format, parseISO, subMonths } from 'date-fns';

// PrimeNG
import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';
import { SelectModule } from 'primeng/select';
import { PagerComponent } from '@shared/components/pager/pager.component';
import { PopoverModule } from 'primeng/popover';
import { FitPopoverDirective } from '@shared/directives/fit-popover.directive';
import type { Popover } from 'primeng/popover';
import { MessageService, type MenuItem } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';

// Shared
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { ChapterHeadComponent } from '@shared/components/chapter-head/chapter-head.component';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';

// Dialogs
import { chapterExamRows } from './exam-chapters.util';
import { AcademyExamFormDialogComponent } from './academy-exam-form-dialog/academy-exam-form-dialog.component';
import type { AcademyExamFormDialogResult } from './academy-exam-form-dialog/academy-exam-form-dialog.component';
import { SchoolExamFormDialogComponent } from './school-exam-form-dialog/school-exam-form-dialog.component';
import type { SchoolExamFormDialogResult } from './school-exam-form-dialog/school-exam-form-dialog.component';
import {
  ExamsFilterDialogComponent,
  type ExamsFilterDialogResult,
} from './exams-filter-dialog/exams-filter-dialog.component';

// Services
import {
  AcademyExamsService,
  type AcademyExam,
  type AcademyExamStatus,
  type AcademyExamType,
} from '@core/academy-exams.service';
import {
  SchoolExamsService,
  type SchoolExamListParams,
  type SchoolExam,
  type SchoolExamStatus,
  schoolExamTypeLabel,
} from '@core/school-exams.service';
import { SchoolsService, type School } from '@core/schools.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import type { RouteObj } from '@core/smart-enums/routes-catalog';
import { LIST_PAGE_SIZE } from '@shared/utils/list-page-size';
import { academyScope, type ExamClassLink } from './exam-class-label.util';
import {
  PageActionsComponent,
  type PageAction,
} from '@shared/components/page-actions/page-actions.component';
import { injectOptimisticRemove } from '@shared/utils/optimistic-remove.util';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { CampusScopeLineComponent } from '@shared/components/campus-scope-line/campus-scope-line.component';
import { SystemClockService } from '@core/system-clock.service';
import { SelectedIndicatorDirective } from '@shared/directives/selected-indicator.directive';

type ExamKind = 'academy' | 'school';
type ExamTypeFilter = ExamKind;
/**
 * `todo` 三個值的差別（#457）：`todo` 是「還沒登完」（N < M）不分級，
 * `todo-none` 是一筆都沒有、`todo-partial` 是登到一半。
 *
 * **只有 academy 有後兩者** —— school 沒有分母（`subjects` 是補習班的科目表，
 * 不是學校段考的科目表，「這個學生該考幾科」在資料上沒有來源），所以它只有
 * 「一筆都沒有」這一級。`statusOptions` 因此依 tab 而不同。
 */
type StatusFilter = 'all' | 'todo' | 'todo-none' | 'todo-partial' | 'active' | 'closed';
type TimeRange = 'all' | '1m' | '3m' | '6m';

export interface AcademyExamRow {
  readonly kind: 'academy';
  readonly id: string;
  readonly name: string;
  readonly examDate: string;
  readonly status: AcademyExamStatus;
  readonly examType: AcademyExamType;
  readonly scope: string;
  /** 有 `scopeNote` 時，班名補在小字行最前面；沒有 `scopeNote` 時班名已經是 `scope`，這裡是 null */
  readonly classLabel: string | null;
  /** 完整班名清單（班名被收成「等 N 個班」時看得到全部） */
  readonly classTitle: string | null;
  /** 班名一個個拆開（≤3），有 courseId 的連班級頁（#1314 G1b）；`classMore` 是「 等 N 個班」或空字串 */
  readonly classLinks: readonly ExamClassLink[];
  readonly classMore: string;
  readonly campusId: string | null;
  readonly subjectId: string | null;
  readonly scoreCount: number;
  /**
   * 應登錄人數（分母）= 考試日在籍 ∪ 已登錄。**`0` 是「沒有人要考」，
   * 不是「還沒算」** —— 所以 `0 / 0` 照實顯示，不特別隱藏：那多半是範圍設錯了，
   * 而看得見的錯誤會被修，藏起來的不會。
   */
  readonly expectedCount: number;
  readonly raw: AcademyExam;
}

export interface SchoolExamRow {
  readonly kind: 'school';
  readonly id: string;
  readonly name: string;
  readonly examDate: string | null;
  readonly status: SchoolExamStatus;
  readonly scope: string;
  readonly scoreCount: number;
  readonly schoolId: string;
  readonly subjectId: string | null;
  readonly subjectName: string | null;
  readonly raw: SchoolExam;
}

export type ExamRow = AcademyExamRow | SchoolExamRow;

const ACADEMY_EXAM_TYPE_LABELS: Record<AcademyExamType, string> = {
  quiz: '小考',
  mock_exam: '模擬考',
  placement_test: '分班考',
};

const EXAM_TYPE_OPTIONS: Array<{ label: string; value: ExamTypeFilter }> = [
  { label: '補習班考試', value: 'academy' },
  { label: '學校考試', value: 'school' },
];

const STATUS_OPTIONS: Array<{ label: string; value: StatusFilter }> = [
  { label: '全部狀態', value: 'all' },
  { label: '待登錄', value: 'todo' },
  { label: '進行中', value: 'active' },
  { label: '已結束', value: 'closed' },
];

/** 分級的兩個選項只在 academy tab 出現 —— school 沒有分母就沒有「登到一半」 */
const ACADEMY_TODO_LEVEL_OPTIONS: Array<{ label: string; value: StatusFilter }> = [
  { label: '待登錄（一筆都沒有）', value: 'todo-none' },
  { label: '待登錄（登到一半）', value: 'todo-partial' },
];

const TIME_RANGE_OPTIONS: Array<{ label: string; value: TimeRange }> = [
  { label: '近1月', value: '1m' },
  { label: '近3月', value: '3m' },
  { label: '近半年', value: '6m' },
  { label: '全部', value: 'all' },
];

const PAGE_SIZE = LIST_PAGE_SIZE;

@Component({
  selector: 'app-exams',
  standalone: true,
  imports: [
    SelectedIndicatorDirective,
    MobileMoreComponent,
    CampusScopeLineComponent,
    SkeletonComponent,
    ReloadVeilComponent,
    PageActionsComponent,
    FormsModule,
    RouterModule,
    ButtonModule,
    InputTextModule,
    SelectModule,
    PagerComponent,
    PopoverModule,
    FitPopoverDirective,
    NgTemplateOutlet,
    ChapterHeadComponent,
    PageOpenComponent,
    EmptyStateComponent,
    LoadFailedComponent,
    PopupMenuComponent,
  ],
  providers: [DialogService],
  templateUrl: './exams.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ExamsComponent implements OnInit {
  /** 主要行動。**寫成 readonly property 不是模板裡的物件字面量** ——
   *  字面量每輪變更偵測都會產生新物件，讓 signal input 每次都判定為「變了」。 */
  protected readonly primaryAction: PageAction = { label: '新增考試', icon: 'pi pi-plus' };

  readonly page = input<RouteObj>();

  private readonly academyExamsService = inject(AcademyExamsService);
  protected readonly canOpen = injectCanOpen();
  private readonly schoolExamsService = inject(SchoolExamsService);
  private readonly schoolsService = inject(SchoolsService);
  private readonly refData = inject(ReferenceDataService);
  private readonly messageService = inject(MessageService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly router = inject(Router);
  private readonly clock = inject(SystemClockService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly examTypeOptions = EXAM_TYPE_OPTIONS;
  /**
   * school tab 拿不到分級選項 —— 給它「登到一半」等於給一個它永遠篩不出東西的
   * 選項，而空結果跟「真的沒有」長得一模一樣。
   */
  protected readonly statusOptions = computed<Array<{ label: string; value: StatusFilter }>>(() =>
    this.examType() === 'academy'
      ? [STATUS_OPTIONS[0], ...ACADEMY_TODO_LEVEL_OPTIONS, ...STATUS_OPTIONS.slice(1)]
      : STATUS_OPTIONS,
  );
  protected readonly timeRangeOptions = TIME_RANGE_OPTIONS;

  // Reference data
  protected readonly campuses = computed(() => this.refData.campuses());
  protected readonly subjects = computed(() => this.refData.subjects());
  protected readonly schools = signal<School[]>([]);
  protected readonly schoolOptions = computed(() => [
    { label: '全部學校', value: null as string | null },
    ...this.schools().map((school) => ({ label: school.name, value: school.id as string | null })),
  ]);
  protected readonly subjectOptions = computed(() => [
    { label: '全部科目', value: null as string | null },
    ...this.subjects().map((s) => ({ label: s.name, value: s.id as string | null })),
  ]);

  // Data
  protected readonly currentRows = signal<ExamRow[]>([]);
  protected readonly total = signal(0);
  protected readonly loading = signal(true);

  /**
   * 取數失敗。**跟「清單長度 0」是兩件事** —— 這一頁的 `error` 分支本來就把
   * `currentRows` 設成 `[]`，於是失敗與「查無資料」在狀態上完全相同（#788）。
   */
  protected readonly loadFailed = signal(false);
  /**
   * 補習班考試的待登錄數。null＝還不知道（讀取中、換分校後新回應還沒回來、讀取失敗）——
   * 不能當 0，0 會讓開場說「成績都登完了」（#2964）
   */
  protected readonly academyTodoCount = signal<number | null>(null);
  /** 一筆都沒有（高） */
  protected readonly academyTodoNone = signal<number | null>(null);
  /** 登到一半（低）。school 沒有這一級 */
  protected readonly academyTodoPartial = signal<number | null>(null);
  protected readonly schoolTodoCount = signal(0);

  // Filters
  protected readonly examType = signal<ExamTypeFilter>('academy');
  /** 分校跟頂欄走（#1138）：頁內與手機篩選的分校下拉拿掉；只作用在校內考（段考看學校） */
  private readonly campusCtx = inject(CampusContextService);
  /** 頁內模式切換的同文件 VT（#1641 項 4） */
  private readonly viewTransition = injectViewTransition();
  private readonly optimisticRemove = injectOptimisticRemove();
  protected readonly campusId = this.campusCtx.id;
  protected readonly schoolId = signal<string | null>(null);
  protected readonly subjectId = signal<string | null>(null);
  /** 進頁停在「待處理」分頁（A6 `st.tab = 'pending'`） */
  protected readonly statusFilter = signal<StatusFilter>('todo');
  protected readonly searchText = signal('');
  protected readonly timeRange = signal<TimeRange>('all');

  protected readonly filterBadge = computed(() => {
    let count = 0;
    if (this.timeRange() !== 'all') count++;
    if (this.examType() === 'school' && this.schoolId()) count++;
    if (this.subjectId()) count++;
    if (this.statusFilter() !== 'all') count++;
    return count > 0 ? `篩選 (${count})` : '篩選';
  });

  /** 桌機「篩選」鈕上的條件數：連搜尋一起算（桌機的搜尋也收進浮層了） */
  protected readonly desktopFilterCount = computed(
    () =>
      (this.timeRange() !== 'all' ? 1 : 0) +
      (this.examType() === 'school' && this.schoolId() ? 1 : 0) +
      (this.subjectId() ? 1 : 0) +
      // 「待處理」分頁自己就是一個 statusFilter（todo 家族），不算使用者另外加的條件；
      // 狀態下拉只在「全部」分頁出現
      (this.tab() === 'all' && this.statusFilter() !== 'all' ? 1 : 0) +
      (this.searchText().trim() ? 1 : 0),
  );

  protected readonly filterPopoverRef = viewChild<Popover>('filterPopover');
  /** 篩選浮層開著與否（鈕的 aria-expanded）；外點擊關掉由 Popover 的 onHide 回寫 */
  protected readonly filtersOpen = signal(false);

  protected onFilterBtnClick(event: Event): void {
    this.filterPopoverRef()?.toggle(event);
  }

  // Pagination
  protected readonly currentPage = signal(1);
  protected readonly PAGE_SIZE = PAGE_SIZE;
  private readonly reloadToken = signal(0);
  /** 下一次列表重抓要不要變淡、列要不要帶名字（`reloadListAndCounts` 設、`loadExamRows` 取走） */
  private reloadMode = { quiet: false, rows: false };
  private latestListRequestId = 0;

  private readonly listQuery = computed(() => ({
    examType: this.examType(),
    campusId: this.campusId(),
    schoolId: this.schoolId(),
    subjectId: this.subjectId(),
    status: this.statusFilter(),
    searchText: this.searchText().trim(),
    timeRange: this.timeRange(),
    page: this.currentPage(),
    pageSize: this.PAGE_SIZE,
    reloadToken: this.reloadToken(),
  }));

  protected readonly totalRows = computed(() => this.total());

  protected readonly hasActiveFilters = computed(
    () =>
      (this.examType() === 'school' && this.schoolId() !== null) ||
      this.subjectId() !== null ||
      // 分頁本身（全部＝all、待處理＝todo）不算篩選；「只看還沒登的」等分級才算
      (this.statusFilter() !== 'all' && this.statusFilter() !== 'todo') ||
      this.searchText().trim() !== '' ||
      this.timeRange() !== 'all',
  );

  /** A6「待處理／全部」只是 statusFilter 的預設值（計畫席裁 #991 grades Q5：不分章） */
  protected readonly tab = computed(() =>
    this.statusFilter().startsWith('todo') ? 'pending' : 'all',
  );

  protected setTab(tab: 'pending' | 'all'): void {
    this.onStatusChange(tab === 'pending' ? 'todo' : 'all');
  }

  /** 進度條長度。`0／0`（沒有人要考）畫成空條，字照實顯示 */
  protected progressPct(row: AcademyExamRow): number {
    return row.expectedCount > 0 ? Math.min(100, (row.scoreCount / row.expectedCount) * 100) : 0;
  }

  /**
   * 補習班「待處理」分頁依進度分章（A6，#1314）；其他情況（全部分頁、學校考試）維持一張扁平列表。
   * 學校考試沒有分母，沒有「登到一半」。
   */
  protected readonly chapters = computed(() =>
    this.examType() === 'academy' && this.tab() === 'pending'
      ? chapterExamRows(this.currentRows())
      : null,
  );

  // 待辦提醒：active 且 scoreCount = 0
  protected readonly todoCount = computed(() => {
    return this.examType() === 'academy' ? this.academyTodoCount() : this.schoolTodoCount();
  });

  // Action menu
  protected readonly actionMenu = viewChild.required<PopupMenuComponent>('actionMenu');
  protected readonly selectedRow = signal<ExamRow | null>(null);
  protected readonly actionMenuItems = computed<MenuItem[]>(() => {
    const row = this.selectedRow();
    if (!row) return [];
    const items: MenuItem[] = [
      {
        label: '進入成績登錄',
        icon: 'pi pi-pencil',
        command: () => this.enterScoreEntry(row),
      },
      {
        label: '編輯基本資料',
        icon: 'pi pi-cog',
        disabled: row.status === 'closed',
        command: () => this.editExam(row),
      },
    ];
    // 完成後仍可修改（#1931，照 A6）：不需要「重新開啟」—— 端點先留著，沒有呼叫端了（計畫席 Q4）
    if (row.status === 'active') {
      items.push({
        label: '標記完成',
        icon: 'pi pi-check-circle',
        command: () => this.confirmCloseExam(row),
      });
    }
    items.push({ separator: true });
    items.push({
      label: '刪除',
      icon: 'pi pi-trash',
      danger: true,
      // 有成績也能按：按了說明要先清空、帶去成績登錄（#1100 #34，A6 exams「刪除」列）
      command: () => this.confirmDeleteExam(row),
    });
    return items;
  });

  // Create-exam 按鈕選項
  protected readonly createExamMenu = viewChild.required<PopupMenuComponent>('createExamMenu');
  protected readonly createMenuItems: MenuItem[] = [
    {
      label: '新增補習班考試',
      icon: 'pi pi-book',
      command: () => this.openCreateAcademyDialog(),
    },
    {
      label: '新增學校考試',
      icon: 'pi pi-calendar',
      command: () => this.openCreateSchoolDialog(),
    },
  ];

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  constructor() {
    this.campusCtx.use();
    // 換分校由 listQuery 的 effect 重查；這裡只把頁碼拉回第一頁（同一輪變更，只查一次）
    toObservable(this.campusId)
      .pipe(skip(1), takeUntilDestroyed())
      .subscribe(() => this.currentPage.set(1));
    effect(() => {
      const query = this.listQuery();
      this.loadExamRows(query);
    });
    // 「全部 #」：這個考試型態（補習班的跟頂欄分校）總共幾場，跟目前在哪個分頁無關
    effect(() => {
      const examType = this.examType();
      const campusId = this.campusId();
      this.reloadToken();
      untracked(() => this.loadAllCount(examType, campusId));
    });
    // 開場與「待登錄」分頁數跟頂欄分校走（#2962：原本只在進頁時打一次、不帶分校，數的是全機構）
    effect(() => {
      const campusId = this.campusId();
      this.reloadToken();
      untracked(() => this.loadAcademyTodoCount(campusId));
    });
  }

  /** 「全部」分頁鈕上的場數（A6 `全部 #`）：只要列表 API 的 total，取 1 筆 */
  protected readonly allCount = signal<number | null>(null);

  private loadAllCount(examType: ExamTypeFilter, campusId: string | null): void {
    const total$: Observable<number> =
      examType === 'academy'
        ? this.academyExamsService
            .list({ campusId: campusId ?? undefined, page: 1, pageSize: 1 })
            .pipe(map((res) => res.meta.total))
        : this.schoolExamsService.list({ page: 1, pageSize: 1 }).pipe(map((res) => res.meta.total));
    total$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (total) => this.allCount.set(total),
      error: () => this.allCount.set(null),
    });
  }

  ngOnInit(): void {
    this.refData.loadCampuses();
    this.refData.loadSubjects();
    this.loadSchools();
    this.loadSchoolTodoCount();
  }

  // ── Loaders ───────────────────────────────────────────────────────────
  private loadSchools(): void {
    this.schoolsService
      .list({ isActive: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.schools.set(res.data);
        },
        error: () => {
          this.messageService.add({
            severity: 'warn',
            summary: '學校清單載入失敗',
            detail: '請稍後重試',
          });
        },
      });
  }

  private academyTodoSub?: Subscription;

  private loadAcademyTodoCount(campusId: string | null): void {
    // 換分校時前一支還沒回來就取消，舊分校的數字不能蓋掉新的
    this.academyTodoSub?.unsubscribe();
    this.setAcademyTodo(null);
    this.academyTodoSub = this.academyExamsService
      .getTodoCount(campusId ?? undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.setAcademyTodo(res),
        // 讀不到＝不知道，不是「都登完了」
        error: () => this.setAcademyTodo(null),
      });
  }

  private setAcademyTodo(res: { count: number; none: number; partial: number } | null): void {
    this.academyTodoCount.set(res?.count ?? null);
    this.academyTodoNone.set(res?.none ?? null);
    this.academyTodoPartial.set(res?.partial ?? null);
  }

  /** 學校考試不分分校（學校段考跟著學校走），進頁打一次 */
  private loadSchoolTodoCount(): void {
    this.schoolExamsService
      .getTodoCount()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.schoolTodoCount.set(res.count),
        error: () => this.schoolTodoCount.set(0),
      });
  }

  private loadExamRows(query: {
    examType: ExamTypeFilter;
    campusId: string | null;
    schoolId: string | null;
    subjectId: string | null;
    status: StatusFilter;
    searchText: string;
    timeRange: TimeRange;
    page: number;
    pageSize: number;
    reloadToken: number;
  }): void {
    const requestId = ++this.latestListRequestId;
    const mode = this.reloadMode;
    this.reloadMode = { quiet: false, rows: false };
    if (!mode.quiet) this.loading.set(true);

    const dateFrom = this.resolveDateFrom(query.timeRange);
    // `todo` 家族三個值都是「還沒登完」，只是分不分級；它們都不是 exam 的
    // `status`（active/closed），所以不能傳進 `status` 參數
    // 明著列舉而不是 `startsWith('todo')` —— 後者對編譯器不縮小型別，
    // `status` 會帶著 todo 家族的值流進只吃 active/closed 的參數
    const isTodo =
      query.status === 'todo' || query.status === 'todo-none' || query.status === 'todo-partial';
    const status =
      query.status === 'active' || query.status === 'closed' ? query.status : undefined;
    const todo = isTodo ? true : undefined;
    const todoLevel =
      query.status === 'todo-none'
        ? 'none'
        : query.status === 'todo-partial'
          ? 'partial'
          : undefined;

    if (query.examType === 'academy') {
      this.academyExamsService
        .list({
          search: query.searchText || undefined,
          status,
          campusId: query.campusId ?? undefined,
          subjectId: query.subjectId ?? undefined,
          dateFrom,
          todo,
          todoLevel,
          page: query.page,
          pageSize: query.pageSize,
        })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (res) => {
            if (requestId !== this.latestListRequestId) return;
            // 舊內容（變淡中）平滑換成新資料（#1641 5b）
            this.viewTransition(
              () => {
                this.currentRows.set(
                  res.data.map((exam) => ({
                    kind: 'academy' as const,
                    id: exam.id,
                    name: exam.name,
                    examDate: exam.examDate,
                    status: exam.status,
                    examType: exam.examType,
                    ...academyScope(exam),
                    campusId: exam.campusId,
                    subjectId: exam.subjectId,
                    scoreCount: exam.scoreCount,
                    expectedCount: exam.expectedCount,
                    raw: exam,
                  })),
                );
                this.total.set(res.meta.total);
                this.loading.set(false);
              },
              { rows: mode.rows },
            );
          },
          error: () => {
            if (requestId !== this.latestListRequestId) return;
            this.currentRows.set([]);
            this.total.set(0);
            // **不再發 toast** —— 主體現在有常駐的失敗狀態（照 /admin/payments，#788）
            this.loadFailed.set(true);
            this.loading.set(false);
          },
        });
      return;
    }

    const schoolParams: SchoolExamListParams = {
      search: query.searchText || undefined,
      status: status as SchoolExamStatus | undefined,
      schoolId: query.schoolId ?? undefined,
      subjectId: query.subjectId ?? undefined,
      dateFrom,
      todo,
      page: query.page,
      pageSize: query.pageSize,
    };
    this.schoolExamsService
      .list(schoolParams)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (requestId !== this.latestListRequestId) return;
          this.viewTransition(
            () => {
              this.currentRows.set(
                res.data.map((exam) => ({
                  kind: 'school' as const,
                  id: exam.id,
                  name: exam.label,
                  examDate: exam.examDate,
                  status: exam.status,
                  scope: exam.schoolName
                    ? `${exam.schoolName} · ${exam.subjectId ? (exam.subjectName ?? '指定科目') : '全科目'}`
                    : exam.subjectId
                      ? (exam.subjectName ?? '指定科目')
                      : '全科目',
                  scoreCount: exam.scoreCount,
                  schoolId: exam.schoolId,
                  subjectId: exam.subjectId ?? null,
                  subjectName: exam.subjectName ?? null,
                  raw: exam,
                })),
              );
              this.total.set(res.meta.total);
              this.loading.set(false);
            },
            { rows: mode.rows },
          );
        },
        error: () => {
          if (requestId !== this.latestListRequestId) return;
          this.currentRows.set([]);
          this.total.set(0);
          // **不再發 toast** —— 主體現在有常駐的失敗狀態（照 /admin/payments，#788）
          this.loadFailed.set(true);
          this.loading.set(false);
        },
      });
  }

  // ── Filter handlers ───────────────────────────────────────────────────
  protected onExamTypeChange(value: ExamTypeFilter | null): void {
    this.viewTransition(() => this.applyExamType(value ?? 'academy'));
  }

  private applyExamType(next: ExamTypeFilter): void {
    // 切到 school 時把 academy 專屬的分級篩選降回不分級的「待登錄」——
    // 留著的話會送出一個 school 不認得的參數，結果是空清單，
    // **而空清單跟「真的沒有」長得一模一樣**
    if (next !== 'academy' && this.statusFilter().startsWith('todo')) {
      this.statusFilter.set('todo');
    }
    this.examType.set(next);
    this.currentPage.set(1);
  }

  protected onSubjectChange(value: string | null): void {
    this.subjectId.set(value);
    this.currentPage.set(1);
  }

  protected onSchoolChange(value: string | null): void {
    this.schoolId.set(value);
    this.currentPage.set(1);
  }

  protected onStatusChange(value: StatusFilter): void {
    this.statusFilter.set(value);
    this.currentPage.set(1);
  }

  /**
   * 統計卡點進去要篩到**它自己數的那一批**，不是「所有待登錄」——
   * 兩個數字對不起來時沒有任何東西會紅（#456 同族）。
   */
  protected onTodoBannerClick(tab: ExamKind, level: 'none' | 'partial' | null = null): void {
    this.examType.set(tab);
    this.statusFilter.set(
      level === null ? 'todo' : level === 'none' ? 'todo-none' : 'todo-partial',
    );
    this.currentPage.set(1);
  }

  protected onSearchChange(value: string): void {
    this.searchText.set(value);
    this.currentPage.set(1);
  }

  protected onTimeRangeChange(value: TimeRange | null): void {
    this.timeRange.set(value ?? 'all');
    this.currentPage.set(1);
  }

  protected clearFilters(): void {
    this.schoolId.set(null);
    this.subjectId.set(null);
    // 清除篩選留在原分頁（A6：只清條件，不換分頁）
    this.statusFilter.set(this.tab() === 'pending' ? 'todo' : 'all');
    this.searchText.set('');
    this.timeRange.set('all');
    this.currentPage.set(1);
  }

  protected openFilterDialog(): void {
    const ref = this.dialogService.open(ExamsFilterDialogComponent, {
      header: '篩選條件',
      width: 'var(--dlg-w-sm)',
      showHeader: false,
      modal: true,
      appendTo: this.overlayContainer || 'body',
      data: {
        initial: {
          examType: this.examType(),
          schoolId: this.schoolId(),
          subjectId: this.subjectId(),
          status: this.statusFilter(),
          timeRange: this.timeRange(),
        },
        options: {
          schoolOptions: this.schoolOptions(),
          subjectOptions: this.subjectOptions(),
          statusOptions: this.statusOptions(),
          examTypeOptions: this.examTypeOptions,
          timeRangeOptions: this.timeRangeOptions,
        },
      },
    });
    if (!ref) return;
    ref.onClose
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((result: ExamsFilterDialogResult | undefined) => {
        if (!result) return;
        if (result.cleared) {
          this.clearFilters();
          return;
        }
        this.examType.set(result.examType ?? this.examType());
        this.schoolId.set(result.schoolId ?? null);
        this.subjectId.set(result.subjectId ?? null);
        this.statusFilter.set(result.status ?? 'all');
        this.timeRange.set(result.timeRange ?? 'all');
        this.currentPage.set(1);
      });
  }

  /** 頁碼從 1 起算（app-pager） */
  protected onPage(page: number): void {
    this.currentPage.set(page);
  }

  private resolveDateFrom(range: TimeRange): string | undefined {
    if (range === 'all') return undefined;
    const months = range === '1m' ? 1 : range === '3m' ? 3 : 6;
    return format(subMonths(parseISO(this.clock.todayTaipei()), months), 'yyyy-MM-dd');
  }

  /**
   * `quiet`：刪除成功後的背景重抓 —— 畫面已經是「刪掉了」，不再變淡（#1641 5b 第 1 點）。
   * `rows`：新增／編輯／結束／重開造成的重抓，回應套上時那一列淡入、淡出或就地更新（換條件不帶）。
   * 列表是 `listQuery` 的 effect 觸發的，所以這兩個旗標放在欄位上、由下一次 `loadExamRows` 取走。
   */
  protected reloadListAndCounts({
    quiet = false,
    rows = false,
  }: { quiet?: boolean; rows?: boolean } = {}): void {
    this.reloadMode = { quiet, rows };
    this.loadFailed.set(false);
    this.reloadToken.update((v) => v + 1);
    this.loadSchoolTodoCount(); // 補習班的待登錄數由 reloadToken 的 effect 重打
  }

  // ── Row helpers ───────────────────────────────────────────────────────

  protected getAcademyTypeLabel(type: AcademyExamType): string {
    return ACADEMY_EXAM_TYPE_LABELS[type];
  }

  protected getSchoolDisplayName(row: ExamRow): string {
    if (row.kind !== 'school') return row.name;
    const typeLabel = schoolExamTypeLabel(row.raw.examType);
    const customName = row.raw.name?.trim();
    return customName ? `${typeLabel} · ${customName}` : typeLabel;
  }

  protected getStatusLabel(status: AcademyExamStatus | SchoolExamStatus): string {
    return status === 'active' ? '進行中' : '已結束';
  }

  protected getCampusName(row: ExamRow): string | null {
    if (row.kind !== 'academy' || !row.campusId) return null;
    return this.campuses().find((c) => c.id === row.campusId)?.name ?? null;
  }

  protected getSubjectName(row: ExamRow): string | null {
    if (row.kind !== 'academy' || !row.subjectId) return null;
    return this.subjects().find((s) => s.id === row.subjectId)?.name ?? null;
  }

  protected formatDate(date: string | null): string {
    if (!date) return '—';
    return date;
  }

  // ── Actions ───────────────────────────────────────────────────────────
  protected openActionMenu(event: MouseEvent, row: ExamRow): void {
    event.stopPropagation();
    this.selectedRow.set(row);
    this.actionMenu().toggle(event);
  }

  protected openCreateMenu(event: MouseEvent): void {
    this.createExamMenu().toggle(event);
  }

  protected enterScoreEntry(row: ExamRow): void {
    this.router.navigate(['/admin/grades/exams', row.kind, row.id, 'scores']);
  }

  protected editExam(row: ExamRow): void {
    if (row.kind === 'academy') {
      this.openAcademyDialog('edit', row.id);
    } else {
      this.openSchoolDialog('edit', row.id);
    }
  }

  protected openCreateAcademyDialog(): void {
    this.openAcademyDialog('create');
  }

  protected openCreateSchoolDialog(): void {
    this.openSchoolDialog('create');
  }

  private openAcademyDialog(mode: 'create' | 'edit', examId?: string): void {
    const ref = this.dialogService.open(AcademyExamFormDialogComponent, {
      header: mode === 'create' ? '新增補習班考試' : '編輯補習班考試',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      // 表單自己聚焦考試名稱（桌機）；PrimeNG 預設會聚焦第一個可聚焦元素＝關閉鈕
      focusOnShow: false,
      appendTo: this.overlayContainer || 'body',
      data: { mode, examId },
    });
    if (!ref) return;
    ref.onClose
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((result: AcademyExamFormDialogResult | undefined) => {
        if (result) this.reloadListAndCounts({ rows: true });
      });
  }

  private openSchoolDialog(mode: 'create' | 'edit', examId?: string): void {
    const ref = this.dialogService.open(SchoolExamFormDialogComponent, {
      header: mode === 'create' ? '新增學校考試' : '編輯學校考試',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { mode, examId },
    });
    if (!ref) return;
    ref.onClose
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((result: SchoolExamFormDialogResult | undefined) => {
        if (result) this.reloadListAndCounts({ rows: true });
      });
  }

  protected confirmCloseExam(row: ExamRow): void {
    this.openConfirmDialog(
      '標記完成',
      {
        message: `把「${row.name}」標記完成？完成後仍可修改，改過的會記在操作紀錄。`,
        acceptLabel: '標記完成',
        acceptSeverity: 'warn',
      },
      () => this.closeExam(row),
    );
  }

  private closeExam(row: ExamRow): void {
    const call$ =
      row.kind === 'academy'
        ? this.academyExamsService.close(row.id)
        : this.schoolExamsService.close(row.id);
    call$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.messageService.add({
          severity: 'success',
          summary: `「${row.name}」已標記完成`,
        });
        this.reloadListAndCounts({ rows: true });
      },
      error: () => {
        this.messageService.add({
          severity: 'error',
          summary: '操作失敗',
          detail: '無法標記完成，請稍後再試',
        });
      },
    });
  }

  /**
   * 有成績的考試 API 刻意擋（`HAS_SCORES`，使用者 10-23 裁定維持）—— 不是停用選單讓人猜為什麼，
   * 而是說清楚要先清空成績、直接帶去成績登錄（#1100 #34，A6 exams）。
   */
  protected confirmDeleteExam(row: ExamRow): void {
    if (row.scoreCount > 0) {
      this.openConfirmDialog(
        `還不能刪除「${row.name}」`,
        {
          message: `這場考試已有 ${row.scoreCount} 筆成績。要先到成績登錄把成績清空，才能刪除考試。`,
          acceptLabel: '去成績登錄',
          acceptSeverity: 'secondary',
        },
        () => this.enterScoreEntry(row),
      );
      return;
    }
    this.openConfirmDialog(
      `刪除「${row.name}」`,
      {
        message: '這場考試還沒有成績。刪除後無法復原。',
        acceptLabel: '刪除',
        acceptSeverity: 'danger',
      },
      () => this.deleteExam(row),
    );
  }

  /**
   * 樂觀刪除（#1641 5b 第 1 點）：按下就淡出，失敗放回並說明。
   * 有成績的考試不會走到這裡（`confirmDeleteExam` 改帶去成績登錄），所以「被佔用而刪不掉」很少見。
   */
  private deleteExam(row: ExamRow): void {
    const call$ =
      row.kind === 'academy'
        ? this.academyExamsService.delete(row.id)
        : this.schoolExamsService.delete(row.id);
    this.optimisticRemove(
      this.currentRows,
      (r) => r.kind === row.kind && r.id === row.id,
      call$.pipe(takeUntilDestroyed(this.destroyRef)),
      {
        next: () => {
          this.messageService.add({
            severity: 'success',
            summary: '已刪除',
            detail: `「${row.name}」已刪除`,
          });
          this.reloadListAndCounts({ quiet: true, rows: true });
        },
        error: () => {
          this.messageService.add({
            severity: 'error',
            summary: '刪除失敗',
            detail: '無法刪除考試（可能已有成績紀錄）',
          });
        },
      },
    );
  }

  private openConfirmDialog(header: string, data: ConfirmDialogData, onAccept: () => void): void {
    const ref = this.dialogService.open(ConfirmDialogComponent, {
      header,
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data,
    });
    if (!ref) return;
    ref.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((result) => {
      if (result) onAccept();
    });
  }
}
