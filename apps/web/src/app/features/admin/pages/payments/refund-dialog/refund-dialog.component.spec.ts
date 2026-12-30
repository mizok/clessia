import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { NEVER, of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClassSettlementsService } from '@core/class-settlements.service';
import { InvoicesService, type RefundOptions, type RefundPlan } from '@core/invoices.service';
import { SystemClockService } from '@core/system-clock.service';
import { RefundDialogComponent } from './refund-dialog.component';

/** #3434 R22：退費先問原因、少收多少由財務填（擁有者 12-27）；同一個視窗撤回最近一筆、補收不收過的堂 */
const options = (o: Partial<RefundOptions> = {}): RefundOptions => ({
  total: 3000,
  netPaid: 3000,
  overpaid: 0,
  enrollments: [{ id: 'e1', studentName: '小明', className: '國二數學', pack: false }],
  enrollmentId: 'e1',
  ended: null,
  sessions: [
    {
      id: 's1',
      date: '2026-11-02',
      startTime: '10:00',
      state: 'attended',
      waivedAmount: null,
      pickable: true,
      defaultOn: false,
      mark: null,
    },
    {
      id: 's2',
      date: '2026-11-04',
      startTime: '10:00',
      state: 'absent',
      waivedAmount: null,
      pickable: true,
      defaultOn: false,
      mark: null,
    },
    {
      id: 's3',
      date: '2026-11-06',
      startTime: '10:00',
      state: 'open',
      waivedAmount: 375,
      pickable: false,
      defaultOn: false,
      mark: 'waived',
    },
  ],
  sessionsError: null,
  packRemaining: null,
  feeLeft: 3000,
  items: [],
  actions: [],
  ...o,
});

const plan = (p: Partial<RefundPlan> = {}): RefundPlan => ({
  reason: 'sessions',
  enrollmentId: 'e1',
  total: 3000,
  netPaid: 3000,
  lowerBy: 375,
  refund: 375,
  lines: [{ label: '11/4 不收', amount: 375 }],
  ...p,
});

const PROOF = {
  receiptNo: 12,
  lines: ['學費少收：500 元'],
  handlerName: '林文哲',
  amount: 500,
  method: 'cash',
  paidAt: '2026-11-30',
  revokedAt: null,
  invoiceNo: 'INV-1',
  invoiceVoided: false,
  reissuedAs: null,
  studentName: '小明',
  orgName: '晨曦文理',
  campus: { name: '本校', address: '中正路 1 號', phone: '02-1234' },
};

/** 列印視窗的替身：記下搬進去的內容、print 有沒有被叫 */
function fakeWindow() {
  const doc = document.implementation.createHTMLDocument('');
  const win = {
    document: doc,
    setTimeout: (fn: () => void) => fn(),
    focus: vi.fn(),
    print: vi.fn(),
    close: vi.fn(),
  };
  return win;
}

