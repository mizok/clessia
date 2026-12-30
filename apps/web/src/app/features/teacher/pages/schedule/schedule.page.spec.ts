import { computed, signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { PullToRefreshDirective } from '@shared/directives/pull-to-refresh.directive';
import { provideRouter } from '@angular/router';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NEVER, of, throwError, type Observable } from 'rxjs';
import { vi } from 'vitest';
import { AttendanceService, type EventSessionSummary } from '@core/attendance.service';
import { ContactBookService } from '@core/contact-book.service';
import { ClassLogsService } from '@core/class-logs.service';
import { AcademyExamsService } from '@core/academy-exams.service';
import { SessionsService, type TeacherSessionChange } from '@core/sessions.service';
import { OrgSettingsService } from '@core/org-settings.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { SystemClockService, taipeiDateString } from '@core/system-clock.service';
import { DialogService } from 'primeng/dynamicdialog';

import { SchedulePage } from './schedule.page';

/**
 * 頁面接線（規格 ③④E）。句子對不對由 `schedule.util.spec.ts` 逐狀態守；這裡守：
 * 讀哪幾支、帶什麼參數、每支各自失敗、重試只打失敗那支、時間會走、跳轉落點、鍵盤。
 *
 * 假「現在」：2027-03-05（五）台北 12:00 —— 刻意不是真實今天。上週一 02-22、本週一 03-01。
 */
const NOW = Date.parse('2027-03-05T04:00:00Z');
const TODAY = '2027-03-05';

