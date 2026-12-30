import {
  Directive,
  ElementRef,
  Injector,
  OnInit,
  computed,
  inject,
  signal,
  untracked,
  viewChild,
  type Signal,
} from '@angular/core';
import { Location } from '@angular/common';
import { ActivatedRoute, Router, type Params } from '@angular/router';
import { format, isSameDay, parseISO } from 'date-fns';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { catchError, forkJoin, map, of, switchMap, type Subscription } from 'rxjs';
import { MessageService, type MenuItem } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';

import { LIVE_REFRESH_STAFF_MS, liveRefresh } from '@core/live-refresh';
import { CampusContextService, type CampusUse } from '@core/campus-context.service';
import type { TabLifecycle } from '@core/tab-reuse.strategy';
import { ClassesService } from '@core/classes.service';
import { CoursesService, courseFilterLabel, type Course } from '@core/courses.service';
import { EnrollmentsService, type Enrollment } from '@core/enrollments.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SessionsService, type Session, type SessionQueryParams } from '@core/sessions.service';
import type { Staff } from '@core/staff.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { StudentsService, type Student } from '@core/students.service';
import { SystemClockService, taipeiWallClock } from '@core/system-clock.service';
import {
  SessionAdvancedFiltersDialogComponent,
  type SessionAdvancedFiltersDialogData,
  type SessionAdvancedFiltersDialogResult,
} from '@shared/components/session-advanced-filters-dialog/session-advanced-filters-dialog.component';
import { AttendanceRosterPanelComponent } from '@shared/components/attendance-roster-panel/attendance-roster-panel.component';
import {
  AuditLogDialogComponent,
  type AuditLogDialogData,
} from '@shared/components/audit-log-dialog/audit-log-dialog.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import { EMPTY_CONDITIONS } from '@shared/components/session-conditions/session-conditions.component';
import { hasSessionEnded, hasSessionStarted } from '@shared/utils/session-time.util';
import { operationErrorMessage } from '@shared/utils/api-error.util';

import { SessionCancelDialogComponent } from './dialogs/session-cancel-dialog/session-cancel-dialog.component';
import { SessionDeleteDialogComponent } from './dialogs/session-delete-dialog/session-delete-dialog.component';
import { SessionDetailDialogComponent } from './dialogs/session-detail-dialog/session-detail-dialog.component';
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
  ALL_SESSION_STATUSES,
  DEFAULT_STATUSES,
  statusesAreFiltering,
} from './components/session-filters/session-filters.component';
import type { BatchMode } from './components/session-batch/session-batch.component';
import type {
  ScheduleMenuRequest,
  SchedulePickRequest,
} from './components/schedule-gantt/schedule-gantt.component';
import type { TickerBatchPick } from './components/schedule-changes-ticker/schedule-changes-ticker.component';
import { pickRange, type BlockActionKey } from './schedule-day.util';
import { SessionsActionsService, backfillFailedText } from './services/sessions-actions.service';

interface AttendanceDialogCloseResult {
  readonly eventId: string;
  readonly takenAt: string;
  readonly presentCount: number;
  readonly absentCount: number;
  readonly onLeaveCount: number;
}

/** 這次取數要查哪段日期，以及各頁自己在取數前後要做的事（換天、換週的提交） */
export interface ScheduleLoadPlan {
  readonly from: Date | undefined;
  readonly to: Date | undefined;
  readonly onParams?: (params: SessionQueryParams) => void;
  readonly onSuccess?: () => void;
  readonly onError?: () => void;
}

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];
// ponytail: 甘特、週總覽與篩選結果都不分頁，一次最多 500 堂（一天、一週、一班整期、一個月的未指派都遠低於此）；
// 超過時色面照實寫總數、清單只畫前 500 —— 真的撞到再改成依日期分段取。
export const FETCH_LIMIT = 500;

/** 桌機版面（`wide` ≥ 861px，跟 Tailwind 的 `wide:` 同一條線）；沒有 matchMedia 的環境（測試）當桌機 */
export const WIDE_QUERY = '(min-width: 861px)';

/**
 * 篩選在網址上的鍵（課表 ↔ 週總覽來回帶著走，12-05）。分校不在這裡 —— 它跟頂欄走（CampusContextService）。
 * 狀態只在不是預設（全部）時才寫。
 */
