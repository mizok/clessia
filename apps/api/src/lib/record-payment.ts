import type { Pool, PoolClient } from 'pg';

import type { Queryable } from './identity-sql';
import { deriveInvoiceStatus, invoiceTotals, type PaymentRow } from './invoice-status';
import { withTx } from './pg-tx';
import { settleArrivalsInTx, type ArrivalsInput, type TickedArrival } from './unpaid-arrivals';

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
  /** 繳費前刷卡那幾堂，行政看到的與勾的（#3490）；沒帶＝不補。一次收多張由批次那支自己處理 */
  readonly arrivals?: ArrivalsInput;
}

export interface ChangedRow {
  readonly id: string;
  readonly studentId: string;
  readonly studentName: string;
  readonly className: string;
  /** 班已經結束、他的結束日也過了：不發「報名已完成」（#3404） */
  readonly classEnded?: boolean;
}

/** 這筆收款結掉的家長回報（R25，#3352）：交易外發「已收到」給家長 */
export interface ConfirmedReport {
  readonly id: string;
  readonly studentId: string;
  readonly studentName: string;
  /** 收完之後這張還差多少（繳清＝0） */
  readonly outstanding: number;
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
  | {
      readonly status: 'done';
      readonly paymentId: string;
      readonly activated: readonly ActivatedRow[];
      readonly completed: readonly ChangedRow[];
      readonly confirmedReport: ConfirmedReport | null;
      /** 行政勾了「有來」的那幾堂（#3490） */
      readonly ticked: readonly TickedArrival[];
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
  return withTx(pool, async (db) => {
    const r = await recordPaymentInTx(db, input);
    if (r.status !== 'done' || !input.arrivals) return r;
    const ticked = await settleArrivalsInTx(db, {
      ...input,
      enrollmentIds: r.activated.map((e) => e.id),
      seen: input.arrivals,
    });
    return { ...r, ticked };
  });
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
  if (input.kind === 'refund') {
    const { net } = invoiceTotals([], payments);
    if (input.amount > net) return { status: 'refund-exceeds-paid', net };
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
    return {
      status: 'done',
      paymentId,
      activated: [],
      completed: [],
      confirmedReport: null,
      ticked: [],
    };
  }

  const activated = await activatePendingOnInvoice(db, orgId, invoiceId, input.today);

  const items = await db.query<{ amount: string }>(
    `SELECT amount FROM invoice_items WHERE invoice_id = $1`,
    [invoiceId],
  );
  const itemRows = items.rows.map((r) => ({ amount: Number(r.amount) }));
  const after: PaymentRow[] = [...payments, { kind: 'payment', amount: input.amount }];
  const status = deriveInvoiceStatus(itemRows, after, false);
  const { total, net } = invoiceTotals(itemRows, after);

  // 家長「我已轉帳」回報：帶入的那一筆，或這一筆收完就繳清（#3216，不管有沒有帶入）→ 標 confirmed。
  // 繳清不結的話，回報只是藏起來，之後退費帳單又變未繳清，舊回報會再冒出來。
  // 只動這張帳單、這個 org、還在等確認的那一筆；0 列（沒有回報、別人先處理了）不擋收款
  const confirmed = await db.query<{ id: string; student_id: string; student_name: string }>(
    `WITH c AS (
         UPDATE payment_reports
            SET status = 'confirmed', payment_record_id = $1, resolved_by = $2, resolved_at = now()
          WHERE invoice_id = $3 AND org_id = $4 AND status = 'pending' AND (id = $5::uuid OR $6::boolean)
          RETURNING id, student_id)
       SELECT c.id, c.student_id, s.name AS student_name FROM c JOIN students s ON s.id = c.student_id`,
    [paymentId, input.userId, invoiceId, orgId, input.paymentReportId ?? null, status === 'paid'],
  );
  const report = confirmed.rows[0];

  const completed = status === 'paid' ? await completeRequestsOnInvoice(db, orgId, invoiceId) : [];

  return {
    status: 'done',
    paymentId,
    activated,
    completed,
    confirmedReport: report
      ? {
          id: report.id,
          studentId: report.student_id,
          studentName: report.student_name,
          outstanding: Math.max(0, total - net),
        }
      : null,
    ticked: [],
  };
}

/**
 * 報名結束（退班視窗、預定退班到期、收班、移除報名）：連到它的申請改 `cancelled`、還沒處理的續報結掉，不發通知（#3477）。
 * 退班類只取消 `awaiting_payment`（已完成的不動）；移除報名連審核中、候補、已完成的一起取消。
 */
export async function closeRequestsOnEnd(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly enrollmentIds: readonly string[];
    readonly userId: string | null;
    readonly note: string;
    readonly statuses?: readonly string[];
  },
): Promise<number> {
  if (input.enrollmentIds.length === 0) return 0;
  const ids = [input.orgId, input.enrollmentIds];
  const requests = (await db.query(
    `update public.enrollment_requests set status = 'cancelled'
      where org_id = $1::uuid and enrollment_id = any($2::uuid[])
        and status::text = any($3::text[])`,
    [...ids, input.statuses ?? ['awaiting_payment']],
  )) as { rowCount?: number | null };
  // 續報申請掛在這筆報名上，報名結束了就沒有人會去處理它
  await db.query(
    `update public.renewal_requests
        set status = 'resolved', resolved_by = $3, resolved_at = now(), resolution_note = left($4, 200)
      where org_id = $1::uuid and enrollment_id = any($2::uuid[]) and status = 'pending'`,
    [...ids, input.userId, input.note],
  );
  return requests.rowCount ?? 0;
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
            -- 報名已經結束的不標完成、不發「報名已完成」（#3477；結束時本該已取消，這裡是保險）
            AND enrollment_id NOT IN (SELECT id FROM enrollments WHERE status IN ('withdrawal', 'void'))
          RETURNING id, student_id, class_id, enrollment_id)
       SELECT d.id, d.student_id, s.name AS student_name, c.name AS class_name,
              EXISTS (SELECT 1 FROM enrollment_end_snapshots x JOIN enrollments e ON e.id = x.enrollment_id
                       WHERE x.enrollment_id = d.enrollment_id
                         AND e.effective_to < (now() AT TIME ZONE 'Asia/Taipei')::date) AS class_ended
         FROM done d JOIN students s ON s.id = d.student_id LEFT JOIN classes c ON c.id = d.class_id`,
    [invoiceId, orgId],
  );
  return rows.map((r) => ({ ...toChanged(r), classEnded: r['class_ended'] === true }));
}
