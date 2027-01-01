import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { format } from 'date-fns';
import { DatePickerModule } from 'primeng/datepicker';
import { IconFieldModule } from 'primeng/iconfield';
import { InputIconModule } from 'primeng/inputicon';
import { InputTextModule } from 'primeng/inputtext';
import { EMPTY, Subject, catchError, debounceTime, forkJoin, map, of, skip, switchMap } from 'rxjs';

import { AcademyExamsService } from '@core/academy-exams.service';
import { CampusContextService } from '@core/campus-context.service';
import {
  SchoolExamsService,
  type SchoolClassSummary,
  type SchoolSubjectSummary,
} from '@core/school-exams.service';
import { ScoresService, type ExamAggregateRow } from '@core/scores.service';
import { GRADE_LEVEL_LABELS, type GradeLevel } from '@core/students.service';
import { SubjectsService } from '@core/subjects.service';
import { SystemClockService } from '@core/system-clock.service';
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

import {
  currentSemester,
  previousSemester,
  rangeLabel,
  type DateRange,
} from '../student-view/semester.util';
import { CampusScopeLineComponent } from '@shared/components/campus-scope-line/campus-scope-line.component';
import { SelectedIndicatorDirective } from '@shared/directives/selected-indicator.directive';

type PeriodFilter = 'current' | 'previous' | 'custom';
type KindFilter = 'academy' | 'school' | null;

/** 沒設及格線時：100 分制低於這個算不及格（口徑同 #3063、API 的 isFailingScore） */
const PASS_PERCENT = 60;
/** API 一頁幾場（同 `/scores/students`） */
const PAGE_SIZE = 20;

/** 分佈五格（#3080）：<60、60–69、70–79、80–89、90+ */
const BUCKET_LABELS = ['<60', '60–69', '70–79', '80–89', '90+'] as const;

/** 展開裡的一位學生；`percent` 是換成 100 分制的分數（排序、分佈用它）；`failing` 照該場及格線（紅字用它） */
interface DetailStudent {
  readonly studentId: string;
  readonly name: string;
  readonly score: number | null;
  readonly percent: number | null;
  readonly failing: boolean;
  readonly absent: boolean;
}

/** 一科（校內考就只有一科） */
interface DetailSubject {
  readonly subjectId: string;
  readonly subjectName: string;
  readonly students: readonly DetailStudent[];
  readonly classes: readonly SchoolClassSummary[];
}

interface ExamDetail {
  readonly key: string;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly subjects: readonly DetailSubject[];
}

/**
 * 考試視角（#3080，擁有者 12-17）：一場考試一列，點列就地展開這場的名單、分佈；段考多科分頁與各班比較。
 * 頁型照學生視角（#3063）：色面 → app-filter-bar（期間、種類、科目；分校跟頂欄）→ 列 → 分頁。
 * 列的數字全由 `GET /scores/exams` 算好；展開用既有端點，分佈由展開名單在前端數格子（只是分組計數）。
 */
