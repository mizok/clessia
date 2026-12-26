import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { withTx } from '../lib/pg-tx';
import { rechargeSessionsInTx, revokeRefundInTx } from '../lib/refund-revoke';
import { commitRefundInTx, planRefund, refundOptions, type RefundRequest } from '../lib/refunds';
import { voidInvoice } from '../lib/void-invoice';
import { planSettlement } from '../lib/withdraw-settlement';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * #3434 R22（擁有者 12-26 定案）：退費先問原因、金額由系統算、共用「不收」紀錄，對真的 Postgres 跑。
 * 月費 3,000、11 月 8 堂、一堂 375；「現在」是 11/30（課都上過了）。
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
    } = {},
  ) {
    const { paid = 3000, present = 2, absent = [], extra = [], status = 'active' } = opts;
    const enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, $4, 'monthly', 3000, '2026-11-01')`,
      [ctx.orgId, ctx.klass, ctx.student, status],
    );
    const invoice = await one(
      `insert into invoices (org_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, '2026-11-01', '2026-11-10', $3)`,
      [ctx.orgId, ctx.student, ctx.userId],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, period_month)
       values ($1, 'tuition', 3000, $2, '2026-11-01')`,
      [invoice, enrollment],
    );
    for (const [type, amount, note] of extra) {
      await q(
        `insert into invoice_items (invoice_id, type, amount, note) values ($1, $2::invoice_item_type, $3, $4)`,
        [invoice, type, amount, note],
      );
    }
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
    if (paid > 0) await pay(invoice, paid);
    return { enrollment, invoice, sessions };
  }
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
    q<{ amount: number; whole: boolean; source: string }>(
      `select w.amount, w.whole, w.source::text as source from session_waivers w
         left join sessions s on s.id = w.session_id
        where w.enrollment_id = $1 order by s.session_date`,
      [enrollment],
    );
  const refund = (invoice: string, request: RefundRequest) =>
    withTx(pool!, (db) =>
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
      }),
    );
  const actionId = (r: Awaited<ReturnType<typeof refund>>) => {
    if (r.status !== 'done') throw new Error(r.error);
    return r.actionId;
  };
  const revoke = (invoice: string, action: string, moneyReturned = false) =>
    withTx(pool!, (db) =>
      revokeRefundInTx(db, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: invoice,
        actionId: action,
        moneyReturned,
        note: '選錯了',
        today: TODAY,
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
  const plan = (invoice: string, request: RefundRequest) =>
    planRefund(pool!, { orgId: ctx.orgId, invoiceId: invoice, request, today: TODAY, now: NOW });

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

  it('只退多繳的：不問原因，退多繳的全部；退完仍繳清', async () => {
    const fx = await setup({ paid: 3500 });
    const p = await plan(fx.invoice, { reason: 'overpaid' });
    expect(p).toMatchObject({ refund: 500, lowerBy: 0 });
    // 有多繳時不能選別的原因：先退多繳的
    expect(await plan(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[5]!] })).toBe(
      'overpaid-only',
    );
    actionId(await refund(fx.invoice, { reason: 'overpaid' }));
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 3000 });
  });

  it('還會來、有幾堂不收：勾 2 堂＝帳單減 750、退 750；出席的不能勾、缺席的要寫原因', async () => {
    const fx = await setup({ present: 2, absent: [2] });
    expect(await plan(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[0]!] })).toBe(
      'session-not-pickable',
    );
    expect(await plan(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[2]!] })).toBe(
      'note-required',
    );
    const r = await refund(fx.invoice, {
      reason: 'sessions',
      sessionIds: [fx.sessions[2]!, fx.sessions[5]!],
      sessionNotes: { [fx.sessions[2]!]: '生病' },
    });
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 750, refund: 750 } });
    expect(await state(fx.invoice)).toEqual({ total: 2250, net: 2250 });
    expect(await waivers(fx.enrollment)).toEqual([
      { amount: 375, whole: true, source: 'refund' },
      { amount: 375, whole: true, source: 'refund' },
    ]);
    // 同一堂不能再免
    expect(await plan(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[5]!] })).toBe(
      'session-not-pickable',
    );
  });

  it('沒繳過錢的帳單也能勾堂：只減帳單、這次不會退錢', async () => {
    const fx = await setup({ paid: 0 });
    const r = await refund(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[7]!] });
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 375, refund: 0 } });
    expect(await state(fx.invoice)).toEqual({ total: 2625, net: 0 });
    expect(await q('select 1 from payment_records where invoice_id = $1', [fx.invoice])).toEqual(
      [],
    );
  });

  it('部分免的那堂可以再勾、補到全額；撤回只減回這次補的，不刪那列', async () => {
    const fx = await setup({ paid: 2000 });
    // 恢復停權選不退（#3455 的寫法）：第 3 堂只免 250，第 4 堂問過照收（0）
    const item = await one(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role)
       values ($1, $2, 'adjustment', -1000, '停權沒上的課', 'waive')`,
      [fx.invoice, fx.enrollment],
    );
    for (const [i, amount, whole] of [
      [0, 375, true],
      [1, 375, true],
      [2, 250, false],
    ] as const) {
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole, invoice_id, adjustment_item_id)
         values ($1, $2, $3, 'suspension', $4, $5, $6, $7)`,
        [ctx.orgId, fx.enrollment, fx.sessions[i], amount, whole, fx.invoice, item],
      );
    }
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole, invoice_id)
       values ($1, $2, $3, 'suspension', 0, false, $4)`,
      [ctx.orgId, fx.enrollment, fx.sessions[3], fx.invoice],
    );
    await q("update attendance_records set status = 'absent' where org_id = $1", [ctx.orgId]);
    expect(await state(fx.invoice)).toEqual({ total: 2000, net: 2000 });
    // 改成退：可勾的是還沒免的部分（125＋375＝500）
    const r = await refund(fx.invoice, {
      reason: 'sessions',
      sessionIds: [fx.sessions[2]!, fx.sessions[3]!],
      sessionNotes: { [fx.sessions[2]!]: '改成退', [fx.sessions[3]!]: '改成退' },
    });
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 500, refund: 500 } });
    expect(await state(fx.invoice)).toEqual({ total: 1500, net: 1500 });
    expect((await waivers(fx.enrollment)).map((w) => w.amount)).toEqual([375, 375, 375, 375]);
    expect(await revoke(fx.invoice, actionId(r))).toEqual({ status: 'done' });
    expect((await waivers(fx.enrollment)).map((w) => w.amount)).toEqual([375, 375, 250, 0]);
    expect(await state(fx.invoice)).toEqual({ total: 2000, net: 2000 });
  });

  it('部分不收已經到一堂的份額：補不出差額，不給勾；跟別堂一起勾時試算與寫入只算有差額的', async () => {
    const fx = await setup({ paid: 2625, absent: [2, 3] });
    const item = await one(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role)
       values ($1, $2, 'adjustment', -375, '停權沒上的課', 'waive')`,
      [fx.invoice, fx.enrollment],
    );
    // 第 3 堂部分不收 375（＝一堂份額，例如四捨五入來的），第 4 堂問過照收
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole, invoice_id, adjustment_item_id)
       values ($1, $2, $3, 'suspension', 375, false, $4, $5)`,
      [ctx.orgId, fx.enrollment, fx.sessions[2], fx.invoice, item],
    );
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole, invoice_id)
       values ($1, $2, $3, 'suspension', 0, false, $4)`,
      [ctx.orgId, fx.enrollment, fx.sessions[3], fx.invoice],
    );
    const options = await refundOptions(pool!, {
      orgId: ctx.orgId,
      invoiceId: fx.invoice,
      enrollmentId: null,
      today: TODAY,
      now: NOW,
    });
    const pick = new Map(options!.sessions.map((s) => [s.id, s.pickable]));
    expect([pick.get(fx.sessions[2]!), pick.get(fx.sessions[3]!)]).toEqual([false, true]);
    // 直接打 API 硬勾兩堂：差額 0 的那堂不寫不列，只減有差額的
    const notes = { [fx.sessions[2]!]: '改成退', [fx.sessions[3]!]: '改成退' };
    const r = await refund(fx.invoice, {
      reason: 'sessions',
      sessionIds: [fx.sessions[2]!, fx.sessions[3]!],
      sessionNotes: notes,
    });
    if (r.status !== 'done') throw new Error(r.error);
    expect(r.plan.lowerBy).toBeGreaterThan(0);
    expect(r.plan.lines).toHaveLength(1);
    expect(r.plan.lines.every((l) => l.amount > 0)).toBe(true);
    expect(await state(fx.invoice)).toEqual({
      total: 2625 - r.plan.lowerBy,
      net: 2625 - r.plan.refund,
    });
    expect((await waivers(fx.enrollment)).map((w) => w.amount)).toEqual([375, r.plan.lowerBy]);
    // 只勾差額 0 的那堂＝沒東西可減
    expect(
      await plan(fx.invoice, {
        reason: 'sessions',
        sessionIds: [fx.sessions[2]!],
        sessionNotes: notes,
      }),
    ).toBe('nothing-picked');
  });

  it('撤回：錢沒給家長＝退費一起沖掉；不是最近那筆、之後收過錢都不能撤', async () => {
    const fx = await setup();
    const first = actionId(
      await refund(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[6]!] }),
    );
    const second = actionId(
      await refund(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[7]!] }),
    );
    expect(await revoke(fx.invoice, first)).toEqual({ status: 'blocked', block: 'not-latest' });
    expect(await revoke(fx.invoice, second)).toEqual({ status: 'done' });
    expect(await state(fx.invoice)).toEqual({ total: 2625, net: 2625 });
    await pay(fx.invoice, 100);
    expect(await revoke(fx.invoice, first)).toEqual({ status: 'blocked', block: 'paid-since' });
  });

  it('撤回時錢已經給家長：退費留著，帳單回升、家長要再繳', async () => {
    const fx = await setup();
    const a = actionId(
      await refund(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[7]!] }),
    );
    expect(await revoke(fx.invoice, a, true)).toEqual({ status: 'done' });
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 2625 });
  });

  it('退 4 堂 → 補收 1 堂：帳單 1,875；之後撤回那次退費被擋（不會變 3,375）；作廢重開仍是 1,875', async () => {
    // 作廢要已收淨額 0、重開只給待繳費的報名：用沒繳過的待繳費帳單（這次退費不會退錢，只減帳單）
    const fx = await setup({ paid: 0, status: 'pending_payment' });
    const a = actionId(
      await refund(fx.invoice, { reason: 'sessions', sessionIds: fx.sessions.slice(4) }),
    );
    expect(await state(fx.invoice)).toEqual({ total: 1500, net: 0 });
    expect(await recharge(fx.invoice, fx.enrollment, [fx.sessions[7]!])).toEqual({
      status: 'done',
      amount: 375,
    });
    expect((await state(fx.invoice)).total).toBe(1875);
    expect(await revoke(fx.invoice, a)).toEqual({ status: 'blocked', block: 'recharged-since' });
    const out = await voidInvoice(pool!, {
      orgId: ctx.orgId,
      userId: ctx.userId,
      invoiceId: fx.invoice,
      reason: '重開',
      today: TODAY,
      choice: { kind: 'reopen', amounts: {} },
    });
    expect(out.status).toBe('done');
    const reopened = (out as { reopened: { id: string } }).reopened.id;
    expect((await state(reopened)).total).toBe(1875);
    // 補收的那堂金額 0 也帶過去
    expect((await waivers(fx.enrollment)).map((w) => w.amount)).toEqual([375, 375, 375, 0]);
  });

  it('作廢重開：375、375、250、0 的不收帶到新單，學費沒改仍是 2,000；學費改了照新的每堂重算', async () => {
    const fx = await setup({ paid: 0, status: 'pending_payment' });
    const item = await one(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role)
       values ($1, $2, 'adjustment', -1000, '停權沒上的課', 'waive')`,
      [fx.invoice, fx.enrollment],
    );
    for (const [i, amount, whole] of [
      [0, 375, true],
      [1, 375, true],
      [2, 250, false],
      [3, 0, false],
    ] as const) {
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole, invoice_id, adjustment_item_id)
         values ($1, $2, $3, 'suspension', $4, $5, $6, case when $4 > 0 then $7::uuid end)`,
        [ctx.orgId, fx.enrollment, fx.sessions[i], amount, whole, fx.invoice, item],
      );
    }
    const tuition = (
      await q<{ id: string }>(
        `select id from invoice_items where invoice_id = $1 and type = 'tuition'`,
        [fx.invoice],
      )
    )[0]!.id;
    const reopen = async (invoiceId: string, amounts: Record<string, number>) => {
      const out = await voidInvoice(pool!, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId,
        reason: '重開',
        today: TODAY,
        choice: { kind: 'reopen', amounts },
      });
      if (out.status !== 'done') throw new Error(JSON.stringify(out));
      return (out as { reopened: { id: string } }).reopened.id;
    };
    const same = await reopen(fx.invoice, {});
    expect((await state(same)).total).toBe(2000);
    const newTuition = (
      await q<{ id: string }>(
        `select id from invoice_items where invoice_id = $1 and type = 'tuition'`,
        [same],
      )
    )[0]!.id;
    expect(tuition).not.toBe(newTuition);
    // 學費改成 2,400（一堂 300）：整堂的 300、300，部分免的 250 維持，0 還是 0 → 2,400 − 850
    const cheaper = await reopen(same, { [newTuition]: 2400 });
    expect((await state(cheaper)).total).toBe(1550);
    expect((await waivers(fx.enrollment)).map((w) => w.amount)).toEqual([300, 300, 250, 0]);
  });

  it('退教材整項、退還沒吃的餐（連訂餐取消）；撤回時還沒過的餐訂回', async () => {
    const fx = await setup({ paid: 3800, extra: [['misc', 800, '講義']] });
    const misc = (
      await q<{ id: string }>(
        `select id from invoice_items where invoice_id = $1 and type = 'misc'`,
        [fx.invoice],
      )
    )[0]!.id;
    const r = await refund(fx.invoice, { reason: 'item', itemId: misc });
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 800, refund: 800 } });
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 3000 });
    // 同一項不能退第二次（原明細金額沒變，退的是另一筆負明細）；選項也不再列它
    expect(await plan(fx.invoice, { reason: 'item', itemId: misc })).toBe('item-not-refundable');
    const listed = async () =>
      (await refundOptions(pool!, {
        orgId: ctx.orgId,
        invoiceId: fx.invoice,
        enrollmentId: null,
        today: TODAY,
        now: NOW,
      }))!.items.map((i) => i.id);
    expect(await listed()).not.toContain(misc);
    // 撤回之後才又能退
    expect(await revoke(fx.invoice, actionId(r))).toEqual({ status: 'done' });
    expect(await listed()).toContain(misc);
    expect(await plan(fx.invoice, { reason: 'item', itemId: misc })).toMatchObject({
      lowerBy: 800,
    });
    actionId(await refund(fx.invoice, { reason: 'item', itemId: misc }));
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 3000 });

    // 餐費 2 餐：11/25 吃過了、12/2 還沒到 → 只退 12/2 那餐
    const meal = await one(
      `insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 200)`,
      [fx.invoice],
    );
    for (const date of ['2026-11-25', '2026-12-02']) {
      await q(
        `insert into meal_records (org_id, student_id, meal_date, ordered, chargeable, unit_price, invoice_item_id)
         values ($1, $2, $3, true, true, 100, $4)`,
        [ctx.orgId, ctx.student, date, meal],
      );
    }
    await pay(fx.invoice, 200);
    const m = actionId(await refund(fx.invoice, { reason: 'item', itemId: meal }));
    expect(await state(fx.invoice)).toEqual({ total: 3100, net: 3100 });
    const ordered = () =>
      q<{ date: string; ordered: boolean }>(
        `select meal_date::text as date, ordered from meal_records where student_id = $1 order by meal_date`,
        [ctx.student],
      );
    expect(await ordered()).toEqual([
      { date: '2026-11-25', ordered: true },
      { date: '2026-12-02', ordered: false },
    ]);
    expect(await revoke(fx.invoice, m)).toEqual({ status: 'done' });
    expect(await ordered()).toEqual([
      { date: '2026-11-25', ordered: true },
      { date: '2026-12-02', ordered: true },
    ]);
    expect(await state(fx.invoice)).toEqual({ total: 3200, net: 3200 });
  });

  it('收錯了：已收的全退，帳單回到該繳的金額', async () => {
    const fx = await setup({ paid: 1000 });
    const r = await refund(fx.invoice, { reason: 'mistake' });
    expect(r).toMatchObject({ status: 'done', plan: { refund: 1000, lowerBy: 0 } });
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 0 });
    const options = await refundOptions(pool!, {
      orgId: ctx.orgId,
      invoiceId: fx.invoice,
      enrollmentId: null,
      today: TODAY,
      now: NOW,
    });
    expect(options!.actions).toMatchObject([{ reason: 'mistake', amount: 1000, block: null }]);
  });

  it('不收了 2,250 之後立刻退班：沒有要再收、也沒有可退（不收的明細不再按比例縮）', async () => {
    const fx = await setup({ present: 2 });
    actionId(await refund(fx.invoice, { reason: 'sessions', sessionIds: fx.sessions.slice(2) }));
    expect(await state(fx.invoice)).toEqual({ total: 750, net: 750 });
    const quote = await planSettlement(pool!, {
      orgId: ctx.orgId,
      enrollmentId: fx.enrollment,
      today: TODAY,
      now: '12:00',
      lastDay: NOV[1]!,
    });
    if (!quote.ok) throw new Error(JSON.stringify(quote));
    // 修前：750 的帳單按比例縮成「上過的值 188」→ 誤報可退 562
    expect(quote.plan.open).toEqual([]);
    expect(quote.plan.refundable).toEqual([]);
  });
});
