import type { CampusScope } from './campus-scope';
import { OPEN_CLASS_END_ROW } from './cancelled-unmade';
import { classDays } from './class-days';
import type { Queryable } from './identity-sql';
import { makeupLeaves } from './makeup-leave';
import { forStudent, payableSessions, periodSessions, type PeriodSession } from './period-sessions';
import { notOpenYet, type ClassDays } from './proration';
import { SESSIONS_THROUGH_SQL } from './schedule-effective';
import { packsLeft } from './session-pack-sql';
import {
  ON_ATTENDEE_LIST_SQL,
  pausedOnSessionSql,
  SUSPENSIONS_SQL,
  ENDED_WITH_CLASS_BEFORE_SQL,
} from './session-roster';
import { classFeeLeft } from './session-waivers';
import {
  asBilled,
  billedWho,
  itemCover,
  mealsAfterLeaving,
  NOT_TRIAL,
  readEnrollment,
  readInvoiceItems,
  packConsumption,
  readUnbilled,
  type EnrollmentRow,
  type ItemRow,
  type PlannedUnbilled,
} from './withdraw-settlement';

/**
 * 班結束後要處理的名單（R49，#3404；設計 issuecomment-8119184912）。一筆報名一列，每次現算，只有「處理過」存在
 * `enrollment_end_snapshots.settled_at`。這支只讀；決定、改決定在 `class-settle-decide.ts`，用 `classSettleForm` 同一份算法。
 *
 * 誰會上名單：有收班快照、快照原狀態不是退班、**他自己的結束日**已過（不看班的：班重開、他沒回來的還要列）。
 * - 要決定：收了錢沒上到的課（含停權沒來的、數不出幾堂的）、上過還沒開帳而且整批開帳不會開的、堂數還有剩、一直沒繳
 * - 只差繳費：課都上完、還欠錢
 * - 餐費：已開帳、之後還訂著的餐。收班當下就列，也不看處理過沒有（隔天才退會少退一份）
 */

export interface ClassSettleInvoice {
  readonly id: string;
  readonly invoiceNo: string | null;
  readonly campusId: string;
  /** 月繳：這張有哪幾個月（`YYYY-MM-01`）；期繳：期名 */
  readonly months: readonly string[];
  readonly periodNames: readonly string[];
  readonly total: number;
  readonly netPaid: number;
  /** 這班在這張剩下的學費＝最多能少收多少 */
  readonly feeLeft: number;
  /** 之前已經少收過多少（帳單頁也能少收，不寫出來會再問一次） */
  readonly waived: number;
  /** 收了錢沒上到的堂（日期） */
  readonly missed: readonly string[];
  /** 停權期間、結束日以前沒來的堂 */
  readonly suspended: readonly string[];
  /** 帳單涵蓋到結束日以後，但那段的課沒排過，數不出幾堂 */
  readonly uncounted: boolean;
  /** 這張剩的堂數；少收這張＝連剩的堂一起收回。不是堂數包＝0 */
  readonly packLeft: number;
  /** 要填少收或照收的；false＝只是還欠錢，列出來看 */
  readonly asked: boolean;
}

/** 收了錢沒上到的一堂；`classEnd`＝收班取消的，決定了要記每堂紀錄 */
interface MissedSession {
  readonly id: string;
  readonly classEnd: boolean;
}

/** 這次收班之後做過、還有效的決定（一張帳單一筆） */
export interface PreviousDecision {
  readonly actionId: string;
  /** 還少收多少（扣掉之後補收的）；null＝照收 */
  readonly waive: number | null;
  readonly note: string | null;
}

export interface SettleFormInvoice extends ClassSettleInvoice {
  readonly sessions: readonly MissedSession[];
  readonly previous: PreviousDecision | null;
}

export interface ClassSettleRow {
  readonly enrollmentId: string;
  readonly studentId: string;
  readonly studentName: string;
  readonly classId: string;
  readonly className: string;
  readonly courseId: string;
  readonly campusId: string;
  /** 他上到哪天 */
  readonly endDate: string;
  readonly needsDecision: boolean;
  /** 報名後一直沒繳 */
  readonly pending: boolean;
  /** 停權到班結束 */
  readonly suspended: boolean;
  readonly packLeft: number | null;
  readonly invoices: readonly ClassSettleInvoice[];
  /** 上過課、還沒開帳 */
  readonly unbilled: ReadonlyArray<{
    readonly periodMonth: string | null;
    readonly billingPeriodId: string | null;
    readonly periodName: string | null;
  }>;
  readonly meals: ReadonlyArray<{
    readonly date: string;
    readonly amount: number;
    readonly invoiceId: string;
    /** 那天還有課的別校 */
    readonly campusNames: readonly string[];
  }>;
  /** 有看不到那一校的帳單或班：只能看，請總管理者處理 */
  readonly otherCampus: boolean;
  /** 班與這幾張帳單的分校：頂欄選了分校、通知找收件人用 */
  readonly campusIds: readonly string[];
}

