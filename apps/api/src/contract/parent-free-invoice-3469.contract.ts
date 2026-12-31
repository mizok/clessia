// scope-contract: GET /api/me/billing
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **0 元帳單家長怎麼看**（#3469 issuecomment-8252280110），對真的本機 PostgREST＋Postgres 跑 `/api/me/billing`：
 * 最上面那行的 `free`（這個月學費全是 0）與 `counts.free`（不用繳的張數）。
 *
 * fixture：一個月繳班。收 3,000 退 3,000、應繳又減到 0 的那張，total、netPaid 跟真的 0 元單一模一樣，
 * 要靠收退款分開——它仍是已繳清、不算不用繳。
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

const ctx = { orgId: '', userId: '', child: '' };
const pg = () => ({
  query: pool!.query.bind(pool),
  connect: pool!.connect.bind(pool),
  end: async () => {},
});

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
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['parent']);
      set('permissions', []);
      set('activeRole', 'parent');
      set('studentScope', [ctx.child]);
      set('childDb', createChildDb(supabase as never, [ctx.child], ctx.orgId, pg() as never));
      set('campusScope', null);
      set('auth', { pool: pg() });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('0 元帳單家長怎麼看（#3469）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { monthly: '', klass: '' };
  const THIS_MONTH = "date_trunc('month', (now() at time zone 'Asia/Taipei'))::date";
  const LAST_MONTH = `(${THIS_MONTH} - interval '1 month')::date`;

  type Body = {
    data: Array<{ id: string; status: string; payments: unknown[] }>;
    meta: {
      total: number;
      counts: { pending: number; paid: number; voided: number; free: number };
      lines: Array<{ enrollmentId: string; paid: number; free: boolean }>;
    };
  };
  const billing = async () => {
    const res = await app.request(`/api/me/billing?childId=${ctx.child}`, {}, env);
    expect(res.status).toBe(200);
    return (await res.json()) as Body;
  };
  const invoice = async (items: Array<[string, number, string]>) => {
    const id = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, ctx.child],
    );
    for (const [type, amount, month] of items) {
      await q(
        `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month, note)
         values ($1, $2, $3, $4, ${month}, $5)`,
        [id, type, fx.monthly, amount, type === 'adjustment' ? '契約：減到 0' : null],
      );
    }
    return id;
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3469 契約：0 元帳單')", []);
    const campus = await one("insert into campuses (org_id, name) values ($1, '分校')", [
      ctx.orgId,
    ]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '英文')", [
      ctx.orgId,
    ]);
    const course = await one(
      'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
      [ctx.orgId, campus, '國二英文', subject],
    );
    const klass = (fx.klass = await one(
      'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
      [ctx.orgId, campus, course, '國二英文班'],
    ));
    ctx.child = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J2')", [
      ctx.orgId,
    ]);
    fx.monthly = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
       values ($1, $2, $3, 'active', 'monthly', '2026-01-01')`,
      [ctx.orgId, klass, ctx.child],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    // 作廢單的明細有觸發器擋刪：清理時關觸發器，同其他契約
    const db = await pool!.connect();
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    for (const sql of [
      'delete from payment_records where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from billing_periods where org_id = $1',
      'delete from billing_calendars where org_id = $1',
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
    db.release();
  }, 120_000);

  it('還沒開單：最上面那行不是不收學費（照舊「已繳 0 元」），沒有不用繳的單', async () => {
    const body = await billing();
    expect(body.meta.lines).toEqual([
      expect.objectContaining({ enrollmentId: fx.monthly, paid: 0, free: false }),
    ]);
    expect(body.meta.counts).toEqual({ pending: 0, paid: 0, voided: 0, free: 0 });
  });

  it('開了這個月的 0 元學費：那行 free、不用繳 1 張且算在已繳清裡；收 3,000 退 3,000 減到 0 的那張仍只是已繳清', async () => {
    const free = await invoice([['tuition', 0, THIS_MONTH]]);
    let body = await billing();
    expect(body.meta.lines).toEqual([
      expect.objectContaining({ enrollmentId: fx.monthly, free: true }),
    ]);
    expect(body.meta.counts).toEqual({ pending: 0, paid: 1, voided: 0, free: 1 });

    // 上個月：學費 3,000、減 3,000，收 3,000 又退 3,000 → 應繳 0、已收 0，跟 0 元單一樣，但有收退款
    const refunded = await invoice([
      ['tuition', 3000, LAST_MONTH],
      ['adjustment', -3000, LAST_MONTH],
    ]);
    for (const kind of ['payment', 'refund']) {
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, method, recorded_by)
         values ($1, $2, $3, 3000, 'cash', $4)`,
        [ctx.orgId, refunded, kind, ctx.userId],
      );
    }
    body = await billing();
    // 已繳清的張數照舊兩張都算（不用繳是其中的一部分，不另外分出去）
    expect(body.meta.counts).toEqual({ pending: 0, paid: 2, voided: 0, free: 1 });
    expect(body.meta.total).toBe(2);
    const byId = new Map(body.data.map((i) => [i.id, i]));
    expect(byId.get(refunded)).toMatchObject({ status: 'paid' });
    expect(byId.get(refunded)!.payments).toHaveLength(2);
    expect(byId.get(free)).toMatchObject({ status: 'paid', payments: [] });
    // 本月那行只看本月學費：上個月那張不影響
    expect(body.meta.lines[0]).toMatchObject({ free: true });

    // 0 元單作廢：那行回到「已繳 0 元」、不用繳 0 張
    await q(
      "update invoices set voided_at = now(), void_reason = '#3469 契約：作廢' where id = $1",
      [free],
    );
    body = await billing();
    expect(body.meta.lines[0]).toMatchObject({ free: false, paid: 0 });
    expect(body.meta.counts).toEqual({ pending: 0, paid: 1, voided: 1, free: 0 });
  });

  it('本月學費 0 但另一張本月學費 3,000：不是全部 0，那行不寫不收學費', async () => {
    await invoice([['tuition', 0, THIS_MONTH]]);
    await invoice([['tuition', 3000, THIS_MONTH]]);
    const body = await billing();
    expect(body.meta.lines[0]).toMatchObject({ free: false });
    expect(body.meta.counts.free).toBe(1);
    expect(body.meta.counts.pending).toBe(1);
  });

  it('期繳：涵蓋今天那一期的學費全是 0 → free；別期的 0 元不算', async () => {
    const calendar = await one("insert into billing_calendars (org_id, name) values ($1, '學期')", [
      ctx.orgId,
    ]);
    const TODAY = "(now() at time zone 'Asia/Taipei')::date";
    const period = (name: string, from: string, to: string) =>
      one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, $3, ${from}, ${to})`,
        [ctx.orgId, calendar, name],
      );
    const current = await period('本期', `${TODAY} - 10`, `${TODAY} + 60`);
    const earlier = await period('上一期', `${TODAY} - 200`, `${TODAY} - 11`);
    // 換到期繳：先讓原本的月繳那筆退掉（同班同學生只能有一筆在籍），最上面只剩期繳這一行
    await q(
      "update enrollments set status = 'withdrawal', effective_to = '2026-01-02' where id = $1",
      [fx.monthly],
    );
    const enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
       values ($1, $2, $3, 'active', 'period', '2026-01-03')`,
      [ctx.orgId, fx.klass, ctx.child],
    );
    const periodInvoice = async (periodId: string) => {
      const id = await one(
        `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
        [ctx.orgId, ctx.child],
      );
      await q(
        `insert into invoice_items (invoice_id, type, enrollment_id, amount, billing_period_id)
         values ($1, 'tuition', $2, 0, $3)`,
        [id, enrollment, periodId],
      );
    };
    const line = async () =>
      (await billing()).meta.lines.find((l) => l.enrollmentId === enrollment);

    await periodInvoice(earlier);
    expect(await line()).toMatchObject({ mode: 'period', free: false, paid: 0 });
    await periodInvoice(current);
    expect(await line()).toMatchObject({ mode: 'period', free: true });
  });
});
