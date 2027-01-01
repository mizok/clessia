import type { PoolClient } from 'pg';
import {
  CLASS_END_COLUMNS_SQL,
  classEndOf,
  OTHER_ENROLLMENTS_SQL,
  otherEnrollmentsOf,
  type ClassEndRow,
  type EnrollmentRangeRow,
} from './session-roster';

import type { Queryable } from './identity-sql';
import {
  CLASS_END_RUN_ID_SQL,
  forStudent,
  payableSessions,
  periodSessions,
  type PeriodSession,
} from './period-sessions';
import { classDays } from './class-days';
import { billedFrom, monthRange, notOpenYet, type DateRange } from './proration';
import {
  activatePendingOnInvoice,
  completeRequestsOnInvoice,
  type ActivatedRow,
  type ChangedRow,
} from './record-payment';
import { makeupLeaves } from './makeup-leave';
import { classFeeLeft, splitAmount } from './session-waivers';

/**
 * 停課沒補課（#3472；規則：x2 後端清單 5.11～5.13、擁有者 12-27「退多少由財務自己填」）。
 *
 * 「還沒決定」＝一堂停課、沒有有效補課，這位月繳／期繳學生照 #3480 `payableSessions` 要付這堂，
 * 而且 `session_waivers` 沒有他這堂的列。決定就寫那一列：退錢＝財務填的金額平均記到勾的堂、
 * 不退＝金額 0＋原因。錢不會自動退：只減帳單，多繳的由財務到帳單退（「還有 N 位的錢沒退」）。
 *
 * 補課沒有名單＝全班都補到，整堂不列；有名單的只有名單上的人算補到（`forStudent`，#3471）。
 * ponytail: 買堂數那段（packOnDay／packUsedUp、全班買堂數的「不補課也不退」）由 #3471② 補上，
 * 在那之前買堂數的報名一律不列。
 */

export type UnmadeSource = 'cancel' | 'class_end';

export interface Undecided {
  readonly sessionId: string;
  readonly classId: string;
  /** 停掉那堂現在的日期（名單排序用，5.9） */
  readonly sessionDate: string;
  /** 原本那天（歸期用；調過課的取第一次調課前那天） */
  readonly date: string;
  readonly startTime: string;
  readonly enrollmentId: string;
  readonly studentId: string;
  readonly billingMode: 'monthly' | 'period';
  /** 涵蓋這堂的學費帳單（沒作廢的）；還沒開帳＝null */
  readonly invoiceId: string | null;
  /** 停課（cancel）或收班取消、那次收班已重開（class_end，5.13） */
  readonly source: UnmadeSource;
  /** 這堂歸哪一期：月繳＝`YYYY-MM`，期繳＝那期的 id；label 給人看（「12 月」或期名） */
  readonly periodKey: string;
  readonly periodLabel: string;
  /** 排到補課、上課前就請假的（#3471）：補課那堂與請假的時間；沒排到或沒補課＝null */
  readonly makeupSessionId: string | null;
  readonly makeupLeaveAt: string | null;
  /** 開帳時沒收這堂，但之後另外補收過、認不出是不是這堂的：財務要自己看（#3723）。明細見 `laterRecharges` */
  readonly maybePaid: boolean;
}

/** 一堂課什麼時候被停、被哪次收班停的 */
interface StopLog {
  /** 收班時補建的那次收班（排回後 `class_end_run_id` 會清掉，靠同一筆交易的時間認）；不是補建＝null */
  built_run: string | null;
  /** 補建的那堂還沒排回 */
  built_still: boolean;
  /** 停課與恢復的紀錄，由舊到新；`run`＝那次停課是哪次收班，單獨停課與恢復＝null */
  log: ReadonlyArray<{ at: string; stop: boolean; run: string | null }>;
}

/** 停課與恢復的紀錄，加上補這堂的補課 */
export interface LessonLog extends StopLog {
  /** 補這堂的補課，取消了的也算 */
  readonly makeups: readonly MakeupLog[];
}

interface Candidate extends LessonLog {
  id: string;
  class_id: string;
  original: string;
  session_date: string;
  start_time: string;
  run_id: string | null;
  reopened: boolean;
}

/** 補某堂的一堂補課；`linkedAt`＝什麼時候開始補這堂，`log` 同 `StopLog` */
interface MakeupLog {
  id: string;
  date: string;
  start: string;
  students: readonly string[] | null;
  linkedAt: string;
  log: StopLog['log'];
}

/** 一次收班。時間都是資料庫的字串，跟帳單的 `invoice_at` 同一種寫法，直接比大小 */
interface RunRow {
  id: string;
  class_id: string;
  end_date: string;
  /** 收班前的結束日；null＝原本沒設 */
  end_before: string | null;
  run_at: string;
  reopened_at: string | null;
  /** 恢復那天（台北） */
  reopened_on: string | null;
  /** 恢復的時間（毫秒） */
  reopened_ms: number | null;
}

interface EnrollmentRow extends ClassEndRow {
  others: EnrollmentRangeRow[];
  id: string;
  class_id: string;
  student_id: string;
  status: string;
  billing_mode: 'monthly' | 'period' | 'session_pack';
  free: boolean;
  by_days: boolean;
  billable_from: string;
  effective_from: string;
  effective_to: string | null;
  last_day_until: string | null;
  created_at: string;
  class_end: string | null;
  calendar_id: string | null;
}

/** 收班重開後沒排回的課，一堂一人一列（5.13；#3469 直接呼叫） */
export interface ReopenedClassEndSession {
  readonly enrollmentId: string;
  readonly sessionId: string;
  readonly periodKey: string;
  readonly periodLabel: string;
  readonly invoiceId: string | null;
  /** 這堂有 decided_at 的不收列＝決定過（#3404 收班時每堂都記，照收＝金額 0） */
  readonly decided: boolean;
  /** 這堂少收的金額（沒有列＝0） */
  readonly waivedAmount: number;
  /** 不收列的來源：收班時決定＝class_end；在停課名單存的＝class_cancel；沒有列＝null */
  readonly source: string | null;
  /** 帳單在那次收班以前就開好（作廢重開看原本那張）；還沒開帳＝false。不在這裡濾 */
  readonly invoiceIssuedBeforeClassEnd: boolean;
}

interface Scanned extends Undecided {
  readonly waiver: {
    amount: number;
    source: string;
    decided: boolean;
    open: boolean;
    /** 「不退」是哪時決定的；別種列＝null */
    keptAt: Date | null;
  } | null;
  readonly invoiceIssuedBeforeClassEnd: boolean;
  /** 開帳時有沒有收這堂。單獨停課的＝收了，除非那張帳單沒算到停著的那段；還沒開帳的單獨停課＝true */
  readonly billed: boolean;
  /**
   * 這堂沒算進學費、之後要不要補收（#3697）。`reopened`＝帳單在停著的時候開、恢復日以後的課，恢復當下通知；
   * `back`＝其餘沒算到的，排回或排補課時才通知。算到了＝null
   */
  readonly missed: 'reopened' | 'back' | null;
  /** 取消這堂（單獨停課的：讓它沒算到）的那次收班收到哪天、什麼時候恢復（毫秒）；沒有＝null */
  readonly classEndedOn: string | null;
  readonly reopenedMs: number | null;
  /** 真的上課那天（調過、有補課的看那天）；對他還是停課＝null */
  readonly actualDate: string | null;
}

