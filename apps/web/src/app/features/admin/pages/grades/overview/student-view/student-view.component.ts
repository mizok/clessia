import { MobileMoreComponent } from '@shared/components/mobile-more/mobile-more.component';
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
  viewChild,
  type ElementRef,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { format } from 'date-fns';
import { MessageService, type MenuItem } from 'primeng/api';
import { DatePickerModule } from 'primeng/datepicker';
import { InputTextModule } from 'primeng/inputtext';
import { IconFieldModule } from 'primeng/iconfield';
import { InputIconModule } from 'primeng/inputicon';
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

import { CampusContextService } from '@core/campus-context.service';
import {
  ScoresService,
  type ScoreRecord,
  type StudentScoreAggregate,
  type SubjectAverage,
} from '@core/scores.service';
import { SubjectsService } from '@core/subjects.service';
import { SystemClockService } from '@core/system-clock.service';
import {
  GRADE_LEVEL_LABELS,
  GRADE_LEVELS,
  StudentsService,
  type GradeLevel,
  type Student,
  type StudentQueryParams,
} from '@core/students.service';
import type { RouteObj } from '@core/smart-enums/routes-catalog';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import {
  FilterBarComponent,
  type FilterBarChange,
  type FilterBarField,
} from '@shared/components/filter-bar/filter-bar.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { PagerComponent } from '@shared/components/pager/pager.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { LIST_PAGE_SIZE } from '@shared/utils/list-page-size';

import { currentSemester, previousSemester, rangeLabel, type DateRange } from './semester.util';
import { CampusScopeLineComponent } from '@shared/components/campus-scope-line/campus-scope-line.component';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

/** 第一項「全部」＝不篩 */
const GRADE_OPTIONS: Array<{ label: string; value: GradeLevel | null }> = [
  { label: '全部年級', value: null },
  ...GRADE_LEVELS.map((grade) => ({ label: GRADE_LEVEL_LABELS[grade], value: grade })),
];

/** 期間（#3063）：預設本學期；固定校曆，見 semester.util */
type PeriodFilter = 'current' | 'previous' | 'custom';

/** 分數換 100 分制後低於這個寫紅字（#3063「<60 紅字」） */
const PASS_PERCENT = 60;

const PAGE_SIZE = LIST_PAGE_SIZE;

/** 展開那一列的明細：每科平均＋逐場成績（都只算這段期間） */
interface StudentDetail {
  readonly studentId: string;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly subjects: readonly SubjectAverage[];
  readonly scores: readonly ScoreRecord[];
}

