/**
 * 開好帳以後班延期（#3529，擁有者 2026-12-27 選甲）：學費明細直接改成新開課那期，不作廢重開、不再另收。
 *
 * 名單在讀的時候現算（班的開課日 `classDays().opensOn` 比明細那期還晚），不攔改開始日、改課表、取消課的各個入口。
 * 還沒處理的人，整批開帳先不開他新那期（`billing-runs.ts`）。規則全文：kb/wiki/rules/billing-rules.md「班延期」。
 */
import type { Pool, PoolClient } from 'pg';
import {
  CLASS_END_COLUMNS_SQL,
  classEndOf,
  OTHER_ENROLLMENTS_SQL,
  otherEnrollmentsOf,
  type ClassEndRow,
  type EnrollmentRangeRow,
} from './session-roster';

import type { CampusScope } from './campus-scope';
import { classDays } from './class-days';
import type { Queryable } from './identity-sql';
import {
  billableCounts,
  billableSessions,
  billedSessionsOf,
  billedTotalOf,
} from './period-sessions';
import { withTx } from './pg-tx';
import { notOpenYet, type ClassDays } from './proration';

/** 不能按確認的原因；畫面要寫下一步，見 `period-move-dialog` */
export type MoveBlock =
  /** 新那期還沒建 */
  | 'NO_BILLING_PERIOD'
  /** 新那期已經有這班的學費，或同一個人有另一筆也要改到那期 */
  | 'TARGET_BILLED'
  /** 現在的計費方式跟這筆不同（排定之後才改的，報名上也已經是新的）；改回原本的就能改期 */
  | 'BILLING_CHANGED'
  /** 開課以前就退班或報名結束：不用改，錢走退班結算，所以不算進提示的人數 */
  | 'LEAVES_BEFORE_OPENING';

export interface PeriodRef {
  readonly label: string;
  readonly billingPeriodId: string | null;
  readonly periodMonth: string | null;
}

export interface PeriodMove {
  readonly itemId: string;
  readonly invoiceId: string;
  readonly invoiceNo: string | null;
  readonly enrollmentId: string;
  readonly studentName: string;
  readonly classId: string;
  readonly className: string;
  readonly amount: number;
  /** 帳單有沒有收過錢 */
  readonly paid: boolean;
  readonly from: PeriodRef;
  /** 新那期；還沒建＝null */
  readonly to: PeriodRef | null;
  /** 班的開課日 */
  readonly opensOn: string;
  /** 這位從哪天開始收（開課日與報名起算日取晚的）：新那期要包含這天 */
  readonly startsOn: string;
  readonly dueDate: string | null;
  /** 還沒繳清才有：只有這班的單延到開課日，混別班或餐費的照原本 */
  readonly suggestedDueDate: string | null;
  /** 同一張單上別班的班名、「餐費」等：改期限會一起動 */
  readonly sharedWith: readonly string[];
  /** 這班在這張單上已經少收多少（不收、停課退費）：預設不勾，由財務決定 */
  readonly waivedAmount: number;
  /** 中途加入、只收部分的（只標示、不加錢） */
  readonly partial: { readonly amount: number; readonly fullAmount: number } | null;
  readonly blocked: MoveBlock | null;
  /** `TARGET_BILLED` 時佔住新那期的那張 */
  readonly otherInvoice: {
    readonly id: string;
    readonly invoiceNo: string | null;
    readonly paid: boolean;
  } | null;
}

interface Row {
  id: string;
  invoice_id: string;
  invoice_no: string | null;
  due_date: string | null;
  enrollment_id: string;
  student_name: string;
  class_id: string;
  class_name: string;
  amount: number;
  billing_period_id: string | null;
  period_month: string | null;
  cur_label: string;
  cur_start: string;
  cur_end: string;
  first_start: string | null;
  billing_mode: string | null;
  billable_from: string;
  leaves_on: string | null;
  full_amount: number | null;
  outstanding: number;
  net_paid: number;
  waived: number;
  shared_with: string[];
  target_id: string | null;
  target_name: string | null;
  other_id: string | null;
  other_no: string | null;
  other_paid: boolean | null;
}

