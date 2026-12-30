import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cardPeriodsOf } from '../test-utils/card-periods';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { attendanceStatusesViaSql } from '../lib/session-pack-sql';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **停課期間刷卡、之後恢復上課 → 補出勤**（#3229），對真的本機 PostgREST＋Postgres 跑。
 * 班級頁與課表頁各有一支批次復課，兩支都要補。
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
const ctx = { orgId: '', userId: '', fault: null as Fault | null };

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

run('復課回補出勤（#3229）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const fx = { daily: '', per: '', dailyClass: '', perClass: '', carded: '', other: '' };

  const addSession = (klass: string, start: string, end: string, date = day) =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, $4, $5, $6, 'unassigned')`,
      [ctx.orgId, klass, date, start, end, 'cancelled'],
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
  /** 到班時刻固定成那天的 `at`：只算還沒下課的課（#3227），跟著跑測試的時刻走會時紅時綠 */
  const scan = async (studentId: string, campusId?: string, at = '08:30') => {
    expect((await postScan(studentId, campusId)).status).toBe(201);
    await q(
      `update daily_checkins set checked_in_at = $3::timestamptz where org_id = $1 and student_id = $2`,
      [ctx.orgId, studentId, `${day}T${at}:00+08:00`],
    );
  };
  const routes = ['/api/sessions/batch-uncancel', '/api/classes/:class/sessions/batch-uncancel'];
  const uncancel = async (path: string, sessionIds: string[], klass = fx.dailyClass) => {
    const res = await app.request(
      path.replace(':class', klass),
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionIds, dryRun: false }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      updated: number;
      attendanceBackfillFailed?: number | null;
    };
    expect(body.updated).toBe(sessionIds.length);
    return body.attendanceBackfillFailed;
  };
  /** 扣堂算式讀的出席數（停課的堂不算） */
  const attended = (studentId: string) =>
    attendanceStatusesViaSql(pool!, {
      orgId: ctx.orgId,
      classId: fx.dailyClass,
      studentId,
      since: null,
    });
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
    ctx.orgId = await one("insert into organizations (name) values ('#3229 契約：復課回補')", []);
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

  const clear = async () => {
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

  it.each(routes)(
    '%s：停課中刷卡 → 復課 → 有卡的 present、扣堂一次；沒卡的沒有紀錄',
    async (path) => {
      const session = await addSession(fx.dailyClass, '09:00', '10:00');
      await scan(fx.carded);
      expect(await records()).toEqual([]);

      expect(await uncancel(path, [session])).toBeUndefined();
      expect(await records()).toEqual(['09:00 有卡 present']);
      expect(await attended(fx.carded)).toEqual(['present']);
      expect(await attended(fx.other)).toEqual([]);

      // 復課後再刷一次卡，還是一筆
      await postScan(fx.carded);
      expect(await attended(fx.carded)).toEqual(['present']);
    },
  );

  it('停課前就有 event 的堂也補；已有的紀錄不覆蓋、被假單蓋到的寫請假', async () => {
    const at = async (start: string, end: string) => {
      const id = await addSession(fx.dailyClass, start, end);
      const event = await one(
        `insert into events (org_id, campus_id, event_type, title, event_date, start_time, end_time)
         values ($1, $2, 'session', '課', $3, $4, $5)`,
        [ctx.orgId, fx.daily, day, start, end],
      );
      await q('update sessions set event_id = $2 where id = $1', [id, event]);
      return { id, event };
    };
    const plain = await at('09:00', '10:00');
    const marked = await at('10:00', '11:00');
    const leave = await at('18:00', '19:00');
    await q(
      `insert into attendance_records (org_id, student_id, event_id, status, recorded_by, recorded_by_role)
       values ($1, $2, $3, 'absent', $4, 'admin')`,
      [ctx.orgId, fx.carded, marked.event, ctx.userId],
    );
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, start_time, end_time, submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, '18:00', '19:00', $4, 'admin')`,
      [ctx.orgId, fx.carded, day, ctx.userId],
    );
    await scan(fx.carded);

    await uncancel(routes[0]!, [plain.id, marked.id, leave.id]);
    expect(await records()).toEqual([
      '09:00 有卡 present',
      '10:00 有卡 absent',
      '18:00 有卡 on_leave',
    ]);
  });

  it('昨天停課、昨天有卡，今天才恢復 → 補昨天那堂；今天的堂不吃昨天的卡', async () => {
    const [row] = await q<{ d: string }>("select to_char($1::date - 1, 'YYYY-MM-DD') as d", [day]);
    const past = await addSession(fx.dailyClass, '09:00', '10:00', row!.d);
    const today = await addSession(fx.dailyClass, '10:00', '11:00');
    const card = (at: string) =>
      q(
        `insert into daily_checkins (org_id, student_id, checkin_date, campus_id, checked_in_at)
         values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, fx.carded, row!.d, fx.daily, at],
      );
    await card(`${row!.d}T08:30:00+08:00`);
    await uncancel(routes[0]!, [past, today]);
    expect(await records()).toEqual(['09:00 有卡 present']);

    // 今天晚上才補登昨天的到班：卡上是補登的時刻，昨天早上的課照樣補
    await clear();
    const again = await addSession(fx.dailyClass, '09:00', '10:00', row!.d);
    await card(`${day}T20:00:00+08:00`);
    await uncancel(routes[0]!, [again]);
    expect(await records()).toEqual(['09:00 有卡 present']);
  });

  it('下課後才刷的卡不補那堂，還沒下課的照補（#3227）', async () => {
    const over = await addSession(fx.dailyClass, '09:00', '10:00');
    const next = await addSession(fx.dailyClass, '10:00', '11:00');
    await scan(fx.carded, undefined, '10:00');
    await uncancel(routes[0]!, [over, next]);
    expect(await records()).toEqual(['10:00 有卡 present']);
  });

  it('試聽的人同一套：下課後才刷的卡不補，還沒下課的照補（#3230）', async () => {
    const over = await addSession(fx.dailyClass, '09:00', '10:00');
    const next = await addSession(fx.dailyClass, '10:00', '11:00');
    const guest = await one(
      "insert into students (org_id, name, grade) values ($1, '試聽生', 'J1')",
      [ctx.orgId],
    );
    try {
      const request = await one(
        `insert into trial_requests (org_id, student_id, course_id, requested_by, status, class_id)
         select $1, $2, course_id, $3, 'scheduled', id from classes where id = $4`,
        [ctx.orgId, guest, ctx.userId, fx.dailyClass],
      );
      await q(
        'insert into trial_sessions (trial_request_id, session_id) select $1, unnest($2::uuid[])',
        [request, [over, next]],
      );
      await q(
        `insert into daily_checkins (org_id, student_id, checkin_date, campus_id, checked_in_at)
         values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, guest, day, fx.daily, `${day}T10:00:00+08:00`],
      );
      await uncancel(routes[0]!, [over, next]);
      expect(await records()).toEqual(['10:00 試聽生 present']);
    } finally {
      await clear();
      await q('delete from trial_requests where org_id = $1', [ctx.orgId]);
      await q('delete from students where id = $1', [guest]);
    }
  });

  it('行政代刷時沒勾的堂，停課再恢復也不補；代刷當時停課的沒得勾，照補（#3318）', async () => {
    const ticked = await addSession(fx.dailyClass, '09:00', '10:00');
    const unticked = await addSession(fx.dailyClass, '10:00', '11:00');
    const cancelled = await addSession(fx.dailyClass, '11:00', '12:00');
    const both = [ticked, unticked];
    await q("update sessions set status = 'scheduled' where id = any($1::uuid[])", [both]);
    const res = await app.request(
      '/api/daily-checkins',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          studentId: fx.carded,
          checkinDate: day,
          campusId: fx.daily,
          sessionIds: [ticked],
        }),
      },
      env,
    );
    expect(res.status).toBe(201);
    expect(await records()).toEqual(['09:00 有卡 present']);
    // 到班時刻固定在三堂之前，沒補就只會是因為沒勾
    await q('update daily_checkins set checked_in_at = $2::timestamptz where org_id = $1', [
      ctx.orgId,
      `${day}T08:30:00+08:00`,
    ]);
    await q("update sessions set status = 'cancelled' where id = any($1::uuid[])", [both]);

    await uncancel(routes[0]!, [...both, cancelled]);
    expect(await records()).toEqual(['09:00 有卡 present', '11:00 有卡 present']);
  });

  it('隨堂點名分校的堂、別校的卡都不補', async () => {
    const per = await addSession(fx.perClass, '13:00', '14:00');
    const daily = await addSession(fx.dailyClass, '09:00', '10:00');
    await scan(fx.carded, fx.per);
    await uncancel(routes[0]!, [per, daily]);
    expect(await records()).toEqual([]);
  });

  it.each<[string, Fault, number | null]>([
    ['寫出勤', { table: 'attendance_records', method: 'upsert' }, 2],
    ['讀報名與打卡', { table: 'enrollments', method: 'select', arg: 'daily_checkins!inner' }, null],
    ['補 event', { table: 'events', method: 'insert' }, null],
  ])(
    '回補時%s失敗 → 課照樣恢復，兩支都回失敗幾位（不知道是誰回 null）',
    async (_l, fault, failed) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        for (const path of routes) {
          await clear();
          // 同一個學生兩堂都沒補到，算一位
          const sessions = [
            await addSession(fx.dailyClass, '09:00', '10:00'),
            await addSession(fx.dailyClass, '10:00', '11:00'),
          ];
          await scan(fx.carded);
          await scan(fx.other);
          ctx.fault = fault;
          expect(await uncancel(path, sessions)).toBe(failed);
          expect(log).toHaveBeenCalled();
          expect(
            await q("select id from sessions where org_id = $1 and status = 'scheduled'", [
              ctx.orgId,
            ]),
          ).toHaveLength(2);
        }
      } finally {
        log.mockRestore();
      }
    },
  );
});
