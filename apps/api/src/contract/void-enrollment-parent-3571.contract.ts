import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3571 作廢的報名在家長端不算數**，對真的本機 DB 跑。
 *
 * 移除報名只把狀態改成 `void`、不寫結束日（`lib/remove-enrollment.ts`）。漏看狀態的地方會把他當成還在班上：
 * 教務日誌照給、課程目錄寫「已報名」報不了、出缺席頁照那間分校要不要刷卡。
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

const ctx = { orgId: '', userId: '', childId: '' };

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
      const authPool = {
        query: pool!.query.bind(pool),
        connect: pool!.connect.bind(pool),
        end: async () => undefined,
      };
      const scope = [ctx.childId];
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['parent']);
      set('permissions', []);
      set('activeRole', 'parent');
      set('studentScope', scope);
      set('childDb', createChildDb(supabase, scope, ctx.orgId, authPool as never));
      set('campusScope', null);
      set('auth', { pool: authPool });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('#3571 作廢的報名在家長端不算數', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;
  const TODAY = getCurrentTaipeiDateString();
  const day = (offset: number) => addDaysToDateString(TODAY, offset);
  const fx = { klass: '', campus: '' };

  /** 一位學生，在這班有這幾筆報名（狀態、起、迄） */
  const child = async (...rows: Array<readonly [status: string, from: string, to?: string]>) => {
    const kid = await one("insert into students (org_id, name, grade) values ($1, '學生', 'J1')", [
      ctx.orgId,
    ]);
    for (const [status, from, to] of rows) {
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount,
                                  effective_from, effective_to)
         values ($1, $2, $3, $4, 'monthly', 1000, $5, $6)`,
        [ctx.orgId, fx.klass, kid, status, from, to ?? null],
      );
    }
    return kid;
  };
  const get = async (kid: string, path: string) => {
    ctx.childId = kid;
    const res = await app.request(`/api/me/${path}childId=${kid}`, {}, env);
    const body = (await res.json()) as Record<string, any>;
    expect(res.status, JSON.stringify(body)).toBe(200);
    return body;
  };
  const logs = async (kid: string) => {
    const { data, meta } = await get(kid, 'class-logs?');
    return { days: data.map((r: { logDate: string }) => r.logDate), recent: meta.recentCount };
  };

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3571 契約：作廢報名')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '數學班')",
      [ctx.orgId, fx.campus, course],
    );
    // 有課表的班才進目錄
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
       values ($1, 1, '18:00', '20:00', $2)`,
      [fx.klass, day(-60)],
    );
    for (const offset of [-10, -2]) {
      await q(
        `insert into class_logs (org_id, class_id, log_date, homework, published_at)
         values ($1, $2, $3, '習作', now())`,
        [ctx.orgId, fx.klass, day(offset)],
      );
    }
    app = (await import('../index')).default as never;
  }, 60_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    await q('delete from schedules where class_id = $1', [fx.klass]);
    for (const t of [
      'class_logs',
      'enrollment_pauses',
      'enrollments',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
      'audit_logs',
    ]) {
      await q(`delete from ${t} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 60_000);

  it('教務日誌：作廢的看不到；在籍、待繳費照看，退班的看到退班那天', async () => {
    const all = { days: [day(-2), day(-10)], recent: 2 };
    expect(await logs(await child(['void', day(-30)]))).toEqual({ days: [], recent: 0 });
    expect(await logs(await child(['active', day(-30)]))).toEqual(all);
    expect(await logs(await child(['pending_payment', day(-30)]))).toEqual(all);
    expect(await logs(await child(['withdrawal', day(-30), day(-5)]))).toEqual({
      days: [day(-10)],
      recent: 1,
    });
  });

  it('教務日誌：作廢後從 5 天前重報，只看得到重報之後的', async () => {
    const kid = await child(['void', day(-30)], ['active', day(-5)]);
    expect(await logs(kid)).toEqual({ days: [day(-2)], recent: 1 });
  });

  it('課程目錄：作廢的不算已報名，可以再報；待繳費的算', async () => {
    const enrolled = async (kid: string) =>
      (await get(kid, 'catalog?'))['data'].find((c: { classId: string }) => c.classId === fx.klass)
        .enrolled;
    expect(await enrolled(await child(['void', day(-30)]))).toBe(false);
    expect(await enrolled(await child(['pending_payment', day(-30)]))).toBe(true);
  });

  it('出缺席的到班紀錄：只有作廢報名的分校不列；退班的照列', async () => {
    const campuses = async (kid: string) =>
      (await get(kid, `attendance/checkins?dateFrom=${day(-7)}&dateTo=${TODAY}&`))['campuses'].map(
        (c: { id: string }) => c.id,
      );
    expect(await campuses(await child(['void', day(-30)]))).toEqual([]);
    expect(await campuses(await child(['withdrawal', day(-30), day(-5)]))).toEqual([fx.campus]);
  });
});
