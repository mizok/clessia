import type { Pool, PoolClient } from 'pg';

import { planTuitionItems, type PlannedTuitionItem } from './billing-run';
import { pendingRenewalStudentsViaSql } from './billing-run-sql';
import { billStudent, NothingToBill } from './billing-run-write';
import { TAKE_OVER_CLASS_END } from './cancelled-unmade';
import { classDays } from './class-days';
import type { Queryable } from './identity-sql';
import { periodMoves } from './period-moves';
import {
  billableCounts,
  billableSessions,
  countableRows,
  payableSessions,
} from './period-sessions';
import { withTx } from './pg-tx';
import { monthRange, type DateRange, type ProrationBasis } from './proration';
import { countDeductedSessions } from './session-pack';
import { attendanceStatusesViaSql, packSince } from './session-pack-sql';
import { currentEnrollmentSql } from './session-roster';
import { classFeeLeft, splitAmount } from './session-waivers';
import { countSuspended, suspensionMisses, type Uncounted } from './suspension-misses';
import { addDaysToDateString } from './taipei-date';
import { lockForWithdrawal, readEnrollment } from './withdraw-settlement';

/**
 * 恢復停權（#3455，設計 kb/wiki/architecture/resume-suspension.md）：已經開的帳單列出錯過哪幾堂，少收或退多少
 * 由有財務管理權限的人填，系統只做減法、守上限（擁有者 2026-12-27）；停權期間漏開的帳單當場補開，只收恢復後的課。
 * 改狀態、決定、每堂的「不收」紀錄、帳單同一筆交易。
 *
 * 試算（`planResume`）與真的恢復走同一支；恢復時鎖住之後重算，跟行政看到的不一樣就不寫。
 */

/** 帳單上的這筆減項，家長看到的就是這句 */
const WAIVE_NOTE = '停權沒上的課';
const NEW_INVOICE_NOTE = '恢復停權補開';

interface ResumeKey {
  readonly orgId: string;
  readonly enrollmentId: string;
  /** 台北今天 */
  readonly today: string;
}

/** 錯過的一堂。`pauseId`＝在哪一段停權裡 */
interface MissedSession {
  readonly sessionId: string;
  readonly pauseId: string;
  readonly date: string;
}

interface InvoicePlan {
  readonly id: string;
  readonly title: string;
  /** 帳單現在的總額（整張，不只這一班：有沒有多繳看整張） */
  readonly total: number;
  /** 已繳淨額（收款 − 退費） */
  readonly paid: number;
  /** 最多少收多少：這班在這張帳單剩下的學費 */
  readonly max: number;
  readonly sessions: readonly MissedSession[];
}

interface NewInvoicePlan {
  readonly title: string;
  readonly periodMonth: string | null;
  readonly billingPeriodId: string | null;
  /** `null`＝這期不開（整期都停權，或續課還在處理） */
  readonly tuition: PlannedTuitionItem | null;
  /** 數不出停幾堂：照原價開，財務自己看 */
  readonly uncounted: Uncounted | null;
  readonly pauseIds: readonly string[];
}

/** 已經開的帳單裡，停權期間還沒排的課：記不了「不收」，只提醒財務到帳單改 */
interface UnscheduledPlan {
  readonly id: string;
  readonly title: string;
  /** 固定課表上的日期；後面沒有固定課表、數不出來時是空的 */
  readonly dates: readonly string[];
}

/** 一張帳單最後怎麼處理。存進 `enrollment_pauses.resolution` */
export type ResumeChoice = 'reduce' | 'no_reduce' | 'refund' | 'no_refund';

/** 填了金額看減完有沒有多繳；沒填看這張繳清了沒 */
export function choiceOf(
  invoice: { readonly total: number; readonly paid: number },
  amount: number | null,
): ResumeChoice {
  if (amount === null) return invoice.paid >= invoice.total ? 'no_refund' : 'no_reduce';
  return invoice.paid > invoice.total - amount ? 'refund' : 'reduce';
}

/** 一段停權存一個值：有退就退，其次減；沒有錯過的課或堂數制是 `no_reduce`，不留空 */
export function pauseResolution(choices: readonly ResumeChoice[]): ResumeChoice {
  const order: readonly ResumeChoice[] = ['refund', 'reduce', 'no_refund'];
  return order.find((c) => choices.includes(c)) ?? 'no_reduce';
}

