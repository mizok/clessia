import { AuditLogButtonComponent } from '@shared/components/audit-log-button/audit-log-button.component';
import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import {
  Component,
  ElementRef,
  Injector,
  OnInit,
  afterNextRender,
  computed,
  effect,
  DestroyRef,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  ChangeDetectionStrategy,
} from '@angular/core';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { DatePipe } from '@angular/common';
import { Location } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import {
  addDays,
  endOfMonth,
  format,
  isSameDay,
  parseISO,
  startOfDay,
  startOfMonth,
  startOfWeek,
} from 'date-fns';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { LIVE_REFRESH_STAFF_MS, liveRefresh } from '@core/live-refresh';
import { CampusContextService } from '@core/campus-context.service';
import { CampusScopeNoteComponent } from '@shared/components/campus-scope-note/campus-scope-note.component';
import { catchError, forkJoin, map, of, switchMap, type Subscription } from 'rxjs';
import { MessageService, type MenuItem } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';

import { ClassesService } from '@core/classes.service';
import { CoursesService, type Course } from '@core/courses.service';
import { EnrollmentsService, type Enrollment } from '@core/enrollments.service';
import { ReferenceDataService } from '@core/reference-data.service';
import type { RouteObj } from '@core/smart-enums/routes-catalog';
import { SessionsService, type Session, type SessionQueryParams } from '@core/sessions.service';
import type { Staff } from '@core/staff.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { StudentsService, type Student } from '@core/students.service';
import {
  SessionAdvancedFiltersDialogComponent,
  type SessionAdvancedFiltersDialogData,
  type SessionAdvancedFiltersDialogResult,
} from '@shared/components/session-advanced-filters-dialog/session-advanced-filters-dialog.component';

import { SessionCancelDialogComponent } from './dialogs/session-cancel-dialog/session-cancel-dialog.component';
import {
  parseAttendanceQueryParams,
  parseClassQueryParams,
  parseFocusQueryParams,
} from './sessions.util';
import { AttendanceRosterPanelComponent } from '@shared/components/attendance-roster-panel/attendance-roster-panel.component';
import { LiveRefreshButtonComponent } from '@shared/components/live-refresh-button/live-refresh-button.component';
import { LiveRefreshControlsComponent } from '@shared/components/live-refresh-controls/live-refresh-controls.component';
import { PullToRefreshDirective } from '@shared/directives/pull-to-refresh.directive';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { SessionDetailDialogComponent } from './dialogs/session-detail-dialog/session-detail-dialog.component';
import {
  AuditLogDialogComponent,
  type AuditLogDialogData,
} from '@shared/components/audit-log-dialog/audit-log-dialog.component';
import { SessionRescheduleDialogComponent } from './dialogs/session-reschedule-dialog/session-reschedule-dialog.component';
import {
  SessionAddMakeupDialogComponent,
  type AddMakeupResult,
} from './dialogs/session-add-makeup-dialog/session-add-makeup-dialog.component';
import { SessionAssignDialogComponent } from './dialogs/session-assign-dialog/session-assign-dialog.component';
import { SessionSubstituteDialogComponent } from './dialogs/session-substitute-dialog/session-substitute-dialog.component';
import { SessionMakeupDialogComponent } from './dialogs/session-makeup-dialog/session-makeup-dialog.component';
import {
  MobileBatchDialogComponent,
  type MobileBatchDialogData,
  type MobileBatchDialogResult,
} from './dialogs/mobile-batch-dialog/mobile-batch-dialog.component';
import {
  SessionFiltersComponent,
  ALL_SESSION_STATUSES,
  DEFAULT_STATUSES,
  statusesAreFiltering,
} from './components/session-filters/session-filters.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import {
  SessionBatchComponent,
  type BatchMode,
} from './components/session-batch/session-batch.component';
import { ScheduleBatchSheetComponent } from './components/schedule-batch-sheet/schedule-batch-sheet.component';
import { EMPTY_CONDITIONS } from '@shared/components/session-conditions/session-conditions.component';
import {
  ScheduleGanttComponent,
  type ScheduleMenuRequest,
  type SchedulePickRequest,
} from './components/schedule-gantt/schedule-gantt.component';
import { ScheduleListComponent } from './components/schedule-list/schedule-list.component';
import {
  ScheduleChangesTickerComponent,
  type TickerBatchPick,
  type TickerSessionPick,
} from './components/schedule-changes-ticker/schedule-changes-ticker.component';
import { ScheduleChangesDrawerComponent } from './components/schedule-changes-drawer/schedule-changes-drawer.component';
import {
  groupByDate,
  groupByStart,
  layoutDay,
  pickRange,
  summarizeWeek,
  type BlockActionKey,
  type WeekDaySummary,
} from './schedule-day.util';
import { SessionsActionsService } from './services/sessions-actions.service';
import { todayLocal } from '@shared/utils/session-time.util';
import { SelectedIndicatorDirective } from '@shared/directives/selected-indicator.directive';
import {
  StepMotionDirective,
  stepMotion,
  type StepDir,
  type StepMotion,
} from '@shared/directives/step-motion.directive';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { operationErrorMessage } from '@shared/utils/api-error.util';

interface AttendanceDialogCloseResult {
  readonly eventId: string;
  readonly takenAt: string;
  readonly presentCount: number;
  readonly absentCount: number;
  readonly onLeaveCount: number;
}

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];
// ponytail: 甘特、週視圖與篩選結果都不分頁，一次最多 500 堂（一天、一週、一班整期、一個月的未指派都遠低於此）；
// 超過時色面照實寫總數、清單只畫前 500 —— 真的撞到再改成依日期分段取。
const FETCH_LIMIT = 500;

