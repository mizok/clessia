// scope-contract: POST /api/enrollments/:id/billing/preview
// scope-contract: PUT /api/enrollments/:id/billing
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * 改計費方式（擁有者 2026-12-25 R36，#3373），對真的本機 PostgREST＋Postgres 跑。
 * 待繳費：作廢舊單、照新方式重開。付過錢的：已開的不動，四種轉換各一條，數「之後開帳會收多少」。
 * 時鐘固定在 2026-04-15，金額按天算，數字才寫得死。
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
  permissions: [...PERMISSIONS] as string[],
  campusScope: null as string[] | null,
  /** 家長身分看繳費頁時是他的孩子 */
  child: null as string | null,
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
      set('roles', [ctx.child ? 'parent' : 'admin']);
      set('permissions', ctx.permissions);
      set('activeRole', ctx.child ? 'parent' : 'admin');
      set('studentScope', ctx.child ? [ctx.child] : null);
      set(
        'childDb',
        createChildDb(supabase as never, ctx.child ? [ctx.child] : null, ctx.orgId, {
          query: pool!.query.bind(pool),
        } as never),
      );
      set('campusScope', ctx.campusScope);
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

run('改計費方式（#3373）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[] = []) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const at = (day: string) =>
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T02:00:00Z`) });
  const TERM = { start: '2026-02-01', end: '2026-08-31' };
  const fx = {
    campus: '',
    klass: '',
    other: '',
    student: '',
    monthly: '',
    monthlyB: '',
    period: '',
    pack: '',
    term: '',
  };

  const send = async (path: string, method: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  type Mode = 'monthly' | 'period' | 'session_pack';
  const template = (mode: Mode) =>
    ({ monthly: fx.monthly, period: fx.period, session_pack: fx.pack })[mode];
  const draft = (mode: Mode, over: object = {}) => ({
    billingMode: mode,
    feeTemplateId: template(mode),
    agreedAmount: null,
    adjustmentNote: null,
    sessionCount: null,
    ...over,
  });
  const preview = (id: string, body: object) =>
    send(`/api/enrollments/${id}/billing/preview`, 'POST', body);
  /** 先試算、再照看到的存 */
  const change = async (id: string, body: object) => {
    const seen = await preview(id, body);
    expect(seen.status).toBe(200);
    const { reissue, from } = seen.body.data;
    return send(`/api/enrollments/${id}/billing`, 'PUT', { ...body, expected: { reissue, from } });
  };
  const enroll = (mode: Mode, status = 'active', klass = fx.klass) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [ctx.orgId, klass, fx.student, status, mode, template(mode), TERM.start],
    );
  type Item = { type?: string; amount: number; enrollment?: string; month?: string; term?: string };
  const bill = async (items: Item[], due = '2026-04-10') => {
    const id = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, '2026-04-01', $3, $4)`,
      [ctx.orgId, fx.student, due, ctx.userId],
    );
    const ids = [];
    for (const i of items) {
      ids.push(
        await one(
          `insert into invoice_items (invoice_id, type, amount, enrollment_id, period_month, billing_period_id)
           values ($1, $2, $3, $4, $5, $6)`,
          [
            id,
            i.type ?? 'tuition',
            i.amount,
            i.enrollment ?? null,
            i.month ?? null,
            i.term ?? null,
          ],
        ),
      );
    }
    return { id, items: ids };
  };
  const pack = (enrollment: string, count: number, item: string | null = null) =>
    one(
      `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id)
       values ($1, $2, $3, '2026-04-01', $4)`,
      [ctx.orgId, enrollment, count, item],
    );
  const attend = async (...days: string[]) => {
    for (const day of days) {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '10:00', '11:00', $3)`,
        [ctx.orgId, day, fx.campus],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '10:00', '11:00', 'scheduled', 'unassigned', $4)`,
        [ctx.orgId, fx.klass, day, event],
      );
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
         values ($1, $2, $3, 'present', 'admin')`,
        [ctx.orgId, event, fx.student],
      );
    }
  };
  /** 這個月（這一期）開帳會收多少學費 */
  const runs = async (run: { periodMonth: string } | { billingPeriodId: string }) => {
    const r = await send('/api/billing-runs/preview', 'POST', run);
    expect(r.status).toBe(200);
    return r.body.tuitionTotal as number;
  };
  const balance = async (id: string) =>
    (await send(`/api/session-packs?enrollmentId=${id}`, 'GET')).body.summary as {
      purchased: number;
      deducted: number;
      remaining: number;
    };
  const lineOf = async () => {
    ctx.child = fx.student;
    try {
      const r = await send(`/api/me/billing?childId=${fx.student}`, 'GET');
      expect(r.status).toBe(200);
      return r.body.meta.lines[0] as Record<string, unknown>;
    } finally {
      ctx.child = null;
    }
  };
  const rowOf = async (id: string) =>
    (
      await q<{ status: string; mode: string; from: string | null }>(
        'select status::text, billing_mode::text as mode, billing_from::text as "from" from enrollments where id = $1',
        [id],
      )
    )[0]!;
  const open = () =>
    q<{ id: string; due: string; total: number; items: unknown[] }>(
      `select i.id, i.due_date::text as due,
              (select sum(amount)::int from invoice_items where invoice_id = i.id) as total,
              (select json_agg(json_build_array(type, amount::int, period_month, billing_period_id) order by amount desc)
                 from invoice_items where invoice_id = i.id) as items
         from invoices i where i.org_id = $1 and i.voided_at is null`,
      [ctx.orgId],
    );

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name, proration_basis, allow_cross_calendar_overlap) values ('#3373 契約：改計費方式', 'days', true)",
    );
    const add = (table: string, row: Record<string, unknown>) => {
      const cols = Object.keys(row);
      return one(
        `insert into ${table} (org_id, ${cols.join(', ')}) values ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')})`,
        [ctx.orgId, ...Object.values(row)],
      );
    };
    const subject = await add('subjects', { name: '數學' });
    fx.campus = await add('campuses', { name: '本校', attendance_mode: 'per_session' });
    const course = await add('courses', {
      campus_id: fx.campus,
      name: '數學',
      subject_id: subject,
    });
    fx.klass = await add('classes', { campus_id: fx.campus, course_id: course, name: '數學班' });
    fx.other = await add('classes', { campus_id: fx.campus, course_id: course, name: '英文班' });
    fx.student = await add('students', { name: '小明', grade: 'J1' });
    const calendar = await add('billing_calendars', { name: '學期制' });
    fx.term = await add('billing_periods', {
      calendar_id: calendar,
      name: '上學期',
      start_date: TERM.start,
      end_date: TERM.end,
    });
    fx.monthly = await add('fee_templates', {
      name: '月繳',
      billing_mode: 'monthly',
      amount: 3000,
    });
    fx.monthlyB = await add('fee_templates', {
      name: '月繳 B',
      billing_mode: 'monthly',
      amount: 3600,
    });
    fx.period = await add('fee_templates', {
      name: '期繳',
      billing_mode: 'period',
      amount: 21200,
      calendar_id: calendar,
    });
    fx.pack = await add('fee_templates', {
      name: '堂數',
      billing_mode: 'session_pack',
      amount: 5000,
      session_count: 10,
    });
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of [
      'session_waivers',
      'meal_records',
      'attendance_records',
      'payment_reports',
      'session_packs',
      'sessions',
      'events',
      'invoices',
      'enrollments',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  };
  beforeEach(async () => {
    at('2026-04-15');
    ctx.permissions = [...PERMISSIONS];
    ctx.campusScope = null;
    await clear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'notifications',
      'audit_logs',
      'students',
      'classes',
      'fee_templates',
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

  describe('待繳費：作廢舊單、重開新單', () => {
    it('月繳改期繳：試算不寫；存了只換學費，別班、餐費、期限、家長回報都跟到新單', async () => {
      const e = await enroll('monthly', 'pending_payment');
      const other = await enroll('monthly', 'pending_payment', fx.other);
      const old = await bill([
        { amount: 3000, enrollment: e, month: '2026-02-01' },
        { amount: 2500, enrollment: other, month: '2026-02-01' },
        { type: 'meal', amount: 80 },
      ]);
      const meal = await one(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id, created_by)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, '2026-04-02', 80, $3, $4)`,
        [ctx.orgId, fx.student, old.items[2], ctx.userId],
      );
      const report = await one(
        `insert into payment_reports (org_id, invoice_id, student_id, reported_by) values ($1, $2, $3, $4)`,
        [ctx.orgId, old.id, fx.student, ctx.userId],
      );
      const seen = await preview(e, draft('period'));
      expect(seen.body.data).toMatchObject({
        from: null,
        reissue: {
          invoiceId: old.id,
          oldTotal: 5580,
          newTotal: 23780,
          dueDate: '2026-04-10',
          reported: true,
        },
      });
      expect((await open()).map((i) => i.id)).toEqual([old.id]);
      expect((await rowOf(e)).mode).toBe('monthly');

      expect((await change(e, draft('period'))).status).toBe(200);
      const [fresh, ...rest] = await open();
      expect(rest).toEqual([]);
      expect(fresh).toMatchObject({
        due: '2026-04-10',
        total: 23780,
        items: [
          ['tuition', 21200, null, fx.term],
          ['tuition', 2500, '2026-02-01', null],
          ['meal', 80, null, null],
        ],
      });
      expect(fresh!.id).not.toBe(old.id);
      expect(await rowOf(e)).toEqual({ status: 'pending_payment', mode: 'period', from: null });
      const [moved] = await q<{ meal: string; report: string }>(
        `select (select ii.invoice_id from meal_records m join invoice_items ii on ii.id = m.invoice_item_id where m.id = $1) as meal,
                (select invoice_id from payment_reports where id = $2) as report`,
        [meal, report],
      );
      expect(moved).toEqual({ meal: fresh!.id, report: fresh!.id });
    });

    it('堂數跟著開、跟著收：改堂數制要填幾堂，只改堂數也重開，改走就沒有', async () => {
      const e = await enroll('monthly', 'pending_payment');
      await bill([{ amount: 3000, enrollment: e, month: '2026-02-01' }]);
      expect(await preview(e, draft('session_pack'))).toMatchObject({
        status: 400,
        body: { code: 'session-count-required' },
      });
      await change(e, draft('session_pack', { sessionCount: 10 }));
      expect(await balance(e)).toMatchObject({ purchased: 10 });
      expect(
        (await preview(e, draft('session_pack', { sessionCount: 10 }))).body.data.reissue,
      ).toBeNull();
      await change(e, draft('session_pack', { sessionCount: 12 }));
      expect(await balance(e)).toMatchObject({ purchased: 12 });
      await change(e, draft('monthly'));
      expect(await q('select 1 from session_packs where enrollment_id = $1', [e])).toEqual([]);
      expect((await open()).map((i) => i.total)).toEqual([3000]);
    });

    it('改成免費：要寫原因，存了報名直接正式', async () => {
      const e = await enroll('monthly', 'pending_payment');
      await bill([{ amount: 3000, enrollment: e, month: '2026-02-01' }]);
      expect(await preview(e, draft('monthly', { agreedAmount: 0 }))).toMatchObject({
        status: 400,
        body: { code: 'note-required' },
      });
      // 方案本身就是 0 元、沒有議價，也要寫
      const free = await one(
        `insert into fee_templates (org_id, name, billing_mode, amount) values ($1, '公益', 'monthly', 0)`,
        [ctx.orgId],
      );
      expect((await preview(e, draft('monthly', { feeTemplateId: free }))).body.code).toBe(
        'note-required',
      );
      await change(e, draft('monthly', { agreedAmount: 0, adjustmentNote: '老師小孩' }));
      expect((await rowOf(e)).status).toBe('active');
      expect((await open()).map((i) => i.total)).toEqual([0]);
    });

    it('擋：兩筆沒繳的學費、折扣比新學費多、方案不對、看到的金額變了', async () => {
      const e = await enroll('monthly', 'pending_payment');
      const first = await bill([
        { amount: 3000, enrollment: e, month: '2026-02-01' },
        { type: 'adjustment', amount: -2900 },
      ]);
      const cheap = draft('monthly', { agreedAmount: 2000, adjustmentNote: '議價' });
      expect((await preview(e, cheap)).body.code).toBe('negative-total');
      expect((await preview(e, draft('period', { feeTemplateId: fx.monthly }))).body.code).toBe(
        'invalid-fee-template',
      );
      const { reissue, from } = (await preview(e, draft('period'))).body.data;
      await q('update invoice_items set amount = -100 where id = $1', [first.items[1]]);
      expect(
        await send(`/api/enrollments/${e}/billing`, 'PUT', {
          ...draft('period'),
          expected: { reissue, from },
        }),
      ).toMatchObject({ status: 409, body: { code: 'stale' } });
      await bill([{ amount: 3000, enrollment: e, month: '2026-03-01' }]);
      expect((await preview(e, draft('period'))).body.code).toBe('many-invoices');
      expect(await rowOf(e)).toMatchObject({ mode: 'monthly' });
      expect(await open()).toHaveLength(2);
    });

    it('已少收 500：改成學費 300 的方案擋 409（帳單上還有講義、合計夠也擋），什麼都沒寫（#3434）', async () => {
      const e = await enroll('monthly', 'pending_payment');
      const first = await bill([
        { amount: 3000, enrollment: e, month: '2026-02-01' },
        { type: 'misc', amount: 1000 },
      ]);
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id, waiver_role)
         values ($1, 'adjustment', -500, $2, 'waive')`,
        [first.id, e],
      );
      const before = await open();
      const cheap = draft('monthly', { agreedAmount: 300, adjustmentNote: '議價' });
      expect(await preview(e, cheap)).toMatchObject({
        status: 409,
        body: { code: 'negative-total' },
      });
      expect(
        await send(`/api/enrollments/${e}/billing`, 'PUT', {
          ...cheap,
          expected: { reissue: null, from: null },
        }),
      ).toMatchObject({ status: 409, body: { code: 'negative-total' } });
      expect(await rowOf(e)).toMatchObject({ mode: 'monthly' });
      expect(
        (
          await q<{ agreed_amount: number | null }>(
            'select agreed_amount from enrollments where id = $1',
            [e],
          )
        )[0],
      ).toEqual({ agreed_amount: null });
      expect(await open()).toEqual(before);
    });
  });

  describe('待繳費的堂數包退過堂（#3434 二讀）', () => {
    it('再改方案（仍是堂數制或改月繳）都擋 409：換掉那包會把退掉的堂數還回來', async () => {
      const e = await enroll('session_pack', 'pending_payment');
      const first = await bill([{ type: 'session_pack', amount: 4000, enrollment: e }]);
      const p = await pack(e, 8, first.items[0]!);
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_pack_id, pack_count, source, amount)
         values ($1, $2, $3, 2, 'refund', 0)`,
        [ctx.orgId, e, p],
      );
      const before = await open();
      for (const body of [draft('session_pack', { sessionCount: 10 }), draft('monthly')]) {
        expect(await preview(e, body)).toMatchObject({
          status: 409,
          body: { code: 'pack-refunded' },
        });
      }
      expect(await open()).toEqual(before);
    });
  });

  describe('付過錢的：已開的照舊，之後才用新方式', () => {
    it('期繳改月繳：這期開到 8/31，5 月不重開，9 月才開', async () => {
      const e = await enroll('period');
      const paid = await bill([{ amount: 21200, enrollment: e, term: fx.term }]);
      expect((await change(e, draft('monthly'))).body.plan).toEqual({
        reissue: null,
        from: '2026-09-01',
        sessionsLeft: null,
      });
      expect((await open()).map((i) => i.id)).toEqual([paid.id]);
      expect(await runs({ periodMonth: '2026-04' })).toBe(0);
      expect(await runs({ periodMonth: '2026-05' })).toBe(0);
      // 家長這時候看到的還是這一期
      expect(await lineOf()).toMatchObject({ mode: 'period', period: { name: '上學期' } });
      at('2026-08-20');
      expect(await runs({ periodMonth: '2026-08' })).toBe(0);
      expect(await runs({ periodMonth: '2026-09' })).toBe(3000);
    });

    it('月繳改期繳：4 月開過，這期從 5/1 按剩下的天數收', async () => {
      const e = await enroll('monthly');
      await bill([
        { amount: 3000, enrollment: e, month: '2026-03-01' },
        { amount: 3000, enrollment: e, month: '2026-04-01' },
      ]);
      expect((await change(e, draft('period'))).body.plan.from).toBe('2026-05-01');
      expect(await lineOf()).toMatchObject({ mode: 'monthly', month: '2026-04' });
      // 21,200 × 123 天（5/1～8/31）÷ 212 天
      expect(await runs({ billingPeriodId: fx.term })).toBe(12300);
    });

    it('堂數制改月繳：4 月照舊用堂數、寫出還剩幾堂，5 月起開', async () => {
      const e = await enroll('session_pack');
      await pack(e, 10);
      await attend('2026-04-07', '2026-04-14');
      expect((await change(e, draft('monthly'))).body.plan).toEqual({
        reissue: null,
        from: '2026-05-01',
        sessionsLeft: 8,
      });
      expect(await runs({ periodMonth: '2026-04' })).toBe(0);
      expect(await runs({ periodMonth: '2026-05' })).toBe(3000);
      expect(await lineOf()).toMatchObject({ mode: 'session_pack', remaining: 8 });
      at('2026-05-02');
      expect(await balance(e)).toMatchObject({ purchased: 0 });
      expect(await lineOf()).toMatchObject({ mode: 'monthly' });
    });

    it('月繳改堂數制：只扣起算日以後上的課', async () => {
      const e = await enroll('monthly');
      await bill([{ amount: 3000, enrollment: e, month: '2026-04-01' }]);
      await attend('2026-04-07', '2026-04-28', '2026-05-05');
      expect((await change(e, draft('session_pack'))).body.plan.from).toBe('2026-05-01');
      await pack(e, 10);
      expect(await balance(e)).toMatchObject({ purchased: 10, deducted: 1, remaining: 9 });
      at('2026-05-06');
      expect(await lineOf()).toMatchObject({ mode: 'session_pack', remaining: 9 });
    });

    it('堂數制改掉又改回來：還沒到起算日就照原本的算，過了舊堂數不會復活', async () => {
      const e = await enroll('session_pack');
      await pack(e, 10);
      await attend('2026-04-07');
      await change(e, draft('monthly'));
      await change(e, draft('session_pack'));
      expect(await balance(e)).toMatchObject({ purchased: 10, remaining: 9 });
      // 改回來就是沒改過：原本要換的那天到了，堂數也還在
      at('2026-05-02');
      expect(await balance(e)).toMatchObject({ purchased: 10, remaining: 9 });
      at('2026-04-15');
      await change(e, draft('monthly'));
      at('2026-05-10');
      await bill([{ amount: 3000, enrollment: e, month: '2026-05-01' }]);
      await change(e, draft('session_pack'));
      expect(await balance(e)).toMatchObject({ purchased: 0, deducted: 0 });
    });

    it('堂數制改月繳、改回堂數制、再改：剩幾堂不含用月繳上的課，也不含收掉的那包', async () => {
      const e = await enroll('session_pack');
      await pack(e, 10);
      await attend('2026-04-07');
      await change(e, draft('monthly'));
      at('2026-05-10');
      await bill([{ amount: 3000, enrollment: e, month: '2026-05-01' }]);
      expect((await change(e, draft('session_pack'))).body.plan.from).toBe('2026-06-01');
      at('2026-06-10');
      await pack(e, 6);
      await attend('2026-05-05', '2026-06-03', '2026-06-08');
      // 6 堂用掉 6 月那 2 堂；4 月那堂算舊的那包，5 月那堂是月繳的
      expect((await preview(e, draft('monthly'))).body.data.sessionsLeft).toBe(4);
    });

    it('期繳換到別的期制：接在已開的後面，重疊的 7、8 月不收第二次', async () => {
      const calendar = await one(
        "insert into billing_calendars (org_id, name) values ($1, '衝刺制')",
        [ctx.orgId],
      );
      const sprint = await one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, '衝刺', '2026-07-01', '2026-10-31')`,
        [ctx.orgId, calendar],
      );
      const other = await one(
        `insert into fee_templates (org_id, calendar_id, name, billing_mode, amount)
         values ($1, $2, '衝刺', 'period', 12300)`,
        [ctx.orgId, calendar],
      );
      const e = await enroll('period');
      await bill([{ amount: 21200, enrollment: e, term: fx.term }]);
      expect((await change(e, draft('period', { feeTemplateId: other }))).body.plan.from).toBe(
        '2026-09-01',
      );
      at('2026-07-01');
      // 12,300 × 61 天（9/1～10/31）÷ 123 天
      expect(await runs({ billingPeriodId: sprint })).toBe(6100);
    });

    it('只換方案：不動起算日，還沒開的照新金額', async () => {
      const e = await enroll('monthly');
      await bill([{ amount: 3000, enrollment: e, month: '2026-04-01' }]);
      await change(e, draft('monthly', { feeTemplateId: fx.monthlyB }));
      expect((await rowOf(e)).from).toBeNull();
      expect((await preview(e, draft('monthly', { feeTemplateId: fx.pack }))).body.code).toBe(
        'invalid-fee-template',
      );
      expect(await runs({ periodMonth: '2026-04' })).toBe(0);
      expect(await runs({ periodMonth: '2026-05' })).toBe(3600);
    });
  });

  it('權限與範圍：沒有財務管理 403；別校、沒被指派分校 404；PATCH 不收計費', async () => {
    const e = await enroll('monthly');
    const both = async () => [
      (await preview(e, draft('period'))).status,
      (
        await send(`/api/enrollments/${e}/billing`, 'PUT', {
          ...draft('period'),
          expected: { reissue: null, from: null },
        })
      ).status,
    ];
    ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_finance');
    expect(await both()).toEqual([403, 403]);
    // 只有財務管理就夠，不用學生管理
    ctx.permissions = ['manage_finance'];
    for (const scope of [['00000000-0000-4000-8000-0000000000ff'], []]) {
      ctx.campusScope = scope;
      expect(await both()).toEqual([404, 404]);
    }
    ctx.campusScope = [fx.campus];
    expect(await both()).toEqual([200, 200]);
    ctx.permissions = ['manage_students'];
    expect((await send(`/api/enrollments/${e}`, 'PATCH', { billingMode: 'monthly' })).status).toBe(
      400,
    );
    expect((await rowOf(e)).mode).toBe('period');
  });

  describe('改過計費方式之後退班（#3300）', () => {
    const quote = async (id: string, lastDay: string) => {
      const r = await send(`/api/enrollments/${id}/withdrawal?lastDay=${lastDay}`, 'GET');
      expect(r.status).toBe(200);
      return r.body.data as { open: any[]; refundable: any[] };
    };
    /** 買 10 堂 5,000、上了 3 堂 */
    const packed = async () => {
      const e = await enroll('session_pack');
      const paper = await bill([{ type: 'session_pack', amount: 5000, enrollment: e }]);
      await pack(e, 10, paper.items[0]);
      await attend('2026-04-01', '2026-04-08', '2026-04-13');
      return { e, invoice: paper.id };
    };

    it('新方式的學費從起算日折，不從報名日；改之前開的那張照報名日', async () => {
      const e = await enroll('monthly');
      const april = await bill([{ amount: 3000, enrollment: e, month: '2026-04-01' }]);
      expect((await change(e, draft('period'))).body.plan.from).toBe('2026-05-01');
      // 5/1～8/31 共 123 天
      const term = await bill([{ amount: 12300, enrollment: e, term: fx.term }]);
      at('2026-05-16');
      const { open: bills } = await quote(e, '2026-05-16');
      expect(bills.find((i) => i.id === term.id)).toMatchObject({
        usage: { used: 16, total: 123, unit: 'day' },
        usedAmount: 1600,
      });
      expect(bills.find((i) => i.id === april.id)).toMatchObject({
        usage: { used: 30, total: 30, unit: 'day' },
        usedAmount: 3000,
      });
    });

    it('堂數改月繳：收掉以前退的照堂數折；收掉以後不再折、也不提醒退', async () => {
      const { e, invoice } = await packed();
      expect((await change(e, draft('monthly'))).body.plan.from).toBe('2026-05-01');
      at('2026-04-20');
      expect((await quote(e, '2026-04-20')).open).toMatchObject([
        { usage: { used: 3, total: 10, unit: 'session' }, usedAmount: 1500 },
      ]);
      at('2026-05-16');
      expect((await quote(e, '2026-05-16')).open).toMatchObject([{ usedAmount: 5000 }]);
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
         values ($1, $2, 'payment', 5000, '2026-04-02', 'cash', $3)`,
        [ctx.orgId, invoice, ctx.userId],
      );
      expect(await quote(e, '2026-05-16')).toMatchObject({ open: [], refundable: [] });
    });

    it('改月繳還沒開過帳又改回堂數：以前抵過的堂不再扣，退班只算新的那包', async () => {
      const { e } = await packed();
      await change(e, draft('monthly'));
      at('2026-05-20');
      expect((await preview(e, draft('period'))).body.data.from).toBe('2026-05-01');
      expect((await change(e, draft('session_pack'))).body.plan.from).toBe('2026-05-01');
      const second = await bill([{ type: 'session_pack', amount: 5000, enrollment: e }]);
      await pack(e, 10, second.items[0]);
      await attend('2026-05-21', '2026-05-25');
      at('2026-05-26');
      expect(await balance(e)).toMatchObject({ purchased: 10, deducted: 2, remaining: 8 });
      const { open: bills } = await quote(e, '2026-05-26');
      expect(bills.find((i) => i.id === second.id)).toMatchObject({
        usage: { used: 2, total: 10, unit: 'session' },
        usedAmount: 1000,
      });
    });

    /** 4 月月繳上了 2 堂，5 月起堂數制買 10 堂 5,000、上 1 堂 */
    const monthlyThenPack = async () => {
      const e = await enroll('monthly');
      await bill([{ amount: 3000, enrollment: e, month: '2026-04-01' }]);
      await attend('2026-04-07', '2026-04-14');
      expect((await change(e, draft('session_pack'))).body.plan.from).toBe('2026-05-01');
      const paper = await bill([{ type: 'session_pack', amount: 5000, enrollment: e }]);
      await pack(e, 10, paper.items[0]);
      await attend('2026-05-05');
      at('2026-05-06');
      return { e, invoice: paper.id };
    };

    it('又排定改回月繳：到那天以前剩幾堂不變，家長端一樣（#3503）', async () => {
      const { e } = await monthlyThenPack();
      const seen = async () => ({
        staff: (await balance(e)).remaining,
        parent: (await lineOf())['remaining'],
      });
      expect(await seen()).toEqual({ staff: 9, parent: 9 });
      expect((await change(e, draft('monthly'))).body.plan).toMatchObject({
        from: '2026-06-01',
        sessionsLeft: 9,
      });
      expect(await seen()).toEqual({ staff: 9, parent: 9 });
      // 改回來就是沒改過
      expect((await change(e, draft('session_pack'))).body.plan.from).toBe('2026-05-01');
      expect(await seen()).toEqual({ staff: 9, parent: 9 });
    });

    it('又排定改回月繳，這時退班：堂數包只收這包用掉的（#3503）', async () => {
      const { e, invoice } = await monthlyThenPack();
      await change(e, draft('monthly'));
      const { open: bills } = await quote(e, '2026-05-06');
      expect(bills.find((i) => i.id === invoice)).toMatchObject({
        usage: { used: 1, total: 10, unit: 'session' },
        usedAmount: 500,
      });
    });

    it('換過一輪、退班日填在舊包還在用的那段：舊包照用掉的算（#3503）', async () => {
      const { e, invoice } = await packed();
      await change(e, draft('monthly'));
      at('2026-05-20');
      expect((await change(e, draft('session_pack'))).body.plan.from).toBe('2026-05-01');
      await pack(e, 10);
      const { open: bills } = await quote(e, '2026-04-28');
      expect(bills.find((i) => i.id === invoice)).toMatchObject({
        usage: { used: 3, total: 10, unit: 'session' },
        usedAmount: 1500,
      });
    });

    it('沒開過帳就換了一輪，再排定改走又改回來：第一輪的課不扣新的那包（#3503）', async () => {
      const { e } = await packed();
      await change(e, draft('monthly'));
      at('2026-05-20');
      await change(e, draft('session_pack'));
      await pack(e, 10);
      await attend('2026-05-19');
      await change(e, draft('monthly'));
      await change(e, draft('session_pack'));
      expect(await balance(e)).toMatchObject({ purchased: 10, deducted: 1, remaining: 9 });
    });

    it('收回過的堂數不算剩下的', async () => {
      const { e } = await packed();
      await q('update session_packs set released_count = 4 where enrollment_id = $1', [e]);
      expect((await preview(e, draft('monthly'))).body.data.sessionsLeft).toBe(3);
    });
  });
});
