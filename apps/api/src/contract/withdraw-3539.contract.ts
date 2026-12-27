import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * 繳過錢、還沒開始上的人要有路可以離開（#3539），對真的本機 PostgREST＋Postgres 跑。
 * 移除叫他退班，退班就要真的辦得下去：一堂都不算、錢由財務填、退得掉。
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
          end: async () => {},
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('繳過錢、還沒開始上的人（#3539）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const later = (n: number) => addDaysToDateString(today, n);
  const START = later(10);
  const YESTERDAY = later(-1);
  const fx = { campus: '', klass: '', student: '', period: '' };

  const send = async (path: string, method: string, body?: unknown) => {
    const res = await app.request(
      `/api/enrollments/${path}`,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
  };

  /** 10 天後開始、那期有兩堂、學費 3,000；`paid` 已繳多少 */
  const enrolled = async (paid: number) => {
    const enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'period', 3000, $4)`,
      [ctx.orgId, fx.klass, fx.student, START],
    );
    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $3, $4)`,
      [ctx.orgId, fx.student, today, ctx.userId],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, billing_period_id)
       values ($1, 'tuition', 3000, $2, $3)`,
      [invoice, enrollment, fx.period],
    );
    if (paid > 0) {
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
         values ($1, $2, 'payment', $3, $4, 'cash', $5)`,
        [ctx.orgId, invoice, paid, today, ctx.userId],
      );
    }
    return { enrollment, invoice };
  };
  const stateOf = async (id: string) =>
    (
      await q<{ status: string; effective_to: string | null }>(
        'select status::text, effective_to::text from enrollments where id = $1',
        [id],
      )
    )[0]!;

  const clear = async () => {
    for (const table of ['session_waivers', 'invoices', 'enrollments', 'sessions', 'events']) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3539 契約：開始前退班')", []);
    const org = ctx.orgId;
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [org]);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [org]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [org, fx.campus, subject],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '數學班')",
      [org, fx.campus, course],
    );
    fx.student = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J1')", [
      org,
    ]);
    const calendar = await one(
      "insert into billing_calendars (org_id, name) values ($1, '學期制')",
      [org],
    );
    fx.period = await one(
      `insert into billing_periods (org_id, name, start_date, end_date, calendar_id)
       values ($1, '下一期', $2, $3, $4)`,
      [org, START, later(40), calendar],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  beforeEach(async () => {
    await clear();
    for (const date of [START, later(17)]) {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '10:00', '11:00', $3)`,
        [ctx.orgId, date, fx.campus],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '10:00', '11:00', 'scheduled', 'unassigned', $4)`,
        [ctx.orgId, fx.klass, date, event],
      );
    }
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'notifications',
      'audit_logs',
      'students',
      'classes',
      'billing_periods',
      'billing_calendars',
      'courses',
      'subjects',
      'campuses',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  });

  it('移除：收過錢的叫他退班，退班就要開得起來', async () => {
    const { enrollment } = await enrolled(3000);
    const removal = await send(enrollment, 'DELETE');
    expect(removal.status).toBe(409);
    expect(removal.body.error).toBe('paid');

    const plan = await send(`${enrollment}/withdrawal`, 'GET');
    expect([plan.status, plan.body.error]).toEqual([200, undefined]);
    expect(plan.body.data.lastDay).toBe(YESTERDAY);
    expect(plan.body.data.invoices).toMatchObject([
      { amount: 3000, netPaid: 3000, maxWaive: 3000, laterSessions: 2 },
    ]);
    expect(plan.body.data.unbilled).toEqual([]);
  });

  it('退班：一堂都沒上，財務填少收 3,000 → 帳單剩 0、可以退 3,000', async () => {
    const { enrollment, invoice } = await enrolled(3000);
    const res = await send(`${enrollment}/withdrawal`, 'POST', {
      lastDay: YESTERDAY,
      reason: '搬家',
      invoices: [{ id: invoice, waive: 3000, total: 3000, netPaid: 3000 }],
      unbilled: [],
      keepNote: '還沒開始上',
      cancelMeals: [],
    });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(res.body.data).toMatchObject({ due: 0, refund: 3000 });
    expect(await stateOf(enrollment)).toEqual({ status: 'withdrawal', effective_to: YESTERDAY });
    const waivers = await q<{ amount: number }>(
      'select amount::int as amount from session_waivers where enrollment_id = $1',
      [enrollment],
    );
    expect(waivers.map((w) => w.amount)).toEqual([1500, 1500]);
  });

  it('沒收過錢的照舊走移除，退班不放行', async () => {
    const { enrollment } = await enrolled(0);
    expect(await send(`${enrollment}/withdrawal`, 'GET')).toMatchObject({
      status: 400,
      body: { error: 'before-start' },
    });
    expect((await send(enrollment, 'DELETE')).status).toBe(204);
    expect((await stateOf(enrollment)).status).toBe('void');
  });
});
