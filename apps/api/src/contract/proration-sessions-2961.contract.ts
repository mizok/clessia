import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { directEnrollWithFirstInvoice } from '../lib/enrollment-first-invoice';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **按堂折算的課堂條件**（#2961，審核席 #2973 突變 P1／P12／P13／P15；#3480 這期的堂），對真的本機 Postgres 跑。
 *
 * 替身看不出 SQL／PostgREST 的條件被拿掉，所以每個條件放一筆「拿掉就會算錯」的資料：
 * - A 班 3 月 5 堂照常＋3/12 停課 → 停課留在分母（不算停課＝6 堂中 4 堂）
 * - 3/12 停課在 3/19 補 → 跟停掉那堂合成一堂（補課也算一堂＝8 堂中 5 堂）
 * - 3/26 純加課（creation）→ 不算（算進來＝8 堂中 5 堂）
 * - 一堂原本 2/26、調到 3/5 → 照原本那天歸 2 月（照實際日期＝8）
 * - 一堂原本 3/28、調到 4/2 → 照原本那天歸 3 月、要付（照實際日期＝6 堂中 3 堂）
 * - B 班同月 8 堂、全照常 → 不分班的話分母變 15
 *
 * A 班 3 月共 7 堂。插班生 3/15 進 A 班、3,000 元：要付 3/17、3/24、3/28（調到 4/2）、3/31 四堂
 * → 3,000 × 4 ÷ 7 ＝ **1,714**。月結預覽、第一張帳單、試算三條都要是 1,714。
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

run('按堂折算：只算該班、這期的堂（#2961／#3480）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { classA: '', template: '', campus: '' };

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
  const student = (name: string) =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [ctx.orgId, name]);

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    // 新機構吃 migration 的預設：proration_basis = sessions
    ctx.orgId = await one("insert into organizations (name) values ('#2961 契約：按堂折算')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    const klass = (name: string) =>
      one('insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)', [
        ctx.orgId,
        fx.campus,
        course,
        name,
      ]);
    fx.classA = await klass('A 班');
    const classB = await klass('B 班');
    const session = (
      classId: string,
      day: string,
      status = 'scheduled',
      makeupFor: string | null = null,
      month = '03',
    ) =>
      one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status,
                               makeup_for_session_id)
         values ($1, $2, $3, '18:00', '20:00', $4, 'unassigned', $5)`,
        [ctx.orgId, classId, `2026-${month}-${day}`, status, makeupFor],
      );
    const change = (sessionId: string, type: string, originalDate: string | null = null) =>
      q(
        `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
         values ($1, $2, $3, 'single', $4)`,
        [ctx.orgId, sessionId, type, originalDate],
      );
    for (const d of ['03', '10', '17', '24', '31']) await session(fx.classA, d, 'completed');
    const off = await session(fx.classA, '12', 'cancelled');
    await change(off, 'cancellation');
    await session(fx.classA, '19', 'completed', off);
    await change(await session(fx.classA, '26', 'completed'), 'creation');
    await change(await session(fx.classA, '05', 'completed'), 'reschedule', '2026-02-26');
    await change(
      await session(fx.classA, '02', 'completed', null, '04'),
      'reschedule',
      '2026-03-28',
    );
    for (const d of ['02', '04', '09', '11', '16', '18', '23', '25']) {
      await session(classB, d, 'completed');
    }
    fx.template = await one(
      "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, '月繳', 'monthly', 3000)",
      [ctx.orgId],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    const db = await pool!.connect();
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    for (const sql of [
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schedule_changes where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from fee_templates where org_id = $1',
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

  it('試算（proration-preview 帶 classId）：A 班 7 堂中付 4 堂 ＝ 1,714', async () => {
    const res = await post('/api/enrollments/proration-preview', {
      periodMonth: '2026-03',
      effectiveFrom: '2026-03-15',
      classId: fx.classA,
      agreedAmount: 3000,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      amount: 1714,
      note: '依剩餘堂數折算：3 月 7 堂中上 4 堂，3,000 × 4 ÷ 7 ＝ 1,714',
    });
  });

  it('第一張帳單：A 班 7 堂中付 4 堂 ＝ 1,714（B 班的課、補課、加課、2 月調來的都不另算）', async () => {
    const r = await directEnrollWithFirstInvoice(pool!, {
      orgId: ctx.orgId,
      userId: ctx.userId,
      studentId: await student('第一張'),
      classId: fx.classA,
      scope: null,
      billingMode: 'monthly',
      feeTemplateId: fx.template,
      agreedAmount: null,
      adjustmentNote: null,
      effectiveFrom: '2026-03-15',
      effectiveTo: null,
      amount: null,
      amountNote: null,
      issuedAt: '2026-03-15',
      dueDate: null,
      sessionCount: null,
      notes: null,
      canSetPrice: true,
    });
    expect(r).toMatchObject({ status: 'done', amount: 1714 });
  });

  it('月結預覽：A 班插班生的學費 ＝ 1,714（同上）', async () => {
    // 這位直接寫報名（沒有 3 月的帳單），讓月 run 去開；上一案那位已經開過不會再算
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 3000, '2026-03-15')`,
      [ctx.orgId, fx.classA, await student('月結')],
    );
    const res = await post('/api/billing-runs/preview', { periodMonth: '2026-03' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ tuitionEnrollments: 1, tuitionTotal: 1714 });
  });
});
