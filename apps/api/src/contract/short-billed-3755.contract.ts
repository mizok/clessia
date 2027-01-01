// scope-contract: PUT /api/enrollments/:id/scheduled-withdrawal
// scope-contract: DELETE /api/enrollments/:id/scheduled-withdrawal
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { monthRunNote } from '../lib/billing-run-note';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * 取消預定退班、或把退班日往後改：預定期間開的帳單少收了，通知帳單那間分校的財務（#3755）。
 * 定案：issue #3755 issuecomment-8268358012。走真的路由與 PostgREST。
 *
 * 時鐘撥到 2026 年，但資料庫寫的時間是它自己的，所以每一步做完都補成那天（`stamp`）。
 * 班每週一、四上課：1 月 9 堂（1/1、5、8、12、15、19、22、26、29）、2 月 8 堂（2/2、5、9、12、16、19、23、26）。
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
  brokenNotify: false,
  /** 家長端：看哪個孩子 */
  child: null as string | null,
  permissions: [...PERMISSIONS] as string[],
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
      if (ctx.brokenNotify) {
        const from = supabase.from.bind(supabase);
        // 查收件人那一步壞掉
        supabase.from = ((table: string) =>
          from(table === 'user_roles' ? 'no_such_table' : table)) as never;
      }
      const pg = {
        query: pool!.query.bind(pool),
        connect: pool!.connect.bind(pool),
        end: async () => {},
      };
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
        createChildDb(supabase as never, ctx.child ? [ctx.child] : null, ctx.orgId, pg as never),
      );
      set('campusScope', null);
      set('auth', { pool: pg });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const at = (day: string) => `${day}T04:00:00Z`;
const on = (day: string) => vi.setSystemTime(new Date(at(day)));