interface Candidate {
  readonly id: string;
  readonly student_id: string;
  readonly student_name: string;
  readonly class_id: string;
  readonly class_name: string;
  readonly course_id: string;
  readonly campus_id: string;
  readonly status: string;
  readonly was: string;
  readonly end_date: string;
  readonly settled: boolean;
  readonly settled_at: string | null;
  readonly free: boolean;
  /** 收班紀錄：提早收的（不是上到原本結束日）、什麼時候收的 */
  readonly early: boolean;
  readonly run_at: string;
  /** 他的結束日與班最後一堂有名單、沒停的課，取晚的：過了才問錢（擁有者 12-26，#3471） */
  readonly closes_on: string;
  /** 課排到哪天；固定課表從結束日隔天起涵蓋到哪天（沒有終點＝infinity） */
  readonly through: string | null;
}

/**
 * 班真的上完那天（SQL）：結束日與最後一堂有名單、沒停的課，取晚的（擁有者 12-26，#3471）。
 * 隔天通知（`class-settle-notice.ts`）用同一份，名單才會跟通知同一天出現。`waitsFor`＝哪些課要等（`cs`＝那堂）
 */
export const closesOnSql = (
  classId: string,
  endDate: string,
  waitsFor: string,
) => `greatest(${endDate}, (
  select max(cs.session_date) from public.sessions cs
   where cs.class_id = ${classId} and cs.attendee_ids is not null and cs.status <> 'cancelled'
     and (${waitsFor})))`;
/** 班恢復之後照常在上，別人的課不用等，只等有勾他的 */
const CLOSES_ON = closesOnSql(
  'e.class_id',
  'e.effective_to',
  'r.reopened_at is null or e.student_id = any(cs.attendee_ids)',
);

/**
 * 可能要處理的人。上完也繳清的 `settled_at` 永遠是空的，先在這裡篩掉，不然每次都重算所有結束過的班。
 * 提早收、或結束日後來改過（重開）的班不能看帳單是哪個月就篩掉：1 月的課可能調到 2 月才被取消。
 * 學費還掛在開課前那期的也要進來看（#3529）。
 */
