import type { Pool, PoolClient } from 'pg';

import type { CampusScope } from './campus-scope';
import { lockClassSeats } from './class-seats';
import { currentEnrollmentSql, isPastClassEnd } from './session-roster';
import {
  enrollWithFirstInvoice,
  type FirstInvoiceInput,
  type FirstInvoiceOutcome,
} from './enrollment-first-invoice';
import { withTx } from './pg-tx';
import {
  lockForWithdrawal,
  owedByInvoice,
  planSettlement,
  readEnrollment,
  SettleAbort,
  settleInTx,
  TRANSFER_NOTE,
  type PaidOff,
  type SettleInput,
  type SettlementError,
  type SettlementPlan,
} from './withdraw-settlement';

/**
 * 轉班（R21，#3299 設計第 2 版）＝舊班照退班結算（財務逐張填，系統不算建議值）＋新班照直接報名開第一張，
 * 同一個交易；新班直接是正式學生。同分校時，舊班**這次**可以退的錢直接付新班當場開的那一張（轉班折抵，
 * 討論席 12-31 定甲），抵不完的照 R47 退，系統不存餘額；換分校不抵。
 *
 * 不能轉：待繳費（轉一下就變正式，繞過 R19）、停權中（先恢復）、同一班、新班開始日不晚於舊班最後上課日
 * （同一天收兩次）、新班不在範圍、額滿、已結束、停用。
 */
export type TransferBlock =
  | 'pending-payment'
  | 'suspended'
  | 'same-class'
  | 'overlap'
  | 'class-not-found'
  | 'class-ended'
  | 'class-inactive'
  | 'full';

type NewClassTerms = Pick<
  FirstInvoiceInput,
  | 'billingMode'
  | 'feeTemplateId'
  | 'agreedAmount'
  | 'adjustmentNote'
  | 'amount'
  | 'amountNote'
  | 'issuedAt'
  | 'dueDate'
  | 'sessionCount'
  | 'canSetPrice'
>;

export interface TransferInput extends SettleInput, NewClassTerms {
  readonly scope: CampusScope;
  /** 新班 */
  readonly classId: string;
  /** 新班從哪天開始；可以是過去（晚辦的補得回來），要晚於舊班最後上課日 */
  readonly startDate: string;
}

export interface TransferCredit {
  readonly fromInvoiceId: string;
  readonly refundPaymentId: string;
  readonly paymentId: string;
  readonly amount: number;
}

export type TransferResult =
  | {
      readonly ok: true;
      readonly enrollmentId: string;
      readonly invoiceId: string;
      readonly invoiceNo: string | null;
      /** 新班第一張 */
      readonly amount: number;
      readonly dueDate: string;
      readonly sameCampus: boolean;
      readonly credits: readonly TransferCredit[];
      /** 新班那張抵完還要繳 */
      readonly newDue: number;
      /** 舊班處理完：還要收、抵完還多（要退給家長） */
      readonly oldDue: number;
      readonly refund: number;
      readonly lastDay: string;
      readonly lastDayUntil: string | null;
      readonly paidOff: readonly PaidOff[];
      readonly settled: {
        readonly invoices: ReadonlyArray<{
          id: string;
          waive: number | null;
          from: number;
          to: number;
        }>;
        readonly opened: ReadonlyArray<{ id: string; amount: number }>;
        readonly mealsCancelled: number;
        readonly attendanceCleared: number;
      };
    }
  | {
      readonly ok: false;
      readonly reason:
        TransferBlock | SettlementError | 'stale' | 'negative' | 'amount-invalid' | 'note-required';
    }
  /** 新班開不成（報名那段的原因照直接報名回） */
  | { readonly ok: false; readonly reason: 'first-invoice'; readonly outcome: FirstInvoiceOutcome };

type Failure = Extract<TransferResult, { ok: false }>;

/** 做到一半才發現不行：前面寫的（新班報名、舊班結算）整筆退回 */
class TransferAbort extends Error {
  constructor(readonly result: Failure) {
    super(result.reason);
  }
}

/** 舊報名的狀態擋不擋（視窗打開就讀，交易裡再判一次） */
function statusBlock(status: string): TransferBlock | null {
  if (status === 'pending_payment') return 'pending-payment';
  if (status === 'suspended') return 'suspended';
  return null;
}

/**
 * 轉班視窗要的：舊班結算（同退班視窗）、能不能轉、同不同分校。新班第一張的金額由網頁照直接報名的試算
 * （`POST /api/enrollments/proration-preview`）拿，不在這裡重算一次。
 *
 * **在一個最後退回的交易裡先把新班報名插進去再試算**（二讀 1）：送出時是先開新班、再讓 `settleInTx` 重算，
 * 新班那天有課的餐（`hasOtherClassSql`）不會再列出來要取消。視窗不照同一份資料算，就會列出送出時不認的餐，
 * 怎麼按都 409 `stale`。額滿、已結束也照 `lockClassSeats` 同一組判法（`currentEnrollmentSql`、`isPastClassEnd`）。
 */
