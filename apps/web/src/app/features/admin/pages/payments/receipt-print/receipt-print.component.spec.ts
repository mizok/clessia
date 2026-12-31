import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { Subject, of, throwError, type Observable } from 'rxjs';
import { vi } from 'vitest';

import { InvoicesService, type Invoice, type ReceiptInfo } from '@core/invoices.service';
import { ReceiptPrintComponent } from './receipt-print.component';

const pay = (id: string, over: object) => ({
  id,
  kind: 'payment',
  amount: 3000,
  method: 'cash',
  paidAt: '2026-10-03',
  proofPath: null,
  receiptNo: 11,
  note: null,
  recordedBy: null,
  ...over,
});
const INVOICE = {
  id: 'i1',
  invoiceNo: 'INV-2610-012',
  studentName: '王小明',
  issuedAt: '2026-10-01',
  status: 'paid',
  total: 6100,
  netPaid: 6100,
  items: [
    {
      id: 't',
      type: 'tuition',
      amount: 4800,
      note: null,
      className: '國二數學',
      periodMonth: '2026-10-01',
    },
    { id: 'm', type: 'meal', amount: 1600, note: null, periodMonth: '2026-10-01' },
    { id: 'd', type: 'adjustment', amount: -300, note: null, periodMonth: null },
  ],
  payments: [
    pay('p1', { note: '家長來電抱怨' }),
    pay('p2', { amount: 3500, method: 'transfer', paidAt: '2026-10-20', receiptNo: 12 }),
    pay('p3', { kind: 'refund', amount: 400, paidAt: '2026-10-25', receiptNo: 13 }),
  ],
} as unknown as Invoice;
const INFO: ReceiptInfo = {
  header: {
    name: '私立示範短期補習班',
    campusName: '本校',
    address: '示範路 1 號',
    phone: '02-0000-0000',
    licenseNo: '示範字第 0001 號',
    legalNameMissing: false,
  },
  periods: [{ itemId: 't', from: '2026-10-05', to: '2026-10-31' }],
  refundTerms: { text: '1. 第一條\n2. 第二條', paidAt: '2026-10-03' },
};

function fakeWindow() {
  const doc = document.implementation.createHTMLDocument('');
  return {
    document: doc,
    setTimeout: (fn: () => void) => fn(),
    focus: vi.fn(),
    print: vi.fn(),
    close: vi.fn(),
  };
}

async function setup(load: Observable<ReceiptInfo> = of(INFO), win: object | null = fakeWindow()) {
  const add = vi.fn();
  const receipt = vi.fn((_id: string) => load);
  await TestBed.configureTestingModule({
    imports: [ReceiptPrintComponent],
    providers: [
      { provide: InvoicesService, useValue: { receipt } },
      { provide: MessageService, useValue: { add } },
    ],
  }).compileComponents();
  const open = vi.spyOn(window, 'open').mockReturnValue(win as Window | null);
  const fixture = TestBed.createComponent(ReceiptPrintComponent);
  fixture.componentRef.setInput('invoice', INVOICE);
  fixture.detectChanges();
  const text = () =>
    (win as ReturnType<typeof fakeWindow>).document.body.textContent!.replace(/\s+/g, ' ');
  const flush = () => new Promise((r) => setTimeout(r));
  return { cmp: fixture.componentInstance, fixture, add, receipt, open, win, text, flush };
}

