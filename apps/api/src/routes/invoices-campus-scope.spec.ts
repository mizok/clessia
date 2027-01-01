import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/taipei-date', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/taipei-date')>()),
  getCurrentTaipeiDateString: () => '2026-10-08',
}));

// 記收款走交易（#1778，`lib/record-payment.ts`，對真 DB 的驗證在 contract/）；這裡只驗範圍外擋在交易之前
const rp = vi.hoisted(() => ({
  record: vi.fn(async () => ({
    status: 'done',
    ticked: [],
    paymentId: 'p-1',
    activated: [],
    completed: [],
  })),
}));
vi.mock('../lib/get-auth', () => ({
  getAuth: () => ({ pool: { query: async () => ({ rows: [] }) } }),
}));
vi.mock('../lib/record-payment', () => ({ recordPayment: rp.record }));

import { createMultiOrgDb, withMaxRows } from '../test-utils/multi-org-db';
import invoicesRoute from './invoices';

/**
 * 帳單的分校範圍（#1381、#3298）：一張帳單只屬於一間分校，看帳單自己的 `campus_id`，
 * 不看學生在哪幾校上課。範圍外一律 404。
 */

const ORG = '00000000-0000-0000-0000-00000000000a';
const CA = '00000000-0000-0000-0000-0000000000ca';
const CB = '00000000-0000-0000-0000-0000000000cb';
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

const SA = id(101); // A 校學生
const SB = id(102); // 只在 B 校的學生
const EA = id(201); // SA 在 A 校的報名
const EB = id(202); // SA 在 B 校的報名（跨校學生）
const EB2 = id(203); // SB 在 B 校的報名

const enrollmentsOf = { [SA]: [EA, EB], [SB]: [EB2] } as const;
const campusOfEnrollment: Record<string, string> = { [EA]: CA, [EB]: CB, [EB2]: CB };
const nameOf: Record<string, string> = { [CA]: 'A 校', [CB]: 'B 校' };
const classOf = (e: string | null) =>
  e
    ? {
        classes: {
          campus_id: campusOfEnrollment[e],
          campuses: { name: nameOf[campusOfEnrollment[e]!] },
        },
      }
    : null;

/** 一張帳單：明細只給報名 id（null = 餐費） */
function invoice(
  n: number,
  student: string,
  campusId: string,
  itemEnrollments: Array<string | null>,
) {
  return {
    id: id(n),
    campus_id: campusId,
    campuses: { name: nameOf[campusId] },
    org_id: ORG,
    student_id: student,
    issued_at: '2026-10-01',
    due_date: null,
    voided_at: null,
    note: null,
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
    students: { name: student === SA ? '甲' : '乙' },
    invoice_items: itemEnrollments.map((e, i) => ({
      id: id(n * 10 + i),
      type: e ? 'tuition' : 'meal',
      enrollment_id: e,
      amount: '1000',
    })),
    payment_records: [],
  };
}

const VISIBLE = id(1); // A 學生、A 班
const SA_AT_B = id(2); // 同一位學生在 B 校的單
const MEAL_A = id(3); // A 學生、只有餐費
const MEAL_B = id(4); // B 學生、只有餐費
const OTHER = id(5); // B 學生、B 班

function seed(extraInvoices: Array<ReturnType<typeof invoice>> = []) {
  const invoices = [
    invoice(1, SA, CA, [EA]),
    invoice(2, SA, CB, [EB]),
    invoice(3, SA, CA, [null]),
    invoice(4, SB, CB, [null]),
    invoice(5, SB, CB, [EB2]),
    ...extraInvoices,
  ];
  return createMultiOrgDb({
    invoices,
    invoice_items: invoices.flatMap((inv) =>
      inv.invoice_items.map((item) => ({
        ...item,
        invoice_id: inv.id,
      })),
    ),
    payment_records: [],
    payment_reminders: [],
    students: [
      { id: SA, org_id: ORG, name: '甲', enrollments: enrollmentsOf[SA].map(classOf) },
      { id: SB, org_id: ORG, name: '乙', enrollments: enrollmentsOf[SB].map(classOf) },
    ],
    enrollments: [EA, EB, EB2].map((e) => ({ id: e, org_id: ORG, ...classOf(e) })),
    campuses: [CA, CB].map((c) => ({ id: c, org_id: ORG, name: nameOf[c] })),
    organizations: [{ id: ORG, invoice_due_days: 14 }],
  });
}

type Db = ReturnType<typeof seed>;

