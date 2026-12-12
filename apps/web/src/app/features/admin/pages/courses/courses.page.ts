import { AuditLogButtonComponent } from '@shared/components/audit-log-button/audit-log-button.component';
import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { ReloadVeilComponent } from '@shared/components/reload-veil/reload-veil.component';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import {
  Component,
  DestroyRef,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { CampusContextService } from '@core/campus-context.service';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router, RouterModule } from '@angular/router';
import { AuthService } from '@core/auth.service';
import { format } from 'date-fns';

// PrimeNG
import { MessageService, MenuItem } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { ButtonModule } from 'primeng/button';
import { IconFieldModule } from 'primeng/iconfield';
import { InputIconModule } from 'primeng/inputicon';
import { InputTextModule } from 'primeng/inputtext';
import { SelectModule } from 'primeng/select';
import { MultiSelectModule } from 'primeng/multiselect';
import { DatePickerModule } from 'primeng/datepicker';
import { ToggleSwitchModule } from 'primeng/toggleswitch';
import { FilterPanelComponent } from '@shared/components/filter-panel/filter-panel.component';
import {
  ActiveFiltersComponent,
  type ActiveFilter,
} from '@shared/components/active-filters/active-filters.component';
import { TooltipModule } from 'primeng/tooltip';

import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { CampusScopeLineComponent } from '@shared/components/campus-scope-line/campus-scope-line.component';

import { CourseFormDialogComponent, saveErrorText } from './course-form-dialog.component';
import { ClassFormDialogComponent } from './class-form-dialog/class-form-dialog.component';
import { ClassRowComponent } from './class-row/class-row.component';
import { GenerateSessionsDialogComponent } from './generate-sessions-dialog/generate-sessions-dialog.component';
// SessionListDialogComponent removed — replaced by sessions list view
import { DeactivateClassDialogComponent } from './deactivate-class-dialog/deactivate-class-dialog.component';

// Services
import { ClassesService, Class, Schedule } from '@core/classes.service';
import { CoursesService, Course } from '@core/courses.service';
import { EMPTY, Subject as RxSubject, catchError, debounceTime, skip, switchMap } from 'rxjs';
import { ReferenceDataService } from '@core/reference-data.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { SessionsService } from '@core/sessions.service';
import { BrowserStateService } from '@core/browser-state.service';

// Shared
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { AuditLogDialogComponent } from '@shared/components/audit-log-dialog/audit-log-dialog.component';
import { ConfirmDialogComponent } from '@shared/components/confirm-dialog/confirm-dialog.component';
import {
  classCountSuffix,
  formCampus,
  interventionReason,
  interventionSentence,
  isEnded,
  isOpen,
} from './courses.util';
import { SystemClockService } from '@core/system-clock.service';
import { ChapterHeadComponent } from '@shared/components/chapter-head/chapter-head.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import type { ConfirmDialogData } from '@shared/components/confirm-dialog/confirm-dialog.component';
import type { RouteObj } from '@core/smart-enums/routes-catalog';
import { CoursesFilterStateService } from './courses-filter-state.service';
import { dialogStepsActive } from '@shared/components/dialog-steps/dialog-steps.component';
import { LIST_PAGE_SIZE } from '@shared/utils/list-page-size';
import { PagerComponent } from '@shared/components/pager/pager.component';
import {
  PageActionsComponent,
  type PageAction,
} from '@shared/components/page-actions/page-actions.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { StatusPillComponent } from '../../../../shared/components/status/status-pill/status-pill.component';

interface CourseGroup {
  course: Course;
  classes: Class[];
}

/** 依科目分章（#1314 C1）：連續同科目的課程歸一章（後端先依科目排序） */
interface CourseChapter {
  subjectId: string;
  subjectName: string;
  /** 章名旁的「N 門」；算不出可信的數字時是 null（不顯示） */
  tally: number | null;
  groups: CourseGroup[];
}

@Component({
  selector: 'app-courses',
  standalone: true,
  imports: [
    StatusPillComponent,
    AuditLogButtonComponent,
    TextSwapDirective,
    SkeletonComponent,
    ReloadVeilComponent,
    ChapterHeadComponent,
    PageActionsComponent,
    ClassRowComponent,
    CommonModule,
    FormsModule,
    ButtonModule,
    PopupMenuComponent,
    IconFieldModule,
    InputIconModule,
    InputTextModule,
    SelectModule,
    MultiSelectModule,
    DatePickerModule,
    ToggleSwitchModule,
    FilterPanelComponent,
    ActiveFiltersComponent,
    PagerComponent,
    TooltipModule,
    RouterModule,
    EmptyStateComponent,
    LoadFailedComponent,
    PageOpenComponent,
    CampusScopeLineComponent,
  ],
  providers: [DialogService],
  templateUrl: './courses.page.html',
})
export class CoursesPage implements OnInit {
  /** 這一頁的主要行動。**寫成 readonly property 不是模板裡的物件字面量** ——
   *  字面量每輪變更偵測都會產生新物件，讓 signal input 每次都判定為「變了」。 */
  protected readonly primaryAction: PageAction = { label: '新增課程', icon: 'pi pi-plus' };

  readonly page = input.required<RouteObj>();
  /** 全站搜尋點課程帶過來的 `?search=<課程名>`（易用性第 7 線④）：蓋掉上次留下的搜尋字 */
  readonly search = input<string | undefined>();

