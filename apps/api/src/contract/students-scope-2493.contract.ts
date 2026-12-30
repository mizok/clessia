// scope-contract: GET /api/students/:id
// scope-contract: PUT /api/students/:id
// scope-contract: DELETE /api/students/:id
// scope-contract: GET /api/students/:id/attendance-days
// scope-contract: POST /api/students/:id/account
// scope-contract: PATCH /api/students/:id/account
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cardPeriodsOf } from '../test-utils/card-periods';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#2493：學生單筆讀、改、刪、到班格看分校範圍**（保留類：授權範圍），對真的本機 PostgREST＋Postgres 跑。
 *
 * 判準（#1394）：學生任一報名（不分狀態）的班在範圍內才算範圍內；沒有任何報名的學生推不出分校，
 * 對受限者是範圍外。範圍外＝404、不改、不刪。
 * （GET /students 列表的範圍斷言在 students-scope-1928.contract.ts；這裡只補「還沒換新卡」篩選那一條，#2053）
 *
 * fixture：C1、C2；學生 sA（只在 C1）、sX（只在 C2）、sBoth（C1＋C2）、sNone（沒有報名）。管理員只被指派 C1。
 * sBoth 有一張有效到班卡（#2053「還沒換新卡」篩選用），其他人沒有。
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