const monthLabel = (month: string) => `${Number(month.slice(5, 7))} 月`;
const latest = (...days: Array<string | null>) =>
  days
    .filter((d): d is string => d !== null)
    .sort()
    .at(-1)!;

/**
 * 要改期的學費。沒作廢、報名還在籍／停權／待繳費，而且：開課日晚於明細那期，或改過期、開課日早於現在掛的那期。
 * 目標跟現在同一期的不列（報名起算日就在這期）；這班的錢全退掉的不列。
 */
export async function periodMoves(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly classIds: readonly string[];
    readonly scope: CampusScope;
    readonly today: string;
  },
): Promise<PeriodMove[]> {
  const { orgId } = input;
  const days = await classDays(db, { orgId, classIds: input.classIds });
  const opening = [...days].flatMap(([id, d]) => (d.opensOn ? [[id, d.opensOn] as const] : []));
  if (opening.length === 0) return [];
  const { rows } = await db.query(
    `with item as (
       select ii.id, ii.invoice_id, ii.enrollment_id, ii.amount, ii.billing_period_id, ii.period_month,
              e.class_id, e.student_id, e.billing_mode, e.billable_from, e.agreed_amount,
              ft.amount as list_amount, coalesce(ft.calendar_id, bp.calendar_id) as calendar_id,
              c.name as class_name, bp.name as period_name, o.opens_on,
              greatest(o.opens_on, e.billable_from) as starts_on,
              coalesce(ii.period_month, bp.start_date) as cur_start,
              coalesce((ii.period_month + interval '1 month - 1 day')::date, bp.end_date) as cur_end,
              coalesce(ii.original_period_month, first.start_date, ii.period_month, bp.start_date) as first_start,
              least(e.effective_to, (select w.last_day from public.enrollment_withdrawal_plans w
                                      where w.enrollment_id = e.id and w.ended_at is null)) as leaves_on,
              ii.original_period_label is not null as moved
         from unnest($2::uuid[], $3::date[]) as o(class_id, opens_on)
         join public.classes c on c.id = o.class_id and c.org_id = $1::uuid
         join public.enrollments e on e.class_id = c.id and e.org_id = c.org_id
          and e.status in ('active', 'suspended', 'pending_payment')
         join public.invoice_items ii on ii.enrollment_id = e.id and ii.type = 'tuition'
         left join public.billing_periods bp on bp.id = ii.billing_period_id
         left join public.billing_periods first on first.id = ii.original_billing_period_id
         left join public.fee_templates ft on ft.id = e.fee_template_id
        where ($4::uuid[] is null or c.campus_id = any($4::uuid[]))
          and coalesce(ii.period_month, bp.start_date) is not null)
     select item.id, item.invoice_id, i.invoice_no, i.due_date::text as due_date, item.enrollment_id,
            st.name as student_name, item.class_id, item.class_name, item.amount::int as amount,
            item.billing_period_id, item.period_month::text as period_month,
            item.period_name as cur_label, item.cur_start::text as cur_start, item.cur_end::text as cur_end,
            item.first_start::text as first_start, item.billing_mode::text as billing_mode,
            item.billable_from::text as billable_from,
            item.leaves_on::text as leaves_on,
            coalesce(item.agreed_amount, item.list_amount)::int as full_amount,
            (money.total - money.paid)::int as outstanding, money.paid::int as net_paid,
            money.waived::int as waived, money.shared_with,
            target.id as target_id, target.name as target_name,
            other.id as other_id, other.invoice_no as other_no, other.paid as other_paid
       from item
       join public.invoices i on i.id = item.invoice_id and i.org_id = $1::uuid and i.voided_at is null
       join public.students st on st.id = item.student_id
       cross join lateral (
         select (select coalesce(sum(x.amount), 0) from public.invoice_items x where x.invoice_id = i.id) as total,
                (select coalesce(sum(case when p.kind = 'refund' then -p.amount else p.amount end), 0)
                   from public.payment_records p where p.invoice_id = i.id) as paid,
                (select coalesce(-sum(x.amount), 0) from public.invoice_items x
                  where x.invoice_id = i.id and x.enrollment_id = item.enrollment_id
                    and x.waiver_role is not null) as waived,
                (select coalesce(array_agg(distinct coalesce(oc.name,
                          case x.type when 'meal' then '餐費' when 'trial' then '試聽' else '其他' end)), '{}')
                   from public.invoice_items x
                   left join public.enrollments oe on oe.id = x.enrollment_id
                   left join public.classes oc on oc.id = oe.class_id
                  where x.invoice_id = i.id and x.type <> 'adjustment'
                    and x.enrollment_id is distinct from item.enrollment_id) as shared_with) money
       left join public.billing_periods target
         on item.period_month is null and target.org_id = $1::uuid and target.calendar_id = item.calendar_id
        and item.starts_on between target.start_date and target.end_date
       left join lateral (
         select oi.id, oi.invoice_no,
                (select coalesce(sum(case when p.kind = 'refund' then -p.amount else p.amount end), 0)
                   from public.payment_records p where p.invoice_id = oi.id) > 0 as paid
           from public.invoice_items x
           join public.invoices oi on oi.id = x.invoice_id and oi.voided_at is null
          where x.enrollment_id = item.enrollment_id and x.type = 'tuition' and x.id <> item.id
            and (x.billing_period_id = target.id
                 or (item.period_month is not null
                     and x.period_month = date_trunc('month', item.starts_on)::date))
          limit 1) other on true
      where (item.opens_on > item.cur_end or (item.moved and item.opens_on < item.cur_start))
        and item.starts_on not between item.cur_start and item.cur_end
        and not (money.waived > 0 and item.amount <= money.waived)
      order by item.class_name, st.name, item.enrollment_id, (money.paid > 0) desc, item.cur_start, item.id`,
    [orgId, opening.map(([id]) => id), opening.map(([, d]) => d), input.scope],
  );

  // 同一筆報名一期只能落一筆：排在前面的（收過錢的、較早的）先佔
  const taken = new Map<string, { id: string; invoiceNo: string | null; paid: boolean }>();
  return (rows as Row[]).map((r) => {
    const opensOn = days.get(r.class_id)!.opensOn!;
    const startsOn = latest(opensOn, r.billable_from);
    const monthly = r.period_month !== null;
    const month = `${startsOn.slice(0, 7)}-01`;
    const to: PeriodRef | null = monthly
      ? { label: monthLabel(month), billingPeriodId: null, periodMonth: month }
      : r.target_id
        ? { label: r.target_name!, billingPeriodId: r.target_id, periodMonth: null }
        : null;
    const key = `${r.enrollment_id}|${to?.billingPeriodId ?? to?.periodMonth}`;
    const other = r.other_id
      ? { id: r.other_id, invoiceNo: r.other_no, paid: r.other_paid! }
      : ((to && taken.get(key)) ?? null);
    const blocked: MoveBlock | null =
      r.leaves_on !== null && r.leaves_on < startsOn
        ? 'LEAVES_BEFORE_OPENING'
        : r.billing_mode !== (monthly ? 'monthly' : 'period')
          ? 'BILLING_CHANGED'
          : to === null
            ? 'NO_BILLING_PERIOD'
            : other
              ? 'TARGET_BILLED'
              : null;
    if (!blocked) {
      taken.set(key, { id: r.invoice_id, invoiceNo: r.invoice_no, paid: r.net_paid > 0 });
    }
    const joinedMidway = r.first_start !== null && r.billable_from > r.first_start;
    return {
      itemId: r.id,
      invoiceId: r.invoice_id,
      invoiceNo: r.invoice_no,
      enrollmentId: r.enrollment_id,
      studentName: r.student_name,
      classId: r.class_id,
      className: r.class_name,
      amount: r.amount,
      paid: r.net_paid > 0,
      from: {
        label: monthly ? monthLabel(r.period_month!) : r.cur_label,
        billingPeriodId: r.billing_period_id,
        periodMonth: r.period_month,
      },
      to,
      opensOn,
      startsOn,
      dueDate: r.due_date,
      suggestedDueDate:
        r.outstanding <= 0
          ? null
          : r.shared_with.length > 0
            ? r.due_date
            : latest(opensOn, input.today, r.due_date),
      sharedWith: r.shared_with,
      waivedAmount: r.waived,
      partial:
        joinedMidway && r.amount > 0 && r.full_amount !== null && r.amount < r.full_amount
          ? { amount: r.amount, fullAmount: r.full_amount }
          : null,
      blocked,
      otherInvoice: blocked === 'TARGET_BILLED' ? other : null,
    };
  });
}

