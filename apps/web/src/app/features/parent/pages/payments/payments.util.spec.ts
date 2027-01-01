import type {
  ParentInvoice,
  ParentInvoiceListResponse,
  ParentPaidLine,
} from '@core/parent-billing.service';
import {
  accountNumber,
  bandText,
  canReport,
  dueTag,
  familyPaymentInfo,
  groupInvoices,
  howToPay,
  invoicePeriodLabel,
  invoiceTitle,
  itemTypeLabel,
  moreLabel,
  paidLine,
  paidOn,
  reportFormError,
  reportNotice,
  rowLabel,
  statusText,
  voidedOn,
  type HowKid,
} from './payments.util';

const TODAY = '2026-11-10';

const item = (over: Partial<ParentInvoice['items'][number]> = {}) => ({
  id: 'i',
  type: 'tuition' as const,
  amount: 4800,
  periodMonth: '2026-11',
  className: '國二數學 A 班',
  billingPeriodName: null,
  ...over,
});

const invoice = (overrides: Partial<ParentInvoice> = {}): ParentInvoice => ({
  id: 'inv-1',
  report: null,
  withdrawal: null,
  invoiceNo: 'INV-2611-417',
  issuedAt: '2026-11-01',
  dueDate: '2026-11-13',
  campusName: '文山旗艦校',
  status: 'unpaid',
  total: 4800,
  netPaid: 0,
  voidedAt: null,
  items: [item()],
  payments: [],
  createdAt: '2026-11-01T00:00:00.000Z',
  ...overrides,
});

type Meta = ParentInvoiceListResponse['meta'];
const meta = (over: Partial<Meta> = {}): Meta => ({
  total: 1,
  page: 1,
  pageSize: 100,
  totalDue: 2800,
  overpaid: 0,
  settlingClasses: [],
  counts: { pending: 1, paid: 0, voided: 0, free: 0 },
  overdueSince: null,
  nextDue: '2026-11-13',
  paymentInfo: [],
  contacts: [],
  lines: [],
  ...over,
});

describe('itemTypeLabel', () => {
  it('調整看正負寫折扣／補收；退班減的寫「退班」（#3300）', () => {
    const adjust = { type: 'adjustment' as const, amount: -300 };
    expect(itemTypeLabel(adjust)).toBe('折扣');
    expect(itemTypeLabel({ ...adjust, amount: 300 })).toBe('補收');
    expect(itemTypeLabel({ ...adjust, isWithdrawal: true })).toBe('退班');
    expect(itemTypeLabel({ ...adjust, isWaived: true })).toBe('沒上的課');
  });
});

describe('groupInvoices', () => {
  it('待繳＝unpaid/partial；已繳清＝paid＋多退（#1034）；作廢自成一組（#898）', () => {
    const g = groupInvoices([
      invoice({ id: 'a' }),
      invoice({ id: 'b', status: 'partial' }),
      invoice({ id: 'c', status: 'paid' }),
      invoice({ id: 'd', status: 'overrefunded' }),
      invoice({ id: 'v', status: 'void' }),
    ]);
    expect([g.pending, g.paid, g.voided].map((x) => x.map((i) => i.id))).toEqual([
      ['a', 'b'],
      ['c', 'd'],
      ['v'],
    ]);
  });
});

describe('paidOn／voidedOn（③E、③F）', () => {
  const pay = (kind: 'payment' | 'refund', paidAt: string) => ({
    id: paidAt,
    kind,
    amount: 100,
    method: 'cash' as const,
    paidAt,
    receiptNo: null,
  });
  it('繳清日只取收款：退款日比較晚也不算（唐允中那種退班退費）', () => {
    expect(
      paidOn(invoice({ payments: [pay('payment', '2026-09-02'), pay('refund', '2026-10-20')] })),
    ).toBe('2026-09-02');
    expect(paidOn(invoice())).toBeNull();
  });
  it('作廢日換台北日期：UTC 16:30 已是台北隔天', () => {
    expect(voidedOn(invoice({ voidedAt: '2026-10-31T16:30:00Z' }))).toBe('2026-11-01');
    expect(voidedOn(invoice())).toBeNull();
  });
});