export interface ResumePlan {
  readonly studentId: string;
  readonly classId: string;
  readonly dueDays: number;
  readonly pauseIds: readonly string[];
  readonly invoices: readonly InvoicePlan[];
  readonly unscheduled: readonly UnscheduledPlan[];
  readonly newInvoices: readonly NewInvoicePlan[];
  readonly packRemaining: number | null;
  readonly full: { readonly taken: number; readonly quota: number } | null;
  readonly cancelledMeals: number;
  readonly pendingReports: number;
}

type ResumeError = 'not-found' | 'not-suspended' | 'too-much' | 'changed' | 'note-required';
type Failed = { readonly ok: false; readonly reason: ResumeError };

interface Period {
  readonly periodMonth: string | null;
  readonly billingPeriodId: string | null;
  readonly title: string;
  readonly range: DateRange;
}

const monthPeriod = (first: string): Period => ({
  periodMonth: first,
  billingPeriodId: null,
  title: `${Number(first.slice(5, 7))} 月學費`,
  range: monthRange(first),
});
const nextMonth = (first: string) => addDaysToDateString(monthRange(first).end, 1);

export async function planResume(
  db: Queryable,
  input: ResumeKey,
): Promise<{ readonly ok: true; readonly plan: ResumePlan } | Failed> {
  const { orgId, enrollmentId, today } = input;
  const enrollment = await readEnrollment(db, orgId, enrollmentId);
  if (!enrollment) return { ok: false, reason: 'not-found' };
  if (enrollment.status !== 'suspended') return { ok: false, reason: 'not-suspended' };
  const head = await readHead(db, input);
  const { rows: pauses } = await db.query(
    `select id, to_char(started_at at time zone 'Asia/Taipei', 'YYYY-MM-DD') as since,
            to_char(coalesce(ended_at, now()) at time zone 'Asia/Taipei', 'YYYY-MM-DD') as until
       from public.enrollment_pauses
      where org_id = $1::uuid and enrollment_id = $2::uuid and kind = 'suspended' and resolution is null
      order by started_at`,
    [orgId, enrollmentId],
  );
  const spans = pauses as Array<{ id: string; since: string; until: string }>;
  const pauseIds = spans.map((p) => p.id);
  const since = spans[0]?.since ?? today;

  const inClass = (period: DateRange) => ({ orgId, classIds: [enrollment.class_id], period });
  const terms = (from: string, to: string | null) => ({
    studentId: enrollment.student_id,
    effectiveFrom: from,
    effectiveTo: to,
    lastDayUntil: enrollment.last_day_until,
    createdAt: new Date(enrollment.created_at).toISOString(),
    classEndDate: enrollment.class_end,
    // 停權中的不算跟著班結束
    classEnd: null,
    others: enrollment.others,
  });

  // ── 已經開的帳單 ───────────────────────────────────────────
  const invoices: InvoicePlan[] = [];
  const unscheduled: UnscheduledPlan[] = [];
  const items = await readTuition(db, input);
  for (const invoiceId of new Set(items.map((i) => i.invoice_id))) {
    const mine = items.filter((i) => i.invoice_id === invoiceId);
    const sessions: MissedSession[] = [];
    const titles: string[] = [];
    const later: UnscheduledPlan[] = [];
    for (const item of mine) {
      const period = periodOf(item);
      // 手動開、沒寫是哪一期的：不知道涵蓋哪幾堂，不猜
      if (!period) continue;
      // 改計費方式之前開的那張照報名日算；開立時已經預定退班的只開到那天（同退班結算）
      const from =
        enrollment.billable_from <= period.range.end
          ? enrollment.billable_from
          : enrollment.effective_from;
      const to = item.billed_to ?? enrollment.effective_to;
      const billable = (await billableSessions(db, inClass(period.range))).get(enrollment.class_id);
      const payable = payableSessions(
        billable?.rows ?? [],
        { ...terms(from, to), billedAt: item.priced },
        period.range,
      ).filter((s) => s.payable);
      const asking = (
        await suspensionMisses(db, orgId, [{ enrollmentId, sessions: payable }])
      ).filter((m) => m.toAsk);
      const missed = asking.flatMap((m) =>
        m.sessionId && !item.deducted?.includes(m.sessionId)
          ? { ...m, sessionId: m.sessionId }
          : [],
      );
      const dates = asking.filter((m) => m.sessionId === null).map((m) => m.date);
      // 後面的課還沒排（或一堂都沒排）：從排到的那天之後有停到，就說數不出來
      const last = billable?.rows.at(-1)?.originalDate;
      const open = [last && addDaysToDateString(last, 1), from, period.range.start];
      const openFrom = open.reduce<string>((a, b) => (b && b > a ? b : a), '');
      const openTo = to && to < period.range.end ? to : period.range.end;
      const uncountable =
        billable !== undefined &&
        (billable.openEnded || billable.rows.length === 0) &&
        spans.some((p) => p.since <= openTo && p.until >= openFrom && openFrom <= openTo);
      if (dates.length > 0 || uncountable) {
        later.push({ id: invoiceId, title: period.title, dates: dates.sort() });
      }
      if (missed.length === 0) continue;
      titles.push(period.title);
      sessions.push(...missed);
    }
    if (sessions.length === 0 && later.length === 0) continue;
    // 整張有大折扣時，這班剩的可能比整張還多：帳單總額不能變負
    const max = Math.max(
      0,
      Math.min(mine[0]!.total, await classFeeLeft(db, { orgId, invoiceId, enrollmentId })),
    );
    // 這班已經沒有學費可以少收的，不用提醒
    if (max > 0) unscheduled.push(...later);
    if (sessions.length === 0) continue;
    invoices.push({
      id: invoiceId,
      title: titles.join('、'),
      total: mine[0]!.total,
      paid: mine[0]!.paid,
      max,
      sessions: sessions.sort((a, b) => a.date.localeCompare(b.date)),
    });
  }

  // ── 停權時跳過、沒開到的 ──────────────────────────────────
  const newInvoices: NewInvoicePlan[] = [];
  const days =
    (await classDays(db, { orgId, classIds: [enrollment.class_id] })).get(enrollment.class_id) ??
    null;
  const renewing =
    head.billing_mode === 'period' &&
    (await pendingRenewalStudentsViaSql(db, orgId, [enrollment.student_id])).size > 0;
  // 班延期、學費還沒改到新那期（#3529）：那期先不開，不然同一筆收兩次，同整批開帳
  const moves = (
    await periodMoves(db, { orgId, classIds: [enrollment.class_id], scope: null, today })
  ).filter((m) => m.enrollmentId === enrollmentId);
  const held = (p: Period) =>
    moves.some((m) => p.range.start <= m.startsOn && m.startsOn <= p.range.end);
  for (const period of await unbilledPeriods(db, input, head, items, since)) {
    if (held(period)) continue;
    // 還沒過的預定退班算到那天，同整批開帳
    const to = enrollment.plan_last_day ?? enrollment.effective_to;
    // 還沒產生的課也算（#3501），同整批開帳
    const billable = (await billableSessions(db, inClass(period.range))).get(enrollment.class_id);
    const who = terms(enrollment.billable_from, to);
    const suspended = (
      await countSuspended(db, orgId, [
        {
          enrollmentId,
          sessions: billable,
          payable: payableSessions(countableRows(billable), who, period.range).filter(
            (s) => s.payable,
          ),
          active: {
            start:
              enrollment.billable_from > period.range.start
                ? enrollment.billable_from
                : period.range.start,
            end: to && to < period.range.end ? to : period.range.end,
          },
        },
      ])
    ).get(enrollmentId)!;
    const [tuition] = planTuitionItems(
      [
        {
          enrollmentId,
          studentId: enrollment.student_id,
          campusId: head.campus_id,
          fullAmount: head.amount,
          waivedNote: head.agreed_amount === 0 ? head.adjustment_note?.trim() || '免收' : null,
          effectiveFrom: enrollment.billable_from,
          effectiveTo: to,
          sessions: billableCounts(billable, who, period.range),
          suspended,
          classEndDate: enrollment.class_end,
          classDays: days,
        },
      ],
      new Set(),
      period.range,
      head.basis,
    );
    newInvoices.push({
      ...period,
      tuition: renewing ? null : (tuition ?? null),
      uncounted: suspended.uncounted === 'whole' ? null : suspended.uncounted,
      pauseIds: suspended.misses.filter((m) => m.toAsk).map((m) => m.pauseId),
    });
  }

  return {
    ok: true,
    plan: {
      studentId: enrollment.student_id,
      classId: enrollment.class_id,
      dueDays: head.invoice_due_days,
      pauseIds,
      invoices,
      unscheduled,
      newInvoices,
      packRemaining:
        head.billing_mode === 'session_pack' ? await packRemaining(db, input, enrollment) : null,
      full:
        head.max_students !== null && head.taken >= head.max_students
          ? { taken: head.taken, quota: head.max_students }
          : null,
      cancelledMeals: head.cancelled_meals,
      pendingReports: head.pending_reports,
    },
  };
}

