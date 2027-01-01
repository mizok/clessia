import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { BehaviorSubject, Subject, of, throwError, type Observable } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { CampusContextService } from '@core/campus-context.service';
import { InvoicesService, type RefundLog, type RefundLogRow } from '@core/invoices.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SystemClockService } from '@core/system-clock.service';

import { RefundLogPage, shiftMonth } from './refund-log.page';

const row = (p: Partial<RefundLogRow>): RefundLogRow => ({
  paymentId: 'p1',
  invoiceId: 'i1',
  date: '2026-12-09',
  studentName: '吳柏翰',
  classLabel: '國一數學 A 班',
  amount: 2400,
  method: 'cash',
  reason: '退多繳的',
  detail: ['停課 12/9：2,400 元'],
  receiptNo: 13,
  handlerName: '王志明',
  status: 'normal',
  canReprint: true,
  ...p,
});

const LOG: RefundLog = {
  data: [
    row({}),
    row({
      paymentId: 'p2',
      studentName: '李承恩',
      amount: 2250,
      method: 'transfer',
      reason: '有幾堂不收',
      detail: ['12/3、12/5、12/8 的課不收：2,250 元'],
      status: 'revoked_paid',
    }),
    row({
      paymentId: null,
      studentName: '黃子晴',
      amount: 1200,
      method: null,
      reason: '退教材或餐費',
      detail: ['退講義：1,200 元'],
      status: 'revoked_unpaid',
      canReprint: false,
    }),
    row({
      paymentId: 'p4',
      studentName: '許家豪',
      classLabel: '試聽費',
      amount: 500,
      reason: '收錯了，全退',
      detail: [],
      receiptNo: 11,
    }),
  ],
  summary: { total: 5150, count: 3 },
};

function setup(
  opts: {
    log?: RefundLog;
    month?: string;
    campus?: string | null;
    respond?: (call: number, month: string) => Observable<RefundLog>;
  } = {},
) {
  let calls = 0;
  const refundLog = vi.fn((month: string) =>
    opts.respond ? opts.respond(calls++, month) : of(opts.log ?? LOG),
  );
  const useCampus = vi.fn(() => ({ id: signal(opts.campus === undefined ? null : opts.campus) }));
  const navigate = vi.fn(() => Promise.resolve(true));
  const query = new BehaviorSubject(convertToParamMap(opts.month ? { month: opts.month } : {}));
  TestBed.configureTestingModule({
    imports: [RefundLogPage],
    providers: [
      provideRouter([]),
      { provide: InvoicesService, useValue: { refundLog, refundLogCsv: vi.fn() } },
      {
        provide: CampusContextService,
        useValue: {
          // 只給 use()：頁面讀全域 id 而沒接 use() 時這裡會炸（直接開這頁會停在骨架）
          use: useCampus,
          name: signal(opts.campus ? '景美分校' : null),
        },
      },
      { provide: ReferenceDataService, useValue: { campusesLoaded: signal(true) } },
      { provide: SystemClockService, useValue: { todayTaipei: signal('2026-12-30') } },
      { provide: OverlayContainerService, useValue: { getContainer: () => null } },
      { provide: MessageService, useValue: { add: vi.fn() } },
      {
        provide: ActivatedRoute,
        useValue: { queryParamMap: query, snapshot: { queryParamMap: query.value } },
      },
    ],
  });
  TestBed.overrideComponent(RefundLogPage, {
    set: { providers: [{ provide: DialogService, useValue: { open: vi.fn() } }] },
  });
  vi.spyOn(TestBed.inject(Router), 'navigate').mockImplementation(navigate);
  const fixture = TestBed.createComponent(RefundLogPage);
  fixture.detectChanges();
  TestBed.tick();
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  return { fixture, el, refundLog, navigate, query, useCampus };
}

