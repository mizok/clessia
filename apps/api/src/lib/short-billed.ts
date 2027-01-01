import { planTuitionItems } from './billing-run';
import { monthRunNote, PERIOD_RUN_NOTE_LIKE } from './billing-run-note';
import { laterRecharges, lessonLogs, stoppedUnmadeAt, wasStoppedAt } from './cancelled-unmade';
import { classDays, classesAwaitingSchedule } from './class-days';
import type { Queryable } from './identity-sql';
import { periodMoves } from './period-moves';
import {
  billableCounts,
  billableSessions,
  countableRows,
  forStudent,
  payableSessions,
  type BillableSessions,
} from './period-sessions';
import { monthRange, type DateRange, type ProrationBasis } from './proration';
import { countSuspended } from './suspension-misses';
import { addDaysToDateString } from './taipei-date';
import { readEnrollment } from './withdraw-settlement';

/**
 * 預定退班期間開的學費只算到那天；之後取消預定、或日子往後改，就少收了（#3755）。
 *
 * 兩種：帳單只算到一半；那期整批開過了、當時他要離開所以沒開到。金額跟整批開帳同一支（`planTuitionItems`），
 * 舊、新結束日各算一次，新的比較多、帳單又比新的少才算。只提醒，不動帳單。
 *
 * **不能叫財務收兩次**：從開帳那刻起看結束日最晚到過哪天，只算比那天更晚的。中間曾經沒有預定＝已經到底，
 * 那次就提醒過了。收班關掉的預定不算：那時他的結束日是班結束日，沒有到底。
 * 班收著時開的帳單也看，從班結束的隔天講起。
 */
export interface ShortBill {
  /** 月繳「1 月」、期繳是期名 */
  readonly periodLabel: string;
  /** 月繳是 `yyyy-MM`，期繳是那一期的 id */
  readonly periodKey: string;
  readonly monthly: boolean;
  /** 帳單只算到哪天；整期沒開到是 null */
  readonly billedTo: string | null;
  /** 開帳那刻預定上到哪天 */
  readonly plannedTo: string;
  /** 之前提醒過（或開帳算過）到哪天，這次講它的隔天起 */
  readonly toldTo: string;
  /** 這次講到哪天；null＝之後都是 */
  readonly until: string | null;
  readonly campusId: string;
  readonly classId: string;
  readonly studentName: string;
  readonly invoiceIds: readonly string[];
  /** 開帳以後另外收過錢 */
  readonly recharged: boolean;
  /** 現在停權中：先不催，等他回來 */
  readonly suspended: boolean;
  /** 機構有好幾間分校才有：「開帳」一次只開一間，要寫出是哪間 */
  readonly campusName: string | null;
  /** 按天、數不出堂數的是 null */
  readonly lessons: Lessons | null;
}

/** 按堂：這次要講的是哪幾堂 */
interface Lessons {
  /** 講過那天以前、還沒講的那幾堂，要寫出日期 */
  readonly apart: readonly string[];
  /** 其中之前的通知寫過不用算、現在要算的 */
  readonly corrected: readonly string[];
  /** 講過那天以後還有課要講 */
  readonly more: boolean;
  /** 要寫出來的停課、沒有他的補課的堂 */
  readonly stopped: readonly string[];
  /** 要講的全都停課 */
  readonly allStopped: boolean;
  /** false＝往後改、仍然提早走：停課的本來就不收 */
  readonly owed: boolean;
}

interface Period {
  readonly key: string;
  readonly label: string;
  readonly range: DateRange;
}

interface Plan {
  readonly last_day: string;
  readonly prior: string | null;
  readonly from: string;
  readonly to: string | null;
  /** 同 `from`，寫法跟停課紀錄一樣（`::text`），要跟它比的用這個 */
  readonly at: string;
  /** 因為收班才關掉的 */
  readonly by_class_end: boolean;
}

