import { MessageService } from 'primeng/api';
import { AppVersionService } from '@core/app-version.service';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { format } from 'date-fns';
import { Router, provideRouter } from '@angular/router';
import { NEVER, type Observable, Subject, map, of, throwError } from 'rxjs';
import { beforeAll, vi } from 'vitest';

import { OverlayContainerService } from '@core/overlay-container.service';
import { InvoicesService, type Invoice, type InvoiceSummary } from '@core/invoices.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { ClassSettlementsService } from '@core/class-settlements.service';
import { CampusContextService } from '@core/campus-context.service';
import { BillingRunsService } from '@core/billing-runs.service';
import {
  BillingPeriodsService,
  type BillingPeriod,
  type UpcomingUnbilledPeriod,
} from '@core/billing-periods.service';
import { DialogService } from 'primeng/dynamicdialog';
import {
  BillingRunDialogComponent,
  recentMonths,
} from './billing-run-dialog/billing-run-dialog.component';
import { LeaveStreaksService } from '@core/leave-streaks.service';
import { OrgSettingsService, type OrgSettings } from '@core/org-settings.service';
import { AuthService } from '@core/auth.service';
import { signal } from '@angular/core';
import { CampusesService } from '@core/campuses.service';
import { SystemClockService } from '@core/system-clock.service';

import { InvoiceDetailDialogComponent } from './invoice-detail-dialog/invoice-detail-dialog.component';
import { ContactParentDialogComponent } from './contact-parent-dialog/contact-parent-dialog.component';
import { PaymentsPage } from './payments.page';
import { stubViewTransition } from '../../../../../testing/stub-view-transition';
import { ReferenceDataService } from '@core/reference-data.service';

const invoice = (overrides?: Partial<Invoice>): Invoice => ({
  id: 'inv-1',
  orgId: 'org-1',
  studentId: 'stu-1',
  invoiceNo: null,
  studentName: '陳小明',
  studentGrade: null,
  issuedAt: '2026-08-01',
  dueDate: '2026-08-15',
  note: null,
  status: 'unpaid',
  total: 4500,
  netPaid: 0,
  voidedAt: null,
  voidedBy: null,
  voidReason: null,
  items: [],
  payments: [],
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  ...overrides,
});

/**
 * `meta.total` 是**篩後全體**的筆數，不是當頁長度（PR #64 修正）——
 * 所以 mock 要能分開表達「這一頁回幾筆」與「總共幾筆」。
 */
const listResponse = (rows: Invoice[], total = rows.length, page = 1) => ({
  data: rows,
  meta: { total, page, pageSize: 20 },
});

const summary = (overrides?: Partial<InvoiceSummary>): InvoiceSummary => ({
  byStatus: {
    unpaid: { count: 5, outstanding: 20000 },
    partial: { count: 2, outstanding: 6000 },
    paid: { count: 16, received: 151700 },
    overrefunded: { count: 1 },
    void: { count: 3 },
  },
  overdue: { count: 4, outstanding: 15000 },
  // 三章聯集＝unpaid＋partial（7 張／26000），同後端的不變量
  dueSoon: { count: 2, outstanding: 6000, days: 7 },
  notDue: { count: 1, outstanding: 5000 },
  outstanding: 26000,
  month: { month: '2026-10', billed: 200000, received: 150000 },
  ...overrides,
});

