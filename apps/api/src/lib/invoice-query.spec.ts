import { describe, expect, it } from 'vitest';

import { INVOICE_SELECT, toInvoiceResponse } from './invoice-query';

/** #2924 A16：同一張兩班學費一模一樣，明細帶班名才分得出來 */
describe('帳單明細的班名（#2924 A16）', () => {
  it('select 嵌報名的班名；學費帶班名、沒有報名的明細是 null', () => {
    expect(INVOICE_SELECT).toContain('enrollments(status, classes(name))');
    const res = toInvoiceResponse({
      id: 'inv',
      invoice_items: [
        {
          id: 'a',
          type: 'tuition',
          amount: 4800,
          enrollments: { classes: { name: '國二數學 A 班' } },
        },
        {
          id: 'b',
          type: 'tuition',
          amount: 4800,
          enrollments: { classes: { name: '國二英文 B 班' } },
        },
        { id: 'c', type: 'meal', amount: 900, enrollments: null },
      ],
      payment_records: [],
    });
    expect(res.items.map((i) => i.className)).toEqual(['國二數學 A 班', '國二英文 B 班', null]);
  });
});

/** 12-11 帳單詳情重排：期繳明細的說明寫期名 */
describe('帳單明細的期名', () => {
  it('select 嵌收費期間名；期繳帶期名、月繳是 null', () => {
    expect(INVOICE_SELECT).toContain('billing_periods(name)');
    const res = toInvoiceResponse({
      id: 'inv',
      invoice_items: [
        { id: 'a', type: 'tuition', amount: 9000, billing_periods: { name: '秋季期' } },
        {
          id: 'b',
          type: 'tuition',
          amount: 4800,
          period_month: '2026-10-01',
          billing_periods: null,
        },
      ],
      payment_records: [],
    });
    expect(res.items.map((i) => i.billingPeriodName)).toEqual(['秋季期', null]);
  });
});
