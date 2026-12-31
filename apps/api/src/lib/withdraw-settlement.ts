import type { Pool, PoolClient } from 'pg';
import {
  CLASS_END_COLUMNS_SQL,
  classEndOf,
  OTHER_ENROLLMENTS_SQL,
  otherEnrollmentsOf,
  type EnrollmentRangeRow,
  type EnrollmentSpan,
  ENDED_WITH_CLASS_BEFORE_SQL,
  type ClassEndMark,
  type ClassEndRow,
} from './session-roster';

import type { Queryable } from './identity-sql';
import { withTx } from './pg-tx';
import { classDays } from './class-days';
import { alreadyBilledViaSql } from './billing-run-sql';
import { TAKE_OVER_CLASS_END } from './cancelled-unmade';
import {
  activatePendingOnInvoice,
  closeRequestsOnEnd,
  completeRequestsOnInvoice,
  type ActivatedRow,
  type ChangedRow,
} from './record-payment';
import {
  billableCounts,
  billableSessions,
  billedSessionsOf,
  forStudent,
  isOwnTrial,
  payableSessions,
  periodSessions,
  sessionCounts,
  trialDaysOf,
  type CountedSession,
  type PayableEnrollment,
  type PeriodSession,
} from './period-sessions';
import {
  countDays,
  monthRange,
  notOpenYet,
  sessionsFee,
  type DateRange,
  type ProrationBasis,
} from './proration';
import { countDeductedSessions } from './session-pack';
import { makeupLeaves } from './makeup-leave';
import { attendanceStatusesViaSql, packSince } from './session-pack-sql';
import { elsewhereNamesSql, hasOtherClassSql } from './meal-other-class-sql';
import { classFeeLeft, invoiceSessions, splitAmount } from './session-waivers';
import { countSuspended, suspensionMisses } from './suspension-misses';
import { addDaysToDateString } from './taipei-date';
import {
  paidOrAttended,
  planWithdrawal,
  upcomingSessions,
  withdrawalSessions,
} from './withdraw-enrollment';

/**
 * 退班一次處理最後上課日、這班的帳單、還沒開帳的月、之後的餐（擁有者 2026-12-25 R23，#3300；#3477 改寫）。
 *
 * 試算（視窗開著、改日期）與真的退班走同一支 `planSettlement`；真的退班在交易裡、鎖住之後再算一次，
 * 跟行政看到的應繳、已繳不一樣就不寫。**少收多少由財務填**（擁有者 12-27「系統只做減法」）：
 * 每張帳單（沒繳清、已繳清都列）填少收或全部照收，各記一筆 `refund_actions`（reason `withdrawal_settle`、
 * 金額 0、note＝照收／少收原因）。少收＝一筆負明細＋最後上課日之後那幾堂的不收紀錄（平均分）；
 * 全部照收不寫每堂 0 元列（#3477 (c)：會讓之後改不了時段、那幾堂不能勾）。
 * 帳單**不改原本的明細**：原金額看得到，整批開帳的去重只認學費明細，所以不會重開。
 */

/** 上了幾堂／幾天。`total` 0＝看不出共幾堂 */
export interface SettlementUsage {
  /** 要收的：上過的，加上停權沒來、但之前處理過的（`handled`）；停權沒來還沒處理的不算（#3580） */
  readonly used: number;
  readonly total: number;
  readonly unit: 'session' | 'day';
  /** 停權沒來、還沒決定過的堂。按天的機構也數堂，天數不扣 */
  readonly suspended: number;
  /** 停權沒來、恢復時或退費時決定過的堂：只寫給財務看，不再問 */
  readonly handled: number;
}

export interface SettlementInvoice {
  readonly id: string;
  readonly invoiceNo: string | null;
  readonly type: 'tuition' | 'session_pack';
  /** 期繳的期名；月繳看 `periodMonth`，堂數制兩個都是 null */
  readonly periodName: string | null;
  readonly periodMonth: string | null;
  readonly usage: SettlementUsage;
  /** 這班在這張帳單上的錢 */
  readonly amount: number;
  /** 同一張帳單上不屬於這班的錢（別班、餐費） */
  readonly othersAmount: number;
  /** 整張帳單已收淨額 */
  readonly netPaid: number;
  /** 最多能少收多少：這班在這張帳單剩下的學費（`classFeeLeft`，同退費的上限） */
  readonly maxWaive: number;
  /** 最後上課日之後、這期還能免的堂數：少收平均記到這幾堂，所以少收不能比堂數少（每堂至少 1 元） */
  readonly laterSessions: number;
}

/** 伺服器自己留著的：最後上課日之後那幾堂的 id（寫不收紀錄用，不給前端） */
export interface PlannedInvoice extends SettlementInvoice {
  readonly later: readonly string[];
}

/** 最後上課日那期（含之前）這筆報名還沒開學費的（#3478）：財務填多少，送出時當場開單；0 也開 */
export interface SettlementUnbilled extends SettlementPeriod {
  /**
   * 分母同開帳折算（#3580）：`total` 是整班這期的堂，插班、還沒產生的課都算，後面的課數不出來是 0；
   * 按天是班這期本來有上的天數。已開帳的（`SettlementInvoice`）不同：錢開帳時折過，分母只算他那段
   */
  readonly usage: SettlementUsage;
  /**
   * 這段到最後上課日要上幾堂；當場開的學費明細記成 `billed_sessions`（#3501，只給人看）。
   * 跟整批開帳同一份算法（`billableSessions`／`billableCounts`／`billedSessionsOf`）：最後一天幾點以後不上的不算、
   * 調課看實際那天；數不到（一堂都沒排）是 null
   */
  readonly billedSessions: number | null;
}

export interface SettlementPeriod {
  readonly periodMonth: string | null;
  readonly billingPeriodId: string | null;
  readonly periodName: string | null;
}

/** 停權沒來那幾堂的 id：當場開的明細記下來，之後退費、停課名單才認得沒收過（不給前端） */
export interface PlannedUnbilled extends SettlementUnbilled {
  readonly suspendedSessionIds: readonly string[];
}

/** 這張還有沒有可以少收的：課都上過、之後也沒有堂、停權沒來的都決定過，就不問、照收（同前端 `canWaive`） */
export const canWaive = (
  i: Pick<SettlementInvoice, 'usage' | 'laterSessions' | 'maxWaive'>,
): boolean =>
  i.maxWaive > 0 && (i.laterSessions > 0 || i.usage.suspended > 0 || i.usage.used < i.usage.total);

export interface SettlementMeal {
  readonly date: string;
  readonly unitPrice: number;
  /** 已經開進哪一張帳單；還沒開是 null */
  readonly invoiceId: string | null;
}

export interface SettlementPlan {
  readonly lastDay: string;
  readonly minDay: string;
  /** 還沒上過課、可以選「一堂都不上」的人的開始日；其他人是 null（#3539） */
  readonly startDay: string | null;
  /** 這份試算是一堂都不上：`lastDay` 是昨天，早於開始日 */
  readonly noClass: boolean;
  /** 最晚能選哪天：班級結束日；沒有結束日是 null。晚於今天＝預定（`withdrawal-schedule.ts`），錢等那天過了再算 */
  readonly maxDay: string | null;
  readonly today: string;
  /** 已經預定的；`due`：那天過了，等著算帳 */
  readonly scheduled: {
    readonly lastDay: string;
    readonly reason: string;
    readonly due: boolean;
  } | null;
  readonly finishToday: boolean;
  readonly lastDayUntil: string | null;
  /** 今天這班還沒開始的課（`HH:MM`） */
  readonly upcoming: readonly string[];
  /** 今天這班已經有課開始了：最後上課日選今天時，剩下那幾堂要另外問 */
  readonly startedToday: boolean;
  readonly pendingReports: ReadonlyArray<{
    readonly invoiceId: string;
    readonly amount: number | null;
    readonly last5: string | null;
  }>;
  /** 這班的帳單，沒繳清、已繳清都列：每張填少收或全部照收（#3477 (a)） */
  readonly invoices: readonly PlannedInvoice[];
  readonly unbilled: readonly PlannedUnbilled[];
  /** 還沒開帳、但到最後上課日都在停權的：不用開單，只告訴財務不是漏了（#3580） */
  readonly pausedPeriods: readonly SettlementPeriod[];
  readonly meals: readonly SettlementMeal[];
  /** 到今天為止訂過、還沒開進帳單、又不在 `meals` 裡問要不要取消的：照收，算進總額（預定的到那天再算，這裡是 0） */
  readonly unbilledMeals: { readonly count: number; readonly amount: number };
}

/** `before-start`：還沒上過課該走移除；`too-early`：早於最後一次出席；`too-late`：晚於班級結束日；`future`：現在就要算帳的只能到今天；
 * `class-ended`：跟班一起提前結束、班也已經結束了（錢在帳單按「退費」處理；#3404 做好後改到班級頁的名單） */
export type SettlementError =
  'not-found' | 'closed' | 'class-ended' | 'before-start' | 'too-early' | 'too-late' | 'future';

