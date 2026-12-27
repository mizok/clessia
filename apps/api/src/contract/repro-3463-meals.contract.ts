import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { applyClassEnd } from '../lib/class-end';
import { withTx } from '../lib/pg-tx';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **停用課程（#3463）**，對真的本機 PostgREST＋Postgres 跑：
 * - 班也一起停用：只收開班中的班，跟批次停用同一段；一班失敗課程也不停
 * - 只是不再開新班：沒有結束日的班要填；填了就走提前結束，每班各自的日期
 * - 停用之後：現有的班照常排課到結束日；不能清空結束日、不能恢復開班、不能開新班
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
  campusScope: null as string[] | null,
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

/** 台北的今天加 n 天 */
const plus = (n: number) => {
  const d = new Date(Date.now() + 8 * 3600_000 + n * 86400_000);
  return d.toISOString().slice(0, 10);
};
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

interface Preview {
  classes: Array<{ classId: string; endDate: string; sessionCount: number; endingCount: number }>;
  meals: Array<{ name: string; count: number }>;
  openClasses: Array<{
    classId: string;
    className: string;
    endDate: string | null;
    suggestedEndDate: string | null;
  }>;
}

run('停用課程（#3463）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', other: '', subject: '' };

  const course = (name: string, campus = fx.campus) =>
    one('insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)', [
      ctx.orgId,
      campus,
      name,
      fx.subject,
    ]);
  const klass = async (courseId: string, name: string, endDate: string | null, id?: string) => {
    const classId = id ?? crypto.randomUUID();
    await q(
      'insert into classes (id, org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, $4, $5, $6)',
      [classId, ctx.orgId, fx.campus, courseId, name, endDate],
    );
    return classId;
  };
  const student = (name: string) =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [ctx.orgId, name]);
  const addSession = (cls: string, date: string, status = 'scheduled') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '18:00', '19:00', $4, 'unassigned')`,
      [ctx.orgId, cls, date, status],
    );
  const enroll = (cls: string, kid: string, until: string | null = null) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, effective_to)
       values ($1, $2, $3, 'active', 'monthly', 3000, $4, $5)`,
      [ctx.orgId, cls, kid, plus(-60), until],
    );
  const meal = (kid: string, date: string) =>
    one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80)`,
      [ctx.orgId, kid, date],
    );
  const ordered = async (id: string) =>
    (await q<{ ordered: boolean }>('select ordered from meal_records where id = $1', [id]))[0]!
      .ordered;
  const isActive = async (table: 'courses' | 'classes', id: string) =>
    (await q<{ is_active: boolean }>(`select is_active from ${table} where id = $1`, [id]))[0]!
      .is_active;
  const endOf = async (id: string) =>
    (
      await q<{ d: string | null }>('select end_date::text as d from classes where id = $1', [id])
    )[0]!.d;
  const send = (method: string, path: string, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
  const preview = async (id: string, body: unknown) => {
    const res = await send('POST', `/api/courses/${id}/deactivate-preview`, body);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Preview }).data;
  };
  const deactivate = (id: string, body: unknown) =>
    send('POST', `/api/courses/${id}/deactivate`, body);
  const code = async (res: Response) => ((await res.json()) as { code: string }).code;

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3463 契約：停用課程')", []);
    fx.subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [ctx.orgId]);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
    await q(`create or replace function contract_3463_fail() returns trigger language plpgsql as $$
      begin raise exception 'contract 3463 boom'; end $$`);
    await q(`create trigger contract_3463_cls before update on classes for each row
      when (old.org_id = '${ctx.orgId}' and old.name = '會失敗的班') execute function contract_3463_fail()`);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    await q('drop trigger if exists contract_3463_cls on classes');
    await q('drop function if exists contract_3463_fail()');
    if (!ctx.orgId) return;
    await q('delete from schedules where class_id in (select id from classes where org_id = $1)', [
      ctx.orgId,
    ]);
    await q(
      'delete from trial_sessions where session_id in (select id from sessions where org_id = $1)',
      [ctx.orgId],
    );
    for (const t of [
      'trial_requests',
      'notifications',
      'meal_records',
      'schedule_changes',
      'sessions',
      'enrollment_end_snapshots',
      'class_end_runs',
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
  }, 120_000);

  it.each([true, false])(
    '重現：兩班結束日不同，學生中間沒課那天的餐也取消、還有課那天的留著（先後 %s）',
    async (first) => {
      const c = await course(`跨班的課 ${first}`);
      const ids = [crypto.randomUUID(), crypto.randomUUID()].sort();
      const [early, late] = first ? ids : [...ids].reverse();
      await klass(c, '早結束', null, early);
      await klass(c, '晚結束', null, late);
      const kid = await student('丙');
      await enroll(early!, kid);
      await enroll(late!, kid);
      // 早結束那班本來就只到 3 天後：輪到那班時他不在名單上，之後的餐要由晚結束那班收
      const leaver = await student('丁');
      await enroll(early!, leaver, plus(3));
      await enroll(late!, leaver);
      await addSession(early!, plus(15));
      await addSession(late!, plus(18));
      await addSession(late!, plus(35));
      const gone = await meal(kid, plus(15));
      const stays = await meal(kid, plus(18));
      const after = await meal(kid, plus(35));
      const leaverAfter = await meal(leaver, plus(35));
      // 只報早結束那班、25 天後去晚結束那班試聽：那堂還會上，那天的餐留著
      const trying = await student('戊');
      await enroll(early!, trying);
      const trialMeal = await meal(trying, plus(25));
      const trial = await one(
        `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
         values ($1, $2, $3, 'scheduled', $4)`,
        [ctx.orgId, trying, c, ctx.userId],
      );
      await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
        trial,
        await addSession(late!, plus(25)),
      ]);
      const items = [
        { classId: early!, endDate: plus(10) },
        { classId: late!, endDate: plus(30) },
      ];
      if (!first) items.reverse();
      const ids2 = items.map((x) => x.classId);
      await withTx(pool!, async (db) => {
        for (const [i, item] of items.entries()) {
          await applyClassEnd(db, {
            ...item,
            orgId: ctx.orgId,
            today: plus(0),
            now: '00:00:00',
            deactivate: false,
            batch: { ids: ids2, later: ids2.slice(i + 1) },
            userId: ctx.userId,
            reason: '重現',
            batchId: crypto.randomUUID(),
            actorName: null,
          });
        }
      });
      expect({
        gone: await ordered(gone),
        stays: await ordered(stays),
        trialMeal: await ordered(trialMeal),
        after: await ordered(after),
        leaverAfter: await ordered(leaverAfter),
      }).toEqual({ gone: false, stays: true, trialMeal: true, after: false, leaverAfter: false });
    },
  );
});
