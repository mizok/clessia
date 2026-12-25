import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/taipei-date', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/taipei-date')>()),
  getCurrentTaipeiDateString: () => '2026-10-08',
}));

import billingRoute from './billing';
import { createChildDb } from '../../lib/child-db';
import { fakePluck } from '../../test-utils/fake-pluck';
import { createMultiOrgDb } from '../../test-utils/multi-org-db';

const CHILD_ID = '00000000-0000-0000-0000-000000000001';
const OTHER_CHILD_ID = '00000000-0000-0000-0000-000000000002';

function chainable(resolve: () => { data: unknown; error: unknown; count?: number }) {
  const obj: any = {
    eq: () => obj,
    range: () => obj,
    order: () => obj,
    lte: () => obj,
    gte: () => obj,
    limit: () => obj,
    then: (onfulfilled: (value: unknown) => unknown) =>
      Promise.resolve(resolve()).then(onfulfilled),
  };
  return obj;
}

/** 未繳清：明細 1000、收款 400 —— total 1000、netPaid 400、status 'partial' */
const UNPAID_INVOICE = {
  id: 'inv1',
  org_id: 'org-1',
  student_id: CHILD_ID,
  issued_at: '2026-09-01',
  due_date: '2026-09-15',
  note: '家長來電抱怨延遲繳費',
  created_at: '2026-09-01T00:00:00Z',
  updated_at: '2026-09-01T00:00:00Z',
  invoice_items: [
    {
      id: 'item1',
      type: 'tuition',
      amount: '1000',
      enrollment_id: null,
      billing_period_id: null,
      period_month: '2026-09-01',
      note: '內部備註：特殊減免案',
    },
  ],
  payment_records: [
    {
      id: 'pay1',
      kind: 'payment',
      amount: '400',
      method: 'cash',
      paid_at: '2026-09-02',
      proof_path: '/internal/proof/1.jpg',
      receipt_no: 42,
      note: '內部備註',
      recorded_by: 'staff-1',
    },
  ],
};

/** 已繳清：明細 500、收款 500 —— 不計入 totalDue */
const PAID_INVOICE = {
  id: 'inv2',
  org_id: 'org-1',
  student_id: CHILD_ID,
  issued_at: '2026-08-01',
  due_date: '2026-08-15',
  note: null,
  created_at: '2026-08-01T00:00:00Z',
  updated_at: '2026-08-01T00:00:00Z',
  invoice_items: [
    {
      id: 'item2',
      type: 'tuition',
      amount: '500',
      enrollment_id: null,
      billing_period_id: null,
      period_month: '2026-08-01',
      note: null,
    },
  ],
  payment_records: [
    {
      id: 'pay2',
      kind: 'payment',
      amount: '500',
      method: 'cash',
      paid_at: '2026-08-02',
      proof_path: null,
      receipt_no: 43,
      note: null,
      recorded_by: 'staff-1',
    },
  ],
};

function fakeChildDb(pageInvoices: unknown[], allInvoices: unknown[]) {
  return {
    orgPaymentInfo: async () => ({ paymentInfo: null, error: null }),
    // #1314 PP1：本學期查 billing_periods —— 這組測試不看它，回沒有學期
    orgRef: () => ({ select: () => chainable(() => ({ data: [], error: null })) }),
    from: () => ({
      pluck: async () => ({ rows: [], ids: [], error: null }),
      select: (_cols: string, opts?: { count?: string }) => {
        // 分頁那支帶 { count: 'exact' }，totalDue 那支不帶 —— 用這個分辨兩種呼叫
        const rows = opts?.count ? pageInvoices : allInvoices;
        return chainable(() => ({ data: rows, error: null, count: pageInvoices.length }));
      },
    }),
  };
}

function appWith(roles: string[], studentScope: readonly string[] | null, childDb: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('roles', roles);
    set('studentScope', studentScope);
    set('childDb', childDb);
    await next();
  });
  app.route('/', billingRoute as unknown as Hono);
  return app;
}

// 家長端帳單的訂餐表（擁有者 12-08）：同檔其他端點，不是家長身分 403（#2890 二讀 M5）
describe('GET /api/me/billing/:invoiceId/meal-records', () => {
  it('不是家長身分回 403 NOT_PARENT，不讀帳單', async () => {
    const from = vi.fn();
    const res = await appWith(['teacher'], [CHILD_ID], { from }).request(
      '/00000000-0000-0000-0000-0000000000f1/meal-records',
    );
    expect(res.status).toBe(403);
    expect((await res.json()) as { code: string }).toMatchObject({ code: 'NOT_PARENT' });
    expect(from).not.toHaveBeenCalled();
  });
});

