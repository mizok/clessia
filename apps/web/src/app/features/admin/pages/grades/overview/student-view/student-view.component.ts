import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { CampusContextService } from '@core/campus-context.service';
import { CoursesService } from '@core/courses.service';
import { ClassesService } from '@core/classes.service';
import { FilterPanelComponent } from '@shared/components/filter-panel/filter-panel.component';
import {
  ActiveFiltersComponent,
  type ActiveFilter,
} from '@shared/components/active-filters/active-filters.component';

import { SelectFieldComponent } from '@shared/components/select-field/select-field.component';
import { InputTextModule } from 'primeng/inputtext';
import { IconFieldModule } from 'primeng/iconfield';
import { InputIconModule } from 'primeng/inputicon';
import { PagerComponent } from '@shared/components/pager/pager.component';
import { ScoresService, type StudentScoreAggregate } from '@core/scores.service';
import { SystemClockService, addDaysToDateString } from '@core/system-clock.service';
import { DialogService } from 'primeng/dynamicdialog';
import { RouterLink } from '@angular/router';
import { MessageService } from 'primeng/api';

import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { SchoolsService } from '@core/schools.service';
import {
  GRADE_LEVEL_LABELS,
  GRADE_LEVELS,
  StudentsService,
  type GradeLevel,
  type Student,
  type StudentQueryParams,
} from '@core/students.service';
import type { RouteObj } from '@core/smart-enums/routes-catalog';
import {
  EMPTY,
  Observable,
  Subject,
  catchError,
  debounceTime,
  forkJoin,
  map,
  of,
  skip,
  switchMap,
} from 'rxjs';

import { StudentScoreDetailDialogComponent } from './student-score-detail-dialog/student-score-detail-dialog.component';
import { LIST_PAGE_SIZE } from '@shared/utils/list-page-size';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';

/** A6 `.ff` 的下拉第一項就是「全部…」（沒有清除鈕），選它＝不篩 */
const GRADE_OPTIONS: Array<{ label: string; value: GradeLevel | null }> = [
  { label: '全部年級', value: null },
  ...GRADE_LEVELS.map((grade) => ({ label: GRADE_LEVEL_LABELS[grade], value: grade })),
];

type StudentActiveStatusFilter = 'all' | 'active' | 'inactive';

interface FilterOption<TValue> {
  readonly label: string;
  readonly value: TValue;
}

const withAll = (label: string, options: ReadonlyArray<FilterOption<string>>) => [
  { label, value: null as string | null },
  ...options,
];

const STATUS_OPTIONS: Array<FilterOption<StudentActiveStatusFilter>> = [
  { label: '全部', value: 'all' },
  { label: '啟用', value: 'active' },
  { label: '停用', value: 'inactive' },
];

/** 期間（A6 grades-student 的 PERIOD；天數照稿）。預設近 3 個月 */
type PeriodFilter = 'm1' | 'm3' | 'h' | 'all';
const PERIODS: Record<PeriodFilter, { label: string; days: number | null }> = {
  m1: { label: '近 1 個月', days: 30 },
  m3: { label: '近 3 個月', days: 92 },
  h: { label: '近半年', days: 183 },
  all: { label: '全部', days: null },
};
const PERIOD_OPTIONS: Array<FilterOption<PeriodFilter>> = (
  Object.keys(PERIODS) as PeriodFilter[]
).map((value) => ({ label: PERIODS[value].label, value }));
const DEFAULT_PERIOD: PeriodFilter = 'm3';

const PAGE_SIZE = LIST_PAGE_SIZE;

@Component({
  selector: 'app-student-view',
  standalone: true,
  imports: [
    SkeletonComponent,
    FormsModule,
    RouterLink,
    PageOpenComponent,
    SelectFieldComponent,
    InputTextModule,
    IconFieldModule,
    InputIconModule,
    PagerComponent,
    FilterPanelComponent,
    ActiveFiltersComponent,
    EmptyStateComponent,
    LoadFailedComponent,
  ],
  templateUrl: './student-view.component.html',
  host: { class: 'block' },
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [DialogService],
})
export class StudentViewComponent implements OnInit {
  private readonly studentsService = inject(StudentsService);
  private readonly schoolsService = inject(SchoolsService);
  private readonly coursesService = inject(CoursesService);
  private readonly classesService = inject(ClassesService);
  private readonly dialogService = inject(DialogService);
  private readonly messageService = inject(MessageService);
  private readonly scoresService = inject(ScoresService);
  private readonly systemClock = inject(SystemClockService);
  private readonly destroyRef = inject(DestroyRef);