run('#2493 學生單筆讀寫看分校範圍', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { sA: '', sX: '', sBoth: '', sNone: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#2493 契約：學生範圍')", []);
    const subject = await one('insert into subjects (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '英文',
    ]);
    const klass: Record<string, string> = {};
    for (const key of ['c1', 'c2']) {
      const campus = await one('insert into campuses (org_id, name) values ($1, $2)', [
        ctx.orgId,
        key,
      ]);
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, `英文 ${key}`, subject],
      );
      klass[key] = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, course, `班 ${key}`],
      );
      if (key === 'c1') (ctx as Record<string, unknown>)['c1'] = campus;
    }
    const student = (name: string) =>
      one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [ctx.orgId, name]);
    fx.sA = await student('甲生');
    fx.sX = await student('乙生');
    fx.sBoth = await student('跨校生');
    fx.sNone = await student('沒報名');
    const enroll = (studentId: string, classId: string) =>
      q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, classId, studentId],
      );
    await enroll(fx.sA, klass['c1']!);
    await enroll(fx.sX, klass['c2']!);
    await enroll(fx.sBoth, klass['c1']!);
    await enroll(fx.sBoth, klass['c2']!);
    await q(
      "insert into checkin_cards (org_id, student_id, code) values ($1, $2, 'CK1-0000000000002053')",
      [ctx.orgId, fx.sBoth],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from checkin_cards where org_id = $1',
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
  }, 120_000);

  type Scope = 'all' | 'c1' | 'none';
  const call = async (scope: Scope, method: string, path: string, body?: unknown) => {
    const c1 = (ctx as unknown as { c1: string }).c1;
    ctx.campusScope = scope === 'all' ? null : scope === 'c1' ? [c1] : [];
    try {
      return await app.request(
        `/api/students${path}`,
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
  const notes = async (id: string) =>
    (await q<{ notes: string | null }>('select notes from students where id = $1', [id]))[0]?.notes;
  const exists = async (id: string) =>
    (await q('select 1 from students where id = $1', [id])).length === 1;

  it('GET /:id：受限 C1 讀得到 C1 與跨校學生；C2、沒報名的 → 404 且不洩漏姓名；空範圍 404；不受限照常', async () => {
    expect((await call('c1', 'GET', `/${fx.sA}`)).status).toBe(200);
    expect((await call('c1', 'GET', `/${fx.sBoth}`)).status).toBe(200);
    const out = await call('c1', 'GET', `/${fx.sX}`);
    expect(out.status).toBe(404);
    expect(JSON.stringify(await out.json())).not.toContain('乙生');
    expect((await call('c1', 'GET', `/${fx.sNone}`)).status).toBe(404);
    expect((await call('none', 'GET', `/${fx.sA}`)).status).toBe(404);
    expect((await call('all', 'GET', `/${fx.sX}`)).status).toBe(200);
    expect((await call('all', 'GET', `/${fx.sNone}`)).status).toBe(200);
  });

  it('PUT /:id：受限 C1 改 C2、沒報名的學生 → 404、不變；空範圍 404；C1 學生照常；不受限改得了 C2', async () => {
    for (const id of [fx.sX, fx.sNone]) {
      expect((await call('c1', 'PUT', `/${id}`, { notes: '偷改' })).status).toBe(404);
      expect(await notes(id)).toBeNull();
    }
    expect((await call('none', 'PUT', `/${fx.sA}`, { notes: '偷改' })).status).toBe(404);
    expect(await notes(fx.sA)).toBeNull();
    expect((await call('c1', 'PUT', `/${fx.sA}`, { notes: '範圍內' })).status).toBe(200);
    expect(await notes(fx.sA)).toBe('範圍內');
    expect((await call('all', 'PUT', `/${fx.sX}`, { notes: '全校區' })).status).toBe(200);
    expect(await notes(fx.sX)).toBe('全校區');
  });

  // #2053：第一次全校發卡用「還沒換新卡」找人。條件在 SQL（反連接），範圍也在同一支 SQL ——
  // 受限管理員不能因為開了卡片篩選就看到別校的學生（放在 DELETE 之前：那條會刪掉 sNone）
  it('GET /?withoutCard=true：受限 C1 只列 C1 沒卡的（sA）；C2、沒報名的、有卡的都不出現；不受限列全部沒卡的', async () => {
    const list = async (scope: Scope) => {
      const res = await call(scope, 'GET', '?withoutCard=true&pageSize=100');
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: Array<{ id: string; hasActiveCard: boolean }>;
        summary: { total: number; byGrade: Array<{ count: number }> };
      };
      return {
        ids: body.data.map((s) => s.id).sort(),
        total: body.summary.total,
        chapters: body.summary.byGrade.reduce((n, g) => n + g.count, 0),
        anyCard: body.data.some((s) => s.hasActiveCard),
      };
    };
    const c1 = await list('c1');
    expect(c1.ids).toEqual([fx.sA]);
    expect(c1.total).toBe(1);
    expect(c1.chapters).toBe(1);
    expect(await list('none')).toMatchObject({ ids: [], total: 0, chapters: 0 });
    const all = await list('all');
    expect(all.ids).toEqual([fx.sA, fx.sX, fx.sNone].sort());
    expect(all.total).toBe(3);
    expect(all.chapters).toBe(3);
    expect(all.anyCard).toBe(false);
  });

  // #3241：判準看學生全部在籍班級，不依操作者的分校範圍濾 —— C1 改隨堂時，只管 C1 的主任看到的跨校生仍要卡（C2 是日到班）
  it('不用到班卡：C1 改隨堂 → 只在 C1 的標原因，跨校、沒報名的不標；名冊與到班卡 API 一致', async () => {
    const c1 = (ctx as unknown as { c1: string }).c1;
    const setMode = (mode: 'per_session' | 'daily_checkin') =>
      q('update campuses set card_periods = $2 where id = $1', [c1, cardPeriodsOf(mode)]);
    await setMode('per_session');
    try {
      const reasons = async (scope: Scope) => {
        const res = await call(scope, 'GET', '?pageSize=100');
        const body = (await res.json()) as {
          data: Array<{ id: string; cardBlockedReason: string | null }>;
        };
        return Object.fromEntries(body.data.map((s) => [s.id, s.cardBlockedReason]));
      };
      const all = {
        [fx.sA]: 'PER_SESSION_ONLY',
        [fx.sX]: null,
        [fx.sBoth]: null,
        [fx.sNone]: null,
      };
      expect(await reasons('all')).toEqual(all);
      expect(await reasons('c1')).toEqual({ [fx.sA]: 'PER_SESSION_ONLY', [fx.sBoth]: null });
      for (const [id, reason] of Object.entries(all)) {
        const res = await app.request(`/api/checkin-cards/students/${id}`, {}, env);
        expect(((await res.json()) as { cardBlockedReason: unknown }).cardBlockedReason).toBe(
          reason,
        );
      }
    } finally {
      await setMode('daily_checkin');
    }
  });

  it('只有試聽、沒報名的標 TRIAL_ONLY；有報名（退班也算）、試聽還沒排定或已取消的不標；名冊與到班卡 API 一致（#3230）', async () => {
    const extra: string[] = [];
    const student = async (name: string) => {
      const id = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
        ctx.orgId,
        name,
      ]);
      extra.push(id);
      return id;
    };
    try {
      const left = await student('退班又試聽');
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         select $1, id, $2, 'withdrawal', 'monthly', 1000, '2026-01-01' from classes where org_id = $1 limit 1`,
        [ctx.orgId, left],
      );
      const pending = await student('試聽待確認');
      const cancelled = await student('試聽已取消');
      for (const [id, status] of [
        [fx.sNone, 'scheduled'],
        [fx.sA, 'scheduled'],
        [left, 'scheduled'],
        [pending, 'pending'],
        [cancelled, 'cancelled'],
      ]) {
        await q(
          `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
           select $1, $2, id, $4::trial_request_status, $3 from courses where org_id = $1 limit 1`,
          [ctx.orgId, id, ctx.userId, status],
        );
      }
      const body = (await (await call('all', 'GET', '?pageSize=100')).json()) as {
        data: Array<{ id: string; cardBlockedReason: string | null }>;
      };
      for (const [id, reason] of [
        [fx.sNone, 'TRIAL_ONLY'],
        [fx.sA, null],
        [left, null],
        [pending, null],
        [cancelled, null],
      ] as const) {
        const row = body.data.find((s) => s.id === id);
        expect(row, id).toBeDefined();
        expect(row!.cardBlockedReason).toBe(reason);
        const card = await app.request(`/api/checkin-cards/students/${id}`, {}, env);
        expect(await card.json()).toMatchObject({ cardBlockedReason: reason });
      }
    } finally {
      await q('delete from trial_requests where org_id = $1', [ctx.orgId]);
      await q('delete from enrollments where student_id = any($1::uuid[])', [extra]);
      await q('delete from students where id = any($1::uuid[])', [extra]);
    }
  });

  it('DELETE /:id：受限 C1 對 C2、沒報名的 → 404 且沒被刪；C1 學生有報名 → 409；不受限刪得掉沒報名的', async () => {
    for (const id of [fx.sX, fx.sNone]) {
      expect((await call('c1', 'DELETE', `/${id}`)).status).toBe(404);
      expect(await exists(id)).toBe(true);
    }
    expect((await call('none', 'DELETE', `/${fx.sA}`)).status).toBe(404);
    expect((await call('c1', 'DELETE', `/${fx.sA}`)).status).toBe(409);
    expect(await exists(fx.sA)).toBe(true);
    expect((await call('all', 'DELETE', `/${fx.sNone}`)).status).toBe(200);
    expect(await exists(fx.sNone)).toBe(false);
  });

  it('GET /:id/attendance-days：受限 C1 對 C2、跨校外的學生 → 404；C1 與跨校學生 200；空範圍 404；不受限照常', async () => {
    const qs = '?from=2026-11-01&to=2026-11-07';
    expect((await call('c1', 'GET', `/${fx.sX}/attendance-days${qs}`)).status).toBe(404);
    expect((await call('none', 'GET', `/${fx.sA}/attendance-days${qs}`)).status).toBe(404);
    expect((await call('c1', 'GET', `/${fx.sA}/attendance-days${qs}`)).status).toBe(200);
    expect((await call('c1', 'GET', `/${fx.sBoth}/attendance-days${qs}`)).status).toBe(200);
    expect((await call('all', 'GET', `/${fx.sX}/attendance-days${qs}`)).status).toBe(200);
  });

  // 學生帳號 v1 ③：範圍外在建帳號**之前**就 404 —— 不會呼叫 createUser，不留任何 ba_user（不干擾 identity-sql 契約）。
  // 範圍內的建立會真的建帳號，那條由 students-account.spec.ts 守
  it('POST／PATCH /:id/account：受限 C1 對 C2 學生 → 404 且沒連上帳號（沒報名的那位已被 DELETE 那支刪掉）、帳號狀態不變；空範圍 404', async () => {
    const account = async (id: string) =>
      (
        await q<{ user_id: string | null; account_active: boolean }>(
          'select user_id, account_active from students where id = $1',
          [id],
        )
      )[0];
    for (const [scope, id] of [
      ['c1', fx.sX],
      ['none', fx.sA],
    ] as const) {
      expect((await call(scope, 'POST', `/${id}/account`, { phone: '0900000000' })).status).toBe(
        404,
      );
      expect((await call(scope, 'PATCH', `/${id}/account`, { active: false })).status).toBe(404);
      expect(await account(id)).toEqual({ user_id: null, account_active: true });
    }
  });
});
