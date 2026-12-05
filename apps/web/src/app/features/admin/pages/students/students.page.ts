import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { ReloadVeilComponent } from '@shared/components/reload-veil/reload-veil.component';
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
  catchError,
  debounceTime,
  filter,
  firstValueFrom,
  forkJoin,
  map,
  of,
  skip,
  switchMap,
  take,
} from 'rxjs';
import type { Observable } from 'rxjs';
import { CommonModule, DOCUMENT } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';

// PrimeNG
import { ButtonModule } from 'primeng/button';
import { FilterPanelComponent } from '@shared/components/filter-panel/filter-panel.component';
import {
  ActiveFiltersComponent,
  type ActiveFilter,
} from '@shared/components/active-filters/active-filters.component';
import { MessageService } from 'primeng/api';
import { AuthService } from '@core/auth.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { OrgSettingsService } from '@core/org-settings.service';
import type { MenuItem } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { TooltipModule } from 'primeng/tooltip';
import { SkeletonModule } from 'primeng/skeleton';
import { InputTextModule } from 'primeng/inputtext';
import { IconFieldModule } from 'primeng/iconfield';
import { InputIconModule } from 'primeng/inputicon';

// Services
import {
  StudentsService,
  Student,
  StudentListResponse,
  GradeLevel,
  StudentTodayFilter,
  StudentTodayState,
  GRADE_LEVEL_LABELS,
} from '@core/students.service';
import { StudentsFilterStateService } from './students-filter-state.service';
import { dialogStepsActive } from '@shared/components/dialog-steps/dialog-steps.component';
import { OverlayContainerService } from '@core/overlay-container.service';
import { RouteObj, RoutesCatalog } from '@core/smart-enums/routes-catalog';

// Shared
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { ConfirmDialogComponent } from '@shared/components/confirm-dialog/confirm-dialog.component';
import type { ConfirmDialogData } from '@shared/components/confirm-dialog/confirm-dialog.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';

// Local
import { StudentFormDialogComponent } from './student-form-dialog.component';
import { printCheckinCards, printFailureMessage } from './checkin-cards';
import { CheckinCardsService } from '@core/checkin-cards.service';
import {
  PrintCardsDialogComponent,
  type PrintCardsDialogData,
} from './print-cards-dialog/print-cards-dialog.component';

/**
 * 名冊一次載完（#2651 N-6）：每頁 100（`GET /api/students` 的 pageSize 上限）抓到齊。
 * 補習班規模是數十到一兩百位，名冊本身就是頁面，不分頁、不翻頁。
 */
const FETCH_ALL_PAGE_SIZE = 100;
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import {
  CampusChipsComponent,
  NO_CAMPUS_SELECTION,
  campusScopeText,
  type CampusChipSelection,
  type CampusCounts,
} from '@shared/components/campus-chips/campus-chips.component';
import { ChapterHeadComponent } from '@shared/components/chapter-head/chapter-head.component';
import { FilterToggleComponent } from '@shared/components/filter-toggle/filter-toggle.component';
import {
  PageActionsComponent,
  type PageAction,
} from '@shared/components/page-actions/page-actions.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';

type StudentStatusFilter = 'active' | 'inactive' | 'all';

const TAIPEI_TIME = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const STATUS_TO_IS_ACTIVE: Record<StudentStatusFilter, boolean | undefined> = {
  active: true,
  inactive: false,
  all: undefined,
};

const taipeiTime = (iso: string): string => TAIPEI_TIME.format(new Date(iso));

@Component({
  selector: 'app-students',
  standalone: true,
  imports: [
    CampusChipsComponent,
    TextSwapDirective,
    SkeletonComponent,
    ReloadVeilComponent,
    FilterPanelComponent,
    ActiveFiltersComponent,
    PageActionsComponent,
    PageOpenComponent,
    ChapterHeadComponent,
    FilterToggleComponent,
    RouterLink,
    CommonModule,
    FormsModule,
    ButtonModule,
    TooltipModule,
    SkeletonModule,
    InputTextModule,
    IconFieldModule,
    InputIconModule,
    EmptyStateComponent,
    LoadFailedComponent,
    PopupMenuComponent,
  ],
  providers: [DialogService],
  templateUrl: './students.page.html',
  host: { '(document:keydown)': 'focusSearchOnSlash($event)' },
})
export class StudentsPage implements OnInit {
  private readonly destroyRef = inject(DestroyRef);
  private readonly filterState = inject(StudentsFilterStateService);
  /** 重抓的資料平滑換上；增刪改造成的重抓帶 rows，那一列淡入或淡出（#1641 5b） */
  private readonly viewTransition = injectViewTransition();
  /** 這一輪重抓是增刪改造成的 —— 回應套上時列表帶名字（篩選、換頁不帶） */
  private reloadRows = false;
  private readonly studentsService = inject(StudentsService);