async function call(
  db: Db,
  method: string,
  path: string,
  opts: { scope?: readonly string[] | null; body?: unknown; maxRows?: number } = {},
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', opts.maxRows ? withMaxRows(db.client, opts.maxRows) : db.client);
    set('orgId', ORG);
    set('userId', 'admin-a');
    set('roles', ['admin']);
    set('permissions', ['manage_finance']);
    set('campusScope', opts.scope === undefined ? [CA] : opts.scope);
    await next();
  });
  app.route('/', invoicesRoute as unknown as Hono);
  const res = await app.request(path, {
    method,
    ...(opts.body
      ? { body: JSON.stringify(opts.body), headers: { 'content-type': 'application/json' } }
      : {}),
  });
  return { status: res.status, body: (await res.json()) as any };
}

describe('帳單的分校範圍（#1381）—— 讀', () => {
  it('列表：受限 A 只見 A 校的單；同一位學生在 B 校的單不見', async () => {
    const { status, body } = await call(seed(), 'GET', '/');
    expect(status).toBe(200);
    expect(body.data.map((r: { id: string }) => r.id).sort()).toEqual([VISIBLE, MEAL_A]);
    expect(body.meta.total).toBe(2);
  });

  it('列表：meta.total 是篩後全體，不是 DB 的筆數（pageSize=1）', async () => {
    const { body } = await call(seed(), 'GET', '/?page=1&pageSize=1');
    expect(body.data).toHaveLength(1);
    expect(body.meta.total).toBe(2);
  });

  it('列表：不受限的看得到全部', async () => {
    const { body } = await call(seed(), 'GET', '/', { scope: null });
    expect(body.meta.total).toBe(5);
  });

  it('列表：一個分校都沒被指派 → 空（fail-closed）', async () => {
    const { body } = await call(seed(), 'GET', '/', { scope: [] });
    expect(body.meta.total).toBe(0);
  });

  // 陷阱：PostgREST 撈列只回前 1000 列、不報錯 —— 受限者走推導路徑，要撈到底
  it('列表：範圍內帳單破千，1001 張都在 total 裡', async () => {
    const more = Array.from({ length: 999 }, (_, i) => invoice(10_000 + i, SA, CA, [EA]));
    const { body } = await call(seed(more), 'GET', '/', { maxRows: 1000 });
    expect(body.meta.total).toBe(1001);
  });

  it('彙總：跟列表同一個範圍', async () => {
    const { status, body } = await call(seed(), 'GET', '/summary');
    expect(status).toBe(200);
    expect(body.byStatus.unpaid).toEqual({ count: 2, outstanding: 2000 });
  });

  it('彙總帶 studentId：範圍外的學生回全零（不是 403／404，同列表）', async () => {
    const { status, body } = await call(seed(), 'GET', `/summary?studentId=${SB}`);
    expect(status).toBe(200);
    expect(body.outstanding).toBe(0);
    expect(body.byStatus.unpaid).toEqual({ count: 0, outstanding: 0 });
    // 對照：不受限時同一位學生有兩張（MEAL_B、OTHER），證明全零來自範圍不是沒資料
    const open = await call(seed(), 'GET', `/summary?studentId=${SB}`, { scope: null });
    expect(open.body.outstanding).toBe(2000);
  });

  it('單筆：範圍內 200、範圍外（含同一位學生在 B 校的）404', async () => {
    const db = seed();
    expect((await call(db, 'GET', `/${VISIBLE}`)).status).toBe(200);
    expect((await call(db, 'GET', `/${MEAL_A}`)).status).toBe(200);
    for (const target of [SA_AT_B, MEAL_B, OTHER]) {
      expect((await call(db, 'GET', `/${target}`)).body).toMatchObject({ code: 'NOT_FOUND' });
    }
  });
});

