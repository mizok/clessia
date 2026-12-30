import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { resumeDefault } from '../test-utils/resume-default';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3311 目前在班**：報名結束日過了 status 照樣是 active（不做 cron），以前班級列表 6 人、班級頁 7 人、
 * 學生列表照樣把他列在班上。現在三處都用 `session-roster` 的「目前在班」：在籍或待繳費、結束日還沒過
 *（結束當天還算、還沒開始的也算）。對真的本機 PostgREST＋Postgres 跑。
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

const ctx = { orgId: '', userId: '' };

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
      set('campusScope', null);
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

run('#3311 目前在班：班級列表、班級名單、學生列表同一批人', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const get = async <T>(path: string) => {
    const res = await app.request(path, {}, env);
    expect(res.status).toBe(200);
    return (await res.json()) as T;
  };

  const today = getCurrentTaipeiDateString();
  const yesterday = addDaysToDateString(today, -1);
  const tomorrow = addDaysToDateString(today, 1);
  const fx = { klass: '', ended: '', endsToday: '', open: '', upcoming: '', pending: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3311 契約：目前在班')", []);
    const campus = await one(
      "insert into campuses (org_id, name, attendance_mode) values ($1, 'A 校', 'per_session')",
      [ctx.orgId],
    );
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus, subject],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '甲班')",
      [ctx.orgId, campus, course],
    );
    const enroll = async (name: string, status: string, from: string, to: string | null) => {
      const student = await one(
        "insert into students (org_id, name, grade) values ($1, $2, 'J1')",
        [ctx.orgId, name],
      );
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, effective_to)
         values ($1, $2, $3, $4::enrollment_status, 'monthly', 1000, $5, $6)`,
        [ctx.orgId, fx.klass, student, status, from, to],
      );
      return student;
    };
    fx.ended = await enroll('已結束', 'active', '2026-01-01', yesterday);
    fx.endsToday = await enroll('今天結束', 'active', '2026-01-01', today);
    fx.open = await enroll('還在讀', 'active', '2026-01-01', null);
    fx.upcoming = await enroll('還沒開始', 'active', tomorrow, null);
    fx.pending = await enroll('待繳費', 'pending_payment', '2026-01-01', null);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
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

  it('結束日過了：三處都是 4 人（結束當天、還沒開始、待繳費照算），學生列表不列他的班', async () => {
    const classes = await get<{
      data: Array<{ id: string; enrolledCount?: number; pendingCount?: number }>;
    }>('/api/classes?pageSize=0');
    // #3377：列表人數＝佔名額的（正式＋待繳費），另外帶其中幾位待繳費
    expect(classes.data.find((c) => c.id === fx.klass)).toMatchObject({
      enrolledCount: 4,
      pendingCount: 1,
    });

    const roster = await get<{ data: Array<{ studentId: string; status: string }> }>(
      `/api/enrollments?classId=${fx.klass}&current=true&pageSize=100`,
    );
    expect(roster.data.map((e) => e.studentId).sort()).toEqual(
      [fx.endsToday, fx.open, fx.upcoming, fx.pending].sort(),
    );

    const students = await get<{ data: Array<{ id: string; classes?: Array<{ id: string }> }> }>(
      '/api/students?pageSize=100',
    );
    const classIdsOf = (id: string) =>
      students.data.find((s) => s.id === id)?.classes?.map((c) => c.id);
    expect(classIdsOf(fx.ended)).toEqual([]);
    for (const id of [fx.endsToday, fx.open, fx.upcoming, fx.pending])
      expect(classIdsOf(id)).toEqual([fx.klass]);
  });

  // #3377（擁有者 12-25）：停權不佔名額；恢復時班滿只提醒、不擋
  it('恢復停權：班滿在視窗提醒、照樣恢復；沒滿不提醒', async () => {
    const suspend = async () => {
      const student = await one(
        "insert into students (org_id, name, grade) values ($1, '停權', 'J1')",
        [ctx.orgId],
      );
      return one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'suspended', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, fx.klass, student],
      );
    };
    const post = (path: string, body: unknown) =>
      app.request(
        path,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        env,
      );
    const fullOf = async (id: string) => {
      const res = await post(`/api/enrollments/${id}/resume/preview`, {});
      return ((await res.json()) as { data: { full: unknown } }).data.full;
    };

    await q('update classes set max_students = 4 where id = $1', [fx.klass]);
    const full = await suspend();
    expect(await fullOf(full)).toEqual({ taken: 4, quota: 4 });
    expect((await resumeDefault(post, full)).status).toBe(200);
    expect(await q('select status::text from enrollments where id = $1', [full])).toEqual([
      { status: 'active' },
    ]);

    await q('update classes set max_students = 10 where id = $1', [fx.klass]);
    expect(await fullOf(await suspend())).toBeNull();
    await q(
      "update enrollments set status = 'withdrawal', effective_to = $2 where class_id = $1 and student_id in (select id from students where org_id = $3 and name = '停權')",
      [fx.klass, yesterday, ctx.orgId],
    );
  });

  it('不帶 current：名單照舊全給（報名頁、學生檔案要看歷史）', async () => {
    const all = await get<{ data: Array<{ studentId: string }> }>(
      `/api/enrollments?classId=${fx.klass}&pageSize=100`,
    );
    expect(all.data.map((e) => e.studentId)).toContain(fx.ended);
  });
});
