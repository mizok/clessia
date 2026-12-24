import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { PullToRefreshDirective } from '@shared/directives/pull-to-refresh.directive';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { NEVER, Subject, of, throwError, type Observable } from 'rxjs';
import { afterEach, vi } from 'vitest';

import { ChildScopeService } from '@core/child-scope.service';
import { ParentApplicationsService } from '@core/parent-applications.service';
import { ParentAttendanceService } from '@core/parent-attendance.service';
import { ParentBillingService } from '@core/parent-billing.service';
import { ParentGradesService } from '@core/parent-grades.service';
import { ParentSessionsService, type ParentSession } from '@core/parent-sessions.service';
import { SystemClockService } from '@core/system-clock.service';
import { MessageService } from 'primeng/api';
import { DashboardComponent } from './dashboard.component';

// 固定時鐘：2026-10-22（週四）台北 15:00
const NOW = Date.parse('2026-10-22T07:00:00Z');
const TODAY = '2026-10-22';
/** 時鐘走動的 spec 改它（create() 會重設） */
let clockNow = NOW;

const ses = (date: string, over: Partial<ParentSession> = {}): ParentSession => ({
  sessionId: `s-${date}`,
  date,
  startTime: '17:00:00',
  endTime: '19:00:00',
  status: 'scheduled',
  classId: 'c1',
  className: '國三數學',
  courseName: null,
  campusId: 'campus-1',
  campusName: '中正校',
  usesContactBook: false,
  campusPhone: null,
  campusBusinessHours: null,
  classroomName: null,
  teacherName: '王',
  isSubstitute: false,
  originalTeacherName: null,
  examCount: 0,
  examNames: [],
  changes: [],
  attendance: null,
  ...over,
});