export interface MoveRequest {
  readonly itemId: string;
  /** 畫面上看到的新那期；跟現在算的不同就不改 */
  readonly billingPeriodId: string | null;
  readonly periodMonth: string | null;
  /** 還沒繳清的帳單期限；沒給＝不動 */
  readonly dueDate?: string | null;
}

/** 名單在看過之後變了：整批不改 */
export class PeriodMovesChanged extends Error {}

/**
 * 確認改期：一個交易，先鎖帳單再鎖報名（同 `billStudent` 鎖報名，兩邊不會同時開同一期），重算一次名單，
 * 有一筆對不上就整批不改。金額、付款、`priced_at` 不動（退班靠它判斷開帳當時的班結束日）；堂數照新那期重數。
 */
export async function confirmPeriodMoves(
  pool: Pool,
  input: {
    readonly orgId: string;
    readonly userId: string;
    readonly userName: string | null;
    readonly scope: CampusScope;
    readonly today: string;
    readonly items: readonly MoveRequest[];
  },
): Promise<number> {
  return withTx(pool, async (db) => {
    const ids = input.items.map((i) => i.itemId);
    await db.query(
      `select i.id from public.invoices i
        where i.org_id = $1::uuid
          and i.id in (select ii.invoice_id from public.invoice_items ii where ii.id = any($2::uuid[]))
        order by i.id for update`,
      [input.orgId, ids],
    );
    const { rows: locked } = await db.query<{ class_id: string }>(
      `select e.class_id from public.enrollments e
        where e.org_id = $1::uuid
          and e.id in (select ii.enrollment_id from public.invoice_items ii where ii.id = any($2::uuid[]))
        order by e.id for update`,
      [input.orgId, ids],
    );
    const classIds = [...new Set(locked.map((r) => r.class_id))];
    const now = new Map(
      (await periodMoves(db, { ...input, classIds })).map((m) => [m.itemId, m] as const),
    );
    const moves = input.items.map((item) => {
      const m = now.get(item.itemId);
      if (
        !m?.to ||
        m.blocked ||
        m.to.billingPeriodId !== item.billingPeriodId ||
        m.to.periodMonth !== item.periodMonth
      ) {
        throw new PeriodMovesChanged();
      }
      return { ...m, to: m.to, newDueDate: item.dueDate };
    });
    const days = await classDays(db, { orgId: input.orgId, classIds });
    for (const move of moves) await writeMove(db, input, move, days.get(move.classId)!);
    return moves.length;
  });
}

