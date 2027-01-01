import type { TabLifecycle } from '@core/tab-reuse.strategy';
import { HeightFollowDirective } from '@shared/directives/height-follow.directive';
import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import type { Subscription } from 'rxjs';

import { RouteObj } from '@core/smart-enums/routes-catalog';
import { ChildScopeService } from '@core/child-scope.service';
import {
  ParentGradesService,
  type ParentGradePeriod,
  type ParentScoreRecord,
} from '@core/parent-grades.service';
import { SystemClockService } from '@core/system-clock.service';
import { isFailingScore } from '@shared/utils/score-threshold.util';
import { DataChipComponent } from '@shared/components/status/data-chip/data-chip.component';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { ChildSwitcherComponent } from '../../shared/child-switcher/child-switcher.component';
import { ChildScopeGateComponent } from '../../shared/child-scope-gate/child-scope-gate.component';
import {
  SCORE_STATUS_LABELS,
  defaultPeriodFilter,
  filterByPeriod,
  RANGE_OPTIONS,
  monthDay,
  classOf,
  NON_CLASS_GROUPS,
  filterByRange,
  groupByClass,
  isNewRecord,
  latestExamLabel,
  recordedOn,
  type RangeFilter,
  periodOptions,
  type PeriodFilter,
} from './grades.util';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import { SelectFieldComponent } from '@shared/components/select-field/select-field.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { SelectedIndicatorDirective } from '@shared/directives/selected-indicator.directive';

/**
 * **必須 ≤ API 的上限**（`apps/api/src/routes/parent/grades.ts` 的
 * `pageSize: …max(100)`）。原本寫 200 —— 超過上限，於是每一次請求都被 Zod 擋成
 * 400，**這一頁從來沒有載入成功過**，畫面永遠是「載入失敗」。
 *
 * 沒有人發現，是因為 seed 裡沒有任何 `parent` 角色，這一頁打不開（#518）。
 *
 * **改成 100 之後多出一個問題**：這一頁沒有分頁 UI，是一次撈完再前端篩。
 * 超過 100 筆就會被截斷，而**截斷是安靜的** —— 所以下面用 `meta.total`
 * 跟實際拿到的筆數比對，不一致就講出來。**不要把大聲的失敗換成安靜的截斷。**
 */
const PAGE_SIZE = 100;

@Component({
  selector: 'app-grades',
  standalone: true,
  imports: [
    SelectedIndicatorDirective,
    TextSwapDirective,
    HeightFollowDirective,
    SkeletonComponent,
    SelectFieldComponent,
    NgTemplateOutlet,
    PageOpenComponent,
    ChildSwitcherComponent,
    ChildScopeGateComponent,
    DataChipComponent,
    EmptyStateComponent,
  ],
  templateUrl: './grades.component.html',
})
export class GradesComponent implements OnInit, TabLifecycle {
  readonly page = input.required<RouteObj>();

  protected readonly childScope = inject(ChildScopeService);
  private readonly gradesService = inject(ParentGradesService);
  /** 頁內模式切換的同文件 VT（#1641 項 4） */
  private readonly viewTransition = injectViewTransition();
  protected readonly today = inject(SystemClockService).todayTaipei;
  protected readonly rangeOptions = RANGE_OPTIONS;
  protected readonly monthDay = monthDay;
  protected readonly latestExamLabel = latestExamLabel;

  protected readonly statusLabels = SCORE_STATUS_LABELS;

  /** 列的內容住在 ng-template 裡（可展開與不可展開兩種外框共用），那裡的 `let-` 變數沒有型別 */
  protected statusLabel(record: ParentScoreRecord): string {
    return this.statusLabels[record.status];
  }

  protected readonly records = signal<ParentScoreRecord[]>([]);
  protected readonly recentCount = signal(0);
  /** 伺服器說總共有幾筆 —— 用來偵測「這一頁只拿到前 N 筆」 */
  protected readonly total = signal(0);

  /** 被截斷了：拿到的比總數少。沒有分頁 UI，所以只能講出來 */
  protected readonly truncated = computed(() => this.total() > this.records().length);
  protected readonly loading = signal(false);
  protected readonly failed = signal(false);
  /** 第一次的成績回來（或失敗）之前；換孩子時不回到 false —— 色面留著上一個孩子的字，不縮回去 */
  private readonly settled = signal(false);
  /**
   * 色面與篩選列先畫成「有資料」的形狀（#1859）：第一次的成績還沒回來，而且不是「沒有孩子」或孩子清單讀取失敗
   * （那兩種下面是 child-scope-gate 的說明，不會有成績）。
   */
  protected readonly bandPending = computed(() => {
    if (this.settled() || this.childScope.status() === 'failed') return false;
    return !(this.childScope.status() === 'ready' && this.childScope.children().length === 0);
  });
  /** 機構的期（`billing_periods`）＝學期篩選的選項來源（#1076） */
  protected readonly periods = signal<ParentGradePeriod[]>([]);
  /** `null`＝使用者還沒選過，第一次拿到期清單時套預設（含今天的期） */
  protected readonly periodFilter = signal<PeriodFilter | null>(null);
  protected readonly periodOptions = computed(() => periodOptions(this.periods(), this.records()));
  /** `null`＝全部課程 */
  protected readonly classFilter = signal<string | null>(null);
  protected readonly rangeFilter = signal<RangeFilter>('all');
  /** 第一次拿到期清單時算出的預設學期（含今天的期）；「清除篩選」回到它 */
  private readonly defaultPeriod = signal<PeriodFilter>('all');

