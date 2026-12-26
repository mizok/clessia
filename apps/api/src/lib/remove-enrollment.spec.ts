import { describe, expect, it } from 'vitest';

import { planInvoices } from './remove-enrollment';

const item = (type: string, amount: number, enrollment_id: string | null = null) => ({
  invoice_id: 'i1',
  invoice_no: 'A001',
  enrollment_id,
  type,
  amount,
});

describe('移除報名時帳單怎麼處理（#3280）', () => {
  it.each([
    ['只有這班', [item('tuition', 3000, 'e')], 'void', 3000],
    ['這班＋折扣', [item('tuition', 3000, 'e'), item('adjustment', -500)], 'void', 2500],
    ['這班兩個月', [item('tuition', 3000, 'e'), item('tuition', 3000, 'e')], 'void', 6000],
    ['還有別班', [item('tuition', 3000, 'e'), item('tuition', 4000, 'x')], 'trim', 3000],
    ['還有餐費', [item('tuition', 3000, 'e'), item('meal', 650)], 'trim', 3000],
    ['還有雜費', [item('tuition', 3000, 'e'), item('misc', 200)], 'trim', 3000],
  ])('%s', (_, items, action, amount) => {
    expect(planInvoices(items, 'e')).toEqual({
      invoices: [{ id: 'i1', invoiceNo: 'A001', action, amount }],
      negative: false,
    });
  });

  it('剩下的會是負數 → 標出來；剛好 0 可以', () => {
    const items = [item('tuition', 3000, 'e'), item('meal', 500)];
    expect(planInvoices([...items, item('adjustment', -501)], 'e').negative).toBe(true);
    expect(planInvoices([...items, item('adjustment', -500)], 'e').negative).toBe(false);
  });
});
