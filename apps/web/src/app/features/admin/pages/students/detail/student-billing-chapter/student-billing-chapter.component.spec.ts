import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';

import { StudentBillingChapterComponent } from './student-billing-chapter.component';
import { AuthService } from '@core/auth.service';
import { InvoicesService, type Invoice } from '@core/invoices.service';
import { LeaveStreaksService } from '@core/leave-streaks.service';
import { MealsService } from '@core/meals.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { SystemClockService } from '@core/system-clock.service';
import { signal } from '@angular/core';

function invoice(over: Partial<Invoice>): Invoice {
  return {
    id: 'inv-1',
    orgId: 'o',
    studentId: 's1',
    invoiceNo: null,
    studentName: '小明',
    studentGrade: null,
    issuedAt: '2026-10-01T00:00:00Z',
    dueDate: '2026-10-20',
    note: null,
    status: 'unpaid',
    total: 4050,
    netPaid: 0,
    voidedAt: null,
    voidedBy: null,
    voidReason: null,
    items: [
      {
        id: 'it1',
        type: 'tuition',
        enrollmentId: null,
        amount: 4050,
        billingPeriodId: null,
        periodMonth: null,
        note: null,
      },
    ],
    payments: [],
    createdAt: '',
    updatedAt: '',
    ...over,
  };
}

