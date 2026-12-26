import { describe, expect, it } from 'vitest';

import { pauseResolution, resumeOptions, waivedSessions } from './resume-charges';

/** 月費 3,000、8 堂、錯過 4 堂，每堂 375 */
const inv = (paid: number) => ({ total: 3000, paid, missed: [375, 375, 375, 375] });

describe('恢復停權：一張帳單減多少（#3455）', () => {
  it.each([
    [0, ['reduce', 'no_reduce']],
    [1000, ['reduce', 'no_reduce']],
    [1500, ['reduce', 'no_reduce']],
    [1501, ['refund', 'no_refund']],
    [2000, ['refund', 'no_refund']],
    [3000, ['refund', 'no_refund']],
  ])('已繳 %i → 選 %j', (paid, options) => {
    expect(resumeOptions(inv(paid))).toEqual(options);
  });

  it.each([
    [0, 'reduce', [375, 375, 375, 375]],
    [1000, 'reduce', [375, 375, 375, 375]],
    [1000, 'no_reduce', [0, 0, 0, 0]],
    [2000, 'refund', [375, 375, 375, 375]],
    [2000, 'no_refund', [375, 375, 250, 0]],
    [3000, 'no_refund', [0, 0, 0, 0]],
    [3500, 'no_refund', [0, 0, 0, 0]],
  ] as const)('已繳 %i、選 %s → 每堂不收 %j', (paid, choice, amounts) => {
    const rows = waivedSessions(inv(paid), choice);
    expect(rows.map((r) => r.amount)).toEqual(amounts);
    // 只有整堂免的才標 whole：250 與 0 都不是
    expect(rows.map((r) => r.whole)).toEqual(amounts.map((a) => a === 375));
  });

  it('全減掉會變負數就不能送；剛好減到 0 可以', () => {
    expect(resumeOptions({ total: 1499, paid: 0, missed: inv(0).missed })).toBe('too-much');
    expect(resumeOptions({ total: 1500, paid: 0, missed: inv(0).missed })).toEqual([
      'reduce',
      'no_reduce',
    ]);
  });

  it('沒有錯過、或每堂 0 元：不問', () => {
    expect(resumeOptions({ total: 3000, paid: 3000, missed: [] })).toEqual([]);
    expect(resumeOptions({ total: 0, paid: 0, missed: [0, 0] })).toEqual([]);
  });

  it.each([
    [['no_reduce', 'refund', 'reduce'], 'refund'],
    [['no_refund', 'reduce'], 'reduce'],
    [['no_reduce', 'no_refund'], 'no_refund'],
    [['no_reduce'], 'no_reduce'],
    [[], 'no_reduce'],
  ] as const)('幾張帳單選 %j → 那段記 %s', (choices, value) => {
    expect(pauseResolution(choices)).toBe(value);
  });
});
