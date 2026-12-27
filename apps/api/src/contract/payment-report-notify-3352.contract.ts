import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **R25（擁有者 12-25，#3352）：繳費相關只發三種通知**，走真的路由與 PostgREST（保留類：收件人＝權限）。
 *
 * 1. 家長按「我已轉帳」→ 該分校有 `manage_finance` 的管理員（借 seed 的 `*` 管理員，在自己的機構建 C1 教職員列）。
 *    收件人判準另建兩位：C1 沒有 `manage_finance` 的管理員（不收）、只管 C2 的財務管理員（孩子也報了 C2 的班；
 *    C1 的帳單不收，只有餐費的帳單照孩子報名的分校收）；另有只管 C3 的財務管理員，C3 只有別的學生報名（不收）
 * 2. 櫃檯確認收到（帶入，或收到繳清自動結掉）→ 家長：實收多少；沒繳清寫還差多少
 * 3. 櫃檯標「沒收到」→ 家長再回報一次
 *
 * 現場繳費（沒有回報）、退費、作廢都不發。家長帳號自建（createUser，不給 orgId 與角色），跑完刪。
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
  role: 'admin' as 'admin' | 'parent',
  studentScope: null as string[] | null,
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
      const pg = {
        query: pool!.query.bind(pool),
        connect: pool!.connect.bind(pool),
        end: async () => {},
      };
      const parent = ctx.role === 'parent';
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', [ctx.role]);
      set('permissions', parent ? [] : [...PERMISSIONS]);
      set('activeRole', ctx.role);
      set('studentScope', parent ? ctx.studentScope : null);
      set(
        'childDb',
        createChildDb(supabase as never, parent ? ctx.studentScope : null, ctx.orgId, pg as never),
      );
      set('campusScope', null);
      set('auth', { pool: pg });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

interface Note {
  user_id: string;
  role: string;
  kind: string;
  dedupe_key: string;
  push_status: string;
  payload: { title: string; body: string; url: string | null };
}

