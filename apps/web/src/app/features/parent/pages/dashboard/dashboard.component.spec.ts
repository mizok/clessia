import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { Subject, of, throwError, type Observable } from 'rxjs';
import { afterEach, vi } from 'vitest';

import { ChildScopeService } from '@core/child-scope.service';
import { ParentApplicationsService } from '@core/parent-applications.service';
import { ParentAttendanceService } from '@core/parent-attendance.service';
import { ParentBillingService } from '@core/parent-billing.service';
import { ParentGradesService } from '@core/parent-grades.service';
import { ParentSessionsService, type ParentSession } from '@core/parent-sessions.service';
import { SystemClockService } from '@core/system-clock.service';
import { FamilyDueService } from '@core/family-due.service';
import { DashboardComponent } from './dashboard.component';

// 固定時鐘：2026-10-22（週四）台北 15:00
const NOW = Date.parse('2026-10-22T07:00:00Z');
const TODAY = '2026-10-22';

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
      /** 這些孩子的帳單讀失敗（#2735 R4-11） */
      billFail?: string[];
      /** 帳單 meta 各孩子的待繳（多孩子時其他孩子的提示，#2621 C-19） */
      dueByChild?: Record<string, number>;
      kids?: Array<{ id: string; name: string }>;
      /** 近 7 天的成績列（只有考試那一節有東西時用） */
      scores?: unknown[];
      /** 換掉成績回應（讓它先失敗再成功時用） */
      scoresResponse?: () => Observable<unknown>;
      /** 近兩週的聯絡簿；預設一則 */
      logs?: unknown[];
    } = {},
  ) {
    load = vi.fn();
    setActiveChild = vi.fn();
    activeChildId = signal<string | null>(null);
    activeName = signal('林子晴');
    TestBed.configureTestingModule({
      imports: [DashboardComponent],
      providers: [
        provideRouter([]),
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
            setActiveChild,
          },
        },
        {
          provide: SystemClockService,
          useValue: { nowEpochMs: () => NOW, todayTaipei: () => TODAY },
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
          },
        },
        {
          provide: ParentAttendanceService,
          useValue: {
            checkins: () =>
              of({
                data: opts.checkin ? [{ date: TODAY, time: opts.checkin }] : [],
                dailyCheckinCampusIds: ['campus-1'],
              }),
          },
        },
        {
          provide: ParentBillingService,
          useValue: {
            list: (q: { childId: string }) =>
              opts.billFail?.includes(q.childId)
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
                      paymentInfo: [],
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
    calls = { sessions: 0, checkins: 0, invoices: 0, scores: 0, logs: 0, catalog: 0 };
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

  it('待繳條：金額、到期日、項目數、3 天內琥珀', () => {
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

  it('沒有待繳金額（totalDue 0）→ 不出待繳條', () => {
    create({ totalDue: 0 });
    expect(el().querySelector('.dashboard__pay')).toBeNull();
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

  // ── #2621 設計審查 ──

  describe('多孩子（C-19）', () => {
    const KIDS = [
      { id: 'child-1', name: '林子晴' },
      { id: 'child-2', name: '林子豪' },
    ];

    it('其他孩子有待繳 → 有可見小標，一列寫名字、金額、逾期；點了去他的帳單（#2651 N-15）', () => {
      create({ kids: KIDS, dueByChild: { 'child-1': 0, 'child-2': 12000 } });
      expect(el().querySelector('#sibling-dues-title')?.textContent).toContain('其他孩子還要繳');
      const row = el().querySelector<HTMLAnchorElement>('.sibling-dues__row')!;
      expect(row.textContent).toContain('林子豪');
      expect(row.textContent).toContain('12,000');
      expect(row.textContent).toContain('逾期 12 天');
      expect(row.getAttribute('href')).toBe('/parent/payments?child=child-2');
      expect(row.getAttribute('aria-label')).toBe('看林子豪的帳單，還要繳 12,000 元，逾期 12 天');
    });

    it('#2651 N-16 全家今天：其他孩子今天有沒有課一行，點名字換過去', () => {
      create({
        kids: KIDS,
        dueByChild: { 'child-1': 0, 'child-2': 0 },
        sessions: (id) =>
          of({ data: id === 'child-2' ? [] : [ses(TODAY, { startTime: '17:30:00' })] }),
      });
      const line = el().querySelector('.dashboard__family-today')!;
      expect(line.textContent?.replace(/\s+/g, '')).toBe('其他孩子今天林子豪沒有課');
      (line.querySelector('button') as HTMLButtonElement).click();
      expect(setActiveChild).toHaveBeenCalledWith('child-2');
    });

    it('#2693 全家今天：其他孩子今天的課請假 → 寫「請假」，不寫幾點有課', () => {
      create({
        kids: KIDS,
        dueByChild: { 'child-1': 0, 'child-2': 0 },
        sessions: (id) =>
          of({
            data: [
              ses(TODAY, {
                startTime: '16:00:00',
                attendance: id === 'child-2' ? { status: 'on_leave', checkedInAt: null } : null,
              }),
            ],
          }),
      });
      const line = el().querySelector('.dashboard__family-today')!;
      expect(line.textContent?.replace(/\s+/g, '')).toBe('其他孩子今天林子豪請假');
    });

    it('#2651 N-16 全家今天：某個孩子的課讀不到 → 那位不畫（不能說成「沒有課」），讀得到的照常', () => {
      create({
        kids: [...KIDS, { id: 'child-3', name: '林子安' }],
        dueByChild: { 'child-1': 0, 'child-2': 0, 'child-3': 0 },
        sessions: (id) =>
          id === 'child-2'
            ? throwError(() => new Error('boom'))
            : of({ data: id === 'child-3' ? [] : [ses(TODAY, { startTime: '17:30:00' })] }),
      });
      const line = el().querySelector('.dashboard__family-today')!;
      expect(line.textContent?.replace(/\s+/g, '')).toBe('其他孩子今天林子安沒有課');
      expect(line.textContent).not.toContain('林子豪');
    });

    it('#2651 H10 多孩子：待繳條一行「只算 X 的帳單」＋分校電話（tel）；沒電話只留前半', () => {
      create({
        kids: KIDS,
        sessions: () => of({ data: [ses(TODAY, { campusPhone: '02-2930-1234' })] }),
      });
      const note = el().querySelector('.dashboard__pay-note')!;
      expect(note.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        '只算林子晴的帳單 · 有疑問打給中正校 02-2930-1234',
      );
      expect(note.querySelector('a')?.getAttribute('href')).toBe('tel:02-2930-1234');
      TestBed.resetTestingModule();
      create({ kids: KIDS });
      expect(el().querySelector('.dashboard__pay-note')?.textContent?.trim()).toBe(
        '只算林子晴的帳單',
      );
    });

    // #2735 R4-11：手足沒待繳時 sibling-dues 不畫，這行要給結論（繳清／讀不到），不能只留限定語
    describe('#2735 R4-11 只算 X 的帳單後面的結論', () => {
      const THREE = [
        { id: 'child-1', name: '林子晴' },
        { id: 'child-2', name: '林子豪' },
        { id: 'child-3', name: '林子安' },
      ];
      const note = () => el().querySelector('.dashboard__pay-note')?.textContent?.trim();

      it('手足都沒待繳：「林子豪、林子安都沒有待繳」；只有一位手足時不寫「都」', () => {
        create({ kids: THREE, dueByChild: { 'child-1': 4800, 'child-2': 0, 'child-3': 0 } });
        expect(note()).toBe('只算林子晴的帳單；林子豪、林子安都沒有待繳');
        TestBed.resetTestingModule();
        create({ kids: KIDS, dueByChild: { 'child-1': 4800, 'child-2': 0 } });
        expect(note()).toBe('只算林子晴的帳單；林子豪沒有待繳');
      });

      it('有手足帳單讀不到：沒待繳的照寫，讀不到的說讀不到', () => {
        create({
          kids: THREE,
          dueByChild: { 'child-1': 4800, 'child-2': 0 },
          billFail: ['child-3'],
        });
        expect(note()).toBe('只算林子晴的帳單；林子豪沒有待繳，林子安的帳單讀不到');
      });

      it('手足有待繳：不寫結論（下面「其他孩子還要繳」就列了）', () => {
        create({ kids: THREE, dueByChild: { 'child-1': 4800, 'child-2': 0, 'child-3': 900 } });
        expect(note()).toBe('只算林子晴的帳單');
      });

      it('手足還沒讀完：不先下結論（第二輪讀取還沒回來，也不沿用上一輪的結論）', () => {
        create({ kids: KIDS, dueByChild: { 'child-1': 4800, 'child-2': 0 } });
        expect(note()).toBe('只算林子晴的帳單；林子豪沒有待繳');
        TestBed.inject(ParentBillingService).list = () => new Subject<never>();
        TestBed.inject(FamilyDueService).refresh();
        fixture.detectChanges();
        expect(note()).toBe('只算林子晴的帳單');
      });
    });

    it('#2677 多孩子待繳條：電話後面接營業時間一行；沒填就不接', () => {
      create({
        kids: KIDS,
        sessions: () =>
          of({
            data: [
              ses(TODAY, {
                campusPhone: '02-2930-1234',
                campusBusinessHours: '週一至週五 14:00–21:00',
              }),
            ],
          }),
      });
      expect(
        el().querySelector('.dashboard__pay-note')?.textContent?.replace(/\s+/g, ' ').trim(),
      ).toBe('只算林子晴的帳單 · 有疑問打給中正校 02-2930-1234（週一至週五 14:00–21:00）');
      TestBed.resetTestingModule();
      create({
        kids: KIDS,
        sessions: () => of({ data: [ses(TODAY, { campusPhone: '02-2930-1234' })] }),
      });
      expect(el().querySelector('[data-testid="pay-note-hours"]')).toBeNull();
    });

    it('#2651 H10 單一孩子：待繳條不畫那一行', () => {
      create({ sessions: () => of({ data: [ses(TODAY, { campusPhone: '02-2930-1234' })] }) });
      expect(el().querySelector('.dashboard__pay')).not.toBeNull();
      expect(el().querySelector('.dashboard__pay-note')).toBeNull();
    });

    it('其他孩子都沒有待繳、或只有一個孩子 → 不出現那一列', () => {
      create({ kids: KIDS, dueByChild: { 'child-1': 4800, 'child-2': 0 } });
      expect(el().querySelector('.sibling-dues')).toBeNull();
      TestBed.resetTestingModule();
      create();
      expect(el().querySelector('.sibling-dues')).toBeNull();
    });
  });

  describe('讀屏（#2621 觀察項）', () => {
    it('聯絡簿清單：listitem 是外層 div，裡面的按鈕沒有 role，仍可點開詳情', () => {
      create();
      const list = el().querySelector('[role="list"]')!;
      const items = [...list.querySelectorAll('[role="listitem"]')];
      expect(items.length).toBe(1);
      expect(items[0].tagName).toBe('DIV');
      const button = items[0].querySelector('button.dashboard__log') as HTMLButtonElement;
      expect(button.hasAttribute('role')).toBe(false);
      el().querySelector('dialog')!.showModal = vi.fn();
      button.click();
      fixture.detectChanges();
      expect(el().querySelector('dialog')!.textContent).toContain('講義 p.34');
      expect(el().querySelector('button[role="listitem"]')).toBeNull();
    });

    it('換孩子宣告區：role=status，孩子選定後有「現在看的是 X」，換孩子後換成另一個名字', () => {
      create();
      const live = () => el().querySelector('[role="status"].dashboard__announce')!;
      expect(live().textContent?.trim()).toBe('現在看的是林子晴');
      activeName.set('張宇軒');
      fixture.detectChanges();
      expect(live().textContent?.trim()).toBe('現在看的是張宇軒');
    });
  });

  describe('C-42／C-43 入口', () => {
    const openDetail = (d: unknown) => {
      const dialog = el().querySelector('dialog')! as HTMLDialogElement;
      dialog.showModal = vi.fn();
      (fixture.componentInstance as unknown as { open: (d: unknown) => void }).open(d);
      fixture.detectChanges();
      return dialog;
    };

    it('今天沒停課的課堂詳情有「幫他請假」，連到出缺勤頁 ?leave=1；別天的、停課的沒有', () => {
      create();
      const dialog = openDetail({ kind: 'session', session: ses(TODAY) });
      const leave = dialog.querySelector<HTMLAnchorElement>('.dashboard__leave');
      expect(leave?.textContent?.trim()).toBe('幫他請假');
      expect(leave?.getAttribute('href')).toBe('/parent/attendance?leave=1');

      openDetail({ kind: 'session', session: ses('2026-10-24') });
      expect(dialog.querySelector('.dashboard__leave')).toBeNull();
      openDetail({ kind: 'session', session: ses(TODAY, { status: 'cancelled' }) });
      expect(dialog.querySelector('.dashboard__leave')).toBeNull();
    });

    it('#2735 R4-10 已請假的課：對話框不再叫人「幫他請假」', () => {
      create();
      const dialog = openDetail({
        kind: 'session',
        session: ses(TODAY, { attendance: { status: 'on_leave' } as never }),
      });
      expect(dialog.querySelector('.dashboard__leave')).toBeNull();
    });

    it('推薦班詳情的「申請加選」帶 classId', () => {
      create();
      const dialog = openDetail({
        kind: 'class',
        cls: {
          classId: 'c-rec',
          className: '國三理化',
          teacherNames: [],
          slots: [],
          fee: null,
          remainingSeats: 3,
          maxStudents: 20,
        },
      });
      const link = [...dialog.querySelectorAll<HTMLAnchorElement>('a')].find((a) =>
        a.textContent?.includes('申請加選'),
      );
      expect(link?.getAttribute('href')).toBe('/parent/add-course?classId=c-rec');
    });

    it('兩週沒有聯絡簿：已報名的孩子留著節標題與一句話；沒報名的不出現這一節', () => {
      create({ logs: [] });
      const sec = el().querySelector('.dashboard__log-empty');
      expect(sec?.querySelector('h2')?.textContent).toContain('最新聯絡簿');
      expect(sec?.textContent).toContain('這兩週老師還沒發聯絡簿。');
      fixture.destroy();
      TestBed.resetTestingModule();
      create({ logs: [], sessions: () => of({ data: [] }) });
      expect(el().querySelector('.dashboard__log-empty')).toBeNull();
    });

    it('有聯絡簿時不出現空節', () => {
      create();
      expect(el().querySelector('.dashboard__log-empty')).toBeNull();
    });
  });

  /**
   * #2735 R4-10：課堂列與「其他孩子今天」的名字可以點，但靜止態看不出來；「幫他請假」藏在點開後的對話框裡
   */
  describe('看得出能點（#2735 R4-10）', () => {
    const lessons = () => [...el().querySelectorAll<HTMLElement>('.dashboard__lesson')];
    const leaveLinks = () => [
      ...el().querySelectorAll<HTMLAnchorElement>('[data-testid="lesson-leave"]'),
    ];

    it('每一列課右緣都有箭頭', () => {
      create({
        sessions: () =>
          of({
            data: [
              ses(TODAY, { sessionId: 'a' }),
              ses(TODAY, { sessionId: 'b', startTime: '19:30:00' }),
            ],
          }),
      });
      expect(lessons().length).toBe(2);
      expect(lessons().every((b) => b.querySelector('[data-testid="lesson-chevron"]'))).toBe(true);
    });

    it('今天沒停課、還沒請假的課，列外有「請假」連到出缺勤頁 ?leave=1', () => {
      create({ sessions: () => of({ data: [ses(TODAY)] }) });
      const [leave] = leaveLinks();
      expect(leave.textContent?.trim()).toBe('請假');
      expect(leave.getAttribute('href')).toBe('/parent/attendance?leave=1');
      expect(leave.getAttribute('aria-label')).toBe('幫他請假：國三數學');
      // 不在列的按鈕裡（button 裡不能放連結）
      expect(leave.closest('button')).toBeNull();
    });

    it('停課的、已請假的、別天的課沒有列外「請假」', () => {
      create({
        sessions: () =>
          of({
            data: [
              ses(TODAY, { sessionId: 'off', status: 'cancelled' }),
              ses(TODAY, { sessionId: 'leave', attendance: { status: 'on_leave' } as never }),
            ],
          }),
      });
      expect(lessons().length).toBe(2);
      expect(leaveLinks()).toHaveLength(0);

      fixture.destroy();
      TestBed.resetTestingModule();
      create({ sessions: () => of({ data: [ses('2026-10-23')] }) });
      expect(lessons().length).toBe(1);
      expect(leaveLinks()).toHaveLength(0);
    });

    it('其他孩子今天：名字是帶箭頭的按鈕，讀屏講「換到 誰（今天…）」', () => {
      create({
        kids: [
          { id: 'child-1', name: '林子晴' },
          { id: 'child-2', name: '林子豪' },
        ],
        dueByChild: { 'child-1': 0, 'child-2': 0 },
        sessions: (id) =>
          of({ data: id === 'child-2' ? [] : [ses(TODAY, { startTime: '17:30:00' })] }),
      });
      const kid = el().querySelector<HTMLButtonElement>('.dashboard__family-kid')!;
      expect(kid.getAttribute('aria-label')).toBe('換到 林子豪（今天沒有課）');
      expect(kid.querySelector('.pi-chevron-right')).not.toBeNull();
      kid.click();
      expect(setActiveChild).toHaveBeenCalledWith('child-2');
    });
  });

  describe('沒課的孩子（C-36、C-41）', () => {
    it('兩週沒課、沒報名 → 色面寫「目前沒有報名的課」，兩個空節收成一行「想幫 X 報名？」', () => {
      create({ sessions: () => of({ data: [] }) });
      expect(el().querySelector('h1')?.textContent).toContain('目前沒有報名的課。');
      expect(el().querySelector('.dashboard__quiet')?.textContent).toContain('想幫林子晴報名？');
      expect(el().querySelector('#dash-today')).toBeNull();
      expect(el().querySelector('#dash-exam')).toBeNull();
    });

    it('有報名只是兩週沒課 → 照舊寫今天沒有課，空節合成一行並附兩個連結', () => {
      create({
        sessions: () => of({ data: [] }),
        catalog: [{ classId: 'c1', enrolled: true, slots: [], remainingSeats: 3 }],
      });
      expect(el().querySelector('h1')?.textContent).toContain('今天沒有課。');
      const quiet = el().querySelector('.dashboard__quiet')!;
      expect(quiet.textContent).toContain('接下來兩週沒有課，前後 7 天也沒有考試。');
      expect(quiet.querySelectorAll('a').length).toBe(2);
      expect(el().textContent).not.toContain('0 堂');
      expect(el().textContent).not.toContain('0 場');
    });

    it('只有課那一節空（考試有一場）→ 兩節照舊，「接下來兩週沒有課。」在、不印「0 堂」、考試印「1 場」', () => {
      create({
        sessions: () => of({ data: [] }),
        catalog: [{ classId: 'c1', enrolled: true, slots: [], remainingSeats: 3 }],
        scores: [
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
      });
      expect(el().querySelector('.dashboard__quiet')).toBeNull();
      expect(el().textContent).toContain('接下來兩週沒有課。');
      expect(el().textContent).not.toContain('0 堂');
      expect(el().textContent).toContain('前後 7 天 · 1 場');
      // #2701 f1：課那一節空才有圖；考試那一節空不配圖
      expect(el().querySelector('[data-testid="no-class-illustration"]')?.getAttribute('src')).toBe(
        '/illustrations/empty/parent-no-class-256.png',
      );
    });

    it('只有考試那一節空（今天有課、沒考試）→ 「前後 7 天沒有考試。」在、不印「0 場」，課照列', () => {
      create({
        sessions: () => of({ data: [ses(TODAY)] }),
      });
      expect(el().querySelector('.dashboard__quiet')).toBeNull();
      expect(el().textContent).toContain('前後 7 天沒有考試。');
      expect(el().textContent).not.toContain('0 場');
      expect(el().textContent).toContain('1 堂');
      expect(el().querySelector('[data-testid="no-class-illustration"]')).toBeNull();
    });
  });
});
