// scope-contract: GET /api/me/billing
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **家長繳費頁上方摘要分行**（R40，#3378），對真的本機 PostgREST＋Postgres 跑：堂數那一行的買幾堂／剩幾堂
 * 走 `childDb.sessionPackBalances` 的 SQL，替身驗不到。
 *
 * fixture：一個班（堂數制、請假不扣）＋一個班（月繳）。這個孩子在堂數班買兩包 8＋4 堂，上了三堂（到、缺、請假）
 * 另有一堂停課但已點名（不能扣，#485）→ 剩 12 − 2 = 10。同班另一位學生也有出勤，不能算進來。
 * 帳單：堂數包 6000＋教材費 1000＋本月月繳 4000，繳清 11000 → 堂數行已繳 6000、月繳行 4000。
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

run('家長繳費頁上方摘要分行（R40，#3378）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { pack: '', monthly: '', otherPack: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3378 契約：繳費頁摘要')", []);
    const campus = await one("insert into campuses (org_id, name) values ($1, '分校')", [
      ctx.orgId,
    ]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const klass = async (name: string) => {
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, name, subject],
      );
      return one(
        `insert into classes (org_id, campus_id, course_id, name, leave_deducts_session)
         values ($1, $2, $3, $4, false)`,
        [ctx.orgId, campus, course, name],
      );
    };
    const packClass = await klass('國二數學班');
    const monthlyClass = await klass('國二英文班');
    const student = (name: string) =>
      one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [ctx.orgId, name]);
    ctx.child = await student('孩子');
    const other = await student('同班同學');
    const enroll = (classId: string, studentId: string, mode: string, from: string) =>
      one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
         values ($1, $2, $3, 'active', $4, $5)`,
        [ctx.orgId, classId, studentId, mode, from],
      );
    fx.pack = await enroll(packClass, ctx.child, 'session_pack', '2026-01-01');
    fx.monthly = await enroll(monthlyClass, ctx.child, 'monthly', '2026-01-02');
    fx.otherPack = await enroll(packClass, other, 'session_pack', '2026-01-01');
    for (const [enrollment, count, released] of [
      [fx.pack, 8, 0],
      [fx.pack, 4, 3],
      [fx.otherPack, 30, 0],
    ] as const) {
      await q(
        'insert into session_packs (org_id, enrollment_id, purchased_count, released_count) values ($1, $2, $3, $4)',
        [ctx.orgId, enrollment, count, released],
      );
    }
    // 四堂：三堂照常、一堂停課；每堂一個 event
    const sessions: string[] = [];
    for (const [i, status] of ['completed', 'completed', 'completed', 'cancelled'].entries()) {
      const date = `2026-03-0${i + 1}`;
      const event = await one(
        `insert into events (org_id, event_type, title, event_date) values ($1, 'session', '課', $2)`,
        [ctx.orgId, date],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '18:00', '19:00', $4, 'unassigned', $5)`,
        [ctx.orgId, packClass, date, status, event],
      );
      sessions.push(event);
    }
    const mark = (event: string, studentId: string, status: string) =>
      q(
        `insert into attendance_records (org_id, event_id, student_id, status)
         values ($1, $2, $3, $4::attendance_status)`,
        [ctx.orgId, event, studentId, status],
      );
    await mark(sessions[0]!, ctx.child, 'present');
    await mark(sessions[1]!, ctx.child, 'absent');
    await mark(sessions[2]!, ctx.child, 'on_leave');
    await mark(sessions[3]!, ctx.child, 'present'); // 停課前就點好的名：不扣
    for (const event of sessions) await mark(event, other, 'present');

    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, ctx.child],
    );
    await q(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month) values
         ($1, 'session_pack', $2, 6000, null),
         ($1, 'misc', $2, 1000, null),
         ($1, 'tuition', $3, 4000,
          date_trunc('month', (now() at time zone 'Asia/Taipei'))::date)`,
      [invoice, fx.pack, fx.monthly],
    );
    await q(
      `insert into payment_records (org_id, invoice_id, kind, amount, method)
       values ($1, $2, 'payment', 11000, 'cash')`,
      [ctx.orgId, invoice],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from payment_records where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from attendance_records where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from events where org_id = $1',
      'delete from session_packs where org_id = $1',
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

  it('堂數行：買 8＋4、收回 3（#3300）、到缺各扣一、請假不扣、停課不扣、同學的不算 → 剩 7；已繳只算堂數包；月繳行本月 4000', async () => {
    const res = await app.request(`/api/me/billing?childId=${ctx.child}`, {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { meta: { lines: Array<Record<string, unknown>> } };
    expect(body.meta.lines).toEqual([
      expect.objectContaining({
        enrollmentId: fx.pack,
        className: '國二數學班',
        mode: 'session_pack',
        purchased: 12,
        remaining: 7,
        paid: 6000,
      }),
      expect.objectContaining({ enrollmentId: fx.monthly, mode: 'monthly', paid: 4000 }),
    ]);
  });

  it('停權的班照列、標停權中，堂數與已繳照算（#3495）', async () => {
    await q("update enrollments set status = 'suspended' where id = $1", [fx.pack]);
    try {
      const res = await app.request(`/api/me/billing?childId=${ctx.child}`, {}, env);
      const body = (await res.json()) as { meta: { lines: Array<Record<string, unknown>> } };
      expect(body.meta.lines).toEqual([
        expect.objectContaining({
          enrollmentId: fx.pack,
          suspended: true,
          purchased: 12,
          remaining: 7,
          paid: 6000,
        }),
        expect.objectContaining({ enrollmentId: fx.monthly, suspended: false }),
      ]);
    } finally {
      await q("update enrollments set status = 'active' where id = $1", [fx.pack]);
    }
  });

  it('sessionPackBalances 綁回這個孩子：傳別人孩子的報名 id 拿不到', async () => {
    const supabase = createServiceClientFromEnv({
      SUPABASE_URL: URL!,
      SUPABASE_SECRET_KEY: KEY!,
    } as never);
    const childDb = createChildDb(supabase as never, [ctx.child], ctx.orgId, pg() as never);
    const result = await childDb.sessionPackBalances(ctx.child, [
      { id: fx.otherPack, classId: 'ignored' },
    ]);
    expect(result.error).toBeNull();
    expect(result.rows.size).toBe(0);
  });
});