interface ScanInput {
  orgId: string;
  classIds?: readonly string[] | null;
  campusIds?: readonly string[] | null;
  sessionIds?: readonly string[] | null;
  /** 照常要上的課也看（#3729 第二次才帶回的人）；不給＝只看停課沒補的 */
  taught?: boolean;
  /** 剛排好補課（#3743，寫入以後查）：他該不該付看補課那天，班還沒恢復的也算 */
  arranged?: boolean;
  /** 這次剛把人加進去的補課：現在名單上有他，不代表以前就在 */
  readonly joined?: readonly string[];
}

/**
 * 收班取消、已重開那堂「還沒決定」的列（名單與存檔共用，`w`＝session_waivers）：收班時系統寫的 0 元、
 * 沒有 decided_at。補收過的也算（金額已歸 0＝錢收了、那堂沒上，要問；清單 5.4 n1）。
 * 金額大於 0（本來就沒收錢）、別的來源、決定過的＝有人處理過，不列也不蓋。
 */
export const OPEN_CLASS_END_ROW = `w.source = 'class_end' and w.amount = 0 and w.decided_at is null`;

/**
 * 還沒決定的（一堂一人一列，照停掉那堂的日期由舊到新；同一天照班名由呼叫端排，5.9）。
 * `sessionIds` 給了就只看那幾堂；`campusIds` 是分校範圍（null＝全部）。
 * 停課的：這堂這人沒有任何不收列，或只剩收班留下、復課時清掉決定的那列（`OPEN_CLASS_END_ROW`，#3469）。
 * 收班取消、那次已重開的（5.13）：沒有列或是 `OPEN_CLASS_END_ROW`，而且開帳時真的收了這堂（`billed`，#3697）。
 * 開帳時沒收、之後另外補收過的也列（`maybePaid`，#3723）：補收不記是哪一堂，寧可多問。
 * 班還沒恢復的，單獨停課那堂排過補課、收過錢（開帳時補課還在，或之後另外收過一筆）、他現在又沒補到，也列（#3743）。
 */
export async function undecidedSessions(db: Queryable, input: ScanInput): Promise<Undecided[]> {
  const rows = await scanSessions(db, input, 'all');
  return rows
    .filter((r) =>
      r.source === 'cancel'
        ? (r.billed || r.maybePaid) && (!r.waiver || r.waiver.open || leftAfterKeep(r))
        : (r.billed || r.maybePaid) && (!r.waiver || r.waiver.open),
    )
    .map(
      ({
        waiver: _w,
        invoiceIssuedBeforeClassEnd: _i,
        billed: _b,
        missed: _m,
        classEndedOn: _c,
        reopenedMs: _r,
        actualDate: _a,
        ...r
      }) => r,
    );
}

/** 沒算進學費的一堂（一堂一人一列） */
export interface MissedSession {
  readonly sessionId: string;
  readonly enrollmentId: string;
  readonly studentId: string;
  readonly invoiceId: string;
  readonly classId: string;
  readonly date: string;
  readonly periodKey: string;
  readonly periodLabel: string;
  readonly classEndedOn: string;
  /** 班還沒恢復＝null */
  readonly reopenedMs: number | null;
  readonly sessionDate: string;
  readonly actualDate: string | null;
  /** 開帳之後另外收過一筆，可能就是這堂 */
  readonly maybePaid: boolean;
}

/** 班停過、開帳時沒算進去的，收班取消與單獨停課都看（#3697）。要在排回以前查：排回了就不在停課裡。已經不收的（金額大於 0）不算 */
export async function missedSessions(
  db: Queryable,
  input: ScanInput,
  kind: 'reopened' | 'back',
): Promise<MissedSession[]> {
  return (await scanSessions(db, input, 'all'))
    .filter((r) => r.missed === kind && !(r.waiver && r.waiver.amount > 0))
    .map((r) => ({
      sessionId: r.sessionId,
      enrollmentId: r.enrollmentId,
      studentId: r.studentId,
      invoiceId: r.invoiceId!,
      classId: r.classId,
      date: r.date,
      periodKey: r.periodKey,
      periodLabel: r.periodLabel,
      classEndedOn: r.classEndedOn!,
      reopenedMs: r.reopenedMs,
      sessionDate: r.sessionDate,
      actualDate: r.actualDate,
      maybePaid: r.maybePaid,
    }));
}

/** 決定「不退」之後才對補課請假的，要再問一次（#3471）；退過錢的不問 */
const leftAfterKeep = (r: Scanned) =>
  !!r.makeupLeaveAt && !!r.waiver?.keptAt && r.waiver.keptAt < new Date(r.makeupLeaveAt);

/** 5.13：給 #3469 的「之前少收過的人」（取 decided 且金額＞0）與我的名單共用；收班前開帳不先濾 */
export async function reopenedClassEndSessions(
  db: Queryable,
  input: { orgId: string; classIds?: readonly string[] | null },
): Promise<ReopenedClassEndSession[]> {
  const rows = await scanSessions(db, input, 'class_end');
  return rows.map((r) => ({
    enrollmentId: r.enrollmentId,
    sessionId: r.sessionId,
    periodKey: r.periodKey,
    periodLabel: r.periodLabel,
    invoiceId: r.invoiceId,
    decided: r.waiver?.decided ?? false,
    waivedAmount: r.waiver?.amount ?? 0,
    source: r.waiver?.source ?? null,
    invoiceIssuedBeforeClassEnd: r.invoiceIssuedBeforeClassEnd,
  }));
}

const monthLabel = (date: string) => `${Number(date.slice(5, 7))} 月`;

/** 這筆學費是哪個月或哪一期的；手動開、沒寫是哪一期＝null */
const itemRange = (t: {
  period_month: string | null;
  period_start: string | null;
  period_end: string | null;
}): DateRange | null =>
  t.period_month
    ? monthRange(t.period_month)
    : t.period_start && t.period_end
      ? { start: t.period_start, end: t.period_end }
      : null;

/**
 * 開帳那一刻，這堂是不是被收班停著（#3723）：回是哪次收班。
 * 不能看現在的狀態：排回了、或排回後又單獨停課，就看不出開帳時停著。
 */
function stoppedAt(s: StopLog, runs: readonly RunRow[], issued: string): RunRow | undefined {
  const log = [...s.log];
  const built = runs.find((r) => r.id === s.built_run);
  if (built) {
    // 補建的沒有停課紀錄；整班恢復時排回的也不記，用恢復那次的時間
    if (!s.built_still && built.reopened_at && log[0]?.stop !== false) {
      log.unshift({ at: built.reopened_at, stop: false, run: null });
    }
    log.unshift({ at: built.run_at, stop: true, run: built.id });
  }
  const last = log.filter((x) => x.at <= issued).at(-1);
  return runs.find((r) => r.id === last?.run);
}

/** `at` 那一刻，這堂補課還在、名單上有他（#3743）。跟班恢復同一次勾回來的，流水晚於恢復時間＝那時還取消著 */
function heldMakeup(m: MakeupLog, studentId: string, at: string): boolean {
  if (m.linkedAt >= at || !(m.students === null || m.students.includes(studentId))) return false;
  return !m.log.filter((x) => x.at < at).at(-1)?.stop;
}

