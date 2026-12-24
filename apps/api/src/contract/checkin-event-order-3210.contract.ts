import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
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
  method: 'insert' | 'upsert' | 'select';
  /** 只弄壞第一個參數含這段字的那次（同一張表有好幾種讀法時用） */
  arg?: string;
}
const ctx = {
  orgId: '',
  userId: '',
  role: 'admin',
  children: null as string[] | null,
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
        'insert into campuses (org_id, name, attendance_mode) values ($1, $2, $3)',
        [ctx.orgId, campusKey, mode],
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
});
