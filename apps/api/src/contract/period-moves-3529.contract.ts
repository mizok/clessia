import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { fetchUpcomingPeriods } from '../lib/staff-digests';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **開好帳以後班延到更後面一期（#3529，擁有者 12-27 選甲）**，對真 DB。
 *
 * 期繳 6,000。這期 -20～20 天、下期 21～70 天。班本來這期第一天開課，這期的帳開好之後延到第 25 天。
 * 先列名單、確認才改；直接改學費明細的期別，不作廢重開、不再另收。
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

const ctx: {
  orgId: string;
  userId: string;
  role: string;
  children: string[] | null;
  campuses: string[] | null;
  without: string;
} = {
  orgId: '',
  userId: '',
  role: 'admin',
  children: null,
  campuses: null,
  without: '',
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
      set('roles', [ctx.role]);
      set(
        'permissions',
        [...PERMISSIONS].filter((p) => p !== ctx.without),
      );
      set('activeRole', ctx.role);
      set('studentScope', ctx.children);
      set('childDb', createChildDb(supabase as never, ctx.children, ctx.orgId, pool as never));
      set('campusScope', ctx.campuses);
      set('auth', {
        pool: {
          query: pool!.query.bind(pool),
          connect: pool!.connect.bind(pool),
          end: async () => undefined,
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

interface Move {
  itemId: string;
  invoiceId: string;
  enrollmentId: string;
  from: { label: string };
  /** 新那期；還沒建＝null */
  to: { label: string; billingPeriodId: string | null; periodMonth: string | null } | null;
  /** 還沒繳清才有；繳清＝null */
  suggestedDueDate: string | null;
  /** 不能改的原因；能改＝null */
  blocked: string | null;
  /** 中途加入、只收部分的：原本收多少、整期多少（只標示） */
  partial: { amount: number; fullAmount: number } | null;
  waivedAmount: number;
  otherInvoice: { id: string; paid: boolean } | null;
}

run('開好帳後班延期：學費改期（#3529）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const today = getCurrentTaipeiDateString();
  const day = (n: number) => addDaysToDateString(today, n);
  const OPENS = day(25);
  const fx = { campus: '', course: '', fee: '', monthly: '', calendar: '', now: '', next: '' };
  let seq = 0;

  const send = async (path: string, body?: object): Promise<{ status: number; body: any }> => {
    const res = await app.request(
      path,
      body
        ? {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
        : {},
      env,
    );
    const text = await res.text();
    return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : text };
  };
  const newClass = (start = day(-20)) =>
    one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       values ($1, $2, $3, $4, $5, $6)`,
      [ctx.orgId, fx.campus, fx.course, `國二數學 ${++seq}`, start, day(300)],
    );
  const enroll = async (klass: string, from = day(-20), mode = 'period') => {
    const kid = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
      ctx.orgId,
      `學生 ${++seq}`,
    ]);
    return one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
       values ($1, $2, $3, 'active', $4, $5, $6)`,
      [ctx.orgId, klass, kid, mode, mode === 'period' ? fx.fee : fx.monthly, from],
    );
  };
  const bill = async (billingPeriodId: string) => {
    const res = await send('/api/billing-runs', { billingPeriodId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  const delay = (klass: string, to: string) =>
    q('update classes set start_date = $2 where id = $1', [klass, to]);
  /** 這期的帳開好，班再延到第 25 天 */
  const delayed = async (kids = 1) => {
    const klass = await newClass();
    const ids: string[] = [];
    for (let i = 0; i < kids; i += 1) ids.push(await enroll(klass));
    await bill(fx.now);
    await delay(klass, OPENS);
    return { klass, ids, id: ids[0]! };
  };
  /** 這筆報名沒作廢的學費：哪一期、多少 */
  const tuition = (id: string) =>
    q<{ id: string; invoice: string; period: string; amount: number; due: string }>(
      `select ii.id, i.id as invoice, coalesce(p.name, to_char(ii.period_month, 'YYYY-MM')) as period,
              ii.amount::int as amount, i.due_date::text as due
         from invoice_items ii join invoices i on i.id = ii.invoice_id and i.voided_at is null
         left join billing_periods p on p.id = ii.billing_period_id
        where ii.enrollment_id = $1 and ii.type = 'tuition' order by p.start_date, ii.period_month`,
      [id],
    );
  const periodsOf = async (id: string) => (await tuition(id)).map((t) => [t.period, t.amount]);
  const pay = async (id: string, amount: number) => {
    const [t] = await tuition(id);
    await q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'payment', $3, $4, 'cash', $5)`,
      [ctx.orgId, t!.invoice, amount, today, ctx.userId],
    );
  };
  /** 財務辦退班：看得到「還沒開始上」，6,000 全部少收，錢退得掉 */
  const leavesUnused = async (id: string) => {
    const plan = await send(`/api/enrollments/${id}/withdrawal?lastDay=${today}`);
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const { invoices, unbilled } = plan.body.data;
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({ amount: 6000, netPaid: 6000, maxWaive: 6000 });
    expect(invoices[0].usage.used).toBe(0);
    expect(invoices[0].usage.total).toBeGreaterThan(0);
    expect(unbilled).toEqual([]);
    const done = await send(`/api/enrollments/${id}/withdrawal`, {
      lastDay: today,
      reason: '契約',
      keepNote: '還沒開課就不來了',
      invoices: [{ id: invoices[0].id, waive: 6000, total: 6000, netPaid: 6000 }],
      unbilled: [],
      cancelMeals: [],
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data ?? done.body).toMatchObject({ refund: 6000 });
  };
  const moves = async (klass: string): Promise<Move[]> => {
    const res = await send(`/api/period-moves?classId=${klass}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data;
  };
  const confirm = (rows: Move[], dueDate?: string) =>
    send('/api/period-moves', {
      items: rows.map((m) => ({
        itemId: m.itemId,
        billingPeriodId: m.to?.billingPeriodId ?? null,
        periodMonth: m.to?.periodMonth ?? null,
        ...(dueDate ? { dueDate } : {}),
      })),
    });
  const moveAll = async (klass: string) => {
    const res = await confirm(await moves(klass));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name, proration_basis, billing_reminder_days) values ('#3529 契約：班延期', 'days', 30)",
      [],
    );
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.calendar = await one("insert into billing_calendars (org_id, name) values ($1, '學期')", [
      ctx.orgId,
    ]);
    const period = (name: string, from: number, to: number) =>
      one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, fx.calendar, name, day(from), day(to)],
      );
    fx.now = await period('這期', -20, 20);
    fx.next = await period('下期', 21, 70);
    fx.fee = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
       values ($1, '期繳', 'period', 6000, $2)`,
      [ctx.orgId, fx.calendar],
    );
    fx.monthly = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount) values ($1, '月繳', 'monthly', 3000)`,
      [ctx.orgId],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  /** 整批開帳看整個機構：每則從空的帳單開始 */
  const clearBills = () =>
    withTx(pool!, async (db) => {
      // 作廢單的明細有觸發器擋著不給刪，只在這個交易關掉
      await db.query('set local session_replication_role = replica');
      for (const table of ['invoice_items', 'payment_records']) {
        await db.query(
          `delete from ${table} where invoice_id in (select id from invoices where org_id = $1)`,
          [ctx.orgId],
        );
      }
      await db.query('delete from invoices where org_id = $1', [ctx.orgId]);
    });
  beforeEach(async () => {
    ctx.without = '';
    ctx.campuses = null;
    await clearBills();
    await q("update enrollments set status = 'void' where org_id = $1", [ctx.orgId]);
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clearBills();
    for (const table of [
      'notifications',
      'attendance_records',
      'sessions',
      'events',
      'enrollments',
      'fee_templates',
      'billing_periods',
      'billing_calendars',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
      'audit_logs',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  it('列出要改期的人，確認才改：同一張單、金額不變，改完名單清空、操作紀錄有一筆', async () => {
    const { klass, ids } = await delayed(2);
    const before = await tuition(ids[0]!);
    const rows = await moves(klass);
    expect(rows.map((m) => m.enrollmentId).sort()).toEqual([...ids].sort());
    expect(rows[0]).toMatchObject({
      from: { label: '這期' },
      to: { label: '下期', billingPeriodId: fx.next },
      blocked: null,
      partial: null,
    });
    expect(await periodsOf(ids[0]!)).toEqual([['這期', 6000]]);

    expect((await confirm(rows)).status).toBe(200);
    expect(await tuition(ids[0]!)).toEqual([
      { ...before[0], period: '下期', due: expect.any(String) },
    ]);
    expect(await moves(klass)).toEqual([]);
    const invoice = await send(`/api/invoices/${before[0]!.invoice}`);
    expect(invoice.body.data.items[0]).toMatchObject({
      billingPeriodName: '下期',
      movedFrom: { label: '這期', opensOn: OPENS },
    });
    expect(
      await q(
        "select user_id from audit_logs where org_id = $1 and action = 'move_period' and resource_id = $2",
        [ctx.orgId, before[0]!.invoice],
      ),
    ).toEqual([{ user_id: ctx.userId }]);
  });

  it('還沒確認：開下期的帳先不開他，預覽寫哪一班幾位；別班的照開', async () => {
    const { klass, id } = await delayed();
    const other = await enroll(await newClass(day(21)), day(21));
    const preview = await send('/api/billing-runs/preview', { billingPeriodId: fx.next });
    expect
      .soft(preview.body.periodMoves)
      .toEqual([expect.objectContaining({ classId: klass, enrollments: 1 })]);
    expect.soft(preview.body.tuitionEnrollments).toBe(1);
    await bill(fx.next);
    expect(await periodsOf(other)).toEqual([['下期', 6000]]);
    expect(await periodsOf(id)).toEqual([['這期', 6000]]);
  });

  it('改期之後：下期沒開過的照樣提醒、照樣開，改過的不重開；原本那期不又跳出來', async () => {
    const { klass, id } = await delayed();
    const other = await enroll(await newClass(day(21)), day(21));
    await moveAll(klass);
    const opened = async (period: string) =>
      (await send('/api/billing-runs/preview', { billingPeriodId: period })).body
        .invoicesAlreadyOpened;
    expect(await opened(fx.next)).toBe(0);
    expect(await opened(fx.now)).toBe(1);
    const billed = await withTx(pool!, (db) => fetchUpcomingPeriods(db, [ctx.orgId], today));
    expect(
      Object.fromEntries(
        billed.map((p) => [p.name, (p as unknown as { billed_all: number }).billed_all]),
      ),
    ).toMatchObject({ 這期: 1 });
    const upcoming = await send('/api/billing-periods/upcoming-unbilled');
    expect(JSON.stringify(upcoming.body)).toContain(fx.next);
    await bill(fx.next);
    expect(await periodsOf(other)).toEqual([['下期', 6000]]);
    expect(await periodsOf(id)).toEqual([['下期', 6000]]);
  });

  it('已繳、同一張還有別班和餐費：只動這班那一筆，付款、期限不變', async () => {
    const { klass, id } = await delayed();
    const [t] = await tuition(id);
    const other = await enroll(await newClass());
    await q(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, billing_period_id)
       values ($1, 'tuition', $2, 5000, $3), ($1, 'meal', null, 300, null)`,
      [t!.invoice, other, fx.now],
    );
    await pay(id, 11300);
    const [row] = await moves(klass);
    expect(row).toMatchObject({ blocked: null, suggestedDueDate: null });
    await moveAll(klass);
    expect(await tuition(id)).toEqual([{ ...t, period: '下期' }]);
    expect(await periodsOf(other)).toEqual([['這期', 5000]]);
    expect(
      await q("select amount::int from invoice_items where invoice_id = $1 and type = 'meal'", [
        t!.invoice,
      ]),
    ).toEqual([{ amount: 300 }]);
  });

  it('還沒繳：只有這班的單，期限預設延到開課日、可以改；混別班或餐費的預設不動', async () => {
    const { klass, ids } = await delayed(2);
    const [mixed] = await tuition(ids[1]!);
    await q("insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 300)", [
      mixed!.invoice,
    ]);
    const rows = await moves(klass);
    const of = (id: string) => rows.find((m) => m.enrollmentId === id)!;
    expect(of(ids[0]!).suggestedDueDate).toBe(OPENS);
    expect(of(ids[1]!).suggestedDueDate).toBe(mixed!.due);
    expect((await confirm([of(ids[0]!)], day(30))).status).toBe(200);
    expect((await tuition(ids[0]!))[0]!.due).toBe(day(30));
  });

  it('下期已經有這班的帳單：擋、整批不改；沒繳的作廢掉就能改', async () => {
    const klass = await newClass();
    const id = await enroll(klass);
    const fine = await enroll(klass);
    await bill(fx.now);
    await q("update enrollments set status = 'suspended' where id = $1", [fine]);
    await bill(fx.next);
    await q("update enrollments set status = 'active' where id = $1", [fine]);
    await delay(klass, OPENS);
    const rows = await moves(klass);
    expect(rows.find((m) => m.enrollmentId === id)!.blocked).toBe('TARGET_BILLED');
    expect((await confirm(rows)).status).toBe(409);
    expect(await periodsOf(fine)).toEqual([['這期', 6000]]);

    const next = (await tuition(id)).find((t) => t.period === '下期')!;
    const voided = await send(`/api/invoices/${next.invoice}/void`, { reason: '班延期' });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    await moveAll(klass);
    expect(await periodsOf(id)).toEqual([['下期', 6000]]);
  });

  it('新那期還沒建：照列、不能確認；建好就能改', async () => {
    const { klass, id } = await delayed();
    await delay(klass, day(80));
    const [row] = await moves(klass);
    expect(row).toMatchObject({ to: null, blocked: 'NO_BILLING_PERIOD' });
    expect((await confirm([row!])).status).not.toBe(200);
    const later = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '再下期', $3, $4)`,
      [ctx.orgId, fx.calendar, day(71), day(120)],
    );
    await moveAll(klass);
    expect(await periodsOf(id)).toEqual([['再下期', 6000]]);
    await q('delete from invoice_items where billing_period_id = $1', [later]);
    await q('delete from billing_periods where id = $1', [later]);
  });

  it('改期之後班又改早：列出來，確認就改回原本那期、標記清掉', async () => {
    const { klass, id } = await delayed();
    await moveAll(klass);
    await delay(klass, day(5));
    const rows = await moves(klass);
    expect(rows).toEqual([
      expect.objectContaining({
        from: expect.objectContaining({ label: '下期' }),
        to: expect.objectContaining({ billingPeriodId: fx.now }),
      }),
    ]);
    await moveAll(klass);
    expect(await periodsOf(id)).toEqual([['這期', 6000]]);
    expect(
      await q(
        'select original_period_label as label, moved_opens_on as opens from invoice_items where enrollment_id = $1',
        [id],
      ),
    ).toEqual([{ label: null, opens: null }]);
  });

  it('延幾天還在同一期：不列', async () => {
    const { klass } = await delayed();
    await delay(klass, day(5));
    expect(await moves(klass)).toEqual([]);
  });

  it('中途加入的標「原本只收多少」，照樣能改、不加錢；整期收滿、行政改低金額的不標', async () => {
    const klass = await newClass();
    const late = await enroll(klass, day(0));
    const full = await enroll(klass);
    const cheap = await enroll(klass);
    await bill(fx.now);
    await q('update invoice_items set amount = 4000 where enrollment_id = $1', [cheap]);
    await delay(klass, OPENS);
    const [before] = await tuition(late);
    expect(before!.amount).toBeLessThan(6000);
    const rows = await moves(klass);
    const partial = (id: string) => rows.find((m) => m.enrollmentId === id)!.partial;
    expect(partial(late)).toEqual({ amount: before!.amount, fullAmount: 6000 });
    expect(partial(full)).toBeNull();
    expect(partial(cheap)).toBeNull();
    await moveAll(klass);
    expect(await periodsOf(late)).toEqual([['下期', before!.amount]]);
  });

  it.each(['改期前', '改期後'])(
    '延期後開課前退班，%s：那筆學費一堂都沒上，財務可以全部不收',
    async (when) => {
      const { klass, id } = await delayed();
      await pay(id, 6000);
      if (when === '改期後') await moveAll(klass);
      await leavesUnused(id);
    },
  );

  it('沒有財務權限：名單與確認都是 403；班級詳情只有人數', async () => {
    const { klass } = await delayed(2);
    ctx.without = 'manage_finance';
    expect((await send(`/api/period-moves?classId=${klass}`)).status).toBe(403);
    expect((await send('/api/period-moves', { items: [] })).status).toBe(403);
    const detail = await send(`/api/classes/${klass}`);
    expect(detail.body.data).toMatchObject({ periodMoveCount: 2 });
  });

  it('上過課的班開始日改晚：400 不存，寫哪天就有人來；只改班名照存、延長結束日走恢復那支；只有請假缺席的可以改晚', async () => {
    const klass = await newClass();
    const id = await enroll(klass);
    await attended(klass, id, -10);
    const put = async (body: Record<string, unknown>) => {
      const res = await app.request(
        `/api/classes/${klass}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        env,
      );
      return { status: res.status, body: (await res.json()) as { code?: string; error?: string } };
    };
    const saved = async () =>
      (
        await q(
          'select name, start_date::text as start, end_date::text as end from classes where id = $1',
          [klass],
        )
      )[0];
    const before = await saved();
    const held = day(-10);

    const late = await put({ name: '春季', startDate: OPENS });
    expect(late).toMatchObject({ status: 400, body: { code: 'CLASS_ALREADY_HELD' } });
    expect(late.body.error).toContain(
      `這班 ${Number(held.slice(5, 7))}/${Number(held.slice(8))} 就有人來上課，開始日不能晚於這天`,
    );
    expect(await saved()).toEqual(before);
    // 晚一天就擋；剛好那天可以存
    expect((await put({ startDate: day(-9) })).status).toBe(400);
    expect((await put({ startDate: held })).status).toBe(200);

    // 編輯視窗每次都送開始日：值沒變就不查，早就填錯的也還能改班名
    await delay(klass, OPENS);
    expect((await put({ name: '改名', startDate: OPENS })).status).toBe(200);
    await q('update classes set end_date = $2 where id = $1', [klass, day(150)]);
    // 有學生的班延長結束日要走恢復那支（#3469）：直接改擋下、沒存；開始日早就填錯的班照樣能延長
    expect(await put({ startDate: OPENS, endDate: day(170) })).toMatchObject({
      status: 409,
      body: { code: 'CLASS_REOPEN_REQUIRED' },
    });
    expect(await saved()).toEqual({ name: '改名', start: OPENS, end: day(150) });
    expect(
      await send(`/api/classes/${klass}/reopen`, {
        endDate: day(170),
        enrollmentIds: [id],
        sessionIds: [],
        notifyParents: false,
      }),
    ).toMatchObject({ status: 200 });
    expect(await saved()).toEqual({ name: '改名', start: OPENS, end: day(170) });

    // 調過課：點名在新的那天，擋的是原本那天，兩個都寫
    const [s] = (await q('select id from sessions where class_id = $1', [klass])) as [
      { id: string },
    ];
    await q('update sessions set session_date = $2 where id = $1', [s.id, day(-7)]);
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, original_session_date, new_session_date)
       values ($1, $2, 'reschedule', $3, $4)`,
      [ctx.orgId, s.id, held, day(-7)],
    );
    // 改日期會清掉點名，在新的那天重點
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       select $1, s.event_id, e.student_id, 'present', 'admin' from sessions s, enrollments e
        where s.id = $2 and e.id = $3`,
      [ctx.orgId, s.id, id],
    );
    const short = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`;
    const moved = await put({ startDate: day(-8) });
    expect(moved.status).toBe(400);
    expect(moved.body.error).toContain(
      `這班 ${short(held)} 的課（改到 ${short(day(-7))} 上）已經有人來上，開始日不能晚於 ${short(held)}`,
    );

    // 原本沒填、現在補填的也查
    await q('update classes set start_date = null where id = $1', [klass]);
    expect((await put({ startDate: OPENS })).status).toBe(400);

    await q("update attendance_records set status = 'absent' where org_id = $1", [ctx.orgId]);
    expect((await put({ startDate: OPENS })).status).toBe(200);
  });

  it('只改開始日、改到比結束日還晚：400 不存；日期沒變的照樣能改班名', async () => {
    const klass = await newClass();
    const put = async (body: Record<string, unknown>) => {
      const res = await app.request(
        `/api/classes/${klass}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        env,
      );
      return { status: res.status, body: (await res.json()) as { code?: string } };
    };
    const start = async () =>
      (await q('select start_date::text as start from classes where id = $1', [klass]))[0];
    expect(await put({ startDate: day(301) })).toMatchObject({
      status: 400,
      body: { code: 'INVALID_RANGE' },
    });
    expect(await start()).toEqual({ start: day(-20) });
    // 同一天可以（只上一天的班）
    expect((await put({ startDate: day(300) })).status).toBe(200);

    await delay(klass, day(310));
    const same = { startDate: day(310), endDate: day(300) };
    expect((await put({ name: '只改班名', ...same })).status).toBe(200);
  });

  it('原本那期還有改走的學費：不能刪，寫原因；沒人用到的照樣能刪', async () => {
    const { klass } = await delayed();
    await moveAll(klass);
    const remove = async (id: string) => {
      const res = await app.request(`/api/billing-periods/${id}`, { method: 'DELETE' }, env);
      return { status: res.status, body: (await res.json()) as { code?: string; error?: string } };
    };
    const blocked = await remove(fx.now);
    expect(blocked).toMatchObject({ status: 409, body: { code: 'IN_USE' } });
    expect(blocked.body.error).toContain('1 筆學費原本是這個期間的');
    expect(await q('select 1 from billing_periods where id = $1', [fx.now])).toHaveLength(1);
    const unused = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '沒人用', $3, $4)`,
      [ctx.orgId, fx.calendar, day(200), day(220)],
    );
    expect((await remove(unused)).status).toBe(200);
  });

  it('改回早、原本那期不在了：照列，寫要先建立包含哪天的期間；建好就改得回去', async () => {
    const { klass, id } = await delayed();
    await moveAll(klass);
    // 開課日改到這期以前的空檔：沒有任何一期包含它
    await q('update enrollments set effective_from = $2 where id = $1', [id, day(-60)]);
    await delay(klass, day(-30));
    expect(await moves(klass)).toEqual([
      expect.objectContaining({ to: null, blocked: 'NO_BILLING_PERIOD', startsOn: day(-30) }),
    ]);
    const early = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '前一期', $3, $4)`,
      [ctx.orgId, fx.calendar, day(-60), day(-21)],
    );
    try {
      await moveAll(klass);
      expect(await periodsOf(id)).toEqual([['前一期', 6000]]);
    } finally {
      await q('delete from invoice_items where billing_period_id = $1', [early]);
      await q('delete from billing_periods where id = $1', [early]);
    }
  });

  // scope-contract: GET /api/period-moves
  // scope-contract: POST /api/period-moves
  it('只管別校的、一校都沒有的：名單是空的、送出整批擋下；管這校的看得到也改得了', async () => {
    const { klass, id } = await delayed();
    const rows = await moves(klass);
    expect(rows).toHaveLength(1);
    for (const campuses of [['00000000-0000-4000-8000-0000000000aa'], []]) {
      ctx.campuses = campuses;
      expect(await moves(klass)).toEqual([]);
      expect((await confirm(rows)).status).toBe(409);
    }
    expect(await periodsOf(id)).toEqual([['這期', 6000]]);
    ctx.campuses = [fx.campus];
    await moveAll(klass);
    expect(await periodsOf(id)).toEqual([['下期', 6000]]);
  });

  it('兩個人同時按確認：一個成功、一個 409，只改一次', async () => {
    const { klass, id } = await delayed();
    const rows = await moves(klass);
    const done = await Promise.all([confirm(rows), confirm(rows)]);
    expect(done.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await periodsOf(id)).toEqual([['下期', 6000]]);
  });

  it('看完名單、按確認之前班又改早了：409，不改', async () => {
    const { klass, id } = await delayed();
    const rows = await moves(klass);
    await delay(klass, day(5));
    expect((await confirm(rows)).status).toBe(409);
    expect(await periodsOf(id)).toEqual([['這期', 6000]]);
  });

  it('月繳：改成開課那個月；還沒確認時那個月先不開', async () => {
    const klass = await newClass(`${today.slice(0, 7)}-01`);
    const id = await enroll(klass, `${today.slice(0, 7)}-01`, 'monthly');
    const thisMonth = today.slice(0, 7);
    const nextMonth = addDaysToDateString(`${thisMonth}-28`, 7).slice(0, 7);
    expect((await send('/api/billing-runs', { periodMonth: thisMonth })).status).toBe(200);
    await delay(klass, `${nextMonth}-05`);
    expect((await send('/api/billing-runs', { periodMonth: nextMonth })).status).toBe(200);
    expect(await periodsOf(id)).toEqual([[thisMonth, 3000]]);
    await moveAll(klass);
    expect(await periodsOf(id)).toEqual([[nextMonth, 3000]]);
  });

  it('改期後作廢重開：原本哪期、開課日照抄到新單', async () => {
    const { klass, id } = await delayed();
    await moveAll(klass);
    // 只有待繳費的報名作廢時會問要不要重開（#3296）
    await q("update enrollments set status = 'pending_payment' where id = $1", [id]);
    const [t] = await tuition(id);
    const res = await send(`/api/invoices/${t!.invoice}/void`, {
      reason: '期限打錯',
      pending: { kind: 'reopen', amounts: [] },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [again] = await tuition(id);
    expect(again!.id).not.toBe(t!.id);
    expect(
      await q(
        `select original_period_label as label, moved_opens_on::text as opens
           from invoice_items where id = $1`,
        [again!.id],
      ),
    ).toEqual([{ label: '這期', opens: OPENS }]);
  });

  /** 這班第 n 天排了一堂 */
  const lesson = async (klass: string, n: number) => {
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, '18:00', '20:00', $3)`,
      [ctx.orgId, day(n), fx.campus],
    );
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, '18:00', '20:00', 'scheduled', 'unassigned', $4)`,
      [ctx.orgId, klass, day(n), event],
    );
    return event;
  };
  /** 這班第 n 天上過一堂，`enrollment` 那位有到 */
  const attended = async (klass: string, enrollment: string, n: number) => {
    const event = await lesson(klass, n);
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       select $1, $2, student_id, 'present', 'admin' from enrollments where id = $3`,
      [ctx.orgId, event, enrollment],
    );
  };

  it('已經上過課的班誤改開始日：整班都不列（含一堂都沒到的人），退班照原本算、不全退', async () => {
    const { klass, ids } = await delayed(2);
    await attended(klass, ids[0]!, -10);
    expect(await moves(klass)).toEqual([]);
    await pay(ids[0]!, 6000);
    const res = await send(`/api/enrollments/${ids[0]}/withdrawal?lastDay=${today}`);
    expect(res.body.data.invoices[0].usage.used).toBeGreaterThan(0);
  });

  it('已經上過課的班誤改開始日：這期還沒開的帳照開、提醒照來；只有請假、缺席紀錄的不算上過', async () => {
    const klass = await newClass();
    const id = await enroll(klass);
    await attended(klass, id, -10);
    await delay(klass, OPENS);
    const pending = async () =>
      (
        (await send('/api/billing-periods/upcoming-unbilled')).body.data as Array<{
          periodId: string;
          pendingEnrollmentCount: number;
        }>
      ).find((p) => p.periodId === fx.now)?.pendingEnrollmentCount;
    expect(await pending()).toBe(1);
    await q("update attendance_records set status = 'absent' where org_id = $1", [ctx.orgId]);
    expect(await pending()).toBeUndefined();
    await q("update attendance_records set status = 'present' where org_id = $1", [ctx.orgId]);
    await bill(fx.now);
    expect(await periodsOf(id)).toEqual([['這期', 6000]]);
  });

  it('兩個月都開好、班延到第三個月：只改得了一筆，另一筆寫原因；硬送兩筆整批擋下', async () => {
    const klass = await newClass(`${month(0)}-01`);
    const id = await enroll(klass, `${month(0)}-01`, 'monthly');
    for (const n of [0, 1]) {
      expect((await send('/api/billing-runs', { periodMonth: month(n) })).status).toBe(200);
    }
    await delay(klass, `${month(2)}-05`);
    const rows = await moves(klass);
    expect(rows.map((m) => [m.from.label, m.blocked])).toEqual([
      [`${Number(month(0).slice(5))} 月`, null],
      [`${Number(month(1).slice(5))} 月`, 'TARGET_BILLED'],
    ]);
    expect(rows[1]!.otherInvoice).toMatchObject({ id: rows[0]!.invoiceId, paid: false });
    expect((await confirm(rows)).status).toBe(409);
    expect((await confirm([rows[0]!])).status).toBe(200);
    expect(await periodsOf(id)).toEqual([
      [month(1), 3000],
      [month(2), 3000],
    ]);
  });

  it('改回早、但他報名起算日本來就在這期：目標沒變，不列', async () => {
    const { klass, id } = await delayed();
    await moveAll(klass);
    await q('update enrollments set effective_from = $2 where id = $1', [id, day(30)]);
    await delay(klass, day(5));
    expect(await moves(klass)).toEqual([]);
  });

  it('延兩次：原本那期仍記第一次的', async () => {
    const { klass, id } = await delayed();
    await moveAll(klass);
    const later = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '再下期', $3, $4)`,
      [ctx.orgId, fx.calendar, day(71), day(120)],
    );
    try {
      await delay(klass, day(80));
      await moveAll(klass);
      expect(await periodsOf(id)).toEqual([['再下期', 6000]]);
      expect(
        await q(
          `select original_billing_period_id as id, original_period_label as label, moved_opens_on::text as opens
             from invoice_items where enrollment_id = $1`,
          [id],
        ),
      ).toEqual([{ id: fx.now, label: '這期', opens: day(80) }]);
    } finally {
      await q('delete from invoice_items where billing_period_id = $1', [later]);
      await q('delete from billing_periods where id = $1', [later]);
    }
  });

  it('全班都改期過來：下期沒有要開的人，兩處「還沒開單」提醒都消失', async () => {
    const { klass } = await delayed(2);
    const pending = async () => ({
      page: (
        (await send('/api/billing-periods/upcoming-unbilled')).body.data as Array<{
          periodId: string;
          pendingEnrollmentCount: number;
        }>
      ).find((p) => p.periodId === fx.next)?.pendingEnrollmentCount,
      digest: (await withTx(pool!, (db) => fetchUpcomingPeriods(db, [ctx.orgId], today))).find(
        (p) => p.name === '下期',
      )!.pending_all,
    });
    expect(await pending()).toEqual({ page: 2, digest: 2 });
    await moveAll(klass);
    expect(await pending()).toEqual({ page: undefined, digest: 0 });
  });

  it('做過「不收」的：照列、寫少收多少，由財務決定要不要改', async () => {
    const { klass, id } = await delayed();
    const [t] = await tuition(id);
    await q(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, waiver_role)
       values ($1, $2, 'adjustment', -500, 'waive')`,
      [t!.invoice, id],
    );
    const [row] = await moves(klass);
    expect(row).toMatchObject({ waivedAmount: 500, blocked: null });
    // 全部不收的已經沒有錢可以帶過去：不列，下期照常開
    await q(
      "update invoice_items set amount = -6000 where invoice_id = $1 and type = 'adjustment'",
      [t!.invoice],
    );
    expect(await moves(klass)).toEqual([]);
  });

  it('已排定改計費方式、開課前就退班的：照列、寫原因、不能改', async () => {
    const { klass, ids } = await delayed(2);
    await q("update enrollments set billing_mode = 'monthly', billing_from = $2 where id = $1", [
      ids[0],
      day(21),
    ]);
    await q('update enrollments set effective_to = $2 where id = $1', [ids[1], day(10)]);
    const rows = await moves(klass);
    expect(Object.fromEntries(rows.map((m) => [m.enrollmentId, m.blocked]))).toEqual({
      [ids[0]!]: 'BILLING_CHANGED',
      [ids[1]!]: 'LEAVES_BEFORE_OPENING',
    });
    expect((await confirm(rows)).status).toBe(409);
  });

  const month = (n: number) => {
    const [y, m] = today.split('-').map(Number) as [number, number];
    return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
  };

  /** 班級「計費設定」改計費方式：先試算、照看到的存 */
  const changeBilling = async (id: string, mode: 'period' | 'monthly') => {
    const body = {
      billingMode: mode,
      feeTemplateId: mode === 'period' ? fx.fee : fx.monthly,
      agreedAmount: null,
      adjustmentNote: null,
      sessionCount: null,
    };
    const seen = await send(`/api/enrollments/${id}/billing/preview`, body);
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    const { reissue, from } = seen.body.data;
    const res = await app.request(
      `/api/enrollments/${id}/billing`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, expected: { reissue, from } }),
      },
      env,
    );
    expect(res.status, await res.clone().text()).toBe(200);
  };
  const banner = async (klass: string) =>
    (await send(`/api/classes/${klass}`)).body.data.periodMoveCount;
  const runLine = async (body: object = { billingPeriodId: fx.next }) => {
    const res = await send('/api/billing-runs/preview', body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.periodMoves.map(
      (m: { enrollments: number; billingChanged: number; leaving: number }) => [
        m.enrollments,
        m.billingChanged,
        m.leaving,
      ],
    );
  };

  it('改過計費方式的：算進橫幅、不能直接改；改回原本的、全額退費、作廢，做完都不再列', async () => {
    const { klass, ids } = await delayed(3);
    const [back, refunded, voided] = ids as [string, string, string];
    await pay(refunded, 6000);
    for (const id of ids) await changeBilling(id, 'monthly');
    const rows = await moves(klass);
    expect(rows.map((m) => m.blocked)).toEqual(Array(3).fill('BILLING_CHANGED'));
    expect((await confirm(rows)).status).toBe(409);
    expect(await banner(klass)).toBe(3);
    // 現在是月繳：開課那個月的帳要寫；期繳那次本來就不開他們，不寫
    const monthRun = { periodMonth: OPENS.slice(0, 7) };
    expect(await runLine(monthRun)).toEqual([[0, 3, 0]]);
    expect(await runLine()).toEqual([]);

    // 改回原本的：可以改期了
    await changeBilling(back, 'period');
    const again = (await moves(klass)).filter((m) => !m.blocked);
    expect(again).toEqual([
      expect.objectContaining({
        enrollmentId: back,
        to: expect.objectContaining({ label: '下期' }),
      }),
    ]);
    expect(await runLine(monthRun)).toEqual([[0, 2, 0]]);
    expect(await runLine()).toEqual([[1, 0, 0]]);
    expect((await confirm(again)).status).toBe(200);
    expect(await banner(klass)).toBe(2);

    const [paid] = await tuition(refunded);
    const refund = await send(`/api/invoices/${paid!.invoice}/refunds`, {
      reason: 'sessions',
      method: 'cash',
      note: '改月繳',
      amount: 6000,
      expected: { total: 6000, netPaid: 6000 },
    });
    expect(refund.status, JSON.stringify(refund.body)).toBe(201);
    expect(await banner(klass)).toBe(1);

    const [open] = await tuition(voided);
    const res = await send(`/api/invoices/${open!.invoice}/void`, { reason: '改月繳' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await banner(klass)).toBe(0);
    expect(await moves(klass)).toEqual([]);
    expect(await runLine(monthRun)).toEqual([]);
  });

  it('開課前就離開的：不算進橫幅與「先不開」的人數，視窗照列、帳照跳過；同時改過計費方式也一樣', async () => {
    const { klass, ids } = await delayed(2);
    await q('update enrollments set effective_to = $2 where id = any($1)', [ids, day(24)]);
    await q("update enrollments set billing_mode = 'monthly' where id = $1", [ids[1]]);
    expect((await moves(klass)).map((m) => m.blocked)).toEqual(
      Array(2).fill('LEAVES_BEFORE_OPENING'),
    );
    expect(await banner(klass)).toBe(0);
    expect(await runLine()).toEqual([[0, 0, 1]]);
    await bill(fx.next);
    expect(await periodsOf(ids[0]!)).toEqual([['這期', 6000]]);
  });

  it('停權、待繳費的也列；帳單作廢的不列', async () => {
    const { klass, ids } = await delayed(3);
    await q("update enrollments set status = 'suspended' where id = $1", [ids[0]]);
    await q("update enrollments set status = 'pending_payment' where id = $1", [ids[1]]);
    const [t] = await tuition(ids[2]!);
    const voided = await send(`/api/invoices/${t!.invoice}/void`, { reason: '開錯' });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect((await moves(klass)).map((m) => m.enrollmentId).sort()).toEqual([ids[0], ids[1]].sort());
  });

  it('沒改過期的，班提早開課：不往回改（早的那期照常另外開）', async () => {
    const klass = await newClass(day(21));
    const id = await enroll(klass);
    await bill(fx.next);
    expect(await periodsOf(id)).toEqual([['下期', 6000]]);
    await delay(klass, day(5));
    expect(await moves(klass)).toEqual([]);
  });

  it('排定退班在開課以前：擋；最後一天剛好是開課日：能改', async () => {
    const { klass, ids } = await delayed(2);
    await q(
      `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason)
       values ($1, $2, $3, '搬家')`,
      [ctx.orgId, ids[0], day(24)],
    );
    await q('update enrollments set effective_to = $2 where id = $1', [ids[1], OPENS]);
    const rows = await moves(klass);
    expect(Object.fromEntries(rows.map((m) => [m.enrollmentId, m.blocked]))).toEqual({
      [ids[0]!]: 'LEAVES_BEFORE_OPENING',
      [ids[1]!]: null,
    });
  });

  it('期限預設：不會比原本早，也不會是過去的日子', async () => {
    const { klass, id } = await delayed();
    const due = async (to: string) =>
      q('update invoices set due_date = $2 where id = $1', [(await tuition(id))[0]!.invoice, to]);
    await due(day(40));
    expect((await moves(klass))[0]!.suggestedDueDate).toBe(day(40));
    await moveAll(klass);
    await due(day(-10));
    await delay(klass, day(-5));
    expect((await moves(klass))[0]!.suggestedDueDate).toBe(today);
  });

  it('看完名單、按確認之前班又延到更後面：目標不是看到的那期，409 不改（期繳、月繳）', async () => {
    const { klass, id } = await delayed();
    const monthlyClass = await newClass(`${month(0)}-01`);
    const monthlyId = await enroll(monthlyClass, `${month(0)}-01`, 'monthly');
    expect((await send('/api/billing-runs', { periodMonth: month(0) })).status).toBe(200);
    await delay(monthlyClass, `${month(1)}-05`);
    const later = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '再下期', $3, $4)`,
      [ctx.orgId, fx.calendar, day(71), day(120)],
    );
    try {
      const [seen, seenMonthly] = [await moves(klass), await moves(monthlyClass)];
      await delay(klass, day(80));
      await delay(monthlyClass, `${month(2)}-05`);
      expect((await moves(klass))[0]).toMatchObject({ blocked: null, to: { label: '再下期' } });
      expect((await moves(monthlyClass))[0]).toMatchObject({
        blocked: null,
        to: { periodMonth: `${month(2)}-01` },
      });
      expect((await confirm(seen)).status).toBe(409);
      expect((await confirm(seenMonthly)).status).toBe(409);
      expect(await periodsOf(id)).toEqual([['這期', 6000]]);
      expect(await periodsOf(monthlyId)).toEqual([[month(0), 3000]]);
    } finally {
      await q('delete from billing_periods where id = $1', [later]);
    }
  });

  it('堂數照新那期重數', async () => {
    const { klass, id } = await delayed();
    // 下期到第 70 天：第 26、33…68 天，每週一堂
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
       values ($1, extract(isodow from $2::date), '18:00', '20:00', $2)`,
      [klass, day(26)],
    );
    await moveAll(klass);
    expect(
      await q('select billed_sessions as n from invoice_items where enrollment_id = $1', [id]),
    ).toEqual([{ n: 7 }]);
  });

  it('新那期有收班取消、重開後補課的堂：補課排到他的算那堂，只排別人的不算（#3471）', async () => {
    const { klass, ids } = await delayed(2);
    const ended = await one(
      `insert into class_end_runs (org_id, class_id, end_date, reopened_at) values ($1, $2, $3, now())`,
      [ctx.orgId, klass, day(28)],
    );
    const lesson = (date: string, over: { run?: string; makeupFor?: string; list?: string[] }) =>
      one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status,
           assignment_status, class_end_run_id, makeup_for_session_id, attendee_ids)
         values ($1, $2, $3, '18:00', '20:00', $4, 'unassigned', $5, $6, $7)`,
        [
          ctx.orgId,
          klass,
          date,
          over.run ? 'cancelled' : 'scheduled',
          over.run ?? null,
          over.makeupFor ?? null,
          over.list ?? null,
        ],
      );
    const [listed] = await q<{ id: string }>(
      'select student_id as id from enrollments where id = $1',
      [ids[0]],
    );
    try {
      await lesson(day(33), {});
      const stopped = await lesson(day(40), { run: ended });
      await lesson(day(43), { makeupFor: stopped, list: [listed!.id] });
      // 課已經排到期末：只數真的排了的，不照固定課表補
      await q('update classes set sessions_through = $2 where id = $1', [klass, day(70)]);
      await moveAll(klass);
      const counted = async (id: string) =>
        (
          await q<{ n: number }>(
            'select billed_sessions as n from invoice_items where enrollment_id = $1',
            [id],
          )
        )[0]!.n;
      expect([await counted(ids[0]!), await counted(ids[1]!)]).toEqual([2, 1]);
    } finally {
      await q('delete from sessions where class_id = $1 and makeup_for_session_id is not null', [
        klass,
      ]);
      await q('delete from sessions where class_id = $1', [klass]);
      await q('delete from class_end_runs where id = $1', [ended]);
    }
  });

  it('月繳延兩次：原本那個月仍記第一次的', async () => {
    const klass = await newClass(`${month(0)}-01`);
    const id = await enroll(klass, `${month(0)}-01`, 'monthly');
    expect((await send('/api/billing-runs', { periodMonth: month(0) })).status).toBe(200);
    for (const n of [1, 2]) {
      await delay(klass, `${month(n)}-05`);
      await moveAll(klass);
    }
    expect(await periodsOf(id)).toEqual([[month(2), 3000]]);
    expect(
      await q(
        'select original_period_month::text as month, original_period_label as label from invoice_items where enrollment_id = $1',
        [id],
      ),
    ).toEqual([{ month: `${month(0)}-01`, label: `${Number(month(0).slice(5))} 月` }]);
  });

  it('「還沒開單」提醒：作廢掉的算還沒開；只扣看得到的分校', async () => {
    const pending = async () =>
      (
        (await send('/api/billing-periods/upcoming-unbilled')).body.data as Array<{
          periodId: string;
          pendingEnrollmentCount: number;
        }>
      ).find((p) => p.periodId === fx.next)?.pendingEnrollmentCount;
    const mine = await enroll(await newClass(day(21)), day(21));
    await bill(fx.next);
    const [t] = await tuition(mine);
    expect((await send(`/api/invoices/${t!.invoice}/void`, { reason: '開錯' })).status).toBe(200);
    expect(await pending()).toBe(1);

    const elsewhere = await one("insert into campuses (org_id, name) values ($1, '別校')", [
      ctx.orgId,
    ]);
    const { klass } = await delayed();
    await moveAll(klass);
    await q('update classes set campus_id = $2 where id = $1', [klass, elsewhere]);
    ctx.campuses = [fx.campus];
    expect(await pending()).toBe(1);
  });

  it('要改到下期的，開這期的帳不受影響：預覽不寫先不開', async () => {
    await delayed();
    const preview = await send('/api/billing-runs/preview', { billingPeriodId: fx.now });
    expect(preview.status).toBe(200);
    expect(preview.body.periodMoves).toEqual([]);
  });

  it('班的開始日沒動、第一堂排在下期：開課前退班也能全部不收', async () => {
    const klass = await newClass();
    const id = await enroll(klass);
    await bill(fx.now);
    await lesson(klass, 25);
    await pay(id, 6000);
    await leavesUnused(id);
  });
});
