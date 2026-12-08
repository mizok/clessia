import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#2920：人員與家長互相標「也是家長」／「也是人員」**，對真 DB（人員列表走 SQL 那條、家長列表走 builder）。
 *
 * fixture：一個帳號 U 同時是人員（服務 C1）與家長（孩子報名 C2 的班）；另一位只是人員的 T。
 * - 不受限：兩邊互相帶 id，看得到（inScope true）
 * - 受限 C1：看得到人員 U，但家長那頁看不到（孩子在 C2）→ parentInScope false
 * - 受限 C2：看得到家長 U，但人員那頁看不到（只服務 C1）→ staffInScope false
 * - 只是人員的 T：parentId null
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

const ctx: { orgId: string; userId: string; campusScope: string[] | null } = {
  orgId: '',
  userId: '',
  campusScope: null,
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
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', ctx.campusScope);
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('人員與家長互相標示（#2920）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = {
    ENVIRONMENT: 'contract',
    WEB_URL: 'http://localhost:4200',
    ALLOWED_ORIGINS: '',
    DATABASE_URL: DB,
    BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:8787',
    PLACEHOLDER_EMAIL_DOMAIN: 'phone.internal',
  };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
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
  const fx = { c1: '', c2: '', u: '', t: '', staffU: '', staffT: '', parentU: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    [{ id: ctx.orgId }] = await q<{ id: string }>(
      "insert into organizations (name) values ('#2920 契約：也是家長／也是人員') returning id",
    );
    [{ id: fx.c1 }] = await q<{ id: string }>(
      "insert into campuses (org_id, name) values ($1, 'C1') returning id",
      [ctx.orgId],
    );
    [{ id: fx.c2 }] = await q<{ id: string }>(
      "insert into campuses (org_id, name) values ($1, 'C2') returning id",
      [ctx.orgId],
    );
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [ctx.orgId],
    );
    const [course] = await q<{ id: string }>(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3) returning id",
      [ctx.orgId, fx.c2, subject!.id],
    );
    const [klass] = await q<{ id: string }>(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, 'C2 的班') returning id",
      [ctx.orgId, fx.c2, course!.id],
    );
    for (const key of ['u', 't'] as const) {
      const { user } = (await auth.api.createUser({
        body: { email: `c2920-${key}-${randomUUID()}@example.com`, name: key },
      })) as { user: { id: string } };
      fx[key] = user.id;
    }
    // U、T 都是人員、只服務 C1
    for (const [key, userId] of [
      ['staffU', fx.u],
      ['staffT', fx.t],
    ] as const) {
      const [s] = await q<{ id: string }>(
        'insert into staff (org_id, user_id, display_name) values ($1, $2, $3) returning id',
        [ctx.orgId, userId, key],
      );
      fx[key] = s!.id;
      await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [s!.id, fx.c1]);
      await q("insert into user_roles (user_id, role, permissions) values ($1, 'teacher', '[]')", [
        userId,
      ]);
    }
    // U 也是家長：孩子報名 C2 的班
    [{ id: fx.parentU }] = await q<{ id: string }>(
      "insert into parents (org_id, user_id, name, status) values ($1, $2, '家長 U', 'active') returning id",
      [ctx.orgId, fx.u],
    );
    const [kid] = await q<{ id: string }>(
      "insert into students (org_id, name, grade) values ($1, 'U 的孩子', 'J1') returning id",
      [ctx.orgId],
    );
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      fx.parentU,
      kid!.id,
    ]);
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, klass!.id, kid!.id],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (ctx.orgId) {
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
        'delete from campuses where org_id = $1',
        'delete from audit_logs where org_id = $1',
        'delete from organizations where id = $1',
      ]) {
        await q(sql, [ctx.orgId]);
      }
    }
    const authCtx = await auth.$context;
    for (const id of [fx.u, fx.t].filter(Boolean)) {
      await q('delete from user_roles where user_id = $1', [id]);
      await authCtx.internalAdapter.deleteUser(id);
    }
  }, 120_000);

  const get = async (scope: string[] | null, path: string) => {
    ctx.campusScope = scope;
    try {
      const res = await app.request(path, {}, env);
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    } finally {
      ctx.campusScope = null;
    }
  };

  it('不受限：人員詳情帶家長 id、家長詳情帶人員 id，都看得到', async () => {
    const staff = await get(null, `/api/staff/${fx.staffU}`);
    expect(staff.status).toBe(200);
    expect(staff.body['data']).toMatchObject({ parentId: fx.parentU, parentInScope: true });
    const parent = await get(null, `/api/parents/${fx.parentU}`);
    expect(parent.status).toBe(200);
    expect(parent.body['data']).toMatchObject({ staffId: fx.staffU, staffInScope: true });
  });

  it('列表（人員走 SQL、家長走 builder）：U 兩邊互帶；只是人員的 T 沒有家長 id', async () => {
    const staff = await get(null, '/api/staff?pageSize=0');
    const byId = new Map(
      (staff.body['data'] as Array<Record<string, unknown>>).map((s) => [s['id'], s]),
    );
    expect(byId.get(fx.staffU)).toMatchObject({ parentId: fx.parentU, parentInScope: true });
    expect(byId.get(fx.staffT)).toMatchObject({ parentId: null, parentInScope: false });
    const parents = await get(null, '/api/parents?pageSize=100');
    const p = (parents.body['data'] as Array<Record<string, unknown>>).find(
      (x) => x['id'] === fx.parentU,
    );
    expect(p).toMatchObject({ staffId: fx.staffU, staffInScope: true });
  });

  it('受限 C1：人員 U 看得到，但他的家長那頁不在範圍（孩子在 C2）→ parentInScope false', async () => {
    const one = await get([fx.c1], `/api/staff/${fx.staffU}`);
    expect(one.status).toBe(200);
    expect(one.body['data']).toMatchObject({ parentId: fx.parentU, parentInScope: false });
    const list = await get([fx.c1], '/api/staff?pageSize=0');
    expect(
      (list.body['data'] as Array<Record<string, unknown>>).find((s) => s['id'] === fx.staffU),
    ).toMatchObject({ parentId: fx.parentU, parentInScope: false });
  });

  it('受限 C2：家長 U 看得到，但他的人員那頁不在範圍（只服務 C1）→ staffInScope false', async () => {
    const one = await get([fx.c2], `/api/parents/${fx.parentU}`);
    expect(one.status).toBe(200);
    expect(one.body['data']).toMatchObject({ staffId: fx.staffU, staffInScope: false });
    const list = await get([fx.c2], '/api/parents?pageSize=100');
    expect(
      (list.body['data'] as Array<Record<string, unknown>>).find((x) => x['id'] === fx.parentU),
    ).toMatchObject({ staffId: fx.staffU, staffInScope: false });
  });
});
