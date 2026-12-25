import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { deriveInvoiceStatus } from '../lib/invoice-status';
import { recordPayment } from '../lib/record-payment';
import { changeRefundDisposition, type RefundDisposition } from '../lib/refund-disposition';

/**
 * #3297 R22（擁有者 12-25）：退費之後選「不收了」或「收錯了，要重收」，對真的 Postgres 跑。
 *
 * - 不收了：同一張帳單補一列負 adjustment（`refund_payment_id` 指回那筆退費），帳單留著、狀態繳清
 * - 收錯了要重收：不補，帳單回到待繳
 * - 只退多繳的部分不問；多班要選哪一班；堂數制一起扣堂（`session_packs.released_count`）
 * - 選錯可改選，還原堂數；之後又收過款就不能改
 * 自己建 org、測完刪掉（只借一個既有 ba_user 當記錄人：c2 不寫 ba_*）。
 */

const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB ? describe : describe.skip;

run('退費之後帳單怎麼辦（#3297 R22）', () => {
  const pool = new Pool({ connectionString: DB });
  const orgs: string[] = [];
  let userId = '';

  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, params)).rows;
  const one = async (sql: string, params: unknown[]) =>
    (await q<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id;

  /** 一個 org、一班、一個學生；`classes` 個報名（同一位學生），每個一列明細 */
  async function setup(opts: { classes?: number; amount?: number; pack?: number } = {}) {
    const { classes = 1, amount = 3000, pack } = opts;
    const orgId = await one(`INSERT INTO organizations (name) VALUES ($1)`, [
      `c3297-${randomUUID()}`,
    ]);
    orgs.push(orgId);
    const campusId = await one(`INSERT INTO campuses (org_id, name) VALUES ($1, 'x')`, [orgId]);
    const subjectId = await one(`INSERT INTO subjects (org_id, name) VALUES ($1, 'x')`, [orgId]);
    const courseId = await one(
      `INSERT INTO courses (org_id, campus_id, subject_id, name) VALUES ($1, $2, $3, 'x')`,
      [orgId, campusId, subjectId],
    );
    const studentId = await one(
      `INSERT INTO students (org_id, name, grade) VALUES ($1, '小明', 'J1')`,
      [orgId],
    );
    const invoiceId = await one(`INSERT INTO invoices (org_id, student_id) VALUES ($1, $2)`, [
      orgId,
      studentId,
    ]);
    const enrollments: string[] = [];
    for (let i = 0; i < classes; i++) {
      const classId = await one(
        `INSERT INTO classes (org_id, campus_id, course_id, name) VALUES ($1, $2, $3, $4)`,
        [orgId, campusId, courseId, `班${i + 1}`],
      );
      const enrollmentId = await one(
        `INSERT INTO enrollments (org_id, class_id, student_id, status, effective_from, billing_mode)
         VALUES ($1, $2, $3, 'active', '2026-10-01', $4)`,
        [orgId, classId, studentId, pack ? 'session_pack' : 'monthly'],
      );
      const itemId = await one(
        `INSERT INTO invoice_items (invoice_id, type, enrollment_id, amount) VALUES ($1, $2, $3, $4)`,
        [invoiceId, pack ? 'session_pack' : 'tuition', enrollmentId, amount],
      );
      if (pack) {
        await q(
          `INSERT INTO session_packs (org_id, enrollment_id, purchased_count, invoice_item_id)
           VALUES ($1, $2, $3, $4)`,
          [orgId, enrollmentId, pack, itemId],
        );
      }
      enrollments.push(enrollmentId);
    }
    return { orgId, invoiceId, enrollments };
  }

  const pay = (
    orgId: string,
    invoiceId: string,
    amount: number,
    kind: 'payment' | 'refund' = 'payment',
    extra: {
      disposition?: RefundDisposition;
      enrollmentId?: string;
      releasedSessions?: number;
    } = {},
  ) =>
    recordPayment(pool, {
      orgId,
      userId,
      invoiceId,
      kind,
      amount,
      method: 'cash',
      paidAt: '2026-12-25',
      proofPath: null,
      note: null,
      today: '2026-12-25',
      disposition: extra.disposition ?? null,
      enrollmentId: extra.enrollmentId ?? null,
      releasedSessions: extra.releasedSessions ?? null,
    });

  /** 帳單推導狀態與應繳（明細合計） */
  async function state(invoiceId: string) {
    const items = (
      await q<{ amount: string }>(`SELECT amount FROM invoice_items WHERE invoice_id = $1`, [
        invoiceId,
      ])
    ).map((r) => ({ amount: Number(r.amount) }));
    const payments = (
      await q<{ kind: 'payment' | 'refund'; amount: string }>(
        `SELECT kind, amount FROM payment_records WHERE invoice_id = $1`,
        [invoiceId],
      )
    ).map((r) => ({ kind: r.kind, amount: Number(r.amount) }));
    return {
      status: deriveInvoiceStatus(items, payments, false),
      total: items.reduce((s, i) => s + i.amount, 0),
    };
  }
  const waivedRows = (invoiceId: string) =>
    q<{
      amount: string;
      note: string;
      enrollment_id: string | null;
      released_sessions: number | null;
    }>(
      `SELECT amount, note, enrollment_id, released_sessions FROM invoice_items
        WHERE invoice_id = $1 AND refund_payment_id IS NOT NULL`,
      [invoiceId],
    );
  const released = async (enrollmentId: string) =>
    (
      await q<{ released_count: number }>(
        `SELECT released_count FROM session_packs WHERE enrollment_id = $1`,
        [enrollmentId],
      )
    )[0]!.released_count;
  const refundCount = async (invoiceId: string) =>
    (
      await q<{ n: number }>(
        `SELECT count(*)::int n FROM payment_records WHERE invoice_id = $1 AND kind = 'refund'`,
        [invoiceId],
      )
    )[0]!.n;

  beforeAll(async () => {
    userId = (
      await q<{ id: string }>(
        `SELECT id FROM ba_user WHERE email LIKE '%@demo.clessia.app' ORDER BY email LIMIT 1`,
      )
    )[0]!.id;
  });
  afterAll(async () => {
    if (orgs.length) {
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        await db.query('SET LOCAL session_replication_role = replica');
        await db.query(`DELETE FROM session_packs WHERE org_id = ANY($1)`, [orgs]);
        await db.query(
          `DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE org_id = ANY($1))`,
          [orgs],
        );
        for (const t of [
          'payment_records',
          'invoices',
          'enrollments',
          'students',
          'classes',
          'courses',
          'subjects',
          'campuses',
        ]) {
          await db.query(`DELETE FROM ${t} WHERE org_id = ANY($1)`, [orgs]);
        }
        await db.query(`DELETE FROM organizations WHERE id = ANY($1)`, [orgs]);
        await db.query('COMMIT');
      } finally {
        db.release();
      }
    }
    await pool.end();
  });

  it('全額退、不收了：補一列 −3,000「已退費，不用再繳」，帳單留著、繳清、應繳 0', async () => {
    const { orgId, invoiceId, enrollments } = await setup();
    await pay(orgId, invoiceId, 3000);

    const r = await pay(orgId, invoiceId, 3000, 'refund', { disposition: 'waive' });

    expect(r).toMatchObject({ status: 'done', waived: { amount: 3000, releasedSessions: 0 } });
    expect(await waivedRows(invoiceId)).toEqual([
      {
        amount: '-3000',
        note: '已退費，不用再繳',
        enrollment_id: enrollments[0],
        released_sessions: null,
      },
    ]);
    expect(await state(invoiceId)).toEqual({ status: 'paid', total: 0 });
  });

  it('部分退、收錯了要重收：不補明細，帳單回到部分繳（應繳不變）', async () => {
    const { orgId, invoiceId } = await setup();
    await pay(orgId, invoiceId, 3000);

    const r = await pay(orgId, invoiceId, 1000, 'refund', { disposition: 'recollect' });

    expect(r).toMatchObject({ status: 'done' });
    expect(r).not.toHaveProperty('waived');
    expect(await waivedRows(invoiceId)).toEqual([]);
    expect(await state(invoiceId)).toEqual({ status: 'partial', total: 3000 });
  });

  it('退完還欠錢沒選 → disposition-required，退費沒寫', async () => {
    const { orgId, invoiceId } = await setup();
    await pay(orgId, invoiceId, 3000);

    expect(await pay(orgId, invoiceId, 1000, 'refund')).toEqual({
      status: 'disposition-required',
    });
    expect(await refundCount(invoiceId)).toBe(0);
  });

  it('只退多繳的部分（退完仍繳清）不問；多繳之外再退，不收了只少收超過的那一段', async () => {
    const { orgId, invoiceId } = await setup();
    await pay(orgId, invoiceId, 3500);

    // 退 300：淨額 3,200 ≥ 3,000，不用選
    expect((await pay(orgId, invoiceId, 300, 'refund')).status).toBe('done');
    expect(await waivedRows(invoiceId)).toEqual([]);

    // 再退 1,000：淨額 2,200，只少收 800（多繳的 200 不算）
    const r = await pay(orgId, invoiceId, 1000, 'refund', { disposition: 'waive' });
    expect(r).toMatchObject({ waived: { amount: 800 } });
    expect(await state(invoiceId)).toEqual({ status: 'paid', total: 2200 });
  });

  it('一張帳單兩班：沒選哪一班 → enrollment-required、什麼都沒寫；選了 → 那列掛那一班', async () => {
    const { orgId, invoiceId, enrollments } = await setup({ classes: 2 });
    await pay(orgId, invoiceId, 6000);

    expect(await pay(orgId, invoiceId, 3000, 'refund', { disposition: 'waive' })).toEqual({
      status: 'enrollment-required',
    });
    expect(await refundCount(invoiceId)).toBe(0);

    await pay(orgId, invoiceId, 3000, 'refund', {
      disposition: 'waive',
      enrollmentId: enrollments[1],
    });
    expect((await waivedRows(invoiceId)).map((r) => r.enrollment_id)).toEqual([enrollments[1]]);
    expect(await state(invoiceId)).toEqual({ status: 'paid', total: 3000 });
  });

  it('堂數制不收了：照金額換算扣堂（3,000 買 10 堂、退 900 → 扣 3 堂），也能自己填', async () => {
    const a = await setup({ pack: 10 });
    await pay(a.orgId, a.invoiceId, 3000);
    const r = await pay(a.orgId, a.invoiceId, 900, 'refund', { disposition: 'waive' });
    expect(r).toMatchObject({ waived: { amount: 900, releasedSessions: 3 } });
    expect(await released(a.enrollments[0]!)).toBe(3);
    expect((await waivedRows(a.invoiceId))[0]!.released_sessions).toBe(3);

    const b = await setup({ pack: 10 });
    await pay(b.orgId, b.invoiceId, 3000);
    await pay(b.orgId, b.invoiceId, 900, 'refund', { disposition: 'waive', releasedSessions: 5 });
    expect(await released(b.enrollments[0]!)).toBe(5);
  });

  it('改選：不收了 → 重收刪掉那列、堂數還原；重收 → 不收了補回來', async () => {
    const { orgId, invoiceId, enrollments } = await setup({ pack: 10 });
    await pay(orgId, invoiceId, 3000);
    const r = await pay(orgId, invoiceId, 900, 'refund', { disposition: 'waive' });
    const paymentId = (r as { paymentId: string }).paymentId;
    const change = (to: RefundDisposition) =>
      changeRefundDisposition(pool, {
        orgId,
        invoiceId,
        paymentId,
        to,
        enrollmentId: null,
        releasedSessions: null,
      });

    expect(await change('recollect')).toEqual({
      status: 'done',
      from: 'waive',
      to: 'recollect',
      amount: 900,
      releasedSessions: 3,
    });
    expect(await waivedRows(invoiceId)).toEqual([]);
    expect(await released(enrollments[0]!)).toBe(0);
    expect(await state(invoiceId)).toEqual({ status: 'partial', total: 3000 });
    expect((await change('recollect')).status).toBe('unchanged');

    expect(await change('waive')).toMatchObject({ status: 'done', from: 'recollect', amount: 900 });
    expect(await released(enrollments[0]!)).toBe(3);
    expect(await state(invoiceId)).toEqual({ status: 'paid', total: 2100 });
  });

  it('退費之後又收過款 → recollected，不能改、什麼都沒動', async () => {
    const { orgId, invoiceId } = await setup();
    await pay(orgId, invoiceId, 3000);
    const r = await pay(orgId, invoiceId, 1000, 'refund', { disposition: 'recollect' });
    await pay(orgId, invoiceId, 1000);

    expect(
      await changeRefundDisposition(pool, {
        orgId,
        invoiceId,
        paymentId: (r as { paymentId: string }).paymentId,
        to: 'waive',
        enrollmentId: null,
        releasedSessions: null,
      }),
    ).toEqual({ status: 'recollected' });
    expect(await waivedRows(invoiceId)).toEqual([]);
  });

  // CI 曾紅：退費時間經 JS Date 掉到毫秒，同一毫秒內「先收後退」被當成退費後又收
  it('同一毫秒內先收款、後退費 → 不算退費後又收，照常能改', async () => {
    const { orgId, invoiceId } = await setup();
    await pay(orgId, invoiceId, 3000);
    const r = await pay(orgId, invoiceId, 1000, 'refund', { disposition: 'recollect' });
    const paymentId = (r as { paymentId: string }).paymentId;
    await q(
      `UPDATE payment_records SET created_at = CASE kind
         WHEN 'payment' THEN '2026-03-01 10:00:00.1233+00'::timestamptz
         ELSE '2026-03-01 10:00:00.1237+00'::timestamptz END
        WHERE invoice_id = $1`,
      [invoiceId],
    );

    expect(
      await changeRefundDisposition(pool, {
        orgId,
        invoiceId,
        paymentId,
        to: 'waive',
        enrollmentId: null,
        releasedSessions: null,
      }),
    ).toMatchObject({ status: 'done', from: 'recollect', to: 'waive' });
  });
});
