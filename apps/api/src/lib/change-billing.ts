import type { Pool, PoolClient } from 'pg';

import { priceFirstItem, type BillingMode, type NoBillingPeriod } from './enrollment-first-invoice';
import { withTx } from './pg-tx';
import type { ActivatedRow, ChangedRow } from './record-payment';
import { attendanceStatusesViaSql, packSince } from './session-pack-sql';
import { remainingSessions } from './session-pack';
import { addDaysToDateString } from './taipei-date';
import { classFeeLeft } from './session-waivers';
import { BadAmounts, reissueInvoice } from './void-invoice';

/**
 * 改計費方式（擁有者 2026-12-25 R36，#3373）。
 *
 * - **待繳費**：沒付過錢，同一筆交易作廢舊單、照新方式重開。同一張單上的別班、餐費、折扣照搬，期限沿用。
 * - **付過錢的**：已經開的帳單不動，新方式從 `billing_from` 那天起算。
 *
 * 試算（`write: false`）與存檔走同一段，看到的數字就是會寫的數字。
 */

export interface BillingChangeInput {
  readonly orgId: string;
  readonly userId: string;
  readonly enrollmentId: string;
  readonly today: string;
  readonly billingMode: BillingMode;
  readonly feeTemplateId: string;
  readonly agreedAmount: number | null;
  readonly adjustmentNote: string | null;
  /** 只有待繳費改成堂數制用得到 */
  readonly sessionCount: number | null;
}

export interface BillingChangePlan {
  /** 作廢重開的那張；null＝不動帳單 */
  readonly reissue: {
    readonly invoiceId: string;
    readonly invoiceNo: string | null;
    readonly oldTotal: number;
    readonly newTotal: number;
    readonly dueDate: string | null;
    /** 新學費怎麼算的（「依剩餘堂數折算…」） */
    readonly note: string | null;
    /** 家長回報過這張已轉帳：會跟著搬到新單 */
    readonly reported: boolean;
  } | null;
  /** 新方式從哪天起算；null＝計費方式沒換，或沒開過帳（照報名開始日） */
  readonly from: string | null;
  /** 堂數制改掉時手上還沒用完的堂數；系統不折，要退由行政到帳單處理 */
  readonly sessionsLeft: number | null;
}

export type BillingChangeError =
  | 'not-found'
  /** 已退班或作廢 */
  | 'closed'
  | 'invalid-fee-template'
  | 'session-count-required'
  /** 議價沒寫原因，或算出來是 0 元沒寫原因 */
  | 'note-required'
  /** 這筆報名有兩張以上（或一張上有兩筆）還沒繳的學費 */
  | 'many-invoices'
  /** 帳單上的折扣比新學費還多 */
  | 'negative-total'
  /** 待繳費的堂數包退過堂：換掉那包會把退掉的堂數還回來、少收的錢卻照抄（#3434 二讀） */
  | 'pack-refunded'
  /** 跟畫面上試算的不一樣（帳單剛剛變了） */
  | 'stale';

export type BillingChangeResult =
  | { readonly ok: false; readonly reason: BillingChangeError }
  /** 沒有包含開始日（或開課日）的期：帶著是哪一天、哪個期制 */
  | { readonly ok: false; readonly reason: NoBillingPeriod }
  | {
      readonly ok: true;
      readonly plan: BillingChangePlan;
      readonly reopened: {
        readonly id: string;
        readonly activated: readonly ActivatedRow[];
        readonly completed: readonly ChangedRow[];
      } | null;
    };

const fail = <T extends BillingChangeError | NoBillingPeriod>(reason: T) =>
  ({ ok: false, reason }) as const;

const MODE_LABEL: Record<BillingMode, string> = {
  monthly: '月繳',
  period: '期繳',
  session_pack: '堂數制',
};

interface EnrollmentRow {
  class_id: string;
  student_id: string;
  status: string;
  billing_mode: BillingMode | null;
  fee_template_id: string | null;
  agreed_amount: number | null;
  created_at: string;
  effective_from: string;
  effective_to: string | null;
  billing_from: string | null;
  calendar_id: string | null;
  leave_deducts_session: boolean;
}