  /** 課程下拉只列這個孩子有成績的課（含「學校段考」） */
  protected readonly classOptions = computed(() => [
    // 「全部課程」是一個選項（A6 下拉的第一項），不是清除鈕
    { label: '全部課程', value: null as string | null },
    ...[...new Set(this.records().map(classOf))].map((name) => ({ label: name, value: name })),
  ]);

  private readonly filteredRecords = computed(() => {
    const byClass = this.classFilter()
      ? this.records().filter((r) => classOf(r) === this.classFilter())
      : this.records();
    const byPeriod = filterByPeriod(byClass, this.periodFilter() ?? 'all', this.periods());
    return filterByRange(byPeriod, this.rangeFilter(), this.today());
  });

  protected readonly groups = computed(() => groupByClass(this.filteredRecords()));
  protected readonly shownCount = computed(() => this.filteredRecords().length);
  protected readonly filtered = computed(
    () =>
      this.classFilter() !== null ||
      this.rangeFilter() !== 'all' ||
      (this.periodFilter() ?? 'all') !== this.defaultPeriod(),
  );

  /** 篩選前最新一筆已登錄的成績（API 已新到舊）——開場標題句用 */
  protected readonly latest = computed(
    () => this.records().find((r) => r.status === 'scored' && r.score !== null) ?? null,
  );
  /** 「N 個班」只數真的班：學校段考、跨班考試不是班（#2962） */
  protected readonly classCount = computed(
    () => groupByClass(this.records()).filter((g) => !NON_CLASS_GROUPS.has(g.name)).length,
  );

  constructor() {
    effect(() => {
      const childId = this.childScope.activeChildId();
      // 同一個孩子不重來：常駐離開期間孩子被別頁換走又換回，回來時 effect 會再跑一次（#3195）——
      // 那次不清篩選、不整頁重讀，交給 onTabResume 安靜重讀
      if (!childId || childId === this.loadedChild) return;
      this.loadedChild = childId;
      untracked(() => {
        // **換孩子 = 換一整組科目**，所以舊的課程篩選要一起丟掉（#703）。
        //
        // 不丟的話它不是「篩選殘留」這麼單純：`classOptions()` 是從 `records()`
        // 算出來的，舊科目在新孩子身上不存在 → `p-select` 解不出標籤 →
        // **退回顯示 placeholder「全部科目」**。篩選還在生效，控制項卻長得像沒有篩選，
        // 而空狀態文案跟「這個孩子真的沒有成績」一模一樣 —— 家長讀成後者。
        //
        // **學期篩選刻意不重設**：期是機構的，換孩子還是同一組期，選中的那個顯示得出來、
        // 不會騙人，所以使用者的選擇留著。會騙人的只有「值還在生效但畫面上消失」的那一個。
        this.classFilter.set(null);
        this.rangeFilter.set('all');
        this.load(childId);
      });
    });
  }

  ngOnInit(): void {
    this.childScope.load();
  }

  /** 上次整頁載入的孩子：換孩子的 effect 去重、onTabResume 判斷離開期間換了沒 */
  private loadedChild: string | null = null;

  /** 底部列分頁常駐（#3195）：這頁沒有自動刷新，離開時沒有東西要停 */
  onTabPause(): void {}

  /** 回來：同一個孩子就安靜重讀（篩選留著、不出骨架）；換了交給換孩子的 effect */
  onTabResume(): void {
    const childId = this.childScope.activeChildId();
    if (childId && childId === this.loadedChild) this.load(childId, true);
  }

  protected onClassChange(name: string | null): void {
    this.classFilter.set(name);
  }

  protected onRangeChange(range: RangeFilter): void {
    this.viewTransition(() => this.rangeFilter.set(range));
  }

  protected clearFilters(): void {
    this.classFilter.set(null);
    this.rangeFilter.set('all');
    this.periodFilter.set(this.defaultPeriod());
  }

  protected isNew(record: ParentScoreRecord): boolean {
    return isNewRecord(record, this.today());
  }

  protected recordedOn(record: ParentScoreRecord): string {
    return recordedOn(record);
  }

  protected onPeriodChange(filter: PeriodFilter | null): void {
    this.periodFilter.set(filter ?? 'all');
  }

  /**
   * 及格判斷不傳 `passScore`——`GET /api/me/grades` 目前不回這個欄位，
   * 純函式的三層退路本來就是為了這裡：拿不到就退化成總分比例，不是報錯。
   */
  protected isFailing(record: ParentScoreRecord): boolean {
    return isFailingScore(record.score, { totalScore: record.totalScore });
  }

  /** 換孩子很快（A→B→A）時，上一個請求晚到不能蓋掉現在這個孩子的 —— 新的一發出就取消舊的（#1978） */
  private loadSub?: Subscription;

  /** `quiet`：不設讀取中（模板只在 `!loading()` 畫內容）、失敗留著舊的（#3195 常駐頁回來） */
  private load(childId: string, quiet = false): void {
    if (!quiet) {
      this.loading.set(true);
      this.failed.set(false);
    }

    this.loadSub?.unsubscribe();
    this.loadSub = this.gradesService.list({ childId, pageSize: PAGE_SIZE }).subscribe({
      next: (res) => {
        this.records.set(res.data);
        this.recentCount.set(res.meta.recentCount);
        this.total.set(res.meta.total);
        this.periods.set(res.meta.periods);
        this.defaultPeriod.set(defaultPeriodFilter(res.meta.periods, this.today()));
        if (this.periodFilter() === null) this.periodFilter.set(this.defaultPeriod());
        this.loading.set(false);
        this.settled.set(true);
      },
      error: () => {
        if (quiet) return;
        this.failed.set(true);
        this.loading.set(false);
        this.settled.set(true);
        this.records.set([]);
        this.recentCount.set(0);
        this.total.set(0);
      },
    });
  }
}
