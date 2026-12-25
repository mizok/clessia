import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { AuthService } from '@core/auth.service';
import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { endOfMonth, format, parseISO, startOfMonth, subDays, subMonths } from 'date-fns';
import { MessageService, type MenuItem } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';

import { Subject, catchError, debounceTime, map, of, skip, switchMap } from 'rxjs';
import { ClassesService, type Class } from '@core/classes.service';
import { BILLING_MODE_LABELS, FeeTemplatesService } from '@core/fee-templates.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { CampusContextService } from '@core/campus-context.service';
import { SystemClockService } from '@core/system-clock.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { ConfirmDialogComponent } from '@shared/components/confirm-dialog/confirm-dialog.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import { CampusScopeNoteComponent } from '@shared/components/campus-scope-note/campus-scope-note.component';
import {
  ENROLLMENT_STATUS_LABELS,
  EnrollmentsService,
  type Enrollment,
  type EnrollmentEventCounts,
  type EnrollmentEventKind,
  type EnrollmentListResponse,
  type EnrollmentStatus,
} from '@core/enrollments.service';
import { RouteObj } from '@core/smart-enums/routes-catalog';
import {
  GRADE_LEVEL_LABELS,
  StudentsService,
  type GradeLevel,
  type Student,
} from '@core/students.service';

import {
  EVENT_LABELS,
  leftNote,
  statusLabel,
  toEnrollmentEvent,
  type EnrollmentEvent,
} from './enrollment-event.util';
import { EnrollmentBillingDialogComponent } from '../courses/class-detail/enrollment-billing-dialog/enrollment-billing-dialog.component';
import { DirectEnrollDialogComponent } from './direct-enroll-dialog.component';
import { StudentAutocompleteComponent } from '@shared/components/student-autocomplete/student-autocomplete.component';
import { LIST_PAGE_SIZE } from '@shared/utils/list-page-size';
import {
  FilterBarComponent,
  filterBarChips,
  type FilterBarChange,
  type FilterBarField,
} from '@shared/components/filter-bar/filter-bar.component';
import { FilterBarChipsComponent } from '@shared/components/filter-bar/filter-bar-chips.component';

const PAGE_SIZE = LIST_PAGE_SIZE;
const MONTHS_BACK = 12;

/** 期間選項的「全部」—— 清空期間就退化成全部在籍的瀏覽 */
const ALL_MONTHS = '';
/** A6 的預設期間：月初那幾天整頁幾乎是空的，「近 30 天」才看得到動靜 */
const LAST_30 = 'last30';

interface EnrollmentRow {
  readonly enrollment: Enrollment;
  readonly event: EnrollmentEvent;
  /** 班名下面那行：「08/03–12/31 · 月繳」。沒有結束日寫「08/03 起」；計費模式沒填就不寫 */
  readonly periodText: string;
  /** 右欄第二行：新報名才有經手人（建立者）——暫停／退班是誰按的只在稽核裡，不編造 */
  readonly handlerText: string;
  /** 狀態欄：到期結束的 active 推導成「已結束」（#1314 EN Hero (c)） */
  readonly statusText: string;
  /** 「退班」pill 下的副行：辦理退班／到期結束；其他事件空字串 */
  readonly eventNote: string;
}

const EVENT_KINDS: readonly EnrollmentEventKind[] = ['joined', 'left', 'paused', 'voided'];

