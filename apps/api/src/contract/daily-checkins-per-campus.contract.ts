import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **到班打卡一人一校一天一筆**（擁有者 12-06）：UNIQUE NULLS NOT DISTINCT (student_id, checkin_date, campus_id)，
 * 對真的本機 PostgREST＋Postgres 跑 —— upsert 的 onConflict 三欄要推得到那條約束，替身驗不到。
 *
 * - 同一學生同一天 C1、C2 各刷一次 → 兩筆都寫成功，兩校的課堂都補 present
 * - 同校再刷 → alreadyCheckedIn，不新增
 * - 取消 C1 那筆 → 只刪 C1 課堂的 present，C2 的不動
 * - 取消一張卡時，同一天還留著的別張卡蓋得到的課堂 present 不刪（NULL 卡蓋全部）
 * - 約束本身：同校第二筆、不限分校（NULL）第二筆都衝突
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

run('到班打卡一人一校一天一筆（12-06）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { student: '', c1: '', c2: '', ev1: '', ev2: '' };
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());

  // 刷卡只算還沒下課的課（#3227）：時鐘固定在課前，不看 CI 幾點跑
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T08:00:00+08:00`) });
  });
  afterAll(() => vi.useRealTimers());

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('契約：一人一校一天一筆')", []);
    const subject = await one('insert into subjects (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '數學',
    ]);
    fx.student = await one(
      "insert into students (org_id, name, grade) values ($1, '跨校生', 'J2')",
      [ctx.orgId],
    );
    for (const key of ['c1', 'c2'] as const) {
      const campus = await one(
        "insert into campuses (org_id, name, attendance_mode) values ($1, $2, 'daily_checkin')",
        [ctx.orgId, key],
      );
      fx[key] = campus;
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, `數學 ${key}`, subject],
      );
      const klass = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, course, `班 ${key}`],
      );
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, klass, fx.student],
      );
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', $2, $3, '18:00', '19:00', $4)`,
        [ctx.orgId, key, day, campus],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned', $4)`,
        [ctx.orgId, klass, day, event],
      );
      fx[key === 'c1' ? 'ev1' : 'ev2'] = event;
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from attendance_records where org_id = $1',
      'delete from daily_checkins where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from events where org_id = $1',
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

  const post = async (campusId: string | undefined) => {
    const res = await app.request(
      '/api/daily-checkins',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          studentId: fx.student,
          campusId,
          checkinDate: day,
          source: 'manual',
        }),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as { alreadyCheckedIn?: boolean } };
  };
  const cards = () =>
    q<{ id: string; campus_id: string | null }>(
      'select id, campus_id from daily_checkins where student_id = $1 and checkin_date = $2',
      [fx.student, day],
    );
  const present = async (eventId: string) =>
    (
      await q(
        "select 1 from attendance_records where student_id = $1 and event_id = $2 and status = 'present'",
        [fx.student, eventId],
      )
    ).length === 1;

  it('C1 刷完到 C2 再刷 → 兩筆都成功、兩校課堂都 present；同校重刷 alreadyCheckedIn、不新增', async () => {
    const first = await post(fx.c1);
    expect(first.status).toBe(201);
    expect(first.body.alreadyCheckedIn).toBe(false);
    const second = await post(fx.c2);
    expect(second.status).toBe(201);
    // 機台說歡迎，不說「今天已經打過」
    expect(second.body.alreadyCheckedIn).toBe(false);
    expect((await cards()).map((c) => c.campus_id).sort()).toEqual([fx.c1, fx.c2].sort());
    expect(await present(fx.ev1)).toBe(true);
    expect(await present(fx.ev2)).toBe(true);

    const again = await post(fx.c1);
    expect(again.status).toBe(201);
    expect(again.body.alreadyCheckedIn).toBe(true);
    expect(await cards()).toHaveLength(2);
  });

  it('取消 C1 那筆 → 只刪 C1 課堂的 present，C2 的卡與 present 不動', async () => {
    const c1Card = (await cards()).find((c) => c.campus_id === fx.c1)!;
    const res = await app.request(`/api/daily-checkins/${c1Card.id}`, { method: 'DELETE' }, env);
    expect(res.status).toBe(200);
    expect(await present(fx.ev1)).toBe(false);
    expect(await present(fx.ev2)).toBe(true);
    expect((await cards()).map((c) => c.campus_id)).toEqual([fx.c2]);
  });

  const cancel = async (campusId: string | null) => {
    const card = (await cards()).find((c) => c.campus_id === campusId)!;
    const res = await app.request(`/api/daily-checkins/${card.id}`, { method: 'DELETE' }, env);
    expect(res.status).toBe(200);
  };

  it('還留著的卡蓋得到的課堂不刪：取消 NULL 卡 → C2 卡的 present 留；取消 C1 卡 → NULL 卡蓋著，C1 present 留', async () => {
    // 現況：只剩 C2 卡（上一支取消了 C1）。補一張不限分校的卡 → C1 課堂補 present
    expect((await post(undefined)).status).toBe(201);
    expect(await present(fx.ev1)).toBe(true);
    await cancel(null);
    expect(await present(fx.ev1)).toBe(false);
    expect(await present(fx.ev2)).toBe(true);

    expect((await post(fx.c1)).status).toBe(201);
    expect((await post(undefined)).status).toBe(201);
    await cancel(fx.c1);
    expect(await present(fx.ev1)).toBe(true);
    expect(await present(fx.ev2)).toBe(true);
  });

  // 審核席 W2：不限分校的卡重刷要讀回那張（`is('campus_id', null)`），回 alreadyCheckedIn、不新增
  it('不限分校的卡同日重刷 → alreadyCheckedIn，卡數不變', async () => {
    const before = (await cards()).length;
    const again = await post(undefined);
    expect(again.status).toBe(201);
    expect(again.body.alreadyCheckedIn).toBe(true);
    expect(await cards()).toHaveLength(before);
  });

  it('約束：同校同日第二筆衝突；不限分校（NULL）一天也只能一筆', async () => {
    const insert = (date: string, campusId: string | null) =>
      q(
        'insert into daily_checkins (org_id, student_id, checkin_date, campus_id) values ($1, $2, $3, $4)',
        [ctx.orgId, fx.student, date, campusId],
      );
    await expect(insert(day, fx.c2)).rejects.toMatchObject({ code: '23505' });
    const other = '2026-01-05';
    await insert(other, null);
    await expect(insert(other, null)).rejects.toMatchObject({ code: '23505' });
    // 同一天 NULL 卡與指名分校的卡是不同筆
    await expect(insert(other, fx.c1)).resolves.toBeDefined();
  });

  // R9 B（#3246）：embed 篩選（events!inner）與 .or() 要真的 PostgREST 才驗得到
  it('切換點名方式：本月點過名、刷過卡（含不限分校的卡）就 409；別校的、上個月的、請假、只改電話不擋', async () => {
    const campus = await one(
      "insert into campuses (org_id, name, attendance_mode) values ($1, 'c3', 'per_session')",
      [ctx.orgId],
    );
    const put = async (body: unknown) => {
      const res = await app.request(
        `/api/campuses/${campus}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        env,
      );
      return { status: res.status, body: (await res.json()) as { code?: string } };
    };
    const locked = async () => {
      const res = await app.request(`/api/campuses/${campus}`, {}, env);
      return ((await res.json()) as { data: { attendanceModeLocked: boolean } }).data
        .attendanceModeLocked;
    };
    const record = async (campusId: string, date: string, status: string) => {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '契約', $2, '08:00', '09:00', $3)`,
        [ctx.orgId, date, campusId],
      );
      return one(
        `insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, $4)`,
        [ctx.orgId, event, fx.student, status],
      );
    };
    const card = (campusId: string | null, date: string) =>
      one(
        'insert into daily_checkins (org_id, campus_id, student_id, checkin_date) values ($1, $2, $3, $4)',
        [ctx.orgId, campusId, fx.student, date],
      );
    const lastMonth = new Date(new Date(`${day.slice(0, 7)}-01T00:00:00Z`).getTime() - 86_400_000)
      .toISOString()
      .slice(0, 10);

    await q('delete from daily_checkins where org_id = $1', [ctx.orgId]);
    await record(fx.c1, day, 'present');
    await card(fx.c1, day);
    await record(campus, lastMonth, 'present');
    await card(campus, lastMonth);
    await record(campus, day, 'on_leave');
    expect(await locked()).toBe(false);
    expect((await put({ attendanceMode: 'daily_checkin' })).status).toBe(200);

    for (const add of [
      { table: 'attendance_records', id: () => record(campus, day, 'absent') },
      { table: 'daily_checkins', id: () => card(campus, day) },
      { table: 'daily_checkins', id: () => card(null, day) },
    ]) {
      const id = await add.id();
      expect(await locked()).toBe(true);
      expect(await put({ attendanceMode: 'per_session' })).toMatchObject({
        status: 409,
        body: { code: 'ATTENDANCE_MODE_LOCKED' },
      });
      expect((await put({ phone: '02-1', attendanceMode: 'daily_checkin' })).status).toBe(200);
      await q(`delete from ${add.table} where id = $1`, [id]);
    }
    expect((await put({ attendanceMode: 'per_session' })).status).toBe(200);
  });
});
