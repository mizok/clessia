import type { TabLifecycle } from '@core/tab-reuse.strategy';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NgTemplateOutlet } from '@angular/common';
import { RouterLink } from '@angular/router';

import {
  AcademyExamsService,
  type AcademyExamListItem,
  type AcademyExamType,
} from '@core/academy-exams.service';
import { StudentsService } from '@core/students.service';
import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';
import { ChapterHeadComponent } from '@shared/components/chapter-head/chapter-head.component';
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
import { fmtDay } from '../schedule/schedule.util';
import { SelectedIndicatorDirective } from '@shared/directives/selected-indicator.directive';

const TYPE_LABELS: Record<AcademyExamType, string> = {
  quiz: '小考',
  mock_exam: '模擬考',
  placement_test: '分班考',
};

/** 待處理一次撈齊（API 上限 200）；全部分頁走伺服器分頁 */
const PENDING_SIZE = 200;
const PAGE_SIZE = 20;

interface ClassRef {
  readonly id: string;
  readonly name: string;
}

/** 一列考試（畫面用） */
export interface TeacherExamRow {
  readonly id: string;
  readonly name: string;
  /** 「小考 · 進行中」 */
  readonly meta: string;
  /** 自己任課的班名；一個都對不上（前任的班）就寫全部 */
  readonly classes: string;
  /** 跨班時別人的班有幾個（不列班名） */
  readonly others: number;
  /** 「數學 · 12/17（四）」 */
  readonly when: string;
  readonly scoreCount: number;
  readonly expectedCount: number;
  /** 跨班考試：進度是全場的數（列表 API 只給全場），後面標「（全場）」 */
  readonly wholeExam: boolean;
  readonly closed: boolean;
  /** 進度條寬度（%）；沒有分母是 0 */
  readonly pct: number;
}

/** 跟登分頁同一個判準：沒有一班能改＝只能看（#3545） */
const canEditExam = (exam: AcademyExamListItem): boolean =>
  exam.classes.some((c) => c.myAccess === 'edit');

export function toTeacherExamRow(
  exam: AcademyExamListItem,
  mine: ReadonlySet<string>,
): TeacherExamRow {
  const own = exam.classes.filter((c) => mine.has(c.id));
  const shown = own.length > 0 ? own : exam.classes;
  // 考試已完成的照寫「已完成」
  const status = exam.status !== 'active' ? '已完成' : canEditExam(exam) ? '進行中' : '只能看';
  return {
    id: exam.id,
    name: exam.name,
    meta: `${TYPE_LABELS[exam.examType] ?? exam.examType} · ${status}`,
    classes: shown.map((c) => c.name).join('、'),
    others: exam.classes.length - shown.length,
    when: [exam.subjectName, fmtDay(exam.examDate)].filter(Boolean).join(' · '),
    scoreCount: exam.scoreCount,
    expectedCount: exam.expectedCount,
    wholeExam: exam.classes.length > 1,
    closed: exam.status === 'closed',
    pct: exam.expectedCount > 0 ? Math.min(100, (exam.scoreCount / exam.expectedCount) * 100) : 0,
  };
}

/**
 * 老師端成績登錄（#3122，kb/wiki/specs/teacher/assessments.md）：我任課班的補習班考試 → 點一場登分。
 * 範圍由 API 收（`GET /api/academy-exams` 對老師只回含自己任課班的考試）；登分頁是管理端那個共用元件。
 * 版式同管理端考試管理：色面一句 → 灰帶（待處理／全部）→ 待處理分「還沒登」「登到一半」兩章。
 * 不做：新增考試（擁有者 12-19 裁「這次不放」）、學校考試（成績 API 只給管理員）。
 */