@Component({
  selector: 'app-sessions',
  standalone: true,
  imports: [
    AuditLogButtonComponent,
    TextSwapDirective,
    LiveRefreshButtonComponent,
    LiveRefreshControlsComponent,
    PullToRefreshDirective,
    SkeletonComponent,
    StepMotionDirective,
    SelectedIndicatorDirective,
    CampusScopeNoteComponent,
    PopupMenuComponent,
    DatePipe,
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
export class SessionsPage implements OnInit {
  readonly page = input.required<RouteObj>();

  private readonly refData = inject(ReferenceDataService);
  /** 頁內模式切換的同文件 VT（#1641 項 4） */
  private readonly viewTransition = injectViewTransition();
  private readonly classesService = inject(ClassesService);
  private readonly coursesService = inject(CoursesService);
  private readonly enrollmentsService = inject(EnrollmentsService);
  private readonly sessionsService = inject(SessionsService);
  private readonly sessionsActionsService = inject(SessionsActionsService);
  private readonly messageService = inject(MessageService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly dialogService = inject(DialogService);
  private readonly studentsService = inject(StudentsService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly location = inject(Location);

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  // ── View state ─────────────────────────────────────────────────────────
  protected readonly loading = signal(false);
  /** 第一次讀完之前色面不寫數字（不然會先閃一個「0 堂課」） */
  protected readonly loadedOnce = signal(false);

  /**
   * 取數失敗。#791 把這一頁標為最嚴重的一支：5 個請求全部失敗，
   * 而畫面只說「此期間沒有課堂」—— **沒有 toast、沒有 empty-state、
   * 沒有任何錯誤字樣**。課堂管理是每天在用的頁，取數失敗會讓人以為那天沒排課（#788）。
   */
  protected readonly loadFailed = signal(false);
  protected readonly sessions = signal<Session[]>([]);

  /**
   * 每 30 秒安靜重讀目前範圍（日／週／篩選結果同一支 `loadSessions`）。批次模式中不自動重讀、倒數顯示「—」：
   * 清單一換就會離開批次、勾選被清掉（12-05 計畫席）
   */
  protected readonly live = liveRefresh(
    LIVE_REFRESH_STAFF_MS,
    () => {
      if (!this.picking()) this.loadSessions(true);
    },
    () => this.picking(),
  );
  private loadSub?: Subscription;

  // Filter options — campuses & teachers come from shared cache
  protected readonly campuses = computed(() => this.refData.campuses());
  protected readonly courses = signal<Course[]>([]);
  protected readonly staff = computed(() => this.refData.teachers());
  protected readonly classes = signal<
    Array<{ id: string; name: string; courseId: string; campusId: string }>
  >([]);

  private readonly sessionMenuRef = viewChild<PopupMenuComponent>('sessionMenu');
  /** 課表工具列（A6 `#sx`）：點一天之後捲到這裡 */
  private readonly toolbarRef = viewChild<ElementRef<HTMLElement>>('toolbar');

  // ── Filter state ───────────────────────────────────────────────────────
  /**
   * 分校跟頂欄走（#1138 H2，CampusContextService）：頁內不再有分校下拉。`[]`＝全部分校。
   * 以前預設是第一間分校；現在是上次在頂欄選的那間，沒選過就是全部。
   */
  private readonly campusCtx = inject(CampusContextService);
  protected readonly selectedCampusIds = computed(() => {
    const id = this.campusCtx.id();
    return id ? [id] : [];
  });
  protected readonly selectedCampusId = computed(() => this.selectedCampusIds()[0] ?? null);
  protected readonly selectedCampusName = computed(() => {
    const id = this.selectedCampusId();
    if (!id) return null;
    return this.campuses().find((c) => c.id === id)?.name ?? null;
  });
  protected readonly selectedCourseIds = signal<string[]>([]);
  protected readonly selectedTeacherIds = signal<string[]>([]);
  protected readonly selectedClassIds = signal<string[]>([]);
  protected readonly selectedStudentIds = signal<string[]>([]);
  /** 甘特預設**顯示停課**（#1174 Q2：停課是課表的一部分，虛線課塊）；工具列一鍵隱藏 */
  protected readonly selectedStatuses = signal<string[]>([...ALL_SESSION_STATUSES]);
  protected readonly totalSessions = signal(0);
  protected readonly students = signal<Student[]>([]);
  protected readonly studentEnrolledClassIds = signal<Set<string>>(new Set());
  protected readonly studentFilteredEnrollments = signal<Enrollment[]>([]);

  // ── List date range ────────────────────────────────────────────────────
  protected readonly listDateRange = signal<Date[]>([
    startOfMonth(new Date()),
    endOfMonth(new Date()),
  ]);
  protected readonly listDateRangeModified = signal(false);

  // ── 課表（#1174 G1／G2）：單日甘特或一週七欄；別頁帶範圍條件進來時切「篩選結果」 ──────────
  /**
   * `day`＝一天的甘特（手機是依開始時間分組的清單）；`week`＝一週每天一欄（手機每天一行）；
   * `results`＝範圍條件的篩選結果（依日期分章）
   */
  protected readonly mode = signal<'day' | 'week' | 'results'>('day');
  /** 內容用的那天：跟 `sessions` 同一刻換（資料回來才動），標題、週摘要、週列都吃它 */
  protected readonly day = signal<Date>(startOfDay(new Date()));
  /** 使用者點下的目標那天：只給日期條高亮與 ‹ › 的下一步用，請求回來才併進 `day`（切日只重畫一次） */
  protected readonly pendingDay = signal<Date>(this.day());
  /** 「現在」：每次取數時更新一次（上課中、現在線用）；不掛計時器 */
  protected readonly now = signal(new Date());
  protected readonly isToday = computed(() => isSameDay(this.day(), this.now()));
  protected readonly dayName = computed(() =>
    this.isToday() ? '今天' : `週${WEEKDAY[this.day().getDay()]} ${format(this.day(), 'M/d')}`,
  );
  protected readonly layout = computed(() => layoutDay(this.displayedSessions()));
  protected readonly clashIds = computed(() => this.layout()?.clashIds ?? new Set<string>());
  protected readonly dayGroups = computed(() => groupByStart(this.displayedSessions()));
  protected readonly resultChapters = computed(() => groupByDate(this.displayedSessions()));
  /**
   * 週視圖的欄（#1923：A6 只畫週一～週六）。週日欄跟週列同一條規則（`stripDays`），另外**那週週日有課就一定留**
   * —— `sundayHasSessions` 是另外查的，還沒回來或查失敗時不能讓已經拿到的週日課從欄與色面的堂數裡消失。
   */
  protected readonly week = computed(() => {
    const days = summarizeWeek(
      this.weekDays().map((d) => format(d, 'yyyy-MM-dd')),
      this.displayedSessions(),
    );
    const showSunday = this.stripDays().length === 7 || days[6].sessions.length > 0;
    return showSunday ? days : days.slice(0, 6);
  });
  protected readonly isThisWeek = computed(() =>
    isSameDay(this.weekDays()[0], startOfWeek(this.now(), { weekStartsOn: 1 })),
  );
  /** 工具列的週區間字（`9/28 – 10/3`；週日欄出現時到週日） */
  protected readonly weekLabel = computed(() => {
    const d = this.weekDays();
    return `${format(d[0], 'M/d')} – ${format(d[this.week().length - 1], 'M/d')}`;
  });
  /** 一次最多拿幾堂（甘特與篩選結果都不分頁） */
  protected readonly FETCH_LIMIT = FETCH_LIMIT;
  /** 色面標題用的區間（`10/1–10/31`）；只選了起日時只寫一天 */
  protected readonly rangeLabel = computed(() => {
    const [from, to] = this.listDateRange();
    if (!from) return '';
    return to ? `${format(from, 'M/d')}–${format(to, 'M/d')}` : format(from, 'M/d');
  });
  /**
   * 日／週鈕的選中態（A6 `schedule.css:357`：近黑底白字；另一顆透明底 zinc-700）。
   * 整串由方法回傳而不是兩組 `[class.x]`：對比 gate 掃模板時會把同一個元素上的
   * `text-zinc-700` 與 `bg-zinc-900` 當成疊在一起（其實互斥）。
   */
  protected viewBtnState(view: 'day' | 'week'): string {
    return this.mode() === view ? 'bg-zinc-900 text-white' : 'bg-transparent text-zinc-700';
  }

  /** 色面標題的兩行（A6：「…堂課，」換行「…堂有異動。」）；篩選結果那句不拆 */
  protected readonly headlineLines = computed<[string, string | null]>(() => {
    const h = this.headline();
    const i = this.mode() === 'results' ? -1 : h.indexOf('，');
    return i < 0 ? [h, null] : [h.slice(0, i + 1), h.slice(i + 1)];
  });

  protected readonly headline = computed(() => {
    if (this.mode() === 'results') {
      const range = this.rangeLabel();
      return `${range ? range + '，' : ''}符合篩選的 ${this.displayedTotal()} 堂課。`;
    }
    if (this.mode() === 'week') {
      const days = this.week();
      const name = this.isThisWeek() ? '這週' : `${this.weekLabel()} 這週`;
      const live = days.reduce((n, d) => n + d.sessions.length - d.cancelled, 0);
      const changed = days.reduce((n, d) => n + d.changed, 0);
      if (live === 0)
        return days.some((d) => d.cancelled) ? `${name}全部停課。` : `${name}沒有排課。`;
      return `${name} ${live} 堂課，${changed ? `${changed} 堂有異動。` : '沒有異動。'}`;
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

  /**
   * 有沒有點名過——從別頁（目前是儀表板的未點名卡）連過來時帶的篩選。
   * `undefined` 是「沒有這個篩選」，不是「false」。
   */
  protected readonly attendanceTakenFilter = signal<boolean | undefined>(undefined);

  /**
   * 只篩「已經上完」的課堂——配 `attendanceTakenFilter() === false` 一次表達
   * 「沒點名而且已經上完」，落地頁看到的堂數才對得上儀表板卡片的數字（不含
   * 今天還在進行中、還沒到點名時間的課）。沒有「undefined vs false」的區分
   * ——API 這個參數只吃 `true` 或不帶，false 就是不篩，跟預設狀態相同。
   */
  protected readonly endedOnlyFilter = signal(false);

  // ── Computed ───────────────────────────────────────────────────────────
  protected readonly activeTeachers = computed(() =>
    this.staff().filter((s) => s.roles.includes('teacher')),
  );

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

  protected readonly activeFilterCount = computed(() => {
    let count = 0;
    if (this.selectedCourseIds().length > 0) count++;
    if (this.selectedTeacherIds().length > 0) count++;
    if (this.selectedClassIds().length > 0) count++;
    if (this.selectedStudentIds().length > 0) count++;
    // 預設值本身就在濾掉已停課，所以它**是**一個生效中的條件（#640）。
    // 判準是「有沒有在濾」而不是「跟預設一不一樣」——見 shared/utils/session-status.ts。
    if (statusesAreFiltering(this.selectedStatuses())) count++;
    return count;
  });

  protected readonly hasActiveFilters = computed(
    () =>
      this.selectedCourseIds().length > 0 ||
      this.selectedTeacherIds().length > 0 ||
      this.selectedClassIds().length > 0 ||
      this.selectedStudentIds().length > 0 ||
      // **這裡刻意仍然是「跟預設一不一樣」，跟上面的 activeFilterCount 不同判準。**
      // 這個 signal 控的是「清除篩選」按鈕，而清除的目標就是回到預設 ——
      // 用 `statusesAreFiltering` 的話按鈕在預設態就會出現，而按下去什麼都不會變。
      !this.isDefaultStatuses(),
  );

  /** 目前狀態篩選正在隱藏幾堂已停課（#640）。0 = 沒有東西被隱藏，badge 不渲染 */
  protected readonly hiddenCancelledCount = signal(0);
  protected readonly monthUnassignedCount = signal(0);
  protected readonly todayPendingAttendanceCount = signal(0);
  protected readonly displayedSessions = computed(() => {
    if (this.selectedStudentIds().length === 0) {
      return this.sessions();
    }

    const enrollments = this.studentFilteredEnrollments();
    const classIds = this.studentEnrolledClassIds();
    if (classIds.size === 0 || enrollments.length === 0) {
      return [];
    }

    return this.sessions().filter(
      (session) =>
        classIds.has(session.classId) && this.hasMatchingStudentEnrollment(session, enrollments),
    );
  });
  protected readonly displayedTotal = computed(() =>
    this.selectedStudentIds().length > 0 ? this.displayedSessions().length : this.totalSessions(),
  );

  // ── Selection state ────────────────────────────────────────────────────
  protected readonly selectedIds = signal<Set<string>>(new Set());
  protected readonly selectedCount = computed(() => this.selectedIds().size);
  protected readonly selectedSessions = computed(() => {
    const selected = this.selectedIds();
    if (selected.size === 0) return [];
    // 勾的都在眼前的清單上（換日／週／篩選就離開批次，見 loadSessions）
    return this.displayedSessions().filter((s) => selected.has(s.id));
  });
  protected readonly batchAssignableTeachers = computed(() => {
    const sessions = this.selectedSessions();
    if (sessions.length === 0) return [];
    const courseSubjectMap = new Map(this.courses().map((course) => [course.id, course.subjectId]));
    return this.activeTeachers().filter((teacher) =>
      sessions.every((session) => {
        const subjectId = courseSubjectMap.get(session.courseId);
        if (!subjectId) return false;
        return (
          teacher.campusIds.includes(session.campusId) && teacher.subjectIds.includes(subjectId)
        );
      }),
    );
  });

  // ── 「⋯」選單（工具列放日／週、日期條、篩選、批次處理；其餘動作收在這） ─────────────
  /**
   * 待辦（#2621 C-05）：原本只在「⋯」裡、外面一顆沒字的黑底數字。拿出來放在課表上方，帶字、0 不畫
   */
  protected readonly todoLinks = computed(() => {
    const scope = this.selectedCampusName() ? '此分校' : '';
    const links: { label: string; testid: string; run: () => void }[] = [];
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
      });
    }
    return links;
  });
  protected readonly moreMenuItems = computed<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    // 12-04：篩選只留工具列「篩選」一個入口；批次在工具列「批次處理」。
    // 手機工具列放不下操作紀錄（12-04 Q2），收在這裡；桌機工具列上有自己那顆
    items.push({
      label: '操作紀錄',
      icon: 'pi pi-clock',
      styleClass: 'wide:hidden',
      command: () => this.openOperationsLog(),
    });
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

  // ── Context menu ───────────────────────────────────────────────────────
  protected readonly contextSession = signal<Session | null>(null);
  protected readonly contextMenuItems = computed<MenuItem[]>(() => {
    const s = this.contextSession();
    if (!s) return [];
    // #2621 C-09：三組＋分隔線——看｜改排課｜停課／恢復（紅字），停課不再跟日常平排
    const items: MenuItem[] = [
      // #2651：原本叫「查看異動紀錄」，跟「操作紀錄」「全部異動」三個像名字；開的是這一堂的詳情
      { label: '這堂的異動', icon: 'pi pi-eye', command: () => this.openDetail(s) },
      {
        label: '管理出勤狀況',
        icon: 'pi pi-id-card',
        // UTC 日期會讓半夜的「今天」被當成未來，選項會被錯誤 disable
        // `eventId === null` 是停課（沒有出勤事件可點，#123）
        disabled: s.sessionDate > todayLocal() || s.eventId === null,
        command: () => this.openAttendance(s),
      },
    ];
    const edits: MenuItem[] = [];
    if (s.status === 'scheduled') {
      edits.push({ label: '調課', icon: 'pi pi-arrows-h', command: () => this.openReschedule(s) });
    }
    if (s.status === 'scheduled' && s.assignmentStatus === 'assigned') {
      edits.push({ label: '代課', icon: 'pi pi-user-edit', command: () => this.openSubstitute(s) });
    }
    if (s.assignmentStatus === 'unassigned' && s.status === 'scheduled') {
      edits.push({
        label: '指派老師',
        icon: 'pi pi-user-plus',
        command: () => this.openAssignSingle(s),
      });
    }
    if (s.status === 'scheduled') {
      // **這是「指定」不是「新增」**（#592）：把這堂已排定的課，指定成某堂停課的補課。
      // 停課的那一堂是**被補的一方**，所以它不出現這個選項。
      edits.push({
        label: s.makeupFor ? '改指定補課' : '指定為補課',
        icon: 'pi pi-link',
        command: () => this.openMakeup(s),
      });
    }
    // #1314 S7（A6 schedule ⋯）：停課那堂另外排一個時間補，已經有補課的就不再出現
    if (s.status === 'cancelled' && !s.madeUpBy) {
      edits.push({
        label: '加開補課',
        icon: 'pi pi-calendar-plus',
        command: () => this.openAddMakeup(s),
      });
    }
    if (edits.length) items.push({ separator: true }, ...edits);
    if (s.status === 'scheduled') {
      items.push(
        { separator: true },
        { label: '停課', icon: 'pi pi-ban', danger: true, command: () => this.openCancelDialog(s) },
      );
    }
    if (s.status === 'cancelled') {
      items.push(
        { separator: true },
        // #2651 N-4：恢復是修復動作，不標紅（想撤銷停課的人看到紅字會猶豫）；確認框照舊
        {
          label: '恢復上課',
          icon: 'pi pi-replay',
          command: () => this.confirmUncancel(s),
        },
      );
    }
    return items;
  });

  // ── 「全部異動」抽屜（#changes，A6） ─────────────────────────────────────
  /**
   * 開關**只由網址的 fragment 決定**（`#changes`）：分享連結、重新整理、返回鍵都自然成立，
   * 頁面自己不另存一份「開著沒」。從課表內點入口是 push 一筆歷史，所以返回鍵＝關閉；
   * 直接帶 hash 進來的沒有那一筆，關閉時改成原地把 hash 拿掉（不然「返回」會離開這一頁）。
   */
  protected readonly changesDrawerOpen = signal(false);
  private drawerPushed = false;
  private fragmentSeen = false;

  private watchChangesFragment(): void {
    this.route.fragment.pipe(takeUntilDestroyed()).subscribe((fragment) => {
      const open = fragment === 'changes';
      // 第一次就已經是 #changes ＝直接帶 hash 進來；之後 false→true ＝使用者點了入口（push 了一筆）
      this.drawerPushed = open && this.fragmentSeen && !this.changesDrawerOpen();
      this.fragmentSeen = true;
      this.changesDrawerOpen.set(open);
    });
  }

  /** 跑馬燈點批次：開抽屜（push 一筆歷史）並展開那一批，月份對到那一批的上課日 */
  protected readonly changesFocus = signal<{ key: string; month: string } | null>(null);

  protected onTickerBatch(pick: TickerBatchPick): void {
    this.changesFocus.set({ key: pick.key, month: pick.date.slice(0, 7) });
    void this.router.navigate([], {
      relativeTo: this.route,
      fragment: 'changes',
      queryParamsHandling: 'preserve',
    });
  }

  /**
   * 跑馬燈點單堂：切到那天（日視圖）→ 等課表載完 → 捲到那一塊 → 打開它的 ⋯。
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
            el.scrollIntoView({ block: 'center', inline: 'center' });
            el.click();
          },
          { injector: this.injector },
        );
      });
    });
  }

  /** 抽屜自己關了（Esc、背景、×）：把網址的 hash 同步拿掉 */
  protected onChangesDrawerClosed(): void {
    if (!this.changesDrawerOpen()) return; // 返回鍵先把 hash 拿掉的那一路，不重複處理
    if (this.drawerPushed) {
      this.location.back();
    } else {
      void this.router.navigate([], {
        relativeTo: this.route,
        fragment: undefined,
        queryParamsHandling: 'preserve',
        replaceUrl: true,
      });
    }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────
  constructor() {
    this.campusCtx.use();
    // 視窗跨過桌機／手機的界線：手機沒有週檢視，停在週的話退回日
    const mq = globalThis.matchMedia?.('(min-width: 861px)');
    if (mq) {
      const onChange = () => {
        this.isWide.set(mq.matches);
        if (!mq.matches && this.mode() === 'week') this.setView('day');
      };
      mq.addEventListener('change', onChange);
      inject(DestroyRef).onDestroy(() => mq.removeEventListener('change', onChange));
    }
    this.watchChangesFragment();
    this.openPendingMenuSession();
    // 第一次（ngOnInit 之後的第一輪變更偵測）就是初次載入；之後是頂欄換了分校
    let first = true;
    toObservable(this.campusCtx.id)
      .pipe(takeUntilDestroyed())
      .subscribe(() => {
        if (first) {
          first = false;
          this.loadSessions();
          return;
        }
        this.onCampusChanged();
      });
  }

  ngOnInit(): void {
    this.applyIncomingAttendanceFilter();
    this.applyIncomingFocus();
    this.loadFilters();
    this.loadStudents();
  }

  // ── List actions ───────────────────────────────────────────────────────
  protected onSelectedIdsChange(ids: string[]): void {
    this.selectedIds.set(new Set(ids));
  }

  protected onMenuRequested(request: ScheduleMenuRequest): void {
    this.contextSession.set(request.session);
    this.sessionMenuRef()?.toggle(request.event);
  }

  protected clearSelection(): void {
    this.selectedIds.set(new Set());
    this.lastPicked = null;
  }

  protected openOperationsLog(): void {
    // 全站操作紀錄只用共用的這一支（#2006）；課表多兩個分頁
    const data: AuditLogDialogData = {
      tabs: [
        { label: '課堂異動', resourceTypes: ['session'], emptyText: '尚無課堂異動紀錄' },
        { label: '出勤紀錄', resourceTypes: ['attendance'], emptyText: '尚無出勤操作紀錄' },
      ],
    };
    this.dialogService.open(AuditLogDialogComponent, {
      // A6 操作紀錄是 .acset.fdlg（寬 520）
      width: '520px',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data,
    });
  }

  // ── Batch dialog ───────────────────────────────────────────────────────
  /** 選了要做什麼：進這個動作既有的表單（表單預覽列出這 N 堂、能做的與略過的） */
  protected openBatchForm(): void {
    const mode = this.batchMode();
    if (!mode || this.selectedIds().size === 0) return;
    this.sheetOpen.set(false);
    const data: MobileBatchDialogData = {
      sessionIds: [...this.selectedIds()],
      sessions: this.selectedSessions(),
      teachers: this.batchAssignableTeachers(),
      mode,
    };
    const ref = this.dialogService.open(MobileBatchDialogComponent, {
      width: 'var(--dlg-w-md)',
      showHeader: false,
      closeOnEscape: true,
      dismissableMask: true,
      appendTo: this.overlayContainer ?? 'body',
      data,
    });
    ref?.onClose.subscribe((result?: MobileBatchDialogResult) => {
      if (result?.action === 'back') this.sheetOpen.set(true);
      if (result?.action === 'applied') {
        this.cancelBatch();
        this.loadSessions();
        const modeLabel: Record<string, string> = {
          cancel: '停課',
          uncancel: '恢復上課',
          assign: '指派老師',
          time: '調整時間',
          move: '改到別天',
          sub: '代課',
        };
        const label = modeLabel[result.mode] ?? '更新';
        const skipReasonMap: Record<string, string> = {
          cancel: '已停課的課堂無法重複操作',
          uncancel: '僅停課中的課堂可恢復上課',
          assign: '已指派老師的課堂已略過',
          time: '已停課的課堂無法調整時間',
          move: '已停課、撞堂或日期沒變的課堂已略過',
          sub: '已停課、未指派或撞堂的課堂已略過',
        };
        const skipReason = skipReasonMap[result.mode] ?? '條件不符';
        const detail =
          result.skipped > 0
            ? `已${label} ${result.updated} 堂，略過 ${result.skipped} 堂（${skipReason}）`
            : `已${label} ${result.updated} 堂`;
        this.messageService.add({ severity: 'success', summary: '批次操作完成', detail });
      }
    });
  }

  /** 篩選結果模式才把它的日期區間帶進篩選對話框；日／週不帶（12-05） */
  private filterDateRange(): { from: string | null; to: string | null } {
    if (this.mode() !== 'results') return { from: null, to: null };
    const [from, to] = this.listDateRange();
    const iso = (d: Date | undefined) => (d ? format(d, 'yyyy-MM-dd') : null);
    return { from: iso(from), to: iso(to ?? from) };
  }

  /** 從哪個檢視進篩選結果的：清掉日期區間時回去（12-05） */
  private resultsReturn: 'day' | 'week' = 'day';

  /** 篩選選了日期區間＝看篩選結果（跨日清單）；清掉＝回日／週 */
  private applyFilterDateRange(from: string | null, to: string | null): void {
    const mode = this.mode();
    if (from) {
      if (mode !== 'results') this.resultsReturn = mode;
      this.mode.set('results');
      this.listDateRange.set([parseISO(from), parseISO(to ?? from)]);
      this.listDateRangeModified.set(true);
    } else if (mode === 'results') {
      this.mode.set(this.resultsReturn);
    }
  }

  /** 「篩選」（12-04：桌機手機同一個入口、同一支對話框） */
  protected openAdvancedFiltersDialog(): void {
    const data: SessionAdvancedFiltersDialogData = {
      campusIds: this.selectedCampusIds(),
      courses: this.courses(),
      classes: this.classes(),
      students: this.students(),
      teachers: this.activeTeachers(),
      value: {
        ...EMPTY_CONDITIONS,
        ...this.filterDateRange(),
        courseIds: this.selectedCourseIds(),
        classIds: this.selectedClassIds(),
        studentIds: this.selectedStudentIds(),
        teacherIds: this.selectedTeacherIds(),
        statuses: this.selectedStatuses(),
      },
    };
    const ref = this.dialogService.open(SessionAdvancedFiltersDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false, // 標題由共用殼畫（#2290）
      closable: true,
      closeOnEscape: true,
      dismissableMask: true,
      appendTo: this.overlayContainer ?? 'body',
      data,
    });

    ref?.onClose.subscribe((result?: SessionAdvancedFiltersDialogResult) => {
      if (!result) return;
      this.applyFilterDateRange(result.from, result.to);
      this.selectedCourseIds.set(result.courseIds);
      this.selectedTeacherIds.set(result.teacherIds);
      this.selectedClassIds.set(result.classIds);
      this.selectedStatuses.set(result.statuses);
      this.selectedStudentIds.set(result.studentIds);
      this.refreshStudentEnrolledClassIds(result.studentIds, () => this.loadSessions());
    });
  }

  // ── Single-session actions ─────────────────────────────────────────────
  protected openReschedule(session: Session): void {
    const ref = this.dialogService.open(SessionRescheduleDialogComponent, {
      width: 'var(--dlg-w-md)',
      showHeader: false,
      data: { session },
      appendTo: this.overlayContainer ?? 'body',
    });
    ref?.onClose.subscribe((result) => {
      if (result === 'refresh') this.loadSessions();
    });
  }

  protected openAddMakeup(session: Session): void {
    const ref = this.dialogService.open(SessionAddMakeupDialogComponent, {
      width: 'var(--dlg-w-md)',
      showHeader: false,
      data: { session },
      appendTo: this.overlayContainer ?? 'body',
    });
    ref?.onClose.subscribe((result?: AddMakeupResult) => {
      if (!result) return;
      const day = format(parseISO(result.date), 'M/d');
      this.messageService.add(
        result.linked
          ? { severity: 'success', summary: '已加開補課', detail: `${day} 補這堂停課` }
          : {
              severity: 'warn',
              summary: `已加開 ${day} 的課，但沒標成補課`,
              detail: `到 ${day} 那堂的 ⋯ 選「指定為補課」補上。`,
            },
      );
      // 切到補課那天看它；本來就在那天的話 setDay 不重讀，要自己讀
      const target = parseISO(result.date);
      if (this.mode() === 'day' && isSameDay(target, this.day())) this.loadSessions();
      else this.setDay(target);
    });
  }

  protected openSubstitute(session: Session): void {
    const ref = this.dialogService.open(SessionSubstituteDialogComponent, {
      width: 'var(--dlg-w-md)',
      showHeader: false,
      data: { session },
      appendTo: this.overlayContainer ?? 'body',
    });
    ref?.onClose.subscribe((result) => {
      if (result === 'refresh') this.loadSessions();
    });
  }

  protected openCancelDialog(session: Session): void {
    const ref = this.dialogService.open(SessionCancelDialogComponent, {
      width: 'var(--dlg-w-md)',
      showHeader: false,
      data: { session },
      appendTo: this.overlayContainer ?? 'body',
    });
    ref?.onClose.subscribe((result?: { result: string } | string) => {
      const didRefresh =
        typeof result === 'string' ? result === 'refresh' : result?.result === 'refresh';
      if (didRefresh) {
        this.loadSessions();
        this.messageService.add({
          severity: 'success',
          summary: '已停課。',
          // #2621 C-08：#1314 S7 之後停課那堂有「加開補課」（課塊上的鈕，#2651 統一名稱），原本指向「指定為補課」的路已經不是最短的
          detail: '要補這一堂，按停課那堂的「加開補課」。',
          life: 6000,
        });
      }
    });
  }

  /** #2621 C-07：恢復上課會再通知家長，跟停課一樣先問（原本一點即送） */
  protected confirmUncancel(session: Session): void {
    const ref = this.dialogService.open(ConfirmDialogComponent, {
      header: '恢復上課',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer ?? 'body',
      data: {
        message: `恢復 ${session.className} ${monthDay(session.sessionDate)} ${session.startTime} 上課？家長會收到恢復通知。`,
        acceptLabel: '恢復上課',
        rejectLabel: '不恢復',
      } satisfies ConfirmDialogData,
    });
    ref?.onClose.subscribe((ok) => {
      if (ok) this.uncancelSingle(session);
    });
  }

  protected uncancelSingle(session: Session): void {
    this.sessionsActionsService.uncancelSingle(session.id).subscribe({
      next: () => {
        this.loadSessions();
        this.messageService.add({
          severity: 'success',
          summary: '已恢復上課',
          detail: `${session.className} ${monthDay(session.sessionDate)} ${session.startTime}`,
        });
      },
      error: (err: unknown) => {
        this.messageService.add({
          severity: 'error',
          summary: '沒能恢復上課',
          detail: operationErrorMessage(err, '恢復上課'),
        });
      },
    });
  }

  protected openAssignSingle(session: Session): void {
    const eligibleTeachers = this.getEligibleTeachersForSession(session);
    const ref = this.dialogService.open(SessionAssignDialogComponent, {
      width: 'var(--dlg-w-md)',
      showHeader: false,
      data: { session, ...(eligibleTeachers.length > 0 ? { teachers: eligibleTeachers } : {}) },
      appendTo: this.overlayContainer ?? 'body',
    });
    ref?.onClose.subscribe((result) => {
      if (result === 'refresh') this.loadSessions();
    });
  }

  // ── Filters ────────────────────────────────────────────────────────────
  /**
   * 頂欄換了分校：課程／班級／老師篩選裡**不屬於新分校的**拿掉（不是全清 ——
   * 手機篩選對話框可能同一次也選了新分校的課程），再重查。
   */
  private onCampusChanged(): void {
    const campus = this.campusCtx.id();
    if (campus) {
      const courses = new Set(
        this.courses()
          .filter((c) => c.campusId === campus)
          .map((c) => c.id),
      );
      const classes = new Set(
        this.classes()
          .filter((c) => c.campusId === campus)
          .map((c) => c.id),
      );
      const teachers = new Set(
        this.activeTeachers()
          .filter((t) => t.campusIds.includes(campus))
          .map((t) => t.id),
      );
      this.selectedCourseIds.update((ids) => ids.filter((id) => courses.has(id)));
      this.selectedClassIds.update((ids) => ids.filter((id) => classes.has(id)));
      this.selectedTeacherIds.update((ids) =>
        ids.filter((id) => id === '__unassigned__' || teachers.has(id)),
      );
    }
    this.refreshStudentEnrolledClassIds(this.selectedStudentIds(), () => this.loadSessions());
  }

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
    const now = new Date();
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
    const today = new Date();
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
   * 從儀表板未點名卡連過來時套用的篩選（見 `sessions.util.ts` 的
   * `parseAttendanceQueryParams`）。查不到完整的三個欄位就什麼都不做——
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
    if (!incoming) return;

    this.mode.set('results');
    this.listDateRange.set([incoming.dateFrom, incoming.dateTo]);
    this.listDateRangeModified.set(true);
    this.attendanceTakenFilter.set(incoming.attendanceTaken);
    this.endedOnlyFilter.set(incoming.endedOnly);
    // 來源頁明著指定了課堂狀態就照它的，沒帶才留著本頁的 `DEFAULT_STATUSES`（#456）——
    // 兩份剛好相等的預設值會靜靜分歧，而「卡片 15、點進去 12」兩個數字都看起來合理
    if (incoming.statuses) this.selectedStatuses.set([...incoming.statuses]);
  }

  /** 異動頁「看這堂」：日視圖切到那天，載完後打開那一堂的選單。帶了篩選條件（結果模式）時不處理 */
  private applyIncomingFocus(): void {
    const focus = parseFocusQueryParams(this.route.snapshot.queryParams);
    if (!focus || this.mode() !== 'day') return;
    this.day.set(startOfDay(focus.date));
    this.pendingDay.set(this.day());
    this.pendingMenuSession.set(focus.sessionId);
  }

  protected clearFilters(): void {
    this.selectedCourseIds.set([]);
    this.selectedTeacherIds.set([]);
    this.selectedClassIds.set([]);
    this.selectedStudentIds.set([]);
    this.studentEnrolledClassIds.set(new Set());
    this.studentFilteredEnrollments.set([]);
    this.selectedStatuses.set([...ALL_SESSION_STATUSES]);
    this.attendanceTakenFilter.set(undefined);
    this.endedOnlyFilter.set(false);
    this.loadSessions();
  }

  // ── 課表：換天、回到課表 ─────────────────────────────────────────────────
  protected readonly weekDays = computed(() => {
    const monday = startOfWeek(this.day(), { weekStartsOn: 1 });
    return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  });

  /**
   * 週列的格子（#1620，A6 `.dtabs` 只畫週一～週六）。週日在三種情況出現：那週週日有課（不然那天的課在
   * 日視圖沒有入口）、今天就是那週的週日（計畫席 10-15 補）、正停在週日（例如從異動跳過來）。
   */
  private readonly sundayHasSessions = signal(false);
  private sundayChecked = '';
  protected readonly stripDays = computed(() => {
    const days = this.weekDays();
    const sunday = days[6];
    const show =
      this.sundayHasSessions() || isSameDay(this.day(), sunday) || isSameDay(this.now(), sunday);
    return show ? days : days.slice(0, 6);
  });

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

  /** 換週或換分校才問一次（同一週換天不重查） */
  private checkSunday(target: Date): void {
    const sunday = format(addDays(startOfWeek(target, { weekStartsOn: 1 }), 6), 'yyyy-MM-dd');
    const campusIds = this.selectedCampusIds().length > 0 ? this.selectedCampusIds() : undefined;
    const key = `${sunday}|${campusIds?.join(',') ?? ''}`;
    if (key === this.sundayChecked) return;
    this.sundayChecked = key;
    this.sundayHasSessions.set(false);
    this.sessionsService.hasSessionsOn(sunday, campusIds).subscribe({
      next: (has) => {
        if (this.sundayChecked === key) this.sundayHasSessions.set(has);
      },
      error: () => {
        // ponytail: 查不到就當沒有 —— 只是少一格入口，週視圖仍看得到週日
        if (this.sundayChecked === key) this.sundayChecked = '';
      },
    });
  }

  /** 日期條點某天：週視圖時也切回那天的日視圖（A6：週視圖點一天＝看那天） */
  protected setDay(d: Date): void {
    if (Date.now() - this.swipedAt < 300) return; // 滑完放手那一下的 click 不算點日期
    if (this.mode() === 'day' && isSameDay(d, this.pendingDay())) return;
    // 從週切到日是模式切換，不給方向
    const isStep = this.mode() === 'day';
    this.mode.set('day');
    this.moveTo(d, isStep);
    // A6 schedule.js:867：換了一天就捲到工具列（頂欄不在捲動區裡，不用扣它的高度）
    this.toolbarRef()?.nativeElement.scrollIntoView?.({ block: 'start' });
  }

  /** 換日／週、換天會離開批次模式（12-05：批次只做眼前清單上的課，見 loadSessions） */
  protected setView(view: 'day' | 'week'): void {
    if (this.mode() === view || (view === 'week' && !this.isWide())) return;
    this.viewTransition(() => {
      this.mode.set(view);
      this.loadSessions();
    });
  }

  /**
   * ‹ › 跟著檢視走（#2651）：日檢視前一天／後一天，週檢視上一週／下一週。原本日檢視下也是換週，
   * 想看明天按 › 卻跳到下週同一天（審查 adm-sess M H4）。桌機手機同一個行為
   */
  protected step(dir: 1 | -1): void {
    if (this.mode() === 'week') this.shiftWeek(dir);
    else this.moveTo(addDays(this.pendingDay(), dir));
  }

  /**
   * 週列橫向滑動換週（12-05 擁有者：太太第一次用想滑日期條；‹ › 同樣換週，留給不會滑的人；點格子才是選那天）。
   * 往左滑＝下一週、往右滑＝上一週，停在同一個星期幾（shiftWeek 加減 7 天，帶方向淡入）。只吃手指／觸控筆，滑鼠不掛。
   * 閾值 40px，垂直位移較大就當捲動不吃；日期條跟手指位移，放手回彈；減少動態時不跟手。
   */
  protected readonly swipeDx = signal(0);

  /**
   * 桌機版面（`wide` ≥ 861px）。手機（12-05 擁有者）沒有週檢視：永遠日檢視，‹ › 換週、滑日期條換天。
   * 沒有 matchMedia 的環境（測試）當桌機。
   */
  protected readonly isWide = signal(globalThis.matchMedia?.('(min-width: 861px)').matches ?? true);
  /** ‹ › 這一步走一週：週檢視，或手機（手機沒有週檢視，‹ › 是換週並停在同一個星期幾） */
  protected readonly arrowsStepWeek = computed(() => this.mode() === 'week' || !this.isWide());

  protected arrow(dir: 1 | -1): void {
    if (this.arrowsStepWeek()) this.shiftWeek(dir);
    else this.step(dir);
  }

  /** 日期條每格的小字（手機）：幾堂、停課數或沒排老師；沒課寫「—」。資料是另外查的整週，不吃目前這天 */
  private readonly stripSessions = signal<readonly Session[]>([]);
  private stripKey = '';
  protected stripCaption(d: Date): readonly string[] {
    const date = format(d, 'yyyy-MM-dd');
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
    const q = {
      ...params,
      from: format(monday, 'yyyy-MM-dd'),
      to: format(addDays(monday, 6), 'yyyy-MM-dd'),
    };
    const key = JSON.stringify(q);
    if (!quiet && key === this.stripKey) return;
    this.stripKey = key;
    this.stripSub?.unsubscribe();
    this.stripSub = this.sessionsService.list(q).subscribe({
      next: (res) => {
        if (this.stripKey === key) this.stripSessions.set(res.data);
      },
      error: () => {
        // ponytail: 查不到就沒有小字，日期條本身照常
        if (this.stripKey === key) this.stripKey = '';
      },
    });
  }
  private stripSub?: Subscription;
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

  /** 上一週／下一週：留在目前的日／週檢視（A6 沒有換週，使用者 10-15 裁定保留，#1620） */
  protected shiftWeek(weeks: number): void {
    this.moveTo(addDays(this.pendingDay(), weeks * 7));
  }

  /** 「本週」（#1620 計畫席選 b）：只在別週時出現；回到本週並選今天，日／週檢視不變 */
  protected goThisWeek(): void {
    this.moveTo(new Date());
  }

  /** `isStep`＝留在同一個檢視往前或往後一步，資料回來時依方向淡入（#1641 項 3） */
  private moveTo(d: Date, isStep = true): void {
    const next = startOfDay(d);
    const current = this.day().getTime();
    this.pendingStep =
      !isStep || next.getTime() === current ? null : next.getTime() > current ? 'forward' : 'back';
    this.pendingDay.set(next);
    this.loadSessions();
  }

  /** 週視圖手機那一行（A6 `.wm__s`）：幾堂、最擠的時段、停課、其他異動 */
  protected weekRowSummary(d: WeekDaySummary): string {
    if (d.sessions.length === 0) return '沒有排課';
    const busiest = d.peak
      ? `${d.peak.from} 同時 ${d.peak.count} 班`
      : d.maxConcurrent
        ? '最多同時 1 班'
        : '整天停課';
    const other = d.changed - d.cancelled;
    return [
      `${d.sessions.length} 堂`,
      busiest,
      d.cancelled ? `停課 ${d.cancelled}` : '',
      other > 0 ? `${d.cancelled ? '其他' : ''}異動 ${other}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }

  /** 日期條上被選中的那天（週視圖沒有「選中的天」） */
  protected isSelectedDay(d: Date): boolean {
    return this.mode() === 'day' && isSameDay(d, this.pendingDay());
  }

  /** 選中底線的重量時機：日檢視換天、切換日／週 */
  protected readonly isSelectedDayKey = computed(
    () => `${this.mode()}|${this.pendingDay().getTime()}`,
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

  /** 甘特預設顯示停課；這顆把停課收起來（收起後色面出現「已隱藏 N 堂停課 · 點此顯示」） */
  protected hideCancelled(): void {
    this.selectedStatuses.set([...DEFAULT_STATUSES]);
    this.loadSessions();
  }

  protected weekdayLabel(d: Date | string): string {
    return WEEKDAY[(typeof d === 'string' ? parseISO(d) : d).getDay()];
  }

  protected isTodayDate(d: Date): boolean {
    return isSameDay(d, this.now());
  }

  /** 狀態篩選目前有沒有包含停課（空陣列＝全部） */
  protected readonly showsCancelled = computed(() => {
    const st = this.selectedStatuses();
    return st.length === 0 || st.includes('cancelled');
  });

  // ── 批次處理（12-05 擁有者：勾課就在眼前的清單上）：批次處理 → 勾 → 要做什麼 → 該動作的表單 ──
  /** 上一次單堂勾的那堂（Shift 範圍勾的起點） */
  private lastPicked: string | null = null;
  /** 批次模式：每堂出勾選框（手機也出）、底部列浮出 */
  protected readonly picking = signal(false);
  /** 「要做什麼」面板 */
  protected readonly sheetOpen = signal(false);
  protected readonly batchMode = signal<BatchMode | null>(null);

  /** 畫面上由上而下的順序（甘特是老師列由上而下）：全勾與 Shift 範圍勾用 */
  private readonly pickOrder = computed(() => {
    const mode = this.mode();
    if (mode === 'day')
      return this.layout()?.rows.flatMap((r) => r.blocks.map((b) => b.session.id)) ?? [];
    const groups =
      mode === 'week'
        ? this.week().flatMap((d) => d.groups)
        : this.resultChapters().flatMap((c) => c.groups);
    return groups.flatMap((g) => g.sessions.map((s) => s.id));
  });
  protected readonly batchAllSelected = computed(() => {
    const ids = this.pickOrder();
    const selected = this.selectedIds();
    return ids.length > 0 && ids.every((id) => selected.has(id));
  });
  /** 篩選結果模式：篩出來共幾堂（底部列寫「篩選中 M 堂」） */
  protected readonly batchFilterTotal = computed(() =>
    this.mode() === 'results' ? this.displayedTotal() : null,
  );
  /** 清單沒列完（一次最多 FETCH_LIMIT 堂）：批次只做畫面上的，底部列請他縮短日期 */
  protected readonly batchListLimit = computed(() =>
    this.displayedTotal() > this.displayedSessions().length ? FETCH_LIMIT : null,
  );

  /**
   * 工具列「批次處理」：進批次模式。日檢視預設全勾；週與篩選結果可能上百堂，預設不勾、底部列有「全勾」
   *（12-05 計畫席：預覽再擋是最後一道，不是第一道）。批次模式中這顆是「已勾 N 堂」，按了開「要做什麼」
   */
  protected startBatch(): void {
    if (this.picking()) {
      if (this.selectedIds().size) this.sheetOpen.set(true);
      return;
    }
    this.picking.set(true);
    this.lastPicked = null;
    this.selectedIds.set(new Set(this.mode() === 'day' ? this.pickOrder() : []));
  }

  protected selectAllBatch(): void {
    this.selectedIds.set(new Set(this.pickOrder()));
  }

  protected chooseBatchAction(mode: BatchMode): void {
    this.batchMode.set(mode);
    this.openBatchForm();
  }

  /** 收起面板（✕、Esc、點外面）：留在批次模式 */
  protected onBatchSheetClosed(): void {
    this.sheetOpen.set(false);
  }

  protected cancelBatch(): void {
    this.picking.set(false);
    this.sheetOpen.set(false);
    this.batchMode.set(null);
    this.clearSelection();
  }

  /** 課表上勾一堂（含 Shift 範圍勾）：不在批次模式就進批次模式，只勾這堂 */
  protected toggleSelect(req: SchedulePickRequest): void {
    this.picking.set(true);
    const last = req.shiftKey ? this.lastPicked : null;
    this.selectedIds.set(pickRange(this.selectedIds(), this.pickOrder(), last, req.id));
    this.lastPicked = req.id;
  }

  /**
   * 手機長按一堂＝進批次、只勾那堂（之後 Shift 從那堂起算）；已勾的再長按不取消（長按不是切換）。
   * 回饋不靠震動：列上出現勾選框、底部列升起（12-04 計畫席）
   */
  protected onLongPress(id: string): void {
    if (!this.selectedIds().has(id)) this.toggleSelect({ id, shiftKey: false });
  }

  // ── Detail popup ───────────────────────────────────────────────────────
  protected openDetail(session: Session): void {
    this.dialogService.open(SessionDetailDialogComponent, {
      // 標題「課堂異動紀錄」在共用殼裡（#2290）。刻意**不**跟頁面層那顆「操作紀錄」按鈕同名 ——
      // 那顆開的是全部課堂的操作紀錄，這個只有這一堂，同名會把有意義的差異抹平（#448）
      width: 'var(--dlg-w-md)',
      showHeader: false,
      data: { session, loadingChanges: true, changes: [] },
      appendTo: this.overlayContainer ?? 'body',
    });
  }

  /**
   * 指定這堂課補的是哪一堂停課。可補清單由端點提供，**前端不再過濾一次** ——
   * 排除條件的載體越多越會漂移（見 `sessions.service.ts` 的 `MakeupCandidate`）。
   */
  /** 課塊上露出的動作（#2621 C-26）：跟 ⋯ 裡同一個動作，同一支方法 */
  protected onBlockAction(e: { key: BlockActionKey; session: Session }): void {
    if (e.key === 'makeup') this.openAddMakeup(e.session);
    else if (e.key === 'attendance') this.openAttendance(e.session);
    else this.openAssignSingle(e.session);
  }

  protected openMakeup(session: Session): void {
    const ref = this.dialogService.open(SessionMakeupDialogComponent, {
      width: 'var(--dlg-w-md)',
      showHeader: false,
      modal: true,
      appendTo: this.overlayContainer ?? 'body',
      data: { session },
    });
    ref?.onClose.subscribe((result?: string) => {
      if (result === 'refresh') this.loadSessions();
    });
  }

  protected openAttendance(session: Session): void {
    // 停課沒有出勤事件（選單已 disable）；這裡是防線，不讓對話框拿到空的 eventId
    if (!session.eventId) {
      this.messageService.add({
        severity: 'warn',
        summary: '無法開啟點名',
        detail: '這堂課沒有出勤事件，請重新整理後再試。',
      });
      return;
    }

    const ref = this.dialogService.open(AttendanceRosterPanelComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      closable: false,
      data: {
        eventId: session.eventId,
        className: session.className,
        eventDate: session.sessionDate,
        timeRange: `${session.startTime}–${session.endTime}`,
      },
      styleClass: 'session-dialog',
      appendTo: this.overlayContainer ?? 'body',
    });

    ref?.onClose.subscribe((result?: AttendanceDialogCloseResult) => {
      if (!result) {
        return;
      }

      this.sessions.update((sessions) =>
        sessions.map((item) =>
          item.id === session.id
            ? {
                ...item,
                attendanceTakenAt: result.takenAt,
                attendancePresentCount: result.presentCount,
                attendanceAbsentCount: result.absentCount,
                attendanceOnLeaveCount: result.onLeaveCount,
              }
            : item,
        ),
      );
    });
  }

  // ── Private ────────────────────────────────────────────────────────────
  /** 頁首那顆「已隱藏 N 堂停課」被按下 —— 把已停課加回狀態篩選 */
  protected onRevealCancelled(): void {
    if (this.selectedStatuses().includes('cancelled')) return;
    this.selectedStatuses.set([...this.selectedStatuses(), 'cancelled']);
    this.loadSessions();
  }

  private isDefaultStatuses(): boolean {
    const current = [...this.selectedStatuses()].sort().join(',');
    const def = [...ALL_SESSION_STATUSES].sort().join(',');
    return current === def;
  }

  private getEligibleTeachersForSession(session: Session): Staff[] {
    const campusTeachers = this.activeTeachers().filter((t) =>
      t.campusIds.includes(session.campusId),
    );
    const course = this.courses().find((c) => c.id === session.courseId);
    if (!course) return campusTeachers;
    return campusTeachers.filter((t) => t.subjectIds.includes(course.subjectId));
  }

  private loadFilters(): void {
    this.refData.loadCampuses();
    this.refData.loadTeachers();
    this.coursesService.list({ isActive: true, pageSize: 0 }).subscribe({
      next: (res) => this.courses.set(res.data),
    });
    this.classesService.list({ isActive: true, pageSize: 0 }).subscribe({
      next: (res) =>
        this.classes.set(
          res.data.map((c) => ({
            id: c.id,
            name: c.name,
            courseId: c.courseId,
            campusId: c.campusId,
          })),
        ),
    });
  }

  private loadStudents(): void {
    this.studentsService.list({ isActive: true, page: 1, pageSize: 100 }).subscribe({
      next: (firstPage) => {
        const totalPages = firstPage.meta.totalPages ?? 1;
        if (totalPages <= 1) {
          this.students.set(firstPage.data);
          return;
        }

        forkJoin(
          Array.from({ length: totalPages - 1 }, (_, index) =>
            this.studentsService.list({
              isActive: true,
              page: index + 2,
              pageSize: 100,
            }),
          ),
        ).subscribe({
          next: (otherPages) => {
            this.students.set([firstPage.data, ...otherPages.map((page) => page.data)].flat());
          },
          error: () => {
            this.students.set(firstPage.data);
          },
        });
      },
      error: () => {
        this.students.set([]);
      },
    });
  }

  /** 內容換成 `target` 那天：`day` 與 `sessions` 同一輪一起動 */
  private commitDay(target: Date): void {
    this.day.set(target);
    this.pendingDay.set(target);
  }

  /** `quiet`＝自動／手動重讀：不清成讀取中、不離開批次、失敗時留著舊資料（「資料舊了」那行在講） */
  protected loadSessions(quiet = false): void {
    // 切日時 `day` 要等資料回來才換；這一輪查的是使用者點的那天
    const target = this.pendingDay();
    // 批次只做眼前清單上的課：清單一換（換天、換週、篩選、換分校）就離開批次，不帶著看不見的勾
    if (!quiet && this.picking()) this.cancelBatch();
    const mode = this.mode();
    const range =
      mode === 'day'
        ? [target, target]
        : mode === 'week'
          ? [
              startOfWeek(target, { weekStartsOn: 1 }),
              addDays(startOfWeek(target, { weekStartsOn: 1 }), 6),
            ]
          : this.listDateRange();
    this.now.set(new Date());
    if (mode !== 'results') this.checkSunday(target);
    const rawIds = this.selectedTeacherIds();
    const realTeacherIds = rawIds.filter((id) => id !== '__unassigned__');
    const hasUnassigned = rawIds.includes('__unassigned__');
    const dateFrom = range[0] ? format(range[0], 'yyyy-MM-dd') : undefined;
    const dateTo = range[1]
      ? format(range[1], 'yyyy-MM-dd')
      : range[0]
        ? format(range[0], 'yyyy-MM-dd')
        : undefined;

    // When student filter is active, restrict API query to that student's enrolled classes.
    // Without this, pagination means only a fraction of matching sessions would be visible.
    let effectiveClassIds: string[] | undefined;
    if (this.selectedStudentIds().length > 0) {
      const studentClassIds = [...this.studentEnrolledClassIds()];
      if (studentClassIds.length === 0) {
        // Student has no matching enrollments — nothing to show
        this.commitDay(target);
        this.sessions.set([]);
        this.totalSessions.set(0);
        this.loading.set(false);
        return;
      }
      const explicitClassIds = this.selectedClassIds();
      if (explicitClassIds.length > 0) {
        const studentSet = new Set(studentClassIds);
        effectiveClassIds = explicitClassIds.filter((id) => studentSet.has(id));
        if (effectiveClassIds.length === 0) {
          this.commitDay(target);
          this.sessions.set([]);
          this.totalSessions.set(0);
          this.loading.set(false);
          return;
        }
      } else {
        effectiveClassIds = studentClassIds;
      }
    } else {
      effectiveClassIds = this.selectedClassIds().length > 0 ? this.selectedClassIds() : undefined;
    }

    const listParams: SessionQueryParams = {
      from: dateFrom,
      to: dateTo,
      campusIds: this.selectedCampusIds().length > 0 ? this.selectedCampusIds() : undefined,
      courseIds: this.selectedCourseIds().length > 0 ? this.selectedCourseIds() : undefined,
      teacherIds: realTeacherIds.length > 0 ? realTeacherIds : undefined,
      classIds: effectiveClassIds,
      assignmentStatus: hasUnassigned ? 'unassigned' : undefined,
      attendanceTaken: this.attendanceTakenFilter(),
      endedOnly: this.endedOnlyFilter(),
      statuses: this.selectedStatuses().length > 0 ? this.selectedStatuses() : undefined,
      page: 1,
      pageSize: FETCH_LIMIT,
    };

    if (mode === 'day' && !this.isWide()) this.loadStrip(listParams, target, quiet);
    if (!quiet) {
      this.loading.set(true);
      this.loadFailed.set(false);
    }
    // 換了範圍就丟掉還沒回的舊請求，免得舊範圍的回應蓋掉新的
    this.loadSub?.unsubscribe();
    // 一支請求拿齊（#950）：出勤摘要、eventId、被狀態篩選藏起來的停課數（#640）
    // 都跟著 `/api/sessions` 回來。原本是 sessions → attendance/sessions →
    // sessions?statuses=cancelled 三段依序請求。
    this.loadSub = this.live.track(this.sessionsService.list(listParams)).subscribe({
      next: (res) => {
        this.commitDay(target);
        this.loadFailed.set(false);
        this.sessions.set(res.data);
        if (this.pendingStep) this.contentMotion.set(stepMotion(this.pendingStep));
        this.pendingStep = null;
        this.totalSessions.set(res.meta.total);
        this.monthUnassignedCount.set(res.meta.monthUnassignedCount);
        this.todayPendingAttendanceCount.set(res.meta.todayPendingAttendanceCount);
        this.hiddenCancelledCount.set(res.meta.hiddenCancelledCount);
        this.loading.set(false);
        this.loadedOnce.set(true);
      },
      error: () => {
        this.pendingStep = null;
        this.pendingDay.set(this.day());
        this.loading.set(false);
        // **不再發 toast** —— 主體現在有常駐的失敗狀態（照 /admin/payments，#788）
        // 安靜重讀失敗＝留著舊資料，不換成失敗頁；從沒讀成功過才算
        if (!quiet || !this.loadedOnce()) this.loadFailed.set(true);
      },
    });
  }

  private refreshStudentEnrolledClassIds(studentIds: string[], onComplete?: () => void): void {
    if (studentIds.length === 0) {
      this.studentEnrolledClassIds.set(new Set());
      this.studentFilteredEnrollments.set([]);
      onComplete?.();
      return;
    }

    forkJoin(studentIds.map((studentId) => this.loadAllStudentEnrollments(studentId))).subscribe({
      next: (results) => {
        const enrollments = results
          .flat()
          .filter((item) => isAttendanceStudentEnrollmentStatus(item.status));
        const campusIds = this.selectedCampusIds();
        const classIds = new Set(
          enrollments
            .filter(
              (item) =>
                campusIds.length === 0 || !item.campusId || campusIds.includes(item.campusId),
            )
            .map((item) => item.classId),
        );
        this.studentFilteredEnrollments.set(enrollments);
        this.studentEnrolledClassIds.set(classIds);
        onComplete?.();
      },
      error: () => {
        this.studentFilteredEnrollments.set([]);
        this.studentEnrolledClassIds.set(new Set());
        onComplete?.();
      },
    });
  }

  private loadAllStudentEnrollments(studentId: string) {
    return this.enrollmentsService.list({ studentId, page: 1, pageSize: 100 }).pipe(
      switchMap((firstPage) => {
        const totalPages = firstPage.meta.totalPages ?? 1;
        if (totalPages <= 1) {
          return of(firstPage.data);
        }

        return forkJoin(
          Array.from({ length: totalPages - 1 }, (_, index) =>
            this.enrollmentsService.list({
              studentId,
              page: index + 2,
              pageSize: 100,
            }),
          ),
        ).pipe(
          map((otherPages) => [firstPage.data, ...otherPages.map((page) => page.data)].flat()),
          catchError(() => of(firstPage.data)),
        );
      }),
    );
  }

  private hasMatchingStudentEnrollment(
    session: Session,
    enrollments: ReadonlyArray<Enrollment>,
  ): boolean {
    return enrollments.some((enrollment) => {
      if (enrollment.classId !== session.classId) {
        return false;
      }

      if (enrollment.campusId && enrollment.campusId !== session.campusId) {
        return false;
      }

      return isDateWithinRange(
        session.sessionDate,
        enrollment.effectiveFrom,
        enrollment.effectiveTo,
      );
    });
  }
}

function isDateWithinRange(date: string, start: string, end: string | null): boolean {
  return date >= start && (end === null || date <= end);
}

function isAttendanceStudentEnrollmentStatus(status: Enrollment['status']): boolean {
  return status === 'active' || status === 'suspended' || status === 'withdrawal';
}

/** `yyyy-MM-dd` → `M/d`（確認框與 toast 用，同停課對話框以外的全站寫法） */
function monthDay(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}
