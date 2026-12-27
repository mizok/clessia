// scope-contract: POST /api/invoices/:id/reports/:reportId/dismiss
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **R5-7 家長「我已轉帳」回報的路由**（保留類：收款路徑＋授權範圍），對真的本機 PostgREST＋Postgres 跑。
 *
 * fixture：C1、C2；二校生（只在 C2 報名，家長＝這次登入的家長）兩張未繳單＋一張繳清單＋一張作廢單；
 * 一校生（C1，不是這位家長的孩子）一張未繳單。
 * - 家長：自己孩子的單 201、重複 409、別人孩子的單 404（不透露存在）、作廢／繳清 409、非家長 403；
 *   帳單列表帶 report（pending → 被標沒收到後 dismissed）
 * - 管理端：列表／by-student／單張帶 parentReport；`reported=true` 只列有回報的；受限 C1 看不到、
 *   標沒收到 404 且沒寫；收款帶入 → confirmed、列上不再有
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
  role: 'admin' as 'admin' | 'parent' | 'teacher',
  campusScope: null as string[] | null,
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
      set('permissions', ctx.role === 'admin' ? [...PERMISSIONS] : []);
      set('activeRole', ctx.role);
      set('studentScope', parent ? ctx.studentScope : null);
      set(
        'childDb',
        createChildDb(supabase as never, parent ? ctx.studentScope : null, ctx.orgId, pg as never),
      );
      set('campusScope', ctx.campusScope);
      set('auth', { pool: pg });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('R5-7 家長回報已轉帳的路由', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = {
    c1: '',
    c2: '',
    s1: '',
    s2: '',
    s2Enrollment: '',
    inv: '',
    inv2: '',
    paid: '',
    voided: '',
    own1: '',
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('R5-7 契約：家長回報')", []);
    fx.c1 = await one("insert into campuses (org_id, name) values ($1, 'C1')", [ctx.orgId]);
    fx.c2 = await one("insert into campuses (org_id, name) values ($1, 'C2')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const klass = async (campus: string, name: string) => {
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, name, subject],
      );
      return one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, course, name],
      );
    };
    const student = async (name: string, classId: string) => {
      const id = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
        ctx.orgId,
        name,
      ]);
      const enrollment = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, classId, id],
      );
      return { id, enrollment };
    };
    const c2 = await student('二校生', await klass(fx.c2, '班 C2'));
    const c1 = await student('一校生', await klass(fx.c1, '班 C1'));
    fx.s2 = c2.id;
    fx.s2Enrollment = c2.enrollment;
    fx.s1 = c1.id;
    const invoice = async (s: { id: string; enrollment: string }, month: string) => {
      const id = await one(
        `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
        [ctx.orgId, s.id],
      );
      await q(
        `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month)
         values ($1, 'tuition', $2, 1000, $3)`,
        [id, s.enrollment, month],
      );
      return id;
    };
    fx.inv = await invoice(c2, '2026-01-01');
    fx.inv2 = await invoice(c2, '2026-02-01');
    fx.paid = await invoice(c2, '2026-03-01');
    await q(
      `insert into payment_records (org_id, invoice_id, amount, method) values ($1, $2, 1000, 'cash')`,
      [ctx.orgId, fx.paid],
    );
    fx.voided = await invoice(c2, '2026-04-01');
    await q(`update invoices set voided_at = now(), void_reason = '開錯' where id = $1`, [
      fx.voided,
    ]);
    fx.own1 = await invoice(c1, '2026-01-01');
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
      'delete from billing_periods where org_id = $1',
      'delete from billing_calendars where org_id = $1',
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

  const call = async (
    who: 'parent' | 'teacher' | 'admin' | 'admin-c1',
    method: string,
    path: string,
    body?: unknown,
  ) => {
    ctx.role = who === 'admin-c1' ? 'admin' : who;
    ctx.campusScope = who === 'admin-c1' ? [fx.c1] : null;
    ctx.studentScope = [fx.s2];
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
      ctx.campusScope = null;
    }
  };
  const report = (invoiceId: string, body: unknown = {}) =>
    call('parent', 'POST', `/api/me/billing/${invoiceId}/reports`, body);
  const parentRows = async () =>
    (
      (await (
        await call('parent', 'GET', `/api/me/billing?childId=${fx.s2}&pageSize=100`)
      ).json()) as {
        data: Array<{ id: string; report: { status: string; last5: string | null } | null }>;
      }
    ).data;
  type Row = { id: string; parentReport: { id: string; last5: string | null } | null };
  const adminList = async (who: 'admin' | 'admin-c1', query: string) =>
    ((await (await call(who, 'GET', `/api/invoices?${query}`)).json()) as { data: Row[] }).data;
  const statusOf = async (invoiceId: string) =>
    (
      await q<{ status: string }>(
        `select status::text from payment_reports where invoice_id = $1 order by created_at desc limit 1`,
        [invoiceId],
      )
    )[0]?.status;

  it('家長回報自己孩子的單：201，帳單列表帶 pending；重複 409；別人孩子的單 404 沒寫；非家長 403', async () => {
    const res = await report(fx.inv, { last5: '54321', amount: 1000, note: '下午轉的' });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { data: unknown }).data).toMatchObject({
      status: 'pending',
      last5: '54321',
      amount: 1000,
    });
    expect((await parentRows()).find((r) => r.id === fx.inv)?.report).toMatchObject({
      status: 'pending',
      last5: '54321',
    });
    expect((await parentRows()).find((r) => r.id === fx.inv2)?.report).toBeNull();

    const again = await report(fx.inv);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe('ALREADY_REPORTED');

    expect((await report(fx.own1)).status).toBe(404);
    expect(await statusOf(fx.own1)).toBeUndefined();

    expect((await call('teacher', 'POST', `/api/me/billing/${fx.inv2}/reports`, {})).status).toBe(
      403,
    );
    expect(await statusOf(fx.inv2)).toBeUndefined();
  });

  it('作廢單、繳清單 409；末五碼不是 5 個數字 400', async () => {
    const voided = await report(fx.voided);
    expect(voided.status).toBe(409);
    expect(((await voided.json()) as { code: string }).code).toBe('INVOICE_VOIDED');
    const paid = await report(fx.paid);
    expect(paid.status).toBe(409);
    expect(((await paid.json()) as { code: string }).code).toBe('INVOICE_SETTLED');
    expect((await report(fx.inv2, { last5: '1234' })).status).toBe(400);
    expect(await statusOf(fx.inv2)).toBeUndefined();
  });

  it('管理端：列表、單張、by-student 帶 parentReport；reported=true 只列有回報的；受限 C1 看不到', async () => {
    const all = await adminList('admin', `studentId=${fx.s2}`);
    expect(all.find((r) => r.id === fx.inv)?.parentReport).toMatchObject({ last5: '54321' });
    expect(all.find((r) => r.id === fx.inv2)?.parentReport).toBeNull();

    const reported = await adminList('admin', 'reported=true');
    expect(reported.map((r) => r.id)).toEqual([fx.inv]);
    expect(await adminList('admin-c1', 'reported=true')).toEqual([]);

    const detail = (await (await call('admin', 'GET', `/api/invoices/${fx.inv}`)).json()) as {
      data: Row;
    };
    expect(detail.data.parentReport).toMatchObject({ last5: '54321' });

    const groups = (await (
      await call('admin', 'GET', '/api/invoices/by-student?outstanding=true')
    ).json()) as {
      data: Array<{ invoices: Row[] }>;
    };
    const rows = groups.data.flatMap((g) => g.invoices);
    expect(rows.find((r) => r.id === fx.inv)?.parentReport).toMatchObject({ last5: '54321' });
  });

  it('標沒收到：受限 C1 對 C2 的單 404 沒寫；範圍內 204、家長看到 dismissed、可以再報；再標 409；沒這筆 404', async () => {
    const reportId = (await adminList('admin', `studentId=${fx.s2}`)).find((r) => r.id === fx.inv)!
      .parentReport!.id;
    const path = `/api/invoices/${fx.inv}/reports/${reportId}/dismiss`;

    expect((await call('admin-c1', 'POST', path)).status).toBe(404);
    expect(await statusOf(fx.inv)).toBe('pending');

    expect((await call('admin', 'POST', path)).status).toBe(204);
    expect(await statusOf(fx.inv)).toBe('dismissed');
    expect((await parentRows()).find((r) => r.id === fx.inv)?.report).toMatchObject({
      status: 'dismissed',
    });
    expect(
      (await adminList('admin', `studentId=${fx.s2}`)).find((r) => r.id === fx.inv)?.parentReport,
    ).toBeNull();

    const resolved = await call('admin', 'POST', path);
    expect(resolved.status).toBe(409);
    expect(((await resolved.json()) as { code: string }).code).toBe('REPORT_RESOLVED');
    expect(
      (await call('admin', 'POST', `/api/invoices/${fx.inv}/reports/${fx.inv2}/dismiss`)).status,
    ).toBe(404);

    expect((await report(fx.inv, { last5: '11111' })).status).toBe(201);
  });

  it('收款帶入回報：confirmed、列上與家長端都不再有；收的是櫃檯填的金額', async () => {
    const reportId = (await adminList('admin', `studentId=${fx.s2}`)).find((r) => r.id === fx.inv)!
      .parentReport!.id;
    const res = await call('admin', 'POST', `/api/invoices/${fx.inv}/payments`, {
      amount: 600,
      method: 'transfer',
      note: '末五碼 11111',
      paymentReportId: reportId,
    });
    expect(res.status).toBe(201);
    expect(await statusOf(fx.inv)).toBe('confirmed');
    const row = (await adminList('admin', `studentId=${fx.s2}`)).find((r) => r.id === fx.inv);
    expect(row?.parentReport).toBeNull();
    expect((await parentRows()).find((r) => r.id === fx.inv)?.report).toBeNull();
    const [paid] = await q<{ sum: string }>(
      'select sum(amount)::text sum from payment_records where invoice_id = $1',
      [fx.inv],
    );
    expect(paid!.sum).toBe('600');
  });

  // #3216：回報當時連到哪一筆收款
  const reportOf = async (invoiceId: string) =>
    (
      await q<{ status: string; paid_by: string | null; resolved_by: string | null }>(
        `select r.status::text, p.invoice_id paid_by, r.resolved_by
           from payment_reports r left join payment_records p on p.id = r.payment_record_id
          where r.invoice_id = $1 order by r.created_at desc limit 1`,
        [invoiceId],
      )
    )[0];
  const parentReportOf = async (invoiceId: string) =>
    (await adminList('admin', `studentId=${fx.s2}`)).find((r) => r.id === invoiceId)?.parentReport;
  const pay = (invoiceId: string, amount: number) =>
    call('admin', 'POST', `/api/invoices/${invoiceId}/payments`, { amount, method: 'cash' });
  /** 全額退費：收錯了全退（#3434 退費走先問原因那支；先試算，送出帶畫面上的金額） */
  const refundAll = async (invoiceId: string) => {
    const seen = (await (
      await call('admin', 'POST', `/api/invoices/${invoiceId}/refunds/preview`, {
        reason: 'mistake',
      })
    ).json()) as { data: { total: number; netPaid: number } };
    return call('admin', 'POST', `/api/invoices/${invoiceId}/refunds`, {
      reason: 'mistake',
      method: 'cash',
      note: '契約',
      expected: { total: seen.data.total, netPaid: seen.data.netPaid },
    });
  };

  it('單張不帶入（#3216）：部分繳不結；繳清那一筆結掉、連到那筆收款；全額退費後不復活、家長可以再報', async () => {
    // 前一條收了 600／1000，回報已確認；再報一次
    expect((await report(fx.inv, { last5: '33333' })).status).toBe(201);
    expect((await pay(fx.inv, 100)).status).toBe(201);
    expect(await statusOf(fx.inv)).toBe('pending');
    expect(await parentReportOf(fx.inv)).toMatchObject({ last5: '33333' });

    expect((await pay(fx.inv, 300)).status).toBe(201);
    expect(await reportOf(fx.inv)).toEqual({
      status: 'confirmed',
      paid_by: fx.inv,
      resolved_by: ctx.userId,
    });

    expect((await refundAll(fx.inv)).status).toBe(201);
    expect(await statusOf(fx.inv)).toBe('confirmed');
    expect(await parentReportOf(fx.inv)).toBeNull();
    expect((await adminList('admin', 'reported=true')).map((r) => r.id)).not.toContain(fx.inv);
    expect((await parentRows()).find((r) => r.id === fx.inv)?.report).toBeNull();
    expect((await report(fx.inv, { last5: '44444' })).status).toBe(201);
  });

  it('一次收多張（#3216）：繳清的那張結掉回報、只收到一部分的那張留著；退費後不復活', async () => {
    // inv（退光了，欠 1000，有 44444 等確認）與 inv2（欠 1000）；inv 先到期、先沖
    await q(`update invoices set due_date = '2026-01-31' where id = $1`, [fx.inv]);
    await q(`update invoices set due_date = '2026-02-28' where id = $1`, [fx.inv2]);
    expect((await report(fx.inv2, { last5: '22222' })).status).toBe(201);
    const batch = (amount: number) =>
      call('admin', 'POST', '/api/invoices/payments/batch', {
        invoiceIds: [fx.inv, fx.inv2],
        amount,
        method: 'transfer',
      });
    expect((await batch(1400)).status).toBe(201);
    expect(await reportOf(fx.inv)).toMatchObject({ status: 'confirmed', paid_by: fx.inv });
    expect(await statusOf(fx.inv2)).toBe('pending');

    expect((await batch(600)).status).toBe(201);
    expect(await reportOf(fx.inv2)).toMatchObject({ status: 'confirmed', paid_by: fx.inv2 });

    expect((await refundAll(fx.inv2)).status).toBe(201);
    expect(await parentReportOf(fx.inv2)).toBeNull();
    expect(await adminList('admin', 'reported=true')).toEqual([]);
  });

  // #2962 第 14 列：家長端期繳那一行（R40 起是 meta.lines，#3378）只算屬於本期的明細；跨期合開那張不整張算進來。
  // **放最後**：會多一張單，也把這筆報名改成期繳
  it('跨期合開＋折扣繳清：期繳那一行的已繳按正項明細比例只算本期那份（4500，不是整張 9000）', async () => {
    const calendar = await one(
      "insert into billing_calendars (org_id, name) values ($1, '學期制')",
      [ctx.orgId],
    );
    const period = (name: string, from: string, to: string) =>
      one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, $3, ${from}, ${to})`,
        [ctx.orgId, calendar, name],
      );
    // 「今天」是伺服器的台北今天：期間用相對日期，才不會過期（test:timetravel）
    const now = await period('本學期', 'current_date - 30', 'current_date + 60');
    const prev = await period('上學期', 'current_date - 200', 'current_date - 31');
    const inv = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, fx.s2],
    );
    await q(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, billing_period_id)
       values ($1, 'tuition', $2, 5000, $3), ($1, 'tuition', $2, 5000, $4)`,
      [inv, fx.s2Enrollment, now, prev],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount) values ($1, 'adjustment', -1000)`,
      [inv],
    );
    await q(
      `insert into payment_records (org_id, invoice_id, amount, method) values ($1, $2, 9000, 'cash')`,
      [ctx.orgId, inv],
    );
    await q("update enrollments set billing_mode = 'period' where id = $1", [fx.s2Enrollment]);
    const res = await call('parent', 'GET', `/api/me/billing?childId=${fx.s2}&pageSize=100`);
    expect(res.status).toBe(200);
    const { meta } = (await res.json()) as {
      meta: {
        lines: Array<{ enrollmentId: string; period: { name: string } | null; paid: number }>;
      };
    };
    expect(meta.lines.find((l) => l.enrollmentId === fx.s2Enrollment)).toMatchObject({
      period: { name: '本學期' },
      paid: 4500,
    });
  });
});
