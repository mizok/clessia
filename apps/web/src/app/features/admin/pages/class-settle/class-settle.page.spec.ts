import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CampusContextService } from '@core/campus-context.service';
import type { ClassSettleRow } from '@core/class-settlements.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { SystemClockService } from '@core/system-clock.service';

import { ArrivalsReminderDialogComponent } from '../payments/unpaid-arrivals/arrivals-reminder-dialog.component';
import { ClassSettlePage } from './class-settle.page';
import { ClassSettleDialogComponent } from './settle-dialog.component';

const row = (over: Partial<ClassSettleRow> = {}): ClassSettleRow => ({
  enrollmentId: 'e1',
  studentId: 's1',
  studentName: '王小明',
  classId: 'c1',
  className: '數學班',
  endDate: '2026-01-15',
  needsDecision: true,
  pending: false,
  packLeft: null,
  invoices: [
    {
      id: 'i1',
      invoiceNo: null,
      months: ['2026-01-01'],
      periodNames: [],
      total: 3000,
      netPaid: 3000,
      feeLeft: 3000,
      waived: 0,
      missed: ['2026-01-20'],
      suspended: [],
      uncounted: false,
      packLeft: 0,
      asked: true,
    },
  ],
  unbilled: [],
  meals: [],
  otherCampus: false,
  ...over,
});
const flush = () => new Promise((r) => setTimeout(r));

