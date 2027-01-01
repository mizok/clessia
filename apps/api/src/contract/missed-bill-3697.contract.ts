// scope-contract: POST /api/classes/:id/reopen
// scope-contract: PATCH /api/sessions/batch-uncancel
// scope-contract: GET /api/cancelled-unmade
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { undecidedSessions } from '../lib/cancelled-unmade';
import { createChildDb } from '../lib/child-db';
import { classSettleList } from '../lib/class-settle';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { rollCallAbsent } from '../test-utils/roll-call';

/**
 * **班停過又恢復，帳單多收或少收（#3697）**：按天多收的進停課沒補課；少收的通知帳單那間分校的財務。
 * 範圍：issue #3697 issuecomment-8254284708。走真的路由與 PostgREST。
 *
 * 時鐘撥到 2026 年 3 月，但帳單與收班紀錄的 `created_at` 是資料庫自己的時間，所以每一步做完都補成那天。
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
      set('roles', ['admin']);
      set('permissions', ctx.permissions);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId, pg as never));
      set('campusScope', null);
      set('auth', { pool: pg });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const at = (day: string) => `${day}T04:00:00Z`;
const on = (day: string) => vi.setSystemTime(new Date(at(day)));

run('班停過又恢復，帳單多收或少收（#3697）', () => {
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
    'enrollments',
    'students',
    'classes',
    'audit_logs',
  ];

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3697 契約：多收或少收')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
    for (const [name, permission, campus] of [
      ['財務', 'manage_finance', fx.campus],
      ['課務', 'manage_courses', fx.campus],
      ['分校財務', 'manage_finance', fx.other],
    ] as const) {
      const { user } = (await auth.api.createUser({
        body: { email: `c3697-${randomUUID()}@example.com`, name },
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
  const session = (day: string, status = 'scheduled') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '18:00', '20:00', $4, 'unassigned')`,
      [ctx.orgId, fx.klass, day, status],
    );
  const enroll = async (name: string, fee = 3000) => {
    const student = await one("insert into students (org_id, name, grade) values ($1, $2, 'J3')", [
      ctx.orgId,
      name,
    ]);
    const id = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', $4, '2025-12-29')`,
      [ctx.orgId, fx.klass, student, fee],
    );
    return { id, student };
  };
  /** 3/1 上過一堂，3/4、3/11、3/18、3/25 還沒上 */
  const klass = async (basis: Basis) => {
    await q('update organizations set proration_basis = $2 where id = $1', [ctx.orgId, basis]);
    fx.klass = await one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       values ($1, $2, $3, '國三英文', '2025-09-01', '2026-06-30')`,
      [ctx.orgId, fx.campus, fx.course],
    );
    for (const day of ['2026-03-01', '2026-03-04', '2026-03-11', '2026-03-18', '2026-03-25']) {
      await session(day);
    }
  };
  const end = async (today: string, endDate = today) => {
    on(today);
    expect(await send('POST', `/api/classes/${fx.klass}/end`, { endDate })).toMatchObject({
      status: 200,
    });
    // 補建的課跟著撥，但只撥「真的收班寫出來就跟那次收班同一刻」的：對不上的留著，下面 #3723 那幾則會紅
    await q(
      `update sessions s set created_at = $2 from class_end_runs r
        where s.class_id = $1 and r.id = s.class_end_run_id and r.reopened_at is null
          and s.created_at = r.created_at and r.created_at > '2026-07-01'`,
      [fx.klass, at(today)],
    );
    await q(
      "update class_end_runs set created_at = $2 where class_id = $1 and created_at > '2026-07-01'",
      [fx.klass, at(today)],
    );
  };
  const reopen = async (
    today: string,
    kids: { id: string }[],
    sessionIds: string[] = [],
    endDate = '2026-06-30',
  ) => {
    on(today);
    expect(
      await send('POST', `/api/classes/${fx.klass}/reopen`, {
        endDate,
        enrollmentIds: kids.map((k) => k.id),
        sessionIds,
        notifyParents: false,
      }),
    ).toMatchObject({ status: 200 });
    // 沒按過收班、恢復時補的那列，時間是資料庫的
    await q(
      `update class_end_runs set created_at = $2
        where class_id = $1 and created_at > '2026-07-01'`,
      [fx.klass, at(today)],
    );
  };
  /** 停課、恢復、補課的流水時間是資料庫的：還沒撥過的，撥成那天中午（晚於當天的收班與恢復） */
  const logged = (day: string) =>
    q(
      `update schedule_changes set created_at = $2::timestamptz + (created_at - now())
        where org_id = $1 and created_at > '2026-07-01'`,
      [ctx.orgId, `${day}T12:00:00+08:00`],
    );
  /** 整批開帳；回這次開的張數 */
  const bill = async (today: string, month = '2026-03') => {
    on(today);
    const res = await send('POST', '/api/billing-runs', { periodMonth: month });
    expect(res.status).toBeLessThan(300);
    // 不寫死「還沒補過」的判法：這支契約只有補過的會落在 2026 上半年
    // 計價的時間（`priced_at`）也是資料庫的
    await q(
      `update invoice_items set priced_at = $2 where priced_at > '2026-07-01'
          and invoice_id in (select id from invoices where org_id = $1)`,
      [ctx.orgId, at(today)],
    );
    return (
      await q(
        "update invoices set created_at = $2 where org_id = $1 and created_at > '2026-07-01' returning id",
        [ctx.orgId, at(today)],
      )
    ).length;
  };
  const idOf = async (day: string) =>
    (
      await q<{ id: string }>(
        'select id from sessions where class_id = $1 and session_date = $2 and makeup_for_session_id is null',
        [fx.klass, day],
      )
    )[0]!.id;
  const back = async (...days: string[]) => {
    const sessionIds = await Promise.all(days.map(idOf));
    const res = await send('PATCH', '/api/sessions/batch-uncancel', { sessionIds, dryRun: false });
    expect(res).toMatchObject({ status: 200, body: { updated: days.length } });
  };

  // ── 看結果 ──────────────────────────────────────────────
  const asked = async () =>
    (await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [fx.klass] })).map((r) => r.date);
  const notes = async () =>
    (
      await q<{ user_id: string; payload: { title: string; body: string; url: string } }>(
        `select user_id, payload from notifications
          where org_id = $1 and kind::text = 'waived_session_attended' order by payload->>'title'`,
        [ctx.orgId],
      )
    ).map((n) => ({ to: who[n.user_id] ?? '別人', ...n.payload }));

  beforeEach(async () => {
    ctx.brokenNotify = false;
    ctx.permissions = [...PERMISSIONS];
    await wipe(PER_TEST);
  });

  // ── 1. 停課沒補課 ───────────────────────────────────────
  describe('停課沒補課補按天的', () => {
    it('按天、恢復後開帳：照收的三堂要問，停著的 3/4 不問；排回一堂少一堂、不通知', async () => {
      await klass('days');
      const kid = await enroll('小明');
      await end('2026-03-02');
      await reopen('2026-03-10', [kid]);
      expect(await bill('2026-03-12')).toBe(1);
      expect(await asked()).toEqual(['2026-03-11', '2026-03-18', '2026-03-25']);
      await back('2026-03-18');
      expect(await asked()).toEqual(['2026-03-11', '2026-03-25']);
      expect(await notes()).toEqual([]);
    });

    it('按堂、恢復後開帳：沒排回的本來就沒算進去，不問', async () => {
      await klass('sessions');
      const kid = await enroll('小明');
      await end('2026-03-02');
      await reopen('2026-03-10', [kid]);
      expect(await bill('2026-03-12')).toBe(1);
      expect(await asked()).toEqual([]);
    });

    it('按天、停著的時候開帳（只算到 3/2）：不問；恢復當下通知一則', async () => {
      await klass('days');
      const kid = await enroll('小明');
      await end('2026-03-02');
      expect(await bill('2026-03-05')).toBe(1);
      await reopen('2026-03-10', [kid]);
      expect(await asked()).toEqual([]);
      expect(await notes()).toHaveLength(1);
    });

    it('按天、收兩次，第二次恢復後才開帳：兩段停著的都不問', async () => {
      await klass('days');
      const kid = await enroll('小明');
      await end('2026-03-02');
      await reopen('2026-03-10', [kid]);
      await back('2026-03-18', '2026-03-25');
      await end('2026-03-16');
      await reopen('2026-03-20', [kid]);
      expect(await bill('2026-03-22')).toBe(1);
      expect(await asked()).toEqual(['2026-03-11', '2026-03-25']);
    });

    it('收班停掉的課排了補課、名單上沒有他：對他還是停課沒補，要問', async () => {
      await klass('sessions');
      const [a, b] = [await enroll('王小明'), await enroll('李小華')];
      expect(await bill('2026-03-01')).toBe(2);
      await end('2026-03-02');
      await reopen('2026-03-10', [a, b]);
      expect(
        await send('POST', '/api/sessions', {
          classId: fx.klass,
          sessionDate: '2026-03-13',
          startTime: '18:00',
          endTime: '20:00',
          makeupForSessionId: await idOf('2026-03-11'),
          attendeeIds: [a.student],
        }),
      ).toMatchObject({ status: 201 });
      const rows = await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [fx.klass] });
      expect(rows.filter((r) => r.date === '2026-03-11').map((r) => r.enrollmentId)).toEqual([
        b.id,
      ]);
    });

    it('按天、收班前就開好帳：整段都收了，停著的也要問', async () => {
      await klass('days');
      const kid = await enroll('小明');
      expect(await bill('2026-03-01')).toBe(1);
      await end('2026-03-02');
      await reopen('2026-03-10', [kid]);
      expect(await asked()).toEqual(['2026-03-04', '2026-03-11', '2026-03-18', '2026-03-25']);
      expect(await notes()).toEqual([]);
    });
  });

  // ── 2. 恢復當下 ─────────────────────────────────────────
  describe('帳單在停著的時候開：恢復當下通知', () => {
    it.each(['days', 'sessions'] as const)(
      '%s：一則，寫算到哪天、哪幾位；順手排回兩堂也還是這一則',
      async (basis) => {
        await klass(basis);
        const kids = [
          await enroll('王小明'),
          await enroll('李小華'),
          await enroll('陳小美'),
          await enroll('陳小強'),
        ];
        await end('2026-03-02');
        expect(await bill('2026-03-05')).toBe(4);
        await reopen('2026-03-10', kids, [await idOf('2026-03-11'), await idOf('2026-03-18')]);
        expect(await notes()).toEqual([
          {
            to: '財務',
            title: '國三英文恢復上課：3 月學費只算到 3/2',
            body: '3 月帳單是停課期間開的，3/10 恢復以後的課沒算進去，系統不會加錢。要不要補收，請到帳單看：王小明、李小華等 4 位',
            url: '/admin/payments',
          },
        ]);
      },
    );

    it('沒勾回來的人不算；只剩一位時連到那張帳單', async () => {
      await klass('sessions');
      const stay = await enroll('王小明');
      await enroll('李小華');
      await end('2026-03-02');
      expect(await bill('2026-03-05')).toBe(2);
      await reopen('2026-03-10', [stay]);
      const [invoice] = await q<{ id: string }>('select id from invoices where student_id = $1', [
        stay.student,
      ]);
      expect(await notes()).toMatchObject([
        {
          body: expect.stringMatching(/請到帳單看：王小明$/),
          url: `/admin/payments?invoice=${invoice!.id}`,
        },
      ]);
    });

    it('恢復日以後那期沒有課被停掉、免收、帳單作廢：不通知', async () => {
      await klass('sessions');
      const [free, voided] = [await enroll('免收生', 0), await enroll('作廢生')];
      await end('2026-03-02');
      await bill('2026-03-05');
      await q(
        "update invoices set voided_at = now(), voided_by = $2, void_reason = 'x' where student_id = $1",
        [voided.student, ctx.userId],
      );
      await reopen('2026-03-26', [free, voided]);
      expect(await notes()).toEqual([]);
    });

    it('3/26 才恢復，3 月剩下的課都過了：不通知', async () => {
      await klass('sessions');
      const kid = await enroll('王小明');
      await end('2026-03-02');
      expect(await bill('2026-03-05')).toBe(1);
      await reopen('2026-03-26', [kid]);
      expect(await notes()).toEqual([]);
    });
  });

  // ── 2.5 分兩次恢復（#3729） ──────────────────────────────
  describe.each(['days', 'sessions'] as const)('%s：分兩次恢復，第二次才帶回的人', (basis) => {
    /** 3/2 收班、3/5 開帳（甲乙都只收到 3/2），3/10 只帶回甲到 3/31 */
    const firstOnlyA = async (backDays: string[] = []) => {
      await klass(basis);
      const [a, b] = [await enroll('甲'), await enroll('乙')];
      await end('2026-03-02');
      expect(await bill('2026-03-05')).toBe(2);
      const ids = await Promise.all(backDays.map(idOf));
      await reopen('2026-03-10', [a], ids, '2026-03-31');
      return { a, b };
    };
    const bodies = async () => (await notes()).map((n) => n.body).sort();
    const about = (on: string, who: string) =>
      `3 月帳單是停課期間開的，${on} 恢復以後的課沒算進去，系統不會加錢。要不要補收，請到帳單看：${who}`;

    it('3/12 再帶回乙：各一則，甲不重發', async () => {
      const { a, b } = await firstOnlyA();
      expect(await bodies()).toEqual([about('3/10', '甲')]);
      await reopen('2026-03-12', [a, b], [], '2026-04-30');
      expect(await bodies()).toEqual([about('3/10', '甲'), about('3/12', '乙')]);
    });

    it('剩下的課 3/10 就都排回了：乙回來仍有一則', async () => {
      const { a, b } = await firstOnlyA(['2026-03-11', '2026-03-18', '2026-03-25']);
      await reopen('2026-03-12', [a, b], [], '2026-04-30');
      expect(await bodies()).toEqual([about('3/10', '甲'), about('3/12', '乙')]);
    });

    it('帶回乙的同時排回 3/18：同一堂只有一則', async () => {
      const { a, b } = await firstOnlyA();
      await reopen('2026-03-12', [a, b], [await idOf('2026-03-18')], '2026-04-30');
      expect(await bodies()).toEqual([about('3/10', '甲'), about('3/12', '乙')]);
    });

    it('乙 3/26 才回來，3 月的課都過了：他不在的那幾堂不通知', async () => {
      const { a, b } = await firstOnlyA(['2026-03-11', '2026-03-18', '2026-03-25']);
      await reopen('2026-03-26', [a, b], [], '2026-04-30');
      expect(await bodies()).toEqual([about('3/10', '甲')]);
    });

    it('甲延長時沒勾、下一次再勾回來：通知過的課不再發', async () => {
      const { a, b } = await firstOnlyA();
      await reopen('2026-03-12', [b], [], '2026-04-30');
      await reopen('2026-03-13', [a, b], [], '2026-05-31');
      expect(await bodies()).toEqual([about('3/10', '甲'), about('3/12', '乙')]);
    });

    it('中間又收過一次班：甲 3/10 通知過的不再發，只有乙那則', async () => {
      const { a, b } = await firstOnlyA();
      await end('2026-03-11');
      await reopen('2026-03-12', [a, b], [], '2026-04-30');
      expect(await bodies()).toEqual([about('3/10', '甲'), about('3/12', '乙')]);
    });

    it('剩下那堂 3/25 收班前就先補過了（3/2 早上）：乙回來不通知', async () => {
      await klass(basis);
      const [a, b] = [await enroll('甲'), await enroll('乙')];
      on('2026-03-01');
      const origin = await idOf('2026-03-25');
      expect(await send('POST', `/api/sessions/${origin}/cancel`, {})).toMatchObject({
        status: 200,
      });
      expect(
        await send('POST', '/api/sessions', {
          classId: fx.klass,
          sessionDate: '2026-03-02',
          startTime: '08:00',
          endTime: '10:00',
          makeupForSessionId: origin,
          attendeeIds: [a.student, b.student],
        }),
      ).toMatchObject({ status: 201 });
      await end('2026-03-02');
      expect(await bill('2026-03-05')).toBe(2);
      await reopen('2026-03-19', [a], [], '2026-03-31');
      await reopen('2026-03-20', [a, b], [], '2026-04-30');
      expect(await bodies()).toEqual([]);
    });

    it('3/18、3/25 排回後 3/14 又收一次、3/16 兩位都回來：乙有一則，甲不重發', async () => {
      const { a, b } = await firstOnlyA(['2026-03-18', '2026-03-25']);
      await end('2026-03-14');
      await reopen('2026-03-16', [a, b], [], '2026-04-30');
      expect(await bodies()).toEqual([about('3/10', '甲'), about('3/16', '乙')]);
    });

    it('剩下的 3/25 改到 3/27 補、名單只有甲：乙 3/20 回來有一則，之後加進名單不再發', async () => {
      const { a, b } = await firstOnlyA(['2026-03-25']);
      const origin = await idOf('2026-03-25');
      expect(await send('POST', `/api/sessions/${origin}/cancel`, {})).toMatchObject({
        status: 200,
      });
      const made = await send('POST', '/api/sessions', {
        classId: fx.klass,
        sessionDate: '2026-03-27',
        startTime: '18:00',
        endTime: '20:00',
        makeupForSessionId: origin,
        attendeeIds: [a.student],
      });
      expect(made).toMatchObject({ status: 201 });
      await logged('2026-03-19');
      await reopen('2026-03-20', [a, b], [], '2026-04-30');
      const both = [about('3/10', '甲'), about('3/20', '乙')];
      expect(await bodies()).toEqual(both);
      expect(
        await send('PATCH', `/api/sessions/${made.body['data'].id}/makeup`, {
          makeupForSessionId: origin,
          attendeeIds: [a.student, b.student],
        }),
      ).toMatchObject({ status: 200 });
      expect(await bodies()).toEqual(both);
    });

    it.each([
      ['只有甲', false],
      ['乙同一次回來', true],
    ] as const)(
      '停著時 3/25 已經先補在 3/13（單獨停課的）：排補課時通知甲，恢復時不再發——%s',
      async (_who, withB) => {
        await klass(basis);
        const [a, b] = [await enroll('甲'), await enroll('乙')];
        await q("delete from sessions where class_id = $1 and session_date = '2026-03-18'", [
          fx.klass,
        ]);
        on('2026-03-01');
        const origin = await idOf('2026-03-25');
        expect(await send('POST', `/api/sessions/${origin}/cancel`, {})).toMatchObject({
          status: 200,
        });
        await end('2026-03-02');
        await reopen('2026-03-03', [a], [], '2026-06-30');
        await end('2026-03-04', '2026-03-16');
        expect(await bill('2026-03-05')).toBe(2);
        on('2026-03-06');
        expect(
          await send('POST', '/api/sessions', {
            classId: fx.klass,
            sessionDate: '2026-03-13',
            startTime: '18:00',
            endTime: '20:00',
            makeupForSessionId: origin,
            attendeeIds: [a.student],
          }),
        ).toMatchObject({ status: 201 });
        await reopen('2026-03-10', withB ? [a, b] : [a], [], '2026-04-30');
        expect(await bodies()).toEqual([
          ...(withB ? [about('3/10', '乙')] : []),
          expect.stringMatching(/^甲的.*3\/25 的課改到 3\/13 補上/),
        ]);
      },
    );

    it('乙的帳單收班以前就開好（整段都收了）：不通知', async () => {
      await klass(basis);
      const [a, b] = [await enroll('甲'), await enroll('乙')];
      expect(await bill('2026-03-01')).toBe(2);
      await end('2026-03-02');
      await reopen('2026-03-10', [a], [], '2026-03-31');
      await reopen('2026-03-12', [a, b], [], '2026-04-30');
      expect(await bodies()).toEqual([]);
    });
  });

  // ── 3. 課排回來 ─────────────────────────────────────────
  describe('按堂、恢復後才開帳：課排回來時通知', () => {
    const billedAfter = async (...names: string[]) => {
      await klass('sessions');
      const kids = [];
      for (const name of names) kids.push(await enroll(name));
      await end('2026-03-02');
      await reopen('2026-03-10', kids);
      expect(await bill('2026-03-12')).toBe(names.length);
      expect(await notes()).toEqual([]);
      return kids;
    };

    it('一次排回兩堂發一則；再排一堂再發一則，只寫那堂', async () => {
      await billedAfter('王小明', '李小華');
      await back('2026-03-18', '2026-03-25');
      expect(await notes()).toEqual([
        {
          to: '財務',
          title: '國三英文有 2 堂沒算進 3 月學費',
          body: '國三英文 3/18、3/25 的課排回來了。王小明、李小華的 3 月學費開帳時沒算到這 2 堂，系統不會加錢。要不要補收，請到帳單看。',
          url: '/admin/payments',
        },
      ]);
      await back('2026-03-11');
      expect((await notes()).map((n) => n.body.split('。')[0]).sort()).toEqual([
        '國三英文 3/11 的課排回來了',
        '國三英文 3/18、3/25 的課排回來了',
      ]);
    });

    it('跨兩個月：一個月一則', async () => {
      await klass('sessions');
      await session('2026-04-01');
      await session('2026-04-08');
      // 排到月底才數得出整月幾堂，不然那張會改按天算
      await session('2026-04-29');
      const kid = await enroll('王小明');
      await end('2026-03-02');
      on('2026-03-10');
      await reopen('2026-03-10', [kid], [await idOf('2026-04-08')]);
      expect(await bill('2026-03-12')).toBe(1);
      expect(await bill('2026-03-12', '2026-04')).toBe(1);
      await back('2026-03-18', '2026-04-01');
      expect((await notes()).map((n) => n.title)).toEqual([
        '國三英文有 1 堂沒算進 3 月學費',
        '國三英文有 1 堂沒算進 4 月學費',
      ]);
    });

    it('補課：加開只算名單上的人；改名單加人只算加進來的；指定既有的課也通知', async () => {
      const [a, b] = await billedAfter('王小明', '李小華');
      const made = await send('POST', '/api/sessions', {
        classId: fx.klass,
        sessionDate: '2026-03-13',
        startTime: '18:00',
        endTime: '20:00',
        makeupForSessionId: await idOf('2026-03-11'),
        attendeeIds: [a!.student],
      });
      expect(made).toMatchObject({ status: 201 });
      expect((await notes()).map((n) => n.body)).toEqual([
        '王小明的 3 月學費少算了一堂課。3/11 的課改到 3/13 補上，但開帳單的時候還沒有算到這一堂。請您看看要不要補收。收之前，請先確認補課還在。',
      ]);

      await q('delete from notifications where org_id = $1', [ctx.orgId]);
      expect(
        await send('PUT', `/api/sessions/${made.body['data'].id}/attendees`, {
          attendeeIds: [a!.student, b!.student],
        }),
      ).toMatchObject({ status: 200 });
      expect((await notes()).map((n) => n.body)).toEqual([
        '李小華的 3 月學費少算了一堂課。3/11 的課改到 3/13 補上，但開帳單的時候還沒有算到這一堂。請您看看要不要補收。收之前，請先確認補課還在。',
      ]);

      await q('delete from notifications where org_id = $1', [ctx.orgId]);
      const extra = await send('POST', '/api/sessions', {
        classId: fx.klass,
        sessionDate: '2026-03-20',
        startTime: '18:00',
        endTime: '20:00',
      });
      expect(extra).toMatchObject({ status: 201 });
      expect(await notes()).toEqual([]);
      await rollCallAbsent(q, ctx.orgId, extra.body['data'].id);
      expect(
        await send('PATCH', `/api/sessions/${extra.body['data'].id}/makeup`, {
          makeupForSessionId: await idOf('2026-03-18'),
          attendeeIds: [a!.student],
        }),
      ).toMatchObject({ status: 200 });
      expect((await notes()).map((n) => n.body.split('的 3 月')[0])).toEqual(['王小明']);
    });

    it('一般停課恢復、免收、帳單作廢、那堂已經不收：不通知', async () => {
      const [free, voided, waived] = await billedAfter('王小明', '李小華', '陳小美');
      await q('update invoice_items set amount = 0 where enrollment_id = $1', [free!.id]);
      await q(
        "update invoices set voided_at = now(), voided_by = $2, void_reason = 'x' where student_id = $1",
        [voided!.student, ctx.userId],
      );
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, created_by)
         values ($1, $2, $3, 'class_cancel', 100, $4)`,
        [ctx.orgId, waived!.id, await idOf('2026-03-18'), ctx.userId],
      );
      await session('2026-03-27', 'cancelled');
      await back('2026-03-18', '2026-03-27');
      expect(await notes()).toEqual([]);
    });
  });

  // ── 4. 停著那段的課，恢復後才補上 ────────────────────────
  describe.each(['days', 'sessions'] as const)(
    '%s：單獨停課的 3/25，班結束以前就排了補課（#3743）',
    (basis) => {
      const start = async () => {
        await klass(basis);
        const kid = await enroll('甲');
        await q("delete from sessions where class_id = $1 and session_date = '2026-03-18'", [
          fx.klass,
        ]);
        on('2026-03-01');
        const origin = await idOf('2026-03-25');
        expect(await send('POST', `/api/sessions/${origin}/cancel`, {})).toMatchObject({
          status: 200,
        });
        return { kid, origin };
      };
      const cover = async (today: string, day: string, origin: string, who: string) => {
        on(today);
        expect(
          await send('POST', '/api/sessions', {
            classId: fx.klass,
            sessionDate: day,
            startTime: '08:00',
            endTime: '10:00',
            makeupForSessionId: origin,
            attendeeIds: [who],
          }),
        ).toMatchObject({ status: 201 });
      };
      const paid = async (who: string) =>
        (
          await q<{ t: string }>(
            `select x.amount || '/' || coalesce(x.billed_sessions::text, '-') as t
               from invoice_items x join invoices i on i.id = x.invoice_id where i.student_id = $1`,
            [who],
          )
        ).map((r) => r.t);
      const bodies = async () => (await notes()).map((n) => n.body);

      /** 收一次班、結束日 3/16；3/5 開帳、3/6 才補在 3/13 */
      const once = async () => {
        const { kid, origin } = await start();
        await end('2026-03-04', '2026-03-16');
        expect(await bill('2026-03-05')).toBe(1);
        await cover('2026-03-06', '2026-03-13', origin, kid.student);
        return kid;
      };

      // 按堂：4 堂收 3 堂，要通知。按天：那次收班沒取消到課，照原價收了整期，不用補收
      const expected = basis === 'sessions' ? 1 : 0;

      it(`只收一次班、3/10 恢復：從頭到尾 ${expected} 則`, async () => {
        const kid = await once();
        await reopen('2026-03-10', [kid], [], '2026-04-30');
        expect(await paid(kid.student)).toEqual([basis === 'sessions' ? '2250/3' : '3000/3']);
        expect(await bodies()).toHaveLength(expected);
      });

      it(`只收一次班、沒有恢復：3/13 照樣上得到，${expected} 則`, async () => {
        const kid = await once();
        expect(await paid(kid.student)).toEqual([basis === 'sessions' ? '2250/3' : '3000/3']);
        expect(await bodies()).toHaveLength(expected);
      });

      it('收過兩次班、3/10 恢復：從頭到尾 1 則', async () => {
        const { kid, origin } = await start();
        await end('2026-03-02');
        await reopen('2026-03-03', [kid], [], '2026-06-30');
        await end('2026-03-04', '2026-03-16');
        expect(await bill('2026-03-05')).toBe(1);
        await cover('2026-03-06', '2026-03-13', origin, kid.student);
        await reopen('2026-03-10', [kid], [], '2026-04-30');
        expect(await paid(kid.student)).toEqual([basis === 'sessions' ? '750/1' : '1548/1']);
        expect(await bodies()).toHaveLength(1);
      });

      if (basis === 'sessions') {
        const TEXT =
          '3/25 的課改到 3/13 補上，但開帳單的時候還沒有算到這一堂。請您看看要不要補收。收之前，請先確認補課還在。';
        /** 3/5 開帳之後，「手動開一張」另外收 */
        const extraCharge = async (student: string) => {
          on('2026-03-06');
          const res = await send('POST', '/api/invoices', {
            studentId: student,
            items: [{ type: 'adjustment', amount: 500 }],
          });
          expect(res).toMatchObject({ status: 201 });
        };
        const coverAll = async (origin: string, students: string[]) => {
          on('2026-03-06');
          return send('POST', '/api/sessions', {
            classId: fx.klass,
            sessionDate: '2026-03-13',
            startTime: '08:00',
            endTime: '10:00',
            makeupForSessionId: origin,
            attendeeIds: students,
          });
        };

        it.each([false, true])('通知的字，一位；另外收過＝%s', async (paidExtra) => {
          const { kid, origin } = await start();
          await end('2026-03-04', '2026-03-16');
          expect(await bill('2026-03-05')).toBe(1);
          if (paidExtra) await extraCharge(kid.student);
          expect(await coverAll(origin, [kid.student])).toMatchObject({ status: 201 });
          expect(await notes()).toMatchObject([
            {
              to: '財務',
              title: '國三英文有 1 堂沒算進 3 月學費',
              body: `甲的 3 月學費少算了一堂課。${TEXT}${paidExtra ? '開帳單以後，另外收過錢。請先看看是不是就是這堂課。' : ''}`,
            },
          ]);
        });

        it('通知的字，好幾位：每人都少算、只寫另外收過的那位；超過三位寫等幾位', async () => {
          const { kid, origin } = await start();
          const more = [await enroll('乙'), await enroll('丙'), await enroll('丁')];
          await end('2026-03-04', '2026-03-16');
          expect(await bill('2026-03-05')).toBe(4);
          await extraCharge(more[0]!.student);
          const made = await coverAll(origin, [kid.student, more[0]!.student]);
          expect(made).toMatchObject({ status: 201 });
          expect(await bodies()).toEqual([
            `乙、甲的 3 月學費，每人都少算了一堂課。${TEXT}開帳單以後，另外收過乙的錢。請先看看是不是就是這堂課。`,
          ]);
          await q('delete from notifications where org_id = $1', [ctx.orgId]);
          await q('delete from sessions where id = $1', [made.body['data'].id]);
          expect(
            await coverAll(
              origin,
              [kid, ...more].map((x) => x.student),
            ),
          ).toMatchObject({ status: 201 });
          expect(await bodies()).toEqual([
            expect.stringMatching(
              /^[甲乙丙丁]、[甲乙丙丁]等 4 位的 3 月學費，每人都少算了一堂課。/,
            ),
          ]);
        });

        it('開帳前排好又取消的補課，開帳後恢復：一堂一則，一次恢復兩堂就兩則', async () => {
          const { kid, origin } = await start();
          const second = await session('2026-03-18');
          on('2026-03-01');
          expect(await send('POST', `/api/sessions/${second}/cancel`, {})).toMatchObject({
            status: 200,
          });
          await end('2026-03-04', '2026-03-16');
          await cover('2026-03-04', '2026-03-13', origin, kid.student);
          await cover('2026-03-04', '2026-03-14', second, kid.student);
          const made = await q<{ id: string }>(
            'select id from sessions where class_id = $1 and makeup_for_session_id is not null',
            [fx.klass],
          );
          for (const { id } of made) {
            expect(await send('POST', `/api/sessions/${id}/cancel`, {})).toMatchObject({
              status: 200,
            });
          }
          await logged('2026-03-04');
          expect(await bill('2026-03-05')).toBe(1);
          on('2026-03-06');
          expect(
            await send('PATCH', '/api/sessions/batch-uncancel', {
              sessionIds: made.map((m) => m.id),
              dryRun: false,
            }),
          ).toMatchObject({ status: 200, body: { updated: 2 } });
          expect((await bodies()).map((b) => b.slice(0, 40)).sort()).toEqual([
            expect.stringContaining('3/18 的課改到 3/14'),
            expect.stringContaining('3/25 的課改到 3/13'),
          ]);
        });

        it.each([
          ['補課取消', true],
          ['拿出名單', true],
          ['補課那天請假', true],
          ['補課還在', false],
          ['沒有另外收過', false],
          ['沒排過補課，只是另外收過', false],
        ] as const)('沒恢復，補收過又沒補到——%s：列出來＝%s', async (name, listed) => {
          const { kid, origin } = await start();
          const other = await enroll('乙');
          await end('2026-03-04', '2026-03-16');
          expect(await bill('2026-03-05')).toBe(2);
          if (!name.startsWith('沒排過')) {
            const made = await coverAll(origin, [kid.student, other.student]);
            expect(made).toMatchObject({ status: 201 });
            const id = made.body['data'].id as string;
            expect(await asked()).toEqual([]);
            if (name !== '沒有另外收過') await extraCharge(kid.student);
            on('2026-03-07');
            if (name === '補課取消' || name === '沒有另外收過') {
              expect(await send('POST', `/api/sessions/${id}/cancel`, {})).toMatchObject({
                status: 200,
              });
            }
            if (name === '拿出名單') {
              expect(
                await send('PUT', `/api/sessions/${id}/attendees`, {
                  attendeeIds: [other.student],
                }),
              ).toMatchObject({ status: 200 });
            }
            if (name === '補課那天請假') {
              await q(
                `insert into leave_requests (org_id, student_id, start_date, end_date, created_at, submitted_by, submitted_by_role)
                 values ($1, $2, '2026-03-13', '2026-03-13', $3, $4, 'admin')`,
                [ctx.orgId, kid.student, at('2026-03-07'), ctx.userId],
              );
            }
          } else {
            await extraCharge(kid.student);
          }
          const rows = await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [fx.klass] });
          expect(rows.map((r) => [r.date, r.studentId, r.maybePaid])).toEqual(
            listed ? [['2026-03-25', kid.student, true]] : [],
          );
        });

        it('沒恢復：把加開的 3/13 指定成補課，1 則；名單加人只通知加進來的', async () => {
          const { kid, origin } = await start();
          const other = await enroll('乙');
          await end('2026-03-04', '2026-03-16');
          expect(await bill('2026-03-05')).toBe(2);
          on('2026-03-06');
          const extra = await send('POST', '/api/sessions', {
            classId: fx.klass,
            sessionDate: '2026-03-13',
            startTime: '08:00',
            endTime: '10:00',
          });
          expect(extra).toMatchObject({ status: 201 });
          expect(await bodies()).toEqual([]);
          const id = extra.body['data'].id as string;
          await rollCallAbsent(q, ctx.orgId, id);
          expect(
            await send('PATCH', `/api/sessions/${id}/makeup`, {
              makeupForSessionId: origin,
              attendeeIds: [kid.student],
            }),
          ).toMatchObject({ status: 200 });
          expect(await bodies()).toEqual([expect.stringContaining('甲')]);
          expect(
            await send('PUT', `/api/sessions/${id}/attendees`, {
              attendeeIds: [kid.student, other.student],
            }),
          ).toMatchObject({ status: 200 });
          const both = await bodies();
          expect(both).toHaveLength(2);
          expect(both.filter((b) => b.includes('乙') && !b.includes('甲'))).toHaveLength(1);
        });

        const makeupOf = async (origin: string) =>
          (
            await q<{ id: string }>(
              `select id from sessions where makeup_for_session_id = $1 and status <> 'cancelled'`,
              [origin],
            )
          )[0]!.id;
        const drop = async (day: string, origin: string) => {
          const id = await makeupOf(origin);
          on(day);
          expect(await send('POST', `/api/sessions/${id}/cancel`, {})).toMatchObject({
            status: 200,
          });
          await logged(day);
          return id;
        };

        it('恢復時補課還在、名單有他：恢復那則沒講過，取消重排再發', async () => {
          const { kid, origin } = await start();
          await logged('2026-03-01');
          await end('2026-03-04', '2026-03-16');
          expect(await bill('2026-03-05')).toBe(1);
          await cover('2026-03-06', '2026-03-13', origin, kid.student);
          await logged('2026-03-06');
          await reopen('2026-03-10', [kid], [], '2026-04-30');
          expect(await bodies()).toHaveLength(1);
          await drop('2026-03-11', origin);
          await cover('2026-03-11', '2026-03-14', origin, kid.student);
          expect((await bodies()).sort()).toEqual([
            expect.stringContaining('3/25 的課改到 3/13'),
            expect.stringContaining('3/25 的課改到 3/14'),
          ]);
        });

        it.each([false, true])(
          '恢復前就取消了補課：恢復那則講過，重排不再發；已經補收過＝%s，那則要請財務先看',
          async (paidExtra) => {
            const { kid, origin } = await start();
            await logged('2026-03-01');
            await end('2026-03-04', '2026-03-16');
            expect(await bill('2026-03-05')).toBe(1);
            await cover('2026-03-06', '2026-03-13', origin, kid.student);
            await logged('2026-03-06');
            if (paidExtra) await extraCharge(kid.student);
            await drop('2026-03-07', origin);
            await q('delete from notifications where org_id = $1', [ctx.orgId]);
            await reopen('2026-03-10', [kid], [], '2026-04-30');
            const told = [
              `3 月帳單是停課期間開的，3/10 恢復以後的課沒算進去，系統不會加錢。要不要補收，請到帳單看：甲${paidExtra ? '。開帳單以後，另外收過錢。請先看看是不是就是這堂課。' : ''}`,
            ];
            expect(await bodies()).toEqual(told);
            await cover('2026-03-11', '2026-03-14', origin, kid.student);
            expect(await bodies()).toEqual(told);
          },
        );

        it('恢復時順手勾回那堂補課：當時還取消著，恢復那則講過就不再發', async () => {
          const { kid, origin } = await start();
          await logged('2026-03-01');
          await end('2026-03-04', '2026-03-16');
          expect(await bill('2026-03-05')).toBe(1);
          await cover('2026-03-06', '2026-03-13', origin, kid.student);
          await logged('2026-03-06');
          const id = await makeupOf(origin);
          await end('2026-03-07');
          await logged('2026-03-07');
          await q('delete from notifications where org_id = $1', [ctx.orgId]);
          await reopen('2026-03-10', [kid], [id], '2026-04-30');
          expect((await bodies()).map((b) => b.slice(0, 12))).toEqual(['3 月帳單是停課期間開的']);
        });

        it('沒勾他回來、那堂在他最後上課日以後：恢復那則沒講到，之後補在 3/14 要發', async () => {
          const { origin } = await start();
          const left = await enroll('丙');
          await logged('2026-03-01');
          await end('2026-03-04', '2026-03-16');
          expect(await bill('2026-03-05')).toBe(2);
          const kids = await q<{ id: string }>(
            'select id from enrollments where class_id = $1 and id <> $2',
            [fx.klass, left.id],
          );
          await reopen('2026-03-10', kids, [], '2026-04-30');
          await q('delete from notifications where org_id = $1', [ctx.orgId]);
          await cover('2026-03-11', '2026-03-14', origin, left.student);
          expect(await bodies()).toEqual([expect.stringMatching(/^丙的.*改到 3\/14 補上/)]);
        });

        describe('3/4 就排好補課、3/5 開帳收了 4 堂', () => {
          const paidUp = async () => {
            const { kid, origin } = await start();
            await logged('2026-03-01');
            await end('2026-03-04', '2026-03-16');
            await cover('2026-03-04', '2026-03-13', origin, kid.student);
            await logged('2026-03-04');
            expect(await bill('2026-03-05')).toBe(1);
            expect(await paid(kid.student)).toEqual(['3000/4']);
            return { kid, origin };
          };

          it.each([false, true])('取消後改排 3/14：收過了，不發（班恢復＝%s）', async (back) => {
            const { kid, origin } = await paidUp();
            await drop('2026-03-06', origin);
            if (back) await reopen('2026-03-10', [kid], [], '2026-04-30');
            await cover('2026-03-11', '2026-03-14', origin, kid.student);
            expect(await bodies()).toEqual([]);
          });

          it('取消又恢復同一堂補課：收過了，不發', async () => {
            const { origin } = await paidUp();
            const id = await drop('2026-03-06', origin);
            on('2026-03-07');
            expect(
              await send('PATCH', '/api/sessions/batch-uncancel', {
                sessionIds: [id],
                dryRun: false,
              }),
            ).toMatchObject({ status: 200, body: { updated: 1 } });
            expect(await bodies()).toEqual([]);
          });

          it('開帳後才加進名單的人沒收過：要發，只寫他', async () => {
            const { kid, origin } = await start();
            const later = await enroll('乙');
            await logged('2026-03-01');
            await end('2026-03-04', '2026-03-16');
            await cover('2026-03-04', '2026-03-13', origin, kid.student);
            await logged('2026-03-04');
            expect(await bill('2026-03-05')).toBe(2);
            expect(
              await send('PUT', `/api/sessions/${await makeupOf(origin)}/attendees`, {
                attendeeIds: [kid.student, later.student],
              }),
            ).toMatchObject({ status: 200 });
            expect(await bodies()).toEqual([expect.stringMatching(/^乙的/)]);
          });

          it('開帳時補課只排了甲，取消後改排乙：乙沒收過，要發', async () => {
            const { kid, origin } = await start();
            const later = await enroll('乙');
            await logged('2026-03-01');
            await end('2026-03-04', '2026-03-16');
            await cover('2026-03-04', '2026-03-13', origin, kid.student);
            await logged('2026-03-04');
            expect(await bill('2026-03-05')).toBe(2);
            expect(await paid(kid.student)).toEqual(['3000/4']);
            expect(await paid(later.student)).toEqual(['2250/3']);
            await drop('2026-03-06', origin);
            await cover('2026-03-07', '2026-03-14', origin, later.student);
            expect(await bodies()).toEqual([expect.stringMatching(/^乙的.*改到 3\/14 補上/)]);
          });

          it.each([false, true])('取消後沒再排：列進停課沒補課（班恢復＝%s）', async (back) => {
            const { kid, origin } = await paidUp();
            expect(await asked()).toEqual([]);
            await drop('2026-03-06', origin);
            if (back) await reopen('2026-03-10', [kid], [], '2026-04-30');
            const rows = await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [fx.klass] });
            expect(rows.map((r) => [r.date, r.studentId, r.maybePaid])).toEqual([
              ['2026-03-25', kid.student, false],
            ]);
            expect(await bodies()).toEqual([]);
          });
        });

        describe('先收了 4 堂、之後才離開：退班結算或班結束名單會問 3/25，停課沒補課不再問', () => {
          /** 3/4 把 3/25 補在 3/13、班沒設結束日，3/5 開帳 3,000 */
          const billedFirst = async () => {
            const { kid, origin } = await start();
            await logged('2026-03-01');
            await cover('2026-03-04', '2026-03-13', origin, kid.student);
            await logged('2026-03-04');
            expect(await bill('2026-03-05')).toBe(1);
            expect(await paid(kid.student)).toEqual(['3000/4']);
            await drop('2026-03-06', origin);
            return kid;
          };

          it('退班、最後上課日 3/14：結算少收 750', async () => {
            const kid = await billedFirst();
            // 最後上課日到了才結算；之前只是預定
            on('2026-03-15');
            const url = `/api/enrollments/${kid.id}/withdrawal`;
            const { body } = await send('GET', `${url}?lastDay=2026-03-14`);
            const [i] = body['data'].invoices;
            // 3,000 的 4 堂只上 3 堂：退班結算已經把 3/25 算進去，財務在那裡少收 750
            expect(i).toMatchObject({
              amount: 3000,
              usage: { used: 3, total: 4, unit: 'session' },
            });
            expect(
              await send('POST', url, {
                lastDay: '2026-03-14',
                reason: '家長說不上了',
                keepNote: '3/25 停課沒補',
                unbilled: [],
                invoices: [
                  { id: i.id, waive: 750, total: i.amount + i.othersAmount, netPaid: i.netPaid },
                ],
              }),
            ).toMatchObject({ status: 200 });
            expect(await asked()).toEqual([]);
          });

          it('3/6 收班、結束日 3/16：由班結束名單列 3/25', async () => {
            const kid = await billedFirst();
            await end('2026-03-06', '2026-03-16');
            const rows = await classSettleList(pool!, {
              orgId: ctx.orgId,
              campusIds: null,
              today: '2026-03-17',
              classId: fx.klass,
            });
            expect(rows).toMatchObject([
              { enrollmentId: kid.id, invoices: [{ missed: ['2026-03-25'] }] },
            ]);
            expect(await asked()).toEqual([]);
          });
        });

        it('沒恢復：同一堂再指定一次、多勾乙——只多一則寫乙，「補課」流水仍是一筆', async () => {
          const { kid, origin } = await start();
          const later = await enroll('乙');
          await end('2026-03-04', '2026-03-16');
          expect(await bill('2026-03-05')).toBe(2);
          await cover('2026-03-06', '2026-03-13', origin, kid.student);
          const id = await makeupOf(origin);
          expect(await bodies()).toEqual([expect.stringMatching(/^甲的/)]);
          expect(
            await send('PATCH', `/api/sessions/${id}/makeup`, {
              makeupForSessionId: origin,
              attendeeIds: [kid.student, later.student],
            }),
          ).toMatchObject({ status: 200 });
          expect((await bodies()).sort()).toEqual([
            expect.stringMatching(/^乙的/),
            expect.stringMatching(/^甲的/),
          ]);
          expect(
            await q(
              "select id from schedule_changes where session_id = $1 and change_type = 'makeup'",
              [id],
            ),
          ).toHaveLength(1);
        });

        it('沒恢復：補課取消後重排，再發一次', async () => {
          const { kid, origin } = await start();
          await end('2026-03-04', '2026-03-16');
          expect(await bill('2026-03-05')).toBe(1);
          await cover('2026-03-06', '2026-03-13', origin, kid.student);
          const [made] = await q<{ id: string }>(
            'select id from sessions where makeup_for_session_id = $1',
            [origin],
          );
          expect(await send('POST', `/api/sessions/${made!.id}/cancel`, {})).toMatchObject({
            status: 200,
          });
          await cover('2026-03-07', '2026-03-14', origin, kid.student);
          expect(await bodies()).toHaveLength(2);
        });

        it.each(['班沒有提早結束', '開帳之後才設結束日', '還沒開帳', '停的是 3/11、在結束日以前'])(
          '%s：不通知',
          async (name) => {
            const { kid, origin } = await start();
            const before = name.startsWith('停的是');
            const target = before ? await idOf('2026-03-11') : origin;
            if (before) {
              expect(await send('POST', `/api/sessions/${target}/cancel`, {})).toMatchObject({
                status: 200,
              });
            }
            if (before || name === '還沒開帳') await end('2026-03-04', '2026-03-16');
            if (name !== '還沒開帳') expect(await bill('2026-03-05')).toBe(1);
            if (name.startsWith('開帳之後')) await end('2026-03-05', '2026-03-16');
            await cover('2026-03-06', '2026-03-13', target, kid.student);
            expect(await bodies()).toEqual([]);
          },
        );
      }

      if (basis === 'days') {
        it('3/2 收班、3/3 全部排回、3/4 再設 3/16 結束：收了全額，不通知', async () => {
          const { kid, origin } = await start();
          await logged('2026-03-01');
          await end('2026-03-02');
          await logged('2026-03-02');
          const back = await Promise.all(['2026-03-04', '2026-03-11'].map(idOf));
          await reopen('2026-03-03', [kid], back, '2026-06-30');
          await logged('2026-03-03');
          await end('2026-03-04', '2026-03-16');
          expect(await bill('2026-03-05')).toBe(1);
          await cover('2026-03-06', '2026-03-13', origin, kid.student);
          await reopen('2026-03-10', [kid], [], '2026-04-30');
          expect(await paid(kid.student)).toEqual(['3000/3']);
          expect(await bodies()).toEqual([]);
        });

        it('1 月停過、還有一堂沒排回，3 月收全額：不通知', async () => {
          const { kid, origin } = await start();
          await session('2026-01-14');
          await end('2026-01-10');
          const back = await Promise.all(['2026-03-01', '2026-03-04', '2026-03-11'].map(idOf));
          await reopen('2026-01-20', [kid], back, '2026-06-30');
          expect(await bill('2026-03-05')).toBe(1);
          await cover('2026-03-06', '2026-03-13', origin, kid.student);
          expect(await paid(kid.student)).toEqual(['3000/4']);
          expect(await bodies()).toEqual([]);
        });

        it('1/30 結束、2/10 恢復、2/12 開帳收 2,036：2/4 單獨停課的沒收到，不問退費，排補課要通知', async () => {
          const { kid } = await start();
          await q('delete from sessions where class_id = $1', [fx.klass]);
          await q("update classes set end_date = '2026-01-30' where id = $1", [fx.klass]);
          const stopped = await session('2026-02-04');
          await session('2026-02-18');
          on('2026-01-20');
          expect(await send('POST', `/api/sessions/${stopped}/cancel`, {})).toMatchObject({
            status: 200,
          });
          await reopen('2026-02-10', [kid], [], '2026-06-30');
          expect(await bill('2026-02-12', '2026-02')).toBe(1);
          expect((await paid(kid.student))[0]).toMatch(/^2036\//);
          expect(await asked()).toEqual([]);
          await cover('2026-02-13', '2026-02-20', stopped, kid.student);
          expect(await bodies()).toHaveLength(1);
        });

        it('收班停掉的課都排回了才開帳：收全額，停著那段單獨停課的 3/4 要問', async () => {
          const { kid } = await start();
          expect(
            await send('POST', `/api/sessions/${await idOf('2026-03-04')}/cancel`, {}),
          ).toMatchObject({ status: 200 });
          await logged('2026-03-01');
          await end('2026-03-02');
          await logged('2026-03-02');
          await reopen('2026-03-10', [kid], [await idOf('2026-03-11')], '2026-06-30');
          await logged('2026-03-10');
          expect(await bill('2026-03-12')).toBe(1);
          expect((await paid(kid.student))[0]).toMatch(/^3000\//);
          expect(await asked()).toEqual(['2026-03-04', '2026-03-25']);
        });

        it('先設 3/20 結束、沒取消到課，再提早到 3/16：學費本來就只算到 3/20，3/25 改到 3/13 補不通知', async () => {
          const { kid, origin } = await start();
          await session('2026-03-18');
          await logged('2026-03-01');
          await end('2026-03-03', '2026-03-20');
          await end('2026-03-04', '2026-03-16');
          await logged('2026-03-04');
          expect(await bill('2026-03-05')).toBe(1);
          // 3/1～3/20 共 20 天，讀到 3/16：3,000 × 16 ÷ 20
          expect((await paid(kid.student))[0]).toMatch(/^2400\//);
          await cover('2026-03-06', '2026-03-13', origin, kid.student);
          expect(await bodies()).toEqual([]);
        });

        it('收班沒取消到課、收了全額，3/10 恢復、沒補課：不說沒算進去，改問 3/25 要不要退', async () => {
          const { kid } = await start();
          await end('2026-03-04', '2026-03-16');
          expect(await bill('2026-03-05')).toBe(1);
          expect(await asked()).toEqual([]);
          await reopen('2026-03-10', [kid], [], '2026-04-30');
          expect(await paid(kid.student)).toEqual(['3000/3']);
          expect(await bodies()).toEqual([]);
          expect(await asked()).toEqual(['2026-03-25']);
        });
      }

      it('開帳以前就補好：帳單收了 4 堂，不通知', async () => {
        const { kid, origin } = await start();
        await end('2026-03-04', '2026-03-16');
        await cover('2026-03-04', '2026-03-13', origin, kid.student);
        expect(await bill('2026-03-05')).toBe(1);
        await reopen('2026-03-10', [kid], [], '2026-04-30');
        expect(await paid(kid.student)).toEqual(['3000/4']);
        expect(await bodies()).toEqual([]);
      });
    },
  );

  describe('停著那段的課（3/4）恢復後才排補課或排回：那張帳單沒算到它，通知一次', () => {
    const makeup = async (day: string, students: string[]) =>
      expect(
        await send('POST', '/api/sessions', {
          classId: fx.klass,
          sessionDate: '2026-03-13',
          startTime: '18:00',
          endTime: '20:00',
          makeupForSessionId: await idOf(day),
          attendeeIds: students,
        }),
      ).toMatchObject({ status: 201 });
    const reopenedAndBilled = async (basis: Basis, billedOn: string) => {
      await klass(basis);
      const kids = [await enroll('王小明'), await enroll('李小華')] as const;
      if (billedOn < '2026-03-02') expect(await bill(billedOn)).toBe(2);
      await end('2026-03-02');
      if (billedOn === '2026-03-05') expect(await bill(billedOn)).toBe(2);
      await reopen('2026-03-10', [...kids]);
      if (billedOn >= '2026-03-10') expect(await bill(billedOn)).toBe(2);
      // 恢復當下那則在上面驗過，這裡只看之後的
      await q('delete from notifications where org_id = $1', [ctx.orgId]);
      on('2026-03-12');
      return kids;
    };
    const cases = [
      ['days', '2026-03-05'],
      ['sessions', '2026-03-05'],
      ['days', '2026-03-12'],
      ['sessions', '2026-03-12'],
    ] as const;

    it.each(cases)('%s、%s 開帳：替 3/4 排補課，只算名單上的人', async (basis, billedOn) => {
      const [a] = await reopenedAndBilled(basis, billedOn);
      await makeup('2026-03-04', [a.student]);
      expect(await notes()).toMatchObject([
        {
          to: '財務',
          title: '國三英文有 1 堂沒算進 3 月學費',
          body: '王小明的 3 月學費少算了一堂課。3/4 的課改到 3/13 補上，但開帳單的時候還沒有算到這一堂。請您看看要不要補收。收之前，請先確認補課還在。',
        },
      ]);
    });

    it.each(cases)('%s、%s 開帳：把 3/4 排回，通知一次', async (basis, billedOn) => {
      await reopenedAndBilled(basis, billedOn);
      await back('2026-03-04');
      expect((await notes()).map((n) => n.body.split('，')[0])).toEqual([
        '國三英文 3/4 的課排回來了。王小明、李小華的 3 月學費開帳時沒算到這 1 堂',
      ]);
    });

    it.each(['days', 'sessions'] as const)(
      '%s、3/5 開帳：恢復日以後的 3/11 補課，恢復當下通知過了，不再發',
      async (basis) => {
        const [a] = await reopenedAndBilled(basis, '2026-03-05');
        await makeup('2026-03-11', [a.student]);
        expect(await notes()).toEqual([]);
      },
    );

    it.each(['days', 'sessions'] as const)(
      '%s、收班前 3/1 就開帳：3/4 已經收了，排補課不通知',
      async (basis) => {
        const [a] = await reopenedAndBilled(basis, '2026-03-01');
        await makeup('2026-03-04', [a.student]);
        expect(await notes()).toEqual([]);
      },
    );
  });

  // ── 5. c27（issuecomment-8257869698）─────────────────────
  describe('停著的時候開帳，兩則各管各的', () => {
    const makeup = async (day: string, students: string[]) =>
      expect(
        await send('POST', '/api/sessions', {
          classId: fx.klass,
          sessionDate: '2026-03-13',
          startTime: '18:00',
          endTime: '20:00',
          makeupForSessionId: await idOf(day),
          attendeeIds: students,
        }),
      ).toMatchObject({ status: 201 });
    const cancelOne = async (day: string) =>
      expect(await send('POST', `/api/sessions/${await idOf(day)}/cancel`, {})).toMatchObject({
        status: 200,
      });
    const titles = async () => (await notes()).map((n) => n.title).sort();
    const REOPENED = '國三英文恢復上課：3 月學費只算到 3/2';
    const LATER = '國三英文有 1 堂沒算進 3 月學費';

    it.each(['days', 'sessions'] as const)(
      '%s：恢復 1 則，之後替 3/4 排補課再 1 則',
      async (basis) => {
        await klass(basis);
        const kid = await enroll('王小明');
        await end('2026-03-02');
        expect(await bill('2026-03-05')).toBe(1);
        await reopen('2026-03-10', [kid]);
        expect(await titles()).toEqual([REOPENED]);
        await makeup('2026-03-04', [kid.student]);
        expect(await titles()).toEqual([REOPENED, LATER].sort());
      },
    );

    it.each(['days', 'sessions'] as const)(
      '%s：3/4 收班前先調到 3/12，恢復時順手排回，只有恢復那則',
      async (basis) => {
        await klass(basis);
        const kid = await enroll('王小明');
        const moved = await idOf('2026-03-04');
        on('2026-03-01');
        expect(
          await send('POST', `/api/sessions/${moved}/reschedule`, {
            newSessionDate: '2026-03-12',
            newStartTime: '18:00',
            newEndTime: '20:00',
          }),
        ).toMatchObject({ status: 200 });
        await end('2026-03-02');
        expect(await bill('2026-03-05')).toBe(1);
        await reopen('2026-03-10', [kid], [moved]);
        expect(await titles()).toEqual([REOPENED]);
      },
    );

    it.each([
      ['sessions', '2026-03-05', false],
      ['days', '2026-03-05', false],
      ['days', '2026-03-12', false],
      ['sessions', '2026-03-12', true],
    ] as const)(
      '%s、%s 開帳：3/4 收班前就單獨停課，要不要退＝%s；沒收過的排補課才通知',
      async (basis, billedOn, charged) => {
        await klass(basis);
        const kid = await enroll('王小明');
        on('2026-03-01');
        await cancelOne('2026-03-04');
        await end('2026-03-02');
        if (billedOn === '2026-03-05') expect(await bill(billedOn)).toBe(1);
        await reopen('2026-03-10', [kid]);
        if (billedOn === '2026-03-12') expect(await bill(billedOn)).toBe(1);
        expect((await asked()).includes('2026-03-04')).toBe(charged);
        await q('delete from notifications where org_id = $1', [ctx.orgId]);
        await makeup('2026-03-04', [kid.student]);
        expect(await titles()).toEqual(charged ? [] : [LATER]);
      },
    );

    it('3/18 收班前就單獨停課、3/5 開帳：恢復那則已經講過，之後排補課不再發', async () => {
      await klass('sessions');
      const kid = await enroll('王小明');
      on('2026-03-01');
      await cancelOne('2026-03-18');
      await end('2026-03-02');
      expect(await bill('2026-03-05')).toBe(1);
      await reopen('2026-03-10', [kid]);
      expect(await asked()).toEqual([]);
      await makeup('2026-03-18', [kid.student]);
      expect(await titles()).toEqual([REOPENED]);
    });
  });

  // ── 6. 二讀（PR #3704）────────────────────────────────────
  it.each(['days', 'sessions'] as const)(
    '%s：3/5 開帳、收兩次班，第二次停掉的 3/18、3/25 沒收過，不問要不要退',
    async (basis) => {
      await klass(basis);
      const kid = await enroll('王小明');
      await end('2026-03-02');
      expect(await bill('2026-03-05')).toBe(1);
      await reopen('2026-03-10', [kid], [await idOf('2026-03-18'), await idOf('2026-03-25')]);
      await end('2026-03-16');
      await reopen('2026-03-20', [kid]);
      expect(await asked()).toEqual([]);
      // 沒排回的 3/11 第一次恢復講過了，第二次恢復不再發
      expect((await notes()).map((n) => n.title)).toEqual(['國三英文恢復上課：3 月學費只算到 3/2']);
    },
  );

  it('按天、3/1 的課收班前調到 3/12、3/5 開帳：收過了，只問要不要退、不通知', async () => {
    await klass('days');
    const kid = await enroll('王小明');
    await q("delete from sessions where class_id = $1 and session_date > '2026-03-01'", [fx.klass]);
    const moved = await idOf('2026-03-01');
    on('2026-03-01');
    expect(
      await send('POST', `/api/sessions/${moved}/reschedule`, {
        newSessionDate: '2026-03-12',
        newStartTime: '18:00',
        newEndTime: '20:00',
      }),
    ).toMatchObject({ status: 200 });
    await end('2026-03-02');
    expect(await bill('2026-03-05')).toBe(1);
    await reopen('2026-03-10', [kid]);
    expect(await asked()).toEqual(['2026-03-01']);
    expect(await notes()).toEqual([]);
  });

  describe('3/4 早就排好的補課（3/13）被收班停掉，之後排回那堂補課', () => {
    /** 名單上只有王小明 */
    const arranged = async (basis: Basis) => {
      await klass(basis);
      const kids = [await enroll('王小明'), await enroll('李小華')] as const;
      on('2026-03-01');
      const origin = await idOf('2026-03-04');
      expect(await send('POST', `/api/sessions/${origin}/cancel`, {})).toMatchObject({
        status: 200,
      });
      const made = await send('POST', '/api/sessions', {
        classId: fx.klass,
        sessionDate: '2026-03-13',
        startTime: '18:00',
        endTime: '20:00',
        makeupForSessionId: origin,
        attendeeIds: [kids[0].student],
      });
      expect(made).toMatchObject({ status: 201 });
      await end('2026-03-02');
      return { kids, makeup: made.body['data'].id as string };
    };
    const BODY =
      '王小明的 3 月學費少算了一堂課。3/4 的課改到 3/13 補上，但開帳單的時候還沒有算到這一堂。請您看看要不要補收。收之前，請先確認補課還在。';

    it.each([
      ['days', '2026-03-05'],
      ['sessions', '2026-03-05'],
      ['days', '2026-03-12'],
    ] as const)('%s、%s 開帳：通知一次，只算補課名單上的人', async (basis, billedOn) => {
      const { kids, makeup } = await arranged(basis);
      if (billedOn === '2026-03-05') expect(await bill(billedOn)).toBe(2);
      await reopen('2026-03-10', [...kids]);
      if (billedOn === '2026-03-12') expect(await bill(billedOn)).toBe(2);
      await q('delete from notifications where org_id = $1', [ctx.orgId]);
      on('2026-03-12');
      expect(
        await send('PATCH', '/api/sessions/batch-uncancel', {
          sessionIds: [makeup],
          dryRun: false,
        }),
      ).toMatchObject({ status: 200, body: { updated: 1 } });
      expect((await notes()).map((n) => n.body)).toEqual([BODY]);
    });

    it('整班恢復時順手勾那堂補課：恢復那則之外，再一則講 3/4', async () => {
      const { kids, makeup } = await arranged('sessions');
      expect(await bill('2026-03-05')).toBe(2);
      await reopen('2026-03-10', [...kids], [makeup]);
      const seen = await notes();
      expect(seen).toHaveLength(2);
      expect(seen.map((n) => n.body)).toContain(BODY);
    });
  });

  it('排回的那堂自己有名單：只通知名單上的人', async () => {
    await klass('sessions');
    const [a, b] = [await enroll('王小明'), await enroll('李小華')];
    await q('update sessions set attendee_ids = $2 where id = $1', [
      await idOf('2026-03-18'),
      [a.student],
    ]);
    await end('2026-03-02');
    await reopen('2026-03-10', [a, b]);
    expect(await bill('2026-03-12')).toBe(2);
    await back('2026-03-18');
    expect((await notes()).map((n) => n.body.split('，')[0])).toEqual([
      '國三英文 3/18 的課排回來了。王小明的 3 月學費開帳時沒算到這 1 堂',
    ]);
  });

  // ── #3723：看開帳那一刻有沒有停著，不看現在 ──────────────
  describe('按堂開帳：那堂開帳時停著的沒收過，之後怎麼變都不問要不要退（#3723）', () => {
    /** 停課與恢復的紀錄也是資料庫自己的時間：補成那天，同一天照先後 */
    const stamp = (today: string) =>
      q(
        `update schedule_changes c set created_at = $2::timestamptz + (c.created_at - x.first)
           from (select min(created_at) as first from schedule_changes
                  where org_id = $1 and created_at > '2026-07-01') x
          where c.org_id = $1 and c.created_at > '2026-07-01'`,
        [ctx.orgId, at(today)],
      );
    const restore = async (today: string, day: string) => {
      on(today);
      await back(day);
      await stamp(today);
    };
    const cancelOne = async (today: string, day: string) => {
      on(today);
      expect(await send('POST', `/api/sessions/${await idOf(day)}/cancel`, {})).toMatchObject({
        status: 200,
      });
      await stamp(today);
    };
    const closed = async (today: string) => {
      await end(today);
      await stamp(today);
    };
    /** 3/2 收班、3/10 恢復，還沒排回任何一堂 */
    const reopened = async (...names: string[]) => {
      await klass('sessions');
      const kids = [];
      for (const name of names) kids.push(await enroll(name));
      await closed('2026-03-02');
      await reopen('2026-03-10', kids);
      return kids;
    };
    const askedWho = async () =>
      (await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [fx.klass] })).map((r) => [
        r.date,
        r.studentId,
      ]);

    it('開帳後才排回、之後又停課：不問', async () => {
      await reopened('小明');
      expect(await bill('2026-03-12')).toBe(1);
      await restore('2026-03-13', '2026-03-18');
      await cancelOne('2026-03-14', '2026-03-18');
      expect(await asked()).toEqual([]);
    });

    it('開帳前就排回、之後又停課：收過了，要問', async () => {
      await reopened('小明');
      await restore('2026-03-11', '2026-03-18');
      expect(await bill('2026-03-12')).toBe(1);
      await cancelOne('2026-03-14', '2026-03-18');
      expect(await asked()).toEqual(['2026-03-18']);
    });

    it.each([
      ['開帳後才排回：不問', '2026-03-12', '2026-03-13', false],
      ['開帳前就排回：要問', '2026-03-13', '2026-03-12', true],
    ] as const)('那堂有名單、沒勾到他，%s', async (_label, billedOn, backOn, ask) => {
      const [a, b] = await reopened('王小明', '李小華');
      await q('update sessions set attendee_ids = $2 where id = $1', [
        await idOf('2026-03-18'),
        [a!.student],
      ]);
      if (billedOn < backOn) expect(await bill(billedOn)).toBe(2);
      await restore(backOn, '2026-03-18');
      if (billedOn > backOn) expect(await bill(billedOn)).toBe(2);
      expect(await askedWho()).toEqual(ask ? [['2026-03-18', b!.student]] : []);
    });

    it('開帳後排回、班又收又恢復：不問；再排回那堂時通知', async () => {
      const kids = await reopened('小明');
      expect(await bill('2026-03-12')).toBe(1);
      await restore('2026-03-13', '2026-03-18');
      await closed('2026-03-14');
      await reopen('2026-03-16', kids);
      expect(await asked()).toEqual([]);
      await q('delete from notifications where org_id = $1', [ctx.orgId]);
      await restore('2026-03-17', '2026-03-18');
      expect((await notes()).map((n) => n.body.split('的 3 月')[0])).toEqual([
        '國三英文 3/18 的課排回來了。小明',
      ]);
    });

    describe('開帳之後另外補收過：照問，並把那筆補收寫出來', () => {
      /** 從「手動開一張」補收：新的帳單，不帶報名與月份 */
      const recharge = async (
        today: string,
        student: string,
        item: { type?: string; amount?: number; note?: string } = {},
      ) => {
        on(today);
        const res = await send('POST', '/api/invoices', {
          studentId: student,
          items: [{ type: 'adjustment', amount: 500, ...item }],
        });
        expect(res).toMatchObject({ status: 201 });
        const id = res.body['data'].id as string;
        await q('update invoices set created_at = $2 where id = $1', [id, at(today)]);
        await q('update invoice_items set created_at = $2 where invoice_id = $1', [id, at(today)]);
        return id;
      };
      const list = async () => {
        const { status, body } = await send('GET', '/api/cancelled-unmade');
        expect(status).toBe(200);
        return body;
      };
      const days = (body: Record<string, any>) =>
        body['data'].map((r: { date: string; maybePaid: boolean }) => [r.date, r.maybePaid]);
      /** 3/12 開帳、3/13 排回 3/18、3/14 又停課；中間那天補收 */
      const paidThenCancelled = async (item?: Parameters<typeof recharge>[2]) => {
        const [kid] = await reopened('小明');
        expect(await bill('2026-03-12')).toBe(1);
        await restore('2026-03-13', '2026-03-18');
        const extra = await recharge('2026-03-13', kid!.student, item);
        await cancelOne('2026-03-14', '2026-03-18');
        return { kid: kid!, extra };
      };

      it.each([
        ['調整、有說明', { note: '3/18 補收' }, '3/18 補收'],
        ['學費（表單預設）、沒寫說明', { type: 'tuition' }, null],
      ] as const)('排回後補收、又停課，類型選%s：列出來', async (_label, item, note) => {
        const { extra } = await paidThenCancelled(item);
        const body = await list();
        expect(days(body)).toContainEqual(['2026-03-18', true]);
        expect(body['money'][0].recharges).toEqual([
          {
            invoiceId: extra,
            issuedAt: '2026-03-13',
            total: 500,
            netPaid: 0,
            amount: 500,
            note,
            refunds: [],
          },
        ]);
      });

      it('補收過的，存退錢與存不退都收', async () => {
        const { kid } = await paidThenCancelled();
        const sid = await idOf('2026-03-18');
        expect(
          await send('POST', '/api/cancelled-unmade/decisions', {
            choice: 'keep',
            reason: '補收的是別堂',
            rows: [{ enrollmentId: kid.id, sessionIds: [sid] }],
          }),
        ).toMatchObject({ status: 201 });
        expect(days(await list())).not.toContainEqual(['2026-03-18', true]);
      });

      it('恢復當下就補收、課還沒排回：列；補課排了又取消：也列', async () => {
        await klass('sessions');
        const kid = await enroll('小明');
        await closed('2026-03-02');
        expect(await bill('2026-03-05')).toBe(1);
        await reopen('2026-03-10', [kid]);
        expect(await asked()).toEqual([]);
        await recharge('2026-03-11', kid.student);
        expect(days(await list())).toContainEqual(['2026-03-04', true]);

        const made = await send('POST', '/api/sessions', {
          classId: fx.klass,
          sessionDate: '2026-03-13',
          startTime: '18:00',
          endTime: '20:00',
          makeupForSessionId: await idOf('2026-03-04'),
          attendeeIds: [kid.student],
        });
        expect(made).toMatchObject({ status: 201 });
        expect(days(await list())).not.toContainEqual(['2026-03-04', true]);
        const makeupId = (
          await q<{ id: string }>(
            'select id from sessions where class_id = $1 and makeup_for_session_id is not null',
            [fx.klass],
          )
        )[0]!.id;
        expect(await send('POST', `/api/sessions/${makeupId}/cancel`, {})).toMatchObject({
          status: 200,
        });
        expect(days(await list())).toContainEqual(['2026-03-04', true]);
      });

      it('有別的補收，這堂再排回：「沒算進學費」的通知照發', async () => {
        const [kid] = await reopened('小明');
        expect(await bill('2026-03-12')).toBe(1);
        await recharge('2026-03-13', kid!.student, { note: '別班的' });
        await restore('2026-03-14', '2026-03-18');
        expect((await notes()).map((n) => n.title)).toEqual(['國三英文有 1 堂沒算進 3 月學費']);
      });

      it('不算的：雜項、寫了月份的、記在別筆報名的、學費開帳以前收的、別的學生的', async () => {
        const [kid, other] = await reopened('小明', '小華');
        await recharge('2026-03-11', kid!.student);
        expect(await bill('2026-03-12')).toBe(2);
        await recharge('2026-03-13', kid!.student, { type: 'misc' });
        const monthly = await recharge('2026-03-13', kid!.student);
        await q("update invoice_items set period_month = '2026-05-01' where invoice_id = $1", [
          monthly,
        ]);
        const named = await recharge('2026-03-13', kid!.student);
        await q('update invoice_items set enrollment_id = $2 where invoice_id = $1', [
          named,
          other!.id,
        ]);
        expect(await asked()).toEqual([]);
        await recharge('2026-03-13', other!.student);
        expect(new Set((await askedWho()).map((x) => x[1]))).toEqual(new Set([other!.student]));
      });

      it('手動開的帳單：同一張同時開的加收不算補收；之後才在同一張加的算', async () => {
        const [kid] = await reopened('小明');
        on('2026-03-12');
        const made = await send('POST', '/api/invoices', {
          studentId: kid!.student,
          items: [
            { type: 'tuition', enrollmentId: kid!.id, periodMonth: '2026-03-01', amount: 3000 },
            { type: 'adjustment', amount: 500 },
          ],
        });
        expect(made).toMatchObject({ status: 201 });
        const id = made.body['data'].id as string;
        // 真的流程先寫帳單、再另一次寫明細：帳單要早一點點
        const [t] = await q<{ later: boolean }>(
          `select bool_and(ii.created_at > i.created_at) as later
             from invoices i join invoice_items ii on ii.invoice_id = i.id where i.id = $1`,
          [id],
        );
        expect(t).toEqual({ later: true });
        await q('update invoices set created_at = $2 where id = $1', [id, at('2026-03-12')]);
        await q(
          "update invoice_items set created_at = $2::timestamptz + interval '1 second' where invoice_id = $1",
          [id, at('2026-03-12')],
        );
        // 3/4 在停著那段，這張沒收到它
        expect(await asked()).not.toContain('2026-03-04');

        on('2026-03-13');
        expect(
          await send('POST', `/api/invoices/${id}/items`, { type: 'adjustment', amount: 500 }),
        ).toMatchObject({ status: 201 });
        await q(
          "update invoice_items set created_at = $2 where invoice_id = $1 and created_at > '2026-07-01'",
          [id, at('2026-03-13')],
        );
        expect(days(await list())).toContainEqual(['2026-03-04', true]);
      });

      it('補收那張作廢了：不列', async () => {
        const { extra } = await paidThenCancelled();
        expect(await asked()).toContain('2026-03-18');
        expect(await send('POST', `/api/invoices/${extra}/void`, { reason: '開錯' })).toMatchObject(
          { status: 200 },
        );
        expect(await asked()).toEqual([]);
      });

      it('補收之後因 3/11 退過 500：3/18 那列看得到；那筆撤回就不寫', async () => {
        const { kid } = await paidThenCancelled();
        const body = await list();
        const m = body['money'][0];
        expect(
          await send('POST', '/api/cancelled-unmade/decisions', {
            choice: 'refund',
            reason: '停課',
            rows: [
              {
                enrollmentId: kid.id,
                invoiceId: m.invoiceId,
                sessionIds: [await idOf('2026-03-11')],
                amount: 500,
                expected: { total: m.total, netPaid: m.netPaid },
              },
            ],
          }),
        ).toMatchObject({ status: 201 });
        const after = await list();
        expect(days(after)).toContainEqual(['2026-03-18', true]);
        expect(after['money'][0].recharges[0].refunds).toEqual([
          { date: '2026-03-11', amount: 500 },
        ]);
        await q(
          'update refund_actions set revoked_at = now(), money_returned = false where org_id = $1',
          [ctx.orgId],
        );
        expect((await list())['money'][0].recharges[0].refunds).toEqual([]);
      });

      it('只有課務權限：看得到要請財務看，沒有補收的金額與說明', async () => {
        await paidThenCancelled({ note: '3/18 補收' });
        ctx.permissions = ['manage_courses'];
        const body = await list();
        expect(days(body)).toContainEqual(['2026-03-18', true]);
        expect(Object.keys(body)).toEqual(['data']);
        // 一鍵一鍵列：之後加欄位要先想過課務能不能看
        expect(Object.keys(body['data'][0]).sort()).toEqual(
          [
            'billingMode',
            'classId',
            'className',
            'date',
            'enrollmentId',
            'invoiceId',
            'makeupLeaveAt',
            'makeupSessionId',
            'maybePaid',
            'periodKey',
            'periodLabel',
            'sessionDate',
            'sessionId',
            'source',
            'startTime',
            'studentId',
            'studentName',
          ].sort(),
        );
        expect(JSON.stringify(body)).not.toContain('補收');
      });
    });

    describe('收班時補建的課（沒有停課紀錄，排回後也看不出是補建的）', () => {
      afterEach(() => q('delete from schedules where class_id = $1', [fx.klass]));

      it.each([
        ['整班恢復時順手排回、之後才開帳：收過了，要問', 'reopen', true],
        ['恢復後單獨排回、之後才開帳：收過了，要問', 'before', true],
        ['開帳後才排回：不問', 'after', false],
      ] as const)('%s', async (_label, when, ask) => {
        await klass('sessions');
        await q(
          `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
           values ($1, 3, '18:00', '20:00', '2025-09-01')`,
          [fx.klass],
        );
        const kid = await enroll('小明');
        // 3/25 還沒排：收班時才補建
        const day = '2026-03-25';
        await q('delete from sessions where class_id = $1 and session_date = $2', [fx.klass, day]);
        await closed('2026-03-02');
        const built = await idOf(day);
        expect(
          await q('select class_end_run_id is not null as built from sessions where id = $1', [
            built,
          ]),
        ).toEqual([{ built: true }]);
        await reopen('2026-03-10', [kid], when === 'reopen' ? [built] : []);
        await stamp('2026-03-10');
        if (when === 'before') await restore('2026-03-11', day);
        expect(await bill('2026-03-12')).toBe(1);
        if (when === 'after') await restore('2026-03-13', day);
        await cancelOne('2026-03-14', day);
        expect((await asked()).includes(day)).toBe(ask);
      });
    });
  });

  it('帳單的分校跟班不同：發給帳單那間的財務，班那間的不發', async () => {
    await klass('sessions');
    const kid = await enroll('王小明');
    await end('2026-03-02');
    expect(await bill('2026-03-05')).toBe(1);
    await q('update invoices set campus_id = $2 where org_id = $1', [ctx.orgId, fx.other]);
    await reopen('2026-03-10', [kid]);
    expect((await notes()).map((n) => n.to)).toEqual(['分校財務']);
  });

  it('通知發不出去：恢復與排回照樣成功', async () => {
    await klass('sessions');
    const kid = await enroll('王小明');
    await end('2026-03-02');
    expect(await bill('2026-03-05')).toBe(1);
    ctx.brokenNotify = true;
    await reopen('2026-03-10', [kid]);
    await q('update invoices set created_at = $2 where org_id = $1', [ctx.orgId, at('2026-03-12')]);
    await q(
      'update invoice_items set priced_at = $2 where invoice_id in (select id from invoices where org_id = $1)',
      [ctx.orgId, at('2026-03-12')],
    );
    on('2026-03-12');
    await back('2026-03-18');
    expect(await notes()).toEqual([]);
    expect(
      await q('select status::text as status from sessions where id = $1', [
        await idOf('2026-03-18'),
      ]),
    ).toEqual([{ status: 'scheduled' }]);
  });
});
