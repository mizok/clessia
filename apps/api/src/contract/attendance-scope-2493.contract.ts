// scope-contract: GET /api/attendance
// scope-contract: GET /api/attendance/sessions
// scope-contract: GET /api/attendance/student-day
// scope-contract: GET /api/attendance/roster/:eventId
// scope-contract: POST /api/attendance
// scope-contract: PATCH /api/attendance/batch
// scope-contract: PATCH /api/attendance/:id
// scope-contract: POST /api/attendance/roster/:eventId/check-in
// scope-contract: DELETE /api/attendance/roster/:eventId/check-in/:studentId
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#2493 上半：出勤 9 支舊端點的分校範圍契約認領**（保留類：授權範圍），對真的本機 PostgREST＋Postgres 跑。
 * 盤點時範圍已 OK（讀取用 `applyCampusFilter`，寫入與名單用 `resourceCampusAllowed` 比課堂的分校），這裡把它釘住。
 *
 * fixture：C1、C2；C2 班今天一堂課（含 event）、只在 C2 報名的「二校生」在那堂有一筆缺席紀錄。管理員只被指派 C1。
 * 受限 C1：三支列表讀不到那堂／那筆；名單 404；新增、批次點名、改單筆、取消請假、到班打卡、復原到班一律 403，紀錄沒變。
 * 範圍內放：C1 也有一堂一樣的課，受限 C1 對它讀得到、五支寫入照常；不受限對 C2 也照常。
 * 「照常」＝讀取 200、寫入 2xx；取消請假回 404「這個學生當天沒有請假」（找到課堂、過了範圍）。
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