describe('班結束後要處理（#3404）', () => {
  const open = vi.fn();
  const add = vi.fn();
  let http: HttpTestingController;

  beforeEach(() => {
    open.mockReset().mockReturnValue({ onClose: of(undefined) });
    add.mockReset();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: MessageService, useValue: { add } },
        { provide: ReferenceDataService, useValue: { campusesLoaded: signal(true) } },
        { provide: CampusContextService, useValue: { use: () => ({ id: signal('k1') }) } },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-01-16') } },
      ],
    }).overrideComponent(ClassSettlePage, {
      set: { providers: [{ provide: DialogService, useValue: { open } }] },
    });
    http = TestBed.inject(HttpTestingController);
  });

  const show = async (rows: ClassSettleRow[], classId?: string, settled: unknown[] = []) => {
    const f = TestBed.createComponent(ClassSettlePage);
    f.componentRef.setInput('page', RoutesCatalog.ADMIN_CLASS_SETTLE);
    if (classId) f.componentRef.setInput('classId', classId);
    f.detectChanges();
    const query = classId ? `classId=${classId}` : 'campusId=k1';
    http
      .expectOne((r) => r.urlWithParams.endsWith(`/api/class-settlements?${query}`))
      .flush({ data: rows });
    http.expectOne((r) => r.urlWithParams.endsWith(`/settled?${query}`)).flush({ data: settled });
    await flush();
    f.detectChanges();
    const el = f.nativeElement as HTMLElement;
    const button = (text: string) =>
      [...el.querySelectorAll('button, a')].find((b) => b.textContent?.trim() === text) as
        HTMLElement | undefined;
    return { f, el, button };
  };

  it('照班分，寫上完的日子與原因；按「決定」開視窗，關掉重讀', async () => {
    const { el, button } = await show([row()]);
    expect(el.querySelector('h2')?.textContent).toContain('還有 1 位要處理');
    expect(el.querySelector('h3')?.textContent).toContain('數學班');
    expect(el.textContent).toContain('1/15 上完');
    expect(el.textContent).toContain('有 1 堂沒上到（1/20）');
    expect(button('取消報名')).toBeUndefined();
    button('決定')!.click();
    expect(open).toHaveBeenCalledWith(
      ClassSettleDialogComponent,
      expect.objectContaining({ data: { enrollmentId: 'e1' } }),
    );
    http.expectOne((r) => r.urlWithParams.endsWith('/api/class-settlements?campusId=k1'));
  });

  it('指定班的不看頂欄分校；結束日當天只列餐，寫隔天起才能決定', async () => {
    const meals = [{ date: '2026-01-19', amount: 100, invoiceId: 'i1', campusNames: [] }];
    const { el, button } = await show(
      [row({ endDate: '2026-01-16', needsDecision: false, invoices: [], meals })],
      'c1',
    );
    expect(el.textContent).toContain('1/16 上完，1/17 起在這裡決定');
    expect(button('決定')).toBeUndefined();
    expect(button('打開帳單退餐費')!.getAttribute('href')).toBe('/admin/payments?invoice=i1');
    expect(button('看全部的班')).toBeDefined();
  });

  it('有別校帳單的不能按；只差繳費的連到帳單、不算進人數', async () => {
    const owing = row({
      enrollmentId: 'e2',
      needsDecision: false,
      invoices: [{ ...row().invoices[0]!, netPaid: 0, missed: [], asked: false }],
    });
    const { el, button } = await show([row({ otherCampus: true }), owing]);
    expect(el.textContent).toContain('有另一校的帳單，請總管理者處理');
    expect(button('決定')).toBeUndefined();
    expect(button('看帳單')!.getAttribute('href')).toBe('/admin/payments?invoice=i1');
    expect(el.querySelector('h2')?.textContent).toContain('還有 1 位要處理');
  });

  it('一直沒繳的：先問會動到什麼，今天有餐要選，確認才取消', async () => {
    open.mockReturnValue({ onClose: of({ choice: 'cancel' }) });
    const { button } = await show([row({ pending: true })]);
    button('取消報名')!.click();
    http
      .expectOne((r) => r.url.endsWith('/api/enrollments/e1/removal'))
      .flush({
        data: {
          blocked: null,
          invoices: [{ id: 'i1', invoiceNo: 'A-1', action: 'void', amount: 3000 }],
          lastClassWithCard: false,
          meals: [
            { date: '2026-01-16', today: true, unitPrice: 100, invoiceId: null, campusNames: [] },
          ],
        },
      });
    const { data } = open.mock.calls[0]![1] as { data: { message: string; choice: object } };
    expect(data.message).toContain('確定要取消「王小明」在數學班的報名？');
    expect(data.message).toContain('帳單 A-1（3,000 元）會整張作廢。');
    expect(data.choice).toBeDefined();
    const req = http.expectOne((r) => r.url.endsWith('/api/class-settlements/e1/cancel'));
    expect(req.request.body).toEqual({ cancelTodayMeal: true });
    req.flush({ ok: true });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '已取消報名' }));
  });

  it('一直沒繳、但上過課還沒開帳的：只能決定，不給取消報名', async () => {
    const unbilled = [{ periodMonth: '2026-01-01', billingPeriodId: null, periodName: null }];
    const { el, button } = await show([row({ pending: true, invoices: [], unbilled })]);
    expect(el.textContent).toContain('報名後一直沒繳');
    expect(el.textContent).not.toContain('可以取消報名');
    expect(button('取消報名')).toBeUndefined();
    expect(button('決定')).toBeDefined();
  });

  it('不能取消的只寫原因，不送', async () => {
    open.mockReturnValue({ onClose: of(true) });
    const { button } = await show([row({ pending: true })]);
    button('取消報名')!.click();
    http
      .expectOne((r) => r.url.endsWith('/removal'))
      .flush({
        data: { blocked: { code: 'PAID', message: '已經繳過錢' }, invoices: [], meals: [] },
      });
    http.expectNone((r) => r.url.endsWith('/cancel'));
  });

  it('已處理的收在下面，按「改決定」開同一個視窗', async () => {
    const { el, button } = await show([], undefined, [
      {
        enrollmentId: 'e9',
        studentName: '李小華',
        className: '英文班',
        endDate: '2026-01-10',
        waived: 1000,
      },
    ]);
    expect(el.querySelector('[data-testid="settle-empty"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="settle-done"]')?.textContent).toContain(
      '退或少收 1,000 元',
    );
    button('改決定')!.click();
    expect(open.mock.calls[0]![1]).toMatchObject({ data: { enrollmentId: 'e9' } });
  });
});

