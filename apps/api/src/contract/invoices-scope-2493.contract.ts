// scope-contract: GET /api/invoices
// scope-contract: GET /api/invoices/summary
// scope-contract: GET /api/invoices/by-student
// scope-contract: GET /api/invoices/student/:studentId
// scope-contract: GET /api/invoices/:id
// scope-contract: POST /api/invoices
// scope-contract: POST /api/invoices/:id/items
// scope-contract: DELETE /api/invoices/:id/items/:itemId
// scope-contract: POST /api/invoices/:id/payments
// scope-contract: POST /api/invoices/:id/void
// scope-contract: GET /api/invoices/:id/void-preview
// scope-contract: POST /api/invoices/payments/batch
// scope-contract: GET /api/invoices/:id/refund-options
// scope-contract: POST /api/invoices/:id/refunds/preview
// scope-contract: POST /api/invoices/:id/refunds
// scope-contract: POST /api/invoices/:id/refunds/:actionId/revoke
// scope-contract: POST /api/invoices/:id/recharges
// scope-contract: GET /api/invoices/:id/refund-proofs/:paymentId
// scope-contract: GET /api/invoices/:id/receipt
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **#2493 上半：帳單 8 支舊端點的分校範圍契約認領**（保留類：授權範圍＋金額），對真的本機 PostgREST＋Postgres 跑。
 * 盤點時範圍已 OK（`findScopedInvoice`／`invoiceInScope`：學生與明細的班都要在範圍內），這裡把它釘住。
 *
 * fixture：C1、C2；只在 C2 報名的學生一張帳單（C2 學費 1000）。管理員只被指派 C1。
 * 受限 C1：列表、彙總看不到那張；單筆讀、加明細、刪明細、收款、作廢一律 404（以 id 指名的單筆不透露存在）、
 * 什麼都沒寫；替 C2 的學生開單 404、沒開出來；對一校生的單（範圍內）加明細或開單時指名 C2 的報名 →
 * 404 REFERENCE_NOT_FOUND、沒寫。範圍內放：受限 C1 對一校生的單照常；不受限對 C2 也照常。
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

