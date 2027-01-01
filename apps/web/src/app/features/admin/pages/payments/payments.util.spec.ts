import {
  invoicePeriodLabel,
  canCollect,
  canReceipt,
  invoiceExportRow,
  daysOverdue,
  daysUntilDue,
  isOverdue,
  outstanding,
  overRefunded,
  receiptNoOf,
  paymentWriteFailedToast,
  parentReportBlock,
  parentReportLine,
  periodSpan,
  periodText,
  pendingClassesNote,
  voidedToast,
} from './payments.util';
import type { Invoice, InvoiceItem, PaymentRecord } from '@core/invoices.service';

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: 'i1',
    orgId: 'o1',
    studentId: 's1',
    invoiceNo: null,
    studentName: '陳小明',
    studentGrade: null,
    issuedAt: '2026-08-01',
    dueDate: '2026-08-15',
    note: null,
    status: 'unpaid',
    total: 3000,
    netPaid: 0,
    voidedAt: null,
    voidedBy: null,
    voidReason: null,
    items: [],
    payments: [],
    createdAt: '2026-08-01T00:00:00Z',
    updatedAt: '2026-08-01T00:00:00Z',
    ...overrides,
  };
}

function payment(overrides: Partial<PaymentRecord> = {}): PaymentRecord {
  return {
    id: 'p1',
    kind: 'payment',
    amount: 1000,
    method: 'cash',
    paidAt: '2026-08-10',
    proofPath: null,
    receiptNo: 12,
    note: null,
    recordedBy: 'u1',
    ...overrides,
  };
}

const TODAY = '2026-08-29';

describe('isOverdue', () => {
  it('過了到期日又沒繳清就是逾期', () => {
    expect(isOverdue(invoice(), TODAY)).toBe(true);
  });

  // 逾期是「未繳清」的衍生標記 —— 繳清的帳單再久也不是欠繳（billing-rules 規則 4）
  it('繳清的帳單不算逾期，即使早就過期', () => {
    expect(isOverdue(invoice({ status: 'paid', netPaid: 3000 }), TODAY)).toBe(false);
  });

  it('部分繳但過期，算逾期', () => {
    expect(isOverdue(invoice({ status: 'partial', netPaid: 1000 }), TODAY)).toBe(true);
  });

  // 沒有到期日就沒有「過了」可言。用 Date 解析 null 會得到 1970，那會讓整批舊帳單誤報逾期
  it('沒有到期日就不會逾期', () => {
    expect(isOverdue(invoice({ dueDate: null }), TODAY)).toBe(false);
  });

  // spec 寫的是「過了 due_date」—— 當天還在期限內
  it('到期日當天不算逾期', () => {
    expect(isOverdue(invoice({ dueDate: TODAY }), TODAY)).toBe(false);
  });

  it('到期日還沒到不算逾期', () => {
    expect(isOverdue(invoice({ dueDate: '2026-09-30' }), TODAY)).toBe(false);
  });

  // 字串比較才不會被時區推走一天；'2026-09-02' > '2026-08-29' 在字典序上也成立
  it('跨月比較用日期字串，不會被時區推掉一天', () => {
    expect(isOverdue(invoice({ dueDate: '2026-09-02' }), '2026-09-01')).toBe(false);
    expect(isOverdue(invoice({ dueDate: '2026-08-31' }), '2026-09-01')).toBe(true);
  });
});

describe('outstanding', () => {
  it('未繳時等於應繳總額', () => {
    expect(outstanding(invoice())).toBe(3000);
  });

  it('部分繳時是差額', () => {
    expect(outstanding(invoice({ netPaid: 1200 }))).toBe(1800);
  });

  it('繳清時是零', () => {
    expect(outstanding(invoice({ netPaid: 3000 }))).toBe(0);
  });

  // 退費多於應繳（例如整筆退掉又有調整）—— 夾成 0 會讓「要退多少」看不見
  it('溢繳回負數，不夾成零', () => {
    expect(outstanding(invoice({ netPaid: 3500 }))).toBe(-500);
  });
});

/**
 * #898：作廢單不逾期、不欠 —— 它的 total − netPaid 是全額，
 * 讓它逾期或欠錢就是叫行政去催一張不存在的帳單。
 */
describe('作廢單', () => {
  const voided = invoice({
    status: 'void',
    dueDate: '2026-08-01',
    voidedAt: '2026-08-20T00:00:00Z',
  });

  it('過了到期日也不算逾期', () => {
    expect(isOverdue(voided, TODAY)).toBe(false);
  });

  it('不欠任何錢', () => {
    expect(outstanding(voided)).toBe(0);
  });
});