export interface EnrollmentRow {
  readonly status: string;
  readonly student_id: string;
  readonly class_id: string;
  readonly effective_from: string;
  /** 預定退班以外的結束日（預定期間 `effective_to` 是預定那天，#3405） */
  readonly effective_to: string | null;
  readonly last_day_until: string | null;
  readonly created_at: string;
  /** 開帳起算日：改過計費方式的是新方式那天（#3373）。在不在籍、能選的日期照舊看 `effective_from` */
  readonly billable_from: string;
  /** 收班、預定退班之前原本的結束日：帳單的分母照開立當時算（#3459） */
  readonly original_to: string | null;
  /** 報名之後的收班把結束日收到哪天；沒有收班是 null */
  readonly run_end: string | null;
  /** `classEndOf`：算錢時不當提早退班用（#3471） */
  readonly classEnd: ClassEndMark | null;
  /** 同一班的其他報名（退掉又重報）：一堂只算一筆（#3471） */
  readonly others: readonly EnrollmentSpan[];
  /** 被班級提前結束截掉過（有結束快照，#3459） */
  readonly has_end_snapshot: boolean;
  readonly class_end: string | null;
  readonly plan_last_day: string | null;
  readonly plan_reason: string | null;
  readonly leave_deducts_session: boolean;
  readonly proration_basis: string | null;
  readonly billing_mode: 'monthly' | 'period' | 'session_pack';
  /** 期繳的期制（方案上的），找還沒開帳的期用 */
  readonly calendar_id: string | null;
  readonly class_name: string;
  readonly campus_id: string;
}

interface PlanInput {
  readonly orgId: string;
  readonly enrollmentId: string;
  readonly today: string;
  /** 台北現在 `HH:MM` */
  readonly now: string;
  /** 不給＝照今天的課預設（R15） */
  readonly lastDay?: string;
  /** 一堂都不上（#3539）：最後上課日由這裡算成昨天，不看 `lastDay`；不能選的人照一般退班算 */
  readonly noClass?: boolean;
  /** 最後上課日是今天、而且今天已經上過一堂時才有意義：剩下的會不會上完 */
  readonly finishToday?: boolean;
}

/** 這班在最後上課日之後的課：`$3` 最後上課日、`$4` 那天只算這時刻之前開始的（null＝整天都算） */
const AFTER_LAST_DAY =
  '(s.session_date > $3::date or (s.session_date = $3::date and s.start_time >= $4::time))';

/** `sessions`（SQL，課堂 id）都不是這位的試聽；`e` 報名 */
const notTrial = (sessions: string) => `not exists (
  select 1 from public.trial_sessions ts
    join public.trial_requests tr on tr.id = ts.trial_request_id
   where ts.session_id in (${sessions}) and tr.org_id = e.org_id and tr.student_id = e.student_id
     and tr.status in ('scheduled', 'completed'))`;
/** 試聽來過的那堂不是這筆報名的出席（同 #3280）；`s` 課堂 */
export const NOT_TRIAL = notTrial('s.id');

/** 這筆報名在這班的出勤（`ar`、課堂 `s`），參數 `$1` 機構、`$2` 報名。停權也用 */
export const ATTENDANCE = `
  from public.enrollments e
  join public.sessions s on s.class_id = e.class_id and s.org_id = e.org_id
   and s.session_date >= e.effective_from
  join public.attendance_records ar
    on ar.event_id = s.event_id and ar.student_id = e.student_id and ar.org_id = e.org_id
 where e.org_id = $1::uuid and e.id = $2::uuid and ${NOT_TRIAL}`;

export async function planSettlement(
  db: Queryable,
  input: PlanInput,
): Promise<
  | { readonly ok: true; readonly plan: SettlementPlan }
  | { readonly ok: false; readonly reason: SettlementError }
> {
  const { orgId, enrollmentId, today } = input;
  const enrollment = await readEnrollment(db, orgId, enrollmentId);
  if (!enrollment) return { ok: false, reason: 'not-found' };
  const planned = enrollment.plan_last_day;
  // 預定的那天過了、排程自動退班的，錢還沒算（#3405）
  if (enrollment.status === 'void' || (enrollment.status === 'withdrawal' && !planned)) {
    return { ok: false, reason: 'closed' };
  }
  // C(a)（計畫席 12-26）：跟班一起提前結束、班也已經結束了的，這裡不再算一次：現在到帳單按「退費」，
  // #3404 做好後在班級頁的結束後處理名單。要改成照算時只動這一行
  if (endedWithClass(enrollment, today)) return { ok: false, reason: 'class-ended' };
  const due = planned !== null && (enrollment.status === 'withdrawal' || planned < today);

  const sessions = await withdrawalSessions(db, orgId, enrollmentId, today);
  const upcoming = upcomingSessions(sessions, input.now);
  const startedToday = upcoming.length < sessions.length;
  const byDefault = planWithdrawal({ today, now: input.now, sessions, finishToday: false });

  // 今天還沒開始的課不算來過：早上刷卡會連下午那堂一起記出席（#3277）
  const present = await db.query(
    `select max(s.session_date)::text as d ${ATTENDANCE} and ar.status = 'present'
        and s.session_date <= $3::date
        and not (s.session_date = $3::date and to_char(s.start_time, 'HH24:MI') > $4)`,
    [orgId, enrollmentId, today, input.now],
  );
  const lastPresent = (present.rows[0] as { d: string | null }).d;
  const minDay = lastPresent ?? enrollment.effective_from;
  // 還沒上過課，移除又因為收過錢或有出席而擋的：給他「一堂都不上」（#3539）。
  // 寫昨天、不寫開始日前一天：未來的日子會變成預定退班，卡也還刷得過
  const { effective_from: startDay } = enrollment;
  const notStarted =
    lastPresent === null && (startDay > today || (startDay === today && !startedToday));
  const canSkip =
    notStarted &&
    Object.values(await paidOrAttended(db, orgId, enrollmentId)).some((blocked) => blocked);
  const noClass = canSkip && (input.noClass || (input.lastDay === undefined && !planned));
  // 今天才開始的人，「不上了」會早於報名日：預設就今天（還沒上過、也不會來的走移除）
  const lastDay = noClass
    ? addDaysToDateString(today, -1)
    : (input.lastDay ??
      planned ??
      (byDefault.effectiveTo < enrollment.effective_from ? today : byDefault.effectiveTo));
  if (!noClass && lastDay < enrollment.effective_from) return { ok: false, reason: 'before-start' };
  // 班已經結束的照樣可以選到今天
  const end = [enrollment.class_end, enrollment.effective_to].filter((d) => d !== null).sort()[0];
  const maxDay = due || (end && end < today) ? today : (end ?? null);
  if (maxDay && lastDay > maxDay) return { ok: false, reason: due ? 'future' : 'too-late' };
  if (!noClass && lastDay < minDay) return { ok: false, reason: 'too-early' };
  // 預定上到今天的，今天的課會上完
  const finishToday = !noClass && (input.finishToday ?? planned === today);
  const lastDayUntil =
    lastDay === today && startedToday && upcoming.length > 0 && !finishToday
      ? upcoming[0]!.startTime
      : null;

  const later = lastDay > today;
  const invoices = later ? [] : await readInvoices(db, input, enrollment, lastDay, lastDayUntil);
  const { unbilled, pausedPeriods } = later
    ? { unbilled: [], pausedPeriods: [] }
    : await readUnbilled(db, input, enrollment, lastDay, lastDayUntil);
  const reports = await db.query(
    `select r.invoice_id, r.amount::int as amount, r.last5 from public.payment_reports r
      where r.org_id = $1::uuid and r.status = 'pending' and r.invoice_id = any($2::uuid[])
      order by r.created_at`,
    [orgId, invoices.map((i) => i.id)],
  );
  // 那天還沒到：今天的餐照吃，不用問
  const meals = (await readMeals(db, input, enrollment, lastDay)).filter(
    (m) => !later || m.date > lastDay,
  );
  return {
    ok: true,
    plan: {
      lastDay,
      startDay: canSkip ? startDay : null,
      noClass,
      minDay,
      maxDay,
      today,
      scheduled: planned ? { lastDay: planned, reason: enrollment.plan_reason!, due } : null,
      finishToday,
      lastDayUntil,
      upcoming: upcoming.map((s) => s.startTime.slice(0, 5)),
      startedToday,
      pendingReports: (
        reports.rows as Array<{ invoice_id: string; amount: number | null; last5: string | null }>
      ).map((r) => ({ invoiceId: r.invoice_id, amount: r.amount, last5: r.last5 })),
      invoices,
      unbilled,
      pausedPeriods,
      meals,
      unbilledMeals: later
        ? { count: 0, amount: 0 }
        : await readUnbilledMeals(db, input, enrollment.student_id, meals),
    },
  };
}

/**
 * 收班快照上「原本的結束日」（`x`＝快照、`p`＝收班時一起關掉的那筆預定，見 `applyClassEnd`：同一個交易，時間相同）。
 * 收班前已經預定退班的，快照記的是預定那天，再往前的在那筆預定上。
 */
export const SNAPSHOT_ORIGINAL_END = `case when p.id is null then x.effective_to else p.prior_effective_to end`;
export const SNAPSHOT_CLOSED_PLAN = `left join public.enrollment_withdrawal_plans p
         on p.enrollment_id = x.enrollment_id and p.ended_at = x.created_at`;

