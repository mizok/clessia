import { dueLine, dueState, siblingBill } from './pay-due.util';

/** 2026-11-10（二） */
const TODAY = '2026-11-10';
const m = (overdueSince: string | null, nextDue: string | null) => ({ overdueSince, nextDue });

describe('dueState（規格 payments ③判準，首頁與繳費頁同一支）', () => {
  it('overdueSince < 今天 → 逾期；nextDue 照當下一張', () => {
    expect(dueState(m('2026-10-01', '2026-11-20'), TODAY)).toEqual({
      overdueDays: 40,
      next: '2026-11-20',
      nextDays: 10,
    });
  });

  it('頁開過午夜：nextDue 已是昨天 → 逾期 1 天，而且不再當「下一張」', () => {
    expect(dueState(m(null, '2026-11-09'), TODAY)).toEqual({
      overdueDays: 1,
      next: null,
      nextDays: null,
    });
  });

  it('伺服器先過午夜：overdueSince ＝ 今天 → 不算逾期（沒有「逾期 0 天」），當成今天到期', () => {
    expect(dueState(m(TODAY, null), TODAY)).toEqual({
      overdueDays: null,
      next: TODAY,
      nextDays: 0,
    });
  });
});

describe('dueState 邊界（#2767 二讀）', () => {
  it('伺服器先過午夜、overdueSince 還沒到又比 nextDue 早：下一張是 overdueSince 那天，不是 nextDue', () => {
    expect(dueState(m('2026-11-12', '2026-11-20'), TODAY)).toEqual({
      overdueDays: null,
      next: '2026-11-12',
      nextDays: 2,
    });
  });
});

describe('dueLine（繳費頁色面副行 A1–A6）', () => {
  it.each([
    ['A1 1 張', m(null, '2026-11-20'), 1, '11/20（五）到期'],
    ['A1 ≥2 張', m(null, '2026-11-20'), 2, '最近一張 11/20（五）到期'],
    ['A2 1 張', m(null, '2026-11-13'), 1, '3 天後到期 · 11/13（五）'],
    ['A2 ≥2 張', m(null, '2026-11-13'), 3, '最近一張 3 天後到期 · 11/13（五）'],
    ['A3 1 張', m(null, TODAY), 1, '今天到期'],
    ['A3 ≥2 張', m(null, TODAY), 2, '最近一張今天到期'],
    ['A4', m('2026-10-01', '2026-11-20'), 2, '最早一張逾期 40 天。下一張 11/20（五）到期'],
    ['A4 下一張今天', m('2026-10-01', TODAY), 2, '最早一張逾期 40 天。下一張今天到期'],
    ['A5 1 張', m('2026-10-01', null), 1, '逾期 40 天'],
    ['A5 ≥2 張', m('2026-10-01', null), 2, '最早一張逾期 40 天'],
    ['A6 都沒有期限', m(null, null), 1, ''],
    ['跨午夜：nextDue 昨天、只有 1 張', m(null, '2026-11-09'), 1, '逾期 1 天'],
    ['伺服器先過午夜', m(TODAY, null), 1, '今天到期'],
  ])('%s', (_n, meta, pending, expected) => {
    expect(dueLine(meta, pending, TODAY)).toBe(expected);
  });
});

describe('siblingBill（首頁 ③D、繳費頁 ③C 同一句）', () => {
  const due = (totalDue: number, overdueSince: string | null, nextDue: string | null) => ({
    totalDue,
    overdueSince,
    nextDue,
  });
  it.each([
    ['C4 沒待繳', due(0, null, null), { text: '沒有待繳', overdue: false, when: null }],
    [
      'C1',
      due(3200, null, '2026-11-20'),
      { text: '3,200 元待繳', overdue: false, when: '11/20（五）到期' },
    ],
    [
      'C1 快到期',
      due(3200, null, '2026-11-12'),
      { text: '3,200 元待繳', overdue: false, when: '2 天後到期' },
    ],
    ['C1b 沒期限', due(3200, null, null), { text: '3,200 元待繳', overdue: false, when: null }],
    [
      'C2',
      due(3200, '2026-11-03', null),
      { text: '3,200 元，逾期 7 天', overdue: true, when: null },
    ],
    [
      'C2 跨午夜吃 nextDue（Q2）',
      due(3200, null, '2026-11-09'),
      { text: '3,200 元，逾期 1 天', overdue: true, when: null },
    ],
  ])('%s', (_n, d, expected) => {
    expect(siblingBill(d, TODAY)).toEqual(expected);
  });
});
