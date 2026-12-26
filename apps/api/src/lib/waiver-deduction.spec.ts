import { describe, expect, it } from 'vitest';

import { deduct, fullyWaived } from './waiver-deduction';

const t = (amount: number, sessions: number) => ({
  enrollmentId: 'e',
  amount,
  chargedSessionIds: Array.from({ length: sessions }, (_, i) => `s${i}`),
});
const w = (id: string, amount: number, whole = true) => ({ id, amount, whole });
const amounts = (d: { rows: ReadonlyArray<{ amount: number }> }) => d.rows.map((r) => r.amount);

describe('整批開帳扣不收的堂（#3455）', () => {
  it('3,000、8 堂免一堂＝扣 375', () => {
    expect(deduct(t(3000, 8), [w('a', 375)]).total).toBe(375);
  });

  it('學費改過：整堂免照新的每堂，只免一部分的不變，0 還是 0', () => {
    const d = deduct(t(4000, 8), [w('a', 375), w('b', 250, false), w('c', 0, false)]);
    expect(amounts(d)).toEqual([500, 250, 0]);
    expect(d.total).toBe(750);
  });

  it('全免剛好扣完：1,000 元 3 堂＝333、334、333，那筆學費不開', () => {
    const d = deduct(t(1000, 3), [w('a', 333), w('b', 333), w('c', 333)]);
    expect(amounts(d)).toEqual([333, 334, 333]);
    expect(fullyWaived(t(1000, 3), d)).toBe(true);
  });

  it('每堂四捨五入後的總和不會超過學費（500 元 3 堂，部分免各 167）', () => {
    const d = deduct(
      t(500, 3),
      ['a', 'b', 'c'].map((id) => w(id, 167, false)),
    );
    expect(amounts(d)).toEqual([167, 167, 166]);
    expect(d.total).toBe(500);
  });

  it('免收生（0 元）與金額 0 的列：不扣，學費照開', () => {
    expect(fullyWaived(t(0, 4), deduct(t(0, 4), [w('a', 375)]))).toBe(false);
    expect(fullyWaived(t(3000, 8), deduct(t(3000, 8), [w('a', 0, false)]))).toBe(false);
    expect(fullyWaived(t(3000, 8), undefined)).toBe(false);
  });
});
