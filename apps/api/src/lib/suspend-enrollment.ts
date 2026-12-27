import type { Pool } from 'pg';

import type { Queryable } from './identity-sql';
import { withTx } from './pg-tx';
import { addDaysToDateString } from './taipei-date';
import {
  ATTENDANCE,
  cancelMeals,
  lockForWithdrawal,
  readEnrollment,
  readMeals,
  type SettlementMeal,
} from './withdraw-settlement';

/**
 * 停權（擁有者 R47、R48，#3403）：改狀態、取消之後的餐、清掉還沒開始的課的出席（#3534）同一筆交易。學費帳單不動，只提醒還有多少沒繳（R23）。
 * 恢復之後**不會**把取消的餐訂回來。
 */
interface SuspendKey {
  readonly orgId: string;
  readonly enrollmentId: string;
  readonly today: string;
}

export interface SuspensionPlan {
  readonly today: string;
  /** 這筆報名的帳單還有多少沒繳（整張算） */
  readonly unpaid: number;
  /** 明天起訂了的餐，那天在這間分校沒有別的課 */
  readonly mealsAfter: readonly SettlementMeal[];
  /** 今天的：多半已經訂了，預設照收 */
  readonly mealsToday: readonly SettlementMeal[];
}

type SuspensionError = 'not-found' | 'not-active' | 'stale' | 'negative';
type Failed = { readonly ok: false; readonly reason: SuspensionError };

export async function planSuspension(
  db: Queryable,
  input: SuspendKey,
): Promise<
  { readonly ok: true; readonly plan: SuspensionPlan; readonly studentId: string } | Failed
> {
  const { orgId, enrollmentId, today } = input;
  const enrollment = await readEnrollment(db, orgId, enrollmentId);
  if (!enrollment) return { ok: false, reason: 'not-found' };
  if (enrollment.status !== 'active') return { ok: false, reason: 'not-active' };
  // 這班從今天起就不算有課：等於最後上課日是昨天
  const meals = await readMeals(db, input, enrollment, addDaysToDateString(today, -1));
  const { rows } = await db.query(
    `select coalesce(sum(greatest(0,
              (select coalesce(sum(amount), 0) from public.invoice_items where invoice_id = i.id)
              - (select coalesce(sum(case when kind = 'refund' then -amount else amount end), 0)
                   from public.payment_records where invoice_id = i.id))), 0)::int as unpaid
       from public.invoices i
      where i.org_id = $1::uuid and i.voided_at is null
        and exists (select 1 from public.invoice_items ii
                     where ii.invoice_id = i.id and ii.enrollment_id = $2::uuid)`,
    [orgId, enrollmentId],
  );
  return {
    ok: true,
    studentId: enrollment.student_id,
    plan: {
      today,
      unpaid: (rows[0] as { unpaid: number }).unpaid,
      mealsAfter: meals.filter((m) => m.date > today),
      mealsToday: meals.filter((m) => m.date === today),
    },
  };
}

/** 做到一半才發現不行：前面寫的整筆退回 */
class NegativeInvoice extends Error {}

export async function suspendEnrollment(
  pool: Pool,
  input: SuspendKey & {
    readonly reason: string;
    readonly cancelMeals: readonly string[];
    /** 台北現在 `HH:MM` */
    readonly now: string;
  },
): Promise<
  | { readonly ok: true; readonly mealsCancelled: number; readonly attendanceCleared: number }
  | Failed
> {
  try {
    return await withTx(pool, async (db) => {
      await lockForWithdrawal(db, input);
      const planned = await planSuspension(db, input);
      if (!planned.ok) return planned;
      const listed = [...planned.plan.mealsAfter, ...planned.plan.mealsToday];
      const picked = listed.filter((m) => input.cancelMeals.includes(m.date));
      if (picked.length !== new Set(input.cancelMeals).size) return { ok: false, reason: 'stale' };
      await db.query(
        `update public.enrollments
            set status = 'suspended', status_changed_at = $3::date, status_reason = $4
          where org_id = $1::uuid and id = $2::uuid`,
        [input.orgId, input.enrollmentId, input.today, input.reason],
      );
      const mealsCancelled = await cancelMeals(db, input, planned.studentId);
      const { rows } = await db.query(
        `select 1 from public.invoice_items where invoice_id = any($1::uuid[])
          group by invoice_id having sum(amount) < 0`,
        [picked.flatMap((m) => m.invoiceId ?? [])],
      );
      if (rows.length > 0) throw new NegativeInvoice();
      // 早上刷過卡的，當天還沒上的課也寫了出席；停著的堂認出席（`studentPausedSql`），不清會多扣一堂。
      // 已經開始的留著：他真的有來。同一天恢復時照卡補回（`fillActivatedAttendance`）
      const cleared = await db.query(
        `delete from public.attendance_records
          where org_id = $1::uuid and id in (
            select ar.id ${ATTENDANCE} and ar.status = 'present'
               and (s.session_date > $3::date or (s.session_date = $3::date and s.start_time > $4::time)))`,
        [input.orgId, input.enrollmentId, input.today, input.now],
      );
      return { ok: true, mealsCancelled, attendanceCleared: cleared.rowCount ?? 0 };
    });
  } catch (err) {
    if (err instanceof NegativeInvoice) return { ok: false, reason: 'negative' };
    throw err;
  }
}
