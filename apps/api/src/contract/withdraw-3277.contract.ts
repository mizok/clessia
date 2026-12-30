import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { normalizeCardCode } from '../lib/checkin-cards';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * 退班的生效日、當天出席與機台拒刷（擁有者 2026-12-24 R15，#3277），對真的本機 PostgREST＋Postgres 跑。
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

/** `parentOf`：有值就用家長身分進來，只看得到這個孩子 */
const ctx = { orgId: '', userId: '', parentOf: null as string | null };

/** 退班看「今天哪幾堂還沒開始」：把現在釘在下午三點，結果不跟著跑測試的時刻變 */
vi.mock('../lib/withdraw-enrollment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/withdraw-enrollment')>()),
  taipeiTimeNow: () => '15:00',
}));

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
      const role = ctx.parentOf ? 'parent' : 'admin';
      const scope = ctx.parentOf ? [ctx.parentOf] : null;
      set('roles', [role]);
      set('permissions', ctx.parentOf ? [] : [...PERMISSIONS]);
      set('activeRole', role);
      set('studentScope', scope);
      set('childDb', createChildDb(supabase as never, scope, ctx.orgId));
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

run('退班當天（#3277）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const yesterday = addDaysToDateString(day, -1);
  const fx = { campus: '', course: '', math: '', art: '', student: '' };
  const CARD = 'CK1-AAAABBBBCCCCDDDD';

  const send = (path: string, method: string, body: unknown) =>
    app.request(
      path,
      { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
  const addSession = (klass: string, start: string, end: string, status = 'scheduled') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, $4, $5, $6, 'unassigned')`,
      [ctx.orgId, klass, day, start, end, status],
    );
  const enroll = (klass: string, from = '2026-01-01', status = 'active') =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, $4, 'monthly', 1000, $5)`,
      [ctx.orgId, klass, fx.student, status, from],
    );
  const scan = async (campusId = fx.campus) => {
    const res = await send('/api/daily-checkins', 'POST', {
      cardCode: CARD,
      checkinDate: day,
      campusId,
      source: 'scan',
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  /** 退班視窗先問的那一包 */
  const planOf = async (id: string) => {
    const res = await app.request(`/api/enrollments/${id}/withdrawal`, {}, env);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { lastDay: string; upcoming: string[] } }).data;
  };
  /** 照視窗的預設退；`finishToday`＝會上完再走 */
  const withdraw = async (id: string, finishToday = false, lastDay?: string) => {
    const day0 = lastDay ?? (finishToday ? day : (await planOf(id)).lastDay);
    // 還沒開帳的月跟最後上課日有關：用同一天、同一個「上完／不上了」再問一次
    const res0 = await app.request(
      `/api/enrollments/${id}/withdrawal?lastDay=${day0}&finishToday=${finishToday}`,
      {},
      env,
    );
    // 日期不對時試算回 400、沒有 data：照送，讓伺服器回原本的錯
    const plan = ((await res0.json()) as { data?: { unbilled: any[] } }).data ?? { unbilled: [] };
    const res = await send(`/api/enrollments/${id}/withdrawal`, 'POST', {
      lastDay: day0,
      finishToday,
      reason: '搬家',
      invoices: [],
      // 這裡測的是當天的出席，不是錢：還沒開帳的月一律填 0（#3477）
      unbilled: plan.unbilled.map((u) => ({
        periodMonth: u.periodMonth,
        billingPeriodId: u.billingPeriodId,
        amount: 0,
      })),
      keepNote: '測當天出席',
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const enrollment = async (id: string) =>
    (
      await q<Record<string, string | null>>(
        `select status, effective_to::text as effective_to, last_day_until::text as last_day_until
           from enrollments where id = $1`,
        [id],
      )
    )[0]!;
  /** `開始時間 狀態` */
  const records = async () =>
    (
      await q<{ line: string }>(
        `select to_char(s.start_time, 'HH24:MI') || ' ' || r.status as line
           from attendance_records r join sessions s on s.event_id = r.event_id
          where r.org_id = $1 order by 1`,
        [ctx.orgId],
      )
    ).map((r) => r.line);
  const rosterOf = async (sessionId: string) => {
    const [s] = await q<{ event_id: string }>('select event_id from sessions where id = $1', [
      sessionId,
    ]);
    const res = await app.request(`/api/attendance/roster/${s!.event_id}`, {}, env);
    expect(res.status).toBe(200);
    return ((await res.json()) as { students: unknown[] }).students.length;
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3277 契約：退班當天')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.campus = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '本校', '{(2000-01-01 00:00+08,)}')",
      [ctx.orgId],
    );
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    for (const key of ['math', 'art'] as const) {
      fx[key] = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, fx.campus, fx.course, key],
      );
    }
    fx.student = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J1')", [
      ctx.orgId,
    ]);
    await q('insert into checkin_cards (org_id, student_id, code) values ($1, $2, $3)', [
      ctx.orgId,
      fx.student,
      normalizeCardCode(CARD),
    ]);
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of [
      'attendance_records',
      'leave_requests',
      'daily_checkins',
      'trial_requests',
      'sessions',
      'events',
      'payment_records',
      'invoices',
      'enrollments',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  };
  // 刷卡只算還沒下課的課（#3227）、「不上了」看現在幾點：時鐘固定在中午，幾點跑都一樣
  beforeEach(async () => {
    await clear();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T12:00:00+08:00`) });
  });
  afterEach(() => {
    ctx.parentOf = null;
    vi.useRealTimers();
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'checkin_cards',
      'notifications',
      'audit_logs',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  });

  it('不上了、今天還沒上過：生效日昨天，那堂出席清掉、到班卡留著、再刷被擋', async () => {
    const id = await enroll(fx.math);
    await addSession(fx.math, '17:00', '18:00');
    expect((await scan()).status).toBe(201);
    expect(await records()).toEqual(['17:00 present']);
    expect((await planOf(id)).upcoming).toEqual(['17:00']);

    expect((await withdraw(id)).status).toBe(200);
    expect(await enrollment(id)).toEqual({
      status: 'withdrawal',
      effective_to: yesterday,
      last_day_until: null,
    });
    expect(await records()).toEqual([]);
    expect(await q('select id from daily_checkins where org_id = $1', [ctx.orgId])).toHaveLength(1);
    expect(await scan()).toMatchObject({ status: 403, body: { code: 'CARD_BLOCKED' } });
  });

  it('不上了、今天已經上過一堂：生效日今天，只留上過的那堂；剩下那堂名單沒有他、再刷被擋', async () => {
    const id = await enroll(fx.math);
    const morning = await addSession(fx.math, '10:00', '11:00');
    const evening = await addSession(fx.math, '17:00', '18:00');
    expect((await scan()).status).toBe(201);
    // 補上早上那堂：出席可能因為已經下課而沒寫，這裡驗的是退班不去動它
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       select org_id, event_id, $2, 'present', 'system' from sessions where id = $1
       on conflict (event_id, student_id) do update set status = 'present'`,
      [morning, fx.student],
    );

    expect((await withdraw(id, false)).status).toBe(200);
    expect(await enrollment(id)).toEqual({
      status: 'withdrawal',
      effective_to: day,
      last_day_until: '17:00:00',
    });
    expect(await records()).toEqual(['10:00 present']);
    expect(await rosterOf(morning)).toBe(1);
    expect(await rosterOf(evening)).toBe(0);
    // 名單上沒有他，點名也寫不進去
    const [late] = await q<{ event_id: string }>('select event_id from sessions where id = $1', [
      evening,
    ]);
    const marked = await send('/api/attendance/batch', 'PATCH', {
      eventId: late!.event_id,
      updates: [{ studentId: fx.student, status: 'present' }],
    });
    expect(marked.status).toBe(400);
    const single = await send('/api/attendance', 'POST', {
      eventId: late!.event_id,
      studentId: fx.student,
      status: 'present',
    });
    expect(single.status).toBe(404);
    // 今天請假也只算他還會上的那堂：不上的那堂不寫請假、也不能單獨挑它請
    const lateSession = await send('/api/leaves', 'POST', {
      studentId: fx.student,
      startDate: day,
      endDate: day,
      sessionIds: [evening],
    });
    expect(lateSession.status).toBe(400);
    // 家長端同一套：不上的那堂不在可以請的課裡
    ctx.parentOf = fx.student;
    const byParent = await send('/api/me/leaves/preview', 'POST', {
      studentId: fx.student,
      startDate: day,
      endDate: day,
      startTime: '17:00',
      endTime: '18:00',
    });
    ctx.parentOf = null;
    expect({ status: byParent.status, body: await byParent.json() }).toMatchObject({
      status: 400,
      body: { code: 'NO_SESSIONS' },
    });
    const wholeDay = await send('/api/leaves', 'POST', {
      studentId: fx.student,
      startDate: day,
      endDate: day,
    });
    expect(wholeDay.status).toBe(201);
    expect((await records()).filter((line) => line.startsWith('17:00'))).toEqual([]);
    const { data: leaves } = (await (
      await app.request(`/api/leaves?studentId=${fx.student}`, {}, env)
    ).json()) as { data: Array<{ coveredSessions: Array<{ startTime: string }> }> };
    expect(leaves[0]!.coveredSessions.map((s) => s.startTime)).toEqual(['10:00']);
    expect(await scan()).toMatchObject({ status: 403, body: { code: 'CARD_BLOCKED' } });
  });

  it('不上了之後：今日應到只看他上過的那堂；不上的那堂改時間，不替他寫請假（#3432）', async () => {
    const id = await enroll(fx.math);
    const morning = await addSession(fx.math, '10:00', '11:00');
    const evening = await addSession(fx.math, '17:00', '18:00');
    // 還在讀的同學：同樣的假，改時間後要寫請假
    const mate = await one("insert into students (org_id, name, grade) values ($1, '小華', 'J1')", [
      ctx.orgId,
    ]);
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, fx.math, mate],
    );
    const expected = async () => {
      const res = await app.request(
        `/api/workbench/today?date=${day}&campusId=${fx.campus}`,
        {},
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        expected: { studentName: string; firstSession: { startTime: string } | null }[];
      };
      return body.expected.map((s) => `${s.studentName} ${s.firstSession?.startTime}`).sort();
    };
    expect((await scan()).status).toBe(201);
    expect((await withdraw(id, false)).status).toBe(200);
    expect(await enrollment(id)).toMatchObject({ last_day_until: '17:00:00' });
    expect(await expected()).toEqual(['小明 10:00', '小華 10:00']);

    for (const student of [fx.student, mate]) {
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, start_time, end_time, submitted_by, submitted_by_role)
         values ($1, $2, $3, $3, '19:00', '20:00', $4, 'admin')`,
        [ctx.orgId, student, day, ctx.userId],
      );
    }
    const moved = await send(`/api/sessions/${evening}/reschedule`, 'POST', {
      newSessionDate: day,
      newStartTime: '19:00',
      newEndTime: '20:00',
    });
    expect(moved.status).toBe(200);
    expect(
      await q(
        `select r.student_id as id, r.status::text as status from attendance_records r
           join sessions s on s.event_id = r.event_id where s.id = $1`,
        [evening],
      ),
    ).toEqual([{ id: mate, status: 'on_leave' }]);

    // 早上那堂也停課：今天沒有他的課了
    await q("update sessions set status = 'cancelled' where id = $1", [morning]);
    expect(await expected()).toEqual(['小華 19:00']);
  });

  it('會上完再走：生效日今天，之後刷卡照常算出席', async () => {
    const id = await enroll(fx.math);
    const evening = await addSession(fx.math, '17:00', '18:00');
    expect((await withdraw(id, true)).status).toBe(200);
    expect(await enrollment(id)).toEqual({
      status: 'withdrawal',
      effective_to: day,
      last_day_until: null,
    });
    expect((await scan()).status).toBe(201);
    expect(await records()).toEqual(['17:00 present']);
    expect(await rosterOf(evening)).toBe(1);
  });

  it.each([
    ['在讀', 'active', '2026-01-01'],
    ['待繳費', 'pending_payment', '2026-01-01'],
    ['還沒開課', 'active', '2099-01-01'],
  ])('這個分校還有別班（%s）：照收，退掉的那班不算', async (_, status, from) => {
    const id = await enroll(fx.math);
    await enroll(fx.art, from, status);
    await addSession(fx.math, '17:00', '18:00');
    await addSession(fx.art, '19:00', '20:00');
    expect((await withdraw(id)).status).toBe(200);
    const res = await scan();
    expect(res.status).toBe(201);
    expect((res.body['todaySessions'] as { startTime: string }[]).map((s) => s.startTime)).toEqual(
      status === 'active' && from < day ? ['19:00:00'] : [],
    );
    expect(await records()).toEqual(status === 'active' && from < day ? ['19:00 present'] : []);
  });

  it('這個分校退班、別的分校還在讀：在這裡刷被擋，在別的分校刷照收', async () => {
    const other = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '別校', '{(2000-01-01 00:00+08,)}')",
      [ctx.orgId],
    );
    const klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '別校的班')",
      [ctx.orgId, other, fx.course],
    );
    const id = await enroll(fx.math);
    await enroll(klass);
    // 今天還有課沒上才會退到昨天
    await addSession(fx.math, '17:00', '18:00');
    expect((await withdraw(id)).status).toBe(200);
    expect(await scan()).toMatchObject({ status: 403, body: { code: 'CARD_BLOCKED' } });
    expect((await scan(other)).status).toBe(201);
  });

  it('停權：拒刷，不寫到班卡、不發通知；恢復後照刷（R38）', async () => {
    const id = await enroll(fx.math, '2026-01-01', 'suspended');
    await addSession(fx.math, '17:00', '18:00');
    const notified = () =>
      q<{ n: number }>('select count(*)::int as n from notifications where org_id = $1', [
        ctx.orgId,
      ]);
    const before = await notified();
    expect(await scan()).toMatchObject({
      status: 403,
      body: { code: 'CARD_BLOCKED', error: '這張卡目前不能刷，請洽櫃檯' },
    });
    expect(await q('select id from daily_checkins where org_id = $1', [ctx.orgId])).toEqual([]);
    expect(await records()).toEqual([]);
    expect(await notified()).toEqual(before);

    await q("update enrollments set status = 'active' where id = $1", [id]);
    expect((await scan()).status).toBe(201);
    expect(await records()).toEqual(['17:00 present']);
  });

  it('待繳費：照刷、不寫出席；當天繳費後只補繳費時還沒下課的，昨天的不補、別人不動（R38，#3376）', async () => {
    const id = await enroll(fx.math, '2026-01-01', 'pending_payment');
    for (const [start, end] of [
      ['09:00', '10:00'],
      ['11:00', '13:00'],
      // 繳費時刻由資料庫記真實時間，釘不住：還沒下課的兩堂都到深夜，幾點跑都一樣（#3402）
      ['14:30', '23:59'],
      ['17:00', '23:59'],
    ] as const) {
      await addSession(fx.math, start, end);
    }
    await addSession(fx.math, '19:00', '20:00', 'cancelled');
    // 美術班在讀：刷卡當下就算到，之後繳數學的費不去動它
    await enroll(fx.art, '2026-01-01', 'active');
    await addSession(fx.art, '17:30', '18:30');
    const old = await addSession(fx.math, '16:00', '17:00');
    await q('update sessions set session_date = $2 where id = $1', [old, yesterday]);
    const card = (student: string, date: string) =>
      q(
        `insert into daily_checkins (org_id, student_id, checkin_date, campus_id, checked_in_at)
         values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, student, date, fx.campus, `${date}T08:00:00+08:00`],
      );
    await card(fx.student, yesterday);
    // 同班在讀、有卡、還沒有紀錄的人：別人繳費不該替他寫
    const other = await one(
      "insert into students (org_id, name, grade) values ($1, '小華', 'J1')",
      [ctx.orgId],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, fx.math, other],
    );
    await card(other, day);

    expect(await scan()).toMatchObject({
      status: 201,
      body: { seeCounter: true, student: { name: '小明' }, todaySessions: [expect.anything()] },
    });
    // 事件在刷卡時就建好；同班在讀的小華當下照卡補上，小明還沒繳費的數學一筆都沒有
    const of = async (student: string) =>
      (
        await q<{ t: string }>(
          `select to_char(s.start_time, 'HH24:MI') || ' ' || r.status as t
             from attendance_records r join sessions s on s.event_id = r.event_id
            where r.org_id = $1 and r.student_id = $2 order by 1`,
          [ctx.orgId, student],
        )
      ).map((r) => r.t);
    expect(await of(fx.student)).toEqual(['17:30 present']);
    expect(await of(other)).toHaveLength(4);
    await q('delete from attendance_records where org_id = $1', [ctx.orgId]);

    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, fx.student],
    );
    await q(
      "insert into invoice_items (invoice_id, type, enrollment_id, amount) values ($1, 'tuition', $2, 1000)",
      [invoice, id],
    );
    vi.setSystemTime(new Date(`${day}T15:00:00+08:00`)); // 跟上面釘住的 taipeiTimeNow 同一刻
    const paid = await send(`/api/invoices/${invoice}/payments`, 'POST', {
      amount: 300,
      method: 'cash',
    });
    expect(paid.status).toBe(201);
    expect((await enrollment(id))['status']).toBe('active');
    expect(await of(fx.student)).toEqual(['14:30 present', '17:00 present']);
    expect(await of(other)).toEqual([]);
    // 繳完再刷就不用去櫃檯了
    expect((await scan()).body['seeCounter']).toBe(false);
  });

  it.each([
    ['待繳費、別班在讀', 'pending_payment', '2026-01-01', 'scan', true],
    ['下一期先報名、還沒開始', 'pending_payment', '2099-01-01', 'scan', false],
    ['行政在名單上標到班', 'pending_payment', '2026-01-01', 'manual', false],
    ['都在讀', 'active', '2026-01-01', 'scan', false],
  ])('請他到櫃檯的提示：%s（R38，#3376）', async (_, status, from, source, expected) => {
    await enroll(fx.math, from, status);
    await enroll(fx.art);
    await addSession(fx.art, '19:00', '20:00');
    const res = await send('/api/daily-checkins', 'POST', {
      ...(source === 'scan' ? { cardCode: CARD } : { studentId: fx.student }),
      checkinDate: day,
      campusId: fx.campus,
      source,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      seeCounter: boolean;
      todaySessions: { startTime: string }[];
    };
    expect(body.seeCounter).toBe(expected);
    expect(body.todaySessions.map((s) => s.startTime)).toEqual(['19:00:00']);
  });

  it('待繳費在別的分校：這一校不提示（#3376）', async () => {
    const campus = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '分校', '{(2000-01-01 00:00+08,)}')",
      [ctx.orgId],
    );
    const far = await one(
      'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
      [ctx.orgId, campus, fx.course, 'far'],
    );
    await enroll(far, '2026-01-01', 'pending_payment');
    await enroll(fx.art);
    expect((await scan()).body['seeCounter']).toBe(false);
  });

  it('停權、同一分校還有別班在讀：照刷，只有停權那班不算出席（R38）', async () => {
    const stopped = await enroll(fx.math, '2026-01-01', 'suspended');
    // 昨天就停了：停權看時刻，「現在」才停的話傍晚跑這則，17 點那堂會算停權前上完的（#3402）
    await q(
      `update enrollment_pauses set started_at = now() - interval '1 day' where enrollment_id = $1`,
      [stopped],
    );
    await enroll(fx.art);
    await addSession(fx.math, '17:00', '18:00');
    await addSession(fx.art, '19:00', '20:00');
    expect((await scan()).status).toBe(201);
    expect(await records()).toEqual(['19:00 present']);
  });

  it('今天上過一堂後不上了、別班還在讀：再刷照收，確認畫面只列還會上的課', async () => {
    const id = await enroll(fx.math);
    await enroll(fx.art);
    await addSession(fx.math, '10:00', '11:00');
    await addSession(fx.math, '17:00', '18:00');
    await addSession(fx.art, '19:00', '20:00');
    expect((await withdraw(id)).status).toBe(200);
    const res = await scan();
    expect(res.status).toBe(201);
    expect((res.body['todaySessions'] as { startTime: string }[]).map((s) => s.startTime)).toEqual([
      '10:00:00',
      '19:00:00',
    ]);
  });

  it('別班的出席不動；當天有試聽照收；櫃台在名單上標到班不擋', async () => {
    const id = await enroll(fx.math);
    const other = await enroll(fx.art);
    await addSession(fx.math, '17:00', '18:00');
    const art = await addSession(fx.art, '19:00', '20:00');
    await scan();
    expect((await withdraw(id)).status).toBe(200);
    expect(await records()).toEqual(['19:00 present']);

    expect((await withdraw(other)).status).toBe(200);
    expect((await scan()).status).toBe(403);
    const manual = await send('/api/daily-checkins', 'POST', {
      studentId: fx.student,
      checkinDate: day,
      campusId: fx.campus,
    });
    expect(manual.status).toBe(201);

    const trial = await one(
      `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
       values ($1, $2, $3, 'scheduled', $4)`,
      [ctx.orgId, fx.student, fx.course, ctx.userId],
    );
    await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
      trial,
      art,
    ]);
    expect((await scan()).status).toBe(201);
  });

  it('今天才開始、早上刷過卡、晚上才上課：打開就選一堂都不上（#3539）；自己填昨天照舊 400', async () => {
    const id = await enroll(fx.math, day);
    await addSession(fx.math, '17:00', '18:00');
    await scan();
    // 有出席，移除會擋，所以這裡要走得掉；日期由伺服器算
    expect(await planOf(id)).toMatchObject({ noClass: true, lastDay: yesterday });
    expect(await withdraw(id, false, yesterday)).toMatchObject({
      status: 400,
      body: { error: 'before-start' },
    });
    expect(await enrollment(id)).toMatchObject({ status: 'active', effective_to: null });
    expect(await records()).toEqual(['17:00 present']);
  });

  it('停課的堂不算還沒開始的課', async () => {
    const id = await enroll(fx.math);
    await addSession(fx.math, '17:00', '18:00', 'cancelled');
    expect((await planOf(id)).upcoming).toEqual([]);
    expect((await withdraw(id)).status).toBe(200);
    expect(await enrollment(id)).toMatchObject({ effective_to: day, last_day_until: null });
  });

  it('待繳費：不能手動轉正式；收第一筆定金（還沒繳清）就轉，帳單明細跟著回報狀態（#3295）', async () => {
    const id = await enroll(fx.math, '2026-01-01', 'pending_payment');
    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $3, $4)`,
      [ctx.orgId, fx.student, day, ctx.userId],
    );
    await q(
      "insert into invoice_items (invoice_id, type, amount, enrollment_id) values ($1, 'tuition', 3000, $2)",
      [invoice, id],
    );
    const itemStatus = async () => {
      const res = await app.request(`/api/invoices/student/${fx.student}`, {}, env);
      const { data } = (await res.json()) as { data: Array<Record<string, any>> };
      const inv = data.find((i) => i['id'] === invoice)!;
      return [inv['status'], inv['items'][0].enrollmentStatus];
    };

    const manual = await send(`/api/enrollments/${id}/status`, 'PATCH', { status: 'active' });
    expect(manual.status).toBe(400);
    expect(await itemStatus()).toEqual(['unpaid', 'pending_payment']);

    const paid = await send(`/api/invoices/${invoice}/payments`, 'POST', {
      kind: 'payment',
      amount: 500,
      method: 'cash',
      paidAt: day,
    });
    expect(paid.status).toBe(201);
    expect(await itemStatus()).toEqual(['partial', 'active']);
  });
});