const FILTER_KEYS = {
  courses: 'courses',
  teachers: 'teachers',
  classes: 'classes',
  students: 'students',
  statuses: 'statuses',
} as const;

/**
 * 課表（單日，`SessionsPage`）與週總覽（`SessionsWeekPage`）共用的那一半：篩選、取數、批次處理、
 * 單堂的 ⋯ 與它開的對話框、「全部異動」抽屜。兩頁只差查哪段日期與怎麼畫（12-05 週總覽獨立成頁）。
 */
@Directive()
export abstract class ScheduleBoard implements OnInit, TabLifecycle {
  protected readonly refData = inject(ReferenceDataService);
  protected readonly classesService = inject(ClassesService);
  protected readonly coursesService = inject(CoursesService);
  protected readonly enrollmentsService = inject(EnrollmentsService);
  protected readonly sessionsService = inject(SessionsService);
  protected readonly sessionsActionsService = inject(SessionsActionsService);
  protected readonly messageService = inject(MessageService);
  protected readonly overlayContainerService = inject(OverlayContainerService);
  protected readonly dialogService = inject(DialogService);
  protected readonly studentsService = inject(StudentsService);
  protected readonly clock = inject(SystemClockService);
  protected readonly route = inject(ActivatedRoute);
  protected readonly router = inject(Router);
  protected readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly injector = inject(Injector);
  protected readonly location = inject(Location);

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  // ── 各頁自己決定的 ──────────────────────────────────────────────────────
  /** 這次取數的日期範圍與提交動作 */
  protected abstract loadPlan(): ScheduleLoadPlan;
  /** 畫面上由上而下的順序：全勾與 Shift 範圍勾用 */
  protected abstract readonly pickOrder: Signal<readonly string[]>;
  /** 加開補課之後：去看補課那天 */
  protected abstract showDay(date: Date): void;
  /** 進批次模式時預設全勾嗎（單日是；週與篩選結果可能上百堂，預設不勾） */
  protected batchStartsAll(): boolean {
    return false;
  }
  /** 篩選對話框帶進去的日期區間（只有篩選結果模式有） */
  protected filterDateRange(): { from: string | null; to: string | null } {
    return { from: null, to: null };
  }
  /** 篩選對話框選了（或清掉）日期區間 */
  protected abstract applyFilterDateRange(from: string | null, to: string | null): void;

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
  /** 「現在」：每次取數時更新一次（上課中、現在線用）；不掛計時器 */
  protected readonly now = signal(this.taipeiNow());

  /**
   * 每 30 秒安靜重讀目前範圍。批次模式中不自動重讀、倒數顯示「—」：
   * 清單一換就會離開批次、勾選被清掉（12-05 計畫席）
   */
  protected readonly live = liveRefresh(
    LIVE_REFRESH_STAFF_MS,
    () => {
      if (!this.picking()) this.loadSessions(true);
    },
    () => this.picking() || !this.tabActive,
  );
  /** 底部列分頁常駐（#3192，管理端課表）：被收進快取時 false，自動重讀不打 */
  private tabActive = true;
  private readonly campus: CampusUse;
  private loadSub?: Subscription;

  // Filter options — campuses & teachers come from shared cache
  protected readonly campuses = computed(() => this.refData.campuses());
  protected readonly courses = signal<Course[]>([]);
  protected readonly staff = computed(() => this.refData.teachers());
  protected readonly classes = signal<
    Array<{ id: string; name: string; courseId: string; campusId: string }>
  >([]);

  private readonly sessionMenuRef = viewChild<PopupMenuComponent>('sessionMenu');

  // ── Filter state ───────────────────────────────────────────────────────
  /**
   * 分校跟頂欄走（#1138 H2，CampusContextService）：頁內不再有分校下拉。`[]`＝全部分校。
   * 以前預設是第一間分校；現在是上次在頂欄選的那間，沒選過就是全部。
   */
  protected readonly campusCtx = inject(CampusContextService);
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
  /** 預設**顯示停課**（#1174 Q2：停課是課表的一部分，虛線課塊）；⋯ 一鍵隱藏 */
  protected readonly selectedStatuses = signal<string[]>([...ALL_SESSION_STATUSES]);
  protected readonly totalSessions = signal(0);
  protected readonly students = signal<Student[]>([]);
  protected readonly studentEnrolledClassIds = signal<Set<string>>(new Set());
  protected readonly studentFilteredEnrollments = signal<Enrollment[]>([]);