/** `campusId` 是顯示篩選：一張單只在自己那一校列，各校加總＝全部分校（#3298） */
describe('帳單列表／彙總的 campusId（#1314 DB-campus）', () => {
  const ids = (body: { data: Array<{ id: string }> }) => body.data.map((r) => r.id).sort();

  it('不受限選 A 跟受限 A 看到同一批；選 A＋選 B＝全部，沒有重複', async () => {
    const all = await call(seed(), 'GET', '/', { scope: null });
    const a = await call(seed(), 'GET', `/?campusId=${CA}`, { scope: null });
    const b = await call(seed(), 'GET', `/?campusId=${CB}`, { scope: null });
    const restricted = await call(seed(), 'GET', '/', { scope: [CA] });
    expect(ids(a.body)).toEqual([VISIBLE, MEAL_A]);
    expect(ids(restricted.body)).toEqual(ids(a.body));
    expect(ids(b.body)).toEqual([SA_AT_B, MEAL_B, OTHER]);
    expect([...ids(a.body), ...ids(b.body)].sort()).toEqual(ids(all.body));
  });

  it('不帶 campusId：照舊看得到全部', async () => {
    const { body } = await call(seed(), 'GET', '/', { scope: null });
    expect(body.meta.total).toBe(5);
  });

  it('受限 A 指定 B：交集是空的，不會變寬', async () => {
    const list = await call(seed(), 'GET', `/?campusId=${CB}`, { scope: [CA] });
    expect(list.body.data).toEqual([]);
    const summary = await call(seed(), 'GET', `/summary?campusId=${CB}`, { scope: [CA] });
    expect(summary.body.byStatus.unpaid).toEqual({ count: 0, outstanding: 0 });
  });

  it('彙總：選 A＋選 B＝全部', async () => {
    const unpaid = async (query: string) =>
      (await call(seed(), 'GET', `/summary${query}`, { scope: null })).body.byStatus.unpaid;
    expect(await unpaid(`?campusId=${CA}`)).toEqual({ count: 2, outstanding: 2000 });
    expect(await unpaid(`?campusId=${CB}`)).toEqual({ count: 3, outstanding: 3000 });
    expect(await unpaid('')).toEqual({ count: 5, outstanding: 5000 });
  });
});

describe('帳單的分校範圍（#1381）—— 寫：範圍外 404 且沒寫進去', () => {
  const writes: Array<[string, string, unknown]> = [
    ['POST', `/${OTHER}/items`, { type: 'adjustment', amount: 100 }],
    ['DELETE', `/${OTHER}/items/${id(50)}`, undefined],
    ['POST', `/${OTHER}/payments`, { amount: 100, method: 'cash' }],
    ['POST', `/${OTHER}/void`, { reason: '測試' }],
  ];

  it.each(writes)('%s %s', async (method, path, body) => {
    rp.record.mockClear();
    const db = seed();
    const before = {
      items: db.rows('invoice_items').length,
      payments: db.rows('payment_records').length,
    };
    const res = await call(db, method, path, { body });
    expect(res.status).toBe(404);
    expect(db.rows('invoice_items')).toHaveLength(before.items);
    expect(db.rows('payment_records')).toHaveLength(before.payments);
    expect(rp.record).not.toHaveBeenCalled();
    expect(db.rows('invoices').find((r) => r['id'] === OTHER)?.['voided_at']).toBeNull();
  });

  it('範圍內的單照常寫得進去（對照組）', async () => {
    const db = seed();
    const res = await call(db, 'POST', `/${VISIBLE}/payments`, {
      body: { amount: 100, method: 'cash' },
    });
    expect(res.status).toBe(201);
    expect(rp.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ invoiceId: VISIBLE }),
    );
  });

  it('開單指名範圍外的學生 → 404 STUDENT_NOT_FOUND，沒開出來', async () => {
    const db = seed();
    const res = await call(db, 'POST', '/', { body: { studentId: SB } });
    expect(res.body).toMatchObject({ code: 'STUDENT_NOT_FOUND' });
    expect(db.rows('invoices')).toHaveLength(5);
  });

  it('開單：範圍內學生、明細指名別校報名 → 404 REFERENCE_NOT_FOUND，沒開出來', async () => {
    const db = seed();
    const res = await call(db, 'POST', '/', {
      body: { studentId: SA, items: [{ type: 'tuition', enrollmentId: EB, amount: 1000 }] },
    });
    expect(res.body).toMatchObject({ code: 'REFERENCE_NOT_FOUND' });
    expect(db.rows('invoices')).toHaveLength(5);
  });

  it('範圍內的單加別校報名的明細 → 404，沒加進去', async () => {
    const db = seed();
    const before = db.rows('invoice_items').length;
    const res = await call(db, 'POST', `/${VISIBLE}/items`, {
      body: { type: 'tuition', enrollmentId: EB, amount: 1000 },
    });
    expect(res.body).toMatchObject({ code: 'REFERENCE_NOT_FOUND' });
    expect(db.rows('invoice_items')).toHaveLength(before);
  });

  it('開單：範圍內學生＋本校報名 → 201（對照組）', async () => {
    const db = seed();
    const res = await call(db, 'POST', '/', {
      body: { studentId: SA, items: [{ type: 'tuition', enrollmentId: EA, amount: 1000 }] },
    });
    expect(res.status).toBe(201);
    expect(db.rows('invoices')).toHaveLength(6);
  });
});

