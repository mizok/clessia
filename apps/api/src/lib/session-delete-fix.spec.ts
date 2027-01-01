import { describe, expect, it } from 'vitest';

import { checkDecision, fixHeadline, fixMoneyLines, type FixPlan } from './session-delete-fix';

describe('課表更正的通知字（#3481，擁有者 12-30）', () => {
  it('第一段：班名、日期、星期，家長學生都一樣', () => {
    expect(fixHeadline('國二數學', '2026-12-25')).toBe(
      '國二數學 12/25（五）沒有課。之前課表多排了這一堂，已經更正，其他課照常。造成不便，不好意思。',
    );
  });

  it('月繳寫這個月、期繳寫這期；真的多繳才寫會退給您；兩個孩子以上加名字', () => {
    expect(fixMoneyLines('', { amount: 208, term: false, overpaid: false }, undefined)).toBe(
      '這個月學費少收 208 元。',
    );
    expect(fixMoneyLines('', { amount: 1208, term: true, overpaid: true }, undefined)).toBe(
      '這期學費少收 1,208 元。已繳的會退給您。',
    );
    expect(fixMoneyLines('小華', { amount: 208, term: false, overpaid: false }, undefined)).toBe(
      '小華這個月學費少收 208 元。',
    );
  });

  it('餐：取消了就寫，已開帳的再寫少多少', () => {
    expect(fixMoneyLines('', undefined, { lowered: 0 })).toBe('那天的訂餐已取消。');
    expect(fixMoneyLines('', undefined, { lowered: 80 })).toBe(
      '那天的訂餐已取消，餐費少收 80 元。',
    );
    expect(fixMoneyLines('', undefined, undefined)).toBe('');
  });
});

describe('checkDecision：送來的決定對不對得上', () => {
  const row = {
    enrollmentId: 'e1',
    studentId: 's1',
    studentName: '小華',
    invoiceId: 'i1',
    term: false,
    reason: { kind: 'joined' as const },
    before: 1333,
    after: 1125,
    suggested: 208,
    left: 500,
    expected: { total: 1333, netPaid: 0 },
  };
  const meal = { studentId: 's2', name: '小明', invoiced: true, price: 80, invoiceId: 'i2' };
  const plan: FixPlan = {
    rows: [row],
    meals: [meal],
    manual: [],
    basis: 'sessions',
    billing: 'monthly',
  };
  const ok = {
    rows: [{ enrollmentId: 'e1', amount: 208, expected: row.expected }],
    meals: [{ studentId: 's2', cancel: false }],
  };

  it('對得上＝null', () => {
    expect(checkDecision(plan, ok)).toBeNull();
  });

  it('少了人、應收已繳變了＝STALE', () => {
    expect(checkDecision(plan, { ...ok, meals: [] })).toEqual({ code: 'STALE' });
    expect(
      checkDecision(plan, {
        ...ok,
        rows: [{ ...ok.rows[0]!, expected: { total: 1333, netPaid: 100 } }],
      }),
    ).toEqual({ code: 'STALE' });
  });

  it('金額只能改多：系統算的 ～ 剩的學費（擁有者 12-30）', () => {
    for (const amount of [207, 0, 501, 208.5])
      expect(checkDecision(plan, { ...ok, rows: [{ ...ok.rows[0]!, amount }] })).toEqual({
        code: 'AMOUNT',
        enrollmentId: 'e1',
        min: 208,
        left: 500,
      });
    for (const amount of [208, 300, 500])
      expect(checkDecision(plan, { ...ok, rows: [{ ...ok.rows[0]!, amount }] })).toBeNull();
  });
});
