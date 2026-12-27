import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#953：在籍依課堂日期做滿**（計畫席 11-13 裁），對真的本機 PostgREST／Postgres 跑。
 *
 * 在籍＝報名生效區間涵蓋課堂日期＋狀態是 `active`、`withdrawal`、`suspended`，而且那堂不在停著的時間裡（#3310、#3402）。退班不再靠 status 排除（退班一定寫 `effective_to`）。
 * 契約三條：上個月的課在本月退班後人數不變、未來課堂不含退班生、作廢永遠不算。
 * 停權期間與繳費前（待繳費整段都是）的人：名單照列、標出來，不算人數；只收行政補登的「有來」（擁有者 R47，#3402）。
 * 另外一條：同一天退班又重報同一班（兩筆涵蓋同一天）只算一人、名單一列。
 *
 * fixture：一個班三堂（PAST、MID、FUTURE），六個學生，報名都從 2026-01-01 起
 * - 在讀：active
 * - 退班：withdrawal，到 WITHDRAWN_ON（PAST 之後、MID 之前）
 * - 作廢：void，到 WITHDRAWN_ON
 * - 重報：withdrawal 到 PAST ＋ active 從 PAST 起（PAST 那天兩筆都涵蓋）
 * - 待繳費：pending_payment，沒有結束日
 * - 停權：suspended，MID 那天停的（當天就不算）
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
      const authPool = {
        query: pool!.query.bind(pool),
        connect: pool!.connect.bind(pool),
        end: async () => undefined,
      };
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('campusScope', null);
      set('auth', { pool: authPool });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

// 寫入要過「未來課堂不能點」的關，所以 PAST／MID 用真的過去、FUTURE 用遠未來（時間怎麼走都成立）
const PAST = '2026-01-10';
const WITHDRAWN_ON = '2026-02-01';
const MID = '2026-02-10';
const FUTURE = '2099-04-10';