describe('RefundDialogComponent（#3434）', () => {
  beforeEach(() =>
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }),
  );
  afterEach(() => vi.useRealTimers());

  async function mount(
    o: RefundOptions,
    preview: RefundPlan = plan(),
    over: {
      refund?: ReturnType<typeof vi.fn>;
      withdrawn?: unknown;
      undecided?: string[];
    } = {},
  ) {
    const service = {
      // 每次回新物件（同真的 HTTP）：重讀會讓 request 重算，抓得到「重讀把錯誤訊息清掉」
      refundOptions: vi.fn().mockImplementation(() => of({ data: structuredClone(o) })),
      previewRefund: vi.fn().mockReturnValue(of({ data: preview })),
      refund:
        over.refund ?? vi.fn().mockReturnValue(of({ data: { id: 'inv-1' }, refund: preview })),
      revokeRefund: vi.fn().mockReturnValue(of({ data: { id: 'inv-1' } })),
      recharge: vi.fn().mockReturnValue(of({ data: { id: 'inv-1' } })),
      refundProof: vi.fn().mockReturnValue(of(PROOF)),
    };
    const open = vi.fn().mockReturnValue({ onClose: of(over.withdrawn) });
    const close = vi.fn();
    const add = vi.fn();
    await TestBed.configureTestingModule({
      imports: [RefundDialogComponent],
      providers: [
        provideRouter([]),
        { provide: InvoicesService, useValue: service },
        {
          provide: ClassSettlementsService,
          useValue: {
            undecidedInvoices: () => of(new Map(over.undecided?.map((id) => [id, 'c1']))),
          },
        },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-11-30' } },
        { provide: MessageService, useValue: { add } },
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { data: { invoice: { id: 'inv-1' } } } },
      ],
    })
      .overrideComponent(RefundDialogComponent, {
        set: { providers: [{ provide: DialogService, useValue: { open } }] },
      })
      .compileComponents();
    const fixture = TestBed.createComponent(RefundDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      fixture.detectChanges();
      await vi.advanceTimersByTimeAsync(300);
      fixture.detectChanges();
    };
    const radios = (group: string) =>
      [...el.querySelectorAll(`[aria-label="${group}"] label`)].map((l) => l.textContent?.trim());
    const pick = async (group: string, text: string) => {
      const label = [...el.querySelectorAll(`[aria-label="${group}"] label`)].find((l) =>
        l.textContent?.includes(text),
      )!;
      label.querySelector('input')!.click();
      await settle();
    };
    const button = (text: string) =>
      [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
    const total = () => el.querySelector('[data-testid="refund-total"]')?.textContent?.trim();
    const fill = async (selector: string, value: string) => {
      const input = el.querySelector<HTMLInputElement>(selector)!;
      input.value = value;
      input.dispatchEvent(new Event('input'));
      await settle();
    };
    await settle();
    return { el, service, open, close, add, settle, radios, pick, button, total, fill };
  }

  it('有多繳：只問退多繳的或收錯了，預設退多繳的；試算後底部寫退多少，送出帶 overpaid', async () => {
    const m = await mount(
      options({ netPaid: 3500, overpaid: 500 }),
      plan({
        reason: 'overpaid',
        netPaid: 3500,
        lowerBy: 0,
        refund: 500,
        lines: [{ label: '多繳的 500 元全部退回', amount: 500 }],
      }),
    );
    expect(m.radios('為什麼退')).toEqual(['退多繳的 500 元', '收錯了，全退']);
    expect(m.service.previewRefund).toHaveBeenCalledWith('inv-1', {
      reason: 'overpaid',
      enrollmentId: 'e1',
    });
    expect(m.total()).toBe('這次退 500 元');
    m.button('退費')!.click();
    // 帶畫面上看到的應收、已繳：送出時不同會擋
    expect(m.service.refund).toHaveBeenCalledWith(
      'inv-1',
      expect.objectContaining({
        reason: 'overpaid',
        method: 'cash',
        paidAt: '2026-11-30',
        expected: { total: 3000, netPaid: 3500 },
      }),
    );
    expect(m.add).toHaveBeenCalledWith(
      expect.objectContaining({ summary: '已退費', detail: '這次退 500 元' }),
    );
    expect(m.close).toHaveBeenCalledWith({ id: 'inv-1' });
  });

  it('少收到付清、報名轉正式：繳費前有來上課的列出來，不是幾秒就消失的提示（#3490）', async () => {
    const rows = [{ enrollmentId: 'e1', toConfirm: [{ sessionId: 's1' }] }];
    const p = plan({ reason: 'overpaid', lowerBy: 0, refund: 500 });
    const m = await mount(options({ netPaid: 3500, overpaid: 500 }), p, {
      refund: vi
        .fn()
        .mockReturnValue(of({ data: { id: 'inv-1' }, refund: p, arrivalsToMark: rows })),
    });
    m.button('退費')!.click();
    await m.settle();
    expect(m.open).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ data: { rows } }),
    );
  });

  it('還在班上、沒多繳：四個原因；教材沒有就不列', async () => {
    const m = await mount(options());
    expect(m.radios('為什麼退')).toEqual(['他不來了', '還會來，有幾堂不收', '收錯了，全退']);
    expect(m.button('退費')).toBeUndefined();
    expect(m.button('關閉')).toBeTruthy();
  });

  it('已退班：也能用同一格再退學費（退一部分學費），不給「他不來了」', async () => {
    const m = await mount(
      options({
        ended: 'withdrawn',
        items: [{ id: 'i1', type: 'misc', label: '講義', amount: 800 }],
      }),
    );
    expect(m.el.textContent).toContain('已經退班了。');
    expect(m.radios('為什麼退')).toEqual(['退一部分學費', '退教材或餐費', '收錯了，全退']);
  });

  it('少收填金額：沒填不試算；勾堂選填、只當紀錄；出席的也能勾，已記過不收的不能勾、可以補收', async () => {
    const m = await mount(options());
    await m.pick('為什麼退', '有幾堂不收');
    // 已繳清寫「退多少」；上限是這班剩下的學費；上課狀況只列事實
    expect(m.el.querySelector('label[for="refund-amount"]')?.textContent?.trim()).toBe('退多少');
    expect(m.el.textContent).toContain('最多 3,000 元（這班在這張帳單剩下的學費）。');
    expect(m.el.querySelector('[data-testid="refund-attendance"]')?.textContent?.trim()).toBe(
      '這期排了 3 堂：出席 1 堂、缺席 1 堂、沒點名 1 堂',
    );
    expect(m.service.previewRefund).not.toHaveBeenCalled();
    expect(m.button('退費')).toBeUndefined();

    await m.fill('[data-testid="refund-amount"]', '700');
    expect(m.service.previewRefund).toHaveBeenLastCalledWith('inv-1', {
      reason: 'sessions',
      enrollmentId: 'e1',
      amount: 700,
    });
    const boxes = [
      ...m.el.querySelectorAll<HTMLInputElement>(
        '[data-testid="refund-sessions"] input[type="checkbox"]',
      ),
    ];
    expect(boxes.map((b) => b.disabled)).toEqual([false, false, true]);
    expect(m.el.querySelector('[data-testid="refund-sessions"]')?.textContent).toContain(
      '已不收 375 元',
    );
    boxes[0]!.click();
    await m.settle();
    expect(m.service.previewRefund).toHaveBeenLastCalledWith('inv-1', {
      reason: 'sessions',
      enrollmentId: 'e1',
      amount: 700,
      sessionIds: ['s1'],
    });
    expect(m.total()).toBe('帳單減 375 元，這次退 375 元');
    // 不再要逐堂寫原因
    expect(m.el.querySelector('[aria-label$="不收的原因"]')).toBeNull();

    m.button('補收')!.click();
    await m.settle();
    const confirm = m.el.querySelector('[data-testid="recharge-confirm"]')!;
    expect(confirm.textContent).toContain('補收這堂：帳單加回 375 元。');
    expect(m.button('確定補收')!.disabled).toBe(true);
    const why = confirm.querySelector<HTMLInputElement>('input')!;
    why.value = '其實有來';
    why.dispatchEvent(new Event('input'));
    await m.settle();
    m.button('確定補收')!.click();
    expect(m.service.recharge).toHaveBeenCalledWith('inv-1', {
      enrollmentId: 'e1',
      sessionIds: ['s3'],
      note: '其實有來',
    });
  });

  it('金額只收大於 0 的整數：0、小數當沒填，不試算', async () => {
    const m = await mount(options());
    await m.pick('為什麼退', '有幾堂不收');
    for (const value of ['0', '1.5', '-3']) {
      await m.fill('[data-testid="refund-amount"]', value);
    }
    expect(m.service.previewRefund).not.toHaveBeenCalled();
  });

  it('列不出這期的課（沒排課、手動開的帳單）：不給勾，寫直接填金額', async () => {
    const m = await mount(options({ sessions: [], sessionsError: 'no-period' }));
    await m.pick('為什麼退', '有幾堂不收');
    expect(m.el.querySelector('[data-testid="refund-no-sessions"]')?.textContent?.trim()).toBe(
      '這張帳單列不出這期的課，不用勾哪幾堂，直接填金額。',
    );
    expect(m.el.querySelector('[data-testid="refund-sessions"]')).toBeNull();
    await m.fill('[data-testid="refund-amount"]', '500');
    expect(m.service.previewRefund).toHaveBeenLastCalledWith('inv-1', {
      reason: 'sessions',
      enrollmentId: 'e1',
      amount: 500,
    });
  });

  it('教材填金額（上限那一項）；餐費照單價，不用填', async () => {
    const m = await mount(
      options({
        items: [
          { id: 'i1', type: 'misc', label: '講義', amount: 800 },
          { id: 'i2', type: 'meal', label: '餐費（還沒吃的 2 份）', amount: 200 },
        ],
      }),
    );
    await m.pick('為什麼退', '退教材或餐費');
    await m.pick('退哪一項', '講義');
    expect(m.el.textContent).toContain('最多 800 元（這一項的錢）。');
    expect(m.service.previewRefund).not.toHaveBeenCalled();
    await m.fill('[data-testid="refund-amount"]', '500');
    expect(m.service.previewRefund).toHaveBeenLastCalledWith('inv-1', {
      reason: 'item',
      enrollmentId: 'e1',
      itemId: 'i1',
      amount: 500,
    });
    await m.pick('退哪一項', '餐費');
    expect(m.el.querySelector('[data-testid="refund-amount"]')).toBeNull();
    expect(m.service.previewRefund).toHaveBeenLastCalledWith('inv-1', {
      reason: 'item',
      enrollmentId: 'e1',
      itemId: 'i2',
    });
  });

  it('停課的堂：不能勾、沒有補收鈕，寫「停課的堂到停課名單改」（照收的 0 元、退了的、還沒決定的都一樣）', async () => {
    const cancelled = (id: string, waivedAmount: number | null) => ({
      id,
      date: '2026-11-09',
      startTime: '10:00',
      state: 'cancelled' as const,
      waivedAmount,
      pickable: false,
      defaultOn: false,
      mark: 'class_cancel' as const,
    });
    const m = await mount(
      options({
        sessions: [
          ...options().sessions.slice(1, 2),
          cancelled('c0', 0),
          cancelled('c1', 375),
          cancelled('c2', null),
        ],
      }),
    );
    await m.pick('為什麼退', '有幾堂不收');
    const list = m.el.querySelector('[data-testid="refund-sessions"]')!;
    const boxes = [...list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.map((b) => b.disabled)).toEqual([false, true, true, true]);
    expect(
      [...list.querySelectorAll('[data-testid="refund-mark"]')].map((e) => e.textContent?.trim()),
    ).toEqual(['停課的堂到停課名單改', '停課的堂到停課名單改', '停課的堂到停課名單改']);
    // 還沒進停課名單的停課也列出來（#3480 這期的堂），上課狀況照數
    expect(m.el.querySelector('[data-testid="refund-attendance"]')?.textContent?.trim()).toBe(
      '這期排了 4 堂：缺席 1 堂、停課 3 堂',
    );
    expect(m.button('補收')).toBeFalsy();
  });

  it('沒繳過錢也能少收、不列收錯了：欄位寫「少收多少」，底部寫「這次退 0 元」，主鈕是減帳單', async () => {
    const m = await mount(options({ netPaid: 0 }), plan({ netPaid: 0, refund: 0 }));
    // 沒收過錢就沒有「收錯了」可選
    expect(m.radios('為什麼退')).toEqual(['他不來了', '還會來，有幾堂不收']);
    await m.pick('為什麼退', '有幾堂不收');
    expect(m.el.querySelector('label[for="refund-amount"]')?.textContent?.trim()).toBe('少收多少');
    await m.fill('[data-testid="refund-amount"]', '375');
    expect(m.total()).toBe('帳單減 375 元，這次退 0 元');
    expect(m.button('減帳單')).toBeTruthy();
    expect(m.el.querySelector('[aria-label="怎麼退"]')).toBeNull();
  });

  it('他不來了：開退班視窗，不打退費 API', async () => {
    const m = await mount(options());
    await m.pick('為什麼退', '他不來了');
    m.button('開退班視窗')!.click();
    expect(m.open).toHaveBeenCalledTimes(1);
    expect(m.service.previewRefund).not.toHaveBeenCalled();
  });

  it('之前的退費：被擋的寫原因、沒有撤回鈕；可撤的先問錢給了沒、寫原因才能撤', async () => {
    const m = await mount(
      options({
        actions: [
          {
            id: 'a2',
            reason: 'sessions',
            amount: 375,
            createdAt: '2026-11-20T03:00:00Z',
            revokedAt: null,
            block: null,
            moneyOnVoided: false,
            receiptNo: null,
            paymentId: null,
            rechargeable: null,
          },
          {
            id: 'a1',
            reason: 'sessions',
            amount: 750,
            createdAt: '2026-11-10T03:00:00Z',
            revokedAt: null,
            block: '之後還有別的退費，只能先撤回最近那筆',
            moneyOnVoided: false,
            receiptNo: null,
            paymentId: null,
            rechargeable: null,
          },
        ],
      }),
    );
    const list = m.el.querySelector('[data-testid="refund-actions"]')!;
    expect(list.textContent).toContain('之後還有別的退費，只能先撤回最近那筆');
    expect([...list.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual([
      '撤回',
    ]);

    m.button('撤回')!.click();
    await m.settle();
    expect(m.radios('錢退給家長了嗎')).toEqual(['還沒給，這筆退費一起刪掉', '給了，家長要再繳']);
    expect(m.button('確定撤回')!.disabled).toBe(true);
    await m.pick('錢退給家長了嗎', '還沒給');
    const why = m.el.querySelector<HTMLInputElement>('[aria-label="撤回的原因"]')!;
    why.value = '選錯了';
    why.dispatchEvent(new Event('input'));
    await m.settle();
    m.button('確定撤回')!.click();
    expect(m.service.revokeRefund).toHaveBeenCalledWith('inv-1', 'a2', {
      moneyReturned: false,
      note: '選錯了',
    });
    // 撤完留在視窗、重讀選項；關掉時帶回最新的帳單
    expect(m.service.refundOptions).toHaveBeenCalledTimes(2);
    m.button('關閉')!.click();
    expect(m.close).toHaveBeenCalledWith({ id: 'inv-1' });
  });

  it('退班時的決定（#3477、#3578 第 8 點）：列不出堂的寫「帳單減了」、按補收整筆加回；列得出堂的叫他到上面的堂補收、加回了寫已加回，都沒有鈕；照收的只寫一句、不寫 0 元', async () => {
    const decision = {
      reason: 'withdrawal_settle' as const,
      amount: 0,
      createdAt: '2026-12-20T03:00:00Z',
      revokedAt: null,
      moneyOnVoided: false,
      receiptNo: null,
      paymentId: null,
    };
    const m = await mount(
      options({
        ended: 'withdrawn',
        actions: [
          {
            ...decision,
            id: 'w1',
            block: '退班時減了帳單。要加回，請在上面的堂按〔補收〕',
            rechargeable: 1000,
          },
          { ...decision, id: 'w2', block: '退班時決定照收', rechargeable: null },
          {
            ...decision,
            id: 'w3',
            block: '退班時減了帳單。要加回，請在上面的堂按〔補收〕',
            rechargeable: null,
          },
          { ...decision, id: 'w4', block: '已加回帳單', rechargeable: null },
        ],
      }),
    );
    const list = m.el.querySelector('[data-testid="refund-actions"]')!;
    expect(list.textContent).toContain('退班時的決定');
    expect(list.textContent).toContain('帳單減了 1,000 元');
    expect(list.textContent).toContain('退班時決定照收');
    expect(list.textContent).toContain('要加回，請在上面的堂按〔補收〕');
    expect(list.textContent).toContain('已加回帳單');
    // 不寫少收或退錢：只記了帳單減多少，推不準當時是少收還是退（討論席 12-27）
    expect(list.textContent).not.toContain('少收');
    // 退班時的決定金額是 0，不寫「0 元」
    expect(list.textContent).not.toMatch(/(^|[^\d,])0 元/);
    expect([...list.querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual([
      '補收',
    ]);
    m.button('補收')!.click();
    await m.settle();
    expect(m.el.textContent).toContain('把退班時減掉的 1,000 元加回帳單。');
    expect(m.button('確定補收')!.disabled).toBe(true);
    await m.fill('[data-testid="recharge-action-confirm"] input', '算錯了');
    m.button('確定補收')!.click();
    expect(m.service.recharge).toHaveBeenCalledWith('inv-1', { actionId: 'w1', note: '算錯了' });
    expect(m.service.refundOptions).toHaveBeenCalledTimes(2);
  });

  it('堂數制已退班、剩 0 堂（#3477）：不問退幾堂，只填金額就能退', async () => {
    const m = await mount(
      options({
        ended: 'withdrawn',
        enrollments: [{ id: 'e1', studentName: '小明', className: '國二數學', pack: true }],
        sessions: [],
        packRemaining: 0,
      }),
      plan({ lowerBy: 300, refund: 300, lines: [{ label: '少收 300 元', amount: 300 }] }),
    );
    await m.pick('為什麼退', '退一部分學費');
    expect(m.el.querySelector('#refund-pack')).toBeNull();
    expect(m.el.textContent).toContain('已經退班、沒有剩下的堂，直接填金額。');
    await m.fill('[data-testid="refund-amount"]', '300');
    expect(m.service.previewRefund).toHaveBeenLastCalledWith('inv-1', {
      reason: 'sessions',
      enrollmentId: 'e1',
      amount: 300,
    });
  });

  it('堂數制已退班但還有剩堂（#3477）：照樣問退幾堂，不出「直接填金額」', async () => {
    const m = await mount(
      options({
        ended: 'withdrawn',
        enrollments: [{ id: 'e1', studentName: '小明', className: '國二數學', pack: true }],
        sessions: [],
        packRemaining: 2,
      }),
    );
    await m.pick('為什麼退', '退一部分學費');
    expect(m.el.querySelector('#refund-pack')).not.toBeNull();
    expect(m.el.querySelector('[data-testid="refund-pack-amount-only"]')).toBeNull();
  });

  it('二讀 2：重開搬過來、錢記在作廢舊單上的退費：撤回只剩「給了」、先選好，寫原因就能撤', async () => {
    const m = await mount(
      options({
        actions: [
          {
            id: 'a9',
            reason: 'mistake',
            amount: 2600,
            createdAt: '2026-11-20T03:00:00Z',
            revokedAt: null,
            block: null,
            moneyOnVoided: true,
            receiptNo: null,
            paymentId: null,
            rechargeable: null,
          },
        ],
      }),
    );
    m.button('撤回')!.click();
    await m.settle();
    expect(m.radios('錢退給家長了嗎')).toEqual(['給了，家長要再繳']);
    expect(m.el.querySelector('[data-testid="revoke-money-on-voided"]')?.textContent?.trim()).toBe(
      '這筆退的錢記在作廢的舊帳單上，撤回後帳單回升、家長要再繳。',
    );
    const why = m.el.querySelector<HTMLInputElement>('[aria-label="撤回的原因"]')!;
    why.value = '選錯了';
    why.dispatchEvent(new Event('input'));
    await m.settle();
    m.button('確定撤回')!.click();
    expect(m.service.revokeRefund).toHaveBeenCalledWith('inv-1', 'a9', {
      moneyReturned: true,
      note: '選錯了',
    });
  });

  it('決定不退多繳的（#3477 PR2）：列「決定不退多繳的 500 元」，撤回不問錢給了沒、寫原因就撤（回到待退清單）', async () => {
    const m = await mount(
      options({
        actions: [
          {
            id: 'k1',
            reason: 'keep_overpaid',
            amount: 500,
            createdAt: '2026-12-27T03:00:00Z',
            revokedAt: null,
            block: null,
            moneyOnVoided: false,
            receiptNo: null,
            paymentId: null,
            rechargeable: null,
          },
        ],
      }),
    );
    const list = m.el.querySelector('[data-testid="refund-actions"]')!;
    expect(list.textContent!.replace(/\s+/g, '')).toContain('決定不退多繳的500元');
    m.button('撤回')!.click();
    await m.settle();
    expect(m.radios('錢退給家長了嗎')).toEqual([]);
    expect(m.el.querySelector('[data-testid="revoke-keep-hint"]')?.textContent?.trim()).toBe(
      '撤回後這張回到待退清單，要再決定退或不退。',
    );
    expect(m.button('確定撤回')!.disabled).toBe(true);
    const why = m.el.querySelector<HTMLInputElement>('[aria-label="撤回的原因"]')!;
    why.value = '家長改口要退';
    why.dispatchEvent(new Event('input'));
    await m.settle();
    m.button('確定撤回')!.click();
    expect(m.service.revokeRefund).toHaveBeenCalledWith('inv-1', 'k1', {
      moneyReturned: false,
      note: '家長改口要退',
    });
  });

  it('送出被 409 擋：重讀選項、被擋的原因留在畫面上', async () => {
    const refund = vi.fn().mockReturnValue(
      throwError(() => ({
        status: 409,
        error: { error: '帳單剛剛變了（有人收款或改過），請看過新的金額再送出' },
      })),
    );
    const m = await mount(
      options({ netPaid: 3500, overpaid: 500 }),
      plan({ reason: 'overpaid', lowerBy: 0, refund: 500 }),
      { refund },
    );
    expect(m.service.refundOptions).toHaveBeenCalledTimes(1);
    m.button('退費')!.click();
    await m.settle();
    expect(m.service.refundOptions).toHaveBeenCalledTimes(2);
    expect(m.el.textContent).toContain('帳單剛剛變了（有人收款或改過），請看過新的金額再送出');
  });

  it('已退班還有多繳：送退班後退多繳（withdrawn），不是一般的退多繳', async () => {
    const m = await mount(
      options({ ended: 'withdrawn', netPaid: 3500, overpaid: 500 }),
      plan({ reason: 'withdrawn', lowerBy: 0, refund: 500 }),
    );
    expect(m.service.previewRefund).toHaveBeenCalledWith('inv-1', {
      reason: 'withdrawn',
      enrollmentId: 'e1',
    });
  });

  it('重讀：少收要寫原因——欄位標「原因（必填）」、沒寫不能送；退多繳的叫備註、不寫也能送', async () => {
    const m = await mount(options());
    await m.pick('為什麼退', '有幾堂不收');
    await m.fill('[data-testid="refund-amount"]', '375');
    const label = () => m.el.querySelector('label[for="refund-note"]')?.textContent?.trim();
    expect(label()).toBe('原因（必填）');
    expect(m.button('退費')!.disabled).toBe(true);
    await m.fill('#refund-note', '   ');
    expect(m.button('退費')!.disabled).toBe(true);
    await m.fill('#refund-note', '家長出國兩週');
    m.button('退費')!.click();
    expect(m.service.refund).toHaveBeenCalledWith(
      'inv-1',
      expect.objectContaining({ note: '家長出國兩週' }),
    );
  });

  it('重讀：退多繳的不問原因（備註選填）', async () => {
    const m = await mount(
      options({ netPaid: 3500, overpaid: 500 }),
      plan({ reason: 'overpaid', lowerBy: 0, refund: 500 }),
    );
    expect(m.el.querySelector('label[for="refund-note"]')?.textContent?.trim()).toBe('備註');
    expect(m.button('退費')!.disabled).toBe(false);
  });

  it('二讀 W3：堂數制先填金額、退幾堂空白：不試算、不能送', async () => {
    const m = await mount(
      options({
        enrollments: [{ id: 'e1', studentName: '小明', className: '國二數學', pack: true }],
        sessions: [],
        packRemaining: 6,
      }),
    );
    await m.pick('為什麼退', '有幾堂不收');
    await m.fill('[data-testid="refund-amount"]', '800');
    expect(m.service.previewRefund).not.toHaveBeenCalled();
    expect([m.button('退費'), m.button('減帳單')]).toEqual([undefined, undefined]);
  });

  it('二讀 W1：改了金額、試算還沒回來：按鈕不能按', async () => {
    const m = await mount(options());
    await m.pick('為什麼退', '有幾堂不收');
    await m.fill('[data-testid="refund-amount"]', '375');
    await m.fill('#refund-note', '家長出國');
    expect(m.button('退費')!.disabled).toBe(false);
    m.service.previewRefund.mockReturnValue(NEVER);
    await m.fill('[data-testid="refund-amount"]', '400');
    expect(m.button('退費')!.disabled).toBe(true);
    m.button('退費')!.click();
    expect(m.service.refund).not.toHaveBeenCalled();
  });

  it('二讀 3：送出比對的是畫面上方那份應繳／已收（選項），不是試算回來的', async () => {
    // 視窗開著時別人收了 2,000：試算已經是新的已收，上方還寫舊的 1,000
    const m = await mount(options({ total: 3000, netPaid: 1000 }), plan({ netPaid: 3000 }));
    await m.pick('為什麼退', '有幾堂不收');
    await m.fill('[data-testid="refund-amount"]', '375');
    await m.fill('#refund-note', '家長出國');
    [...m.el.querySelectorAll('button')]
      .find((b) => !b.disabled && /退費|減帳單/.test(b.textContent ?? ''))!
      .click();
    expect(m.service.refund).toHaveBeenCalledWith(
      'inv-1',
      expect.objectContaining({ expected: { total: 3000, netPaid: 1000 } }),
    );
  });

  it('堂數制：退幾堂、退多少錢兩格都填才試算，送出帶兩個', async () => {
    const m = await mount(
      options({
        enrollments: [{ id: 'e1', studentName: '小明', className: '國二數學', pack: true }],
        sessions: [],
        packRemaining: 6,
      }),
      plan({ lowerBy: 800, refund: 800, lines: [{ label: '退 2 堂', amount: 800 }] }),
    );
    await m.pick('為什麼退', '有幾堂不收');
    expect(m.el.textContent).toContain('這張還剩 6 堂，從最後買的那包收回。');
    await m.fill('#refund-pack', '2');
    expect(m.service.previewRefund).not.toHaveBeenCalled();
    await m.fill('[data-testid="refund-amount"]', '800');
    expect(m.service.previewRefund).toHaveBeenLastCalledWith('inv-1', {
      reason: 'sessions',
      enrollmentId: 'e1',
      packCount: 2,
      amount: 800,
    });
    await m.fill('#refund-note', '退兩堂');
    m.button('退費')!.click();
    expect(m.service.refund).toHaveBeenCalledWith(
      'inv-1',
      expect.objectContaining({
        packCount: 2,
        amount: 800,
        expected: { total: 3000, netPaid: 3000 },
      }),
    );
  });

  it('他不來了、退班視窗辦完：這個視窗關掉，叫帳單重讀', async () => {
    const m = await mount(options(), plan(), { withdrawn: { due: 0, refund: 1500 } });
    await m.pick('為什麼退', '他不來了');
    m.button('開退班視窗')!.click();
    expect(m.close).toHaveBeenCalledWith('reload');
  });

  it('每堂旁邊寫清楚：已補收、之前決定不退、開帳時已扣、停權處理過、停權沒來；停權又停課、已少收的仍可補收', async () => {
    const row = (id: string, more: Partial<RefundOptions['sessions'][number]>) => ({
      ...options().sessions[1]!,
      id,
      ...more,
    });
    const m = await mount(
      options({
        sessions: [
          row('a', { mark: 'recharged', waivedAmount: 0, pickable: false }),
          row('b', { mark: 'kept', waivedAmount: 0, pickable: false }),
          row('f', { mark: 'deducted' }),
          row('c', { mark: 'handled' }),
          row('d', { mark: 'suspended', defaultOn: true }),
          row('e', { mark: 'waived', waivedAmount: 175, pickable: false, state: 'cancelled' }),
        ],
      }),
    );
    await m.pick('為什麼退', '有幾堂不收');
    const list = m.el.querySelector('[data-testid="refund-sessions"]')!;
    expect(
      [...list.querySelectorAll('[data-testid="refund-mark"]')].map((e) => e.textContent?.trim()),
    ).toEqual([
      '已補收',
      '之前決定不退',
      '停權，開帳時已扣',
      '停權沒來，先看帳單明細有沒有扣過',
      '停權沒來',
    ]);
    const boxes = [...list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.map((b) => b.disabled)).toEqual([true, true, false, false, false, true]);
    expect(boxes.map((b) => b.checked)).toEqual([false, false, false, false, true, false]);
    expect(m.el.textContent).toContain('；開帳時已扣停權 1 堂');
    expect(list.textContent).toContain('已不收 175 元');
    expect(m.button('補收')).toBeTruthy();
  });

  it('停權期間的堂預設勾好，填了金額就帶著試算', async () => {
    const o = options();
    const m = await mount(
      options({ sessions: o.sessions.map((s) => (s.id === 's2' ? { ...s, defaultOn: true } : s)) }),
    );
    await m.pick('為什麼退', '有幾堂不收');
    await m.fill('[data-testid="refund-amount"]', '375');
    expect(m.service.previewRefund).toHaveBeenCalledWith(
      'inv-1',
      expect.objectContaining({ reason: 'sessions', sessionIds: ['s2'] }),
    );
  });

  it('一張兩班、還沒選班（#3540）：不先試算、沒有紅字，寫提示先選班、沒有主鈕；選了班才試算', async () => {
    const two = options({
      overpaid: 500,
      enrollments: [
        { id: 'e1', studentName: '小明', className: '國二數學', pack: false },
        { id: 'e2', studentName: '小明', className: '國二英文', pack: false },
      ],
      enrollmentId: null,
    });
    const m = await mount(two, plan({ reason: 'overpaid', lowerBy: 0, refund: 500 }));
    // 伺服器沒有班會回 pick-enrollment；畫面不該先去問
    m.service.previewRefund.mockReturnValue(
      throwError(() => ({ error: { error: '這張帳單有好幾班，請先選退哪一班' } })),
    );
    await m.settle();
    expect(m.service.previewRefund).not.toHaveBeenCalled();
    expect(m.el.querySelector('[role="alert"]')).toBeNull();
    expect(m.el.querySelector('[data-testid="refund-pick-hint"]')?.textContent?.trim()).toBe(
      '這張帳單有兩班以上，先選退哪一班。',
    );
    expect([m.button('退費'), m.button('減帳單')]).toEqual([undefined, undefined]);
    expect(m.total()).toBeUndefined();

    m.service.refundOptions.mockImplementation(() =>
      of({ data: structuredClone({ ...two, enrollmentId: 'e2' }) }),
    );
    m.service.previewRefund.mockReturnValue(
      of({ data: plan({ reason: 'overpaid', enrollmentId: 'e2', lowerBy: 0, refund: 500 }) }),
    );
    await m.pick('退哪一班', '國二英文');
    expect(m.el.querySelector('[data-testid="refund-pick-hint"]')).toBeNull();
    expect(m.service.previewRefund).toHaveBeenLastCalledWith(
      'inv-1',
      expect.objectContaining({ enrollmentId: 'e2' }),
    );
    expect(m.button('退費')).toBeTruthy();
  });

  it('主鈕照當下會做的事寫（#3540）：試算還沒回來時，沒繳過錢寫減帳單、繳過錢寫退費', async () => {
    for (const [netPaid, label] of [
      [0, '減帳單'],
      [3000, '退費'],
    ] as const) {
      const m = await mount(options({ netPaid }));
      m.service.previewRefund.mockReturnValue(NEVER);
      await m.pick('為什麼退', '有幾堂不收');
      await m.fill('[data-testid="refund-amount"]', '500');
      expect(m.button(label)?.disabled).toBe(true);
      TestBed.resetTestingModule();
    }
  });

  it('一張兩班：選班後照那班重讀選項', async () => {
    const m = await mount(
      options({
        enrollments: [
          { id: 'e1', studentName: '小明', className: '國二數學', pack: false },
          { id: 'e2', studentName: '小明', className: '國二英文', pack: false },
        ],
        enrollmentId: null,
      }),
    );
    await m.pick('退哪一班', '國二英文');
    expect(m.service.refundOptions).toHaveBeenLastCalledWith('inv-1', 'e2');
  });

  it('退費證明（#3505）：退到錢存好換成結果畫面寫號碼，按〔列印退費證明〕先開視窗再讀快照、印正本（沒有「補印」）', async () => {
    const over = plan({ reason: 'overpaid', netPaid: 3500, lowerBy: 0, refund: 500 });
    const refund = vi.fn().mockReturnValue(
      of({
        data: { id: 'inv-1' },
        refund: over,
        actionId: 'a9',
        paymentId: 'p9',
        receiptNo: 12,
      }),
    );
    const m = await mount(options({ netPaid: 3500, overpaid: 500 }), over, { refund });
    m.button('退費')!.click();
    await m.settle();
    const done = m.el.querySelector('[data-testid="refund-done"]')!;
    expect(done.textContent).toContain('退費證明 第 12 號');
    expect(m.close).not.toHaveBeenCalled();
    const win = fakeWindow();
    const open = vi.spyOn(window, 'open').mockReturnValue(win as unknown as Window);
    m.button('列印退費證明')!.click();
    await m.settle();
    expect(open).toHaveBeenCalled();
    expect(m.service.refundProof).toHaveBeenCalledWith('inv-1', 'p9');
    const paper = win.document.body.textContent ?? '';
    expect(paper).toContain('退費證明 第 12 號');
    expect(paper).toContain('學費少收：500 元');
    expect(paper).toContain('家長（法定代理人）簽收');
    expect(paper).not.toContain('補印');
    expect(paper).not.toContain('折讓');
    expect(win.print).toHaveBeenCalled();
    m.button('關閉')!.click();
    expect(m.close).toHaveBeenCalledWith({ id: 'inv-1' });
    open.mockRestore();
  });

  it('退費證明（#3505）：彈出視窗被擋 → 提示、不去讀快照；之前的退費可補印（寫「補印」），撤回選「還沒給」提醒收回', async () => {
    const m = await mount(
      options({
        actions: [
          {
            id: 'a2',
            reason: 'overpaid',
            amount: 500,
            createdAt: '2026-11-20T03:00:00Z',
            revokedAt: null,
            block: null,
            moneyOnVoided: false,
            receiptNo: 12,
            paymentId: 'p2',
            rechargeable: null,
          },
        ],
      }),
    );
    expect(m.el.querySelector('[data-testid="refund-actions"]')!.textContent).toContain(
      '退費證明 第 12 號',
    );
    const blocked = vi.spyOn(window, 'open').mockReturnValue(null);
    m.button('補印')!.click();
    await m.settle();
    expect(m.add).toHaveBeenCalledWith(expect.objectContaining({ summary: '無法開啟列印視窗' }));
    const win = fakeWindow();
    blocked.mockReturnValue(win as unknown as Window);
    m.button('補印')!.click();
    await m.settle();
    expect(m.service.refundProof).toHaveBeenLastCalledWith('inv-1', 'p2');
    expect(win.print).toHaveBeenCalled();
    expect(win.document.body.textContent).toContain('補印');
    blocked.mockRestore();

    m.button('撤回')!.click();
    await m.settle();
    expect(m.el.querySelector('[data-testid="revoke-proof-hint"]')).toBeNull();
    await m.pick('錢退給家長了嗎', '還沒給');
    expect(m.el.querySelector('[data-testid="revoke-proof-hint"]')!.textContent?.trim()).toBe(
      '如果印過第 12 號退費證明，請收回作廢。',
    );
  });

  it('退費證明紙本（#3505）：轉帳不印簽收欄、補印寫今天、撤回選「給了」寫已撤回；讀不到就關掉空白視窗並提示', async () => {
    const m = await mount(
      options({
        actions: [
          {
            id: 'a2',
            reason: 'overpaid',
            amount: 500,
            createdAt: '2026-11-20T03:00:00Z',
            revokedAt: '2026-11-25T03:00:00Z',
            block: null,
            moneyOnVoided: false,
            receiptNo: 12,
            paymentId: 'p2',
            rechargeable: null,
          },
        ],
      }),
    );
    m.service.refundProof.mockReturnValueOnce(
      of({ ...PROOF, method: 'transfer', revokedAt: '2026-11-25T03:00:00Z' }),
    );
    const win = fakeWindow();
    const open = vi.spyOn(window, 'open').mockReturnValue(win as unknown as Window);
    m.button('補印')!.click();
    await m.settle();
    const paper = win.document.body.textContent ?? '';
    expect(paper).toContain('補印');
    expect(paper).toContain('2026-11-30');
    expect(paper).toContain('這筆退費 11/25 已撤回。');
    expect(paper).toContain('轉帳');
    expect(paper).not.toContain('簽收');
    expect(paper).not.toContain('本人已收到');

    m.service.refundProof.mockReturnValueOnce(throwError(() => ({ status: 500 })));
    const blank = fakeWindow();
    open.mockReturnValue(blank as unknown as Window);
    m.button('補印')!.click();
    await m.settle();
    expect(blank.close).toHaveBeenCalled();
    expect(blank.print).not.toHaveBeenCalled();
    expect(m.add).toHaveBeenCalledWith(expect.objectContaining({ summary: '印不出退費證明' }));
    open.mockRestore();
  });

  it('班結束、這張少收或照收還沒決定：提醒到名單決定、不擋退費；別張沒決定的不寫（#3404）', async () => {
    const m = await mount(options(), plan(), { undecided: ['inv-1'] });
    const note = (e: HTMLElement) => e.querySelector('[data-testid="refund-class-end"]');
    expect(note(m.el)?.textContent?.replace(/\s+/g, ' ')).toContain(
      '這班沒上到的課、剩的堂數，請到班結束名單決定。',
    );
    expect(m.radios('為什麼退').length).toBeGreaterThan(0);
    const link = note(m.el)!.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('/admin/payments/class-end?classId=c1');
    vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    link.click();
    expect(m.close).toHaveBeenCalled();
    TestBed.resetTestingModule();
    expect(note((await mount(options(), plan(), { undecided: ['inv-9'] })).el)).toBeNull();
  });
});