interface Head {
  /** 班的分校：補開的帳單開在那間（#3298） */
  readonly campus_id: string;
  readonly billing_mode: string | null;
  readonly calendar_id: string | null;
  readonly amount: number;
  readonly agreed_amount: number | null;
  readonly adjustment_note: string | null;
  readonly max_students: number | null;
  readonly taken: number;
  readonly invoice_due_days: number;
  readonly basis: ProrationBasis;
  readonly cancelled_meals: number;
  readonly pending_reports: number;
}

async function readHead(db: Queryable, input: ResumeKey): Promise<Head> {
  const { rows } = await db.query(
    `select c.campus_id, e.billing_mode::text as billing_mode, ft.calendar_id, e.adjustment_note,
            e.agreed_amount::float8 as agreed_amount,
            coalesce(e.agreed_amount, ft.amount, 0)::float8 as amount, c.max_students,
            (select count(*) from public.enrollments o
              where o.org_id = e.org_id and o.class_id = e.class_id
                and ${currentEnrollmentSql('o', '$3::date')})::int as taken,
            coalesce(org.invoice_due_days, 14)::int as invoice_due_days,
            case when org.proration_basis::text = 'days' then 'days' else 'sessions' end as basis,
            -- 停權時取消的餐只有操作紀錄記得是這次取消的
            coalesce((select sum((a.details->>'mealsCancelled')::int) from public.audit_logs a
              where a.org_id = $1::text and a.resource_type = 'enrollment' and a.resource_id = $2::text
                and a.details ? 'mealsCancelled'
                and a.created_at >= (select max(p.started_at) from public.enrollment_pauses p
                                      where p.enrollment_id = e.id and p.kind = 'suspended'
                                        and p.ended_at is null)), 0)::int
              as cancelled_meals,
            (select count(*) from public.payment_reports r
              where r.org_id = e.org_id and r.status = 'pending'
                and exists (select 1 from public.invoice_items ii
                             where ii.invoice_id = r.invoice_id and ii.enrollment_id = e.id))::int
              as pending_reports
       from public.enrollments e
       join public.classes c on c.id = e.class_id
       join public.organizations org on org.id = e.org_id
       left join public.fee_templates ft on ft.id = e.fee_template_id
      where e.org_id = $1::uuid and e.id = $2::uuid`,
    [input.orgId, input.enrollmentId, input.today],
  );
  return rows[0] as Head;
}

