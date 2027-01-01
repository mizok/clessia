// scope-contract: GET /api/enrollments
// scope-contract: GET /api/enrollments/event-counts
// scope-contract: PATCH /api/enrollments/:id
// scope-contract: DELETE /api/enrollments/:id
// scope-contract: GET /api/enrollments/:id/removal
// scope-contract: GET /api/enrollments/:id/withdrawal
// scope-contract: POST /api/enrollments/:id/withdrawal
// scope-contract: POST /api/enrollments/batch-match
// scope-contract: GET /api/enrollments/:id/suspension
// scope-contract: POST /api/enrollments/:id/suspension
// scope-contract: POST /api/enrollments/:id/resume
// scope-contract: POST /api/enrollments/:id/resume/preview
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { resumeDefault } from '../test-utils/resume-default';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#2493 W1／R9：報名的改、改狀態、刪與批次比對看分校範圍**（保留類：授權範圍＋金額＋扣堂上游），
 * 對真的本機 PostgREST＋Postgres 跑。
 *
 * 原本四支只看 org：受限管理員改得到別校報名的議價與起迄、退得掉別校學生、刪得掉別校報名；
 * 批次比對帶別校班 id 推得出那班名冊，候選學生撈全 org。裁定（11-13）：範圍外＝404、什麼都不寫，
 * 同 #2443；候選只留範圍內學生（studentInScope，同列表）；同名的人只在別校 → `out_of_scope`（不帶個資）。
 *
 * fixture：C1 有 A、B 兩班，C2 有 X 班。學校 S 有兩位「王同名」：w1 報在 A、w2 報在 X。
 * eA＝w1 在 A、eX＝w2 在 X、eX2＝另一位在 X（給刪除用）。管理員只被指派 C1。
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