interface Head {
  readonly student_name: string;
  readonly campus_id: string;
  /** 只有一間分校是 null */
  readonly campus_name: string | null;
  readonly calendar_id: string | null;
  readonly amount: number;
  readonly basis: ProrationBasis;
}

interface Item {
  readonly id: string;
  readonly invoice_id: string;
  readonly amount: number;
  readonly campus_id: string;
  readonly voided: boolean;
  readonly billed_at: string;
  /** 同 `billed_at`，寫法跟停課紀錄一樣（`::text`） */
  readonly billed_text: string;
  /** 開帳那刻班已經收到哪天；沒有收班是 null */
  readonly run_end: string | null;
  readonly period_month: string | null;
  readonly billing_period_id: string | null;
  readonly period_name: string | null;
  readonly period_start: string | null;
  readonly period_end: string | null;
}

const monthPeriod = (month: string): Period => ({
  key: month.slice(0, 7),
  label: `${Number(month.slice(5, 7))} 月`,
  range: monthRange(month),
});
const periodOf = (
  r: Omit<
    Item,
    'id' | 'billed_text' | 'invoice_id' | 'amount' | 'campus_id' | 'voided' | 'run_end'
  >,
): Period =>
  r.period_month
    ? monthPeriod(r.period_month)
    : {
        key: r.billing_period_id!,
        label: r.period_name!,
        range: { start: r.period_start!, end: r.period_end! },
      };

/** 開帳只算到 `from`；之後每次往後改的日子與時間（`steps`，由舊到新） */
interface Moved {
  readonly from: string;
  readonly steps: ReadonlyArray<{ readonly to: string; readonly at: string }>;
}

/** 跟哪一刻開的帳單比、停課沒補的堂怎麼算 */
interface Billed {
  readonly at: string;
  readonly cancelled: 'waive' | 'charge';
}