const fbq = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe('PaymentsPage', () => {
  let component: PaymentsPage;
  let fixture: ComponentFixture<PaymentsPage>;

  /**
   * 依學生分組（#2651 N-9）的替身：拿 `list` 那份回應依學生分組 —— 既有 spec 都用 `list` 餵逾期章，
   * 分組只是同一批帳單換個排法，所以不必每條重寫餵法。只有一張的學生畫面上跟原本一樣。
   */
  const groupByStudent = (res: ReturnType<typeof listResponse>) => {
    const groups = new Map<string, Invoice[]>();
    for (const inv of res.data)
      groups.set(inv.studentId, [...(groups.get(inv.studentId) ?? []), inv]);
    return {
      data: [...groups.values()].map((list) => ({
        studentId: list[0]!.studentId,
        studentName: list[0]!.studentName,
        studentGrade: list[0]!.studentGrade,
        count: list.length,
        oldestDueDate: list[0]!.dueDate,
        outstanding: list.reduce((sum, i) => sum + Math.max(0, i.total - i.netPaid), 0),
        lastContactAt: list[0]!.lastContactAt ?? null,
        invoices: list,
      })),
      meta: {
        ...res.meta,
        invoiceCount: res.data.length,
        outstanding: res.data.reduce((sum, i) => sum + Math.max(0, i.total - i.netPaid), 0),
      },
    };
  };

  const invoices = {
    list: vi.fn((_params?: unknown) => of(listResponse([]))),
    listByStudent: vi.fn((params?: unknown) =>
      (invoices.list(params) as Observable<ReturnType<typeof listResponse>>).pipe(
        map(groupByStudent),
      ),
    ),
    summary: vi.fn((_params?: unknown) => of(summary())),
    get: vi.fn(),
    create: vi.fn(),
    addItem: vi.fn(),
    removeItem: vi.fn(),
    recordPayment: vi.fn(),
    countReported: vi.fn((_campusId?: string) => of(0)),
    overpaidQueue: vi.fn((_campusId?: string) => of([] as unknown[])),
  };

  const classSettlements = { list: vi.fn((_filter?: unknown) => of([] as unknown[])) };

  const enrollments = {
    list: vi.fn((_params?: unknown) => of({ data: [], meta: { total: 0 } })),
  };

  const campusesApi = {
    list: vi.fn((_params?: unknown) => of({ data: [] as unknown[], meta: { total: 0 } })),
  };

  const leaveStreaks = { flags: vi.fn((_ids: readonly string[]) => of({ data: [] as unknown[] })) };
  /** 「連請」的來源句讀機構設定（#2991 第 11 列）；不打真的 API */
  const orgSettings = {
    settings: signal<Partial<OrgSettings> | null>(null),
    status: signal('ready'),
    load: vi.fn(),
  };

  /** 重設替身、建 TestBed 與元件、等第一次渲染完 —— beforeEach 與暖機共用 */
  /** C2a 用：分校清單的回應（不給就是馬上回「沒有分校」） */
  let campusesOverride: Observable<unknown> | undefined;

  const billingRuns = {
    preview: vi.fn((_input: unknown, _campusId?: string) => of({ students: 0 } as never)),
    run: vi.fn(),
  };
  const billingPeriods = {
    upcomingUnbilled: vi.fn((_params?: { campusId?: string }) =>
      of({ data: [] as UpcomingUnbilledPeriod[] }),
    ),
    list: vi.fn(() => of({ data: [] as BillingPeriod[] })),
  };

  async function mount(
    inputs: { due?: string; billingRun?: string; periodId?: string; month?: string } = {},
  ) {
    // 頂欄分校記在 localStorage —— 不清的話上一條選的分校會漏到下一條
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    enrollments.list.mockReset().mockReturnValue(of({ data: [], meta: { total: 0 } }));
    invoices.list.mockReset().mockReturnValue(of(listResponse([])));
    invoices.summary.mockReset().mockReturnValue(of(summary()));
    invoices.listByStudent.mockClear();
    invoices.countReported.mockReset().mockReturnValue(of(0));
    invoices.overpaidQueue.mockReset().mockReturnValue(of([]));
    classSettlements.list.mockReset().mockReturnValue(of([]));
    billingRuns.preview.mockReset().mockReturnValue(of({ students: 0 } as never));
    billingPeriods.upcomingUnbilled.mockReset().mockReturnValue(of({ data: [] }));
    billingPeriods.list.mockReset().mockReturnValue(of({ data: [] }));
    orgSettings.settings.set({ leaveWaiverDays: 3 });
    campusesApi.list
      .mockReset()
      .mockReturnValue((campusesOverride ?? of({ data: [], meta: { total: 0 } })) as never);

    await TestBed.configureTestingModule({
      imports: [PaymentsPage],
      providers: [
        MessageService,
        provideRouter([]),
        { provide: InvoicesService, useValue: invoices },
        { provide: EnrollmentsService, useValue: enrollments },
        { provide: OverlayContainerService, useValue: { getContainer: () => null } },
        { provide: LeaveStreaksService, useValue: leaveStreaks },
        { provide: OrgSettingsService, useValue: orgSettings },
        // 分校清單（C2a：載到之前本頁不發請求）。預設機構沒有分校（C2b）→ 不帶 campusId
        { provide: CampusesService, useValue: campusesApi },
        { provide: BillingRunsService, useValue: billingRuns },
        { provide: BillingPeriodsService, useValue: billingPeriods },
        { provide: ClassSettlementsService, useValue: classSettlements },
      ],
    }).compileComponents();

    TestBed.inject(AuthService)['_permissions'].set(['view_reports']); // 看得到操作紀錄（#3394）
    fixture = TestBed.createComponent(PaymentsPage);
    fixture.componentRef.setInput('page', { label: '繳費紀錄' });
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    component = fixture.componentInstance;
    await fixture.whenStable();
  }

  // 第一次渲染的固定成本（模板程式碼第一次執行、PrimeNG 第一次注入元件樣式）是之後的數倍，
  // 全算在第一條測試頭上，高負載時逼近 5s 逾時（不穩定測試盤點 B）。先在 beforeAll 渲染一次暖機：
  // hookTimeout 10s，不算進任何一條的 5s；渲染完就拆掉，不留狀態給測試（替身在 mount 開頭就重設）
  beforeAll(async () => {
    await mount();
    fixture.destroy();
    TestBed.resetTestingModule();
  });

  beforeEach(() => mount());

  it('日常頁：頂欄沒有「全部分校」（#1607）', () => {
    const ctx = TestBed.inject(CampusContextService);
    expect(ctx.inUse()).toBe(true);
    expect(ctx.allowAll()).toBe(false);
  });

  // #3114：色面寫這頁在看哪個分校（一個出口 app-campus-scope-line）
  it('#3114：色面副行寫「只顯示 景美分校 的帳單 · 切換分校」', () => {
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
    expect(scopeLine()).toBe('只顯示 景美分校 的帳單 · 切換分校');
    // c3114-cleanup：分校清單與頂欄選擇不漏到下一條（localStorage 跨測試留著）
    TestBed.inject(ReferenceDataService).campuses.set([] as never);
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('進頁就取第一頁帳單', () => {
    expect(invoices.list).toHaveBeenCalledWith(expect.objectContaining({ page: 1, pageSize: 20 }));
  });

  // 沒有篩選時是章節模式：主清單就是逾期章，所以送 overdue=true、不送 status
  it('預設（章節模式）只取逾期那一章，不送 status 與 search', () => {
    expect(invoices.list).toHaveBeenCalledWith(
      expect.objectContaining({ overdue: true, status: undefined, search: undefined }),
    );
  });

  /**
   * #2621 C-44：狀態下拉與催繳三選一合成一組單選。
   * #639：舊的兩態切換鈕寫「只看欠繳」而做的是「逾期且未繳清」——**照它催繳會漏掉還沒到期的未繳**。
   * 逐個斷言每個選項送出的參數：送錯參數的畫面看起來完全正常，只是成員是別的子集。
   * **前一個要真的消失,不是變成 false**：每次只帶自己那一個。
   */
  it.each([
    [
      'outstanding',
      { outstanding: true, overdue: undefined, dueState: undefined, status: undefined },
    ],
    [
      'dueSoon',
      { outstanding: undefined, overdue: undefined, dueState: 'dueSoon', status: undefined },
    ],
    ['overdue', { outstanding: undefined, overdue: true, dueState: undefined, status: undefined }],
    ['paid', { outstanding: undefined, overdue: undefined, dueState: undefined, status: 'paid' }],
    ['void', { outstanding: undefined, overdue: undefined, dueState: undefined, status: 'void' }],
  ] as const)('篩選 %s 只送自己那一個參數（打後端，不在前端篩）', (filter, expected) => {
    component['setFilter']('overdue');
    invoices.list.mockClear();

    component['setFilter'](filter);

    expect(component['chapterMode']()).toBe(false);
    expect(invoices.list).toHaveBeenLastCalledWith(expect.objectContaining(expected));
  });

  // #3082：篩選改共用 app-filter-bar；sheet 那欄是一組單選（按鈕），套用才生效
  it('篩選是一組單選：全部、未繳清、7 天內到期、逾期、家長回報待確認、已繳清、已作廢（用字跟章名）', () => {
    fixture.detectChanges();
    fbq('filter-bar-toggle')!.click();
    fixture.detectChanges();
    const opts = [...fbq('filter-sheet-filter')!.querySelectorAll('button')];
    expect(opts.map((b) => b.textContent!.trim())).toEqual([
      '全部',
      '未繳清',
      '7 天內到期',
      '逾期',
      '家長回報待確認',
      '已繳清',
      '已作廢',
    ]);
    opts[6].click();
    fbq('filter-sheet-apply')!.click();
    expect(component['listFilter']()).toBe('void');
    expect(invoices.list).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'void' }));
  });

  // 營收報表的「看逾期帳單」（#1314 RP3）帶 ?due= 進來
  it('?due=overdue 一進頁就是只看逾期', () => {
    const f = TestBed.createComponent(PaymentsPage);
    f.componentRef.setInput('page', { label: '繳費紀錄' });
    f.componentRef.setInput('due', 'overdue');
    invoices.list.mockClear();

    f.detectChanges();

    expect(f.componentInstance['listFilter']()).toBe('overdue');
    expect(invoices.list).toHaveBeenCalledWith(expect.objectContaining({ overdue: true }));
  });

  // 全站搜尋點帳單（易用性第 7 線④）帶 ?invoice= 進來：直接開那張的詳情
  it('?invoice=<id> 一進頁就讀那張、打開詳情；讀不到就停在列表', () => {
    const f = TestBed.createComponent(PaymentsPage);
    f.componentRef.setInput('page', { label: '繳費紀錄' });
    f.componentRef.setInput('invoice', 'inv-9');
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const open = vi.fn();
    (f.componentInstance as unknown as { openDetail: typeof open }).openDetail = open;
    invoices.get.mockReturnValue(of({ data: invoice({ id: 'inv-9' }) }));

    f.detectChanges();

    expect(invoices.get).toHaveBeenCalledWith('inv-9');
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 'inv-9' }));
    // 開完就把參數拿掉（replaceUrl），重新整理不會再開一次
    expect(nav).toHaveBeenCalledWith(
      [],
      expect.objectContaining({
        queryParams: { invoice: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      }),
    );

    const g = TestBed.createComponent(PaymentsPage);
    g.componentRef.setInput('page', { label: '繳費紀錄' });
    g.componentRef.setInput('invoice', 'gone');
    const open2 = vi.fn();
    (g.componentInstance as unknown as { openDetail: typeof open2 }).openDetail = open2;
    invoices.get.mockReturnValue(throwError(() => new Error('404')));
    g.detectChanges();
    expect(open2).not.toHaveBeenCalled();
  });

  it('?due= 不認得的值忽略，不是亂套', () => {
    const f = TestBed.createComponent(PaymentsPage);
    f.componentRef.setInput('page', { label: '繳費紀錄' });
    f.componentRef.setInput('due', 'void');

    f.detectChanges();

    expect(f.componentInstance['listFilter']()).toBe('all');
  });

  describe('搜尋框（學生名、家長名、帳單編號 → 後端 search）', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('打帳單編號：節流 300ms 後以 search 打後端，回第 1 頁、離開章節模式', () => {
      invoices.list.mockClear();

      component['onSearchChange']('INV-2610-012');
      vi.advanceTimersByTime(299);
      expect(invoices.list).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(invoices.list).toHaveBeenCalledTimes(1);
      expect(invoices.list).toHaveBeenCalledWith(
        expect.objectContaining({ search: 'INV-2610-012', page: 1, overdue: undefined }),
      );
      expect(component['chapterMode']()).toBe(false);
    });

    it('只有空白不算搜尋', () => {
      invoices.list.mockClear();
      component['onSearchChange']('   ');
      vi.advanceTimersByTime(300);
      expect(invoices.list).not.toHaveBeenCalled();
    });

    it('亂序：先發的搜尋後到，不蓋掉新的結果（switchMap）', () => {
      const first = new Subject<ReturnType<typeof listResponse>>();
      const second = new Subject<ReturnType<typeof listResponse>>();
      invoices.list.mockReset().mockReturnValueOnce(first).mockReturnValueOnce(second);

      component['onSearchChange']('陳');
      vi.advanceTimersByTime(300);
      component['onSearchChange']('陳小明');
      vi.advanceTimersByTime(300);

      second.next(listResponse([invoice({ id: 'new', studentName: '陳小明' })]));
      first.next(listResponse([invoice({ id: 'old', studentName: '陳大華' })], 9));

      expect(component['invoices']().map((i) => i.id)).toEqual(['new']);
      expect(component['totalRecords']()).toBe(1);
    });
  });

  it('換篩選條件時回到第一頁', () => {
    component['setFilter']('paid');
    component['onChapterPage'](2);
    expect(component['pageIndex']()).toBe(2);

    component['setFilter']('overdue');

    expect(component['pageIndex']()).toBe(1);
  });

  it('篩選後翻頁帶新的 page 重打 API', async () => {
    component['setFilter']('paid');
    invoices.list.mockClear().mockReturnValue(of(listResponse([invoice()], 137)));

    component['onChapterPage'](3);
    await fixture.whenStable();

    expect(invoices.list).toHaveBeenCalledWith(
      expect.objectContaining({ page: 3, status: 'paid' }),
    );
  });

  it('取數失敗時把總數歸零，不留上一次的數字', async () => {
    invoices.list.mockReturnValue(of(listResponse([invoice()], 137)));
    component['load']();
    await fixture.whenStable();
    expect(component['totalRecords']()).toBe(137);

    invoices.list.mockReturnValue(throwError(() => new Error('boom')));
    component['load']();
    await fixture.whenStable();

    expect(component['totalRecords']()).toBe(0);
  });

  // 整頁空白比一個錯誤訊息更難查 —— 失敗要看得見
  it('取數失敗時顯示失敗狀態而不是空清單', async () => {
    invoices.list.mockReturnValue(throwError(() => new Error('boom')));
    component['load']();
    await fixture.whenStable();

    expect(component['failed']()).toBe(true);
    expect(component['loading']()).toBe(false);
  });

  it('沒有待收／逾期的帳單 → 有圖；沒有已繳清的帳單 → 不配圖（#2701 c1）', async () => {
    invoices.list.mockReturnValue(of(listResponse([])));
    const src = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src');

    component['setFilter']('overdue');
    await fixture.whenStable();
    fixture.detectChanges();
    expect(src()).toContain('no-dues');

    component['setFilter']('paid');
    await fixture.whenStable();
    fixture.detectChanges();
    expect(src()).toBeUndefined();
  });

  it('搜尋沒有結果 → 搜尋無結果的圖（#2701 h1）', async () => {
    invoices.list.mockReturnValue(of(listResponse([])));
    component['searchQuery'].set('不存在的人');
    component['load']();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src'),
    ).toBe('/illustrations/empty/no-results-256.png');
  });

  it('重試會再打一次 API', async () => {
    invoices.list.mockReturnValue(throwError(() => new Error('boom')));
    component['load']();
    await fixture.whenStable();

    invoices.list.mockClear().mockReturnValue(of(listResponse([invoice()])));
    component['load']();
    await fixture.whenStable();

    expect(invoices.list).toHaveBeenCalledTimes(1);
    expect(component['failed']()).toBe(false);
  });

  it('清除篩選會同時清掉篩選與搜尋，回到章節模式', () => {
    component['setFilter']('paid');
    component['searchQuery'].set('陳');
    invoices.list.mockClear();

    component['clearFilters']();

    expect(component['listFilter']()).toBe('all');
    expect(component['searchQuery']()).toBe('');
    // 清完回到章節模式：主清單又是逾期章
    expect(invoices.list).toHaveBeenCalledWith(
      expect.objectContaining({ overdue: true, status: undefined, search: undefined }),
    );
  });

  // 計畫席 11-03 裁定（#2206）：sheet 的「清除」只清條件，搜尋框在 sheet 外不動；
  // 頁面上「沒有符合…」那顆清除篩選照舊連搜尋一起清（上一條）
  it('sheet 的清除只清篩選，搜尋留著', () => {
    component['setFilter']('overdue');
    component['searchQuery'].set('陳');
    fixture.detectChanges();
    invoices.list.mockClear();

    fbq('filter-bar-toggle')!.click();
    fixture.detectChanges();
    fbq('filter-sheet-clear')!.click();
    fbq('filter-sheet-apply')!.click();

    expect(component['listFilter']()).toBe('all');
    expect(component['searchQuery']()).toBe('陳');
    expect(invoices.list).toHaveBeenCalledWith(expect.objectContaining({ search: '陳' }));
  });

  it('手機條件 chip：預設不畫；選了「已繳清」出「帳單：已繳清」、篩選 1，從 sheet 改回全部就收掉', () => {
    fixture.detectChanges();
    expect(fbq('filter-bar-conditions')).toBeNull();
    expect(fbq('filter-bar-toggle')!.textContent!.trim()).toBe('篩選');

    component['setFilter']('paid');
    fixture.detectChanges();
    expect(fbq('filter-chip-filter')!.textContent!.replace(/\s+/g, '')).toBe('帳單：已繳清');
    expect(fbq('filter-bar-count')!.textContent!.trim()).toBe('1');

    fbq('filter-chip-filter')!.click();
    fixture.detectChanges();
    [...fbq('filter-sheet-filter')!.querySelectorAll('button')]
      .find((b) => b.textContent!.trim() === '全部')!
      .click();
    fbq('filter-sheet-apply')!.click();
    fixture.detectChanges();
    expect(component['listFilter']()).toBe('all');
    expect(fbq('filter-bar-conditions')).toBeNull();
  });

  // 開完帳最常見的下一步就是收錢（新生報名當場繳定金）
  it('開帳成功後直接打開那張帳單的詳情', () => {
    const opened: unknown[] = [];
    const dialogService = (component as unknown as { dialogService: { open: unknown } })
      .dialogService as { open: (c: unknown, cfg: { data?: unknown }) => unknown };
    const originalOpen = dialogService.open.bind(dialogService);
    dialogService.open = (c: unknown, cfg: { data?: unknown }) => {
      opened.push(cfg?.data);
      return { onClose: of(undefined) };
    };

    const created = invoice({ id: 'inv-new' });
    (component as unknown as { openDetail: (i: Invoice) => void }).openDetail(created);

    expect(opened).toHaveLength(1);
    expect((opened[0] as { invoice: Invoice }).invoice.id).toBe('inv-new');
    dialogService.open = originalOpen;
  });
  describe('#2316 同一位學生好幾張帳單分得出來', () => {
    it('逾期章照 API 的順序畫（#2447 API 整份排好，前端不再頁內重排），每列寫期別', async () => {
      const item = { type: 'tuition', periodMonth: '2026-10-01', note: null } as never;
      invoices.list.mockReturnValue(
        of(
          listResponse([
            invoice({ id: 'late', dueDate: '2026-10-20', items: [item] }),
            // 不同學生：同一位的會併成一列（#2651 N-9，另有 spec）
            invoice({ id: 'early', studentId: 'stu-2', dueDate: '2026-10-01', items: [item] }),
          ]),
        ),
      );
      component['load']();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      // API 給什麼順序就畫什麼順序：頁內重排會讓第 1 頁「看起來已排好」而誤判
      const order = [
        ...(fixture.nativeElement as HTMLElement).querySelectorAll('section[aria-label="逾期"] li'),
      ].map((li) => li.getAttribute('style')?.match(/inv-main-(\w+)/)?.[1]);
      expect(order).toEqual(['late', 'early']);
      const periods = (fixture.nativeElement as HTMLElement).querySelectorAll(
        '[data-testid="invoice-period"]',
      );
      // 結尾「›」看得出能點（D8）
      expect([...periods].map((p) => p.textContent?.trim())).toEqual([
        '10 月學費 ›',
        '10 月學費 ›',
      ]);
    });

    it('同一列的到期日只出現一次（#2625 二讀）：右邊已寫「M/D 到期」就不補，逾期列才補', async () => {
      const item = { type: 'tuition', periodMonth: null, note: '展示用' } as never;
      invoices.list.mockReturnValue(
        of(
          listResponse([
            invoice({ id: 'late', dueDate: '2020-07-15', items: [item] }),
            invoice({ id: 'later', studentId: 'stu-2', dueDate: '2099-07-15', items: [item] }),
          ]),
        ),
      );
      component['load']();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const rows = [
        ...(fixture.nativeElement as HTMLElement).querySelectorAll('section[aria-label="逾期"] li'),
      ].map((li) => li.textContent!.replace(/\s+/g, ' '));
      expect(rows[0]).toContain('學費（展示用） · 7/15 到期');
      expect(rows[0].match(/7\/15 到期/g)).toHaveLength(1);
      expect(rows[1].match(/7\/15 到期/g)).toHaveLength(1);
    });

    it('篩選後是章列清單、沒有表格（#2621 C-44）：部分繳寫「已收 X / Y」，到期日只寫一次', async () => {
      const item = { type: 'tuition', periodMonth: null, note: null } as never;
      component['setFilter']('outstanding');
      invoices.list.mockReturnValue(
        of(
          listResponse([
            invoice({ id: 'p', status: 'partial', total: 3600, netPaid: 1800, items: [item] }),
            invoice({ id: 'u', studentId: 'stu-2', status: 'unpaid', total: 3600, netPaid: 0 }),
          ]),
        ),
      );
      component['load']();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const host = fixture.nativeElement as HTMLElement;
      expect(host.querySelector('app-responsive-table, table')).toBeNull();
      const rows = [...host.querySelectorAll('[data-testid="filtered-list"] li')];
      expect(rows).toHaveLength(2);
      expect(rows[0].querySelector('[data-testid="invoice-paid"]')?.textContent?.trim()).toBe(
        '已收 1,800 / 3,600',
      );
      // 未繳不寫「已收 0」
      expect(rows[1].querySelector('[data-testid="invoice-paid"]')).toBeNull();
      expect(rows[0].textContent!.match(/到期/g)).toHaveLength(1);
    });

    it('逾期列點期別打開那張帳單的詳情（#2621 C-14：聯絡家長在詳情）', async () => {
      invoices.list.mockReturnValue(of(listResponse([invoice({ id: 'od-1' })])));
      component['load']();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const dialogService = (component as unknown as { dialogService: { open: unknown } })
        .dialogService as { open: (c: unknown, cfg: { data?: unknown }) => unknown };
      const opened: unknown[] = [];
      const originalOpen = dialogService.open.bind(dialogService);
      dialogService.open = (_c: unknown, cfg: { data?: unknown }) => {
        opened.push(cfg?.data);
        return { onClose: of(undefined) };
      };
      const period = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        'section[aria-label="逾期"] [data-testid="invoice-period"]',
      )!;
      expect(period.getAttribute('aria-label')).toMatch(/，看 陳小明 的帳單$/);
      period.click();
      expect((opened[0] as { invoice: Invoice }).invoice.id).toBe('od-1');
      dialogService.open = originalOpen;
    });
  });

  describe('#1314 P1／P2 逾期章、已繳清章與色面', () => {
    const text = () =>
      (fixture.nativeElement as HTMLElement).textContent?.replace(/\s+/g, ' ') ?? '';
    const render = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    /** A：h1 判斷順序由上往下，第一個成立的就用（規格 ③A） */
    const h1 = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('h1')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim();
    const withSummary = async (over: Partial<InvoiceSummary> | 'error' | 'pending') => {
      invoices.summary.mockReturnValue(
        over === 'error'
          ? throwError(() => new Error('boom'))
          : over === 'pending'
            ? NEVER
            : of(summary(over)),
      );
      component['loadSummary']();
      await render();
    };
    const zeroStatus = {
      unpaid: { count: 0, outstanding: 0 },
      partial: { count: 0, outstanding: 0 },
      paid: { count: 0, received: 0 },
      overrefunded: { count: 0 },
      void: { count: 0 },
    };

    it('A2 有逾期：「目前待收 NT$ X，其中逾期 NT$ Y。」；副行 B1「10 月開出 NT$ A，已收 P%」，不寫還差、已收金額', async () => {
      await render();
      expect(h1()).toBe('目前待收 NT$ 26,000， 其中逾期 NT$ 15,000。');
      expect(text()).toContain('10 月開出 NT$ 200,000，已收 75%');
      for (const no of ['還差', '全部待收', '應收', '已收 NT$', '累計收到'])
        expect(text()).not.toContain(no);
    });

    it('A1 沒有逾期：寫出「沒有逾期」（不然跟讀不到一樣短）', async () => {
      await withSummary({ overdue: { count: 0, outstanding: 0 } });
      expect(h1()).toBe('目前待收 NT$ 26,000， 沒有逾期。');
    });

    it('A3 全部逾期：「…，全部已經逾期。」', async () => {
      await withSummary({ overdue: { count: 7, outstanding: 26000 } });
      expect(h1()).toBe('目前待收 NT$ 26,000， 全部已經逾期。');
    });

    it('A4 待收 0（或負的）：「目前沒有待收的帳單。」不寫負數', async () => {
      await withSummary({ outstanding: 0, overdue: { count: 0, outstanding: 0 } });
      expect(h1()).toBe('目前沒有待收的帳單。');
      await withSummary({ outstanding: -500, overdue: { count: 0, outstanding: 0 } });
      expect(h1()).toBe('目前沒有待收的帳單。');
      expect(text()).not.toContain('-500');
    });

    it('A5／L 一張帳單都沒有：h1「還沒有開過帳單。」，副行空、逾期章與摘要列不畫，空狀態只有插圖＋開帳單（不放標題）', async () => {
      await withSummary({
        byStatus: zeroStatus,
        outstanding: 0,
        overdue: { count: 0, outstanding: 0 },
        month: { month: '2026-12', billed: 0, received: 0 },
      });
      expect(h1()).toBe('還沒有開過帳單。');
      expect(text()).not.toContain('還沒開出帳單');
      expect(text().match(/還沒有開過帳單/g)).toHaveLength(1);
      const host = fixture.nativeElement as HTMLElement;
      expect(host.querySelector('section[aria-label="逾期"]')).toBeNull();
      expect(host.querySelector('.colls')).toBeNull();
      const empty = host.querySelector('[data-testid="never-billed"]')!;
      expect(empty.querySelector('h2, h3')).toBeNull();
      // 字跟工具列主鈕同一份（#3013）
      expect(empty.textContent?.trim()).toBe(component['runTitle']());
      // #3156：手機砍（同工具列那顆），桌機照有
      const run = empty.querySelector('[data-testid="never-billed-run"]')!;
      expect(run.className.split(/\s+/)).toContain('max-[640.02px]:hidden');
      expect(run.className.split(/\s+/)).not.toContain('min-[640.02px]:hidden');
    });

    it('A-0／B-0 還沒回來：h1 不寫字（不退回頁名）、副行空、摘要列不畫', async () => {
      // 第一次進頁、換分校之後（C3）才是「還不知道」；重讀不清畫面
      invoices.summary.mockReturnValue(NEVER);
      component['clearForCampus']();
      component['loadSummary']();
      await render();
      expect(h1()).toBe('');
      expect(text()).not.toContain('繳費紀錄');
      expect((fixture.nativeElement as HTMLElement).querySelector('.colls')).toBeNull();
    });

    it('B2 還沒開出＋預覽有要開的：接「預計約 NT$ X」（學費＋餐費，帶頂欄分校）；讀不到或 0 不接', async () => {
      billingRuns.preview.mockReturnValue(
        of({ students: 40, tuitionTotal: 150000, mealTotal: 11750 } as never),
      );
      await withSummary({ month: { month: '2026-12', billed: 0, received: 0 } });
      expect(text()).toContain('12 月還沒開出帳單，預計約 NT$ 161,750');
      const est = billingRuns.preview.mock.calls.at(-1)!;
      expect(est[0]).toEqual({ periodMonth: component['today']().slice(0, 7) });
      expect(est[1]).toBe(component['campusId']());

      billingRuns.preview.mockReturnValue(throwError(() => new Error('x')));
      await withSummary({ month: { month: '2026-12', billed: 0, received: 0 } });
      expect(text()).toContain('12 月還沒開出帳單');
      expect(text()).not.toContain('預計約');

      billingRuns.preview.mockReturnValue(
        of({ students: 0, tuitionTotal: 0, mealTotal: 0 } as never),
      );
      await withSummary({ month: { month: '2026-12', billed: 0, received: 0 } });
      expect(text()).not.toContain('預計約');

      // 開出了就回到「開出 X，已收 N%」，不接預計
      billingRuns.preview.mockReturnValue(
        of({ students: 3, tuitionTotal: 9000, mealTotal: 0 } as never),
      );
      await withSummary({ month: { month: '2026-12', billed: 100000, received: 37000 } });
      expect(text()).not.toContain('預計約');
    });

    it('B2 本月還沒開出：「12 月還沒開出帳單」，句後不接動作、不除', async () => {
      await withSummary({ month: { month: '2026-12', billed: 0, received: 0 } });
      expect(text()).toContain('12 月還沒開出帳單');
      expect(text()).not.toContain('應收 NT$ 0');
      expect(h1()).toBe('目前待收 NT$ 26,000， 其中逾期 NT$ 15,000。');
      expect(component['receivedPct']()).toBeNull();
      expect(text()).not.toContain('NaN');
      const sub = (fixture.nativeElement as HTMLElement).querySelector('h1')!.nextElementSibling;
      expect(sub?.querySelector('a, button')).toBeNull();
    });

    it('B 的 P 無條件捨去、上限 100：999/1000＝99%、溢繳＝100%；長條讀屏「12 月開出的已收 P%」', async () => {
      await withSummary({ month: { month: '2026-12', billed: 1000, received: 999 } });
      expect(text()).toContain('12 月開出 NT$ 1,000，已收 99%');
      const bar = (fixture.nativeElement as HTMLElement).querySelector('[role="img"]')!;
      expect(bar.getAttribute('aria-label')).toBe('12 月開出的已收 99%');
      await withSummary({ month: { month: '2026-12', billed: 1000, received: 1200 } });
      expect(text()).toContain('已收 100%');
    });

    it('summary 讀不到（A-x／B-x／G-x）：說讀不到，不說成沒有；重試只有色面一顆、只重打 summary；逾期章照畫', async () => {
      invoices.list.mockReturnValue(of(listResponse([invoice()], 1)));
      component['load']();
      await withSummary('error');
      expect(component['summary']()).toBe('error');
      expect(h1()).toBe('待收金額沒有讀到。');
      expect(text()).toContain('可能是連線問題。');
      expect(text()).toContain('快到期與已繳清的帳單沒有讀到。');
      for (const no of [
        '目前沒有待收',
        '沒有逾期',
        '全部已經逾期',
        '還沒有開過帳單',
        '還沒開出帳單',
        'NT$ 26,000',
      ])
        expect(text()).not.toContain(no);
      const host = fixture.nativeElement as HTMLElement;
      expect(host.querySelectorAll('[data-testid="chapter-empty"]')).toHaveLength(0);
      // 逾期章頭讀 by-student，照畫
      expect(host.querySelector('[data-testid="overdue-tally"]')?.textContent).toContain(
        '1 位 · 1 張',
      );
      const retries = [...host.querySelectorAll('button')].filter(
        (b) => b.textContent?.trim() === '重試',
      );
      expect(retries).toHaveLength(1);
      invoices.summary.mockClear().mockReturnValue(of(summary()));
      invoices.list.mockClear();
      retries[0]!.click();
      await render();
      expect(invoices.summary).toHaveBeenCalledTimes(1);
      expect(invoices.list).not.toHaveBeenCalled();
      expect(h1()).toBe('目前待收 NT$ 26,000， 其中逾期 NT$ 15,000。');
    });

    it('章名數字直接用彙總：逾期、7 天內到期、還沒到期各自的張數與待收，已繳清＝繳清＋多退', async () => {
      invoices.list.mockReturnValue(of(listResponse([invoice()], 4)));
      component['load']();
      await render();
      // 逾期章頭讀 by-student 的 meta（位、張、金額同一支），不讀 summary（E）
      expect(text()).toContain('4 位 · 1 張');
      expect(text()).toContain('7 天內到期');
      expect(text()).toContain('2 張 · 待收 NT$ 6,000');
      // #2651：原本叫「未到期」，跟「7 天內到期」語意重疊；#2735 D：「7 天後到期」讀成第 7 天，改從 days+1 寫
      expect(text()).toContain('8 天以上才到期');
      expect(text()).not.toContain('7 天後到期');
      expect(text()).not.toContain('未到期');
      expect(text()).toContain('1 張 · 待收 NT$ 5,000');
      const paid = component['chapterList']().find((c) => c.key === 'paid');
      expect(paid?.count).toBe(17);
      // 已繳清章寫「合計」（只算已繳清的淨收，原名「累計收到」名不符實）；張數含多退、金額不含，要寫出來（G3）
      expect(text()).toContain('17 張 · 合計 NT$ 151,700 · 其中 1 張多退');
      // 三章都是共用的摺疊摘要列（#1705）；箭頭由 .coll__sum::after 畫，不再用圖示
      expect(
        (fixture.nativeElement as HTMLElement).querySelectorAll(
          '.colls > details.coll > summary.coll__sum',
        ).length,
      ).toBe(3);
      // 順序照 A6
      expect(component['chapterList']().map((c) => c.key)).toEqual(['dueSoon', 'notDue', 'paid']);
    });

    // #1314 Z 批：章裡的分頁器換成 A6 精簡版 app-pager，不再是 PrimeNG 的 p-paginator
    const pagerNext = (root: Element) =>
      Array.from(root.querySelectorAll<HTMLButtonElement>('app-pager button')).find((b) =>
        b.textContent?.includes('下一頁'),
      )!;

    it('逾期章超過一頁：分頁單位是學生（#2651 N-9），按下一頁帶 page: 2 重抓', async () => {
      invoices.list.mockReturnValue(of(listResponse([invoice()], 45)));
      component['load']();
      await render();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('p-paginator')).toBeNull();
      expect(el.querySelector('app-pager [data-part="status"]')?.textContent?.trim()).toBe(
        '第 1／3 頁 · 每頁 20 位',
      );

      invoices.list.mockClear();
      pagerNext(el).click();
      expect(component['pageIndex']()).toBe(2);
      expect(invoices.list).toHaveBeenCalledWith(expect.objectContaining({ page: 2 }));
    });

    it('展開的章超過一頁：章裡的分頁器按下一頁，只重抓那一章的第 2 頁', async () => {
      await render();
      invoices.list.mockReturnValue(of(listResponse([invoice()], 25)));
      component['onChapterToggle']('dueSoon', true);
      await render();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('p-paginator')).toBeNull();

      invoices.list.mockClear();
      pagerNext(el).click();
      await render();
      expect(component['chapters']().dueSoon.page).toBe(2);
      expect(invoices.list).toHaveBeenCalledWith(
        expect.objectContaining({ dueState: 'dueSoon', page: 2 }),
      );
    });

    it('章名的天數讀 summary.dueSoon.days，不是前端寫死的 7', async () => {
      invoices.summary.mockReturnValue(
        of(summary({ dueSoon: { count: 2, outstanding: 6000, days: 10 } })),
      );
      component['loadSummary']();
      await render();
      expect(text()).toContain('10 天內到期');
      expect(text()).not.toContain('7 天內到期');
      expect('DUE_SOON_DAYS' in component).toBe(false);
    });

    it("G1'／G3' 0 張也畫：灰列寫「沒有」（已繳清「還沒有」）、不可展開；章名是 h2", async () => {
      await withSummary({
        dueSoon: { count: 0, outstanding: 0, days: 7 },
        byStatus: {
          ...summary().byStatus,
          paid: { count: 0, received: 0 },
          overrefunded: { count: 0 },
        },
      });
      const host = fixture.nativeElement as HTMLElement;
      const empties = [...host.querySelectorAll('[data-testid="chapter-empty"]')].map(
        (e) =>
          `${e.querySelector('h2')?.textContent?.trim()} ${e.querySelector('.coll__m')?.textContent?.trim()}`,
      );
      expect(empties).toEqual(['7 天內到期 沒有', '已繳清 還沒有']);
      expect(host.querySelectorAll('[data-testid="chapter-empty"] details')).toHaveLength(0);
      expect([...host.querySelectorAll('.colls h2')].map((h) => h.textContent?.trim())).toEqual([
        '7 天內到期',
        '8 天以上才到期',
        '已繳清',
      ]);
    });
    it.each(['dueSoon', 'notDue'] as const)(
      '%s 章收著，展開才抓，且送 dueState（互斥章篩選）',
      async (key) => {
        await render();
        invoices.list.mockClear();
        expect(invoices.list).not.toHaveBeenCalled();

        component['onChapterToggle'](key, true);
        await render();

        expect(invoices.list).toHaveBeenCalledWith(
          expect.objectContaining({ dueState: key, page: 1, pageSize: 20 }),
        );
        expect(component['chapters']()[key].open).toBe(true);
        // 其他章不受影響
        expect(component['chapters']().paid.open).toBe(false);
      },
    );

    it('已繳清章收著：展開才抓；多退排在繳清前面', async () => {
      await render();
      invoices.list.mockClear();
      invoices.list.mockImplementation(((p: { status?: string }) =>
        of(
          p.status === 'overrefunded'
            ? listResponse([invoice({ id: 'over', status: 'overrefunded', netPaid: -300 })])
            : listResponse([invoice({ id: 'paid', status: 'paid', netPaid: 4500 })]),
        )) as never);

      component['onChapterToggle']('paid', true);
      await render();

      expect(invoices.list).toHaveBeenCalledWith(expect.objectContaining({ status: 'paid' }));
      expect(invoices.list).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'overrefunded' }),
      );
      expect(component['chapters']().paid.rows.map((i) => i.id)).toEqual(['over', 'paid']);
      expect(component['dueText'](invoice({ status: 'overrefunded', netPaid: -300 }))).toBe('多退');
      // #3219：溢繳在列表就看得到，不必點進詳情
      const paid = { status: 'paid' as const, total: 3600, payments: [] };
      expect(component['dueText'](invoice({ ...paid, netPaid: 3900 }))).toBe(
        '已繳清 · 溢繳 300 元',
      );
      expect(component['dueText'](invoice({ ...paid, netPaid: 3600 }))).toBe('已繳清');
      // #3469：0 元、沒收退過的寫不用繳（仍在已繳清這章）；收了又退到 0 的仍是已繳清
      const zero = { status: 'paid' as const, total: 0, netPaid: 0 };
      expect(component['dueText'](invoice({ ...zero, payments: [] }))).toBe('不用繳');
      expect(
        component['dueText'](
          invoice({
            ...zero,
            payments: [
              { kind: 'payment', amount: 3000, paidAt: '2026-10-02' },
              { kind: 'refund', amount: 3000, paidAt: '2026-10-03' },
            ] as never,
          }),
        ),
      ).toBe('10/2 繳清');
      expect(component['chapterAmount'](invoice({ status: 'overrefunded', netPaid: -300 }))).toBe(
        300,
      );
    });

    it('到期兩章的列文字：今天到期、N 天後到期、M/D 到期、沒有到期日', async () => {
      await render();
      const today = component['today']();
      const plus = (n: number) => {
        const d = new Date(`${today}T12:00:00`);
        d.setDate(d.getDate() + n);
        return format(d, 'yyyy-MM-dd');
      };
      const text = (dueDate: string | null) =>
        component['dueText'](invoice({ status: 'unpaid', dueDate }));
      expect(text(today)).toBe('今天到期');
      expect(text(plus(3))).toBe('3 天後到期');
      expect(text(plus(7))).toBe('7 天後到期');
      expect(text(plus(8))).toMatch(/^\d+\/\d+ 到期$/);
      expect(text(null)).toBe('還沒設到期日');
    });

    it('逾期章的「逾期 N 天」用台北今天算', async () => {
      const today = component['today']();
      const y = +today.slice(0, 4);
      const due = `${y - 1}-${today.slice(5)}`;
      const days = component['dueText'](invoice({ dueDate: due }));
      expect(days).toMatch(/^逾期 36[56] 天$/);
    });

    it('已作廢那一行：點「顯示」切到已作廢篩選，列是章列（寫「已作廢」與帳單金額，不寫逾期）', async () => {
      await render();
      expect(text()).toContain('另有 3 張已作廢');
      invoices.list
        .mockClear()
        .mockReturnValue(
          of(listResponse([invoice({ status: 'void', total: 3600, dueDate: '2020-01-01' })])),
        );

      [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')]
        .find((b) => b.textContent?.trim() === '顯示')!
        .click();
      await render();

      expect(invoices.list).toHaveBeenCalledWith(expect.objectContaining({ status: 'void' }));
      const row = (fixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="filtered-list"] li',
      )!.textContent!;
      expect(row).toContain('已作廢');
      expect(row).toContain('3,600');
      // 已作廢的列也有〔詳情〕（看作廢原因、列印）
      expect(
        (fixture.nativeElement as HTMLElement).querySelector(
          '[data-testid="filtered-list"] li [data-testid="invoice-detail"]',
        ),
      ).not.toBeNull();
      expect(row).not.toContain('逾期');
    });
  });
  describe('#1314 殘差 PR-1：工具列與章頭', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const rows = () => [
      invoice({ id: 'inv-1', dueDate: '2020-01-01' }),
      invoice({ id: 'inv-2', dueDate: '2020-01-01' }),
    ];

    it('搜尋框 placeholder 照稿，且不再有學生自動完成', () => {
      fixture.detectChanges();
      const input = el().querySelector('input[aria-label="搜尋帳單"]') as HTMLInputElement;
      expect(input.placeholder).toBe('找學生、家長或帳單編號');
      expect(el().querySelector('app-student-autocomplete')).toBeNull();
    });

    it('逾期章頭沒有「全部提醒」（#1625：催繳紀錄拿掉，聯絡家長改在帳單詳情）', async () => {
      invoices.list.mockReturnValue(of(listResponse(rows())));
      component['load']();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(el().textContent).not.toContain('全部提醒');
    });

    it('匯出面板是原生 popover（A6 .xp，同報表／餐費）：觸發鈕指向它、三個範圍 radio、點了改範圍', () => {
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const panel = el.querySelector('#payments-export')!;

      expect(panel.hasAttribute('popover')).toBe(true);
      expect(el.querySelector('button[aria-label="匯出"]')?.getAttribute('popovertarget')).toBe(
        'payments-export',
      );
      const radios = [...panel.querySelectorAll<HTMLInputElement>('input[type=radio]')];
      expect(radios.map((r) => r.value)).toEqual(['all', 'overdue', 'outstanding']);
      radios[1]!.click();
      expect(component['exportScope']()).toBe('overdue');
    });

    // #2381：張數跟匯出同一支查詢（只差 pageSize 1），失敗的那格不寫 0
    it('範圍旁的張數（A6 .xp__n）：三個範圍各打一次 pageSize 1；失敗留空；改月份重打', () => {
      invoices.list.mockClear();
      invoices.list.mockImplementation((params?: unknown) => {
        const p = params as { overdue?: boolean; outstanding?: boolean };
        if (p.outstanding) return throwError(() => new Error('x'));
        return of(listResponse([], p.overdue ? 2 : 7));
      });

      component['loadExportCounts']({ newState: 'closed' } as never);
      expect(invoices.list).not.toHaveBeenCalled();
      component['loadExportCounts']({ newState: 'open' } as never);
      fixture.detectChanges();

      const month = component['exportMonth']();
      expect(invoices.list).toHaveBeenCalledTimes(3);
      // #2444：逾期的張數不分月份；其他兩個範圍看月份
      expect(invoices.list).toHaveBeenCalledWith(
        expect.objectContaining({ issuedMonth: undefined, overdue: true, page: 1, pageSize: 1 }),
      );
      expect(invoices.list).toHaveBeenCalledWith(
        expect.objectContaining({ issuedMonth: month, overdue: undefined, pageSize: 1 }),
      );
      const labels = [
        ...(fixture.nativeElement as HTMLElement).querySelectorAll('#payments-export label'),
      ].map((l) => l.textContent!.replace(/\s+/g, ''));
      expect(labels.filter((t) => /全部帳單|只有逾期|還沒繳清/.test(t))).toEqual([
        '全部帳單7張',
        '只有逾期2張',
        '還沒繳清',
      ]);

      invoices.list.mockClear();
      const input = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
        '#payments-export input[type=month]',
      )!;
      input.value = '2026-01';
      input.dispatchEvent(new Event('input'));
      expect(invoices.list).toHaveBeenCalledWith(
        expect.objectContaining({ issuedMonth: '2026-01', pageSize: 1 }),
      );
    });

    it('匯出預設當月；逾期範圍送 overdue、不帶月份（#2444），檔名寫今天', async () => {
      const writeFile = vi.fn();
      const sheet_add_aoa = vi.fn();
      vi.doMock('xlsx', () => ({
        utils: {
          json_to_sheet: vi.fn(() => ({})),
          sheet_add_aoa,
          book_new: vi.fn(() => ({})),
          book_append_sheet: vi.fn(),
        },
        writeFile,
      }));
      const month = component['systemClock'].todayTaipei().slice(0, 7);
      expect(component['exportMonth']()).toBe(month);
      component['exportScope'].set('overdue');
      invoices.list.mockClear();
      invoices.list.mockReturnValue(of(listResponse(rows())));

      const panel = { hidePopover: vi.fn() };
      await component['exportInvoices'](panel as never);

      // 成功才收起原生 popover（#2290 匯出系列換成 .xp）
      expect(panel.hidePopover).toHaveBeenCalledTimes(1);
      expect(invoices.list).toHaveBeenCalledWith(
        expect.objectContaining({
          issuedMonth: undefined,
          overdue: true,
          outstanding: undefined,
          pageSize: 200,
        }),
      );
      const today = component['systemClock'].todayTaipei();
      expect(writeFile).toHaveBeenCalledWith(expect.anything(), `帳單_只有逾期_${today}.xlsx`);
      // 最後一列註明（R34，#3371）；放第一列的話標題列就跑掉了
      expect(sheet_add_aoa).toHaveBeenCalledWith({}, [['時間為台灣時間']], { origin: -1 });
      vi.doUnmock('xlsx');
    });

    // #1718：部署後的舊分頁按匯出，xlsx 的 chunk 已經不在 —— 顯示新版提示條，不是「匯出失敗，請稍後再試」
    it('匯出撞到舊版 chunk：亮新版提示條，不跳「匯出失敗」', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const toasts: { severity: string }[] = [];
      vi.spyOn(component['messageService'], 'add').mockImplementation((m) => {
        toasts.push(m as { severity: string });
      });
      invoices.list.mockClear();
      invoices.list.mockReturnValue(
        throwError(() => new TypeError('Failed to fetch dynamically imported module: /x.js')),
      );

      await component['exportInvoices']({ hidePopover: vi.fn() } as never);

      expect(TestBed.inject(AppVersionService).isStale()).toBe(true);
      expect(toasts.filter((t) => t.severity === 'error')).toEqual([]);
      expect(component['exporting']()).toBe(false);
    });

    it('#2444 選逾期：月份欄停用、說明改成不分月份；全部帳單仍帶月份', async () => {
      const el = fixture.nativeElement as HTMLElement;
      component['exportScope'].set('overdue');
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(
        el.querySelector<HTMLInputElement>('#payments-export input[type=month]')!.disabled,
      ).toBe(true);
      expect(el.querySelector('[data-testid="export-hint"]')!.textContent).toContain(
        '只有逾期不分月份',
      );

      component['exportScope'].set('all');
      invoices.list.mockClear();
      invoices.list.mockReturnValue(of(listResponse([], 0)));
      await component['exportInvoices']({ hidePopover: vi.fn() } as never);
      expect(invoices.list).toHaveBeenCalledWith(
        expect.objectContaining({ issuedMonth: component['exportMonth']() }),
      );
    });

    it('#2444 這個範圍 0 張：匯出鈕停用並寫原因；張數還沒回來不擋', () => {
      const el = fixture.nativeElement as HTMLElement;
      const go = () => el.querySelector<HTMLButtonElement>('[data-testid="export-go"]')!;
      component['exportCounts'].set({});
      fixture.detectChanges();
      expect(go().disabled).toBe(false);

      component['exportCounts'].set({ all: 5, overdue: 0, outstanding: 3 });
      component['exportScope'].set('overdue');
      fixture.detectChanges();
      expect(go().disabled).toBe(true);
      expect(go().getAttribute('aria-describedby')).toBe('export-empty');
      expect(el.querySelector('#export-empty')!.textContent).toContain('這個範圍沒有帳單');

      component['exportScope'].set('all');
      fixture.detectChanges();
      expect(go().disabled).toBe(false);
      expect(el.querySelector('#export-empty')).toBeNull();
    });

    it('匯出超過一頁：用 meta.total 判斷收完', async () => {
      vi.doMock('xlsx', () => ({
        utils: {
          json_to_sheet: vi.fn(() => ({})),
          sheet_add_aoa: vi.fn(),
          book_new: vi.fn(() => ({})),
          book_append_sheet: vi.fn(),
        },
        writeFile: vi.fn(),
      }));
      invoices.list.mockClear();
      invoices.list
        .mockReturnValueOnce(of(listResponse(rows(), 3)))
        .mockReturnValueOnce(of(listResponse([invoice({ id: 'inv-3' })], 3, 2)));

      await component['exportInvoices']({ hidePopover: vi.fn() } as never);

      expect(invoices.list).toHaveBeenCalledTimes(2);
      expect(invoices.list).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }));
      vi.doUnmock('xlsx');
    });
  });

  // #3082 計畫席 12-18：開帳單渲染兩份——手機在搜尋下一列（filterBarExtra）、桌機在頁面行動最左。
  // 同一時間只能看得到一顆：兩份各帶互補的斷點隱藏（jsdom 沒有版面，守的是這組互補），字與徽章同值
  describe('開帳單兩份（#3082）', () => {
    const copies = () => [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
        '[data-testid="open-billing-run"]',
      ),
    ];

    it('一份在搜尋下一列、手機才看得到；一份在頁面行動、桌機才看得到', () => {
      fixture.detectChanges();
      const [narrow, wide] = copies();
      expect(copies()).toHaveLength(2);
      expect(narrow.closest('app-page-actions')).toBeNull();
      expect(narrow.classList).toContain('wide:hidden');
      expect(narrow.classList).not.toContain('max-wide:hidden');
      expect(wide.closest('app-page-actions')).not.toBeNull();
      expect(wide.classList).toContain('max-wide:hidden');
      expect(wide.classList).not.toContain('wide:hidden');
    });
  });

  describe('#1314 列：收款／收據，整列不可點（A6；「提醒」在 #1625 拿掉）', () => {
    type Internals = {
      dialogService: { open: (c: unknown, cfg: { data?: unknown }) => unknown };
      messageService: { add: (m: { severity: string; detail?: string }) => void };
      collect: (i: Invoice) => void;
    };
    const internals = () => component as unknown as Internals;
    const el = () => fixture.nativeElement as HTMLElement;
    const text = () => el().textContent?.replace(/\s+/g, ' ') ?? '';
    const render = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const toasts: { severity: string; detail?: string }[] = [];
    let dialogData: unknown[] = [];
    let dialogComponents: unknown[] = [];
    let dialogResult: unknown = undefined;

    beforeEach(() => {
      toasts.length = 0;
      dialogData = [];
      dialogComponents = [];
      dialogResult = undefined;
      internals().messageService.add = (m) => toasts.push(m);
      internals().dialogService.open = (c, cfg) => {
        dialogComponents.push(c);
        dialogData.push(cfg?.data);
        return { onClose: of(dialogResult) };
      };
    });

    const overdueRows = () => [
      invoice({ id: 'inv-1', studentId: 'stu-1', studentName: '陳小明', dueDate: '2020-01-01' }),
      invoice({ id: 'inv-2', studentId: 'stu-2', studentName: '林小美', dueDate: '2020-01-01' }),
    ];
    const loadOverdue = async (rows = overdueRows()) => {
      invoices.list.mockReturnValue(of(listResponse(rows, rows.length)));
      component['load']();
      await render();
    };

    // #1732：連續請假滿 N 個上課日還沒處理 → 名字旁「連請 N 天」，連到學生檔案的帳單章
    it('連續請假小標：只問畫面上的學生、有未處理的段才畫，連到 #billing', async () => {
      leaveStreaks.flags.mockClear();
      leaveStreaks.flags.mockReturnValue(
        of({
          data: [{ studentId: 'stu-2', firstDay: '2026-10-14', lastDay: '2026-10-16', days: 3 }],
        }),
      );
      await loadOverdue();
      await new Promise((resolve) => setTimeout(resolve, 80)); // debounce
      fixture.detectChanges();

      expect(leaveStreaks.flags).toHaveBeenLastCalledWith(['stu-1', 'stu-2']);
      const pills = el().querySelectorAll('[data-testid="streak-pill"]');
      expect(pills).toHaveLength(1);
      expect(pills[0]!.textContent).toContain('連請 3 天');
      expect(pills[0]!.getAttribute('href')).toBe('/admin/students/stu-2#billing');
    });

    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve, 80)); // debounce
      fixture.detectChanges();
    };
    const pills = () => [...el().querySelectorAll('[data-testid="streak-pill"]')];

    it('連續請假：API 一次最多 100 個 → 101 位學生分兩批（100＋1）', async () => {
      leaveStreaks.flags.mockClear();
      leaveStreaks.flags.mockReturnValue(of({ data: [] }));
      const rows = Array.from({ length: 101 }, (_, n) =>
        invoice({
          id: `inv-${n}`,
          studentId: `stu-${String(n).padStart(3, '0')}`,
          dueDate: '2020-01-01',
        }),
      );
      await loadOverdue(rows);
      await settle();
      const sizes = leaveStreaks.flags.mock.calls.slice(-2).map(([ids]) => ids.length);
      expect(sizes).toEqual([100, 1]);
    });

    it('同一位學生兩段（3 天、5 天）：小標寫最大的 5', async () => {
      leaveStreaks.flags.mockReturnValue(
        of({
          data: [
            { studentId: 'stu-1', firstDay: '2026-09-01', lastDay: '2026-09-03', days: 5 },
            { studentId: 'stu-1', firstDay: '2026-10-14', lastDay: '2026-10-16', days: 3 },
          ],
        }),
      );
      await loadOverdue();
      await settle();
      expect(pills().map((p) => p.textContent!.trim())).toEqual(['連請 5 天']);
    });

    it('查詢失敗一次之後，學生換了照常再抓、會畫（失敗不能讓整條訂閱斷掉）', async () => {
      leaveStreaks.flags.mockReturnValueOnce(throwError(() => new Error('x')));
      await loadOverdue();
      await settle();
      expect(pills()).toHaveLength(0);

      leaveStreaks.flags.mockReturnValue(
        of({
          data: [{ studentId: 'stu-9', firstDay: '2026-10-14', lastDay: '2026-10-16', days: 3 }],
        }),
      );
      await loadOverdue([invoice({ id: 'inv-9', studentId: 'stu-9', dueDate: '2020-01-01' })]);
      await settle();
      expect(pills()).toHaveLength(1);
    });

    it('連續請假查詢失敗：不畫小標，帳單照常', async () => {
      leaveStreaks.flags.mockReturnValue(throwError(() => new Error('x')));
      await loadOverdue();
      await new Promise((resolve) => setTimeout(resolve, 80));
      fixture.detectChanges();
      expect(el().querySelectorAll('[data-testid="streak-pill"]')).toHaveLength(0);
      expect(el().querySelector('a[href="/admin/students/stu-1"]')).not.toBeNull();
    });

    // #2991 第 11 列（計畫席裁）：逾期章頭一行看得到的「依設定：…」，有改設定權限才有連結
    describe('「連請」的來源（#2991 第 11 列）', () => {
      const source = () => el().querySelector('[data-testid="streak-source"]');
      const text = () => source()?.textContent?.replace(/\s+/g, ' ').trim();
      const withStreak = () =>
        leaveStreaks.flags.mockReturnValue(
          of({
            data: [{ studentId: 'stu-2', firstDay: '2026-10-14', lastDay: '2026-10-16', days: 3 }],
          }),
        );
      const as = (permissions: string[]) => {
        const auth = TestBed.inject(AuthService);
        auth['_activeRole'].set('admin');
        auth['_permissions'].set(permissions);
      };

      it('有改設定權限：「依設定：連續請假滿 3 個上課日標「連請」 · 改設定」，連到設定頁繳費段', async () => {
        as(['manage_finance', 'manage_org_settings']);
        withStreak();
        await loadOverdue();
        await settle();
        expect(text()).toBe('依設定：連續請假滿 3 個上課日標「連請」 · 改設定');
        expect(source()!.querySelector('a')!.getAttribute('href')).toBe(
          '/admin/settings/general#finance',
        );
      });

      it('沒有改設定權限：只有文字', async () => {
        as(['manage_finance']);
        withStreak();
        await loadOverdue();
        await settle();
        expect(text()).toBe('依設定：連續請假滿 3 個上課日標「連請」');
        expect(source()!.querySelector('a')).toBeNull();
      });

      it('逾期清單裡沒有「連請」：不寫來源', async () => {
        leaveStreaks.flags.mockReturnValue(of({ data: [] }));
        await loadOverdue();
        await settle();
        expect(source()).toBeNull();
      });

      it('讀不到天數（沒有財務設定）：寫設定名，不猜天數', async () => {
        orgSettings.settings.set({});
        withStreak();
        await loadOverdue();
        await settle();
        expect(text()).toMatch(/^依設定：連續請假提醒/);
      });
    });

    it('姓名連到學生檔案；整列不是按鈕，沒有「的帳單詳情」那顆整列可點的鈕', async () => {
      await loadOverdue();

      const link = el().querySelector('a[href="/admin/students/stu-1"]');
      expect(link?.textContent).toContain('陳小明');
      expect(el().querySelector('button[aria-label$="的帳單詳情"]')).toBeNull();
      expect(el().querySelectorAll('app-invoice-actions')).toHaveLength(2);
    });

    it('姓名旁有年級（中文標籤）；逾期是「！」圈圈圖示；金額加大加粗；列上只有一顆主要鈕＋⋯', async () => {
      await loadOverdue([invoice({ studentGrade: 'J3', dueDate: '2020-01-01' })]);

      // A6：年級在連結外（連結只有名字），14px 灰
      expect(el().querySelector('li a')?.textContent?.trim()).toBe('陳小明');
      expect(el().querySelector('li a + span')?.textContent?.trim()).toBe('· 國三');
      // 逾期：紅字加粗＋「！」圈圈圖示（A6 span 是 inline-flex gap 4，內含圖示），金額 16px 600
      expect(el().querySelector('li .pi-exclamation-circle')).not.toBeNull();
      expect(el().querySelector('li .pi-times-circle')).toBeNull();
      const due = el().querySelector('li .text-error-700.font-semibold');
      expect(due?.textContent).toContain('逾期');
      expect(el().querySelector('li .text-lg.font-semibold')?.textContent).toContain('4,500');
      // #2651 N-10：逾期列在主要鈕前多一顆無框的「聯絡家長」（次要，手機短字「聯絡」）
      // #3156：手機（≤640）詳情收進 ⋯；桌機沒有 ⋯（裡面只有手機才有的詳情）
      const buttons = (hidden: string) =>
        Array.from(el().querySelectorAll('li app-invoice-actions button'))
          .filter((b) => !b.className.split(/\s+/).includes(hidden))
          .map((b) => b.getAttribute('aria-label'));
      expect(buttons('min-[640.02px]:hidden')).toEqual([
        '詳情：陳小明 的帳單',
        '聯絡 陳小明 的家長',
        '記錄 陳小明 的收款',
      ]);
      expect(buttons('max-[640.02px]:hidden')).toEqual([
        '聯絡 陳小明 的家長',
        '記錄 陳小明 的收款',
        '更多：陳小明 的帳單動作',
      ]);
    });

    it('年級不認得就不顯示原始代碼', async () => {
      await loadOverdue([invoice({ studentGrade: 'zzz', dueDate: '2020-01-01' })]);
      expect(el().querySelector('li a')?.textContent).not.toContain('zzz');
    });

    it('列上沒有「還沒提醒／N 天前提醒」（#1625）；手機沒有底部托盤（#2621 C-47：它蓋住最後一列的收款）', async () => {
      await loadOverdue();
      expect(text()).not.toContain('提醒');
      expect(el().querySelector('.page-actions__dock')).toBeNull();
    });

    it('每一列都有〔詳情〕：單張列與合併列展開後的各張，點了開那張帳單的詳情', async () => {
      await loadOverdue(twoOfOne());
      const buttons = [
        ...el().querySelectorAll<HTMLButtonElement>('[data-testid="invoice-detail"]'),
      ];
      // 合併列展開的 2 張＋林小美 1 張；合併列自己的那一列沒有（它不是一張帳單）
      expect(buttons).toHaveLength(3);
      dialogData.length = 0;
      dialogComponents.length = 0;
      buttons.forEach((b) => b.click());
      // 開的是帳單詳情（不是收款表單：收款也會帶同一張帳單，所以要驗對話框本身）
      expect(dialogComponents).toHaveLength(3);
      expect(dialogComponents.every((c) => c === InvoiceDetailDialogComponent)).toBe(true);
      expect(dialogData.every((d) => !('kind' in (d as object)))).toBe(true);
      expect(dialogData.map((d) => (d as { invoice: Invoice }).invoice.id).sort()).toEqual([
        'a-1',
        'a-2',
        'b-1',
      ]);
    });

    it('收款：直接開收款表單（kind=payment），收完重取列表', async () => {
      await loadOverdue();
      const calls = invoices.list.mock.calls.length;
      dialogResult = invoice({ id: 'inv-1' });

      internals().collect(overdueRows()[0]);

      expect((dialogData[0] as { kind: string }).kind).toBe('payment');
      expect((dialogData[0] as { invoice: Invoice }).invoice.id).toBe('inv-1');
      expect(invoices.list.mock.calls.length).toBeGreaterThan(calls);
    });

    it('收款視窗直接關掉（沒收）就不重取', async () => {
      await loadOverdue();
      const calls = invoices.list.mock.calls.length;
      dialogResult = undefined;

      internals().collect(overdueRows()[0]);

      expect(invoices.list.mock.calls.length).toBe(calls);
    });

    // #2651 N-9：逾期章依學生合併 —— 同一位學生好幾張是一列，〔收款〕一次收
    const twoOfOne = () => [
      invoice({ id: 'a-1', studentId: 'stu-1', dueDate: '2020-01-01', total: 3000, netPaid: 1000 }),
      invoice({ id: 'a-2', studentId: 'stu-1', dueDate: '2020-02-01', total: 3000 }),
      invoice({ id: 'b-1', studentId: 'stu-2', studentName: '林小美', dueDate: '2020-01-01' }),
    ];

    it('同一位學生兩張：一列寫「2 張 · 逾期最久 N 天」與尚欠合計，展開才是各張；一張的學生照舊是章列', async () => {
      await loadOverdue(twoOfOne());
      const groups = [...el().querySelectorAll('[data-testid="student-group"]')];
      expect(groups).toHaveLength(1);
      const g = groups[0]!;
      expect(g.querySelector('a')?.textContent?.trim()).toBe('陳小明');
      expect(g.querySelector('[data-testid="group-line"]')?.textContent?.trim()).toMatch(
        /^2 張 · 逾期最久 \d+ 天$/,
      );
      expect(g.textContent).toContain('5,000');
      const details = g.querySelector<HTMLDetailsElement>('[data-testid="group-details"]')!;
      expect(details.open).toBe(false);
      expect(details.querySelector('summary')?.textContent?.trim()).toBe('看這 2 張');
      expect(details.querySelectorAll('[data-testid="invoice-period"]')).toHaveLength(2);
      // 林小美只有一張：不包成組
      const section = el().querySelector('section[aria-label="逾期"]')!;
      const loose = [...section.querySelectorAll('li')].filter(
        (li) => !li.closest('[data-testid="student-group"]'),
      );
      expect(loose.map((li) => li.textContent)).toEqual([expect.stringContaining('林小美')]);
    });

    it('學生一列的〔收款〕：開多張收款、帶這位學生的各張；收到錢（true）整頁重抓，沒收不重抓', async () => {
      await loadOverdue(twoOfOne());
      const btn = el().querySelector<HTMLButtonElement>(
        '[data-testid="student-group"] button[aria-label="一次收 陳小明 的 2 張帳單"]',
      )!;
      expect(btn.textContent?.trim()).toBe('收 2 張');
      dialogResult = undefined;
      let calls = invoices.list.mock.calls.length;
      btn.click();
      expect((dialogData.at(-1) as { invoices: Invoice[] }).invoices.map((i) => i.id)).toEqual([
        'a-1',
        'a-2',
      ]);
      expect(invoices.list.mock.calls.length).toBe(calls);
      dialogResult = true as never;
      calls = invoices.list.mock.calls.length;
      btn.click();
      expect(invoices.list.mock.calls.length).toBeGreaterThan(calls);
    });

    it('學生一列寫上次聯絡、有〔聯絡家長〕：開這位學生的小視窗，不是最早那張的詳情（#3596）', async () => {
      await loadOverdue(
        twoOfOne().map((i) => ({
          ...i,
          lastContactAt: i.studentId === 'stu-1' ? null : undefined,
        })),
      );
      const g = el().querySelector('[data-testid="student-group"]')!;
      // 組這一列自己的上次聯絡（不是展開裡各張的）
      const own = [...g.querySelectorAll('[data-testid="last-contact"]')].filter(
        (n) => !n.closest('[data-testid="group-details"]'),
      );
      expect(own.map((n) => n.textContent?.trim())).toEqual(['還沒聯絡']);
      g.querySelector<HTMLButtonElement>('button[aria-label="聯絡 陳小明 的家長"]')!.click();
      expect(dialogData.at(-1)).toEqual({
        studentId: 'stu-1',
        studentName: '陳小明',
        onContacted: expect.any(Function),
      });
    });

    it('學生一列沒有逾期的：不寫上次聯絡、不放聯絡家長', async () => {
      component['setFilter']('outstanding');
      await loadOverdue([
        invoice({ id: 'n-1', studentId: 'stu-1', dueDate: '2099-01-01', lastContactAt: null }),
        invoice({ id: 'n-2', studentId: 'stu-1', dueDate: '2099-02-01', lastContactAt: null }),
      ]);
      const g = el().querySelector('[data-testid="student-group"]')!;
      expect(g).not.toBeNull();
      expect(g.querySelector('[data-testid="group-contact"]')).toBeNull();
      expect(
        [...g.querySelectorAll('[data-testid="last-contact"]')].filter(
          (n) => !n.closest('[data-testid="group-details"]'),
        ),
      ).toEqual([]);
    });

    it('分組的時候：逾期章、篩「逾期」「未繳清」走 listByStudent；搜尋、篩其他不分組', async () => {
      const last = () => invoices.listByStudent.mock.calls.length;
      let n = last();
      component['load']();
      expect(last()).toBe(n + 1);
      for (const f of ['overdue', 'outstanding'] as const) {
        n = last();
        component['setFilter'](f);
        expect(last()).toBe(n + 1);
      }
      for (const f of ['dueSoon', 'paid', 'void'] as const) {
        n = last();
        component['setFilter'](f);
        expect(last()).toBe(n);
      }
      component['setFilter']('overdue');
      n = last();
      component['searchQuery'].set('陳');
      component['load']();
      expect(last()).toBe(n);
    });
  });

  /**
   * #1314 帳單殼層：接頂欄分校。列表、摘要、展開的章、待開帳數、匯出都帶同一個 `campusId`；
   * 換分校頁碼歸 1 並整頁重抓；**每條取數都是 `switchMap`**，快切時慢的舊分校回應不能蓋掉新的。
   */
  describe('頂欄分校（#1314）', () => {
    const pick = async (id: string | null) => {
      TestBed.inject(CampusContextService).select(id);
      fixture.detectChanges();
      await fixture.whenStable();
    };
    const lastCall = (m: { mock: { calls: unknown[][] } }) =>
      m.mock.calls[m.mock.calls.length - 1]![0] as Record<string, unknown>;

    it('頁面接上頂欄（use）：頂欄才會出現分校下拉', () => {
      expect(TestBed.inject(CampusContextService).inUse()).toBe(true);
    });

    it('初次載入沒選分校：列表、摘要、待開帳數都不帶 campusId', () => {
      expect(
        invoices.list.mock.calls.every(
          (c) => (c[0] as { campusId?: string }).campusId === undefined,
        ),
      ).toBe(true);
      expect(invoices.summary).toHaveBeenCalledWith({ campusId: undefined });
      expect(lastCall(enrollments.list)['campusId']).toBeUndefined();
    });

    it('選分校：列表、摘要、待開帳數都帶 campusId，頁碼歸 1', async () => {
      component['pageIndex'].set(3);
      await pick('c1');
      expect(lastCall(invoices.list)).toMatchObject({ campusId: 'c1', page: 1 });
      expect(invoices.summary).toHaveBeenLastCalledWith({ campusId: 'c1' });
      expect(lastCall(enrollments.list)).toMatchObject({
        campusId: 'c1',
        hasInvoice: false,
        includeEnded: true,
      });
      expect(component['pageIndex']()).toBe(1);
    });

    // 待辦「還有帳單沒開」跟頂欄分校（計畫席 12-07）：換分校同一拍收起，以新分校的本月預覽重判
    it('換分校：待辦「還有帳單沒開」同一拍收起、帶新分校重讀；新分校沒有要開的就不出現', async () => {
      const banner = () =>
        (fixture.nativeElement as HTMLElement).querySelector(
          '[data-testid="month-run-banner"] button',
        );
      const due = { students: 5, invoicesAlreadyOpened: 0, tuitionTotal: 0, mealTotal: 0 };
      billingRuns.preview.mockImplementation(((...args: unknown[]) =>
        args[1] === 'c1' ? of(due as never) : of({ students: 0 } as never)) as never);
      await pick('c1');
      expect(banner()).not.toBeNull();
      expect(billingRuns.preview).toHaveBeenCalledWith(
        { periodMonth: component['today']().slice(0, 7) },
        'c1',
      );

      // 新分校還沒回來：同一拍收起，不留上一間的
      billingRuns.preview.mockImplementation(((...args: unknown[]) =>
        args.length === 2 ? NEVER : of({ students: 0 } as never)) as never);
      invoices.summary.mockReturnValue(NEVER);
      await pick('c2');
      expect(banner()).toBeNull();

      // 新分校回來、沒有要開的 → 仍不出現
      billingRuns.preview.mockImplementation(((...args: unknown[]) =>
        args[1] === 'c2'
          ? of({ students: 0, invoicesAlreadyOpened: 0, tuitionTotal: 0, mealTotal: 0 } as never)
          : of(due as never)) as never);
      invoices.summary.mockReturnValue(of(summary({})));
      component['loadSummary']();
      fixture.detectChanges();
      expect(banner()).toBeNull();
    });

    // #2962 第 19 列：工具列「開 N 月的帳單 N」的 N 跟頂欄分校 —— 換分校先清、慢回來的上一間不蓋掉這一間
    it('換分校：開帳鈕的 N 先清成未知；上一間的預覽晚到也不蓋掉這一間', async () => {
      const due = { students: 5, invoicesAlreadyOpened: 0, tuitionTotal: 0, mealTotal: 0 };
      const none = { students: 0, invoicesAlreadyOpened: 0, tuitionTotal: 0, mealTotal: 0 };
      billingRuns.preview.mockImplementation(((...args: unknown[]) =>
        args[1] === 'c1' ? of(due as never) : of(none as never)) as never);
      await pick('c1');
      expect(component['pendingRunNames']()?.length ?? null).toBeGreaterThan(0);

      // 換到 c2、還沒回來：不是 c1 的數字
      const slowC2 = new Subject<never>();
      billingRuns.preview.mockImplementation(((...args: unknown[]) =>
        args[1] === 'c2' ? slowC2 : of(none as never)) as never);
      invoices.summary.mockReturnValue(NEVER);
      await pick('c2');
      expect(component['pendingRunNames']()?.length ?? null).toBeNull();

      // 再換回 c1（慢）又馬上換到 c2（快）：c1 晚到不能蓋掉 c2
      const slowC1 = new Subject<never>();
      billingRuns.preview.mockImplementation(((...args: unknown[]) =>
        args[1] === 'c1' ? slowC1 : of(none as never)) as never);
      await pick('c1');
      await pick('c2');
      expect(component['pendingRunNames']()?.length ?? null).toBe(0);
      expect(slowC1.observed).toBe(false);
      slowC1.next(due as never);
      slowC1.complete();
      expect(component['pendingRunNames']()?.length ?? null).toBe(0);
    });

    // #2924 A19：搜別分校的帳單編號落空 —— 兩間以上分校時講出只找了哪一間
    it('搜尋沒中：有兩間分校時寫「這裡只找景美的帳單，可能在別的分校」；只有一間照舊', async () => {
      expect(component['searchMissDescription']()).not.toContain('別的分校');
      fixture.destroy();
      TestBed.resetTestingModule();
      campusesOverride = of({
        data: [
          { id: 'c1', name: '景美' },
          { id: 'c2', name: '文山' },
        ],
        meta: { total: 2 },
      });
      await mount();
      campusesOverride = undefined;
      await pick('c1');
      component['searchQuery'].set('INV-2612-1293');
      expect(component['searchMissDescription']()).toBe(
        '沒有學生、家長或帳單編號符合「INV-2612-1293」。這裡只找景美的帳單，可能在別的分校：切換頂欄分校再找',
      );
    });

    // #2948 二讀 J7：只有一間分校、頂欄也選了它 —— 沒有「別的分校」可找，只出原本那句
    it('搜尋沒中：只有一間分校（頂欄選了它）→ 不提「可能在別的分校」', async () => {
      fixture.destroy();
      TestBed.resetTestingModule();
      campusesOverride = of({ data: [{ id: 'c1', name: '景美' }], meta: { total: 1 } });
      await mount();
      campusesOverride = undefined;
      await pick('c1');
      component['searchQuery'].set('INV-2612-1293');
      expect(component['searchMissDescription']()).toBe(
        '沒有學生、家長或帳單編號符合「INV-2612-1293」',
      );
    });

    // #2924 A2：開帳只開頂欄那間 —— 對話框拿到分校、工具列「開帳 N」的預覽帶分校、換分校重讀
    describe('開帳跟頂欄分校（#2924 A2）', () => {
      const remount = async () => {
        fixture.destroy();
        TestBed.resetTestingModule();
        campusesOverride = of({
          data: [
            { id: 'c1', name: '景美' },
            { id: 'c2', name: '文山' },
          ],
          meta: { total: 2 },
        });
        await mount();
        campusesOverride = undefined;
        await pick('c1');
      };
      /** recentMonths 那幾支預覽，各自帶的第二個參數（分校） */
      const monthCampuses = () => {
        const months = recentMonths(component['today']());
        return months.map((m) =>
          billingRuns.preview.mock.calls
            .filter((c) => (c[0] as { periodMonth?: string }).periodMonth === m)
            .map((c) => c[1]),
        );
      };

      it('開對話框：data 帶頂欄分校的 id 與名字', async () => {
        await remount();
        const page = component as unknown as {
          dialogService: { open: (c: unknown, cfg: { data?: unknown }) => unknown };
        };
        const opened: unknown[] = [];
        const originalOpen = page.dialogService.open.bind(page.dialogService);
        page.dialogService.open = (_c: unknown, cfg: { data?: unknown }) => {
          opened.push(cfg?.data);
          return { onClose: of(undefined) };
        };
        (component as unknown as { openBillingRun: () => void }).openBillingRun();
        expect(opened[0]).toMatchObject({ campusId: 'c1', campusName: '景美' });
        page.dialogService.open = originalOpen;
      });

      // #3017：候選由頁面傳入，對話框不自己再問；#3023（擁有者 12-12）：還在讀也立刻開，對話框整塊骨架、讀到同一拍換上
      it('開對話框：data 帶工具列鈕那一份候選（signal，含預覽）；還在讀也立刻開、讀到後同一份換上；讀不到是 error', async () => {
        await remount();
        type State = () => readonly { key: string; preview: unknown }[] | 'error' | null;
        const page = component as unknown as {
          dialogService: { open: (c: unknown, cfg: { data?: unknown }) => unknown };
          openBillingRun: () => void;
          loadPendingRuns: () => void;
        };
        const opened: { candidates: State }[] = [];
        page.dialogService.open = (_c: unknown, cfg: { data?: unknown }) => {
          opened.push(cfg.data as (typeof opened)[number]);
          return { onClose: of(undefined) };
        };
        page.openBillingRun();
        const ready = opened[0]!.candidates() as { key: string; preview: unknown }[];
        const months = recentMonths(component['today']()).map((m) => `m:${m}`);
        expect(ready.map((c) => c.key).slice(0, 3)).toEqual(months);
        expect(ready[0]!.preview).toMatchObject({ students: 0 });

        const slow = new Subject<never>();
        billingRuns.preview.mockReturnValue(slow);
        // 剛進頁（換分校同）：還沒讀到 —— 照開，對話框拿到的是 null（骨架）
        component['runCandidates'].set(null);
        page.loadPendingRuns();
        page.openBillingRun();
        expect(opened.length).toBe(2);
        expect(opened[1]!.candidates()).toBeNull();
        slow.next({ students: 2 } as never);
        slow.complete();
        expect(opened.length).toBe(2);
        const late = opened[1]!.candidates() as { key: string; preview: unknown }[];
        expect(late.length).toBe(ready.length);
        expect(late[0]!.preview).toMatchObject({ students: 2 });

        billingRuns.preview.mockReturnValue(throwError(() => new Error('x')));
        page.loadPendingRuns();
        expect(opened[1]!.candidates()).toBe('error');
      });

      it('工具列「開帳 N」：本月與前兩個月的預覽都帶頂欄分校', async () => {
        await remount();
        for (const campuses of monthCampuses()) {
          expect(campuses.length).toBeGreaterThan(0);
          expect(campuses.at(-1)).toBe('c1');
        }
      });

      it('換分校：工具列那幾支預覽帶新分校重讀', async () => {
        await remount();
        billingRuns.preview.mockClear();
        await pick('c2');
        for (const campuses of monthCampuses()) expect(campuses).toContain('c2');
        // 不只色面「預計約」那一支（本月）：前兩個月也重讀了
        expect(monthCampuses().every((c) => c.length > 0)).toBe(true);
      });
    });

    it('日常頁沒有「全部分校」（#1607）：選擇被清成 null 仍帶上次那間', async () => {
      await pick('c1');
      await pick(null);
      expect(lastCall(invoices.list)['campusId']).toBe('c1');
      expect(invoices.summary).toHaveBeenLastCalledWith({ campusId: 'c1' });
      expect(lastCall(enrollments.list)['campusId']).toBe('c1');
    });

    it('換分校（C3）：同一拍清回「還不知道」—— 色面、逾期章、摘要列、待辦都不留上一間的數字；展開的章收回去並清空', async () => {
      enrollments.list.mockReturnValue(of({ data: [], meta: { total: 3 } }));
      component['loadUninvoicedCount']();
      component['onChapterToggle']('dueSoon', true);
      component['patchChapter']('dueSoon', { page: 2 });
      fixture.detectChanges();
      expect(component['uninvoicedCount']()).toBe(3);
      // 新分校的回應都還沒回來
      invoices.summary.mockReturnValue(NEVER);
      invoices.list.mockReturnValue(NEVER);
      enrollments.list.mockReturnValue(NEVER);
      invoices.list.mockClear();
      await pick('c2');
      expect(component['summary']()).toBeNull();
      expect(component['uninvoicedCount']()).toBeNull();
      expect(component['overdueTally']()).toBeNull();
      expect(component['groups']()).toEqual([]);
      expect(component['chapters']().dueSoon).toMatchObject({ open: false, rows: [], page: 1 });
      const t = (fixture.nativeElement as HTMLElement).textContent!;
      expect(t).not.toContain('NT$');
      expect(t).not.toContain('筆報名還沒開第一張帳單');
      // 收回去的章不重抓
      const calls = invoices.list.mock.calls.map((c) => c[0] as Record<string, unknown>);
      expect(calls.filter((c) => c['dueState'] === 'dueSoon')).toHaveLength(0);
    });
    it('匯出帶畫面上的分校', async () => {
      await pick('c3');
      invoices.list.mockClear();
      await component['exportInvoices']({ hidePopover: vi.fn() } as never);
      expect(lastCall(invoices.list)).toMatchObject({ campusId: 'c3' });
    });

    describe('亂序：快切分校時慢的舊回應不能蓋掉新的（switchMap）', () => {
      it('列表', async () => {
        const a = new Subject<ReturnType<typeof listResponse>>();
        const b = new Subject<ReturnType<typeof listResponse>>();
        invoices.list.mockReturnValueOnce(a).mockReturnValueOnce(b);
        await pick('A');
        await pick('B');
        b.next(listResponse([invoice({ id: 'B1' })], 1));
        a.next(listResponse([invoice({ id: 'A1' }), invoice({ id: 'A2' })], 2));
        expect(component['invoices']().map((i) => i.id)).toEqual(['B1']);
        expect(component['totalRecords']()).toBe(1);
      });

      it('摘要', async () => {
        const a = new Subject<InvoiceSummary>();
        const b = new Subject<InvoiceSummary>();
        invoices.summary.mockReturnValueOnce(a).mockReturnValueOnce(b);
        await pick('A');
        await pick('B');
        b.next(summary({ month: { month: '2026-10', billed: 222, received: 1 } }));
        a.next(summary({ month: { month: '2026-10', billed: 111, received: 1 } }));
        expect(component['sum']()?.month.billed).toBe(222);
      });

      it('待開帳數', async () => {
        const a = new Subject<{ data: never[]; meta: { total: number } }>();
        const b = new Subject<{ data: never[]; meta: { total: number } }>();
        enrollments.list.mockReturnValueOnce(a).mockReturnValueOnce(b);
        await pick('A');
        await pick('B');
        b.next({ data: [], meta: { total: 2 } });
        a.next({ data: [], meta: { total: 99 } });
        expect(component['uninvoicedCount']()).toBe(2);
      });

      it('展開的章：換分校就收回去，舊分校晚到的章不會套上', async () => {
        component['onChapterToggle']('dueSoon', true);
        const a = new Subject<ReturnType<typeof listResponse>>();
        invoices.list.mockImplementation((params?: unknown) =>
          (params as { dueState?: string }).dueState === 'dueSoon' ? a : of(listResponse([])),
        );
        component['loadChapter']('dueSoon');
        await pick('B');
        a.next(listResponse([invoice({ id: 'A1' })], 1));
        a.complete();
        expect(component['chapters']()['dueSoon'].rows).toEqual([]);
      });
    });
  });

  /**
   * #1314 帳單對齊 A6（用 conformance 工具量）。jsdom 量不到版面，所以斷言「產生那個尺寸／結構的 class 與 DOM」；
   * 每條 `wide:`／基底 44px（A27）成對都要在。
   */
  describe('A6 結構與幾何（#1314 帳單）', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const cls = (e: Element | null) => (e as HTMLElement).className.split(/\s+/);
    const has = (e: Element | null, ...names: string[]) => {
      for (const n of names) expect(cls(e), n).toContain(n);
    };
    const render = async (
      rows: Invoice[] = [invoice({ studentGrade: 'J3', dueDate: '2020-01-01' })],
    ) => {
      invoices.list.mockReturnValue(of(listResponse(rows, rows.length)));
      component['load']();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('搜尋框是原生 search（角色 searchbox）', () => {
      expect(el().querySelector('input[aria-label="搜尋帳單"]')?.getAttribute('type')).toBe(
        'search',
      );
    });

    // #1903：工具列控制項全部同高（tbar-control：手機 44／桌機 40），不再各自寫 h-9／size-11
    it('工具列：開帳單＝橘底 13px 粗、高度 tbar-control；匯出＝白底框 zinc-300、方鈕 tbar-control-square；操作紀錄＝同框、高 tbar-control、帶字（#2651 H10）', () => {
      const create = el().querySelector<HTMLElement>('[data-testid="open-billing-run"]')!;
      // 擁有者 12-11：手機也寫字（佔整列），桌機照稿帶字
      has(
        create,
        'bg-accent-vivid',
        'border-accent-vivid',
        'text-md',
        'font-semibold',
        'tbar-control',
        'inline-flex',
        'w-full',
        'px-4',
      );
      expect(create.className).not.toMatch(/(^|\s)hidden(\s|$)/);
      for (const [label, height] of [
        ['匯出', 'tbar-control-square'],
        ['操作紀錄', 'tbar-control'],
      ] as const) {
        const b = el().querySelector(`button[aria-label="${label}"]`)!;
        has(b, 'border-zinc-300', 'bg-white', height);
        expect(b.className).not.toMatch(/\b(wide:)?(h|size)-\d/);
      }
      expect(el().querySelector('button[aria-label="操作紀錄"]')!.textContent).toContain('紀錄');
      // #2006：操作紀錄改成共用的時鐘圖示鈕，原本只裝它的「⋯」拿掉（桌機）；#3156 起手機另有一顆 ⋯
      expect(
        el().querySelector('app-audit-log-button button[aria-label="操作紀錄"]'),
      ).not.toBeNull();
      const more = el().querySelectorAll('button[aria-label="更多動作"]');
      expect(more).toHaveLength(1);
      has(more[0], 'min-[640.02px]:hidden');
    });

    it('逾期章頭（E1）：紅色大字 h2（可聚焦）→「N 位 · M 張」→「NT$ …」；手機一行接金額、桌機另一行', async () => {
      await render();
      const sec = el().querySelector('section[aria-label="逾期"]')!;
      const h2 = sec.querySelector('h2')!;
      has(h2, 'text-[32px]', 'wide:text-[44px]', 'text-error-700', 'font-bold');
      expect(h2.getAttribute('tabindex')).toBe('-1');
      const tally = sec.querySelector('[data-testid="overdue-tally"]')!;
      expect(tally.textContent?.replace(/\s+/g, ' ').trim()).toBe('1 位 · 1 張 · NT$ 4,500');
      has(tally.querySelector('span')!, 'wide:hidden');
      const amount = sec.querySelector('[data-testid="overdue-tally-amount"]')!;
      expect(amount.textContent?.trim()).toBe('NT$ 4,500');
      has(amount, 'max-wide:hidden');
    });
    it('逾期章間距：手機 py-6 gap-y-3／桌機 py-8 gap-y-8、底線 1px zinc-200', async () => {
      await render();
      has(
        el().querySelector('section[aria-label="逾期"]'),
        'py-6',
        'gap-y-3',
        'wide:py-8',
        'wide:gap-y-8',
        'border-b',
        'border-zinc-200',
      );
    });

    it('列：<li> 自己是 grid（手機 2 欄／桌機 [1fr 1fr 120 auto]，同稿 .row）；DOM 順序＝姓名、狀態、金額、動作', async () => {
      await render();
      const li = el().querySelector('section[aria-label="逾期"] li')!;
      has(
        li,
        'grid',
        'py-3',
        'gap-x-3',
        'wide:gap-x-4',
        'wide:gap-y-4',
        'wide:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_120px_auto]',
      );
      const kids = Array.from(li.children);
      expect(kids).toHaveLength(4);
      expect(kids[0].querySelector('a')?.textContent?.trim()).toBe('陳小明');
      expect(kids[1].textContent).toContain('逾期');
      expect(kids[2].textContent).toContain('4,500');
      expect(kids[3].tagName.toLowerCase()).toBe('app-invoice-actions');
      // 年級在連結外、字重常規（不吃全站的 500）
      has(kids[0].querySelector('span.shrink-0'), 'font-normal', 'text-zinc-500');
      // 連結：手機 44、桌機行內
      has(kids[0].querySelector('a'), 'min-h-11', 'wide:min-h-0', 'wide:inline');
    });

    it('列上動作鈕：手機 44px／14px、桌機 30px／12px 粗', async () => {
      await render();
      const b = el().querySelector('li app-invoice-actions button[aria-label^="記錄"]')!;
      has(
        b,
        'h-11',
        'wide:h-[30px]',
        'text-base',
        'wide:text-sm',
        'px-4',
        'wide:px-3',
        'font-semibold',
      );
    });

    // #1705：A6 `.colls`（區塊之間 space-2）＋ `<details name>` 同組互斥
    it('到期分組列：.colls 裡三個 details.coll，同一個 name；標題與摘要用 coll__t／coll__m；不是 region landmark', async () => {
      await render();
      const group = el().querySelector('.colls')!;
      const rows = Array.from(
        group.querySelectorAll(':scope > details.coll'),
      ) as HTMLDetailsElement[];
      expect(rows).toHaveLength(3);
      expect(new Set(rows.map((d) => d.getAttribute('name')))).toEqual(
        new Set(['payments-chapters']),
      );
      expect(el().querySelector('section[aria-label="7 天內到期"]')).toBeNull();
      const sum = rows[0].querySelector(':scope > summary.coll__sum')!;
      expect(sum.querySelector('.coll__t')?.textContent?.trim()).toBe('7 天內到期');
      expect(sum.querySelector('.coll__m')?.textContent).toContain('張');
      // 內容一直在（高度過渡才量得到），白底包在 coll__body
      expect(rows[0].querySelector(':scope > .coll__body')).not.toBeNull();
    });

    it('瀏覽器收起一章（同組互斥）：狀態跟著關、不重抓；點開才抓', async () => {
      await render();
      invoices.list.mockClear();
      component['onChapterToggle']('dueSoon', true);
      expect(component['chapters']().dueSoon.open).toBe(true);
      expect(invoices.list).toHaveBeenCalled();

      invoices.list.mockClear();
      // [open] 綁定寫回去那一次也會發 toggle：狀態一樣就不動、不重抓
      component['onChapterToggle']('dueSoon', true);
      expect(invoices.list).not.toHaveBeenCalled();

      component['onChapterToggle']('dueSoon', false);
      expect(component['chapters']().dueSoon.open).toBe(false);
      expect(invoices.list).not.toHaveBeenCalled();
    });

    // #1853：章的初始狀態若是 loading=false，reload-veil 會當成「載入過」，第一次展開就走重抓：
    // 膠囊疊在空列表上、被下一章切掉。第一次要是骨架
    it('第一次展開、資料還沒回來：顯示骨架，不是疊在空列表上的重抓膠囊', async () => {
      await render();
      invoices.list.mockReturnValue(NEVER);
      component['onChapterToggle']('dueSoon', true);
      await render();
      const body = el().querySelector('details.coll .coll__body')!;
      expect(body.querySelector('[role="status"] .skeleton')).not.toBeNull();
      expect(body.querySelector('.reload-veil__status')).toBeNull();
    });

    it('章裡最後一列不畫分隔線', async () => {
      invoices.list.mockReturnValue(
        of(listResponse([invoice({ id: 'x1' }), invoice({ id: 'x2' })])),
      );
      component['onChapterToggle']('dueSoon', true);
      await render();
      const rows = el().querySelectorAll('details.coll .coll__body li.vt-row');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[rows.length - 1].classList).toContain('last:border-b-0');
    });
  });

  // #1641 5b：同一張帳單可能同時在上方清單與展開的章裡 —— view-transition-name 全頁唯一，撞名整個 VT 會被跳過
  it('同一張帳單同時出現在上方清單與展開的章：列名不撞', async () => {
    const same = invoice({ id: 'inv-1' });
    invoices.list.mockReturnValue(of(listResponse([same])));
    (component as unknown as { load: () => void }).load();
    await fixture.whenStable();
    (
      component as unknown as { onChapterToggle: (k: string, open: boolean) => void }
    ).onChapterToggle('dueSoon', true);
    await fixture.whenStable();
    fixture.detectChanges();

    const names = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>('.vt-row'),
    ).map((el) => el.style.getPropertyValue('view-transition-name'));
    expect(names.length).toBeGreaterThan(1);
    expect(new Set(names).size).toBe(names.length);
  });

  describe('#2651 N-10／N-11／H10：聯絡家長、上次聯絡、章摘要與口徑', () => {
    const host = () => fixture.nativeElement as HTMLElement;
    const render = async () => {
      component['load']();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    const overdueRows = () => [...host().querySelectorAll('section[aria-label="逾期"] li')];

    it('逾期列寫上次聯絡：沒聯絡過「還沒聯絡」、今天「今天聯絡過」、之前「N 天前聯絡」', async () => {
      invoices.list.mockReturnValue(
        of(
          listResponse([
            invoice({ id: 'a', studentId: 's-a', lastContactAt: null }),
            invoice({ id: 'b', studentId: 's-b', lastContactAt: daysAgo(0) }),
            invoice({ id: 'c', studentId: 's-c', lastContactAt: daysAgo(3) }),
          ]),
        ),
      );
      await render();
      const lines = overdueRows().map(
        (li) => li.querySelector('[data-testid="last-contact"]')?.textContent?.trim() ?? null,
      );
      expect(lines).toEqual(['還沒聯絡', '今天聯絡過', '3 天前聯絡']);
    });

    it('「N 天前」用台北日期數（測試機是 UTC）：台北 3/11 00:30 聯絡＝UTC 3/10 16:30，今天 3/11 算「今天聯絡過」', () => {
      (component as unknown as { today: () => string }).today = () => '2026-03-11';
      const line = (at: string) => component['contactLine'](invoice({ lastContactAt: at }));
      // 跨台北午夜：UTC 日期是 3/10，台北已是 3/11
      expect(line('2026-03-10T16:30:00Z')).toBe('今天聯絡過');
      // 台北 3/10 23:59 —— 前一天
      expect(line('2026-03-10T15:59:00Z')).toBe('1 天前聯絡');
      // 台北 3/8 00:10（UTC 3/7 16:10）—— 3 天前，不是 4 天
      expect(line('2026-03-07T16:10:00Z')).toBe('3 天前聯絡');
    });

    it('逾期列上看得到「聯絡家長」，點了開聯絡家長小視窗；在裡面點某一張就換成那張的詳情（#3596）', async () => {
      invoices.list.mockReturnValue(
        of(listResponse([invoice({ id: 'od-1', lastContactAt: null })])),
      );
      await render();
      const dialogService = (component as unknown as { dialogService: { open: unknown } })
        .dialogService as { open: (c: unknown, cfg: { data?: unknown }) => unknown };
      const opened: unknown[][] = [];
      const picked = invoice({ id: 'od-9' });
      const originalOpen = dialogService.open.bind(dialogService);
      dialogService.open = (c: unknown, cfg: { data?: unknown }) => {
        opened.push([c, cfg?.data]);
        return { onClose: of(c === ContactParentDialogComponent ? picked : undefined) };
      };
      const btn = overdueRows()[0].querySelector<HTMLButtonElement>(
        'button[aria-label="聯絡 陳小明 的家長"]',
      )!;
      expect(btn.textContent).toContain('聯絡');
      btn.click();
      expect(opened).toEqual([
        [ContactParentDialogComponent, expect.objectContaining({ studentName: '陳小明' })],
        [InvoiceDetailDialogComponent, expect.objectContaining({ invoice: picked })],
      ]);
      dialogService.open = originalOpen;
    });

    it('小視窗記下已聯絡：不必關窗、不重抓，這位學生的每一列就地變「今天聯絡過」（#3219）', async () => {
      invoices.list.mockReturnValue(
        of(
          listResponse([
            invoice({ id: 'a1', studentId: 's-a', lastContactAt: null }),
            invoice({ id: 'a2', studentId: 's-a', lastContactAt: null }),
            invoice({ id: 'b', studentId: 's-b', lastContactAt: null }),
          ]),
        ),
      );
      await render();
      const lines = () =>
        [...host().querySelectorAll('section[aria-label="逾期"] [data-testid="last-contact"]')].map(
          (el) => el.textContent?.trim(),
        );
      // 學生 a 的分組列＋兩張、學生 b 一張
      expect(lines()).toEqual(['還沒聯絡', '還沒聯絡', '還沒聯絡', '還沒聯絡']);
      const dialogService = (component as unknown as { dialogService: { open: unknown } })
        .dialogService as { open: (c: unknown, cfg: { data?: unknown }) => unknown };
      const originalOpen = dialogService.open.bind(dialogService);
      let data: { onContacted?: (studentId: string, at: string) => void } = {};
      dialogService.open = (_c, cfg) => {
        data = cfg.data as typeof data;
        return { onClose: NEVER };
      };
      host().querySelector<HTMLButtonElement>('[data-testid="group-contact"]')!.click();
      dialogService.open = originalOpen;
      invoices.list.mockClear();

      data.onContacted!('s-a', new Date().toISOString());
      fixture.detectChanges();
      expect(lines()).toEqual(['今天聯絡過', '今天聯絡過', '今天聯絡過', '還沒聯絡']);
      expect(invoices.list).not.toHaveBeenCalled();
    });

    // #3219：同一位學生的列都要就地換，不只逾期章的分組。三張都逾期，列上才有「上次聯絡」
    const threeRows = () =>
      listResponse([
        invoice({ id: 'a1', studentId: 's-a', lastContactAt: null }),
        invoice({ id: 'b', studentId: 's-b', lastContactAt: daysAgo(3) }),
        invoice({ id: 'a2', studentId: 's-a', lastContactAt: null }),
      ]);
    const linesIn = (selector: string) =>
      [...host().querySelectorAll(`${selector} [data-testid="last-contact"]`)].map((el) =>
        el.textContent?.trim(),
      );
    /** 在這一區按第一列的「聯絡」開詳情，用對話框的 onContacted 記一筆（視窗還開著） */
    const contactFirstRowIn = (selector: string) => {
      const dialogService = (
        component as unknown as { dialogService: { open: (c: unknown, cfg: unknown) => unknown } }
      ).dialogService;
      const open = vi
        .spyOn(dialogService, 'open')
        .mockReturnValue({ onClose: NEVER } as unknown as never);
      host().querySelector<HTMLButtonElement>(`${selector} button[aria-label$="的家長"]`)!.click();
      const { data } = open.mock.lastCall![1] as {
        data: { onContacted: (studentId: string, at: string) => void };
      };
      open.mockRestore();
      invoices.list.mockClear();
      data.onContacted('s-a', new Date().toISOString());
      fixture.detectChanges();
    };

    it('列表檢視記下已聯絡：同一位學生的列都變「今天聯絡過」，別的學生不動（#3219）', async () => {
      component['setFilter']('reported'); // 不分組的清單：一張一列
      invoices.list.mockReturnValue(of(threeRows()));
      await render();
      const list = '[data-testid="filtered-list"]';
      expect(linesIn(list)).toEqual(['還沒聯絡', '3 天前聯絡', '還沒聯絡']);
      contactFirstRowIn(list);
      expect(linesIn(list)).toEqual(['今天聯絡過', '3 天前聯絡', '今天聯絡過']);
      expect(invoices.list).not.toHaveBeenCalled();
    });

    it('章節檢視（展開的章）記下已聯絡：同一位學生的列都變「今天聯絡過」，別的學生不動（#3219）', async () => {
      await render();
      invoices.list.mockReturnValue(of(threeRows()));
      component['onChapterToggle']('dueSoon', true);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const chapter = '.colls > details.coll[open]';
      expect(linesIn(chapter)).toEqual(['還沒聯絡', '3 天前聯絡', '還沒聯絡']);
      contactFirstRowIn(chapter);
      expect(linesIn(chapter)).toEqual(['今天聯絡過', '3 天前聯絡', '今天聯絡過']);
      expect(invoices.list).not.toHaveBeenCalled();
    });

    it('沒逾期的列不放聯絡家長、不寫上次聯絡', async () => {
      component['setFilter']('outstanding');
      invoices.list.mockReturnValue(
        of(listResponse([invoice({ id: 'later', dueDate: '2099-07-15', lastContactAt: null })])),
      );
      await render();
      const row = host().querySelector('[data-testid="filtered-list"] li')!;
      expect(row.querySelector('button[aria-label$="的家長"]')).toBeNull();
      expect(row.querySelector('[data-testid="last-contact"]')).toBeNull();
    });

    it('灰工具列不再有口徑句（D6）；手機搜尋獨佔第一列，動作鈕排到換行之後（D7）', async () => {
      await render();
      expect(host().querySelector('[data-testid="ledger-hint"]')).toBeNull();
      expect(host().textContent).not.toContain('待收含還沒到期');
      // #3082：版面交給 app-filter-bar——頁面行動投影在它的行動槽（<640 排在 chip 列後面），不在搜尋列裡
      expect(
        host().querySelector('app-filter-bar [data-testid="filter-bar-action"] app-page-actions'),
      ).not.toBeNull();
    });
    it('三條摘要列手機也排在逾期章後面（D2：依學生合併後逾期清單變短）', async () => {
      invoices.list.mockReturnValue(of(listResponse([invoice()])));
      await render();
      const colls = host().querySelector('.colls')!;
      expect(colls.className).not.toContain('order-first');
      const sec = host().querySelector('section[aria-label="逾期"]')!;
      expect(sec.compareDocumentPosition(colls) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  });

  /** #2735 重做：規格 ③ 裡這一版新加的狀態，每個一條 */
  describe('#2735 帳務重做：新的狀態', () => {
    const host = () => fixture.nativeElement as HTMLElement;
    const text = () => host().textContent?.replace(/\s+/g, ' ') ?? '';
    const render = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('C2a 分校清單還沒載到：不發任何本頁請求；載到後才帶那間分校發第一輪', async () => {
      fixture.destroy();
      TestBed.resetTestingModule();
      const campuses$ = new Subject<{ data: unknown[]; meta: { total: number } }>();
      campusesOverride = campuses$;
      await mount();
      campusesOverride = undefined;
      expect(invoices.list).not.toHaveBeenCalled();
      expect(invoices.summary).not.toHaveBeenCalled();
      expect(enrollments.list).not.toHaveBeenCalled();
      campuses$.next({ data: [{ id: 'c9', name: '景美' }], meta: { total: 1 } });
      await render();
      expect(invoices.summary).toHaveBeenCalledExactlyOnceWith({ campusId: 'c9' });
      expect(invoices.list.mock.calls.map((c) => (c[0] as { campusId?: string }).campusId)).toEqual(
        ['c9'],
      );
    });

    it('C2b 機構沒有分校：照常讀、不帶 campusId', () => {
      expect(invoices.summary).toHaveBeenCalledWith({ campusId: undefined });
    });

    it('E-x 逾期列表讀不到：只在逾期章裡說、重試只重打逾期列表；三條摘要列照畫、章頭不寫數字', async () => {
      invoices.list.mockReturnValue(throwError(() => new Error('boom')));
      component['load']();
      await render();
      const sec = host().querySelector('section[aria-label="逾期"]')!;
      expect(sec.querySelector('app-load-failed')?.textContent).toContain(
        '沒有讀到逾期的帳單，可能是連線問題',
      );
      expect(sec.querySelector('[data-testid="overdue-tally"]')).toBeNull();
      expect(text()).not.toContain('沒有逾期的帳單');
      expect(text()).not.toContain('載入失敗');
      expect(host().querySelectorAll('.colls details.coll')).toHaveLength(3);
      invoices.summary.mockClear();
      invoices.list.mockClear().mockReturnValue(of(listResponse([])));
      sec.querySelector<HTMLButtonElement>('app-load-failed button')!.click();
      await render();
      expect(invoices.list).toHaveBeenCalledTimes(1);
      expect(invoices.summary).not.toHaveBeenCalled();
      expect(host().querySelector('[data-testid="overdue-empty"]')?.textContent?.trim()).toBe(
        '目前沒有逾期的帳單。',
      );
    });

    it('E0 讀到、0 位：沒有紅色大標「逾期」與 tally，只有一行「目前沒有逾期的帳單。」；三條摘要列照畫', async () => {
      invoices.list.mockReturnValue(of(listResponse([])));
      component['load']();
      await render();
      expect(host().querySelector('section[aria-label="逾期"]')).toBeNull();
      expect(host().querySelector('[data-testid="chapter-head"]')).toBeNull();
      expect(host().querySelector('[data-testid="overdue-tally"]')).toBeNull();
      const headings = [...host().querySelectorAll('h2')].map((h) => h.textContent!.trim());
      expect(headings).not.toContain('逾期');
      expect(host().querySelector('[data-testid="overdue-empty"]')?.textContent?.trim()).toBe(
        '目前沒有逾期的帳單。',
      );
      expect(
        (host() as HTMLElement)
          .querySelector('[data-testid="empty-state-illustration"]')
          ?.getAttribute('src'),
      ).toBe('/illustrations/empty/no-dues-256.png');
      expect(host().querySelectorAll('.colls details.coll')).toHaveLength(3);
    });

    it('E-0 列表還沒回來：照舊畫逾期章頭（紅標）與骨架，不先說「沒有逾期」', async () => {
      invoices.list.mockReturnValue(NEVER);
      component['load']();
      await render();
      expect(host().querySelector('section[aria-label="逾期"] h2')?.textContent?.trim()).toBe(
        '逾期',
      );
      expect(host().querySelector('[data-testid="overdue-empty"]')).toBeNull();
    });

    it('H3 篩選列表讀不到：app-load-failed「沒有讀到帳單，可能是連線問題」，不寫空狀態句', async () => {
      invoices.list.mockReturnValue(throwError(() => new Error('boom')));
      component['setFilter']('paid');
      await render();
      expect(host().querySelector('app-load-failed')?.textContent).toContain(
        '沒有讀到帳單，可能是連線問題',
      );
      expect(text()).not.toContain('沒有已繳清的帳單');
    });

    it('H6 從連結帶 ?due=overdue 進來：篩選鈕寫逾期、依學生分組，不是分章；色面照常', async () => {
      fixture.destroy();
      TestBed.resetTestingModule();
      await mount({ due: 'overdue' });
      await render();
      expect(component['chapterMode']()).toBe(false);
      expect(text()).toContain('帳單：逾期');
      expect(invoices.listByStudent).toHaveBeenCalledWith(
        expect.objectContaining({ overdue: true }),
      );
      expect(host().querySelector('.colls')).toBeNull();
      expect(text()).toContain('目前待收 NT$ 26,000');
    });

    it('D 待辦一行：N≥1 寫「N 筆報名還沒開第一張帳單」（不寫生效中）；讀不到與 0 筆都不畫、讀不到不當成 0', async () => {
      enrollments.list.mockReturnValue(of({ data: [], meta: { total: 2 } }));
      component['loadUninvoicedCount']();
      await render();
      expect(text()).toContain('2 筆報名還沒開第一張帳單');
      expect(text()).not.toContain('生效中');
      enrollments.list.mockReturnValue(throwError(() => new Error('boom')));
      component['loadUninvoicedCount']();
      await render();
      expect(component['uninvoicedCount']()).toBe('error');
      expect(text()).not.toContain('筆報名還沒開第一張帳單');
    });

    it('I 跨午夜：「今天」變了就重讀 summary、逾期列表、待辦（不清畫面）', async () => {
      const clock = TestBed.inject(SystemClockService) as unknown as {
        baseServerEpochMs: { set(v: number): void };
        basePerformanceMs: { set(v: number): void };
      };
      clock.basePerformanceMs.set(performance.now());
      clock.baseServerEpochMs.set(Date.parse('2026-12-04T15:58:00Z')); // 台北 12/4 23:58
      await render();
      invoices.summary.mockClear();
      invoices.list.mockClear();
      enrollments.list.mockClear();
      clock.basePerformanceMs.set(performance.now());
      clock.baseServerEpochMs.set(Date.parse('2026-12-04T16:01:00Z')); // 台北 12/5 00:01
      await render();
      expect(component['today']()).toBe('2026-12-05');
      expect(invoices.summary).toHaveBeenCalledTimes(1);
      expect(invoices.list).toHaveBeenCalledTimes(1);
      expect(enrollments.list).toHaveBeenCalledTimes(1);
      expect(component['summary']()).not.toBeNull();
    });

    it('I 回到前景：距上次讀超過 5 分鐘才重讀', async () => {
      const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      invoices.summary.mockClear();
      component['lastReadAt'] = Date.now() - 4 * 60_000;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(invoices.summary).not.toHaveBeenCalled();
      component['lastReadAt'] = Date.now() - 6 * 60_000;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(invoices.summary).toHaveBeenCalledTimes(1);
      visible.mockRestore();
    });

    // #3192 底部列分頁常駐：離開時被收進快取、不銷毀
    it('分頁常駐：pause 後回前景不重讀、按 / 不搶焦點；resume 整頁安靜重讀（帳本不變淡、不出載入中）', async () => {
      await render();
      const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      const ctx = TestBed.inject(CampusContextService);
      component.onTabPause();
      expect(ctx.inUse()).toBe(false);
      invoices.summary.mockClear();
      invoices.list.mockClear();
      component['lastReadAt'] = Date.now() - 6 * 60_000;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(invoices.summary).not.toHaveBeenCalled();
      (document.activeElement as HTMLElement | null)?.blur();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
      expect(document.activeElement?.getAttribute('aria-label')).not.toBe('搜尋帳單');

      invoices.list.mockReturnValueOnce(new Subject()); // 請求還沒回的那段
      component.onTabResume();
      fixture.detectChanges();
      expect(ctx.inUse()).toBe(true);
      expect(invoices.summary).toHaveBeenCalledTimes(1);
      expect(invoices.list).toHaveBeenCalledTimes(1);
      expect(component['loading']()).toBe(false);
      expect(fixture.nativeElement.querySelector('.reload-veil__status')).toBeNull();
      visible.mockRestore();
    });

    // #3196 二讀：頂欄全部分校時，全域分校會隨在用的頁跳（日常頁＝第一間、報表頁＝全部）
    it('分頁常駐：全部分校下切到報表頁（中間跑過變更偵測）——背後不清、不重讀；回來只安靜重讀一次', async () => {
      const ref = TestBed.inject(ReferenceDataService);
      const ctx = TestBed.inject(CampusContextService);
      ref.campuses.set([
        { id: 'campus-1', name: '東區分校' },
        { id: 'campus-2', name: '西區分校' },
      ] as never);
      ctx.select(null);
      await render();
      component.onTabPause();
      const report = TestBed.runInInjectionContext(() => ctx.use({ allowAll: true }));
      invoices.summary.mockClear();
      invoices.list.mockClear();
      TestBed.tick();
      await render();
      expect(ctx.id()).toBeNull();
      expect(invoices.summary).not.toHaveBeenCalled();
      expect(invoices.list).not.toHaveBeenCalled();
      expect(component['summary']()).not.toBeNull();
      report.pause();
      component.onTabResume();
      TestBed.tick();
      await render();
      expect(invoices.summary).toHaveBeenCalledTimes(1);
      expect(invoices.list).toHaveBeenCalledTimes(1);
      expect(component['loading']()).toBe(false);
      ref.campuses.set([] as never);
      localStorage.removeItem('clessia.campusContext');
      localStorage.removeItem('clessia.campusContext.single');
    });

    it('分頁常駐：回來時展開中的章節安靜重讀——列留著、不進讀取態', async () => {
      invoices.list.mockReturnValue(of(listResponse([invoice({ id: 'x1' })])));
      component['onChapterToggle']('dueSoon', true);
      await render();
      component.onTabPause();
      invoices.list.mockReturnValue(NEVER); // 重讀還沒回的那段
      component.onTabResume();
      await render();
      const ch = component['chapters']().dueSoon;
      expect(ch.loading).toBe(false);
      expect(ch.rows.length).toBe(1);
      expect(
        (fixture.nativeElement as HTMLElement).querySelector('details.coll .reload-veil__status'),
      ).toBeNull();
    });

    // #3408：VT 期間點擊會被吞，切回來那次是系統自己重抓，不能包
    it('分頁常駐：回來的安靜重讀直接換上資料、不跑 view transition（清單與展開中的章）；收款後照跑', async () => {
      invoices.list.mockReturnValue(of(listResponse([invoice({ id: 'x1' })])));
      component['onChapterToggle']('dueSoon', true);
      await render();
      const vt = stubViewTransition();
      try {
        component.onTabPause();
        invoices.list.mockReturnValue(of(listResponse([invoice({ id: 'x2' })])));
        component.onTabResume();
        await render();
        expect(component['chapters']().dueSoon.rows.map((r) => r.id)).toEqual(['x2']);
        expect(vt.start).not.toHaveBeenCalled();

        component['refreshAll']();
        await render();
        expect(vt.start).toHaveBeenCalledTimes(2); // 清單、展開的章各一次
      } finally {
        vt.restore();
      }
    });

    // #3416：跨午夜、回前景超過 5 分鐘也是系統自己重讀 —— 同 #3408 直接換上
    it('跨午夜與回前景超過 5 分鐘的重讀：直接換上資料、不跑 view transition、不變淡', async () => {
      const clock = TestBed.inject(SystemClockService) as unknown as {
        baseServerEpochMs: { set(v: number): void };
        basePerformanceMs: { set(v: number): void };
      };
      clock.basePerformanceMs.set(performance.now());
      clock.baseServerEpochMs.set(Date.parse('2026-12-04T15:58:00Z')); // 台北 12/4 23:58
      invoices.list.mockReturnValue(of(listResponse([invoice({ id: 'x1' })])));
      component['onChapterToggle']('dueSoon', true);
      await render();
      const vt = stubViewTransition();
      const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      try {
        invoices.list.mockReturnValue(of(listResponse([invoice({ id: 'x2' })])));
        clock.basePerformanceMs.set(performance.now());
        clock.baseServerEpochMs.set(Date.parse('2026-12-04T16:01:00Z')); // 台北 12/5 00:01
        await render();
        expect(component['today']()).toBe('2026-12-05');
        expect(component['chapters']().dueSoon.rows.map((r) => r.id)).toEqual(['x2']);
        expect(vt.start).not.toHaveBeenCalled();

        invoices.list.mockReturnValue(of(listResponse([invoice({ id: 'x3' })])));
        invoices.list.mockClear();
        component['lastReadAt'] = Date.now() - 6 * 60_000;
        document.dispatchEvent(new Event('visibilitychange'));
        expect(component['loading']()).toBe(false);
        await render();
        expect(invoices.list).toHaveBeenCalled();
        expect(component['chapters']().dueSoon.rows.map((r) => r.id)).toEqual(['x3']);
        expect(vt.start).not.toHaveBeenCalled();
      } finally {
        visible.mockRestore();
        vt.restore();
      }
    });

    it('C 按 `/`（焦點不在輸入框）到搜尋框', async () => {
      await render();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
      expect(document.activeElement?.getAttribute('aria-label')).toBe('搜尋帳單');
    });

    it('D 開完帳單 toast「已開帳單 · 開了 N 張」', async () => {
      const toasts: { summary?: string; detail?: string }[] = [];
      const internals = component as unknown as {
        messageService: { add: (m: object) => void };
        dialogService: { open: () => unknown };
      };
      internals.messageService.add = (m) => toasts.push(m);
      internals.dialogService.open = () => ({ onClose: of({ issued: 3 }) });
      component['openUninvoiced']();
      expect(toasts).toEqual([
        expect.objectContaining({ summary: '已開帳單', detail: '開了 3 張' }),
      ]);
    });
  });

  describe('R5-7 家長回報已轉帳', () => {
    const REPORT = {
      id: 'rep-1',
      last5: '12345',
      amount: 4500,
      note: null,
      // 台北 12/3 23:30（UTC 還是 12/3 15:30）
      reportedAt: '2026-12-03T15:30:00Z',
    };
    const host = () => fixture.nativeElement as HTMLElement;
    const banner = () => host().querySelector('[data-testid="reported-banner"] button');

    async function rerun() {
      component['loadSummary']();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    }

    it('待處理列：「家長回報 N 筆待確認」（數字讀後端、帶分校）；0 筆或讀不到不畫', async () => {
      invoices.countReported.mockReturnValue(of(3));
      await rerun();
      expect(banner()?.textContent?.replace(/\s+/g, ' ').trim()).toBe('家長回報 3 筆待確認');
      invoices.countReported.mockReturnValue(of(0));
      await rerun();
      expect(banner()).toBeNull();
      invoices.countReported.mockReturnValue(throwError(() => new Error('x')));
      await rerun();
      expect(component['reportedCount']()).toBe('error');
      expect(banner()).toBeNull();
    });

    it('點待處理列：只看家長回報待確認（送 reported=true、不分組）；再點一次回到全部', async () => {
      invoices.countReported.mockReturnValue(of(2));
      await rerun();
      (banner() as HTMLButtonElement).click();
      expect(component['listFilter']()).toBe('reported');
      expect(invoices.list).toHaveBeenLastCalledWith(expect.objectContaining({ reported: true }));
      fixture.detectChanges();
      expect(banner()?.getAttribute('aria-pressed')).toBe('true');
      (banner() as HTMLButtonElement).click();
      expect(component['listFilter']()).toBe('all');
    });

    it('列上：「家長回報已轉帳 12/3 · 4,500 元 · 末五碼 12345」（台北日期）；沒回報的列不畫', async () => {
      component['setFilter']('outstanding');
      invoices.list.mockReturnValue(
        of(
          listResponse([
            invoice({ id: 'r', parentReport: REPORT }),
            invoice({ id: 'n', studentId: 'stu-2', parentReport: null }),
          ]),
        ),
      );
      component['setFilter']('reported');
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const rows = [...host().querySelectorAll('[data-testid="filtered-list"] li')];
      expect(rows[0].querySelector('[data-testid="parent-report"]')?.textContent?.trim()).toBe(
        '家長回報已轉帳 12/3 · 4,500 元 · 末五碼 12345',
      );
      expect(rows[1].querySelector('[data-testid="parent-report"]')).toBeNull();
    });

    it('依學生合併的一列：組裡有回報的寫「家長回報已轉帳（N 張）」', () => {
      const group = {
        invoices: [
          invoice({ id: 'a', parentReport: REPORT }),
          invoice({ id: 'b', parentReport: { ...REPORT, id: 'rep-2' } }),
          invoice({ id: 'c' }),
        ],
      } as never;
      expect(component['groupReported'](group)).toBe(2);
    });

    it('篩「家長回報待確認」空了：說沒有', () => {
      component['setFilter']('reported');
      expect(component['emptyStateTitle']()).toBe('沒有家長回報待確認的帳單');
    });
  });

  // 手機減法 D（#3156 盤點表，擁有者 12-21 照表）：≤640 砍開帳單；手動開一張、匯出、操作紀錄折進 ⋯。桌機不變
  // jsdom 沒有 media query：手機看得到＝沒有 max-[640.02px]:hidden，桌機看得到＝沒有 min-[640.02px]:hidden／max-wide:hidden
  describe('#3477 PR2 多繳待退', () => {
    const banner = () =>
      (fixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="overpaid-banner"] button',
      );
    const ROW = {
      invoiceId: 'i1',
      invoiceNo: 'INV-1',
      studentId: 's1',
      studentName: '小明',
      classNames: ['國二數學'],
      total: 1000,
      netPaid: 1500,
      overpaid: 500,
    };
    async function rerun() {
      component['loadSummary']();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    }

    it('待辦列「N 張多繳待退」：數字＝清單那支回的筆數（帶分校）；0 筆或讀不到不畫；點了開清單，動過就重讀', async () => {
      invoices.overpaidQueue.mockReturnValue(of([ROW, { ...ROW, invoiceId: 'i2' }]));
      await rerun();
      expect(banner()?.textContent?.replace(/\s+/g, ' ').trim()).toBe('2 張多繳待退');
      const dialogService = (component as unknown as { dialogService: { open: unknown } })
        .dialogService as { open: (c: unknown, cfg: unknown) => unknown };
      const originalOpen = dialogService.open.bind(dialogService);
      const opened: unknown[] = [];
      dialogService.open = (c: unknown) => {
        opened.push(c);
        return { onClose: of({ changed: true }) };
      };
      invoices.overpaidQueue.mockReturnValue(of([ROW]));
      (banner() as HTMLButtonElement).click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect((opened[0] as { name: string }).name).toContain('OverpaidDialogComponent');
      expect(banner()?.textContent?.replace(/\s+/g, ' ').trim()).toBe('1 張多繳待退');
      dialogService.open = originalOpen;

      invoices.overpaidQueue.mockReturnValue(of([]));
      await rerun();
      expect(banner()).toBeNull();
      invoices.overpaidQueue.mockReturnValue(throwError(() => new Error('x')));
      await rerun();
      expect(banner()).toBeNull();
    });
  });

  describe('#3404 班結束後要處理', () => {
    const banner = () =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        '[data-testid="class-settle-banner"] button',
      );
    const row = (classId: string, over: object = {}) => ({
      classId,
      needsDecision: true,
      meals: [],
      ...over,
    });
    async function rerun() {
      component['loadSummary']();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    }

    it('數的是班不是人；只差繳費的不算、有餐要退的算；點了到名單', async () => {
      classSettlements.list.mockReturnValue(
        of([
          row('c1'),
          row('c1'),
          row('c2', { needsDecision: false, meals: [{ date: '2026-12-01' }] }),
          row('c3', { needsDecision: false }),
        ]),
      );
      await rerun();
      expect(classSettlements.list).toHaveBeenLastCalledWith({ campusId: undefined });
      expect(banner()?.textContent?.replace(/\s+/g, ' ').trim()).toBe('有 2 個班結束後要處理');
      const nav = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
      banner()!.click();
      expect(nav).toHaveBeenCalledWith('/admin/payments/class-end');
    });

    it('沒有要處理的、讀不到：不畫；讀不到之後重讀得到就再出現', async () => {
      await rerun();
      expect(banner()).toBeNull();
      classSettlements.list.mockReturnValue(throwError(() => new Error('x')));
      await rerun();
      expect(banner()).toBeNull();
      classSettlements.list.mockReturnValue(of([row('c1')]));
      await rerun();
      expect(banner()).not.toBeNull();
    });
  });

  describe('手機減法（#3156）', () => {
    const host = () => fixture.nativeElement as HTMLElement;
    const classes = (e: Element) => e.className.split(/\s+/);
    const mobileShown = (e: Element) => !classes(e).includes('max-[640.02px]:hidden');
    const desktopShown = (e: Element) =>
      !classes(e).includes('min-[640.02px]:hidden') && !classes(e).includes('max-wide:hidden');
    const toolbar = () => [
      host().querySelector('[data-testid="open-create"]')!,
      host().querySelector('button[aria-label="匯出"]')!,
      host().querySelector('app-audit-log-button')!,
    ];
    const menuItems = () =>
      (
        component as unknown as {
          pageMenuItems: { label: string; command: () => void }[];
        }
      ).pageMenuItems;

    it('手機：開帳單兩份都不出現（開完要印、裝袋，是櫃台的事）', () => {
      const copies = [...host().querySelectorAll('[data-testid="open-billing-run"]')];
      expect(copies).toHaveLength(2);
      // 手機那份 ≤640 藏、641–860 照有；桌機那份本來就只在 ≥861
      expect(
        copies.filter(mobileShown).filter((b) => !classes(b).includes('max-wide:hidden')),
      ).toHaveLength(0);
    });

    it('桌機：開帳單照在工具列（桌機那份不帶 640 的藏法）', () => {
      const copies = [...host().querySelectorAll('[data-testid="open-billing-run"]')];
      const desktop = copies.filter((b) => !classes(b).includes('wide:hidden'));
      expect(desktop).toHaveLength(1);
      expect(classes(desktop[0])).not.toContain('max-[640.02px]:hidden');
      expect(classes(desktop[0])).not.toContain('min-[640.02px]:hidden');
    });

    it('手機：搜尋那一行的 ⋯ 裝手動開一張、匯出、操作紀錄（全名），各開自己的東西；三顆鈕不攤開', () => {
      const more = host().querySelector('[data-testid="payments-page-menu-mobile"]')!;
      expect(more.getAttribute('aria-label')).toBe('更多動作');
      expect(mobileShown(more)).toBe(true);
      expect(menuItems().map((i) => i.label)).toEqual(['手動開一張', '匯出', '操作紀錄']);
      const calls: string[] = [];
      const target = component as unknown as Record<string, () => void>;
      for (const name of ['openCreateDialog', 'openExport', 'openAuditLog']) {
        vi.spyOn(target, name).mockImplementation(() => void calls.push(name));
      }
      menuItems().forEach((i) => i.command());
      expect(calls).toEqual(['openCreateDialog', 'openExport', 'openAuditLog']);
      expect(toolbar().filter(mobileShown)).toHaveLength(0);
    });

    it('桌機：手動開一張、匯出、操作紀錄照舊攤在工具列，沒有那顆 ⋯', () => {
      expect(toolbar().filter(desktopShown)).toHaveLength(3);
      expect(desktopShown(host().querySelector('[data-testid="payments-page-menu-mobile"]')!)).toBe(
        false,
      );
    });

    // 計畫席 12-21：開帳提醒的箭頭開批次開帳對話框（openBillingRun），開帳手機砍了 → 提醒手機也不出；桌機照有
    it('月繳開帳提醒：手機不出、桌機照有（期繳那幾條見「期繳一期一行」）', () => {
      const w = host().querySelector('[data-testid="month-run-wrap"]')!;
      expect(w.querySelector('[data-testid="month-run-banner"]')).not.toBeNull();
      expect(mobileShown(w)).toBe(false);
      expect(desktopShown(w)).toBe(true);
    });

    it('從 ⋯ 開匯出＝打開同一個匯出面板', () => {
      const panel = host().querySelector<HTMLElement>('#payments-export')!;
      const show = vi.fn();
      panel.showPopover = show;
      (component as unknown as { openExport: () => void }).openExport();
      expect(show).toHaveBeenCalledTimes(1);
    });
  });

  // 開帳入口搬家（12-07）：開帳在帳務頁工具列；擁有者 12-10 改名「開 12 月的帳單」「手動開一張」（易用性第 2 線）
  describe('開帳單', () => {
    const toolbarLabels = () =>
      Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('app-page-actions button'))
        .map((b) => b.getAttribute('title') ?? b.textContent?.trim())
        .filter(Boolean);
    const runButton = () =>
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="open-billing-run"]')!;

    it('工具列：主鈕（開帳單）在前，次鈕「手動開一張」', () => {
      expect(toolbarLabels().slice(0, 2)).toEqual([component['runTitle'](), '手動開一張']);
      expect(toolbarLabels()[0]).toMatch(/^開/);
      expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('新增帳單');
      expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('開立帳單');
    });

    // #2891 二讀 T4：讀屏念的是按鈕的無障礙名稱（aria-label，否則內文），title 只是後備 —— 斷言名稱，不看 title
    it('工具列次鈕的無障礙名稱是「手動開一張」', () => {
      const name = (b: Element) => {
        const aria = b.getAttribute('aria-label');
        if (aria) return aria.trim();
        const clone = b.cloneNode(true) as Element;
        clone.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
        return clone.textContent!.replace(/\s+/g, '').trim();
      };
      const names = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('app-page-actions button'),
      ).map(name);
      expect(names).toContain('手動開一張');
    });

    // #3013（擁有者 12-11）：鈕字跟對話框同一份候選（本月與前兩個月＋清單裡的期），三種情況
    describe('主鈕的字跟對話框同一份候選（#3013）', () => {
      const thisMonth = () => recentMonths(component['today']())[0]!;
      const name = () => `${Number(thisMonth().slice(5, 7))} 月`;
      /** pending：哪幾筆還有要開的（月用 yyyy-MM、期用 id） */
      const load = (pending: string[]) => {
        billingPeriods.list.mockReturnValue(
          of({
            data: [
              {
                id: 'p27',
                name: '2027 年 1–5 月期',
                startDate: '2000-01-01',
                endDate: '2999-12-31',
              },
              { id: 'gone', name: '舊期', startDate: '2000-01-01', endDate: '2000-06-30' },
            ] as BillingPeriod[],
          }),
        );
        billingRuns.preview.mockReset().mockImplementation(((input: {
          periodMonth?: string;
          billingPeriodId?: string;
        }) =>
          of({
            students: pending.includes(input.periodMonth ?? input.billingPeriodId ?? '') ? 4 : 0,
          } as never)) as never);
        (component as unknown as { loadPendingRuns: () => void }).loadPendingRuns();
        fixture.detectChanges();
      };
      const label = () => runButton().querySelector('span:not([data-testid])')?.textContent?.trim();
      /** 數字徽章：念的是 aria-label（#3023，擁有者 12-12：「N 個期別可以開」） */
      const badge = () => runButton().querySelector('[data-testid="billing-run-count"]');
      /**
       * 手機（390）跟桌機同一個做法（#3023）：同一個元素、沒有只在一種寬度藏起來的字或徽章
       */
      const sameOnMobile = () => {
        const hidden = runButton().querySelectorAll('[class*="sr-only"], [class*="hidden"]');
        expect(hidden.length).toBe(0);
        expect(label()).toBe(component['runTitle']());
      };

      it('只一筆要開：寫它的名字（月），手機同一句', () => {
        load([thisMonth()]);
        expect(label()).toBe(`開 ${name()}的帳單`);
        expect(badge()).toBeNull();
        sameOnMobile();
      });

      it('只一筆要開：寫它的名字（期）——不會寫成這個月', () => {
        load(['p27']);
        expect(label()).toBe('開 2027 年 1–5 月期的帳單');
      });

      it('兩筆以上：「開帳單」＋數字徽章（念「N 個期別可以開」），手機同一個', () => {
        load([thisMonth(), 'p27']);
        expect(label()).toBe('開帳單');
        expect(badge()?.textContent?.trim()).toBe('2');
        expect(badge()?.getAttribute('aria-label')).toBe('2 個期別可以開');
        sameOnMobile();
        // #3082：開帳單渲染兩份（手機搜尋下一列／桌機頁面行動），字與徽章兩份同值
        const copies = [
          ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
            '[data-testid="open-billing-run"]',
          ),
        ];
        expect(copies).toHaveLength(2);
        expect(copies.map((b) => b.textContent!.replace(/\s+/g, ''))).toEqual([
          '開帳單2',
          '開帳單2',
        ]);
        expect(
          copies.map((b) =>
            b.querySelector('[data-testid="billing-run-count"]')!.getAttribute('aria-label'),
          ),
        ).toEqual(['2 個期別可以開', '2 個期別可以開']);
        const open = vi
          .spyOn(component as unknown as { openBillingRun: () => void }, 'openBillingRun')
          .mockImplementation(() => undefined);
        copies.forEach((b) => b.click());
        expect(open).toHaveBeenCalledTimes(2);
      });

      it('都開過了：「開帳單」，手機同一句', () => {
        load([]);
        expect(label()).toBe('開帳單');
        expect(badge()).toBeNull();
        sameOnMobile();
      });

      it('本月與前兩個月都問、帶頂欄分校；清單外（已結束）的期不問', () => {
        load([]);
        const calls = billingRuns.preview.mock.calls;
        const months = calls.flatMap((c) => (c[0] as { periodMonth?: string }).periodMonth ?? []);
        expect(months).toEqual(recentMonths(component['today']()));
        const campusId = component['campusId']();
        expect(calls.every((c) => c[1] === campusId)).toBe(true);
        expect(billingRuns.preview).toHaveBeenCalledWith({ billingPeriodId: 'p27' }, campusId);
        expect(billingRuns.preview).not.toHaveBeenCalledWith({ billingPeriodId: 'gone' }, campusId);
      });
    });

    // 開帳入口搬家③：月繳每月 1 日起，這個月的開帳還沒跑（手動開的不算）就一直有一行待辦
    // 跟頂欄分校（計畫席 12-07 裁定）：用彙總那支帶分校的本月預覽
    describe('待辦「N 月已進入繳費期間，還有帳單沒開」', () => {
      const banner = () =>
        (fixture.nativeElement as HTMLElement).querySelector(
          '[data-testid="month-run-banner"] button',
        );
      /** 帶分校的預覽（#2924 A2 起工具列也帶）都回 `month` */
      const withMonth = (month: object | 'fail') => {
        billingRuns.preview
          .mockReset()
          .mockImplementation(((...args: unknown[]) =>
            args.length === 2
              ? month === 'fail'
                ? throwError(() => new Error('x'))
                : of(month as never)
              : of({ students: 9, invoicesAlreadyOpened: 0 } as never)) as never);
        component['loadSummary']();
        (component as unknown as { loadPendingRuns: () => void }).loadPendingRuns();
        fixture.detectChanges();
      };
      const thisMonth = () => recentMonths(component['today']())[0];

      it('這個月還沒開過、有要開的 → 出現；點了開「開帳」預選這個月', () => {
        withMonth({ students: 38, invoicesAlreadyOpened: 0, tuitionTotal: 0, mealTotal: 0 });
        expect(banner()?.textContent?.trim()).toBe(
          `${Number(thisMonth().slice(5, 7))} 月已進入繳費期間，還有帳單沒開`,
        );
        // 已經到了該開的時候 → warning（淡黃，④）
        expect(banner()?.classList).toContain('todo-banner--warning');
        const open = vi.fn(() => ({ onClose: of(false) }));
        (component as unknown as { dialogService: { open: () => unknown } }).dialogService.open =
          open;
        (banner() as HTMLButtonElement).click();
        expect(open).toHaveBeenCalledWith(
          BillingRunDialogComponent,
          expect.objectContaining({ data: expect.objectContaining({ month: thisMonth() }) }),
        );
      });

      // #3190：空的橫幅外框不得吃間距 —— 容器沒有 gap，間距只在橫幅真的畫出來時才由裡層帶（跟著高度滑出）
      it('0 筆待辦時橫幅外框不製造間距：容器無 gap、橫幅間距只在有橫幅時才生效', () => {
        const root = fixture.nativeElement as HTMLElement;
        const hosts = [...root.querySelectorAll('app-todo-banner')];
        expect(hosts.length).toBeGreaterThan(0);
        // 容器自己不留上緣、不帶 gap：灰帶到章頭只剩章的 py（手機 24／桌機 32）
        const wrap = root.querySelector('app-todo-banner')?.closest('.page-wrap');
        expect(wrap?.className).not.toMatch(/\b(wide:)?(gap|pt)-/);
        for (const h of hosts) expect(h.className).toContain('has-[.todo-banner]:pt-4');
      });

      it('這個月開帳跑過（開出 ≥ 1 張）→ 不出現，即使還有補登的要補開', () => {
        withMonth({ students: 2, invoicesAlreadyOpened: 30, tuitionTotal: 0, mealTotal: 0 });
        expect(banner()).toBeNull();
      });

      it('這間分校沒有要開的 → 不出現（別間有要開也一樣）；讀不到 → 不出現', () => {
        withMonth({ students: 0, invoicesAlreadyOpened: 0, tuitionTotal: 0, mealTotal: 0 });
        expect(banner()).toBeNull();
        withMonth('fail');
        expect(banner()).toBeNull();
      });

      // #2924 A12：未開單報名全是月繳＝月開帳那批，兩條提醒指同一件事 → 收成一條
      describe('跟「N 筆報名還沒開第一張帳單」合併', () => {
        const uninvoicedBanner = () =>
          [
            ...(fixture.nativeElement as HTMLElement).querySelectorAll('app-todo-banner button'),
          ].find((b) => b.textContent?.includes('還沒開第一張帳單'));
        const withUninvoiced = (modes: string[]) => {
          enrollments.list.mockImplementation((() =>
            of({
              data: modes.map((billingMode) => ({ billingMode })),
              meta: { total: modes.length },
            })) as never);
          (component as unknown as { loadUninvoicedCount: () => void }).loadUninvoicedCount();
          fixture.detectChanges();
        };
        afterEach(() =>
          enrollments.list.mockImplementation(() => of({ data: [], meta: { total: 0 } })),
        );

        it('全是月繳、這個月還沒開 → 只剩月待辦一條，句尾帶筆數', () => {
          withUninvoiced(['monthly', 'monthly']);
          withMonth({ students: 2, invoicesAlreadyOpened: 0, tuitionTotal: 0, mealTotal: 0 });
          expect(banner()?.textContent?.trim()).toBe(
            `${Number(thisMonth().slice(5, 7))} 月已進入繳費期間，還有帳單沒開（含 2 筆還沒開過帳單的報名）`,
          );
          expect(uninvoicedBanner()).toBeUndefined();
        });

        // #3665：先畫出來、本月開帳晚到又收掉，手機上（月待辦不顯示）就是閃一下不見
        it('全是月繳：本月開帳還沒回來先不畫；回來了、讀不到才決定。有期繳的不用等', () => {
          component['summary'].set(null);
          withUninvoiced(['monthly', 'monthly']);
          expect(uninvoicedBanner()).toBeUndefined();
          withMonth('fail');
          expect(uninvoicedBanner()?.textContent).toContain('2');
          component['summary'].set(null);
          withUninvoiced(['monthly', 'period']);
          expect(uninvoicedBanner()?.textContent).toContain('2');
        });

        it('未開單超過拿回來的筆數（> 100 筆沒看全）→ 不合併，兩條都留', () => {
          enrollments.list.mockImplementation((() =>
            of({ data: [{ billingMode: 'monthly' }], meta: { total: 101 } })) as never);
          (component as unknown as { loadUninvoicedCount: () => void }).loadUninvoicedCount();
          withMonth({ students: 2, invoicesAlreadyOpened: 0, tuitionTotal: 0, mealTotal: 0 });
          expect(banner()?.textContent?.trim()).toBe(
            `${Number(thisMonth().slice(5, 7))} 月已進入繳費期間，還有帳單沒開`,
          );
          expect(uninvoicedBanner()?.textContent).toContain('101');
        });

        it('有期繳 → 兩條都留；這個月已開過 → 未開單那條照出', () => {
          withUninvoiced(['monthly', 'period']);
          withMonth({ students: 2, invoicesAlreadyOpened: 0, tuitionTotal: 0, mealTotal: 0 });
          expect(banner()?.textContent?.trim()).toBe(
            `${Number(thisMonth().slice(5, 7))} 月已進入繳費期間，還有帳單沒開`,
          );
          expect(uninvoicedBanner()?.textContent).toContain('2');
          withUninvoiced(['monthly']);
          withMonth({ students: 1, invoicesAlreadyOpened: 30, tuitionTotal: 0, mealTotal: 0 });
          expect(banner()).toBeNull();
          expect(uninvoicedBanner()?.textContent).toContain('1');
        });
      });

      it('出現過之後重讀失敗 → 收起（不留上一次的待辦）', () => {
        withMonth({ students: 38, invoicesAlreadyOpened: 0, tuitionTotal: 0, mealTotal: 0 });
        expect(banner()).not.toBeNull();
        withMonth('fail');
        expect(banner()).toBeNull();
      });
    });

    // 開帳入口搬家④：期繳一期一行；已開始、已結束還沒開的轉黃（warning）；跟頂欄分校
    describe('待辦「期繳一期一行」', () => {
      const rows = () =>
        [
          ...(fixture.nativeElement as HTMLElement).querySelectorAll(
            '[data-testid="period-run-banner"] button',
          ),
        ] as HTMLButtonElement[];
      const period = (over: Partial<UpcomingUnbilledPeriod>): UpcomingUnbilledPeriod => ({
        periodId: 'p',
        name: '期',
        startDate: '2026-12-15',
        endDate: '2027-01-31',
        daysUntil: 7,
        stage: 'upcoming',
        pendingEnrollmentCount: 3,
        ...over,
      });
      const withPeriods = (data: UpcomingUnbilledPeriod[] | 'fail') => {
        billingPeriods.upcomingUnbilled
          .mockReset()
          .mockReturnValue(data === 'fail' ? throwError(() => new Error('x')) : of({ data }));
        component['loadSummary']();
        fixture.detectChanges();
      };

      // #3073（擁有者 12-17）收短：「{期名} 還沒開帳」／「{期名} 2/1 起繳費，還沒開帳」／「{期名} 已結束，還沒開帳」
      it('還沒開始／已開始／已結束各一行，字照階段；已開始、已結束是 warning', () => {
        withPeriods([
          period({ periodId: 'a', name: '下學期', startDate: '2027-02-01', stage: 'upcoming' }),
          period({ periodId: 'b', name: '寒假班', stage: 'started' }),
          period({ periodId: 'c', name: '秋季', stage: 'ended' }),
        ]);
        expect(rows().map((b) => b.textContent?.trim())).toEqual([
          '下學期 2/1 起繳費，還沒開帳',
          '寒假班 還沒開帳',
          '秋季 已結束，還沒開帳',
        ]);
        expect(rows().map((b) => b.classList.contains('todo-banner--warning'))).toEqual([
          false,
          true,
          true,
        ]);
      });

      it('手機不出、桌機照有（#3156 計畫席 12-21：點了開批次開帳，開帳手機砍了）', () => {
        withPeriods([period({ periodId: 'a' }), period({ periodId: 'b', stage: 'started' })]);
        const wraps = [
          ...(fixture.nativeElement as HTMLElement).querySelectorAll(
            '[data-testid="period-run-wrap"]',
          ),
        ];
        expect(wraps).toHaveLength(2);
        for (const w of wraps) {
          expect(w.className.split(/\s+/)).toContain('max-[640.02px]:hidden');
          expect(w.className.split(/\s+/)).not.toContain('min-[640.02px]:hidden');
        }
      });

      it('點那一行開「開帳」預選那一期', () => {
        withPeriods([period({ periodId: 'p-9', stage: 'started' })]);
        const open = vi.fn(() => ({ onClose: of(false) }));
        (component as unknown as { dialogService: { open: () => unknown } }).dialogService.open =
          open;
        rows()[0]!.click();
        expect(open).toHaveBeenCalledWith(
          BillingRunDialogComponent,
          expect.objectContaining({
            data: expect.objectContaining({ mode: 'period', periodId: 'p-9' }),
          }),
        );
      });

      it('帶頂欄分校讀；出現過之後重讀失敗 → 收起', () => {
        withPeriods([period({})]);
        expect(billingPeriods.upcomingUnbilled).toHaveBeenLastCalledWith({
          campusId: component['campusId'](),
        });
        expect(rows()).toHaveLength(1);
        withPeriods('fail');
        expect(rows()).toHaveLength(0);
      });
    });

    it('點「開帳」開對話框；開過就重讀帳單', () => {
      const internals = component as unknown as { dialogService: { open: () => unknown } };
      const open = vi.fn(() => ({ onClose: of(true) }));
      internals.dialogService.open = open;
      invoices.summary.mockClear();
      (runButton() as HTMLButtonElement).click();
      expect(open).toHaveBeenCalledWith(BillingRunDialogComponent, expect.anything());
      expect(invoices.summary).toHaveBeenCalled();
    });

    async function openedWith(inputs: { billingRun?: string; periodId?: string; month?: string }) {
      fixture.destroy();
      TestBed.resetTestingModule();
      const open = vi.spyOn(DialogService.prototype, 'open').mockReturnValue({
        onClose: of(false),
      } as never);
      await mount(inputs);
      const calls = open.mock.calls.filter((c) => c[0] === BillingRunDialogComponent);
      open.mockRestore();
      return calls;
    }

    it('?billingRun=month（餐費頁過來）→ 一進頁就開', async () => {
      const calls = await openedWith({ billingRun: 'month' });
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).toMatchObject({ data: {} });
    });

    it('?billingRun=month&month=…（餐費頁月摘要）→ 開並預選那個月；格式不對就不帶', async () => {
      const calls = await openedWith({ billingRun: 'month', month: '2026-11' });
      expect(calls[0][1]).toMatchObject({ data: { month: '2026-11' } });
      const bad = await openedWith({ billingRun: 'month', month: 'x' });
      expect(bad[0][1]).toMatchObject({ data: {} });
      expect((bad[0][1] as { data: object }).data).not.toHaveProperty('month');
    });

    it('?billingRun=period&periodId=…（儀表板待開單，#1293）→ 開並預選那一期', async () => {
      const calls = await openedWith({ billingRun: 'period', periodId: 'p-1' });
      expect(calls[0][1]).toMatchObject({ data: { mode: 'period', periodId: 'p-1' } });
    });

    it('沒帶 → 不自動開', async () => {
      expect(await openedWith({})).toHaveLength(0);
    });

    // #3034：分校沒載好就開窗，對話框拿到空的 campusId、候選卻用景美算 → 列尾與預覽兩個數
    it('分校清單還沒載到不開窗；載到後開一次、換分校不再開，對話框與候選用同一間分校', async () => {
      fixture.destroy();
      TestBed.resetTestingModule();
      const open = vi.spyOn(DialogService.prototype, 'open').mockReturnValue({
        onClose: of(false),
      } as never);
      const campuses$ = new Subject<{ data: unknown[]; meta: { total: number } }>();
      campusesOverride = campuses$;
      await mount({ billingRun: 'month' });
      campusesOverride = undefined;
      const runDialogs = () => open.mock.calls.filter((c) => c[0] === BillingRunDialogComponent);
      expect(runDialogs()).toHaveLength(0);
      campuses$.next({
        data: [
          { id: 'c9', name: '景美' },
          { id: 'c8', name: '文山' },
        ],
        meta: { total: 2 },
      });
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(runDialogs()).toHaveLength(1);
      expect(runDialogs()[0][1]).toMatchObject({ data: { campusId: 'c9', campusName: '景美' } });
      expect(billingRuns.preview.mock.calls.every((c) => c[1] === 'c9')).toBe(true);
      expect(billingRuns.preview).toHaveBeenCalled();
      // ?billingRun= 還在網址上：換分校只重讀，不再開一次（#3043 二讀）
      TestBed.inject(CampusContextService).select('c8');
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(billingRuns.preview.mock.calls.some((c) => c[1] === 'c8')).toBe(true);
      expect(runDialogs()).toHaveLength(1);
      open.mockRestore();
    });
  });

  // #3220：手機沒有開帳鈕，開帳試算不該在常駐重讀裡打
  describe('手機不預讀開帳試算（#3220）', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('≤640：進頁不打試算；開對話框（含 ?billingRun= 深連結同一個入口）才打', async () => {
      TestBed.resetTestingModule();
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(max-width: 640px)',
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }));
      await mount();
      // 本月預估自己也打一支 preview，所以看的是「試算讀了沒」，不是 preview 打過沒
      expect(component['runCandidates']()).toBeNull();
      component['openBillingRun']();
      expect(component['runCandidates']()).not.toBeNull();
    });

    it('≤640 換分校：上一間讀過的不算數，新分校不預讀；再開對話框才讀，帶的是新分校', async () => {
      TestBed.resetTestingModule();
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(max-width: 640px)',
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }));
      const open = vi
        .spyOn(DialogService.prototype, 'open')
        .mockReturnValue({ onClose: of(false) } as never);
      campusesOverride = of({
        data: [
          { id: 'c9', name: '景美' },
          { id: 'c8', name: '文山' },
        ],
        meta: { total: 2 },
      });
      await mount();
      campusesOverride = undefined;
      component['openBillingRun']();
      expect(component['runCandidates']()).not.toBeNull();

      TestBed.inject(CampusContextService).select('c8');
      fixture.detectChanges();
      await fixture.whenStable();
      expect(component['runCandidates']()).toBeNull();

      billingRuns.preview.mockClear();
      component['openBillingRun']();
      expect(component['runCandidates']()).not.toBeNull();
      expect(billingRuns.preview).toHaveBeenCalled();
      expect(billingRuns.preview.mock.calls.every((c) => c[1] === 'c8')).toBe(true);
      open.mockRestore();
    });
  });

  it('沒有權限看操作紀錄：工具列沒有那顆鈕，⋯ 裡也沒有（#3394）', () => {
    TestBed.inject(AuthService)['_permissions'].set([]);
    const f = TestBed.createComponent(PaymentsPage);
    f.componentRef.setInput('page', { label: 'Test', relativePath: '', absolutePath: '' });
    f.detectChanges();
    expect((f.nativeElement as HTMLElement).querySelector('[data-testid="audit-log-button"]')).toBe(
      null,
    );
    const items = (f.componentInstance as any).pageMenuItems as { label?: string }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.map((i) => i.label)).not.toContain('操作紀錄');
    f.destroy();
  });
});
