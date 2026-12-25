// scope-contract: POST /api/me/parent-identity
// scope-contract: GET /api/me/parent-identity
// scope-contract: DELETE /api/me/parent-identity
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { createServiceClientFromEnv } from '../lib/supabase';

/**
 * 管理員自己開啟家長身分（計畫席 12-05），對真的本機 PostgREST＋Postgres 跑：
 * 第一次建 parents 列＋加 parent 角色（201），第二次回同一筆（200），兩張表都不重複。
 * 帳號經 better-auth 建刪，不直寫 ba_*（c2）。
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

const ctx = { orgId: '', otherOrgId: '', userId: '', authApi: null as unknown };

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
      set('allRoles', ['admin']);
      set('permissions', ['manage_staff']);
      set('allPermissions', ['manage_staff']);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', null);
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

run('POST /api/me/parent-identity：管理員自己開啟家長身分', () => {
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

  beforeAll(async () => {
    [{ id: ctx.orgId }] = await q<{ id: string }>(
      "insert into organizations (name) values ('契約：開啟家長身分') returning id",
    );
    const { user } = (await auth.api.createUser({
      body: {
        email: `c-parent-identity-${crypto.randomUUID()}@example.com`,
        name: '兼家長的主任',
        // 人員資料的手機存在帳號上（ba_user.phone）；沒有的話 API 回 400 STAFF_PHONE_REQUIRED
        data: { orgId: ctx.orgId, phone: `09${String(Date.now()).slice(-8)}` },
      },
    })) as { user: { id: string } };
    ctx.userId = user.id;
    await q("insert into user_roles (user_id, role, permissions) values ($1, 'admin', '[]')", [
      user.id,
    ]);
    await q('insert into staff (org_id, user_id, display_name) values ($1, $2, $3)', [
      ctx.orgId,
      user.id,
      '兼家長的主任',
    ]);
    // 同一個人在別的機構已經是家長：本機構照樣要建自己的一筆（審核席 #2830 M7）
    [{ id: ctx.otherOrgId }] = await q<{ id: string }>(
      "insert into organizations (name) values ('契約：開啟家長身分（別的機構）') returning id",
    );
    await q(
      "insert into parents (org_id, user_id, name, status) values ($1, $2, '別處的家長', 'active')",
      [ctx.otherOrgId, user.id],
    );
    ctx.authApi = auth.api;
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (ctx.otherOrgId) {
      await q('delete from parents where org_id = $1', [ctx.otherOrgId]);
      await q('delete from organizations where id = $1', [ctx.otherOrgId]);
    }
    if (!ctx.orgId) return;
    // 測試中途失敗時「孩子」還在，不先刪會擋住刪機構、留下殘留
    await q('delete from students where org_id = $1', [ctx.orgId]);
    await q('delete from parents where org_id = $1', [ctx.orgId]);
    await q('delete from staff where org_id = $1', [ctx.orgId]);
    if (ctx.userId) {
      await q('delete from user_roles where user_id = $1', [ctx.userId]);
      await (await auth.$context).internalAdapter.deleteUser(ctx.userId);
    }
    await q('delete from audit_logs where org_id = $1', [ctx.orgId]);
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  const post = () =>
    app.request(
      '/api/me/parent-identity',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      env,
    );

  it('第一次建家長列＋parent 角色（別的機構已是家長不算）；第二次回同一筆，兩張表都不重複', async () => {
    const first = await post();
    expect(first.status).toBe(201);
    const { parentId } = (await first.json()) as { parentId: string };

    const second = await post();
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ parentId, created: false });

    const parents = await q<{ id: string; name: string; status: string }>(
      'select id, name, status from parents where org_id = $1 and user_id = $2',
      [ctx.orgId, ctx.userId],
    );
    expect(parents).toEqual([{ id: parentId, name: '兼家長的主任', status: 'active' }]);
    const [other] = await q<{ id: string }>(
      'select id from parents where org_id = $1 and user_id = $2',
      [ctx.otherOrgId, ctx.userId],
    );
    expect(parentId).not.toBe(other!.id);
    const roles = await q<{ role: string; permissions: unknown }>(
      'select role, permissions from user_roles where user_id = $1 order by role',
      [ctx.userId],
    );
    expect(roles).toEqual([
      { role: 'admin', permissions: [] },
      { role: 'parent', permissions: [] },
    ]);
  });

  // 接續上一條：本機構的家長列在、別的機構也有一筆
  it('關閉（#3278）：掛著孩子、被停用、沒有在職人員身分都關不了；關了可以再開', async () => {
    const path = '/api/me/parent-identity';
    const del = () => app.request(path, { method: 'DELETE' }, env);
    const mine = () =>
      q<{ id: string }>('select id from parents where org_id = $1 and user_id = $2', [
        ctx.orgId,
        ctx.userId,
      ]);
    const roles = async () =>
      (
        await q<{ role: string }>('select role from user_roles where user_id = $1 order by role', [
          ctx.userId,
        ])
      ).map((r) => r.role);
    const hasChildren = async () => (await app.request(path, {}, env)).json();
    const expectRefused = async (status: number, code: string) => {
      const res = await del();
      expect(res.status).toBe(status);
      expect(((await res.json()) as { code: string }).code).toBe(code);
      expect(await mine()).toHaveLength(1);
      expect(await roles()).toEqual(['admin', 'parent']);
    };
    const [{ id: parentId }] = await mine();

    const [{ id: studentId }] = await q<{ id: string }>(
      "insert into students (org_id, name, grade) values ($1, '孩子', 'J2') returning id",
      [ctx.orgId],
    );
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      parentId,
      studentId,
    ]);
    expect(await hasChildren()).toEqual({ hasChildren: true });
    await expectRefused(403, 'HAS_CHILDREN');
    await q('delete from students where id = $1', [studentId]);
    expect(await hasChildren()).toEqual({ hasChildren: false });

    await q("update parents set status = 'inactive' where id = $1", [parentId]);
    await expectRefused(409, 'PARENT_DISABLED');
    const reopen = await post();
    expect(reopen.status).toBe(409);
    await q("update parents set status = 'active' where id = $1", [parentId]);

    await q("update staff set status = 'inactive' where org_id = $1", [ctx.orgId]);
    await expectRefused(403, 'ONLY_IDENTITY');
    await q("update staff set status = 'active' where org_id = $1", [ctx.orgId]);

    // 在別的機構還是家長：這裡的列刪掉，角色留著；那邊的列一個欄位都不動
    const elsewhere = () => q('select * from parents where org_id = $1', [ctx.otherOrgId]);
    const before = await elsewhere();
    expect(before).toHaveLength(1);
    expect((await del()).status).toBe(200);
    expect(await mine()).toEqual([]);
    expect(await elsewhere()).toEqual(before);
    expect(await roles()).toEqual(['admin', 'parent']);
    // 這裡已經沒有列了：再關是 404，不會關到別的機構那筆
    expect((await del()).status).toBe(404);
    expect(await elsewhere()).toEqual(before);

    // 自己關的可以自己再開；別處也沒有家長列時，角色一起拿掉
    expect((await post()).status).toBe(201);
    await q('delete from parents where org_id = $1', [ctx.otherOrgId]);
    expect((await del()).status).toBe(200);
    expect(await roles()).toEqual(['admin']);
    expect((await del()).status).toBe(404);
  });
});