export async function planTransfer(
  pool: Pick<Pool, 'connect'>,
  input: Parameters<typeof planSettlement>[1] & {
    readonly scope: CampusScope;
    readonly classId: string;
    readonly startDate: string;
  },
): Promise<
  | {
      readonly ok: true;
      readonly plan: SettlementPlan;
      readonly block: TransferBlock | null;
      readonly sameCampus: boolean;
    }
  | { readonly ok: false; readonly reason: SettlementError }
> {
  const db = await pool.connect();
  try {
    await db.query('begin');
    const old = await readEnrollment(db, input.orgId, input.enrollmentId);
    if (!old) return { ok: false, reason: 'not-found' };
    const { rows } = await db.query(
      `select c.campus_id, c.end_date::text as end_date, c.is_active, c.max_students,
              (select campus_id from public.classes where id = $3::uuid and org_id = $1::uuid) as old_campus,
              (select count(*) from public.enrollments e
                where e.class_id = c.id and e.org_id = $1::uuid and e.student_id <> $4::uuid
                  and ${currentEnrollmentSql('e', '$5::date')})::int as taken
         from public.classes c where c.id = $2::uuid and c.org_id = $1::uuid`,
      [input.orgId, input.classId, old.class_id, old.student_id, input.today],
    );
    const cls = rows[0] as
      | {
          campus_id: string;
          end_date: string | null;
          is_active: boolean;
          max_students: number;
          old_campus: string;
          taken: number;
        }
      | undefined;
    const inScope = !!cls && (input.scope === null || input.scope.includes(cls.campus_id));
    if (inScope && old.class_id !== input.classId) {
      // 已經在新班上的（送出會回已報名）不插：那一列本來就在，餐照它算
      await db.query(
        `insert into public.enrollments (org_id, class_id, student_id, status, effective_from)
         values ($1, $2, $3, 'active', $4::date)
         on conflict (class_id, student_id) where status not in ('withdrawal', 'void') do nothing`,
        [input.orgId, input.classId, old.student_id, input.startDate],
      );
    }
    const planned = await planSettlement(db, input);
    if (!planned.ok) return planned;
    const block: TransferBlock | null =
      statusBlock(old.status) ??
      (old.class_id === input.classId
        ? 'same-class'
        : !inScope
          ? 'class-not-found'
          : isPastClassEnd(cls.end_date, input.startDate, input.today)
            ? 'class-ended'
            : !cls.is_active
              ? 'class-inactive'
              : cls.taken >= cls.max_students
                ? 'full'
                : input.startDate <= planned.plan.lastDay
                  ? 'overlap'
                  : null);
    return {
      ok: true,
      plan: planned.plan,
      block,
      sameCampus: !!cls && cls.campus_id === cls.old_campus,
    };
  } finally {
    // 只是試算：插的那一列一定退掉
    await db.query('rollback').catch(() => undefined);
    db.release();
  }
}

