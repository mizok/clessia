import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { splitSchedule } from '../lib/schedule-split';
import { checkSessionDelete, deleteSession, type DeleteBlock } from '../lib/session-delete';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * 課堂「刪除（排錯了）」＋刪掉的課不會長回來（#3481）。對真的本機 Postgres 跑。
 *
 * 班每週四 19:00，2027 年 3 月已經產生 3/4、3/11、3/18、3/25。
 * 刪除走 `lib/session-delete.ts`；「不會長回來」走產生課堂的預覽與建立（路由）、換時段重產（lib）。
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

const MARCH = { from: '2027-03-01', to: '2027-03-31' };
const THURSDAYS = ['2027-03-04', '2027-03-11', '2027-03-18', '2027-03-25'];

run('課堂刪除（排錯了），刪掉的課不會長回來（#3481）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', course: '' };

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  /** 每週四 19:00 的班，產生了 `dates` 這幾堂 */
  const klass = async (dates: readonly string[] = THURSDAYS) => {
    const id = await one(
      `insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二班' || gen_random_uuid())`,
      [ctx.orgId, fx.campus, fx.course],
    );
    const slot = await one(
      `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
       values ($1, 4, '19:00', '21:00', '2026-09-01')`,
      [id],
    );
    const sessions: string[] = [];
    for (const date of dates)
      sessions.push(
        await one(
          `insert into sessions (org_id, class_id, schedule_id, session_date, start_time, end_time, status, assignment_status)
           values ($1, $2, $3, $4, '19:00', '21:00', 'scheduled', 'unassigned')`,
          [ctx.orgId, id, slot, date],
        ),
      );
    return { id, slot, sessions };
  };
  const del = (sessionId: string) =>
    deleteSession(pool!, {
      orgId: ctx.orgId,
      sessionId,
      scope: null,
      userId: ctx.userId,
      userName: '林主任',
    });
  const blocksOf = async (sessionId: string): Promise<readonly DeleteBlock[]> =>
    (await checkSessionDelete(pool!, { orgId: ctx.orgId, sessionId, scope: null }))!.blocks;
  const generate = async (classId: string, extra: Record<string, unknown> = {}) => {
    // 時段沒有老師：要帶「沒老師也建立」，不然一堂都不會建、斷言空轉
    const res = await send('POST', `/api/classes/${classId}/sessions/generate`, {
      ...MARCH,
      includeUnassigned: true,
      ...extra,
    });
    expect(res.status).toBe(200);
    return res.body;
  };
  const preview = async (classId: string) => {
    const res = await send(
      'GET',
      `/api/classes/${classId}/sessions/preview?from=${MARCH.from}&to=${MARCH.to}`,
    );
    expect(res.status).toBe(200);
    return res.body['data'] as {
      sessionDate: string;
      canCreate: boolean;
      skipReason: string | null;
      deletedStartTime: string | null;
    }[];
  };
  const slots = async (classId: string) =>
    (
      await q<{ s: string }>(
        `select session_date::text || ' ' || to_char(start_time, 'HH24:MI') as s from sessions
          where class_id = $1 order by session_date, start_time`,
        [classId],
      )
    ).map((r) => r.s);
  const student = () =>
    one("insert into students (org_id, name, grade) values ($1, '小明', 'J2')", [ctx.orgId]);
  const enroll = async (classId: string) => {
    const studentId = await student();
    const id = await one(
      `insert into enrollments (org_id, class_id, student_id, status, effective_from, billing_mode)
       values ($1, $2, $3, 'active', '2027-01-01', 'monthly')`,
      [ctx.orgId, classId, studentId],
    );
    return { id, studentId };
  };
  const withEvent = async (sessionId: string, taken = false) => {
    const event = await one(
      `insert into events (org_id, event_type, title, campus_id, event_date, start_time, end_time, attendance_taken_at)
       select org_id, 'session', '課', $2, session_date, start_time, end_time, case when $3 then now() end
         from sessions where id = $1`,
      [sessionId, fx.campus, taken],
    );
    await q('update sessions set event_id = $2 where id = $1', [sessionId, event]);
    return event;
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3481 契約：課堂刪除')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of [
      'session_waivers',
      'invoices',
      'meal_records',
      'daily_checkins',
      'class_logs',
      'leave_requests',
      'trial_requests',
      'class_end_runs',
      'sessions',
      'events',
      'enrollments',
      'students',
      'classes',
    ])
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
  };
  beforeEach(clear);
  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of ['audit_logs', 'courses', 'subjects', 'campuses'])
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    await q('delete from organizations where id = $1', [ctx.orgId]);
  });

  it('刪掉一堂：課不見、記下這天刪過、稽核帶得出分校、排到的那天往後推', async () => {
    const c = await klass();
    await q("update classes set sessions_through = '2027-03-11' where id = $1", [c.id]);
    const event = await withEvent(c.sessions[3]!);
    expect(await del(c.sessions[3]!)).toMatchObject({ status: 'done' });

    expect(await slots(c.id)).toEqual(THURSDAYS.slice(0, 3).map((d) => `${d} 19:00`));
    expect(
      await q(
        'select session_date::text as d, to_char(start_time, $2) as t from session_skips where class_id = $1',
        [c.id, 'HH24:MI'],
      ),
    ).toEqual([{ d: '2027-03-25', t: '19:00' }]);
    expect(await q('select id from events where id = $1', [event])).toEqual([]);
    // 受限的管理員要看得到：刪之前寫，分校反查得到
    const [audit] = await q<{ campus_ids: string[]; user_name: string; resource_name: string }>(
      "select campus_ids, user_name, resource_name from audit_logs where org_id = $1 and action = 'delete_session'",
      [ctx.orgId],
    );
    expect(audit).toMatchObject({ campus_ids: [fx.campus], user_name: '林主任' });
    expect(audit!.resource_name).toContain('2027-03-25 19:00');
    const [cls] = await q<{ d: string }>(
      'select sessions_through::text as d from classes where id = $1',
      [c.id],
    );
    expect(cls!.d).toBe('2027-03-25');
  });

  it('再產生同一段：那天不排，預覽寫這天刪過幾點；勾回來才排，再產生一次不會重複', async () => {
    const c = await klass();
    await del(c.sessions[1]!);

    const day = (await preview(c.id)).find((p) => p.sessionDate === '2027-03-11')!;
    expect(day).toMatchObject({
      canCreate: false,
      skipReason: 'deleted',
      deletedStartTime: '19:00',
    });
    await generate(c.id);
    expect(await slots(c.id)).not.toContain('2027-03-11 19:00');

    await generate(c.id, { restoreDates: ['2027-03-11'] });
    expect(await slots(c.id)).toContain('2027-03-11 19:00');
    await generate(c.id, { restoreDates: ['2027-03-11'] });
    await generate(c.id);
    expect(await slots(c.id)).toEqual(THURSDAYS.map((d) => `${d} 19:00`));
  });

  it('同一天勾回來又刪一次：刪過的紀錄更新，不撞唯一', async () => {
    const c = await klass();
    await del(c.sessions[1]!);
    await generate(c.id, { restoreDates: ['2027-03-11'] });
    const [again] = await q<{ id: string }>(
      "select id from sessions where class_id = $1 and session_date = '2027-03-11'",
      [c.id],
    );
    // 第二次刪的那堂改過時間：紀錄要更新成這次的（不是 do nothing 留著第一次的）
    await q("update sessions set start_time = '18:30', end_time = '20:30' where id = $1", [
      again!.id,
    ]);
    expect(await del(again!.id)).toMatchObject({ status: 'done' });
    expect(
      await q('select to_char(start_time, $2) as t from session_skips where class_id = $1', [
        c.id,
        'HH24:MI',
      ]),
    ).toEqual([{ t: '18:30' }]);
  });

  it('直接改了固定時段的時間：刪過的那天照樣不排（只比對日期）', async () => {
    const c = await klass();
    await del(c.sessions[1]!);
    await q("update schedules set start_time = '18:30', end_time = '20:30' where id = $1", [
      c.slot,
    ]);
    await generate(c.id);
    expect((await slots(c.id)).filter((s) => s.startsWith('2027-03-11'))).toEqual([]);
  });

  it('從某日起改時段（星期沒變）：刪過的那天不重排', async () => {
    const c = await klass();
    await del(c.sessions[2]!);
    const out = await splitSchedule(pool!, {
      orgId: ctx.orgId,
      classId: c.id,
      scheduleId: c.slot,
      scope: null,
      fromDate: '2027-03-08',
      weekday: 4,
      startTime: '18:30',
      endTime: '20:30',
      teacherId: null,
      classroomId: null,
      createdBy: null,
      excludeDates: [],
      dryRun: false,
    });
    expect(out.status).toBe('done');
    expect(await slots(c.id)).toEqual(['2027-03-04 19:00', '2027-03-11 18:30', '2027-03-25 18:30']);
  });

  it('開過帳也能刪：寫開帳幾位，帳單金額不變', async () => {
    const c = await klass();
    const e = await enroll(c.id);
    const invoice = await one(
      'insert into invoices (org_id, student_id, campus_id, issued_at) values ($1, $2, $3, now())',
      [ctx.orgId, e.studentId, fx.campus],
    );
    await q(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month)
       values ($1, 'tuition', $2, 4000, '2027-03-01')`,
      [invoice, e.id],
    );
    const check = await checkSessionDelete(pool!, {
      orgId: ctx.orgId,
      sessionId: c.sessions[1]!,
      scope: null,
    });
    expect(check).toMatchObject({ blocks: [], billedCount: 1 });
    expect(await del(c.sessions[1]!)).toMatchObject({ status: 'done' });
    const [total] = await q<{ n: number }>(
      'select sum(amount)::int as n from invoice_items where invoice_id = $1',
      [invoice],
    );
    expect(total!.n).toBe(4000);
  });

  it('那天有訂餐的列出來，不擋', async () => {
    const c = await klass();
    const e = await enroll(c.id);
    await q(
      `insert into meal_records (org_id, student_id, meal_date, ordered, campus_id)
       values ($1, $2, '2027-03-11', true, $3)`,
      [ctx.orgId, e.studentId, fx.campus],
    );
    const check = await checkSessionDelete(pool!, {
      orgId: ctx.orgId,
      sessionId: c.sessions[1]!,
      scope: null,
    });
    expect(check).toMatchObject({
      blocks: [],
      mealStudents: [{ studentId: e.studentId, name: '小明' }],
    });
  });

  it('停課的不看時間：已經過了時間的停課課堂可以刪', async () => {
    const c = await klass(['2026-12-03']);
    await q("update sessions set status = 'cancelled' where id = $1", [c.sessions[0]]);
    expect(await blocksOf(c.sessions[0]!)).toEqual([]);
    expect(await del(c.sessions[0]!)).toMatchObject({ status: 'done' });
  });

  describe('擋下來的（每種一則）', () => {
    it('已經開始上課（老師忘了點名）', async () => {
      const c = await klass(['2026-12-03']);
      expect(await blocksOf(c.sessions[0]!)).toEqual(['started']);
      expect(await del(c.sessions[0]!)).toEqual({ status: 'blocked', blocks: ['started'] });
      expect(await slots(c.id)).toHaveLength(1);
    });

    it('點過名但沒有出勤列；狀態已完成', async () => {
      const c = await klass();
      await withEvent(c.sessions[0]!, true);
      expect(await blocksOf(c.sessions[0]!)).toEqual(['taken']);
      await q("update sessions set status = 'completed' where id = $1", [c.sessions[1]]);
      expect(await blocksOf(c.sessions[1]!)).toEqual(['taken']);
    });

    it('有出勤列；整天假寫成的出勤列寫「有人請假」不寫有人到班', async () => {
      const c = await klass();
      const e = await enroll(c.id);
      const a = await withEvent(c.sessions[0]!);
      await q(
        "insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'present')",
        [ctx.orgId, a, e.studentId],
      );
      expect(await blocksOf(c.sessions[0]!)).toEqual(['attendance']);
      const b = await withEvent(c.sessions[1]!);
      await q(
        "insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'on_leave')",
        [ctx.orgId, b, e.studentId],
      );
      expect(await blocksOf(c.sessions[1]!)).toEqual(['leave']);
    });

    it('請假單勾到那堂', async () => {
      const c = await klass();
      const e = await enroll(c.id);
      const leave = await one(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
         values ($1, $2, '2027-03-04', '2027-03-04', $3, 'admin')`,
        [ctx.orgId, e.studentId, ctx.userId],
      );
      await q(
        'insert into leave_request_sessions (leave_request_id, session_id, org_id) values ($1, $2, $3)',
        [leave, c.sessions[0], ctx.orgId],
      );
      expect(await blocksOf(c.sessions[0]!)).toEqual(['leave']);
    });

    it('那天這班有人刷卡', async () => {
      const c = await klass();
      const e = await enroll(c.id);
      await q(
        `insert into daily_checkins (org_id, campus_id, student_id, checkin_date, checked_in_at, source)
         values ($1, $2, $3, '2027-03-04', now(), 'scan')`,
        [ctx.orgId, fx.campus, e.studentId],
      );
      expect(await blocksOf(c.sessions[0]!)).toEqual(['checkin']);
    });

    it('還沒算成出勤的刷卡（勾掉的那堂）也擋，不管是不是這班的學生', async () => {
      const c = await klass();
      const outsider = await student();
      await q(
        `insert into daily_checkins (org_id, campus_id, student_id, checkin_date, checked_in_at, source, unticked_session_ids)
         values ($1, $2, $3, '2027-03-04', now(), 'scan', array[$4::uuid])`,
        [ctx.orgId, fx.campus, outsider, c.sessions[0]],
      );
      expect(await blocksOf(c.sessions[0]!)).toEqual(['checkin']);
    });

    it('那天只有別班的學生刷卡：不擋', async () => {
      const c = await klass();
      const other = await klass();
      const e = await enroll(other.id);
      await q(
        `insert into daily_checkins (org_id, campus_id, student_id, checkin_date, checked_in_at, source)
         values ($1, $2, $3, '2027-03-04', now(), 'scan')`,
        [ctx.orgId, fx.campus, e.studentId],
      );
      expect(await blocksOf(c.sessions[0]!)).toEqual([]);
      expect(await blocksOf(other.sessions[0]!)).toEqual(['checkin']);
    });

    it('有人排了這堂試聽', async () => {
      const c = await klass();
      const studentId = await student();
      const trial = await one(
        `insert into trial_requests (org_id, student_id, course_id, requested_by, class_id)
         values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, studentId, fx.course, ctx.userId, c.id],
      );
      await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
        trial,
        c.sessions[0],
      ]);
      expect(await blocksOf(c.sessions[0]!)).toEqual(['trial']);
    });

    it('補課連結：補別堂、被別堂補', async () => {
      const c = await klass();
      await q('update sessions set makeup_for_session_id = $2 where id = $1', [
        c.sessions[1],
        c.sessions[0],
      ]);
      expect(await blocksOf(c.sessions[0]!)).toContain('makeup');
      expect(await blocksOf(c.sessions[1]!)).toContain('makeup');
    });

    it('有不收紀錄', async () => {
      const c = await klass();
      const e = await enroll(c.id);
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount)
         values ($1, $2, $3, 'class_cancel', 0)`,
        [ctx.orgId, e.id, c.sessions[0]],
      );
      expect(await blocksOf(c.sessions[0]!)).toEqual(['waiver']);
    });

    it('復課過（任何課務異動都擋）；現在是停課的不因以前加開而擋', async () => {
      const c = await klass();
      await q(
        `insert into schedule_changes (org_id, session_id, change_type) values ($1, $2, 'uncancel')`,
        [ctx.orgId, c.sessions[0]],
      );
      expect(await blocksOf(c.sessions[0]!)).toEqual(['notified']);
      await q(
        `insert into schedule_changes (org_id, session_id, change_type) values ($1, $2, 'creation'), ($1, $2, 'cancellation')`,
        [ctx.orgId, c.sessions[1]],
      );
      await q("update sessions set status = 'cancelled' where id = $1", [c.sessions[1]]);
      expect(await blocksOf(c.sessions[1]!)).toEqual([]);
      expect(await del(c.sessions[1]!)).toMatchObject({ status: 'done' });
    });

    it('收班時取消的', async () => {
      const c = await klass();
      const run = await one(
        `insert into class_end_runs (org_id, class_id, end_date) values ($1, $2, '2027-03-10')`,
        [ctx.orgId, c.id],
      );
      await q("update sessions set status = 'cancelled', class_end_run_id = $2 where id = $1", [
        c.sessions[2],
        run,
      ]);
      expect(await blocksOf(c.sessions[2]!)).toEqual(['class_end']);
    });

    it('老師寫過那天的教學紀錄', async () => {
      const c = await klass();
      await q(
        `insert into class_logs (org_id, class_id, log_date, teaching_record) values ($1, $2, '2027-03-04', '第一課')`,
        [ctx.orgId, c.id],
      );
      expect(await blocksOf(c.sessions[0]!)).toEqual(['class_log']);
    });
  });

  // scope-contract: GET /api/sessions/:id/delete-check
  // scope-contract: DELETE /api/sessions/:id
  it('路由：先看能不能刪、刪掉；擋的回 409 帶原因；別校看不到也刪不了', async () => {
    const c = await klass();
    await withEvent(c.sessions[0]!, true);

    const ok = await send('GET', `/api/sessions/${c.sessions[1]}/delete-check`);
    expect(ok).toMatchObject({
      status: 200,
      body: { blocks: [], billedCount: 0, mealStudents: [], undecided: 0, startTime: '19:00' },
    });
    const blocked = await send('DELETE', `/api/sessions/${c.sessions[0]}`);
    expect(blocked).toMatchObject({
      status: 409,
      body: { code: 'DELETE_BLOCKED', blocks: ['taken'] },
    });

    const other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
    ctx.campusScope = [other];
    try {
      expect((await send('GET', `/api/sessions/${c.sessions[1]}/delete-check`)).status).toBe(403);
      expect((await send('DELETE', `/api/sessions/${c.sessions[1]}`)).status).toBe(403);
      expect(await slots(c.id)).toHaveLength(4);
    } finally {
      ctx.campusScope = null;
      await q('delete from campuses where id = $1', [other]);
    }

    expect(await send('DELETE', `/api/sessions/${c.sessions[1]}`)).toMatchObject({
      status: 200,
      body: { success: true },
    });
    expect(await slots(c.id)).not.toContain('2027-03-11 19:00');
    expect((await send('DELETE', `/api/sessions/${c.sessions[1]}`)).status).toBe(404);
  });
});
