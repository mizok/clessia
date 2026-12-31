import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { AuthService } from '@core/auth.service';
import { InvoicesService, type VoidPreview } from '@core/invoices.service';
import { SystemClockService } from '@core/system-clock.service';
import { VoidInvoiceDialogComponent } from './void-invoice-dialog.component';

const NOTHING: VoidPreview = {
  pending: [],
  removalBlocked: null,
  withdrawFirst: null,
  remaining: null,
  remainingIfTodayCancelled: null,
  lastClassWithCard: false,
  waived: 0,
  suspendedDeducted: [],
  meals: [],
};
const PENDING: VoidPreview = {
  ...NOTHING,
  pending: [{ id: 'e1', className: '國一數學', studentName: '小明' }],
};
const ITEMS = [
  { id: 'i1', type: 'tuition', amount: 3000, className: '國一數學' },
  { id: 'i2', type: 'adjustment', amount: -500, className: null },
];

function mount(
  netPaid: number,
  items: object[] = [],
  failWith?: unknown,
  preview: VoidPreview | 'fail' = NOTHING,
  permissions = ['manage_finance', 'manage_students'],
  dueDate: string | null = '2027-03-20',
) {
  const inv = { id: 'inv-1', netPaid, items, dueDate };
  const voidInvoice = vi.fn(() =>
    failWith
      ? throwError(() => failWith)
      : of({ data: { ...inv, status: 'void' }, reopened: null }),
  );
  const voidPreview = vi.fn(() =>
    preview === 'fail' ? throwError(() => new Error('x')) : of({ data: preview }),
  );
  const close = vi.fn();
  TestBed.configureTestingModule({
    imports: [VoidInvoiceDialogComponent],
    providers: [
      {
        provide: InvoicesService,
        useValue: { voidInvoice, voidPreview, previewArrivals: () => of([]) },
      },
      { provide: SystemClockService, useValue: { todayTaipei: () => '2027-03-10' } },
      {
        provide: AuthService,
        useValue: { hasPermission: (p: string) => permissions.includes(p) },
      },
      { provide: DynamicDialogRef, useValue: { close } },
      { provide: DynamicDialogConfig, useValue: { data: { invoice: inv } } },
    ],
  });
  const fixture = TestBed.createComponent(VoidInvoiceDialogComponent);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const btn = (label: string) =>
    [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent!.includes(label),
    )!;
  const type = (v: string) => {
    const t = el.querySelector<HTMLTextAreaElement>('#invoice-void-reason')!;
    t.value = v;
    t.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };
  const radio = (value: string) =>
    el.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!;
  const pick = (value: string) => {
    radio(value).click();
    fixture.detectChanges();
  };
  const setAmount = (id: string, amount: number | null) => {
    (
      fixture.componentInstance as unknown as { setAmount(id: string, a: number | null): void }
    ).setAmount(id, amount);
    fixture.detectChanges();
  };
  const due = () => el.querySelector<HTMLInputElement>('#reopen-due')!;
  const setDue = (v: string) => {
    due().value = v;
    due().dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };
  const text = (id: string) => el.querySelector(`[data-testid="${id}"]`)?.textContent?.trim();
  return {
    fixture,
    el,
    btn,
    type,
    radio,
    pick,
    setAmount,
    due,
    setDue,
    text,
    voidInvoice,
    voidPreview,
    close,
  };
}

