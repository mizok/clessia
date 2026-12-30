import { Component, computed, signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { PullToRefreshDirective } from '@shared/directives/pull-to-refresh.directive';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Location } from '@angular/common';
import { NavigationEnd, Router, provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { NEVER, Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { AttendanceService, type EventSessionSummary } from '@core/attendance.service';
import { AuthService } from '@core/auth.service';
import { BillingPeriodsService, type UpcomingUnbilledPeriod } from '@core/billing-periods.service';
import { BillingRunsService } from '@core/billing-runs.service';
import { CampusContextService } from '@core/campus-context.service';
import { ContactLogsService } from '@core/contact-logs.service';
import { DailyCheckinsService } from '@core/daily-checkins.service';
import { InvoicesService } from '@core/invoices.service';
import { LeaveService, type LeaveRequest } from '@core/leave.service';
import { OrgSettingsService, type AttendanceMode } from '@core/org-settings.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SessionsService, type ChangeLogEntry } from '@core/sessions.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { StudentsService } from '@core/students.service';
import { SystemClockService, taipeiDateString } from '@core/system-clock.service';
import {
  WorkbenchService,
  type WorkbenchExpectedStudent,
  type WorkbenchToday,
} from '@core/workbench.service';

import { TabReuseStrategy } from '@core/tab-reuse.strategy';
import { NavigationService } from '@core/navigation.service';
import { RouteReuseStrategy } from '@angular/router';

import { DashboardComponent } from './dashboard.component';

/**
 * 管理端儀表板（#2735 重做第二頁）。**一個狀態一條**，編號對 `kb/wiki/specs/admin/dashboard.md` ③。
 * 色面句每一格的字在 `dashboard.util.spec.ts`；這裡守接線：哪個狀態畫什麼、打哪支、權限、重試、時間走。
 * 數狀態與文案，不數 class（手機兩顆的規則例外：它就是 class 決定的）。
 */

const TODAY = '2026-12-03';
/** 台北 `HH:mm` 的瞬間 */
const taipei = (hhmm: string, date = TODAY) => Date.parse(`${date}T${hhmm}:00+08:00`);

function session(over: Partial<EventSessionSummary> = {}): EventSessionSummary {
  return {
    eventId: 'e1',
    sessionId: 's1',
    status: 'scheduled',
    isSubstitute: false,
    examCount: 0,
    classId: 'c1',
    className: '國三數學 A',
    usesContactBook: false,
    courseName: '數學',
    teacherName: '王老師',
    campusId: 'campus-a',
    campusName: '文山',
    eventDate: TODAY,
    startTime: '16:00',
    endTime: '17:30',
    enrolledCount: 8,
    presentCount: 0,
    onLeaveCount: 0,
    excusedCount: 0,
    absentCount: 0,
    takenAt: null,
    attendanceMode: 'per_session',
    checkedInCount: null,
    ...over,
  };
}

function student(over: Partial<WorkbenchExpectedStudent> = {}): WorkbenchExpectedStudent {
  return {
    studentId: 'stu-1',
    studentName: '林小明',
    grade: '九年級',
    campusId: 'campus-a',
    campusName: '文山',
    firstSession: { startTime: '14:00', className: '國三數學 A' },
    trial: false,
    primaryParent: { name: '林媽媽', relation: '母親', phone: '0912345678' },
    lastContact: null,
    ...over,
  };
}

function leave(over: Partial<LeaveRequest> = {}): LeaveRequest {
  return {
    id: 'l1',
    orgId: 'o1',
    studentId: 'stu-9',
    studentName: '陳小美',
    startDate: TODAY,
    endDate: TODAY,
    startTime: null,
    endTime: null,
    reason: '感冒',
    submittedBy: 'u1',
    submittedByRole: 'parent',
    submittedByName: null,
    createdAt: `${TODAY}T00:00:00Z`,
    ...over,
  };
}

function change(over: Partial<ChangeLogEntry> = {}): ChangeLogEntry {
  return {
    id: 'ch1',
    sessionId: 's1',
    changeType: 'substitute',
    summary: '代課：王老師 → 李老師',
    sessionDate: TODAY,
    sessionStartTime: '16:00',
    className: '國三數學 A',
    reason: null,
    createdByName: '陳主任',
    createdAt: `${TODAY}T01:05:00Z`,
    isBatch: false,
    batchId: null,
    ...over,
  };
}

const page = <T>(data: T[], total = data.length) =>
  of({ data, meta: { total, page: 1, pageSize: 100, totalPages: 1 } });

interface Options {
  mode?: AttendanceMode;
  sessions?: EventSessionSummary[];
  expected?: WorkbenchExpectedStudent[];
  arrived?: WorkbenchToday['arrived'];
  onLeave?: WorkbenchToday['onLeave'];
  absent?: WorkbenchToday['absent'];
  noCardDays?: WorkbenchToday['noCardDays'];
  leaves?: LeaveRequest[] | 'fail';
  leavesTotal?: number;
  changes?: ChangeLogEntry[] | 'fail' | 'pending';
  /** 不給就照 changes 逐筆數（＝整天都在這一頁） */
  changeTypeRows?: Record<string, number>;
  untaken?: number | 'fail' | 'pending';
  monthRun?: { students: number; invoicesAlreadyOpened: number } | 'fail';
  unbilled?: UpcomingUnbilledPeriod[] | 'fail';
  overdue?: { count: number; amount: number } | 'fail';
  next?: EventSessionSummary | null | 'fail' | 'pending';
  workbench?: 'fail' | 'pending';
  permissions?: string[];
  now?: number;
  campuses?: { id: string; name: string }[];
  /** 給了就走真的路由（網址綁進 `panel`、返回鍵、常駐），面板的測試用 */
  url?: string;
}

const OPS = ['basic_operations'];
const ALL = ['basic_operations', 'manage_finance'];

// jsdom 沒有 ResizeObserver，而分堂 tab（#3046）的 p-tablist 在 ngAfterViewInit 就會 new 一個（同 fee-templates 的 spec）
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as never;
});

@Component({ template: '<p>別頁</p>' })
class ElsewhereComponent {}

