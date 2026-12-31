import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';

/**
 * **#3705 A：管理員帳號、分校設定、報名狀態的權限**（保留類：權限），對真的本機 PostgREST＋Postgres 跑。
 *
 * - 登入連結、人員的改／停用／啟用／封存／刪除：對象有管理員角色要 `manage_roles`；
 *   對象是擁有者只有本人；登入連結的對象權限不能比呼叫者多；純老師照舊 `manage_staff`。
 * - 家長資料改 Email／電話：那位家長同時是管理員時同一條。
 * - 分校與教室的寫入要 `manage_org_settings`；收款帳戶照舊另外要 `manage_finance`。
 * - 報名沒有「改狀態」的端點。
 *
 * 自建機構與帳號（帳號走 Better Auth `createUser`、清掉走 `internalAdapter.deleteUser`，c2）。
 * 只把「真的寄出連結」那一步換成假的。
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

const ctx = {
  orgId: '',
  userId: '',
  permissions: [] as string[],
  campusScope: null as string[] | null,
};

vi.mock('../routes/login-links/mint', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routes/login-links/mint')>()),
  mintLoginLinkForRequest: async () => 'https://example.test/magic-link',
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

/** 有 manage_roles、沒有 manage_finance 的管理員 */
const ROLES_ADMIN = PERMISSIONS.filter((p) => p !== 'manage_finance');
/** 只管人事（老師與機台）的管理員 */
const STAFF_ADMIN = ['basic_operations', 'manage_staff', 'manage_students'];

