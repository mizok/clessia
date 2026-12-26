import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cardPeriodsOf } from '../test-utils/card-periods';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { loadDailyAttendance } from '../lib/today-attendance';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **打卡與開課表的先後不影響出席**（#3210），對真的本機 PostgREST＋Postgres 跑。
 *
 * event 是懶生成的：原本打卡只替「當下已存在的 event」寫出席，先打卡、後開課表的堂永遠沒有出席紀錄、不扣堂。
 * 最後一段守 #3227：有卡、人改成缺席時，每一頁都照出勤紀錄。
 * 現在打卡先補齊他當天在籍班的 event；打完卡才加開的課，建 event 時替已打卡的在籍學生補。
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

interface Fault {
  table: string;
  method: 'insert' | 'upsert' | 'select' | 'update';
  /** 只弄壞第一個參數含這段字的那次（同一張表有好幾種讀法時用） */
  arg?: string;
}
const ctx = {
  orgId: '',
  userId: '',
  role: 'admin',
  children: null as string[] | null,
  /** 呼叫者管得到的分校；null＝全部 */
  campuses: null as string[] | null,
  fault: null as Fault | null,
};

/** 只讓 `ctx.fault` 指的那一種呼叫回資料庫錯誤，其餘照打真的 DB */
function withFault<T extends object>(client: T): T {
  const failed: unknown = new Proxy(() => undefined, {
    get: (_t, key) =>
      key === 'then'
        ? (ok: (v: unknown) => unknown) =>
            Promise.resolve({ data: null, error: { message: '模擬失敗' } }).then(ok)
        : () => failed,
  });
  const from = (client as { from: (table: string) => Record<string, unknown> }).from.bind(client);
  return Object.assign(client, {
    from: (table: string) => {
      const query = from(table);
      const { fault } = ctx;
      if (fault?.table !== table) return query;
      const real = (query[fault.method] as (...args: unknown[]) => unknown).bind(query);
      query[fault.method] = (...args: unknown[]) =>
        !fault.arg || String(args[0]).includes(fault.arg) ? failed : real(...args);
      return query;
    },
  });
}

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const supabase = withFault(
        createServiceClientFromEnv({
          SUPABASE_URL: URL!,
          SUPABASE_SECRET_KEY: KEY!,
        } as never),
      );
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', [ctx.role]);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', ctx.role);
      set('studentScope', ctx.children);
      set('childDb', createChildDb(supabase as never, ctx.children, ctx.orgId));
      set('campusScope', ctx.campuses);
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

