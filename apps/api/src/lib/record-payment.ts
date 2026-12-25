import type { Pool, PoolClient } from 'pg';

import { deriveInvoiceStatus, invoiceTotals, type PaymentRow } from './invoice-status';
import { withTx } from './pg-tx';
import {
  applyWaiveInTx,
  needsDisposition,
  resolveWaiveEnrollment,
  type RefundDisposition,
} from './refund-disposition';

/**
 * 記一筆收款或退費（#1778，設計稿 `kb/wiki/specs/admin/enrollment/payment-activation.md` §2.1）。
 *
 * 一個交易裡：鎖帳單 → 作廢擋 → 退費在鎖內重數淨額 → 寫收款（收據號 trigger 照常取號）→
 * 收款（不是退費）才做：
 * 1. 這張帳單明細上還是 `pending_payment` 的報名 → `active`（第一筆收款就轉，含定金，Q1 (a)；
 *    一張帳單多個報名照帳單算，Q6）
 * 2. 推導後繳清 → 連到這張帳單明細報名的 `awaiting_payment` 申請 → `completed`
 *    （用「本帳單明細的報名」而不是只用 1. 剛轉的：報名可能先因定金轉了，繳清那一筆才完成申請）
 * 3. 帶入的家長回報、或推導後繳清時這張單上還在等確認的回報 → `confirmed`（#3216）
 *
 * 退費不倒轉（Q3）。帳單的分校範圍由呼叫端先查（`findScopedInvoice`），這裡只守 org。
 *
 * 退費退完還欠錢時要選這張帳單怎麼辦（#3297 R22，`lib/refund-disposition.ts`）：沒選回
 * `disposition-required`、整筆不寫；「不收了」同一個交易補負明細（堂數制一起扣堂）。
 */

export interface RecordPaymentInput {
  readonly orgId: string;
  readonly userId: string;
  readonly invoiceId: string;
  readonly kind: 'payment' | 'refund';
  readonly amount: number;
  readonly method: string;
  readonly paidAt: string;
  readonly proofPath: string | null;
  readonly note: string | null;
  /** 帶入的家長「我已轉帳」回報（R5-7）：收款同交易標 confirmed；沒帶＝null，那就繳清時才結 */
  readonly paymentReportId?: string | null;
  /** 報名轉正式的 `status_changed_at`（台北今天），由呼叫端給 —— 這裡不碰時鐘 */
  readonly today: string;
  /** 只用在退費、且退完還欠錢時（R22）：不收了／收錯了要重收 */
  readonly disposition?: RefundDisposition | null;
  /** 「不收了」退的是哪一班的錢；一張帳單多班時必填 */
  readonly enrollmentId?: string | null;
  /** 堂數制「不收了」扣幾堂；不給照金額換算 */
  readonly releasedSessions?: number | null;
}

export interface ChangedRow {
  readonly id: string;
  readonly studentId: string;
  readonly studentName: string;
  readonly className: string;
}

/** 轉正式的報名多帶班與起訖：交易外要拿它回補整天假的出勤（`lib/enrollment-leave-sync.ts`） */
export interface ActivatedRow extends ChangedRow {
  readonly classId: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
}

export type RecordPaymentOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'voided' }
  | { readonly status: 'refund-exceeds-paid'; readonly net: number }
  /** 退完還欠錢、沒選怎麼辦（R22）：整筆不寫 */
  | { readonly status: 'disposition-required' }
  | { readonly status: 'enrollment-required' }
  | { readonly status: 'enrollment-not-on-invoice' }
  | {
      readonly status: 'done';
      readonly paymentId: string;
      readonly activated: readonly ActivatedRow[];
      readonly completed: readonly ChangedRow[];
      /** 退費選了「不收了」：少收多少、扣了幾堂（其餘情況不帶） */
      readonly waived?: { readonly amount: number; readonly releasedSessions: number };
    };

const toChanged = (r: Record<string, unknown>): ChangedRow => ({
  id: r['id'] as string,
  studentId: r['student_id'] as string,
  studentName: (r['student_name'] as string | null) ?? '',
  className: (r['class_name'] as string | null) ?? '',
});

/** 本帳單明細上的報名（明細刪掉就不算） */
const INVOICE_ENROLLMENTS = `SELECT enrollment_id FROM invoice_items
  WHERE invoice_id = $1 AND enrollment_id IS NOT NULL`;

export async function recordPayment(
  pool: Pool,
  input: RecordPaymentInput,
): Promise<RecordPaymentOutcome> {
  return withTx(pool, (db) => recordPaymentInTx(db, input));
}

/**
 * `recordPayment` 的本體，跑在呼叫端給的交易裡（#2651 N-9：一次收多張要整批同一個交易）。
 * 單張收款走 `recordPayment`，行為不變。
 */
