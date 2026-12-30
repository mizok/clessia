import type { Pool } from 'pg';

import type { Queryable } from './identity-sql';
import { withTx } from './pg-tx';
import {
  recordPaymentInTx,
  type ActivatedRow,
  type ChangedRow,
  type ConfirmedReport,
} from './record-payment';
import { settleArrivalsInTx, type ArrivalsInput, type TickedArrival } from './unpaid-arrivals';

/**
 * 同一位學生的幾張帳單一次收（#2651 N-9）：家長在櫃台一次繳清好幾期，行政記一次。
 *
 * 一個交易：依 id 順序鎖住所選帳單（兩批同時進來不互鎖）→ 都在、都沒作廢、同一位學生 →
 * 在鎖內數每張尚欠 → 金額不能超過所選尚欠合計 → 依到期日先後沖（`allocateOldestFirst`）→
 * **每張各寫一筆收款**（`recordPaymentInTx`：收據號 trigger 各自取號、報名轉正式、申請完成都照單張那套）。
 * 任一步失敗整批回滾，不會只記到一半。
 *
 * 單張收款允許溢收；合併收**不允許**：多出來的錢不知道該掛在哪張（計畫席 12-02 裁）。
 * 分校範圍由呼叫端先查，這裡只守 org。
 */

export interface BatchPaymentInput {
  readonly orgId: string;
  readonly userId: string;
  readonly invoiceIds: readonly string[];
  readonly amount: number;
  readonly method: string;
  readonly paidAt: string;
  readonly note: string | null;
  readonly today: string;
  /** 繳費前刷卡那幾堂，行政看到的與勾的（#3490）；沒帶＝不補 */
  readonly arrivals?: ArrivalsInput;
}

export interface Allocation {
  readonly invoiceId: string;
  readonly amount: number;
  readonly paymentId: string;
  /** 這一筆收款轉正式的報名、完成的申請（交易外的稽核與通知要逐張帶 paymentId） */
  readonly activated: readonly ActivatedRow[];
  readonly completed: readonly ChangedRow[];
  /** 繳清結掉的家長回報（R25，#3352），交易外通知家長 */
  readonly confirmedReport: ConfirmedReport | null;
}

export type BatchPaymentOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'voided' }
  | { readonly status: 'mixed-students' }
  | { readonly status: 'exceeds-outstanding'; readonly outstanding: number }
  | {
      readonly status: 'done';
      readonly allocations: readonly Allocation[];
      readonly ticked: readonly TickedArrival[];
    };

export interface OpenInvoice {
  readonly id: string;
  readonly dueDate: string | null;
  readonly outstanding: number;
}

/**
 * 依到期日先後沖：早到期的先繳清，最後一張可能部分繳；沒有到期日的排最後，同日依 id。
 * 尚欠 0 的不分配。回傳只含分到錢的帳單（順序即沖銷順序）
 */
export function allocateOldestFirst(
  invoices: readonly OpenInvoice[],
  amount: number,
): Array<{ invoiceId: string; amount: number }> {
  const ordered = [...invoices].sort(
    (a, b) =>
      (a.dueDate === null ? 1 : 0) - (b.dueDate === null ? 1 : 0) ||
      (a.dueDate ?? '').localeCompare(b.dueDate ?? '') ||
      a.id.localeCompare(b.id),
  );
  const out: Array<{ invoiceId: string; amount: number }> = [];
  let left = amount;
  for (const inv of ordered) {
    if (left <= 0) break;
    const take = Math.min(left, Math.max(0, inv.outstanding));
    if (take > 0) out.push({ invoiceId: inv.id, amount: take });
    left -= take;
  }
  return out;
}

/** 這幾張各還欠多少；收款（鎖內）與收款前的預覽共用 */
export async function openInvoices(
  db: Queryable,
  orgId: string,
  ids: readonly string[],
): Promise<OpenInvoice[]> {
  const { rows } = await db.query(
    `SELECT i.id, i.due_date::text AS due_date,
            COALESCE((SELECT sum(amount) FROM invoice_items WHERE invoice_id = i.id), 0) AS total,
            COALESCE((SELECT sum(CASE WHEN kind = 'refund' THEN -amount ELSE amount END)
                        FROM payment_records WHERE invoice_id = i.id AND org_id = $1), 0) AS net
       FROM invoices i WHERE i.org_id = $1 AND i.id = ANY($2::uuid[])`,
    [orgId, ids],
  );
  return (rows as { id: string; due_date: string | null; total: string; net: string }[]).map(
    (r) => ({
      id: r.id,
      dueDate: r.due_date,
      outstanding: Math.max(0, Number(r.total) - Number(r.net)),
    }),
  );
}

export async function recordPaymentsBatch(
  pool: Pool,
  input: BatchPaymentInput,
): Promise<BatchPaymentOutcome> {
  const ids = [...new Set(input.invoiceIds)];
  return withTx(pool, async (db) => {
    const locked = await db.query<{
      id: string;
      student_id: string;
      voided_at: string | null;
    }>(
      `SELECT id, student_id, voided_at
         FROM invoices WHERE org_id = $1 AND id = ANY($2::uuid[])
        ORDER BY id FOR UPDATE`,
      [input.orgId, ids],
    );
    if (locked.rows.length !== ids.length) return { status: 'not-found' };
    if (locked.rows.some((r) => r.voided_at)) return { status: 'voided' };
    if (new Set(locked.rows.map((r) => r.student_id)).size > 1) return { status: 'mixed-students' };

    // 鎖住之後才數 —— 同一張同時被單張收款時，這裡會等它 COMMIT 再讀到新的已收
    const open = await openInvoices(db, input.orgId, ids);
    const outstanding = open.reduce((sum, inv) => sum + inv.outstanding, 0);
    if (input.amount > outstanding) return { status: 'exceeds-outstanding', outstanding };

    const allocations: Allocation[] = [];
    for (const share of allocateOldestFirst(open, input.amount)) {
      const r = await recordPaymentInTx(db, {
        orgId: input.orgId,
        userId: input.userId,
        invoiceId: share.invoiceId,
        kind: 'payment',
        amount: share.amount,
        method: input.method,
        paidAt: input.paidAt,
        proofPath: null,
        note: input.note,
        // 不帶入家長回報：繳清的那幾張由 recordPaymentInTx 結掉（#3216），沒繳清的留著等櫃檯對
        today: input.today,
      });
      // 上面已在鎖內擋過不存在與作廢；走到這裡就是不該發生的事 —— 丟出去讓整批回滾
      if (r.status !== 'done') throw new Error(`batch payment: unexpected ${r.status}`);
      allocations.push({
        ...share,
        paymentId: r.paymentId,
        activated: r.activated,
        completed: r.completed,
        confirmedReport: r.confirmedReport,
      });
    }
    const ticked = input.arrivals
      ? await settleArrivalsInTx(db, {
          ...input,
          enrollmentIds: allocations.flatMap((a) => a.activated.map((e) => e.id)),
          seen: input.arrivals,
        })
      : [];
    return { status: 'done', allocations, ticked };
  });
}