run('打卡與開課表的先後（#3210）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const fx = { daily: '', per: '', dailyClass: '', perClass: '', carded: '', other: '' };

  const addSession = (klass: string, start: string, end: string, status = 'scheduled') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, $4, $5, $6, 'unassigned')`,
      [ctx.orgId, klass, day, start, end, status],
    );
  const postScan = (studentId: string, campusId?: string) =>
    app.request(
      '/api/daily-checkins',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ studentId, checkinDate: day, campusId }),
      },
      env,
    );
  const scan = async (studentId: string, campusId?: string) => {
    expect((await postScan(studentId, campusId)).status).toBe(201);
  };
  /** 開課表：`/api/attendance/sessions` 會補建 event */
  const openList = async () => {
    const res = await app.request(
      `/api/attendance/sessions?dateFrom=${day}&dateTo=${day}&page=1&pageSize=50`,
      {},
      env,
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Array<Record<string, unknown>> }).data;
  };
  /** `課堂開始時間 學生 狀態`，照字典序 */
  const records = async () =>
    (
      await q<{ line: string }>(
        `select to_char(s.start_time, 'HH24:MI') || ' ' || st.name || ' ' || r.status as line
           from attendance_records r
           join sessions s on s.event_id = r.event_id
           join students st on st.id = r.student_id
          where r.org_id = $1 order by 1`,
        [ctx.orgId],
      )
    ).map((r) => r.line);

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3210 契約：打卡與開課表')",
      [],
    );
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    for (const [campusKey, classKey, mode] of [
      ['daily', 'dailyClass', 'daily_checkin'],
      ['per', 'perClass', 'per_session'],
    ] as const) {
      fx[campusKey] = await one(
        'insert into campuses (org_id, name, card_periods) values ($1, $2, $3)',
        [ctx.orgId, campusKey, cardPeriodsOf(mode)],
      );
      const course = await one(
        "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
        [ctx.orgId, fx[campusKey], subject],
      );
      fx[classKey] = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, fx[campusKey], course, classKey],
      );
    }
    for (const [key, name] of [
      ['carded', '有卡'],
      ['other', '沒卡'],
    ] as const) {
      fx[key] = await one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
        ctx.orgId,
        name,
      ]);
      for (const klass of [fx.dailyClass, fx.perClass]) {
        await q(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
           values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
          [ctx.orgId, klass, fx[key]],
        );
      }
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  /** 刷卡只算還沒下課的課（#3227），所以時鐘要固定，不能看 CI 幾點跑 */
  const at = (time: string) =>
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T${time}:00+08:00`) });
  afterAll(() => vi.useRealTimers());

  const clear = async () => {
    at('08:00');
    ctx.fault = null;
    for (const table of [
      'attendance_records',
      'daily_checkins',
      'leave_requests',
      'sessions',
      'events',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  };
  beforeEach(clear);

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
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

  it('先打卡後開課表、先開課表後打卡：出席與到班數都一樣', async () => {
    const run = async (steps: Array<() => Promise<unknown>>) => {
      await clear();
      await addSession(fx.dailyClass, '09:00', '10:00');
      await addSession(fx.dailyClass, '10:00', '11:00');
      await addSession(fx.dailyClass, '11:00', '12:00', 'cancelled');
      await addSession(fx.perClass, '13:00', '14:00');
      for (const step of steps) await step();
      const beforeList = await records();
      const counts = (await openList())
        .map((s) => [String(s['startTime']).slice(0, 5), s['presentCount'], s['checkedInCount']])
        .sort();
      return { beforeList, after: await records(), counts };
    };
    const cardFirst = await run([() => scan(fx.carded)]);
    const listFirst = await run([openList, () => scan(fx.carded)]);

    // 沒人開過課表也已經有出席（扣堂讀的就是這些列）；停課、隨堂點名的堂與沒卡的人都沒有
    expect(cardFirst.beforeList).toEqual(['09:00 有卡 present', '10:00 有卡 present']);
    expect(cardFirst.counts).toEqual([
      ['09:00', 1, 1],
      ['10:00', 1, 1],
      ['13:00', 0, null],
    ]);
    expect(listFirst).toEqual(cardFirst);
    // 停課的那堂照舊沒有 event（#123）
    expect(
      await q(
        "select id from sessions where org_id = $1 and status = 'cancelled' and event_id is not null",
        [ctx.orgId],
      ),
    ).toEqual([]);
  });

  it('打完卡才加開的課：開課表時補出席；被假蓋到的補請假；隨堂分校與沒卡的人不補', async () => {
    await scan(fx.carded);
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, start_time, end_time, submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, '18:00', '19:00', $4, 'admin')`,
      [ctx.orgId, fx.carded, day, ctx.userId],
    );
    await addSession(fx.dailyClass, '15:00', '16:00');
    await addSession(fx.dailyClass, '18:00', '19:00');
    await addSession(fx.perClass, '20:00', '21:00');
    expect(await records()).toEqual([]);

    await openList();
    expect(await records()).toEqual(['15:00 有卡 present', '18:00 有卡 on_leave']);
  });

  it('當天才改成刷卡：刷卡只替切換後才下課的課寫出席，之後加開的也一樣（#3493）', async () => {
    const setPeriods = (periods: string) =>
      q('update campuses set card_periods = $2 where id = $1', [fx.daily, periods]);
    try {
      await setPeriods(`{("${day} 10:00+08",)}`);
      await addSession(fx.dailyClass, '09:00', '10:00');
      await addSession(fx.dailyClass, '10:00', '11:00');
      await scan(fx.carded, fx.daily);
      expect(await records()).toEqual(['10:00 有卡 present']);
      await addSession(fx.dailyClass, '08:30', '09:30');
      await addSession(fx.dailyClass, '15:00', '16:00');
      const modes = (await openList()).map((s) => [
        String(s['startTime']).slice(0, 5),
        s['attendanceMode'],
      ]);
      expect(await records()).toEqual(['10:00 有卡 present', '15:00 有卡 present']);
      expect(modes.sort()).toEqual([
        ['08:30', 'per_session'],
        ['09:00', 'per_session'],
        ['10:00', 'daily_checkin'],
        ['15:00', 'daily_checkin'],
      ]);
    } finally {
      await setPeriods(cardPeriodsOf('daily_checkin'));
    }
  });

  it('別校的卡不蓋這一校加開的課', async () => {
    await scan(fx.carded, fx.per);
    await addSession(fx.dailyClass, '15:00', '16:00');
    await openList();
    expect(await records()).toEqual([]);
  });

  // 擁有者 12-24（#3227）：刷卡只算還沒下課的課，加開的課回補看同一條
  it('上完一堂才刷卡 → 下課的那堂不寫；之後加開的，只補刷卡時還沒下課的', async () => {
    await addSession(fx.dailyClass, '09:00', '10:00');
    await addSession(fx.dailyClass, '10:00', '11:00');
    at('10:00');
    await scan(fx.carded);
    expect(await records()).toEqual(['10:00 有卡 present']);

    at('12:00');
    await addSession(fx.dailyClass, '08:30', '09:30');
    await addSession(fx.dailyClass, '10:30', '11:30');
    await openList();
    expect(await records()).toEqual(['10:00 有卡 present', '10:30 有卡 present']);
  });

  it('行政代刷勾了堂次 → 只寫勾的那幾堂，下課了也寫；掃碼不能帶堂次', async () => {
    const first = await addSession(fx.dailyClass, '09:00', '10:00');
    await addSession(fx.dailyClass, '10:00', '11:00');
    at('12:00');
    const post = (extra: object) =>
      app.request(
        '/api/daily-checkins',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ checkinDate: day, sessionIds: [first], ...extra }),
        },
        env,
      );
    expect((await post({ cardCode: 'CK1-AAAA', source: 'scan' })).status).toBe(400);
    expect(await records()).toEqual([]);
    expect((await post({ studentId: fx.carded })).status).toBe(201);
    expect(await records()).toEqual(['09:00 有卡 present']);
  });

  // #3318：代刷時沒勾的堂記在卡上，之後都不自動寫；當時沒得勾的（加開、停課、請假）照打卡時刻算
  describe('代刷時沒勾的堂（#3318）', () => {
    const tick = (sessionIds: string[]) =>
      app.request(
        '/api/daily-checkins',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            studentId: fx.carded,
            checkinDate: day,
            campusId: fx.daily,
            sessionIds,
          }),
        },
        env,
      );
    const unticked = async () => {
      const [card] = await q<{ ids: string[] }>(
        'select unticked_session_ids as ids from daily_checkins where org_id = $1',
        [ctx.orgId],
      );
      return card!.ids;
    };
    /** 讓這堂回到「還沒有 event」，下次開課表會重建並回補 */
    const dropEvent = async (session: string) => {
      const [row] = await q<{ event_id: string }>('select event_id from sessions where id = $1', [
        session,
      ]);
      await q('update sessions set event_id = null where id = $1', [session]);
      await q('delete from events where id = $1', [row!.event_id]);
    };

    it('學生再掃碼、那堂重建 event 都不寫；之後加開的照寫；老師按「他到了」就寫', async () => {
      const first = await addSession(fx.dailyClass, '09:00', '10:00');
      const second = await addSession(fx.dailyClass, '14:00', '15:00');
      at('12:00');
      expect((await tick([first])).status).toBe(201);
      expect(await unticked()).toEqual([second]);
      await scan(fx.carded, fx.daily);
      expect(await records()).toEqual(['09:00 有卡 present']);

      await dropEvent(second);
      await addSession(fx.dailyClass, '16:00', '17:00');
      const listed = await openList();
      expect(await records()).toEqual(['09:00 有卡 present', '16:00 有卡 present']);

      const res = await app.request(
        `/api/attendance/roster/${listed.find((s) => s['sessionId'] === second)!['eventId']}/check-in`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ studentId: fx.carded }),
        },
        env,
      );
      expect(res.status).toBe(201);
      expect(await records()).toEqual([
        '09:00 有卡 present',
        '14:00 有卡 present',
        '16:00 有卡 present',
      ]);
      expect(await unticked()).toEqual([]);
    });

    it('再代刷一次，以最後一次勾的為準', async () => {
      const first = await addSession(fx.dailyClass, '09:00', '10:00');
      const second = await addSession(fx.dailyClass, '14:00', '15:00');
      at('12:00');
      await tick([]);
      expect((await unticked()).sort()).toEqual([first, second].sort());
      expect(await records()).toEqual([]);
      await tick([second]);
      expect(await unticked()).toEqual([first]);
      expect(await records()).toEqual(['14:00 有卡 present']);
    });

    it('停課、請假的堂當時沒得勾，不算沒勾；別人班、別校的課也不記', async () => {
      const cancelled = await addSession(fx.dailyClass, '14:00', '15:00');
      await addSession(fx.dailyClass, '16:00', '17:00');
      const first = await addSession(fx.dailyClass, '09:00', '10:00');
      const others = await one(
        `insert into classes (org_id, campus_id, course_id, name)
         select org_id, campus_id, course_id, '別人的班' from classes where id = $1`,
        [fx.dailyClass],
      );
      await addSession(others, '18:00', '19:00');
      await addSession(fx.perClass, '18:00', '19:00');
      await openList();
      await q("update sessions set status = 'cancelled' where id = $1", [cancelled]);
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, start_time, end_time, submitted_by, submitted_by_role)
         values ($1, $2, $3, $3, '16:00', '17:00', $4, 'admin')`,
        [ctx.orgId, fx.carded, day, ctx.userId],
      );
      at('12:00');
      expect((await tick([])).status).toBe(201);
      expect(await unticked()).toEqual([first]);
    });

    it.each<[string, Fault]>([
      ['記不下來', { table: 'daily_checkins', method: 'update' }],
      ['讀不到當天的課', { table: 'sessions', method: 'select', arg: 'classes!inner(campus_id)' }],
    ])('%s → 500，也不寫出席；重按就好', async (_label, fault) => {
      const first = await addSession(fx.dailyClass, '09:00', '10:00');
      const second = await addSession(fx.dailyClass, '14:00', '15:00');
      at('12:00');
      ctx.fault = fault;
      expect((await tick([first])).status).toBe(500);
      expect(await records()).toEqual([]);
      ctx.fault = null;
      expect((await tick([first])).ok).toBe(true);
      expect(await unticked()).toEqual([second]);
      expect(await records()).toEqual(['09:00 有卡 present']);
    });
  });

  // #3227（擁有者 R1；#3199 B1／A10）：紀錄是事實、卡只是到班時刻
  it('刷了卡、人改成缺席 → 課表、名單、作業台、學生頁、家長端都是缺席；取消打卡後也一樣', async () => {
    await addSession(fx.dailyClass, '09:00', '10:00');
    await scan(fx.carded);
    const read = async <T>(path: string) => {
      const res = await app.request(path, {}, env);
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
      return (await res.json()) as T;
    };
    const everywhere = async () => {
      const [listed] = await openList();
      const roster = await read<{ students: Array<{ studentId: string; status: string | null }> }>(
        `/api/attendance/roster/${listed!['eventId']}`,
      );
      const bench = await read<{ arrived: Array<{ studentId: string }> }>(
        `/api/workbench/today?date=${day}`,
      );
      const page = await read<{ days: Array<{ state: string }> }>(
        `/api/students/${fx.carded}/attendance-days?from=${day}&to=${day}`,
      );
      Object.assign(ctx, { role: 'parent', children: [fx.carded] });
      const family = await read<{ data: Array<{ status: string | null; derived: string | null }> }>(
        `/api/me/attendance/days?childId=${fx.carded}&dateFrom=${day}&dateTo=${day}`,
      ).finally(() => Object.assign(ctx, { role: 'admin', children: null }));
      return {
        eventId: listed!['eventId'] as string,
        課表到班: listed!['checkedInCount'],
        名單: roster.students.find((s) => s.studentId === fx.carded)?.status,
        作業台到了: bench.arrived.map((a) => a.studentId),
        學生頁: page.days.map((d) => d.state),
        家長端: family.data.map((d) => [d.status, d.derived]),
      };
    };

    const { eventId, ...came } = await everywhere();
    expect(came).toEqual({
      課表到班: 1,
      名單: 'present',
      作業台到了: [fx.carded],
      學生頁: ['came'],
      家長端: [['present', null]],
    });

    const patched = await app.request(
      '/api/attendance/batch',
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ eventId, updates: [{ studentId: fx.carded, status: 'absent' }] }),
      },
      env,
    );
    expect({ status: patched.status, body: await patched.text() }).toMatchObject({ status: 200 });
    const absent = {
      eventId,
      課表到班: 0,
      名單: 'absent',
      作業台到了: [],
      學生頁: ['absent'],
      家長端: [['absent', null]],
    };
    expect(await everywhere()).toEqual(absent);

    const [card] = await q<{ id: string }>('select id from daily_checkins where org_id = $1', [
      ctx.orgId,
    ]);
    const undone = await app.request(`/api/daily-checkins/${card!.id}`, { method: 'DELETE' }, env);
    expect(undone.status).toBe(200);
    expect(await records()).toEqual(['09:00 有卡 absent']);
    expect(await everywhere()).toEqual(absent);
  });

  it('退班的學生有今天的卡 → 加開的課不補', async () => {
    await scan(fx.carded);
    // 沒寫結束日：只有「狀態要在讀」擋得住他，日期條件擋不住
    const setStatus = (status: string) =>
      q(
        'update enrollments set status = $3::enrollment_status where org_id = $1 and student_id = $2',
        [ctx.orgId, fx.carded, status],
      );
    await setStatus('withdrawal');
    try {
      await addSession(fx.dailyClass, '15:00', '16:00');
      expect(await openList()).toHaveLength(1);
      expect(await records()).toEqual([]);
    } finally {
      await setStatus('active');
    }
  });

  it('只有昨天的卡 → 加開今天的課不補', async () => {
    await q(
      `insert into daily_checkins (org_id, student_id, checkin_date, campus_id)
       values ($1, $2, $3::date - 1, $4)`,
      [ctx.orgId, fx.carded, day, fx.daily],
    );
    await addSession(fx.dailyClass, '15:00', '16:00');
    expect(await openList()).toHaveLength(1);
    expect(await records()).toEqual([]);
  });

  it.each<[string, Fault]>([
    ['補 event', { table: 'events', method: 'insert' }],
    ['寫出勤', { table: 'attendance_records', method: 'upsert' }],
  ])('打卡時%s失敗 → 500，不當成打卡成功；重掃補得回來', async (_label, fault) => {
    await addSession(fx.dailyClass, '09:00', '10:00');
    ctx.fault = fault;
    const res = await postScan(fx.carded);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: '打卡失敗', message: '模擬失敗' });
    expect(await records()).toEqual([]);

    ctx.fault = null;
    expect((await postScan(fx.carded)).ok).toBe(true);
    expect(await records()).toEqual(['09:00 有卡 present']);
  });

  it.each<[string, Fault]>([
    ['讀報名與打卡', { table: 'enrollments', method: 'select', arg: 'daily_checkins!inner' }],
    ['讀試聽', { table: 'trial_sessions', method: 'select' }],
    ['寫出勤', { table: 'attendance_records', method: 'upsert' }],
  ])('開課表回補時%s失敗 → 記 log、課表照常回', async (_label, fault) => {
    await scan(fx.carded);
    await addSession(fx.dailyClass, '15:00', '16:00');
    ctx.fault = fault;
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await openList()).toHaveLength(1); // openList 內已斷言 200
      expect(log).toHaveBeenCalledWith('[attendance-events] 補打卡出勤失敗:', '模擬失敗');
    } finally {
      log.mockRestore();
    }
  });

  it('同一班一天兩堂：早的那堂開始了沒到 → 作業台第一堂是早的、名冊寫該到沒到；停課的更早那堂不算（#3332）', async () => {
    await addSession(fx.dailyClass, '08:00', '09:00', 'cancelled');
    await addSession(fx.dailyClass, '09:00', '10:00');
    await addSession(fx.dailyClass, '14:00', '15:00');
    at('09:30');
    const read = async <T>(path: string) => {
      const res = await app.request(path, {}, env);
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
      return (await res.json()) as T;
    };
    const { expected } = await read<{ expected: Array<{ firstSession: { startTime: string } }> }>(
      `/api/workbench/today?date=${day}&campusId=${fx.daily}`,
    );
    expect(expected.map((s) => s.firstSession.startTime)).toEqual(['09:00', '09:00']);
    const { summary } = await read<{ summary: { today: Record<string, number> } }>(
      `/api/students?page=1&pageSize=20&campusId=${fx.daily}`,
    );
    expect(summary.today).toMatchObject({ missing: 2, not_yet: 0 });
  });

  // 擁有者 12-24 R5（#3230）：試聽要記有沒有來 —— 「他到了」、刷卡都替試聽的堂寫出席
  describe('試聽的堂（#3230）', () => {
    const tr = { klass: '', course: '', student: '' };
    beforeAll(async () => {
      const [daily] = await q<{ course_id: string }>(
        'select course_id from classes where id = $1',
        [fx.dailyClass],
      );
      tr.course = daily!.course_id;
      tr.klass = await one(
        "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '試聽班')",
        [ctx.orgId, fx.daily, tr.course],
      );
      tr.student = await one(
        "insert into students (org_id, name, grade) values ($1, '試聽生', 'J1')",
        [ctx.orgId],
      );
    });
    const reset = async () => {
      await q('delete from trial_requests where org_id = $1', [ctx.orgId]);
      Object.assign(ctx, { role: 'admin', children: null, campuses: null });
    };
    beforeEach(reset);
    afterAll(reset);

    /** 一筆申請掛幾堂（同一人同一門課只能有一筆進行中的申請） */
    const book = async (studentId: string, sessionIds: string[], status = 'scheduled') => {
      const request = await one(
        `insert into trial_requests (org_id, student_id, course_id, requested_by, status, class_id)
         values ($1, $2, $3, $4, $5, $6)`,
        [ctx.orgId, studentId, tr.course, ctx.userId, status, tr.klass],
      );
      await q(
        'insert into trial_sessions (trial_request_id, session_id) select $1, unnest($2::uuid[])',
        [request, sessionIds],
      );
    };
    const get = async <T>(path: string) => {
      const res = await app.request(path, {}, env);
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
      return (await res.json()) as T;
    };

    it('刷卡：只替他試聽的那幾堂寫出席；同班別堂、停課、取消的試聽、隨堂分校都不寫', async () => {
      const mine = await addSession(tr.klass, '09:00', '10:00');
      await addSession(tr.klass, '10:00', '11:00');
      await book(tr.student, [
        mine,
        await addSession(tr.klass, '11:00', '12:00', 'cancelled'),
        await addSession(fx.perClass, '13:00', '14:00'),
      ]);
      await book(tr.student, [await addSession(tr.klass, '12:00', '13:00')], 'cancelled');

      const res = await postScan(tr.student);
      expect(res.status).toBe(201);
      expect(await records()).toEqual(['09:00 試聽生 present']);
      // 機台確認畫面的「今日課堂」也只有他試聽的堂
      const body = (await res.json()) as {
        todaySessions: Array<{ startTime: string; attendance: string | null }>;
      };
      expect(body.todaySessions.map((s) => [s.startTime.slice(0, 5), s.attendance])).toEqual([
        ['09:00', 'present'],
        ['13:00', null],
      ]);
    });

    it('有報名的學生來試聽別科：刷卡也算試聽那堂；整天假只蓋報名的課，試聽照寫出席', async () => {
      await addSession(fx.dailyClass, '09:00', '10:00');
      await book(fx.carded, [await addSession(tr.klass, '10:00', '11:00')]);
      await scan(fx.carded);
      expect(await records()).toEqual(['09:00 有卡 present', '10:00 有卡 present']);

      await q('delete from attendance_records where org_id = $1', [ctx.orgId]);
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
         values ($1, $2, $3, $3, $4, 'admin')`,
        [ctx.orgId, fx.carded, day, ctx.userId],
      );
      await scan(fx.carded);
      expect(await records()).toEqual(['09:00 有卡 on_leave', '10:00 有卡 present']);
    });

    it('開過課表（已有 event）才停課的試聽堂：刷卡不寫出席', async () => {
      const session = await addSession(tr.klass, '09:00', '10:00');
      await book(tr.student, [session]);
      await openList();
      await q("update sessions set status = 'cancelled' where id = $1", [session]);
      await scan(tr.student);
      expect(await records()).toEqual([]);
    });

    it('老師按「他到了」→ 寫出席', async () => {
      await book(tr.student, [await addSession(tr.klass, '09:00', '10:00')]);
      const [listed] = await openList();
      const res = await app.request(
        `/api/attendance/roster/${listed!['eventId']}/check-in`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ studentId: tr.student }),
        },
        env,
      );
      expect(res.status).toBe(201);
      expect(await records()).toEqual(['09:00 試聽生 present']);
    });

    it('打完卡才加開、排給他試聽的課：建 event 時補出席；取消的試聽、已經下課的不補', async () => {
      at('09:30');
      await scan(tr.student);
      await book(tr.student, [
        await addSession(tr.klass, '08:00', '09:00'),
        await addSession(tr.klass, '10:00', '11:00'),
      ]);
      await book(tr.student, [await addSession(tr.klass, '11:00', '12:00')], 'cancelled');
      expect(await records()).toEqual([]);
      await openList();
      expect(await records()).toEqual(['10:00 試聽生 present']);
    });

    it('刷卡時讀不到試聽 → 回錯誤，重刷就補上', async () => {
      await book(tr.student, [await addSession(tr.klass, '09:00', '10:00')]);
      ctx.fault = { table: 'trial_sessions', method: 'select' };
      expect((await postScan(tr.student)).status).toBe(500);
      ctx.fault = null;
      await scan(tr.student);
      expect(await records()).toEqual(['09:00 試聽生 present']);
    });

    it('櫃台代刷：當天的課列得到試聽堂，勾了就寫；請假預覽不列', async () => {
      await book(tr.student, [await addSession(tr.klass, '09:00', '10:00')]);
      await addSession(tr.klass, '10:00', '11:00');
      at('10:30');
      const path = `/api/attendance/student-day?studentId=${tr.student}&date=${day}`;
      type Day = { data: { sessions: Array<Record<string, unknown>> } };
      expect((await get<Day>(path)).data.sessions).toEqual([]);
      const { sessions } = (await get<Day>(`${path}&withTrial=true`)).data;
      expect(sessions).toMatchObject([
        { startTime: '09:00', className: '試聽班', campusId: fx.daily, existingLeave: null },
      ]);
      const res = await app.request(
        '/api/daily-checkins',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            studentId: tr.student,
            checkinDate: day,
            campusId: fx.daily,
            sessionIds: sessions.map((s) => s['sessionId']),
          }),
        },
        env,
      );
      expect(res.status).toBe(201);
      expect(await records()).toEqual(['09:00 試聽生 present']);
    });

    // 分校範圍（c1）：學生沒有報名時 `hidden` 只清空報名，試聽堂要自己過濾
    it('櫃台代刷的試聽堂只給自己管得到的分校：只在別校試聽 → 空的；兩校都有 → 只列自己那校', async () => {
      const times = async (campuses: string[] | null) => {
        ctx.campuses = campuses;
        const path = `/api/attendance/student-day?studentId=${tr.student}&date=${day}&withTrial=true`;
        const { data } = await get<{ data: { sessions: Array<{ startTime: string }> } }>(path);
        return data.sessions.map((s) => s.startTime);
      };
      await book(tr.student, [await addSession(fx.perClass, '13:00', '14:00')]);
      expect(await times([fx.daily])).toEqual([]);
      expect(await times([fx.per])).toEqual(['13:00']);

      await q('delete from trial_requests where org_id = $1', [ctx.orgId]);
      await book(tr.student, [
        await addSession(tr.klass, '09:00', '10:00'),
        await addSession(fx.perClass, '14:00', '15:00'),
      ]);
      expect(await times([fx.daily])).toEqual(['09:00']);
      expect(await times(null)).toEqual(['09:00', '14:00']);
    });

    // #3341：還沒報名的學生推不出分校，打卡改看那天的試聽；只放寬打卡這一支
    it('受限主任替只有試聽的學生打卡：在自己分校試聽 → 可以打、可以取消；別校的、停課的、別天的 → 403', async () => {
      const post = (campus?: string) => postScan(tr.student, campus);
      ctx.campuses = [fx.daily];
      expect((await post(fx.daily)).status).toBe(403);
      await book(tr.student, [
        await addSession(fx.perClass, '13:00', '14:00'),
        await addSession(tr.klass, '11:00', '12:00', 'cancelled'),
        // 昨天、明天各一堂
        ...(await Promise.all(
          [-1, 1].map((offset) =>
            one(
              `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
               values ($1, $2, $3::date + $4::int, '09:00', '10:00', 'scheduled', 'unassigned')`,
              [ctx.orgId, tr.klass, day, offset],
            ),
          ),
        )),
      ]);
      expect((await post(fx.daily)).status).toBe(403);

      await q('delete from trial_requests where org_id = $1', [ctx.orgId]);
      await book(tr.student, [await addSession(tr.klass, '09:00', '10:00')]);
      // 不指名分校的卡也取消得掉：沒記分校時一樣看試聽
      for (const campus of [fx.daily, undefined]) {
        const res = await post(campus);
        expect(res.status).toBe(201);
        expect(await records()).toEqual(['09:00 試聽生 present']);
        const { id } = (await res.json()) as { id: string };
        const gone = await app.request(`/api/daily-checkins/${id}`, { method: 'DELETE' }, env);
        expect(gone.status).toBe(200);
        expect(await records()).toEqual([]);
      }
    });

    it('學生檔案到班格：只有試聽的那天標 trial、不進數字；沒人確認是 unconfirmed；同天有報名的照報名算（#3341）', async () => {
      const session = await addSession(tr.klass, '09:00', '10:00');
      await addSession(tr.klass, '10:00', '11:00');
      await addSession(fx.dailyClass, '11:00', '12:00');
      await book(tr.student, [session]);
      await book(fx.carded, [session]);
      at('12:30');
      type Grid = {
        days: Array<{ state: string; trial: boolean; sessions: Array<{ startTime: string }> }>;
        summary: Record<string, unknown>;
        campuses: Array<{ campusId: string; summary: Record<string, unknown> }>;
      };
      const grid = (student: string) =>
        get<Grid>(`/api/students/${student}/attendance-days?from=${day}&to=${day}`);

      // 試聽不能請假：有整天假也不寫請假
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
         values ($1, $2, $3, $3, $4, 'admin')`,
        [ctx.orgId, tr.student, day, ctx.userId],
      );
      const before = await grid(tr.student);
      expect(before.days).toMatchObject([
        { state: 'unconfirmed', trial: true, sessions: [{ startTime: '09:00' }] },
      ]);
      expect(before.days[0]!.sessions).toHaveLength(1);
      expect(before.campuses.map((c) => c.campusId)).toEqual([fx.daily]);
      const none = { due: 0, came: 0, absentDates: [] };
      expect([before.summary, before.campuses[0]!.summary]).toEqual([none, none]);

      at('08:00');
      await scan(tr.student);
      at('12:30');
      expect(await grid(tr.student)).toMatchObject({
        days: [{ state: 'came', trial: true }],
        summary: none,
      });

      // 有報名的人：試聽那堂到了，報名的課沒到 → 還是沒到
      await openList();
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status)
         select $1, event_id, $2, 'present' from sessions where id = $3`,
        [ctx.orgId, fx.carded, session],
      );
      // 那天只有人工標的卡 → 不知道誰沒來；有一張掃碼的卡才算沒到（#3281）
      expect((await grid(fx.carded)).days).toMatchObject([{ state: 'no_data', trial: false }]);
      await q(
        `update daily_checkins set source = 'scan'
         where org_id = $1 and student_id = $2 and checkin_date = $3`,
        [ctx.orgId, tr.student, day],
      );
      const enrolled = await grid(fx.carded);
      expect(enrolled).toMatchObject({
        days: [{ state: 'absent', trial: false }],
        summary: { due: 1, came: 0, absentDates: [day] },
      });
      expect(enrolled.days[0]!.sessions.map((s) => s.startTime)).toEqual(['09:00', '11:00']);
    });

    it('今日應到含試聽生並標記；有報名的照在籍算，第一堂只看報名的課', async () => {
      const session = await addSession(tr.klass, '09:00', '10:00');
      await addSession(fx.dailyClass, '10:00', '11:00');
      await book(tr.student, [session]);
      await book(fx.carded, [session]);
      // 同一班當天的別堂不是他的課：時間寫他試聽的那堂
      await addSession(tr.klass, '08:00', '09:00');
      await addSession(tr.klass, '14:00', '15:00');
      // 只試聽停課那堂的人今天不用來
      const idle = await one(
        "insert into students (org_id, name, grade) values ($1, '停課試聽生', 'J1')",
        [ctx.orgId],
      );
      await book(idle, [await addSession(tr.klass, '15:00', '16:00', 'cancelled')]);
      type Bench = {
        expected: Array<{
          studentName: string;
          trial: boolean;
          firstSession: { startTime: string };
        }>;
        arrived: Array<{ studentId: string; checkedInAt: string | null }>;
      };
      const bench = () => get<Bench>(`/api/workbench/today?date=${day}&campusId=${fx.daily}`);
      const before = await bench();
      expect(
        before.expected
          .map((s) => [s.studentName, s.trial, s.firstSession.startTime])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ).toEqual(
        [
          ['有卡', false, '10:00'],
          ['沒卡', false, '10:00'],
          ['試聽生', true, '09:00'],
        ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      );
      expect(before.arrived).toEqual([]);
      await scan(tr.student);
      const { arrived } = await bench();
      expect(arrived).toMatchObject([{ studentId: tr.student }]);
      expect(arrived[0]!.checkedInAt).not.toBeNull();
    });

    describe('今日應到的試聽生：誰不該出現', () => {
      const newStudent = (name: string, active = true) =>
        one("insert into students (org_id, name, grade, is_active) values ($1, $2, 'J1', $3)", [
          ctx.orgId,
          name,
          active,
        ]);
      const names = async () =>
        (
          await get<{ expected: Array<{ studentName: string }> }>(
            `/api/workbench/today?date=${day}`,
          )
        ).expected
          .map((s) => s.studentName)
          .sort();

      it('分校範圍（c1）：受限管理員只看到自己分校的試聽生，全範圍兩校都有；老師只看自己的班', async () => {
        const campus = await one(
          "insert into campuses (org_id, name, card_periods) values ($1, '另一間日到班', '{(2000-01-01 00:00+08,)}')",
          [ctx.orgId],
        );
        const klass = await one(
          "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '別校試聽班')",
          [ctx.orgId, campus, tr.course],
        );
        const mine = await addSession(tr.klass, '09:00', '10:00');
        await book(tr.student, [mine]);
        await book(await newStudent('別校試聽生'), [await addSession(klass, '10:00', '11:00')]);

        ctx.campuses = [fx.daily];
        expect(await names()).toEqual(['試聽生']);
        ctx.campuses = [campus];
        expect(await names()).toEqual(['別校試聽生']);
        ctx.campuses = null;
        expect(await names()).toEqual(['別校試聽生', '試聽生'].sort());

        const session = {
          id: mine,
          classId: tr.klass,
          className: '試聽班',
          campusId: fx.daily,
          campusName: null,
          startTime: '09:00',
          status: 'scheduled',
        };
        const taught = await loadDailyAttendance(pool!, ctx.orgId, day, [session], {
          campusIds: null,
          classIds: [tr.klass],
        });
        expect(taught.expected.map((s) => s.studentName)).toEqual(['試聽生']);
      });

      it('試聽還沒排定或取消了 → 不出現；已完成的照列', async () => {
        const session = await addSession(tr.klass, '09:00', '10:00');
        await book(tr.student, [session]);
        for (const status of ['pending', 'cancelled', 'completed']) {
          await book(await newStudent(status), [session], status);
        }
        expect(await names()).toEqual(['completed', '試聽生']);
      });

      it('停用的學生 → 不出現', async () => {
        const session = await addSession(tr.klass, '09:00', '10:00');
        await book(tr.student, [session]);
        await book(await newStudent('停用試聽生', false), [session]);
        expect(await names()).toEqual(['試聽生']);
      });
    });

    it('家長端：列出試聽堂並標記；沒人確認是 unconfirmed；點名寫缺席也不計本月缺席；分校算得到', async () => {
      const marked = await addSession(tr.klass, '09:00', '10:00');
      await book(tr.student, [marked, await addSession(tr.klass, '10:00', '11:00')]);
      await addSession(tr.klass, '11:00', '12:00');
      const listed = await openList();
      const event = listed.find((s) => s['sessionId'] === marked)!['eventId'];
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'absent')`,
        [ctx.orgId, event, tr.student],
      );
      at('12:30');
      Object.assign(ctx, { role: 'parent', children: [tr.student] });
      const range = `childId=${tr.student}&dateFrom=${day}&dateTo=${day}`;
      const days = await get<{
        data: Array<Record<string, unknown>>;
        meta: { monthlyAbsentCount: number };
      }>(`/api/me/attendance/days?${range}`);
      expect(days.data.map((r) => [r['startTime'], r['trial'], r['status'], r['derived']])).toEqual(
        [
          ['09:00', true, 'absent', null],
          ['10:00', true, null, 'unconfirmed'],
        ],
      );
      expect(days.meta.monthlyAbsentCount).toBe(0);
      const cards = await get<{ campuses: Array<{ id: string; mode: string }> }>(
        `/api/me/attendance/checkins?${range}`,
      );
      expect(cards.campuses.map((k) => [k.id, k.mode])).toEqual([[fx.daily, 'daily_checkin']]);
    });
  });
});
