// scope-contract: GET /api/parents/:id/deactivate-check
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN, SEED_ADMIN_USER } from '../test-utils/seed-borrow';

/**
 * **#3398（擁有者 R45）：停用／封存家長前，哪些還在上課的孩子會沒有家長收通知**，對真 DB。
 *
 * 一位家長掛很多種孩子，一次查完：只列「目前在班、又沒有其他啟用中家長」的。
 * 家長列借 seed 既有的使用者（只建本機構的 parents，不碰 ba_*，c2），跑完刪掉。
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

run('停用家長前查誰會沒人收通知（#3398）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const today = getCurrentTaipeiDateString();
  const fx = { c1: '', c2: '', klass: '', target: '', otherOrg: '' };

  const check = async (scope: string[] | null = null, id = fx.target) => {
    ctx.campusScope = scope;
    try {
      const res = await app.request(`/api/parents/${id}/deactivate-check`, {}, env);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    } finally {
      ctx.campusScope = null;
    }
  };

  beforeAll(async () => {
    // 時鐘停在當天中午：跑到一半跨過午夜時，API 的今天才不會跟測試的差一天（#3711）
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T12:00:00+08:00`) });
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    const users = (
      await q<{ id: string }>(
        `select distinct user_id as id from user_roles where ${SEED_ADMIN_USER} order by user_id limit 3`,
      )
    ).map((r) => r.id);
    ctx.orgId = await one("insert into organizations (name) values ('#3398 契約：停用前提醒')", []);
    fx.otherOrg = await one("insert into organizations (name) values ('#3398 契約：別的機構')", []);
    fx.c1 = await one("insert into campuses (org_id, name) values ($1, 'C1')", [ctx.orgId]);
    fx.c2 = await one("insert into campuses (org_id, name) values ($1, 'C2')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.c1, subject],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, 'A')",
      [ctx.orgId, fx.c1, course],
    );
    const parent = (org: string, user: string, status: string) =>
      one('insert into parents (org_id, user_id, name, status) values ($1, $2, $3, $4)', [
        org,
        user,
        '家長',
        status,
      ]);
    fx.target = await parent(ctx.orgId, users[0]!, 'active');
    const active = await parent(ctx.orgId, users[1]!, 'active');
    const inactive = await parent(ctx.orgId, users[2]!, 'inactive');
    const stranger = await parent(fx.otherOrg, users[1]!, 'active');

    /** 掛在 target 底下的孩子：報名狀態、結束日、另一位家長 */
    const kid = async (
      name: string,
      enrollment: { status: string; to?: string } | null,
      other?: string,
    ) => {
      const id = await one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
        ctx.orgId,
        name,
      ]);
      for (const p of [fx.target, ...(other ? [other] : [])]) {
        await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
          p,
          id,
        ]);
      }
      if (enrollment) {
        await q(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, effective_to)
           values ($1, $2, $3, $4, 'monthly', 1000, '2026-01-01', $5)`,
          [ctx.orgId, fx.klass, id, enrollment.status, enrollment.to ?? null],
        );
      }
    };
    await kid('列1 在班沒有別人', { status: 'active' });
    await kid('列2 待繳費沒有別人', { status: 'pending_payment' });
    await kid('列3 今天最後一天', { status: 'active', to: today });
    await kid('列4 另一位停用了', { status: 'active' }, inactive);
    await kid('列5 另一位是別的機構', { status: 'active' }, stranger);
    await kid('不列 有別的家長', { status: 'active' }, active);
    await kid('不列 昨天就結束', { status: 'active', to: addDaysToDateString(today, -1) });
    await kid('不列 退班', { status: 'withdrawal', to: today });
    await kid('不列 沒報名', null);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    const orgs = [ctx.orgId, fx.otherOrg].filter(Boolean);
    for (const sql of [
      'delete from parent_student_relations where parent_id in (select id from parents where org_id = any($1))',
      'delete from parents where org_id = any($1)',
      'delete from enrollments where org_id = any($1)',
      'delete from students where org_id = any($1)',
      'delete from classes where org_id = any($1)',
      'delete from courses where org_id = any($1)',
      'delete from subjects where org_id = any($1)',
      'delete from campuses where org_id = any($1)',
      'delete from organizations where id = any($1)',
    ]) {
      await q(sql, [orgs]);
    }
  }, 120_000);

  it('只列目前在班、又沒有其他啟用中家長的孩子', async () => {
    const { status, body } = await check();
    expect(status).toBe(200);
    expect(body).toEqual({
      childrenWithoutReachableParent: [
        '列1 在班沒有別人',
        '列2 待繳費沒有別人',
        '列3 今天最後一天',
        '列4 另一位停用了',
        '列5 另一位是別的機構',
      ],
    });
  });

  it('分校範圍：範圍內查得到，範圍外 403、不帶名字；別的機構的家長 404', async () => {
    expect((await check([fx.c1])).status).toBe(200);
    const out = await check([fx.c2]);
    expect(out.status).toBe(403);
    expect(JSON.stringify(out.body)).not.toContain('列1');

    const [stranger] = await q<{ id: string }>('select id from parents where org_id = $1', [
      fx.otherOrg,
    ]);
    expect((await check(null, stranger!.id)).status).toBe(404);
  });

  it('已經停用的帳號再封存：本來就收不到，回空', async () => {
    await q("update parents set status = 'inactive' where id = $1", [fx.target]);
    try {
      expect((await check()).body).toEqual({ childrenWithoutReachableParent: [] });
    } finally {
      await q("update parents set status = 'active' where id = $1", [fx.target]);
    }
  });
});