@Component({
  selector: 'app-student-view',
  standalone: true,
  imports: [
    MobileMoreComponent,
    CampusScopeLineComponent,
    SkeletonComponent,
    FormsModule,
    RouterLink,
    PageOpenComponent,
    InputTextModule,
    IconFieldModule,
    InputIconModule,
    DatePickerModule,
    PagerComponent,
    FilterBarComponent,
    EmptyStateComponent,
    LoadFailedComponent,
  ],
  templateUrl: './student-view.component.html',
  host: { class: 'block' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StudentViewComponent implements OnInit {
  private readonly studentsService = inject(StudentsService);
  private readonly subjectsService = inject(SubjectsService);
  private readonly messageService = inject(MessageService);
  private readonly scoresService = inject(ScoresService);
  private readonly systemClock = inject(SystemClockService);
  private readonly destroyRef = inject(DestroyRef);

  /** 搜尋輸入 —— 節流之後才進 `resetAndReload()`（#661） */
  private readonly searchInput = new Subject<string>();
  /** 所有學生取數都經過這裡再 `switchMap`：舊的那一支會被取消（#661） */
  private readonly loadRequests = new Subject<void>();
  /** 展開明細的取數：換一位就取消上一位的 */
  private readonly detailRequests = new Subject<string>();

  readonly page = input<RouteObj>();

  protected readonly pageSize = PAGE_SIZE;

  /** 分校跟頂欄走（#1138）；`''` = 全部分校 */
  private readonly campusCtx = inject(CampusContextService);
  protected readonly campusId = computed(() => this.campusCtx.id() ?? '');
  protected readonly gradeFilter = signal<GradeLevel | null>(null);
  protected readonly subjectFilter = signal<string | null>(null);
  protected readonly searchText = signal('');
  protected readonly subjectOptions = signal<Array<{ label: string; value: string | null }>>([
    { label: '全部科目', value: null },
  ]);

  protected readonly periodFilter = signal<PeriodFilter>('current');
  /** 自訂區間（p-datepicker range：選第一個日期時 end 是 null） */
  protected customRange: Date[] | null = null;
  private readonly customApplied = signal<DateRange | null>(null);
  private readonly today = computed(() => this.systemClock.todayTaipei());
  /** 目前期間的起迄；自訂還沒選完時沿用本學期 */
  protected readonly range = computed<DateRange>(() => {
    const today = this.today();
    const period = this.periodFilter();
    if (period === 'previous') return previousSemester(today);
    if (period === 'custom') return this.customApplied() ?? currentSemester(today);
    return currentSemester(today);
  });
  protected readonly periodOptions = computed(() => [
    { label: `本學期（${rangeLabel(currentSemester(this.today()))}）`, value: 'current' },
    { label: `上個學期（${rangeLabel(previousSemester(this.today()))}）`, value: 'previous' },
    {
      label: this.customApplied() ? `自訂（${rangeLabel(this.customApplied()!)}）` : '自訂區間…',
      value: 'custom',
    },
  ]);

  /** 手機（<640）⋯（#3204） */
  private readonly exportPopover = viewChild<ElementRef<HTMLElement>>('exportPopover');
  protected readonly mobileMenuItems: MenuItem[] = [
    {
      label: '匯出',
      icon: 'pi pi-download',
      command: () => this.exportPopover()?.nativeElement.showPopover(),
    },
  ];

  /** 工具列（#3063，共用 app-filter-bar）：期間最前、年級、科目；搜尋與匯出投影進去 */
  protected readonly filterFields = computed<FilterBarField[]>(() => [
    {
      key: 'period',
      label: '期間',
      options: this.periodOptions(),
      value: this.periodFilter(),
      always: true,
      inline: true,
    },
    // #3108 計畫席 12-18：期間、年級留在灰帶，科目收進「更多篩選」
    {
      key: 'grade',
      label: '年級',
      options: GRADE_OPTIONS,
      value: this.gradeFilter(),
      inline: true,
    },
    { key: 'subject', label: '科目', options: this.subjectOptions(), value: this.subjectFilter() },
  ]);

  protected readonly rawStudents = signal<Student[]>([]);
  /** 每生成績摘要：只回期間內有成績的學生，查不到的列寫「本期沒考試」 */
  protected readonly aggregates = signal<ReadonlyMap<string, StudentScoreAggregate>>(new Map());
  /** 每個年級這段期間有幾場考試（API 算，不在前端數分頁資料） */
  protected readonly examCountByGrade = signal<Readonly<Record<string, number>>>({});
  protected readonly loadingList = signal(true);
  protected readonly loadFailed = signal(false);
  protected readonly currentPage = signal(1);

  /** 同時只開一列（#3063 第 3 條） */
  protected readonly expandedId = signal<string | null>(null);
  protected readonly detail = signal<StudentDetail | null>(null);

  protected readonly filteredStudents = computed<Student[]>(() => {
    const result = this.subjectFilter()
      ? this.rawStudents().filter((s) => this.aggregates().has(s.id))
      : this.rawStudents();
    // 依年級分章：先依年級排好再切頁；同年級內維持 API 回來的順序（sort 是穩定的）
    return [...result].sort(
      (a, b) => GRADE_LEVELS.indexOf(a.grade) - GRADE_LEVELS.indexOf(b.grade),
    );
  });

  protected readonly hasFilters = computed(
    () =>
      !!this.searchText() ||
      !!this.gradeFilter() ||
      !!this.subjectFilter() ||
      this.periodFilter() !== 'current',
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
    toObservable(this.campusId)
      .pipe(skip(1), takeUntilDestroyed())
      .subscribe(() => this.resetAndReload());
    effect(() => {
      const maxPage = Math.max(1, Math.ceil(this.totalStudents() / PAGE_SIZE));
      if (this.currentPage() > maxPage) this.currentPage.set(maxPage);
    });
  }

  ngOnInit(): void {
    this.setupLoadPipeline();
    this.setupDetailPipeline();

    // 去重比對 `searchText` signal，不用 distinctUntilChanged（清除篩選不經過這條管線）
    this.searchInput
      .pipe(debounceTime(300), takeUntilDestroyed(this.destroyRef))
      .subscribe((text) => {
        if (text === this.searchText()) return;
        this.searchText.set(text);
        this.resetAndReload();
      });

    this.subjectsService
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) =>
          this.subjectOptions.set([
            { label: '全部科目', value: null },
            ...res.data.map((s) => ({ label: s.name, value: s.id as string | null })),
          ]),
        // 科目清單掛了只是少一個篩選
        error: () => undefined,
      });
    this.loadStudents();
  }

  protected onFilterChange({ key, value }: FilterBarChange): void {
    if (key === 'period') this.onPeriodChange(value as PeriodFilter);
    else if (key === 'grade') this.onGradeChange(value as GradeLevel | null);
    else if (key === 'subject') this.onSubjectChange(value as string | null);
  }

  protected onGradeChange(grade: GradeLevel | null): void {
    if (this.gradeFilter() === grade) return;
    this.gradeFilter.set(grade);
    this.resetAndReload();
  }

  protected onSubjectChange(subjectId: string | null): void {
    if (this.subjectFilter() === subjectId) return;
    this.subjectFilter.set(subjectId);
    this.resetAndReload();
  }

  /** 選「自訂」只展開日期選擇器，選完起迄才查 */
  protected onPeriodChange(period: PeriodFilter): void {
    if (this.periodFilter() === period) return;
    this.periodFilter.set(period);
    if (period === 'custom' && !this.customApplied()) return;
    this.resetAndReload();
  }

  protected onCustomRangeChange(value: Date[] | null): void {
    this.customRange = value;
    if (!value?.[0] || !value[1]) return;
    this.customApplied.set({
      from: format(value[0], 'yyyy-MM-dd'),
      to: format(value[1], 'yyyy-MM-dd'),
    });
    this.resetAndReload();
  }

  protected onSearchChange(text: string): void {
    this.searchInput.next(text);
  }

  protected onPageChange(page: number): void {
    this.currentPage.set(page);
  }

  /** 點列原地展開；再點同一列收起；開別列時前一列收起 */
  protected toggleStudent(student: Student): void {
    if (this.expandedId() === student.id) {
      this.expandedId.set(null);
      return;
    }
    this.expandedId.set(student.id);
    this.detailRequests.next(student.id);
  }

  protected formatGrade(grade: GradeLevel): string {
    return GRADE_LEVEL_LABELS[grade] ?? grade;
  }

  protected clearFilters(): void {
    this.searchText.set('');
    this.gradeFilter.set(null);
    this.subjectFilter.set(null);
    this.periodFilter.set('current');
    this.resetAndReload();
  }

  private resetAndReload(): void {
    this.currentPage.set(1);
    this.expandedId.set(null);
    this.loadStudents();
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
              if (totalPages <= 1) return of(firstPage.data);
              const requests = Array.from({ length: totalPages - 1 }, (_, index) =>
                this.studentsService.list({ ...baseParams, page: index + 2, pageSize: 100 }),
              );
              return forkJoin(requests).pipe(
                map((responses) => [firstPage, ...responses].flatMap((response) => response.data)),
              );
            }),
            switchMap((students) =>
              this.loadAggregates().pipe(map((result) => ({ students, ...result }))),
            ),
            // `catchError` 在內層：同時涵蓋第一頁與分頁，而且一次失敗不會終止外層管線（#689）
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
      .subscribe(({ students, aggregates, examCountByGrade }) => {
        this.aggregates.set(new Map(aggregates.map((a) => [a.studentId, a])));
        this.examCountByGrade.set(examCountByGrade);
        this.rawStudents.set(students);
        this.loadingList.set(false);
      });
  }

  /** 每生摘要撈齊（每頁上限 200），只算這段期間（與科目） */
  private loadAggregates(): Observable<{
    aggregates: StudentScoreAggregate[];
    examCountByGrade: Record<string, number>;
  }> {
    const { from, to } = this.range();
    const fetch = (page: number) =>
      this.scoresService.studentAggregatesAll({
        campusId: this.campusId() || undefined,
        dateFrom: from,
        dateTo: to,
        subjectId: this.subjectFilter() ?? undefined,
        page,
        pageSize: 200,
      });
    return fetch(1).pipe(
      switchMap((first) => {
        const pages = Math.ceil(first.meta.total / 200);
        const rest =
          pages <= 1 ? of([]) : forkJoin(Array.from({ length: pages - 1 }, (_, i) => fetch(i + 2)));
        return rest.pipe(
          map((others) => ({
            aggregates: [first, ...others].flatMap((r) => r.data),
            examCountByGrade: first.meta.examCountByGrade,
          })),
        );
      }),
    );
  }

  private setupDetailPipeline(): void {
    this.detailRequests
      .pipe(
        switchMap((studentId) => {
          this.detail.set({ studentId, loading: true, failed: false, subjects: [], scores: [] });
          const { from, to } = this.range();
          return forkJoin([
            this.scoresService.getStudentSummary(studentId, { dateFrom: from, dateTo: to }),
            this.scoresService.list({
              studentId,
              dateFrom: from,
              dateTo: to,
              subjectId: this.subjectFilter() ?? undefined,
              pageSize: 200,
            }),
          ]).pipe(
            map(([summary, list]) => ({
              studentId,
              loading: false,
              failed: false,
              subjects: summary.data.subjects,
              scores: [...list.data].sort((a, b) => b.examDate.localeCompare(a.examDate)),
            })),
            catchError(() =>
              of({ studentId, loading: false, failed: true, subjects: [], scores: [] }),
            ),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((detail) => this.detail.set(detail));
  }

  /**
   * 本期平均（列與每科小卡共用）：校內考總得分／總滿分換 100 分制、1 位小數；
   * 沒有校內考退回段考平均（計畫席 12-16 裁定）；都沒有是 null
   */
  protected average(
    a:
      | { academySum: number | null; academyTotalSum: number | null; schoolAvg: number | null }
      | undefined,
  ): number | null {
    if (!a) return null;
    if (a.academyTotalSum) return Math.round(((a.academySum ?? 0) / a.academyTotalSum) * 1000) / 10;
    return a.schoolAvg === null ? null : Math.round(a.schoolAvg * 10) / 10;
  }

  protected isLow(percent: number | null): boolean {
    return percent !== null && percent < PASS_PERCENT;
  }

  /** 一場的分數換 100 分制（沒有總分＝段考原始分數） */
  protected percentOf(record: ScoreRecord): number | null {
    if (record.score === null) return null;
    return record.totalScore ? (record.score / record.totalScore) * 100 : record.score;
  }

  /** 備註：「低於班平均 N 分」；缺考、補考照寫 */
  protected remark(record: ScoreRecord): string {
    if (record.status === 'absent') return '缺考';
    if (record.status === 'makeup') return '補考';
    if (record.score === null || record.classAvg === null) return '';
    const gap = Math.round(record.classAvg - record.score);
    return gap > 0 ? `低於班平均 ${gap} 分` : '';
  }

  protected scoreText(record: ScoreRecord): string {
    if (record.score === null) return '—';
    return record.totalScore && record.totalScore !== 100
      ? `${record.score}／${record.totalScore}`
      : String(record.score);
  }

  /** `2026-10-04` → `10/4` */
  protected md(date: string): string {
    return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
  }

  private buildStudentQueryParams(): StudentQueryParams {
    return {
      campusIds: this.campusId() ? [this.campusId()] : undefined,
      grade: this.gradeFilter() || undefined,
      search: this.searchText() || undefined,
      searchScope: 'student_name',
      isActive: true,
    };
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
          leaveOverlay(panel);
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
