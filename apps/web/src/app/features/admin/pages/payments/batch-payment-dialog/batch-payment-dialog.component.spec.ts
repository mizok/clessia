import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { InvoicesService, type Invoice } from '@core/invoices.service';
import { SystemClockService } from '@core/system-clock.service';
import { BatchPaymentDialogComponent } from './batch-payment-dialog.component';
import { ReceiptPrintComponent } from '../receipt-print/receipt-print.component';

/**
 * #2651 N-9：同一位學生的幾張一次收。勾哪幾張、金額預設勾選的尚欠合計、依到期日先後沖；
 * 收完的結果畫面寫每張收了多少、各張收據一次印。
 */
const inv = (id: string, dueDate: string, total: number, netPaid = 0, month?: string): Invoice =>
  ({
    id,
    studentId: 's-1',
    studentName: '張宇軒',
    dueDate,
    status: netPaid > 0 ? 'partial' : 'unpaid',
    total,
    netPaid,
    issuedAt: '2026-06-01',
    items: [
      {
        id: `${id}-i`,
        type: 'tuition',
        amount: total,
        periodMonth: month ?? null,
        note: month ? null : '展示用',
      },
    ],
    payments: [],
  }) as unknown as Invoice;

// 故意不照到期日給：畫面要自己排
// 開立日也最晚：收款日早於開立日要跟最晚開的那張比（#3368）
const LATE: Invoice = {
  ...inv('c', '2026-09-01', 3000, 0, '2026-09-01'),
  issuedAt: '2026-08-20',
};
const FIRST = inv('a', '2026-07-01', 3000, 1000, '2026-07-01');
const SECOND = inv('b', '2026-08-01', 3000, 0, '2026-08-01');

