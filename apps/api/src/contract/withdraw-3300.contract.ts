// scope-contract: PUT /api/enrollments/:id/scheduled-withdrawal
// scope-contract: DELETE /api/enrollments/:id/scheduled-withdrawal
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { resumeDefault } from '../test-utils/resume-default';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN, SEED_ADMIN_USER } from '../test-utils/seed-borrow';
import { withTx } from '../lib/pg-tx';
import { runDueWithdrawals } from '../lib/withdrawal-schedule';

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
  const enroll = (klass: string, from = '2026-01-01', status = 'pending_payment') =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, $4, 'monthly', 3000, $5)`,
      [ctx.orgId, klass, fx.student, status, from],
    );
  /** 一張帳單；明細 `[類型, 金額, 報名]` */
  const bill = async (items: Array<[string, number, string | null]>) => {
    const id = await one(
      `insert into invoices (org_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, $3, $3, $4)`,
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
      "insert into campuses (org_id, name, attendance_mode) values ($1, '本校', 'daily_checkin')",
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
      'meal_records',
      'attendance_records',
      'daily_checkins',
      'payment_reports',
      'enrollment_requests',
      'trial_requests',
      'session_packs',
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

  // 審核席 12-26：要付的以報名本來的結束日為上限 —— 過了結束日才辦退班，不能比原本要付的多
  it('報名本來就到某天、過了那天才辦退班：只收已上的＝原金額，不會變 1.5 倍', async () => {
    const e = await term();
    await q('update enrollments set effective_to = $2 where id = $1', [e, ago(8)]);
    const id = await termBill(e, 4000);
    const r = await quote(e);
    expect(r.data.open).toEqual([
      expect.objectContaining({
        id,
        usage: { used: 2, total: 2, unit: 'session', missed: 0 },
        usedAmount: 4000,
      }),
    ]);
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
    expect(r.data.open).toEqual([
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
      expect(r.data.open).toEqual([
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
      refundable: [],
      meals: [],
      open: [
        {
          id,
          type: 'tuition',
          periodName: '這一期',
          usage: { used: 3, total: 4, unit: 'session' },
          amount: 4000,
          usedAmount: 3000,
          othersAmount: 0,
          netPaid: 0,
        },
      ],
    });
    const earlier = await quote(e, `?lastDay=${ago(10)}`);
    expect(earlier.data.open[0]).toMatchObject({ usage: { used: 2, total: 4 }, usedAmount: 2000 });
    expect(await quote(e, `?lastDay=${ago(11)}`)).toMatchObject({
      status: 400,
      error: 'too-early',
    });
    expect(await quote(e, `?lastDay=${ago(61)}`)).toMatchObject({
      status: 400,
      error: 'before-start',
    });
  });

  it('只收已上的：原明細不動、補一筆負的調整；之後的缺席請假清掉，出席留著', async () => {
    const e = await term();
    const id = await termBill(e, 4000);
    expect(
      await withdraw(e, {
        lastDay: ago(10),
        invoices: [{ id, choice: 'used', charge: 2000 }],
      }),
    ).toMatchObject({ status: 200, data: { lastDay: ago(10), due: 2000, refund: 0 } });
    expect((await itemsOf(id)).map((i) => [i.type, i.amount, i.enrollment_id, i.note])).toEqual([
      ['tuition', 4000, e, null],
      ['adjustment', -2000, e, '退班：只收已上的，4 堂中上 2 堂'],
    ]);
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

  it('全部照收、都不收了：前者帳單不動，後者降到 0 但帳單留著', async () => {
    for (const [choice, charge, total] of [
      ['full', 4000, 4000],
      ['none', 0, 0],
    ] as const) {
      await clear();
      const e = await term();
      const id = await termBill(e, 4000);
      expect(await withdraw(e, { lastDay: day, invoices: [{ id, choice, charge }] })).toMatchObject(
        { status: 200, data: { due: total } },
      );
      expect(await invoiceOf(id)).toEqual({ voided: false, total });
      expect(await itemsOf(id)).toHaveLength(choice === 'full' ? 1 : 2);
    }
  });

  it('課都上過的舊帳單只收已上的＝全額；一堂都還沒上的＝0', async () => {
    const e = await term();
    const month = (n: number) => {
      const d = new Date(`${day.slice(0, 7)}-01T00:00:00Z`);
      d.setUTCMonth(d.getUTCMonth() + n);
      return d.toISOString().slice(0, 10);
    };
    // 兩個月前還沒報名滿整月也沒關係：分母只算這筆報名在的那幾天
    const old = await bill([['tuition', 3000, e]]);
    const next = await bill([['tuition', 3000, e]]);
    await q('update invoice_items set period_month = $2 where invoice_id = $1', [old, month(-1)]);
    await q('update invoice_items set period_month = $2 where invoice_id = $1', [next, month(2)]);
    const { data } = await quote(e);
    const byId = Object.fromEntries(data.open.map((i: any) => [i.id, i.usedAmount]));
    expect(byId).toEqual({ [old]: 3000, [next]: 0 });
  });

  it('插班的帳單已經折過：報名之前那幾堂不進分母', async () => {
    const e = await enroll(fx.math, ago(15), 'active');
    // 報名前上過的一堂（別人的課），這班整期 3 堂、他報名後 2 堂
    await mark(fx.math, ago(30), 'absent');
    await mark(fx.math, ago(10), 'present');
    await mark(fx.math, addDaysToDateString(day, 5), 'on_leave');
    const id = await termBill(e, 2000);
    expect((await quote(e)).data.open).toMatchObject([
      { id, usage: { used: 1, total: 2 }, usedAmount: 1000 },
    ]);
  });

  it('折扣跟著比例走；同單別班的錢不動、不算進這班', async () => {
    const e = await term();
    const alone = await termBill(e, 4000, [['adjustment', -1000, null]]);
    const art = await enroll(fx.art, ago(60), 'active');
    const shared = await termBill(e, 2000, [['tuition', 1200, art]]);
    const { data } = await quote(e);
    const of = (id: string) => data.open.find((i: any) => i.id === id);
    expect(of(alone)).toMatchObject({ amount: 3000, usedAmount: 2250, othersAmount: 0 });
    expect(of(shared)).toMatchObject({ amount: 2000, usedAmount: 1500, othersAmount: 1200 });
    expect(
      await withdraw(e, {
        lastDay: day,
        invoices: [
          { id: alone, choice: 'used', charge: 2250 },
          { id: shared, choice: 'none', charge: 0 },
        ],
      }),
    ).toMatchObject({ status: 200, data: { due: 3450 } });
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
    expect(
      await withdraw(e, { lastDay: day, invoices: [{ id, choice: 'none', charge: 0 }] }),
    ).toMatchObject({ status: 409, error: 'negative' });
    expect(await statusOf('enrollments', e)).toBe('active');
    expect((await invoiceOf(id)).total).toBe(2700);
  });

  it('繳得比上過的多：部分繳的照選項降、算可退；已繳清的只提醒，帳單不動', async () => {
    const e = await term();
    const part = await termBill(e, 4000);
    await pay(part, 3500);
    const paid = await termBill(e, 2000);
    await pay(paid, 2000);
    const { data } = await quote(e);
    expect(data.open.map((i: any) => i.id)).toEqual([part]);
    expect(data.refundable).toMatchObject([{ id: paid, usedAmount: 1500, refund: 500 }]);
    expect(
      await withdraw(e, { lastDay: day, invoices: [{ id: part, choice: 'used', charge: 3000 }] }),
    ).toMatchObject({ status: 200, data: { due: 0, refund: 1000 } });
    expect((await invoiceOf(paid)).total).toBe(2000);
  });

  it('視窗開著時帳單變了、漏選一張、金額對不上：409，什麼都沒寫', async () => {
    const e = await term();
    const id = await termBill(e, 4000);
    const pick = { id, choice: 'used', charge: 3000 };
    for (const invoices of [[], [{ ...pick, charge: 2999 }], [pick, pick]]) {
      expect(await withdraw(e, { lastDay: day, invoices })).toMatchObject({
        status: 409,
        error: 'stale',
      });
    }
    await termBill(e, 1000);
    expect(await withdraw(e, { lastDay: day, invoices: [pick] })).toMatchObject({ status: 409 });
    expect(await statusOf('enrollments', e)).toBe('active');
    expect((await invoiceOf(id)).total).toBe(4000);
  });

  it('堂數制：先買的先用，只收用掉的；沒收錢的堂數收掉，全部照收的留著', async () => {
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
        data.open.map((i: any) => [i.id, [i.usage.used, i.usage.total, i.usedAmount]]),
      ),
    ).toEqual({ [a.first.id]: [2, 2, 1000], [a.second.id]: [1, 4, 500] });
    expect(
      await withdraw(a.e, {
        lastDay: day,
        invoices: [
          { id: a.first.id, choice: 'full', charge: 1000 },
          { id: a.second.id, choice: 'used', charge: 500 },
        ],
      }),
    ).toMatchObject({ status: 200, data: { due: 1500 } });
    expect(await packs()).toEqual([
      { id: a.first.pack, n: 2, back: 0 },
      { id: a.second.pack, n: 4, back: 3 },
    ]);

    // 最後上課日選第二次出席那天：第二包一堂都沒用 → 整包收回
    await clear();
    const b = await setup();
    await withdraw(b.e, {
      lastDay: ago(10),
      invoices: [
        { id: b.first.id, choice: 'full', charge: 1000 },
        { id: b.second.id, choice: 'used', charge: 0 },
      ],
    });
    expect(await packs()).toEqual([
      { id: b.first.pack, n: 2, back: 0 },
      { id: b.second.pack, n: 4, back: 4 },
    ]);

    // 全部照收：錢收了，沒用到的堂數留著
    await clear();
    const f = await setup();
    await withdraw(f.e, {
      lastDay: day,
      invoices: [
        { id: f.first.id, choice: 'full', charge: 1000 },
        { id: f.second.id, choice: 'full', charge: 2000 },
      ],
    });
    expect((await packs()).map((x) => x.back)).toEqual([0, 0]);
  });

  it('餐：最後上課日之後、那天沒有別的課才列（別的分校有課也算有課）；取消後開過帳單的一起扣', async () => {
    const e = await term();
    const art = await enroll(fx.art, ago(60), 'active');
    void art;
    const d = (n: number) => addDaysToDateString(day, n);
    await mark(fx.art, d(5), 'on_leave');
    // 7 天後在別的分校有課：那份餐可能是在那裡吃的
    const campus = await one("insert into campuses (org_id, name) values ($1, '分校')", [
      ctx.orgId,
    ]);
    const far = await one(
      `insert into classes (org_id, campus_id, course_id, name)
       select org_id, $2, course_id, '別校的班' from classes where id = $1`,
      [fx.art, campus],
    );
    await enroll(far, ago(60), 'active');
    await mark(far, d(7), 'on_leave');
    const mealBill = await bill([['meal', 160, null]]);
    const [mealItem] = await itemsOf(mealBill);
    for (const [date, item] of [
      [ago(12), mealItem!.id],
      [ago(3), mealItem!.id],
      [d(5), null],
      [d(6), null],
      [d(7), null],
    ] as const) {
      await q(
        `insert into meal_records (org_id, student_id, meal_date, unit_price, invoice_item_id)
         values ($1, $2, $3, 80, $4)`,
        [ctx.orgId, fx.student, date, item],
      );
    }
    // 上過課那天、5 天後（美術有課）、7 天後（別校有課）都不列
    const { data } = await quote(e, `?lastDay=${ago(5)}`);
    expect(data.meals).toEqual([
      { date: ago(3), unitPrice: 80, invoiceId: mealBill },
      { date: d(6), unitPrice: 80, invoiceId: null },
    ]);
    expect(await withdraw(e, { lastDay: ago(5), cancelMeals: [ago(3), d(5)] })).toMatchObject({
      status: 409,
      error: 'stale',
    });
    expect(await withdraw(e, { lastDay: ago(5), cancelMeals: [ago(3)] })).toMatchObject({
      status: 200,
      data: { due: 80, refund: 0 }, // 6 天後那餐留著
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
      { d: d(5), ordered: true, billed: false },
      { d: d(6), ordered: true, billed: false },
      { d: d(7), ordered: true, billed: false },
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
        'insert into meal_records (org_id, student_id, meal_date, unit_price) values ($1, $2, $3, 80)',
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
        `insert into meal_records (org_id, student_id, meal_date, unit_price, invoice_item_id, ordered, chargeable)
         values ($1, $2, $3, $4, $5, $6, $7)`,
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
    // 170 ＋ 今天留著的 80；明天那餐取消
    expect(
      await withdraw(e, {
        lastDay: ago(5),
        invoices: [],
        cancelMeals: [addDaysToDateString(day, 1)],
      }),
    ).toMatchObject({ status: 200, data: { due: 250, refund: 0 } });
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
      open: [{ id, usage: { used: 1, total: 4 }, usedAmount: 500 }],
    });
    expect(
      await withdraw(e, { lastDay: ago(11), invoices: [{ id, choice: 'used', charge: 0 }] }),
    ).toMatchObject({ status: 200, data: { due: 0 } });
    // 最後上課日之後的缺席清掉，試聽那筆留著
    expect(
      await q('select status::text from attendance_records where org_id = $1', [ctx.orgId]),
    ).toEqual([{ status: 'present' }]);
  });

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
      open: usage(1),
    });
    // 早上就選今天＝今天的都會來上，不用再問
    expect(await planAt(e, '09:00', { lastDay: day })).toMatchObject({
      lastDayUntil: null,
      open: usage(3),
    });
    expect(await planAt(e, '12:00')).toMatchObject({
      lastDay: day,
      minDay: day,
      startedToday: true,
      upcoming: ['14:00'],
      open: usage(2),
    });
    expect(await planAt(e, '12:00', { finishToday: true })).toMatchObject({
      lastDayUntil: null,
      open: usage(3),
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
        invoices: [{ id, choice: 'used', charge: 2000 }],
        cancelMeals: [],
      }),
    ).toMatchObject({ ok: true, attendanceCleared: 1, due: 2000 });
    expect(
      await q('select effective_to::text, last_day_until::text from enrollments where id = $1', [
        e,
      ]),
    ).toEqual([{ effective_to: day, last_day_until: '14:00:00' }]);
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
    expect((await quote(e)).data.open).toMatchObject([
      { usage: { used: 3, total: 4 }, amount: 1500, usedAmount: 1125 },
    ]);
    await withdraw(e, { lastDay: day, invoices: [{ id, choice: 'none', charge: 0 }] });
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
    expect(await planAt(e, '12:00')).toMatchObject({ open: [{ usedAmount: 500 }] });
    expect(await planAt(e, '12:00', { finishToday: true })).toMatchObject({
      open: [{ usedAmount: 1000 }],
    });
  });

  it('今天的餐：早上決定不來了，也列出來給行政決定；今天上過課就不列', async () => {
    const e = await enroll(fx.math, ago(60), 'active');
    await mark(fx.math, day, 'present', 10);
    await q(
      `insert into meal_records (org_id, student_id, meal_date, unit_price) values ($1, $2, $3, 80)`,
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
      expect((await quote(e)).data.open).toMatchObject([
        { id, usage: { used: 41, total: 81, unit: 'day' }, usedAmount: 4100 },
      ]);
      await withdraw(e, { lastDay: day, invoices: [{ id, choice: 'used', charge: 4100 }] });
      expect((await itemsOf(id))[1]!.note).toBe('退班：只收已上的，81 天中讀 41 天');
    } finally {
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    }
  });

  it('停權那段不算上過：沒恢復就退、恢復之後才退都一樣；有來的照算（R47，#3402）', async () => {
    const e = await term();
    const id = await termBill(e, 4000);
    // 5 天前那堂缺席；10 天前那堂停權期間來上過
    const used = async () =>
      (await quote(e)).data.open.map((i: any) => [i.usage.used, i.usedAmount]);
    expect(await used()).toEqual([[3, 3000]]);
    const set = (status: string, on: string) =>
      q('update enrollments set status = $2, status_changed_at = $3 where id = $1', [
        e,
        status,
        on,
      ]);
    await set('suspended', ago(12));
    expect(await used()).toEqual([[2, 2000]]);
    await set('active', ago(3));
    expect(await used()).toEqual([[2, 2000]]);
    expect(
      await withdraw(e, { lastDay: day, invoices: [{ id, choice: 'used', charge: 2000 }] }),
    ).toMatchObject({ status: 200 });
    expect((await invoiceOf(id)).total).toBe(2000);
  });

  it('繳費前沒來的不收、有來的補登後就收（R19，#3402）：8 堂 3,000，繳費後上 2 堂退班收 750', async () => {
    const e = await enroll(fx.math, ago(20));
    const missed = await mark(fx.math, ago(18), 'absent');
    await mark(fx.math, ago(16), 'absent');
    await q("update enrollments set status = 'active', status_changed_at = $2 where id = $1", [
      e,
      ago(15),
    ]);
    await mark(fx.math, ago(10), 'present');
    await mark(fx.math, ago(5), 'present');
    for (const n of [3, 5, 7, 9]) await mark(fx.math, addDaysToDateString(day, n), 'on_leave');
    await termBill(e, 3000);
    const open = async () => (await quote(e)).data.open;
    expect(await open()).toMatchObject([{ usage: { used: 2, total: 8 }, usedAmount: 750 }]);
    await q(
      `update attendance_records set status = 'present'
        where event_id = (select event_id from sessions where id = $1)`,
      [missed],
    );
    expect(await open()).toMatchObject([{ usage: { used: 3, total: 8 }, usedAmount: 1125 }]);
  });

  /** 9 月、月費 3,000、30 天、9 堂；定案的五個例子（#3402，2026-12-26） */
  describe('按天計價：照按天算，再減掉停權、繳費前沒來的堂', () => {
    beforeEach(() =>
      q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]),
    );
    afterEach(() =>
      q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]),
    );
    const sep = (n: number) => `2026-09-${String(n).padStart(2, '0')}`;
    /** `came` 有來、`rest` 沒來；9/1 報名 */
    const september = async (status: string, came: number[], rest: number[]) => {
      const e = await enroll(fx.math, sep(1), status);
      for (const n of came) await mark(fx.math, sep(n), 'present');
      for (const n of rest) await mark(fx.math, sep(n), 'absent');
      const id = await bill([['tuition', 3000, e]]);
      await q('update invoice_items set period_month = $2 where invoice_id = $1', [id, sep(1)]);
      return { e, id };
    };
    const set = (e: string, status: string, on: number) =>
      q('update enrollments set status = $2, status_changed_at = $3 where id = $1', [
        e,
        status,
        sep(on),
      ]);
    const until = async (e: string, last: number) =>
      (await quote(e, `?lastDay=${sep(last)}`)).data.open;

    it('9/10 才繳、之前 2 堂來了 1 堂，9/20 退班：2,000 − 333 ＝ 1,667，寫進帳單', async () => {
      const { e, id } = await september('pending_payment', [8, 11, 15, 18], [3, 22, 24, 26, 29]);
      await set(e, 'active', 10);
      expect(await until(e, 20)).toMatchObject([
        { usage: { used: 20, total: 30, unit: 'day', missed: 1 }, usedAmount: 1667 },
      ]);
      expect(
        await withdraw(e, {
          lastDay: sep(20),
          invoices: [{ id, choice: 'used', charge: 1667 }],
        }),
      ).toMatchObject({ status: 200 });
      expect((await itemsOf(id))[1]).toMatchObject({
        amount: -1333,
        note: '退班：只收已上的，30 天中讀 20 天，扣掉沒來的 1 堂',
      });
    });

    it('9/5–9/19 停權錯過 4 堂、恢復後 9/20 退班：667', async () => {
      const { e } = await september('active', [2], [6, 9, 13, 16, 22, 24, 27, 29]);
      await set(e, 'suspended', 5);
      await set(e, 'active', 20);
      expect(await until(e, 20)).toMatchObject([{ usage: { missed: 4 }, usedAmount: 667 }]);
    });

    it('9/1 沒來、9/3 來了就退班：有來過不會變 0，150', async () => {
      const { e } = await september('pending_payment', [3], [1, 8, 10, 15, 17, 22, 24, 29]);
      expect(await until(e, 3)).toMatchObject([{ usage: { missed: 1 }, usedAmount: 150 }]);
    });

    it('一直沒繳、7 堂都沒來，9/25 退班：0', async () => {
      const { e } = await september('pending_payment', [], [1, 3, 8, 10, 15, 17, 22, 28, 29]);
      expect(await until(e, 25)).toMatchObject([{ usage: { missed: 7 }, usedAmount: 0 }]);
    });

    it('還沒排課、或那段剛好沒課：照按天，不減', async () => {
      const none = await september('pending_payment', [], []);
      expect(await until(none.e, 20)).toMatchObject([
        { usage: { used: 20, total: 30, missed: 0 }, usedAmount: 2000 },
      ]);
      await set(none.e, 'active', 10);
      for (const n of [11, 15]) await mark(fx.math, sep(n), 'absent');
      expect(await until(none.e, 20)).toMatchObject([{ usage: { missed: 0 }, usedAmount: 2000 }]);
    });
  });

  it('停權兩次：每段各看各的，還沒決定的那段沒來的不收，決定過的不在這裡排除（#3402、#3455）', async () => {
    const e = await enroll(fx.math, ago(40), 'active');
    for (const n of [38, 28, 21, 14, 2]) await mark(fx.math, ago(n), 'present');
    for (const n of [33, 31, 9]) await mark(fx.math, ago(n), 'absent');
    for (const [status, on] of [
      ['suspended', 35],
      ['active', 30],
      ['suspended', 10],
      ['active', 5],
    ] as const) {
      await q('update enrollments set status = $2, status_changed_at = $3 where id = $1', [
        e,
        status,
        ago(on),
      ]);
    }
    await termBill(e, 3000);
    const used = async () => (await quote(e)).data.open.map((i: any) => i.usedAmount);
    expect(await used()).toEqual([1875]);
    // 第一段停掉 2 堂，第二段 1 堂
    const decide = (first: string | null, second: string | null) =>
      q(
        `update enrollment_pauses set resolution = (case when started_at < $4 then $2 else $3 end)::enrollment_pause_resolution
          where enrollment_id = $1`,
        [e, first, second, ago(20)],
      );
    for (const [first, second, amount] of [
      ['no_refund', null, 2625],
      [null, 'refund', 2250],
      ['reduce', 'no_reduce', 3000],
    ] as const) {
      await decide(first, second);
      expect(await used()).toEqual([amount]);
    }
    // 還停著的沒有得決定
    await q("update enrollments set status = 'suspended', status_changed_at = $2 where id = $1", [
      e,
      day,
    ]);
    await expect(
      q(
        "update enrollment_pauses set resolution = 'refund' where enrollment_id = $1 and ended_at is null",
        [e],
      ),
    ).rejects.toThrow('enrollment_pauses_resolution');
  });

  it('一直沒繳就退班：按堂只收有來的（#3402）', async () => {
    const e = await term('pending_payment');
    await termBill(e, 4000);
    expect((await quote(e)).data.open).toMatchObject([
      { usage: { used: 2, total: 4, missed: 0 }, usedAmount: 2000 },
    ]);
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
    expect(
      await withdraw(e, { lastDay: day, invoices: [{ id, choice: 'used', charge: 3000 }] }),
    ).toMatchObject({ status: 200 });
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
        invoices: [{ id, choice: 'used', charge: 3000 }],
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
        `insert into meal_records (org_id, student_id, meal_date, unit_price, invoice_item_id)
         values ($1, $2, $3, 80, $4)`,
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
      expect(data).toMatchObject({ maxDay: null, scheduled: null, open: [], refundable: [] });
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

    it('算帳：預定前開的照整期算、預定後開的照開到那天算；開過帳的餐這時才扣；算完就結掉', async () => {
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
      expect(
        data.open.map((i: { id: string; usage: object; usedAmount: number }) => [
          i.id,
          i.usage,
          i.usedAmount,
        ]),
      ).toEqual(
        expect.arrayContaining([
          [before, { used: 4, total: 5, unit: 'session', missed: 0 }, 4000],
          [during, { used: 4, total: 4, unit: 'session', missed: 0 }, 4000],
        ]),
      );
      expect(data.meals).toEqual([{ date: mealDay, unitPrice: 80, invoiceId: mealBill }]);
      expect(await cancel(e)).toMatchObject({ status: 400, error: 'closed' });

      expect(
        await withdraw(e, {
          lastDay: LAST,
          invoices: [
            { id: before, choice: 'used', charge: 4000 },
            { id: during, choice: 'used', charge: 4000 },
          ],
          cancelMeals: [mealDay],
        }),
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
        `insert into meal_records (org_id, student_id, meal_date, unit_price, invoice_item_id)
         values ($1, $2, $3, 80, $4)`,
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
