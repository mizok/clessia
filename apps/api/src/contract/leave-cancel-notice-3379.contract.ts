import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN, SEED_STAFF_USER } from '../test-utils/seed-borrow';

/**
 * **刪假或縮短假單 → 通知釋出那幾堂的老師，原通知標「已取消」**（擁有者 12-25 R43，#3379），對真的本機 DB 跑。
 *
 * 甲班三堂（明天、後天、大後天）老師 A，大後天那堂由老師 B 代課；乙班後天一堂，老師 B。昨天另有一堂甲班已上完。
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
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set(
        'supabase',
        createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never),
      );
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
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

run('刪假、縮短假單通知老師（#3379）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;

  const today = getCurrentTaipeiDateString();
  const [PAST, D1, D2, D3] = [-1, 1, 2, 3].map((n) => addDaysToDateString(today, n)) as [
    string,
    string,
    string,
    string,
  ];
  const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  const fx = { student: '', a1: '', a3: '', teacherA: '', teacherB: '' };

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    const teachers = await q<{ user_id: string }>(
      `select user_id from user_roles where role = 'teacher' and ${SEED_STAFF_USER} order by user_id limit 2`,
    );
    fx.teacherA = teachers[0]!.user_id;
    fx.teacherB = teachers[1]!.user_id;
    ctx.orgId = await one('insert into organizations (name) values ($1)', [
      '#3379 契約：取消請假通知',
    ]);
    const org = ctx.orgId;
    const campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [org]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [org]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [org, campus, subject],
    );
    const staff = (userId: string, name: string) =>
      one('insert into staff (org_id, user_id, display_name) values ($1, $2, $3)', [
        org,
        userId,
        name,
      ]);
    const staffA = await staff(fx.teacherA, '老師 A');
    const staffB = await staff(fx.teacherB, '老師 B');
    fx.student = await one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
      org,
      '王小明',
    ]);
    const klass = async (name: string, teacher: string) => {
      const id = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [org, campus, course, name],
      );
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from)
         values ($1, 1, '18:00', '19:00', $2, '2020-01-01')`,
        [id, teacher],
      );
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2020-01-01')`,
        [org, id, fx.student],
      );
      return id;
    };
    const k1 = await klass('甲班', staffA);
    const k2 = await klass('乙班', staffB);
    const session = async (classId: string, date: string, teacher: string) => {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time)
         values ($1, 'session', '課', $2, '18:00', '19:00')`,
        [org, date],
      );
      return one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, teacher_id, event_id)
         values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'assigned', $4, $5)`,
        [org, classId, date, teacher, event],
      );
    };
    await session(k1, PAST, staffA);
    fx.a1 = await session(k1, D1, staffA);
    await session(k1, D2, staffA);
    fx.a3 = await session(k1, D3, staffB);
    await session(k2, D2, staffB);
    app = (await import('../index')).default as never;
  }, 120_000);

  const reset = async () => {
    for (const table of [
      'notifications',
      'attendance_records',
      'leave_request_sessions',
      'leave_requests',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  };
  beforeEach(reset);

  afterAll(async () => {
    if (!ctx.orgId) return;
    await reset();
    await q('update sessions set event_id = null where org_id = $1', [ctx.orgId]);
    await q('delete from schedules where class_id in (select id from classes where org_id = $1)', [
      ctx.orgId,
    ]);
    for (const table of [
      'events',
      'sessions',
      'enrollments',
      'students',
      'classes',
      'courses',
      'subjects',
      'staff',
      'campuses',
      'audit_logs',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      `/api/leaves${path}`,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return res;
  };
  const leave = async (startDate: string, endDate: string, sessionIds?: string[]) =>
    (
      (await (
        await send('POST', '', { studentId: fx.student, startDate, endDate, sessionIds })
      ).json()) as { id: string }
    ).id;
  /** `A｜標題`，依寫入順序 */
  const notices = async () =>
    (
      await q<{ user_id: string; title: string }>(
        `select user_id, payload->>'title' as title from notifications
          where org_id = $1 and kind = 'leave_for_my_class' order by title, user_id`,
        [ctx.orgId],
      )
    )
      .map((n) => `${n.user_id === fx.teacherA ? 'A' : 'B'}｜${n.title}`)
      .sort();

  it('整張刪掉：每班老師各一則，原通知標「已取消」、不刪', async () => {
    const id = await leave(D1, D2);
    await send('DELETE', `/${id}?mode=full`);
    expect(await notices()).toEqual(
      [
        `A｜已取消：王小明（甲班）請假 ${md(D1)} 等 2 堂`,
        `A｜王小明（甲班）${md(D1)} 等 2 堂不請假了，會來上課`,
        `B｜已取消：王小明（乙班）請假 ${md(D2)}`,
        `B｜王小明（乙班）${md(D2)}不請假了，會來上課`,
      ].sort(),
    );
  });

  it('縮短：只通知釋出那一堂的老師（含代課），原通知不動；延長回來再通知；再全刪才標已取消', async () => {
    const id = await leave(D1, D3);
    const original = [
      `A｜王小明（甲班）請假 ${md(D1)} 等 3 堂`,
      `B｜王小明（甲班）請假 ${md(D1)} 等 3 堂`,
      `B｜王小明（乙班）請假 ${md(D2)}`,
    ];
    const freed = `王小明（甲班）${md(D3)}不請假了，會來上課`;
    await send('PATCH', `/${id}`, { endDate: D2 });
    expect(await notices()).toEqual([...original, `A｜${freed}`, `B｜${freed}`].sort());

    await send('PATCH', `/${id}`, { endDate: D3 });
    const again = `王小明（甲班）請假 ${md(D3)}`;
    expect(await notices()).toEqual(
      [...original, `A｜${freed}`, `B｜${freed}`, `A｜${again}`, `B｜${again}`].sort(),
    );

    // 同一堂第二次取消也要再發一則
    await send('PATCH', `/${id}`, { endDate: D2 });
    expect((await notices()).filter((n) => n.endsWith(freed))).toHaveLength(4);

    await send('DELETE', `/${id}?mode=full`);
    const after = await notices();
    expect(after.filter((n) => n.includes('｜王小明') && n.includes('請假 '))).toEqual([]);
    expect(after.filter((n) => n.includes('已取消：'))).toHaveLength(5);
  });

  it('從頭縮短、再延長回來：原通知的鍵不會吃掉新的一則', async () => {
    const id = await leave(D1, D2);
    await send('PATCH', `/${id}`, { startDate: D2 });
    await send('PATCH', `/${id}`, { startDate: D1 });
    expect(await notices()).toContain(`A｜王小明（甲班）請假 ${md(D1)}`);
  });

  it('已上完的堂不發；跨到未來的只列還沒上完的', async () => {
    const done = await leave(PAST, PAST);
    await send('DELETE', `/${done}?mode=full`);
    expect((await notices()).filter((n) => n.includes('會來上課'))).toEqual([]);

    await reset();
    const mixed = await leave(PAST, D1);
    await send('DELETE', `/${mixed}?mode=full`);
    expect((await notices()).filter((n) => n.includes('會來上課'))).toEqual([
      `A｜王小明（甲班）${md(D1)}不請假了，會來上課`,
    ]);
  });

  it('進行中的假提早結束：通知今天起釋出的堂，原通知不標已取消', async () => {
    const id = await leave(PAST, D1);
    await send('DELETE', `/${id}?mode=truncate`);
    expect(await notices()).toEqual(
      [
        `A｜王小明（甲班）請假 ${md(PAST)} 等 2 堂`,
        `A｜王小明（甲班）${md(D1)}不請假了，會來上課`,
      ].sort(),
    );
  });

  it('勾堂次的假拿掉一堂：只通知那一堂', async () => {
    const id = await leave(D1, D3, [fx.a1, fx.a3]);
    await send('PATCH', `/${id}`, { sessionIds: [fx.a1] });
    const freed = `王小明（甲班）${md(D3)}不請假了，會來上課`;
    expect((await notices()).filter((n) => n.includes('會來上課'))).toEqual([
      `A｜${freed}`,
      `B｜${freed}`,
    ]);
  });
});
