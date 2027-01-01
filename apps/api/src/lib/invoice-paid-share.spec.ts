import { describe, expect, it } from 'vitest';

import { paidByItem, type ShareInvoice, type ShareItem } from './invoice-paid-share';

const item = (
  id: string,
  type: string,
  amount: number,
  over: Partial<ShareItem> = {},
): ShareItem => ({
  id,
  type,
  amount,
  enrollmentId: 'A',
  from: null,
  to: null,
  waiverRole: null,
  refundActionId: null,
  refundedItemId: null,
  refundReason: null,
  ...over,
});
const pack = (amount = 6000) => item('pack', 'session_pack', amount);
const misc = item('misc', 'misc', 1000);
const meal = (amount: number) => item('meal', 'meal', amount, { enrollmentId: null });
const month = (m: string, last: string, amount = 3000, enrollmentId = 'A') =>
  item(m, 'tuition', amount, { enrollmentId, from: `2027-${m}-01`, to: `2027-${m}-${last}` });
const waive = (amount: number, enrollmentId: string | null = 'A') =>
  item(`w${amount}`, 'adjustment', -amount, {
    enrollmentId,
    waiverRole: 'waive',
    refundActionId: 'r',
  });
const recharge = (amount: number) =>
  item(`r${amount}`, 'adjustment', amount, { waiverRole: 'recharge', refundActionId: 'r' });
const discount = (amount: number, enrollmentId: string | null = null) =>
  item(`d${amount}`, 'adjustment', -amount, { enrollmentId });
const miscRefund = (amount: number, refundedItemId: string | null = 'misc') =>
  item(`m${amount}`, 'adjustment', -amount, { refundActionId: 'r', refundedItemId });

const paid = (netPaid: number, items: ShareItem[], waived: ShareInvoice['waived'] = []) =>
  Object.fromEntries(paidByItem({ id: 'inv', netPaid, items, waived }));

