import { describe, expect, it } from 'vitest';

import { needsDisposition, waiveAmount } from './refund-disposition';

// #3297 R22：退完還欠錢才問；「不收了」少收的是超過多繳的那一段
describe('退費去向', () => {
  it('退完仍繳清（只退多繳的部分）不問；退完還欠才問', () => {
    // 應繳 3,000、收 3,500：退 500 → 淨額 3,000 仍繳清
    expect(needsDisposition(3000, 3000)).toBe(false);
    // 再多退 1 元就欠了
    expect(needsDisposition(3000, 2999)).toBe(true);
    // 0 元單沒收錢不會走到這裡；全額退 → 淨額 0 < 應繳
    expect(needsDisposition(3000, 0)).toBe(true);
  });

  it('不收了：少收＝退的錢扣掉多繳的那一段，帳單剛好回到繳清', () => {
    // 收 3,000 全退
    expect(waiveAmount(3000, 3000, 0)).toBe(3000);
    // 收 3,500（多繳 500）退 1,000 → 淨額 2,500，只少收 500
    expect(waiveAmount(1000, 3000, 2500)).toBe(500);
    // 部分退：收 3,000 退 1,200
    expect(waiveAmount(1200, 3000, 1800)).toBe(1200);
    // 退完仍繳清 → 0
    expect(waiveAmount(500, 3000, 3000)).toBe(0);
  });
});
