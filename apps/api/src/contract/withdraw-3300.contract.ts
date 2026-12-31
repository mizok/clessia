// scope-contract: PUT /api/enrollments/:id/scheduled-withdrawal
// scope-contract: DELETE /api/enrollments/:id/scheduled-withdrawal
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { applyClassEnd } from '../lib/class-end';
import { PERMISSIONS } from '../lib/permissions';
import { resumeDefault } from '../test-utils/resume-default';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString } from '../lib/taipei-date';
import { alreadyBilledViaSql } from '../lib/billing-run-sql';
import { BORROW_SEED_ADMIN, SEED_ADMIN_USER } from '../test-utils/seed-borrow';
import { withTx } from '../lib/pg-tx';
import { runDueWithdrawals } from '../lib/withdrawal-schedule';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * 退班一次處理最後上課日、未繳帳單、之後的餐（擁有者 2026-12-25 R23，#3300），對真的本機 PostgREST＋Postgres 跑。
 * 日期都以今天往回推，現在幾點不影響（課不排在今天；今天的情況另外測純函式與 #3277 的契約）。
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
  permissions: [...PERMISSIONS] as string[],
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
      set('permissions', ctx.permissions);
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

run('退班結算（#3300）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const fx = { campus: '', course: '', math: '', art: '', student: '' };

  const send = (path: string, method: string, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
  /** 預設期繳、方案沒掛期制：沒有「還沒開帳的期」，舊的帳單測試不用管它（還沒開帳的另外用月繳測） */
  const enroll = (
    klass: string,
    from = '2026-01-01',
    status = 'pending_payment',
    mode: 'period' | 'monthly' = 'period',
  ) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, $4, $6, 3000, $5)`,
      [ctx.orgId, klass, fx.student, status, from, mode],
    );
  /** 一張帳單；明細 `[類型, 金額, 報名]` */
  const bill = async (items: Array<[string, number, string | null]>) => {
    const id = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $3, $4)`,
      [ctx.orgId, fx.student, day, ctx.userId],
    );
    for (const [type, amount, enrollment] of items) {
      await q(
        'insert into invoice_items (invoice_id, type, amount, enrollment_id) values ($1, $2, $3, $4)',
        [id, type, amount, enrollment],
      );
    }
    return id;
  };
  const pay = (invoice: string, amount: number, kind = 'payment'): Promise<unknown> =>
    q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, $3, $4, $5, 'cash', $6)`,
      [ctx.orgId, invoice, kind, amount, day, ctx.userId],
    );
  const mark = async (klass: string, date: string, status: string, hour = 10) => {
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, $4, $5, $3)`,
      [ctx.orgId, date, fx.campus, `${hour}:00`, `${hour + 1}:00`],
    );
    const session = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, $5, $6, 'scheduled', 'unassigned', $4)`,
      [ctx.orgId, klass, date, event, `${hour}:00`, `${hour + 1}:00`],
    );
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       values ($1, $2, $3, $4, 'admin')`,
      [ctx.orgId, event, fx.student, status],
    );
    return session;
  };
  const quote = async (id: string, qs = '') => {
    const res = await send(`/api/enrollments/${id}/withdrawal${qs}`, 'GET');
    return { status: res.status, ...((await res.json()) as { data?: any; error?: string }) };
  };
  const withdraw = async (id: string, body: object) => {
    const res = await send(`/api/enrollments/${id}/withdrawal`, 'POST', {
      reason: '家長說不上了',
      invoices: [],
      ...body,
    });
    return { status: res.status, ...((await res.json()) as { data?: any; error?: string }) };
  };
  /**
   * 照試算送：`waive` 每張少收多少，沒寫的全部照收；還沒開帳的預設填 0；照收、少收的原因預設填好。
   * 要測對不上（409）或沒寫原因的直接用 `withdraw`
   */
  const settle = async (
    id: string,
    body: { lastDay: string } & Record<string, unknown>,
    waive: Record<string, number> = {},
  ) => {
    const qs = `?lastDay=${body.lastDay}${body['finishToday'] ? '&finishToday=true' : ''}`;
    const { data } = await quote(id, qs);
    return withdraw(id, {
      keepNote: '家長要求',
      unbilled: data.unbilled.map((u: any) => ({
        periodMonth: u.periodMonth,
        billingPeriodId: u.billingPeriodId,
        amount: 0,
      })),
      ...body,
      invoices: data.invoices.map((i: any) => ({
        id: i.id,
        waive: waive[i.id] ?? null,
        total: i.amount + i.othersAmount,
        netPaid: i.netPaid,
      })),
    });
  };
  const refundOptions = async (invoice: string, enrollment: string) =>
    (
      (await (
        await send(`/api/invoices/${invoice}/refund-options?enrollmentId=${enrollment}`, 'GET')
      ).json()) as { data: any }
    ).data;
  const settleAction = async (invoice: string) =>
    (
      await q<{ id: string }>(
        "select id from refund_actions where invoice_id = $1 and reason = 'withdrawal_settle'",
        [invoice],
      )
    )[0]!.id;
  const ago = (n: number) => addDaysToDateString(day, -n);
  /** 一個涵蓋 40 天前到 40 天後的期：不管今天是幾號，算出來的比例都一樣 */
  const PERIOD = { start: ago(40), end: addDaysToDateString(day, 40) };
  let period = '';
  /** 期繳學費的帳單，掛在上面那一期 */
  const termBill = async (
    enrollment: string,
    amount: number,
    others: Array<[string, number, string | null]> = [],
  ) => {
    const id = await bill([['tuition', amount, enrollment], ...others]);
    await q(
      `update invoice_items set billing_period_id = $2 where invoice_id = $1 and type = 'tuition' and enrollment_id = $3`,
      [id, period, enrollment],
    );
    return id;
  };
  const itemsOf = (invoice: string) =>
    q<{ id: string; type: string; amount: number; enrollment_id: string | null; note: string }>(
      `select id, type::text, amount::int as amount, enrollment_id, note from invoice_items
        where invoice_id = $1 order by amount desc`,
      [invoice],
    );
  const statusOf = async (table: string, id: string) =>
    (await q<{ status: string }>(`select status::text from ${table} where id = $1`, [id]))[0]!
      .status;
  const invoiceOf = async (id: string) =>
    (
      await q<{ voided: boolean; total: number }>(
        `select i.voided_at is not null as voided,
                (select coalesce(sum(amount), 0)::int from invoice_items where invoice_id = i.id) as total
           from invoices i where i.id = $1`,
        [id],
      )
    )[0]!;
  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3300 契約：退班結算')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.campus = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '本校', '{(2000-01-01 00:00+08,)}')",
      [ctx.orgId],
    );
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    for (const key of ['math', 'art'] as const) {
      fx[key] = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, fx.campus, fx.course, key],
      );
    }
    fx.student = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J1')", [
      ctx.orgId,
    ]);
    const calendar = await one(
      "insert into billing_calendars (org_id, name) values ($1, '學期制')",
      [ctx.orgId],
    );
    period = await one(
      `insert into billing_periods (org_id, name, start_date, end_date, calendar_id)
       values ($1, '這一期', $2, $3, $4)`,
      [ctx.orgId, PERIOD.start, PERIOD.end, calendar],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of [
      // 先於堂與帳單（兩邊都 RESTRICT）；refund_actions 跟著帳單 cascade
      'session_waivers',
      'meal_records',
      'attendance_records',
      'daily_checkins',
      'payment_reports',
      'enrollment_requests',
      'renewal_requests',
      'trial_requests',
      'session_packs',
      'enrollment_end_snapshots',
      'class_end_runs',
      'sessions',
      'events',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    // 連明細、收款一起（cascade）；先於報名，作廢的明細不能被改成沒有報名
    await q('delete from invoices where org_id = $1', [ctx.orgId]);
    await q('delete from enrollments where org_id = $1', [ctx.orgId]);
  };
  beforeEach(async () => {
    ctx.permissions = [...PERMISSIONS];
    await clear();
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'notifications',
      'audit_logs',
      'staff',
      'students',
      'classes',
      'fee_templates',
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

  /** 走真的收班：留快照、取消結束日之後的課 */
  const endClass = (endDate: string) =>
    withTx(pool!, (db) =>
      applyClassEnd(db, {
        orgId: ctx.orgId,
        classId: fx.math,
        userId: ctx.userId,
        today: day,
        now: '12:00:00',
        endDate,
        deactivate: false,
        reason: '收班',
        batchId: crypto.randomUUID(),
        actorName: null,
      }),
    );

  /** 這班排四堂：20、10、5 天前與 5 天後；前兩堂來了、第三堂缺席 */
  const term = async (status = 'active') => {
    const e = await enroll(fx.math, ago(60), status);
    await mark(fx.math, ago(20), 'present');
    await mark(fx.math, ago(10), 'present');
    await mark(fx.math, ago(5), 'absent');
    await mark(fx.math, addDaysToDateString(day, 5), 'on_leave');
    return e;
  };

  it('權限：沒有財務管理的看不到試算、退不了班，停權、恢復也要（R47）；改狀態的入口不收退班', async () => {
    const e = await term();
    ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_finance');
    expect(await quote(e)).toMatchObject({ status: 403, error: 'FINANCE_REQUIRED' });
    expect(await withdraw(e, { lastDay: day })).toMatchObject({ status: 403 });
    const setStatus = async (status: string) => {
      const res = await send(`/api/enrollments/${e}/status`, 'PATCH', { status, notes: '出國' });
      return { status: res.status, error: ((await res.json()) as { error?: string }).error };
    };
    const suspend = () => send(`/api/enrollments/${e}/suspension`, 'POST', { reason: '出國' });
    expect((await suspend()).status).toBe(403);
    expect((await send(`/api/enrollments/${e}/suspension`, 'GET')).status).toBe(403);
    expect(await statusOf('enrollments', e)).toBe('active');

    // 停權中的也恢復不了（R47）；只有財務管理就兩個都可以，不用學生管理。退班一律走退班端點
    for (const status of ['withdrawal', 'suspended', 'active']) {
      expect((await setStatus(status)).status, status).toBe(400);
    }
    expect(await statusOf('enrollments', e)).toBe('active');
    ctx.permissions = ['manage_finance'];
    expect((await suspend()).status).toBe(200);
    ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_finance');
    const resume = () => resumeDefault((path, body) => send(path, 'POST', body), e);
    expect((await resume()).status).toBe(403);
    expect(await statusOf('enrollments', e)).toBe('suspended');
    ctx.permissions = ['manage_finance'];
    expect((await resume()).status).toBe(200);
    // 標失效不是錢的事，照舊看學生管理
    expect((await setStatus('void')).status).toBe(403);
    expect(await statusOf('enrollments', e)).toBe('active');
    // 恢復時補開的帳單不在這條要驗的範圍
    await q('delete from invoices where org_id = $1', [ctx.orgId]);
    expect((await quote(e)).status).toBe(200);
    expect((await withdraw(e, { lastDay: day })).status).toBe(200);
    expect(await statusOf('enrollments', e)).toBe('withdrawal');
  });

  // C(a)（計畫席 12-26，#3459）：跟班一起提前結束、班也已經結束的，錢在班級頁的結束後名單算，這裡不再算一次
  it('跟班一起提前結束、班已經結束了：試算回 class-ended；班今天才結束的照常試算', async () => {
    const e = await term();
    const [run] = await q<{ id: string }>(
      'insert into class_end_runs (org_id, class_id, end_date) values ($1, $2, $3) returning id',
      [ctx.orgId, fx.math, ago(1)],
    );
    await q(
      "insert into enrollment_end_snapshots (org_id, enrollment_id, run_id, status) values ($1, $2, $3, 'active')",
      [ctx.orgId, e, run!.id],
    );
    try {
      await q('update classes set end_date = $2 where id = $1', [fx.math, ago(1)]);
      expect(await quote(e)).toMatchObject({ status: 400, error: 'class-ended' });
      await q('update classes set end_date = $2 where id = $1', [fx.math, day]);
      expect((await quote(e)).status).toBe(200);
    } finally {
      await q('update classes set end_date = null where id = $1', [fx.math]);
    }
  });

  it('按天、班在這期中間才開課：從開課那天算起，不是從期的第一天', async () => {
    const e = await term();
    const id = await termBill(e, 6100);
    try {
      await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
      await q('update classes set start_date = $2 where id = $1', [fx.math, ago(20)]);
      expect((await quote(e)).data.invoices).toEqual([
        expect.objectContaining({ id, usage: { used: 21, total: 61, unit: 'day' } }),
      ]);
    } finally {
      await q('update classes set start_date = null where id = $1', [fx.math]);
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    }
  });

  // 審核席 12-26：要付的以報名本來的結束日為上限 —— 過了結束日才辦退班，不能比原本要付的多
  it('報名本來就到某天、過了那天才辦退班：分母到原本的結束日，課都上過、之後沒有堂，不問少收', async () => {
    const e = await term();
    await q('update enrollments set effective_to = $2 where id = $1', [e, ago(8)]);
    const id = await termBill(e, 4000);
    const r = await quote(e);
    expect(r.data.invoices).toEqual([
      expect.objectContaining({
        id,
        usage: { used: 2, total: 2, unit: 'session' },
        maxWaive: 4000,
        laterSessions: 0,
      }),
    ]);
    // 沒有可少收的：照收、不用寫原因，也不記退班的決定
    expect(
      await withdraw(e, {
        lastDay: day,
        invoices: [{ id, waive: null, total: 4000, netPaid: 0 }],
      }),
    ).toMatchObject({ status: 200, data: { due: 4000 } });
    expect(await q('select 1 from refund_actions where invoice_id = $1', [id])).toEqual([]);
  });

  // 每張帳單的分母照開立當時算（計畫席 12-26，#3459）：開完帳才收班的，被取消的堂留在分母、不付
  describe('班設了提前結束、結束前自己退班（#3459）', () => {
    const at = (n: number) => addDaysToDateString(day, n);
    afterEach(async () => {
      await q('update classes set end_date = null where id = $1', [fx.math]);
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    });
    const open = async (e: string) => {
      const { data } = await quote(e, `?lastDay=${day}`);
      return Object.fromEntries(
        data.invoices.map((i: { id: string; usage: object }) => [i.id, i.usage]),
      );
    };

    it('按堂：5 堂、收班取消 1 堂，上 3 堂（分母還是 5）', async () => {
      const e = await term();
      await mark(fx.math, at(20), 'on_leave');
      const id = await termBill(e, 5000);
      await endClass(at(8));
      expect(await open(e)).toEqual({
        [id]: { used: 3, total: 5, unit: 'session' },
      });
    });

    it('按天：這期 81 天、讀 41 天，分母不因收班變成 49 天', async () => {
      await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
      const e = await term();
      const id = await termBill(e, 5000);
      await endClass(at(8));
      expect(await open(e)).toEqual({
        [id]: { used: 41, total: 81, unit: 'day' },
      });
    });

    it('收班後才開的帳單：開的時候只有 4 堂，上 3 堂', async () => {
      const e = await term();
      await mark(fx.math, at(20), 'on_leave');
      await endClass(at(8));
      const id = await termBill(e, 4000);
      expect(await open(e)).toEqual({
        [id]: { used: 3, total: 4, unit: 'session' },
      });
    });

    it('收班後才開的帳單、按天：分母只到結束日，49 天讀 41 天', async () => {
      await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
      const e = await term();
      await endClass(at(8));
      const id = await termBill(e, 4900);
      expect(await open(e)).toEqual({
        [id]: { used: 41, total: 49, unit: 'day' },
      });
    });

    it('收兩次班：每張照開立當時的堂數，6 堂與 5 堂各上 3 堂', async () => {
      const e = await term();
      await mark(fx.math, at(20), 'on_leave');
      await mark(fx.math, at(35), 'on_leave');
      const first = await termBill(e, 6000);
      await endClass(at(25));
      const second = await termBill(e, 5000);
      await endClass(at(8));
      expect(await open(e)).toEqual({
        [first]: { used: 3, total: 6, unit: 'session' },
        [second]: { used: 3, total: 5, unit: 'session' },
      });
    });

    it('自己本來就只報到某天：那天之後、原本就沒開進帳單的堂不進分母', async () => {
      const e = await term();
      await mark(fx.math, at(12), 'on_leave');
      await mark(fx.math, at(20), 'on_leave');
      await q('update enrollments set effective_to = $2 where id = $1', [e, at(15)]);
      const id = await termBill(e, 5000);
      await endClass(at(8));
      expect(await open(e)).toEqual({
        [id]: { used: 3, total: 5, unit: 'session' },
      });
    });

    it('先開帳、再預定退班、收班把預定關掉：分母還是開帳時的 5 堂', async () => {
      const e = await term();
      await mark(fx.math, at(20), 'on_leave');
      const id = await termBill(e, 5000);
      const res = await send(`/api/enrollments/${e}/scheduled-withdrawal`, 'PUT', {
        lastDay: at(15),
        reason: '月底搬家',
      });
      expect(res.status).toBe(200);
      await endClass(at(8));
      expect(await open(e)).toEqual({
        [id]: { used: 3, total: 5, unit: 'session' },
      });
    });
  });

  // 報名那一刻用報名建立的時間（#3480 第 3 條）：先報名、還沒開始上之前才停的那堂，算在原本要付的裡
  it('先報名、開始上之前才停的那堂：在原本要付的分母裡', async () => {
    const e = await term();
    await q('update enrollments set created_at = $2 where id = $1', [
      e,
      `${ago(70)}T10:00:00+08:00`,
    ]);
    const off = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '10:00', '11:00', 'cancelled', 'unassigned')`,
      [ctx.orgId, fx.math, ago(15)],
    );
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source, created_at)
       values ($1, $2, 'cancellation', 'single', $3)`,
      [ctx.orgId, off, `${ago(65)}T10:00:00+08:00`],
    );
    const id = await termBill(e, 4000);
    const r = await quote(e);
    expect(r.data.invoices).toEqual([
      expect.objectContaining({ id, usage: expect.objectContaining({ total: 5 }) }),
    ]);
  });

  // 班結束日要傳進去：讀到班結束的人，調到班結束後的那堂照原本那天算
  it('讀到班結束的報名：調到班結束後的那堂照算在原本要付的裡', async () => {
    const e = await term();
    const end = addDaysToDateString(day, 6);
    await q('update classes set end_date = $2 where id = $1', [fx.math, end]);
    await q('update enrollments set effective_to = $2 where id = $1', [e, end]);
    const moved = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '10:00', '11:00', 'scheduled', 'unassigned')`,
      [ctx.orgId, fx.math, addDaysToDateString(day, 8)],
    );
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
       values ($1, $2, 'reschedule', 'single', $3)`,
      [ctx.orgId, moved, addDaysToDateString(day, 3)],
    );
    try {
      const id = await termBill(e, 4000);
      const r = await quote(e);
      expect(r.data.invoices).toEqual([
        expect.objectContaining({ id, usage: expect.objectContaining({ total: 5 }) }),
      ]);
    } finally {
      await q('update classes set end_date = null where id = $1', [fx.math]);
    }
  });

  it('試算：選哪一天就算到哪一天；最早到最後一次出席', async () => {
    const e = await term();
    const id = await termBill(e, 4000);
    const today = await quote(e);
    expect(today.data).toMatchObject({
      lastDay: day,
      minDay: ago(10),
      upcoming: [],
      unbilled: [],
      meals: [],
      invoices: [
        {
          id,
          type: 'tuition',
          periodName: '這一期',
          usage: { used: 3, total: 4, unit: 'session' },
          amount: 4000,
          othersAmount: 0,
          netPaid: 0,
          maxWaive: 4000,
          laterSessions: 1,
        },
      ],
    });
    // 最後上課日之後那幾堂的 id 是伺服器自己用的，不給
    expect(today.data.invoices[0]).not.toHaveProperty('later');
    const earlier = await quote(e, `?lastDay=${ago(10)}`);
    expect(earlier.data.invoices[0]).toMatchObject({
      usage: { used: 2, total: 4 },
      laterSessions: 2,
    });
    expect(await quote(e, `?lastDay=${ago(11)}`)).toMatchObject({
      status: 400,
      error: 'too-early',
    });
    expect(await quote(e, `?lastDay=${ago(61)}`)).toMatchObject({
      status: 400,
      error: 'before-start',
    });
  });

  it('少收：原明細不動、補一筆負的調整，之後那幾堂各記不收（平均分）；記一筆退班的決定；之後的缺席請假清掉，出席留著', async () => {
    const e = await term();
    const id = await termBill(e, 4000);
    expect(await settle(e, { lastDay: ago(10) }, { [id]: 2001 })).toMatchObject({
      status: 200,
      data: { lastDay: ago(10), due: 1999, refund: 0 },
    });
    expect((await itemsOf(id)).map((i) => [i.type, i.amount, i.enrollment_id, i.note])).toEqual([
      ['tuition', 4000, e, null],
      ['adjustment', -2001, e, '退班：帳單減少'],
    ]);
    const [action] = await q<{ id: string }>(
      `select id from refund_actions
        where invoice_id = $1 and reason = 'withdrawal_settle' and amount = 0 and note = '家長要求'
          and enrollment_id = $2 and after_withdrawal`,
      [id, e],
    );
    expect(action).toBeDefined();
    // 5 天前與 5 天後那兩堂：2,001 平均分（加總＝負明細），都帶這筆決定與負明細
    expect(
      await q(
        `select w.amount, w.invoice_id = $2 as same_invoice, ii.amount::int as item,
                ii.waiver_role::text as role
           from session_waivers w join invoice_items ii on ii.id = w.adjustment_item_id
          where w.enrollment_id = $1 and w.source = 'withdrawal' and w.refund_action_id = $3
          order by w.amount desc`,
        [e, id, action!.id],
      ),
    ).toEqual([
      { amount: 1001, same_invoice: true, item: -2001, role: 'waive' },
      { amount: 1000, same_invoice: true, item: -2001, role: 'waive' },
    ]);
    // 退班時的決定不能撤回，要收回就補收；有每堂紀錄的一堂一堂補（退班的不收不再擋補收）。
    // 那兩堂在最後上課日之後，退費視窗照樣要列得出來、才有〔補收〕可按（#3477 二讀）
    const opts = await refundOptions(id, e);
    expect(opts.actions.find((a: any) => a.id === action!.id)).toMatchObject({
      block: '退班時減了帳單。要加回，請在上面的堂按〔補收〕',
      rechargeable: null,
    });
    const waived = opts.sessions
      .filter((x: any) => x.waivedAmount !== null)
      .map((x: any) => ({ date: x.date, waivedAmount: x.waivedAmount }));
    expect(waived).toEqual([
      { date: ago(5), waivedAmount: 1000 },
      { date: ago(-5), waivedAmount: 1001 },
    ]);
    const revoked = await send(`/api/invoices/${id}/refunds/${action!.id}/revoke`, 'POST', {
      moneyReturned: false,
      note: '按錯',
    });
    expect(revoked.status).toBe(409);
    const later = opts.sessions.find((x: any) => x.waivedAmount === 1000);
    const recharged = await send(`/api/invoices/${id}/recharges`, 'POST', {
      enrollmentId: e,
      sessionIds: [later.id],
      note: '那堂其實有來',
    });
    expect(recharged.status).toBe(200);
    expect((await invoiceOf(id)).total).toBe(2999);
    // 記了堂的不能再整筆補收（不然同一筆補兩次）
    const whole = await send(`/api/invoices/${id}/recharges`, 'POST', {
      actionId: action!.id,
      note: '整筆補',
    });
    expect(whole.status).toBe(409);
    expect(await whole.json()).toMatchObject({ code: 'HAS_SESSIONS' });
    expect((await invoiceOf(id)).total).toBe(2999);
    // 還有一堂沒補：照舊叫他到上面的堂補收；每堂都補完才寫已加回、沒有鈕（#3578 第 8 點）
    const blockOf = async () =>
      (await refundOptions(id, e)).actions.find((a: any) => a.id === action!.id);
    expect(await blockOf()).toMatchObject({
      block: '退班時減了帳單。要加回，請在上面的堂按〔補收〕',
      rechargeable: null,
    });
    const rest = opts.sessions.find((x: any) => x.waivedAmount === 1001);
    expect(
      (
        await send(`/api/invoices/${id}/recharges`, 'POST', {
          enrollmentId: e,
          sessionIds: [rest.id],
          note: '那堂也算',
        })
      ).status,
    ).toBe(200);
    expect((await invoiceOf(id)).total).toBe(4000);
    expect(await blockOf()).toMatchObject({ block: '已加回帳單', rechargeable: null });
    expect(
      await q(
        `select status::text, effective_to::text, last_day_until, status_reason from enrollments where id = $1`,
        [e],
      ),
    ).toEqual([
      {
        status: 'withdrawal',
        effective_to: ago(10),
        last_day_until: null,
        status_reason: '家長說不上了',
      },
    ]);
    expect(
      await q('select status::text from attendance_records where org_id = $1', [ctx.orgId]),
    ).toEqual([{ status: 'present' }, { status: 'present' }]);
    // 已經退班了不能再退一次
    expect(await withdraw(e, { lastDay: ago(10) })).toMatchObject({ status: 400, error: 'closed' });
  });

  /** 家長借 seed 的固定帳號（c2：不寫 ba_*）；`run` 跑完連通知一起刪 */
  const withParent = async (run: () => Promise<void>) => {
    const [user] = await q<{ id: string }>(
      "select id from ba_user where email like '%@demo.clessia.app' order by id limit 1",
    );
    const mom = await one(
      `insert into parents (org_id, name, user_id, status) values ($1, 'p', $2, 'active')`,
      [ctx.orgId, user!.id],
    );
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      mom,
      fx.student,
    ]);
    try {
      await run();
    } finally {
      await q('delete from parent_student_relations where parent_id = $1', [mom]);
      await q('delete from notifications where org_id = $1', [ctx.orgId]);
      await q('delete from parents where id = $1', [mom]);
    }
  };
  const requestOf = (e: string, status = 'awaiting_payment') =>
    one(
      `insert into enrollment_requests (org_id, student_id, class_id, status, enrollment_id, requested_by)
       values ($1, $2, $3, $4, $5, $6)`,
      [ctx.orgId, fx.student, fx.math, status, e, ctx.userId],
    );
  const completedNotes = (r: string) =>
    q(`select 1 from notifications where org_id = $1 and dedupe_key = $2`, [
      ctx.orgId,
      `enrollment_completed:${r}`,
    ]);

  it('退班同一交易取消那筆等繳費申請（#3477）：退班當下付清、之後才付清，都不標完成、不發「報名已完成」', async () => {
    await withParent(async () => {
      // 甲：已繳 2,000，退班把帳單降到 2,000（當下就付清）
      const a = await term('pending_payment');
      const ra = await requestOf(a);
      const ia = await termBill(a, 4000);
      await pay(ia, 2000);
      expect(await settle(a, { lastDay: ago(10) }, { [ia]: 2000 })).toMatchObject({
        status: 200,
      });
      expect(await statusOf('enrollments', a)).toBe('withdrawal');
      expect(await statusOf('enrollment_requests', ra)).toBe('cancelled');
      expect(await completedNotes(ra)).toEqual([]);
      await clear();
      // 乙：繳了 500 訂金，退班降到 2,000，之後在帳單收 1,500 付清
      const b = await term('pending_payment');
      const rb = await requestOf(b);
      const ib = await termBill(b, 4000);
      await pay(ib, 500);
      expect(await settle(b, { lastDay: ago(10) }, { [ib]: 2000 })).toMatchObject({
        status: 200,
        data: { due: 1500 },
      });
      expect(await statusOf('enrollment_requests', rb)).toBe('cancelled');
      const res = await send(`/api/invoices/${ib}/payments`, 'POST', {
        amount: 1500,
        method: 'cash',
      });
      expect(res.status).toBe(201);
      expect(await statusOf('enrollments', b)).toBe('withdrawal');
      expect(await statusOf('enrollment_requests', rb)).toBe('cancelled');
      expect(await completedNotes(rb)).toEqual([]);
    });
  });

  it('退班只取消等繳費的：已完成的申請不動；還沒處理的續報結掉', async () => {
    const e = await term();
    const done = await requestOf(e, 'completed');
    const renewal = await one(
      `insert into renewal_requests (org_id, student_id, enrollment_id, requested_by, kind, detail)
       values ($1, $2, $3, $4, 'stop', '不續了')`,
      [ctx.orgId, fx.student, e, ctx.userId],
    );
    const id = await termBill(e, 4000);
    expect(await settle(e, { lastDay: ago(10) }, { [id]: 2000 })).toMatchObject({ status: 200 });
    expect(await statusOf('enrollment_requests', done)).toBe('completed');
    expect(
      await q('select status::text, resolution_note from renewal_requests where id = $1', [
        renewal,
      ]),
    ).toEqual([{ status: 'resolved', resolution_note: '家長說不上了' }]);
  });

  it('保險：報名已退班、申請卻還在等繳費（漏接的路徑），之後付清也不標完成、不發通知', async () => {
    await withParent(async () => {
      const e = await term('pending_payment');
      const id = await termBill(e, 4000);
      expect(await settle(e, { lastDay: ago(10) }, { [id]: 2000 })).toMatchObject({ status: 200 });
      const r = await requestOf(e);
      expect(
        (await send(`/api/invoices/${id}/payments`, 'POST', { amount: 2000, method: 'cash' }))
          .status,
      ).toBe(201);
      expect(await statusOf('enrollment_requests', r)).toBe('awaiting_payment');
      expect(await completedNotes(r)).toEqual([]);
    });
  });

  it('還沒開帳的月：財務填多少就當場開，0 也開（明細寫報名與月份）；整批開帳認得開過了；0 元單不讓報名轉正式、不發「報名已完成」', async () => {
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    try {
      await withParent(async () => {
        const e = await enroll(fx.math, ago(60), 'pending_payment', 'monthly');
        const r = await requestOf(e);
        const months: string[] = [];
        for (let m = `${ago(60).slice(0, 7)}-01`; m <= day;) {
          months.push(m);
          // 每個月排一堂（報名那天以前的不算）；沒有課的月不列，另外一則測。
          // 排在 00:00：試算看現在幾點，排 10:00 的話每月 1 號早上那堂還沒上到、那個月就不列（#3713）
          await mark(fx.math, m < ago(60) ? ago(60) : m, 'present', 0);
          const next = new Date(`${m}T00:00:00Z`);
          next.setUTCMonth(next.getUTCMonth() + 1);
          m = next.toISOString().slice(0, 10);
        }
        const { data } = await quote(e);
        expect(data.invoices).toEqual([]);
        expect(data.unbilled.map((u: any) => [u.periodMonth, u.billingPeriodId])).toEqual(
          months.map((m) => [m, null]),
        );
        // 每個月排了一堂：過去的月要上 1 堂；這個月後面沒排課、班也沒有固定課表＝數不到（null），
        // 跟整批開帳同一份算法（#3501 billed_sessions）
        const sessionsOf = months.map((m) => (m === months.at(-1) ? null : 1));
        expect(data.unbilled.map((u: any) => u.billedSessions)).toEqual(sessionsOf);
        // 漏填一個月：409，什麼都沒開
        expect(
          await withdraw(e, { lastDay: day, keepNote: '家長要求', unbilled: [] }),
        ).toMatchObject({ status: 409, error: 'stale' });
        const unbilled = months.map((m, i) => ({
          periodMonth: m,
          billingPeriodId: null,
          amount: i === 0 ? 0 : 1000,
        }));
        // 有填 0 的要寫原因
        expect(await withdraw(e, { lastDay: day, unbilled })).toMatchObject({
          status: 400,
          error: 'note-required',
        });
        expect(
          await withdraw(e, { lastDay: day, keepNote: '第一個月沒上幾天', unbilled }),
        ).toMatchObject({ status: 200, data: { due: 1000 * (months.length - 1) } });
        const rows = await q<{
          campus_id: string;
          amount: number;
          period_month: string;
          note: string;
          enrollment_id: string;
          billed_sessions: number | null;
          priced: boolean;
        }>(
          `select i.campus_id, ii.amount::int as amount, ii.period_month::text as period_month,
                  ii.note, ii.enrollment_id, ii.billed_sessions,
                  ii.priced_at is not null as priced
             from invoices i join invoice_items ii on ii.invoice_id = i.id
            where i.org_id = $1 and ii.type = 'tuition' order by ii.period_month`,
          [ctx.orgId],
        );
        expect(rows.map((x) => [x.period_month, x.amount])).toEqual(
          months.map((m, i) => [m, i === 0 ? 0 : 1000]),
        );
        expect(rows.every((x) => x.campus_id === fx.campus && x.enrollment_id === e)).toBe(true);
        // 當場開的學費也記下堂數與開的時間，跟整批開帳一樣（#3501）
        expect(rows.map((x) => [x.billed_sessions, x.priced])).toEqual(
          sessionsOf.map((n) => [n, true]),
        );
        // 不收的原因不進明細：明細會印在給家長的繳費通知單上（#3477 二讀）
        expect(rows[0]!.note).toBe(`退班：math ${Number(months[0]!.slice(5, 7))} 月`);
        for (const m of months) {
          const billed = await alreadyBilledViaSql(pool!, {
            orgId: ctx.orgId,
            enrollmentIds: [e],
            periodMonth: m,
            billingPeriodId: null,
          });
          expect(billed.has(e)).toBe(true);
        }
        expect(await statusOf('enrollments', e)).toBe('withdrawal');
        expect(await statusOf('enrollment_requests', r)).toBe('cancelled');
        expect(await completedNotes(r)).toEqual([]);
      });
    } finally {
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    }
  });

  it('還沒開帳：只有停課的堂不列（按天也一樣）；已經開過帳的月不列', async () => {
    const first = `${day.slice(0, 7)}-01`;
    const e = await enroll(fx.math, first, 'active', 'monthly');
    const look = async () => (await quote(e, `?lastDay=${day}`)).data;
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    try {
      const s = await mark(fx.math, first, 'present');
      await q("update sessions set status = 'cancelled' where id = $1", [s]);
      expect((await look()).unbilled).toEqual([]);
      await q("update sessions set status = 'scheduled' where id = $1", [s]);
      expect((await look()).unbilled).toMatchObject([{ periodMonth: first }]);
      const id = await bill([['tuition', 3000, e]]);
      await q('update invoice_items set period_month = $2 where invoice_id = $1', [id, first]);
      const data = await look();
      expect(data.unbilled).toEqual([]);
      expect(data.invoices.map((i: any) => i.id)).toEqual([id]);
    } finally {
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    }
  });

  it('期繳還沒開帳的那期：列出期名，財務填多少就開在那一期', async () => {
    const [cal] = await q<{ id: string }>('select id from billing_calendars where org_id = $1', [
      ctx.orgId,
    ]);
    const tpl = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id) values ($1, '期繳', 'period', 3000, $2)`,
      [ctx.orgId, cal!.id],
    );
    const e = await term();
    await q('update enrollments set fee_template_id = $2 where id = $1', [e, tpl]);
    expect((await quote(e, `?lastDay=${ago(10)}`)).data.unbilled).toMatchObject([
      { periodMonth: null, billingPeriodId: period, periodName: '這一期' },
    ]);
    expect(
      await withdraw(e, {
        lastDay: ago(10),
        keepNote: '家長要求',
        unbilled: [{ periodMonth: null, billingPeriodId: period, amount: 1500 }],
      }),
    ).toMatchObject({ status: 200, data: { due: 1500 } });
    expect(
      await q(
        `select ii.amount::int as amount, ii.billing_period_id, ii.note
           from invoice_items ii join invoices i on i.id = ii.invoice_id
          where i.org_id = $1 and ii.type = 'tuition'`,
        [ctx.orgId],
      ),
    ).toEqual([{ amount: 1500, billing_period_id: period, note: '退班：math 這一期' }]);
  });

  it('最後上課日之後有一堂停課：少收不記到那堂', async () => {
    const e = await term();
    const off = await mark(fx.math, ago(3), 'absent');
    await q("update sessions set status = 'cancelled' where id = $1", [off]);
    const id = await termBill(e, 4000);
    expect((await quote(e, `?lastDay=${ago(10)}`)).data.invoices).toMatchObject([
      { id, laterSessions: 2 },
    ]);
    expect(await settle(e, { lastDay: ago(10) }, { [id]: 2000 })).toMatchObject({ status: 200 });
    const ws = await q<{ session_id: string }>(
      'select session_id from session_waivers where enrollment_id = $1',
      [e],
    );
    expect(ws).toHaveLength(2);
    expect(ws.map((w) => w.session_id)).not.toContain(off);
  });

  it('課都上過、沒得少收的那張：硬送少收擋 400，什麼都沒寫', async () => {
    const e = await enroll(fx.math, ago(60), 'active');
    await mark(fx.math, ago(20), 'present');
    await mark(fx.math, ago(10), 'present');
    const id = await termBill(e, 4000);
    expect((await quote(e, `?lastDay=${ago(5)}`)).data.invoices).toMatchObject([
      { id, laterSessions: 0, usage: { used: 2, total: 2 } },
    ]);
    expect(
      await withdraw(e, {
        lastDay: ago(5),
        keepNote: '家長要求',
        invoices: [{ id, waive: 100, total: 4000, netPaid: 0 }],
      }),
    ).toMatchObject({ status: 400, error: 'amount-invalid' });
    expect(await statusOf('enrollments', e)).toBe('active');
    expect((await invoiceOf(id)).total).toBe(4000);
  });

  it('整筆補收：拿一般退費的 id 找不到（404）；帳單作廢後不能補（409）', async () => {
    const e = await term();
    const id = await bill([['session_pack', 3000, e]]);
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id)
       values ($1, $2, 6, $3, $4)`,
      [ctx.orgId, e, ago(30), (await itemsOf(id))[0]!.id],
    );
    expect(await settle(e, { lastDay: day }, { [id]: 1000 })).toMatchObject({ status: 200 });
    const action = await settleAction(id);
    // 堂數制沒有每堂紀錄、還沒補收：看明細加總，不是已加回（#3603 突變 A4）
    expect((await refundOptions(id, e)).actions.find((a: any) => a.id === action)).toMatchObject({
      rechargeable: 1000,
      block: '退班時減了帳單。要加回，請在上面的堂按〔補收〕',
    });
    const plain = await send(`/api/invoices/${id}/refunds`, 'POST', {
      reason: 'sessions',
      enrollmentId: e,
      amount: 100,
      method: 'cash',
      note: '少收一點',
      expected: { total: 2000, netPaid: 0 },
    });
    expect(plain.status).toBe(201);
    const { actionId: other } = (await plain.json()) as { actionId: string };
    const recharge = (actionId: string) =>
      send(`/api/invoices/${id}/recharges`, 'POST', { actionId, note: '算錯了' });
    expect((await recharge(other)).status).toBe(404);
    await q("update invoices set voided_at = now(), void_reason = '契約：作廢' where id = $1", [
      id,
    ]);
    const voided = await recharge(action);
    expect(voided.status).toBe(409);
    expect(await voided.json()).toMatchObject({ code: 'VOIDED' });
  });

  it('整筆補收：補收前本來就欠（沒繳過），不發「帳單有更正」（#3519）', async () => {
    await withParent(async () => {
      const e = await term();
      const id = await bill([['session_pack', 3000, e]]);
      await q(
        `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id)
         values ($1, $2, 6, $3, $4)`,
        [ctx.orgId, e, ago(30), (await itemsOf(id))[0]!.id],
      );
      expect(await settle(e, { lastDay: day }, { [id]: 1000 })).toMatchObject({ status: 200 });
      const action = await settleAction(id);
      const recharged = await send(`/api/invoices/${id}/recharges`, 'POST', {
        actionId: action,
        note: '算錯了',
      });
      expect(recharged.status).toBe(200);
      expect((await invoiceOf(id)).total).toBe(3000);
      expect(
        await q(
          `select 1 from notifications where org_id = $1 and dedupe_key like 'refund_revoked:%'`,
          [ctx.orgId],
        ),
      ).toEqual([]);
    });
  });

  it('堂數制在讀、堂數剛好用完：只填金額也擋（只有已退班的才能只填金額）', async () => {
    const e = await term();
    const id = await bill([['session_pack', 1500, e]]);
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id)
       values ($1, $2, 3, $3, $4)`,
      [ctx.orgId, e, ago(30), (await itemsOf(id))[0]!.id],
    );
    expect((await refundOptions(id, e)).packRemaining).toBe(0);
    const res = await send(`/api/invoices/${id}/refunds`, 'POST', {
      reason: 'sessions',
      enrollmentId: e,
      amount: 100,
      method: 'cash',
      note: '只填金額',
      expected: { total: 1500, netPaid: 0 },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: '堂數制要填退幾堂' });
    expect((await invoiceOf(id)).total).toBe(1500);
  });

  it('堂數制還有剩堂：在讀、或已退班沒收回的，只填金額都擋（要填退幾堂）', async () => {
    const e = await term();
    const id = await bill([['session_pack', 3000, e]]);
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id)
       values ($1, $2, 6, $3, $4)`,
      [ctx.orgId, e, ago(30), (await itemsOf(id))[0]!.id],
    );
    const amountOnly = () =>
      send(`/api/invoices/${id}/refunds`, 'POST', {
        reason: 'sessions',
        enrollmentId: e,
        amount: 100,
        method: 'cash',
        note: '只填金額',
        expected: { total: 3000, netPaid: 0 },
      });
    for (const when of ['在讀', '已退班']) {
      if (when === '已退班') {
        expect(await settle(e, { lastDay: day })).toMatchObject({ status: 200 });
        expect((await refundOptions(id, e)).packRemaining).toBeGreaterThan(0);
      }
      const res = await amountOnly();
      expect(res.status, when).toBe(400);
      expect(await res.json()).toMatchObject({ error: '堂數制要填退幾堂' });
    }
    expect((await invoiceOf(id)).total).toBe(3000);
  });

  it('還沒開帳、那個月一堂課都沒有：不列', async () => {
    const first = `${day.slice(0, 7)}-01`;
    const e = await enroll(fx.math, first, 'active', 'monthly');
    expect((await quote(e)).data.unbilled).toEqual([]);
    // 00:00 那堂：今天是 1 號時，任何時間都已經開始（#3713）
    await mark(fx.math, first, 'present', 0);
    expect((await quote(e)).data.unbilled).toMatchObject([{ periodMonth: first }]);
  });

  it('同一張帳單 B 班先退過費、A 班再退班：B 那筆照樣撤得回（退班時的決定不算之後的退費，#3477 二讀）', async () => {
    const a = await term();
    const b = await enroll(fx.art, ago(60));
    const id = await termBill(a, 4000, [['tuition', 1200, b]]);
    await pay(id, 5200);
    const refunded = await send(`/api/invoices/${id}/refunds`, 'POST', {
      reason: 'sessions',
      enrollmentId: b,
      amount: 200,
      method: 'cash',
      note: '美術少上一堂',
      expected: { total: 5200, netPaid: 5200 },
    });
    expect(refunded.status).toBe(201);
    const [bAction] = await q<{ id: string }>(
      "select id from refund_actions where invoice_id = $1 and reason = 'sessions'",
      [id],
    );
    expect(await settle(a, { lastDay: ago(10) })).toMatchObject({ status: 200 });
    expect(
      (await refundOptions(id, b)).actions.find((x: any) => x.id === bAction!.id).block,
    ).toBeNull();
    const revoked = await send(`/api/invoices/${id}/refunds/${bAction!.id}/revoke`, 'POST', {
      moneyReturned: false,
      note: '按錯班',
    });
    expect(revoked.status).toBe(200);
    expect(await invoiceOf(id)).toEqual({ voided: false, total: 5200 });
  });

  it('同一張帳單 A 班少收、讓 B 班付清：B 轉正式、申請完成，「報名已完成」只發一次', async () => {
    await withParent(async () => {
      const a = await term();
      const b = await enroll(fx.art, ago(60), 'pending_payment');
      const rb = await one(
        `insert into enrollment_requests (org_id, student_id, class_id, status, enrollment_id, requested_by)
         values ($1, $2, $3, 'awaiting_payment', $4, $5)`,
        [ctx.orgId, fx.student, fx.art, b, ctx.userId],
      );
      const id = await termBill(a, 4000, [['tuition', 1200, b]]);
      await pay(id, 4000);
      const report = await one(
        `insert into payment_reports (org_id, invoice_id, student_id, last5, amount) values ($1, $2, $3, '12345', 1200)`,
        [ctx.orgId, id, fx.student],
      );
      expect(await settle(a, { lastDay: ago(10) }, { [id]: 1200 })).toMatchObject({
        status: 200,
        data: { due: 0, refund: 0 },
      });
      expect(await statusOf('enrollments', a)).toBe('withdrawal');
      expect(await statusOf('enrollments', b)).toBe('active');
      expect(await statusOf('enrollment_requests', rb)).toBe('completed');
      await vi.waitFor(async () => expect(await completedNotes(rb)).toHaveLength(1));
      // 待對帳的轉帳回報：不用再收了所以結案（confirmed），但錢沒進來，不發「確認收到」
      expect(await statusOf('payment_reports', report)).toBe('confirmed');
      expect(
        await q(`select 1 from notifications where org_id = $1 and dedupe_key = $2`, [
          ctx.orgId,
          `payment_confirmed:${report}`,
        ]),
      ).toEqual([]);
    });
  });

  it('全部照收後想退：走一般退費不被擋，只填金額（最後上課日之後的堂不列）；照收不寫每堂紀錄', async () => {
    const e = await term();
    const id = await termBill(e, 4000);
    await pay(id, 4000);
    expect(await settle(e, { lastDay: ago(10) })).toMatchObject({
      status: 200,
      data: { due: 0, refund: 0 },
    });
    expect(await q('select 1 from session_waivers where enrollment_id = $1', [e])).toEqual([]);
    const action = await settleAction(id);
    const opts = await refundOptions(id, e);
    expect(opts.actions.find((a: any) => a.id === action)).toMatchObject({
      block: '退班時決定照收',
      rechargeable: null,
    });
    expect(opts.sessions.every((x: any) => x.date <= ago(10))).toBe(true);
    const res = await send(`/api/invoices/${id}/refunds`, 'POST', {
      reason: 'sessions',
      enrollmentId: e,
      amount: 500,
      method: 'cash',
      note: '退班後再退一點',
      expected: { total: 4000, netPaid: 4000 },
    });
    expect(res.status).toBe(201);
    expect(await invoiceOf(id)).toEqual({ voided: false, total: 3500 });
  });

  it('已退班、剩 0 堂的堂數制：只填金額就能退', async () => {
    const e = await term();
    const id = await bill([['session_pack', 1500, e]]);
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id)
       values ($1, $2, 3, $3, $4)`,
      [ctx.orgId, e, ago(30), (await itemsOf(id))[0]!.id],
    );
    await pay(id, 1500);
    // 3 堂都用掉了：沒有可少收的，照收
    expect((await quote(e)).data.invoices).toMatchObject([
      { id, usage: { used: 3, total: 3 }, laterSessions: 0 },
    ]);
    expect(await settle(e, { lastDay: day })).toMatchObject({ status: 200 });
    expect((await refundOptions(id, e)).packRemaining).toBe(0);
    const refund = (amount: number) =>
      send(`/api/invoices/${id}/refunds`, 'POST', {
        reason: 'sessions',
        enrollmentId: e,
        amount,
        method: 'cash',
        note: '最後一堂沒教完',
        expected: { total: 1500, netPaid: 1500 },
      });
    // 上限照舊是這班在這張剩下的學費（1,500），退的錢不超過已繳
    const over = await refund(1501);
    expect(over.status).toBe(409);
    expect((await over.json()) as object).toMatchObject({
      error: '超過上限（這班在這張帳單剩下的學費，或那一項的錢）',
    });
    expect(await invoiceOf(id)).toEqual({ voided: false, total: 1500 });
    expect((await refund(300)).status).toBe(201);
    expect(await invoiceOf(id)).toEqual({ voided: false, total: 1200 });
  });

  it('全部照收、整張少收：前者帳單不動、不寫每堂 0 元列，後者降到 0 但帳單留著', async () => {
    for (const waive of [null, 4000]) {
      await clear();
      const e = await term();
      const id = await termBill(e, 4000);
      expect(await settle(e, { lastDay: day }, waive ? { [id]: waive } : {})).toMatchObject({
        status: 200,
        data: { due: 4000 - (waive ?? 0) },
      });
      expect(await invoiceOf(id)).toEqual({ voided: false, total: 4000 - (waive ?? 0) });
      expect(await itemsOf(id)).toHaveLength(waive ? 2 : 1);
      expect((await q('select 1 from session_waivers where enrollment_id = $1', [e])).length).toBe(
        waive ? 1 : 0,
      );
    }
  });

  it('還有可少收的：全部照收、少收都要寫原因；少收不能比之後的堂數少、不能超過這班剩的學費', async () => {
    const e = await term();
    const id = await termBill(e, 4000);
    const go = (waive: number | null, keepNote: string | null = '家長要求') =>
      withdraw(e, {
        lastDay: ago(10),
        keepNote,
        invoices: [{ id, waive, total: 4000, netPaid: 0 }],
      });
    expect(await go(null, null)).toMatchObject({ status: 400, error: 'note-required' });
    expect(await go(1000, '  ')).toMatchObject({ status: 400, error: 'note-required' });
    // 之後還有 2 堂：每堂至少 1 元
    expect(await go(1)).toMatchObject({ status: 400, error: 'amount-invalid' });
    expect(await go(4001)).toMatchObject({ status: 400, error: 'amount-invalid' });
    // 超過金額欄上限（int4 寫不進去）：驗證就擋，不到 DB
    expect((await go(2_147_483_648)).status).toBe(400);
    expect(
      (
        await withdraw(e, {
          lastDay: ago(10),
          keepNote: '家長要求',
          invoices: [{ id, waive: null, total: 4000, netPaid: 0 }],
          unbilled: [
            { periodMonth: `${day.slice(0, 7)}-01`, billingPeriodId: null, amount: 2_147_483_648 },
          ],
        })
      ).status,
    ).toBe(400);
    expect(await statusOf('enrollments', e)).toBe('active');
    expect((await invoiceOf(id)).total).toBe(4000);
    expect(await go(2)).toMatchObject({ status: 200 });
  });

  it('課都上過的舊帳單：上的＝全部；一堂都還沒上的：0', async () => {
    const e = await term();
    const month = (n: number) => {
      const d = new Date(`${day.slice(0, 7)}-01T00:00:00Z`);
      d.setUTCMonth(d.getUTCMonth() + n);
      return d.toISOString().slice(0, 10);
    };
    // 上個月有來上過課；沒人上過、班又還沒開課的那期是 0（#3529）
    await mark(fx.math, `${month(-1).slice(0, 7)}-28`, 'present');
    // 兩個月前還沒報名滿整月也沒關係：分母只算這筆報名在的那幾天
    const old = await bill([['tuition', 3000, e]]);
    const next = await bill([['tuition', 3000, e]]);
    await q('update invoice_items set period_month = $2 where invoice_id = $1', [old, month(-1)]);
    await q('update invoice_items set period_month = $2 where invoice_id = $1', [next, month(2)]);
    const { data } = await quote(e);
    const of = (id: string) => data.invoices.find((i: any) => i.id === id);
    expect(of(old).usage.used).toBe(of(old).usage.total);
    expect(of(old).laterSessions).toBe(0);
    expect(of(next).usage.used).toBe(0);
  });

  it('插班的帳單已經折過：報名之前那幾堂不進分母', async () => {
    const e = await enroll(fx.math, ago(15), 'active');
    // 報名前上過的一堂（別人的課），這班整期 3 堂、他報名後 2 堂
    await mark(fx.math, ago(30), 'absent');
    await mark(fx.math, ago(10), 'present');
    await mark(fx.math, addDaysToDateString(day, 5), 'on_leave');
    const id = await termBill(e, 2000);
    expect((await quote(e)).data.invoices).toMatchObject([
      { id, usage: { used: 1, total: 2 }, laterSessions: 1 },
    ]);
  });

  it('少收上限是這班剩的學費（扣掉折扣）；同單別班的錢不動、不算進這班', async () => {
    const e = await term();
    const alone = await termBill(e, 4000, [['adjustment', -1000, null]]);
    const art = await enroll(fx.art, ago(60), 'active');
    const shared = await termBill(e, 2000, [['tuition', 1200, art]]);
    const { data } = await quote(e);
    const of = (id: string) => data.invoices.find((i: any) => i.id === id);
    expect(of(alone)).toMatchObject({ amount: 3000, maxWaive: 3000, othersAmount: 0 });
    expect(of(shared)).toMatchObject({ amount: 2000, maxWaive: 2000, othersAmount: 1200 });
    expect(await settle(e, { lastDay: day }, { [alone]: 750, [shared]: 2000 })).toMatchObject({
      status: 200,
      data: { due: 3450 },
    });
    expect((await invoiceOf(alone)).total).toBe(2250);
    expect((await invoiceOf(shared)).total).toBe(1200);
  });

  it('同單別班的折扣比別班的錢還多：減完會變負數就擋，什麼都沒寫', async () => {
    const e = await term();
    const art = await enroll(fx.art, ago(60), 'active');
    const id = await termBill(e, 3000, [
      ['tuition', 200, art],
      ['adjustment', -500, null],
    ]);
    expect(await settle(e, { lastDay: day }, { [id]: 3000 })).toMatchObject({
      status: 409,
      error: 'negative',
    });
    expect(await q('select 1 from refund_actions where invoice_id = $1', [id])).toEqual([]);
    expect(await statusOf('enrollments', e)).toBe('active');
    expect((await invoiceOf(id)).total).toBe(2700);
  });

  it('已繳清的也列、也能少收；少收後繳的比應繳多：算可退，錢走退費', async () => {
    const e = await term();
    const part = await termBill(e, 4000);
    await pay(part, 3500);
    const paid = await termBill(e, 2000);
    await pay(paid, 2000);
    const { data } = await quote(e);
    expect(Object.fromEntries(data.invoices.map((i: any) => [i.id, i.netPaid]))).toEqual({
      [part]: 3500,
      [paid]: 2000,
    });
    expect(await settle(e, { lastDay: day }, { [part]: 1000, [paid]: 500 })).toMatchObject({
      status: 200,
      data: { due: 0, refund: 1000 },
    });
    expect((await invoiceOf(part)).total).toBe(3000);
    expect((await invoiceOf(paid)).total).toBe(1500);
  });

  it('視窗開著時帳單變了、漏一張、金額對不上：409，什麼都沒寫', async () => {
    const e = await term();
    const id = await termBill(e, 4000);
    const pick = { id, waive: 1000, total: 4000, netPaid: 0 };
    for (const invoices of [
      [],
      [{ ...pick, total: 3999 }],
      [{ ...pick, netPaid: 100 }],
      [pick, pick],
    ]) {
      expect(await withdraw(e, { lastDay: day, keepNote: '家長要求', invoices })).toMatchObject({
        status: 409,
        error: 'stale',
      });
    }
    await termBill(e, 1000);
    expect(
      await withdraw(e, { lastDay: day, keepNote: '家長要求', invoices: [pick] }),
    ).toMatchObject({ status: 409 });
    expect(await statusOf('enrollments', e)).toBe('active');
    expect((await invoiceOf(id)).total).toBe(4000);
  });

  it('堂數制：先買的先用；少收的那包沒用到的堂數收掉、只寫負明細，全部照收的留著', async () => {
    const setup = async () => {
      const e = await term();
      const make = async (count: number, price: number, bought: string) => {
        const id = await bill([['session_pack', price, e]]);
        const pack = await one(
          `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id)
           values ($1, $2, $3, $4, $5)`,
          [ctx.orgId, e, count, bought, (await itemsOf(id))[0]!.id],
        );
        return { id, pack };
      };
      return { e, second: await make(4, 2000, ago(15)), first: await make(2, 1000, ago(30)) };
    };
    const packs = () =>
      q<{ id: string; n: number; back: number }>(
        'select id, purchased_count as n, released_count as back from session_packs where org_id = $1 order by purchased_at',
        [ctx.orgId],
      );
    // 到今天扣了 3 堂（來 2、缺 1）：第一包用完，第二包用 1
    const a = await setup();
    const { data } = await quote(a.e);
    expect(
      Object.fromEntries(
        data.invoices.map((i: any) => [i.id, [i.usage.used, i.usage.total, i.laterSessions]]),
      ),
    ).toEqual({ [a.first.id]: [2, 2, 0], [a.second.id]: [1, 4, 0] });
    expect(await settle(a.e, { lastDay: day }, { [a.second.id]: 1500 })).toMatchObject({
      status: 200,
      data: { due: 1500 },
    });
    expect(await q('select 1 from session_waivers where enrollment_id = $1', [a.e])).toEqual([]);
    expect(await packs()).toEqual([
      { id: a.first.pack, n: 2, back: 0 },
      { id: a.second.pack, n: 4, back: 3 },
    ]);

    // 最後上課日選第二次出席那天：第二包一堂都沒用 → 整包收回
    await clear();
    const b = await setup();
    expect(await settle(b.e, { lastDay: ago(10) }, { [b.second.id]: 2000 })).toMatchObject({
      status: 200,
    });
    expect(await packs()).toEqual([
      { id: b.first.pack, n: 2, back: 0 },
      { id: b.second.pack, n: 4, back: 4 },
    ]);

    // 全部照收：錢收了，沒用到的堂數留著
    await clear();
    const f = await setup();
    expect(await settle(f.e, { lastDay: day })).toMatchObject({ status: 200 });
    expect((await packs()).map((x) => x.back)).toEqual([0, 0]);
  });

  it('餐：最後上課日之後、那天在這間分校沒有別的課才列（別校有課：餐訂在這校照列、訂在別校不動，#3468）；取消後開過帳單的一起扣', async () => {
    const e = await term();
    const art = await enroll(fx.art, ago(60), 'active');
    void art;
    const d = (n: number) => addDaysToDateString(day, n);
    await mark(fx.art, d(5), 'on_leave');
    // 4、7 天後只在別校有課：4 天後的餐訂在這校（照列），7 天後的訂在別校（不動）。
    // 9、10 天後的餐記在別校：9 天後這校有美術課，人會來（不動）；10 天後哪一校都沒課（照列）
    const campus = await one("insert into campuses (org_id, name) values ($1, '分校')", [
      ctx.orgId,
    ]);
    const far = await one(
      `insert into classes (org_id, campus_id, course_id, name)
       select org_id, $2, course_id, '別校的班' from classes where id = $1`,
      [fx.art, campus],
    );
    await enroll(far, ago(60), 'active');
    await mark(far, d(4), 'on_leave');
    await mark(far, d(7), 'on_leave');
    await mark(fx.art, d(9), 'on_leave');
    const mealBill = await bill([['meal', 160, null]]);
    const [mealItem] = await itemsOf(mealBill);
    for (const [date, item] of [
      [ago(12), mealItem!.id],
      [ago(3), mealItem!.id],
      [d(4), null],
      [d(5), null],
      [d(6), null],
      [d(7), null],
      [d(9), null],
      [d(10), null],
      [d(11), null],
    ] as const) {
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80, $4)`,
        [ctx.orgId, fx.student, date, item],
      );
    }
    await q('update meal_records set campus_id = $2 where org_id = $1 and meal_date = any($3)', [
      ctx.orgId,
      campus,
      [d(7), d(9), d(10)],
    ]);
    await q('update meal_records set chargeable = false where org_id = $1 and meal_date = $2', [
      ctx.orgId,
      d(11),
    ]);
    // 上過課那天、5 天後（美術有課）也不列
    const { data } = await quote(e, `?lastDay=${ago(5)}`);
    expect(data.meals).toEqual([
      { date: ago(3), unitPrice: 80, invoiceId: mealBill },
      { date: d(4), unitPrice: 80, invoiceId: null },
      { date: d(6), unitPrice: 80, invoiceId: null },
      { date: d(10), unitPrice: 80, invoiceId: null },
      { date: d(11), unitPrice: 0, invoiceId: null }, // 不收費的也列（#3468）
    ]);
    expect(await withdraw(e, { lastDay: ago(5), cancelMeals: [ago(3), d(5)] })).toMatchObject({
      status: 409,
      error: 'stale',
    });
    expect(await withdraw(e, { lastDay: ago(5), cancelMeals: [ago(3)] })).toMatchObject({
      status: 200,
      data: { due: 240, refund: 0 }, // 4、6、10 天後沒勾，之後照收；11 天後不收費
    });
    expect((await invoiceOf(mealBill)).total).toBe(80);
    expect(
      await q(
        `select meal_date::text as d, ordered, invoice_item_id is not null as billed
           from meal_records where org_id = $1 order by meal_date`,
        [ctx.orgId],
      ),
    ).toEqual([
      { d: ago(12), ordered: true, billed: true },
      { d: ago(3), ordered: false, billed: false },
      { d: d(4), ordered: true, billed: false },
      { d: d(5), ordered: true, billed: false },
      { d: d(6), ordered: true, billed: false },
      { d: d(7), ordered: true, billed: false },
      { d: d(9), ordered: true, billed: false },
      { d: d(10), ordered: true, billed: false },
      { d: d(11), ordered: true, billed: false },
    ]);
  });

  it('那天只有別的學生的課、已經退掉的班、或停課的堂：不算有課，餐照列；自己別班有課才不列', async () => {
    const d = (n: number) => addDaysToDateString(day, n);
    const e = await term();
    const klass = (name: string) =>
      one(`insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)`, [
        ctx.orgId,
        fx.campus,
        fx.course,
        name,
      ]);
    const others = await klass('別人的班');
    const mate = await one("insert into students (org_id, name, grade) values ($1, '小華', 'J1')", [
      ctx.orgId,
    ]);
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 3000, $4)`,
      [ctx.orgId, others, mate, ago(60)],
    );
    await mark(others, d(8), 'on_leave');
    const left = await klass('退掉的班');
    const old = await enroll(left, ago(60), 'withdrawal');
    await q('update enrollments set effective_to = $2 where id = $1', [old, ago(1)]);
    await mark(left, d(9), 'on_leave');
    await enroll(fx.art, ago(60), 'active');
    const cancelled = await mark(fx.art, d(10), 'on_leave');
    await q("update sessions set status = 'cancelled' where id = $1", [cancelled]);
    await mark(fx.art, d(11), 'on_leave');
    for (const n of [8, 9, 10, 11]) {
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price) values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80)`,
        [ctx.orgId, fx.student, d(n)],
      );
    }
    const { data } = await quote(e, `?lastDay=${day}`);
    expect(data.meals.map((m: { date: string }) => m.date)).toEqual([d(8), d(9), d(10)]);
  });

  it('吃過、還沒開帳的餐：不問要不要取消，照收、算進總額；開過帳的、沒訂的、不收費的不算（#3402）', async () => {
    const e = await term();
    const mealBill = await bill([['meal', 80, null]]);
    await pay(mealBill, 80);
    const [item] = await itemsOf(mealBill);
    const meal = (date: string, over: { price?: number; item?: string; off?: string } = {}) =>
      q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id, ordered, chargeable)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $4, $5, $6, $7)`,
        [
          ctx.orgId,
          fx.student,
          date,
          over.price ?? 80,
          over.item ?? null,
          over.off !== 'ordered',
          over.off !== 'chargeable',
        ],
      );
    await meal(ago(8));
    await meal(ago(7), { price: 90 });
    await meal(ago(6), { item: item!.id });
    await meal(ago(9), { off: 'ordered' });
    await meal(ago(11), { off: 'chargeable' });
    await meal(day);
    await meal(addDaysToDateString(day, 1));
    const { data } = await quote(e, `?lastDay=${ago(5)}`);
    expect(data.meals.map((m: { date: string }) => m.date)).toEqual([
      day,
      addDaysToDateString(day, 1),
    ]);
    expect(data.unbilledMeals).toEqual({ count: 2, amount: 170 });
    // 預定退班（那天還沒到）：吃過沒開帳的餐到那天再算，這裡是 0
    const later = await quote(e, `?lastDay=${addDaysToDateString(day, 3)}`);
    expect(later.status).toBe(200);
    expect(later.data.unbilledMeals).toEqual({ count: 0, amount: 0 });
    // 170 ＋ 今天留著的 80；明天那餐取消
    expect(
      await withdraw(e, {
        lastDay: ago(5),
        invoices: [],
        cancelMeals: [addDaysToDateString(day, 1)],
      }),
    ).toMatchObject({ status: 200, data: { due: 250, refund: 0 } });
  });

  it('別班還在待繳費、那天有課：不列那份餐；待繳費的起訖之外照列（#3494）', async () => {
    const d = (n: number) => addDaysToDateString(day, n);
    const e = await term();
    const art = await enroll(fx.art, d(6));
    await q('update enrollments set effective_to = $2 where id = $1', [art, d(8)]);
    for (const n of [5, 6, 8, 9]) {
      await mark(fx.art, d(n), 'on_leave');
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price) values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80)`,
        [ctx.orgId, fx.student, d(n)],
      );
    }
    const { data } = await quote(e, `?lastDay=${day}`);
    expect(data.meals.map((m: { date: string }) => m.date)).toEqual([d(5), d(9)]);
  });

  it('試聽來過的那堂：不算用掉的堂數、不算最後一次出席，退班也不清掉它', async () => {
    const e = await enroll(fx.math, ago(12), 'active');
    const trial = await mark(fx.math, ago(10), 'present');
    const request = await one(
      `insert into trial_requests (org_id, student_id, course_id, class_id, status, requested_by)
       values ($1, $2, $3, $4, 'completed', $5)`,
      [ctx.orgId, fx.student, fx.course, fx.math, ctx.userId],
    );
    await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
      request,
      trial,
    ]);
    await mark(fx.math, ago(5), 'absent');
    const id = await bill([['session_pack', 2000, e]]);
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id)
       values ($1, $2, 4, $3, $4)`,
      [ctx.orgId, e, ago(12), (await itemsOf(id))[0]!.id],
    );
    expect((await quote(e)).data).toMatchObject({
      minDay: ago(12),
      invoices: [{ id, usage: { used: 1, total: 4 }, laterSessions: 0 }],
    });
    expect(await settle(e, { lastDay: ago(11) }, { [id]: 2000 })).toMatchObject({
      status: 200,
      data: { due: 0 },
    });
    // 最後上課日之後的缺席清掉，試聽那筆留著
    expect(
      await q('select status::text from attendance_records where org_id = $1', [ctx.orgId]),
    ).toEqual([{ status: 'present' }]);
  });

  it.each([1, 2])(
    '收班時系統寫的 0 元還佔著之後 2 堂中的 %i 堂（班又重開）：少收照樣平均記到兩堂',
    async (held) => {
      const e = await enroll(fx.math, ago(45), 'active');
      const id = await termBill(e, 3000);
      await mark(fx.math, ago(12), 'present');
      const later = [await mark(fx.math, ago(8), 'absent'), await mark(fx.math, ago(4), 'absent')];
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id)
         select $1, $2, unnest($3::uuid[]), 'class_end', 0, $4`,
        [ctx.orgId, e, later.slice(0, held), id],
      );
      expect((await quote(e, `?lastDay=${ago(11)}`)).data.invoices).toMatchObject([
        { id, laterSessions: 2 },
      ]);
      expect(await settle(e, { lastDay: ago(11) }, { [id]: 1000 })).toMatchObject({
        status: 200,
        data: { due: 2000 },
      });
      const rows = await q<{ session_id: string }>(
        `select session_id, source::text as source, amount from session_waivers where enrollment_id = $1`,
        [e],
      );
      expect(rows).toHaveLength(2);
      for (const session_id of later) {
        expect(rows).toContainEqual({ session_id, source: 'withdrawal', amount: 500 });
      }
    },
  );

  /** 今天的課跟現在幾點有關，直接給時間叫函式，不看機器的時鐘 */
  const planAt = async (enrollmentId: string, now: string, more: object = {}) => {
    const { planSettlement } = await import('../lib/withdraw-settlement');
    const result = await planSettlement(pool!, {
      orgId: ctx.orgId,
      enrollmentId,
      today: day,
      now,
      ...more,
    });
    return result.ok ? result.plan : result.reason;
  };

  it('今天兩堂課：都還沒開始預設昨天；上完一堂預設今天、下午那堂不算，選「上完」才算', async () => {
    const e = await enroll(fx.math, ago(60), 'active');
    await mark(fx.math, ago(10), 'present');
    await mark(fx.math, day, 'present', 10);
    // 早上刷卡會連下午那堂一起記出席；還沒上的不算來過
    await mark(fx.math, day, 'present', 14);
    const id = await termBill(e, 3000);
    const usage = (used: number) => [{ id, usage: { used, total: 3, unit: 'session' } }];

    expect(await planAt(e, '09:00')).toMatchObject({
      lastDay: ago(1),
      minDay: ago(10),
      lastDayUntil: null,
      startedToday: false,
      upcoming: ['10:00', '14:00'],
      invoices: usage(1),
    });
    // 早上就選今天＝今天的都會來上，不用再問
    expect(await planAt(e, '09:00', { lastDay: day })).toMatchObject({
      lastDayUntil: null,
      invoices: usage(3),
    });
    expect(await planAt(e, '12:00')).toMatchObject({
      lastDay: day,
      minDay: day,
      startedToday: true,
      upcoming: ['14:00'],
      invoices: usage(2),
    });
    expect(await planAt(e, '12:00', { finishToday: true })).toMatchObject({
      lastDayUntil: null,
      invoices: usage(3),
    });
    expect(await planAt(e, '12:00', { lastDay: ago(1) })).toBe('too-early');

    const { withdrawWithSettlement } = await import('../lib/withdraw-settlement');
    expect(
      await withdrawWithSettlement(pool!, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        enrollmentId: e,
        today: day,
        now: '12:00',
        lastDay: day,
        reason: '不上了',
        invoices: [{ id, waive: 1000, total: 3000, netPaid: 0 }],
        unbilled: [],
        keepNote: '家長要求',
        cancelMeals: [],
      }),
    ).toMatchObject({ ok: true, attendanceCleared: 1, due: 2000 });
    // 下午那堂在最後上課日之後：記不收
    expect(
      await q(
        "select amount from session_waivers where enrollment_id = $1 and source = 'withdrawal'",
        [e],
      ),
    ).toEqual([{ amount: 1000 }]);
    expect(
      await q('select effective_to::text, last_day_until::text from enrollments where id = $1', [
        e,
      ]),
    ).toEqual([{ effective_to: day, last_day_until: '14:00:00' }]);
  });

  // #3501 billed_sessions：退班當場開的學費跟整批開帳同一份算法（主審核席 12-27）
  const monthOf = (date: string) => `${date.slice(0, 7)}-01`;
  const unbilledSessions = (plan: any) =>
    Object.fromEntries(plan.unbilled.map((u: any) => [u.periodMonth, u.billedSessions]));
  /**
   * 這班的課排到月底（`classes.sessions_through`）。只排今天的課的話，離月底 7 天以上
   * 會被當成後面還沒排、數不出堂數（`OPEN_ENDED_DAYS`），每月 1–24 號都是空值（#3713）
   */
  const scheduledThroughMonthEnd = async <T>(klass: string, run: () => Promise<T>) => {
    const end = addDaysToDateString(monthOf(addDaysToDateString(monthOf(day), 31)), -1);
    await q('update classes set sessions_through = $2 where id = $1', [klass, end]);
    try {
      return await run();
    } finally {
      await q('update classes set sessions_through = null where id = $1', [klass]);
    }
  };
  const openedSessions = (e: string) =>
    q<{ period_month: string; billed_sessions: number | null }>(
      `select ii.period_month::text as period_month, ii.billed_sessions from invoice_items ii
        where ii.enrollment_id = $1 and ii.type = 'tuition' order by ii.period_month`,
      [e],
    );

  it('billed_sessions：下午退班、選「剩下的不上了」，晚上那堂不算（選上完才算）；當場開的明細記同一個數', () =>
    scheduledThroughMonthEnd(fx.math, async () => {
      const e = await enroll(fx.math, monthOf(day), 'active', 'monthly');
      await mark(fx.math, day, 'present', 10);
      await mark(fx.math, day, 'present', 19);
      const month = monthOf(day);
      expect(unbilledSessions(await planAt(e, '12:00'))).toEqual({ [month]: 1 });
      expect(unbilledSessions(await planAt(e, '12:00', { finishToday: true }))).toEqual({
        [month]: 2,
      });
      const { withdrawWithSettlement } = await import('../lib/withdraw-settlement');
      expect(
        await withdrawWithSettlement(pool!, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          enrollmentId: e,
          today: day,
          now: '12:00',
          lastDay: day,
          reason: '不上了',
          invoices: [],
          unbilled: [{ periodMonth: month, billingPeriodId: null, amount: 1000 }],
          keepNote: null,
          cancelMeals: [],
        }),
      ).toMatchObject({ ok: true, due: 1000 });
      expect(await openedSessions(e)).toEqual([{ period_month: month, billed_sessions: 1 }]);
    }));

  it('billed_sessions：報名自己的結束日已經過了、又選更晚的最後上課日——只數到原本的結束日（同上了幾堂的上限）', async () => {
    const prev = monthOf(addDaysToDateString(monthOf(day), -1));
    const ownEnd = addDaysToDateString(prev, 10);
    const e = await enroll(fx.math, prev, 'active', 'monthly');
    await q('update enrollments set effective_to = $2 where id = $1', [e, ownEnd]);
    await mark(fx.math, addDaysToDateString(prev, 5), 'present');
    await mark(fx.math, addDaysToDateString(prev, 15), 'absent');
    // 課排到月底（不然後面沒排課＝數不到 null）；原本的結束日之後那兩堂都不算
    await mark(fx.math, addDaysToDateString(monthOf(day), -1), 'absent');
    expect(await planAt(e, '12:00', { lastDay: day })).toMatchObject({
      unbilled: [{ periodMonth: prev, usage: { used: 1, unit: 'session' }, billedSessions: 1 }],
    });
  });

  it('billed_sessions：調課照整批開帳——上個月底那堂調到這個月，算在上個月', () =>
    scheduledThroughMonthEnd(fx.math, async () => {
      const month = monthOf(day);
      const prevEnd = addDaysToDateString(month, -1);
      const prev = monthOf(prevEnd);
      const e = await enroll(fx.math, prev, 'active', 'monthly');
      await mark(fx.math, addDaysToDateString(month, -20), 'present', 10);
      // 原本上個月最後一天的課，調到今天早上 8 點
      const moved = await mark(fx.math, day, 'present', 8);
      await q(
        `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
       values ($1, $2, 'reschedule', 'single', $3)`,
        [ctx.orgId, moved, prevEnd],
      );
      await mark(fx.math, day, 'present', 10);
      // 直接數課表日期會是上個月 1、這個月 2
      expect(unbilledSessions(await planAt(e, '12:00'))).toEqual({ [prev]: 2, [month]: 1 });
    }));

  it('billed_sessions：月中才開始收的，那個月開始收之前的課不算（只數開始收之後的）', async () => {
    const prev = monthOf(addDaysToDateString(monthOf(day), -1));
    const e = await enroll(fx.math, prev, 'active', 'monthly');
    await q('update enrollments set billing_from = $2 where id = $1', [
      e,
      addDaysToDateString(prev, 10),
    ]);
    await mark(fx.math, addDaysToDateString(prev, 5), 'present');
    await mark(fx.math, addDaysToDateString(prev, 15), 'present');
    // 課排到月底（不然後面沒排課＝數不到 null）
    await mark(fx.math, addDaysToDateString(monthOf(day), -1), 'absent');
    // 直接從月初數會是 3
    expect(unbilledSessions(await planAt(e, '12:00', { lastDay: day }))).toEqual({ [prev]: 2 });
  });

  it('今天只剩晚上那堂、這個月沒有別堂：下午退班選「不上了」，這個月不列', async () => {
    const month = monthOf(day);
    const prevEnd = addDaysToDateString(month, -1);
    const prev = monthOf(prevEnd);
    const e = await enroll(fx.math, prev, 'active', 'monthly');
    await mark(fx.math, addDaysToDateString(month, -20), 'present', 10);
    // 今天早上那堂是上個月最後一天調過來的，歸上個月；這個月只剩晚上 7 點那堂
    const moved = await mark(fx.math, day, 'present', 8);
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
       values ($1, $2, 'reschedule', 'single', $3)`,
      [ctx.orgId, moved, prevEnd],
    );
    await mark(fx.math, day, 'absent', 19);
    expect(await planAt(e, '12:00')).toMatchObject({ lastDay: day });
    expect(unbilledSessions(await planAt(e, '12:00'))).toEqual({ [prev]: 2 });
  });

  it('按天折算：這個月的課都排在最後上課日之後，這個月不列（天數算得出來也一樣）', async () => {
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    try {
      const month = monthOf(day);
      const prev = monthOf(addDaysToDateString(month, -1));
      const e = await enroll(fx.math, prev, 'active', 'monthly');
      await mark(fx.math, addDaysToDateString(month, -20), 'present');
      // 這個月最後一天的課；最後上課日選這個月 1 號
      const next = new Date(`${month}T00:00:00Z`);
      next.setUTCMonth(next.getUTCMonth() + 1);
      const monthEnd = addDaysToDateString(next.toISOString().slice(0, 10), -1);
      await mark(fx.math, monthEnd, 'absent');
      const plan = (await planAt(e, '12:00', { lastDay: month })) as any;
      expect(plan.unbilled.map((u: any) => u.periodMonth)).toEqual([prev]);
    } finally {
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    }
  });

  it('之前已經收回過幾堂：只算還能用的，再收回時加上去', async () => {
    const e = await term();
    const id = await bill([
      ['session_pack', 2000, e],
      ['adjustment', -500, e],
    ]);
    // 買 5 收回 1，剩 4 堂值 1,500；到今天用了 3 堂
    const pack = await one(
      `insert into session_packs (org_id, enrollment_id, purchased_count, released_count, purchased_at, invoice_item_id)
       values ($1, $2, 5, 1, $3, $4)`,
      [ctx.orgId, e, ago(30), (await itemsOf(id))[0]!.id],
    );
    expect((await quote(e)).data.invoices).toMatchObject([
      { usage: { used: 3, total: 4 }, amount: 1500, maxWaive: 1500 },
    ]);
    expect(await settle(e, { lastDay: day }, { [id]: 1500 })).toMatchObject({ status: 200 });
    expect(
      await q('select purchased_count, released_count from session_packs where id = $1', [pack]),
    ).toEqual([{ purchased_count: 5, released_count: 2 }]);
  });

  it('堂數制的最後一天也只算上過的那幾堂', async () => {
    const e = await enroll(fx.math, ago(60), 'active');
    await mark(fx.math, day, 'present', 10);
    await mark(fx.math, day, 'present', 14);
    const id = await bill([['session_pack', 2000, e]]);
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id)
       values ($1, $2, 4, $3, $4)`,
      [ctx.orgId, e, day, (await itemsOf(id))[0]!.id],
    );
    expect(await planAt(e, '12:00')).toMatchObject({ invoices: [{ usage: { used: 1 } }] });
    expect(await planAt(e, '12:00', { finishToday: true })).toMatchObject({
      invoices: [{ usage: { used: 2 } }],
    });
  });

  it('今天的餐：早上決定不來了，也列出來給行政決定；今天上過課就不列', async () => {
    const e = await enroll(fx.math, ago(60), 'active');
    await mark(fx.math, day, 'present', 10);
    await q(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price) values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80)`,
      [ctx.orgId, fx.student, day],
    );
    expect(await planAt(e, '09:00')).toMatchObject({ meals: [{ date: day }] });
    expect(await planAt(e, '12:00')).toMatchObject({ meals: [] });
    // 今天本來就沒有課（最後上課日是今天）也要列
    await q('update sessions set session_date = $2 where org_id = $1', [ctx.orgId, ago(1)]);
    expect(await planAt(e, '12:00')).toMatchObject({ lastDay: day, meals: [{ date: day }] });
  });

  it('按天折算的機構照天數算，寫明是天', async () => {
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    try {
      const e = await term();
      const id = await termBill(e, 8100);
      // 期間 81 天，40 天前開始，讀到今天＝41 天
      expect((await quote(e)).data.invoices).toMatchObject([
        { id, usage: { used: 41, total: 81, unit: 'day' }, maxWaive: 8100 },
      ]);
      expect(await settle(e, { lastDay: day }, { [id]: 4000 })).toMatchObject({ status: 200 });
      expect((await invoiceOf(id)).total).toBe(4100);
    } finally {
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    }
  });

  it('家長說已轉帳還沒對帳：試算會帶出來，不擋', async () => {
    const e = await term();
    const id = await termBill(e, 4000);
    await q(
      `insert into payment_reports (org_id, invoice_id, student_id, last5, amount) values ($1, $2, $3, '12345', 4000)`,
      [ctx.orgId, id, fx.student],
    );
    expect((await quote(e)).data.pendingReports).toEqual([
      { invoiceId: id, amount: 4000, last5: '12345' },
    ]);
    expect(await settle(e, { lastDay: day }, { [id]: 1000 })).toMatchObject({ status: 200 });
  });

  it('退班的同時正在收款：等收款寫完再算，金額變了就不寫', async () => {
    const e = await term();
    const id = await termBill(e, 4000);
    const cashier = await pool!.connect();
    try {
      await cashier.query('begin');
      await cashier.query('select 1 from invoices where id = $1 for update', [id]);
      const pending = withdraw(e, {
        lastDay: day,
        keepNote: '家長要求',
        invoices: [{ id, waive: 1000, total: 4000, netPaid: 0 }],
      });
      await new Promise((done) => setTimeout(done, 300));
      await cashier.query(
        `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
         values ($1, $2, 'payment', 4000, $3, 'cash', $4)`,
        [ctx.orgId, id, day, ctx.userId],
      );
      await cashier.query('commit');
      expect(await pending).toMatchObject({ status: 409, error: 'stale' });
    } finally {
      await cashier.query('rollback').catch(() => undefined);
      cashier.release();
    }
    expect((await invoiceOf(id)).total).toBe(4000);
    expect(await statusOf('enrollments', e)).toBe('active');
  });

  describe('預定退班（#3405）', () => {
    const LAST = addDaysToDateString(day, 6);
    const AFTER = addDaysToDateString(day, 7);
    const schedule = async (id: string, body: object = {}) => {
      const res = await send(`/api/enrollments/${id}/scheduled-withdrawal`, 'PUT', {
        lastDay: LAST,
        reason: '月底搬家',
        ...body,
      });
      return { status: res.status, ...((await res.json()) as { data?: any; error?: string }) };
    };
    const cancel = async (id: string) => {
      const res = await send(`/api/enrollments/${id}/scheduled-withdrawal`, 'DELETE');
      return { status: res.status, ...((await res.json()) as { data?: any; error?: string }) };
    };
    const rowOf = async (id: string) => {
      const res = await send(`/api/enrollments?studentId=${fx.student}`, 'GET');
      const { data } = (await res.json()) as { data: Array<Record<string, unknown>> };
      const { status, effectiveTo, scheduledWithdrawal } = data.find((e) => e['id'] === id)!;
      return { status, effectiveTo, scheduledWithdrawal };
    };
    const runDue = (today: string) =>
      withTx(pool!, (db) => runDueWithdrawals(db, today, [ctx.orgId]));
    const meal = (date: string, item: string | null = null) =>
      q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80, $4)`,
        [ctx.orgId, fx.student, date, item],
      );
    const orderedMeals = async () =>
      (
        await q<{ d: string }>(
          `select meal_date::text as d from meal_records where org_id = $1 and ordered order by 1`,
          [ctx.orgId],
        )
      ).map((m) => m.d);
    /** 把「今天」撥到預定日的隔天中午 */
    const goAfter = () =>
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${AFTER}T12:00:00+08:00`) });
    afterEach(() => vi.useRealTimers());

    it('等繳費的申請：預定當下不動，到期轉退班時取消；到期後收款不發「報名已完成」（#3477）', async () => {
      await withParent(async () => {
        const e = await term('pending_payment');
        const r = await requestOf(e);
        const id = await termBill(e, 4000);
        expect(await schedule(e)).toMatchObject({ status: 200 });
        expect(await statusOf('enrollment_requests', r)).toBe('awaiting_payment');
        await runDue(AFTER);
        expect(await statusOf('enrollments', e)).toBe('withdrawal');
        expect(await statusOf('enrollment_requests', r)).toBe('cancelled');
        const res = await send(`/api/invoices/${id}/payments`, 'POST', {
          amount: 4000,
          method: 'cash',
        });
        expect(res.status).toBe(201);
        expect(await statusOf('enrollments', e)).toBe('withdrawal');
        expect(await statusOf('enrollment_requests', r)).toBe('cancelled');
        expect(await completedNotes(r)).toEqual([]);
      });
    });

    it('只定日期：帳單與開過帳的餐不動，還沒開帳的餐照勾的取消；名單標得出來', async () => {
      const e = await term();
      const id = await termBill(e, 4000);
      const mealBill = await bill([['meal', 80, null]]);
      const [item] = await itemsOf(mealBill);
      const d = (n: number) => addDaysToDateString(day, n);
      await meal(day);
      await meal(d(3));
      await meal(d(8), item!.id);
      await meal(d(9));
      await meal(d(10));

      const { data } = await quote(e, `?lastDay=${LAST}`);
      expect(data).toMatchObject({ maxDay: null, scheduled: null, invoices: [], unbilled: [] });
      expect(data.meals.map((m: { date: string }) => m.date)).toEqual([d(8), d(9), d(10)]);

      // 開進帳單的那餐要等算帳時再取消
      expect(await schedule(e, { cancelMeals: [d(8)] })).toMatchObject({ status: 409 });
      expect(await rowOf(e)).toMatchObject({ effectiveTo: null, scheduledWithdrawal: null });
      expect(await schedule(e, { cancelMeals: [d(9)] })).toMatchObject({
        status: 200,
        data: { shortBilledTo: null },
      });

      expect(await rowOf(e)).toEqual({
        status: 'active',
        effectiveTo: LAST,
        scheduledWithdrawal: { lastDay: LAST, reason: '月底搬家' },
      });
      expect(await orderedMeals()).toEqual([day, d(3), d(8), d(10)]);
      expect((await invoiceOf(id)).total).toBe(4000);
      expect((await invoiceOf(mealBill)).total).toBe(80);
      // 再打開就是原本的預定
      expect((await quote(e)).data).toMatchObject({
        lastDay: LAST,
        scheduled: { lastDay: LAST, reason: '月底搬家', due: false },
      });
      // 還沒到的日期不能直接算帳
      expect(await withdraw(e, { lastDay: LAST })).toMatchObject({ status: 400, error: 'future' });
    });

    it('擋：不是未來、晚於班級結束日、沒有財務管理', async () => {
      const e = await term();
      expect(await schedule(e, { lastDay: day })).toMatchObject({
        status: 400,
        error: 'not-future',
      });
      await q('update classes set end_date = $2 where id = $1', [
        fx.math,
        addDaysToDateString(day, 5),
      ]);
      try {
        expect((await quote(e)).data.maxDay).toBe(addDaysToDateString(day, 5));
        expect(await schedule(e)).toMatchObject({ status: 400, error: 'too-late' });
      } finally {
        await q('update classes set end_date = null where id = $1', [fx.math]);
      }
      ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_finance');
      expect(await schedule(e)).toMatchObject({ status: 403 });
      expect(await cancel(e)).toMatchObject({ status: 403 });
      expect(await rowOf(e)).toMatchObject({ effectiveTo: null, scheduledWithdrawal: null });
      // 只有財務管理就夠，不用學生管理
      ctx.permissions = ['manage_finance'];
      expect(await schedule(e)).toMatchObject({ status: 200 });
      expect((await cancel(e)).status).toBe(200);
    });

    it('只管別校或沒被指派分校的：定不了、取消不了，404', async () => {
      const e = await term();
      expect(await schedule(e)).toMatchObject({ status: 200 });
      try {
        for (const scope of [['00000000-0000-4000-8000-0000000000ff'], []]) {
          ctx.campusScope = scope;
          expect((await schedule(e, { lastDay: addDaysToDateString(day, 3) })).status).toBe(404);
          expect((await cancel(e)).status).toBe(404);
        }
        ctx.campusScope = [fx.campus];
        expect(await rowOf(e)).toMatchObject({ effectiveTo: LAST });
        expect((await cancel(e)).status).toBe(200);
      } finally {
        ctx.campusScope = null;
      }
    });

    it('改日期、取消預定：結束日還原；預定期間開的學費只算到那天，會提醒補收', async () => {
      const e = await term();
      const original = addDaysToDateString(day, 90);
      await q('update enrollments set effective_to = $2 where id = $1', [e, original]);
      expect(await cancel(e)).toMatchObject({ status: 400, error: 'no-plan' });
      expect(await schedule(e)).toMatchObject({ status: 200 });
      await termBill(e, 1000);
      const later = addDaysToDateString(day, 20);
      const sooner = addDaysToDateString(day, 3);
      expect(await schedule(e, { lastDay: sooner })).toMatchObject({
        data: { shortBilledTo: null },
      });
      expect(await schedule(e)).toMatchObject({ data: { shortBilledTo: null } });
      await termBill(e, 1000);
      expect(await schedule(e, { lastDay: later })).toMatchObject({
        data: { shortBilledTo: LAST },
      });
      expect(await rowOf(e)).toMatchObject({ effectiveTo: later });
      // 往前改再取消：更早那次預定少開的還是要提醒
      await schedule(e, { lastDay: sooner });
      expect(await cancel(e)).toMatchObject({ status: 200, data: { shortBilledTo: LAST } });
      expect(await rowOf(e)).toEqual({
        status: 'active',
        effectiveTo: original,
        scheduledWithdrawal: null,
      });
    });

    it('預定期間沒開過帳單、或開了又作廢：取消不用補收', async () => {
      const e = await term();
      await termBill(e, 4000);
      await schedule(e);
      const wrong = await termBill(e, 1000);
      await q(
        `update invoices set voided_at = now(), voided_by = $2, void_reason = '開錯' where id = $1`,
        [wrong, ctx.userId],
      );
      expect(await cancel(e)).toMatchObject({ status: 200, data: { shortBilledTo: null } });
    });

    it('那天過了：自動退班、通知管得到這間分校的財務管理；再跑一次不重複', async () => {
      const other = await one("insert into campuses (org_id, name) values ($1, '別的分校')", [
        ctx.orgId,
      ]);
      // 只管別間分校的財務管理：不通知
      const [limited] = await q<{ user_id: string }>(
        `select user_id from user_roles where role = 'admin' and permissions ? 'manage_finance'
            and not permissions ? '*' and not permissions ? 'all_campuses' and ${SEED_ADMIN_USER}
          order by user_id limit 1`,
      );
      expect(limited).toBeDefined();
      // 管這間分校、但沒有財務管理：也不通知
      const [clerk] = await q<{ user_id: string }>(
        `select user_id from user_roles where role = 'admin' and not permissions ? 'manage_finance'
            and not permissions ? '*' and ${SEED_ADMIN_USER} order by user_id limit 1`,
      );
      expect(clerk).toBeDefined();
      for (const [user, campus] of [
        [ctx.userId, fx.campus],
        [limited!.user_id, other],
        [clerk!.user_id, fx.campus],
      ]) {
        const staff = await one(
          "insert into staff (org_id, user_id, status, display_name) values ($1, $2, 'active', '管理員')",
          [ctx.orgId, user],
        );
        await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [
          staff,
          campus,
        ]);
      }
      const e = await term();
      await schedule(e);
      expect(await runDue(LAST)).toBe(0);
      expect((await rowOf(e)).status).toBe('active');

      expect(await runDue(AFTER)).toBe(1);
      expect(await rowOf(e)).toEqual({
        status: 'withdrawal',
        effectiveTo: LAST,
        scheduledWithdrawal: { lastDay: LAST, reason: '月底搬家' },
      });
      expect(await runDue(AFTER)).toBe(0);
      const sent = await q<{ user_id: string; kind: string; payload: { url: string } }>(
        'select user_id, kind::text, payload from notifications where org_id = $1',
        [ctx.orgId],
      );
      expect(sent.map((n) => [n.user_id, n.kind, n.payload.url])).toEqual([
        [ctx.userId, 'withdrawal_due', `/admin/students/${fx.student}`],
      ]);
    });

    it('最後上課日當天不退，隔天才退；結束日比預定的早也一樣', async () => {
      const e = await term();
      await schedule(e);
      await q('update enrollments set effective_to = $2 where id = $1', [
        e,
        addDaysToDateString(day, 2),
      ]);
      expect(await runDue(LAST)).toBe(0);
      expect(await statusOf('enrollments', e)).toBe('active');
      await runDue(AFTER);
      expect(await statusOf('enrollments', e)).toBe('withdrawal');
    });

    it('那天過了、排程還沒跑：不能取消，預定還在', async () => {
      const e = await term();
      await schedule(e);
      goAfter();
      expect(await cancel(e)).toMatchObject({ status: 400, error: 'closed' });
      expect(await rowOf(e)).toEqual({
        status: 'active',
        effectiveTo: LAST,
        scheduledWithdrawal: { lastDay: LAST, reason: '月底搬家' },
      });
    });

    it('算帳：預定前開的分母是整期、預定後開的到那天；開過帳的餐這時才扣；算完就結掉', async () => {
      const e = await term();
      // 這期五堂：20、10、5 天前，5 天後，20 天後（退班之後）
      await mark(fx.math, addDaysToDateString(day, 20), 'on_leave');
      await q("update attendance_records set status = 'present' where org_id = $1", [ctx.orgId]);
      await q(
        `delete from attendance_records r using events ev
          where ev.id = r.event_id and r.org_id = $1 and ev.event_date > $2`,
        [ctx.orgId, LAST],
      );
      const before = await termBill(e, 5000);
      const mealBill = await bill([['meal', 80, null]]);
      const [item] = await itemsOf(mealBill);
      const mealDay = addDaysToDateString(day, 9);
      await meal(mealDay, item!.id);
      await schedule(e);
      const during = await termBill(e, 4000);
      await runDue(AFTER);

      goAfter();
      const { data } = await quote(e);
      expect(data).toMatchObject({ lastDay: LAST, maxDay: AFTER, scheduled: { due: true } });
      expect(data.invoices.map((i: { id: string; usage: object }) => [i.id, i.usage])).toEqual(
        expect.arrayContaining([
          [before, { used: 4, total: 5, unit: 'session' }],
          [during, { used: 4, total: 4, unit: 'session' }],
        ]),
      );
      // 20 天後那堂在預定那天之後：預定期間報名結束日是預定那天，一樣要列出來
      expect(data.invoices.find((i: { id: string }) => i.id === before).laterSessions).toBe(1);
      expect(data.meals).toEqual([{ date: mealDay, unitPrice: 80, invoiceId: mealBill }]);
      expect(await cancel(e)).toMatchObject({ status: 400, error: 'closed' });

      expect(
        await settle(e, { lastDay: LAST, cancelMeals: [mealDay] }, { [before]: 1000 }),
      ).toMatchObject({ status: 200, data: { due: 8000 } });
      expect((await invoiceOf(before)).total).toBe(4000);
      expect((await invoiceOf(mealBill)).total).toBe(0);
      expect(await rowOf(e)).toEqual({
        status: 'withdrawal',
        effectiveTo: LAST,
        scheduledWithdrawal: null,
      });
      expect(await quote(e)).toMatchObject({ status: 400, error: 'closed' });
    });

    // 計畫席 12-26（#3459）：自己先退班的不算跟班一起結束，班結束後照樣在這裡算帳，不回 class-ended
    it('班先設好結束日、預定退班先到期：班結束後才算帳也照常算，5 堂上 4 堂；被收班取消的那堂列不出來，只寫負明細', async () => {
      const e = await term();
      await mark(fx.math, addDaysToDateString(day, 20), 'on_leave');
      const id = await termBill(e, 5000);
      const classEnd = addDaysToDateString(day, 8);
      try {
        // 走真的收班：留快照、取消 20 天後那堂
        expect(await endClass(classEnd)).toMatchObject({
          preview: { ending: [{ enrollmentId: e }], sessions: { count: 1 } },
        });
        expect(await schedule(e)).toMatchObject({ status: 200 });
        await runDue(AFTER);

        vi.useFakeTimers({
          toFake: ['Date'],
          now: new Date(`${addDaysToDateString(day, 10)}T12:00:00+08:00`),
        });
        const r = await quote(e);
        expect(r).toMatchObject({
          status: 200,
          data: { lastDay: LAST, scheduled: { due: true } },
        });
        expect(r.data.invoices).toEqual([
          expect.objectContaining({
            id,
            usage: { used: 4, total: 5, unit: 'session' },
            laterSessions: 0,
          }),
        ]);
        expect(await settle(e, { lastDay: LAST }, { [id]: 1000 })).toMatchObject({
          status: 200,
          data: { due: 4000 },
        });
        expect((await invoiceOf(id)).total).toBe(4000);
        expect(await q('select 1 from session_waivers where enrollment_id = $1', [e])).toEqual([]);
        // 列不出堂的少收：整筆補收（討論席 12-27「每一種都要能改回來」）
        const action = await settleAction(id);
        expect(
          (await refundOptions(id, e)).actions.find((a: any) => a.id === action),
        ).toMatchObject({ rechargeable: 1000 });
        const recharge = () =>
          send(`/api/invoices/${id}/recharges`, 'POST', { actionId: action, note: '算錯了' });
        await withParent(async () => {
          // 先繳清少收後的 4,000：補收前沒欠、補收後欠 1,000 → 通知家長「帳單有更正」（#3519，同一堂一堂補收）
          await pay(id, 4000);
          const first = await recharge();
          expect(first.status).toBe(200);
          expect(await first.json()).toMatchObject({ amount: 1000 });
          expect((await invoiceOf(id)).total).toBe(5000);
          const [item] = await q<{ id: string }>(
            `select id from invoice_items where refund_action_id = $1 and waiver_role = 'recharge'`,
            [action],
          );
          const got = await q<{ payload: { title: string; body: string } }>(
            'select payload from notifications where org_id = $1 and dedupe_key = $2',
            [ctx.orgId, `refund_revoked:${item!.id}`],
          );
          expect(got.map((n) => n.payload.title)).toEqual(['帳單有更正']);
          expect(got[0]!.payload.body).not.toMatch(/退費|1,?000/);
          expect((await recharge()).status).toBe(409);
        });
        expect(
          (await refundOptions(id, e)).actions.find((a: any) => a.id === action),
        ).toMatchObject({ rechargeable: null, block: '已加回帳單' });
      } finally {
        await q('update classes set end_date = null where id = $1', [fx.math]);
      }
    });

    it('按天、班結束後才算帳：選到班結束之後那天，也只算到結束日（81 天讀 49 天）', async () => {
      const e = await term();
      const id = await termBill(e, 5000);
      await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
      try {
        await endClass(addDaysToDateString(day, 8));
        expect(await schedule(e)).toMatchObject({ status: 200 });
        await runDue(AFTER);
        const later = addDaysToDateString(day, 10);
        vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${later}T12:00:00+08:00`) });
        const r = await quote(e, `?lastDay=${later}`);
        expect(r.data.invoices).toEqual([
          expect.objectContaining({ id, usage: { used: 49, total: 81, unit: 'day' } }),
        ]);
      } finally {
        await q('update classes set end_date = null where id = $1', [fx.math]);
        await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
      }
    });

    it('沒有收班快照的預定到期：原本的結束日留著，不會被清空（#3469 重開會改它）', async () => {
      const e = await term();
      const until = addDaysToDateString(day, 30);
      await q('update enrollments set effective_to = $2 where id = $1', [e, until]);
      await schedule(e);
      await runDue(AFTER);
      expect(await statusOf('enrollments', e)).toBe('withdrawal');
      expect(
        await q(
          'select prior_effective_to::text as d from enrollment_withdrawal_plans where enrollment_id = $1',
          [e],
        ),
      ).toEqual([{ d: until }]);
    });

    it('排程正要退班時剛好把日期往後改：照新的日期，不退', async () => {
      const e = await term();
      await schedule(e);
      const clerk = await pool!.connect();
      try {
        await clerk.query('begin');
        await clerk.query('select 1 from enrollments where id = $1 for update', [e]);
        const due = runDue(AFTER);
        await new Promise((done) => setTimeout(done, 300));
        await clerk.query(
          'update enrollment_withdrawal_plans set ended_at = now() where enrollment_id = $1',
          [e],
        );
        await clerk.query('update enrollments set effective_to = $2 where id = $1', [
          e,
          addDaysToDateString(day, 30),
        ]);
        await clerk.query('commit');
        expect(await due).toBe(0);
      } finally {
        await clerk.query('rollback').catch(() => undefined);
        clerk.release();
      }
      expect(await statusOf('enrollments', e)).toBe('active');
    });

    it('有預定的提早退班：預定一起結掉', async () => {
      const e = await term();
      await schedule(e);
      expect(await withdraw(e, { lastDay: day })).toMatchObject({ status: 200 });
      expect(await rowOf(e)).toEqual({
        status: 'withdrawal',
        effectiveTo: day,
        scheduledWithdrawal: null,
      });
      expect(await runDue(AFTER)).toBe(0);
    });
  });

  describe('停權視窗（R48，#3403）', () => {
    const d = (n: number) => addDaysToDateString(day, n);
    const meal = (date: string, item: string | null = null) =>
      q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80, $4)`,
        [ctx.orgId, fx.student, date, item],
      );
    const ordered = async () =>
      (
        await q<{ d: string }>(
          'select meal_date::text as d from meal_records where org_id = $1 and ordered order by 1',
          [ctx.orgId],
        )
      ).map((r) => r.d);
    const ask = async (id: string) => {
      const res = await send(`/api/enrollments/${id}/suspension`, 'GET');
      return { status: res.status, ...((await res.json()) as { data?: any; error?: string }) };
    };
    const suspend = async (id: string, body: object) => {
      const res = await send(`/api/enrollments/${id}/suspension`, 'POST', {
        reason: '出國',
        ...body,
      });
      return { status: res.status, ...((await res.json()) as { data?: any; error?: string }) };
    };

    it('之後與今天的餐分開列；別班在讀、試聽那天不列；還沒繳的只提醒', async () => {
      const e = await term();
      const tuition = await termBill(e, 4000);
      await pay(tuition, 1000);
      await enroll(fx.art, ago(60), 'active');
      await mark(fx.art, d(2), 'on_leave');
      const trialSession = await mark(fx.art, d(3), 'on_leave');
      await q('update enrollments set effective_to = $2 where class_id = $1', [fx.art, d(2)]);
      const request = await one(
        `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
         values ($1, $2, $3, 'scheduled', $4)`,
        [ctx.orgId, fx.student, fx.course, ctx.userId],
      );
      await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
        request,
        trialSession,
      ]);
      // 今天跟 5 天後都有他自己這班的課：停權就不會來，照列
      await mark(fx.math, day, 'on_leave');
      for (const n of [-1, 0, 1, 2, 3, 5]) await meal(d(n));
      expect(await ask(e)).toMatchObject({
        status: 200,
        data: {
          today: day,
          unpaid: 3000,
          mealsAfter: [{ date: d(1) }, { date: d(5) }],
          mealsToday: [{ date: day, unitPrice: 80, invoiceId: null }],
        },
      });
      expect((await ask(e)).data.mealsAfter).toHaveLength(2);
      await q('update trial_requests set status = $2 where id = $1', [request, 'cancelled']);
      expect((await ask(e)).data.mealsAfter.map((m: any) => m.date)).toEqual([d(1), d(3), d(5)]);
    });

    it('別班還在待繳費、那天有課：停權也不列那份餐（#3494）', async () => {
      const e = await term();
      await enroll(fx.art);
      await mark(fx.art, d(2), 'on_leave');
      for (const n of [1, 2]) await meal(d(n));
      expect((await ask(e)).data.mealsAfter.map((m: any) => m.date)).toEqual([d(1)]);
    });

    it('同一天兩校都有課（#3468）：餐訂在停權那校 → 列；訂在另一校 → 不列', async () => {
      const e = await term();
      const campus = await one("insert into campuses (org_id, name) values ($1, '停權分校')", [
        ctx.orgId,
      ]);
      const far = await one(
        `insert into classes (org_id, campus_id, course_id, name)
         select org_id, $2, course_id, '停權分校的班' from classes where id = $1`,
        [fx.art, campus],
      );
      await enroll(far, ago(60), 'active');
      for (const n of [1, 2]) {
        await mark(fx.math, d(n), 'on_leave');
        await mark(far, d(n), 'on_leave');
        await meal(d(n));
      }
      await q('update meal_records set campus_id = $2 where org_id = $1 and meal_date = $3', [
        ctx.orgId,
        campus,
        d(2),
      ]);
      expect((await ask(e)).data.mealsAfter.map((m: any) => m.date)).toEqual([d(1)]);
    });

    it('停權只取消勾的：開過帳的一起扣、學費不動；恢復不訂回來', async () => {
      const e = await term();
      const tuition = await termBill(e, 4000);
      const mealBill = await bill([['meal', 160, null]]);
      const [item] = await itemsOf(mealBill);
      await meal(day, item!.id);
      await meal(d(1), item!.id);
      await meal(d(2));
      await meal(d(3));
      expect(await suspend(e, { cancelMeals: [d(1), d(2)] })).toMatchObject({
        status: 200,
        data: { mealsCancelled: 2 },
      });
      expect(
        await q(
          `select status::text, status_reason, status_changed_at::text as at, effective_to
             from enrollments where id = $1`,
          [e],
        ),
      ).toEqual([{ status: 'suspended', status_reason: '出國', at: day, effective_to: null }]);
      expect(await ordered()).toEqual([day, d(3)]);
      expect((await invoiceOf(mealBill)).total).toBe(80);
      expect((await invoiceOf(tuition)).total).toBe(4000);
      const back = await resumeDefault((path, body) => send(path, 'POST', body), e);
      expect(back.status).toBe(200);
      expect(await ordered()).toEqual([day, d(3)]);
    });

    it('停幾次記幾段：起訖與原因；退班沒恢復的留著；待繳費轉正式記繳費前（#3402）', async () => {
      const pauses = (id: string) =>
        q(
          `select kind::text, reason, started_at is null as whole,
                  started_at > now() - interval '1 minute' as just_started,
                  ended_at > now() - interval '1 minute' as just_ended
             from enrollment_pauses where enrollment_id = $1 order by created_at, id`,
          [id],
        );
      const resume = (id: string) => resumeDefault((path, body) => send(path, 'POST', body), id);
      const e = await term();
      expect((await suspend(e, { reason: '出國' })).status).toBe(200);
      const open = { kind: 'suspended', whole: false, just_started: true, just_ended: null };
      expect(await pauses(e)).toEqual([{ ...open, reason: '出國' }]);
      expect((await resume(e)).status).toBe(200);
      expect(await pauses(e)).toEqual([{ ...open, reason: '出國', just_ended: true }]);
      // 重複恢復不多寫、也不改到舊的那段
      await resume(e);
      expect((await suspend(e, { reason: '開刀' })).status).toBe(200);
      const both = [
        { ...open, reason: '出國', just_ended: true },
        { ...open, reason: '開刀' },
      ];
      expect(await pauses(e)).toEqual(both);
      // 恢復時補開的帳單不在這條要驗的範圍
      await q('delete from invoices where org_id = $1', [ctx.orgId]);
      expect(await withdraw(e, { lastDay: day })).toMatchObject({ status: 200 });
      expect(await pauses(e)).toEqual(both);

      const waiting = await enroll(fx.art);
      expect(await pauses(waiting)).toEqual([]);
      await q("update enrollments set status = 'active', status_changed_at = $2 where id = $1", [
        waiting,
        day,
      ]);
      expect(await pauses(waiting)).toEqual([
        { kind: 'unpaid', reason: null, whole: true, just_started: null, just_ended: true },
      ]);
      await expect(
        q(
          `insert into enrollment_pauses (org_id, enrollment_id, kind, started_at)
           values ($1, $2, 'suspended', now())`,
          [ctx.orgId, e],
        ),
      ).rejects.toThrow('enrollment_pauses_one_open');
      // 還停著的沒有得決定，恢復了才有（#3455）
      await expect(
        q(
          "update enrollment_pauses set resolution = 'refund' where enrollment_id = $1 and ended_at is null",
          [e],
        ),
      ).rejects.toThrow('enrollment_pauses_resolution');
    });

    it('擋下來的什麼都沒寫：沒列出來的餐、重複停權、待繳費、減成負數、沒寫原因', async () => {
      const e = await term();
      await meal(d(1));
      expect(await suspend(e, { cancelMeals: [d(1), d(2)] })).toMatchObject({
        status: 409,
        error: 'stale',
      });
      expect((await suspend(e, { reason: '  ' })).status).toBe(400);
      const mealBill = await bill([
        ['meal', 80, null],
        ['adjustment', -50, null],
      ]);
      await meal(d(2), (await itemsOf(mealBill))[0]!.id);
      expect(await suspend(e, { cancelMeals: [d(1), d(2)] })).toMatchObject({
        status: 409,
        error: 'negative',
      });
      expect(await ordered()).toEqual([d(1), d(2)]);
      expect((await invoiceOf(mealBill)).total).toBe(30);
      expect(await statusOf('enrollments', e)).toBe('active');

      const waiting = await enroll(fx.art);
      expect(await suspend(waiting, {})).toMatchObject({ status: 400, error: 'not-active' });
      expect(await statusOf('enrollments', waiting)).toBe('pending_payment');
      expect((await suspend(e, {})).status).toBe(200);
      expect(await suspend(e, {})).toMatchObject({ status: 400, error: 'not-active' });
    });
  });
});
