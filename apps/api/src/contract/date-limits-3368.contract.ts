import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **收款日、開立日、繳費期限、訂餐日期的邊界**（擁有者 12-25 R31，#3368），走真的路由、對真的本機 DB 跑。
 * 每條邊界：可以的那天寫得進去、多一天 400 而且沒有寫入。今天用台北日期現算，不寫死；
 * 時鐘停在那天中午，跑到一半跨過午夜時 API 的今天才不會跟測試的差一天（#3711）。
 */

const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
const DB = process.env['DATABASE_URL'];
if ((!URL || !KEY || !DB) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY／DATABASE_URL',
  );
}
const run = URL && KEY && DB ? describe : describe.skip;

const pool = DB ? new Pool({ connectionString: DB }) : null;
afterAll(() => pool?.end());

const ctx = { orgId: '', userId: '' };

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set(
        'supabase',
        createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never),
      );
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('campusScope', null);
      set('auth', {
        pool: {
          query: pool!.query.bind(pool),
          connect: pool!.connect.bind(pool),
          end: async () => undefined,
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('日期邊界（#3368）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;

  const today = getCurrentTaipeiDateString();
  const yesterday = addDaysToDateString(today, -1);
  const tomorrow = addDaysToDateString(today, 1);
  const slash = (d: string) => d.split('-').map(Number).join('/');
  let student = '';
  let campusId = '';

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T12:00:00+08:00`) });
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one('insert into organizations (name) values ($1)', ['#3368 契約：日期邊界']);
    campusId = await one("insert into campuses (org_id, name) values ($1, '總校')", [ctx.orgId]);
    student = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J1')", [
      ctx.orgId,
    ]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campusId, subject],
    );
    const klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '班')",
      [ctx.orgId, campusId, course],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, effective_from)
       values ($1, $2, $3, 'active', '2026-01-01')`,
      [ctx.orgId, klass, student],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    if (!ctx.orgId) return;
    const db = await pool!.connect();
    try {
      await db.query('BEGIN');
      await db.query('SET LOCAL session_replication_role = replica');
      for (const sql of [
        'delete from payment_records where org_id = $1',
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        'delete from invoices where org_id = $1',
        'delete from meal_records where org_id = $1',
        'delete from enrollments where org_id = $1',
        'delete from students where org_id = $1',
        'delete from classes where org_id = $1',
        'delete from courses where org_id = $1',
        'delete from subjects where org_id = $1',
        'delete from campuses where org_id = $1',
        'delete from audit_logs where org_id = $1',
        'delete from organizations where id = $1',
      ]) {
        await db.query(sql, [ctx.orgId]);
      }
      await db.query('COMMIT');
    } finally {
      db.release();
    }
  }, 120_000);

  const post = async (path: string, body: unknown) => {
    const res = await app.request(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as { error?: string; code?: string } };
  };
  const count = async (table: 'invoices' | 'payment_records' | 'meal_records') =>
    (
      await q<{ n: number }>(`select count(*)::int n from ${table} where org_id = $1`, [ctx.orgId])
    )[0]!.n;
  /** 多一天的那次：400、寫得出原因、一列都沒多 */
  const refused = async (
    table: Parameters<typeof count>[0],
    path: string,
    body: unknown,
    code: string,
    latest: string,
  ) => {
    const before = await count(table);
    const r = await post(path, body);
    expect(r).toMatchObject({ status: 400, body: { code } });
    expect(r.body.error).toContain(slash(latest));
    expect(await count(table)).toBe(before);
  };
  const newInvoice = async (issuedAt = today, amount = 1000) => {
    const id = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at) values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3)`,
      [ctx.orgId, student, issuedAt],
    );
    await q("insert into invoice_items (invoice_id, type, amount) values ($1, 'misc', $2)", [
      id,
      amount,
    ]);
    return id;
  };
  const items = [{ type: 'misc', amount: 100 }];

  it('開立日：今天可以，明天 400', async () => {
    expect(
      (await post('/api/invoices', { studentId: student, campusId, issuedAt: today, items }))
        .status,
    ).toBe(201);
    await refused(
      'invoices',
      '/api/invoices',
      { studentId: student, campusId, issuedAt: tomorrow, items },
      'ISSUED_AT_IN_FUTURE',
      today,
    );
  });

  it('繳費期限：等於開立日可以，前一天 400（手動開單、整批開帳）', async () => {
    expect(
      (await post('/api/invoices', { studentId: student, campusId, dueDate: today, items })).status,
    ).toBe(201);
    await refused(
      'invoices',
      '/api/invoices',
      { studentId: student, campusId, dueDate: yesterday, items },
      'DUE_BEFORE_ISSUE',
      today,
    );
    // 開立日填昨天時，跟昨天比、不是跟今天比
    expect(
      (
        await post('/api/invoices', {
          studentId: student,
          campusId,
          issuedAt: yesterday,
          dueDate: yesterday,
          items,
        })
      ).status,
    ).toBe(201);

    const periodMonth = today.slice(0, 7);
    expect((await post('/api/billing-runs', { periodMonth, dueDate: today })).status).toBe(200);
    await refused(
      'invoices',
      '/api/billing-runs',
      { periodMonth, dueDate: yesterday },
      'DUE_BEFORE_ISSUE',
      today,
    );
  });

  it('收款日：今天可以，明天 400（單張、一次多張）；早於開立日的補登照樣可以', async () => {
    const id = await newInvoice();
    const pay = { amount: 100, method: 'cash' };
    expect((await post(`/api/invoices/${id}/payments`, { ...pay, paidAt: today })).status).toBe(
      201,
    );
    await refused(
      'payment_records',
      `/api/invoices/${id}/payments`,
      { ...pay, paidAt: tomorrow },
      'PAID_AT_IN_FUTURE',
      today,
    );
    const batch = { ...pay, invoiceIds: [id] };
    expect((await post('/api/invoices/payments/batch', { ...batch, paidAt: today })).status).toBe(
      201,
    );
    await refused(
      'payment_records',
      '/api/invoices/payments/batch',
      { ...batch, paidAt: tomorrow },
      'PAID_AT_IN_FUTURE',
      today,
    );
    expect((await post(`/api/invoices/${id}/payments`, { ...pay, paidAt: yesterday })).status).toBe(
      201,
    );
  });

  it('退費日：明天 400', async () => {
    const id = await newInvoice();
    const pay = { amount: 100, method: 'cash' };
    await post(`/api/invoices/${id}/payments`, pay);
    await refused(
      'payment_records',
      // 退費走先問原因那支（#3434）
      `/api/invoices/${id}/refunds`,
      {
        reason: 'mistake',
        method: 'cash',
        note: '退班',
        paidAt: tomorrow,
        expected: { total: 0, netPaid: 100 },
      },
      'PAID_AT_IN_FUTURE',
      today,
    );
  });

  it('訂餐：下個月底可以，下下月 1 日 400', async () => {
    const [{ last, over }] = (await q<{ last: string; over: string }>(
      `select (date_trunc('month', $1::date) + interval '2 months' - interval '1 day')::date::text as last,
              (date_trunc('month', $1::date) + interval '2 months')::date::text as over`,
      [today],
    )) as [{ last: string; over: string }];
    const rows = [{ studentId: student, ordered: true, unitPrice: 65 }];
    expect((await post('/api/meals/batch', { date: last, campusId, rows })).status).toBe(200);
    expect(await count('meal_records')).toBe(1);
    await refused(
      'meal_records',
      '/api/meals/batch',
      { date: over, campusId, rows },
      'MEAL_DATE_TOO_FAR',
      last,
    );
  });
});
