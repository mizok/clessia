import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3762 第 2 張：新增前先問**，對真的本機 PostgREST＋Postgres 跑。
 *
 * - 同機構（含停用）姓名去掉半形、全形空白後相同 → 沒帶 `sameName` 回 409＋名單；別機構不算。
 * - `sameName: "new"` 照建；`{ studentId }` 要同機構、看得到、而且在這次的名單裡，缺一樣 400。
 * - 受限分校：名單只列看得到的，看不到的只回 `hiddenElsewhere`。
 */
// scope-contract: POST /api/students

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

const PERMS = ['manage_students', 'basic_operations'];
const ctx = {
  orgId: '',
  userId: '',
  permissions: PERMS as string[],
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
      set('roles', ['admin']);
      set('permissions', ctx.permissions);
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

interface Candidate {
  studentId: string;
  name: string;
  grade: string;
  schoolName: string | null;
  parentNames: string[];
  birthday: string | null;
  isActive: boolean;
}
interface Conflict {
  code: string;
  students: Candidate[];
  hiddenElsewhere: boolean;
}

run('#3762 新增前先問', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;
  const fx = { otherOrg: '', campusA: '', campusB: '', parent: '', parent2: '' };
  const id: Record<string, string> = {};

  const send = async (path: string, body: object) => {
    const res = await app.request(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json().catch(() => null)) as never };
  };
  const as = async <T>(scope: string[] | null, fn: () => Promise<T>) => {
    ctx.campusScope = scope;
    try {
      return await fn();
    } finally {
      ctx.campusScope = null;
    }
  };
  const count = async (name: string) =>
    Number(
      (
        await q<{ n: string }>(
          "select count(*) n from students where org_id = $1 and translate(name, E' \\t\\u3000', '') = $2",
          [ctx.orgId, name],
        )
      )[0]!.n,
    );
  const relations = async (parentId: string, studentId: string) =>
    Number(
      (
        await q<{ n: string }>(
          'select count(*) n from parent_student_relations where parent_id = $1 and student_id = $2',
          [parentId, studentId],
        )
      )[0]!.n,
    );

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3762 契約：新增前先問')", []);
    fx.otherOrg = await one("insert into organizations (name) values ('#3762 契約：別的機構')", []);
    fx.campusA = await one("insert into campuses (org_id, name) values ($1, '甲校')", [ctx.orgId]);
    fx.campusB = await one("insert into campuses (org_id, name) values ($1, '乙校')", [ctx.orgId]);
    const school = await one(
      "insert into schools (org_id, name, short_name) values ($1, '臺北市立景美國民中學', '景美國中')",
      [ctx.orgId],
    );
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const klass = async (campus: string, name: string) => {
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, name, subject],
      );
      return one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, course, name],
      );
    };
    const classA = await klass(fx.campusA, '甲校數學');
    const classB = await klass(fx.campusB, '乙校數學');
    const student = async (
      key: string,
      name: string,
      opts: { org?: string; school?: string; active?: boolean; birthday?: string; cls?: string },
    ) => {
      id[key] = await one(
        `insert into students (org_id, name, grade, school_id, is_active, birthday)
         values ($1, $2, 'J2', $3, $4, $5)`,
        [
          opts.org ?? ctx.orgId,
          name,
          opts.school ?? null,
          opts.active ?? true,
          opts.birthday ?? null,
        ],
      );
      if (opts.cls)
        await q(
          `insert into enrollments (org_id, class_id, student_id, status, effective_from)
           values ($1, $2, $3, 'active', '2027-01-01')`,
          [ctx.orgId, opts.cls, id[key]],
        );
    };
    // 王小明：甲校一位（有學校、生日、家長）、乙校一位
    await student('wangA', '王小明', { school, birthday: '2012-03-04', cls: classA });
    await student('wangB', '王小明', { cls: classB });
    // 林小華：停用
    await student('lin', '林小華', { active: false, cls: classA });
    // 張大同：只在乙校
    await student('zhang', '張大同', { cls: classB });
    // 別的機構的王小明、李四
    await student('otherWang', '王小明', { org: fx.otherOrg });
    await student('otherLi', '李四', { org: fx.otherOrg });

    // 家長要有 ba_user（只讀借兩位既有的，c2 不寫）；(user_id, org_id) 唯一，兩位家長用不同人
    const users = await q<{ id: string }>('select id from ba_user order by created_at limit 2');
    fx.parent = await one("insert into parents (org_id, user_id, name) values ($1, $2, '陳美玲')", [
      ctx.orgId,
      users[0]!.id,
    ]);
    await q(
      'insert into parent_student_relations (parent_id, student_id, is_primary) values ($1, $2, true)',
      [fx.parent, id['wangA']],
    );
    fx.parent2 = await one(
      "insert into parents (org_id, user_id, name) values ($1, $2, '王大明')",
      [ctx.orgId, users[1]!.id],
    );
    // 受限分校要看得到這位家長：給他一個甲校的孩子
    await student('p2kid', '王小弟', { cls: classA });
    await q(
      'insert into parent_student_relations (parent_id, student_id, is_primary) values ($1, $2, true)',
      [fx.parent2, id['p2kid']],
    );

    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    for (const org of [ctx.orgId, fx.otherOrg].filter(Boolean)) {
      await q(
        'delete from parent_student_relations where student_id in (select id from students where org_id = $1)',
        [org],
      );
      for (const table of [
        'enrollments',
        'classes',
        'courses',
        'subjects',
        'students',
        'parents',
        'schools',
        'audit_logs',
        'campuses',
      ]) {
        await q(`delete from ${table} where org_id = $1`, [org]);
      }
      await q('delete from organizations where id = $1', [org]);
    }
  }, 120_000);

  describe('POST /api/students', () => {
    it('沒有同名：照現在直接建', async () => {
      const res = await send('/api/students', { name: '全新生', grade: 'J2' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await count('全新生')).toBe(1);
    });

    it('去掉半形、全形空白後同名 → 409＋名單（欄位剛好那幾個），沒建', async () => {
      for (const name of ['王　小明', ' 王小明 ', '王 小明']) {
        const res = await send('/api/students', { name, grade: 'J2' });
        expect(res.status, name).toBe(409);
        const body = res.body as Conflict;
        expect(body.code).toBe('SAME_NAME_STUDENTS');
        expect(body.hiddenElsewhere).toBe(false);
        expect(body.students.map((s) => s.studentId).sort()).toEqual(
          [id['wangA'], id['wangB']].sort(),
        );
      }
      const body = (await send('/api/students', { name: '王小明', grade: 'J2' })).body as Conflict;
      const a = body.students.find((s) => s.studentId === id['wangA'])!;
      expect(Object.keys(a).sort()).toEqual(
        ['birthday', 'grade', 'isActive', 'name', 'parentNames', 'schoolName', 'studentId'].sort(),
      );
      expect(a).toEqual({
        studentId: id['wangA'],
        name: '王小明',
        grade: 'J2',
        schoolName: '景美國中',
        parentNames: ['陳美玲'],
        birthday: '2012-03-04',
        isActive: true,
      });
      expect(await count('王小明')).toBe(2);
    });

    it('停用的也算同名；別的機構的不算', async () => {
      const lin = (await send('/api/students', { name: '林小華', grade: 'J2' })).body as Conflict;
      expect(lin.students).toEqual([
        expect.objectContaining({ studentId: id['lin'], isActive: false }),
      ]);
      const li = await send('/api/students', { name: '李四', grade: 'J2' });
      expect(li.status).toBe(201);
    });

    it('選「是另一位」照建', async () => {
      const res = await send('/api/students', { name: '林 小華', grade: 'J1', sameName: 'new' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await count('林小華')).toBe(2);
    });

    it('家長頁新增孩子選「就是這位」：不建，掛上既有的；再送一次不重複掛', async () => {
      const body = {
        name: '王小明',
        grade: 'J2',
        parentId: fx.parent2,
        sameName: { studentId: id['wangA'] },
      };
      const res = await send('/api/students', body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((res.body as { data: { id: string } }).data.id).toBe(id['wangA']);
      expect(await relations(fx.parent2, id['wangA'])).toBe(1);
      // 已經有主要家長（陳美玲）：這位不當主要
      const [rel] = await q<{ is_primary: boolean }>(
        'select is_primary from parent_student_relations where parent_id = $1 and student_id = $2',
        [fx.parent2, id['wangA']],
      );
      expect(rel!.is_primary).toBe(false);
      expect((await send('/api/students', body)).status).toBe(200);
      expect(await relations(fx.parent2, id['wangA'])).toBe(1);
      expect(await count('王小明')).toBe(2);
    });

    it('「就是這位」要在名單裡：別機構、不同名、範圍外、沒帶家長都 400，沒掛沒建', async () => {
      const bad = async (
        name: string,
        studentId: string,
        extra: object = { parentId: fx.parent2 },
      ) => {
        const res = await send('/api/students', {
          name,
          grade: 'J2',
          sameName: { studentId },
          ...extra,
        });
        expect(res.status, `${name} ${JSON.stringify(res.body)}`).toBe(400);
        expect((res.body as { code: string }).code).toBe('SAME_NAME_CHOICE_INVALID');
        expect(await relations(fx.parent2, studentId)).toBe(0);
      };
      await bad('王小明', id['otherWang']!); // 別的機構的王小明
      await bad('王小明', id['lin']!); // 林小華不同名
      await as([fx.campusA], () => bad('張大同', id['zhang']!)); // 只在乙校，甲校看不到
      const noParent = await send('/api/students', {
        name: '王小明',
        grade: 'J2',
        sameName: { studentId: id['wangB'] },
      });
      expect(noParent.status).toBe(400);
      expect(await count('王小明')).toBe(2);
      expect(await count('張大同')).toBe(1);
    });

    it('受限分校：只列看得到的，看不到的只回 hiddenElsewhere；仍可選「是另一位」', async () => {
      const wang = await as([fx.campusA], () =>
        send('/api/students', { name: '王小明', grade: 'J2' }),
      );
      expect(wang.status).toBe(409);
      expect((wang.body as Conflict).students.map((s) => s.studentId)).toEqual([id['wangA']]);
      expect((wang.body as Conflict).hiddenElsewhere).toBe(true);
      const zhang = await as([fx.campusA], () =>
        send('/api/students', { name: '張大同', grade: 'J2' }),
      );
      expect(zhang.status).toBe(409);
      expect(zhang.body).toMatchObject({ students: [], hiddenElsewhere: true });
      expect(JSON.stringify(zhang.body)).not.toContain(id['zhang']!);
      const ok = await as([fx.campusA], () =>
        send('/api/students', { name: '張大同', grade: 'J2', sameName: 'new' }),
      );
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(await count('張大同')).toBe(2);
    });
  });
});