interface TuitionRow {
  readonly invoice_id: string;
  readonly period_month: string | null;
  readonly billing_period_id: string | null;
  readonly period_name: string | null;
  readonly period_start: string | null;
  readonly period_end: string | null;
  readonly billed_to: string | null;
  /** 開帳時已經因為停權扣掉的堂 */
  readonly deducted: readonly string[] | null;
  /** 學費算出來的那一刻（ISO）：之後才排的試聽，那堂收過學費（#3489） */
  readonly priced: string;
  readonly total: number;
  readonly paid: number;
}

const periodOf = (r: TuitionRow): Period | null =>
  r.period_month
    ? monthPeriod(r.period_month)
    : r.period_start && r.period_end
      ? {
          periodMonth: null,
          billingPeriodId: r.billing_period_id,
          title: `${r.period_name}學費`,
          range: { start: r.period_start, end: r.period_end },
        }
      : null;

/** 這筆報名還有效的學費明細，一期一列 */
async function readTuition(db: Queryable, input: ResumeKey): Promise<TuitionRow[]> {
  const { rows } = await db.query(
    `with bill as (
       select i.id, i.issued_at, i.created_at,
              (select coalesce(sum(amount), 0) from public.invoice_items where invoice_id = i.id)::int as total,
              (select coalesce(sum(case when kind = 'refund' then -amount else amount end), 0)
                 from public.payment_records where invoice_id = i.id)::int as paid
         from public.invoices i
        where i.org_id = $1::uuid and i.voided_at is null
          and exists (select 1 from public.invoice_items ii
                       where ii.invoice_id = i.id and ii.enrollment_id = $2::uuid and ii.type = 'tuition'))
     select b.id as invoice_id, b.total, b.paid,
            ii.period_month::text as period_month, ii.billing_period_id,
            ii.suspended_session_ids as deducted, coalesce(ii.priced_at, b.created_at)::text as priced,
            bp.name as period_name, bp.start_date::text as period_start, bp.end_date::text as period_end,
            (select w.last_day::text from public.enrollment_withdrawal_plans w
              where w.enrollment_id = $2::uuid and w.created_at <= b.created_at
                and (w.ended_at is null or w.ended_at > b.created_at) limit 1) as billed_to
       from bill b
       join public.invoice_items ii
         on ii.invoice_id = b.id and ii.type = 'tuition' and ii.enrollment_id = $2::uuid
       left join public.billing_periods bp on bp.id = ii.billing_period_id
      order by coalesce(ii.period_month, bp.start_date), b.issued_at, b.id, ii.id`,
    [input.orgId, input.enrollmentId],
  );
  return rows as TuitionRow[];
}

