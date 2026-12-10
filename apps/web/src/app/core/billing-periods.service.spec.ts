import { describe, expect, it } from 'vitest';

import { monthRunTitle, runTitle } from './billing-periods.service';

// 易用性第 2 線①：開帳按鈕、對話框標題、待辦都用這兩支
describe('開帳標題', () => {
  it('月份：去掉前導零，數字前留空白', () => {
    expect(monthRunTitle('2027-01')).toBe('開 1 月的帳單');
    expect(monthRunTitle('2026-12-01')).toBe('開 12 月的帳單');
  });

  it('期名：照原名，不加空白', () => {
    expect(runTitle('上學期')).toBe('開上學期的帳單');
  });
});
