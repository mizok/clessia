import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { InvoicesService } from '@core/invoices.service';
import { SystemClockService } from '@core/system-clock.service';
import { PaymentFormDialogComponent } from './payment-form-dialog.component';

/**
 * #3297 R22（擁有者 12-25）：退費視窗——退完還欠錢才問「不收了／收錯了，要重收」（預設不收了），
 * 一張多班要選哪一班、堂數包可以填扣幾堂、全額退還在班上提醒退班。數的是畫面上的字與送出的內容。
 */
const item = (over: Record<string, unknown>) => ({
  id: 'it-1',
  type: 'tuition',
  enrollmentId: 'enr-1',
  amount: 3000,
  className: '國二數學',
  enrollmentStatus: 'active',
  refundPaymentId: null,
  ...over,
});

async function mount(o: { total?: number; netPaid?: number; items?: unknown[] } = {}) {
  const recordPayment = vi
    .fn()
    .mockReturnValue(of({ data: { id: 'inv-1', payments: [] }, waived: null }));
  const add = vi.fn();
  await TestBed.configureTestingModule({
    imports: [PaymentFormDialogComponent],
    providers: [
      { provide: InvoicesService, useValue: { recordPayment } },
      { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-25' } },
      { provide: MessageService, useValue: { add } },
      { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
      {
        provide: DynamicDialogConfig,
        useValue: {
          data: {
            kind: 'refund',
            invoice: {
              id: 'inv-1',
              studentName: '林小華',
              status: 'paid',
              total: o.total ?? 3000,
              netPaid: o.netPaid ?? 3000,
              items: o.items ?? [item({})],
              parentReport: null,
            },
          },
        },
      },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(PaymentFormDialogComponent);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const cmp = fixture.componentInstance as unknown as {
    update: (k: string, v: unknown) => void;
    refundEnrollment: { set: (v: string) => void };
  };
  const fill = (amount: number) => {
    cmp.update('amount', amount);
    cmp.update('note', '期中退班');
    fixture.detectChanges();
  };
  const text = (id: string) =>
    el.querySelector(`[data-testid="${id}"]`)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
  const choose = (value: 'waive' | 'recollect') => {
    el.querySelector<HTMLInputElement>(`input[name="pf-disposition"][value="${value}"]`)!.click();
    fixture.detectChanges();
  };
  const submit = () => {
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === '記錄退費')!.click();
    fixture.detectChanges();
  };
  return { el, fill, text, choose, submit, recordPayment, add, cmp, fixture };
}

describe('PaymentFormDialogComponent：退費之後帳單怎麼辦（#3297 R22）', () => {
  it('退完還欠錢：問兩個選項、預設不收了，寫出會少收多少', async () => {
    const { fill, text, el } = await mount();
    fill(1200);
    const block = text('refund-disposition');
    expect(block).toContain('退了之後，這張帳單怎麼辦 *');
    expect(block).toContain('不收了應繳少 1,200 元，帳單寫「已退費，不用再繳」');
    expect(block).toContain('收錯了，要重收帳單回到待繳，之後再收這筆錢');
    expect(
      el.querySelector<HTMLInputElement>('input[name="pf-disposition"][value="waive"]')!.checked,
    ).toBe(true);
  });

  it('只退多繳的部分（退完仍繳清）：不問、不帶 disposition', async () => {
    const { fill, text, submit, recordPayment } = await mount({ netPaid: 3500 });
    fill(500);
    expect(text('refund-disposition')).toBeNull();
    submit();
    expect(recordPayment.mock.calls[0]![1].disposition).toBeUndefined();
  });

  it('多繳之外再退：少收只算超過多繳的那一段', async () => {
    const { fill, text } = await mount({ netPaid: 3500 });
    fill(1000);
    expect(text('refund-disposition')).toContain('應繳少 500 元');
  });

  it('選收錯了要重收 → 送 recollect', async () => {
    const { fill, choose, submit, recordPayment } = await mount();
    fill(1000);
    choose('recollect');
    submit();
    expect(recordPayment.mock.calls[0]![1]).toMatchObject({
      kind: 'refund',
      amount: 1000,
      disposition: 'recollect',
    });
  });

  it('一張兩班、不收了：要選哪一班，沒選不送；選了帶 enrollmentId', async () => {
    const items = [item({}), item({ id: 'it-2', enrollmentId: 'enr-2', className: '國二英文' })];
    const { fill, el, submit, recordPayment, add, cmp, fixture } = await mount({
      total: 6000,
      netPaid: 6000,
      items,
    });
    fill(3000);
    expect(el.querySelector('label[for="pf-refund-class"]')?.textContent?.trim()).toBe(
      '退的是哪一班的錢 *',
    );
    submit();
    expect(recordPayment).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '要選退的是哪一班的錢' }));

    cmp.refundEnrollment.set('enr-2');
    fixture.detectChanges();
    submit();
    expect(recordPayment.mock.calls[0]![1]).toMatchObject({
      disposition: 'waive',
      enrollmentId: 'enr-2',
    });
  });

  it('堂數包、不收了：出現「一起扣掉幾堂」；選重收就收起來', async () => {
    const { fill, el, choose, fixture } = await mount({
      items: [item({ type: 'session_pack' })],
    });
    fill(900);
    expect(el.querySelector('label[for="pf-released"]')?.textContent?.trim()).toBe('一起扣掉幾堂');
    choose('recollect');
    fixture.detectChanges();
    expect(el.querySelector('label[for="pf-released"]')).toBeNull();
  });

  it('全額退、還在班上：提醒到報名那邊退班（不強制）；部分退不提醒', async () => {
    const { fill, text } = await mount();
    fill(1000);
    expect(text('refund-withdraw-hint')).toBeNull();
    fill(3000);
    expect(text('refund-withdraw-hint')).toBe(
      '全額退了，這位學生還在班上。要一起退班的話，到報名那邊辦退班。',
    );
  });
});
