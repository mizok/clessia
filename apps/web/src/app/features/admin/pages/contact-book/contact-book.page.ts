import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { ReloadVeilComponent } from '@shared/components/reload-veil/reload-veil.component';
import { Component, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { format } from 'date-fns';
import { Subject, catchError, filter, map, of, switchMap } from 'rxjs';

import { ButtonModule } from 'primeng/button';
import { DatePickerModule } from 'primeng/datepicker';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';

import type { RouteObj } from '@core/smart-enums/routes-catalog';
import { OverlayContainerService } from '@core/overlay-container.service';
import {
  ContactBookService,
  type ContactBookEntry,
  type ContactBookQueryParams,
  type MissingContactBookStudent,
} from '@core/contact-book.service';
import { StudentsService, type Student } from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';
import { CampusContextService } from '@core/campus-context.service';
import { ReferenceDataService } from '@core/reference-data.service';

import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { SelectFieldComponent } from '@shared/components/select-field/select-field.component';
import { StudentAutocompleteComponent } from '@shared/components/student-autocomplete/student-autocomplete.component';

import { ContactBookEntryDialogComponent } from '@shared/components/contact-book-entry-dialog/contact-book-entry-dialog.component';
import {
  dateRangeOf,
  dayLabel,
  weekStart,
  groupEntriesByDay,
  groupMissingByClass,
  missingDayOptions,
  OTHER_DAY,
  editedCellText,
  signedCellText,
  signedSummary,
  CUSTOM_PERIOD,
  PERIOD_OPTIONS,
} from './contact-book.util';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { DayChipComponent } from '@shared/components/filter-bar/day-chip.component';
import {
  FilterBarComponent,
  type FilterBarChange,
  type FilterBarField,
} from '@shared/components/filter-bar/filter-bar.component';
import { CampusScopeLineComponent } from '@shared/components/campus-scope-line/campus-scope-line.component';

const DEFAULT_RANGE_DAYS = 7;

/**
 * 聯絡簿（管理端）—— 見 kb/wiki/rules/contact-book-rules.md 與
 * kb/wiki/architecture/admin-contact-book-page.md。
 *
 * **這一頁是監看不是撰寫。** rules 規則 4 指派給管理端的任務只有一句：
 * 「能看哪些還沒簽」。撰寫是帶班老師的工作流（老師端 P3）。
 *
 * **未簽收篩選在前端做，而且是誠實的** —— `GET /api/contact-book` 沒有分頁，
 * 回的是符合日期區間的**全部**，所以手上的資料是完整的。
 * （A6 對齊後依日分段、沒有分頁。）
 * （對照 `/api/invoices`：那支有分頁，前端篩就只篩得到當頁，所以繳費頁沒有做狀態篩選。
 * 判斷「前端能不能篩」看的是資料完不完整，不是「前端篩」這個做法本身。）
 *
 * 量的控制靠日期區間，預設最近 7 天 —— 不給預設等於每次進頁全撈歷史。
 */
@Component({
  selector: 'app-admin-contact-book',
  standalone: true,
  imports: [
    CampusScopeLineComponent,
    TextSwapDirective,
    SkeletonComponent,
    ReloadVeilComponent,
    FormsModule,
    ButtonModule,
    DatePickerModule,
    EmptyStateComponent,
    StudentAutocompleteComponent,
    SelectFieldComponent,
    PageOpenComponent,
    FilterBarComponent,
    DayChipComponent,
  ],
  providers: [DialogService],
  templateUrl: './contact-book.page.html',
})
export class ContactBookPage {
  readonly page = input.required<RouteObj>();

  private readonly service = inject(ContactBookService);
  private readonly studentsService = inject(StudentsService);
  private readonly messageService = inject(MessageService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);

  /**
   * 預設查詢區間的基準日。台北日期而不是瀏覽器本地日期 —— 後端的「今天」是
   * 台北的（`getCurrentTaipeiDateString()`），基準差一天的話**預設區間就跟
   * 伺服器認知的那一段錯開**，而使用者看到的只是「這幾天好像少了一筆」（#467 同族）。
   */
  private readonly systemClock = inject(SystemClockService);
  private readonly campusCtx = inject(CampusContextService);
  /** 頂欄分校（K4）：三支 API 收 campusId，只能縮小範圍 */
  private get campusId(): string | undefined {
    return this.campusCtx.id() ?? undefined;
  }
  /** 頁內模式切換的同文件 VT（#1641 項 4） */
  private readonly viewTransition = injectViewTransition();
  /** 這一輪重抓是補寫造成的 —— 回應套上時列表帶名字 */
  private reloadRows = false;
  protected get today(): string {
    return this.systemClock.todayTaipei();
  }

  protected readonly entries = signal<ContactBookEntry[]>([]);

  // ── 當日待辦：這天該寫但還沒寫的 ────────────────────────────────────────
  //
  // **跟下面的列表是兩個獨立的查詢，不共用日期。** 缺漏名單問的是「某一天」，
  // 列表問的是「一段區間」—— 綁在一起的話改區間結束日會同時動到兩件事。
  // 這個端點的消費場景是行政的當日待辦，所以它自己的預設就是今天。
  protected readonly missing = signal<MissingContactBookStudent[]>([]);
  protected readonly missingLoading = signal(true);
  protected readonly missingFailed = signal(false);
  /**
   * **這個初始值會被寫進資料庫**（`entryDate`，`PUT /api/contact-book` 的鍵是
   * `student_id, entry_date`）—— 所以它錯的後果不是顯示差一天，是**聯絡簿補寫
   * 到錯的日期底下**。用台北曆日開始，跟後端同一個曆法。
   *
   * 使用者之後在日期選擇器改成別的日期時，那是他挑的本地曆日，
   * `format()` 照本地格式化是對的 —— **只有「一開始是哪一天」需要跟伺服器對齊**。
   */
  protected missingDate: Date = new Date(`${this.systemClock.todayTaipei()}T00:00:00`);
  /** 缺漏名單日期下拉的選中值：一個日期，或 `OTHER_DAY`（此時顯示 datepicker） */
  protected readonly missingPick = signal<string>(this.systemClock.todayTaipei());
  protected readonly missingDayOptions = missingDayOptions(this.systemClock.todayTaipei());
  protected readonly loading = signal(true);
  protected readonly failed = signal(false);

  protected readonly unsignedOnly = signal(false);
  protected readonly student = signal<Student | string | null>(null);
  protected readonly studentSuggestions = signal<Student[]>([]);

  /** p-datepicker 的 range 模式給的是 `[start, end]`，end 在選第一個日期時是 null */
  protected dateRange: Date[] | null = initialRange(this.today);

  protected readonly selectedStudent = computed(() => {
    const value = this.student();
    return typeof value === 'string' || value === null ? null : value;
  });

  /** 三個數字算的是**日期區間內的全部**，不是當頁 —— 資料完整才敢這樣寫 */
  protected readonly summary = computed(() => signedSummary(this.entries()));

  protected readonly visibleEntries = computed(() =>
    this.unsignedOnly() ? this.entries().filter((entry) => !entry.isSigned) : this.entries(),
  );

  /** 依日分段（A6）。篩選中的日段全部展開，沒篩選只展開最新一天 */
  protected readonly dayGroups = computed(() => groupEntriesByDay(this.visibleEntries()));

  /** 一班一列（A6）：缺漏名單的分組鍵是班，同生跨班只歸第一個班 */
  protected readonly missingGroups = computed(() => groupMissingByClass(this.missing()));

  protected readonly hasFilters = computed(
    () => this.unsignedOnly() || this.selectedStudent() !== null,
  );

  /**
   * 色面兩個數字（A6）：**固定**「今天還沒寫」「這週家長還沒簽」，**不隨下面的篩選／日期走**。
   * 各自一支獨立的請求（今天的缺漏名單；週一到今天的列表）；失敗就顯示「—」，不宣稱 0。
   */
  protected readonly heroMissingToday = signal<number | null>(null);
  protected readonly heroUnsignedWeek = signal<number | null>(null);

  // ponytail: 「這週還沒簽」是前端數整週 list，受 PostgREST 1000 列上限；
  // 升級路徑＝API 直接回未簽數（count），前端不再撈整週。
  protected loadHero(): void {
    const today = this.today;
    this.service.missing(today, this.campusId).subscribe({
      next: (res) => this.heroMissingToday.set(res.data.length),
      error: () => this.heroMissingToday.set(null),
    });
    this.service.list({ from: weekStart(today), to: today, campusId: this.campusId }).subscribe({
      next: (res) => this.heroUnsignedWeek.set(res.data.filter((entry) => !entry.isSigned).length),
      error: () => this.heroUnsignedWeek.set(null),
    });
  }

  private get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  /**
   * 列表請求走 switchMap：期間、學生、重試連按時，**後發的請求蓋掉先發的**，
   * 慢回來的舊回應不會把新結果覆蓋掉（亂序只會讓畫面停在舊區間，且沒有任何錯誤）。
   */
  private readonly listRequest$ = new Subject<ContactBookQueryParams>();

  constructor() {
    this.listRequest$
      .pipe(
        switchMap((params) =>
          this.service.list(params).pipe(
            map((res) => res.data),
            catchError(() => of(null)),
          ),
        ),
        takeUntilDestroyed(),
      )
      .subscribe((data) => {
        // 舊內容（變淡中）平滑換成新資料；補寫造成的重抓帶 rows，那一則淡入（#1641 5b）
        this.viewTransition(
          () => {
            this.entries.set(data ?? []);
            this.failed.set(data === null);
            this.loading.set(false);
          },
          { rows: this.reloadRows },
        );
        this.reloadRows = false;
      });

    // 頂欄分校（K4，#1314 盤點）：分校定下來（頂欄選的或預設那間）才載，頂欄換了三樣都重載（同成績總覽 #2143）
    this.campusCtx.use();
    inject(ReferenceDataService).loadCampuses();
    toObservable(this.campusCtx.id)
      .pipe(filter(Boolean), takeUntilDestroyed())
      .subscribe(() => {
        this.load();
        this.loadMissing();
        this.loadHero();
      });
  }

  /** `rows`：補寫造成的重抓，新的那一則淡入（換條件不帶） */
  protected load({ rows = false }: { rows?: boolean } = {}): void {
    this.reloadRows = rows;
    this.loading.set(true);
    this.failed.set(false);

    const [from, to] = rangeToStrings(this.dateRange, this.today);

    this.listRequest$.next({
      studentId: this.selectedStudent()?.id,
      from,
      to,
      campusId: this.campusId,
    });
  }

  /** 提醒過的「班:日期」—— 按過就顯示「今天已提醒」（#1100 #27） */
  protected readonly reminded = signal<ReadonlySet<string>>(new Set());
  protected readonly reminding = signal<string | null>(null);

  protected remindKey(classId: string): string {
    return `${classId}:${format(this.missingDate, 'yyyy-MM-dd')}`;
  }

  /** 提醒那天這班實際上課的老師補寫。名單與收件人都由伺服器算，不送前端看到的名字 */
  protected remindTeacher(classId: string): void {
    const key = this.remindKey(classId);
    if (this.reminding() || this.reminded().has(key)) return;
    const date = format(this.missingDate, 'yyyy-MM-dd');
    this.reminding.set(key);
    this.service.remind(classId, date).subscribe({
      next: (res) => {
        this.reminding.set(null);
        this.reminded.update((set) => new Set(set).add(key));
        const [, m, d] = date.split('-').map(Number);
        this.messageService.add(
          res.alreadyReminded
            ? { severity: 'info', summary: '今天已經提醒過了' }
            : {
                severity: 'success',
                summary: `已提醒${res.teacherNames.join('、')}補寫 ${res.missingCount} 則（${m}/${d}）`,
              },
        );
      },
      error: (err) => {
        this.reminding.set(null);
        this.messageService.add({
          severity: 'error',
          summary: err?.error?.error ?? '提醒失敗，請稍後再試',
        });
      },
    });
  }

  /** 缺漏名單自己失敗就好 —— 它掛掉不該讓下面的歷史列表也看不了 */
  protected loadMissing(): void {
    this.missingLoading.set(true);
    this.missingFailed.set(false);

    this.service.missing(format(this.missingDate, 'yyyy-MM-dd'), this.campusId).subscribe({
      next: (res) => {
        this.missing.set(res.data);
        this.missingLoading.set(false);
      },
      error: () => {
        this.missing.set([]);
        this.missingFailed.set(true);
        this.missingLoading.set(false);
      },
    });
  }

  protected onMissingDateChange(value: Date | null): void {
    if (!value) return;
    this.missingDate = value;
    this.loadMissing();
  }

  /** 下拉選到日期就查那天；選「其他日期…」只換成 datepicker，等使用者挑了才查 */
  protected onMissingPick(value: string | null): void {
    if (!value) return;
    this.missingPick.set(value);
    if (value !== OTHER_DAY) this.onMissingDateChange(new Date(`${value}T00:00:00`));
  }

  /** 手機單日 chip 的值（曆日字串） */
  protected missingDay(): string {
    return format(this.missingDate, 'yyyy-MM-dd');
  }

  /** 手機單日 chip 換了一天：查那天，桌機下拉也跟著對到那天（不在清單裡就是「其他日期…」） */
  protected onMissingDay(day: string): void {
    this.missingPick.set(this.missingDayOptions.some((o) => o.value === day) ? day : OTHER_DAY);
    this.onMissingDateChange(new Date(`${day}T00:00:00`));
  }

  protected readonly otherDay = OTHER_DAY;
  protected readonly customPeriod = CUSTOM_PERIOD;
  /** 期間下拉選中值：天數字串，或 `CUSTOM_PERIOD`（此時顯示日期範圍選擇器） */
  protected readonly periodPick = signal<string>(String(DEFAULT_RANGE_DAYS));
  /** 工具列（#3062，共用 app-filter-bar）：期間下拉＋「只看未簽收」開關鈕；搜尋框投影進去 */
  protected readonly filterFields = computed<FilterBarField[]>(() => [
    {
      key: 'period',
      label: '期間',
      options: PERIOD_OPTIONS,
      value: this.periodPick(),
      always: true,
      // 手機條件 chip：不是最近 7 天才黑框
      resetValue: String(DEFAULT_RANGE_DAYS),
    },
    {
      key: 'unsigned',
      label: '簽收',
      kind: 'switch',
      options: [
        { label: '全部', value: false },
        { label: '只看未簽收', value: true },
      ],
      value: this.unsignedOnly(),
      resetValue: false,
    },
  ]);

  /**
   * 從缺漏名單補寫一則。學生與日期都是清單給的 —— 不需要選擇器，
   * 所以這條路徑不違反「管理端不做挑學生開新一則」那個決定。
   */
  protected writeMissing(target: MissingContactBookStudent): void {
    const ref = this.dialogService.open(ContactBookEntryDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        audience: 'admin' as const,
        // **標明對象**（#738）：對話框那句話的預設是中性版，行政版要自己宣告。
        // 只有這裡要標 —— `openEntry` 是用 `{ entry }` 開的，走不到那個分支。
        draft: {
          studentId: target.studentId,
          studentName: target.studentName,
          entryDate: format(this.missingDate, 'yyyy-MM-dd'),
        },
      },
    });

    ref?.onClose.subscribe((created: ContactBookEntry | undefined) => {
      if (!created) return;
      // 寫完就從待辦名單移掉，不重打整份名單
      this.viewTransition(
        () =>
          this.missing.update((list) =>
            list.filter((item) => item.studentId !== created.studentId),
          ),
        { rows: true },
      );
      // 新寫的那則若落在列表的區間內就該出現 —— 這裡重打列表比自己插入可靠
      this.load({ rows: true });
      this.loadHero();
    });
  }

  /**
   * 只展開最新一天。#1705 起同一組一次只開一個（使用者 2026-10-16 指定，`<details name>` 互斥），
   * 所以篩選中也不再全部展開（A6 原本是篩選時全開）。
   */
  protected isDayOpen(index: number): boolean {
    return index === 0;
  }

  protected dayTitle(date: string): string {
    return dayLabel(date, this.today);
  }

  protected editedText(entry: ContactBookEntry): string {
    return editedCellText(entry);
  }

  protected signedText(entry: ContactBookEntry): string {
    return signedCellText(entry);
  }

  /** 選天數就換區間重查；選「自訂區間…」只展開範圍選擇器，等使用者選完才查 */
  protected onPeriodPick(value: string | null): void {
    if (!value) return;
    this.periodPick.set(value);
    if (value === CUSTOM_PERIOD) return;
    this.dateRange = initialRange(this.today, Number(value));
    this.load();
  }

  protected onDateRangeChange(value: Date[] | null): void {
    this.dateRange = value;
    // range 模式在選第一個日期時 end 還是 null —— 那時候查會查成單日，等選完再查
    if (!value || value.length < 2 || !value[1]) return;
    this.load();
  }

  protected onStudentChange(value: Student | string | null): void {
    this.student.set(value);
    // 打字中間是字串，還不是選定的學生
    if (typeof value !== 'string') this.load();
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

  protected onFilterChange({ key, value }: FilterBarChange): void {
    if (key === 'period') this.onPeriodPick(value as string);
    else if (key === 'unsigned') this.toggleUnsignedOnly();
  }

  /** 標題行的期間：「最近 7 天」；自訂區間寫日期「3/1–3/15」 */
  protected periodText(): string {
    const pick = this.periodPick();
    if (pick !== CUSTOM_PERIOD) return PERIOD_OPTIONS.find((o) => o.value === pick)?.label ?? '';
    const [from, to] = this.dateRange ?? [];
    return from && to ? `${format(from, 'M/d')}–${format(to, 'M/d')}` : '自訂區間';
  }

  /** 未簽收是**前端篩**，資料沒變，不必重打 API */
  protected toggleUnsignedOnly(): void {
    this.viewTransition(() => this.unsignedOnly.update((v) => !v), { rows: true });
  }

  protected clearFilters(): void {
    this.unsignedOnly.set(false);
    this.student.set(null);
    this.studentSuggestions.set([]);
    this.periodPick.set(String(DEFAULT_RANGE_DAYS));
    this.dateRange = initialRange(this.today);
    this.load();
  }

  protected openEntry(entry: ContactBookEntry): void {
    const ref = this.dialogService.open(ContactBookEntryDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { entry },
    });

    ref?.onClose.subscribe((updated: ContactBookEntry | undefined) => {
      if (!updated) return;
      // 換掉手上那一筆就好 —— 重打 API 會讓整張表閃一次，而 upsert 回的就是最新的它
      this.entries.update((list) => list.map((item) => (item.id === updated.id ? updated : item)));
    });
  }
}

/** 預設最近 7 天（含今天） */
function initialRange(today: string, days = DEFAULT_RANGE_DAYS): Date[] {
  const { from, to } = dateRangeOf(days, today);
  return [new Date(`${from}T00:00:00`), new Date(`${to}T00:00:00`)];
}

/**
 * 沒選滿區間就退回預設的 7 天 —— 不帶 `from`/`to` 會讓後端全撈歷史，
 * 而這支 API 沒有分頁擋著。
 */
function rangeToStrings(range: Date[] | null, today: string): [string, string] {
  if (!range || range.length < 2 || !range[0] || !range[1]) {
    const fallback = dateRangeOf(DEFAULT_RANGE_DAYS, today);
    return [fallback.from, fallback.to];
  }

  return [format(range[0], 'yyyy-MM-dd'), format(range[1], 'yyyy-MM-dd')];
}