export async function recordPaymentInTx(
  db: PoolClient,
  input: RecordPaymentInput,
): Promise<RecordPaymentOutcome> {
  const { orgId, invoiceId } = input;

  const inv = await db.query<{ voided_at: string | null }>(
    `SELECT voided_at FROM invoices WHERE id = $1 AND org_id = $2 FOR UPDATE`,
    [invoiceId, orgId],
  );
  if (inv.rows.length === 0) return { status: 'not-found' };
  if (inv.rows[0]!.voided_at) return { status: 'voided' };

  // 帳單鎖住之後才數 —— 兩筆退費同時進來，第二筆會等第一筆 COMMIT 再讀到新淨額
  const paid = await db.query<{ kind: 'payment' | 'refund'; amount: string }>(
    `SELECT kind, amount FROM payment_records WHERE invoice_id = $1 AND org_id = $2`,
    [invoiceId, orgId],
  );
  const payments: PaymentRow[] = paid.rows.map((r) => ({
    kind: r.kind,
    amount: Number(r.amount),
  }));
  let waive: { total: number; netAfter: number; enrollmentId: string | null } | null = null;
  if (input.kind === 'refund') {
    const { net } = invoiceTotals([], payments);
    if (input.amount > net) return { status: 'refund-exceeds-paid', net };
    const totalRow = await db.query<{ total: string }>(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM invoice_items WHERE invoice_id = $1`,
      [invoiceId],
    );
    const total = Number(totalRow.rows[0]!.total);
    const netAfter = net - input.amount;
    if (needsDisposition(total, netAfter)) {
      if (!input.disposition) return { status: 'disposition-required' };
      if (input.disposition === 'waive') {
        const resolved = await resolveWaiveEnrollment(db, invoiceId, input.enrollmentId ?? null);
        if (typeof resolved === 'string') return { status: resolved };
        waive = { total, netAfter, enrollmentId: resolved.enrollmentId };
      }
    }
  }

  const ins = await db.query<{ id: string }>(
    `INSERT INTO payment_records
         (org_id, invoice_id, kind, amount, method, paid_at, proof_path, note, recorded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      orgId,
      invoiceId,
      input.kind,
      input.amount,
      input.method,
      input.paidAt,
      input.proofPath,
      input.note,
      input.userId,
    ],
  );
  const paymentId = ins.rows[0]!.id;
  if (input.kind === 'refund') {
    if (!waive) return { status: 'done', paymentId, activated: [], completed: [] };
    const w = await applyWaiveInTx(db, {
      orgId,
      invoiceId,
      paymentId,
      refundAmount: input.amount,
      total: waive.total,
      netAfterRefund: waive.netAfter,
      enrollmentId: waive.enrollmentId,
      releasedSessions: input.releasedSessions ?? null,
    });
    // 報名上面已經 resolve 過，這裡不會再是選班的錯
    if (w.status !== 'done') throw new Error(`[record-payment] waive ${w.status}`);
    return {
      status: 'done',
      paymentId,
      activated: [],
      completed: [],
      waived: { amount: w.amount, releasedSessions: w.releasedSessions },
    };
  }

  const activated = await activatePendingOnInvoice(db, orgId, invoiceId, input.today);

  const items = await db.query<{ amount: string }>(
    `SELECT amount FROM invoice_items WHERE invoice_id = $1`,
    [invoiceId],
  );
  const status = deriveInvoiceStatus(
    items.rows.map((r) => ({ amount: Number(r.amount) })),
    [...payments, { kind: 'payment', amount: input.amount }],
    false,
  );

  // 家長「我已轉帳」回報：帶入的那一筆，或這一筆收完就繳清（#3216，不管有沒有帶入）→ 標 confirmed。
  // 繳清不結的話，回報只是藏起來，之後退費帳單又變未繳清，舊回報會再冒出來。
  // 只動這張帳單、這個 org、還在等確認的那一筆；0 列（沒有回報、別人先處理了）不擋收款
  await db.query(
    `UPDATE payment_reports
        SET status = 'confirmed', payment_record_id = $1, resolved_by = $2, resolved_at = now()
      WHERE invoice_id = $3 AND org_id = $4 AND status = 'pending' AND (id = $5::uuid OR $6::boolean)`,
    [paymentId, input.userId, invoiceId, orgId, input.paymentReportId ?? null, status === 'paid'],
  );

  const completed = status === 'paid' ? await completeRequestsOnInvoice(db, orgId, invoiceId) : [];

  return { status: 'done', paymentId, activated, completed };
}

/** 這張帳單明細上還在待繳費的報名 → 正式 */
export async function activatePendingOnInvoice(
  db: PoolClient,
  orgId: string,
  invoiceId: string,
  today: string,
): Promise<ActivatedRow[]> {
  const { rows } = await db.query(
    `WITH done AS (
         UPDATE enrollments SET status = 'active', status_changed_at = $3
          WHERE org_id = $2 AND status = 'pending_payment' AND id IN (${INVOICE_ENROLLMENTS})
          RETURNING id, student_id, class_id, effective_from, effective_to)
       SELECT d.id, d.student_id, s.name AS student_name, c.name AS class_name, d.class_id,
              d.effective_from::text AS effective_from, d.effective_to::text AS effective_to
         FROM done d JOIN students s ON s.id = d.student_id JOIN classes c ON c.id = d.class_id`,
    [invoiceId, orgId, today],
  );
  return rows.map((r) => ({
    ...toChanged(r),
    classId: r['class_id'] as string,
    effectiveFrom: r['effective_from'] as string,
    effectiveTo: (r['effective_to'] as string | null) ?? null,
  }));
}

/** 這張帳單繳清了：連到明細報名的 `awaiting_payment` 申請 → 完成 */
export async function completeRequestsOnInvoice(
  db: PoolClient,
  orgId: string,
  invoiceId: string,
): Promise<ChangedRow[]> {
  const { rows } = await db.query(
    `WITH done AS (
         UPDATE enrollment_requests SET status = 'completed'
          WHERE org_id = $2 AND status = 'awaiting_payment'
            AND enrollment_id IN (${INVOICE_ENROLLMENTS})
          RETURNING id, student_id, class_id)
       SELECT d.id, d.student_id, s.name AS student_name, c.name AS class_name
         FROM done d JOIN students s ON s.id = d.student_id LEFT JOIN classes c ON c.id = d.class_id`,
    [invoiceId, orgId],
  );
  return rows.map(toChanged);
}