@Component({
  selector: 'app-exam-view',
  imports: [
    SelectedIndicatorDirective,
    CampusScopeLineComponent,
    FormsModule,
    RouterLink,
    DatePickerModule,
    IconFieldModule,
    InputIconModule,
    InputTextModule,
    PageOpenComponent,
    FilterBarComponent,
    SkeletonComponent,
    LoadFailedComponent,
    EmptyStateComponent,
    PagerComponent,
  ],
  templateUrl: './exam-view.component.html',
  host: { class: 'block' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ExamViewComponent implements OnInit {
  private readonly scoresService = inject(ScoresService);
  private readonly academyExamsService = inject(AcademyExamsService);
  private readonly schoolExamsService = inject(SchoolExamsService);
  private readonly subjectsService = inject(SubjectsService);
  private readonly systemClock = inject(SystemClockService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly campusCtx = inject(CampusContextService);

  readonly page = input<RouteObj>();

  private readonly loadRequests = new Subject<void>();
  private readonly detailRequests = new Subject<ExamAggregateRow>();

  protected readonly pageSize = PAGE_SIZE;
  protected readonly bucketLabels = BUCKET_LABELS;
  protected readonly campusId = computed(() => this.campusCtx.id() ?? '');

  protected readonly periodFilter = signal<PeriodFilter>('current');
  protected readonly kindFilter = signal<KindFilter>(null);
  protected readonly subjectFilter = signal<string | null>(null);
  protected readonly searchText = signal('');
  /** 搜尋輸入節流 300ms 才查 */
  protected readonly searchInput = new Subject<string>();
  protected customRange: Date[] | null = null;
  private readonly customApplied = signal<DateRange | null>(null);
  private readonly today = computed(() => this.systemClock.todayTaipei());
  protected readonly range = computed<DateRange>(() => {
    const today = this.today();
    if (this.periodFilter() === 'previous') return previousSemester(today);
    if (this.periodFilter() === 'custom') return this.customApplied() ?? currentSemester(today);
    return currentSemester(today);
  });
  private readonly subjectOptions = signal<Array<{ label: string; value: string | null }>>([
    { label: '全部科目', value: null },
  ]);

  protected readonly filterFields = computed<FilterBarField[]>(() => [
    {
      key: 'period',
      label: '期間',
      always: true,
      inline: true,
      value: this.periodFilter(),
      options: [
        { label: `本學期（${rangeLabel(currentSemester(this.today()))}）`, value: 'current' },
        { label: `上個學期（${rangeLabel(previousSemester(this.today()))}）`, value: 'previous' },
        {
          label: this.customApplied()
            ? `自訂（${rangeLabel(this.customApplied()!)}）`
            : '自訂區間…',
          value: 'custom',
        },
      ],
    },
    {
      // #3108 計畫席 12-18：期間、種類（主任最常切）留在灰帶，科目收進「更多篩選」
      key: 'kind',
      label: '種類',
      inline: true,
      value: this.kindFilter(),
      options: [
        { label: '全部', value: null },
        { label: '校內考', value: 'academy' },
        { label: '段考', value: 'school' },
      ],
    },
    { key: 'subject', label: '科目', options: this.subjectOptions(), value: this.subjectFilter() },
  ]);

  protected readonly rows = signal<ExamAggregateRow[]>([]);
  protected readonly total = signal(0);
  protected readonly failingExamCount = signal(0);
  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);
  protected readonly currentPage = signal(1);

  protected readonly expandedKey = signal<string | null>(null);
  protected readonly detail = signal<ExamDetail | null>(null);
  /** 段考展開時選的科目分頁 */
  protected readonly activeSubjectId = signal<string | null>(null);

  protected readonly hasFilters = computed(
    () =>
      !!this.searchText() ||
      !!this.kindFilter() ||
      !!this.subjectFilter() ||
      this.periodFilter() !== 'current',
  );

  /** 色面句：載入中、失敗退回頁名 */
  protected readonly headline = computed(() => {
    if (this.loading() || this.loadFailed()) return null;
    const n = this.total();
    if (n === 0) return '這段期間沒有考試。';
    const m = this.failingExamCount();
    return m === 0
      ? `這段期間 ${n} 場考試，都沒有人不及格。`
      : `這段期間 ${n} 場考試，${m} 場有人不及格。`;
  });

  constructor() {
    this.campusCtx.use();
    toObservable(this.campusId)
      .pipe(skip(1), takeUntilDestroyed())
      .subscribe(() => this.resetAndReload());
  }

  ngOnInit(): void {
    this.setupLoadPipeline();
    this.setupDetailPipeline();
    this.searchInput
      .pipe(debounceTime(300), takeUntilDestroyed(this.destroyRef))
      .subscribe((text) => {
        if (text.trim() === this.searchText()) return;
        this.searchText.set(text.trim());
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
        error: () => undefined, // 科目清單掛了只是少一個篩選
      });
    this.load();
  }

  protected key(row: ExamAggregateRow): string {
    return `${row.kind}:${row.examId}`;
  }

  protected onFilterChange({ key, value }: FilterBarChange): void {
    if (key === 'period') {
      if (this.periodFilter() === value) return;
      this.periodFilter.set(value as PeriodFilter);
      if (value === 'custom' && !this.customApplied()) return;
    } else if (key === 'kind') {
      this.kindFilter.set(value as KindFilter);
    } else if (key === 'subject') {
      this.subjectFilter.set(value as string | null);
    }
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

  protected clearFilters(): void {
    this.searchText.set('');
    this.kindFilter.set(null);
    this.subjectFilter.set(null);
    this.periodFilter.set('current');
    this.resetAndReload();
  }

  protected onPageChange(page: number): void {
    this.currentPage.set(page);
    this.expandedKey.set(null);
    this.load();
  }

  protected toggle(row: ExamAggregateRow): void {
    const key = this.key(row);
    if (this.expandedKey() === key) {
      this.expandedKey.set(null);
      return;
    }
    this.expandedKey.set(key);
    this.detailRequests.next(row);
  }

  protected load(): void {
    this.loading.set(true);
    this.loadFailed.set(false);
    this.loadRequests.next();
  }

  private resetAndReload(): void {
    this.currentPage.set(1);
    this.expandedKey.set(null);
    this.load();
  }

  private setupLoadPipeline(): void {
    this.loadRequests
      .pipe(
        switchMap(() => {
          const { from, to } = this.range();
          return this.scoresService
            .examAggregates({
              dateFrom: from,
              dateTo: to,
              campusId: this.campusId() || undefined,
              kind: this.kindFilter() ?? undefined,
              subjectId: this.subjectFilter() ?? undefined,
              search: this.searchText() || undefined,
              page: this.currentPage(),
            })
            .pipe(
              catchError(() => {
                this.rows.set([]);
                this.loadFailed.set(true);
                this.loading.set(false);
                return EMPTY;
              }),
            );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        this.rows.set(res.data);
        this.total.set(res.meta.total);
        this.failingExamCount.set(res.meta.failingExamCount);
        this.loading.set(false);
      });
  }

  private setupDetailPipeline(): void {
    this.detailRequests
      .pipe(
        switchMap((row) => {
          const key = this.key(row);
          this.detail.set({ key, loading: true, failed: false, subjects: [] });
          const subjects$ =
            row.kind === 'academy' ? this.academySubjects(row) : this.schoolSubjects(row);
          return subjects$.pipe(
            map((subjects) => ({ key, loading: false, failed: false, subjects })),
            catchError(() => of({ key, loading: false, failed: true, subjects: [] })),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((detail) => {
        // 有篩科目就先開那一科的分頁
        const filtered = detail.subjects.find((sub) => sub.subjectId === this.subjectFilter());
        this.activeSubjectId.set((filtered ?? detail.subjects[0])?.subjectId ?? null);
        this.detail.set(detail);
      });
  }

  /** 整場名單（開給幾班就列幾班，與列上的已登同一個母體；#3080 審） */
  private academySubjects(row: ExamAggregateRow) {
    return this.academyExamsService.getScores(row.examId).pipe(
      map(({ data }) => {
        const total = row.totalScore ?? 100;
        const students = data
          // 名單含考試日在籍但還沒登的（scored＋null），展開只列登過的
          .filter((s) => !(s.status === 'scored' && s.score === null))
          .map((s) => ({
            studentId: s.studentId,
            name: s.studentName,
            score: s.score,
            percent: s.score === null ? null : (s.score / total) * 100,
            failing: s.status === 'scored' && s.score !== null && this.failingRaw(row, s.score),
            absent: s.status === 'absent',
          }));
        return [
          {
            subjectId: 'academy',
            subjectName: row.subjectNames[0] ?? '',
            students: sortByScore(students),
            classes: [],
          },
        ];
      }),
    );
  }

  private schoolSubjects(row: ExamAggregateRow) {
    const campusId = this.campusId() || undefined;
    return forkJoin([
      this.schoolExamsService.get(row.examId, { campusId }),
      this.schoolExamsService.getScores(row.examId, undefined, campusId),
    ]).pipe(
      map(([{ data: exam }, { data: scores }]) =>
        exam.summary.bySubject.map((sub: SchoolSubjectSummary) => ({
          subjectId: sub.subjectId,
          subjectName: sub.subjectName,
          students: sortByScore(
            scores
              .filter((s) => s.subjectId === sub.subjectId)
              .map((s) => ({
                studentId: s.studentId,
                name: s.studentName,
                score: s.score,
                percent: s.score,
                failing: s.status === 'scored' && s.score !== null && s.score < PASS_PERCENT,
                absent: s.status === 'absent',
              })),
          ),
          classes: exam.summary.byClass.filter((c) => c.subjectId === sub.subjectId),
        })),
      ),
    );
  }

  protected activeSubject(d: ExamDetail): DetailSubject | undefined {
    return d.subjects.find((s) => s.subjectId === this.activeSubjectId()) ?? d.subjects[0];
  }

  /** 五格人數＋最高那格（橫條長度以它為 100%） */
  protected buckets(students: readonly DetailStudent[]): { counts: number[]; max: number } {
    const counts = [0, 0, 0, 0, 0];
    for (const s of students) {
      if (s.percent === null) continue;
      const i = s.percent < PASS_PERCENT ? 0 : Math.min(4, Math.floor(s.percent / 10) - 5);
      counts[i]++;
    }
    return { counts, max: Math.max(1, ...counts) };
  }

  /** 100 分制的數字（列上的平均、最低）是否低於這場的及格線 */
  protected isLow(percent: number | null, row?: ExamAggregateRow): boolean {
    return percent !== null && percent < (row ? this.passPercent(row) : PASS_PERCENT);
  }

  /** 及格線換成 100 分制：校內考有設就照它，沒設 60%；段考 60 分（同 API 的 isFailingScore） */
  private passPercent(row: ExamAggregateRow): number {
    return row.passScore === null ? PASS_PERCENT : (row.passScore / (row.totalScore ?? 100)) * 100;
  }

  /** 原始分數是否不及格（同 API：score < passScore，沒設照滿分 60%） */
  private failingRaw(row: ExamAggregateRow, score: number): boolean {
    return row.passScore === null ? score < (row.totalScore ?? 100) * 0.6 : score < row.passScore;
  }

  protected round(n: number | null): string {
    return n === null ? '—' : String(Math.round(n * 10) / 10);
  }

  /** `2026-10-04` → `10/4` */
  protected md(date: string): string {
    return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
  }

  /** 對象：校內考是班名；段考「學校 · 國二、國三」（年級由登過分的學生推，沒有就只寫學校） */
  protected target(row: ExamAggregateRow): string {
    const grades = row.grades.map((g) => GRADE_LEVEL_LABELS[g as GradeLevel] ?? g).join('、');
    return grades ? `${row.targetLabel} · ${grades}` : row.targetLabel;
  }

  protected scoreLink(row: ExamAggregateRow): unknown[] {
    return ['/admin/grades/exams', row.kind, row.examId, 'scores'];
  }
}

/** 分數高到低；缺考、沒分數排最後 */
function sortByScore(students: DetailStudent[]): DetailStudent[] {
  return [...students].sort((a, b) => (b.percent ?? -1) - (a.percent ?? -1));
}
