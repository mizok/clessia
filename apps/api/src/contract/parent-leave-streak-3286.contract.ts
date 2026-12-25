import { Hono } from 'hono';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { createServiceClientFromEnv } from '../lib/supabase';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import leaveStreaksRoute from '../routes/leave-streaks';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3286：家長端請的假也會觸發連續請假偵測**，對真的本機 Postgres／PostgREST 跑。
 *
 * 單上說「只有管理端建假會偵測」—— 實際上 `POST /api/me/leaves` 建完就呼叫 `childDb.checkLeaveStreak`
 * （#1732 起），跟管理端同一支 `notifyLeaveStreaks`。這支契約守的是整條路：家長**分三次各請一天**、
 * 連三個上課日 → `/api/leave-streaks` 有那一段、分校的財務管理員收到一則通知。
 * spec（`routes/parent/leaves.spec.ts`）把偵測 mock 掉了，只看「有呼叫」，接不起來它照樣綠。
 *
 * 家長端沒有改假、刪假的 API，R11（已處理的段被拆掉要通知）在家長端無路可走，不在這裡。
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

const ctx = { orgId: '', userId: '', studentId: '' };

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
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['parent']);
      set('permissions', []);
      set('activeRole', 'parent');
      set('studentScope', [ctx.studentId]);
      set(
        'childDb',
        createChildDb(supabase as never, [ctx.studentId], ctx.orgId, authPool as never),
      );
      set('campusScope', null);
      set('auth', { pool: authPool });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

run('#3286 家長端分三次請假 → 連續請假偵測（POST /me/leaves）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;

  // 下下週一起：課都還沒開始，家長請得了；週二沒課（不是上課日，不中斷）
  const t = getCurrentTaipeiDateString();
  const MON = addDays(t, 14 - ((new Date(`${t}T00:00:00Z`).getUTCDay() + 6) % 7));
  const WED = addDays(MON, 2);
  const THU = addDays(MON, 3);
  let campus = '';

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name, leave_waiver_days) values ('#3286 契約：家長端連續請假', 3)",
      [],
    );
    campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus, subject],
    );
    const klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二數學')",
      [ctx.orgId, campus, course],
    );
    for (const date of [MON, WED, THU]) {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '18:00', '19:00', $3)`,
        [ctx.orgId, date, campus],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned', $4)`,
        [ctx.orgId, klass, date, event],
      );
    }
    ctx.studentId = await one(
      "insert into students (org_id, name, grade) values ($1, '王小明', 'J2')",
      [ctx.orgId],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, $4)`,
      [ctx.orgId, klass, ctx.studentId, addDays(MON, -30)],
    );
    // 借來的 seed 管理員（`*`）在這個 org 掛分校，當財務管理員收件人（同 leave-streak.contract）
    const staff = await one(
      "insert into staff (org_id, user_id, display_name, status) values ($1, $2, '王主任', 'active')",
      [ctx.orgId, ctx.userId],
    );
    await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [staff, campus]);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    const db = await pool!.connect();
    try {
      await db.query('BEGIN');
      await db.query('SET LOCAL session_replication_role = replica');
      await db.query(
        'DELETE FROM staff_campuses WHERE staff_id IN (SELECT id FROM staff WHERE org_id = $1)',
        [ctx.orgId],
      );
      for (const table of [
        'notifications',
        'leave_streak_reviews',
        'attendance_records',
        'leave_request_sessions',
        'leave_requests',
        'enrollments',
        'students',
        'staff',
        'sessions',
        'events',
        'classes',
        'courses',
        'subjects',
        'campuses',
        'audit_logs',
      ]) {
        await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [ctx.orgId]);
      }
      await db.query('COMMIT');
    } finally {
      db.release();
    }
    await pool!.query('DELETE FROM organizations WHERE id = $1', [ctx.orgId]);
  }, 120_000);

  const askLeave = (date: string) =>
    app.request(
      '/api/me/leaves',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ studentId: ctx.studentId, startDate: date, endDate: date }),
      },
      env,
    );
  const notices = () =>
    q<{ user_id: string; kind: string; dedupe_key: string }>(
      "select user_id, kind, dedupe_key from notifications where org_id = $1 and kind = 'leave_streak'",
      [ctx.orgId],
    );

  it('分三次各請一天：前兩次不夠 3 天不發；第三次連成一段 → leave-streaks 有它、財務管理員收到一則', async () => {
    expect((await askLeave(MON)).status).toBe(201);
    expect((await askLeave(WED)).status).toBe(201);
    expect(await notices()).toEqual([]);

    expect((await askLeave(THU)).status).toBe(201);
    expect(await notices()).toEqual([
      {
        user_id: ctx.userId,
        kind: 'leave_streak',
        dedupe_key: `leave_streak:${ctx.studentId}:${MON}:${THU}`,
      },
    ]);

    // 管理端帳單頁那支看得到這一段（管理員身分直接掛路由，同 leave-streak.contract）
    const admin = new Hono();
    admin.use('/api/*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set(
        'supabase',
        createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never),
      );
      set('orgId', ctx.orgId);
      set('campusScope', null);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      await next();
    });
    admin.route('/api/leave-streaks', leaveStreaksRoute);
    const res = await admin.request(`/api/leave-streaks?studentIds=${ctx.studentId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ firstDay: string; lastDay: string }> };
    expect(body.data).toEqual([expect.objectContaining({ firstDay: MON, lastDay: THU })]);
  });
});