/** 停權那期到今天這期還沒開過學費的；下一期同班有人開過的也算（整批開帳已經跳過他了） */
async function unbilledPeriods(
  db: Queryable,
  input: ResumeKey,
  head: Head,
  items: readonly TuitionRow[],
  since: string,
): Promise<Period[]> {
  const { orgId, enrollmentId, today } = input;
  let periods: Period[] = [];
  if (head.billing_mode === 'monthly') {
    const last = nextMonth(`${today.slice(0, 7)}-01`);
    for (let m = `${since.slice(0, 7)}-01`; m <= last; m = nextMonth(m))
      periods.push(monthPeriod(m));
  } else if (head.billing_mode === 'period' && head.calendar_id) {
    const { rows } = await db.query(
      `select id, name, start_date::text as start, end_date::text as end from public.billing_periods
        where org_id = $1::uuid and calendar_id = $2::uuid and end_date >= $3::date
          and start_date <= coalesce(
            (select min(start_date) from public.billing_periods
              where org_id = $1::uuid and calendar_id = $2::uuid and start_date > $4::date), $4::date)
        order by start_date`,
      [orgId, head.calendar_id, since, today],
    );
    periods = (rows as Array<{ id: string; name: string; start: string; end: string }>).map(
      (r) => ({
        periodMonth: null,
        billingPeriodId: r.id,
        title: `${r.name}學費`,
        range: { start: r.start, end: r.end },
      }),
    );
  }
  const billed = (p: Period) =>
    items.some((i) =>
      p.periodMonth ? i.period_month === p.periodMonth : i.billing_period_id === p.billingPeriodId,
    );
  const open = periods.filter((p) => !billed(p));
  const next = open.find((p) => p.range.start > today);
  if (!next) return open;
  const { rows } = await db.query(
    `select 1 from public.invoice_items ii
       join public.invoices i on i.id = ii.invoice_id and i.voided_at is null
       join public.enrollments e on e.id = ii.enrollment_id
      where i.org_id = $1::uuid and ii.type = 'tuition'
        and e.class_id = (select class_id from public.enrollments where id = $2::uuid and org_id = $1::uuid)
        and (ii.period_month = $3::date or ii.billing_period_id = $4::uuid) limit 1`,
    [orgId, enrollmentId, next.periodMonth, next.billingPeriodId],
  );
  return rows.length > 0 ? open : open.filter((p) => p !== next);
}

