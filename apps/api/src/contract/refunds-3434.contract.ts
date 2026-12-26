import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { withTx } from '../lib/pg-tx';
import { rechargeSessionsInTx, revokeRefundInTx } from '../lib/refund-revoke';
import { commitRefundInTx, planRefund, refundOptions, type RefundRequest } from '../lib/refunds';
import { releaseWaiversOnVoid } from '../lib/session-waivers';
import { previewReopen, voidInvoice } from '../lib/void-invoice';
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
      `insert into invoices (org_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, '2026-11-01', '2026-11-10', $3)`,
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
      `insert into invoices (org_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, '2026-11-01', '2026-11-10', $3)`,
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
    q<{ amount: number; whole: boolean; source: string }>(
      `select w.amount, w.whole, w.source::text as source from session_waivers w
         left join sessions s on s.id = w.session_id
        where w.enrollment_id = $1 order by s.session_date`,
      [enrollment],
    );
  /** 送出前先試算，帶畫面上的金額（同前端）；`expected` 給了就用它（測 stale） */
  const refund = async (
    invoice: string,
    request: RefundRequest,
    expected?: { lowerBy: number; refund: number },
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
        expected: { lowerBy: preview.lowerBy, refund: preview.refund },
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
    const fx = await setup({ paid: 4300, extra: [['misc', 800, '講義']] });
    // 有多繳時教材也不能退：先退多繳的
    expect(
      await plan(fx.invoice, { reason: 'item', itemId: await itemOf(fx.invoice, 'misc') }),
    ).toBe('overpaid-only');
    const p = await plan(fx.invoice, { reason: 'overpaid' });
    expect(p).toMatchObject({ refund: 500, lowerBy: 0 });
    // 有多繳時不能選別的原因：先退多繳的
    expect(await plan(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[5]!] })).toBe(
      'overpaid-only',
    );
    actionId(await refund(fx.invoice, { reason: 'overpaid' }));
    expect(await state(fx.invoice)).toEqual({ total: 3800, net: 3800 });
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
    const same = (await reopen(fx.invoice)).id;
    expect((await state(same)).total).toBe(2000);
    const newTuition = (
      await q<{ id: string }>(
        `select id from invoice_items where invoice_id = $1 and type = 'tuition'`,
        [same],
      )
    )[0]!.id;
    expect(tuition).not.toBe(newTuition);
    // 學費改成 2,400（一堂 300）：整堂的 300、300，部分免的 250 維持，0 還是 0 → 2,400 − 850
    const cheaper = (await reopen(same, { [newTuition]: 2400 })).id;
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

    // 餐費 3 餐：11/25 吃過了、11/30 是今天、12/2 還沒到 → 只退 12/2 那餐（今天的不退）
    const meal = await one(
      `insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 300)`,
      [fx.invoice],
    );
    for (const date of ['2026-11-25', TODAY, '2026-12-02']) {
      await q(
        `insert into meal_records (org_id, student_id, meal_date, ordered, chargeable, unit_price, invoice_item_id)
         values ($1, $2, $3, true, true, 100, $4)`,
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
    expect(await revoke(fx.invoice, m)).toEqual({ status: 'done' });
    expect((await ordered()).map((r) => r.ordered)).toEqual([true, true, true]);
    expect(await state(fx.invoice)).toEqual({ total: 3300, net: 3300 });

    // 撤回時那餐已經過了：不訂回、也不收（退費沖掉後多繳的 100 留給「退多繳」）
    const late = actionId(await mealRefund());
    expect(await revoke(fx.invoice, late, false, '2026-12-03')).toEqual({ status: 'done' });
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
        `insert into meal_records (org_id, student_id, meal_date, ordered, chargeable, unit_price, invoice_item_id)
         values ($1, $2, $3, true, true, 100, $4)`,
        [ctx.orgId, ctx.student, date, meal],
      );
    }
    const m = actionId(await refund(fx.invoice, { reason: 'item', itemId: meal }));
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 3000 });
    // 12/2 又訂回、開進另一張
    const other = await one(
      `insert into invoices (org_id, student_id, issued_at, due_date, created_by)
       values ($1, $2, '2026-11-30', '2026-12-10', $3)`,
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
    expect(await revoke(fx.invoice, m)).toEqual({ status: 'done' });
    // 只有 12/4 那餐訂回這張、加 100；12/2 留在別張（退費沖掉，這張多繳 100）
    expect(await state(fx.invoice)).toEqual({ total: 3100, net: 3200 });
    expect(
      await q(
        `select meal_date::text as date, invoice_item_id = $2 as here from meal_records
          where student_id = $1 order by meal_date`,
        [ctx.student, meal],
      ),
    ).toEqual([
      { date: '2026-12-02', here: false },
      { date: '2026-12-04', here: true },
    ]);
  });

  it('退過 800 講義的人上到一半退班：可退 1,500（退講義的負明細跟講義一樣不掛班）', async () => {
    const fx = await setup({ paid: 3800, present: 4, extra: [['misc', 800, '講義']] });
    const misc = (
      await q<{ id: string }>(
        `select id from invoice_items where invoice_id = $1 and type = 'misc'`,
        [fx.invoice],
      )
    )[0]!.id;
    actionId(await refund(fx.invoice, { reason: 'item', itemId: misc }));
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 3000 });
    const quote = await planSettlement(pool!, {
      orgId: ctx.orgId,
      enrollmentId: fx.enrollment,
      today: TODAY,
      now: '12:00',
      lastDay: NOV[3]!,
    });
    if (!quote.ok) throw new Error(JSON.stringify(quote));
    // 修前：退費負明細被當成「不收」扣掉，只算可退 700
    expect(quote.plan.refundable.map((i) => i.refund)).toEqual([1500]);
    // 上到第 7 堂才退：可退 375
    const late = await planSettlement(pool!, {
      orgId: ctx.orgId,
      enrollmentId: fx.enrollment,
      today: TODAY,
      now: '12:00',
      lastDay: NOV[6]!,
    });
    if (!late.ok) throw new Error(JSON.stringify(late));
    expect(late.plan.refundable.map((i) => i.refund)).toEqual([375]);
  });

  it('堂數制有折扣：8 堂 4,000 折 800、實繳 3,200，上 2 堂退 6 堂＝2,400；超過剩下的擋；收回堂數、撤回還回去', async () => {
    const fx = await setupPack({ packs: [[8, 4000]], discount: -800, paid: 3200, present: 2 });
    const req = (packCount: number): RefundRequest => ({
      reason: 'sessions',
      enrollmentId: fx.enrollment,
      packCount,
    });
    expect((await options(fx.invoice))!.packRemaining).toBe(6);
    expect(await plan(fx.invoice, req(7))).toBe('pack-exceeds');
    const r = await refund(fx.invoice, req(6));
    // 修前：照原價一堂 500 → 退 3,000，上過的 2 堂只收到 200
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 2400, refund: 2400 } });
    expect(await state(fx.invoice)).toEqual({ total: 800, net: 800 });
    expect(await released(fx.packs)).toEqual([6]);
    expect((await options(fx.invoice))!.packRemaining).toBe(0);
    expect(await revoke(fx.invoice, actionId(r))).toEqual({ status: 'done' });
    expect(await released(fx.packs)).toEqual([0]);
    expect(await state(fx.invoice)).toEqual({ total: 3200, net: 3200 });
  });

  it('堂數制的上限：退 4 堂後加折扣 800，再退剩下 4 堂只能減到 0（照份額會減成負的）', async () => {
    const fx = await setupPack({ packs: [[8, 4000]], paid: 0, present: 0 });
    const req = (packCount: number): RefundRequest => ({
      reason: 'sessions',
      enrollmentId: fx.enrollment,
      packCount,
    });
    actionId(await refund(fx.invoice, req(4)));
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, note) values ($1, 'adjustment', -800, $2, '補給的折扣')`,
      [fx.invoice, fx.enrollment],
    );
    expect((await state(fx.invoice)).total).toBe(1200);
    // 淨額 3,200、已不收 2,000 → 上限 1,200（照份額是 1,600）
    const r = await refund(fx.invoice, req(4));
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 1200, refund: 0 } });
    expect((await state(fx.invoice)).total).toBe(0);
  });

  it('堂數制同一張買兩包：從最後買的那包收回（照那包的每堂金額）', async () => {
    // 先買 5 堂 2,000（一堂 400）、再買 5 堂 2,500（一堂 500）；上過 2 堂從先買的扣
    const fx = await setupPack({
      packs: [
        [5, 2000],
        [5, 2500],
      ],
      paid: 4500,
      present: 2,
    });
    const r = await refund(fx.invoice, {
      reason: 'sessions',
      enrollmentId: fx.enrollment,
      packCount: 3,
    });
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 1500 } });
    expect(await released(fx.packs)).toEqual([0, 3]);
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
  it('每堂金額：算進這班的折扣；有補課那堂不進分母', async () => {
    const fx = await setup({ present: 0, paid: 2400 });
    await q(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, note) values ($1, $2, 'adjustment', -600, '兄弟姊妹')`,
      [fx.invoice, fx.enrollment],
    );
    // 補第 1 堂的補課（11/20）：不是這期的一堂
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, makeup_for_session_id)
       values ($1, $2, '2026-11-20', '10:00', '11:00', 'scheduled', 'unassigned', $3)`,
      [ctx.orgId, ctx.klass, fx.sessions[0]],
    );
    // 2,400 ÷ 8 ＝ 300（不算折扣是 375；補課進分母是 267）
    expect(
      await plan(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[5]!] }),
    ).toMatchObject({ lowerBy: 300 });
  });

  it('報名中途結束：分母只算到結束那天；還沒到的課不能勾', async () => {
    // 結束日 11/13（第 6 堂），「今天」11/10：還沒結束
    const fx = await setup({ present: 0, effectiveTo: '2026-11-13' });
    const today = '2026-11-10';
    const now = new Date('2026-11-10T12:00:00+08:00');
    // 3,000 ÷ 6 ＝ 500（不看結束日是 375）
    expect(
      await plan(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[3]!] }, today, now),
    ).toMatchObject({ lowerBy: 500 });
    expect(
      await plan(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[4]!] }, today, now),
    ).toBe('session-not-pickable');
  });

  it('結束日當天還不算結束；過了結束日、已退班都只能退教材餐費或收錯了', async () => {
    const fx = await setup({ present: 0, effectiveTo: TODAY });
    const pick = { reason: 'sessions' as const, sessionIds: [fx.sessions[5]!] };
    expect(await plan(fx.invoice, pick)).toMatchObject({ lowerBy: 375 });
    expect(await plan(fx.invoice, pick, '2026-12-01')).toBe('ended');
    await q('update enrollments set effective_to = null, status = $2 where id = $1', [
      fx.enrollment,
      'withdrawal',
    ]);
    expect(await plan(fx.invoice, pick)).toBe('ended');
  });

  it('一張帳單兩班：沒選哪一班要擋', async () => {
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
    expect(await plan(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[5]!] })).toBe(
      'pick-enrollment',
    );
    // 不只勾堂：收錯了全退也要先選班（退費紀錄記在哪一班）
    expect(await plan(fx.invoice, { reason: 'mistake' })).toBe('pick-enrollment');
    expect(
      await plan(fx.invoice, {
        reason: 'sessions',
        enrollmentId: fx.enrollment,
        sessionIds: [fx.sessions[5]!],
      }),
    ).toMatchObject({ lowerBy: 375 });
  });

  it('退的總額以剩下的學費為上限：不收後又加折扣、補收過再勾，都不會退超過', async () => {
    // 退 4 堂（1,500）→ 加折扣 600 → 退掉多繳：帳單剩 900；再退剩下 4 堂只能退 900（照份額是 1,200）
    const fx = await setup({ present: 0 });
    actionId(await refund(fx.invoice, { reason: 'sessions', sessionIds: fx.sessions.slice(0, 4) }));
    await q(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, note) values ($1, $2, 'adjustment', -600, '補給的折扣')`,
      [fx.invoice, fx.enrollment],
    );
    actionId(await refund(fx.invoice, { reason: 'overpaid' }));
    expect(await state(fx.invoice)).toEqual({ total: 900, net: 900 });
    const r = await refund(fx.invoice, { reason: 'sessions', sessionIds: fx.sessions.slice(4) });
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 900, refund: 900 } });
    expect(await state(fx.invoice)).toEqual({ total: 0, net: 0 });
  });

  it('上限的尾差：1,001 元退 4 堂、補收第 1 堂再全退，剛好退到 0（照份額會多 1 元）', async () => {
    const fx = await setup({ present: 0, fee: 1001, paid: 1001 });
    // 份額 125、125、125、126
    actionId(await refund(fx.invoice, { reason: 'sessions', sessionIds: fx.sessions.slice(0, 4) }));
    expect(await recharge(fx.invoice, fx.enrollment, [fx.sessions[0]!])).toMatchObject({
      status: 'done',
      amount: 125,
    });
    expect(await state(fx.invoice)).toEqual({ total: 625, net: 500 });
    const r = await refund(fx.invoice, {
      reason: 'sessions',
      sessionIds: [fx.sessions[0]!, ...fx.sessions.slice(4)],
    });
    expect(r).toMatchObject({ status: 'done', plan: { lowerBy: 625, refund: 500 } });
    expect(await state(fx.invoice)).toEqual({ total: 0, net: 0 });
  });

  it('停課決定照收的那堂（0 元停課列）：退費視窗勾不到、試算回錯，金額仍是 0', async () => {
    const fx = await setup({ present: 0, paid: 3000 });
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole, invoice_id)
       values ($1, $2, $3, 'class_cancel', 0, false, $4)`,
      [ctx.orgId, fx.enrollment, fx.sessions[5], fx.invoice],
    );
    const o = (await options(fx.invoice))!;
    expect(o.sessions.find((s) => s.id === fx.sessions[5])).toMatchObject({
      pickable: false,
      classCancel: true,
      waivedAmount: 0,
    });
    expect(o.sessions.find((s) => s.id === fx.sessions[4])).toMatchObject({
      pickable: true,
      classCancel: false,
    });
    expect(await plan(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[5]!] })).toBe(
      'session-class-cancel',
    );
    expect(
      await q('select amount, whole from session_waivers where session_id = $1', [fx.sessions[5]]),
    ).toEqual([{ amount: 0, whole: false }]);
    expect(await state(fx.invoice)).toEqual({ total: 3000, net: 3000 });
  });

  it('送出時金額跟畫面上不同（視窗開著時有人改過帳）：stale、什麼都沒寫', async () => {
    const fx = await setup({ present: 0, paid: 0 });
    const pick: RefundRequest = { reason: 'sessions', sessionIds: [fx.sessions[5]!] };
    const seen = await plan(fx.invoice, pick);
    if (typeof seen === 'string') throw new Error(seen);
    await q(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, note) values ($1, $2, 'adjustment', -800, '同事剛加的折扣')`,
      [fx.invoice, fx.enrollment],
    );
    expect(await refund(fx.invoice, pick, seen)).toEqual({ status: 'error', error: 'stale' });
    expect(await waivers(fx.enrollment)).toEqual([]);
  });

  it('只減帳單的兩筆同時送：第二筆等第一筆寫完再重算（份額變了就 stale），不會兩筆都照舊份額寫', async () => {
    // 1,001 元：先免 3 堂，下一堂份額 126、再下一堂 125
    const fx = await setup({ present: 0, fee: 1001, paid: 0 });
    actionId(await refund(fx.invoice, { reason: 'sessions', sessionIds: fx.sessions.slice(0, 3) }));
    const a: RefundRequest = { reason: 'sessions', sessionIds: [fx.sessions[4]!] };
    const b: RefundRequest = { reason: 'sessions', sessionIds: [fx.sessions[5]!] };
    const seenB = await plan(fx.invoice, b);
    if (typeof seenB === 'string') throw new Error(seenB);
    expect(seenB.lowerBy).toBe(126);
    const first = await pool!.connect();
    try {
      await first.query('begin');
      const seenA = await plan(fx.invoice, a);
      if (typeof seenA === 'string') throw new Error(seenA);
      expect(
        await commitRefundInTx(first, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          invoiceId: fx.invoice,
          request: a,
          method: 'cash',
          paidAt: TODAY,
          note: null,
          today: TODAY,
          now: NOW,
          expected: { lowerBy: seenA.lowerBy, refund: seenA.refund },
        }),
      ).toMatchObject({ status: 'done' });
      // 第一筆還沒 commit：第二筆要等帳單鎖
      const second = refund(fx.invoice, b, seenB);
      await new Promise((r) => setTimeout(r, 400));
      await first.query('commit');
      expect(await second).toEqual({ status: 'error', error: 'stale' });
    } finally {
      first.release();
    }
    expect((await state(fx.invoice)).total).toBe(1001 - 375 - 126);
  });

  it('撤回：退費之後才退班的擋；先退班、同一天再退多繳的可以撤', async () => {
    const fx = await setup({ present: 0 });
    const a = actionId(
      await refund(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[7]!] }),
    );
    await q("update enrollments set status = 'withdrawal', status_changed_at = $2 where id = $1", [
      fx.enrollment,
      TODAY,
    ]);
    expect(await revoke(fx.invoice, a)).toEqual({ status: 'blocked', block: 'withdrawn-since' });

    // 另一位：同一天先退班、再退多繳
    await clear();
    const fy = await setup({ paid: 3500 });
    await q("update enrollments set status = 'withdrawal', status_changed_at = $2 where id = $1", [
      fy.enrollment,
      TODAY,
    ]);
    const b = await refund(fy.invoice, { reason: 'withdrawn' });
    expect(b).toMatchObject({ status: 'done', plan: { reason: 'withdrawn', refund: 500 } });
    expect(await revoke(fy.invoice, actionId(b))).toEqual({ status: 'done' });
  });

  it('作廢之後：撤回、補收都擋（這張已作廢）', async () => {
    const fx = await setup({ paid: 0, present: 0 });
    const a = actionId(
      await refund(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[7]!] }),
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

  it('補收：停課退的、退班不收的不能在這裡補收', async () => {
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
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole, invoice_id, adjustment_item_id)
         values ($1, $2, $3, $4, 375, true, $5, $6)`,
        [ctx.orgId, fx.enrollment, fx.sessions[i], source, fx.invoice, item],
      );
    }
    expect(await recharge(fx.invoice, fx.enrollment, [fx.sessions[6]!])).toEqual({
      status: 'blocked',
      block: 'class-cancel',
    });
    expect(await recharge(fx.invoice, fx.enrollment, [fx.sessions[7]!])).toEqual({
      status: 'blocked',
      block: 'withdrawn',
    });
    expect((await state(fx.invoice)).total).toBe(2250);
  });

  it('作廢重開：退過的教材在新單仍不能再退；扣完 0 元轉正式', async () => {
    const fx = await setup({
      paid: 0,
      present: 0,
      status: 'pending_payment',
      extra: [['misc', 800, '講義']],
    });
    actionId(
      await refund(fx.invoice, { reason: 'item', itemId: await itemOf(fx.invoice, 'misc') }),
    );
    actionId(await refund(fx.invoice, { reason: 'sessions', sessionIds: fx.sessions }));
    expect((await state(fx.invoice)).total).toBe(0);
    const next = await reopen(fx.invoice);
    expect((await state(next.id)).total).toBe(0);
    const misc = await itemOf(next.id, 'misc');
    expect(await plan(next.id, { reason: 'item', itemId: misc })).toBe('item-not-refundable');
    expect((await options(next.id))!.items.map((i) => i.id)).not.toContain(misc);
    expect(next.activated).toHaveLength(1);
    expect(
      (
        await q<{ status: string }>(
          'select status::text as status from enrollments where id = $1',
          [fx.enrollment],
        )
      )[0]!.status,
    ).toBe('active');
  });

  it('作廢重開的合計試算：不收 2 堂、學費改 2,400 → 1,800（照新的每堂重算），試算什麼都沒寫', async () => {
    const fx = await setup({ paid: 0, present: 0, status: 'pending_payment' });
    actionId(await refund(fx.invoice, { reason: 'sessions', sessionIds: fx.sessions.slice(6) }));
    const tuition = await itemOf(fx.invoice, 'tuition');
    const invoices = () =>
      q('select id, voided_at from invoices where org_id = $1 order by created_at', [ctx.orgId]);
    const before = await invoices();
    expect(
      await previewReopen(pool!, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: fx.invoice,
        today: TODAY,
        amounts: { [tuition]: 2400 },
      }),
    ).toEqual({ status: 'ok', total: 1800 });
    expect(await invoices()).toEqual(before);
    const next = await reopen(fx.invoice, { [tuition]: 2400 });
    expect((await state(next.id)).total).toBe(1800);
  });

  it('作廢重開：學費改低到不收的比新學費多（每堂四捨五入）要擋，不開負的帳單', async () => {
    const fx = await setup({ paid: 0, present: 0, status: 'pending_payment' });
    const item = await one(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role)
       values ($1, $2, 'adjustment', -3000, '停權', 'waive')`,
      [fx.invoice, fx.enrollment],
    );
    // 8 堂都部分不收 375：學費改 2,005 → 每堂上限 251，8 × 251 ＝ 2,008 > 2,005
    for (const session of fx.sessions) {
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole, invoice_id, adjustment_item_id)
         values ($1, $2, $3, 'suspension', 375, false, $4, $5)`,
        [ctx.orgId, fx.enrollment, session, fx.invoice, item],
      );
    }
    const out = await voidInvoice(pool!, {
      orgId: ctx.orgId,
      userId: ctx.userId,
      invoiceId: fx.invoice,
      reason: '重開',
      today: TODAY,
      choice: { kind: 'reopen', amounts: { [await itemOf(fx.invoice, 'tuition')]: 2005 } },
    });
    expect(out).toEqual({ status: 'bad-amounts' });
    expect(
      (
        await q<{ voided_at: string | null }>('select voided_at from invoices where id = $1', [
          fx.invoice,
        ])
      )[0]!.voided_at,
    ).toBeNull();
  });

  it('堂數制作廢重開：不收的金額照帶（跟著那一包），新單一樣減', async () => {
    const fx = await setupPack({
      packs: [[8, 4000]],
      paid: 0,
      present: 0,
      status: 'pending_payment',
    });
    actionId(
      await refund(fx.invoice, { reason: 'sessions', enrollmentId: fx.enrollment, packCount: 2 }),
    );
    expect((await state(fx.invoice)).total).toBe(3000);
    const next = await reopen(fx.invoice);
    expect((await state(next.id)).total).toBe(3000);
    expect(await released(fx.packs)).toEqual([2]);
  });

  it('堂數制退過堂的帳單單純作廢：被擋（HAS_SESSION_PACK），不收列留在原單（堂數制不改回未開單）', async () => {
    const fx = await setupPack({ packs: [[8, 4000]], paid: 0, present: 0 });
    actionId(
      await refund(fx.invoice, { reason: 'sessions', enrollmentId: fx.enrollment, packCount: 2 }),
    );
    expect(
      await voidInvoice(pool!, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: fx.invoice,
        reason: '開錯了',
        today: TODAY,
        choice: null,
      }),
    ).toMatchObject({ status: 'blocked', reason: 'HAS_SESSION_PACK' });
    expect(
      await q('select invoice_id from session_waivers where enrollment_id = $1', [fx.enrollment]),
    ).toEqual([{ invoice_id: fx.invoice }]);
  });

  it('改回未開單遇到堂數制的不收列：丟錯、什麼都沒改（不該發生，前面要先擋）', async () => {
    const fx = await setupPack({ packs: [[8, 4000]], paid: 0, present: 0 });
    actionId(
      await refund(fx.invoice, { reason: 'sessions', enrollmentId: fx.enrollment, packCount: 2 }),
    );
    await expect(
      releaseWaiversOnVoid(pool!, { orgId: ctx.orgId, invoiceIds: [fx.invoice] }),
    ).rejects.toThrow('堂數制的不收列');
    expect(
      await q('select invoice_id from session_waivers where enrollment_id = $1', [fx.enrollment]),
    ).toEqual([{ invoice_id: fx.invoice }]);
  });

  it('單純作廢（不重開）：不收改回還沒開單，金額不動、0 的也清', async () => {
    const fx = await setup({ paid: 0, present: 0 });
    actionId(await refund(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[6]!] }));
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, whole, invoice_id)
       values ($1, $2, $3, 'suspension', 0, false, $4)`,
      [ctx.orgId, fx.enrollment, fx.sessions[7], fx.invoice],
    );
    expect(
      await voidInvoice(pool!, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: fx.invoice,
        reason: '開錯了',
        today: TODAY,
        choice: null,
      }),
    ).toMatchObject({ status: 'done', reopened: null });
    expect(
      await q(
        `select amount, whole, invoice_id, adjustment_item_id from session_waivers where enrollment_id = $1 order by amount desc`,
        [fx.enrollment],
      ),
    ).toEqual([
      { amount: 375, whole: true, invoice_id: null, adjustment_item_id: null },
      { amount: 0, whole: false, invoice_id: null, adjustment_item_id: null },
    ]);
  });

  it('移除待繳費報名（同張還有講義）：那班的不收一起拿掉，不會 500', async () => {
    const fx = await setup({
      paid: 0,
      present: 0,
      status: 'pending_payment',
      extra: [['misc', 800, '講義']],
    });
    actionId(await refund(fx.invoice, { reason: 'sessions', sessionIds: [fx.sessions[7]!] }));
    const out = await voidInvoice(pool!, {
      orgId: ctx.orgId,
      userId: ctx.userId,
      invoiceId: fx.invoice,
      reason: '不報了',
      today: TODAY,
      choice: { kind: 'remove' },
    });
    expect(out).toMatchObject({ status: 'done' });
    expect(await waivers(fx.enrollment)).toEqual([]);
  });
});