describe('invoiceTitle／invoicePeriodLabel', () => {
  it('班名去重；沒有班名退回項目種類', () => {
    expect(
      invoiceTitle(invoice({ items: [item(), item({ className: null, type: 'meal' })] })),
    ).toBe('國二數學 A 班、餐費');
    expect(
      invoiceTitle(
        invoice({ items: [item(), item({ type: 'adjustment', className: null, amount: -2400 })] }),
      ),
    ).toBe('國二數學 A 班');
    // 擁有者 12-08：調整依正負寫「折扣」／「補收」；雜項寫「雜項」
    expect(
      invoiceTitle(
        invoice({ items: [item({ type: 'adjustment', className: null, amount: 500 })] }),
      ),
    ).toBe('補收');
    expect(
      invoiceTitle(
        invoice({ items: [item({ type: 'adjustment', className: null, amount: -500 })] }),
      ),
    ).toBe('折扣');
    expect(
      invoicePeriodLabel(
        invoice({
          items: [item({ type: 'misc', className: null, periodMonth: null, amount: 300 })],
        }),
      ),
    ).toBe('雜項');
  });
  it('月繳「11 月學費」；期繳「{期間名}學費」（Q3）；超過兩種「X 等 N 項」', () => {
    expect(invoicePeriodLabel(invoice())).toBe('11 月學費');
    expect(
      invoicePeriodLabel(
        invoice({ items: [item({ periodMonth: null, billingPeriodName: '2026 年 9–1 月期' })] }),
      ),
    ).toBe('2026 年 9–1 月期學費');
    expect(
      invoicePeriodLabel(
        invoice({
          items: [item(), item({ type: 'meal' }), item({ periodMonth: '2026-10', type: 'meal' })],
        }),
      ),
    ).toBe('11 月學費 等 3 項');
  });
});

describe('dueTag（③B：每一列自己的期限，不寫「最早一張」）', () => {
  it.each([
    ['B1 逾期', invoice({ dueDate: '2026-10-01' }), { tone: 'overdue', label: '逾期 40 天' }],
    ['B2 3 天後', invoice(), { tone: 'soon', label: '3 天後到期' }],
    ['B3 今天', invoice({ dueDate: TODAY }), { tone: 'soon', label: '今天到期' }],
    ['B4 > 3 天', invoice({ dueDate: '2026-11-14' }), null],
    ['B4 沒期限', invoice({ dueDate: null }), null],
    [
      'B5 部分繳＋B2',
      invoice({ status: 'partial' }),
      { tone: 'soon', label: '部分繳 · 3 天後到期' },
    ],
    [
      'B5 部分繳＋B4',
      invoice({ status: 'partial', dueDate: '2026-12-01' }),
      { tone: 'inactive', label: '部分繳' },
    ],
  ])('%s', (_n, inv, expected) => {
    expect(dueTag(inv, TODAY)).toEqual(expected);
  });
});

