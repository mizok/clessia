import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { attendanceStatusesViaSql } from '../lib/session-pack-sql';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **日到班沒刷卡＝缺席照扣堂；整間分校沒有人刷卡那天不算**（擁有者 2026-12-24 裁 R8 補充，#3281），對真 DB 跑。
 * 同一份資料要讓四個地方說同一件事：堂數帳（管理端與家長繳費頁，#3383）、管理端學生頁、家長端、儀表板的補登提醒。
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

const ctx = { orgId: '', userId: '', children: null as string[] | null };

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
      const role = ctx.children ? 'parent' : 'admin';
      const db = {
        query: pool!.query.bind(pool),
        connect: pool!.connect.bind(pool),
        end: async () => undefined,
      };
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', [role]);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', role);
      set('studentScope', ctx.children);
      set('childDb', createChildDb(supabase as never, ctx.children, ctx.orgId, db as never));
      set('campusScope', null);
      set('auth', { pool: db });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('日到班沒刷卡扣堂、整間沒刷卡不扣（#3281）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', other: '', course: '', klass: '', kid: '', mate: '', enrollment: '' };
  const day = addDaysToDateString(getCurrentTaipeiDateString(), -2);
  let sessionId = '';

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3281 契約：沒有刷卡資料')",
      [],
    );
    const campus = (name: string) =>
      one("insert into campuses (org_id, name, attendance_mode) values ($1, $2, 'daily_checkin')", [
        ctx.orgId,
        name,
      ]);
    fx.campus = await campus('本校');
    fx.other = await campus('別校');
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.course = course;
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '堂數班')",
      [ctx.orgId, fx.campus, course],
    );
    for (const key of ['kid', 'mate'] as const) {
      fx[key] = await one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
        ctx.orgId,
        key,
      ]);
      const enrollment = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
         values ($1, $2, $3, 'active', 'session_pack', '2026-01-01')`,
        [ctx.orgId, fx.klass, fx[key]],
      );
      if (key === 'kid') fx.enrollment = enrollment;
    }
    await q(
      'insert into session_packs (org_id, enrollment_id, purchased_count) values ($1, $2, 10)',
      [ctx.orgId, fx.enrollment],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of [
      'trial_requests',
      'attendance_records',
      'daily_checkins',
      'leave_requests',
      'sessions',
      'events',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  };

  beforeEach(async () => {
    await clear();
    await q("update campuses set attendance_mode = 'daily_checkin' where id = $1", [fx.campus]);
    await q(
      "update enrollments set status = 'active', effective_from = '2026-01-01', effective_to = null where id = $1",
      [fx.enrollment],
    );
    await q('delete from enrollment_pauses where org_id = $1', [ctx.orgId]);
    sessionId = await addSession(day);
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'session_packs',
      'enrollments',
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

  const addSession = async (date: string, status = 'scheduled', start = '18:00', end = '19:30') => {
    const event = await one(
      `insert into events (org_id, event_type, title, campus_id, event_date, start_time, end_time)
       values ($1, 'session', '課', $2, $3, $4, $5)`,
      [ctx.orgId, fx.campus, date, start, end],
    );
    return one(
      `insert into sessions (org_id, class_id, event_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, $4, $6, $7, $5, 'unassigned')`,
      [ctx.orgId, fx.klass, event, date, status, start, end],
    );
  };
  const card = (campus: string | null, date = day, source = 'scan') =>
    q(
      `insert into daily_checkins (org_id, student_id, campus_id, checkin_date, checked_in_at, source)
       values ($1, $2, $3, $4, now(), $5)`,
      [ctx.orgId, fx.mate, campus, date, source],
    );
  const mark = (student: string, status: string) =>
    q(
      `insert into attendance_records (org_id, event_id, student_id, status)
       select $1, event_id, $2, $3::attendance_status from sessions where id = $4`,
      [ctx.orgId, student, status, sessionId],
    );

  const get = async <T>(path: string, children: string[] | null = null): Promise<T> => {
    ctx.children = children;
    const res = await app.request(path, {}, env);
    expect(res.status, path).toBe(200);
    return (await res.json()) as T;
  };
  /** 四個地方各自怎麼說 `day` 這天 */
  /** `listed: false`＝已經退班，家長繳費頁不一定還列這個班；有列就要一樣 */
  const everywhere = async ({ listed = true } = {}) => {
    const pack = await get<{ summary: { deducted: number; remaining: number } }>(
      `/api/session-packs?enrollmentId=${fx.enrollment}`,
    );
    // 家長繳費頁寫的剩幾堂，每一種情況都要跟管理端一樣（#3383）
    const bill = await get<{ meta: { lines: Array<{ remaining: number }> } }>(
      `/api/me/billing?childId=${fx.kid}`,
      [fx.kid],
    );
    const remaining = bill.meta.lines.map((l) => l.remaining);
    if (listed || remaining.length > 0) expect(remaining).toEqual([pack.summary.remaining]);
    const page = await get<{ days: Array<{ state: string }> }>(
      `/api/students/${fx.kid}/attendance-days?from=${day}&to=${day}`,
    );
    const parent = await get<{ data: Array<{ status: string | null; derived: string | null }> }>(
      `/api/me/attendance/days?childId=${fx.kid}&dateFrom=${day}&dateTo=${day}`,
      [fx.kid],
    );
    const bench = await get<{ noCardDays: Array<{ date: string; campusName: string }> }>(
      '/api/workbench/today',
    );
    return {
      deducted: pack.summary.deducted,
      page: page.days[0]?.state,
      parent: parent.data[0]?.status ?? parent.data[0]?.derived,
      remind: bench.noCardDays.map((d) => `${d.date} ${d.campusName}`),
    };
  };

  it('別人刷了卡、他沒刷 → 缺席，扣一堂；不提醒', async () => {
    await card(fx.campus);
    expect(await everywhere()).toEqual({
      deducted: 1,
      page: 'absent',
      parent: 'no_checkin',
      remind: [],
    });
  });

  it('補登成出席 → 還是扣一堂，不會扣兩次', async () => {
    await card(fx.campus);
    await mark(fx.kid, 'present');
    expect(await everywhere()).toMatchObject({ deducted: 1, page: 'came', parent: 'present' });
  });

  it('整間分校沒有人刷卡 → 沒有刷卡資料，不扣堂，提醒補登；別校的卡不算這校的', async () => {
    await card(fx.other);
    expect(await everywhere()).toEqual({
      deducted: 0,
      page: 'no_data',
      parent: 'no_data',
      remind: [`${day} 本校`],
    });
  });

  it('那天只有人工補登的卡、沒有人掃碼 → 還是沒有刷卡資料，其他人不變缺席，繼續提醒', async () => {
    await card(fx.campus, day, 'manual');
    expect(await everywhere()).toEqual({
      deducted: 0,
      page: 'no_data',
      parent: 'no_data',
      remind: [`${day} 本校`],
    });
  });

  it('不限分校的卡算有刷卡資料', async () => {
    await card(null);
    expect(await everywhere()).toMatchObject({ deducted: 1, page: 'absent', remind: [] });
  });

  it('沒刷卡那天逐堂補完（每個人都有紀錄）→ 不再提醒；只補一個還會提醒', async () => {
    await mark(fx.kid, 'present');
    expect((await everywhere()).remind).toEqual([`${day} 本校`]);
    await mark(fx.mate, 'absent');
    expect(await everywhere()).toMatchObject({ deducted: 1, remind: [] });
  });

  it('沒刷卡那天只剩請假的人沒紀錄 → 不提醒', async () => {
    await mark(fx.mate, 'present');
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by_role, submitted_by)
       values ($1, $2, $3, $3, 'admin', $4)`,
      [ctx.orgId, fx.kid, day, ctx.userId],
    );
    expect(await everywhere()).toMatchObject({ page: 'on_leave', remind: [] });
  });

  it('沒刷卡那天只有停課的堂 → 不提醒補登（#3345）', async () => {
    expect((await everywhere()).remind).toEqual([`${day} 本校`]);
    await q("update sessions set status = 'cancelled' where id = $1", [sessionId]);
    expect((await everywhere()).remind).toEqual([]);
  });

  it('試聽當天就報名、那堂沒有紀錄 → 不當缺席扣（R35，#3231）；別人的試聽、取消的試聽照扣', async () => {
    await card(fx.campus);
    const trial = async (student: string) => {
      const id = await one(
        `insert into trial_requests (org_id, student_id, course_id, class_id, status, requested_by)
         values ($1, $2, $3, $4, 'scheduled', $5)`,
        [ctx.orgId, student, fx.course, fx.klass, ctx.userId],
      );
      await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
        id,
        sessionId,
      ]);
      return id;
    };
    const deducted = async () => (await everywhere()).deducted;
    await trial(fx.mate);
    expect(await deducted()).toBe(1);
    const own = await trial(fx.kid);
    expect(await deducted()).toBe(0);
    const setStatus = (status: string) =>
      q('update trial_requests set status = $2 where id = $1', [own, status]);
    await setStatus('completed');
    expect(await deducted()).toBe(0);
    await setStatus('cancelled');
    expect(await deducted()).toBe(1);
  });

  it('退班當天「不上了」：那之後才開始的堂不扣、不提醒補登；之前開始的照扣（#3277）', async () => {
    const leftAt = (until: string | null) =>
      q(
        `update enrollments set status = 'withdrawal', effective_to = $2, last_day_until = $3
          where id = $1`,
        [fx.enrollment, day, until],
      );
    await mark(fx.mate, 'present');
    try {
      await leftAt('17:00');
      expect((await everywhere({ listed: false })).remind).toEqual([]);
      await leftAt('18:30');
      expect((await everywhere({ listed: false })).remind).toEqual([`${day} 本校`]);
      await card(fx.campus);
      expect((await everywhere({ listed: false })).deducted).toBe(1);
      await leftAt('17:00');
      expect((await everywhere({ listed: false })).deducted).toBe(0);
    } finally {
      await q(
        `update enrollments set status = 'active', effective_to = null, last_day_until = null
          where id = $1`,
        [fx.enrollment],
      );
    }
  });

  it('退班結算只算到最後上課日：之後沒來、沒紀錄的堂不扣（#3300）', async () => {
    await card(fx.campus);
    const until = (date: string, before: string | null) =>
      attendanceStatusesViaSql(pool!, {
        orgId: ctx.orgId,
        classId: fx.klass,
        studentId: fx.kid,
        since: null,
        until: { date, before },
      });
    expect(await until(day, null)).toEqual(['absent']);
    expect(await until(day, '18:30')).toEqual(['absent']);
    expect(await until(day, '18:00')).toEqual([]);
    expect(await until(addDaysToDateString(day, -1), null)).toEqual([]);
  });

  it('改成堂數制之前沒來的堂不扣，起算日當天起才扣（#3373）', async () => {
    await card(fx.campus);
    const from = (date: string | null) =>
      q('update enrollments set billing_from = $2 where id = $1', [fx.enrollment, date]);
    try {
      await from(addDaysToDateString(day, 1));
      expect((await everywhere()).deducted).toBe(0);
      await from(day);
      expect((await everywhere()).deducted).toBe(1);
    } finally {
      await from(null);
    }
  });

  it('只請某一堂的假：蓋到這堂不扣，請的是別堂照扣', async () => {
    await card(fx.campus);
    const next = await addSession(addDaysToDateString(day, 1));
    const leave = await one(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by_role, submitted_by)
       values ($1, $2, $3, $4, 'admin', $5)`,
      [ctx.orgId, fx.kid, day, addDaysToDateString(day, 1), ctx.userId],
    );
    const bind = async (id: string) => {
      await q('delete from leave_request_sessions where leave_request_id = $1', [leave]);
      await q(
        'insert into leave_request_sessions (org_id, leave_request_id, session_id) values ($1, $2, $3)',
        [ctx.orgId, leave, id],
      );
    };
    await bind(next);
    expect((await everywhere()).deducted).toBe(1);
    await bind(sessionId);
    expect((await everywhere()).deducted).toBe(0);
  });

  it('停權前沒來的堂照扣；停權當天起不扣、也不提醒補登（#3310）', async () => {
    const suspendedOn = async (date: string) => {
      await q("update enrollments set status = 'active' where class_id = $1", [fx.klass]);
      await q('delete from enrollment_pauses where org_id = $1', [ctx.orgId]);
      await q(
        "update enrollments set status = 'suspended', status_changed_at = $2 where class_id = $1",
        [fx.klass, date],
      );
      const pack = await get<{ summary: { deducted: number } }>(
        `/api/session-packs?enrollmentId=${fx.enrollment}`,
      );
      const bench = await get<{ noCardDays: Array<{ date: string }> }>('/api/workbench/today');
      return { deducted: pack.summary.deducted, remind: bench.noCardDays.map((d) => d.date) };
    };
    try {
      expect(await suspendedOn(day)).toEqual({ deducted: 0, remind: [] });
      expect(await suspendedOn(addDaysToDateString(day, 1))).toEqual({
        deducted: 0,
        remind: [day],
      });
      await card(fx.campus);
      expect(await suspendedOn(day)).toEqual({ deducted: 0, remind: [] });
      expect(await suspendedOn(addDaysToDateString(day, 1))).toEqual({ deducted: 1, remind: [] });
    } finally {
      await q(
        "update enrollments set status = 'active', status_changed_at = null where class_id = $1",
        [fx.klass],
      );
    }
  });

  it('同班同學請假、他沒請假 → 他照扣一堂；同學的假單不會抵到他', async () => {
    await card(fx.campus);
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by_role, submitted_by)
       values ($1, $2, $3, $3, 'admin', $4)`,
      [ctx.orgId, fx.mate, day, ctx.userId],
    );
    expect(await everywhere()).toMatchObject({ deducted: 1, page: 'absent', parent: 'no_checkin' });
  });

  it('別的機構那天有不限分校的掃碼卡、自己機構沒有 → 還是沒有刷卡資料，不扣堂', async () => {
    const org = await one("insert into organizations (name) values ('#3281 契約：別的機構')", []);
    try {
      const stranger = await one(
        "insert into students (org_id, name, grade) values ($1, '別家的學生', 'J1')",
        [org],
      );
      await q(
        `insert into daily_checkins (org_id, student_id, campus_id, checkin_date, checked_in_at, source)
         values ($1, $2, null, $3, now(), 'scan')`,
        [org, stranger, day],
      );
      expect(await everywhere()).toEqual({
        deducted: 0,
        page: 'no_data',
        parent: 'no_data',
        remind: [`${day} 本校`],
      });
    } finally {
      for (const table of ['daily_checkins', 'students']) {
        await q(`delete from ${table} where org_id = $1`, [org]);
      }
      await q('delete from organizations where id = $1', [org]);
    }
  });

  it('退班之後的堂不扣；最後一天那堂照扣', async () => {
    await card(fx.campus);
    // 退班後家長繳費頁不一定還列這個班，只看管理端堂數帳
    const deductedWhenLastDayIs = async (lastDay: string) => {
      await q("update enrollments set status = 'withdrawal', effective_to = $2 where id = $1", [
        fx.enrollment,
        lastDay,
      ]);
      const pack = await get<{ summary: { deducted: number } }>(
        `/api/session-packs?enrollmentId=${fx.enrollment}`,
      );
      return pack.summary.deducted;
    };
    expect(await deductedWhenLastDayIs(day)).toBe(1);
    expect(await deductedWhenLastDayIs(addDaysToDateString(day, -1))).toBe(0);
  });

  // R47（#3402）：早上 09:00–10:30、晚上 18:00–19:30 各一堂，都沒刷卡
  const nextDay = addDaysToDateString(day, 1);
  const dayBefore = addDaysToDateString(day, -1);
  it.each<[string, 'suspended' | 'unpaid', string | null, string | null, string[]]>([
    ['那天下午 3 點停權：早上照算、晚上算停', 'suspended', `${day} 15:00`, null, ['早']],
    [
      '下午 3 點恢復：早上仍停、晚上開始算',
      'suspended',
      `${dayBefore} 15:00`,
      `${day} 15:00`,
      ['晚'],
    ],
    ['課上到一半停權：那堂算停', 'suspended', `${day} 19:29`, null, ['早']],
    ['剛下課才停權：那堂照算', 'suspended', `${day} 19:30`, null, ['早', '晚']],
    ['課上到一半恢復：那堂開始算', 'suspended', `${dayBefore} 15:00`, `${day} 19:29`, ['晚']],
    ['剛下課才恢復：那堂仍停', 'suspended', `${dayBefore} 15:00`, `${day} 19:30`, []],
    ['下午 3 點繳費：早上是繳費前、晚上開始算', 'unpaid', null, `${day} 15:00`, ['晚']],
    ['隔天才繳費：兩堂都是繳費前', 'unpaid', null, `${nextDay} 09:00`, []],
  ])('%s', async (_n, kind, from, to, counted) => {
    await card(fx.campus);
    const early = await addSession(day, 'scheduled', '09:00', '10:30');
    const deducted = async () =>
      (
        await get<{ summary: { deducted: number } }>(
          `/api/session-packs?enrollmentId=${fx.enrollment}`,
        )
      ).summary.deducted;
    expect(await deducted()).toBe(2);
    await q(
      `insert into enrollment_pauses (org_id, enrollment_id, kind, started_at, ended_at)
       values ($1, $2, $3, $4::timestamp at time zone 'Asia/Taipei', $5::timestamp at time zone 'Asia/Taipei')`,
      [ctx.orgId, fx.enrollment, kind, from, to],
    );
    expect(await deducted()).toBe(counted.length);
    // 逐堂確認是哪一堂：停課的不算
    for (const [name, id] of [
      ['早', early],
      ['晚', sessionId],
    ] as const) {
      await q("update sessions set status = 'cancelled' where id = $1", [id]);
      expect([name, await deducted()]).toEqual([name, counted.filter((c) => c !== name).length]);
      await q("update sessions set status = 'scheduled' where id = $1", [id]);
    }
    // 學生頁、家長端：停著的那堂寫停權／繳費前，同一天別堂照常算的看別堂；都不進缺席（這兩堂都沒來）
    const page = await get<{
      days: Array<{ state: string }>;
      summary: { due: number; absentDates: string[] };
    }>(`/api/students/${fx.kid}/attendance-days?from=${day}&to=${day}`);
    const parent = await get<{ data: Array<{ sessionId: string; derived: string }> }>(
      `/api/me/attendance/days?childId=${fx.kid}&dateFrom=${day}&dateTo=${day}`,
      [fx.kid],
    );
    expect(page).toMatchObject(
      counted.length > 0
        ? { days: [{ state: 'absent' }], summary: { due: 1, absentDates: [day] } }
        : { days: [{ state: kind }], summary: { due: 0, absentDates: [] } },
    );
    expect(Object.fromEntries(parent.data.map((r) => [r.sessionId, r.derived]))).toEqual({
      [early]: counted.includes('早') ? 'no_checkin' : kind,
      [sessionId]: counted.includes('晚') ? 'no_checkin' : kind,
    });
    // 真的來上、行政補登成出席：照紀錄扣
    await mark(fx.kid, 'present');
    expect(await deducted()).toBe(new Set([...counted, '晚']).size);
  });

  // 這兩條路 API 都不放行；觸發器不能靠這一點才不出錯
  describe('停權起訖的觸發器：少見的狀態順序（#3402）', () => {
    const to = (status: string, date: string) =>
      q('update enrollments set status = $2, status_changed_at = $3 where id = $1', [
        fx.enrollment,
        status,
        date,
      ]);
    const pauses = () =>
      q(
        `select kind::text, (started_at at time zone 'Asia/Taipei')::date::text as since,
                (ended_at at time zone 'Asia/Taipei')::date::text as until
           from enrollment_pauses where enrollment_id = $1 order by coalesce(started_at, ended_at)`,
        [fx.enrollment],
      );
    const send = async (method: string, path: string, body: unknown) => {
      ctx.children = null;
      const res = await app.request(
        `/api/enrollments/${fx.enrollment}${path}`,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        env,
      );
      return { status: res.status, error: ((await res.json()) as { error: string }).error };
    };

    it('停權中退班、改回在學、再停權：前一段關掉，另記一段', async () => {
      const start = addDaysToDateString(day, -3);
      await to('suspended', start);
      await to('withdrawal', addDaysToDateString(day, -2));
      expect(await send('POST', '/resume', { invoices: [], newInvoicesTotal: 0 })).toEqual({
        status: 400,
        error: 'NOT_SUSPENDED',
      });
      await to('active', dayBefore);
      await to('suspended', day);
      expect(await pauses()).toEqual([
        { kind: 'suspended', since: start, until: dayBefore },
        { kind: 'suspended', since: day, until: null },
      ]);
    });

    it('停權中退班、直接改回停權（收掉的班重開，#3469）：還是同一段，起點的時刻不變', async () => {
      const rows = () =>
        q(
          `select id, started_at, ended_at, reason from enrollment_pauses where enrollment_id = $1`,
          [fx.enrollment],
        );
      await to('suspended', dayBefore);
      // 下午兩點停的：還原時 `status_changed_at` 只剩日期，不能變成那天零點
      await q(
        `update enrollment_pauses set started_at = started_at + interval '14 hours', reason = '出國'
          where enrollment_id = $1`,
        [fx.enrollment],
      );
      const before = await rows();
      expect(before).toMatchObject([{ ended_at: null, reason: '出國' }]);
      await to('withdrawal', day);
      await to('suspended', dayBefore);
      expect(await rows()).toEqual(before);
      // 之後回來上課，照樣關掉這一段
      await to('active', day);
      expect(await pauses()).toEqual([{ kind: 'suspended', since: dayBefore, until: day }]);
    });

    it('待繳費直接變停權：停權前的課寫繳費前，之後的寫停權', async () => {
      await card(fx.campus);
      await card(fx.campus, dayBefore);
      await addSession(dayBefore);
      await to('pending_payment', dayBefore);
      expect((await send('POST', '/suspension', { reason: '出國', cancelMeals: [] })).status).toBe(
        400,
      );
      await to('suspended', day);
      expect(await pauses()).toEqual([
        { kind: 'unpaid', since: null, until: day },
        { kind: 'suspended', since: day, until: null },
      ]);
      for (const [date, pause] of [
        [dayBefore, 'unpaid'],
        [day, 'suspended'],
      ]) {
        const [{ event_id }] = (await q(
          'select event_id from sessions where org_id = $1 and session_date = $2',
          [ctx.orgId, date],
        )) as [{ event_id: string }];
        const { students } = await get<{ students: Array<{ studentId: string; pause: string }> }>(
          `/api/attendance/roster/${event_id}`,
        );
        expect(students.find((s) => s.studentId === fx.kid)?.pause).toBe(pause);
      }
    });
  });

  it('請假、停課、還沒報名、還沒上的課、隨堂分校都不扣', async () => {
    await card(fx.campus);
    // 還沒上的那堂也放一張卡：要由「還沒上完」擋下，不是因為那天沒有卡
    await addSession(addDaysToDateString(day, 5));
    await card(fx.campus, addDaysToDateString(day, 5));
    const deducted = async () => (await everywhere()).deducted;
    expect(await deducted()).toBe(1);

    const leave = await one(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by_role, submitted_by)
       values ($1, $2, $3, $3, 'admin', $4)`,
      [ctx.orgId, fx.kid, day, ctx.userId],
    );
    expect(await deducted()).toBe(0);
    await q('delete from leave_requests where id = $1', [leave]);

    await q("update sessions set status = 'cancelled' where id = $1", [sessionId]);
    expect(await deducted()).toBe(0);
    await q("update sessions set status = 'scheduled' where id = $1", [sessionId]);

    await q('update enrollments set effective_from = $2 where id = $1', [
      fx.enrollment,
      addDaysToDateString(day, 1),
    ]);
    expect(await deducted()).toBe(0);
    await q("update enrollments set effective_from = '2026-01-01' where id = $1", [fx.enrollment]);

    await q("update campuses set attendance_mode = 'per_session' where id = $1", [fx.campus]);
    expect(await everywhere()).toMatchObject({ deducted: 0, page: 'untaken', parent: null });
  });
});
