import { appendFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { prorate } from '../lib/proration';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * 反方席第 4、5 題的查證（計畫席 12-26 派，擁有者要求實跑）：月費 3,000、8 堂、一堂 375。
 * 每則把實際數字印成 `[Qn] {...}`，斷言的是**現況**（之後規則定案、改了程式要跟著改成新的對）。
 * 課都排在 2026 年 11 月（已過去），最後上課日用 11/4（上了 11/2、11/4 兩堂）。
 */

const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
const DB = process.env['DATABASE_URL'];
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

// 數字寫進 VERIFY_OUT（vitest 綠的時候不印 console）；沒給就只印
const log = (tag: string, data: unknown) => {
  const line = `[${tag}] ${JSON.stringify(data)}`;
  if (process.env['VERIFY_OUT']) appendFileSync(process.env['VERIFY_OUT'], `${line}\n`);
  else console.log(line);
};

run('反方席第 4、5 題查證（verify-q45）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', course: '', klass: '', student: '', period: '' };
  const NOV = [
    '2026-11-02',
    '2026-11-04',
    '2026-11-06',
    '2026-11-09',
    '2026-11-11',
    '2026-11-13',
    '2026-11-16',
    '2026-11-18',
  ];

  const send = async (path: string, method: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  };
  const enroll = (from = '2026-11-01', status = 'active') =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, $4, 'monthly', 3000, $5)`,
      [ctx.orgId, fx.klass, fx.student, status, from],
    );
  const bill = async (items: Array<[string, number, string | null, string?]>) => {
    const id = await one(
      `insert into invoices (org_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, '2026-11-01', '2026-11-10', $3)`,
      [ctx.orgId, fx.student, ctx.userId],
    );
    for (const [type, amount, enrollment, note] of items) {
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id, period_month, note)
         values ($1, $2::invoice_item_type, $3, $4, case when $2::text = 'tuition' then '2026-11-01'::date end, $5)`,
        [id, type, amount, enrollment, note ?? null],
      );
    }
    return id;
  };
  const pay = (invoice: string, amount: number) =>
    q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'payment', $3, '2026-11-01', 'cash', $4)`,
      [ctx.orgId, invoice, amount, ctx.userId],
    );
  const session = async (date: string, status: string | null) => {
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, '10:00', '11:00', $3)`,
      [ctx.orgId, date, fx.campus],
    );
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, '10:00', '11:00', 'scheduled', 'unassigned', $4)`,
      [ctx.orgId, fx.klass, date, event],
    );
    if (status) {
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
         values ($1, $2, $3, $4, 'admin')`,
        [ctx.orgId, event, fx.student, status],
      );
    }
  };
  /** 11 月 8 堂；前 `present` 堂出席、其餘沒紀錄 */
  const november = async (present = 2, absentAt: number[] = []) => {
    for (const [i, d] of NOV.entries()) {
      await session(d, absentAt.includes(i) ? 'absent' : i < present ? 'present' : null);
    }
  };
  const invoice = async (id: string) =>
    (
      await q<{ total: number; net: number; items: unknown }>(
        `select (select coalesce(sum(amount),0)::int from invoice_items where invoice_id = i.id) as total,
                (select coalesce(sum(case when kind='refund' then -amount else amount end),0)::int
                   from payment_records where invoice_id = i.id) as net,
                (select json_agg(json_build_object('type', type, 'amount', amount::int, 'note', note,
                        'refund_payment_id', refund_payment_id is not null) order by created_at, id)
                   from invoice_items where invoice_id = i.id) as items
           from invoices i where i.id = $1`,
        [id],
      )
    )[0]!;
  const refund = (inv: string, amount: number, extra: object = {}) =>
    send(`/api/invoices/${inv}/payments`, 'POST', {
      kind: 'refund',
      amount,
      method: 'cash',
      paidAt: '2026-11-20',
      note: '查證退費',
      ...extra,
    });
  const quote = (e: string, lastDay: string) =>
    send(`/api/enrollments/${e}/withdrawal?lastDay=${lastDay}`, 'GET');
  const withdraw = (e: string, body: object) =>
    send(`/api/enrollments/${e}/withdrawal`, 'POST', {
      reason: '查證',
      invoices: [],
      cancelMeals: [],
      ...body,
    });

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('verify-q45 查證')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二數學')",
      [ctx.orgId, fx.campus, fx.course],
    );
    fx.student = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J2')", [
      ctx.orgId,
    ]);
    const calendar = await one(
      "insert into billing_calendars (org_id, name) values ($1, '學期制')",
      [ctx.orgId],
    );
    fx.period = await one(
      `insert into billing_periods (org_id, name, start_date, end_date, calendar_id)
       values ($1, '秋季', '2026-09-01', '2026-10-31', $2)`,
      [ctx.orgId, calendar],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of ['attendance_records', 'session_packs', 'sessions', 'events']) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from invoices where org_id = $1', [ctx.orgId]);
    await q('delete from enrollments where org_id = $1', [ctx.orgId]);
  };
  beforeEach(clear);
  afterAll(async () => {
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

  it('Q1 已繳清 3,000、上 2 堂退班，帳單不動；之後退 2,250：不收了／要重收／不選', async () => {
    const results: Record<string, unknown> = {};
    for (const choice of ['waive', 'recollect', 'none'] as const) {
      await clear();
      const e = await enroll();
      await november(2);
      const inv = await bill([['tuition', 3000, e]]);
      await pay(inv, 3000);
      const qt = await quote(e, '2026-11-04');
      const wd = await withdraw(e, { lastDay: '2026-11-04' });
      const afterWithdraw = await invoice(inv);
      const rf = await refund(inv, 2250, choice === 'none' ? {} : { disposition: choice });
      results[choice] = {
        quote: {
          status: qt.status,
          open: qt.body?.data?.open?.length,
          refundable: qt.body?.data?.refundable?.map((r: any) => ({
            usedAmount: r.usedAmount,
            refund: r.refund,
          })),
        },
        withdraw: wd.status,
        afterWithdraw: { total: afterWithdraw.total, net: afterWithdraw.net },
        refund: { status: rf.status, code: rf.body?.code },
        afterRefund: await invoice(inv),
      };
    }
    log('Q1', results);
    expect((results['waive'] as any).afterRefund.total).toBe(750);
  });

  // 原本實跑出 usedAmount 188、可退 562（R22 負明細被當折扣再乘一次比例）；修好後是下面這樣
  it('Q2 上 2 堂時退 2,250 選不收了（帳單 750）：立刻退班、多上兩堂才退班，都收 750、不提示可退', async () => {
    const e = await enroll();
    await november(2);
    const inv = await bill([['tuition', 3000, e]]);
    await pay(inv, 3000);
    expect((await refund(inv, 2250, { disposition: 'waive' })).status).toBe(201);
    expect(await invoice(inv)).toMatchObject({ total: 750, net: 750 });

    const now = await quote(e, '2026-11-04');
    expect(now.status).toBe(200);
    expect(now.body.data.open).toEqual([]);
    expect(now.body.data.refundable).toEqual([]);

    // 選不收了之後又上了兩堂（11/6、11/9）才退班：說好不收的不收回來，也不會算成可以再退
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       select $1, s.event_id, $2, 'present', 'admin' from sessions s
        where s.org_id = $1 and s.session_date in ('2026-11-06', '2026-11-09')`,
      [ctx.orgId, fx.student],
    );
    const later = await quote(e, '2026-11-09');
    expect(later.status).toBe(200);
    expect(later.body.data.open).toEqual([]);
    expect(later.body.data.refundable).toEqual([]);
  });

  it('Q3 負明細 −750（模擬停權免 2 堂）後再上課、上到第 6 堂（第 3、4 堂是停權）退班', async () => {
    const e = await enroll();
    for (const [i, d] of NOV.entries()) {
      // 第 1、2 堂出席；第 3、4 堂停權中（沒紀錄）；第 5、6 堂出席；之後沒上
      await session(d, [0, 1, 4, 5].includes(i) ? 'present' : null);
    }
    const inv = await bill([
      ['tuition', 3000, e],
      ['adjustment', -750, e, '停權免 2 堂（模擬）'],
    ]);
    await pay(inv, 2250);
    const qt = await quote(e, '2026-11-13');
    const d = qt.body?.data;
    log('Q3', {
      quote: qt.status,
      error: qt.body?.error,
      open: d?.open?.map((o: any) => ({
        amount: o.amount,
        usedAmount: o.usedAmount,
        usage: o.usage,
      })),
      refundable: d?.refundable?.map((o: any) => ({
        amount: o.amount,
        usedAmount: o.usedAmount,
        refund: o.refund,
        usage: o.usage,
      })),
      correctByRule: { attended: 4, charge: 1500, refund: 750 },
    });
    expect(qt.status).toBe(200);
  });

  it('Q4 負明細 −750 後退 750：(a) 已繳 3,000 不問、(b) 已繳 2,250 會問，選不收了再免一次', async () => {
    const e = await enroll();
    await november(2);
    const a = await bill([
      ['tuition', 3000, e],
      ['adjustment', -750, e, '停權恢復：未繳直接減（模擬）'],
    ]);
    await pay(a, 3000);
    const ra = await refund(a, 750);
    const b = await bill([
      ['tuition', 3000, e],
      ['adjustment', -750, e, '停權恢復：未繳直接減（模擬）'],
    ]);
    await pay(b, 2250);
    const rbNone = await refund(b, 750);
    const rbWaive = await refund(b, 750, { disposition: 'waive' });
    log('Q4', {
      a: { refund: ra.status, code: ra.body?.code, after: await invoice(a) },
      b: {
        withoutChoice: { status: rbNone.status, code: rbNone.body?.code },
        waive: { status: rbWaive.status },
        after: await invoice(b),
      },
    });
    expect(ra.status).toBe(201);
  });

  // 預定退班（#3430）合進來之前這支模組不存在，就略過
  const SCHEDULE = fileURLToPath(import.meta.resolve('../lib/withdrawal-schedule.ts'));
  it.skipIf(!existsSync(SCHEDULE))(
    'Q5 預定退班到期：先變退班、錢還沒算；中間的帳單與開帳',
    async () => {
      const e = await enroll('2026-12-01');
      for (const d of [
        '2026-12-21',
        '2026-12-23',
        '2027-01-04',
        '2027-01-11',
        '2027-01-18',
        '2027-01-25',
      ]) {
        await session(d, d < '2026-12-26' ? 'present' : null);
      }
      const inv = await one(
        `insert into invoices (org_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, '2026-12-01', '2026-12-10', $3)`,
        [ctx.orgId, fx.student, ctx.userId],
      );
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id, period_month)
       values ($1, 'tuition', 3000, $2, '2026-12-01')`,
        [inv, e],
      );
      const state = async () =>
        (
          await q<{ status: string; effective_to: string | null; plans: unknown }>(
            `select status::text, effective_to::text,
                  (select json_agg(json_build_object('last_day', last_day::text, 'ended', ended_at is not null))
                     from enrollment_withdrawal_plans where enrollment_id = e.id) as plans
             from enrollments e where id = $1`,
            [e],
          )
        )[0]!;
      const preview = async (periodMonth: string) => {
        const r = await send('/api/billing-runs/preview', 'POST', { periodMonth });
        return r.status === 200
          ? { tuitionEnrollments: r.body.tuitionEnrollments, tuitionTotal: r.body.tuitionTotal }
          : { status: r.status, code: r.body?.code };
      };
      const sched = await send(`/api/enrollments/${e}/scheduled-withdrawal`, 'PUT', {
        lastDay: '2027-01-15',
        reason: '查證：預定退班',
        cancelMeals: [],
      });
      const afterSchedule = {
        schedule: { status: sched.status, body: sched.body },
        enrollment: await state(),
        invoice: await invoice(inv),
        previewJan: await preview('2027-01'),
        previewFeb: await preview('2027-02'),
      };
      const { runDueWithdrawals } = (await import(pathToFileURL(SCHEDULE).href)) as {
        runDueWithdrawals: (db: unknown, today: string, orgs: string[]) => Promise<number>;
      };
      const db = await pool!.connect();
      let due = 0;
      try {
        due = await runDueWithdrawals(db, '2027-01-16', [ctx.orgId]);
      } finally {
        db.release();
      }
      const qt = await quote(e, '2027-01-15');
      // 路由用真的今天（還沒到 1/15）會回 future；直接用 1/16 當今天叫試算
      const { planSettlement } = await import('../lib/withdraw-settlement');
      const direct = await planSettlement(pool!, {
        orgId: ctx.orgId,
        enrollmentId: e,
        today: '2027-01-16',
        now: '09:00',
      });
      log('Q5', {
        planOn0116: direct.ok
          ? {
              lastDay: direct.plan.lastDay,
              open: direct.plan.open.map((o) => ({
                amount: o.amount,
                usedAmount: o.usedAmount,
                usage: o.usage,
              })),
              refundable: direct.plan.refundable.length,
            }
          : direct,
        afterSchedule,
        runDue: { notified: due },
        afterDue: {
          enrollment: await state(),
          invoice: await invoice(inv),
          quote: {
            status: qt.status,
            code: qt.body?.code ?? qt.body?.error,
            lastDay: qt.body?.data?.lastDay,
            open: qt.body?.data?.open?.map((o: any) => ({
              amount: o.amount,
              usedAmount: o.usedAmount,
              usage: o.usage,
            })),
          },
          previewFeb: await preview('2027-02'),
        },
      });
      expect(sched.status).toBe(200);
    },
  );

  it('Q6 期繳 15,000、這一期只排了 16 堂：退班與插班試算每堂多少', async () => {
    const dates: string[] = [];
    for (let i = 0; i < 16; i++) {
      const d = new Date(Date.UTC(2026, 8, 2 + i * 3)).toISOString().slice(0, 10);
      dates.push(d);
    }
    const e = await enroll('2026-09-01');
    for (const [i, d] of dates.entries()) await session(d, i < 2 ? 'present' : null);
    const inv = await one(
      `insert into invoices (org_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, '2026-09-01', '2026-09-10', $3)`,
      [ctx.orgId, fx.student, ctx.userId],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, billing_period_id)
       values ($1, 'tuition', 15000, $2, $3)`,
      [inv, e, fx.period],
    );
    const qt = await quote(e, dates[1]!);
    const o = qt.body?.data?.open?.[0];
    const insertion = prorate(
      'sessions',
      15000,
      { start: '2026-09-01', end: '2026-10-31' },
      { from: dates[8]!, to: null },
      dates,
    );
    log('Q6', {
      sessionsInDb: dates.length,
      quote: qt.status,
      withdrawal: o && { amount: o.amount, usedAmount: o.usedAmount, usage: o.usage },
      perSessionByDb: 15000 / 16,
      perSessionIf40: 15000 / 40,
      insertionFrom9th: insertion,
    });
    expect(qt.status).toBe(200);
  });

  it('Q7 作廢重開：同一張上的負明細（含 R22 不收了那列）會不會帶到新單', async () => {
    const active = await enroll();
    await november(2);
    const inv = await bill([
      ['tuition', 3000, active],
      ['adjustment', -750, active, '停權免 2 堂（模擬）'],
    ]);
    await pay(inv, 1000);
    const rf = await refund(inv, 1000, { disposition: 'waive' });
    // 繳過錢之後才加上去的待繳費報名：作廢時才會要你選「重開」
    const pending = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'pending_payment', 'monthly', 3000, '2026-12-01')`,
      [
        ctx.orgId,
        await one(
          "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二英文')",
          [ctx.orgId, fx.campus, fx.course],
        ),
        fx.student,
      ],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, period_month)
       values ($1, 'tuition', 2000, $2, '2026-12-01')`,
      [inv, pending],
    );
    const before = await invoice(inv);
    const vd = await send(`/api/invoices/${inv}/void`, 'POST', {
      reason: '開錯重開',
      pending: { kind: 'reopen' },
    });
    const [created] = await q<{ id: string }>(
      'select id from invoices where org_id = $1 and id <> $2 and voided_at is null',
      [ctx.orgId, inv],
    );
    log('Q7', {
      refund: rf.status,
      before,
      void: { status: vd.status, code: vd.body?.code, error: vd.body?.error },
      reopened: created ? await invoice(created.id) : null,
    });
    expect(rf.status).toBe(201);
  });

  it('Q8 堂數制：缺席已扣 1 堂的包，再退費選不收了，剩餘會不會少兩堂', async () => {
    const results: Record<string, unknown> = {};
    for (const amount of [300, 2700]) {
      await clear();
      const e = await enroll();
      await november(0, [0]); // 第 1 堂缺席（扣 1 堂），其餘沒紀錄
      const inv = await bill([['session_pack', 3000, e]]);
      const [item] = await q<{ id: string }>('select id from invoice_items where invoice_id = $1', [
        inv,
      ]);
      const pack = await one(
        `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id)
         values ($1, $2, 10, '2026-11-01', $3)`,
        [ctx.orgId, e, item!.id],
      );
      await pay(inv, 3000);
      const rf = await refund(inv, amount, { disposition: 'waive' });
      const [p] = await q<{ purchased: number; released: number }>(
        'select purchased_count as purchased, released_count as released from session_packs where id = $1',
        [pack],
      );
      const summary = await send(`/api/session-packs?enrollmentId=${e}`, 'GET');
      results[String(amount)] = {
        refund: { status: rf.status, code: rf.body?.code },
        pack: p,
        deducted: 1,
        remainingBySql: p!.purchased - p!.released - 1,
        api: { status: summary.status, body: summary.body?.data ?? summary.body },
      };
    }
    log('Q8', results);
    expect(results).toBeTruthy();
  });

  it('Q9 已繳 0 元的帳單：退費 0 元、退 375 元會怎樣；能不能免幾堂', async () => {
    const e = await enroll();
    await november(2);
    const inv = await bill([['tuition', 3000, e]]);
    const zero = await refund(inv, 0, { disposition: 'waive' });
    const some = await refund(inv, 375, { disposition: 'waive' });
    log('Q9', {
      zero: { status: zero.status, code: zero.body?.code, error: zero.body?.error },
      some: { status: some.status, code: some.body?.code, error: some.body?.error },
      after: await invoice(inv),
    });
    expect(zero.status).toBe(400);
  });
});
