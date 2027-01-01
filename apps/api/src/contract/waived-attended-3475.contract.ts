import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **不收的堂，後來記成有來（R22，#3475）**：帳單不動，通知帳單那間分校有 `manage_finance` 的管理員；
 * 行政當下看到提示。走真的路由與 PostgREST，每個會寫出「出席」的入口各一則。
 *
 * 課都在 C1，帳單都開在 C2：收件人只看帳單的分校。C1 財務、兩間的櫃檯（沒有財務權限）不收。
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

const ctx = { orgId: '', userId: '', roles: ['admin'] as string[], brokenNotify: false };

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
      set('roles', ctx.roles);
      set('permissions', ctx.roles.includes('admin') ? [...PERMISSIONS] : []);
      set('activeRole', ctx.roles[0]);
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId, pg as never));
      set('campusScope', null);
      set('auth', { pool: pg });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('不收的堂後來記成有來（#3475）', () => {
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
  const today = getCurrentTaipeiDateString();
  const day = (n: number) => addDaysToDateString(today, n);
  const label = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
  const START = day(-90);
  const fx = { c1: '', c2: '', course: '', staff: '', klass: '', kid: '', enrollment: '' };
  const who: Record<string, string> = {};
  const users: string[] = [];

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name, attendance_responsible) values ('#3475 契約：不收的堂有來', 'teacher')",
      [],
    );
    // 點名方式不用設：新分校預設一直是刷卡
    const campus = (name: string) =>
      one('insert into campuses (org_id, name) values ($1, $2)', [ctx.orgId, name]);
    fx.c1 = await campus('C1');
    fx.c2 = await campus('C2');
    fx.staff = await one(
      "insert into staff (org_id, user_id, display_name, status) values ($1, $2, '王主任', 'active')",
      [ctx.orgId, ctx.userId],
    );
    await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [fx.staff, fx.c1]);
    who[ctx.userId] = '王主任';
    for (const [name, permissions, campusId] of [
      ['C1 財務', ['manage_finance'], fx.c1],
      ['C1 櫃檯', ['basic_operations', 'manage_students'], fx.c1],
      ['C2 財務', ['manage_finance'], fx.c2],
      ['C2 櫃檯', ['basic_operations', 'manage_students'], fx.c2],
    ] as const) {
      const { user } = (await auth.api.createUser({
        body: { email: `c3475-${randomUUID()}@example.com`, name },
      })) as { user: { id: string } };
      users.push(user.id);
      who[user.id] = name;
      await q("insert into user_roles (user_id, role, permissions) values ($1, 'admin', $2)", [
        user.id,
        JSON.stringify(permissions),
      ]);
      const row = await one(
        "insert into staff (org_id, user_id, display_name, status) values ($1, $2, $3, 'active')",
        [ctx.orgId, user.id, name],
      );
      await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [row, campusId]);
    }
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.c1, subject],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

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
    'attendance_records',
    'daily_checkins',
    'leave_requests',
    'schedule_changes',
    'sessions',
    'events',
    'enrollments',
    'students',
    'classes',
  ];

  beforeEach(async () => {
    ctx.roles = ['admin'];
    ctx.brokenNotify = false;
    await wipe(PER_TEST);
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二數學')",
      [ctx.orgId, fx.c1, fx.course],
    );
    fx.kid = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J2')", [
      ctx.orgId,
    ]);
    fx.enrollment = await enroll(START, null);
  });

  afterAll(async () => {
    if (ctx.orgId) {
      await wipe(PER_TEST);
      await q(
        'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
        [ctx.orgId],
      );
      for (const table of ['staff', 'courses', 'subjects', 'campuses', 'audit_logs']) {
        await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
      }
      await q('delete from organizations where id = $1', [ctx.orgId]);
    }
    if (users.length > 0) await q('delete from user_roles where user_id = any($1)', [users]);
    for (const id of users) await (await auth.$context).internalAdapter.deleteUser(id);
  }, 120_000);

  const enroll = (from: string, to: string | null, status = 'active') =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount,
                                effective_from, effective_to)
       values ($1, $2, $3, $4, 'monthly', 3000, $5, $6)`,
      [ctx.orgId, fx.klass, fx.kid, status, from, to],
    );
  const session = async (
    date: string,
    over: { status?: string; start?: string; end?: string; of?: string; only?: string[] } = {},
  ) => {
    const { status = 'scheduled', start = '18:00', end = '20:00' } = over;
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, $3, $4, $5)`,
      [ctx.orgId, date, start, end, fx.c1],
    );
    const id = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, teacher_id,
                             assignment_status, event_id, makeup_for_session_id, attendee_ids)
       values ($1, $2, $3, $4, $5, $6, $7, 'assigned', $8, $9, $10)`,
      [
        ctx.orgId,
        fx.klass,
        date,
        start,
        end,
        status,
        fx.staff,
        event,
        over.of ?? null,
        over.only ?? null,
      ],
    );
    return { id, event, date };
  };
  /** 那堂不收：開在 C2 的帳單，少收 `amount` */
  const waive = async (sessionId: string, amount = 375, enrollment = fx.enrollment) => {
    const invoice = await one(
      'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
      [ctx.orgId, fx.c2, fx.kid],
    );
    const item = await one(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, waiver_role)
       values ($1, 'adjustment', $2, $3, 'waive')`,
      [invoice, enrollment, -375],
    );
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id, adjustment_item_id)
       values ($1, $2, $3, 'refund', $4, $5, $6)`,
      [ctx.orgId, enrollment, sessionId, amount, invoice, item],
    );
    return invoice;
  };
  const mark = (event: string, status: string, replaced: string | null = null) =>
    one(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by, recorded_by_role,
                                       replaced_status, replaced_by, replaced_by_role)
       values ($1, $2, $3, $4, $5, 'admin', $6, $7, $8)`,
      [
        ctx.orgId,
        event,
        fx.kid,
        status,
        ctx.userId,
        replaced,
        replaced && ctx.userId,
        replaced && 'admin',
      ],
    );
  const leave = (date: string, start: string | null = null, end: string | null = null) =>
    one(
      `insert into leave_requests (org_id, student_id, start_date, end_date, start_time, end_time,
                                   submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, $4, $5, $6, 'admin')`,
      [ctx.orgId, fx.kid, date, start, end, ctx.userId],
    );
  const card = (date: string) =>
    q(
      `insert into daily_checkins (org_id, student_id, checkin_date, campus_id, checked_in_at, checked_in_by)
       values ($1, $2, $3, $4, ($3::date + time '17:50') at time zone 'Asia/Taipei', $5)`,
      [ctx.orgId, fx.kid, date, fx.c1, ctx.userId],
    );
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    );
    const text = await res.text();
    expect(res.status, text).toBeLessThan(300);
    return JSON.parse(text || '{}') as Record<string, unknown>;
  };
  const batch = (event: string, status: string) =>
    call('PATCH', '/api/attendance/batch', {
      eventId: event,
      updates: [{ studentId: fx.kid, status }],
    });
  const status = async (event: string) =>
    (
      await q<{ status: string }>(
        'select status from attendance_records where event_id = $1 and student_id = $2',
        [event, fx.kid],
      )
    )[0]?.status;
  const notes = async () =>
    (
      await q<{ user_id: string; payload: { title: string; body: string; url: string } }>(
        `select user_id, payload from notifications
          where org_id = $1 and kind::text = 'waived_session_attended'`,
        [ctx.orgId],
      )
    )
      .map((n) => ({ to: who[n.user_id], ...n.payload }))
      // 借來的 seed 管理員是全權限、全分校，每則都收；只看這裡建的人
      .filter((n) => n.to !== '王主任');
  const expected = (date: string, invoice: string) => [
    {
      to: 'C2 財務',
      title: '不收的堂，後來記成有來',
      body: `小明 · 國二數學 ${label(date)} · 這堂之前已經不收，帳單沒有加錢。要不要收由你決定`,
      url: `/admin/payments?invoice=${invoice}`,
    },
  ];

  it('點名整批存：只有帳單那間分校的財務收到，行政看到名字、沒有金額；帳單不動；再存一次、改回再改都不重發', async () => {
    const s = await session(day(-3));
    const invoice = await waive(s.id);
    expect((await batch(s.event, 'absent'))['waivedNames']).toBeUndefined();
    expect(await notes()).toEqual([]);

    expect((await batch(s.event, 'present'))['waivedNames']).toEqual(['小明']);
    expect(await notes()).toEqual(expected(s.date, invoice));
    expect(
      await q('select amount::int from invoice_items where invoice_id = $1', [invoice]),
    ).toEqual([{ amount: -375 }]);

    expect((await batch(s.event, 'present'))['waivedNames']).toBeUndefined();
    await batch(s.event, 'absent');
    await batch(s.event, 'present');
    expect(await notes()).toHaveLength(1);
  });

  it('老師點名：財務照樣收到，老師的回應沒有名字', async () => {
    const s = await session(today);
    const invoice = await waive(s.id);
    ctx.roles = ['teacher'];
    expect(await batch(s.event, 'present')).not.toHaveProperty('waivedNames');
    expect(await notes()).toEqual(expected(s.date, invoice));
  });

  it('退費前就是出席的，重存一次點名、改備註都不通知', async () => {
    const s = await session(day(-3));
    const record = await mark(s.event, 'present');
    await waive(s.id);
    expect(await batch(s.event, 'present')).not.toHaveProperty('waivedNames');
    await call('PATCH', `/api/attendance/${record}`, { status: 'present', note: '早退' });
    expect(await notes()).toEqual([]);
  });

  it('新增一筆出席、把缺席改成出席：都通知；新增缺席不通知', async () => {
    const [a, b, c] = [await session(day(-3)), await session(day(-4)), await session(day(-5))];
    const [ia, ib] = [await waive(a.id), await waive(b.id)];
    await waive(c.id);
    await call('POST', '/api/attendance', {
      eventId: c.event,
      studentId: fx.kid,
      status: 'absent',
    });
    expect(await notes()).toEqual([]);
    await call('POST', '/api/attendance', {
      eventId: a.event,
      studentId: fx.kid,
      status: 'present',
    });
    expect(await notes()).toEqual(expected(a.date, ia));
    await call('PATCH', `/api/attendance/${await mark(b.event, 'absent')}`, { status: 'present' });
    expect((await notes()).map((n) => n.url).sort()).toEqual(
      [ia, ib].map((id) => `/admin/payments?invoice=${id}`).sort(),
    );
  });

  it('行政補登到班：通知，回應寫是哪一堂；沒勾的、照收的不算', async () => {
    const date = day(-2);
    const a = await session(date);
    const b = await session(date, { start: '14:00', end: '15:00' });
    const keep = await session(date, { start: '10:00', end: '11:00' });
    const invoice = await waive(a.id);
    await waive(b.id);
    await waive(keep.id, 0);
    const res = await call('POST', '/api/daily-checkins', {
      studentId: fx.kid,
      campusId: fx.c1,
      checkinDate: date,
      source: 'manual',
      sessionIds: [a.id, keep.id],
    });
    expect(res['waivedSessionIds']).toEqual([a.id]);
    expect(await status(keep.event)).toBe('present');
    expect(await notes()).toEqual(expected(date, invoice));
  });

  it('本來就有來、後來退了那堂，再補卡：不提示也不通知', async () => {
    const s = await session(day(-2));
    await mark(s.event, 'present');
    await waive(s.id);
    const res = await call('POST', '/api/daily-checkins', {
      studentId: fx.kid,
      campusId: fx.c1,
      checkinDate: s.date,
      source: 'manual',
      sessionIds: [s.id],
    });
    expect(res).not.toHaveProperty('waivedSessionIds');
    expect(await notes()).toEqual([]);
  });

  it('今天的課還沒人開過課表（打卡時才建 event）：提示和通知都有', async () => {
    const s = await session(today, { start: '00:00', end: '23:59' });
    const invoice = await waive(s.id);
    await q('update sessions set event_id = null where id = $1', [s.id]);
    await q('delete from events where id = $1', [s.event]);
    const res = await call('POST', '/api/daily-checkins', {
      studentId: fx.kid,
      campusId: fx.c1,
      checkinDate: today,
      source: 'manual',
      sessionIds: [s.id],
    });
    expect(res['waivedSessionIds']).toEqual([s.id]);
    expect(await notes()).toEqual(expected(today, invoice));
  });

  it('掃到班卡：通知照發，回應不帶（學生看得到畫面）', async () => {
    const s = await session(today, { start: '00:00', end: '23:59' });
    const invoice = await waive(s.id);
    const code = `CK1-${randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`;
    await q('insert into checkin_cards (org_id, student_id, code) values ($1, $2, $3)', [
      ctx.orgId,
      fx.kid,
      code,
    ]);
    try {
      const res = await call('POST', '/api/daily-checkins', {
        cardCode: code,
        campusId: fx.c1,
        checkinDate: today,
        source: 'scan',
      });
      expect(await status(s.event)).toBe('present');
      expect(res).not.toHaveProperty('waivedSessionIds');
      expect(await notes()).toEqual(expected(today, invoice));
    } finally {
      await q('delete from checkin_cards where org_id = $1', [ctx.orgId]);
    }
  });

  it('老師按「他到了」：通知', async () => {
    const s = await session(today, { start: '00:00', end: '23:59' });
    const invoice = await waive(s.id);
    ctx.roles = ['teacher'];
    const res = await call('POST', `/api/attendance/roster/${s.event}/check-in`, {
      studentId: fx.kid,
    });
    expect(Object.keys(res).some((k) => k.startsWith('waived'))).toBe(false);
    expect(await notes()).toEqual(expected(today, invoice));
  });

  it('停課退過錢、之後恢復上課，照當天的卡補成出席：通知', async () => {
    const s = await session(day(-1), { status: 'cancelled' });
    const invoice = await waive(s.id);
    await card(s.date);
    await call('PATCH', '/api/sessions/batch-uncancel', { sessionIds: [s.id], dryRun: false });
    expect(await status(s.event)).toBe('present');
    expect(await notes()).toEqual(expected(s.date, invoice));
  });

  it('停課退過錢、之後補課他有來：通知，日期寫補課那天', async () => {
    const off = await session(day(-6), { status: 'cancelled' });
    const invoice = await waive(off.id);
    const makeup = await session(day(-2), { of: off.id, only: [fx.kid] });
    await batch(makeup.event, 'present');
    expect(await notes()).toEqual(expected(makeup.date, invoice));
  });

  it('刪掉請假，還原成出席、或照卡補成出席：都通知；還原成缺席不通知', async () => {
    const [a, b, c] = [await session(day(-3)), await session(day(-4)), await session(day(-5))];
    const [ia, ib] = [await waive(a.id), await waive(b.id)];
    await waive(c.id);
    await mark(a.event, 'on_leave', 'present');
    await mark(b.event, 'on_leave');
    await card(b.date);
    await mark(c.event, 'on_leave', 'absent');
    for (const s of [a, b, c]) {
      await call('DELETE', `/api/leaves/${await leave(s.date)}?mode=full`);
    }
    expect([await status(a.event), await status(b.event), await status(c.event)]).toEqual([
      'present',
      'present',
      'absent',
    ]);
    expect((await notes()).map((n) => n.url).sort()).toEqual(
      [ia, ib].map((id) => `/admin/payments?invoice=${id}`).sort(),
    );
  });

  it('改短請假，拿掉的那天還原成出席：通知', async () => {
    const s = await session(day(-2));
    const invoice = await waive(s.id);
    await mark(s.event, 'on_leave', 'present');
    const id = await leave(day(-3));
    await q('update leave_requests set end_date = $2 where id = $1', [id, day(-2)]);
    await call('PATCH', `/api/leaves/${id}`, { startDate: day(-3), endDate: day(-3) });
    expect(await status(s.event)).toBe('present');
    expect(await notes()).toEqual(expected(s.date, invoice));
  });

  it('請假指定哪幾堂，改掉其中一堂還原成出席：只有拿掉的那堂通知', async () => {
    const [drop, keep] = [await session(day(-3)), await session(day(-2))];
    const invoice = await waive(drop.id);
    await waive(keep.id);
    await mark(drop.event, 'on_leave', 'present');
    await mark(keep.event, 'on_leave', 'present');
    const id = await leave(day(-3));
    await q('update leave_requests set end_date = $2 where id = $1', [id, day(-2)]);
    for (const s of [drop, keep]) {
      await q(
        'insert into leave_request_sessions (org_id, leave_request_id, session_id) values ($1, $2, $3)',
        [ctx.orgId, id, s.id],
      );
    }
    await call('PATCH', `/api/leaves/${id}`, { sessionIds: [keep.id] });
    expect([await status(drop.event), await status(keep.event)]).toEqual(['present', 'on_leave']);
    expect(await notes()).toEqual(expected(drop.date, invoice));
  });

  it.each([
    ['課表', () => '/api/sessions/batch-update-time'],
    ['班級頁', () => `/api/classes/${fx.klass}/sessions/batch-update-time`],
  ])('同一天改時間（%s）、假單蓋不到了，還原成出席：通知', async (_name, path) => {
    const s = await session(day(1));
    const invoice = await waive(s.id);
    await leave(s.date, '18:00', '20:00');
    await mark(s.event, 'on_leave', 'present');
    await call('PATCH', path(), {
      sessionIds: [s.id],
      startTime: '20:30',
      endTime: '21:30',
      dryRun: false,
    });
    expect(await status(s.event)).toBe('present');
    expect(await notes()).toEqual(expected(s.date, invoice));
  });

  it('退班後的堂不收、之後重報同一班來上課：算新報名的，不通知', async () => {
    await q("update enrollments set status = 'withdrawal', effective_to = $2 where id = $1", [
      fx.enrollment,
      day(-10),
    ]);
    const s = await session(day(-3));
    await waive(s.id);
    await enroll(day(-5), null);
    expect(await batch(s.event, 'present')).not.toHaveProperty('waivedNames');
    expect(await notes()).toEqual([]);
  });

  it('重報後記的不收，那堂調到重報之前才上：算舊報名的，不通知', async () => {
    await q("update enrollments set status = 'withdrawal', effective_to = $2 where id = $1", [
      fx.enrollment,
      day(-6),
    ]);
    const again = await enroll(day(-5), null);
    const s = await session(day(-8));
    await waive(s.id, 375, again);
    expect(await batch(s.event, 'present')).not.toHaveProperty('waivedNames');
    expect(await notes()).toEqual([]);
  });

  it('同一堂只有小明不收：別人有來不通知', async () => {
    const s = await session(day(-3));
    await waive(s.id);
    const other = await one(
      "insert into students (org_id, name, grade) values ($1, '小華', 'J2')",
      [ctx.orgId],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 3000, $4)`,
      [ctx.orgId, fx.klass, other, START],
    );
    await call('PATCH', '/api/attendance/batch', {
      eventId: s.event,
      updates: [
        { studentId: fx.kid, status: 'absent' },
        { studentId: other, status: 'present' },
      ],
    });
    expect(await notes()).toEqual([]);
  });

  it('沒有帳單的不收：看班的分校，連到學生', async () => {
    const s = await session(day(-3));
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount)
       values ($1, $2, $3, 'suspension', 375)`,
      [ctx.orgId, fx.enrollment, s.id],
    );
    await batch(s.event, 'present');
    expect((await notes()).map((n) => [n.to, n.url])).toEqual([
      ['C1 財務', `/admin/students/${fx.kid}`],
    ]);
  });

  it('補課上完才換補另一堂、那堂退過錢：名單先標，存檔後班的分校財務收到一則；發不出去要說（#3471）', async () => {
    const [right, wrong] = [
      await session(day(-13), { status: 'cancelled' }),
      await session(day(-12), { status: 'cancelled' }),
    ];
    const held = await session(day(-3));
    await q(
      "insert into schedule_changes (org_id, session_id, change_type) values ($1, $2, 'creation')",
      [ctx.orgId, held.id],
    );
    await mark(held.event, 'present');
    const swap = (target: string) =>
      call('PATCH', `/api/sessions/${held.id}/makeup`, {
        makeupForSessionId: target,
        attendeeIds: [fx.kid],
      });
    const linked = () =>
      q('select makeup_for_session_id as m, attendee_ids as a from sessions where id = $1', [
        held.id,
      ]);
    // 第一次指定不是換，不發
    expect(await swap(wrong.id)).toMatchObject({ financeNotified: true });
    await waive(right.id);
    const list = (
      await call('GET', `/api/sessions/${right.id}/makeup-attendees?sessionId=${held.id}`)
    )['data'];
    expect(list).toMatchObject([{ studentId: fx.kid, checked: true, refundTwice: true }]);
    // 只是看，沒有真的換
    expect(await linked()).toEqual([{ m: wrong.id, a: [fx.kid] }]);
    expect(await notes()).toEqual([]);

    expect(await swap(right.id)).toMatchObject({ financeNotified: true });
    const [from, to] = [label(wrong.date), label(right.date)];
    const note = {
      to: 'C1 財務',
      title: `${from} 停課請選「不退」`,
      body: `小明 · 國二數學 · ${to} 已經退過錢。補課換過去後，${from} 會回到「停課沒補課」，那堂請選「不退」，不然會退兩堂`,
      url: '/admin/cancelled-unmade',
    };
    expect(await notes()).toEqual([note]);
    // 再存一次不是換；換回去再換過來是新的一次，要再提醒
    await swap(right.id);
    expect(await notes()).toHaveLength(1);
    await swap(wrong.id);
    await swap(right.id);
    expect(await notes()).toEqual([note, note]);

    await swap(wrong.id);
    ctx.brokenNotify = true;
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await swap(right.id)).toMatchObject({ ok: true, financeNotified: false });
    quiet.mockRestore();
    expect(await linked()).toEqual([{ m: right.id, a: [fx.kid] }]);
  });

  /** 開帳時因停權沒收這幾堂：開在 C2 的帳單 */
  const billedWithout = async (sessionIds: string[], voided = false) => {
    const invoice = await one(
      'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
      [ctx.orgId, fx.c2, fx.kid],
    );
    await q(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month, suspended_session_ids)
       values ($1, 'tuition', $2, 2625, $3, $4)`,
      [invoice, fx.enrollment, `${today.slice(0, 7)}-01`, sessionIds],
    );
    // 作廢的帳單不能再加明細（DB 擋），所以最後才作廢
    if (voided) {
      await q(
        "update invoices set voided_at = now(), voided_by = $2, void_reason = '開錯' where id = $1",
        [invoice, ctx.userId],
      );
    }
    return invoice;
  };
  const suspended = (date: string, invoice: string) => [
    {
      to: 'C2 財務',
      title: '停權沒收的堂，後來記成有來',
      body: `小明 · 國二數學 ${label(date)} · 這堂因為停權，開帳單時就沒收，帳單沒有加錢。要不要收由你決定`,
      url: `/admin/payments?invoice=${invoice}`,
    },
  ];

  it('換補到開帳時因停權沒收的那堂：給財務的通知寫沒收過錢，不寫成退過（#3471）', async () => {
    const [right, wrong] = [
      await session(day(-13), { status: 'cancelled' }),
      await session(day(-12), { status: 'cancelled' }),
    ];
    const held = await session(day(-3));
    await q(
      "insert into schedule_changes (org_id, session_id, change_type) values ($1, $2, 'creation')",
      [ctx.orgId, held.id],
    );
    await mark(held.event, 'present');
    await billedWithout([right.id]);
    for (const target of [wrong, right]) {
      expect(
        await call('PATCH', `/api/sessions/${held.id}/makeup`, {
          makeupForSessionId: target.id,
          attendeeIds: [fx.kid],
        }),
      ).toMatchObject({ financeNotified: true });
    }
    const [from, to] = [label(wrong.date), label(right.date)];
    expect(await notes()).toEqual([
      {
        to: 'C1 財務',
        title: `${from} 停課請選「不退」`,
        body: `小明 · 國二數學 · ${to} 那堂沒收過錢。補課換過去後，${from} 會回到「停課沒補課」，那堂請選「不退」，不然等於兩堂都沒收`,
        url: '/admin/cancelled-unmade',
      },
    ]);
  });

  it('開帳時因停權沒收的堂，補登有來：寫停權沒收，不寫成退過；同一張其他堂不通知；重存不重發', async () => {
    const [s, billed] = [await session(day(-3)), await session(day(-4))];
    const invoice = await billedWithout([s.id]);
    expect(await batch(billed.event, 'present')).not.toHaveProperty('waivedNames');
    expect(await notes()).toEqual([]);
    expect((await batch(s.event, 'present'))['waivedNames']).toEqual(['小明']);
    await batch(s.event, 'absent');
    await batch(s.event, 'present');
    expect(await notes()).toEqual(suspended(s.date, invoice));
  });

  it('停權沒收的堂後來停課、補課他有來：通知，日期寫補課那天', async () => {
    const off = await session(day(-6), { status: 'cancelled' });
    const invoice = await billedWithout([off.id]);
    const makeup = await session(day(-2), { of: off.id, only: [fx.kid] });
    await batch(makeup.event, 'present');
    expect(await notes()).toEqual(suspended(makeup.date, invoice));
  });

  it('停權沒收的帳單作廢了：不通知；重開的那張有扣才通知，連到重開的', async () => {
    const s = await session(day(-3));
    await billedWithout([s.id], true);
    expect(await batch(s.event, 'present')).not.toHaveProperty('waivedNames');
    expect(await notes()).toEqual([]);
    await batch(s.event, 'absent');
    const reopened = await billedWithout([s.id]);
    await batch(s.event, 'present');
    expect(await notes()).toEqual(suspended(s.date, reopened));
  });

  it('同一堂停權沒收、又退過費：只發不收那一則', async () => {
    const s = await session(day(-3));
    await billedWithout([s.id]);
    const invoice = await waive(s.id);
    await batch(s.event, 'present');
    expect(await notes()).toEqual(expected(s.date, invoice));
  });

  it('通知壞掉：點名照樣存好', async () => {
    const s = await session(day(-3));
    await waive(s.id);
    ctx.brokenNotify = true;
    await batch(s.event, 'present');
    expect(await status(s.event)).toBe('present');
    expect(await notes()).toEqual([]);
  });
});
