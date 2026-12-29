import { describe, expect, it } from 'vitest';

import { moneySplit, refundOf } from '@clessia/refund-rules';

// 前後端共用的退錢拆法（#3572）：未繳的先抵、超過的才是退。應收 3,000（討論席 12-27 的四種情況）
describe('refund-rules', () => {
  const cases: Array<[string, number, number, { less: number; refund: number }]> = [
    ['全繳清：只有退', 3000, 1000, { less: 0, refund: 1000 }],
    ['都沒繳：只有少收', 0, 1000, { less: 1000, refund: 0 }],
    ['繳一部分、填超過欠的：欠的先抵、多的才退', 2500, 1000, { less: 500, refund: 500 }],
    ['繳一部分、填不到欠的：只有少收', 2500, 300, { less: 300, refund: 0 }],
    ['本來就多繳：多繳的不算進這次的退', 3500, 1000, { less: 0, refund: 1000 }],
  ];
  it.each(cases)('%s', (_, netPaid, amount, want) => {
    expect(moneySplit({ total: 3000, netPaid }, amount)).toEqual(want);
  });

  it('同一張帳單兩列：前面那列先抵掉欠的', () => {
    const m = { total: 3000, netPaid: 2500 };
    expect(moneySplit(m, 300)).toEqual({ less: 300, refund: 0 });
    expect(moneySplit(m, 400, 300)).toEqual({ less: 200, refund: 200 });
  });

  it('refundOf：減掉之後已繳超過應收的部分', () => {
    expect(refundOf({ total: 3000, netPaid: 2500 }, 1000)).toBe(500);
    expect(refundOf({ total: 3000, netPaid: 2500 }, 300)).toBe(0);
  });
});
