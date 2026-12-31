import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3705 D：今天誰訂了便當**（`GET /api/meals-today`），對真的本機 PostgREST＋Postgres 跑。
 *
 * - 有 `basic_operations` 的管理員看得到；權限空的、老師、家長都不行。財務的便當、帳單、退班視窗照舊擋普通。
 * - 只有台北的今天、只列有訂的、餐記的分校在範圍內。回應三層都**剛好**那幾個欄位（沒有任何金額）。
 * - 今天這裡沒有他的課照列（`sessions: []`）；課只在範圍外分校的是 `classElsewhere`、不帶班名。
 * - 請假照堂標（綁定堂次、單日時間窗、整天假）。
 *
 * 程式的時鐘固定在台北 3/1 00:30（UTC 還是 2/28）：用 UTC 的日期就會讀到昨天那份。
 */
// scope-contract: GET /api/meals-today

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

const BASIC = ['basic_operations'];
const ctx = {
  orgId: '',
  userId: '',
  role: 'admin',
  permissions: BASIC as string[],
  campusScope: null as string[] | null,
};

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
      set('roles', [ctx.role]);
      set('permissions', ctx.permissions);
      set('activeRole', ctx.role);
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

const TODAY = '2027-03-01';
const YESTERDAY = '2027-02-28';
const TOMORROW = '2027-03-02';
const NOW = new Date(`${TODAY}T00:30:00+08:00`);

interface Row {
  studentId: string;
  studentName: string;
  campusName: string;
  sessions: Array<{ className: string; startTime: string; onLeave: boolean }>;
  classElsewhere: boolean;
}

