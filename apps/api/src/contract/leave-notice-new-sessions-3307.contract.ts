import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { notifyLeavesOnSessions } from '../lib/notify-leave';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN, SEED_STAFF_USER } from '../test-utils/seed-borrow';

/**
 * **先請假、後來才有課落進假期 → 那堂的老師也要收到請假通知**（#3307），對真的本機 DB 跑。
 *
 * 反過來，課從假期裡搬出去 → 收過請假通知的老師要收到「不請假了，會來上課」（#3409）。
 *
 * 會讓課堂出現在新時段的入口每一個都走真的端點：加開、整批產生、從某日起改時段、單堂與批次調課、兩支改時間、兩支復課。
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

run('假期裡後來才有的課，補發請假通知（#3307）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;

  const today = getCurrentTaipeiDateString();
  const day = (n: number) => addDaysToDateString(today, n);
  const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  const fx = { klass: '', staff: '', ming: '', mei: '', hua: '' };

  const student = async (name: string, until: string | null = null) => {
    const id = await one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
      ctx.orgId,
      name,
    ]);
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, effective_to)
       values ($1, $2, $3, $4, 'monthly', 1000, '2020-01-01', $5)`,
      [ctx.orgId, fx.klass, id, until ? 'withdrawal' : 'active', until],
    );
    return id;
  };

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    const [teacher] = await q<{ user_id: string }>(
      `select user_id from user_roles where role = 'teacher' and ${SEED_STAFF_USER} and user_id <> $1
        order by user_id limit 1`,
      [ctx.userId],
    );
    ctx.orgId = await one('insert into organizations (name) values ($1)', [
      '#3307 契約：假期裡後來才有的課',
    ]);
    const org = ctx.orgId;
    const campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [org]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [org]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [org, campus, subject],
    );
    fx.staff = await one(
      "insert into staff (org_id, user_id, display_name) values ($1, $2, '老師 A')",
      [org, teacher!.user_id],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '甲班')",
      [org, campus, course],
    );
    fx.ming = await student('王小明');
    fx.mei = await student('陳小美');
    fx.hua = await student('李小華', day(1));
    // 他退了甲班、還在乙班：不能因為在別班就跟甲班老師說他會來
    const other = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '乙班')",
      [org, campus, course],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2020-01-01')`,
      [org, other, fx.hua],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async (tables: string[]) => {
    for (const table of tables) await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
  };
  const PER_CASE = [
    'notifications',
    'attendance_records',
    'leave_request_sessions',
    'leave_requests',
    'schedule_changes',
    'sessions',
    'events',
    'audit_logs',
  ];
  const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
  const schedule = (date: string) =>
    one(
      `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from)
       values ($1, $2, '18:00', '19:00', $3, '2020-01-01')`,
      [fx.klass, weekday(date), fx.staff],
    );
  beforeEach(async () => {
    await clear(PER_CASE);
    await q('delete from schedules where class_id = $1', [fx.klass]);
    // 整批產生用：第 2、3 天各一個時段
    for (const n of [2, 3]) await schedule(day(n));
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear(PER_CASE);
    await q('delete from schedules where class_id = $1', [fx.klass]);
    await clear(['enrollments', 'students', 'classes', 'courses', 'subjects', 'staff', 'campuses']);
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      `/api${path}`,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    return (await res.json().catch(() => null)) as Record<string, unknown> | null;
  };
  const leave = async (startDate: string, endDate: string, more: Record<string, unknown> = {}) =>
    (await send('POST', '/leaves', { studentId: fx.ming, startDate, endDate, ...more }))![
      'id'
    ] as string;
  const session = async (date: string, start = '18:00', status = 'scheduled') => {
    const end = `${Number(start.slice(0, 2)) + 1}:00`;
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time)
       values ($1, 'session', '課', $2, $3, $4)`,
      [ctx.orgId, date, start, end],
    );
    return one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, teacher_id, event_id)
       values ($1, $2, $3, $4, $5, $6, 'assigned', $7, $8)`,
      [ctx.orgId, fx.klass, date, start, end, status, fx.staff, event],
    );
  };
  const move = (id: string, date: string, start = '18:00') =>
    send('POST', `/sessions/${id}/reschedule`, {
      newSessionDate: date,
      newStartTime: start,
      newEndTime: `${Number(start.slice(0, 2)) + 1}:00`,
    });
  const add = async (date: string, start = '18:00') =>
    (
      (await send('POST', '/sessions', {
        classId: fx.klass,
        sessionDate: date,
        startTime: start,
        endTime: `${Number(start.slice(0, 2)) + 1}:00`,
        teacherId: fx.staff,
      }))!['data'] as { id: string }
    ).id;
  const notices = async () =>
    (
      await q<{ title: string }>(
        `select payload->>'title' as title from notifications
          where org_id = $1 and kind = 'leave_for_my_class' order by title`,
        [ctx.orgId],
      )
    ).map((n) => n.title);

  const D2 = day(2);
  const batch = (ids: string[], more = {}) => ({ sessionIds: ids, dryRun: false, ...more });
  const evening = { startTime: '20:00', endTime: '21:00' };
  // 每一列：先有什麼課（在請假之前就存在）、請什麼假、之後做什麼
  it.each<
    [string, () => Promise<string>, Record<string, unknown>, (id: string) => Promise<unknown>]
  >([
    ['加開一堂', async () => '', {}, () => add(D2)],
    [
      '整批產生課堂',
      async () => '',
      {},
      () => send('POST', `/classes/${fx.klass}/sessions/generate`, { from: D2, to: D2 }),
    ],
    [
      '從某日起改時段',
      // 舊時段第 5 天那堂還沒有資料 → 刪掉，改成第 2 天 20:00 重產
      async () => {
        const id = await schedule(day(5));
        await q(
          `insert into sessions (org_id, class_id, schedule_id, session_date, start_time, end_time, status, assignment_status, teacher_id)
           values ($1, $2, $3, $4, '18:00', '19:00', 'scheduled', 'assigned', $5)`,
          [ctx.orgId, fx.klass, id, day(5), fx.staff],
        );
        return id;
      },
      {},
      (id) =>
        send('POST', `/classes/${fx.klass}/schedules/${id}/split`, {
          fromDate: D2,
          weekday: weekday(D2),
          ...evening,
          teacherId: fx.staff,
          classroomId: null,
          dryRun: false,
        }),
    ],
    ['單堂調課', () => session(day(5)), {}, (id) => move(id, D2)],
    [
      '批次調課',
      () => session(day(5)),
      {},
      (id) => send('PATCH', '/sessions/batch-reschedule', batch([id], { dayOffset: -3 })),
    ],
    [
      '批次改時間（課表）',
      () => session(D2),
      evening,
      (id) => send('PATCH', '/sessions/batch-update-time', batch([id], evening)),
    ],
    [
      '批次改時間（班級頁）',
      () => session(D2),
      evening,
      (id) =>
        send('PATCH', `/classes/${fx.klass}/sessions/batch-update-time`, batch([id], evening)),
    ],
    [
      '復課（課表）',
      () => session(D2, '18:00', 'cancelled'),
      {},
      (id) => send('PATCH', '/sessions/batch-uncancel', batch([id])),
    ],
    [
      '復課（班級頁）',
      () => session(D2, '18:00', 'cancelled'),
      {},
      (id) => send('PATCH', `/classes/${fx.klass}/sessions/batch-uncancel`, batch([id])),
    ],
  ])('先請假、後%s：老師收到 1 則；同一堂重跑 0 則', async (_n, before, window, act) => {
    const id = await before();
    await leave(D2, D2, window);
    expect(await notices()).toEqual([]);
    await act(id);
    expect(await notices()).toEqual([`王小明（甲班）請假 ${md(D2)}`]);

    const rows = await q<{ id: string }>('select id from sessions where org_id = $1', [ctx.orgId]);
    await notifyLeavesOnSessions(
      createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never),
      { orgId: ctx.orgId, actorUserId: ctx.userId, sessionIds: rows.map((r) => r.id) },
    );
    expect(await notices()).toHaveLength(1);
  });

  it('整批產生蓋到兩個人的假：一人一則，同一張假的兩堂合成一則', async () => {
    await leave(D2, day(3));
    await leave(day(3), day(3), { studentId: fx.mei });
    await send('POST', `/classes/${fx.klass}/sessions/generate`, { from: D2, to: day(3) });
    expect(await notices()).toEqual(
      [`王小明（甲班）請假 ${md(D2)} 等 2 堂`, `陳小美（甲班）請假 ${md(day(3))}`].sort(),
    );
  });

  // 去重鍵只帶一批裡最早那堂，搬的是第二堂時光靠鍵擋不住
  it('已經通知過的堂在假期內搬動：不再發', async () => {
    await session(D2);
    const second = await session(day(3));
    await leave(D2, day(4));
    const told = [`王小明（甲班）請假 ${md(D2)} 等 2 堂`];
    expect(await notices()).toEqual(told);
    await move(second, day(4));
    expect(await notices()).toEqual(told);
  });

  it('縮短假期釋出過的堂，之後又調回假期裡：再通知一次', async () => {
    await session(D2);
    const second = await session(day(3));
    const id = await leave(D2, day(3));
    await send('PATCH', `/leaves/${id}`, { endDate: D2 });
    await move(second, D2, '20:00');
    expect(await notices()).toContain(`王小明（甲班）請假 ${md(D2)}`);
  });

  it('不該發的：假期外、已上完、勾堂次的假沒勾到、那天已退班', async () => {
    const bound = await session(D2, '10:00');
    await leave(D2, D2, { sessionIds: [bound] });
    await leave(day(-2), day(-1), { studentId: fx.mei });
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, $4, 'admin')`,
      [ctx.orgId, fx.hua, D2, ctx.userId],
    );
    const before = await notices();
    await add(day(6));
    await add(day(-1));
    await add(D2);
    expect(await notices()).toEqual(before);
  });

  it('寫入後又停課的堂不發', async () => {
    await leave(D2, D2);
    const id = await session(D2, '18:00', 'cancelled');
    await notifyLeavesOnSessions(
      createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never),
      { orgId: ctx.orgId, actorUserId: ctx.userId, sessionIds: [id] },
    );
    expect(await notices()).toEqual([]);
  });

  const rerun = async () => {
    const rows = await q<{ id: string }>('select id from sessions where org_id = $1', [ctx.orgId]);
    await notifyLeavesOnSessions(
      createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never),
      { orgId: ctx.orgId, actorUserId: ctx.userId, sessionIds: rows.map((r) => r.id) },
    );
  };
  const asked = (d: string, who = '王小明') => `${who}（甲班）請假 ${md(d)}`;
  const coming = (d: string, who = '王小明') => `${who}（甲班）${md(d)}不請假了，會來上課`;
  const D5 = day(5);
  const afternoon = { startTime: '18:00', endTime: '19:00' };

  it.each<[string, Record<string, unknown>, string, (id: string) => Promise<unknown>]>([
    ['單堂調課', {}, D5, (id) => move(id, D5)],
    [
      '批次調課',
      {},
      D5,
      (id) => send('PATCH', '/sessions/batch-reschedule', batch([id], { dayOffset: 3 })),
    ],
    [
      '批次改時間（課表）',
      afternoon,
      D2,
      (id) => send('PATCH', '/sessions/batch-update-time', batch([id], evening)),
    ],
    [
      '批次改時間（班級頁）',
      afternoon,
      D2,
      (id) =>
        send('PATCH', `/classes/${fx.klass}/sessions/batch-update-time`, batch([id], evening)),
    ],
  ])('%s把課搬出假期：老師收到會來上課、原通知標已取消；重跑 0 則', async (_n, window, to, act) => {
    const id = await session(D2);
    await leave(D2, D2, window);
    expect(await notices()).toEqual([asked(D2)]);
    await q('update notifications set read_at = now() where org_id = $1', [ctx.orgId]);
    await act(id);
    const after = [`已取消：${asked(D2)}`, coming(to)].sort();
    expect((await notices()).sort()).toEqual(after);
    // 原通知只改內容，已讀與推播狀態留著
    expect(
      await q(
        `select payload->>'title' as title, push_status::text from notifications
          where org_id = $1 and read_at is not null`,
        [ctx.orgId],
      ),
    ).toEqual([{ title: `已取消：${asked(D2)}`, push_status: 'skipped' }]);
    await rerun();
    expect((await notices()).sort()).toEqual(after);
  });

  it('搬出去、搬回來、再搬出去：每一次都通知', async () => {
    const id = await session(D2);
    await leave(D2, D2);
    await move(id, D5);
    await move(id, D2);
    await move(id, D5);
    const cancelled = `已取消：${asked(D2)}`;
    expect((await notices()).sort()).toEqual([cancelled, cancelled, coming(D5), coming(D5)].sort());
  });

  it('一次搬兩個人的假：一人一則；一則涵蓋兩堂、只搬出一堂時原通知不標取消', async () => {
    const id = await session(D2);
    await session(day(3));
    await leave(D2, day(3));
    await leave(D2, D2, { studentId: fx.mei });
    await move(id, D5);
    expect((await notices()).sort()).toEqual(
      [
        `${asked(D2)} 等 2 堂`,
        `已取消：${asked(D2, '陳小美')}`,
        coming(D5),
        coming(D5, '陳小美'),
      ].sort(),
    );
  });

  it('兩個人各請一天，兩堂一起搬出去：各自只講自己請過假的那堂', async () => {
    const ids = [await session(D2), await session(day(3))];
    await leave(D2, D2);
    await leave(day(3), day(3), { studentId: fx.mei });
    await send('PATCH', '/sessions/batch-reschedule', batch(ids, { dayOffset: 3 }));
    expect((await notices()).sort()).toEqual(
      [
        `已取消：${asked(D2)}`,
        `已取消：${asked(day(3), '陳小美')}`,
        coming(D5),
        coming(day(6), '陳小美'),
      ].sort(),
    );
  });

  it('同一堂兩個人請假，搬完只有一人的假蓋不到：另一人的通知不動', async () => {
    const id = await session(D2);
    await leave(D2, D5);
    await leave(D2, D2, { studentId: fx.mei });
    await move(id, D5);
    expect((await notices()).sort()).toEqual(
      [asked(D2), `已取消：${asked(D2, '陳小美')}`, coming(D5, '陳小美')].sort(),
    );
  });

  it('勾堂次的假跟著課走：不發', async () => {
    const id = await session(D2);
    await leave(D2, D2, { sessionIds: [id] });
    await move(id, D5);
    expect(await notices()).toEqual([asked(D2)]);
  });

  it('搬進同一人的另一張假：原通知標已取消，補發那張假的，不說會來', async () => {
    const id = await session(D2);
    await leave(D2, D2);
    await leave(D5, D5);
    await move(id, D5);
    expect((await notices()).sort()).toEqual([`已取消：${asked(D2)}`, asked(D5)].sort());
  });

  it('新日期他已退這班（還在別班）：只標已取消', async () => {
    const id = await session(day(1));
    await leave(day(1), day(1), { studentId: fx.hua });
    expect(await notices()).toEqual([asked(day(1), '李小華')]);
    await move(id, D5);
    expect(await notices()).toEqual([`已取消：${asked(day(1), '李小華')}`]);
  });

  // 找原通知每 40 堂一段。一堂一張假、一則通知，漏查任何一段都會少
  it('一次搬超過 40 堂：每一堂的老師都收到', async () => {
    // 一次最多往後搬 28 天，所以用 21 天、每天兩堂
    const slots = Array.from({ length: 21 }, (_, i) => day(2 + i)).flatMap((date) =>
      ['18:00', '20:00'].map((start) => ({ date, start })),
    );
    const ids: string[] = [];
    for (const s of slots) ids.push(await session(s.date, s.start));
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, start_time, end_time, submitted_by, submitted_by_role)
       select $1, $2, d, d, t, t + interval '1 hour', $5, 'admin' from unnest($3::date[], $4::time[]) as x(d, t)`,
      [ctx.orgId, fx.ming, slots.map((s) => s.date), slots.map((s) => s.start), ctx.userId],
    );
    await rerun();
    expect((await notices()).sort()).toEqual(slots.map((s) => asked(s.date)).sort());
    await send('PATCH', '/sessions/batch-reschedule', batch(ids, { dayOffset: 28 }));
    expect((await notices()).sort()).toEqual(
      slots
        .flatMap(({ date }) => [`已取消：${asked(date)}`, coming(addDaysToDateString(date, 28))])
        .sort(),
    );
  }, 60_000);

  it.each<[string, Record<string, unknown>, string]>([
    ['改到那之後的堂只標已取消、不說會來', { startTime: '18:00', endTime: '19:00' }, '已取消：'],
    ['整天的假：那之後加開的堂不發請假通知', {}, ''],
  ])('退班當天「不上了」：%s（#3277）', async (_n, window, mark) => {
    const id = await session(day(1));
    await leave(day(1), day(1), { studentId: fx.hua, ...window });
    const told = asked(day(1), '李小華');
    expect(await notices()).toEqual([told]);
    await q(
      "update enrollments set last_day_until = '19:30' where student_id = $1 and effective_to is not null",
      [fx.hua],
    );
    try {
      await (mark ? move(id, day(1), '20:00') : add(day(1), '20:00'));
      expect(await notices()).toEqual([`${mark}${told}`]);
    } finally {
      await q('update enrollments set last_day_until = null where student_id = $1', [fx.hua]);
    }
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      '改到停權日之後的堂只標已取消、不說會來',
      { startTime: '18:00', endTime: '19:00' },
      '已取消：',
    ],
    ['整天的假：停權日加開的堂不發請假通知', {}, ''],
  ])('停權：%s（#3310）', async (_n, window, mark) => {
    const id = await session(day(1));
    await leave(day(1), day(1), { studentId: fx.hua, ...window });
    const told = asked(day(1), '李小華');
    expect(await notices()).toEqual([told]);
    await q(
      "update enrollments set status = 'suspended', status_changed_at = $2 where student_id = $1",
      [fx.hua, day(1)],
    );
    try {
      await (mark ? move(id, day(1), '20:00') : add(day(1), '20:00'));
      expect(await notices()).toEqual([`${mark}${told}`]);
    } finally {
      await q(
        "update enrollments set status = 'active', status_changed_at = null where student_id = $1",
        [fx.hua],
      );
    }
  });

  it('新時段已上完：只標已取消', async () => {
    const id = await session(D2);
    await leave(D2, D2);
    await q('update sessions set session_date = $2 where id = $1', [id, day(-1)]);
    await rerun();
    expect(await notices()).toEqual([`已取消：${asked(D2)}`]);
  });
});