async function writeMove(
  db: PoolClient,
  input: { readonly orgId: string; readonly userId: string; readonly userName: string | null },
  move: PeriodMove & { readonly to: PeriodRef; readonly newDueDate?: string | null },
  cls: ClassDays,
): Promise<void> {
  // 原本那期只記第一次的；改回原本那期就整組清空。堂數與總堂數照新那期一起重數（#3481）
  const counts = await sessionsInTarget(db, input.orgId, move, cls);
  await db.query(
    `update public.invoice_items ii
        set billing_period_id = $2::uuid, period_month = $3::date, billed_sessions = $4,
            billed_total_sessions = $7,
            original_billing_period_id = case when x.back then null else x.period_id end,
            original_period_month = case when x.back then null else x.month end,
            original_period_label = case when x.back then null else coalesce(ii.original_period_label, $5) end,
            moved_opens_on = case when x.back then null else $6::date end
       from (select id, coalesce(original_billing_period_id, billing_period_id) as period_id,
                    coalesce(original_period_month, period_month) as month,
                    coalesce(original_billing_period_id = $2::uuid, original_period_month = $3::date, false) as back
               from public.invoice_items where id = $1::uuid) x
      where ii.id = x.id`,
    [
      move.itemId,
      move.to.billingPeriodId,
      move.to.periodMonth,
      billedSessionsOf(counts),
      move.from.label,
      move.opensOn,
      billedTotalOf(counts),
    ],
  );
  const newDueDate =
    move.suggestedDueDate !== null && move.newDueDate && move.newDueDate !== move.dueDate
      ? move.newDueDate
      : null;
  if (newDueDate) {
    await db.query('update public.invoices set due_date = $2::date where id = $1::uuid', [
      move.invoiceId,
      newDueDate,
    ]);
  }
  // 誰、何時改的只有這裡記，所以寫在同一個交易，不走寫失敗只印警告的 logAudit
  await db.query(
    `insert into public.audit_logs
       (org_id, user_id, user_name, resource_type, resource_id, resource_name, action, details)
     values ($1::uuid, $2, $3, 'invoice', $4, $5, 'move_period', $6::jsonb)`,
    [
      input.orgId,
      input.userId,
      input.userName,
      move.invoiceId,
      `${move.studentName} / ${move.className}`,
      JSON.stringify({
        invoice_item_id: move.itemId,
        from: move.from.label,
        to: move.to.label,
        opens_on: move.opensOn,
        ...(newDueDate ? { due_date_from: move.dueDate, due_date_to: newDueDate } : {}),
      }),
    ],
  );
}

