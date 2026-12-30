import { describe, expect, it } from 'vitest';

import type { ClassSettleForm, ClassSettleFormInvoice } from '@core/class-settlements.service';

import {
  afterText,
  blocker,
  formRow,
  initialPicks,
  invoiceLine,
  mealGroups,
  unbilledRow,
  type Picks,
} from './class-settle.model';

const inv = (over: Partial<ClassSettleFormInvoice> = {}): ClassSettleFormInvoice => ({
  id: 'i1',
  invoiceNo: 'A-1',
  months: ['2026-01-01'],
  periodNames: [],
  total: 3000,
  netPaid: 3000,
  feeLeft: 3000,
  waived: 0,
  missed: ['2026-01-20', '2026-01-22', '2026-01-27'],
  suspended: [],
  uncounted: false,
  packLeft: 0,
  asked: true,
  previous: null,
  ...over,
});
const none: Picks = { modes: {}, amounts: {}, unbilled: {} };
const waive = (amount: string): Picks => ({
  ...none,
  modes: { i1: 'waive' },
  amounts: { i1: amount },
});
const full: Picks = { ...none, modes: { i1: 'full' } };

describe('班結束名單的字（#3404）', () => {
  it('每張帳單一句：繳多少、為什麼要決定', () => {
    expect(invoiceLine(inv())).toBe('1 月學費已繳 3,000 元，有 3 堂沒上到（1/20、1/22、1/27）');
    expect(
      invoiceLine(inv({ netPaid: 0, suspended: ['2026-01-07'], missed: [], waived: 200 })),
    ).toBe('1 月學費還沒繳 3,000 元，停權沒來 1 堂（1/7），之前已少收 200 元');
    expect(invoiceLine(inv({ netPaid: 1000, missed: [], asked: false }))).toBe(
      '1 月學費應繳 3,000 元，已繳 1,000 元，課都上完了，只差繳費',
    );
    expect(invoiceLine(inv({ months: [], missed: [], packLeft: 2 }))).toBe(
      '堂數（A-1）已繳 3,000 元，還剩 2 堂',
    );
  });

  it('餐照帳單分，別校還有課的寫出來', () => {
    const meal = { amount: 100, campusNames: [] as string[] };
    expect(
      mealGroups([
        { ...meal, date: '2026-01-19', invoiceId: 'a' },
        { ...meal, date: '2026-01-21', invoiceId: 'a', campusNames: ['分校'] },
        { ...meal, date: '2026-01-22', invoiceId: 'b' },
      ]),
    ).toEqual([
      {
        invoiceId: 'a',
        text: '1/19、1/21 的餐還訂著（200 元），有幾天分校還有課，先確認要不要留',
      },
      { invoiceId: 'b', text: '1/22 的餐還訂著（100 元）' },
    ]);
  });
});

describe('填少收或照收（#3404）', () => {
  it('沒選、沒填、填錯都不能存，寫還差什麼', () => {
    expect(blocker([formRow(inv(), none)], [], '')).toBe('還沒選：1 月學費');
    expect(blocker([formRow(inv(), waive(''))], [], '')).toBe('還沒填：1 月學費退多少');
    expect(formRow(inv(), waive('3001'))).toMatchObject({
      error: '最多 3,000 元',
      waive: undefined,
    });
    expect(formRow(inv(), waive('2')).error).toBe('有 3 堂沒上到，每堂至少 1 元，最少 3 元');
    expect(formRow(inv(), waive('3')).error).toBeNull();
    expect(formRow(inv(), waive('1.5')).error).toBe('請填大於 0 的整數');
    expect(blocker([formRow(inv(), waive('1000'))], [], ' ')).toBe('還沒填：原因');
    expect(blocker([formRow(inv(), waive('1000'))], [], '提早結束')).toBeNull();
    expect(blocker([formRow(inv(), full)], [], '')).toBe('還沒填：原因');
  });

  it('已繳的是退、沒繳的是少收、繳一部分的先少收超過才退', () => {
    const paid = formRow(inv(), waive('1000'));
    expect(paid).toMatchObject({
      waiveLabel: '退錢',
      fullLabel: '不退，全部照收',
      result: '要退 1,000 元',
      refund: 1000,
      due: 0,
    });
    expect(afterText([paid], [])).toBe(
      '要退 1,000 元，錢不會自動退，請到「帳單」的「多繳待退」退給家長',
    );
    const unpaid = formRow(inv({ netPaid: 0 }), waive('1000'));
    expect(unpaid).toMatchObject({
      waiveLabel: '少收',
      fullLabel: '全部照收',
      result: '少收 1,000 元',
      due: 2000,
    });
    expect(afterText([unpaid], [])).toBe('還要收 2,000 元');
    expect(formRow(inv({ netPaid: 2500 }), waive('1000')).result).toBe('少收 500 元，要退 500 元');
    expect(afterText([formRow(inv(), full)], [])).toBe('沒有要再收或要退的錢');
  });

  it('買堂數：不留或保留', () => {
    expect(formRow(inv({ months: [], missed: [], packLeft: 1 }), none)).toMatchObject({
      waiveLabel: '不留，剩的 1 堂退',
      fullLabel: '保留 1 堂，不退錢',
    });
    expect(formRow(inv({ months: [], missed: [], packLeft: 1, netPaid: 0 }), none).fullLabel).toBe(
      '保留 1 堂，照收',
    );
  });

  it('改決定：帶出上次填的，應繳用少收前的；改成照收寫家長要再繳', () => {
    const again = inv({ total: 2000, netPaid: 2000, previous: { waive: 1000, note: '原因' } });
    const picks = initialPicks({ invoices: [again] } as unknown as ClassSettleForm);
    expect(formRow(again, picks)).toMatchObject({ mode: 'waive', text: '1000', due: 0 });
    expect(formRow(again, full)).toMatchObject({
      due: 1000,
      result: '家長要再繳 1,000 元，存好會通知家長',
    });
    // 本來就欠著的不寫再繳
    expect(formRow({ ...again, netPaid: 0 }, full).result).toBeNull();
  });

  it('上過課沒開帳：填 0 也可以，但要寫原因', () => {
    const u = { periodMonth: '2026-01-01', billingPeriodId: null, periodName: null };
    const at = (text: string) => unbilledRow(u, { ...none, unbilled: { '2026-01-01': text } });
    expect(blocker([], [at('')], '')).toBe('還沒填：1 月學費收多少');
    expect(blocker([], [at('0')], '')).toBe('還沒填：原因');
    expect(blocker([], [at('800')], '')).toBeNull();
    expect(afterText([], [at('800')])).toBe('還要收 800 元');
  });
});
