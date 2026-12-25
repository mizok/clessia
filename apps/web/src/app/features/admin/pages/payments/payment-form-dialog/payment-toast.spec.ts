import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { isObservable, of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { InvoicesService } from '@core/invoices.service';
import { SystemClockService } from '@core/system-clock.service';
import { PaymentFormDialogComponent, paymentToastDetail } from './payment-form-dialog.component';

/** #1778 拆單 3：記收款 toast 帶出伺服器同一個交易做的轉正式、完成申請（有才寫） */
const row = (studentName: string, className: string) => ({
  id: 'x',
  studentId: 's',
  studentName,
  className,
});

describe('paymentToastDetail（#1778）', () => {
  it('沒有連帶結果：只寫金額', () => {
    expect(
      paymentToastDetail(3600, false, { activatedEnrollments: [], completedRequests: [] }),
    ).toBe('收款 3,600 元');
  });

  it('退費：寫退費（伺服器兩個都回空陣列）；舊版回應沒有這兩欄也不壞', () => {
    expect(paymentToastDetail(500, true, {})).toBe('退費 500 元');
  });

  it('第一筆收款（定金）：報名轉正式，申請還沒完成', () => {
    expect(
      paymentToastDetail(1000, false, {
        activatedEnrollments: [row('林小華', '國二數學 B')],
        completedRequests: [],
      }),
    ).toBe('收款 1,000 元 · 林小華（國二數學 B）可以開始上課了');
  });

  it('一次繳清：轉正式＋申請完成；一張帳單多個報名全部列出', () => {
    expect(
      paymentToastDetail(7200, false, {
        activatedEnrollments: [row('林小華', '國二數學 B'), row('林小華', '國二英文 A')],
        completedRequests: [row('林小華', '國二數學 B')],
      }),
    ).toBe(
      '收款 7,200 元 · 林小華（國二數學 B）、林小華（國二英文 A）可以開始上課了 · 家長的報名申請處理完了',
    );
  });

  it('之前已轉正式、這次繳清：只寫申請完成', () => {
    expect(
      paymentToastDetail(2600, false, {
        activatedEnrollments: [],
        completedRequests: [row('林小華', '國二數學 B')],
      }),
    ).toBe('收款 2,600 元 · 家長的報名申請處理完了');
  });
});

describe('PaymentFormDialogComponent：收款成功換成結果畫面（#2621 C-46）', () => {
  /** `backdated`：帳單開立日與填的收款日（#3368）；`answer` 是確認框的回答 */
  async function mountSaved(
    res: object,
    kind: 'payment' | 'refund' = 'payment',
    backdated?: { issuedAt: string; paidAt: Date; answer: unknown },
  ) {
    const open = vi.fn().mockReturnValue({ onClose: of(backdated?.answer) });
    const recordPayment = vi.fn().mockReturnValue(isObservable(res) ? res : of(res));
    const add = vi.fn();
    const close = vi.fn();
    await TestBed.configureTestingModule({
      imports: [PaymentFormDialogComponent],
      providers: [
        { provide: InvoicesService, useValue: { recordPayment } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-01' } },
        { provide: MessageService, useValue: { add } },
        { provide: DynamicDialogRef, useValue: { close } },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              kind,
              invoice: {
                id: 'inv-1',
                status: 'unpaid',
                total: 3600,
                netPaid: 0,
                issuedAt: backdated?.issuedAt ?? '2026-11-01',
                items: [],
              },
            },
          },
        },
      ],
    })
      .overrideComponent(PaymentFormDialogComponent, {
        set: { providers: [{ provide: DialogService, useValue: { open } }] },
      })
      .compileComponents();
    const fixture = TestBed.createComponent(PaymentFormDialogComponent);
    fixture.detectChanges();
    const c = fixture.componentInstance as unknown as {
      save(): void;
      update(k: string, v: unknown): void;
    };
    if (kind === 'refund') {
      c.update('amount', 500);
      c.update('note', '退班');
      c.update('method', 'transfer');
    }
    if (backdated) c.update('paidAt', backdated.paidAt);
    c.save();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const button = (label: string) =>
      [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
    return { add, close, el, button, fixture, recordPayment, open };
  }

  const paid = (netPaid: number) => ({
    id: 'inv-1',
    studentName: '林小華',
    status: netPaid >= 3600 ? 'paid' : 'partial',
    total: 3600,
    netPaid,
    issuedAt: '2026-11-01',
    items: [],
    payments: [
      { id: 'p1', kind: 'payment', amount: netPaid, method: 'cash', paidAt: '2026-11-20' },
    ],
  });

  // #2633 二讀：送出的參數要守住（金額、方式、日期、種類、備註）
  // 收款日期預設＝台北今天（SystemClockService），不是瀏覽器的本地日（#2735 前置）
  const today = () => '2026-12-01';

  // 擁有者 12-25 R31：補登以前收的錢可以，但先確認一次
  it('#3368：收款日早於開立日 → 先出確認框；按確定才送、按回去改不送', async () => {
    const back = { issuedAt: '2026-11-10', paidAt: new Date(2026, 10, 3) };
    const yes = await mountSaved({ data: paid(3600) }, 'payment', { ...back, answer: true });
    expect(yes.open.mock.calls[0]![1].data.message).toBe('收款日 11/3 早於開立日 11/10，確定？');
    expect(yes.recordPayment).toHaveBeenCalledExactlyOnceWith(
      'inv-1',
      expect.objectContaining({ paidAt: '2026-11-03' }),
    );

    TestBed.resetTestingModule();
    const no = await mountSaved({ data: paid(3600) }, 'payment', { ...back, answer: false });
    expect(no.open).toHaveBeenCalledTimes(1);
    expect(no.recordPayment).not.toHaveBeenCalled();
  });

  it('#3368：收款日等於開立日、或是退費 → 不問，直接送', async () => {
    const same = { issuedAt: '2026-11-10', paidAt: new Date(2026, 10, 10), answer: false };
    const pay = await mountSaved({ data: paid(3600) }, 'payment', same);
    expect(pay.open).not.toHaveBeenCalled();
    expect(pay.recordPayment).toHaveBeenCalledTimes(1);

    TestBed.resetTestingModule();
    const early = { ...same, paidAt: new Date(2026, 10, 3) };
    const refund = await mountSaved({ data: paid(3100) }, 'refund', early);
    expect(refund.open).not.toHaveBeenCalled();
    expect(refund.recordPayment).toHaveBeenCalledTimes(1);
  });

  it('成功畫面出現時焦點在關閉鈕上，Esc 才收得到（#3220）', async () => {
    const { el, fixture, close } = await mountSaved({
      data: { id: 'inv-1', status: 'paid', total: 3600, netPaid: 3600, items: [], payments: [] },
    });
    TestBed.tick();
    await fixture.whenStable();
    const x = el.querySelector<HTMLElement>('.dialog-header-inline__close')!;
    expect(document.activeElement).toBe(x);
    expect(close).not.toHaveBeenCalled();
    x.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(close).toHaveBeenCalled();
  });

  it('收款送出 recordPayment(帳單 id, { kind: payment, 金額=尚欠, 現金, 今天, 沒備註 })', async () => {
    const { recordPayment } = await mountSaved({ data: paid(3600) });
    expect(recordPayment).toHaveBeenCalledExactlyOnceWith('inv-1', {
      kind: 'payment',
      amount: 3600,
      method: 'cash',
      paidAt: today(),
      note: undefined,
    });
  });

  it('退費送出 recordPayment(帳單 id, { kind: refund, 填的金額, 選的方式, 今天, 原因 })', async () => {
    const { recordPayment } = await mountSaved({ data: paid(3100) }, 'refund');
    expect(recordPayment).toHaveBeenCalledExactlyOnceWith('inv-1', {
      kind: 'refund',
      amount: 500,
      method: 'transfer',
      paidAt: today(),
      note: '退班',
      // 退完還欠錢，帶預設的「不收了」（#3297 R22）
      disposition: 'waive',
    });
  });

  it('收完：標題「已收 N 元」，連帶結果寫在內文，有〔列印收據〕〔完成〕；不跳 toast、還不關', async () => {
    const res = {
      data: paid(3600),
      activatedEnrollments: [row('林小華', '國二數學 B')],
      completedRequests: [row('林小華', '國二數學 B')],
    };
    const { add, close, el, button } = await mountSaved(res);
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('已收 3,600 元');
    expect(el.querySelector('[data-testid="payment-result"]')?.textContent?.trim()).toBe(
      '林小華（國二數學 B）可以開始上課了 · 家長的報名申請處理完了',
    );
    expect(button('列印收據')).toBeTruthy();
    expect(button('取消')).toBeUndefined();
    expect(footAt(el, 390)).toEqual(['完成']);
    expect(footAt(el, 700)).toEqual(['列印收據', '完成']);
    expect(footAt(el, 1280)).toEqual(['完成', '列印收據']);
    expect(add).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('部分收款：內文寫這張尚欠多少', async () => {
    const { el } = await mountSaved({ data: paid(1800) });
    expect(el.querySelector('[data-testid="payment-result"]')?.textContent?.trim()).toBe(
      '這張尚欠 1,800 元',
    );
  });

  it('按完成：帶回更新後的帳單（呼叫端重抓）', async () => {
    const res = { data: paid(3600) };
    const { close, button } = await mountSaved(res);
    button('完成')!.click();
    expect(close).toHaveBeenCalledWith(res.data);
  });

  it('列印收據：同一個點擊開列印視窗；被擋時說怎麼辦', async () => {
    const res = { data: paid(3600) };
    const { add, button } = await mountSaved(res);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    button('列印收據')!.click();
    expect(open).toHaveBeenCalledOnce();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '無法開啟列印視窗' }));
    open.mockRestore();
  });

  // J9／X3：收款沒有冪等鍵，回應遺失時可能已經記上了 —— 不准叫人再按一次（批次那支在 batch spec）
  it('單張收款沒有回應（status 0）：toast「沒有連上伺服器」、請他先看收款記錄，不寫再試；對話框不關', async () => {
    const { add, close } = await mountSaved(throwError(() => ({ status: 0 })));
    expect(add).toHaveBeenCalledTimes(1);
    const toast = add.mock.calls[0]![0] as { summary: string; detail: string };
    expect(`${toast.summary}，${toast.detail}`).toBe(
      '沒有連上伺服器，這筆可能已經記上了。關掉這個視窗，看那張帳單的收款記錄再決定。',
    );
    expect(toast.detail).not.toMatch(/再試|再按一次|稍後/);
    expect(close).not.toHaveBeenCalled();
  });

  it('退費照舊：toast 後直接關', async () => {
    const res = { data: paid(3100) };
    const { add, close } = await mountSaved(res, 'refund');
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ summary: '已記錄退費', detail: '退費 500 元' }),
    );
    expect(close).toHaveBeenCalledWith(res.data);
  });
});

describe('PaymentFormDialogComponent：標頭寫期別與到期日（#2316）', () => {
  it('同一位學生好幾張帳單：標題寫是哪一期，副標金額旁寫到期日', async () => {
    await TestBed.configureTestingModule({
      imports: [PaymentFormDialogComponent],
      providers: [
        { provide: InvoicesService, useValue: {} },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              invoice: {
                id: 'inv-1',
                studentName: '林小華',
                status: 'unpaid',
                total: 520,
                netPaid: 0,
                dueDate: '2026-11-10',
                items: [{ type: 'tuition', periodMonth: '2026-11-01', note: null }],
              },
            },
          },
        },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(PaymentFormDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('記錄收款 · 11 月學費');
    // #2396 C：從副標搬進內容區第一行
    expect(el.querySelector('[data-part="dialog-lead"]')?.textContent).toContain(
      '林小華 · 應繳 520 元 · 已收 0 元 · 尚欠 520 元 · 到期 2026-11-10',
    );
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