run('#2493 報名改／改狀態／刪／批次比對看分校範圍', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { c1: '', c2: '', a: '', b: '', x: '', w1: '', w2: '', eA: '', eX: '', eX2: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#2493 契約：報名範圍')", []);
    const subject = await one('insert into subjects (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '英文',
    ]);
    const klass = async (campus: string, name: string) => {
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, `英文 ${name}`, subject],
      );
      return one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, course, name],
      );
    };
    fx.c1 = await one("insert into campuses (org_id, name) values ($1, 'C1')", [ctx.orgId]);
    fx.c2 = await one("insert into campuses (org_id, name) values ($1, 'C2')", [ctx.orgId]);
    fx.a = await klass(fx.c1, 'A');
    fx.b = await klass(fx.c1, 'B');
    fx.x = await klass(fx.c2, 'X');
    const school = await one("insert into schools (org_id, name) values ($1, 'S 國中')", [
      ctx.orgId,
    ]);
    const student = (name: string) =>
      one("insert into students (org_id, name, grade, school_id) values ($1, $2, 'J2', $3)", [
        ctx.orgId,
        name,
        school,
      ]);
    fx.w1 = await student('王同名');
    fx.w2 = await student('王同名');
    const other = await student('李別人');
    const enroll = (classId: string, studentId: string) =>
      one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, classId, studentId],
      );
    fx.eA = await enroll(fx.a, fx.w1);
    fx.eX = await enroll(fx.x, fx.w2);
    fx.eX2 = await enroll(fx.x, other);
    await enroll(fx.x, await student('張別校')); // 只在 C2：batch-match out_of_scope 用
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from daily_checkins where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from parent_student_relations where student_id in (select id from students where org_id = $1)',
      'delete from parents where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schools where org_id = $1',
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

  type Scope = 'all' | 'c1' | 'none';
  type MatchBody = { results: Array<{ status: string; candidates?: unknown[] }> };
  const call = async (scope: Scope, method: string, path: string, body?: unknown) => {
    ctx.campusScope = scope === 'all' ? null : scope === 'c1' ? [fx.c1] : [];
    try {
      return await app.request(
        `/api/enrollments${path}`,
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
  const row = async (id: string) =>
    (
      await q<{ notes: string | null; status: string }>(
        'select notes, status from enrollments where id = $1',
        [id],
      )
    )[0];

  const listIds = async (scope: Scope, qs = '') => {
    const res = await call(scope, 'GET', `?pageSize=100${qs}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { id: string }[] }).data.map((r) => r.id).sort();
  };
  const counts = async (scope: Scope, qs = '') => {
    const res = await call(scope, 'GET', `/event-counts${qs}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Record<string, number> }).data;
  };

  it('GET /：受限 C1 只列得到 C1 的報名；空範圍 0 列；指名 C2 的班 0 列、指名 C2 的 campusId 403；不受限四筆全在', async () => {
    expect(await listIds('c1')).toEqual([fx.eA]);
    expect(await listIds('none')).toEqual([]);
    expect(await listIds('c1', `&classId=${fx.x}`)).toEqual([]);
    expect((await call('c1', 'GET', `?campusId=${fx.c2}`)).status).toBe(403);
    expect(await listIds('all')).toHaveLength(4);
    expect(await listIds('all', `&classId=${fx.x}`)).toHaveLength(3);
  });

  it('GET /event-counts：受限 C1 只數 C1 的報名；空範圍全 0；指名 C2 的 campusId 403；不受限數全部', async () => {
    const all = await counts('all');
    const c1 = await counts('c1');
    expect(all['joined']).toBe(4);
    expect(c1['joined']).toBe(1);
    expect(Object.values(await counts('none')).every((n) => n === 0)).toBe(true);
    expect((await call('c1', 'GET', `/event-counts?campusId=${fx.c2}`)).status).toBe(403);
  });

  it('PATCH /:id：受限 C1 改 C2 的報名 → 404、備註不變；空範圍連 C1 的也改不了；C1 的照常', async () => {
    expect((await call('c1', 'PATCH', `/${fx.eX}`, { notes: '備註' })).status).toBe(404);
    expect((await row(fx.eX))!.notes).toBeNull();

    expect((await call('none', 'PATCH', `/${fx.eA}`, { notes: '備註' })).status).toBe(404);
    expect((await row(fx.eA))!.notes).toBeNull();

    expect((await call('c1', 'PATCH', `/${fx.eA}`, { notes: '備註' })).status).toBe(200);
    expect((await row(fx.eA))!.notes).toBe('備註');
  });

  it('POST /:id/suspension：受限 C1 停 C2 的報名 → 404、仍是 active；C1 的照常', async () => {
    const suspend = { reason: '契約' };
    expect((await call('c1', 'POST', `/${fx.eX}/suspension`, suspend)).status).toBe(404);
    expect((await row(fx.eX))!.status).toBe('active');

    expect((await call('none', 'POST', `/${fx.eA}/suspension`, suspend)).status).toBe(404);
    expect((await row(fx.eA))!.status).toBe('active');

    expect((await call('c1', 'POST', `/${fx.eA}/suspension`, suspend)).status).toBe(200);
    expect((await row(fx.eA))!.status).toBe('suspended');

    // 恢復也看範圍
    await pool!.query("update enrollments set status = 'suspended' where id = $1", [fx.eX]);
    const back = { invoices: [], newInvoicesTotal: 0 };
    for (const who of ['c1', 'none'] as const) {
      expect((await call(who, 'POST', `/${fx.eX}/resume/preview`, {})).status).toBe(404);
      expect((await call(who, 'POST', `/${fx.eX}/resume`, back)).status).toBe(404);
    }
    expect((await row(fx.eX))!.status).toBe('suspended');
    const own = await resumeDefault(
      (path, body) => call('c1', 'POST', path.replace('/api/enrollments', ''), body),
      fx.eA,
    );
    expect(own.status).toBe(200);
    expect((await row(fx.eA))!.status).toBe('active');
    await pool!.query("update enrollments set status = 'active' where id = $1", [fx.eX]);
  });

  it.each(['removal', 'withdrawal', 'suspension'])(
    'GET /:id/%s：受限 C1、空範圍問 C2 的報名 → 404；自己的與不受限 200',
    async (tail) => {
      const path = `/${fx.eX2}/${tail}`;
      expect((await call('c1', 'GET', path)).status).toBe(404);
      expect((await call('none', 'GET', path)).status).toBe(404);
      expect((await call('all', 'GET', path)).status).toBe(200);
      expect((await call('c1', 'GET', `/${fx.eA}/${tail}`)).status).toBe(200);
    },
  );

  it('POST /:id/withdrawal：受限 C1、空範圍退 C2 的報名 → 404、還在讀', async () => {
    const body = { lastDay: '2026-12-01', reason: '契約', invoices: [] };
    const before = (await row(fx.eX2))!.status;
    expect((await call('c1', 'POST', `/${fx.eX2}/withdrawal`, body)).status).toBe(404);
    expect((await call('none', 'POST', `/${fx.eX2}/withdrawal`, body)).status).toBe(404);
    expect((await row(fx.eX2))!.status).toBe(before);
  });

  it('DELETE /:id：受限 C1、空範圍刪 C2 的報名 → 404、還在；不受限照常', async () => {
    expect((await call('c1', 'DELETE', `/${fx.eX2}`)).status).toBe(404);
    expect((await call('none', 'DELETE', `/${fx.eX2}`)).status).toBe(404);
    expect(await row(fx.eX2)).toBeDefined();

    expect((await call('all', 'DELETE', `/${fx.eX2}`)).status).toBe(204);
    // 移除＝標作廢，不真刪（#3280）
    expect((await row(fx.eX2))!.status).toBe('void');
  });

  it('POST /batch-match：受限 C1 指名 C2 的班 → 404；候選只有範圍內的「王同名」，C2 那位只說別的分校有、不吐是誰', async () => {
    const items = [{ name: '王同名', school: 'S 國中' }];
    expect((await call('c1', 'POST', '/batch-match', { classId: fx.x, items })).status).toBe(404);
    expect((await call('none', 'POST', '/batch-match', { classId: fx.b, items })).status).toBe(404);

    const scoped = await call('c1', 'POST', '/batch-match', { classId: fx.b, items });
    expect(scoped.status).toBe(200);
    const body = await scoped.json();
    // #3762：別的分校也有同名同校的 → 不自動配，逐列選；只列範圍內那位，別校那位只說「有」
    expect(body).toEqual({
      results: [
        {
          index: 0,
          status: 'ambiguous',
          candidates: [expect.objectContaining({ id: fx.w1 })],
          reasons: ['same_name'],
          elsewhere: true,
        },
      ],
    });
    expect(JSON.stringify(body)).not.toContain(fx.w2);

    // 計畫席 11-13 裁 b：同名同校的人只在 C2 → out_of_scope，只有 index＋狀態（不是 not_found，
    // 否則前端當成新學生；也不帶姓名／生日／id）
    const only = [{ name: '張別校', school: 'S 國中' }];
    const out = await (
      await call('c1', 'POST', '/batch-match', { classId: fx.b, items: only })
    ).json();
    expect(out).toEqual({ results: [{ index: 0, status: 'out_of_scope' }] });
    const unscoped = (await (
      await call('all', 'POST', '/batch-match', { classId: fx.b, items: only })
    ).json()) as MatchBody;
    expect(unscoped.results[0].status).toBe('matched');

    // 不受限照舊：兩位同名 → ambiguous
    const all = (await (
      await call('all', 'POST', '/batch-match', { classId: fx.b, items })
    ).json()) as MatchBody;
    expect(all.results[0].status).toBe('ambiguous');
    expect(all.results[0].candidates).toHaveLength(2);
  });

  it('POST /batch-match（#3762）：同名同校全列出來（含停用、已在班、姓名有空白），帶年級與家長；檔案兩列同名都要選；年級不同要選', async () => {
    const [{ id: school }] = await q<{ id: string }>(
      "select id from schools where org_id = $1 and name = 'S 國中'",
      [ctx.orgId],
    );
    const kid = async (name: string, classId: string, active = true) => {
      const id = await one(
        "insert into students (org_id, name, grade, school_id, is_active) values ($1, $2, 'J2', $3, $4)",
        [ctx.orgId, name, school, active],
      );
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, classId, id],
      );
      return id;
    };
    const inB = await kid('周子芸', fx.b);
    const spaced = await kid('周 子芸', fx.a);
    const stopped = await kid('周子芸', fx.a, false);
    const only = await kid('趙唯一', fx.a);
    const parent = await one(
      "insert into parents (org_id, user_id, name, status) values ($1, $2, '趙媽媽', 'active')",
      [ctx.orgId, ctx.userId],
    );
    await q(
      "insert into parent_student_relations (parent_id, student_id, relation, is_primary) values ($1, $2, '母', true)",
      [parent, only],
    );
    const match = async (items: unknown[]) => {
      const res = await call('c1', 'POST', '/batch-match', { classId: fx.b, items });
      expect(res.status).toBe(200);
      return ((await res.json()) as { results: unknown[] }).results;
    };

    // 一位已在班、一位名字中間有空白、一位停用：三位都列，那列要逐列選
    expect(await match([{ name: '周子芸', school: 'S 國中' }])).toEqual([
      {
        index: 0,
        status: 'ambiguous',
        candidates: expect.arrayContaining([
          expect.objectContaining({ id: inB, enrolled: true, isActive: true }),
          expect.objectContaining({ id: spaced, enrolled: false, isActive: true }),
          expect.objectContaining({ id: stopped, enrolled: false, isActive: false }),
        ]),
        reasons: ['same_name', 'inactive'],
        elsewhere: false,
      },
    ]);

    // 沒疑問的一位：配上，並寫出年級、學校、家長
    expect(await match([{ name: '趙唯一', school: 'S 國中', grade: 'J2' }])).toEqual([
      {
        index: 0,
        status: 'matched',
        student: {
          id: only,
          name: '趙唯一',
          grade: 'J2',
          school: 'S 國中',
          birthday: null,
          parentNames: ['趙媽媽'],
          isActive: true,
          enrolled: false,
        },
      },
    ]);
    // 年級寫錯：不自動配
    expect(await match([{ name: '趙唯一', school: 'S 國中', grade: 'J1' }])).toEqual([
      expect.objectContaining({ status: 'ambiguous', reasons: ['grade_mismatch'] }),
    ]);
    // 檔案裡同名兩列（一列有全形空白）：兩列都要選，不會配到同一位
    expect(
      await match([
        { name: '趙唯一', school: 'S 國中' },
        { name: '趙\u3000唯一', school: 'S 國中' },
      ]),
    ).toEqual([
      expect.objectContaining({ index: 0, status: 'ambiguous', reasons: ['duplicate_rows'] }),
      expect.objectContaining({ index: 1, status: 'ambiguous', reasons: ['duplicate_rows'] }),
    ]);
  });

  it('GET /students?search（#3762）：受限分校打的字跟別校學生全名一樣才說 elsewhere，只打一半不說；不受限不帶', async () => {
    const list = async (scope: 'all' | 'c1', search: string) => {
      ctx.campusScope = scope === 'all' ? null : [fx.c1];
      try {
        const res = await app.request(
          `/api/students?search=${encodeURIComponent(search)}&withToday=false`,
          {},
          env,
        );
        expect(res.status).toBe(200);
        return (await res.json()) as { data: Array<{ id: string }>; meta: { elsewhere?: boolean } };
      } finally {
        ctx.campusScope = null;
      }
    };
    // 張別校只在 C2：全名（含空白）→ 有，但不給是誰
    const full = await list('c1', '張 別校');
    expect(full.meta.elsewhere).toBe(true);
    expect(full.data).toEqual([]);
    // 只打姓或一半名字：不說
    expect((await list('c1', '張')).meta.elsewhere).toBe(false);
    expect((await list('c1', '別校')).meta.elsewhere).toBe(false);
    // 王同名：範圍內 w1 照列，C2 的 w2 只說「有」
    const both = await list('c1', '王同名');
    expect(both.meta.elsewhere).toBe(true);
    expect(both.data.map((s) => s.id)).toEqual([fx.w1]);
    // 不受限：看得到全部，不帶 elsewhere
    expect((await list('all', '張別校')).meta.elsewhere).toBeUndefined();
  });

  it('（#3762 計畫席 1/1）一筆報名都沒有的學生：batch-match 與 students 搜尋都算「別的分校也有」；英文不分大小寫', async () => {
    const [{ id: school }] = await q<{ id: string }>(
      "select id from schools where org_id = $1 and name = 'S 國中'",
      [ctx.orgId],
    );
    const add = (name: string) =>
      one("insert into students (org_id, name, grade, school_id) values ($1, $2, 'J2', $3)", [
        ctx.orgId,
        name,
        school,
      ]);
    const enroll = (studentId: string) =>
      q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, fx.a, studentId],
      );
    const noClass = await add('林無班'); // 剛建檔、還沒報名
    const match = async (name: string) =>
      (
        (await (
          await call('c1', 'POST', '/batch-match', {
            classId: fx.b,
            items: [{ name, school: 'S 國中' }],
          })
        ).json()) as { results: Array<Record<string, unknown>> }
      ).results[0];
    const search = async (text: string) => {
      ctx.campusScope = [fx.c1];
      try {
        return (await (
          await app.request(
            `/api/students?search=${encodeURIComponent(text)}&withToday=false`,
            {},
            env,
          )
        ).json()) as { data: Array<{ id: string }>; meta: { elsewhere?: boolean } };
      } finally {
        ctx.campusScope = null;
      }
    };

    // 只有他一位：受限者看不到他 → out_of_scope；搜尋全名 → elsewhere
    expect(await match('林無班')).toEqual({ index: 0, status: 'out_of_scope' });
    expect((await search('林無班')).meta.elsewhere).toBe(true);

    // 範圍內也有一位同名：不自動配，只列範圍內那位，說別的分校也有
    const inA = await add('林無班');
    await enroll(inA);
    expect(await match('林無班')).toMatchObject({
      status: 'ambiguous',
      candidates: [expect.objectContaining({ id: inA })],
      elsewhere: true,
    });
    expect(JSON.stringify(await match('林無班'))).not.toContain(noClass);
    const both = await search('林無班');
    expect(both.meta.elsewhere).toBe(true);
    expect(both.data.map((s) => s.id)).toEqual([inA]);

    // 英文不分大小寫、空白不算（SQL 與 TS 同一把鑰匙）
    const amy = await add('Amy Lin');
    await enroll(amy);
    expect(await match('amy  lin')).toMatchObject({
      status: 'matched',
      student: expect.objectContaining({ id: amy }),
    });
  });
});
