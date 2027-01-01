import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, Subject, throwError } from 'rxjs';

import { EnrollmentsService, type WithdrawalPlan } from '@core/enrollments.service';
import { WithdrawDialogComponent } from './withdraw-dialog.component';

const NO_PAUSE = { suspended: 0, handled: 0 };
const BILL = {
  id: 'i1',
  invoiceNo: 'INV-1',
  type: 'tuition' as const,
  periodName: null,
  periodMonth: '2026-12-01',
  usage: { used: 3, total: 8, unit: 'session' as const, ...NO_PAUSE },
  amount: 4000,
  othersAmount: 0,
  netPaid: 0,
  maxWaive: 4000,
  laterSessions: 5,
};
const PLAN: WithdrawalPlan = {
  lastDay: '2026-12-25',
  startDay: null,
  noClass: false,
  minDay: '2026-12-10',
  maxDay: null,
  scheduled: null,
  finishToday: false,
  today: '2026-12-25',
  lastDayUntil: null,
  upcoming: [],
  startedToday: false,
  pendingReports: [],
  invoices: [],
  unbilled: [],
  pausedPeriods: [],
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
  /** 一張帳單（或沒開帳的月）標題下面那幾句，一句一行 */
  const lines = (box = '[data-invoice]') =>
    [...el().querySelectorAll(`${box} h4 + div > p`)].map((p) => p.textContent!.trim());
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
  const open = async (
    over: Partial<WithdrawalPlan> = {},
    failed?: string,
    code?: string,
    reason?: string,
  ) => {
    plan
      .mockReset()
      .mockReturnValue(
        failed
          ? throwError(() => ({ error: { error: code, message: failed } }))
          : of({ data: { ...PLAN, ...over } }),
      );
    withdraw.mockReset().mockReturnValue(of({ data: { lastDay: '', due: 1500, refund: 0 } }));
    schedule.mockReset().mockReturnValue(of({ data: { shortBilled: [] } }));
    cancelPlan
      .mockReset()
      .mockReturnValue(of({ data: { shortBilled: [{ hint: '1 月學費只算到 1/31' }] } }));
    close.mockReset();
    TestBed.configureTestingModule({
      imports: [WithdrawDialogComponent],
      providers: [
        provideRouter([]),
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
          useValue: {
            data: {
              enrollment: { id: 'e1', studentName: '小華', className: '數學', classId: 'c1' },
              reason,
            },
          },
        },
      ],
    });
    fixture = TestBed.createComponent(WithdrawDialogComponent);
    await settle();
  };

  it('帶原因進來（他不報了）：先填好、可以改（#3488）', async () => {
    await open({}, undefined, undefined, '他不報了');
    const input = el().querySelector<HTMLInputElement>('#withdraw-reason')!;
    expect(input.value).toBe('他不報了');
    await fill('#withdraw-reason', '搬家');
    expect(input.value).toBe('搬家');
  });

  const note = () => el().querySelector('label[for="withdraw-keep-note"]')?.textContent?.trim();

  it('吃過、還沒開帳的餐：寫出幾餐多少錢，算進總額；只有它也要寫總額（#3521）', async () => {
    // 每張都選好、原因寫了才出總額（#3578 第 2、7 點）
    const keepAll = async () => {
      await fill('#withdraw-reason', '搬家');
      radio('帳單不變').click();
      await settle();
      await fill('#withdraw-keep-note', '家長說照收');
    };
    await open({ invoices: [BILL], unbilledMeals: { count: 10, amount: 800 } });
    expect(text()).toContain('另有 10 餐 800 元還沒開帳，照收。');
    await keepAll();
    const before = total();
    TestBed.resetTestingModule();
    await open({ invoices: [BILL] });
    expect(text()).not.toContain('還沒開帳');
    await keepAll();
    const without = total();
    expect(Number(before!.replace(/\D/g, '')) - Number(without!.replace(/\D/g, ''))).toBe(800);
    TestBed.resetTestingModule();
    await open({ unbilledMeals: { count: 1, amount: 80 } });
    await fill('#withdraw-reason', '搬家');
    expect(total()).toBe('還要收 80 元');
  });

  it('每張帳單要選少收或帳單不變才能送；少收自己填，要寫原因（家長看不到）；送出的就是畫面上的（#3477）', async () => {
    await open({ invoices: [BILL] });
    expect(text()).toContain('12 月學費');
    expect(lines()).toEqual([
      '這張帳單一共算 8 堂課。',
      '到最後上課日，要算 3 堂（請假、缺席也算），還有 5 堂沒有上。',
      '學費 4,000 元，家長還沒有繳。',
    ]);
    expect(text()).not.toContain('只收已上的');
    expect(text()).not.toContain('都不收了');
    await fill('#withdraw-reason', ' 搬家 ');
    expect(submit().disabled).toBe(true);
    radio('少收').click();
    await settle();
    await fill('[data-testid="waive-i1"]', '2500');
    expect(note()).toBe('少收的原因（必填）');
    expect(text()).toContain('家長看不到');
    expect(submit().disabled).toBe(true);
    // 還差什麼寫在總額那個位置，原因寫了才換成總額（#3578 第 7 點）
    expect(total()).toBe('請先寫少收的原因');
    await fill('#withdraw-keep-note', '只上了三堂');
    expect(total()).toBe('還要收 1,500 元');
    submit().click();
    expect(withdraw).toHaveBeenCalledWith('e1', {
      lastDay: '2026-12-25',
      finishToday: false,
      reason: '搬家',
      invoices: [{ id: 'i1', waive: 2500, total: 4000, netPaid: 0 }],
      unbilled: [],
      keepNote: '只上了三堂',
      cancelMeals: [],
    });
    expect(close).toHaveBeenCalledWith({ kind: 'withdrawn', due: 1500, refund: 0 });
  });

  it('帳單一打開兩個選項都沒選（不預選）；原因都寫了也要選了才能送（擁有者 12-27）', async () => {
    await open({ invoices: [BILL] });
    const options = [...el().querySelectorAll<HTMLInputElement>('[role="radiogroup"] input')];
    expect(options).toHaveLength(2);
    expect(options.some((o) => o.checked)).toBe(false);
    expect(el().querySelector<HTMLInputElement>('[data-testid="waive-i1"]')).toBeNull();
    // 還沒選就是還沒選：沒有原因欄、不寫總額，底部寫還差哪張（#3578 第 2 點）
    expect(total()).toBe('請先寫為什麼要退班');
    await fill('#withdraw-reason', '搬家');
    expect(el().querySelector('#withdraw-keep-note')).toBeNull();
    expect(total()).toBe('請先選 12 月學費要不要少收');
    expect(text()).not.toContain('不少收的原因');
    expect(text()).not.toContain('沒有要再收或要退的錢');
    expect(submit().disabled).toBe(true);
    radio('帳單不變').click();
    await settle();
    expect(note()).toBe('不少收的原因（必填）');
    await fill('#withdraw-keep-note', '家長說照收');
    expect(submit().disabled).toBe(false);
  });

  it('繳了一部分：選項寫「退錢或少收」加小字、金額欄「退或少收多少」；上限分兩句、不寫平均記到各堂（#3578 第 1、3 點）', async () => {
    await open({ invoices: [{ ...BILL, netPaid: 1000 }] });
    const row = el().querySelector('[data-invoice="i1"]')!;
    expect(row.textContent).toContain('退錢或少收');
    expect(row.textContent).toContain('還沒繳的部分先少收，多繳的才退。');
    expect(row.textContent).toContain('不退也不少收，帳單不變');
    radio('退錢或少收').click();
    await settle();
    expect(el().querySelector('label[for="waive-i1"]')!.textContent?.trim()).toBe(
      '退或少收多少（元）',
    );
    expect(row.textContent).toContain('這張的學費最多可以退或少收 4,000 元。退班後還有 5 堂沒上。');
    expect(row.textContent).not.toContain('平均');
    await fill('#withdraw-reason', '搬家');
    expect(total()).toBe('請先填 12 月學費要退或少收多少');
    await fill('[data-testid="waive-i1"]', '3500');
    expect(note()).toBe('退錢或少收的原因（必填）');
  });

  it('看不出堂數的（手動開）金額先不變、叫他退班後到帳單退；學費已經 0 元的照寫；真的算完才寫金額不變（#3578 第 4 點）', async () => {
    await open({
      invoices: [
        {
          ...BILL,
          id: 'm1',
          periodMonth: null,
          usage: { used: 0, total: 0, unit: 'session', ...NO_PAUSE },
          laterSessions: 0,
        },
        { ...BILL, id: 'z1', amount: 0, maxWaive: 0, laterSessions: 0 },
        {
          ...BILL,
          id: 'd1',
          usage: { used: 8, total: 8, unit: 'session', ...NO_PAUSE },
          laterSessions: 0,
        },
        // 手動開、學費也已經 0 元：沒有錢可退，不叫他去退費
        {
          ...BILL,
          id: 'm0',
          periodMonth: null,
          amount: 0,
          maxWaive: 0,
          usage: { used: 0, total: 0, unit: 'session', ...NO_PAUSE },
          laterSessions: 0,
        },
      ],
    });
    const of = (id: string) => el().querySelector(`[data-invoice="${id}"]`)!.textContent!;
    expect(of('m1')).toContain(
      '系統看不出他上了幾堂，所以金額先不變。要退錢的話，退班以後請到帳單按「退費」。',
    );
    expect(of('m1')).not.toContain('算完了');
    expect(of('z1')).toContain('這張帳單是 0 元，不用繳。');
    expect(of('d1')).toContain('這張帳單的課都算完了，金額不變。');
    expect(of('d1').split('金額不變')).toHaveLength(2);
    // 都不用選，不叫他一張一張看
    expect(text()).not.toContain('請一張一張看');
    expect(of('m0')).toContain('這張帳單是 0 元，不用繳。');
    expect(of('m0')).not.toContain('退費');
    expect(el().querySelectorAll('[role="radiogroup"]')).toHaveLength(0);
  });

  describe('停權沒來的堂分開寫（#3580）', () => {
    const bill = (usage: Partial<typeof BILL.usage>, more: Partial<typeof BILL> = {}) => ({
      ...BILL,
      laterSessions: 0,
      ...more,
      usage: { ...BILL.usage, total: 8, ...usage },
    });
    const shown = () => el().querySelector('[data-invoice="i1"]')!.textContent!;

    const period = { billingPeriodId: null, periodName: null, billedSessions: 6 };
    const usageLines = (box?: string) => lines(box).filter((l) => !l.startsWith('學費'));

    it('停權＋後面還有課：算幾堂、停權、還沒上分開寫，可以選少收', async () => {
      await open({ invoices: [bill({ used: 3, suspended: 2 }, { laterSessions: 3 })] });
      expect(usageLines()).toEqual([
        '這張帳單一共算 8 堂課。',
        '到最後上課日，要算 3 堂（請假、缺席也算）。',
        '有 2 堂因為停權沒有來，還有 3 堂沒有上。',
      ]);
      radio('少收').click();
      await settle();
      await fill('[data-testid="waive-i1"]', '3');
      expect(shown()).toContain('少收 3 元');
    });

    it('整張都是停權的寫一句；一堂都還沒算的不寫 0 堂', async () => {
      await open({ invoices: [bill({ used: 0, total: 1, suspended: 1 })] });
      expect(usageLines()).toEqual(['這張帳單一共算 1 堂課，因為停權沒有來。']);
      TestBed.resetTestingModule();
      await open({ invoices: [bill({ used: 0 }, { laterSessions: 8 })] });
      expect(usageLines()).toEqual(['這張帳單一共算 8 堂課。', '到最後上課日，還有 8 堂沒有上。']);
    });

    it('按天＋停權：天數沒扣停權，另外寫這幾天裡有幾堂；天數讀滿一樣可以選', async () => {
      const day = { total: 31, unit: 'day' as never, suspended: 4 };
      await open({ invoices: [bill({ ...day, used: 20 })] });
      expect(usageLines()).toEqual([
        '這張帳單一共算 31 天，到最後上課日是 20 天。',
        '這 20 天裡，有 4 堂課因為停權沒有來。',
      ]);
      TestBed.resetTestingModule();
      await open({ invoices: [bill({ ...day, used: 31 })] });
      expect(el().querySelectorAll('[role="radiogroup"]')).toHaveLength(1);
      expect(shown()).not.toContain('算完了');
    });

    it('之前決定過、都算完：寫金額不變、不再問，不把沒來的算進去', async () => {
      await open({ invoices: [bill({ used: 8, handled: 4 })] });
      expect(usageLines()).toEqual([
        '這張帳單的課都算完了，金額不變。',
        '有 4 堂因為停權沒有來，之前已經決定過怎麼算了。',
      ]);
      expect(el().querySelectorAll('[role="radiogroup"]')).toHaveLength(0);
    });

    it('之前決定過、這次還要選：要算的先扣掉決定過的；又有新的停權寫「另外」', async () => {
      await open({ invoices: [bill({ used: 4, handled: 1 }, { laterSessions: 4 })] });
      expect(usageLines()).toEqual([
        '這張帳單一共算 8 堂課。',
        '到最後上課日，要算 3 堂（請假、缺席也算），還有 4 堂沒有上。',
        '有 1 堂因為停權沒有來，之前已經決定過怎麼算了。',
      ]);
      expect(el().querySelectorAll('[role="radiogroup"]')).toHaveLength(1);
      TestBed.resetTestingModule();
      await open({ invoices: [bill({ used: 4, handled: 1, suspended: 2 })] });
      expect(usageLines().slice(1)).toEqual([
        '到最後上課日，要算 3 堂（請假、缺席也算）。',
        '有 2 堂因為停權沒有來，還有 2 堂沒有上。',
        '另外有 1 堂也是因為停權沒有來，之前已經決定過怎麼算了。',
      ]);
    });

    it('沒有錢可以少收、但還有課沒上：照一般那句寫堂數，不寫算完了', async () => {
      await open({ invoices: [bill({ used: 3 }, { maxWaive: 0, laterSessions: 5 })] });
      expect(el().querySelectorAll('[role="radiogroup"]')).toHaveLength(0);
      expect(usageLines()).toEqual([
        '這張帳單一共算 8 堂課。',
        '到最後上課日，要算 3 堂（請假、缺席也算），還有 5 堂沒有上。',
      ]);
      TestBed.resetTestingModule();
      await open({ invoices: [bill({ used: 8 }, { maxWaive: 0, laterSessions: 2 })] });
      expect(shown()).not.toContain('算完了');
      TestBed.resetTestingModule();
      // 班延期、學費還掛在開課以前那期（#3529）：一天都沒算到，後面也沒有堂
      const notOpen = { used: 0, total: 31, unit: 'day' as never };
      await open({ invoices: [bill(notOpen, { maxWaive: 0 })] });
      expect(usageLines()).toEqual(['這張帳單一共算 31 天，到最後上課日是 0 天。']);
    });

    it('已經開帳、後面的課還沒排：寫看不出一共有幾堂，不寫看不出他上了幾堂', async () => {
      await open({ invoices: [bill({ used: 4, total: 0, suspended: 3 })] });
      expect(usageLines()).toEqual([
        '要算 4 堂（請假、缺席也算）。',
        '有 3 堂因為停權沒有來。',
        '後面的課還沒有排，所以看不出一共有幾堂。',
      ]);
    });

    it('還沒開帳、月中加入：他有幾堂用他自己的，不寫還有幾堂沒上；沒停權的寫一句', async () => {
      await open({
        unbilled: [
          { ...period, periodMonth: '2026-11-01', usage: bill({ used: 2, suspended: 2 }).usage },
          { ...period, periodMonth: '2026-12-01', usage: bill({ used: 1 }).usage },
        ],
      });
      expect(lines('[data-unbilled="2026-11-01"]')).toEqual([
        '11 月這班一共 8 堂課，他有 4 堂：要算 2 堂（請假、缺席也算），有 2 堂因為停權沒有來。',
      ]);
      expect(lines('[data-unbilled="2026-12-01"]')).toEqual([
        '12 月這班一共 8 堂課，要算他 1 堂（請假、缺席也算）。',
      ]);
    });

    it('還沒開帳：按天的；後面的課還沒排寫看不出一共有幾堂，不寫看不出他上了幾堂', async () => {
      const day = { used: 20, total: 31, unit: 'day' as never, suspended: 4 };
      await open({
        unbilled: [
          { ...period, periodMonth: '2026-11-01', usage: bill(day).usage },
          {
            ...period,
            periodMonth: '2026-12-01',
            usage: bill({ used: 4, total: 0, suspended: 3 }).usage,
          },
        ],
      });
      expect(lines('[data-unbilled="2026-11-01"]')).toEqual([
        '11 月這班一共 31 天，要算他 20 天。',
        '這 20 天裡，有 4 堂課因為停權沒有來。',
      ]);
      expect(lines('[data-unbilled="2026-12-01"]')).toEqual([
        '要算 4 堂（請假、缺席也算）。',
        '有 3 堂因為停權沒有來。',
        '後面的課還沒有排，所以看不出一共有幾堂。',
      ]);
    });

    it('整段停權的寫一行，多個用「、」接；最後上課日在那個月中間才寫「到最後上課日」', async () => {
      const line = () => el().querySelector('[data-testid="withdraw-paused"]')!.textContent;
      const month = (periodMonth: string) => ({
        periodMonth,
        billingPeriodId: null,
        periodName: null,
      });
      await open({ pausedPeriods: [month('2026-11-01'), month('2026-12-01')] });
      expect(line()).toBe('到最後上課日，11 月、12 月他的課都因為停權沒有來，所以不用開帳單。');
      TestBed.resetTestingModule();
      await open({ lastDay: '2026-12-31', pausedPeriods: [month('2026-12-01')] });
      expect(line()).toBe('12 月他的課都因為停權沒有來，所以不用開帳單。');
      TestBed.resetTestingModule();
      await open({
        pausedPeriods: [{ periodMonth: null, billingPeriodId: 'p', periodName: '寒假班' }],
      });
      expect(line()).toBe('到最後上課日，寒假班他的課都因為停權沒有來，所以不用開帳單。');
    });

    it('沒有整段停權的：那一行不出現', async () => {
      await open({ invoices: [BILL] });
      expect(el().querySelector('[data-testid="withdraw-paused"]')).toBeNull();
    });
  });

  it('多少錢、家長繳了沒：四種繳費各一句；還有別的項目的都以「整張帳單」開頭（#3580）', async () => {
    const money = async (more: Partial<typeof BILL>) => {
      TestBed.resetTestingModule();
      await open({ invoices: [{ ...BILL, ...more }] });
      return lines().slice(2);
    };
    expect(await money({})).toEqual(['學費 4,000 元，家長還沒有繳。']);
    expect(await money({ netPaid: 4000 })).toEqual(['學費 4,000 元，家長已經繳清了。']);
    expect(await money({ netPaid: 1000 })).toEqual(['學費 4,000 元，家長已經繳了 1,000 元。']);
    expect(await money({ netPaid: 4800 })).toEqual([
      '學費 4,000 元，家長已經繳了 4,800 元，比帳單多 800 元。',
    ]);
    const others = '這班的學費 4,000 元，同一張帳單還有其他項目 1,200 元。';
    expect(await money({ othersAmount: 1200 })).toEqual([others, '整張帳單家長還沒有繳。']);
    expect(await money({ othersAmount: 1200, netPaid: 5200 })).toEqual([
      others,
      '整張帳單家長已經繳清了。',
    ]);
    expect(await money({ othersAmount: 1200, netPaid: 5300 })).toEqual([
      others,
      '整張帳單家長已經繳了 5,300 元，比帳單多 100 元。',
    ]);
    // 別的項目是折扣（負的）不寫那句，繳清看整張
    expect(await money({ othersAmount: -500, netPaid: 3500 })).toEqual([
      '學費 4,000 元，家長已經繳清了。',
    ]);
    // 整張 0 元不寫「還沒有繳」
    expect(await money({ amount: 0 })).toEqual(['這張帳單是 0 元，不用繳。']);
  });

  it('便當開在這張、列在下面：寫勾了會從這張扣；開在別張的不寫（#3580）', async () => {
    const meal = (invoiceId: string) => [{ date: '2026-12-28', unitPrice: 80, invoiceId }];
    const note = '下面打勾取消的便當，會從這張帳單扣掉。';
    await open({ invoices: [{ ...BILL, othersAmount: 80 }], meals: meal('i1') });
    expect(lines()).toContain(note);
    TestBed.resetTestingModule();
    await open({ invoices: [{ ...BILL, othersAmount: 80 }], meals: meal('i9') });
    expect(text()).not.toContain(note);
  });

  it('堂數用完的、看不出用了幾堂的：各寫各的，「退費」用粗體（#3580）', async () => {
    const pack = { ...BILL, type: 'session_pack' as const, laterSessions: 0 };
    await open({
      invoices: [
        { ...pack, netPaid: 4000, usage: { ...BILL.usage, used: 8 } },
        { ...pack, id: 'i3', othersAmount: 800, netPaid: 4800 },
        { ...pack, id: 'i2', usage: { ...BILL.usage, used: 0, total: 0 } },
      ],
    });
    expect(lines('[data-invoice="i1"]')).toEqual([
      '這包的堂數都用完了，金額不變。',
      '這包堂數 4,000 元，家長已經繳清了。',
    ]);
    expect(lines('[data-invoice="i3"]').slice(1)).toEqual([
      '這包堂數 4,000 元，同一張帳單還有其他項目 800 元。',
      '整張帳單家長已經繳清了。',
    ]);
    expect(lines('[data-invoice="i2"]').slice(0, 2)).toEqual([
      '系統看不出用了幾堂，所以金額先不變。',
      '要退錢的話，退班以後請到帳單按「退費」。',
    ]);
    expect(el().querySelector('[data-invoice="i2"] p .font-semibold')!.textContent).toBe(
      '「退費」',
    );
  });

  it('堂數制選退：寫剩下的堂會一起收回（#3578 第 5 點）', async () => {
    await open({
      invoices: [{ ...BILL, type: 'session_pack', netPaid: 4000, laterSessions: 0 }],
    });
    radio('退錢').click();
    await settle();
    expect(el().querySelector('[data-invoice="i1"]')!.textContent).toContain(
      '這張的堂數最多可以退 4,000 元。剩下的 5 堂會一起收回。',
    );
  });

  it('最後上課日是過去：寫他上到這一天（含當天）；兩格原因下面都寫家長看不到，為什麼退班在最上面（#3578 第 6、8 點）', async () => {
    await open({ lastDay: '2026-12-20', invoices: [BILL] });
    expect(text()).toContain('他上到這一天（含當天）。這天以後如果有登記缺席，會自動拿掉。');
    const labels = [...el().querySelectorAll('label')].map((l) => l.textContent!.trim());
    expect(labels.indexOf('為什麼退班（必填）')).toBeLessThan(labels.indexOf('最後上課日'));
    radio('帳單不變').click();
    await settle();
    expect(text().split('家長看不到')).toHaveLength(3);
  });

  it('同一張還有別班的錢：送出的應繳含別班的（跟伺服器比的是整張）', async () => {
    await open({ invoices: [{ ...BILL, othersAmount: 1200, netPaid: 1000 }] });
    await fill('#withdraw-reason', '搬家');
    radio('帳單不變').click();
    await settle();
    await fill('#withdraw-keep-note', '家長說照收');
    submit().click();
    expect(withdraw.mock.calls[0]![1]).toMatchObject({
      invoices: [{ id: 'i1', waive: null, total: 5200, netPaid: 1000 }],
    });
  });

  it('少收的金額：整數、不超過這班剩下的學費、不少於之後的堂數；不對就寫原因、不能送', async () => {
    await open({ invoices: [BILL] });
    await fill('#withdraw-reason', '搬家');
    radio('少收').click();
    await settle();
    expect(total()).toBe('請先填 12 月學費要少收多少');
    for (const [typed, message] of [
      ['3', '之後還有 5 堂，每堂至少 1 元，最少 5 元'],
      ['4001', '最多 4,000 元'],
      ['1.5', '請填大於 0 的整數'],
      ['0', '請填大於 0 的整數'],
    ]) {
      await fill('[data-testid="waive-i1"]', typed!);
      expect(text()).toContain(message);
      expect(total()).toBe(`12 月學費：${message}`);
      expect(submit().disabled).toBe(true);
    }
    await fill('[data-testid="waive-i1"]', '5');
    await fill('#withdraw-keep-note', '只上了三堂');
    expect(submit().disabled).toBe(false);
  });

  it('帳單不變而還有課沒上要寫原因；課都算完的不問', async () => {
    await open({
      invoices: [
        BILL,
        {
          ...BILL,
          id: 'i2',
          usage: { used: 8, total: 8, unit: 'session', ...NO_PAUSE },
          laterSessions: 0,
        },
      ],
    });
    expect(el().querySelectorAll('[role="radiogroup"]')).toHaveLength(1);
    expect(el().querySelector('[data-invoice="i2"]')!.textContent).toContain(
      '這張帳單的課都算完了，金額不變。',
    );
    await fill('#withdraw-reason', '搬家');
    radio('帳單不變').click();
    await settle();
    expect(note()).toBe('不少收的原因（必填）');
    expect(submit().disabled).toBe(true);
    await fill('#withdraw-keep-note', '家長說照收');
    submit().click();
    expect(withdraw.mock.calls[0]![1]).toMatchObject({
      invoices: [
        { id: 'i1', waive: null, total: 4000, netPaid: 0 },
        { id: 'i2', waive: null, total: 4000, netPaid: 0 },
      ],
      keepNote: '家長說照收',
    });
  });

  it('已繳清的也在這裡填；別的項目照收、已繳的先抵；多繳的寫可以退、這裡不直接退', async () => {
    await open({
      invoices: [
        { ...BILL, othersAmount: 1200, netPaid: 1000 },
        { ...BILL, id: 'i2', type: 'session_pack', netPaid: 4000 },
      ],
    });
    expect(text()).toContain(
      '這班的學費 4,000 元，同一張帳單還有其他項目 1,200 元。整張帳單家長已經繳了 1,000 元。',
    );
    expect(text()).toContain('這包可以用 8 堂，用掉 3 堂，還剩 5 堂。');
    const [first, second] = [...el().querySelectorAll('[role="radiogroup"]')];
    first!.querySelectorAll('input')[1]!.click();
    second!.querySelectorAll('input')[0]!.click();
    await settle();
    await fill('[data-testid="waive-i2"]', '2500');
    expect(el().querySelector('[data-testid="split-i2"]')?.textContent?.trim()).toBe('退 2,500 元');
    // 一張照收、一張退：原因標題寫「帳單這樣處理的原因」（#3578 第 2 點）
    expect(note()).toBe('帳單這樣處理的原因（必填）');
    await fill('#withdraw-reason', '搬家');
    await fill('#withdraw-keep-note', '家長說照收');
    expect(total()).toContain('還要收 4,200 元，可以退 2,500 元');
    // 「錢不會自動退」只在底部寫一次（#3578 第 8 點）
    expect(total()).toContain('錢不會自動退，要還給家長後到帳單記退費。');
    expect(text().split('錢不會自動退')).toHaveLength(2);
  });

  it('填完寫「少收 X 元、退 Y 元」：拿整張（含別班）比，還沒繳的先少收、超過的才退（#3578 第 1 點）', async () => {
    const split = () => el().querySelector('[data-testid="split-i1"]')?.textContent?.trim();
    // 整張 5,200（含別班 1,200）、已繳 1,200：少收 1,000 退不到錢
    await open({ invoices: [{ ...BILL, othersAmount: 1200, netPaid: 1200 }] });
    el().querySelector('[role="radiogroup"]')!.querySelectorAll('input')[0]!.click();
    await settle();
    expect(split()).toBeUndefined();
    await fill('[data-testid="waive-i1"]', '1000');
    expect(split()).toBe('少收 1,000 元');
    // 整張 4,000、已繳 3,000：填 1,500 → 先少收還欠的 1,000，其餘 500 退
    TestBed.resetTestingModule();
    await open({ invoices: [{ ...BILL, netPaid: 3000 }] });
    radio('退錢或少收').click();
    await settle();
    await fill('[data-testid="waive-i1"]', '1500');
    expect(split()).toBe('少收 1,000 元、退 500 元');
  });

  it('還沒開帳的月份：上過幾堂、填要收多少（0 也開單，要寫不收的原因）', async () => {
    const NOV = {
      periodMonth: '2026-11-01',
      billingPeriodId: null,
      periodName: null,
      usage: { used: 4, total: 8, unit: 'session' as const, ...NO_PAUSE },
      billedSessions: 4,
    };
    await open({ unbilled: [NOV] });
    expect(text()).toContain('11 月這班一共 8 堂課，要算他 4 堂（請假、缺席也算）。');
    expect(text()).toContain('按下「退班」就會一起開好');
    await fill('#withdraw-reason', '搬家');
    expect(submit().disabled).toBe(true);
    await fill('[data-testid="unbilled-2026-11-01"]', 'abc');
    expect(text()).toContain('請填 0 或正整數');
    expect(submit().disabled).toBe(true);
    await fill('[data-testid="unbilled-2026-11-01"]', '0');
    expect(note()).toBe('不收的原因（必填）');
    expect(submit().disabled).toBe(true);
    await fill('[data-testid="unbilled-2026-11-01"]', '1500');
    expect(note()).toBeUndefined();
    expect(total()).toBe('還要收 1,500 元');
    submit().click();
    expect(withdraw.mock.calls[0]![1]).toMatchObject({
      unbilled: [{ periodMonth: '2026-11-01', billingPeriodId: null, amount: 1500 }],
      keepNote: null,
    });
  });

  it('餐：之後的預設取消、今天的留著；開進帳單的從那張扣', async () => {
    await open({
      invoices: [{ ...BILL, othersAmount: 160 }],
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
    radio('少收').click();
    await settle();
    await fill('[data-testid="waive-i1"]', '2500');
    await fill('#withdraw-keep-note', '只上了三堂');
    await fill('#withdraw-reason', '搬家');
    expect(text()).toContain(
      '這幾天他在這間分校沒有別的課了。打勾的會取消；沒有打勾的會照原本的安排，不取消。',
    );
    // 1,500＋160−80（取消）＋80（今天那餐）
    expect(total()).toBe('還要收 1,660 元');
    submit().click();
    expect(withdraw.mock.calls[0]![1]).toMatchObject({ cancelMeals: ['2026-12-28', '2026-12-29'] });
  });

  describe('「（含取消的餐）」只在可以退的那張真的有取消的餐才寫（#3603 二讀）', () => {
    const pick = (id: string, label: string) =>
      [...el().querySelectorAll(`[data-invoice="${id}"] label`)]
        .find((l) => l.textContent!.includes(label))!
        .querySelector('input')!
        .click();
    const MEAL = (invoiceId: string) => [{ date: '2026-12-28', unitPrice: 80, invoiceId }];

    it('餐在可以退的那張：寫', async () => {
      await open({ invoices: [{ ...BILL, othersAmount: 80, netPaid: 4080 }], meals: MEAL('i1') });
      await fill('#withdraw-reason', '搬家');
      pick('i1', '退錢');
      await settle();
      await fill('[data-testid="waive-i1"]', '1000');
      await fill('#withdraw-keep-note', '家長要退');
      // 4,000−1,000＋80−80（取消）−4,080
      expect(total()).toContain('可以退 1,080 元（含取消的餐）');
    });

    it('餐開在別張帳單：不寫', async () => {
      await open({ invoices: [{ ...BILL, netPaid: 4000 }], meals: MEAL('i9') });
      await fill('#withdraw-reason', '搬家');
      pick('i1', '退錢');
      await settle();
      await fill('[data-testid="waive-i1"]', '1000');
      await fill('#withdraw-keep-note', '家長要退');
      expect(total()).toContain('可以退 1,000 元');
      expect(total()).not.toContain('含取消的餐');
    });

    it('餐在減完還欠錢的那張、可以退的是另一張：不寫', async () => {
      await open({
        invoices: [
          { ...BILL, othersAmount: 80 },
          { ...BILL, id: 'i2', invoiceNo: 'INV-2', periodMonth: '2026-11-01', netPaid: 4000 },
        ],
        meals: MEAL('i1'),
      });
      await fill('#withdraw-reason', '搬家');
      pick('i1', '帳單不變');
      pick('i2', '退錢');
      await settle();
      await fill('[data-testid="waive-i2"]', '500');
      await fill('#withdraw-keep-note', '11 月退一點');
      expect(total()).toContain('還要收 4,000 元，可以退 500 元');
      expect(total()).not.toContain('含取消的餐');
    });
  });

  describe('#3603 突變補的測試', () => {
    const pick = (id: string, label: string) =>
      [...el().querySelectorAll(`[data-invoice="${id}"] label`)]
        .find((l) => l.textContent!.includes(label))!
        .querySelector('input')!
        .click();
    const row = (id: string) => el().querySelector(`[data-invoice="${id}"]`)!.textContent!;
    const NOV = {
      periodMonth: '2026-11-01',
      billingPeriodId: null,
      periodName: null,
      usage: { used: 4, total: 8, unit: 'session' as const, ...NO_PAUSE },
      billedSessions: 4,
    };
    const NOV_BILL = { ...BILL, id: 'i2', invoiceNo: 'INV-2', periodMonth: '2026-11-01' };

    it('W12 少收 X、退 Y 拿整張比：學費 4,000＋別班 1,200、已繳 4,500，填 1,000 → 少收 700 元、退 300 元', async () => {
      await open({ invoices: [{ ...BILL, othersAmount: 1200, netPaid: 4500 }] });
      pick('i1', '退錢或少收');
      await settle();
      await fill('[data-testid="waive-i1"]', '1000');
      expect(el().querySelector('[data-testid="split-i1"]')?.textContent?.trim()).toBe(
        '少收 700 元、退 300 元',
      );
    });

    it('W10 繳清與否看整張：學費 4,000＋別班 1,200、已繳 4,000 → 退錢或少收，不是退錢', async () => {
      await open({ invoices: [{ ...BILL, othersAmount: 1200, netPaid: 4000 }] });
      expect(row('i1')).toContain('退錢或少收');
      expect(row('i1')).toContain('還沒繳的部分先少收，多繳的才退。');
    });

    it('W19 一毛沒繳：選項是少收／不少收，沒有「不退」', async () => {
      await open({ invoices: [BILL] });
      expect(row('i1')).toContain('不少收，帳單不變');
      expect(row('i1')).not.toContain('不退');
      expect(row('i1')).not.toContain('退錢');
    });

    it('W2 兩張只選一張：沒有原因欄，底部寫還沒選另一張', async () => {
      await open({ invoices: [BILL, NOV_BILL] });
      await fill('#withdraw-reason', '搬家');
      pick('i1', '帳單不變');
      await settle();
      expect(note()).toBeUndefined();
      expect(total()).toBe('請先選 11 月學費要不要少收');
      expect(submit().disabled).toBe(true);
    });

    it('W3、W8 帳單選好、沒開帳的月空著：沒有原因欄，底部寫還沒填要收多少', async () => {
      await open({ invoices: [BILL], unbilled: [NOV] });
      await fill('#withdraw-reason', '搬家');
      pick('i1', '帳單不變');
      await settle();
      expect(note()).toBeUndefined();
      expect(total()).toBe('請先填 11 月學費要收多少');
      expect(submit().disabled).toBe(true);
    });

    it('W14 一張照收＋沒開帳的月填 0：帳單這樣處理的原因', async () => {
      await open({ invoices: [BILL], unbilled: [NOV] });
      await fill('#withdraw-reason', '搬家');
      pick('i1', '帳單不變');
      await settle();
      await fill('[data-testid="unbilled-2026-11-01"]', '0');
      expect(note()).toBe('帳單這樣處理的原因（必填）');
    });

    it('W15 只有一張課都算完的：沒有原因欄，寫了退班原因就能送', async () => {
      await open({
        invoices: [
          { ...BILL, usage: { used: 8, total: 8, unit: 'session', ...NO_PAUSE }, laterSessions: 0 },
        ],
      });
      await fill('#withdraw-reason', '搬家');
      expect(note()).toBeUndefined();
      expect(submit().disabled).toBe(false);
    });
  });

  it('改日期重問伺服器，算好之前不能送；日期不行寫原因、不能送', async () => {
    await open({ invoices: [BILL] });
    await fill('#withdraw-reason', '搬家');
    radio('帳單不變').click();
    await settle();
    await fill('#withdraw-keep-note', '家長說照收');
    const answer = new Subject<{ data: WithdrawalPlan }>();
    plan.mockReturnValueOnce(answer);
    await fill('#withdraw-last-day', '2026-12-12');
    expect(plan).toHaveBeenLastCalledWith('e1', { lastDay: '2026-12-12', finishToday: undefined });
    expect(submit().disabled).toBe(true);
    expect(total()).toBe('重新計算中…');
    answer.next({
      data: { ...PLAN, lastDay: '2026-12-12', invoices: [{ ...BILL, netPaid: 3500 }] },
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
      invoices: [BILL],
      pendingReports: [{ invoiceId: 'i1', amount: 4000, last5: '12345' }],
    });
    expect(text()).toContain('家長回報已轉帳：4,000 元，末五碼 12345。先到帳單對帳再辦退班');
  });

  it('送出時帳單剛變（409）：說明原因、換成新的金額，視窗留著', async () => {
    await open({ invoices: [BILL] });
    await fill('#withdraw-reason', '搬家');
    radio('帳單不變').click();
    await settle();
    await fill('#withdraw-keep-note', '家長說照收');
    withdraw.mockReturnValueOnce(
      throwError(() => ({ status: 409, error: { message: '帳單剛剛有變動' } })),
    );
    plan.mockReturnValueOnce(of({ data: { ...PLAN, invoices: [{ ...BILL, netPaid: 1000 }] } }));
    submit().click();
    await settle();
    expect(text()).toContain('帳單剛剛有變動');
    expect(total()).toBe('還要收 3,000 元');
    expect(close).not.toHaveBeenCalled();
    expect(submit().disabled).toBe(false);
  });

  describe('繳過錢、還沒開始上（#3539）', () => {
    const NOT_STARTED = {
      startDay: '2027-01-10',
      noClass: true,
      lastDay: '2026-12-24',
      minDay: '2027-01-10',
      invoices: [
        {
          ...BILL,
          netPaid: 4000,
          usage: { used: 0, total: 8, unit: 'session' as const, ...NO_PAUSE },
        },
      ],
    };

    it('預選一堂都不上：不出現日期欄，送旗標不送日期', async () => {
      await open(NOT_STARTED);
      expect(radio('一堂都不上，現在退班').checked).toBe(true);
      expect(el().querySelector('#withdraw-last-day')).toBeNull();
      expect(text()).toContain('1/10 才開始上課，還沒上過。');
      await fill('#withdraw-reason', '搬家');
      // 整張繳清：選項寫「退錢／不退，帳單不變」、金額欄寫「退多少」（#3578 第 1 點）
      expect(radio('不退，帳單不變')).toBeTruthy();
      radio('退錢').click();
      await settle();
      expect(el().querySelector('label[for="waive-i1"]')!.textContent?.trim()).toBe('退多少（元）');
      await fill('[data-testid="waive-i1"]', '4000');
      expect(note()).toBe('退錢的原因（必填）');
      await fill('#withdraw-keep-note', '還沒開始上');
      expect(total()).toContain('可以退 4,000 元');
      submit().click();
      const sent = withdraw.mock.calls[0]![1];
      expect(sent).toMatchObject({ noClass: true, invoices: [{ id: 'i1', waive: 4000 }] });
      expect(sent).not.toHaveProperty('lastDay');
    });

    it('今天才開始的寫「今天」，不寫日期', async () => {
      await open({ ...NOT_STARTED, startDay: PLAN.today, minDay: PLAN.today });
      expect(text()).toContain('今天才開始上課，還沒上過。');
    });

    it('改選上到某一天：從開始日問起、出現日期欄；改回來再問一次一堂都不上', async () => {
      await open(NOT_STARTED);
      plan.mockReturnValueOnce(
        of({ data: { ...PLAN, ...NOT_STARTED, noClass: false, lastDay: '2027-01-10' } }),
      );
      radio('上到某一天').click();
      await settle();
      expect(plan.mock.lastCall).toEqual(['e1', { lastDay: '2027-01-10', finishToday: undefined }]);
      expect(el().querySelector<HTMLInputElement>('#withdraw-last-day')!.value).toBe('2027-01-10');
      radio('一堂都不上').click();
      await settle();
      expect(plan.mock.lastCall).toEqual(['e1', { noClass: true }]);
      expect(el().querySelector('#withdraw-last-day')).toBeNull();
    });

    it('送出時課已經開始（409）：換成一般退班，出現日期欄、不再問這題', async () => {
      await open(NOT_STARTED);
      await fill('#withdraw-reason', '搬家');
      radio('帳單不變').click();
      await settle();
      await fill('#withdraw-keep-note', '家長說照收');
      withdraw.mockReturnValueOnce(
        throwError(() => ({ status: 409, error: { message: '剛剛有變動' } })),
      );
      plan.mockReturnValueOnce(of({ data: PLAN }));
      submit().click();
      await settle();
      expect(text()).toContain('剛剛有變動');
      expect(text()).not.toContain('一堂都不上');
      expect(el().querySelector<HTMLInputElement>('#withdraw-last-day')!.value).toBe('2026-12-25');
    });
  });

  it('其他人不問一堂都不上', async () => {
    await open();
    expect(text()).not.toContain('一堂都不上');
    expect(el().querySelector('#withdraw-last-day')).not.toBeNull();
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
      await open({ invoices: [BILL] });
      expect(el().querySelector('#withdraw-last-day')!.getAttribute('max')).toBeNull();
      plan.mockReturnValueOnce(of({ data: { ...PLAN, ...LATER, meals: MEALS } }));
      await fill('#withdraw-last-day', '2027-01-31');
      expect(el().querySelector('#withdraw-last-day')!.getAttribute('max')).toBe('2027-06-30');
      expect(text()).toContain('最後一天是 1/31，當天有課照上。帳單先不動，2/1 自動退班');
      expect(text()).toContain('另外有 1 天的餐已經開進帳單，先不動');
      expect(boxes()).toEqual([true]);
      expect(button('取消預定')).toBeUndefined();
      await fill('#withdraw-reason', '搬家');
      // 不寫合計
      expect(total()).toBeUndefined();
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
        shortBilled: [],
      });
    });

    it('已經預定：帶出原本的日期與原因，留下來的餐不會又被勾；改了日期才能存', async () => {
      await open({ ...LATER, scheduled: SCHEDULED, meals: MEALS });
      expect(text()).toContain('已經預定 1/31 退班');
      expect(el().querySelector<HTMLTextAreaElement>('#withdraw-reason')!.value).toBe('搬家');
      expect(boxes()).toEqual([false]);
      expect(button('改日期')!.disabled).toBe(true);
      expect(total()).toBe('日期沒有改');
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
      expect(close).toHaveBeenCalledWith({
        kind: 'cancelled',
        shortBilled: [{ hint: '1 月學費只算到 1/31' }],
      });
    });

    it('那天過了：不能取消，照平常算帳；開進帳單的餐預設取消，當時留下來的照留', async () => {
      await open({
        lastDay: '2026-12-24',
        maxDay: '2026-12-25',
        scheduled: { lastDay: '2026-12-24', reason: '搬家', due: true },
        invoices: [BILL],
        meals: MEALS,
      });
      expect(text()).toContain('12/24 上完，已經退班');
      expect(button('取消預定')).toBeUndefined();
      expect(boxes()).toEqual([true, false]);
      // 帳單要先選怎麼收才能算完（#3477）
      expect(button('算完了')!.disabled).toBe(true);
      radio('帳單不變').click();
      await settle();
      await fill('#withdraw-keep-note', '家長說照收');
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

  it('跟著班結束的：寫原因、帶去班結束名單並關窗；別的錯不給連結（#3404）', async () => {
    const link = () => el().querySelector<HTMLAnchorElement>('a');
    await open({}, '這位學生的報名已經跟著班結束', 'class-ended');
    expect(text()).toContain('這位學生的報名已經跟著班結束');
    expect(link()?.textContent?.trim()).toBe('看班結束後要處理的人');
    expect(link()?.getAttribute('href')).toBe('/admin/payments/class-end?classId=c1');
    vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    link()!.click();
    expect(close).toHaveBeenCalled();
    TestBed.resetTestingModule();
    await open({}, '這位學生已經退班', 'not-active');
    expect(text()).toContain('這位學生已經退班');
    expect(link()).toBeNull();
  });
});