const endedWithClass = (e: EnrollmentRow, today: string) =>
  e.has_end_snapshot && e.class_end !== null && today > e.class_end;

export async function readEnrollment(
  db: Queryable,
  orgId: string,
  enrollmentId: string,
): Promise<EnrollmentRow | undefined> {
  const { rows } = await db.query(
    `select e.status::text as status, e.student_id, e.class_id,
            to_char(e.last_day_until, 'HH24:MI') as last_day_until, e.created_at::text as created_at,
            e.effective_from::text as effective_from, e.billable_from::text as billable_from,
            (case when w.id is null then e.effective_to else w.prior_effective_to end)::text as effective_to,
            c.end_date::text as class_end, w.last_day::text as plan_last_day, w.reason as plan_reason,
            x.id is not null as has_end_snapshot,
            (case when x.id is not null then ${SNAPSHOT_ORIGINAL_END}
                  when w.id is null then e.effective_to else w.prior_effective_to end)::text as original_to,
            (select min(r.end_date)::text from public.class_end_runs r
              where r.org_id = e.org_id and r.class_id = e.class_id and r.created_at >= e.created_at
                and r.reopened_at is null) as run_end,
            c.leave_deducts_session, o.proration_basis::text as proration_basis,
            e.billing_mode::text as billing_mode, c.name as class_name, c.campus_id,
            (select ft.calendar_id from public.fee_templates ft where ft.id = e.fee_template_id) as calendar_id,
            ${CLASS_END_COLUMNS_SQL}, ${OTHER_ENROLLMENTS_SQL} as others
       from public.enrollments e
       join public.classes c on c.id = e.class_id
       join public.organizations o on o.id = e.org_id
       left join public.enrollment_withdrawal_plans w on w.enrollment_id = e.id and w.ended_at is null
       left join public.enrollment_end_snapshots x on x.enrollment_id = e.id
       ${SNAPSHOT_CLOSED_PLAN}
      where e.org_id = $1::uuid and e.id = $2::uuid`,
    [orgId, enrollmentId],
  );
  const row = rows[0] as
    (Omit<EnrollmentRow, 'others'> & ClassEndRow & { others: EnrollmentRangeRow[] }) | undefined;
  return row && { ...row, classEnd: classEndOf(row), others: otherEnrollmentsOf(row.others) };
}

export interface ItemRow {
  readonly id: string;
  readonly invoice_id: string;
  readonly invoice_no: string | null;
  readonly enrollment_id: string | null;
  readonly type: string;
  readonly amount: number;
  readonly period_month: string | null;
  readonly period_name: string | null;
  readonly period_start: string | null;
  readonly period_end: string | null;
  /** 開立當時已經預定上到哪天：那張只開到那天（#3405）；沒有預定是 null */
  readonly billed_to: string | null;
  /** 開立當時收班已經收到哪天；還沒收班是 null（#3459） */
  readonly billed_run_end: string | null;
  /** 開立當時班的結束日：之後才收班的，用那次收班之前的 */
  readonly billed_class_end: string | null;
  /** 開這張時已因停權扣掉的堂（#3455）：錢沒收，不算在裡面 */
  readonly deducted: readonly string[] | null;
  /** 這筆金額算出來的時間（ISO）；作廢重開的照第一張 */
  readonly issued: string;
  readonly net_paid: number;
  /** 退費、不收、補收寫的明細（#3434） */
  readonly written: boolean;
}

/** 這班有學費或堂數包的帳單，每張的每筆明細（含開立當時的結束日）；班結束後要處理名單（#3404）也讀這份 */
export async function readInvoiceItems(
  db: Queryable,
  input: Pick<PlanInput, 'orgId' | 'enrollmentId'>,
  enrollment: EnrollmentRow,
): Promise<ItemRow[]> {
  const { orgId, enrollmentId } = input;
  const { rows } = await db.query(
    `select ii.id, i.id as invoice_id, i.invoice_no, ii.enrollment_id, ii.type::text as type,
            ii.amount::int as amount, ii.period_month::text as period_month,
            (ii.waiver_role is not null or ii.refund_action_id is not null) as written,
            bp.name as period_name, bp.start_date::text as period_start, bp.end_date::text as period_end,
            (select w.last_day::text from public.enrollment_withdrawal_plans w
              where w.enrollment_id = $2::uuid and w.created_at <= priced.at
                and (w.ended_at is null or w.ended_at > priced.at)
              limit 1) as billed_to,
            (select min(r.end_date)::text from public.class_end_runs r
              where r.org_id = $1::uuid and r.class_id = $3::uuid and r.created_at >= $4::timestamptz
                and r.created_at <= priced.at
                and (r.reopened_at is null or r.reopened_at > priced.at)) as billed_run_end,
            (case when next_run.id is null then $5::date else next_run.class_end_date_before end)::text
              as billed_class_end,
            ii.suspended_session_ids as deducted,
            priced.at::text as issued,
            coalesce((select sum(case when p.kind = 'refund' then -p.amount else p.amount end)
                        from public.payment_records p where p.invoice_id = i.id), 0)::int as net_paid
       from public.invoices i
       join public.invoice_items ii on ii.invoice_id = i.id
       left join public.billing_periods bp on bp.id = ii.billing_period_id
       -- 金額是什麼時候算的：作廢重開照抄第一張的時間（#3501），不能看重開那天
       cross join lateral (select coalesce(ii.priced_at, i.created_at) as at) priced
       left join lateral (select r.id, r.class_end_date_before from public.class_end_runs r
                           where r.org_id = $1::uuid and r.class_id = $3::uuid and r.created_at > priced.at
                           order by r.created_at limit 1) next_run on true
      where i.org_id = $1::uuid and i.voided_at is null
        and exists (select 1 from public.invoice_items mine
                     where mine.invoice_id = i.id and mine.enrollment_id = $2::uuid
                       and mine.type in ('tuition', 'session_pack'))
      order by coalesce(ii.period_month, bp.start_date, i.issued_at), i.issued_at, i.id, ii.created_at, ii.id`,
    [orgId, enrollmentId, enrollment.class_id, enrollment.created_at, enrollment.class_end],
  );
  return rows as ItemRow[];
}

async function readInvoices(
  db: Queryable,
  input: PlanInput,
  enrollment: EnrollmentRow,
  lastDay: string,
  lastDayUntil: string | null,
): Promise<PlannedInvoice[]> {
  const { orgId, enrollmentId } = input;
  const byInvoice = new Map<string, ItemRow[]>();
  for (const row of await readInvoiceItems(db, input, enrollment)) {
    byInvoice.set(row.invoice_id, [...(byInvoice.get(row.invoice_id) ?? []), row]);
  }
  const consumed = await consumedByItem(db, input, enrollment, lastDay, lastDayUntil);
  const invoices: PlannedInvoice[] = [];
  // 同一堂只能記一次不收（DB unique）：同一期開了兩張的，那幾堂算在先列的那張，後面那張只寫負明細
  const taken = new Set<string>();
  for (const [id, items] of byInvoice) {
    // 只有這班的帳單，折扣／補收是跟著這班開的，算這班的（同移除 `planInvoices`）
    const shared = items.some((i) => i.enrollment_id !== enrollmentId && i.type !== 'adjustment');
    const mine = items.filter((i) => i.enrollment_id === enrollmentId || !shared);
    const fees = mine.filter((i) => i.type === 'tuition' || i.type === 'session_pack');
    const sum = (list: readonly ItemRow[]) => list.reduce((n, i) => n + i.amount, 0);
    let used = 0;
    let total = 0;
    let unit: 'session' | 'day' = 'session';
    let suspended = 0;
    let handled = 0;
    for (const item of fees) {
      const part =
        item.type === 'session_pack'
          ? packUsage(item, consumed.get(item.id))
          : await tuitionUsage(db, input, enrollment, item, lastDay, lastDayUntil);
      used += part.used;
      total += part.total;
      unit = part.unit;
      suspended += part.suspended;
      handled += part.handled;
    }
    const amount = sum(mine);
    const first = fees[0]!;
    const later =
      first.type === 'tuition'
        ? (
            await laterSessionsOf(
              db,
              input,
              id,
              // 這張涵蓋到哪天：同 tuitionUsage（預定期間開的只到那天）
              first.billed_to ?? earliest(enrollment.original_to, first.billed_run_end),
              lastDay,
              lastDayUntil,
            )
          ).filter((s) => !taken.has(s))
        : [];
    for (const s of later) taken.add(s);
    invoices.push({
      id,
      invoiceNo: first.invoice_no,
      type: first.type as SettlementInvoice['type'],
      periodName: first.period_name,
      periodMonth: first.period_month,
      usage: { used, total, unit, suspended, handled },
      amount,
      othersAmount: sum(items) - amount,
      netPaid: first.net_paid,
      maxWaive: Math.max(0, await classFeeLeft(db, { orgId, invoiceId: id, enrollmentId })),
      laterSessions: later.length,
      later,
    });
  }
  return invoices;
}

/**
 * 這張帳單那一期、最後上課日之後還能免的堂（沒停課、沒被收班取消、還沒有不收紀錄、開帳時沒扣過的）：少收平均記到這幾堂。
 * 結束日用這張涵蓋到的那天（預定退班期間報名的結束日是預定那天，預定前開的照原本的結束日、之後的堂一樣要列）。堂數制沒有「這期的堂」，回空。
 */
