import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError, type Observable } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { InvoicesService } from '@core/invoices.service';
import { SystemClockService } from '@core/system-clock.service';
import { PaymentFormDialogComponent } from './payment-form-dialog.component';

/** R5-7：收款對話框頂端的「家長回報已轉帳」——帶入、取消帶入、沒收到（規格 specs/admin/finance/payments.md） */
const REPORT = {
  id: 'rep-1',
  last5: '12345',
  amount: 2800,
  note: '用媽媽的帳戶',
  // 台北 12/3 晚上（UTC 還是 12/3 中午）
  reportedAt: '2026-12-03T12:00:00Z',
};

async function mount(
  o: { kind?: 'payment' | 'refund'; dismiss?: () => Observable<void>; items?: unknown[] } = {},
) {
  const recordPayment = vi.fn().mockReturnValue(of({ data: { id: 'inv-1', payments: [] } }));
  const dismissReport = vi.fn(o.dismiss ?? (() => of(undefined)));
  const add = vi.fn();
  await TestBed.configureTestingModule({
    imports: [PaymentFormDialogComponent],
    providers: [
      { provide: InvoicesService, useValue: { recordPayment, dismissReport } },
      { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-04' } },
      { provide: MessageService, useValue: { add } },
      { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
      {
        provide: DynamicDialogConfig,
        useValue: {
          data: {
            kind: o.kind ?? 'payment',
            invoice: {
              id: 'inv-1',
              studentName: '林小華',
              status: 'unpaid',
              total: 3600,
              netPaid: 0,
              items: o.items ?? [],
              parentReport: REPORT,
            },
          },
        },
      },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(PaymentFormDialogComponent);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const click = (label: string) => {
    const b = [...el.querySelectorAll('button')].find((x) => x.textContent?.trim() === label);
    if (!b) throw new Error(`沒有「${label}」鈕`);
    b.click();
    fixture.detectChanges();
  };
  const block = () => el.querySelector('[data-testid="parent-report-text"]')?.textContent?.trim();
  return { el, click, block, recordPayment, dismissReport, add };
}

describe('PaymentFormDialogComponent：家長回報已轉帳（R5-7）', () => {
  it('頂端寫家長哪天回報、金額、末五碼、備註', async () => {
    const { block } = await mount();
    expect(block()).toBe('家長 12/3 回報已轉帳 2,800 元 · 末五碼 12345 · 用媽媽的帳戶');
  });

  it('帶入 → 送出：金額＝回報金額、轉帳、備註寫末五碼，帶 paymentReportId', async () => {
    const { click, block, recordPayment } = await mount();
    click('帶入');
    expect(block()).toBe('已帶入家長回報，收款後會標成已確認');
    click('記錄收款');
    expect(recordPayment).toHaveBeenCalledExactlyOnceWith('inv-1', {
      kind: 'payment',
      amount: 2800,
      method: 'transfer',
      paidAt: '2026-12-04',
      note: '末五碼 12345',
      paymentReportId: 'rep-1',
    });
  });

  it('一張有兩班待繳費（#3295）：收款前寫明會一起開始上課；退費不寫', async () => {
    const items = ['數學A', '英文B'].map((className, i) => ({
      id: `it-${i}`,
      type: 'tuition',
      amount: 1800,
      enrollmentId: `e${i}`,
      className,
      enrollmentStatus: 'pending_payment',
    }));
    const note = (el: HTMLElement) =>
      el.querySelector('[data-testid="pending-classes"]')?.textContent?.trim();
    expect(note((await mount({ items })).el)).toContain('數學A、英文B');
    TestBed.resetTestingModule();
    expect(note((await mount({ items, kind: 'refund' })).el)).toBeUndefined();
  });

  it('取消帶入 → 送出：回到原本的（尚欠、現金、沒備註），不帶 paymentReportId', async () => {
    const { click, recordPayment } = await mount();
    click('帶入');
    click('取消帶入');
    click('記錄收款');
    const body = recordPayment.mock.calls[0]![1] as Record<string, unknown>;
    expect(body).toMatchObject({ amount: 3600, method: 'cash' });
    expect(body['note']).toBeUndefined();
    expect(body['paymentReportId']).toBeUndefined();
  });

  it('不帶入直接收（例如收現金）：不帶 paymentReportId', async () => {
    const { click, recordPayment } = await mount();
    click('記錄收款');
    expect((recordPayment.mock.calls[0]![1] as Record<string, unknown>)['paymentReportId']).toBe(
      undefined,
    );
  });

  it('沒收到：先問一次 → 確定 → dismiss、toast「已標成沒收到」、那塊消失', async () => {
    const { click, block, dismissReport, add, el } = await mount();
    click('沒收到');
    expect(block()).toBe('確定沒收到這筆轉帳？家長會看到「櫃檯沒有對到」，可以再回報。');
    expect(dismissReport).not.toHaveBeenCalled();
    click('確定沒收到');
    expect(dismissReport).toHaveBeenCalledExactlyOnceWith('inv-1', 'rep-1');
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '已標成沒收到' }));
    expect(el.querySelector('[data-testid="parent-report-block"]')).toBeNull();
  });

  it('沒收到 → 返回：不送', async () => {
    const { click, block, dismissReport } = await mount();
    click('沒收到');
    click('返回');
    expect(dismissReport).not.toHaveBeenCalled();
    expect(block()).toContain('家長 12/3 回報已轉帳');
  });

  it('409 REPORT_RESOLVED（別台櫃台先處理了）：說有人處理了、那塊消失', async () => {
    const { click, add, el } = await mount({
      dismiss: () => throwError(() => ({ status: 409, error: { code: 'REPORT_RESOLVED' } })),
    });
    click('沒收到');
    click('確定沒收到');
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ summary: '這筆回報已經有人處理了' }),
    );
    expect(el.querySelector('[data-testid="parent-report-block"]')).toBeNull();
  });

  it('其他錯誤：塊留著、寫「沒有標成功，請再試一次」', async () => {
    const { click, el } = await mount({ dismiss: () => throwError(() => ({ status: 500 })) });
    click('沒收到');
    click('確定沒收到');
    expect(el.querySelector('[data-testid="parent-report-block"]')?.textContent).toContain(
      '沒有標成功，請再試一次',
    );
  });

  it('退費不畫那塊', async () => {
    const { el } = await mount({ kind: 'refund' });
    expect(el.querySelector('[data-testid="parent-report-block"]')).toBeNull();
  });
});