async function candidates(
  db: Queryable,
  input: { orgId: string; classId?: string | null; today: string },
  days: ReadonlyMap<string, ClassDays>,
  /** 只要這一位：不篩，處理過的也給（改決定） */
  enrollmentId: string | null = null,
): Promise<Candidate[]> {
  const opening = [...days].flatMap(([id, d]) => (d.opensOn ? [[id, d.opensOn] as const] : []));
  const { rows } = await db.query(
    `select e.id, e.student_id, st.name as student_name, e.class_id, c.name as class_name, c.course_id,
            c.campus_id, e.status::text as status, x.status::text as was, e.effective_to::text as end_date,
            x.settled_at is not null as settled, x.settled_at::text as settled_at, coalesce(e.agreed_amount = 0, false) as free,
            r.class_end_date_before is distinct from r.end_date as early, r.created_at::text as run_at,
            greatest(${SESSIONS_THROUGH_SQL}, (
              select max(coalesce(sch.effective_to, 'infinity'::date)) from public.schedules sch
               where sch.class_id = c.id
                 and (sch.effective_to is null or sch.effective_to > e.effective_to)))::text as through,
            ${CLOSES_ON}::text as closes_on
       from public.enrollment_end_snapshots x
       join public.class_end_runs r on r.id = x.run_id
       join public.enrollments e on e.id = x.enrollment_id
       join public.classes c on c.id = e.class_id
       join public.students st on st.id = e.student_id
      where x.org_id = $1::uuid and x.status <> 'withdrawal' and e.status <> 'void'
        and ($2::uuid is null or e.class_id = $2::uuid)
        and ($6::uuid is null or e.id = $6::uuid)
        and (
          $6::uuid is not null
          or exists (select 1 from public.meal_records m
                   where m.org_id = $1::uuid and m.student_id = e.student_id and m.ordered and m.chargeable
                     and m.invoice_item_id is not null and m.meal_date > greatest($3::date, e.effective_to)
                     -- 那天的補課有勾他：會來吃
                     and not exists (select 1 from public.sessions s
                                      where s.class_id = e.class_id and s.session_date = m.meal_date
                                        and s.status <> 'cancelled' and e.student_id = any(s.attendee_ids)
                                        and ${ENDED_WITH_CLASS_BEFORE_SQL}))
          or (x.settled_at is null and ${CLOSES_ON} < $3::date and (
            e.status = 'pending_payment' or x.status = 'suspended'
            or exists (select 1 from public.session_packs sp
                        where sp.enrollment_id = e.id and sp.purchased_count > sp.released_count
                          and (sp.closed_on is null or sp.closed_on > $3::date))
            or exists (
              select 1 from public.invoice_items ii
                join public.invoices i on i.id = ii.invoice_id and i.voided_at is null
                left join public.billing_periods bp on bp.id = ii.billing_period_id
               where ii.enrollment_id = e.id and ii.type in ('tuition', 'session_pack')
                 and (ii.type = 'tuition'
                        and (r.class_end_date_before is distinct from r.end_date
                             or c.end_date is distinct from e.effective_to
                             or exists (select 1 from unnest($4::uuid[], $5::date[]) as o(class_id, opens_on)
                                         where o.class_id = c.id and o.opens_on > coalesce(
                                           (ii.period_month + interval '1 month - 1 day')::date, bp.end_date)))
                      or (select coalesce(sum(t.amount), 0) from public.invoice_items t
                           where t.invoice_id = i.id)
                         > (select coalesce(sum(case when p.kind = 'refund' then -p.amount else p.amount end), 0)
                              from public.payment_records p where p.invoice_id = i.id))))))
      order by e.effective_to, c.name, c.id, st.name, e.id`,
    [
      input.orgId,
      input.classId ?? null,
      input.today,
      opening.map(([id]) => id),
      opening.map(([, day]) => day),
      enrollmentId,
    ],
  );
  return rows as Candidate[];
}

const dayOf = (s: PeriodSession) => s.actualDate ?? s.originalDate;

/**
 * 這筆學費收了錢、他沒上到、該在這張名單處理的堂（設計第 1 節）。
 * ＝開帳當時要付、現在不用付的。停課沒補而現在還要付的，由停課清單（`cancelled-unmade.ts`）列：
 * 兩張用同一個 `payableSessions`，才不會問兩次或都不問。
 */
function missedOf(
  sessions: readonly PeriodSession[],
  enrollment: EnrollmentRow,
  item: ItemRow,
  cover: NonNullable<ReturnType<typeof itemCover>>,
  { end_date: end, early }: Pick<Candidate, 'end_date' | 'early'>,
  leaves: Awaited<ReturnType<typeof makeupLeaves>>,
): {
  readonly missed: PeriodSession[];
  readonly taken: PeriodSession[];
} {
  // 補課沒排他的、排了但上課前就請假的，對他就是停課沒補（#3471）。
  // 只還原現在這一側：開帳時還不知道他會請假（同退班結算的「分母不變」）
  const mine = enrollment.student_id;
  const original = new Map(
    sessions.map((s) => [
      s.sessionId,
      forStudent(s, leaves.has(`${s.sessionId}|${mine}`) ? null : mine),
    ]),
  );
  const charged = payableSessions(
    asBilled(sessions, item, enrollment.student_id),
    billedWho(enrollment, item, cover),
    cover.period,
  ).flatMap((s) => (s.payable && s.sessionId ? [original.get(s.sessionId)!] : []));
  // 現在還要不要付：同一套規則、用他現在的結束日與課現在的狀態
  const now = payableSessions(
    charged,
    {
      studentId: enrollment.student_id,
      effectiveFrom: enrollment.effective_from,
      effectiveTo: end,
      lastDayUntil: enrollment.last_day_until,
      createdAt: new Date(enrollment.created_at).toISOString(),
      classEndDate: enrollment.class_end,
      classEnd: enrollment.classEnd,
      others: enrollment.others,
      billedAt: item.issued,
    },
    cover.period,
  );
  // 提早收的班，結束日以後又單獨復課的：`payableSessions` 對讀到班結束的人不看日期，這裡要自己看。
  // 班後來恢復到他結束日之後的不用，那時已經看實際日期（重新報名的人上得到，不能又列來退）。
  // 有名單的已經照名單判過（#3471）；上到原本結束日、只是調到後面的照收，不算
  const revived = (s: PeriodSession) =>
    early &&
    enrollment.class_end !== null &&
    enrollment.class_end <= end &&
    s.state !== 'cancelled' &&
    s.attendeeIds === null &&
    dayOf(s) > end &&
    s.originalDate <= cover.range.end;
  const gone = charged.map((s, i) => !now[i]!.payable || revived(s));
  const missed = charged.filter((_, i) => gone[i]);
  // 要付又停課的在停課清單，不是上到：補課沒排他的，`takenSessionId` 還指著別人補的那堂
  const taken = charged.filter((s, i) => !gone[i] && s.state !== 'cancelled');
  return { missed, taken };
}

