// scope-contract: GET /api/contact-book
// scope-contract: GET /api/contact-book/missing
// scope-contract: GET /api/contact-book/missing/summary
// scope-contract: PUT /api/contact-book
// scope-contract: POST /api/contact-book/remind
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { SEED_STAFF_USER } from '../test-utils/seed-borrow';

/**
 * **聯絡簿三支 GET 套分校範圍**（#1994），對真的本機 PostgREST 跑 —— 範圍條件在 join 裡
 * （`scope_student:students!inner(enrollments!inner(classes!inner(campus_id)))`），替身不解析 embed 的過濾，量不到。
 *
 * 自建一個 org：兩個分校各一個開聯絡簿的班；a 只在 C1、b 只在 C2、ab 兩邊都有。
 * 受限 C1 的管理員：列表只看得到 a 與 ab 的聯絡簿；缺漏名單與統計裡沒有 b；
 * 空範圍什麼都看不到。測完整個 org 刪掉。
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

const ctx: { orgId: string; userId: string; campusScope: string[] | null; roles: string[] } = {
  orgId: '',
  userId: '',
  campusScope: null,
  roles: ['admin'],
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
      set('roles', ctx.roles);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', ctx.roles[0]);
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', ctx.campusScope);
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('聯絡簿三支 GET 的分校範圍（#1994）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const WRITTEN = '2026-09-01';
  const MISSING = '2026-09-02';
  const fx = {
    c1: '',
    c2: '',
    a: '',
    b: '',
    ab: '',
    q: '',
    c1Class: '',
    c2Class: '',
    adminUser: '',
    teacherUser: '',
    otherUser: '',
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(
      "select r.user_id from user_roles r where r.role = 'admin' limit 1",
    );
    ctx.userId = admin!.user_id;
    fx.adminUser = admin!.user_id;
    // #2080-1：老師身分（只任教 C1 的班）—— 借 seed 裡一位有 teacher 角色、但不是管理員的使用者
    const [teacher] = await q<{ user_id: string }>(
      `select r.user_id from user_roles r where r.role = 'teacher'
         and not exists (select 1 from user_roles a where a.user_id = r.user_id and a.role = 'admin')
         and r.${SEED_STAFF_USER}
       order by r.user_id limit 1`,
    );
    fx.teacherUser = teacher!.user_id;
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#1994 契約：聯絡簿分校範圍') returning id",
      )
    )[0]!.id;
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '國語') returning id",
      [ctx.orgId],
    );
    const klass: Record<string, string> = {};
    for (const key of ['c1', 'c2'] as const) {
      const [campus] = await q<{ id: string }>(
        'insert into campuses (org_id, name) values ($1, $2) returning id',
        [ctx.orgId, key],
      );
      fx[key] = campus!.id;
      const [course] = await q<{ id: string }>(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, campus!.id, `國語 ${key}`, subject!.id],
      );
      const [k] = await q<{ id: string }>(
        `insert into classes (org_id, campus_id, course_id, name, uses_contact_book)
         values ($1, $2, $3, $4, true) returning id`,
        [ctx.orgId, campus!.id, course!.id, `班 ${key}`],
      );
      klass[key] = k!.id;
      // 兩天都有課：缺漏名單只算「那天有課」的班
      for (const date of [WRITTEN, MISSING]) {
        await q(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
           values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned')`,
          [ctx.orgId, k!.id, date],
        );
      }
    }
    const student = async (name: string, classes: string[]) => {
      const [s] = await q<{ id: string }>(
        "insert into students (org_id, name, grade) values ($1, $2, 'P5') returning id",
        [ctx.orgId, name],
      );
      for (const k of classes) {
        await q(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
           values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
          [ctx.orgId, k, s!.id],
        );
      }
      // WRITTEN 那天每個人都寫了；MISSING 那天都沒寫
      await q(
        `insert into contact_book_entries (org_id, student_id, entry_date, content)
         values ($1, $2, $3, $4)`,
        [ctx.orgId, s!.id, WRITTEN, `${name} 的聯絡簿`],
      );
      return s!.id;
    };
    const [staff] = await q<{ id: string }>(
      "insert into staff (org_id, user_id, display_name) values ($1, $2, '一校老師') returning id",
      [ctx.orgId, fx.teacherUser],
    );
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from, effective_to)
       values ($1, 1, '18:00', '19:00', $2, '2026-01-01', null)`,
      [klass['c1']!, staff!.id],
    );
    fx.c1Class = klass['c1']!;
    fx.c2Class = klass['c2']!;
    fx.a = await student('只在一校', [klass['c1']!]);
    fx.b = await student('只在二校', [klass['c2']!]);
    fx.ab = await student('兩校都有', [klass['c1']!, klass['c2']!]);
    // #2080-2：c1 那天的課排給一位上課老師（c2 那堂見下面二讀那段）
    const [teacher1] = await q<{ id: string }>(
      "insert into staff (org_id, user_id, display_name) values ($1, $2, '游佩珊') returning id",
      [ctx.orgId, ctx.userId],
    );
    await q(
      `update sessions set teacher_id = $1, assignment_status = 'assigned'
       where org_id = $2 and class_id = $3 and session_date = $4`,
      [teacher1!.id, ctx.orgId, klass['c1'], MISSING],
    );
    // 二讀（#2180）：c2 那堂也排一位老師 —— 受限 C1 不能看到這個名字
    const [other] = await q<{ user_id: string }>(
      // 不能跟上面兩位（管理員、#2080-1 的一校老師）同人：staff 的 (org_id, user_id) 唯一
      'select user_id from user_roles where user_id <> all($1::text[]) order by user_id limit 1',
      [[ctx.userId, fx.teacherUser]],
    );
    fx.otherUser = other!.user_id;
    const [teacher2] = await q<{ id: string }>(
      "insert into staff (org_id, user_id, display_name) values ($1, $2, '二校老師') returning id",
      [ctx.orgId, other!.user_id],
    );
    await q(
      `update sessions set teacher_id = $1, assignment_status = 'assigned'
       where org_id = $2 and class_id = $3 and session_date = $4`,
      [teacher2!.id, ctx.orgId, klass['c2'], MISSING],
    );
    // 「C1 有報名、但那班當天沒課；當天有課的只有 C2 那班」的學生（不寫聯絡簿，不影響列表那幾條）
    const [campus1Quiet] = await q<{ id: string }>(
      `insert into classes (org_id, campus_id, course_id, name, uses_contact_book)
       select org_id, campus_id, course_id, '班 c1 今天沒課', true from classes where id = $1 returning id`,
      [klass['c1']],
    );
    const [qs] = await q<{ id: string }>(
      "insert into students (org_id, name, grade) values ($1, '一校沒課二校有課', 'P5') returning id",
      [ctx.orgId],
    );
    fx.q = qs!.id;
    for (const k of [campus1Quiet!.id, klass['c2']!]) {
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, k, fx.q],
      );
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from notifications where org_id = $1',
      'delete from contact_book_entries where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from staff where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from schedules where class_id in (select id from classes where org_id = $1)',
      'delete from staff where org_id = $1',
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

  const get = async <T>(path: string, scope: 'all' | 'c1' | 'none') => {
    ctx.campusScope = scope === 'all' ? null : scope === 'c1' ? [fx.c1] : [];
    try {
      const res = await app.request(path, {}, env);
      expect(res.status).toBe(200);
      return (await res.json()) as T;
    } finally {
      ctx.campusScope = null;
    }
  };
  type List = {
    data: Array<{ studentId: string; entryDate: string; content: string; classNames: string[] }>;
    meta: { total: number };
  };
  type Missing = {
    data: Array<{
      studentId: string;
      classes: Array<{ classId: string; teacherNames: string[]; studentCount: number }>;
    }>;
    meta: { total: number };
  };
  type Summary = { data: Array<{ date: string; missingCount: number }> };

  it('列表：受限 C1 只看得到 C1 學生（含跨校的）的聯絡簿，別校的內容不出現', async () => {
    const path = `/api/contact-book?from=${WRITTEN}&to=${WRITTEN}`;
    const all = await get<List>(path, 'all');
    expect(new Set(all.data.map((r) => r.studentId))).toEqual(new Set([fx.a, fx.b, fx.ab]));

    const c1 = await get<List>(path, 'c1');
    expect(new Set(c1.data.map((r) => r.studentId))).toEqual(new Set([fx.a, fx.ab]));
    expect(c1.meta.total).toBe(2);
    expect(JSON.stringify(c1)).not.toContain('只在二校');

    const none = await get<List>(path, 'none');
    expect(none).toEqual({ data: [], meta: { total: 0 } });
  });

  // #2080-1：班名的 embed（students → enrollments → classes，不帶 !inner）跟 SCOPE_EMBED 是兩條別名，
  // 互不干擾：範圍照樣縮學生、班名另外只列範圍內的班
  it('列表的班名：只列範圍內的班；跨校學生在受限 C1 下只露出 C1 的班名', async () => {
    const path = `/api/contact-book?from=${WRITTEN}&to=${WRITTEN}`;
    const names = (list: List) =>
      Object.fromEntries(list.data.map((r) => [r.studentId, r.classNames]));

    expect(names(await get<List>(path, 'all'))).toEqual({
      [fx.a]: ['班 c1'],
      [fx.b]: ['班 c2'],
      [fx.ab]: ['班 c1', '班 c2'],
    });

    const c1 = await get<List>(path, 'c1');
    expect(c1.meta.total).toBe(2);
    expect(names(c1)).toEqual({ [fx.a]: ['班 c1'], [fx.ab]: ['班 c1'] });
    expect(JSON.stringify(c1)).not.toContain('班 c2');

    const c2 = await get<List>(`${path}&campusId=${fx.c2}`, 'all');
    expect(names(c2)).toEqual({ [fx.b]: ['班 c2'], [fx.ab]: ['班 c2'] });
  });

  it('缺漏名單：受限 C1 的名單裡沒有只在 C2 的學生', async () => {
    const path = `/api/contact-book/missing?date=${MISSING}`;
    const all = await get<Missing>(path, 'all');
    expect(all.data.map((r) => r.studentId)).toContain(fx.b);

    const c1 = await get<Missing>(path, 'c1');
    const ids = new Set(c1.data.map((r) => r.studentId));
    expect(ids.has(fx.b)).toBe(false);
    expect(ids.has(fx.a)).toBe(true);
    expect(ids.has(fx.ab)).toBe(true);

    expect((await get<Missing>(path, 'none')).data).toEqual([]);
  });

  // #2080-2：每班的上課老師（sessions.teacher_id → 本 org 的 staff）與該寫人數（範圍內的候選）
  it('缺漏名單每班帶上課老師與人數：人數是範圍內在這班的人', async () => {
    const all = await get<Missing>(`/api/contact-book/missing?date=${MISSING}`, 'all');
    const byClass = new Map(all.data.flatMap((r) => r.classes).map((k) => [k.classId, k]));
    expect(byClass.get(fx.c1Class)).toMatchObject({ teacherNames: ['游佩珊'], studentCount: 2 });
    expect(byClass.get(fx.c2Class)).toMatchObject({ teacherNames: ['二校老師'], studentCount: 3 });

    const c1 = await get<Missing>(`/api/contact-book/missing?date=${MISSING}`, 'c1');
    const c1Classes = c1.data.flatMap((r) => r.classes);
    expect(c1Classes.find((k) => k.classId === fx.c1Class)).toMatchObject({ studentCount: 2 });
  });

  // 二讀（#2180）：範圍看的是「這筆報名的班」的分校，不是「學生任一報名在範圍內」——
  // 否則跨校學生在別校那班的班名、上課老師、人數都會跟著露出去（班名在 main 上原本就會漏）
  it('缺漏名單（受限 C1）：跨校學生只露出 C1 的班，別校的班名與上課老師都不出現', async () => {
    const c1 = await get<Missing>(`/api/contact-book/missing?date=${MISSING}`, 'c1');
    const ab = c1.data.find((r) => r.studentId === fx.ab)!;
    expect(ab.classes.map((k) => k.classId)).toEqual([fx.c1Class]);
    expect(c1.data.flatMap((r) => r.classes).some((k) => k.classId === fx.c2Class)).toBe(false);
    expect(JSON.stringify(c1)).not.toContain('班 c2');
    expect(JSON.stringify(c1)).not.toContain('二校老師');
  });

  it('缺漏名單（受限 C1）：C1 那班當天沒課、只有 C2 那班有課的學生，不算進 C1 的缺漏', async () => {
    const all = await get<Missing>(`/api/contact-book/missing?date=${MISSING}`, 'all');
    expect(all.data.map((r) => r.studentId)).toContain(fx.q);
    const c1 = await get<Missing>(`/api/contact-book/missing?date=${MISSING}`, 'c1');
    expect(c1.data.map((r) => r.studentId)).not.toContain(fx.q);
  });

  it('缺漏統計：受限 C1 的數字等於它自己的缺漏名單，不含只在 C2 的學生', async () => {
    const path = `/api/contact-book/missing/summary?dateFrom=${MISSING}&dateTo=${MISSING}`;
    const all = await get<Summary>(path, 'all');
    const c1 = await get<Summary>(path, 'c1');
    const c1List = await get<Missing>(`/api/contact-book/missing?date=${MISSING}`, 'c1');
    expect(c1.data).toEqual([{ date: MISSING, missingCount: c1List.meta.total }]);
    expect(c1.data[0]!.missingCount).toBeLessThan(all.data[0]!.missingCount);
    expect(await get<Summary>(path, 'none')).toMatchObject({
      data: [{ date: MISSING, missingCount: 0 }],
    });
  });

  // 一個分校都沒被指派（scope=[]）：三支都提前回空（不下 `.in(…, [])`），200 不是 400
  it('一個分校都沒被指派（scope=[]）：列表、缺漏名單、統計都是空的', async () => {
    expect(await get<List>(`/api/contact-book?from=${WRITTEN}&to=${WRITTEN}`, 'none')).toEqual({
      data: [],
      meta: { total: 0 },
    });
    const missing = await get<Missing>(`/api/contact-book/missing?date=${MISSING}`, 'none');
    expect(missing.data).toEqual([]);
    expect(missing.meta.total).toBe(0);
    const summary = await get<Summary>(
      `/api/contact-book/missing/summary?dateFrom=${MISSING}&dateTo=${MISSING}`,
      'none',
    );
    expect(summary.data.every((d) => d.missingCount === 0)).toBe(true);
  });

  // ── #2080-1 接線：班名的範圍有沒有真的從呼叫端傳進去（二讀突變 M2～M4）─────────────────
  const asTeacher = async <T>(run: () => Promise<T>) => {
    ctx.userId = fx.teacherUser;
    ctx.roles = ['teacher'];
    try {
      return await run();
    } finally {
      ctx.userId = fx.adminUser;
      ctx.roles = ['admin'];
    }
  };
  const put = async (scope: 'all' | 'c1', studentId: string, date: string) => {
    ctx.campusScope = scope === 'all' ? null : [fx.c1];
    try {
      const res = await app.request(
        '/api/contact-book',
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ studentId, entryDate: date, content: `PUT ${scope} ${date}` }),
        },
        env,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { studentId: string; classNames: string[] };
    } finally {
      ctx.campusScope = null;
    }
  };

  // M2：老師只看得到自己現任的班 —— 同一位學生還上別位老師的班（C2），列表不能帶出那個班名
  it('列表的班名（老師）：跨班的學生只列老師現任的那班', async () => {
    const list = await asTeacher(() =>
      get<List>(`/api/contact-book?from=${WRITTEN}&to=${WRITTEN}`, 'all'),
    );
    const names = Object.fromEntries(list.data.map((r) => [r.studentId, r.classNames]));
    expect(names[fx.ab]).toEqual(['班 c1']);
    expect(JSON.stringify(list)).not.toContain('班 c2');
  });

  // M3：PUT 的回應同樣帶班名 —— 受限 C1 的管理員寫跨校學生，回應只露出 C1 的班名
  it('PUT 回應的班名（受限 C1 的管理員）：跨校學生只露出 C1 的班名', async () => {
    const res = await put('c1', fx.ab, '2026-09-03');
    expect(res.studentId).toBe(fx.ab);
    expect(res.classNames).toEqual(['班 c1']);
  });

  // M4：老師寫跨班的學生，回應只露出老師現任的班名
  it('PUT 回應的班名（老師）：跨班的學生只露出老師現任的那班', async () => {
    const res = await asTeacher(() => put('all', fx.ab, '2026-09-04'));
    expect(res.classNames).toEqual(['班 c1']);
  });

  // #2493：寫入與提醒的範圍外一律 403、不寫
  const writeCall = async (
    scope: 'all' | 'c1' | 'none',
    path: string,
    body: unknown,
    method = 'PUT',
  ) => {
    ctx.campusScope = scope === 'all' ? null : scope === 'c1' ? [fx.c1] : [];
    try {
      return await app.request(
        path,
        { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        env,
      );
    } finally {
      ctx.campusScope = null;
    }
  };
  const entriesOf = async (studentId: string, date: string) =>
    (
      await q('select 1 from contact_book_entries where student_id = $1 and entry_date = $2', [
        studentId,
        date,
      ])
    ).length;
  const notices = async () =>
    (await q('select 1 from notifications where org_id = $1', [ctx.orgId])).length;

  it('PUT：受限 C1 替只在 C2 的學生寫 → 403 不寫；空範圍 403；不存在 404；跨校與 C1 學生 200；不受限寫得進 C2', async () => {
    const body = (studentId: string, entryDate: string) => ({
      studentId,
      entryDate,
      content: '契約寫入',
    });
    expect((await writeCall('c1', '/api/contact-book', body(fx.b, '2026-09-10'))).status).toBe(403);
    expect(await entriesOf(fx.b, '2026-09-10')).toBe(0);
    expect((await writeCall('none', '/api/contact-book', body(fx.a, '2026-09-10'))).status).toBe(
      403,
    );
    expect(await entriesOf(fx.a, '2026-09-10')).toBe(0);
    const ghost = body(crypto.randomUUID(), '2026-09-10');
    expect((await writeCall('c1', '/api/contact-book', ghost)).status).toBe(404);
    expect((await writeCall('c1', '/api/contact-book', body(fx.a, '2026-09-10'))).status).toBe(200);
    expect((await writeCall('c1', '/api/contact-book', body(fx.ab, '2026-09-10'))).status).toBe(
      200,
    );
    expect((await writeCall('all', '/api/contact-book', body(fx.b, '2026-09-10'))).status).toBe(
      200,
    );
    expect(await entriesOf(fx.b, '2026-09-10')).toBe(1);
  });

  it('POST /remind：受限 C1 提醒 C2 的班 → 403 不發通知；空範圍 403；不存在的班 404；C1 的班與不受限照常', async () => {
    const remind = (scope: 'all' | 'c1' | 'none', classId: string) =>
      writeCall(scope, '/api/contact-book/remind', { classId, date: MISSING }, 'POST');
    expect((await remind('c1', fx.c2Class)).status).toBe(403);
    expect(await notices()).toBe(0);
    expect((await remind('none', fx.c1Class)).status).toBe(403);
    expect((await remind('c1', crypto.randomUUID())).status).toBe(404);
    expect(await notices()).toBe(0);
    // 通知只發給有 teacher 角色的上課老師：把 C1 那堂暫時排給契約的那位一校老師，測完還原
    const [t] = await q<{ id: string; prev: string | null }>(
      `select s.id, (select teacher_id from sessions where org_id = $1 and class_id = $2 and session_date = $3 limit 1) as prev
       from staff s where s.org_id = $1 and s.user_id = $4`,
      [ctx.orgId, fx.c1Class, MISSING, fx.teacherUser],
    );
    const setTeacher = (id: string | null) =>
      q(
        'update sessions set teacher_id = $4 where org_id = $1 and class_id = $2 and session_date = $3',
        [ctx.orgId, fx.c1Class, MISSING, id],
      );
    await setTeacher(t!.id);
    try {
      expect((await remind('c1', fx.c1Class)).status).toBe(200);
    } finally {
      await setTeacher(t!.prev);
    }
    expect(await notices()).toBeGreaterThan(0);
    // 不受限的管理員不被分校擋（C2 那堂的老師不一定有 teacher 角色，只斷言不是 403／404）
    expect([200, 409]).toContain((await remind('all', fx.c2Class)).status);
  });

  // R5-1（計畫席 12-04 准 A）：聯絡簿「該寫」看**實際上課老師**（sessions.teacher_id，跟老師課表同一個判準）。
  // 一校老師固定任課 C1；SUB 那天 C1 那堂代課給另一位老師 —— 缺漏歸代課老師，代課老師只有那天讀寫得到，
  // 原老師固定任課的權不動（那天照樣寫得進去，只是不再算他的待辦）
  describe('代課那堂（R5-1）', () => {
    const SUB = '2026-09-05';
    const OTHER_DAY = '2026-09-06';
    let subUser = '';

    beforeAll(async () => {
      const [u] = await q<{ user_id: string }>(
        `select r.user_id from user_roles r where r.role = 'teacher'
           and not exists (select 1 from user_roles a where a.user_id = r.user_id and a.role = 'admin')
           and r.${SEED_STAFF_USER} and r.user_id <> all($1::text[])
         order by r.user_id limit 1`,
        [[fx.adminUser, fx.teacherUser, fx.otherUser]],
      );
      subUser = u!.user_id;
      const [sub] = await q<{ id: string }>(
        "insert into staff (org_id, user_id, display_name) values ($1, $2, '代課老師') returning id",
        [ctx.orgId, subUser],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, teacher_id)
         values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'assigned', $4)`,
        [ctx.orgId, fx.c1Class, SUB, sub!.id],
      );
    });

    const as = async <T>(userId: string, fn: () => Promise<T>) => {
      ctx.userId = userId;
      ctx.roles = ['teacher'];
      try {
        return await fn();
      } finally {
        ctx.userId = fx.adminUser;
        ctx.roles = ['admin'];
      }
    };
    const summary = `/api/contact-book/missing/summary?dateFrom=${SUB}&dateTo=${SUB}`;
    const missing = `/api/contact-book/missing?date=${SUB}`;
    const write = (studentId: string, date: string) =>
      writeCall('all', '/api/contact-book', {
        studentId,
        entryDate: date,
        content: `代課 ${date}`,
      });

    it('缺漏歸代課老師：代課老師那天算 C1 的人，原老師那天不算', async () => {
      const subSummary = await as(subUser, () => get<Summary>(summary, 'all'));
      expect(subSummary.data).toEqual([{ date: SUB, missingCount: 2 }]);
      const subMissing = await as(subUser, () => get<Missing>(missing, 'all'));
      expect(new Set(subMissing.data.map((r) => r.studentId))).toEqual(new Set([fx.a, fx.ab]));

      const ownerSummary = await as(fx.teacherUser, () => get<Summary>(summary, 'all'));
      expect(ownerSummary.data).toEqual([{ date: SUB, missingCount: 0 }]);
      expect((await as(fx.teacherUser, () => get<Missing>(missing, 'all'))).data).toEqual([]);
    });

    it('代課老師：那天那班的學生寫得進去；別天、別班 403 不寫', async () => {
      expect((await as(subUser, () => write(fx.a, SUB))).status).toBe(200);
      expect(await entriesOf(fx.a, SUB)).toBe(1);
      expect((await as(subUser, () => write(fx.a, OTHER_DAY))).status).toBe(403);
      expect(await entriesOf(fx.a, OTHER_DAY)).toBe(0);
      // 只在 C2 的學生：那天他沒上 C2 的課
      expect((await as(subUser, () => write(fx.b, SUB))).status).toBe(403);
      expect(await entriesOf(fx.b, SUB)).toBe(0);
    });

    it('原老師：代課出去那天照樣寫得進去（固定任課的權不動）', async () => {
      expect((await as(fx.teacherUser, () => write(fx.ab, SUB))).status).toBe(200);
      expect(await entriesOf(fx.ab, SUB)).toBe(1);
    });

    it('代課老師的列表：看得到那天那班的聯絡簿，別天的看不到', async () => {
      const day = await as(subUser, () =>
        get<List>(`/api/contact-book?from=${SUB}&to=${SUB}`, 'all'),
      );
      expect(new Set(day.data.map((r) => r.studentId))).toEqual(new Set([fx.a, fx.ab]));
      const other = await as(subUser, () =>
        get<List>(`/api/contact-book?from=${WRITTEN}&to=${WRITTEN}`, 'all'),
      );
      expect(other).toEqual({ data: [], meta: { total: 0 } });
      // 同一位學生別天（WRITTEN，原老師的課）也有一則：區間跨過兩天、不帶區間，都只能出現代課那天的
      const span = await as(subUser, () =>
        get<List>(`/api/contact-book?from=${WRITTEN}&to=${SUB}`, 'all'),
      );
      expect(span.data.map((r) => r.entryDate)).toEqual([SUB, SUB]);
      const all = await as(subUser, () => get<List>('/api/contact-book', 'all'));
      expect(new Set(all.data.map((r) => r.studentId))).toEqual(new Set([fx.a, fx.ab]));
      expect(all.data.every((r) => r.entryDate === SUB)).toBe(true);
    });

    // 停課的堂不是他上的課：代課那堂停課後，那天不能寫、也讀不到（審核席二讀突變 #2）
    it('代課那堂停課 → 代課老師那天寫不進去、列表看不到', async () => {
      const setStatus = (status: string) =>
        q(
          'update sessions set status = $4 where org_id = $1 and class_id = $2 and session_date = $3',
          [ctx.orgId, fx.c1Class, SUB, status],
        );
      await setStatus('cancelled');
      try {
        expect((await as(subUser, () => write(fx.a, SUB))).status).toBe(403);
        const day = await as(subUser, () =>
          get<List>(`/api/contact-book?from=${SUB}&to=${SUB}`, 'all'),
        );
        expect(day).toEqual({ data: [], meta: { total: 0 } });
      } finally {
        await setStatus('scheduled');
      }
    });
  });

  // K4（#1314 盤點）：頂欄「切換分校」要的 `campusId`。指名只能縮小範圍，撐不大它
  describe('campusId（頂欄分校）', () => {
    const status = async (path: string, scope: 'all' | 'c1') => {
      ctx.campusScope = scope === 'all' ? null : [fx.c1];
      try {
        return (await app.request(path, {}, env)).status;
      } finally {
        ctx.campusScope = null;
      }
    };
    const paths = () => [
      `/api/contact-book?from=${WRITTEN}&to=${WRITTEN}`,
      `/api/contact-book/missing?date=${MISSING}`,
      `/api/contact-book/missing/summary?dateFrom=${MISSING}&dateTo=${MISSING}`,
    ];

    it('不受限的管理員指名 C2：列表與缺漏名單只剩 C2 的學生（含跨校的），統計跟著名單', async () => {
      const list = await get<List>(
        `/api/contact-book?from=${WRITTEN}&to=${WRITTEN}&campusId=${fx.c2}`,
        'all',
      );
      expect(new Set(list.data.map((r) => r.studentId))).toEqual(new Set([fx.b, fx.ab]));
      expect(list.meta.total).toBe(2);

      const missing = await get<Missing>(
        `/api/contact-book/missing?date=${MISSING}&campusId=${fx.c2}`,
        'all',
      );
      const ids = new Set(missing.data.map((r) => r.studentId));
      expect(ids.has(fx.a)).toBe(false);
      expect(ids.has(fx.b)).toBe(true);

      const summary = await get<Summary>(
        `/api/contact-book/missing/summary?dateFrom=${MISSING}&dateTo=${MISSING}&campusId=${fx.c2}`,
        'all',
      );
      expect(summary.data).toEqual([{ date: MISSING, missingCount: missing.meta.total }]);
    });

    it('受限 C1 指名自己的 C1：跟不帶一樣', async () => {
      const list = await get<List>(
        `/api/contact-book?from=${WRITTEN}&to=${WRITTEN}&campusId=${fx.c1}`,
        'c1',
      );
      expect(new Set(list.data.map((r) => r.studentId))).toEqual(new Set([fx.a, fx.ab]));
    });

    it('受限 C1 指名別校 C2：三支都 403，撐不大範圍', async () => {
      for (const path of paths()) {
        expect(await status(`${path}&campusId=${fx.c2}`, 'c1')).toBe(403);
      }
    });
  });
});