  /** 新增課程要 manage_courses（API 寫入門檻）；沒有就不放鈕，寫誰可以做 */
  protected readonly canManageCourses = inject(AuthService).hasPermission('manage_courses');
  private readonly dialogService = inject(DialogService);
  private readonly router = inject(Router);
  private readonly coursesService = inject(CoursesService);
  private readonly classesService = inject(ClassesService);
  private readonly refData = inject(ReferenceDataService);
  /** 看得到全部分校的人沒有分校＝機構還沒建分校（不是「沒被加到分校」） */
  protected readonly seesAllCampuses = inject(AuthService).hasPermission('all_campuses');
  private readonly sessionsService = inject(SessionsService);
  private readonly messageService = inject(MessageService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly browserStateService = inject(BrowserStateService);
  private readonly destroyRef = inject(DestroyRef);
  /** 重抓的資料平滑換上；增刪改造成的重抓帶 rows，那一列淡入或淡出（#1641 5b） */
  private readonly viewTransition = injectViewTransition();
  /** 這一輪課程重抓是增刪改造成的 —— 回應套上時列表帶名字、保留展開與勾選 */
  private reloadRows = false;
  private readonly filterState = inject(CoursesFilterStateService);

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  protected readonly isMobile = this.browserStateService.isMobile;

  // ---- Data ----
  protected readonly courses = signal<Course[]>([]);
  protected readonly classes = signal<Class[]>([]);
  protected readonly campuses = computed(() => this.refData.campuses());
  protected readonly subjects = computed(() => this.refData.subjects());
  protected readonly staff = computed(() => this.refData.teachers());
  protected readonly loading = signal(false);

  /**
   * 取數失敗。**跟「清單長度 0」是兩件事** —— 錯誤被吃掉之後兩者在狀態上相同，
   * 而畫面只看狀態，於是失敗被渲染成「尚未有資料」（#788）。
   */
  protected readonly loadFailed = signal(false);
  private readonly clock = inject(SystemClockService);
  /** 台北今天（`YYYY-MM-DD`）：已結束、開班中都拿它比（規格 ③，不用瀏覽器時區） */
  protected readonly today = computed(() => this.clock.todayTaipei());
  /** 班級讀到了沒、讀不到了沒（G2）：讀不到不能畫成「還沒有班」 */
  protected readonly classesLoaded = signal(false);
  protected readonly classesFailed = signal(false);
  /** 已結束的班讀不到（G3） */
  protected readonly historicalFailed = signal(false);
  /** A1 的 N：這間分校的課程數，不受篩選影響（有條件時另打一支拿） */
  protected readonly campusTotal = signal<number | null>(null);
  /** 這間分校的課程讀到過了沒（色面在讀到之前寫頁名，H1） */
  protected readonly coursesLoaded = signal(false);
  /** C2「只看這幾個班」：搜尋與篩選暫不套用，回來時原條件還在 */
  protected readonly attnOnly = signal(false);
  /** 分校清單：讀不到（G4）與讀到空的（V5）分開 */
  protected readonly campusesFailed = this.refData.campusesFailed;
  protected readonly subjectsFailed = this.refData.subjectsFailed;
  protected readonly teachersFailed = this.refData.teachersFailed;
  protected readonly campusesEmpty = computed(
    () =>
      this.refData.campusesLoaded() &&
      !this.refData.campusesFailed() &&
      this.campuses().length === 0,
  );
  /** 新增課程能不能出現（B6）：分校清單讀到、頂欄有分校 */
  protected readonly canCreateCourse = computed(
    () =>
      this.refData.campusesLoaded() &&
      !this.refData.campusesFailed() &&
      formCampus(this.selectedCampusId(), this.campuses()).kind === 'locked',
  );
  protected readonly showHistorical = signal(false);
  protected readonly historicalDateFrom = signal<Date | null>(null);
  protected readonly historicalDateTo = signal<Date | null>(null);
  protected readonly historicalClasses = signal<Class[]>([]);
  protected readonly loadingHistorical = signal(false);

  protected readonly classActionMenuItems = signal<MenuItem[]>([]);
  protected readonly courseActionMenuItems = signal<MenuItem[]>([]);
  protected readonly selectedClassForMenu = signal<Class | null>(null);
  protected readonly expandedCourseIds = signal<Set<string>>(new Set());
  private restoreExpanded: string[] = [];

  // ---- Selection ----
  /** 批次選取模式（A6 預設沒有勾選框）：從工具列「⋯」進入、退出會清掉勾選 */
  protected readonly selectionMode = signal(false);
  /** 目前分校、篩選下畫面上有沒有任何一個班 —— 沒有就不給進批次選取，勾不到東西只會困惑（#1872） */
  protected readonly hasVisibleClasses = computed(() =>
    this.courseGroups().some((g) => g.classes.length > 0),
  );
  protected readonly pageMenuItems = computed<MenuItem[]>(() =>
    this.selectionMode()
      ? [{ label: '結束批次處理', icon: 'pi pi-times', command: () => this.exitSelectionMode() }]
      : this.hasVisibleClasses()
        ? [
            {
              label: '批次處理',
              icon: 'pi pi-check-square',
              command: () => this.selectionMode.set(true),
            },
          ]
        : [],
  );
  /** 批次模式中篩到一個班都沒有：自動退出並清勾選。載入中不算（換條件的空窗不是真的沒班） */
  private readonly exitSelectionWhenNoClasses = effect(() => {
    if (this.selectionMode() && !this.loading() && !this.hasVisibleClasses()) {
      this.exitSelectionMode();
    }
  });
  protected readonly selectedClassIds = signal<Set<string>>(new Set());
  protected readonly currentPage = signal(1);
  protected readonly total = signal(0);
  private readonly subjectCounts = signal<Record<string, number>>({});
  protected readonly PAGE_SIZE = LIST_PAGE_SIZE;

  protected readonly selectedActiveCount = computed(
    () =>
      this.allClasses().filter(
        (cl) => this.selectedClassIds().has(cl.id) && cl.isActive && !this.isHistorical(cl),
      ).length,
  );

  protected readonly selectedInactiveCount = computed(
    () =>
      this.allClasses().filter(
        (cl) => this.selectedClassIds().has(cl.id) && !cl.isActive && !this.isHistorical(cl),
      ).length,
  );

  protected readonly allVisibleSelected = computed(() => {
    const visible = this.courseGroups().flatMap((g) => g.classes);
    return visible.length > 0 && visible.every((cl) => this.selectedClassIds().has(cl.id));
  });

  // ---- Filters ----
  protected readonly searchQuery = signal('');

  /** 搜尋輸入 —— 節流 + 去重之後才進 `loadCourses()`（#661） */
  private readonly searchInput = new RxSubject<string>();
  /**
   * **所有**課程取數都經過這裡，然後 `switchMap` 出去。
   *
   * `debounce` 只解一半：打字慢的人（每次間隔超過 300ms）仍然會送出多支請求，
   * 而它們回來的順序不保證 —— 先發的後到就會蓋掉 `courses`。
   *
   * 這一頁的症狀跟別頁不同：`courseGroups` 還會用**當下**的字在前端再篩一次，
   * 所以看到的不是「別的字的結果」而是**結果變少** —— stale 那一頁裡符合
   * 新關鍵字的通常只有零星幾筆。一樣是錯的，只是比較不像錯的。
   */
  private readonly loadRequests = new RxSubject<void>();
  /**
   * 分校跟頂欄走（#1138 H2 的 CampusContextService；#991 courses C1 接上）：頁內分校 tabs 拿掉。
   * `null`＝全部分校。不再存在 filter 快照裡（它本來就是全站的一份）。
   */
  private readonly campusCtx = inject(CampusContextService);
  protected readonly selectedCampusId = this.campusCtx.id;
  protected readonly selectedSubjectId = signal<string | null>(null);
  protected readonly selectedTeacherIds = signal<string[]>([]);
  /** 狀態指**課程**（B3）；null＝全部，不送 isActive */
  protected readonly statusFilter = signal<boolean | null>(null);
  // ---- Filter Panel ----
  protected readonly filterPanelRef = viewChild(FilterPanelComponent);
  /** 篩選面板開著與否（鈕的 aria-expanded）；外點擊關掉由 app-filter-panel 的 openChange 回寫 */
  protected readonly filtersOpen = signal(false);

  protected readonly activeFilterCount = computed(() => {
    let count = 0;
    if (this.selectedSubjectId()) count++;
    if (this.selectedTeacherIds().length > 0) count++;
    if (this.statusFilter() !== null) count++;
    if (this.showHistorical()) count++;
    if (this.historicalDateFrom() || this.historicalDateTo()) count++;
    return count;
  });

  /** 手機的已套用條件 chip（#2206）：跟 activeFilterCount 同一組，一項一顆 */
  protected readonly activeFilters = computed<ActiveFilter[]>(() => {
    const list: ActiveFilter[] = [];
    const subjectId = this.selectedSubjectId();
    if (subjectId) {
      const label = this.subjectOptions().find((o) => o.value === subjectId)?.label ?? '科目';
      list.push({ key: 'subject', label });
    }
    const teacherIds = this.selectedTeacherIds();
    if (teacherIds.length === 1) {
      const name = this.staff().find((t) => t.id === teacherIds[0])?.displayName;
      list.push({ key: 'teacher', label: name ?? '1 位老師' });
    } else if (teacherIds.length > 1) {
      list.push({ key: 'teacher', label: `${teacherIds.length} 位老師` });
    }
    const status = this.statusFilter();
    if (status !== null) {
      list.push({
        key: 'status',
        label: this.statusOptions.find((o) => o.value === status)?.label ?? '狀態',
      });
    }
    if (this.showHistorical()) list.push({ key: 'historical', label: '含歷史班級' });
    const from = this.historicalDateFrom();
    const to = this.historicalDateTo();
    if (from || to) {
      const fmt = (d: Date | null) => (d ? format(d, 'yyyy-MM-dd') : '');
      list.push({ key: 'range', label: `${fmt(from)}～${fmt(to)}` });
    }
    return list;
  });

  protected removeFilter(key: string): void {
    if (key === 'subject') this.onSubjectChange(null);
    else if (key === 'teacher') this.onTeacherChange([]);
    else if (key === 'status') this.onStatusFilterChange(null);
    else if (key === 'historical') this.onToggleHistorical(false);
    else if (key === 'range') {
      this.historicalDateFrom.set(null);
      this.onHistoricalDateToChange(null);
    }
  }

  // ---- Computed options ----
  protected readonly activeCampuses = computed(() => this.campuses().filter((c) => c.isActive));
  protected readonly campusOptions = computed(() =>
    this.activeCampuses().map((c) => ({ label: c.name, value: c.id })),
  );
  protected readonly subjectOptions = computed(() =>
    this.subjects().map((s) => ({ label: s.name, value: s.id })),
  );
  protected readonly filteredStaffOptions = computed(() => {
    const selectedCampusId = this.selectedCampusId();
    const teachers = selectedCampusId
      ? this.staff().filter((teacher) => teacher.campusIds.includes(selectedCampusId))
      : this.staff();

    return teachers.map((teacher) => ({
      label: teacher.displayName,
      value: teacher.id,
      subjectNames: teacher.subjectNames,
    }));
  });

  protected readonly validTeacherIdsForSelectedCampus = computed(
    () => new Set(this.filteredStaffOptions().map((option) => option.value)),
  );

  /** 已結束（台北今天，字串比較；規格 ③） */
  protected isHistorical(cls: Class): boolean {
    return isEnded(cls, this.today());
  }

  protected readonly allClasses = computed(() => [
    ...this.classes(),
    ...(this.showHistorical() ? this.historicalClasses() : []),
  ]);

  // ---- Computed course groups ----
  /**
   * 課程與班配對成列。課程的條件（分校、搜尋、科目、狀態）都在後端；這裡只做三件事：
   * 搜尋只中班名時只列中的班、老師篩選（只在這一頁濾，B3 上限）、C2 只留需介入的班。
   * 狀態指課程（B3），**不再拿它濾班**；「全部」也不再藏停用的課（D6）。
   */
  protected readonly courseGroups = computed((): CourseGroup[] => {
    const campusId = this.selectedCampusId();
    const allClasses = this.allClasses();
    const attn = this.attnOnly();
    const search = attn ? '' : this.searchQuery().toLowerCase();
    const teacherIds = attn ? [] : this.selectedTeacherIds();
    const interventionIds = new Set(this.interventionClasses().map((cl) => cl.id));

    return this.courses()
      .filter((c) => !campusId || c.campusId === campusId)
      .map((course) => {
        const courseMatchesSearch = !!search && course.name.toLowerCase().includes(search);
        return {
          course,
          classes: allClasses.filter((cl) => {
            if (cl.courseId !== course.id) return false;
            if (attn) return interventionIds.has(cl.id);
            if (
              teacherIds.length > 0 &&
              !teacherIds.some((id) => cl.scheduleTeacherIds?.includes(id))
            )
              return false;
            if (search && !courseMatchesSearch && !cl.name.toLowerCase().includes(search))
              return false;
            return true;
          }),
        };
      })
      .filter((g) => {
        if (attn) return g.classes.length > 0;
        if (g.classes.length > 0) return true;
        if (teacherIds.length > 0) return false;
        // 搜尋：後端已比對課程名或班名；班沒列出來（例如只中已結束的班）也照列課程
        return true;
      });
  });

  /**
   * 章名張數：全量模式（需介入）直接數手上的群組；其餘讀 `summary.bySubject`（全量、跟列表同篩選）。
   * 老師篩選是前端在這一頁內再濾的，API 的數字就對不上 → 不顯示。
   */
  protected readonly chapters = computed((): CourseChapter[] => {
    const full = this.attnOnly();
    const trustApi = !full && this.selectedTeacherIds().length === 0;
    const counts = this.subjectCounts();
    const out: CourseChapter[] = [];
    for (const group of this.courseGroups()) {
      const last = out.at(-1);
      if (last && last.subjectId === group.course.subjectId) {
        last.groups.push(group);
        continue;
      }
      out.push({
        subjectId: group.course.subjectId,
        subjectName: group.course.subjectName,
        tally: trustApi ? (counts[group.course.subjectId] ?? null) : null,
        groups: [group],
      });
    }
    if (full) for (const chapter of out) chapter.tally = chapter.groups.length;
    return out;
  });

  /**
   * 自動展開（B1、C2）：C2 全部展開；搜尋只中班名（課程名沒中）的課展開。
   * 加進 `expandedCourseIds` 而不是另算一份，使用者之後照樣能收起。
   */
  private readonly autoExpand = effect(() => {
    const attn = this.attnOnly();
    const search = this.searchQuery().toLowerCase();
    if (!attn && !search) return;
    const ids = this.courseGroups()
      .filter(
        (g) => g.classes.length > 0 && (attn || !g.course.name.toLowerCase().includes(search)),
      )
      .map((g) => g.course.id);
    if (ids.length === 0) return;
    untracked(() =>
      this.expandedCourseIds.update((set) =>
        ids.every((id) => set.has(id)) ? set : new Set([...set, ...ids]),
      ),
    );
  });

  /** 結果行的 n：C2 數列出的課，其餘是列表的 `meta.total` */
  protected readonly resultCount = computed(() =>
    this.attnOnly() ? this.courseGroups().length : this.total(),
  );
  /** 結果行的「（共 N）」；N 讀不到就不寫 */
  protected readonly totalSuffix = computed(() => {
    const n = this.campusTotal();
    return n === null ? '' : `（共 ${n}）`;
  });

  /** 有搜尋或篩選條件（不含 C2；C2 另外看 `attnOnly`） */
  protected readonly hasActiveFilters = computed(
    () =>
      !!this.searchQuery() ||
      !!this.selectedSubjectId() ||
      this.selectedTeacherIds().length > 0 ||
      this.statusFilter() !== null ||
      this.showHistorical() ||
      !!this.historicalDateFrom() ||
      !!this.historicalDateTo(),
  );

  /**
   * 需介入的班（C）：這間分校、開班中、有任一原因（`interventionReason`）。數全部的班（`classes()` 不分頁），
   * 不是這一頁的課程底下的班。課程停用不影響（規格 ③：停用課程底下開著的班照算）。
   * 計數、C1 句子、C2 清單、課程列 ⚠ 共用這一份。
   */
  protected readonly interventionClasses = computed(() => {
    const campusId = this.selectedCampusId();
    const today = this.today();
    return this.classes().filter(
      (cl) => (!campusId || cl.campusId === campusId) && interventionReason(cl, today) !== null,
    );
  });
  protected readonly interventionCount = computed(() => this.interventionClasses().length);
  /** C1 冒號後的句子（依原因） */
  protected readonly interventionText = computed(() =>
    interventionSentence(this.interventionClasses(), this.today()),
  );

  /** 色面 M：這間分校開班中的班數（A1） */
  protected readonly openClassCount = computed(() => {
    const campus = this.selectedCampusId();
    const today = this.today();
    return this.classes().filter((c) => isOpen(c, today) && (!campus || c.campusId === campus))
      .length;
  });
  /**
   * 色面標題（A1–A5）。`kind` 給模板選版型：label＝頁名、empty＝「{校}還沒有課程。」、
   * courses＝只有課程數（班級讀不到）、full＝課程數＋開班中班數。
   */
  protected readonly headline = computed(() => {
    const n = this.campusTotal();
    if (!this.coursesLoaded() || this.loadFailed() || this.campusesEmpty() || n === null)
      return { kind: 'label' as const };
    if (n === 0) return { kind: 'empty' as const, campus: this.selectedCampusName() ?? '' };
    if (this.classesFailed()) return { kind: 'courses' as const, n };
    if (!this.classesLoaded()) return { kind: 'courses' as const, n };
    return { kind: 'full' as const, n, m: this.openClassCount() };
  });

  protected readonly selectedCampusName = computed(() => {
    const id = this.selectedCampusId();
    if (!id) return null;
    return this.campuses().find((c) => c.id === id)?.name ?? null;
  });

  // ---- Static options ----
  protected readonly gradeOptions = [
    { label: '小一', value: '小一' },
    { label: '小二', value: '小二' },
    { label: '小三', value: '小三' },
    { label: '小四', value: '小四' },
    { label: '小五', value: '小五' },
    { label: '小六', value: '小六' },
    { label: '國一', value: '國一' },
    { label: '國二', value: '國二' },
    { label: '國三', value: '國三' },
    { label: '高一', value: '高一' },
    { label: '高二', value: '高二' },
    { label: '高三', value: '高三' },
  ];

  protected readonly weekdayOptions = [
    { label: '週一', value: 1 },
    { label: '週二', value: 2 },
    { label: '週三', value: 3 },
    { label: '週四', value: 4 },
    { label: '週五', value: 5 },
    { label: '週六', value: 6 },
    { label: '週日', value: 7 },
  ];

  protected readonly statusOptions = [
    { label: '全部', value: null },
    { label: '啟用', value: true },
    { label: '停用', value: false },
  ];

  // ================================================================
  // Lifecycle
  // ================================================================

  constructor() {
    this.campusCtx.use();
    // 初次載入由 ngOnInit 的 loadAll 做；這裡只管「之後頂欄換了分校」
    toObservable(this.campusCtx.id)
      .pipe(skip(1), takeUntilDestroyed())
      .subscribe(() => this.onCampusChanged());
  }

  ngOnInit(): void {
    // 還原上次離開時的 filter 狀態
    const s = this.filterState;
    this.searchQuery.set(this.search() ?? s.searchQuery);
    this.selectedSubjectId.set(s.selectedSubjectId);
    this.selectedTeacherIds.set(s.selectedTeacherIds);
    this.statusFilter.set(s.statusFilter);
    this.showHistorical.set(s.showHistorical);
    this.historicalDateFrom.set(s.historicalDateFrom);
    this.historicalDateTo.set(s.historicalDateTo);
    this.currentPage.set(s.currentPage);
    this.restoreExpanded = s.expandedCourseIds;

    this.setupLoadPipeline();

    // 搜尋：節流 + 去重，然後才觸發取數。
    // 去重比對的是 `searchQuery` signal 而不是 `distinctUntilChanged` ——
    // 後者的記憶是這個狀態的第二份複本，而這一頁有**兩條**不經過管線的重設
    // （上面的 filter 快照還原、`clearFilters()`），任一條都會讓它跟畫面脫鉤，
    // 然後靜靜吞掉下一次同樣的字。
    this.searchInput
      .pipe(debounceTime(300), takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => {
        if (value === this.searchQuery()) return;
        this.searchQuery.set(value);
        this.currentPage.set(1);
        this.loadCourses();
      });

    this.loadFilterOptions();
    this.loadAll();

    // 離開頁面時儲存 filter 快照
    this.destroyRef.onDestroy(() => {
      const fs = this.filterState;
      fs.searchQuery = this.searchQuery();
      fs.selectedSubjectId = this.selectedSubjectId();
      fs.selectedTeacherIds = this.selectedTeacherIds();
      fs.statusFilter = this.statusFilter();
      fs.showHistorical = this.showHistorical();
      fs.historicalDateFrom = this.historicalDateFrom();
      fs.historicalDateTo = this.historicalDateTo();
      fs.currentPage = this.currentPage();
      fs.expandedCourseIds = [...this.expandedCourseIds()];
    });
  }

  /**
   * `quiet`：刪除成功後的背景重抓 —— 畫面已經是「刪掉了」，不再變淡（#1641 5b 第 1 點）。
   * `rows`：新增／編輯／刪除／停用造成的重抓，那一列淡入、淡出或就地更新，**展開與勾選保留**。
   */
  protected loadAll(options: { quiet?: boolean; rows?: boolean } = {}): void {
    // 頂欄還沒有分校（第一次來、清單還沒到；或清單讀不到）就不發請求（規格 V4／G4）
    if (!this.selectedCampusId()) return;
    this.loadClasses(options);
    this.loadCourses(options);
  }

  private loadFilterOptions(): void {
    this.refData.loadCampuses();
    this.refData.loadSubjects();
    this.refData.loadTeachers();
  }

  /** 這間分校的班（不分頁、不含已結束）。讀不到要說讀不到（G2），不能留著空陣列被畫成「還沒有班」 */
  protected loadClasses({ rows = false }: { rows?: boolean } = {}): void {
    const campusId = this.selectedCampusId();
    if (!campusId) return;
    this.classesFailed.set(false);
    this.classesService.list({ pageSize: 0, campusId }).subscribe({
      next: (res) =>
        this.viewTransition(
          () => {
            this.classes.set(res.data);
            this.classesLoaded.set(true);
          },
          { rows },
        ),
      error: () => {
        this.classes.set([]);
        this.classesLoaded.set(false);
        this.classesFailed.set(true);
      },
    });
  }

  protected loadHistoricalClasses(): void {
    const campusId = this.selectedCampusId();
    if (!campusId) return;
    this.loadingHistorical.set(true);
    this.historicalFailed.set(false);
    const from = this.historicalDateFrom();
    const to = this.historicalDateTo();
    this.classesService
      .list({
        pageSize: 0,
        campusId,
        includeHistorical: true,
        historicalFrom: from ? format(from, 'yyyy-MM-dd') : undefined,
        historicalTo: to ? format(to, 'yyyy-MM-dd') : undefined,
      })
      .subscribe({
        next: (res) => {
          const currentIds = new Set(this.classes().map((c) => c.id));
          this.historicalClasses.set(res.data.filter((c) => !currentIds.has(c.id)));
          this.loadingHistorical.set(false);
        },
        error: () => {
          this.loadingHistorical.set(false);
          this.historicalFailed.set(true);
        },
      });
  }

  /** 觸發取數。實際的請求在 `setupLoadPipeline()` 的那條 `switchMap` 管線裡（#661） */
  /** `quiet`／`rows` 同 `loadAll`；篩選、換頁不帶，回來時照舊收起展開、清掉勾選 */
  protected loadCourses({
    quiet = false,
    rows = false,
  }: { quiet?: boolean; rows?: boolean } = {}): void {
    if (!this.selectedCampusId()) return;
    this.reloadRows = rows;
    if (!quiet) this.loading.set(true);
    this.loadFailed.set(false);
    this.loadRequests.next();
  }

  private setupLoadPipeline(): void {
    this.loadRequests
      .pipe(
        switchMap(() =>
          this.coursesService
            .list(
              // C2：只帶分校、不分頁（搜尋與篩選暫不套用）；其餘帶全部條件。狀態「全部」不送 isActive（D6）
              this.attnOnly()
                ? { campusId: this.selectedCampusId() ?? undefined, pageSize: 0 }
                : {
                    search: this.searchQuery() || undefined,
                    campusId: this.selectedCampusId() ?? undefined,
                    subjectId: this.selectedSubjectId() || undefined,
                    isActive: this.statusFilter() ?? undefined,
                    page: this.currentPage(),
                    pageSize: this.PAGE_SIZE,
                  },
            )
            // **`catchError` 必須在內層，不能掛在外層 `pipe` 上。**
            // 所有取數收進單一管線之後，內層的 error 會終止外層 ——
            // **一次網路錯誤就讓這一頁再也載入不了任何東西**，而畫面上只有一則
            // toast，看起來像「這次失敗了」不是「這一頁壞了」。
            // 由 spec 的「一次請求失敗之後…」那條釘住（#689）。
            .pipe(
              catchError((err) => {
                console.error('loadCourses failed:', err);
                this.loading.set(false);
                // **不再發 toast** —— 主體現在有常駐的失敗狀態（照 /admin/payments）。
                // 會消失的 toast + 留著的錯誤畫面＝兩個互相矛盾的訊號（#788）。
                this.loadFailed.set(true);
                // `EMPTY` 照舊 —— #689 的修法，拆掉整條管線會死在第一次錯誤上。
                return EMPTY;
              }),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        const rows = this.reloadRows;
        this.reloadRows = false;
        this.viewTransition(
          () => {
            this.courses.set(res.data);
            this.coursesLoaded.set(true);
            this.total.set(res.meta?.total ?? res.data.length);
            // A1 的 N：沒有條件時就是這支的總數；有條件（或 C2）另打一支只帶分校的（④）
            if (!this.hasActiveFilters() && !this.attnOnly()) {
              this.campusTotal.set(this.total());
            } else {
              this.loadCampusTotal();
            }
            this.subjectCounts.set(
              Object.fromEntries((res.summary?.bySubject ?? []).map((b) => [b.subjectId, b.count])),
            );
            // 增刪改造成的重抓保留展開與勾選 —— 否則剛刪掉的那一班所在的課程整組收起來，
            // 那一列的淡出根本看不到（#1641 5b）。換條件才重設
            if (!rows) {
              // 離開再回來（整頁表單、班級詳情，#2396 L4）的第一次載入還原當時展開的課程
              this.expandedCourseIds.set(new Set(this.restoreExpanded));
              this.restoreExpanded = [];
              this.selectedClassIds.set(new Set());
            }
            this.loading.set(false);
          },
          { rows },
        );
      });
  }

  /** A1 的 N（有條件時）：只帶分校、一筆，拿 `meta.total`。讀不到就不寫數（結果行改不寫「共 N」） */
  private loadCampusTotal(): void {
    const campusId = this.selectedCampusId();
    if (!campusId) return;
    this.coursesService.list({ campusId, pageSize: 1 }).subscribe({
      next: (res) => this.campusTotal.set(res.meta?.total ?? null),
      error: () => this.campusTotal.set(null),
    });
  }

  protected onSearchChange(value: string): void {
    this.searchInput.next(value);
  }

  protected onSubjectChange(value: string | null): void {
    this.selectedSubjectId.set(value);
    this.currentPage.set(1);
    this.loadCourses();
  }

  protected onTeacherChange(value: string[]): void {
    this.selectedTeacherIds.set(value);
    this.currentPage.set(1);
    this.loadCourses();
  }

  protected onStatusFilterChange(value: boolean | null): void {
    this.statusFilter.set(value);
    this.currentPage.set(1);
    this.loadCourses();
  }

  protected onToggleHistorical(value: boolean): void {
    this.showHistorical.set(value);
    if (value) {
      this.loadHistoricalClasses();
    } else {
      const historicalIds = new Set(this.historicalClasses().map((c) => c.id));
      this.historicalClasses.set([]);
      this.historicalDateFrom.set(null);
      this.historicalDateTo.set(null);
      if (historicalIds.size > 0) {
        const current = this.selectedClassIds();
        this.selectedClassIds.set(new Set([...current].filter((id) => !historicalIds.has(id))));
      }
    }
  }

  protected onHistoricalDateFromChange(value: Date | null): void {
    this.historicalDateFrom.set(value);
    if (this.showHistorical()) this.loadHistoricalClasses();
  }

  protected onHistoricalDateToChange(value: Date | null): void {
    this.historicalDateTo.set(value);
    if (this.showHistorical()) this.loadHistoricalClasses();
  }

  protected onPageChange(page: number): void {
    this.currentPage.set(page);
    this.loadCourses();
  }

  // ================================================================
  // Expand/Collapse
  // ================================================================

  openAuditLog(): void {
    this.dialogService.open(AuditLogDialogComponent, {
      // A6 操作紀錄是 .acset.fdlg（寬 520）
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        resourceTypes: ['class', 'course'],
      },
    });
  }

  /** 課程列尾「⋯」（A6 `data-cmenu`）：手機的「新增班」也收在這裡，桌機另有獨立按鈕。 */
  protected openCourseMenu(
    event: Event,
    course: Course,
    hasClasses: boolean,
    menu: PopupMenuComponent,
  ): void {
    this.courseActionMenuItems.set([
      // 停用的課不能開班（D10）：不出現，不是 disabled
      ...(this.isMobile() && course.isActive
        ? [
            {
              label: '新增班',
              icon: 'pi pi-plus',
              command: () => this.openCreateClassDialog(course.id),
            },
          ]
        : []),
      {
        label: '編輯課程',
        icon: 'pi pi-pencil',
        command: () => this.openEditCourseDialog(course),
      },
      {
        label: course.isActive ? '停用課程' : '啟用課程',
        icon: course.isActive ? 'pi pi-ban' : 'pi pi-check-circle',
        command: () => this.toggleCourseActive(course),
      },
      // 手機的工具列放不下「⋯」，批次選取的入口收在這裡（桌機在工具列）
      ...(this.isMobile() && (this.selectionMode() || this.hasVisibleClasses())
        ? [
            this.selectionMode()
              ? {
                  label: '結束批次處理',
                  icon: 'pi pi-times',
                  command: () => this.exitSelectionMode(),
                }
              : {
                  label: '批次處理',
                  icon: 'pi pi-check-square',
                  command: () => this.selectionMode.set(true),
                },
          ]
        : []),
      { separator: true },
      {
        // D16：不可按時寫原因、帶數字（含已結束）。共用選單沒有小字列，原因寫在項目上（同現況）
        label: hasClasses ? `有 ${this.classTotal(course)} 個班（含已結束），無法刪除` : '刪除課程',
        icon: 'pi pi-trash',
        disabled: hasClasses,
        danger: true,
        command: () => this.confirmDeleteCourse(course),
      },
    ]);
    menu.toggle(event);
  }

  protected openActionMenu(event: Event, cls: Class, menu: PopupMenuComponent): void {
    this.selectedClassForMenu.set(cls);
    const detail: MenuItem = {
      label: '班級詳情',
      icon: 'pi pi-arrow-right',
      command: () => this.navigateToClass(cls.courseId, cls.id),
    };
    const sessions: MenuItem = {
      label: '課堂管理',
      icon: 'pi pi-list',
      command: () => this.navigateToSessionsList(cls),
    };
    // 已結束的班（D13）：只回頭看名冊與課堂
    if (this.isHistorical(cls)) {
      this.classActionMenuItems.set([detail, sessions]);
      menu.toggle(event);
      return;
    }
    // 產生課堂不能按的原因（E 選單）；課程停用讀班級列表的 courseIsActive，不拿這一頁的課程猜
    const cannotGenerate = !cls.isActive
      ? '班級沒有開班，不能產生'
      : !cls.scheduleCount
        ? '還沒有上課時段，不能產生'
        : cls.courseIsActive === false
          ? '課程已停用，不能產生'
          : null;

    this.classActionMenuItems.set([
      detail,
      { separator: true },
      {
        label: '編輯班級',
        icon: 'pi pi-pencil',
        command: () => this.openEditClassDialog(cls),
      },
      {
        label: cannotGenerate ?? '產生課堂',
        icon: 'pi pi-calendar-plus',
        disabled: cannotGenerate !== null,
        command: () => this.openGenerateDialog(cls),
      },
      sessions,
      { separator: true },
      {
        label: cls.isActive ? '停用班級' : '恢復開班',
        icon: cls.isActive ? 'pi pi-ban' : 'pi pi-check-circle',
        command: () => this.confirmToggleActive(cls),
      },
      {
        label: cls.hasPastSessions ? '已有歷史課堂，無法刪除' : '刪除班級',
        icon: 'pi pi-trash',
        disabled: cls.hasPastSessions,
        danger: true,
        command: () => this.confirmDeleteClass(cls),
      },
    ]);
    menu.toggle(event);
  }

  /** G4 的重試：重打分校清單（頂欄同一份） */
  protected retryCampuses(): void {
    this.refData.invalidate('campuses');
    this.refData.loadCampuses();
  }

  /** C2：只看需介入的班 */
  protected onFilterIntervention(): void {
    this.attnOnly.set(true);
    this.loadCourses();
  }

  /** 離開 C2：原條件與頁碼都還在，照原樣重查 */
  protected exitIntervention(): void {
    this.attnOnly.set(false);
    this.loadCourses();
  }

  /** C2 中最後一個處理完（0 個）：自動回全部課程，不發 toast（C5） */
  private readonly leaveEmptyIntervention = effect(() => {
    if (this.attnOnly() && this.classesLoaded() && this.interventionCount() === 0) {
      this.exitIntervention();
    }
  });

  /** 頂欄換了分校：老師篩選裡不在新分校的拿掉，回第一頁重查 */
  private onCampusChanged(): void {
    this.selectedTeacherIds.update((teacherIds) =>
      teacherIds.filter((teacherId) => this.validTeacherIdsForSelectedCampus().has(teacherId)),
    );
    this.currentPage.set(1);
    this.attnOnly.set(false);
    this.expandedCourseIds.set(new Set());
    this.campusTotal.set(null);
    this.classesLoaded.set(false);
    this.loadAll();
    if (this.showHistorical()) this.loadHistoricalClasses();
  }

  /** 工具列與空狀態的「清除篩選」：搜尋與條件一起清 */
  protected clearFilters(): void {
    this.filterPanelRef()?.hide();
    this.searchQuery.set('');
    this.clearPanelFilters();
  }

  /** 面板裡的清除（桌機浮層、手機抽屜標題列）只清條件、不清搜尋（計畫席 11-03 裁定，#2206）：搜尋框在面板外 */
  protected clearPanelFilters(): void {
    if (this.showHistorical()) {
      this.onToggleHistorical(false);
    }
    this.selectedSubjectId.set(null);
    this.selectedTeacherIds.set([]);
    this.statusFilter.set(null);
    this.historicalDateFrom.set(null);
    this.historicalDateTo.set(null);
    this.currentPage.set(1);
    this.loadCourses();
  }

  protected onFilterBtnClick(event: Event): void {
    this.filterPanelRef()?.toggle(event);
  }

  protected isCourseCollapsed(courseId: string): boolean {
    return !this.expandedCourseIds().has(courseId);
  }

  protected toggleCourse(courseId: string): void {
    this.expandedCourseIds.update((set) => {
      const next = new Set(set);
      if (next.has(courseId)) {
        next.delete(courseId);
      } else {
        next.add(courseId);
      }
      return next;
    });
  }

  protected onCourseHeaderSpace(event: Event, group: CourseGroup): void {
    if (group.classes.length === 0) return;
    event.preventDefault();
    this.toggleCourse(group.course.id);
  }

  // ================================================================

  // ================================================================
  // Batch Operations
  // ================================================================

  protected toggleClassSelection(classId: string, event: Event): void {
    event.stopPropagation();
    this.selectedClassIds.update((ids) => {
      const next = new Set(ids);
      if (next.has(classId)) {
        next.delete(classId);
      } else {
        next.add(classId);
      }
      return next;
    });
  }

  protected toggleSelectAll(): void {
    const visibleIds = this.courseGroups()
      .flatMap((g) => g.classes)
      .map((cl) => cl.id);
    const shouldUnselectVisible = this.allVisibleSelected();

    this.selectedClassIds.update((ids) => {
      const next = new Set(ids);
      if (shouldUnselectVisible) {
        for (const id of visibleIds) next.delete(id);
      } else {
        for (const id of visibleIds) next.add(id);
      }
      return next;
    });
  }

  protected clearSelection(): void {
    this.selectedClassIds.set(new Set());
  }

  protected exitSelectionMode(): void {
    this.selectionMode.set(false);
    this.clearSelection();
  }

  protected batchActivate(): void {
    const ids = this.classes()
      .filter((cl) => this.selectedClassIds().has(cl.id) && !cl.isActive)
      .map((cl) => cl.id);
    if (ids.length === 0) return;

    this.openConfirmDialog(
      '批次啟用',
      {
        message: `確定要啟用這 ${ids.length} 個班級嗎？`,
        acceptLabel: '啟用',
        rejectLabel: '取消',
        acceptSeverity: 'success',
      },
      () => {
        this.classesService.batchSetActive(ids, true).subscribe({
          next: (res) => {
            this.classes.update((list) =>
              list.map((cl) => (ids.includes(cl.id) ? { ...cl, isActive: true } : cl)),
            );
            this.selectedClassIds.set(new Set());
            this.messageService.add({
              severity: 'success',
              summary: '批次啟用完成',
              detail: `已啟用 ${res.updated} 個班級`,
            });
          },
          error: (err) => {
            this.messageService.add({
              severity: 'error',
              summary: '批次啟用失敗',
              detail: err.error?.error || '請稍後再試',
            });
          },
        });
      },
    );
  }

  protected batchDeactivate(): void {
    const ids = this.classes()
      .filter((cl) => this.selectedClassIds().has(cl.id) && cl.isActive)
      .map((cl) => cl.id);
    if (ids.length === 0) return;

    this.openConfirmDialog(
      '批次停用',
      {
        message: `確定要停用這 ${ids.length} 個班級嗎？僅會停用班級本身，已排課堂維持原樣；停用後無法新增報名與產生課堂。`,
        acceptLabel: '停用',
        rejectLabel: '取消',
        acceptSeverity: 'warn',
      },
      () => {
        this.classesService.batchSetActive(ids, false).subscribe({
          next: (res) => {
            this.classes.update((list) =>
              list.map((cl) => (ids.includes(cl.id) ? { ...cl, isActive: false } : cl)),
            );
            this.selectedClassIds.set(new Set());
            this.messageService.add({
              severity: 'success',
              summary: '批次停用完成',
              detail: `已停用 ${res.updated} 個班級，既有課堂維持原樣`,
            });
          },
          error: (err) => {
            this.messageService.add({
              severity: 'error',
              summary: '批次停用失敗',
              detail: err.error?.error || '請稍後再試',
            });
          },
        });
      },
    );
  }

  protected batchDelete(): void {
    const classMap = new Map(this.allClasses().map((c) => [c.id, c]));
    const ids = [...this.selectedClassIds()].filter((id) => {
      const cls = classMap.get(id);
      return cls ? !this.isHistorical(cls) : true;
    });
    if (ids.length === 0) return;

    this.openConfirmDialog(
      '批次刪除',
      {
        message: `確定要刪除這 ${ids.length} 個班級嗎？已有歷史課堂或堂數包的班級將自動略過（請改為停用）；有帳單的班級會讓整批都不刪。此操作無法復原。`,
        acceptLabel: '刪除',
        rejectLabel: '取消',
        acceptSeverity: 'danger',
      },
      () => {
        this.classesService.batchDelete(ids).subscribe({
          next: (res) => {
            this.viewTransition(
              () =>
                this.classes.update((list) => list.filter((cl) => !res.deletedIds.includes(cl.id))),
              { rows: true },
            );
            this.selectedClassIds.set(new Set());
            const detail =
              res.skipped > 0
                ? `已刪除 ${res.deleted} 個，略過 ${res.skipped} 個（已有歷史課堂或堂數包）`
                : `已刪除 ${res.deleted} 個班級`;
            this.messageService.add({
              severity: res.skipped > 0 ? 'warn' : 'success',
              summary: '批次刪除完成',
              detail,
            });
          },
          error: (err) => {
            if (err.error?.code === 'HAS_INVOICE_ITEMS') {
              const billed = (err.error.classIds as string[])
                .map((id) => classMap.get(id))
                .filter((cl): cl is Class => !!cl);
              const names = billed.map((cl) => `「${cl.name}」`).join('、');
              this.offerDeactivate(billed, `${names}已經有帳單，不能刪除，這次一個都沒有刪`);
              return;
            }
            this.messageService.add({
              severity: 'error',
              summary: '批次刪除失敗',
              detail: err.error?.error || '請稍後再試',
            });
          },
        });
      },
    );
  }

  protected openCreateCourseDialog(): void {
    // F1a：分校＝頂欄那一間（開窗當下）；沒有分校就不開（B6 本來就不出鈕）
    const campus = formCampus(this.selectedCampusId(), this.campuses());
    if (campus.kind !== 'locked') return;
    const ref = this.dialogService.open(CourseFormDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      // 表單自己聚焦課程名稱（桌機）；PrimeNG 預設會聚焦第一個可聚焦元素＝關閉鈕
      focusOnShow: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        campuses: this.campuses(),
        lockedCampus: campus.campus,
        subjects: this.subjects(),
        subjectsFailed: this.refData.subjectsFailed(),
      },
    });

