import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { withdrawSettling } from '../lib/overpaid-queue';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * 家長端「已退班，結算中」（#3512），對真的本機 PostgREST＋Postgres 跑：退班、退費、決定不退、撤回都走真的端點，
 * 每一步看家長拿到什麼。反方席那張七列的表＋兩個會貼錯的情況（手打「退班：」的折扣、整筆補收回來）。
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

const ctx = { orgId: '', userId: '', child: '', role: 'admin' };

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
      set('roles', [ctx.role]);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', ctx.role);
      const scope = ctx.role === 'parent' ? [ctx.child] : null;
      set('studentScope', scope);
      set('childDb', createChildDb(supabase as never, scope, ctx.orgId, pool as never));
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

run('家長端「已退班，結算中」（#3512）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const at = (n: number) => addDaysToDateString(today, n);
  const fx = { campus: '', math: '', english: '', period: '' };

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
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
  };
  const pay = (invoice: string, amount: number) =>
    q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'payment', $3, $4, 'cash', $5)`,
      [ctx.orgId, invoice, amount, today, ctx.userId],
    );
  const adjust = (invoice: string, enrollment: string, amount: number, note: string) =>
    q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, note)
       values ($1, 'adjustment', $2, $3, $4)`,
      [invoice, amount, enrollment, note],
    );
  /** 數學 3,000＋英文 2,000 開同一張，已繳 `paid` */
  const bill = async (paid = 5000) => {
    const ids: string[] = [];
    for (const klass of [fx.math, fx.english]) {
      ids.push(
        await one(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
           values ($1, $2, $3, 'active', 'period', 3000, $4)`,
          [ctx.orgId, klass, ctx.child, at(-10)],
        ),
      );
    }
    const [math, english] = ids as [string, string];
    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, $3, $4, $4, $5)`,
      [ctx.orgId, fx.campus, ctx.child, today, ctx.userId],
    );
    for (const [enrollment, amount] of [
      [math, 3000],
      [english, 2000],
    ] as const) {
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id, billing_period_id)
         values ($1, 'tuition', $2, $3, $4)`,
        [invoice, amount, enrollment, fx.period],
      );
    }
    await pay(invoice, paid);
    return { math, english, invoice };
  };
  /** 上到昨天退班，財務填少收 `waive` */
  const withdraw = async (enrollment: string, waive: number) => {
    const lastDay = at(-1);
    const plan = await send(`/api/enrollments/${enrollment}/withdrawal?lastDay=${lastDay}`);
    const res = await send(`/api/enrollments/${enrollment}/withdrawal`, 'POST', {
      lastDay,
      reason: '搬家',
      keepNote: '照談好的',
      invoices: plan.body.data.invoices.map((i: any) => ({
        id: i.id,
        waive,
        total: i.amount + i.othersAmount,
        netPaid: i.netPaid,
      })),
      unbilled: [],
      cancelMeals: [],
    });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
  };
  /** 退數學那 1,500（已退班的多繳） */
  const refund = async (invoice: string, math: string) =>
    expect(
      (
        await send(`/api/invoices/${invoice}/refunds`, 'POST', {
          reason: 'withdrawn',
          enrollmentId: math,
          method: 'cash',
          expected: { total: 3500, netPaid: 5000 },
        })
      ).status,
    ).toBe(201);
  const keep = async (invoice: string, total: number, netPaid: number) => {
    const res = await send(`/api/invoices/${invoice}/keep-overpaid`, 'POST', {
      note: '家長說不用退',
      expected: { total, netPaid },
    });
    expect(res.status).toBe(201);
    return res.body.actionId as string;
  };
  /** 家長看到的：這張的狀態、退班結算，與頁首兩個數字 */
  const seen = async (invoice: string) => {
    ctx.role = 'parent';
    const res = await send(`/api/me/billing?childId=${ctx.child}`);
    ctx.role = 'admin';
    expect(res.status).toBe(200);
    const row = res.body.data.find((i: any) => i.id === invoice);
    return {
      status: row.status,
      withdrawal: row.withdrawal,
      overpaid: res.body.meta.overpaid,
      settling: res.body.meta.settlingClasses,
    };
  };
  const SETTLING = {
    status: 'paid',
    withdrawal: { classNames: ['國二數學'], kept: false, transfer: false },
    overpaid: 0,
    settling: ['國二數學'],
  };
  const PLAIN = { status: 'paid', withdrawal: null, overpaid: 0, settling: [] };
  const queued = async () =>
    (await send('/api/invoices/overpaid-queue')).body.data.map((r: any) => [
      r.invoiceId,
      r.fromWithdrawal,
    ]);

  const clear = async () => {
    for (const table of ['session_waivers', 'invoices', 'enrollments', 'sessions', 'events']) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3512 契約：退班結算中')", []);
    const org = ctx.orgId;
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [org]);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [org]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '國二', $3)",
      [org, fx.campus, subject],
    );
    for (const [key, name] of [
      ['math', '國二數學'],
      ['english', '國二英文'],
    ] as const) {
      fx[key] = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [org, fx.campus, course, name],
      );
    }
    ctx.child = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J2')", [
      org,
    ]);
    const calendar = await one(
      "insert into billing_calendars (org_id, name) values ($1, '學期制')",
      [org],
    );
    fx.period = await one(
      `insert into billing_periods (org_id, name, start_date, end_date, calendar_id)
       values ($1, '這一期', $2, $3, $4)`,
      [org, at(-10), at(30), calendar],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  beforeEach(async () => {
    ctx.role = 'admin';
    await clear();
    // 數學：上過一堂、之後還有兩堂
    for (const date of [at(-7), at(7), at(14)]) {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '10:00', '11:00', $3)`,
        [ctx.orgId, date, fx.campus],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '10:00', '11:00', 'scheduled', 'unassigned', $4)`,
        [ctx.orgId, fx.math, date, event],
      );
    }
  });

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

  it('數學少收 1,500 還沒處理 → 國二數學結算中、頁首不算多繳；退了 1,500 → 已繳清', async () => {
    const { math, invoice } = await bill();
    expect(await seen(invoice)).toEqual(PLAIN);
    await withdraw(math, 1500);
    expect(await seen(invoice)).toEqual(SETTLING);
    expect(await queued()).toEqual([[invoice, true]]);
    await refund(invoice, math);
    expect(await seen(invoice)).toEqual(PLAIN);
  });

  it('決定不退 → 不是結算中也不算多繳；撤回 → 回到結算中', async () => {
    const { math, invoice } = await bill();
    await withdraw(math, 1500);
    const action = await keep(invoice, 3500, 5000);
    expect(await seen(invoice)).toEqual({
      ...PLAIN,
      withdrawal: { classNames: ['國二數學'], kept: true, transfer: false },
    });
    const undone = await send(`/api/invoices/${invoice}/refunds/${action}/revoke`, 'POST', {
      moneyReturned: false,
      note: '選錯了',
    });
    expect(undone.status).toBe(200);
    expect(await seen(invoice)).toEqual(SETTLING);
  });

  it('帳單 id 對、學生不對 → 拿不到（SQL 綁學生）', async () => {
    const { math, invoice } = await bill();
    await withdraw(math, 1500);
    const other = await one(
      "insert into students (org_id, name, grade) values ($1, '小華', 'J2')",
      [ctx.orgId],
    );
    const ask = (studentId: string) =>
      withdrawSettling(pool!, { orgId: ctx.orgId, studentId, invoiceIds: [invoice] });
    expect((await ask(ctx.child)).get(invoice)?.classNames).toEqual(['國二數學']);
    expect((await ask(other)).size).toBe(0);
  });

  it('只有退款紀錄、沒有退費動作的也算退過了：之後又多繳 → 不說數學結算中', async () => {
    const { math, english, invoice } = await bill();
    await withdraw(math, 1500);
    await q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'refund', 1500, $3, 'cash', $4)`,
      [ctx.orgId, invoice, today, ctx.userId],
    );
    await adjust(invoice, english, -375, '停課');
    expect(await seen(invoice)).toEqual({ ...PLAIN, overpaid: 375 });
  });

  it('減的明細連到別種退費動作 → 不是退班結算，照舊多繳', async () => {
    const { math, invoice } = await bill();
    const action = await one(
      `insert into refund_actions (org_id, invoice_id, enrollment_id, reason, amount, created_by)
       values ($1, $2, $3, 'item', 0, $4)`,
      [ctx.orgId, invoice, math, ctx.userId],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, note, refund_action_id)
       values ($1, 'adjustment', -300, $2, '少收', $3)`,
      [invoice, math, action],
    );
    expect(await seen(invoice)).toEqual({ ...PLAIN, overpaid: 300 });
  });

  it('退完後同一張的英文停課退 375 → 照舊多繳 375，不說數學結算中', async () => {
    const { math, english, invoice } = await bill();
    await withdraw(math, 1500);
    await refund(invoice, math);
    await adjust(invoice, english, -375, '停課');
    expect(await seen(invoice)).toEqual({ ...PLAIN, overpaid: 375 });
    expect(await queued()).toEqual([[invoice, false]]);
  });

  it('數學少收、但整張還沒繳清 → 待繳，不加字', async () => {
    const { math, invoice } = await bill(3000);
    await withdraw(math, 1500);
    expect(await seen(invoice)).toEqual({ ...PLAIN, status: 'partial' });
  });

  it('預定之後才退班 → 跟平常一樣', async () => {
    const { math, invoice } = await bill();
    const res = await send(`/api/enrollments/${math}/scheduled-withdrawal`, 'PUT', {
      lastDay: at(11),
      reason: '搬家',
    });
    expect(res.status).toBe(200);
    expect(await seen(invoice)).toEqual(PLAIN);
  });

  it('同一張兩班都退 → 兩個班名都寫', async () => {
    const { math, english, invoice } = await bill();
    await withdraw(math, 1500);
    await withdraw(english, 500);
    const names = (await seen(invoice)).settling;
    expect([...names].sort()).toEqual(['國二數學', '國二英文'].sort());
  });

  it('行政手打「退班：」的折扣不算退班結算：照舊多繳', async () => {
    const { math, invoice } = await bill();
    await adjust(invoice, math, -300, '退班：手動折扣');
    expect(await seen(invoice)).toEqual({ ...PLAIN, overpaid: 300 });
  });

  it('退班減的整筆補收回來之後，別班又多繳 → 不說數學結算中', async () => {
    const { math, english, invoice } = await bill();
    await q('delete from sessions where org_id = $1', [ctx.orgId]); // 列不出堂的才有整筆補收
    await withdraw(math, 1500);
    const [action] = await q<{ id: string }>(
      "select id from refund_actions where invoice_id = $1 and reason = 'withdrawal_settle'",
      [invoice],
    );
    const res = await send(`/api/invoices/${invoice}/recharges`, 'POST', {
      actionId: action!.id,
      note: '記錯了',
    });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    await adjust(invoice, english, -375, '停課');
    expect(await seen(invoice)).toEqual({ ...PLAIN, overpaid: 375 });
  });

  it('退完之後作廢重開（退的錢留在舊單）、又多繳 → 不說數學結算中', async () => {
    const { math, english, invoice } = await bill();
    await withdraw(math, 1500);
    await refund(invoice, math);
    // 作廢要先歸零、重開要有待繳費的報名
    await q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'refund', 3500, $3, 'cash', $4)`,
      [ctx.orgId, invoice, today, ctx.userId],
    );
    await q("update enrollments set status = 'pending_payment' where id = $1", [english]);
    const res = await send(`/api/invoices/${invoice}/void`, 'POST', {
      reason: '開錯了',
      pending: { kind: 'reopen' },
    });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    const next = res.body.reopened.id as string;
    await pay(next, 3500);
    await adjust(next, english, -375, '停課');
    expect(await seen(next)).toEqual({ ...PLAIN, overpaid: 375 });
  });
});