describe('GET /api/me/billing', () => {
  it('不是家長身分回 403', async () => {
    const res = await appWith(['teacher'], [CHILD_ID], fakeChildDb([], [])).request(
      `/?childId=${CHILD_ID}`,
    );
    expect(res.status).toBe(403);
  });

  it('childId 不在 studentScope 裡回 403', async () => {
    const res = await appWith(['parent'], [OTHER_CHILD_ID], fakeChildDb([], [])).request(
      `/?childId=${CHILD_ID}`,
    );
    expect(res.status).toBe(403);
    expect((await res.json()) as { code: string }).toMatchObject({ code: 'CHILD_OUT_OF_SCOPE' });
  });

  it('內部備註、經手人、憑證路徑不外流；totalDue 只算未繳清的帳單', async () => {
    const res = await appWith(
      ['parent'],
      [CHILD_ID],
      fakeChildDb([UNPAID_INVOICE, PAID_INVOICE], [UNPAID_INVOICE, PAID_INVOICE]),
    ).request(`/?childId=${CHILD_ID}`);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<Record<string, unknown>>;
      meta: Record<string, unknown>;
    };

    expect(body.data).toHaveLength(2);
    const [unpaid] = body.data;
    expect(unpaid).not.toHaveProperty('note');
    expect((unpaid['items'] as Array<Record<string, unknown>>)[0]).not.toHaveProperty('note');
    const payment = (unpaid['payments'] as Array<Record<string, unknown>>)[0];
    expect(payment).not.toHaveProperty('note');
    expect(payment).not.toHaveProperty('recordedBy');
    expect(payment).not.toHaveProperty('proofPath');
    expect(unpaid).toMatchObject({ status: 'partial', total: 1000, netPaid: 400 });

    // 只有未繳清那筆的 (total - netPaid) = 600 算進 totalDue，已繳清的不算
    expect(body.meta).toMatchObject({ totalDue: 600 });
  });

  // 家長資料面（#1314 PP2）：回應鍵集合是契約 —— 這一輪只多 className、invoiceNo，
  // 之後誰再加欄位（尤其是 note／recordedBy 這類內部欄位）會在這裡紅燈
  it('回應的鍵集合固定：只比上一版多 className、invoiceNo；className 來自報名的班', async () => {
    const withEnrollment = {
      ...UNPAID_INVOICE,
      invoice_no: 'INV-2609-001',
      invoice_items: [
        { ...UNPAID_INVOICE.invoice_items[0], enrollment_id: 'enr1' },
        {
          ...UNPAID_INVOICE.invoice_items[0],
          type: 'adjustment',
          amount: -200,
          note: '退班：不收了',
        },
        { ...UNPAID_INVOICE.invoice_items[0], type: 'adjustment', amount: -100, note: '老師介紹' },
      ],
    };
    const childDb = fakeChildDb([withEnrollment], [withEnrollment]);
    childDb.from = () =>
      ({
        pluck: fakePluck(
          [{ id: 'enr1', classes: { name: '國三數學' }, student_id: CHILD_ID }],
          CHILD_ID,
        ),
        select: () => chainable(() => ({ data: [withEnrollment], error: null, count: 1 })),
      }) as never;
    const res = await appWith(['parent'], [CHILD_ID], childDb).request(`/?childId=${CHILD_ID}`);
    const body = (await res.json()) as { data: Array<Record<string, unknown>> };
    const [inv] = body.data;
    expect(Object.keys(inv).sort()).toEqual(
      [
        'createdAt',
        'dueDate',
        'id',
        'invoiceNo',
        'issuedAt',
        'items',
        'netPaid',
        'payments',
        'report',
        'status',
        'total',
        'voidedAt',
      ].sort(),
    );
    const items = inv['items'] as Array<Record<string, unknown>>;
    expect(Object.keys(items[0]).sort()).toEqual(
      [
        'amount',
        'billingPeriodName',
        'className',
        'id',
        'isWithdrawal',
        'periodMonth',
        'type',
      ].sort(),
    );
    expect(inv['invoiceNo']).toBe('INV-2609-001');
    expect(items[0]['className']).toBe('國三數學');
    // 退班減的那筆認得出來，備註本身不給（#3300）
    expect(items.map((i) => i['isWithdrawal'])).toEqual([false, true, false]);
  });

  // ④：試聽單的明細沒有報名、note 不外流 → 班名從試聽申請反查（申請連著的那張單才有）
  it('試聽明細：type trial、className 是試聽的班；改安排作廢的舊單沒有班名', async () => {
    const trialInv = (id: string) => ({
      ...UNPAID_INVOICE,
      id,
      invoice_items: [
        { ...UNPAID_INVOICE.invoice_items[0], id: `item-${id}`, type: 'trial', amount: 0 },
      ],
    });
    const current = trialInv('11111111-1111-1111-1111-111111111111');
    const old = trialInv('22222222-2222-2222-2222-222222222222');
    const childDb = fakeChildDb([current, old], [current, old]);
    childDb.from = ((table: string) => ({
      pluck: async () => ({ rows: [], ids: [], error: null }),
      select: () =>
        chainable(() =>
          table === 'trial_requests'
            ? {
                data: [{ invoice_id: current.id, classes: { name: '國一數學 A 班' } }],
                error: null,
              }
            : { data: [current, old], error: null, count: 2 },
        ),
    })) as never;
    const res = await appWith(['parent'], [CHILD_ID], childDb).request(`/?childId=${CHILD_ID}`);
    const body = (await res.json()) as {
      data: Array<{ id: string; items: Array<Record<string, unknown>> }>;
    };
    const byId = new Map(body.data.map((inv) => [inv.id, inv.items[0]!]));
    expect(byId.get(current.id)).toMatchObject({ type: 'trial', className: '國一數學 A 班' });
    expect(byId.get(old.id)).toMatchObject({ type: 'trial', className: null });
  });

  // 家長繳費重做 Q3：期繳明細只有 billing_period_id，家長端要看得到是哪一期（只回名稱、不回 id）
  it('期繳明細帶收費期間名；月繳明細 null；不回 billingPeriodId', async () => {
    const periodItem = {
      ...UNPAID_INVOICE,
      invoice_items: [
        { ...UNPAID_INVOICE.invoice_items[0], period_month: null, billing_period_id: 'bp1' },
        { ...UNPAID_INVOICE.invoice_items[0], id: 'item9' },
      ],
    };
    const childDb = fakeChildDb([periodItem], [periodItem]);
    childDb.orgRef = (() => ({
      select: (cols: string) =>
        chainable(() => ({
          data: cols === 'id, name' ? [{ id: 'bp1', name: '2026 年 9–1 月期' }] : [],
          error: null,
        })),
    })) as never;
    const res = await appWith(['parent'], [CHILD_ID], childDb).request(`/?childId=${CHILD_ID}`);
    const body = (await res.json()) as { data: Array<{ items: Array<Record<string, unknown>> }> };
    expect(body.data[0].items.map((i) => i['billingPeriodName'])).toEqual([
      '2026 年 9–1 月期',
      null,
    ]);
    expect(body.data[0].items[0]).not.toHaveProperty('billingPeriodId');
  });

  it('收費期間名讀不到 → 500，不假裝沒有期別', async () => {
    const childDb = fakeChildDb([UNPAID_INVOICE], [UNPAID_INVOICE]);
    childDb.orgRef = (() => ({
      select: (cols: string) =>
        chainable(() =>
          cols === 'id, name' ? { data: null, error: { message: 'x' } } : { data: [], error: null },
        ),
    })) as never;
    const res = await appWith(['parent'], [CHILD_ID], childDb).request(`/?childId=${CHILD_ID}`);
    expect(res.status).toBe(500);
  });

  it('兄弟姊妹：查另一個孩子時，拿不到這個孩子報名的班名（pluck 要套 student_id）', async () => {
    const withEnrollment = {
      ...UNPAID_INVOICE,
      invoice_items: [{ ...UNPAID_INVOICE.invoice_items[0], enrollment_id: 'enr1' }],
    };
    const childDb = fakeChildDb([withEnrollment], [withEnrollment]);
    childDb.from = () =>
      ({
        pluck: fakePluck(
          [{ id: 'enr1', classes: { name: '國三數學' }, student_id: CHILD_ID }],
          CHILD_ID,
        ),
        select: () => chainable(() => ({ data: [withEnrollment], error: null, count: 1 })),
      }) as never;
    const res = await appWith(['parent'], [CHILD_ID, OTHER_CHILD_ID], childDb).request(
      `/?childId=${OTHER_CHILD_ID}`,
    );
    const body = (await res.json()) as { data: Array<{ items: Array<Record<string, unknown>> }> };
    expect(body.data[0].items[0]['className']).toBeNull();
  });

  // #898 裁決 E：家長看得到作廢單（前端收合），但不計應繳 ——
  // 作廢單的 total − netPaid 是全額，算進去就是向家長要一筆不存在的錢
  it('作廢單列出、status 是 void、不帶作廢理由、不計入 totalDue', async () => {
    const VOIDED_INVOICE = {
      ...UNPAID_INVOICE,
      id: 'inv3',
      payment_records: [],
      voided_at: '2026-09-20T00:00:00Z',
      voided_by: 'staff-1',
      void_reason: '內部：開錯月份',
    };
    const res = await appWith(
      ['parent'],
      [CHILD_ID],
      fakeChildDb([UNPAID_INVOICE, VOIDED_INVOICE], [UNPAID_INVOICE, VOIDED_INVOICE]),
    ).request(`/?childId=${CHILD_ID}`);

    const body = (await res.json()) as {
      data: Array<Record<string, unknown>>;
      meta: Record<string, unknown>;
    };

    const voided = body.data.find((invoice) => invoice['id'] === 'inv3');
    expect(voided).toMatchObject({ status: 'void', voidedAt: '2026-09-20T00:00:00Z' });
    expect(voided).not.toHaveProperty('voidReason');
    expect(voided).not.toHaveProperty('voidedBy');
    expect(body.meta).toMatchObject({ totalDue: 600 });
  });

  // #1034：收 1,000、退 1,500 的帳單在家長端被算成「尚欠 1,500」、待付款合計多 1,500
  it('多退的帳單（淨額 < 0）列出、status 是 overrefunded、不計入 totalDue', async () => {
    const OVERREFUNDED_INVOICE = {
      ...UNPAID_INVOICE,
      id: 'inv4',
      payment_records: [
        { ...UNPAID_INVOICE.payment_records[0], id: 'pay4', amount: '1000' },
        {
          ...UNPAID_INVOICE.payment_records[0],
          id: 'ref4',
          kind: 'refund',
          amount: '1500',
          receipt_no: null,
        },
      ],
    };
    const res = await appWith(
      ['parent'],
      [CHILD_ID],
      fakeChildDb([UNPAID_INVOICE, OVERREFUNDED_INVOICE], [UNPAID_INVOICE, OVERREFUNDED_INVOICE]),
    ).request(`/?childId=${CHILD_ID}`);

    const body = (await res.json()) as {
      data: Array<Record<string, unknown>>;
      meta: Record<string, unknown>;
    };

    expect(body.data.find((invoice) => invoice['id'] === 'inv4')).toMatchObject({
      status: 'overrefunded',
      netPaid: -500,
    });
    // 只有 UNPAID_INVOICE 的 1,000 − 400 = 600；多退不是多繳
    expect(body.meta).toMatchObject({ totalDue: 600, overpaid: 0 });
  });

  it('多繳（#3219）：繳清那張收 800／應繳 500 → meta.overpaid 300；不去抵待繳的 600', async () => {
    const OVERPAID = {
      ...PAID_INVOICE,
      payment_records: [{ ...PAID_INVOICE.payment_records[0], amount: '800' }],
    };
    const rows = [UNPAID_INVOICE, OVERPAID];
    const res = await appWith(['parent'], [CHILD_ID], fakeChildDb(rows, rows)).request(
      `/?childId=${CHILD_ID}`,
    );
    const body = (await res.json()) as { meta: Record<string, unknown> };
    expect(body.meta).toMatchObject({ totalDue: 600, overpaid: 300 });
  });
});