    if (ref)
      ref.onClose.subscribe((result: Course | undefined) => {
        if (result) this.showCreatedCourse(result);
      });
  }

  /**
   * F1c：剛建的課要看得到。有條件就清掉（搜尋也清），讀一次這間分校全部課程的順序找出它在第幾頁，
   * 跳過去並展開。順序與列表同一支 API、同一個排序。
   */
  private showCreatedCourse(course: Course): void {
    if (this.hasActiveFilters() || this.attnOnly()) {
      this.attnOnly.set(false);
      this.searchQuery.set('');
      if (this.showHistorical()) this.onToggleHistorical(false);
      this.selectedSubjectId.set(null);
      this.selectedTeacherIds.set([]);
      this.statusFilter.set(null);
      this.historicalDateFrom.set(null);
      this.historicalDateTo.set(null);
    }
    this.expandedCourseIds.update((set) => new Set(set).add(course.id));
    this.restoreExpanded = [...this.expandedCourseIds()];
    const campusId = this.selectedCampusId();
    if (!campusId) return;
    this.coursesService.list({ campusId, pageSize: 0 }).subscribe({
      next: (res) => {
        const idx = res.data.findIndex((c) => c.id === course.id);
        this.currentPage.set(idx < 0 ? 1 : Math.floor(idx / this.PAGE_SIZE) + 1);
        this.loadAll();
      },
      error: () => this.loadAll({ rows: true }),
    });
  }

  protected openEditCourseDialog(course: Course): void {
    const ref = this.dialogService.open(CourseFormDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      // 表單自己聚焦課程名稱（桌機）；PrimeNG 預設會聚焦第一個可聚焦元素＝關閉鈕
      focusOnShow: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        course,
        campuses: this.campuses(),
        subjects: this.subjects(),
        subjectsFailed: this.refData.subjectsFailed(),
      },
    });

    if (ref)
      ref.onClose.subscribe((result: Course | undefined) => {
        if (!result) return;
        this.loadAll({ rows: true });
      });
  }

  /** 這門課的班數 k（含已結束）：這間分校還沒結束的班＋列表給的已結束班數 */
  protected classTotal(course: Course): number {
    return (
      this.classes().filter((cl) => cl.courseId === course.id).length +
      (course.endedClassCount ?? 0)
    );
  }

  /** 這門課開班中的班數 j */
  protected openCount(course: Course): number {
    const today = this.today();
    return this.classes().filter((cl) => cl.courseId === course.id && isOpen(cl, today)).length;
  }

  /** 選單的停用／啟用課程（D15）：停用且有開班中的班先確認（F3）；其餘直接做 */
  protected toggleCourseActive(course: Course): void {
    const run = () =>
      this.coursesService.update(course.id, { isActive: !course.isActive }).subscribe({
        next: () => {
          this.loadAll({ rows: true });
          this.messageService.add({
            severity: 'success',
            summary: course.isActive ? '已停用' : '已啟用',
            detail: `${course.isActive ? '已停用' : '已啟用'}「${course.name}」`,
          });
        },
        error: (err) =>
          this.messageService.add({
            severity: 'error',
            summary: course.isActive ? '停用失敗' : '啟用失敗',
            detail: saveErrorText(err),
          }),
      });
    const open = this.openCount(course);
    if (!course.isActive || open === 0) {
      run();
      return;
    }
    this.openConfirmDialog(
      `停用「${course.name}」`,
      {
        message: `這門課還有 ${open} 個班開班中。停用課程不會停掉這些班：它們照常上課、照常算需介入，只是這門課不能再開新班。`,
        acceptLabel: '停用課程',
        rejectLabel: '取消',
        acceptSeverity: 'warn',
      },
      run,
    );
  }

  protected confirmDeleteCourse(course: Course): void {
    this.openConfirmDialog(
      '確認刪除',
      {
        message: `確定要刪除課程「${course.name}」嗎？此操作無法復原。`,
        acceptLabel: '刪除',
        rejectLabel: '取消',
        acceptSeverity: 'danger',
      },
      () => {
        // 等伺服器確認才淡出（悲觀刪除）—— 全站刪除是樂觀的（#1641 5b 第 1 點），這一頁是例外
        // （計畫席 10-16 同意盤點時的判準）：課程底下有班就回 409 HAS_CLASSES，很常見
        this.coursesService.delete(course.id).subscribe({
          next: () => {
            this.viewTransition(
              () => this.courses.update((list) => list.filter((c) => c.id !== course.id)),
              { rows: true },
            );
            this.loadAll({ quiet: true, rows: true });
            this.messageService.add({
              severity: 'success',
              summary: '刪除成功',
              detail: `「${course.name}」已刪除`,
            });
          },
          error: (err) => {
            if (err.error?.code === 'HAS_CLASSES') {
              this.openConfirmDialog(
                '無法刪除',
                {
                  message: `「${course.name}」底下還有班級，無法刪除。是否改為停用？`,
                  acceptLabel: '停用',
                  rejectLabel: '取消',
                  acceptSeverity: 'warn',
                },
                () => {
                  this.coursesService.update(course.id, { isActive: false }).subscribe({
                    next: () => {
                      this.loadAll({ rows: true });
                      this.messageService.add({
                        severity: 'success',
                        summary: '已停用',
                        detail: `「${course.name}」已停用`,
                      });
                    },
                    error: (updateErr) => {
                      this.messageService.add({
                        severity: 'error',
                        summary: '停用失敗',
                        detail: updateErr.error?.error || '請稍後再試',
                      });
                    },
                  });
                },
              );
            } else {
              this.messageService.add({
                severity: 'error',
                summary: '刪除失敗',
                detail: err.error?.error || '請稍後再試',
              });
            }
          },
        });
      },
    );
  }

  protected openCreateClassDialog(courseId: string): void {
    // 手機整頁（#2396 L4）：回來時本頁重建、重抓，篩選與展開由 CoursesFilterStateService 還原
    if (dialogStepsActive()) {
      void this.router.navigate(['/admin/courses', courseId, 'classes', 'new']);
      return;
    }
    const course = this.courses().find((c) => c.id === courseId);
    const ref = this.dialogService.open(ClassFormDialogComponent, {
      // A6 `.cdlg`：760（時段列四欄並排）
      width: 'var(--dlg-w-lg)',
      modal: true,
      showHeader: false,
      // 表單自己聚焦班名（桌機）；PrimeNG 預設會聚焦第一個可聚焦元素＝關閉鈕
      focusOnShow: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        course,
        staff: this.staff(),
        campuses: this.campuses(),
        // 下一階班級的選項（不分頁、不含歷史班）
        classes: this.classes(),
      },
    });

    if (ref)
      ref.onClose.subscribe((result) => {
        if (result) this.loadAll({ rows: true });
      });
  }

  protected openEditClassDialog(cls: Class, opts: { addSchedule?: boolean } = {}): void {
    if (dialogStepsActive()) {
      // state：K1 進來要加時段；K6 要知道這班有沒有未來的課堂（整頁重讀的詳情沒帶）
      void this.router.navigate(['/admin/courses', cls.courseId, 'classes', cls.id, 'edit'], {
        state: { addSchedule: !!opts.addSchedule, hasUpcomingSessions: !!cls.hasUpcomingSessions },
      });
      return;
    }
    const course = this.courses().find((c) => c.id === cls.courseId);
    const ref = this.dialogService.open(ClassFormDialogComponent, {
      // A6 `.cdlg`：760（時段列四欄並排）
      width: 'var(--dlg-w-lg)',
      modal: true,
      showHeader: false,
      // 表單自己聚焦班名（桌機）；PrimeNG 預設會聚焦第一個可聚焦元素＝關閉鈕
      focusOnShow: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        cls,
        course,
        staff: this.staff(),
        campuses: this.campuses(),
        // 下一階班級的選項（不分頁、不含歷史班）
        classes: this.classes(),
        // K1：從「沒有時段 · 加時段」進來
        addSchedule: !!opts.addSchedule,
        // K6：改了時段的提醒 toast 帶〔產生課堂〕
        onGenerate: (id: string) => {
          const latest = this.classes().find((c) => c.id === id) ?? cls;
          this.openGenerateDialog(latest);
        },
      },
    });

    if (ref)
      ref.onClose.subscribe((result) => {
        if (result) this.loadAll({ rows: true });
      });
  }

  protected openGenerateDialog(cls: Class): void {
    if (!cls.isActive) {
      this.messageService.add({
        severity: 'warn',
        summary: '無法產生課堂',
        detail: '班級已停用，無法新增未來課程排程',
      });
      return;
    }
    // 課程停用讀班級列表的 courseIsActive（不拿這一頁的課程猜）
    if (cls.courseIsActive === false) {
      this.messageService.add({
        severity: 'warn',
        summary: '無法產生課堂',
        detail: '課程已停用，無法新增未來課程排程',
      });
      return;
    }

    const ref = this.dialogService.open(GenerateSessionsDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { cls },
    });

    if (ref)
      ref.onClose.subscribe((result) => {
        if (result?.action === 'navigate-sessions') {
          this.router.navigate(['/admin/sessions'], {
            queryParams: {
              classId: result.classId,
              campusId: result.campusId,
              courseId: result.courseId,
              from: result.from,
              to: result.to,
            },
          });
        } else if (result) {
          this.loadAll({ rows: true });
        }
      });
  }

  protected navigateToClass(courseId: string, classId: string): void {
    this.router.navigate(['/admin/courses', courseId, 'classes', classId]);
  }

  protected navigateToSessionsList(cls: Class): void {
    this.sessionsService
      .list({
        classId: cls.id,
        campusIds: [cls.campusId],
        courseIds: [cls.courseId],
      })
      .subscribe({
        next: (res: { data: Array<{ sessionDate: string }> }) => {
          const sessions = res.data;
          const firstSessionDate = sessions[0]?.sessionDate;
          const lastSessionDate = sessions[sessions.length - 1]?.sessionDate;

          this.openSessionsList(cls, firstSessionDate, lastSessionDate);
        },
        error: () => {
          this.openSessionsList(cls);
        },
      });
  }

  protected navigateToUnassignedSessions(cls: Class): void {
    this.sessionsService
      .list({
        classId: cls.id,
        campusIds: [cls.campusId],
        courseIds: [cls.courseId],
      })
      .subscribe({
        next: (res) => {
          const unassignedSessions = res.data.filter(
            (session) =>
              session.assignmentStatus === 'unassigned' && session.status === 'scheduled',
          );
          const firstSessionDate = unassignedSessions[0]?.sessionDate;
          const lastSessionDate = unassignedSessions[unassignedSessions.length - 1]?.sessionDate;

          this.openUnassignedSessionsList(cls, firstSessionDate, lastSessionDate);
        },
        error: () => {
          this.openUnassignedSessionsList(cls);
        },
      });
  }

  private openSessionsList(cls: Class, from?: string, to?: string): void {
    this.router.navigate(['/admin/sessions'], {
      queryParams: {
        classId: cls.id,
        campusId: cls.campusId,
        courseId: cls.courseId,
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
      },
    });
  }

  private openUnassignedSessionsList(cls: Class, from?: string, to?: string): void {
    this.router.navigate(['/admin/sessions'], {
      queryParams: {
        classId: cls.id,
        campusId: cls.campusId,
        courseId: cls.courseId,
        assignmentStatus: 'unassigned',
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
      },
    });
  }

  protected confirmToggleActive(cls: Class): void {
    if (cls.isActive) {
      const ref = this.dialogService.open(DeactivateClassDialogComponent, {
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: this.overlayContainer || 'body',
        data: { cls },
      });
      if (ref)
        ref.onClose.subscribe((result) => {
          if (result) this.loadAll({ rows: true });
        });
    } else {
      this.openConfirmDialog(
        '恢復開班',
        {
          message: `確定要讓「${cls.name}」恢復開班嗎？`,
          acceptLabel: '恢復開班',
          rejectLabel: '取消',
          acceptSeverity: 'success',
        },
        () => {
          this.classesService.toggleActive(cls.id).subscribe({
            next: () => {
              this.loadAll({ rows: true });
              this.messageService.add({
                severity: 'success',
                summary: '已恢復開班',
                detail: `「${cls.name}」恢復開班`,
              });
            },
            error: (err) => {
              this.messageService.add({
                severity: 'error',
                summary: '啟用失敗',
                detail: err.error?.error || '請稍後再試',
              });
            },
          });
        },
      );
    }
  }

  protected confirmDeleteClass(cls: Class): void {
    if (cls.hasPastSessions) {
      this.openConfirmDialog(
        '無法刪除',
        {
          message: `「${cls.name}」已有歷史課堂記錄，無法刪除。是否改為停用？`,
          acceptLabel: '停用',
          rejectLabel: '取消',
          acceptSeverity: 'warn',
        },
        () => {
          this.classesService.toggleActive(cls.id).subscribe({
            next: () => {
              this.loadAll({ rows: true });
              this.messageService.add({
                severity: 'success',
                summary: '已停用',
                detail: `「${cls.name}」已停用`,
              });
            },
            error: (err) => {
              this.messageService.add({
                severity: 'error',
                summary: '停用失敗',
                detail: err.error?.error || '請稍後再試',
              });
            },
          });
        },
      );
      return;
    }

    this.openConfirmDialog(
      '確認刪除',
      {
        message: `確定要刪除班級「${cls.name}」嗎？此操作無法復原。`,
        acceptLabel: '刪除',
        rejectLabel: '取消',
        acceptSeverity: 'danger',
      },
      () => {
        // 等伺服器確認才淡出（悲觀刪除，同上）：有歷史課堂、堂數包、帳單都會擋（#1652），
        // 而且刪班會連帶刪課堂與報名，同頁課程的班數、人數都會變 —— 成功後重抓對齊
        this.classesService.delete(cls.id).subscribe({
          next: () => {
            this.viewTransition(
              () => this.classes.update((list) => list.filter((c) => c.id !== cls.id)),
              { rows: true },
            );
            this.loadAll({ quiet: true, rows: true });
            this.messageService.add({
              severity: 'success',
              summary: '刪除成功',
              detail: `「${cls.name}」及其關聯資料已刪除`,
            });
          },
          error: (err) => {
            if (err.error?.code === 'HAS_INVOICE_ITEMS') {
              this.offerDeactivate([cls], `「${cls.name}」已經有帳單，不能刪除`);
              return;
            }
            this.messageService.add({
              severity: 'error',
              summary: '刪除失敗',
              detail: err.error?.error || '請稍後再試',
            });
          },
        });
      },
    );
  }

  /**
   * 有帳單的班不能刪（#1652，使用者裁定）—— 給停用的入口。用 `batchSetActive(…, false)` 而不是
   * `toggleActive`：後者是翻轉，對已停用的班會變成「啟用」。全都已停用就只說明、不給按鈕。
   */
  private offerDeactivate(classes: Class[], reason: string): void {
    const active = classes.filter((cl) => cl.isActive);
    if (active.length === 0) {
      this.messageService.add({ severity: 'error', summary: '無法刪除', detail: reason });
      return;
    }
    this.openConfirmDialog(
      '無法刪除',
      {
        message: `${reason}。是否改為停用？`,
        acceptLabel: '停用',
        rejectLabel: '取消',
        acceptSeverity: 'warn',
      },
      () => {
        this.classesService
          .batchSetActive(
            active.map((cl) => cl.id),
            false,
          )
          .subscribe({
            next: () => {
              this.loadAll({ rows: true });
              this.messageService.add({
                severity: 'success',
                summary: '已停用',
                detail: active.map((cl) => `「${cl.name}」`).join('、') + '已停用',
              });
            },
            error: (err) => {
              this.messageService.add({
                severity: 'error',
                summary: '停用失敗',
                detail: err.error?.error || '請稍後再試',
              });
            },
          });
      },
    );
  }

  // ================================================================
  // Helpers
  // ================================================================

  private openConfirmDialog(header: string, data: ConfirmDialogData, onAccept: () => void): void {
    const ref = this.dialogService.open(ConfirmDialogComponent, {
      header,
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data,
    });
    if (!ref) return;
    ref.onClose.subscribe((result) => {
      if (result) onAccept();
    });
  }

  /** 課程列「N 個班」後面的「，開班中 j」／「，都沒有在開」（D1–D3）；班級讀不到時整欄空白（D10） */
  protected openClassSuffix(group: CourseGroup): string {
    return classCountSuffix(this.classTotal(group.course), this.openCount(group.course));
  }

  /**
   * 這門課被「含歷史班級」關掉而沒列出來的已結束班數（A6「另有 N 個已結束的班…」）。
   * 數字來自列表 API 的 `endedClassCount`（套分校範圍）；已經打開「含歷史班級」就是 0 —— 它們都列在下面了。
   * 沒給（舊後端）也是 0，不用前端列出的班去猜。
   */
  protected hiddenEndedCount(group: CourseGroup): number {
    return this.showHistorical() ? 0 : (group.course.endedClassCount ?? 0);
  }

  /** 這門課需介入的班數（D5 的 ⚠） */
  protected courseInterventionCount(group: CourseGroup): number {
    return this.interventionClasses().filter((cl) => cl.courseId === group.course.id).length;
  }

  protected getWeekdayLabel(weekday: number): string {
    return ['', '週一', '週二', '週三', '週四', '週五', '週六', '週日'][weekday] ?? '';
  }

  protected getScheduleSummary(schedules: Schedule[] | undefined): string {
    if (!schedules || schedules.length === 0) return '';
    const items = schedules.map(
      (s) =>
        `${this.getWeekdayLabel(s.weekday)} ${s.startTime.substring(0, 5)}–${s.endTime.substring(0, 5)}${` · ${s.teacherName ?? '還沒排老師'}`}`,
    );

    const maxVisible = this.isMobile() ? 1 : 2;

    if (items.length <= maxVisible) {
      return items.join('、');
    }

    return `${items.slice(0, maxVisible).join('、')} (+${items.length - maxVisible})`;
  }

  protected getCampusName(campusId: string): string {
    return this.campuses().find((c) => c.id === campusId)?.name ?? '未知分校';
  }
}
