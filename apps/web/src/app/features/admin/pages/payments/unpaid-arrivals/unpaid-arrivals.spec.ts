import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { NEVER, of, throwError, type Observable } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { InvoicesService, type UnpaidArrivals } from '@core/invoices.service';
import { SessionsService } from '@core/sessions.service';
import { SystemClockService } from '@core/system-clock.service';
import { BatchPaymentDialogComponent } from '../batch-payment-dialog/batch-payment-dialog.component';
import { VoidInvoiceDialogComponent } from '../invoice-detail-dialog/void-invoice-dialog.component';
import { PaymentFormDialogComponent } from '../payment-form-dialog/payment-form-dialog.component';
import {
  ArrivalsReminderDialogComponent,
  openArrivalsReminder,
} from './arrivals-reminder-dialog.component';

const s = (sessionId: string, date: string) => ({ sessionId, date, startTime: '19:00' });
const ROW: UnpaidArrivals = {
  enrollmentId: 'e1',
  classId: 'c1',
  studentName: '小明',
  className: '英文B',
  toConfirm: [s('s1', '2026-11-20'), s('s2', '2026-11-24')],
  present: [s('s3', '2026-11-27')],
  absent: [s('s4', '2026-11-28'), s('s5', '2026-11-29')],
  unmarked: [s('s6', '2026-11-30')],
};
const STALE = () => throwError(() => ({ status: 409, error: { code: 'ARRIVALS_STALE' } }));

const invoice = (id: string, status: string, total = 3000) => ({
  id,
  studentId: 'st',
  studentName: '小明',
  dueDate: '2027-01-10',
  status: 'unpaid',
  total,
  netPaid: 0,
  issuedAt: '2026-11-01',
  payments: [],
  items: [
    { id: `${id}-i`, type: 'tuition', amount: total, className: '英文B', enrollmentStatus: status },
  ],
});