describe('決定視窗（#3404）', () => {
  const close = vi.fn();
  const open = vi.fn();
  let http: HttpTestingController;
  const form = { ...row(), settledAt: null, invoices: [{ ...row().invoices[0]!, previous: null }] };

  beforeEach(() => {
    close.mockReset();
    open.mockReset();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DialogService, useValue: { open } },
        { provide: DynamicDialogConfig, useValue: { data: { enrollmentId: 'e1' } } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });
  const show = (data: object = form) => {
    const f = TestBed.createComponent(ClassSettleDialogComponent);
    f.detectChanges();
    http.expectOne((r) => r.url.endsWith('/api/class-settlements/e1')).flush({ data });
    f.detectChanges();
    const el = f.nativeElement as HTMLElement;
    const type = async (sel: string, value: string) => {
      await f.whenStable();
      const box = el.querySelector(sel) as HTMLInputElement;
      box.value = value;
      box.dispatchEvent(new Event('input'));
      f.detectChanges();
    };
    const pick = (value: string) => {
      const radio = el.querySelector(`input[value="${value}"]`) as HTMLInputElement;
      radio.checked = true;
      radio.dispatchEvent(new Event('change'));
      f.detectChanges();
    };
    const save = () =>
      [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === '存好')!;
    return { f, el, type, pick, save };
  };

  it('填好才能存；送出畫面上看到的金額與原因', async () => {
    const { el, type, pick, save } = show();
    expect(save().disabled).toBe(true);
    pick('waive');
    await type('[data-testid="settle-amount-i1"]', '1000');
    await type('#settle-note', '提早結束');
    expect(el.querySelector('[data-testid="settle-foot"]')?.textContent).toContain('要退 1,000 元');
    save().click();
    const req = http.expectOne((r) => r.method === 'POST');
    expect(req.request.body).toEqual({
      settledAt: null,
      invoices: [{ id: 'i1', waive: 1000, total: 3000, netPaid: 3000 }],
      unbilled: [],
      note: '提早結束',
    });
    req.flush({ ok: true, arrivalsToMark: [] });
    expect(close).toHaveBeenCalledWith(expect.stringContaining('王小明・數學班'));
    expect(open).not.toHaveBeenCalled();
  });

  it('存好讓別班轉正式、繳費前有刷卡：列出要補「有來」的堂；讀不到也要說（#3490）', async () => {
    const other = {
      enrollmentId: 'e2',
      classId: 'c2',
      studentName: '王小明',
      className: '英文班',
      toConfirm: [{ sessionId: 'x1', date: '2026-01-12', startTime: '18:00' }],
      present: [],
      absent: [],
      unmarked: [],
    };
    for (const [arrivalsToMark, rows] of [
      [[other], [other]],
      [null, null],
    ] as const) {
      const { type, pick, save } = show();
      pick('full');
      await type('#settle-note', '照收');
      save().click();
      http.expectOne((r) => r.method === 'POST').flush({ ok: true, arrivalsToMark });
      expect(open).toHaveBeenLastCalledWith(
        ArrivalsReminderDialogComponent,
        expect.objectContaining({ data: { rows } }),
      );
    }
    expect(open).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('同一張還有餐沒退：先寫退餐費，不擋', () => {
    const { el } = show({
      ...form,
      meals: [
        { date: '2026-01-19', amount: 100, invoiceId: 'i1', campusNames: [] },
        { date: '2026-01-21', amount: 100, invoiceId: 'other', campusNames: [] },
      ],
    });
    const notes = el.querySelectorAll('[data-testid="settle-meals"]');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.textContent).toContain('先退餐費，再決定');
    expect(notes[0]!.querySelector('a')!.getAttribute('href')).toBe('/admin/payments?invoice=i1');
  });

  it('409：寫沒存成、重讀新的數字，選的留著', async () => {
    const { f, el, type, pick, save } = show();
    pick('full');
    await type('#settle-note', '照收');
    save().click();
    http
      .expectOne((r) => r.method === 'POST')
      .flush({ error: '資料剛剛變了' }, { status: 409, statusText: 'Conflict' });
    http
      .expectOne((r) => r.method === 'GET')
      .flush({ data: { ...form, invoices: [{ ...form.invoices[0]!, netPaid: 0 }] } });
    f.detectChanges();
    expect(el.textContent).toContain('資料剛剛變了');
    expect(el.textContent).toContain('還沒繳 3,000 元');
    expect((el.querySelector('input[value="full"]') as HTMLInputElement).checked).toBe(true);
    expect(close).not.toHaveBeenCalled();
  });
});