async function laterSessionsOf(
  db: Queryable,
  input: PlanInput,
  invoiceId: string,
  to: string | null,
  lastDay: string,
  lastDayUntil: string | null,
): Promise<string[]> {
  const sessions = await invoiceSessions(db, {
    orgId: input.orgId,
    invoiceId,
    enrollmentId: input.enrollmentId,
    now: new Date(),
    effectiveTo: to,
  });
  if (typeof sessions === 'string') return [];
  return sessions
    .filter(
      (s) =>
        s.waiver === null &&
        // 開帳時已因停權扣掉的，沒收過錢（#3455）
        s.mark !== 'deducted' &&
        s.state !== 'cancelled' &&
        s.state !== 'class_ended' &&
        (s.date > lastDay ||
          (s.date === lastDay &&
            lastDayUntil !== null &&
            s.startTime.slice(0, 5) >= lastDayUntil.slice(0, 5))),
    )
    .map((s) => s.id);
}

/**
 * 最後上課日那期（含之前）這筆報名還沒開學費的月（月繳）或期（期繳）：退班時當場開（#3478、#3477 (b)）。
 * 「開過」跟整批開帳同一個判準（`alreadyBilledViaSql`）；到最後上課日一堂應上的課都沒有的不列。堂數制沒有期，不列。
 * 堂數、天數、停權跟整批開帳同一組（`billableSessions`／`countDays`／`countSuspended`，#3580）；
 * 補課上課前就請假的那堂例外，照退班的規則不算上過（#3471）。
 */
export async function readUnbilled(
  db: Queryable,
  input: PlanInput,
  enrollment: EnrollmentRow,
  lastDay: string,
  lastDayUntil: string | null,
): Promise<Pick<SettlementPlan, 'unbilled' | 'pausedPeriods'>> {
  const { orgId, enrollmentId } = input;
  const candidates: Array<{
    periodMonth: string | null;
    billingPeriodId: string | null;
    periodName: string | null;
    start: string;
    end: string;
  }> = [];
  if (enrollment.billing_mode === 'monthly') {
    for (let m = `${enrollment.billable_from.slice(0, 7)}-01`; m <= lastDay;) {
      const range = monthRange(m);
      candidates.push({ periodMonth: m, billingPeriodId: null, periodName: null, ...range });
      const next = new Date(`${m}T00:00:00Z`);
      next.setUTCMonth(next.getUTCMonth() + 1);
      m = next.toISOString().slice(0, 10);
    }
  } else if (enrollment.billing_mode === 'period' && enrollment.calendar_id) {
    const { rows } = await db.query(
      `select id, name, start_date::text as start, end_date::text as end from public.billing_periods
        where org_id = $1::uuid and calendar_id = $2::uuid
          and start_date <= $3::date and end_date >= $4::date
        order by start_date`,
      [orgId, enrollment.calendar_id, lastDay, enrollment.billable_from],
    );
    for (const r of rows as Array<{ id: string; name: string; start: string; end: string }>) {
      candidates.push({
        periodMonth: null,
        billingPeriodId: r.id,
        periodName: r.name,
        start: r.start,
        end: r.end,
      });
    }
  }
  const unbilled: PlannedUnbilled[] = [];
  const pausedPeriods: SettlementPeriod[] = [];
  const cls =
    (await classDays(db, { orgId, classIds: [enrollment.class_id] })).get(enrollment.class_id) ??
    null;
  // 報名自己的結束日已經過了、又選更晚的最後上課日，只數到原本的結束日
  const served = earliest(enrollment.original_to, enrollment.run_end);
  const capped = served !== null && served < lastDay;
  const stopDay = capped ? served : lastDay;
  for (const c of candidates) {
    const billed = await alreadyBilledViaSql(db, {
      orgId,
      enrollmentIds: [enrollmentId],
      periodMonth: c.periodMonth,
      billingPeriodId: c.billingPeriodId,
    });
    if (billed.size > 0) continue;
    // 他的試聽、試聽那堂的補課都不算應上的（#3489）
    // 那段一堂應上的課都沒有就不列（#3477 (b)）；按天折算或還沒排課時 tuitionUsage 會改算天數，所以另外數堂
    const { rows: had } = await db.query(
      `select 1 from public.sessions s
         join public.enrollments e on e.id = $2::uuid and e.class_id = s.class_id
        where s.org_id = $1::uuid and s.status <> 'cancelled'
          and ${notTrial('s.id, s.makeup_for_session_id')}
          and s.session_date between greatest($3::date, $5::date) and least($4::date, $6::date)
          and (s.attendee_ids is null or e.student_id = any(s.attendee_ids))
        limit 1`,
      [orgId, enrollmentId, c.start, c.end, enrollment.billable_from, lastDay],
    );
    if (had.length === 0) continue;
    const period = { start: c.start, end: c.end };
    if (notOpenYet(cls, period)) continue;
    const billable = (
      await billableSessions(db, { orgId, classIds: [enrollment.class_id], period })
    ).get(enrollment.class_id);
    const who = {
      studentId: enrollment.student_id,
      effectiveFrom: enrollment.billable_from,
      effectiveTo: stopDay,
      lastDayUntil: capped ? enrollment.last_day_until : lastDayUntil,
      createdAt: new Date(enrollment.created_at).toISOString(),
      classEndDate: enrollment.class_end,
      classEnd: classEndAt(enrollment, stopDay),
      others: enrollment.others,
    };
    const counts = billableCounts(billable, who, period);
    // 後面的課還沒排、數不出共幾堂的，到最後上課日上過幾堂還是數得出來
    const payable = payableSessions(
      await withoutMakeupLeaves(db, orgId, enrollment.student_id, billable?.rows ?? []),
      who,
      period,
    ).filter((s) => s.payable);
    const { misses, uncounted } = (
      await countSuspended(db, orgId, [
        {
          enrollmentId,
          sessions: billable,
          payable,
          active: {
            start: enrollment.billable_from > c.start ? enrollment.billable_from : c.start,
            end: stopDay < c.end ? stopDay : c.end,
          },
        },
      ])
    ).get(enrollmentId)!;
    const row = {
      periodMonth: c.periodMonth,
      billingPeriodId: c.billingPeriodId,
      periodName: c.periodName,
    };
    // 整段都停權：沒有要收的，不開單（同整批開帳）
    if (payable.length > 0 ? misses.length >= payable.length : uncounted === 'whole') {
      pausedPeriods.push(row);
      continue;
    }
    // 整期都沒有他要付的堂（只有插班前停課、之後補的那堂）：照天數列，由財務決定
    const wholeTerm = {
      ...who,
      effectiveTo: enrollment.original_to,
      lastDayUntil: enrollment.last_day_until,
      classEnd: enrollment.classEnd,
    };
    const bySession =
      enrollment.proration_basis !== 'days' &&
      (counts.openEnded === true || billableCounts(billable, wholeTerm, period).payable > 0);
    const days = countDays(period, { from: who.effectiveFrom, to: stopDay }, cls, counts.trialDays);
    const used = bySession ? payable.length - misses.length : (days.active ?? 0);
    // 到最後上課日一堂應上的都沒有（或按天一天都沒讀）：不列
    if (used === 0) continue;
    unbilled.push({
      ...row,
      usage: {
        used,
        total: bySession ? counts.total : days.total,
        unit: bySession ? 'session' : 'day',
        suspended: misses.length,
        handled: 0,
      },
      billedSessions: billedSessionsOf(counts),
      suspendedSessionIds: misses.flatMap((m) => m.sessionId ?? []),
    });
  }
  return { unbilled, pausedPeriods };
}

/** 有名單的課上課前就請假的，照停課沒補算（#3471） */
async function withoutMakeupLeaves<T extends CountedSession>(
  db: Queryable,
  orgId: string,
  studentId: string,
  rows: readonly T[],
): Promise<T[]> {
  const leaves = await makeupLeaves(db, {
    orgId,
    sessionIds: rows.flatMap((s) => (s.attendeeIds !== null && s.sessionId ? [s.sessionId] : [])),
  });
  return rows.map((s) => (leaves.has(`${s.sessionId}|${studentId}`) ? forStudent(s, null) : s));
}

interface Usage extends SettlementUsage {
  readonly amount: number;
}
const NONE_SUSPENDED = { suspended: 0, handled: 0 } as const;

/** 選的最後上課日就是他報名的結束日，才可能是跟著班結束；選早的是自己要走 */
const classEndAt = (e: EnrollmentRow, lastDay: string): ClassEndMark | null =>
  lastDay === e.effective_to ? e.classEnd : null;

const earliest = (...days: Array<string | null>): string | null =>
  days.filter((d) => d !== null).sort()[0] ?? null;

const DAY_MS = 86_400_000;
const dayCount = (from: string, to: string) =>
  from > to ? 0 : Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;

export interface ItemCover {
  readonly period: DateRange;
  /** 起算日 */
  readonly from: string;
  /** 開立當時這位上到哪天；null＝讀到期末 */
  readonly to: string | null;
  /** 這筆涵蓋的頭尾（也看班的起訖） */
  readonly range: DateRange;
}

