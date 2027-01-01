import { SystemClockService } from '@core/system-clock.service';
import { AuthService } from '@core/auth.service';
import { MessageService } from 'primeng/api';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter, Router } from '@angular/router';
import { signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { PullToRefreshDirective } from '@shared/directives/pull-to-refresh.directive';
import { BehaviorSubject, of, Subject, throwError } from 'rxjs';
import { Location } from '@angular/common';
import { vi } from 'vitest';
import { addDays, format, parseISO } from 'date-fns';
import { AttendanceService, type AttendanceSessionListResponse } from '@core/attendance.service';
import { ClassesService } from '@core/classes.service';
import { CoursesService } from '@core/courses.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SessionsService, type Session, type SessionQueryParams } from '@core/sessions.service';
import type { Staff } from '@core/staff.service';
import { StudentsService } from '@core/students.service';

import { SessionsPage } from './sessions.page';
import { CampusContextService } from '@core/campus-context.service';
import { SessionAssignDialogComponent } from './dialogs/session-assign-dialog/session-assign-dialog.component';
import { AttendanceRosterPanelComponent } from '@shared/components/attendance-roster-panel/attendance-roster-panel.component';
import { SessionDetailDialogComponent } from './dialogs/session-detail-dialog/session-detail-dialog.component';
import { AuditLogDialogComponent } from '@shared/components/audit-log-dialog/audit-log-dialog.component';
import { SessionAddMakeupDialogComponent } from './dialogs/session-add-makeup-dialog/session-add-makeup-dialog.component';
import { ConfirmDialogComponent } from '@shared/components/confirm-dialog/confirm-dialog.component';
import { SessionMakeupDialogComponent } from './dialogs/session-makeup-dialog/session-makeup-dialog.component';
import { SessionAdvancedFiltersDialogComponent } from '@shared/components/session-advanced-filters-dialog/session-advanced-filters-dialog.component';

describe('SessionsPage', () => {
  let component: SessionsPage;
  let fixture: ComponentFixture<SessionsPage>;
  let router: Router;
  let routeQueryParams: Record<string, string>;
  const routeFragment = new BehaviorSubject<string | null>(null);
  const refDataMock = {
    campuses: signal<{ id: string; name: string }[]>([]),
    teachers: signal<Staff[]>([]),
    loadCampuses: vi.fn(),
    loadTeachers: vi.fn(),
  };
  const makeListResponse = (data: Session[] = []) => ({
    data,
    meta: {
      total: data.length,
      page: 1,
      pageSize: 20,
      totalPages: Math.max(1, Math.ceil(data.length / 20)),
    },
  });
  const sessionsServiceMock = {
    list: vi.fn(() => of(makeListResponse())),
    listChanges: vi.fn(() => of({ data: [], meta: { total: 0, page: 1, pageSize: 100 } })),
    batchAssignTeacher: vi.fn(() =>
      of({ updated: 0, skippedConflicts: 0, skippedNotEligible: 0, conflicts: [], dryRun: true }),
    ),
    batchUpdateTime: vi.fn(() =>
      of({ updated: 0, skipped: 0, processableIds: [], conflicts: [], dryRun: true }),
    ),
    batchCancel: vi.fn(() =>
      of({ updated: 0, skipped: 0, processableIds: [], conflicts: [], dryRun: true }),
    ),
    batchUncancel: vi.fn(() =>
      of({ updated: 0, skipped: 0, processableIds: [], conflicts: [], dryRun: true }),
    ),
  };
  const attendanceServiceMock = {
    sessions: vi.fn(() =>
      of<AttendanceSessionListResponse>({
        data: [],
        meta: { total: 0, page: 1, pageSize: 1000, totalPages: 1 },
      }),
    ),
  };
  const studentsServiceMock = {
    list: vi.fn(() =>
      of({
        data: [
          {
            id: 'student-1',
            orgId: 'org-1',
            name: '王小明',
            grade: 'J1',
            school: '測試國中',
            birthday: null,
            gender: null,
            phone: null,
            email: null,
            address: null,
            emergencyContactName: null,
            emergencyContactPhone: null,
            notes: null,
            isActive: true,
            parentNames: ['王爸爸'],
            campusNames: ['示範分校'],
            hasEnrollments: true,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        summary: { total: 1, activeCount: 1 },
        meta: { total: 1, page: 1, pageSize: 100, totalPages: 1 },
      }),
    ),
  };
  const enrollmentsServiceMock = {
    list: vi.fn(() =>
      of({
        data: [] as Array<{ classId: string }>,
        meta: { total: 0, page: 1, pageSize: 100, totalPages: 1 },
      }),
    ),
  };

  // 元件的預設日期範圍是台灣時間的這個月，而本檔所有 fixture
  // 都是 2026-04。不凍結時鐘的話，這支測試只有 2026 年 4 月會通過。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] }); // 只假造 Date，setTimeout 保持真實，否則 whenStable 會卡住
    vi.setSystemTime(new Date('2026-04-15T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(async () => {
    routeQueryParams = {};
    routeFragment.next(null);
    // 頂欄分校記在 localStorage（CampusContextService）—— 不清的話上一條測試選的分校會漏到下一條
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    sessionsServiceMock.list.mockClear();
    sessionsServiceMock.batchAssignTeacher.mockClear();
    sessionsServiceMock.batchUpdateTime.mockClear();
    sessionsServiceMock.batchCancel.mockClear();
    sessionsServiceMock.batchUncancel.mockClear();
    attendanceServiceMock.sessions.mockClear();
    studentsServiceMock.list.mockClear();
    enrollmentsServiceMock.list.mockClear();

    await TestBed.configureTestingModule({
      imports: [SessionsPage],
      providers: [
        MessageService,
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            fragment: routeFragment.asObservable(),
            get snapshot() {
              return { queryParams: routeQueryParams };
            },
          },
        },
        {
          provide: ReferenceDataService,
          useValue: refDataMock,
        },
        {
          provide: CoursesService,
          useValue: { list: () => of({ data: [] }) },
        },
        {
          provide: ClassesService,
          useValue: { list: () => of({ data: [] }) },
        },
        {
          provide: SessionsService,
          useValue: sessionsServiceMock,
        },
        {
          provide: AttendanceService,
          useValue: attendanceServiceMock,
        },
        {
          provide: StudentsService,
          useValue: studentsServiceMock,
        },
        {
          provide: EnrollmentsService,
          useValue: enrollmentsServiceMock,
        },
      ],
    }).compileComponents();

    TestBed.inject(AuthService)['_permissions'].set(['view_reports']); // 看得到操作紀錄（#3394）
    fixture = TestBed.createComponent(SessionsPage);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('page', {
      label: 'Test',
      relativePath: '',
      absolutePath: '',
      role: undefined,
      icon: '',
      showInMenu: true,
    });
    router = TestBed.inject(Router);
    await fixture.whenStable();
  });

  it('日常頁：頂欄沒有「全部分校」（#1607）', () => {
    const ctx = TestBed.inject(CampusContextService);
    expect(ctx.inUse()).toBe(true);
    expect(ctx.allowAll()).toBe(false);
  });

  // #3114：色面寫這頁在看哪個分校（一個出口 app-campus-scope-line）
  it('#3114：色面副行寫「只顯示 景美分校 的課表 · 切換分校」', () => {
    TestBed.inject(ReferenceDataService).campuses.set([
      { id: 'c3114-a', name: '文山旗艦校' },
      { id: 'c3114-b', name: '景美分校' },
    ] as never);
    TestBed.inject(CampusContextService).select('c3114-b');
    fixture.detectChanges();
    const scopeLine = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="campus-scope-line"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim();
    expect(scopeLine()).toBe('只顯示 景美分校 的課表 · 切換分校');
    // c3114-cleanup：分校清單與頂欄選擇不漏到下一條（localStorage 跨測試留著）
    TestBed.inject(ReferenceDataService).campuses.set([] as never);
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  // R34（#3371）：台北 4/15 00:30，UTC 還是 4/14 —— 「今天」要看台灣，不看裝置
  it('台灣剛跨日：開在台灣的今天、今天的課能點名、明天的不能；現在線是台灣的時刻', async () => {
    vi.setSystemTime(new Date('2026-04-14T16:30:00Z'));
    TestBed.inject(SystemClockService)['ticker'].update((n) => n + 1); // 時鐘每秒才重算一次
    sessionsServiceMock.list.mockClear();
    const late = TestBed.createComponent(SessionsPage);
    late.componentRef.setInput('page', { label: 'Test', absolutePath: '' });
    await late.whenStable();
    expect(sessionsServiceMock.list).toHaveBeenCalledWith(
      expect.objectContaining({ from: '2026-04-15' }),
    );
    const c = late.componentInstance as unknown as {
      now: () => Date;
      dayName: () => string;
      contextSession: { set: (value: Session) => void };
      contextMenuItems: () => Array<{ label?: string; disabled?: boolean }>;
    };
    expect(c.dayName()).toBe('今天');
    expect([c.now().getHours(), c.now().getMinutes()]).toEqual([0, 30]);
    const locked = (sessionDate: string) => {
      c.contextSession.set({
        id: 's',
        sessionDate,
        startTime: '09:00',
        endTime: '10:00',
        status: 'scheduled',
        eventId: 'ev',
      } as unknown as Session);
      return c.contextMenuItems().find((i) => i.label === '管理出勤狀況')?.disabled;
    };
    expect([locked('2026-04-15'), locked('2026-04-16')]).toEqual([false, true]);
  });

  it('openAssignSingle should open assign dialog without calling API immediately', () => {
    const session = {
      id: '00000000-0000-0000-0000-000000000001',
      classId: '00000000-0000-0000-0000-000000000002',
      className: '數學A',
      sessionDate: '2026-03-07',
      startTime: '09:00',
      endTime: '11:00',
      teacherId: null,
      teacherName: null,
      status: 'scheduled',
      assignmentStatus: 'unassigned',
    } as Session;

    const dialogOpenSpy = vi
      .spyOn(
        (component as unknown as { dialogService: { open: (...args: unknown[]) => unknown } })
          .dialogService,
        'open',
      )
      .mockReturnValue({ onClose: of(undefined) });

    (component as unknown as { openAssignSingle: (target: Session) => void }).openAssignSingle(
      session,
    );

    expect(dialogOpenSpy).toHaveBeenCalledTimes(1);
    expect(dialogOpenSpy).toHaveBeenCalledWith(
      SessionAssignDialogComponent,
      expect.objectContaining({
        // 標題改在共用殼裡（#2290），開窗不再帶 header
        showHeader: false,
        data: expect.objectContaining({ session }),
      }),
    );
    expect(sessionsServiceMock.batchAssignTeacher).not.toHaveBeenCalled();
  });

  it('availableTeachers should keep all eligible teachers after selecting course', () => {
    TestBed.inject(CampusContextService).select('campus-1');
    (
      component as unknown as {
        selectedCampusIds: { set: (value: string[]) => void };
        selectedCourseIds: { set: (value: string[]) => void };
      }
    ).selectedCourseIds.set(['course-math']);

    (
      component as unknown as {
        courses: {
          set: (value: Array<{ id: string; campusId: string; subjectId: string }>) => void;
        };
      }
    ).courses.set([{ id: 'course-math', campusId: 'campus-1', subjectId: 'subject-math' }]);

    refDataMock.teachers.set([
      {
        id: 'teacher-a',
        userId: 'user-a',
        orgId: 'org-1',
        displayName: 'Teacher A',
        phone: null,
        email: 'a@example.com',
        birthday: null,
        notes: null,
        subjectIds: ['subject-math'],
        subjectNames: ['Math'],
        status: 'active',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        campusIds: ['campus-1'],
        roles: ['teacher'],
        permissions: [],
        isOwner: false,
        campusUnassigned: false,
      },
      {
        id: 'teacher-b',
        userId: 'user-b',
        orgId: 'org-1',
        displayName: 'Teacher B',
        phone: null,
        email: 'b@example.com',
        birthday: null,
        notes: null,
        subjectIds: ['subject-math'],
        subjectNames: ['Math'],
        status: 'active',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        campusIds: ['campus-1'],
        roles: ['teacher'],
        permissions: [],
        isOwner: false,
        campusUnassigned: false,
      },
    ]);

    (
      component as unknown as {
        sessions: { set: (value: Session[]) => void };
      }
    ).sessions.set([
      {
        id: 'session-1',
        classId: 'class-1',
        className: 'A班',
        courseId: 'course-math',
        courseName: '國文課',
        campusId: 'campus-1',
        campusName: '示範分校',
        sessionDate: '2026-03-09',
        startTime: '09:00',
        endTime: '11:00',
        teacherId: 'teacher-a',
        teacherName: 'Teacher A',
        status: 'scheduled',
        assignmentStatus: 'assigned',
        hasChanges: false,
      },
      {
        id: 'session-2',
        classId: 'class-1',
        className: 'A班',
        courseId: 'course-math',
        courseName: '國文課',
        campusId: 'campus-1',
        campusName: '示範分校',
        sessionDate: '2026-03-16',
        startTime: '09:00',
        endTime: '11:00',
        teacherId: null,
        teacherName: null,
        status: 'scheduled',
        assignmentStatus: 'unassigned',
        hasChanges: false,
      },
    ]);

    const availableTeachers = (
      component as unknown as { availableTeachers: () => Staff[] }
    ).availableTeachers();

    expect(availableTeachers.map((teacher) => teacher.id)).toEqual(['teacher-a', 'teacher-b']);
  });

  it('一進來是今天的課表（單日甘特），沒有任何生效中的條件', async () => {
    await fixture.whenStable();

    const listDateRange = (component as unknown as { listDateRange: () => Date[] }).listDateRange();
    const activeFilterCount = (
      component as unknown as { activeFilterCount: () => number }
    ).activeFilterCount();
    const hasActiveFilters = (
      component as unknown as { hasActiveFilters: () => boolean }
    ).hasActiveFilters();

    expect(listDateRange).toHaveLength(2);
    // #1174 Q2：甘特預設**顯示停課**（三種狀態全選），所以沒有任何東西被濾掉 —— 0 才是真的。
    // （#640 之前的預設會濾掉停課，那時這裡是 1。）
    expect(activeFilterCount).toBe(0);
    expect(hasActiveFilters).toBe(false);
    expect((component as unknown as { mode: () => string }).mode()).toBe('day');
  });

  // 換天會離開批次模式（12-05），見「批次處理」那組
  it('換天：只查那一天', () => {
    const c = component as unknown as { setDay: (d: Date) => void };
    c.setDay(new Date(2026, 9, 6));
    expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ from: '2026-10-06', to: '2026-10-06' }),
    );
  });

  // 12-05 擁有者：週總覽獨立成頁，課表永遠單日；舊網址帶 mode=week 也照單日
  it('沒有日／週切換：?mode=week 進來仍是單日、查那一天；工具列有「週總覽」鈕帶著篩選', async () => {
    routeQueryParams = { mode: 'week', day: '2026-10-07', courses: 'co1' };
    fixture = TestBed.createComponent(SessionsPage);
    fixture.componentRef.setInput('page', { label: 'Test' });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const c = fixture.componentInstance as unknown as { mode: () => string };
    expect(c.mode()).toBe('day');
    expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ from: '2026-10-07', to: '2026-10-07', courseIds: ['co1'] }),
    );
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[aria-label="檢視"]')).toBeNull();
    expect(el.textContent).not.toMatch(/(^|\s)週(\s|$)/);
    const link = el.querySelector<HTMLAnchorElement>('[data-testid="week-page-link"]')!;
    expect(link.textContent!.trim()).toBe('週總覽');
    expect(link.classList.contains('max-wide:hidden')).toBe(true);
    // 擁有者 12-05：桌機第一列只有 ‹ 本週 ›＋日期條；「週總覽」是第二列左端、跟「篩選」同款的鈕，右端是工具
    const strip = el.querySelector('[data-part="week-row"]')!;
    const firstRow = strip.parentElement!;
    expect(firstRow.classList.contains('wide:basis-full')).toBe(true);
    expect(
      Array.from(firstRow.children).map(
        (c) => c.getAttribute('aria-label') ?? c.getAttribute('data-part'),
      ),
    ).toEqual(['換週', 'week-row']);
    const tools = el.querySelector('[data-testid="toolbar-filter"]')!.parentElement!;
    expect(link.previousElementSibling).toBe(firstRow);
    // 中間夾手機專用的分隔線（桌機 hidden），其後才是工具
    expect(link.nextElementSibling!.getAttribute('data-part')).toBe('toolbar-divider');
    expect(link.nextElementSibling!.nextElementSibling).toBe(tools);
    expect(tools.classList.contains('ml-auto')).toBe(true);
    expect(link.classList.contains('tbar-control')).toBe(true);
    expect(link.querySelector('i.pi-calendar')).not.toBeNull();
    const href = new URL(link.href);
    expect(href.pathname).toBe('/admin/sessions/week');
    expect(href.searchParams.get('from')).toBe('2026-10-05');
    expect(href.searchParams.get('courses')).toBe('co1');
  });

  it('週總覽篩選選了日期區間（?dateFrom&dateTo）：進篩選結果、查那段日期', async () => {
    routeQueryParams = { dateFrom: '2026-12-01', dateTo: '2026-12-31', teachers: 't1' };
    fixture = TestBed.createComponent(SessionsPage);
    fixture.componentRef.setInput('page', { label: 'Test' });
    fixture.detectChanges();
    await fixture.whenStable();
    expect((fixture.componentInstance as unknown as { mode: () => string }).mode()).toBe('results');
    expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ from: '2026-12-01', to: '2026-12-31', teacherIds: ['t1'] }),
    );
  });

  // #1641 項 3：換週／換日資料套上時依方向淡入；從篩選結果切回單日是模式切換，不給方向
  it('換週／換日給方向；從篩選結果點一天（切回單日）不給', () => {
    const c = component as unknown as {
      setDay: (d: Date) => void;
      mode: { set: (v: 'day' | 'results') => void };
      shiftWeek: (n: number) => void;
      contentMotion: () => { dir: string } | null;
    };
    c.setDay(new Date(2026, 9, 7));
    c.shiftWeek(1); // → 10/12 週一
    expect(c.contentMotion()?.dir).toBe('forward');
    c.setDay(new Date(2026, 9, 9));
    expect(c.contentMotion()?.dir).toBe('back');
    c.mode.set('results');
    const before = c.contentMotion();
    c.setDay(new Date(2026, 9, 16));
    expect(c.contentMotion()).toBe(before);
  });

  describe('切日只重畫一次', () => {
    type D = {
      day: () => Date;
      pendingDay: () => Date;
      setDay: (d: Date) => void;
      sessions: () => unknown[];
    };
    const d = () => component as unknown as D;
    const ymd = (x: Date) => x.toISOString().slice(0, 10).length && x.getDate();
    const lastCall = () =>
      (sessionsServiceMock.list.mock.calls.at(-1) as unknown as [{ from: string }])[0].from;

    it('資料回來前 day() 不動、pendingDay 先走；回來後一起變', async () => {
      await fixture.whenStable();
      const before = d().day().getDate();
      const gate = new Subject<ReturnType<typeof makeListResponse>>();
      sessionsServiceMock.list.mockReturnValueOnce(gate as never);
      d().setDay(addDays(d().pendingDay(), 1));
      expect(d().day().getDate()).toBe(before);
      expect(ymd(d().pendingDay())).toBe(before + 1);
      gate.next(makeListResponse());
      expect(d().day().getDate()).toBe(before + 1);
      expect(d().pendingDay().getDate()).toBe(before + 1);
    });

    it('連點兩次：第一支作廢、只認最後一次，且走兩天', async () => {
      await fixture.whenStable();
      const before = d().day().getDate();
      const g1 = new Subject<ReturnType<typeof makeListResponse>>();
      const g2 = new Subject<ReturnType<typeof makeListResponse>>();
      sessionsServiceMock.list.mockReturnValueOnce(g1 as never).mockReturnValueOnce(g2 as never);
      d().setDay(addDays(d().pendingDay(), 1));
      d().setDay(addDays(d().pendingDay(), 1));
      g1.next(makeListResponse()); // 舊的晚到：不能蓋掉新的
      expect(d().day().getDate()).toBe(before);
      g2.next(makeListResponse());
      expect(d().day().getDate()).toBe(before + 2);
      expect(lastCall()).toContain(String(before + 2));
    });

    it('失敗：pendingDay 退回目前顯示的那天', async () => {
      await fixture.whenStable();
      const before = d().day().getDate();
      sessionsServiceMock.list.mockReturnValueOnce(throwError(() => new Error('x')) as never);
      d().setDay(addDays(d().pendingDay(), 1));
      expect(d().day().getDate()).toBe(before);
      expect(d().pendingDay().getDate()).toBe(before);
    });
  });

  describe('批次處理（12-05 擁有者：勾課就在眼前的清單上）', () => {
    const ses = (id: string, over: Partial<Session> = {}) =>
      ({
        id,
        classId: 'c1',
        className: '數學A',
        courseId: 'co',
        campusId: 'ca',
        sessionDate: '2026-04-15',
        startTime: '17:00',
        endTime: '18:00',
        teacherId: 't1',
        teacherName: '林',
        status: 'scheduled',
        assignmentStatus: 'assigned',
        hasChanges: false,
        ...over,
      }) as Session;
    type C = {
      picking: () => boolean;
      sheetOpen: () => boolean;
      mode: { set: (v: 'day' | 'results') => void };
      selectedIds: () => Set<string>;
      sessions: { set: (v: Session[]) => void };
      totalSessions: { set: (v: number) => void };
      startBatch: () => void;
      selectAllBatch: () => void;
      chooseBatchAction: (m: string) => void;
      toggleSelect: (r: { id: string; shiftKey: boolean }) => void;
      onLongPress: (id: string) => void;
      onBatchSheetClosed: () => void;
      cancelBatch: () => void;
      shiftWeek: (n: number) => void;
      dialogService: { open: (...args: unknown[]) => unknown };
      messageService: { add: (...args: unknown[]) => void };
    };
    const c = () => component as unknown as C;
    const el = () => fixture.nativeElement as HTMLElement;
    const flush = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const bar = () => el().querySelector('[data-testid="batch-bar"]');
    const barText = () => bar()?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    const barButtons = () => [...(bar()?.querySelectorAll('button') ?? [])];
    const barButton = (label: string) => barButtons().find((b) => b.textContent!.trim() === label);
    const three = () => [
      ses('a', { startTime: '09:00', endTime: '10:00' }),
      ses('b', { startTime: '10:00', endTime: '11:00' }),
      ses('c', { startTime: '13:00', endTime: '14:00' }),
    ];

    // jsdom 沒有 <dialog> 的 modal 行為：只補開關狀態與 close 事件（要做什麼面板是原生 dialog）
    const proto = HTMLDialogElement.prototype;
    const original = { showModal: proto.showModal, close: proto.close };
    beforeEach(async () => {
      proto.showModal = function (this: HTMLDialogElement) {
        this.open = true;
      };
      proto.close = function (this: HTMLDialogElement) {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new Event('close'));
      };
      await flush();
      sessionsServiceMock.list.mockClear();
    });
    afterEach(() => Object.assign(proto, original));

    it('日檢視按「批次處理」：眼前每堂都勾起、底部列浮出（沒有全勾），不另外查課、不開面板', async () => {
      c().sessions.set(three());
      await flush();
      const btn = el().querySelector<HTMLButtonElement>('[data-testid="toolbar-batch"]')!;
      expect(btn.textContent!.trim()).toBe('批次處理');
      btn.click();
      await flush();
      expect(c().picking()).toBe(true);
      expect(c().sheetOpen()).toBe(false);
      expect([...c().selectedIds()].sort()).toEqual(['a', 'b', 'c']);
      expect(sessionsServiceMock.list).not.toHaveBeenCalled();
      expect(btn.textContent!.trim()).toBe('已勾 3 堂');
      expect(barText()).toContain('已勾 3 堂');
      expect(barButtons().map((b) => b.textContent!.trim())).toEqual(['取消', '要做什麼']);
      // 左右滑翻頁靠這個標記把它釘在頁上一起滑（#3200）；拿掉的話拖動時它會黏在畫面上
      expect(bar()!.hasAttribute('data-fixed-dock')).toBe(true);
    });

    it('篩選結果：預設不勾、有全勾；底部列寫「篩選中 M 堂」，清單沒列完時請他縮短日期', async () => {
      c().mode.set('results');
      c().sessions.set(three());
      c().totalSessions.set(3);
      await flush();
      c().startBatch();
      await flush();
      expect(c().selectedIds().size).toBe(0);
      expect(barText()).toContain('已勾 0 堂 · 篩選中 3 堂');
      expect(barText()).not.toContain('縮短日期');
      c().totalSessions.set(820);
      await flush();
      expect(barText()).toContain('篩選中 820 堂');
      expect(barText()).toContain('只列前 500 堂，縮短日期再做');
    });

    it('篩選結果沒列完（#3598）：清單上方說只列前幾堂；列完了不寫', async () => {
      const capped = () => el().querySelector('[data-testid="result-capped"]')?.textContent?.trim();
      c().mode.set('results');
      c().sessions.set(three());
      c().totalSessions.set(3);
      await flush();
      expect(capped()).toBeUndefined();
      c().totalSessions.set(820);
      await flush();
      expect(capped()).toBe('符合的太多，只列前 3 堂，請縮小日期或加篩選');
    });

    it('批次中按工具列那顆：已勾 0 堂不開「要做什麼」，勾了才開', async () => {
      c().mode.set('results');
      c().sessions.set(three());
      await flush();
      const btn = el().querySelector<HTMLButtonElement>('[data-testid="toolbar-batch"]')!;
      btn.click();
      await flush();
      expect(c().picking()).toBe(true);
      expect(c().selectedIds().size).toBe(0);
      btn.click();
      await flush();
      expect(btn.textContent!.trim()).toBe('已勾 0 堂');
      expect(c().sheetOpen()).toBe(false);
      c().toggleSelect({ id: 'b', shiftKey: false });
      await flush();
      btn.click();
      await flush();
      expect(c().sheetOpen()).toBe(true);
    });

    it('〔要做什麼〕開面板只選動作；選「停課」→ 開表單，帶勾著的這幾堂', async () => {
      c().sessions.set(three());
      await flush();
      c().startBatch();
      c().toggleSelect({ id: 'b', shiftKey: false });
      await flush();
      barButton('要做什麼')!.click();
      await flush();
      expect(c().sheetOpen()).toBe(true);
      expect(bar()).toBeNull();
      const open = vi.spyOn(c().dialogService, 'open').mockReturnValue({ onClose: of(undefined) });
      c().chooseBatchAction('cancel');
      expect(c().sheetOpen()).toBe(false);
      const data = (
        open.mock.lastCall![1] as {
          data: { sessionIds: string[]; sessions: Session[]; mode: string };
        }
      ).data;
      expect(data.mode).toBe('cancel');
      expect([...data.sessionIds].sort()).toEqual(['a', 'c']);
      expect(data.sessions.map((s) => s.id).sort()).toEqual(['a', 'c']);
    });

    it('表單「上一步」回到要做什麼；送出成功離開批次模式、toast 寫略過原因', async () => {
      c().sessions.set(three());
      await flush();
      c().startBatch();
      const open = vi.spyOn(c().dialogService, 'open');
      open.mockReturnValueOnce({ onClose: of({ action: 'back' }) });
      c().chooseBatchAction('cancel');
      expect(c().sheetOpen()).toBe(true);
      expect(c().picking()).toBe(true);

      const add = vi.spyOn(c().messageService, 'add');
      open.mockReturnValueOnce({
        onClose: of({ action: 'applied', mode: 'cancel', updated: 3, skipped: 2 }),
      });
      c().chooseBatchAction('cancel');
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ detail: '已停課 3 堂，略過 2 堂（已停課的課堂無法重複操作）' }),
      );
      expect(c().picking()).toBe(false);
      expect(c().selectedIds().size).toBe(0);

      // #3229：恢復上課時出席沒補到的人數也要講
      c().sessions.set(three());
      await flush();
      c().startBatch();
      open.mockReturnValueOnce({
        onClose: of({
          action: 'applied',
          mode: 'uncancel',
          updated: 3,
          skipped: 0,
          attendanceBackfillFailed: 4,
        }),
      });
      c().chooseBatchAction('uncancel');
      expect(add).toHaveBeenLastCalledWith(
        expect.objectContaining({
          severity: 'warn',
          detail: '已恢復上課 3 堂。4 位出席回補失敗，請重刷或補點。',
        }),
      );
    });

    it('收起面板留在批次模式；面板不再有條件或清單（不另外查課）', async () => {
      c().sessions.set(three());
      await flush();
      c().startBatch();
      await flush();
      barButton('要做什麼')!.click();
      await flush();
      const sheet = el().querySelector('app-schedule-batch-sheet')!;
      expect(sheet.querySelector('[data-field]')).toBeNull();
      expect(sheet.querySelector('input[type="checkbox"]')).toBeNull();
      c().onBatchSheetClosed();
      await flush();
      expect(c().picking()).toBe(true);
      expect(bar()).not.toBeNull();
      expect(sessionsServiceMock.list).not.toHaveBeenCalled();
    });

    it('不在批次模式點一堂的勾選框：進批次、只勾那一堂', () => {
      c().sessions.set(three());
      c().toggleSelect({ id: 'b', shiftKey: false });
      expect(c().picking()).toBe(true);
      expect([...c().selectedIds()]).toEqual(['b']);
    });

    it('Shift 勾仍然把中間的一起勾起來', () => {
      c().sessions.set([
        ses('a', { startTime: '09:00', endTime: '10:00', teacherId: 't1' }),
        ses('b', { startTime: '10:00', endTime: '11:00', teacherId: 't1' }),
        ses('c', { startTime: '09:00', endTime: '10:00', teacherId: 't2', teacherName: '王' }),
      ]);
      c().toggleSelect({ id: 'a', shiftKey: false });
      c().toggleSelect({ id: 'c', shiftKey: true });
      // 甘特順序：林老師那列（a, b）在上、王老師（c）在下 —— 中間的 b 一起勾
      expect([...c().selectedIds()].sort()).toEqual(['a', 'b', 'c']);
    });

    // 12-04 計畫席：長按是新手勢，回饋不能只靠震動
    it('手機長按一堂：進批次、只勾那堂（不開面板），列上出現勾選框、底部列升起', async () => {
      c().sessions.set(three());
      await flush();
      const mobileLabels = () =>
        Array.from(
          el().querySelectorAll('.wide\\:hidden app-schedule-list input[type="checkbox"]'),
        ).map((i) => i.closest('label')!);
      expect(mobileLabels().every((l) => l.classList.contains('hidden'))).toBe(true);
      expect(bar()).toBeNull();

      c().onLongPress('b');
      await flush();
      expect(c().picking()).toBe(true);
      expect(c().sheetOpen()).toBe(false);
      expect([...c().selectedIds()]).toEqual(['b']);
      expect(mobileLabels().length).toBeGreaterThan(0);
      expect(mobileLabels().every((l) => !l.classList.contains('hidden'))).toBe(true);
      expect(barText()).toContain('已勾 1 堂');
      expect(barText()).toContain('要做什麼');
    });

    it('長按已勾的那堂：仍勾著（長按＝進批次，不是切換）', async () => {
      c().sessions.set(three());
      c().onLongPress('a');
      c().onLongPress('a');
      await flush();
      expect([...c().selectedIds()]).toEqual(['a']);
      expect(c().picking()).toBe(true);
    });

    it('清單一換（換天）就離開批次：不帶著看不見的勾', async () => {
      c().sessions.set(three());
      await flush();
      c().startBatch();
      expect(c().selectedIds().size).toBe(3);
      c().shiftWeek(1);
      await flush();
      expect(c().picking()).toBe(false);
      expect(c().selectedIds().size).toBe(0);
    });

    it('取消：勾選清空、離開批次模式、底部列收掉', async () => {
      c().sessions.set(three());
      c().toggleSelect({ id: 'a', shiftKey: false });
      await flush();
      c().cancelBatch();
      await flush();
      expect(c().picking()).toBe(false);
      expect(c().selectedIds().size).toBe(0);
      expect(bar()).toBeNull();
    });
  });

  describe('自動重讀（12-05：30 秒安靜重讀目前範圍）', () => {
    type C = {
      mode: { set: (m: 'day' | 'results') => void };
      listDateRange: { set: (r: Date[]) => void };
      setDay: (d: Date) => void;
      startBatch: () => void;
      picking: () => boolean;
      loading: () => boolean;
      live: {
        remaining: () => number | null;
        refresh: () => void;
        refreshing: () => boolean;
        staleMinutes: () => number | null;
      };
      loadFailed: () => boolean;
      sessions: () => unknown;
    };
    const c = () => component as unknown as C;
    /** 計時器到點＝分頁回到前景那一刻的同一支 tick，不必真等 30 秒 */
    const autoTick = () => document.dispatchEvent(new Event('visibilitychange'));

    it('日檢視：重讀那一天，而且不清成讀取中', () => {
      c().setDay(new Date(2026, 9, 6));
      sessionsServiceMock.list.mockClear();
      autoTick();
      expect(sessionsServiceMock.list).toHaveBeenCalledTimes(1);
      expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ from: '2026-10-06', to: '2026-10-06' }),
      );
      expect(c().loading()).toBe(false);
    });

    it('篩選結果：重讀目前的日期範圍', () => {
      c().mode.set('results');
      c().listDateRange.set([new Date(2026, 9, 1), new Date(2026, 9, 31)]);
      sessionsServiceMock.list.mockClear();
      autoTick();
      expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ from: '2026-10-01', to: '2026-10-31' }),
      );
    });

    it('批次模式中連手動按（桌機重整鈕）也不重讀，勾選不被清掉', () => {
      c().startBatch();
      sessionsServiceMock.list.mockClear();
      c().live.refresh();
      expect(sessionsServiceMock.list).not.toHaveBeenCalled();
      expect(c().picking()).toBe(true);
    });

    // #3192 底部列分頁常駐：離開時被收進快取、不銷毀
    it('分頁常駐：pause 後自動重讀不打；resume 立刻安靜重讀一次（不清成讀取中）', () => {
      const page = component as unknown as { onTabPause(): void; onTabResume(): void };
      c().setDay(new Date(2026, 9, 6));
      page.onTabPause();
      sessionsServiceMock.list.mockClear();
      autoTick();
      expect(sessionsServiceMock.list).not.toHaveBeenCalled();
      page.onTabResume();
      expect(sessionsServiceMock.list).toHaveBeenCalledTimes(1);
      expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ from: '2026-10-06', to: '2026-10-06' }),
      );
      expect(c().loading()).toBe(false);
    });

    it('分頁常駐：離開期間頂欄分校換走又換回——回來只安靜重讀那一次（不當成換分校）', () => {
      const page = component as unknown as { onTabPause(): void; onTabResume(): void };
      const ctx = TestBed.inject(CampusContextService);
      ctx.select('campus-1');
      TestBed.tick();
      fixture.detectChanges();
      page.onTabPause();
      ctx.select('campus-2');
      ctx.id(); // 殼的頂欄一直在讀，這裡替它讀一下
      ctx.select('campus-1');
      sessionsServiceMock.list.mockClear();
      page.onTabResume();
      TestBed.tick();
      fixture.detectChanges();
      expect(sessionsServiceMock.list).toHaveBeenCalledTimes(1);
      localStorage.removeItem('clessia.campusContext');
      localStorage.removeItem('clessia.campusContext.single');
    });

    // #3196 二讀：頂欄全部分校時，全域分校會隨在用的頁跳（日常頁＝第一間、報表頁＝全部）
    it('分頁常駐：全部分校下切到報表頁（中間跑過變更偵測）——背後不重讀；回來只安靜重讀一次', () => {
      const page = component as unknown as { onTabPause(): void; onTabResume(): void };
      const ref = TestBed.inject(ReferenceDataService);
      const ctx = TestBed.inject(CampusContextService);
      ref.campuses.set([
        { id: 'campus-1', name: '東區分校' },
        { id: 'campus-2', name: '西區分校' },
      ] as never);
      ctx.select(null);
      TestBed.tick();
      fixture.detectChanges();
      page.onTabPause();
      const report = TestBed.runInInjectionContext(() => ctx.use({ allowAll: true }));
      sessionsServiceMock.list.mockClear();
      TestBed.tick();
      fixture.detectChanges();
      expect(ctx.id()).toBeNull();
      expect(sessionsServiceMock.list).not.toHaveBeenCalled();
      report.pause();
      page.onTabResume();
      TestBed.tick();
      fixture.detectChanges();
      expect(sessionsServiceMock.list).toHaveBeenCalledTimes(1);
      expect(c().loading()).toBe(false);
      ref.campuses.set([] as never);
    });

    it('分頁常駐：批次勾選中回來不重讀（勾選不被清掉）', () => {
      const page = component as unknown as { onTabPause(): void; onTabResume(): void };
      c().startBatch();
      page.onTabPause();
      sessionsServiceMock.list.mockClear();
      page.onTabResume();
      expect(sessionsServiceMock.list).not.toHaveBeenCalled();
      expect(c().picking()).toBe(true);
    });

    it('安靜重讀不把課表清成讀取中（請求還沒回的那段）', () => {
      sessionsServiceMock.list.mockReturnValueOnce(new Subject());
      autoTick();
      expect(c().loading()).toBe(false);
    });

    it('安靜重讀失敗：留著舊資料、不換成失敗頁；連 2 輪失敗才出「資料舊了」', async () => {
      await Promise.resolve(); // 初次載入那輪先收完

      const before = c().sessions();
      sessionsServiceMock.list.mockReturnValue(throwError(() => new Error('boom')));
      autoTick();
      await Promise.resolve();
      expect(c().loadFailed()).toBe(false);
      expect(c().sessions()).toBe(before);
      expect(c().live.staleMinutes()).toBeNull();
      autoTick();
      await Promise.resolve();
      expect(c().live.staleMinutes()).not.toBeNull();
      sessionsServiceMock.list.mockReset();
      sessionsServiceMock.list.mockImplementation(() => of(makeListResponse()));
    });

    it('讀取包在 live.track：手動重讀時鈕會轉', () => {
      sessionsServiceMock.list.mockReturnValueOnce(new Subject());
      c().live.refresh();
      expect(c().live.refreshing()).toBe(true);
    });

    it('換範圍時舊範圍還沒回的請求被丟掉，不蓋掉新範圍', () => {
      const oldRange = new Subject<ReturnType<typeof makeListResponse>>();
      sessionsServiceMock.list.mockReturnValueOnce(oldRange);
      autoTick(); // 舊範圍（今天）的重讀還沒回
      const next = makeListResponse();
      sessionsServiceMock.list.mockReturnValueOnce(of(next));
      c().setDay(new Date(2026, 9, 6));
      expect(c().sessions()).toBe(next.data);
      oldRange.next({ ...makeListResponse(), data: [] }); // 晚到的舊回應
      expect(c().sessions()).toBe(next.data);
    });

    it('色面掛了手機下拉、桌機工具列有倒數鈕', () => {
      fixture.detectChanges();
      expect(fixture.debugElement.query(By.directive(PullToRefreshDirective))).not.toBeNull();
      expect(
        fixture.nativeElement.querySelector('app-page-open app-live-refresh-controls'),
      ).not.toBeNull();
      expect(fixture.nativeElement.querySelector('app-live-refresh-button')).not.toBeNull();
    });

    it('倒數藥丸只在桌機工具列；管理端手機不放（色面上沒有，#3154 盤點表預覽修正 1）', () => {
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const pills = Array.from(el.querySelectorAll('app-live-refresh-button')) as HTMLElement[];
      expect(pills).toHaveLength(1);
      const [bar] = pills;
      // 手機：色面上沒有、工具列那顆藏著
      expect(el.querySelector('app-page-open app-live-refresh-button')).toBeNull();
      expect(bar.classList).toContain('max-wide:hidden');
      // 桌機：工具列那顆照常倒數
      expect(bar.closest('app-page-open')).toBeNull();
      expect(bar.querySelector('[data-testid="label"]')?.textContent).toMatch(/\d+ 秒後更新/);
    });

    it('批次模式中不自動重讀（勾選不被清掉），倒數顯示「—」', () => {
      c().startBatch();
      expect(c().picking()).toBe(true);
      expect(c().live.remaining()).toBeNull();
      sessionsServiceMock.list.mockClear();
      autoTick();
      expect(sessionsServiceMock.list).not.toHaveBeenCalled();
      expect(c().picking()).toBe(true);
    });
  });

  describe('頂欄分校（#1138 H2）', () => {
    it('一進來只查一次（沒選過＝全部分校，不帶 campusIds）', async () => {
      await fixture.whenStable();
      expect(sessionsServiceMock.list).toHaveBeenCalledTimes(1);
      expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ campusIds: undefined }),
      );
    });

    it('頂欄換分校：帶那間重查；課程篩選裡不屬於它的拿掉、屬於它的留著', async () => {
      await fixture.whenStable();
      const c = component as unknown as {
        courses: { set: (v: Array<{ id: string; campusId: string }>) => void };
        selectedCourseIds: { set: (v: string[]) => void; (): string[] };
      };
      c.courses.set([
        { id: 'math-a', campusId: 'campus-a' },
        { id: 'math-b', campusId: 'campus-b' },
      ]);
      c.selectedCourseIds.set(['math-a', 'math-b']);
      sessionsServiceMock.list.mockClear();

      TestBed.inject(CampusContextService).select('campus-b');
      fixture.detectChanges();
      await fixture.whenStable();

      expect(c.selectedCourseIds()).toEqual(['math-b']);
      expect(sessionsServiceMock.list).toHaveBeenCalledTimes(1);
      expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ campusIds: ['campus-b'], courseIds: ['math-b'] }),
      );
    });
  });

  it('隱藏停課：狀態收成正常＋已完成；回到課表時恢復全部', () => {
    const c = component as unknown as {
      hideCancelled: () => void;
      backToSchedule: () => void;
      selectedStatuses: () => string[];
      mode: { set: (v: string) => void; (): string };
    };
    c.hideCancelled();
    expect(c.selectedStatuses()).toEqual(['scheduled', 'completed']);
    c.mode.set('results');
    c.backToSchedule();
    expect(c.mode()).toBe('day');
    expect(c.selectedStatuses()).toEqual(['scheduled', 'completed', 'cancelled']);
  });

  // P1-6：從儀表板未點名卡連過來時，這頁要真的套用那組篩選，不是安靜地
  // 顯示預設的整月資料。用 TestBed.resetTestingModule 重建一次是因為
  // ActivatedRoute 的 query params 只在元件建立那一刻讀一次（`ngOnInit`），
  // 頂層 `beforeEach` 已經用空的 `routeQueryParams` 建過元件了
  it('帶著儀表板的 queryParams 進來時，套用日期區間、attendanceTaken、endedOnly 與 statuses 篩選', async () => {
    TestBed.resetTestingModule();
    routeQueryParams = {
      dateFrom: '2026-04-01',
      dateTo: '2026-04-15',
      attendanceTaken: 'false',
      endedOnly: 'true',
      // **刻意不是 `DEFAULT_STATUSES`（#456）。** 送 `scheduled,completed` 的話，
      // 就算這頁完全不讀這個參數、只是退回自己的預設值，這條也照樣綠——
      // 那正是這支 issue 要修的病：兩份獨立的預設值剛好相等，
      // **分歧的樣子跟正常的樣子一模一樣**。用一組不同的值才有辨識力
      statuses: 'scheduled',
    };
    sessionsServiceMock.list.mockClear();

    await TestBed.configureTestingModule({
      imports: [SessionsPage],
      providers: [
        MessageService,
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            fragment: routeFragment.asObservable(),
            get snapshot() {
              return { queryParams: routeQueryParams };
            },
          },
        },
        { provide: ReferenceDataService, useValue: refDataMock },
        { provide: CoursesService, useValue: { list: () => of({ data: [] }) } },
        { provide: ClassesService, useValue: { list: () => of({ data: [] }) } },
        { provide: SessionsService, useValue: sessionsServiceMock },
        { provide: AttendanceService, useValue: attendanceServiceMock },
        { provide: StudentsService, useValue: studentsServiceMock },
        { provide: EnrollmentsService, useValue: enrollmentsServiceMock },
      ],
    }).compileComponents();

    TestBed.inject(AuthService)['_permissions'].set(['view_reports']); // 看得到操作紀錄（#3394）
    const localFixture = TestBed.createComponent(SessionsPage);
    localFixture.componentRef.setInput('page', {
      label: 'Test',
      relativePath: '',
      absolutePath: '',
      role: undefined,
      icon: '',
      showInMenu: true,
    });
    await localFixture.whenStable();

    const localComponent = localFixture.componentInstance as unknown as {
      listDateRange: () => Date[];
      attendanceTakenFilter: () => boolean | undefined;
      endedOnlyFilter: () => boolean;
      selectedStatuses: () => string[];
      onStatusesChange: (statuses: string[] | null) => void;
    };

    expect(localComponent.listDateRange()[0]).toEqual(parseISO('2026-04-01'));
    expect(localComponent.listDateRange()[1]).toEqual(parseISO('2026-04-15'));
    expect(localComponent.attendanceTakenFilter()).toBe(false);
    expect(localComponent.endedOnlyFilter()).toBe(true);
    // 下面 `onStatusesChange(null)` 會把它清成 []，所以這條必須在那之前
    expect(localComponent.selectedStatuses()).toEqual(['scheduled']);

    // 落地頁真的把這個篩選送進 API 請求，不是只停在畫面狀態上沒送出去——
    // `firstCampus$`（ngOnInit 自然觸發 loadSessions 的路徑）在這個測試檔的
    // mock 裡從來不會 emit（`refDataMock.campuses` 全檔都是空陣列），所以
    // 借另一個會觸發 loadSessions 的既有方法來驗證，不改動已經斷言過的篩選狀態
    localComponent.onStatusesChange(null);

    expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ attendanceTaken: false, endedOnly: true }),
    );
  });

  /**
   * #592（使用者 2026-09-07 裁定）：**停課後那則提示不能寫「安排補課」。**
   *
   * 這個系統**沒有 `POST /sessions`** —— 課堂的唯一建立路徑是「照班級的 schedules
   * 產生」。「安排」暗示可以新增一堂課，而**使用者會去找那個不存在的流程，
   * 然後以為是自己不會用**。
   *
   * 這條盯的是**那個裁定**（不能暗示可以新增課堂），不是某一句特定文案 ——
   * 改寫文案時改這裡的斷言，但不要讓它變成零。
   */
  it('停課後的提示不暗示可以新增課堂', () => {
    const local = component as unknown as {
      dialogService: { open: (...args: unknown[]) => unknown };
      messageService: { add: (...args: unknown[]) => void };
      openCancelDialog: (target: Session) => void;
    };
    vi.spyOn(local.dialogService, 'open').mockReturnValue({ onClose: of('refresh') });
    const addSpy = vi.spyOn(local.messageService, 'add');

    local.openCancelDialog({ id: 'sess-cancel-copy', status: 'scheduled' } as Session);

    const toast = addSpy.mock.calls.map((c) => c[0] as { detail?: string }).find((a) => a?.detail);
    expect(toast?.detail).toBeDefined();
    expect(toast!.detail).not.toContain('安排');
  });

  it('clearFilters only resets advanced filters and keeps campus/date scope', () => {
    TestBed.inject(CampusContextService).select('campus-1');
    (
      component as unknown as {
        listDateRange: { set: (value: Date[]) => void };
      }
    ).listDateRange.set([parseISO('2026-03-01'), parseISO('2026-03-10')]);
    (
      component as unknown as {
        listDateRangeModified: { set: (value: boolean) => void };
      }
    ).listDateRangeModified.set(true);
    (
      component as unknown as {
        selectedCourseIds: { set: (value: string[]) => void };
      }
    ).selectedCourseIds.set(['course-1']);
    (
      component as unknown as {
        selectedStatuses: { set: (value: string[]) => void };
      }
    ).selectedStatuses.set(['cancelled']);

    const activeFilterCountBeforeClear = (
      component as unknown as { activeFilterCount: () => number }
    ).activeFilterCount();
    const hasActiveFiltersBeforeClear = (
      component as unknown as { hasActiveFilters: () => boolean }
    ).hasActiveFilters();

    (component as unknown as { clearFilters: () => void }).clearFilters();

    const selectedCampusIdsAfterClear = (
      component as unknown as { selectedCampusIds: () => string[] }
    ).selectedCampusIds();
    const listDateRangeAfterClear = (
      component as unknown as { listDateRange: () => Date[] }
    ).listDateRange();
    const activeFilterCountAfterClear = (
      component as unknown as { activeFilterCount: () => number }
    ).activeFilterCount();
    const hasActiveFiltersAfterClear = (
      component as unknown as { hasActiveFilters: () => boolean }
    ).hasActiveFilters();

    expect(activeFilterCountBeforeClear).toBe(2);
    expect(hasActiveFiltersBeforeClear).toBe(true);
    expect(selectedCampusIdsAfterClear).toEqual(['campus-1']);
    expect(listDateRangeAfterClear).toHaveLength(2);
    // #1174 Q2：清完之後狀態回到預設＝全部狀態（甘特顯示停課），沒有東西被濾掉 —— 0。
    // `hasActiveFilters` 刻意仍然是 false：它控的是「清除篩選」按鈕，
    // 而已經清乾淨了就不該再出現那顆按鈕。**兩個 signal 回答不同的問題。**
    expect(activeFilterCountAfterClear).toBe(0);
    expect(hasActiveFiltersAfterClear).toBe(false);
  });

  it('openAdvancedFiltersDialog should apply result from shared dialog and reload sessions', async () => {
    TestBed.inject(CampusContextService).select('campus-1');

    const dialogOpenSpy = vi
      .spyOn(
        (component as unknown as { dialogService: { open: (...args: unknown[]) => unknown } })
          .dialogService,
        'open',
      )
      .mockReturnValue({
        onClose: of({
          courseIds: ['course-1'],
          classIds: ['class-1'],
          teacherIds: ['teacher-1'],
          studentIds: ['student-1'],
          statuses: ['completed'],
          from: null,
          to: null,
        }),
      });
    enrollmentsServiceMock.list.mockReturnValueOnce(
      of({
        data: [
          {
            classId: 'class-1',
            campusId: 'campus-1',
            status: 'active',
            effectiveFrom: '2026-01-01',
            effectiveTo: null,
          },
        ],
        meta: { total: 1, page: 1, pageSize: 100, totalPages: 1 },
      }),
    );

    (
      component as unknown as {
        openAdvancedFiltersDialog: () => void;
      }
    ).openAdvancedFiltersDialog();

    expect(dialogOpenSpy).toHaveBeenCalledWith(
      SessionAdvancedFiltersDialogComponent,
      expect.objectContaining({
        closable: true,
        // 分校跟頂欄走（不在對話框裡改，#1607）
        data: expect.objectContaining({
          campusIds: ['campus-1'],
          value: expect.objectContaining({ studentIds: [], teacherIds: [] }),
        }),
      }),
    );
    expect(enrollmentsServiceMock.list).toHaveBeenCalledWith({
      studentId: 'student-1',
      page: 1,
      pageSize: 100,
    });
    // 這條要斷言的一直都是**主查詢帶了什麼**（#640 時期 `loadSessions()` 還會多打一支
    // 停課計數查詢，「最後一次」因此不可靠；#950 把它搬進 meta 之後仍維持問原本的問題）。
    expect(sessionsServiceMock.list).toHaveBeenCalledWith(
      expect.objectContaining({
        campusIds: ['campus-1'],
        courseIds: ['course-1'],
        teacherIds: ['teacher-1'],
        classIds: ['class-1'],
        statuses: ['completed'],
        page: 1,
      }),
    );
    // #950 之後停課數跟著主查詢的 meta 回來，前端不再另發計數查詢
    expect(sessionsServiceMock.list).not.toHaveBeenCalledWith(
      expect.objectContaining({ statuses: ['cancelled'] }),
    );
  });

  // 12-05 擁有者：篩選對話框最上面的日期區間 —— 選了看跨日的篩選結果，清掉回單日
  it('篩選選了日期區間：進篩選結果、查那段日期；再開篩選帶著區間，清掉就回單日', async () => {
    const c = component as unknown as {
      mode: (() => string) & { set: (v: 'day' | 'results') => void };
      openAdvancedFiltersDialog: () => void;
      dialogService: { open: (...args: unknown[]) => unknown };
    };
    const base = { courseIds: [], classIds: [], teacherIds: [], studentIds: [], statuses: [] };
    // 單日不帶區間
    const open = vi.spyOn(c.dialogService, 'open').mockReturnValueOnce({
      onClose: of({ ...base, from: '2026-12-01', to: '2026-12-31' }),
    });
    c.openAdvancedFiltersDialog();
    expect(open).toHaveBeenLastCalledWith(
      SessionAdvancedFiltersDialogComponent,
      expect.objectContaining({
        data: expect.objectContaining({ value: expect.objectContaining({ from: null, to: null }) }),
      }),
    );
    expect(c.mode()).toBe('results');
    expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ from: '2026-12-01', to: '2026-12-31' }),
    );

    open.mockReturnValueOnce({ onClose: of({ ...base, from: null, to: null }) });
    c.openAdvancedFiltersDialog();
    expect(open).toHaveBeenLastCalledWith(
      SessionAdvancedFiltersDialogComponent,
      expect.objectContaining({
        data: expect.objectContaining({
          value: expect.objectContaining({ from: '2026-12-01', to: '2026-12-31' }),
        }),
      }),
    );
    expect(c.mode()).toBe('day');
  });

  it('treats empty status selection as all statuses', () => {
    // 日期範圍只在「篩選結果」生效（課表是單日）
    (component as unknown as { mode: { set: (v: string) => void } }).mode.set('results');
    (
      component as unknown as {
        listDateRange: { set: (value: Date[]) => void };
      }
    ).listDateRange.set([parseISO('2026-03-09'), parseISO('2026-03-16')]);

    (
      component as unknown as {
        onStatusesChange: (value: string[] | null) => void;
      }
    ).onStatusesChange([]);

    const selectedStatuses = (
      component as unknown as { selectedStatuses: () => string[] }
    ).selectedStatuses();

    expect(selectedStatuses).toEqual([]);
    expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
      expect.objectContaining({
        from: '2026-03-09',
        to: '2026-03-16',
        statuses: undefined,
        page: 1,
        pageSize: 500,
      }),
    );
  });

  it('keeps filters in memory without syncing query params', () => {
    const navigateSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    // 日期範圍只在「篩選結果」生效（課表是單日）
    (component as unknown as { mode: { set: (v: string) => void } }).mode.set('results');

    // 分校只有一個來源（頂欄，#1138 H2），不再能多選
    TestBed.inject(CampusContextService).select('campus-1');
    (
      component as unknown as {
        listDateRange: { set: (value: Date[]) => void };
      }
    ).listDateRange.set([parseISO('2026-03-16'), parseISO('2026-07-02')]);

    (
      component as unknown as {
        onCourseIdsChange: (value: string[]) => void;
        onStatusesChange: (value: string[] | null) => void;
      }
    ).onCourseIdsChange(['course-1']);
    (
      component as unknown as {
        onTeacherIdsChange: (value: string[]) => void;
      }
    ).onTeacherIdsChange(['teacher-1', '__unassigned__']);
    (
      component as unknown as {
        onClassChange: (value: string[]) => void;
      }
    ).onClassChange(['class-1', 'class-2']);
    (
      component as unknown as {
        onStatusesChange: (value: string[] | null) => void;
      }
    ).onStatusesChange([]);

    expect(navigateSpy).not.toHaveBeenCalled();
    expect(sessionsServiceMock.list).toHaveBeenLastCalledWith({
      from: '2026-03-16',
      to: '2026-07-02',
      campusIds: ['campus-1'],
      courseIds: ['course-1'],
      teacherIds: ['teacher-1'],
      assignmentStatus: 'unassigned',
      classIds: ['class-1', 'class-2'],
      endedOnly: false,
      statuses: undefined,
      page: 1,
      pageSize: 500,
    });
  });

  it('filters displayed sessions by selected student enrollments', () => {
    (
      component as unknown as {
        sessions: { set: (value: Session[]) => void };
        selectedStudentIds: { set: (value: string[]) => void };
        studentEnrolledClassIds: { set: (value: Set<string>) => void };
        studentFilteredEnrollments: {
          set: (
            value: Array<{
              classId: string;
              campusId: string | null;
              effectiveFrom: string;
              effectiveTo: string | null;
            }>,
          ) => void;
        };
      }
    ).sessions.set([
      {
        id: 'session-1',
        classId: 'class-1',
        className: '數學 A',
        courseId: 'course-1',
        courseName: '數學',
        campusId: 'campus-1',
        campusName: '中正分校',
        sessionDate: '2026-04-01',
        startTime: '09:00',
        endTime: '11:00',
        teacherId: null,
        teacherName: null,
        status: 'scheduled',
        assignmentStatus: 'unassigned',
        hasChanges: false,
      },
      {
        id: 'session-2',
        classId: 'class-2',
        className: '英文 B',
        courseId: 'course-2',
        courseName: '英文',
        campusId: 'campus-1',
        campusName: '中正分校',
        sessionDate: '2026-04-01',
        startTime: '13:00',
        endTime: '15:00',
        teacherId: null,
        teacherName: null,
        status: 'scheduled',
        assignmentStatus: 'unassigned',
        hasChanges: false,
      },
    ]);
    (
      component as unknown as {
        selectedStudentIds: { set: (value: string[]) => void };
      }
    ).selectedStudentIds.set(['student-1']);
    (
      component as unknown as {
        studentEnrolledClassIds: { set: (value: Set<string>) => void };
      }
    ).studentEnrolledClassIds.set(new Set(['class-2']));
    (
      component as unknown as {
        studentFilteredEnrollments: {
          set: (
            value: Array<{
              classId: string;
              campusId: string | null;
              effectiveFrom: string;
              effectiveTo: string | null;
            }>,
          ) => void;
        };
      }
    ).studentFilteredEnrollments.set([
      {
        classId: 'class-2',
        campusId: 'campus-1',
        effectiveFrom: '2026-01-01',
        effectiveTo: null,
      },
    ]);

    const displayedSessions = (
      component as unknown as { displayedSessions: () => Session[] }
    ).displayedSessions();

    expect(displayedSessions).toEqual([expect.objectContaining({ id: 'session-2' })]);
  });

  /**
   * **#637：交付條件不是「元件有測試」，是「有人走得到」。**
   *
   * `session-makeup-dialog` 自己有 6 支測試而且全綠 —— 但那些測的是**對話框內部**
   * （給 input、驗輸出、驗撞 409 會重載清單）。**全部都是真的，而如果沒有人能
   * 走到那裡，功能等於沒交付，且所有 gate 照樣綠。**
   *
   * 這兩條測的是**入口**：選單裡有沒有那一項、點下去會不會真的開那支對話框。
   * 這是這一席 charter 坑 #1（選單與路由表之間的縫）在對話框上的版本 ——
   * 那邊有 `app.routes.spec.ts` 當安全網，對話框這邊在 #637 之前沒有。
   */
  function makeSession(overrides: Partial<Session> = {}): Session {
    return {
      id: '00000000-0000-0000-0000-0000000000f1',
      classId: '00000000-0000-0000-0000-0000000000f2',
      className: '數學 A',
      courseId: '00000000-0000-0000-0000-0000000000f3',
      courseName: '數學',
      campusId: '00000000-0000-0000-0000-0000000000f4',
      campusName: '示範分校',
      sessionDate: '2026-09-10',
      startTime: '19:00',
      endTime: '21:00',
      teacherId: null,
      teacherName: null,
      status: 'scheduled',
      assignmentStatus: 'unassigned',
      hasChanges: false,
      ...overrides,
    } as Session;
  }

  function menuFor(session: Session) {
    (
      component as unknown as { contextSession: { set: (value: Session) => void } }
    ).contextSession.set(session);
    return (
      component as unknown as {
        contextMenuItems: () => Array<{ label?: string; command?: () => void }>;
      }
    ).contextMenuItems();
  }

  it('已排定的課堂，選單裡有「指定為補課」而且點得開對話框', () => {
    const dialogOpenSpy = vi
      .spyOn(
        (component as unknown as { dialogService: { open: (...args: unknown[]) => unknown } })
          .dialogService,
        'open',
      )
      .mockReturnValue({ onClose: of(undefined) });

    const session = makeSession();
    const entry = menuFor(session).find((i) => i.label === '指定為補課');

    // ① 入口存在
    expect(entry).toBeDefined();

    // ② 點下去真的開那一支 —— 不是「有一個 label 長得像入口」
    entry!.command!();
    expect(dialogOpenSpy).toHaveBeenCalledWith(
      SessionMakeupDialogComponent,
      expect.objectContaining({ data: expect.objectContaining({ session }) }),
    );
  });

  /**
   * 已經指定過的課堂，入口改口說「改指定補課」（對話框會多一顆解除連結）。
   * 兩種文字都要是入口 —— 只驗其中一種的話，另一種壞掉不會有人知道。
   */
  it('已指定過的課堂，入口變成「改指定補課」', () => {
    const withLink = makeSession({
      makeupFor: { id: 'x', sessionDate: '2026-09-04', status: 'cancelled' },
    });

    expect(menuFor(withLink).map((i) => i.label)).toContain('改指定補課');
    expect(menuFor(withLink).map((i) => i.label)).not.toContain('指定為補課');
  });

  /**
   * **停課的那一堂是「被補的一方」，它自己不該有這個入口。**
   * 心智模型是「在補課的那堂課上指定它補的是哪一堂停課」（#499 裁定），
   * 而停課 toast 也是這樣寫的 —— 兩邊必須一致，否則使用者照 toast 去找會找不到。
   */
  it('停課的課堂沒有這個入口 —— 它是被補的一方', () => {
    const labels = menuFor(makeSession({ status: 'cancelled' })).map((i) => i.label);

    expect(labels).not.toContain('指定為補課');
    expect(labels).not.toContain('改指定補課');
  });

  it('單堂選單三組：看｜改排課｜停課（紅字）用分隔線隔開（#2621 C-09）', () => {
    const items = menuFor(makeSession({ assignmentStatus: 'assigned' })) as Array<{
      label?: string;
      separator?: boolean;
      danger?: boolean;
    }>;
    const shape = items.map((i) => (i.separator ? '|' : i.label));
    expect(shape).toEqual([
      '這堂的異動',
      '管理出勤狀況',
      '|',
      '調課',
      '代課',
      '指定為補課',
      '|',
      '停課',
    ]);
    expect(items.at(-1)!.danger).toBe(true);
  });

  describe('恢復上課（#2621 C-07／C-08）', () => {
    const cancelled = () =>
      makeSession({
        status: 'cancelled',
        className: '國二英文 B 班',
        sessionDate: '2026-12-01',
        startTime: '19:00',
      });
    const open = (result: unknown) =>
      vi
        .spyOn(
          (component as unknown as { dialogService: { open: (...args: unknown[]) => unknown } })
            .dialogService,
          'open',
        )
        .mockReturnValue({ onClose: of(result) });
    const actions = () =>
      (
        component as unknown as {
          sessionsActionsService: { uncancelSingle: (id: string) => unknown };
        }
      ).sessionsActionsService;

    it('停課那堂的選單叫「恢復上課」（最後一組、不標紅：#2651 N-4），不是「取消停課」', () => {
      const items = menuFor(cancelled()) as Array<{
        label?: string;
        danger?: boolean;
        separator?: boolean;
      }>;
      expect(items.map((i) => i.label)).not.toContain('取消停課');
      expect(items.at(-1)).toEqual(expect.objectContaining({ label: '恢復上課' }));
      expect(items.at(-1)!.danger).toBeFalsy();
      expect(items.at(-2)?.separator).toBe(true);
    });

    it('先問；按「不恢復」不送 API', () => {
      const spy = open(false);
      const send = vi.spyOn(actions(), 'uncancelSingle');
      menuFor(cancelled()).find((i) => i.label === '恢復上課')!.command!();
      expect(spy).toHaveBeenCalledWith(
        ConfirmDialogComponent,
        expect.objectContaining({
          data: expect.objectContaining({
            message: '恢復 國二英文 B 班 12/1 19:00 上課？家長會收到恢復通知。',
            acceptLabel: '恢復上課',
            rejectLabel: '不恢復',
          }),
        }),
      );
      expect(send).not.toHaveBeenCalled();
    });

    it('停課成功的 toast 指向「加開補課」（C-08；#2651 統一名稱）', () => {
      open('refresh');
      vi.spyOn(
        component as unknown as { loadSessions: () => void },
        'loadSessions',
      ).mockImplementation(() => undefined);
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      menuFor(makeSession()).find((i) => i.label === '停課')!.command!();
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({
          summary: '已停課。',
          detail: '要補這一堂，按停課那堂的「加開補課」。',
        }),
      );
    });

    it('按「恢復上課」才送，成功 toast「已恢復上課」', () => {
      open(true);
      const send = vi.spyOn(actions(), 'uncancelSingle').mockReturnValue(of({}) as never);
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      menuFor(cancelled()).find((i) => i.label === '恢復上課')!.command!();
      expect(send).toHaveBeenCalledWith(cancelled().id);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '已恢復上課' }));
    });

    // #3229：課恢復了，但刷過卡的學生出席沒補到 —— 不能只說成功
    it.each([
      [2, '國二英文 B 班 12/1 19:00：2 位出席回補失敗，請重刷或補點。'],
      [null, '國二英文 B 班 12/1 19:00：有學生出席回補失敗，請重刷或補點。'],
    ])('恢復成功但回補失敗 %s 位 → warn 提示寫下一步', (attendanceBackfillFailed, detail) => {
      open(true);
      vi.spyOn(actions(), 'uncancelSingle').mockReturnValue(
        of({ attendanceBackfillFailed }) as never,
      );
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      menuFor(cancelled()).find((i) => i.label === '恢復上課')!.command!();
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'warn', summary: '已恢復上課', detail }),
      );
    });

    // #2646 二讀：失敗要帶原因（ui-wording「操作失敗」）
    it.each([
      [{ status: 0, error: null }, '連不上伺服器，恢復上課沒有完成。檢查網路後再試一次。'],
      [
        { status: 403, error: { error: 'Forbidden' } },
        '你沒有恢復上課的權限，請找有權限的管理員。',
      ],
      [{ status: 409, error: { error: '這堂已經恢復了' } }, '這堂已經恢復了'],
    ])('恢復失敗（%o）：toast 寫原因與下一步', (err, detail) => {
      open(true);
      vi.spyOn(actions(), 'uncancelSingle').mockReturnValue(throwError(() => err) as never);
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      menuFor(cancelled()).find((i) => i.label === '恢復上課')!.command!();
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'error', summary: '沒能恢復上課', detail }),
      );
    });
  });

  // #1314 S7：停課那堂「加開補課」—— 已經有補課的不再出現；關窗結果決定提示
  describe('加開補課（#1314 S7）', () => {
    const openSpy = (result: unknown) =>
      vi
        .spyOn(
          (component as unknown as { dialogService: { open: (...args: unknown[]) => unknown } })
            .dialogService,
          'open',
        )
        .mockReturnValue({ onClose: of(result) });

    it('停課、還沒補的那堂才有；已排定的、已經有補課的沒有', () => {
      expect(menuFor(makeSession({ status: 'cancelled' })).map((i) => i.label)).toContain(
        '加開補課',
      );
      expect(menuFor(makeSession()).map((i) => i.label)).not.toContain('加開補課');
      expect(
        menuFor(
          makeSession({
            status: 'cancelled',
            madeUpBy: { id: 'y', sessionDate: '2026-09-10', status: 'scheduled' },
          }),
        ).map((i) => i.label),
      ).not.toContain('加開補課');
    });

    it('點了開加開對話框；加開完提示補在哪天', () => {
      const spy = openSpy({ date: '2026-10-09' });
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
      const session = makeSession({ status: 'cancelled' });
      menuFor(session).find((i) => i.label === '加開補課')!.command!();
      expect(spy).toHaveBeenCalledWith(
        SessionAddMakeupDialogComponent,
        expect.objectContaining({ data: expect.objectContaining({ session }) }),
      );
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          severity: 'success',
          summary: '已加開補課',
          detail: '10/9 補這堂停課',
        }),
      );
    });
  });

  it('adds history entry to context menu and opens session history dialog', () => {
    const session = {
      id: '00000000-0000-0000-0000-000000000021',
      classId: '00000000-0000-0000-0000-000000000022',
      className: '國文 A',
      courseId: '00000000-0000-0000-0000-000000000023',
      courseName: '國文課',
      campusId: '00000000-0000-0000-0000-000000000024',
      campusName: '示範分校',
      sessionDate: '2026-03-18',
      startTime: '09:00',
      endTime: '11:00',
      teacherId: '00000000-0000-0000-0000-000000000025',
      teacherName: '王老師',
      status: 'scheduled',
      assignmentStatus: 'assigned',
      hasChanges: true,
    } as Session;

    (
      component as unknown as {
        contextSession: { set: (value: Session) => void };
      }
    ).contextSession.set(session);

    const dialogOpenSpy = vi
      .spyOn(
        (component as unknown as { dialogService: { open: (...args: unknown[]) => unknown } })
          .dialogService,
        'open',
      )
      .mockReturnValue({ onClose: of(undefined) });

    const menuItems = (
      component as unknown as {
        contextMenuItems: () => Array<{ label?: string; command?: () => void }>;
      }
    ).contextMenuItems();
    const detailItem = menuItems.find((item) => item.label === '這堂的異動');

    expect(detailItem).toBeDefined();
    detailItem?.command?.();

    expect(dialogOpenSpy).toHaveBeenCalledWith(
      SessionDetailDialogComponent,
      expect.objectContaining({
        // 標題在共用殼裡（#2290）；「課堂異動紀錄」這個名字（不叫操作紀錄，#448）改由對話框 spec 守
        showHeader: false,
        data: expect.objectContaining({ session }),
      }),
    );
  });

  it('adds attendance entry to context menu and opens attendance dialog', () => {
    const session = {
      id: '00000000-0000-0000-0000-000000000031',
      classId: '00000000-0000-0000-0000-000000000032',
      className: '數學 B',
      courseId: '00000000-0000-0000-0000-000000000033',
      courseName: '數學課',
      campusId: '00000000-0000-0000-0000-000000000034',
      campusName: '示範分校',
      sessionDate: '2026-03-18',
      startTime: '14:00',
      endTime: '16:00',
      teacherId: '00000000-0000-0000-0000-000000000035',
      teacherName: '林老師',
      status: 'scheduled',
      assignmentStatus: 'assigned',
      hasChanges: false,
      eventId: 'event-1',
    } as Session & { eventId: string };

    (
      component as unknown as {
        contextSession: { set: (value: Session) => void };
      }
    ).contextSession.set(session);

    const dialogOpenSpy = vi
      .spyOn(
        (component as unknown as { dialogService: { open: (...args: unknown[]) => unknown } })
          .dialogService,
        'open',
      )
      .mockReturnValue({ onClose: of(undefined) });

    const menuItems = (
      component as unknown as {
        contextMenuItems: () => Array<{ label?: string; command?: () => void }>;
      }
    ).contextMenuItems();
    const attendanceItem = menuItems.find((item) => item.label === '管理出勤狀況');

    expect(attendanceItem).toBeDefined();
    attendanceItem?.command?.();

    expect(dialogOpenSpy).toHaveBeenCalledWith(
      AttendanceRosterPanelComponent,
      expect.objectContaining({
        // showHeader: false + closable: false —— 元件自己畫標頭跟關閉鈕，
        // 不能讓 PrimeNG 的 dialog chrome 再疊一層，否則會出現兩個 ×（P1 修正）
        showHeader: false,
        closable: false,
        // 直接給 eventId —— 列表那一支（/api/sessions，#950）就帶回來了，不必讓對話框再查一次
        data: expect.objectContaining({
          eventId: 'event-1',
          className: '數學 B',
          eventDate: '2026-03-18',
          timeRange: '14:00–16:00',
          // 少了這個，行政就按不到停權、繳費前那位的「有來」（#3402）
          canMakeUp: true,
        }),
      }),
    );
  });

  // 停課的課堂後端刻意不補建出勤事件 —— 入口就該關掉，而不是開了才說載入失敗
  it('停課的課堂不給點名入口', () => {
    const cancelled = {
      id: '00000000-0000-0000-0000-000000000041',
      classId: '00000000-0000-0000-0000-000000000032',
      className: '數學 B',
      sessionDate: '2026-03-18',
      startTime: '14:00',
      endTime: '16:00',
      status: 'cancelled',
      assignmentStatus: 'assigned',
      hasChanges: false,
      eventId: null,
    } as unknown as Session;

    (
      component as unknown as { contextSession: { set: (value: Session) => void } }
    ).contextSession.set(cancelled);

    const item = (
      component as unknown as {
        contextMenuItems: () => Array<{ label?: string; disabled?: boolean }>;
      }
    )
      .contextMenuItems()
      .find((i) => i.label === '管理出勤狀況');

    expect(item?.disabled).toBe(true);
  });

  // 只有 `null`（停課）才鎖 —— 沒帶 eventId 的列不該被當成停課（判準是 `=== null` 不是 falsy）
  it('沒帶 eventId 的課堂不會被誤鎖', () => {
    const unknown_ = {
      id: '00000000-0000-0000-0000-000000000042',
      classId: '00000000-0000-0000-0000-000000000032',
      className: '數學 B',
      sessionDate: '2026-03-18',
      startTime: '14:00',
      endTime: '16:00',
      status: 'scheduled',
      assignmentStatus: 'assigned',
      hasChanges: false,
    } as Session;

    (
      component as unknown as { contextSession: { set: (value: Session) => void } }
    ).contextSession.set(unknown_);

    const item = (
      component as unknown as {
        contextMenuItems: () => Array<{ label?: string; disabled?: boolean }>;
      }
    )
      .contextMenuItems()
      .find((i) => i.label === '管理出勤狀況');

    expect(item?.disabled).toBe(false);

    // 停課前就有出勤事件的堂：eventId 還在，一樣不能點名（API 409，#3229）
    (
      component as unknown as { contextSession: { set: (value: Session) => void } }
    ).contextSession.set({ ...unknown_, eventId: 'ev-1', status: 'cancelled' });
    const cancelled = (
      component as unknown as {
        contextMenuItems: () => Array<{ label?: string; disabled?: boolean }>;
      }
    )
      .contextMenuItems()
      .find((i) => i.label === '管理出勤狀況');
    expect(cancelled?.disabled).toBe(true);
  });

  it('syncs session list attendance summary after attendance dialog saves', () => {
    const session = {
      id: '00000000-0000-0000-0000-000000000031',
      classId: '00000000-0000-0000-0000-000000000032',
      className: '數學 B',
      courseId: '00000000-0000-0000-0000-000000000033',
      courseName: '數學課',
      campusId: '00000000-0000-0000-0000-000000000034',
      campusName: '示範分校',
      sessionDate: '2026-03-18',
      startTime: '14:00',
      endTime: '16:00',
      teacherId: '00000000-0000-0000-0000-000000000035',
      teacherName: '林老師',
      status: 'scheduled',
      assignmentStatus: 'assigned',
      hasChanges: false,
      attendanceTakenAt: null,
      attendanceEnrolledCount: 12,
      attendancePresentCount: 0,
      attendanceOnLeaveCount: 0,
      attendanceAbsentCount: 0,
      eventId: 'event-1',
    } as Session & { eventId: string };

    (
      component as unknown as {
        sessions: { set: (value: Session[]) => void };
        openAttendance: (session: Session) => void;
      }
    ).sessions.set([session]);

    vi.spyOn(
      (component as unknown as { dialogService: { open: (...args: unknown[]) => unknown } })
        .dialogService,
      'open',
    ).mockReturnValue({
      onClose: of({
        eventId: 'event-1',
        takenAt: '2026-03-18T16:05:00.000Z',
        presentCount: 9,
        absentCount: 2,
        onLeaveCount: 1,
      }),
    });

    (
      component as unknown as {
        openAttendance: (session: Session) => void;
      }
    ).openAttendance(session);

    expect((component as unknown as { sessions: () => Session[] }).sessions()[0]).toEqual(
      expect.objectContaining({
        attendanceTakenAt: '2026-03-18T16:05:00.000Z',
        attendancePresentCount: 9,
        attendanceAbsentCount: 2,
        attendanceOnLeaveCount: 1,
        attendanceEnrolledCount: 12,
      }),
    );
  });

  it('opens combined operations log dialog from sessions page', () => {
    const dialogOpenSpy = vi.spyOn(
      (component as unknown as { dialogService: { open: (...args: unknown[]) => unknown } })
        .dialogService,
      'open',
    );

    (
      component as unknown as {
        openOperationsLog: () => void;
      }
    ).openOperationsLog();

    expect(dialogOpenSpy).toHaveBeenCalledWith(
      AuditLogDialogComponent,
      expect.objectContaining({
        // `showHeader: false`，標題來自元件模板。全站共用那一支，課表帶兩個分頁（#2006）
        showHeader: false,
        data: {
          tabs: [
            expect.objectContaining({ label: '課堂異動', resourceTypes: ['session'] }),
            expect.objectContaining({ label: '出勤紀錄', resourceTypes: ['attendance'] }),
          ],
        },
      }),
    );
  });

  it('context menu should not include leave roster entry', () => {
    (
      component as unknown as {
        contextSession: { set: (value: Session) => void };
      }
    ).contextSession.set({
      id: 'session-1',
      classId: 'class-1',
      className: 'A班',
      courseId: 'course-1',
      courseName: '英文課',
      campusId: 'campus-1',
      campusName: '示範分校',
      sessionDate: '2026-04-02',
      startTime: '14:00',
      endTime: '16:00',
      teacherId: null,
      teacherName: null,
      status: 'scheduled',
      assignmentStatus: 'unassigned',
      hasChanges: false,
    } as Session);

    const labels = (
      component as unknown as {
        contextMenuItems: () => Array<{ label?: string }>;
      }
    )
      .contextMenuItems()
      .map((item) => item.label)
      .filter(Boolean);

    expect(labels).not.toContain('查看請假名單');
  });

  it('monthUnassignedCount should reflect value set from API', () => {
    (
      component as unknown as { monthUnassignedCount: { set: (v: number) => void } }
    ).monthUnassignedCount.set(2);

    const count = (
      component as unknown as { monthUnassignedCount: { (): number } }
    ).monthUnassignedCount();
    expect(count).toBe(2);
  });

  it('onFilterUnassigned should set selectedTeacherIds to __unassigned__', () => {
    (component as unknown as { onFilterUnassigned: () => void }).onFilterUnassigned();

    const ids = (
      component as unknown as { selectedTeacherIds: { (): string[] } }
    ).selectedTeacherIds();
    expect(ids).toEqual(['__unassigned__']);
  });

  // #950：出勤摘要、eventId、被藏起來的停課數都跟著 `/api/sessions` 一支回來 ——
  // 原本是 sessions → attendance/sessions → sessions?statuses=cancelled 三段依序請求
  it('一支請求拿齊：列表的出勤欄位與停課數直接用 /api/sessions 的回應', () => {
    const row = {
      id: 'session-1',
      classId: 'class-1',
      className: 'A班',
      courseId: 'course-1',
      courseName: '數學',
      campusId: 'campus-1',
      campusName: '示範分校',
      sessionDate: '2026-04-08',
      startTime: '09:00',
      endTime: '11:00',
      teacherId: 'teacher-1',
      teacherName: '王老師',
      status: 'scheduled',
      assignmentStatus: 'assigned',
      hasChanges: false,
      eventId: 'event-1',
      attendanceTakenAt: '2026-04-08T11:05:00.000Z',
      attendanceEnrolledCount: 10,
      attendancePresentCount: 8,
    } as Session;
    const response = makeListResponse([row]);
    sessionsServiceMock.list.mockReturnValueOnce(
      of({ ...response, meta: { ...response.meta, hiddenCancelledCount: 3 } }),
    );
    sessionsServiceMock.list.mockClear();

    (component as unknown as { onStatusesChange: (value: string[]) => void }).onStatusesChange([
      'scheduled',
    ]);

    expect(sessionsServiceMock.list).toHaveBeenCalledTimes(1);
    expect(attendanceServiceMock.sessions).not.toHaveBeenCalled();
    expect((component as unknown as { sessions: () => Session[] }).sessions()[0]).toEqual(row);
    expect(
      (component as unknown as { hiddenCancelledCount: () => number }).hiddenCancelledCount(),
    ).toBe(3);
  });

  /**
   * **#788：取數失敗時畫面不能渲染成「尚未有資料」。**
   * 斷言**畫面主體**而不是某個 signal —— 使用者看到的是畫面。
   */
  it('取數失敗時渲染「載入失敗」而不是「此期間沒有課堂」', () => {
    sessionsServiceMock.list.mockReturnValueOnce(throwError(() => new Error('boom')));
    (component as unknown as { loadSessions: () => void }).loadSessions();
    if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('載入失敗');
    expect(text).not.toContain('此期間沒有課堂');
  });
  /**
   * #1314 S3 PR-B：「全部異動」抽屜。**開關只由網址的 fragment 決定** ——
   * 斷言畫面上的 `<dialog>` 開了沒，不斷言頁面的 signal。
   */
  describe('#changes 抽屜', () => {
    const drawer = () =>
      (fixture.nativeElement as HTMLElement).querySelector(
        'app-schedule-changes-drawer dialog',
      ) as HTMLDialogElement;
    // jsdom 沒有 <dialog> 的 modal 行為：只補開關狀態與 close 事件（瀏覽器關掉時會發）
    const proto = HTMLDialogElement.prototype;
    const original = { showModal: proto.showModal, close: proto.close };
    beforeEach(() => {
      proto.showModal = function (this: HTMLDialogElement) {
        this.open = true;
      };
      proto.close = function (this: HTMLDialogElement) {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new Event('close'));
      };
    });
    afterEach(() => Object.assign(proto, original));

    const moreItems = () =>
      (
        component as unknown as {
          moreMenuItems: () => { label?: string; command?: (e: never) => void }[];
        }
      ).moreMenuItems();
    const settle = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('沒有 hash 時抽屜是關的', async () => {
      await settle();
      expect(drawer().open).toBe(false);
    });

    it('#changes 開抽屜，hash 拿掉就關（返回鍵走這條）', async () => {
      routeFragment.next('changes');
      await settle();
      expect(drawer().open).toBe(true);
      expect(drawer().textContent).toContain('全部異動');

      routeFragment.next(null);
      await settle();
      expect(drawer().open).toBe(false);
    });

    it('別的 hash 不開', async () => {
      routeFragment.next('something-else');
      await settle();
      expect(drawer().open).toBe(false);
    });

    it('從課表內點入口開的（push 過一筆歷史）：關閉＝返回上一筆，不是再 push', async () => {
      const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => undefined);
      const navigate = vi.spyOn(router, 'navigate');
      await settle();
      routeFragment.next('changes'); // 第一個 null 之後的 true ＝使用者點了入口
      await settle();

      drawer().close();
      await settle();

      expect(back).toHaveBeenCalledTimes(1);
      expect(navigate).not.toHaveBeenCalled();
    });

    it('直接帶 #changes 進來的：關閉＝原地把 hash 拿掉（返回會離開這一頁，不能用）', async () => {
      TestBed.resetTestingModule();
      routeFragment.next('changes'); // 元件建立時就已經有 hash
      await TestBed.configureTestingModule({
        imports: [SessionsPage],
        providers: [
          MessageService,
          provideRouter([]),
          {
            provide: ActivatedRoute,
            useValue: {
              fragment: routeFragment.asObservable(),
              get snapshot() {
                return { queryParams: {} };
              },
            },
          },
          { provide: ReferenceDataService, useValue: refDataMock },
          { provide: CoursesService, useValue: { list: () => of({ data: [] }) } },
          { provide: ClassesService, useValue: { list: () => of({ data: [] }) } },
          { provide: SessionsService, useValue: sessionsServiceMock },
          { provide: AttendanceService, useValue: attendanceServiceMock },
          { provide: StudentsService, useValue: studentsServiceMock },
          { provide: EnrollmentsService, useValue: enrollmentsServiceMock },
        ],
      }).compileComponents();
      const back = vi.spyOn(TestBed.inject(Location), 'back').mockImplementation(() => undefined);
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

      TestBed.inject(AuthService)['_permissions'].set(['view_reports']); // 看得到操作紀錄（#3394）
      fixture = TestBed.createComponent(SessionsPage);
      fixture.componentRef.setInput('page', {
        label: 'Test',
        relativePath: '',
        absolutePath: '',
        role: undefined,
        icon: '',
        showInMenu: true,
      });
      await settle();
      expect(drawer().open).toBe(true);

      drawer().close();
      await settle();

      expect(back).not.toHaveBeenCalled();
      expect(navigate).toHaveBeenCalledWith(
        [],
        expect.objectContaining({ fragment: undefined, replaceUrl: true }),
      );
    });

    // #2651：「全部異動」只留異動條右邊那個入口；⋯ 不再有第二個名字
    it('「⋯」選單沒有「全部異動」', async () => {
      await settle();
      expect(moreItems().map((i) => i.label)).not.toContain('全部異動');
    });

    // #1441：360px 時週日期條字黏在一起。jsdom 不跑 Tailwind，
    // 這裡釘的是意圖（手機字級），結果由 PR 的 360 實拍證明。
    it('週日期條用 A6 字級（手機 text-base、桌機 text-lg）；‹ › 鈕 44 見方', async () => {
      await settle();
      const el = fixture.nativeElement as HTMLElement;
      const mobile = el.querySelectorAll('[data-part="dtabs"] button b.wide\\:hidden');
      const desktop = el.querySelectorAll('[data-part="dtabs"] button b.max-wide\\:hidden');
      expect(mobile.length).toBe(7);
      expect(desktop.length).toBe(7);
      for (const b of Array.from(mobile)) expect(b.classList.contains('text-base')).toBe(true);
      for (const b of Array.from(desktop)) expect(b.classList.contains('wide:text-lg')).toBe(true);
      // ‹ › 桌機手機都是換週（12-05 擁有者）
      for (const label of ['上一週', '下一週']) {
        const btn = el.querySelector(`button[aria-label="${label}"]`) as HTMLElement;
        expect(btn.classList.contains('size-11'), label).toBe(true);
      }
    });
  });

  /** 異動頁「看這堂」（#1314）：日視圖切到那天，**載完課表後**才打開那一堂的選單 */
  describe('focusDate／focusSession', () => {
    type F = {
      day: () => Date;
      mode: () => string;
      pendingMenuSession: () => string | null;
    };
    async function open(
      query: Record<string, string>,
      list: Subject<ReturnType<typeof makeListResponse>> | null = null,
    ) {
      TestBed.resetTestingModule();
      routeQueryParams = query;
      if (list) sessionsServiceMock.list.mockReturnValueOnce(list as never);
      await TestBed.configureTestingModule({
        imports: [SessionsPage],
        providers: [
          MessageService,
          provideRouter([]),
          {
            provide: ActivatedRoute,
            useValue: {
              fragment: routeFragment.asObservable(),
              get snapshot() {
                return { queryParams: routeQueryParams };
              },
            },
          },
          { provide: ReferenceDataService, useValue: refDataMock },
          { provide: CoursesService, useValue: { list: () => of({ data: [] }) } },
          { provide: ClassesService, useValue: { list: () => of({ data: [] }) } },
          { provide: SessionsService, useValue: sessionsServiceMock },
          { provide: AttendanceService, useValue: attendanceServiceMock },
          { provide: StudentsService, useValue: studentsServiceMock },
          { provide: EnrollmentsService, useValue: enrollmentsServiceMock },
        ],
      }).compileComponents();
      TestBed.inject(AuthService)['_permissions'].set(['view_reports']); // 看得到操作紀錄（#3394）
      const f = TestBed.createComponent(SessionsPage);
      f.componentRef.setInput('page', {
        label: 'Test',
        relativePath: '',
        absolutePath: '',
        role: undefined,
        icon: '',
        showInMenu: true,
      });
      f.detectChanges();
      return { f, c: f.componentInstance as unknown as F };
    }

    it('切到那天（固定時鐘 4/15，目標 10/20 與真實今天不同）並查那一天', async () => {
      sessionsServiceMock.list.mockClear();
      const { f, c } = await open({ focusDate: '2026-10-20', focusSession: 's-1' });
      await f.whenStable();
      expect(format(c.day(), 'yyyy-MM-dd')).toBe('2026-10-20');
      expect(c.mode()).toBe('day');
      const firstCall = sessionsServiceMock.list.mock.calls[0] as unknown as [
        { dateFrom?: string; dateTo?: string },
      ];
      expect(JSON.stringify(firstCall[0])).toContain('2026-10-20');
    });

    it('課表還沒載完時不消耗待開的那一堂；載完才消耗', async () => {
      const pending = new Subject<ReturnType<typeof makeListResponse>>();
      const { f, c } = await open({ focusDate: '2026-10-20', focusSession: 's-1' }, pending);
      await f.whenStable();
      expect(c.pendingMenuSession()).toBe('s-1');
      pending.next(makeListResponse());
      pending.complete();
      f.detectChanges();
      await f.whenStable();
      expect(c.pendingMenuSession()).toBeNull();
    });

    // #1314 S3：那一堂在課表上找不到 → 說出來，不要只切天；有篩選與沒篩選的原因不同，文案分開
    it.each([
      [true, '清除篩選'],
      [false, '刪除或改到別天'],
    ])('找不到那一堂（有篩選：%s）：出提示，detail 含「%s」', async (filtered, phrase) => {
      const add = vi.spyOn(MessageService.prototype, 'add');
      try {
        const pending = new Subject<ReturnType<typeof makeListResponse>>();
        const { f, c } = await open(
          { focusDate: '2026-10-20', focusSession: 'no-such-session' },
          pending,
        );
        const page = c as unknown as { selectedTeacherIds: { set: (v: string[]) => void } };
        if (filtered) page.selectedTeacherIds.set(['t-1']);
        pending.next(makeListResponse());
        pending.complete();
        f.detectChanges();
        await f.whenStable();
        f.detectChanges();
        await f.whenStable();
        expect(add).toHaveBeenCalledWith(
          expect.objectContaining({
            severity: 'info',
            summary: '這一堂在課表上看不到',
            detail: expect.stringContaining(phrase),
          }),
        );
      } finally {
        add.mockRestore();
      }
    });

    it('壞網址（日期不存在）：維持今天、不設待開', async () => {
      const { c } = await open({ focusDate: '2026-13-45', focusSession: 's-1' });
      expect(format(c.day(), 'yyyy-MM-dd')).toBe('2026-04-15');
      expect(c.pendingMenuSession()).toBeNull();
    });

    it('同時帶了篩選條件（結果模式）：不處理 focus', async () => {
      const { c } = await open({
        classId: 'class-1',
        focusDate: '2026-10-20',
        focusSession: 's-1',
      });
      expect(c.mode()).toBe('results');
      expect(c.pendingMenuSession()).toBeNull();
      // 待開的那堂會被 effect 消耗掉，所以光看它是 null 抓不到「沒擋」；day 沒被切走才是證據
      expect(format(c.day(), 'yyyy-MM-dd')).toBe('2026-04-15');
    });
  });

  /** #1314 課表：A6 工具列只畫 ‹ 本週 ›、日期條、篩選與批次處理，其餘收進「⋯」，數字＝待處理堂數 */
  describe('「⋯」選單', () => {
    type C = {
      monthUnassignedCount: { set: (v: number) => void };
      todayPendingAttendanceCount: { set: (v: number) => void };
      hiddenCancelledCount: { set: (v: number) => void };
      moreMenuItems: () => { label?: string; separator?: boolean }[];
    };
    const c = () => component as unknown as C;
    const labels = () =>
      c()
        .moreMenuItems()
        .map((i) => i.label);
    const badge = () =>
      (fixture.nativeElement as HTMLElement).querySelector(
        '.more-menu-badge',
      ) as HTMLElement | null;
    const trigger = () =>
      (fixture.nativeElement as HTMLElement).querySelector('.more-menu-trigger') as HTMLElement;

    it('沒有待處理：沒有數字、沒有未指派／未點名項，固定項都在', () => {
      c().monthUnassignedCount.set(0);
      c().todayPendingAttendanceCount.set(0);
      fixture.detectChanges();
      expect(badge()).toBeNull();
      expect(trigger().getAttribute('aria-label')).toBe('更多');
      // 12-04：篩選與批次都在工具列；手機工具列放不下操作紀錄，收進 ⋯（只在手機）。
      // #3154：批次處理手機也折進 ⋯（只在手機）
      expect(labels()).toEqual(['批次處理', '操作紀錄', '隱藏停課']);
      const [batch, log] = c().moreMenuItems() as { styleClass?: string }[];
      expect(batch.styleClass).toBe('wide:hidden');
      expect(log.styleClass).toBe('wide:hidden');
      expect(
        (fixture.nativeElement as HTMLElement)
          .querySelector('app-audit-log-button')!
          .classList.contains('max-wide:hidden'),
      ).toBe(true);
      // #2006：桌機的操作紀錄是工具列的時鐘圖示鈕（全站統一）
      const open = vi.spyOn(
        c() as unknown as { openOperationsLog: () => void },
        'openOperationsLog',
      );
      open.mockImplementation(() => undefined);
      (fixture.nativeElement as HTMLElement)
        .querySelector<HTMLButtonElement>('app-audit-log-button button')!
        .click();
      expect(open).toHaveBeenCalled();
    });

    it('待辦帶字放在課表上方，0 不畫；⋯ 沒有徽章、沒有待辦項（#2621 C-05）', () => {
      const root = () => fixture.nativeElement as HTMLElement;
      const text = (id: string) =>
        root().querySelector(`[data-testid="${id}"]`)?.textContent?.replace(/\s+/g, ' ').trim();
      c().monthUnassignedCount.set(1);
      c().todayPendingAttendanceCount.set(0);
      fixture.detectChanges();
      expect(text('todo-unassigned')).toBe('本月未指派 1 堂');
      expect(root().querySelector('[data-testid="todo-untaken"]')).toBeNull();
      // #3154：本月未指派手機折進 ⋯——桌機照畫；只剩它時整行手機不佔位
      const cls = (id: string) => root().querySelector(`[data-testid="${id}"]`)!.classList;
      expect(cls('todo-unassigned')).toContain('max-wide:hidden');
      expect(cls('todo-links')).toContain('max-wide:hidden');
      const folded = c().moreMenuItems()[0] as { label?: string; styleClass?: string };
      expect(folded).toMatchObject({ label: '本月未指派 1 堂', styleClass: 'wide:hidden' });

      c().monthUnassignedCount.set(0);
      c().todayPendingAttendanceCount.set(3);
      fixture.detectChanges();
      expect(text('todo-untaken')).toBe('今日未點名 3 堂');
      expect(root().querySelector('[data-testid="todo-unassigned"]')).toBeNull();
      // 今日未點名手機照留
      expect(cls('todo-untaken')).not.toContain('max-wide:hidden');
      expect(cls('todo-links')).not.toContain('max-wide:hidden');

      c().todayPendingAttendanceCount.set(0);
      fixture.detectChanges();
      expect(root().querySelector('[data-testid="todo-links"]')).toBeNull();

      c().monthUnassignedCount.set(3);
      c().todayPendingAttendanceCount.set(2);
      fixture.detectChanges();
      expect(badge()).toBeNull();
      expect(trigger().getAttribute('aria-label')).toBe('更多');
      // ⋯ 只有手機折進來的未指派；未點名不進 ⋯
      expect(labels().filter((l) => l?.includes('未指派'))).toEqual(['本月未指派 3 堂']);
      expect(labels().some((l) => l?.includes('未點名'))).toBe(false);
      expect(c().moreMenuItems()[0]?.separator).toBeUndefined();
    });

    it('點待辦走既有的篩選（未點名 → 今日未點名篩選）', () => {
      const run = vi
        .spyOn(
          component as unknown as { onFilterPendingAttendance: () => void },
          'onFilterPendingAttendance',
        )
        .mockImplementation(() => undefined);
      c().todayPendingAttendanceCount.set(2);
      fixture.detectChanges();
      (fixture.nativeElement as HTMLElement)
        .querySelector<HTMLButtonElement>('[data-testid="todo-untaken"]')!
        .click();
      expect(run).toHaveBeenCalled();
    });

    // R5-3：數字只算已經上完的（API 那頭同一支判準），點進去的清單也要同一個條件 ——
    // 不然「今日未點名 2 堂」點進去冒出還沒上的課
    it('今日未點名篩選：送出沒點名＋只看已經上完的課（endedOnly）', () => {
      (
        component as unknown as { onFilterPendingAttendance: () => void }
      ).onFilterPendingAttendance();
      expect(sessionsServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ attendanceTaken: false, endedOnly: true }),
      );
    });

    it('已隱藏 N 堂停課：色面外有揭露鈕（#640），⋯ 不再提供「隱藏停課」', () => {
      c().hiddenCancelledCount.set(0);
      fixture.detectChanges();
      expect(
        (fixture.nativeElement as HTMLElement).querySelector('.sessions-hidden-note'),
      ).toBeNull();
      c().hiddenCancelledCount.set(1);
      fixture.detectChanges();
      const note = (fixture.nativeElement as HTMLElement).querySelector('.sessions-hidden-note');
      expect(note?.textContent).toContain('已隱藏 1 堂停課');
      expect(labels()).not.toContain('隱藏停課');
    });

    it('有篩選但沒有被隱藏的停課：篩選列在、揭露鈕不在（0 堂不寫「已隱藏 0 堂」）', () => {
      c().hiddenCancelledCount.set(0);
      (
        component as unknown as { selectedTeacherIds: { set: (v: string[]) => void } }
      ).selectedTeacherIds.set(['t1']);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.textContent).toContain('清除篩選');
      expect(el.querySelector('.sessions-hidden-note')).toBeNull();
    });

    it('選了頂欄分校：待辦項寫「此分校」；沒選就不寫', () => {
      const todo = () =>
        (component as unknown as { todoLinks: () => { label: string }[] })
          .todoLinks()
          .map((l) => l.label);
      c().monthUnassignedCount.set(2);
      c().todayPendingAttendanceCount.set(3);
      expect(todo()).toEqual(['今日未點名 3 堂', '本月未指派 2 堂']);

      refDataMock.campuses.set([{ id: 'campus-1', name: '文山旗艦校' }]);
      TestBed.inject(CampusContextService).select('campus-1');
      expect(todo()).toEqual(['此分校今日未點名 3 堂', '此分校本月未指派 2 堂']);
    });

    describe('篩選結果的標題與日期鈕（#3598）', () => {
      type R = {
        mode: { set: (v: string) => void };
        listDateRange: { set: (v: Date[]) => void };
        totalSessions: { set: (v: number) => void };
        selectedTeacherIds: { set: (v: string[]) => void };
        onFilterPendingAttendance: () => void;
      };
      const r = () => component as unknown as R;
      const root = () => fixture.nativeElement as HTMLElement;
      const lines = () =>
        (component as unknown as { headlineLines: () => (string | null)[] }).headlineLines();
      const chip = () => root().querySelector('[data-testid="result-range"]')?.textContent?.trim();
      const results = (from: string, to: string) => {
        r().mode.set('results');
        r().listDateRange.set([parseISO(from), parseISO(to)]);
        r().totalSessions.set(2);
        fixture.detectChanges();
      };

      it('只有日期條件：寫日期與堂數，一天帶星期、多天寫起訖；沒有「清除篩選」', () => {
        results('2026-12-24', '2026-12-24');
        expect(lines()).toEqual(['12/24（四）', '2 堂課。']);
        expect(chip()).toBe('12/24（四）');
        expect(root().textContent).not.toContain('清除篩選');
        expect(root().textContent).not.toContain('篩選中');
        results('2026-12-01', '2026-12-31');
        expect(lines()).toEqual(['12/1–12/31', '2 堂課。']);
        expect(chip()).toBe('12/1–12/31');
      });

      it('還有別的條件：寫「符合篩選的」，不寫日期', () => {
        results('2026-12-24', '2026-12-24');
        r().selectedTeacherIds.set(['t1']);
        expect(lines()).toEqual(['符合篩選的 2 堂課。', null]);
      });

      it('從未點名進來：標題說還沒點名、有「清除篩選」；再選老師也說篩過', () => {
        r().onFilterPendingAttendance();
        r().totalSessions.set(2);
        fixture.detectChanges();
        expect(lines()).toEqual(['還沒點名的 2 堂課。', null]);
        expect(root().textContent).toContain('清除篩選');
        r().selectedTeacherIds.set(['t1']);
        expect(lines()).toEqual(['符合篩選、還沒點名的 2 堂課。', null]);
      });

      /** 開篩選視窗，回它拿到的資料 */
      const dialogData = () => {
        const c = component as unknown as {
          dialogService: { open: (...a: unknown[]) => unknown };
          openAdvancedFiltersDialog: () => void;
        };
        const open = vi
          .spyOn(c.dialogService, 'open')
          .mockReturnValue({ onClose: of(undefined) } as never);
        c.openAdvancedFiltersDialog();
        return (open.mock.lastCall?.[1] as { data: { canClear: boolean; pendingOnly: boolean } })
          .data;
      };

      it('只有未點名這一個條件：頁面有「清除篩選」、視窗也清得掉', () => {
        r().onFilterPendingAttendance();
        // 只留未點名：連結順帶帶來的狀態不算在內，免得是它撐住這兩個斷言
        (
          component as unknown as { selectedStatuses: { set: (v: string[]) => void } }
        ).selectedStatuses.set(['scheduled', 'completed', 'cancelled']);
        fixture.detectChanges();
        expect(root().textContent).toContain('清除篩選');
        expect(dialogData()).toMatchObject({ canClear: true, pendingOnly: true });
      });

      it('只有日期條件：視窗沒有東西可清', () => {
        results('2026-12-24', '2026-12-24');
        expect(dialogData()).toMatchObject({ canClear: false, pendingOnly: false });
      });

      it('只看一天：清單不再寫日期標題；多天每天一個', () => {
        const rows = ['2026-12-24', '2026-12-25'].map((date, i) => ({
          id: `s${i}`,
          sessionDate: date,
          startTime: '17:00:00',
          endTime: '18:00:00',
          status: 'scheduled',
          className: '國二數學',
          classId: 'c1',
          assignmentStatus: 'assigned',
        }));
        const list = (component as unknown as { sessions: { set: (v: unknown[]) => void } })
          .sessions;
        const headings = () =>
          [...root().querySelectorAll('h2')]
            .map((h) => h.textContent!.replace(/\s+/g, ' ').trim())
            .filter((t) => /^\d+\/\d+ 週/.test(t));
        results('2026-12-24', '2026-12-24');
        list.set(rows.slice(0, 1));
        fixture.detectChanges();
        expect(root().textContent).toContain('國二數學');
        expect(headings()).toEqual([]);
        results('2026-12-24', '2026-12-25');
        list.set(rows);
        fixture.detectChanges();
        expect(headings()).toEqual(['12/24 週四', '12/25 週五']);
      });

      describe('未點名帶來的條件算進篩選數、在視窗裡清得掉', () => {
        const filterText = () =>
          root()
            .querySelector('[data-testid="toolbar-filter"]')
            ?.textContent?.replace(/\s+/g, ' ')
            .trim();
        /** 選了一位老師，開篩選視窗、以 `result` 關窗；`pending`＝先從未點名進來 */
        const closeWith = (result: unknown, pending = true) => {
          results('2026-12-01', '2026-12-30');
          if (pending) r().onFilterPendingAttendance();
          r().selectedTeacherIds.set(['t1']);
          fixture.detectChanges();
          if (pending) expect(filterText()).toBe('篩選 · 2');
          const c = component as unknown as {
            dialogService: { open: (...a: unknown[]) => unknown };
            openAdvancedFiltersDialog: () => void;
          };
          const open = vi
            .spyOn(c.dialogService, 'open')
            .mockReturnValue({ onClose: of(result) } as never);
          const before = chip();
          c.openAdvancedFiltersDialog();
          fixture.detectChanges();
          expect(open).toHaveBeenCalledWith(
            SessionAdvancedFiltersDialogComponent,
            expect.objectContaining({
              data: expect.objectContaining({ pendingOnly: pending, canClear: true }),
            }),
          );
          return before;
        };
        const lastQuery = () =>
          (
            sessionsServiceMock.list.mock.lastCall as unknown as [SessionQueryParams] | undefined
          )?.[0];

        it('清除篩選：條件全清、日期不動、重讀', () => {
          const before = closeWith('clear');
          expect(before).toBeTruthy();
          expect(chip()).toBe(before);
          expect(filterText()).toBe('篩選');
          expect((component as unknown as { mode: () => string }).mode()).toBe('results');
          expect(lastQuery()).toMatchObject({ attendanceTaken: undefined, endedOnly: false });
          expect(lastQuery()?.teacherIds ?? []).toEqual([]);
        });

        const NO_CANCELLED = ['scheduled', 'completed'];
        const ALL = ['scheduled', 'completed', 'cancelled'];
        const apply = (over: object, pending = true) => {
          const today = format(new Date(), 'yyyy-MM-dd');
          // 視窗回傳的是未點名那下帶來的狀態，不是全部
          closeWith(
            {
              from: today,
              to: today,
              courseIds: [],
              classIds: [],
              studentIds: [],
              teacherIds: [],
              statuses: NO_CANCELLED,
              pendingOnly: false,
              ...over,
            },
            pending,
          );
        };

        it('取消「只看還沒點名的課」→ 篩選歸零、停課回來', () => {
          apply({});
          expect(filterText()).toBe('篩選');
          expect(lastQuery()).toMatchObject({
            attendanceTaken: undefined,
            endedOnly: false,
            statuses: ALL,
          });
        });

        it('取消時視窗回傳的狀態順序不同（取消再勾回）→ 一樣還原', () => {
          apply({ statuses: ['completed', 'scheduled'] });
          expect(filterText()).toBe('篩選');
          expect(lastQuery()).toMatchObject({ attendanceTaken: undefined, statuses: ALL });
        });

        it('不是從未點名來、停課收著，開視窗改老師再套用 → 停課照樣收著', () => {
          (
            component as unknown as { selectedStatuses: { set: (v: string[]) => void } }
          ).selectedStatuses.set(NO_CANCELLED);
          apply({ teacherIds: ['t2'] }, false);
          expect(lastQuery()).toMatchObject({ teacherIds: ['t2'], statuses: NO_CANCELLED });
        });

        it('還勾著 → 照舊只算一項、停課照藏', () => {
          apply({ pendingOnly: true });
          expect(filterText()).toBe('篩選 · 1');
          expect(lastQuery()).toMatchObject({
            attendanceTaken: false,
            endedOnly: true,
            statuses: NO_CANCELLED,
          });
        });

        it('取消、但自己另外改過狀態 → 狀態照他選的', () => {
          apply({ statuses: ['cancelled'] });
          expect(filterText()).toBe('篩選 · 1');
          expect(lastQuery()).toMatchObject({
            attendanceTaken: undefined,
            statuses: ['cancelled'],
          });
        });
      });

      it('「回到課表」在工具列，按了回到單日、日期鈕收掉', () => {
        results('2026-12-24', '2026-12-24');
        root().querySelector<HTMLButtonElement>('[data-testid="back-to-schedule"]')!.click();
        fixture.detectChanges();
        expect((component as unknown as { mode: () => string }).mode()).toBe('day');
        expect(chip()).toBeUndefined();
      });
    });

    it('結果模式（篩選中）不提供「隱藏停課」；單日才有', () => {
      expect(labels()).toContain('隱藏停課');
      (component as unknown as { mode: { set: (v: string) => void } }).mode.set('results');
      expect(labels()).not.toContain('隱藏停課');
    });

    it('Hero 不再放未指派／未點名連結', () => {
      c().monthUnassignedCount.set(2);
      c().todayPendingAttendanceCount.set(2);
      fixture.detectChanges();
      expect(
        (fixture.nativeElement as HTMLElement).querySelector('app-page-open')?.textContent,
      ).not.toContain('未指派');
    });
  });

  /** #1314 conformance（課表）：工具列的 A6 樣式——選中態、日期條、今天標籤、快速選取 */
  describe('週列橫向滑動換週（12-05 擁有者）', () => {
    type Sw = {
      pendingDay: () => Date;
      swipeDx: () => number;
      swipeStart: (e: unknown) => void;
      swipeMove: (e: unknown) => void;
      swipeEnd: (e: unknown) => void;
      setDay: (d: Date) => void;
    };
    const c = () => component as unknown as Sw;
    const ev = (x: number, y = 0, pointerType = 'touch') => ({
      pointerId: 1,
      pointerType,
      clientX: x,
      clientY: y,
    });
    const swipe = (dx: number, dy = 0, pointerType = 'touch') => {
      c().swipeStart(ev(200, 100, pointerType));
      c().swipeMove(ev(200 + dx, 100 + dy, pointerType));
      c().swipeEnd(ev(200 + dx, 100 + dy, pointerType));
    };

    const md = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;

    it('往左滑過 40px＝下一週、往右滑＝上一週，都落在那週週一（12-06 擁有者）', async () => {
      await fixture.whenStable();
      expect(md(c().pendingDay())).toBe('4/15');
      swipe(-60);
      expect(md(c().pendingDay())).toBe('4/20');
      swipe(80);
      expect(md(c().pendingDay())).toBe('4/13');
    });

    it('手機（<wide）：‹ › 換週落在週一；日期條有小字', async () => {
      await fixture.whenStable();
      const k = component as unknown as {
        isWide: { set: (v: boolean) => void };
        stripCaption: (d: Date) => readonly string[];
        stripSessions: { set: (v: unknown[]) => void };
        shiftWeek: (n: 1 | -1) => void;
      };
      k.isWide.set(false);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('[aria-label="檢視"]')).toBeNull();
      expect(el.querySelector('button[aria-label="上一週"]')).not.toBeNull();
      k.shiftWeek(1);
      expect(md(c().pendingDay())).toBe('4/20');
      const day = c().pendingDay();
      const iso = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
      expect(k.stripCaption(day)).toEqual(['—']);
      k.stripSessions.set([
        { sessionDate: iso, status: 'scheduled', assignmentStatus: 'assigned' },
        { sessionDate: iso, status: 'cancelled', assignmentStatus: 'assigned' },
        { sessionDate: iso, status: 'scheduled', assignmentStatus: 'assigned' },
      ]);
      expect(k.stripCaption(day)).toEqual(['3 堂', '1 停']);
      k.stripSessions.set([
        { sessionDate: iso, status: 'scheduled', assignmentStatus: 'unassigned' },
      ]);
      expect(k.stripCaption(day)).toEqual(['1 堂', '沒老師']);
    });

    describe('matchMedia', () => {
      afterEach(() => vi.unstubAllGlobals());
      type Mq = {
        matches: boolean;
        addEventListener: (t: string, f: () => void) => void;
        removeEventListener: () => void;
      };
      /** 假的 matchMedia：減少動態、桌機寬度各自可控，並抓到 `change` 的處理函式 */
      const stubMedia = (opts: { reduce?: boolean; wide?: boolean }) => {
        const wide: Mq = {
          matches: opts.wide ?? true,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        };
        const fire: Array<() => void> = [];
        wide.addEventListener = (_t, f) => fire.push(f);
        vi.stubGlobal('matchMedia', (q: string) =>
          q.includes('reduced-motion')
            ? {
                matches: opts.reduce ?? false,
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
              }
            : wide,
        );
        return { wide, fire };
      };
      const fresh = async () => {
        fixture = TestBed.createComponent(SessionsPage);
        component = fixture.componentInstance;
        fixture.componentRef.setInput('page', {
          label: 'Test',
          relativePath: '',
          absolutePath: '',
          role: undefined,
          icon: '',
          showInMenu: true,
        });
        await fixture.whenStable();
      };

      it('減少動態：日期條不跟手，放手仍照常換週', async () => {
        stubMedia({ reduce: true });
        await fresh();
        c().swipeStart(ev(200));
        c().swipeMove(ev(150));
        expect(c().swipeDx()).toBe(0);
        c().swipeEnd(ev(150));
        expect(md(c().pendingDay())).toBe('4/20');
      });
    });

    it('小字依日期分格：只算那一天的堂數，停課另計', async () => {
      await fixture.whenStable();
      const k = component as unknown as {
        stripCaption: (d: Date) => readonly string[];
        stripSessions: { set: (v: unknown[]) => void };
      };
      k.stripSessions.set([
        { sessionDate: '2026-04-13', status: 'scheduled', assignmentStatus: 'assigned' },
        { sessionDate: '2026-04-13', status: 'scheduled', assignmentStatus: 'assigned' },
        { sessionDate: '2026-04-14', status: 'cancelled', assignmentStatus: 'assigned' },
      ]);
      expect(k.stripCaption(new Date(2026, 3, 13))).toEqual(['2 堂', '']);
      expect(k.stripCaption(new Date(2026, 3, 14))).toEqual(['1 堂', '1 停']);
      expect(k.stripCaption(new Date(2026, 3, 15))).toEqual(['—']);
    });

    it('手機小字的查詢範圍是整週（週一到週日，含週日）', async () => {
      const k = component as unknown as {
        isWide: { set: (v: boolean) => void };
        loadSessions: () => void;
      };
      k.isWide.set(false);
      sessionsServiceMock.list.mockClear();
      k.loadSessions();
      const ranges = (
        sessionsServiceMock.list.mock.calls as unknown as Array<[{ from: string; to: string }]>
      ).map(([q]) => `${q.from}~${q.to}`);
      expect(ranges).toContain('2026-04-13~2026-04-19');
    });

    it('桌機不畫小字：小字那層是 wide:hidden', async () => {
      await fixture.whenStable();
      fixture.detectChanges();
      const cap = (fixture.nativeElement as HTMLElement).querySelector(
        '[data-part="dtabs"] button span.flex-col',
      )!;
      expect(cap.classList).toContain('wide:hidden');
    });

    it('未過閾值：不換週、日期條回彈；滑動中跟手', async () => {
      await fixture.whenStable();
      const t = c().pendingDay().getTime();
      c().swipeStart(ev(200));
      c().swipeMove(ev(170));
      expect(c().swipeDx()).toBe(-15);
      c().swipeEnd(ev(170));
      expect(c().pendingDay().getTime()).toBe(t);
      expect(c().swipeDx()).toBe(0);
    });

    it('垂直位移比水平大：當捲動，不換週', async () => {
      await fixture.whenStable();
      const t = c().pendingDay().getTime();
      swipe(-50, 80);
      expect(c().pendingDay().getTime()).toBe(t);
    });

    it('滑鼠不掛手勢', async () => {
      await fixture.whenStable();
      const t = c().pendingDay().getTime();
      swipe(-100, 0, 'mouse');
      expect(c().pendingDay().getTime()).toBe(t);
    });

    it('滑完放手那一下的點擊不算點日期', async () => {
      await fixture.whenStable();
      swipe(-60);
      const t = c().pendingDay().getTime();
      c().setDay(new Date(2020, 0, 1));
      expect(c().pendingDay().getTime()).toBe(t);
    });
  });

  describe('A6 工具列樣式', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const setMode = (m: string) => {
      (component as unknown as { mode: { set: (v: string) => void } }).mode.set(m);
      fixture.detectChanges();
    };

    it('日期條：選中的那天日期 zinc-900、週X zinc-700；其餘日期 zinc-700、週X zinc-500；今天是 <i>', () => {
      setMode('day');
      const tabs = Array.from(el().querySelectorAll('[data-part="dtabs"] button'));
      const sel = tabs.filter((t) => t.getAttribute('aria-current') === 'date');
      expect(sel.length).toBe(1);
      for (const t of tabs) {
        const isSel = t === sel[0];
        const b = t.querySelector('b')!;
        expect(t.classList.contains('text-zinc-700'), '選中 → 按鈕 zinc-700').toBe(isSel);
        expect(t.classList.contains('text-zinc-500'), '未選 → 按鈕 zinc-500').toBe(!isSel);
        expect(b.classList.contains('text-zinc-900')).toBe(isSel);
        expect(b.classList.contains('text-zinc-700')).toBe(!isSel);
        expect(t.classList.contains('leading-[1.25]')).toBe(true);
      }
    });

    it('「今天」標籤是 <i>（A6 role），而且只有今天那一格有', () => {
      const labels = el().querySelectorAll('[data-part="dtabs"] i');
      expect(labels.length).toBe(1); // 固定時鐘 4/15 在預設那週裡，所以一定有；0 個（改成 span）要紅
      for (const i of Array.from(labels)) {
        expect(i.textContent?.trim()).toBe('今天');
        expect(i.classList.contains('not-italic')).toBe(true);
      }
    });

    // 12-04 擁有者：篩選只留工具列這一個入口、桌機手機同一顆；批次處理在它旁邊
    it('工具列「篩選」桌機手機都在（tbar-control 等高）：沒條件寫篩選、有條件帶數字，點了開篩選', () => {
      const btn = () => el().querySelector('[data-testid="toolbar-filter"]') as HTMLButtonElement;
      expect(btn().className).not.toContain('wide:hidden');
      expect(btn().classList.contains('tbar-control')).toBe(true);
      expect(btn().textContent!.trim()).toBe('篩選');
      const open = vi
        .spyOn(
          component as unknown as { openAdvancedFiltersDialog: () => void },
          'openAdvancedFiltersDialog',
        )
        .mockImplementation(() => undefined);
      btn().click();
      expect(open).toHaveBeenCalled();
      (
        component as unknown as { selectedTeacherIds: { set: (v: string[]) => void } }
      ).selectedTeacherIds.set(['t1']);
      (
        component as unknown as { selectedClassIds: { set: (v: string[]) => void } }
      ).selectedClassIds.set(['c1']);
      fixture.detectChanges();
      expect(btn().textContent!.replace(/\s+/g, '')).toBe('篩選·2');
    });

    it('整頁只有一個篩選入口：⋯ 沒有、篩選列沒有「進階篩選」', () => {
      const c = component as unknown as {
        moreMenuItems: () => { label?: string }[];
        mode: { set: (v: string) => void };
        selectedTeacherIds: { set: (v: string[]) => void };
      };
      c.selectedTeacherIds.set(['t1']);
      c.mode.set('results');
      fixture.detectChanges();
      expect(c.moreMenuItems().map((i) => i.label)).not.toContain('進階篩選');
      expect(el().textContent).not.toContain('進階篩選');
      expect(el().querySelectorAll('[data-testid="toolbar-filter"]')).toHaveLength(1);
    });

    it('工具列「批次處理」：桌機在工具列、tbar-control 等高；手機折進 ⋯（#3154）；⋯ 裡沒有「勾選課堂」', () => {
      const btn = el().querySelector('[data-testid="toolbar-batch"]') as HTMLButtonElement;
      expect(btn.textContent!.trim()).toBe('批次處理');
      expect(btn.classList.contains('max-wide:hidden')).toBe(true);
      expect(btn.classList.contains('tbar-control')).toBe(true);
      const items = (
        component as unknown as {
          moreMenuItems: () => { label?: string; styleClass?: string; command?: () => void }[];
        }
      ).moreMenuItems();
      expect(items.map((i) => i.label)).not.toContain('勾選課堂');
      const batch = items.find((i) => i.label === '批次處理')!;
      expect(batch.styleClass).toBe('wide:hidden');
      const start = vi
        .spyOn(component as unknown as { startBatch: () => void }, 'startBatch')
        .mockImplementation(() => undefined);
      batch.command!();
      expect(start).toHaveBeenCalled();
      expect(el().textContent).not.toContain('一次勾');
    });

    it('‹ › 桌機也換週、落在那週週一（12-06 擁有者；12-05 起不再是前一天／後一天）', () => {
      const c = component as unknown as { day: () => Date };
      const md = () => `${c.day().getMonth() + 1}/${c.day().getDate()}`;
      const click = (label: string) => {
        (el().querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click();
        fixture.detectChanges();
      };
      expect(el().querySelector('button[aria-label="後一天"]')).toBeNull();
      expect(md()).toBe('4/15');
      click('下一週');
      expect(md()).toBe('4/20');
      click('上一週');
      expect(md()).toBe('4/13');
      click('上一週');
      expect(md()).toBe('4/6');
    });

    it('工具列上方沒有框線（#1620 使用者裁定 2）；手機工具在週列之前、整列', () => {
      const tools = el().querySelector('[data-testid="toolbar-filter"]')!.parentElement!;
      expect(tools.classList.contains('border-t')).toBe(false);
      expect(tools.classList.contains('max-wide:w-full')).toBe(true);
      expect(tools.classList.contains('ml-auto')).toBe(true);
    });

    // 12-06 擁有者二版：手機 週列 → 分隔線 → 按鈕列（order 1/2/3）；桌機不分隔、順序不動
    it('手機順序：週列在按鈕列之前、中間有分隔線；桌機沒有分隔線（wide:hidden）', () => {
      const order = (n: Element) =>
        Array.from(n.classList).find((c) => c.startsWith('max-wide:order-'));
      const week = el().querySelector('[data-part="week-row"]')!;
      const divider = el().querySelector('[data-part="toolbar-divider"]')!;
      const tools = el().querySelector('[data-testid="toolbar-filter"]')!.parentElement!;
      expect([week, divider, tools].map(order)).toEqual([
        'max-wide:order-1',
        'max-wide:order-2',
        'max-wide:order-3',
      ]);
      expect(divider.classList).toContain('wide:hidden');
      // 桌機：DOM 順序仍是 週列容器 → 週總覽 → 工具
      const dom = [week, el().querySelector('[data-testid="week-page-link"]')!, tools];
      for (let i = 1; i < dom.length; i++) {
        expect(
          dom[i - 1].compareDocumentPosition(dom[i]) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      }
    });
  });

  /** 12-06 擁有者：手機工具列重排、換週落週一、換週／換日出骨架 */
  describe('手機工具列與換週骨架（12-06 擁有者）', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    type K = {
      day: () => Date;
      pendingDay: () => Date;
      shiftWeek: (n: number) => void;
      goThisWeek: () => void;
      setDay: (d: Date) => void;
      isWide: { set: (v: boolean) => void };
      stripCaption: (d: Date) => readonly string[];
    };
    const k = () => component as unknown as K;
    const md = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;
    const autoTick = () => document.dispatchEvent(new Event('visibilitychange'));
    const skeleton = () => el().querySelector('app-skeleton');
    const band = () => el().querySelector('app-page-open') as HTMLElement;
    /** 換週／換日超過 300ms 才出骨架（render-once）；用真的 setTimeout 等過門檻 */
    const pastSlow = async () => {
      await new Promise((r) => setTimeout(r, 320));
      fixture.detectChanges();
    };
    const headline = () => el().querySelector('[data-testid="headline"]')?.textContent?.trim();

    it('手機第一列三顆：篩選、本週、⋯（批次處理折進 ⋯，#3154）；分段鈕只在桌機', async () => {
      await fixture.whenStable();
      fixture.detectChanges();
      const tools = el().querySelector('[data-testid="toolbar-filter"]')!.parentElement!;
      // 手機看得到的（不是 max-wide:hidden）由左而右
      const visible = Array.from(tools.querySelectorAll('button'))
        .filter((b) => !b.closest('.max-wide\\:hidden'))
        .map((b) => b.getAttribute('aria-label') ?? b.textContent!.trim());
      expect(visible).toEqual(['篩選', '本週', '更多']);
      // 「本週」「⋯」靠右成一組
      const right = el().querySelector('[data-testid="toolbar-this-week"]')!.parentElement!;
      expect(right.classList).toContain('max-wide:ml-auto');
      expect(right.querySelector('.more-menu-trigger')).not.toBeNull();
      expect(el().querySelector('[data-testid="toolbar-this-week"]')!.classList).toContain(
        'wide:hidden',
      );
      // ‹ 本週 › 分段鈕手機收掉
      expect(el().querySelector('[aria-label="換週"]')!.classList).toContain('max-wide:hidden');
    });

    it('「本週」別週時按了回今天；已在本週也照常（不壞）', async () => {
      await fixture.whenStable();
      k().shiftWeek(2);
      fixture.detectChanges();
      (el().querySelector('[data-testid="toolbar-this-week"]') as HTMLButtonElement).click();
      expect(md(k().day())).toBe('4/15');
      (el().querySelector('[data-testid="toolbar-this-week"]') as HTMLButtonElement).click();
      expect(md(k().day())).toBe('4/15');
    });

    it('第二列「‹ 週列 ›」：箭頭夾在七天兩側、只在手機，按了換週落週一', async () => {
      await fixture.whenStable();
      fixture.detectChanges();
      const row = el().querySelector('[data-part="week-row"]')!;
      const kids = Array.from(row.children);
      expect(kids.map((n) => n.getAttribute('aria-label') ?? n.getAttribute('data-part'))).toEqual([
        '上一週',
        'dtabs',
        '下一週',
      ]);
      for (const b of [kids[0], kids[2]]) {
        expect(b.classList).toContain('w-9'); // 36px 寬
        expect(b.classList).toContain('wide:hidden');
      }
      expect(row.classList).toContain('items-stretch'); // 整格高可點
      (kids[2] as HTMLButtonElement).click();
      expect(md(k().day())).toBe('4/20');
      (kids[0] as HTMLButtonElement).click();
      expect(md(k().day())).toBe('4/13');
    });

    it('換週慢（過 300ms）：過門檻才換日期條數字、小字先空、色面變灰、內容出骨架；資料到了才收', async () => {
      await fixture.whenStable();
      k().isWide.set(false);
      const gate = new Subject<ReturnType<typeof makeListResponse>>();
      const strip = new Subject<ReturnType<typeof makeListResponse>>();
      sessionsServiceMock.list
        .mockReturnValueOnce(strip as never)
        .mockReturnValueOnce(gate as never);
      k().shiftWeek(1);
      fixture.detectChanges();
      const nums = () =>
        Array.from(el().querySelectorAll('[data-part="dtabs"] button b.wide\\:hidden')).map((b) =>
          b.textContent!.trim(),
        );
      // #2925：門檻內日期條還是舊週（快的話跟資料同一拍換）
      expect(nums()).toEqual(['4/13', '14', '15', '16', '17', '18', '19']);
      expect(md(k().day())).toBe('4/15'); // 內容還是舊的那天
      await pastSlow();
      expect(nums()).toEqual(['4/20', '21', '22', '23', '24', '25', '26']);
      expect(k().stripCaption(new Date(2026, 3, 20))).toEqual(['\u3000']);
      expect(skeleton()).not.toBeNull();
      expect(band().classList).toContain('grayscale');
      // 標題文字拿掉，留同高的空白佔位（色面不縮）
      expect(headline()).toBeUndefined();
      expect(el().querySelector('[data-testid="headline-placeholder"]')!.classList).toContain(
        'invisible',
      );
      strip.next(makeListResponse());
      // 小字先回來也不先換：跟課表同一拍
      expect(k().stripCaption(new Date(2026, 3, 20))).toEqual(['\u3000']);
      gate.next(makeListResponse());
      fixture.detectChanges();
      expect(skeleton()).toBeNull();
      expect(band().classList).not.toContain('grayscale');
      expect(headline()).toContain('4/20');
      expect(el().querySelector('[data-testid="headline-placeholder"]')).toBeNull();
      expect(k().stripCaption(new Date(2026, 3, 20))).toEqual(['—']);
    });

    it('換週快（300ms 內回來）：不出骨架、色面不變灰，標題舊句直接換新句（只重畫一次）', async () => {
      await fixture.whenStable();
      fixture.detectChanges();
      const before = headline();
      const gate = new Subject<ReturnType<typeof makeListResponse>>();
      sessionsServiceMock.list.mockReturnValueOnce(gate as never);
      k().shiftWeek(1);
      fixture.detectChanges();
      // 點下去到資料回來：畫面維持舊的
      expect(skeleton()).toBeNull();
      expect(band().classList).not.toContain('grayscale');
      expect(headline()).toBe(before);
      gate.next(makeListResponse());
      fixture.detectChanges();
      expect(headline()).not.toBe(before);
      expect(headline()).toContain('4/20');
      // 門檻時間過了也不補出骨架
      await pastSlow();
      expect(skeleton()).toBeNull();
      expect(band().classList).not.toContain('grayscale');
    });

    // #2925：快的換週（本機 60～95ms）——資料回來的同一個 change detection 裡，h1、最滿那行、
    // 手機日期條數字與小字全部已是新週；沒有舊字的複本、不對 h1／最滿那行跑任何動畫；小字不出現空白那一拍
    it('換週快：資料回來同一拍 h1、最滿那行、日期條、小字都換成新週，沒有舊字節點、不播換字動畫', async () => {
      const animated: HTMLElement[] = [];
      vi.stubGlobal('matchMedia', () => ({ matches: false }));
      const proto = HTMLElement.prototype as unknown as { animate?: unknown };
      proto.animate = function (this: HTMLElement) {
        animated.push(this);
        return { cancel: () => undefined, finished: new Promise(() => undefined) };
      };
      try {
        await fixture.whenStable();
        k().isWide.set(false);
        const week = (monday: string, n: number) =>
          makeListResponse(
            Array.from(
              { length: n },
              (_, i) =>
                ({
                  id: `${monday}-${i}`,
                  classId: 'c1',
                  className: '數學A',
                  courseId: 'co',
                  campusId: 'ca',
                  sessionDate: monday,
                  startTime: '17:00',
                  endTime: '18:00',
                  teacherId: 't1',
                  teacherName: '林',
                  status: 'scheduled',
                  assignmentStatus: 'assigned',
                  hasChanges: false,
                }) as Session,
            ),
          );
        // 先讓舊週的小字與「最滿」那行定下來（選中的是 4/15，課也排在 4/15）
        sessionsServiceMock.list
          .mockReturnValueOnce(of(week('2026-04-15', 2)) as never) // 小字（整週）
          .mockReturnValueOnce(of(week('2026-04-15', 2)) as never); // 課表（那天）
        (component as unknown as { loadSessions: (q?: boolean) => void }).loadSessions(true);
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(k().stripCaption(new Date(2026, 3, 15))[0]).toBe('2 堂');
        // 審核 S7：「最滿」那行換週前就在（同一個元素換字），而且沒掛 appTextSwap
        expect(el().querySelector('[data-testid="peak-line"]')?.textContent).toContain('今天最滿');
        expect(el().querySelector('[data-testid="peak-line"] [apptextswap]')).toBeNull();
        const h1 = el().querySelector('app-page-open h1') as HTMLElement;
        const oldTitle = headline()!;
        const nums = () =>
          Array.from(el().querySelectorAll('[data-part="dtabs"] button b.wide\\:hidden')).map((b) =>
            b.textContent!.trim(),
          );

        const strip = new Subject<ReturnType<typeof makeListResponse>>();
        const gate = new Subject<ReturnType<typeof makeListResponse>>();
        sessionsServiceMock.list
          .mockReturnValueOnce(strip as never)
          .mockReturnValueOnce(gate as never);
        k().shiftWeek(1);
        fixture.detectChanges();
        // 點下去到資料回來：舊週原封不動（日期條、小字、標題）
        expect(nums()[0]).toBe('4/13');
        expect(k().stripCaption(new Date(2026, 3, 15))[0]).toBe('2 堂');
        expect(headline()).toBe(oldTitle);

        strip.next(week('2026-04-20', 3));
        fixture.detectChanges();
        expect(nums()[0]).toBe('4/13'); // 小字先到也不先換
        gate.next(week('2026-04-20', 1));
        fixture.detectChanges();
        await Promise.resolve();
        await Promise.resolve();

        expect(nums()).toEqual(['4/20', '21', '22', '23', '24', '25', '26']);
        expect(k().stripCaption(new Date(2026, 3, 20))[0]).toBe('3 堂');
        expect(headline()).toContain('4/20');
        expect(el().querySelector('[data-testid="peak-line"]')?.textContent).toContain('4/20');
        // 沒有舊字節點：h1 旁、最滿那行裡都沒有舊週字的複本
        const all = el().querySelector('app-page-open')!.textContent!;
        expect(all).not.toContain(oldTitle.slice(0, 8));
        expect(el().querySelector('[data-testid="peak-line"]')!.textContent).not.toContain('今天');
        expect(animated).not.toContain(h1);
        expect(animated.some((n) => n.closest('[data-testid="peak-line"]') !== null)).toBe(false);
      } finally {
        delete proto.animate;
        vi.unstubAllGlobals();
      }
    });

    // #2925 審核 S2／S8：選中底線——同一週切日點了立刻跟；跨週要等資料（或過 300ms）才跳到新週那天
    it('選中格：同週切日立刻換到點的那天；跨週資料回來前還在舊週那天', async () => {
      await fixture.whenStable();
      fixture.detectChanges();
      const selected = () =>
        el()
          .querySelector('[data-part="dtabs"] button[aria-current="date"] b.max-wide\\:hidden')
          ?.textContent?.trim();
      expect(selected()).toBe('4/15');

      sessionsServiceMock.list.mockReturnValueOnce(new Subject() as never);
      k().setDay(new Date(2026, 3, 17));
      fixture.detectChanges();
      expect(md(k().day())).toBe('4/15'); // 資料還沒回來
      expect(selected()).toBe('4/17');

      sessionsServiceMock.list.mockReturnValueOnce(new Subject() as never);
      k().shiftWeek(1);
      fixture.detectChanges();
      expect(md(k().pendingDay())).toBe('4/20');
      expect(selected()).toBe('4/15');
    });

    it('門檻：換週後 200ms 還在讀，色面不灰、不出骨架、標題照舊；回來一拍換', async () => {
      await fixture.whenStable();
      fixture.detectChanges();
      const before = headline();
      const gate = new Subject<ReturnType<typeof makeListResponse>>();
      sessionsServiceMock.list.mockReturnValueOnce(gate as never);
      k().shiftWeek(1);
      await new Promise((r) => setTimeout(r, 200));
      fixture.detectChanges();
      expect(skeleton()).toBeNull();
      expect(band().classList).not.toContain('grayscale');
      expect(headline()).toBe(before);
      gate.next(makeListResponse());
      fixture.detectChanges();
      expect(headline()).toContain('4/20');
      expect(skeleton()).toBeNull();
    });

    it('換週失敗、新週小字已先到：作廢，之後重查成功也不套那份', async () => {
      await fixture.whenStable();
      k().isWide.set(false);
      const strip = new Subject<ReturnType<typeof makeListResponse>>();
      const gate = new Subject<ReturnType<typeof makeListResponse>>();
      sessionsServiceMock.list
        .mockReturnValueOnce(strip as never)
        .mockReturnValueOnce(gate as never);
      k().shiftWeek(1);
      // 先到的新週小字（日期故意落在舊週，套錯了才看得到）
      strip.next(
        makeListResponse([
          { id: 'stale', sessionDate: '2026-04-15', status: 'scheduled' } as Session,
        ]),
      );
      gate.error(new Error('x'));
      expect(md(k().day())).toBe('4/15');
      sessionsServiceMock.list
        .mockReturnValueOnce(new Subject() as never) // 舊週小字重查，還在路上
        .mockReturnValueOnce(of(makeListResponse()) as never);
      (component as unknown as { loadSessions: () => void }).loadSessions();
      expect(k().stripCaption(new Date(2026, 3, 15))).not.toContain('1 堂');
    });

    it('換週失敗、小字還在路上：日期條不停在讀取中，留舊週的小字', async () => {
      await fixture.whenStable();
      k().isWide.set(false);
      sessionsServiceMock.list
        .mockReturnValueOnce(new Subject() as never)
        .mockReturnValueOnce(throwError(() => new Error('x')) as never);
      k().shiftWeek(1);
      expect(md(k().pendingDay())).toBe('4/15');
      expect(k().stripCaption(new Date(2026, 3, 15))).toEqual(['—']);
    });

    it('換週慢、標題兩行：佔位也是兩行高（色面不縮）', async () => {
      await fixture.whenStable();
      (component as unknown as { sessions: { set: (v: Session[]) => void } }).sessions.set([
        {
          id: 's1',
          classId: 'c1',
          className: '數學A',
          courseId: 'co',
          campusId: 'ca',
          sessionDate: '2026-04-15',
          startTime: '17:00',
          endTime: '18:00',
          teacherId: 't1',
          teacherName: '林',
          status: 'scheduled',
          assignmentStatus: 'assigned',
          hasChanges: false,
        } as Session,
      ]);
      fixture.detectChanges();
      expect(el().querySelector('[data-testid="headline"] br')).not.toBeNull();
      sessionsServiceMock.list.mockReturnValueOnce(new Subject() as never);
      k().shiftWeek(1);
      await pastSlow();
      const ph = el().querySelector('[data-testid="headline-placeholder"]')!;
      expect(ph.querySelectorAll('br')).toHaveLength(1);
    });

    it('換週慢：h1 直接換字，不出現舊句的複本（鬼影）、不播淡入', async () => {
      const calls: HTMLElement[] = [];
      vi.stubGlobal('matchMedia', () => ({ matches: false }));
      const proto = HTMLElement.prototype as unknown as { animate?: unknown };
      proto.animate = function (this: HTMLElement) {
        calls.push(this);
        return { cancel: () => undefined, finished: new Promise(() => undefined) };
      };
      try {
        await fixture.whenStable();
        fixture.detectChanges();
        const h1 = el().querySelector('app-page-open h1') as HTMLElement;
        const old = headline()!;
        const gate = new Subject<ReturnType<typeof makeListResponse>>();
        sessionsServiceMock.list.mockReturnValueOnce(gate as never);
        k().shiftWeek(1);
        await pastSlow();
        await Promise.resolve();
        await Promise.resolve();
        gate.next(makeListResponse());
        fixture.detectChanges();
        await Promise.resolve();
        await Promise.resolve();
        const copies = [...h1.parentElement!.children].filter(
          (n) => n !== h1 && n.textContent!.includes(old.slice(0, 4)),
        );
        expect(copies).toHaveLength(0);
        // #2925：換週是同一頁的導航，標題不走 appTextSwap（連淡入都不播）
        expect(calls).not.toContain(h1);
      } finally {
        delete proto.animate;
        vi.unstubAllGlobals();
      }
    });

    it('週小字查失敗：小字收成「—」，不卡在空白（審核席 N7）', async () => {
      await fixture.whenStable();
      k().isWide.set(false);
      sessionsServiceMock.list
        .mockReturnValueOnce(throwError(() => new Error('strip')) as never)
        .mockReturnValueOnce(of(makeListResponse()) as never);
      k().shiftWeek(1);
      expect(md(k().day())).toBe('4/20');
      expect(k().stripCaption(new Date(2026, 3, 20))).toEqual(['—']);
      // #2925 審核 S9：失敗那週也要記成「小字是這週的」——下一次換週資料回來前，日期條還是這週，
      // 小字照舊是「—」，不能因為以為小字是更早那週的而變成空白
      sessionsServiceMock.list
        .mockReturnValueOnce(new Subject() as never)
        .mockReturnValueOnce(new Subject() as never);
      k().shiftWeek(1);
      expect(k().stripCaption(new Date(2026, 3, 20))).toEqual(['—']);
    });

    it('同一天的篩選重查（非安靜）不出骨架、色面不變灰（審核席 N8）', async () => {
      await fixture.whenStable();
      const gate = new Subject<ReturnType<typeof makeListResponse>>();
      sessionsServiceMock.list.mockReturnValueOnce(gate as never);
      (component as unknown as { loadSessions: () => void }).loadSessions();
      fixture.detectChanges();
      expect((component as unknown as { loading: () => boolean }).loading()).toBe(true);
      expect(skeleton()).toBeNull();
      expect(band().classList).not.toContain('grayscale');
      gate.next(makeListResponse());
    });

    it('換日（同一週點別天）慢的也出骨架', async () => {
      await fixture.whenStable();
      sessionsServiceMock.list.mockReturnValueOnce(new Subject() as never);
      k().setDay(new Date(2026, 3, 16));
      fixture.detectChanges();
      expect(skeleton()).toBeNull();
      await pastSlow();
      expect(skeleton()).not.toBeNull();
      expect(band().classList).toContain('grayscale');
    });

    it('背景自動重讀不出骨架、色面不變灰', async () => {
      await fixture.whenStable();
      sessionsServiceMock.list.mockReturnValueOnce(new Subject() as never);
      autoTick();
      fixture.detectChanges();
      expect(skeleton()).toBeNull();
      expect(band().classList).not.toContain('grayscale');
    });
  });

  /** 週欄跟週列都是七欄（12-05 起週日沒課也畫） */

  /** #1620 使用者裁定 1：週列照 A6 `.dtabs`（12-05 起永遠七格），保留 ‹ › 換週 */
  describe('週列（#1620）', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const tabs = () => Array.from(el().querySelectorAll('[data-part="dtabs"] button'));

    it('永遠七格：週一～週日，週日沒課也在（12-05 擁有者）', async () => {
      await fixture.whenStable();
      fixture.detectChanges();
      expect(tabs().map((t) => t.querySelector('span')?.textContent?.trim())).toEqual([
        '週一',
        '週二',
        '週三',
        '週四',
        '週五',
        '週六',
        '週日',
      ]);
    });

    it('手機日期字：1 號寫月/日，這週沒有 1 號才由第一格寫，其餘寫日（#1441、#2735）', () => {
      const short = () =>
        tabs().map((t) => t.querySelector('b.wide\\:hidden')?.textContent?.trim());
      expect(short()).toEqual(['4/13', '14', '15', '16', '17', '18', '19']);
      const fn = (component as unknown as { stripDateShort: (d: Date, days: Date[]) => string })
        .stripDateShort;
      const week = (y: number, m: number, d: number) =>
        Array.from({ length: 7 }, (_, i) => new Date(y, m, d + i));
      // #2735：跨月那週第一格不再寫「11/30」—— 那兩格相鄰的寬字正是撐破週條的
      const cross = week(2026, 10, 30);
      expect(cross.map((d) => fn(d, cross))).toEqual(['30', '12/1', '2', '3', '4', '5', '6']);
      // 1 號落在週一：只寫一次
      const startsOnFirst = week(2026, 5, 1);
      expect(fn(startsOnFirst[0], startsOnFirst)).toBe('6/1');
      expect(fn(startsOnFirst[1], startsOnFirst)).toBe('2');
      // 桌機每格都是月/日
      expect(tabs()[1].querySelector('b.max-wide\\:hidden')?.textContent?.trim()).toBe('4/14');
    });

    const thisWeekBtn = () =>
      Array.from(el().querySelectorAll('button')).find((b) => b.textContent?.trim() === '本週');

    it('‹ 本週 › 一組分段鈕：本週鈕在兩顆箭頭中間，別週時點了回本週並選今天', () => {
      const group = () => el().querySelector('[aria-label="換週"]')!;
      const labels = () =>
        Array.from(group().querySelectorAll('button')).map(
          (b) => b.getAttribute('aria-label') ?? b.textContent?.trim(),
        );
      expect(labels()).toEqual(['上一週', '本週', '下一週']);
      (component as unknown as { shiftWeek: (n: number) => void }).shiftWeek(-2);
      fixture.detectChanges();
      thisWeekBtn()!.click();
      fixture.detectChanges();
      const day = (component as unknown as { day: () => Date }).day();
      expect(day.getFullYear() * 10000 + (day.getMonth() + 1) * 100 + day.getDate()).toBe(20260415);
    });

    // #1641 項 3 審核席：換週失敗後殘留的方向，不能被下一次非換週的重查拿去用
    it('換週查詢失敗後，非換週的重查成功不給方向', () => {
      const c = component as unknown as {
        shiftWeek: (n: number) => void;
        loadSessions: () => void;
        contentMotion: () => unknown;
      };
      sessionsServiceMock.list.mockReturnValueOnce(throwError(() => new Error('boom')));
      c.shiftWeek(1);
      expect(c.contentMotion()).toBeNull();
      c.loadSessions();
      expect(c.contentMotion()).toBeNull();
    });

    it('沒有「回到今天」、沒有日曆跳日；‹ › 還在（換週）', () => {
      (component as unknown as { shiftWeek: (n: number) => void }).shiftWeek(1);
      fixture.detectChanges();
      expect(el().textContent).not.toContain('回到今天');
      expect(el().querySelector('input[type="date"]')).toBeNull();
      expect(el().querySelector('[title="跳到某天"], [aria-label="跳到某天"]')).toBeNull();
      expect(el().querySelector('button[aria-label="上一週"]')).not.toBeNull();
      expect(el().querySelector('button[aria-label="下一週"]')).not.toBeNull();
    });

    it('點一天：捲到工具列（A6 schedule.js:867）', () => {
      const spy = vi.fn();
      Element.prototype.scrollIntoView = spy;
      (tabs()[0] as HTMLElement).click();
      fixture.detectChanges();
      expect(spy).toHaveBeenCalled();
    });
  });

  /** #1314 conformance E：A6 `.pkl` 每天都印；日名除了「今天」後面有空格；全停課寫「整天停課」 */
  describe('今天最滿一行', () => {
    const line = () =>
      (fixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="peak-line"]',
      ) as HTMLElement | null;
    // 最滿那句（圖例另外一段，見 #2651 那條）
    const flat = () => line()?.querySelector('span')?.textContent?.replace(/\s+/g, ' ').trim();
    const sess = (over: Record<string, unknown>) =>
      ({
        id: 's1',
        sessionDate: '2026-04-15',
        startTime: '17:00:00',
        endTime: '18:00:00',
        status: 'scheduled',
        teacherId: 't1',
        teacherName: '甲',
        className: '國二數學',
        classId: 'c1',
        assignmentStatus: 'assigned',
        ...over,
      }) as never;
    async function show(list: unknown[]) {
      sessionsServiceMock.list.mockReturnValue(of(makeListResponse(list as never)));
      (component as unknown as { loadSessions: () => void }).loadSessions();
      await fixture.whenStable();
      fixture.detectChanges();
    }

    it('一堂：今天（固定時鐘 4/15）→「今天最滿 17:00–18:00 · 同時 1 班」，日名後沒有空格', async () => {
      await show([sess({})]);
      expect(flat()).toBe('今天最滿 17:00–18:00 · 同時 1 班');
    });

    it('兩堂同時：同時 2 班；非今天的日子日名後有一個空格', async () => {
      await show([sess({ id: 'a' }), sess({ id: 'b', teacherId: 't2' })]);
      expect(flat()).toContain('同時 2 班');
      (component as unknown as { day: { set: (d: Date) => void } }).day.set(
        new Date('2026-04-16T00:00:00'),
      );
      fixture.detectChanges();
      expect(flat()).toMatch(/^週四 4\/16 最滿/);
    });

    // conformance F：A6 `.gb__main` padding-right 30、`.gb__name／.gb__meta` 行高 1.3、軸列「老師」標籤內距 8／12
    it('甘特課塊：右內距 30（留給 ⋯）、班名與時間行高 1.3；軸列標籤上下 8、右 12', async () => {
      await show([sess({})]);
      const root = fixture.nativeElement as HTMLElement;
      const block = root.querySelector(
        'app-schedule-gantt button[data-session-menu]',
      ) as HTMLElement;
      expect(block.classList.contains('pr-[30px]')).toBe(true);
      const [name, meta] = Array.from(block.querySelectorAll(':scope > span'));
      expect(name.classList.contains('leading-[1.3]')).toBe(true);
      expect(meta.classList.contains('leading-[1.3]')).toBe(true);
      const axis = Array.from(root.querySelectorAll('app-schedule-gantt div')).find(
        (d) => d.textContent?.trim() === '老師',
      ) as HTMLElement;
      expect(axis.classList.contains('py-2')).toBe(true);
      expect(axis.classList.contains('pr-3')).toBe(true);
    });

    // 12-05 擁有者：點異動只標出那一堂，不開選單（多餘又擾民）
    it('跑馬燈點單堂：標出那一堂 1.6 秒、不點它的 ⋯、捲到中間；時間到標示移除', async () => {
      await show([sess({})]);
      const root = fixture.nativeElement as HTMLElement;
      const block = root.querySelector('app-schedule-gantt button[data-session-menu="s1"]')!;
      const scroll = vi.fn();
      Element.prototype.scrollIntoView = scroll;
      const click = vi.spyOn(HTMLElement.prototype, 'click');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      (component as unknown as { onTickerSession: (p: unknown) => void }).onTickerSession({
        sessionId: 's1',
        date: '2026-04-15',
      });
      await fixture.whenStable();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(scroll).toHaveBeenCalledWith({ block: 'center', inline: 'center' });
      expect(block.classList).toContain('session-flash');
      expect(click).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1599);
      expect(block.classList).toContain('session-flash');
      await vi.advanceTimersByTimeAsync(1);
      expect(block.classList).not.toContain('session-flash');
    });

    // 列表（手機）：標的是整列外框 data-session-card，不是 ⋯ 小鈕
    it('跑馬燈點單堂（列表）：高亮在整列外框上，不是 ⋯ 鈕', async () => {
      await show([sess({})]);
      const root = fixture.nativeElement as HTMLElement;
      root.querySelector('app-schedule-gantt')!.remove(); // 只留列表，⋯ 才會是第一個命中的
      Element.prototype.scrollIntoView = vi.fn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      (component as unknown as { onTickerSession: (p: unknown) => void }).onTickerSession({
        sessionId: 's1',
        date: '2026-04-15',
      });
      await fixture.whenStable();
      fixture.detectChanges();
      await fixture.whenStable();
      const card = root.querySelector('app-schedule-list [data-session-card="s1"]')!;
      const menu = root.querySelector('app-schedule-list button[data-session-menu="s1"]')!;
      expect(card.classList).toContain('session-flash');
      expect(menu.classList).not.toContain('session-flash');
    });

    it('全部停課：不畫這一行（#2651：色面已經講了，不再講第四次）', async () => {
      await show([sess({ status: 'cancelled' })]);
      expect(line()).toBeNull();
    });

    it('H10 一行（#2651）：手機峰值行說長按一堂可以勾選', async () => {
      await show([sess({})]);
      const hint = line()!.querySelector('[data-testid="longpress-hint"]')!;
      expect(hint.textContent!.trim()).toBe('· 長按一堂可以勾選');
      expect(hint.classList).toContain('wide:hidden');
    });

    it('H10 一行圖例（#2651）：桌機寫灰底＝最滿、虛線框＝停課', async () => {
      await show([sess({})]);
      const legend = line()!.querySelector('[data-testid="gantt-legend"]')!;
      expect(legend.textContent!.trim()).toBe('· 灰底是最滿的時段，虛線框是停課');
      expect(legend.classList).toContain('wide:inline');
    });

    it('甘特課塊露出動作（#2621 C-26）：停課→加開補課、沒老師→指派，點了走跟 ⋯ 同一支；勾選框平常淡', async () => {
      await show([
        sess({ id: 'c', status: 'cancelled' }),
        sess({ id: 'u', teacherId: null, assignmentStatus: 'unassigned', startTime: '23:00' }),
      ]);
      const c = component as unknown as Record<string, (s: Session) => void>;
      const makeup = vi.spyOn(c, 'openAddMakeup').mockImplementation(() => undefined);
      const assign = vi.spyOn(c, 'openAssignSingle').mockImplementation(() => undefined);
      const root = fixture.nativeElement as HTMLElement;
      const acts = [
        ...root.querySelectorAll<HTMLButtonElement>(
          'app-schedule-gantt [data-testid="block-action"]',
        ),
      ];
      const by = (label: string) => acts.find((b) => b.textContent?.trim() === label)!;
      by('加開補課').click();
      expect(makeup).toHaveBeenCalledWith(expect.objectContaining({ id: 'c' }));
      by('指派').click();
      expect(assign).toHaveBeenCalledWith(expect.objectContaining({ id: 'u' }));
      const pick = root
        .querySelector('app-schedule-gantt input[type="checkbox"]')!
        .closest('label')!;
      expect(pick.classList).toContain('opacity-40');
      expect(pick.classList).not.toContain('opacity-0');
    });
  });

  /** conformance：色面標題兩行（A6「…堂課，<br>…堂有異動。」）；篩選結果那句不拆 */
  describe('色面標題兩行', () => {
    // 課表頁有沒有傳 compact 沒有別的東西在守（page-open 元件本身的 spec 只守「有傳會怎樣」）
    it('課表的色面開了 compact：標題 40／26、內距上 32／下 24（A6 schedule.css:10-11,277）', () => {
      const el = fixture.nativeElement as HTMLElement;
      const h1 = el.querySelector('app-page-open h1') as HTMLElement;
      expect(h1.classList.contains('wide:text-[40px]')).toBe(true);
      expect(h1.classList.contains('text-[26px]')).toBe(true);
      expect(h1.classList.contains('wide:text-[48px]')).toBe(false);
      const wrap = el.querySelector('app-page-open section > div.page-wrap') as HTMLElement;
      expect(wrap.classList.contains('pt-8')).toBe(true);
      expect(wrap.classList.contains('pb-6')).toBe(true);
    });

    const h1 = () => (fixture.nativeElement as HTMLElement).querySelector('h1') as HTMLElement;
    it('單日：逗號後換行（一個 <br>）；文字內容連起來仍是原句', async () => {
      sessionsServiceMock.list.mockReturnValue(
        of(
          makeListResponse([
            {
              id: 's1',
              sessionDate: '2026-04-15',
              startTime: '17:00:00',
              endTime: '18:00:00',
              status: 'scheduled',
              teacherId: 't1',
              teacherName: '甲',
              className: '國二數學',
              classId: 'c1',
              assignmentStatus: 'assigned',
            } as never,
          ]),
        ),
      );
      (component as unknown as { loadSessions: () => void }).loadSessions();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(h1().querySelectorAll('br').length).toBe(1);
      expect(h1().textContent?.replace(/\s+/g, '')).toBe('今天1堂課，沒有異動。');
    });
    it('篩選結果：只有日期條件時日期、堂數各一行；有別的條件不拆行（#3598）', async () => {
      const c = component as unknown as {
        mode: { set: (v: string) => void };
        selectedTeacherIds: { set: (v: string[]) => void };
      };
      c.mode.set('results');
      fixture.detectChanges();
      expect(h1().querySelectorAll('br').length).toBe(1);
      c.selectedTeacherIds.set(['t1']);
      fixture.detectChanges();
      expect(h1().querySelectorAll('br').length).toBe(0);
    });
  });

  it('沒有權限看操作紀錄：工具列沒有那顆鈕，⋯ 裡也沒有（#3394）', () => {
    TestBed.inject(AuthService)['_permissions'].set([]);
    const f = TestBed.createComponent(SessionsPage);
    f.componentRef.setInput('page', { label: 'Test', relativePath: '', absolutePath: '' });
    f.detectChanges();
    expect((f.nativeElement as HTMLElement).querySelector('[data-testid="audit-log-button"]')).toBe(
      null,
    );
    const items = (f.componentInstance as any).moreMenuItems() as { label?: string }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.map((i) => i.label)).not.toContain('操作紀錄');
    f.destroy();
  });
});