describe('paidByItem：一張帳單的錢，各項算繳了多少（#3754 定案）', () => {
  it('教材退 1,000：堂數仍是 6,000，不是 5,143', () => {
    expect(paid(6000, [pack(), misc, miscRefund(1000)])).toEqual({ pack: 6000, misc: 0 });
  });

  it('堂數減 2,250：錢還沒退、退完，都是堂數 3,750、餐費 1,000', () => {
    const items = [pack(), meal(1000), waive(2250)];
    expect(paid(7000, items)).toEqual({ pack: 3750, meal: 1000 });
    expect(paid(4750, items)).toEqual({ pack: 3750, meal: 1000 });
  });

  it('退餐費是直接改小那筆：堂數不動', () => {
    expect(paid(6400, [pack(), meal(400)])).toEqual({ pack: 6000, meal: 400 });
  });

  it('先少收 750 又加回來：6,000，不是 5,333', () => {
    expect(paid(6000, [pack(), waive(750), recharge(750)])).toEqual({ pack: 6000 });
  });

  it('刪課的課表更正（waiver_role 空、有退費動作、沒指名哪一項）扣自己那班：甲 3,000 少收 375、乙 3,000、繳清 5,625 → 甲 2,625、乙 3,000（#3481）', () => {
    const fix = item('fix', 'adjustment', -375, {
      refundActionId: 'r',
      refundReason: 'schedule_fix',
    });
    expect(
      paid(5625, [
        item('a', 'tuition', 3000),
        item('b', 'tuition', 3000, { enrollmentId: 'B' }),
        fix,
      ]),
    ).toEqual({ a: 2625, b: 3000 });
  });

  it('只繳一部分：照比例', () => {
    expect(paid(3500, [pack(), misc])).toEqual({ pack: 3000, misc: 500 });
  });

  describe('規則 1 折扣', () => {
    it('沒指名的：照比例分給每一項', () => {
      expect(paid(6300, [pack(), misc, discount(700)])).toEqual({ pack: 5400, misc: 900 });
    });

    it('整張只有這班時，沒指名的也不能全算這班的', () => {
      expect(paid(6300, [pack(), meal(1000), discount(700)])).toEqual({ pack: 5400, meal: 900 });
    });

    it('指名的：只扣那班的學費，別班與同班的教材不動', () => {
      const items = [month('02', '28'), misc, month('03', '31', 3000, 'B'), discount(500, 'A')];
      expect(paid(6500, items)).toEqual({ '02': 2500, misc: 1000, '03': 3000 });
    });

    it('指名的班在這張沒有學費或堂數：當成沒指名', () => {
      const items = [misc, month('03', '31', 3000, 'B'), discount(400, 'A')];
      expect(paid(3600, items)).toEqual({ misc: 900, '03': 2700 });
    });
  });

  describe('規則 2 同一班兩個月', () => {
    const two = [month('02', '28'), month('03', '31')];
    it('2 月的課減 750：3 月仍是 3,000', () => {
      const waived = [{ enrollmentId: 'A', date: '2027-02-28', amount: 750 }];
      expect(paid(5250, [...two, waive(750)], waived)).toEqual({ '02': 2250, '03': 3000 });
    });

    it('查不到是哪堂的：兩個月照比例', () => {
      expect(paid(5250, [...two, waive(750)])).toEqual({ '02': 2625, '03': 2625 });
    });

    it('一部分查得到、一部分查不到：先扣查得到的，剩下的照比例', () => {
      const waived = [{ enrollmentId: 'A', date: '2027-02-10', amount: 1000 }];
      // 2 月剩 2,000、3 月 3,000，再照 2：3 扣 500
      expect(paid(4500, [...two, waive(1500)], waived)).toEqual({ '02': 1800, '03': 2700 });
    });

    // 少收的錢是平均分到每堂的，堂多的那個月可能分到超過它的學費：多的留給同班其他月，不能推給別班
    it.each([
      ['少收 4,800（每堂 800）', 800, { '02': 1200, '03': 0, b: 3000 }],
      ['全部少收 6,000（每堂 1,000）', 1000, { '02': 0, '03': 0, b: 3000 }],
    ])('2 月 1 堂、3 月 5 堂沒上到，%s：別班不變，錢退前退後一樣', (_, each, expected) => {
      const items = [...two, item('b', 'tuition', 3000, { enrollmentId: 'B' }), waive(each * 6)];
      const waived = ['02-24', '03-03', '03-10', '03-17', '03-24', '03-31'].map((d) => ({
        enrollmentId: 'A',
        date: `2027-${d}`,
        amount: each,
      }));
      expect(paid(9000, items, waived)).toEqual(expected);
      expect(paid(9000 - each * 6, items, waived)).toEqual(expected);
    });

    it('補收回來的那堂現在是 0 元：不再扣 2 月，還少收的 3 月那堂照扣', () => {
      const waived = [{ enrollmentId: 'A', date: '2027-03-05', amount: 750 }];
      const items = [...two, waive(1500), recharge(750)];
      expect(paid(5250, items, waived)).toEqual({ '02': 3000, '03': 2250 });
    });

    it('兩班都少收：各扣各的', () => {
      const feb = { from: '2027-02-01', to: '2027-02-28' };
      const items = [
        ...two,
        item('b', 'tuition', 3000, { enrollmentId: 'B', ...feb }),
        waive(750),
        waive(600, 'B'),
      ];
      const waived = [
        { enrollmentId: 'A', date: '2027-03-10', amount: 750 },
        { enrollmentId: 'B', date: '2027-02-10', amount: 600 },
      ];
      expect(paid(7650, items, waived)).toEqual({ '02': 3000, '03': 2250, b: 2400 });
    });

    it('別班同一天的少收不會扣到這班', () => {
      const items = [
        month('02', '28'),
        item('b', 'tuition', 3000, {
          enrollmentId: 'B',
          from: '2027-02-01',
          to: '2027-02-28',
        }),
        waive(750, 'B'),
      ];
      const waived = [{ enrollmentId: 'B', date: '2027-02-10', amount: 750 }];
      expect(paid(5250, items, waived)).toEqual({ '02': 3000, b: 2250 });
    });
  });

  it('規則 3 退教材找不到是哪一項：當成沒指名，不算到同班的學費上', () => {
    expect(paid(6000, [pack(), misc, miscRefund(1000, null)])).toEqual({ pack: 5143, misc: 857 });
  });

  it('規則 4 撤回退費、錢已經給了：當成只繳一部分', () => {
    expect(paid(6000, [pack(), misc])).toEqual({ pack: 5143, misc: 857 });
  });

  it('規則 5 重複繳：最多寫到該繳的，不寫 12,000', () => {
    expect(paid(12000, [month('02', '28', 6000)])).toEqual({ '02': 6000 });
    expect(paid(14000, [pack(), misc])).toEqual({ pack: 6000, misc: 1000 });
  });

  it.each([
    ['收錯了全退', 0, [pack(), misc]],
    ['多退（淨收是負的）', -500, [pack(), misc]],
    ['全部少收、錢還沒退', 6000, [pack(), waive(6000)]],
    ['整張 0 元', 0, [pack(0)]],
    ['沒指名的折扣大於整張', 1000, [misc, discount(5000)]],
    ['沒有明細', 1000, []],
  ])('%s：每一項 0，不報錯、不變負', (_, net, items) => {
    expect(Object.values(paid(net, items)).filter((x) => x !== 0)).toEqual([]);
  });

  it('指名的折扣大於那一項：那項 0，別項不超過該繳的', () => {
    expect(paid(500, [month('02', '28', 1000), misc, discount(1500, 'A')])).toEqual({
      '02': 0,
      misc: 500,
    });
  });
});