async function packRemaining(
  db: Queryable,
  input: ResumeKey,
  enrollment: NonNullable<Awaited<ReturnType<typeof readEnrollment>>>,
): Promise<number> {
  const { rows } = await db.query(
    `select coalesce(sum(purchased_count - released_count), 0)::int as n from public.session_packs
      where org_id = $1::uuid and enrollment_id = $2::uuid and (closed_on is null or closed_on > $3::date)`,
    [input.orgId, input.enrollmentId, input.today],
  );
  const statuses = await attendanceStatusesViaSql(db, {
    orgId: input.orgId,
    classId: enrollment.class_id,
    studentId: enrollment.student_id,
    enrollmentId: input.enrollmentId,
    since: await packSince(db, {
      orgId: input.orgId,
      enrollmentId: input.enrollmentId,
      asOf: input.today,
    }),
  });
  return (
    (rows[0] as { n: number }).n - countDeductedSessions(statuses, enrollment.leave_deducts_session)
  );
}

/** 要讓人填的帳單；這班已經沒有學費可以少收的（免費生、全部減掉了）不問 */
export const invoicesToAsk = (plan: ResumePlan) => plan.invoices.filter((i) => i.max > 0);

/** 會補開的帳單，只收恢復後的課 */
export const invoicesToOpen = (plan: ResumePlan) =>
  plan.newInvoices.flatMap((i) =>
    i.tuition ? [{ title: i.title, amount: i.tuition.amount, uncounted: i.uncounted }] : [],
  );

export interface ResumeRequest extends ResumeKey {
  readonly userId: string;
  readonly note: string | null;
  /** `amount`＝少收（退）多少，`null`＝全部照收；其餘三個與 `newInvoicesTotal` 是畫面上看到的 */
  readonly invoices: ReadonlyArray<{
    readonly id: string;
    readonly amount: number | null;
    readonly total: number;
    readonly paid: number;
    readonly dates: readonly string[];
  }>;
  readonly newInvoicesTotal: number;
}

export interface Resumed {
  readonly ok: true;
  readonly studentId: string;
  readonly classId: string;
  readonly refundable: number;
  readonly invoices: ReadonlyArray<{ id: string; choice: ResumeChoice; amount: number }>;
  readonly opened: number;
}

export function resumeEnrollment(pool: Pool, input: ResumeRequest): Promise<Resumed | Failed> {
  return withTx(pool, async (db) => {
    await lockForWithdrawal(db, { ...input, cancelMeals: [] });
    const planned = await planResume(db, input);
    if (!planned.ok) return planned;
    const { plan } = planned;
    const asked = invoicesToAsk(plan);
    const picks = new Map(input.invoices.map((i) => [i.id, i]));
    const opened = invoicesToOpen(plan).reduce((n, i) => n + i.amount, 0);
    const same =
      picks.size === input.invoices.length &&
      picks.size === asked.length &&
      asked.every((i) => {
        const seen = picks.get(i.id);
        return (
          seen !== undefined &&
          seen.total === i.total &&
          seen.paid === i.paid &&
          seen.dates.join() === i.sessions.map((s) => s.date).join()
        );
      }) &&
      opened === input.newInvoicesTotal;
    if (!same) return { ok: false, reason: 'changed' };
    if (asked.some((i) => (picks.get(i.id)!.amount ?? 0) > i.max)) {
      return { ok: false, reason: 'too-much' };
    }
    if (asked.length > 0 && !input.note) return { ok: false, reason: 'note-required' };

    // 先改狀態，觸發器才會寫上這段的結束時間；結束了才能記決定（DB 的 CHECK）
    await db.query(
      `update public.enrollments
          set status = 'active', status_changed_at = $3::date, status_reason = null
        where org_id = $1::uuid and id = $2::uuid`,
      [input.orgId, input.enrollmentId, input.today],
    );

    const choicesOf = new Map<string, ResumeChoice[]>(plan.pauseIds.map((id) => [id, []]));
    const decided: Array<{ id: string; choice: ResumeChoice; amount: number }> = [];
    let refundable = 0;
    for (const invoice of plan.invoices) {
      const pick = picks.get(invoice.id);
      // 沒問的（這班沒有學費可以少收）不寫：寫 0 會被當成「選過照收」
      if (!pick) continue;
      const { amount } = pick;
      await writeWaivers(db, input, invoice.sessions, amount ?? 0, invoice.id);
      const choice = choiceOf(invoice, amount);
      decided.push({ id: invoice.id, choice, amount: amount ?? 0 });
      if (choice === 'refund') refundable += invoice.paid - (invoice.total - amount!);
      for (const s of invoice.sessions) choicesOf.get(s.pauseId)!.push(choice);
    }
    for (const period of plan.newInvoices) {
      for (const pauseId of period.pauseIds) choicesOf.get(pauseId)!.push('reduce');
      if (period.tuition) await openInvoice(db, input, plan, period, period.tuition);
    }
    for (const [id, choices] of choicesOf) {
      await db.query(
        `update public.enrollment_pauses set resolution = $3::public.enrollment_pause_resolution,
                resolution_note = $4 where org_id = $1::uuid and id = $2::uuid`,
        [input.orgId, id, pauseResolution(choices), input.note],
      );
    }
    return {
      ok: true,
      studentId: plan.studentId,
      classId: plan.classId,
      refundable,
      invoices: decided,
      opened,
    };
  });
}