  /** 搜尋輸入 —— 節流之後才進 `resetAndReload()`（#661） */
  private readonly searchInput = new Subject<string>();
  /**
   * **所有**學生取數都經過這裡，然後 `switchMap` 出去。
   *
   * 這一支原本就擋得住「後發先回蓋掉畫面」——靠一個手寫的 `studentsRequestToken`
   * （每次取數 `++`，回來時對不上就丟掉）。**那道防線是對的，它只是比較貴**：
   * 請求照樣發出去、照樣跑完、照樣佔著連線，只是結果被丟掉；而這一頁的取數會
   * `forkJoin` 扇出到 `totalPages` 支，**沒有 debounce 時每按一鍵扇出一整批**。
   *
   * `switchMap` 一併解掉兩件事：舊的那一支真的被取消，而且不必再維護
   * 「每個 callback 都記得比對 token」這個要人記得的規則 ——
   * 少一個 token 就少一個會跟畫面脫鉤的狀態複本。
   */
  private readonly loadRequests = new Subject<void>();

  readonly page = input<RouteObj>();

  protected readonly gradeOptions = GRADE_OPTIONS;
  protected readonly statusOptions = STATUS_OPTIONS;
  protected readonly periodOptions = PERIOD_OPTIONS;
  protected readonly pageSize = PAGE_SIZE;

  /** 分校跟頂欄走（#1138）：頁內與手機篩選的分校下拉拿掉；`''` = 全部分校 */
  private readonly campusCtx = inject(CampusContextService);
  protected readonly campusId = computed(() => this.campusCtx.id() ?? '');
  protected readonly gradeFilter = signal<GradeLevel | ''>('');
  protected readonly searchText = signal('');
  protected readonly schoolIdFilter = signal<string | null>(null);
  protected readonly activeStatusFilter = signal<StudentActiveStatusFilter>('active');
  /** 課程（#1314 G9）：只看這門課開課班裡有成績的學生，列上的摘要也只算這門課 */
  protected readonly courseIdFilter = signal<string | null>(null);
  protected readonly courseOptions = signal<Array<FilterOption<string>>>([]);
  /** 開課班（#2079(c)）：只看這一班裡有成績的學生；選了課程就只列那門課的班 */
  protected readonly classIdFilter = signal<string | null>(null);
  private readonly classes = signal<ReadonlyArray<{ id: string; name: string; courseId: string }>>(
    [],
  );
  protected readonly classOptions = computed<Array<FilterOption<string>>>(() => {
    const courseId = this.courseIdFilter();
    return this.classes()
      .filter((c) => !courseId || c.courseId === courseId)
      .map((c) => ({ label: c.name, value: c.id }));
  });
  protected readonly courseSelectOptions = computed(() =>
    withAll('全部課程', this.courseOptions()),
  );
  protected readonly classSelectOptions = computed(() => withAll('全部班級', this.classOptions()));
  /** 期間（#2079(c)）：列上的最近一次、比上一次、缺考、平均都只算這段期間 */
  protected readonly periodFilter = signal<PeriodFilter>(DEFAULT_PERIOD);
  /** 篩選浮層開著與否（鈕的 aria-expanded） */
  protected readonly filtersOpen = signal(false);

  protected readonly rawStudents = signal<Student[]>([]);
  /** 每生成績摘要（#1314 G8）：`scope=all` 只回有成績的學生，查不到的列寫「沒有成績」 */
  protected readonly aggregates = signal<ReadonlyMap<string, StudentScoreAggregate>>(new Map());
  protected readonly loadingList = signal(true);
  /**
   * 取數失敗。**不能沿用 `pagedStudents().length === 0`** —— 那一格說
   * 「請嘗試調整篩選條件或搜尋關鍵字」，也就是**叫使用者去做一件不會有用的事**（#812）。
   */
  protected readonly loadFailed = signal(false);
  protected readonly currentPage = signal(1);

  protected readonly schoolOptionsState = signal<Array<FilterOption<string>>>([]);

  protected readonly schoolOptions = computed(() => this.schoolOptionsState());
  protected readonly schoolSelectOptions = computed(() =>
    withAll('全部學校', this.schoolOptions()),
  );