describe('receiptNoOf', () => {
  it('沒有收款記錄就沒有收據號', () => {
    expect(receiptNoOf(invoice())).toBeNull();
  });

  // 收據印的是最近一次收款的號碼
  it('取最近一次收款的收據號', () => {
    const inv = invoice({
      payments: [
        payment({ id: 'p1', paidAt: '2026-08-10', receiptNo: 12 }),
        payment({ id: 'p2', paidAt: '2026-08-20', receiptNo: 31 }),
      ],
    });

    expect(receiptNoOf(inv)).toBe(31);
  });

  // 退費不開收據 —— 拿它的號碼去印會印出一張不存在的收款憑證
  it('退費不算收據，只有退費時回 null', () => {
    const inv = invoice({
      payments: [payment({ kind: 'refund', receiptNo: null })],
    });

    expect(receiptNoOf(inv)).toBeNull();
  });

  it('最近一筆是退費時，取更早的那筆收款', () => {
    const inv = invoice({
      payments: [
        payment({ id: 'p1', paidAt: '2026-08-10', receiptNo: 12 }),
        payment({ id: 'p2', paidAt: '2026-08-20', kind: 'refund', receiptNo: null }),
      ],
    });

    expect(receiptNoOf(inv)).toBe(12);
  });
});

// #1034：收 1,000、退 1,500（淨額 −500）以前被報成「尚欠 1,500」
describe('outstanding／overRefunded —— 多退（淨額 < 0）', () => {
  const overrefunded = invoice({ total: 1000, netPaid: -500, status: 'overrefunded' });

  it('多退不算欠', () => {
    expect(outstanding(overrefunded)).toBe(0);
  });

  it('多退顯示退多了多少', () => {
    expect(overRefunded(overrefunded)).toBe(500);
  });

  it('不是多退的帳單 overRefunded 是 0（溢繳照舊由 outstanding 的負數表達）', () => {
    expect(overRefunded(invoice({ total: 1000, netPaid: 1200, status: 'paid' }))).toBe(0);
    expect(outstanding(invoice({ total: 1000, netPaid: 1200, status: 'paid' }))).toBe(-200);
  });
});

describe('daysUntilDue／daysOverdue —— 純日期字串，不走本地時區', () => {
  it('今天到期是 0 天；逾期的帳單回 0（不是負數）', () => {
    expect(daysUntilDue(invoice({ dueDate: '2026-10-08' }), '2026-10-08')).toBe(0);
    expect(daysUntilDue(invoice({ dueDate: '2026-10-07' }), '2026-10-08')).toBe(0);
  });

  it('跨月、跨年照日曆算', () => {
    expect(daysUntilDue(invoice({ dueDate: '2026-11-02' }), '2026-10-30')).toBe(3);
    expect(daysUntilDue(invoice({ dueDate: '2027-01-02' }), '2026-12-30')).toBe(3);
    expect(daysOverdue(invoice({ dueDate: '2026-09-28' }), '2026-10-02')).toBe(4);
  });

  it('沒有到期日回 0；到期日當天不算逾期', () => {
    expect(daysUntilDue(invoice({ dueDate: null }), '2026-10-08')).toBe(0);
    expect(daysOverdue(invoice({ dueDate: null }), '2026-10-08')).toBe(0);
    expect(daysOverdue(invoice({ dueDate: '2026-10-08' }), '2026-10-08')).toBe(0);
  });
});

describe('canCollect／canReceipt —— 列上鈕各自顯示的條件', () => {
  it('未繳清與部分繳：可收款；沒有收款所以沒有收據', () => {
    for (const inv of [invoice(), invoice({ status: 'partial', netPaid: 1000 })]) {
      expect(canCollect(inv)).toBe(true);
    }
    expect(canReceipt(invoice())).toBe(false);
  });

  it('繳清：不收款、有收據（有收款記錄）', () => {
    const paid = invoice({ status: 'paid', netPaid: 3000, payments: [payment()] });
    expect(canCollect(paid)).toBe(false);
    expect(canReceipt(paid)).toBe(true);
  });

  it('作廢：都沒有（作廢單不欠，也不該再印收據）', () => {
    const voided = invoice({ status: 'void', payments: [payment()] });
    expect(canCollect(voided)).toBe(false);
    expect(canReceipt(voided)).toBe(false);
  });

  it('多退：不收款（不欠）；有收款記錄所以還印得出收據', () => {
    const over = invoice({ status: 'overrefunded', netPaid: -100, payments: [payment()] });
    expect(canCollect(over)).toBe(false);
    expect(canReceipt(over)).toBe(true);
  });

  it('部分繳：收款可（還欠），收據也可（已有一筆）', () => {
    const part = invoice({ status: 'partial', netPaid: 1000, payments: [payment()] });
    expect(canCollect(part)).toBe(true);
    expect(canReceipt(part)).toBe(true);
  });
});