  /**
   * 有沒有點名過——從別頁（目前是儀表板的未點名卡）連過來時帶的篩選。
   * `undefined` 是「沒有這個篩選」，不是「false」。
   */
  protected readonly attendanceTakenFilter = signal<boolean | undefined>(undefined);

  /**
   * 只篩「已經上完」的課堂——配 `attendanceTakenFilter() === false` 一次表達
   * 「沒點名而且已經上完」，落地頁看到的堂數才對得上儀表板卡片的數字。
   */
  protected readonly endedOnlyFilter = signal(false);

  protected readonly activeTeachers = computed(() =>
    this.staff().filter((s) => s.roles.includes('teacher')),
  );

  protected readonly activeFilterCount = computed(() => {
    let count = 0;
    if (this.selectedCourseIds().length > 0) count++;
    if (this.selectedTeacherIds().length > 0) count++;
    if (this.selectedClassIds().length > 0) count++;
    if (this.selectedStudentIds().length > 0) count++;
    // 判準是「有沒有在濾」而不是「跟預設一不一樣」——見 shared/utils/session-status.ts（#640）
    if (statusesAreFiltering(this.selectedStatuses())) count++;
    return count;
  });

  protected readonly hasActiveFilters = computed(
    () =>
      this.selectedCourseIds().length > 0 ||
      this.selectedTeacherIds().length > 0 ||
      this.selectedClassIds().length > 0 ||
      this.selectedStudentIds().length > 0 ||
      // **刻意是「跟預設一不一樣」**：這個 signal 控的是「清除篩選」，清除的目標就是回到預設
      !this.isDefaultStatuses(),
  );

  /** 目前狀態篩選正在隱藏幾堂已停課（#640）。0 = 沒有東西被隱藏 */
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

  /** 狀態篩選目前有沒有包含停課（空陣列＝全部） */
  protected readonly showsCancelled = computed(() => {
    const st = this.selectedStatuses();
    return st.length === 0 || st.includes('cancelled');
  });

  /** 篩選寫成網址 query（課表 ↔ 週總覽的連結帶著走）；沒有的鍵是 `null`，`merge` 時會被拿掉 */
  protected readonly filterQuery = computed<Params>(() => {
    const join = (ids: readonly string[]) => (ids.length ? ids.join(',') : null);
    return {
      [FILTER_KEYS.courses]: join(this.selectedCourseIds()),
      [FILTER_KEYS.teachers]: join(this.selectedTeacherIds()),
      [FILTER_KEYS.classes]: join(this.selectedClassIds()),
      [FILTER_KEYS.students]: join(this.selectedStudentIds()),
      [FILTER_KEYS.statuses]: this.isDefaultStatuses() ? null : this.selectedStatuses().join(','),
    };
  });

  /** 網址帶來的篩選（另一頁的連結）：有學生篩選時先查他的班，查完再讀 */
  private applyFilterQuery(params: Params): void {
    const list = (key: string): string[] | null =>
      typeof params[key] === 'string' ? (params[key] as string).split(',').filter(Boolean) : null;
    const courses = list(FILTER_KEYS.courses);
    const teachers = list(FILTER_KEYS.teachers);
    const classes = list(FILTER_KEYS.classes);
    const students = list(FILTER_KEYS.students);
    const statuses = list(FILTER_KEYS.statuses);
    if (courses) this.selectedCourseIds.set(courses);
    if (teachers) this.selectedTeacherIds.set(teachers);
    if (classes) this.selectedClassIds.set(classes);
    if (statuses) this.selectedStatuses.set(statuses);
    if (students?.length) {
      this.selectedStudentIds.set(students);
      this.refreshStudentEnrolledClassIds(students, () => this.loadSessions());
    }
  }