/** 這筆學費開立當時涵蓋哪一段；手動開、沒有寫是哪一期的回 null */
export function itemCover(
  enrollment: EnrollmentRow,
  item: ItemRow,
  classStart: string | null,
): ItemCover | null {
  const period: DateRange | null = item.period_month
    ? monthRange(item.period_month)
    : item.period_start && item.period_end
      ? { start: item.period_start, end: item.period_end }
      : null;
  if (!period) return null;
  // 改方式之前開的那張（整期都在起算日以前），照報名日算
  const from =
    enrollment.billable_from <= period.end ? enrollment.billable_from : enrollment.effective_from;
  const to = item.billed_to ?? earliest(enrollment.original_to, item.billed_run_end);
  // 頭尾也看班：開帳當時的結束日，不是收班前的（收班後才開的那張已經只算到收班那天，再除一次會扣兩次）
  const start = [from, period.start, classStart ?? from].sort().at(-1)!;
  const range = { start, end: earliest(to, period.end, item.billed_class_end) ?? period.end };
  return { period, from, to, range };
}

/** 開立當時的樣子：之後才被收班取消的堂當成還在 */
export const asBilled = (
  rows: readonly PeriodSession[],
  item: ItemRow,
  studentId: string,
): PeriodSession[] => {
  // ponytail: 調過課又被收班取消的，用原本那天判在不在結束日以前（PeriodSession 沒留調到哪天）
  const issued = Date.parse(item.issued);
  // 先逐人看補課名單再還原（#3471）：收班取消、重開後補課沒排他的，開帳當時也是要付的
  return rows
    .map((s) => forStudent(s, studentId))
    .map((s) =>
      s.state === 'class_ended' && s.cancelledAt !== null && Date.parse(s.cancelledAt) >= issued
        ? // 開帳當時還沒有補課，名單一起拿掉，不然又會被判成沒排他
          { ...s, state: 'held' as const, actualDate: s.originalDate, attendeeIds: null }
        : s,
    );
};

/** 開立當時這位的起訖，給 `payableSessions` 判要付哪幾堂 */
export const billedWho = (
  enrollment: EnrollmentRow,
  item: ItemRow,
  cover: ItemCover,
): PayableEnrollment => ({
  studentId: enrollment.student_id,
  effectiveFrom: cover.from,
  createdAt: new Date(enrollment.created_at).toISOString(),
  classEndDate: item.billed_class_end,
  // 開的時候有預定退班的，那張只開到預定那天
  classEnd: item.billed_to === null ? enrollment.classEnd : null,
  others: enrollment.others,
  effectiveTo: cover.to,
  lastDayUntil: enrollment.last_day_until,
  billedAt: item.issued,
});

/**
 * 月繳、期繳：明細的金額已經照插班比例算過，所以「用掉的」＝金額 × 到最後上課日要付的堂 ÷ 原本要付的堂。
 * 按堂用「這期的堂」（#3480）：停課留在分母；最後上課日以前停課沒補的，預設不收（擁有者定案⑩）。
 * 原本要付的照帳單開立當時算：開完帳才收班的，結束日用原本的、被收班取消的那幾堂還在分母（#3459，計畫席 12-26）。
 */
async function tuitionUsage(
  db: Queryable,
  input: PlanInput,
  enrollment: EnrollmentRow,
  item: ItemRow,
  lastDay: string,
  lastDayUntil: string | null,
): Promise<Usage> {
  const cls =
    (await classDays(db, { orgId: input.orgId, classIds: [enrollment.class_id] })).get(
      enrollment.class_id,
    ) ?? null;
  const cover = itemCover(enrollment, item, cls?.start ?? null);
  // 手動開、沒有寫是哪一期的學費：不知道涵蓋到哪天，不猜，算全部都要收
  if (!cover) return { amount: item.amount, used: 0, total: 0, unit: 'session', ...NONE_SUSPENDED };
  const { period, from, to, range } = cover;
  // 班延期、學費還掛在開課以前的那期（#3529）：一堂都沒上到。那期的堂都取消了，用整期天數當總數，
  // 總數是 0 的話 `canWaive` 會當成沒有可少收的、不問財務
  if (notOpenYet(cls, period)) {
    return {
      amount: 0,
      used: 0,
      total: dayCount(period.start, period.end),
      unit: 'day',
      ...NONE_SUSPENDED,
    };
  }
  const basis: ProrationBasis = enrollment.proration_basis === 'days' ? 'days' : 'sessions';
  // 要付的以報名本來的結束日為上限：已經過了結束日才來辦退班，不能比原本要付的還多（審核席 12-26）
  const served = earliest(to, enrollment.run_end);
  const capped = served !== null && served < lastDay;
  const stopDay = capped ? served : lastDay;
  const stopUntil = capped ? enrollment.last_day_until : lastDayUntil;
  const rows = (
    (await periodSessions(db, { orgId: input.orgId, classIds: [enrollment.class_id], period })).get(
      enrollment.class_id,
    ) ?? []
  ).filter((s) => !item.deducted?.includes(s.sessionId));
  // 補課上課前就請假的不算上過；分母不變，開帳時還不知道他會請假
  const taken = payableSessions(
    await withoutMakeupLeaves(db, input.orgId, enrollment.student_id, rows),
    {
      studentId: enrollment.student_id,
      effectiveFrom: from,
      createdAt: new Date(enrollment.created_at).toISOString(),
      classEndDate: enrollment.class_end,
      classEnd: classEndAt(enrollment, stopDay),
      others: enrollment.others,
      billedAt: item.issued,
      effectiveTo: stopDay,
      lastDayUntil: stopUntil,
    },
    period,
  ).filter((s) => s.payable);
  // 開帳之後才停權沒來的（#3580）：還沒決定過的要讓財務選，決定過的只寫出來
  const misses = await suspensionMisses(db, input.orgId, [
    { enrollmentId: input.enrollmentId, sessions: taken },
  ]);
  const suspended = misses.filter((m) => m.toAsk).length;
  const paused = { suspended, handled: misses.length - suspended };
  if (basis === 'sessions') {
    const full = sessionCounts(
      asBilled(rows, item, enrollment.student_id),
      billedWho(enrollment, item, cover),
      period,
    ).payable;
    if (full > 0) {
      const used = taken.length - suspended;
      return {
        amount: sessionsFee(item.amount, used, full),
        used,
        total: full,
        unit: 'session',
        ...paused,
      };
    }
    // 這期一堂都沒排（或都不用付）：退回按天，同 `prorate`
  }
  const end = stopDay < range.end ? stopDay : range.end;
  // 他試聽的那幾天，這張帳單沒有收（#3489）
  const who = { studentId: enrollment.student_id, billedAt: item.issued };
  const trialDays = new Set(
    (
      (
        await trialDaysOf(db, {
          orgId: input.orgId,
          classIds: [enrollment.class_id],
          period: range,
        })
      ).get(enrollment.class_id) ?? []
    )
      .filter((t) => isOwnTrial([t], who))
      .map((t) => t.date),
  );
  const used = dayCount(range.start, end) - [...trialDays].filter((d) => d <= end).length;
  const total = dayCount(range.start, range.end) - trialDays.size;
  return { amount: sessionsFee(item.amount, used, total), used, total, unit: 'day', ...paused };
}

interface PackUse {
  readonly used: number;
  readonly total: number;
}

function packUsage(item: ItemRow, use: PackUse | undefined): Usage {
  // 明細沒連到堂數包（手動開的），或那包改計費方式時就收掉了：不再照堂數折
  if (!use) {
    return { amount: item.amount, used: 0, total: 0, unit: 'session', ...NONE_SUSPENDED };
  }
  return {
    // 整包都收回過的，沒有東西可收
    amount: use.total > 0 ? Math.round((item.amount * use.used) / use.total) : 0,
    used: use.used,
    total: use.total,
    unit: 'session',
    ...NONE_SUSPENDED,
  };
}

interface PackRow {
  readonly id: string;
  /** 還能用的：買的扣掉已經收回的 */
  readonly usable: number;
  readonly invoice_item_id: string | null;
}

/**
 * 先買的先用：到最後上課日為止扣掉的堂數，依購買順序分到每一包。改成月繳、期繳而收掉的包不算（#3373）：
 * 剩幾堂在改的時候就寫給行政處理了。上到那天還沒到收掉日的，照舊在用。
 */
export async function packConsumption(
  db: Queryable,
  input: Pick<PlanInput, 'orgId' | 'enrollmentId'>,
  enrollment: EnrollmentRow,
  lastDay: string,
  lastDayUntil: string | null,
): Promise<Array<PackRow & { readonly used: number }>> {
  const { rows } = await db.query(
    `select id, purchased_count - released_count as usable, invoice_item_id from public.session_packs
      where org_id = $1::uuid and enrollment_id = $2::uuid
        and (closed_on is null or closed_on > $3::date)
      order by purchased_at, created_at, id`,
    [input.orgId, input.enrollmentId, lastDay],
  );
  if (rows.length === 0) return [];
  const statuses = await attendanceStatusesViaSql(db, {
    orgId: input.orgId,
    classId: enrollment.class_id,
    studentId: enrollment.student_id,
    enrollmentId: input.enrollmentId,
    since: await packSince(db, {
      orgId: input.orgId,
      enrollmentId: input.enrollmentId,
      asOf: lastDay,
    }),
    until: { date: lastDay, before: lastDayUntil },
  });
  let left = countDeductedSessions(statuses, enrollment.leave_deducts_session);
  return (rows as PackRow[]).map((pack) => {
    const used = Math.min(left, pack.usable);
    left -= used;
    return { ...pack, used };
  });
}