run('#953 在籍依課堂日期：active／withdrawal，退班靠 effective_to', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const fx = {
    classId: '',
    active: '',
    withdrawn: '',
    voided: '',
    rejoined: '',
    pending: '',
    suspended: '',
    // 日到班、今天停權：今日應到、名單、人數都不算他
    dailySuspended: '',
    // 退班卻沒結束日（資料不一致）：fail-closed，哪一堂都不算
    wdNoEnd: '',
    // 日到班分校（今天一堂）：今天退班的兩個人（一個已打卡）＋一個在讀（已打卡）
    dailyEvent: '',
    wdTodayIn: '',
    wdTodayOut: '',
    dailyActive: '',
    // 退班卻沒結束日、今天也打了卡：fail-closed，到班數與記到班都不算
    dailyNoEnd: '',
  };
  let today = '';
  const eventOf: Record<string, string> = {};

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#953 契約：在籍依課堂日期') returning id",
      )
    )[0]!.id;
    const [campus] = await q<{ id: string }>(
      "insert into campuses (org_id, name, attendance_mode) values ($1, 'A 校', 'per_session') returning id",
      [ctx.orgId],
    );
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [ctx.orgId],
    );
    const [course] = await q<{ id: string }>(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3) returning id",
      [ctx.orgId, campus!.id, subject!.id],
    );
    fx.classId = (
      await q<{ id: string }>(
        "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '數學班') returning id",
        [ctx.orgId, campus!.id, course!.id],
      )
    )[0]!.id;
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       select $1, $2, d, '18:00', '19:00', 'scheduled', 'unassigned'
         from unnest($3::date[]) d`,
      [ctx.orgId, fx.classId, [PAST, MID, FUTURE]],
    );
    await q(
      `with e as (
         insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         select $1, 'session', s.id::text, s.session_date, s.start_time, s.end_time, $2
           from sessions s where s.org_id = $1
         returning id, title)
       update sessions s set event_id = e.id from e where s.id::text = e.title`,
      [ctx.orgId, campus!.id],
    );
    for (const r of await q<{ event_id: string; d: string }>(
      'select event_id, session_date::text as d from sessions where org_id = $1',
      [ctx.orgId],
    )) {
      eventOf[r.d] = r.event_id;
    }
    [fx.active, fx.withdrawn, fx.voided, fx.rejoined, fx.pending, fx.suspended, fx.wdNoEnd] = (
      await q<{ id: string }>(
        `insert into students (org_id, name, grade)
         select $1, n, 'J1' from unnest(array['在讀','退班','作廢','重報','待繳費','停權','退班無結束日']) with ordinality t(n, i)
         order by i returning id`,
        [ctx.orgId],
      )
    ).map((r) => r.id) as [string, string, string, string, string, string, string];
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, effective_to)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01', null),
              ($1, $2, $4, 'withdrawal', 'monthly', 1000, '2026-01-01', $8),
              ($1, $2, $5, 'void', 'monthly', 1000, '2026-01-01', $8),
              ($1, $2, $6, 'withdrawal', 'monthly', 1000, '2026-01-01', $7),
              ($1, $2, $6, 'active', 'monthly', 1000, $7, null),
              ($1, $2, $9, 'pending_payment', 'monthly', 1000, '2026-01-01', null),
              ($1, $2, $10, 'suspended', 'monthly', 1000, '2026-01-01', null),
              ($1, $2, $11, 'withdrawal', 'monthly', 1000, '2026-01-01', null)`,
      [
        ctx.orgId,
        fx.classId,
        fx.active,
        fx.withdrawn,
        fx.voided,
        fx.rejoined,
        PAST,
        WITHDRAWN_ON,
        fx.pending,
        fx.suspended,
        fx.wdNoEnd,
      ],
    );
    const pausedFrom = (studentId: string, date: string) =>
      q(
        `update enrollment_pauses p set started_at = $2::timestamp at time zone 'Asia/Taipei'
           from enrollments e where e.id = p.enrollment_id and e.student_id = $1`,
        [studentId, date],
      );
    await pausedFrom(fx.suspended, MID);
    // 日到班：記到班（attendance.ts check-in）與到班數（session-arrivals）也走同一個狀態前提
    today = (
      await q<{ d: string }>("select (now() at time zone 'Asia/Taipei')::date::text as d")
    )[0]!.d;
    const [daily] = await q<{ id: string }>(
      "insert into campuses (org_id, name, attendance_mode) values ($1, 'B 校', 'daily_checkin') returning id",
      [ctx.orgId],
    );
    const [dailyClass] = await q<{ id: string }>(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '日到班班') returning id",
      [ctx.orgId, daily!.id, course!.id],
    );
    const [dailyEvent] = await q<{ id: string }>(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '日到班', $2, '08:00', '09:00', $3) returning id`,
      [ctx.orgId, today, daily!.id],
    );
    fx.dailyEvent = dailyEvent!.id;
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, '08:00', '09:00', 'scheduled', 'unassigned', $4)`,
      [ctx.orgId, dailyClass!.id, today, fx.dailyEvent],
    );
    [fx.wdTodayIn, fx.wdTodayOut, fx.dailyActive, fx.dailyNoEnd, fx.dailySuspended] = (
      await q<{ id: string }>(
        `insert into students (org_id, name, grade)
         select $1, n, 'J1' from unnest(array['今天退班已打卡','今天退班沒打卡','日到班在讀','退班無結束日已打卡','今天停權']) with ordinality t(n, i)
         order by i returning id`,
        [ctx.orgId],
      )
    ).map((r) => r.id) as [string, string, string, string, string];
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, effective_to)
       values ($1, $2, $3, 'withdrawal', 'monthly', 1000, '2026-01-01', $6),
              ($1, $2, $4, 'withdrawal', 'monthly', 1000, '2026-01-01', $6),
              ($1, $2, $5, 'active', 'monthly', 1000, '2026-01-01', null),
              ($1, $2, $7, 'withdrawal', 'monthly', 1000, '2026-01-01', null)`,
      [
        ctx.orgId,
        dailyClass!.id,
        fx.wdTodayIn,
        fx.wdTodayOut,
        fx.dailyActive,
        today,
        fx.dailyNoEnd,
      ],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, status_changed_at)
       values ($1, $2, $3, 'suspended', 'monthly', 1000, '2026-01-01', $4)`,
      [ctx.orgId, dailyClass!.id, fx.dailySuspended, today],
    );
    await pausedFrom(fx.dailySuspended, today);
    await q(
      `insert into daily_checkins (org_id, campus_id, student_id, checkin_date)
       select $1, $2, s, $3 from unnest($4::uuid[]) s`,
      [ctx.orgId, daily!.id, today, [fx.wdTodayIn, fx.dailyActive, fx.dailyNoEnd]],
    );
    // 到班數看出勤紀錄（#3227）：刷卡寫的那幾筆
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status)
       select $1, $2, s, 'present' from unnest($3::uuid[]) s`,
      [ctx.orgId, fx.dailyEvent, [fx.wdTodayIn, fx.dailyActive, fx.dailyNoEnd]],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from daily_checkins where org_id = $1',
      'delete from attendance_records where org_id = $1',
      'update sessions set event_id = null where org_id = $1',
      'delete from events where org_id = $1',
      'delete from sessions where org_id = $1',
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

  const workbenchCount = async (date: string) => {
    const res = await app.request(`/api/workbench/today?date=${date}`, {}, env);
    expect(res.status).toBe(200);
    const { sessions } = (await res.json()) as { sessions: Array<{ enrolledCount: number }> };
    expect(sessions).toHaveLength(1);
    return sessions[0]!.enrolledCount;
  };
  const sessionListCount = async (date: string) => {
    const res = await app.request(`/api/attendance/sessions?date=${date}&pageSize=100`, {}, env);
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: Array<{ enrolledCount: number }> };
    expect(data).toHaveLength(1);
    return data[0]!.enrolledCount;
  };
  const roster = async (date: string) => {
    const res = await app.request(`/api/attendance/roster/${eventOf[date]}`, {}, env);
    expect(res.status).toBe(200);
    const { students } = (await res.json()) as {
      students: Array<{ studentId: string; suspended: boolean; pause: string | null }>;
    };
    // 停權前的課標「停權中」，停權期間的標停權
    expect(students.filter((s) => s.suspended).map((s) => s.studentId)).toEqual(
      students.filter((s) => s.studentId === fx.suspended && !s.pause).map((s) => s.studentId),
    );
    return {
      ids: students.filter((s) => !s.pause).map((s) => s.studentId),
      paused: Object.fromEntries(
        students.filter((s) => s.pause).map((s) => [s.studentId, s.pause]),
      ),
    };
  };

  it('上個月的課：本月退班、停權的學生照算，重報那天只算一人，作廢不算', async () => {
    expect(await workbenchCount(PAST)).toBe(4);
    expect(await sessionListCount(PAST)).toBe(4);
    const { ids, paused } = await roster(PAST);
    expect(paused).toEqual({ [fx.pending]: 'unpaid' });
    expect([...ids].sort()).toEqual([fx.active, fx.withdrawn, fx.rejoined, fx.suspended].sort());
  });

  it('退班日、停權日之後的課（停權當天、未來）：不算這兩位，停權的照列、標出來；作廢不算', async () => {
    for (const d of [MID, FUTURE]) {
      expect(await workbenchCount(d)).toBe(2);
      expect(await sessionListCount(d)).toBe(2);
      const { ids, paused } = await roster(d);
      expect([...ids].sort()).toEqual([fx.active, fx.rejoined].sort());
      expect(paused).toEqual({ [fx.pending]: 'unpaid', [fx.suspended]: 'suspended' });
    }
  });

  it('沒有結束日的退班在任何一堂都不在名單、不算人數', async () => {
    for (const d of [PAST, MID, FUTURE]) {
      const { ids, paused } = await roster(d);
      expect([...ids, ...Object.keys(paused)]).not.toContain(fx.wdNoEnd);
    }
    // 人數已在上面兩條釘死（4／2），這裡只確認名單
  });

  it('點名寫入跟名單同一條：上個月的課可以替退班生、停權生補登，作廢的報名不行', async () => {
    const save = (studentId: string, date = PAST, status: string | null = 'present') =>
      app.request(
        '/api/attendance/batch',
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            eventId: eventOf[date],
            updates: [{ studentId, status }],
          }),
        },
        env,
      );
    const voided = await save(fx.voided);
    expect(voided.status).toBe(400);
    // 確認是被在籍擋下，不是被別的關（例如「未來課堂」）擋下
    expect(((await voided.json()) as { error: string }).error).toBe('部分學生不在此課堂修課名單中');
    expect((await save(fx.wdNoEnd)).status).toBe(400);
    expect((await save(fx.suspended)).status).toBe(200);
    // 停權期間、繳費前（#3402）：不收缺席與請假，只收「有來」；按錯了可以清掉
    const recorded = (studentId: string, date: string) =>
      q('select status::text from attendance_records where student_id = $1 and event_id = $2', [
        studentId,
        eventOf[date],
      ]);
    for (const [id, date] of [
      [fx.suspended, MID],
      [fx.pending, PAST],
    ] as const) {
      for (const status of ['absent', 'on_leave']) {
        const res = await save(id, date, status);
        expect({ status: res.status, body: await res.json() }).toMatchObject({
          status: 400,
          body: { code: 'PAUSED_PRESENT_ONLY' },
        });
      }
      expect(await recorded(id, date)).toEqual([]);
      expect((await save(id, date)).status).toBe(200);
      expect(await recorded(id, date)).toEqual([{ status: 'present' }]);
      expect((await save(id, date, null)).status).toBe(200);
      expect(await recorded(id, date)).toEqual([]);
    }
    // 其他人的紀錄不能清
    expect((await save(fx.active, PAST, null)).status).toBe(400);
    // 退班生只能補登退班日（effective_to）之前的課；之後那堂一樣擋
    const after = await save(fx.withdrawn, MID);
    expect(after.status).toBe(400);
    expect(((await after.json()) as { error: string }).error).toBe('部分學生不在此課堂修課名單中');
    const withdrawn = await save(fx.withdrawn);
    expect({ status: withdrawn.status, body: await withdrawn.text() }).toMatchObject({
      status: 200,
    });
  });

  it('停權的人（#3310）：學生詳情停權那堂寫停權；請假蓋到的堂只有停權日之前那堂', async () => {
    const get = async <T>(path: string) => {
      const res = await app.request(path, {}, env);
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
      return (await res.json()) as T;
    };
    const { days } = await get<{ days: Array<{ date: string; state: string }> }>(
      `/api/students/${fx.suspended}/attendance-days?from=${PAST}&to=${MID}`,
    );
    expect(days).toMatchObject([
      { date: PAST, state: 'came' },
      { date: MID, state: 'suspended' },
    ]);

    const [leave] = await q<{ id: string }>(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
       values ($1, $2, $3, $4, $5, 'admin') returning id`,
      [ctx.orgId, fx.suspended, PAST, MID, ctx.userId],
    );
    try {
      const { data } = await get<{ data: Array<{ coveredSessions: Array<{ date: string }> }> }>(
        `/api/leaves?studentId=${fx.suspended}`,
      );
      expect(data.flatMap((l) => l.coveredSessions.map((s) => s.date))).toEqual([PAST]);
    } finally {
      await q('delete from leave_requests where id = $1', [leave!.id]);
    }
  });

  // #3215：先掃碼、又請了假的人原本到班與請假各算一次，課表卡的「到＋還沒到＋請假」大於應到
  // #3227：到了沒看紀錄 —— 請假又記了出席的算到；有卡沒有出席紀錄的算請假
  it('日到班：請假的人只算一次（記了出席算到、沒有算請假），到班＋請假＋還沒到＝應到', async () => {
    const [leave] = await q<{ id: string }>(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, $4, 'admin') returning id`,
      [ctx.orgId, fx.dailyActive, today, ctx.userId],
    );
    const read = async () => {
      const res = await app.request(`/api/attendance/sessions?date=${today}&pageSize=100`, {}, env);
      const { data } = (await res.json()) as { data: Array<Record<string, unknown>> };
      return data.find((row) => row['eventId'] === fx.dailyEvent);
    };
    const record = [ctx.orgId, fx.dailyEvent, fx.dailyActive];
    try {
      expect(await read()).toMatchObject({ enrolledCount: 3, checkedInCount: 2, excusedCount: 0 });
      await q(
        'delete from attendance_records where org_id = $1 and event_id = $2 and student_id = $3',
        record,
      );
      const s = await read();
      // 沒打卡的只有「今天退班沒打卡」一位：1＋1＋1＝3
      expect(s).toMatchObject({ enrolledCount: 3, checkedInCount: 1, excusedCount: 1 });
      expect(s).not.toHaveProperty('arrivedCount');
    } finally {
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status)
         values ($1, $2, $3, 'present') on conflict do nothing`,
        record,
      );
      await q('delete from leave_requests where id = $1', [leave!.id]);
    }
  });

  // 這裡的日到班班還有一位「退班卻沒結束日、今天也有出席紀錄」的學生：算進去的話會是 { 4, 3 }
  it('日到班：今天退班的學生今天仍算到班（結束當天在籍），也記得了到班', async () => {
    const res = await app.request(`/api/attendance/sessions?date=${today}&pageSize=100`, {}, env);
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as {
      data: Array<{ eventId: string; enrolledCount: number; checkedInCount: number | null }>;
    };
    const s = data.find((row) => row.eventId === fx.dailyEvent);
    expect({ enrolled: s?.enrolledCount, checkedIn: s?.checkedInCount }).toEqual({
      enrolled: 3,
      checkedIn: 2,
    });

    const mark = await app.request(
      `/api/attendance/roster/${fx.dailyEvent}/check-in`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ studentId: fx.wdTodayOut }),
      },
      env,
    );
    expect({ status: mark.status, body: await mark.text() }).toMatchObject({ status: 201 });
  });

  it('日到班：退班卻沒結束日、今天打了卡 → 不算到班、記到班 404 NOT_ENROLLED（fail-closed）', async () => {
    // 到班數與在籍數不含他：由上一條的 { enrolled: 3, checkedIn: 2 } 守（他有出席紀錄，算進去就是 4／3）
    const mark = await app.request(
      `/api/attendance/roster/${fx.dailyEvent}/check-in`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ studentId: fx.dailyNoEnd }),
      },
      env,
    );
    expect(mark.status).toBe(404);
    expect(((await mark.json()) as { code: string }).code).toBe('NOT_ENROLLED');
  });

  // #3217（擁有者 R4）：已辦退班、結束日還沒過的學生，名單上有他 —— 應到、刷卡、請假、當日課堂也都要有他。
  // 「退班無結束日」是反例：名單沒有他，這幾處也不能有
  describe('今日應到、刷卡、請假連動跟點名名單同一個在籍判準', () => {
    const clear = async () => {
      for (const table of ['attendance_records', 'daily_checkins', 'leave_requests'])
        await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    };
    // 刷卡只算還沒下課的課（#3227）：時鐘固定在這堂（08:00–09:00）開始前，幾點跑都一樣
    beforeEach(async () => {
      await clear();
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T07:50:00+08:00`) });
    });
    afterEach(() => vi.useRealTimers());
    afterAll(clear);
    const post = (path: string, body: unknown) =>
      app.request(
        path,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        env,
      );
    const read = async <T>(path: string) => {
      const res = await app.request(path, {}, env);
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
      return (await res.json()) as T;
    };
    const recordsOfDaily = () =>
      q<{ student_id: string; status: string }>(
        'select student_id, status from attendance_records where event_id = $1',
        [fx.dailyEvent],
      );

    it('今日應到＝到班名單上沒停著的人', async () => {
      const bench = await read<{ expected: Array<{ studentId: string }> }>(
        `/api/workbench/today?date=${today}`,
      );
      const roster = await read<{ students: Array<{ studentId: string; pause: string | null }> }>(
        `/api/attendance/roster/${fx.dailyEvent}`,
      );
      const ids = (list: Array<{ studentId: string }>) => list.map((s) => s.studentId).sort();
      const due = roster.students.filter((s) => !s.pause);
      expect(roster.students.filter((s) => s.pause)).toMatchObject([
        { studentId: fx.dailySuspended, pause: 'suspended' },
      ]);
      expect(ids(bench.expected)).toEqual(ids(due));
      expect(ids(due)).toEqual([fx.wdTodayIn, fx.wdTodayOut, fx.dailyActive].sort());
    });

    it('刷卡：結束日還沒過的寫出席；退班無結束日的只記到班、不寫出席', async () => {
      for (const studentId of [fx.wdTodayOut, fx.dailyNoEnd])
        expect((await post('/api/daily-checkins', { studentId, checkinDate: today })).status).toBe(
          201,
        );
      expect(await recordsOfDaily()).toEqual([{ student_id: fx.wdTodayOut, status: 'present' }]);
    });

    it('打完卡才建 event 的課：回補也算他', async () => {
      expect(
        (await post('/api/daily-checkins', { studentId: fx.wdTodayOut, checkinDate: today }))
          .status,
      ).toBe(201);
      const [added] = await q<{ id: string }>(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         select org_id, class_id, session_date, '20:00', '21:00', 'scheduled', 'unassigned'
           from sessions where event_id = $1 returning id`,
        [fx.dailyEvent],
      );
      try {
        await read(`/api/attendance/sessions?date=${today}&pageSize=100`);
        expect(
          await q(
            `select r.student_id, r.status from attendance_records r
               join sessions s on s.event_id = r.event_id where s.id = $1`,
            [added!.id],
          ),
        ).toEqual([{ student_id: fx.wdTodayOut, status: 'present' }]);
      } finally {
        const [{ event_id }] = await q<{ event_id: string | null }>(
          'select event_id from sessions where id = $1',
          [added!.id],
        );
        await q('delete from attendance_records where event_id = $1', [event_id]);
        await q('delete from sessions where id = $1', [added!.id]);
        await q('delete from events where id = $1', [event_id]);
      }
    });

    it.each([['整天假'], ['勾選堂次']])(
      '%s：結束日還沒過的寫 on_leave、列表列得出那堂；退班無結束日的不算',
      async (kind) => {
        const [session] = await q<{ id: string }>('select id from sessions where event_id = $1', [
          fx.dailyEvent,
        ]);
        const bound = kind === '勾選堂次' ? { sessionIds: [session!.id] } : {};
        const leave = (studentId: string) =>
          post('/api/leaves', { studentId, startDate: today, endDate: today, ...bound });
        const ok = await leave(fx.wdTodayOut);
        expect({ status: ok.status, body: await ok.text() }).toMatchObject({ status: 201 });
        // 勾選的堂不在籍 → 400；整天假照收，但一堂都不寫
        expect((await leave(fx.dailyNoEnd)).status).toBe(kind === '勾選堂次' ? 400 : 201);
        expect(await recordsOfDaily()).toEqual([{ student_id: fx.wdTodayOut, status: 'on_leave' }]);

        const covered = async (studentId: string) =>
          (
            await read<{ data: Array<{ coveredSessions: Array<{ id: string }> }> }>(
              `/api/leaves?studentId=${studentId}`,
            )
          ).data.flatMap((l) => l.coveredSessions.map((s) => s.id));
        expect(await covered(fx.wdTodayOut)).toEqual([session!.id]);
        expect(await covered(fx.dailyNoEnd)).toEqual([]);
      },
    );

    it('登記請假時的當日課堂：結束日還沒過的看得到那堂，退班無結束日的看不到', async () => {
      const count = async (studentId: string) =>
        (
          await read<{ data: { sessions: unknown[] } }>(
            `/api/attendance/student-day?studentId=${studentId}&date=${today}`,
          )
        ).data.sessions.length;
      expect([await count(fx.wdTodayOut), await count(fx.dailyNoEnd)]).toEqual([1, 0]);
    });
  });
});
