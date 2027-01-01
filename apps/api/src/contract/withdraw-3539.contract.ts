import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeCardCode } from '../lib/checkin-cards';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { alreadyBilledViaSql } from '../lib/billing-run-sql';
import { addDaysToDateString } from '../lib/taipei-date';
import { withdrawWithSettlement } from '../lib/withdraw-settlement';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * 繳過錢、還沒開始上的人要有路可以離開（#3539），對真的本機 PostgREST＋Postgres 跑。
 * 移除因為收過錢或有出席而擋的，退班就要選得到「一堂都不上」；移除不擋的，退班就不給選。
 * 「一堂都不上」送旗標 `noClass`，日期由伺服器在送出當下算成昨天。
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
const CARD = 'CK1-DDDDCCCCBBBBAAAA';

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

run('繳過錢、還沒開始上的人（#3539）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const later = (n: number) => addDaysToDateString(today, n);
  const START = later(10);
  const YESTERDAY = later(-1);
  const fx = { campus: '', klass: '', student: '', period: '' };

  const send = async (path: string, method: string, body?: unknown) => {
    const res = await app.request(
      `/api/enrollments/${path}`,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
  };

  /** 那期 10 天後開始、有兩堂、學費 3,000；`from` 報名開始日、`paid` 已繳多少 */
  const enrolled = async ({ paid = 3000, from = START } = {}) => {
    const enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'period', 3000, $4)`,
      [ctx.orgId, fx.klass, fx.student, from],
    );
    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $3, $4)`,
      [ctx.orgId, fx.student, today, ctx.userId],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, billing_period_id)
       values ($1, 'tuition', 3000, $2, $3)`,
      [invoice, enrollment, fx.period],
    );
    if (paid > 0) await record(invoice, paid);
    return { enrollment, invoice };
  };
  const record = (invoice: string, amount: number, kind = 'payment') =>
    q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, $3, $4, $5, 'cash', $6)`,
      [ctx.orgId, invoice, kind, amount, today, ctx.userId],
    );
  const addSession = async (date: string, start = '10:00', end = '11:00') => {
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, $3, $4, $5)`,
      [ctx.orgId, date, start, end, fx.campus],
    );
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, $4, $5, 'scheduled', 'unassigned', $6)`,
      [ctx.orgId, fx.klass, date, start, end, event],
    );
    return event;
  };
  /** 今天晚上的課，早上就刷過卡：出席先記了，課還沒開始 */
  const scannedForTonight = async () => {
    const event = await addSession(today, '23:58', '23:59');
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       values ($1, $2, $3, 'present', 'admin')`,
      [ctx.orgId, event, fx.student],
    );
  };
  const quote = (id: string, qs = '') => send(`${id}/withdrawal${qs}`, 'GET');
  /** 一堂都不上：照試算送，每張少收 `waive`（null＝全部照收） */
  const leave = async (id: string, waive: number | null, body: object = {}) => {
    const { data } = (await quote(id, '?noClass=true')).body;
    return send(`${id}/withdrawal`, 'POST', {
      noClass: true,
      reason: '搬家',
      keepNote: '還沒開始上',
      invoices: (data?.invoices ?? []).map((i: any) => ({
        id: i.id,
        waive,
        total: i.amount + i.othersAmount,
        netPaid: i.netPaid,
      })),
      unbilled: [],
      cancelMeals: [],
      ...body,
    });
  };
  const stateOf = async (id: string) =>
    (
      await q<{ status: string; effective_to: string | null }>(
        'select status::text, effective_to::text from enrollments where id = $1',
        [id],
      )
    )[0]!;

  const clear = async () => {
    for (const table of [
      'session_waivers',
      'attendance_records',
      'daily_checkins',
      'checkin_cards',
      'session_packs',
      'invoices',
      'enrollments',
      'sessions',
      'events',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  };

  beforeAll(async () => {
    // 時鐘停在今天中午：23:58 的課才永遠「還沒開始」，深夜跑也一樣（#3711）。
    // 只換 Date，計時器照走（連線要用）
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T12:00:00+08:00`) });
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3539 契約：開始前退班')", []);
    const org = ctx.orgId;
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [org]);
    fx.campus = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '本校', '{(2000-01-01 00:00+08,)}')",
      [org],
    );
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [org, fx.campus, subject],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '數學班')",
      [org, fx.campus, course],
    );
    fx.student = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J1')", [
      org,
    ]);
    const calendar = await one(
      "insert into billing_calendars (org_id, name) values ($1, '學期制')",
      [org],
    );
    fx.period = await one(
      `insert into billing_periods (org_id, name, start_date, end_date, calendar_id)
       values ($1, '下一期', $2, $3, $4)`,
      [org, START, later(40), calendar],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  beforeEach(async () => {
    await clear();
    for (const date of [START, later(17)]) await addSession(date);
  });

  afterAll(async () => {
    vi.useRealTimers();
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'notifications',
      'audit_logs',
      'students',
      'classes',
      'billing_periods',
      'billing_calendars',
      'courses',
      'subjects',
      'campuses',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  });

  it('移除：收過錢的叫他退班，退班就要開得起來', async () => {
    const { enrollment } = await enrolled();
    expect(await send(enrollment, 'DELETE')).toMatchObject({
      status: 409,
      body: { error: 'paid' },
    });

    const plan = await quote(enrollment);
    expect([plan.status, plan.body.error]).toEqual([200, undefined]);
    expect(plan.body.data).toMatchObject({
      startDay: START,
      noClass: true,
      lastDay: YESTERDAY,
      invoices: [{ amount: 3000, netPaid: 3000, maxWaive: 3000, laterSessions: 2 }],
      unbilled: [],
    });
  });

  it('退班：一堂都沒上，財務填少收 3,000 → 帳單剩 0、可以退 3,000；整批開帳認得開過了', async () => {
    const { enrollment } = await enrolled();
    const res = await leave(enrollment, 3000);
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(res.body.data).toEqual({ lastDay: YESTERDAY, due: 0, refund: 3000, arrivalsToMark: [] });
    expect(await stateOf(enrollment)).toEqual({ status: 'withdrawal', effective_to: YESTERDAY });
    const waivers = await q<{ amount: number }>(
      'select amount::int as amount from session_waivers where enrollment_id = $1',
      [enrollment],
    );
    expect(waivers.map((w) => w.amount)).toEqual([1500, 1500]);
    const billed = await alreadyBilledViaSql(pool!, {
      orgId: ctx.orgId,
      enrollmentIds: [enrollment],
      periodMonth: null,
      billingPeriodId: fx.period,
    });
    expect([...billed]).toEqual([enrollment]);
  });

  it('只繳訂金 1,000 → 可以退 1,000；全部照收 → 還要收 2,000', async () => {
    const a = await enrolled({ paid: 1000 });
    expect((await leave(a.enrollment, 3000)).body.data).toMatchObject({ due: 0, refund: 1000 });
    // 退班後同一班可以重新報名
    const b = await enrolled({ paid: 1000 });
    expect((await leave(b.enrollment, null)).body.data).toMatchObject({ due: 2000, refund: 0 });
  });

  it.each([
    ['沒繳過、沒出席', 0, false, false, null],
    ['繳過', 3000, false, false, 'paid'],
    ['繳過又全退了', 3000, true, false, 'paid'],
    ['沒繳過，早上刷過卡、晚上才上課', 0, false, true, 'attended'],
  ] as const)(
    '移除擋「收過錢或有出席」的，退班才選得到一堂都不上：%s',
    async (_name, paid, refunded, scanned, blocked) => {
      const { enrollment, invoice } = await enrolled({ paid, from: scanned ? today : START });
      if (refunded) await record(invoice, paid, 'refund');
      if (scanned) await scannedForTonight();
      expect((await send(`${enrollment}/removal`, 'GET')).body.data.blocked?.code ?? null).toBe(
        blocked,
      );
      const plan = await quote(enrollment);
      if (blocked) {
        expect(plan.body.data).toMatchObject({ noClass: true, lastDay: YESTERDAY });
        const left = await leave(enrollment, paid > 0 ? 3000 : null);
        expect([left.status, left.body.error]).toEqual([200, undefined]);
        expect(await stateOf(enrollment)).toEqual({
          status: 'withdrawal',
          effective_to: YESTERDAY,
        });
        expect(
          await q('select 1 from attendance_records where org_id = $1', [ctx.orgId]),
        ).toHaveLength(0);
      } else {
        expect(plan).toMatchObject({ status: 400, body: { error: 'before-start' } });
        expect((await leave(enrollment, null)).status).toBe(400);
        expect((await send(enrollment, 'DELETE')).status).toBe(204);
        expect((await stateOf(enrollment)).status).toBe('void');
      }
    },
  );

  it('今天才開始、沒繳過、沒出席：不給選一堂都不上（走移除），照舊可以上完今天再退', async () => {
    const { enrollment } = await enrolled({ paid: 0, from: today });
    await addSession(today, '23:58', '23:59');
    expect((await quote(enrollment)).body.data).toMatchObject({
      startDay: null,
      noClass: false,
      lastDay: today,
    });
    expect(await leave(enrollment, null)).toMatchObject({ status: 409, body: { error: 'stale' } });
    expect((await stateOf(enrollment)).status).toBe('active');
  });

  it('過了午夜才送出：日期照送出當下算，不會被擋', async () => {
    const { enrollment, invoice } = await enrolled();
    const result = await withdrawWithSettlement(pool!, {
      orgId: ctx.orgId,
      userId: ctx.userId,
      enrollmentId: enrollment,
      today: later(1),
      now: '00:01',
      noClass: true,
      reason: '搬家',
      invoices: [{ id: invoice, waive: 3000, total: 3000, netPaid: 3000 }],
      unbilled: [],
      keepNote: '還沒開始上',
      cancelMeals: [],
    });
    expect(result).toMatchObject({ ok: true, lastDay: today });
  });

  it('已經上過課的送一堂都不上 → 409，什麼都沒改', async () => {
    const { enrollment } = await enrolled({ from: later(-5) });
    const event = await addSession(later(-3));
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       values ($1, $2, $3, 'present', 'admin')`,
      [ctx.orgId, event, fx.student],
    );
    expect(await leave(enrollment, 3000)).toMatchObject({ status: 409, body: { error: 'stale' } });
    expect(await stateOf(enrollment)).toEqual({ status: 'active', effective_to: null });
  });

  it('既不給日期也不說一堂都不上 → 400', async () => {
    const { enrollment } = await enrolled();
    expect((await leave(enrollment, 3000, { noClass: false })).status).toBe(400);
  });

  it('已經預定退班的：打開照預定那天，可以改成一堂都不上，預定一起結束', async () => {
    const { enrollment } = await enrolled();
    const planned = await send(`${enrollment}/scheduled-withdrawal`, 'PUT', {
      lastDay: later(20),
      reason: '月底不上',
      cancelMeals: [],
    });
    expect(planned.status).toBe(200);
    expect((await quote(enrollment)).body.data).toMatchObject({
      startDay: START,
      noClass: false,
      lastDay: later(20),
    });
    expect((await leave(enrollment, 3000)).body.data).toMatchObject({ refund: 3000 });
    expect(
      await q(
        'select 1 from enrollment_withdrawal_plans where enrollment_id = $1 and ended_at is null',
        [enrollment],
      ),
    ).toHaveLength(0);
  });

  it('退班當天就拒刷（預定退班到開始日前一天的話還刷得過）', async () => {
    const { enrollment } = await enrolled();
    await q('insert into checkin_cards (org_id, student_id, code) values ($1, $2, $3)', [
      ctx.orgId,
      fx.student,
      normalizeCardCode(CARD),
    ]);
    const scan = () =>
      app.request(
        '/api/daily-checkins',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            cardCode: CARD,
            checkinDate: today,
            campusId: fx.campus,
            source: 'scan',
          }),
        },
        env,
      );
    expect((await scan()).status).toBe(201);
    await q('delete from daily_checkins where org_id = $1', [ctx.orgId]);
    expect((await leave(enrollment, 3000)).status).toBe(200);
    expect((await scan()).status).toBe(403);
  });

  // 開課前先收新生的，首張開在開課那期（#3511）：退班照報名找帳單，不看哪一期
  it.each([
    ['開始日已過、有排課', true, 2],
    ['開始日已過、還沒排課', false, 0],
  ] as const)(
    '帳單掛在還沒開始的那一期也列得出、退得掉：%s',
    async (_name, scheduled, sessions) => {
      const { enrollment } = await enrolled({ from: later(-5) });
      if (!scheduled) await q('delete from sessions where org_id = $1', [ctx.orgId]);
      const { data } = (await quote(enrollment)).body;
      expect(data).toMatchObject({
        invoices: [{ periodName: '下一期', maxWaive: 3000, laterSessions: sessions }],
        unbilled: [],
      });
      const res = await send(`${enrollment}/withdrawal`, 'POST', {
        lastDay: data.lastDay,
        reason: '搬家',
        keepNote: '還沒開課',
        invoices: [{ id: data.invoices[0].id, waive: 3000, total: 3000, netPaid: 3000 }],
      });
      expect(res.body.data).toMatchObject({ due: 0, refund: 3000 });
    },
  );
});