/** 這次收班（快照）之後寫的決定；`$2`＝報名，`at` 是要比的時間欄 */
const THIS_CLASS_END = (at: string) => `${at} >= (
  select x.created_at from public.enrollment_end_snapshots x where x.enrollment_id = $2::uuid)`;

/** 決定過的堂：有不收紀錄、又不是「還沒決定的 0 元列」。改決定時，這次收班自己寫的當成還沒決定 */
async function decidedSessions(db: Queryable, orgId: string, enrollmentId: string, redo: boolean) {
  const { rows } = await db.query(
    `select w.session_id from public.session_waivers w
      where w.org_id = $1::uuid and w.enrollment_id = $2::uuid and w.session_id is not null
        and not (${OPEN_CLASS_END_ROW})
        and not ($3::boolean and w.source = 'class_end' and w.decided_at is not null
                 and ${THIS_CLASS_END('w.decided_at')})`,
    [orgId, enrollmentId, redo],
  );
  return new Set((rows as Array<{ session_id: string }>).map((r) => r.session_id));
}

/** 這次收班之後做過、還有效的決定，照帳單；帳單作廢的不算 */
async function previousDecisions(
  db: Queryable,
  orgId: string,
  enrollmentId: string,
): Promise<Map<string, PreviousDecision & { readonly packs: number }>> {
  const { rows } = await db.query(
    `select a.id, a.invoice_id, a.note,
            (select coalesce(-sum(ii.amount), 0)::int from public.invoice_items ii
              where ii.refund_action_id = a.id) as left,
            (select coalesce(sum(w.pack_count), 0)::int from public.session_waivers w
              where w.refund_action_id = a.id and w.session_pack_id is not null) as packs
       from public.refund_actions a join public.invoices i on i.id = a.invoice_id and i.voided_at is null
      where a.org_id = $1::uuid and a.enrollment_id = $2::uuid and a.reason = 'class_end_settle'
        and a.revoked_at is null and ${THIS_CLASS_END('a.created_at')}`,
    [orgId, enrollmentId],
  );
  return new Map(
    (
      rows as Array<{
        id: string;
        invoice_id: string;
        note: string | null;
        left: number;
        packs: number;
      }>
    ).map((r) => [
      r.invoice_id,
      { actionId: r.id, waive: r.left > 0 ? r.left : null, note: r.note, packs: r.packs },
    ]),
  );
}

/** 停權到班結束的人：這幾堂裡，落在還沒恢復的那段停權、而且沒有出席的 */
async function suspendedMisses(
  db: Queryable,
  orgId: string,
  enrollmentId: string,
  sessions: readonly PeriodSession[],
): Promise<PeriodSession[]> {
  const ids = sessions.flatMap((s) => (s.takenSessionId ? [s.takenSessionId] : []));
  if (ids.length === 0) return [];
  const { rows } = await db.query(
    `select s.id from public.sessions s join public.enrollments e on e.id = $2::uuid
      where s.org_id = $1::uuid and s.id = any($3::uuid[])
        and ${pausedOnSessionSql(`(select * from ${SUSPENSIONS_SQL} sp where sp.ended_at is null)`)}
        and not exists (select 1 from public.attendance_records ar
                         where ar.org_id = $1::uuid and ar.event_id = s.event_id
                           and ar.student_id = e.student_id and ar.status = 'present')`,
    [orgId, enrollmentId, ids],
  );
  const hit = new Set((rows as Array<{ id: string }>).map((r) => r.id));
  return sessions.filter((s) => s.takenSessionId !== null && hit.has(s.takenSessionId));
}

/**
 * 上過課、還沒開帳，而且整批開帳不會開的（它只挑在籍與原本在籍的）：停權的看停權以前（或有來）的課，
 * 待繳費的看有出席的。
 */
