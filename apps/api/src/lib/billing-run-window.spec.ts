import { describe, expect, it } from 'vitest';

import { monthTooFarAhead, periodTooFarAhead } from './billing-run-window';

describe('monthTooFarAhead：月繳最多開到下個月', () => {
  it.each([
    ['2026-12', '2026-12-08', false],
    ['2026-11', '2026-12-08', false],
    ['2026-01', '2026-12-08', false],
    ['2027-01', '2026-12-08', false], // 跨年：12 月的下個月是明年 1 月
    ['2027-02', '2026-12-08', true],
    ['2027-01-01', '2026-12-31', false],
    ['2026-12', '2026-11-30', false],
    ['2027-01', '2026-11-30', true],
    ['2027-12', '2026-12-08', true],
    // 年中：下個月放行、下下個月要擋（防「加 2 個月」）
    ['2026-06', '2026-05-15', false],
    ['2026-07', '2026-05-15', true],
    ['2026-09', '2026-07-31', true],
  ])('%s（今天 %s）→ 太早 %s', (month, today, expected) => {
    expect(monthTooFarAhead(month, today)).toBe(expected);
  });
});

describe('periodTooFarAhead：期繳開始日在 45 天內才開得了', () => {
  it.each([
    ['2026-12-08', false],
    ['2027-01-22', false], // 剛好 45 天
    ['2027-01-23', true], // 46 天
    ['2026-01-01', false], // 過去的期
  ])('開始日 %s（今天 2026-12-08）→ 太早 %s', (start, expected) => {
    expect(periodTooFarAhead(start, '2026-12-08')).toBe(expected);
  });
});
