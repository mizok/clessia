// scope-contract: POST /api/login-links
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';

/**
 * **#2493（#966 A 批）：產生登入連結看呼叫者的分校範圍**（保留類：授權範圍——連結就是帳號），
 * 對真的本機 PostgREST＋Postgres 跑。
 *
 * 對象看得到的分校必須全部在呼叫者範圍內（子集，不是交集）。ba_user 的 orgId 要等於呼叫者的 org，
 * 所以**自建機構、分校與帳號**（帳號走 Better Auth `createUser`、清掉走 `internalAdapter.deleteUser`，c2），
 * 不借共用 seed —— 借「全庫第一個沒 staff 列的 admin」時，並行跑會挑到別支契約的暫時帳號（#2683）。
 * 只把「真的寄出連結」那一步（better-auth magic link）換成假的，範圍判斷與查詢走真的。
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

run('#2493 登入連結看分校範圍', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  /** 不受限的管理員（觸及全部分校）、只碰一個分校的家長、另一個該家長碰不到的分校 */
  const fx = {
    open: '',
    parent: '',
    reach: '',
    other: '',
    multi: '',
    multiCampuses: [] as string[],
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
        "insert into organizations (name) values ('#2493 契約：登入連結範圍') returning id",
      )
    )[0]!.id;
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [ctx.orgId],
    );
    const campus: string[] = [];
    const klass: string[] = [];
    for (const key of ['C1', 'C2', 'C3']) {
      const [c] = await q<{ id: string }>(
        'insert into campuses (org_id, name) values ($1, $2) returning id',
        [ctx.orgId, key],
      );
      const [course] = await q<{ id: string }>(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, c!.id, `數學 ${key}`, subject!.id],
      );
      const [k] = await q<{ id: string }>(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, c!.id, course!.id, `班 ${key}`],
      );
      campus.push(c!.id);
      klass.push(k!.id);
    }
    const user = async (name: string) => {
      const { user: u } = (await auth.api.createUser({
        body: {
          email: `c2493-login-links-${crypto.randomUUID()}@example.com`,
          name,
          data: { orgId: ctx.orgId },
        },
      })) as { user: { id: string } };
      users.push(u.id);
      return u.id;
    };
    const parentOf = async (name: string, classes: string[]) => {
      const userId = await user(name);
      await q("insert into user_roles (user_id, role, permissions) values ($1, 'parent', '[]')", [
        userId,
      ]);
      const [s] = await q<{ id: string }>(
        "insert into students (org_id, name, grade) values ($1, $2, 'P5') returning id",
        [ctx.orgId, `${name}的孩子`],
      );
      for (const k of classes) {
        await q(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
           values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
          [ctx.orgId, k, s!.id],
        );
      }
      const [p] = await q<{ id: string }>(
        'insert into parents (org_id, user_id, name) values ($1, $2, $3) returning id',
        [ctx.orgId, userId, name],
      );
      await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
        p!.id,
        s!.id,
      ]);
      return userId;
    };

    // 不受限的管理員：all_campuses、沒有 staff 列；同時當呼叫者
    fx.open = await user('不受限管理員');
    await q(
      `insert into user_roles (user_id, role, permissions) values ($1, 'admin', '["all_campuses"]')`,
      [fx.open],
    );
    ctx.userId = fx.open;
    fx.parent = await parentOf('只在一校的家長', [klass[0]!]);
    fx.reach = campus[0]!;
    fx.multi = await parentOf('兩校的家長', [klass[0]!, klass[1]!]);
    fx.multiCampuses = [campus[0]!, campus[1]!];
    fx.other = campus[2]!;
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
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
    // 一個刪不掉（例：別支「借全庫帳號」的契約正掛著它）也要繼續刪其他的，最後再報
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

  type Scope = 'all' | 'reach' | 'other' | 'none' | 'half' | 'both';
  const mint = async (scope: Scope, userId: string) => {
    ctx.campusScope =
      scope === 'half'
        ? [fx.multiCampuses[0]!]
        : scope === 'both'
          ? fx.multiCampuses
          : scope === 'all'
            ? null
            : scope === 'reach'
              ? [fx.reach]
              : scope === 'other'
                ? [fx.other]
                : [];
    try {
      const res = await app.request(
        '/api/login-links',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ userId }),
        },
        env,
      );
      return { status: res.status, body: (await res.json()) as { code?: string; url?: string } };
    } finally {
      ctx.campusScope = null;
    }
  };

  it('對象是不受限的管理員：受限呼叫者 → 403 OUT_OF_SCOPE、沒有連結；不受限呼叫者 200', async () => {
    for (const scope of ['reach', 'other', 'none'] as const) {
      const r = await mint(scope, fx.open);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('OUT_OF_SCOPE');
      expect(r.body.url).toBeUndefined();
    }
    const ok = await mint('all', fx.open);
    expect(ok.status).toBe(200);
    expect(ok.body.url).toBeTruthy();
  });

  it('對象是只碰一個分校的家長：範圍不含那個分校（含空範圍）→ 403 OUT_OF_SCOPE；範圍含它 → 200', async () => {
    for (const scope of ['other', 'none'] as const) {
      const r = await mint(scope, fx.parent);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('OUT_OF_SCOPE');
      expect(r.body.url).toBeUndefined();
    }
    expect((await mint('reach', fx.parent)).status).toBe(200);
    expect((await mint('all', fx.parent)).status).toBe(200);
  });
  it('對象碰兩個分校的家長：只涵蓋其中一個 → 403（子集，不是交集）；兩個都涵蓋 → 200', async () => {
    const half = await mint('half', fx.multi);
    expect(half.status).toBe(403);
    expect(half.body.code).toBe('OUT_OF_SCOPE');
    expect(half.body.url).toBeUndefined();
    expect((await mint('both', fx.multi)).status).toBe(200);
  });
});
