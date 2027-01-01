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
    in: () => obj,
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
    withdrawSettling: async () => ({ rows: new Map(), error: null }),
    paidByItem: async () => ({ rows: new Map(), error: null }),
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

  // 家長資料面（#1314 PP2）：回應鍵集合是契約 —— 這一輪只多 campusName，
  // 之後誰再加欄位（尤其是 note／recordedBy 這類內部欄位）會在這裡紅燈
  it('回應的鍵集合固定：只比上一版多 withdrawal（#3512）；className 來自報名的班', async () => {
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
        {
          ...UNPAID_INVOICE.invoice_items[0],
          type: 'adjustment',
          amount: -50,
          waiver_role: 'waive',
        },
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
        'campusName',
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
        // 退班造成的多繳（#3512）：班名與決定不退了沒，不帶原因
        'withdrawal',
      ].sort(),
    );
    const items = inv['items'] as Array<Record<string, unknown>>;
    expect(Object.keys(items[0]).sort()).toEqual(
      [
        'amount',
        'billingPeriodName',
        'className',
        'id',
        'isWaived',
        // 班延期改過期的（#3529）
        'movedFrom',
        'isWithdrawal',
        // 刪課的課表更正少收（#3481）：認得出來，備註本身不給
        'isScheduleFix',
        'periodMonth',
        'type',
      ].sort(),
    );
    expect(inv['invoiceNo']).toBe('INV-2609-001');
    expect(items[0]['className']).toBe('國三數學');
    // 退班減的那筆認得出來，備註本身不給（#3300）
    expect(items.map((i) => i['isWithdrawal'])).toEqual([false, true, false, false]);
    expect(items.map((i) => i['isWaived'])).toEqual([false, false, false, true]);
    expect(items.map((i) => i['isScheduleFix'])).toEqual([false, false, false, false]);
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

  it('多繳的退班結算讀不到（#3512）→ 500，不當成一般多繳', async () => {
    const rows = [
      {
        ...PAID_INVOICE,
        payment_records: [{ ...PAID_INVOICE.payment_records[0], amount: '800' }],
      },
    ];
    const childDb = {
      ...fakeChildDb(rows, rows),
      withdrawSettling: async () => ({ rows: new Map(), error: new Error('讀不到') }),
    };
    const res = await appWith(['parent'], [CHILD_ID], childDb).request(`/?childId=${CHILD_ID}`);
    expect(res.status).toBe(500);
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
    const childDb = createChildDb(db.client as never, [CHILD_ID], ORG, {
      query: async () => ({ rows: [] }),
    } as never);
    const res = await appWith(['parent'], [CHILD_ID], childDb).request(`/?childId=${CHILD_ID}`);
    const body = (await res.json()) as { meta: { paymentInfo: unknown; contacts: unknown } };
    return { status: res.status, paymentInfo: body.meta.paymentInfo, contacts: body.meta.contacts };
  }

  it('在籍分校有覆寫 → 用分校的；退班的班與兄弟姊妹的班不算', async () => {
    const result = await run({
      enrollments: [
        { org_id: ORG, student_id: CHILD_ID, classes: { campus_id: 'cp-zz' }, status: 'active' },
        { org_id: ORG, student_id: CHILD_ID, classes: { campus_id: 'cp-xy' }, status: 'withdrawn' },
        {
          org_id: ORG,
          student_id: OTHER_CHILD_ID,
          classes: { campus_id: 'cp-xy' },
          status: 'active',
        },
      ],
      campuses: [
        { id: 'cp-zz', org_id: ORG, name: '中正', payment_info: '中正專戶' },
        { id: 'cp-xy', org_id: ORG, name: '信義', payment_info: '信義專戶' },
      ],
    });

    expect(result.status).toBe(200);
    expect(result.paymentInfo).toEqual([{ campusName: null, text: '中正專戶' }]);
  });

  // #3298：匯款要匯到帳單的分校 —— 兩校都上課、只有信義那張沒繳，就只給信義的帳戶
  it('有待繳帳單 → 看帳單的分校，不看在籍分校；繳清的單不算', async () => {
    const invoice = (over: Record<string, unknown>) => ({
      ...UNPAID_INVOICE,
      org_id: ORG,
      student_id: CHILD_ID,
      ...over,
    });
    const result = await run({
      enrollments: ['cp-zz', 'cp-xy'].map((campus_id) => ({
        org_id: ORG,
        student_id: CHILD_ID,
        status: 'active',
        classes: { campus_id },
      })),
      campuses: [
        { id: 'cp-zz', org_id: ORG, name: '中正', payment_info: '中正專戶' },
        { id: 'cp-xy', org_id: ORG, name: '信義', payment_info: '信義專戶' },
      ],
      invoices: [
        invoice({ id: 'open', campus_id: 'cp-xy' }),
        invoice({ ...PAID_INVOICE, id: 'paid', campus_id: 'cp-zz' }),
      ],
    });

    expect(result.status).toBe(200);
    expect(result.paymentInfo).toEqual([{ campusName: null, text: '信義專戶' }]);
  });

  it('待繳費的報名也算在籍；分校沒覆寫 → 機構預設', async () => {
    const result = await run({
      enrollments: [
        {
          org_id: ORG,
          student_id: CHILD_ID,
          classes: { campus_id: 'cp-zz' },
          status: 'pending_payment',
        },
      ],
      campuses: [{ id: 'cp-zz', org_id: ORG, name: '中正', payment_info: null }],
    });

    expect(result.paymentInfo).toEqual([{ campusName: null, text: '機構：台銀 004' }]);
  });

  it('沒有在籍報名 → 機構預設（不是別 org 的）', async () => {
    const result = await run({ enrollments: [], campuses: [] });

    expect(result.paymentInfo).toEqual([{ campusName: null, text: '機構：台銀 004' }]);
    expect(result.contacts).toEqual([]);
  });

  // #2672：「怎麼繳」沒帳戶資訊時退回請洽櫃檯，要帶得出撥號
  it('contacts：只列在籍分校、有電話的，以電話去重', async () => {
    const result = await run({
      enrollments: [
        { org_id: ORG, student_id: CHILD_ID, classes: { campus_id: 'cp-zz' }, status: 'active' },
        { org_id: ORG, student_id: CHILD_ID, classes: { campus_id: 'cp-da' }, status: 'active' },
        { org_id: ORG, student_id: CHILD_ID, classes: { campus_id: 'cp-nn' }, status: 'active' },
        { org_id: ORG, student_id: CHILD_ID, classes: { campus_id: 'cp-xy' }, status: 'withdrawn' },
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
      enrollments: [
        { org_id: ORG, student_id: CHILD_ID, classes: { campus_id: 'cp-zz' }, status: 'active' },
      ],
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
describe('GET /api/me/billing —— meta.lines 上方摘要分行（R40，#3378）', () => {
  const ORG = 'org-1';
  const period = (id: string, start: string, end: string, org = ORG) => ({
    id,
    org_id: org,
    name: `期 ${id}`,
    start_date: start,
    end_date: end,
  });
  const enrollment = (
    id: string,
    className: string,
    mode: 'monthly' | 'period' | 'session_pack',
    over: Record<string, unknown> = {},
  ) => ({
    id,
    org_id: ORG,
    student_id: CHILD_ID,
    class_id: `class-${id}`,
    status: 'active',
    billing_mode: mode,
    effective_from: '2026-09-01',
    effective_to: null,
    classes: { name: className, leave_deducts_session: false },
    ...over,
  });
  type Item = Record<string, unknown>;
  let itemNo = 0;
  const item = (enrollmentId: string | null, amount: number, over: Item = {}): Item => ({
    id: `item-${itemNo++}`,
    type: 'tuition',
    amount,
    enrollment_id: enrollmentId,
    billing_period_id: null,
    period_month: null,
    ...over,
  });
  const invoice = (items: Item[], paid: number, over: Record<string, unknown> = {}) => ({
    id: `inv-${Math.random()}`,
    org_id: ORG,
    student_id: CHILD_ID,
    issued_at: '2026-09-01',
    voided_at: null,
    invoice_items: items,
    payment_records: paid ? [{ kind: 'payment', amount: paid, paid_at: '2026-09-15' }] : [],
    ...over,
  });

  /** 堂數包與出勤走 pg（childDb.sessionPackBalances）；替身依 SQL 認表 */
  const fakePool = (purchased: Record<string, number>, statuses: Record<string, number>) => ({
    query: async (sql: string, params: unknown[]) =>
      // 從哪天起扣堂（`packSince`）由契約守，這裡一律從頭算
      sql.includes('counts_from')
        ? { rows: [{ since: null }] }
        : sql.includes('purchased_count')
          ? {
              rows: (params[2] as string[])
                .filter((id) => id in purchased)
                .map((id) => ({ enrollment_id: id, purchased: purchased[id], released: 0 })),
            }
          : {
              // 沒紀錄的缺席（#3281）由契約守，這裡一律沒有
              rows: sql.includes('attendance_records ar\n      where')
                ? Object.entries(statuses).map(([status, n]) => ({ status, n }))
                : [],
            },
  });

  /** 各項已繳（childDb.paidByItem）讀的帳單：照 fixture 回；SQL 本身由契約守 */
  const shareRows = (invoices: Record<string, unknown>[], ids: string[]) =>
    invoices
      .filter((i) => ids.includes(i['id'] as string) && !i['voided_at'])
      .map((i) => ({
        id: i['id'],
        netPaid: (i['payment_records'] as Array<{ kind: string; amount: number }>).reduce(
          (n, p) => n + (p.kind === 'refund' ? -p.amount : p.amount),
          0,
        ),
        items: (i['invoice_items'] as Item[]).map((x) => ({
          id: x['id'],
          type: x['type'],
          enrollmentId: x['enrollment_id'],
          amount: x['amount'],
          from: null,
          to: null,
          waiverRole: x['waiver_role'] ?? null,
          refundActionId: null,
          refundedItemId: null,
          refundReason: null,
        })),
        waived: [],
      }));

  async function request(
    tables: Record<string, Record<string, unknown>[]>,
    base: { query: (sql: string, params: unknown[]) => Promise<unknown> } | null = fakePool({}, {}),
  ) {
    const pool = base && {
      query: async (sql: string, params: unknown[]) =>
        sql.includes('"netPaid"')
          ? { rows: shareRows(tables['invoices'] ?? [], params[1] as string[]) }
          : base.query(sql, params),
    };
    const db = createMultiOrgDb({
      organizations: [{ id: ORG, payment_info: null }],
      enrollments: [],
      billing_periods: [],
      invoices: [],
      ...tables,
    });
    const childDb = createChildDb(db.client as never, [CHILD_ID], ORG, pool as never);
    return appWith(['parent'], [CHILD_ID], childDb).request(`/?childId=${CHILD_ID}`);
  }
  async function lines(
    tables: Record<string, Record<string, unknown>[]>,
    pool?: Parameters<typeof request>[1],
  ) {
    const res = await request(tables, pool);
    expect(res.status).toBe(200);
    return ((await res.json()) as { meta: { lines: Array<Record<string, unknown>> } }).meta.lines;
  }

  it('現在的報名一筆一行、先報的在前：已退完、作廢、兄弟姊妹的不列；待繳費、停權中的列（#3495）', async () => {
    const result = await lines({
      billing_periods: [period('now', '2026-09-01', '2027-01-31')],
      enrollments: [
        enrollment('e-per', '國二自然班', 'period', { effective_from: '2026-09-15' }),
        enrollment('e-mon', '國二英文班', 'monthly'),
        enrollment('e-new', '國二數學班', 'monthly', {
          status: 'pending_payment',
          effective_from: '2026-11-01',
        }),
        // 退班中、退班日還沒到：照列
        enrollment('e-wd', '國二理化班', 'monthly', {
          status: 'withdrawal',
          effective_to: '2026-10-31',
        }),
        enrollment('e-gone', '國一英文班', 'monthly', {
          status: 'withdrawal',
          effective_to: '2026-09-30',
        }),
        enrollment('e-void', '國二作文班', 'monthly', { status: 'void' }),
        enrollment('e-sus', '國二歷史班', 'monthly', {
          status: 'suspended',
          effective_from: '2026-09-20',
        }),
        enrollment('e-sib', '國三英文班', 'monthly', { student_id: OTHER_CHILD_ID }),
      ],
    });
    expect(result.map((l) => l['className'])).toEqual([
      '國二理化班',
      '國二英文班',
      '國二自然班',
      '國二歷史班',
      '國二數學班',
    ]);
    expect(result.map((l) => l['suspended'])).toEqual([false, false, false, true, false]);
    expect(result[1]).toEqual({
      enrollmentId: 'e-mon',
      className: '國二英文班',
      mode: 'monthly',
      suspended: false,
      month: '2026-10',
      period: null,
      paid: 0,
      purchased: null,
      remaining: null,
      released: null,
      refunded: false,
      ended: null,
      kept: false,
      reenrolled: false,
      makeups: [],
      contacts: [],
    });
    expect(result[2]).toMatchObject({
      mode: 'period',
      month: null,
      period: { name: '期 now', startDate: '2026-09-01', endDate: '2027-01-31' },
    });
  });

  it('已繳照報名分開算不加總：月繳只算本月、期繳只算本期；跨班合開照正項比例分攤；作廢與別人的不算', async () => {
    const result = await lines({
      billing_periods: [
        period('now', '2026-09-01', '2027-01-31'),
        period('prev', '2026-02-01', '2026-08-31'),
      ],
      enrollments: [
        enrollment('e-mon', '國二英文班', 'monthly'),
        enrollment('e-per', '國二自然班', 'period', { effective_from: '2026-09-02' }),
      ],
      invoices: [
        invoice([item('e-mon', 4000, { period_month: '2026-10-01' })], 4000),
        // 上個月的月繳：不算
        invoice([item('e-mon', 4000, { period_month: '2026-09-01' })], 4000),
        // 跨班合開、部分繳 10000：本月英文 5000＋本期自然 15000＋折扣 −1000 → 各照 5000／20000、15000／20000
        invoice(
          [
            item('e-mon', 5000, { period_month: '2026-10-01' }),
            item('e-per', 15000, { billing_period_id: 'now' }),
            item(null, -1000, { type: 'adjustment' }),
          ],
          10000,
        ),
        // 上一期的期繳：不算
        invoice([item('e-per', 15000, { billing_period_id: 'prev' })], 15000),
        // 作廢單帶收款（金額獨一）
        invoice([item('e-mon', 4000, { period_month: '2026-10-01' })], 700, {
          voided_at: '2026-10-02T00:00:00Z',
        }),
        invoice([item('e-mon', 4000, { period_month: '2026-10-01' })], 9999, {
          student_id: OTHER_CHILD_ID,
        }),
      ],
    });
    expect(result.map((l) => [l['className'], l['paid']])).toEqual([
      ['國二英文班', 4000 + 2500],
      ['國二自然班', 7500],
    ]);
  });

  it('堂數制：買了幾堂、還剩幾堂（照請假扣不扣）、已繳只算這筆報名的堂數包明細', async () => {
    const tables = {
      enrollments: [
        enrollment('e-pack', '國二數學班', 'session_pack'),
        enrollment('e-mon', '國二英文班', 'monthly', { effective_from: '2026-09-02' }),
      ],
      invoices: [
        invoice(
          [
            item('e-pack', 6000, { type: 'session_pack' }),
            // 同一筆報名的教材費不是買堂數：不算進堂數制的已繳
            item('e-pack', 1000, { type: 'misc' }),
            item('e-mon', 4000, { period_month: '2026-10-01' }),
          ],
          11000,
        ),
      ],
    };
    const pool = fakePool({ 'e-pack': 12 }, { present: 2, absent: 1, on_leave: 1 });
    const result = await lines(tables, pool);
    expect(result[0]).toEqual({
      enrollmentId: 'e-pack',
      className: '國二數學班',
      mode: 'session_pack',
      suspended: false,
      month: null,
      period: null,
      paid: 6000,
      purchased: 12,
      remaining: 9,
      released: 0,
      refunded: false,
      ended: null,
      kept: false,
      reenrolled: false,
      makeups: [],
      contacts: [],
    });
    expect(result[1]).toMatchObject({ className: '國二英文班', paid: 4000 });

    // 這班請假要扣：剩 8
    const deducts = await lines(
      {
        ...tables,
        enrollments: [
          enrollment('e-pack', '國二數學班', 'session_pack', {
            classes: { name: '國二數學班', leave_deducts_session: true },
          }),
        ],
      },
      pool,
    );
    expect(deducts[0]).toMatchObject({ purchased: 12, remaining: 8 });
  });

  it('先少收 750、又改成照收：帳單上多一筆減 750、一筆加回 750，已繳仍是 6,000（#3404）', async () => {
    const adjust = (amount: number, waiver_role: string) =>
      item('e-pack', amount, { type: 'adjustment', waiver_role });
    const result = await lines(
      {
        enrollments: [enrollment('e-pack', '國二數學班', 'session_pack')],
        invoices: [
          invoice(
            [
              item('e-pack', 6000, { type: 'session_pack' }),
              adjust(-750, 'waive'),
              adjust(750, 'recharge'),
            ],
            6000,
          ),
        ],
      },
      fakePool({ 'e-pack': 8 }, {}),
    );
    expect(result[0]).toMatchObject({ paid: 6000 });
  });

  it.each([
    // 退餐費是直接改小那筆餐費（refunds.ts），堂數的錢沒動
    ['同一張退的是餐費', [['meal', 0]], 7000, 1000, { paid: 6000, refunded: false }],
    ['重複繳、退掉多的', [], 12000, 6000, { paid: 6000, refunded: false }],
    ['有折扣、退掉重複繳的', [['adjustment', -500]], 11000, 5500, { paid: 5500, refunded: false }],
    [
      '有折扣、只繳一部分、又退餐費',
      [
        ['adjustment', -500],
        ['meal', 0],
      ],
      5000,
      1000,
      { paid: 4000, refunded: false },
    ],
    ['退的是堂數', [['adjustment', -2250, 'waive']], 6000, 2250, { paid: 3750, refunded: true }],
    // #3754：先退過教材，再減堂數、那筆錢還沒退（還多繳著）→ 先不寫
    [
      '先退過別的、堂數的錢還沒退',
      [
        ['misc', 1000],
        ['adjustment', -2250, 'waive'],
      ],
      7000,
      1000,
      { paid: 3750, refunded: false },
    ],
    [
      '退過堂數又撤回，另外退重複繳的',
      [
        ['adjustment', -2250, 'waive'],
        ['adjustment', 2250, 'recharge'],
      ],
      12000,
      6000,
      { paid: 6000, refunded: false },
    ],
  ] as Array<[string, Array<[string, number, string?]>, number, number, Record<string, unknown>]>)(
    '「扣掉退給您的錢」只在堂數的錢變少時才成立：%s（#3404）',
    async (_, others, paid, refund, expected) => {
      const items = [
        item('e-pack', 6000, { type: 'session_pack' }),
        ...others.map(([type, amount, waiver_role]) =>
          item('e-pack', amount, { type, waiver_role }),
        ),
      ];
      const result = await lines(
        {
          enrollments: [enrollment('e-pack', '國二數學班', 'session_pack')],
          invoices: [
            invoice(items, 0, {
              payment_records: [
                { kind: 'payment', amount: paid, paid_at: '2026-09-15' },
                { kind: 'refund', amount: refund, paid_at: '2026-09-20' },
              ],
            }),
          ],
        },
        fakePool({ 'e-pack': 8 }, {}),
      );
      expect(result[0]).toMatchObject(expected);
    },
  );

  // #3382 二讀 Q2–Q4：同一孩子兩筆**同一種繳費方式**的報名合開一張單，每一行只拿自己那份。
  // 不同方式合開的單（上一則）靠月份／期別／類型就分得開，抓不到拿掉 `mine(item)` 的突變
  it.each([
    {
      mode: 'monthly' as const,
      a: { period_month: '2026-10-01' },
      b: { period_month: '2026-10-01' },
    },
    {
      mode: 'period' as const,
      a: { billing_period_id: 'now' },
      b: { billing_period_id: 'now' },
    },
    {
      mode: 'session_pack' as const,
      a: { type: 'session_pack' },
      b: { type: 'session_pack' },
    },
  ])('同方式兩筆報名合開一張（$mode）：各拿自己的明細那份，不是整張', async ({ mode, a, b }) => {
    const result = await lines(
      {
        billing_periods: [period('now', '2026-09-01', '2027-01-31')],
        enrollments: [
          enrollment('e-a', '國二英文班', mode),
          enrollment('e-b', '國二自然班', mode, { effective_from: '2026-09-02' }),
        ],
        // 3000＋7000，繳清 10000 → 各 3000、7000（拿掉照報名切的話兩行都是 10000）
        invoices: [invoice([item('e-a', 3000, a), item('e-b', 7000, b)], 10000)],
      },
      fakePool({ 'e-a': 10, 'e-b': 10 }, {}),
    );
    expect(result.map((l) => [l['className'], l['paid']])).toEqual([
      ['國二英文班', 3000],
      ['國二自然班', 7000],
    ]);
  });

  // 真的 SQL 由契約 `parent-billing-lines-3378` 守；這裡守挑哪幾筆與分得出保留
  it('班結束後（#3404）：還有剩堂的排後面、分得出保留；自己退班還沒算錢、剩 0、月繳、還沒繳錢的不列', async () => {
    const ended = (
      id: string,
      snapshot: { status: string; settled_at: string | null } | null,
      over: Record<string, unknown> = {},
    ) =>
      enrollment(id, `班 ${id}`, 'session_pack', {
        status: 'withdrawal',
        effective_to: '2026-09-30',
        enrollment_end_snapshots: snapshot,
        session_packs: [{ purchased_count: 8, released_count: 0 }],
        ...over,
      });
    const open = { status: 'active', settled_at: null };
    const result = await lines(
      {
        enrollments: [
          ended('open', open),
          ended('kept', { status: 'active', settled_at: '2026-10-01T00:00:00Z' }),
          // 排定改月繳、包還沒收掉：看包不看計費方式
          ended('switched', open, { billing_mode: 'monthly' }),
          ended('self', null),
          ended('settling', null, { enrollment_withdrawal_plans: [{ ended_at: null }] }),
          enrollment('now', '在上的班', 'monthly', { effective_from: '2026-09-20' }),
          ended('used', open),
          ended('month', open, { billing_mode: 'monthly', session_packs: [] }),
          ended('unpaid', open, {
            status: 'pending_payment',
          }),
        ],
      },
      fakePool(
        { open: 8, kept: 8, switched: 8, self: 8, settling: 8, unpaid: 8, used: 1 },
        { present: 1 },
      ),
    );
    expect(
      result.map((l) => [l['enrollmentId'], l['mode'], l['ended'], l['kept'], l['remaining']]),
    ).toEqual([
      ['now', 'monthly', null, false, null],
      ['kept', 'session_pack', 'class', true, 7],
      ['open', 'session_pack', 'class', false, 7],
      ['self', 'session_pack', 'withdrawn', true, 7],
      ['switched', 'session_pack', 'class', false, 7],
    ]);
  });

  it('堂數讀不到（沒有 pg 連線）→ 500，不寫成剩 0 堂', async () => {
    const res = await request(
      { enrollments: [enrollment('e-pack', '國二數學班', 'session_pack')] },
      null,
    );
    expect(res.status).toBe(500);
  });

  it('期繳但沒有涵蓋今天的期：period null、已繳 0', async () => {
    const result = await lines({
      billing_periods: [period('later', '2026-11-01', '2027-01-31')],
      enrollments: [enrollment('e-per', '國二自然班', 'period')],
      invoices: [invoice([item('e-per', 15000, { billing_period_id: 'later' })], 15000)],
    });
    expect(result).toEqual([expect.objectContaining({ mode: 'period', period: null, paid: 0 })]);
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

  it('期間查詢失敗 → 500（不折成「沒有這一期」）', async () => {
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