/**
 * 錯過的每一堂寫一列「不收」紀錄：填的總額平均記到各堂（只給撤回、補收用），全部照收的寫 0；
 * 有少收的帳單補一筆負明細。帳單作廢後再開，0 的那幾堂照收（`suspensionMisses` 的 `charged`）。
 * ponytail: 少收的元數比堂數還少時，有幾堂會分到 0；真有人填 3 元再處理
 */
async function writeWaivers(
  db: PoolClient,
  input: ResumeRequest,
  sessions: readonly MissedSession[],
  total: number,
  invoiceId: string,
): Promise<void> {
  let itemId: string | null = null;
  if (total > 0) {
    const { rows } = await db.query<{ id: string }>(
      `insert into public.invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role)
       values ($1, $2, 'adjustment', $3, $4, 'waive') returning id`,
      [invoiceId, input.enrollmentId, -total, WAIVE_NOTE],
    );
    itemId = rows[0]!.id;
  }
  const { rows: written } = await db.query(
    `insert into public.session_waivers as w
       (org_id, enrollment_id, session_id, source, amount, invoice_id, adjustment_item_id, reason, created_by)
     select $1::uuid, $2::uuid, r.session_id, 'suspension', r.amount, $5::uuid,
            case when r.amount > 0 then $6::uuid end, $7, $8
       from unnest($3::uuid[], $4::int[]) as r(session_id, amount)
     ${TAKE_OVER_CLASS_END}`,
    [
      input.orgId,
      input.enrollmentId,
      sessions.map((s) => s.sessionId),
      splitAmount(
        total,
        sessions.map(() => 1),
      ),
      invoiceId,
      itemId,
      input.note,
      input.userId,
    ],
  );
  // 少寫一列＝那堂已經有別的不收，帳單卻減了：整筆退回
  if (written.length !== sessions.length) throw new Error('RESUME_WAIVER_CONFLICT');
}

async function openInvoice(
  db: PoolClient,
  input: ResumeRequest,
  plan: ResumePlan,
  period: NewInvoicePlan,
  tuition: PlannedTuitionItem,
): Promise<void> {
  try {
    const billed = await billStudent(db, {
      orgId: input.orgId,
      userId: input.userId,
      studentId: plan.studentId,
      campusId: tuition.campusId,
      issuedAt: input.today,
      dueDate: addDaysToDateString(input.today, plan.dueDays),
      invoiceNote: NEW_INVOICE_NOTE,
      periodMonth: period.periodMonth,
      billingPeriodId: period.billingPeriodId,
      tuition: [tuition],
      withMeal: false,
      mealThrough: input.today,
    });
    // 說好的金額跟真的開出來的不一樣＝程式錯了，整筆退回
    if (billed.amount !== tuition.amount) throw new Error('RESUME_AMOUNT_MISMATCH');
  } catch (err) {
    if (err instanceof NothingToBill) throw new Error('RESUME_AMOUNT_MISMATCH', { cause: err });
    throw err;
  }
}