run('#2493 出勤舊端點看分校範圍', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const TODAY = getCurrentTaipeiDateString();
  const fx = { c1: '', c2: '', s2: '', s3: '', event: '', session: '', record: '' };
  /** C1 那一份（範圍內放）：同樣一堂課、一位有紀錄、一位沒紀錄 */
  const own = { s1: '', s1b: '', event: '', session: '', record: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#2493 契約：出勤範圍')", []);
    fx.c1 = await one("insert into campuses (org_id, name) values ($1, 'C1')", [ctx.orgId]);
    fx.c2 = await one("insert into campuses (org_id, name) values ($1, 'C2')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
      [ctx.orgId, fx.c2, '數學 C2', subject],
    );
    const klass = await one(
      'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
      [ctx.orgId, fx.c2, course, '班 C2'],
    );
    fx.s2 = await one("insert into students (org_id, name, grade) values ($1, '二校生', 'J2')", [
      ctx.orgId,
    ]);
    // 二校生有一筆紀錄；三校生（同在 C2）沒有，給「新增一筆」用（同一人同一堂只能有一筆）
    fx.s3 = await one("insert into students (org_id, name, grade) values ($1, '二校新生', 'J2')", [
      ctx.orgId,
    ]);
    for (const student of [fx.s2, fx.s3]) {
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, klass, student],
      );
    }
    fx.event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '二校的課', $2, '08:00', '09:00', $3)`,
      [ctx.orgId, TODAY, fx.c2],
    );
    fx.session = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, '08:00', '09:00', 'scheduled', 'unassigned', $4)`,
      [ctx.orgId, klass, TODAY, fx.event],
    );
    fx.record = await one(
      `insert into attendance_records (org_id, event_id, student_id, status)
       values ($1, $2, $3, 'absent')`,
      [ctx.orgId, fx.event, fx.s2],
    );
    const course1 = await one(
      'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
      [ctx.orgId, fx.c1, '數學 C1', subject],
    );
    const class1 = await one(
      'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
      [ctx.orgId, fx.c1, course1, '班 C1'],
    );
    for (const key of ['s1', 's1b'] as const) {
      own[key] = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
        ctx.orgId,
        key === 's1' ? '一校生' : '一校新生',
      ]);
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, class1, own[key]],
      );
    }
    own.event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '一校的課', $2, '08:00', '09:00', $3)`,
      [ctx.orgId, TODAY, fx.c1],
    );
    own.session = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, '08:00', '09:00', 'scheduled', 'unassigned', $4)`,
      [ctx.orgId, class1, TODAY, own.event],
    );
    own.record = await one(
      `insert into attendance_records (org_id, event_id, student_id, status)
       values ($1, $2, $3, 'absent')`,
      [ctx.orgId, own.event, own.s1],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from attendance_records where org_id = $1',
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

  const call = async (scope: 'all' | 'c1', method: string, path: string, body?: unknown) => {
    ctx.campusScope = scope === 'all' ? null : [fx.c1];
    try {
      return await app.request(
        `/api/attendance${path}`,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        env,
      );
    } finally {
      ctx.campusScope = null;
    }
  };
  const records = async () =>
    JSON.stringify(
      await q('select student_id, status, note from attendance_records where event_id = $1', [
        fx.event,
      ]),
    );
  const text = async (scope: 'all' | 'c1', path: string) => {
    const res = await call(scope, 'GET', path);
    expect(`${path} → ${res.status}`).toBe(`${path} → 200`);
    return JSON.stringify(await res.json());
  };

  /** 五支寫入：event／record 是哪一堂的、who 有紀錄、fresh 沒紀錄（新增用） */
  const writesFor = (
    event: string,
    record: string,
    who: string,
    fresh: string,
  ): Array<[string, string, unknown]> => [
    ['POST', '', { studentId: fresh, eventId: event, status: 'present' }],
    ['PATCH', '/batch', { eventId: event, updates: [{ studentId: who, status: 'present' }] }],
    ['PATCH', `/${record}`, { status: 'present', note: '改了' }],
    ['POST', `/roster/${event}/check-in`, { studentId: who }],
    // #2651 N-14：復原剛才那一筆（同一個呼叫者標的人工到班）；範圍外同樣 403
    ['DELETE', `/roster/${event}/check-in/${who}`, undefined],
  ];
  /** 過得了範圍：寫入 2xx */
  const expectPasses = async (scope: 'all' | 'c1', writes: Array<[string, string, unknown]>) => {
    for (const [method, path, body] of writes) {
      const res = await call(scope, method, path, body);
      const got = `${scope} ${method} ${path} → ${res.status} ${JSON.stringify(await res.json())}`;
      expect(got).toMatch(/→ 20\d /);
    }
  };

  it('三支列表：受限 C1 讀不到二校的課與紀錄；不受限讀得到', async () => {
    const list = `?dateFrom=${TODAY}&dateTo=${TODAY}`;
    expect(await text('c1', list)).not.toContain(fx.record);
    expect(await text('all', list)).toContain(fx.record);
    const sessions = `/sessions?date=${TODAY}`;
    expect(await text('c1', sessions)).not.toContain(fx.session);
    expect(await text('all', sessions)).toContain(fx.session);
    const day = `/student-day?studentId=${fx.s2}&date=${TODAY}`;
    expect(await text('c1', day)).not.toContain(fx.session);
    expect(await text('all', day)).toContain(fx.session);
  });

  // 儀表板代刷的勾堂清單靠每堂的分校過濾（#3227）：不回分校，已下課的課就不會跳出來勾
  it('student-day 每堂都帶那堂的分校', async () => {
    const campusOf = async (student: string) => {
      const res = await call('all', 'GET', `/student-day?studentId=${student}&date=${TODAY}`);
      const { data } = (await res.json()) as {
        data: { sessions: Array<{ sessionId: string; campusId: string | null }> };
      };
      return data.sessions.map((s) => [s.sessionId, s.campusId]);
    };
    expect(await campusOf(own.s1)).toEqual([[own.session, fx.c1]]);
    expect(await campusOf(fx.s2)).toEqual([[fx.session, fx.c2]]);
  });

  // R17（#3279）：看單一學生給全部分校、別校唯讀；看整間分校仍只給自己的
  it('跨校學生：受限 C1 帶學生查 → 兩校都有、別校 canEdit=false；不帶學生 → 只有自己分校；別校照樣改不了', async () => {
    const both = await one(
      "insert into students (org_id, name, grade) values ($1, '跨校生', 'J2')",
      [ctx.orgId],
    );
    const recordOf: Record<string, string> = {};
    for (const [campus, session, event] of [
      ['C1', own.session, own.event],
      ['C2', fx.session, fx.event],
    ] as const) {
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         select $1, class_id, $2, 'active', 'monthly', 1000, '2026-01-01' from sessions where id = $3`,
        [ctx.orgId, both, session],
      );
      recordOf[campus] = await one(
        "insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'absent')",
        [ctx.orgId, event, both],
      );
    }
    try {
      const list = async (scope: 'all' | 'c1', qs: string) =>
        (
          (await (await call(scope, 'GET', qs)).json()) as {
            data: Array<{ id: string; campusName: string; canEdit: boolean }>;
          }
        ).data
          .filter((r) => Object.values(recordOf).includes(r.id))
          .map((r) => `${r.campusName} ${r.canEdit}`)
          .sort();
      expect(await list('c1', `?studentId=${both}`)).toEqual(['C1 true', 'C2 false']);
      expect(await list('all', `?studentId=${both}`)).toEqual(['C1 true', 'C2 true']);
      expect(await list('c1', `?dateFrom=${TODAY}&dateTo=${TODAY}`)).toEqual(['C1 true']);
      const res = await call('c1', 'PATCH', `/${recordOf['C2']}`, { status: 'present' });
      expect(res.status).toBe(403);
      // 登記請假前的預覽：同一個判準，每堂標校名
      const day = async (scope: 'all' | 'c1', student: string) =>
        (
          (await (
            await call(scope, 'GET', `/student-day?studentId=${student}&date=${TODAY}`)
          ).json()) as {
            data: { sessions: Array<{ sessionId: string; campusName: string | null }> };
          }
        ).data.sessions
          .map((s) => `${s.sessionId} ${s.campusName}`)
          .sort();
      const twoCampuses = [`${own.session} C1`, `${fx.session} C2`].sort();
      expect(await day('c1', both)).toEqual(twoCampuses);
      expect(await day('all', both)).toEqual(twoCampuses);
      expect(await day('c1', own.s1)).toEqual([`${own.session} null`]);
      // 只在別校報名的學生：帶他的 id 查也是空的
      expect(await text('c1', `?studentId=${fx.s2}`)).not.toContain(fx.record);
    } finally {
      await q('delete from attendance_records where student_id = $1', [both]);
      await q('delete from enrollments where student_id = $1', [both]);
      await q('delete from students where id = $1', [both]);
    }
  });

  // #3333：課都在同一間別校，但呼叫者管不到那間 —— 看的是課在哪間分校，不是學生報過哪幾間
  it('C1 的報名已作廢、只在 C2 上課的學生：受限 C1 預覽標 C2、列表 canEdit=false；不受限不標', async () => {
    const moved = await one(
      "insert into students (org_id, name, grade) values ($1, '轉校生', 'J2')",
      [ctx.orgId],
    );
    try {
      for (const [session, status] of [
        [own.session, 'void'],
        [fx.session, 'active'],
      ]) {
        await q(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
           select $1, class_id, $2, $4, 'monthly', 1000, '2026-01-01' from sessions where id = $3`,
          [ctx.orgId, moved, session, status],
        );
      }
      await q(
        "insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'absent')",
        [ctx.orgId, fx.event, moved],
      );
      const get = async <T>(scope: 'all' | 'c1', path: string) =>
        ((await (await call(scope, 'GET', path)).json()) as { data: T }).data;
      const day = async (scope: 'all' | 'c1') =>
        (
          await get<{ sessions: Array<{ sessionId: string; campusName: string | null }> }>(
            scope,
            `/student-day?studentId=${moved}&date=${TODAY}`,
          )
        ).sessions.map((s) => [s.sessionId, s.campusName]);
      expect(await day('c1')).toEqual([[fx.session, 'C2']]);
      expect(await day('all')).toEqual([[fx.session, null]]);
      const list = await get<Array<{ campusName: string; canEdit: boolean }>>(
        'c1',
        `?studentId=${moved}`,
      );
      expect(list.map((r) => [r.campusName, r.canEdit])).toEqual([['C2', false]]);
    } finally {
      await q('delete from attendance_records where student_id = $1', [moved]);
      await q('delete from enrollments where student_id = $1', [moved]);
      await q('delete from students where id = $1', [moved]);
    }
  });

  it('名單與五支寫入：受限 C1 → 名單 404、寫入 403，紀錄沒變；不受限過得了範圍那一關', async () => {
    const roster = await call('c1', 'GET', `/roster/${fx.event}`);
    expect(roster.status).toBe(404);
    expect(JSON.stringify(await roster.json())).not.toContain('二校生');
    expect(await text('all', `/roster/${fx.event}`)).toContain('二校生');

    const writes = writesFor(fx.event, fx.record, fx.s2, fx.s3);
    const before = await records();
    for (const [method, path, body] of writes) {
      expect(`${method} ${path} → ${(await call('c1', method, path, body)).status}`).toBe(
        `${method} ${path} → 403`,
      );
    }
    expect(await records()).toBe(before);
    await expectPasses('all', writes);
  });

  it('修改出勤：找不到那一筆回 404（#3724）', async () => {
    const res = await call('all', 'PATCH', `/${crypto.randomUUID()}`, { status: 'present' });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('新增出勤：找不到那堂課回 404（#3724）', async () => {
    const res = await call('all', 'POST', '', {
      studentId: fx.s2,
      eventId: crypto.randomUUID(),
      status: 'present',
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('範圍內放：受限 C1 讀得到一校的課與紀錄、名單 200，五支寫入照常', async () => {
    const list = `?dateFrom=${TODAY}&dateTo=${TODAY}`;
    expect(await text('c1', list)).toContain(own.record);
    expect(await text('c1', `/sessions?date=${TODAY}`)).toContain(own.session);
    expect(await text('c1', `/student-day?studentId=${own.s1}&date=${TODAY}`)).toContain(
      own.session,
    );
    expect(await text('c1', `/roster/${own.event}`)).toContain('一校生');
    await expectPasses('c1', writesFor(own.event, own.record, own.s1, own.s1b));
  });
});
