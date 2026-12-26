import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **恢復停權**（#3455，設計 kb/wiki/architecture/resume-suspension.md），對真的本機 Postgres 跑。
 *
 * 期繳 3,000。第一期（42 天前～3 天前）8 堂，一堂 375：前 4 堂上過，之後停權，錯過 4 堂。
 * 第二期（2 天前～30 天後）4 堂，一堂 750：昨天那堂錯過，剩 3 堂還沒到。第三期再後面。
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
  permissions: readonly string[];
  scope: string[] | null;
} = { orgId: '', userId: '', permissions: PERMISSIONS, scope: null };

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
      set('permissions', [...ctx.permissions]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', ctx.scope);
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

const day = getCurrentTaipeiDateString();
const d = (n: number) => addDaysToDateString(day, n);
const FIRST = [-41, -37, -33, -29, -24, -20, -16, -12];
const MISSED = FIRST.slice(4).map(d);
const SECOND = [-1, 5, 12, 19];

run('恢復停權（#3455）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', other: '', course: '', template: '', p1: '', p2: '', p3: '' };

  const send = async (path: string, body: unknown = {}, method = 'POST') => {
    const res = await app.request(
      path,
      { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const preview = async (e: string) => {
    const res = await send(`/api/enrollments/${e}/resume/preview`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body['data'];
  };
  const resume = (
    e: string,
    invoices: Array<[id: string, choice: string, waived: number]> = [],
    newInvoicesTotal = 0,
    note: string | null = null,
  ) =>
    send(`/api/enrollments/${e}/resume`, {
      invoices: invoices.map(([id, choice, waived]) => ({ id, choice, waived })),
      newInvoicesTotal,
      note,
    });

  const session = async (classId: string, date: string, status = 'scheduled', makeup?: string) => {
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, '10:00', '11:00', $3)`,
      [ctx.orgId, date, fx.campus],
    );
    return one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status,
                             event_id, makeup_for_session_id)
       values ($1, $2, $3, '10:00', '11:00', $4, 'unassigned', $5, $6)`,
      [ctx.orgId, classId, date, status, event, makeup ?? null],
    );
  };
  const present = (sessionId: string, studentId: string) =>
    q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       select $1, event_id, $3, 'present', 'admin' from sessions where id = $2`,
      [ctx.orgId, sessionId, studentId],
    );

  /** 一班一位學生：兩期的課排好、報名在開課前 */
  const setup = async ({ mode = 'period', campus = fx.campus } = {}) => {
    const klass = await one(
      'insert into classes (org_id, campus_id, course_id, name, max_students) values ($1, $2, $3, $4, 20)',
      [ctx.orgId, campus, fx.course, `班${Math.random()}`],
    );
    const first: string[] = [];
    for (const n of FIRST) first.push(await session(klass, d(n)));
    const second: string[] = [];
    for (const n of SECOND) second.push(await session(klass, d(n)));
    const student = await one(
      "insert into students (org_id, name, grade) values ($1, '王小明', 'J2')",
      [ctx.orgId],
    );
    const e = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id,
                                effective_from, created_at)
       values ($1, $2, $3, 'active', $4::billing_mode, $5, $6, $7)`,
      [ctx.orgId, klass, student, mode, fx.template, d(-42), `${d(-50)}T10:00:00+08:00`],
    );
    for (const s of first.slice(0, 4)) await present(s, student);
    return { klass, first, second, student, e };
  };
  /** `n` 天前（那天零點）停權 */
  const suspend = (e: string, n = 26) =>
    q(
      "update enrollments set status = 'suspended', status_reason = '出國', status_changed_at = $2 where id = $1",
      [e, d(-n)],
    );
  const bill = async (
    e: string,
    period: string,
    { amount = 3000, paid = 0, discount = 0 } = {},
  ) => {
    const id = await one(
      `insert into invoices (org_id, student_id, issued_at, due_date, created_by)
       select $1, student_id, $3, $3, $4 from enrollments where id = $2`,
      [ctx.orgId, e, d(-42), ctx.userId],
    );
    await q(
      "insert into invoice_items (invoice_id, type, enrollment_id, amount, billing_period_id) values ($1, 'tuition', $2, $3, $4)",
      [id, e, amount, period],
    );
    if (discount) {
      await q(
        "insert into invoice_items (invoice_id, type, enrollment_id, amount) values ($1, 'adjustment', $2, $3)",
        [id, e, -discount],
      );
    }
    if (paid) {
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
         values ($1, $2, 'payment', $3, $4, 'cash', $5)`,
        [ctx.orgId, id, paid, d(-40), ctx.userId],
      );
    }
    return id;
  };
  const total = async (invoice: string) =>
    Number(
      (
        await q<{ n: string }>('select sum(amount) as n from invoice_items where invoice_id = $1', [
          invoice,
        ])
      )[0]!.n,
    );
  const waivers = (e: string) =>
    q<{ amount: number; whole: boolean; invoice_id: string | null; item: number | null }>(
      `select w.amount, w.whole, w.invoice_id, ii.amount::int as item from session_waivers w
         join sessions s on s.id = w.session_id left join invoice_items ii on ii.id = w.adjustment_item_id
        where w.enrollment_id = $1 and w.source = 'suspension' order by s.session_date`,
      [e],
    );
  const amounts = async (e: string) => (await waivers(e)).map((w) => w.amount);
  const pauses = (e: string) =>
    q<{ resolution: string | null; resolution_note: string | null; ended: boolean }>(
      `select resolution::text, resolution_note, ended_at is not null as ended
         from enrollment_pauses where enrollment_id = $1 order by started_at`,
      [e],
    );
  const statusOf = async (e: string) =>
    (await q<{ s: string }>('select status::text as s from enrollments where id = $1', [e]))[0]!.s;
  const billsIn = (e: string, period: string) =>
    q<{ id: string; total: number }>(
      `select i.id, (select sum(amount) from invoice_items where invoice_id = i.id)::int as total
         from invoices i join invoice_items ii on ii.invoice_id = i.id and ii.type = 'tuition'
        where i.voided_at is null and ii.enrollment_id = $1 and ii.billing_period_id = $2`,
      [e, period],
    );
  /** 第二期已經開好、繳清：只看第一期 */
  const second = (e: string) => bill(e, fx.p2, { paid: 3000 });

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3455 契約：恢復停權')", []);
    const campus = (name: string) =>
      one('insert into campuses (org_id, name) values ($1, $2)', [ctx.orgId, name]);
    fx.campus = await campus('本校');
    fx.other = await campus('別校');
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    const calendar = await one("insert into billing_calendars (org_id, name) values ($1, '期繳')", [
      ctx.orgId,
    ]);
    const period = (name: string, from: number, to: number) =>
      one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, calendar, name, d(from), d(to)],
      );
    fx.p1 = await period('第一期', -42, -3);
    fx.p2 = await period('第二期', -2, 30);
    fx.p3 = await period('第三期', 31, 60);
    fx.template = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
       values ($1, '期繳', 'period', 3000, $2)`,
      [ctx.orgId, calendar],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  beforeEach(() => {
    ctx.permissions = PERMISSIONS;
    ctx.scope = null;
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    const db = await pool!.connect();
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    for (const sql of [
      'delete from session_waivers where org_id = $1',
      'delete from enrollment_pauses where org_id = $1',
      'delete from payment_records where org_id = $1',
      'delete from session_packs where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schedule_changes where org_id = $1',
      'delete from attendance_records where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from events where org_id = $1',
      'delete from fee_templates where org_id = $1',
      'delete from billing_periods where org_id = $1',
      'delete from billing_calendars where org_id = $1',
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

  it('沒繳：列出錯過的 4 堂，減 1,500；每堂一列、一筆負明細，那段停權記成 reduce', async () => {
    const { e } = await setup();
    const inv = await bill(e, fx.p1);
    await suspend(e, 26);
    // 第二期沒開過 → 補開：4 堂錯過 1 堂
    const plan = await preview(e);
    expect(plan).toMatchObject({
      invoices: [
        {
          id: inv,
          title: '第一期學費',
          total: 3000,
          paid: 0,
          sessions: MISSED.map((date) => ({ date, amount: 375 })),
          options: [
            { value: 'reduce', waived: 1500, newTotal: 1500, refundable: 0 },
            { value: 'no_reduce', waived: 0, newTotal: 3000, refundable: 0 },
          ],
        },
      ],
      newInvoices: [{ title: '第二期學費', amount: 2250 }],
      packRemaining: null,
      full: null,
      pendingReports: 0,
    });
    // 試算不寫
    expect(await statusOf(e)).toBe('suspended');
    expect(await waivers(e)).toEqual([]);

    expect(await resume(e, [[inv, 'reduce', 1500]], 2250)).toMatchObject({
      status: 200,
      body: { data: { refundable: 0 } },
    });
    expect(await statusOf(e)).toBe('active');
    expect(await total(inv)).toBe(1500);
    const [opened] = await billsIn(e, fx.p2);
    expect(opened!.total).toBe(2250);
    expect(await waivers(e)).toEqual([
      ...MISSED.map(() => ({ amount: 375, whole: true, invoice_id: inv, item: -1500 })),
      { amount: 750, whole: true, invoice_id: opened!.id, item: -750 },
    ]);
    expect(await pauses(e)).toEqual([{ resolution: 'reduce', resolution_note: null, ended: true }]);
  });

  it('不減：帳單不動，每堂一列金額 0', async () => {
    const { e } = await setup();
    const inv = await bill(e, fx.p1, { paid: 1000 });
    await suspend(e);
    await second(e);
    const [p2] = await billsIn(e, fx.p2);
    const plan = await preview(e);
    // 繳了 1,000：減完還有 500 要繳，不問退費
    expect(plan.invoices[0].options.map((o: any) => o.value)).toEqual(['reduce', 'no_reduce']);
    expect(
      (
        await resume(e, [
          [inv, 'no_reduce', 0],
          [p2!.id, 'refund', 750],
        ])
      ).status,
    ).toBe(200);
    expect(await total(inv)).toBe(3000);
    expect(await waivers(e)).toEqual([
      ...MISSED.map(() => ({ amount: 0, whole: false, invoice_id: inv, item: null })),
      { amount: 750, whole: true, invoice_id: p2!.id, item: -750 },
    ]);
    // 兩張各選各的：有退就記 refund
    expect(await pauses(e)).toMatchObject([{ resolution: 'refund' }]);
  });

  describe('繳了 2,000：減到 1,500 會多繳 500，要選退不退', () => {
    const paid2000 = async () => {
      const { e, ...rest } = await setup();
      const inv = await bill(e, fx.p1, { paid: 2000 });
      const p2 = await second(e);
      // 昨天那堂不在這組測試裡：當作來過
      await present(rest.second[0]!, rest.student);
      await suspend(e);
      return { e, inv, p2, ...rest };
    };

    it('退：帳單 1,500、可退 500', async () => {
      const { e, inv } = await paid2000();
      expect((await preview(e)).invoices).toMatchObject([
        {
          options: [
            { value: 'refund', waived: 1500, newTotal: 1500, refundable: 500 },
            { value: 'no_refund', waived: 1000, newTotal: 2000, refundable: 0 },
          ],
        },
      ]);
      expect(await resume(e, [[inv, 'refund', 1500]])).toMatchObject({
        status: 200,
        body: { data: { refundable: 500 } },
      });
      expect(await total(inv)).toBe(1500);
      expect(await pauses(e)).toMatchObject([{ resolution: 'refund' }]);
    });

    it('不退：沒寫原因 400、什麼都不寫；寫了帳單停在 2,000，記 375、375、250、0', async () => {
      const { e, inv } = await paid2000();
      expect(await resume(e, [[inv, 'no_refund', 1000]])).toMatchObject({
        status: 400,
        body: { code: 'NOTE_REQUIRED' },
      });
      expect(await statusOf(e)).toBe('suspended');
      expect(await waivers(e)).toEqual([]);

      expect((await resume(e, [[inv, 'no_refund', 1000]], 0, '家長同意')).status).toBe(200);
      expect(await total(inv)).toBe(2000);
      expect(await waivers(e)).toEqual([
        { amount: 375, whole: true, invoice_id: inv, item: -1000 },
        { amount: 375, whole: true, invoice_id: inv, item: -1000 },
        { amount: 250, whole: false, invoice_id: inv, item: -1000 },
        { amount: 0, whole: false, invoice_id: inv, item: null },
      ]);
      expect(await pauses(e)).toEqual([
        { resolution: 'no_refund', resolution_note: '家長同意', ended: true },
      ]);
    });

    it('金額跟現在算的不同、少選一張、補開金額不同 → 409，什麼都不寫', async () => {
      const { e, inv } = await paid2000();
      for (const res of [
        await resume(e, [[inv, 'refund', 1400]]),
        await resume(e, [[inv, 'reduce', 1500]]),
        await resume(e, []),
        await resume(e, [[inv, 'refund', 1500]], 750),
      ]) {
        expect(res).toMatchObject({ status: 409, body: { code: 'RESUME_CHANGED' } });
      }
      expect(await statusOf(e)).toBe('suspended');
      expect(await total(inv)).toBe(3000);
    });

    it('兩個人同時恢復：一個成功、只減一次', async () => {
      const { e, inv } = await paid2000();
      const both = await Promise.all([1, 2].map(() => resume(e, [[inv, 'refund', 1500]])));
      expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
      expect(await total(inv)).toBe(1500);
      expect(await amounts(e)).toEqual([375, 375, 375, 375]);
    });

    it('折扣後的學費算每堂：3,000 折 600 ＝ 一堂 300', async () => {
      const { e, second: later, student } = await setup();
      const inv = await bill(e, fx.p1, { discount: 600 });
      await second(e);
      await present(later[0]!, student);
      await suspend(e);
      expect((await preview(e)).invoices[0].sessions.map((s: any) => s.amount)).toEqual([
        300, 300, 300, 300,
      ]);
      expect((await resume(e, [[inv, 'reduce', 1200]])).status).toBe(200);
      expect(await total(inv)).toBe(1200);
    });

    it('減完會變負數：選項是空的，恢復回 409 請先到帳單調整', async () => {
      const { e, inv } = await paid2000();
      // 之後的退費已經把帳單減到 1,000
      await q(
        `with a as (insert into refund_actions (org_id, invoice_id, enrollment_id, reason, amount)
                    values ($1, $2, $3, 'mistake', 2000) returning id)
         insert into invoice_items (invoice_id, type, enrollment_id, amount, refund_action_id)
         select $2, 'adjustment', $3, -2000, id from a`,
        [ctx.orgId, inv, e],
      );
      expect((await preview(e)).invoices).toMatchObject([{ total: 1000, options: [] }]);
      expect(await resume(e, [])).toMatchObject({
        status: 409,
        body: { code: 'RESUME_TOO_MUCH' },
      });
      await q('delete from refund_actions where org_id = $1', [ctx.orgId]);
    });
  });

  it('哪些堂算錯過：來過的、問過的、恢復後才補課的不列；停課沒補的要列', async () => {
    const { e, klass, first, second: later, student } = await setup();
    const inv = await bill(e, fx.p1);
    await second(e);
    await present(later[0]!, student);
    await suspend(e);
    const [came, off, moved, asked] = first.slice(4) as [string, string, string, string];
    await present(came, student);
    for (const id of [off, moved]) {
      await q("update sessions set status = 'cancelled' where id = $1", [id]);
      await q(
        `insert into schedule_changes (org_id, session_id, change_type, operation_source)
         values ($1, $2, 'cancellation', 'single')`,
        [ctx.orgId, id],
      );
    }
    await session(klass, d(3), 'scheduled', moved);
    // 停權前就停掉、停權中才補的那堂：看補課那天，他沒來
    await q("update sessions set status = 'cancelled' where id = $1", [first[3]]);
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source)
       values ($1, $2, 'cancellation', 'single')`,
      [ctx.orgId, first[3]],
    );
    await q(
      'delete from attendance_records where event_id = (select event_id from sessions where id = $1)',
      [first[3]],
    );
    await session(klass, d(-9), 'scheduled', first[3]);
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole, invoice_id)
       values ($1, $2, $3, 'class_cancel', 0, false, $4)`,
      [ctx.orgId, e, asked, inv],
    );
    expect((await preview(e)).invoices[0].sessions).toEqual([
      { date: MISSED[1], amount: 375 },
      { date: d(-9), amount: 375 },
    ]);
  });

  it('兩段都還沒決定：一次列出、一次寫完；決定過的那段之後不再列', async () => {
    const { e, first, second: later, student } = await setup();
    const inv = await bill(e, fx.p1);
    await second(e);
    await present(later[0]!, student);
    await present(first[6]!, student); // 停權中還是來了
    await suspend(e, 26); // 錯過 -24
    await q("update enrollments set status = 'active', status_changed_at = $2 where id = $1", [
      e,
      d(-22),
    ]);
    await suspend(e, 18); // -20 在班上；-16 有來；錯過 -12
    expect((await preview(e)).invoices[0].sessions.map((s: any) => s.date)).toEqual([
      MISSED[0],
      MISSED[3],
    ]);
    expect((await resume(e, [[inv, 'reduce', 750]])).status).toBe(200);
    expect(await pauses(e)).toMatchObject([{ resolution: 'reduce' }, { resolution: 'reduce' }]);
    // 決定完才把那堂更正成沒來：那段已經決定過，不再問
    await q(
      'delete from attendance_records where event_id = (select event_id from sessions where id = $1)',
      [first[6]],
    );
    await suspend(e, 0);
    expect((await preview(e)).invoices).toEqual([]);
    expect((await resume(e)).status).toBe(200);
    // 沒有錯過的課也要有決定，不留空
    expect((await pauses(e))[2]).toMatchObject({ resolution: 'no_reduce', ended: true });
    expect(await total(inv)).toBe(2250);
  });

  describe('停權期間漏開的帳單', () => {
    it('整期都停權：不開 0 元帳單、不收紀錄照寫；之後再跑那期整批開帳也不會開，改過學費也一樣', async () => {
      const { e, klass, second: later, student } = await setup();
      // 第一期 8 堂全部停權：沒上過
      await q('delete from attendance_records where student_id = $1', [student]);
      await second(e);
      await present(later[0]!, student);
      await suspend(e, 42);
      expect((await preview(e)).newInvoices).toEqual([]);
      expect((await resume(e)).status).toBe(200);
      expect(await billsIn(e, fx.p1)).toEqual([]);
      const rows = await waivers(e);
      expect(rows).toHaveLength(8);
      expect(rows.every((w) => w.amount === 375 && w.whole && w.invoice_id === null)).toBe(true);
      expect(await pauses(e)).toMatchObject([{ resolution: 'reduce' }]);

      await q('update enrollments set agreed_amount = 4000 where id = $1', [e]);
      // 只看這位學生：別的測試的報名先移開
      await q("update enrollments set status = 'suspended' where org_id = $1 and class_id <> $2", [
        ctx.orgId,
        klass,
      ]);
      const body = { billingPeriodId: fx.p1 };
      expect((await send('/api/billing-runs/preview', body)).body).toMatchObject({ students: 0 });
      expect((await send('/api/billing-runs', body)).body).toMatchObject({ invoicesCreated: 0 });
      expect(await billsIn(e, fx.p1)).toEqual([]);
    });

    it('恢復後那張作廢、沒重開：再跑整批開帳照扣，不收紀錄改指新單', async () => {
      const { e, second: later, student } = await setup();
      const inv = await bill(e, fx.p1);
      await second(e);
      await present(later[0]!, student);
      await suspend(e);
      expect((await resume(e, [[inv, 'reduce', 1500]])).status).toBe(200);
      const voided = await send(`/api/invoices/${inv}/void`, { reason: '開錯' });
      expect(voided.status, JSON.stringify(voided.body)).toBe(200);
      await send('/api/billing-runs', { billingPeriodId: fx.p1 });
      const [again] = await billsIn(e, fx.p1);
      expect(again!.total).toBe(1500);
      expect((await waivers(e)).map((w) => [w.amount, w.invoice_id])).toEqual(
        MISSED.map(() => [375, again!.id]),
      );
    });

    it('收班降掉、帳單作廢過的堂：上過的照收，停權錯過的照減；畫面跟開出來同一個數字', async () => {
      const { e, first, second: later, student } = await setup();
      await second(e);
      await present(later[0]!, student);
      // 第 1 堂上過、第 5 堂停權錯過，都留著收班的不收、沒有帳單
      for (const id of [first[0]!, first[4]!]) {
        await q(
          `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole)
           values ($1, $2, $3, 'class_end', 375, true)`,
          [ctx.orgId, e, id],
        );
      }
      await suspend(e);
      expect((await preview(e)).newInvoices).toEqual([{ title: '第一期學費', amount: 1500 }]);
      expect((await resume(e, [], 1500)).status).toBe(200);
      const [opened] = await billsIn(e, fx.p1);
      expect(opened!.total).toBe(1500);
      expect(await amounts(e)).toEqual([375, 375, 375, 375]);
      expect(
        await q(
          "select amount, invoice_id from session_waivers where enrollment_id = $1 and source = 'class_end'",
          [e],
        ),
      ).toEqual([{ amount: 0, invoice_id: opened!.id }]);
    });

    it('收班的不收已經改成照收（0）、之後又停權錯過那堂：照樣問、減得到', async () => {
      const { e, first, second: later, student } = await setup();
      const inv = await bill(e, fx.p1);
      await second(e);
      await present(later[0]!, student);
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole, invoice_id)
         values ($1, $2, $3, 'class_end', 0, false, $4)`,
        [ctx.orgId, e, first[4]!, inv],
      );
      await suspend(e);
      expect((await resume(e, [[inv, 'reduce', 1500]])).status).toBe(200);
      expect(await total(inv)).toBe(1500);
      expect(await amounts(e)).toEqual([375, 375, 375, 375]);
    });

    it('按天計價、期中加入的補開：每堂＝折算後的學費 ÷ 他要付的堂', async () => {
      const { e } = await setup();
      await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
      try {
        // 第一期 40 天，-22 才加入：剩 20 天＝1,500；要付 4 堂（-20、-16、-12 加上沒課的不算）
        await q('update enrollments set effective_from = $2 where id = $1', [e, d(-22)]);
        await second(e);
        await suspend(e, 14); // 錯過 -12，還有第二期的 -1
        const plan = await preview(e);
        expect(plan.newInvoices).toEqual([{ title: '第一期學費', amount: 1000 }]);
      } finally {
        await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
      }
    });

    it('下一期：同班有人開過才一起補開；沒人開過就留給整批開帳', async () => {
      const { e, klass } = await setup();
      for (const n of [35, 45]) await session(klass, d(n));
      await bill(e, fx.p1, { paid: 3000 });
      await suspend(e, 10);
      expect((await preview(e)).newInvoices).toEqual([{ title: '第二期學費', amount: 2250 }]);
      const mate = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
         values ($1, $2, $3, 'active', 'period', $4, $5)`,
        [
          ctx.orgId,
          klass,
          await one("insert into students (org_id, name, grade) values ($1, '同學', 'J2')", [
            ctx.orgId,
          ]),
          fx.template,
          d(-42),
        ],
      );
      await bill(mate, fx.p3);
      expect((await preview(e)).newInvoices).toEqual([
        { title: '第二期學費', amount: 2250 },
        { title: '第三期學費', amount: 3000 },
      ]);
      expect((await resume(e, [], 5250)).status).toBe(200);
      expect((await billsIn(e, fx.p2)).map((i) => i.total)).toEqual([2250]);
      expect((await billsIn(e, fx.p3)).map((i) => i.total)).toEqual([3000]);
    });

    it('跟整批開帳同時跑：那期只有一張', async () => {
      const { e } = await setup();
      await bill(e, fx.p1, { paid: 3000 });
      await suspend(e, 10);
      const [back] = await Promise.all([
        resume(e, [], 2250),
        send('/api/billing-runs', { billingPeriodId: fx.p2 }),
      ]);
      expect(back.status).toBe(200);
      await send('/api/billing-runs', { billingPeriodId: fx.p2 });
      expect((await billsIn(e, fx.p2)).map((i) => i.total)).toEqual([2250]);
    });

    it('續課還在處理：這期先不開，不收紀錄照寫，之後整批開帳扣得到', async () => {
      const { e, student } = await setup();
      await bill(e, fx.p1, { paid: 3000 });
      await suspend(e, 10);
      const request = await one(
        `insert into renewal_requests (org_id, student_id, enrollment_id, kind, detail, requested_by)
         values ($1, $2, $3, 'stop', '契約', $4)`,
        [ctx.orgId, student, e, ctx.userId],
      );
      expect((await preview(e)).newInvoices).toEqual([]);
      expect((await resume(e)).status).toBe(200);
      expect(await billsIn(e, fx.p2)).toEqual([]);
      expect(await waivers(e)).toMatchObject([{ amount: 750, invoice_id: null }]);
      await q('delete from renewal_requests where id = $1', [request]);
      await send('/api/billing-runs', { billingPeriodId: fx.p2 });
      expect((await billsIn(e, fx.p2)).map((i) => i.total)).toEqual([2250]);
    });
  });

  it('堂數制：不問錢、寫剩幾堂，決定記 no_reduce', async () => {
    const { e } = await setup({ mode: 'session_pack' });
    await q(
      // 10 堂退掉 1 堂；另一包已經收掉
      `insert into session_packs (org_id, enrollment_id, purchased_count, released_count, purchased_at, closed_on)
       values ($1, $2, 10, 1, $3, null), ($1, $2, 7, 0, $3, $4)`,
      [ctx.orgId, e, d(-42), d(-30)],
    );
    await suspend(e);
    // 上過 4 堂；停權那幾堂不扣
    expect(await preview(e)).toMatchObject({ invoices: [], newInvoices: [], packRemaining: 5 });
    expect((await resume(e)).status).toBe(200);
    expect(await pauses(e)).toMatchObject([{ resolution: 'no_reduce' }]);
    expect(await waivers(e)).toEqual([]);
  });

  it('權限與範圍：沒有財務管理 403、別的分校 404、不是停權 400；改狀態的入口不能恢復', async () => {
    const { e } = await setup();
    const inv = await bill(e, fx.p1, { paid: 3000 });
    await second(e);
    expect(await resume(e)).toMatchObject({ status: 400, body: { code: 'NOT_SUSPENDED' } });
    await suspend(e);
    ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_finance');
    expect((await send(`/api/enrollments/${e}/resume/preview`)).status).toBe(403);
    expect((await resume(e)).status).toBe(403);
    ctx.permissions = PERMISSIONS;
    ctx.scope = [fx.other];
    expect((await send(`/api/enrollments/${e}/resume/preview`)).status).toBe(404);
    expect((await resume(e)).status).toBe(404);
    ctx.scope = null;
    const patch = await send(`/api/enrollments/${e}/status`, { status: 'active' }, 'PATCH');
    expect(patch.status).toBe(400);
    expect(await statusOf(e)).toBe('suspended');
    expect(await total(inv)).toBe(3000);
  });

  it('停權的人繳了錢仍是停權', async () => {
    const { e } = await setup();
    const inv = await bill(e, fx.p1);
    await suspend(e);
    const paid = await send(`/api/invoices/${inv}/payments`, {
      kind: 'payment',
      amount: 3000,
      method: 'cash',
      paidAt: day,
    });
    expect(paid.status).toBe(201);
    expect(await statusOf(e)).toBe('suspended');
  });
});
