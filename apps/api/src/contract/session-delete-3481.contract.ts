import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { changeBilling } from '../lib/change-billing';
import { previewClassEnd } from '../lib/class-end';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { splitSchedule } from '../lib/schedule-split';
import { overpaidQueue } from '../lib/overpaid-queue';
import { withTx } from '../lib/pg-tx';
import { revokeRefundInTx } from '../lib/refund-revoke';
import { checkSessionDelete, deleteSession, type DeleteBlock } from '../lib/session-delete';
import type { FixDecision } from '../lib/session-delete-fix';
import { createServiceClientFromEnv } from '../lib/supabase';
import { voidInvoice } from '../lib/void-invoice';
import { planSettlement } from '../lib/withdraw-settlement';
import { BORROW_SEED_ADMIN, SEED_ORG_ID } from '../test-utils/seed-borrow';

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

const ctx = {
  orgId: '',
  userId: '',
  campusScope: null as string[] | null,
  /** null＝全部權限 */
  permissions: null as string[] | null,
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
      set('permissions', ctx.permissions ?? [...PERMISSIONS]);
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
  const NOTHING: FixDecision = { rows: [], meals: [] };
  const del = (sessionId: string, decision: FixDecision = NOTHING) =>
    deleteSession(pool!, {
      orgId: ctx.orgId,
      sessionId,
      scope: null,
      userId: ctx.userId,
      userName: '林主任',
      today: '2026-12-30',
      decision,
    });
  const check = async (sessionId: string) =>
    (await checkSessionDelete(pool!, { orgId: ctx.orgId, sessionId, scope: null }))!;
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
      'notifications',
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
      'fee_templates',
      'parents',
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

  it('照天數折算的機構：開過帳也不列少收，帳單金額不變', async () => {
    const c = await klass();
    const e = await enroll(c.id);
    const invoice = await one(
      'insert into invoices (org_id, student_id, campus_id, issued_at) values ($1, $2, $3, now())',
      [ctx.orgId, e.studentId, fx.campus],
    );
    await q(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month, billed_sessions)
       values ($1, 'tuition', $2, 4000, '2027-03-01', 4)`,
      [invoice, e.id],
    );
    expect(await check(c.sessions[1]!)).toMatchObject({ blocks: [], fix: { rows: [] } });
    expect(await del(c.sessions[1]!)).toMatchObject({ status: 'done' });
    const [total] = await q<{ n: number }>(
      'select sum(amount)::int as n from invoice_items where invoice_id = $1',
      [invoice],
    );
    expect(total!.n).toBe(4000);
  });

  it('那天有訂餐、沒有別的課的列出來，不擋；課務可以取消還沒開帳的餐，那天有別的課的不列', async () => {
    const c = await klass();
    const e = await enroll(c.id);
    const busy = await enroll(c.id);
    const other = await klass(['2027-03-11']);
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, effective_from, billing_mode)
       values ($1, $2, $3, 'active', '2027-01-01', 'monthly')`,
      [ctx.orgId, other.id, busy.studentId],
    );
    for (const st of [e.studentId, busy.studentId])
      await q(
        `insert into meal_records (org_id, student_id, meal_date, ordered, campus_id, unit_price)
         values ($1, $2, '2027-03-11', true, $3, 80)`,
        [ctx.orgId, st, fx.campus],
      );
    expect((await check(c.sessions[1]!)).fix.meals).toEqual([
      { studentId: e.studentId, name: '小明', invoiced: false, price: 80, invoiceId: null },
    ]);
    // 沒選完（漏了那位）＝名單對不上
    expect(await del(c.sessions[1]!, NOTHING)).toMatchObject({
      status: 'rejected',
      problem: { code: 'STALE' },
    });
    expect(
      await del(c.sessions[1]!, { rows: [], meals: [{ studentId: e.studentId, cancel: true }] }),
    ).toMatchObject({ status: 'done' });
    expect(
      await q<{ ordered: boolean }>(
        'select ordered from meal_records where student_id = $1 order by ordered',
        [e.studentId],
      ),
    ).toEqual([{ ordered: false }]);
    expect(
      await q('select 1 from meal_records where student_id = $1 and ordered', [busy.studentId]),
    ).toHaveLength(1);
  });

  it('餐記在別的分校：刪這班的課不動、不列，那天別處有沒有課都一樣（#3764 便當只由訂的那校決定）', async () => {
    const c = await klass();
    const e = await enroll(c.id);
    const elsewhere = await one("insert into campuses (org_id, name) values ($1, '別校')", [
      ctx.orgId,
    ]);
    await q(
      `insert into meal_records (org_id, student_id, meal_date, ordered, campus_id, unit_price)
       values ($1, $2, '2027-03-11', true, $3, 80)`,
      [ctx.orgId, e.studentId, elsewhere],
    );
    expect((await check(c.sessions[1]!)).fix.meals).toEqual([]);
    expect(await del(c.sessions[1]!, NOTHING)).toMatchObject({ status: 'done' });
    expect(
      await q('select 1 from meal_records where student_id = $1 and ordered', [e.studentId]),
    ).toHaveLength(1);
  });

  it('停課的不看時間：已經過了時間的停課課堂可以刪', async () => {
    const c = await klass(['2026-12-03']);
    await q("update sessions set status = 'cancelled' where id = $1", [c.sessions[0]]);
    expect(await blocksOf(c.sessions[0]!)).toEqual([]);
    expect(await del(c.sessions[0]!)).toMatchObject({ status: 'done' });
  });

  it('刪過去的停課：那天已經吃過的餐不列（reviewer3 二讀 3）', async () => {
    const c = await klass(['2026-12-03']);
    await q("update sessions set status = 'cancelled' where id = $1", [c.sessions[0]]);
    const e = await enroll(c.id);
    // 免收生：停課名單不列（不然被 undecided 擋、餐單本來就空，這則就空轉）
    await q(
      "update enrollments set effective_from = '2026-11-01', agreed_amount = 0 where id = $1",
      [e.id],
    );
    await q(
      `insert into meal_records (org_id, student_id, meal_date, ordered, campus_id, unit_price)
       values ($1, $2, '2026-12-03', true, $3, 80)`,
      [ctx.orgId, e.studentId, fx.campus],
    );
    const past = await check(c.sessions[0]!);
    expect(past.blocks).toEqual([]);
    expect(past.fix.meals).toEqual([]);
  });

  it('那天別班是補課、名單沒有他：不算有課，餐要列（共用 hasOtherClassSql，reviewer3 二讀 4）', async () => {
    const c = await klass(['2027-03-11']);
    const e = await enroll(c.id);
    const makeup = await klass(['2027-03-11']);
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, effective_from, billing_mode)
       values ($1, $2, $3, 'active', '2027-01-01', 'monthly')`,
      [ctx.orgId, makeup.id, e.studentId],
    );
    const someoneElse = await student();
    await q('update sessions set attendee_ids = array[$2::uuid] where id = $1', [
      makeup.sessions[0],
      someoneElse,
    ]);
    await q(
      `insert into meal_records (org_id, student_id, meal_date, ordered, campus_id, unit_price)
       values ($1, $2, '2027-03-11', true, $3, 80)`,
      [ctx.orgId, e.studentId, fx.campus],
    );
    expect((await check(c.sessions[0]!)).fix.meals).toEqual([
      expect.objectContaining({ studentId: e.studentId }),
    ]);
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

  describe('課表更正：照堂數折算的當場少收、通知家長（擁有者 12-30 定案）', () => {
    /** 3 月排了 9 堂（不只週四：分母要是 9），3/17 才加入的人上 3/18、3/23、3/25、3/30 四堂 */
    const NINE = [
      '2027-03-02',
      '2027-03-04',
      '2027-03-09',
      '2027-03-11',
      '2027-03-16',
      '2027-03-18',
      '2027-03-23',
      '2027-03-25',
      '2027-03-30',
    ];
    const at = (c: { sessions: string[] }, date: string) => c.sessions[NINE.indexOf(date)]!;
    const users = { parent: '', kid: '' };

    beforeAll(async () => {
      const seeded = await q<{ user_id: string }>(
        'select user_id from parents where org_id = $1 and user_id is not null order by user_id limit 2',
        [SEED_ORG_ID],
      );
      users.parent = seeded[0]!.user_id;
      users.kid = seeded[1]!.user_id;
    });
    beforeEach(() =>
      q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]),
    );
    afterAll(() =>
      q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]),
    );

    /** 月中加入、月費 3,000、3 月學費 1,333 開好（paid＝已繳多少）；家長與學生本人都有帳號 */
    const midway = async (
      opts: {
        paid?: number;
        status?: string;
        from?: string;
        amount?: number;
        agreed?: number;
        /** 開帳當時：他要上幾堂、總堂數 */
        billed?: [number, number];
      } = {},
    ) => {
      const c = await klass(NINE);
      const studentId = await one(
        "insert into students (org_id, name, grade, user_id) values ($1, '陳小華', 'J2', $2)",
        [ctx.orgId, users.kid],
      );
      const parent = await one(
        "insert into parents (org_id, user_id, name, status) values ($1, $2, '陳媽媽', 'active')",
        [ctx.orgId, users.parent],
      );
      await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
        parent,
        studentId,
      ]);
      const enrollment = await one(
        `insert into enrollments (org_id, class_id, student_id, status, effective_from, billing_mode, agreed_amount)
         values ($1, $2, $3, $4, $5, 'monthly', $6)`,
        [
          ctx.orgId,
          c.id,
          studentId,
          opts.status ?? 'active',
          opts.from ?? '2027-03-17',
          opts.agreed ?? 3000,
        ],
      );
      const invoice = await one(
        'insert into invoices (org_id, student_id, campus_id, issued_at) values ($1, $2, $3, now())',
        [ctx.orgId, studentId, fx.campus],
      );
      await q(
        `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month, billed_sessions, billed_total_sessions)
         values ($1, 'tuition', $2, $3, '2027-03-01', $4, $5)`,
        [invoice, enrollment, opts.amount ?? 1333, ...(opts.billed ?? [4, 9])],
      );
      if (opts.paid)
        await q(
          `insert into payment_records (org_id, invoice_id, amount, method, paid_at, kind)
           values ($1, $2, $3, 'cash', now(), 'payment')`,
          [ctx.orgId, invoice, opts.paid],
        );
      return { ...c, studentId, enrollment, invoice };
    };
    const total = async (invoice: string) =>
      (
        await q<{ n: number }>(
          'select coalesce(sum(amount), 0)::int as n from invoice_items where invoice_id = $1',
          [invoice],
        )
      )[0]!.n;
    const take = async (sessionId: string, amount?: number) => {
      const row = (await check(sessionId)).fix.rows[0]!;
      return del(sessionId, {
        rows: [
          {
            enrollmentId: row.enrollmentId,
            amount: amount ?? row.suggested,
            expected: row.expected,
          },
        ],
        meals: [],
      });
    };
    const notices = async (role: string) =>
      (
        await q<{ body: string; title: string }>(
          `select payload->>'body' as body, payload->>'title' as title from notifications
            where org_id = $1 and role = $2 and kind = 'schedule_change' order by created_at`,
          [ctx.orgId, role],
        )
      ).map((n) => n);

    it('同月連刪兩堂：1,333 → 1,125 少 208，再刪接著算 1,125 → 857 少 268；不寫 session_waivers', async () => {
      const m = await midway();
      expect((await check(at(m, '2027-03-23'))).fix.rows).toEqual([
        expect.objectContaining({
          enrollmentId: m.enrollment,
          studentName: '陳小華',
          invoiceId: m.invoice,
          term: false,
          // 3/17 才加入、3 月在那之前已經有課：中途加入（擁有者 01-01）
          reason: { kind: 'joined' },
          before: 1333,
          after: 1125,
          suggested: 208,
          left: 1333,
          expected: { total: 1333, netPaid: 0 },
        }),
      ]);
      // 「其他同學的學費不用改」〔為什麼？〕照這兩個寫（擁有者 01-01）
      expect((await check(at(m, '2027-03-23'))).fix).toMatchObject({
        basis: 'sessions',
        billing: 'monthly',
      });
      expect(await take(at(m, '2027-03-23'))).toMatchObject({ status: 'done' });
      expect((await check(at(m, '2027-03-25'))).fix.rows[0]).toMatchObject({
        before: 1125,
        after: 857,
        suggested: 268,
      });
      expect(await take(at(m, '2027-03-25'))).toMatchObject({ status: 'done' });
      expect(await total(m.invoice)).toBe(857);
      const items = await q<{ note: string; amount: number; waiver_role: string | null }>(
        `select note, amount::int as amount, waiver_role::text as waiver_role from invoice_items
          where invoice_id = $1 and type = 'adjustment' order by amount`,
        [m.invoice],
      );
      expect(items).toEqual([
        { note: '課表更正：3/25 多排的課已刪除，少收 268 元', amount: -268, waiver_role: null },
        { note: '課表更正：3/23 多排的課已刪除，少收 208 元', amount: -208, waiver_role: null },
      ]);
      expect(
        await q(
          "select 1 from refund_actions where invoice_id = $1 and reason = 'schedule_fix' and payment_id is null and amount = 0",
          [m.invoice],
        ),
      ).toHaveLength(2);
      expect(await q('select 1 from session_waivers where org_id = $1', [ctx.orgId])).toEqual([]);
      // 稽核兩個數字都留（建議、實際）
      const [audit] = await q<{ details: { lowered: unknown[]; notified: number } }>(
        "select details from audit_logs where org_id = $1 and action = 'delete_session' and resource_id = $2",
        [ctx.orgId, at(m, '2027-03-23')],
      );
      expect(audit!.details.lowered).toEqual([
        expect.objectContaining({ enrollment_id: m.enrollment, suggested: 208, amount: 208 }),
      ]);
    });

    it('通知：家長那則寫少收、繳清的寫會退給您；學生本人那則只有課表更正、沒有金額', async () => {
      const m = await midway({ paid: 1333 });
      expect(await take(at(m, '2027-03-23'), 300)).toMatchObject({ status: 'done' });
      const head =
        '3/23（二）沒有課。之前課表多排了這一堂，已經更正，其他課照常。造成不便，不好意思。';
      const [parent] = await notices('parent');
      expect(parent!.title).toMatch(/課表更正$/);
      expect(parent!.body).toMatch(/^陳小華 國二班.* 3\/23（二）沒有課。/);
      expect(parent!.body.endsWith(`${head}這個月學費少收 300 元。已繳的會退給您。`)).toBe(true);
      const [kid] = await notices('student');
      expect(kid!.body.endsWith(head)).toBe(true);
      expect(kid!.body).not.toMatch(/元/);
      // 待退清單那列標課表更正
      const queue = await overpaidQueue(pool!, { orgId: ctx.orgId, campusIds: null });
      expect(queue.find((r) => r.invoiceId === m.invoice)).toMatchObject({
        overpaid: 300,
        fromScheduleFix: true,
      });
    });

    it('只繳一部分、更正後還有欠的：通知不寫會退給您', async () => {
      const m = await midway({ paid: 500 });
      await take(at(m, '2027-03-23'));
      const [parent] = await notices('parent');
      expect(parent!.body).toContain('這個月學費少收 208 元。');
      expect(parent!.body).not.toContain('已繳的會退給您');
    });

    it('停課了、停課名單上還有人沒決定退不退：擋（undecided）；決定過的另由 waiver 擋', async () => {
      const m = await midway({ from: '2027-01-01', amount: 3000, billed: [9, 9] });
      await q("update sessions set status = 'cancelled' where id = $1", [at(m, '2027-03-02')]);
      // 整月的停課沒補會進停課名單（undecided 擋）：先決定照收，才看得到「不發通知」
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, keep_reason, decided_at)
         values ($1, $2, $3, 'class_cancel', 0, '家長同意', now())`,
        [ctx.orgId, m.enrollment, at(m, '2027-03-02')],
      );
      expect((await check(at(m, '2027-03-02'))).blocks).toEqual(['waiver']);
      await q('delete from session_waivers where org_id = $1', [ctx.orgId]);
      expect((await check(at(m, '2027-03-02'))).blocks).toEqual(['undecided']);
    });

    it('已開帳的餐：取消、餐費明細跟著減，通知寫餐費少收', async () => {
      const m = await midway({ from: '2027-01-01', amount: 3000, billed: [9, 9] });
      const mealItem = await one(
        `insert into invoice_items (invoice_id, type, amount, note) values ($1, 'meal', 80, '餐費')`,
        [m.invoice],
      );
      await q(
        `insert into meal_records (org_id, student_id, meal_date, ordered, campus_id, unit_price, invoice_item_id)
         values ($1, $2, '2027-03-23', true, $3, 80, $4)`,
        [ctx.orgId, m.studentId, fx.campus, mealItem],
      );
      const c = await check(at(m, '2027-03-23'));
      expect(c.fix).toMatchObject({
        rows: [],
        meals: [{ studentId: m.studentId, invoiced: true, price: 80, invoiceId: m.invoice }],
      });
      const cancel = { rows: [], meals: [{ studentId: m.studentId, cancel: true }] };
      expect(await del(at(m, '2027-03-23'), cancel)).toMatchObject({ status: 'done' });
      expect(await total(m.invoice)).toBe(3000);
      const [parent] = await notices('parent');
      expect(parent!.body).toContain('那天的訂餐已取消，餐費少收 80 元。');
      // 只有餐的帳單也記一筆課表更正（待退清單才標得出來）
      expect(
        await q<{ meals: unknown[] }>(
          "select meals from refund_actions where invoice_id = $1 and reason = 'schedule_fix'",
          [m.invoice],
        ),
      ).toEqual([
        { meals: [expect.objectContaining({ itemId: mealItem, price: 80, date: '2027-03-23' })] },
      ]);
    });

    it('視窗開著時有人收款：應收已繳對不上，整筆不動', async () => {
      const m = await midway();
      const row = (await check(at(m, '2027-03-23'))).fix.rows[0]!;
      await q(
        `insert into payment_records (org_id, invoice_id, amount, method, paid_at, kind)
         values ($1, $2, 100, 'cash', now(), 'payment')`,
        [ctx.orgId, m.invoice],
      );
      expect(
        await del(at(m, '2027-03-23'), {
          rows: [{ enrollmentId: m.enrollment, amount: 208, expected: row.expected }],
          meals: [],
        }),
      ).toEqual({ status: 'rejected', problem: { code: 'STALE' } });
      expect(await slots(m.id)).toHaveLength(9);
    });

    it('〔改〕的金額只能改多：比系統算的少（207）、超過這班剩的學費都不收', async () => {
      const m = await midway();
      expect(await take(at(m, '2027-03-23'), 207)).toMatchObject({
        status: 'rejected',
        problem: { code: 'AMOUNT', min: 208, left: 1333 },
      });
      expect(await total(m.invoice)).toBe(1333);
      expect(await take(at(m, '2027-03-23'), 1334)).toMatchObject({
        status: 'rejected',
        problem: { code: 'AMOUNT' },
      });
    });

    it('少收剛好付清：待繳費的報名轉正式', async () => {
      const m = await midway({ paid: 1125, status: 'pending_payment' });
      await take(at(m, '2027-03-23'));
      expect(
        await q('select status::text as s from enrollments where id = $1', [m.enrollment]),
      ).toEqual([{ s: 'active' }]);
    });

    it('課表更正的少收不能撤回（擁有者 12-30）：擋，帳單不變', async () => {
      const m = await midway();
      await take(at(m, '2027-03-23'));
      const [action] = await q<{ id: string }>(
        "select id from refund_actions where invoice_id = $1 and reason = 'schedule_fix'",
        [m.invoice],
      );
      const out = await withTx(pool!, (db) =>
        revokeRefundInTx(db, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          invoiceId: m.invoice,
          actionId: action!.id,
          moneyReturned: false,
          note: '選錯',
          today: '2026-12-30',
        }),
      );
      expect(out).toEqual({ status: 'blocked', block: 'schedule-fix' });
      expect(await total(m.invoice)).toBe(1125);
    });

    const suggestedAt = async (sessionId: string) =>
      (await check(sessionId)).fix.rows.map((r) => r.suggested);

    it('刪 → 加回來 → 再刪同一堂：第二次不再少收', async () => {
      const m = await midway();
      await take(at(m, '2027-03-23'));
      const back = await one(
        `insert into sessions (org_id, class_id, schedule_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '2027-03-23', '19:00', '21:00', 'scheduled', 'unassigned')`,
        [ctx.orgId, m.id, m.slot],
      );
      expect(await suggestedAt(back)).toEqual([]);
    });

    it('上一次財務改多（208 改 300）再刪下一堂：476 − 300 ＝ 176', async () => {
      const m = await midway();
      await take(at(m, '2027-03-23'), 300);
      expect((await check(at(m, '2027-03-25'))).fix.rows[0]).toMatchObject({
        before: 1033,
        after: 857,
        suggested: 176,
      });
    });

    it('開帳後方案漲價或議定改過：照那筆學費按比例，還是 208', async () => {
      const m = await midway();
      await q('update enrollments set agreed_amount = 3300 where id = $1', [m.enrollment]);
      expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([208]);
      await q('update enrollments set agreed_amount = 2700 where id = $1', [m.enrollment]);
      expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([208]);
    });

    it('開帳時手改成 1,000：1,000 ×（1 − 3/8 ÷ 4/9）＝ 156', async () => {
      const m = await midway({ amount: 1000 });
      expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([156]);
    });

    it('整月的人，遇到方案降價：不列', async () => {
      const m = await midway({ from: '2027-01-01', amount: 3000, billed: [9, 9] });
      await q('update enrollments set agreed_amount = 2700 where id = $1', [m.enrollment]);
      expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([]);
    });

    it('整月 8 堂扣停權 2 堂、收 2,250：少收 107', async () => {
      const m = await midway({ from: '2027-01-01', amount: 2250, billed: [8, 8] });
      await q('delete from sessions where id = $1', [at(m, '2027-03-30')]);
      await q(
        "update invoice_items set suspended_session_ids = $2 where invoice_id = $1 and type = 'tuition'",
        [m.invoice, [at(m, '2027-03-02'), at(m, '2027-03-04')]],
      );
      // ② 開帳 8/8，停權扣掉 2 堂才少：原因是「其他」，不是中途加入（擁有者 01-01，reviewer3）
      expect((await check(at(m, '2027-03-23'))).fix.rows).toEqual([
        expect.objectContaining({ suggested: 107, reason: { kind: 'other' } }),
      ]);
    });

    it('① 班 3/16 才開課、他第一天就來：不是中途加入（他開始前這期沒有課）→ 停權少一堂寫「其他」', async () => {
      const m = await midway({ from: '2027-03-16', amount: 3000, billed: [5, 5] });
      await q("delete from sessions where class_id = $1 and session_date < '2027-03-16'", [m.id]);
      await q(
        "update invoice_items set suspended_session_ids = $2 where invoice_id = $1 and type = 'tuition'",
        [m.invoice, [at(m, '2027-03-18')]],
      );
      expect((await check(at(m, '2027-03-23'))).fix.rows).toEqual([
        expect.objectContaining({ reason: { kind: 'other' } }),
      ]);
    });

    it('開帳當時已經排好上到 3/25（之後還有 3/30）：原因寫「只上到 3/25」', async () => {
      const m = await midway({ from: '2027-01-01', amount: 2667, billed: [8, 9] });
      await q(
        `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, prior_effective_to, created_at)
         values ($1, $2, '2027-03-25', '搬家', null, now() - interval '1 day')`,
        [ctx.orgId, m.enrollment],
      );
      await q("update enrollments set effective_to = '2027-03-25' where id = $1", [m.enrollment]);
      expect((await check(at(m, '2027-03-23'))).fix.rows).toEqual([
        expect.objectContaining({ reason: { kind: 'leaving', until: '2027-03-25' } }),
      ]);
    });

    it('③ 開帳後才排的離開：不寫「只上到」（用開帳當時的迄日＝讀到期末）→ 停權少一堂寫「其他」', async () => {
      const m = await midway({ from: '2027-01-01', amount: 3000, billed: [9, 9] });
      await q(
        "update invoice_items set suspended_session_ids = $2 where invoice_id = $1 and type = 'tuition'",
        [m.invoice, [at(m, '2027-03-02')]],
      );
      await q(
        `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, prior_effective_to)
         values ($1, $2, '2027-03-25', '搬家', null)`,
        [ctx.orgId, m.enrollment],
      );
      await q("update enrollments set effective_to = '2027-03-25' where id = $1", [m.enrollment]);
      expect((await check(at(m, '2027-03-23'))).fix.rows).toEqual([
        expect.objectContaining({ reason: { kind: 'other' } }),
      ]);
    });

    it('班先設 3/20 結束、之後才開 3 月的帳、再恢復到月底：不寫「只上到 3/20」→「其他」；開帳前就排好 3/11 離開的仍寫「只上到 3/11」', async () => {
      const m = await midway({ from: '2027-01-01', amount: 2000, billed: [6, 9] });
      const leaver = await enroll(m.id);
      const invoice = await one(
        'insert into invoices (org_id, student_id, campus_id, issued_at) values ($1, $2, $3, now())',
        [ctx.orgId, leaver.studentId, fx.campus],
      );
      await q(
        `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month, billed_sessions, billed_total_sessions)
         values ($1, 'tuition', $2, 1333, '2027-03-01', 4, 9)`,
        [invoice, leaver.id],
      );
      await q(
        `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, prior_effective_to, created_at)
         values ($1, $2, '2027-03-11', '搬家', null, now() - interval '1 day')`,
        [ctx.orgId, leaver.id],
      );
      await q("update enrollments set effective_to = '2027-03-11' where id = $1", [leaver.id]);
      // 前天報名、昨天收班到 3/20、一小時前開帳、剛剛恢復到月底
      await q("update enrollments set created_at = now() - interval '2 days' where id = any($1)", [
        [m.enrollment, leaver.id],
      ]);
      await q(
        "update invoice_items set priced_at = now() - interval '1 hour' where invoice_id = any($1)",
        [[m.invoice, invoice]],
      );
      await q(
        `insert into class_end_runs (org_id, class_id, class_end_date_before, end_date, created_at, reopened_at, reopened_to)
         values ($1, $2, '2027-03-31', '2027-03-20', now() - interval '1 day', now(), '2027-03-31')`,
        [ctx.orgId, m.id],
      );
      const rows = (await check(at(m, '2027-03-09'))).fix.rows;
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ studentId: m.studentId, reason: { kind: 'other' } }),
          expect.objectContaining({
            studentId: leaver.studentId,
            reason: { kind: 'leaving', until: '2027-03-11' },
          }),
        ]),
      );
    });

    it('開帳時上滿（3/16 起、那時班只有 5 堂）、之後才補排前面的課：少收照算，原因是 null（第一句用原本那句，2313）', async () => {
      const m = await midway({ from: '2027-03-16', amount: 3000, billed: [5, 5] });
      expect((await check(at(m, '2027-03-23'))).fix.rows).toEqual([
        expect.objectContaining({ suggested: 167, reason: null }),
      ]);
    });

    it('兩班同一張、都繳清，刪甲班一堂少收 469：家長頁與提早結束預覽的已繳都是甲 2,531、乙 3,000（課表更正扣自己那班、不是退教材，#3756）', async () => {
      const m = await midway({ amount: 3000, paid: 6000 });
      const b = await klass(NINE);
      const other = await one(
        `insert into enrollments (org_id, class_id, student_id, status, effective_from, billing_mode, agreed_amount)
         values ($1, $2, $3, 'active', '2027-01-01', 'monthly', 3000)`,
        [ctx.orgId, b.id, m.studentId],
      );
      await q(
        `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month, billed_sessions, billed_total_sessions)
         values ($1, 'tuition', $2, 3000, '2027-03-01', 9, 9)`,
        [m.invoice, other],
      );
      // 3000 ×（1 − 3/8 ÷ 4/9）＝ 468.75
      expect((await check(at(m, '2027-03-23'))).fix.rows).toEqual([
        expect.objectContaining({ enrollmentId: m.enrollment, suggested: 469 }),
      ]);
      expect(await take(at(m, '2027-03-23'))).toMatchObject({ status: 'done' });
      const fees = await q<{ id: string; enrollment_id: string }>(
        "select id, enrollment_id from invoice_items where invoice_id = $1 and type = 'tuition'",
        [m.invoice],
      );
      const idOf = (enrollmentId: string) => fees.find((f) => f.enrollment_id === enrollmentId)!.id;
      // 家長繳費頁的已繳（/api/me/billing 用的就是 childDb.paidByItem）
      const supabase = createServiceClientFromEnv({
        SUPABASE_URL: URL!,
        SUPABASE_SECRET_KEY: KEY!,
      } as never);
      const parent = await createChildDb(
        supabase as never,
        [m.studentId],
        ctx.orgId,
        pool!,
      ).paidByItem(m.studentId, [m.invoice]);
      expect(parent.error).toBeNull();
      expect([parent.rows.get(idOf(m.enrollment)), parent.rows.get(idOf(other))]).toEqual([
        2531, 3000,
      ]);
      // 提早結束班級的預覽（3/1 就結束：3 月整筆都在結束日之後）
      const previewOf = async (classId: string, enrollmentId: string) => {
        const p = await previewClassEnd(pool!, {
          orgId: ctx.orgId,
          classId,
          endDate: '2027-03-01',
          today: '2027-03-01',
          now: '00:00:00',
          deactivate: false,
        });
        if (typeof p === 'string') throw new Error(p);
        return p.paidAfter.filter((x) => x.enrollmentId === enrollmentId).map((x) => x.paid);
      };
      expect([await previewOf(m.id, m.enrollment), await previewOf(b.id, other)]).toEqual([
        [2531],
        [3000],
      ]);
    });

    it('這班的計費：全期繳＝period；月繳＋期繳＝mixed；全月繳＋一位免收的期繳仍是 monthly（擁有者 01-01）', async () => {
      const m = await midway();
      await q("update enrollments set billing_mode = 'period' where id = $1", [m.enrollment]);
      expect((await check(at(m, '2027-03-23'))).fix).toMatchObject({
        basis: 'sessions',
        billing: 'period',
      });
      const other = await enroll(m.id);
      expect((await check(at(m, '2027-03-23'))).fix.billing).toBe('mixed');
      // 免收的不算進混不混：全月繳、只有一位免收的期繳 → monthly
      await q("update enrollments set billing_mode = 'monthly' where id = $1", [m.enrollment]);
      await q("update enrollments set billing_mode = 'period', agreed_amount = 0 where id = $1", [
        other.id,
      ]);
      expect((await check(at(m, '2027-03-23'))).fix.billing).toBe('monthly');
    });

    it('開帳後才預定退班（3/25 最後一天）：照開帳當時的起訖，不多算', async () => {
      const m = await midway();
      await q(
        `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, prior_effective_to)
         values ($1, $2, '2027-03-25', '搬家', null)`,
        [ctx.orgId, m.enrollment],
      );
      await q("update enrollments set effective_to = '2027-03-25' where id = $1", [m.enrollment]);
      expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([208]);
    });

    it('停課退過一筆：課表更正不被吃掉（已更正的只算 schedule_fix）', async () => {
      const m = await midway({ paid: 1333 });
      const action = await one(
        `insert into refund_actions (org_id, invoice_id, enrollment_id, reason, amount, note, created_by)
         values ($1, $2, $3, 'sessions', 0, '停課不收', $4)`,
        [ctx.orgId, m.invoice, m.enrollment, ctx.userId],
      );
      await q(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role, refund_action_id)
         values ($1, $2, 'adjustment', -300, '少收', 'waive', $3)`,
        [m.invoice, m.enrollment, action],
      );
      expect((await check(at(m, '2027-03-23'))).fix.rows[0]).toMatchObject({
        before: 1333,
        after: 1125,
        suggested: 208,
        left: 1033,
      });
    });

    it('開帳時多數一堂（放假，5/10 收 1,500）：不超過只刪這一堂的差額 208', async () => {
      const m = await midway({ amount: 1500, billed: [5, 10] });
      expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([208]);
    });

    it('(a) 開帳後加開 3/31，再刪 3/23：刪後 4/9＝開帳時 4/9，不列', async () => {
      const m = await midway();
      await q(
        `insert into sessions (org_id, class_id, schedule_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '2027-03-31', '19:00', '21:00', 'scheduled', 'unassigned')`,
        [ctx.orgId, m.id, m.slot],
      );
      expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([]);
    });

    it('(b) 改時段讓 3/25 先沒了，再刪 3/23：總數 476、單堂差額 268 → 268', async () => {
      const m = await midway();
      await q('delete from sessions where id = $1', [at(m, '2027-03-25')]);
      expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([268]);
    });

    it('(c) 班結束日提前、3/30 變收班，再刪 3/23：收班的堂照算成他的 → 208（跟班結束名單不重複）', async () => {
      const m = await midway();
      const run = await one(
        `insert into class_end_runs (org_id, class_id, end_date) values ($1, $2, '2027-03-28')`,
        [ctx.orgId, m.id],
      );
      await q("update sessions set status = 'cancelled', class_end_run_id = $2 where id = $1", [
        at(m, '2027-03-30'),
        run,
      ]);
      expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([208]);
    });

    it('同一期行政手動再加一筆學費（系統 1,333＋手動 500）：不算，視窗列名字', async () => {
      const m = await midway();
      await q(
        `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month)
         values ($1, 'tuition', $2, 500, '2027-03-01')`,
        [m.invoice, m.enrollment],
      );
      expect((await check(at(m, '2027-03-23'))).fix).toMatchObject({
        rows: [],
        manual: [{ studentId: m.studentId, name: '陳小華', invoiceId: m.invoice }],
      });
    });

    it('那期學費是手動開的（沒記堂數）：不列、視窗列名字', async () => {
      const m = await midway();
      await q(
        'update invoice_items set billed_sessions = null, billed_total_sessions = null where invoice_id = $1',
        [m.invoice],
      );
      expect((await check(at(m, '2027-03-23'))).fix).toMatchObject({
        rows: [],
        manual: [{ studentId: m.studentId, name: '陳小華', invoiceId: m.invoice }],
      });
    });

    it('少收過的錢從這班剩的學費扣掉（reviewer3 二讀 1）：第二次剩 1,125，改成 1,126 擋', async () => {
      const m = await midway();
      await take(at(m, '2027-03-23'));
      expect((await check(at(m, '2027-03-25'))).fix.rows[0]).toMatchObject({
        suggested: 268,
        left: 1125,
      });
      expect(await take(at(m, '2027-03-25'), 1126)).toMatchObject({
        status: 'rejected',
        problem: { code: 'AMOUNT', min: 268, left: 1125 },
      });
      expect(await total(m.invoice)).toBe(1125);
    });

    it('帳單上刪掉學費那筆：課表更正的少收也算，409 WAIVED_CLASS、帳單不變（reviewer3 二讀 8223905335）', async () => {
      const m = await midway();
      await take(at(m, '2027-03-23'));
      const [tuition] = await q<{ id: string }>(
        "select id from invoice_items where invoice_id = $1 and type = 'tuition'",
        [m.invoice],
      );
      const res = await send('DELETE', `/api/invoices/${m.invoice}/items/${tuition!.id}`);
      expect(res).toMatchObject({ status: 409, body: { code: 'WAIVED_CLASS' } });
      expect(res.body['error']).not.toContain('撤回那筆少收');
      expect(await total(m.invoice)).toBe(1125);
    });

    it('待繳費改計費方式：照刪後課表重算 1,125，課表更正的 −208 不再帶（reviewer3 二讀 2）', async () => {
      const m = await midway({ status: 'pending_payment' });
      await take(at(m, '2027-03-23'));
      expect(await total(m.invoice)).toBe(1125);
      const template = await one(
        "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, '月費', 'monthly', 3000)",
        [ctx.orgId],
      );
      const input = {
        orgId: ctx.orgId,
        userId: ctx.userId,
        enrollmentId: m.enrollment,
        today: '2026-12-30',
        billingMode: 'monthly' as const,
        feeTemplateId: template,
        agreedAmount: null,
        adjustmentNote: null,
        sessionCount: null,
      };
      const tried = await changeBilling(pool!, input);
      expect(tried).toMatchObject({
        ok: true,
        plan: { reissue: { oldTotal: 1125, newTotal: 1125 } },
      });
      expect(await changeBilling(pool!, input, tried.ok ? tried.plan : undefined)).toMatchObject({
        ok: true,
      });
      const [fresh] = await q<{ n: number; fixes: number }>(
        `select sum(ii.amount)::int as n, count(*) filter (where ii.type = 'adjustment')::int as fixes
           from invoice_items ii join invoices i on i.id = ii.invoice_id
          where i.student_id = $1 and i.voided_at is null`,
        [m.studentId],
      );
      expect(fresh).toEqual({ n: 1125, fixes: 0 });
    });

    it('同張帳單兩班、別班已有課表更正，改這班計費方式：別班那筆照帶，總額對（reviewer3 二讀 ②b）', async () => {
      const m = await midway({ status: 'pending_payment' });
      const other = await klass(NINE);
      const otherEnrollment = await one(
        `insert into enrollments (org_id, class_id, student_id, status, effective_from, billing_mode, agreed_amount)
         values ($1, $2, $3, 'active', '2027-03-17', 'monthly', 3000)`,
        [ctx.orgId, other.id, m.studentId],
      );
      await q(
        `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month, billed_sessions, billed_total_sessions)
         values ($1, 'tuition', $2, 1333, '2027-03-01', 4, 9)`,
        [m.invoice, otherEnrollment],
      );
      await take(at(other, '2027-03-23'));
      expect(await total(m.invoice)).toBe(1333 + 1333 - 208);
      const template = await one(
        "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, '月費', 'monthly', 3000)",
        [ctx.orgId],
      );
      const input = {
        orgId: ctx.orgId,
        userId: ctx.userId,
        enrollmentId: m.enrollment,
        today: '2026-12-30',
        billingMode: 'monthly' as const,
        feeTemplateId: template,
        agreedAmount: null,
        adjustmentNote: null,
        sessionCount: null,
      };
      const tried = await changeBilling(pool!, input);
      expect(tried).toMatchObject({
        ok: true,
        plan: { reissue: { oldTotal: 2458, newTotal: 2458 } },
      });
      expect(await changeBilling(pool!, input, tried.ok ? tried.plan : undefined)).toMatchObject({
        ok: true,
      });
      const fresh = await q<{ enrollment_id: string; type: string; amount: number }>(
        `select ii.enrollment_id, ii.type::text as type, ii.amount::int as amount
           from invoice_items ii join invoices i on i.id = ii.invoice_id
          where i.student_id = $1 and i.voided_at is null order by ii.amount`,
        [m.studentId],
      );
      expect(fresh).toEqual(
        expect.arrayContaining([
          { enrollment_id: otherEnrollment, type: 'adjustment', amount: -208 },
        ]),
      );
      expect(fresh.reduce((n, r) => n + r.amount, 0)).toBe(2458);
    });

    it('一般作廢重開：課表更正那筆照抄、不能改金額（不能撤回）', async () => {
      const m = await midway({ status: 'pending_payment' });
      await take(at(m, '2027-03-23'));
      const [fix] = await q<{ id: string }>(
        "select id from invoice_items where invoice_id = $1 and type = 'adjustment'",
        [m.invoice],
      );
      const voided = (amounts: Record<string, number>) =>
        voidInvoice(pool!, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          invoiceId: m.invoice,
          reason: '開錯',
          today: '2026-12-30',
          choice: { kind: 'reopen', amounts },
        });
      expect(await voided({ [fix!.id]: 0 })).toEqual({ status: 'bad-amounts' });
      expect(await total(m.invoice)).toBe(1125);
      expect(await voided({})).toMatchObject({ status: 'done' });
      const [fresh] = await q<{ n: number }>(
        `select sum(ii.amount)::int as n from invoice_items ii join invoices i on i.id = ii.invoice_id
          where i.student_id = $1 and i.voided_at is null`,
        [m.studentId],
      );
      expect(fresh).toEqual({ n: 1125 });
    });

    it('學費少收＋取消已開帳的餐才付清：餐處理完才判斷，報名轉正式、通知寫會退（reviewer3 二讀 5）', async () => {
      const m = await midway({ paid: 1200, status: 'pending_payment' });
      const mealItem = await one(
        `insert into invoice_items (invoice_id, type, amount, note) values ($1, 'meal', 80, '餐費')`,
        [m.invoice],
      );
      await q(
        `insert into meal_records (org_id, student_id, meal_date, ordered, campus_id, unit_price, invoice_item_id)
         values ($1, $2, '2027-03-23', true, $3, 80, $4)`,
        [ctx.orgId, m.studentId, fx.campus, mealItem],
      );
      const row = (await check(at(m, '2027-03-23'))).fix.rows[0]!;
      expect(
        await del(at(m, '2027-03-23'), {
          rows: [{ enrollmentId: row.enrollmentId, amount: row.suggested, expected: row.expected }],
          meals: [{ studentId: m.studentId, cancel: true }],
        }),
      ).toMatchObject({ status: 'done' });
      // 1,413 − 208 − 80 ＝ 1,125，已繳 1,200
      expect(await total(m.invoice)).toBe(1125);
      expect(
        await q('select status::text as s from enrollments where id = $1', [m.enrollment]),
      ).toEqual([{ s: 'active' }]);
      const [parent] = await notices('parent');
      expect(parent!.body).toContain('已繳的會退給您。');
    });

    it('刪課的預覽與刪除都要課程管理＋財務管理兩個都要，少一個就 403、什麼都沒動（擁有者 12-31，#3705）', async () => {
      const m = await midway();
      const id = at(m, '2027-03-23');
      const tries = async (permissions: string[]) => {
        ctx.permissions = permissions;
        try {
          return {
            check: await send('GET', `/api/sessions/${id}/delete-check`),
            del: await send('DELETE', `/api/sessions/${id}`, { rows: [], meals: [] }),
          };
        } finally {
          ctx.permissions = null;
        }
      };
      const courses = await tries(['manage_courses']);
      expect(courses.check.status).toBe(403);
      expect(courses.check.body['code']).toBe('DELETE_PERMISSION_REQUIRED');
      expect(courses.del.status).toBe(403);
      expect(courses.del.body['code']).toBe('DELETE_PERMISSION_REQUIRED');
      // 只有財務：預覽在路由擋；刪除在掛載就被 manage_courses 擋（寫入要課程管理），一樣 403
      const finance = await tries(['manage_finance']);
      expect(finance.check.status).toBe(403);
      expect(finance.check.body['code']).toBe('DELETE_PERMISSION_REQUIRED');
      expect(finance.del.status).toBe(403);
      expect((await tries([])).check.status).toBe(403);
      expect(await slots(m.id)).toHaveLength(9);
      expect(await total(m.invoice)).toBe(1333);
      expect(await notices('parent')).toEqual([]);
      // 兩個都有：預覽照回、金額也回
      const both = await tries(['manage_courses', 'manage_finance']);
      expect(both.check.status).toBe(200);
      expect(both.check.body['fix'].rows[0]).toMatchObject({ suggested: 208, left: 1333 });
      // 權限過了才輪到比對決定：沒帶那位的少收＝名單對不上（409），證明不是被權限擋
      expect(both.del.status).toBe(409);
      expect(both.del.body['code']).toBe('FIX_STALE');
    });

    describe('錢已經算過的退班生不少收；預定退班、還沒算帳、停權的照常少收並通知（反方席 8226674054）', () => {
      const withdrawn = (enrollment: string, lastDay: string, until: string | null = null) =>
        q(
          "update enrollments set status = 'withdrawal', effective_to = $2, last_day_until = $3 where id = $1",
          [enrollment, lastDay, until],
        );
      const plan = (enrollment: string, lastDay: string, priorTo: string | null = null) =>
        q(
          `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, prior_effective_to)
           values ($1, $2, $3, '搬家', $4)`,
          [ctx.orgId, enrollment, lastDay, priorTo],
        );
      /** 同班另一位 3/17 插班、3 月 1,333 的 */
      const joiner = async (classId: string) => {
        const studentId = await one(
          "insert into students (org_id, name, grade) values ($1, '林小美', 'J2')",
          [ctx.orgId],
        );
        const enrollment = await one(
          `insert into enrollments (org_id, class_id, student_id, status, effective_from, billing_mode, agreed_amount)
           values ($1, $2, $3, 'active', '2027-03-17', 'monthly', 3000)`,
          [ctx.orgId, classId, studentId],
        );
        const invoice = await one(
          'insert into invoices (org_id, student_id, campus_id, issued_at) values ($1, $2, $3, now())',
          [ctx.orgId, studentId, fx.campus],
        );
        await q(
          `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month, billed_sessions, billed_total_sessions)
           values ($1, 'tuition', $2, 1333, '2027-03-01', 4, 9)`,
          [invoice, enrollment],
        );
        return { enrollment, invoice };
      };
      /** 家長那則：不在班上的只寫課表更正與金額 */
      const SHORT = (md: string, amount: number) =>
        new RegExp(`^陳小華 國二班\\S* ${md} 課表更正，這個月學費少收 ${amount} 元。$`);

      it('1. 退班算完、照收 → 刪 3/23：不列他、帳單仍 1,333、不通知；同班插班的人照減 208', async () => {
        const m = await midway();
        const other = await joiner(m.id);
        await withdrawn(m.enrollment, '2027-03-20');
        const c = await check(at(m, '2027-03-23'));
        expect(c.fix.rows.map((r) => r.enrollmentId)).toEqual([other.enrollment]);
        expect(c.fix.manual).toEqual([]);
        expect(await take(at(m, '2027-03-23'))).toMatchObject({ status: 'done' });
        expect(await total(m.invoice)).toBe(1333);
        expect(await total(other.invoice)).toBe(1125);
        expect(await notices('parent')).toEqual([]);
      });

      it('2. 退班前就停課的 3/30、退班選少收 → 再刪 3/30：不再減', async () => {
        const m = await midway();
        await q("update sessions set status = 'cancelled' where id = $1", [at(m, '2027-03-30')]);
        await withdrawn(m.enrollment, '2027-03-20');
        const c = await check(at(m, '2027-03-30'));
        expect(c.blocks).toEqual([]);
        expect(c.fix.rows).toEqual([]);
        expect(await del(at(m, '2027-03-30'))).toMatchObject({ status: 'done' });
        expect(await total(m.invoice)).toBe(1333);
      });

      it('3. 預定上到 3/20 → 刪 3/23：少收 208、家長收到一則（只寫金額）、學生不發；到期結算 1,125、上 1 堂／共 3 堂', async () => {
        const m = await midway();
        await plan(m.enrollment, '2027-03-20');
        await q("update enrollments set effective_to = '2027-03-20' where id = $1", [m.enrollment]);
        expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([208]);
        expect(await take(at(m, '2027-03-23'))).toMatchObject({ status: 'done' });
        expect(await total(m.invoice)).toBe(1125);
        const parents = await notices('parent');
        expect(parents).toHaveLength(1);
        expect(parents[0]!.body).toMatch(SHORT('3/23', 208));
        expect(await notices('student')).toEqual([]);
        const due = await planSettlement(pool!, {
          orgId: ctx.orgId,
          enrollmentId: m.enrollment,
          today: '2027-04-01',
          now: '23:00',
          lastDay: '2027-03-20',
        });
        if (!due.ok) throw new Error(due.reason);
        expect(due.plan.invoices.map((i) => [i.usage.used, i.usage.total])).toEqual([[1, 3]]);
      });

      it('4. 預定上到 3/20、刪 3/23 後取消預定：帳單仍 1,125', async () => {
        const m = await midway();
        await plan(m.enrollment, '2027-03-20');
        await q("update enrollments set effective_to = '2027-03-20' where id = $1", [m.enrollment]);
        await take(at(m, '2027-03-23'));
        await q(
          'update enrollment_withdrawal_plans set ended_at = now() where enrollment_id = $1',
          [m.enrollment],
        );
        await q('update enrollments set effective_to = null where id = $1', [m.enrollment]);
        expect(await total(m.invoice)).toBe(1125);
      });

      it('5. 預定的日子過了、還沒算帳，開帳時只有 3/18、3/23（667）→ 刪 3/23：減 292，剩 375', async () => {
        const m = await midway({ amount: 667, billed: [2, 9] });
        // 開帳時上到 3/24；之後預定 3/20 退班，日子過了排程改成退班，錢還沒算（預定還開著）
        await plan(m.enrollment, '2027-03-20', '2027-03-24');
        await withdrawn(m.enrollment, '2027-03-20');
        expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([292]);
        await take(at(m, '2027-03-23'));
        expect(await total(m.invoice)).toBe(375);
      });

      it('6. 停權中 → 刪停權期間的 3/23：減 208、家長收到（只寫金額）；那堂不在了，恢復時不會再問', async () => {
        const m = await midway();
        await q("update enrollments set status = 'suspended' where id = $1", [m.enrollment]);
        // 改成停權時觸發器已開了一段，把起點挪到 3/20
        await q(
          "update enrollment_pauses set started_at = '2027-03-20T00:00:00+08:00' where enrollment_id = $1 and ended_at is null",
          [m.enrollment],
        );
        expect(
          await q('select 1 from enrollment_pauses where enrollment_id = $1', [m.enrollment]),
        ).toHaveLength(1);
        expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([208]);
        expect(await take(at(m, '2027-03-23'))).toMatchObject({ status: 'done' });
        expect(await total(m.invoice)).toBe(1125);
        const [parent] = await notices('parent');
        expect(parent!.body).toMatch(SHORT('3/23', 208));
        expect(await q('select 1 from sessions where id = $1', [at(m, '2027-03-23')])).toEqual([]);
      });

      it('7. 跟班結束：財務處理過的不列，還沒處理的列', async () => {
        const m = await midway();
        const run = await one(
          "insert into class_end_runs (org_id, class_id, end_date) values ($1, $2, '2027-03-31')",
          [ctx.orgId, m.id],
        );
        await q(
          `insert into enrollment_end_snapshots (org_id, enrollment_id, run_id, status)
           values ($1, $2, $3, 'active')`,
          [ctx.orgId, m.enrollment, run],
        );
        await withdrawn(m.enrollment, '2027-03-20');
        expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([208]);
        await q('update enrollment_end_snapshots set settled_at = now() where enrollment_id = $1', [
          m.enrollment,
        ]);
        expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([]);
      });

      it('7b. 收班前就自己退班、錢算過（快照記 withdrawal、settled_at 永遠空）→ 刪早先停課的 3/30：不列、那天的餐也不再問（reviewer3 8227495474）', async () => {
        const m = await midway();
        await q("update sessions set status = 'cancelled' where id = $1", [at(m, '2027-03-30')]);
        await withdrawn(m.enrollment, '2027-03-25');
        const run = await one(
          "insert into class_end_runs (org_id, class_id, end_date) values ($1, $2, '2027-03-20')",
          [ctx.orgId, m.id],
        );
        await q(
          `insert into enrollment_end_snapshots (org_id, enrollment_id, run_id, status, effective_to)
           values ($1, $2, $3, 'withdrawal', '2027-03-25')`,
          [ctx.orgId, m.enrollment, run],
        );
        await q(
          `insert into meal_records (org_id, student_id, meal_date, ordered, campus_id, unit_price)
           values ($1, $2, '2027-03-30', true, $3, 80)`,
          [ctx.orgId, m.studentId, fx.campus],
        );
        const c = await check(at(m, '2027-03-30'));
        expect(c.blocks).toEqual([]);
        expect(c.fix.rows).toEqual([]);
        expect(c.fix.manual).toEqual([]);
        // 餐不走 itemCover，靠的就是快照那個條件（reviewer3 判讀 ⑨b）
        expect(c.fix.meals).toEqual([]);
        // 沒記堂數的學費在 itemCover 之前就進「請自己看」：也不列
        await q('update invoice_items set billed_sessions = null where invoice_id = $1', [
          m.invoice,
        ]);
        expect((await check(at(m, '2027-03-30'))).fix.manual).toEqual([]);
        // 對照：同一筆快照若是跟班結束的（active）、還沒處理 → 餐要問、名字列進「請自己看」
        await q("update enrollment_end_snapshots set status = 'active' where enrollment_id = $1", [
          m.enrollment,
        ]);
        const after = await check(at(m, '2027-03-30'));
        expect(after.fix.meals).toEqual([expect.objectContaining({ studentId: m.studentId })]);
        expect(after.fix.manual).toEqual([
          { studentId: m.studentId, name: '陳小華', invoiceId: m.invoice },
        ]);
      });

      it('7c. 預定讀到 3/31 期間開了 3 月學費、後來改 3/25 就退班結算、再收班到 3/20 → 刪 3/30：不列（舊預定的 last_day 仍是 3/31，billed_to 會蓋過快照，reviewer3 判讀 ⑨b）', async () => {
        const m = await midway();
        // 開帳前就預定讀到 3/31；開帳後改成 3/25 退班、結算時預定結束（last_day 不動）
        await q(
          `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, created_at, ended_at)
           values ($1, $2, '2027-03-31', '搬家', now() - interval '1 day', now())`,
          [ctx.orgId, m.enrollment],
        );
        await withdrawn(m.enrollment, '2027-03-25');
        const run = await one(
          "insert into class_end_runs (org_id, class_id, end_date) values ($1, $2, '2027-03-20')",
          [ctx.orgId, m.id],
        );
        await q(
          `insert into enrollment_end_snapshots (org_id, enrollment_id, run_id, status, effective_to)
           values ($1, $2, $3, 'withdrawal', '2027-03-25')`,
          [ctx.orgId, m.enrollment, run],
        );
        expect(await suggestedAt(at(m, '2027-03-30'))).toEqual([]);
        // 對照：快照若是跟班結束、還沒處理 → 3/30 照 billed_to 算成他的堂，會少收
        await q("update enrollment_end_snapshots set status = 'active' where enrollment_id = $1", [
          m.enrollment,
        ]);
        expect(await suggestedAt(at(m, '2027-03-30'))).toHaveLength(1);
      });

      it('8. 已停課的 3/30、預定上到 3/25 → 刪 3/30：少收 208，家長收到金額那則', async () => {
        const m = await midway();
        await q("update sessions set status = 'cancelled' where id = $1", [at(m, '2027-03-30')]);
        await plan(m.enrollment, '2027-03-25');
        await q("update enrollments set effective_to = '2027-03-25' where id = $1", [m.enrollment]);
        expect(await blocksOf(at(m, '2027-03-30'))).toEqual([]);
        expect(await suggestedAt(at(m, '2027-03-30'))).toEqual([208]);
        expect(await take(at(m, '2027-03-30'))).toMatchObject({ status: 'done' });
        const parents = await notices('parent');
        expect(parents).toHaveLength(1);
        expect(parents[0]!.body).toMatch(SHORT('3/30', 208));
      });

      it('9. 最後那天剩下的課不上、錢已算完 → 刪那天晚上那堂：不列；那天會上完的照列', async () => {
        const m = await midway();
        await withdrawn(m.enrollment, '2027-03-23', '18:00');
        expect(await suggestedAt(at(m, '2027-03-23'))).toEqual([]);
        // 對照：那天會上完（20:00 前開始的都算）→ 那堂是他的，照列（金額照開帳後才定的起訖另算，這裡只看有沒有列）
        await q("update enrollments set last_day_until = '20:00' where id = $1", [m.enrollment]);
        expect(await suggestedAt(at(m, '2027-03-23'))).toHaveLength(1);
      });

      it('9b. 同上、那天有訂餐、學費是手動開的 → 刪那天晚上那堂：餐不再問、也不列「請自己看」；那天會上完的照問照列（餐與「請自己看」都不經 payableSessions，同一天的「之後」只靠這條擋，reviewer3）', async () => {
        const m = await midway();
        await withdrawn(m.enrollment, '2027-03-23', '18:00');
        await q(
          `insert into meal_records (org_id, student_id, meal_date, ordered, campus_id, unit_price)
           values ($1, $2, '2027-03-23', true, $3, 80)`,
          [ctx.orgId, m.studentId, fx.campus],
        );
        await q(
          'update invoice_items set billed_sessions = null, billed_total_sessions = null where invoice_id = $1',
          [m.invoice],
        );
        const cut = (await check(at(m, '2027-03-23'))).fix;
        expect(cut.meals).toEqual([]);
        expect(cut.manual).toEqual([]);
        await q("update enrollments set last_day_until = '20:00' where id = $1", [m.enrollment]);
        const stays = (await check(at(m, '2027-03-23'))).fix;
        expect(stays.meals).toEqual([expect.objectContaining({ studentId: m.studentId })]);
        expect(stays.manual).toEqual([
          { studentId: m.studentId, name: '陳小華', invoiceId: m.invoice },
        ]);
      });

      it('那天的餐：錢已經算過的不再問；預定退班的照問', async () => {
        const m = await midway();
        await withdrawn(m.enrollment, '2027-03-20');
        await q(
          `insert into meal_records (org_id, student_id, meal_date, ordered, campus_id, unit_price)
           values ($1, $2, '2027-03-23', true, $3, 80)`,
          [ctx.orgId, m.studentId, fx.campus],
        );
        expect((await check(at(m, '2027-03-23'))).fix.meals).toEqual([]);
        await plan(m.enrollment, '2027-03-20');
        expect((await check(at(m, '2027-03-23'))).fix.meals).toEqual([
          expect.objectContaining({ studentId: m.studentId }),
        ]);
      });
    });

    it('不列：繳整月的、免收的、刪在他加入前的、作廢帳單上的', async () => {
      const whole = await midway({ from: '2027-01-01', amount: 3000, billed: [9, 9] });
      expect((await check(at(whole, '2027-03-23'))).fix.rows).toEqual([]);
      await clear();
      const free = await midway({ agreed: 0, amount: 0 });
      expect((await check(at(free, '2027-03-23'))).fix.rows).toEqual([]);
      await clear();
      const before = await midway();
      expect((await check(at(before, '2027-03-09'))).fix.rows).toEqual([]);
      await q("update invoices set voided_at = now(), void_reason = '重開' where id = $1", [
        before.invoice,
      ]);
      expect((await check(at(before, '2027-03-23'))).fix.rows).toEqual([]);
    });
  });

  // scope-contract: GET /api/sessions/:id/delete-check
  // scope-contract: DELETE /api/sessions/:id
  it('路由：先看能不能刪、刪掉；擋的回 409 帶原因；別校看不到也刪不了', async () => {
    // 照天數折算的機構（單跑這則時不靠上面 describe 的 afterAll）：fix.basis＝days
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    const c = await klass();
    await withEvent(c.sessions[0]!, true);

    const ok = await send('GET', `/api/sessions/${c.sessions[1]}/delete-check`);
    expect(ok).toMatchObject({
      status: 200,
      body: {
        blocks: [],
        fix: { rows: [], meals: [], manual: [], basis: 'days', billing: 'monthly' },
        undecided: 0,
        notifies: true,
        startTime: '19:00',
      },
    });
    const blocked = await send('DELETE', `/api/sessions/${c.sessions[0]}`, NOTHING);
    expect(blocked).toMatchObject({
      status: 409,
      body: { code: 'DELETE_BLOCKED', blocks: ['taken'] },
    });

    const other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
    ctx.campusScope = [other];
    try {
      expect((await send('GET', `/api/sessions/${c.sessions[1]}/delete-check`)).status).toBe(403);
      expect((await send('DELETE', `/api/sessions/${c.sessions[1]}`, NOTHING)).status).toBe(403);
      expect(await slots(c.id)).toHaveLength(4);
    } finally {
      ctx.campusScope = null;
      await q('delete from campuses where id = $1', [other]);
    }

    expect(await send('DELETE', `/api/sessions/${c.sessions[1]}`, NOTHING)).toMatchObject({
      status: 200,
      body: { success: true },
    });
    expect(await slots(c.id)).not.toContain('2027-03-11 19:00');
    expect((await send('DELETE', `/api/sessions/${c.sessions[1]}`, NOTHING)).status).toBe(404);
  });
});