/**
 * #1073：待付款要列補習班帳戶資訊 —— 這個孩子**在籍**分校的生效值（分校覆寫 → 機構預設）。
 * 用真的 `createChildDb` 跑在照條件過濾的替身上：回固定資料的替身分不出 org／狀態條件有沒有下對。
 */
describe('GET /api/me/billing —— meta.paymentInfo（#1073）', () => {
  const ORG = 'org-1';

  async function run(tables: Record<string, Record<string, unknown>[]>) {
    const db = createMultiOrgDb({
      organizations: [
        { id: ORG, payment_info: '機構：台銀 004' },
        { id: 'org-2', payment_info: '別家的帳戶' },
      ],
      invoices: [],
      ...tables,
    });
    const childDb = createChildDb(db.client as never, [CHILD_ID], ORG);
    const res = await appWith(['parent'], [CHILD_ID], childDb).request(`/?childId=${CHILD_ID}`);
    const body = (await res.json()) as { meta: { paymentInfo: unknown; contacts: unknown } };
    return { status: res.status, paymentInfo: body.meta.paymentInfo, contacts: body.meta.contacts };
  }

  it('在籍分校有覆寫 → 用分校的；退班的班與兄弟姊妹的班不算', async () => {
    const result = await run({
      enrollments: [
        { org_id: ORG, student_id: CHILD_ID, class_id: 'c-zz', status: 'active' },
        { org_id: ORG, student_id: CHILD_ID, class_id: 'c-xy', status: 'withdrawn' },
        { org_id: ORG, student_id: OTHER_CHILD_ID, class_id: 'c-xy', status: 'active' },
      ],
      classes: [
        { id: 'c-zz', org_id: ORG, campus_id: 'cp-zz' },
        { id: 'c-xy', org_id: ORG, campus_id: 'cp-xy' },
      ],
      campuses: [
        { id: 'cp-zz', org_id: ORG, name: '中正', payment_info: '中正專戶' },
        { id: 'cp-xy', org_id: ORG, name: '信義', payment_info: '信義專戶' },
      ],
    });

    expect(result.status).toBe(200);
    expect(result.paymentInfo).toEqual([{ campusName: null, text: '中正專戶' }]);
  });

  it('待繳費的報名也算在籍；分校沒覆寫 → 機構預設', async () => {
    const result = await run({
      enrollments: [
        { org_id: ORG, student_id: CHILD_ID, class_id: 'c-zz', status: 'pending_payment' },
      ],
      classes: [{ id: 'c-zz', org_id: ORG, campus_id: 'cp-zz' }],
      campuses: [{ id: 'cp-zz', org_id: ORG, name: '中正', payment_info: null }],
    });

    expect(result.paymentInfo).toEqual([{ campusName: null, text: '機構：台銀 004' }]);
  });

  it('沒有在籍報名 → 機構預設（不是別 org 的）', async () => {
    const result = await run({ enrollments: [], classes: [], campuses: [] });

    expect(result.paymentInfo).toEqual([{ campusName: null, text: '機構：台銀 004' }]);
    expect(result.contacts).toEqual([]);
  });

  // #2672：「怎麼繳」沒帳戶資訊時退回請洽櫃檯，要帶得出撥號
  it('contacts：只列在籍分校、有電話的，以電話去重', async () => {
    const result = await run({
      enrollments: [
        { org_id: ORG, student_id: CHILD_ID, class_id: 'c-zz', status: 'active' },
        { org_id: ORG, student_id: CHILD_ID, class_id: 'c-da', status: 'active' },
        { org_id: ORG, student_id: CHILD_ID, class_id: 'c-nn', status: 'active' },
        { org_id: ORG, student_id: CHILD_ID, class_id: 'c-xy', status: 'withdrawn' },
      ],
      classes: [
        { id: 'c-zz', org_id: ORG, campus_id: 'cp-zz' },
        { id: 'c-da', org_id: ORG, campus_id: 'cp-da' },
        { id: 'c-nn', org_id: ORG, campus_id: 'cp-nn' },
        { id: 'c-xy', org_id: ORG, campus_id: 'cp-xy' },
      ],
      campuses: [
        {
          id: 'cp-zz',
          org_id: ORG,
          name: '中正',
          payment_info: null,
          phone: '02-2311-0000',
          business_hours: ' 週一至週五 14:00–21:00 ',
        },
        { id: 'cp-da', org_id: ORG, name: '大安', payment_info: null, phone: ' 02-2311-0000 ' },
        { id: 'cp-nn', org_id: ORG, name: '南港', payment_info: null, phone: null },
        { id: 'cp-xy', org_id: ORG, name: '信義', payment_info: null, phone: '02-2720-0000' },
      ],
    });

    // 營業時間（#2677）：去空白帶出；沒填是 null（前端整行不畫）
    expect(result.contacts).toEqual([
      { campusName: '中正', phone: '02-2311-0000', businessHours: '週一至週五 14:00–21:00' },
    ]);
  });

  it('contacts：營業時間沒填 → businessHours null', async () => {
    const result = await run({
      enrollments: [{ org_id: ORG, student_id: CHILD_ID, class_id: 'c-zz', status: 'active' }],
      classes: [{ id: 'c-zz', org_id: ORG, campus_id: 'cp-zz' }],
      campuses: [
        { id: 'cp-zz', org_id: ORG, name: '中正', payment_info: null, phone: '02-2311-0000' },
      ],
    });

    expect(result.contacts).toEqual([
      { campusName: '中正', phone: '02-2311-0000', businessHours: null },
    ]);
  });
});

