import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { addDays, endOfWeek, format, parseISO, startOfWeek } from 'date-fns';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NEVER, of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { AttendanceService } from '@core/attendance.service';
import { ContactBookService } from '@core/contact-book.service';
import { AcademyExamsService } from '@core/academy-exams.service';
import { SessionsService } from '@core/sessions.service';
import { OrgSettingsService } from '@core/org-settings.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { SystemClockService } from '@core/system-clock.service';

import { DialogService } from 'primeng/dynamicdialog';

import { SchedulePage } from './schedule.page';
import { ArrivalRosterSheetComponent } from './arrival-roster-sheet/arrival-roster-sheet.component';

/**
 * 假「現在」：2027-03-05（週五）台北 12:00。**刻意跟真實今天不同** —— 元件改回 `new Date()`
 * 就會在這支 spec 全紅，而不是剛好在跑測試的那天碰巧綠。週一 03-01、週日 03-07、明天 03-06。
 */
const FAKE_TODAY = '2027-03-05';
const FAKE_NOW_MS = Date.parse('2027-03-05T04:00:00Z');
const MONDAY_THIS_WEEK = '2027-03-01';

const ORG = {
  id: 'org-1',
  name: 'Clessia Demo',
  attendanceMode: 'per_session' as const,
  attendanceResponsible: 'admin' as const,
  attendanceRetroactiveDays: 0,
};