run('#3705 D 今天誰訂了便當', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;
  const fx = { campusA: '', campusB: '', otherOrg: '', enrollment: '' };
  const id: Record<string, string> = {};

  const send = async (path: string, method = 'GET', body?: object) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    return { status: res.status, body: (await res.json().catch(() => null)) as never };
  };
  const list = async (path = '/api/meals-today') => {
    const res = await send(path);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as { data: Row[] };
  };
  const byName = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.studentName, r]));
  const as = async <T>(
    who: { permissions?: string[]; campusScope?: string[] | null; role?: string },
    fn: () => Promise<T>,
  ) => {
    Object.assign(ctx, { permissions: BASIC, campusScope: null, role: 'admin' }, who);
    try {
      return await fn();
    } finally {
      Object.assign(ctx, { permissions: BASIC, campusScope: null, role: 'admin' });
    }
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3705 D 契約：今天的便當')",
      [],
    );
    fx.otherOrg = await one(
      "insert into organizations (name) values ('#3705 D 契約：別的機構')",
      [],
    );
    fx.campusA = await one("insert into campuses (org_id, name) values ($1, '甲校')", [ctx.orgId]);
    fx.campusB = await one("insert into campuses (org_id, name) values ($1, '乙校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const klass = async (campus: string, name: string) => {
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, name, subject],
      );
      const classId = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, course, name],
      );
      courseOf[classId] = course;
      return classId;
    };
    const courseOf: Record<string, string> = {};
    const morning = await klass(fx.campusA, '早班');
    const afternoon = await klass(fx.campusA, '午班');
    const stopped = await klass(fx.campusA, '停課班');
    const far = await klass(fx.campusB, '乙校專屬班');
    const session = (classId: string, start: string, status = 'scheduled') =>
      one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, $4, $5, $6, 'unassigned')`,
        [ctx.orgId, classId, TODAY, start, `${Number(start.slice(0, 2)) + 2}:00`, status],
      );
    id['am'] = await session(morning, '09:00');
    await session(afternoon, '14:00');
    await session(stopped, '10:00', 'cancelled');
    id['far'] = await session(far, '10:00');

    const student = async (name: string) =>
      (id[name] = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
        ctx.orgId,
        name,
      ]));
    const enroll = (studentId: string, classId: string) =>
      one(
        `insert into enrollments (org_id, class_id, student_id, status, effective_from)
         values ($1, $2, $3, 'active', '2027-01-01')`,
        [ctx.orgId, classId, studentId],
      );
    const meal = (studentId: string, campus: string, date = TODAY, ordered = true) =>
      q(
        `insert into meal_records (org_id, student_id, meal_date, campus_id, ordered, chargeable, unit_price)
         values ($1, $2, $3, $4, $5, true, 80)`,
        [ctx.orgId, studentId, date, campus, ordered],
      );
    const leave = (studentId: string, times: [string, string] | null = null) =>
      one(
        `insert into leave_requests (org_id, student_id, start_date, end_date, start_time, end_time, submitted_by, submitted_by_role)
         values ($1, $2, $3, $3, $4, $5, $6, 'admin')`,
        [ctx.orgId, studentId, TODAY, times?.[0] ?? null, times?.[1] ?? null, ctx.userId],
      );

    // 甲乙丙：早、午兩堂；甲綁早上那堂的假、乙單日 8:30–10:30、丙整天
    for (const name of ['甲', '乙', '丙']) {
      const s = await student(name);
      fx.enrollment = await enroll(s, morning);
      await enroll(s, afternoon);
      await meal(s, fx.campusA);
    }
    const bound = await leave(id['甲']!);
    await q(
      'insert into leave_request_sessions (leave_request_id, session_id, org_id) values ($1, $2, $3)',
      [bound, id['am'], ctx.orgId],
    );
    await leave(id['乙']!, ['08:30', '10:30']);
    await leave(id['丙']!);
    // 丁：唯一的課停了、便當保留；戊：沒報名、另外訂
    await enroll(await student('丁'), stopped);
    await meal(id['丁']!, fx.campusA);
    await meal(await student('戊'), fx.campusA);
    // 己：課在乙校、餐記在甲校；庚：餐記在乙校
    await enroll(await student('己'), far);
    await meal(id['己']!, fx.campusA);
    await meal(await student('庚'), fx.campusB);
    // 便當算有課的跟停課調課那支同一組（#3468、#3494）：待繳費算、試聽算、停權不算
    const trial = async (studentId: string, classId: string, sessionId: string) => {
      const request = await one(
        `insert into trial_requests (org_id, student_id, course_id, class_id, requested_by, status)
         values ($1, $2, $3, $4, $5, 'scheduled')`,
        [ctx.orgId, studentId, courseOf[classId], classId, ctx.userId],
      );
      await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
        request,
        sessionId,
      ]);
    };
    const pending = (studentId: string, classId: string) =>
      q(
        `insert into enrollments (org_id, class_id, student_id, status, effective_from)
         values ($1, $2, $3, 'pending_payment', '2027-01-01')`,
        [ctx.orgId, classId, studentId],
      );
    await pending(await student('子'), morning);
    await meal(id['子']!, fx.campusA);
    await trial(await student('丑'), morning, id['am']!);
    await meal(id['丑']!, fx.campusA);
    const suspended = await enroll(await student('寅'), morning);
    await q("update enrollments set status = 'suspended' where id = $1", [suspended]);
    // 觸發器用資料庫的現在當停權起點；課固定在 3/1，起點也固定在它之前（不然真實日期過了 3/1 就變成停權前的課）
    await q(
      "update enrollment_pauses set started_at = '2027-02-01T00:00:00+08:00' where enrollment_id = $1",
      [suspended],
    );
    await meal(id['寅']!, fx.campusA);
    // 未：先待繳費、今天上完早上那堂才繳費 —— 繳費前那段（unpaid）蓋到那堂，便當照算有課（#3468）
    const paidLater = await one(
      `insert into enrollments (org_id, class_id, student_id, status, effective_from)
       values ($1, $2, $3, 'pending_payment', '2027-01-01')`,
      [ctx.orgId, morning, await student('未')],
    );
    await q("update enrollments set status = 'active' where id = $1", [paidLater]);
    // 觸發器用資料庫的現在記起訖；寫死成 2/1 起、3/1 那堂下課（11:00）之後才繳
    const unpaid = await q<{ id: string }>(
      `update enrollment_pauses set started_at = '2027-02-01T00:00:00+08:00', ended_at = '2027-03-01T12:00:00+08:00'
        where enrollment_id = $1 and kind = 'unpaid' returning id`,
      [paidLater],
    );
    expect(unpaid).toHaveLength(1);
    await meal(id['未']!, fx.campusA);
    // 待繳費但明天才開始、試聽已取消：都不算今天有課
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, effective_from)
       values ($1, $2, $3, 'pending_payment', $4)`,
      [ctx.orgId, morning, await student('巳'), TOMORROW],
    );
    await meal(id['巳']!, fx.campusA);
    await trial(await student('午'), morning, id['am']!);
    await q("update trial_requests set status = 'cancelled' where student_id = $1", [id['午']]);
    await meal(id['午']!, fx.campusA);
    // 課只在乙校的待繳費、試聽，餐記在甲校
    await pending(await student('卯'), far);
    await meal(id['卯']!, fx.campusA);
    await trial(await student('辰'), far, id['far']!);
    await meal(id['辰']!, fx.campusA);
    // 不列：辛沒訂、壬只有昨天和明天、別的機構的
    await meal(await student('辛'), fx.campusA, TODAY, false);
    await meal(await student('壬'), fx.campusA, YESTERDAY);
    await meal(id['壬']!, fx.campusA, TOMORROW);
    const otherCampus = await one("insert into campuses (org_id, name) values ($1, '別校')", [
      fx.otherOrg,
    ]);
    const otherStudent = await one(
      "insert into students (org_id, name, grade) values ($1, '別機構生', 'J2')",
      [fx.otherOrg],
    );
    await q(
      `insert into meal_records (org_id, student_id, meal_date, campus_id, ordered, chargeable, unit_price)
       values ($1, $2, $3, $4, true, true, 80)`,
      [fx.otherOrg, otherStudent, TODAY, otherCampus],
    );

    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    for (const org of [ctx.orgId, fx.otherOrg].filter(Boolean)) {
      for (const table of [
        'meal_records',
        'trial_requests',
        'leave_request_sessions',
        'leave_requests',
        'enrollments',
        'sessions',
        'classes',
        'courses',
        'subjects',
        'students',
        'audit_logs',
        'campuses',
      ]) {
        await q(`delete from ${table} where org_id = $1`, [org]);
      }
      await q('delete from organizations where id = $1', [org]);
    }
  }, 120_000);

  it('普通：只列今天有訂的；三層欄位剛好那幾個，沒有任何金額', async () => {
    const body = await as({}, () => list());
    expect(Object.keys(body)).toEqual(['data']);
    for (const row of body.data) {
      expect(Object.keys(row).sort()).toEqual(
        ['campusName', 'classElsewhere', 'sessions', 'studentId', 'studentName'].sort(),
      );
      for (const s of row.sessions) {
        expect(Object.keys(s).sort()).toEqual(['className', 'onLeave', 'startTime']);
      }
    }
    expect(body.data.map((r) => r.studentName).sort()).toEqual(
      [
        '甲',
        '乙',
        '丙',
        '丁',
        '戊',
        '己',
        '庚',
        '子',
        '丑',
        '寅',
        '卯',
        '辰',
        '巳',
        '午',
        '未',
      ].sort(),
    );
    const rows = byName(body.data);
    expect(rows['庚']).toMatchObject({ campusName: '乙校' });
    expect(rows['己']).toMatchObject({
      campusName: '甲校',
      sessions: [{ className: '乙校專屬班', startTime: '10:00', onLeave: false }],
      classElsewhere: false,
    });
  });

  it('請假照堂標：綁定那堂、單日時間窗蓋到的那堂、整天假兩堂都標', async () => {
    const rows = byName((await as({}, () => list())).data);
    const flags = (name: string) => rows[name]!.sessions.map((s) => [s.className, s.onLeave]);
    expect(flags('甲')).toEqual([
      ['早班', true],
      ['午班', false],
    ]);
    expect(flags('乙')).toEqual([
      ['早班', true],
      ['午班', false],
    ]);
    expect(flags('丙')).toEqual([
      ['早班', true],
      ['午班', true],
    ]);
    expect(rows['甲']!.sessions.map((s) => s.startTime)).toEqual(['09:00', '14:00']);
  });

  it('待繳費、試聽、上完課才繳費的那堂照算有課；停權中、還沒開始的待繳費、取消的試聽不算', async () => {
    const rows = byName((await as({}, () => list())).data);
    const morningOnly = [{ className: '早班', startTime: '09:00', onLeave: false }];
    expect(rows['子']).toMatchObject({ sessions: morningOnly, classElsewhere: false });
    expect(rows['丑']).toMatchObject({ sessions: morningOnly, classElsewhere: false });
    expect(rows['未']).toMatchObject({ sessions: morningOnly, classElsewhere: false });
    expect(rows['寅']).toMatchObject({ sessions: [], classElsewhere: false });
    expect(rows['巳']).toMatchObject({ sessions: [], classElsewhere: false });
    expect(rows['午']).toMatchObject({ sessions: [], classElsewhere: false });
    const far = [{ className: '乙校專屬班', startTime: '10:00', onLeave: false }];
    expect(rows['卯']).toMatchObject({ sessions: far, classElsewhere: false });
    expect(rows['辰']).toMatchObject({ sessions: far, classElsewhere: false });
  });

  it('今天這裡沒有他的課照列：停課保留、另外訂的 sessions 空、classElsewhere false', async () => {
    const rows = byName((await as({}, () => list())).data);
    expect(rows['丁']).toMatchObject({ sessions: [], classElsewhere: false });
    expect(rows['戊']).toMatchObject({ sessions: [], classElsewhere: false });
  });

  it('只管甲校：乙校記的餐不列；課只在乙校的是 classElsewhere、不帶班名；頂欄指名乙校 403', async () => {
    const body = await as({ campusScope: [fx.campusA] }, () => list());
    expect(body.data.map((r) => r.studentName)).not.toContain('庚');
    for (const name of ['己', '卯', '辰']) {
      expect(byName(body.data)[name], name).toMatchObject({ sessions: [], classElsewhere: true });
    }
    expect(JSON.stringify(body)).not.toContain('乙校專屬班');
    // 一間分校都沒被指派＝0 列
    expect((await as({ campusScope: [] }, () => list())).data).toEqual([]);
    const narrowed = await as({}, () => list(`/api/meals-today?campusId=${fx.campusA}`));
    expect(narrowed).toEqual(body);
    expect(
      (
        await as({ campusScope: [fx.campusA] }, () =>
          send(`/api/meals-today?campusId=${fx.campusB}`),
        )
      ).status,
    ).toBe(403);
  });

  it('日期參數不吃：帶昨天也只回今天', async () => {
    const today = await as({}, () => list());
    expect(await as({}, () => list(`/api/meals-today?date=${YESTERDAY}`))).toEqual(today);
  });

  it('「今天」是台北的日期：同一天 23:59 一樣；隔天就換成明天那份', async () => {
    const today = await as({}, () => list());
    vi.setSystemTime(new Date(`${TODAY}T23:59:00+08:00`));
    try {
      expect(await as({}, () => list())).toEqual(today);
      vi.setSystemTime(new Date(`${TOMORROW}T12:00:00+08:00`));
      expect((await as({}, () => list())).data.map((r) => r.studentName)).toEqual(['壬']);
    } finally {
      vi.setSystemTime(NOW);
    }
  });

  it('權限：空的、老師、家長 403；普通打財務的便當、帳單、退班視窗照舊 403', async () => {
    expect((await as({ permissions: [] }, () => send('/api/meals-today'))).status).toBe(403);
    expect((await as({ role: 'teacher' }, () => send('/api/meals-today'))).status).toBe(403);
    expect((await as({ role: 'parent' }, () => send('/api/meals-today'))).status).toBe(403);
    for (const [path, method, body] of [
      [`/api/meals?date=${TODAY}`, 'GET'],
      ['/api/meals/batch', 'POST', { date: TODAY, rows: [] }],
      ['/api/invoices', 'GET'],
      [`/api/enrollments/${fx.enrollment}/withdrawal`, 'GET'],
    ] as Array<[string, string, object?]>) {
      expect((await as({}, () => send(path, method, body))).status, path).toBe(403);
    }
    // 高級（有財務）也看得到同一份
    expect(
      (await as({ permissions: ['basic_operations', 'manage_finance'] }, () => list())).data,
    ).toHaveLength(15);
  });
});