/**
 * 按天的帳單沒收到 `day` 那堂：照 `classDays`／`prorateByDays` 同一套，用開帳那一刻算（#3743 定案 A）。
 * 不能直接呼叫 `classDays`：它看的是現在。`lessons` 要整班的課，`from`＝這期從哪天算起。
 * - 開帳時班還沒恢復：結束日之後、原本的結束日以前的沒收（沒取消到課的收班本來就排到那天，照原價收）
 * - 已經恢復：落在停的那段，而且那段有課沒排回，或那段從期初以前就開始
 */
function unbilledByDays(
  day: string,
  from: string,
  runs: readonly RunRow[],
  lessons: readonly StopLog[],
  issued: string,
): boolean {
  const past = runs
    .filter((r) => r.run_at <= issued)
    .sort((a, b) => (a.run_at < b.run_at ? -1 : 1));
  const stopping = new Set(lessons.map((l) => stoppedAt(l, runs, issued)?.id));
  const isOpen = (r: RunRow) => !r.reopened_at || r.reopened_at > issued;
  const open = past.filter(isOpen).at(-1);
  if (open && day > open.end_date) {
    return past.some((r) => stopping.has(r.id) && (r.end_before === null || day <= r.end_before));
  }
  // 停的那段＝結束日隔天～恢復前一天；相連、重疊的併成一段
  const gaps: Array<{ after: string; until: string; stopping: boolean }> = [];
  const closed = past
    .filter((r) => !isOpen(r) && r.reopened_on! > r.end_date)
    .sort((a, b) => (a.end_date < b.end_date ? -1 : 1));
  for (const r of closed) {
    const last = gaps.at(-1);
    if (last && r.end_date < last.until) {
      if (r.reopened_on! > last.until) last.until = r.reopened_on!;
      last.stopping ||= stopping.has(r.id);
    } else {
      gaps.push({ after: r.end_date, until: r.reopened_on!, stopping: stopping.has(r.id) });
    }
  }
  const gap = gaps.find((g) => day > g.after && day < g.until);
  return !!gap && (gap.stopping || gap.after < from);
}

/** 學費開帳之後，財務另外收這位學生的一筆（「手動開一張」），可能是補收某一堂的 */
export interface LaterRecharge {
  readonly enrollmentId: string;
  /** 沒收到那堂的學費單 */
  readonly tuitionInvoiceId: string;
  /** 補收那張，跟它開立的日期、應收、已繳 */
  readonly invoiceId: string;
  readonly issuedAt: string;
  readonly total: number;
  readonly netPaid: number;
  readonly amount: number;
  readonly note: string | null;
  /** 這筆之後，這位學生因停課沒補課退過的（跨班也算、撤回的不算），一堂一筆 */
  readonly refunds: ReadonlyArray<{ readonly date: string; readonly amount: number }>;
}

/**
 * 補收不記是哪個報名、哪一堂，只能認形狀（#3723）：同一位學生、沒作廢、大於 0、不是系統寫的（`waiver_role` 空）、
 * 沒寫月份與期別、報名是這筆或空的學費或調整。比那筆學費晚寫的就算：恢復當下就通知財務，補收可能早於排回。
 * 跟學費明細的時間比，不跟帳單比：手動開帳單先寫帳單、再一次寫明細，同一張同時開的加收不算。
 */
export async function laterRecharges(
  db: Queryable,
  orgId: string,
  enrollmentIds: readonly string[],
): Promise<LaterRecharge[]> {
  if (enrollmentIds.length === 0) return [];
  const { rows } = await db.query(
    `with tuition as (
       select e.id as enrollment_id, e.student_id, t.invoice_id, min(coalesce(t.priced_at, t.created_at)) as at
         from public.enrollments e
         join public.invoice_items t on t.enrollment_id = e.id and t.type = 'tuition' and t.amount > 0
                                    and (t.period_month is not null or t.billing_period_id is not null)
         join public.invoices i on i.id = t.invoice_id and i.org_id = e.org_id and i.voided_at is null
        where e.org_id = $1::uuid and e.id = any($2::uuid[])
        group by e.id, e.student_id, t.invoice_id
     )
     select t.enrollment_id as "enrollmentId", t.invoice_id as "tuitionInvoiceId", i.id as "invoiceId",
            i.issued_at::text as "issuedAt", ii.amount::float8 as amount,
            coalesce(nullif(btrim(ii.note), ''), nullif(btrim(i.note), '')) as note,
            (select sum(x.amount) from public.invoice_items x where x.invoice_id = i.id)::float8 as total,
            coalesce((select sum(case when p.kind = 'refund' then -p.amount else p.amount end)
                        from public.payment_records p where p.invoice_id = i.id), 0)::float8 as "netPaid",
            coalesce((select json_agg(json_build_object('date', r.date, 'amount', r.amount) order by r.date, r.id)
               from (select w.id, w.amount,
                            coalesce((select sc.original_session_date from public.schedule_changes sc
                                       where sc.session_id = s.id and sc.change_type = 'reschedule'
                                         and sc.original_session_date is not null
                                       order by sc.created_at, sc.id limit 1), s.session_date)::text as date
                       from public.refund_actions a
                       join public.enrollments o on o.id = a.enrollment_id and o.student_id = t.student_id
                       join public.session_waivers w on w.refund_action_id = a.id
                        and w.source = 'class_cancel' and w.amount > 0
                       join public.sessions s on s.id = w.session_id
                      where a.org_id = $1::uuid and a.reason = 'sessions' and a.revoked_at is null
                        and a.created_at > ii.created_at) r), '[]') as refunds
       from tuition t
       join public.invoices i on i.org_id = $1::uuid and i.student_id = t.student_id and i.voided_at is null
       join public.invoice_items ii on ii.invoice_id = i.id
      where ii.type in ('adjustment', 'tuition') and ii.amount > 0 and ii.waiver_role is null
        and ii.period_month is null and ii.billing_period_id is null
        and (ii.enrollment_id = t.enrollment_id or ii.enrollment_id is null)
        and ii.created_at > t.at
      order by ii.created_at, ii.id`,
    [orgId, [...enrollmentIds]],
  );
  return rows as LaterRecharge[];
}

/** 一堂課停課與恢復的紀錄，由舊到新；`s`＝那堂課的別名 */
const changeLogSql = (s: string) => `coalesce((select json_agg(json_build_object(
                        'at', coalesce(b.created_at, sc.created_at)::text, 'stop', sc.change_type = 'cancellation', 'run', b.id)
                        order by sc.created_at, sc.id)
                        from public.schedule_changes sc
                        left join public.class_end_runs b
                          on sc.change_type = 'cancellation' and b.org_id = sc.org_id
                         and b.class_id = ${s}.class_id and b.batch_id = sc.batch_id
                       where sc.session_id = ${s}.id and sc.change_type in ('cancellation', 'uncancel')), '[]')`;