describe('收據（#3506）', () => {
  afterEach(() => vi.restoreAllMocks());

  it('印出法規要載明的：立案名稱、班址、立案證號、修業期間、各項目金額、總額、退費規定', async () => {
    const { cmp, receipt, win, text, flush, add } = await setup();
    expect(cmp.print()).toBe(true);
    await flush();
    expect(receipt).toHaveBeenCalledWith('i1');
    expect((win as ReturnType<typeof fakeWindow>).print).toHaveBeenCalledOnce();
    const t = text();
    for (const s of [
      '私立示範短期補習班',
      '本校　示範路 1 號　02-0000-0000',
      '立案證號：示範字第 0001 號',
      '收據編號 12',
      '帳單編號 INV-2610-012',
      '修業期間 2026-10-05 至 2026-10-31',
      '總額 6,100 元',
      '實收合計 6,100 元',
      '退費規定（2026-10-03 收款時適用） 1. 第一條 2. 第二條',
    ]) {
      expect(t.replace(/\s/g, '')).toContain(s.replace(/\s/g, ''));
    }
    const rows = [
      ...(win as ReturnType<typeof fakeWindow>).document.querySelectorAll('tbody tr'),
    ].map((r) => [...r.children].map((c) => c.textContent!.trim()));
    expect(rows).toEqual([
      ['學費', '國二數學 · 10 月（10/5–10/31）', '4,800'],
      ['餐費', '10 月', '1,600'],
      ['折扣', '', '-300'],
      // 分次繳：每筆寫自己的收據號，退費那筆是退費證明的號碼
      ['2026-10-03', '現金', '11', '3,000'],
      ['2026-10-20', '轉帳', '12', '3,500'],
      ['2026-10-25', '現金（退費）', '退費證明 13', '−400'],
    ]);
    expect(add).not.toHaveBeenCalled();
  });

  it('只繳一部分：總額、實收、尚欠各印各的', async () => {
    const { cmp, fixture, text, flush } = await setup();
    fixture.componentRef.setInput('invoice', {
      ...INVOICE,
      status: 'partial',
      netPaid: 2500,
      payments: [pay('p1', { amount: 2500 })],
    });
    fixture.detectChanges();
    expect(cmp.print()).toBe(true);
    await flush();
    const t = text().replace(/\s/g, '');
    expect(t).toContain('總額6,100元');
    expect(t).toContain('實收合計2,500元');
    expect(t).toContain('本張帳單尚欠3,600元');
  });

  // 討論席 12-31：開好帳之後班延期、學費已改到新那期（#3529）
  it('改過期的：說明跟帳單詳情同一句，寫原本那期與班改到哪天開課', async () => {
    const { cmp, fixture, win, flush } = await setup(
      of({ ...INFO, periods: [{ itemId: 't', from: '2026-11-03', to: '2026-11-30' }] }),
    );
    const moved = {
      ...INVOICE.items[0]!,
      periodMonth: '2026-11-01',
      movedFrom: { label: '10 月', opensOn: '2026-11-03' },
    };
    fixture.componentRef.setInput('invoice', { ...INVOICE, items: [moved] });
    fixture.detectChanges();
    cmp.print();
    await flush();
    const cell = (win as ReturnType<typeof fakeWindow>).document.querySelector(
      'tbody tr td:nth-child(2)',
    );
    expect(cell!.textContent!.trim()).toBe(
      '國二數學 · 11 月 · 原 10 月，班改到 11/3 開課（11/3–11/30）',
    );
  });

  it('收款備註是內部的，不印', async () => {
    const { cmp, text, flush } = await setup();
    cmp.print();
    await flush();
    expect(text()).toContain('王小明');
    expect(text()).not.toContain('家長來電抱怨');
  });

  it('沒填的照樣印、那行不出現，提示去哪裡填；一次印好幾張的第二張不再提示', async () => {
    const bare = {
      ...INFO,
      header: {
        ...INFO.header,
        name: '示範補習班',
        address: null,
        licenseNo: null,
        legalNameMissing: true,
      },
    };
    const { cmp, win, text, flush, add } = await setup(of(bare));
    cmp.print();
    await flush();
    expect((win as ReturnType<typeof fakeWindow>).print).toHaveBeenCalledOnce();
    expect(text()).toContain('示範補習班');
    expect(text()).not.toContain('立案證號');
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ summary: '收據上沒有立案名稱、地址、立案證號' }),
    );
    cmp.print(false);
    await flush();
    expect(add).toHaveBeenCalledTimes(1);
  });

  it('只有餐費的帳單：沒有修業期間那行', async () => {
    const { cmp, text, flush } = await setup(of({ ...INFO, periods: [] }));
    cmp.print();
    await flush();
    expect(text()).toContain('總額');
    expect(text()).not.toContain('修業期間');
  });

  it('點的當下就開視窗，讀到才印；視窗被擋回 false、不讀', async () => {
    const load = new Subject<ReceiptInfo>();
    const a = await setup(load);
    a.cmp.print();
    expect(a.open).toHaveBeenCalledOnce();
    expect((a.win as ReturnType<typeof fakeWindow>).print).not.toHaveBeenCalled();
    load.next(INFO);
    await a.flush();
    expect((a.win as ReturnType<typeof fakeWindow>).print).toHaveBeenCalledOnce();

    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    const b = await setup(of(INFO), null);
    expect(b.cmp.print()).toBe(false);
    expect(b.receipt).not.toHaveBeenCalled();
  });

  it('讀失敗、或讀到之前畫面就關了：關掉空視窗、不印，說收款已經記好、從帳單詳情再印', async () => {
    const failed = await setup(throwError(() => ({ status: 500 })));
    failed.cmp.print();
    await failed.flush();
    const w1 = failed.win as ReturnType<typeof fakeWindow>;
    expect(w1.close).toHaveBeenCalledOnce();
    expect(w1.print).not.toHaveBeenCalled();
    expect(failed.add).toHaveBeenCalledWith(expect.objectContaining({ summary: '印不出收據' }));

    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    const load = new Subject<ReceiptInfo>();
    const gone = await setup(load);
    gone.cmp.print();
    gone.fixture.destroy();
    load.next(INFO);
    await gone.flush();
    const w2 = gone.win as ReturnType<typeof fakeWindow>;
    expect(w2.print).not.toHaveBeenCalled();
    expect(w2.close).toHaveBeenCalledOnce();
    expect(gone.add).toHaveBeenCalledWith(expect.objectContaining({ summary: '印不出收據' }));
  });
});
