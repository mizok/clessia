import type { Pool, PoolClient } from 'pg';

import { planTuitionItems, type PlannedTuitionItem } from './billing-run';
import { pendingRenewalStudentsViaSql } from './billing-run-sql';
import { billStudent, NothingToBill } from './billing-run-write';
import type { Queryable } from './identity-sql';
import { payableSessions, periodSessions, type PeriodSession } from './period-sessions';
import { withTx } from './pg-tx';
import { monthRange, type DateRange, type ProrationBasis } from './proration';
import {
  pauseResolution,
  resumeOptions,
  waivedSessions,
  type ResumeChoice,
  type ResumeInvoice,
} from './resume-charges';
import { currentEnrollmentSql, pausedOnSessionSql } from './session-roster';
import { countDeductedSessions } from './session-pack';
import { attendanceStatusesViaSql } from './session-pack-sql';
import { wholeShares } from './session-waivers';
import { addDaysToDateString } from './taipei-date';
import { deduct, fullyWaived, type ChargedTuition } from './waiver-deduction';
import { lockForWithdrawal, readEnrollment } from './withdraw-settlement';

/**
 * 恢復停權（#3455，設計 kb/wiki/architecture/resume-suspension.md）：停權錯過的課，還沒繳的從帳單減、
 * 已經繳的選退或不退；停權期間漏開的帳單當場補開。改狀態、決定、每堂的「不收」紀錄、帳單同一筆交易。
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
  readonly amount: number;
}

interface InvoicePlan {
  readonly id: string;
  readonly title: string;
  readonly charges: ResumeInvoice;
  readonly sessions: readonly MissedSession[];
  readonly choices: ReturnType<typeof resumeOptions>;
}

interface NewInvoicePlan {
  readonly title: string;
  readonly periodMonth: string | null;
  readonly billingPeriodId: string | null;
  readonly tuition: PlannedTuitionItem & ChargedTuition;
  readonly missed: readonly MissedSession[];
  /** 扣掉不收之後的金額；`null`＝這期不開（整期都不收，或續課還在處理） */
  readonly amount: number | null;
}

export interface ResumePlan {
  readonly studentId: string;
  readonly classId: string;
  readonly dueDays: number;
  readonly pauseIds: readonly string[];
  readonly invoices: readonly InvoicePlan[];
  readonly newInvoices: readonly NewInvoicePlan[];
  readonly packRemaining: number | null;
  readonly full: { readonly taken: number; readonly quota: number } | null;
  readonly cancelledMeals: number;
  readonly pendingReports: number;
}

type ResumeError = 'not-found' | 'not-suspended' | 'too-much' | 'changed' | 'note-required';
type Failed = { readonly ok: false; readonly reason: ResumeError };