async function mount(batch = vi.fn(), answer: unknown = true) {
  const open = vi.fn().mockReturnValue({ onClose: of(answer) });
  const add = vi.fn();
  const close = vi.fn();
  await TestBed.configureTestingModule({
    imports: [BatchPaymentDialogComponent],
    providers: [
      { provide: InvoicesService, useValue: { recordPaymentsBatch: batch } },
      { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
      { provide: MessageService, useValue: { add } },
      { provide: DynamicDialogRef, useValue: { close } },
      { provide: DynamicDialogConfig, useValue: { data: { invoices: [LATE, FIRST, SECOND] } } },
    ],
  })
    .overrideComponent(BatchPaymentDialogComponent, {
      set: { providers: [{ provide: DialogService, useValue: { open } }] },
    })
    .compileComponents();
  const fixture = TestBed.createComponent(BatchPaymentDialogComponent);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const render = () => fixture.detectChanges();
  const boxes = () => [...el.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const button = (label: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
  const c = fixture.componentInstance as unknown as {
    form: () => { amount: number };
    update(k: string, v: unknown): void;
    save(): void;
  };
  return { el, render, boxes, button, c, add, close, batch, open };
}

describe('BatchPaymentDialogComponent（#2651 N-9）', () => {
  it('#3368：收款日早於勾選裡最晚的開立日 → 先出確認框，回去改就不送', async () => {
    const { c, open, batch } = await mount(vi.fn(), false);
    c.update('paidAt', new Date(2026, 7, 1));
    c.save();
    expect(open.mock.calls[0]![1].data.message).toBe('收款日 8/1 早於開立日 8/20，確定？');
    expect(batch).not.toHaveBeenCalled();
  });

  it('列出每張（依到期日排、寫期別與尚欠）、預設全勾、金額預設尚欠合計、寫明怎麼沖', async () => {
    const { el, boxes, c } = await mount();
    const rows = [...el.querySelectorAll('[data-testid="batch-invoice"]')].map((r) =>
      [...r.querySelectorAll('span')].map((s) => s.textContent!.trim()).join(' '),
    );
    expect(rows).toEqual([
      '7 月學費 尚欠 2,000 元',
      '8 月學費 尚欠 3,000 元',
      '9 月學費 尚欠 3,000 元',
    ]);
    expect(boxes().every((b) => b.checked)).toBe(true);
    expect(c.form().amount).toBe(8000);
    expect(el.textContent).toContain('依到期日先後沖：早到期的先繳清，最後一張可能只繳一部分。');
  });

  it('取消勾選一張：金額跟著變成剩下的合計；全部取消：送出鈕停用', async () => {
    const { boxes, render, c, button } = await mount();
    boxes()[2]!.click();
    render();
    expect(c.form().amount).toBe(5000);
    boxes()[0]!.click();
    boxes()[1]!.click();
    render();
    expect(button('記錄收款')!.hasAttribute('disabled')).toBe(true);
  });

  it('金額超過勾選的尚欠合計：欄位下寫最多收多少，不送出', async () => {
    const { el, render, c, batch } = await mount();
    c.update('amount', 9000);
    c.save();
    render();
    expect(el.querySelector('[data-testid="batch-amount-error"]')?.textContent?.trim()).toBe(
      '這幾張一共尚欠 8,000 元，最多收 8,000 元',
    );
    expect(batch).not.toHaveBeenCalled();
  });

  it('送出：只送勾選的、依到期日排；結果畫面寫共收多少與每張收了多少，關窗回 true 讓列表重抓', async () => {
    const batch = vi.fn().mockReturnValue(
      of({
        data: [
          { ...FIRST, netPaid: 3000, status: 'paid' },
          { ...SECOND, netPaid: 3000, status: 'paid' },
        ],
        allocations: [
          { invoiceId: 'a', amount: 2000, paymentId: 'p1' },
          { invoiceId: 'b', amount: 3000, paymentId: 'p2' },
        ],
      }),
    );
    const { el, boxes, render, c, button, close } = await mount(batch);
    boxes()[2]!.click();
    render();
    c.save();
    render();
    // #3220：焦點放到關閉鈕，Esc 才收得到
    TestBed.tick();
    expect(document.activeElement).toBe(el.querySelector('.dialog-header-inline__close'));
    expect(batch).toHaveBeenCalledWith(
      // 收款日期預設＝台北今天，不是瀏覽器本地日（#2735 前置）
      expect.objectContaining({
        invoiceIds: ['a', 'b'],
        amount: 5000,
        method: 'cash',
        paidAt: '2026-12-01',
      }),
    );
    expect(el.querySelector('h2')?.textContent).toContain('已收 5,000 元');
    const lines = [...el.querySelectorAll('[data-testid="batch-result"] li')].map((l) =>
      l.textContent!.replace(/\s+/g, ' ').trim(),
    );
    expect(lines).toEqual(['7 月學費 收 2,000 元 · 繳清', '8 月學費 收 3,000 元 · 繳清']);
    expect(el.querySelectorAll('app-receipt-print')).toHaveLength(2);
    expect(footAt(el, 390)).toEqual(['完成']);
    expect(footAt(el, 700)).toEqual(['列印收據', '完成']);
    expect(footAt(el, 1280)).toEqual(['完成', '列印收據']);
    button('完成')!.click();
    expect(close).toHaveBeenCalledWith(true);
  });

  it('勾 3 張收完：〔列印收據〕印 3 份、一張一份、各自的收據號；被瀏覽器擋就停下來提示', async () => {
    const paid = (i: Invoice, receiptNo: number) =>
      ({
        ...i,
        netPaid: i.total,
        status: 'paid',
        payments: [
          {
            id: `p-${i.id}`,
            kind: 'payment',
            method: 'cash',
            amount: i.total - i.netPaid,
            paidAt: '2026-10-21',
            note: null,
            receiptNo,
          },
        ],
      }) as unknown as Invoice;
    const batch = vi.fn().mockReturnValue(
      of({
        data: [paid(FIRST, 101), paid(SECOND, 102), paid(LATE, 103)],
        allocations: [
          { invoiceId: 'a', amount: 2000, paymentId: 'p-a' },
          { invoiceId: 'b', amount: 3000, paymentId: 'p-b' },
          { invoiceId: 'c', amount: 3000, paymentId: 'p-c' },
        ],
      }),
    );
    const { render, c, button, add } = await mount(batch);
    c.save();
    render();
    // 收據開新視窗印：替身記下每次印的是哪一份（那份的收據號）
    const printed = { calls: [] as number[], remind: [] as unknown[], allow: true };
    const spy = vi.spyOn(ReceiptPrintComponent.prototype, 'print').mockImplementation(function (
      this: ReceiptPrintComponent,
      remind?: boolean,
    ) {
      printed.remind.push(remind);
      printed.calls.push((this as unknown as { receiptNo: () => number }).receiptNo());
      return printed.allow;
    });
    button('列印收據')!.click();
    expect(printed.calls).toEqual([101, 102, 103]);
    // 分校資料沒填的提示只要一次（#3506）
    expect(printed.remind).toEqual([true, false, false]);
    expect(add).not.toHaveBeenCalled();

    // 第一張就被擋：不再一直開，提示一次
    printed.calls = [];
    printed.allow = false;
    button('列印收據')!.click();
    expect(printed.calls).toHaveLength(1);
    expect(add).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('送出失敗：toast 用伺服器的話（那是寫給行政的），表單留著', async () => {
    const batch = vi
      .fn()
      .mockReturnValue(
        throwError(() => ({ status: 400, error: { error: '一次只能收同一位學生的帳單' } })),
      );
    const { c, add, render, button } = await mount(batch);
    c.save();
    render();
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ severity: 'error', detail: '一次只能收同一位學生的帳單' }),
    );
    expect(button('記錄收款')).toBeDefined();
  });

  it('標題寫幾張：「一次收 張宇軒 的 3 張帳單」（J2）', async () => {
    const { el } = await mount();
    expect(el.querySelector('h2')?.textContent).toContain('一次收 張宇軒 的 3 張帳單');
  });

  // J9／X3：收款 API 沒有冪等鍵，回應遺失時可能已經記上了 —— 不准叫人再按一次
  it('沒有回應（斷線、逾時）：請他先看收款記錄，不寫再試、再按一次', async () => {
    const batch = vi.fn().mockReturnValue(throwError(() => ({ status: 0 })));
    const { c, add, render } = await mount(batch);
    c.save();
    render();
    const toast = add.mock.calls[0]![0] as { summary: string; detail: string };
    expect(`${toast.summary}，${toast.detail}`).toBe(
      '沒有連上伺服器，這筆可能已經記上了。關掉這個視窗，看那張帳單的收款記錄再決定。',
    );
    expect(toast.detail).not.toMatch(/再試|再按一次|稍後/);
  });
});

/**
 * 收完的底部列：≤640 列印收據砍（#3156 盤點表：收據要從櫃台印表機出來），只剩完成；641 以上照有。
 * jsdom 沒有 media query，看 p-button 宿主上的斷點 class：寬度 w 看得到＝沒有在那個寬度藏
 */
function footAt(root: HTMLElement, w: 390 | 700 | 1280): string[] {
  const hiddenAt = (cls: string[]) =>
    (w <= 640 && cls.includes('max-[640.02px]:hidden')) ||
    (w <= 860 && cls.includes('max-wide:hidden')) ||
    (w > 860 && cls.includes('wide:hidden'));
  return [...root.querySelectorAll('.form-dialog__footer p-button')]
    .filter((b) => !hiddenAt([...b.classList]))
    .map((b) => b.textContent!.trim());
}
