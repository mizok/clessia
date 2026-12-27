import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **開課前報進新班，首張帳單歸哪一期、收多少（#3529）**，對真 DB。重現用草稿。
 *
 * 現在這期 153 天、剩 12 天；下期 12 天後開始；新班下期才開課。期繳 6,000。
 * 想要的：首張開在下期、整期 6,000，之後開下期的帳不再收。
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

const ctx: { orgId: string; userId: string; role: string; children: string[] | null } = {
  orgId: '',
  userId: '',
  role: 'admin',
  children: null,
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
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', [ctx.role]);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', ctx.role);
      set('studentScope', ctx.children);
      set('childDb', createChildDb(supabase as never, ctx.children, ctx.orgId, pool as never));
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

interface Seen {
  status: number;
  code?: string;
  /** 首張：哪一期、多少、怎麼算的 */
  first: { period: string | null; amount: number; note: string | null } | null;
  /** 繳了首張之後，開下期的帳又收多少 */
  nextRun: number;
}

run('開課前報進新班的首張帳單（#3529）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const today = getCurrentTaipeiDateString();
  const day = (n: number) => addDaysToDateString(today, n);
  const fx = { campus: '', course: '', fee: '', next: '' };
  let seq = 0;

  const post = async (path: string, body: object) => {
    const res = await app.request(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const newClass = (name: string, start: string | null, end: string | null) =>
    one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       values ($1, $2, $3, $4, $5, $6)`,
      [ctx.orgId, fx.campus, fx.course, `${name} ${++seq}`, start, end],
    );
  const newKid = () =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
      ctx.orgId,
      `學生 ${++seq}`,
    ]);

  /** 報進新班 → 首張 → 當作繳了（轉在籍）→ 開下期的帳 */
  const walk = async (
    via: '複製名單' | '直接報名',
    basis: 'days' | 'sessions',
    start: string | null,
  ): Promise<Seen> => {
    await q('update organizations set proration_basis = $2 where id = $1', [ctx.orgId, basis]);
    const target = await newClass('新班', start, day(160));
    for (const n of [21, 28, 35]) {
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned')`,
        [ctx.orgId, target, day(n)],
      );
    }
    const kid = await newKid();
    const plan = { billingMode: 'period', feeTemplateId: fx.fee };
    let res: Awaited<ReturnType<typeof post>>;
    if (via === '複製名單') {
      const source = await newClass('舊班', day(-141), day(11));
      await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
         values ($1, $2, $3, 'active', 'period', $4, $5)`,
        [ctx.orgId, source, kid, fx.fee, day(-141)],
      );
      res = await post('/api/enrollments/copy-from-class', {
        targetClassId: target,
        sourceClassId: source,
        statuses: ['active'],
        ...plan,
      });
    } else {
      res = await post('/api/enrollments', {
        classId: target,
        studentId: kid,
        ...plan,
        firstInvoice: {},
      });
    }
    const items = () =>
      q<{ period: string | null; amount: number; note: string | null }>(
        `select p.name as period, ii.amount::int as amount, ii.note
           from invoice_items ii join invoices i on i.id = ii.invoice_id
           join enrollments e on e.id = ii.enrollment_id
           left join billing_periods p on p.id = ii.billing_period_id
          where e.class_id = $1 and ii.type = 'tuition' order by ii.created_at`,
        [target],
      );
    const [first = null] = await items();
    await q("update enrollments set status = 'active' where class_id = $1", [target]);
    const ran = await post('/api/billing-runs', { billingPeriodId: fx.next });
    expect(ran.status, JSON.stringify(ran.body)).toBe(200);
    const after = await items();
    return {
      status: res.status,
      ...(res.body['code'] ? { code: res.body['code'] as string } : {}),
      first,
      nextRun: after.slice(first ? 1 : 0).reduce((sum, i) => sum + i.amount, 0),
    };
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3529 契約：開課前報名')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    const calendar = await one("insert into billing_calendars (org_id, name) values ($1, '學期')", [
      ctx.orgId,
    ]);
    const period = (name: string, from: number, to: number) =>
      one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, calendar, name, day(from), day(to)],
      );
    await period('這期', -141, 11);
    fx.next = await period('下期', 12, 160);
    fx.fee = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
       values ($1, '期繳', 'period', 6000, $2)`,
      [ctx.orgId, calendar],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    await q(
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      [ctx.orgId],
    );
    for (const table of [
      'notifications',
      'invoices',
      'sessions',
      'enrollments',
      'fee_templates',
      'billing_periods',
      'billing_calendars',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
      'audit_logs',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  const CASES = (['複製名單', '直接報名'] as const).flatMap((via) =>
    (['sessions', 'days'] as const).flatMap((basis) =>
      ([day(21), null] as const).map((start) => [via, basis, start] as const),
    ),
  );
  it.each(CASES)(
    '%s，折算 %s，班的開始日 %s：首張開在下期、整期，下期不再收',
    async (via, basis, start) => {
      const seen = await walk(via, basis, start);
      console.log('SEEN', via, basis, start ? '有開始日' : '沒填開始日', JSON.stringify(seen));
      expect([200, 201]).toContain(seen.status);
      expect(seen.first).toMatchObject({ period: '下期', amount: 6000 });
      expect(seen.nextRun).toBe(0);
    },
  );

  it.each(['複製名單', '直接報名'] as const)(
    '月繳、班下個月才開課，%s：首張是開課那個月，不擋',
    async (via) => {
      const monthly = await one(
        `insert into fee_templates (org_id, name, billing_mode, amount) values ($1, $2, 'monthly', 3000)`,
        [ctx.orgId, `月繳 ${++seq}`],
      );
      const first = `${addDaysToDateString(`${today.slice(0, 7)}-28`, 7).slice(0, 7)}-01`;
      const target = await newClass('月繳新班', first, null);
      const kid = await newKid();
      const plan = { billingMode: 'monthly', feeTemplateId: monthly };
      const source = await newClass('月繳舊班', day(-141), null);
      await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
       values ($1, $2, $3, 'active', 'monthly', $4, $5)`,
        [ctx.orgId, source, kid, monthly, day(-141)],
      );
      const res =
        via === '複製名單'
          ? await post('/api/enrollments/copy-from-class', {
              targetClassId: target,
              sourceClassId: source,
              statuses: ['active'],
              ...plan,
            })
          : await post('/api/enrollments', {
              classId: target,
              studentId: kid,
              ...plan,
              firstInvoice: {},
            });
      const items = await q(
        `select ii.period_month::text as month, ii.amount::int as amount, ii.note
         from invoice_items ii join enrollments e on e.id = ii.enrollment_id where e.class_id = $1`,
        [target],
      );
      console.log('SEEN 月繳', via, res.status, res.body['code'] ?? '', JSON.stringify(items));
      expect(items).toMatchObject([{ month: first, amount: 3000 }]);
    },
  );
});