run('R25 繳費三種通知（#3352）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const auth = createAuth(
    {
      DATABASE_URL: DB ?? '',
      BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
      BETTER_AUTH_URL: 'http://localhost:8787',
      WEB_URL: 'http://localhost:4200',
      ALLOWED_ORIGINS: '',
      LINE_CLIENT_ID: '',
      LINE_CLIENT_SECRET: '',
    } as never,
    () => undefined,
  );
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = {
    admin: '',
    parent: '',
    kid: '',
    enrollment: '',
    campus: '',
    course: '',
    clerk: '',
    campus3: '',
    c2Finance: '',
    c3Finance: '',
    other: '',
  };
  const users: string[] = [];

  beforeAll(async () => {
    fx.admin = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3352 契約：繳費通知')", []);
    const campus = await one("insert into campuses (org_id, name) values ($1, 'C1')", [ctx.orgId]);
    const staff = await one(
      "insert into staff (org_id, user_id, display_name, status) values ($1, $2, '王主任', 'active')",
      [ctx.orgId, fx.admin],
    );
    await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [staff, campus]);
    const campus2 = await one("insert into campuses (org_id, name) values ($1, 'C2')", [ctx.orgId]);
    // 自建管理員：createUser（不給 orgId），user_roles 給 admin＋權限，本機構教職員列指派分校
    const admin = async (name: string, permissions: string[], campusId: string) => {
      const { user } = (await auth.api.createUser({
        body: { email: `c3352-${randomUUID()}@example.com`, name },
      })) as { user: { id: string } };
      users.push(user.id);
      await q("insert into user_roles (user_id, role, permissions) values ($1, 'admin', $2)", [
        user.id,
        JSON.stringify(permissions),
      ]);
      const row = await one(
        "insert into staff (org_id, user_id, display_name, status) values ($1, $2, $3, 'active')",
        [ctx.orgId, user.id, name],
      );
      await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [row, campusId]);
      return user.id;
    };
    fx.clerk = await admin('陳櫃檯', ['basic_operations', 'manage_students'], campus);
    fx.c2Finance = await admin('李會計', ['manage_finance'], campus2);
    const campus3 = await one("insert into campuses (org_id, name) values ($1, 'C3')", [ctx.orgId]);
    fx.campus3 = campus3;
    fx.c3Finance = await admin('趙會計', ['manage_finance'], campus3);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus, subject],
    );
    const klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二數學')",
      [ctx.orgId, campus, course],
    );
    fx.campus = campus;
    fx.course = course;
    fx.kid = await one("insert into students (org_id, name, grade) values ($1, '林小華', 'J2')", [
      ctx.orgId,
    ]);
    fx.enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, klass, fx.kid],
    );
    const course2 = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus2, subject],
    );
    const klass2 = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二數學 C2')",
      [ctx.orgId, campus2, course2],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, klass2, fx.kid],
    );
    // 不是這位家長的孩子（child-db 窄能力的範圍）
    fx.other = await one("insert into students (org_id, name, grade) values ($1, '張小明', 'J2')", [
      ctx.orgId,
    ]);
    const course3 = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus3, subject],
    );
    const klass3 = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二數學 C3')",
      [ctx.orgId, campus3, course3],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, klass3, fx.other],
    );
    const { user } = (await auth.api.createUser({
      body: { email: `c3352-${randomUUID()}@example.com`, name: '林媽媽' },
    })) as { user: { id: string } };
    fx.parent = user.id;
    const parentRow = await one(
      "insert into parents (org_id, user_id, name, status) values ($1, $2, '林媽媽', 'active')",
      [ctx.orgId, fx.parent],
    );
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      parentRow,
      fx.kid,
    ]);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (ctx.orgId) {
      const db = await pool!.connect();
      await db.query('BEGIN');
      await db.query('SET LOCAL session_replication_role = replica');
      for (const sql of [
        'delete from notifications where org_id = $1',
        'delete from payment_reports where org_id = $1',
        'delete from session_waivers where org_id = $1',
        'delete from refund_actions where org_id = $1',
        'delete from payment_records where invoice_id in (select id from invoices where org_id = $1)',
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        'delete from invoices where org_id = $1',
        'delete from parent_student_relations where parent_id in (select id from parents where org_id = $1)',
        'delete from parents where org_id = $1',
        'delete from sessions where org_id = $1',
        'delete from events where org_id = $1',
        'delete from enrollments where org_id = $1',
        'delete from students where org_id = $1',
        'delete from classes where org_id = $1',
        'delete from courses where org_id = $1',
        'delete from subjects where org_id = $1',
        'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
        'delete from staff where org_id = $1',
        'delete from campuses where org_id = $1',
        'delete from audit_logs where org_id = $1',
        'delete from organizations where id = $1',
      ]) {
        await db.query(sql, [ctx.orgId]);
      }
      await db.query('COMMIT');
      db.release();
    }
    if (users.length > 0) await q('delete from user_roles where user_id = any($1)', [users]);
    for (const id of [fx.parent, ...users].filter(Boolean)) {
      await (await auth.$context).internalAdapter.deleteUser(id);
    }
  }, 120_000);

  const call = async (who: 'parent' | 'admin', method: string, path: string, body?: unknown) => {
    ctx.role = who;
    ctx.userId = who === 'parent' ? fx.parent : fx.admin;
    ctx.studentScope = [fx.kid];
    try {
      return await app.request(
        path,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        env,
      );
    } finally {
      ctx.role = 'admin';
    }
  };
  const invoice = async (amount = 1000) => {
    const id = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, fx.kid],
    );
    await q(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month)
       values ($1, 'tuition', $2, $3, '2026-01-01')`,
      [id, fx.enrollment, amount],
    );
    return id;
  };
  /** 勾堂、補收用（#3519）：新開一班一筆報名（不收紀錄一筆報名一堂只能一列）、1 月 `n` 堂、一張 1,000 元帳單 */
  const sessionInvoice = async (n: number) => {
    const klass = await one(
      'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
      [ctx.orgId, fx.campus, fx.course, `國二數學 勾堂 ${randomUUID().slice(0, 8)}`],
    );
    const enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, klass, fx.kid],
    );
    const inv = await one(
      'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
      [ctx.orgId, fx.campus, fx.kid],
    );
    await q(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month)
       values ($1, 'tuition', $2, 1000, '2026-01-01')`,
      [inv, enrollment],
    );
    const sessions: string[] = [];
    for (let i = 1; i <= n; i++) {
      const date = `2026-01-${String(i * 3).padStart(2, '0')}`;
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '10:00', '11:00', $3)`,
        [ctx.orgId, date, fx.campus],
      );
      sessions.push(
        await one(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
           values ($1, $2, $3, '10:00', '11:00', 'scheduled', 'unassigned', $4)`,
          [ctx.orgId, klass, date, event],
        ),
      );
    }
    return { inv, enrollment, sessions };
  };
  const report = async (invoiceId: string, body: unknown) => {
    expect(
      (await call('parent', 'POST', `/api/me/billing/${invoiceId}/reports`, body)).status,
    ).toBe(201);
    return (
      await q<{ id: string }>(
        "select id from payment_reports where invoice_id = $1 and status = 'pending'",
        [invoiceId],
      )
    )[0]!.id;
  };
  const pay = async (invoiceId: string, body: Record<string, unknown>) =>
    expect(
      (
        await call('admin', 'POST', `/api/invoices/${invoiceId}/payments`, {
          method: 'cash',
          ...body,
        })
      ).status,
    ).toBe(201);
  const notes = (dedupe: string) =>
    q<Note>(
      `select user_id, role::text, kind::text, dedupe_key, push_status::text, payload
         from notifications where org_id = $1 and dedupe_key = $2`,
      [ctx.orgId, dedupe],
    );
  const count = async () =>
    (
      await q<{ n: number }>('select count(*)::int n from notifications where org_id = $1', [
        ctx.orgId,
      ])
    )[0]!.n;

  // 只有 fx.admin：同校沒有 manage_finance 的 fx.clerk、只管 C2 的 fx.c2Finance（孩子也報了 C2）都不收
  it('① 家長回報已轉帳 → 該分校的財務管理員一則（只進通知中心），寫金額與末五碼、連到那張帳單', async () => {
    const inv = await invoice();
    const id = await report(inv, { amount: 1000, last5: '54321' });
    const got = await notes(`payment_reported:${id}`);
    expect(got).toEqual([
      {
        user_id: fx.admin,
        role: 'admin',
        kind: 'payment_reported',
        dedupe_key: `payment_reported:${id}`,
        push_status: 'skipped',
        payload: {
          title: '家長回報已轉帳',
          body: '林小華 的家長回報已轉帳 1,000 元 · 末五碼 54321',
          url: `/admin/payments?invoice=${inv}`,
        },
      },
    ]);
  });

  it('① 只有餐費（沒有班）的帳單 → 只看帳單記的分校（C3）：C3 的財務管理員收、不限分校的總管理者照收；孩子報名的 C2 不收（#3298）', async () => {
    const inv = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, $3, $2)`,
      [ctx.orgId, fx.kid, fx.campus3],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, period_month)
       values ($1, 'meal', 800, '2026-01-01')`,
      [inv],
    );
    const id = await report(inv, { amount: 800 });
    const got = await notes(`payment_reported:${id}`);
    // fx.admin 是 seed 的總管理者（`*`），在這個機構只指派 C1：收到是因為不限分校，不是因為指派
    expect(got.map((n) => n.user_id).sort()).toEqual([fx.admin, fx.c3Finance].sort());
  });

  it('① 家長端只能替自己的孩子發：回報屬於別的孩子 → 不發、回 false', async () => {
    const inv = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, fx.other],
    );
    const id = await one(
      `insert into payment_reports (org_id, invoice_id, student_id, amount) values ($1, $2, $3, 500)`,
      [ctx.orgId, inv, fx.other],
    );
    const supabase = createServiceClientFromEnv({
      SUPABASE_URL: URL!,
      SUPABASE_SECRET_KEY: KEY!,
    } as never);
    const childDb = createChildDb(supabase as never, [fx.kid], ctx.orgId, pool as never);
    expect(await childDb.notifyPaymentReported(id)).toBe(false);
    expect(await notes(`payment_reported:${id}`)).toEqual([]);
  });

  it('② 帶入回報收一部分 → 家長「已收到 600 元，這張還差 400 元」；收到繳清自動結掉 → 「這張已繳清」', async () => {
    const partial = await invoice();
    const first = await report(partial, { amount: 600 });
    await pay(partial, { amount: 600, paymentReportId: first });
    const got = await notes(`payment_confirmed:${first}`);
    expect(got.map((n) => [n.user_id, n.role, n.kind, n.push_status])).toEqual([
      [fx.parent, 'parent', 'payment_confirmed', 'pending'],
    ]);
    expect(got[0]!.payload).toEqual({
      title: '已收到繳費',
      body: '已收到 林小華 的 600 元，這張還差 400 元',
      url: `/parent/payments?child=${fx.kid}`,
    });

    const full = await invoice();
    const second = await report(full, { last5: '11111' });
    await pay(full, { amount: 1000 }); // 沒帶入，但收到繳清（#3216）
    expect((await notes(`payment_confirmed:${second}`))[0]!.payload.body).toBe(
      '已收到 林小華 的 1,000 元，這張已繳清',
    );
  });

  it('② 一次收多張（批次）收到繳清自動結掉回報 → 家長「這張已繳清」', async () => {
    const inv = await invoice();
    const id = await report(inv, { amount: 1000 });
    expect(
      (
        await call('admin', 'POST', '/api/invoices/payments/batch', {
          invoiceIds: [inv],
          amount: 1000,
          method: 'cash',
        })
      ).status,
    ).toBe(201);
    const got = await notes(`payment_confirmed:${id}`);
    expect(got.map((n) => [n.user_id, n.kind, n.payload.body])).toEqual([
      [fx.parent, 'payment_confirmed', '已收到 林小華 的 1,000 元，這張已繳清'],
    ]);
  });

  it('③ 櫃檯標沒收到 → 家長再回報一次（回報那天、金額）', async () => {
    const inv = await invoice();
    const id = await report(inv, { amount: 1000 });
    const res = await call('admin', 'POST', `/api/invoices/${inv}/reports/${id}/dismiss`);
    expect(res.status).toBe(204);
    const [created] = await q<{ md: string }>(
      `select to_char(created_at at time zone 'Asia/Taipei', 'FMMM/FMDD') as md from payment_reports where id = $1`,
      [id],
    );
    const got = await notes(`payment_dismissed:${id}`);
    expect(got.map((n) => [n.user_id, n.role, n.kind, n.push_status])).toEqual([
      [fx.parent, 'parent', 'payment_dismissed', 'pending'],
    ]);
    expect(got[0]!.payload).toEqual({
      title: '櫃檯沒有對到轉帳',
      body: `櫃檯沒有對到 林小華 ${created!.md} 回報的 1,000 元轉帳，確認後可以再回報一次`,
      url: `/parent/payments?child=${fx.kid}`,
    });
  });

  it('現場繳費（沒有回報）、作廢：都不發通知', async () => {
    const before = await count();
    const inv = await invoice();
    await pay(inv, { amount: 1500 });
    expect(await count()).toBe(before);
    const bare = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, fx.kid],
    );
    expect(
      (await call('admin', 'POST', `/api/invoices/${bare}/void`, { reason: '開錯' })).status,
    ).toBe(200);
    expect(await count()).toBe(before);
  });

  /** 退費走先問原因那支（#3434）：先試算、送出帶看到的應收已繳 */
  const refundVia = async (inv: string, body: Record<string, unknown>) => {
    const seen = (await (
      await call('admin', 'POST', `/api/invoices/${inv}/refunds/preview`, body)
    ).json()) as { data: { total: number; netPaid: number } };
    const res = await call('admin', 'POST', `/api/invoices/${inv}/refunds`, {
      ...body,
      method: 'cash',
      expected: { total: seen.data.total, netPaid: seen.data.netPaid },
    });
    expect(res.status).toBe(201);
    return (await res.json()) as {
      actionId: string;
      paymentId: string | null;
      receiptNo: number | null;
    };
  };
  const revokeVia = async (inv: string, actionId: string, moneyReturned: boolean) =>
    expect(
      (
        await call('admin', 'POST', `/api/invoices/${inv}/refunds/${actionId}/revoke`, {
          moneyReturned,
          note: '選錯了',
        })
      ).status,
    ).toBe(200);
  const refundDay = async (actionId: string) =>
    (
      await q<{ md: string }>(
        `select to_char(created_at at time zone 'Asia/Taipei', 'FMMM/FMDD') as md from refund_actions where id = $1`,
        [actionId],
      )
    )[0]!.md;

  it('退到錢（#3519）→ 家長「有一筆退費」不寫金額；證明讀得到；退多繳撤回（給了、還沒給）帳單不變，都不發撤回通知', async () => {
    const inv = await invoice();
    await pay(inv, { amount: 1500 });
    const r = await refundVia(inv, { reason: 'overpaid' });
    expect(r.receiptNo).toEqual(expect.any(Number));
    const got = await notes(`refund_recorded:${r.actionId}`);
    expect(got.map((n) => [n.user_id, n.role, n.kind, n.push_status])).toEqual([
      [fx.parent, 'parent', 'refund_recorded', 'pending'],
    ]);
    expect(got[0]!.payload).toEqual({
      title: '有一筆退費',
      body: '林小華有一筆退費，請點開看金額；沒收到或金額不對，請聯絡分校。',
      url: `/parent/payments?child=${fx.kid}`,
    });
    const proof = await call('admin', 'GET', `/api/invoices/${inv}/refund-proofs/${r.paymentId}`);
    expect(proof.status).toBe(200);
    expect(((await proof.json()) as { data: unknown }).data).toMatchObject({
      receiptNo: r.receiptNo,
      lines: ['這張帳單已繳 1,500 元，應繳 1,000 元，退回 500 元'],
      // 收款紀錄的金額恆正（kind 決定方向）：證明印正數
      amount: 500,
    });
    const before = await count();
    await revokeVia(inv, r.actionId, false);
    expect(
      (await call('admin', 'GET', `/api/invoices/${inv}/refund-proofs/${r.paymentId}`)).status,
    ).toBe(404);

    const inv2 = await invoice();
    await pay(inv2, { amount: 1500 });
    const r2 = await refundVia(inv2, { reason: 'overpaid' });
    const mid = await count();
    await revokeVia(inv2, r2.actionId, true);
    expect(await count()).toBe(mid);
    expect(mid).toBe(before + 1); // 只多 inv2 那則退費通知
    expect(await notes(`refund_revoked:${r.actionId}`)).toEqual([]);
    expect(await notes(`refund_revoked:${r2.actionId}`)).toEqual([]);
  });

  it('收錯了全退（#3519）→ 加「這張帳單還沒繳清」', async () => {
    const inv = await invoice();
    await pay(inv, { amount: 1000 });
    const r = await refundVia(inv, { reason: 'mistake', note: '收到別人的' });
    const [n] = await notes(`refund_recorded:${r.actionId}`);
    expect(n!.payload.body).toBe(
      '林小華有一筆退費，請點開看金額；沒收到或金額不對，請聯絡分校。這張帳單還沒繳清。',
    );
  });

  const owedAgain = () =>
    q<Note>(
      `select user_id, role::text, kind::text, dedupe_key, push_status::text, payload
         from notifications where org_id = $1 and kind = 'refund_revoked' order by created_at`,
      [ctx.orgId],
    );
  const rechargeVia = async (inv: string, enrollmentId: string, sessionIds: string[]) =>
    expect(
      (
        await call('admin', 'POST', `/api/invoices/${inv}/recharges`, {
          enrollmentId,
          sessionIds,
          note: '其實要收',
        })
      ).status,
    ).toBe(200);
  const CORRECTED = {
    title: '帳單有更正',
    body: '林小華有一張帳單更正了，還有錢要繳，請看帳單或聯絡分校。',
  };

  it('只有少收、沒退到錢（#3519）→ 不發；本來就欠，撤回後欠更多 → 也不發', async () => {
    const inv = await invoice();
    const before = await count();
    const r = await refundVia(inv, { reason: 'sessions', amount: 300, note: '請假' });
    expect(r.paymentId).toBeNull();
    await revokeVia(inv, r.actionId, false);
    expect(await count()).toBe(before);
  });

  it('沒退過錢、撤回前沒欠、撤回後變欠（#3519）→「帳單有更正」，有孩子名字、沒有退費與金額', async () => {
    const inv = await invoice(3000);
    await pay(inv, { amount: 2500 });
    const before = await count();
    const r = await refundVia(inv, { reason: 'sessions', amount: 500, note: '請假' });
    expect(r.paymentId).toBeNull(); // 少收 500 剛好付清，沒退到錢
    expect(await count()).toBe(before);
    await revokeVia(inv, r.actionId, false);
    const got = await notes(`refund_revoked:${r.actionId}`);
    expect(got.map((n) => [n.user_id, n.role, n.kind])).toEqual([
      [fx.parent, 'parent', 'refund_revoked'],
    ]);
    expect(got[0]!.payload).toEqual({ ...CORRECTED, url: `/parent/payments?child=${fx.kid}` });
    expect(got[0]!.payload.body).not.toMatch(/退費|500/);
    expect(await count()).toBe(before + 1);
  });

  it('退過錢、撤回選「給了」（#3519）→ 退費一則、撤回一則「林小華 M/D 的退費已撤回」，都不寫金額', async () => {
    const inv = await invoice();
    await pay(inv, { amount: 1000 });
    const r = await refundVia(inv, { reason: 'sessions', amount: 300, note: '請假' });
    expect(r.paymentId).toEqual(expect.any(String));
    expect(await notes(`refund_recorded:${r.actionId}`)).toHaveLength(1);
    await revokeVia(inv, r.actionId, true);
    const [n] = await notes(`refund_revoked:${r.actionId}`);
    expect(n!.payload).toMatchObject({
      title: '退費已撤回',
      body: `林小華 ${await refundDay(r.actionId)} 的退費已撤回，這張帳單還有錢要繳，請看帳單或聯絡分校。`,
    });
    expect(n!.payload.body).not.toContain('300');
  });

  it('退過錢、之後補收別堂已經欠了，再撤回選「給了」（#3519）→ 撤回照發「退費已撤回」', async () => {
    const fx2 = await sessionInvoice(2);
    await pay(fx2.inv, { amount: 1000 });
    const a = await refundVia(fx2.inv, {
      reason: 'sessions',
      amount: 300,
      sessionIds: [fx2.sessions[0]],
      note: '請假',
    });
    const b = await refundVia(fx2.inv, {
      reason: 'sessions',
      amount: 200,
      sessionIds: [fx2.sessions[1]],
      note: '請假',
    });
    expect(b.paymentId).toEqual(expect.any(String));
    await rechargeVia(fx2.inv, fx2.enrollment, [fx2.sessions[0]!]); // 繳清 → 欠 300
    await revokeVia(fx2.inv, b.actionId, true); // 欠 300 → 欠 500
    const [n] = await notes(`refund_revoked:${b.actionId}`);
    expect(n!.payload).toMatchObject({
      title: '退費已撤回',
      body: `林小華 ${await refundDay(b.actionId)} 的退費已撤回，這張帳單還有錢要繳，請看帳單或聯絡分校。`,
    });
    expect(a.actionId).not.toBe(b.actionId);
  });

  it('補收（#3519）：繳清後一次補收兩堂只發一則「帳單有更正」；付清後再補收另一堂再發一則', async () => {
    const fx2 = await sessionInvoice(3);
    await pay(fx2.inv, { amount: 1000 });
    await refundVia(fx2.inv, {
      reason: 'sessions',
      amount: 300,
      sessionIds: fx2.sessions,
      note: '請假',
    });
    const before = (await owedAgain()).length;
    await rechargeVia(fx2.inv, fx2.enrollment, fx2.sessions.slice(0, 2));
    const once = (await owedAgain()).slice(before);
    expect(once.map((n) => [n.user_id, n.role, n.payload.title, n.payload.body])).toEqual([
      [fx.parent, 'parent', CORRECTED.title, CORRECTED.body],
    ]);
    await pay(fx2.inv, { amount: 200 });
    await rechargeVia(fx2.inv, fx2.enrollment, [fx2.sessions[2]!]);
    const twice = (await owedAgain()).slice(before);
    expect(twice).toHaveLength(2);
    expect(twice[1]!.dedupe_key).not.toBe(twice[0]!.dedupe_key);
    expect(twice[1]!.payload).toMatchObject(CORRECTED);
  });

  it('本來就欠時補收（#3519）→ 不發', async () => {
    const fx2 = await sessionInvoice(1);
    await pay(fx2.inv, { amount: 500 });
    await refundVia(fx2.inv, {
      reason: 'sessions',
      amount: 300,
      sessionIds: fx2.sessions,
      note: '請假',
    });
    const before = await count();
    await rechargeVia(fx2.inv, fx2.enrollment, fx2.sessions);
    expect(await count()).toBe(before);
  });
});