describe('SchedulePage', () => {
  let component: SchedulePage;
  let fixture: ComponentFixture<SchedulePage>;
  let sessionsSpy: ReturnType<typeof vi.fn>;
  let missingSummarySpy: ReturnType<typeof vi.fn>;
  let examListSpy: ReturnType<typeof vi.fn>;

  async function setup(
    options: {
      missingSummaryFails?: boolean;
      changes?: unknown[];
      changesFail?: boolean;
      sessionsFails?: boolean;
      sessionsStall?: boolean;
      orgSettingsFails?: boolean;
      attendanceResponsible?: 'admin' | 'teacher';
      sessions?: unknown[];
      /** 這些 fixture 放在本週一；單日清單只畫選中日，所以要先點那一天（結果不是意圖） */
      selectDate?: string;
      /** 假「現在」的 epoch ms，預設 2027-03-05 12:00（台北） */
      nowMs?: number;
      /** `GET /academy-exams?todo=true` 回的考試（TS6） */
      examTodos?: unknown[];
      /** 網址的 `?date=`（#2500：學生卡「下一堂」連過來） */
      date?: string;
      /** 每次查課堂依序回這幾份（第二次是「下一週」的查詢，#2501）；沒給就每次都回 `sessions` */
      sessionsByCall?: unknown[][];
    } = {},
  ) {
    const orgSettings = signal({
      ...ORG,
      attendanceResponsible: options.attendanceResponsible ?? 'admin',
    });
    const byCall = options.sessionsByCall ? [...options.sessionsByCall] : null;
    sessionsSpy = vi.fn(() =>
      byCall
        ? of({
            data: byCall.shift() ?? [],
            meta: { total: 0, page: 1, pageSize: 20, totalPages: 1 },
          })
        : options.sessionsStall
          ? NEVER
          : options.sessionsFails
            ? throwError(() => new Error('boom'))
            : of({
                data: options.sessions ?? [],
                meta: { total: 0, page: 1, pageSize: 20, totalPages: 1 },
              }),
    );
    missingSummarySpy = vi.fn(() =>
      options.missingSummaryFails
        ? throwError(() => new Error('boom'))
        : of({
            data: [
              { date: '2026-08-31', missingCount: 3 },
              { date: '2026-09-01', missingCount: 0 },
            ],
            meta: { total: 3 },
          }),
    );

    examListSpy = vi.fn(() =>
      of({ data: options.examTodos ?? [], meta: { total: 0, page: 1, pageSize: 200 } }),
    );

    const changesSpy = vi.fn(() =>
      options.changesFail
        ? throwError(() => new Error('boom'))
        : of({ data: options.changes ?? [] }),
    );

    await TestBed.configureTestingModule({
      imports: [SchedulePage],
      providers: [
        provideRouter([]),
        {
          provide: SystemClockService,
          useValue: { nowEpochMs: () => options.nowMs ?? FAKE_NOW_MS },
        },
        { provide: AttendanceService, useValue: { sessions: sessionsSpy } },
        { provide: SessionsService, useValue: { listMyChanges: changesSpy } },
        { provide: ContactBookService, useValue: { missingSummary: missingSummarySpy } },
        { provide: AcademyExamsService, useValue: { list: examListSpy } },
        {
          provide: OrgSettingsService,
          // settings 在真的服務裡是 signal —— mock 成純物件的話，
          // 任何呼叫 settings() 的路徑都會炸，而且是在測試裡才炸
          useValue: {
            settings: orgSettings,
            status: signal(options.orgSettingsFails ? ('failed' as const) : ('ready' as const)),
            getSettings: () => of(orgSettings()),
            load: vi.fn(),
          },
        },
        { provide: OverlayContainerService, useValue: { getContainer: () => null } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(SchedulePage);
    fixture.componentRef.setInput('page', {
      label: '課表',
      relativePath: 'schedule',
      absolutePath: '/teacher/schedule',
      role: 'teacher',
      icon: 'pi pi-calendar',
      showInMenu: true,
    });
    if (options.date !== undefined) fixture.componentRef.setInput('date', options.date);
    fixture.detectChanges();
    component = fixture.componentInstance;
    await fixture.whenStable();
    if (options.selectDate) {
      (component as unknown as { selectDay: (d: string) => void }).selectDay(options.selectDate);
      fixture.detectChanges();
    }
  }

  it('should create', async () => {
    await setup();
    expect(component).toBeTruthy();
  });

  // #508：載入中原本整塊被一行文字取代，連帶把整條週條藏起來。改成骨架週條後
  // 這裡改斷言骨架元素，不是文字。7 格對齊 &__weekbar-days 既有的 7 欄 grid。
  it('載入中顯示骨架週條，不是整塊被文字取代', async () => {
    await setup({ sessionsStall: true });

    const skeletons = fixture.nativeElement.querySelectorAll(
      '.schedule-page__weekbar-skeleton.p-skeleton',
    );
    expect(skeletons.length).toBe(7);
    expect(fixture.nativeElement.querySelector('.schedule-page__weekbar')).not.toBeNull();
  });

  /**
   * **#800**：上面那條的骨架掛在 `&__weekbar` 上，而週條是桌機專屬
   * （`display: none` 到 `@container shell-content (min-width: 640px)`）——
   * 所以 390px 下**唯一的載入訊號是 `display: none`**，畫面上就是七行「沒有課」。
   *
   * jsdom 沒有 layout，量不到 container query；**能量到的是根因本身** ——
   * 載入訊號不准掛在那個桌機專屬容器裡面。
   */
  it('載入骨架不在桌機專屬的週條裡 —— 390 下也要有訊號', async () => {
    await setup({ sessionsStall: true });

    expect(fixture.nativeElement.querySelector('.schedule-page__day-skeleton')).not.toBeNull();
    expect(
      fixture.nativeElement.querySelector('.schedule-page__weekbar .schedule-page__day-skeleton'),
    ).toBeNull();
  });

  // 骨架只蓋住週條的話，日清單那半在載入中照樣印七次「沒有課」——1024 也一樣
  it('載入中不渲染軌道，畫面上沒有「沒有課」', async () => {
    await setup({ sessionsStall: true });

    expect(fixture.nativeElement.textContent).not.toContain('沒有課');
    expect(fixture.nativeElement.querySelector('.schedule-page__track')).toBeNull();
  });

  /**
   * 這條釘住的是一個會靜靜壞掉的東西：後端預設**不回** `cancelled`，
   * 所以少傳 `statuses` 的話停課永遠不會出現，而畫面上看起來只是「那天沒課」。
   */
  it('明式要 cancelled —— 不然停課的課堂永遠不會出現', async () => {
    await setup();
    expect(sessionsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ statuses: expect.arrayContaining(['cancelled']) }),
    );
  });

  it('聯絡簿待辦跟課表查同一個區間', async () => {
    await setup();
    const [dateFrom, dateTo] = missingSummarySpy.mock.calls[0];
    const sessionArgs = sessionsSpy.mock.calls[0][0] as { dateFrom: string; dateTo: string };
    expect(dateFrom).toBe(sessionArgs.dateFrom);
    expect(dateTo).toBe(sessionArgs.dateTo);
  });

  it('待辦數字照日期對進去', async () => {
    await setup();
    expect(component['missingOn']('2026-08-31')).toBe(3);
    expect(component['missingOn']('2026-09-01')).toBe(0);
  });

  /**
   * 聯絡簿那支掛掉不該讓課表跟著空掉 —— 它們是兩件事，所以各自訂閱。
   * 徽章消失（回 0）而不是顯示錯的數字。
   */
  it('聯絡簿彙總失敗時課表照樣載入，徽章不出現', async () => {
    await setup({ missingSummaryFails: true });
    expect(sessionsSpy).toHaveBeenCalled();
    expect(component['missingOn']('2026-08-31')).toBe(0);
  });

  /**
   * 2026-09-02 UX 審查（阻斷級 A3）：`attendance_responsible = 'admin'` 時老師的課表
   * 沒有任何點名入口，卻仍把過去沒點的課標成「漏點名」—— 對老師問責一件他做不到的事。
   */
  describe('行政負責點名時不問責老師', () => {
    const PAST_UNTAKEN = [
      {
        sessionId: 's1',
        eventId: 'e1',
        status: 'scheduled',
        isSubstitute: false,
        examCount: 0,
        classId: 'c1',
        className: '數學班 A',
        courseName: null,
        teacherName: null,
        campusId: null,
        campusName: null,
        // 本週一 —— 週起始是週一，所以它必定 <= 今天；配上 00:01 的結束時間，
        // 任何時候跑這個測試它都已經「上完了」。用不在本週的日期不行：
        // sessionsByDay 只收本週七天，別的日期會被靜靜丟掉。
        eventDate: MONDAY_THIS_WEEK,
        startTime: '00:00',
        endTime: '00:01',
        enrolledCount: 8,
        presentCount: 0,
        onLeaveCount: 0,
        absentCount: 0,
        takenAt: null,
      },
    ];

    it('admin 模式：顯示中性的「未點名」，不出現「漏點名」', async () => {
      await setup({
        attendanceResponsible: 'admin',
        sessions: PAST_UNTAKEN,
        selectDate: MONDAY_THIS_WEEK,
      });
      const text = fixture.nativeElement.textContent as string;
      expect(text).toContain('未點名');
      expect(text).not.toContain('漏點名');
      expect(text).not.toContain('堂待點名');
    });

    it('teacher 模式：同一堂課才叫「漏點名」', async () => {
      await setup({
        attendanceResponsible: 'teacher',
        sessions: PAST_UNTAKEN,
        selectDate: MONDAY_THIS_WEEK,
      });
      const text = fixture.nativeElement.textContent as string;
      expect(text).toContain('漏點名');
      expect(text).toContain('堂待點名');
    });

    // #920：行政負責時老師沒有點名入口，但要能唯讀看自己課堂的名單（rules/attendance-rules.md）
    it('admin 模式：有「看名單」、沒有「開始點名」', async () => {
      await setup({
        attendanceResponsible: 'admin',
        sessions: PAST_UNTAKEN,
        selectDate: MONDAY_THIS_WEEK,
      });
      const text = fixture.nativeElement.textContent as string;
      expect(text).toContain('看名單');
      expect(text).not.toContain('開始點名');
    });

    it('teacher 模式：有「開始點名」、沒有「看名單」', async () => {
      await setup({
        attendanceResponsible: 'teacher',
        sessions: PAST_UNTAKEN,
        selectDate: MONDAY_THIS_WEEK,
      });
      const text = fixture.nativeElement.textContent as string;
      expect(text).toContain('開始點名');
      expect(text).not.toContain('看名單');
    });

    // #1314 TS3：依課堂所在分校的模式分流。日到班的課是到班名單，沒有點名／看名單
    describe('日到班的分校', () => {
      const DAILY_LIVE = [
        {
          ...PAST_UNTAKEN[0],
          className: '日到班',
          campusName: '文山',
          eventDate: FAKE_TODAY,
          startTime: '11:00',
          endTime: '13:00',
          enrolledCount: 26,
          onLeaveCount: 1,
          attendanceMode: 'daily_checkin',
          checkedInCount: 21,
        },
        {
          ...PAST_UNTAKEN[0],
          sessionId: 's2',
          eventId: 'e2',
          className: '隨堂班',
          campusName: '景美',
          eventDate: FAKE_TODAY,
          startTime: '11:00',
          endTime: '13:00',
          attendanceMode: 'per_session',
          checkedInCount: null,
        },
      ];
      const labelsOf = (name: string) =>
        [
          ...(
            [...fixture.nativeElement.querySelectorAll('article')].find((a: HTMLElement) =>
              a.textContent?.includes(name),
            ) as HTMLElement
          ).querySelectorAll('.schedule-page__actions button'),
        ].map((b) => (b as HTMLElement).textContent?.trim());

      it('同一天兩種模式：日到班＝到班名單＋掃碼句、隨堂＝開始點名', async () => {
        await setup({ attendanceResponsible: 'teacher', sessions: DAILY_LIVE });
        expect(labelsOf('日到班')).toEqual(['到班名單', '寫日誌']);
        expect(labelsOf('隨堂班')).toEqual(['開始點名', '寫日誌']);
        const text = fixture.nativeElement.textContent as string;
        expect(text).toContain('已掃碼到班 21／26 · 還沒到 4 · 請假 1');
      });

      it('上課中的到班名單是主要動作（亮橘）', async () => {
        await setup({ attendanceResponsible: 'teacher', sessions: DAILY_LIVE });
        const article = [...fixture.nativeElement.querySelectorAll('article')].find(
          (a: HTMLElement) => a.textContent?.includes('日到班'),
        ) as HTMLElement;
        const btn = article.querySelector('.schedule-page__actions button') as HTMLElement;
        expect(btn.className).toContain('bg-accent-vivid');
      });

      it('行政負責點名：日到班仍是到班名單（唯讀開），不出現「看名單」', async () => {
        await setup({ attendanceResponsible: 'admin', sessions: DAILY_LIVE.slice(0, 1) });
        // 日誌不綁點名負責人（#2621 C-18）
        expect(labelsOf('日到班')).toEqual(['到班名單', '寫日誌']);
        const dialog = fixture.debugElement.injector.get(DialogService);
        const open = vi.spyOn(dialog, 'open').mockReturnValue(null as never);
        const btn = fixture.nativeElement.querySelector(
          '.schedule-page__actions button',
        ) as HTMLButtonElement;
        btn.click();
        expect(open).toHaveBeenCalledWith(
          ArrivalRosterSheetComponent,
          expect.objectContaining({
            data: expect.objectContaining({ eventId: 'e1', isToday: true, readOnly: true }),
          }),
        );
      });

      // 審核席 #1812 二讀存活的突變（C2–C5），一條一條釘住
      const openSpy = (onClose: unknown = of(undefined)) =>
        vi
          .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
          .mockReturnValue({ onClose } as never);
      const clickArrivals = () =>
        (
          [...fixture.nativeElement.querySelectorAll('.schedule-page__actions button')].find(
            (b: HTMLElement) => b.textContent?.trim() === '到班名單',
          ) as HTMLButtonElement
        ).click();

      it('C2：過去的課開名單時 isToday 是 false（沒有「他到了」）', async () => {
        await setup({
          attendanceResponsible: 'teacher',
          sessions: [{ ...DAILY_LIVE[0], eventDate: MONDAY_THIS_WEEK }],
          selectDate: MONDAY_THIS_WEEK,
        });
        const open = openSpy();
        clickArrivals();
        expect(open).toHaveBeenCalledWith(
          ArrivalRosterSheetComponent,
          expect.objectContaining({ data: expect.objectContaining({ isToday: false }) }),
        );
      });

      it('C3：名單關閉時記了到班 → 重抓本週；沒記 → 不重抓', async () => {
        await setup({ attendanceResponsible: 'teacher', sessions: DAILY_LIVE.slice(0, 1) });
        const before = sessionsSpy.mock.calls.length;
        openSpy(of(true));
        clickArrivals();
        expect(sessionsSpy.mock.calls.length).toBe(before + 1);

        vi.restoreAllMocks();
        openSpy(of(false));
        clickArrivals();
        expect(sessionsSpy.mock.calls.length).toBe(before + 1);
      });

      it('C4：不能點名的課（沒有出勤事件、或停課）開不出名單', async () => {
        await setup({ attendanceResponsible: 'teacher', sessions: DAILY_LIVE.slice(0, 1) });
        const open = openSpy();
        const page = component as unknown as { openArrivals(s: unknown): void };
        page.openArrivals({ ...DAILY_LIVE[0], eventId: null });
        page.openArrivals({ ...DAILY_LIVE[0], status: 'cancelled' });
        expect(open).not.toHaveBeenCalled();
      });

      it('C5：今天已經下課的日到班，「到班名單」不再是亮橘主鈕', async () => {
        await setup({
          attendanceResponsible: 'teacher',
          sessions: [{ ...DAILY_LIVE[0], startTime: '09:00', endTime: '10:00' }],
        });
        const btn = [
          ...fixture.nativeElement.querySelectorAll('.schedule-page__actions button'),
        ].find((b: HTMLElement) => b.textContent?.trim() === '到班名單') as HTMLElement;
        expect(btn).toBeTruthy();
        expect(btn.className).not.toContain('bg-accent-vivid');
      });
    });
  });

  /**
   * 桌機的週條（2026-09-02 使用者推翻七欄之後的新結構）。
   * 它讀的是已經載入的那一週，**不該產生額外請求** —— 課表本來就一次抓七天。
   */
  describe('週條', () => {
    it('七天都在，且不多打一支 API', async () => {
      // 今天有課：不然「今天沒課就多查下一週」（#2501）會多一支，那是另一件事
      await setup({
        sessions: [
          {
            sessionId: 't',
            eventId: 'e',
            status: 'scheduled',
            className: '今天的班',
            eventDate: FAKE_TODAY,
            startTime: '18:00',
            endTime: '19:00',
            enrolledCount: 1,
          },
        ],
      });
      const days = fixture.nativeElement.querySelectorAll('.schedule-page__weekbar-day');
      expect(days.length).toBe(7);
      expect(sessionsSpy).toHaveBeenCalledTimes(1);
    });

    // C-17：桌機每格多兩行「時間 班名」，超過兩堂寫「另 N 堂」；停課不列
    it('週條每格預覽最多兩堂（時間＋班名，依時間排），超過寫「另 N 堂」，停課不列，班名帶 title', async () => {
      const mk = (id: string, name: string, start: string, status = 'scheduled') => ({
        sessionId: id,
        eventId: id,
        status,
        className: name,
        eventDate: FAKE_TODAY,
        startTime: start,
        endTime: '23:00',
        enrolledCount: 1,
      });
      await setup({
        sessions: [
          mk('c', '國三英文', '19:00'),
          mk('a', '國三數學', '16:00'),
          mk('x', '停掉的班', '15:00', 'cancelled'),
          mk('b', '國二理化', '17:30'),
        ] as never,
      });
      const today = fixture.nativeElement.querySelector(
        '.schedule-page__weekbar-day[aria-current="date"]',
      ) as HTMLElement;
      const lines = [...today.querySelectorAll('.schedule-page__weekbar-line')];
      expect(lines.map((l) => l.textContent?.trim())).toEqual(['16:00 國三數學', '17:30 國二理化']);
      expect(lines[0].getAttribute('title')).toBe('16:00 國三數學');
      expect(today.textContent).toContain('另 1 堂');
      expect(today.textContent).not.toContain('停掉的班');
      // 沒課的那天沒有預覽、也沒有「另 N 堂」
      const empty = [...fixture.nativeElement.querySelectorAll('.schedule-page__weekbar-day')].find(
        (d) => d !== today,
      ) as HTMLElement;
      expect(empty.querySelector('.schedule-page__weekbar-line')).toBeNull();
      expect(empty.textContent).not.toContain('另');
    });

    // C-38：七格等分放進一屏，不橫捲
    it('七格等分：格子沒有最小寬、清單不橫捲', async () => {
      await setup();
      const ul = fixture.nativeElement.querySelector('.schedule-page__weekbar ul') as HTMLElement;
      expect(ul.className).not.toContain('overflow-x-auto');
      for (const li of ul.querySelectorAll('li')) {
        expect(li.className).toContain('min-w-0');
        expect(li.className).not.toMatch(/min-w-\[|wide:min-w-16/);
      }
    });

    it('今天那一格標成 aria-current', async () => {
      await setup();
      const current = fixture.nativeElement.querySelectorAll('[aria-current="date"]');
      expect(current.length).toBe(1);
    });

    it('沒有課的那天不畫狀態點', async () => {
      await setup();
      // 預設 sessions 是空的 → 七天都沒課
      expect(fixture.nativeElement.querySelectorAll('.status-dot').length).toBe(0);
      expect(fixture.nativeElement.querySelectorAll('.schedule-page__weekbar-empty').length).toBe(
        7,
      );
    });
  });
  /**
   * #1314 TS1：單日清單取代七天軌道。斷言**畫面上有什麼**，不斷言某個 signal。
   * 假時鐘固定在今天中午，「接下來」才不會隨跑測試的時間漂。
   */
  describe('單日清單與「接下來那堂」（#1314 TS1）', () => {
    const TODAY = FAKE_TODAY;
    const row = (over: Record<string, unknown>) => ({
      sessionId: 'x',
      eventId: 'e',
      status: 'scheduled',
      isSubstitute: false,
      examCount: 0,
      usesContactBook: false,
      classId: 'c',
      className: '班',
      courseName: null,
      teacherName: null,
      campusId: null,
      campusName: null,
      eventDate: TODAY,
      startTime: '09:00',
      endTime: '10:00',
      enrolledCount: 5,
      presentCount: 0,
      onLeaveCount: 0,
      absentCount: 0,
      takenAt: null,
      ...over,
    });
    const names = () =>
      [...fixture.nativeElement.querySelectorAll('.schedule-page__session')].map((el) =>
        (el as HTMLElement).querySelector('.schedule-page__class-name')?.textContent?.trim(),
      );

    const sessions = () => [
      row({ sessionId: '1', className: '上午班', startTime: '09:00', endTime: '10:00' }),
      row({ sessionId: '2', className: '晚上班', startTime: '19:00', endTime: '21:00' }),
      row({ sessionId: '3', className: '傍晚班', startTime: '16:00', endTime: '17:00' }),
    ];

    it('預設選今天，畫面上只有今天的課（沒有水平軌道）', async () => {
      await setup({
        sessions: [
          ...sessions(),
          row({ sessionId: '9', className: '別天班', eventDate: '2000-01-01' }),
        ],
      });
      expect(fixture.nativeElement.querySelector('.schedule-page__track')).toBeNull();
      expect(fixture.nativeElement.textContent).not.toContain('別天班');
      expect(names().length).toBe(3);
    });

    it('今天：下一堂排第一張並標記，其餘照時間排，而且沒有重複', async () => {
      await setup({ sessions: sessions() });
      // 假時鐘中午 → 上午班已結束，傍晚班是下一堂
      expect(names()).toEqual(['傍晚班', '上午班', '晚上班']);
      const cards = fixture.nativeElement.querySelectorAll('.schedule-page__session');
      expect(cards[0].classList.contains('schedule-page__session--next')).toBe(true);
      expect(fixture.nativeElement.querySelectorAll('.schedule-page__session--next').length).toBe(
        1,
      );
    });

    // #1314 TS6：稿的「第四次小考成績未登錄」—— 那班那天考的、還沒登完的考試
    it('成績未登錄：比對班＋考試日，只查到今天（還沒考的不算）；停課的不提', async () => {
      await setup({
        sessions: [
          row({ sessionId: '1', className: '上午班', classId: 'c1' }),
          row({ sessionId: '2', className: '停課班', classId: 'c2', status: 'cancelled' }),
          row({ sessionId: '3', className: '別班', classId: 'c3' }),
        ],
        examTodos: [
          { name: '第四次小考', examDate: TODAY, classes: [{ id: 'c1' }, { id: 'c2' }] },
          { name: '別天的考試', examDate: '2027-03-02', classes: [{ id: 'c3' }] },
        ],
      });
      expect(examListSpy).toHaveBeenCalledWith(
        expect.objectContaining({ todo: true, dateFrom: MONDAY_THIS_WEEK, dateTo: TODAY }),
      );
      const cardText = (name: string) =>
        [...fixture.nativeElement.querySelectorAll('.schedule-page__session')]
          .find((el) => (el as HTMLElement).textContent!.includes(name))!
          .textContent!.replace(/\s+/g, '');
      expect(cardText('上午班')).toContain('第四次小考成績未登錄');
      expect(cardText('停課班')).not.toContain('成績未登錄');
      expect(cardText('別班')).not.toContain('成績未登錄');
    });

    // #1314 TS2：橘面標題是開場句，副行是今天的摘要，週區間搬到週條旁
    it('開場句與副行：下一堂倒數、今天還有幾堂（不印本週）', async () => {
      await setup({ sessions: sessions() });
      const open = fixture.nativeElement.querySelector('app-page-open').textContent;
      expect(open).toContain('下一堂 16:00 傍晚班，還有 4 小時。');
      expect(open).toContain('今天還有 2 堂');
      expect(open).not.toContain('本週');
      expect(open).not.toContain('現在：');
    });

    it('上課中：副行寫現在哪個班（分校）', async () => {
      await setup({
        sessions: [
          row({ className: '午間班', campusName: '文山', startTime: '11:30', endTime: '12:30' }),
        ],
      });
      const open = fixture.nativeElement.querySelector('app-page-open').textContent;
      expect(open).toContain('午間班 上課中，還有 30 分下課。');
      expect(open).toContain('現在：午間班（文山）上課中');
    });

    it('讀不到這週（失敗）時退回頁名，不拿空課表說「今天沒有課」', async () => {
      await setup({ sessionsFails: true });
      const open = fixture.nativeElement.querySelector('app-page-open').textContent;
      expect(open).toContain('課表');
      expect(open).not.toContain('今天沒有你的課');
    });

    it('聯絡簿沒寫：整週加總；查失敗時不印這顆（失敗不是 0）', async () => {
      await setup({ attendanceResponsible: 'teacher' });
      expect(fixture.nativeElement.querySelector('app-page-open').textContent).toContain(
        '3 則聯絡簿沒寫',
      );
      expect(component['missingTotal']()).toBe(3);
      fixture.destroy();
      TestBed.resetTestingModule();
      await setup({ attendanceResponsible: 'teacher', missingSummaryFails: true });
      expect(fixture.nativeElement.querySelector('app-page-open').textContent).not.toContain(
        '聯絡簿沒寫',
      );
    });

    it('#2651 N-12 聯絡簿只有一個入口：橘帶連結一句寫幾則、最早哪天，點了到那天；週條是鉛筆＋數字', async () => {
      await setup({ attendanceResponsible: 'teacher' });
      (component as unknown as { missingByDate: { set: (m: Map<string, number>) => void } })[
        'missingByDate'
      ].set(
        new Map([
          ['2027-03-06', 2],
          ['2027-03-07', 1],
        ]),
      );
      fixture.detectChanges();
      const btn = fixture.nativeElement.querySelector('[data-goto-missing]') as HTMLButtonElement;
      expect(btn.textContent?.replace(/\s+/g, ' ').trim()).toBe('3 則聯絡簿沒寫 · 最早 3/6（六）');
      // 橘帶統計列不再有聯絡簿那格（只剩一個入口）
      expect(
        fixture.nativeElement.querySelector('.schedule-page__stats')?.textContent ?? '',
      ).not.toContain('聯絡簿');
      const marks = [
        ...fixture.nativeElement.querySelectorAll('.schedule-page__weekbar-missing'),
      ].map((n) => (n as HTMLElement).textContent?.replace(/\s+/g, ' ').trim());
      expect(marks).toEqual(['2 則聯絡簿沒寫', '1 則聯絡簿沒寫']);
      // 全頁不再有舊的三種說法
      const all = fixture.nativeElement.textContent as string;
      expect(all).not.toContain('未寫');
      expect(all).not.toContain('還沒寫');
      btn.click();
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('h2').textContent).toContain('3/6');
      expect(fixture.nativeElement.querySelector('h2').textContent).toContain('2 則聯絡簿沒寫');
    });

    it('#2651 N-12 只有一天沒寫：連結寫那天、不寫「最早」；#2681 那天點完名的綠點不降級（聯絡簿只由 ✎ 講）', async () => {
      await setup({
        attendanceResponsible: 'teacher',
        sessions: [row({ sessionId: '1', takenAt: `${TODAY}T02:30:00Z` })],
      });
      const todayTone = () =>
        component['weekBar']().find((d: { dateStr: string }) => d.dateStr === TODAY)?.tone;
      expect(todayTone()).toBe('done');
      (component as unknown as { missingByDate: { set: (m: Map<string, number>) => void } })[
        'missingByDate'
      ].set(new Map([[TODAY, 2]]));
      fixture.detectChanges();
      const btn = fixture.nativeElement.querySelector('[data-goto-missing]') as HTMLButtonElement;
      expect(btn.textContent).not.toContain('最早');
      expect(todayTone()).toBe('done');
    });

    describe('#2681 週條圖例只解釋畫出來的點，字跟卡片同一份', () => {
      // 假時鐘在 2027-03-05（五）中午；同一週的前兩天、隔天
      const DAY_BEFORE = '2027-03-03';
      const YESTERDAY = '2027-03-04';
      const TOMORROW = '2027-03-06';
      const legend = () =>
        (
          fixture.nativeElement.querySelector('.schedule-page__legend') as HTMLElement | null
        )?.textContent?.replace(/\s+/g, '');

      it('點完名＋漏點名＋聯絡簿沒寫 → 「已點名漏點名聯絡簿沒寫」（不是「點完名／還沒點」）', async () => {
        await setup({
          attendanceResponsible: 'teacher',
          sessions: [
            row({ sessionId: '1', eventDate: DAY_BEFORE, takenAt: `${DAY_BEFORE}T02:30:00Z` }),
            row({ sessionId: '2', eventDate: YESTERDAY }),
          ],
        });
        (component as unknown as { missingByDate: { set: (m: Map<string, number>) => void } })[
          'missingByDate'
        ].set(new Map([[DAY_BEFORE, 1]]));
        fixture.detectChanges();
        expect(legend()).toBe('已點名漏點名聯絡簿沒寫');
      });

      it('只有還沒上的課 → 週條那天寫「N 堂」不畫點，沒有圖例', async () => {
        await setup({ attendanceResponsible: 'teacher', sessions: [row({ eventDate: TOMORROW })] });
        const day = [...fixture.nativeElement.querySelectorAll('.schedule-page__weekbar-day')].find(
          (d) => (d as HTMLElement).querySelector('.schedule-page__weekbar-count'),
        ) as HTMLElement;
        expect(day.querySelector('.status-dot')).toBeNull();
        expect(day.querySelector('.schedule-page__weekbar-count')!.textContent).toContain('1');
        expect(legend()).toBeUndefined();
      });

      it('行政負責、上完沒點 → 中空圈寫「未點名」（同卡片）', async () => {
        await setup({ attendanceResponsible: 'admin', sessions: [row({ eventDate: YESTERDAY })] });
        expect(legend()).toBe('未點名');
      });

      it('整週都是日到班的課 → 沒有點、沒有點名圖例', async () => {
        await setup({
          attendanceResponsible: 'teacher',
          sessions: [row({ eventDate: YESTERDAY, attendanceMode: 'daily_checkin' })],
        });
        expect(
          fixture.nativeElement.querySelectorAll('.schedule-page__weekbar .status-dot').length,
        ).toBe(0);
        expect(legend()).toBeUndefined();
      });
    });

    it('統計只放可行動的數字：沒有未寫也沒有待點名 → 整條不渲染；行政負責不印「本週的課」（#2621 C-35）', async () => {
      await setup({ attendanceResponsible: 'admin' });
      (component as unknown as { missingByDate: { set: (m: Map<string, number>) => void } })[
        'missingByDate'
      ].set(new Map());
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.schedule-page__stats')).toBeNull();
      expect(fixture.nativeElement.querySelector('app-page-open').textContent).not.toContain(
        '本週的課',
      );
    });

    // #1314 TS7：這週你的課務異動，點一則跳到那天
    it('課務異動：列出、點一則跳到那天；沒有異動時整段不出現', async () => {
      const day = '2027-03-06';
      await setup({
        sessions: [...sessions(), row({ sessionId: '8', className: '明天班', eventDate: day })],
        changes: [
          {
            id: 'c1',
            sessionId: '8',
            changeType: 'cancellation',
            summary: '停課',
            sessionDate: day,
            className: '明天班',
            reason: null,
            createdByName: null,
            createdAt: '',
            isBatch: false,
            batchId: null,
          },
        ],
      });
      // #2735 R4-8：一直展開 —— 不用點開就在畫面上，不再是 <details>
      const section = fixture.nativeElement.querySelector('.schedule-page__changes') as HTMLElement;
      expect(section.tagName).toBe('SECTION');
      expect(section.closest('details')).toBeNull();
      expect(section.querySelector('h2')?.textContent).toContain('這週你的課務異動');
      expect(section.querySelector('h2')?.textContent).toContain('1 則');
      const btn = fixture.nativeElement.querySelector('.schedule-page__change') as HTMLElement;
      expect(btn.textContent).toContain('停課');
      expect(btn.textContent).toContain('明天班');
      btn.click();
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).toContain('明天班');
      expect(fixture.nativeElement.querySelector('.schedule-page__session')?.textContent).toContain(
        '明天班',
      );
    });

    it('沒有異動：不印這一段；查失敗：講出來，不當成沒有異動', async () => {
      await setup({ sessions: sessions() });
      expect(fixture.nativeElement.querySelector('.schedule-page__changes')).toBeNull();
      fixture.destroy();
      TestBed.resetTestingModule();
      await setup({ sessions: sessions(), changesFail: true });
      expect(fixture.nativeElement.textContent).toContain('課務異動暫時讀不到');
    });

    it('週條可以換日：點別天只看到那天，而且沒有「接下來」卡', async () => {
      const mondayLater = '2027-03-06';
      await setup({
        sessions: [
          ...sessions(),
          row({ sessionId: '8', className: '明天班', eventDate: mondayLater }),
        ],
      });
      const days = [...fixture.nativeElement.querySelectorAll('.schedule-page__weekbar-day')];
      const tomorrow = days.find((d) => (d as HTMLElement).textContent?.includes('3/6')) as
        HTMLElement | undefined;
      // 今天若是週日，明天在下一週；那種日子這條只驗到「今天」之外沒有東西可點，跳過
      if (!tomorrow) return;
      tomorrow.click();
      fixture.detectChanges();

      expect(names()).toEqual(['明天班']);
      expect(fixture.nativeElement.querySelector('.schedule-page__session--next')).toBeNull();
      expect(tomorrow.getAttribute('aria-pressed')).toBe('true');
    });

    it('這天沒課：說「這天沒有你的課。」', async () => {
      await setup();
      expect(fixture.nativeElement.textContent).toContain('這天沒有你的課。');
    });

    it('換週後選中日回到那週的週一（那週沒有今天）', async () => {
      await setup({ sessions: sessions() });
      (component as unknown as { nextWeek: () => void }).nextWeek();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      const selected = fixture.nativeElement.querySelectorAll('[aria-pressed="true"]');
      expect(selected.length).toBe(1);
      expect(selected[0].getAttribute('aria-current')).toBeNull();
    });

    it('聯絡簿缺漏徽章跟著選中日走', async () => {
      await setup({ sessions: sessions() });
      (component as unknown as { missingByDate: { set: (m: Map<string, number>) => void } })[
        'missingByDate'
      ].set(new Map([[TODAY, 4]]));
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('h2').textContent).toContain('4 則聯絡簿沒寫');
    });

    /**
     * #1314 TS-B：課堂列（A6 `.card`）。假現在＝2027-03-05 12:00（台北）。
     * 動作鈕的條件一個字沒改；這裡守的是「畫面上有什麼、放哪、什麼樣式」，主／次 × 手機／桌機。
     */
    describe('課堂列（#1314 TS-B）', () => {
      const rowEl = (name: string) =>
        [...fixture.nativeElement.querySelectorAll('.schedule-page__session')].find((el) =>
          (el as HTMLElement).textContent?.includes(name),
        ) as HTMLElement;
      const buttons = (el: HTMLElement) =>
        [...el.querySelectorAll('.schedule-page__actions button')] as HTMLButtonElement[];
      const labels = (el: HTMLElement) => buttons(el).map((b) => b.textContent?.trim());

      it('狀態字：已上完／上課中（接下來那堂不重複倒數）／N 分後開始／已停課（12:00 的假現在）', async () => {
        await setup({
          sessions: [
            row({ sessionId: '1', className: '早班', startTime: '09:00', endTime: '10:00' }),
            row({ sessionId: '2', className: '上課中班', startTime: '11:30', endTime: '12:30' }),
            row({ sessionId: '3', className: '晚班', startTime: '19:00', endTime: '21:00' }),
            row({ sessionId: '4', className: '停課班', status: 'cancelled' }),
          ],
        });
        const state = (n: string) => rowEl(n).querySelector('.schedule-page__state')?.textContent;
        expect(state('早班')).toBe('已上完');
        expect(state('上課中班')).toBe('上課中');
        expect(state('晚班')).toBe('7 小時後開始');
        expect(state('停課班')).toBe('已停課');
      });

      it('只有「接下來那堂」有黑框；其餘列是分段線（border-b），停課列畫刪除線', async () => {
        await setup({
          sessions: [
            row({ sessionId: '1', className: '晚班', startTime: '19:00', endTime: '21:00' }),
            row({ sessionId: '2', className: '停課班', status: 'cancelled', startTime: '13:00' }),
          ],
        });
        const next = fixture.nativeElement.querySelectorAll('.schedule-page__session--next');
        expect(next.length).toBe(1);
        expect(next[0].textContent).toContain('晚班');
        expect(rowEl('停課班').classList.contains('schedule-page__session--next')).toBe(false);
        expect(rowEl('停課班').classList.contains('schedule-page__session--cancelled')).toBe(true);
        expect(rowEl('停課班').className).toContain('border-b');
        // 刪除線掛在班名與時間兩處（祖先 class 規則），兩處都要
        expect(rowEl('停課班').querySelector('.schedule-page__class-name')?.className).toContain(
          'line-through',
        );
        expect(rowEl('停課班').querySelector('div > div')?.className).toContain('line-through');
      });

      it('「N 位學生」只是計數：學生頁沒有班級篩選，不畫成連結（#2621 C-34）', async () => {
        await setup({ sessions: [row({ sessionId: '1', className: '甲班', enrolledCount: 25 })] });
        const count = rowEl('甲班').querySelector('.schedule-page__students') as HTMLElement;
        expect(count.textContent?.trim()).toBe('25 位學生');
        expect(count.tagName).toBe('SPAN');
        expect(rowEl('甲班').querySelector('a')).toBeNull();
      });

      it('老師負責點名：沒點＝橘底「開始點名」、點過＝白框「修改點名」（主／次，手機全寬、桌機直排）', async () => {
        await setup({
          attendanceResponsible: 'teacher',
          sessions: [
            row({ sessionId: '1', className: '沒點班', startTime: '09:00', endTime: '10:00' }),
            row({
              sessionId: '2',
              className: '點過班',
              startTime: '10:30',
              endTime: '11:30',
              takenAt: '2027-03-05T02:00:00Z',
            }),
          ],
        });
        const primary = buttons(rowEl('沒點班'))[0];
        expect(primary.textContent?.trim()).toBe('開始點名');
        expect(primary.className).toContain('bg-accent-vivid');
        const secondary = buttons(rowEl('點過班'))[0];
        expect(secondary.textContent?.trim()).toBe('修改點名');
        expect(secondary.className).toContain('bg-white');
        expect(secondary.className).not.toContain('bg-accent-vivid');
        for (const b of [primary, secondary]) {
          expect(b.className).toContain('min-h-11'); // 手機 ≥44px
          expect(b.className).toContain('flex-1'); // 手機橫排各佔一格
          expect(b.className).toContain('wide:flex-none'); // 桌機不拉滿
        }
        const actions = rowEl('沒點班').querySelector('.schedule-page__actions') as HTMLElement;
        expect(actions.className).toContain('wide:flex-col'); // 桌機直排
        expect(actions.className).toContain('flex-wrap'); // 手機橫排
      });

      it('行政負責點名：只有「看名單」（白框）；停課列沒有任何動作鈕', async () => {
        await setup({
          attendanceResponsible: 'admin',
          sessions: [
            row({ sessionId: '1', className: '甲班', startTime: '09:00', endTime: '10:00' }),
            row({ sessionId: '2', className: '停課班', status: 'cancelled', eventId: null }),
          ],
        });
        // 日誌照給（#2621 C-18）；停課沒有任何動作
        expect(labels(rowEl('甲班'))).toEqual(['看名單', '寫日誌']);
        expect(labels(rowEl('停課班'))).toEqual([]);
      });

      it('日誌與聯絡簿二選一：聯絡簿班只有「寫聯絡簿」、一般班只有「寫日誌」', async () => {
        await setup({
          attendanceResponsible: 'teacher',
          sessions: [
            row({ sessionId: '1', className: '日誌班', startTime: '09:00', endTime: '10:00' }),
            row({
              sessionId: '2',
              className: '簿班',
              usesContactBook: true,
              startTime: '10:30',
              endTime: '11:30',
            }),
          ],
        });
        expect(labels(rowEl('日誌班'))).toEqual(['開始點名', '寫日誌']);
        expect(labels(rowEl('簿班'))).toEqual(['開始點名', '寫聯絡簿']);
      });

      it('行政負責點名＋班開了聯絡簿：照樣有「寫聯絡簿」（聯絡簿不是點名動作，#2315）；沒開的班沒有', async () => {
        await setup({
          attendanceResponsible: 'admin',
          sessions: [
            row({ sessionId: '1', className: '日誌班', startTime: '09:00', endTime: '10:00' }),
            row({
              sessionId: '2',
              className: '簿班',
              usesContactBook: true,
              startTime: '10:30',
              endTime: '11:30',
            }),
          ],
        });
        expect(labels(rowEl('簿班'))).toEqual(['看名單', '寫聯絡簿']);
        expect(labels(rowEl('日誌班'))).toEqual(['看名單', '寫日誌']);
      });

      it('今天的定義看假時鐘、不看瀏覽器：台北 23:59 仍是 3/5，00:00 翻成 3/6（日界線）', async () => {
        await setup({ nowMs: Date.parse('2027-03-05T15:59:00Z') });
        const todayBtn = () =>
          fixture.nativeElement.querySelector('.schedule-page__weekbar-day[aria-current="date"]');
        expect(todayBtn().textContent).toContain('3/5');
        TestBed.resetTestingModule();
        await setup({ nowMs: Date.parse('2027-03-05T16:00:00Z') });
        expect(todayBtn().textContent).toContain('3/6');
        expect(fixture.nativeElement.querySelector('h2').textContent).toContain('3/6');
      });
    });

    /**
     * #1314 TS-A：週條搬進 hero 下方的灰帶（A6 `.bar`）、日標題改 A6 字級。
     * 門檻：聯絡簿徽章「有／沒有」的邊界是 0 與 1。
     */
    describe('灰帶週條與日標題（#1314 TS-A）', () => {
      const setMissing = (n: number) => {
        (component as unknown as { missingByDate: { set: (m: Map<string, number>) => void } })[
          'missingByDate'
        ].set(new Map([[TODAY, n]]));
        fixture.detectChanges();
      };
      const heading = () => fixture.nativeElement.querySelector('h2') as HTMLElement;

      it('換週鈕在灰帶裡、橘面裡沒有（兩處各一組是重複）', async () => {
        await setup({ sessions: sessions() });
        const band = fixture.nativeElement.querySelector('.schedule-page__band') as HTMLElement;
        expect(band.querySelector('button[aria-label="上一週"]')).not.toBeNull();
        expect(band.querySelector('button[aria-label="下一週"]')).not.toBeNull();
        expect(fixture.nativeElement.querySelector('app-page-open button[aria-label]')).toBeNull();
        // 灰帶在 page-wrap 之外（滿版），不是欄寬內的一塊
        expect(band.closest('.page-wrap')).toBeNull();
      });

      it('換週鈕方向對：下一週＝週一＋7 天、上一週回到本週（不只數呼叫次數）', async () => {
        await setup({ sessions: sessions() });
        const band = fixture.nativeElement.querySelector('.schedule-page__band') as HTMLElement;
        const lastFrom = () => sessionsSpy.mock.lastCall?.[0].dateFrom;
        const monday = format(startOfWeek(parseISO(TODAY), { weekStartsOn: 1 }), 'yyyy-MM-dd');
        expect(lastFrom()).toBe(monday);
        (band.querySelector('button[aria-label="下一週"]') as HTMLButtonElement).click();
        fixture.detectChanges();
        expect(lastFrom()).toBe(format(addDays(parseISO(monday), 7), 'yyyy-MM-dd'));
        (band.querySelector('button[aria-label="上一週"]') as HTMLButtonElement).click();
        fixture.detectChanges();
        expect(lastFrom()).toBe(monday);
        (band.querySelector('button[aria-label="上一週"]') as HTMLButtonElement).click();
        fixture.detectChanges();
        expect(lastFrom()).toBe(format(addDays(parseISO(monday), -7), 'yyyy-MM-dd'));
      });

      // #2735 R4-9：手機換週鈕在週條上方一列（7 天才佔滿整寬、每格 ≥44）；桌機在兩側
      it('換週鈕：手機在週條上方一列（週區間＋‹ ›，44px），桌機在週條兩側（40px）', async () => {
        await setup({ sessions: sessions() });
        const el = fixture.nativeElement as HTMLElement;
        const row = el.querySelector('[data-week-row]') as HTMLElement;
        expect(row.textContent).toContain('3/1–3/7');
        const mobile = [...row.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
        expect(mobile).toEqual(['上一週', '下一週']);
        expect(row.querySelector('button')!.classList.contains('size-11')).toBe(true);
        const nav = el.querySelector('.schedule-page__weekbar') as HTMLElement;
        expect(nav.contains(row)).toBe(false);
        const side = [...nav.querySelectorAll(':scope > button')];
        expect(side.map((b) => b.getAttribute('aria-label'))).toEqual(['上一週', '下一週']);
        expect(side[0]!.classList.contains('wide:size-10')).toBe(true);
        expect(side[0]!.classList.contains('wide:grid')).toBe(true);
      });

      it('手機那列的換週鈕換得了週', async () => {
        await setup({ sessions: sessions() });
        const row = fixture.nativeElement.querySelector('[data-week-row]') as HTMLElement;
        row.querySelector<HTMLButtonElement>('button[aria-label="下一週"]')!.click();
        fixture.detectChanges();
        expect(row.textContent).toContain('3/8–3/14');
      });

      it('選中日＝底線 class＋aria-pressed；今天用底色與 sr-only「（今天）」，不印可見的「· 今天」，別天沒有', async () => {
        await setup({ sessions: sessions() });
        const days = [
          ...fixture.nativeElement.querySelectorAll('.schedule-page__weekbar-day'),
        ] as HTMLElement[];
        const today = days.find((d) => d.getAttribute('aria-current') === 'date') as HTMLElement;
        expect(today.classList.contains('schedule-page__weekbar-day--selected')).toBe(true);
        expect(today.textContent).not.toContain('· 今天');
        expect(today.querySelector('.sr-only')?.textContent).toBe('（今天）');
        expect(today.classList.contains('schedule-page__weekbar-day--today')).toBe(true);
        const others = days.filter((d) => d !== today);
        expect(others.length).toBe(6);
        for (const d of others) {
          expect(d.textContent).not.toContain('今天');
          expect(d.classList.contains('schedule-page__weekbar-day--selected')).toBe(false);
        }
        // 換到別天：底線跟著走，今天仍標得出來
        others[0].click();
        fixture.detectChanges();
        expect(others[0].classList.contains('schedule-page__weekbar-day--selected')).toBe(true);
        expect(today.classList.contains('schedule-page__weekbar-day--selected')).toBe(false);
        expect(today.textContent).not.toContain('· 今天');
        expect(today.querySelector('.sr-only')?.textContent).toBe('（今天）');
        expect(today.classList.contains('schedule-page__weekbar-day--today')).toBe(true);
      });

      it('日標題：星期只寫單字（「（三）」不是「（週三）」），今天尾巴有「今天」', async () => {
        await setup({ sessions: sessions() });
        const weekday = '日一二三四五六'[parseISO(TODAY).getDay()];
        expect(heading().textContent).toContain(`（${weekday}）`);
        expect(heading().textContent).not.toContain('（週');
        expect(heading().textContent).toContain('今天');
      });

      it('日標題：週日是「（日）」（星期陣列的 0 號邊界），非今天沒有「今天」', async () => {
        const sunday = format(endOfWeek(parseISO(TODAY), { weekStartsOn: 1 }), 'yyyy-MM-dd');
        await setup({ sessions: sessions(), selectDate: sunday });
        expect(heading().textContent).toContain('（日）');
        if (sunday !== TODAY) expect(heading().textContent).not.toContain('今天');
      });

      it('聯絡簿沒寫：0 則不印、1 則印「1 則聯絡簿沒寫」（門檻 0／1）', async () => {
        await setup({ sessions: sessions() });
        setMissing(0);
        expect(heading().textContent).not.toContain('聯絡簿沒寫');
        setMissing(1);
        expect(heading().textContent).toContain('1 則聯絡簿沒寫');
        setMissing(2);
        expect(heading().textContent).toContain('2 則聯絡簿沒寫');
      });

      it('載入中灰帶還在（骨架在裡面）；查詢失敗整條灰帶不畫', async () => {
        await setup({ sessionsStall: true });
        expect(
          fixture.nativeElement.querySelector(
            '.schedule-page__band .schedule-page__weekbar-skeleton',
          ),
        ).not.toBeNull();
        TestBed.resetTestingModule();
        await setup({ sessionsFails: true });
        expect(fixture.nativeElement.querySelector('.schedule-page__band')).toBeNull();
      });
    });
  });

  describe('載入失敗要產生訊號（#484 H1／H3）', () => {
    /**
     * **#800**：這條原本斷言 `.schedule-page__track` 的 `hidden` 屬性是 true，
     * 而它一直是綠的 —— **但畫面上那塊東西看得見**：`[hidden]` 只設了屬性，
     * `.schedule-page__track { display: grid }` 是 author 樣式，永遠蓋過 UA 的
     * `[hidden] { display: none }`（跟 specificity 無關，是階層順序）。
     * 於是錯誤畫面是「查詢失敗」＋七行「沒有課」照樣佔滿版面 —— 正好是這條
     * 測試以為自己擋掉的東西。
     *
     * **改成斷言使用者看得到的東西**：軌道不渲染、畫面上沒有「沒有課」。
     */
    it('課表查失敗不渲染軌道，畫面上沒有七次「沒有課」', async () => {
      await setup({ sessionsFails: true });
      const text = fixture.nativeElement.textContent;

      expect(text).toContain('載入失敗');
      expect(text).not.toContain('沒有課');
      expect(fixture.nativeElement.querySelector('.schedule-page__track')).toBeNull();
    });

    /**
     * 錯誤態的錨點會印「0 堂待點名／本週 0 堂」，跟「真的沒課」一模一樣 ——
     * 跟七行「沒有課」同一個後果（#800）。
     *
     * 斷言元素不存在而不是文字不含「本週」：`app-load-failed` 的 description
     * 自己就有「本週」兩個字（**第一版這條就是這樣誤紅的**）。
     */
    it('課表查失敗時不印本週堂數錨點', async () => {
      await setup({ sessionsFails: true });

      expect(fixture.nativeElement.querySelector('.schedule-page__stats')).toBeNull();
    });

    it('錯誤態的重試會重新取數', async () => {
      await setup({ sessionsFails: true });
      const callsBefore = sessionsSpy.mock.calls.length;

      fixture.nativeElement.querySelector('app-load-failed button').click();
      fixture.detectChanges();

      expect(sessionsSpy.mock.calls.length).toBe(callsBefore + 1);
    });

    it('換週查失敗不留上一週的資料 —— 舊資料配新標題比空畫面危險', async () => {
      await setup({
        selectDate: MONDAY_THIS_WEEK,
        sessions: [
          {
            sessionId: 's1',
            eventId: 'e1',
            className: '數學班',
            eventDate: MONDAY_THIS_WEEK,
            startTime: '09:00',
            endTime: '10:00',
            status: 'scheduled',
            takenAt: null,
          },
        ],
      });
      expect(fixture.nativeElement.textContent).toContain('數學班');

      sessionsSpy.mockImplementation(() => throwError(() => new Error('boom')));
      (component as unknown as { nextWeek: () => void }).nextWeek();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(fixture.nativeElement.textContent).not.toContain('數學班');
      expect(fixture.nativeElement.textContent).toContain('載入失敗');
    });

    it('重試成功後失敗訊息要消失 —— 旗標不清會一直喊失敗', async () => {
      await setup({ sessionsFails: true });
      expect(fixture.nativeElement.textContent).toContain('載入失敗');

      sessionsSpy.mockImplementation(() =>
        of({ data: [], meta: { total: 0, page: 1, pageSize: 20, totalPages: 1 } }),
      );
      (component as unknown as { nextWeek: () => void }).nextWeek();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(fixture.nativeElement.textContent).not.toContain('載入失敗');
    });

    it('聯絡簿彙總失敗要講出來 —— 沒有徽章會被讀成「都寫完了」', async () => {
      await setup({ missingSummaryFails: true });
      expect(fixture.nativeElement.textContent).toContain('聯絡簿待辦數字暫時讀不到');
    });

    it('聯絡簿彙總成功時不出現那句話', async () => {
      await setup();
      expect(fixture.nativeElement.textContent).not.toContain('聯絡簿待辦數字暫時讀不到');
    });
  });
  describe('點名設定讀不到要講出來（#484 H2）', () => {
    it('設定載入失敗時說明「漏點名」提醒可能不準', async () => {
      await setup({ orgSettingsFails: true });
      expect(fixture.nativeElement.textContent).toContain('讀不到點名設定');
    });

    it('設定載到了就不出現那句話', async () => {
      await setup();
      expect(fixture.nativeElement.textContent).not.toContain('讀不到點名設定');
    });

    it('課表本身失敗時優先講課表 —— 設定的警告不蓋掉它', async () => {
      await setup({ sessionsFails: true, orgSettingsFails: true });
      const text = fixture.nativeElement.textContent;
      expect(text).toContain('載入失敗');
      expect(text).not.toContain('讀不到點名設定');
    });
  });

  // #1641 項 3：換週／換日的方向淡入。方向要等資料套上才給（點擊當下畫面還是舊的）
  describe('換週／換日的方向', () => {
    type Motion = { dir: 'forward' | 'back' } | null;
    type Steps = {
      contentMotion: () => Motion;
      weekMotion: () => Motion;
      nextWeek: () => void;
      prevWeek: () => void;
      selectDay: (d: string) => void;
    };
    const steps = () => component as unknown as Steps;

    it('進頁時沒有方向', async () => {
      await setup();
      expect(steps().contentMotion()).toBeNull();
      expect(steps().weekMotion()).toBeNull();
    });

    it('下一週往後、上一週往前；週列與當天清單一起動', async () => {
      await setup();
      steps().nextWeek();
      expect(steps().contentMotion()?.dir).toBe('forward');
      expect(steps().weekMotion()?.dir).toBe('forward');
      steps().prevWeek();
      expect(steps().contentMotion()?.dir).toBe('back');
    });

    it('換週查失敗：不給方向（錯誤畫面不該滑進來）', async () => {
      await setup({ sessionsFails: true });
      steps().nextWeek();
      expect(steps().contentMotion()).toBeNull();
    });

    it('換日看日期先後，週列不動', async () => {
      await setup({ selectDate: '2027-03-03' });
      steps().selectDay('2027-03-05');
      expect(steps().contentMotion()?.dir).toBe('forward');
      steps().selectDay('2027-03-02');
      expect(steps().contentMotion()?.dir).toBe('back');
      expect(steps().weekMotion()).toBeNull();
    });
  });

  // #2735 R4-9：色面只說「今天沒有課。」，下一堂由下面的卡講一次（原本色面句、日標題、空態講三次）
  describe('今天沒課：下一堂卡、連到那天（#2501、#2735 R4-9）', () => {
    const at = (eventDate: string, startTime: string, className: string) => ({
      sessionId: `${eventDate}-${startTime}`,
      eventId: 'e',
      status: 'scheduled',
      isSubstitute: false,
      examCount: 0,
      usesContactBook: false,
      classId: 'c',
      className,
      courseName: null,
      teacherName: null,
      campusId: null,
      campusName: null,
      eventDate,
      startTime,
      endTime: '20:00',
      enrolledCount: 5,
      presentCount: 0,
      onLeaveCount: 0,
      absentCount: 0,
      takenAt: null,
    });
    const open = () => fixture.nativeElement.querySelector('app-page-open').textContent as string;
    const card = () =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-upcoming-card]');
    const body = () => (fixture.nativeElement as HTMLElement).textContent as string;
    const selected = () => (component as unknown as { selectedDate: () => string }).selectedDate();

    it('這週後面就有：不多查，直接寫那堂；按「看那天的課」選到那天', async () => {
      await setup({ sessionsByCall: [[at('2027-03-06', '09:00', '週六班')]] });
      expect(open()).toContain('今天沒有課。');
      expect(open()).not.toContain('週六班');
      expect(open()).not.toContain('看那天的課');
      expect(card()?.querySelector('h3')?.textContent?.trim()).toBe('下一堂 · 3/6（六）');
      expect(card()?.textContent).toContain('09:00–20:00 週六班');
      expect(card()?.textContent).toContain('5 位學生');
      expect(body()).not.toContain('這天沒有你的課。');
      expect(sessionsSpy).toHaveBeenCalledTimes(1);
      card()!.querySelector<HTMLButtonElement>('[data-goto-next]')!.click();
      fixture.detectChanges();
      expect(selected()).toBe('2027-03-06');
    });

    it('這週沒有：多查下一週（只查一週），寫下週那堂；按了換到那週那天', async () => {
      await setup({ sessionsByCall: [[], [at('2027-03-09', '18:00', '數學 A')], []] });
      expect(sessionsSpy.mock.calls[1][0] as { dateFrom: string; dateTo: string }).toMatchObject({
        dateFrom: '2027-03-08',
        dateTo: '2027-03-14',
      });
      expect(open()).toContain('今天沒有課。');
      expect(card()?.querySelector('h3')?.textContent?.trim()).toBe('下一堂 · 3/9（二）');
      expect(card()?.textContent).toContain('18:00–20:00 數學 A');
      card()!.querySelector<HTMLButtonElement>('[data-goto-next]')!.click();
      fixture.detectChanges();
      expect(selected()).toBe('2027-03-09');
      expect((sessionsSpy.mock.lastCall![0] as { dateFrom: string }).dateFrom).toBe('2027-03-08');
    });

    // 審核席二讀：反向 —— 卡只在「選中今天、今天沒課」時出現
    const cardSignal = () =>
      (component as unknown as { upcomingCard: () => unknown }).upcomingCard();

    it('選到今天以外的空日：不出卡，照舊「這天沒有你的課。」', async () => {
      await setup({ sessionsByCall: [[at('2027-03-06', '09:00', '週六班')]] });
      (component as unknown as { selectDay: (d: string) => void }).selectDay('2027-03-03');
      fixture.detectChanges();
      expect(selected()).toBe('2027-03-03');
      expect(cardSignal()).toBeNull();
      expect(card()).toBeNull();
      expect(body()).toContain('這天沒有你的課。');
    });

    it('今天有課：不出卡（下一堂不取代今天的課）', async () => {
      await setup({
        sessionsByCall: [
          [at('2027-03-05', '18:00', '今天班'), at('2027-03-06', '09:00', '週六班')],
        ],
      });
      expect(selected()).toBe('2027-03-05');
      expect(cardSignal()).toBeNull();
      expect(card()).toBeNull();
      expect(open()).not.toContain('今天沒有課');
    });

    it('兩週內都沒有：寫明，不放連結', async () => {
      await setup({ sessionsByCall: [[], []] });
      expect(open()).toContain('今天沒有課，兩週內也沒有你的課。');
      expect(fixture.nativeElement.querySelector('[data-goto-next]')).toBeNull();
      expect(card()).toBeNull();
      expect(body()).toContain('這天沒有你的課。');
    });
  });

  describe('網址帶 ?date=（#2500）', () => {
    const selected = () => (component as unknown as { selectedDate: () => string }).selectedDate();

    it('落在那天：換到那一週、選中那天', async () => {
      await setup({ date: '2027-03-16' });
      expect(selected()).toBe('2027-03-16');
      expect((sessionsSpy.mock.calls[0][0] as { dateFrom: string }).dateFrom).toBe('2027-03-15');
    });

    it('格式不對就照舊（今天）', async () => {
      await setup({ date: 'next-week' });
      expect(selected()).toBe('2027-03-05');
    });
  });
});