/** 還沒決定的停權段。還停著的那段算到現在：已經下課的才算錯過 */
const UNDECIDED_SQL = `(select ep.id, ep.enrollment_id, ep.started_at, coalesce(ep.ended_at, now()) as ended_at
    from public.enrollment_pauses ep where ep.kind = 'suspended' and ep.resolution is null)`;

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
    `select id, to_char(started_at at time zone 'Asia/Taipei', 'YYYY-MM-DD') as since
       from public.enrollment_pauses
      where org_id = $1::uuid and enrollment_id = $2::uuid and kind = 'suspended' and resolution is null
      order by started_at`,
    [orgId, enrollmentId],
  );
  const pauseIds = (pauses as Array<{ id: string; since: string }>).map((p) => p.id);
  const since = (pauses[0] as { since: string } | undefined)?.since ?? today;

  /** 這期要付的堂、錯過的、已經有「不收」紀錄的 */
  const inPeriod = async (
    range: DateRange,
    from: string,
    to: string | null,
    until: string | null,
  ) => {
    const all =
      (await periodSessions(db, { orgId, classIds: [enrollment.class_id], period: range })).get(
        enrollment.class_id,
      ) ?? [];
    const payable = payableSessions(
      all,
      {
        effectiveFrom: from,
        effectiveTo: to,
        lastDayUntil: until,
        createdAt: new Date(enrollment.created_at).toISOString(),
        classEndDate: enrollment.class_end,
      },
      range,
    ).filter((s) => s.payable);
    return { total: all.length, payable, ...(await readMissed(db, input, payable)) };
  };

  // ── 已經開的帳單 ───────────────────────────────────────────
  const invoices: InvoicePlan[] = [];
  const items = await readTuition(db, input);
  for (const invoiceId of new Set(items.map((i) => i.invoice_id))) {
    const mine = items.filter((i) => i.invoice_id === invoiceId);
    const sessions: MissedSession[] = [];
    const titles: string[] = [];
    for (const item of mine) {
      const period = periodOf(item);
      // 手動開、沒寫是哪一期的：不知道涵蓋哪幾堂，不猜
      if (!period) continue;
      // 改計費方式之前開的那張照報名日算；開立時已經預定退班的只開到那天（同退班結算）
      const from =
        enrollment.billable_from <= period.range.end
          ? enrollment.billable_from
          : enrollment.effective_from;
      const found = await inPeriod(
        period.range,
        from,
        item.billed_to ?? enrollment.effective_to,
        enrollment.last_day_until,
      );
      if (found.missed.length === 0) continue;
      titles.push(period.title);
      const shares = wholeShares(
        item.fee,
        found.payable.length,
        found.waivedWhole,
        found.missed.length,
      );
      sessions.push(...found.missed.map((m, i) => ({ ...m, amount: shares[i]! })));
    }
    if (sessions.length === 0) continue;
    const charges = {
      total: mine[0]!.total,
      paid: mine[0]!.paid,
      missed: sessions.map((s) => s.amount),
    };
    invoices.push({
      id: invoiceId,
      title: titles.join('、'),
      charges,
      sessions,
      choices: resumeOptions(charges),
    });
  }

  // ── 停權時跳過、沒開到的 ──────────────────────────────────
  const newInvoices: NewInvoicePlan[] = [];
  const renewing =
    head.billing_mode === 'period' &&
    (await pendingRenewalStudentsViaSql(db, orgId, [enrollment.student_id])).size > 0;
  for (const period of await unbilledPeriods(db, input, head, items, since)) {
    // 還沒過的預定退班算到那天，同整批開帳
    const to = enrollment.plan_last_day ?? enrollment.effective_to;
    const found = await inPeriod(
      period.range,
      enrollment.billable_from,
      to,
      enrollment.last_day_until,
    );
    const [tuition] = planTuitionItems(
      [
        {
          enrollmentId,
          studentId: enrollment.student_id,
          fullAmount: head.amount,
          waivedNote: head.agreed_amount === 0 ? head.adjustment_note?.trim() || '免收' : null,
          effectiveFrom: enrollment.billable_from,
          effectiveTo: to,
          sessions: { total: found.total, payable: found.payable.length },
          classEndDate: enrollment.class_end,
        },
      ],
      new Set(),
      period.range,
      head.basis,
    );
    if (!tuition) continue;
    const shares = wholeShares(
      tuition.amount,
      found.payable.length,
      found.waivedWhole,
      found.missed.length,
    );
    const missed = found.missed.map((m, i) => ({ ...m, amount: shares[i]! }));
    const charged = { ...tuition, chargedSessionIds: found.payable.map((s) => s.sessionId) };
    const waivers = [
      ...found.unbilledWaivers,
      ...missed.map((m) => ({ id: m.sessionId, amount: m.amount, whole: m.amount > 0 })),
    ];
    const deduction = deduct(charged, waivers);
    newInvoices.push({
      ...period,
      tuition: charged,
      missed,
      amount: renewing || fullyWaived(charged, deduction) ? null : tuition.amount - deduction.total,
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
    `select e.billing_mode::text as billing_mode, ft.calendar_id, e.adjustment_note,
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
                                      where p.enrollment_id = e.id and p.ended_at is null)), 0)::int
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
  /** 這筆學費加上跟著這班的折扣、補收；不含「不收」寫的明細、教材、餐費 */
  readonly fee: number;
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

/** 這筆報名還有效的學費明細，一期一列。同一張有兩期的，折扣照學費比例分 */
async function readTuition(db: Queryable, input: ResumeKey): Promise<TuitionRow[]> {
  const { rows } = await db.query(
    `with bill as (
       select i.id, i.issued_at, i.created_at,
              (select coalesce(sum(amount), 0) from public.invoice_items where invoice_id = i.id)::int as total,
              (select coalesce(sum(case when kind = 'refund' then -amount else amount end), 0)
                 from public.payment_records where invoice_id = i.id)::int as paid,
              -- 只有這班的帳單，沒指名的折扣也算這班的（同退班結算）
              not exists (select 1 from public.invoice_items o
                           where o.invoice_id = i.id and o.type <> 'adjustment'
                             and o.enrollment_id is distinct from $2::uuid) as alone
         from public.invoices i
        where i.org_id = $1::uuid and i.voided_at is null
          and exists (select 1 from public.invoice_items ii
                       where ii.invoice_id = i.id and ii.enrollment_id = $2::uuid and ii.type = 'tuition'))
     select b.id as invoice_id, b.total, b.paid, ii.amount::int as amount,
            ii.period_month::text as period_month, ii.billing_period_id,
            bp.name as period_name, bp.start_date::text as period_start, bp.end_date::text as period_end,
            (select w.last_day::text from public.enrollment_withdrawal_plans w
              where w.enrollment_id = $2::uuid and w.created_at <= b.created_at
                and (w.ended_at is null or w.ended_at > b.created_at) limit 1) as billed_to,
            (select coalesce(sum(a.amount), 0) from public.invoice_items a
              where a.invoice_id = b.id and a.type = 'adjustment'
                and a.waiver_role is null and a.refund_action_id is null
                and (a.enrollment_id = $2::uuid or (a.enrollment_id is null and b.alone)))::int as adjust,
            (sum(ii.amount) over (partition by b.id))::int as tuition_total
       from bill b
       join public.invoice_items ii
         on ii.invoice_id = b.id and ii.type = 'tuition' and ii.enrollment_id = $2::uuid
       left join public.billing_periods bp on bp.id = ii.billing_period_id
      order by coalesce(ii.period_month, bp.start_date), b.issued_at, b.id, ii.id`,
    [input.orgId, input.enrollmentId],
  );
  return (
    rows as Array<
      Omit<TuitionRow, 'fee'> & { amount: number; adjust: number; tuition_total: number }
    >
  ).map(({ amount, adjust, tuition_total, ...r }) => ({
    ...r,
    fee: Math.max(
      0,
      amount + (tuition_total > 0 ? Math.round((adjust * amount) / tuition_total) : 0),
    ),
  }));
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

async function readMissed(db: Queryable, input: ResumeKey, payable: readonly PeriodSession[]) {
  const { rows: waiverRows } = await db.query(
    // 收班留下、現在沒有從帳單減掉的不算問過：是系統寫的，不是有人決定（`writeWaivers` 會接手那一列）
    `select id, session_id, amount, whole, invoice_id from public.session_waivers
      where org_id = $1::uuid and enrollment_id = $2::uuid and session_id = any($3::uuid[])
        and not (source = 'class_end' and (invoice_id is null or amount = 0)) order by id`,
    [input.orgId, input.enrollmentId, payable.map((s) => s.sessionId)],
  );
  const waivers = waiverRows as Array<{
    id: string;
    session_id: string;
    amount: number;
    whole: boolean;
    invoice_id: string | null;
  }>;
  // 有紀錄的（金額 0 也是）問過了，不再列
  const asked = new Set(waivers.map((w) => w.session_id));
  const left = payable.filter((s) => !asked.has(s.sessionId));
  // 看實際上課那堂：停課已補的看補課；停課沒補的看停掉那堂（停課名單不列停權的人，這裡要列）
  const { rows } = await db.query(
    `select s.id,
            array(select u.id from ${UNDECIDED_SQL} u
                   where u.enrollment_id = e.id
                     and ${pausedOnSessionSql('(select u.enrollment_id, u.started_at, u.ended_at)')}) as pauses
       from public.sessions s
       join public.enrollments e on e.id = $2::uuid and e.org_id = s.org_id
      where s.org_id = $1::uuid and s.id = any($3::uuid[])
        and (s.status = 'cancelled' or not exists (
              select 1 from public.attendance_records ar
               where ar.event_id = s.event_id and ar.student_id = e.student_id
                 and ar.status = 'present'))`,
    [input.orgId, input.enrollmentId, left.map((s) => s.takenSessionId ?? s.sessionId)],
  );
  const pauseOf = new Map(
    (rows as Array<{ id: string; pauses: string[] }>)
      .filter((r) => r.pauses.length > 0)
      .map((r) => [r.id, r.pauses[0]!]),
  );
  return {
    missed: left
      .flatMap((s) => {
        const pauseId = pauseOf.get(s.takenSessionId ?? s.sessionId);
        return pauseId
          ? [{ sessionId: s.sessionId, pauseId, date: s.actualDate ?? s.originalDate }]
          : [];
      })
      .sort((a, b) => a.date.localeCompare(b.date)),
    /** 已經整堂免的堂數：每堂金額從第幾堂接著分 */
    waivedWhole: waivers.filter((w) => w.whole && w.amount > 0).length,
    unbilledWaivers: waivers.filter((w) => w.invoice_id === null),
  };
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
    since: enrollment.pack_since,
  });
  return (
    (rows[0] as { n: number }).n - countDeductedSessions(statuses, enrollment.leave_deducts_session)
  );
}

/** 選這個的話，從帳單減多少、減完剩多少、可以退多少 */
export function optionOf(charges: ResumeInvoice, value: ResumeChoice) {
  const waived = waivedSessions(charges, value).reduce((n, w) => n + w.amount, 0);
  const newTotal = charges.total - waived;
  return { value, waived, newTotal, refundable: Math.max(0, charges.paid - newTotal) };
}

/** 要讓人選的帳單；每堂 0 元（免費生）的不問 */
export const invoicesToAsk = (plan: ResumePlan) =>
  plan.invoices.filter((i) => i.choices === 'too-much' || i.choices.length > 0);

/** 會補開的帳單，扣掉不收之後的金額 */
export const invoicesToOpen = (plan: ResumePlan) =>
  plan.newInvoices.flatMap((i) =>
    i.amount === null ? [] : [{ title: i.title, amount: i.amount }],
  );

export interface ResumeRequest extends ResumeKey {
  readonly userId: string;
  readonly note: string | null;
  /** `waived`、`newInvoicesTotal`＝畫面上看到的金額 */
  readonly invoices: ReadonlyArray<{
    readonly id: string;
    readonly choice: ResumeChoice;
    readonly waived: number;
  }>;
  readonly newInvoicesTotal: number;
}

export interface Resumed {
  readonly ok: true;
  readonly studentId: string;
  readonly classId: string;
  readonly refundable: number;
  readonly invoices: ReadonlyArray<{ id: string; choice: ResumeChoice; waived: number }>;
  readonly opened: number;
}

export function resumeEnrollment(pool: Pool, input: ResumeRequest): Promise<Resumed | Failed> {
  return withTx(pool, async (db) => {
    await lockForWithdrawal(db, { ...input, cancelMeals: [] });
    const planned = await planResume(db, input);
    if (!planned.ok) return planned;
    const { plan } = planned;
    const asked = invoicesToAsk(plan);
    if (asked.some((i) => i.choices === 'too-much')) return { ok: false, reason: 'too-much' };
    const picks = new Map(input.invoices.map((i) => [i.id, i]));
    const opened = invoicesToOpen(plan).reduce((n, i) => n + i.amount, 0);
    const same =
      picks.size === input.invoices.length &&
      picks.size === asked.length &&
      asked.every((i) => {
        const pick = picks.get(i.id);
        return (
          pick !== undefined &&
          i.choices.includes(pick.choice) &&
          optionOf(i.charges, pick.choice).waived === pick.waived
        );
      }) &&
      opened === input.newInvoicesTotal;
    if (!same) return { ok: false, reason: 'changed' };
    if (input.invoices.some((i) => i.choice === 'no_refund') && !input.note) {
      return { ok: false, reason: 'note-required' };
    }

    // 先改狀態，觸發器才會寫上這段的結束時間；結束了才能記決定（DB 的 CHECK）
    await db.query(
      `update public.enrollments
          set status = 'active', status_changed_at = $3::date, status_reason = null
        where org_id = $1::uuid and id = $2::uuid`,
      [input.orgId, input.enrollmentId, input.today],
    );

    const choicesOf = new Map<string, ResumeChoice[]>(plan.pauseIds.map((id) => [id, []]));
    let refundable = 0;
    for (const invoice of plan.invoices) {
      const choice = picks.get(invoice.id)?.choice;
      const waived = choice
        ? waivedSessions(invoice.charges, choice)
        : invoice.sessions.map(() => ({ amount: 0, whole: false }));
      await writeWaivers(db, input, invoice.sessions, waived, invoice.id);
      if (!choice) continue;
      refundable += optionOf(invoice.charges, choice).refundable;
      for (const s of invoice.sessions) choicesOf.get(s.pauseId)!.push(choice);
    }
    for (const period of plan.newInvoices) {
      // 先記不收、帳單欄空著；開單那支會扣掉並回填。整期都不收的不開，留著給之後的整批開帳認
      await writeWaivers(
        db,
        input,
        period.missed,
        period.missed.map((m) => ({ amount: m.amount, whole: m.amount > 0 })),
        null,
      );
      for (const s of period.missed) choicesOf.get(s.pauseId)!.push('reduce');
      if (period.amount !== null) await openInvoice(db, input, plan, period, period.amount);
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
      invoices: input.invoices,
      opened,
    };
  });
}

/** 每一堂都寫一列，選不退、不減的金額 0；有帳單的補一筆負明細＝各堂加總 */
async function writeWaivers(
  db: PoolClient,
  input: ResumeRequest,
  sessions: readonly MissedSession[],
  waived: ReadonlyArray<{ readonly amount: number; readonly whole: boolean }>,
  invoiceId: string | null,
): Promise<void> {
  if (sessions.length === 0) return;
  const total = waived.reduce((n, w) => n + w.amount, 0);
  let itemId: string | null = null;
  if (invoiceId && total > 0) {
    const { rows } = await db.query<{ id: string }>(
      `insert into public.invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role)
       values ($1, $2, 'adjustment', $3, $4, 'waive') returning id`,
      [invoiceId, input.enrollmentId, -total, WAIVE_NOTE],
    );
    itemId = rows[0]!.id;
  }
  const { rows: written } = await db.query(
    `insert into public.session_waivers as w
       (org_id, enrollment_id, session_id, source, amount, whole, invoice_id, adjustment_item_id, reason, created_by)
     select $1::uuid, $2::uuid, r.session_id, 'suspension', r.amount, r.whole, $6::uuid,
            case when r.amount > 0 then $7::uuid end, $8, $9
       from unnest($3::uuid[], $4::int[], $5::boolean[]) as r(session_id, amount, whole)
     on conflict (enrollment_id, session_id) where session_id is not null do update
       set source = excluded.source, amount = excluded.amount, whole = excluded.whole,
           invoice_id = excluded.invoice_id, adjustment_item_id = excluded.adjustment_item_id,
           reason = excluded.reason, created_by = excluded.created_by
       where w.source = 'class_end' and (w.invoice_id is null or w.amount = 0)
     returning w.id`,
    [
      input.orgId,
      input.enrollmentId,
      sessions.map((s) => s.sessionId),
      waived.map((w) => w.amount),
      waived.map((w) => w.whole),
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
  expected: number,
): Promise<void> {
  try {
    const billed = await billStudent(db, {
      orgId: input.orgId,
      userId: input.userId,
      studentId: plan.studentId,
      issuedAt: input.today,
      dueDate: addDaysToDateString(input.today, plan.dueDays),
      invoiceNote: NEW_INVOICE_NOTE,
      periodMonth: period.periodMonth,
      billingPeriodId: period.billingPeriodId,
      tuition: [period.tuition],
      withMeal: false,
      mealThrough: input.today,
    });
    // 說好的金額跟真的開出來的不一樣＝程式錯了，整筆退回
    if (billed.amount !== expected) throw new Error('RESUME_AMOUNT_MISMATCH');
  } catch (err) {
    if (err instanceof NothingToBill) throw new Error('RESUME_AMOUNT_MISMATCH', { cause: err });
    throw err;
  }
}