describe('VoidInvoiceDialog', () => {
  it('標題、後果、必填原因；原因空不能送', () => {
    const { el, btn, type, voidInvoice } = mount(0);
    expect(el.querySelector('h2')!.textContent).toContain('作廢這張帳單？');
    expect(el.textContent).toContain('作廢後不能修改、不能收款，不可撤銷');
    expect(btn('確認作廢').disabled).toBe(true);
    btn('確認作廢').click();
    expect(voidInvoice).not.toHaveBeenCalled();
    type('   ');
    expect(btn('確認作廢').disabled).toBe(true);
  });

  it('填原因後確認：打 void API 一次，關閉時帶回新帳單', () => {
    const { btn, type, voidInvoice, close } = mount(0);
    type('開錯月份');
    btn('確認作廢').click();
    expect(voidInvoice).toHaveBeenCalledTimes(1);
    expect(voidInvoice).toHaveBeenCalledWith('inv-1', '開錯月份', undefined);
    expect(close).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'void' }), choice: null }),
    );
  });

  it('取消：不打 API', () => {
    const { btn, voidInvoice, close } = mount(0);
    btn('取消').click();
    expect(voidInvoice).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith();
  });

  it('已收淨額 > 0：寫出下一步，確認鈕停用，填了原因也不能送', () => {
    const { el, btn, type, voidInvoice } = mount(1000);
    expect(el.querySelector('[data-testid="void-blocked"]')!.textContent).toContain(
      '已收淨額 1,000 元 —— 先記一筆退款把淨額歸零',
    );
    type('開錯');
    expect(btn('確認作廢').disabled).toBe(true);
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it.each([
    ['在讀', 'active', true],
    ['停權', 'suspended', true],
    ['待繳費', 'pending_payment', true],
    ['已退班', 'withdrawal', false],
    ['沒連到報名', null, false],
  ])(
    '已收淨額 > 0、%s：還在讀的才說改辦退班不用先退款（#3488）',
    (_label, enrollmentStatus, says) => {
      const { text } = mount(1000, [{ ...ITEMS[0], enrollmentStatus }]);
      expect(text('void-blocked')?.includes('他不報了的話請改辦退班，不用先退款。')).toBe(says);
    },
  );

  it('淨額 < 0：寫「退款比收款多」，確認鈕停用', () => {
    const { el, btn } = mount(-500);
    expect(el.querySelector('[data-testid="void-blocked"]')!.textContent).toContain(
      '退款比收款多 500 元',
    );
    expect(btn('確認作廢').disabled).toBe(true);
  });

  it('明細有堂數包：先寫「先處理堂數包」，確認鈕停用，填了原因也不能送', () => {
    const { el, btn, type, voidInvoice } = mount(0, [{ type: 'session_pack' }]);
    expect(el.querySelector('[data-testid="void-blocked"]')!.textContent).toContain(
      '這張帳單連到堂數包，先處理堂數包才能作廢',
    );
    type('開錯');
    expect(btn('確認作廢').disabled).toBe(true);
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it('原因前後的空白會去掉再送出', () => {
    const { btn, type, voidInvoice } = mount(0);
    type('  開錯月份  ');
    btn('確認作廢').click();
    expect(voidInvoice).toHaveBeenCalledWith('inv-1', '開錯月份', undefined);
  });

  it('後端 409：對話框裡顯示後端那句話，不關窗、可以再按；沒有訊息時顯示預設句', () => {
    const a = mount(0, [], { error: { error: '已作廢' } });
    a.type('x');
    a.btn('確認作廢').click();
    a.fixture.detectChanges();
    expect(a.el.querySelector('[role="alert"]')!.textContent).toContain('已作廢');
    expect(a.close).not.toHaveBeenCalled();
    expect(a.btn('確認作廢').disabled).toBe(false);
    TestBed.resetTestingModule();
    const b = mount(0, [], { error: {} });
    b.type('x');
    b.btn('確認作廢').click();
    b.fixture.detectChanges();
    expect(b.el.querySelector('[role="alert"]')!.textContent).toContain('作廢失敗，請稍後再試');
  });

  it('有餐費明細且沒被擋：提示餐費會回到未結算；沒有餐費就不提', () => {
    expect(mount(0, [{ type: 'meal' }]).el.textContent).toContain('餐費會回到未結算');
    TestBed.resetTestingModule();
    expect(mount(0, [{ type: 'tuition' }]).el.textContent).not.toContain('餐費會回到未結算');
  });

  describe('帳單上有還在待繳費的報名（#3296）', () => {
    it('預設重開一張、帶原本的內容與合計；沒寫原因不能送', () => {
      const { radio, btn, text, type, el } = mount(0, ITEMS, undefined, PENDING);
      expect(text('void-pending')).toContain('國一數學還沒繳費，作廢後要怎麼處理？');
      expect(radio('reopen').checked).toBe(true);
      expect(radio('remove').checked).toBe(false);
      expect(text('reopen-items')).toContain('國一數學 學費');
      expect(text('reopen-items')).toContain('折扣');
      expect(text('reopen-total')).toBe('新帳單合計 2,500 元');
      expect(el.querySelectorAll('[data-testid="reopen-items"] p-inputnumber input')).toHaveLength(
        2,
      );
      expect(btn('作廢並重開').disabled).toBe(true);
      type('開錯金額');
      expect(btn('作廢並重開').disabled).toBe(false);
    });

    it('改了金額：只送改過的那筆，合計跟著變', () => {
      const { btn, setAmount, text, type, voidInvoice, close } = mount(
        0,
        ITEMS,
        undefined,
        PENDING,
      );
      type('開錯金額');
      setAmount('i1', 2000);
      expect(text('reopen-total')).toBe('新帳單合計 1,500 元');
      btn('作廢並重開').click();
      expect(voidInvoice).toHaveBeenCalledTimes(1);
      expect(voidInvoice).toHaveBeenCalledWith('inv-1', '開錯金額', {
        kind: 'reopen',
        amounts: [{ itemId: 'i1', amount: 2000 }],
      });
      expect(close).toHaveBeenCalledWith(expect.objectContaining({ choice: 'reopen' }));
    });

    it('合計小於 0、或有金額空著：不能送；0 元寫明報名直接變正式', async () => {
      const { btn, fixture, setAmount, text, type } = mount(0, ITEMS, undefined, PENDING);
      type('x');
      setAmount('i1', 400);
      expect(text('reopen-total')).toBe('合計不能小於 0');
      expect(btn('作廢並重開').disabled).toBe(true);
      setAmount('i1', null);
      expect(btn('作廢並重開').disabled).toBe(true);
      setAmount('i1', 500);
      expect(text('reopen-total')).toBe('新帳單 0 元，不用收款，報名會直接變正式。');
      // 繳費前有沒有來上課要先問到（#3490，停打 0.25 秒才問）
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(btn('作廢並重開').disabled).toBe(false);
      });
    });

    it('繳費期限預填原本的；原本過期了就講明，不改照樣能送、不帶期限', async () => {
      const a = mount(0, ITEMS, undefined, PENDING);
      await a.fixture.whenStable();
      expect(a.due().value).toBe('2027-03-20');
      expect(a.text('reopen-due-note')).toBe('照原本的期限');
      TestBed.resetTestingModule();
      const b = mount(0, ITEMS, undefined, PENDING, undefined, '2027-03-09');
      await b.fixture.whenStable();
      expect(b.due().value).toBe('2027-03-09');
      expect(b.text('reopen-due-note')).toContain('新帳單一開出來就是逾期');
      b.type('x');
      b.btn('作廢並重開').click();
      expect(b.voidInvoice).toHaveBeenCalledWith('inv-1', 'x', { kind: 'reopen', amounts: [] });
    });

    it('改期限：今天可以、昨天和清空不行；送出帶新的期限', () => {
      const { btn, setDue, text, type, voidInvoice } = mount(0, ITEMS, undefined, PENDING);
      type('x');
      setDue('2027-03-09');
      expect(text('reopen-due-note')).toBe('繳費期限不能改成今天以前');
      expect(btn('作廢並重開').disabled).toBe(true);
      setDue('');
      expect(text('reopen-due-note')).toBe('請填繳費期限');
      expect(btn('作廢並重開').disabled).toBe(true);
      setDue('2027-03-10');
      expect(text('reopen-due-note')).toBe('');
      btn('作廢並重開').click();
      expect(voidInvoice).toHaveBeenCalledWith('inv-1', 'x', {
        kind: 'reopen',
        amounts: [],
        dueDate: '2027-03-10',
      });
    });

    it('原本沒有期限：留白也能重開', () => {
      const { btn, text, type } = mount(0, ITEMS, undefined, PENDING, undefined, null);
      type('x');
      expect(text('reopen-due-note')).toBe('原本沒有期限，要設再填');
      expect(btn('作廢並重開').disabled).toBe(false);
    });

    it('選他不報了：不再列明細，寫出帳單剩多少，送出移除', () => {
      const { btn, pick, text, type, voidInvoice } = mount(0, ITEMS, undefined, {
        ...PENDING,
        remaining: 1200,
        lastClassWithCard: true,
      });
      pick('remove');
      expect(text('reopen-items')).toBeUndefined();
      expect(text('void-remove-hint')).toContain('還剩 1,200 元照收');
      expect(text('void-remove-hint')).toContain('到班卡刷不進去');
      type('家長說不報了');
      btn('移除報名').click();
      expect(voidInvoice).toHaveBeenCalledWith('inv-1', '家長說不報了', { kind: 'remove' });
    });

    it('今天有訂餐：選他不報了才問，沒選不能送；選了帶出去，剩的錢跟著算（#3494）', () => {
      const { btn, pick, text, type, voidInvoice } = mount(0, ITEMS, undefined, {
        ...PENDING,
        remaining: 80,
        meals: [
          { date: '2027-03-10', unitPrice: 80, today: true, invoiceId: 'inv-1', campusNames: [] },
          { date: '2027-03-12', unitPrice: 80, today: false, invoiceId: null, campusNames: [] },
        ],
      });
      type('家長說不報了');
      expect(text('void-today-meal')).toBeUndefined();
      pick('remove');
      expect(text('void-today-meal')).toContain('今天的餐（80 元）要不要取消？');
      expect(text('void-remove-hint')).toContain('之後沒有課的餐一起取消：3/12（80 元）');
      expect(text('void-remove-hint')).toContain('還剩 80 元照收');
      expect(btn('移除報名').disabled).toBe(true);
      pick('cancel');
      expect(text('void-remove-hint')).not.toContain('還剩');
      expect(btn('移除報名').disabled).toBe(false);
      btn('移除報名').click();
      expect(voidInvoice).toHaveBeenCalledWith('inv-1', '家長說不報了', {
        kind: 'remove',
        todayMeal: 'cancel',
      });
    });

    it.each<[string, number | null, string | null, boolean]>([
      ['今天的餐開在別張：剩的不變', 80, '還剩 80 元照收', false],
      ['折扣比剩的多：不寫負的金額，不能送', -50, '帳單會變成負數', true],
      ['剩下的只有折扣：整張作廢，不寫還剩', null, null, false],
    ])('選取消今天的餐——%s（#3494）', (_n, remainingIfTodayCancelled, hint, disabled) => {
      const { btn, pick, text, type } = mount(0, ITEMS, undefined, {
        ...PENDING,
        remaining: 80,
        remainingIfTodayCancelled,
        meals: [
          { date: '2027-03-10', unitPrice: 80, today: true, invoiceId: 'inv-9', campusNames: [] },
        ],
      });
      type('家長說不報了');
      pick('remove');
      pick('cancel');
      if (hint) expect(text('void-remove-hint')).toContain(hint);
      else expect(text('void-remove-hint')).not.toContain('還剩');
      expect(text('void-remove-hint')).not.toContain('-50');
      expect(btn('移除報名').disabled).toBe(disabled);
    });

    it('不能移除時：選項停用並寫原因；沒有學生管理權限也一樣，重開照常', () => {
      const a = mount(0, ITEMS, undefined, { ...PENDING, removalBlocked: '這位學生已經來上過課' });
      expect(a.radio('remove').disabled).toBe(true);
      expect(a.text('void-remove-hint')).toBe('這位學生已經來上過課');
      TestBed.resetTestingModule();
      const b = mount(0, ITEMS, undefined, PENDING, ['manage_finance']);
      expect(b.radio('remove').disabled).toBe(true);
      expect(b.text('void-remove-hint')).toContain('學生管理');
      b.type('x');
      expect(b.btn('作廢並重開').disabled).toBe(false);
    });

    // #3488：以前只寫「請改用退班」就停在這裡
    const FIRST = { id: 'e1', className: '國一數學', studentName: '小明' };
    it.each<['attended' | 'paid', string]>([
      ['attended', '已經上過課，要改辦退班：上過的課照收，之後的可以少收。這張帳單不會作廢。'],
      ['paid', '這筆報名收過錢，要改辦退班：上過的課照收，之後的可以少收。這張帳單不會作廢。'],
    ])('要先退班（%s）：選他不報了就改辦退班，不用填原因、不作廢', (reason, hint) => {
      // 退班只要財務管理，沒有學生管理也能走
      const m = mount(
        0,
        ITEMS,
        undefined,
        {
          ...PENDING,
          removalBlocked: '擋',
          withdrawFirst: { ...FIRST, reason },
          waived: 750,
          meals: [
            { date: '2027-03-10', unitPrice: 80, today: true, invoiceId: null, campusNames: [] },
          ],
        },
        ['manage_finance'],
      );
      expect(m.text('void-remove-hint')).toBe(hint);
      m.pick('remove');
      expect(m.el.querySelector('#invoice-void-reason')).toBeNull();
      expect(m.text('void-waived')).toBeUndefined();
      expect(m.text('void-today-meal')).toBeUndefined();
      m.btn('改辦退班').click();
      expect(m.voidInvoice).not.toHaveBeenCalled();
      expect(m.close).toHaveBeenCalledExactlyOnceWith({ withdraw: { ...FIRST, reason } });
    });

    it('要先退班時改選重開：照舊要填原因、送作廢', () => {
      const m = mount(0, ITEMS, undefined, {
        ...PENDING,
        withdrawFirst: { ...FIRST, reason: 'attended' },
      });
      m.pick('remove');
      m.pick('reopen');
      expect(m.btn('作廢並重開').disabled).toBe(true);
      m.type('開錯');
      m.btn('作廢並重開').click();
      expect(m.voidInvoice).toHaveBeenCalledWith('inv-1', '開錯', { kind: 'reopen', amounts: [] });
    });

    it('兩班裡一班上過課：寫出是哪班，辦完再回來處理其他班', () => {
      const m = mount(0, ITEMS, undefined, {
        ...PENDING,
        pending: [{ id: 'e2', className: '國一英文', studentName: '小明' }, ...PENDING.pending],
        withdrawFirst: { ...FIRST, reason: 'attended' },
      });
      expect(m.text('void-remove-hint')).toBe(
        '國一數學：已經上過課，要改辦退班：上過的課照收，之後的可以少收。這張帳單不會作廢。辦完再回來處理其他班。',
      );
    });

    it.each<[string, VoidPreview, string[] | undefined]>([
      ['已經來上過課', { ...PENDING, removalBlocked: '這位學生已經來上過課' }, undefined],
      ['沒有學生管理權限', PENDING, ['manage_finance']],
    ])('不能移除（%s）卻選了他不報了：主鈕不能按、不送出', (_n, preview, permissions) => {
      const { btn, pick, radio, type, voidInvoice } = mount(
        0,
        ITEMS,
        undefined,
        preview,
        permissions,
      );
      type('家長說不報了');
      // 選項本來是停用的；硬解開也要擋在主鈕
      radio('remove').disabled = false;
      pick('remove');
      expect(btn('移除報名').disabled).toBe(true);
      btn('移除報名').click();
      expect(voidInvoice).not.toHaveBeenCalled();
    });

    it('堂數包跟著重開，不擋', () => {
      const { text, btn, type } = mount(
        0,
        [{ id: 'i1', type: 'session_pack', amount: 4000, className: '圍棋' }],
        undefined,
        PENDING,
      );
      expect(text('void-blocked')).toBeUndefined();
      type('x');
      expect(btn('作廢並重開').disabled).toBe(false);
    });
  });

  it('讀不到報名：說明並可再試，不能作廢', () => {
    const { el, btn, type, voidPreview, voidInvoice } = mount(0, ITEMS, undefined, 'fail');
    type('x');
    expect(el.querySelector('[role="alert"]')!.textContent).toContain('先不能作廢');
    expect(btn('確認作廢').disabled).toBe(true);
    expect(voidInvoice).not.toHaveBeenCalled();
    btn('再試一次').click();
    expect(voidPreview).toHaveBeenCalledTimes(2);
  });

  // #3434（擁有者 12-27）：少收、補收的明細重開時照抄、不給改；合計＝畫面上的金額＋照抄的
  it('有少收的明細：那筆不給改、標「照抄到新帳單」；合計算進去，改學費跟著變；送出不帶它', () => {
    const items = [
      { id: 'i1', type: 'tuition', amount: 3000, className: '國一數學' },
      { id: 'w1', type: 'adjustment', amount: -750, note: '少收', waiverRole: 'waive' },
    ];
    const m = mount(0, items, undefined, PENDING);
    expect(m.el.querySelectorAll('[data-testid="reopen-items"] p-inputnumber')).toHaveLength(1);
    expect(m.text('reopen-fixed')).toContain('照抄到新帳單，不能改');
    expect(m.text('reopen-total')).toBe('新帳單合計 2,250 元');
    m.setAmount('i1', 2400);
    expect(m.text('reopen-total')).toBe('新帳單合計 1,650 元');
    m.setAmount('i1', 700);
    expect(m.text('reopen-total')).toBe('合計不能小於 0');
    expect(m.btn('作廢並重開').disabled).toBe(true);
    m.setAmount('i1', 2400);
    m.type('開錯了');
    m.btn('作廢並重開').click();
    expect(m.voidInvoice).toHaveBeenCalledWith('inv-1', '開錯了', {
      kind: 'reopen',
      amounts: [{ itemId: 'i1', amount: 2400 }],
    });
  });

  it('作廢不重開：寫之前少收的會取消、重開後要再填；選他不報了也寫；沒少收不寫', () => {
    const plain = mount(0, ITEMS, undefined, { ...NOTHING, waived: 750 });
    expect(plain.text('void-waived')).toBe('之前少收的 750 元也會取消，重開帳單後要再填。');
    TestBed.resetTestingModule();
    const remove = mount(0, ITEMS, undefined, { ...PENDING, waived: 750 });
    expect(remove.text('void-waived')).toBeUndefined();
    remove.pick('remove');
    expect(remove.text('void-waived')).toBe('之前少收的 750 元也會取消，重開帳單後要再填。');
    TestBed.resetTestingModule();
    expect(mount(0, ITEMS).text('void-waived')).toBeUndefined();
  });

  it('重開：開帳時扣過停權的學費下面寫扣幾堂、改高就當作沒扣；沒扣過的不寫', () => {
    const m = mount(0, ITEMS, undefined, {
      ...PENDING,
      suspendedDeducted: [{ itemId: 'i1', count: 4 }],
    });
    expect(m.text('reopen-suspended')).toBe('開帳時已扣停權 4 堂；金額改高就當作沒扣。');
    TestBed.resetTestingModule();
    expect(mount(0, ITEMS, undefined, PENDING).text('reopen-suspended')).toBeUndefined();
  });

  it('單純作廢：月繳寫「要到開帳選那個月重開」，已退班的寫「作廢後不會再開」', () => {
    const m = mount(0, [
      { id: 'i1', type: 'tuition', amount: 3000, className: '國一數學', periodMonth: '2027-01-01' },
      {
        id: 'i2',
        type: 'tuition',
        amount: 2000,
        className: '國一英文',
        periodMonth: '2027-01-01',
        enrollmentStatus: 'withdrawal',
      },
    ]);
    expect(
      [...m.el.querySelectorAll('[data-testid="void-reissue"]')].map((p) => p.textContent?.trim()),
    ).toEqual([
      '1 月學費要到「開帳」選 1 月重開，不要手動開。',
      '國一英文已經退班，作廢後不會再開。',
    ]);
  });
});
