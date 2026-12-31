// scope-contract: GET /api/staff
// scope-contract: GET /api/staff/:id
// scope-contract: PUT /api/staff/:id
// scope-contract: PATCH /api/staff/:id/archive
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';

/**
 * **機構擁有者（12-05，保留類：權限）**，對真的本機 PostgREST＋Postgres 跑。
 *
 * 擁有者＝admin 且權限含 `*`，每個機構最多一位（trigger `user_roles_single_org_owner`）。
 * 他的權限、admin 角色、狀態誰都不能改；本人可以加減自己的老師角色。寫入不收 `*`。
 *
 * fixture：一個新機構、分校 C1；擁有者（`*`，在 C1）、另一位管理員（明列全部權限、
 * 受 C1 範圍限制，當呼叫者）、一位老師（在 C1）。帳號經 better-auth 建刪，不直寫 ba_*（c2）。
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
  authApi: null as unknown,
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
        api: ctx.authApi,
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

run('機構擁有者：唯一、不能改', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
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
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { c1: '', owner: '', ownerStaff: '', other: '', teacher: '', teacherStaff: '' };
  const users: string[] = [];
  const all = [...PERMISSIONS];

  beforeAll(async () => {
    ctx.orgId = await one("insert into organizations (name) values ('契約：機構擁有者')", []);
    fx.c1 = await one("insert into campuses (org_id, name) values ($1, 'C1')", [ctx.orgId]);
    const person = async (name: string, role: string, permissions: string[]) => {
      const { user } = (await auth.api.createUser({
        body: {
          email: `c-owner-${crypto.randomUUID()}@example.com`,
          name,
          data: { orgId: ctx.orgId },
        },
      })) as { user: { id: string } };
      users.push(user.id);
      await q('insert into user_roles (user_id, role, permissions) values ($1, $2, $3)', [
        user.id,
        role,
        JSON.stringify(permissions),
      ]);
      const staffId = await one(
        'insert into staff (org_id, user_id, display_name) values ($1, $2, $3)',
        [ctx.orgId, user.id, name],
      );
      await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [staffId, fx.c1]);
      return { userId: user.id, staffId };
    };
    ({ userId: fx.owner, staffId: fx.ownerStaff } = await person('擁有者', 'admin', ['*']));
    ({ userId: fx.other } = await person('另一位管理員', 'admin', all));
    ({ userId: fx.teacher, staffId: fx.teacherStaff } = await person('老師', 'teacher', []));
    ctx.authApi = auth.api;
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    await q(
      'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
      [ctx.orgId],
    );
    await q('delete from staff where org_id = $1', [ctx.orgId]);
    const authCtx = await auth.$context;
    for (const userId of users) {
      await q('delete from user_roles where user_id = $1', [userId]);
      await authCtx.internalAdapter.deleteUser(userId);
    }
    for (const sql of [
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 120_000);

  /** 預設呼叫者：另一位管理員（明列全部權限、受 C1 限制） */
  const call = async (method: string, path: string, body?: unknown, as = fx.other) => {
    ctx.userId = as;
    ctx.permissions = as === fx.owner ? ['*'] : all;
    ctx.campusScope = as === fx.owner ? null : [fx.c1];
    return app.request(
      `/api/staff${path}`,
      {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    );
  };
  const rolesOf = async (userId: string) =>
    q<{ role: string; permissions: string[] }>(
      'select role, permissions from user_roles where user_id = $1 order by role',
      [userId],
    );
  const code = async (res: Response) => ((await res.json()) as { code?: string }).code;

  it('DB：同機構第二筆 `*` 寫不進去（unique_violation），不管是新增還是改', async () => {
    await expect(
      q("update user_roles set permissions = '[\"*\"]' where user_id = $1 and role = 'admin'", [
        fx.other,
      ]),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      q("insert into user_roles (user_id, role, permissions) values ($1, 'admin', '[\"*\"]')", [
        fx.teacher,
      ]),
    ).rejects.toMatchObject({ code: '23505' });
    expect((await rolesOf(fx.other))[0]!.permissions).toEqual(all);
  });

  it('受限的管理員看人員列表：擁有者那列 isOwner，其他人不是', async () => {
    const res = await call('GET', '');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ userId: string; isOwner: boolean }> };
    const flag = Object.fromEntries(body.data.map((s) => [s.userId, s.isOwner]));
    expect(flag).toEqual({ [fx.owner]: true, [fx.other]: false, [fx.teacher]: false });

    const single = (await (await call('GET', `/${fx.ownerStaff}`)).json()) as {
      data: { isOwner: boolean };
    };
    expect(single.data.isOwner).toBe(true);
  });

  it('別人改擁有者的權限、封存他 → 403，DB 不動', async () => {
    const put = await call('PUT', `/${fx.ownerStaff}`, {
      roles: ['admin'],
      permissions: ['manage_staff'],
    });
    expect(put.status).toBe(403);
    // #3705：擁有者的資料別人一律不能改，先於「權限不能改」擋下
    expect(await code(put)).toBe('OWNER_SELF_ONLY');

    const archive = await call('PATCH', `/${fx.ownerStaff}/archive`);
    expect(archive.status).toBe(403);
    expect(await code(archive)).toBe('OWNER_IMMUTABLE');

    expect(await rolesOf(fx.owner)).toEqual([{ role: 'admin', permissions: ['*'] }]);
    const [staff] = await q<{ status: string }>('select status from staff where id = $1', [
      fx.ownerStaff,
    ]);
    expect(staff!.status).toBe('active');
  });

  it('permissions 帶 `*` → 400，對方角色不動', async () => {
    const res = await call('PUT', `/${fx.teacherStaff}`, {
      roles: ['admin'],
      permissions: ['*'],
    });
    expect(res.status).toBe(400);
    expect(await rolesOf(fx.teacher)).toEqual([{ role: 'teacher', permissions: [] }]);
  });

  it('擁有者本人加上老師角色 → 200，admin 列仍是 `*`（刪了重建也過得了 trigger）', async () => {
    const res = await call('PUT', `/${fx.ownerStaff}`, { roles: ['admin', 'teacher'] }, fx.owner);
    expect(res.status).toBe(200);
    expect(await rolesOf(fx.owner)).toEqual([
      { role: 'admin', permissions: ['*'] },
      { role: 'teacher', permissions: [] },
    ]);
  });
});
