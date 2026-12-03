import type { ParentInvoice } from '@core/parent-billing.service';
import {
  dueSummary,
  dueTag,
  familyPaymentInfo,
  groupInvoices,
  invoicePeriodLabel,
  invoiceTitle,
  latestPaymentDate,
  accountNumber,
} from './payments.util';

const invoice = (overrides: Partial<ParentInvoice> = {}): ParentInvoice => ({
  id: 'inv-1',
  invoiceNo: null,
  issuedAt: '2026-08-01',
  dueDate: '2026-08-15',
  status: 'unpaid',
  total: 5000,
  netPaid: 0,
  voidedAt: null,
  items: [],
  payments: [],
  createdAt: '2026-08-01T00:00:00.000Z',
  ...overrides,
});

describe('payments.util', () => {
  describe('groupInvoices', () => {
    it('unpaid 與 partial 都進待付款組', () => {
      const groups = groupInvoices([
        invoice({ id: 'a', status: 'unpaid' }),
        invoice({ id: 'b', status: 'partial' }),
        invoice({ id: 'c', status: 'paid' }),
      ]);

      expect(groups.pending.map((i) => i.id)).toEqual(['a', 'b']);
      expect(groups.paid.map((i) => i.id)).toEqual(['c']);
    });

    // #898 裁決 E：家長看得到作廢單（收合），但它不是「待付款」也不是「已付款」
    it('作廢單自成一組，不進待付款也不進已付款', () => {
      const groups = groupInvoices([
        invoice({ id: 'a', status: 'unpaid' }),
        invoice({ id: 'v', status: 'void', voidedAt: '2026-08-20T00:00:00Z' }),
        invoice({ id: 'c', status: 'paid' }),
      ]);

      expect(groups.pending.map((i) => i.id)).toEqual(['a']);
      expect(groups.paid.map((i) => i.id)).toEqual(['c']);
      expect(groups.voided.map((i) => i.id)).toEqual(['v']);
    });
  });

  describe('latestPaymentDate', () => {
    it('沒有付款記錄回 null', () => {
      expect(latestPaymentDate(invoice({ payments: [] }))).toBeNull();
    });

    it('取最晚的一筆付款日期', () => {
      const result = latestPaymentDate(
        invoice({
          payments: [
            {
              id: 'p1',
              kind: 'payment',
              amount: 3000,
              method: 'cash',
              paidAt: '2026-08-05',
              receiptNo: 1,
            },
            {
              id: 'p2',
              kind: 'payment',
              amount: 2000,
              method: 'transfer',
              paidAt: '2026-08-10',
              receiptNo: 2,
            },
          ],
        }),
      );

      expect(result).toBe('2026-08-10');
    });
  });
});

// #1034：多退的帳單以前落進「待付款」，叫家長再繳一次
describe('groupInvoices —— 多退', () => {
  it('多退不是待付款，歸在已付款那組', () => {
    const groups = groupInvoices([invoice({ id: 'a', status: 'overrefunded', netPaid: -500 })]);

    expect(groups.pending).toEqual([]);
    expect(groups.paid.map((i) => i.id)).toEqual(['a']);
  });

  describe('invoiceTitle', () => {
    it('班名去重；沒有班名退回項目種類', () => {
      const item = (type: 'tuition' | 'meal', className: string | null) => ({
        id: Math.random().toString(),
        type,
        amount: 1,
        periodMonth: null,
        className,
      });
      expect(
        invoiceTitle(
          invoice({
            items: [item('tuition', '數學'), item('tuition', '數學'), item('meal', null)],
          }),
        ),
      ).toBe('數學、餐費');
    });
  });

  describe('dueTag', () => {
    const tag = (dueDate: string | null, status: 'unpaid' | 'partial' = 'unpaid') =>
      dueTag(invoice({ dueDate, status }), '2026-10-10');

    it('逾期／今天／7 天內／更晚', () => {
      expect(tag('2026-10-08')).toEqual({ tone: 'overdue', label: '逾期 2 天' });
      expect(tag('2026-10-10')).toEqual({ tone: 'soon', label: '今天到期' });
      expect(tag('2026-10-17')).toEqual({ tone: 'soon', label: '7 天後到期' });
      expect(tag('2026-10-18')).toEqual({ tone: 'inactive', label: '未到期' });
    });

    it('部分繳加前綴；沒有期限日 → null', () => {
      expect(tag('2026-10-12', 'partial')?.label).toBe('部分繳 · 2 天後到期');
      expect(tag(null)).toBeNull();
    });
  });
});