run('#2493 帳單舊端點看分校範圍', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { c1: '', c2: '', s2: '', e2: '', inv: '', item: '' };
  /** C1 那一份（範圍內放、明細指名別校報名）：一校生、他的 C1 報名、一張 C1 學費單 */
  const own = { s1: '', e1: '', inv: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#2493 契約：帳單範圍')", []);
    fx.c1 = await one("insert into campuses (org_id, name) values ($1, 'C1')", [ctx.orgId]);
    fx.c2 = await one("insert into campuses (org_id, name) values ($1, 'C2')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
      [ctx.orgId, fx.c2, '數學 C2', subject],
    );
    const klass = await one(
      'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
      [ctx.orgId, fx.c2, course, '班 C2'],
    );
    fx.s2 = await one("insert into students (org_id, name, grade) values ($1, '二校生', 'J2')", [
      ctx.orgId,
    ]);
    fx.e2 = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, klass, fx.s2],
    );
    // 開立日寫明台北的今天：不給就用資料庫的 current_date（UTC），每月 1 號 00:00–08:00
    // 會落在上個月，本月彙總數不到（#3713）
    fx.inv = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at) values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3)`,
      [ctx.orgId, fx.s2, getCurrentTaipeiDateString()],
    );
    fx.item = await one(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month)
       values ($1, 'tuition', $2, 1000, '2026-01-01')`,
      [fx.inv, fx.e2],
    );
    const course1 = await one(
      'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
      [ctx.orgId, fx.c1, '數學 C1', subject],
    );
    const class1 = await one(
      'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
      [ctx.orgId, fx.c1, course1, '班 C1'],
    );
    own.s1 = await one("insert into students (org_id, name, grade) values ($1, '一校生', 'J2')", [
      ctx.orgId,
    ]);
    own.e1 = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, class1, own.s1],
    );
    own.inv = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at) values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3)`,
      [ctx.orgId, own.s1, getCurrentTaipeiDateString()],
    );
    await q(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month)
       values ($1, 'tuition', $2, 1000, '2026-01-01')`,
      [own.inv, own.e1],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    // 作廢單的明細有觸發器擋刪 —— 清場用 replica 關掉觸發器（同 record-payments-batch.contract）
    const db = await pool!.connect();
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    for (const sql of [
      'delete from payment_reports where org_id = $1',
      'delete from payment_records where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await db.query(sql, [ctx.orgId]);
    }
    await db.query('COMMIT');
    db.release();
  }, 120_000);

  const call = async (scope: 'all' | 'c1', method: string, path: string, body?: unknown) => {
    ctx.campusScope = scope === 'all' ? null : [fx.c1];
    try {
      return await app.request(
        `/api/invoices${path}`,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        env,
      );
    } finally {
      ctx.campusScope = null;
    }
  };
  const snapshot = async () =>
    JSON.stringify(
      await q(
        `select i.voided_at,
                (select count(*)::int from invoice_items x where x.invoice_id = i.id) items,
                (select count(*)::int from payment_records p where p.invoice_id = i.id) payments
           from invoices i where i.id = $1`,
        [fx.inv],
      ),
    );
  const invoiceCount = async () =>
    (
      await q<{ n: number }>('select count(*)::int n from invoices where org_id = $1', [ctx.orgId])
    )[0]!.n;

  const WRITES = (itemId: string): Array<[string, string, unknown]> => [
    ['POST', `/${fx.inv}/items`, { type: 'meal', amount: 500 }],
    ['POST', `/${fx.inv}/payments`, { amount: 100, method: 'cash' }],
    ['DELETE', `/${fx.inv}/items/${itemId}`, undefined],
    ['POST', `/${fx.inv}/void`, { reason: '契約作廢' }],
    // #2651 N-9：一次收多張，任一張在範圍外整批 404
    ['POST', '/payments/batch', { invoiceIds: [fx.inv], amount: 100, method: 'cash' }],
    // #3434：退費先問原因的試算、送出、撤回、補收，範圍外一樣 404、什麼都沒寫
    ['POST', `/${fx.inv}/refunds/preview`, { reason: 'mistake' }],
    [
      'POST',
      `/${fx.inv}/refunds`,
      { reason: 'mistake', method: 'cash', expected: { total: 0, netPaid: 0 } },
    ],
    ['POST', `/${fx.inv}/refunds/${itemId}/revoke`, { moneyReturned: false, note: '契約' }],
    ['POST', `/${fx.inv}/recharges`, { enrollmentId: itemId, sessionIds: [itemId], note: '契約' }],
  ];

  it('GET /、GET /summary：受限 C1 看不到二校生的帳單、彙總沒算它，看得到一校生的；不受限都有', async () => {
    const listed = async (scope: 'all' | 'c1') =>
      ((await (await call(scope, 'GET', '')).json()) as { data: { id: string }[] }).data.some(
        (r) => r.id === fx.inv,
      );
    expect(await listed('c1')).toBe(false);
    expect(
      ((await (await call('c1', 'GET', '')).json()) as { data: { id: string }[] }).data.some(
        (r) => r.id === own.inv,
      ),
    ).toBe(true);
    expect(await listed('all')).toBe(true);
    // #2651 N-9：依學生分組的列表同一支條件 —— 受限 C1 沒有二校生那組，有一校生那組
    const grouped = async (scope: 'all' | 'c1') => {
      const res = await call(scope, 'GET', '/by-student');
      expect(res.status).toBe(200);
      return ((await res.json()) as { data: { invoices: { id: string }[] }[] }).data.flatMap((g) =>
        g.invoices.map((i) => i.id),
      );
    };
    expect(await grouped('c1')).not.toContain(fx.inv);
    expect(await grouped('c1')).toContain(own.inv);
    expect(await grouped('all')).toContain(fx.inv);
    const billed = async (scope: 'all' | 'c1') => {
      const res = await call(scope, 'GET', '/summary');
      expect(res.status).toBe(200);
      return ((await res.json()) as { month: { billed: number } }).month.billed;
    };
    // 一校生的 1000 算、二校生的 1000 不算（這條排第一，後面幾條開的單還沒出現）
    expect(await billed('c1')).toBe(1000);
    expect(await billed('all')).toBe(2000);
  });

  it('GET /:id 與五支寫入：受限 C1 → 404、帳單一筆都沒動；替二校生開單 404、沒開出來', async () => {
    const before = await snapshot();
    const read = await call('c1', 'GET', `/${fx.inv}`);
    expect(read.status).toBe(404);
    expect(JSON.stringify(await read.json())).not.toContain('二校生');
    // 作廢前先問（#3296）會回學生名與班名，範圍跟單筆讀一樣
    const ask = await call('c1', 'GET', `/${fx.inv}/void-preview`);
    expect(ask.status).toBe(404);
    expect(JSON.stringify(await ask.json())).not.toContain('二校生');
    // 退費視窗的選項會回學生名與班名（#3434）
    const options = await call('c1', 'GET', `/${fx.inv}/refund-options`);
    expect(options.status).toBe(404);
    expect(JSON.stringify(await options.json())).not.toContain('二校生');
    for (const [method, path, body] of WRITES(fx.item)) {
      expect(`${method} ${path} → ${(await call('c1', method, path, body)).status}`).toBe(
        `${method} ${path} → 404`,
      );
    }
    expect(await snapshot()).toBe(before);

    const count = await invoiceCount();
    // 只帶餐費：不經「明細的報名在範圍外」那道，擋下它的是學生本身的範圍
    const created = await call('c1', 'POST', '', {
      studentId: fx.s2,
      items: [{ type: 'meal', amount: 500 }],
    });
    expect(created.status).toBe(404);
    expect(await created.json()).toMatchObject({ code: 'STUDENT_NOT_FOUND' });
    expect(await invoiceCount()).toBe(count);
  });

  // #3596：聯絡家長小視窗用 studentId 查這位學生全部沒繳的，再逐校讀一張拿家長與匯款資訊
  it('兩校各欠一張的學生：受限 C1 帶 studentId 只拿得到 C1 那張；C2 那張單筆讀 404、不透露學生與帳戶', async () => {
    const both = await one(
      "insert into students (org_id, name, grade) values ($1, '兩校生', 'J2')",
      [ctx.orgId],
    );
    const bill = async (campus: string) => {
      const id = await one(
        "insert into invoices (org_id, campus_id, student_id, due_date) values ($1, $2, $3, '2026-01-10')",
        [ctx.orgId, campus, both],
      );
      await q("insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 300)", [
        id,
      ]);
      return id;
    };
    await q("update campuses set payment_info = 'C2 專用帳戶' where id = $1", [fx.c2]);
    try {
      const [atC1, atC2] = [await bill(fx.c1), await bill(fx.c2)];
      const owed = async (scope: 'all' | 'c1') => {
        const res = await call(scope, 'GET', `?studentId=${both}&outstanding=true&pageSize=200`);
        expect(res.status).toBe(200);
        return ((await res.json()) as { data: { id: string }[] }).data.map((r) => r.id).sort();
      };
      expect(await owed('c1')).toEqual([atC1]);
      expect(await owed('all')).toEqual([atC1, atC2].sort());

      const hidden = await call('c1', 'GET', `/${atC2}`);
      expect(hidden.status).toBe(404);
      expect(JSON.stringify(await hidden.json())).not.toMatch(/兩校生|C2 專用帳戶/);
      const mine = await call('c1', 'GET', `/${atC1}`);
      expect(mine.status).toBe(200);
      expect(JSON.stringify(await mine.json())).not.toContain('C2 專用帳戶');
      expect(JSON.stringify(await (await call('all', 'GET', `/${atC2}`)).json())).toContain(
        'C2 專用帳戶',
      );
    } finally {
      await q('update campuses set payment_info = null where id = $1', [fx.c2]);
      await q(
        'delete from invoice_items where invoice_id in (select id from invoices where student_id = $1 and org_id = $2)',
        [both, ctx.orgId],
      );
      await q('delete from invoices where student_id = $1 and org_id = $2', [both, ctx.orgId]);
      await q('delete from students where id = $1 and org_id = $2', [both, ctx.orgId]);
    }
  });

  it('退費證明（#3505）：二校生的退費證明受限 C1 → 404、不透露學生名；不受限讀得到', async () => {
    // 直接寫一筆 1 元退費＋帶快照的退費動作（印證明只讀快照），測完刪掉
    const pay = await one(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'refund', 1, '2026-11-30', 'cash', $3)`,
      [ctx.orgId, fx.inv, ctx.userId],
    );
    const act = await one(
      `insert into refund_actions (org_id, invoice_id, reason, payment_id, amount, created_by, receipt_no, proof)
       values ($1, $2, 'overpaid', $3, 1, $4,
               (select receipt_no from payment_records where id = $3), $5::jsonb)`,
      [
        ctx.orgId,
        fx.inv,
        pay,
        ctx.userId,
        JSON.stringify({ lines: ['多繳 1 元退回'], handlerName: '契約' }),
      ],
    );
    try {
      const path = `/${fx.inv}/refund-proofs/${pay}`;
      const hidden = await call('c1', 'GET', path);
      expect(hidden.status).toBe(404);
      expect(JSON.stringify(await hidden.json())).not.toContain('二校生');
      const seen = await call('all', 'GET', path);
      expect(seen.status).toBe(200);
      expect(((await seen.json()) as { data: { studentName: string } }).data.studentName).toBe(
        '二校生',
      );
    } finally {
      await q('delete from refund_actions where id = $1 and org_id = $2', [act, ctx.orgId]);
      await q('delete from payment_records where id = $1 and org_id = $2', [pay, ctx.orgId]);
    }
  });

  it('受限 C1：讀 C2 那張的收據抬頭與修業期間 404；不受限讀得到（#3506）', async () => {
    const path = `/${fx.inv}/receipt`;
    const hidden = await call('c1', 'GET', path);
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).not.toHaveProperty('data');
    const seen = await call('all', 'GET', path);
    expect(seen.status).toBe(200);
    const { data } = (await seen.json()) as { data: { header: object; periods: unknown[] } };
    expect(data.header).toHaveProperty('campusName');
    expect(data.periods).toHaveLength(1);
  });

  it('不受限：單筆讀、開單、加明細、收款、刪明細、作廢照常', async () => {
    expect((await call('all', 'GET', `/${fx.inv}`)).status).toBe(200);
    const count = await invoiceCount();
    const created = await call('all', 'POST', '', {
      studentId: fx.s2,
      items: [{ type: 'tuition', enrollmentId: fx.e2, amount: 1000, periodMonth: '2026-02-01' }],
    });
    expect(created.status).toBe(201);
    expect(await invoiceCount()).toBe(count + 1);
    const added = await call('all', 'POST', `/${fx.inv}/items`, { type: 'meal', amount: 500 });
    expect(added.status).toBe(201);
    const { data } = (await added.json()) as { data: { items: { id: string; type: string }[] } };
    const meal = data.items.find((i) => i.type === 'meal')!.id;
    const [, pay, del] = WRITES(meal);
    expect((await call('all', pay![0], pay![1], pay![2])).status).toBe(201);
    expect((await call('all', del![0], del![1], del![2])).status).toBe(200);
    // 作廢打一張沒有明細的新單：有收款的單不能作廢（409）；作廢單的明細被 trigger
    // guard_voided_invoice_children 鎖住，afterAll 刪不掉（#2582 CI 23514）
    const bare = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at) values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3)`,
      [ctx.orgId, fx.s2, getCurrentTaipeiDateString()],
    );
    expect((await call('all', 'POST', `/${bare}/void`, { reason: '契約作廢' })).status).toBe(200);
  });

  const itemCount = async (invoice: string) =>
    (
      await q<{ n: number }>('select count(*)::int n from invoice_items where invoice_id = $1', [
        invoice,
      ])
    )[0]!.n;

  it('明細指名別校報名：受限 C1 對一校生的單加 C2 的學費 → 404 REFERENCE_NOT_FOUND、明細數不變；開單同理', async () => {
    // 單本身在範圍內（一校生），擋下它的是明細那班的分校（#1381）
    const tuition = {
      type: 'tuition',
      enrollmentId: fx.e2,
      amount: 1000,
      periodMonth: '2026-03-01',
    };
    const before = await itemCount(own.inv);
    const added = await call('c1', 'POST', `/${own.inv}/items`, tuition);
    expect(added.status).toBe(404);
    expect(await added.json()).toMatchObject({ code: 'REFERENCE_NOT_FOUND' });
    expect(await itemCount(own.inv)).toBe(before);

    const count = await invoiceCount();
    const created = await call('c1', 'POST', '', { studentId: own.s1, items: [tuition] });
    expect(created.status).toBe(404);
    expect(await created.json()).toMatchObject({ code: 'REFERENCE_NOT_FOUND' });
    expect(await invoiceCount()).toBe(count);
  });

  it('範圍內放：受限 C1 對一校生的單照常 —— 讀、開單、加明細、收款、刪明細、作廢', async () => {
    const tuition = {
      type: 'tuition',
      enrollmentId: own.e1,
      amount: 1000,
      periodMonth: '2026-04-01',
    };
    expect((await call('c1', 'GET', `/${own.inv}`)).status).toBe(200);
    expect((await call('c1', 'GET', `/${own.inv}/void-preview`)).status).toBe(200);
    expect((await call('c1', 'POST', '', { studentId: own.s1, items: [tuition] })).status).toBe(
      201,
    );
    const added = await call('c1', 'POST', `/${own.inv}/items`, { type: 'meal', amount: 500 });
    expect(added.status).toBe(201);
    const { data } = (await added.json()) as { data: { items: { id: string; type: string }[] } };
    const meal = data.items.find((i) => i.type === 'meal')!.id;
    expect(
      (await call('c1', 'POST', `/${own.inv}/payments`, { amount: 100, method: 'cash' })).status,
    ).toBe(201);
    expect(
      (
        await call('c1', 'POST', '/payments/batch', {
          invoiceIds: [own.inv],
          amount: 100,
          method: 'cash',
        })
      ).status,
    ).toBe(201);
    expect((await call('c1', 'DELETE', `/${own.inv}/items/${meal}`)).status).toBe(200);
    // 作廢打沒有明細的新單（理由同上一條）
    const bare = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at) values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3)`,
      [ctx.orgId, own.s1, getCurrentTaipeiDateString()],
    );
    expect((await call('c1', 'POST', `/${bare}/void`, { reason: '契約作廢' })).status).toBe(200);
  });

  // #2962 第 6 列（計畫席 12-10）：學生檔案帳單章的清單與摘要同一次回應；summary＝data 聚合、不設 200 張上限
  describe('GET /student/:studentId：清單＋同一份加總的摘要', () => {
    type Inv = {
      id: string;
      parentReport: { last5: string | null } | null;
      status: string;
      total: number;
      netPaid: number;
      dueDate: string | null;
    };
    type Body = {
      data: Inv[];
      summary: {
        outstanding: number;
        byStatus: { unpaid: { count: number }; void: { count: number } };
      };
    };
    let big = '';
    let reported = '';
    beforeAll(async () => {
      big = await one("insert into students (org_id, name, grade) values ($1, '多單生', 'J2')", [
        ctx.orgId,
      ]);
      // 同一位 205 張（超過舊的 pageSize 200），每張 C2 學費 100、其中 5 張收了 40
      await q(
        `with inv as (
           insert into invoices (org_id, campus_id, student_id, due_date)
           select $1, $4, $2, date '2026-01-10' from generate_series(1, 205) returning id
         )
         insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month)
         select id, 'tuition', $3, 100, '2026-01-01' from inv`,
        [ctx.orgId, big, fx.e2, fx.c2],
      );
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, method)
         select $1, id, 'payment', 40, 'cash' from invoices
          where org_id = $1 and student_id = $2 order by id limit 5`,
        [ctx.orgId, big],
      );
      // 再一張作廢的（學費 777，金額獨一）：待繳不算它（#898），byStatus.void 數到它（審核 B3）
      const voided = await one(
        `insert into invoices (org_id, campus_id, student_id, due_date) values ($1, $3, $2, date '2026-01-10')`,
        [ctx.orgId, big, fx.c2],
      );
      await q(
        `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month)
         values ($1, 'tuition', $2, 777, '2026-01-01')`,
        [voided, fx.e2],
      );
      await q("update invoices set voided_at = now(), void_reason = '開錯' where id = $1", [
        voided,
      ]);
      // 家長回報掛在依 id 排第 150 張（分批查每批 100 個 id：落在第二批，審核席 #2980）
      reported = (
        await q<{ id: string }>(
          `select id from invoices where org_id = $1 and student_id = $2 and voided_at is null
            order by id offset 149 limit 1`,
          [ctx.orgId, big],
        )
      )[0]!.id;
      await q(
        `insert into payment_reports (org_id, invoice_id, student_id, last5) values ($1, $2, $3, '15015')`,
        [ctx.orgId, reported, big],
      );
    }, 120_000);

    it('206 張全回（含 1 張作廢）；summary.outstanding＝未作廢逐張（total − netPaid）加總', async () => {
      const res = await call('all', 'GET', `/student/${big}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Body;
      expect(body.data).toHaveLength(206);
      const sum = body.data
        .filter((i) => i.status !== 'void')
        .reduce((a, i) => a + Math.max(0, i.total - i.netPaid), 0);
      expect(body.summary.outstanding).toBe(sum);
      expect(sum).toBe(205 * 100 - 5 * 40);
      expect(body.summary.byStatus.void.count).toBe(1);
      // 第二批（第 101 個 id 以後）的家長回報也要帶回來，不是只查第一批
      expect(
        body.data.filter((i) => i.parentReport).map((i) => [i.id, i.parentReport!.last5]),
      ).toEqual([[reported, '15015']]);
      expect(body.summary.byStatus.unpaid.count).toBe(
        body.data.filter((i) => i.status === 'unpaid').length,
      );
    });

    it('跟 /summary?studentId= 同一個數（判準同一支）', async () => {
      const one = (await (await call('all', 'GET', `/student/${big}`)).json()) as Body;
      const sep = (await (await call('all', 'GET', `/summary?studentId=${big}`)).json()) as {
        outstanding: number;
      };
      expect(one.summary.outstanding).toBe(sep.outstanding);
      expect(one.summary.outstanding).toBe(205 * 100 - 5 * 40);
    });

    it('受限 C1 看別校生：清單空、摘要 0（不透露）', async () => {
      const res = await call('c1', 'GET', `/student/${big}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Body;
      expect(body.data).toEqual([]);
      expect(body.summary.outstanding).toBe(0);
    });
  });
});
