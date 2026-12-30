import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cardPeriodsOf } from '../test-utils/card-periods';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * #2735 B：學生名冊色面「19 位學生，今天 23 位有課」——今天有課的人數要跟名冊同一個母體。
 *
 * 自建一個 org、三間分校：A 校日到班、B、C 校逐堂點名（點名方式只在分校，12-05）。三校今天都有課：
 * A 校兩位在籍＋一位停用，B、C 校各一位。
 * - A 校：today.any ≤ 名冊總數，today 的每個人都在名冊裡、列上帶 todayStatus
 * - B 校（逐堂）：today＝null（v1 不支援），不是別的範圍的數字
 * - 全部分校：只算日到班分校的學生 —— 原本用機構預設，把 B 校那位也算進「今天有課」
 * - 多校範圍全是逐堂（只管 B、C 校的管理員）：today＝null，不因機構預設是日到班就算成日到班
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
          query: (sql: string, v: unknown[]) => pool!.query(sql, v),
          end: async () => undefined,
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('學生名冊「今天 N 位有課」與名冊同一個母體（#2735 B）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const fx = { campusA: '', campusB: '', campusC: '', a1: '', a2: '', b1: '', c1: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#2735 契約：今天有課的母體') returning id",
      )
    )[0]!.id;
    const campus = async (name: string, mode: 'per_session' | 'daily_checkin') =>
      (
        await q<{ id: string }>(
          'insert into campuses (org_id, name, card_periods) values ($1, $2, $3) returning id',
          [ctx.orgId, name, cardPeriodsOf(mode)],
        )
      )[0]!.id;
    fx.campusA = await campus('A 校（日到班）', 'daily_checkin');
    fx.campusB = await campus('B 校（逐堂）', 'per_session');
    fx.campusC = await campus('C 校（逐堂）', 'per_session');
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [ctx.orgId],
    );
    /** 一間分校一個班、今天（台北）有一堂課 */
    const klass = async (campusId: string) => {
      const [course] = await q<{ id: string }>(
        "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '課', $3) returning id",
        [ctx.orgId, campusId, subject!.id],
      );
      const [k] = await q<{ id: string }>(
        "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '班') returning id",
        [ctx.orgId, campusId, course!.id],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, (now() at time zone 'Asia/Taipei')::date, '16:00', '17:00', 'scheduled', 'unassigned')`,
        [ctx.orgId, k!.id],
      );
      return k!.id;
    };
    const classA = await klass(fx.campusA);
    const classB = await klass(fx.campusB);
    const classC = await klass(fx.campusC);
    const student = async (name: string, classId: string, active = true) => {
      const [s] = await q<{ id: string }>(
        "insert into students (org_id, name, grade, is_active) values ($1, $2, 'J1', $3) returning id",
        [ctx.orgId, name, active],
      );
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, classId, s!.id],
      );
      return s!.id;
    };
    fx.a1 = await student('A 校一', classA);
    fx.a2 = await student('A 校二', classA);
    await student('A 校停用', classA, false);
    fx.b1 = await student('B 校一', classB);
    fx.c1 = await student('C 校一', classC);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from enrollments where org_id = $1',
      'delete from sessions where org_id = $1',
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

  type List = {
    data: Array<{ id: string; todayStatus?: { state: string } | null }>;
    summary: { total: number; today?: { any: number } | null };
  };
  /** 網頁開名冊預設的篩選：在籍 */
  const list = async (campus?: string) => {
    const res = await app.request(
      `/api/students?pageSize=100&isActive=true${campus ? `&campusIds=${campus}` : ''}`,
      {},
      env,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as List;
  };

  it('日到班分校：today.any ≤ 名冊總數，今天有課的每個人都在名冊上、列上有今天狀態', async () => {
    const body = await list(fx.campusA);
    expect(body.summary.today?.any).toBe(2);
    expect(body.summary.today!.any).toBeLessThanOrEqual(body.summary.total);
    const withStatus = body.data.filter((s) => s.todayStatus).map((s) => s.id);
    expect(new Set(withStatus)).toEqual(new Set([fx.a1, fx.a2]));
  });

  it('逐堂點名分校：today 是 null，不是別的範圍的數字', async () => {
    const body = await list(fx.campusB);
    expect(body.summary.today ?? null).toBeNull();
    expect(body.data.every((s) => !s.todayStatus)).toBe(true);
  });

  it('全部分校：只算日到班分校；today.any ≤ 各日到班分校 today.any 加總，逐堂分校的人不帶今天狀態', async () => {
    const all = await list();
    const dailySum = (await list(fx.campusA)).summary.today!.any;
    expect(all.summary.today!.any).toBeLessThanOrEqual(dailySum);
    expect(all.summary.today!.any).toBeLessThanOrEqual(all.summary.total);
    expect(all.data.find((s) => s.id === fx.b1)?.todayStatus ?? null).toBeNull();
  });

  it('多校範圍全是逐堂點名（只管 B、C 校）：today 是 null', async () => {
    ctx.campusScope = [fx.campusB, fx.campusC];
    try {
      const body = await list();
      expect(new Set(body.data.map((s) => s.id))).toEqual(new Set([fx.b1, fx.c1]));
      expect(body.summary.today ?? null).toBeNull();
      expect(body.data.every((s) => !s.todayStatus)).toBe(true);
    } finally {
      ctx.campusScope = null;
    }
  });
});
