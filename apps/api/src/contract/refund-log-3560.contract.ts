// scope-contract: GET /api/invoices/refund-log
// scope-contract: GET /api/invoices/refund-log.csv
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi, describe } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * 退費紀錄（#3560），對真的本機 PostgREST＋Postgres 跑，走真的路由（權限、分校守門都在）：
 * 一列一筆已經退出去的錢；兩種撤回；只減帳單、決定不退、0 元的決定撤回都不出現；
 * 合計＝匯出金額欄加總＝報表同月同分校的退款；只管一間的人碰不到別間；沒有財務管理擋。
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

const taipei = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(d);
const TODAY = taipei(new Date());
const MONTH = TODAY.slice(0, 7);
/** 上個月的 20 號（「上個月退、這個月才撤回」用） */
const LAST = (() => {
  const [y, m] = MONTH.split('-').map(Number);
  const d = new Date(Date.UTC(y!, m! - 2, 20));
  return d.toISOString().slice(0, 10);
})();
const lastDay = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y!, m!, 0)).getUTCDate()).padStart(2, '0')}`;
};

run('退費紀錄（#3560）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { jm: '', gg: '', klass: '', student: '', enrollment: '', handler: '' };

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
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* CSV */
    }
    return { status: res.status, body: json, text };
  };

  /** 一張帳單：學費 `tuition`（連報名）或試聽費 `trial`；`campus` 預設景美 */
  const bill = async (
    amount: number,
    opts: { campus?: string; type?: 'tuition' | 'trial' } = {},
  ) => {
    const id = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, $3, $4, $4, $5)`,
      [ctx.orgId, opts.campus ?? fx.jm, fx.student, TODAY, ctx.userId],
    );
    const trial = opts.type === 'trial';
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id) values ($1, $2::invoice_item_type, $3, $4)`,
      [id, trial ? 'trial' : 'tuition', amount, trial ? null : fx.enrollment],
    );
    return id;
  };
  const pay = (invoice: string, amount: number) =>
    q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'payment', $3, $4, 'cash', $5)`,
      [ctx.orgId, invoice, amount, TODAY, ctx.userId],
    );
  const expected = async (invoice: string) => {
    const [r] = await q<{ total: number; net: number }>(
      `select (select coalesce(sum(amount), 0)::int from invoice_items where invoice_id = $1) as total,
              (select coalesce(sum(case when kind = 'refund' then -amount else amount end), 0)::int
                 from payment_records where invoice_id = $1) as net`,
      [invoice],
    );
    return { total: r!.total, netPaid: r!.net };
  };
  /** 退費（走真的路由，退到錢才寫證明與號碼） */
  const refund = async (invoice: string, body: Record<string, unknown>) => {
    const r = await send(`/api/invoices/${invoice}/refunds`, 'POST', {
      method: 'cash',
      expected: await expected(invoice),
      ...body,
    });
    expect(r.status).toBe(201);
    return r.body as { actionId: string; paymentId: string | null };
  };
  const revoke = async (invoice: string, action: string, moneyReturned: boolean) => {
    const r = await send(`/api/invoices/${invoice}/refunds/${action}/revoke`, 'POST', {
      moneyReturned,
      note: '契約：撤回',
    });
    expect(r.status).toBeLessThan(300);
  };
  const log = async (qs = '') => (await send(`/api/invoices/refund-log?month=${MONTH}${qs}`)).body;
  const reportRefunded = async (month: string, qs = '') =>
    (await send(`/api/reports/revenue?dateFrom=${month}-01&dateTo=${lastDay(month)}${qs}`)).body
      .summary.refunded as number;

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    fx.handler = (
      await q<{ name: string }>('select name from ba_user where id = $1', [ctx.userId])
    )[0]!.name;
    ctx.orgId = await one("insert into organizations (name) values ('#3560 契約：退費紀錄')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.jm = await one("insert into campuses (org_id, name) values ($1, '景美')", [ctx.orgId]);
    fx.gg = await one("insert into campuses (org_id, name) values ($1, '公館')", [ctx.orgId]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.jm, subject],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二數學')",
      [ctx.orgId, fx.jm, course],
    );
    fx.student = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J2')", [
      ctx.orgId,
    ]);
    fx.enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, fx.klass, fx.student],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    await q('delete from session_waivers where org_id = $1', [ctx.orgId]);
    await q('delete from invoices where org_id = $1', [ctx.orgId]);
    await q('delete from sessions where org_id = $1', [ctx.orgId]);
    await q('delete from events where org_id = $1', [ctx.orgId]);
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
      'notifications',
      'enrollments',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]).catch(() => undefined);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  });

  it('一列一筆退出去的錢；錢已給又撤回算、錢沒給不算；決定不退、只減帳單、0 元決定撤回都不列；合計＝匯出加總＝報表', async () => {
    // 單純退多繳 500
    const over = await bill(1000);
    await pay(over, 1500);
    const a = await refund(over, { reason: 'overpaid' });
    // 收錯了全退 1000，之後撤回、錢已給
    const wrong = await bill(1000);
    await pay(wrong, 1000);
    const b = await refund(wrong, { reason: 'mistake', note: '收錯了' });
    await revoke(wrong, b.actionId, true);
    // 退多繳 300，撤回、錢沒給
    const gone = await bill(1000);
    await pay(gone, 1300);
    const c = await refund(gone, { reason: 'overpaid' });
    await revoke(gone, c.actionId, false);
    // 公館：試聽費收錯全退 200（帳單沒有班 → 寫項目）
    const trial = await bill(200, { campus: fx.gg, type: 'trial' });
    await pay(trial, 200);
    const d = await refund(trial, { reason: 'mistake', note: '收錯了' });
    // 決定不退多繳 → 撤回：沒退過錢，不列
    const kept = await bill(1000);
    await pay(kept, 1200);
    const k = await send(`/api/invoices/${kept}/keep-overpaid`, 'POST', {
      note: '家長說不用退',
      expected: await expected(kept),
    });
    expect(k.status).toBe(201);
    await revoke(kept, k.body.actionId, false);
    // 只減帳單（還沒繳）→ 撤回：沒退過錢，不列
    const unpaidBill = await bill(1000);
    const e = await refund(unpaidBill, { reason: 'sessions', amount: 200, note: '有兩堂不收' });
    expect(e.paymentId).toBeNull();
    await revoke(unpaidBill, e.actionId, false);
    // 0 元的決定被改掉（退班照收、#3646 班結束改決定的形狀）：沒有證明號碼，不列
    await q(
      `insert into refund_actions (org_id, invoice_id, enrollment_id, reason, amount, created_by, revoked_at, money_returned)
       values ($1, $2, $3, 'withdrawal_settle', 0, $4, now(), false)`,
      [ctx.orgId, over, fx.enrollment, ctx.userId],
    );

    const res = await log();
    const byInvoice = new Map((res.data as any[]).map((r) => [r.invoiceId, r]));
    expect(res.data).toHaveLength(4);
    expect(byInvoice.get(over)).toMatchObject({
      paymentId: a.paymentId,
      studentName: '小明',
      classLabel: '國二數學',
      amount: 500,
      method: 'cash',
      reason: '退多繳的',
      detail: [],
      receiptNo: expect.any(Number),
      handlerName: fx.handler,
      status: 'normal',
      canReprint: true,
    });
    expect(byInvoice.get(wrong)).toMatchObject({
      amount: 1000,
      reason: '收錯了，全退',
      detail: [],
      status: 'revoked_paid',
      canReprint: true,
    });
    expect(byInvoice.get(gone)).toMatchObject({
      paymentId: null,
      date: TODAY,
      amount: 300,
      method: null,
      receiptNo: expect.any(Number),
      status: 'revoked_unpaid',
      canReprint: false,
    });
    expect(byInvoice.get(trial)).toMatchObject({ classLabel: '試聽費', paymentId: d.paymentId });
    expect(byInvoice.has(kept)).toBe(false);
    expect(byInvoice.has(unpaidBill)).toBe(false);

    // 合計：錢沒給就撤回的不算
    expect(res.summary).toEqual({ total: 1700, count: 3 });
    expect(await reportRefunded(MONTH)).toBe(1700);

    // 匯出：筆數跟畫面一樣；金額欄加總＝合計；錢沒給的金額空著、狀態寫原本多少
    const csv = await send(`/api/invoices/refund-log.csv?month=${MONTH}`);
    expect(csv.status).toBe(200);
    const lines = csv.text.replace(/^\uFEFF/, '').split('\r\n');
    expect(lines[0]).toBe('退費日,學生,班,金額,現金或轉帳,原因,原因說明,退費證明號碼,經手人,狀態');
    const body = lines.slice(1, -1).map((l) => l.split(','));
    expect(body).toHaveLength(4);
    expect(body.reduce((s, cols) => s + Number(cols[3] || 0), 0)).toBe(1700);
    const unpaidRow = body.find((cols) => cols[9]?.startsWith('已撤回，錢沒給'))!;
    expect(unpaidRow[3]).toBe('');
    expect(unpaidRow[4]).toBe('—');
    expect(unpaidRow[9]).toBe('已撤回，錢沒給，原本 300 元');
    expect(body.some((cols) => cols[9] === '已撤回，錢已給，家長要再繳')).toBe(true);

    // 頂欄選公館：只有公館那筆，合計也跟報表的公館一樣
    const gg = await log(`&campusId=${fx.gg}`);
    expect((gg.data as any[]).map((r) => r.invoiceId)).toEqual([trial]);
    expect(gg.summary.total).toBe(await reportRefunded(MONTH, `&campusId=${fx.gg}`));
  });

  it('停課先減帳單、再退多繳：原因第一行「退多繳的」，第二行帶出停課那堂（不含對帳句）', async () => {
    const day = `${MONTH}-09`;
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, '10:00', '11:00', $3)`,
      [ctx.orgId, day, fx.jm],
    );
    const session = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, '10:00', '11:00', 'cancelled', 'unassigned', $4)`,
      [ctx.orgId, fx.klass, day, event],
    );
    const invoice = await bill(3000);
    await pay(invoice, 3000);
    // 停課名單寫的少收（#3472 的形狀）：一筆負明細＋那堂 class_cancel 不收列
    const item = await one(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, note, waiver_role)
       values ($1, 'adjustment', $2, -375, '停課', 'waive')`,
      [invoice, fx.enrollment],
    );
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id, adjustment_item_id)
       values ($1, $2, $3, 'class_cancel', 375, $4, $5)`,
      [ctx.orgId, fx.enrollment, session, invoice, item],
    );
    await refund(invoice, { reason: 'overpaid' });
    const md = `${+day.slice(5, 7)}/${+day.slice(8, 10)}`;
    const [row] = (await log()).data;
    expect(row).toMatchObject({
      reason: '退多繳的',
      detail: [`停課 ${md}：375 元`],
      amount: 375,
    });
  });

  it('上個月退、這個月才撤回（錢沒給）：上個月的合計跟報表一起變少，那列仍看得到', async () => {
    const invoice = await bill(1000);
    await pay(invoice, 1400);
    const r = await refund(invoice, { reason: 'overpaid', paidAt: LAST });
    // 在上個月收錢、按的退費（不然撤回會當成「退費之後又收過錢」擋下來）
    await q(
      `update payment_records set created_at = ($2::date + time '10:00') at time zone 'Asia/Taipei'
        where invoice_id = $1 and kind = 'payment'`,
      [invoice, LAST],
    );
    await q(
      `update refund_actions set created_at = ($2::date + time '12:00') at time zone 'Asia/Taipei' where id = $1`,
      [r.actionId, LAST],
    );
    const lastMonth = LAST.slice(0, 7);
    const before = await send(`/api/invoices/refund-log?month=${lastMonth}`);
    expect(before.body.summary).toEqual({ total: 400, count: 1 });
    expect(await reportRefunded(lastMonth)).toBe(400);

    await revoke(invoice, r.actionId, false);
    const after = await send(`/api/invoices/refund-log?month=${lastMonth}`);
    expect(after.body.summary).toEqual({ total: 0, count: 0 });
    expect(await reportRefunded(lastMonth)).toBe(0);
    expect(after.body.data).toEqual([
      expect.objectContaining({ date: LAST, amount: 400, status: 'revoked_unpaid' }),
    ]);
    // 照按退費那天算月份：撤回是這個月按的，這筆也不會跑到這個月
    expect((await log()).data).toEqual([]);
  });

  it('只管景美的人：帶公館的分校代號讀取、匯出都 403，不帶只看景美；公館那筆的補印拿不到；沒有財務管理擋', async () => {
    const jm = await bill(1000);
    await pay(jm, 1100);
    await refund(jm, { reason: 'overpaid' });
    const gg = await bill(1000, { campus: fx.gg });
    await pay(gg, 1300);
    const g = await refund(gg, { reason: 'overpaid' });

    ctx.campusScope = [fx.jm];
    expect((await send(`/api/invoices/refund-log?month=${MONTH}&campusId=${fx.gg}`)).status).toBe(
      403,
    );
    expect(
      (await send(`/api/invoices/refund-log.csv?month=${MONTH}&campusId=${fx.gg}`)).status,
    ).toBe(403);
    const mine = await log();
    expect((mine.data as any[]).map((r) => r.invoiceId)).toEqual([jm]);
    expect(mine.summary).toEqual({ total: 100, count: 1 });
    const csv = await send(`/api/invoices/refund-log.csv?month=${MONTH}`);
    expect(csv.text).not.toContain('300');
    expect((await send(`/api/invoices/${gg}/refund-proofs/${g.paymentId}`)).status).toBe(404);

    ctx.campusScope = null;
    ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_finance');
    expect((await send(`/api/invoices/refund-log?month=${MONTH}`)).status).toBe(403);
    expect((await send(`/api/invoices/refund-log.csv?month=${MONTH}`)).status).toBe(403);
  });
});