  /** 搜尋輸入 —— 節流 + 去重之後才進 `loadStudents()`（#659） */
  private readonly searchInput = new Subject<string>();
  /**
   * **所有**取數都經過這裡，然後 `switchMap` 出去。
   *
   * `debounce` 只解一半：打字慢的人（每次間隔超過 300ms）仍然會送出多支請求，
   * 而它們回來的順序不保證 —— **先發的後到就會蓋掉畫面**，而畫面上的輸入框
   * 顯示的是最新的字。使用者看到「陳小華」配「陳」的結果，
   * 而且**它不會自己追上**（沒有任何後續事件會重查）。
   *
   * 讓每一個取數都走同一條 `switchMap`，新的一發就取消舊的那一支。
   */
  private readonly loadRequests = new Subject<void>();
  private readonly messageService = inject(MessageService);
  private readonly dialogService = inject(DialogService);
  private readonly document = inject(DOCUMENT);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly router = inject(Router);
  private readonly auth = inject(AuthService);
  private readonly orgSettings = inject(OrgSettingsService);
  private readonly refData = inject(ReferenceDataService);

  private readonly checkinCards = inject(CheckinCardsService);

  /**
   * 到班卡（#1100 #42，計畫席 10-28）：重印 `basic_operations` 就可以；第一次發卡（新開）要
   * `manage_students` —— 那由後端判（只有前者的人印到沒卡的學生會被整批擋下並說明）
   */
  protected readonly canPrintCards =
    this.auth.hasPermission('basic_operations') || this.auth.hasPermission('manage_students');
  /** 卡片篩選的選項：有卡片權限才有（A6 沒畫，R5） */
  protected readonly cardFilterOptions = computed(() =>
    this.canPrintCards
      ? [
          { value: null, label: '全部' },
          { value: 'without' as const, label: '還沒換新卡' },
          { value: 'today' as const, label: '今天發的卡' },
        ]
      : [],
  );
  private cardFilterLabel(): string {
    const v = this.cardFilter();
    return v ? this.cardFilterOptions().find((o) => o.value === v)!.label : '';
  }
  /** 新開卡（含批次發卡，#2053）：`manage_students` */
  protected readonly canIssueCards = this.auth.hasPermission('manage_students');

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  readonly page = input.required<RouteObj>();
  // State
  readonly students = signal<Student[]>([]);
  readonly loading = signal(true);

  /**
   * 取數失敗。**跟 `students().length === 0` 是兩件事** —— `catchError` 回 `EMPTY`
   * 之後兩者在狀態上相同，而畫面只看狀態，於是失敗會被渲染成「尚未有學生資料」（#788）。
   */
  readonly loadFailed = signal(false);
  readonly searchQuery = signal('');
  readonly selectedGrade = signal<GradeLevel | null>(null);
  readonly summary = signal<StudentListResponse['summary']>({
    total: 0,
    activeCount: 0,
    byGrade: [],
    campusCounts: null,
  });

  /** 分校 chip（12-05）：學生的分校＝報名所在分校；跨校的學生兩邊都在。預設全部 */
  protected readonly campusSelection = signal<CampusChipSelection>(NO_CAMPUS_SELECTION);
  protected readonly campusCounts = computed<CampusCounts | null>(
    () => this.summary().campusCounts,
  );
  protected readonly chipCampuses = this.refData.campuses;
  protected readonly campusPicked = computed(
    () => this.campusSelection().campusIds.length > 0 || this.campusSelection().unassigned,
  );
  /** 色面下那一行：全部分校 · 各校人數／篩選：景美分校（全部 N 位）／只顯示 X 的學生 */
  protected readonly campusLine = computed(() =>
    campusScopeText(this.chipCampuses(), this.campusCounts(), this.campusSelection(), {
      noun: '學生',
      unit: '位',
      unassignedLabel: '未報名',
      unassignedSentence: (n) => `${n} 位還沒報名`,
    }),
  );
  protected readonly total = signal(0);
  /** 預設只列在籍（A6 名冊沒有「停用」；要看停用的人在篩選面板第三列，#1314 SL 裁定） */
  protected readonly statusFilter = signal<StudentStatusFilter>('active');
  protected readonly todayFilter = signal<StudentTodayFilter | null>(null);
  /** 年級跟學制對不上（#1820 設計稿 §4）：學年升級後要改學校的學生，升級完也找得到 */
  protected readonly schoolMismatch = signal(false);
  /**
   * 卡片篩選（三選一）：`without`＝沒有有效到班卡（#2053，第一次全校發卡時找人）；
   * `today`＝今天發的卡（#2267，發卡後列印被關掉或印失敗，找回那批重印）
   */
  protected readonly cardFilter = signal<'without' | 'today' | null>(null);