describe('statusText／rowLabel（③G 狀態、③B 可及名稱）', () => {
  it('B4 沒標籤寫「待繳」；多退寫「多退 N 元」；作廢「已作廢」', () => {
    expect(statusText(invoice({ dueDate: '2026-12-01' }), TODAY)).toBe('待繳');
    expect(statusText(invoice({ status: 'overrefunded', netPaid: -2400 }), TODAY)).toBe(
      '多退 2,400 元',
    );
    expect(statusText(invoice({ status: 'void' }), TODAY)).toBe('已作廢');
  });
  it('多繳（#3219）：「已繳清 · 多繳 300 元」；剛好繳清不寫', () => {
    const over = invoice({ status: 'paid', total: 3600, netPaid: 3900 });
    expect(statusText(over, TODAY)).toBe('已繳清 · 多繳 300 元');
    expect(rowLabel(over, TODAY)).toContain('已繳清 · 多繳 300 元');
    expect(statusText(invoice({ status: 'paid', netPaid: 4800 }), TODAY)).toBe('已繳清');
  });
  it('退班造成的多繳（#3512）：寫班名「已退班，結算中」、不寫金額；決定不退 → 已繳清', () => {
    const at = (classNames: string[], kept: boolean) =>
      invoice({ status: 'paid', total: 1500, netPaid: 3000, withdrawal: { classNames, kept } });
    expect(statusText(at(['國二數學'], false), TODAY)).toBe('國二數學已退班，結算中');
    expect(rowLabel(at(['國二數學'], false), TODAY)).toMatch(/，國二數學已退班，結算中$/);
    expect(statusText(at(['國二英文', '國二數學'], false), TODAY)).toBe(
      '國二英文、國二數學已退班，結算中',
    );
    expect(statusText(at(['國二數學'], true), TODAY)).toBe('已繳清');
  });
  it('名稱不含單號；待繳、已繳清、作廢各一種', () => {
    const partial = invoice({ status: 'partial', netPaid: 2000 });
    expect(rowLabel(partial, TODAY)).toBe(
      '國二數學 A 班 11 月學費，還要繳 2,800 元，部分繳 · 3 天後到期',
    );
    expect(rowLabel(invoice({ status: 'paid', netPaid: 4800 }), TODAY)).toBe(
      '國二數學 A 班 11 月學費，4,800 元，已繳清',
    );
    expect(rowLabel(invoice({ status: 'void' }), TODAY)).toBe(
      '國二數學 A 班 11 月學費，已作廢，不用繳',
    );
  });
});

describe('bandText（③A）', () => {
  const settled = { settled: true, anyDue: false, anyFailed: false };
  it('有待繳：h1 金額、副行同首頁那支、數字列畫', () => {
    expect(bandText('張宇軒', meta(), settled, TODAY)).toEqual({
      title: ['張宇軒 還要繳', '2,800 元。'],
      sub: '3 天後到期 · 11/13（五）',
      stats: true,
    });
  });
  it('還有別張待繳、又有一張多繳：兩句都寫（#3754）', () => {
    expect(bandText('張宇軒', meta({ overpaid: 6000 }), settled, TODAY).sub).toBe(
      '3 天後到期 · 11/13（五）。另外多繳了 6,000 元，可以問補習班怎麼處理。',
    );
    // 待繳那張沒有期限
    expect(bandText('張宇軒', meta({ overpaid: 6000, nextDue: null }), settled, TODAY).sub).toBe(
      '另外多繳了 6,000 元，可以問補習班怎麼處理。',
    );
  });
  it('A7 都繳清了；A12 讀不到 —— 不寫「沒有要繳」', () => {
    expect(bandText('張宇軒', meta({ totalDue: 0, total: 3 }), settled, TODAY)).toEqual({
      title: ['張宇軒 的帳單', '都繳清了。'],
      sub: '',
      stats: true,
    });
    // #3219：多繳了要說，不能只寫都繳清了
    expect(
      bandText('張宇軒', meta({ totalDue: 0, total: 3, overpaid: 300 }), settled, TODAY).sub,
    ).toBe('多繳了 300 元，可以問補習班怎麼處理。');
    // #3512：退班結算中寫班名；別張另外多繳的照寫
    const settling = { totalDue: 0, total: 3, settlingClasses: ['國二數學'] };
    expect(bandText('張宇軒', meta(settling), settled, TODAY).sub).toBe('國二數學已退班，結算中。');
    expect(bandText('張宇軒', meta({ ...settling, overpaid: 300 }), settled, TODAY).sub).toBe(
      '國二數學已退班，結算中。另外多繳了 300 元，可以問補習班怎麼處理。',
    );
    expect(bandText('張宇軒', null, settled, TODAY)).toEqual({
      title: ['張宇軒', '帳單沒讀到。'],
      sub: '',
      stats: false,
    });
  });
  it.each([
    ['A8', settled, '補習班開單後會出現在這裡。'],
    ['A9', { ...settled, anyDue: true, anyFailed: true }, '其他孩子還要繳，在下面。'],
    ['A9b', { ...settled, anyFailed: true }, '其他孩子的帳單有的沒讀到，在下面。'],
    ['A9c 全家摘要還在讀＝骨架', { ...settled, settled: false }, null],
  ])('%s', (_n, family, sub) => {
    expect(bandText('張語晨', meta({ totalDue: 0, total: 0 }), family, TODAY)).toEqual({
      title: ['張語晨', '沒有要繳的帳單。'],
      sub,
      stats: false,
    });
  });
});

