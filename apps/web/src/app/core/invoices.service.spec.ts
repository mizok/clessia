import {
  INVOICE_STATUS_LABELS,
  invoiceItemDescription,
  invoiceItemLabel,
  invoiceStatusText,
  isFreeInvoice,
  zeroItemText,
} from './invoices.service';

/** #2621 C-39：管理端與家長端同一組帳單狀態字（rules/ui-wording「帳單狀態」） */
describe('INVOICE_STATUS_LABELS', () => {
  it('待繳／部分繳／已繳清／已作廢；多退照舊（淨額 < 0 是退多了，不是收多了）', () => {
    expect(INVOICE_STATUS_LABELS).toEqual({
      unpaid: '待繳',
      partial: '部分繳',
      paid: '已繳清',
      void: '已作廢',
      overrefunded: '多退',
    });
  });
});

// 擁有者 12-08：DB 的 adjustment 不再寫「調整」，依正負寫「折扣」／「補收」；雜項寫「雜項」
describe('invoiceItemLabel', () => {
  it('調整負數＝折扣、正數＝補收；其餘照類型', () => {
    expect(invoiceItemLabel({ type: 'adjustment', amount: -300 })).toBe('折扣');
    expect(invoiceItemLabel({ type: 'adjustment', amount: 300 })).toBe('補收');
    expect(invoiceItemLabel({ type: 'adjustment', amount: -300, waiverRole: 'waive' })).toBe(
      '沒上的課',
    );
    expect(invoiceItemLabel({ type: 'adjustment', amount: 300, waiverRole: 'recharge' })).toBe(
      '補收',
    );
    // 退班減的那筆不是折扣（#3300）
    const note = '退班：只收已上的，4 堂中上 2 堂';
    expect(invoiceItemLabel({ type: 'adjustment', amount: -300, note })).toBe('退班');
    expect(
      invoiceItemDescription({
        className: '數學',
        note,
        periodMonth: null,
        billingPeriodName: null,
      }),
    ).toBe('數學 · 只收已上的，4 堂中上 2 堂');
    // 班延期改過期的（#3529）：現在哪期、原本哪期都寫，開帳時的算式留著
    expect(
      invoiceItemDescription({
        className: '數學',
        note: '按 6/12 堂',
        periodMonth: null,
        billingPeriodName: '1–3 月',
        movedFrom: { label: '10–12 月', opensOn: '2027-01-05' },
      }),
    ).toBe('數學 · 1–3 月 · 原 10–12 月，班改到 1/5 開課 · 按 6/12 堂');
    expect(invoiceItemLabel({ type: 'misc', amount: 800 })).toBe('雜項');
    expect(invoiceItemLabel({ type: 'tuition', amount: 3000 })).toBe('學費');
  });

  it('班結束後減的寫「班結束」（#3404）', () => {
    const note = '班結束：帳單減少';
    expect(invoiceItemLabel({ type: 'adjustment', amount: -1000, note })).toBe('班結束');
    expect(
      invoiceItemDescription({
        className: '數學',
        note,
        periodMonth: null,
        billingPeriodName: null,
      }),
    ).toBe('數學 · 帳單減少');
  });
});

/** #3469：0 元單的字，管理端家長端同一支 */
describe('isFreeInvoice／invoiceStatusText／zeroItemText', () => {
  const free = { status: 'paid' as const, total: 0, netPaid: 0, payments: [] };

  it('沒作廢、應繳 0、已收 0、沒有收退款 → 不用繳', () => {
    expect(isFreeInvoice(free)).toBe(true);
    expect(invoiceStatusText(free)).toBe('不用繳');
  });

  it('收 3,000 退 3,000 減到 0（有收退款）、作廢、應繳不是 0、已收不是 0：都不是不用繳，照原本的字', () => {
    const refunded = { ...free, payments: [{ kind: 'payment' }, { kind: 'refund' }] };
    expect(isFreeInvoice(refunded)).toBe(false);
    expect(invoiceStatusText(refunded)).toBe('已繳清');
    expect(invoiceStatusText({ ...free, status: 'void' })).toBe('已作廢');
    // 收 3,000 退 3,000、應繳仍是 3,000：推導是待繳（淨收 0），不是已繳清
    expect(
      invoiceStatusText({ status: 'unpaid', total: 3000, netPaid: 0, payments: [{}, {}] }),
    ).toBe('待繳');
    expect(isFreeInvoice({ ...free, netPaid: 300, payments: [{}] })).toBe(false);
  });

  it('明細 0 的列：學費「不收學費」、其他「不收費」；不是 0、作廢單 → null', () => {
    const open = { status: 'paid' as const };
    expect(zeroItemText({ type: 'tuition', amount: 0 }, open)).toBe('不收學費');
    expect(zeroItemText({ type: 'meal', amount: 0 }, open)).toBe('不收費');
    expect(zeroItemText({ type: 'session_pack', amount: 0 }, { status: 'unpaid' })).toBe('不收費');
    expect(zeroItemText({ type: 'tuition', amount: 3000 }, open)).toBeNull();
    expect(zeroItemText({ type: 'tuition', amount: 0 }, { status: 'void' })).toBeNull();
  });
});