/** 本體，跑在呼叫端給的交易裡；不行的丟 `TransferAbort`／`SettleAbort`，讓整筆退回 */
async function transferInTx(db: PoolClient, input: TransferInput): Promise<TransferResult> {
  const { orgId, enrollmentId } = input;
  // 先帳單再報名（同退班、收款）；settleInTx 會再鎖一次自己的列，同一個交易裡重鎖不會等
  await lockForWithdrawal(db, input);
  const old = await readEnrollment(db, orgId, enrollmentId);
  if (!old) return { ok: false, reason: 'not-found' };
  const blocked = statusBlock(old.status);
  if (blocked) return { ok: false, reason: blocked };
  if (old.class_id === input.classId) return { ok: false, reason: 'same-class' };
  const planned = await planSettlement(db, input);
  if (!planned.ok) return planned;
  const { plan } = planned;
  if (input.startDate <= plan.lastDay) return { ok: false, reason: 'overlap' };

  const seats = await lockClassSeats(db, {
    orgId,
    classId: input.classId,
    studentIds: [old.student_id],
    effectiveFrom: input.startDate,
  });
  // 範圍外跟不存在一樣（c1），而且在名額之前判，不洩漏別校班的名額
  if (seats.status === 'not-found') return { ok: false, reason: 'class-not-found' };
  if (input.scope !== null && !input.scope.includes(seats.campusId)) {
    return { ok: false, reason: 'class-not-found' };
  }
  if (seats.status === 'class-ended') return { ok: false, reason: 'class-ended' };
  if (seats.status === 'class-inactive') return { ok: false, reason: 'class-inactive' };
  if (seats.status === 'over-quota') return { ok: false, reason: 'full' };

  const invoiceIds = plan.invoices.map((i) => i.id);
  const owedBefore = await owedByInvoice(db, orgId, invoiceIds);

  // 先開新班：開不成（沒寫原因、沒有收費期間、已在班上…）是回一個結果、不丟例外，
  // 先結算舊班再 return 會變成舊班退了、新班沒報（反方席必改 2）
  const enrolled = await enrollWithFirstInvoice(db, {
    orgId,
    userId: input.userId,
    studentId: old.student_id,
    classId: input.classId,
    billingMode: input.billingMode,
    feeTemplateId: input.feeTemplateId,
    agreedAmount: input.agreedAmount,
    adjustmentNote: input.adjustmentNote,
    effectiveFrom: input.startDate,
    effectiveTo: null,
    amount: input.amount,
    amountNote: input.amountNote,
    issuedAt: input.issuedAt,
    dueDate: input.dueDate,
    sessionCount: input.sessionCount,
    notes: null,
    canSetPrice: input.canSetPrice,
    activate: true,
  });
  if (enrolled.status !== 'done') {
    throw new TransferAbort({ ok: false, reason: 'first-invoice', outcome: enrolled });
  }
  await db.query(
    `update public.enrollments set transferred_from_enrollment_id = $3::uuid
      where org_id = $1::uuid and id = $2::uuid`,
    [orgId, enrolled.enrollmentId, enrollmentId],
  );

  const settled = await settleInTx(db, {
    ...input,
    kind: 'transfer',
    reason: `${TRANSFER_NOTE}${input.reason}`,
  });
  if (!settled.ok) throw new TransferAbort({ ok: false, reason: settled.reason });

  const { rows: campus } = await db.query<{ campus_id: string }>(
    'select campus_id from public.classes where id = $1::uuid and org_id = $2::uuid',
    [old.class_id, orgId],
  );
  const sameCampus = campus[0]?.campus_id === seats.campusId;
  const credits: TransferCredit[] = [];
  if (sameCampus && enrolled.amount > 0) {
    const owedAfter = await owedByInvoice(db, orgId, invoiceIds);
    const { rows: names } = await db.query<{ id: string; name: string }>(
      'select id, name from public.classes where id = any($1::uuid[]) and org_id = $2::uuid',
      [[old.class_id, input.classId], orgId],
    );
    const nameOf = new Map(names.map((r) => [r.id, r.name]));
    let left = enrolled.amount;
    for (const id of invoiceIds) {
      if (left === 0) break;
      // 只抵這次轉班多出來的：原本就多繳的、決定不退的不能一起抵走（反方席 ①-8）
      const extra =
        Math.max(0, -(owedAfter.get(id) ?? 0)) - Math.max(0, -(owedBefore.get(id) ?? 0));
      const amount = Math.min(left, extra);
      if (amount <= 0) continue;
      const { rows: out } = await db.query<{ id: string }>(
        `insert into public.payment_records (org_id, invoice_id, kind, amount, method, paid_at, note, recorded_by)
         values ($1, $2, 'refund', $3, 'class_transfer', $4::date, $5, $6) returning id`,
        [
          orgId,
          id,
          amount,
          input.today,
          `轉班折抵：轉到 ${nameOf.get(input.classId) ?? ''}`,
          input.userId,
        ],
      );
      const { rows: inn } = await db.query<{ id: string }>(
        `insert into public.payment_records
           (org_id, invoice_id, kind, amount, method, paid_at, note, recorded_by, offsets_payment_id)
         values ($1, $2, 'payment', $3, 'class_transfer', $4::date, $5, $6, $7) returning id`,
        [
          orgId,
          enrolled.invoiceId,
          amount,
          input.today,
          `轉班折抵：${nameOf.get(old.class_id) ?? ''} 轉來`,
          input.userId,
          out[0]!.id,
        ],
      );
      credits.push({
        fromInvoiceId: id,
        refundPaymentId: out[0]!.id,
        paymentId: inn[0]!.id,
        amount,
      });
      left -= amount;
    }
  }
  const credited = credits.reduce((n, c) => n + c.amount, 0);
  return {
    ok: true,
    enrollmentId: enrolled.enrollmentId,
    invoiceId: enrolled.invoiceId,
    invoiceNo: enrolled.invoiceNo,
    amount: enrolled.amount,
    dueDate: enrolled.dueDate,
    sameCampus,
    credits,
    newDue: enrolled.amount - credited,
    oldDue: settled.due,
    refund: settled.refund - credited,
    lastDay: settled.lastDay,
    lastDayUntil: settled.lastDayUntil,
    paidOff: settled.paidOff,
    settled: {
      invoices: settled.invoices,
      opened: settled.opened,
      mealsCancelled: settled.mealsCancelled,
      attendanceCleared: settled.attendanceCleared,
    },
  };
}

export async function transferWithSettlement(
  pool: Pool,
  input: TransferInput,
): Promise<TransferResult> {
  try {
    return await withTx(pool, (db) => transferInTx(db, input));
  } catch (err) {
    if (err instanceof TransferAbort) return err.result;
    if (err instanceof SettleAbort) return { ok: false, reason: err.reason };
    throw err;
  }
}