function s(over: Partial<EventSessionSummary> = {}): EventSessionSummary {
  return {
    eventId: 'e1',
    sessionId: 's1',
    status: 'scheduled',
    isSubstitute: false,
    examCount: 0,
    classId: 'c1',
    className: '國二數學 A 班',
    usesContactBook: true,
    courseName: null,
    teacherName: null,
    campusId: null,
    campusName: '文山旗艦校',
    eventDate: TODAY,
    startTime: '19:00',
    endTime: '20:30',
    enrolledCount: 9,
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

const page = (data: EventSessionSummary[], total = data.length) =>
  of({ data, meta: { total, page: 1, pageSize: 100, totalPages: 1 } });

type Fail = 'sessions' | 'summary' | 'missing' | 'logs' | 'exams' | 'changes';

interface Opts {
  sessions?: EventSessionSummary[];
  /** 回應的 meta.total（模擬伺服器還有下一頁） */
  total?: number;
  changes?: Partial<TeacherSessionChange>[];
  summary?: { date: string; missingCount: number }[];
  fail?: Fail[];
  stall?: boolean;
  responsible?: 'admin' | 'teacher';
  settingsFail?: boolean;
  date?: string;
  /** 還沒登完的考試（academy-exams 列表 todo） */
  exams?: {
    id: string;
    name: string;
    examDate: string;
    classes: { id: string; myAccess: 'edit' | 'read' | 'none' }[];
  }[];
  logs?: {
    classId: string;
    logDate: string;
    publishedAt: string | null;
    notifiedCount: number | null;
  }[];
}

describe('SchedulePage', () => {
  let fixture: ComponentFixture<SchedulePage>;
  let el: HTMLElement;
  const nowMs = signal(NOW);
  const failing = new Set<Fail>();
  const spies = {
    sessions: vi.fn(),
    summary: vi.fn(),
    missing: vi.fn(),
    logs: vi.fn(),
    exams: vi.fn(),
    changes: vi.fn(),
    settingsLoad: vi.fn(),
  };

  const or = <T>(key: Fail, ok: () => Observable<T>) =>
    vi.fn((...args: unknown[]) => {
      void args;
      return failing.has(key) ? throwError(() => new Error('boom')) : ok();
    });

  async function setup(o: Opts = {}) {
    nowMs.set(NOW);
    failing.clear();
    for (const f of o.fail ?? []) failing.add(f);
    spies.sessions = or('sessions', () =>
      o.stall ? NEVER : page(o.sessions ?? [], o.total ?? o.sessions?.length ?? 0),
    );
    spies.summary = or('summary', () => of({ data: o.summary ?? [], meta: { total: 0 } }));
    spies.missing = or('missing', () => of({ data: [] }));
    spies.logs = or('logs', () => of({ data: o.logs ?? [] }));
    spies.exams = or('exams', () => of({ data: o.exams ?? [], meta: { total: 0 } }));
    spies.changes = or('changes', () =>
      of({
        data: (o.changes ?? []).map((c, i) => ({
          id: `x${i}`,
          sessionId: 'sx',
          changeType: 'cancellation',
          summary: '',
          sessionDate: TODAY,
          sessionStartTime: '15:00',
          sessionEndTime: '16:30',
          className: '國三數學 A 班',
          reason: null,
          createdByName: null,
          createdAt: '2027-03-01T00:00:00Z',
          isBatch: false,
          batchId: null,
          substituteDirection: null,
          handedTo: null,
          originalTeacherName: null,
          fromDate: null,
          fromStartTime: null,
          fromEndTime: null,
          makeupForDate: null,
          ...c,
        })),
      }),
    );
    spies.settingsLoad = vi.fn();
    const settings = signal({
      attendanceResponsible: o.responsible ?? 'teacher',
      attendanceRetroactiveDays: 3,
    });
    const status = signal(o.settingsFail ? 'failed' : 'ready');

    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [SchedulePage],
      providers: [
        provideRouter([]),
        {
          provide: SystemClockService,
          useValue: {
            nowEpochMs: nowMs,
            todayTaipei: computed(() => taipeiDateString(nowMs())),
          },
        },
        {
          provide: AttendanceService,
          useValue: { sessions: (...a: unknown[]) => spies.sessions(...a) },
        },
        {
          provide: SessionsService,
          useValue: { listMyChanges: (...a: unknown[]) => spies.changes(...a) },
        },
        {
          provide: ContactBookService,
          useValue: {
            missingSummary: (...a: unknown[]) => spies.summary(...a),
            missing: (...a: unknown[]) => spies.missing(...a),
          },
        },
        { provide: ClassLogsService, useValue: { list: (...a: unknown[]) => spies.logs(...a) } },
        {
          provide: AcademyExamsService,
          useValue: { list: (...a: unknown[]) => spies.exams(...a) },
        },
        {
          provide: OrgSettingsService,
          useValue: { settings, status, load: () => spies.settingsLoad() },
        },
        { provide: OverlayContainerService, useValue: { getContainer: () => null } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(SchedulePage);
    fixture.componentRef.setInput('page', { label: '課表' });
    if (o.date) fixture.componentRef.setInput('date', o.date);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    el = fixture.nativeElement as HTMLElement;
  }

  const text = () => el.textContent?.replace(/\s+/g, ' ') ?? '';
  /** 扣掉 E2 那一列（它本身就寫著讀不到的詞） */
  const textOutsideE2 = () =>
    text().replace(
      el.querySelector('.schedule-page__failed')?.textContent?.replace(/\s+/g, ' ') ?? '',
      '',
    );
  const h1 = () => el.querySelector('h1')?.textContent?.trim();
  const click = (node: Element | null | undefined) => {
    (node as HTMLElement).click();
    fixture.detectChanges();
  };
  const byText = (sel: string, t: string) =>
    [...el.querySelectorAll(sel)].find((n) => n.textContent?.includes(t));
  const weekButtons = () => [...el.querySelectorAll<HTMLButtonElement>('[data-day]')];

  describe('④ 來源與參數', () => {
    // 易用性第 5 線（#2991）：誰負責點名是機構設定，色面下寫出來；老師端只寫白話、不寫「依設定」（擁有者 12-11）
    it('色面下「每堂由行政人員點名。」／「每堂由你點名，上課日後 3 天內可補。」，沒有「依設定」、沒有連結', async () => {
      await setup({ responsible: 'admin', sessions: [s()] });
      const line = () => el.querySelector('[data-part="roll-source"]');
      expect(line()?.textContent?.trim()).toBe('每堂由行政人員點名。');
      expect(line()?.querySelector('a')).toBeNull();
      expect(el.textContent).not.toContain('依設定');
      // 這週只有日到班的課（不逐堂點名）→ 不寫
      await setup({ responsible: 'admin', sessions: [s({ attendanceMode: 'daily_checkin' })] });
      expect(line()).toBeNull();
      await setup({ responsible: 'teacher', sessions: [s()] });
      expect(line()?.textContent?.trim()).toBe('每堂由你點名，上課日後 3 天內可補。');
    });

    it('近兩週課表：上週一～本週日、帶 pageSize=100、要停課', async () => {
      await setup();
      expect(spies.sessions).toHaveBeenCalledWith({
        dateFrom: '2027-02-22',
        dateTo: '2027-03-07',
        statuses: ['scheduled', 'completed', 'cancelled'],
        pageSize: 100,
      });
    });

    it('顯示週在近兩週內不另打；缺漏 summary 打兩週', async () => {
      await setup({ sessions: [s(), s({ sessionId: 's2', eventDate: '2027-03-06' })] });
      // 近兩週裡找得到今天之後的下一堂 → 不查下一週
      expect(spies.sessions).toHaveBeenCalledTimes(1);
      expect(spies.summary).toHaveBeenCalledWith('2027-02-22', '2027-03-07');
    });

    it('近兩週沒有下一堂才查下一週一次（也帶 pageSize）', async () => {
      await setup({ sessions: [] });
      expect(spies.sessions).toHaveBeenCalledTimes(2);
      expect(spies.sessions.mock.calls[1]![0]).toMatchObject({
        dateFrom: '2027-03-08',
        dateTo: '2027-03-14',
        pageSize: 100,
      });
    });

    it('T13：meta.total > data.length 當讀不到（C16），不畫那 20 堂', async () => {
      const many = Array.from({ length: 20 }, (_, i) => s({ sessionId: `s${i}` }));
      await setup({ sessions: many, total: 25 });
      expect(el.querySelector('app-load-failed')).not.toBeNull();
      expect(el.querySelectorAll('[data-session-id]').length).toBe(0);
    });
  });

  describe('讀不到不說謊（T6）', () => {
    it('A1／B11／C16 課表讀不到：頁名、副行一句、不畫七格、不寫沒課／今天沒有課；重試只打課表', async () => {
      await setup({ fail: ['sessions'] });
      expect(h1()).toBe('課表');
      expect(text()).toContain('今天的課沒有讀到。');
      expect(weekButtons()).toHaveLength(0);
      expect(text()).not.toContain('這天沒有你的課');
      expect(text()).not.toContain('今天沒有課');
      expect(text()).not.toContain('沒課');
      expect(text()).toContain('沒有讀到這週的課表，可能是連線問題');
      const before = {
        summary: spies.summary.mock.calls.length,
        sessions: spies.sessions.mock.calls.length,
      };
      failing.clear();
      click(byText('app-load-failed button', '重試'));
      expect(spies.sessions.mock.calls.length).toBeGreaterThan(before.sessions);
      expect(spies.summary.mock.calls.length).toBe(before.summary);
    });

    it.each<[Fail, string, string[]]>([
      ['summary', '聯絡簿沒寫幾則', ['聯絡簿沒寫']],
      ['missing', '聯絡簿沒寫幾則', ['位還沒寫']],
      ['logs', '聯絡簿', ['還沒寫聯絡簿', '聯絡簿寫了']],
      ['exams', '成績登了沒', ['成績未登錄']],
      ['changes', '課務異動', ['這週你的課務異動', '交給']],
    ])('E2 %s 讀不到：列「%s」、不出現禁句、重試只重打那一支', async (key, word, banned) => {
      await setup({
        sessions: [s({ eventDate: '2027-03-04' })],
        summary: [{ date: '2027-03-04', missingCount: 2 }],
        changes: [{ changeType: 'substitute', substituteDirection: 'out', handedTo: '游佩珊' }],
        fail: [key],
      });
      expect(text()).toContain(`沒有讀到${word}`);
      for (const b of banned) expect(textOutsideE2()).not.toContain(b);
      const counts = Object.fromEntries(
        Object.entries(spies).map(([k, v]) => [k, v.mock.calls.length]),
      );
      click(byText('.schedule-page__failed button', '重試'));
      for (const [k, v] of Object.entries(spies)) {
        if (k === key) expect(v.mock.calls.length, k).toBe(counts[k]! + 1);
        else expect(v.mock.calls.length, k).toBe(counts[k]);
      }
    });

    // #3122：課卡的「成績未登錄」連到老師的登分頁
    it('成績未登錄：卡上是連到 /teacher/grades/<考試> 的連結', async () => {
      await setup({
        sessions: [s({ eventDate: '2027-03-04' })],
        date: '2027-03-04',
        exams: [
          {
            id: 'x4',
            name: '第四次小考',
            examDate: '2027-03-04',
            classes: [{ id: 'c1', myAccess: 'edit' }],
          },
        ],
      });
      const link = (fixture.nativeElement as HTMLElement).querySelector<HTMLAnchorElement>(
        '[data-part="exam-todo"]',
      );
      expect(link?.getAttribute('href')).toBe('/teacher/grades/x4');
      expect(link?.textContent).toContain('第四次小考成績未登錄');
    });

    // #3545：點過去也登不了，提醒會永遠掛著。看的是這張卡的班，別班能改不算
    it('這班的成績只能看：卡上不寫「成績未登錄」', async () => {
      await setup({
        sessions: [s({ eventDate: '2027-03-04' })],
        date: '2027-03-04',
        exams: [
          {
            id: 'x4',
            name: '第四次小考',
            examDate: '2027-03-04',
            classes: [
              { id: 'c1', myAccess: 'read' },
              { id: 'c2', myAccess: 'edit' },
            ],
          },
        ],
      });
      expect(text()).not.toContain('成績未登錄');
    });

    // #2924 第五輪 T1：發布後卡片寫「已發布 · 通知了 N 位」，重整後也看得到（讀 class_logs.notified_count）
    it('日誌已發布：卡片寫「已發布 · 通知了 N 位」，不列「日誌寫了，還沒發布」', async () => {
      await setup({
        sessions: [s({ eventDate: '2027-03-04', usesContactBook: false })],
        date: '2027-03-04',
        logs: [
          {
            classId: 'c1',
            logDate: '2027-03-04',
            publishedAt: '2027-03-04T10:00:00Z',
            notifiedCount: 12,
          },
        ],
      });
      expect(text()).toContain('已發布 · 通知了 12 位');
      expect(text()).not.toContain('聯絡簿寫了，還沒發布');
    });

    it('E3 誰負責點名讀不到：列「誰負責點名」、沒有漏點名與點名鈕；重試只重讀設定', async () => {
      await setup({ sessions: [s({ eventDate: '2027-03-04' })], settingsFail: true });
      expect(text()).toContain('沒有讀到誰負責點名');
      expect(text()).not.toContain('漏點名');
      expect(text()).not.toContain('補點名');
      const sessions = spies.sessions.mock.calls.length;
      click(byText('.schedule-page__failed button', '重試'));
      expect(spies.settingsLoad).toHaveBeenCalledTimes(2);
      expect(spies.sessions.mock.calls.length).toBe(sessions);
    });

    it('A0／B10／C15 讀取中：頁名、七格骨架、換週鈕 disabled、不寫沒課', async () => {
      await setup({ stall: true });
      expect(h1()).toBe('課表');
      expect(el.querySelector('[role="status"][aria-label="課表載入中"]')).not.toBeNull();
      expect(el.querySelector<HTMLButtonElement>('[aria-label="下一週"]')!.disabled).toBe(true);
      expect(text()).not.toContain('沒課');
    });
  });

  describe('分頁常駐（#3195）', () => {
    it('pause：回前景（超過 5 分）不重讀；resume：安靜重讀一次——課表不回骨架', async () => {
      await setup();
      const page = fixture.componentInstance;
      const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      try {
        page.onTabPause();
        spies.sessions.mockClear();
        spies.changes.mockClear();
        nowMs.set(NOW + 6 * 60_000);
        document.dispatchEvent(new Event('visibilitychange'));
        fixture.detectChanges();
        expect(spies.sessions).not.toHaveBeenCalled();
        expect(spies.changes).not.toHaveBeenCalled();

        page.onTabResume();
        fixture.detectChanges();
        expect(spies.changes).toHaveBeenCalledTimes(1);
        expect(el.querySelector('[role="status"][aria-label="課表載入中"]')).toBeNull();
      } finally {
        visible.mockRestore();
        nowMs.set(NOW);
      }
    });
  });

  describe('畫面', () => {
    it('A3＋接下來那堂黑框排第一、C1 動作；日標題「3/5（五） 今天 1 堂」', async () => {
      await setup({
        sessions: [s(), s({ sessionId: 's0', startTime: '10:00', endTime: '11:00' })],
      });
      expect(h1()).toBe('下一堂 19:00 國二數學 A 班，還有 7 小時。');
      const cards = [...el.querySelectorAll('[data-session-id]')];
      expect(cards[0]!.getAttribute('data-session-id')).toBe('s1');
      expect(cards[0]!.classList).toContain('schedule-page__session--next');
      expect(el.querySelector('[data-day-title]')!.textContent!.replace(/\s+/g, ' ').trim()).toBe(
        '3/5（五） 今天2 堂',
      );
    });

    // #2754：跨月那週 375 寬放大字時「11/30」「12/1」黏在一起；手機改跟管理端日期條同一條規則
    it('手機週條：跨月那週只有 1 號寫 M/d', async () => {
      const mobileDates = () =>
        weekButtons().map((b) => b.querySelector('.wide\\:hidden')?.textContent?.trim());
      await setup({ sessions: [], date: '2027-03-31' }); // 3/29–4/4，含 4/1
      expect(mobileDates()).toEqual(['29', '30', '31', '4/1', '2', '3', '4']);
    });

    it('手機週條：這週沒有 1 號，第一格寫 M/d；沒課寫「—」', async () => {
      const mobileDates = () =>
        weekButtons().map((b) => b.querySelector('.wide\\:hidden')?.textContent?.trim());
      await setup({ sessions: [], date: '2027-03-10' }); // 3/8–3/14，沒有 1 號
      expect(mobileDates()).toEqual(['3/8', '9', '10', '11', '12', '13', '14']);
      const counts = weekButtons().map((b) =>
        b.querySelector('.schedule-page__weekbar-count .wide\\:hidden')?.textContent?.trim(),
      );
      expect(counts).toEqual(Array(7).fill('—'));
      // 桌機那份仍寫「沒課」
      const desktop = weekButtons().map((b) =>
        b.querySelector('.schedule-page__weekbar-count .wide\\:inline')?.textContent?.trim(),
      );
      expect(desktop).toEqual(Array(7).fill('沒課'));
    });

    it('有課的那天手機寫「N 堂」', async () => {
      await setup({ sessions: [s()] });
      const today = weekButtons().find((b) => b.getAttribute('data-day') === '2027-03-05')!;
      expect(today.querySelector('.schedule-page__weekbar-count')?.textContent?.trim()).toBe(
        '1 堂',
      );
    });

    it('A9 待辦點了：換到最早那天、日標題拿到焦點', async () => {
      await setup({
        sessions: [s()],
        summary: [{ date: '2027-02-26', missingCount: 2 }],
      });
      const link = el.querySelector('[data-todo="book"]');
      expect(link!.textContent).toContain('2 則聯絡簿沒寫 · 2/26（五）');
      click(link);
      await fixture.whenStable();
      fixture.detectChanges();
      expect(weekButtons()[0]!.getAttribute('data-day')).toBe('2027-02-22');
      expect(el.querySelector('[data-day-title]')!.textContent).toContain('2/26（五）');
      expect(document.activeElement).toBe(el.querySelector('[data-day-title]'));
    });

    it('B5／C11／D4：交出去的那天「請人代」、清單一列、異動節一則；不算堂數', async () => {
      await setup({
        changes: [{ changeType: 'substitute', substituteDirection: 'out', handedTo: '游佩珊' }],
      });
      const today = weekButtons().find((b) => b.dataset['day'] === TODAY)!;
      expect(today.textContent).toContain('請人代');
      expect(today.getAttribute('aria-label')).toBe('週五 3/5（今天） 1 堂請人代課');
      expect(el.querySelector('[data-aside="handed"]')!.textContent).toContain('交給游佩珊代課');
      expect(
        el.querySelector('.schedule-page__change')!.textContent!.replace(/\s+/g, ' ').trim(),
      ).toBe('請人代課3/5 15:00 國三數學 A 班 · 游佩珊');
      expect(h1()).toBe('今天的課交給游佩珊代。');
      expect(el.querySelector('[data-day-title]')!.textContent).not.toContain('堂');
    });

    it('C14：別天沒課「這天沒有你的課。」；C12：今天沒課給下一堂卡', async () => {
      await setup({ sessions: [s({ eventDate: '2027-03-03' })] });
      expect(el.querySelector('[data-upcoming-card]')).toBeNull();
      expect(text()).toContain('這天沒有你的課。');
      await setup({ sessions: [s({ eventDate: '2027-03-06', startTime: '10:00' })] });
      expect(el.querySelector('[data-upcoming-card]')!.textContent).toContain('下一堂 · 3/6（六）');
    });

    it('E1：?date= 落在那天；格式不對當沒帶', async () => {
      await setup({ date: '2027-03-10' });
      expect(el.querySelector('[data-day-title]')!.textContent).toContain('3/10（三）');
      await setup({ date: '3/10' });
      expect(el.querySelector('[data-day-title]')!.textContent).toContain('3/5（五） 今天');
    });
  });

  describe('換週與鍵盤（T5、T8）', () => {
    it('› 換到下一週：區間換、「本週」出現；按「本週」回來、消失', async () => {
      await setup();
      expect(el.querySelector('[data-this-week]')).toBeNull();
      click(el.querySelector('[aria-label="下一週"]'));
      expect(el.querySelector('[data-week-row]')!.textContent).toContain('3/8–3/14');
      click(el.querySelector('[data-this-week]'));
      expect(el.querySelector('[data-week-row]')!.textContent).toContain('3/1–3/7');
      expect(el.querySelector('[data-this-week]')).toBeNull();
    });

    it('roving tabindex：只有選中日 tabindex=0；週日按 → 換到下一週週一', async () => {
      await setup({ date: '2027-03-07' });
      expect(
        weekButtons()
          .filter((b) => b.tabIndex === 0)
          .map((b) => b.dataset['day']),
      ).toEqual(['2027-03-07']);
      weekButtons()
        .at(-1)!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      fixture.detectChanges();
      expect(weekButtons()[0]!.dataset['day']).toBe('2027-03-08');
      expect(weekButtons()[0]!.getAttribute('aria-pressed')).toBe('true');
      await fixture.whenStable();
      expect((document.activeElement as HTMLElement | null)?.dataset['day']).toBe('2027-03-08');
    });

    it('今天 aria-current="date"、選中 aria-pressed', async () => {
      await setup();
      const today = weekButtons().find((b) => b.dataset['day'] === TODAY)!;
      expect(today.getAttribute('aria-current')).toBe('date');
      expect(today.getAttribute('aria-pressed')).toBe('true');
    });
  });

  describe('E5 時間會走', () => {
    it('分鐘一變重算色面：18:44 → 19:00 翻成上課中', async () => {
      await setup({ sessions: [s()] });
      nowMs.set(Date.parse('2027-03-05T10:44:00Z'));
      fixture.detectChanges();
      expect(h1()).toBe('下一堂 19:00 國二數學 A 班，還有 16 分。');
      nowMs.set(Date.parse('2027-03-05T11:00:00Z'));
      fixture.detectChanges();
      expect(h1()).toBe('國二數學 A 班 上課中，還有 1 小時 30 分下課。');
    });

    it('跨午夜：整頁重讀、選中日移到新的今天', async () => {
      await setup({ sessions: [s()] });
      const calls = spies.sessions.mock.calls.length;
      nowMs.set(Date.parse('2027-03-05T16:01:00Z')); // 台北 03-06 00:01
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(spies.sessions.mock.calls.length).toBeGreaterThan(calls);
      expect(el.querySelector('[data-day-title]')!.textContent).toContain('3/6（六） 今天');
    });

    it('色面有掛重新整理：標題列鈕安靜重讀課表、下拉 directive 在色面上', async () => {
      await setup({ sessions: [s()] });
      const sessions = spies.sessions.mock.calls.length;
      fixture.nativeElement.querySelector('app-page-open [data-testid="refresh"]').click();
      fixture.detectChanges();
      expect(spies.sessions.mock.calls.length).toBeGreaterThan(sessions);
      expect(h1()).toBe('下一堂 19:00 國二數學 A 班，還有 7 小時。');
      expect(fixture.debugElement.query(By.directive(PullToRefreshDirective)).name).toBe(
        'app-page-open',
      );
    });

    it('開著每 30 秒安靜重讀課表與課務異動，課照樣顯示', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        await setup({ sessions: [s()] });
        const sessions = spies.sessions.mock.calls.length;
        const changes = spies.changes.mock.calls.length;
        vi.advanceTimersByTime(30_000);
        fixture.detectChanges();
        expect(spies.sessions.mock.calls.length).toBeGreaterThan(sessions);
        expect(spies.changes.mock.calls.length).toBeGreaterThan(changes);
        expect(h1()).toBe('下一堂 19:00 國二數學 A 班，還有 7 小時。');

        // 下一輪回應還沒到：畫面仍是舊的課，不退回讀取中
        spies.sessions = vi.fn(() => NEVER);
        vi.advanceTimersByTime(30_000);
        fixture.detectChanges();
        expect(spies.sessions).toHaveBeenCalled();
        expect(h1()).toBe('下一堂 19:00 國二數學 A 班，還有 7 小時。');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('E4 寫入後', () => {
    it('聯絡簿寫過：重讀課表、缺漏、日誌，不重讀異動與成績', async () => {
      await setup({ sessions: [s({ eventDate: '2027-03-04' })], date: '2027-03-04' });
      const dialog = fixture.debugElement.injector.get(DialogService);
      let close!: (v: unknown) => void;
      vi.spyOn(dialog, 'open').mockReturnValue({
        onClose: { subscribe: (fn: (v: unknown) => void) => (close = fn) },
      } as never);
      const opener = el.querySelector<HTMLElement>('[data-action="book"]')!;
      opener.focus();
      click(opener);
      const before = Object.fromEntries(
        Object.entries(spies).map(([k, v]) => [k, v.mock.calls.length]),
      );
      opener.blur();
      close(true);
      expect(document.activeElement).toBe(opener);
      expect(spies.sessions.mock.calls.length).toBeGreaterThan(before['sessions']!);
      expect(spies.summary.mock.calls.length).toBeGreaterThan(before['summary']!);
      expect(spies.logs.mock.calls.length).toBeGreaterThan(before['logs']!);
      expect(spies.changes.mock.calls.length).toBe(before['changes']);
      expect(spies.exams.mock.calls.length).toBe(before['exams']);
    });
  });
});