/** 一堂課的停課與恢復（`StopLog`）；別名 `s` */
const STOP_LOG_SQL = `(select b.id from public.class_end_runs b
              where b.org_id = s.org_id and b.class_id = s.class_id and b.created_at = s.created_at) as built_run,
            s.class_end_run_id is not null as built_still,
            ${changeLogSql('s')} as log`;

/** 補這堂的補課，取消了的也算（`MakeupLog`）；別名 `s` */
const MAKEUPS_SQL = `coalesce((select json_agg(json_build_object(
                        'id', m.id, 'date', m.session_date::text, 'start', to_char(m.start_time, 'HH24:MI'), 'students', m.attendee_ids,
                        'linkedAt', coalesce((select max(sc.created_at) from public.schedule_changes sc
                                               where sc.session_id = m.id and sc.change_type = 'makeup'), m.created_at)::text,
                        'log', ${changeLogSql('m')}))
                        from public.sessions m where m.org_id = s.org_id and m.makeup_for_session_id = s.id), '[]')`;

/** 這幾堂的停課與補課紀錄；不在的是沒有這堂。時間是資料庫的字串，要跟 `::text` 的時間比 */
export async function lessonLogs(
  db: Queryable,
  orgId: string,
  sessionIds: readonly string[],
): Promise<Map<string, LessonLog>> {
  const { rows } = await db.query(
    `select s.id, ${MAKEUPS_SQL} as makeups, ${STOP_LOG_SQL}
       from public.sessions s where s.org_id = $1::uuid and s.id = any($2::uuid[])`,
    [orgId, sessionIds],
  );
  return new Map((rows as Array<LessonLog & { id: string }>).map((l) => [l.id, l]));
}

/** `at` 那一刻，這堂停著 */
export const wasStoppedAt = (l: StopLog, at: string): boolean =>
  !!l.log.filter((x) => x.at < at).at(-1)?.stop;

/** `at` 那一刻，這堂停著、也沒有他的補課 */
export const stoppedUnmadeAt = (l: LessonLog, studentId: string, at: string): boolean =>
  wasStoppedAt(l, at) && !l.makeups.some((m) => heldMakeup(m, studentId, at));

