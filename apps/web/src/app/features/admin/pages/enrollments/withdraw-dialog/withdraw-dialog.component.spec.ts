import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, Subject, throwError } from 'rxjs';

import { EnrollmentsService, type WithdrawalPlan } from '@core/enrollments.service';
import { WithdrawDialogComponent } from './withdraw-dialog.component';
import { usageText } from './withdrawal-options';

const BILL = {
  id: 'i1',
  invoiceNo: 'INV-1',
  type: 'tuition' as const,
  periodName: null,
  periodMonth: '2026-12-01',
  usage: { used: 3, total: 8, unit: 'session' as const, missed: 0 },
  amount: 4000,
  usedAmount: 1500,
  othersAmount: 0,
  netPaid: 0,
};
const PLAN: WithdrawalPlan = {
  lastDay: '2026-12-25',
  minDay: '2026-12-10',
  maxDay: null,
  scheduled: null,
  finishToday: false,
  today: '2026-12-25',
  lastDayUntil: null,
  upcoming: [],
  startedToday: false,
  pendingReports: [],
  open: [],
  refundable: [],
  meals: [],
  unbilledMeals: { count: 0, amount: 0 },
};

describe('WithdrawDialogComponent（#3300）', () => {
  let fixture: ComponentFixture<WithdrawDialogComponent>;
  const plan = vi.fn();
  const withdraw = vi.fn();
  const schedule = vi.fn();
  const cancelPlan = vi.fn();
  const close = vi.fn();

  const el = () => fixture.nativeElement as HTMLElement;
  const text = () => el().textContent!.replace(/\s+/g, ' ');
  const total = () => el().querySelector('[data-testid="withdraw-total"]')?.textContent?.trim();
  const submit = () =>
    [...el().querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      ['退班', '處理中…'].includes(b.textContent!.trim()),
    )!;
  const radio = (label: string) =>
    [...el().querySelectorAll('label')]
      .find((l) => l.textContent!.includes(label))!
      .querySelector('input')!;
  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const fill = async (selector: string, value: string) => {
    const input = el().querySelector<HTMLInputElement>(selector)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle();
  };
  const open = async (over: Partial<WithdrawalPlan> = {}, failed?: string) => {
    plan
      .mockReset()
      .mockReturnValue(
        failed
          ? throwError(() => ({ error: { message: failed } }))
          : of({ data: { ...PLAN, ...over } }),
      );
    withdraw.mockReset().mockReturnValue(of({ data: { lastDay: '', due: 1500, refund: 0 } }));
    schedule.mockReset().mockReturnValue(of({ data: { shortBilledTo: null } }));
    cancelPlan.mockReset().mockReturnValue(of({ data: { shortBilledTo: '2027-01-31' } }));
    close.mockReset();
    TestBed.configureTestingModule({
      imports: [WithdrawDialogComponent],
      providers: [
        {
          provide: EnrollmentsService,
          useValue: {
            withdrawalPlan: plan,
            withdraw,
            scheduleWithdrawal: schedule,
            cancelScheduledWithdrawal: cancelPlan,
          },
        },
        { provide: DynamicDialogRef, useValue: { close } },
        {
          provide: DynamicDialogConfig,
          useValue: { data: { enrollment: { id: 'e1', studentName: '小華', className: '數學' } } },
        },
      ],
    });
    fixture = TestBed.createComponent(WithdrawDialogComponent);
    await settle();
  };

  it('吃過、還沒開帳的餐：寫出幾餐多少錢，算進總額；只有它也要寫總額', async () => {
    await open({ open: [BILL], unbilledMeals: { count: 10, amount: 800 } });
    expect(text()).toContain('另有 10 餐 800 元還沒開帳，照收。');
    expect(total()).toBe('還要收 2,300 元');
    TestBed.resetTestingModule();
    await open({ unbilledMeals: { count: 1, amount: 80 } });
    expect(total()).toBe('還要收 80 元');
    TestBed.resetTestingModule();
    await open({ open: [BILL] });
    expect(text()).not.toContain('還沒開帳');
  });

  it('預設只收已上的；沒寫原因不能送；送出的金額就是畫面上的，成功把合計帶回去', async () => {
    await open({ open: [BILL] });
    expect(text()).toContain('12 月學費');
    expect(text()).toContain('上了 3／8 堂・還沒繳');
    expect(total()).toBe('還要收 1,500 元');
    expect(submit().disabled).toBe(true);
    radio('全部照收').click();
    await settle();
    expect(total()).toBe('還要收 4,000 元');
    radio('只收已上的').click();
    await fill('#withdraw-reason', ' 搬家 ');
    submit().click();
    expect(withdraw).toHaveBeenCalledWith('e1', {
      lastDay: '2026-12-25',
      finishToday: false,
      reason: '搬家',
      invoices: [{ id: 'i1', choice: 'used', charge: 1500 }],
      cancelMeals: [],
    });
    expect(close).toHaveBeenCalledWith({ kind: 'withdrawn', due: 1500, refund: 0 });
  });

  it('結果一樣的選項只留一個：都上過沒有「只收已上的」，沒上過的預設不收', async () => {
    await open({
      open: [
        { ...BILL, usedAmount: 4000 },
        { ...BILL, id: 'i2', usedAmount: 0 },
      ],
    });
    const groups = [...el().querySelectorAll('[role="radiogroup"]')].map((g) =>
      [...g.querySelectorAll('label')].map((l) => l.textContent!.replace(/\s+/g, '')),
    );
    expect(groups).toEqual([
      ['全部照收4,000元', '都不收了0元'],
      ['都不收了0元', '全部照收4,000元'],
    ]);
    expect(total()).toBe('還要收 4,000 元');
  });

  it('同一張帳單有別的項目：照收，已繳的先抵；繳清沒上完的列出可以退多少', async () => {
    await open({
      open: [{ ...BILL, othersAmount: 1200, netPaid: 1000 }],
      refundable: [{ ...BILL, id: 'i2', type: 'session_pack', netPaid: 4000, refund: 2500 }],
    });
    expect(text()).toContain('同一張還有別的項目 1,200 元，照收');
    expect(text()).toContain('用掉 3 堂、剩 5 堂・已繳 4,000 元');
    expect(text()).toContain('這裡不會直接退錢');
    expect(total()).toBe('還要收 1,700 元，可以退 2,500 元');
  });

  it('餐：之後的預設取消、今天的留著；開進帳單的從那張扣', async () => {
    await open({
      open: [{ ...BILL, othersAmount: 160 }],
      meals: [
        { date: '2026-12-25', unitPrice: 80, invoiceId: null },
        { date: '2026-12-28', unitPrice: 80, invoiceId: 'i1' },
        { date: '2026-12-29', unitPrice: 80, invoiceId: null },
      ],
    });
    const checked = [...el().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(
      (i) => i.checked,
    );
    expect(checked).toEqual([false, true, true]);
    // 1,500＋160−80（取消）＋80（今天那餐）
    expect(total()).toBe('還要收 1,660 元');
    await fill('#withdraw-reason', '搬家');
    submit().click();
    expect(withdraw.mock.calls[0]![1]).toMatchObject({ cancelMeals: ['2026-12-28', '2026-12-29'] });
  });

  it('改日期重問伺服器，算好之前不能送；日期不行寫原因、不能送', async () => {
    await open({ open: [BILL] });
    await fill('#withdraw-reason', '搬家');
    const answer = new Subject<{ data: WithdrawalPlan }>();
    plan.mockReturnValueOnce(answer);
    await fill('#withdraw-last-day', '2026-12-12');
    expect(plan).toHaveBeenLastCalledWith('e1', { lastDay: '2026-12-12', finishToday: undefined });
    expect(submit().disabled).toBe(true);
    answer.next({
      data: { ...PLAN, lastDay: '2026-12-12', open: [{ ...BILL, usedAmount: 500 }] },
    });
    await settle();
    expect(total()).toBe('還要收 500 元');
    expect(submit().disabled).toBe(false);

    plan.mockReturnValueOnce(
      throwError(() => ({ error: { message: '最後上課日不能早於最後一次出席的那天' } })),
    );
    await fill('#withdraw-last-day', '2026-12-01');
    expect(text()).toContain('最後上課日不能早於最後一次出席的那天');
    expect(submit().disabled).toBe(true);
  });

  it('今天上過一堂、還有一堂：多問剩下的上不上；只剩還沒開始的課就不問', async () => {
    await open({ upcoming: ['17:00'], startedToday: true });
    expect(text()).toContain('今天 17:00 還有課');
    radio('會上完再走').click();
    await settle();
    expect(plan).toHaveBeenLastCalledWith('e1', { lastDay: '2026-12-25', finishToday: true });
    await fill('#withdraw-reason', '搬家');
    submit().click();
    expect(withdraw.mock.calls[0]![1]).toMatchObject({ finishToday: true });

    TestBed.resetTestingModule();
    await open({ upcoming: ['17:00'], lastDay: '2026-12-24' });
    expect(text()).toContain('今天 17:00 的課不上了');
    expect(text()).not.toContain('會上完再走 ');
    expect(el().querySelector('[aria-label="今天剩下的課"]')).toBeNull();
  });

  it('家長回報已轉帳還沒對帳：先提醒，不擋', async () => {
    await open({
      open: [BILL],
      pendingReports: [{ invoiceId: 'i1', amount: 4000, last5: '12345' }],
    });
    expect(text()).toContain('家長回報已轉帳：4,000 元，末五碼 12345。先到帳單對帳再辦退班');
  });

  it('送出時帳單剛變（409）：說明原因、換成新的金額，視窗留著', async () => {
    await open({ open: [BILL] });
    await fill('#withdraw-reason', '搬家');
    withdraw.mockReturnValueOnce(
      throwError(() => ({ status: 409, error: { message: '帳單剛剛有變動' } })),
    );
    plan.mockReturnValueOnce(of({ data: { ...PLAN, open: [{ ...BILL, usedAmount: 2000 }] } }));
    submit().click();
    await settle();
    expect(text()).toContain('帳單剛剛有變動');
    expect(total()).toBe('還要收 2,000 元');
    expect(close).not.toHaveBeenCalled();
    expect(submit().disabled).toBe(false);
  });

  it('一開始就退不了（還沒上過課）：只寫原因，沒有退班鈕', async () => {
    const message = '這筆報名還沒上過課，退班日會早於報名日。請改用「移除」';
    await open({}, message);
    expect(text()).toContain(message);
    expect(submit()).toBeUndefined();
  });

  describe('預定退班（#3405）', () => {
    const button = (label: string) =>
      [...el().querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent!.trim() === label,
      );
    const boxes = () =>
      [...el().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map((i) => i.checked);
    const LATER = { lastDay: '2027-01-31', maxDay: '2027-06-30' };
    const SCHEDULED = { lastDay: '2027-01-31', reason: '搬家', due: false };
    const MEALS = [
      { date: '2027-02-02', unitPrice: 80, invoiceId: 'i9' },
      { date: '2027-02-03', unitPrice: 80, invoiceId: null },
    ];

    it('選未來：只定日子、不寫合計；開進帳單的餐不列，寫明之後再算；按「預定退班」', async () => {
      await open({ open: [BILL] });
      expect(el().querySelector('#withdraw-last-day')!.getAttribute('max')).toBeNull();
      plan.mockReturnValueOnce(of({ data: { ...PLAN, ...LATER, meals: MEALS } }));
      await fill('#withdraw-last-day', '2027-01-31');
      expect(el().querySelector('#withdraw-last-day')!.getAttribute('max')).toBe('2027-06-30');
      expect(text()).toContain('上到 1/31，這之前照常上課。帳單先不動，2/1 自動退班');
      expect(text()).toContain('另外有 1 天的餐已經開進帳單，先不動');
      expect(boxes()).toEqual([true]);
      expect(total()).toBeUndefined();
      expect(button('取消預定')).toBeUndefined();
      await fill('#withdraw-reason', '搬家');
      button('預定退班')!.click();
      expect(withdraw).not.toHaveBeenCalled();
      expect(schedule).toHaveBeenCalledWith('e1', {
        lastDay: '2027-01-31',
        reason: '搬家',
        cancelMeals: ['2027-02-03'],
      });
      expect(close).toHaveBeenCalledWith({
        kind: 'scheduled',
        lastDay: '2027-01-31',
        shortBilledTo: null,
      });
    });

    it('已經預定：帶出原本的日期與原因，留下來的餐不會又被勾；改了日期才能存', async () => {
      await open({ ...LATER, scheduled: SCHEDULED, meals: MEALS });
      expect(text()).toContain('已經預定 1/31 退班');
      expect(el().querySelector<HTMLTextAreaElement>('#withdraw-reason')!.value).toBe('搬家');
      expect(boxes()).toEqual([false]);
      expect(button('改日期')!.disabled).toBe(true);
      plan.mockReturnValueOnce(
        of({ data: { ...PLAN, ...LATER, lastDay: '2027-02-28', scheduled: SCHEDULED } }),
      );
      await fill('#withdraw-last-day', '2027-02-28');
      expect(button('改日期')!.disabled).toBe(false);
    });

    it('取消預定：不用再填什麼，要補收的一起帶回去；失敗留在視窗裡', async () => {
      await open({ ...LATER, scheduled: SCHEDULED });
      cancelPlan.mockReturnValueOnce(throwError(() => ({ error: { message: '已經退班了' } })));
      button('取消預定')!.click();
      await settle();
      expect(text()).toContain('已經退班了');
      expect(close).not.toHaveBeenCalled();
      button('取消預定')!.click();
      expect(cancelPlan).toHaveBeenLastCalledWith('e1');
      expect(close).toHaveBeenCalledWith({ kind: 'cancelled', shortBilledTo: '2027-01-31' });
    });

    it('那天過了：不能取消，照平常算帳；開進帳單的餐預設取消，當時留下來的照留', async () => {
      await open({
        lastDay: '2026-12-24',
        maxDay: '2026-12-25',
        scheduled: { lastDay: '2026-12-24', reason: '搬家', due: true },
        open: [BILL],
        meals: MEALS,
      });
      expect(text()).toContain('12/24 上完，已經退班');
      expect(button('取消預定')).toBeUndefined();
      expect(boxes()).toEqual([true, false]);
      button('算完了')!.click();
      expect(withdraw).toHaveBeenCalledWith(
        'e1',
        expect.objectContaining({
          lastDay: '2026-12-24',
          reason: '搬家',
          cancelMeals: ['2027-02-02'],
        }),
      );
      expect(close).toHaveBeenCalledWith({ kind: 'withdrawn', due: 1500, refund: 0 });
    });
  });
});

describe('usageText', () => {
  it('按天計價扣掉沒來的堂要寫出來，讀滿整期的也是（#3402）', () => {
    const text = (used: number, missed: number) =>
      usageText({ type: 'tuition', usage: { used, total: 30, unit: 'day', missed } });
    expect(text(20, 1)).toBe('讀了 20／30 天，扣掉沒來的 1 堂');
    expect(text(30, 2)).toBe('讀了 30／30 天，扣掉沒來的 2 堂');
    expect(text(20, 0)).toBe('讀了 20／30 天');
  });
});
