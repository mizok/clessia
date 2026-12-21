import { ComponentFixture, TestBed } from '@angular/core/testing';

import type { Invoice, PaymentRecord } from '@core/invoices.service';

import { InvoiceActionsComponent } from './invoice-actions.component';

const payment: PaymentRecord = {
  id: 'p1',
  kind: 'payment',
  amount: 1000,
  method: 'cash',
  paidAt: '2026-08-10',
  proofPath: null,
  receiptNo: 12,
  note: null,
  recordedBy: 'u1',
};

const invoice = (overrides: Partial<Invoice> = {}): Invoice => ({
  id: 'i1',
  orgId: 'o1',
  studentId: 's1',
  invoiceNo: null,
  studentName: '王小明',
  studentGrade: null,
  issuedAt: '2026-08-01',
  dueDate: '2026-08-15',
  note: null,
  status: 'unpaid',
  total: 3000,
  netPaid: 0,
  voidedAt: null,
  voidedBy: null,
  voidReason: null,
  items: [],
  payments: [],
  createdAt: '',
  updatedAt: '',
  ...overrides,
});

describe('InvoiceActionsComponent', () => {
  let fixture: ComponentFixture<InvoiceActionsComponent>;
  let host: HTMLElement;

  const setup = async (inv: Invoice) => {
    await TestBed.configureTestingModule({
      imports: [InvoiceActionsComponent],
    }).compileComponents();
    fixture = TestBed.createComponent(InvoiceActionsComponent);
    fixture.componentRef.setInput('invoice', inv);
    fixture.detectChanges();
    host = fixture.nativeElement as HTMLElement;
  };
  const labels = () =>
    Array.from(host.querySelectorAll('button')).map((b) => b.textContent?.trim());

  it('未繳清：詳情＋收款，沒有收據（「提醒」在 #1625 拿掉）', async () => {
    await setup(invoice());
    expect(labels()).toEqual(['詳情', '收款']);
  });

  it('繳清：詳情＋收據', async () => {
    await setup(invoice({ status: 'paid', netPaid: 3000, payments: [payment] }));
    expect(labels()).toEqual(['詳情', '收據']);
  });

  it('部分繳：詳情、收款、收據都在', async () => {
    await setup(invoice({ status: 'partial', netPaid: 1000, payments: [payment] }));
    expect(labels()).toEqual(['詳情', '收款', '收據']);
  });

  it('非精簡版沒有 ⋯：詳情手機也照留（只有精簡版才收進 ⋯，#3156）', async () => {
    await setup(invoice());
    const detail = host.querySelector('[data-testid="invoice-detail"]')!;
    expect(detail.className.split(' ')).not.toContain('max-[640.02px]:hidden');
  });

  it('作廢：只剩詳情（看得到作廢原因、列印還在）', async () => {
    await setup(invoice({ status: 'void', payments: [payment] }));
    expect(labels()).toEqual(['詳情']);
  });

  it('每顆鈕的 aria-label 帶學生名（列表上有很多顆「收款」，要分得出是誰的）', async () => {
    await setup(invoice());
    const names = Array.from(host.querySelectorAll('button')).map((b) =>
      b.getAttribute('aria-label'),
    );
    expect(names).toEqual(['詳情：王小明 的帳單', '記錄 王小明 的收款']);
  });

  it('收款、收據各發自己的事件', async () => {
    await setup(invoice({ status: 'partial', netPaid: 1000, payments: [payment] }));
    const events: string[] = [];
    fixture.componentInstance.collect.subscribe(() => events.push('collect'));
    fixture.componentInstance.receipt.subscribe(() => events.push('receipt'));

    for (const b of Array.from(host.querySelectorAll('button')).slice(1)) b.click();

    expect(events).toEqual(['collect', 'receipt']);
  });

  it('詳情發 detail 事件（含已作廢的單）', async () => {
    await setup(invoice({ status: 'void', payments: [payment] }));
    const events: string[] = [];
    fixture.componentInstance.detail.subscribe(() => events.push('detail'));
    host.querySelector<HTMLButtonElement>('[data-testid="invoice-detail"]')!.click();
    expect(events).toEqual(['detail']);
  });

  it('鈕高 ≥44px（A27 的 class 版）', async () => {
    await setup(invoice());
    for (const b of Array.from(host.querySelectorAll('button'))) {
      expect(b.className).toContain('h-11');
    }
  });

  describe('compact（A6 帳單章的列）：一顆主要鈕＋「⋯」', () => {
    const setupCompact = async (inv: Invoice) => {
      await TestBed.configureTestingModule({
        imports: [InvoiceActionsComponent],
      }).compileComponents();
      fixture = TestBed.createComponent(InvoiceActionsComponent);
      fixture.componentRef.setInput('invoice', inv);
      fixture.componentRef.setInput('compact', true);
      fixture.detectChanges();
      host = fixture.nativeElement as HTMLElement;
    };
    /**
     * 手機減法（#3156）靠 640 斷點的 class 藏（jsdom 沒有 media query）：
     * 桌機看得到＝沒有 min-[640.02px]:hidden，手機看得到＝沒有 max-[640.02px]:hidden
     */
    const MOBILE_HIDDEN = 'max-[640.02px]:hidden';
    const DESKTOP_HIDDEN = 'min-[640.02px]:hidden';
    const shown = (hidden: string) =>
      Array.from(host.querySelectorAll('button'))
        .filter((b) => !b.className.split(' ').includes(hidden))
        .map((b) => b.textContent?.trim() || b.getAttribute('aria-label'));
    const items = () =>
      (
        fixture.componentInstance as unknown as {
          overflowItems: () => { label: string; styleClass?: string; command: () => void }[];
        }
      ).overflowItems();
    const menu = (hidden: string) =>
      items()
        .filter((i) => i.styleClass !== hidden)
        .map((i) => i.label);

    it('未繳清・桌機：詳情、收款攤在列上，沒有 ⋯', async () => {
      await setupCompact(invoice());
      expect(shown(DESKTOP_HIDDEN)).toEqual(['詳情', '收款']);
      expect(menu(DESKTOP_HIDDEN)).toEqual([]);
    });

    it('未繳清・手機：列上只有收款＋⋯，詳情收進 ⋯（#3156）', async () => {
      await setupCompact(invoice());
      expect(shown(MOBILE_HIDDEN)).toEqual(['收款', '更多：王小明 的帳單動作']);
      expect(menu(MOBILE_HIDDEN)).toEqual(['詳情']);
      const events: string[] = [];
      fixture.componentInstance.detail.subscribe(() => events.push('detail'));
      items()
        .find((i) => i.label === '詳情')!
        .command();
      expect(events).toEqual(['detail']);
    });

    it('部分繳・桌機：收款為主，收據在 ⋯；選單項目發自己的事件', async () => {
      await setupCompact(invoice({ status: 'partial', netPaid: 1000, payments: [payment] }));
      expect(shown(DESKTOP_HIDDEN)).toEqual(['詳情', '收款', '更多：王小明 的帳單動作']);
      expect(menu(DESKTOP_HIDDEN)).toEqual(['收據']);
      const events: string[] = [];
      fixture.componentInstance.receipt.subscribe(() => events.push('receipt'));
      items()
        .find((i) => i.label === '收據')!
        .command();
      expect(events).toEqual(['receipt']);
    });

    it('部分繳・手機：收據砍（要印），⋯ 只有詳情', async () => {
      await setupCompact(invoice({ status: 'partial', netPaid: 1000, payments: [payment] }));
      expect(shown(MOBILE_HIDDEN)).toEqual(['收款', '更多：王小明 的帳單動作']);
      expect(menu(MOBILE_HIDDEN)).toEqual(['詳情']);
    });

    it('繳清・桌機：只有「收據」一顆，沒有 ⋯', async () => {
      await setupCompact(invoice({ status: 'paid', netPaid: 3000, payments: [payment] }));
      expect(shown(DESKTOP_HIDDEN)).toEqual(['詳情', '收據']);
    });

    it('繳清・手機：收據砍，列上只剩 ⋯（裡面是詳情）', async () => {
      await setupCompact(invoice({ status: 'paid', netPaid: 3000, payments: [payment] }));
      expect(shown(MOBILE_HIDDEN)).toEqual(['更多：王小明 的帳單動作']);
      expect(menu(MOBILE_HIDDEN)).toEqual(['詳情']);
    });
  });
});
