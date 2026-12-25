import type { Pool, PoolClient } from 'pg';

import { withTx } from './pg-tx';

/**
 * 退費之後這張帳單怎麼辦（#3297 R22，擁有者 12-25 裁）。
 *
 * - **不收了**（`waive`）：同一張帳單補一列負的 `adjustment`，應繳跟著減少、帳單留著（不作廢），
 *   顯示「已退費，不用再繳」。整批開帳的去重只認學費明細，所以不會重開。堂數制一起扣掉退錢的堂數
 *   （`session_packs.released_count`）。
 * - **收錯了，要重收**（`recollect`）：不補，帳單照推導回到待繳。
 * - 只退多繳的部分（退完仍繳清）不問、不補。
 *
 * 帳單狀態照 `lib/invoice-status.ts` 推導，不另加狀態。那列靠 `refund_payment_id` 找得回來，
 * 改選時新增或刪掉它；之後又收過款就不能改（`RECOLLECTED`）。
 */

export type RefundDisposition = 'waive' | 'recollect';

export const WAIVED_ITEM_NOTE = '已退費，不用再繳';

/** 退完還欠錢才要問（只退多繳的部分不問） */
export function needsDisposition(total: number, netAfterRefund: number): boolean {
  return netAfterRefund < total;
}

/** 「不收了」少收多少：退的錢裡、超過多繳的那一段（帳單剛好回到繳清） */
export function waiveAmount(refund: number, total: number, netAfterRefund: number): number {
  return Math.max(0, Math.min(refund, total - netAfterRefund));
}

export interface WaiveInput {
  readonly orgId: string;
  readonly invoiceId: string;
  readonly paymentId: string;
  readonly refundAmount: number;
  /** 退費之後的明細合計與淨額（呼叫端已在鎖內算好） */
  readonly total: number;
  readonly netAfterRefund: number;
  /** 一張帳單多班時必填；只有一班可省 */
  readonly enrollmentId: string | null;
  /** 堂數制扣幾堂；不給＝照金額換算（少收 ÷ 單價，四捨五入） */
  readonly releasedSessions: number | null;
}

export type WaiveOutcome =
  | { readonly status: 'enrollment-required' }
  | { readonly status: 'enrollment-not-on-invoice' }
  | {
      readonly status: 'done';
      readonly itemId: string | null;
      readonly amount: number;
      readonly releasedSessions: number;
    };

/** 這張帳單上的報名（學費、堂數包等有掛報名的明細；R22 的負明細本身不算） */
async function invoiceEnrollments(db: PoolClient, invoiceId: string): Promise<string[]> {
  const { rows } = await db.query<{ enrollment_id: string }>(
    `SELECT DISTINCT enrollment_id FROM invoice_items
      WHERE invoice_id = $1 AND enrollment_id IS NOT NULL AND refund_payment_id IS NULL`,
    [invoiceId],
  );
  return rows.map((r) => r.enrollment_id);
}

/** 這張帳單上、這個報名的堂數包（依建立先後） */
async function packsOnInvoice(db: PoolClient, invoiceId: string, enrollmentId: string) {
  const { rows } = await db.query<{
    id: string;
    purchased_count: number;
    released_count: number;
    item_amount: string;
  }>(
    `SELECT sp.id, sp.purchased_count, sp.released_count, ii.amount AS item_amount
       FROM session_packs sp
       JOIN invoice_items ii ON ii.id = sp.invoice_item_id
      WHERE ii.invoice_id = $1 AND sp.enrollment_id = $2
      ORDER BY sp.created_at, sp.id
      FOR UPDATE OF sp`,
    [invoiceId, enrollmentId],
  );
  return rows;
}

/**
 * 「不收了」退的是哪一班的錢：帶了就要在這張帳單上；沒帶時只有一班就是它、好幾班要選、沒有班（餐費單）是 null。
 * **寫任何東西之前呼叫**——不過就整筆不寫。
 */
export async function resolveWaiveEnrollment(
  db: PoolClient,
  invoiceId: string,
  enrollmentId: string | null,
): Promise<{ enrollmentId: string | null } | 'enrollment-required' | 'enrollment-not-on-invoice'> {
  const enrollments = await invoiceEnrollments(db, invoiceId);
  if (enrollmentId !== null) {
    return enrollments.includes(enrollmentId) ? { enrollmentId } : 'enrollment-not-on-invoice';
  }
  if (enrollments.length > 1) return 'enrollment-required';
  return { enrollmentId: enrollments[0] ?? null };
}

/** 在呼叫端的交易裡補「不收了」那列（帳單已鎖、報名已 resolve） */
export async function applyWaiveInTx(db: PoolClient, input: WaiveInput): Promise<WaiveOutcome> {
  const resolved = await resolveWaiveEnrollment(db, input.invoiceId, input.enrollmentId);
  if (typeof resolved === 'string') return { status: resolved };
  const enrollmentId = resolved.enrollmentId;

  const amount = waiveAmount(input.refundAmount, input.total, input.netAfterRefund);
  if (amount <= 0) return { status: 'done', itemId: null, amount: 0, releasedSessions: 0 };

  // 堂數制：扣掉退錢的堂數，先買的包先扣；超過還沒釋放的就扣到滿為止
  let released = 0;
  if (enrollmentId !== null) {
    const packs = await packsOnInvoice(db, input.invoiceId, enrollmentId);
    if (packs.length > 0) {
      const purchased = packs.reduce((s, p) => s + p.purchased_count, 0);
      const paidFor = packs.reduce((s, p) => s + Number(p.item_amount), 0);
      const wanted =
        input.releasedSessions ?? (paidFor > 0 ? Math.round((amount * purchased) / paidFor) : 0);
      let left = wanted;
      for (const p of packs) {
        const take = Math.min(left, p.purchased_count - p.released_count);
        if (take <= 0) continue;
        await db.query(
          `UPDATE session_packs SET released_count = released_count + $2 WHERE id = $1`,
          [p.id, take],
        );
        left -= take;
        released += take;
      }
    }
  }

  const ins = await db.query<{ id: string }>(
    `INSERT INTO invoice_items
         (invoice_id, type, enrollment_id, amount, note, refund_payment_id, released_sessions)
       VALUES ($1, 'adjustment', $2, $3, $4, $5, $6) RETURNING id`,
    [
      input.invoiceId,
      enrollmentId,
      -amount,
      WAIVED_ITEM_NOTE,
      input.paymentId,
      released > 0 ? released : null,
    ],
  );
  return { status: 'done', itemId: ins.rows[0]!.id, amount, releasedSessions: released };
}