async function scanSessions(
  db: Queryable,
  input: ScanInput,
  only: 'all' | 'class_end',
): Promise<Scanned[]> {
  const { orgId } = input;
  const { rows: cand } = await db.query(
    `select s.id, s.class_id, to_char(s.start_time, 'HH24:MI') as start_time,
            s.session_date::text as session_date,
            coalesce((select sc.original_session_date::text from public.schedule_changes sc
                       where sc.session_id = s.id and sc.change_type = 'reschedule'
                         and sc.original_session_date is not null
                       order by sc.created_at, sc.id limit 1), s.session_date::text) as original,
            r.id as run_id, r.reopened_at is not null as reopened,
            ${MAKEUPS_SQL} as makeups,
            ${STOP_LOG_SQL}
       from public.sessions s
       join public.classes c on c.id = s.class_id and c.org_id = s.org_id
       left join public.class_end_runs r on r.id = (${CLASS_END_RUN_ID_SQL})
      where s.org_id = $1::uuid and s.makeup_for_session_id is null
        -- 調走、恢復上課、有名單的：沒勾到的人對他也是停課沒補（#3471）
        and ($5 or s.status = 'cancelled' or s.attendee_ids is not null)
        and ($2::uuid[] is null or s.class_id = any($2::uuid[]))
        and ($3::uuid[] is null or c.campus_id = any($3::uuid[]))
        and ($4::uuid[] is null or s.id = any($4::uuid[]))
        and not exists (select 1 from public.sessions m
                         where m.makeup_for_session_id = s.id and m.org_id = s.org_id
                           and m.status <> 'cancelled' and m.attendee_ids is null)
        and not exists (select 1 from public.schedule_changes sc
                         where sc.session_id = s.id and sc.change_type = 'creation')
      order by s.session_date, s.class_id, s.start_time, s.id`,
    [
      orgId,
      input.classIds ?? null,
      input.campusIds ?? null,
      input.sessionIds ?? null,
      input.taught ?? false,
    ],
  );
  // 收班取消、還沒重開的歸班結束名單（#3404），不在這裡
  const sessions = (cand as Candidate[]).filter((s) =>
    only === 'class_end' ? s.run_id && s.reopened : !s.run_id || s.reopened,
  );
  if (sessions.length === 0) return [];
  const classIds = [...new Set(sessions.map((s) => s.class_id))];

  const { rows: ended } = await db.query(
    `select id, class_id, end_date::text as end_date, class_end_date_before::text as end_before, created_at::text as run_at,
            reopened_at::text as reopened_at,
            (reopened_at at time zone 'Asia/Taipei')::date::text as reopened_on,
            (extract(epoch from reopened_at) * 1000)::float8 as reopened_ms
       from public.class_end_runs where org_id = $1::uuid and class_id = any($2::uuid[])`,
    [orgId, classIds],
  );
  const runs = ended as RunRow[];

  const { rows: ens } = await db.query(
    `select e.id, e.class_id, e.student_id, e.status::text as status, e.billing_mode::text as billing_mode,
            e.agreed_amount is not distinct from 0 as free, e.billable_from::text as billable_from,
            o.proration_basis = 'days' as by_days,
            e.effective_from::text as effective_from, e.effective_to::text as effective_to,
            to_char(e.last_day_until, 'HH24:MI') as last_day_until, e.created_at::text as created_at,
            c.end_date::text as class_end, ft.calendar_id, ${CLASS_END_COLUMNS_SQL},
            ${OTHER_ENROLLMENTS_SQL} as others
       from public.enrollments e
       join public.classes c on c.id = e.class_id
       join public.organizations o on o.id = e.org_id
       left join public.fee_templates ft on ft.id = e.fee_template_id
      where e.org_id = $1::uuid and e.class_id = any($2::uuid[]) and e.status <> 'void'
      order by e.id`,
    [orgId, classIds],
  );
  const enrollments = ens as EnrollmentRow[];
  if (enrollments.length === 0) return [];

  const calendars = [
    ...new Set(enrollments.flatMap((e) => (e.calendar_id ? [e.calendar_id] : []))),
  ];
  const { rows: bps } = calendars.length
    ? await db.query(
        `select id, calendar_id, name, start_date::text as start_date, end_date::text as end_date
           from public.billing_periods where org_id = $1::uuid and calendar_id = any($2::uuid[])`,
        [orgId, calendars],
      )
    : { rows: [] };
  const periods = bps as Array<{
    id: string;
    calendar_id: string;
    name: string;
    start_date: string;
    end_date: string;
  }>;

  const { rows: ws } = await db.query(
    `select enrollment_id, session_id, amount, source::text as source, decided_at is not null as decided,
            (${OPEN_CLASS_END_ROW}) as open,
            case when source = 'class_cancel' and keep_reason is not null then decided_at end as kept_at
       from public.session_waivers w
      where org_id = $1::uuid and enrollment_id = any($2::uuid[]) and session_id = any($3::uuid[])`,
    [orgId, enrollments.map((e) => e.id), sessions.map((s) => s.id)],
  );
  const waivers = new Map(
    (
      ws as Array<{
        enrollment_id: string;
        session_id: string;
        amount: number;
        source: string;
        decided: boolean;
        open: boolean;
        kept_at: Date | null;
      }>
    ).map((w) => [
      `${w.enrollment_id}|${w.session_id}`,
      { amount: w.amount, source: w.source, decided: w.decided, open: w.open, keptAt: w.kept_at },
    ]),
  );

  const { rows: items } = await db.query(
    `select ii.invoice_id, ii.enrollment_id, ii.period_month::text as period_month, ii.billing_period_id,
            bp.name as period_name, bp.start_date::text as period_start, bp.end_date::text as period_end,
            ii.amount, ii.billed_sessions is null as uncounted,
            -- 作廢重開的照第一張開帳的時間（#3501 重開照抄 priced_at）
            coalesce(ii.priced_at, i.created_at)::text as invoice_at,
            ii.suspended_session_ids as deducted
       from public.invoice_items ii join public.invoices i on i.id = ii.invoice_id
       left join public.billing_periods bp on bp.id = ii.billing_period_id
      where i.org_id = $1::uuid and i.voided_at is null and ii.type = 'tuition'
        and ii.enrollment_id = any($2::uuid[])
      order by invoice_at, ii.id`,
    [orgId, enrollments.map((e) => e.id)],
  );
  const tuition = items as Array<{
    invoice_id: string;
    enrollment_id: string;
    period_month: string | null;
    billing_period_id: string | null;
    period_name: string | null;
    period_start: string | null;
    period_end: string | null;
    amount: number;
    /** 開帳時數不出堂數（按天算） */
    uncounted: boolean;
    invoice_at: string;
    deducted: readonly string[] | null;
  }>;

  const recharged = new Set(
    (
      await laterRecharges(
        db,
        orgId,
        enrollments.map((e) => e.id),
      )
    ).map((x) => `${x.enrollmentId}|${x.tuitionInvoiceId}`),
  );

  const days = await classDays(db, { orgId, classIds });
  // 按天的要看整班的課有沒有被收班停著，不只 `sessions` 那幾堂
  const { rows: all } =
    runs.length > 0 && (enrollments.some((e) => e.by_days) || tuition.some((t) => t.uncounted))
      ? await db.query(
          `select s.class_id, ${STOP_LOG_SQL}
             from public.sessions s where s.org_id = $1::uuid and s.class_id = any($2::uuid[])`,
          [orgId, classIds],
        )
      : { rows: [] };
  const lessons = all as Array<StopLog & { class_id: string }>;
  const leaves = await makeupLeaves(db, { orgId, sessionIds: sessions.map((s) => s.id) });

  const cache = new Map<string, Promise<Map<string, PeriodSession[]>>>();
  const rowsOf = (classId: string, period: DateRange) => {
    const key = `${classId}|${period.start}|${period.end}`;
    if (!cache.has(key)) cache.set(key, periodSessions(db, { orgId, classIds: [classId], period }));
    return cache.get(key)!;
  };

  const out: Scanned[] = [];
  for (const s of sessions) {
    for (const e of enrollments.filter((x) => x.class_id === s.class_id)) {
      // 5.13 乙 4：收班取消的，報名現在還在才列（已退班、沒回來的只在班結束名單）
      if (s.run_id && (e.status === 'withdrawal' || e.status === 'suspended')) continue;
      // 看涵蓋那堂的學費單，不看現在的計費方式、是不是免收（#3697）。兩張都涵蓋取先開的，一堂一人一列
      const covering = tuition.filter((t) => {
        if (t.enrollment_id !== e.id) return false;
        const range = itemRange(t);
        return (
          !!range &&
          range.start <= s.original &&
          s.original <= range.end &&
          billedFrom(e, range) <= s.original
        );
      });
      const invoice = covering.find((t) => t.amount > 0);
      let period: DateRange;
      let billingMode: Undecided['billingMode'];
      let periodKey: string;
      let periodLabel: string;
      if (invoice) {
        period = itemRange(invoice)!;
        billingMode = invoice.period_month ? 'monthly' : 'period';
        periodKey = invoice.billing_period_id ?? s.original.slice(0, 7);
        periodLabel = invoice.period_name ?? monthLabel(s.original);
      } else {
        // 只有 0 元學費單：沒收過錢。還沒有帳單的，照現在的方式，從它的起算日起才列
        if (covering.length > 0 || e.free || s.original < e.billable_from) continue;
        if (e.billing_mode === 'session_pack') continue;
        billingMode = e.billing_mode;
        if (billingMode === 'monthly') {
          period = monthRange(s.original);
          periodKey = s.original.slice(0, 7);
          periodLabel = monthLabel(s.original);
        } else {
          const bp = periods.find(
            (p) =>
              p.calendar_id === e.calendar_id &&
              p.start_date <= s.original &&
              s.original <= p.end_date,
          );
          if (!bp) continue;
          period = { start: bp.start_date, end: bp.end_date };
          periodKey = bp.id;
          periodLabel = bp.name;
        }
      }
      // 開帳時已經因為停權扣掉的堂（#3455）：沒收過錢，再問會退第二次。照原價開的沒記，照列
      if (invoice?.deducted?.includes(s.id)) continue;
      // 整期都在開課日以前（班延期）：那期不開帳，沒有錢可退，延期改期另外處理（#3529 第 5 點）。
      // 只看整期：10/1 停課沒補、10/8 才開課，同一期照收，那堂仍要問
      if (notOpenYet(days.get(s.class_id) ?? null, period)) continue;
      const own = ((await rowsOf(s.class_id, period)).get(s.class_id) ?? []).find(
        (p) => p.sessionId === s.id,
      );
      // 有補課名單的逐人看：排到他的算補到，沒排他的仍要問（#3471）
      const leave = leaves.get(`${s.id}|${e.student_id}`);
      const row = own && forStudent(own, leave ? null : e.student_id);
      if (!row) continue;
      if (
        !input.taught &&
        !input.arranged &&
        row.state !== 'cancelled' &&
        row.state !== 'class_ended'
      )
        continue;
      // 收班取消（已重開）照停課沒補判這人該不該付；payableSessions 本身不改（開帳分母靠它）
      // 名單上面已經看過：留著的話 payableSessions 會再判一次、又變回收班取消（補課沒排他的漏列，#3697）
      const asCancelled: PeriodSession = {
        ...row,
        state: 'cancelled',
        actualDate: null,
        attendeeIds: null,
      };
      const owes = (as: PeriodSession) =>
        payableSessions(
          [as],
          {
            studentId: e.student_id,
            effectiveFrom: billedFrom(e, period),
            effectiveTo: e.effective_to,
            lastDayUntil: e.last_day_until,
            createdAt: new Date(e.created_at).toISOString(),
            classEndDate: e.class_end,
            classEnd: classEndOf(e),
            others: otherEnrollmentsOf(e.others),
            billedAt: invoice?.invoice_at,
          },
          period,
        )[0]!.payable;
      const payable = owes(input.arranged ? row : asCancelled);
      const before = s.makeups.filter((m) => !input.joined?.includes(m.id));
      const heldAt = (at: string) => before.filter((m) => heldMakeup(m, e.student_id, at));
      const owesMakeup = (m: MakeupLog) =>
        owes({ ...asCancelled, state: 'made_up', actualDate: m.date, startTime: m.start });
      // 按堂：開帳那一刻補課還在、名單上有他，那張帳單就收了這堂
      const billedMakeup =
        !!invoice &&
        !e.by_days &&
        !invoice.uncounted &&
        heldAt(invoice.invoice_at).some(owesMakeup);
      const run = runs.find((r) => r.id === s.run_id);
      const issued = invoice?.invoice_at;
      const byDays = e.by_days || !!invoice?.uncounted;
      // 開帳以前收過、那堂落在停著那段（或開帳時還沒恢復）的收班：按天算也沒收到它。收兩次的班逐次看
      const stops = runs.filter(
        (r) =>
          r.class_id === s.class_id &&
          !!issued &&
          r.run_at <= issued &&
          s.original > r.end_date &&
          (!r.reopened_at || r.reopened_at > issued || s.original < r.reopened_on!),
      );
      const stillClosed = stops.find((r) => !r.reopened_at || r.reopened_at > issued!);
      // 那堂在他的最後上課日以後，但排過補課、照補課那天算他要付：收過又沒補到的要列（#3743）。
      // 只看開帳那刻班就停著的：開帳後才退班、才收班的，退班結算與班結束名單會問這堂，這裡再列會退兩次
      const lostMakeup =
        !payable &&
        !input.arranged &&
        !s.run_id &&
        !!invoice &&
        !!stillClosed &&
        (billedMakeup ||
          (recharged.has(`${e.id}|${invoice.invoice_id}`) && s.makeups.some(owesMakeup)));
      if (!payable && !lostMakeup) continue;
      const stoppedRun = issued && !byDays ? stoppedAt(s, runs, issued) : undefined;
      // 按天看那張帳單的天數有沒有含那天；按堂看開帳時那堂或那班是不是停著，跟現在的狀態無關（#3723）。單獨停課的本來就收
      const opened = days.get(s.class_id)?.start ?? period.start;
      const counted = byDays
        ? !issued ||
          !unbilledByDays(
            s.original,
            opened > period.start ? opened : period.start,
            runs.filter((r) => r.class_id === s.class_id),
            lessons.filter((l) => l.class_id === s.class_id),
            issued,
          )
        : billedMakeup || (!stoppedRun && !stillClosed);
      const billed = (!run || !!issued) && counted;
      // 收兩次班的，看開帳時停著它的那一次：排回後又被第二次收班停掉的，也是第一次停著時沒收到（#3729）
      const stop = stoppedRun ?? stillClosed ?? run ?? stops[0];
      let missed: Scanned['missed'] = null;
      // 班還沒恢復的，排好補課才知道他上得到（#3743）
      const known = stop?.reopened_at || input.arranged;
      if (lostMakeup && counted && !billedMakeup) continue;
      if (stop && known && !lostMakeup && issued && !billed && issued > stop.run_at) {
        // 收班前先調到恢復日以後的，看調去的那天：恢復那則講過了
        const late = s.original > s.session_date ? s.original : s.session_date;
        // 排補課時才問：恢復那則講過他沒有。當時補課還在、名單上有他，或沒勾他回來而那堂在他最後上課日以後，都沒講過
        const untold =
          input.arranged &&
          !!stop.reopened_at &&
          (heldAt(stop.reopened_at).length > 0 ||
            (!!e.enrollment_end_snapshots &&
              e.effective_to !== null &&
              s.original > e.effective_to));
        if (stop.reopened_at && issued <= stop.reopened_at && late >= stop.reopened_on! && !untold)
          missed = 'reopened';
        else missed = 'back';
      }
      out.push({
        sessionId: s.id,
        classId: s.class_id,
        sessionDate: s.session_date,
        date: s.original,
        startTime: s.start_time,
        enrollmentId: e.id,
        studentId: e.student_id,
        billingMode,
        invoiceId: invoice?.invoice_id ?? null,
        source: s.run_id ? 'class_end' : 'cancel',
        periodKey,
        periodLabel,
        makeupSessionId: leave?.makeupSessionId ?? null,
        makeupLeaveAt: leave?.leaveAt.toISOString() ?? null,
        waiver: waivers.get(`${e.id}|${s.id}`) ?? null,
        invoiceIssuedBeforeClassEnd: !!run && !!issued && issued < run.run_at,
        billed,
        maybePaid: !billed && !!invoice && recharged.has(`${e.id}|${invoice.invoice_id}`),
        missed,
        classEndedOn: stop?.end_date ?? null,
        reopenedMs: stop?.reopened_ms ?? null,
        actualDate: row.actualDate,
      });
    }
  }
  return out;
}

