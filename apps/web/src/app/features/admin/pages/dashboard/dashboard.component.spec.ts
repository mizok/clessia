import { MessageService } from 'primeng/api';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { NEVER, Subject, of, throwError, type Observable } from 'rxjs';
import { vi } from 'vitest';

import { AttendanceService, type EventSessionSummary } from '@core/attendance.service';
import { AuthService } from '@core/auth.service';
import { CampusContextService } from '@core/campus-context.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { BillingPeriodsService, type UpcomingUnbilledPeriod } from '@core/billing-periods.service';
import { ContactLogsService } from '@core/contact-logs.service';
import { InvoicesService } from '@core/invoices.service';
import { LeaveService, type LeaveRequest } from '@core/leave.service';
import { OrgSettingsService, type AttendanceMode } from '@core/org-settings.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';

import { WorkbenchService, type WorkbenchExpectedStudent } from '@core/workbench.service';
import { DailyCheckinsService } from '@core/daily-checkins.service';
import { StudentsService } from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';
import { signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { DashboardComponent } from './dashboard.component';
import { format } from 'date-fns';

// 用本地時區算「今天」，跟元件的 date-fns format 一致 ——
// toISOString() 是 UTC，在 UTC+8 的凌晨那幾小時會跟元件差一天，測試就假紅。
const TODAY = format(new Date(), 'yyyy-MM-dd');
/** 回溯窗裡「已經結束」的那一天 —— 今天的課還沒上完，不算漏點名 */
const YESTERDAY = format(new Date(Date.now() - 86_400_000), 'yyyy-MM-dd');

function session(overrides: Partial<EventSessionSummary> = {}): EventSessionSummary {
  return {
    eventId: 'e1',
    sessionId: 's1',
    status: 'scheduled',
    isSubstitute: false,
    examCount: 0,
    classId: 'c1',
    className: '數學班 A',
    usesContactBook: false,
    courseName: '數學',
    teacherName: '王老師',
    campusId: null,
    campusName: null,
    eventDate: TODAY,
    startTime: '00:01',
    endTime: '23:59',
    enrolledCount: 8,
    presentCount: 0,
    onLeaveCount: 0,
    absentCount: 0,
    takenAt: null,
    attendanceMode: 'per_session',
    checkedInCount: null,
    ...overrides,
  };
}

function leave(overrides: Partial<LeaveRequest> = {}): LeaveRequest {
  return {
    id: 'l1',
    orgId: 'o1',
    studentId: 's1',
    studentName: '陳小明',
    startDate: TODAY,
    endDate: TODAY,
    startTime: null,
    endTime: null,
    reason: null,
    submittedBy: 'u1',
    submittedByRole: 'parent',
    submittedByName: null,
    createdAt: `${TODAY}T00:00:00Z`,
    ...overrides,
  };
}

function expectedStudent(over: Partial<WorkbenchExpectedStudent> = {}): WorkbenchExpectedStudent {
  return {
    studentId: 'stu-1',
    studentName: '林小明',
    grade: '七年級',
    campusId: 'campus-a',
    campusName: '本館',
    firstSession: { startTime: '09:00', className: '數學班 A' },
    primaryParent: { name: '林媽媽', relation: '母親', phone: '0912345678' },
    lastContact: null,
    ...over,
  };
}

interface SetupOptions {
  /** #1293 待開單：`fail` = 端點失敗 */
  unbilled?: UpcomingUnbilledPeriod[] | 'fail';
  /** 日到班看板的三段。逐堂模式的測試不必給。 */
  workbenchExpected?: WorkbenchExpectedStudent[];
  workbenchArrived?: { studentId: string; checkedInAt: string; checkinId: string }[];
  workbenchOnLeave?: {
    studentId: string;
    studentName: string;
    startDate: string;
    endDate: string;
    submittedByRole: string;
    reason?: string | null;
  }[];
  todaySessions?: EventSessionSummary[];
  recentSessions?: EventSessionSummary[];
  leaves?: LeaveRequest[];
  mode?: AttendanceMode;
  permissions?: string[];
  overdue?: { count: number; amount: number };
  fail?: 'sessions' | 'leaves' | 'org';
  /** 讓查詢永遠不回覆，用來驗「載入中」而不是「空」 */
  pending?: boolean;
  /** 只讓「今日課表」回覆，其餘永遠不回 —— 用來驗漸進渲染 */
  onlySessions?: boolean;
  orgName?: string | null;
}

describe('DashboardComponent（管理端）', () => {
  let fixture: ComponentFixture<DashboardComponent>;
  let component: DashboardComponent;

  const sessionsMock = vi.fn();
  const leavesMock = vi.fn();
  const workbenchMock = vi.fn();
  const checkInMock = vi.fn();
  const cancelMock = vi.fn();
  const unbilledMock = vi.fn();
  const contactMock = vi.fn();
  const summaryMock = vi.fn();
  const invoiceListMock = vi.fn();
  const studentGetMock = vi.fn();
  const orgLoadMock = vi.fn();

  function sessionList(data: EventSessionSummary[]) {
    return of({
      data,
      meta: { total: data.length, page: 1, pageSize: 100, totalPages: 1 },
    });
  }

  async function setup(options: SetupOptions = {}) {
    const {
      todaySessions = [session()],
      recentSessions = [session()],
      leaves = [leave()],
      mode = 'per_session',
      permissions = ['view_reports'],
      fail,
      pending,
      onlySessions,
      workbenchExpected = [],
      workbenchArrived = [],
      workbenchOnLeave = [],
      unbilled = [],
      overdue = { count: 0, amount: 0 },
      orgName = '示範補習班',
    } = options;
    unbilledMock.mockReset();
    unbilledMock.mockReturnValue(
      unbilled === 'fail' ? throwError(() => new Error('boom')) : of({ data: unbilled }),
    );

    /**
     * 漸進渲染測試用：只讓「今日課表」那一支回覆，其餘永遠不回。
     * 用單一 forkJoin 的話畫面會完全空白 —— 那正是這一刀要修掉的。
     */
    const stalled = onlySessions === true;

    const boom = throwError(() => new Error('boom'));

    for (const mock of [
      sessionsMock,
      leavesMock,
      workbenchMock,
      checkInMock,
      cancelMock,
      contactMock,
      summaryMock,
      invoiceListMock,
      studentGetMock,
      orgLoadMock,
    ]) {
      mock.mockReset();
    }

    // 未點名課堂**只有一支請求**（`endedOnly`）——「已經上完」的判斷是伺服器做的（#368），
    // mock 不重算一次，直接信 `recentSessions` 已經是「篩過的候選集合」。
    sessionsMock.mockImplementation((params: { attendanceTaken?: boolean; endedOnly?: boolean }) =>
      pending || stalled
        ? NEVER
        : fail === 'sessions'
          ? boom
          : sessionList(
              params.attendanceTaken === false
                ? recentSessions.filter((session) => !session.takenAt)
                : recentSessions,
            ),
    );
    leavesMock.mockReturnValue(
      pending || stalled
        ? NEVER
        : fail === 'leaves'
          ? boom
          : of({
              data: leaves,
              meta: { total: leaves.length, page: 1, pageSize: 100, totalPages: 1 },
            }),
    );
    summaryMock.mockReturnValue(
      stalled ? NEVER : of({ overdue: { count: overdue.count, outstanding: overdue.amount } }),
    );
    invoiceListMock.mockReturnValue(
      stalled
        ? NEVER
        : of({
            data:
              overdue.count > 0
                ? [
                    {
                      id: 'inv-1',
                      studentId: 'stu-9',
                      studentName: '黃小華',
                      dueDate: '2026-09-20',
                      total: 5000,
                      netPaid: 1000,
                    },
                  ]
                : [],
          }),
    );
    // 作業台的聚合端點：**一支帶回今日課表 + 點名模式 + 日到班的三段**。
    workbenchMock.mockReturnValue(
      pending
        ? NEVER
        : fail === 'sessions' || fail === 'org'
          ? boom
          : of({
              date: '2026-08-30',
              mode,
              sessions: todaySessions,
              rosters: [],
              expected: workbenchExpected,
              arrived: workbenchArrived,
              onLeave: workbenchOnLeave,
            }),
    );

    await TestBed.configureTestingModule({
      imports: [DashboardComponent],
      providers: [
        MessageService,
        provideRouter([]),
        { provide: AttendanceService, useValue: { sessions: sessionsMock } },
        { provide: WorkbenchService, useValue: { today: workbenchMock } },
        {
          provide: DailyCheckinsService,
          useValue: { checkIn: checkInMock, cancel: cancelMock },
        },
        { provide: ContactLogsService, useValue: { create: contactMock } },
        { provide: InvoicesService, useValue: { summary: summaryMock, list: invoiceListMock } },
        { provide: LeaveService, useValue: { list: leavesMock } },
        { provide: StudentsService, useValue: { get: studentGetMock, list: vi.fn() } },
        { provide: BillingPeriodsService, useValue: { upcomingUnbilled: unbilledMock } },
        {
          provide: OrgSettingsService,
          useValue: {
            status: signal(fail === 'org' ? 'failed' : orgName === null ? 'unloaded' : 'ready'),
            settings: signal(orgName === null ? null : { id: 'o1', name: orgName }),
            load: orgLoadMock,
          },
        },
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => permissions.includes(p) },
        },
        // 請假區（#964）的子元件用台北的今天；儀表板本身不用它
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-10-01') } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(DashboardComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('page', RoutesCatalog.ADMIN_DASHBOARD);
    fixture.detectChanges();
  }

  const el = () => fixture.nativeElement as HTMLElement;
  const q = (testId: string) =>
    el().querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
  const qa = (testId: string) => [
    ...el().querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
  ];

  function cardLabels(): string[] {
    return component['todoCards']().map((c) => c.label);
  }

  function card(label: string) {
    return component['todoCards']().find((c) => c.label === label);
  }

  // 「已經上完」整個是伺服器算的（`endedOnly`）——前端只讀 meta.total，不再自己合併
  // 使用者 11-04（#2259）：儀表板是「今天在這間校區要做的事」，選全部會把三校名單混在一起、
  // 櫃台代刷不知道幫哪間刷 —— 改成日常頁，跨校彙總留給營收報表
  it('日常頁：頂欄沒有「全部分校」（#2259）', async () => {
    await setup();
    const ctx = TestBed.inject(CampusContextService);
    expect(ctx.inUse()).toBe(true);
    expect(ctx.allowAll()).toBe(false);
  });

  it('報表選了「全部」再進儀表板：看上次那一間、整頁帶它查；「全部」不被改掉（#2259）', async () => {
    // 營收報表上選了全部分校（STORAGE_KEY 拿掉）；上次選過的單一分校是 campus-2
    localStorage.removeItem('clessia.campusContext');
    localStorage.setItem('clessia.campusContext.single', 'campus-2');
    try {
      await setup();
      expect(TestBed.inject(CampusContextService).id()).toBe('campus-2');
      expect(workbenchMock.mock.calls.at(-1)?.[0]).toEqual({ campusId: 'campus-2' });
      expect(localStorage.getItem('clessia.campusContext')).toBeNull();
    } finally {
      localStorage.removeItem('clessia.campusContext.single');
    }
  });

  it('未點名數整個來自伺服器的 meta.total，前端不重算', async () => {
    await setup({
      recentSessions: [
        session({ eventId: 'r1', eventDate: YESTERDAY, takenAt: null }),
        session({ eventId: 'r2', eventDate: YESTERDAY, takenAt: null }),
        session({ eventId: 'r3', eventDate: YESTERDAY, takenAt: '2026-08-29T10:00:00Z' }),
      ],
    });

    expect(card('未點名課堂')?.value).toBe(2);
  });

  it('待處理只剩真的要動作的；成績待登錄與「現況」數字卡不再出現（A6 沒畫）', async () => {
    await setup({ permissions: ['view_reports'] });

    expect(cardLabels()).toEqual(['未點名課堂']);
    const text = el().textContent as string;
    expect(text).not.toContain('成績待登錄');
    expect(text).not.toContain('在籍學生');
    expect(text).not.toContain('本月報名異動');
    expect(el().querySelector('app-day-timeline')).toBeNull();
    expect(text).not.toContain('收合時間軸');
  });

  it('未點名課堂卡帶的 queryParams 跟它自己查詢用的參數一致', async () => {
    await setup();

    const query = sessionsMock.mock.calls[0][0];
    expect(card('未點名課堂')?.routerLink).toBe(RoutesCatalog.ADMIN_ATTENDANCE.absolutePath);
    expect(card('未點名課堂')?.queryParams).toEqual({
      dateFrom: query.dateFrom,
      dateTo: query.dateTo,
      attendanceTaken: String(query.attendanceTaken),
      endedOnly: String(query.endedOnly),
      statuses: query.statuses.join(','),
    });
  });

  it('今日課表走聚合端點，未點名那支帶 endedOnly 一次查完（含今天）', async () => {
    await setup();

    expect(workbenchMock).toHaveBeenCalledTimes(1);
    expect(sessionsMock).toHaveBeenCalledTimes(1);
    const query = sessionsMock.mock.calls[0][0];
    expect(query.endedOnly).toBe(true);
    expect(query.pageSize).toBe(1);
    expect(query.dateTo).toBe(TODAY);
  });

  it('日到班模式不渲染未點名卡', async () => {
    await setup({ mode: 'daily_checkin' });
    expect(cardLabels()).not.toContain('未點名課堂');
  });

  it('讀不到機構設定時不渲染未點名卡', async () => {
    await setup({ fail: 'org' });
    expect(cardLabels()).not.toContain('未點名課堂');
  });

  describe('待開單卡（#1293）', () => {
    const upcoming: UpcomingUnbilledPeriod = {
      periodId: 'p-1',
      name: '2027 上學期',
      startDate: '2026-10-15',
      daysUntil: 11,
      pendingEnrollmentCount: 8,
    };

    it('有 manage_finance 且有待開的期 → 待處理區出現，帶去開單 dialog 並選好那一期', async () => {
      await setup({ permissions: ['manage_finance'], unbilled: [upcoming] });
      expect(unbilledMock).toHaveBeenCalledTimes(1);
      expect(card('待開單')).toMatchObject({
        value: 1,
        sub: '2027 上學期 10 月 15 日 開始',
        routerLink: RoutesCatalog.ADMIN_MEALS.absolutePath,
        queryParams: { billingRun: 'period', periodId: 'p-1' },
      });
    });

    it('沒有待開的期 → 不出現（不是顯示 0）', async () => {
      await setup({ permissions: ['manage_finance'], unbilled: [] });
      expect(cardLabels()).not.toContain('待開單');
    });

    it('沒有 manage_finance → 不打端點、不出現', async () => {
      await setup({ permissions: ['view_reports'], unbilled: [upcoming] });
      expect(unbilledMock).not.toHaveBeenCalled();
      expect(cardLabels()).not.toContain('待開單');
    });

    it('端點失敗 → 卡片顯示失敗態，其他卡照常', async () => {
      await setup({ permissions: ['manage_finance'], unbilled: 'fail' });
      expect(card('待開單')?.value).toBe('error');
      expect(cardLabels()).toContain('未點名課堂');
    });
  });

  it('失敗態（#2621 C-29）：那一格換成一行「沒有讀到「待開單」的數字」＋重試，按了重打', async () => {
    await setup({ permissions: ['manage_finance'], unbilled: 'fail' });

    const failed = q('todo-failed');
    expect(failed!.textContent).toContain('沒有讀到「待開單」的數字，可能是連線問題');
    unbilledMock.mockReturnValue(of({ data: [] }));
    const calls = unbilledMock.mock.calls.length;
    [...failed!.querySelectorAll('button')].find((b) => b.textContent?.includes('重試'))!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(unbilledMock.mock.calls.length).toBe(calls + 1);
    expect(q('todo-failed')).toBeNull();
  });

  it('未點名卡還在載入時顯示骨架條，不是站在數字位置上的純文字', async () => {
    await setup({ pending: true });
    // pending 讓 workbench 也不回 → mode 未知 → 卡片本身隱藏；骨架出現在 Hero
    expect(q('band-skeleton') ?? el().querySelector('.skeleton-list .skeleton')).not.toBeNull();
  });

  it('今日課表列出今天的課，依開始時間排序', async () => {
    await setup({
      todaySessions: [
        session({ eventId: 'late', startTime: '19:00' }),
        session({ eventId: 'early', startTime: '09:00' }),
      ],
    });

    expect(component['todaySessionList']()?.map((s) => s.eventId)).toEqual(['early', 'late']);
  });

  describe('色面（Hero）', () => {
    it('主標是機構名；分校只有一個時寫在小字', async () => {
      await setup({
        mode: 'daily_checkin',
        workbenchExpected: [expectedStudent({ campusName: '文山旗艦校' })],
        todaySessions: [session({ campusName: '文山旗艦校' })],
      });

      const band = el().querySelector('app-page-open') as HTMLElement;
      expect(band.textContent).toContain('示範補習班');
      expect(band.textContent).toContain('文山旗艦校');
      // 有分校小字：副行放大（A6 a6.css:633）
      expect(band.querySelector('p')!.classList.contains('wide:text-2xl')).toBe(true);
      // 使用者 10-23：標題（補習班名稱）不要文字替換動畫，副行照舊
      const open = fixture.debugElement.query(By.css('app-page-open')).componentInstance as {
        titleSwap: () => boolean;
      };
      expect(open.titleSwap()).toBe(false);
    });

    it('跨分校時不挑一個分校寫，照實寫「全部分校」（A6 標題旁一定有分校小字）', async () => {
      await setup({
        mode: 'daily_checkin',
        workbenchExpected: [
          expectedStudent({ studentId: 'a', campusName: '甲校' }),
          expectedStudent({ studentId: 'b', campusName: '乙校' }),
        ],
      });

      const band = el().querySelector('app-page-open') as HTMLElement;
      expect(band.textContent).not.toContain('甲校');
      expect(band.textContent).not.toContain('乙校');
      expect(band.textContent).toContain('全部分校');
      // 有分校小字：副行照 A6 放大
      expect(band.querySelector('p')!.classList.contains('wide:text-2xl')).toBe(true);
    });

    it('機構名還沒載到 → 骨架，不是空白也不是假名字', async () => {
      await setup({ orgName: null });
      expect(q('band-skeleton')).not.toBeNull();
      expect(orgLoadMock).toHaveBeenCalled();
    });

    it('日到班：副行講人（今天 N 人要來，已經到了 M 位）', async () => {
      await setup({
        mode: 'daily_checkin',
        workbenchExpected: [
          expectedStudent({ studentId: 'a' }),
          expectedStudent({ studentId: 'b' }),
          expectedStudent({ studentId: 'c' }),
        ],
        workbenchArrived: [{ studentId: 'a', checkedInAt: `${TODAY}T01:00:00Z`, checkinId: 'k1' }],
      });

      expect((el().querySelector('app-page-open') as HTMLElement).textContent).toContain(
        '今天 3 人要來，已經到了 1 位。',
      );
    });

    it('頁首與名冊摘要同一個口徑：請假的不算要來、不在應到名單的到班不算已到（#2707）', async () => {
      await setup({
        mode: 'daily_checkin',
        workbenchExpected: [
          expectedStudent({ studentId: 'a' }),
          expectedStudent({ studentId: 'b' }),
          expectedStudent({ studentId: 'c' }),
        ],
        workbenchArrived: [
          { studentId: 'a', checkedInAt: `${TODAY}T01:00:00Z`, checkinId: 'k1' },
          // 沒課的人到班：不在應到名單
          { studentId: 'outsider', checkedInAt: `${TODAY}T01:05:00Z`, checkinId: 'k2' },
        ],
        workbenchOnLeave: [
          {
            studentId: 'c',
            studentName: '丙',
            startDate: TODAY,
            endDate: TODAY,
            submittedByRole: 'parent',
          },
        ],
      });

      const text = el().textContent ?? '';
      expect(text).toContain('今天 2 人要來，已經到了 1 位。');
      expect(text).toContain('應到 2 位，已到 1 位');
    });

    it('要來的人全部請假 → 頁首走「今天沒有要來的學生。」，不寫「0 人要來」（#2707）', async () => {
      await setup({
        mode: 'daily_checkin',
        todaySessions: [session()] as never,
        workbenchExpected: [expectedStudent({ studentId: 'c' })],
        workbenchOnLeave: [
          {
            studentId: 'c',
            studentName: '丙',
            startDate: TODAY,
            endDate: TODAY,
            submittedByRole: 'parent',
          },
        ],
      });

      const band = (el().querySelector('app-page-open') as HTMLElement).textContent!;
      expect(band).toContain('今天沒有要來的學生。');
      expect(band).not.toContain('人要來');
      expect(band).not.toContain('已經到了');
    });

    it('橘帶不等其他請求 —— 聚合端點一到就先渲染', async () => {
      await setup({ onlySessions: true, todaySessions: [session(), session({ eventId: 'e2' })] });

      expect((el().querySelector('app-page-open') as HTMLElement).textContent).toContain(
        '今天 2 堂課',
      );
      expect(q('band-skeleton')).toBeNull();
    });

    it('載入中不得宣稱今天沒有排課', async () => {
      await setup({ pending: true });
      expect(el().textContent).not.toContain('今天沒有排課');
    });
  });

  describe('就地點名', () => {
    function rows(): HTMLElement[] {
      return [...fixture.nativeElement.querySelectorAll('[data-testid="spine-row"]')];
    }

    it('逐堂點名模式下，有 eventId 的課堂整列是按鈕', async () => {
      await setup({ mode: 'per_session' });

      const actionable = rows().filter((r) => r.tagName === 'BUTTON');
      expect(actionable.length).toBeGreaterThan(0);
    });

    // 日到班模式沒有逐堂出勤這回事，做成可按會是個假 affordance
    it('日到班模式下沒有任何一列可按', async () => {
      await setup({ mode: 'daily_checkin' });

      expect(rows().every((r) => r.tagName !== 'BUTTON')).toBe(true);
    });

    /**
     * `DialogService` 與面板都是 `await import(...)`（不讓整棵 dialog 依賴樹進儀表板
     * 的 chunk），而 import 是非同步的 —— 使用者可能在那中間就離開了。
     *
     * 沒有守衛的話會在已銷毀的 injector 上開窗，留下一個沒有主人的彈窗（NG0911）。
     * **突變測試抓到過**：拿掉 `if (this.destroyed) return` 時，原本整組測試仍然全綠。
     */
    it('import 完成前元件就被銷毀時，安靜地不開窗', async () => {
      await setup({ mode: 'per_session' });

      const opening = component['openAttendance'](session());
      fixture.destroy();

      await expect(opening).resolves.toBeUndefined();
    });

    it('停課（沒有 eventId）的課堂不可按', async () => {
      await setup({
        mode: 'per_session',
        todaySessions: [{ ...session(), sessionId: 'no-event', eventId: null }],
      });

      expect(rows().every((r) => r.tagName !== 'BUTTON')).toBe(true);
    });
  });

  /**
   * #686：停課的課堂被顯示成「未點名」，而且算進「今天 N 堂還沒點名」。
   *
   * **同一列的可按性判斷有正確排除它**（`canTakeAttendance`），所以那一列刻意
   * 被渲染成不可按的靜態文字 —— 於是這一頁說有 2 件事要做，**其中一件永遠做不完**，
   * 而且沒有任何地方告訴使用者那是因為停課。
   *
   * 成因是**同一份判斷散在三處而只有一處記得停課**：狀態點的字（模板裡兩份三元）、
   * `--todo` 的高亮、以及 `attendanceTone` 那裡寫死的 `cancelled: false`。
   */
  describe('停課的課堂（#686）', () => {
    const cancelled = () =>
      session({ sessionId: 's-cancelled', eventId: null, status: 'cancelled' });

    /**
     * **取那一列，不是整頁的 textContent** —— 右欄有一張「未點名課堂」的卡，
     * 拿整頁去比對的話 `not.toContain('未點名')` 會撞到它，
     * 而那個失敗跟這條要驗的事情無關。
     */
    function rowText(): string {
      const row = fixture.nativeElement.querySelector('[data-testid="spine-row"]') as HTMLElement;
      return row?.textContent ?? '';
    }

    function bandText(): string {
      const band = fixture.nativeElement.querySelector('app-page-open') as HTMLElement;
      return band?.textContent ?? '';
    }

    it('狀態點說「已停課」，不是「未點名」', async () => {
      await setup({ mode: 'per_session', todaySessions: [cancelled()] });

      expect(rowText()).toContain('已停課');
      expect(rowText()).not.toContain('未點名');
    });

    /**
     * **為什麼是「已停課」而不是課堂管理的「不適用」**：那一頁同一列另有一欄
     * 寫著「已停課」撐著，儀表板一列只有一個狀態位。
     */
    it('不用「不適用」—— 這一列沒有第二欄可以解釋原因', async () => {
      await setup({ mode: 'per_session', todaySessions: [cancelled()] });

      expect(rowText()).not.toContain('不適用');
    });

    it('tone 是 inactive（不在等了，不該催），不是 overdue', async () => {
      await setup({ mode: 'per_session', todaySessions: [cancelled()] });

      const tone = (
        component as unknown as { attendanceTone: (s: EventSessionSummary) => string }
      ).attendanceTone(cancelled());
      expect(tone).toBe('inactive');
    });

    it('不帶 --todo 高亮 —— 它不是今天要處理的事', async () => {
      await setup({ mode: 'per_session', todaySessions: [cancelled()] });

      const row = fixture.nativeElement.querySelector('[data-testid="spine-row"]') as HTMLElement;
      expect(row.hasAttribute('data-todo')).toBe(false);
    });

    /**
     * 橘帶：**`untaken` 要排除停課，`total` 刻意不排除。**
     *
     * 時間軸照樣畫得出那一列（標成「已停課」），總數少一堂的話這句話會跟
     * 下面的清單對不上 —— 那是把一個看得見的矛盾換成另一個。
     */
    it('橘帶的「還沒點名」不含停課，而「幾堂課」照算', async () => {
      await setup({
        mode: 'per_session',
        todaySessions: [session({ startTime: '00:00', endTime: '00:01' }), cancelled()],
      });

      expect(bandText()).toContain('今天 2 堂課（1 堂停課），其中 1 堂上完了還沒點名');
    });
  });

  /**
   * #2735 A：色面說「1 堂還沒點名」、待處理說「0 未點名課堂」——色面把 13:00 還沒上的課
   * 算成欠帳。色面、列狀態字、橘點與待處理列（`endedOnly`）現在是同一個判準：上完了沒點。
   */
  describe('「還沒點名」只算上完了沒點的（#2735 A）', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${TODAY}T10:10:00`));
    });
    afterEach(() => vi.useRealTimers());

    const band = () => el().querySelector('app-page-open')!.textContent!.replace(/\s+/g, ' ');
    const rows = () => qa('spine-row');
    const afternoon = () =>
      session({ startTime: '13:00', endTime: '14:30', className: '國三自然 B 班' });
    const morningTaken = () =>
      session({
        sessionId: 's0',
        eventId: 'e0',
        startTime: '08:00',
        endTime: '09:30',
        takenAt: `${TODAY}T01:30:00Z`,
      });

    it('10:10 看 13:00 還沒點的課：色面不說「還沒點名」，講下一堂；列寫「還沒上」、不帶橘點', async () => {
      await setup({ mode: 'per_session', todaySessions: [morningTaken(), afternoon()] });

      expect(band()).toContain('今天 2 堂課，上完的都點了；下一堂 13:00 國三自然 B 班。');
      expect(band()).not.toContain('還沒點名');
      const row = rows().find((r) => r.textContent!.includes('國三自然 B 班'))!;
      expect(row.textContent).toContain('還沒上');
      expect(row.textContent).not.toContain('未點名');
      expect(row.hasAttribute('data-todo')).toBe(false);
    });

    it('正在上的課講「正在上」', async () => {
      vi.setSystemTime(new Date(`${TODAY}T13:20:00`));
      await setup({ mode: 'per_session', todaySessions: [morningTaken(), afternoon()] });

      expect(band()).toContain('上完的都點了；13:00 國三自然 B 班正在上。');
    });

    it('同一堂上完了還沒點：色面「上完了還沒點名」、列寫「未點名」、帶橘點', async () => {
      vi.setSystemTime(new Date(`${TODAY}T15:00:00`));
      await setup({ mode: 'per_session', todaySessions: [morningTaken(), afternoon()] });

      expect(band()).toContain('今天 2 堂課，其中 1 堂上完了還沒點名。');
      const row = rows().find((r) => r.textContent!.includes('國三自然 B 班'))!;
      expect(row.textContent).toContain('未點名');
      expect(row.hasAttribute('data-todo')).toBe(true);
    });

    it('色面的堂數＝課表列上寫「未點名」的列數（同一個判準）', async () => {
      vi.setSystemTime(new Date(`${TODAY}T15:00:00`));
      await setup({
        mode: 'per_session',
        todaySessions: [
          morningTaken(),
          afternoon(),
          session({ sessionId: 's2', eventId: 'e2', startTime: '11:00', endTime: '12:00' }),
          session({ sessionId: 's3', eventId: 'e3', startTime: '16:00', endTime: '17:00' }),
        ],
      });

      const marked = rows().filter((r) => r.textContent!.includes('未點名')).length;
      expect(marked).toBe(2);
      expect(band()).toContain(`其中 ${marked} 堂上完了還沒點名`);
    });

    it('全部點完：「全部點完了。」', async () => {
      await setup({ mode: 'per_session', todaySessions: [morningTaken()] });

      expect(band()).toContain('今天 1 堂課，全部點完了。');
    });
  });

  /**
   * #2735 R4-2：逐堂點名的今日課表沒有「現在」標記（日到班名冊有）。兩處同一支 `nowLineIndex`、
   * 同一份樣子；10:10 看 08:00／13:00／17:00 三堂，線在 08:00 與 13:00 之間。
   */
  describe('逐堂今日課表的「現在」線（#2735 R4-2）', () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ['Date', 'setInterval'] }));
    afterEach(() => vi.useRealTimers());

    const three = () => [
      session({ sessionId: 'a', eventId: 'ea', startTime: '08:00', endTime: '09:30' }),
      session({ sessionId: 'b', eventId: 'eb', startTime: '13:00', endTime: '14:30' }),
      session({
        sessionId: 'c',
        eventId: 'ec',
        startTime: '17:00',
        endTime: '18:00',
        status: 'cancelled',
      }),
    ];
    const before = (a: Element, b: Element) =>
      !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

    it('10:10：線在 08:00 與 13:00 之間，寫「現在 10:10 以下的課還沒開始」', async () => {
      vi.setSystemTime(new Date(`${TODAY}T10:10:00`));
      await setup({ mode: 'per_session', todaySessions: three() });

      const line = q('now-line')!;
      const rows = qa('spine-row');
      expect(line.textContent!.replace(/\s+/g, ' ')).toContain('現在 10:10 以下的課還沒開始');
      expect(line.getAttribute('role')).toBe('separator');
      expect(before(rows[0], line)).toBe(true);
      expect(before(line, rows[1])).toBe(true);
    });

    it('停課的課照時間參與：15:00 線在 17:00（停課）前面', async () => {
      vi.setSystemTime(new Date(`${TODAY}T15:00:00`));
      await setup({ mode: 'per_session', todaySessions: three() });

      const rows = qa('spine-row');
      expect(before(rows[1], q('now-line')!)).toBe(true);
      expect(before(q('now-line')!, rows[2])).toBe(true);
    });

    it('全部還沒開始＝畫在第一列上面；全部開始了＝不畫', async () => {
      vi.setSystemTime(new Date(`${TODAY}T07:00:00`));
      await setup({ mode: 'per_session', todaySessions: three() });
      expect(before(q('now-line')!, qa('spine-row')[0])).toBe(true);

      vi.setSystemTime(new Date(`${TODAY}T18:00:00`));
      vi.advanceTimersByTime(30_000);
      fixture.detectChanges();
      expect(q('now-line')).toBeNull();
    });

    it('跟著時間走：30 秒一次更新，跨過 13:00 線就往下移', async () => {
      vi.setSystemTime(new Date(`${TODAY}T12:59:50`));
      await setup({ mode: 'per_session', todaySessions: three() });
      expect(before(q('now-line')!, qa('spine-row')[1])).toBe(true);

      vi.setSystemTime(new Date(`${TODAY}T13:00:20`));
      vi.advanceTimersByTime(30_000);
      fixture.detectChanges();
      expect(q('now-line')!.textContent).toContain('現在 13:00');
      expect(before(qa('spine-row')[1], q('now-line')!)).toBe(true);
    });
  });

  /**
   * 日到班看板（A6）。**晨間視角是「誰該到沒到、打給誰」** —— 只列第一堂已經開始、
   * 還沒到、沒請假的人；還沒到上課時間的在摺疊的到班名冊裡。
   */
  describe('日到班：該到沒到', () => {
    // 固定「現在」＝ 10:00：09:00 開始的算該到沒到、11:00 開始的還沒到時間
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${TODAY}T10:00:00`));
    });
    afterEach(() => vi.useRealTimers());

    async function board(options: SetupOptions = {}) {
      await setup({
        mode: 'daily_checkin',
        permissions: ['view_reports', 'basic_operations'],
        todaySessions: [
          session({ startTime: '09:00', endTime: '10:30', className: '數學班 A' }),
          session({
            sessionId: 's2',
            eventId: 'e2',
            startTime: '11:00',
            endTime: '12:00',
            className: '英文班 B',
          }),
        ],
        ...options,
      });
    }

    it('只列第一堂已開始、沒到、沒請假的人；還沒到時間的不在主區', async () => {
      await board({
        workbenchExpected: [
          expectedStudent({ studentId: 'late', studentName: '遲到者' }),
          expectedStudent({ studentId: 'here', studentName: '已到者' }),
          expectedStudent({ studentId: 'off', studentName: '請假者' }),
          expectedStudent({
            studentId: 'soon',
            studentName: '晚班者',
            firstSession: { startTime: '11:00', className: '英文班 B' },
          }),
        ],
        workbenchArrived: [
          { studentId: 'here', checkedInAt: `${TODAY}T01:00:00Z`, checkinId: 'k1' },
        ],
        workbenchOnLeave: [
          {
            studentId: 'off',
            studentName: '請假者',
            startDate: TODAY,
            endDate: TODAY,
            submittedByRole: 'parent',
          },
        ],
      });

      expect(qa('call-name').map((n) => n.textContent?.trim())).toEqual(['遲到者']);
      expect(el().querySelector('#dashboard-main-title')?.textContent).toContain(
        '該到沒到的 1 位，先打給家長',
      );
    });

    it('每列有：班與時間、紅字原因、家長稱謂與電話、打電話', async () => {
      await board({ workbenchExpected: [expectedStudent()] });

      const row = q('call-row')!;
      expect(row.textContent).toContain('09:00 數學班 A');
      expect(q('call-why')!.textContent).toContain('上課 1 小時了，還沒掃碼');
      expect(row.textContent).toContain('林媽媽（母親）');
      expect(q('call-phone')!.getAttribute('href')).toBe('tel:0912345678');
      expect(q('call-action')!.getAttribute('href')).toBe('tel:0912345678');
    });

    it('已下課的原因寫「已下課，今天沒掃碼」', async () => {
      vi.setSystemTime(new Date(`${TODAY}T11:30:00`));
      await board({ workbenchExpected: [expectedStudent()] });

      expect(q('call-why')!.textContent).toContain('已下課，今天沒掃碼');
    });

    it('沒有家長電話 → 沒有「打電話」，並說出原因', async () => {
      await board({
        workbenchExpected: [
          expectedStudent({ primaryParent: { name: '林媽媽', relation: '母親', phone: null } }),
        ],
      });

      expect(q('call-action')).toBeNull();
      expect(q('call-row')!.textContent).toContain('沒有留電話');
    });

    it('還沒登記家長 → 說出來，不是空白', async () => {
      await board({ workbenchExpected: [expectedStudent({ primaryParent: null })] });

      expect(q('call-action')).toBeNull();
      expect(q('call-row')!.textContent).toContain('還沒登記家長');
    });

    it('今天已經聯絡過 → 載入時就是「已聯絡 HH:mm」，不再顯示打電話', async () => {
      await board({
        workbenchExpected: [
          expectedStudent({
            lastContact: { at: `${TODAY}T09:42:00`, channel: 'phone' },
          }),
        ],
      });

      expect(q('contacted')!.textContent).toContain('已聯絡 09:42');
      expect(q('call-action')).toBeNull();
    });

    // #2621 C-04：撥號只撥（撥出去不等於聯絡到），聯絡到了才按「記下已聯絡」
    it('按「打電話」只撥號，不寫聯絡紀錄；手機字帶號碼', async () => {
      contactMock.mockReset();
      await board({ workbenchExpected: [expectedStudent()] });
      const link = q('call-action')!;
      expect(link.getAttribute('href')).toMatch(/^tel:/);
      expect(link.textContent!.replace(/\s+/g, ' ')).toMatch(/打給.+ \d/);
      link.addEventListener('click', (e) => e.preventDefault());
      link.click();
      fixture.detectChanges();

      expect(contactMock).not.toHaveBeenCalled();
      expect(q('contacted')).toBeNull();
    });

    it('按「記下已聯絡」才記一筆 phone 聯絡，成功後該列換成「已聯絡 HH:mm」', async () => {
      contactMock.mockReset();
      await board({ workbenchExpected: [expectedStudent()] });
      contactMock.mockReturnValue(
        of({
          data: { id: 'c1', studentId: 'stu-1', channel: 'phone', createdAt: `${TODAY}T10:05:00` },
        }),
      );

      q('record-contact')!.click();
      fixture.detectChanges();

      expect(contactMock).toHaveBeenCalledWith({ studentId: 'stu-1', channel: 'phone' });
      expect(q('contacted')!.textContent).toContain('已聯絡 10:05');
      expect(q('record-contact')).toBeNull();
    });

    // 連按防護：POST 還沒回來時再按不能再送一筆（聯絡紀錄只增不改不刪，重複的刪不掉）
    it('記錄中再按「記下已聯絡」不重送；回來後那一列才換成已聯絡', async () => {
      await board({ workbenchExpected: [expectedStudent()] });
      const reply = new Subject<{
        data: { id: string; studentId: string; channel: string; createdAt: string };
      }>();
      contactMock.mockReturnValue(reply);

      const button = q('record-contact') as HTMLButtonElement;
      button.click();
      fixture.detectChanges();
      expect(button.disabled).toBe(true);
      (component as unknown as { recordCall: (s: unknown) => void }).recordCall(expectedStudent());

      expect(contactMock).toHaveBeenCalledTimes(1);

      reply.next({
        data: { id: 'c1', studentId: 'stu-1', channel: 'phone', createdAt: `${TODAY}T10:05:00` },
      });
      reply.complete();
      fixture.detectChanges();

      expect(q('contacted')!.textContent).toContain('已聯絡 10:05');
      expect(contactMock).toHaveBeenCalledTimes(1);
    });

    it('記不成功 → 該列不變，並提示再試一次（不假裝聯絡過）', async () => {
      await board({ workbenchExpected: [expectedStudent()] });
      contactMock.mockReturnValue(throwError(() => new Error('boom')));

      q('record-contact')!.click();
      fixture.detectChanges();

      expect(q('contacted')).toBeNull();
      expect(q('record-contact')).not.toBeNull();
      expect(q('board-error')!.textContent).toContain('林小明');
    });

    it('「登記請假」開面板並預帶這位學生', async () => {
      await board({ workbenchExpected: [expectedStudent()] });
      // 預帶的取數交給子元件的 spec；這裡只守「有把學生 id 傳下去」
      studentGetMock.mockReturnValue(NEVER);
      q('leave-action')!.click();
      fixture.detectChanges();

      const panel = fixture.debugElement.query(By.css('app-phone-leave'));
      expect(panel).not.toBeNull();
      expect(panel.componentInstance.presetStudentId()).toBe('stu-1');
      expect(studentGetMock).toHaveBeenCalledWith('stu-1');
    });

    it('代刷到班之後列留在原處退灰、只講到班時間（A6 #990），名冊也算到了', async () => {
      await board({ workbenchExpected: [expectedStudent()] });
      checkInMock.mockReturnValue(
        of({ id: 'k9', studentId: 'stu-1', checkedInAt: `${TODAY}T10:01:00` }),
      );
      q('board-action')!.click();
      fixture.detectChanges();

      expect(checkInMock).toHaveBeenCalledWith(
        expect.objectContaining({ studentId: 'stu-1', campusId: 'campus-a' }),
      );
      const row = q('call-row')!;
      expect(row.classList.contains('settled')).toBe(true);
      expect(q('call-arrived')!.textContent!.replace(/\s+/g, ' ')).toContain(
        '10:01 到班 · 櫃台代刷',
      );
      // 動作收掉（A6 .call__act 清空）；家長電話那欄是資訊，照留
      expect(row.querySelector('[data-testid="call-actions"]')!.classList).toContain('hidden');
      expect(el().querySelector('#dashboard-main-title')!.textContent).toContain(
        '該到沒到的都處理好了',
      );
      expect(q('arrived-at')!.textContent).toContain('10:01 到');
      expect(el().textContent).not.toContain('已為');
    });

    it('連點「代刷到班」兩下不會標到下一位：列不抽掉，第二下落在已收掉的動作區（#2314）', async () => {
      await board({
        workbenchExpected: [
          expectedStudent(),
          expectedStudent({ studentId: 'stu-2', studentName: '王小華' }),
        ],
      });
      checkInMock.mockReturnValue(
        of({ id: 'k9', studentId: 'stu-1', checkedInAt: `${TODAY}T10:01:00` }),
      );
      const first = qa('call-row')[0];
      expect(first.textContent).toContain('林小明');
      // 第一下：同一個位置（第一列的動作區）
      first.querySelector<HTMLButtonElement>('[data-testid="board-action"]')!.click();
      fixture.detectChanges();
      // 第二下：同一個位置的動作區收掉了（display: none 點不到）；王小華的鈕還在第二列
      const actions = (row: HTMLElement) =>
        row.querySelector('[data-testid="call-actions"]')!.classList;
      expect(actions(first)).toContain('hidden');
      expect(qa('call-row')[0]).toBe(first);
      expect(actions(qa('call-row')[1])).not.toContain('hidden');
      expect(checkInMock).toHaveBeenCalledTimes(1);
      expect(el().querySelector('#dashboard-main-title')!.textContent).toContain('該到沒到的 1 位');
    });

    describe('櫃台代刷到班對話框（#2314）', () => {
      const desk = () => fixture.debugElement.query(By.css('app-checkin-desk'));

      async function openDesk() {
        await board({
          workbenchExpected: [
            expectedStudent(),
            expectedStudent({
              studentId: 'later',
              studentName: '課前生',
              firstSession: { startTime: '11:00', className: '英文班 B' },
            }),
            expectedStudent({ studentId: 'here', studentName: '已到生' }),
            expectedStudent({ studentId: 'off', studentName: '請假生' }),
          ],
          workbenchArrived: [
            { studentId: 'here', checkedInAt: `${TODAY}T01:00:00Z`, checkinId: 'k1' },
          ],
          workbenchOnLeave: [
            {
              studentId: 'off',
              studentName: '請假生',
              startDate: TODAY,
              endDate: TODAY,
              submittedByRole: 'admin',
            },
          ],
        });
        const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl');
        q('desktop-checkin')!.click();
        fixture.detectChanges();
        return navigate;
      }

      it('工具列的鈕不換頁，開原生 <dialog>；候選只有今天還沒到、沒請假的（含課還沒開始的）', async () => {
        const navigate = await openDesk();
        expect(navigate).not.toHaveBeenCalled();
        expect(desk()).not.toBeNull();
        expect(desk().nativeElement.closest('dialog')!.dataset['testid']).toBe(
          'checkin-desk-dialog',
        );
        expect(
          desk()
            .componentInstance.candidates()
            .map((s: WorkbenchExpectedStudent) => s.studentId),
        ).toEqual(['stu-1', 'later']);
        expect(desk().nativeElement.querySelector('h2').textContent).toContain('櫃台代刷到班');
      });

      it('#2680 沒有可代刷的人（都到了或請假了）：桌機與托盤都不畫代刷鈕，原因寫在灰帶，點不開窗', async () => {
        await board({
          workbenchExpected: [
            expectedStudent({ studentId: 'here', studentName: '已到生' }),
            expectedStudent({ studentId: 'off', studentName: '請假生' }),
          ],
          workbenchArrived: [
            { studentId: 'here', checkedInAt: `${TODAY}T01:00:00Z`, checkinId: 'k1' },
          ],
          workbenchOnLeave: [
            {
              studentId: 'off',
              studentName: '請假生',
              startDate: TODAY,
              endDate: TODAY,
              submittedByRole: 'admin',
            },
          ],
        });
        expect(q('desktop-checkin')).toBeNull();
        // 手機托盤只剩「登記請假」（page-actions 的 secondary 是 null）
        expect(component['leaveSecondary']()).toBeNull();
        // 理由寫在灰帶那一行（觸控、讀屏都拿得到）
        expect(q('checkin-disabled-reason')!.textContent!.trim()).toBe(
          '今天要來的都到了或請假了，不用代刷',
        );
        component['openCheckinStation']();
        fixture.detectChanges();
        expect(desk()).toBeNull();
      });

      it('#2680 沒對象的三態：沒課／沒人要來 → 不畫鈕也不寫灰帶；都到了／都請假了 → 不畫鈕、灰帶寫原因', async () => {
        const noButton = () => {
          expect(q('desktop-checkin')).toBeNull();
          expect(component['leaveSecondary']()).toBeNull();
        };
        const reason = () => {
          noButton();
          return q('checkin-disabled-reason')?.textContent?.trim();
        };
        // #2651 N-2：今天沒人要來時帶上已講原因，灰帶不再寫
        await board({ todaySessions: [] });
        expect(reason()).toBeUndefined();
        TestBed.resetTestingModule();
        await board();
        expect(reason()).toBeUndefined();
        TestBed.resetTestingModule();
        await board({
          workbenchExpected: [expectedStudent()],
          workbenchArrived: [
            { studentId: 'stu-1', checkedInAt: `${TODAY}T01:00:00Z`, checkinId: 'k1' },
          ],
        });
        expect(reason()).toBe('今天要來的都到了，不用代刷');
        TestBed.resetTestingModule();
        await board({
          workbenchExpected: [expectedStudent()],
          workbenchOnLeave: [
            {
              studentId: 'stu-1',
              studentName: '林小明',
              startDate: TODAY,
              endDate: TODAY,
              submittedByRole: 'parent',
            },
          ],
        });
        expect(reason()).toBe('今天要來的都請假了，不用代刷');
      });

      it('有人可代刷：桌機鈕與托盤都在、可以按、沒有灰帶說明（#2387、#2680）', async () => {
        await openDesk();
        const btn = q('desktop-checkin') as HTMLButtonElement;
        expect(btn.disabled).toBe(false);
        expect(component['leaveSecondary']()).toEqual(
          expect.objectContaining({ mobileLabel: '櫃台代刷' }),
        );
        expect(q('checkin-disabled-reason')).toBeNull();
        expect(desk()).not.toBeNull();
      });

      it('課前選人送出：寫到班、關窗、toast 講到班時間（不換頁）', async () => {
        await openDesk();
        const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
        checkInMock.mockReturnValue(
          of({ id: 'k9', studentId: 'later', checkedInAt: `${TODAY}T10:02:00` }),
        );
        const later = desk().componentInstance.candidates()[1];
        desk().componentInstance.submitted.emit(later);
        fixture.detectChanges();

        expect(checkInMock).toHaveBeenCalledWith(
          expect.objectContaining({ studentId: 'later', checkinDate: TODAY }),
        );
        expect(desk()).toBeNull();
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({ summary: '課前生 10:02 到班（櫃台代刷）' }),
        );
      });

      it('送不成功：對話框留著並說出來，可以重送', async () => {
        await openDesk();
        checkInMock.mockReturnValue(throwError(() => new Error('boom')));
        desk().componentInstance.submitted.emit(desk().componentInstance.candidates()[0]);
        fixture.detectChanges();

        expect(desk()).not.toBeNull();
        expect(desk().nativeElement.querySelector('[role="alert"]').textContent).toContain(
          '沒能登記到班',
        );
      });
    });

    it('取消到班：連同打卡一起撤回，回到該到沒到', async () => {
      await board({
        workbenchExpected: [expectedStudent()],
        workbenchArrived: [
          { studentId: 'stu-1', checkedInAt: `${TODAY}T01:00:00Z`, checkinId: 'k1' },
        ],
      });
      cancelMock.mockReturnValue(of(undefined));
      q('cancel-arrival')!.click();
      fixture.detectChanges();
      // #2621 C-24：先問，還沒刪
      expect(cancelMock).not.toHaveBeenCalled();
      q('cancel-arrival-yes')!.click();
      fixture.detectChanges();

      expect(cancelMock).toHaveBeenCalledWith('k1');
      expect(q('call-row')).not.toBeNull();
    });

    it('取消到班先在列上問（#2621 C-24）：寫是誰、幾點、紀錄會刪；按「不要」什麼都不刪', async () => {
      await board({
        workbenchExpected: [expectedStudent()],
        workbenchArrived: [
          { studentId: 'stu-1', checkedInAt: `${TODAY}T01:00:00Z`, checkinId: 'k1' },
        ],
      });
      const cancel = q('cancel-arrival')!;
      expect(cancel.textContent!.trim()).toBe('取消到班');
      expect(cancel.getAttribute('aria-label')).toBe('取消 林小明 的到班');
      cancel.click();
      fixture.detectChanges();
      expect(q('cancel-arrival-confirm')!.textContent!.replace(/\s+/g, ' ')).toContain(
        `取消 林小明 ${component['clock'](`${TODAY}T01:00:00Z`)} 的到班？出勤紀錄會一起刪掉。`,
      );
      q('cancel-arrival-no')!.click();
      fixture.detectChanges();
      expect(cancelMock).not.toHaveBeenCalled();
      expect(q('cancel-arrival-confirm')).toBeNull();
      expect(q('arrived-at')).not.toBeNull();
    });

    // #2636 二讀：應到不含請假的人
    it('名冊摘要的「應到」不算請假的人（#2621 C-03）', async () => {
      await board({
        workbenchExpected: [
          expectedStudent({ studentId: 'a', studentName: '甲' }),
          expectedStudent({ studentId: 'b', studentName: '乙' }),
          expectedStudent({ studentId: 'off', studentName: '請假者' }),
        ],
        workbenchArrived: [{ studentId: 'a', checkedInAt: `${TODAY}T01:00:00Z`, checkinId: 'k1' }],
        workbenchOnLeave: [
          {
            studentId: 'off',
            studentName: '請假者',
            startDate: TODAY,
            endDate: TODAY,
            submittedByRole: 'parent',
          },
        ],
      });

      expect(q('coll-roster')!.textContent).toContain('應到 2 位，已到 1 位');
    });

    it('到班名冊依最早一堂分章，現在線在第一個還沒開始的章前面', async () => {
      await board({
        workbenchExpected: [
          expectedStudent({ studentId: 'a', studentName: '甲' }),
          expectedStudent({
            studentId: 'b',
            studentName: '乙',
            firstSession: { startTime: '11:00', className: '英文班 B' },
          }),
        ],
        workbenchArrived: [{ studentId: 'a', checkedInAt: `${TODAY}T01:00:00Z`, checkinId: 'k1' }],
      });

      const chapters = qa('roster-chapter');
      expect(chapters).toHaveLength(2);
      expect(chapters[0].textContent).toContain('09:00');
      expect(chapters[0].textContent).toContain('到 1／1');
      expect(chapters[1].textContent).toContain('到 0／1');
      expect(q('now-line')!.textContent).toContain('現在 10:00');
      // 現在線在第二章之前
      expect(
        q('now-line')!.compareDocumentPosition(chapters[1]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      // #2621 C-03：完整短句，不寫「請假 0」
      expect(q('coll-roster')!.textContent).toContain('應到 2 位，已到 1 位');
      expect(q('coll-roster')!.textContent).not.toContain('請假');
      // #1705：名冊跟請假、逾期同一組（「三塊摺疊列」那條的 fixture 不渲染名冊，在這裡守）
      const roster = q('coll-roster') as HTMLDetailsElement;
      expect(roster.classList).toContain('coll');
      expect(roster.getAttribute('name')).toBe('dashboard-colls');
      expect(roster.parentElement?.classList).toContain('colls');
      // #1705：各節包在自己的容器裡 —— 後面還有「今天的課表」連結，不包的話最後一節不是 last-child、底線會畫出來
      expect(chapters[chapters.length - 1].nextElementSibling).toBeNull();
    });

    it('逐堂點名模式不渲染「該到沒到」也不渲染名冊', async () => {
      await setup({ mode: 'per_session' });

      expect(q('call-row')).toBeNull();
      expect(q('coll-roster')).toBeNull();
      expect(el().textContent).toContain('今日課表');
    });
  });

  describe('摺疊列', () => {
    it('今天的請假：每筆有來源與原因', async () => {
      await setup({
        leaves: [
          leave({ id: 'l1', studentName: '林小美', reason: '感冒', submittedByRole: 'parent' }),
          leave({ id: 'l2', studentName: '王小弟', reason: null, submittedByRole: 'admin' }),
        ],
      });

      const items = qa('leave-item').map((i) => i.textContent!.replace(/\s+/g, ' '));
      expect(items[0]).toContain('林小美');
      expect(items[0]).toContain('家長 app · 感冒');
      expect(items[1]).toContain('櫃台');
      // #2621 C-03：摘要寫是誰
      expect(q('coll-leaves')!.textContent).toContain('林小美 等 2 位');
    });

    it('請假摘要（#2621 C-03）：一筆寫名字、同一人多筆寫筆數、沒有寫沒有人請假', async () => {
      await setup({ leaves: [leave({ id: 'l1', studentName: '王小明' })] });
      expect(q('coll-leaves')!.textContent).toContain('1 筆 · 王小明');
      TestBed.resetTestingModule();
      await setup({
        leaves: [
          leave({ id: 'l1', studentName: '王小明' }),
          leave({ id: 'l2', studentName: '王小明' }),
        ],
      });
      expect(q('coll-leaves')!.textContent).toContain('2 筆 · 王小明');
      TestBed.resetTestingModule();
      await setup({ leaves: [] });
      expect(q('coll-leaves')!.textContent).toContain('沒有人請假');
    });

    // #1705：A6 `.colls` 共用樣式＋同組互斥；內容區最後一列不畫分隔線
    it('摺疊列在同一個 .colls、同一個 name（一次只開一個）；最後一列不畫線', async () => {
      await setup({
        mode: 'daily_checkin',
        workbenchExpected: [expectedStudent()],
        permissions: ['manage_finance'],
      });

      const colls = ['coll-roster', 'coll-leaves'].map((id) => q(id) as HTMLDetailsElement);
      for (const d of colls) {
        expect(d.classList).toContain('coll');
        expect(d.getAttribute('name')).toBe('dashboard-colls');
        expect(d.parentElement?.classList).toContain('colls');
      }
      const items = qa('leave-item');
      expect(items[items.length - 1].classList).toContain('last:border-b-0');
    });

    it('沒有 manage_finance → 不打帳單端點、不出現逾期帳單', async () => {
      await setup({ permissions: ['view_reports'] });

      expect(summaryMock).not.toHaveBeenCalled();
      expect(q('coll-overdue')).toBeNull();
    });

    // 使用者 11-04（#2242）：三個入口都只連到課表頁、沒有各自的流程（整週代課、從某天起換時段都沒有）
    // → 先拿掉；做出真的流程之後再以帶參數的捷徑放回
    it('不放「臨時狀況？」那一排（使用者 11-06，#2396）', async () => {
      await setup();

      expect(qa('emergency-link')).toHaveLength(0);
      expect(el().querySelector('nav[aria-label="臨時狀況"]')).toBeNull();
      expect(el().textContent).not.toContain('臨時狀況');
    });
  });

  it('載入中不得宣稱今日尚無排課', async () => {
    await setup({ pending: true });

    const text = el().textContent as string;
    expect(text).not.toContain('今日尚無排課');
    expect(text).not.toContain('今天沒有人請假');
    expect(el().querySelector('.skeleton-list .skeleton')).not.toBeNull();
    // 主段本身的骨架（#1859 第 4 張：主段從第一幀就在）—— 不能靠請假那欄的骨架過
    expect(
      el().querySelector('section[aria-label="今日作業載入中"] .skeleton-list'),
    ).not.toBeNull();
  });

  it('今天沒課時顯示空狀態', async () => {
    await setup({ todaySessions: [] });

    expect(el().textContent).toContain('今日尚無排課');
    // #2701 a1：有圖、圖檔是安靜日那張
    expect(
      el().querySelector('[data-testid="empty-state-illustration"]')?.getAttribute('src'),
    ).toContain('quiet-day');
  });

  it('不再有寫死的佔位卡', async () => {
    await setup();

    const text = el().textContent as string;
    expect(text).not.toContain('資料串接中');
  });

  /**
   * #964：接到電話就地請假。任務流本身在 `phone-leave.component.spec.ts`；
   * 這裡守儀表板的兩件事：入口給誰、送出之後底下的看板有沒有跟著更新（閉環在同一頁）。
   * #1314 D：入口改名「登記請假」，進工具列／手機托盤的主要行動。
   */
  describe('登記請假（#964）', () => {
    const entry = () =>
      Array.from(el().querySelectorAll<HTMLElement>('app-page-actions p-button')).find((b) =>
        b.textContent?.includes('登記請假'),
      );

    it('沒有請假寫入權限（basic_operations）的人看不到入口', async () => {
      await setup({ permissions: ['view_reports'] });
      expect(entry()).toBeUndefined();
      expect(el().querySelector('app-page-actions')).toBeNull();
    });

    it('桌機標頭：兩顆都是白底框次要鈕（代刷、請假），沒有橘色主要鈕；點了各自開對應面板', async () => {
      await setup({ permissions: ['view_reports', 'basic_operations'] });
      const header = el().querySelector('app-page-actions .page-actions__header')!;
      const checkin = header.querySelector<HTMLButtonElement>('[data-testid="desktop-checkin"]')!;
      const leave = header.querySelector<HTMLButtonElement>('[data-testid="desktop-leave"]')!;
      expect(checkin.textContent).toContain('櫃台代刷到班');
      expect(leave.textContent).toContain('登記請假');
      for (const b of [checkin, leave]) {
        expect(b.classList.contains('bg-white')).toBe(true);
        expect(b.classList.contains('border-zinc-300')).toBe(true);
        // 只在桌機出現：手機靠 hidden、桌機靠 min-[640.02px]:inline-flex（與托盤互斥的同一個斷點）
        expect(b.classList.contains('hidden')).toBe(true);
        expect(b.classList.contains('min-[640.02px]:inline-flex')).toBe(true);
      }
      // 順序同稿：代刷在前、請假在後
      expect(
        checkin.compareDocumentPosition(leave) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      // 標頭裡不再有 PrimeNG 的橘色主要鈕（那顆只在手機托盤）
      expect(header.querySelector('p-button')).toBeNull();
      expect(checkin.querySelector('.pi-check')).not.toBeNull();
      expect(leave.querySelector('.pi-file-edit')).not.toBeNull();

      leave.click();
      fixture.detectChanges();
      expect(fixture.debugElement.query(By.css('app-phone-leave'))).not.toBeNull();
    });

    it('逐堂模式：桌機「櫃台代刷到班」導到打卡站（沒有今天的應到名單可選）', async () => {
      await setup({ permissions: ['view_reports', 'basic_operations'] });
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
      el().querySelector<HTMLButtonElement>('[data-testid="desktop-checkin"]')!.click();
      fixture.detectChanges();
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(String(navigate.mock.calls[0][0])).toContain('checkin');
      expect(fixture.debugElement.query(By.css('app-phone-leave'))).toBeNull();
    });

    it('手機托盤：「櫃台代刷」（mobileLabel）＋橘色「登記請假」，帶圖示', async () => {
      await setup({ permissions: ['view_reports', 'basic_operations'] });
      const dock = el().querySelector('app-page-actions .page-actions__dock')!;
      const labels = Array.from(dock.querySelectorAll('button')).map((b) =>
        b.textContent!.replace(/\s+/g, ''),
      );
      expect(labels).toEqual(['櫃台代刷', '登記請假']);
      expect(dock.querySelector('.pi-check')).not.toBeNull();
      expect(dock.querySelector('.pi-file-edit')).not.toBeNull();
    });

    it('有權限 → 工具列有「登記請假」與「櫃台代刷到班」', async () => {
      await setup({ permissions: ['view_reports', 'basic_operations'] });
      expect(entry()).toBeDefined();
      expect(el().querySelector('app-page-actions')!.textContent).toContain('櫃台代刷到班');
    });

    /** #2037（使用者 10-24）：不要 inline 展開，改彈窗；#2290 起手機貼底、桌機置中 */
    describe('彈窗（#2037）', () => {
      const dialogEl = () =>
        el().querySelector<HTMLDialogElement>('dialog[data-testid="phone-leave-dialog"]')!;
      const panel = () => dialogEl().querySelector('app-phone-leave');
      let showModal: ReturnType<typeof vi.fn>;
      let close: ReturnType<typeof vi.fn>;

      beforeEach(async () => {
        await setup({ permissions: ['view_reports', 'basic_operations'] });
        // jsdom 沒有 showModal／close —— 換成只切 open 屬性的替身
        const d = dialogEl();
        showModal = vi.fn(() => d.setAttribute('open', ''));
        close = vi.fn(() => d.removeAttribute('open'));
        Object.assign(d, { showModal, close });
      });

      it('打開：內容放進原生 <dialog> 並 showModal（有遮罩），不是頁內面板', () => {
        expect(panel()).toBeNull();
        component['openPhoneLeave']();
        fixture.detectChanges();

        expect(showModal).toHaveBeenCalledTimes(1);
        expect(panel()).not.toBeNull();
        expect(el().querySelectorAll('app-phone-leave').length).toBe(1);
      });

      it('共用殼：h2「登記請假」是彈窗的可及名稱，✕ 關彈窗（#2290）', () => {
        component['openPhoneLeave']();
        fixture.detectChanges();
        const h2 = dialogEl().querySelector('h2')!;
        expect(h2.textContent?.trim()).toBe('登記請假');
        expect(dialogEl().getAttribute('aria-labelledby')).toBe(h2.id);
        dialogEl().querySelector<HTMLButtonElement>('button[aria-label="關閉"]')!.click();
        fixture.detectChanges();
        expect(close).toHaveBeenCalledTimes(1);
      });

      it('✕（原本的收起）關彈窗；Esc（瀏覽器發 close 事件）也關', () => {
        component['openPhoneLeave']();
        fixture.detectChanges();
        fixture.debugElement.query(By.css('app-phone-leave')).componentInstance.closed.emit();
        fixture.detectChanges();
        expect(close).toHaveBeenCalledTimes(1);
        expect(panel()).toBeNull();

        component['openPhoneLeave']();
        fixture.detectChanges();
        dialogEl().removeAttribute('open');
        dialogEl().dispatchEvent(new Event('close'));
        fixture.detectChanges();
        expect(panel()).toBeNull();
      });

      it('結果卡「點名名單」：先收起彈窗再開點名名單（不然被 top layer 蓋住）', () => {
        const roster = vi
          .spyOn(
            component as unknown as { openRosterDialog: () => Promise<void> },
            'openRosterDialog',
          )
          .mockResolvedValue(undefined);
        component['openPhoneLeave']();
        fixture.detectChanges();
        const target = {
          eventId: 'e1',
          className: '國三數學 A',
          eventDate: TODAY,
          startTime: '14:00',
          endTime: '15:30',
        };
        fixture.debugElement
          .query(By.css('app-phone-leave'))
          .componentInstance.rosterRequested.emit(target);
        fixture.detectChanges();

        expect(close).toHaveBeenCalledTimes(1);
        expect(roster).toHaveBeenCalledWith(target);
        expect(close.mock.invocationCallOrder[0]).toBeLessThan(roster.mock.invocationCallOrder[0]);
        expect(panel()).toBeNull();
      });
    });

    it('送出成功後重抓「今日」—— 剛登記的假出現在底下的看板上', async () => {
      await setup({ permissions: ['view_reports', 'basic_operations'] });
      component['openPhoneLeave']();
      fixture.detectChanges();

      const before = {
        workbench: workbenchMock.mock.calls.length,
        leaves: leavesMock.mock.calls.length,
      };
      const panel = fixture.debugElement.query(By.css('app-phone-leave'));
      expect(panel).not.toBeNull();
      panel.componentInstance.completed.emit();
      fixture.detectChanges(); // 重抓由 effect 觸發

      expect(workbenchMock.mock.calls.length).toBe(before.workbench + 1);
      expect(leavesMock.mock.calls.length).toBe(before.leaves + 1);
    });
  });

  /** #1314 DB-campus：整頁跟頂欄分校 */
  describe('頂欄分校', () => {
    const FIN = ['view_reports', 'manage_finance'];
    const campusCtx = () => TestBed.inject(CampusContextService);
    const lastArg = (m: ReturnType<typeof vi.fn>) => m.mock.calls[m.mock.calls.length - 1][0];

    beforeEach(() => {
      localStorage.removeItem('clessia.campusContext');
      localStorage.removeItem('clessia.campusContext.single');
    });

    it('還沒有分校可選（清單空、沒選過）：五支都不帶 campusId，頁面接上頂欄（出現下拉）', async () => {
      await setup({ permissions: FIN });
      expect(campusCtx().inUse()).toBe(true);
      expect(lastArg(sessionsMock).campusId).toBeUndefined();
      expect(lastArg(workbenchMock)).toEqual({ campusId: undefined });
      expect(lastArg(leavesMock).campusId).toBeUndefined();
      expect(lastArg(unbilledMock)).toEqual({ campusId: undefined });
      expect(lastArg(summaryMock)).toEqual({ campusId: undefined });
    });

    it('選了分校：五支都改帶那間；在報表改回全部，儀表板仍帶上次那間（#2259）', async () => {
      await setup({ permissions: FIN });
      campusCtx().select('campus-1');
      fixture.detectChanges();
      expect(lastArg(sessionsMock).campusId).toBe('campus-1');
      expect(lastArg(workbenchMock)).toEqual({ campusId: 'campus-1' });
      expect(lastArg(leavesMock).campusId).toBe('campus-1');
      expect(lastArg(unbilledMock)).toEqual({ campusId: 'campus-1' });
      expect(lastArg(summaryMock)).toEqual({ campusId: 'campus-1' });

      campusCtx().select(null);
      fixture.detectChanges();
      expect(lastArg(sessionsMock).campusId).toBe('campus-1');
      expect(lastArg(summaryMock)).toEqual({ campusId: 'campus-1' });
    });

    it('沒有 manage_finance 的人換分校：財務兩支仍不查', async () => {
      await setup({ permissions: ['view_reports'] });
      campusCtx().select('campus-1');
      fixture.detectChanges();
      expect(unbilledMock).not.toHaveBeenCalled();
      expect(summaryMock).not.toHaveBeenCalled();
      expect(invoiceListMock).not.toHaveBeenCalled();
    });

    it('分校一換，各卡先回到「還不知道」（不拿舊數字配新分校），新資料回來才亮', async () => {
      await setup({ permissions: FIN, overdue: { count: 2, amount: 900 } });
      expect(component['untakenCount']()).not.toBeNull();
      expect(component['overdueSummary']()).not.toBeNull();
      expect(component['todaySessions']()).not.toBeNull();

      sessionsMock.mockReturnValueOnce(NEVER);
      summaryMock.mockReturnValueOnce(NEVER);
      workbenchMock.mockReturnValueOnce(NEVER);
      leavesMock.mockReturnValueOnce(NEVER);
      unbilledMock.mockReturnValueOnce(NEVER);
      invoiceListMock.mockReturnValueOnce(NEVER);
      campusCtx().select('campus-2');
      fixture.detectChanges();

      expect(component['untakenCount']()).toBeNull();
      expect(component['overdueSummary']()).toBeNull();
      expect(component['todaySessions']()).toBeNull();
      expect(component['todayLeaves']()).toBeNull();
      expect(component['unbilledPeriods']()).toBeNull();
    });

    it('接電話請假後的重抓（loadToday）不清畫面——只有換分校才清', async () => {
      await setup({ permissions: FIN });
      expect(component['todaySessions']()).not.toBeNull();
      workbenchMock.mockReturnValueOnce(NEVER);
      leavesMock.mockReturnValueOnce(NEVER);
      (component as unknown as { loadToday: () => void }).loadToday();
      fixture.detectChanges();
      expect(workbenchMock).toHaveBeenCalledTimes(2);
      expect(component['todaySessions']()).not.toBeNull();
      expect(component['todayLeaves']()).not.toBeNull();
    });

    it('頂欄選了分校：作業台小字直接寫那間的名字，不從今天的資料推', async () => {
      await setup({ permissions: FIN });
      TestBed.inject(ReferenceDataService).campuses.set([
        { id: 'campus-1', name: '文山旗艦校' } as never,
      ]);
      campusCtx().select('campus-1');
      fixture.detectChanges();
      expect(component['campusName']()).toBe('文山旗艦校');
    });

    // 每張卡一條：先送出（分校 A）的慢、後送出（分校 B）的快、快的先回 → 慢的晚到不能蓋掉 B
    describe('亂序：慢的舊分校回應不蓋掉新分校', () => {
      type Case = {
        name: string;
        mock: () => ReturnType<typeof vi.fn>;
        resp: (tag: 'A' | 'B') => unknown;
        read: () => unknown;
        expectB: unknown;
      };
      const page = (total: number) => ({
        data: [],
        meta: { total, page: 1, pageSize: 1, totalPages: 1 },
      });
      const cases: Case[] = [
        {
          name: '未點名',
          mock: () => sessionsMock,
          resp: (t) => of(page(t === 'A' ? 7 : 3)),
          read: () => component['untakenCount'](),
          expectB: 3,
        },
        {
          name: '今日請假',
          mock: () => leavesMock,
          resp: (t) => of({ ...page(0), data: t === 'A' ? [leave(), leave()] : [leave()] }),
          read: () =>
            component['todayLeaves']() && (component['todayLeaves']() as unknown[]).length,
          expectB: 1,
        },
        {
          name: '下期未開帳',
          mock: () => unbilledMock,
          resp: (t) => of({ data: t === 'A' ? [{ periodId: 'pa' }, { periodId: 'pa2' }] : [] }),
          read: () => (component['unbilledPeriods']() as unknown[]).length,
          expectB: 0,
        },
        {
          name: '逾期摘要',
          mock: () => summaryMock,
          resp: (t) =>
            of({ overdue: { count: t === 'A' ? 9 : 4, outstanding: t === 'A' ? 900 : 400 } }),
          read: () => component['overdueSummary'](),
          expectB: { count: 4, amount: 400 },
        },
        {
          name: '作業台',
          mock: () => workbenchMock,
          resp: (t) =>
            of({
              date: '2026-08-30',
              mode: 'per_session',
              sessions: t === 'A' ? [session(), session()] : [session()],
              rosters: [],
              expected: [],
              arrived: [],
              onLeave: [],
            }),
          read: () => (component['todaySessions']() as unknown[]).length,
          expectB: 1,
        },
      ];

      for (const c of cases) {
        it(c.name, async () => {
          await setup({ permissions: FIN });
          const slowA = new Subject<unknown>();
          c.mock().mockReturnValueOnce(slowA);
          campusCtx().select('campus-A');
          fixture.detectChanges();
          c.mock().mockReturnValueOnce(c.resp('B'));
          campusCtx().select('campus-B');
          fixture.detectChanges();
          expect(c.read()).toEqual(c.expectB);

          // 慢的 A 現在才回：switchMap 已經丟掉它，畫面維持 B
          (c.resp('A') as Observable<unknown>).subscribe((v) => slowA.next(v));
          slowA.complete();
          fixture.detectChanges();
          expect(c.read()).toEqual(c.expectB);
        });
      }
    });
  });

  describe('#2621 C-02／C-29 儀表板', () => {
    const band = () => el().querySelector('app-page-open')!.textContent!.replace(/\s+/g, ' ');

    it.each([
      [[], '今天沒有排課。'],
      [[session({ status: 'cancelled' })], '今天的課都停了。'],
      [[session()], '今天沒有要來的學生。'],
    ] as const)(
      '日到班、應到 0：色面講原因（%#），不寫「已經到了 0 位」',
      async (todaySessions, line) => {
        await setup({ mode: 'daily_checkin', todaySessions: [...todaySessions] as never });
        expect(band()).toContain(line);
        expect(band()).not.toContain('已經到了');
      },
    );

    it('逐堂點名、整天停課：「今天的課都停了。」不是「全部點完了」', async () => {
      await setup({ todaySessions: [session({ status: 'cancelled' })] });
      expect(band()).toContain('今天的課都停了。');
    });

    it('沒有該到沒到的人、課還沒開始：主段標題降成一行灰字（還是 h2），才講「課開始後…」', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${TODAY}T08:00:00`));
      try {
        await setup({
          mode: 'daily_checkin',
          permissions: ['view_reports', 'basic_operations'],
          todaySessions: [session({ startTime: '09:00', endTime: '10:30', className: '數學班 A' })],
          workbenchExpected: [expectedStudent()],
        });
        const h2 = el().querySelector('#dashboard-main-title')!;
        expect(h2.tagName).toBe('H2');
        expect(h2.textContent!.trim()).toBe(
          '現在沒有該到沒到的人。課開始後還沒掃碼的學生會出現在這裡。',
        );
        expect(h2.classList).toContain('text-base');
        expect(h2.classList).not.toContain('text-2xl');
      } finally {
        vi.useRealTimers();
      }
    });

    it('要來的都到了：不講「課開始後…」（#2651 N-2，不會再有人進來）', async () => {
      await setup({
        mode: 'daily_checkin',
        permissions: ['view_reports', 'basic_operations'],
        workbenchExpected: [expectedStudent()],
        workbenchArrived: [
          { studentId: 'stu-1', checkedInAt: `${TODAY}T01:00:00Z`, checkinId: 'k1' },
        ],
      });
      expect(el().querySelector('#dashboard-main-title')!.textContent!.trim()).toBe(
        '現在沒有該到沒到的人。',
      );
    });

    describe('#2651 N-2 全停課日：只說一句，看得到停了哪幾堂', () => {
      const allCancelled = () =>
        setup({
          mode: 'daily_checkin',
          permissions: ['view_reports', 'basic_operations'],
          todaySessions: [
            session({
              status: 'cancelled',
              eventId: null,
              startTime: '16:00',
              className: '國三數學 A',
            }),
            session({
              sessionId: 's2',
              status: 'cancelled',
              eventId: null,
              startTime: '18:30',
              className: '國二英文 B',
            }),
          ],
        });

      it('主段是「今天停的 2 堂」＋兩列班名，連到課表', async () => {
        await allCancelled();
        expect(band()).toContain('今天的課都停了。');
        const main = q('cancelled-today')!;
        expect(main.querySelector('h2')!.textContent!.trim()).toBe('今天停的 2 堂');
        expect(qa('cancelled-row').map((r) => r.textContent!.replace(/\s+/g, ''))).toEqual([
          '16:00國三數學A數學·王老師',
          '18:30國二英文B數學·王老師',
        ]);
        expect(main.querySelector('a')!.textContent).toContain('到課表看異動');
      });

      it('只有帶上說「沒事」：沒有「課開始後」、沒有「不用代刷」、沒有空的到班名冊', async () => {
        await allCancelled();
        expect(el().textContent).not.toContain('課開始後');
        expect(el().textContent).not.toContain('現在沒有該到沒到的人');
        expect(q('checkin-disabled-reason')).toBeNull();
        expect(q('coll-roster')).toBeNull();
      });

      it('沒排課（不是停課）：主段整段不畫，色面講原因', async () => {
        await setup({ mode: 'daily_checkin', todaySessions: [] });
        expect(band()).toContain('今天沒有排課。');
        expect(q('cancelled-today')).toBeNull();
        expect(el().querySelector('#dashboard-main-title')).toBeNull();
      });

      it('只停了一部分、應到 0：不列停課清單（沒停的課不能被寫成停課）', async () => {
        await setup({
          mode: 'daily_checkin',
          todaySessions: [
            session({
              status: 'cancelled',
              eventId: null,
              startTime: '16:00',
              className: '國三數學 A',
            }),
            session({ sessionId: 's2', startTime: '18:30', className: '國二英文 B' }),
          ],
        });
        expect(band()).toContain('今天沒有要來的學生。');
        expect(q('cancelled-today')).toBeNull();
        expect(qa('cancelled-row')).toHaveLength(0);
        expect(el().textContent).not.toContain('國二英文 B');
      });
    });

    it('#2651 N-1 逾期只在待處理一處：有權限且 >0 才有，連到帳單頁 ?due=overdue；沒有逾期摺疊列', async () => {
      await setup({ permissions: ['manage_finance'], overdue: { count: 33, amount: 114230 } });
      const row = qa('todo-row').find((r) => r.textContent!.includes('逾期帳單'))!;
      expect(row.textContent!.replace(/\s+/g, '')).toContain('33逾期帳單NT$114,230');
      expect(row.getAttribute('href')).toContain('due=overdue');
      expect(q('coll-overdue')).toBeNull();
      expect(el().textContent).not.toContain('33 張');
      expect(invoiceListMock).not.toHaveBeenCalled();
      // 字級低於主段標題（2xl／3xl）：首屏主角是今天的事
      const value = q('todo-value')!;
      expect(value.classList).toContain('text-xl');
      expect(value.classList).not.toContain('text-3xl');

      TestBed.resetTestingModule();
      await setup({ permissions: ['manage_finance'], overdue: { count: 0, amount: 0 } });
      expect(qa('todo-row').some((r) => r.textContent!.includes('逾期帳單'))).toBe(false);
      TestBed.resetTestingModule();
      await setup({ permissions: ['view_reports'], overdue: { count: 33, amount: 1 } });
      expect(qa('todo-row').some((r) => r.textContent!.includes('逾期帳單'))).toBe(false);
    });

    it('逾期摘要讀不到：待處理那一列說沒讀到（不寫「沒有逾期」、也不默默消失），重試會重打摘要', async () => {
      await setup({ permissions: ['manage_finance'], overdue: { count: 9, amount: 1 } });
      summaryMock.mockReturnValue(throwError(() => new Error('boom')));
      component['retryTodo']();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const failed = q('todo-failed')!;
      expect(failed.textContent).toContain('沒有讀到「逾期帳單」的數字，可能是連線問題');

      summaryMock.mockReturnValue(of({ overdue: { count: 9, outstanding: 1 } }));
      [...failed.querySelectorAll('button')].find((b) => b.textContent?.includes('重試'))!.click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const row = qa('todo-row').find((r) => r.textContent!.includes('逾期帳單'))!;
      expect(row.textContent!.replace(/\s+/g, '')).toContain('9逾期帳單');
    });

    it('今日課表、請假讀不到：一行說明＋重試（重抓今日）', async () => {
      await setup({ fail: 'leaves' });
      expect(q('coll-leaves')!.textContent).toContain('沒有讀到今天的請假，可能是連線問題');
      TestBed.resetTestingModule();
      await setup({ fail: 'sessions' });
      expect(el().textContent).toContain('沒有讀到今天的課表，可能是連線問題');
      const calls = workbenchMock.mock.calls.length;
      const retry = [...el().querySelectorAll('app-load-failed button')][0] as HTMLButtonElement;
      retry.click();
      fixture.detectChanges();
      expect(workbenchMock.mock.calls.length).toBe(calls + 1);
    });
  });
});