  /**
   * 今日到班各狀態人數。後端只有第一頁（或帶 `today` 時）才算，翻到第 2 頁會回 null ——
   * 留著上一次算到的，篩選面板與標題才不會翻頁就掉數字。
   */
  protected readonly todayCounts = signal<Record<StudentTodayFilter, number> | null>(null);
  /**
   * 這個分校是不是逐堂點名（後端回 `today: null` 且是第一頁）。是的話「今天」那列整排灰掉並說明，
   * 不讓使用者按下去吃 400（`TODAY_UNSUPPORTED_MODE`）。
   */
  protected readonly todayUnsupported = signal(false);

  protected readonly todayOptions: { value: StudentTodayFilter | null; label: string }[] = [
    { value: null, label: '全部' },
    { value: 'any', label: '今天有課' },
    { value: 'arrived', label: '已到' },
    { value: 'not_yet', label: '還沒到' },
    { value: 'missing', label: '該到沒到' },
    { value: 'on_leave', label: '請假' },
  ];

  protected readonly statusOptions: { value: StudentStatusFilter; label: string }[] = [
    { value: 'active', label: '在籍' },
    { value: 'inactive', label: '已停用' },
    { value: 'all', label: '全部' },
  ];

  protected readonly gradeLabels = GRADE_LEVEL_LABELS;

  // Computed
  readonly activeStudentCount = computed(() => this.summary().activeCount);