/** 一張帳單現在的應收、已繳（送出時比對，不同就 409） */
export interface InvoiceMoney {
  readonly total: number;
  readonly netPaid: number;
}

export async function invoiceMoney(
  db: Queryable,
  orgId: string,
  invoiceIds: readonly string[],
): Promise<Map<string, InvoiceMoney>> {
  if (invoiceIds.length === 0) return new Map();
  const { rows } = await db.query(
    `select i.id,
            coalesce((select sum(ii.amount) from public.invoice_items ii where ii.invoice_id = i.id), 0)::int as total,
            coalesce((select sum(case when p.kind = 'refund' then -p.amount else p.amount end)
                        from public.payment_records p where p.invoice_id = i.id), 0)::int as net_paid
       from public.invoices i where i.org_id = $1::uuid and i.id = any($2::uuid[])`,
    [orgId, invoiceIds],
  );
  return new Map(
    (rows as Array<{ id: string; total: number; net_paid: number }>).map((r) => [
      r.id,
      { total: r.total, netPaid: r.net_paid },
    ]),
  );
}

export type DecisionError =
  /** 這人這堂已經不是還沒決定（別人剛存過、補課排了、退班了…） */
  | { code: 'STALE'; enrollmentId: string; sessionId: string }
  /** 應收或已繳變了（視窗開著時有人收款或改帳） */
  | { code: 'MONEY_CHANGED'; enrollmentId: string; invoiceId: string }
  | { code: 'AMOUNT_EXCEEDS'; enrollmentId: string; invoiceId: string; left: number }
  /** 金額比勾的堂數少：有堂會分到 0＝「照收」 */
  | { code: 'AMOUNT_TOO_SMALL'; enrollmentId: string; invoiceId: string }
  /** 還沒開帳的不能選退（開帳後才能填） */
  | { code: 'NO_INVOICE'; enrollmentId: string }
  | { code: 'WRONG_INVOICE'; enrollmentId: string; invoiceId: string };

export class DecisionRejected extends Error {
  constructor(readonly detail: DecisionError) {
    super(detail.code);
  }
}

export interface RefundRow {
  readonly enrollmentId: string;
  readonly invoiceId: string;
  readonly sessionIds: readonly string[];
  readonly amount: number;
  readonly expected: InvoiceMoney;
}

export interface KeepRow {
  readonly enrollmentId: string;
  readonly sessionIds: readonly string[];
}

export interface DecisionResult {
  /** 這幾堂還剩幾位沒決定（前端問「還有 N 位沒決定〔繼續處理〕」） */
  readonly left: number;
  readonly activated: ReadonlyArray<{
    invoiceId: string;
    actionId: string;
    activated: readonly ActivatedRow[];
    completed: readonly ChangedRow[];
  }>;
}