describe('howToPay（③D，帳戶與電話同一組孩子 Q6）', () => {
  const kid = (name: string, totalDue: number, campus: string, acct: string): HowKid => ({
    name,
    totalDue,
    paymentInfo: [{ campusName: campus, text: acct }],
    contacts: [{ campusName: campus, phone: `02-${campus}`, businessHours: null }],
  });
  const yuchen = kid('張語晨', 0, '景美分校', '景美帳戶 12345678');
  const yuxuan = kid('張宇軒', 2800, '文山旗艦校', '文山帳戶 87654321');

  it('目前孩子沒待繳、手足有：畫手足的帳戶，電話也是手足分校的（不是目前孩子的）', () => {
    expect(howToPay(yuchen, [yuxuan], false)).toEqual({
      accounts: [{ label: null, text: '文山帳戶 87654321' }],
      contacts: yuxuan.contacts,
      copyAmount: null,
    });
  });
  it('兩種帳戶：段頭「孩子（分校）」、兩支電話、不給複製金額（Q1）', () => {
    const me = kid('張允澤', 3200, '景美分校', '景美帳戶 12345678');
    const how = howToPay(me, [yuxuan], false)!;
    expect(how.accounts.map((a) => a.label)).toEqual([
      '張允澤（景美分校）',
      '張宇軒（文山旗艦校）',
    ]);
    expect(how.contacts.map((c) => c.phone)).toEqual(['02-景美分校', '02-文山旗艦校']);
    expect(how.copyAmount).toBeNull();
  });
  it('一種帳戶、目前孩子有待繳：複製金額是目前孩子的，不是全家合計', () => {
    const me = kid('張允澤', 3200, '文山旗艦校', '文山帳戶 87654321');
    expect(howToPay(me, [yuxuan], false)!.copyAmount).toBe(3200);
  });
  it('兩個孩子同分校同一支電話：只列一次（以號碼去重）', () => {
    const me = kid('張允澤', 3200, '文山旗艦校', '文山帳戶 87654321');
    expect(howToPay(me, [yuxuan], false)!.contacts).toEqual(yuxuan.contacts);
  });
  it('只因手足讀不到才出現：用目前孩子的帳戶與電話；都沒有就不畫', () => {
    expect(howToPay(yuchen, [], true)!.accounts[0].text).toBe('景美帳戶 12345678');
    expect(howToPay(yuchen, [], false)).toBeNull();
  });
});

describe('familyPaymentInfo', () => {
  it('同一個帳戶只列一次不標；只有一個孩子沿用 API 分校名；跨孩子沒分校名只寫名字', () => {
    const same = { campusName: null, text: 'A' };
    expect(
      familyPaymentInfo([
        { name: '甲', paymentInfo: [same] },
        { name: '乙', paymentInfo: [same] },
      ]),
    ).toEqual([{ label: null, text: 'A' }]);
    expect(
      familyPaymentInfo([
        {
          name: '甲',
          paymentInfo: [
            { campusName: '文山', text: 'A' },
            { campusName: '景美', text: 'B' },
          ],
        },
      ]).map((x) => x.label),
    ).toEqual(['文山', '景美']);
    expect(
      familyPaymentInfo([
        { name: '甲', paymentInfo: [{ campusName: null, text: 'A' }] },
        { name: '乙', paymentInfo: [{ campusName: '景美', text: 'B' }] },
      ]).map((x) => x.label),
    ).toEqual(['甲', '乙（景美）']);
  });
});