async function consumedByItem(
  ...args: Parameters<typeof packConsumption>
): Promise<Map<string, PackUse>> {
  const byItem = new Map<string, PackUse>();
  for (const pack of await packConsumption(...args)) {
    if (!pack.invoice_item_id) continue;
    const prev = byItem.get(pack.invoice_item_id) ?? { used: 0, total: 0 };
    byItem.set(pack.invoice_item_id, {
      used: prev.used + pack.used,
      total: prev.total + pack.usable,
    });
  }
  return byItem;
}

/**
 * 最後上課日之後訂了的餐，而且那天沒有別的課（別班在讀、試聽）。今天的一定列出來由行政決定（除非今天上了課）。
 * 別的班還在待繳費也算有課：錢還沒收，但人會來（#3494）。
 * 看哪間分校見 `hasOtherClassSql`（#3468）；`campusNames`＝這校沒課、那天還有課的別校，空的就是哪裡都沒課。不收費的也列，金額 0。
 */
export async function mealsAfterLeaving(
  db: Queryable,
  input: Pick<PlanInput, 'orgId' | 'enrollmentId' | 'today'> & {
    /** 同一次一起不來的別班（作廢帳單「他不報了」一次好幾班，#3494） */
    readonly alsoLeaving?: readonly string[];
    /** 班結束後的名單：那天的補課有勾他，人會來，餐留著（#3471）。自己退班的不給 */
    readonly keepMakeupDays?: boolean;
  },
  enrollment: Pick<EnrollmentRow, 'student_id'>,
  lastDay: string,
): Promise<Array<SettlementMeal & { readonly campusNames: readonly string[] }>> {
  // 離開的那天起，要離開的報名都不算有課
  const leaving = {
    leaving: 'e.id = any($5::uuid[])',
    leavingStillComes: input.keepMakeupDays
      ? `(m.meal_date <= $3::date or (s.attendee_ids is not null and ${ENDED_WITH_CLASS_BEFORE_SQL}))`
      : 'm.meal_date <= $3::date',
  };
  const { rows } = await db.query(
    `select m.meal_date::text as date,
            case when m.chargeable then m.unit_price else 0 end::int as unit_price,
            ii.invoice_id, ${elsewhereNamesSql(leaving)} as campus_names
       from public.meal_records m
       left join public.invoice_items ii on ii.id = m.invoice_item_id
      where m.org_id = $1::uuid and m.student_id = $2::uuid and m.ordered
        and (m.meal_date > $3::date or m.meal_date = $4::date)
        and not ${hasOtherClassSql({
          ...leaving,
          leavingCampuses: `select lc.campus_id from public.enrollments le
            join public.classes lc on lc.id = le.class_id
           where le.org_id = $1::uuid and le.id = any($5::uuid[])`,
        })}
      order by m.meal_date`,
    [
      input.orgId,
      enrollment.student_id,
      lastDay,
      input.today,
      [input.enrollmentId, ...(input.alsoLeaving ?? [])],
    ],
  );
  return (
    rows as Array<{
      date: string;
      unit_price: number;
      invoice_id: string | null;
      campus_names: string[];
    }>
  ).map((r) => ({
    date: r.date,
    unitPrice: r.unit_price,
    invoiceId: r.invoice_id,
    campusNames: r.campus_names,
  }));
}

/** 退班、停權：逐日列給行政勾，不分別校還有沒有課 */
export async function readMeals(
  ...args: Parameters<typeof mealsAfterLeaving>
): Promise<SettlementMeal[]> {
  return (await mealsAfterLeaving(...args)).map(({ date, unitPrice, invoiceId }) => ({
    date,
    unitPrice,
    invoiceId,
  }));
}

async function readUnbilledMeals(
  db: Queryable,
  input: Pick<PlanInput, 'orgId' | 'today'>,
  studentId: string,
  listed: readonly SettlementMeal[],
): Promise<SettlementPlan['unbilledMeals']> {
  const { rows } = await db.query(
    `select count(*)::int as count, coalesce(sum(unit_price), 0)::int as amount
       from public.meal_records
      where org_id = $1::uuid and student_id = $2::uuid and ordered and chargeable
        and invoice_item_id is null and meal_date <= $3::date and meal_date <> all($4::date[])`,
    [input.orgId, studentId, input.today, listed.map((m) => m.date)],
  );
  return rows[0] as SettlementPlan['unbilledMeals'];
}

export interface SettleInput extends PlanInput {
  readonly userId: string;
  readonly reason: string;
  /**
   * 這班的每張帳單都要有（#3477 (a)）：`waive` 少收多少、null＝全部照收；`total`／`netPaid` 是行政在畫面上看到的，
   * 只拿來跟伺服器鎖住後重算的比，不拿來寫
   */
  readonly invoices: ReadonlyArray<{
    readonly id: string;
    readonly waive: number | null;
    readonly total: number;
    readonly netPaid: number;
  }>;
  /** 還沒開帳的月或期都要有：填多少就開多少，0 也開（0 元單） */
  readonly unbilled: ReadonlyArray<{
    readonly periodMonth: string | null;
    readonly billingPeriodId: string | null;
    readonly amount: number;
  }>;
  /** 照收、少收、不收的原因（家長看不到）；跟退班原因分開（#3477 (d)） */
  readonly keepNote: string | null;
  readonly cancelMeals: readonly string[];
}

export interface SettledInvoice {
  readonly id: string;
  readonly invoiceNo: string | null;
  /** 少收多少；null＝全部照收 */
  readonly waive: number | null;
  /** 整張帳單改前、改後的應繳 */
  readonly from: number;
  readonly to: number;
}

export interface OpenedInvoice {
  readonly id: string;
  readonly invoiceNo: string | null;
  readonly periodMonth: string | null;
  readonly billingPeriodId: string | null;
  readonly amount: number;
}

export type SettleResult =
  | {
      readonly ok: true;
      readonly lastDay: string;
      readonly lastDayUntil: string | null;
      readonly invoices: readonly SettledInvoice[];
      /** 還沒開帳、這次當場開的 */
      readonly opened: readonly OpenedInvoice[];
      readonly mealsCancelled: number;
      readonly attendanceCleared: number;
      /** 還要收、可以退：各張帳單處理完之後的合計 */
      readonly due: number;
      readonly refund: number;
      /** 少收讓同一張帳單付清（A 班少收、B 班付清）：B 轉正式、申請完成，路由照收款付清後的同一段發通知 */
      readonly paidOff: readonly PaidOff[];
    }
  /**
   * `stale`：帳單、出席、餐或還沒開帳的月在視窗開著時變了；`negative`：減完整張帳單會變負數；
   * `amount-invalid`：少收或開帳金額不在範圍；`note-required`：要寫照收／少收原因
   */
  | {
      readonly ok: false;
      readonly reason: SettlementError | 'stale' | 'negative' | 'amount-invalid' | 'note-required';
    };

/** 做到一半才發現不行：前面寫的要整筆退回 */
export class SettleAbort extends Error {
  constructor(readonly reason: 'negative') {
    super(reason);
  }
}

export async function withdrawWithSettlement(
  pool: Pool,
  input: SettleInput,
): Promise<SettleResult> {
  try {
    return await withTx(pool, (db) => settleInTx(db, input));
  } catch (err) {
    if (err instanceof SettleAbort) return { ok: false, reason: err.reason };
    throw err;
  }
}

/** 退班、預定退班要改的列先鎖起來 */
export async function lockForWithdrawal(
  db: PoolClient,
  input: Pick<SettleInput, 'orgId' | 'enrollmentId' | 'cancelMeals'>,
): Promise<void> {
  const ids = [input.orgId, input.enrollmentId];
  // 先帳單再報名：跟收款、移除同一個順序。取消餐會動到的餐費帳單也要一起鎖
  const lockInvoices = () =>
    db.query(
      `select i.id from public.invoices i
        where i.org_id = $1::uuid and i.voided_at is null
          and (exists (select 1 from public.invoice_items ii
                        where ii.invoice_id = i.id and ii.enrollment_id = $2::uuid)
               or exists (select 1 from public.invoice_items ii
                            join public.meal_records m on m.invoice_item_id = ii.id
                            join public.enrollments e on e.student_id = m.student_id
                           where ii.invoice_id = i.id and e.id = $2::uuid
                             and m.meal_date = any($3::date[])))
        order by i.id for update`,
      [...ids, input.cancelMeals],
    );
  await lockInvoices();
  await db.query(
    'select 1 from public.enrollments where org_id = $1::uuid and id = $2::uuid for update',
    ids,
  );
  // 等鎖的時候可能剛開了一張新的（開帳會鎖報名）
  await lockInvoices();
}