async function attendedUnbilled(
  db: Queryable,
  input: { orgId: string; enrollmentId: string; today: string },
  row: Candidate,
  enrollment: EnrollmentRow,
): Promise<PlannedUnbilled[]> {
  if (row.free || (row.status !== 'pending_payment' && row.was === 'active')) return [];
  const { unbilled: periods } = await readUnbilled(
    db,
    { ...input, now: '23:59' },
    enrollment,
    row.end_date,
    enrollment.last_day_until,
  );
  const out = [];
  for (const u of periods) {
    const { rows } = await db.query(
      `select 1 from public.sessions s
         join public.enrollments e on e.id = $2::uuid and e.class_id = s.class_id
         left join public.billing_periods bp on bp.id = $4::uuid
        where s.org_id = $1::uuid and s.status <> 'cancelled' and ${NOT_TRIAL}
          and s.session_date between greatest(e.effective_from, coalesce($3::date, bp.start_date))
              and least(e.effective_to, coalesce(($3::date + interval '1 month - 1 day')::date, bp.end_date))
          and (exists (select 1 from public.attendance_records ar
                        where ar.org_id = $1::uuid and ar.event_id = s.event_id
                          and ar.student_id = e.student_id and ar.status = 'present')
               or ($5::boolean and ${ON_ATTENDEE_LIST_SQL}
                   and not ${pausedOnSessionSql(SUSPENSIONS_SQL)}))
        limit 1`,
      [input.orgId, input.enrollmentId, u.periodMonth, u.billingPeriodId, row.was === 'suspended'],
    );
    if (rows.length > 0) out.push(u);
  }
  return out;
}