const text = (e: Element | null | undefined) => (e?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('退費紀錄頁（#3560）', () => {
  it('讀這個月、帶頂欄分校；色面寫筆數與合計，錢沒給就撤回的另外說不算', () => {
    const { el, refundLog, useCampus } = setup({ campus: 'c-jm' });
    expect(useCampus).toHaveBeenCalledTimes(1);
    expect(refundLog).toHaveBeenCalledWith('2026-12', 'c-jm');
    expect(text(el.querySelector('[data-testid="refund-log-summary"]'))).toBe(
      '12 月退出去 3 筆，合計 5,150 元。 錢沒給就撤回的 1 筆不算進去。',
    );
    expect(text(el.querySelector('[data-testid="refund-log-month"]'))).toBe('2026 年 12 月');
  });

  it('桌機表：原因兩行；錢已給又撤回寫「家長要再繳」、能補印；錢沒給的刪除線、方式「—」、不能補印；沒有班寫項目', () => {
    const { el } = setup();
    const rows = [...el.querySelectorAll('[data-testid="refund-log-row"]')];
    expect(rows).toHaveLength(4);
    const cells = (r: Element) => [...r.querySelectorAll('td')].map(text);

    expect(cells(rows[0]!)).toEqual([
      '12/9',
      '吳柏翰',
      '國一數學 A 班',
      '2,400',
      '現金',
      '退多繳的 停課 12/9：2,400 元',
      '第 13 號',
      '王志明',
      '補印',
    ]);
    expect(text(rows[1]!.querySelector('[data-testid="refund-log-status"]'))).toBe(
      '已撤回，錢已給，家長要再繳',
    );
    expect(rows[1]!.querySelector('[data-testid="refund-log-reprint"]')).not.toBeNull();

    const unpaid = rows[2]!;
    expect(text(unpaid.querySelector('[data-testid="refund-log-status"]'))).toBe('已撤回，錢沒給');
    expect(unpaid.querySelector('td:nth-child(4) span')!.classList).toContain('line-through');
    expect(cells(unpaid)[4]).toBe('—');
    expect(unpaid.querySelector('[data-testid="refund-log-reprint"]')).toBeNull();

    expect(cells(rows[3]!)[2]).toBe('試聽費');
    expect(rows[3]!.querySelectorAll('[data-testid="refund-log-detail"]')).toHaveLength(0);
  });

  it('沒有資料：寫哪個月、哪間分校沒有退出去的錢，匯出不能按', () => {
    const { el } = setup({ log: { data: [], summary: { total: 0, count: 0 } }, campus: 'c-jm' });
    expect(text(el.querySelector('[data-testid="refund-log-empty"]'))).toBe(
      '12 月景美分校沒有退出去的錢。 只減帳單、還沒退的不會出現在這裡。換個月份或分校看看。',
    );
    expect(el.querySelector<HTMLButtonElement>('[data-testid="refund-log-export"]')!.disabled).toBe(
      true,
    );
  });

  it('月份在網址：往前翻寫 ?month=，這個月不能往後翻；網址帶的月份照讀', () => {
    const { el, navigate } = setup();
    expect(el.querySelector<HTMLButtonElement>('[data-testid="refund-log-next"]')!.disabled).toBe(
      true,
    );
    el.querySelector<HTMLButtonElement>('[data-testid="refund-log-prev"]')!.click();
    expect(navigate).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ queryParams: { month: '2026-11' }, replaceUrl: true }),
    );
    TestBed.resetTestingModule();
    const again = setup({ month: '2026-10' });
    expect(again.refundLog).toHaveBeenCalledWith('2026-10', undefined);
    expect(
      again.el.querySelector<HTMLButtonElement>('[data-testid="refund-log-next"]')!.disabled,
    ).toBe(false);
  });

  // 二讀 12-30：讀失敗不能讓整頁再也不讀
  it('第一次讀失敗：出〔重試〕，按了重讀、讀到就出表格', () => {
    const { fixture, el, refundLog } = setup({
      respond: (n) => (n === 0 ? throwError(() => new Error('boom')) : of(LOG)),
    });
    expect(el.querySelector('app-load-failed')).not.toBeNull();
    expect(el.querySelector('[data-testid="refund-log-summary"]')).toBeNull();
    el.querySelector<HTMLButtonElement>('app-load-failed button')!.click();
    fixture.detectChanges();
    expect(refundLog).toHaveBeenCalledTimes(2);
    expect(el.querySelector('app-load-failed')).toBeNull();
    expect(el.querySelectorAll('[data-testid="refund-log-row"]')).toHaveLength(4);
    expect(text(el.querySelector('[data-testid="refund-log-summary"]'))).toContain(
      '12 月退出去 3 筆，合計 5,150 元。',
    );
  });

  // 二讀 12-30：舊金額不能掛在新月份下面
  it('換月還沒讀回來：不出現上個月的筆數、金額與表格；讀失敗也不會冒出來', () => {
    const pending = new Subject<RefundLog>();
    const { fixture, el, query } = setup({
      respond: (n) => (n === 0 ? of(LOG) : pending),
    });
    expect(el.querySelectorAll('[data-testid="refund-log-row"]')).toHaveLength(4);
    query.next(convertToParamMap({ month: '2026-11' }));
    TestBed.tick();
    fixture.detectChanges();
    expect(text(el.querySelector('[data-testid="refund-log-month"]'))).toBe('2026 年 11 月');
    expect(el.querySelector('[data-testid="refund-log-summary"]')).toBeNull();
    expect(el.querySelectorAll('[data-testid="refund-log-row"]')).toHaveLength(0);
    expect(el.textContent).not.toContain('5,150');
    pending.error(new Error('boom'));
    fixture.detectChanges();
    expect(el.querySelector('app-load-failed')).not.toBeNull();
    expect(el.querySelector('[data-testid="refund-log-summary"]')).toBeNull();
    expect(el.textContent).not.toContain('5,150');
  });

  it('shiftMonth 跨年', () => {
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
  });
});