@Component({
  selector: 'app-teacher-grades',
  imports: [
    SelectedIndicatorDirective,
    NgTemplateOutlet,
    RouterLink,
    PageOpenComponent,
    ChapterHeadComponent,
    EmptyStateComponent,
    FilterBarComponent,
    LoadFailedComponent,
    PagerComponent,
    SkeletonComponent,
  ],
  templateUrl: './grades.page.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GradesPage implements TabLifecycle {
  readonly page = input.required<RouteObj>();

  private readonly exams = inject(AcademyExamsService);
  private readonly students = inject(StudentsService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly PAGE_SIZE = PAGE_SIZE;
  protected readonly scoreLink = RoutesCatalog.TEACHER_GRADES.absolutePath;

  protected readonly tab = signal<'pending' | 'all'>('pending');
  /** 自己任課的班（現任）；undefined＝讀取中、null＝讀不到 */
  protected readonly myClasses = signal<readonly ClassRef[] | undefined | null>(undefined);
  protected readonly pending = signal<readonly AcademyExamListItem[] | undefined | null>(undefined);
  protected readonly all = signal<
    { readonly rows: readonly AcademyExamListItem[]; readonly total: number } | undefined | null
  >(undefined);
  /** 不帶篩選時的全部場數（色面副行、「全部」分頁的數字）；篩班級時不跟著變 */
  protected readonly examTotal = signal<number | null>(null);
  protected readonly allPage = signal(1);
  protected readonly classFilter = signal<string | null>(null);

  private readonly mineSet = computed(() => new Set((this.myClasses() ?? []).map((c) => c.id)));

  protected readonly pendingRows = computed(() =>
    (this.pending() ?? []).map((e) => toTeacherExamRow(e, this.mineSet())),
  );
  protected readonly allRows = computed(() =>
    (this.all()?.rows ?? []).map((e) => toTeacherExamRow(e, this.mineSet())),
  );

  /** 待處理分章：一筆都沒登＝還沒登，其餘＝登到一半（同管理端 `chapterExamRows`）；空章不出 */
  protected readonly chapters = computed(() => {
    const rows = this.pendingRows();
    return [
      { key: 'none', name: '還沒登', rows: rows.filter((r) => r.scoreCount === 0) },
      { key: 'partial', name: '登到一半', rows: rows.filter((r) => r.scoreCount > 0) },
    ].filter((c) => c.rows.length > 0);
  });

  /** 色面主句；讀取中／讀不到時 null（寫頁名，不說「都登完了」） */
  protected readonly heroLines = computed<readonly string[] | null>(() => {
    const list = this.pending();
    if (!list) return null;
    if (this.myClasses()?.length === 0 && list.length === 0) return null;
    const none = list.filter((e) => e.scoreCount === 0).length;
    const partial = list.length - none;
    if (list.length === 0) return ['你班上的考試成績都登完了。'];
    const parts = [
      none > 0 ? `${none} 場還沒開始登成績` : '',
      partial > 0 ? `${partial} 場登到一半` : '',
    ].filter(Boolean);
    return parts.map((p, i) => (i === parts.length - 1 ? `${p}。` : `${p}，`));
  });

  /** 色面副行（只放資料）：你任課的 N 個班 · 共 M 場考試 */
  protected readonly heroSub = computed(() => {
    const classes = this.myClasses();
    if (!classes || classes.length === 0) return '';
    const total = this.examTotal();
    return `你任課的 ${classes.length} 個班${total !== null ? ` · 共 ${total} 場考試` : ''}`;
  });

  protected readonly filterFields = computed<FilterBarField[]>(() => [
    {
      key: 'class',
      label: '班級',
      long: true,
      options: [
        { label: '全部', value: null },
        ...(this.myClasses() ?? []).map((c) => ({ label: c.name, value: c.id })),
      ],
      value: this.classFilter(),
    },
  ]);

  constructor() {
    this.load();
  }

  /** 底部列分頁常駐（#3195）：這頁沒有自動刷新，離開時沒有東西要停 */
  onTabPause(): void {}

  /** 回來：安靜重抓——三塊都留在畫面上不回骨架，回應到了才換；失敗留著舊的 */
  onTabResume(): void {
    this.load(true);
  }

  /** `quiet`：不先清回骨架、失敗不蓋掉舊資料（#3195 常駐頁回來） */
  protected load(quiet = false): void {
    if (!quiet) {
      this.myClasses.set(undefined);
      this.pending.set(undefined);
    }
    this.students
      .listAllTaughtByMe()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => {
          const byId = new Map<string, ClassRef>();
          for (const s of list) for (const c of s.classes ?? []) byId.set(c.id, c);
          this.myClasses.set(
            [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant')),
          );
        },
        error: () => {
          if (!quiet) this.myClasses.set(null);
        },
      });
    this.exams
      .list({ todo: true, pageSize: PENDING_SIZE })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        // 只能看的登不了、永遠清不掉，不算待處理（#3545）；「全部」照列
        next: (res) => this.pending.set(res.data.filter(canEditExam)),
        error: () => {
          if (!quiet) this.pending.set(null);
        },
      });
    this.loadAll(quiet);
  }

  private loadAll(quiet = false): void {
    if (!quiet) this.all.set(undefined);
    const classId = this.classFilter() ?? undefined;
    this.exams
      .list({ classId, page: this.allPage(), pageSize: PAGE_SIZE })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.all.set({ rows: res.data, total: res.meta.total });
          if (!classId) this.examTotal.set(res.meta.total);
        },
        error: () => {
          if (!quiet) this.all.set(null);
        },
      });
  }

  protected setTab(tab: 'pending' | 'all'): void {
    this.tab.set(tab);
  }

  protected onFilterChange({ key, value }: FilterBarChange): void {
    if (key !== 'class') return;
    this.classFilter.set((value as string | null) ?? null);
    this.allPage.set(1);
    this.loadAll();
  }

  protected onPage(page: number): void {
    this.allPage.set(page);
    this.loadAll();
  }

  protected retry(): void {
    this.load();
  }
}
