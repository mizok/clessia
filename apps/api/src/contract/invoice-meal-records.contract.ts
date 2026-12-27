// scope-contract: GET /api/invoices/:id/meal-records
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **帳單的訂餐表**（擁有者 12-08：收費單附整月訂餐表、家長端帳單詳情同一張表），對真的本機 PostgREST＋Postgres 跑。
 *
 * fixture：C1、C2；二校生（C2，家長＝這次登入的家長）一張帳單帶 11 月餐費明細，蓋了三天（亂序插入），
 * 同月另一天的餐開進**別張**帳單、還有一天沒開進帳單；一張只有學費的帳單；一校生（C1）一張餐費單。
 * - 管理端：反查只回這張明細蓋到的那三天、依日期排；沒餐費明細回空；受限 C1 看二校生的單 404
 * - 家長端：自己孩子的單同一份；別人孩子的單 404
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

const ctx = {
  orgId: '',
  userId: '',
  role: 'admin' as 'admin' | 'parent' | 'teacher',
  campusScope: null as string[] | null,
  studentScope: null as string[] | null,
};

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const supabase = createServiceClientFromEnv({
        SUPABASE_URL: URL!,
        SUPABASE_SECRET_KEY: KEY!,
      } as never);
      const pg = {
        query: pool!.query.bind(pool),
        connect: pool!.connect.bind(pool),
        end: async () => {},
      };
      const parent = ctx.role === 'parent';
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', [ctx.role]);
      set('permissions', ctx.role === 'admin' ? [...PERMISSIONS] : []);
      set('activeRole', ctx.role);
      set('studentScope', parent ? ctx.studentScope : null);
      set(
        'childDb',
        createChildDb(supabase as never, parent ? ctx.studentScope : null, ctx.orgId, pg as never),
      );
      set('campusScope', ctx.campusScope);
      set('auth', { pool: pg });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('帳單的訂餐表（meal_records.invoice_item_id 反查）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { c1: '', c2: '', s1: '', s2: '', meal: '', tuitionOnly: '', other: '', c1Meal: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('契約：帳單訂餐表')", []);
    fx.c1 = await one("insert into campuses (org_id, name) values ($1, 'C1')", [ctx.orgId]);
    fx.c2 = await one("insert into campuses (org_id, name) values ($1, 'C2')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const student = async (name: string, campus: string) => {
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, `課 ${name}`, subject],
      );
      const klass = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, course, `班 ${name}`],
      );
      const id = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
        ctx.orgId,
        name,
      ]);
      const enrollment = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, klass, id],
      );
      return { id, enrollment };
    };
    const s2 = await student('二校生', fx.c2);
    const s1 = await student('一校生', fx.c1);
    fx.s2 = s2.id;
    fx.s1 = s1.id;
    const invoice = async (studentId: string) =>
      one(
        `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
        [ctx.orgId, studentId],
      );
    const item = (
      invoiceId: string,
      type: 'meal' | 'tuition',
      amount: number,
      enrollment?: string,
    ) =>
      one(
        `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month)
         values ($1, $2, $3, $4, '2026-11-01')`,
        [invoiceId, type, enrollment ?? null, amount],
      );
    const meal = (studentId: string, date: string, itemId: string | null, price = 65) =>
      q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price, invoice_item_id)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, true, true, $4, $5)`,
        [ctx.orgId, studentId, date, price, itemId],
      );

    fx.meal = await invoice(s2.id);
    await item(fx.meal, 'tuition', 1000, s2.enrollment);
    const mealItem = await item(fx.meal, 'meal', 195);
    // 亂序插入：回應要依日期排
    await meal(s2.id, '2026-11-20', mealItem);
    await meal(s2.id, '2026-11-03', mealItem, 70);
    await meal(s2.id, '2026-11-11', mealItem);
    // 同月另一天開進別張單、另一天還沒開 —— 都不在這張的表上
    fx.other = await invoice(s2.id);
    await meal(s2.id, '2026-11-25', await item(fx.other, 'meal', 65));
    await meal(s2.id, '2026-11-26', null);
    fx.tuitionOnly = await invoice(s2.id);
    await item(fx.tuitionOnly, 'tuition', 1000, s2.enrollment);
    fx.c1Meal = await invoice(s1.id);
    await meal(s1.id, '2026-11-04', await item(fx.c1Meal, 'meal', 65));

    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from meal_records where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 120_000);

  const get = async (path: string) => {
    const res = await app.request(path, {}, env);
    return { status: res.status, body: (await res.json()) as { data?: unknown } };
  };
  const THREE_DAYS = [
    { date: '2026-11-03', unitPrice: 70 },
    { date: '2026-11-11', unitPrice: 65 },
    { date: '2026-11-20', unitPrice: 65 },
  ];

  it('管理端：只回這張餐費明細蓋到的那幾天、依日期排；沒餐費明細回空', async () => {
    ctx.role = 'admin';
    ctx.campusScope = null;
    expect(await get(`/api/invoices/${fx.meal}/meal-records`)).toEqual({
      status: 200,
      body: { data: THREE_DAYS },
    });
    expect((await get(`/api/invoices/${fx.tuitionOnly}/meal-records`)).body).toEqual({ data: [] });
    expect((await get(`/api/invoices/${fx.other}/meal-records`)).body).toEqual({
      data: [{ date: '2026-11-25', unitPrice: 65 }],
    });
  });

  it('管理端：受限 C1 看 C2 學生的帳單 404；自己分校的照常', async () => {
    ctx.role = 'admin';
    ctx.campusScope = [fx.c1];
    expect((await get(`/api/invoices/${fx.meal}/meal-records`)).status).toBe(404);
    expect((await get(`/api/invoices/${fx.c1Meal}/meal-records`)).body).toEqual({
      data: [{ date: '2026-11-04', unitPrice: 65 }],
    });
    ctx.campusScope = null;
  });

  it('家長端：自己孩子的單同一份；別人孩子的單 404', async () => {
    ctx.role = 'parent';
    ctx.studentScope = [fx.s2];
    expect(await get(`/api/me/billing/${fx.meal}/meal-records`)).toEqual({
      status: 200,
      body: { data: THREE_DAYS },
    });
    expect((await get(`/api/me/billing/${fx.c1Meal}/meal-records`)).status).toBe(404);
    ctx.role = 'admin';
    ctx.studentScope = null;
  });
});
