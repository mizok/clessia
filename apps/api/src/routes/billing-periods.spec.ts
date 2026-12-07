import { describe, expect, it } from 'vitest';

import { isValidPeriodRange } from './billing-periods';

describe('isValidPeriodRange', () => {
  it('結束日在開始日之後', () => {
    expect(isValidPeriodRange('2026-02-01', '2026-08-31')).toBe(true);
  });

  // 單日期間是合法的（補課週、單次營隊）
  it('同一天也算合法', () => {
    expect(isValidPeriodRange('2026-02-01', '2026-02-01')).toBe(true);
  });

  it('結束日早於開始日就不合法', () => {
    expect(isValidPeriodRange('2026-08-31', '2026-02-01')).toBe(false);
  });

  /**
   * 這個函式只看單一區間自己合不合理。跟別的期重不重疊是另一件事：
   * **同期制不得重疊、跨期制可以**（`findOverlappingPeriod`，見 billing-periods-overlap.spec.ts）。
   * 過渡期間（舊制最後一期與新制第一期）重疊是真實情境 —— 放在不同期制就好。
   */
  it('只驗單一區間，不管跟別的期間有沒有重疊', () => {
    expect(isValidPeriodRange('2026-01-01', '2026-12-31')).toBe(true);
  });
});