/** A6 日期不補零（9/29，不是 09/29） */
const monthDay = (date: string): string =>
  `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { CampusScopeLineComponent } from '@shared/components/campus-scope-line/campus-scope-line.component';
import { FINISH_TODAY, withdrawChoice, withdrawFailure } from './withdraw-choice.util';
@Component({
  selector: 'app-enrollments',
  imports: [
    CampusScopeLineComponent,
    EmptyStateComponent,
    TextSwapDirective,
    SkeletonComponent,
    CampusScopeNoteComponent,
    StudentAutocompleteComponent,
    PageOpenComponent,
    DatePipe,
    FormsModule,
    RouterLink,
    PopupMenuComponent,
    FilterBarComponent,
    FilterBarChipsComponent,
    DirectEnrollDialogComponent,
  ],
  providers: [DialogService],
  templateUrl: './enrollments.page.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EnrollmentsPage {
  readonly page = input.required<RouteObj>();

  private readonly enrollmentsService = inject(EnrollmentsService);
  /** 報名 API 要 manage_students（#2924 A3）：沒有就不畫「直接報名」 */
  private readonly auth = inject(AuthService);
  protected readonly canEnroll = this.auth.hasPermission('manage_students');
  /** 手機（<640）搜尋那一行的 ⋯（#3157 手機減法：直接報名折）；桌機是工具列那顆，見模板 */
  private readonly directEnroll = viewChild.required(DirectEnrollDialogComponent);
  protected readonly mobilePageMenuItems: MenuItem[] = [
    { label: '直接報名', icon: 'pi pi-plus', command: () => this.directEnroll().open() },
  ];
  /** 分校跟頂欄走（#1138）：頁內分校下拉拿掉 */
  private readonly campusCtx = inject(CampusContextService);
  private readonly router = inject(Router);
  private readonly studentsService = inject(StudentsService);
  private readonly classesService = inject(ClassesService);
  private readonly feeTemplatesService = inject(FeeTemplatesService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly dialogService = inject(DialogService);
  private readonly messageService = inject(MessageService);
  private readonly overlayContainer = inject(OverlayContainerService);

  /**
   * 列尾 ⋯（#1314 EN1，A6 `#evm`）：只是入口 —— 開的是班級詳情頁同一支計費對話框、
   * 同一支 `PATCH /:id/status`，不新增寫入路徑（使用者 11-05 裁定）。
   * 稿的「編輯生效期間與計費模式」只做得到計費（沒有改生效期間的介面），所以文案用班級頁的「計費設定」（R5）。
   */
  private readonly rowMenu = viewChild.required<PopupMenuComponent>('rowMenu');
  private readonly menuRow = signal<Enrollment | null>(null);
  protected readonly rowMenuItems = computed<MenuItem[]>(() => {
    const e = this.menuRow();
    if (!e) return [];
    const toClass: MenuItem = {
      label: '到班級詳情',
      command: () => {
        this.router.navigate(this.classRoute(e));
      },
    };
    // 退班／作廢是終態，API 會擋（TERMINAL_STATE），不給按
    if (['withdrawal', 'void'].includes(e.status)) return [toClass];
    return [
      // 沒有財務管理的看不到（R36，#3373）
      ...(this.auth.hasPermission('manage_finance')
        ? [{ label: '計費設定', command: () => this.openBillingDialog(e) }]
        : []),
      { label: '終止報名', command: () => this.confirmEnd(e) },
      toClass,
    ];
  });

  protected readonly EVENT_LABELS = EVENT_LABELS;
  /** 事件 pill 只用字＋細框，不用底色塊（A6：新報名黑框、退班紅、暫停／作廢灰）。完整 class 字串，Tailwind 才掃得到 */
  protected readonly PILL_CLASS: Record<EnrollmentEvent['kind'], string> = {
    joined: 'text-zinc-900 ring-[1.5px] ring-zinc-900',
    left: 'text-error-700 ring-1 ring-error-200',
    paused: 'text-zinc-600 ring-1 ring-zinc-300',
    voided: 'text-zinc-600 ring-1 ring-zinc-300',
  };
  protected readonly STATUS_LABELS = ENROLLMENT_STATUS_LABELS;
  protected readonly pageSize = PAGE_SIZE;

  protected readonly loading = signal(true);
  protected readonly loadError = signal(false);
  protected readonly enrollments = signal<Enrollment[]>([]);
  protected readonly total = signal(0);
  protected readonly currentPage = signal(1);

  /**
   * 費用方案（#1314 F1b）：只從費用方案頁「N 筆報名在用」帶 `?feeTemplateId=` 進來，頁內沒有它的選單。
   * 帶進來時期間改「全部」—— 「N 筆在用」數的是所有時候的報名，留著「近 30 天」點過來會對不上
   */
  private readonly feeTemplateId = signal<string | null>(
    inject(ActivatedRoute).snapshot.queryParamMap.get('feeTemplateId'),
  );
  private readonly feeTemplateName = signal<string | null>(null);

  protected readonly month = signal(this.feeTemplateId() ? ALL_MONTHS : LAST_30);
  protected readonly status = signal<EnrollmentStatus | null>(null);
  /** 事件篩選（#1507）：期間內發生過這件事的列。跟「狀態」不同 —— 狀態是現在的狀態 */
  protected readonly event = signal<EnrollmentEventKind | null>(null);
  /** 期間內各事件的次數；null ＝載入中或失敗，Hero 不寫數字（#1524：載入中不能說成「沒有」） */
  protected readonly counts = signal<EnrollmentEventCounts | null>(null);
  /**
   * 台北的今天（伺服器時鐘）：事件歸類與「已結束」都比它，跟 API 的 left 截到
   * `getCurrentTaipeiDateString` 同一天。不用 `new Date()` —— 那是裝置時區，也躲過 test:timetravel
   */
  private readonly today = inject(SystemClockService).todayTaipei;
  private readonly listReload$ = new Subject<void>();
  private readonly countsReload$ = new Subject<void>();
  /**
   * 學生篩選：選到一個人＝帶 studentId（#1314 EN3）；打字沒選人＝部分姓名，一次篩出多位
   * （#1100 #30，A6 enrollments「輸入姓名」）。打字等 300ms 才查，免得每個注音都打一次 API
   */
  protected readonly studentValue = signal<Student | string | null>(null);
  protected readonly studentSuggestions = signal<Student[]>([]);
  private readonly studentId = signal<string | null>(null);
  private readonly studentName = signal<string | null>(null);
  private readonly studentName$ = new Subject<string | null>();
  protected readonly classId = signal<string | null>(null);
  protected readonly classOptions = signal<
    { label: string; value: string | null; endDate: string | null }[]
  >([{ label: '全部班級', value: null, endDate: null }]);
  /** 直接報名的開課班（篩選清單去掉「全部班級」） */
  protected readonly enrollClassOptions = computed(() =>
    this.classOptions().flatMap((o) => (o.value ? [{ ...o, value: o.value }] : [])),
  );
  private readonly campusId = this.campusCtx.id;

  /** 月份選項也從台北的今天往回推 —— 裝置日期在跨月那幾小時會差一個月 */
  protected readonly monthOptions = computed(() => [
    { label: '近 30 天', value: LAST_30 },
    ...Array.from({ length: MONTHS_BACK }, (_, i) => {
      const date = subMonths(parseISO(this.today()), i);
      return { label: format(date, 'yyyy 年 M 月'), value: format(date, 'yyyy-MM') };
    }),
    { label: '不限期間', value: ALL_MONTHS },
  ]);

  /**
   * 刻意不放「待繳費」：目前沒有任何流程會產生 pending_payment（invoices 表還不存在），
   * 放一個永遠是空的篩選只會讓人以為系統壞了。M3 做金流時再加。
   */
  protected readonly statusOptions = [
    { label: '全部狀態', value: null as EnrollmentStatus | null },
    ...(['active', 'suspended', 'withdrawal', 'void'] as const).map((value) => ({
      label: ENROLLMENT_STATUS_LABELS[value],
      value: value as EnrollmentStatus | null,
    })),
  ];

  protected readonly eventOptions = [
    { label: '全部事件', value: null as EnrollmentEventKind | null },
    ...EVENT_KINDS.map((value) => ({
      label: EVENT_LABELS[value],
      value: value as EnrollmentEventKind | null,
    })),
  ];

  /**
   * 照 A6：計數跟著所有篩選走，**包括事件** —— 選「退班」時新報名寫 0（計畫席 10-10 裁 (a)）。
   * 後端的計數不收 event（一筆報名可以同時是新報名又是退班，帶進去會變成交集），
   * 所以這裡把沒選到的事件歸零：A6 的列是事件，篩了退班，剩下的就全是退班。
   */
  protected readonly shownCounts = computed<EnrollmentEventCounts | null>(() => {
    const counts = this.counts();
    const event = this.event();
    if (!counts || !event) return counts;
    return { joined: 0, left: 0, paused: 0, voided: 0, [event]: counts[event] };
  });
  protected readonly EVENT_KINDS = EVENT_KINDS;

  /** Hero：「近 30 天新報名 N 筆，退班 M 筆。」；全是 0 寫「…沒有報名進出。」；沒有數字就是頁名 */
  protected readonly heroTitle = computed(() => {
    const counts = this.shownCounts();
    if (!counts) return null;
    const period = this.periodLabel();
    return EVENT_KINDS.every((kind) => counts[kind] === 0)
      ? { empty: `${period}沒有報名進出。` }
      : { joined: `${period}新報名 ${counts.joined} 筆，`, left: `退班 ${counts.left} 筆。` };
  });

  protected readonly rows = computed<EnrollmentRow[]>(() =>
    this.enrollments().map((enrollment) => {
      const event = toEnrollmentEvent(enrollment, this.today(), this.event());
      const span = enrollment.effectiveTo
        ? `${monthDay(enrollment.effectiveFrom)}–${monthDay(enrollment.effectiveTo)}`
        : `${monthDay(enrollment.effectiveFrom)} 起`;
      const mode = enrollment.billingMode ? BILLING_MODE_LABELS[enrollment.billingMode] : null;
      const joined = event.kind === 'joined';
      return {
        enrollment,
        event,
        periodText: mode ? `${span} · ${mode}` : span,
        handlerText: joined && enrollment.createdByName ? enrollment.createdByName : '',
        statusText: statusLabel(enrollment, this.today()),
        eventNote: event.kind === 'left' ? leftNote(enrollment) : '',
      };
    }),
  );

  protected readonly first = computed(() => (this.currentPage() - 1) * PAGE_SIZE);

  /** 分頁交給 app-responsive-table 內建的 paginator —— 表格與它的分頁不該被拆開 */
  protected readonly pagination = computed(() => ({
    first: this.first(),
    rows: PAGE_SIZE,
    totalRecords: this.total(),
  }));
  protected readonly hasPeriod = computed(() => this.month() !== ALL_MONTHS);
  protected readonly totalPages = computed(() => Math.max(1, Math.ceil(this.total() / PAGE_SIZE)));

  /** 工具列的欄位（#3062）：只換殼，值仍是這頁的 signal，改了走原本的 onXxxChange */
  protected readonly filterFields = computed<FilterBarField[]>(() => [
    {
      key: 'month',
      label: '期間',
      options: this.monthOptions(),
      value: this.month(),
      always: true,
      lead: true,
      // 手機 sheet：14 個期間等寬三欄，「近 30 天」「不限期間」放最前兩格（計畫席 12-16）
      sheetGrid: {
        options: [
          ...this.monthOptions().filter((o) => o.value === LAST_30 || o.value === ALL_MONTHS),
          ...this.monthOptions().filter((o) => o.value !== LAST_30 && o.value !== ALL_MONTHS),
        ],
      },
    },
    {
      key: 'class',
      label: '開課班',
      options: this.classOptions(),
      value: this.classId(),
      long: true,
      inline: true,
    },
    // #3108 計畫席 12-18：班級、事件留在灰帶，狀態收進「更多篩選」
    { key: 'event', label: '事件', options: this.eventOptions, value: this.event(), inline: true },
    { key: 'status', label: '狀態', options: this.statusOptions, value: this.status() },
  ]);
  /** 總數行後面的 chip：工具列欄位＋從費用方案頁帶來的 feeTemplateId（網址參數，沒有欄位） */
  protected readonly filterChips = computed(() => {
    const chips = filterBarChips(this.filterFields());
    if (this.feeTemplateId())
      chips.unshift({
        key: 'feeTemplate',
        label: `費用方案：${this.feeTemplateName() ?? '指定費用方案'}`,
      });
    return chips;
  });
  protected readonly hasFilter = computed(
    () =>
      this.studentId() !== null ||
      this.studentName() !== null ||
      this.classId() !== null ||
      this.feeTemplateId() !== null ||
      this.event() !== null ||
      this.status() !== null,
  );
  /** 空狀態與摘要用：「近 30 天」「10 月」「這段期間」 */
  protected readonly periodLabel = computed(() => {
    const month = this.month();
    if (month === LAST_30) return '近 30 天';
    if (month === ALL_MONTHS) return '這段期間';
    return `${Number(month.slice(5))} 月`;
  });

  constructor() {
    this.campusCtx.use();
    // 初次載入在下面；這裡只管之後頂欄換分校
    toObservable(this.campusId)
      .pipe(skip(1), takeUntilDestroyed())
      .subscribe(() => this.resetToFirstPage());

    this.classesService
      .list({ pageSize: 100 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) =>
          this.classOptions.set([
            { label: '全部班級', value: null, endDate: null },
            ...res.data.map((c: Class) => ({
              label: c.name,
              value: c.id as string | null,
              endDate: c.endDate ?? null,
            })),
          ]),
        // 班級清單掛了只是少一個篩選，不擋整頁
        error: () => undefined,
      });

    const feeTemplateId = this.feeTemplateId();
    if (feeTemplateId) {
      this.feeTemplatesService
        .list()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (res) =>
            this.feeTemplateName.set(res.data.find((t) => t.id === feeTemplateId)?.name ?? null),
          // 名稱查不到只是摘要寫「指定費用方案」，篩選照常
          error: () => undefined,
        });
    }

    this.studentName$.pipe(debounceTime(300), takeUntilDestroyed()).subscribe((name) => {
      if (name === this.studentName()) return;
      this.studentName.set(name);
      this.resetToFirstPage();
    });

    // 兩條都用 switchMap 收斂成最後一次的條件 —— 換得快時，先發的慢回應不能蓋掉後發的
    this.listReload$
      .pipe(
        switchMap(() =>
          this.enrollmentsService.list(this.listParams()).pipe(
            map((res): EnrollmentListResponse | null => res),
            catchError(() => of(null)),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        this.enrollments.set(res?.data ?? []);
        this.total.set(res?.meta.total ?? 0);
        this.loadError.set(res === null);
        this.loading.set(false);
      });
    this.countsReload$
      .pipe(
        switchMap(() =>
          this.enrollmentsService.getEventCounts(this.filterParams()).pipe(
            map((res): EnrollmentEventCounts | null => res.data),
            // 計數掛了 Hero 退回頁名、摘要不寫事件數，列表照常
            catchError(() => of(null)),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((counts) => this.counts.set(counts));

    this.resetToFirstPage();
  }

  protected onEventChange(value: EnrollmentEventKind | null): void {
    this.event.set(value);
    this.resetToFirstPage();
  }

  protected onMonthChange(value: string): void {
    this.month.set(value);
    this.resetToFirstPage();
  }

  protected onStatusChange(value: EnrollmentStatus | null): void {
    this.status.set(value);
    this.resetToFirstPage();
  }

  protected onStudentQuery(query: string): void {
    this.studentsService
      .list({ search: query, pageSize: 10 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.studentSuggestions.set(res.data),
        error: () => this.studentSuggestions.set([]),
      });
  }

  /** 選到人（物件）帶 studentId；打字中（字串）用部分姓名篩；清空就不篩 */
  protected onStudentChange(value: Student | string | null): void {
    this.studentValue.set(value);
    if (value !== null && typeof value === 'object') {
      // 選到人就不再用打到一半的字篩（等一下到的那次 debounce 會被 `=== studentName()` 擋掉）
      this.studentName.set(null);
      this.studentName$.next(null);
      if (value.id === this.studentId()) return;
      this.studentId.set(value.id);
      this.resetToFirstPage();
      return;
    }
    this.studentName$.next(value?.trim() || null);
    if (this.studentId() === null) return;
    this.studentId.set(null);
    this.resetToFirstPage();
  }

  protected onClassChange(value: string | null): void {
    this.classId.set(value);
    this.resetToFirstPage();
  }

  protected onFilterChange({ key, value }: FilterBarChange): void {
    if (key === 'month') this.onMonthChange(value as string);
    else if (key === 'class') this.onClassChange(value as string | null);
    else if (key === 'event') this.onEventChange(value as EnrollmentEventKind | null);
    else if (key === 'status') this.onStatusChange(value as EnrollmentStatus | null);
  }

  protected onChipRemoved(key: string): void {
    if (key !== 'feeTemplate') return this.onFilterChange({ key, value: null });
    this.clearFeeTemplate();
    this.resetToFirstPage();
  }

  private clearFeeTemplate(): void {
    if (!this.feeTemplateId()) return;
    this.feeTemplateId.set(null);
    // 網址上的也拿掉，重新整理才不會又篩回去
    this.router.navigate([], { queryParams: { feeTemplateId: null }, replaceUrl: true });
  }

  protected clearFilters(): void {
    this.studentValue.set(null);
    this.studentId.set(null);
    this.studentName.set(null);
    this.studentName$.next(null);
    this.classId.set(null);
    this.clearFeeTemplate();
    this.event.set(null);
    this.status.set(null);
    this.resetToFirstPage();
  }

  /** 換頁不重查計數 —— 計數跟分頁無關 */
  protected onPageChange(page: number): void {
    this.currentPage.set(page);
    this.loadList();
  }

  /** 換篩選條件後停在第 3 頁沒有意義 —— 結果集已經不同了 */
  private resetToFirstPage(): void {
    this.currentPage.set(1);
    this.loadList();
    this.counts.set(null);
    this.countsReload$.next();
  }

  // J1/J2 沒轉成國一/國二——全站其他頁面都用中文年級（Tester #29）
  protected getGradeLabel(grade: string): string {
    return GRADE_LEVEL_LABELS[grade as GradeLevel] ?? grade;
  }

  /** 狀態變更的唯一入口是班級詳情頁，這裡只負責把人送過去 */
  protected studentRoute(id: string): string {
    return RoutesCatalog.ADMIN_STUDENT_DETAIL.absolutePath.replace(':id', id);
  }

  protected classRoute(e: Enrollment): string[] {
    return ['/admin/courses', e.courseId, 'classes', e.classId];
  }

  protected openClass(row: EnrollmentRow): void {
    this.router.navigate(this.classRoute(row.enrollment));
  }

  /** 直接報名成功：回第一頁（新的一列在最上面，排序是 updatedAt） */
  protected onDirectEnrolled(created: Enrollment | null): void {
    if (created) this.resetToFirstPage();
  }

  protected openRowMenu(event: MouseEvent, e: Enrollment): void {
    event.stopPropagation(); // 整列會點進班級
    this.menuRow.set(e);
    this.rowMenu().toggle(event);
  }

  private openBillingDialog(enrollment: Enrollment): void {
    this.dialogService
      .open(EnrollmentBillingDialogComponent, {
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: this.overlayContainer.getContainer() || 'body',
        data: { enrollment },
      })
      ?.onClose.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((saved?: Enrollment) => {
        if (saved) this.loadList();
      });
  }

  /** 同班級頁的「退班」：要填原因；今天還有沒開始的課就多問一題，生效日由 API 算（#3277） */
  private confirmEnd(enrollment: Enrollment): void {
    this.enrollmentsService
      .withdrawalToday(enrollment.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => this.openEnd(enrollment, data.upcoming),
        error: () =>
          this.messageService.add({
            severity: 'error',
            summary: '沒有讀到今天的課',
            detail: '可能是連線問題，請再按一次終止報名',
          }),
      });
  }

  private openEnd(enrollment: Enrollment, upcoming: readonly string[]): void {
    this.dialogService
      .open(ConfirmDialogComponent, {
        header: '終止報名',
        width: 'var(--dlg-w-md)',
        showHeader: false,
        modal: true,
        appendTo: this.overlayContainer.getContainer() || 'body',
        data: {
          message: `${enrollment.studentName} · ${enrollment.className} · 終止後狀態變成「退班」`,
          acceptLabel: '終止報名',
          rejectLabel: '取消',
          acceptSeverity: 'danger',
          requireNotes: true,
          notesPlaceholder: '例如：搬家、時間衝突',
          choice: withdrawChoice(upcoming),
        },
      })
      ?.onClose.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((result?: { notes?: string; choice?: string } | boolean) => {
        if (!result) return;
        const { notes, choice } = typeof result === 'object' ? result : {};
        this.enrollmentsService
          .updateStatus(enrollment.id, 'withdrawal', notes, choice === FINISH_TODAY)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.messageService.add({
                severity: 'success',
                summary: '已終止報名',
                detail: `已終止 ${enrollment.studentName} 在 ${enrollment.className} 的報名`,
              });
              this.resetToFirstPage();
            },
            error: (err: unknown) =>
              this.messageService.add({
                severity: 'error',
                summary: '終止失敗',
                detail: withdrawFailure(err),
              }),
          });
      });
  }

  private loadList(): void {
    this.loading.set(true);
    this.loadError.set(false);
    this.listReload$.next();
  }

  /** 列表與計數共用的篩選；事件只給列表（計數的事件歸零在 shownCounts） */
  private filterParams() {
    return {
      ...this.periodParams(),
      status: this.status() ?? undefined,
      studentId: this.studentId() ?? undefined,
      studentName: this.studentName() ?? undefined,
      classId: this.classId() ?? undefined,
      feeTemplateId: this.feeTemplateId() ?? undefined,
      campusId: this.campusId() ?? undefined,
    };
  }

  private listParams() {
    return {
      ...this.filterParams(),
      event: this.event() ?? undefined,
      // 新報名的 updatedAt 是建立時間、退班的是退班時間 —— 兩種列的最後異動剛好等於事件日
      sort: 'updatedAt' as const,
      page: this.currentPage(),
      pageSize: PAGE_SIZE,
    };
  }

  private periodParams(): { from?: string; to?: string } {
    if (!this.hasPeriod()) return {};

    if (this.month() === LAST_30) {
      // 台北的今天往前 29 天：只做日曆加減，parseISO 取當地午夜不會跨日
      const today = this.today();
      return { from: format(subDays(parseISO(today), 29), 'yyyy-MM-dd'), to: today };
    }

    const [year, month] = this.month().split('-').map(Number);
    const base = new Date(year, month - 1, 1);

    return {
      from: format(startOfMonth(base), 'yyyy-MM-dd'),
      to: format(endOfMonth(base), 'yyyy-MM-dd'),
    };
  }
}
