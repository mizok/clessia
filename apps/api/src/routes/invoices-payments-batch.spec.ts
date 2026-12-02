import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';

/**
 * #2651 N-9：`POST /api/invoices/payments/batch` 的路由層 —— 分校範圍、交易結果怎麼對成 HTTP（訊息要是行政看得懂的話）、
 * 逐張稽核。交易本身（鎖、尚欠、沖銷、回滾）在 `contract/record-payments-batch.contract.ts` 對真 Postgres 驗，這裡替身掉。
 */

const h = vi.hoisted(() => ({ pool: {} as unknown, batch: vi.fn() }));
vi.mock('../lib/get-auth', () => ({ getAuth: () => ({ pool: h.pool }) }));
vi.mock('../lib/record-payments-batch', () => ({ recordPaymentsBatch: h.batch }));
vi.mock('../lib/taipei-date', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/taipei-date')>()),
  getCurrentTaipeiDateString: () => '2026-10-21',
}));

const { default: invoicesRoute } = await import('./invoices');

const ORG = '00000000-0000-0000-0000-00000000000a';
const A = '00000000-0000-0000-0000-000000000101';
const B = '00000000-0000-0000-0000-000000000102';
const OUT = '00000000-0000-0000-0000-000000000103';
const CAMPUS = '00000000-0000-0000-0000-0000000000c1';
const OTHER_CAMPUS = '00000000-0000-0000-0000-0000000000c2';

const inv = (id: string, campusId: string) => ({
  id,
  org_id: ORG,
  student_id: 'stu-1',
  voided_at: null,
  issued_at: '2026-07-01',
  due_date: '2026-07-15',
  students: { name: '小明', grade: null },
  // 分校範圍的 embed（INVOICE_SCOPE_EMBED）：學生在這個分校有報名
  scope_student: { enrollments: [{ classes: { campus_id: campusId } }] },
  scope_items: [],
  invoice_items: [],
  payment_records: [],
});

async function call(body: Record<string, unknown>, campusScope: string[] | null = null) {
  const db = createMultiOrgDb({
    invoices: [inv(A, CAMPUS), inv(B, CAMPUS), inv(OUT, OTHER_CAMPUS)],
    audit_logs: [],
    profiles: [],
  });
  const pending: Promise<unknown>[] = [];
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'admin-a');
    set('roles', ['admin']);
    set('permissions', ['*']);
    set('campusScope', campusScope);
    await next();
  });
  app.route('/', invoicesRoute as unknown as Hono);
  const res = await app.request(
    '/payments/batch',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    {},
    {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException: () => {},
    } as never,
  );
  await Promise.all(pending);
  return { status: res.status, body: (await res.json()) as any, db };
}

const done = {
  status: 'done',
  allocations: [
    { invoiceId: A, amount: 3000, paymentId: 'p-1', activated: [], completed: [] },
    { invoiceId: B, amount: 2000, paymentId: 'p-2', activated: [], completed: [] },
  ],
};