const isWhole = (n: number) => Number.isInteger(n) && n >= 0;
const unbilledKey = (u: { periodMonth: string | null; billingPeriodId: string | null }) =>
  u.billingPeriodId ?? u.periodMonth ?? '';

/** 送來的跟鎖住後重算的對不對得起來；對不起來回原因，對得起來回 null。班結束名單（#3404）也用這支 */
export function checkInput(
  plan: {
    readonly invoices: ReadonlyArray<
      Omit<SettlementInvoice, 'type' | 'invoiceNo' | 'periodName' | 'periodMonth'>
    >;
    readonly unbilled: ReadonlyArray<Pick<SettlementUnbilled, 'periodMonth' | 'billingPeriodId'>>;
    readonly meals: ReadonlyArray<Pick<SettlementMeal, 'date'>>;
  },
  input: Pick<SettleInput, 'invoices' | 'unbilled' | 'keepNote' | 'cancelMeals'>,
): 'stale' | 'amount-invalid' | 'note-required' | null {
  const sent = new Map(input.invoices.map((i) => [i.id, i]));
  const mealDates = new Set(plan.meals.map((m) => m.date));
  const unbilled = new Map(input.unbilled.map((u) => [unbilledKey(u), u]));
  const same =
    sent.size === input.invoices.length &&
    sent.size === plan.invoices.length &&
    plan.invoices.every((i) => {
      const got = sent.get(i.id);
      return (
        got !== undefined && got.total === i.amount + i.othersAmount && got.netPaid === i.netPaid
      );
    }) &&
    unbilled.size === input.unbilled.length &&
    unbilled.size === plan.unbilled.length &&
    plan.unbilled.every((u) => unbilled.has(unbilledKey(u))) &&
    input.cancelMeals.every((d) => mealDates.has(d));
  if (!same) return 'stale';
  for (const i of plan.invoices) {
    const { waive } = sent.get(i.id)!;
    if (waive === null) continue;
    // 沒有可少收的只能照收；少收至少平均到之後每堂 1 元、最多這班在這張剩下的學費
    if (
      !canWaive(i) ||
      !isWhole(waive) ||
      waive < Math.max(1, i.laterSessions) ||
      waive > i.maxWaive
    )
      return 'amount-invalid';
  }
  if (input.unbilled.some((u) => !isWhole(u.amount))) return 'amount-invalid';
  // (d)：填了少收、沒開帳的填 0、或還有可少收卻全部照收，有一種就要寫原因
  const needNote =
    plan.invoices.some((i) => canWaive(i) && sent.get(i.id)!.waive === null) ||
    input.invoices.some((i) => (i.waive ?? 0) > 0) ||
    input.unbilled.some((u) => u.amount === 0);
  if (needNote && !input.keepNote?.trim()) return 'note-required';
  return null;
}

/** 本體，跑在呼叫端給的交易裡（轉班 #3299 要跟新班的報名同一筆） */
export async function settleInTx(db: PoolClient, input: SettleInput): Promise<SettleResult> {
  const { orgId, enrollmentId } = input;
  const ids = [orgId, enrollmentId];
  await lockForWithdrawal(db, input);
  if (!input.noClass && input.lastDay && input.lastDay > input.today) {
    return { ok: false, reason: 'future' };
  }
  // 鎖住之後重算：比的是這一份，送來的數字只拿來對（不信前端）
  const planned = await planSettlement(db, input);
  if (!planned.ok) return planned;
  const { plan } = planned;
  const { lastDay } = plan;
  // 視窗開著時上了課，或款項刪掉改走移除：讓他看過新的再按
  if (input.noClass && !plan.noClass) return { ok: false, reason: 'stale' };
  const bad = checkInput(plan, input);
  if (bad) return { ok: false, reason: bad };
  const waiveOf = new Map(input.invoices.map((i) => [i.id, i.waive]));
  const keepNote = input.keepNote?.trim() || null;
  const owedBefore = await owedByInvoice(
    db,
    orgId,
    plan.invoices.map((i) => i.id),
  );

  const { rows } = await db.query<{ class_id: string; student_id: string }>(
    `update public.enrollments
        set status = 'withdrawal', status_changed_at = $3::date, status_reason = $4,
            effective_to = $5::date, last_day_until = $6::time
      where org_id = $1::uuid and id = $2::uuid returning class_id, student_id`,
    [...ids, input.today, input.reason, lastDay, plan.lastDayUntil],
  );
  const { student_id: studentId } = rows[0]!;
  await closeRequestsOnEnd(db, {
    orgId,
    enrollmentIds: [enrollmentId],
    userId: input.userId,
    note: input.reason,
  });
  // 收班設在未來時快照先留了，之後自己退班就不算跟班一起結束：留著的話開帳會再收一次（#3459）
  await db.query(
    'delete from public.enrollment_end_snapshots where org_id = $1::uuid and enrollment_id = $2::uuid',
    ids,
  );
  // 有預定的，錢算完就結掉（轉班也是：離開這班了，預定不用再留）
  await db.query(
    `update public.enrollment_withdrawal_plans set ended_at = now()
      where org_id = $1::uuid and enrollment_id = $2::uuid and ended_at is null`,
    ids,
  );

  const settled: SettledInvoice[] = [];
  for (const invoice of plan.invoices) {
    const waive = waiveOf.get(invoice.id)!;
    const from = invoice.amount + invoice.othersAmount;
    settled.push({
      id: invoice.id,
      invoiceNo: invoice.invoiceNo,
      waive,
      from,
      to: from - (waive ?? 0),
    });
    // 沒有可少收的（課都上過、之後也沒有堂）不問、不記
    if (waive === null && !canWaive(invoice)) continue;
    await recordDecision(db, input, invoice, waive, keepNote);
  }
  await trimPacks(db, input, plan, settled);
  const opened = await openUnbilled(db, input, plan);
  const mealsCancelled = await cancelMeals(db, input, studentId);
  // 最後才清：堂數用了幾堂是照出勤算的，上面已經只看到最後上課日
  const cleared = await db.query(
    `delete from public.attendance_records
      where org_id = $1::uuid and id in (select ar.id ${ATTENDANCE} and ${AFTER_LAST_DAY})`,
    [...ids, lastDay, plan.lastDayUntil],
  );

  const totals = await db.query<{ id: string; total: number; net: number }>(
    `select i.id, (select coalesce(sum(amount), 0) from public.invoice_items where invoice_id = i.id)::int as total,
            (select coalesce(sum(case when kind = 'refund' then -amount else amount end), 0)
               from public.payment_records where invoice_id = i.id)::int as net
       from public.invoices i where i.org_id = $1::uuid and i.id = any($2::uuid[])`,
    [orgId, plan.invoices.map((i) => i.id)],
  );
  if (totals.rows.some((r) => r.total < 0)) throw new SettleAbort('negative');
  const paidOff = await closePaidOff(
    db,
    input,
    owedBefore,
    new Map(totals.rows.map((r) => [r.id, r.total - r.net])),
  );
  const rest = totals.rows.map((r) => r.total - r.net);
  return {
    ok: true,
    lastDay,
    lastDayUntil: plan.lastDayUntil,
    invoices: settled,
    opened,
    mealsCancelled,
    attendanceCleared: cleared.rowCount ?? 0,
    due:
      rest.reduce((n, r) => n + Math.max(0, r), 0) +
      opened.reduce((n, o) => n + o.amount, 0) +
      // 留著、還沒開進帳單的餐之後會收（視窗的合計同一個算法）
      plan.meals
        .filter((m) => m.invoiceId === null && !input.cancelMeals.includes(m.date))
        .reduce((n, m) => n + m.unitPrice, 0) +
      // 吃過、還沒開進帳單的餐照收（#3521）
      plan.unbilledMeals.amount,
    refund: rest.reduce((n, r) => n + Math.max(0, -r), 0),
    paidOff,
  };
}

export interface PaidOff {
  readonly invoiceId: string;
  readonly activated: readonly ActivatedRow[];
  readonly completed: readonly ChangedRow[];
}

/**
 * A 班少收讓這張付清（B 班的錢夠了）：做收款付清時同樣的事（同 commitRefundInTx）。
 * 這次新開的單（含 0 元）不做：沒有人付錢，不能讓別的待繳費報名轉正式、發「報名已完成」（計畫席 12-27）
 */
export async function closePaidOff(
  db: PoolClient,
  input: Pick<SettleInput, 'orgId' | 'userId' | 'today'>,
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
): Promise<PaidOff[]> {
  const { orgId, userId, today } = input;
  const out: PaidOff[] = [];
  for (const [id, owed] of after) {
    if ((before.get(id) ?? 0) <= 0 || owed > 0) continue;
    out.push({
      invoiceId: id,
      activated: await activatePendingOnInvoice(db, orgId, id, today),
      completed: await completeRequestsOnInvoice(db, orgId, id),
    });
    await db.query(
      `update public.payment_reports set status = 'confirmed', resolved_by = $3, resolved_at = now()
        where invoice_id = $1 and org_id = $2 and status = 'pending'`,
      [id, orgId, userId],
    );
  }
  return out;
}

