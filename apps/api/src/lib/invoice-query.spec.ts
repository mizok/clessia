import { describe, expect, it } from 'vitest';

import { INVOICE_SELECT, toInvoiceResponse } from './invoice-query';

/** #2924 A16：同一張兩班學費一模一樣，明細帶班名才分得出來 */
describe('帳單明細的班名（#2924 A16）', () => {
  it('select 嵌報名的班名；學費帶班名、沒有報名的明細是 null', () => {
    expect(INVOICE_SELECT).toContain('enrollments(classes(name))');
    const res = toInvoiceResponse({
      id: 'inv',
      invoice_items: [
        { id: 'a', type: 'tuition', amount: 4800, enrollments: { classes: { name: '國二數學 A 班' } } },
        { id: 'b', type: 'tuition', amount: 4800, enrollments: { classes: { name: '國二英文 B 班' } } },
        { id: 'c', type: 'meal', amount: 900, enrollments: null },
      ],
      payment_records: [],
    });
    expect(res.items.map((i) => i.className)).toEqual(['國二數學 A 班', '國二英文 B 班', null]);
  });
});
