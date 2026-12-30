import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3537：報名、改報名、收款轉正式時補寫既有的假，只補請假時段蓋到的那幾堂**，對真的本機 Postgres 跑。
 *
 * 原本只比日期：早上 8–12 點的假被當成請整天，同天晚上那堂也寫「請假」、少扣一堂。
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
      const authPool = {
        query: pool!.query.bind(pool),
        connect: pool!.connect.bind(pool),
        end: async () => undefined,
      };
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase, null, ctx.orgId, authPool as never));
      set('campusScope', null);
      set('auth', { pool: authPool });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const TODAY = getCurrentTaipeiDateString();
/** 收款轉正式時「繳費前」記到現在，所以要看得到的課排在未來 */
const NEXT = addDaysToDateString(TODAY, 3);
const PAST = addDaysToDateString(TODAY, -2);

run('補寫既有的假只補時段蓋到的堂（#3537）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;
  const fx = { campus: '', klass: '', other: '', kid: '', plan: '' };
  /** 名稱 → 事件 id */
  const lesson: Record<string, string> = {};

  const addLesson = async (
    name: string,
    date: string,
    start: string,
    end: string,
    klass = fx.klass,
  ) => {
    lesson[name] = await one(
      `insert into events (org_id, event_type, title, campus_id, event_date, start_time, end_time)
       values ($1, 'session', '課', $2, $3, $4, $5)`,
      [ctx.orgId, fx.campus, date, start, end],
    );
    return one(
      `insert into sessions (org_id, class_id, event_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, $4, $5, $6, 'scheduled', 'unassigned')`,
      [ctx.orgId, klass, lesson[name], date, start, end],
    );
  };
  const addDay = async (date: string) => {
    await addLesson('早', date, '09:00', '11:00');
    await addLesson('中午', date, '12:00', '13:00');
    await addLesson('晚', date, '19:00', '21:00');
  };
  const addLeave = (date: string, start: string | null, end: string | null) =>
    one(
      `insert into leave_requests (org_id, student_id, start_date, end_date, start_time, end_time, submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, $4, $5, $6, 'admin')`,
      [ctx.orgId, fx.kid, date, start, end, ctx.userId],
    );
  const enroll = (status: string) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
       values ($1, $2, $3, $4::enrollment_status, 'session_pack', '2026-01-01')`,
      [ctx.orgId, fx.klass, fx.kid, status],
    );

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    );
    const json = (await res.json()) as Record<string, any>;
    expect(res.status, `${path} ${JSON.stringify(json)}`).toBeLessThan(300);
    return json;
  };
  /** 每一堂寫了什麼；沒有紀錄就沒有那個鍵 */
  const records = async () =>
    Object.fromEntries(
      (
        await q<{ event_id: string; status: string }>(
          'select event_id, status from attendance_records where org_id = $1 and student_id = $2',
          [ctx.orgId, fx.kid],
        )
      ).map((r) => [Object.keys(lesson).find((k) => lesson[k] === r.event_id)!, r.status]),
    );

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3537 契約：補假看時段')", []);
    const org = ctx.orgId;
    fx.campus = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '本校', '{(2000-01-01 00:00+08,)}')",
      [org],
    );
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [org]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [org, fx.campus, subject],
    );
    for (const [key, name] of [
      ['klass', '班'],
      ['other', '別班'],
    ] as const) {
      fx[key] = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [org, fx.campus, course, name],
      );
    }
    fx.plan = await one(
      "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, '月繳', 'monthly', 3000)",
      [org],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  beforeEach(async () => {
    fx.kid = await one("insert into students (org_id, name, grade) values ($1, '甲', 'J1')", [
      ctx.orgId,
    ]);
  });

  const clear = async () => {
    await q(
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      [ctx.orgId],
    );
    for (const table of [
      'payment_records',
      'attendance_records',
      'daily_checkins',
      'leave_requests',
      'sessions',
      'events',
      'session_packs',
      'invoices',
      'enrollments',
      'notifications',
      'students',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    for (const k of Object.keys(lesson)) delete lesson[k];
  };
  afterEach(async () => {
    vi.useRealTimers();
    await clear();
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'fee_templates',
      'classes',
      'courses',
      'subjects',
      'campuses',
      'audit_logs',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 60_000);

  it('報名（0 元直接正式）：8–12 點的假只蓋早上那堂，12 點才開始的、晚上的都不寫', async () => {
    await addDay(NEXT);
    await addLeave(NEXT, '08:00', '12:00');
    await send('POST', '/api/enrollments', {
      classId: fx.klass,
      studentId: fx.kid,
      billingMode: 'monthly',
      feeTemplateId: fx.plan,
      agreedAmount: 0,
      adjustmentNote: '免收',
      effectiveFrom: TODAY,
      firstInvoice: {},
    });
    expect(await records()).toEqual({ 早: 'on_leave' });
  });

  it('收款轉正式：同上', async () => {
    await addDay(NEXT);
    const enrollment = await enroll('pending_payment');
    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, $3, $4, $4, $5)`,
      [ctx.orgId, fx.campus, fx.kid, TODAY, ctx.userId],
    );
    await q(
      "insert into invoice_items (invoice_id, type, amount, enrollment_id) values ($1, 'tuition', 1000, $2)",
      [invoice, enrollment],
    );
    await addLeave(NEXT, '08:00', '12:00');
    await send('POST', `/api/invoices/${invoice}/payments`, { amount: 1000, method: 'cash' });
    expect(await q('select status from enrollments where id = $1', [enrollment])).toEqual([
      { status: 'active' },
    ]);
    expect(await records()).toEqual({ 早: 'on_leave' });
  });

  it('改報名：晚上已經記有來的不會變成請假，照扣一堂', async () => {
    await addDay(PAST);
    const enrollment = await enroll('active');
    await q(
      'insert into session_packs (org_id, enrollment_id, purchased_count) values ($1, $2, 10)',
      [ctx.orgId, enrollment],
    );
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status)
       values ($1, $2, $3, 'present'), ($1, $4, $3, 'on_leave')`,
      [ctx.orgId, lesson['晚'], fx.kid, lesson['中午']],
    );
    await addLeave(PAST, '08:00', '12:00');
    await send('PATCH', `/api/enrollments/${enrollment}`, { notes: '改備註' });
    expect(await records()).toEqual({ 早: 'on_leave', 中午: 'on_leave', 晚: 'present' });
    const packs = await send('GET', `/api/session-packs?enrollmentId=${enrollment}`);
    expect(packs['summary'].deducted).toBe(1);
  });

  it('勾了別班某一堂的假：同一天這班的堂都不寫', async () => {
    await addDay(NEXT);
    const bound = await addLesson('別班晚', NEXT, '18:30', '20:00', fx.other);
    const enrollment = await enroll('active');
    const leave = await addLeave(NEXT, null, null);
    await q(
      'insert into leave_request_sessions (org_id, leave_request_id, session_id) values ($1, $2, $3)',
      [ctx.orgId, leave, bound],
    );
    await send('PATCH', `/api/enrollments/${enrollment}`, { notes: '改備註' });
    expect(await records()).toEqual({});
  });

  it('早上請假、14:00 停權、16:00 恢復：晚上照卡補有來，不寫請假', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const clock = (time: string) => {
      const at = `${PAST}T${time}:00+08:00`;
      vi.setSystemTime(at);
      return at;
    };
    await addLesson('早', PAST, '09:00', '11:00');
    await addLesson('晚', PAST, '19:00', '21:00');
    const enrollment = await enroll('active');
    await addLeave(PAST, '08:00', '12:00');

    // 資料庫的時刻記現在，改成要的那一刻
    const tapped = clock('13:00');
    await send('POST', '/api/daily-checkins', {
      studentId: fx.kid,
      campusId: fx.campus,
      checkinDate: PAST,
    });
    await q('update daily_checkins set checked_in_at = $2 where org_id = $1', [ctx.orgId, tapped]);
    const suspended = clock('14:00');
    await send('POST', `/api/enrollments/${enrollment}/suspension`, { reason: '出國' });
    await q('update enrollment_pauses set started_at = $2 where enrollment_id = $1', [
      enrollment,
      suspended,
    ]);
    expect((await records())['晚']).toBeUndefined();
    clock('16:00');
    await send('POST', `/api/enrollments/${enrollment}/resume`, {
      invoices: [],
      newInvoicesTotal: 0,
      note: null,
    });
    expect(await records()).toEqual({ 早: 'on_leave', 晚: 'present' });
  });

  it('對照：沒寫時段的假照舊蓋整天', async () => {
    await addDay(NEXT);
    const enrollment = await enroll('active');
    await addLeave(NEXT, null, null);
    await send('PATCH', `/api/enrollments/${enrollment}`, { notes: '改備註' });
    expect(await records()).toEqual({ 早: 'on_leave', 中午: 'on_leave', 晚: 'on_leave' });
  });
});