describe('invoiceExportRow', () => {
  const base = {
    invoiceNo: 'INV-2610-012',
    studentName: '陳小明',
    studentGrade: '國一',
    issuedAt: '2026-10-01',
    dueDate: '2026-10-10',
    status: 'partial',
    total: 5000,
    netPaid: 2000,
    payments: [],
  } as unknown as Invoice;

  it('欄位順序與值；尚欠＝應繳−已收；過了期限且未繳清標「是」', () => {
    const row = invoiceExportRow(base, '2026-10-20');
    expect(Object.keys(row)).toEqual([
      '帳單編號',
      '學生',
      '年級',
      '開立日',
      '繳費期限',
      '應繳',
      '已收',
      '尚欠',
      '狀態',
      '逾期',
    ]);
    expect(row).toMatchObject({ 帳單編號: 'INV-2610-012', 尚欠: 3000, 狀態: '部分繳', 逾期: '是' });
  });

  it('沒到期日、沒編號：留空，不寫 null', () => {
    const row = invoiceExportRow({ ...base, invoiceNo: null, dueDate: null }, '2026-10-20');
    expect(row).toMatchObject({ 帳單編號: '', 繳費期限: '', 逾期: '' });
  });
});

describe('invoicePeriodLabel（#2316）', () => {
  const item = (o: object) =>
    ({ type: 'tuition', periodMonth: null, note: null, ...o }) as Invoice['items'][number];
  it('月結：月份＋類型', () => {
    expect(invoicePeriodLabel({ items: [item({ periodMonth: '2026-11-01' })] })).toBe('11 月學費');
  });
  it('沒有月份：類型＋備註；沒備註只寫類型', () => {
    expect(invoicePeriodLabel({ items: [item({ note: '展示用' })] })).toBe('學費（展示用）');
    expect(invoicePeriodLabel({ items: [item({ type: 'session_pack' })] })).toBe('堂數包');
  });
  it('試聽單（④）：只寫備註（備註自己就以「試聽」開頭），沒備註寫「試聽」', () => {
    expect(
      invoicePeriodLabel({
        items: [item({ type: 'trial', note: '試聽 2 堂 · 國一數學 · 12/10' })],
      }),
    ).toBe('試聽 2 堂 · 國一數學 · 12/10');
    expect(invoicePeriodLabel({ items: [item({ type: 'trial' })] })).toBe('試聽');
  });
  it('沒有月份時補到期日（#2621 C-15）；有月份或沒到期日就不補', () => {
    expect(invoicePeriodLabel({ items: [item({ note: '展示用' })], dueDate: '2026-07-15' })).toBe(
      '學費（展示用） · 7/15 到期',
    );
    expect(
      invoicePeriodLabel({ items: [item({ periodMonth: '2026-11-01' })], dueDate: '2026-11-10' }),
    ).toBe('11 月學費');
    expect(invoicePeriodLabel({ items: [item({})], dueDate: null })).toBe('學費');
  });
  it('多筆：去重後兩種以內用「、」接，超過寫等 N 項', () => {
    const nov = item({ periodMonth: '2026-11-01' });
    const meal = item({ type: 'meal', periodMonth: '2026-11-01' });
    expect(invoicePeriodLabel({ items: [nov, nov, meal] })).toBe('11 月學費、11 月餐費');
    expect(invoicePeriodLabel({ items: [nov, meal, item({ note: '補' })] })).toBe(
      '11 月學費 等 3 項',
    );
  });
});

// J9／X3：收款 API 沒有冪等鍵 —— 沒有回應時可能已經記上了，不准叫人「再按一次」
describe('paymentWriteFailedToast', () => {
  it('沒有回應（status 0／沒有 status）：請他先看收款記錄', () => {
    for (const err of [{ status: 0 }, {}]) {
      const t = paymentWriteFailedToast(err);
      expect(`${t.summary}，${t.detail}`).toBe(
        '沒有連上伺服器，這筆可能已經記上了。關掉這個視窗，看那張帳單的收款記錄再決定。',
      );
      expect(t.detail).not.toMatch(/再試|再按一次|稍後/);
    }
  });

  it('伺服器回錯誤：記錄失敗＋伺服器的話；沒有話寫狀態碼', () => {
    expect(
      paymentWriteFailedToast({ status: 400, error: { error: '金額超過尚欠' } }),
    ).toMatchObject({
      summary: '記錄失敗',
      detail: '金額超過尚欠',
    });
    expect(paymentWriteFailedToast({ status: 500 }).detail).toBe('伺服器回了錯誤（500）');
  });
});