run('預定退班取消或往後改，之前少收的學費（#3755）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const auth = createAuth(
    {
      DATABASE_URL: DB ?? '',
      BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
      BETTER_AUTH_URL: 'http://localhost:8787',
      WEB_URL: 'http://localhost:4200',
      ALLOWED_ORIGINS: '',
      LINE_CLIENT_ID: '',
      LINE_CLIENT_SECRET: '',
    } as never,
    () => undefined,
  );
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const fx = { campus: '', other: '', course: '', klass: '' };
  const who: Record<string, string> = {};
  const users: string[] = [];

  const wipe = async (tables: readonly string[]) => {
    const db = await pool!.connect();
    try {
      await db.query('begin');
      await db.query("set local session_replication_role = 'replica'");
      await db.query(
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        [ctx.orgId],
      );
      for (const table of tables) {
        await db.query(`delete from ${table} where org_id = $1`, [ctx.orgId]);
      }
      await db.query('commit');
    } finally {
      db.release();
    }
  };
  const PER_TEST = [
    'notifications',
    'session_waivers',
    'refund_actions',
    'payment_records',
    'invoices',
    'meal_records',
    'attendance_records',
    'schedule_changes',
    'sessions',
    'events',
    'enrollment_end_snapshots',
    'class_end_runs',
    'enrollment_withdrawal_plans',
    'enrollment_pauses',
    'enrollments',
    'students',
    'classes',
    'fee_templates',
    'billing_periods',
    'billing_calendars',
    'audit_logs',
  ];

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3755 契約：預定退班少收')",
      [],
    );
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
    for (const [name, permission, campus] of [
      ['財務', 'manage_finance', fx.campus],
      ['課務', 'manage_courses', fx.campus],
      ['分校財務', 'manage_finance', fx.other],
    ] as const) {
      const { user } = (await auth.api.createUser({
        body: { email: `c3755-${randomUUID()}@example.com`, name },
      })) as { user: { id: string } };
      users.push(user.id);
      who[user.id] = name;
      await q("insert into user_roles (user_id, role, permissions) values ($1, 'admin', $2)", [
        user.id,
        JSON.stringify([permission]),
      ]);
      const staff = await one(
        "insert into staff (org_id, user_id, display_name, status) values ($1, $2, $3, 'active')",
        [ctx.orgId, user.id, name],
      );
      await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [staff, campus]);
    }
    const subject = await one("insert into subjects (org_id, name) values ($1, '英文')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '英文', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    app = (await import('../index')).default as never;
    vi.useFakeTimers({ toFake: ['Date'] });
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    if (ctx.orgId) {
      await wipe(PER_TEST);
      await q(
        'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
        [ctx.orgId],
      );
      for (const table of ['staff', 'courses', 'subjects', 'campuses']) {
        await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
      }
      await q('delete from organizations where id = $1', [ctx.orgId]);
    }
    if (users.length > 0) await q('delete from user_roles where user_id = any($1)', [users]);
    for (const id of users) await (await auth.$context).internalAdapter.deleteUser(id);
  }, 120_000);

  // ── 造資料 ──────────────────────────────────────────────
  type Basis = 'days' | 'sessions';
  const JAN = ['01', '05', '08', '12', '15', '19', '22', '26', '29'].map((d) => `2026-01-${d}`);
  const FEB = ['02', '05', '09', '12', '16', '19', '23', '26'].map((d) => `2026-02-${d}`);
  const klass = async (
    basis: Basis = 'days',
    days: readonly string[] = [...JAN, ...FEB],
    ends: string | null = null,
  ) => {
    await q('update organizations set proration_basis = $2 where id = $1', [ctx.orgId, basis]);
    fx.klass = await one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date, sessions_through)
       values ($1, $2, $3, '國三英文', '2025-09-01', $4, '2026-06-30')`,
      [ctx.orgId, fx.campus, fx.course, ends],
    );
    for (const day of days) {
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '18:00', '20:00', 'scheduled', 'unassigned')`,
        [ctx.orgId, fx.klass, day],
      );
    }
  };
  const enroll = async (
    name: string,
    over: { fee?: number; mode?: string; template?: string; from?: string } = {},
  ) => {
    const student = await one("insert into students (org_id, name, grade) values ($1, $2, 'J3')", [
      ctx.orgId,
      name,
    ]);
    return one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, fee_template_id,
         effective_from, created_at)
       values ($1, $2, $3, 'active', $4, $5, $6, $7, '2025-12-20T04:00:00Z')`,
      [
        ctx.orgId,
        fx.klass,
        student,
        over.mode ?? 'monthly',
        over.fee ?? 3100,
        over.template ?? null,
        over.from ?? '2025-12-20',
      ],
    );
  };
  /** 資料庫自己寫的時間（2026-07 以後的）都撥到那天 */
  const stamp = async (day: string) => {
    const late = "> '2026-07-01'";
    for (const [table, column] of [
      ['invoices', 'created_at'],
      ['enrollment_withdrawal_plans', 'created_at'],
      ['enrollment_withdrawal_plans', 'ended_at'],
      ['class_end_runs', 'created_at'],
      // 收班取消的課靠這個時間認是哪一次
      ['schedule_changes', 'created_at'],
      ['class_end_runs', 'reopened_at'],
      ['enrollment_end_snapshots', 'created_at'],
      ['enrollment_pauses', 'started_at'],
    ]) {
      await q(`update ${table} set ${column} = $2 where org_id = $1 and ${column} ${late}`, [
        ctx.orgId,
        at(day),
      ]);
    }
    for (const column of ['priced_at', 'created_at']) {
      await q(
        `update invoice_items set ${column} = $2 where ${column} ${late}
            and invoice_id in (select id from invoices where org_id = $1)`,
        [ctx.orgId, at(day)],
      );
    }
  };
  const bill = async (day: string, over: Record<string, string> = { periodMonth: '2026-01' }) => {
    on(day);
    const res = await send('POST', '/api/billing-runs', over);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    await stamp(day);
  };
  const path = (id: string) => `/api/enrollments/${id}/scheduled-withdrawal`;
  /** 畫面上那句另外對：`hints` 是最近一次存檔回的 */
  let hints: string[] = [];
  const seen = (rows: { hint: string }[]) => {
    hints = rows.map((row) => row.hint);
    return rows.map(({ hint: _, ...row }) => row);
  };
  let titles: string[] = [];

  const plan = async (day: string, id: string, lastDay: string) => {
    on(day);
    const res = await send('PUT', path(id), { lastDay, reason: '搬家' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await stamp(day);
    return seen(res.body['data'].shortBilled);
  };
  const cancel = async (day: string, id: string) => {
    on(day);
    const res = await send('DELETE', path(id));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await stamp(day);
    return seen(res.body['data'].shortBilled);
  };
  const tuition = async (id: string) =>
    q<{ invoice: string; item: string; amount: number }>(
      `select i.id as invoice, ii.id as item, ii.amount::int as amount
         from invoice_items ii join invoices i on i.id = ii.invoice_id and i.voided_at is null
        where ii.enrollment_id = $1 and ii.type = 'tuition' order by ii.period_month`,
      [id],
    );
  const paidFor = async (id: string) => (await tuition(id)).map((t) => t.amount);
  /** 收到的通知；讀完清掉，下一步只看新的 */
  const notes = async () => {
    const rows = await q<{
      user_id: string;
      payload: { title: string; body: string; url: string };
    }>(
      `select user_id, payload from notifications
        where org_id = $1 and kind::text = 'waived_session_attended' order by payload->>'body'`,
      [ctx.orgId],
    );
    titles = rows.map((n) => n.payload.title);
    await q('delete from notifications where org_id = $1', [ctx.orgId]);
    return rows.map((n) => [who[n.user_id] ?? '別人', n.payload.body, n.payload.url]);
  };
  const texts = async () => (await notes()).map((n) => n[1]);
  const LOOK = '請您看看要不要補收。';
  const JAN_SHORT = `甲不退班了，會繼續上課。之前開的 1 月學費只算到 1/15，後面的課還沒有收錢。${LOOK}`;
  const FEB_MISSED =
    '甲不退班了，會繼續上課。2 月的帳單沒有開到甲，因為開帳單的時候，甲預定 1/31 退班。請您到「開帳」選 2 月，幫本校再開一次，已經開過的人不會重複。';

  beforeEach(async () => {
    ctx.brokenNotify = false;
    ctx.permissions = [...PERMISSIONS];
    await wipe(PER_TEST);
  });

  /** 1/6 收班、結束日 1/10；`billed` 給了就在 1/7 開帳；1/8 恢復到 6/30、課全排回 */
  const closedAndBack = async (id: string, billed?: Record<string, string>) => {
    on('2026-01-06');
    expect(
      await send('POST', `/api/classes/${fx.klass}/end`, { endDate: '2026-01-10' }),
    ).toMatchObject({ status: 200 });
    await stamp('2026-01-06');
    if (billed) await bill('2026-01-07', billed);
    on('2026-01-08');
    const stopped = await q<{ id: string }>(
      "select id from sessions where class_id = $1 and status = 'cancelled'",
      [fx.klass],
    );
    expect(
      await send('POST', `/api/classes/${fx.klass}/reopen`, {
        endDate: '2026-06-30',
        enrollmentIds: [id],
        sessionIds: stopped.map((s) => s.id),
        notifyParents: false,
      }),
    ).toMatchObject({ status: 200 });
    await stamp('2026-01-08');
  };

  describe.each([
    ['days', 1500],
    ['sessions', 1722],
  ] as const)('帳單只算到一半（%s）', (basis, half) => {
    /** 1/3 預定上到 1/15，1/5 開 1 月 */
    const halfBilled = async () => {
      await klass(basis);
      const id = await enroll('甲');
      await plan('2026-01-03', id, '2026-01-15');
      await bill('2026-01-05');
      expect(await paidFor(id)).toEqual([half]);
      return id;
    };

    it('取消：通知那間分校的財務，連到那張帳單；別間分校、沒有財務管理的收不到', async () => {
      const id = await halfBilled();
      const [t] = await tuition(id);
      expect(await cancel('2026-01-08', id)).toEqual([
        { periodLabel: '1 月', billedTo: '2026-01-15' },
      ]);
      expect(hints).toEqual(['1 月學費只算到 1/15，後面的課還沒有收錢。請到帳單看看要不要補收。']);
      expect(await notes()).toEqual([['財務', JAN_SHORT, `/admin/payments?invoice=${t!.invoice}`]]);
      expect(titles).toEqual(['甲的 1 月學費只算到 1/15']);
      expect(await paidFor(id)).toEqual([half]);
    });

    it('往後改到 1/25：講 1/16 到 1/25；再取消只講 1/26 以後', async () => {
      const id = await halfBilled();
      expect(await plan('2026-01-06', id, '2026-01-25')).toEqual([
        { periodLabel: '1 月', billedTo: '2026-01-15' },
      ]);
      expect(await texts()).toEqual([
        `甲改成上到 1/25。之前開的 1 月學費只算到 1/15，1/16 到 1/25 的課還沒有收錢。${LOOK}`,
      ]);
      await cancel('2026-01-08', id);
      expect(await texts()).toEqual([
        `甲不退班了，會繼續上課。之前開的 1 月學費，沒有算到 1/26 以後的課。${LOOK}`,
      ]);
      expect(titles).toEqual(['甲的 1 月學費沒有算到 1/26 以後']);
      expect(hints).toEqual(['1 月學費，沒有算到 1/26 以後的課。請到帳單看看要不要補收。']);
    });

    it('往前改不發；1/20 開帳、改 1/10、再取消：寫只算到 1/20', async () => {
      await klass(basis);
      const id = await enroll('甲');
      await plan('2026-01-03', id, '2026-01-20');
      await bill('2026-01-04');
      expect(await plan('2026-01-05', id, '2026-01-10')).toEqual([]);
      expect(await texts()).toEqual([]);
      await cancel('2026-01-08', id);
      expect(await texts()).toEqual([JAN_SHORT.replace('1/15', '1/20')]);
    });

    it('往前改又往後改，沒超過帳單算到的那天：不發', async () => {
      const id = await halfBilled();
      await plan('2026-01-06', id, '2026-01-10');
      expect(await plan('2026-01-07', id, '2026-01-15')).toEqual([]);
      expect(await texts()).toEqual([]);
    });

    it('取消後又預定、又取消，中間沒開新帳：不再發', async () => {
      const id = await halfBilled();
      await cancel('2026-01-06', id);
      expect(await texts()).toHaveLength(1);
      await plan('2026-01-07', id, '2026-01-12');
      expect(await cancel('2026-01-08', id)).toEqual([]);
      expect(await texts()).toEqual([]);
    });

    it('作廢重開（重開只看待繳費的，這裡直接改成那個樣子）：照第一張開帳那天看；已改成全額的不發', async () => {
      for (const amount of [half, 3100]) {
        await wipe(PER_TEST);
        const id = await halfBilled();
        await plan('2026-01-06', id, '2026-01-25');
        await notes();
        const [t] = await tuition(id);
        await q('update invoices set created_at = $2 where id = $1', [
          t!.invoice,
          at('2026-01-07'),
        ]);
        await q('update invoice_items set priced_at = $2, amount = $3 where id = $1', [
          t!.item,
          at('2026-01-05'),
          amount,
        ]);
        expect(await cancel('2026-01-08', id)).toEqual(
          amount === half ? [{ periodLabel: '1 月', billedTo: '2026-01-15' }] : [],
        );
      }
    });

    it('開帳以後另外收過錢：多一句', async () => {
      const id = await halfBilled();
      on('2026-01-06');
      const [{ student }] = (await q<{ student: string }>(
        'select student_id as student from enrollments where id = $1',
        [id],
      )) as [{ student: string }];
      expect(
        await send('POST', '/api/invoices', {
          studentId: student,
          items: [{ type: 'adjustment', amount: 1600 }],
        }),
      ).toMatchObject({ status: 201 });
      await stamp('2026-01-06');
      await cancel('2026-01-08', id);
      expect(await texts()).toEqual([
        `${JAN_SHORT}開帳單以後，另外收過錢。請先看看是不是就是這一段的課。`,
      ]);
    });

    it('談定 0 元、堂數制、開帳時沒有預定：不發', async () => {
      await klass(basis);
      const free = await enroll('甲', { fee: 0 });
      const pack = await enroll('乙', { mode: 'session_pack' });
      const later = await enroll('丙');
      for (const id of [free, pack]) await plan('2026-01-03', id, '2026-01-15');
      await bill('2026-01-05');
      await plan('2026-01-06', later, '2026-01-15');
      for (const id of [free, pack, later]) expect(await cancel('2026-01-08', id)).toEqual([]);
      expect(await texts()).toEqual([]);
    });

    it('預定因為收班關掉、恢復又接回來：不算曾經沒有預定，取消照發，從 1/16 講起', async () => {
      const id = await halfBilled();
      await closedAndBack(id);
      await notes();
      await cancel('2026-01-09', id);
      expect(await texts()).toEqual([JAN_SHORT.replace('後面的課', '1/16 到 1/31 的課')]);
    });

    it('1/15 改 1/25 發過，收班、恢復，再取消：只講 1/26 以後', async () => {
      await klass(basis);
      const id = await enroll('甲');
      await plan('2026-01-03', id, '2026-01-15');
      await bill('2026-01-04');
      await plan('2026-01-05', id, '2026-01-25');
      await closedAndBack(id);
      await notes();
      await cancel('2026-01-09', id);
      expect(await texts()).toEqual([
        `甲不退班了，會繼續上課。之前開的 1 月學費，沒有算到 1/26 到 1/31 的課。${LOOK}`,
      ]);
      expect(titles.at(-1)).toBe('甲的 1 月學費沒有算到 1/26 到 1/31');
    });

    // #3757 做好後恢復通知會講到 1/15，這則改成從 1/16 講起
    it('班停著時開帳，恢復後取消：恢復通知不講提早離開的人，從 1/11 講起；先改 1/20 再取消只講 1/21 以後', async () => {
      await klass(basis);
      const id = await enroll('甲');
      await plan('2026-01-03', id, '2026-01-15');
      await closedAndBack(id, { periodMonth: '2026-01' });
      expect(await texts()).toEqual([]);
      // 往前改不發
      expect(await plan('2026-01-09', id, '2026-01-13')).toEqual([]);
      expect(await plan('2026-01-10', id, '2026-01-20')).toEqual([
        { periodLabel: '1 月', billedTo: '2026-01-10' },
      ]);
      expect(await texts()).toEqual([
        `甲改成上到 1/20。之前開的 1 月學費只算到 1/10，1/11 到 1/20 的課還沒有收錢。${LOOK}`,
      ]);
      await cancel('2026-01-11', id);
      expect(await texts()).toEqual([
        `甲不退班了，會繼續上課。之前開的 1 月學費，沒有算到 1/21 到 1/31 的課。${LOOK}`,
      ]);
    });

    // #3757 做好後恢復通知會講到 1/15，這則改成從 1/16 講起
    it('班停著時開帳，恢復後直接取消：從 1/11 講到月底', async () => {
      await klass(basis);
      const id = await enroll('甲');
      await plan('2026-01-03', id, '2026-01-15');
      await closedAndBack(id, { periodMonth: '2026-01' });
      await cancel('2026-01-09', id);
      expect(await texts()).toEqual([
        `甲不退班了，會繼續上課。之前開的 1 月學費只算到 1/10，1/11 到 1/31 的課還沒有收錢。${LOOK}`,
      ]);
    });

    it('班停著時開帳、預定日等於或晚於月底：恢復通知講過他，取消不重講', async () => {
      for (const lastDay of ['2026-01-31', '2026-02-10']) {
        await wipe(PER_TEST);
        await klass(basis);
        const id = await enroll('甲');
        await plan('2026-01-03', id, lastDay);
        await closedAndBack(id, { periodMonth: '2026-01' });
        expect(await texts(), lastDay).not.toEqual([]);
        expect(await cancel('2026-01-09', id), lastDay).toEqual([]);
        expect(await texts(), lastDay).toEqual([]);
      }
    });

    it('班 1/20 結束：寫到那天', async () => {
      await klass(basis, JAN, '2026-01-20');
      const id = await enroll('甲');
      await plan('2026-01-03', id, '2026-01-15');
      await bill('2026-01-05');
      await cancel('2026-01-08', id);
      expect(await texts()).toEqual([JAN_SHORT.replace('後面的課', '1/16 到 1/20 的課')]);
    });

    // 討論席 1/1：前面那段已經通知過的，停權那則從還沒講的那天寫起，財務才不會收兩次
    it('停權中，先改過一次日期、那次已經通知過：再取消從 1/21 寫起，通知與畫面同一句', async () => {
      const id = await halfBilled();
      await plan('2026-01-06', id, '2026-01-20');
      await notes();
      await q("update enrollments set status = 'suspended' where id = $1", [id]);
      await cancel('2026-01-08', id);
      expect(hints).toEqual([
        '1 月學費，沒有算到 1/21 以後的課。等甲回來上課，請您再看看要不要補收。',
      ]);
      expect(await texts()).toEqual([
        '甲不退班了，不過現在停權中。之前開的 1 月學費，沒有算到 1/21 以後的課。等甲回來上課，請您再看看要不要補收。',
      ]);
      expect(titles.at(-1)).toBe('甲的 1 月學費沒有算到 1/21 以後');
    });

    it('停權中，前面沒有通知過、只算到一半：照舊寫只算到 1/15', async () => {
      const id = await halfBilled();
      on('2026-01-06');
      await q(
        "update enrollments set status = 'suspended', status_changed_at = '2026-01-06' where id = $1",
        [id],
      );
      await stamp('2026-01-06');
      await cancel('2026-01-08', id);
      expect(hints).toEqual(['1 月學費只算到 1/15。等甲回來上課，請您再看看要不要補收。']);
      expect(await texts()).toEqual([
        '甲不退班了，不過現在停權中。之前開的 1 月學費只算到 1/15。等甲回來上課，請您再看看要不要補收。',
      ]);
    });
  });

  it('按堂、1/15 以後本來就沒課：不發，帳單明細也不寫', async () => {
    await klass('sessions', [...JAN.slice(0, 5), ...FEB]);
    const id = await enroll('甲');
    await plan('2026-01-03', id, '2026-01-15');
    await bill('2026-01-05');
    expect(await cancel('2026-01-08', id)).toEqual([]);
    expect(await texts()).toEqual([]);
    const [t] = await tuition(id);
    const { body } = await send('GET', `/api/invoices/${t!.invoice}`);
    expect(body['data'].shortBilled).toEqual([]);
  });

  describe('按堂、後面的課停課了', () => {
    const DAYS = ['2026-01-06', '2026-01-13', '2026-01-20', '2026-01-27'];
    const stop = (...days: string[]) =>
      q<{ id: string }>(
        `update sessions set status = 'cancelled' where class_id = $1 and session_date = any($2::date[]) returning id`,
        [fx.klass, days],
      );
    /** 甲預定 1/15、開了 1 月 */
    const billed = async (basis: Basis, fee: number, days = DAYS, half = 1500) => {
      await klass(basis, days);
      const id = await enroll('甲', { fee });
      await plan('2026-01-03', id, '2026-01-15');
      await bill('2026-01-05');
      expect(await paidFor(id)).toEqual([half]);
      return id;
    };
    /** 五堂，1/22、1/29 也有課 */
    const FIVE = ['2026-01-06', '2026-01-13', '2026-01-20', '2026-01-22', '2026-01-29'];
    const BACK = '甲不退班了，會繼續上課。之前開的';
    const ONE = '其中 1/20 的課目前停課，還沒有排補課。';
    const ALL = '1/20、1/27 的課也還沒有收錢，這兩堂目前停課，還沒有排補課。';
    const AGAIN = '補收以後如果一直沒有補課，「停課沒補課」會再問您要不要退。';

    it('兩堂都停：照發、列出日期；補收以後「停課沒補課」兩堂都問', async () => {
      const id = await billed('sessions', 3000);
      await stop('2026-01-20', '2026-01-27');
      await cancel('2026-01-08', id);
      expect(hints).toEqual([`1 月學費只算到 1/15。${ALL}請到帳單看看要不要補收。${AGAIN}`]);
      expect(await texts()).toEqual([`${BACK} 1 月學費只算到 1/15。${ALL}${LOOK}${AGAIN}`]);
      const [kid] = await q<{ student_id: string }>(
        'select student_id from enrollments where id = $1',
        [id],
      );
      on('2026-01-09');
      const extra = await send('POST', '/api/invoices', {
        studentId: kid!.student_id,
        items: [{ type: 'adjustment', amount: 1500 }],
      });
      expect(extra.status, JSON.stringify(extra.body)).toBe(201);
      await stamp('2026-01-09');
      on('2026-01-28');
      const { body } = await send('GET', '/api/cancelled-unmade');
      expect(
        body['data'].map((r: Record<string, unknown>) => [r['date'], r['studentName']]),
      ).toEqual([
        ['2026-01-20', '甲'],
        ['2026-01-27', '甲'],
      ]);
    });

    it('第二次只差最後一堂、也停了：講這堂', async () => {
      const id = await billed('sessions', 3000);
      await plan('2026-01-06', id, '2026-01-25');
      await texts();
      await stop('2026-01-27');
      await cancel('2026-01-08', id);
      expect(await texts()).toEqual([
        `${BACK} 1 月學費，沒有算到 1/27 的課，這堂目前停課，還沒有排補課。${LOOK}${AGAIN}`,
      ]);
    });

    it('只停 1/20：多講那一堂', async () => {
      const id = await billed('sessions', 3000);
      await stop('2026-01-20');
      await cancel('2026-01-08', id);
      expect(hints).toEqual([
        `1 月學費只算到 1/15，後面的課還沒有收錢。${ONE}請到帳單看看要不要補收。`,
      ]);
      expect(await texts()).toEqual([
        `${BACK} 1 月學費只算到 1/15，後面的課還沒有收錢。${ONE}${LOOK}`,
      ]);
    });

    it.each([
      ['名單有甲：不寫', true],
      ['名單沒有甲：當還沒補', false],
    ])('1/20 停課、排了補課，%s', async (_, listed) => {
      const id = await billed('sessions', 3000);
      const [off] = await stop('2026-01-20');
      const other = await enroll('乙');
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status,
           makeup_for_session_id, attendee_ids)
         select $1, $2, '2026-01-23', '18:00', '20:00', 'scheduled', 'unassigned', $3, array[student_id]
           from enrollments where id = $4`,
        [ctx.orgId, fx.klass, off!.id, listed ? id : other],
      );
      await cancel('2026-01-08', id);
      expect(await texts()).toEqual([
        `${BACK} 1 月學費只算到 1/15，後面的課還沒有收錢。${listed ? '' : ONE}${LOOK}`,
      ]);
    });

    it('按天：照原本的字', async () => {
      const id = await billed('days', 3100);
      await stop('2026-01-20', '2026-01-27');
      await cancel('2026-01-08', id);
      expect(await texts()).toEqual([`${BACK} 1 月學費只算到 1/15，後面的課還沒有收錢。${LOOK}`]);
    });

    it('往後改、仍然提早走：中間只有停掉的那堂就不發；還有別堂的，寫停掉的不用算', async () => {
      const id = await billed('sessions', 3000);
      await stop('2026-01-20');
      expect(await plan('2026-01-06', id, '2026-01-22')).toEqual([]);
      expect(await texts()).toEqual([]);
      await cancel('2026-01-07', id);
      await wipe(PER_TEST);
      const again = await billed('sessions', 3000);
      await stop('2026-01-20');
      await plan('2026-01-06', again, '2026-01-28');
      expect(await texts()).toEqual([
        `甲改成上到 1/28。之前開的 1 月學費只算到 1/15，1/16 到 1/28 的課還沒有收錢。其中 1/20 的課停課了，不用算進去。${LOOK}`,
      ]);
    });

    const FIX = '之前的通知寫這堂不用算進去，現在要算了。';
    /** 停課、恢復走真的路由：什麼時候停的要對。通知清掉，只看改日期發的 */
    const lessonRoute = async (day: string, lesson: string, action: 'cancel' | 'uncancel') => {
      on(day);
      const [row] = await q<{ id: string }>(
        'select id from sessions where class_id = $1 and session_date = $2',
        [fx.klass, lesson],
      );
      const res =
        action === 'cancel'
          ? await send('POST', `/api/sessions/${row!.id}/cancel`, {})
          : await send('PATCH', '/api/sessions/batch-uncancel', {
              sessionIds: [row!.id],
              dryRun: false,
            });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      await stamp(day);
      await q('delete from notifications where org_id = $1', [ctx.orgId]);
      return row!.id;
    };
    /** 1/20 停課 → 往後改到 1/28，那則說 1/20 不用算 */
    const toldNotOwed = async (...args: Parameters<typeof billed>) => {
      const id = await billed(...args);
      const lesson = await lessonRoute('2026-01-06', '2026-01-20', 'cancel');
      await plan('2026-01-07', id, '2026-01-28');
      expect(await texts()).toEqual([
        expect.stringContaining('其中 1/20 的課停課了，不用算進去。'),
      ]);
      return { id, lesson };
    };

    it('往後改那次沒發過（中間只有停掉的那堂），再取消：從 1/16 講起，沒有更正', async () => {
      const id = await billed('sessions', 3000);
      await lessonRoute('2026-01-06', '2026-01-20', 'cancel');
      expect(await plan('2026-01-07', id, '2026-01-22')).toEqual([]);
      expect(await cancel('2026-01-08', id)).toHaveLength(1);
      expect(await texts()).toEqual([
        `${BACK} 1 月學費只算到 1/15，後面的課還沒有收錢。${ONE}${LOOK}`,
      ]);
    });

    it('開帳後 1/13 停課，改到 1/22 的金額剛好跟帳單一樣：照樣講 1/20；取消只講後面的', async () => {
      const id = await billed('sessions', 3000);
      await lessonRoute('2026-01-06', '2026-01-13', 'cancel');
      await plan('2026-01-07', id, '2026-01-22');
      expect(await texts()).toEqual([
        `甲改成上到 1/22。之前開的 1 月學費只算到 1/15，1/16 到 1/22 的課還沒有收錢。${LOOK}`,
      ]);
      await cancel('2026-01-08', id);
      expect(await texts()).toEqual([`${BACK} 1 月學費，沒有算到 1/23 以後的課。${LOOK}`]);
    });

    it.each([
      ['同一天先開帳、後停課（收過了）：不再講', '2026-01-05', 1500],
      ['開帳以前就停（沒收過）：寫出 1/13，沒有更正那句', '2026-01-04', 750],
    ])('1/13 %s；改到 1/28 以後才排在 1/21 補，再取消', async (_, stopped, half) => {
      await klass('sessions', DAYS);
      const id = await enroll('甲', { fee: 3000 });
      await plan('2026-01-03', id, '2026-01-15');
      const stop13 = () => lessonRoute(stopped, '2026-01-13', 'cancel');
      const before = half === 750 ? await stop13() : null;
      await bill('2026-01-05');
      expect(await paidFor(id)).toEqual([half]);
      const lesson = before ?? (await stop13());
      if (!before) {
        await q('update schedule_changes set created_at = $2 where org_id = $1', [
          ctx.orgId,
          '2026-01-05T06:00:00Z',
        ]);
      }
      await plan('2026-01-07', id, '2026-01-28');
      await texts();
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status,
           makeup_for_session_id, attendee_ids, created_at)
         select $1, $2, '2026-01-21', '18:00', '20:00', 'scheduled', 'unassigned', $3, array[student_id], $5
           from enrollments where id = $4`,
        [ctx.orgId, fx.klass, lesson, id, at('2026-01-08')],
      );
      await cancel('2026-01-09', id);
      expect(await texts()).toEqual(
        half === 750 ? [`${BACK} 1 月學費，沒有算到 1/13 的課。${LOOK}`] : [],
      );
    });

    it('說過 1/20 不用算，再取消：只補講 1/20、更正前一則；再預定、再取消不重講', async () => {
      const { id } = await toldNotOwed('sessions', 3000);
      expect(await cancel('2026-01-08', id)).toHaveLength(1);
      expect(hints).toEqual([
        `1 月學費，沒有算到 1/20 的課，這堂目前停課，還沒有排補課。${FIX}請到帳單看看要不要補收。${AGAIN}`,
      ]);
      expect(await texts()).toEqual([
        `${BACK} 1 月學費，沒有算到 1/20 的課，這堂目前停課，還沒有排補課。${FIX}${LOOK}${AGAIN}`,
      ]);
      expect(titles).toEqual(['甲的 1 月學費沒有算到 1/20']);
      expect(await plan('2026-01-09', id, '2026-01-16')).toEqual([]);
      expect(await cancel('2026-01-10', id)).toEqual([]);
      expect(await texts()).toEqual([]);
    });

    it.each(['直接取消', '先改早到 1/18 再取消'])(
      '說過 1/20 不用算、後面還有沒講過的（%s）：一起講，講過的 1/22 不重講',
      async (how) => {
        const { id } = await toldNotOwed('sessions', 3000, FIVE, 1200);
        if (how !== '直接取消') expect(await plan('2026-01-08', id, '2026-01-18')).toEqual([]);
        expect(await cancel('2026-01-09', id)).toHaveLength(1);
        expect(await texts()).toEqual([
          `${BACK} 1 月學費，沒有算到 1/20 和 1/29 以後的課。${ONE}之前的通知寫 1/20 不用算進去，現在要算了。${LOOK}`,
        ]);
        expect(titles).toEqual(['甲的 1 月學費沒有算到 1/20 和 1/29 以後']);
      },
    );

    it('說過 1/20 不用算，又往後改、仍然提早走：不更正；取消才講，而且只講一次', async () => {
      const { id } = await toldNotOwed('sessions', 3000, FIVE, 1200);
      await plan('2026-01-08', id, '2026-01-30');
      expect(await texts()).toEqual([
        `甲改成上到 1/30。之前開的 1 月學費，沒有算到 1/29 到 1/30 的課。${LOOK}`,
      ]);
      await cancel('2026-01-09', id);
      expect(await texts()).toEqual([
        `${BACK} 1 月學費，沒有算到 1/20 的課，這堂目前停課，還沒有排補課。${FIX}${LOOK}${AGAIN}`,
      ]);
    });

    it('說過 1/20 不用算，再改到月底：那則就更正，取消時不重講', async () => {
      const { id } = await toldNotOwed('sessions', 3000);
      await plan('2026-01-08', id, '2026-01-31');
      expect(await texts()).toEqual([
        `甲改成上到 1/31。之前開的 1 月學費，沒有算到 1/20 的課，這堂目前停課，還沒有排補課。${FIX}${LOOK}${AGAIN}`,
      ]);
      expect(await cancel('2026-01-09', id)).toEqual([]);
    });

    // #3758 第 3 種做好後，恢復或排補課當下就會通知：這兩則改成不再講 1/20
    it.each(['排了補課、名單有甲', '恢復上課'])(
      '說過 1/20 不用算，之後 1/20 %s，再取消：照樣補講，不寫停課',
      async (how) => {
        const { id, lesson } = await toldNotOwed('sessions', 3000);
        if (how === '恢復上課') await lessonRoute('2026-01-08', '2026-01-20', 'uncancel');
        else {
          await q(
            `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status,
               makeup_for_session_id, attendee_ids, created_at)
             select $1, $2, '2026-01-23', '18:00', '20:00', 'scheduled', 'unassigned', $3, array[student_id], $5
               from enrollments where id = $4`,
            [ctx.orgId, fx.klass, lesson, id, at('2026-01-08')],
          );
        }
        await cancel('2026-01-09', id);
        expect(await texts()).toEqual([`${BACK} 1 月學費，沒有算到 1/20 的課。${FIX}${LOOK}`]);
      },
    );

    // 同上，#3758 第 3 種做好後要改
    it('改到 1/22 那次沒發，1/20 恢復上課，再改到 1/28：從 1/16 講起，沒有更正', async () => {
      const id = await billed('sessions', 3000);
      await lessonRoute('2026-01-06', '2026-01-20', 'cancel');
      expect(await plan('2026-01-07', id, '2026-01-22')).toEqual([]);
      await lessonRoute('2026-01-08', '2026-01-20', 'uncancel');
      await plan('2026-01-09', id, '2026-01-28');
      expect(await texts()).toEqual([
        `甲改成上到 1/28。之前開的 1 月學費只算到 1/15，1/16 到 1/28 的課還沒有收錢。${LOOK}`,
      ]);
    });

    it.each([
      ['先停課、再改日期：補講', '2026-01-07T02:00:00Z', 1],
      ['先改日期、再停課：那則已經講過，不講', '2026-01-07T06:00:00Z', 0],
    ])('同一天%s', async (_, stoppedAt, times) => {
      const id = await billed('sessions', 3000);
      if (times === 1) await lessonRoute('2026-01-07', '2026-01-20', 'cancel');
      else await plan('2026-01-07', id, '2026-01-28');
      if (times === 1) {
        await q('update schedule_changes set created_at = $2 where org_id = $1', [
          ctx.orgId,
          stoppedAt,
        ]);
        await plan('2026-01-07', id, '2026-01-28');
      } else {
        await lessonRoute('2026-01-07', '2026-01-20', 'cancel');
        await q('update schedule_changes set created_at = $2 where org_id = $1', [
          ctx.orgId,
          stoppedAt,
        ]);
      }
      expect(await cancel('2026-01-08', id)).toHaveLength(times);
    });

    it('按天：改過日期、中間有停課，取消時沒有更正', async () => {
      const id = await billed('days', 3100);
      await lessonRoute('2026-01-06', '2026-01-20', 'cancel');
      await plan('2026-01-07', id, '2026-01-28');
      await texts();
      await cancel('2026-01-08', id);
      expect(await texts()).toEqual([`${BACK} 1 月學費，沒有算到 1/29 以後的課。${LOOK}`]);
    });

    it('本來就只上到 1/22、中間只有停掉的那堂：帳單明細不寫只算到 1/15', async () => {
      await klass('sessions', DAYS);
      const id = await enroll('甲', { fee: 3000 });
      await q("update enrollments set effective_to = '2026-01-22' where id = $1", [id]);
      await plan('2026-01-03', id, '2026-01-15');
      await bill('2026-01-05');
      const [t] = await tuition(id);
      const detail = async () =>
        (await send('GET', `/api/invoices/${t!.invoice}`)).body['data'].shortBilled;
      expect(await detail()).toEqual([{ itemId: t!.item, billedTo: '2026-01-15' }]);
      await stop('2026-01-20');
      expect(await detail()).toEqual([]);
    });
  });

  it('按堂、差的只有預定日以前停課那堂，後面本來沒課：不發，明細也不寫', async () => {
    await klass('sessions', ['2026-01-06', '2026-01-13', '2026-01-20', '2026-01-27']);
    await q(
      "update sessions set status = 'cancelled' where class_id = $1 and session_date = '2026-01-13'",
      [fx.klass],
    );
    const id = await enroll('甲', { fee: 3000 });
    await plan('2026-01-03', id, '2026-01-28');
    await bill('2026-01-05');
    expect(await paidFor(id)).toEqual([2250]);
    expect(await cancel('2026-01-08', id)).toEqual([]);
    expect(await texts()).toEqual([]);
    const [t] = await tuition(id);
    const { body } = await send('GET', `/api/invoices/${t!.invoice}`);
    expect(body['data'].shortBilled).toEqual([]);
  });

  describe.each(['days', 'sessions'] as const)('整個月沒有開到（%s）', (basis) => {
    /** 甲 1/20 預定上到 1/31；1/25 開 2 月，只開到乙 */
    const skipped = async () => {
      await klass(basis);
      const id = await enroll('甲');
      const other = await enroll('乙');
      await bill('2026-01-02');
      await plan('2026-01-20', id, '2026-01-31');
      await bill('2026-01-25', { periodMonth: '2026-02' });
      expect(await paidFor(id)).toEqual([3100]);
      expect(await paidFor(other)).toEqual([3100, 3100]);
      return { id, other };
    };

    it('取消：叫財務再開一次；再開只多甲一張', async () => {
      const { id, other } = await skipped();
      expect(await cancel('2026-01-28', id)).toEqual([{ periodLabel: '2 月', billedTo: null }]);
      expect(await notes()).toEqual([
        ['財務', FEB_MISSED, '/admin/payments?billingRun=month&month=2026-02'],
      ]);
      expect(hints).toEqual([
        '2 月的帳單沒有開到甲。請到「開帳」選 2 月，幫本校再開一次，已經開過的人不會重複。',
      ]);
      await bill('2026-01-29', { periodMonth: '2026-02' });
      expect(await paidFor(id)).toEqual([3100, 3100]);
      expect(await paidFor(other)).toEqual([3100, 3100]);
    });

    it('只有一間分校：不寫分校名', async () => {
      await q('update campuses set is_active = false where id = $1', [fx.other]);
      try {
        const { id } = await skipped();
        await cancel('2026-01-28', id);
        expect(await texts()).toEqual([FEB_MISSED.replace('，幫本校', '')]);
        expect(hints[0]).not.toContain('本校');
      } finally {
        await q('update campuses set is_active = true where id = $1', [fx.other]);
      }
    });

    it('往後改到 2/15：第一句換掉；再取消不重複叫他開', async () => {
      const { id } = await skipped();
      await plan('2026-01-27', id, '2026-02-15');
      expect(await texts()).toEqual([
        FEB_MISSED.replace('甲不退班了，會繼續上課。', '甲改成上到 2/15。'),
      ]);
      expect(await cancel('2026-01-28', id)).toEqual([]);
      expect(await texts()).toEqual([]);
    });

    it('大家都還沒開、只有別人的第一張掛 2 月、開的那批都作廢了、別間分校開過：不發', async () => {
      for (const how of ['沒開', '第一張', '作廢', '別校']) {
        await wipe(PER_TEST);
        const { id } = await skipped();
        if (how === '沒開') await wipe(['invoices']);
        if (how === '第一張')
          await q('update invoices set note = null where org_id = $1', [ctx.orgId]);
        if (how === '作廢')
          await q(
            "update invoices set voided_at = now(), voided_by = $2, void_reason = '開錯' where org_id = $1",
            [ctx.orgId, ctx.userId],
          );
        if (how === '別校')
          await q('update invoices set campus_id = $2 where org_id = $1', [ctx.orgId, fx.other]);
        await cancel('2026-01-28', id);
        expect(await texts(), how).toEqual([]);
      }
    });

    it('停權中取消：不發', async () => {
      const { id } = await skipped();
      await q("update enrollments set status = 'suspended' where id = $1", [id]);
      expect(await cancel('2026-01-28', id)).toEqual([]);
      expect(await texts()).toEqual([]);
    });

    it('班延長過、2 月還沒排課：取消不發（由「學費還沒開」的提醒列）', async () => {
      const { id } = await skipped();
      await q("delete from sessions where class_id = $1 and session_date >= '2026-02-01'", [
        fx.klass,
      ]);
      await q(
        `insert into class_end_runs (org_id, class_id, end_date, created_at, reopened_at)
         values ($1, $2, '2026-01-31', '2026-01-10T04:00:00Z', '2026-01-26T04:00:00Z')`,
        [ctx.orgId, fx.klass],
      );
      expect(await cancel('2026-01-28', id)).toEqual([]);
      expect(await texts()).toEqual([]);
    });

    it('談定改成 0 元：沒有錢要收，不發', async () => {
      const { id } = await skipped();
      await q(
        "update enrollments set agreed_amount = 0, adjustment_note = '員工子女' where id = $1",
        [id],
      );
      expect(await cancel('2026-01-28', id)).toEqual([]);
      expect(await texts()).toEqual([]);
    });
  });

  it('認開帳作業開的帳單：開帳寫的備註就是判斷用的那一句', async () => {
    await klass();
    await enroll('甲');
    await bill('2026-01-25', { periodMonth: '2026-02' });
    expect(await q('select note from invoices where org_id = $1', [ctx.orgId])).toEqual([
      { note: monthRunNote('2026-02-01') },
    ]);
  });

  const term = async (name: string, start: string, end: string) => {
    const calendar = await one("insert into billing_calendars (org_id, name) values ($1, '期繳')", [
      ctx.orgId,
    ]);
    const period = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, $3, $4, $5)`,
      [ctx.orgId, calendar, name, start, end],
    );
    const template = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
       values ($1, '期繳', 'period', 5900, $2)`,
      [ctx.orgId, calendar],
    );
    return { calendar, period, template };
  };

  it('期繳：只算到 1/31 的講期名；下一期沒開到的叫他到開帳選那期', async () => {
    await klass('days');
    const { period: first, calendar, template } = await term('冬季班', '2026-01-01', '2026-02-28');
    const second = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '春季班', '2026-03-01', '2026-04-30')`,
      [ctx.orgId, calendar],
    );
    const id = await enroll('甲', { mode: 'period', template, fee: 5900 });
    await enroll('乙', { mode: 'period', template, fee: 5900 });
    await plan('2026-01-03', id, '2026-01-31');
    await bill('2026-01-05', { billingPeriodId: first });
    expect(await paidFor(id)).toEqual([3100]);
    await bill('2026-01-20', { billingPeriodId: second });
    // 開帳以後期別改名，照樣認得
    await q("update billing_periods set name = '春季' where id = $1", [second]);
    expect(await cancel('2026-01-28', id)).toEqual([
      { periodLabel: '冬季班', billedTo: '2026-01-31' },
      { periodLabel: '春季', billedTo: null },
    ]);
    const got = await notes();
    expect(got.map((n) => n[1])).toEqual([
      `甲不退班了，會繼續上課。之前開的冬季班學費只算到 1/31，後面的課還沒有收錢。${LOOK}`,
      '甲不退班了，會繼續上課。春季的帳單沒有開到甲，因為開帳單的時候，甲預定 1/31 退班。請您到「開帳」選春季，幫本校再開一次，已經開過的人不會重複。',
    ]);
    expect(got.at(-1)![2]).toBe(`/admin/payments?billingRun=period&periodId=${second}`);
  });

  // #3757 做好後恢復通知會講到 2/15，這則改成從 2/16 講起
  it('班停著時開帳、期繳 1～3 月、預定 2/15（早於期末）：恢復通知沒講過，從 1/11 講起', async () => {
    await klass('days');
    const { period, template } = await term('一到三月', '2026-01-01', '2026-03-31');
    const id = await enroll('甲', { mode: 'period', template, fee: 9000 });
    await plan('2026-01-03', id, '2026-02-15');
    await closedAndBack(id, { billingPeriodId: period });
    expect(await texts()).toEqual([]);
    await cancel('2026-01-09', id);
    expect(await texts()).toEqual([
      `甲不退班了，會繼續上課。之前開的一到三月學費只算到 1/10，1/11 到 3/31 的課還沒有收錢。${LOOK}`,
    ]);
  });

  it('通知發不出去：取消照樣成功', async () => {
    await klass();
    const id = await enroll('甲');
    await plan('2026-01-03', id, '2026-01-15');
    await bill('2026-01-05');
    ctx.brokenNotify = true;
    expect(await cancel('2026-01-08', id)).toHaveLength(1);
    ctx.brokenNotify = false;
    expect(await texts()).toEqual([]);
  });

  it('帳單明細：寫預定上到哪天；取消以後還在；改成全額重開就不寫', async () => {
    await klass();
    const id = await enroll('甲');
    await plan('2026-01-03', id, '2026-01-15');
    await bill('2026-01-05');
    const detail = async () => {
      const [t] = await tuition(id);
      const { body } = await send('GET', `/api/invoices/${t!.invoice}`);
      return [body['data'].shortBilled, t!.item] as const;
    };
    const [before, item] = await detail();
    expect(before).toEqual([{ itemId: item, billedTo: '2026-01-15' }]);
    // 家長端看不到
    const [row] = await q<{ student: string }>(
      'select student_id as student from enrollments where id = $1',
      [id],
    );
    ctx.child = row!.student;
    const parent = await send('GET', `/api/me/billing?childId=${row!.student}`);
    ctx.child = null;
    expect(parent.status).toBe(200);
    expect(JSON.stringify(parent.body)).toContain('1500');
    expect(JSON.stringify(parent.body)).not.toMatch(/shortBilled|billedTo|2026-01-15|1\/15/);
    await cancel('2026-01-08', id);
    expect((await detail())[0]).toEqual(before);
    await q('update invoice_items set amount = 3100 where id = $1', [item]);
    expect((await detail())[0]).toEqual([]);
  });
});