export function changeBilling(
  pool: Pool,
  input: BillingChangeInput,
  /** 存檔時帶畫面上看到的試算；不給＝只試算、什麼都不寫 */
  expected?: Pick<BillingChangePlan, 'reissue' | 'from'>,
): Promise<BillingChangeResult> {
  // 重開照抄少收（#3434）：新學費不夠減那班已經少收的，回滾、回 negative-total
  return withTx(pool, (db) => changeInTx(db, input, expected)).catch((err: unknown) => {
    if (err instanceof BadAmounts) return fail('negative-total');
    throw err;
  });
}

async function changeInTx(
  db: PoolClient,
  input: BillingChangeInput,
  expected: Pick<BillingChangePlan, 'reissue' | 'from'> | undefined,
): Promise<BillingChangeResult> {
  const ids = [input.orgId, input.enrollmentId];
  // 鎖的順序同收款、作廢、移除：先帳單再報名；等鎖時可能剛開了新的，再鎖一次
  const lockInvoices = () =>
    db.query(
      `select i.id from public.invoices i
        where i.org_id = $1::uuid
          and exists (select 1 from public.invoice_items ii
                       where ii.invoice_id = i.id and ii.enrollment_id = $2::uuid)
        order by i.id for update`,
      ids,
    );
  await lockInvoices();
  const { rows } = await db.query<EnrollmentRow>(
    `select e.class_id, e.student_id, e.status::text, e.billing_mode::text, e.fee_template_id,
            e.agreed_amount::int, e.created_at::text, e.effective_from::text, e.effective_to::text, e.billing_from::text,
            (select ft.calendar_id from public.fee_templates ft where ft.id = e.fee_template_id),
            c.leave_deducts_session
       from public.enrollments e join public.classes c on c.id = e.class_id
      where e.org_id = $1::uuid and e.id = $2::uuid for update of e`,
    ids,
  );
  const enrollment = rows[0];
  if (!enrollment) return fail('not-found');
  if (['withdrawal', 'void'].includes(enrollment.status)) return fail('closed');
  await lockInvoices();

  const { rows: templates } = await db.query<{ amount: number; calendar_id: string | null }>(
    `select amount::int, calendar_id from public.fee_templates
      where id = $1 and org_id = $2 and billing_mode::text = $3 and (is_active or id = $4)`,
    // 停用的方案不能新選，但本來就用它的可以只改談定金額
    [input.feeTemplateId, input.orgId, input.billingMode, enrollment.fee_template_id],
  );
  const template = templates[0];
  if (!template) return fail('invalid-fee-template');
  const note = input.adjustmentNote?.trim() || null;
  const negotiated = input.agreedAmount !== null && input.agreedAmount !== template.amount;
  if (negotiated && !note) return fail('note-required');

  const sameTerms =
    enrollment.billing_mode === input.billingMode &&
    enrollment.fee_template_id === input.feeTemplateId &&
    enrollment.agreed_amount === input.agreedAmount;
  // 換期制跟換方式一樣：同一段日期會落在兩個期制的期裡，各收一次
  const sameBasis =
    enrollment.billing_mode === input.billingMode &&
    enrollment.calendar_id === template.calendar_id;

  let plan: BillingChangePlan = { reissue: null, from: null, sessionsLeft: null };
  let reissue: Awaited<ReturnType<typeof planReissue>> = null;
  if (enrollment.status === 'pending_payment') {
    reissue = await planReissue(db, input, enrollment, note, sameTerms);
    if (typeof reissue === 'string') return fail(reissue);
    if (reissue && 'status' in reissue) return fail(reissue);
    if (reissue) plan = { ...plan, reissue: reissue.summary };
  } else if (!sameBasis) {
    plan = { ...plan, ...(await planLater(db, input, enrollment)) };
  }

  if (!expected) return { ok: true, plan, reopened: null };
  if (
    expected.from !== plan.from ||
    expected.reissue?.invoiceId !== plan.reissue?.invoiceId ||
    expected.reissue?.newTotal !== plan.reissue?.newTotal
  ) {
    return fail('stale');
  }

  const switched = enrollment.status !== 'pending_payment' && !sameBasis;
  await db.query(
    `update public.enrollments
        set billing_mode = $3, fee_template_id = $4, agreed_amount = $5, adjustment_note = $6,
            billing_from = case when $7 then $8::date else billing_from end
      where org_id = $1::uuid and id = $2::uuid`,
    [...ids, input.billingMode, input.feeTemplateId, input.agreedAmount, note, switched, plan.from],
  );
  if (switched && enrollment.billing_mode === 'session_pack') {
    await db.query(
      `update public.session_packs set closed_on = $3::date, counts_from = $4::date
        where org_id = $1::uuid and enrollment_id = $2::uuid and closed_on is null`,
      [...ids, plan.from, enrollment.billing_from],
    );
  }
  // 改錯了、還沒到起算日就改回堂數制：堂數照原本的算
  if (switched && input.billingMode === 'session_pack') {
    await db.query(
      `update public.session_packs set closed_on = null, counts_from = null
        where org_id = $1::uuid and enrollment_id = $2::uuid and closed_on > $3::date`,
      [...ids, input.today],
    );
  }
  if (!reissue || typeof reissue === 'string' || 'status' in reissue)
    return { ok: true, plan, reopened: null };

  const reopened = await reissueInvoice(
    db,
    {
      orgId: input.orgId,
      userId: input.userId,
      invoiceId: reissue.summary.invoiceId,
      reason: `改計費方式：${enrollment.billing_mode ? MODE_LABEL[enrollment.billing_mode] : '未設定'} → ${MODE_LABEL[input.billingMode]}`,
      today: input.today,
    },
    { kind: 'reopen', amounts: {} },
    { itemId: reissue.itemId, ...reissue.item },
  );
  // 金額上面算過了，期限沿用：這兩種都不會發生
  if (typeof reopened === 'string') throw new Error(`reissue failed: ${reopened}`);
  return { ok: true, plan, reopened };
}

