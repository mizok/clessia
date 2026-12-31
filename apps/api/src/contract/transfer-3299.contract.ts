// scope-contract: GET /api/enrollments/:id/transfer
// scope-contract: POST /api/enrollments/:id/transfer
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { withTx } from '../lib/pg-tx';
import { runDueWithdrawals } from '../lib/withdrawal-schedule';
import { withdrawSettling } from '../lib/overpaid-queue';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * 轉班（R21，#3299 設計第 2 版，issuecomment-8231159289）：舊班照退班結算＋新班照直接報名，同一個交易；
 * 新班直接正式；同分校時舊班這次可以退的錢直接抵新班當場開的那一張（轉班折抵，不取收據號），換分校不抵。
 * 對真的本機 PostgREST＋Postgres 跑；測試清單照反方席 issuecomment-8230403757。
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

run('轉班（#3299）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const ago = (n: number) => addDaysToDateString(day, -n);
  const later = (n: number) => addDaysToDateString(day, n);
  const fx = {
    campus: '',
    far: '',
    course: '',
    course2: '',
    farCourse: '',
    math: '',
    art: '',
    farClass: '',
    tiny: '',
    student: '',
    other: '',
    pack: '',
    noPeriod: '',
  };
  let period = '';

  const send = async (path: string, method = 'GET', body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    return { status: res.status, ...((await res.json()) as { data?: any; error?: string }) };
  };
  const enroll = (klass: string, status = 'active', student = fx.student) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, $4, 'period', 3000, $5)`,
      [ctx.orgId, klass, student, status, ago(60)],
    );
  const session = async (klass: string, date: string, [start, end] = ['10:00', '11:00']) => {
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, $3, $4, (select campus_id from classes where id = $5))`,
      [ctx.orgId, date, start, end, klass],
    );
    const id = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, $4, $5, 'scheduled', 'unassigned', $6)`,
      [ctx.orgId, klass, date, start, end, event],
    );
    return { event, id };
  };
  const card = (date: string) =>
    q(
      `insert into daily_checkins (org_id, student_id, checkin_date, campus_id, checked_in_at)
       values ($1, $2, $3, $4, $5)`,
      [ctx.orgId, fx.student, date, fx.campus, `${date}T08:00:00+08:00`],
    );
  const meal = (date: string) =>
    q(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80)`,
      [ctx.orgId, fx.student, date],
    );
  /** 稽核在回應之後才寫（不等）：等一下再讀 */
  const eventually = async <T>(read: () => Promise<T[]>) => {
    for (let i = 0; i < 30; i++) {
      const rows = await read();
      if (rows.length > 0) return rows;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    return read();
  };
  const mark = async (klass: string, date: string, status: string) => {
    const { event } = await session(klass, date);
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       values ($1, $2, $3, $4, 'admin')`,
      [ctx.orgId, event, fx.student, status],
    );
  };
  /** 舊班：期繳 3,000、上過三堂、之後還有一堂；帳單繳清 `paid` */
  const oldClass = async (status = 'active', paid = 3000) => {
    const e = await enroll(fx.math, status);
    await mark(fx.math, ago(20), 'present');
    await mark(fx.math, ago(10), 'present');
    await mark(fx.math, ago(5), 'absent');
    await session(fx.math, later(5));
    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $3, $4)`,
      [ctx.orgId, fx.student, ago(30), ctx.userId],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, billing_period_id)
       values ($1, 'tuition', 3000, $2, $3)`,
      [invoice, e, period],
    );
    if (paid > 0) {
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
         values ($1, $2, 'payment', $3, $4, 'cash', $5)`,
        [ctx.orgId, invoice, paid, day, ctx.userId],
      );
    }
    return { e, invoice };
  };
  const preview = (e: string, classId = fx.art, startDate = later(1), lastDay = day) =>
    send(
      `/api/enrollments/${e}/transfer?classId=${classId}&startDate=${startDate}&lastDay=${lastDay}`,
    );
  /**
   * 照試算送：舊班每張預設填最多可以退的（`waive` 給了就照給）、原因填好；新班預設一包 8 堂 2,800。
   * `lastDay: null`＝不帶（預定退班到期的，用預定那天）
   */
  const transfer = async (
    e: string,
    opts: {
      classId?: string;
      startDate?: string;
      lastDay?: string | null;
      waive?: Record<string, number | null>;
      first?: Record<string, unknown>;
      feeTemplateId?: string;
      billingMode?: string;
      cancelMeals?: string[];
      /** 舊帳單的應繳故意填錯幾元：送出時 settleInTx 判 stale（新班那時已經開了） */
      totalOffset?: number;
    } = {},
  ) => {
    const classId = opts.classId ?? fx.art;
    const startDate = opts.startDate ?? later(1);
    const lastDay = opts.lastDay === undefined ? day : opts.lastDay;
    const qs = `?classId=${classId}&startDate=${startDate}${lastDay ? `&lastDay=${lastDay}` : ''}`;
    const { data } = await send(`/api/enrollments/${e}/transfer${qs}`);
    return send(`/api/enrollments/${e}/transfer`, 'POST', {
      // 預定退班到期的：最後上課日就是預定那天（試算給的）
      lastDay: lastDay ?? data?.plan.lastDay,
      reason: '家長想換時段',
      keepNote: '家長要求',
      cancelMeals: opts.cancelMeals ?? [],
      invoices: (data?.plan.invoices ?? []).map((i: any) => ({
        id: i.id,
        waive: opts.waive && i.id in opts.waive ? opts.waive[i.id] : W,
        total: i.amount + i.othersAmount + (opts.totalOffset ?? 0),
        netPaid: i.netPaid,
      })),
      unbilled: (data?.plan.unbilled ?? []).map((u: any) => ({
        periodMonth: u.periodMonth,
        billingPeriodId: u.billingPeriodId,
        amount: 0,
      })),
      classId,
      startDate,
      billingMode: opts.billingMode ?? 'session_pack',
      feeTemplateId: opts.feeTemplateId ?? fx.pack,
      firstInvoice: { sessionCount: 8, ...opts.first },
    });
  };
  /** 這張帳單的應繳、已收淨額 */
  const money = async (invoice: string) =>
    (
      await q<{ total: number; net: number }>(
        `select (select coalesce(sum(amount), 0)::int from invoice_items where invoice_id = $1) as total,
                (select coalesce(sum(case when kind = 'refund' then -amount else amount end), 0)::int
                   from payment_records where invoice_id = $1) as net`,
        [invoice],
      )
    )[0]!;
  const maxWaive = async (e: string) => (await preview(e)).data.plan.invoices[0].maxWaive as number;
  /**
   * 舊班那張預設少收 1,800（設計的例子）。系統不算建議值：`maxWaive` 是剩下的全部學費 3,000，
   * 拿它當少收就會蓋過新班 2,800，看不出「抵差額」（二讀 CI 判讀）
   */
  const W = 1800;
  const enrollmentsOf = () =>
    q<{ id: string; class_id: string; status: string; from_id: string | null }>(
      `select id, class_id, status::text, transferred_from_enrollment_id as from_id from enrollments
        where org_id = $1 and student_id = $2 order by created_at`,
      [ctx.orgId, fx.student],
    );
  const transfers = () =>
    q<{
      id: string;
      invoice_id: string;
      kind: string;
      amount: number;
      receipt_no: number | null;
      offsets: string | null;
    }>(
      `select id, invoice_id, kind::text, amount::int, receipt_no, offsets_payment_id as offsets
         from payment_records where org_id = $1 and method = 'class_transfer' order by kind`,
      [ctx.orgId],
    );

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3299 契約：轉班')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.campus = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '本校', '{(2000-01-01 00:00+08,)}')",
      [ctx.orgId],
    );
    fx.far = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '分校', '{(2000-01-01 00:00+08,)}')",
      [ctx.orgId],
    );
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.course2 = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '美術', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.farCourse = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.far, subject],
    );
    const klass = (campus: string, course: string, name: string, max = 20) =>
      one(
        'insert into classes (org_id, campus_id, course_id, name, max_students) values ($1, $2, $3, $4, $5)',
        [ctx.orgId, campus, course, name, max],
      );
    fx.math = await klass(fx.campus, fx.course, 'A 班');
    fx.art = await klass(fx.campus, fx.course2, 'B 班');
    fx.farClass = await klass(fx.far, fx.farCourse, '分校 C 班');
    fx.tiny = await klass(fx.campus, fx.course, '小班', 1);
    fx.student = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J1')", [
      ctx.orgId,
    ]);
    fx.other = await one("insert into students (org_id, name, grade) values ($1, '小華', 'J1')", [
      ctx.orgId,
    ]);
    const calendar = await one(
      "insert into billing_calendars (org_id, name) values ($1, '學期制')",
      [ctx.orgId],
    );
    period = await one(
      `insert into billing_periods (org_id, name, start_date, end_date, calendar_id)
       values ($1, '這一期', $2, $3, $4)`,
      [ctx.orgId, ago(40), later(40), calendar],
    );
    fx.pack = await one(
      "insert into fee_templates (org_id, name, billing_mode, amount, session_count) values ($1, '8 堂', 'session_pack', 2800, 8)",
      [ctx.orgId],
    );
    // 期制裡一期都沒有：新班開不成（no-billing-period）
    const empty = await one(
      "insert into billing_calendars (org_id, name) values ($1, '空的期制')",
      [ctx.orgId],
    );
    fx.noPeriod = await one(
      "insert into fee_templates (org_id, name, billing_mode, amount, calendar_id) values ($1, '期繳', 'period', 6000, $2)",
      [ctx.orgId, empty],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of [
      'session_waivers',
      'meal_records',
      'attendance_records',
      'leave_requests',
      'session_packs',
      'enrollment_withdrawal_plans',
      'sessions',
      'events',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    // 折抵兩筆一對跨兩張帳單、新報名指回舊報名：同一句一起刪要放行（FK 是 NO ACTION，不是 RESTRICT）
    await q('delete from invoices where org_id = $1', [ctx.orgId]);
    await q('delete from enrollments where org_id = $1', [ctx.orgId]);
  };
  beforeEach(async () => {
    ctx.permissions = [...PERMISSIONS];
    ctx.campusScope = null;
    await clear();
  });
  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'notifications',
      'audit_logs',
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

  it('同分校：舊班這次可以退的直接抵新班第一張，新單只欠差額；兩筆折抵不取收據號；舊班退班、新班直接正式', async () => {
    const { e, invoice } = await oldClass();
    const w = W;
    expect(await maxWaive(e)).toBeGreaterThanOrEqual(W);
    expect((await preview(e)).data).toMatchObject({ block: null, sameCampus: true });
    const [counter] = await q<{ next_no: number }>(
      'select next_no from receipt_counters where org_id = $1',
      [ctx.orgId],
    );

    const res = await transfer(e);
    expect(res).toMatchObject({
      status: 200,
      data: { credits: [{ fromInvoiceId: invoice, amount: w }], newDue: 2800 - w, refund: 0 },
    });
    const added = res.data.invoice.id as string;
    expect(await money(added)).toEqual({ total: 2800, net: w });
    expect(await money(invoice)).toEqual({ total: 3000 - w, net: 3000 - w });

    const pair = await transfers();
    expect(pair).toEqual([
      expect.objectContaining({ invoice_id: added, kind: 'payment', amount: w, receipt_no: null }),
      expect.objectContaining({
        invoice_id: invoice,
        kind: 'refund',
        amount: w,
        receipt_no: null,
        offsets: null,
      }),
    ]);
    expect(pair[0]!.offsets).toBe(pair[1]!.id);
    // 沒有錢經手：收據流水號一號都沒用掉
    expect(await q('select next_no from receipt_counters where org_id = $1', [ctx.orgId])).toEqual(
      counter ? [counter] : [],
    );

    expect(await enrollmentsOf()).toEqual([
      { id: e, class_id: fx.math, status: 'withdrawal', from_id: null },
      { id: res.data.enrollmentId, class_id: fx.art, status: 'active', from_id: e },
    ]);
    // 退班的決定照寫 withdrawal_settle；明細開頭寫「轉班：」
    expect(
      await q<{ reason: string }>('select reason::text from refund_actions where invoice_id = $1', [
        invoice,
      ]),
    ).toEqual([{ reason: 'withdrawal_settle' }]);
    expect(
      await q<{ note: string }>(
        "select note from invoice_items where invoice_id = $1 and type = 'adjustment'",
        [invoice],
      ),
    ).toEqual([{ note: '轉班：帳單減少' }]);

    // 營收：已收、已退不算折抵，另列；分組時舊班負、新班正
    const report = await send(`/api/reports/revenue?dateFrom=${day}&dateTo=${day}&groupBy=course`);
    expect(report).toMatchObject({ status: 200 });
    expect((report as any).summary).toMatchObject({ received: 3000, refunded: 0, transferred: w });
    // 兩班不同課程：收到 3,000 的那組（舊班的數學）轉出 −W，另一組（新班的美術）轉入 +W
    const groups = (report as any).groups as { received: number; transferred: number }[];
    expect(groups.map((g) => [g.received, g.transferred]).sort((a, b) => b[0]! - a[0]!)).toEqual([
      [3000, -w],
      [0, w],
    ]);
    const csv = await (
      await app.request(`/api/reports/revenue.csv?dateFrom=${day}&dateTo=${day}`, {}, env)
    ).text();
    const kinds = csv
      .split('\n')
      .map((l) => /轉班折抵（轉[出入]）/.exec(l)?.[0])
      .filter(Boolean)
      .sort();
    expect(kinds).toEqual(['轉班折抵（轉入）', '轉班折抵（轉出）']);

    // 新報名自己有一筆「加進這班」的稽核，寫明從哪一筆轉來（同直接報名）
    const audit = await eventually(() =>
      q<{ details: Record<string, unknown> }>(
        "select details from audit_logs where org_id = $1 and resource_id = $2 and action = 'create'",
        [ctx.orgId, res.data.enrollmentId],
      ),
    );
    expect(audit).toEqual([
      {
        details: expect.objectContaining({
          transferred_from_enrollment_id: e,
          invoice_id: added,
          credits: [expect.objectContaining({ fromInvoiceId: invoice, amount: w })],
        }),
      },
    ]);
  });

  it('抵不完：新班改 100 元（寫原因），抵 100、剩下的進待退清單寫轉班；退完的證明寫「其中 100 元已轉到新班」；撤回退班決定照擋', async () => {
    const { e, invoice } = await oldClass();
    const w = W;
    const res = await transfer(e, { first: { amount: 100, amountNote: '只剩幾堂' } });
    expect(res).toMatchObject({
      status: 200,
      data: { credits: [{ amount: 100 }], newDue: 0, refund: w - 100 },
    });
    const queue = (await send('/api/invoices/overpaid-queue')).data;
    expect(queue).toEqual([
      expect.objectContaining({
        invoiceId: invoice,
        overpaid: w - 100,
        fromWithdrawal: true,
        fromTransfer: true,
      }),
    ]);
    const options = await send(`/api/invoices/${invoice}/refund-options?enrollmentId=${e}`);
    const action = options.data.actions.find((a: any) => a.reason === 'withdrawal_settle');
    expect(action).toMatchObject({ transfer: true });
    expect(
      await send(`/api/invoices/${invoice}/refunds/${action.id}/revoke`, 'POST', {
        moneyReturned: false,
        note: '轉錯了',
      }),
    ).toMatchObject({ status: 409 });

    const { total, net } = await money(invoice);
    expect(
      await send(`/api/invoices/${invoice}/refunds`, 'POST', {
        reason: 'overpaid',
        method: 'cash',
        expected: { total, netPaid: net },
      }),
    ).toMatchObject({ status: 201 });
    const [proof] = await q<{ proof: { lines: string[] } }>(
      "select proof from refund_actions where invoice_id = $1 and reason = 'overpaid'",
      [invoice],
    );
    expect(proof!.proof.lines.at(-1)).toMatch(
      new RegExp(
        `^這張帳單已繳 3,000 元，其中 100 元已轉到新班，(調整後)?應繳 ${(3000 - w).toLocaleString('en-US')} 元，這次退回 ${(w - 100).toLocaleString('en-US')} 元$`,
      ),
    );
  });

  it('新班開不成（改了金額沒寫原因、期制沒有收費期間）：整筆退回，舊班報名、帳單、出席都沒變', async () => {
    const { e, invoice } = await oldClass();
    const snapshot = async () => ({
      enrollments: await enrollmentsOf(),
      items: await q('select type::text, amount::int from invoice_items where invoice_id = $1', [
        invoice,
      ]),
      actions: await q('select id from refund_actions where org_id = $1', [ctx.orgId]),
      attendance: await q('select count(*)::int as n from attendance_records where org_id = $1', [
        ctx.orgId,
      ]),
      invoices: await q('select count(*)::int as n from invoices where org_id = $1', [ctx.orgId]),
    });
    const before = await snapshot();
    expect(await transfer(e, { first: { amount: 1000 } })).toMatchObject({
      status: 400,
      error: 'AMOUNT_NOTE_REQUIRED',
    });
    expect(await snapshot()).toEqual(before);
    expect(
      await transfer(e, { billingMode: 'period', feeTemplateId: fx.noPeriod, first: {} }),
    ).toMatchObject({ status: 409, error: 'NO_BILLING_PERIOD' });
    expect(await snapshot()).toEqual(before);
  });

  it('新班已經開好、舊班結算才失敗（送出時帳單金額對不上 → stale）：整筆退回，新班沒有這個人、舊班什麼都沒變', async () => {
    const { e, invoice } = await oldClass();
    // 新班自己開不成的那兩種（上一條）還沒寫任何東西；這條是新班已經 insert、結算時才丟，要靠交易退回
    const snapshot = async () => ({
      enrollments: await enrollmentsOf(),
      invoices: await q(
        `select i.id, (select coalesce(sum(amount), 0)::int from invoice_items ii where ii.invoice_id = i.id) as total
           from invoices i where i.org_id = $1 order by i.id`,
        [ctx.orgId],
      ),
      items: await q(
        'select type::text, amount::int, note from invoice_items where invoice_id = $1 order by type, amount',
        [invoice],
      ),
      payments: await q(
        'select kind::text, amount::int, method::text from payment_records where org_id = $1 order by kind, amount',
        [ctx.orgId],
      ),
      attendance: await q(
        'select event_id, status::text from attendance_records where org_id = $1 order by event_id',
        [ctx.orgId],
      ),
      packs: await q('select id from session_packs where org_id = $1', [ctx.orgId]),
      actions: await q('select id from refund_actions where org_id = $1', [ctx.orgId]),
    });
    const before = await snapshot();
    expect(await transfer(e, { totalOffset: 1 })).toMatchObject({ status: 409, error: 'stale' });
    expect(await snapshot()).toEqual(before);
    expect((await enrollmentsOf()).filter((x) => x.class_id === fx.art)).toEqual([]);
  });

  it('待繳費、停權中的不能轉（409），視窗打開就寫原因', async () => {
    for (const [status, error] of [
      ['pending_payment', 'pending-payment'],
      ['suspended', 'suspended'],
    ] as const) {
      await clear();
      const { e } = await oldClass(status, 0);
      expect((await preview(e)).data.block).toMatchObject({ error });
      expect(await transfer(e)).toMatchObject({ status: 409, error });
      expect((await enrollmentsOf()).map((x) => x.status)).toEqual([status]);
    }
  });

  it('舊帳單原本就多繳 500（還沒處理、已決定不退兩種）：只抵這次多出來的，原本多的那 500 留在舊單', async () => {
    for (const kept of [false, true]) {
      await clear();
      const { e, invoice } = await oldClass('active', 3500);
      if (kept) {
        expect(
          await send(`/api/invoices/${invoice}/keep-overpaid`, 'POST', {
            note: '家長說留著下期用',
            expected: { total: 3000, netPaid: 3500 },
          }),
        ).toMatchObject({ status: 201 });
      }
      const w = W;
      const res = await transfer(e);
      expect(res, `kept=${kept}`).toMatchObject({
        status: 200,
        data: { credits: [{ amount: w }] },
      });
      if (!kept) expect(res.data.refund).toBe(500);
      expect(await money(invoice), `kept=${kept}`).toEqual({ total: 3000 - w, net: 3500 - w });
    }
  });

  it('新班的已收含折抵；收款、退費送 class_transfer 回 400', async () => {
    const { e } = await oldClass();
    const w = W;
    const added = (await transfer(e)).data.invoice.id as string;
    const detail = await send(`/api/invoices/${added}`);
    expect(detail.data).toMatchObject({ netPaid: w });
    expect(detail.data.payments).toEqual([
      expect.objectContaining({
        kind: 'payment',
        amount: w,
        method: 'class_transfer',
        receiptNo: null,
      }),
    ]);
    expect(
      await send(`/api/invoices/${added}/payments`, 'POST', {
        amount: 100,
        method: 'class_transfer',
      }),
    ).toMatchObject({ status: 400 });
    expect(
      await send(`/api/invoices/${added}/refunds`, 'POST', {
        reason: 'overpaid',
        method: 'class_transfer',
        expected: { total: 2800, netPaid: w },
      }),
    ).toMatchObject({ status: 400 });
    expect(
      await send('/api/invoices/payments/batch', 'POST', {
        invoiceIds: [added],
        amount: 100,
        method: 'class_transfer',
      }),
    ).toMatchObject({ status: 400 });
  });

  it('堂數制：新班改成 5 堂 1,750（寫原因），新包買 5 堂、照 1,750 抵', async () => {
    const { e } = await oldClass();
    const w = W;
    const res = await transfer(e, {
      first: { sessionCount: 5, amount: 1750, amountNote: '只換剩下的' },
    });
    expect(res).toMatchObject({
      status: 200,
      data: { invoice: { amount: 1750 }, newDue: 0, credits: [{ amount: 1750 }], refund: w - 1750 },
    });
    expect(
      await q('select purchased_count from session_packs where enrollment_id = $1', [
        res.data.enrollmentId,
      ]),
    ).toEqual([{ purchased_count: 5 }]);
  });

  it('預定退班到期、還沒算帳：從結算轉到別班，能抵、直接正式、預定結束', async () => {
    const { e } = await oldClass();
    await q(
      `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, created_by)
       values ($1, $2, $3, '月底換班', $4)`,
      [ctx.orgId, e, ago(3), ctx.userId],
    );
    // 到期跑的條件是報名的結束日也早於今天（定預定時會一起寫，這裡直接造）
    await q('update enrollments set effective_to = $2 where id = $1', [e, ago(3)]);
    await withTx(pool!, (db) => runDueWithdrawals(db, day, [ctx.orgId]));
    expect((await enrollmentsOf())[0]).toMatchObject({ status: 'withdrawal' });
    const res = await transfer(e, { lastDay: null, startDate: day });
    expect(res).toMatchObject({ status: 200, data: { lastDay: ago(3) } });
    expect(res.data.credits.length).toBe(1);
    expect(await enrollmentsOf()).toEqual([
      expect.objectContaining({ id: e, status: 'withdrawal' }),
      expect.objectContaining({ class_id: fx.art, status: 'active', from_id: e }),
    ]);
    expect(
      await q(
        'select ended_at is not null as ended from enrollment_withdrawal_plans where enrollment_id = $1',
        [e],
      ),
    ).toEqual([{ ended: true }]);
  });

  it('轉班前請好的整天假：新班那堂是請假，不是缺席', async () => {
    const { e } = await oldClass();
    const { event } = await session(fx.art, later(7));
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, $4, 'admin')`,
      [ctx.orgId, fx.student, later(7), ctx.userId],
    );
    expect(await transfer(e)).toMatchObject({ status: 200 });
    expect(
      await q<{ status: string }>(
        'select status::text from attendance_records where event_id = $1 and student_id = $2',
        [event, fx.student],
      ),
    ).toEqual([{ status: 'on_leave' }]);
  });

  it('換分校：不抵，舊單可以退的進待退清單、新單照收，新班一樣直接正式', async () => {
    const { e, invoice } = await oldClass();
    const w = W;
    expect((await preview(e, fx.farClass)).data).toMatchObject({ block: null, sameCampus: false });
    const res = await transfer(e, { classId: fx.farClass });
    expect(res).toMatchObject({ status: 200, data: { credits: [], newDue: 2800, refund: w } });
    expect(await transfers()).toEqual([]);
    expect(await money(res.data.invoice.id)).toEqual({ total: 2800, net: 0 });
    expect(await money(invoice)).toEqual({ total: 3000 - w, net: 3000 });
    expect((await enrollmentsOf())[1]).toMatchObject({ class_id: fx.farClass, status: 'active' });
  });

  it('舊班的餐：新班那天有課的不列、留著；新班沒課那天的勾取消會成功（二讀 1）', async () => {
    const { e } = await oldClass();
    await session(fx.art, later(2));
    await meal(later(2));
    await meal(later(3));
    // 送出時新班已經開了，settleInTx 重算不會再列 later(2)；視窗要照同一份，不然勾了一直 409 stale
    expect((await preview(e)).data.plan.meals.map((m: any) => m.date)).toEqual([later(3)]);
    expect(await transfer(e, { cancelMeals: [later(3)] })).toMatchObject({ status: 200 });
    expect(
      await q(
        'select meal_date::text as d, ordered from meal_records where org_id = $1 order by meal_date',
        [ctx.orgId],
      ),
    ).toEqual([
      { d: later(2), ordered: true },
      { d: later(3), ordered: false },
    ]);
  });

  it('額滿：結束日已過、狀態還沒換的不佔名額，視窗跟送出一樣讓他轉（二讀 2）', async () => {
    const { e } = await oldClass();
    const gone = await enroll(fx.tiny, 'active', fx.other);
    await q('update enrollments set effective_to = $2 where id = $1', [gone, ago(1)]);
    expect((await preview(e, fx.tiny)).data.block).toBeNull();
    expect(await transfer(e, { classId: fx.tiny })).toMatchObject({ status: 200 });
  });

  it('已結束：新班昨天結束、開始日補選在結束前，視窗就擋，跟送出一樣 409（二讀 2）', async () => {
    const { e } = await oldClass();
    const ended = await one(
      "insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, '已結束班', $4)",
      [ctx.orgId, fx.campus, fx.course2, ago(1)],
    );
    expect((await preview(e, ended, ago(3), ago(5))).data.block).toMatchObject({
      error: 'class-ended',
    });
    expect(await transfer(e, { classId: ended, startDate: ago(3), lastDay: ago(5) })).toMatchObject(
      { status: 409, error: 'class-ended' },
    );
  });

  it('新班今天開始、早上刷過卡：今天還沒下課那堂補成有來（同收款轉正式，二讀 3）', async () => {
    const { e } = await oldClass();
    // 還沒下課的那堂到深夜，幾點跑都一樣（同 withdraw-3277）
    const { event } = await session(fx.art, day, ['14:30', '23:59']);
    await card(day);
    expect(await transfer(e, { lastDay: ago(1), startDate: day })).toMatchObject({ status: 200 });
    expect(
      await q<{ status: string }>(
        'select status::text from attendance_records where event_id = $1 and student_id = $2',
        [event, fx.student],
      ),
    ).toEqual([{ status: 'present' }]);
  });

  it('開始日早於今天：那幾天刷過卡的堂列給行政自己補，系統不寫（#3490）', async () => {
    const { e } = await oldClass();
    const past = await session(fx.art, ago(2));
    await card(ago(2));
    const res = await transfer(e, { lastDay: ago(5), startDate: ago(3) });
    expect(res).toMatchObject({ status: 200 });
    expect(res.data.arrivalsToMark).toEqual([
      expect.objectContaining({
        enrollmentId: res.data.enrollmentId,
        toConfirm: [expect.objectContaining({ sessionId: past.id, date: ago(2) })],
      }),
    ]);
    expect(await q('select id from attendance_records where event_id = $1', [past.event])).toEqual(
      [],
    );
  });

  it('合開帳單先轉 A 班（抵不完）、再轉同一張上的 C 班（有折抵）：A 班仍算轉班結算中，不被 C 的折抵當成之後退過錢', async () => {
    // 一張帳單兩班各 3,000、繳清 6,000
    const a = await enroll(fx.math);
    const cClass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, 'C 班')",
      [ctx.orgId, fx.campus, fx.course],
    );
    const c = await enroll(cClass);
    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $3, $4)`,
      [ctx.orgId, fx.student, ago(30), ctx.userId],
    );
    for (const e of [a, c]) {
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id, billing_period_id)
         values ($1, 'tuition', 3000, $2, $3)`,
        [invoice, e, period],
      );
    }
    await q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'payment', 6000, $3, 'cash', $4)`,
      [ctx.orgId, invoice, day, ctx.userId],
    );
    // A：少收 1,800、新班只收 100 → 抵 100，剩 1,700 進待退
    expect(await transfer(a, { first: { amount: 100, amountNote: '只剩幾堂' } })).toMatchObject({
      status: 200,
      data: { credits: [{ amount: 100 }], refund: W - 100 },
    });
    // C：少收 1,800、新班 2,800 → 這次多出來的 1,800 全抵（C 的折抵退款晚於 A 的退班結算）
    expect(await transfer(c, { classId: fx.tiny })).toMatchObject({
      status: 200,
      data: { credits: [{ fromInvoiceId: invoice, amount: W }] },
    });
    expect(await money(invoice)).toEqual({ total: 6000 - 2 * W, net: 6000 - 100 - W });
    // 家長帳單「已退班，結算中」寫哪幾班就是這份（parent/billing.ts 的 withdrawal.classNames）
    const settling = await withdrawSettling(pool!, {
      orgId: ctx.orgId,
      studentId: fx.student,
      invoiceIds: [invoice],
    });
    expect(settling.get(invoice)).toEqual({
      classNames: ['A 班', 'C 班'],
      kept: false,
      transfer: true,
    });
  });

  it('擋：同一班、日期重疊、額滿、別分校範圍外、沒有財務管理權限', async () => {
    const { e } = await oldClass();
    expect(await transfer(e, { classId: fx.math })).toMatchObject({
      status: 400,
      error: 'same-class',
    });
    expect(await transfer(e, { startDate: day })).toMatchObject({ status: 400, error: 'overlap' });
    await enroll(fx.tiny, 'active', fx.other);
    expect((await preview(e, fx.tiny)).data.block).toMatchObject({ error: 'full' });
    expect(await transfer(e, { classId: fx.tiny })).toMatchObject({ status: 409, error: 'full' });
    ctx.campusScope = [fx.campus];
    expect(await transfer(e, { classId: fx.farClass })).toMatchObject({ status: 404 });
    ctx.campusScope = null;
    ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_finance');
    expect(await preview(e)).toMatchObject({ status: 403, error: 'FINANCE_REQUIRED' });
    expect(await transfer(e)).toMatchObject({ status: 403 });
    // 都沒動
    expect(await enrollmentsOf()).toEqual([
      { id: e, class_id: fx.math, status: 'active', from_id: null },
    ]);
  });

  it('折抵那筆退款、轉出的舊報名不能單獨刪（FK）；整張帳單、整批報名一起刪放行（seed-demo 清場、契約收尾）', async () => {
    const { e } = await oldClass();
    expect(await transfer(e)).toMatchObject({ status: 200 });
    const refund = (await transfers()).find((p) => p.kind === 'refund')!;
    await expect(q('delete from payment_records where id = $1', [refund.id])).rejects.toMatchObject(
      {
        code: '23503',
      },
    );
    await expect(q('delete from enrollments where id = $1', [e])).rejects.toMatchObject({
      code: '23503',
    });
    await q('delete from session_packs where org_id = $1', [ctx.orgId]);
    await q('delete from session_waivers where org_id = $1', [ctx.orgId]);
    await q('delete from invoices where org_id = $1', [ctx.orgId]);
    await q('delete from attendance_records where org_id = $1', [ctx.orgId]);
    await q('delete from enrollments where org_id = $1', [ctx.orgId]);
    expect(await enrollmentsOf()).toEqual([]);
  });
});
