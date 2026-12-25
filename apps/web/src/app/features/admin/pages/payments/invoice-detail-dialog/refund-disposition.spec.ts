import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { ContactLogsService } from '@core/contact-logs.service';
import { InvoicesService, type Invoice, type InvoiceItem } from '@core/invoices.service';
import { SystemClockService } from '@core/system-clock.service';
import { InvoiceDetailDialogComponent } from './invoice-detail-dialog.component';

/**
 * #3297 R22：帳單詳情的收款紀錄，退費那列寫選了什麼、可以改選（不收了 ⇄ 要重收）；
 * 兩班以上改成不收了要先選班；之後又收過款後端回 409，照它的字講。
 */
const tuition = (over: Partial<InvoiceItem> = {}): InvoiceItem => ({
  id: 'it-1',
  type: 'tuition',
  enrollmentId: 'enr-1',
  amount: 3000,
  billingPeriodId: null,
  periodMonth: '2026-12-01',
  note: null,
  className: '國二數學',
  enrollmentStatus: 'active',
  refundPaymentId: null,
  ...over,
});
const refund = {
  id: 'pay-r',
  kind: 'refund' as const,
  amount: 1000,
  method: 'cash' as const,
  paidAt: '2026-12-20',
  proofPath: null,
  receiptNo: null,
  note: '期中退班',
  recordedBy: null,
};
const base: Invoice = {
  id: 'inv-1',
  orgId: 'org-1',
  studentId: 'stu-1',
  invoiceNo: null,
  studentName: '王小明',
  studentGrade: null,
  issuedAt: '2026-12-01',
  dueDate: '2026-12-15',
  note: null,
  status: 'partial',
  total: 3000,
  netPaid: 2000,
  voidedAt: null,
  voidedBy: null,
  voidReason: null,
  items: [tuition()],
  payments: [refund],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function setup(invoice: Invoice, change = vi.fn()) {
  TestBed.configureTestingModule({
    imports: [InvoiceDetailDialogComponent],
    providers: [
      MessageService,
      provideRouter([]),
      {
        provide: AuthService,
        useValue: { activeRole: signal('admin'), hasPermission: () => true },
      },
      {
        provide: InvoicesService,
        useValue: {
          get: vi.fn(() => of({ data: { ...invoice, parents: [], paymentInfo: [] } })),
          changeRefundDisposition: change,
        },
      },
      { provide: DialogService, useValue: { open: vi.fn() } },
      { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
      { provide: DynamicDialogConfig, useValue: { data: { invoice } } },
      { provide: ContactLogsService, useValue: { create: vi.fn() } },
      { provide: SystemClockService, useValue: { todayTaipei: signal('2026-12-25') } },
    ],
  });
  const fixture = TestBed.createComponent(InvoiceDetailDialogComponent);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const row = () =>
    el
      .querySelector('[data-testid="refund-disposition-row"]')
      ?.textContent?.replace(/\s+/g, ' ')
      .trim() ?? null;
  const click = (label: string) => {
    const b = [...el.querySelectorAll('button')].find((x) => x.textContent?.trim() === label);
    if (!b) throw new Error(`沒有「${label}」鈕`);
    b.click();
    fixture.detectChanges();
  };
  const messages = TestBed.inject(MessageService);
  return { el, row, click, fixture, messages };
}

describe('InvoiceDetailDialog：退費選錯了改選（#3297 R22）', () => {
  it('要重收的退費：寫「要重收」、可以改成不收了；送出後換成後端回的帳單', async () => {
    const after: Invoice = {
      ...base,
      status: 'paid',
      total: 2000,
      items: [
        tuition(),
        tuition({ id: 'it-w', type: 'adjustment', amount: -1000, refundPaymentId: 'pay-r' }),
      ],
    };
    const change = vi.fn(() => of({ data: after, changed: true }));
    const { row, click, el } = setup(base, change);
    expect(row()).toBe('要重收改成不收了');

    click('改成不收了');

    expect(change).toHaveBeenCalledWith('inv-1', 'pay-r', {
      disposition: 'waive',
      enrollmentId: undefined,
    });
    expect(row()).toBe('不收了改成要重收');
    expect(el.textContent).toContain('已退費，不用再繳');
  });

  it('兩班改成不收了：第一下先出選班，沒選不送', async () => {
    const two: Invoice = {
      ...base,
      total: 6000,
      netPaid: 5000,
      items: [tuition(), tuition({ id: 'it-2', enrollmentId: 'enr-2', className: '國二英文' })],
    };
    const change = vi.fn();
    const { click, el } = setup(two, change);

    click('改成不收了');
    expect(el.querySelector('[data-testid="refund-disposition-row"] p-select')).not.toBeNull();
    click('改成不收了');
    expect(change).not.toHaveBeenCalled();
  });

  it('之後又收過款：後端回 409，照它的字講、畫面不變', async () => {
    const waived: Invoice = {
      ...base,
      status: 'paid',
      total: 2000,
      items: [
        tuition(),
        tuition({ id: 'it-w', type: 'adjustment', amount: -1000, refundPaymentId: 'pay-r' }),
      ],
    };
    const change = vi.fn(() =>
      throwError(() => ({ error: { error: '這筆退費之後已經重新收過款，不能再改' } })),
    );
    const { click, row, messages } = setup(waived, change);
    const add = vi.spyOn(messages, 'add');

    click('改成要重收');

    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: '沒有改成',
        detail: '這筆退費之後已經重新收過款，不能再改',
      }),
    );
    expect(row()).toBe('不收了改成要重收');
  });

  it('只退多繳的部分（帳單仍繳清、沒有補列）：不出改選', () => {
    const { row } = setup({ ...base, status: 'paid', netPaid: 3000 });
    expect(row()).toBe('');
  });
});