  // ── Selection state ────────────────────────────────────────────────────
  protected readonly selectedIds = signal<Set<string>>(new Set());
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
        // 停課堂不能點名（API 409，#3229）；`eventId === null` 是還沒有出勤事件可點（#123）
        disabled:
          s.sessionDate > this.clock.todayTaipei() ||
          s.eventId === null ||
          s.status === 'cancelled',
        command: () => this.openAttendance(s),
      },
    ];
    const edits: MenuItem[] = [];
    // 隨堂點名一點就變 completed；還沒下課的照樣能調（#3238）
    const ended = hasSessionEnded(
      { date: s.sessionDate, startTime: s.startTime, endTime: s.endTime },
      this.taipeiNow(),
    );
    if (s.status === 'scheduled' || (s.status === 'completed' && !ended)) {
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
    // #3481：排錯了就刪（不通知、帳單不變）；開始上課後只能停課。能不能刪由伺服器在視窗裡說
    if (
      s.status === 'cancelled' ||
      (s.status === 'scheduled' &&
        !hasSessionStarted(
          { date: s.sessionDate, startTime: s.startTime, endTime: s.endTime },
          this.taipeiNow(),
        ))
    ) {
      items.push({
        label: '刪除這堂',
        icon: 'pi pi-trash',
        danger: true,
        command: () => this.openDeleteDialog(s),
      });
    }
    return items;
  });

  protected onMenuRequested(request: ScheduleMenuRequest): void {
    this.contextSession.set(request.session);
    this.sessionMenuRef()?.toggle(request.event);
  }

  // ── 「全部異動」抽屜（#changes，A6） ─────────────────────────────────────
  /**
   * 開關**只由網址的 fragment 決定**（`#changes`）：分享連結、重新整理、返回鍵都自然成立，
   * 頁面自己不另存一份「開著沒」。從頁內點入口是 push 一筆歷史，所以返回鍵＝關閉；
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
    this.openChangesDrawer();
  }

  protected openChangesDrawer(): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      fragment: 'changes',
      queryParamsHandling: 'preserve',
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
    this.campus = this.campusCtx.use();
    this.watchChangesFragment();
    // 第一次（ngOnInit 之後的第一輪變更偵測）就是初次載入；之後是頂欄換了分校
    let first = true;
    // 讀 campus.id 不讀 campusCtx.id：常駐離開期間停在原值，不在背後當成換分校（#3196）
    toObservable(this.campus.id)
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
    this.applyFilterQuery(this.route.snapshot.queryParams);
    this.loadFilters();
    this.loadStudents();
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
          time: '已停課、撞堂或已上完點過名的課堂已略過',
          move: '已停課、撞堂、日期沒變或已上完點過名的課堂已略過',
          sub: '已停課、未指派或撞堂的課堂已略過',
        };
        const skipReason = skipReasonMap[result.mode] ?? '條件不符';
        const detail =
          result.skipped > 0
            ? `已${label} ${result.updated} 堂，略過 ${result.skipped} 堂（${skipReason}）`
            : `已${label} ${result.updated} 堂`;
        const missed = backfillFailedText(result.attendanceBackfillFailed);
        this.messageService.add({
          severity: missed ? 'warn' : 'success',
          summary: '批次操作完成',
          detail: missed ? `${detail}。${missed}` : detail,
          ...(missed ? { life: 10000 } : {}),
        });
      }
    });
  }

  /** 「篩選」（12-04：桌機手機同一個入口、同一支對話框） */
  protected openAdvancedFiltersDialog(): void {
    const data: SessionAdvancedFiltersDialogData = {
      campusIds: this.selectedCampusIds(),
      courses: this.courses().map((c) => ({ ...c, name: courseFilterLabel(c) })),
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
      this.selectedCourseIds.set(result.courseIds);
      this.selectedTeacherIds.set(result.teacherIds);
      this.selectedClassIds.set(result.classIds);
      this.selectedStatuses.set(result.statuses);
      this.selectedStudentIds.set(result.studentIds);
      // 在篩選都設好之後：週總覽選了日期區間是帶著篩選去課表的篩選結果
      this.applyFilterDateRange(result.from, result.to);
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
      this.showDay(parseISO(result.date));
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
          // #2621 C-08：停課那堂有「加開補課」（課塊上的鈕，#2651 統一名稱）
          detail: '要補這一堂，按停課那堂的「加開補課」。',
          life: 6000,
        });
      }
    });
  }

  /** #3481 刪除一堂（排錯了）：視窗先問伺服器能不能刪 */
  protected openDeleteDialog(session: Session): void {
    const ref = this.dialogService.open(SessionDeleteDialogComponent, {
      width: 'var(--dlg-w-md)',
      showHeader: false,
      data: { session },
      appendTo: this.overlayContainer ?? 'body',
    });
    ref?.onClose.subscribe((result?: { result: string }) => {
      if (result?.result !== 'refresh') return;
      this.loadSessions();
      this.messageService.add({ severity: 'success', summary: '已刪除這堂。' });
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
      next: (result) => {
        this.loadSessions();
        const missed = backfillFailedText(result.attendanceBackfillFailed);
        const which = `${session.className} ${monthDay(session.sessionDate)} ${session.startTime}`;
        this.messageService.add({
          severity: missed ? 'warn' : 'success',
          summary: '已恢復上課',
          detail: missed ? `${which}：${missed}` : which,
          ...(missed ? { life: 10000 } : {}),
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

  /** 預設顯示停課；這顆把停課收起來（收起後出現「已隱藏 N 堂停課 · 點此顯示」） */
  protected hideCancelled(): void {
    this.selectedStatuses.set([...DEFAULT_STATUSES]);
    this.loadSessions();
  }

  /** 「已隱藏 N 堂停課」被按下 —— 把已停課加回狀態篩選 */
  protected onRevealCancelled(): void {
    if (this.selectedStatuses().includes('cancelled')) return;
    this.selectedStatuses.set([...this.selectedStatuses(), 'cancelled']);
    this.loadSessions();
  }

  protected weekdayLabel(d: Date | string): string {
    return WEEKDAY[(typeof d === 'string' ? parseISO(d) : d).getDay()];
  }

  /**
   * 台灣牆上時間的「現在」（R34，#3371），拿來跟課堂的日期與時分比。
   * untracked：時鐘每秒跳一次，選單等 computed 不跟著每秒重算
   */
  protected taipeiNow(): Date {
    return taipeiWallClock(untracked(this.clock.nowEpochMs));
  }

  protected isTodayDate(d: Date): boolean {
    return isSameDay(d, this.now());
  }

  // ── 批次處理（12-05 擁有者：勾課就在眼前的清單上）：批次處理 → 勾 → 要做什麼 → 該動作的表單 ──
  /** 上一次單堂勾的那堂（Shift 範圍勾的起點） */
  private lastPicked: string | null = null;
  /** 批次模式：每堂出勾選框（手機也出）、底部列浮出 */
  protected readonly picking = signal(false);
  /** 「要做什麼」面板 */
  protected readonly sheetOpen = signal(false);
  protected readonly batchMode = signal<BatchMode | null>(null);

  protected readonly batchAllSelected = computed(() => {
    const ids = this.pickOrder();
    const selected = this.selectedIds();
    return ids.length > 0 && ids.every((id) => selected.has(id));
  });
  /** 清單沒列完（一次最多 FETCH_LIMIT 堂）：批次只做畫面上的，底部列請他縮短日期 */
  protected readonly batchListLimit = computed(() =>
    this.displayedTotal() > this.displayedSessions().length ? FETCH_LIMIT : null,
  );

  /**
   * 工具列「批次處理」：進批次模式（預設勾不勾見 `batchStartsAll`；預覽再擋是最後一道，不是第一道）。
   * 批次模式中這顆是「已勾 N 堂」，按了開「要做什麼」
   */
  protected startBatch(): void {
    if (this.picking()) {
      if (this.selectedIds().size) this.sheetOpen.set(true);
      return;
    }
    this.picking.set(true);
    this.lastPicked = null;
    this.selectedIds.set(new Set(this.batchStartsAll() ? this.pickOrder() : []));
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
   */
  protected onLongPress(id: string): void {
    if (!this.selectedIds().has(id)) this.toggleSelect({ id, shiftKey: false });
  }

  // ── Detail popup ───────────────────────────────────────────────────────
  protected openDetail(session: Session): void {
    this.dialogService.open(SessionDetailDialogComponent, {
      // 刻意**不**跟頁面層那顆「操作紀錄」按鈕同名（#448）
      width: 'var(--dlg-w-md)',
      showHeader: false,
      data: { session, loadingChanges: true, changes: [] },
      appendTo: this.overlayContainer ?? 'body',
    });
  }

  /** 課塊上露出的動作（#2621 C-26）：跟 ⋯ 裡同一個動作，同一支方法 */
  protected onBlockAction(e: { key: BlockActionKey; session: Session }): void {
    if (e.key === 'makeup') this.openAddMakeup(e.session);
    else if (e.key === 'attendance') this.openAttendance(e.session);
    else this.openAssignSingle(e.session);
  }

  /**
   * 指定這堂課補的是哪一堂停課。可補清單由端點提供，**前端不再過濾一次** ——
   * 排除條件的載體越多越會漂移（見 `sessions.service.ts` 的 `MakeupCandidate`）。
   */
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
        canMakeUp: true,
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
    // 停用的課程也列：底下的班可能還在上，代課老師也要照科目篩（#3463）
    this.coursesService.list({ pageSize: 0 }).subscribe({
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

  /** 底部列分頁常駐（#3192）：離開時停自動重讀、放掉分校計數 */
  onTabPause(): void {
    this.tabActive = false;
    this.campus.pause();
  }

  /** 回來：同自動重讀那條安靜重讀（批次勾選中不動，免得勾選被清掉） */
  onTabResume(): void {
    this.tabActive = true;
    // 離開期間真的換了分校：交給分校訂閱走換分校那條
    if (!this.campus.resume() && !this.picking()) this.loadSessions(true);
  }

  /** `quiet`＝自動／手動重讀：不清成讀取中、不離開批次、失敗時留著舊資料（「資料舊了」那行在講） */
  protected loadSessions(quiet = false): void {
    // 批次只做眼前清單上的課：清單一換（換天、換週、篩選、換分校）就離開批次，不帶著看不見的勾
    if (!quiet && this.picking()) this.cancelBatch();
    const plan = this.loadPlan();
    this.now.set(this.taipeiNow());
    const rawIds = this.selectedTeacherIds();
    const realTeacherIds = rawIds.filter((id) => id !== '__unassigned__');
    const hasUnassigned = rawIds.includes('__unassigned__');
    const iso = (d: Date | undefined) => (d ? format(d, 'yyyy-MM-dd') : undefined);
    const dateFrom = iso(plan.from);
    const dateTo = iso(plan.to ?? plan.from);

    // 有學生篩選時，查詢只限他報名的班（不然一次最多 FETCH_LIMIT 堂，看得到的只是一部分）
    let effectiveClassIds: string[] | undefined;
    if (this.selectedStudentIds().length > 0) {
      const studentClassIds = [...this.studentEnrolledClassIds()];
      const explicitClassIds = this.selectedClassIds();
      const studentSet = new Set(studentClassIds);
      effectiveClassIds =
        explicitClassIds.length > 0
          ? explicitClassIds.filter((id) => studentSet.has(id))
          : studentClassIds;
      if (effectiveClassIds.length === 0) {
        // 學生沒有符合的班：什麼都不用查
        plan.onSuccess?.();
        this.sessions.set([]);
        this.totalSessions.set(0);
        this.loading.set(false);
        return;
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
    plan.onParams?.(listParams);

    if (!quiet) {
      this.loading.set(true);
      this.loadFailed.set(false);
    }
    // 換了範圍就丟掉還沒回的舊請求，免得舊範圍的回應蓋掉新的
    this.loadSub?.unsubscribe();
    // 一支請求拿齊（#950）：出勤摘要、eventId、被狀態篩選藏起來的停課數（#640）
    this.loadSub = this.live.track(this.sessionsService.list(listParams)).subscribe({
      next: (res) => {
        plan.onSuccess?.();
        this.loadFailed.set(false);
        this.sessions.set(res.data);
        this.totalSessions.set(res.meta.total);
        this.monthUnassignedCount.set(res.meta.monthUnassignedCount);
        this.todayPendingAttendanceCount.set(res.meta.todayPendingAttendanceCount);
        this.hiddenCancelledCount.set(res.meta.hiddenCancelledCount);
        this.loading.set(false);
        this.loadedOnce.set(true);
      },
      error: () => {
        plan.onError?.();
        this.loading.set(false);
        // **不再發 toast** —— 主體有常駐的失敗狀態（照 /admin/payments，#788）
        // 安靜重讀失敗＝留著舊資料，不換成失敗頁；從沒讀成功過才算
        if (!quiet || !this.loadedOnce()) this.loadFailed.set(true);
      },
    });
  }

  protected refreshStudentEnrolledClassIds(studentIds: string[], onComplete?: () => void): void {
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