describe('moreLabel（③E4）', () => {
  it('已繳清還沒載完寫已繳清；只剩作廢寫作廢；都帶張數', () => {
    const g = groupInvoices([invoice({ status: 'paid' })]);
    expect(moreLabel({ pending: 0, paid: 5, voided: 0, free: 0 }, g)).toBe(
      '看更早的已繳清（還有 4 張）',
    );
    expect(moreLabel({ pending: 0, paid: 1, voided: 2, free: 0 }, g)).toBe(
      '看其餘作廢的帳單（還有 2 張）',
    );
  });
});

describe('accountNumber（#2735 E）', () => {
  it('抓最長一串數字、去掉連字號；銀行代號太短不算；抓不到 null', () => {
    expect(accountNumber('台灣銀行（004）\n帳號 1234-5678-9012')).toBe('123456789012');
    expect(accountNumber('請洽櫃檯 004')).toBeNull();
    // 8 碼門檻：7 碼市話、6 碼分機不是帳號（#2767 二讀）
    expect(accountNumber('櫃檯 291-6688')).toBeNull();
    expect(accountNumber('分機 123456')).toBeNull();
    expect(accountNumber('帳號 1234-5678')).toBe('12345678');
  });
});

describe('我已轉帳（R5-7）：reportNotice／canReport／reportFormError／rowLabel', () => {
  // 11/9 23:30 台北（UTC 15:30）——日期用台北的，不是 UTC 的
  const pending = {
    status: 'pending' as const,
    reportedAt: '2026-11-09T15:30:00Z',
    last5: '12345',
    amount: 2800,
  };

  it('G5 三態：沒回報／等確認（金額、末五碼有才寫）／櫃檯沒對到', () => {
    expect(reportNotice(invoice())).toBe('轉帳之後按「我已轉帳」，櫃檯對完帳這裡會更新。');
    expect(reportNotice(invoice({ report: pending }))).toBe(
      '你 11/9 回報已轉帳 2,800 元，末五碼 12345，等櫃檯確認。',
    );
    expect(reportNotice(invoice({ report: { ...pending, amount: null, last5: null } }))).toBe(
      '你 11/9 回報已轉帳，等櫃檯確認。',
    );
    expect(reportNotice(invoice({ report: { ...pending, status: 'dismissed' } }))).toBe(
      '櫃檯沒有對到你 11/9 回報的轉帳，請打電話問櫃檯。',
    );
  });

  it('canReport：待繳／部分繳且沒有等確認的才給；被標沒收到可以再報；繳清／作廢不給', () => {
    expect(canReport(invoice())).toBe(true);
    expect(canReport(invoice({ status: 'partial' }))).toBe(true);
    expect(canReport(invoice({ report: pending }))).toBe(false);
    expect(canReport(invoice({ report: { ...pending, status: 'dismissed' } }))).toBe(true);
    expect(canReport(invoice({ status: 'paid' }))).toBe(false);
    expect(canReport(invoice({ status: 'void' }))).toBe(false);
  });

  it('reportFormError：都可留空；末五碼要 5 個數字；金額要正整數', () => {
    expect(reportFormError({ last5: '', amount: '' })).toBeNull();
    expect(reportFormError({ last5: ' 12345 ', amount: '2800' })).toBeNull();
    expect(reportFormError({ last5: '1234', amount: '' })).toBe('末五碼請填 5 個數字，或留空');
    expect(reportFormError({ last5: '12a45', amount: '' })).toBe('末五碼請填 5 個數字，或留空');
    expect(reportFormError({ last5: '', amount: '0' })).toBe('金額請填數字，或留空');
    expect(reportFormError({ last5: '', amount: '2,800' })).toBe('金額請填數字，或留空');
  });

  it('列的可及名稱：等確認的帶「已回報，等確認」；被標沒收到的不帶', () => {
    expect(rowLabel(invoice({ report: pending }), TODAY)).toBe(
      '國二數學 A 班 11 月學費，還要繳 4,800 元，3 天後到期，已回報，等確認',
    );
    expect(rowLabel(invoice({ report: { ...pending, status: 'dismissed' } }), TODAY)).toBe(
      '國二數學 A 班 11 月學費，還要繳 4,800 元，3 天後到期',
    );
  });
});