/** 這班的帳單，逐筆學費明細找沒上到的堂；一張帳單可能有同一班兩個月 */
async function settleInvoices(
  db: Queryable,
  input: { orgId: string; enrollmentId: string; today: string },
  row: Candidate,
  enrollment: EnrollmentRow,
  /** 同班同期的堂只查一次 */
  counted: Map<string, readonly PeriodSession[]>,
  cls: ClassDays | null,
  /** 改決定：這次收班已經決定的當成還沒決定，金額也先加回來算 */
  redo: boolean,
): Promise<SettleFormInvoice[]> {
  const { orgId, enrollmentId } = input;
  const byInvoice = new Map<string, ItemRow[]>();
  for (const i of await readInvoiceItems(db, input, enrollment)) {
    byInvoice.set(i.invoice_id, [...(byInvoice.get(i.invoice_id) ?? []), i]);
  }
  if (byInvoice.size === 0) return [];
  const { rows: heads } = await db.query(
    `select i.id, i.campus_id,
            coalesce((select -sum(w.amount) from public.invoice_items w
                       where w.invoice_id = i.id and w.enrollment_id = $2::uuid
                         and w.waiver_role is not null), 0)::int as waived
       from public.invoices i where i.org_id = $1::uuid and i.id = any($3::uuid[])`,
    [orgId, enrollmentId, [...byInvoice.keys()]],
  );
  const head = new Map(
    (heads as Array<{ id: string; campus_id: string; waived: number }>).map((h) => [h.id, h]),
  );
  const decided = await decidedSessions(db, orgId, enrollmentId, redo);
  const before = redo ? await previousDecisions(db, orgId, enrollmentId) : new Map();
  const packLeft = new Map<string, number>();
  for (const p of await packConsumption(db, input, enrollment, input.today, null)) {
    if (!p.invoice_item_id) continue;
    packLeft.set(p.invoice_item_id, (packLeft.get(p.invoice_item_id) ?? 0) + p.usable - p.used);
  }
  const periods = [...byInvoice.values()].flat().flatMap((i) => {
    const mine = i.type === 'tuition' && i.enrollment_id === enrollmentId && !i.written;
    const cover = mine ? itemCover(enrollment, i, cls?.start ?? null) : null;
    return cover ? [cover.period] : [];
  });
  const starts = [cls?.opensOn ?? '', enrollment.billable_from].sort().at(-1)!;
  // 開課前的那幾筆，頂多一筆抵得到開課那期；開課那期自己也收了，就一筆都抵不到
  const overbilled =
    periods.filter((p) => notOpenYet(cls, p)).length +
      Number(periods.some((p) => p.start <= starts && starts <= p.end)) >
    1;
  const seen = new Set<string>();
  const out: SettleFormInvoice[] = [];
  for (const [id, items] of byInvoice) {
    const prev: (PreviousDecision & { packs: number }) | undefined = before.get(id);
    const undo = prev?.waive ?? 0;
    const feeLeft = Math.max(
      0,
      (await classFeeLeft(db, { orgId, invoiceId: id, enrollmentId })) + undo,
    );
    const found: MissedSession[] = [];
    const missed: string[] = [];
    const suspended: string[] = [];
    let uncounted = false;
    const tuition = items.filter(
      (i) => i.type === 'tuition' && i.enrollment_id === enrollmentId && !i.written,
    );
    // 剩下的學費是 0（免收生、已經全部少收）：沒有錢可以決定
    for (const item of feeLeft > 0 ? tuition : []) {
      const cover = itemCover(enrollment, item, cls?.start ?? null);
      const cutShort = row.early && Date.parse(item.issued) < Date.parse(row.run_at);
      if (!cover) {
        // 手動開、沒寫哪一期：提早收班以前就開的才問，不知道涵蓋到哪天
        uncounted ||= cutShort;
        continue;
      }
      const beyond = cover.range.end > row.end_date;
      const { start, end } = cover.period;
      const key = `${row.class_id}|${start}|${end}`;
      const sessions =
        counted.get(key) ??
        (await periodSessions(db, { orgId, classIds: [row.class_id], period: cover.period })).get(
          row.class_id,
        ) ??
        [];
      counted.set(key, sessions);
      const leaves = await makeupLeaves(db, {
        orgId,
        sessionIds: sessions.flatMap((s) => (s.attendeeIds !== null ? [s.sessionId] : [])),
      });
      const split = missedOf(sessions, enrollment, item, cover, row, leaves);
      // 同一期開了兩張：那幾堂算在先列的那張（同 #3530）。
      // 開這筆時已因停權扣掉的（#3455）沒收過錢，不問；找完才拿掉，不然全扣過的會變成數不出幾堂
      const fresh = (list: readonly PeriodSession[]) =>
        list.filter(
          (s) =>
            !decided.has(s.sessionId) &&
            !seen.has(s.sessionId) &&
            !item.deducted?.includes(s.sessionId),
        );
      // 班延期、學費還掛在開課前那期（#3529）：那期沒有人上過（有出席的話開課日會往前算），留著幾堂都要問。
      // 上到原本結束日的，繳一期也上了一期就不問；開課那期另外又收了一筆的是多收，要問（計畫席 12-30）
      if (notOpenYet(cls, cover.period) && (cutShort || overbilled)) uncounted = true;
      const gone = fresh(split.missed);
      const paused =
        row.was === 'suspended'
          ? await suspendedMisses(db, orgId, enrollmentId, fresh(split.taken))
          : [];
      for (const s of [...gone, ...paused]) {
        seen.add(s.sessionId);
        found.push({ id: s.sessionId, classEnd: s.state === 'class_ended' });
      }
      missed.push(...gone.map(dayOf));
      suspended.push(...paused.map(dayOf));
      // 涵蓋到結束日以後，那段卻沒有堂、課也沒排到那裡：不能當成沒事
      if (beyond && split.missed.length === 0 && (row.through ?? '') < cover.range.end) {
        uncounted = true;
      }
    }
    const h = head.get(id)!;
    const left = items.reduce((n, i) => n + (packLeft.get(i.id) ?? 0), 0) + (prev?.packs ?? 0);
    out.push({
      id,
      invoiceNo: items[0]!.invoice_no,
      campusId: h.campus_id,
      months: tuition.flatMap((i) => (i.period_month ? [i.period_month] : [])),
      periodNames: tuition.flatMap((i) => (i.period_name ? [i.period_name] : [])),
      total: items.reduce((n, i) => n + i.amount, 0),
      netPaid: items[0]!.net_paid,
      feeLeft,
      waived: h.waived - undo,
      missed: missed.sort(),
      suspended: suspended.sort(),
      uncounted,
      packLeft: left,
      asked:
        found.length > 0 ||
        uncounted ||
        left > 0 ||
        prev !== undefined ||
        row.status === 'pending_payment',
      sessions: found,
      previous: prev ? { actionId: prev.actionId, waive: prev.waive, note: prev.note } : null,
    });
  }
  return out;
}

async function campusesOf(
  db: Queryable,
  orgId: string,
  invoiceIds: readonly string[],
): Promise<string[]> {
  if (invoiceIds.length === 0) return [];
  const { rows } = await db.query(
    `select distinct campus_id from public.invoices
      where org_id = $1::uuid and id = any($2::uuid[])`,
    [orgId, [...invoiceIds]],
  );
  return (rows as Array<{ campus_id: string }>).map((r) => r.campus_id);
}

interface SettleScope {
  readonly orgId: string;
  readonly campusIds: CampusScope;
  readonly today: string;
}

