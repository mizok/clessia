import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { skip } from 'rxjs';
import { RouterLink } from '@angular/router';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { endOfMonth, format, parseISO, startOfMonth, subMonths } from 'date-fns';
import { PagerComponent } from '@shared/components/pager/pager.component';

import { AuthService } from '@core/auth.service';
import { CampusContextService } from '@core/campus-context.service';
import { CampusScopeNoteComponent } from '@shared/components/campus-scope-note/campus-scope-note.component';
import { SessionsService, type ChangeLogEntry } from '@core/sessions.service';
import { RouteObj, RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { SystemClockService } from '@core/system-clock.service';
import { ChangeLogListComponent } from '@shared/components/change-log-list/change-log-list.component';
import { CHANGE_TYPE_LABELS } from '@shared/components/change-log-list/change-log.util';
import { SearchFieldComponent } from '@shared/components/search-field/search-field.component';
import { SelectFieldComponent } from '@shared/components/select-field/select-field.component';
import { LIST_PAGE_SIZE } from '@shared/utils/list-page-size';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';

const PAGE_SIZE = LIST_PAGE_SIZE;
const MONTHS_BACK = 12;

/**
 * **有標籤但不給篩的類型。**
 *
 * - `creation` —— 後端合成的，不是真的 enum 值，篩不到
 * - `makeup` —— **後端還不收**：`ChangeLogQuerySchema.changeType`
 *   （`apps/api/src/routes/sessions.ts`）的 `z.enum` 目前沒有 `makeup`，
 *   送過去會被 zod 擋成 400。**給一個必然出錯的選項比不給更糟** ——
 *   使用者會以為「補課這個月沒有」，而真相是那個請求根本沒送到查詢。
 *
 * 列表本身不受影響：`ChangeLogEntrySchema.changeType` 是 `z.string()`，
 * 所以 makeup 的列**撈得回來也顯示得出來**，只是不能單獨篩。
 *
 * **等後端把 `makeup` 加進 `ChangeLogQuerySchema` 之後，把它從這裡拿掉。**
 */
const UNFILTERABLE_CHANGE_TYPES = new Set(['creation', 'makeup']);

@Component({
  selector: 'app-changes',
  imports: [
    TextSwapDirective,
    SkeletonComponent,
    CampusScopeNoteComponent,
    ChangeLogListComponent,
    RouterLink,
    PagerComponent,
    SearchFieldComponent,
    SelectFieldComponent,
    PageOpenComponent,
  ],
  templateUrl: './changes.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChangesComponent {
  readonly page = input.required<RouteObj>();

  private readonly sessionsService = inject(SessionsService);
  /** 分校跟頂欄走（#1138）：頁內分校下拉拿掉 */
  private readonly campusCtx = inject(CampusContextService);
  private readonly clock = inject(SystemClockService);
  private readonly destroyRef = inject(DestroyRef);
  /** 重發家長通知要做異動的權限（同 API mount，#2759） */
  protected readonly canRetryNotice = inject(AuthService).hasPermission('manage_courses');
  protected readonly retryingKey = signal<string | null>(null);

  protected readonly scheduleLink = RoutesCatalog.ADMIN_SESSIONS.absolutePath;

  protected readonly loading = signal(true);
  protected readonly loadError = signal(false);
  protected readonly entries = signal<ChangeLogEntry[]>([]);
  protected readonly total = signal(0);
  protected readonly currentPage = signal(1);

  /** 開場標題用：頂欄這間分校這個月（不看類型、搜尋篩選）總共幾則、其中停課幾堂 */
  protected readonly monthTotal = signal<number | null>(null);
  protected readonly monthCancelled = signal<number | null>(null);

  protected readonly todayStr = this.clock.todayTaipei();
  private readonly today = this.todayStr;
  protected readonly month = signal(this.today.slice(0, 7));
  protected readonly changeType = signal<string | null>(null);
  /** 老師或班級（後端 `q`，#1412）。只影響列表，不影響開場的月總數 */
  protected readonly query = signal('');
  private readonly campusId = this.campusCtx.id;
  /** 手機上「篩選」那一列展開與否；桌機永遠展開（wide:grid） */
  protected readonly filtersOpen = signal(false);

  protected readonly monthOptions = Array.from({ length: MONTHS_BACK }, (_, i) => {
    const date = subMonths(parseISO(this.today), i);
    return { label: format(date, 'yyyy 年 M 月'), value: format(date, 'yyyy-MM') };
  });

  protected readonly changeTypeOptions = [
    { label: '全部異動', value: null as string | null },
    ...Object.entries(CHANGE_TYPE_LABELS)
      .filter(([value]) => !UNFILTERABLE_CHANGE_TYPES.has(value))
      .map(([value, label]) => ({ label, value: value as string | null })),
  ];

  protected readonly monthNumber = computed(() => Number(this.month().slice(5)));
  protected readonly filtered = computed(() => !!this.changeType() || !!this.query());

  /** 手機上收進「篩選」那一列的摘要 */
  protected readonly filterSummary = computed(() => {
    const type = this.changeTypeOptions.find((o) => o.value === this.changeType())?.label;
    const parts = [type ?? '全部異動'];
    if (this.query()) parts.push(`「${this.query()}」`);
    return parts.join(' · ');
  });

  protected readonly pageSize = PAGE_SIZE;

  constructor() {
    this.campusCtx.use();
    // 初次載入在下面；這裡只管之後頂欄換分校。開場的月總數也跟分校走（#2924 A21／A1：
    // 原本數全機構，清單數頂欄這間，「11 則異動」對「共 3 則」）
    toObservable(this.campusId)
      .pipe(skip(1), takeUntilDestroyed())
      .subscribe(() => {
        this.resetToFirstPage();
        this.loadMonthSummary();
      });

    this.load();
    this.loadMonthSummary();
  }

  protected onMonthChange(value: string): void {
    this.month.set(value);
    this.resetToFirstPage();
    this.loadMonthSummary();
  }

  protected onChangeTypeChange(value: string | null): void {
    this.changeType.set(value);
    this.resetToFirstPage();
  }

  protected onQueryChange(value: string): void {
    this.query.set(value);
    this.resetToFirstPage();
  }

  protected resetFilters(): void {
    this.changeType.set(null);
    this.query.set('');
    this.resetToFirstPage();
  }

  protected onPageChange(page: number): void {
    this.currentPage.set(page);
    this.load();
  }

  /** 換篩選條件後停在第 3 頁沒有意義 —— 結果集已經不同了。 */
  private resetToFirstPage(): void {
    this.currentPage.set(1);
    this.load();
  }

  private monthRange(): { from: string; to: string } {
    const base = parseISO(`${this.month()}-01`);
    return {
      from: format(startOfMonth(base), 'yyyy-MM-dd'),
      to: format(endOfMonth(base), 'yyyy-MM-dd'),
    };
  }

  /** #2759：重發完安靜重抓這一頁（不閃骨架），那一則換成新的通知數或仍寫「通知沒發出去」 */
  protected retryNotice({ key, changeId }: { key: string; changeId: string }): void {
    this.retryingKey.set(key);
    this.sessionsService
      .retryChangeNotice(changeId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.load(true),
        error: () => this.load(true),
      });
  }

  private load(quiet = false): void {
    if (!quiet) this.loading.set(true);
    this.loadError.set(false);

    this.sessionsService
      .listChanges({
        ...this.monthRange(),
        changeType: this.changeType() ?? undefined,
        q: this.query() || undefined,
        campusId: this.campusId() ?? undefined,
        page: this.currentPage(),
        pageSize: PAGE_SIZE,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.entries.set(res.data);
          this.total.set(res.meta.total);
          this.loading.set(false);
          this.retryingKey.set(null);
        },
        error: () => {
          this.retryingKey.set(null);
          this.entries.set([]);
          this.total.set(0);
          this.loadError.set(true);
          this.loading.set(false);
        },
      });
  }

  /**
   * 開場標題的兩個數字。只要 total，所以 pageSize 1。
   * 失敗就不顯示數字（標題退回頁名），不影響列表。
   */
  private loadMonthSummary(): void {
    this.monthTotal.set(null);
    this.monthCancelled.set(null);
    const range = this.monthRange();
    for (const [changeType, target] of [
      [undefined, this.monthTotal],
      ['cancellation', this.monthCancelled],
    ] as const) {
      this.sessionsService
        .listChanges({
          ...range,
          changeType,
          campusId: this.campusId() ?? undefined,
          page: 1,
          pageSize: 1,
        })
        .pipe(takeUntilDestroyed(this.destroyRef))
        // 「N 則異動」數則、「停課 N 堂」數堂（#1314 S3：分頁改以則計之後兩者不同）
        .subscribe({
          next: (res) =>
            target.set(changeType === 'cancellation' ? res.meta.rowTotal : res.meta.total),
          error: () => target.set(null),
        });
    }
  }
}