  protected readonly filteredStudents = computed<Student[]>(() => {
    const schoolId = this.schoolIdFilter();
    let result = this.rawStudents();

    if (schoolId) {
      result = result.filter((student) => student.school?.id === schoolId);
    }
    if (this.courseIdFilter() || this.classIdFilter()) {
      const inCourse = this.aggregates();
      result = result.filter((student) => inCourse.has(student.id));
    }

    // 依年級分章（A6，計畫席裁 Q7）：先依年級排好再切頁；同年級內維持 API 回來的順序（sort 是穩定的）
    return [...result].sort(
      (a, b) => GRADE_LEVELS.indexOf(a.grade) - GRADE_LEVELS.indexOf(b.grade),
    );
  });

  /** A6 篩選鈕上的「篩選：國一 · 數學 A」；沒條件是「全部」 */
  protected readonly filterSummary = computed(() => {
    const label = <T>(options: ReadonlyArray<FilterOption<T>>, value: T) =>
      options.find((o) => o.value === value)?.label;
    const grade = this.gradeFilter();
    const status = this.activeStatusFilter();
    const parts = [
      grade && GRADE_LEVEL_LABELS[grade],
      this.courseIdFilter() && label(this.courseOptions(), this.courseIdFilter()),
      this.classIdFilter() && label(this.classOptions(), this.classIdFilter()),
      this.schoolIdFilter() && label(this.schoolOptions(), this.schoolIdFilter()),
      status !== 'active' && label(STATUS_OPTIONS, status),
    ].filter(Boolean);
    return parts.length ? parts.join(' · ') : '全部';
  });

  /** 手機的已套用條件 chip（#2206）：面板裡的六項，有改過預設的一項一顆；搜尋不算 */
  protected readonly activeFilters = computed<ActiveFilter[]>(() => {
    const label = <T>(options: ReadonlyArray<FilterOption<T>>, value: T) =>
      options.find((o) => o.value === value)?.label;
    const list: ActiveFilter[] = [];
    const grade = this.gradeFilter();
    if (grade) list.push({ key: 'grade', label: GRADE_LEVEL_LABELS[grade] });
    const course = this.courseIdFilter();
    if (course) list.push({ key: 'course', label: label(this.courseOptions(), course) ?? '課程' });
    const cls = this.classIdFilter();
    if (cls) list.push({ key: 'class', label: label(this.classOptions(), cls) ?? '開課班' });
    const period = this.periodFilter();
    if (period !== DEFAULT_PERIOD) list.push({ key: 'period', label: PERIODS[period].label });
    const school = this.schoolIdFilter();
    if (school) list.push({ key: 'school', label: label(this.schoolOptions(), school) ?? '學校' });
    const status = this.activeStatusFilter();
    if (status !== 'active')
      list.push({ key: 'status', label: label(STATUS_OPTIONS, status) ?? '狀態' });
    return list;
  });

  protected removeFilter(key: string): void {
    if (key === 'grade') this.onGradeChange(null);
    else if (key === 'course') this.onCourseChange(null);
    else if (key === 'class') this.onClassChange(null);
    else if (key === 'period') this.onPeriodChange(null);
    else if (key === 'school') this.onSchoolChange(null);
    else if (key === 'status') this.onActiveStatusChange(null);
  }

  protected readonly hasFilters = computed(
    () =>
      !!this.searchText() ||
      !!this.gradeFilter() ||
      !!this.courseIdFilter() ||
      !!this.classIdFilter() ||
      !!this.schoolIdFilter() ||
      this.periodFilter() !== DEFAULT_PERIOD ||
      this.activeStatusFilter() !== 'active',
  );

  protected readonly totalStudents = computed(() => this.filteredStudents().length);

  protected readonly pagedStudents = computed(() => {
    const start = (this.currentPage() - 1) * PAGE_SIZE;
    return this.filteredStudents().slice(start, start + PAGE_SIZE);
  });

  /** 這一頁的學生依年級分章；同一年級可能跨頁 */
  protected readonly pageChapters = computed(() => {
    const chapters: Array<{ grade: GradeLevel; students: Student[] }> = [];
    for (const s of this.pagedStudents()) {
      const last = chapters.at(-1);
      if (last?.grade === s.grade) last.students.push(s);
      else chapters.push({ grade: s.grade, students: [s] });
    }
    return chapters;
  });