/** 時間由 SQL 給同一種 ISO 字串（UTC、到微秒），才能直接比大小 */
const iso = (column: string) =>
  `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** 這筆報名的預定歷史、學費，與「上到某天的話那期要收多少」 */
async function load(db: Queryable, orgId: string, enrollmentId: string) {
  const enrollment = await readEnrollment(db, orgId, enrollmentId);
  if (!enrollment || !['monthly', 'period'].includes(enrollment.billing_mode ?? '')) return null;
  const { rows: planRows } = await db.query(
    `select w.last_day::text as last_day, w.prior_effective_to::text as prior,
            ${iso('w.created_at')} as "from", w.created_at::text as at, ${iso('w.ended_at')} as "to",
            exists (select 1 from public.class_end_runs r
                     where r.org_id = w.org_id and r.class_id = $3::uuid and r.created_at = w.ended_at)
              as by_class_end
       from public.enrollment_withdrawal_plans w
      where w.org_id = $1::uuid and w.enrollment_id = $2::uuid order by w.created_at, w.id`,
    [orgId, enrollmentId, enrollment.class_id],
  );
  const plans = planRows as Plan[];
  if (plans.length === 0) return null;
  const { rows: headRows } = await db.query(
    `select s.name as student_name, c.campus_id, ft.calendar_id,
            (select p.name from public.campuses p where p.id = c.campus_id
               and exists (select 1 from public.campuses x
                            where x.org_id = e.org_id and x.id <> c.campus_id and x.is_active)) as campus_name,
            coalesce(e.agreed_amount, ft.amount, 0)::float8 as amount,
            case when o.proration_basis::text = 'days' then 'days' else 'sessions' end as basis
       from public.enrollments e
       join public.students s on s.id = e.student_id
       join public.classes c on c.id = e.class_id
       join public.organizations o on o.id = e.org_id
       left join public.fee_templates ft on ft.id = e.fee_template_id
      where e.org_id = $1::uuid and e.id = $2::uuid`,
    [orgId, enrollmentId],
  );
  const head = headRows[0] as Head;
  const monthly = enrollment.billing_mode === 'monthly';
  const { rows: itemRows } = await db.query(
    `select ii.id, ii.invoice_id, ii.amount::float8 as amount, i.campus_id, i.voided_at is not null as voided,
            -- 作廢重開的照第一張開帳的時間（#3501）
            ${iso('coalesce(ii.priced_at, i.created_at)')} as billed_at,
            coalesce(ii.priced_at, i.created_at)::text as billed_text,
            ii.period_month::text as period_month, ii.billing_period_id, bp.name as period_name,
            bp.start_date::text as period_start, bp.end_date::text as period_end,
            -- 同 readInvoiceItems 的 billed_run_end
            (select min(r.end_date)::text from public.class_end_runs r
              where r.org_id = $1::uuid and r.class_id = $4::uuid and r.created_at >= $5::timestamptz
                and r.created_at <= coalesce(ii.priced_at, i.created_at)
                and (r.reopened_at is null or r.reopened_at > coalesce(ii.priced_at, i.created_at))) as run_end
       from public.invoice_items ii
       join public.invoices i on i.id = ii.invoice_id
       left join public.billing_periods bp on bp.id = ii.billing_period_id
      where i.org_id = $1::uuid and ii.enrollment_id = $2::uuid and ii.type = 'tuition'
        and ii.waiver_role is null
        and case when $3::boolean then ii.period_month is not null else ii.billing_period_id is not null end
      order by coalesce(ii.period_month, bp.start_date), ii.id`,
    [orgId, enrollmentId, monthly, enrollment.class_id, enrollment.created_at],
  );

  const classId = enrollment.class_id;
  const days = (await classDays(db, { orgId, classIds: [classId] })).get(classId) ?? null;
  const lessons = new Map<string, Promise<BillableSessions | undefined>>();
  const lessonsOf = ({ key, range }: Period) => {
    if (!lessons.has(key)) {
      lessons.set(
        key,
        billableSessions(db, { orgId, classIds: [classId], period: range }).then((m) =>
          m.get(classId),
        ),
      );
    }
    return lessons.get(key)!;
  };
  const termsUntil = (to: string | null, billed?: Billed) => ({
    studentId: enrollment.student_id,
    effectiveFrom: enrollment.billable_from,
    effectiveTo: to,
    lastDayUntil: null,
    createdAt: new Date(enrollment.created_at).toISOString(),
    classEndDate: enrollment.class_end,
    classEnd: null,
    others: enrollment.others,
    ...(billed && { billedAt: billed.at }),
  });
  /** 新的日子仍早於期末、也早於班結束日＝還是提早走，停課沒補的不收；其餘跟整期上完的一樣照收 */
  const cancelledRule = (newEnd: string | null, { range }: Period): Billed['cancelled'] =>
    newEnd !== null &&
    newEnd < range.end &&
    (enrollment.class_end === null || newEnd < enrollment.class_end)
      ? 'waive'
      : 'charge';
  /**
   * 按堂：改成上到 `newEnd`，要講哪幾堂。一堂一堂看：現在要收、又沒講過的才講。回 null＝按天、數不出堂數。
   *
   * 每次往後改，新日子以前的堂都講過了；只有當時停著、沒有他的補課，而且改了還是提早走的不算
   * （那時不用收，沒發通知、或通知寫「不用算進去」）。
   * ponytail: 補課名單與調課只看現在，改日期以後才動過的可能多講或少講一次；改日期那次停權中的，
   * 那則沒寫「不用算進去」，之後仍會多一句更正
   */
  const toTell = async (
    period: Period,
    moved: Moved,
    newEnd: string | null,
    item: Item,
  ): Promise<{
    readonly toldTo: string;
    readonly lessons: Lessons | null;
    readonly any: boolean;
  } | null> => {
    const rows = countableRows(await lessonsOf(period));
    if (head.basis !== 'sessions' || rows.length === 0) return null;
    const student = enrollment.student_id;
    const billed: Billed = { at: item.billed_at, cancelled: 'charge' };
    const logs = await lessonLogs(
      db,
      orgId,
      rows.flatMap((s) => s.sessionId ?? []),
    );
    const until = (to: string | null) =>
      payableSessions(rows, termsUntil(to, billed), period.range, {
        cancelledBeforeLastDay: 'charge',
      });
    const logOf = (i: number) => logs.get(rows[i]!.sessionId ?? '');
    // 開帳以後才停、補課排到後面的，帳單收過了；開帳時就停著的沒收過
    const told = until(moved.from).map((s, i) => {
      const paid = s.state === 'made_up' && s.originalDate <= moved.from;
      return s.payable || (paid && !wasStoppedAt(logOf(i)!, item.billed_text));
    });
    const corrected = rows.map(() => false);
    let toldTo = moved.from;
    // #3758 第 3 種做好後，恢復上課或排補課當下就會通知：這裡要改成「改日期以後、還預定離開的期間恢復過、
    // 或排過他的補課，就算講過」。契約 short-billed-3755 標了 #3758 的幾則一起改，不然會講兩次
    for (const step of moved.steps) {
      const early = cancelledRule(step.to, period) === 'waive';
      const fresh = until(step.to).flatMap((s, i) => (s.payable && !told[i] ? [i] : []));
      const skipped = fresh.filter((i) => {
        const log = early && logOf(i);
        return !!log && stoppedUnmadeAt(log, student, step.at);
      });
      for (const i of fresh) told[i] = !skipped.includes(i);
      // 有一堂要收才有發那則
      if (fresh.length === skipped.length) continue;
      if (step.to > toldTo) toldTo = step.to;
      // 那則只寫帳單算到那天以後的；更早的（補課排到後面才算進來）沒提過
      for (const i of skipped) corrected[i] = rows[i]!.originalDate > moved.from;
    }
    const isStopped = rows.map(
      (s) => s.sessionId !== null && forStudent(s, student).state === 'cancelled',
    );
    const owed = cancelledRule(newEnd, period) === 'charge';
    const fresh = until(newEnd).flatMap((s, i) => (s.payable && !told[i] ? [i] : []));
    const tell = fresh.filter((i) => owed || !isStopped[i]);
    const days = (list: readonly number[]) => list.map((i) => rows[i]!.originalDate);
    return {
      toldTo,
      any: tell.length > 0,
      lessons: {
        apart: days(tell.filter((i) => rows[i]!.originalDate <= toldTo)),
        corrected: days(tell.filter((i) => corrected[i])),
        more: tell.some((i) => rows[i]!.originalDate > toldTo),
        stopped: days(fresh.filter((i) => isStopped[i] && (owed || !corrected[i]))),
        allStopped: tell.every((i) => isStopped[i]),
        owed,
      },
    };
  };
  /**
   * 上到 `to`（null＝沒有結束日）的話，這期整批開帳會收多少；不用開＝0。
   * 給 `billed`＝跟已經開的那張比，只看差在後面那段：不扣停權沒來的堂（恢復停權時另外處理，#3455），
   * 停課沒補的照 `cancelledRule`，新舊兩邊同一種（不然會把前面停掉的那堂說成後面的課）
   */
  const feeUntil = async (period: Period, to: string | null, billed?: Billed) => {
    const { range } = period;
    const sessions = await lessonsOf(period);
    const from = enrollment.billable_from;
    const terms = termsUntil(to, billed);
    const suspended =
      !billed &&
      (
        await countSuspended(db, orgId, [
          {
            enrollmentId,
            sessions,
            payable: payableSessions(countableRows(sessions), terms, range).filter(
              (s) => s.payable,
            ),
            active: {
              start: from > range.start ? from : range.start,
              end: to && to < range.end ? to : range.end,
            },
          },
        ])
      ).get(enrollmentId);
    const [item] = planTuitionItems(
      [
        {
          enrollmentId,
          studentId: enrollment.student_id,
          campusId: head.campus_id,
          fullAmount: head.amount,
          waivedNote: null,
          effectiveFrom: from,
          effectiveTo: to,
          sessions: billableCounts(
            sessions,
            terms,
            range,
            billed ? { cancelledBeforeLastDay: billed.cancelled } : {},
          ),
          suspended: suspended || undefined,
          classEndDate: enrollment.class_end,
          classDays: days,
        },
      ],
      new Set(),
      range,
      head.basis,
    );
    return item?.amount ?? 0;
  };
  return {
    enrollment,
    head,
    monthly,
    plans,
    items: itemRows as Item[],
    feeUntil,
    cancelledRule,
    toTell,
    /** 那一刻有效的預定 */
    planAt: (at: string) => plans.find((p) => p.from <= at && (p.to === null || p.to > at)),
    /** 那一刻班收著、預定跟著關掉的那筆；之後要有恢復時接回來的才算 */
    pausedPlanAt: (at: string) =>
      plans.find(
        (p, i) => p.by_class_end && p.to! <= at && plans[i + 1] && plans[i + 1]!.from > at,
      ),
    noLesson: async (p: Period) =>
      !((await lessonsOf(p))?.rows ?? []).some(
        (s) => s.sessionId !== null && s.state !== 'cancelled' && s.state !== 'class_ended',
      ),
  };
}

/**
 * 從 `first` 那筆預定起，結束日往後改過幾次。開帳只算到 `from`，之後每次往後改都提醒過。
 * 中間曾經沒有預定、或現在沒有預定＝null（已經到底）
 */
function movedLater(plans: readonly Plan[], first: Plan, from: string): Moved | null {
  const chain = plans.slice(plans.indexOf(first));
  if (chain.at(-1)!.to !== null) return null;
  const steps: Array<{ to: string; at: string }> = [];
  for (const [i, next] of chain.slice(1).entries()) {
    const prev = chain[i]!;
    if (!prev.by_class_end && next.from > prev.to!) return null;
    if (next.last_day > prev.last_day) steps.push({ to: next.last_day, at: next.at });
  }
  return { from, steps };
}
/** 照日期看，講過到哪天 */
const toldUntil = ({ from, steps }: Moved) => [from, ...steps.map((s) => s.to)].sort().at(-1)!;

/**
 * 結束日要改成 `newEnd`（null＝沒有）了，哪幾期的學費少收。**在改預定以前查**：要看現在這筆預定。
 * 沒有進行中的預定（第一次預定）一律沒有。
 */
export async function shortBilled(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly enrollmentId: string;
    readonly newEnd: string | null;
    readonly today: string;
  },
): Promise<ShortBill[]> {
  const { orgId, enrollmentId, newEnd } = input;
  const all = await load(db, orgId, enrollmentId);
  if (!all) return [];
  const { enrollment, head, plans, planAt, pausedPlanAt, feeUntil } = all;
  const items = all.items.filter((i) => !i.voided);
  const recharges = await laterRecharges(db, orgId, [enrollmentId]);
  const base = {
    classId: enrollment.class_id,
    studentName: head.student_name,
    campusName: head.campus_name,
    monthly: all.monthly,
    suspended: enrollment.status === 'suspended',
  };
  const common = (period: Period, plan: Plan, toldTo: string) => {
    const ends = [newEnd, enrollment.class_end].filter((d) => d !== null);
    return {
      ...base,
      periodKey: period.key,
      periodLabel: period.label,
      plannedTo: plan.last_day,
      toldTo,
      until: ends.length > 0 ? [...ends, period.range.end].sort()[0]! : null,
    };
  };
  const current = plans.at(-1)!.last_day;
  const later = (toldTo: string) => newEnd === null || (newEnd > toldTo && newEnd > current);

  const out: ShortBill[] = [];
  for (const item of items) {
    const period = periodOf(item);
    const plan = planAt(item.billed_at) ?? pausedPlanAt(item.billed_at);
    if (!plan) continue;
    // 班收著的時候開的，只算到班結束那天
    const billedTo =
      item.run_end !== null && item.run_end < plan.last_day ? item.run_end : plan.last_day;
    // 預定日等於或晚於期末的，恢復通知講過停著那段（#3743）；早於期末的它不講。
    // #3757 做好後恢復通知也會講到他：下面三元式的 `billedTo` 要改回 `plan.last_day`（從預定日隔天講起），
    // 契約 short-billed-3755「班停著時開帳」標了 #3757 的幾則一起改，不然可能收兩次
    const moved = movedLater(
      plans,
      plan,
      plan.last_day >= period.range.end ? plan.last_day : billedTo,
    );
    if (!moved) continue;
    // 這一關只擋帳單已經改成夠高的金額；停課沒補的收不收由 `toTell` 逐堂看，這裡一律算進去，
    // 不然往後改那次會少發、之後又當成講過
    const billed: Billed = { at: item.billed_at, cancelled: 'charge' };
    const now = await feeUntil(period, newEnd, billed);
    if (item.amount >= now || (newEnd !== null && newEnd <= current)) continue;
    const tell = await all.toTell(period, moved, newEnd, item);
    const toldTo = tell?.toldTo ?? toldUntil(moved);
    if (tell ? !tell.any : !later(toldTo) || now <= (await feeUntil(period, toldTo, billed)))
      continue;
    out.push({
      ...common(period, plan, toldTo),
      billedTo,
      campusId: item.campus_id,
      invoiceIds: [item.invoice_id],
      recharged: recharges.some((r) => r.tuitionInvoiceId === item.invoice_id),
      lessons: tell?.lessons ?? null,
    });
  }

  // 停權中的不會開帳，恢復時會補開（#3455）
  if (enrollment.status !== 'active') return out;
  const missed = (await runsSkipping(db, orgId, head, plans, all.monthly)).filter(
    (r) =>
      !items.some((i) =>
        all.monthly
          ? i.period_month === r.period_month
          : i.billing_period_id === r.billing_period_id,
      ),
  );
  if (missed.length === 0) return out;
  const moves = (
    await periodMoves(db, {
      orgId,
      classIds: [enrollment.class_id],
      scope: null,
      today: input.today,
    })
  ).filter((m) => m.enrollmentId === enrollmentId);
  for (const run of missed) {
    const period = periodOf(run);
    const { range } = period;
    // 等改期的會改成新那期；等排課的再開一次也開不出來，由「學費還沒開」的提醒列（#3469）
    if (moves.some((m) => range.start <= m.startsOn && m.startsOn <= range.end)) continue;
    const plan = planAt(run.billed_at);
    const moved = plan && movedLater(plans, plan, plan.last_day);
    if (!moved) continue;
    const toldTo = toldUntil(moved);
    if (!later(toldTo)) continue;
    // 上次改日期的時候就該開了＝那次提醒過
    if ((await feeUntil(period, newEnd)) <= 0 || (await feeUntil(period, toldTo)) > 0) continue;
    if (
      (await all.noLesson(period)) &&
      (await classesAwaitingSchedule(db, { orgId, classIds: [enrollment.class_id], period: range }))
        .size > 0
    ) {
      continue;
    }
    out.push({
      ...common(period, plan, toldTo),
      billedTo: null,
      campusId: head.campus_id,
      invoiceIds: [],
      recharged: false,
      lessons: null,
    });
  }
  return out;
}

/**
 * 這間分校整批開過、而且最近一次開的時候他正預定離開的那幾期。
 * 只認開帳作業的備註：新生的第一張也會掛下個月，那時整批可能還沒開。
 */
async function runsSkipping(
  db: Queryable,
  orgId: string,
  head: Head,
  plans: readonly Plan[],
  monthly: boolean,
): Promise<
  Array<
    Pick<
      Item,
      | 'billed_at'
      | 'period_month'
      | 'billing_period_id'
      | 'period_name'
      | 'period_start'
      | 'period_end'
    >
  >
> {
  const { rows } = await db.query(
    `select ii.period_month::text as period_month, ii.billing_period_id, bp.name as period_name,
            bp.start_date::text as period_start, bp.end_date::text as period_end, i.note,
            ${iso('max(coalesce(ii.priced_at, i.created_at))')} as billed_at
       from public.invoice_items ii
       join public.invoices i on i.id = ii.invoice_id and i.voided_at is null
       left join public.billing_periods bp on bp.id = ii.billing_period_id
      where i.org_id = $1::uuid and i.campus_id = $2::uuid and ii.type = 'tuition'
        and coalesce(ii.priced_at, i.created_at) >= $3::timestamptz
        and case when $4::boolean then ii.period_month is not null
                 else bp.calendar_id = $5::uuid and i.note like $6 end
      group by ii.period_month, ii.billing_period_id, bp.name, bp.start_date, bp.end_date, i.note
      order by coalesce(ii.period_month, bp.start_date)`,
    [orgId, head.campus_id, plans[0]!.from, monthly, head.calendar_id, PERIOD_RUN_NOTE_LIKE],
  );
  type Run = Awaited<ReturnType<typeof runsSkipping>>[number] & { note: string | null };
  const latest = new Map<string, Run>();
  for (const r of rows as Run[]) {
    if (r.period_month && r.note !== monthRunNote(r.period_month)) continue;
    const key = r.period_month ?? r.billing_period_id!;
    // 期別改過名的，同一期會有兩種備註：取晚的
    if (!latest.has(key) || latest.get(key)!.billed_at < r.billed_at) latest.set(key, r);
  }
  return [...latest.values()];
}

/** 帳單明細上給行政看的：開這張時預定上到哪天、所以只算到那天。那天以後本來就不用收的不列 */
export async function billedOnlyTo(
  db: Queryable,
  orgId: string,
  items: ReadonlyArray<{
    readonly id: string;
    readonly type: string;
    readonly enrollmentId: string | null;
  }>,
): Promise<Array<{ itemId: string; billedTo: string }>> {
  const out: Array<{ itemId: string; billedTo: string }> = [];
  const mine = items.filter((i) => i.type === 'tuition' && i.enrollmentId);
  for (const enrollmentId of new Set(mine.map((i) => i.enrollmentId!))) {
    const all = await load(db, orgId, enrollmentId);
    if (!all) continue;
    for (const item of all.items.filter((i) => mine.some((m) => m.id === i.id))) {
      const plan = all.planAt(item.billed_at);
      if (!plan) continue;
      const period = periodOf(item);
      const billed = { at: item.billed_at, cancelled: all.cancelledRule(plan.prior, period) };
      const full = await all.feeUntil(period, plan.prior, billed);
      const half = await all.feeUntil(period, plan.last_day, billed);
      if (half < full && item.amount < full) {
        out.push({ itemId: item.id, billedTo: plan.last_day });
      }
    }
  }
  return out;
}

const monthDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

/** 數字前面空一格：「選 2 月」「選春季班」 */
const spaced = (period: string) => (/^\d/.test(period) ? ` ${period}` : period);
const again = (b: ShortBill) =>
  `到「開帳」選${spaced(b.periodLabel)}${b.campusName ? `，幫${b.campusName}` : ''}再開一次，已經開過的人不會重複。`;
const billedOnly = (b: ShortBill) => `${b.periodLabel}學費只算到 ${monthDay(b.billedTo!)}`;
const whenBack = (b: ShortBill) => `等${b.studentName}回來上課，請您再看看要不要補收。`;

const list = (days: readonly string[]) => [...new Set(days)].map(monthDay).join('、');
const these = (count: number) => ['', '這堂', '這兩堂'][count] ?? '這幾堂';

/** 少收的是哪一段（標題與內文同一種寫法）：講過一段的寫沒算到哪幾天，第一次寫只算到哪天 */
function shortPart(b: ShortBill): { title: string; body: string; lacks: string } {
  const next = monthDay(addDaysToDateString(b.toldTo, 1));
  const until = b.until && monthDay(b.until);
  const dates = until && (next === until ? next : `${next} 到 ${until}`);
  const rest = dates ?? `${next} 以後`;
  const {
    apart = [],
    corrected = [],
    more = true,
    stopped = [],
    allStopped = false,
    owed = true,
  } = b.lessons ?? {};
  const fixed = list(corrected);
  const where = [list(apart), more && rest].filter(Boolean).join(' 和 ');
  const again = b.toldTo > b.billedTo!;
  const title = again ? `${b.periodLabel}學費沒有算到 ${where}` : billedOnly(b);
  const fix = fixed
    ? `之前的通知寫${more || apart.length > corrected.length ? ` ${fixed} ` : these(corrected.length)}不用算進去，現在要算了。`
    : '';
  /** 只講少收哪一段，停權那則用 */
  const lacks = again
    ? `${b.periodLabel}學費，沒有算到 ${where}${/後$/.test(where) ? '' : ' '}的課`
    : billedOnly(b);
  const off = list(stopped);
  if (off && allStopped) {
    return {
      title,
      lacks,
      body: `${again ? `${b.periodLabel}學費，沒有算到 ${off} 的課` : `${billedOnly(b)}。${off} 的課也還沒有收錢`}，${these(stopped.length)}目前停課，還沒有排補課。${fix}`,
    };
  }
  const gap = again
    ? `${lacks}。`
    : `${billedOnly(b)}，${dates ? `${dates} ` : '後面'}的課還沒有收錢。`;
  const some = !off
    ? ''
    : owed
      ? `其中 ${off} 的課目前停課，還沒有排補課。`
      : `其中 ${off} 的課停課了，不用算進去。`;
  return { title, lacks, body: `${gap}${some}${fix}` };
}

/** 要講的全都停課：之後排了補課不會再提醒，補收了一直沒補課會再問 */
const askAgain = (b: ShortBill) =>
  b.lessons?.allStopped ? '補收以後如果一直沒有補課，「停課沒補課」會再問您要不要退。' : '';

/** 給財務的通知（#3755 定案的字）。`newEnd` null＝取消預定。沒開到的點了直接打開那一期的「開帳」 */
export const shortBilledText =
  (newEnd: string | null) =>
  (b: ShortBill): { title: string; body: string; url?: string } => {
    const { studentName: name, periodLabel: period } = b;
    const first =
      newEnd === null ? `${name}不退班了，會繼續上課。` : `${name}改成上到 ${monthDay(newEnd)}。`;
    if (b.billedTo === null) {
      return {
        title: `${period}的帳單沒有開到${name}`,
        body: `${first}${period}的帳單沒有開到${name}，因為開帳單的時候，${name}預定 ${monthDay(b.plannedTo)} 退班。請您${again(b)}`,
        url: `/admin/payments?billingRun=${b.monthly ? 'month&month' : 'period&periodId'}=${b.periodKey}`,
      };
    }
    const part = shortPart(b);
    if (b.suspended) {
      const now = newEnd === null ? `${name}不退班了` : `${name}改成上到 ${monthDay(newEnd)}`;
      return {
        title: `${name}的${spaced(part.title)}`,
        body: `${now}，不過現在停權中。之前開的${spaced(part.lacks)}。${whenBack(b)}`,
      };
    }
    return {
      title: `${name}的${spaced(part.title)}`,
      body: `${first}之前開的${spaced(part.body)}請您看看要不要補收。${askAgain(b)}${b.recharged ? '開帳單以後，另外收過錢。請先看看是不是就是這一段的課。' : ''}`,
    };
  };

/** 按下取消、改日期當時畫面上的那句 */
export const shortBilledHint = (b: ShortBill): string =>
  b.billedTo === null
    ? `${b.periodLabel}的帳單沒有開到${b.studentName}。請${again(b)}`
    : b.suspended
      ? `${shortPart(b).lacks}。${whenBack(b)}`
      : `${shortPart(b).body}請到帳單看看要不要補收。${askAgain(b)}`;
