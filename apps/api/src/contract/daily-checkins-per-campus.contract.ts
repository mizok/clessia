import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
 * - 取消到班 → 當天的卡全部拿掉，推算出的 present 一起收回（#3212）
 * - 受限管理員只拿掉自己分校的與沒記分校的；留下的別校卡蓋得到的課堂 present 不刪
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

const ctx = { orgId: '', userId: '', campusScope: null as string[] | null };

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

  beforeEach(async () => {
    ctx.campusScope = null;
    await q('delete from attendance_records where org_id = $1', [ctx.orgId]);
    await q('delete from daily_checkins where org_id = $1', [ctx.orgId]);
  });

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

  /** 刷好指定的卡，再以 `scope` 的身分取消其中一張 */
  const cancelAmong = async (
    campusIds: Array<string | undefined>,
    target: string | null,
    scope: string[] | null = null,
  ) => {
    for (const campusId of campusIds) expect((await post(campusId)).status).toBe(201);
    expect([await present(fx.ev1), await present(fx.ev2)]).toEqual([true, true]);
    ctx.campusScope = scope;
    const card = (await cards()).find((c) => c.campus_id === target)!;
    const res = await app.request(`/api/daily-checkins/${card.id}`, { method: 'DELETE' }, env);
    expect(res.status).toBe(200);
    return {
      removed: ((await res.json()) as { attendanceRecordsRemoved: number })
        .attendanceRecordsRemoved,
      cards: (await cards()).map((c) => c.campus_id),
      present: [await present(fx.ev1), await present(fx.ev2)],
    };
  };

  it('取消到班：點哪一張都一樣，當天的卡全部拿掉、兩校的 present 都收回（#3212）', async () => {
    const gone = { removed: 2, cards: [], present: [false, false] };
    expect(await cancelAmong([fx.c1, fx.c2, undefined], fx.c1)).toEqual(gone);
    ctx.campusScope = null;
    expect(await cancelAmong([fx.c1, fx.c2, undefined], null)).toEqual(gone);
  });

  it('只管 C1 的管理員取消 → 拿掉 C1 與沒記分校的卡，C2 的卡與 present 不動', async () => {
    const left = { removed: 1, cards: [fx.c2], present: [false, true] };
    expect(await cancelAmong([fx.c1, fx.c2, undefined], fx.c1, [fx.c1])).toEqual(left);
  });

  it('只管 C1 的管理員取消沒記分校的卡 → C2 的卡還蓋著 C2 的課，present 留著', async () => {
    const left = { removed: 1, cards: [fx.c2], present: [false, true] };
    expect(await cancelAmong([fx.c2, undefined], null, [fx.c1])).toEqual(left);
  });

  it('只拿掉當天的：昨天的卡與它寫的 present 都留著', async () => {
    const [{ yesterday }] = await q<{ yesterday: string }>(
      'select ($1::date - 1)::text as yesterday',
      [day],
    );
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '昨天', $2, '18:00', '19:00', $3)`,
      [ctx.orgId, yesterday, fx.c1],
    );
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       values ($1, $2, $3, 'present', 'system')`,
      [ctx.orgId, event, fx.student],
    );
    const card = await one(
      'insert into daily_checkins (org_id, student_id, checkin_date, campus_id) values ($1, $2, $3, $4)',
      [ctx.orgId, fx.student, yesterday, fx.c1],
    );

    expect((await cancelAmong([fx.c1, fx.c2], fx.c1)).cards).toEqual([]);
    expect(await q('select id from daily_checkins where org_id = $1', [ctx.orgId])).toEqual([
      { id: card },
    ]);
    expect(await present(event)).toBe(true);
  });

  it('只管 C1 的管理員、學生只在 C2 報名 → 只拿掉 C1 那張，沒記分校的卡留著', async () => {
    const student = await one(
      "insert into students (org_id, name, grade) values ($1, '只在 C2', 'J2')",
      [ctx.orgId],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       select $1, id, $2, 'active', 'monthly', 1000, '2026-01-01' from classes where campus_id = $3`,
      [ctx.orgId, student, fx.c2],
    );
    const insert = (campusId: string | null) =>
      one(
        'insert into daily_checkins (org_id, student_id, checkin_date, campus_id) values ($1, $2, $3, $4)',
        [ctx.orgId, student, day, campusId],
      );
    const c1Card = await insert(fx.c1);
    const nullCard = await insert(null);

    ctx.campusScope = [fx.c1];
    const res = await app.request(`/api/daily-checkins/${c1Card}`, { method: 'DELETE' }, env);
    expect(res.status).toBe(200);
    expect(await q('select id from daily_checkins where student_id = $1', [student])).toEqual([
      { id: nullCard },
    ]);
  });

  // 審核席 W2：不限分校的卡重刷要讀回那張（`is('campus_id', null)`），回 alreadyCheckedIn、不新增
  it('不限分校的卡同日重刷 → alreadyCheckedIn，卡數不變', async () => {
    expect((await post(undefined)).status).toBe(201);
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
    await insert(day, fx.c2);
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