/** 待繳費：找出要換掉的那筆學費，照新方式重算第一期。null＝沒有帳單可換，只改設定 */
async function planReissue(
  db: PoolClient,
  input: BillingChangeInput,
  enrollment: EnrollmentRow,
  note: string | null,
  sameTerms: boolean,
) {
  const { rows: items } = await db.query<{
    id: string;
    amount: number;
    invoice_id: string;
    invoice_no: string | null;
    due_date: string | null;
    total: number;
    reported: boolean;
    session_count: number | null;
  }>(
    `select ii.id, ii.amount::int, i.id as invoice_id, i.invoice_no, i.due_date::text,
            (select sum(x.amount)::int from public.invoice_items x where x.invoice_id = i.id) as total,
            exists (select 1 from public.payment_reports pr
                     where pr.invoice_id = i.id and pr.status = 'pending') as reported,
            (select sum(p.purchased_count)::int from public.session_packs p
              where p.invoice_item_id = ii.id) as session_count
       from public.invoice_items ii join public.invoices i on i.id = ii.invoice_id
      where i.org_id = $1::uuid and ii.enrollment_id = $2::uuid and i.voided_at is null
        and ii.type in ('tuition', 'session_pack')`,
    [input.orgId, input.enrollmentId],
  );
  if (items.length === 0) return null;
  if (sameTerms && (input.sessionCount ?? items[0]!.session_count) === items[0]!.session_count) {
    return null;
  }
  if (items.length > 1) return 'many-invoices' as const;
  const old = items[0]!;
  const { rows: refunded } = await db.query(
    `select 1 from public.session_waivers w join public.session_packs p on p.id = w.session_pack_id
      where w.org_id = $1::uuid and p.invoice_item_id = $2::uuid limit 1`,
    [input.orgId, old.id],
  );
  if (refunded.length > 0) return 'pack-refunded' as const;
  const sessionCount =
    input.billingMode === 'session_pack' ? (input.sessionCount ?? old.session_count) : null;
  if (input.billingMode === 'session_pack' && !sessionCount) {
    return 'session-count-required' as const;
  }
  const priced = await priceFirstItem(db, {
    orgId: input.orgId,
    studentId: enrollment.student_id,
    classId: enrollment.class_id,
    billingMode: input.billingMode,
    feeTemplateId: input.feeTemplateId,
    agreedAmount: input.agreedAmount,
    effectiveFrom: enrollment.effective_from,
    effectiveTo: enrollment.effective_to,
    currentTemplateId: enrollment.fee_template_id,
    createdAt: new Date(enrollment.created_at).toISOString(),
  });
  if (priced.status === 'no-billing-period') return priced;
  if (priced.status !== 'ok') return priced.status;
  if (priced.amount === 0 && !note) return 'note-required' as const;
  // 這班的課表更正少收（#3481）不帶到新單：重算用刪課後的課表，那堂已經不在了（reissueInvoice 同一條）
  const { rows: fixes } = await db.query<{ n: number }>(
    `select coalesce(sum(-ii.amount), 0)::int as n
       from public.invoice_items ii join public.refund_actions a on a.id = ii.refund_action_id
      where ii.invoice_id = $1::uuid and ii.enrollment_id = $2::uuid and a.reason = 'schedule_fix'`,
    [old.invoice_id, input.enrollmentId],
  );
  const scheduleFixed = fixes[0]!.n;
  const newTotal = old.total - old.amount + priced.amount + scheduleFixed;
  if (newTotal < 0) return 'negative-total' as const;
  // 這班已經少收的照抄到新單（#3434），新學費要夠減；試算就擋，不等存檔
  const left = await classFeeLeft(db, {
    orgId: input.orgId,
    invoiceId: old.invoice_id,
    enrollmentId: input.enrollmentId,
  });
  if (left + scheduleFixed - old.amount + priced.amount < 0) return 'negative-total' as const;
  const itemNote = priced.amount === 0 ? note : priced.note;
  return {
    itemId: old.id,
    item: {
      type: input.billingMode === 'session_pack' ? ('session_pack' as const) : ('tuition' as const),
      amount: priced.amount,
      periodMonth: priced.periodMonth,
      billingPeriodId: priced.billingPeriodId,
      note: itemNote,
      billedSessions: priced.billedSessions,
      billedTotalSessions: priced.billedTotalSessions,
      sessionCount,
    },
    summary: {
      invoiceId: old.invoice_id,
      invoiceNo: old.invoice_no,
      oldTotal: old.total,
      newTotal,
      dueDate: old.due_date,
      note: itemNote,
      reported: old.reported,
    },
  };
}