/**
 * 存退錢或不退：整批全存或全不存（任何一列不成立就丟 DecisionRejected，呼叫端的交易 rollback）。
 * 鎖序同 #3434：先帳單 order by id、再報名 order by id。
 */
export async function saveDecisionsInTx(
  db: PoolClient,
  input: {
    orgId: string;
    userId: string;
    /** 稽核的顯示名（補課請假後重新決定要先拿掉舊的不退，#3624） */
    userName: string | null;
    reason: string;
    today: string;
    campusIds?: readonly string[] | null;
  } & (
    { choice: 'refund'; rows: readonly RefundRow[] } | { choice: 'keep'; rows: readonly KeepRow[] }
  ),
): Promise<DecisionResult> {
  const { orgId, userId } = input;
  const invoiceIds =
    input.choice === 'refund' ? [...new Set(input.rows.map((r) => r.invoiceId))].sort() : [];
  if (invoiceIds.length) {
    await db.query(
      'select 1 from public.invoices where org_id = $1 and id = any($2::uuid[]) order by id for update',
      [orgId, invoiceIds],
    );
  }
  const enrollmentIds = [...new Set(input.rows.map((r) => r.enrollmentId))].sort();
  await db.query(
    'select 1 from public.enrollments where org_id = $1 and id = any($2::uuid[]) order by id for update',
    [orgId, enrollmentIds],
  );

  const sessionIds = [...new Set(input.rows.flatMap((r) => r.sessionIds))];
  // 那堂正在恢復上課：等它做完再判斷，才不會在有上的課留下決定（#3469）
  await db.query(
    'select 1 from public.sessions where org_id = $1 and id = any($2::uuid[]) order by id for share',
    [orgId, sessionIds],
  );
  const pending = await undecidedSessions(db, { orgId, sessionIds, campusIds: input.campusIds });
  const find = (enrollmentId: string, sessionId: string) =>
    pending.find((p) => p.enrollmentId === enrollmentId && p.sessionId === sessionId);
  for (const r of input.rows) {
    for (const sid of r.sessionIds) {
      if (!find(r.enrollmentId, sid))
        throw new DecisionRejected({ code: 'STALE', enrollmentId: r.enrollmentId, sessionId: sid });
    }
  }

  // 不退之後才對補課請假、又問了一次的：舊的那列先拿掉，下面才寫得進新的決定
  for (const r of input.rows) {
    const again = r.sessionIds.filter((sid) => find(r.enrollmentId, sid)!.makeupLeaveAt);
    if (again.length > 0)
      await clearKeepsInTx(db, {
        orgId,
        sessionIds: again,
        enrollmentIds: [r.enrollmentId],
        audit: { userId, userName: input.userName, note: '補課請假，重新決定' },
      });
  }

  const activated: Array<DecisionResult['activated'][number]> = [];
  if (input.choice === 'refund') {
    const money = await invoiceMoney(db, orgId, invoiceIds);
    for (const r of input.rows) {
      const e = { enrollmentId: r.enrollmentId, invoiceId: r.invoiceId };
      for (const sid of r.sessionIds) {
        const p = find(r.enrollmentId, sid)!;
        if (!p.invoiceId)
          throw new DecisionRejected({ code: 'NO_INVOICE', enrollmentId: r.enrollmentId });
        if (p.invoiceId !== r.invoiceId)
          throw new DecisionRejected({ code: 'WRONG_INVOICE', ...e });
      }
      const m = money.get(r.invoiceId);
      if (!m || m.total !== r.expected.total || m.netPaid !== r.expected.netPaid)
        throw new DecisionRejected({ code: 'MONEY_CHANGED', ...e });
    }
    // 同一張帳單上的幾列（兩班）先後寫，上限每列各自用寫之前的剩下學費
    for (const r of input.rows) {
      const e = { enrollmentId: r.enrollmentId, invoiceId: r.invoiceId };
      const left = await classFeeLeft(db, { orgId, ...e });
      if (r.amount > left) throw new DecisionRejected({ code: 'AMOUNT_EXCEEDS', ...e, left });
      if (r.amount < r.sessionIds.length)
        throw new DecisionRejected({ code: 'AMOUNT_TOO_SMALL', ...e });
      const actionId = await writeRefundInTx(db, { orgId, userId, reason: input.reason, row: r });
      const after = await invoiceMoney(db, orgId, [r.invoiceId]);
      const now = after.get(r.invoiceId)!;
      // 少收到付清：同收款付清，報名轉正式、申請完成（同 #3434 commitRefundInTx）
      if (
        now.netPaid >= now.total &&
        money.get(r.invoiceId)!.netPaid < money.get(r.invoiceId)!.total
      ) {
        const act = await activatePendingOnInvoice(db, orgId, r.invoiceId, input.today);
        const done = await completeRequestsOnInvoice(db, orgId, r.invoiceId);
        if (act.length || done.length)
          activated.push({ invoiceId: r.invoiceId, actionId, activated: act, completed: done });
      }
    }
  } else {
    for (const r of input.rows) {
      for (const sid of r.sessionIds) {
        const p = find(r.enrollmentId, sid)!;
        const { rowCount } = await db.query(
          `insert into public.session_waivers as w (org_id, enrollment_id, session_id, source, amount,
                                                    invoice_id, reason, keep_reason, created_by,
                                                    decided_at, decided_by)
           values ($1, $2, $3, 'class_cancel', 0, $4, $5, $5, $6, now(), $6)
           ${TAKE_OVER_CLASS_END}`,
          [orgId, r.enrollmentId, sid, p.invoiceId, input.reason, userId],
        );
        if (!rowCount)
          throw new DecisionRejected({
            code: 'STALE',
            enrollmentId: r.enrollmentId,
            sessionId: sid,
          });
      }
    }
  }

  const left = (await undecidedSessions(db, { orgId, sessionIds, campusIds: input.campusIds }))
    .length;
  return { left, activated };
}

/**
 * 收班時系統寫的列（`OPEN_CLASS_END_ROW`）還佔著那堂：班重開後在停課名單決定就蓋掉它（寫法同 #3455 的退費）。
 * 別種已經有的列不蓋：一列都沒寫＝那堂剛被別的不收佔走（真的同時存），呼叫端回 STALE。
 * 補收過的清掉 recharged_*：留著的話這筆退錢之後撤不回（refund-revoke 看到 recharged_at 就擋）。
 * 曾經補收過仍查得到：帳單上 waiver_role='recharge' 的正明細（備註寫那堂）與補收的稽核紀錄。
 */
export const TAKE_OVER_CLASS_END = `on conflict (enrollment_id, session_id) where session_id is not null do update
     set source = excluded.source, amount = excluded.amount, invoice_id = excluded.invoice_id,
         adjustment_item_id = excluded.adjustment_item_id, refund_action_id = excluded.refund_action_id,
         reason = excluded.reason, keep_reason = excluded.keep_reason, created_by = excluded.created_by,
         decided_at = excluded.decided_at, decided_by = excluded.decided_by,
         recharged_at = null, recharged_by = null
     where ${OPEN_CLASS_END_ROW}
   returning w.id`;