describe('家長回報已轉帳的字（R5-7）', () => {
  const r = {
    id: 'rep',
    last5: '12345',
    amount: 4800,
    note: '用媽媽的帳戶',
    // 台北 12/4 凌晨（UTC 還是 12/3）：日期要寫台北的
    reportedAt: '2026-12-03T17:00:00Z',
  };

  it('列上：日期 · 金額 · 末五碼；沒填的段不寫；備註不上列', () => {
    expect(parentReportLine(r)).toBe('家長回報已轉帳 12/4 · 4,800 元 · 末五碼 12345');
    expect(parentReportLine({ ...r, amount: null })).toBe('家長回報已轉帳 12/4 · 末五碼 12345');
    expect(parentReportLine({ ...r, amount: null, last5: null })).toBe('家長回報已轉帳 12/4');
  });

  it('對話框那塊：家長哪天回報多少 · 末五碼 · 備註', () => {
    expect(parentReportBlock(r)).toBe(
      '家長 12/4 回報已轉帳 4,800 元 · 末五碼 12345 · 用媽媽的帳戶',
    );
    expect(parentReportBlock({ ...r, amount: null, last5: null, note: null })).toBe(
      '家長 12/4 回報已轉帳',
    );
  });
});

describe('pendingClassesNote（#3295）', () => {
  const item = (className: string, enrollmentStatus: 'pending_payment' | 'active') =>
    ({ className, enrollmentStatus }) as InvoiceItem;

  it('兩班以上待繳費：列出班名；同班兩筆明細算一班', () => {
    expect(
      pendingClassesNote({
        items: [
          item('數學A', 'pending_payment'),
          item('數學A', 'pending_payment'),
          item('英文B', 'pending_payment'),
          item('國文C', 'active'),
        ],
      }),
    ).toBe('這張帳單有 2 班還在待繳費：數學A、英文B。收到第一筆（含定金），就都可以開始上課。');
  });

  it('只有一班待繳費，或都已經正式：不寫', () => {
    expect(
      pendingClassesNote({ items: [item('數學A', 'pending_payment'), item('國文C', 'active')] }),
    ).toBeNull();
  });
});

describe('voidedToast（#3296）', () => {
  const data = { voidedAt: '2026-12-25T00:00:00Z', total: 3000 };
  it('重開：寫新帳單金額；0 元寫已經變正式', () => {
    expect(voidedToast({ data, reopened: { total: 2500 }, choice: 'reopen' }).detail).toBe(
      '新帳單 2,500 元，請跟家長說一聲',
    );
    expect(voidedToast({ data, reopened: { total: 0 }, choice: 'reopen' }).detail).toBe(
      '新帳單 0 元，報名已經變正式',
    );
  });
  it('移除：整張作廢，或帳單還留著多少', () => {
    expect(voidedToast({ data, reopened: null, choice: 'remove' })).toMatchObject({
      summary: '報名已移除',
      detail: '這張帳單也一起作廢了',
    });
    expect(
      voidedToast({ data: { voidedAt: null, total: 1200 }, reopened: null, choice: 'remove' })
        .detail,
    ).toBe('帳單拿掉這班，還有 1,200 元');
  });
  it('單純作廢照舊', () => {
    expect(voidedToast({ data, reopened: null, choice: null }).summary).toBe('帳單已作廢');
  });
});

describe('收據的修業期間（#3506）', () => {
  const p = (from: string, to: string | null) => ({ itemId: 'i', from, to });

  it('一筆：起訖；沒有結束日寫「起」', () => {
    expect(periodText(p('2026-10-05', '2026-10-31'))).toBe('10/5–10/31');
    expect(periodText(p('2026-10-05', null))).toBe('10/5 起');
  });

  it('整張：最早到最晚；有一筆沒有結束日就只寫「起」；沒有學費是 null', () => {
    expect(periodSpan([p('2026-10-05', '2026-12-31'), p('2026-10-01', '2026-10-31')])).toBe(
      '2026-10-01 至 2026-12-31',
    );
    expect(periodSpan([p('2026-10-05', '2026-12-31'), p('2026-10-01', null)])).toBe(
      '2026-10-01 起',
    );
    expect(periodSpan([])).toBeNull();
  });
});