/** 表單與送出時用的一位：比名單多了每堂的 id、上次的決定、沒開帳那幾期的堂數 */
export interface ClassSettleForm extends Omit<ClassSettleRow, 'invoices' | 'unbilled'> {
  readonly invoices: readonly SettleFormInvoice[];
  readonly unbilled: readonly PlannedUnbilled[];
  /** 什麼時候處理的（原文）；送出時比對，不同＝別人先處理了 */
  readonly settledAt: string | null;
}

/** 一位的內容；都沒有要列的、或兩邊都看不到是 null */
async function buildRow(
  db: Queryable,
  { orgId, campusIds, today }: SettleScope,
  row: Candidate,
  shared: {
    readonly days: ReadonlyMap<string, ClassDays>;
    readonly packs: ReadonlyMap<string, number>;
    readonly counted: Map<string, readonly PeriodSession[]>;
    readonly mealSeen: Set<string>;
  },
  redo = false,
): Promise<ClassSettleForm | null> {
  const inScope = (campusId: string) => campusIds === null || campusIds.includes(campusId);
  const scope = { orgId, enrollmentId: row.id, today };
  const enrollment = (await readEnrollment(db, orgId, row.id))!;
  const settling = (!row.settled || redo) && row.closes_on < today;
  const cls = shared.days.get(row.class_id) ?? null;
  const all = settling
    ? await settleInvoices(db, scope, row, enrollment, shared.counted, cls, redo)
    : [];
  const unbilled = settling ? await attendedUnbilled(db, scope, row, enrollment) : [];
  // 上次收回的堂，改決定時算還剩
  const released = redo
    ? [...(await previousDecisions(db, orgId, row.id)).values()].reduce((n, d) => n + d.packs, 0)
    : 0;
  // `packsLeft` 用超過會回負數
  const packLeft = Math.max(0, (shared.packs.get(row.id) ?? 0) + released) || null;
  const pending = settling && row.status === 'pending_payment';
  const toDecide = (i: ClassSettleInvoice) =>
    i.missed.length > 0 || i.suspended.length > 0 || i.uncounted;
  const needsDecision = pending || packLeft !== null || unbilled.length > 0 || all.some(toDecide);
  // 繳清又沒有要決定的舊帳單不列；剩堂要看得到是哪張買的
  const invoices = all.filter(
    (i) =>
      toDecide(i) ||
      i.previous !== null ||
      i.total > i.netPaid ||
      (packLeft !== null && i.months.length === 0 && i.periodNames.length === 0),
  );
  const meals = (
    await mealsAfterLeaving(db, { ...scope, keepMakeupDays: true }, enrollment, row.end_date)
  ).flatMap((m) =>
    m.invoiceId !== null && m.unitPrice > 0 && m.date > today && m.date > row.end_date
      ? [
          {
            date: m.date,
            amount: m.unitPrice,
            invoiceId: m.invoiceId,
            campusNames: m.campusNames,
          },
        ]
      : [],
  );
  const freshMeals = meals.filter((m) => !shared.mealSeen.has(`${row.student_id}|${m.date}`));
  const campuses = [
    row.campus_id,
    ...invoices.map((i) => i.campusId),
    ...(await campusesOf(
      db,
      orgId,
      freshMeals.map((m) => m.invoiceId),
    )),
  ];
  if (!campuses.some(inScope)) return null;
  for (const m of freshMeals) shared.mealSeen.add(`${row.student_id}|${m.date}`);
  if (!redo && !needsDecision && invoices.length === 0 && freshMeals.length === 0) return null;
  return {
    enrollmentId: row.id,
    studentId: row.student_id,
    studentName: row.student_name,
    classId: row.class_id,
    className: row.class_name,
    courseId: row.course_id,
    campusId: row.campus_id,
    endDate: row.end_date,
    needsDecision,
    pending,
    suspended: settling && row.was === 'suspended',
    packLeft,
    invoices,
    unbilled,
    meals: freshMeals,
    otherCampus: !campuses.every(inScope),
    campusIds: [...new Set(campuses)],
    settledAt: row.settled_at,
  };
}