/**
 * 一位學生在一張帳單上退一筆：退費動作（只減帳單、不記退款：錢不會自動退）＋一筆少收負明細＋
 * 勾的堂各一列（金額照 splitAmount 平均分）。#3434 的撤回（revokeRefundInTx）認得這個形狀。
 */
async function writeRefundInTx(
  db: PoolClient,
  input: { orgId: string; userId: string; reason: string; row: RefundRow },
): Promise<string> {
  const { orgId, userId, row } = input;
  const { rows: dates } = await db.query<{ id: string; d: string }>(
    `select id, to_char(session_date, 'FMMM/FMDD') as d from public.sessions
      where org_id = $1 and id = any($2::uuid[]) order by session_date, id`,
    [orgId, row.sessionIds],
  );
  const { actionId, itemId } = await writeLowerInTx(db, {
    orgId,
    userId,
    invoiceId: row.invoiceId,
    enrollmentId: row.enrollmentId,
    reason: 'sessions',
    note: input.reason,
    amount: row.amount,
    label: `停課沒補課退費（少收 ${row.amount.toLocaleString('en-US')} 元，${dates.map((d) => d.d).join('、')} 停課）`,
    waive: true,
  });
  const shares = splitAmount(
    row.amount,
    dates.map(() => 1),
  );
  for (const [i, d] of dates.entries()) {
    const { rowCount } = await db.query(
      `insert into public.session_waivers as w (org_id, enrollment_id, session_id, source, amount,
                                                invoice_id, adjustment_item_id, refund_action_id, reason,
                                                created_by, decided_at, decided_by)
       values ($1, $2, $3, 'class_cancel', $4, $5, $6, $7, $8, $9, now(), $9)
       ${TAKE_OVER_CLASS_END}`,
      [
        orgId,
        row.enrollmentId,
        d.id,
        shares[i],
        row.invoiceId,
        itemId,
        actionId,
        input.reason,
        userId,
      ],
    );
    // 帳單已經減了、這堂卻被別的不收佔走：整筆退回（交易 rollback）
    if (!rowCount)
      throw new DecisionRejected({
        code: 'STALE',
        enrollmentId: row.enrollmentId,
        sessionId: d.id,
      });
  }
  return actionId;
}

/** 拿掉不退時寫進稽核的「誰、為什麼」（#3624）：改選是使用者填的原因，補課三條與重新決定是系統句 */
export interface KeepUndoAudit {
  readonly userId: string;
  readonly userName: string | null;
  readonly note: string;
  /** 排到哪一堂補課（補課三條才有） */
  readonly makeupSessionId?: string | null;
}

/**
 * 只減帳單、不記退款（錢不會自動退）的那一半：一筆退費動作＋一筆少收負明細（`amount` 0 時不寫明細）。
 * 停課名單的退錢（再加每堂一列 `session_waivers`）與刪課的課表更正（#3481，不寫那一列）共用。
 * `waive`：家長頁寫「沒上的課」；課表更正不帶，標題看 note（`invoiceItemLabel`）。
 */
export async function writeLowerInTx(
  db: PoolClient,
  input: {
    readonly orgId: string;
    readonly userId: string;
    readonly invoiceId: string;
    readonly enrollmentId: string | null;
    readonly reason: 'sessions' | 'schedule_fix';
    readonly note: string;
    readonly amount: number;
    readonly label: string;
    readonly waive?: boolean;
  },
): Promise<{ actionId: string; itemId: string | null }> {
  const { rows: act } = await db.query<{ id: string }>(
    `insert into public.refund_actions (org_id, invoice_id, enrollment_id, reason, payment_id, amount, note, created_by)
     values ($1, $2, $3, $4::public.refund_reason, null, 0, $5, $6) returning id`,
    [input.orgId, input.invoiceId, input.enrollmentId, input.reason, input.note, input.userId],
  );
  const actionId = act[0]!.id;
  if (input.amount <= 0) return { actionId, itemId: null };
  const { rows: it } = await db.query<{ id: string }>(
    `insert into public.invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role, refund_action_id)
     values ($1, $2, 'adjustment', $3, $4, $5::public.waiver_item_role, $6) returning id`,
    [
      input.invoiceId,
      input.enrollmentId,
      -input.amount,
      input.label,
      input.waive ? 'waive' : null,
      actionId,
    ],
  );
  return { actionId, itemId: it[0]!.id };
}

/**
 * 拿掉「不退（照收）」的決定，這幾堂回到還沒決定。改選（`DELETE /keeps`）、排了補課（#3471）、
 * 補課請假後重新決定、那堂恢復上課（#3469）共用；回真的拿掉的那幾列。
 *
 * 稽核在**同一筆交易**、一堂一筆（#3624）：原本那句不退原因、誰哪天選的只有被刪的這列有，
 * 寫失敗就整筆不刪（照 period-moves，不走寫失敗只印警告的 logAudit）。
 * `resource_type`＝enrollment：報名列沒刪，trigger 反查得到分校。`campusIds`＝null 或沒給不限分校
 */
export async function clearKeepsInTx(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly sessionIds: readonly string[];
    /** 沒給＝這幾堂的所有人 */
    readonly enrollmentIds?: readonly string[];
    readonly campusIds?: readonly string[] | null;
    readonly audit: KeepUndoAudit;
  },
): Promise<Array<{ enrollmentId: string; sessionId: string }>> {
  const { rows } = await db.query(
    `delete from public.session_waivers w
      using public.enrollments e, public.classes cl
      where w.org_id = $1 and w.session_id = any($3::uuid[])
        and ($2::uuid[] is null or w.enrollment_id = any($2::uuid[]))
        and w.source = 'class_cancel' and w.keep_reason is not null
        and e.id = w.enrollment_id and cl.id = e.class_id
        and ($4::uuid[] is null or cl.campus_id = any($4::uuid[]))
      returning w.enrollment_id, w.session_id, w.keep_reason,
                -- 沒有 decided_*＝沿用建立的人與時間（20261227062524）
                coalesce(w.decided_by, w.created_by) as decided_by,
                coalesce(w.decided_at, w.created_at)::text as decided_at`,
    [input.orgId, input.enrollmentIds ?? null, input.sessionIds, input.campusIds ?? null],
  );
  const removed = rows as Array<{
    enrollment_id: string;
    session_id: string;
    keep_reason: string;
    decided_by: string | null;
    decided_at: string | null;
  }>;
  const { audit } = input;
  for (const r of removed)
    await db.query(
      `insert into public.audit_logs
         (org_id, user_id, user_name, resource_type, resource_id, resource_name, action, details)
       values ($1::uuid, $2, $3, 'enrollment', $4, null, 'cancelled_unmade_keep_undo', $5::jsonb)`,
      [
        input.orgId,
        audit.userId,
        audit.userName,
        r.enrollment_id,
        JSON.stringify({
          sessionIds: [r.session_id],
          note: audit.note,
          keepReason: r.keep_reason,
          decidedBy: r.decided_by,
          decidedAt: r.decided_at,
          ...(audit.makeupSessionId ? { makeupSessionId: audit.makeupSessionId } : {}),
        }),
      ],
    );
  return removed.map((r) => ({ enrollmentId: r.enrollment_id, sessionId: r.session_id }));
}