describe('DashboardComponent（管理端，#2735 重做）', () => {
  let fixture: ComponentFixture<DashboardComponent>;
  let component: DashboardComponent;
  let nowMs: ReturnType<typeof signal<number>>;
  let campuses: ReturnType<typeof signal<{ id: string; name: string }[]>>;

  const workbenchMock = vi.fn();
  const sessionsMock = vi.fn();
  const leavesMock = vi.fn();
  const changesMock = vi.fn();
  const unbilledMock = vi.fn();
  const previewMock = vi.fn();
  const summaryMock = vi.fn();
  const checkInMock = vi.fn();
  const cancelMock = vi.fn();
  const studentDayMock = vi.fn();
  const contactMock = vi.fn();
  const retryNoticeMock = vi.fn();

  /** attendance/sessions 有三種用途，依參數分 */
  const kind = (p: { endedOnly?: boolean; classIds?: string[] }) =>
    p.endedOnly ? 'untaken' : p.classIds ? 'ensure' : 'next';
  const calls = (k: string) => sessionsMock.mock.calls.filter(([p]) => kind(p) === k);

  async function setup(o: Options = {}) {
    for (const m of [
      workbenchMock,
      sessionsMock,
      leavesMock,
      changesMock,
      unbilledMock,
      previewMock,
      summaryMock,
      checkInMock,
      cancelMock,
      studentDayMock,
      contactMock,
    ]) {
      m.mockReset();
    }
    studentDayMock.mockReturnValue(of({ data: { sessions: [] } }));
    const fail = throwError(() => new Error('boom'));

    workbenchMock.mockImplementation(({ date }: { date: string }) =>
      o.workbench === 'fail'
        ? fail
        : o.workbench === 'pending'
          ? NEVER
          : of({
              date,
              mode: o.mode ?? 'daily_checkin',
              sessions: o.sessions ?? [session({ startTime: '14:00', endTime: '15:30' })],
              rosters: [],
              expected: o.expected ?? [],
              absent: o.absent ?? [],
              arrived: o.arrived ?? [],
              onLeave: o.onLeave ?? [],
              noCardDays: o.noCardDays ?? [],
            }),
    );
    sessionsMock.mockImplementation((p: { endedOnly?: boolean; classIds?: string[] }) => {
      const k = kind(p);
      if (k === 'untaken') {
        return o.untaken === 'fail'
          ? fail
          : o.untaken === 'pending'
            ? NEVER
            : page([], o.untaken ?? 0);
      }
      if (k === 'next') {
        return o.next === 'fail'
          ? fail
          : o.next === 'pending'
            ? NEVER
            : page(o.next ? [o.next] : []);
      }
      return page([session({ eventId: 'e-new', sessionId: 's1' })]);
    });
    leavesMock.mockReturnValue(
      o.leaves === 'fail' ? fail : page(o.leaves ?? [], o.leavesTotal ?? o.leaves?.length ?? 0),
    );
    changesMock.mockReturnValue(
      o.changes === 'fail'
        ? fail
        : o.changes === 'pending'
          ? NEVER
          : of({
              data: o.changes ?? [],
              meta: {
                total: o.changes?.length ?? 0,
                page: 1,
                pageSize: 20,
                typeRows:
                  o.changeTypeRows ??
                  (o.changes ?? []).reduce<Record<string, number>>((acc, e) => {
                    acc[e.changeType] = (acc[e.changeType] ?? 0) + 1;
                    return acc;
                  }, {}),
              },
            }),
    );
    unbilledMock.mockReturnValue(o.unbilled === 'fail' ? fail : of({ data: o.unbilled ?? [] }));
    // 預設：這個月的開帳跑過了（不出那一列）
    previewMock.mockReturnValue(
      o.monthRun === 'fail' ? fail : of(o.monthRun ?? { students: 0, invoicesAlreadyOpened: 30 }),
    );
    summaryMock.mockReturnValue(
      o.overdue === 'fail'
        ? fail
        : of({
            overdue: {
              count: o.overdue?.count ?? 0,
              outstanding: o.overdue?.amount ?? 0,
            },
          }),
    );

    nowMs = signal(o.now ?? taipei('15:00'));
    campuses = signal(o.campuses ?? [{ id: 'campus-a', name: '文山' }]);
    const permissions = o.permissions ?? OPS;

    await TestBed.configureTestingModule({
      imports: [DashboardComponent],
      providers: [
        MessageService,
        provideRouter(
          [
            {
              path: 'admin/dashboard',
              component: DashboardComponent,
              data: { page: RoutesCatalog.ADMIN_DASHBOARD },
            },
            { path: '**', component: ElsewhereComponent },
          ],
          withComponentInputBinding(),
        ),
        ...(o.url ? [{ provide: RouteReuseStrategy, useExisting: TabReuseStrategy }] : []),
        {
          provide: NavigationService,
          useValue: { bottomItems: signal([{ route: '/admin/dashboard' }]) },
        },
        { provide: WorkbenchService, useValue: { today: workbenchMock } },
        {
          provide: AttendanceService,
          useValue: { sessions: sessionsMock, studentDay: studentDayMock },
        },
        { provide: LeaveService, useValue: { list: leavesMock } },
        {
          provide: SessionsService,
          useValue: { listChanges: changesMock, retryChangeNotice: retryNoticeMock },
        },
        { provide: BillingPeriodsService, useValue: { upcomingUnbilled: unbilledMock } },
        { provide: BillingRunsService, useValue: { preview: previewMock } },
        { provide: InvoicesService, useValue: { summary: summaryMock } },
        { provide: DailyCheckinsService, useValue: { checkIn: checkInMock, cancel: cancelMock } },
        { provide: ContactLogsService, useValue: { create: contactMock } },
        { provide: StudentsService, useValue: { get: vi.fn(), list: vi.fn() } },
        { provide: ReferenceDataService, useValue: { campuses, loadCampuses: () => undefined } },
        {
          provide: SystemClockService,
          useValue: {
            nowEpochMs: nowMs,
            todayTaipei: computed(() => taipeiDateString(nowMs())),
          },
        },
        {
          provide: OrgSettingsService,
          useValue: {
            status: signal('ready'),
            settings: signal({ id: 'o1', name: '晨曦文理補習班' }),
            load: vi.fn(),
          },
        },
        {
          provide: AuthService,
          useValue: {
            activeRole: () => 'admin',
            user: () => ({ id: 'u1' }),
            hasPermission: (p: string) => permissions.includes(p),
          },
        },
      ],
    }).compileComponents();

    if (o.url) {
      const harness = await RouterTestingHarness.create();
      TestBed.inject(Router).setUpLocationChangeListener();
      fixture = harness.fixture as unknown as ComponentFixture<DashboardComponent>;
      component = (await harness.navigateByUrl(o.url)) as DashboardComponent;
      fixture.detectChanges();
      return;
    }
    fixture = TestBed.createComponent(DashboardComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('page', RoutesCatalog.ADMIN_DASHBOARD);
    fixture.detectChanges();
  }

  beforeEach(() => localStorage.clear());

  const el = () => fixture.nativeElement as HTMLElement;
  const q = (id: string) => el().querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const qa = (id: string) => [...el().querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
  const text = (id: string) => q(id)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  /** tel: 連結：只跑 click handler，不讓 jsdom 去導航 */
  /** 「該到沒到」列的 ⋯（#3183）：popup-menu 走 CDK overlay，項目在 body 底下 */
  const menuItems = () => [
    ...document.querySelectorAll<HTMLButtonElement>('.cdk-overlay-container [role="menuitem"]'),
  ];
  const openMore = (i = 0) => {
    qa('call-more')[i]!.click();
    fixture.detectChanges();
    return menuItems();
  };
  const menuItem = (label: string) =>
    menuItems().find((b) => b.textContent?.trim() === label) ?? null;
  afterEach(() => document.querySelectorAll('.cdk-overlay-container').forEach((n) => n.remove()));
  const clickLink = (a: HTMLElement) => {
    a.addEventListener('click', (e) => e.preventDefault(), { once: true });
    a.click();
  };
  const page_ = () => el().textContent?.replace(/\s+/g, ' ') ?? '';
  const tick = (ms: number) => {
    nowMs.set(ms);
    fixture.detectChanges();
  };

  /** 14:00 開始的課；台北 15:00 時「上課 1 小時了」 */
  const missing = (id: string, name: string, over: Partial<WorkbenchExpectedStudent> = {}) =>
    student({ studentId: id, studentName: name, ...over });

  // ── 0 分校與模式 ─────────────────────────────────────────────────────────
  describe('0 分校與模式', () => {
    it('M3：分校清單還沒到（也沒存過）時不發任何本頁請求；清單一到才發第一輪', async () => {
      await setup({ campuses: [] });
      expect(workbenchMock).not.toHaveBeenCalled();
      expect(leavesMock).not.toHaveBeenCalled();
      campuses.set([{ id: 'campus-a', name: '文山' }]);
      fixture.detectChanges();
      expect(workbenchMock).toHaveBeenCalledTimes(1);
      expect(workbenchMock).toHaveBeenCalledWith({ date: TODAY, campusId: 'campus-a' });
    });

    it('M3：日常頁，頂欄沒有「全部分校」（#2259）', async () => {
      await setup();
      expect(TestBed.inject(CampusContextService).allowAll()).toBe(false);
    });

    it('M5：換分校，各區塊同一拍清回骨架再重讀', async () => {
      await setup({ mode: 'per_session', permissions: ALL, overdue: { count: 2, amount: 900 } });
      expect(text('headline')).not.toBe('');
      const slow = new Subject<never>();
      workbenchMock.mockReturnValue(slow);
      summaryMock.mockReturnValue(NEVER);
      campuses.set([
        { id: 'campus-a', name: '文山' },
        { id: 'campus-b', name: '景美' },
      ]);
      TestBed.inject(CampusContextService).select('campus-b');
      fixture.detectChanges();
      expect(text('headline')).toBe('');
      expect(qa('value-skeleton').length).toBeGreaterThan(0);
      expect(workbenchMock).toHaveBeenLastCalledWith({ date: TODAY, campusId: 'campus-b' });
    });
  });

  // ── A 色面句 ─────────────────────────────────────────────────────────────
  describe('A 色面', () => {
    it('A-0：workbench 還沒回來，句子是空的、主段是骨架', async () => {
      await setup({ workbench: 'pending' });
      expect(text('headline')).toBe('');
      expect(el().querySelector('[aria-label="今日作業載入中"]')).not.toBeNull();
    });

    it('A-x／D-Dx：workbench 讀不到 → 色面說沒讀到、主段給重試；不說任何「今天 N 堂課」或「沒有排課」', async () => {
      await setup({ workbench: 'fail' });
      expect(text('headline')).toBe('今天的課沒有讀到。');
      expect(page_()).not.toMatch(/今天 \d+ 堂課|今天沒有排課|現在沒有該到沒到的人|全部點完了/);
      workbenchMock.mockReturnValue(NEVER);
      (q('main-failed')!.querySelector('button') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(workbenchMock).toHaveBeenCalledTimes(2);
      expect(leavesMock).toHaveBeenCalledTimes(1);
    });

    it('AD1：日到班講人（該到／到了只算名冊，不算請假）', async () => {
      await setup({
        expected: [missing('a', '甲'), missing('b', '乙'), missing('c', '丙')],
        arrived: [
          { studentId: 'a', checkedInAt: `${TODAY}T06:00:00Z`, checkinId: 'k1' },
          { studentId: 'zzz', checkedInAt: `${TODAY}T06:00:00Z`, checkinId: 'k9' },
        ],
        onLeave: [
          {
            studentId: 'c',
            studentName: '丙',
            startDate: TODAY,
            endDate: TODAY,
            submittedByRole: 'parent',
            reason: null,
            checkedInAt: null,
          },
        ],
      });
      expect(text('headline')).toBe('今天 1 堂課，2 位該到，到了 1 位。');
    });

    it('AD1a：該到的還沒有人到', async () => {
      await setup({ expected: [missing('a', '甲')], now: taipei('13:00') });
      expect(text('headline')).toBe('今天 1 堂課，1 位該到，還沒有人到。');
    });

    it('AP2b（T7-1）：逐堂、還沒有任何一堂上完 → 不寫「上完的都點了」', async () => {
      await setup({
        mode: 'per_session',
        sessions: [session({ startTime: '14:40', endTime: '16:00', className: '國三自然 B' })],
      });
      expect(text('headline')).toBe('今天 1 堂課，14:40 國三自然 B正在上。');
    });

    it('AP1：逐堂、上完沒點', async () => {
      await setup({
        mode: 'per_session',
        sessions: [session({ startTime: '13:00', endTime: '14:30' })],
      });
      expect(text('headline')).toBe('今天 1 堂課，其中 1 堂上完了還沒點名。');
      // #2991：開場句依分校點名方式分兩種，工具列寫出來源（替身權限沒有 manage_org_settings → 只有字）
      expect(text('setting-source')).toBe('依設定：隨堂點名');
    });

    it('日到班分校：工具列「依設定：日到班」；有 manage_org_settings 才有「改設定」連到分校分頁', async () => {
      await setup({ permissions: [...OPS, 'manage_org_settings'] });
      expect(text('setting-source')).toBe('依設定：日到班 · 改設定');
      expect(q('setting-source')?.querySelector('a')?.getAttribute('href')).toBe(
        '/admin/settings/campuses',
      );
    });

    it('T1-6 UTC：台北 12-04 00:30（UTC 還是 12-03）→ 今天是 12-04，workbench 帶 date=12-04', async () => {
      await setup({ now: Date.parse('2026-12-04T00:30:00+08:00') });
      expect(workbenchMock).toHaveBeenCalledWith({ date: '2026-12-04', campusId: 'campus-a' });
      expect(text('today-label')).toBe('12 月 4 日 週五 00:30');
    });

    it('標題是機構名，分校小字用頂欄那間', async () => {
      await setup();
      expect(page_()).toContain('晨曦文理補習班');
      expect(page_()).toContain('文山');
    });

    // #3317：A6 機構名與分校小字之間只有 ml-3；多一個空白字元，分校小字就右移一格
    it('標題的機構名與分校小字之間沒有空白字元', async () => {
      await setup();
      expect(fixture.nativeElement.querySelector('h1').textContent.trim()).toBe(
        '晨曦文理補習班文山',
      );
    });
  });

  // ── B 工具列 ─────────────────────────────────────────────────────────────
  // 擁有者 12-21（#3172）：儀表板頁頂不放「登記請假」「櫃台代刷到班」——手機底部動作列整個不出、桌機工具列也沒有。
  // 用最容易長出那兩顆的條件守：日到班、有人可代刷、有 basic_operations。待處理列上的「登記請假」照留。
  describe('B 工具列', () => {
    it('手機：沒有底部動作列（page-actions）', async () => {
      await setup({ expected: [missing('a', '甲')] });
      expect(el().querySelector('app-page-actions')).toBeNull();
      expect(q('checkin-desk-dialog')).toBeNull();
    });

    it('桌機：工具列只有時刻與點名方式，沒有「登記請假」「櫃台代刷到班」；待處理列的 ⋯ 裡登記請假還在', async () => {
      await setup({ expected: [missing('a', '甲')] });
      const toolbar = q('today-label')!.parentElement!;
      expect(toolbar.textContent).not.toContain('登記請假');
      expect(toolbar.textContent).not.toContain('櫃台代刷到班');
      openMore();
      expect(menuItem('登記請假')).not.toBeNull();
    });
  });

  // ── C 待處理 ─────────────────────────────────────────────────────────────
  describe('C 待處理', () => {
    it('C1：逐堂才有，等 workbench 回來確定模式才打；名稱「未點名的課」、動作「去點名」、帶 #456 篩選', async () => {
      await setup({ mode: 'per_session', untaken: 3 });
      expect(calls('untaken')).toHaveLength(1);
      expect(calls('untaken')[0]![0]).toMatchObject({
        dateFrom: '2026-11-26',
        dateTo: TODAY,
        endedOnly: true,
        attendanceTaken: false,
        pageSize: 1,
        campusId: 'campus-a',
      });
      const row = text('todo-row');
      expect(row).toMatch(/^3\s*堂/);
      expect(row).toContain('未點名的課');
      expect(row).toContain('今天和前 7 天');
      expect(row).toContain('去點名');
    });

    // R8 補充（#3281）
    it('整間分校沒有人刷卡的日子：一校一天一列，「去補登」到那天的課；沒有財務權限也看得到', async () => {
      await setup({
        noCardDays: [
          { date: '2026-12-02', campusId: 'campus-a', campusName: '景美分校' },
          { date: '2026-12-01', campusId: 'campus-a', campusName: '景美分校' },
        ],
      });
      const rows = qa('todo-row');
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain('12/2（三） 沒有刷卡資料');
      expect(rows[0].textContent).toContain('景美分校');
      expect(rows[0].textContent).toContain('去補登');
      expect(rows[0].getAttribute('href')).toContain('dateFrom=2026-12-02&dateTo=2026-12-02');
    });

    it('C1：現在是刷卡的分校：切換前留下沒點的課照列；讀不到也說（#3493）', async () => {
      await setup({ untaken: 2 });
      expect(qa('todo-row')).toHaveLength(1);
      expect(qa('todo-row')[0].textContent).toContain('未點名的課');
      expect(qa('todo-row')[0].textContent).toContain('2');
    });

    it('C1：現在是刷卡的分校讀不到未點名數 → 列照畫，不當成沒有', async () => {
      await setup({ untaken: 'fail' });
      expect(text('todo-failed')).toContain('沒有讀到「未點名的課」的數字');
    });

    it('C1：現在是刷卡、沒有沒點的課，也沒有財務權限 → 整個待處理區塊不畫（連小標）', async () => {
      await setup();
      expect(calls('untaken')).toHaveLength(1);
      expect(q('todo')).toBeNull();
      expect(page_()).not.toContain('待處理');
    });

    /** #3073：待處理列＝標題、副行、動作三段（數字列另有數字），用空白接起來比 */
    const rowParts = (r: Element) =>
      ['[data-label]', '[data-testid="todo-sub"]', '[data-testid="todo-action"]']
        .map((sel) => r.querySelector(sel)?.textContent?.trim())
        .filter(Boolean)
        .join(' ');

    it('C3：逾期「N 張」「逾期 NT$」（＝帳務頁的其中逾期，#2735 Q5）「去看帳單」；C4 尾句只寫 0 的項目', async () => {
      await setup({ permissions: ALL, overdue: { count: 2, amount: 3000 }, unbilled: [] });
      const row = text('todo-row')!;
      expect(row).toMatch(/^2\s*張/);
      expect(row).toContain('逾期 NT$ 3,000');
      expect(row).not.toContain('未收');
      expect(row).toContain('去看帳單');
      expect(text('todo-tail')).toBeNull();
    });

    it('C4（B2）：逾期 0、待開單非 0 → 待開單一列＋尾句「沒有逾期帳單。」', async () => {
      await setup({
        permissions: ALL,
        unbilled: [
          {
            periodId: 'p1',
            name: '一月',
            startDate: '2026-12-15',
            stage: 'upcoming',
          } as UpcomingUnbilledPeriod,
        ],
      });
      expect(qa('todo-row').map(rowParts)).toEqual(['一月 12/15 起繳費，還沒開帳 去開帳單']);
      expect(text('todo-tail')).toBe('沒有逾期帳單。');
    });

    // 開帳入口搬家④：一期一列、不標數字；#3073（擁有者 12-17）期名當標題、狀態當副行、動作「去開帳單」
    it('待開單一期一列：期名當標題，還沒開始／已開始／已結束各一句副行', async () => {
      await setup({
        permissions: ALL,
        unbilled: [
          { periodId: 'a', name: '下學期', startDate: '2027-02-01', stage: 'upcoming' },
          { periodId: 'b', name: '寒假班', startDate: '2026-12-01', stage: 'started' },
          { periodId: 'c', name: '秋季', startDate: '2026-09-01', stage: 'ended' },
        ] as UpcomingUnbilledPeriod[],
      });
      const unbilledRows = qa('todo-row').filter((r) => r.textContent?.includes('還沒開帳'));
      expect(unbilledRows.map((r) => r.querySelector('[data-label]')?.textContent?.trim())).toEqual(
        ['下學期', '寒假班', '秋季'],
      );
      expect(unbilledRows.map(rowParts)).toEqual([
        '下學期 2/1 起繳費，還沒開帳 去開帳單',
        '寒假班 繳費期間已開始，還沒開帳 去開帳單',
        '秋季 已結束，還沒開帳 去開帳單',
      ]);
      expect(unbilledRows.map((r) => r.getAttribute('href'))).toEqual([
        '/admin/payments?billingRun=period&periodId=a',
        '/admin/payments?billingRun=period&periodId=b',
        '/admin/payments?billingRun=period&periodId=c',
      ]);
    });

    // 開帳入口搬家（12-07）：開帳單在帳務頁，點了開那一期
    it('待開單一列連到帳務頁 ?billingRun=period&periodId=…', async () => {
      await setup({
        permissions: ALL,
        unbilled: [
          { periodId: 'p1', name: '一月', startDate: '2026-12-15' } as UpcomingUnbilledPeriod,
        ],
      });
      expect(qa('todo-row')[0].getAttribute('href')).toBe(
        '/admin/payments?billingRun=period&periodId=p1',
      );
      // #3073（擁有者 12-17）：期名已在標題，動作收成「去開帳單」（對話框標題仍是「開〔期名〕的帳單」）
      expect(text('todo-action')).toBe('去開帳單');
    });

    // 開帳入口搬家③：同帳務頁的待辦一行；一句話、不標數字，點了到帳務頁開帳並預選這個月
    it('這個月開帳還沒跑、有要開的 → 一列「N 月／已進入繳費期間，還有帳單沒開」去開帳單', async () => {
      await setup({ permissions: ALL, monthRun: { students: 38, invoicesAlreadyOpened: 0 } });
      const month = taipeiDateString(nowMs()).slice(0, 7);
      const row = qa('todo-row').find((r) => r.textContent?.includes('繳費期間'))!;
      expect(rowParts(row)).toBe(
        `${Number(month.slice(5, 7))} 月 已進入繳費期間，還有帳單沒開 去開帳單`,
      );
      expect(row.querySelector('[data-testid="todo-value"]')).toBeNull();
      expect(row.getAttribute('href')).toBe(`/admin/payments?billingRun=month&month=${month}`);
      expect(previewMock).toHaveBeenCalledWith({ periodMonth: month }, 'campus-a');
    });

    it.each([
      ['開帳跑過', { students: 3, invoicesAlreadyOpened: 30 }],
      ['沒有要開的', { students: 0, invoicesAlreadyOpened: 0 }],
      ['讀不到', 'fail' as const],
    ])('%s → 沒有那一列（也不入尾句、不出重試）', async (_label, monthRun) => {
      await setup({ mode: 'per_session', permissions: ALL, monthRun });
      expect(text('todo')).not.toContain('繳費期間');
      expect(qa('todo-failed')).toHaveLength(0);
    });

    it('沒有財務權限 → 不查、不畫', async () => {
      await setup({ monthRun: { students: 38, invoicesAlreadyOpened: 0 } });
      expect(previewMock).not.toHaveBeenCalled();
    });

    // #3073（擁有者 12-17）：清空不整區消失，畫小圖＋一句；同頁有「今天沒有排課」大圖時退成一行字
    it('C4：全 0 → 「沒有待處理的事」＋小圖，沒有尾句', async () => {
      await setup({ mode: 'per_session', permissions: ALL });
      expect(qa('todo-row')).toHaveLength(0);
      expect(text('todo-clear')).toBe('沒有待處理的事');
      expect(q('todo-clear')!.querySelector('img')?.getAttribute('src')).toBe(
        '/illustrations/empty/all-clear-256.png',
      );
      expect(q('todo-tail')).toBeNull();
    });

    it('C4：全 0、今天沒有排課 → 一行字、不放圖（同頁只留「今天沒有排課」那張）', async () => {
      await setup({ mode: 'per_session', permissions: ALL, sessions: [] });
      expect(q('quiet-day')).not.toBeNull();
      expect(text('todo-clear')).toBe('沒有待處理的事');
      expect(q('todo-clear')!.querySelector('img')).toBeNull();
    });

    it('C5：某一項讀不到 → 那一列重試、只重打那一支；讀不到的不入尾句', async () => {
      await setup({ mode: 'per_session', permissions: ALL, overdue: 'fail' });
      expect(text('todo-failed')).toContain('沒有讀到「逾期帳單」的數字');
      expect(text('todo-tail')).not.toContain('沒有逾期帳單');
      summaryMock.mockReturnValue(of({ overdue: { count: 0, outstanding: 0 } }));
      (q('todo-failed')!.querySelector('button') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(summaryMock).toHaveBeenCalledTimes(2);
      expect(unbilledMock).toHaveBeenCalledTimes(1);
      expect(calls('untaken')).toHaveLength(1);
    });

    it('C6：讀取中是骨架，尾句不畫', async () => {
      await setup({ permissions: ALL });
      summaryMock.mockReturnValue(NEVER);
      campuses.set([
        { id: 'campus-a', name: '文山' },
        { id: 'campus-b', name: '景美' },
      ]);
      TestBed.inject(CampusContextService).select('campus-b');
      fixture.detectChanges();
      expect(qa('value-skeleton').length).toBeGreaterThan(0);
      expect(q('todo-tail')).toBeNull();
    });

    it('C1 新鮮度：今天某堂跨過結束時間就重打一次（同一分鐘不重打）', async () => {
      await setup({
        mode: 'per_session',
        sessions: [session({ startTime: '14:00', endTime: '15:30' })],
      });
      expect(calls('untaken')).toHaveLength(1);
      tick(taipei('15:20'));
      tick(taipei('15:20') + 30_000);
      expect(calls('untaken')).toHaveLength(1);
      tick(taipei('15:31'));
      expect(calls('untaken')).toHaveLength(2);
    });
  });

  // ── D 主段：日到班 ───────────────────────────────────────────────────────
  describe('D 主段（日到班）', () => {
    it('D-D1：該到沒到的 n 位，一人一列；原因字、家長電話當資料、電話圖示鈕＋⋯（#3183），⋯ 裡登記請假、櫃台代刷', async () => {
      await setup({
        expected: [
          missing('a', '甲'),
          missing('b', '乙', { firstSession: { startTime: '16:00', className: 'X' } }),
        ],
      });
      expect(el().querySelector('#dashboard-main-title')?.textContent?.trim()).toBe(
        '該到沒到的 1 位，先打給家長',
      );
      const row = qa('call-row')[0]!;
      expect(row.textContent).toContain('上課 1 小時了，還沒掃碼');
      expect(text('call-parent')?.replace(/\s+/g, ' ')).toBe('林媽媽（母親）· 0912345678');
      expect(q('call-phone')!.getAttribute('href')).toBe('tel:0912345678');
      // 列上只有兩顆：電話圖示鈕（有可讀名稱、沒有字）＋⋯；沒有字面按鈕
      const controls = [...row.querySelectorAll('a[href^="tel:"], button')].filter(
        (n) => n.getAttribute('data-testid') !== 'call-phone',
      );
      expect(controls.map((n) => n.getAttribute('data-testid'))).toEqual([
        'call-action',
        'call-more',
      ]);
      expect(q('call-action')!.getAttribute('aria-label')).toBe('打給 林媽媽（母親）');
      expect(q('call-action')!.textContent!.trim()).toBe('');
      expect(q('call-more')!.getAttribute('aria-label')).toBe('甲 的更多動作');
      expect(openMore().map((b) => b.textContent?.trim())).toEqual(['登記請假', '櫃台代刷到班']);
      expect(page_()).not.toContain('記下已聯絡');
    });

    it('時間會走：還沒到的人跨過開始時間 → 列長出來', async () => {
      await setup({
        expected: [missing('a', '甲', { firstSession: { startTime: '16:00', className: 'X' } })],
      });
      expect(qa('call-row')).toHaveLength(0);
      tick(taipei('16:05'));
      expect(qa('call-row')).toHaveLength(1);
      expect(text('call-why')).toBe('上課 5 分鐘了，還沒掃碼');
    });

    it('D-D2：代刷後列留在原處退灰「HH:mm 櫃台代刷到班」、動作收掉、h2 改「都處理好了」、status 念一次', async () => {
      await setup({ expected: [missing('a', '甲')] });
      checkInMock.mockReturnValue(
        of({ id: 'k1', studentId: 'a', checkedInAt: `${TODAY}T07:02:00Z` }),
      );
      openMore();
      menuItem('櫃台代刷到班')!.click();
      fixture.detectChanges();
      expect(checkInMock).toHaveBeenCalledWith({
        studentId: 'a',
        checkinDate: TODAY,
        campusId: 'campus-a',
      });
      expect(qa('call-row')).toHaveLength(1);
      expect(text('call-done')).toBe('15:02 櫃台代刷到班');
      expect(q('call-action')).toBeNull();
      expect(q('call-more')).toBeNull();
      expect(el().querySelector('#dashboard-main-title')?.textContent?.trim()).toBe(
        '該到沒到的都處理好了',
      );
      expect(text('announcer')).toBe('甲 15:02 櫃台代刷到班');
    });

    it('代刷的課已經不收（#3475）：跳一句提示寫誰、哪一班；沒有就不跳', async () => {
      await setup({ expected: [missing('a', '甲'), missing('b', '乙')] });
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      const session = { sessionId: 's1', className: '國二數學', attendance: 'present' };
      checkInMock.mockReturnValueOnce(
        of({
          id: 'k1',
          studentId: 'a',
          checkedInAt: `${TODAY}T07:02:00Z`,
          todaySessions: [session],
          waivedSessionIds: ['s1'],
        }),
      );
      openMore();
      menuItem('櫃台代刷到班')!.click();
      expect(add).toHaveBeenCalledTimes(1);
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ detail: '甲 國二數學這堂已經不收，帳單沒有加錢' }),
      );
    });

    // 擁有者 12-24（#3227）：刷卡只算還沒下課的課，有課下課了就要行政說他上了哪幾堂
    describe('代刷時今天已有課下課', () => {
      const lesson = (id: string, startTime: string, endTime: string, over = {}) => ({
        sessionId: id,
        startTime,
        endTime,
        className: id,
        campusId: 'campus-a',
        cancelled: false,
        attendance: null,
        existingLeave: null,
        ...over,
      });
      const start = async (sessions: object[]) => {
        await setup({ expected: [missing('a', '甲')] });
        checkInMock.mockReturnValue(
          of({ id: 'k1', studentId: 'a', checkedInAt: `${TODAY}T07:02:00Z` }),
        );
        studentDayMock.mockReturnValue(of({ data: { sessions } }));
        openMore();
        menuItem('櫃台代刷到班')!.click();
        fixture.detectChanges();
      };

      it('列出當天的課、預設全勾；取消沒上的再登記 → 只送勾的', async () => {
        await start([
          lesson('s1', '09:00', '10:00'),
          lesson('s2', '10:00', '11:00'),
          lesson('停課', '09:00', '10:00', { cancelled: true }),
          lesson('別校', '09:00', '10:00', { campusId: 'campus-b' }),
          lesson('請假', '09:00', '10:00', { existingLeave: { startDate: '', endDate: '' } }),
          lesson('已點', '09:00', '10:00', { attendance: 'absent' }),
        ]);
        // 連試聽的堂一起列（#3230）
        expect(studentDayMock).toHaveBeenCalledWith('a', TODAY, true);
        expect(checkInMock).not.toHaveBeenCalled();
        const boxes = qa('pick-session');
        expect(boxes.map((b) => b.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
          '09:00–10:00 s1',
          '10:00–11:00 s2',
        ]);
        expect(boxes.map((b) => b.querySelector('input')!.checked)).toEqual([true, true]);

        boxes[0]!.querySelector('input')!.click();
        fixture.detectChanges();
        q('pick-confirm')!.click();
        fixture.detectChanges();
        expect(checkInMock).toHaveBeenCalledWith({
          studentId: 'a',
          checkinDate: TODAY,
          campusId: 'campus-a',
          sessionIds: ['s2'],
        });
        expect(q('pick-sessions')).toBeNull();
        expect(text('call-done')).toBe('15:02 櫃台代刷到班');
      });

      it('一堂都沒勾：不能登記；按「不要」收掉、什麼都不寫', async () => {
        await start([lesson('s1', '09:00', '10:00')]);
        qa('pick-session')[0]!.querySelector('input')!.click();
        fixture.detectChanges();
        expect((q('pick-confirm') as HTMLButtonElement).disabled).toBe(true);
        q('pick-cancel')!.click();
        fixture.detectChanges();
        expect(q('pick-sessions')).toBeNull();
        expect(checkInMock).not.toHaveBeenCalled();
      });

      it('剛好在下課那一分鐘（現在 15:00）：算已下課，要勾，不直接記', async () => {
        await start([lesson('s1', '14:00', '15:00')]);
        expect(qa('pick-session')).toHaveLength(1);
        expect(checkInMock).not.toHaveBeenCalled();
      });

      it('都還沒下課：直接記，不列課', async () => {
        await start([lesson('s1', '09:00', '23:59')]);
        expect(q('pick-sessions')).toBeNull();
        expect(checkInMock).toHaveBeenCalledTimes(1);
        expect(checkInMock.mock.calls[0]![0]).not.toHaveProperty('sessionIds');
      });
    });

    it('代刷時今天的課已被記缺席 → 說清楚刷卡不會改，不標成到了（#3227）', async () => {
      await setup({ expected: [missing('a', '甲')] });
      checkInMock.mockReturnValue(
        of({
          id: 'k1',
          studentId: 'a',
          checkedInAt: `${TODAY}T07:02:00Z`,
          todaySessions: [{ attendance: 'absent' }],
        }),
      );
      openMore();
      menuItem('櫃台代刷到班')!.click();
      fixture.detectChanges();
      expect(el().textContent).toContain('甲 今天的課已經記成缺席，刷卡不會改。要更正請到點名改。');
      expect(q('call-done')).toBeNull();
    });

    it('D-D2（#3047，取代 G1 退灰）：從對話框登記請假 → 那列立刻消失，重讀 workbench 與請假', async () => {
      await setup({ expected: [missing('a', '甲'), missing('b', '乙')] });
      component['leaveCompleted']({ studentId: 'a', createdAt: `${TODAY}T07:10:00Z` });
      fixture.detectChanges();
      expect(qa('call-name').map((n) => n.textContent?.trim())).toEqual(['乙']);
      expect(text('announcer')).toBe('已登記 甲 今天請假');
      expect(workbenchMock).toHaveBeenCalledTimes(2);
      expect(leavesMock).toHaveBeenCalledTimes(2);
    });

    it('D-D3：沒有該到沒到、有人還沒到時間', async () => {
      await setup({
        expected: [missing('a', '甲', { firstSession: { startTime: '16:00', className: 'X' } })],
      });
      // #3073（擁有者 12-17）：圖＋標題＋副行
      expect(q('roster-line')!.querySelector('h2')?.textContent?.trim()).toBe(
        '現在沒有該到沒到的人',
      );
      expect(text('roster-line-sub')).toBe('課開始後還沒掃碼的學生會出現在這裡');
      expect(q('roster-line')!.querySelector('img')?.getAttribute('src')).toBe(
        '/illustrations/empty/all-arrived-256.png',
      );
    });

    it('D-D4：該到的都到了、其他請假（不在灰帶寫「不用代刷」）', async () => {
      await setup({
        expected: [missing('a', '甲'), missing('b', '乙')],
        arrived: [{ studentId: 'a', checkedInAt: `${TODAY}T06:00:00Z`, checkinId: 'k1' }],
        onLeave: [
          {
            studentId: 'b',
            studentName: '乙',
            startDate: TODAY,
            endDate: TODAY,
            submittedByRole: 'parent',
            reason: null,
            checkedInAt: null,
          },
        ],
      });
      expect(q('roster-line')!.querySelector('h2')?.textContent?.trim()).toBe(
        '今天該到的都到了，其他請假',
      );
      expect(q('roster-line-sub')).toBeNull();
      expect(q('roster-line')!.querySelector('img')).not.toBeNull();
      expect(page_()).not.toContain('不用代刷');
    });

    it('D-D7：名冊上都請假 → 主段不畫', async () => {
      await setup({
        expected: [missing('a', '甲')],
        onLeave: [
          {
            studentId: 'a',
            studentName: '甲',
            startDate: TODAY,
            endDate: TODAY,
            submittedByRole: 'parent',
            reason: null,
            checkedInAt: null,
          },
        ],
      });
      expect(el().querySelector('#dashboard-main-title')).toBeNull();
      expect(text('headline')).toBe('今天 1 堂課，名單上的 1 位都請假了。');
    });

    it('家長變體：沒留電話、沒登記家長都寫「沒有家長電話」；不畫按不動的撥號鈕，⋯ 照有（#3183）', async () => {
      await setup({
        expected: [
          missing('a', '甲', { primaryParent: { name: '甲爸', relation: '父親', phone: null } }),
          missing('b', '乙', { primaryParent: null }),
        ],
      });
      expect(qa('call-parent').map((p) => p.textContent?.trim())).toEqual([
        '沒有家長電話',
        '沒有家長電話',
      ]);
      expect(qa('call-action')).toHaveLength(0);
      expect(qa('call-phone')).toHaveLength(0);
      expect(qa('call-more')).toHaveLength(2);
    });

    it('#3046 打電話就記一筆聯絡：列尾「已聯絡 HH:mm」用回應時間，撥號鈕留著；再撥不重寫', async () => {
      await setup({ expected: [missing('a', '甲')] });
      contactMock.mockReturnValue(
        of({ data: { createdAt: `${TODAY}T07:05:00Z`, channel: 'phone' } }),
      );
      clickLink(q('call-action')!);
      fixture.detectChanges();
      expect(contactMock).toHaveBeenCalledWith({ studentId: 'a', channel: 'phone' });
      expect(text('contacted')).toBe('· 已聯絡 15:05');
      expect(text('announcer')).toBe('已記下對 甲 家長的聯絡');
      expect(q('call-action')!.getAttribute('href')).toBe('tel:0912345678');
      clickLink(q('call-action')!);
      fixture.detectChanges();
      expect(contactMock).toHaveBeenCalledTimes(1);
    });

    it('#3046 今天已聯絡過（lastContact）→ 進來就寫已聯絡，撥號不再寫', async () => {
      await setup({
        expected: [
          missing('a', '甲', { lastContact: { at: `${TODAY}T06:30:00Z`, channel: 'phone' } }),
        ],
      });
      expect(text('contacted')).toBe('· 已聯絡 14:30');
      clickLink(q('call-action')!);
      expect(contactMock).not.toHaveBeenCalled();
    });

    it('#3046 寫入還沒回來時連點撥號 → 只寫一筆', async () => {
      await setup({ expected: [missing('a', '甲')] });
      contactMock.mockReturnValue(NEVER);
      clickLink(q('call-action')!);
      clickLink(q('call-action')!);
      expect(contactMock).toHaveBeenCalledTimes(1);
    });

    it('撥號記錄失敗：紅字留在段頭、status 念同一句；再撥會重寫', async () => {
      await setup({ expected: [missing('a', '甲')] });
      contactMock.mockReturnValue(throwError(() => new Error('x')));
      clickLink(q('call-action')!);
      fixture.detectChanges();
      expect(text('board-error')).toBe('沒能記下對 甲 家長的聯絡，請再撥一次。');
      expect(text('announcer')).toBe('沒能記下對 甲 家長的聯絡，請再撥一次。');
      expect(q('contacted')).toBeNull();
      clickLink(q('call-action')!);
      expect(contactMock).toHaveBeenCalledTimes(2);
    });

    it('#3183 點號碼本身也是撥號＝記一筆聯絡（跟圖示鈕同一條路，只記一次）', async () => {
      await setup({ expected: [missing('a', '甲')] });
      contactMock.mockReturnValue(
        of({ data: { createdAt: `${TODAY}T07:05:00Z`, channel: 'phone' } }),
      );
      clickLink(q('call-phone')!);
      fixture.detectChanges();
      expect(contactMock).toHaveBeenCalledTimes(1);
      expect(text('contacted')).toBe('· 已聯絡 15:05');
      clickLink(q('call-action')!);
      expect(contactMock).toHaveBeenCalledTimes(1);
    });

    it('#3183 列上不出現橘色：沒有 accent 底色的鈕', async () => {
      await setup({ expected: [missing('a', '甲'), missing('b', '乙')] });
      for (const row of qa('call-row')) {
        expect(row.outerHTML).not.toMatch(/bg-accent/);
      }
    });

    it('#3183 ⋯ 裡點「登記請假」→ 開電話請假對話框', async () => {
      await setup({ expected: [missing('a', '甲')] });
      openMore();
      const dialog = q('phone-leave-dialog') as HTMLDialogElement;
      const showModal = vi.fn();
      Object.assign(dialog, { showModal });
      // 不 detectChanges：電話請假元件本身的資料不在這支 spec 的範圍（phone-leave.component.spec 守）
      menuItem('登記請假')!.click();
      expect(showModal).toHaveBeenCalledTimes(1);
    });

    it('權限：沒有 basic_operations → 沒有代刷、請假；有 manage_students 撥號照記聯絡', async () => {
      await setup({ permissions: ['manage_students'], expected: [missing('a', '甲')] });
      // ⋯ 裡兩項都要 basic_operations：整顆 ⋯ 不畫
      expect(q('call-more')).toBeNull();
      contactMock.mockReturnValue(
        of({ data: { createdAt: `${TODAY}T07:05:00Z`, channel: 'phone' } }),
      );
      clickLink(q('call-action')!);
      expect(contactMock).toHaveBeenCalledTimes(1);
    });

    it('權限：basic_operations、manage_students 都沒有 → 撥號照有、但不寫聯絡（#2761 審核 6–7）', async () => {
      await setup({ permissions: [], expected: [missing('a', '甲')] });
      clickLink(q('call-action')!);
      expect(contactMock).not.toHaveBeenCalled();
    });

    describe('#3046 分堂 tab', () => {
      const tabText = (id: string) => qa(id).map((t) => t.textContent?.replace(/\s+/g, '').trim());
      const names = () => qa('call-name').map((n) => n.textContent?.trim());

      it('只有一堂 → 不出 tab，列裡的堂名照舊', async () => {
        await setup({ expected: [missing('a', '甲'), missing('b', '乙')] });
        expect(qa('missing-tab')).toHaveLength(0);
        expect(qa('call-when').map((w) => w.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
          '14:00 國三數學 A',
          '14:00 國三數學 A',
        ]);
        expect(names()).toEqual(['甲', '乙']);
      });

      it('兩堂 → tab「HH:mm 班名（人數）」依開始時間、預設第一個；切換過濾', async () => {
        await setup({
          now: taipei('16:00'),
          expected: [
            missing('a', '甲', { firstSession: { startTime: '15:30', className: '英文' } }),
            missing('b', '乙', { firstSession: { startTime: '14:00', className: '數學' } }),
            missing('c', '丙', { firstSession: { startTime: '14:00', className: '數學' } }),
          ],
        });
        expect(tabText('missing-tab')).toEqual(['14:00數學（2）', '15:30英文（1）']);
        expect(names()).toEqual(['乙', '丙']);
        expect(el().querySelector('#dashboard-main-title')?.textContent?.trim()).toBe(
          '該到沒到的 3 位，先打給家長',
        );
        // 有 tab 時列裡不再印堂名（跟 tab 重複），紅字狀態行照有
        expect(qa('call-when')).toHaveLength(0);
        expect(qa('call-why')).toHaveLength(2);
        qa('missing-tab')[1]!.click();
        fixture.detectChanges();
        expect(names()).toEqual(['甲']);
      });
    });
  });

  // ── D 主段：停課、沒排課（兩種模式同形狀）──────────────────────────────
  // #3175：電話請假關的時候先退場，退完（dialog 的 close 事件）才收內容；先收的話退場第一格就空了。
  // 走元件方法、不 detectChanges：電話請假元件的資料不在這支的範圍（phone-leave.component.spec 守）
  it('#3175 電話請假先退場：退場中 phoneLeaveOpen 還在，close 事件來了才收', async () => {
    await setup({ expected: [missing('a', '甲')] });
    const cmp = fixture.componentInstance as unknown as {
      openPhoneLeave(id: string): void;
      closePhoneLeave(): void;
      phoneLeaveOpen(): boolean;
      phoneLeaveStudentId(): string | null;
    };
    const dialog = q('phone-leave-dialog') as HTMLDialogElement;
    let finish!: () => void;
    Object.assign(dialog, {
      showModal: () => dialog.setAttribute('open', ''),
      getAnimations: () => [{ finished: new Promise<void>((r) => (finish = r)) }],
      close: () => {
        dialog.removeAttribute('open');
        dialog.dispatchEvent(new Event('close'));
      },
    });
    cmp.openPhoneLeave('a');
    cmp.closePhoneLeave();
    expect(dialog.classList.contains('overlay-motion--leaving')).toBe(true);
    expect(cmp.phoneLeaveOpen()).toBe(true);
    expect(cmp.phoneLeaveStudentId()).toBe('a');
    finish();
    await vi.waitFor(() => expect(cmp.phoneLeaveOpen()).toBe(false));
    expect(cmp.phoneLeaveStudentId()).toBeNull();
  });

  describe('D-D5／D-D6', () => {
    it('D-D5：全部停課 → 「今天停的課」，列帶最後一筆停課原因、連異動頁；不寫任何通知狀態（T6）', async () => {
      await setup({
        mode: 'per_session',
        sessions: [session({ status: 'cancelled', eventId: null })],
        changes: [
          change({ id: 'n', changeType: 'cancellation', reason: '颱風停課' }),
          change({ id: 'o', changeType: 'cancellation', reason: '老師請假' }),
        ],
      });
      expect(text('headline')).toBe('今天的課停了。');
      expect(el().querySelector('#dashboard-main-title')?.textContent?.trim()).toBe('今天停的課');
      expect(text('cancelled-row')).toContain('數學 · 王老師 · 颱風停課');
      expect(q('cancelled-row')!.getAttribute('href')).toBe(
        RoutesCatalog.ADMIN_CHANGES.absolutePath,
      );
      expect(page_()).not.toContain('已通知');
    });

    // #2759：寫回了才寫「已通知 N 人（家長與學生，已讀 M）」；失敗寫「通知沒發出去」＋〔重發〕（要 manage_courses）
    it('D-D5：停課那列有寫回 → 已通知 N 人（家長與學生，已讀 M）；沒有〔重發〕', async () => {
      await setup({
        sessions: [session({ status: 'cancelled', eventId: null })],
        changes: [change({ changeType: 'cancellation', notifiedCount: 12, readCount: 5 })],
      });
      expect(text('cancelled-notice')).toBe('已通知 12 人（家長與學生，已讀 5）');
      expect(q('cancelled-notice-retry')).toBeNull();
    });

    it('D-D5：通知失敗 → 通知沒發出去＋〔重發〕；按了就地換成新的數', async () => {
      retryNoticeMock.mockReturnValue(of({ data: { notifiedCount: 12, notifyError: null } }));
      await setup({
        permissions: ['basic_operations', 'manage_courses'],
        sessions: [session({ status: 'cancelled', eventId: null })],
        changes: [change({ id: 'c9', changeType: 'cancellation', notifyError: 'boom' })],
      });
      expect(text('cancelled-notice')).toContain('通知沒發出去');
      (q('cancelled-notice-retry') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(retryNoticeMock).toHaveBeenCalledWith('c9');
      expect(text('cancelled-notice')).toBe('已通知 12 人（家長與學生，已讀 0）');
    });

    it('D-D5：通知失敗但沒有 manage_courses → 只寫通知沒發出去，不給〔重發〕', async () => {
      await setup({
        sessions: [session({ status: 'cancelled', eventId: null })],
        changes: [change({ changeType: 'cancellation', notifyError: 'boom' })],
      });
      expect(text('cancelled-notice')).toBe('通知沒發出去');
      expect(q('cancelled-notice-retry')).toBeNull();
    });

    it('D-D5：異動讀不到 → 列上不寫原因', async () => {
      await setup({ sessions: [session({ status: 'cancelled' })], changes: 'fail' });
      expect(text('cancelled-row')).toMatch(/數學 · 王老師$/);
    });

    it('D-D6：沒排課 → 插圖、不加標題、下一堂「M/D（週） HH:mm 班」', async () => {
      await setup({
        sessions: [],
        next: session({ eventDate: '2026-12-05', startTime: '10:00', className: '國二英文 B' }),
      });
      expect(calls('next')[0]![0]).toMatchObject({
        dateFrom: '2026-12-04',
        dateTo: '2026-12-17',
        statuses: ['scheduled'],
        pageSize: 1,
      });
      expect(el().querySelector('#dashboard-main-title')).toBeNull();
      expect(text('next-session')).toBe('下一堂 12/5（六） 10:00 國二英文 B。');
    });

    it('D-D6／J：兩週內沒有 → 「接下來兩週也沒有課。」＋到課程頁；讀不到 → 只畫插圖', async () => {
      await setup({ sessions: [], next: null });
      expect(text('next-session')).toBe('接下來兩週也沒有課。');
      expect(page_()).toContain('到課程頁看開課班');
      TestBed.resetTestingModule();
      await setup({ sessions: [], next: 'fail' });
      expect(q('quiet-day')).not.toBeNull();
      expect(q('next-session')).toBeNull();
    });

    it('下一堂只在今天 0 堂時打', async () => {
      await setup();
      expect(calls('next')).toHaveLength(0);
    });
  });

  // ── D 主段：逐堂 ─────────────────────────────────────────────────────────
  describe('D-P 今日課表（逐堂）', () => {
    const day = [
      session({
        sessionId: 'a',
        startTime: '13:00',
        endTime: '14:30',
        className: '甲班',
        takenAt: `${TODAY}T06:00:00Z`,
        presentCount: 7,
        enrolledCount: 8,
      }),
      session({ sessionId: 'b', startTime: '13:10', endTime: '14:40', className: '乙班' }),
      session({ sessionId: 'c', startTime: '14:40', endTime: '16:00', className: '丙班' }),
      session({ sessionId: 'd', startTime: '17:00', endTime: '18:30', className: '丁班' }),
      session({
        sessionId: 'e',
        startTime: '18:00',
        endTime: '19:30',
        className: '戊班',
        status: 'cancelled',
        eventId: null,
      }),
    ];

    it('D-P1：h2「今日課表」＋「到課表」；列狀態字；現在線在第一堂還沒開始的前面', async () => {
      await setup({ mode: 'per_session', sessions: day });
      expect(el().querySelector('#dashboard-main-title')?.textContent?.trim()).toBe('今日課表');
      expect(page_()).toContain('到課表');
      expect(qa('row-label').map((r) => r.textContent?.trim())).toEqual([
        '已點名 · 到 7／8',
        '未點名',
        '正在上',
        '還沒上',
        '已停課',
      ]);
      const items = [...el().querySelectorAll('ul li')].map((li) => li.textContent ?? '');
      const nowAt = items.findIndex((t) => t.includes('現在 15:00'));
      expect(items[nowAt + 1]).toContain('丁班');
    });

    // 計畫席 12-08 裁：已點名列直接寫「缺 N」（0 不寫）
    it('已點名有缺席 → 列寫「已點名 · 到 p／e · 缺 N」', async () => {
      await setup({
        mode: 'per_session',
        sessions: [
          day[0]!,
          { ...day[0]!, sessionId: 'z', className: '己班', presentCount: 6, absentCount: 2 },
        ],
      });
      expect(qa('row-label').map((r) => r.textContent?.trim())).toEqual([
        '已點名 · 到 7／8',
        '已點名 · 到 6／8 · 缺 2',
      ]);
    });

    // #2758：點名缺席，打給家長（用字跟日到班的「該到沒到」分開）
    describe('點名缺席（#2758）', () => {
      const absentee = (over: Partial<WorkbenchToday['absent'][number]> = {}) => ({
        studentId: 'ab-1',
        studentName: '陳小華',
        grade: 'J2',
        sessions: [{ sessionId: 'a', startTime: '13:00', className: '甲班' }],
        primaryParent: { name: '陳媽媽', relation: '母親', phone: '0933111222' },
        lastContact: null,
        ...over,
      });

      it('有人 → 標題「點名缺席的 N 位，打給家長」、列寫「點名缺席」、只有撥號；沒有代刷、請假', async () => {
        await setup({
          mode: 'per_session',
          sessions: day,
          absent: [
            absentee(),
            absentee({
              studentId: 'ab-2',
              studentName: '林小安',
              sessions: [
                { sessionId: 'a', startTime: '13:00', className: '甲班' },
                { sessionId: 'b', startTime: '13:10', className: '乙班' },
              ],
              primaryParent: null,
            }),
          ],
        });
        expect(text('absent-title')).toBe('點名缺席的 2 位，打給家長');
        const rows = qa('absent-row').map((r) => r.textContent?.replace(/\s+/g, ' ') ?? '');
        expect(rows[0]).toContain('點名缺席');
        // 兩堂 → 堂名改由分堂 tab 帶（#3046），列裡不印
        expect(qa('absent-when')).toHaveLength(0);
        expect(rows[1]).toContain('還沒登記家長');
        expect(page_()).not.toContain('該到沒到');
        expect(qa('absent-call').map((a) => a.getAttribute('href'))).toEqual(['tel:0933111222']);
        expect(page_()).not.toContain('記下已聯絡');
        expect(q('call-more')).toBeNull();
        // 今日課表照舊在下面
        expect(el().querySelector('#dashboard-main-title')?.textContent?.trim()).toBe('今日課表');
      });

      it('打電話 → 記聯絡，那列換成「已聯絡 HH:mm」、撥號留著；全聯絡過 → 「點名缺席的都聯絡過了」', async () => {
        await setup({ mode: 'per_session', sessions: day, absent: [absentee()] });
        contactMock.mockReturnValue(
          of({ data: { createdAt: `${TODAY}T07:05:00Z`, channel: 'phone' } }),
        );
        clickLink(q('absent-call')!);
        fixture.detectChanges();
        expect(contactMock).toHaveBeenCalledWith({ studentId: 'ab-1', channel: 'phone' });
        expect(text('absent-why')).toBe('已聯絡 15:05');
        expect(q('absent-call')).not.toBeNull();
        expect(text('absent-title')).toBe('點名缺席的都聯絡過了');
        clickLink(q('absent-call')!);
        expect(contactMock).toHaveBeenCalledTimes(1);
      });

      it('今天已聯絡過（lastContact）→ 進來就寫已聯絡', async () => {
        await setup({
          mode: 'per_session',
          sessions: day,
          absent: [absentee({ lastContact: { at: `${TODAY}T06:30:00Z`, channel: 'phone' } })],
        });
        expect(text('absent-why')).toBe('已聯絡 14:30');
        clickLink(q('absent-call')!);
        expect(contactMock).not.toHaveBeenCalled();
      });

      it('沒有人缺席 → 整塊不畫', async () => {
        await setup({ mode: 'per_session', sessions: day });
        expect(q('absent-today')).toBeNull();
        expect(page_()).not.toContain('點名缺席');
      });

      it('沒有 basic_operations、manage_students → 撥號照有、不寫聯絡', async () => {
        await setup({ mode: 'per_session', sessions: day, absent: [absentee()], permissions: [] });
        clickLink(q('absent-call')!);
        expect(contactMock).not.toHaveBeenCalled();
      });

      it('#3046 缺兩堂以上 → 分堂 tab，缺兩堂的人兩個 tab 都在', async () => {
        await setup({
          mode: 'per_session',
          sessions: day,
          absent: [
            absentee(),
            absentee({
              studentId: 'ab-2',
              studentName: '林小安',
              sessions: [
                { sessionId: 'a', startTime: '13:00', className: '甲班' },
                { sessionId: 'b', startTime: '13:10', className: '乙班' },
              ],
            }),
          ],
        });
        const tabs = qa('absent-tab');
        expect(tabs.map((t) => t.textContent?.replace(/\s+/g, ''))).toEqual([
          '13:00甲班（2）',
          '13:10乙班（1）',
        ]);
        const names = () => qa('absent-name').map((n) => n.textContent?.trim());
        expect(names()).toEqual(['陳小華', '林小安']);
        expect(qa('absent-when')).toHaveLength(0);
        tabs[1]!.click();
        fixture.detectChanges();
        expect(names()).toEqual(['林小安']);
      });

      it('#3046 資料亂序（晚的那堂的人排前面）→ tab 仍依開始時間、預設選中早的那堂', async () => {
        await setup({
          mode: 'per_session',
          sessions: day,
          absent: [
            absentee({
              studentId: 'ab-late',
              studentName: '晚到生',
              sessions: [{ sessionId: 'b', startTime: '13:10', className: '乙班' }],
            }),
            absentee({
              studentId: 'ab-early',
              studentName: '早到生',
              sessions: [{ sessionId: 'a', startTime: '13:00', className: '甲班' }],
            }),
          ],
        });
        expect(qa('absent-tab').map((t) => t.textContent?.replace(/\s+/g, ''))).toEqual([
          '13:00甲班（1）',
          '13:10乙班（1）',
        ]);
        expect(qa('absent-name').map((n) => n.textContent?.trim())).toEqual(['早到生']);
      });

      it('#3046 只缺一堂 → 不出 tab', async () => {
        await setup({ mode: 'per_session', sessions: day, absent: [absentee()] });
        expect(qa('absent-tab')).toHaveLength(0);
        expect(text('absent-when')).toBe('13:00 甲班');
      });
    });

    it('可及名稱帶動詞；停課列不可點', async () => {
      await setup({ mode: 'per_session', sessions: day });
      const rows = qa('spine-row');
      expect(rows[0]!.getAttribute('aria-label')).toBe('看點名：13:00 甲班，已點名 · 到 7／8');
      expect(rows[1]!.getAttribute('aria-label')).toBe('點名：13:10 乙班，未點名');
      expect(rows[4]!.tagName).toBe('SPAN');
    });

    it('現在線是清單裡正式的一項：ul 的直接子層全是 li、沒有 role=presentation（axe list）', async () => {
      await setup({
        mode: 'per_session',
        sessions: [
          session({ startTime: '14:00', endTime: '15:30' }),
          session({ sessionId: 's2', startTime: '16:00', endTime: '17:30' }),
        ],
      });
      const nowLine = q('now-line')!;
      const list = nowLine.closest('ul')!;
      expect(nowLine.parentElement!.tagName).toBe('LI');
      expect([...list.children].every((c) => c.tagName === 'LI' && !c.hasAttribute('role'))).toBe(
        true,
      );
    });

    it('沒有 basic_operations：列都不可點', async () => {
      await setup({ mode: 'per_session', sessions: day, permissions: [] });
      expect(qa('spine-row').every((r) => r.tagName === 'SPAN')).toBe(true);
    });

    it('有 eventId：直接開點名；存檔後該列就地更新並重打 C1', async () => {
      await setup({ mode: 'per_session', sessions: [day[1]!] });
      const open = vi
        .spyOn(
          component as never as { openRosterDialog: (...a: unknown[]) => Promise<void> },
          'openRosterDialog',
        )
        .mockImplementation(async (_t, onTaken) =>
          (onTaken as (t: string) => void)(`${TODAY}T07:00:00Z`),
        );
      qa('spine-row')[0]!.click();
      await Promise.resolve();
      fixture.detectChanges();
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: 'e1' }),
        expect.any(Function),
      );
      expect(text('row-label')).toContain('已點名');
      expect(calls('untaken')).toHaveLength(2);
    });

    it('點名視窗帶「行政可補登」：停權、繳費前的人才按得到「有來」（#3402）', async () => {
      await setup({ mode: 'per_session', sessions: [day[1]!] });
      const open = vi.spyOn(DialogService.prototype, 'open').mockReturnValue(null);
      const target = {
        eventId: 'e1',
        className: '數學',
        eventDate: TODAY,
        startTime: '18:00',
        endTime: '19:30',
      };
      await (
        component as never as { openRosterDialog: (t: typeof target) => Promise<void> }
      ).openRosterDialog(target);
      expect(open).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          data: expect.objectContaining({ eventId: 'e1', canMakeUp: true }),
        }),
      );
      open.mockRestore();
    });

    it('T10：eventId 為 null → 先打會補建的讀取拿 eventId 再開', async () => {
      await setup({
        mode: 'per_session',
        sessions: [session({ eventId: null, sessionId: 's1', classId: 'c9' })],
      });
      const open = vi
        .spyOn(component as never as { openRosterDialog: () => Promise<void> }, 'openRosterDialog')
        .mockResolvedValue();
      qa('spine-row')[0]!.click();
      expect(calls('ensure')[0]![0]).toMatchObject({
        dateFrom: TODAY,
        dateTo: TODAY,
        classIds: ['c9'],
        campusId: 'campus-a',
      });
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: 'e-new' }),
        expect.any(Function),
      );
    });

    it('T10：補建失敗 → 列下「沒能打開點名，請再試一次。」，不開對話框', async () => {
      await setup({ mode: 'per_session', sessions: [session({ eventId: null })] });
      sessionsMock.mockReturnValue(throwError(() => new Error('x')));
      const open = vi.spyOn(
        component as never as { openRosterDialog: () => Promise<void> },
        'openRosterDialog',
      );
      qa('spine-row')[0]!.click();
      fixture.detectChanges();
      expect(page_()).toContain('沒能打開點名，請再試一次。');
      expect(open).not.toHaveBeenCalled();
    });
  });

  // ── E 摺疊列 ─────────────────────────────────────────────────────────────
  describe('E 摺疊列', () => {
    it('E1：摘要同色面「該到 N 位，到了 M 位」；每章「到 a／b」b 不含請假', async () => {
      await setup({
        expected: [missing('a', '甲'), missing('b', '乙')],
        arrived: [{ studentId: 'a', checkedInAt: `${TODAY}T06:00:00Z`, checkinId: 'k1' }],
        onLeave: [
          {
            studentId: 'b',
            studentName: '乙',
            startDate: TODAY,
            endDate: TODAY,
            submittedByRole: 'parent',
            reason: null,
            checkedInAt: null,
          },
        ],
      });
      expect(q('coll-roster')!.querySelector('.coll__m')!.textContent!.trim()).toBe(
        '該到 1 位，到了 1 位',
      );
      expect(text('chapter-count')).toBe('到 1／1');
    });

    it('E1：請了假卻刷卡的算請假，旁邊寫幾點到班；沒刷卡的只寫請假（#3256）', async () => {
      const leave = (studentId: string, checkedInAt: string | null) => ({
        studentId,
        studentName: studentId,
        startDate: TODAY,
        endDate: TODAY,
        submittedByRole: 'parent',
        reason: null,
        checkedInAt,
      });
      await setup({
        expected: [missing('a', '甲'), missing('b', '乙')],
        arrived: [],
        onLeave: [leave('a', `${TODAY}T06:00:00Z`), leave('b', null)],
      });
      const lines = [
        ...(fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="roster-leave"]'),
      ].map((n) => n.textContent!.replace(/\s+/g, ' ').trim());
      expect(lines).toEqual(['請假 · 14:00 有到班', '請假']);
    });

    it('E1：試聽生課開始了沒人確認 → 標「試聽」、寫「未確認」，不進「該到沒到」（#3230）', async () => {
      await setup({ expected: [missing('a', '甲', { trial: true })] });
      const row = q('roster-person')!.textContent!.replace(/\s+/g, ' ').trim();
      expect(row).toBe('甲試聽未確認');
      expect(q('call-row')).toBeNull();
      expect(text('roster-line')).toContain('試聽的學生有沒有來，還沒有人確認');
    });

    it('E1：取消到班要 basic_operations；有權限時先在列上問一句', async () => {
      const opts = {
        expected: [missing('a', '甲')],
        arrived: [{ studentId: 'a', checkedInAt: `${TODAY}T06:00:00Z`, checkinId: 'k1' }],
      };
      await setup({ ...opts, permissions: [] });
      expect(q('cancel-arrival')).toBeNull();
      TestBed.resetTestingModule();
      await setup(opts);
      (q('cancel-arrival') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(text('cancel-arrival-confirm')).toContain('出勤紀錄會一起刪掉');
    });

    it('E1：沒有卡、紀錄寫出席 → 寫「到了」，沒有取消鈕（#3227）', async () => {
      await setup({
        expected: [missing('a', '甲')],
        arrived: [{ studentId: 'a', checkedInAt: null, checkinId: null }],
      });
      expect(text('arrived-at')).toBe('到了');
      expect(q('cancel-arrival')).toBeNull();
    });

    it('E1：取消到班後重讀作業台 —— 人工記的出席不會跟著卡收回（#3227）', async () => {
      await setup({
        expected: [missing('a', '甲')],
        arrived: [{ studentId: 'a', checkedInAt: `${TODAY}T06:00:00Z`, checkinId: 'k1' }],
      });
      cancelMock.mockReturnValue(of(undefined));
      (q('cancel-arrival') as HTMLButtonElement).click();
      fixture.detectChanges();
      (q('cancel-arrival-yes') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(workbenchMock).toHaveBeenCalledTimes(2);
    });

    // #3212：後端把當天的卡全部拿掉；只拿掉畫面上那一張的話，另一張還讓他列在「到了」
    it('E1：同一位學生當天兩張卡，取消到班後他不再是「到了」，別人不受影響', async () => {
      const at = (studentId: string, checkinId: string) => ({
        studentId,
        checkedInAt: `${TODAY}T06:00:00Z`,
        checkinId,
      });
      await setup({
        expected: [missing('a', '甲'), missing('b', '乙')],
        arrived: [at('a', 'k1'), at('a', 'k2'), at('b', 'k3')],
      });
      cancelMock.mockReturnValue(of(undefined));
      workbenchMock.mockReturnValue(NEVER); // 重讀還沒回來，畫面先靠本地收掉
      expect(text('chapter-count')).toBe('到 2／2');

      const cancelOfA = () =>
        el().querySelector<HTMLButtonElement>(
          '[data-testid="cancel-arrival"][aria-label="取消 甲 的到班"]',
        );
      cancelOfA()!.click();
      fixture.detectChanges();
      (q('cancel-arrival-yes') as HTMLButtonElement).click();
      fixture.detectChanges();

      expect(cancelMock).toHaveBeenCalledTimes(1);
      expect(cancelOfA()).toBeNull();
      expect(text('chapter-count')).toBe('到 1／2');
    });

    it('E1 分章：依第一堂時間排、沒有第一堂的一章排最後；現在線落在還沒開始的第一章前（#2761 審核 3–4）', async () => {
      await setup({
        sessions: [
          session({ startTime: '14:00', endTime: '15:30' }),
          session({
            sessionId: 's2',
            startTime: '16:00',
            endTime: '17:30',
            className: '國二英文 B',
          }),
        ],
        expected: [
          missing('n', '無', { firstSession: null }),
          missing('e', '戊', { firstSession: { startTime: '16:00', className: '國二英文 B' } }),
          missing('a', '甲'),
        ],
      });
      const seq = [
        ...q('coll-roster')!.querySelectorAll<HTMLElement>(
          '[data-testid="roster-chapter"], [data-testid="now-line"]',
        ),
      ].map((n) =>
        n.dataset['testid'] === 'now-line' ? 'NOW' : n.querySelector('p')!.textContent!.trim(),
      );
      expect(seq).toEqual(['14:00', 'NOW', '16:00', '未排定']);
    });

    it('E1 章內順序：該到沒到 → 到了（依到班時間）→ 還沒到 → 請假（#2761 審核 5）', async () => {
      const at = (studentId: string, hhmmUtc: string, checkinId: string) => ({
        studentId,
        checkedInAt: `${TODAY}T${hhmmUtc}:00Z`,
        checkinId,
      });
      const leaveOf = (studentId: string, studentName: string) => ({
        studentId,
        studentName,
        startDate: TODAY,
        endDate: TODAY,
        submittedByRole: 'parent' as const,
        reason: null,
        checkedInAt: null,
      });
      const at16 = { firstSession: { startTime: '16:00', className: '國二英文 B' } };
      await setup({
        sessions: [
          session({ startTime: '14:00', endTime: '15:30' }),
          session({
            sessionId: 's2',
            startTime: '16:00',
            endTime: '17:30',
            className: '國二英文 B',
          }),
        ],
        expected: [
          missing('d', '丁'),
          missing('b', '乙'),
          missing('c', '丙'),
          missing('a', '甲'),
          missing('e', '戊', at16),
          missing('h', '辛', at16),
          missing('f', '己', at16),
        ],
        arrived: [at('b', '06:10', 'k1'), at('c', '06:00', 'k2'), at('f', '06:20', 'k3')],
        onLeave: [leaveOf('d', '丁'), leaveOf('h', '辛')],
      });
      const names = qa('roster-chapter').map((c) =>
        [...c.querySelectorAll('[data-testid="roster-person"] a')].map((a) =>
          a.textContent!.trim(),
        ),
      );
      expect(names).toEqual([
        ['甲', '丙', '乙', '丁'],
        ['己', '戊', '辛'],
      ]);
    });

    it('逐堂分校沒有名冊列', async () => {
      await setup({ mode: 'per_session' });
      expect(q('coll-roster')).toBeNull();
    });

    it('E2：摘要用 meta.total；日到班時今天不在名冊上的人標「今天沒有課」', async () => {
      await setup({
        expected: [missing('a', '甲')],
        leaves: [leave(), leave({ id: 'l2', studentId: 'a', studentName: '甲' })],
        leavesTotal: 41,
      });
      expect(text('leaves-summary')).toBe('陳小美 等 2 位 · 41 筆');
      expect(qa('leave-no-class')).toHaveLength(1);
      expect(qa('leave-item')[0]!.textContent).toContain('今天沒有課');
    });

    // R5-9：今天 0 堂就是每個人都沒課 —— 逐堂分校也標，不然安靜日的色面說「今天沒有排課」、
    // 下面請假列卻照列「董語彤 · 1 筆」不解釋
    it('E2：逐堂分校今天 0 堂 → 請假的人標「今天沒有課」', async () => {
      await setup({ mode: 'per_session', sessions: [], leaves: [leave()] });
      expect(qa('leave-no-class')).toHaveLength(1);
      expect(qa('leave-item')[0]!.textContent).toContain('今天沒有課');
    });

    it('E2：逐堂分校今天有課 → 判不出誰沒課，不標', async () => {
      await setup({ mode: 'per_session', leaves: [leave()] });
      expect(qa('leave-no-class')).toHaveLength(0);
    });

    it('E2：讀不到 → 摘要「沒有讀到」、展開重試只重打請假（不寫「沒有人請假」）', async () => {
      await setup({ leaves: 'fail' });
      expect(text('leaves-summary')).toBe('沒有讀到');
      expect(page_()).not.toContain('沒有人請假');
      leavesMock.mockReturnValue(NEVER);
      (q('coll-leaves')!.querySelector('app-load-failed button') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(leavesMock).toHaveBeenCalledTimes(2);
      expect(workbenchMock).toHaveBeenCalledTimes(1);
    });

    it('E3：讀取中不畫；讀到 ≥1 則畫，摘要依種類加總；一則一列帶建立者與台北時間', async () => {
      await setup({ changes: 'pending' });
      expect(q('coll-changes')).toBeNull();
      TestBed.resetTestingModule();
      await setup({
        changes: [
          change(),
          change({
            id: 'x2',
            changeType: 'cancellation',
            sessionId: 's2',
            className: '乙班',
            reason: '颱風',
          }),
        ],
      });
      expect(text('changes-summary')).toBe('代課 1 堂、停課 1 堂');
      expect(qa('change-item')[0]!.textContent).toContain('陳主任 · 09:05');
      expect(changesMock).toHaveBeenCalledWith({
        from: TODAY,
        to: TODAY,
        campusId: 'campus-a',
        pageSize: 20,
      });
    });

    // #2962 第 7 列：清單只拿前 20 則，摘要要講整天的堂數（同一次回應的 meta.typeRows）
    it('E3：摘要用整天的堂數，不數清單這一頁', async () => {
      await setup({
        changes: [change(), change({ id: 'x2', changeType: 'cancellation', sessionId: 's2' })],
        changeTypeRows: { substitute: 3, cancellation: 25 },
      });
      expect(text('changes-summary')).toBe('代課 3 堂、停課 25 堂');
    });

    // #2976 二讀 D2：換範圍（分校）新回應未到前，不能留著上一間的堂數（single-source-numbers 第 5 條）
    it('E3：換分校、新回應還沒到：摘要不是上一間的「停課 2 堂」', async () => {
      await setup({
        changes: [change({ changeType: 'cancellation' })],
        changeTypeRows: { cancellation: 2 },
      });
      expect(text('changes-summary')).toBe('停課 2 堂');
      changesMock.mockReturnValue(NEVER);
      campuses.set([
        { id: 'campus-a', name: '文山' },
        { id: 'campus-b', name: '景美' },
      ]);
      TestBed.inject(CampusContextService).select('campus-b');
      fixture.detectChanges();
      expect(changesMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ campusId: 'campus-b' }),
      );
      expect(component['changesSummaryText']()).not.toBe('停課 2 堂');
      expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('停課 2 堂');
    });

    it('E3：0 則不畫；讀不到照畫、摘要「沒有讀到」', async () => {
      await setup({ changes: [] });
      expect(q('coll-changes')).toBeNull();
      TestBed.resetTestingModule();
      await setup({ changes: 'fail' });
      expect(text('changes-summary')).toBe('沒有讀到');
    });
  });

  // ── G 時間會走 ───────────────────────────────────────────────────────────
  describe('核心請求等齊才畫（儀表板重複渲染）', () => {
    it('workbench 先到、帳務還沒到：整頁還是骨架；400ms 到了先畫已到的，晚到的補上不重來', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await setup({ permissions: ALL, expected: [missing('a', '甲')] });
        const late = new Subject<{ overdue: { count: number; outstanding: number } }>();
        summaryMock.mockReturnValue(late);
        // 重新讀一次（換分校的路徑才會關閘）：用另一個分校
        campuses.set([
          { id: 'campus-a', name: '文山' },
          { id: 'campus-b', name: '信義' },
        ]);
        TestBed.inject(CampusContextService).select('campus-b');
        fixture.detectChanges();
        expect(text('headline')).toBe('');
        vi.advanceTimersByTime(399);
        fixture.detectChanges();
        expect(text('headline')).toBe('');
        vi.advanceTimersByTime(1);
        fixture.detectChanges();
        expect(text('headline')).not.toBe('');
        late.next({ overdue: { count: 2, outstanding: 500 } });
        fixture.detectChanges();
        expect(text('headline')).not.toBe('');
      } finally {
        vi.useRealTimers();
      }
    });

    it('逐堂模式：未點名那列串在 workbench 後面也要等；超過 400ms 才先畫、那列是骨架占位', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await setup({ mode: 'per_session', untaken: 'pending' });
        expect(text('headline')).toBe('');
        expect(qa('value-skeleton')).toHaveLength(0);
        vi.advanceTimersByTime(399);
        fixture.detectChanges();
        expect(text('headline')).toBe('');
        vi.advanceTimersByTime(1);
        fixture.detectChanges();
        expect(text('headline')).not.toBe('');
        expect(qa('value-skeleton').length).toBeGreaterThan(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('逐堂模式：未點名一回來就和色面同一刻畫出，不用等 400ms', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await setup({ mode: 'per_session', untaken: 3 });
        expect(text('headline')).not.toBe('');
        expect(qa('value-skeleton')).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('開帳預覽晚到（>400ms）：先畫時那列已是佔位，晚到原地換字、列數不變；確定沒有才收', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await setup({ permissions: ALL, overdue: { count: 2, amount: 500 } });
        const late = new Subject<{ students: number; invoicesAlreadyOpened: number }>();
        previewMock.mockReturnValue(late);
        campuses.set([
          { id: 'campus-a', name: '文山' },
          { id: 'campus-b', name: '信義' },
        ]);
        TestBed.inject(CampusContextService).select('campus-b');
        fixture.detectChanges();
        vi.advanceTimersByTime(400);
        fixture.detectChanges();
        expect(text('headline')).not.toBe('');
        const before = qa('todo-row').length + qa('todo-row-pending').length;
        expect(qa('todo-row-pending')).toHaveLength(1);
        late.next({ students: 38, invoicesAlreadyOpened: 0 });
        fixture.detectChanges();
        expect(qa('todo-row-pending')).toHaveLength(0);
        expect(qa('todo-row')).toHaveLength(before);
        expect(qa('todo-row').some((r) => r.textContent?.includes('還有帳單沒開'))).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('開帳預覽晚到、確定沒有要開：佔位收掉', async () => {
      await setup({ permissions: ALL });
      const late = new Subject<{ students: number; invoicesAlreadyOpened: number }>();
      previewMock.mockReturnValue(late);
      campuses.set([
        { id: 'campus-a', name: '文山' },
        { id: 'campus-b', name: '信義' },
      ]);
      TestBed.inject(CampusContextService).select('campus-b');
      fixture.detectChanges();
      late.next({ students: 0, invoicesAlreadyOpened: 30 });
      fixture.detectChanges();
      expect(qa('todo-row-pending')).toHaveLength(0);
      expect(qa('todo-row').some((r) => r.textContent?.includes('還有帳單沒開'))).toBe(false);
    });

    it('下一堂晚到：先有一行同高的占位，來了換掉它', async () => {
      await setup({ sessions: [], next: 'pending' });
      expect(q('next-session-slot')).not.toBeNull();
      expect(q('next-session')).toBeNull();
    });
  });

  describe('G 時間會走', () => {
    it('跨午夜：所有帶日期的請求換成新的一天，不清畫面', async () => {
      await setup({ expected: [missing('a', '甲')] });
      tick(taipei('00:01', '2026-12-04'));
      expect(workbenchMock).toHaveBeenLastCalledWith({ date: '2026-12-04', campusId: 'campus-a' });
      expect(leavesMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ coverDate: '2026-12-04' }),
      );
      expect(changesMock).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2026-12-04' }));
    });

    it('工具列時刻每分鐘走（台北時間）', async () => {
      await setup();
      expect(text('today-label')).toBe('12 月 3 日 週四 15:00');
      tick(taipei('15:01'));
      expect(text('today-label')).toBe('12 月 3 日 週四 15:01');
    });

    it('色面有掛重新整理：標題列鈕重讀今天、下拉 directive 在色面上', async () => {
      await setup({ expected: [missing('a', '甲')] });
      const before = workbenchMock.mock.calls.length;
      fixture.nativeElement.querySelector('app-page-open [data-testid="refresh"]').click();
      fixture.detectChanges();
      expect(workbenchMock.mock.calls.length).toBe(before + 1);
      expect(fixture.debugElement.query(By.directive(PullToRefreshDirective)).name).toBe(
        'app-page-open',
      );
    });

    it('開著每 30 秒自動重讀，不清回骨架；上一輪沒回完就跳過', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        await setup({ expected: [missing('a', '甲')] });
        const before = workbenchMock.mock.calls.length;
        vi.advanceTimersByTime(30_000);
        fixture.detectChanges();
        expect(workbenchMock.mock.calls.length).toBe(before + 1);
        expect(q('band-skeleton')).toBeNull();

        workbenchMock.mockReturnValue(NEVER); // 這一輪卡住
        vi.advanceTimersByTime(30_000);
        fixture.detectChanges();
        const stuck = workbenchMock.mock.calls.length;
        vi.advanceTimersByTime(30_000);
        fixture.detectChanges();
        expect(workbenchMock.mock.calls.length).toBe(stuck);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // #3192 底部列分頁常駐：離開時被收進快取、不銷毀
  describe('分頁常駐（#3192）', () => {
    it('pause：30 秒到了不重讀、頂欄不算在用分校；resume：立刻安靜重讀一次（不清回骨架）、計數拿回', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        await setup({ expected: [missing('a', '甲')] });
        const ctx = TestBed.inject(CampusContextService);
        const page = fixture.componentInstance;
        const before = workbenchMock.mock.calls.length;
        page.onTabPause();
        expect(ctx.inUse()).toBe(false);
        vi.advanceTimersByTime(90_000);
        fixture.detectChanges();
        expect(workbenchMock.mock.calls.length).toBe(before);

        page.onTabResume();
        fixture.detectChanges();
        expect(ctx.inUse()).toBe(true);
        expect(workbenchMock.mock.calls.length).toBe(before + 1);
        expect(q('band-skeleton')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('pause：回到前景（超過 5 分鐘）也不重讀', async () => {
      await setup({ expected: [missing('a', '甲')] });
      const page = fixture.componentInstance;
      const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      try {
        page.onTabPause();
        (page as unknown as { lastLoadedAt: number }).lastLoadedAt = Date.now() - 6 * 60_000;
        const before = workbenchMock.mock.calls.length;
        document.dispatchEvent(new Event('visibilitychange'));
        fixture.detectChanges();
        expect(workbenchMock.mock.calls.length).toBe(before);
      } finally {
        visible.mockRestore();
      }
    });

    // #3196 二讀：頂欄全部分校時，全域分校會隨在用的頁跳（日常頁＝第一間、報表頁＝全部）
    it('全部分校下切到報表頁（中間跑過變更偵測）：背後不清、不重讀；回來只安靜重讀一次', async () => {
      await setup({ expected: [missing('a', '甲')] });
      campuses.set([
        { id: 'campus-a', name: '文山' },
        { id: 'campus-b', name: '景美' },
      ]);
      const ctx = TestBed.inject(CampusContextService);
      ctx.select(null);
      fixture.detectChanges();
      const page = fixture.componentInstance;
      page.onTabPause();
      const report = TestBed.runInInjectionContext(() => ctx.use({ allowAll: true }));
      const before = workbenchMock.mock.calls.length;
      TestBed.tick();
      fixture.detectChanges();
      expect(ctx.id()).toBeNull();
      expect(workbenchMock.mock.calls.length).toBe(before);
      expect(text('headline')).not.toBe('');
      report.pause();
      page.onTabResume();
      TestBed.tick();
      fixture.detectChanges();
      expect(workbenchMock.mock.calls.length).toBe(before + 1);
      expect(workbenchMock).toHaveBeenLastCalledWith({ date: TODAY, campusId: 'campus-a' });
      expect(q('band-skeleton')).toBeNull();
    });
  });

  // #3154 手機減法 B（盤點表 kb/wiki/specs/sitemap/_shared/mobile-subtraction.md）：只動手機，桌機不變
  describe('手機減法（#3154）', () => {
    /** 手機寬（< 861）：所有 media query 都不成立（含減少動態） */
    const phone = () =>
      vi.stubGlobal('matchMedia', () => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
    afterEach(() => vi.unstubAllGlobals());
    const billing = {
      permissions: ALL,
      overdue: { count: 2, amount: 900 },
      unbilled: [{ periodId: 'p1', name: '寒假班', startDate: '2026-12-01', stage: 'started' }],
      monthRun: { students: 38, invoicesAlreadyOpened: 0 },
    } as Options;
    const label = (r: HTMLElement) => r.querySelector('[data-label]')?.textContent?.trim();
    /** 看得到的列：收著的清單不算 */
    const visible = () => qa('todo-row').filter((r) => !r.closest('[hidden]'));

    it('桌機：開帳提醒照列在待處理裡，照舊沒有收合', async () => {
      await setup(billing);
      expect(q('todo-toggle')).toBeNull();
      expect(visible().map(label)).toEqual(['寒假班', expect.stringMatching(/ 月$/), '逾期帳單']);
    });

    it('手機 2 項以上：收成一行，逾期金額排最前面；展開才看到全部（含開帳提醒，沒有第二層）', async () => {
      phone();
      await setup({ ...billing, mode: 'per_session', untaken: 3 });
      expect(text('todo-toggle')).toMatch(
        /^待處理 4 項 ?逾期 NT\$ 900、未點名 3 堂、寒假班 還沒開帳單、.+月 還有帳單沒開$/,
      );
      expect(q('todo-toggle')!.getAttribute('aria-expanded')).toBe('false');
      expect(visible()).toHaveLength(0);
      q('todo-toggle')!.click();
      fixture.detectChanges();
      expect(q('todo-toggle')!.getAttribute('aria-expanded')).toBe('true');
      expect(text('todo-toggle')).toBe('待處理 4 項');
      expect(visible().map(label)).toEqual([
        '逾期帳單',
        '未點名的課',
        '寒假班',
        expect.stringMatching(/ 月$/),
      ]);
    });

    it('手機：今天展開過就記得（重新進來還是開的）；隔天回到收著；存不了也不壞', async () => {
      phone();
      await setup(billing);
      q('todo-toggle')!.click();
      TestBed.resetTestingModule();
      await setup(billing);
      expect(q('todo-toggle')!.getAttribute('aria-expanded')).toBe('true');
      tick(taipei('09:00', '2026-12-04'));
      expect(q('todo-toggle')!.getAttribute('aria-expanded')).toBe('false');
      const broken = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('quota');
      });
      try {
        q('todo-toggle')!.click();
        fixture.detectChanges();
        expect(q('todo-toggle')!.getAttribute('aria-expanded')).toBe('true');
      } finally {
        broken.mockRestore();
      }
    });

    it('手機 1 項：整句寫出來，點了直接到那一頁', async () => {
      phone();
      await setup({ permissions: ALL, overdue: { count: 3, amount: 19200 } });
      expect(text('todo-only')).toBe('逾期帳單 3 張 · NT$ 19,200');
      expect(q('todo-only')!.getAttribute('href')).toBe(
        `${RoutesCatalog.ADMIN_PAYMENTS.absolutePath}?due=overdue`,
      );
      expect(q('todo-toggle')).toBeNull();
    });

    it('手機 0 項：一行灰字，不是待辦', async () => {
      phone();
      await setup({ permissions: ALL });
      expect(text('todo-clear')).toBe('沒有待處理的事');
      expect(q('todo-toggle')).toBeNull();
      expect(q('todo-only')).toBeNull();
    });

    it('手機：讀不到的直接看得到、可以重試，不收進去；其餘照項數', async () => {
      phone();
      await setup({ ...billing, overdue: 'fail' });
      expect(text('todo-failed')).toContain('沒有讀到「逾期帳單」的數字');
      expect(q('todo-failed')!.closest('[hidden]')).toBeNull();
      expect(text('todo-toggle')).toContain('待處理 2 項');
      TestBed.resetTestingModule();
      await setup({ permissions: ALL, overdue: 'fail' });
      expect(text('todo-clear')).toBe('其他沒有待處理的事');
    });

    it('手機：還沒回來時先留一行，不先說沒有', async () => {
      phone();
      await setup({ permissions: ALL, workbench: 'pending' });
      expect(q('todo-pending')).not.toBeNull();
      expect(q('todo-clear')).toBeNull();
    });

    it('灰帶「依設定」：手機預設收起、點「依設定」原地換成完整那句（焦點移過去）；桌機照列（切換鈕只在手機）', async () => {
      await setup({ permissions: [...OPS, 'manage_org_settings'] });
      const toggle = q('setting-source-toggle') as HTMLButtonElement;
      expect(toggle.classList).toContain('wide:hidden');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      // 收起＝只在手機藏（桌機 wide 以上照常顯示）
      expect(q('setting-source')!.classList).toContain('max-wide:hidden');
      expect(q('setting-source')!.classList).not.toContain('hidden');
      toggle.click();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(q('setting-source-toggle')).toBeNull();
      expect(q('setting-source')!.classList).not.toContain('max-wide:hidden');
      expect(document.activeElement).toBe(q('setting-source'));
      expect(text('setting-source')).toBe('依設定：日到班 · 改設定');
    });

    it('倒數藥丸：管理端手機不放（只在手機藏，桌機照常在色面上）', async () => {
      await setup();
      const pill = el().querySelector('app-page-open app-live-refresh-button')!;
      expect(pill.classList).toContain('max-wide:hidden');
      expect(pill.classList).not.toContain('hidden');
    });
  });

  // 手機不用分頁（擁有者 12-30「我比較喜歡丙」）：沒到的直接列，名冊、請假、異動是入口，點開成面板；桌機不變
  describe('手機入口與面板（#3670）', () => {
    const URL_ = '/admin/dashboard';
    let main: HTMLElement;
    beforeEach(() => {
      vi.stubGlobal('matchMedia', () => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      // jsdom 的 dialog 沒有 showModal／close
      Object.assign(HTMLDialogElement.prototype, {
        showModal(this: HTMLDialogElement) {
          this.setAttribute('open', '');
        },
        close(this: HTMLDialogElement) {
          if (!this.hasAttribute('open')) return;
          this.removeAttribute('open');
          this.dispatchEvent(new Event('close'));
        },
      });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      main?.remove();
      for (const k of ['showModal', 'close'])
        Reflect.deleteProperty(HTMLDialogElement.prototype, k);
    });

    /** 走真的路由，放在殼的捲動區裡 */
    const open = async (o: Options, url = URL_) => {
      await setup({ ...o, url });
      main = document.createElement('main');
      document.body.append(main);
      main.append(el());
      await settle();
    };
    const settle = async () => {
      await new Promise((r) => setTimeout(r));
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const url = () => TestBed.inject(Location).path();
    const back = async () => {
      TestBed.inject(Location).back();
      await settle();
    };
    const visit = async (to: string) => {
      await TestBed.inject(Router).navigateByUrl(to);
      await settle();
    };
    const entries = () =>
      qa('phone-main').flatMap((m) => [...m.querySelectorAll<HTMLButtonElement>('[data-panel]')]);
    const labels = () => entries().map((t) => t.textContent!.replace(/\s+/g, ' ').trim());
    const dialog = () => q('phone-panel') as HTMLDialogElement;
    const isOpen = () => dialog().hasAttribute('open');
    const go = async (key: string) => {
      const b = entries().find((t) => t.dataset['panel'] === key)!;
      b.focus();
      b.click();
      await settle();
    };
    const closeButton = () => dialog().querySelector<HTMLButtonElement>('[aria-label="關閉"]')!;
    const groups = () =>
      qa('session-group').map((g) => [
        g.getAttribute('aria-label'),
        [...g.querySelectorAll('[data-testid="call-name"], [data-testid="absent-name"]')].map((n) =>
          n.textContent?.trim(),
        ),
      ]);
    /** 換一份 workbench 再安靜重讀（同 30 秒那條） */
    const reread = (patch: Partial<WorkbenchToday> | 'fail') => {
      if (patch === 'fail') workbenchMock.mockReturnValue(throwError(() => new Error('boom')));
      else {
        const now = (component as unknown as { board: () => WorkbenchToday }).board();
        workbenchMock.mockReturnValue(of({ ...now, ...patch }));
      }
      (
        component as unknown as { pageRefresh: { update(f: (n: number) => number): void } }
      ).pageRefresh.update((n) => n + 1);
      fixture.detectChanges();
      fixture.detectChanges();
    };
    const at = (startTime: string, className: string) => ({
      firstSession: { startTime, className },
    });
    const daily: Options = {
      now: taipei('16:00'),
      expected: [
        missing('a', '甲', at('15:30', '英文')),
        missing('b', '乙', at('14:00', '數學')),
        missing('c', '丙', at('14:00', '數學')),
        missing('d', '丁', at('19:00', '自然')),
        missing('e', '戊', at('19:00', '自然')),
        missing('f', '己', at('14:00', '數學')),
      ],
      arrived: [{ studentId: 'c', checkedInAt: `${TODAY}T06:00:00Z`, checkinId: 'k1' }],
      onLeave: [{ studentId: 'f', checkedInAt: null }] as unknown as WorkbenchToday['onLeave'],
      leaves: [leave()],
      leavesTotal: 3,
    };
    const absentee = (id: string, name: string, ...list: [string, string][]) => ({
      studentId: id,
      studentName: name,
      grade: 'J2',
      sessions: list.map(([startTime, className]) => ({
        sessionId: startTime,
        startTime,
        className,
      })),
      primaryParent: { name: '陳媽媽', relation: '母親', phone: '0933111222' },
      lastContact: null,
    });
    const perSession: Options = {
      mode: 'per_session',
      now: taipei('18:00'),
      sessions: [
        session({ sessionId: '1', startTime: '13:00', endTime: '14:00', takenAt: 'x' }),
        session({ sessionId: '2', startTime: '14:00', endTime: '15:00' }),
        session({ sessionId: '3', startTime: '20:00', endTime: '21:00' }),
      ],
      absent: [
        absentee('y', '小乙', ['14:00', '乙班'], ['13:00', '甲班']),
        absentee('x', '小甲', ['14:00', '乙班']),
      ],
    };

    it('桌機：沒有入口，照舊是主段＋摺疊列；網址帶了面板也不開、把參數拿掉', async () => {
      vi.stubGlobal('matchMedia', () => ({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      await open(daily, `${URL_}?panel=leaves`);
      expect(entries()).toHaveLength(0);
      expect(q('coll-roster')).not.toBeNull();
      expect(isOpen()).toBe(false);
      expect(url()).toBe(URL_);
    });

    it('日到班：沒到的直接列在頁面上，三個入口帶數字、0 照留；沒有分頁、沒有摺疊列', async () => {
      await open(daily);
      expect(labels()).toEqual(['名冊 6', '請假 3', '異動 0']);
      expect(el().querySelectorAll('[data-testid="phone-main"] [role="tab"]')).toHaveLength(0);
      expect(q('coll-leaves')).toBeNull();
      expect(text('missing-title')).toBe('沒到的 2 位，打給家長');
      expect(groups()).toEqual([
        ['14:00 數學', ['乙']],
        ['15:30 英文', ['甲']],
      ]);
      expect(text('missing-lead')).toBe(
        '上課了還沒掃碼的學生，先打給家長。 另外 2 位的課還沒開始。',
      );
    });

    // jsdom 沒有版面：這條由 class 決定，量測（320 寬、字放大 2 倍）在 PR 說明
    it('入口固定一排、等寬：外層不折行；每顆裡面只露一行，放不下的往下掉、看不到', async () => {
      await open(daily);
      const row = entries()[0]!.parentElement!;
      expect(row.className).not.toMatch(/flex-wrap|overflow-x/);
      for (const b of entries()) {
        expect(b.classList).toContain('flex-[1_1_0]');
        expect(b.classList).toContain('min-w-0');
        expect([...b.firstElementChild!.classList]).toEqual(
          expect.arrayContaining(['h-[1lh]', 'flex-wrap', 'overflow-hidden']),
        );
      }
    });

    it('組照上課時間排：名單第一位是較晚那堂的人，較早那堂仍在前面', async () => {
      await open({
        ...daily,
        expected: [
          missing('a', '甲', at('15:30', '英文')),
          missing('b', '乙', at('14:00', '數學')),
        ],
        arrived: [],
        onLeave: [],
      });
      expect(groups().map(([label]) => label)).toEqual(['14:00 數學', '15:30 英文']);
    });

    it('處理過的留在原處，標題只數還沒處理的', async () => {
      await open(daily);
      checkInMock.mockReturnValue(
        of({ id: 'k2', studentId: 'b', checkedInAt: `${TODAY}T08:00:00Z`, todaySessions: [] }),
      );
      openMore(0);
      menuItem('櫃台代刷到班')!.click();
      fixture.detectChanges();
      expect(text('missing-title')).toBe('沒到的 1 位，打給家長');
      expect(groups()[0]).toEqual(['14:00 數學', ['乙']]);
    });

    it('都到了：入口還在，寫一行好消息和另外幾位的課還沒開始', async () => {
      await open({ ...daily, now: taipei('13:00'), arrived: [], onLeave: [] });
      expect(entries()).toHaveLength(3);
      expect(q('missing-title')).toBeNull();
      expect(text('roster-line')).toContain('現在沒有人沒到');
      expect(text('roster-line')).toContain('另外 6 位的課還沒開始，開始後還沒掃碼的會出現在這裡');
    });

    it('隨堂點名：沒有名冊，只有兩個入口；今天幾堂沒點名、缺席、課表直接在頁面上；缺兩堂只列一次', async () => {
      await open(perSession);
      expect(labels()).toEqual(['請假 0', '異動 0']);
      expect(text('untaken-line')).toBe('今天 1 堂沒點名');
      expect(groups()).toEqual([
        ['13:00 甲班', ['小乙']],
        ['14:00 乙班', ['小甲']],
      ]);
      expect(qa('absent-also').map((n) => n.textContent?.trim())).toEqual([
        '另一堂也缺席：14:00 乙班',
      ]);
      expect(text('absent-title')).toBe('點名缺席的 2 位，打給家長');
      expect(qa('spine-row')).toHaveLength(3);
    });

    it('點入口開面板、寫進網址：名冊、請假、異動各自一份，標題帶數字', async () => {
      await open({ ...daily, changes: [change()], changeTypeRows: { substitute: 2 } });
      await go('roster');
      expect(isOpen()).toBe(true);
      expect(url()).toBe(`${URL_}?panel=roster`);
      expect(dialog().querySelector('h2')!.textContent).toBe('名冊 6 位');
      expect(text('roster-lead')).toBe('該到 5 位，請假 1 位');
      expect(qa('roster-person')).toHaveLength(6);
      await back();
      await go('leaves');
      expect(dialog().querySelectorAll('[data-testid="leave-item"]')).toHaveLength(1);
      await back();
      await go('changes');
      expect(dialog().querySelectorAll('[data-testid="change-item"]')).toHaveLength(1);
      await back();
      expect(dialog().textContent!.trim()).toBe('');
    });

    it('異動 0：點進去說今天沒有', async () => {
      await open(daily);
      await go('changes');
      expect(text('phone-panel')).toContain('今天沒有課務異動');
    });

    // ① 面板蓋住名單時不算看過
    it('①面板開著時多一位沒到：面板最下面寫「剛多 1 位沒到」，按了回到名單；看過就沒有', async () => {
      await open(daily);
      const scrolled = vi.fn();
      q('phone-list')!.scrollIntoView = scrolled;
      await go('leaves');
      expect(q('panel-new')).toBeNull();
      reread({ arrived: [] });
      expect(isOpen()).toBe(true);
      expect(text('panel-new')).toBe('剛多 1 位沒到 回去看');
      // 在底部列、不在內容上面：不會把名單往下推
      expect(q('panel-new')!.closest('.form-dialog__footer')).not.toBeNull();
      q('panel-new')!.click();
      await settle();
      expect(isOpen()).toBe(false);
      expect(url()).toBe(URL_);
      expect(scrolled).toHaveBeenCalled();
      await go('roster');
      expect(q('panel-new')).toBeNull();
    });

    it('①名單看得到時多一位：不用提醒，之後開面板也不會冒出來', async () => {
      await open(daily);
      reread({ arrived: [] });
      await go('leaves');
      expect(q('panel-new')).toBeNull();
    });

    it('①隨堂點名開著請假時多一位缺席：寫「剛多 1 位缺席」；用 ✕ 關不會捲去名單', async () => {
      await open(perSession);
      const scrolled = vi.fn();
      q('phone-list')!.scrollIntoView = scrolled;
      await go('leaves');
      reread({ absent: [...perSession.absent!, absentee('z', '小丙', ['14:00', '乙班'])] });
      expect(text('panel-new')).toBe('剛多 1 位缺席 回去看');
      closeButton().click();
      await settle();
      expect(scrolled).not.toHaveBeenCalled();
    });

    it('①直接用網址開面板：第一次讀到的那批不算「剛多」', async () => {
      await open(daily, `${URL_}?panel=leaves`);
      expect(isOpen()).toBe(true);
      expect(q('panel-new')).toBeNull();
      reread({ arrived: [] });
      expect(text('panel-new')).toBe('剛多 1 位沒到 回去看');
    });

    // ② 返回鍵先關面板
    it.each([
      ['返回鍵', () => TestBed.inject(Location).back()],
      ['✕', () => closeButton().click()],
      ['✕ 連按兩下', () => (closeButton().click(), closeButton().click())],
      ['Esc', () => dialog().dispatchEvent(new Event('cancel', { cancelable: true }))],
    ])('②從入口打開後用%s關：回到儀表板，不多退一頁；再返回才離開', async (_name, close) => {
      await open(daily, '/before');
      await visit(URL_);
      component = fixture.debugElement.query(By.directive(DashboardComponent)).componentInstance;
      await go('roster');
      close();
      await settle();
      await settle();
      expect(isOpen()).toBe(false);
      expect(url()).toBe(URL_);
      await back();
      expect(url()).toBe('/before');
    });

    // 真的瀏覽器退一步是晚一拍才發生的：這段空檔再按，不能再退一次（會離開儀表板）
    it('②退一步還沒發生時又按 ✕、又按 Esc：只退一次', async () => {
      await open(daily, '/before');
      await visit(URL_);
      component = fixture.debugElement.query(By.directive(DashboardComponent)).componentInstance;
      await go('roster');
      const location = TestBed.inject(Location);
      const real = location.back.bind(location);
      const spy = vi.spyOn(location, 'back').mockImplementation(() => void setTimeout(real));
      closeButton().click();
      closeButton().click();
      dialog().dispatchEvent(new Event('cancel', { cancelable: true }));
      expect(spy).toHaveBeenCalledTimes(1);
      await settle();
      await settle();
      expect([isOpen(), url()]).toEqual([false, URL_]);
    });

    it('②Esc 不讓瀏覽器自己關（自己關的話網址會留著面板）', async () => {
      await open(daily);
      await go('roster');
      const esc = new Event('cancel', { cancelable: true });
      dialog().dispatchEvent(esc);
      expect(esc.defaultPrevented).toBe(true);
    });

    it('②瀏覽器硬是自己關了（連按 Esc 攔不住）：網址的參數補拿掉', async () => {
      await open(daily);
      await go('roster');
      dialog().close();
      await settle();
      expect(url()).toBe(URL_);
      expect(isOpen()).toBe(false);
    });

    it('②直接用網址開的面板，關掉是原地拿掉參數：再返回不會又打開', async () => {
      await open(daily, '/before');
      await visit(`${URL_}?panel=roster`);
      expect(isOpen()).toBe(true);
      closeButton().click();
      await settle();
      expect(url()).toBe(URL_);
      await back();
      expect(url()).toBe('/before');
    });

    it.each([
      ['不認得的值', daily, 'nope'],
      ['隨堂點名沒有名冊', perSession, 'roster'],
      ['今天沒課', { sessions: [] } as Options, 'leaves'],
    ])('②網址上的面板這裡沒有（%s）：當作沒有，參數拿掉', async (_name, o, key) => {
      await open(o, `${URL_}?panel=${key}`);
      expect(isOpen()).toBe(false);
      expect(url()).toBe(URL_);
    });

    it('②還在讀：先不動網址，讀到了才開', async () => {
      await setup({ ...daily, workbench: 'pending', url: `${URL_}?panel=leaves` });
      expect(isOpen()).toBe(false);
      expect(url()).toBe(`${URL_}?panel=leaves`);
    });

    // ③ 離開再返回
    it('③在名冊點學生離開再返回：名冊還開著、停在原本捲到的地方', async () => {
      await open(daily);
      await go('roster');
      const dialog_ = dialog();
      dialog_.scrollTop = 420;
      dialog().dispatchEvent(new Event('scroll'));
      qa('roster-person')[0]!.querySelector('a')!.click();
      await settle();
      component.onTabPause();
      expect(url()).toContain('/admin/students/');
      expect(q('phone-panel')).toBeNull();
      dialog_.scrollTop = 0;
      await back();
      component.onTabResume();
      await settle();
      expect(url()).toBe(`${URL_}?panel=roster`);
      expect(fixture.debugElement.query(By.directive(DashboardComponent)).componentInstance).toBe(
        component,
      );
      expect(isOpen()).toBe(true);
      expect(qa('roster-person')).toHaveLength(6);
      expect(dialog().scrollTop).toBe(420);
      // 還是從入口開的那筆：關掉退回儀表板，不是退回學生頁
      closeButton().click();
      await settle();
      expect(url()).toBe(URL_);
    });

    it('③離開再回來重新打開（原生面板離開文件就不在最上層了）', async () => {
      await open(daily);
      await go('roster');
      const shown = vi.spyOn(HTMLDialogElement.prototype, 'showModal');
      await visit('/admin/students/a');
      component.onTabPause();
      await back();
      component.onTabResume();
      await settle();
      expect(shown).toHaveBeenCalledTimes(1);
      shown.mockRestore();
    });

    it('③離開後按底部列回來（網址沒有面板）：面板不在，名單看得到', async () => {
      await open(daily);
      await go('roster');
      await visit('/admin/students/a');
      component.onTabPause();
      // 同殼：一接回就呼叫 onTabResume，早於畫面更新
      const sub = TestBed.inject(Router).events.subscribe((e) => {
        if (e instanceof NavigationEnd) component.onTabResume();
      });
      await visit(URL_);
      sub.unsubscribe();
      expect([isOpen(), url()]).toEqual([false, URL_]);
      expect(dialog().textContent!.trim()).toBe('');
      await go('leaves');
      expect(isOpen()).toBe(true);
    });

    // ④ 自動更新
    it('④自動更新：面板不關、不重開、不回頂端', async () => {
      await open(daily);
      await go('roster');
      dialog().scrollTop = 300;
      const shown = vi.spyOn(HTMLDialogElement.prototype, 'showModal');
      reread({ arrived: [] });
      await settle();
      expect(isOpen()).toBe(true);
      expect(dialog().scrollTop).toBe(300);
      expect(shown).not.toHaveBeenCalled();
      shown.mockRestore();
    });

    it('④正在確認「取消到班」：那一列不消失、不換人；按「不要」才換成新的', async () => {
      await open(daily);
      await go('roster');
      const names = () => qa('roster-person').map((p) => p.querySelector('a')!.textContent!.trim());
      const before = names();
      q('cancel-arrival')!.click();
      fixture.detectChanges();
      expect(text('cancel-arrival-confirm')).toContain('取消 丙');
      reread({
        expected: [missing('n', '新來的', at('13:00', '國文')), ...daily.expected!.slice(3)],
        arrived: [],
      });
      expect(names()).toEqual(before);
      expect(text('cancel-arrival-confirm')).toContain('取消 丙');
      reread('fail');
      expect(names()).toEqual(before);
      q('cancel-arrival-no')!.click();
      fixture.detectChanges();
      expect(q('cancel-arrival-confirm')).toBeNull();
      expect(text('phone-panel')).toContain('沒有讀到今天的課');
    });

    it('④確認到一半關掉面板：下次打開不會還停在確認、名冊是新的', async () => {
      await open(daily);
      await go('roster');
      q('cancel-arrival')!.click();
      fixture.detectChanges();
      closeButton().click();
      await settle();
      reread({ arrived: [] });
      await go('roster');
      expect(q('cancel-arrival-confirm')).toBeNull();
      expect(q('cancel-arrival')).toBeNull();
    });

    // ⑤ 關掉之後
    it('⑤關面板：儀表板停在原本捲到的地方，焦點回到剛才點的入口', async () => {
      await open(daily);
      main.scrollTop = 260;
      await go('leaves');
      main.scrollTop = 0;
      closeButton().click();
      await settle();
      expect(main.scrollTop).toBe(260);
      expect((document.activeElement as HTMLElement).dataset['panel']).toBe('leaves');
    });

    // ⑥ 讀不到、讀取中
    it('⑥讀不到：入口寫「－」，點進去可以重試；名單照常', async () => {
      await open({ ...daily, leaves: 'fail', changes: 'fail' });
      expect(labels()).toEqual(['名冊 6', '請假－沒有讀到', '異動－沒有讀到']);
      expect(groups()).toHaveLength(2);
      await go('leaves');
      expect(text('phone-panel')).toContain('沒有讀到今天的請假');
      leavesMock.mockReturnValue(page([leave()], 1));
      [...dialog().querySelectorAll('button')]
        .find((b) => b.textContent!.includes('重試'))!
        .click();
      fixture.detectChanges();
      expect(labels()[1]).toBe('請假 1');
      expect(isOpen()).toBe(true);
    });

    it('⑥讀到過之後今天的課讀不到：名冊寫「－」、頁面上給重試；重試成功就回來', async () => {
      await open(daily);
      reread('fail');
      expect(labels()[0]).toBe('名冊－沒有讀到');
      expect(text('phone-list')).toContain('沒有讀到今天的課');
      workbenchMock.mockReturnValue(of({ ...emptyBoard, expected: daily.expected! }));
      [...q('phone-list')!.querySelectorAll('button')]
        .find((b) => b.textContent!.includes('重試'))!
        .click();
      fixture.detectChanges();
      expect(labels()[0]).toBe('名冊 6');
    });
    const emptyBoard: WorkbenchToday = {
      date: TODAY,
      mode: 'daily_checkin',
      sessions: [session({ startTime: '14:00', endTime: '15:30' })],
      rosters: [],
      expected: [],
      absent: [],
      arrived: [],
      onLeave: [],
      noCardDays: [],
    } as unknown as WorkbenchToday;

    it('⑥讀取中：入口先在，數字先留位子', async () => {
      await open({ ...daily, changes: 'pending' });
      expect(entries()).toHaveLength(3);
      expect(entries()[2]!.querySelector('[aria-label="載入中"]')).not.toBeNull();
    });

    it('換分校、隔天、換了點名方式：面板關掉、參數拿掉', async () => {
      await open(daily);
      await go('leaves');
      campuses.set([
        { id: 'campus-a', name: '文山' },
        { id: 'campus-b', name: '景美' },
      ]);
      TestBed.inject(CampusContextService).select('campus-b');
      await settle();
      await settle();
      expect([isOpen(), url()]).toEqual([false, URL_]);
      await go('leaves');
      nowMs.set(taipei('09:00', '2026-12-04'));
      await settle();
      await settle();
      expect([isOpen(), url()]).toEqual([false, URL_]);
      await go('leaves');
      reread({ mode: 'per_session' });
      await settle();
      expect([isOpen(), url()]).toEqual([false, URL_]);
    });

    it('第一次就讀不到（不知道是哪種點名）、沒課、整天停課：不放入口，照現在的畫面', async () => {
      await setup({ workbench: 'fail' });
      expect(entries()).toHaveLength(0);
      expect(q('main-failed')).not.toBeNull();
      expect(q('coll-leaves')).not.toBeNull();
      TestBed.resetTestingModule();
      await setup({ sessions: [] });
      expect(entries()).toHaveLength(0);
      expect(q('quiet-day')).not.toBeNull();
      expect(q('coll-leaves')).not.toBeNull();
      TestBed.resetTestingModule();
      await setup({ sessions: [session({ status: 'cancelled' })] });
      expect(entries()).toHaveLength(0);
      expect(q('cancelled-today')).not.toBeNull();
    });

    it('還在讀：只有骨架，不先畫摺疊列再換成入口', async () => {
      await setup({ workbench: 'pending' });
      expect(entries()).toHaveLength(0);
      expect(q('coll-leaves')).toBeNull();
    });
  });
});