describe('POST /api/invoices/payments/batch（#2651 N-9）', () => {
  beforeEach(() => {
    h.pool = {};
    h.batch.mockReset();
  });

  it('成功：送進交易的參數（paidAt 預設台北今天）、201 帶各張帳單與分配、每張各記一筆收款稽核', async () => {
    h.batch.mockResolvedValue(done);
    const { status, body, db } = await call({ invoiceIds: [A, B], amount: 5000, method: 'cash' });

    expect(status).toBe(201);
    expect(h.batch).toHaveBeenCalledWith(h.pool, {
      orgId: ORG,
      userId: 'admin-a',
      invoiceIds: [A, B],
      amount: 5000,
      method: 'cash',
      paidAt: '2026-10-21',
      note: null,
      today: '2026-10-21',
    });
    expect(body.data.map((i: { id: string }) => i.id).sort()).toEqual([A, B]);
    expect(body.allocations).toEqual([
      { invoiceId: A, amount: 3000, paymentId: 'p-1' },
      { invoiceId: B, amount: 2000, paymentId: 'p-2' },
    ]);
    expect(
      db
        .rows('audit_logs')
        .filter((a) => a['resource_type'] === 'payment_record')
        .map((a) => a['resource_id'])
        .sort(),
    ).toEqual([A, B]);
  });

  it('交易外的稽核每張帶自己那筆 paymentId：報名轉正式、申請完成逐張對到各自的分配', async () => {
    const row = (id: string) => ({
      id,
      studentId: 'stu-1',
      studentName: '小明',
      className: id,
      classId: `cls-${id}`,
      effectiveFrom: '2026-07-01',
      effectiveTo: null,
    });
    h.batch.mockResolvedValue({
      status: 'done',
      allocations: [
        {
          invoiceId: A,
          amount: 3000,
          paymentId: 'p-1',
          activated: [row('enr-a')],
          completed: [row('req-a')],
        },
        {
          invoiceId: B,
          amount: 2000,
          paymentId: 'p-2',
          activated: [row('enr-b')],
          completed: [row('req-b')],
        },
      ],
    });
    const { status, db } = await call({ invoiceIds: [A, B], amount: 5000, method: 'cash' });
    expect(status).toBe(201);
    const paymentIdOf = (type: string) =>
      Object.fromEntries(
        db
          .rows('audit_logs')
          .filter((a) => a['resource_type'] === type)
          .map((a) => [a['resource_id'], (a['details'] as { paymentId?: string }).paymentId]),
      );
    expect(paymentIdOf('enrollment')).toEqual({ 'enr-a': 'p-1', 'enr-b': 'p-2' });
    expect(paymentIdOf('enrollment_request')).toEqual({ 'req-a': 'p-1', 'req-b': 'p-2' });
  });

  it('超過尚欠合計：400，訊息說最多收多少', async () => {
    h.batch.mockResolvedValue({ status: 'exceeds-outstanding', outstanding: 5000 });
    const { status, body } = await call({ invoiceIds: [A, B], amount: 6000, method: 'cash' });
    expect(status).toBe(400);
    expect(body).toEqual({
      error: '收的錢比這幾張還欠的多：這幾張一共還欠 5,000 元，最多收 5,000 元',
      code: 'EXCEEDS_OUTSTANDING',
    });
  });

  it('不同學生 400、作廢 409、找不到 404', async () => {
    h.batch.mockResolvedValueOnce({ status: 'mixed-students' });
    expect(await call({ invoiceIds: [A, B], amount: 1, method: 'cash' })).toMatchObject({
      status: 400,
      body: { error: '一次只能收同一位學生的帳單', code: 'MIXED_STUDENTS' },
    });
    h.batch.mockResolvedValueOnce({ status: 'voided' });
    expect((await call({ invoiceIds: [A, B], amount: 1, method: 'cash' })).status).toBe(409);
    h.batch.mockResolvedValueOnce({ status: 'not-found' });
    expect((await call({ invoiceIds: [A, B], amount: 1, method: 'cash' })).status).toBe(404);
  });

  it('有一張在分校範圍外：404，交易不跑', async () => {
    const { status } = await call({ invoiceIds: [A, OUT], amount: 1, method: 'cash' }, [CAMPUS]);
    expect(status).toBe(404);
    expect(h.batch).not.toHaveBeenCalled();
    // 同一個範圍、兩張都在範圍內：照常進交易
    h.batch.mockResolvedValue(done);
    expect(
      (await call({ invoiceIds: [A, B], amount: 5000, method: 'cash' }, [CAMPUS])).status,
    ).toBe(201);
  });

  it('沒選帳單、金額 0：400，交易不跑', async () => {
    expect((await call({ invoiceIds: [], amount: 1, method: 'cash' })).status).toBe(400);
    expect((await call({ invoiceIds: [A], amount: 0, method: 'cash' })).status).toBe(400);
    expect(h.batch).not.toHaveBeenCalled();
  });

  it('沒有連線池：500，交易不跑', async () => {
    h.pool = null;
    const { status } = await call({ invoiceIds: [A], amount: 1, method: 'cash' });
    expect(status).toBe(500);
    expect(h.batch).not.toHaveBeenCalled();
  });
});