/** 新那期他要上幾堂、整班幾堂（同開帳寫的 `billed_sessions`／`billed_total_sessions`） */
async function sessionsInTarget(
  db: PoolClient,
  orgId: string,
  move: PeriodMove & { readonly to: PeriodRef },
  cls: ClassDays,
): Promise<ReturnType<typeof billableCounts>> {
  const { rows } = await db.query<
    ClassEndRow & {
      start: string;
      end: string;
      last_day_until: string | null;
      created_at: Date;
      student_id: string;
      others: EnrollmentRangeRow[];
    }
  >(
    `select coalesce($2::date, bp.start_date)::text as start,
            coalesce(($2::date + interval '1 month - 1 day')::date, bp.end_date)::text as end,
            e.effective_to::text as effective_to, e.last_day_until::text as last_day_until, e.created_at,
            e.student_id, e.status::text as status, ${CLASS_END_COLUMNS_SQL},
            ${OTHER_ENROLLMENTS_SQL} as others
       from public.enrollments e left join public.billing_periods bp on bp.id = $3::uuid
      where e.id = $1::uuid`,
    [move.enrollmentId, move.to.periodMonth, move.to.billingPeriodId],
  );
  const e = rows[0]!;
  const range = { start: e.start, end: e.end };
  const sessions = await billableSessions(db, { orgId, classIds: [move.classId], period: range });
  return billableCounts(
    sessions.get(move.classId),
    {
      studentId: e.student_id,
      effectiveFrom: move.startsOn,
      effectiveTo: e.effective_to,
      lastDayUntil: e.last_day_until,
      createdAt: e.created_at.toISOString(),
      classEndDate: cls.end,
      classEnd: classEndOf(e),
      others: otherEnrollmentsOf(e.others),
    },
    range,
  );
}

/** 明細是哪一期開出來的（PostgREST `or`）：改過期的看原本那期，新那期才不會被當成開過（#3529） */
export const openedInPeriod = (periodId: string) =>
  `original_billing_period_id.eq.${periodId},and(original_billing_period_id.is.null,billing_period_id.eq.${periodId})`;