/** 三處共用一塊：這裡走真的視窗，看送出去的內容，不看元件裡面 */
describe('繳費前刷卡來上課（#3490）：收款、作廢重開', () => {
  beforeEach(() =>
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }),
  );
  afterEach(() => vi.useRealTimers());

  async function mount(
    component:
      | typeof PaymentFormDialogComponent
      | typeof BatchPaymentDialogComponent
      | typeof VoidInvoiceDialogComponent,
    data: object,
    previews: Array<Observable<UnpaidArrivals[]>> = [of([ROW])],
    write: () => Observable<unknown> = STALE,
  ) {
    let asked = 0;
    const service = {
      previewArrivals: vi.fn((_input: object) => previews[Math.min(asked++, previews.length - 1)]!),
      recordPayment: vi.fn((..._args: unknown[]) => write()),
      recordPaymentsBatch: vi.fn((..._args: unknown[]) => write()),
      voidInvoice: vi.fn((..._args: unknown[]) => write()),
      voidPreview: () =>
        of({
          data: {
            pending: [{ id: 'e1', className: '英文B', studentName: '小明' }],
            removalBlocked: null,
            withdrawFirst: null,
            remaining: null,
            remainingIfTodayCancelled: null,
            lastClassWithCard: false,
            waived: 0,
            suspendedDeducted: [],
            meals: [],
          },
        }),
    };
    const add = vi.fn();
    const close = vi.fn();
    await TestBed.configureTestingModule({
      imports: [component],
      providers: [
        { provide: InvoicesService, useValue: service },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
        { provide: MessageService, useValue: { add } },
        { provide: AuthService, useValue: { hasPermission: () => true } },
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { data } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent<unknown>(component);
    const el = fixture.nativeElement as HTMLElement;
    const settle = async (ms = 300) => {
      fixture.detectChanges();
      await vi.advanceTimersByTimeAsync(ms);
      fixture.detectChanges();
    };
    fixture.detectChanges();
    const button = (label: string) =>
      [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent!.includes(label),
      )!;
    return {
      ...service,
      add,
      close,
      el,
      settle,
      button,
      c: fixture.componentInstance as {
        update(k: string, v: unknown): void;
        setAmount(id: string, v: number): void;
        reason: { set(v: string): void };
      },
      boxes: () =>
        [...el.querySelectorAll<HTMLElement>('[data-testid="arrival"]')].map((l) =>
          l.querySelector('input')!,
        ),
      text: () => el.textContent!.replace(/\s+/g, ' '),
      has: (id: string) => el.querySelector(`[data-testid="${id}"]`) !== null,
    };
  }

  it('單張：預設全勾、四種堂分開寫；算好之前不能收；取消勾的那堂不在 ticked', async () => {
    const v = await mount(PaymentFormDialogComponent, {
      invoice: invoice('a', 'pending_payment'),
    });
    expect(v.button('記錄收款').disabled).toBe(true);
    await v.settle();
    expect(v.previewArrivals).toHaveBeenCalledExactlyOnceWith({
      kind: 'payment',
      invoiceIds: ['a'],
      amount: 1,
      paidAt: '2026-12-01',
    });
    expect(v.button('記錄收款').disabled).toBe(false);
    expect(v.boxes().map((b) => b.checked)).toEqual([true, true]);
    const text = v.text();
    for (const line of [
      '英文B：繳費前有刷卡來上課',
      '11/20 19:00',
      '勾的算有來、會算堂數；沒勾的不算堂數，點名名單上會寫「繳費前」。',
      '11/27 有刷卡，算有來',
      '11/28、11/29 沒刷卡，會算缺席',
      '11/30 還沒點名，請到點名名單補',
    ])
      expect(text).toContain(line);

    v.boxes()[1]!.click();
    await v.settle();
    v.button('記錄收款').click();
    expect(v.recordPayment.mock.calls[0]![1]).toMatchObject({
      arrivals: { toConfirm: ['s1', 's2'], present: ['s3'], ticked: ['s1'] },
    });
  });

  it('清單在視窗開著時變了：留在視窗、重問、寫出來；取消勾的還是取消、新的堂預設勾', async () => {
    const next = { ...ROW, toConfirm: [...ROW.toConfirm, s('s9', '2026-12-01')] };
    const v = await mount(
      PaymentFormDialogComponent,
      { invoice: invoice('a', 'pending_payment') },
      [of([ROW]), of([next])],
    );
    await v.settle();
    v.boxes()[0]!.click();
    await v.settle();
    v.button('記錄收款').click();
    await v.settle();
    expect(v.previewArrivals).toHaveBeenCalledTimes(2);
    expect(v.has('arrivals-stale')).toBe(true);
    expect([v.add.mock.calls, v.close.mock.calls]).toEqual([[], []]);
    expect(v.boxes().map((b) => b.checked)).toEqual([false, true, true]);
    expect(v.button('記錄收款').disabled).toBe(false);
    // 改了條件就是另一份清單，那句不留
    v.c.update('paidAt', new Date(2026, 10, 22));
    await v.settle();
    expect(v.has('arrivals-stale')).toBe(false);
  });

  it('改收款日就重算；讀不到就不能收，給重試', async () => {
    const v = await mount(
      PaymentFormDialogComponent,
      { invoice: invoice('a', 'pending_payment') },
      [of([ROW]), throwError(() => new Error('x')), of([ROW])],
    );
    await v.settle();
    v.c.update('paidAt', new Date(2026, 10, 22));
    await v.settle();
    expect(v.previewArrivals.mock.calls[1]![0]).toMatchObject({ paidAt: '2026-11-22' });
    expect([v.has('arrivals-failed'), v.button('記錄收款').disabled]).toEqual([true, true]);
    v.button('重試').click();
    await v.settle();
    expect([v.has('arrivals-failed'), v.button('記錄收款').disabled]).toEqual([false, false]);
  });

  // 畫面留著上一份不閃，但那是舊日期算的
  it('重算還沒回來：上一份照樣看得到，不能收', async () => {
    const v = await mount(
      PaymentFormDialogComponent,
      { invoice: invoice('a', 'pending_payment') },
      [of([ROW]), NEVER],
    );
    await v.settle();
    expect(v.button('記錄收款').disabled).toBe(false);
    v.c.update('paidAt', new Date(2026, 10, 22));
    await v.settle();
    expect(v.previewArrivals).toHaveBeenCalledTimes(2);
    expect([v.has('arrivals'), v.button('記錄收款').disabled]).toEqual([true, true]);
  });

  it('改備註不重問；沒有待繳費的報名完全不問、不帶清單', async () => {
    const v = await mount(PaymentFormDialogComponent, {
      invoice: invoice('a', 'pending_payment'),
    });
    await v.settle();
    v.c.update('note', '定金');
    await v.settle();
    expect(v.previewArrivals).toHaveBeenCalledTimes(1);

    TestBed.resetTestingModule();
    const w = await mount(PaymentFormDialogComponent, { invoice: invoice('a', 'active') });
    expect(w.button('記錄收款').disabled).toBe(false);
    await w.settle();
    w.button('記錄收款').click();
    expect(w.previewArrivals).not.toHaveBeenCalled();
    expect((w.recordPayment.mock.calls[0]![1] as { arrivals?: unknown }).arrivals).toBeUndefined();
  });

  it('沒有要列的：畫面不出現，仍帶空清單（剛剛多一堂伺服器才比得出來）', async () => {
    const v = await mount(
      PaymentFormDialogComponent,
      { invoice: invoice('a', 'pending_payment') },
      [of([])],
    );
    await v.settle();
    expect(v.has('arrivals')).toBe(false);
    v.button('記錄收款').click();
    expect(v.recordPayment.mock.calls[0]![1]).toMatchObject({
      arrivals: { toConfirm: [], present: [], ticked: [] },
    });
  });

  it('多張：金額、勾哪幾張都帶去算；送出帶清單，過期重看', async () => {
    const v = await mount(BatchPaymentDialogComponent, {
      invoices: [invoice('a', 'active'), invoice('b', 'pending_payment')],
    });
    expect(v.button('記錄收款').disabled).toBe(true);
    await v.settle();
    v.c.update('amount', 3500);
    await v.settle();
    expect(v.previewArrivals.mock.calls.map(([q]) => q)).toEqual([
      { kind: 'payment', invoiceIds: ['a', 'b'], amount: 6000, paidAt: '2026-12-01' },
      { kind: 'payment', invoiceIds: ['a', 'b'], amount: 3500, paidAt: '2026-12-01' },
    ]);
    v.button('記錄收款').click();
    expect(v.recordPaymentsBatch.mock.calls[0]![0]).toMatchObject({
      arrivals: { toConfirm: ['s1', 's2'], present: ['s3'], ticked: ['s1', 's2'] },
    });
    await v.settle();
    expect([v.has('arrivals-stale'), v.add.mock.calls.length]).toEqual([true, 0]);
    // 只剩已經在上課的那張：沒有誰會轉正式
    v.el.querySelectorAll<HTMLInputElement>('[data-testid="batch-invoice"] input')[1]!.click();
    await v.settle();
    expect([v.has('arrivals'), v.previewArrivals.mock.calls.length]).toEqual([false, 3]);
  });

  it('多張：取消勾一張，只問勾著的；金額連續改，停下來才問一次', async () => {
    const v = await mount(BatchPaymentDialogComponent, {
      invoices: [invoice('a', 'active'), invoice('b', 'pending_payment')],
    });
    await v.settle();
    v.el.querySelectorAll<HTMLInputElement>('[data-testid="batch-invoice"] input')[0]!.click();
    await v.settle();
    expect(v.previewArrivals.mock.lastCall![0]).toMatchObject({ invoiceIds: ['b'] });

    v.previewArrivals.mockClear();
    for (const amount of [2, 25, 250]) {
      v.c.update('amount', amount);
      await v.settle(100);
    }
    expect(v.previewArrivals).not.toHaveBeenCalled();
    await v.settle();
    expect(v.previewArrivals).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ amount: 250 }),
    );
  });

  it('作廢重開：清單還沒回來不能送', async () => {
    const v = await mount(
      VoidInvoiceDialogComponent,
      { invoice: invoice('a', 'pending_payment') },
      [NEVER],
    );
    v.c.reason.set('全免');
    await v.settle();
    v.c.setAmount('a-i', 0);
    await v.settle();
    expect(v.previewArrivals).toHaveBeenCalledTimes(1);
    expect(v.button('作廢並重開').disabled).toBe(true);
  });

  it('作廢重開：改成 0 元才問；帶改後的金額與清單，過期留在視窗', async () => {
    const v = await mount(VoidInvoiceDialogComponent, {
      invoice: invoice('a', 'pending_payment'),
    });
    v.c.reason.set('全免');
    await v.settle();
    expect(v.previewArrivals).not.toHaveBeenCalled();
    expect(v.button('作廢並重開').disabled).toBe(false);

    v.c.setAmount('a-i', 0);
    await v.settle();
    const amounts = [{ itemId: 'a-i', amount: 0 }];
    expect(v.previewArrivals).toHaveBeenCalledExactlyOnceWith({
      kind: 'reopen',
      invoiceId: 'a',
      amounts,
    });
    v.button('作廢並重開').click();
    expect(v.voidInvoice.mock.calls[0]![2]).toEqual({
      kind: 'reopen',
      amounts,
      arrivals: { toConfirm: ['s1', 's2'], present: ['s3'], ticked: ['s1', 's2'] },
    });
    await v.settle();
    expect([v.has('arrivals-stale'), v.close.mock.calls.length]).toEqual([true, 0]);
  });
});

