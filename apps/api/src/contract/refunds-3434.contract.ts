import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { withTx } from '../lib/pg-tx';
import { rechargeSessionsInTx, revokeRefundInTx } from '../lib/refund-revoke';
import { refundProof } from '../lib/refund-proof';
import { commitRefundInTx, planRefund, refundOptions, type RefundRequest } from '../lib/refunds';
import { cancelWaiversOnVoid, splitAmount } from '../lib/session-waivers';
import { previewVoid, voidInvoice } from '../lib/void-invoice';
import { planSettlement } from '../lib/withdraw-settlement';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * #3434 R22：退費先問原因、少收多少由財務填（擁有者 12-27），系統只做減法；共用「不收」紀錄。
 * 對真的 Postgres 跑。月費 3,000、11 月 8 堂；「現在」是 11/30（課都上過了）。
 * 自己建 org、測完刪掉（只借一個既有 ba_user 當記錄人：c2 不寫 ba_*）。
 */

const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB ? describe : describe.skip;
const pool = DB ? new Pool({ connectionString: DB }) : null;

const TODAY = '2026-11-30';
const NOW = new Date('2026-11-30T12:00:00+08:00');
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

run('退費先問原因、共用「不收」紀錄（#3434）', () => {
  const ctx = { orgId: '', userId: '', campus: '', course: '', klass: '', student: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;

  /** 一筆月繳報名、一張 11 月學費帳單、8 堂；`present` 前幾堂出席，`absent` 那幾堂缺席 */
  async function setup(
    opts: {
      paid?: number;
      present?: number;
      absent?: number[];
      extra?: Array<[string, number, string]>;
      /** 作廢重開只出現在待繳費的報名（`pending_payment`） */
      status?: string;
      fee?: number;
      effectiveTo?: string;
    } = {},
  ) {
    const {
      paid = 3000,
      present = 2,
      absent = [],
      extra = [],
      status = 'active',
      fee = 3000,
    } = opts;
    const enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, effective_to)
       values ($1, $2, $3, $4, 'monthly', $5, '2026-11-01', $6)`,
      [ctx.orgId, ctx.klass, ctx.student, status, fee, opts.effectiveTo ?? null],
    );
    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, '2026-11-01', '2026-11-10', $3)`,
      [ctx.orgId, ctx.student, ctx.userId],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, period_month)
       values ($1, 'tuition', $3, $2, '2026-11-01')`,
      [invoice, enrollment, fee],
    );
    for (const [type, amount, note] of extra) {
      await q(
        `insert into invoice_items (invoice_id, type, amount, note) values ($1, $2::invoice_item_type, $3, $4)`,
        [invoice, type, amount, note],
      );
    }
    const sessions = await makeSessions(present, absent);
    if (paid > 0) await pay(invoice, paid);
    return { enrollment, invoice, sessions };
  }
  /** 11 月 8 堂課；前 `present` 堂出席、`absent` 那幾堂缺席 */
  async function makeSessions(present: number, absent: number[] = []) {
    const sessions: string[] = [];
    for (const [i, date] of NOV.entries()) {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '10:00', '11:00', $3)`,
        [ctx.orgId, date, ctx.campus],
      );
      sessions.push(
        await one(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
           values ($1, $2, $3, '10:00', '11:00', 'scheduled', 'unassigned', $4)`,
          [ctx.orgId, ctx.klass, date, event],
        ),
      );
      const status = absent.includes(i) ? 'absent' : i < present ? 'present' : null;
      if (status) {
        await q(
          `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
           values ($1, $2, $3, $4, 'admin')`,
          [ctx.orgId, event, ctx.student, status],
        );
      }
    }
    return sessions;
  }
  /** 堂數制：一筆報名、一張帳單上買 `packs`（[堂數, 金額]，依序買），折扣 `discount`（負數） */
  async function setupPack(opts: {
    packs: Array<[number, number]>;
    discount?: number;
    paid: number;
    present: number;
    status?: string;
  }) {
    const enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
       values ($1, $2, $3, $4, 'session_pack', '2026-11-01')`,
      [ctx.orgId, ctx.klass, ctx.student, opts.status ?? 'active'],
    );
    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, '2026-11-01', '2026-11-10', $3)`,
      [ctx.orgId, ctx.student, ctx.userId],
    );
    const packs: string[] = [];
    for (const [i, [count, amount]] of opts.packs.entries()) {
      const item = await one(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id) values ($1, 'session_pack', $2, $3)`,
        [invoice, amount, enrollment],
      );
      packs.push(
        await one(
          `insert into session_packs (org_id, enrollment_id, purchased_count, invoice_item_id, purchased_at)
           values ($1, $2, $3, $4, $5::timestamptz)`,
          [ctx.orgId, enrollment, count, item, `2026-11-01T0${i}:00:00+08:00`],
        ),
      );
    }
    if (opts.discount) {
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id, note) values ($1, 'adjustment', $2, $3, '早鳥')`,
        [invoice, opts.discount, enrollment],
      );
    }
    await makeSessions(opts.present);
    if (opts.paid > 0) await pay(invoice, opts.paid);
    return { enrollment, invoice, packs };
  }
  const released = async (packs: string[]) =>
    (
      await q<{ id: string; released_count: number }>(
        'select id, released_count from session_packs where id = any($1::uuid[])',
        [packs],
      )
    )
      .sort((a, b) => packs.indexOf(a.id) - packs.indexOf(b.id))
      .map((p) => p.released_count);
  const pay = (invoice: string, amount: number) =>
    q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'payment', $3, '2026-11-01', 'cash', $4)`,
      [ctx.orgId, invoice, amount, ctx.userId],
    );
  const state = async (invoice: string) =>
    (
      await q<{ total: number; net: number }>(
        `select (select coalesce(sum(amount), 0)::int from invoice_items where invoice_id = $1) as total,
                (select coalesce(sum(case when kind = 'refund' then -amount else amount end), 0)::int
                   from payment_records where invoice_id = $1) as net`,
        [invoice],
      )
    )[0]!;
  const waivers = (enrollment: string) =>
    q<{ amount: number; source: string }>(
      `select w.amount, w.source::text as source from session_waivers w
         left join sessions s on s.id = w.session_id
        where w.enrollment_id = $1 order by s.session_date`,
      [enrollment],
    );
  /** 送出前先試算，帶畫面上的金額（同前端）；`expected` 給了就用它（測 stale） */
  const refund = async (
    invoice: string,
    request: RefundRequest,
    expected?: { total: number; netPaid: number },
  ) => {
    const preview = expected ?? (await plan(invoice, request));
    if (typeof preview === 'string') return { status: 'error' as const, error: preview };
    return withTx(pool!, (db) =>
      commitRefundInTx(db, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: invoice,
        request,
        method: 'cash',
        paidAt: TODAY,
        note: '契約',
        today: TODAY,
        now: NOW,
        expected: { total: preview.total, netPaid: preview.netPaid },
      }),
    );
  };
  const actionId = (r: Awaited<ReturnType<typeof refund>>) => {
    if (r.status !== 'done') throw new Error(r.error);
    return r.actionId;
  };
  const revoke = (invoice: string, action: string, moneyReturned = false, today = TODAY) =>
    withTx(pool!, (db) =>
      revokeRefundInTx(db, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: invoice,
        actionId: action,
        moneyReturned,
        note: '選錯了',
        today,
      }),
    );
  const recharge = (invoice: string, enrollment: string, sessionIds: string[]) =>
    withTx(pool!, (db) =>
      rechargeSessionsInTx(db, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: invoice,
        enrollmentId: enrollment,
        sessionIds,
        note: '其實要收',
      }),
    );
  const plan = (invoice: string, request: RefundRequest, today = TODAY, now = NOW) =>
    planRefund(pool!, { orgId: ctx.orgId, invoiceId: invoice, request, today, now });
  const options = (invoice: string, enrollmentId: string | null = null) =>
    refundOptions(pool!, {
      orgId: ctx.orgId,
      invoiceId: invoice,
      enrollmentId,
      today: TODAY,
      now: NOW,
    });
  const reopen = async (invoiceId: string, amounts: Record<string, number> = {}) => {
    const out = await voidInvoice(pool!, {
      orgId: ctx.orgId,
      userId: ctx.userId,
      invoiceId,
      reason: '重開',
      today: TODAY,
      choice: { kind: 'reopen', amounts },
    });
    if (out.status !== 'done') throw new Error(JSON.stringify(out));
    if (!('reopened' in out) || !out.reopened) throw new Error('沒重開');
    return out.reopened;
  };
  const itemOf = async (invoice: string, type: string) =>
    (
      await q<{ id: string }>(
        `select id from invoice_items where invoice_id = $1 and type = $2::invoice_item_type`,
        [invoice, type],
      )
    )[0]!.id;

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('c3434 退費先問原因')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    ctx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    ctx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, ctx.campus, subject],
    );
    ctx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二數學')",
      [ctx.orgId, ctx.campus, ctx.course],
    );
    ctx.student = await one(
      "insert into students (org_id, name, grade) values ($1, '小明', 'J2')",
      [ctx.orgId],
    );
  }, 60_000);

  /** 作廢單的明細有觸發器擋刪，清場用 replica 關掉觸發器（同 record-payments-batch.contract） */
  const clear = async () => {
    const client = await pool!.connect();
    try {
      await client.query('begin');
      await client.query("set local session_replication_role = 'replica'");
      for (const sql of [
        'delete from session_waivers where org_id = $1',
        'delete from payment_reports where org_id = $1',
        'delete from enrollment_requests where org_id = $1',
        'delete from refund_actions where org_id = $1',
        'delete from meal_records where org_id = $1',
        'delete from payment_records where org_id = $1',
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        'delete from invoices where org_id = $1',
        'delete from session_packs where org_id = $1',
        'delete from attendance_records where org_id = $1',
        'delete from sessions where org_id = $1',
        'delete from events where org_id = $1',
        'delete from enrollments where org_id = $1',
      ]) {
        await client.query(sql, [ctx.orgId]);
      }
      await client.query('commit');
    } finally {
      client.release();
    }
  };
  beforeEach(clear);
  afterAll(async () => {
    if (ctx.orgId) {
      await clear();
      for (const t of ['audit_logs', 'students', 'classes', 'courses', 'subjects', 'campuses']) {
        await q(`delete from ${t} where org_id = $1`, [ctx.orgId]);
      }
      await q('delete from organizations where id = $1', [ctx.orgId]);
    }
    await pool!.end();
  });

  const voidPlain = (invoiceId: string) =>
    voidInvoice(pool!, {
      orgId: ctx.orgId,
      userId: ctx.userId,
      invoiceId,
      reason: '開錯了',
      today: TODAY,
      choice: null,
    });
  const settle = async (enrollmentId: string, lastDay: string) => {
    const quote = await planSettlement(pool!, {
      orgId: ctx.orgId,
      enrollmentId,
      today: TODAY,
      now: '12:00',
      lastDay,
    });
    if (!quote.ok) throw new Error(JSON.stringify(quote));
    return quote.plan;
  };

  it('只退多繳的：不問原因，退多繳的全部；退完仍繳清', async () => {
    const fx = await setup({ paid: 4300, extra: [['misc', 800, '講義']] });
    // 有多繳時教材、少收都不能選：先退多繳的
    expect(
      await plan(fx.invoice, {
        reason: 'item',
        itemId: await itemOf(fx.invoice, 'misc'),
        amount: 800,
      }),
    ).toBe('overpaid-only');
    expect(await plan(fx.invoice, { reason: 'sessions', amount: 375 })).toBe('overpaid-only');
    expect(await plan(fx.invoice, { reason: 'overpaid' })).toMatchObject({
      refund: 500,
      lowerBy: 0,
    });
    actionId(await refund(fx.invoice, { reason: 'overpaid' }));
    expect(await state(fx.invoice)).toEqual({ total: 3800, net: 3800 });
  });

  it('少收由財務填：勾 2 堂填 700＝帳單減 700、退 700，平均記到勾的堂；出席的也能勾；不勾也能填', async () => {
    const fx = await setup({ present: 2, absent: [2] });
    const r = await refund(fx.invoice, {
      reason: 'sessions',
      amount: 700,
      sessionIds: [fx.sessions[0]!, fx.sessions[2]!],
    });
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 700, refund: 700 } });
    expect(await state(fx.invoice)).toEqual({ total: 2300, net: 2300 });
    expect(await waivers(fx.enrollment)).toEqual([
      { amount: 350, source: 'refund' },
      { amount: 350, source: 'refund' },
    ]);
    // 一筆負明細＝填的金額，不收列都指它
    const items = await q<{ id: string; amount: number; waiver_role: string }>(
      `select id, amount::int as amount, waiver_role::text as waiver_role from invoice_items
        where invoice_id = $1 and waiver_role is not null`,
      [fx.invoice],
    );
    expect(items.map((i) => [i.amount, i.waiver_role])).toEqual([[-700, 'waive']]);
    expect(
      await q('select distinct adjustment_item_id from session_waivers where enrollment_id = $1', [
        fx.enrollment,
      ]),
    ).toEqual([{ adjustment_item_id: items[0]!.id }]);
    // 勾過的不能再勾
    expect(
      await plan(fx.invoice, { reason: 'sessions', amount: 100, sessionIds: [fx.sessions[2]!] }),
    ).toBe('session-not-pickable');
    // 不勾堂也能填：只寫負明細、不寫不收列
    const plain = await refund(fx.invoice, { reason: 'sessions', amount: 500 });
    expect(plain).toMatchObject({ status: 'done', plan: { lowerBy: 500, refund: 500 } });
    expect(await state(fx.invoice)).toEqual({ total: 1800, net: 1800 });
    expect(await waivers(fx.enrollment)).toHaveLength(2);
  });

  it('金額要大於 0 的整數，不超過這班在這張帳單剩下的學費（算進這班的折扣、之前少收的）', async () => {
    const fx = await setup({ present: 0, paid: 0 });
    for (const amount of [undefined, 0, -100, 1.5]) {
      expect(await plan(fx.invoice, { reason: 'sessions', amount })).toBe('amount-required');
    }
    expect(await plan(fx.invoice, { reason: 'sessions', amount: 3001 })).toBe('amount-exceeds');
    actionId(await refund(fx.invoice, { reason: 'sessions', amount: 2000 }));
    expect((await options(fx.invoice))!.feeLeft).toBe(1000);
    expect(await plan(fx.invoice, { reason: 'sessions', amount: 1001 })).toBe('amount-exceeds');
    // 這張只有這班：沒指名班的折扣也算這班的
    await q(
      `insert into invoice_items (invoice_id, type, amount, note) values ($1, 'adjustment', -500, '早鳥')`,
      [fx.invoice],
    );
    expect((await options(fx.invoice))!.feeLeft).toBe(500);
    expect(await plan(fx.invoice, { reason: 'sessions', amount: 501 })).toBe('amount-exceeds');
    expect(await plan(fx.invoice, { reason: 'sessions', amount: 500 })).toMatchObject({
      lowerBy: 500,
    });
  });

  it('退錢＝已繳 −（應收 − 少收）：3,000 只繳 1,000、填少收 3,000 → 退 1,000；沒繳過的只減帳單、退 0', async () => {
    const fx = await setup({ paid: 1000, present: 0 });
    const r = await refund(fx.invoice, { reason: 'sessions', amount: 3000 });
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 3000, refund: 1000 } });
    expect(await state(fx.invoice)).toEqual({ total: 0, net: 0 });

    await clear();
    const fy = await setup({ paid: 0 });
    expect(await refund(fy.invoice, { reason: 'sessions', amount: 375 })).toMatchObject({
      status: 'done',
      plan: { lowerBy: 375, refund: 0 },
    });
    expect(await state(fy.invoice)).toEqual({ total: 2625, net: 0 });
    expect(await q('select 1 from payment_records where invoice_id = $1', [fy.invoice])).toEqual(
      [],
    );
  });

  it('上過的課也能全退（擁有者 12-27 甲：不加上限）；畫面只列上過幾堂', async () => {
    const fx = await setup({ present: 8 });
    const o = (await options(fx.invoice))!;
    expect(o.sessions.filter((s) => s.state === 'attended')).toHaveLength(8);
    expect(o.sessions.every((s) => s.pickable)).toBe(true);
    expect(await refund(fx.invoice, { reason: 'sessions', amount: 3000 })).toMatchObject({
      status: 'done',
      plan: { lowerBy: 3000, refund: 3000 },
    });
  });

  it('總額平均分到勾的堂：除不盡的零頭放最後一堂，加總等於填的', async () => {
    expect(splitAmount(1000, [1, 1, 1])).toEqual([333, 333, 334]);
    expect(splitAmount(1000, [5, 2])).toEqual([714, 286]);
    const fx = await setup({ present: 0, paid: 0 });
    actionId(
      await refund(fx.invoice, {
        reason: 'sessions',
        amount: 1000,
        sessionIds: fx.sessions.slice(5),
      }),
    );
    expect((await waivers(fx.enrollment)).map((w) => w.amount)).toEqual([333, 333, 334]);
  });

  it('沒排課、手動開的帳單（學費沒寫哪一期）也能填：不給勾，金額照填', async () => {
    const fx = await setup({ present: 0, paid: 0 });
    await q(
      `update invoice_items set period_month = null where invoice_id = $1 and type = 'tuition'`,
      [fx.invoice],
    );
    const o = (await options(fx.invoice))!;
    expect(o).toMatchObject({ sessionsError: 'no-period', sessions: [], feeLeft: 3000 });
    expect(
      await plan(fx.invoice, { reason: 'sessions', amount: 500, sessionIds: [fx.sessions[7]!] }),
    ).toBe('session-not-pickable');
    expect(await refund(fx.invoice, { reason: 'sessions', amount: 500 })).toMatchObject({
      status: 'done',
      plan: { lowerBy: 500 },
    });
  });

  it('已退班的也能用同一格再退：清單照列、可勾', async () => {
    const fx = await setup({ present: 4 });
    await q("update enrollments set status = 'withdrawal', status_changed_at = $2 where id = $1", [
      fx.enrollment,
      TODAY,
    ]);
    const o = (await options(fx.invoice))!;
    expect(o.ended).toBe('withdrawn');
    expect(o.sessions).toHaveLength(8);
    expect(
      await refund(fx.invoice, {
        reason: 'sessions',
        amount: 1500,
        sessionIds: fx.sessions.slice(4),
      }),
    ).toMatchObject({ status: 'done', plan: { lowerBy: 1500, refund: 1500 } });
  });

  it('撤回：錢沒給家長＝退費一起沖掉；不是最近那筆、之後收過錢都不能撤', async () => {
    const fx = await setup();
    const first = actionId(
      await refund(fx.invoice, { reason: 'sessions', amount: 375, sessionIds: [fx.sessions[6]!] }),
    );
    const second = actionId(
      await refund(fx.invoice, { reason: 'sessions', amount: 375, sessionIds: [fx.sessions[7]!] }),
    );
    expect(await revoke(fx.invoice, first)).toEqual({ status: 'blocked', block: 'not-latest' });
    expect(await revoke(fx.invoice, second)).toMatchObject({ status: 'done' });
    expect(await state(fx.invoice)).toEqual({ total: 2625, net: 2625 });
    expect(await waivers(fx.enrollment)).toHaveLength(1);
    await pay(fx.invoice, 100);
    expect(await revoke(fx.invoice, first)).toEqual({ status: 'blocked', block: 'paid-since' });
  });

  it('撤回時錢已經給家長：退費留著，帳單回升、家長要再繳；沒勾堂的也能撤', async () => {
    const fx = await setup();
    const a = actionId(await refund(fx.invoice, { reason: 'sessions', amount: 375 }));
    expect(await revoke(fx.invoice, a, true)).toMatchObject({ status: 'done' });
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 2625 });
  });

  it('少收 1,500 記 4 堂 → 補收 1 堂：帳單 1,875；之後撤回被擋；作廢重開照抄仍是 1,875', async () => {
    const fx = await setup({ paid: 0, status: 'pending_payment' });
    const a = actionId(
      await refund(fx.invoice, {
        reason: 'sessions',
        amount: 1500,
        sessionIds: fx.sessions.slice(4),
      }),
    );
    expect(await state(fx.invoice)).toEqual({ total: 1500, net: 0 });
    // 本來就欠（沒繳過）：補收不通知家長（#3519）
    expect(await recharge(fx.invoice, fx.enrollment, [fx.sessions[7]!])).toEqual({
      status: 'done',
      amount: 375,
      notifyItemId: null,
    });
    expect((await state(fx.invoice)).total).toBe(1875);
    expect(await revoke(fx.invoice, a)).toEqual({ status: 'blocked', block: 'recharged-since' });
    const next = await reopen(fx.invoice);
    expect((await state(next.id)).total).toBe(1875);
    // 補收的那堂金額 0 也帶過去，全部指到新單
    expect((await waivers(fx.enrollment)).map((w) => w.amount)).toEqual([375, 375, 375, 0]);
    expect(
      await q('select distinct invoice_id from session_waivers where enrollment_id = $1', [
        fx.enrollment,
      ]),
    ).toEqual([{ invoice_id: next.id }]);
  });

  it('作廢重開：學費沿用原金額、少收明細照抄不重算（含沒勾堂的那筆），不收列跟著搬到新明細', async () => {
    const fx = await setup({ paid: 0, present: 0, status: 'pending_payment' });
    actionId(
      await refund(fx.invoice, {
        reason: 'sessions',
        amount: 750,
        sessionIds: [fx.sessions[6]!, fx.sessions[7]!],
      }),
    );
    // 沒勾堂的那筆：沒有不收列，以前重開會不見、多收學生
    actionId(await refund(fx.invoice, { reason: 'sessions', amount: 400 }));
    // 0 元的停權列（問過照收）沒掛明細，也要跟著搬
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id)
       values ($1, $2, $3, 'suspension', 0, $4)`,
      [ctx.orgId, fx.enrollment, fx.sessions[0], fx.invoice],
    );
    expect((await state(fx.invoice)).total).toBe(1850);
    const next = await reopen(fx.invoice);
    const items = await q<{ type: string; amount: number; waiver_role: string | null }>(
      `select type::text as type, amount::int as amount, waiver_role::text as waiver_role
         from invoice_items where invoice_id = $1 order by amount desc`,
      [next.id],
    );
    expect(items).toEqual([
      { type: 'tuition', amount: 3000, waiver_role: null },
      { type: 'adjustment', amount: -400, waiver_role: 'waive' },
      { type: 'adjustment', amount: -750, waiver_role: 'waive' },
    ]);
    expect((await state(next.id)).total).toBe(1850);
    const moved = await q<{ amount: number; same: boolean }>(
      `select w.amount, ii.invoice_id = $2 and ii.amount = -750 as same from session_waivers w
         join invoice_items ii on ii.id = w.adjustment_item_id where w.enrollment_id = $1`,
      [fx.enrollment, next.id],
    );
    expect(moved).toEqual([
      { amount: 375, same: true },
      { amount: 375, same: true },
    ]);
    expect(
      await q(`select invoice_id from session_waivers where enrollment_id = $1 and amount = 0`, [
        fx.enrollment,
      ]),
    ).toEqual([{ invoice_id: next.id }]);
  });

  it('作廢重開：少收明細不能改金額；學費改到不夠減那班已經少收的要擋（合計沒變負也擋，逐班算）', async () => {
    const fx = await setup({
      paid: 0,
      present: 0,
      status: 'pending_payment',
      extra: [['misc', 800, '講義']],
    });
    actionId(await refund(fx.invoice, { reason: 'sessions', amount: 2000 }));
    const waive = (
      await q<{ id: string }>(
        `select id from invoice_items where invoice_id = $1 and waiver_role = 'waive'`,
        [fx.invoice],
      )
    )[0]!.id;
    const tuition = await itemOf(fx.invoice, 'tuition');
    const tryReopen = (amounts: Record<string, number>) =>
      voidInvoice(pool!, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: fx.invoice,
        reason: '重開',
        today: TODAY,
        choice: { kind: 'reopen', amounts },
      });
    expect(await tryReopen({ [waive]: -1000 })).toEqual({ status: 'bad-amounts' });
    expect(await tryReopen({ [tuition]: 1999 })).toEqual({ status: 'bad-amounts' });
    expect((await q('select voided_at from invoices where id = $1', [fx.invoice]))[0]).toEqual({
      voided_at: null,
    });
    // 學費剛好等於已經少收的：那班 0、講義照收
    const next = await reopen(fx.invoice, { [tuition]: 2000 });
    expect((await state(next.id)).total).toBe(800);
  });

  it('作廢不重開：少收一起取消（金額大於 0 的列刪掉），0 元的停權、停課列留著；預覽寫會取消多少', async () => {
    const fx = await setup({ paid: 0, present: 0 });
    actionId(
      await refund(fx.invoice, { reason: 'sessions', amount: 375, sessionIds: [fx.sessions[5]!] }),
    );
    for (const [i, source] of [
      [6, 'suspension'],
      [7, 'class_cancel'],
    ] as const) {
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id)
         values ($1, $2, $3, $4, 0, $5)`,
        [ctx.orgId, fx.enrollment, fx.sessions[i], source, fx.invoice],
      );
    }
    expect((await previewVoid(pool!, ctx.orgId, fx.invoice, TODAY)).waived).toBe(375);
    expect(await voidPlain(fx.invoice)).toMatchObject({ status: 'done', reopened: null });
    expect(
      await q(
        `select source::text as source, amount, invoice_id from session_waivers
          where enrollment_id = $1 order by source`,
        [fx.enrollment],
      ),
    ).toEqual([
      { source: 'class_cancel', amount: 0, invoice_id: fx.invoice },
      { source: 'suspension', amount: 0, invoice_id: fx.invoice },
    ]);
  });

  it('作廢預覽的少收扣掉補收回來的', async () => {
    const fx = await setup({ paid: 0, present: 0 });
    actionId(
      await refund(fx.invoice, {
        reason: 'sessions',
        amount: 750,
        sessionIds: [fx.sessions[6]!, fx.sessions[7]!],
      }),
    );
    await recharge(fx.invoice, fx.enrollment, [fx.sessions[7]!]);
    expect((await previewVoid(pool!, ctx.orgId, fx.invoice, TODAY)).waived).toBe(375);
  });

  it('退教材填金額（上限那一項）、退還沒吃的餐照單價（連訂餐取消）；撤回時還沒過的餐訂回', async () => {
    const fx = await setup({ paid: 3800, extra: [['misc', 800, '講義']] });
    const misc = await itemOf(fx.invoice, 'misc');
    expect(await plan(fx.invoice, { reason: 'item', itemId: misc })).toBe('amount-required');
    expect(await plan(fx.invoice, { reason: 'item', itemId: misc, amount: 801 })).toBe(
      'amount-exceeds',
    );
    const r = await refund(fx.invoice, { reason: 'item', itemId: misc, amount: 500 });
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 500, refund: 500 } });
    expect(await state(fx.invoice)).toEqual({ total: 3300, net: 3300 });
    // 同一項不能退第二次；選項也不再列它
    expect(await plan(fx.invoice, { reason: 'item', itemId: misc, amount: 300 })).toBe(
      'item-not-refundable',
    );
    const listed = async () => (await options(fx.invoice))!.items.map((i) => i.id);
    expect(await listed()).not.toContain(misc);
    // 撤回之後才又能退
    expect(await revoke(fx.invoice, actionId(r))).toMatchObject({ status: 'done' });
    expect(await listed()).toContain(misc);
    actionId(await refund(fx.invoice, { reason: 'item', itemId: misc, amount: 800 }));
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 3000 });

    // 餐費 3 餐：11/25 吃過了、11/30 是今天、12/2 還沒到 → 只退 12/2 那餐（今天的不退）
    const meal = await one(
      `insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 300)`,
      [fx.invoice],
    );
    for (const date of ['2026-11-25', TODAY, '2026-12-02']) {
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price, invoice_item_id)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, true, true, 100, $4)`,
        [ctx.orgId, ctx.student, date, meal],
      );
    }
    await pay(fx.invoice, 300);
    const mealRefund = () => refund(fx.invoice, { reason: 'item', itemId: meal });
    const m = actionId(await mealRefund());
    expect(await state(fx.invoice)).toEqual({ total: 3200, net: 3200 });
    const ordered = () =>
      q<{ date: string; ordered: boolean }>(
        `select meal_date::text as date, ordered from meal_records where student_id = $1 order by meal_date`,
        [ctx.student],
      );
    expect(await ordered()).toEqual([
      { date: '2026-11-25', ordered: true },
      { date: TODAY, ordered: true },
      { date: '2026-12-02', ordered: false },
    ]);
    expect(await revoke(fx.invoice, m)).toMatchObject({ status: 'done' });
    expect((await ordered()).map((r) => r.ordered)).toEqual([true, true, true]);
    expect(await state(fx.invoice)).toEqual({ total: 3300, net: 3300 });

    // 撤回時那餐已經過了：不訂回、也不收（退費沖掉後多繳的 100 留給「退多繳」）
    const late = actionId(await mealRefund());
    expect(await revoke(fx.invoice, late, false, '2026-12-03')).toMatchObject({ status: 'done' });
    expect((await ordered()).map((r) => r.ordered)).toEqual([true, true, false]);
    expect(await state(fx.invoice)).toEqual({ total: 3200, net: 3300 });
  });

  it('退掉的餐之後又訂回、開進別張：撤回不再收一次', async () => {
    const fx = await setup({ paid: 3200 });
    const meal = await one(
      `insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 200)`,
      [fx.invoice],
    );
    for (const date of ['2026-12-02', '2026-12-04']) {
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price, invoice_item_id)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, true, true, 100, $4)`,
        [ctx.orgId, ctx.student, date, meal],
      );
    }
    const m = actionId(await refund(fx.invoice, { reason: 'item', itemId: meal }));
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 3000 });
    const other = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, '2026-11-30', '2026-12-10', $3)`,
      [ctx.orgId, ctx.student, ctx.userId],
    );
    const otherMeal = await one(
      `insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 100)`,
      [other],
    );
    await q(
      `update meal_records set ordered = true, invoice_item_id = $2 where student_id = $1 and meal_date = '2026-12-02'`,
      [ctx.student, otherMeal],
    );
    expect(await revoke(fx.invoice, m)).toMatchObject({ status: 'done' });
    expect(await state(fx.invoice)).toEqual({ total: 3100, net: 3200 });
  });

  it('掛在這班的講義退過 800：上限不扣它（退教材的負明細不算這班學費），少收仍可填到 3,000', async () => {
    const fx = await setup({ paid: 3800, extra: [['misc', 800, '講義']] });
    const misc = await itemOf(fx.invoice, 'misc');
    await q(`update invoice_items set enrollment_id = $2 where id = $1`, [misc, fx.enrollment]);
    actionId(await refund(fx.invoice, { reason: 'item', itemId: misc, amount: 800 }));
    const base = { reason: 'sessions' as const, enrollmentId: fx.enrollment };
    expect((await options(fx.invoice, fx.enrollment))!.feeLeft).toBe(3000);
    expect(await plan(fx.invoice, { ...base, amount: 3001 })).toBe('amount-exceeds');
    expect(await plan(fx.invoice, { ...base, amount: 3000 })).toMatchObject({ lowerBy: 3000 });
  });

  it('退過 800 講義的人上到一半退班：少收上限還是這班的學費 3,000（退講義的負明細跟講義一樣不掛班）', async () => {
    const fx = await setup({ paid: 3800, present: 4, extra: [['misc', 800, '講義']] });
    const misc = await itemOf(fx.invoice, 'misc');
    actionId(await refund(fx.invoice, { reason: 'item', itemId: misc, amount: 800 }));
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 3000 });
    for (const lastDay of [NOV[3]!, NOV[6]!]) {
      expect((await settle(fx.enrollment, lastDay)).invoices.map((i) => i.maxWaive)).toEqual([
        3000,
      ]);
    }
  });

  it('少收 2,250 之後立刻退班：少收過的堂不再列，上限只剩 750（少收的明細算進這班的學費）', async () => {
    const fx = await setup({ present: 2 });
    actionId(
      await refund(fx.invoice, {
        reason: 'sessions',
        amount: 2250,
        sessionIds: fx.sessions.slice(2),
      }),
    );
    expect(await state(fx.invoice)).toEqual({ total: 750, net: 750 });
    const p = await settle(fx.enrollment, NOV[1]!);
    expect(p.invoices).toMatchObject([{ maxWaive: 750, laterSessions: 0 }]);
  });

  it('堂數制填兩格：退幾堂、退多少錢都要；超過剩下的堂數擋；收回堂數、撤回還回去', async () => {
    const fx = await setupPack({ packs: [[8, 4000]], paid: 4000, present: 2 });
    const base = { reason: 'sessions' as const, enrollmentId: fx.enrollment };
    expect(await plan(fx.invoice, { ...base, amount: 2400 })).toBe('pack-count-required');
    expect(await plan(fx.invoice, { ...base, packCount: 6 })).toBe('amount-required');
    expect(await plan(fx.invoice, { ...base, packCount: 7, amount: 100 })).toBe('pack-exceeds');
    expect(await plan(fx.invoice, { ...base, packCount: 6, amount: 4001 })).toBe('amount-exceeds');
    expect((await options(fx.invoice))!).toMatchObject({ packRemaining: 6, feeLeft: 4000 });
    const r = await refund(fx.invoice, { ...base, packCount: 6, amount: 2400 });
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 2400, refund: 2400 } });
    expect(await released(fx.packs)).toEqual([6]);
    expect(await revoke(fx.invoice, actionId(r))).toMatchObject({ status: 'done' });
    expect(await released(fx.packs)).toEqual([0]);
    expect(await state(fx.invoice)).toEqual({ total: 4000, net: 4000 });
  });

  it('堂數制兩包：從最後買的那包收回，金額照各包退的堂數拆，零頭放最後一包', async () => {
    const fx = await setupPack({
      packs: [
        [5, 2000],
        [5, 2500],
      ],
      paid: 0,
      present: 0,
    });
    actionId(
      await refund(fx.invoice, {
        reason: 'sessions',
        enrollmentId: fx.enrollment,
        packCount: 7,
        amount: 1000,
      }),
    );
    expect(await released(fx.packs)).toEqual([2, 5]);
    const rows = await q<{ session_pack_id: string; pack_count: number; amount: number }>(
      `select session_pack_id, pack_count, amount from session_waivers where enrollment_id = $1`,
      [fx.enrollment],
    );
    const of = (pack: string) => rows.find((r) => r.session_pack_id === pack);
    expect(of(fx.packs[1]!)).toMatchObject({ pack_count: 5, amount: 714 });
    expect(of(fx.packs[0]!)).toMatchObject({ pack_count: 2, amount: 286 });
    expect((await state(fx.invoice)).total).toBe(3500);
  });

  it('堂數制兩包、退兩次、第二次跨兩包：撤回照各筆扣的包逐包還（#3436：只記總數會還錯包）', async () => {
    const fx = await setupPack({
      packs: [
        [5, 2000],
        [5, 2500],
      ],
      paid: 0,
      present: 0,
    });
    const base = { reason: 'sessions' as const, enrollmentId: fx.enrollment, amount: 100 };
    const first = actionId(await refund(fx.invoice, { ...base, packCount: 2 }));
    expect(await released(fx.packs)).toEqual([0, 2]);
    // 第二次 4 堂：最後那包剩 3 全收，再從前一包收 1
    const second = actionId(await refund(fx.invoice, { ...base, packCount: 4 }));
    expect(await released(fx.packs)).toEqual([1, 5]);
    // 只記「4 堂」從最後那包還會變 [1, 1]；要照第二筆實際扣的包還
    expect(await revoke(fx.invoice, second)).toMatchObject({ status: 'done' });
    expect(await released(fx.packs)).toEqual([0, 2]);
    expect(await revoke(fx.invoice, first)).toMatchObject({ status: 'done' });
    expect(await released(fx.packs)).toEqual([0, 0]);
    expect((await state(fx.invoice)).total).toBe(4500);
  });

  it('改過計費方式、舊包已收掉：舊帳單退不了堂；新包只算改回之後上的（8 堂用 3 → 月繳 → 買 8 用 2 → 最多退 6）', async () => {
    // 11/2、11/4、11/6 用舊包上了 3 堂，11/7 改月繳收掉舊包、又改回堂數制買新包；之後 11/9、11/11 上了 2 堂
    const fx = await setupPack({ packs: [[8, 4000]], paid: 0, present: 5 });
    await q(`update session_packs set closed_on = '2026-11-07' where id = $1`, [fx.packs[0]]);
    await q(`update enrollments set billing_from = '2026-11-07' where id = $1`, [fx.enrollment]);
    const fresh = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, '2026-11-07', '2026-11-17', $3)`,
      [ctx.orgId, ctx.student, ctx.userId],
    );
    const item = await one(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id) values ($1, 'session_pack', 4000, $2)`,
      [fresh, fx.enrollment],
    );
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, invoice_item_id, purchased_at)
       values ($1, $2, 8, $3, '2026-11-07T09:00:00+08:00')`,
      [ctx.orgId, fx.enrollment, item],
    );
    const base = { reason: 'sessions' as const, enrollmentId: fx.enrollment, amount: 500 };
    expect((await options(fx.invoice))!.packRemaining).toBe(0);
    expect(await plan(fx.invoice, { ...base, packCount: 1 })).toBe('pack-exceeds');
    expect((await options(fresh))!.packRemaining).toBe(6);
    expect(await plan(fresh, { ...base, packCount: 7 })).toBe('pack-exceeds');
    expect(await plan(fresh, { ...base, packCount: 6 })).toMatchObject({ lowerBy: 500 });
  });

  it('堂數制作廢重開：少收照抄（跟著那一包），新單一樣減', async () => {
    const fx = await setupPack({
      packs: [[8, 4000]],
      paid: 0,
      present: 0,
      status: 'pending_payment',
    });
    actionId(
      await refund(fx.invoice, {
        reason: 'sessions',
        enrollmentId: fx.enrollment,
        packCount: 2,
        amount: 1000,
      }),
    );
    expect((await state(fx.invoice)).total).toBe(3000);
    const next = await reopen(fx.invoice);
    expect((await state(next.id)).total).toBe(3000);
    expect(await released(fx.packs)).toEqual([2]);
  });

  it('堂數制退過堂的帳單單純作廢：被擋（HAS_SESSION_PACK），不收列留在原單', async () => {
    const fx = await setupPack({ packs: [[8, 4000]], paid: 0, present: 0 });
    actionId(
      await refund(fx.invoice, {
        reason: 'sessions',
        enrollmentId: fx.enrollment,
        packCount: 2,
        amount: 1000,
      }),
    );
    expect(await voidPlain(fx.invoice)).toMatchObject({
      status: 'blocked',
      reason: 'HAS_SESSION_PACK',
    });
    expect(
      await q('select invoice_id from session_waivers where enrollment_id = $1', [fx.enrollment]),
    ).toEqual([{ invoice_id: fx.invoice }]);
    // 取消少收遇到堂數制的列：丟錯、什麼都沒改（不該發生，前面要先擋）
    await expect(
      cancelWaiversOnVoid(pool!, { orgId: ctx.orgId, invoiceIds: [fx.invoice] }),
    ).rejects.toThrow('堂數制的不收列');
    expect(
      await q('select count(*)::int as n from session_waivers where enrollment_id = $1', [
        fx.enrollment,
      ]),
    ).toEqual([{ n: 1 }]);
  });

  it('收錯了：已收的全退，帳單回到該繳的金額', async () => {
    const fx = await setup({ paid: 1000 });
    const r = await refund(fx.invoice, { reason: 'mistake' });
    expect(r).toMatchObject({ status: 'done', plan: { refund: 1000, lowerBy: 0 } });
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 0 });
    expect((await options(fx.invoice))!.actions).toMatchObject([
      { reason: 'mistake', amount: 1000, block: null },
    ]);
  });

  it('一張帳單兩班：沒選哪一班要擋；沒指名的折扣不算進這班的上限', async () => {
    const fx = await setup({ present: 0 });
    const klass2 = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二英文')",
      [ctx.orgId, ctx.campus, ctx.course],
    );
    const e2 = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 2000, '2026-11-01')`,
      [ctx.orgId, klass2, ctx.student],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, period_month) values ($1, 'tuition', 2000, $2, '2026-11-01')`,
      [fx.invoice, e2],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, note) values ($1, 'adjustment', -1000, '兄弟')`,
      [fx.invoice],
    );
    expect(await plan(fx.invoice, { reason: 'sessions', amount: 375 })).toBe('pick-enrollment');
    expect(await plan(fx.invoice, { reason: 'mistake' })).toBe('pick-enrollment');
    expect((await options(fx.invoice, fx.enrollment))!.feeLeft).toBe(3000);
    expect(
      await plan(fx.invoice, { reason: 'sessions', enrollmentId: fx.enrollment, amount: 3000 }),
    ).toMatchObject({ lowerBy: 3000 });
  });

  it('停課的堂（0 元停課列）：退費視窗勾不到、試算回錯，金額仍是 0', async () => {
    const fx = await setup({ present: 0, paid: 3000 });
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id)
       values ($1, $2, $3, 'class_cancel', 0, $4)`,
      [ctx.orgId, fx.enrollment, fx.sessions[5], fx.invoice],
    );
    const o = (await options(fx.invoice))!;
    expect(o.sessions.find((s) => s.id === fx.sessions[5])).toMatchObject({
      pickable: false,
      mark: 'class_cancel',
      waivedAmount: 0,
    });
    expect(o.sessions.find((s) => s.id === fx.sessions[4])).toMatchObject({
      pickable: true,
      mark: null,
    });
    expect(
      await plan(fx.invoice, { reason: 'sessions', amount: 375, sessionIds: [fx.sessions[5]!] }),
    ).toBe('session-class-cancel');
    expect(
      await q('select amount from session_waivers where session_id = $1', [fx.sessions[5]]),
    ).toEqual([{ amount: 0 }]);
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 3000 });
  });

  it('停課沒補的堂（還沒進停課名單）也列在清單上：寫停課、不能勾；上課狀況照數', async () => {
    const fx = await setup({ present: 2, paid: 3000 });
    await q(`update sessions set status = 'cancelled' where id = $1`, [fx.sessions[5]]);
    const o = (await options(fx.invoice))!;
    expect(o.sessions).toHaveLength(8);
    expect(o.sessions.find((s) => s.id === fx.sessions[5])).toMatchObject({
      state: 'cancelled',
      pickable: false,
      mark: 'class_cancel',
      waivedAmount: null,
    });
    expect(o.sessions.filter((s) => s.state === 'attended')).toHaveLength(2);
    expect(
      await plan(fx.invoice, { reason: 'sessions', amount: 375, sessionIds: [fx.sessions[5]!] }),
    ).toBe('session-class-cancel');
  });

  it('送出時應收或已繳跟畫面上不同（視窗開著時有人收款、改帳）：stale、什麼都沒寫', async () => {
    const fx = await setup({ present: 0, paid: 1000 });
    const pick: RefundRequest = { reason: 'sessions', amount: 375, sessionIds: [fx.sessions[5]!] };
    const seen = await plan(fx.invoice, pick);
    if (typeof seen === 'string') throw new Error(seen);
    await pay(fx.invoice, 500);
    expect(await refund(fx.invoice, pick, seen)).toEqual({ status: 'error', error: 'stale' });
    await q(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, note) values ($1, $2, 'adjustment', -800, '同事剛加的折扣')`,
      [fx.invoice, fx.enrollment],
    );
    expect(
      await refund(fx.invoice, pick, { total: seen.total, netPaid: seen.netPaid + 500 }),
    ).toEqual({ status: 'error', error: 'stale' });
    expect(await waivers(fx.enrollment)).toEqual([]);
    expect(await q('select 1 from refund_actions where invoice_id = $1', [fx.invoice])).toEqual([]);
  });

  it('兩筆同時送：第二筆等第一筆寫完，應收變了就 stale，不會兩筆都照舊的應收寫', async () => {
    const fx = await setup({ present: 0, paid: 0 });
    const a: RefundRequest = { reason: 'sessions', amount: 100 };
    const b: RefundRequest = { reason: 'sessions', amount: 200 };
    const seenB = await plan(fx.invoice, b);
    if (typeof seenB === 'string') throw new Error(seenB);
    const first = await pool!.connect();
    try {
      await first.query('begin');
      expect(
        await commitRefundInTx(first, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          invoiceId: fx.invoice,
          request: a,
          method: 'cash',
          paidAt: TODAY,
          note: '契約',
          today: TODAY,
          now: NOW,
          expected: { total: 3000, netPaid: 0 },
        }),
      ).toMatchObject({ status: 'done' });
      const second = refund(fx.invoice, b, seenB);
      await new Promise((r) => setTimeout(r, 400));
      await first.query('commit');
      expect(await second).toEqual({ status: 'error', error: 'stale' });
    } finally {
      first.release();
    }
    expect((await state(fx.invoice)).total).toBe(2900);
  });

  it('撤回：退費之後才退班的擋；先退班、同一天再退多繳的可以撤', async () => {
    const fx = await setup({ present: 0 });
    const a = actionId(await refund(fx.invoice, { reason: 'sessions', amount: 375 }));
    await q("update enrollments set status = 'withdrawal', status_changed_at = $2 where id = $1", [
      fx.enrollment,
      TODAY,
    ]);
    expect(await revoke(fx.invoice, a)).toEqual({ status: 'blocked', block: 'withdrawn-since' });

    await clear();
    const fy = await setup({ paid: 3500 });
    await q("update enrollments set status = 'withdrawal', status_changed_at = $2 where id = $1", [
      fy.enrollment,
      TODAY,
    ]);
    const b = await refund(fy.invoice, { reason: 'withdrawn' });
    expect(b).toMatchObject({ status: 'done', plan: { reason: 'withdrawn', refund: 500 } });
    expect(await revoke(fy.invoice, actionId(b))).toMatchObject({ status: 'done' });
  });

  it('作廢之後：撤回、補收都擋（這張已作廢）', async () => {
    const fx = await setup({ paid: 0, present: 0 });
    const a = actionId(
      await refund(fx.invoice, { reason: 'sessions', amount: 375, sessionIds: [fx.sessions[7]!] }),
    );
    await q(
      "update invoices set voided_at = now(), voided_by = $2, void_reason = '開錯了' where id = $1",
      [fx.invoice, ctx.userId],
    );
    expect(await revoke(fx.invoice, a)).toEqual({ status: 'blocked', block: 'voided' });
    expect(await recharge(fx.invoice, fx.enrollment, [fx.sessions[7]!])).toEqual({
      status: 'blocked',
      block: 'voided',
    });
  });

  it('補收：停課退的不能在這裡補收；退班時少收的可以（#3477 每一種都要能改回來）', async () => {
    const fx = await setup({ paid: 0, present: 0 });
    const item = await one(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role)
       values ($1, $2, 'adjustment', -750, '停課、退班', 'waive')`,
      [fx.invoice, fx.enrollment],
    );
    for (const [i, source] of [
      [6, 'class_cancel'],
      [7, 'withdrawal'],
    ] as const) {
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id, adjustment_item_id)
         values ($1, $2, $3, $4, 375, $5, $6)`,
        [ctx.orgId, fx.enrollment, fx.sessions[i], source, fx.invoice, item],
      );
    }
    expect(await recharge(fx.invoice, fx.enrollment, [fx.sessions[6]!])).toEqual({
      status: 'blocked',
      block: 'class-cancel',
    });
    expect((await state(fx.invoice)).total).toBe(2250);
    // 補收前本來就欠（沒繳過）：不發「帳單有更正」（#3519）
    expect(await recharge(fx.invoice, fx.enrollment, [fx.sessions[7]!])).toEqual({
      status: 'done',
      amount: 375,
      notifyItemId: null,
    });
    expect((await state(fx.invoice)).total).toBe(2625);
  });

  it('作廢重開：退過的教材在新單仍不能再退；重開改到 0 元轉正式', async () => {
    const fx = await setup({
      paid: 0,
      present: 0,
      status: 'pending_payment',
      extra: [['misc', 800, '講義']],
    });
    actionId(
      await refund(fx.invoice, {
        reason: 'item',
        itemId: await itemOf(fx.invoice, 'misc'),
        amount: 800,
      }),
    );
    // 少收到 0 會直接轉正式（二讀 1），所以這裡少收 2,200、留 800，重開時把講義改 0
    actionId(await refund(fx.invoice, { reason: 'sessions', amount: 2200 }));
    expect((await state(fx.invoice)).total).toBe(800);
    const next = await reopen(fx.invoice, { [await itemOf(fx.invoice, 'misc')]: 0 });
    expect((await state(next.id)).total).toBe(0);
    const misc = await itemOf(next.id, 'misc');
    expect(await plan(next.id, { reason: 'item', itemId: misc, amount: 100 })).toBe(
      'item-not-refundable',
    );
    expect((await options(next.id))!.items.map((i) => i.id)).not.toContain(misc);
    expect(next.activated).toHaveLength(1);
  });

  // ── 二讀 8099042087 ────────────────────────────────────────────
  const request = (enrollment: string) =>
    one(
      `insert into enrollment_requests (org_id, student_id, class_id, requested_by, status, enrollment_id)
       values ($1, $2, $3, $4, 'awaiting_payment', $5)`,
      [ctx.orgId, ctx.student, ctx.klass, ctx.userId, enrollment],
    );
  const statusOf = async (enrollment: string, req: string) => ({
    enrollment: (
      await q<{ s: string }>('select status::text as s from enrollments where id = $1', [
        enrollment,
      ])
    )[0]!.s,
    request: (
      await q<{ s: string }>('select status::text as s from enrollment_requests where id = $1', [
        req,
      ])
    )[0]!.s,
  });

  it('二讀 1：待繳費沒繳過，3,000 全部少收 → 應收 0：報名轉正式、申請完成（同重開 0 元單）', async () => {
    const fx = await setup({ paid: 0, present: 0, status: 'pending_payment' });
    const req = await request(fx.enrollment);
    actionId(await refund(fx.invoice, { reason: 'sessions', amount: 3000 }));
    expect(await state(fx.invoice)).toEqual({ total: 0, net: 0 });
    expect(await statusOf(fx.enrollment, req)).toEqual({
      enrollment: 'active',
      request: 'completed',
    });
  });

  it('二讀 1：3,000 先繳 1,000、少收 2,000 → 付清：申請完成、家長的轉帳回報結案；沒付清的不動', async () => {
    const fx = await setup({ paid: 1000, present: 0, status: 'pending_payment' });
    const req = await request(fx.enrollment);
    const report = await one(
      `insert into payment_reports (org_id, invoice_id, student_id, reported_by) values ($1, $2, $3, $4)`,
      [ctx.orgId, fx.invoice, ctx.student, ctx.userId],
    );
    actionId(await refund(fx.invoice, { reason: 'sessions', amount: 1000 }));
    expect(await statusOf(fx.enrollment, req)).toEqual({
      enrollment: 'pending_payment',
      request: 'awaiting_payment',
    });
    actionId(await refund(fx.invoice, { reason: 'sessions', amount: 1000 }));
    expect(await state(fx.invoice)).toEqual({ total: 1000, net: 1000 });
    expect(await statusOf(fx.enrollment, req)).toEqual({
      enrollment: 'active',
      request: 'completed',
    });
    expect(
      (
        await q<{ s: string }>('select status::text as s from payment_reports where id = $1', [
          report,
        ])
      )[0],
    ).toEqual({ s: 'confirmed' });
  });

  it('二讀 2：作廢重開後，之前的少收、退教材（沒退過錢）在新單撤得回來', async () => {
    const fx = await setup({
      paid: 0,
      present: 0,
      status: 'pending_payment',
      extra: [['misc', 800, '講義']],
    });
    const misc = await itemOf(fx.invoice, 'misc');
    const item = actionId(await refund(fx.invoice, { reason: 'item', itemId: misc, amount: 800 }));
    const lower = actionId(await refund(fx.invoice, { reason: 'sessions', amount: 400 }));
    const next = await reopen(fx.invoice);
    expect((await state(next.id)).total).toBe(2600);
    expect((await options(next.id))!.actions.map((a) => a.id).sort()).toEqual([item, lower].sort());
    expect(await revoke(next.id, lower)).toMatchObject({ status: 'done' });
    expect(await revoke(next.id, item)).toMatchObject({ status: 'done' });
    expect(await state(next.id)).toEqual({ total: 3800, net: 0 });
  });

  it('二讀 2：退過錢的少收重開後也撤得回來，但錢記在作廢的舊單上：只能選「錢已經給了」', async () => {
    // ponytail: 正常流程收款就轉正式、不會再重開；這裡用直接寫入的收款造出「待繳費又退過錢」，守防線
    const fx = await setup({
      paid: 3000,
      present: 0,
      status: 'pending_payment',
      extra: [['misc', 800, '講義']],
    });
    const lower = actionId(await refund(fx.invoice, { reason: 'sessions', amount: 400 }));
    const back = actionId(await refund(fx.invoice, { reason: 'mistake' }));
    expect(await state(fx.invoice)).toEqual({ total: 3400, net: 0 });
    const next = await reopen(fx.invoice);
    expect(await revoke(next.id, back, false)).toEqual({
      status: 'blocked',
      block: 'refund-on-voided',
    });
    expect((await options(next.id))!.actions.find((a) => a.id === back)).toMatchObject({
      moneyOnVoided: true,
    });
    expect(await revoke(next.id, back, true)).toMatchObject({ status: 'done' });
    expect(await revoke(next.id, lower, true)).toMatchObject({ status: 'done' });
    expect(await state(next.id)).toEqual({ total: 3800, net: 0 });
    expect((await state(fx.invoice)).net).toBe(0);
  });

  it('二讀：餐費重開時改低（5 餐 500 → 300），再退 4 餐 400：擋 meal-over-item、什麼都沒寫', async () => {
    const fx = await setup({ paid: 0, present: 0, status: 'pending_payment' });
    const meal = await one(
      `insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 500)`,
      [fx.invoice],
    );
    for (const date of [TODAY, '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']) {
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price, invoice_item_id)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, true, true, 100, $4)`,
        [ctx.orgId, ctx.student, date, meal],
      );
    }
    const next = await reopen(fx.invoice, { [meal]: 300 });
    const moved = await itemOf(next.id, 'meal');
    expect(await plan(next.id, { reason: 'item', itemId: moved })).toBe('meal-over-item');
    expect(
      await refund(next.id, { reason: 'item', itemId: moved }, { total: 3300, netPaid: 0 }),
    ).toEqual({
      status: 'error',
      error: 'meal-over-item',
    });
    expect(await state(next.id)).toEqual({ total: 3300, net: 0 });
    expect(
      await q(
        `select count(*)::int as n from meal_records where invoice_item_id = $1 and ordered`,
        [moved],
      ),
    ).toEqual([{ n: 5 }]);
  });

  it('重讀：少收、退教材、收錯了要寫原因（空白也算沒寫）；退多繳的不問', async () => {
    const fx = await setup({ paid: 3000, present: 0, extra: [['misc', 800, '講義']] });
    const misc = await itemOf(fx.invoice, 'misc');
    const commit = (request: RefundRequest, note: string | null) =>
      withTx(pool!, async (db) => {
        const p = await planRefund(db, {
          orgId: ctx.orgId,
          invoiceId: fx.invoice,
          request,
          today: TODAY,
          now: NOW,
        });
        if (typeof p === 'string') throw new Error(p);
        return commitRefundInTx(db, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          invoiceId: fx.invoice,
          request,
          method: 'cash',
          paidAt: TODAY,
          note,
          today: TODAY,
          now: NOW,
          expected: { total: p.total, netPaid: p.netPaid },
        });
      });
    for (const request of [
      { reason: 'mistake' as const },
      { reason: 'sessions' as const, enrollmentId: fx.enrollment, amount: 300 },
      { reason: 'item' as const, itemId: misc, amount: 300 },
    ]) {
      for (const note of [null, '   ']) {
        expect(await commit(request, note)).toEqual({ status: 'error', error: 'note-required' });
      }
    }
    expect(await state(fx.invoice)).toEqual({ total: 3800, net: 3000 });
    await pay(fx.invoice, 1300);
    expect(await commit({ reason: 'overpaid' }, null)).toMatchObject({ status: 'done' });
    expect(await state(fx.invoice)).toEqual({ total: 3800, net: 3800 });
  });

  it('重讀：金額比勾的堂數少（堂數制：比退的堂數少）擋——不讓有堂分到 0（0＝問過照收）', async () => {
    const fx = await setup({ paid: 3000, present: 0 });
    const three = [fx.sessions[5]!, fx.sessions[6]!, fx.sessions[7]!];
    expect(await plan(fx.invoice, { reason: 'sessions', amount: 2, sessionIds: three })).toBe(
      'amount-too-small',
    );
    expect(
      await plan(fx.invoice, { reason: 'sessions', amount: 3, sessionIds: three }),
    ).toMatchObject({ lowerBy: 3 });
    await clear();
    const pk = await setupPack({ packs: [[8, 4000]], paid: 4000, present: 0 });
    const base = { reason: 'sessions' as const, enrollmentId: pk.enrollment };
    expect(await plan(pk.invoice, { ...base, packCount: 3, amount: 2 })).toBe('amount-too-small');
    expect(await plan(pk.invoice, { ...base, packCount: 3, amount: 3 })).toMatchObject({
      lowerBy: 3,
    });
  });

  it('二讀 F10：班結束而取消的堂（收班取消）列出來、不能勾，試算回錯', async () => {
    const fx = await setup({ paid: 3000, present: 0 });
    await q(
      `update classes set end_date = (select session_date - 1 from sessions where id = $2) where id = $1`,
      [ctx.klass, fx.sessions[7]],
    );
    try {
      // 收班取消看那次收班的紀錄，不看日期（#3459）
      const endRun = await one(
        'insert into class_end_runs (org_id, class_id, end_date) select org_id, id, end_date from classes where id = $1',
        [ctx.klass],
      );
      await q(`update sessions set status = 'cancelled', class_end_run_id = $2 where id = $1`, [
        fx.sessions[7],
        endRun,
      ]);
      const s = (await options(fx.invoice))!.sessions.find((x) => x.id === fx.sessions[7]);
      expect(s).toMatchObject({ state: 'class_ended', pickable: false });
      expect(
        await plan(fx.invoice, { reason: 'sessions', amount: 375, sessionIds: [fx.sessions[7]!] }),
      ).toBe('session-class-cancel');
    } finally {
      await q('update classes set end_date = null where id = $1', [ctx.klass]);
    }
  });

  it('二讀 E1：移除待繳費報名、帳單上只有那班（整張作廢）：少收一起取消，0 元列留著', async () => {
    const fx = await setup({ paid: 0, present: 0, status: 'pending_payment' });
    actionId(
      await refund(fx.invoice, { reason: 'sessions', amount: 375, sessionIds: [fx.sessions[7]!] }),
    );
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id)
       values ($1, $2, $3, 'suspension', 0, $4)`,
      [ctx.orgId, fx.enrollment, fx.sessions[6], fx.invoice],
    );
    expect(
      await voidInvoice(pool!, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: fx.invoice,
        reason: '不報了',
        today: TODAY,
        choice: { kind: 'remove' },
      }),
    ).toMatchObject({ status: 'done' });
    expect(await waivers(fx.enrollment)).toEqual([{ amount: 0, source: 'suspension' }]);
  });

  it('移除待繳費報名（同張還有講義）：那班的不收一起拿掉，不會 500', async () => {
    const fx = await setup({
      paid: 0,
      present: 0,
      status: 'pending_payment',
      extra: [['misc', 800, '講義']],
    });
    actionId(
      await refund(fx.invoice, { reason: 'sessions', amount: 375, sessionIds: [fx.sessions[7]!] }),
    );
    expect(
      await voidInvoice(pool!, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: fx.invoice,
        reason: '不報了',
        today: TODAY,
        choice: { kind: 'remove' },
      }),
    ).toMatchObject({ status: 'done' });
    expect(await waivers(fx.enrollment)).toEqual([]);
  });

  describe('退費證明（#3505）', () => {
    const actionRow = async (action: string) =>
      (
        await q<{
          receipt_no: number | null;
          proof: { lines: string[]; handlerName: string } | null;
          payment_id: string | null;
        }>('select receipt_no, proof, payment_id from refund_actions where id = $1', [action])
      )[0]!;
    const handler = async () =>
      (await q<{ name: string }>('select name from ba_user where id = $1', [ctx.userId]))[0]!.name;
    /** 停課名單寫的少收（#3472 的形狀）：一筆負明細＋那幾堂 class_cancel 不收列 */
    const classCancel = async (
      fx: { invoice: string; enrollment: string; sessions: string[] },
      idx: number[],
      amount: number,
    ) => {
      const item = await one(
        `insert into invoice_items (invoice_id, type, enrollment_id, amount, note, waiver_role)
         values ($1, 'adjustment', $2, $3, '停課', 'waive')`,
        [fx.invoice, fx.enrollment, -amount],
      );
      const each = amount / idx.length;
      for (const i of idx) {
        await q(
          `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id, adjustment_item_id)
           values ($1, $2, $3, 'class_cancel', $4, $5, $6)`,
          [ctx.orgId, fx.enrollment, fx.sessions[i], each, fx.invoice, item],
        );
      }
      return item;
    };

    it('有退到錢才有證明：號碼抄自那筆退費、快照存每一行與經手人；有勾堂只列日期、不列每堂金額', async () => {
      const fx = await setup({ paid: 3000, present: 0 });
      const a = actionId(
        await refund(fx.invoice, {
          reason: 'sessions',
          amount: 750,
          sessionIds: [fx.sessions[6]!, fx.sessions[7]!],
        }),
      );
      const row = await actionRow(a);
      const [pay] = await q<{ receipt_no: number }>(
        'select receipt_no from payment_records where id = $1',
        [row.payment_id],
      );
      expect(row.receipt_no).toBe(pay!.receipt_no);
      expect(row.proof).toEqual({
        lines: [
          '11/16、11/18 的課不收：750 元',
          '這張帳單已繳 3,000 元，調整後應繳 2,250 元，退回 750 元',
        ],
        handlerName: await handler(),
      });
      // 沒勾堂
      const b = actionId(await refund(fx.invoice, { reason: 'sessions', amount: 300 }));
      // 退兩次：寫之前退過、這次退回
      expect((await actionRow(b)).proof!.lines).toEqual([
        '學費少收：300 元',
        '這張帳單已繳 3,000 元，之前退過 750 元，調整後應繳 1,950 元，這次退回 300 元',
      ]);
      // 只減帳單、沒退到錢的不出證明
      await clear();
      const fy = await setup({ paid: 0, present: 0 });
      const c = actionId(await refund(fy.invoice, { reason: 'sessions', amount: 750 }));
      expect(await actionRow(c)).toMatchObject({ receipt_no: null, proof: null });
    });

    it('少收幾堂只列這筆自己的：之前沒退到錢的少收不算進來，家長已繳清就沒有對帳句（計畫席讀 diff 12-27）', async () => {
      const fx = await setup({ paid: 0, present: 0 });
      actionId(await refund(fx.invoice, { reason: 'sessions', amount: 750 }));
      await pay(fx.invoice, 2250);
      const a = actionId(await refund(fx.invoice, { reason: 'sessions', amount: 300 }));
      expect((await actionRow(a)).proof!.lines).toEqual([
        '學費少收：300 元',
        '這張帳單已繳 2,250 元，調整後應繳 1,950 元，退回 300 元',
      ]);
      // 那筆 750 還沒印過，之後退多繳時才列（字見下一則）
      expect(
        (
          await q<{ n: number }>(
            'select count(*)::int n from invoice_items where invoice_id = $1 and waiver_role is not null and proof_action_id is null',
            [fx.invoice],
          )
        )[0]!.n,
      ).toBe(1);
    });

    it('退多繳列出先前沒退到錢的少收：對帳句寫帳單的數字，不出現「還沒繳」（討論席 PR #3513）', async () => {
      const fx = await setup({ paid: 0, present: 0 });
      actionId(await refund(fx.invoice, { reason: 'sessions', amount: 750 }));
      await pay(fx.invoice, 2250);
      await pay(fx.invoice, 100);
      const a = actionId(await refund(fx.invoice, { reason: 'overpaid' }));
      const lines = (await actionRow(a)).proof!.lines;
      expect(lines).toEqual([
        '學費少收：750 元',
        '這張帳單已繳 2,350 元，調整後應繳 2,250 元，退回 100 元',
      ]);
      expect(lines.join()).not.toContain('還沒繳');
    });

    it('對帳句定案（PR #3513）：已繳清少收 375；先少收 750 再多轉 750（數字一樣也印）', async () => {
      const fx = await setup({ paid: 3000, present: 0 });
      const a = actionId(await refund(fx.invoice, { reason: 'sessions', amount: 375 }));
      expect((await actionRow(a)).proof!.lines).toEqual([
        '學費少收：375 元',
        '這張帳單已繳 3,000 元，調整後應繳 2,625 元，退回 375 元',
      ]);
      await clear();
      const fy = await setup({ paid: 0, present: 0 });
      actionId(await refund(fy.invoice, { reason: 'sessions', amount: 750 }));
      await pay(fy.invoice, 3000);
      const b = actionId(await refund(fy.invoice, { reason: 'overpaid' }));
      expect((await actionRow(b)).proof!.lines).toEqual([
        '學費少收：750 元',
        '這張帳單已繳 3,000 元，調整後應繳 2,250 元，退回 750 元',
      ]);
    });

    it('審核席例：少收退過、補收、誤繳再退多繳：不印「多繳 875」，帳單數字對得上（PR #3513）', async () => {
      const fx = await setup({ paid: 3000, present: 0 });
      actionId(
        await refund(fx.invoice, {
          reason: 'sessions',
          amount: 750,
          sessionIds: [fx.sessions[6]!, fx.sessions[7]!],
        }),
      );
      expect(await recharge(fx.invoice, fx.enrollment, [fx.sessions[7]!])).toMatchObject({
        status: 'done',
      });
      await pay(fx.invoice, 875);
      const a = actionId(await refund(fx.invoice, { reason: 'overpaid' }));
      expect((await actionRow(a)).proof!.lines).toEqual([
        '補收 375 元',
        '這張帳單已繳 3,875 元，之前退過 750 元，調整後應繳 2,625 元，這次退回 500 元',
      ]);
    });

    it('退教材、退餐費、堂數制各一行（堂數制寫退幾堂、不印單價）', async () => {
      const fx = await setup({ paid: 3800, present: 0, extra: [['misc', 800, '講義']] });
      const misc = await itemOf(fx.invoice, 'misc');
      const a = actionId(await refund(fx.invoice, { reason: 'item', itemId: misc, amount: 800 }));
      expect((await actionRow(a)).proof!.lines).toEqual([
        '講義：800 元',
        '這張帳單已繳 3,800 元，調整後應繳 3,000 元，退回 800 元',
      ]);
      await clear();
      const fy = await setup({ paid: 3200, present: 0 });
      const meal = await one(
        `insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 200)`,
        [fy.invoice],
      );
      for (const date of ['2026-12-28', '2026-12-29']) {
        await q(
          `insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price, invoice_item_id)
           values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, true, true, 100, $4)`,
          [ctx.orgId, ctx.student, date, meal],
        );
      }
      const b = actionId(await refund(fy.invoice, { reason: 'item', itemId: meal }));
      expect((await actionRow(b)).proof!.lines).toEqual([
        '餐費 12/28、12/29（2 餐）：200 元',
        '這張帳單已繳 3,200 元，調整後應繳 3,000 元，退回 200 元',
      ]);
      await clear();
      const fz = await setupPack({ packs: [[8, 4000]], paid: 4000, present: 2 });
      const c = actionId(
        await refund(fz.invoice, {
          reason: 'sessions',
          enrollmentId: fz.enrollment,
          packCount: 4,
          amount: 2000,
        }),
      );
      expect((await actionRow(c)).proof!.lines[0]).toBe('退 4 堂：2,000 元');
    });

    it('經手人取這個機構的顯示名稱（staff.display_name），沒有才用登入名', async () => {
      await q(
        `insert into staff (org_id, user_id, display_name) values ($1, $2, '王櫃檯')
         on conflict do nothing`,
        [ctx.orgId, ctx.userId],
      );
      try {
        const fx = await setup({ paid: 3000, present: 0 });
        const a = actionId(await refund(fx.invoice, { reason: 'sessions', amount: 300 }));
        expect((await actionRow(a)).proof!.handlerName).toBe('王櫃檯');
        expect(await handler()).not.toBe('王櫃檯');
      } finally {
        await q('delete from staff where org_id = $1 and user_id = $2', [ctx.orgId, ctx.userId]);
      }
    });

    it('少收比實退多（還沒繳清）：寫對帳那句；收錯了全退一行', async () => {
      const fx = await setup({ paid: 2500, present: 0 });
      const a = actionId(await refund(fx.invoice, { reason: 'sessions', amount: 750 }));
      expect((await actionRow(a)).proof!.lines).toEqual([
        '學費少收：750 元',
        '這張帳單已繳 2,500 元，調整後應繳 2,250 元，退回 250 元',
      ]);
      await clear();
      const fy = await setup({ paid: 3000, present: 0 });
      const b = actionId(await refund(fy.invoice, { reason: 'mistake' }));
      expect((await actionRow(b)).proof!.lines).toEqual(['收錯了，已收的全退：3,000 元']);
    });

    it('退多繳：列帳單上還沒印過的少收（停課才寫停課、補收算負的）；沒有可列的印多繳；兩種都有兩行都列；印過的下次不再列', async () => {
      const fx = await setup({ paid: 3000, present: 0 });
      await classCancel(fx, [3], 375);
      await pay(fx.invoice, 500);
      const a = actionId(await refund(fx.invoice, { reason: 'overpaid' }));
      expect((await actionRow(a)).proof!.lines).toEqual([
        '停課 11/9：375 元',
        '這張帳單已繳 3,500 元，調整後應繳 2,625 元，退回 875 元',
      ]);
      await pay(fx.invoice, 200);
      const b = actionId(await refund(fx.invoice, { reason: 'overpaid' }));
      // 單純多繳：寫「應繳」不寫「調整後應繳」
      expect((await actionRow(b)).proof!.lines).toEqual([
        '這張帳單已繳 3,700 元，之前退過 875 元，應繳 2,625 元，這次退回 200 元',
      ]);
      // 補收：之前沒退到錢的少收 750（兩堂）、補收其中一堂，再多繳退回
      await clear();
      const fy = await setup({ paid: 0, present: 0 });
      actionId(
        await refund(fy.invoice, {
          reason: 'sessions',
          amount: 750,
          sessionIds: [fy.sessions[6]!, fy.sessions[7]!],
        }),
      );
      expect(await recharge(fy.invoice, fy.enrollment, [fy.sessions[7]!])).toMatchObject({
        status: 'done',
      });
      await pay(fy.invoice, 3000);
      const c = actionId(await refund(fy.invoice, { reason: 'overpaid' }));
      expect((await actionRow(c)).proof!.lines).toEqual([
        '11/16、11/18 的課不收：750 元',
        '補收 375 元',
        '這張帳單已繳 3,000 元，調整後應繳 2,625 元，退回 375 元',
      ]);
    });

    it('撤回選「還沒給」：那筆少收清掉印過的記號，下次退費會再列；選「給了」記號留著', async () => {
      const fx = await setup({ paid: 3000, present: 0 });
      await classCancel(fx, [3], 375);
      const a = actionId(await refund(fx.invoice, { reason: 'overpaid' }));
      expect(await revoke(fx.invoice, a, false)).toMatchObject({ status: 'done' });
      expect(await actionRow(a)).toMatchObject({ receipt_no: expect.any(Number) });
      const b = actionId(await refund(fx.invoice, { reason: 'overpaid' }));
      // 選「還沒給」的那筆收款已刪，不算「之前退過」（定案規則 4）
      expect((await actionRow(b)).proof!.lines).toEqual([
        '停課 11/9：375 元',
        '這張帳單已繳 3,000 元，調整後應繳 2,625 元，退回 375 元',
      ]);
      // 選「給了」：紙本仍有效，記號留著——再退多繳不重列
      expect(await revoke(fx.invoice, b, true)).toMatchObject({ status: 'done' });
      await pay(fx.invoice, 100);
      const c = actionId(await refund(fx.invoice, { reason: 'overpaid' }));
      // 選「給了」的算「之前退過」
      expect((await actionRow(c)).proof!.lines).toEqual([
        '這張帳單已繳 3,100 元，之前退過 375 元，應繳 2,625 元，這次退回 100 元',
      ]);
    });

    it('作廢重開：舊的少收照抄印過的記號，重開後再退不重印；從作廢的舊單用收款紀錄補印得到', async () => {
      // ponytail: 同二讀 2，用直接寫入的收款造出「待繳費又退過錢」
      const fx = await setup({ paid: 3000, present: 0, status: 'pending_payment' });
      // 帳單的分校跟班不同校：證明印帳單自己的分校（#3298）
      const branch = await one("insert into campuses (org_id, name) values ($1, '帳單的分校')", [
        ctx.orgId,
      ]);
      await q('update invoices set campus_id = $2 where id = $1', [fx.invoice, branch]);
      await classCancel(fx, [3], 375);
      const a = actionId(await refund(fx.invoice, { reason: 'overpaid' }));
      const back = actionId(await refund(fx.invoice, { reason: 'mistake' }));
      const next = await reopen(fx.invoice);
      await pay(next.id, 3000);
      const b = actionId(await refund(next.id, { reason: 'overpaid' }));
      expect((await actionRow(b)).proof!.lines).toEqual([
        '這張帳單已繳 3,000 元，應繳 2,625 元，退回 375 元',
      ]);
      const old = await actionRow(back);
      // 網址是作廢的舊單（錢在那）也印得到；新單（動作在那）也可以；別張帳單不行
      const of = (invoiceId: string) =>
        refundProof(pool!, { orgId: ctx.orgId, paymentId: old.payment_id!, invoiceId });
      expect(await of(next.id)).not.toBeNull();
      expect(await of(fx.invoice)).not.toBeNull();
      const other = await one(
        `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
        [ctx.orgId, ctx.student],
      );
      expect(await of(other)).toBeNull();
      const proof = await of(fx.invoice);
      expect(proof).toMatchObject({
        receiptNo: old.receipt_no,
        lines: ['收錯了，已收的全退：2,625 元'],
        amount: 2625,
        handlerName: await handler(),
        invoiceVoided: true,
        reissuedAs: (
          await q<{ invoice_no: string }>('select invoice_no from invoices where id = $1', [
            next.id,
          ])
        )[0]!.invoice_no,
        studentName: '小明',
        header: { name: 'c3434 退費先問原因', campusName: '帳單的分校', legalNameMissing: true },
        revokedAt: null,
      });
      expect(a).toBeTruthy();
    });
  });
});