export async function classSettleList(
  db: Queryable,
  input: SettleScope & { readonly classId?: string | null },
): Promise<ClassSettleRow[]> {
  const { orgId, today } = input;
  const { rows: ended } = await db.query(
    `select distinct e.class_id from public.enrollment_end_snapshots x
       join public.enrollments e on e.id = x.enrollment_id
      where x.org_id = $1::uuid and x.settled_at is null and e.effective_to < $2::date
        and ($3::uuid is null or e.class_id = $3::uuid)`,
    [orgId, today, input.classId ?? null],
  );
  const days = await classDays(db, {
    orgId,
    classIds: (ended as Array<{ class_id: string }>).map((r) => r.class_id),
  });
  const found = await candidates(db, input, days);
  // 還沒結束（含還有補課沒上）、或已經處理過的，只看餐
  const open = found.filter((r) => !r.settled && r.closes_on < today);
  const packs = await packsLeft(db, { orgId, enrollmentIds: open.map((r) => r.id), today });
  const out: ClassSettleRow[] = [];
  // 兩班同時結束的學生，同一份餐只列一次
  const shared = { days, packs, counted: new Map(), mealSeen: new Set<string>() };
  for (const row of found) {
    const built = await buildRow(db, input, row, shared);
    if (!built) continue;
    const { settledAt: _settledAt, ...rest } = built;
    out.push({
      ...rest,
      invoices: built.invoices.map(({ sessions: _s, previous: _p, ...i }) => i),
      unbilled: built.unbilled.map(({ periodMonth, billingPeriodId, periodName }) => ({
        periodMonth,
        billingPeriodId,
        periodName,
      })),
    });
  }
  return out;
}

/**
 * 一位的表單：還沒決定的跟名單同一份；決定過的（`settledAt` 有值）當成還沒決定重算、帶出上次填的。
 * 結束日還沒過（或還有補課沒上）、沒有收班快照、收班前就自己退班的是 null
 */
export async function classSettleForm(
  db: Queryable,
  input: SettleScope & { readonly enrollmentId: string },
): Promise<ClassSettleForm | null> {
  const { orgId, today, enrollmentId } = input;
  const { rows } = await db.query(
    'select class_id from public.enrollments where org_id = $1::uuid and id = $2::uuid',
    [orgId, enrollmentId],
  );
  const classId = (rows[0] as { class_id: string } | undefined)?.class_id;
  if (!classId) return null;
  const days = await classDays(db, { orgId, classIds: [classId] });
  const row = (await candidates(db, { orgId, today }, days, enrollmentId))[0];
  if (!row || row.closes_on >= today) return null;
  const packs = await packsLeft(db, { orgId, enrollmentIds: [enrollmentId], today });
  return buildRow(
    db,
    input,
    row,
    { days, packs, counted: new Map(), mealSeen: new Set() },
    row.settled,
  );
}

export interface SettledRow {
  readonly enrollmentId: string;
  readonly studentId: string;
  readonly studentName: string;
  readonly classId: string;
  readonly className: string;
  readonly endDate: string;
  readonly settledAt: string;
  /** 這次決定現在還少收多少（扣掉之後補收的）；0＝都照收 */
  readonly waived: number;
}

/**
 * 處理過的，最近的在前；要改就用 `classSettleForm` 開。
 * ponytail: 只給最近 200 位，要更早的用 `classId` 指定班；真的不夠再分頁
 */
export async function settledList(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly campusIds: CampusScope;
    readonly classId?: string | null;
  },
): Promise<SettledRow[]> {
  const { rows } = await db.query(
    `select e.id as "enrollmentId", e.student_id as "studentId", st.name as "studentName",
            e.class_id as "classId", c.name as "className", e.effective_to::text as "endDate",
            x.settled_at::text as "settledAt",
            coalesce((select -sum(ii.amount) from public.refund_actions a
                        join public.invoice_items ii on ii.refund_action_id = a.id
                        join public.invoices i on i.id = ii.invoice_id and i.voided_at is null
                       where a.enrollment_id = e.id and a.reason = 'class_end_settle'
                         and a.revoked_at is null and a.created_at >= x.created_at), 0)::int as waived
       from public.enrollment_end_snapshots x
       join public.enrollments e on e.id = x.enrollment_id
       join public.classes c on c.id = e.class_id
       join public.students st on st.id = e.student_id
      where x.org_id = $1::uuid and x.settled_at is not null and e.status <> 'void'
        and ($2::uuid is null or e.class_id = $2::uuid)
        and ($3::uuid[] is null or c.campus_id = any($3::uuid[])
             or exists (select 1 from public.invoice_items ii
                          join public.invoices i on i.id = ii.invoice_id and i.voided_at is null
                         where ii.enrollment_id = e.id and i.campus_id = any($3::uuid[])))
      order by x.settled_at desc, e.id limit 200`,
    [input.orgId, input.classId ?? null, input.campusIds],
  );
  return rows as SettledRow[];
}