describe('繳費前刷卡來上課（#3490）：不是收款也轉正式的提醒', () => {
  it('有要補的才開；讀不到也要開', () => {
    const open = vi.fn();
    const go = (rows: UnpaidArrivals[] | null | undefined) =>
      openArrivalsReminder({ open } as unknown as DialogService, rows);
    go([]);
    go(undefined);
    go([{ ...ROW, toConfirm: [] }]);
    expect(open).not.toHaveBeenCalled();
    go([ROW, { ...ROW, enrollmentId: 'e2', toConfirm: [] }]);
    go(null);
    expect(open.mock.calls.map(([, config]) => config.data)).toEqual([
      { rows: [ROW] },
      { rows: null },
    ]);
  });

  async function reminder(
    rows: UnpaidArrivals[] | null,
    canMark = true,
    eventId: string | null = 'ev',
  ) {
    const list = vi.fn((_q: object) =>
      of({
        data: [
          { id: 'other', eventId: 'wrong' },
          {
            id: 's2',
            eventId,
            className: '英文B',
            sessionDate: '2026-11-24',
            startTime: '19:00',
            endTime: '21:00',
          },
        ],
      }),
    );
    const open = vi.fn((_c: unknown, _config: object) => ({ onClose: of({ takenAt: 'x' }) }));
    await TestBed.configureTestingModule({
      imports: [ArrivalsReminderDialogComponent],
      providers: [
        { provide: SessionsService, useValue: { list } },
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => canMark && p === 'basic_operations' },
        },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        { provide: DynamicDialogConfig, useValue: { data: { rows } } },
      ],
    })
      .overrideComponent(ArrivalsReminderDialogComponent, {
        set: { providers: [{ provide: DialogService, useValue: { open } }] },
      })
      .compileComponents();
    const fixture = TestBed.createComponent(ArrivalsReminderDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const go = () =>
      [...el.querySelectorAll<HTMLButtonElement>('button')].filter((b) =>
        b.textContent!.includes('去點名'),
      );
    return { el, go, list, open, render: () => fixture.detectChanges() };
  }

  it('每堂一顆「去點名」：找到那堂的點名名單開起來，可以補「有來」；存了就標出來', async () => {
    const r = await reminder([ROW]);
    expect(r.el.textContent).toContain('小明（英文B）');
    expect(r.go()).toHaveLength(2);
    r.go()[1]!.click();
    r.render();
    expect(r.list.mock.calls[0]![0]).toMatchObject({
      classId: 'c1',
      from: '2026-11-24',
      to: '2026-11-24',
    });
    expect(r.open.mock.calls[0]![1]).toMatchObject({ data: { eventId: 'ev', canMakeUp: true } });
    expect(r.el.textContent!.match(/點名存好了/g)).toHaveLength(1);
  });

  it('沒有「日常行政」權限：不給按鈕，寫請誰去點；打不開、讀不到都說出來', async () => {
    const no = await reminder([ROW], false);
    expect(no.go()).toHaveLength(0);
    expect(no.el.textContent).toContain('請有「日常行政」權限的人到點名名單點「有來」');

    TestBed.resetTestingModule();
    const broken = await reminder([ROW], true, null);
    broken.go()[1]!.click();
    broken.render();
    expect(broken.open).not.toHaveBeenCalled();
    expect(broken.el.querySelector('[role="alert"]')!.textContent).toContain('打不開 11/24');

    TestBed.resetTestingModule();
    const unread = await reminder(null);
    expect(unread.el.querySelector('[role="alert"]')!.textContent).toContain('讀不到');
  });
});
