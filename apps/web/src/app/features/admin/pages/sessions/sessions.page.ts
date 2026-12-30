import { AuthService } from '@core/auth.service';
import {
  AUDIT_LOG_PERMISSION,
  AuditLogButtonComponent,
} from '@shared/components/audit-log-button/audit-log-button.component';
import {
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  ChangeDetectionStrategy,
} from '@angular/core';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { DatePipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import {
  addDays,
  endOfMonth,
  format,
  isSameDay,
  isSameWeek,
  isValid,
  parseISO,
  startOfDay,
  startOfMonth,
  startOfWeek,
} from 'date-fns';
import type { Subscription } from 'rxjs';
import { FormsModule } from '@angular/forms';
import type { MenuItem } from 'primeng/api';
import { DatePickerModule } from 'primeng/datepicker';
import { PopoverModule } from 'primeng/popover';
import { DialogService } from 'primeng/dynamicdialog';

import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';
import type { Session, SessionQueryParams } from '@core/sessions.service';
import { CampusScopeNoteComponent } from '@shared/components/campus-scope-note/campus-scope-note.component';
import { LiveRefreshButtonComponent } from '@shared/components/live-refresh-button/live-refresh-button.component';
import { LiveRefreshControlsComponent } from '@shared/components/live-refresh-controls/live-refresh-controls.component';
import { PullToRefreshDirective } from '@shared/directives/pull-to-refresh.directive';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import { SelectedIndicatorDirective } from '@shared/directives/selected-indicator.directive';
import {
  StepMotionDirective,
  stepMotion,
  type StepDir,
  type StepMotion,
} from '@shared/directives/step-motion.directive';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';

import {
  parseAttendanceQueryParams,
  parseClassQueryParams,
  parseFocusQueryParams,
} from './sessions.util';
import { SessionFiltersComponent } from './components/session-filters/session-filters.component';
import { SessionBatchComponent } from './components/session-batch/session-batch.component';
import { ScheduleBatchSheetComponent } from './components/schedule-batch-sheet/schedule-batch-sheet.component';
import { ScheduleGanttComponent } from './components/schedule-gantt/schedule-gantt.component';
import { ScheduleListComponent } from './components/schedule-list/schedule-list.component';
import {
  ScheduleChangesTickerComponent,
  type TickerSessionPick,
} from './components/schedule-changes-ticker/schedule-changes-ticker.component';
import { ScheduleChangesDrawerComponent } from './components/schedule-changes-drawer/schedule-changes-drawer.component';
import { groupByDate, groupByStart, layoutDay } from './schedule-day.util';
import { FETCH_LIMIT, ScheduleBoard, WIDE_QUERY, type ScheduleLoadPlan } from './schedule-board';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { CampusScopeLineComponent } from '@shared/components/campus-scope-line/campus-scope-line.component';

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

/** 跑馬燈點單堂後那一堂的標示時間；要跟 styles.css 的 `session-flash` 動畫長度一致 */
const SESSION_FLASH_MS = 1600;
/** 換週／換日超過這麼久沒回來才出骨架；快的一拍換（render-once） */
const SLOW_SWITCH_MS = 300;

const iso = (d: Date) => format(d, 'yyyy-MM-dd');

/**
 * 課表（單日）。12-05 擁有者：「日／週」切換拿掉，週總覽獨立成頁（`SessionsWeekPage`，桌機工具列「週總覽」鈕）；
 * 別頁帶範圍條件進來時切「篩選結果」。篩選、取數、批次、⋯ 與週總覽共用 `ScheduleBoard`。
 */
@Component({
  selector: 'app-sessions',
  standalone: true,
  imports: [
    CampusScopeLineComponent,
    EmptyStateComponent,
    AuditLogButtonComponent,
    LiveRefreshButtonComponent,
    LiveRefreshControlsComponent,
    PullToRefreshDirective,
    SkeletonComponent,
    StepMotionDirective,
    SelectedIndicatorDirective,
    CampusScopeNoteComponent,
    PopupMenuComponent,
    DatePipe,
    DatePickerModule,
    FormsModule,
    PopoverModule,
    RouterLink,
    SessionBatchComponent,
    ScheduleGanttComponent,
    ScheduleListComponent,
    ScheduleBatchSheetComponent,
    ScheduleChangesDrawerComponent,
    ScheduleChangesTickerComponent,
    SessionFiltersComponent,
    LoadFailedComponent,
    PageOpenComponent,
  ],
  providers: [DialogService],
  templateUrl: './sessions.page.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionsPage extends ScheduleBoard implements OnInit {
  /** 沒權限看的人，工具列與 ⋯ 都不放操作紀錄（#3394） */
  private readonly canViewAuditLog = inject(AuthService).hasPermission(AUDIT_LOG_PERMISSION);
  readonly page = input.required<RouteObj>();

  /** 課表工具列（A6 `#sx`）：點一天之後捲到這裡 */
  private readonly toolbarRef = viewChild<ElementRef<HTMLElement>>('toolbar');

  // ── List date range ────────────────────────────────────────────────────
  protected readonly listDateRange = signal<Date[]>([
    startOfMonth(this.taipeiNow()),
    endOfMonth(this.taipeiNow()),
  ]);
  protected readonly listDateRangeModified = signal(false);

  // ── 課表（#1174 G1）：單日甘特；別頁帶範圍條件進來時切「篩選結果」 ──────────
  /** `day`＝一天的甘特（手機是依開始時間分組的清單）；`results`＝範圍條件的篩選結果（依日期分章） */
  protected readonly mode = signal<'day' | 'results'>('day');
  /** 內容用的那天：跟 `sessions` 同一刻換（資料回來才動），標題、週列都吃它 */
  protected readonly day = signal<Date>(startOfDay(this.taipeiNow()));
  /** 使用者點下的目標那天：只給日期條高亮與 ‹ › 的下一步用，請求回來才併進 `day`（切日只重畫一次） */
  protected readonly pendingDay = signal<Date>(this.day());
  protected readonly isToday = computed(() => isSameDay(this.day(), this.now()));
  protected readonly dayName = computed(() =>
    this.isToday() ? '今天' : `週${WEEKDAY[this.day().getDay()]} ${format(this.day(), 'M/d')}`,
  );
  protected readonly layout = computed(() => layoutDay(this.displayedSessions()));
  protected readonly clashIds = computed(() => this.layout()?.clashIds ?? new Set<string>());
  protected readonly dayGroups = computed(() => groupByStart(this.displayedSessions()));
  protected readonly resultChapters = computed(() => groupByDate(this.displayedSessions()));
  /** 一次最多拿幾堂（甘特與篩選結果都不分頁） */
  protected readonly FETCH_LIMIT = FETCH_LIMIT;
  /** 篩選結果只看一天（起訖同一天，或只選了起日） */
  protected readonly singleDay = computed(() => {
    const [from, to] = this.listDateRange();
    return !!from && (!to || isSameDay(from, to));
  });
  /** 篩選結果的日期：`10/1–10/31`，一天寫 `10/1（四）`；標題與工具列日期鈕共用 */
  protected readonly rangeLabel = computed(() => {
    const [from, to] = this.listDateRange();
    if (!from) return '';
    if (this.singleDay()) return `${format(from, 'M/d')}（${WEEKDAY[from.getDay()]}）`;
    return `${format(from, 'M/d')}–${format(to!, 'M/d')}`;
  });

  /** 色面標題的兩行（A6：「…堂課，」換行「…堂有異動。」）；篩選結果只有日期條件時，日期一行、堂數一行 */
  protected readonly headlineLines = computed<[string, string | null]>(() => {
    const h = this.headline();
    if (this.mode() === 'results') {
      const range = this.rangeLabel();
      return range && h.startsWith(range) ? [range, h.slice(range.length).trim()] : [h, null];
    }
    const i = h.indexOf('，');
    return i < 0 ? [h, null] : [h.slice(0, i + 1), h.slice(i + 1)];
  });

  protected readonly headline = computed(() => {
    if (this.mode() === 'results') {
      // #3598：只有日期條件才寫日期；還有別的條件寫日期會被讀成「那天只有這幾堂」
      const n = `${this.displayedTotal()} 堂課。`;
      const picked =
        this.selectedCourseIds().length +
          this.selectedTeacherIds().length +
          this.selectedClassIds().length +
          this.selectedStudentIds().length >
        0;
      // 儀表板未點名帶來的條件不算進「篩選 · N」，標題要說
      if (this.attendanceTakenFilter() === false)
        return `${picked ? '符合篩選、' : ''}還沒點名的 ${n}`;
      const range = this.rangeLabel();
      return this.hasActiveFilters() || !range ? `符合篩選的 ${n}` : `${range} ${n}`;
    }
    const all = this.displayedSessions();
    if (all.length === 0) return `${this.dayName()}沒有排課。`;
    const live = all.filter((s) => s.status !== 'cancelled').length;
    if (live === 0) return `${this.dayName()} ${all.length} 堂全部停課。`;
    const clash = this.clashIds();
    const changed = all.filter(
      (s) => s.status === 'cancelled' || s.hasChanges || clash.has(s.id),
    ).length;
    return `${this.dayName()} ${live} 堂課，${changed ? `${changed} 堂有異動。` : '沒有異動。'}`;
  });

  // ── Computed ───────────────────────────────────────────────────────────
  protected readonly availableCourses = computed(() => {
    const campusIds = this.selectedCampusIds();
    if (campusIds.length === 0) return this.courses();
    return this.courses().filter((c) => campusIds.includes(c.campusId));
  });

  protected readonly availableTeachers = computed(() => {
    const campusIds = this.selectedCampusIds();
    if (campusIds.length === 0) return this.activeTeachers();

    let filtered = this.activeTeachers().filter((t) =>
      t.campusIds.some((cid) => campusIds.includes(cid)),
    );

    const courseIds = this.selectedCourseIds();
    if (courseIds.length > 0) {
      const selectedCourses = this.courses().filter((c) => courseIds.includes(c.id));
      const subjectIds = new Set(selectedCourses.map((c) => c.subjectId));
      filtered = filtered.filter((t) => t.subjectIds.some((sid) => subjectIds.has(sid)));
    }
    return filtered;
  });

  protected readonly availableClasses = computed(() => {
    const courseIds = this.selectedCourseIds();
    const campusIds = this.selectedCampusIds();
    if (courseIds.length === 0) return [];
    return this.classes().filter(
      (c) =>
        courseIds.includes(c.courseId) &&
        (campusIds.length === 0 || campusIds.includes(c.campusId)),
    );
  });

  // ── 「⋯」選單（工具列放日期條、篩選、批次處理；其餘動作收在這） ─────────────
  /**
   * 待辦（#2621 C-05）：原本只在「⋯」裡、外面一顆沒字的黑底數字。拿出來放在課表上方，帶字、0 不畫
   */
  protected readonly todoLinks = computed(() => {
    const scope = this.selectedCampusName() ? '此分校' : '';
    // fold：手機折進 ⋯（#3154 盤點表：排課是桌機的事）
    const links: { label: string; testid: string; run: () => void; fold?: boolean }[] = [];
    if (this.todayPendingAttendanceCount() > 0) {
      links.push({
        label: `${scope}今日未點名 ${this.todayPendingAttendanceCount()} 堂`,
        testid: 'todo-untaken',
        run: () => this.onFilterPendingAttendance(),
      });
    }
    if (this.monthUnassignedCount() > 0) {
      links.push({
        label: `${scope}本月未指派 ${this.monthUnassignedCount()} 堂`,
        testid: 'todo-unassigned',
        run: () => this.onFilterUnassigned(),
        fold: true,
      });
    }
    return links;
  });
  protected readonly todoLinksAllFolded = computed(() => this.todoLinks().every((l) => l.fold));
  protected readonly moreMenuItems = computed<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    // 手機工具列折進來的（#3154 盤點表）：桌機各有自己的鈕／連結，所以只在手機出現
    for (const link of this.todoLinks().filter((l) => l.fold)) {
      items.push({ label: link.label, styleClass: 'wide:hidden', command: link.run });
    }
    items.push({
      label: this.picking() ? `已勾 ${this.selectedIds().size} 堂` : '批次處理',
      icon: 'pi pi-check-square',
      styleClass: 'wide:hidden',
      command: () => this.startBatch(),
    });
    // 12-04：篩選只留工具列「篩選」一個入口；批次在工具列「批次處理」。
    // 手機工具列放不下操作紀錄（12-04 Q2），收在這裡；桌機工具列上有自己那顆
    if (this.canViewAuditLog) {
      items.push({
        label: '操作紀錄',
        icon: 'pi pi-clock',
        styleClass: 'wide:hidden',
        command: () => this.openOperationsLog(),
      });
    }
    // #2651：「全部異動」只留異動條右邊那個入口（同一個抽屜，兩個入口兩種名字）
    if (this.mode() !== 'results' && !this.hiddenCancelledCount() && this.showsCancelled()) {
      items.push({
        label: '隱藏停課',
        icon: 'pi pi-eye-slash',
        command: () => this.hideCancelled(),
      });
    }
    return items;
  });

  /**
   * 跑馬燈點單堂：切到那天 → 等課表載完 → 捲到那一塊並標出來（不開選單，擁有者 12-05：多餘又擾民）。
   * 等的是 `loading()` 變 false（下面那支 effect），不是猜時間；同一天已載好時 effect 直接成立。
   */
  protected readonly pendingMenuSession = signal<string | null>(null);

  protected onTickerSession(pick: TickerSessionPick): void {
    this.pendingMenuSession.set(pick.sessionId);
    this.setDay(parseISO(pick.date));
  }

  private openPendingMenuSession(): void {
    effect(() => {
      const id = this.pendingMenuSession();
      // 初次載入前 loading 也是 false：不等 loadedOnce 會在課表還沒來時就把待開的那堂吃掉
      if (!id || this.loading() || !this.loadedOnce()) return;
      untracked(() => {
        this.pendingMenuSession.set(null);
        afterNextRender(
          () => {
            const el = (this.host.nativeElement as HTMLElement).querySelector<HTMLElement>(
              `[data-session-menu="${id}"]`,
            );
            // 在目前的篩選下看不到那一堂：不假裝成功，而且要說出來（#1314 S3）——
            // 只切了天、什麼都沒開，使用者會以為點了沒反應
            if (!el) {
              this.messageService.add({
                severity: 'info',
                summary: '這一堂在課表上看不到',
                detail:
                  this.activeFilterCount() > 0
                    ? '被目前的篩選擋住了，清除篩選就看得到。'
                    : '它可能已經被刪除或改到別天。',
              });
              return;
            }
            const card = el.closest<HTMLElement>('[data-session-card]') ?? el;
            card.scrollIntoView({ block: 'center', inline: 'center' });
            card.classList.add('session-flash');
            setTimeout(() => card.classList.remove('session-flash'), SESSION_FLASH_MS);
          },
          { injector: this.injector },
        );
      });
    });
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────
  constructor() {
    super();
    const mq = globalThis.matchMedia?.(WIDE_QUERY);
    if (mq) {
      const onChange = () => this.isWide.set(mq.matches);
      mq.addEventListener('change', onChange);
      inject(DestroyRef).onDestroy(() => mq.removeEventListener('change', onChange));
    }
    this.openPendingMenuSession();
  }

  override ngOnInit(): void {
    this.applyIncomingAttendanceFilter();
    this.applyIncomingDay();
    this.applyIncomingFocus();
    super.ngOnInit();
  }

  // ── List actions ───────────────────────────────────────────────────────
  protected onSelectedIdsChange(ids: string[]): void {
    this.selectedIds.set(new Set(ids));
  }

  /** 篩選結果模式才把它的日期區間帶進篩選對話框；單日不帶（12-05） */
  protected override filterDateRange(): { from: string | null; to: string | null } {
    if (this.mode() !== 'results') return { from: null, to: null };
    const [from, to] = this.listDateRange();
    return { from: from ? iso(from) : null, to: to ? iso(to) : from ? iso(from) : null };
  }

  /** 篩選選了日期區間＝看篩選結果（跨日清單）；清掉＝回單日 */
  protected applyFilterDateRange(from: string | null, to: string | null): void {
    if (from) {
      this.mode.set('results');
      this.listDateRange.set([parseISO(from), parseISO(to ?? from)]);
      this.listDateRangeModified.set(true);
    } else if (this.mode() === 'results') {
      this.mode.set('day');
    }
  }

  /** 加開補課之後切到補課那天看它；本來就在那天的話 setDay 不重讀，要自己讀 */
  protected showDay(target: Date): void {
    if (this.mode() === 'day' && isSameDay(target, this.day())) this.loadSessions();
    else this.setDay(target);
  }

  // ── Filters ────────────────────────────────────────────────────────────
  protected onCourseIdsChange(ids: string[]): void {
    this.selectedCourseIds.set(ids);
    this.selectedTeacherIds.set([]);
    this.selectedClassIds.set([]);
    this.loadSessions();
  }

  protected onTeacherIdsChange(ids: string[]): void {
    this.selectedTeacherIds.set(ids);
    this.loadSessions();
  }

  protected onClassChange(classIds: string[]): void {
    this.selectedClassIds.set(classIds);
    this.loadSessions();
  }

  protected onListDateRangeChange(range: Date[]): void {
    this.listDateRange.set(range);
    this.listDateRangeModified.set(true);
    if (range.length >= 1 && range[0]) {
      this.loadSessions();
    }
  }

  protected onStatusesChange(statuses: string[] | null): void {
    this.selectedStatuses.set(statuses ?? []);
    this.loadSessions();
  }

  protected onFilterUnassigned(): void {
    this.mode.set('results');
    this.clearSelection();
    const now = this.taipeiNow();
    this.listDateRange.set([startOfMonth(now), endOfMonth(now)]);
    this.listDateRangeModified.set(false);
    this.selectedCourseIds.set([]);
    this.selectedClassIds.set([]);
    this.selectedStudentIds.set([]);
    this.selectedStatuses.set(['scheduled']);
    this.selectedTeacherIds.set(['__unassigned__']);
    this.attendanceTakenFilter.set(undefined);
    this.endedOnlyFilter.set(false);
    this.loadSessions();
  }

  protected onFilterPendingAttendance(): void {
    this.mode.set('results');
    this.clearSelection();
    const today = this.taipeiNow();
    this.listDateRange.set([today, today]);
    this.listDateRangeModified.set(true);
    this.selectedCourseIds.set([]);
    this.selectedClassIds.set([]);
    this.selectedStudentIds.set([]);
    this.selectedTeacherIds.set([]);
    this.selectedStatuses.set(['scheduled', 'completed']);
    // 現在真的篩得到了（#363）——badge 數字跟這裡套用的篩選同一個條件：
    // 沒點名而且已經上完（R5-3，跟儀表板未點名卡 #2736 同一支判準）
    this.attendanceTakenFilter.set(false);
    this.endedOnlyFilter.set(true);
    this.loadSessions();
  }

  /**
   * 從別頁連過來時套用的範圍條件（見 `sessions.util.ts`）。開課班的整期、儀表板未點名卡、
   * 週總覽篩選選了日期區間（只有 `dateFrom`／`dateTo`）都是「篩選結果」模式。
   * 一般從選單點進這頁不會帶這些 query params，維持原本的預設篩選。
   */
  private applyIncomingAttendanceFilter(): void {
    const params = this.route.snapshot.queryParams;
    const fromClass = parseClassQueryParams(params);
    if (fromClass) {
      // 開課班的「看這班的課／看未指派的課」（courses.page）：整期範圍、指定班級
      this.mode.set('results');
      this.listDateRange.set([fromClass.from, fromClass.to].filter((d): d is Date => d !== null));
      this.selectedClassIds.set([fromClass.classId]);
      if (fromClass.courseId) this.selectedCourseIds.set([fromClass.courseId]);
      if (fromClass.unassigned) this.selectedTeacherIds.set(['__unassigned__']);
      return;
    }
    const incoming = parseAttendanceQueryParams(params);
    if (!incoming) {
      // 週總覽的篩選選了日期區間：只有範圍，其餘篩選由 `ScheduleBoard` 從網址讀
      const from = params['dateFrom'] ? parseISO(params['dateFrom']) : null;
      if (from && isValid(from)) {
        const to = params['dateTo'] ? parseISO(params['dateTo']) : from;
        this.mode.set('results');
        this.listDateRange.set([from, isValid(to) ? to : from]);
        this.listDateRangeModified.set(true);
      }
      return;
    }

    this.mode.set('results');
    this.listDateRange.set([incoming.dateFrom, incoming.dateTo]);
    this.listDateRangeModified.set(true);
    this.attendanceTakenFilter.set(incoming.attendanceTaken);
    this.endedOnlyFilter.set(incoming.endedOnly);
    // 來源頁明著指定了課堂狀態就照它的，沒帶才留著本頁的 `DEFAULT_STATUSES`（#456）——
    // 兩份剛好相等的預設值會靜靜分歧，而「卡片 15、點進去 12」兩個數字都看起來合理
    if (incoming.statuses) this.selectedStatuses.set([...incoming.statuses]);
  }

  /** 週總覽「看這天 →」：`?day=YYYY-MM-DD` 切到那天（結果模式時不處理） */
  private applyIncomingDay(): void {
    const raw = this.route.snapshot.queryParams['day'];
    const date = typeof raw === 'string' ? parseISO(raw) : null;
    if (!date || !isValid(date) || this.mode() !== 'day') return;
    this.day.set(startOfDay(date));
    this.pendingDay.set(this.day());
  }

  /** 異動頁「看這堂」、週總覽跑馬燈：切到那天，載完後標出那一堂。結果模式時不處理 */
  private applyIncomingFocus(): void {
    const focus = parseFocusQueryParams(this.route.snapshot.queryParams);
    if (!focus || this.mode() !== 'day') return;
    this.day.set(startOfDay(focus.date));
    this.pendingDay.set(this.day());
    this.pendingMenuSession.set(focus.sessionId);
  }

  // ── 課表：換天、換週、回到課表 ─────────────────────────────────────────────
  /** 跟著 `pendingDay` 走：換週時日期條的數字立刻換，不等資料（12-06 擁有者） */
  /**
   * 日期條與選中底線畫的那天（#2925）。同一週切日：點了立刻跟（`pendingDay`）；
   * **跨週要等資料**：快的時候日期格、小字、標題、內容同一拍換（render-once），
   * 超過 `SLOW_SWITCH_MS` 還沒回來才先換成新週（小字空、出骨架）。
   */
  private readonly shownDay = computed(() => {
    const pending = this.pendingDay();
    const day = this.day();
    return this.slowSwitch() || isSameWeek(pending, day, { weekStartsOn: 1 }) ? pending : day;
  });

  protected readonly weekDays = computed(() => {
    const monday = startOfWeek(this.shownDay(), { weekStartsOn: 1 });
    return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  });

  /** 週列的格子：永遠七格（12-05 擁有者） */
  protected readonly stripDays = this.weekDays;

  /** 「週總覽」鈕（桌機）：日期條這一週，帶著篩選 */
  protected readonly weekPagePath = RoutesCatalog.ADMIN_SESSIONS_WEEK.absolutePath;
  protected readonly weekPageQuery = computed(() => ({
    ...this.filterQuery(),
    from: iso(this.weekDays()[0]),
  }));

  /**
   * 手機週列的日期字（#1620）：每格只剩約 38px，「10/12」會跟隔壁黏在一起（#1441 同一個坑）。
   * 照月曆慣例只在 1 號寫「月/日」，其餘寫日（28 29 30 10/1 2 3）；這週沒有 1 號才由第一格寫月/日
   * （10/12 13 14…）。跨月那週第一格不再寫月/日（#2735）：「11/30」「12/1」兩格相鄰，字放大時正是撐破週條的那兩格。
   * 桌機照舊每格月/日。
   */
  protected stripDateShort(d: Date, days: readonly Date[]): string {
    const writeMonth =
      d.getDate() === 1 || (isSameDay(d, days[0]) && !days.some((day) => day.getDate() === 1));
    return writeMonth ? format(d, 'M/d') : String(d.getDate());
  }

  /** 日期條點某天（篩選結果模式時也回到單日） */
  protected setDay(d: Date): void {
    if (Date.now() - this.swipedAt < 300) return; // 滑完放手那一下的 click 不算點日期
    if (this.mode() === 'day' && isSameDay(d, this.pendingDay())) return;
    // 從篩選結果切回單日是模式切換，不給方向
    const isStep = this.mode() === 'day';
    this.mode.set('day');
    this.moveTo(d, isStep);
    // A6 schedule.js:867：換了一天就捲到工具列（頂欄不在捲動區裡，不用扣它的高度）
    this.toolbarRef()?.nativeElement.scrollIntoView?.({ block: 'start' });
  }

  /**
   * 週列橫向滑動換週（12-05 擁有者：太太第一次用想滑日期條；‹ › 同樣換週，留給不會滑的人；點格子才是選那天）。
   * 往左滑＝下一週、往右滑＝上一週，落在那週週一（shiftWeek，帶方向淡入）。只吃手指／觸控筆，滑鼠不掛。
   * 閾值 40px，垂直位移較大就當捲動不吃；日期條跟手指位移，放手回彈；減少動態時不跟手。
   */
  protected readonly swipeDx = signal(0);

  /** 桌機版面（`wide` ≥ 861px）：手機日期條才有小字。沒有 matchMedia 的環境（測試）當桌機 */
  protected readonly isWide = signal(globalThis.matchMedia?.(WIDE_QUERY).matches ?? true);

  /** 日期條每格的小字（手機）：幾堂、停課數或沒排老師；沒課寫「—」。資料是另外查的整週，不吃目前這天 */
  private readonly stripSessions = signal<readonly Session[]>([]);
  /** 小字請求還在路上（換週失敗時要作廢它） */
  private readonly stripLoading = signal(false);
  /**
   * `stripSessions` 是哪一週（週一 yyyy-MM-dd）。日期條畫的週跟它不同、而新週的小字還在路上時先空（佔一行高，不跳）——
   * 只發生在慢的換週（日期格先換）或小字比課表晚回來；快的換週舊週的小字留著，跟課表同一拍換（#2925）
   */
  private readonly stripWeek = signal('');
  private stripKey = '';
  protected stripCaption(d: Date): readonly string[] {
    if (this.stripLoading() && this.stripWeek() !== iso(this.weekDays()[0])) return ['\u3000'];
    const date = iso(d);
    const list = this.stripSessions().filter((x) => x.sessionDate === date);
    if (list.length === 0) return ['—'];
    const cancelled = list.filter((x) => x.status === 'cancelled').length;
    const noTeacher = list.some(
      (x) => x.status !== 'cancelled' && x.assignmentStatus === 'unassigned',
    );
    return [`${list.length} 堂`, cancelled ? `${cancelled} 停` : noTeacher ? '沒老師' : ''];
  }

  private loadStrip(params: SessionQueryParams, target: Date, quiet: boolean): void {
    const monday = startOfWeek(target, { weekStartsOn: 1 });
    const q = { ...params, from: iso(monday), to: iso(addDays(monday, 6)) };
    const key = JSON.stringify(q);
    if (!quiet && key === this.stripKey) return;
    if (!quiet) this.stripLoading.set(true);
    this.stripKey = key;
    this.stripSub?.unsubscribe();
    this.stripSub = this.sessionsService.list(q).subscribe({
      next: (res) => {
        if (this.stripKey !== key) return;
        // 主請求還在路上：先收著，跟課表同一拍換（onSuccess 收）
        if (this.loading()) this.stripArrived = { week: q.from, data: res.data };
        else this.applyStrip(q.from, res.data);
      },
      error: () => {
        // ponytail: 查不到就沒有小字，日期條本身照常
        if (this.stripKey !== key) return;
        this.stripKey = '';
        this.stripArrived = null;
        this.stripSessions.set([]);
        this.stripWeek.set(q.from);
        this.stripLoading.set(false);
      },
    });
  }
  private stripSub?: Subscription;
  /** 週小字比主請求早回來時先放這裡，主請求成功那一拍一起換 */
  private stripArrived: { week: string; data: readonly Session[] } | null = null;
  private applyStrip(week: string, data: readonly Session[]): void {
    this.stripArrived = null;
    this.stripSessions.set(data);
    this.stripWeek.set(week);
    this.stripLoading.set(false);
  }
  private swipeFrom: { id: number; x: number; y: number } | null = null;
  private swipedAt = 0;

  protected swipeStart(e: PointerEvent): void {
    this.swipeFrom =
      e.pointerType === 'mouse' ? null : { id: e.pointerId, x: e.clientX, y: e.clientY };
  }

  protected swipeMove(e: PointerEvent): void {
    const from = this.swipeFrom;
    if (!from || from.id !== e.pointerId) return;
    const dx = e.clientX - from.x;
    if (Math.abs(dx) <= Math.abs(e.clientY - from.y)) return;
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    this.swipeDx.set(Math.max(-48, Math.min(48, dx / 2)));
  }

  protected swipeEnd(e: PointerEvent): void {
    const from = this.swipeFrom;
    this.swipeCancel();
    if (!from || from.id !== e.pointerId) return;
    const dx = e.clientX - from.x;
    if (Math.abs(dx) < 40 || Math.abs(dx) <= Math.abs(e.clientY - from.y)) return;
    this.swipedAt = Date.now();
    this.shiftWeek(dx < 0 ? 1 : -1);
  }

  protected swipeCancel(): void {
    this.swipeFrom = null;
    this.swipeDx.set(0);
  }

  /** ‹ › 與滑動（桌機手機同）：上一週／下一週，選中落在那週週一（12-06 擁有者） */
  protected shiftWeek(weeks: number): void {
    this.moveTo(startOfWeek(addDays(this.pendingDay(), weeks * 7), { weekStartsOn: 1 }));
  }

  /** 「本週」：回到本週並選今天 */
  protected goThisWeek(): void {
    this.moveTo(this.taipeiNow());
  }

  /** `isStep`＝往前或往後一步，資料回來時依方向淡入（#1641 項 3） */
  private moveTo(d: Date, isStep = true): void {
    const next = startOfDay(d);
    const current = this.day().getTime();
    this.pendingStep =
      !isStep || next.getTime() === current ? null : next.getTime() > current ? 'forward' : 'back';
    this.pendingDay.set(next);
    clearTimeout(this.slowTimer);
    this.slowSwitch.set(false);
    this.slowTimer = setTimeout(() => this.slowSwitch.set(this.loading()), SLOW_SWITCH_MS);
    this.loadSessions();
  }

  /**
   * 換週／換日的請求超過 `SLOW_SWITCH_MS` 還沒回來（12-06 擁有者要的骨架，只給慢的）：色面變灰、標題拿掉、內容出骨架。
   * 快的直接「舊→新」一拍換（render-once，kb/wiki/lessons/render-once-principle.md）。
   * 背景重讀是 quiet、篩選等重查不經 `moveTo` —— 都不會設它。
   */
  protected readonly slowSwitch = signal(false);
  private slowTimer?: ReturnType<typeof setTimeout>;
  private endSwitch(): void {
    clearTimeout(this.slowTimer);
    this.slowSwitch.set(false);
  }

  /** 日期條上被選中的那天（篩選結果沒有「選中的天」） */
  protected isSelectedDay(d: Date): boolean {
    return this.mode() === 'day' && isSameDay(d, this.shownDay());
  }

  /** 選中底線的重量時機：換天、進出篩選結果 */
  protected readonly isSelectedDayKey = computed(
    () => `${this.mode()}|${this.shownDay().getTime()}`,
  );

  /** 換週／換日的方向淡入（#1641 項 3）。資料套上的那一刻才給 —— 點擊當下畫面還是舊的 */
  protected readonly contentMotion = signal<StepMotion | null>(null);
  /** `moveTo` 記下方向，`loadSessions` 成功時才變成 motion；篩選等其他重查沒有方向 */
  private pendingStep: StepDir | null = null;

  /** 篩選結果 → 回到課表：放掉範圍條件，回到單日甘特 */
  protected backToSchedule(): void {
    this.mode.set('day');
    this.clearSelection();
    this.clearFilters();
  }

  // ── 批次處理 ─────────────────────────────────────────────────────────────
  /** 畫面上由上而下的順序（甘特是老師列由上而下）：全勾與 Shift 範圍勾用 */
  protected readonly pickOrder = computed(() => {
    if (this.mode() === 'day')
      return this.layout()?.rows.flatMap((r) => r.blocks.map((b) => b.session.id)) ?? [];
    return this.resultChapters().flatMap((c) =>
      c.groups.flatMap((g) => g.sessions.map((s) => s.id)),
    );
  });
  /** 篩選結果模式：篩出來共幾堂（底部列寫「篩選中 M 堂」） */
  protected readonly batchFilterTotal = computed(() =>
    this.mode() === 'results' ? this.displayedTotal() : null,
  );

  /** 單日預設全勾；篩選結果可能上百堂，預設不勾、底部列有「全勾」（12-05 計畫席） */
  protected override batchStartsAll(): boolean {
    return this.mode() === 'day';
  }

  // ── 取數 ─────────────────────────────────────────────────────────────────
  /** 內容換成 `target` 那天：`day` 與 `sessions` 同一輪一起動 */
  private commitDay(target: Date): void {
    this.day.set(target);
    this.pendingDay.set(target);
  }

  protected loadPlan(): ScheduleLoadPlan {
    // 切日時 `day` 要等資料回來才換；這一輪查的是使用者點的那天
    const target = this.pendingDay();
    const day = this.mode() === 'day';
    const [from, to] = day ? [target, target] : this.listDateRange();
    return {
      from,
      to,
      onParams: (params) => {
        if (day && !this.isWide()) this.loadStrip(params, target, false);
      },
      onSuccess: () => {
        this.endSwitch();
        if (this.stripArrived) this.applyStrip(this.stripArrived.week, this.stripArrived.data);
        this.commitDay(target);
        if (this.pendingStep) this.contentMotion.set(stepMotion(this.pendingStep));
        this.pendingStep = null;
      },
      onError: () => {
        this.endSwitch();
        // 退回原本那週：新週的小字作廢，日期條留著舊週的小字
        if (this.stripLoading()) {
          this.stripSub?.unsubscribe();
          this.stripArrived = null;
          this.stripKey = '';
          this.stripLoading.set(false);
        }
        this.pendingStep = null;
        this.pendingDay.set(this.day());
      },
    };
  }

  /** 安靜重讀（30 秒一次）時日期條小字也跟著重讀 */
  protected override loadSessions(quiet = false): void {
    if (quiet) this.stripKey = '';
    super.loadSessions(quiet);
  }
}