/** 付過錢的：新方式從哪天起算 */
async function planLater(
  db: PoolClient,
  input: BillingChangeInput,
  enrollment: EnrollmentRow,
): Promise<Pick<BillingChangePlan, 'from' | 'sessionsLeft'>> {
  const { rows } = await db.query<{ billed_to: string | null }>(
    `select max(coalesce(bp.end_date, (ii.period_month + interval '1 month - 1 day')::date))::text as billed_to
       from public.invoice_items ii
       join public.invoices i on i.id = ii.invoice_id and i.voided_at is null
       left join public.billing_periods bp on bp.id = ii.billing_period_id
      where i.org_id = $1::uuid and ii.enrollment_id = $2::uuid and ii.type = 'tuition'`,
    [input.orgId, input.enrollmentId],
  );
  const billedTo = rows[0]?.billed_to ?? null;
  // 上次改方式的起算日以前，已經用別的方式算過，沒開過帳單也不能從頭再算。
  // 例外：改錯了、還沒到起算日就改回堂數制，照原本的算
  const undo =
    input.billingMode === 'session_pack' && (enrollment.billing_from ?? '') > input.today;
  const countedFrom = undo
    ? await packSince(db, {
        orgId: input.orgId,
        enrollmentId: input.enrollmentId,
        asOf: input.today,
      })
    : enrollment.billing_from;
  const afterBilled =
    [billedTo ? addDaysToDateString(billedTo, 1) : null, countedFrom]
      .filter((d) => d !== null)
      .sort()
      .at(-1) ?? null;
  if (enrollment.billing_mode !== 'session_pack') return { from: afterBilled, sessionsLeft: null };

  const { rows: packs } = await db.query<{
    purchasedCount: number;
    releasedCount: number;
  }>(
    `select purchased_count as "purchasedCount", released_count as "releasedCount"
       from public.session_packs
      where org_id = $1::uuid and enrollment_id = $2::uuid and closed_on is null`,
    [input.orgId, input.enrollmentId],
  );
  // 一堂都沒買過就沒有「這個月照舊用堂數」
  if (packs.length === 0) return { from: afterBilled, sessionsLeft: null };
  const [year, month] = input.today.split('-').map(Number);
  const nextMonth = new Date(Date.UTC(year!, month!, 1)).toISOString().slice(0, 10);
  const left = remainingSessions(
    packs,
    await attendanceStatusesViaSql(db, {
      orgId: input.orgId,
      classId: enrollment.class_id,
      studentId: enrollment.student_id,
      enrollmentId: input.enrollmentId,
      since: enrollment.billing_from,
    }),
    enrollment.leave_deducts_session,
  );
  return {
    from: afterBilled && afterBilled > nextMonth ? afterBilled : nextMonth,
    sessionsLeft: left > 0 ? left : null,
  };
}