export interface ChangeDispositionInput {
  readonly orgId: string;
  readonly invoiceId: string;
  readonly paymentId: string;
  readonly to: RefundDisposition;
  readonly enrollmentId: string | null;
  readonly releasedSessions: number | null;
}

export type ChangeDispositionOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'voided' }
  /** 這筆退費之後又收過款：已經重新收了，不能再改（擁有者 12-25） */
  | { readonly status: 'recollected' }
  | { readonly status: 'unchanged' }
  | { readonly status: 'enrollment-required' }
  | { readonly status: 'enrollment-not-on-invoice' }
  | {
      readonly status: 'done';
      readonly from: RefundDisposition;
      readonly to: RefundDisposition;
      readonly amount: number;
      readonly releasedSessions: number;
    };

export function changeRefundDisposition(
  pool: Pool,
  input: ChangeDispositionInput,
): Promise<ChangeDispositionOutcome> {
  return withTx(pool, async (db) => {
    const inv = await db.query<{ voided_at: string | null }>(
      `SELECT voided_at FROM invoices WHERE id = $1 AND org_id = $2 FOR UPDATE`,
      [input.invoiceId, input.orgId],
    );
    if (inv.rows.length === 0) return { status: 'not-found' };
    if (inv.rows[0]!.voided_at) return { status: 'voided' };

    const refund = await db.query<{ amount: string }>(
      `SELECT amount FROM payment_records
        WHERE id = $1 AND invoice_id = $2 AND org_id = $3 AND kind = 'refund'`,
      [input.paymentId, input.invoiceId, input.orgId],
    );
    if (refund.rows.length === 0) return { status: 'not-found' };

    // 時間在 SQL 裡比：created_at 經 JS Date 會掉到毫秒，同一毫秒內先收後退會被誤判成「退費後又收」
    const later = await db.query(
      `SELECT 1 FROM payment_records
        WHERE invoice_id = $1 AND kind = 'payment'
          AND created_at > (SELECT created_at FROM payment_records WHERE id = $2) LIMIT 1`,
      [input.invoiceId, input.paymentId],
    );
    if (later.rows.length > 0) return { status: 'recollected' };

    const existing = await db.query<{
      id: string;
      enrollment_id: string | null;
      amount: string;
      released_sessions: number | null;
    }>(
      `SELECT id, enrollment_id, amount, released_sessions FROM invoice_items
        WHERE refund_payment_id = $1`,
      [input.paymentId],
    );
    const item = existing.rows[0];

    if (input.to === 'recollect') {
      if (!item) return { status: 'unchanged' };
      let restored = 0;
      if (item.released_sessions && item.enrollment_id) {
        // 後扣的先還（跟扣的順序相反）
        const packs = (await packsOnInvoice(db, input.invoiceId, item.enrollment_id)).reverse();
        let left = item.released_sessions;
        for (const p of packs) {
          const give = Math.min(left, p.released_count);
          if (give <= 0) continue;
          await db.query(
            `UPDATE session_packs SET released_count = released_count - $2 WHERE id = $1`,
            [p.id, give],
          );
          left -= give;
          restored += give;
        }
      }
      await db.query(`DELETE FROM invoice_items WHERE id = $1`, [item.id]);
      return {
        status: 'done',
        from: 'waive',
        to: 'recollect',
        amount: -Number(item.amount),
        releasedSessions: restored,
      };
    }

    if (item) return { status: 'unchanged' };
    const totals = await db.query<{ total: string; net: string }>(
      `SELECT
         (SELECT COALESCE(SUM(amount), 0) FROM invoice_items WHERE invoice_id = $1) AS total,
         (SELECT COALESCE(SUM(CASE WHEN kind = 'refund' THEN -amount ELSE amount END), 0)
            FROM payment_records WHERE invoice_id = $1) AS net`,
      [input.invoiceId],
    );
    const total = Number(totals.rows[0]!.total);
    const net = Number(totals.rows[0]!.net);
    if (!needsDisposition(total, net)) return { status: 'unchanged' };
    const r = await applyWaiveInTx(db, {
      orgId: input.orgId,
      invoiceId: input.invoiceId,
      paymentId: input.paymentId,
      refundAmount: Number(refund.rows[0]!.amount),
      total,
      netAfterRefund: net,
      enrollmentId: input.enrollmentId,
      releasedSessions: input.releasedSessions,
    });
    if (r.status !== 'done') return r;
    return {
      status: 'done',
      from: 'recollect',
      to: 'waive',
      amount: r.amount,
      releasedSessions: r.releasedSessions,
    };
  });
}