describe('paidLine（③A 色面摘要一行，R40，#3378）', () => {
  const line = (over: Partial<ParentPaidLine>): ParentPaidLine => ({
    enrollmentId: 'e',
    className: '國二英文班',
    mode: 'monthly',
    suspended: false,
    month: null,
    period: null,
    paid: 0,
    free: false,
    purchased: null,
    remaining: null,
    released: null,
    refunded: false,
    ended: null,
    kept: false,
    reenrolled: false,
    makeups: [],
    contacts: [],
    ...over,
  });
  const text = (l: ParentPaidLine) => {
    const { label, detail } = paidLine(l, '小明');
    return `${label}：${detail}`;
  };

  it('擁有者的三行範例：班名＋方式，期繳寫期名與起訖', () => {
    expect(text(line({ month: '2027-01', paid: 4000 }))).toBe(
      '國二英文班（月繳）：1 月已繳 4,000 元',
    );
    expect(
      text(
        line({
          className: '國二自然班',
          mode: 'period',
          period: { name: '2027 上學期', startDate: '2027-02-01', endDate: '2027-06-30' },
          paid: 15000,
        }),
      ),
    ).toBe('國二自然班（期繳・2027 上學期 2/1–6/30）：已繳 15,000 元');
    expect(
      text(
        line({
          className: '國二數學班',
          mode: 'session_pack',
          purchased: 12,
          remaining: 9,
          paid: 6000,
        }),
      ),
    ).toBe('國二數學班（堂數）：還剩 9 堂，買了 12 堂，已繳 6,000 元');
  });

  it('停權中的班：前面多寫「停權中」，三種繳費方式都寫（#3495）', () => {
    const paused = (over: Partial<ParentPaidLine>) => text(line({ suspended: true, ...over }));
    expect(paused({ mode: 'session_pack', purchased: 12, remaining: 9, paid: 6000 })).toBe(
      '國二英文班（堂數）：停權中，還剩 9 堂，買了 12 堂，已繳 6,000 元',
    );
    expect(paused({ month: '2027-01', paid: 4000 })).toBe(
      '國二英文班（月繳）：停權中，1 月已繳 4,000 元',
    );
    expect(
      paused({
        mode: 'period',
        period: { name: '2027 上學期', startDate: '2027-02-01', endDate: '2027-06-30' },
        paid: 15000,
      }),
    ).toBe('國二英文班（期繳・2027 上學期 2/1–6/30）：停權中，已繳 15,000 元');
    expect(paused({ mode: 'period' })).toBe('國二英文班（期繳）：停權中，現在不在收費期間');
  });

  it('期繳但現在不在任何一期：不寫「已繳 0 元」', () => {
    expect(text(line({ mode: 'period', period: null }))).toBe(
      '國二英文班（期繳）：現在不在收費期間',
    );
  });

  it('堂數超上（剩餘是負的）寫「已超上 N 堂」，不寫負數', () => {
    expect(text(line({ mode: 'session_pack', purchased: 12, remaining: -2, paid: 6000 }))).toBe(
      '國二英文班（堂數）：已超上 2 堂，買了 12 堂，已繳 6,000 元',
    );
  });

  describe('結束後堂數還有剩（#3404 定案）', () => {
    const ended = (over: Partial<ParentPaidLine>) =>
      paidLine(
        line({
          mode: 'session_pack',
          ended: 'class',
          purchased: 8,
          released: 0,
          remaining: 1,
          paid: 6000,
          ...over,
        }),
        '小明',
      );
    const ASK = '想知道剩下的堂數怎麼處理，可以問補習班。';
    const KEPT = '剩下的堂數會幫您留著，要用的時候請跟補習班說一聲。';

    it('還沒決定：請他問補習班、給電話', () => {
      expect(ended({})).toEqual({
        label: '國二英文班（堂數）',
        detail: `小明在這個班的課已經結束。買了 8 堂，目前還剩 1 堂。已繳 6,000 元。${ASK}`,
        ask: true,
      });
    });

    it('已保留、自己退班：會幫您留著，不給電話', () => {
      expect(ended({ kept: true })).toMatchObject({
        detail: `小明在這個班的課已經結束。買了 8 堂，目前還剩 1 堂。已繳 6,000 元。${KEPT}`,
        ask: false,
      });
      expect(ended({ ended: 'withdrawn', kept: true })).toMatchObject({
        detail: `小明已經退班。買了 8 堂，目前還剩 1 堂。已繳 6,000 元。${KEPT}`,
        ask: false,
      });
    });

    it('退過堂數與錢：寫退了幾堂、已繳是扣掉退款之後的', () => {
      expect(ended({ kept: true, released: 3, refunded: true, paid: 3750 }).detail).toBe(
        `小明在這個班的課已經結束。買了 8 堂，退了 3 堂，目前還剩 1 堂。扣掉退給您的錢，已繳 3,750 元。${KEPT}`,
      );
    });

    it('還有補課：寫哪天、會用掉幾堂；用得完就不請他問，用不完照寫', () => {
      expect(ended({ makeups: ['2027-02-03'] })).toMatchObject({
        detail:
          '小明在這個班的課已經結束，2/3 還有一堂補課。買了 8 堂，目前還剩 1 堂。2/3 來補課會用掉 1 堂。已繳 6,000 元。',
        ask: false,
      });
      expect(ended({ makeups: ['2027-02-03'], remaining: 2 })).toMatchObject({
        detail: `小明在這個班的課已經結束，2/3 還有一堂補課。買了 8 堂，目前還剩 2 堂。2/3 來補課會用掉 1 堂。已繳 6,000 元。${ASK}`,
        ask: true,
      });
      expect(ended({ makeups: ['2027-02-03', '2027-02-10'], remaining: 2 }).detail).toBe(
        '小明在這個班的課已經結束，2/3、2/10 還有 2 堂補課。買了 8 堂，目前還剩 2 堂。2/3、2/10 來補課會用掉 2 堂。已繳 6,000 元。',
      );
    });

    it('0 元買的堂數（#3469）：堂數制照舊，寫「已繳 0 元」，不寫「不收學費」', () => {
      for (const over of [{}, { ended: 'withdrawn' as const, kept: true }]) {
        const { detail } = ended({ paid: 0, ...over });
        expect(detail).toContain('買了 8 堂，目前還剩 1 堂。已繳 0 元。');
        expect(detail).not.toContain('不收學費');
      }
    });

    it('同一班又重新報名：不說這個班的課結束，也不說已經退班', () => {
      for (const over of [{}, { ended: 'withdrawn' as const, kept: true }]) {
        expect(ended({ reenrolled: true, ...over }).detail).toMatch(
          /^小明之前報名的這一期已經結束。買了 8 堂/,
        );
      }
    });
  });
});

