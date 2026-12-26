import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { recordPayment } from '../lib/record-payment';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * R5-7 家長「我已轉帳」回報對**真的** Postgres：一張帳單同時只有一筆 pending（partial unique）、
 * 兩條 CHECK、收款帶入回報時同一交易標 confirmed。這些是 schema／SQL 語意，替身驗不出來。
 * 自己建資料、測完刪掉（只借一個既有 ba_user 當記錄人：c2 不寫 ba_*）。
 */

const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB ? describe : describe.skip;

run('家長回報已轉帳對真 Postgres（R5-7）', () => {
  const pool = new Pool({ connectionString: DB });
  const orgs: string[] = [];
  let userId = '';

  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, params)).rows;
  const one = async (sql: string, params: unknown[]) =>
    (await q<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id;

  /** 一個 org、一位學生、一張 3000 元的帳單 */
  async function setup() {
    const orgId = await one(`INSERT INTO organizations (name) VALUES ($1)`, [
      `r57-${randomUUID()}`,
    ]);
    orgs.push(orgId);
    await one(`INSERT INTO campuses (org_id, name) VALUES ($1, '總校')`, [orgId]);
    const studentId = await one(
      `INSERT INTO students (org_id, name, grade) VALUES ($1, '小明', 'J1')`,
      [orgId],
    );
    const invoiceId = await one(
      `INSERT INTO invoices (org_id, campus_id, student_id) VALUES ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [orgId, studentId],
    );
    await q(`INSERT INTO invoice_items (invoice_id, type, amount) VALUES ($1, 'tuition', 3000)`, [
      invoiceId,
    ]);
    return { orgId, studentId, invoiceId };
  }
  const report = (s: { orgId: string; studentId: string; invoiceId: string }, extra = {}) => {
    const row = { last5: '12345', amount: 3000, ...extra };
    return one(
      `INSERT INTO payment_reports (org_id, invoice_id, student_id, reported_by, last5, amount)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [s.orgId, s.invoiceId, s.studentId, userId, row.last5, row.amount],
    );
  };
  const reportRow = async (id: string) =>
    (
      await q<{ status: string; payment_record_id: string | null; resolved_at: string | null }>(
        `SELECT status::text, payment_record_id, resolved_at FROM payment_reports WHERE id = $1`,
        [id],
      )
    )[0]!;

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
        await db.query(
          'DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE org_id = ANY($1))',
          [orgs],
        );
        for (const t of ['payment_reports', 'payment_records', 'invoices', 'students']) {
          await db.query(`DELETE FROM ${t} WHERE org_id = ANY($1)`, [orgs]);
        }
        await db.query('COMMIT');
      } finally {
        db.release();
      }
      await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [orgs]);
    }
    await pool.end();
  });

  it('一張帳單同時只有一筆 pending：第二筆 23505；處理掉之後可以再報', async () => {
    const s = await setup();
    const first = await report(s);
    await expect(report(s)).rejects.toMatchObject({ code: '23505' });
    await q(`UPDATE payment_reports SET status = 'dismissed', resolved_at = now() WHERE id = $1`, [
      first,
    ]);
    await expect(report(s)).resolves.toBeTypeOf('string');
  });

  it('CHECK：末五碼只能是 5 個數字；金額 > 0；pending 不能有 resolved_at；連收款只能是 confirmed', async () => {
    const s = await setup();
    await expect(report(s, { last5: '1234' })).rejects.toMatchObject({ code: '23514' });
    await expect(report(s, { last5: '1234a' })).rejects.toMatchObject({ code: '23514' });
    await expect(report(s, { amount: 0 })).rejects.toMatchObject({ code: '23514' });
    const id = await report(s, { last5: null, amount: null });
    await expect(
      q(`UPDATE payment_reports SET resolved_at = now() WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      q(`UPDATE payment_reports SET status = 'dismissed' WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
    const pay = await one(
      `INSERT INTO payment_records (org_id, invoice_id, amount, method) VALUES ($1, $2, 100, 'cash')`,
      [s.orgId, s.invoiceId],
    );
    await expect(
      q(
        `UPDATE payment_reports SET status = 'dismissed', resolved_at = now(), payment_record_id = $2 WHERE id = $1`,
        [id, pay],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('收款帶入回報：同一交易標 confirmed、連到那筆收款；金額照收款算，不看回報', async () => {
    const s = await setup();
    const id = await report(s, { amount: 9999 });
    const r = await recordPayment(pool, {
      orgId: s.orgId,
      userId,
      invoiceId: s.invoiceId,
      kind: 'payment',
      amount: 1000,
      method: 'transfer',
      paidAt: '2026-12-04',
      proofPath: null,
      note: '末五碼 12345',
      paymentReportId: id,
      today: '2026-12-04',
    });
    expect(r.status).toBe('done');
    const row = await reportRow(id);
    expect(row.status).toBe('confirmed');
    expect(row.payment_record_id).toBe(r.status === 'done' ? r.paymentId : null);
    expect(row.resolved_at).not.toBeNull();
    const paid = await q<{ sum: string }>(
      `SELECT sum(amount)::text AS sum FROM payment_records WHERE invoice_id = $1`,
      [s.invoiceId],
    );
    expect(paid[0]!.sum).toBe('1000');
  });

  const collect = (s: { orgId: string; invoiceId: string }, paymentReportId: string) =>
    recordPayment(pool, {
      orgId: s.orgId,
      userId,
      invoiceId: s.invoiceId,
      kind: 'payment',
      amount: 500,
      method: 'cash',
      paidAt: '2026-12-04',
      proofPath: null,
      note: null,
      paymentReportId,
      today: '2026-12-04',
    });

  it('同機構別張帳單的回報：收款照記，那筆回報維持 pending（綁 invoice_id）', async () => {
    const a = await setup();
    // 同一個 org、同一位學生的第二張帳單 —— 只有 invoice_id 不同，org_id 那道擋不到
    const bInvoice = await one(
      `INSERT INTO invoices (org_id, campus_id, student_id) VALUES ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [a.orgId, a.studentId],
    );
    await q(`INSERT INTO invoice_items (invoice_id, type, amount) VALUES ($1, 'tuition', 3000)`, [
      bInvoice,
    ]);
    const other = await report({ ...a, invoiceId: bInvoice });
    const r = await collect(a, other);
    expect(r.status).toBe('done');
    const row = await reportRow(other);
    expect(row.status).toBe('pending');
    expect(row.payment_record_id).toBeNull();
  });

  it('已被標沒收到的回報再拿來收款：收款照記，回報維持 dismissed、不連收款（綁 pending）', async () => {
    const s = await setup();
    const id = await report(s);
    await q(`UPDATE payment_reports SET status = 'dismissed', resolved_at = now() WHERE id = $1`, [
      id,
    ]);
    const r = await collect(s, id);
    expect(r.status).toBe('done');
    const row = await reportRow(id);
    expect(row.status).toBe('dismissed');
    expect(row.payment_record_id).toBeNull();
  });

  it('別機構的回報：收款照記，回報不動（綁 org_id）', async () => {
    const a = await setup();
    const b = await setup();
    const other = await report(b);
    const r = await collect(a, other);
    expect(r.status).toBe('done');
    expect((await reportRow(other)).status).toBe('pending');
  });
});
