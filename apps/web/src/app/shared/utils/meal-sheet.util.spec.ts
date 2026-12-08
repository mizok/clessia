import { describe, expect, it } from 'vitest';
import { mealSheet } from './meal-sheet.util';

describe('mealSheet', () => {
  it('依日期排、寫週幾；小計＝單價；份數與合計', () => {
    const sheet = mealSheet([
      { date: '2026-11-20', unitPrice: 65 },
      { date: '2026-11-03', unitPrice: 70 },
    ]);
    expect(sheet.rows).toEqual([
      { date: '2026-11-03', label: '11/3（二）', unitPrice: 70, subtotal: 70 },
      { date: '2026-11-20', label: '11/20（五）', unitPrice: 65, subtotal: 65 },
    ]);
    expect(sheet.count).toBe(2);
    expect(sheet.total).toBe(135);
  });

  it('沒有餐：空表、0 份、0 元', () => {
    expect(mealSheet([])).toEqual({ rows: [], count: 0, total: 0 });
  });
});