describe('invoicePeriodLabel（#2446，字同管理端 #2316）', () => {
  const item = (type: 'tuition' | 'meal', periodMonth: string | null) => ({
    id: 'x',
    type,
    amount: 1,
    periodMonth,
    className: null,
  });
  it('有月份寫「N 月類型」、去重；超過兩種寫「X 等 N 項」', () => {
    expect(
      invoicePeriodLabel({ items: [item('tuition', '2026-11-01'), item('tuition', '2026-11-01')] }),
    ).toBe('11 月學費');
    expect(invoicePeriodLabel({ items: [item('tuition', '2026-11-01'), item('meal', null)] })).toBe(
      '11 月學費、餐費',
    );
    expect(
      invoicePeriodLabel({
        items: [item('tuition', '2026-10-01'), item('tuition', '2026-11-01'), item('meal', null)],
      }),
    ).toBe('10 月學費 等 3 項');
  });
});

describe('dueSummary（#2446）', () => {
  it('兩句：最久的逾期（天數）。下一張到期；只有一邊就只寫一邊', () => {
    expect(dueSummary('2026-06-10', '2026-11-13', '2026-11-12')).toBe(
      '最久的逾期 6/10（155 天）。下一張 11/13 到期',
    );
    expect(dueSummary(null, '2026-11-12', '2026-11-12')).toBe('下一張 11/12 到期');
    expect(dueSummary(null, null, '2026-11-12')).toBe('');
  });
});

describe('familyPaymentInfo（#2651 N-17）', () => {
  const p = (text: string, campusName: string | null = null) => ({ campusName, text });

  it('全家同一個帳戶：只列一次、不標是誰的', () => {
    expect(
      familyPaymentInfo([
        { name: '甲', paymentInfo: [p('台銀')] },
        { name: '乙', paymentInfo: [p('台銀')] },
      ]),
    ).toEqual([{ label: null, text: '台銀' }]);
  });

  it('跨分校的手足：每段標「孩子（分校）」', () => {
    expect(
      familyPaymentInfo([
        { name: '甲', paymentInfo: [p('台銀', '中正')] },
        { name: '乙', paymentInfo: [p('郵局')] },
      ]),
    ).toEqual([
      { label: '甲（中正）', text: '台銀' },
      { label: '乙', text: '郵局' },
    ]);
  });

  it('只有目前孩子：沿用 API 的分校名（同改版前）', () => {
    expect(
      familyPaymentInfo([{ name: '甲', paymentInfo: [p('台銀', '中正'), p('郵局', '信義')] }]),
    ).toEqual([
      { label: '中正', text: '台銀' },
      { label: '信義', text: '郵局' },
    ]);
  });
});

describe('accountNumber（#2735 E）', () => {
  it('抓最長一串數字、去掉連字號；銀行代號太短不算', () => {
    expect(accountNumber('台灣銀行 景美分行（004）帳號 0123-4567-8901，戶名 晨曦')).toBe(
      '012345678901',
    );
  });
  it('抓不到 8 碼以上 → null', () => {
    expect(accountNumber('台銀 004\n帳號 111')).toBeNull();
    expect(accountNumber('請到櫃檯繳現金')).toBeNull();
  });
});