describe('DashboardComponent（A6 p-dashboard）', () => {
  let fixture: ComponentFixture<DashboardComponent>;
  let load: ReturnType<typeof vi.fn>;
  let setActiveChild: ReturnType<typeof vi.fn>;
  let activeChildId: ReturnType<typeof signal<string | null>>;
  /** 目前選中孩子的名字；換孩子的 spec 改它 */
  let activeName: ReturnType<typeof signal<string>>;
  /** 各 API 被打了幾次：重試只能重打那一節，其他節的次數不能增加 */
  let calls: Record<string, number>;

  function create(
    opts: {
      sessionsFail?: boolean;
      checkin?: string;
      totalDue?: number;
      /** 換掉課表回應（換孩子、指定課堂時用） */
      sessions?: (childId: string) => Observable<{ data: ParentSession[] }>;
      /** 目錄（加選推薦）；預設空 */
      catalog?: unknown[];
      /** 帳單 meta 各孩子的待繳（多孩子時其他孩子的提示，#2621 C-19） */
      dueByChild?: Record<string, number>;
      kids?: Array<{ id: string; name: string }>;
      /** 近 7 天的成績列（只有考試那一節有東西時用） */
      scores?: unknown[];
      /** 換掉成績回應（讓它先失敗再成功時用） */
      scoresResponse?: () => Observable<unknown>;
      /** 近兩週的作業（教務日誌）；預設一則 */
      logs?: unknown[];
      /** 個人聯絡簿；預設沒有 */
      book?: unknown[];
      bookFail?: boolean;
      /** 帳單 meta 覆寫（到期日、逾期、怎麼繳） */
      meta?: Record<string, unknown>;
      billingFail?: (childId: string) => boolean;
      checkinFail?: boolean;
      sign?: () => Observable<unknown>;
      /** 學生帳號 v1：學生本人登入 */
      self?: boolean;
    } = {},
  ) {
    clockNow = NOW;
    load = vi.fn();
    setActiveChild = vi.fn();
    activeChildId = signal<string | null>(null);
    activeName = signal('林子晴');
    TestBed.configureTestingModule({
      imports: [DashboardComponent],
      providers: [
        provideRouter([]),
        MessageService,
        {
          provide: ChildScopeService,
          useValue: {
            load,
            // 不能留 `[]`：「0 個孩子卻有 activeChildId」是不存在的狀態（#749 的 gate 會擋掉）
            children: () => opts.kids ?? [{ id: 'child-1', name: '林子晴' }],
            activeChildId: activeChildId.asReadonly(),
            activeChild: () => ({ id: 'child-1', name: activeName() }),
            status: () => 'ready' as const,
            canSwitch: () => (opts.kids?.length ?? 1) > 1,
            isSelf: () => !!opts.self,
            bandName() {
              return opts.self ? '' : (this.activeChild()?.name ?? '');
            },
            setActiveChild,
          },
        },
        {
          provide: SystemClockService,
          useValue: { nowEpochMs: () => clockNow, todayTaipei: () => TODAY },
        },
        {
          provide: ParentSessionsService,
          useValue: {
            list: (childId: string) =>
              opts.sessions
                ? opts.sessions(childId)
                : opts.sessionsFail
                  ? throwError(() => new Error('boom'))
                  : of({
                      data: [
                        ses(TODAY, { examCount: 1, examNames: ['第四次小考'] }),
                        ses('2026-10-24', { status: 'cancelled', className: '國三英文' }),
                      ],
                    }),
            homework: () =>
              of({
                data: opts.logs ?? [
                  {
                    id: 'l1',
                    classId: 'c1',
                    className: '國三數學',
                    logDate: '2026-10-21',
                    homework: '講義 p.34',
                  },
                ],
              }),
            contactBook: () =>
              opts.bookFail ? throwError(() => new Error('boom')) : of({ data: opts.book ?? [] }),
            signContactBook: () => (opts.sign ? opts.sign() : of({})),
          },
        },
        {
          provide: ParentAttendanceService,
          useValue: {
            checkins: () =>
              opts.checkinFail
                ? throwError(() => new Error('boom'))
                : of({
                    data: opts.checkin ? [{ date: TODAY, time: opts.checkin }] : [],
                    dailyCheckinCampusIds: ['campus-1'],
                  }),
          },
        },
        {
          provide: ParentBillingService,
          useValue: {
            list: (q: { childId: string }) =>
              opts.billingFail?.(q.childId)
                ? throwError(() => new Error('boom'))
                : of({
                    data: [
                      {
                        id: 'i1',
                        invoiceNo: null,
                        issuedAt: '2026-10-01',
                        dueDate: '2026-10-24',
                        status: 'unpaid',
                        voidedAt: null,
                        total: 4800,
                        netPaid: 0,
                        items: [{}, {}],
                        payments: [],
                        createdAt: '2026-10-01',
                      },
                    ],
                    meta: {
                      total: 1,
                      page: 1,
                      pageSize: 50,
                      totalDue: opts.dueByChild?.[q.childId] ?? opts.totalDue ?? 4800,
                      counts: { pending: 2, paid: 0, voided: 0 },
                      overdueSince: opts.dueByChild ? '2026-10-10' : null,
                      nextDue: '2026-10-24',
                      paymentInfo: [],
                      contacts: [],
                      ...opts.meta,
                    },
                  }),
          },
        },
        {
          provide: ParentGradesService,
          useValue: {
            list: () =>
              opts.scoresResponse
                ? opts.scoresResponse()
                : of({
                    data: opts.scores ?? [],
                    meta: { total: 0, page: 1, pageSize: 50, recentCount: 0, periods: [] },
                  }),
          },
        },
        {
          provide: ParentApplicationsService,
          useValue: { catalog: () => of({ data: opts.catalog ?? [] }) },
        },
      ],
    });
    fixture = TestBed.createComponent(DashboardComponent);
    calls = { sessions: 0, checkins: 0, invoices: 0, scores: 0, logs: 0, book: 0, catalog: 0 };
    const count = (token: unknown, method: string, name: string) => {
      const svc = TestBed.inject(token as never) as Record<string, (...a: unknown[]) => unknown>;
      const orig = svc[method]!;
      svc[method] = (...a: unknown[]) => {
        calls[name]!++;
        return orig(...a);
      };
    };
    count(ParentSessionsService, 'list', 'sessions');
    count(ParentSessionsService, 'homework', 'logs');
    count(ParentSessionsService, 'contactBook', 'book');
    count(ParentAttendanceService, 'checkins', 'checkins');
    count(ParentBillingService, 'list', 'invoices');
    count(ParentGradesService, 'list', 'scores');
    count(ParentApplicationsService, 'catalog', 'catalog');
    fixture.componentRef.setInput('page', {
      label: '首頁',
      relativePath: '',
      absolutePath: '',
      role: undefined,
      icon: '',
      showInMenu: true,
    });
    fixture.detectChanges();
    activeChildId.set('child-1');
    fixture.detectChanges();
  }

  const el = () => fixture.nativeElement as HTMLElement;

  it('進頁觸發孩子清單載入', () => {
    create();
    expect(load).toHaveBeenCalledTimes(1);
  });

  /** #749 接線測試：斷言內容在 gate **裡面**，不只是 gate 存在 */
  it('頁面內容包在 app-child-scope-gate 裡（#749）', () => {
    create();
    expect(el().querySelector('app-child-scope-gate .dashboard__content')).toBeTruthy();
  });

  it('開場句：還沒到班時寫幾點有課；有刷卡寫幾點到', () => {
    create();
    expect(el().querySelector('h1')?.textContent).toContain('還沒到，17:00 有課。');
    TestBed.resetTestingModule();
    create({ checkin: '16:41' });
    expect(el().querySelector('h1')?.textContent).toContain('16:41 到班了。');
  });

  describe('學生本人（學生帳號 v1）', () => {
    it('色面不寫名字，直接一句', () => {
      create({ self: true });
      expect(el().querySelector('h1')?.textContent?.trim()).toBe('還沒到，17:00 有課。');
    });

    it('不放錢、不打帳單與報名目錄（API 也只給家長）', () => {
      create({ self: true });
      expect(calls['invoices']).toBe(0);
      expect(calls['catalog']).toBe(0);
      expect(el().querySelector('.dashboard__pay')).toBeNull();
      expect(el().textContent).not.toContain('帳單');
      expect(el().textContent).not.toContain('待繳');
      expect(el().querySelector('app-push-prompt')).toBeNull();
    });

    it('今天的課、聯絡簿、考試照常；沒有「請假」', () => {
      create({ self: true });
      expect(el().textContent).toContain('今天的課');
      expect(el().textContent).toContain('最新聯絡簿');
      expect(el().querySelector('.dashboard__exam')).not.toBeNull();
      expect(
        [...el().querySelectorAll('a')].some((a) => a.textContent?.trim().endsWith('請假')),
      ).toBe(false);
    });
  });

  it('C2 待繳條：金額、到期日、3 天內「N 天後到期」', () => {
    create();
    const pay = el().querySelector('.dashboard__pay')!;
    expect(pay.textContent).toContain('4,800');
    expect(pay.textContent).toContain('10/24（六）到期');
    expect(pay.textContent).toContain('2 天後到期');
  });

  it('今天的課帶「有小考」；考試與成績列出今天要考的考試名稱', () => {
    create();
    expect(el().textContent).toContain('今天的課');
    expect(el().querySelector('.dashboard__lesson')?.textContent).toContain('有小考');
    expect(el().querySelector('.dashboard__exam')?.textContent).toContain('國三數學 · 第四次小考');
    expect(el().querySelector('.dashboard__exam')?.textContent).toContain('今天考');
  });

  it('聯絡簿卡片：班名、日期、作業', () => {
    create();
    expect(el().querySelector('.dashboard__log')?.textContent).toContain('講義 p.34');
  });

  it('課表讀不到：那一節說讀不到，其他節照常', () => {
    create({ sessionsFail: true });
    expect(el().textContent).toContain('沒有讀到課表');
    expect(el().querySelector('.dashboard__pay')).toBeTruthy();
  });

  const clickRetry = () => {
    const retry = Array.from(el().querySelectorAll('app-load-failed button')).find((b) =>
      b.textContent?.includes('重試'),
    ) as HTMLButtonElement;
    retry.click();
    fixture.detectChanges();
  };

  it('課表讀不到：按重試只重打課表，成功後那一節換成課，其他節不被清掉（C-29）', () => {
    let n = 0;
    create({
      sessions: () =>
        ++n === 1
          ? throwError(() => new Error('boom'))
          : of({ data: [ses(TODAY, { className: '國三數學' })] }),
    });
    expect(el().textContent).toContain('沒有讀到課表');
    clickRetry();
    // 只重打課表：其他五支各自仍只被打過一次，整頁沒有重載
    expect(calls).toEqual({
      sessions: 2,
      checkins: 1,
      invoices: 1,
      scores: 1,
      logs: 1,
      book: 1,
      catalog: 1,
    });
    expect(el().textContent).not.toContain('沒有讀到課表');
    expect(el().querySelector('.dashboard__lesson')?.textContent).toContain('國三數學');
    expect(el().querySelector('.dashboard__pay')).toBeTruthy();
  });

  it('成績讀不到：按重試只重打成績，成功後考試那一節出現，其他節不動（C-29）', () => {
    let n = 0;
    create({
      scoresResponse: () =>
        ++n === 1
          ? throwError(() => new Error('boom'))
          : of({
              data: [
                {
                  id: 's1',
                  type: 'school_exam',
                  examName: '第三次小考',
                  examDate: '2026-10-20',
                  subjectName: null,
                  className: '國三數學',
                  createdAt: '2026-10-20T08:00:00Z',
                  score: 80,
                  totalScore: 100,
                  status: 'scored',
                  description: null,
                  teacherName: null,
                  recordedByName: null,
                },
              ],
              meta: { total: 1, page: 1, pageSize: 50, recentCount: 1, periods: [] },
            }),
    });
    expect(el().textContent).toContain('沒有讀到成績');
    clickRetry();
    expect(calls).toEqual({
      sessions: 1,
      checkins: 1,
      invoices: 1,
      scores: 2,
      logs: 1,
      book: 1,
      catalog: 1,
    });
    expect(el().textContent).not.toContain('沒有讀到成績');
    expect(el().textContent).toContain('第三次小考');
    expect(el().querySelector('.dashboard__pay')).toBeTruthy();
  });

  // ── #1837 二讀 ──

  it('換孩子：上一個孩子的回應晚到，不能蓋掉新孩子的內容', () => {
    const late = new Subject<{ data: ParentSession[] }>();
    create({
      sessions: (childId) =>
        childId === 'child-1' ? late : of({ data: [ses(TODAY, { className: '國二理化' })] }),
    });
    activeChildId.set('child-2');
    fixture.detectChanges();
    expect(el().querySelector('.dashboard__lesson')?.textContent).toContain('國二理化');

    late.next({ data: [ses(TODAY, { className: '上一個孩子的課' })] });
    late.complete();
    fixture.detectChanges();
    expect(el().querySelector('.dashboard__lesson')?.textContent).toContain('國二理化');
    expect(el().textContent).not.toContain('上一個孩子的課');
  });

  /**
   * #1978 後續（計畫席 10-23）：A→B→A，先回第二次 A、B 晚到。防護在 `load()` 回應裡比對
   * `activeChildId() !== childId`（dashboard.component.ts），不是取消請求。
   */
  it('#1978 A→B→A：B 晚到的回應不蓋掉現在的 A', () => {
    const calls: Array<{ childId: string; subject: Subject<{ data: ParentSession[] }> }> = [];
    create({
      sessions: (childId) => {
        const subject = new Subject<{ data: ParentSession[] }>();
        calls.push({ childId, subject });
        return subject;
      },
    });
    activeChildId.set('child-2');
    fixture.detectChanges();
    activeChildId.set('child-1');
    fixture.detectChanges();
    expect(calls.map((c) => c.childId)).toEqual(['child-1', 'child-2', 'child-1']);

    calls[2].subject.next({ data: [ses(TODAY, { className: 'A 的課' })] });
    calls[2].subject.complete();
    calls[1].subject.next({ data: [ses(TODAY, { className: 'B 的課' })] }); // B 晚到
    calls[1].subject.complete();
    fixture.detectChanges();

    expect(el().querySelector('.dashboard__lesson')?.textContent).toContain('A 的課');
    expect(el().textContent).not.toContain('B 的課');
  });

  it('C4 沒有待繳 → 不出待繳條，一行「目前沒有待繳的帳單。」＋看帳單', () => {
    create({ totalDue: 0 });
    expect(el().querySelector('.dashboard__pay')).toBeNull();
    const line = el().querySelector('.dashboard__no-due')!;
    expect(line.textContent?.replace(/\s+/g, ' ').trim()).toBe('目前沒有待繳的帳單。看帳單');
    expect(line.querySelector('a')?.getAttribute('href')).toBe('/parent/payments');
  });

  it('代課的課寫「林 老師代課」', () => {
    create({
      sessions: () => of({ data: [ses(TODAY, { teacherName: '林', isSubstitute: true })] }),
    });
    expect(el().querySelector('.dashboard__lesson')?.textContent).toContain('林 老師代課');
  });

  it('正在上的課帶「上課中」；還沒開始的不帶', () => {
    create({
      sessions: () =>
        of({
          data: [
            ses(TODAY, { sessionId: 'now', startTime: '14:00:00', endTime: '16:00:00' }),
            ses(TODAY, { sessionId: 'later' }),
          ],
        }),
    });
    const rows = el().querySelectorAll('.dashboard__lesson');
    expect(rows[0].textContent).toContain('上課中');
    expect(rows[1].textContent).not.toContain('上課中');
  });

  // #1100 #44（使用者 10-23 裁定）：課堂詳情帶孩子上課分校的電話；沒有電話就整列不出現
  it('課堂詳情：有分校電話 → 顯示並可撥打；沒有 → 不出現那一列', () => {
    create();
    // jsdom 沒有 <dialog>.showModal
    const dialog = el().querySelector('dialog')! as HTMLDialogElement;
    dialog.showModal = vi.fn();
    const c = fixture.componentInstance as unknown as { open: (d: unknown) => void };
    c.open({ kind: 'session', session: ses(TODAY, { campusPhone: '02-2930-1234' }) });
    fixture.detectChanges();
    const link = el().querySelector<HTMLAnchorElement>('[data-part="campus-phone"] a');
    expect(link?.textContent?.trim()).toBe('02-2930-1234');
    expect(link?.getAttribute('href')).toBe('tel:02-2930-1234');

    c.open({ kind: 'session', session: ses(TODAY, { campusPhone: null }) });
    fixture.detectChanges();
    expect(el().querySelector('[data-part="campus-phone"]')).toBeNull();
  });

  it('課堂詳情：分校填了營業時間 → 電話下一列寫出來；沒填 → 沒有那一列（#2677）', () => {
    create();
    const dialog = el().querySelector('dialog')! as HTMLDialogElement;
    dialog.showModal = vi.fn();
    const c = fixture.componentInstance as unknown as { open: (d: unknown) => void };
    c.open({
      kind: 'session',
      session: ses(TODAY, {
        campusPhone: '02-2930-1234',
        campusBusinessHours: '週一至週五 14:00–21:00',
      }),
    });
    fixture.detectChanges();
    expect(el().querySelector('[data-part="campus-hours"]')?.textContent?.trim()).toBe(
      '週一至週五 14:00–21:00',
    );

    c.open({ kind: 'session', session: ses(TODAY, { campusPhone: '02-2930-1234' }) });
    fixture.detectChanges();
    expect(el().querySelector('[data-part="campus-hours"]')).toBeNull();
  });

  it('詳情對話框：共用殼的 h2 是可及名稱、副標是日期時段；動作在 sticky 底部（#2290）', () => {
    create();
    const dialog = el().querySelector('dialog')! as HTMLDialogElement;
    dialog.showModal = vi.fn();
    const c = fixture.componentInstance as unknown as { open: (d: unknown) => void };
    c.open({ kind: 'session', session: ses(TODAY) });
    fixture.detectChanges();
    const h2 = dialog.querySelector('h2')!;
    expect(dialog.getAttribute('aria-labelledby')).toBe(h2.id);
    expect(dialog.querySelector('[data-part="dialog-context"]')!.textContent?.trim()).toMatch(
      /\d\d:\d\d–\d\d:\d\d$/,
    );
    const foot = dialog.querySelector('.form-dialog__footer')!;
    expect(foot.textContent).toContain('到班紀錄');
    expect(foot.textContent).toContain('幫林子晴請假');
    expect(foot.textContent).toContain('關閉');
  });

  it('詳情對話框：點背景才關，點裡面的內容不關', () => {
    create();
    const c = fixture.componentInstance as unknown as {
      closeDetail: () => void;
      onDialogClick: (e: MouseEvent) => void;
    };
    const close = vi.spyOn(c, 'closeDetail').mockImplementation(() => undefined);
    const dialog = el().querySelector('dialog')!;
    const inner = document.createElement('div');
    dialog.appendChild(inner);

    inner.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(close).not.toHaveBeenCalled();
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(close).toHaveBeenCalledTimes(1);
  });

  // #1983：骨架只蓋清單，標題列不跟著換孩子重建 —— appTextSwap 才播得出來
  describe('分頁常駐（#3195）', () => {
    it('pause：回前景（超過 5 分）不重讀；resume：安靜重讀一次——課表不回骨架', () => {
      create();
      const page = fixture.componentInstance;
      const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
      try {
        page.onTabPause();
        const before = calls['sessions'];
        document.dispatchEvent(new Event('visibilitychange'));
        fixture.detectChanges();
        expect(calls['sessions']).toBe(before);

        page.onTabResume();
        fixture.detectChanges();
        expect(calls['sessions']).toBe(before + 1);
        expect(el().querySelector('app-skeleton')).toBeNull();
      } finally {
        visible.mockRestore();
        now.mockRestore();
      }
    });

    it('離開期間換了孩子：回來看到的是新孩子的資料', () => {
      const asked: string[] = [];
      create({ sessions: (childId) => (asked.push(childId), of({ data: [ses(TODAY)] })) });
      const page = fixture.componentInstance;
      page.onTabPause();
      activeChildId.set('child-2');
      page.onTabResume();
      fixture.detectChanges();
      expect(asked.at(-1)).toBe('child-2');
    });
  });

  describe('換孩子時標題列換字（#1983）', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
    });

    it('h2 與「N 堂」不重建；載入中是不含 A 資料的中性標題，B 的資料回來才換字', async () => {
      vi.stubGlobal('matchMedia', () => ({ matches: false }));
      const animated: HTMLElement[] = [];
      (HTMLElement.prototype as unknown as { animate: unknown }).animate = function (
        this: HTMLElement,
      ) {
        animated.push(this);
        return { cancel: vi.fn(), finished: new Promise(() => undefined) };
      };
      const second = new Subject<{ data: ParentSession[] }>();
      create({
        sessions: (childId) => (childId === 'child-1' ? of({ data: [ses(TODAY)] }) : second),
      });
      await fixture.whenStable();
      const flush = async () => {
        fixture.detectChanges();
        await Promise.resolve(); // MutationObserver 回呼
        await Promise.resolve(); // 合成一次換字的 microtask
      };
      await flush(); // 第一次載入那一下換字的觀察者回呼
      const h2 = el().querySelector('#dash-today') as HTMLElement;
      const count = h2.parentElement!.querySelector('span[apptextswap]') as HTMLElement;
      expect(h2.textContent?.trim()).toBe('今天的課');
      expect(count.textContent?.trim()).toBe('1 堂');

      activeChildId.set('child-2');
      await flush();
      // 載入中：清單換成骨架；標題列是同一個元素，但不能還寫著 A 的「今天的課」／「1 堂」（#1978 資料標錯孩子）
      expect(el().querySelector('app-skeleton')).not.toBeNull();
      expect(el().querySelector('#dash-today')).toBe(h2);
      expect(h2.textContent?.trim()).toBe('接下來的課');
      expect(count.textContent?.trim()).toBe('');
      animated.length = 0;

      second.next({ data: [ses(TODAY), ses(TODAY, { sessionId: 's-2', startTime: '19:30:00' })] });
      second.complete();
      await flush();
      expect(el().querySelector('#dash-today')).toBe(h2);
      expect(h2.textContent?.trim()).toBe('今天的課');
      expect(animated).toContain(h2);
      expect(count.textContent?.trim()).toBe('2 堂');
      expect(animated).toContain(count);
    });
  });

  // ── #2735 重做（規格 kb/wiki/specs/parent/dashboard.md）：接線測試；狀態文案的表格測在 dashboard.util.spec ──

  const text = (sel: string) => el().querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim();
  /** h1 第二行（名字之後）；沒有第二行 → undefined */
  const statusTitle = () =>
    el().querySelector('h1')?.innerHTML.includes('<br')
      ? text('h1')!.replace(/^林子晴\s*/, '')
      : undefined;
  /** 色面副行：page-open 的 <p> */
  const statusSub = () => text('app-page-open h1 + p');
  const openDetail = (d: unknown) => {
    (el().querySelector('dialog') as HTMLDialogElement).showModal = vi.fn();
    (fixture.componentInstance as unknown as { open: (d: unknown) => void }).open(d);
    fixture.detectChanges();
  };

  describe('③A 色面', () => {
    it('色面有掛重新整理：標題列鈕重讀、下拉 directive 在色面上', () => {
      create({ sessions: () => of({ data: [ses(TODAY)] }) });
      const before = calls['checkins'];
      el().querySelector<HTMLButtonElement>('app-page-open [data-testid="refresh"]')!.click();
      fixture.detectChanges();
      expect(calls['checkins']).toBe(before + 1);
      expect(statusTitle()).toBe('還沒到，17:00 有課。');
      expect(fixture.debugElement.query(By.directive(PullToRefreshDirective)).name).toBe(
        'app-page-open',
      );
    });

    it('開著每 60 秒安靜重讀：到班紀錄重打、開場句不清回骨架', () => {
      vi.useFakeTimers();
      try {
        let pending = false;
        create({
          sessions: () => (pending ? NEVER : of({ data: [ses(TODAY)] })),
        });
        expect(statusTitle()).toBe('還沒到，17:00 有課。');
        pending = true; // 這一輪的課表遲遲不回
        const before = calls['checkins'];
        vi.advanceTimersByTime(60_000);
        fixture.detectChanges();
        expect(calls['checkins']).toBe(before + 1);
        expect(statusTitle()).toBe('還沒到，17:00 有課。');
      } finally {
        vi.useRealTimers();
      }
    });

    it('時間會走：15:00 寫「還沒到」，過了 17:00 沒到班就翻成「還沒到班。」＋打給分校（tel）', () => {
      vi.useFakeTimers();
      try {
        create({
          sessions: () => of({ data: [ses(TODAY, { campusPhone: '02-2930-1234' })] }),
        });
        expect(statusTitle()).toBe('還沒到，17:00 有課。');
        clockNow = Date.parse('2026-10-22T09:20:00Z'); // 台北 17:20
        vi.advanceTimersByTime(60_000);
        fixture.detectChanges();
        expect(statusTitle()).toBe('還沒到班。');
        expect(statusSub()).toBe('17:00 的課已經開始，還沒有到班紀錄。 打給中正校 02-2930-1234');
        expect(el().querySelector('app-page-open h1 + p a')?.getAttribute('href')).toBe(
          'tel:02-2930-1234',
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('A10 課表讀不到：h1 只寫名字，副行說沒有讀到', () => {
      create({ sessionsFail: true });
      expect(statusTitle()).toBeUndefined();
      expect(text('h1')).toBe('林子晴');
      expect(statusSub()).toBe('今天的課沒有讀到。');
    });

    it('A11 到班讀不到：不說還沒到，說沒有讀到到班紀錄', () => {
      create({ checkinFail: true });
      expect(statusTitle()).toBe('17:00 有課。');
      expect(statusSub()).toBe('沒有讀到到班紀錄，可能是連線問題。');
    });
  });

  describe('③B 今天的課', () => {
    it('B8 列外「請假」連到出缺席頁並預填那一堂；停課那堂沒有', () => {
      create({
        sessions: () =>
          of({
            data: [
              ses(TODAY),
              ses(TODAY, {
                sessionId: 'off',
                startTime: '19:10:00',
                endTime: '21:00:00',
                className: '國三英文',
                changes: [
                  {
                    changeType: 'cancellation',
                    originalDate: null,
                    originalStartTime: null,
                    originalEndTime: null,
                    newDate: null,
                    newStartTime: null,
                    newEndTime: null,
                    reason: '颱風',
                  },
                ],
              }),
            ],
          }),
      });
      const links = el().querySelectorAll<HTMLAnchorElement>('.dashboard__ask-leave');
      expect(links).toHaveLength(1);
      expect(links[0].getAttribute('href')).toBe(
        '/parent/attendance?leave=1&date=2026-10-22&start=17:00&end=19:00',
      );
      expect(links[0].getAttribute('aria-label')).toBe('幫林子晴請假：國三數學');
      expect(el().querySelectorAll('.dashboard__lesson')[1].textContent).toContain('停課');
    });

    it('R5-4 今天沒課：接下來的課列外也有「請假」，預填那一天', () => {
      create({ sessions: () => of({ data: [ses('2026-10-23')] }) });
      expect(text('#dash-today')).toContain('接下來的課');
      const links = el().querySelectorAll<HTMLAnchorElement>('.dashboard__ask-leave');
      expect(links).toHaveLength(1);
      expect(links[0].getAttribute('href')).toBe(
        '/parent/attendance?leave=1&date=2026-10-23&start=17:00&end=19:00',
      );
      expect(links[0].textContent?.trim()).toBe('請假');
    });

    it('推播提示排在今天的課之後（D13）', () => {
      create();
      const today = el().querySelector('#dash-today')!.closest('section')!;
      const push = el().querySelector('app-push-prompt')!;
      expect(today.compareDocumentPosition(push) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  });

  describe('③C 待繳條', () => {
    const info = { paymentInfo: [{ campusName: null, text: '台銀 004 帳號 1234-5678-9012' }] };

    it('C1 還早：「怎麼繳」收起來，點開是全文', () => {
      create({ meta: { nextDue: '2026-11-05', ...info } });
      const details = el().querySelector('[data-testid="how-to-pay"] details')!;
      expect(details.querySelector('summary')?.textContent?.trim()).toBe('怎麼繳');
      expect(details.textContent).toContain('台銀 004 帳號 1234-5678-9012');
      expect(details.hasAttribute('open')).toBe(false);
    });

    it('C2 快到期：怎麼繳全文直接出', () => {
      create({ meta: info });
      expect(el().querySelector('[data-testid="how-to-pay"] details')).toBeNull();
      expect(text('[data-testid="how-to-pay"]')).toBe('怎麼繳：台銀 004 帳號 1234-5678-9012');
    });

    it('C3 逾期：不寫到期日、寫逾期天數，帶「有疑問打給」', () => {
      create({
        meta: {
          ...info,
          overdueSince: '2026-10-12',
          contacts: [{ campusName: '中正校', phone: '02-2930-1234', businessHours: null }],
        },
      });
      const pay = el().querySelector('.dashboard__pay')!;
      expect(pay.textContent).not.toContain('到期');
      expect(pay.textContent).toContain('最早一張逾期 10 天');
      expect(text('[data-testid="pay-call"]')).toBe('有疑問打給 中正校 02-2930-1234');
    });

    it('沒設帳戶資訊：怎麼繳退回「請洽補習班櫃檯」＋分校電話', () => {
      create({
        meta: { contacts: [{ campusName: '中正校', phone: '02-2930-1234', businessHours: null }] },
      });
      expect(text('[data-testid="how-to-pay"]')).toBe('怎麼繳：請洽補習班櫃檯 中正校 02-2930-1234');
    });

    it('帳單讀不到：那一節說讀不到，按重試只重打帳單', () => {
      let fail = true;
      create({ billingFail: () => fail });
      expect(el().textContent).toContain('沒有讀到帳單');
      fail = false;
      clickRetry();
      expect(calls['invoices']).toBe(2);
      expect(calls['sessions']).toBe(1);
      expect(el().querySelector('.dashboard__pay')).toBeTruthy();
    });
  });

  describe('③D 其他孩子', () => {
    const KIDS = [
      { id: 'child-1', name: '林子晴' },
      { id: 'child-2', name: '林子豪' },
      { id: 'child-3', name: '林子安' },
    ];
    const rows = () =>
      Array.from(el().querySelectorAll('.dashboard__other')).map((b) =>
        b.textContent?.replace(/\s+/g, ' ').trim(),
      );

    it('一個孩子一列：名字、今天、帳單；照孩子順序、跳過目前這個', () => {
      create({
        kids: KIDS,
        dueByChild: { 'child-2': 3200, 'child-3': 0 },
        checkin: '16:50',
        sessions: (id) => of({ data: id === 'child-3' ? [] : [ses(TODAY)] }),
      });
      expect(text('#dash-others')).toBe('其他孩子');
      expect(rows()).toEqual([
        '林子豪 16:50 到班 · 3,200 元，逾期 12 天',
        '林子安 沒有課 · 沒有待繳',
      ]);
      expect(el().querySelector('.dashboard__other')?.getAttribute('aria-label')).toBe(
        '換到 林子豪：今天 16:50 到班，3,200 元，逾期 12 天',
      );
    });

    it('到班紀錄只打今天有課的其他孩子（不打目前孩子第二次、不打沒課的）', () => {
      create({
        kids: KIDS,
        dueByChild: { 'child-2': 0, 'child-3': 0 },
        sessions: (id) => of({ data: id === 'child-3' ? [] : [ses(TODAY)] }),
      });
      // 目前孩子 1 次（首頁自己）＋ child-2 1 次
      expect(calls['checkins']).toBe(2);
    });

    it('某個孩子帳單讀不到：那一列寫「帳單沒讀到」，不略過', () => {
      create({
        kids: KIDS,
        dueByChild: { 'child-2': 0, 'child-3': 0 },
        billingFail: (id) => id === 'child-3',
        sessions: () => of({ data: [] }),
      });
      expect(rows()).toEqual(['林子豪 沒有課 · 沒有待繳', '林子安 沒有課 · 帳單沒讀到']);
    });

    it('點一列 → 換成看他，焦點移到色面大字', () => {
      create({ kids: KIDS, dueByChild: { 'child-2': 0, 'child-3': 0 } });
      el().querySelector<HTMLButtonElement>('.dashboard__other')!.click();
      expect(setActiveChild).toHaveBeenCalledWith('child-2');
      expect(document.activeElement).toBe(el().querySelector('h1'));
    });

    it('單一孩子：沒有這一塊', () => {
      create();
      expect(el().querySelector('#dash-others')).toBeNull();
    });
  });

  describe('③E 聯絡簿', () => {
    const entry = {
      id: 'e1',
      entryDate: '2026-10-21',
      content: '今天練習很認真',
      lastEditedByName: null,
      updatedAt: '2026-10-21T10:00:00Z',
      signedAt: null,
      signedByName: null,
      editedAfterSign: false,
    };

    it('個人聯絡簿還沒簽收：卡片帶標籤；就地簽收 → 打簽收、標籤消失、跳提示', () => {
      const sign = vi.fn(() => of({ ...entry, signedAt: '2026-10-22T07:00:00Z' }));
      create({ book: [entry], sign });
      const card = Array.from(el().querySelectorAll('.dashboard__log')).find((c) =>
        c.textContent?.includes('今天練習很認真'),
      ) as HTMLButtonElement;
      expect(card.textContent).toContain('還沒簽收');
      // #2924 S7：跟班名卡並排時要看得出是個人聯絡簿
      expect(card.textContent).toContain('個人聯絡簿');
      card.click();
      (el().querySelector('dialog') as HTMLDialogElement).showModal = vi.fn();
      fixture.detectChanges();
      // 審核 #2943 A8：抽屜標題同卡片
      expect(el().querySelector('dialog h2')?.textContent?.trim()).toBe('個人聯絡簿');
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      el().querySelector<HTMLButtonElement>('.dashboard__sign')!.click();
      fixture.detectChanges();
      expect(sign).toHaveBeenCalledTimes(1);
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ summary: '已簽收 10/21 的聯絡簿' }),
      );
      expect(el().querySelector('.dashboard__sign')).toBeNull();
      expect(el().textContent).not.toContain('還沒簽收');
    });

    it('簽收失敗：提示沒有簽收成功，按鈕還在', () => {
      create({ book: [entry], sign: () => throwError(() => new Error('boom')) });
      openDetail({ kind: 'card', card: { kind: 'book', date: entry.entryDate, entry } });
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      el().querySelector<HTMLButtonElement>('.dashboard__sign')!.click();
      fixture.detectChanges();
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ summary: '沒有簽收成功，可能是連線問題' }),
      );
      expect(el().querySelector('.dashboard__sign')).not.toBeNull();
    });

    it('聯絡簿讀不到、作業讀得到：作業卡照出，另有一句讀不到', () => {
      create({ bookFail: true });
      expect(el().querySelector('.dashboard__log')?.textContent).toContain('講義 p.34');
      expect(el().textContent).toContain('沒有讀到聯絡簿');
    });

    it('兩週沒有：已報名留一句；沒報名整節不出現', () => {
      create({ logs: [], catalog: [{ classId: 'c1', enrolled: true }] });
      expect(el().textContent).toContain('這兩週老師還沒發聯絡簿。');
      TestBed.resetTestingModule();
      create({ logs: [] });
      expect(el().querySelector('#dash-cb')).toBeNull();
    });
  });

  describe('③F 考試與成績', () => {
    const sc = (over: Record<string, unknown>) => ({
      id: `x-${over['examName']}`,
      type: 'academy',
      examName: '小考',
      examDate: '2026-10-20',
      subjectName: '數學',
      className: '國三數學',
      createdAt: '2026-10-20T08:00:00Z',
      score: 80,
      totalScore: 100,
      passScore: null,
      status: 'scored',
      description: null,
      teacherName: null,
      recordedByName: null,
      ...over,
    });

    it('不及格：紅標＋圖示、寫及格線；超過 3 場寫「還有 N 場」', () => {
      create({
        sessions: () => of({ data: [] }),
        scores: [
          sc({ examName: 'a', score: 40 }),
          sc({ examName: 'b' }),
          sc({ examName: 'c' }),
          sc({ examName: 'd' }),
        ],
      });
      const rows = el().querySelectorAll('.dashboard__exam');
      expect(rows).toHaveLength(3);
      expect(rows[0].textContent).toContain('不及格');
      expect(rows[0].textContent).toContain('及格 60 分');
      expect(rows[0].querySelector('.pi-exclamation-circle')).not.toBeNull();
      expect(el().textContent).toContain('還有 1 場');
    });

    it('前後一週都沒有考試：一行，不佔標題列', () => {
      create();
      TestBed.resetTestingModule();
      create({ sessions: () => of({ data: [ses(TODAY)] }) });
      expect(el().querySelector('#dash-exam')).toBeNull();
      expect(text('.dashboard__exam-empty')).toBe('最近一週沒有考試，接下來一週也沒有。看全部成績');
    });
  });

  describe('沒課的孩子（C-36、C-41）', () => {
    it('兩週沒課、沒報名 → 色面「目前沒有報名的課」，空節收成一行「想幫 X 報名？」', () => {
      create({ sessions: () => of({ data: [] }), logs: [] });
      expect(statusTitle()).toBe('目前沒有報名的課。');
      expect(text('.dashboard__quiet')).toBe('想幫林子晴報名？看課程');
    });

    it('有報名只是兩週沒課 → 今天沒有課，空節合成一行', () => {
      create({ sessions: () => of({ data: [] }), catalog: [{ classId: 'c1', enrolled: true }] });
      expect(statusTitle()).toBe('今天沒有課。');
      expect(text('.dashboard__quiet')).toBe(
        '接下來兩週沒有課，最近一週也沒有考試。看課表看全部成績',
      );
    });
  });

  describe('③G 加選', () => {
    it('只推同年級；同年級沒有就整節不出現', () => {
      const cls = (classId: string, matchesGrade: boolean) => ({
        classId,
        className: classId,
        enrolled: false,
        matchesGrade,
        remainingSeats: 2,
        slots: [{ weekday: 3, startTime: '18:00:00', endTime: '20:00:00' }],
        teacherNames: [],
        fee: null,
      });
      create({ catalog: [cls('國三理化', true), cls('國二英文', false)] });
      expect(
        Array.from(el().querySelectorAll('.dashboard__rec')).map((b) =>
          b.querySelector('.font-bold')?.textContent?.trim(),
        ),
      ).toEqual(['國三理化']);
      TestBed.resetTestingModule();
      create({ catalog: [cls('國二英文', false)] });
      expect(el().querySelector('#dash-rec')).toBeNull();
    });
  });

  describe('讀屏', () => {
    it('換孩子宣告區：role=status，寫「現在看的是 X」', () => {
      create();
      expect(text('[role="status"].dashboard__announce')).toBe('現在看的是林子晴');
      activeName.set('林子豪');
      fixture.detectChanges();
      expect(text('[role="status"].dashboard__announce')).toBe('現在看的是林子豪');
    });
  });
});