  constructor() {
    this.campusCtx.use();
    // 初次載入由 ngOnInit 做；這裡只管之後頂欄換分校
    toObservable(this.campusId)
      .pipe(skip(1), takeUntilDestroyed())
      .subscribe(() => {
        // 課程與開課班是分校的：換分校就清掉
        this.courseIdFilter.set(null);
        this.classIdFilter.set(null);
        this.loadCourses();
        this.loadClasses();
        this.resetAndReload();
      });
    effect(() => {
      const total = this.totalStudents();
      const maxPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
      if (this.currentPage() > maxPage) {
        this.currentPage.set(maxPage);
      }
    });
  }

  ngOnInit(): void {
    this.setupLoadPipeline();

    // 搜尋：節流 + 去重，然後才觸發取數。
    // 去重比對的是 `searchText` signal 而不是 `distinctUntilChanged` ——
    // 後者的記憶是這個狀態的第二份複本，而 `clearFilters()` 直接
    // `searchText.set('')` 不經過這條管線，會讓它跟畫面脫鉤。
    this.searchInput
      .pipe(debounceTime(300), takeUntilDestroyed(this.destroyRef))
      .subscribe((text) => {
        if (text === this.searchText()) return;
        this.searchText.set(text);
        this.resetAndReload();
      });

    this.loadSchools();
    this.loadCourses();
    this.loadClasses();
    this.loadStudents();
  }

  protected onGradeChange(grade: GradeLevel | null | ''): void {
    const nextGrade = grade ?? '';
    if (this.gradeFilter() === nextGrade) return;
    this.gradeFilter.set(nextGrade);
    this.resetAndReload();
  }

  protected onSearchChange(text: string): void {
    this.searchInput.next(text);
  }

  protected onSchoolChange(schoolId: string | null): void {
    this.schoolIdFilter.set(schoolId);
    this.currentPage.set(1);
  }

  protected onActiveStatusChange(status: StudentActiveStatusFilter | null): void {
    const nextStatus = status ?? 'active';
    if (this.activeStatusFilter() === nextStatus) return;
    this.activeStatusFilter.set(nextStatus);
    this.resetAndReload();
  }

  protected onPageChange(page: number): void {
    this.currentPage.set(page);
  }

  protected selectStudent(student: Student): void {
    this.dialogService.open(StudentScoreDetailDialogComponent, {
      // A6 `.gdlg` 760
      width: 'var(--dlg-w-lg)',
      modal: true,
      showHeader: false,
      appendTo: 'body',
      // 高度上限與手機貼底抽屜走全站 .p-dialog（A6 .acset：上下各留 24px）；不另設 85%，sticky 底部才貼得到底
      data: { student },
    });
  }

  protected formatGrade(grade: GradeLevel): string {
    return GRADE_LEVEL_LABELS[grade] ?? grade;
  }

  protected onCourseChange(courseId: string | null): void {
    if (this.courseIdFilter() === courseId) return;
    this.courseIdFilter.set(courseId);
    // 選的班不屬於新的課程就清掉（班的下拉只列這門課的班）
    const classId = this.classIdFilter();
    if (classId && !this.classOptions().some((o) => o.value === classId)) {
      this.classIdFilter.set(null);
    }
    this.resetAndReload();
  }

  protected onClassChange(classId: string | null): void {
    if (this.classIdFilter() === classId) return;
    this.classIdFilter.set(classId);
    this.resetAndReload();
  }

  protected onPeriodChange(period: PeriodFilter | null): void {
    const next = period ?? DEFAULT_PERIOD;
    if (this.periodFilter() === next) return;
    this.periodFilter.set(next);
    this.resetAndReload();
  }

  /** 頁面上的清除篩選：搜尋與條件一起清 */
  protected clearFilters(): void {
    const hadSearch = !!this.searchText();
    this.searchText.set('');
    this.clearPanelFilters(hadSearch);
  }

