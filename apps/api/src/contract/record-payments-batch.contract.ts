import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { recordPaymentsBatch } from '../lib/record-payments-batch';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * #2651 N-9：一次收多張的交易對**真的** Postgres 跑 —— 鎖內數尚欠、依到期日沖、每張各自收據號、
 * 轉正式與申請完成、任一步失敗整批回滾。這些是 SQL 語意，替身驗不出來。
 * 自己建資料、測完刪掉，不碰 seed（只借一個既有 ba_user 當記錄人：c2 不寫 ba_*）。
 */

const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB ? describe : describe.skip;

run('一次收多張的交易對真 Postgres（#2651 N-9）', () => {
  const pool = new Pool({ connectionString: DB });
  const orgs: string[] = [];
  let userId = '';

  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, params)).rows;
  const one = async (sql: string, params: unknown[]) =>
    (await q<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id;
  const status = async (table: string, id: string) =>
    (await q<{ status: string }>(`SELECT status::text FROM ${table} WHERE id = $1`, [id]))[0]!
      .status;

  async function newOrg() {
    const orgId = await one(`INSERT INTO organizations (name) VALUES ($1)`, [
      `c2651-${randomUUID()}`,
    ]);
    orgs.push(orgId);
    const campusId = await one(`INSERT INTO campuses (org_id, name) VALUES ($1, 'x')`, [orgId]);
    const subjectId = await one(`INSERT INTO subjects (org_id, name) VALUES ($1, 'x')`, [orgId]);
    const courseId = await one(
      `INSERT INTO courses (org_id, campus_id, subject_id, name) VALUES ($1, $2, $3, 'x')`,
      [orgId, campusId, subjectId],
    );
    const classId = await one(
      `INSERT INTO classes (org_id, campus_id, course_id, name) VALUES ($1, $2, $3, '數學A')`,
      [orgId, campusId, courseId],
    );
    return { orgId, classId };
  }

  /** 一個學生在這班的報名（狀態 `status`），連到它的申請（`awaiting_payment`） */
  async function enrollee(
    orgId: string,
    classId: string,
    status = 'pending_payment',
    requestStatus = 'awaiting_payment',
  ) {
    const studentId = await one(
      `INSERT INTO students (org_id, name, grade) VALUES ($1, '小明', 'J1')`,
      [orgId],
    );
    const enrollmentId = await one(
      `INSERT INTO enrollments (org_id, class_id, student_id, status, effective_from)
       VALUES ($1, $2, $3, $4, '2026-10-01')`,
      [orgId, classId, studentId, status],
    );
    const requestId = await one(
      `INSERT INTO enrollment_requests (org_id, student_id, class_id, status, enrollment_id, requested_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, studentId, classId, requestStatus, enrollmentId, userId],
    );
    return { studentId, enrollmentId, requestId };
  }

  /** 一張帳單，每個報名一列明細 `amount` 元 */
  async function invoice(
    orgId: string,
    studentId: string,
    enrollmentIds: string[],
    amount = 3000,
    dueDate: string | null = null,
  ) {
    const invoiceId = await one(
      `INSERT INTO invoices (org_id, campus_id, student_id, due_date) VALUES ($1, ${STUDENT_CAMPUS_SQL}, $2, $3)`,
      [orgId, studentId, dueDate],
    );
    // 沒掛報名的帳單也要有金額：一列不連報名的明細
    for (const e of enrollmentIds.length ? enrollmentIds : [null]) {
      await q(
        `INSERT INTO invoice_items (invoice_id, type, enrollment_id, amount) VALUES ($1, 'tuition', $2, $3)`,
        [invoiceId, e, amount],
      );
    }
    return invoiceId;
  }

  const payBatch = (orgId: string, invoiceIds: string[], amount: number) =>
    recordPaymentsBatch(pool, {
      orgId,
      userId,
      invoiceIds,
      amount,
      method: 'cash',
      paidAt: '2026-10-21',
      note: null,
      today: '2026-10-21',
    });
  const paymentsOf = (invoiceIds: string[]) =>
    q<{ id: string; invoice_id: string; amount: string; receipt_no: number | null }>(
      `SELECT id, invoice_id, amount::text, receipt_no FROM payment_records
        WHERE invoice_id = ANY($1::uuid[]) ORDER BY receipt_no`,
      [invoiceIds],
    );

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
        for (const t of [
          'payment_records',
          'invoices',
          'enrollment_requests',
          'enrollments',
          'classes',
          'courses',
          'students',
          'subjects',
          'campuses',
        ]) {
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

  it('依到期日先後沖：早的繳清、下一張部分繳、最晚的沒動；每張各一筆、各自收據號；轉正式與申請完成照單張', async () => {
    const { orgId, classId } = await newOrg();
    const a = await enrollee(orgId, classId);
    // 同一位學生的三張；第二張掛他在另一班的報名（同班同生只能一筆有效報名）
    const otherClass = await one(
      `INSERT INTO classes (org_id, campus_id, course_id, name)
       SELECT org_id, campus_id, course_id, '英文B' FROM classes WHERE id = $1`,
      [classId],
    );
    const b = await one(
      `INSERT INTO enrollments (org_id, class_id, student_id, status, effective_from)
       VALUES ($1, $2, $3, 'pending_payment', '2026-11-01')`,
      [orgId, otherClass, a.studentId],
    );
    const late = await invoice(orgId, a.studentId, [], 3000, '2026-09-01');
    const first = await invoice(orgId, a.studentId, [a.enrollmentId], 3000, '2026-07-01');
    const second = await invoice(orgId, a.studentId, [b], 3000, '2026-08-01');

    const r = await payBatch(orgId, [late, first, second], 5000);

    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.allocations.map(({ invoiceId, amount }) => ({ invoiceId, amount }))).toEqual([
      { invoiceId: first, amount: 3000 },
      { invoiceId: second, amount: 2000 },
    ]);
    const rows = await paymentsOf([late, first, second]);
    expect(rows.map((p) => [p.invoice_id, p.amount])).toEqual([
      [first, '3000'],
      [second, '2000'],
    ]);
    expect(rows.every((p) => p.receipt_no !== null)).toBe(true);
    expect(new Set(rows.map((p) => p.receipt_no)).size).toBe(2);
    // 每張各自那筆收款的 id（交易外的稽核、通知逐張帶它）：不能兩張回同一筆
    expect(r.allocations.map((x) => [x.invoiceId, x.paymentId])).toEqual(
      rows.map((p) => [p.invoice_id, p.id]),
    );
    expect(new Set(r.allocations.map((x) => x.paymentId)).size).toBe(2);
    // 兩張的報名都轉正式；繳清的那張申請完成，部分繳那張沒有申請可完成
    expect(
      r.allocations
        .flatMap((x) => x.activated)
        .map((e) => e.id)
        .sort(),
    ).toEqual([a.enrollmentId, b].sort());
    expect(r.allocations.flatMap((x) => x.completed).map((x) => x.id)).toEqual([a.requestId]);
    expect(await status('enrollment_requests', a.requestId)).toBe('completed');
  });

  it('超過所選尚欠合計：不寫任何一筆，回尚欠合計（已收的扣掉）', async () => {
    const { orgId, classId } = await newOrg();
    const a = await enrollee(orgId, classId);
    const x = await invoice(orgId, a.studentId, [a.enrollmentId], 3000, '2026-07-01');
    const y = await invoice(orgId, a.studentId, [], 3000, '2026-08-01');
    await q(
      `INSERT INTO payment_records (org_id, invoice_id, kind, amount, method, paid_at, recorded_by)
       VALUES ($1, $2, 'payment', 1000, 'cash', '2026-10-01', $3)`,
      [orgId, x, userId],
    );

    const r = await payBatch(orgId, [x, y], 5001);

    expect(r).toEqual({ status: 'exceeds-outstanding', outstanding: 5000 });
    expect(await paymentsOf([y])).toEqual([]);
    expect(await paymentsOf([x])).toHaveLength(1);
  });

  it('有退費的帳單：尚欠＝total − (收 − 退)。收 3000 退 1000 的那張還欠 1000，上限剛好收得下、多 1 元擋', async () => {
    const { orgId, classId } = await newOrg();
    const a = await enrollee(orgId, classId);
    const x = await invoice(orgId, a.studentId, [a.enrollmentId], 3000, '2026-07-01');
    const y = await invoice(orgId, a.studentId, [], 3000, '2026-08-01');
    await q(
      `INSERT INTO payment_records (org_id, invoice_id, kind, amount, method, paid_at, recorded_by, note)
       VALUES ($1, $2, 'payment', 3000, 'cash', '2026-10-01', $3, NULL),
              ($1, $2, 'refund', 1000, 'cash', '2026-10-02', $3, '退一個月')`,
      [orgId, x, userId],
    );

    // 退費當成收款的話 x 會被算成已繳清，上限只剩 3000
    expect(await payBatch(orgId, [x, y], 4001)).toEqual({
      status: 'exceeds-outstanding',
      outstanding: 4000,
    });
    expect(await paymentsOf([y])).toEqual([]);

    const r = await payBatch(orgId, [x, y], 4000);
    expect(r.status).toBe('done');
    if (r.status !== 'done') return;
    expect(r.allocations.map(({ invoiceId, amount }) => ({ invoiceId, amount }))).toEqual([
      { invoiceId: x, amount: 1000 },
      { invoiceId: y, amount: 3000 },
    ]);
  });

  it('不同學生、有作廢、有別 org 的帳單：各自擋下，什麼都不寫', async () => {
    const { orgId, classId } = await newOrg();
    const other = await newOrg();
    const a = await enrollee(orgId, classId);
    const b = await enrollee(orgId, classId);
    const o = await enrollee(other.orgId, other.classId);
    const ax = await invoice(orgId, a.studentId, [], 1000, '2026-07-01');
    const bx = await invoice(orgId, b.studentId, [], 1000, '2026-07-01');
    const voided = await invoice(orgId, a.studentId, [], 0, '2026-07-01');
    await q(`UPDATE invoices SET voided_at = now(), void_reason = 'x' WHERE id = $1`, [voided]);
    const foreign = await invoice(other.orgId, o.studentId, [], 1000, '2026-07-01');

    expect(await payBatch(orgId, [ax, bx], 1000)).toEqual({ status: 'mixed-students' });
    expect(await payBatch(orgId, [ax, voided], 1000)).toEqual({ status: 'voided' });
    expect(await payBatch(orgId, [ax, foreign], 1000)).toEqual({ status: 'not-found' });
    expect(await paymentsOf([ax, bx, foreign])).toEqual([]);
  });

  it('第二張寫入失敗：第一張也不留（整批同一個交易）', async () => {
    const { orgId, classId } = await newOrg();
    const a = await enrollee(orgId, classId);
    const x = await invoice(orgId, a.studentId, [a.enrollmentId], 3000, '2026-07-01');
    const y = await invoice(orgId, a.studentId, [], 3000, '2026-08-01');
    // 只對這個測試 org、金額 1999 的那一筆丟錯 —— 不影響共用 DB 上的其他資料，測完拿掉
    const fn = `c2651_fail_${orgId.replace(/-/g, '')}`;
    await q(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF NEW.org_id = '${orgId}'::uuid AND NEW.amount = 1999 THEN
          RAISE EXCEPTION 'c2651 forced failure';
        END IF;
        RETURN NEW;
      END $f$`);
    await q(`CREATE TRIGGER ${fn} BEFORE INSERT ON payment_records
      FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try {
      await expect(payBatch(orgId, [x, y], 4999)).rejects.toThrow('c2651 forced failure');
    } finally {
      await q(`DROP TRIGGER ${fn} ON payment_records`);
      await q(`DROP FUNCTION ${fn}()`);
    }
    expect(await paymentsOf([x, y])).toEqual([]);
    expect(await status('enrollments', a.enrollmentId)).toBe('pending_payment');
  });
});