  /** 手機的「篩選：全部」面板開合與摘要；桌機也渲染（A6 的篩選鈕） */
  protected readonly filtersOpen = signal(false);
  protected readonly filterSummary = computed(() => {
    const grade = this.selectedGrade();
    const today = this.todayFilter();
    const status = this.statusFilter();
    const parts = [
      grade ? GRADE_LEVEL_LABELS[grade] : '',
      today ? this.todayOptions.find((o) => o.value === today)!.label : '',
      status === 'active' ? '' : status === 'inactive' ? '已停用' : '含停用',
      this.schoolMismatch() ? '年級跟學制對不上' : '',
      this.cardFilterLabel(),
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : '全部';
  });
  protected readonly hasFilter = computed(
    () =>
      this.selectedGrade() !== null ||
      this.todayFilter() !== null ||
      this.statusFilter() !== 'active' ||
      this.schoolMismatch() ||
      this.cardFilter() !== null,
  );
  /** 手機的已套用條件 chip（#2206）：跟 filterSummary 同一組條件，一顆一個 */
  protected readonly activeFilters = computed<ActiveFilter[]>(() => {
    const grade = this.selectedGrade();
    const today = this.todayFilter();
    const status = this.statusFilter();
    const list: ActiveFilter[] = [];
    if (today)
      list.push({ key: 'today', label: this.todayOptions.find((o) => o.value === today)!.label });
    if (grade) list.push({ key: 'grade', label: GRADE_LEVEL_LABELS[grade] });
    if (status !== 'active')
      list.push({ key: 'status', label: status === 'inactive' ? '已停用' : '含停用' });
    if (this.schoolMismatch()) list.push({ key: 'school', label: '年級跟學制對不上' });
    if (this.cardFilter()) list.push({ key: 'card', label: this.cardFilterLabel() });
    return list;
  });

  protected removeFilter(key: string): void {
    if (key === 'today') this.onTodayChange(null);
    else if (key === 'grade') this.onGradeChange(null);
    else if (key === 'status') this.onStatusFilterChange('active');
    else if (key === 'school') this.onSchoolMismatchChange(false);
    else if (key === 'card') this.onCardFilterChange(null);
  }

  /** 搜尋或任何篩選生效：色面標題改「符合篩選的 N 位」，名冊上方出現「顯示 N 位 · 清除篩選」 */
  protected readonly narrowed = computed(() => this.searchQuery() !== '' || this.hasFilter());

  /** 年級列各鈕的人數。「全部」＝各章加總（byGrade 不吃 grade，所以選了年級也對） */
  protected readonly gradeOptions = computed(() => {
    const byGrade = this.summary().byGrade;
    return [
      {
        value: null as GradeLevel | null,
        label: '全部',
        count: byGrade.reduce((n, g) => n + g.count, 0),
      },
      ...byGrade
        .filter((g) => g.count > 0 || g.grade === this.selectedGrade())
        .map((g) => ({
          value: g.grade as GradeLevel | null,
          label: GRADE_LEVEL_LABELS[g.grade],
          count: g.count,
        })),
    ];
  });

  /** 名冊依年級切成章。列表由後端先依年級再依姓名排（#1314 SL），同年級一定相鄰 */
  protected readonly chapters = computed(() => {
    const result: { grade: GradeLevel; rows: Student[] }[] = [];
    for (const student of this.students()) {
      const last = result.at(-1);
      if (last && last.grade === student.grade) last.rows.push(student);
      else result.push({ grade: student.grade, rows: [student] });
    }
    return result;
  });

  /** 章名旁的人數：`byGrade` 吃搜尋與其他篩選、不吃年級，所以搜尋中也對得上底下的列 */
  protected chapterTally(grade: GradeLevel): number | null {
    return this.summary().byGrade.find((g) => g.grade === grade)?.count ?? null;
  }

  /** 名字右邊只用字（A6）：到班時間、還沒到、該到沒到（紅）、請假；今天沒課的人是 null */
  protected todayMeta(student: Student): { text: string; missing: boolean } | null {
    const status = student.todayStatus;
    if (!status) return null;
    const text: Record<StudentTodayState, string> = {
      arrived: status.arrivedAt ? `${taipeiTime(status.arrivedAt)} 到` : '已到',
      not_yet: '還沒到',
      missing: '該到沒到',
      on_leave: '請假',
    };
    return { text: text[status.state], missing: status.state === 'missing' };
  }

  protected readonly flagLabels = {
    pending_payment: '待繳費',
    suspended: '暫停',
    withdrawal: '退班',
  } as const;

  /** 暫停／退班／停用的人整格淡化（A6 `who--quiet`） */
  protected isQuiet(student: Student): boolean {
    return (
      !student.isActive ||
      student.enrollmentState === 'suspended' ||
      student.enrollmentState === 'withdrawal'
    );
  }

  /**
   * 到班卡（#2621 C-10／C-11）：範圍是**符合篩選的全部**，不是這一頁。原本收在只有一項的「⋯」，
   * 改成有字的鈕。缺卡人數要抓齊才知道，字只看「有沒有人要發新卡」的跡象（本頁有缺卡、或篩的就是沒卡的）
   */
  protected readonly cardAction = computed(() => {
    if (!this.canPrintCards || this.students().length === 0) return null;
    const scope = this.narrowed() ? `符合篩選的 ${this.total()} 位` : `全部 ${this.total()} 位`;
    const issuing =
      this.canIssueCards &&
      (this.cardFilter() === 'without' || this.students().some((s) => s.hasActiveCard === false));
    const verb = issuing ? '發卡並列印' : '列印到班卡';
    return { label: `${verb}（${scope}）`, short: `${verb} · ${this.total()} 位` };
  });

  protected requestPrintFiltered(): void {
    const ref = this.dialogService.open(PrintCardsDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        load: () => this.fetchAllFiltered(),
        canIssue: this.canIssueCards,
      } satisfies PrintCardsDialogData,
    });
    // 主鈕的 close 是同步發的：列印視窗跟點擊同一個 tick 開
    ref?.onClose.subscribe((students?: readonly Student[]) => {
      if (students?.length) this.printCards(students);
    });
  }

  /** 撥號只是 tel: 連結，**不記任何「已聯絡」**（計畫席 12-01；儀表板 C-04 的教訓） */
  protected dial(phone: string): void {
    this.document.location.href = `tel:${phone}`;
  }

  /** 主要家長是誰（API 的 parentNames 依 is_primary 排過，第一位就是電話的主人） */
  protected primaryParent(student: Student): string {
    return student.parentNames[0] ?? `${student.name} 的家長`;
  }

  /**
   * 桌機的電話鈕是複製（#2735 R4-4）：櫃台坐桌機、用桌上電話撥，tel: 在桌機叫不起東西，
   * 號碼又只在 aria-label 與 ⋯ 選單裡。一樣不記「已聯絡」。
   */
  protected copyPhone(student: Student, phone: string): void {
    navigator.clipboard
      .writeText(phone)
      .then(() =>
        this.messageService.add({
          severity: 'success',
          summary: `已複製${this.primaryParent(student)}的電話`,
        }),
      )
      .catch(() =>
        this.messageService.add({ severity: 'warn', summary: '無法自動複製，請選取號碼複製' }),
      );
  }

  /**
   * 名字下的副行：平常只寫學校（#2651，同名分得開；主要家長由模板另接、只在手機，#2735 R4-4）；
   * 搜尋或篩選時帶全部家長（#2621 C-13），搜的是數字再帶主要家長電話
   */
  protected subLine(student: Student): string {
    const school = student.school?.shortName ?? student.school?.name;
    if (!this.narrowed()) return school ?? '';
    const parts = [
      school,
      student.parentNames.join('、'),
      /\d/.test(this.searchQuery()) ? student.primaryParentPhone : null,
    ];
    return parts.filter(Boolean).join(' · ');
  }

  // Action menu
  protected readonly actionMenu = viewChild.required<PopupMenuComponent>('actionMenu');
  private readonly searchBox = viewChild<ElementRef<HTMLInputElement>>('searchBox');

  /** #2651 D H7：輸入框外按「/」跳到搜尋（對話框、輸入框裡的「/」照打字） */
  protected focusSearchOnSlash(event: KeyboardEvent): void {
    if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]'))
      return;
    const box = this.searchBox()?.nativeElement;
    if (!box) return;
    event.preventDefault();
    box.focus();
  }
  protected readonly selectedStudent = signal<Student | null>(null);
  protected readonly actionMenuItems = computed<MenuItem[]>(() => {
    const student = this.selectedStudent();
    if (!student) return [];
    const phone = student.primaryParentPhone;
    return [
      // #2621 C-12：手機上聯絡家長的入口；只撥號，不寫紀錄
      ...(phone
        ? [{ label: `打給家長 ${phone}`, icon: 'pi pi-phone', command: () => this.dial(phone) }]
        : []),
      {
        label: '學生詳情',
        icon: 'pi pi-arrow-right',
        command: () => this.navigateToDetail(student),
      },
      { separator: true },
      { label: '編輯', icon: 'pi pi-pencil', command: () => this.openEditDialog(student) },
      ...(this.canPrintCards
        ? [
            {
              label: '列印到班卡',
              icon: 'pi pi-qrcode',
              command: () => this.requestPrintCards([student]),
            },
          ]
        : []),
      ...(student.isActive
        ? [
            { separator: true },
            { label: '停用', icon: 'pi pi-lock', command: () => this.confirmDeactivate(student) },
          ]
        : []),
      { separator: true },
      {
        label: student.hasEnrollments ? '已有報名紀錄，無法刪除' : '刪除學生',
        icon: 'pi pi-trash',
        disabled: student.hasEnrollments,
        danger: true,
        command: () => this.confirmDelete(student),
      },
    ];
  });

  protected openActionMenu(event: MouseEvent, student: Student): void {
    this.selectedStudent.set(student);
    this.actionMenu().toggle(event);
  }

  constructor() {
    // 分校 chip（12-05）：學生頁不跟頂欄分校走（不呼叫 campusCtx.use()，頂欄的分校切換在這頁隱藏）。
    // 初次載入由 ngOnInit 做；這裡只管之後按 chip
    this.refData.loadCampuses();
    toObservable(this.campusSelection)
      .pipe(skip(1), takeUntilDestroyed())
      .subscribe(() => {
        this.loadStudents();
      });
  }

  ngOnInit(): void {
    // 還原上次離開時的篩選（#2396 L4），離開時存回
    const fs = this.filterState;
    this.searchQuery.set(fs.searchQuery);
    this.selectedGrade.set(fs.selectedGrade);
    this.statusFilter.set(fs.statusFilter);
    this.todayFilter.set(fs.todayFilter);
    this.schoolMismatch.set(fs.schoolMismatch);
    this.cardFilter.set(fs.cardFilter);
    this.destroyRef.onDestroy(() => {
      fs.searchQuery = this.searchQuery();
      fs.selectedGrade = this.selectedGrade();
      fs.statusFilter = this.statusFilter();
      fs.todayFilter = this.todayFilter();
      fs.schoolMismatch = this.schoolMismatch();
      fs.cardFilter = this.cardFilter();
    });
    // 到班卡上要印補習班名；視窗得在點擊當下開，不能等這裡（見 printCards）
    if (this.canPrintCards && this.orgSettings.status() === 'unloaded') this.orgSettings.load();
    this.setupLoadPipeline();

    // 搜尋：節流 + 去重，然後才觸發取數。
    // `distinctUntilChanged` 擋的是「同一個字重複送」——例如中文輸入法組字過程中
    // 送出同樣的中間值，或使用者貼上同樣的內容。
    this.searchInput
      // 去重對照**目前生效的查詢**而不是上一次輸入：「清除篩選」會直接把 `searchQuery` 清掉，
      // 之後再打同一個字要送得出去（`distinctUntilChanged` 記的是上一次輸入，清除不會更新它）
      .pipe(
        debounceTime(300),
        filter((value) => value !== this.searchQuery()),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((value) => {
        this.searchQuery.set(value);
        this.loadStudents();
      });

    this.loadStudents();
  }

  /**
   * 觸發取數。實際的請求在 `ngOnInit` 的那條 `switchMap` 管線裡（#659）。
   * `quiet`：刪除成功後的背景重抓 —— 畫面已經是「刪掉了」，不再變淡（#1641 5b 第 1 點）。
   * `rows`：新增／編輯／停用造成的重抓，回應套上時那一列淡入、淡出或換章（篩選不帶）。
   */
  loadStudents({ quiet = false, rows = false }: { quiet?: boolean; rows?: boolean } = {}): void {
    this.reloadRows = rows;
    if (!quiet) this.loading.set(true);
    this.loadFailed.set(false);
    this.loadRequests.next();
  }

  /** 列表與「發到班卡」抓齊名單共用同一組篩選 —— 兩邊各寫一份，篩選一加就對不上 */
  private listParams(page: number, pageSize: number) {
    return {
      search: this.searchQuery() || undefined,
      grade: this.selectedGrade() ?? undefined,
      page,
      pageSize,
      isActive: STATUS_TO_IS_ACTIVE[this.statusFilter()],
      today: this.todayFilter() ?? undefined,
      schoolMismatch: this.schoolMismatch() || undefined,
      withoutCard: this.cardFilter() === 'without' || undefined,
      cardIssuedToday: this.cardFilter() === 'today' || undefined,
      campusIds: this.campusSelection().campusIds,
      includeUnassigned: this.campusSelection().unassigned,
    };
  }

  /**
   * 符合目前篩選的全部學生：先抓第 1 頁（統計只有第 1 頁算），知道總數後其餘頁一起抓，
   * 回第 1 頁的回應、`data` 換成全部（#2651 N-6；到班卡的 #2621 C-10 也用它）
   */
  private fetchAll(): Observable<StudentListResponse> {
    const page = (n: number) =>
      this.studentsService.list(this.listParams(n, FETCH_ALL_PAGE_SIZE)).pipe(take(1));
    return page(1).pipe(
      switchMap((first) => {
        const pages = Math.ceil(first.meta.total / FETCH_ALL_PAGE_SIZE);
        if (pages <= 1) return of(first);
        return forkJoin(Array.from({ length: pages - 1 }, (_, i) => page(i + 2))).pipe(
          map((rest) => ({ ...first, data: [first, ...rest].flatMap((r) => r.data) })),
        );
      }),
    );
  }

  private fetchAllFiltered(): Promise<Student[]> {
    return firstValueFrom(this.fetchAll()).then((res) => res.data);
  }

  private setupLoadPipeline(): void {
    this.loadRequests
      .pipe(
        switchMap(() =>
          this.fetchAll()
            // **`catchError` 必須在內層，不能掛在外層 `pipe` 上。**
            // 所有取數收進單一管線之後，內層的 error 會終止外層 ——
            // **一次網路錯誤就讓這一頁再也載入不了任何東西**，而畫面上只有一則
            // toast，看起來像「這次失敗了」不是「這一頁壞了」。
            // 由 spec 的「一次請求失敗之後…」那條釘住（#689）。
            .pipe(
              catchError((err) => {
                // 逐堂點名的分校不支援「今天」篩選：退回不篩、重查，不讓整頁變成載入失敗
                if (err?.error?.code === 'TODAY_UNSUPPORTED_MODE') {
                  this.todayUnsupported.set(true);
                  this.todayFilter.set(null);
                  this.loadStudents();
                  return EMPTY;
                }
                console.error('Failed to load students', err);
                // **不再發 toast** —— 主體現在有常駐的失敗狀態（照 /admin/payments 的正例）。
                // 一則會消失的 toast 加上一個留著的錯誤畫面，兩個訊號互相矛盾（#788）。
                this.loadFailed.set(true);
                this.loading.set(false);
                // `EMPTY` 照舊 —— 它是 #689 的修法，拆掉會讓整條管線死在第一次錯誤上。
                return EMPTY;
              }),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res: StudentListResponse) => {
        this.viewTransition(
          () => {
            this.students.set(res.data);
            this.total.set(res.meta.total);
            this.summary.set(res.summary);
            // null 也要寫進去（#2735 B）：只在有值時才寫，換到逐堂點名的分校後色面會留著上一個範圍的數字
            this.todayCounts.set(res.summary.today ?? null);
            // 回的是第 1 頁的統計：today 是 null＝這個分校不支援
            this.todayUnsupported.set(!res.summary.today);
            this.loading.set(false);
          },
          { rows: this.reloadRows },
        );
        this.reloadRows = false;
      });
  }

  protected onSearchChange(value: string): void {
    this.searchInput.next(value);
  }

  protected onGradeChange(grade: GradeLevel | null): void {
    this.selectedGrade.set(grade);
    this.loadStudents();
  }

  protected onTodayChange(value: StudentTodayFilter | null): void {
    if (this.todayUnsupported()) return;
    this.todayFilter.set(value);
    this.loadStudents();
  }

  protected onStatusFilterChange(value: StudentStatusFilter): void {
    this.statusFilter.set(value);
    this.loadStudents();
  }

  protected onSchoolMismatchChange(value: boolean): void {
    this.schoolMismatch.set(value);
    this.loadStudents();
  }

  protected onCardFilterChange(value: 'without' | 'today' | null): void {
    this.cardFilter.set(value);
    this.loadStudents();
  }

  /** 頁面上的「清除篩選」：搜尋與所有篩選一起清（只清篩選、搜尋還在，使用者會以為沒清乾淨） */
  protected clearFilters(): void {
    this.searchQuery.set('');
    // chip 也放回全部（chip 那條 toObservable 會再發一次 loadStudents，switchMap 收成一支）
    this.campusSelection.set(NO_CAMPUS_SELECTION);
    this.clearPanelFilters();
  }

  /**
   * 抽屜的「清除」只清篩選條件、不清搜尋框（計畫席 11-03 裁定，#2206 ①b）：
   * 搜尋框在抽屜外，在抽屜裡按清除卻把外面打的字無聲清掉，會讓人困惑
   */
  protected clearPanelFilters(): void {
    this.selectedGrade.set(null);
    this.todayFilter.set(null);
    this.statusFilter.set('active');
    this.schoolMismatch.set(false);
    this.cardFilter.set(null);
    this.loadStudents();
  }

  protected navigateToDetail(student: Student): void {
    this.router.navigate([RoutesCatalog.ADMIN_STUDENTS.absolutePath, student.id]);
  }

  protected readonly primaryAction: PageAction = { label: '新增學生', icon: 'pi pi-plus' };

  /**
   * 印到班卡（#1127 B）。「本頁」＝目前篩選與分頁下畫面上這些人 —— 開學一次發一個班的做法是
   * 篩年級、把每頁筆數拉大再印，不另做勾選。
   * **視窗在點擊同一個 tick 開**（`printCheckinCards` 先開再等 QR），補習班名要先載好，所以 ngOnInit 預載設定。
   */
  /**
   * 印卡入口（#2053 批次發卡）：有卡的重印同一張；沒卡的要新開 —— 新開＝發身分憑證，
   * 要 `manage_students`，而且**先確認**（幾位新開、幾位重印）。
   * 只有重印權限的人：略過沒卡的、照印有卡的，並說明略過了誰（後端也會擋，這裡是不讓人按到必然失敗的鈕）。
   * 確認框的「確定」是一次點擊，`printCards` 在它的同一個 tick 開視窗（同學生詳情的補發）。
   */
  protected requestPrintCards(students: readonly Student[]): void {
    const lacking = students.filter((s) => s.hasActiveCard === false);
    if (!this.canIssueCards) {
      const printable = students.filter((s) => s.hasActiveCard !== false);
      if (lacking.length > 0) {
        this.messageService.add({
          severity: 'info',
          summary: `略過 ${lacking.length} 位還沒有到班卡的學生`,
          detail: '第一次發卡要有「學生管理」權限的人來印',
        });
      }
      if (printable.length > 0) this.printCards(printable);
      return;
    }
    if (lacking.length === 0) {
      this.printCards(students);
      return;
    }
    const reprint = students.length - lacking.length;
    this.openConfirmDialog(
      '發到班卡',
      {
        message:
          `${lacking.length} 位會發新卡` +
          (reprint > 0 ? `；另外 ${reprint} 位重印原本那張。` : '。'),
        acceptLabel: `發卡並列印（${students.length} 張）`,
      },
      () => this.printCards(students),
    );
  }

  private printCards(students: readonly Student[]): void {
    // 卡的代碼由後端發（有卡重印同一張、沒卡開新的，#1100 #42）
    const load = async () => {
      const res = await firstValueFrom(this.checkinCards.print(students.map((s) => s.id)));
      // 這批裡已停用的人後端略過（#2706）：說是誰，行政才知道那張卡為什麼沒印
      if (res.skipped?.length) {
        this.messageService.add({
          severity: 'info',
          summary: `略過 ${res.skipped.length} 位已停用的學生`,
          detail: res.skipped.map((s) => s.studentName).join('、'),
        });
      }
      return res.data.map((c) => ({ name: c.studentName, code: c.code }));
    };
    printCheckinCards(load, this.orgSettings.settings()?.name ?? '').then(
      (opened) => {
        if (!opened) {
          this.messageService.add({
            severity: 'warn',
            summary: '無法開啟列印視窗',
            detail: '瀏覽器擋掉了彈出視窗，請允許本站的彈出視窗後再試',
          });
        }
      },
      (err: unknown) => this.messageService.add({ severity: 'error', ...printFailureMessage(err) }),
    );
  }

  openEditDialog(student: Student): void {
    // 手機整頁（#2396 L4）：存檔的 toast 由頁面發，回來時本頁重建、篩選由 filter-state 還原
    if (dialogStepsActive()) {
      void this.router.navigate(['/admin/students', student.id, 'edit']);
      return;
    }
    const ref = this.dialogService.open(StudentFormDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { student },
    });

    if (ref) {
      ref.onClose.subscribe((updatedStudent) => {
        if (updatedStudent) this.loadStudents({ rows: true });
      });
    }
  }

  /**
   * `StudentFormDialogComponent` 早就有建立模式（`isCreateMode()`），但這一頁
   * 從來沒有入口叫得到它——`kb/wiki/specs/admin/student-affairs/students.md`
   * 明寫「待實作：手動新增學生功能尚未完成」。這支只是接線，不是新設計。
   */
  openCreateDialog(): void {
    if (dialogStepsActive()) {
      void this.router.navigate(['/admin/students/new']);
      return;
    }
    const ref = this.dialogService.open(StudentFormDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { student: null },
    });

    if (!ref) return;
    ref.onClose.subscribe((createdStudent) => {
      if (!createdStudent) return;
      this.messageService.add({
        severity: 'success',
        summary: '已建立',
        detail: `「${createdStudent.name}」已建立`,
      });
      this.loadStudents({ rows: true });
    });
  }

  confirmDeactivate(student: Student): void {
    this.openConfirmDialog(
      '確認停用',
      {
        message: `確定要停用「${student.name}」嗎？停用後該學生將不會出現在預設篩選結果中。`,
        acceptLabel: '停用',
        rejectLabel: '取消',
        acceptSeverity: 'warn',
      },
      () => this.deactivateStudent(student),
    );
  }

  confirmDelete(student: Student): void {
    if (student.hasEnrollments) return;
    this.openConfirmDialog(
      '確認刪除',
      {
        message: `確定要刪除「${student.name}」嗎？此操作無法復原。`,
        acceptLabel: '刪除',
        rejectLabel: '取消',
        acceptSeverity: 'danger',
      },
      () => this.deleteStudent(student),
    );
  }

  /**
   * **等伺服器確認才淡出**（悲觀刪除）—— 全站刪除是樂觀的（#1641 5b 第 1 點），**這一頁是例外**
   * （計畫席 10-16 同意盤點時的判準）：前端只擋得住「有報名」的學生，而帳單、校內／學校成績
   * 都是 FK RESTRICT —— 報名退掉之後留著帳單或成績的學生很常見，樂觀版會常常「先淡出又回來」。
   * 所以成功回來才淡出、其餘補位；失敗時那一列一直都在，只說明原因。
   */
  private deleteStudent(student: Student): void {
    this.studentsService.delete(student.id).subscribe({
      next: () => {
        this.viewTransition(
          () => this.students.update((list) => list.filter((s) => s.id !== student.id)),
          { rows: true },
        );
        this.messageService.add({
          severity: 'success',
          summary: '已刪除',
          detail: `「${student.name}」已刪除`,
        });
        this.loadStudents({ quiet: true, rows: true });
      },
      error: (err) => {
        this.messageService.add({
          severity: 'error',
          summary: '刪除失敗',
          detail: err.error?.error || '請稍後再試',
        });
      },
    });
  }

  /**
   * **停用是軟的（#876）。** 這裡原本逐字呼叫 `this.studentsService.delete(...)` ——
   * 跟 `deleteStudent()` 同一支 API，兩者只有 toast 文字不同，於是按「停用」會把學生
   * 從 DB 永久刪掉，而確認文案寫的是「不會出現在預設篩選結果中」。
   *
   * **那個 bug 藏得住是因為 toast 文字從頭到尾都是對的** —— 畫面說「已停用」。
   * 所以 spec 釘的是「呼叫了哪一支 API」，不是 toast 文字。
   */
  private deactivateStudent(student: Student): void {
    this.studentsService.update(student.id, { isActive: false }).subscribe({
      next: () => {
        this.messageService.add({
          severity: 'success',
          summary: '已停用',
          detail: `「${student.name}」已停用`,
        });
        this.loadStudents({ rows: true });
      },
      error: (err) => {
        console.error('Failed to deactivate student', err);
        this.messageService.add({
          severity: 'error',
          summary: '停用失敗',
          detail: err.error?.error || '請稍後再試',
        });
      },
    });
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
    ref.onClose.subscribe((result) => {
      if (result) onAccept();
    });
  }
}