  /**
   * 面板裡的清除（桌機浮層、手機抽屜）只清條件、不清搜尋（計畫席 11-03 裁定，#2206）：搜尋框在面板外。
   * `reload`：呼叫端已知要重抓（清掉了搜尋）
   */
  protected clearPanelFilters(reload = false): void {
    const hadServerFilters =
      reload ||
      !!this.gradeFilter() ||
      !!this.courseIdFilter() ||
      !!this.classIdFilter() ||
      this.periodFilter() !== DEFAULT_PERIOD ||
      this.activeStatusFilter() !== 'active';

    this.gradeFilter.set('');
    this.courseIdFilter.set(null);
    this.classIdFilter.set(null);
    this.periodFilter.set(DEFAULT_PERIOD);
    this.schoolIdFilter.set(null);
    this.activeStatusFilter.set('active');
    this.currentPage.set(1);

    if (hadServerFilters) {
      this.loadStudents();
    }
  }

  private resetAndReload(): void {
    this.currentPage.set(1);
    this.loadStudents();
  }

  private loadSchools(): void {
    this.schoolsService
      .list({ isActive: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.schoolOptionsState.set(
            res.data
              .map((school) => ({ label: school.name, value: school.id }))
              .sort((a, b) => a.label.localeCompare(b.label, 'zh-Hant')),
          );
        },
        error: () => {
          this.schoolOptionsState.set([]);
        },
      });
  }

  private loadCourses(): void {
    this.coursesService
      .list({ campusId: this.campusId() || undefined, isActive: true, pageSize: 200 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) =>
          this.courseOptions.set(
            res.data.map((course) => ({ label: course.name, value: course.id })),
          ),
        error: () => this.courseOptions.set([]),
      });
  }

  private loadClasses(): void {
    this.classesService
      .list({ campusId: this.campusId() || undefined, isActive: true, pageSize: 0 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) =>
          this.classes.set(res.data.map((c) => ({ id: c.id, name: c.name, courseId: c.courseId }))),
        error: () => this.classes.set([]),
      });
  }

  /** 觸發取數。實際的請求在 `setupLoadPipeline()` 的那條 `switchMap` 管線裡（#661） */
  protected loadStudents(): void {
    this.loadingList.set(true);
    this.loadFailed.set(false);
    this.loadRequests.next();
  }

  private setupLoadPipeline(): void {
    this.loadRequests
      .pipe(
        switchMap(() => {
          const baseParams = this.buildStudentQueryParams();
          return this.studentsService.list({ ...baseParams, page: 1, pageSize: 100 }).pipe(
            switchMap((firstPage) => {
              const totalPages =
                firstPage.meta?.totalPages ??
                Math.max(1, Math.ceil((firstPage.meta?.total ?? firstPage.data.length) / 100));

              if (totalPages <= 1) {
                return of(firstPage.data);
              }

              const requests = Array.from({ length: totalPages - 1 }, (_, index) => {
                const page = index + 2;
                return this.studentsService.list({ ...baseParams, page, pageSize: 100 });
              });

              return forkJoin(requests).pipe(
                map((responses) => [firstPage, ...responses].flatMap((response) => response.data)),
              );
            }),
            switchMap((students) =>
              this.loadAggregates().pipe(map((aggregates) => ({ students, aggregates }))),
            ),
            // **`catchError` 必須在內層，不能掛在外層 `pipe` 上。**
            // 所有取數收進單一管線之後，內層的 error 會終止外層 ——
            // **一次網路錯誤就讓這一頁再也載入不了任何東西**，而畫面上只有一則
            // toast，看起來像「這次失敗了」不是「這一頁壞了」。
            //
            // ⚠️ **這一支的管線是巢狀的，所以位置比其他六支更講究**：它掛在
            // `switchMap(firstPage => …)` **之後**，因此同時涵蓋第一頁與
            // `forkJoin` 的分頁。掛在 `list({ page: 1 })` 那一層的話，
            // **分頁失敗收不到**，而第一頁的測試照樣會綠。
            // 兩半各由 spec 的一條測試釘住（#689）。
            // **不再發 toast** —— 主體現在有常駐的失敗狀態；會消失的 toast 加留著的
            // 錯誤畫面是兩個互相矛盾的訊號（#788 的裁定）
            catchError(() => {
              this.rawStudents.set([]);
              this.loadFailed.set(true);
              this.loadingList.set(false);
              return EMPTY;
            }),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ students, aggregates }) => {
        this.aggregates.set(new Map(aggregates.map((a) => [a.studentId, a])));
        this.rawStudents.set(students);
        this.loadingList.set(false);
      });
  }

  /** 每生摘要撈齊（每頁上限 200）；選了課程／開課班就只撈那裡面的；都只算這段期間 */
  private loadAggregates(): Observable<StudentScoreAggregate[]> {
    const courseId = this.courseIdFilter() ?? undefined;
    const classId = this.classIdFilter() ?? undefined;
    const days = PERIODS[this.periodFilter()].days;
    const dateFrom =
      days === null ? undefined : addDaysToDateString(this.systemClock.todayTaipei(), -days);
    const fetch = (page: number) =>
      courseId || classId
        ? this.scoresService.studentAggregatesIn({
            courseId,
            classId,
            dateFrom,
            page,
            pageSize: 200,
          })
        : this.scoresService.studentAggregatesAll({
            campusId: this.campusId() || undefined,
            dateFrom,
            page,
            pageSize: 200,
          });
    return fetch(1).pipe(
      switchMap((first) => {
        const pages = Math.ceil(first.meta.total / 200);
        if (pages <= 1) return of(first.data);
        return forkJoin(Array.from({ length: pages - 1 }, (_, i) => fetch(i + 2))).pipe(
          map((rest) => [first, ...rest].flatMap((r) => r.data)),
        );
      }),
    );
  }

  /** 列尾的「平均」：校內考總得分／總滿分換成 100 分制；沒有校內考成績時是 null */
  protected average(a: StudentScoreAggregate | undefined): number | null {
    return a?.academyTotalSum ? Math.round(((a.academySum ?? 0) / a.academyTotalSum) * 100) : null;
  }

  /** `2026-10-04` → `10/4` */
  protected md(date: string): string {
    return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
  }

  /** 「比上一次 +5 分」：已是 100 分制的差 */
  protected deltaText(delta: number): string {
    const n = Math.round(delta);
    return `${n > 0 ? '+' : n < 0 ? '−' : '±'}${Math.abs(n)}`;
  }

  private buildStudentQueryParams(): StudentQueryParams {
    return {
      campusIds: this.campusId() ? [this.campusId()] : undefined,
      grade: this.gradeFilter() || undefined,
      search: this.searchText() || undefined,
      searchScope: 'student_name',
      isActive: this.toIsActiveParam(this.activeStatusFilter()),
    };
  }

  private toIsActiveParam(status: StudentActiveStatusFilter): boolean | undefined {
    if (status === 'active') return true;
    if (status === 'inactive') return false;
    return undefined;
  }

  /** 匯出面板（#1100 #40，A6 grades-student `.xp`）：照目前的篩選（畫面上這些學生）或全部學生 */
  protected readonly exportRange = signal<'filtered' | 'all'>('filtered');
  protected readonly exporting = signal(false);

  /**
   * 匯出面板的位置：桌機貼著匯出鈕往下開、靠右對齊；手機交給 CSS 當底部面板。
   * ponytail: reports、parent meals、payments 各有同樣幾行；抽到 shared 等殼的擁有者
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

  protected exportScores(panel: HTMLElement): void {
    if (this.exporting()) return;
    this.exporting.set(true);
    const filtered = this.exportRange() === 'filtered';
    const students = this.filteredStudents();
    this.scoresService
      .exportCsv({
        ...(filtered ? { studentIds: students.map((s) => s.id) } : {}),
        campusId: this.campusId() || undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `成績_${this.systemClock.todayTaipei()}.csv`;
          a.click();
          URL.revokeObjectURL(url);
          this.exporting.set(false);
          panel.hidePopover();
          this.messageService.add({
            severity: 'success',
            summary: '已匯出',
            detail: filtered
              ? `已匯出 ${students.length} 位學生的成績（CSV）`
              : '已匯出全部學生的成績（CSV）',
          });
        },
        error: (err: { error?: unknown }) => void this.showExportError(err),
      });
  }

  /** 匯出失敗。subscribe 的 error 回呼不寫成 async —— 那樣丟出來的例外沒人接（#2542）；這裡全包在 try 裡 */
  private async showExportError(err: { error?: unknown }): Promise<void> {
    // 413（超過筆數上限）的本體是 JSON blob，帶「請先篩選再匯出」
    let detail = '請稍後再試';
    try {
      if (err.error instanceof Blob)
        detail = (JSON.parse(await err.error.text()) as { error?: string }).error ?? detail;
    } catch {
      // 不是 JSON：用預設訊息
    }
    this.exporting.set(false);
    this.messageService.add({ severity: 'error', summary: '匯出失敗', detail });
  }
}