run('#3705 A 管理員帳號、分校設定、報名狀態的權限', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const fx = {
    owner: '',
    ownerStaff: '',
    ownerParent: '',
    rolesAdmin: '',
    staffAdmin: '',
    fullAdmin: '',
    admin: '',
    adminStaff: '',
    financeAdmin: '',
    teacher: '',
    teacherStaff: '',
    campus: '',
    enrollment: '',
    campusB: '',
    adminParent: '',
    financeParent: '',
    teacherParentUser: '',
    teacherParent: '',
  };

  const auth = createAuth(
    {
      DATABASE_URL: DB ?? '',
      BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
      BETTER_AUTH_URL: 'http://localhost:8787',
      WEB_URL: 'http://localhost:4200',
      ALLOWED_ORIGINS: '',
      LINE_CLIENT_ID: '',
      LINE_CLIENT_SECRET: '',
    } as never,
    () => undefined,
  );
  const users: string[] = [];

  beforeAll(async () => {
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#3705 契約：管理員帳號權限') returning id",
      )
    )[0]!.id;
    fx.campus = (
      await q<{ id: string }>(
        "insert into campuses (org_id, name) values ($1, '本校') returning id",
        [ctx.orgId],
      )
    )[0]!.id;
    const user = async (name: string, role: string, permissions: readonly string[]) => {
      const { user: u } = (await auth.api.createUser({
        body: {
          email: `c3705-${crypto.randomUUID()}@example.com`,
          name,
          data: { orgId: ctx.orgId },
        },
      })) as { user: { id: string } };
      users.push(u.id);
      await q('insert into user_roles (user_id, role, permissions) values ($1, $2, $3::jsonb)', [
        u.id,
        role,
        JSON.stringify(permissions),
      ]);
      return u.id;
    };
    const staff = async (userId: string, name: string) =>
      (
        await q<{ id: string }>(
          'insert into staff (org_id, user_id, display_name) values ($1, $2, $3) returning id',
          [ctx.orgId, userId, name],
        )
      )[0]!.id;

    fx.owner = await user('擁有者', 'admin', ['*']);
    fx.ownerStaff = await staff(fx.owner, '擁有者');
    // 擁有者的孩子也在班上：他同時是家長
    await q("insert into user_roles (user_id, role, permissions) values ($1, 'parent', '[]')", [
      fx.owner,
    ]);
    fx.ownerParent = (
      await q<{ id: string }>(
        "insert into parents (org_id, user_id, name) values ($1, $2, '擁有者') returning id",
        [ctx.orgId, fx.owner],
      )
    )[0]!.id;
    fx.rolesAdmin = await user('管角色的管理員', 'admin', ROLES_ADMIN);
    fx.staffAdmin = await user('管人事的管理員', 'admin', STAFF_ADMIN);
    fx.fullAdmin = await user('權限全勾的管理員', 'admin', PERMISSIONS);
    fx.admin = await user('一般管理員', 'admin', ['basic_operations', 'manage_staff']);
    fx.adminStaff = await staff(fx.admin, '一般管理員');
    fx.financeAdmin = await user('管錢的管理員', 'admin', ['basic_operations', 'manage_finance']);
    fx.teacher = await user('老師', 'teacher', []);
    fx.teacherStaff = await staff(fx.teacher, '老師');
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [ctx.orgId],
    );
    const [course] = await q<{ id: string }>(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3) returning id",
      [ctx.orgId, fx.campus, subject!.id],
    );
    const [klass] = await q<{ id: string }>(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '數學班') returning id",
      [ctx.orgId, fx.campus, course!.id],
    );
    const [student] = await q<{ id: string }>(
      "insert into students (org_id, name, grade) values ($1, '學生', 'P5') returning id",
      [ctx.orgId],
    );
    fx.enrollment = (
      await q<{ id: string }>(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01') returning id`,
        [ctx.orgId, klass!.id, student!.id],
      )
    )[0]!.id;

    // 也是家長的職員：孩子在本校的班上（受限在本校的人看得到這位家長）
    const parentOf = async (userId: string, name: string) => {
      await q("insert into user_roles (user_id, role, permissions) values ($1, 'parent', '[]')", [
        userId,
      ]);
      const [kid] = await q<{ id: string }>(
        "insert into students (org_id, name, grade) values ($1, $2, 'P5') returning id",
        [ctx.orgId, `${name}的孩子`],
      );
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, klass!.id, kid!.id],
      );
      const [p] = await q<{ id: string }>(
        'insert into parents (org_id, user_id, name) values ($1, $2, $3) returning id',
        [ctx.orgId, userId, name],
      );
      await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
        p!.id,
        kid!.id,
      ]);
      return p!.id;
    };
    fx.adminParent = await parentOf(fx.admin, '一般管理員');
    fx.financeParent = await parentOf(fx.financeAdmin, '管錢的管理員');
    // 兼家長的老師：在另一個分校教課
    fx.campusB = (
      await q<{ id: string }>(
        "insert into campuses (org_id, name) values ($1, '別校') returning id",
        [ctx.orgId],
      )
    )[0]!.id;
    fx.teacherParentUser = await user('兼家長的老師', 'teacher', []);
    await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [
      await staff(fx.teacherParentUser, '兼家長的老師'),
      fx.campusB,
    ]);
    fx.teacherParent = await parentOf(fx.teacherParentUser, '兼家長的老師');
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from parent_student_relations where parent_id in (select id from parents where org_id = $1)',
      'delete from parents where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
      'delete from staff where org_id = $1',
      'delete from classrooms where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
    const authCtx = await auth.$context;
    const failed: string[] = [];
    for (const userId of users) {
      try {
        await q('delete from user_roles where user_id = $1', [userId]);
        await authCtx.internalAdapter.deleteUser(userId);
      } catch (e) {
        failed.push(`${userId}: ${e instanceof Error ? e.message : e}`);
      }
    }
    expect(failed).toEqual([]);
  }, 120_000);

  const as = async (
    who: string,
    permissions: readonly string[],
    method: string,
    path: string,
    body?: unknown,
  ) => {
    ctx.userId = who;
    ctx.permissions = [...permissions];
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    );
    const text = await res.text();
    let json: { code?: string; url?: string } = {};
    try {
      json = JSON.parse(text);
    } catch {
      // 404 的預設回應不是 JSON
    }
    return { status: res.status, code: json.code, url: json.url };
  };
  const mint = (who: string, permissions: readonly string[], userId: string) =>
    as(who, permissions, 'POST', '/api/login-links', { userId });

  describe('登入連結', () => {
    it('對象是管理員：只有 manage_staff → 403、沒有連結；有 manage_roles → 200', async () => {
      const r = await mint(fx.staffAdmin, STAFF_ADMIN, fx.admin);
      expect(r).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect(r.url).toBeUndefined();
      expect(await mint(fx.rolesAdmin, ROLES_ADMIN, fx.admin)).toMatchObject({ status: 200 });
    });

    it('對象的權限比呼叫者多 → 403 EXCEEDS_OWN', async () => {
      const r = await mint(fx.rolesAdmin, ROLES_ADMIN, fx.financeAdmin);
      expect(r).toMatchObject({ status: 403, code: 'EXCEEDS_OWN' });
      expect(r.url).toBeUndefined();
      expect(await mint(fx.fullAdmin, PERMISSIONS, fx.financeAdmin)).toMatchObject({
        status: 200,
      });
    });

    it('對象是擁有者：權限全勾、有 manage_roles 的別人也 403；本人 200', async () => {
      for (const [who, perms] of [
        [fx.fullAdmin, PERMISSIONS],
        [fx.rolesAdmin, ROLES_ADMIN],
      ] as const) {
        const r = await mint(who, perms, fx.owner);
        expect(r).toMatchObject({ status: 403, code: 'OWNER_SELF_ONLY' });
        expect(r.url).toBeUndefined();
      }
      expect(await mint(fx.owner, ['*'], fx.owner)).toMatchObject({ status: 200 });
    });

    it('對象是純老師：manage_staff 就夠', async () => {
      expect(await mint(fx.staffAdmin, STAFF_ADMIN, fx.teacher)).toMatchObject({ status: 200 });
    });
  });

  describe('人員', () => {
    const status = async (staffId: string) =>
      (await q<{ status: string }>('select status::text from staff where id = $1', [staffId]))[0]!
        .status;

    it('對象是管理員：只有 manage_staff 改、停用、啟用、封存、刪除都 403，什麼都沒動', async () => {
      const id = fx.adminStaff;
      const calls: Array<[string, string, unknown?]> = [
        ['PUT', `/api/staff/${id}`, { displayName: '改掉' }],
        ['PATCH', `/api/staff/${id}/deactivate`],
        ['PATCH', `/api/staff/${id}/activate`],
        ['PATCH', `/api/staff/${id}/archive`],
        ['DELETE', `/api/staff/${id}`],
      ];
      for (const [method, path, body] of calls) {
        expect(await as(fx.staffAdmin, STAFF_ADMIN, method, path, body), path).toMatchObject({
          status: 403,
          code: 'FORBIDDEN',
        });
      }
      const [row] = await q<{ display_name: string }>(
        'select display_name from staff where id = $1',
        [id],
      );
      expect(row!.display_name).toBe('一般管理員');
      expect(await status(id)).toBe('active');
    });

    it('對象是管理員：有 manage_roles 改得動、停用得了也啟用得回來', async () => {
      const id = fx.adminStaff;
      expect(
        await as(fx.rolesAdmin, ROLES_ADMIN, 'PUT', `/api/staff/${id}`, { displayName: '改名' }),
      ).toMatchObject({ status: 200 });
      expect(
        await as(fx.rolesAdmin, ROLES_ADMIN, 'PATCH', `/api/staff/${id}/deactivate`),
      ).toMatchObject({ status: 200 });
      expect(await status(id)).toBe('inactive');
      expect(
        await as(fx.rolesAdmin, ROLES_ADMIN, 'PATCH', `/api/staff/${id}/activate`),
      ).toMatchObject({ status: 200 });
      expect(await status(id)).toBe('active');
    });

    it('對象是擁有者：別人改他的姓名、電話、分校都 403 OWNER_SELF_ONLY；本人改得動', async () => {
      for (const body of [
        { displayName: '改掉' },
        { phone: '0900000000' },
        { campusIds: [fx.campus] },
      ]) {
        expect(
          await as(fx.fullAdmin, PERMISSIONS, 'PUT', `/api/staff/${fx.ownerStaff}`, body),
          JSON.stringify(body),
        ).toMatchObject({ status: 403, code: 'OWNER_SELF_ONLY' });
      }
      expect(
        await as(fx.owner, ['*'], 'PUT', `/api/staff/${fx.ownerStaff}`, { displayName: '老闆' }),
      ).toMatchObject({ status: 200 });
    });

    it('對象是純老師：manage_staff 就改得動', async () => {
      expect(
        await as(fx.staffAdmin, STAFF_ADMIN, 'PUT', `/api/staff/${fx.teacherStaff}`, {
          displayName: '王老師',
        }),
      ).toMatchObject({ status: 200 });
    });
  });

  describe('家長資料的 Email', () => {
    const email = async () =>
      (await q<{ email: string }>('select email from ba_user where id = $1', [fx.owner]))[0]!.email;

    it('家長同時是擁有者：別人改他的 Email → 403、Email 沒變；本人改得動', async () => {
      const before = await email();
      const other = `c3705-other-${crypto.randomUUID()}@example.com`;
      expect(
        await as(fx.fullAdmin, PERMISSIONS, 'PUT', `/api/parents/${fx.ownerParent}`, {
          email: other,
        }),
      ).toMatchObject({ status: 403, code: 'OWNER_SELF_ONLY' });
      expect(await email()).toBe(before);

      // 原樣送回不算改
      expect(
        await as(fx.fullAdmin, PERMISSIONS, 'PUT', `/api/parents/${fx.ownerParent}`, {
          email: before,
          name: '擁有者',
        }),
      ).toMatchObject({ status: 200 });

      const mine = `c3705-mine-${crypto.randomUUID()}@example.com`;
      expect(
        await as(fx.owner, ['*'], 'PUT', `/api/parents/${fx.ownerParent}`, { email: mine }),
      ).toMatchObject({ status: 200 });
      expect(await email()).toBe(mine);
    });

    const emailOf = async (userId: string) =>
      (await q<{ email: string }>('select email from ba_user where id = $1', [userId]))[0]!.email;
    const newEmail = () => `c3705-new-${crypto.randomUUID()}@example.com`;

    it('家長同時是一般管理員：只有 manage_students 改他的 Email → 403 FORBIDDEN、沒變；有 manage_roles → 200', async () => {
      const before = await emailOf(fx.admin);
      const students = ['basic_operations', 'manage_students'];
      expect(
        await as(fx.staffAdmin, students, 'PUT', `/api/parents/${fx.adminParent}`, {
          email: newEmail(),
        }),
      ).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect(await emailOf(fx.admin)).toBe(before);

      const next = newEmail();
      expect(
        await as(fx.rolesAdmin, ROLES_ADMIN, 'PUT', `/api/parents/${fx.adminParent}`, {
          email: next,
        }),
      ).toMatchObject({ status: 200 });
      expect(await emailOf(fx.admin)).toBe(next);
    });

    it('家長同時是權限比操作者多的管理員：改 Email → 403 EXCEEDS_OWN、沒變', async () => {
      const before = await emailOf(fx.financeAdmin);
      expect(
        await as(fx.rolesAdmin, ROLES_ADMIN, 'PUT', `/api/parents/${fx.financeParent}`, {
          email: newEmail(),
        }),
      ).toMatchObject({ status: 403, code: 'EXCEEDS_OWN' });
      expect(await emailOf(fx.financeAdmin)).toBe(before);
    });

    it('家長同時是老師：只有 manage_students 改他的 Email → 403 FORBIDDEN、沒變', async () => {
      const before = await emailOf(fx.teacherParentUser);
      expect(
        await as(
          fx.staffAdmin,
          ['basic_operations', 'manage_students'],
          'PUT',
          `/api/parents/${fx.teacherParent}`,
          {
            email: newEmail(),
          },
        ),
      ).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect(await emailOf(fx.teacherParentUser)).toBe(before);
    });

    it('對象有操作者範圍外的分校：改 Email → 403 OUT_OF_SCOPE、沒變', async () => {
      const before = await emailOf(fx.teacherParentUser);
      ctx.campusScope = [fx.campus];
      try {
        expect(
          await as(fx.staffAdmin, STAFF_ADMIN, 'PUT', `/api/parents/${fx.teacherParent}`, {
            email: newEmail(),
          }),
        ).toMatchObject({ status: 403, code: 'OUT_OF_SCOPE' });
      } finally {
        ctx.campusScope = null;
      }
      expect(await emailOf(fx.teacherParentUser)).toBe(before);
    });

    it('家長同時是擁有者：別人只改電話 → 403 OWNER_SELF_ONLY、電話沒變', async () => {
      const phone = async () =>
        (
          await q<{ phone: string | null }>('select phone from ba_user where id = $1', [fx.owner])
        )[0]!.phone;
      const before = await phone();
      expect(
        await as(fx.fullAdmin, PERMISSIONS, 'PUT', `/api/parents/${fx.ownerParent}`, {
          phone: '0987654321',
        }),
      ).toMatchObject({ status: 403, code: 'OWNER_SELF_ONLY' });
      expect(await phone()).toBe(before);
    });
  });

  describe('分校與教室', () => {
    const NO_SETTINGS = PERMISSIONS.filter((p) => p !== 'manage_org_settings');
    const SETTINGS_ONLY = ['basic_operations', 'manage_org_settings'];

    it('沒有 manage_org_settings：新增、改、停用、刪分校與教室都 403，什麼都沒動', async () => {
      const calls: Array<[string, string, unknown?]> = [
        ['POST', '/api/campuses', { name: '新分校' }],
        ['PUT', `/api/campuses/${fx.campus}`, { name: '改名' }],
        ['PUT', `/api/campuses/${fx.campus}`, { isActive: false }],
        ['DELETE', `/api/campuses/${fx.campus}`],
        ['POST', `/api/campuses/${fx.campus}/classrooms`, { name: '201' }],
      ];
      for (const [method, path, body] of calls) {
        expect(
          (await as(fx.rolesAdmin, NO_SETTINGS, method, path, body)).status,
          `${method} ${path}`,
        ).toBe(403);
      }
      const [campus] = await q<{ name: string; is_active: boolean }>(
        'select name, is_active from campuses where id = $1',
        [fx.campus],
      );
      expect(campus).toEqual({ name: '本校', is_active: true });
      expect(
        await q("select id from campuses where org_id = $1 and name = '新分校'", [ctx.orgId]),
      ).toHaveLength(0);
      expect(await q('select id from classrooms where org_id = $1', [ctx.orgId])).toHaveLength(0);
    });

    it('有 manage_org_settings 改得動、開得了教室；收款帳戶照舊要 manage_finance', async () => {
      expect(
        await as(fx.rolesAdmin, SETTINGS_ONLY, 'PUT', `/api/campuses/${fx.campus}`, {
          name: '本校',
        }),
      ).toMatchObject({ status: 200 });
      expect(
        await as(fx.rolesAdmin, SETTINGS_ONLY, 'POST', `/api/campuses/${fx.campus}/classrooms`, {
          name: '201',
        }),
      ).toMatchObject({ status: 201 });
      expect(
        (
          await as(fx.rolesAdmin, SETTINGS_ONLY, 'PUT', `/api/campuses/${fx.campus}`, {
            paymentInfo: '郵局 123',
          })
        ).status,
      ).toBe(403);
    });
  });

  it('報名沒有改狀態的端點：PATCH /:id/status → 404，報名沒動', async () => {
    expect(
      (
        await as(fx.fullAdmin, PERMISSIONS, 'PATCH', `/api/enrollments/${fx.enrollment}/status`, {
          status: 'void',
          notes: '契約',
        })
      ).status,
    ).toBe(404);
    expect(await q('select status::text from enrollments where id = $1', [fx.enrollment])).toEqual([
      { status: 'active' },
    ]);
  });
});