describe('0 元帳單（#3469）', () => {
  const pay = (kind: 'payment' | 'refund', amount: number) => ({
    id: `${kind}-${amount}`,
    kind,
    amount,
    method: 'cash' as const,
    paidAt: '2026-11-02',
    receiptNo: null,
  });
  const free = invoice({ status: 'paid', total: 0, netPaid: 0, items: [item({ amount: 0 })] });

  it('1 沒收過款的 0 元單：狀態「不用繳」，報讀名稱不念金額', () => {
    expect(statusText(free, TODAY)).toBe('不用繳');
    expect(rowLabel(free, TODAY)).toBe('國二數學 A 班 11 月學費，不用繳');
  });

  it('2 收 3,000、退 3,000、應繳減到 0：應繳和已收跟 0 元單一樣，但有收退款 → 仍是已繳清', () => {
    const refunded = invoice({
      status: 'paid',
      total: 0,
      netPaid: 0,
      items: [item({ amount: 3000 }), item({ id: 'adj', type: 'adjustment', amount: -3000 })],
      payments: [pay('payment', 3000), pay('refund', 3000)],
    });
    expect(statusText(refunded, TODAY)).toBe('已繳清');
    expect(rowLabel(refunded, TODAY)).toContain('，0 元，已繳清');
  });

  it('3 應繳 0、已收 3,000：仍是多繳；退班造成的寫結算中', () => {
    const over = invoice({
      status: 'paid',
      total: 0,
      netPaid: 3000,
      payments: [pay('payment', 3000)],
    });
    expect(statusText(over, TODAY)).toBe('已繳清 · 多繳 3,000 元');
    expect(
      statusText({ ...over, withdrawal: { classNames: ['國二數學'], kept: false } }, TODAY),
    ).toBe('國二數學已退班，結算中');
  });

  it('作廢的 0 元單：已作廢', () => {
    expect(statusText({ ...free, status: 'void', voidedAt: '2026-11-03' }, TODAY)).toBe('已作廢');
  });

  it('6 最上面那行：開了 0 元學費寫「11 月不收學費」「這期不收學費」，停權照加前綴；堂數制照舊', () => {
    const base: ParentPaidLine = {
      enrollmentId: 'e',
      className: '國二英文班',
      mode: 'monthly',
      suspended: false,
      month: '2026-11',
      period: null,
      paid: 0,
      free: true,
      purchased: null,
      remaining: null,
      released: null,
      refunded: false,
      ended: null,
      kept: false,
      reenrolled: false,
      makeups: [],
      contacts: [],
    };
    expect(paidLine(base, '小明').detail).toBe('11 月不收學費');
    expect(paidLine({ ...base, free: false }, '小明').detail).toBe('11 月已繳 0 元');
    expect(paidLine({ ...base, suspended: true }, '小明').detail).toBe('停權中，11 月不收學費');
    const period = { name: '2027 上學期', startDate: '2027-02-01', endDate: '2027-06-30' };
    expect(paidLine({ ...base, mode: 'period', month: null, period }, '小明').detail).toBe(
      '這期不收學費',
    );
  });

  it('頁首：已繳清那章全是不用繳（作廢的不算）→「沒有要繳的帳單。」、不寫「開單後會出現」；混了一般繳清的照舊', () => {
    const family = { settled: true, anyDue: false, anyFailed: false };
    const allFree = meta({
      totalDue: 0,
      total: 2,
      counts: { pending: 0, paid: 1, voided: 1, free: 1 },
    });
    expect(bandText('小明', allFree, family, TODAY)).toEqual({
      title: ['小明', '沒有要繳的帳單。'],
      sub: '',
      stats: true,
    });
    // 全家摘要還在讀：照舊骨架
    expect(bandText('小明', allFree, { ...family, settled: false }, TODAY).sub).toBeNull();
    // 其他孩子還要繳：那一小行照寫
    expect(bandText('小明', allFree, { ...family, anyDue: true }, TODAY).sub).toBe(
      '其他孩子還要繳，在下面。',
    );
    const mixed = meta({
      totalDue: 0,
      total: 2,
      counts: { pending: 0, paid: 2, voided: 0, free: 1 },
    });
    expect(bandText('小明', mixed, family, TODAY).title).toEqual(['小明 的帳單', '都繳清了。']);
  });

  it('頁首：全是不用繳又有多繳（API 正常不會這樣）→ 標題照寫「沒有要繳的帳單。」，多繳那句照寫不吞掉', () => {
    const allFreeOver = meta({
      totalDue: 0,
      total: 1,
      overpaid: 500,
      counts: { pending: 0, paid: 1, voided: 0, free: 1 },
    });
    expect(
      bandText('小明', allFreeOver, { settled: true, anyDue: false, anyFailed: false }, TODAY),
    ).toEqual({
      title: ['小明', '沒有要繳的帳單。'],
      sub: '多繳了 500 元，可以問補習班怎麼處理。',
      stats: true,
    });
  });
});
