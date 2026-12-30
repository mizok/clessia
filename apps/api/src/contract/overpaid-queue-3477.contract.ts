// scope-contract: GET /api/invoices/overpaid-queue
// scope-contract: POST /api/invoices/:id/keep-overpaid
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * 待退清單（#3477 PR2，計畫席 12-27 定甲），對真的本機 PostgREST＋Postgres 跑：
 * 沒作廢、已繳比應繳多的列出來；退完或「不退」寫原因才消失；多繳金額變了回到清單；
 * 「不退」那筆的 amount 是當時多繳的金額、不是錢（已退、退費證明、營收報表都不動）。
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

run('待退清單（#3477 PR2）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const fx = { campus: '', other: '', math: '', art: '', student: '', math_e: '', art_e: '' };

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
    return { status: res.status, body: (await res.json()) as any };
  };
  /** 一張帳單：明細 `[金額, 報名]`，`campus` 預設本校 */
  const bill = async (items: Array<[number, string]>, campus = fx.campus) => {
    const id = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, $3, $4, $4, $5)`,
      [ctx.orgId, campus, fx.student, day, ctx.userId],
    );
    for (const [amount, enrollment] of items) {
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id) values ($1, 'tuition', $2, $3)`,
        [id, amount, enrollment],
      );
    }
    return id;
  };
  const pay = (invoice: string, amount: number) =>
    q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'payment', $3, $4, 'cash', $5)`,
      [ctx.orgId, invoice, amount, day, ctx.userId],
    );
  const queue = async (qs = '') => (await send(`/api/invoices/overpaid-queue${qs}`)).body.data;
  const keep = (invoice: string, body: object) =>
    send(`/api/invoices/${invoice}/keep-overpaid`, 'POST', body);
  const options = async (invoice: string) =>
    (await send(`/api/invoices/${invoice}/refund-options`)).body.data;
  const revoke = (invoice: string, action: string) =>
    send(`/api/invoices/${invoice}/refunds/${action}/revoke`, 'POST', {
      moneyReturned: false,
      note: '選錯了',
    });

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3477 契約：待退清單')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    for (const key of ['math', 'art'] as const) {
      fx[key] = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, fx.campus, course, key === 'math' ? '國二數學' : '美術'],
      );
    }
    fx.student = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J2')", [
      ctx.orgId,
    ]);
    for (const key of ['math', 'art'] as const) {
      fx[`${key}_e`] = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, fx[key], fx.student],
      );
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    await q('delete from invoices where org_id = $1', [ctx.orgId]);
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
      'audit_logs',
      'enrollments',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  });

  it('列沒作廢、已繳比應繳多的：學生、帳單上的班、可退多少；剛好繳清、還欠、作廢的不列；分校照帳單分校', async () => {
    const over = await bill([
      [1000, fx.math_e],
      [600, fx.art_e],
    ]);
    await pay(over, 2000);
    const exact = await bill([[1000, fx.math_e]]);
    await pay(exact, 1000);
    const owing = await bill([[1000, fx.math_e]]);
    await pay(owing, 300);
    const voided = await bill([[1000, fx.math_e]]);
    await q("update invoices set voided_at = now(), void_reason = '契約：作廢' where id = $1", [
      voided,
    ]);
    const elsewhere = await bill([[500, fx.math_e]], fx.other);
    await pay(elsewhere, 800);

    expect(await queue()).toEqual([
      expect.objectContaining({
        invoiceId: over,
        studentName: '小明',
        classNames: ['國二數學', '美術'],
        total: 1600,
        netPaid: 2000,
        overpaid: 400,
      }),
      expect.objectContaining({ invoiceId: elsewhere, overpaid: 300 }),
    ]);
    // 頂欄選本校、或只管本校的：分校那張不列
    expect((await queue(`?campusId=${fx.campus}`)).map((r: any) => r.invoiceId)).toEqual([over]);
    ctx.campusScope = [fx.campus];
    expect((await queue()).map((r: any) => r.invoiceId)).toEqual([over]);
    // 範圍外的帳單不能記不退：跟不存在一樣
    expect(
      await keep(elsewhere, { note: 'x', expected: { total: 500, netPaid: 800 } }),
    ).toMatchObject({ status: 404 });
    ctx.campusScope = [];
    expect(await queue()).toEqual([]);
  });

  it('不退：要寫原因、畫面上的數字要對得上；記了就不列，退費視窗列「決定不退 N 元」可撤回，撤回回到清單', async () => {
    const id = await bill([[1000, fx.math_e]]);
    await pay(id, 1500);
    expect(await keep(id, { note: ' ', expected: { total: 1000, netPaid: 1500 } })).toMatchObject({
      status: 400,
    });
    expect(
      await keep(id, { note: '家長說不用退', expected: { total: 1000, netPaid: 1400 } }),
    ).toMatchObject({ status: 409, body: { code: 'STALE' } });
    expect((await queue()).map((r: any) => r.invoiceId)).toEqual([id]);

    const kept = await keep(id, {
      note: '家長說不用退',
      expected: { total: 1000, netPaid: 1500 },
    });
    expect(kept.status).toBe(201);
    expect(await queue()).toEqual([]);
    expect(
      await keep(id, { note: '再一次', expected: { total: 1000, netPaid: 1500 } }),
    ).toMatchObject({ status: 409, body: { code: 'ALREADY_KEPT' } });
    expect(
      await q(
        `select reason::text, amount, note, payment_id, receipt_no, proof, enrollment_id
           from refund_actions where id = $1`,
        [kept.body.actionId],
      ),
    ).toEqual([
      {
        reason: 'keep_overpaid',
        amount: 500,
        note: '家長說不用退',
        payment_id: null,
        receipt_no: null,
        proof: null,
        enrollment_id: null,
      },
    ]);
    expect((await options(id)).actions).toEqual([
      expect.objectContaining({
        id: kept.body.actionId,
        reason: 'keep_overpaid',
        amount: 500,
        block: null,
      }),
    ]);
    expect(await revoke(id, kept.body.actionId)).toMatchObject({ status: 200 });
    expect((await queue()).map((r: any) => r.invoiceId)).toEqual([id]);
  });

  it('決定不退之後又多繳（多繳金額變了）：回到清單，可退的是現在的數字', async () => {
    const id = await bill([[1000, fx.math_e]]);
    await pay(id, 1500);
    const kept = await keep(id, { note: '家長說不用退', expected: { total: 1000, netPaid: 1500 } });
    expect(kept.status).toBe(201);
    expect(await queue()).toEqual([]);
    await pay(id, 200);
    expect(await queue()).toEqual([expect.objectContaining({ invoiceId: id, overpaid: 700 })]);
    // 退掉之後沒有多繳：不列
    expect(
      (
        await send(`/api/invoices/${id}/refunds`, 'POST', {
          reason: 'overpaid',
          method: 'cash',
          expected: { total: 1000, netPaid: 1700 },
        })
      ).status,
    ).toBe(201);
    expect(await queue()).toEqual([]);
    // 之後退過費，決定不退那筆照樣撤得回（不看之後的退費）
    expect(await revoke(id, kept.body.actionId)).toMatchObject({ status: 200 });
  });

  it('決定不退之後直接退掉、又多繳同樣的金額：舊的決定不算數，回到清單、可以重記（主審核席 #3579）', async () => {
    const id = await bill([[1000, fx.math_e]]);
    await pay(id, 1500);
    const kept = await keep(id, { note: '家長說不用退', expected: { total: 1000, netPaid: 1500 } });
    expect(kept.status).toBe(201);
    // 家長改口：沒先撤回，直接退 500
    expect(
      (
        await send(`/api/invoices/${id}/refunds`, 'POST', {
          reason: 'overpaid',
          method: 'cash',
          expected: { total: 1000, netPaid: 1500 },
        })
      ).status,
    ).toBe(201);
    expect(await queue()).toEqual([]);
    // 又多繳 500：跟舊的決定同額，也要回到清單
    await pay(id, 500);
    expect(await queue()).toEqual([expect.objectContaining({ invoiceId: id, overpaid: 500 })]);
    const again = await keep(id, { note: '這次也不退', expected: { total: 1000, netPaid: 1500 } });
    expect(again.status).toBe(201);
    expect(await queue()).toEqual([]);
  });

  it('不算錢：記了決定不退，帳單的應繳已繳、退費證明、營收報表都不變', async () => {
    const id = await bill([[1000, fx.math_e]]);
    await pay(id, 1500);
    const read = async () => {
      const invoice = (await send(`/api/invoices/${id}`)).body.data;
      const report = (await send(`/api/reports/revenue?dateFrom=${day}&dateTo=${day}`)).body;
      return {
        invoice: { total: invoice.total, netPaid: invoice.netPaid, status: invoice.status },
        report,
        proofs: await q(
          'select 1 from refund_actions where invoice_id = $1 and proof is not null',
          [id],
        ),
        refunds: await q(
          "select 1 from payment_records where invoice_id = $1 and kind = 'refund'",
          [id],
        ),
      };
    };
    const before = await read();
    expect(before.invoice).toMatchObject({ total: 1000, netPaid: 1500 });
    expect(
      (await keep(id, { note: '家長說不用退', expected: { total: 1000, netPaid: 1500 } })).status,
    ).toBe(201);
    expect(await read()).toEqual(before);
  });

  it('先前的退費照樣撤得回：之後的「決定不退」不算之後的退費；決定不退也不被之後的退費、退班擋', async () => {
    const id = await bill([
      [600, fx.math_e],
      [400, fx.art_e],
    ]);
    await pay(id, 1500);
    const refunded = await send(`/api/invoices/${id}/refunds`, 'POST', {
      reason: 'overpaid',
      enrollmentId: fx.math_e,
      method: 'cash',
      expected: { total: 1000, netPaid: 1500 },
    });
    expect(refunded.status).toBe(201);
    // 帳單改小（美術那項拿掉）：又多繳 400，決定不退
    await q('delete from invoice_items where invoice_id = $1 and enrollment_id = $2', [
      id,
      fx.art_e,
    ]);
    const kept = await keep(id, { note: '家長說不用退', expected: { total: 600, netPaid: 1000 } });
    expect(kept.status).toBe(201);
    const earlier = refunded.body.actionId as string;
    expect((await options(id)).actions.find((a: any) => a.id === earlier).block).toBeNull();

    // 之後同一張有退班的決定（不動錢）：決定不退照樣撤得回
    await q(
      `insert into refund_actions (org_id, invoice_id, enrollment_id, reason, amount, note, after_withdrawal)
       values ($1, $2, $3, 'withdrawal_settle', 0, '照收', true)`,
      [ctx.orgId, id, fx.math_e],
    );
    expect(
      (await options(id)).actions.find((a: any) => a.id === kept.body.actionId).block,
    ).toBeNull();
    expect(await revoke(id, kept.body.actionId)).toMatchObject({ status: 200 });
    expect(await revoke(id, earlier)).toMatchObject({ status: 200 });
    expect(await queue()).toEqual([expect.objectContaining({ invoiceId: id, overpaid: 900 })]);
  });
});
