import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **整批開帳扣掉「不收」的堂**（#3455，條件 2026-12-26 反方席核），對真的本機 Postgres 跑。
 *
 * 1. 對期別：照原本那天歸期。1/27 調到 2/3 的只扣 1 月，先開 2 月也不能扣走
 * 2. 只扣這次真的有收錢的堂：班提早收掉、本來就沒算錢的不再扣一次
 * 3. 同一筆交易回填、只填還沒開單的列：兩個人同時開也只扣一次
 *
 * 月費 3,000、一個月 8 堂，一堂 375。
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

const ctx: { orgId: string; userId: string } = { orgId: '', userId: '' };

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
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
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

run('整批開帳扣不收的堂（#3455）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', course: '' };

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
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const klass = (name: string, endDate: string | null = null) =>
    one(
      'insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, $4, $5)',
      [ctx.orgId, fx.campus, fx.course, name, endDate],
    );
  const session = (classId: string, date: string, status = 'scheduled') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '18:00', '20:00', $4, 'unassigned')`,
      [ctx.orgId, classId, date, status],
    );
  const change = (sessionId: string, type: string, original: string | null = null) =>
    q(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
       values ($1, $2, $3, 'single', $4)`,
      [ctx.orgId, sessionId, type, original],
    );
  const enroll = async (classId: string, name: string, fee = 3000) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', $4, '2026-01-01')`,
      [
        ctx.orgId,
        classId,
        await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
          ctx.orgId,
          name,
        ]),
        fee,
      ],
    );
  const waive = (
    enrollmentId: string,
    sessionId: string,
    amount: number,
    { source = 'suspension', whole = amount === 375 } = {},
  ) =>
    one(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole)
       values ($1, $2, $3, $4::waiver_source, $5, $6)`,
      [ctx.orgId, enrollmentId, sessionId, source, amount, whole],
    );
  /** 這筆報名這個月的有效帳單：學費與不收的明細，由小到大 */
  const billed = async (enrollmentId: string, month: string) =>
    (
      await q<{ amount: string }>(
        `select ii.amount from invoice_items ii join invoices i on i.id = ii.invoice_id
          where i.voided_at is null and ii.enrollment_id = $1
            and i.id in (select invoice_id from invoice_items
                          where enrollment_id = $1 and type = 'tuition' and period_month = $2)
          order by ii.amount`,
        [enrollmentId, `${month}-01`],
      )
    ).map((r) => Number(r.amount));
  /** 不收的列：金額、有沒有掛帳單、負明細的金額 */
  const rowsOf = (enrollmentId: string) =>
    q<{ amount: number; billed: boolean; item: number | null }>(
      `select w.amount, w.invoice_id is not null as billed, ii.amount::int as item
         from session_waivers w join sessions s on s.id = w.session_id
         left join invoice_items ii on ii.id = w.adjustment_item_id and ii.invoice_id = w.invoice_id
        where w.enrollment_id = $1 order by s.session_date`,
      [enrollmentId],
    );
  const DAYS = ['03', '05', '10', '12', '17', '19', '24', '26'];
  const month = async (classId: string, ym: string) => {
    const ids: string[] = [];
    for (const d of DAYS) ids.push(await session(classId, `${ym}-${d}`));
    return ids;
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3455 契約：開帳扣不收')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    const db = await pool!.connect();
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    for (const sql of [
      'delete from session_waivers where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schedule_changes where org_id = $1',
      'delete from sessions where org_id = $1',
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

  // 有案要驗「這個月開了幾張、共多少」：前一案的報名退掉，不留到下一案
  const leaveAll = () =>
    q(
      "update enrollments set status = 'withdrawal', effective_to = '2026-01-02' where org_id = $1",
      [ctx.orgId],
    );

  it('不分來源都扣、金額 0 只回填、學費改過照新的每堂、全免不開單；試算同一個數字；再跑不重扣', async () => {
    const c = await klass('三月班');
    const s = await month(c, '2026-03');
    const stop = await enroll(c, '停課選退');
    await waive(stop, s[1]!, 375, { source: 'class_cancel' });
    const keep = await enroll(c, '停課選不退');
    await waive(keep, s[1]!, 0, { source: 'class_cancel' });
    const four = await enroll(c, '停權四堂');
    for (const [i, a] of [375, 375, 250, 0].entries()) await waive(four, s[i]!, a);
    const raised = await enroll(c, '學費改四千', 4000);
    await waive(raised, s[0]!, 375);
    await waive(raised, s[1]!, 250);
    const all = await enroll(c, '整期停權');
    for (const id of s) await waive(all, id, 375);
    // 已經掛在別張帳單上的不再扣
    const done = await enroll(c, '扣過了');
    const doneRow = await waive(done, s[0]!, 375);
    await q(
      `with i as (insert into invoices (org_id, student_id, issued_at, due_date, created_by)
                  select $1, student_id, '2026-02-01', '2026-02-15', $3 from enrollments where id = $2 returning id),
            ii as (insert into invoice_items (invoice_id, enrollment_id, type, amount, waiver_role)
                   select id, $2, 'adjustment', -375, 'waive' from i returning id, invoice_id)
       update session_waivers w set invoice_id = ii.invoice_id, adjustment_item_id = ii.id from ii where w.id = $4`,
      [ctx.orgId, done, ctx.userId, doneRow],
    );

    const total = 2625 + 3000 + 2000 + 3250 + 3000;
    const preview = await post('/api/billing-runs/preview', { periodMonth: '2026-03' });
    expect(preview.body).toMatchObject({ students: 5, tuitionEnrollments: 5, tuitionTotal: total });
    const first = await post('/api/billing-runs', { periodMonth: '2026-03' });
    expect(first.body).toMatchObject({
      invoicesCreated: 5,
      totalAmount: total,
      failedStudents: [],
    });

    expect(await billed(stop, '2026-03')).toEqual([-375, 3000]);
    expect(await rowsOf(stop)).toEqual([{ amount: 375, billed: true, item: -375 }]);
    expect(await billed(keep, '2026-03')).toEqual([3000]);
    expect(await rowsOf(keep)).toEqual([{ amount: 0, billed: true, item: null }]);
    expect(await billed(four, '2026-03')).toEqual([-1000, 3000]);
    expect(await rowsOf(four)).toEqual([
      { amount: 375, billed: true, item: -1000 },
      { amount: 375, billed: true, item: -1000 },
      { amount: 250, billed: true, item: -1000 },
      { amount: 0, billed: true, item: null },
    ]);
    // 整堂免的照新的每堂 500，只免 250 的還是 250
    expect(await billed(raised, '2026-03')).toEqual([-750, 4000]);
    expect((await rowsOf(raised)).map((r) => r.amount)).toEqual([500, 250]);
    expect(await billed(all, '2026-03')).toEqual([]);
    expect((await rowsOf(all)).every((r) => !r.billed && r.amount === 375)).toBe(true);
    expect(await billed(done, '2026-03')).toEqual([3000]);

    const again = await post('/api/billing-runs', { periodMonth: '2026-03' });
    expect(again.body).toMatchObject({ invoicesCreated: 0, totalAmount: 0 });
    await leaveAll();
  }, 60_000);

  it('(1) 對期別：1/27 調到 2/3 的那堂，先開 2 月不扣，開 1 月才扣', async () => {
    const c = await klass('調課班');
    const jan = (await month(c, '2026-01')).slice(0, 7);
    await month(c, '2026-02');
    // 1 月第 8 堂換成 1/27 調到 2/3 的那堂
    await q("delete from sessions where class_id = $1 and session_date = '2026-01-26'", [c]);
    expect(jan).toHaveLength(7);
    const moved = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, '2026-02-03', '20:30', '21:30', 'scheduled', 'unassigned')`,
      [ctx.orgId, c],
    );
    await change(moved, 'reschedule', '2026-01-27');
    const e = await enroll(c, '調課');
    await waive(e, moved, 375, { source: 'class_cancel' });

    expect((await post('/api/billing-runs', { periodMonth: '2026-02' })).body).toMatchObject({
      totalAmount: 3000,
    });
    expect(await billed(e, '2026-02')).toEqual([3000]);
    expect(await rowsOf(e)).toEqual([{ amount: 375, billed: false, item: null }]);

    expect((await post('/api/billing-runs', { periodMonth: '2026-01' })).body).toMatchObject({
      totalAmount: 2625,
    });
    expect(await billed(e, '2026-01')).toEqual([-375, 3000]);
    expect(await rowsOf(e)).toEqual([{ amount: 375, billed: true, item: -375 }]);
    await leaveAll();
  }, 60_000);

  it('(2) 只扣有收錢的堂：班 4/18 收掉，之後取消的兩堂本來就沒算錢，不再扣一次', async () => {
    const c = await klass('提早收班', '2026-04-18');
    const s = await month(c, '2026-04');
    // 4/19、4/24、4/26 收班取消 → 收 5 堂＝1,875；4/19 起那幾堂的不收列不能再扣
    for (const id of s.slice(5)) {
      await q("update sessions set status = 'cancelled' where id = $1", [id]);
      await change(id, 'cancellation');
    }
    const e = await enroll(c, '收班');
    await waive(e, s[0]!, 375);
    await waive(e, s[6]!, 375, { source: 'class_end' });

    const preview = await post('/api/billing-runs/preview', { periodMonth: '2026-04' });
    expect(preview.body).toMatchObject({ tuitionTotal: 1500 });
    await post('/api/billing-runs', { periodMonth: '2026-04' });
    expect(await billed(e, '2026-04')).toEqual([-375, 1875]);
    expect(await rowsOf(e)).toEqual([
      { amount: 375, billed: true, item: -375 },
      { amount: 375, billed: false, item: null },
    ]);
    await leaveAll();
  }, 60_000);

  it('(2) 收班降掉的 5 堂，重開後都排回來：帳單作廢再開照收 3,000，那幾堂改成照收；別種不收照扣', async () => {
    const c = await klass('收了又開');
    const s = await month(c, '2026-07');
    const back = await enroll(c, '回來的');
    const both = await enroll(c, '回來的，另有一堂停權');
    const body = { periodMonth: '2026-07' };
    expect((await post('/api/billing-runs', body)).body).toMatchObject({ totalAmount: 6000 });
    for (const e of [back, both]) {
      // 收班：後 5 堂不收，帳單 3,000 降成 1,125
      for (const id of s.slice(3)) await waive(e, id, 375, { source: 'class_end' });
      const [inv] = await q<{ id: string }>(
        `with inv as (select invoice_id as id from invoice_items where enrollment_id = $1 and type = 'tuition'),
              ii as (insert into invoice_items (invoice_id, enrollment_id, type, amount, waiver_role)
                     select id, $1, 'adjustment', -1875, 'waive' from inv returning id, invoice_id)
         update session_waivers w set invoice_id = ii.invoice_id, adjustment_item_id = ii.id
           from ii where w.enrollment_id = $1 returning w.invoice_id as id`,
        [e],
      );
      expect((await post(`/api/invoices/${inv!.id}/void`, { reason: '開錯' })).status).toBe(200);
    }
    await waive(both, s[0]!, 375);

    expect((await post('/api/billing-runs/preview', body)).body).toMatchObject({
      tuitionTotal: 3000 + 2625,
    });
    expect((await post('/api/billing-runs', body)).body).toMatchObject({
      invoicesCreated: 2,
      totalAmount: 3000 + 2625,
      failedStudents: [],
    });
    expect(await billed(back, '2026-07')).toEqual([3000]);
    const kept = Array.from({ length: 5 }, () => ({ amount: 0, billed: true, item: null }));
    expect(await rowsOf(back)).toEqual(kept);
    expect(await billed(both, '2026-07')).toEqual([-375, 3000]);
    expect(await rowsOf(both)).toEqual([{ amount: 375, billed: true, item: -375 }, ...kept]);
    await leaveAll();
  }, 60_000);

  it('(3) 兩個人同時開同一個月：帳單一張、負明細一筆，不收的列指到那一張', async () => {
    const c = await klass('同時開');
    const s = await month(c, '2026-05');
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const e = await enroll(c, `同時${i}`);
      await waive(e, s[0]!, 375);
      ids.push(e);
    }
    const runs = await Promise.all(
      [1, 2].map(() => post('/api/billing-runs', { periodMonth: '2026-05' })),
    );
    expect(runs.map((r) => r.status)).toEqual([200, 200]);
    expect(runs.flatMap((r) => r.body['failedStudents'])).toEqual([]);
    expect(runs.reduce((n, r) => n + r.body['totalAmount'], 0)).toBe(10 * 2625);
    for (const e of ids) {
      expect(await billed(e, '2026-05')).toEqual([-375, 3000]);
      expect(await rowsOf(e)).toEqual([{ amount: 375, billed: true, item: -375 }]);
    }
  }, 60_000);

  describe('(3) 規劃之後、開帳之前才有人改：以交易裡讀到的為準', () => {
    let s: string[];
    let c: string;
    beforeAll(async () => {
      c = await klass('規劃後');
      s = await month(c, '2026-06');
    });
    const studentOf = async (e: string) =>
      (await q<{ student_id: string }>('select student_id from enrollments where id = $1', [e]))[0]!
        .student_id;
    const bill = async (e: string) => {
      const { billStudent } = await import('../lib/billing-run-write');
      const { withTx } = await import('../lib/pg-tx');
      const studentId = await studentOf(e);
      return withTx(pool as never, (tx) =>
        billStudent(tx, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          studentId,
          issuedAt: '2026-06-01',
          dueDate: '2026-06-15',
          invoiceNote: '契約',
          periodMonth: '2026-06-01',
          billingPeriodId: null,
          tuition: [{ enrollmentId: e, studentId, amount: 3000, note: null, chargedSessionIds: s }],
          withMeal: false,
          mealThrough: '2026-06-30',
        }),
      );
    };

    it('已經掛到別張帳單的列不動', async () => {
      const e = await enroll(c, '掛到別張');
      const w = await waive(e, s[0]!, 0, { whole: false });
      const other = await one(
        `insert into invoices (org_id, student_id, issued_at, due_date, created_by)
         values ($1, $2, '2026-05-01', '2026-05-15', $3)`,
        [ctx.orgId, await studentOf(e), ctx.userId],
      );
      await q('update session_waivers set invoice_id = $2 where id = $1', [w, other]);
      expect(await bill(e)).toMatchObject({ amount: 3000 });
      expect(await q('select invoice_id from session_waivers where id = $1', [w])).toEqual([
        { invoice_id: other },
      ]);
    });

    it('變成整期都不收：不開帳單，列維持還沒開單', async () => {
      const e = await enroll(c, '變全免');
      for (const id of s) await waive(e, id, 375);
      await expect(bill(e)).rejects.toThrow('NOTHING_TO_BILL');
      expect(await q('select 1 from invoices where student_id = $1', [await studentOf(e)])).toEqual(
        [],
      );
      expect((await rowsOf(e)).every((r) => !r.billed && r.amount === 375)).toBe(true);
    });
  });
});