export async function owedByInvoice(
  db: Queryable,
  orgId: string,
  invoiceIds: readonly string[],
): Promise<Map<string, number>> {
  const { rows } = await db.query(
    `select i.id,
            ((select coalesce(sum(amount), 0) from public.invoice_items where invoice_id = i.id)
           - (select coalesce(sum(case when kind = 'refund' then -amount else amount end), 0)
                from public.payment_records where invoice_id = i.id))::int as owed
       from public.invoices i where i.org_id = $1::uuid and i.id = any($2::uuid[])`,
    [orgId, invoiceIds],
  );
  return new Map((rows as Array<{ id: string; owed: number }>).map((r) => [r.id, r.owed]));
}

/** 退班減的那筆，備註開頭都是這個；家長端與帳單頁靠它把「折扣」寫成「退班」（web `invoiceItemLabel`） */
export const WITHDRAW_NOTE = '退班：';

/** 一張帳單的決定：一筆 `refund_actions`（金額 0），少收的再一筆負明細。退班、班結束（#3404）共用 */
export async function writeAction(
  db: PoolClient,
  input: Pick<SettleInput, 'orgId' | 'enrollmentId' | 'userId'>,
  d: {
    readonly invoiceId: string;
    readonly reason: 'withdrawal_settle' | 'class_end_settle';
    readonly prefix: string;
    readonly waive: number | null;
    readonly note: string | null;
  },
): Promise<{ readonly actionId: string; readonly itemId: string | null }> {
  const { rows: act } = await db.query<{ id: string }>(
    `insert into public.refund_actions
       (org_id, invoice_id, enrollment_id, reason, amount, note, created_by, after_withdrawal)
     values ($1, $2, $3, $4, 0, $5, $6, true) returning id`,
    [input.orgId, d.invoiceId, input.enrollmentId, d.reason, d.note, input.userId],
  );
  const actionId = act[0]!.id;
  if (d.waive === null) return { actionId, itemId: null };
  const { rows: it } = await db.query<{ id: string }>(
    `insert into public.invoice_items (invoice_id, type, enrollment_id, amount, note, waiver_role, refund_action_id)
     values ($1, 'adjustment', $2, $3, $4, 'waive', $5) returning id`,
    [d.invoiceId, input.enrollmentId, -d.waive, `${d.prefix}帳單減少`, actionId],
  );
  return { actionId, itemId: it[0]!.id };
}

/**
 * 每張記一筆 `refund_actions`（金額 0、note＝原因；計畫席 12-27 定甲）：誰、何時、少收或照收。
 * 少收＝一筆負明細＋最後上課日之後那幾堂各一列不收紀錄（`splitAmount` 平均，加總＝負明細，n1 #3469 的接點）；
 * 列不出堂的（堂數制、手動開的）只寫負明細，要收回整筆補收。照收不寫每堂 0 元列（#3477 (c)）。
 */
async function recordDecision(
  db: PoolClient,
  input: SettleInput,
  invoice: PlannedInvoice,
  waive: number | null,
  keepNote: string | null,
): Promise<void> {
  const { orgId, enrollmentId, userId } = input;
  const { actionId, itemId } = await writeAction(db, input, {
    invoiceId: invoice.id,
    reason: 'withdrawal_settle',
    prefix: WITHDRAW_NOTE,
    waive,
    note: keepNote,
  });
  if (waive === null) return;
  const shares = splitAmount(
    waive,
    invoice.later.map(() => 1),
  );
  for (const [n, sessionId] of invoice.later.entries()) {
    const { rowCount } = await db.query(
      `insert into public.session_waivers as w (org_id, enrollment_id, session_id, source, amount,
                                                invoice_id, adjustment_item_id, refund_action_id, created_by)
       values ($1, $2, $3, 'withdrawal', $4, $5, $6, $7, $8)
       -- 班重開後，收班時系統寫的 0 元還佔著那堂：蓋掉（同退費）
       ${TAKE_OVER_CLASS_END}`,
      [orgId, enrollmentId, sessionId, shares[n], invoice.id, itemId, actionId, userId],
    );
    // 少寫一列＝每堂加起來跟帳單減的對不上：整筆退回
    if (rowCount !== 1) throw new Error('WITHDRAWAL_WAIVER_CONFLICT');
  }
}

/** 堂數不能留著：少收的那幾張，連著的堂數包裡沒用到的記成收回（買了幾堂不改）；全部照收的照留 */
async function trimPacks(
  db: PoolClient,
  input: SettleInput,
  plan: SettlementPlan,
  settled: readonly SettledInvoice[],
): Promise<void> {
  const lowered = settled.filter((i) => i.waive !== null).map((i) => i.id);
  if (lowered.length === 0) return;
  const enrollment = (await readEnrollment(db, input.orgId, input.enrollmentId))!;
  const packs = await packConsumption(db, input, enrollment, plan.lastDay, plan.lastDayUntil);
  const { rows } = await db.query<{ id: string }>(
    `select id from public.invoice_items where invoice_id = any($1::uuid[]) and type = 'session_pack'`,
    [lowered],
  );
  const items = new Set(rows.map((r) => r.id));
  for (const pack of packs) {
    if (!pack.invoice_item_id || !items.has(pack.invoice_item_id)) continue;
    await db.query(
      'update public.session_packs set released_count = released_count + $3 where id = $1 and org_id = $2',
      [pack.id, input.orgId, pack.usable - pack.used],
    );
  }
}

/**
 * 還沒開帳的月或期：當場開一張（#3478），0 也開——明細只寫班名與月份（或期），之後整批開帳認得開過了；不收的原因只進操作紀錄。
 * 帳單分校＝這班的分校（#3458）。不跑付清後的事：沒人付錢，別的待繳費報名不轉正式、不發「報名已完成」。
 */
export async function openUnbilled(
  db: PoolClient,
  input: Pick<SettleInput, 'orgId' | 'enrollmentId' | 'userId' | 'today' | 'unbilled'>,
  plan: Pick<SettlementPlan, 'unbilled'>,
  prefix: string = WITHDRAW_NOTE,
): Promise<OpenedInvoice[]> {
  if (plan.unbilled.length === 0) return [];
  const { orgId, enrollmentId, userId, today } = input;
  const enrollment = (await readEnrollment(db, orgId, enrollmentId))!;
  const amounts = new Map(input.unbilled.map((u) => [unbilledKey(u), u.amount]));
  const opened: OpenedInvoice[] = [];
  for (const u of plan.unbilled) {
    const amount = amounts.get(unbilledKey(u))!;
    const period = u.periodMonth ? `${Number(u.periodMonth.slice(5, 7))} 月` : (u.periodName ?? '');
    const { rows: inv } = await db.query<{ id: string; invoice_no: string | null }>(
      `insert into public.invoices (org_id, student_id, issued_at, due_date, created_by, campus_id)
       values ($1, $2, $3::date,
               $3::date + coalesce((select invoice_due_days from public.organizations where id = $1), 14),
               $4, $5)
       returning id, invoice_no`,
      [orgId, enrollment.student_id, today, userId, enrollment.campus_id],
    );
    await db.query(
      `insert into public.invoice_items
         (invoice_id, type, enrollment_id, amount, period_month, billing_period_id, note, billed_sessions,
          suspended_session_ids, priced_at)
       values ($1, 'tuition', $2, $3, $4, $5, $6, $7, $8::uuid[], now())`,
      [
        inv[0]!.id,
        enrollmentId,
        amount,
        u.periodMonth,
        u.billingPeriodId,
        // 原因不寫在明細：明細會印在給家長的繳費通知單上，原因只進操作紀錄（keep_note，#3477 二讀）
        `${prefix}${enrollment.class_name} ${period}`,
        u.billedSessions,
        u.suspendedSessionIds.length > 0 ? u.suspendedSessionIds : null,
      ],
    );
    opened.push({
      id: inv[0]!.id,
      invoiceNo: inv[0]!.invoice_no,
      periodMonth: u.periodMonth,
      billingPeriodId: u.billingPeriodId,
      amount,
    });
  }
  return opened;
}

/** 取消訂餐；已經開進帳單的從餐費明細扣掉（餐費明細＝蓋了章的餐加總，跟訂餐表對得起來） */
export async function cancelMeals(
  db: PoolClient,
  input: Pick<SettleInput, 'orgId' | 'cancelMeals'>,
  studentId: string,
): Promise<number> {
  if (input.cancelMeals.length === 0) return 0;
  const { rows } = await db.query<{ invoice_item_id: string | null; price: number }>(
    `with old as (
       select id, invoice_item_id, unit_price from public.meal_records
        where org_id = $1::uuid and student_id = $2::uuid and meal_date = any($3::date[]) for update),
     done as (
       update public.meal_records m set ordered = false, invoice_item_id = null
         from old where m.id = old.id returning m.id)
     select old.invoice_item_id, old.unit_price::int as price from old join done on done.id = old.id`,
    [input.orgId, studentId, input.cancelMeals],
  );
  const byItem = new Map<string, number>();
  for (const row of rows) {
    if (row.invoice_item_id) {
      byItem.set(row.invoice_item_id, (byItem.get(row.invoice_item_id) ?? 0) + row.price);
    }
  }
  for (const [item, price] of byItem) {
    await db.query('update public.invoice_items set amount = amount - $2 where id = $1', [
      item,
      price,
    ]);
  }
  return rows.length;
}
