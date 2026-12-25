import { describe, expect, it } from 'vitest';

import { dueBeforeIssueError, futureDateError, mealDateTooFarError } from './date-limits';

describe('日期邊界（#3368）', () => {
  it('收款日、開立日：今天可以，明天不行、寫出最晚哪天', () => {
    expect(futureDateError('paidAt', '2026-12-25', '2026-12-25')).toBeNull();
    expect(futureDateError('paidAt', '2026-12-26', '2026-12-25')).toEqual({
      error: '收款日期最晚只能填今天（2026/12/25）',
      code: 'PAID_AT_IN_FUTURE',
    });
    expect(futureDateError('issuedAt', '2026-12-26', '2026-12-25')?.error).toContain('開立日期');
  });

  it('繳費期限：等於開立日可以，前一天不行；沒填不管', () => {
    expect(dueBeforeIssueError('2026-12-25', '2026-12-25')).toBeNull();
    expect(dueBeforeIssueError(null, '2026-12-25')).toBeNull();
    expect(dueBeforeIssueError('2026-12-24', '2026-12-25')?.code).toBe('DUE_BEFORE_ISSUE');
  });

  it.each([
    ['2026-12-25', '2027-01-31', '2027-02-01'], // 跨年
    ['2026-11-30', '2026-12-31', '2027-01-01'],
    ['2027-01-31', '2027-02-28', '2027-03-01'], // 下個月比較短
    ['2028-01-05', '2028-02-29', '2028-03-01'], // 閏年
  ])('訂餐：今天 %s → %s 可以、%s 不行', (today, ok, over) => {
    expect(mealDateTooFarError(ok, today)).toBeNull();
    expect(mealDateTooFarError(over, today)?.code).toBe('MEAL_DATE_TOO_FAR');
  });
});