describe('StudentBillingChapterComponent', () => {
  let fixture: ComponentFixture<StudentBillingChapterComponent>;
  const open = vi.fn((..._a: unknown[]) => ({ onClose: of<Invoice | undefined>(undefined) }));
  const service = { forStudent: vi.fn() };
  /** 餐費行（#3102）：預設這學期一筆都沒有 */
  const meals = { range: vi.fn() };
  const mealMeta = (total: number, orderedCount = total, totalAmount = 0) =>
    of({
      data: [],
      defaultUnitPrice: 75,
      meta: {
        total,
        orderedCount,
        chargeableCount: 0,
        totalAmount,
        settledCount: 0,
        page: 1,
        pageSize: 1,
      },
    });
  const res = (invoices: Invoice[], outstanding: number) =>
    of({ data: invoices, summary: { outstanding } });

  function setup(
    invoices: Invoice[],
    outstandingTotal: number,
    today = '2026-10-09',
    fail = false,
    opts: { finance?: boolean; fragment?: string | null; meals?: ReturnType<typeof mealMeta> } = {},
  ) {
    meals.range.mockReturnValue(opts.meals ?? mealMeta(0));
    service.forStudent.mockReturnValue(
      fail ? throwError(() => new Error('x')) : res(invoices, outstandingTotal),
    );
    TestBed.configureTestingModule({
      imports: [StudentBillingChapterComponent],
      providers: [
        MessageService,
        provideRouter([]),
        { provide: InvoicesService, useValue: service },
        { provide: MealsService, useValue: meals },
        { provide: SystemClockService, useValue: { todayTaipei: signal(today) } },
        { provide: OverlayContainerService, useValue: { getContainer: () => null } },
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => !!opts.finance && p === 'manage_finance' },
        },
        { provide: ActivatedRoute, useValue: { snapshot: { fragment: opts.fragment ?? null } } },
        {
          provide: LeaveStreaksService,
          useValue: { forStudent: () => of({ threshold: 3, data: [] }) },
        },
      ],
    });
    TestBed.overrideComponent(StudentBillingChapterComponent, {
      add: { providers: [{ provide: DialogService, useValue: { open } }] },
    });
    fixture = TestBed.createComponent(StudentBillingChapterComponent);
    fixture.componentRef.setInput('studentId', 's1');
    fixture.detectChanges();
  }

  const el = () => fixture.nativeElement as HTMLElement;
  const summary = () =>
    el().querySelector('[data-testid="billing-summary"]')!.textContent!.replace(/\s+/g, ' ').trim();

  beforeEach(() => {
    vi.clearAllMocks();
    TestBed.resetTestingModule();
  });

  // #3102（擁有者 12-18）：帳務章一行「餐費 這學期 N 份 · NT$ X」＋看明細（帶學生＋這學期進餐費區間查詢）
  describe('餐費行', () => {
    const line = () => el().querySelector('[data-testid="billing-meals"]');

    it('這學期有餐記錄：寫份數與金額；讀的是這位學生、這學期（固定校曆）的區間 meta', () => {
      setup([], 0, '2026-10-09', false, { meals: mealMeta(12, 10, 750) });
      expect(meals.range).toHaveBeenCalledWith(
        expect.objectContaining({
          studentId: 's1',
          dateFrom: '2026-08-01',
          dateTo: '2027-01-31',
          pageSize: 1,
        }),
      );
      expect(line()!.textContent!.replace(/\s+/g, '')).toBe('餐費這學期10份·NT$750看明細');
    });

    it('看明細：連到餐費頁「查學生」，帶 mode=student 與學生（期間在那邊預設這學期，#3118）', () => {
      setup([], 0, '2027-03-05', false, { meals: mealMeta(3, 3, 225) });
      const href = el().querySelector('[data-testid="billing-meals-link"]')!.getAttribute('href')!;
      const url = new URL(href, 'http://x');
      expect(url.pathname).toBe('/admin/meals');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        mode: 'student',
        studentId: 's1',
      });
    });

    it('這學期一筆都沒有、或讀不到：不畫那行', () => {
      setup([], 0);
      expect(line()).toBeNull();
      TestBed.resetTestingModule();
      setup([], 0, '2026-10-09', false, { meals: throwError(() => new Error('x')) as never });
      expect(line()).toBeNull();
    });
  });

  // #1732：連續請假明細卡只給財務；通知連到 #billing 時直接打開這一章
  it('有 manage_finance 才放連續請假明細', () => {
    setup([], 0, undefined, false, { finance: true });
    expect(el().querySelector('app-student-leave-streaks')).not.toBeNull();
    TestBed.resetTestingModule();
    setup([], 0);
    expect(el().querySelector('app-student-leave-streaks')).toBeNull();
  });

  it('網址帶 #billing：這一章打開、id 是 billing', () => {
    setup([], 0, undefined, false, { fragment: 'billing' });
    const details = el().querySelector('details.coll') as HTMLDetailsElement;
    expect(details.id).toBe('billing');
    expect(details.open).toBe(true);
    TestBed.resetTestingModule();
    setup([], 0);
    expect((el().querySelector('details.coll') as HTMLDetailsElement).open).toBe(false);
  });

  it('跟學生檔案其他摺疊列同一組（name="student-folds"，#1705）', () => {
    setup([], 0);
    expect(el().querySelector('details.coll')!.getAttribute('name')).toBe('student-folds');
  });

  // #2962 第 6 列：清單與待繳同一次回應（一支，不是 list＋summary 各打各的）
  it('摘要列：待繳金額讀同一次回應的 summary，未逾期寫到期日', () => {
    setup([invoice({})], 4050);
    expect(service.forStudent).toHaveBeenCalledTimes(1);
    expect(service.forStudent).toHaveBeenCalledWith('s1');
    expect(summary()).toBe('NT$ 4,050 · 10/20 到期');
  });

  // 審核 W1：帳單動過後 load() 重跑；重跑失敗不能留著上一次的待繳（摘要與 hero「收款 NT$ N」都讀它）
  it('先成功待繳 500、重新載入失敗：待繳變未知（null），摘要寫載入失敗', () => {
    setup([invoice({})], 500);
    expect(fixture.componentInstance.totalOutstanding()).toBe(500);
    service.forStudent.mockReturnValue(throwError(() => new Error('x')));
    (fixture.componentInstance as unknown as { load: () => void }).load();
    fixture.detectChanges();
    expect(fixture.componentInstance.totalOutstanding()).toBeNull();
    expect(summary()).toBe('載入失敗');
  });

  it('摘要列：逾期寫逾期天數', () => {
    setup([invoice({ dueDate: '2026-10-04' })], 4050);
    expect(summary()).toBe('NT$ 4,050 · 逾期 5 天');
  });

  it('摘要列：待繳為 0 寫沒有待繳；沒有帳單寫還沒有帳單', () => {
    setup([], 0);
    expect(summary()).toBe('沒有待繳');
    expect(el().textContent).toContain('還沒有帳單');
  });

  it('列表失敗：摘要寫載入失敗，不假裝沒有待繳', () => {
    setup([], 0, '2026-10-09', true);
    expect(summary()).toBe('載入失敗');
    expect(summary()).not.toContain('沒有待繳');
  });

  it('列表失敗：章內說沒有讀到帳單，按重試重打一次，成功後列出帳單（C-29）', () => {
    setup([], 0, '2026-10-09', true);
    expect(el().textContent).toContain('沒有讀到帳單，可能是連線問題');
    const before = service.forStudent.mock.calls.length;
    service.forStudent.mockReturnValue(res([invoice({})], 4050));
    const retry = Array.from(el().querySelectorAll('app-load-failed button')).find((b) =>
      b.textContent?.includes('重試'),
    ) as HTMLButtonElement;
    retry.click();
    fixture.detectChanges();
    expect(service.forStudent.mock.calls.length).toBe(before + 1);
    expect(summary()).toBe('NT$ 4,050 · 10/20 到期');
    expect(el().textContent).not.toContain('沒有讀到帳單');
    expect(el().textContent).toContain('學費');
  });

  it('每張帳單顯示餘額與明細；按鈕開帳單詳情 dialog，有動過才重抓', () => {
    setup([invoice({})], 4050);
    expect(el().textContent).toContain('學費');
    const btn = [...el().querySelectorAll('button')].find((b) =>
      b.textContent!.includes('作廢／列印收費單'),
    )!;
    // #3155：手機沒有列印，鈕只寫「作廢」；桌機照寫「作廢／列印收費單」
    const desk = [...btn.querySelectorAll('span')].find(
      (s) => s.textContent === '作廢／列印收費單',
    )!;
    const phone = [...btn.querySelectorAll('span')].find((s) => s.textContent === '作廢')!;
    expect(desk.classList).toContain('max-[640.02px]:hidden');
    expect(phone.classList).toContain('min-[640.02px]:hidden');
    open.mockReturnValueOnce({ onClose: of(invoice({})) });
    btn.click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(service.forStudent).toHaveBeenCalledTimes(2);
  });

  it('明細的負數金額也有千分位（#3696）', () => {
    const item = invoice({}).items[0]!;
    setup(
      [
        invoice({
          total: 0,
          items: [
            { ...item, amount: 3600 },
            { ...item, id: 'it2', type: 'adjustment', amount: -3600 },
          ],
        }),
      ],
      0,
    );
    const amounts = [...el().querySelectorAll('li .grid .tabular-nums')].map((s) => s.textContent);
    expect(amounts).toEqual(['3,600', '−3,600']);
  });

  it('多退：已收是負數，用同一個負號（#3696）', () => {
    setup([invoice({ status: 'overrefunded', total: 3600, netPaid: -1500 })], 0);
    expect(el().textContent!.replace(/\s+/g, ' ')).toContain('應繳 3,600 · 已收 −1,500');
  });

  it('溢繳（#3219）：寫「溢繳 300」，待繳不寫成 −300', () => {
    setup([invoice({ status: 'paid', total: 3600, netPaid: 3900 })], 0);
    const text = el().textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('應繳 3,600 · 已收 3,900 · 溢繳 300');
    expect(text).not.toContain('-300');
  });

  it('0 元、沒收退過（#3469）：狀態寫不用繳、學費列寫不收學費；作廢的 0 元單照寫已作廢與 0', () => {
    const zeroItem = { ...invoice({}).items[0]!, amount: 0 };
    setup(
      [
        invoice({
          id: 'free',
          status: 'paid',
          total: 0,
          netPaid: 0,
          payments: [],
          items: [zeroItem],
        }),
        invoice({
          id: 'void',
          status: 'void',
          total: 0,
          netPaid: 0,
          payments: [],
          voidedAt: '2026-10-02T00:00:00Z',
          items: [{ ...zeroItem, id: 'it2' }],
        }),
      ],
      0,
    );
    const [free, voided] = [...el().querySelectorAll('li')].map((li) =>
      li.textContent!.replace(/\s+/g, ' '),
    );
    expect(free).toContain('不用繳');
    expect(free).toContain('不收學費');
    expect(free).not.toContain('已繳清');
    expect(voided).toContain('已作廢');
    expect(voided).not.toContain('不收學費');
  });

  it('章自己提供 MessageService：帳單詳情 dialog 靠它回報作廢／收款結果，學生檔案頁沒有這個 provider（實機 NG0201 抓到）', () => {
    setup([], 0);
    expect(fixture.debugElement.injector.get(MessageService)).toBeTruthy();
  });

  it('collect()：開最早到期未繳那張；已繳、作廢的不算；沒有到期日排最後', () => {
    setup(
      [
        invoice({ id: 'late', dueDate: '2026-10-25' }),
        invoice({ id: 'paid', status: 'paid', netPaid: 4050, dueDate: '2026-09-01' }),
        invoice({ id: 'nodue', dueDate: null }),
        invoice({ id: 'early', dueDate: '2026-10-05' }),
      ],
      12150,
    );
    fixture.componentInstance.collect();
    const data = (open.mock.calls.at(-1) as unknown as [unknown, { data: { invoice: Invoice } }])[1]
      .data;
    expect(data.invoice.id).toBe('early');
  });

  it('collect()：沒有待收的就不開', () => {
    setup([invoice({ status: 'paid', netPaid: 4050 })], 0);
    fixture.componentInstance.collect();
    expect(open).not.toHaveBeenCalled();
  });
});