/**
 * #1314 PP1：「本學期已繳」＝**明細掛在本期的帳單**的淨收（收款－退款）。
 * 本期＝涵蓋台北今天的收費期間（重疊取開始日最晚的）；沒有就是 null。
 * 不用收款日：開學前先繳的要算、期內補繳上一期欠款的不算（計畫席 10-08 10:13 裁）。
 */
describe('GET /api/me/billing —— meta.term（#1314 PP1）', () => {
  const ORG = 'org-1';
  const period = (id: string, start: string, end: string, org = ORG) => ({
    id,
    org_id: org,
    name: `期 ${id}`,
    start_date: start,
    end_date: end,
  });
  const invoice = (
    periodIds: string[],
    payments: Array<{ kind: 'payment' | 'refund'; amount: number }>,
    over: Record<string, unknown> = {},
  ) => ({
    id: `inv-${Math.random()}`,
    org_id: ORG,
    student_id: CHILD_ID,
    issued_at: '2026-09-01',
    voided_at: null,
    invoice_items: periodIds.map((billing_period_id) => ({ amount: 5000, billing_period_id })),
    payment_records: payments.map((p) => ({ ...p, paid_at: '2026-09-15' })),
    ...over,
  });

  async function term(tables: Record<string, Record<string, unknown>[]>) {
    const db = createMultiOrgDb({
      organizations: [{ id: ORG, payment_info: null }],
      enrollments: [],
      billing_periods: [],
      invoices: [],
      ...tables,
    });
    const childDb = createChildDb(db.client as never, [CHILD_ID], ORG);
    const res = await appWith(['parent'], [CHILD_ID], childDb).request(`/?childId=${CHILD_ID}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { meta: { term: unknown } }).meta.term;
  }

  it('涵蓋今天的期：掛在本期的帳單淨收（退款扣回）；別期、作廢、兄弟姊妹的不算', async () => {
    const result = await term({
      billing_periods: [
        period('now', '2026-09-01', '2027-01-31'),
        period('prev', '2026-02-01', '2026-08-31'),
      ],
      invoices: [
        invoice(
          ['now'],
          [
            { kind: 'payment', amount: 5000 },
            { kind: 'refund', amount: 1000 },
          ],
        ),
        // 跨期合開、部分繳：本期明細佔一半 → 只算 2000 的一半（#2962 第 14 列）
        invoice(['now', 'prev'], [{ kind: 'payment', amount: 2000 }]),
        invoice(['prev'], [{ kind: 'payment', amount: 5000 }]),
        // 作廢單帶一筆收款（金額獨一）：拿掉作廢判斷的話 paid 會變 6700
        invoice(['now'], [{ kind: 'payment', amount: 700 }], { voided_at: '2026-09-20T00:00:00Z' }),
        invoice(['now'], [{ kind: 'payment', amount: 9999 }], { student_id: OTHER_CHILD_ID }),
      ],
    });
    expect(result).toEqual({
      name: '期 now',
      startDate: '2026-09-01',
      endDate: '2027-01-31',
      paid: 4000 + 1000,
    });
  });

  // #2962 第 14 列：「本期已繳」只算屬於本期的明細，整張部分繳按本期明細佔整張的比例分攤
  it('跨期合開：繳清只算本期明細那份；部分繳照比例；折扣按正項明細比例攤到各期', async () => {
    const result = await term({
      billing_periods: [
        period('now', '2026-09-01', '2027-01-31'),
        period('prev', '2026-02-01', '2026-08-31'),
      ],
      invoices: [
        // 兩期各 5000、繳清 10000 → 本期 5000（舊算法整張 10000）
        invoice(['now', 'prev'], [{ kind: 'payment', amount: 10000 }]),
        // 本期 5000＋上期 5000＋上期 5000，部分繳 3000 → 3000 × 5000／15000＝1000
        invoice(['now', 'prev', 'prev'], [{ kind: 'payment', amount: 3000 }]),
        // 本期 5000、折扣 −1000（不屬任何期），繳清 4000 → 4000 × 5000／5000＝4000
        invoice([], [{ kind: 'payment', amount: 4000 }], {
          invoice_items: [
            { amount: 5000, billing_period_id: 'now' },
            { amount: -1000, billing_period_id: null },
          ],
        }),
        // 跨期＋折扣：本期 5000、上期 5000、折扣 −1000，繳清 9000 → 9000 × 5000／10000＝4500（折扣攤一半）
        invoice([], [{ kind: 'payment', amount: 9000 }], {
          invoice_items: [
            { amount: 5000, billing_period_id: 'now' },
            { amount: 5000, billing_period_id: 'prev' },
            { amount: -1000, billing_period_id: null },
          ],
        }),
      ],
    });
    expect(result).toMatchObject({ name: '期 now', paid: 5000 + 1000 + 4000 + 4500 });
  });

  it('月繳明細（period_month）落在本期月份也算（#2735 C）；上一期、期末之後的月份不算', async () => {
    const monthly = (month: string, amount: number, over: Record<string, unknown> = {}) =>
      invoice([], [{ kind: 'payment', amount }], {
        invoice_items: [{ amount: 4800, billing_period_id: null, period_month: month }],
        ...over,
      });
    const result = await term({
      // 開始日在月中：那個月的月繳仍算本期
      billing_periods: [period('now', '2026-09-24', '2027-01-14')],
      invoices: [
        invoice(['now'], [{ kind: 'payment', amount: 18000 }]),
        monthly('2026-09-01', 4800),
        monthly('2026-10-01', 4800),
        monthly('2026-12-01', 2000), // 部分繳也算已收那部分
        monthly('2026-08-01', 300), // 上一期的月份
        monthly('2027-02-01', 50), // 期末（1/14）之後的月份＝下一期預收，不算
        monthly('2026-11-01', 70, { voided_at: '2026-11-20T00:00:00Z' }),
      ],
    });
    expect(result).toMatchObject({ name: '期 now', paid: 18000 + 4800 + 4800 + 2000 });
  });

  it('重疊的期取開始日最晚的；別 org 的期不算', async () => {
    const result = await term({
      billing_periods: [
        period('old', '2026-08-01', '2026-12-31'),
        period('new', '2026-10-01', '2027-02-28'),
        period('alien', '2026-10-05', '2027-03-31', 'org-2'),
      ],
    });
    expect(result).toMatchObject({ name: '期 new', paid: 0 });
  });

  // 班名查詢（PP2）失敗要 500，不能默默退成「沒有班名」。enrollments 另有帳戶資訊那支也會讀，
  // 所以只讓「選了 classes(name)」的那一支失敗 —— 否則是帳戶資訊那條的 error 在撐這個 500
  it('班名查詢失敗 → 500（不折成沒有班名）', async () => {
    const db = createMultiOrgDb({
      organizations: [{ id: ORG, payment_info: null }],
      enrollments: [],
      billing_periods: [],
      invoices: [],
    });
    const real = db.client as any;
    const failing = {
      from(table: string) {
        const builder = real.from(table);
        if (table !== 'enrollments') return builder;
        return new Proxy(builder, {
          get(t, prop) {
            const value = Reflect.get(t, prop);
            if (prop !== 'select') return value;
            return (cols: string, ...rest: unknown[]) => {
              if (!cols.includes('classes(name)')) return value.call(t, cols, ...rest);
              // 鏈上的 .in()／.eq() 都回自己，最後 await 時才吐錯 —— 沒實作的方法會丟 TypeError，
              // 那也會變 500，讓這個測試在拿掉檢查後仍綠（不是因為 error 被檢查才紅）
              const failed: any = {
                in: () => failed,
                eq: () => failed,
                then: (resolve: (v: unknown) => unknown) =>
                  resolve({ data: null, error: { code: 'XX000', message: 'boom' } }),
              };
              return failed;
            };
          },
        });
      },
    };
    const childDb = createChildDb(failing as never, [CHILD_ID], ORG);
    const res = await appWith(['parent'], [CHILD_ID], childDb).request(`/?childId=${CHILD_ID}`);
    expect(res.status).toBe(500);
  });

  it('期間查詢失敗 → 500（不折成「沒有本學期」）', async () => {
    const db = createMultiOrgDb({
      organizations: [{ id: ORG, payment_info: null }],
      enrollments: [],
      billing_periods: [period('now', '2026-09-01', '2027-01-31')],
      invoices: [],
    });
    const real = db.client as any;
    const failing = {
      from(table: string) {
        const builder = real.from(table);
        if (table !== 'billing_periods') return builder;
        const wrap = (target: any): any =>
          new Proxy(target, {
            get(t, prop) {
              if (prop === 'then') {
                return (resolve: (v: unknown) => unknown) =>
                  resolve({ data: null, error: { code: 'XX000', message: 'boom' } });
              }
              const value = Reflect.get(t, prop);
              return typeof value === 'function'
                ? (...args: unknown[]) => wrap(value.apply(t, args))
                : value;
            },
          });
        return wrap(builder);
      },
    };
    const childDb = createChildDb(failing as never, [CHILD_ID], ORG);
    const res = await appWith(['parent'], [CHILD_ID], childDb).request(`/?childId=${CHILD_ID}`);
    expect(res.status).toBe(500);
  });

  it('沒有涵蓋今天的期 → null', async () => {
    const result = await term({ billing_periods: [period('later', '2026-11-01', '2027-01-31')] });
    expect(result).toBeNull();
  });
});

describe('GET /api/me/billing 排序與全量張數（#2446）', () => {
  /** 今天是 2026-10-08（檔頭 mock）。期限 null＝沒有期限 */
  const inv = (id: string, issued: string, due: string | null, paid = 0) => ({
    ...UNPAID_INVOICE,
    id,
    issued_at: issued,
    due_date: due,
    invoice_items: [{ ...UNPAID_INVOICE.invoice_items[0], id: `${id}-i`, amount: '1000' }],
    payment_records: paid
      ? [{ ...UNPAID_INVOICE.payment_records[0], id: `${id}-p`, amount: String(paid) }]
      : [],
  });
  // 25 張待繳，開立日越晚期限越早 —— 舊的 issued_at desc 會把最早期限排到最後一頁
  const pending = Array.from({ length: 25 }, (_, i) => {
    const day = String(i + 1).padStart(2, '0');
    return inv(`p${day}`, `2026-10-${String(31 - i).padStart(2, '0')}`, `2026-06-${day}`);
  });
  const all = [
    ...pending,
    inv('paid', '2026-11-01', '2026-11-30', 1000),
    inv('nodue', '2026-11-02', null),
  ];

  const get = (query: string) =>
    appWith(['parent'], [CHILD_ID], fakeChildDb(all, all)).request(`/?childId=${CHILD_ID}${query}`);

  it('跨頁：第 1 頁第一張是全部待繳裡期限最早的；沒期限的待繳排在待繳最後、已繳清在後', async () => {
    const page1 = (await (await get('&page=1&pageSize=20')).json()) as any;
    expect(page1.data.map((i: any) => i.dueDate).slice(0, 3)).toEqual([
      '2026-06-01',
      '2026-06-02',
      '2026-06-03',
    ]);
    const page2 = (await (await get('&page=2&pageSize=20')).json()) as any;
    expect(page2.data.map((i: any) => i.id)).toEqual([
      'p21',
      'p22',
      'p23',
      'p24',
      'p25',
      'nodue',
      'paid',
    ]);
  });

  it('counts 是全量（不是一頁 20 張），total 是全部張數', async () => {
    const body = (await (await get('&page=1&pageSize=20')).json()) as any;
    expect(body.data).toHaveLength(20);
    expect(body.meta.counts).toEqual({ pending: 26, paid: 1, voided: 0 });
    expect(body.meta.total).toBe(27);
    expect(body.meta.overdueSince).toBe('2026-06-01');
  });

  it('今天到期算 nextDue、不算逾期；昨天到期算逾期', async () => {
    const rows = [
      inv('today', '2026-10-01', '2026-10-08'),
      inv('later', '2026-10-01', '2026-10-20'),
    ];
    const body = (await (
      await appWith(['parent'], [CHILD_ID], fakeChildDb(rows, rows)).request(
        `/?childId=${CHILD_ID}`,
      )
    ).json()) as any;
    expect(body.meta.overdueSince).toBeNull();
    expect(body.meta.nextDue).toBe('2026-10-08');

    const late = [inv('y', '2026-10-01', '2026-10-07')];
    const body2 = (await (
      await appWith(['parent'], [CHILD_ID], fakeChildDb(late, late)).request(
        `/?childId=${CHILD_ID}`,
      )
    ).json()) as any;
    expect(body2.meta.overdueSince).toBe('2026-10-07');
    expect(body2.meta.nextDue).toBeNull();
  });
});