describe('加明細指名的報名／計費期要屬於本 org（#1409）', () => {
  const OTHER_ORG = '00000000-0000-0000-0000-00000000000b';
  const FOREIGN_ENROLLMENT = id(301);
  const FOREIGN_PERIOD = id(302);
  const OWN_PERIOD = id(303);

  async function seedWithForeign() {
    const db = seed();
    const client = db.client as any;
    await client.from('enrollments').insert({ id: FOREIGN_ENROLLMENT, org_id: OTHER_ORG });
    await client.from('billing_periods').insert([
      { id: FOREIGN_PERIOD, org_id: OTHER_ORG },
      { id: OWN_PERIOD, org_id: ORG },
    ]);
    return db;
  }

  // 不受限的管理員（scope = null）—— 範圍檢查不查，洞就在這條路上
  it.each([
    ['別 org 的報名', { type: 'tuition', enrollmentId: FOREIGN_ENROLLMENT, amount: 1000 }],
    ['別 org 的計費期', { type: 'tuition', billingPeriodId: FOREIGN_PERIOD, amount: 1000 }],
  ])('%s → 404 REFERENCE_NOT_FOUND，明細沒加', async (_label, body) => {
    const db = await seedWithForeign();
    const before = db.rows('invoice_items').length;
    const res = await call(db, 'POST', `/${VISIBLE}/items`, { body, scope: null });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'REFERENCE_NOT_FOUND' });
    expect(db.rows('invoice_items')).toHaveLength(before);
  });

  it('本 org 的報名＋計費期 → 201（對照組）', async () => {
    const db = await seedWithForeign();
    const before = db.rows('invoice_items').length;
    const res = await call(db, 'POST', `/${VISIBLE}/items`, {
      body: { type: 'tuition', enrollmentId: EA, billingPeriodId: OWN_PERIOD, amount: 1000 },
      scope: null,
    });
    expect(res.status).toBe(201);
    expect(db.rows('invoice_items')).toHaveLength(before + 1);
  });
});

describe('一張帳單只放同一間分校的項目（#3298）', () => {
  const tuition = (enrollmentId: string) => ({ type: 'tuition', enrollmentId, amount: 1000 });
  const open = (body: unknown, scope: string[] | null = null) => {
    const db = seed();
    return call(db, 'POST', '/', { body, scope }).then((res) => ({
      ...res,
      opened: db.rows('invoices').slice(5),
    }));
  };

  it('開單的明細跨兩校 → 400，沒開出來；訊息講得出是哪一校', async () => {
    const res = await open({ studentId: SA, items: [tuition(EA), tuition(EB)] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVOICE_CROSS_CAMPUS');
    expect(res.body.error).toContain('B 校');
    expect(res.opened).toEqual([]);
  });

  it('開單：帳單記明細那班的分校', async () => {
    const res = await open({ studentId: SA, items: [tuition(EB)] });
    expect(res.status).toBe(201);
    expect(res.opened).toEqual([expect.objectContaining({ student_id: SA, campus_id: CB })]);
  });

  it('沒有班的單：兩校都上課的學生要選分校，選了就記那一校；只管一校的人不用選', async () => {
    const misc = { studentId: SA, items: [{ type: 'adjustment', amount: 100 }] };
    const undecided = await open(misc);
    expect(undecided.body.code).toBe('CAMPUS_REQUIRED');
    expect(undecided.opened).toEqual([]);
    expect((await open({ ...misc, campusId: CB })).opened[0]?.['campus_id']).toBe(CB);
    expect((await open(misc, [CA])).opened[0]?.['campus_id']).toBe(CA);
  });

  it('受限 A 指名 B 校開單 → 404，沒開出來', async () => {
    const res = await open({ studentId: SA, campusId: CB }, [CA]);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('CAMPUS_NOT_FOUND');
    expect(res.opened).toEqual([]);
  });

  it('加別校的班到 A 校的單 → 400，沒加進去（不受限的人也一樣）', async () => {
    const db = seed();
    const before = db.rows('invoice_items').length;
    const res = await call(db, 'POST', `/${VISIBLE}/items`, { body: tuition(EB), scope: null });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVOICE_CROSS_CAMPUS');
    expect(db.rows('invoice_items')).toHaveLength(before);
  });
});
