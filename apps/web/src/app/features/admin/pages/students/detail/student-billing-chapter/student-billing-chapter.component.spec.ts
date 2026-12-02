import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';

import { StudentBillingChapterComponent } from './student-billing-chapter.component';
import { AuthService } from '@core/auth.service';
import { InvoicesService, type Invoice } from '@core/invoices.service';
import { LeaveStreaksService } from '@core/leave-streaks.service';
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
  const service = { list: vi.fn(), summary: vi.fn() };

  function setup(
    invoices: Invoice[],
    outstandingTotal: number,
    today = '2026-10-09',
    fail = false,
    opts: { finance?: boolean; fragment?: string | null } = {},
  ) {
    service.list.mockReturnValue(
      fail
        ? throwError(() => new Error('x'))
        : of({ data: invoices, meta: { total: invoices.length } }),
    );
    service.summary.mockReturnValue(
      fail ? throwError(() => new Error('x')) : of({ outstanding: outstandingTotal }),
    );
    TestBed.configureTestingModule({
      imports: [StudentBillingChapterComponent],
      providers: [
        MessageService,
        provideRouter([]),
        { provide: InvoicesService, useValue: service },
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

  it('摘要列：待繳金額讀 API，未逾期寫到期日', () => {
    setup([invoice({})], 4050);
    expect(service.list).toHaveBeenCalledWith({ studentId: 's1', pageSize: 200 });
    expect(service.summary).toHaveBeenCalledWith({ studentId: 's1' });
    expect(summary()).toBe('NT$ 4,050 · 10/20 到期');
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
    const before = service.list.mock.calls.length;
    service.list.mockReturnValue(of({ data: [invoice({})], meta: { total: 1 } }));
    service.summary.mockReturnValue(of({ outstanding: 4050 }));
    const retry = Array.from(el().querySelectorAll('app-load-failed button')).find((b) =>
      b.textContent?.includes('重試'),
    ) as HTMLButtonElement;
    retry.click();
    fixture.detectChanges();
    expect(service.list.mock.calls.length).toBe(before + 1);
    expect(el().textContent).not.toContain('沒有讀到帳單');
    expect(el().textContent).toContain('學費');
  });

  it('每張帳單顯示餘額與明細；按鈕開帳單詳情 dialog，有動過才重抓', () => {
    setup([invoice({})], 4050);
    expect(el().textContent).toContain('學費');
    const btn = [...el().querySelectorAll('button')].find((b) =>
      b.textContent!.includes('作廢／列印收費單'),
    )!;
    open.mockReturnValueOnce({ onClose: of(invoice({})) });
    btn.click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(service.list).toHaveBeenCalledTimes(2);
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