/** 整批開帳會挑的報名（同 `billing-runs.ts`）：在籍，或跟著班結束、原本在籍的（#3476；有沒有上到這期另看日期） */
export const BILLABLE_SQL = `(e.status = 'active' OR (e.status = 'withdrawal' AND EXISTS (
           SELECT 1 FROM enrollment_end_snapshots x WHERE x.enrollment_id = e.id AND x.status = 'active')))`;

/**
 * 這期開帳時不會再開的期繳報名（跟待開人數同一群人，`BILLABLE_SQL`），回各自的分校（一位一筆）：已經有這期學費的（含改期過來的）、
 * 班在這期還沒開課的、按堂折算這期一堂都不用付的（月底才報名，第一張開在下一期，#3531；免收生照開 0 元，不扣）、
 * 方案 0 元又沒談定金額的（`billing-run.ts` 跳過，不開 0 元單，#3613）。「還沒開單」提醒從待開人數扣掉，不然全班改期之後提醒關不掉（反方席 12-27）。
 */
export async function settledForPeriod(
  db: Queryable,
  orgId: string,
  period: { id: string; calendarId: string; start: string; end: string },
): Promise<string[]> {
  const { rows } = await db.query(
    `select e.class_id, e.student_id, c.campus_id, o.proration_basis = 'sessions' as by_session,
            e.agreed_amount is not distinct from 0 as free,
            e.agreed_amount is null and coalesce(ft.amount, 0) <= 0 as no_price, e.billable_from::text as billable_from,
            e.effective_to::text as effective_to, e.last_day_until::text as last_day_until,
            e.created_at, c.end_date::text as class_end, e.status::text as status, ${CLASS_END_COLUMNS_SQL},
            ${OTHER_ENROLLMENTS_SQL} as others,
            exists (select 1 from public.invoice_items ii
                      join public.invoices i on i.id = ii.invoice_id and i.voided_at is null
                     where ii.enrollment_id = e.id and ii.type = 'tuition'
                       and ii.billing_period_id = $2::uuid) as billed
       from public.enrollments e
       join public.organizations o on o.id = e.org_id
       join public.classes c on c.id = e.class_id
       join public.fee_templates ft on ft.id = e.fee_template_id and ft.calendar_id = $3::uuid
      where e.org_id = $1::uuid and ${BILLABLE_SQL} and e.billing_mode = 'period'
        and e.billable_from <= $5::date and (e.effective_to is null or e.effective_to >= $4::date)`,
    [orgId, period.id, period.calendarId, period.start, period.end],
  );
  const all = rows as Array<
    ClassEndRow & {
      class_id: string;
      student_id: string;
      campus_id: string;
      by_session: boolean;
      free: boolean;
      no_price: boolean;
      billable_from: string;
      last_day_until: string | null;
      created_at: Date;
      class_end: string | null;
      billed: boolean;
      others: EnrollmentRangeRow[];
    }
  >;
  const days = await classDays(db, { orgId, classIds: [...new Set(all.map((r) => r.class_id))] });
  const settled = (r: (typeof all)[number]) =>
    r.billed || r.no_price || notOpenYet(days.get(r.class_id) ?? null, period);
  const open = all.filter((r) => r.by_session && !r.free && !settled(r));
  const sessions = await billableSessions(db, {
    orgId,
    classIds: [...new Set(open.map((r) => r.class_id))],
    period,
  });
  const noneToPay = new Set(
    open.filter((r) => {
      const counts = billableCounts(
        sessions.get(r.class_id),
        {
          studentId: r.student_id,
          effectiveFrom: r.billable_from,
          effectiveTo: r.effective_to,
          lastDayUntil: r.last_day_until,
          createdAt: r.created_at.toISOString(),
          classEndDate: r.class_end,
          classEnd: classEndOf(r),
          others: otherEnrollmentsOf(r.others),
        },
        period,
      );
      return counts.total > 0 && counts.payable === 0;
    }),
  );
  return all.filter((r) => settled(r) || noneToPay.has(r)).map((r) => r.campus_id);
}
