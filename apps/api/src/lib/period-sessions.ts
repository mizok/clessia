/**
 * 「這期的堂」：開帳、首張帳單、報名試算、續課預估、退班結算共用同一份（#3480，#3472 Q6）。
 *
 * - 分母＝列數：**停課的留在分母**（一堂 375＝3,000÷8，有停課也不變成 429）。
 * - 歸期看**原本那天**：調過課的取最早那筆 reschedule 的 `original_session_date`（定案⑨第 2 條）；
 *   所以 1/27 調到 2/3 的那堂算 1 月，不能只用 `session_date` 撈範圍。
 * - 停課已補的跟補課合成一列（`made_up`），補課不另成一列；純加課（`creation` 且不是補課）不回。
 * - 這支不看學生；這位學生要付哪幾堂由 `payableSessions` 判。
 *
 * 規則全文：kb/wiki/rules/billing-rules.md「這期的堂」。
 */
import { buildSessionGenerationPlan } from '../domain/session-assignment/session-generation-planner';
import type { Queryable } from './identity-sql';
import type { DateRange } from './proration';
import {
  coversSession,
  endedWithClassBefore,
  isOnAttendeeList,
  leftWithClass,
  OTHER_ENROLLMENTS_SQL,
  otherEnrollmentsOf,
  pauseOn,
  type ClassEndMark,
  type EnrollmentRangeRow,
  type EnrollmentSpan,
} from './session-roster';
import { coveredThrough, SESSIONS_THROUGH_SQL, type ScheduleRange } from './schedule-effective';
import { addDaysToDateString } from './taipei-date';

export type PeriodSessionState = 'held' | 'moved' | 'cancelled' | 'made_up' | 'class_ended';

export interface PeriodSession {
  /** 停課＝停掉那堂；調走＝同一列。「不收」紀錄（session_waivers）寫這個 */
  readonly sessionId: string;
  /** 歸期與分母用 */
  readonly originalDate: string;
  /** 有沒有上到、還沒到。停課已補＝補課那堂；停課沒補、收班取消＝null */
  readonly actualDate: string | null;
  readonly startTime: string | null;
  readonly state: PeriodSessionState;
  /** 最近一次停課的時間（ISO）；沒有異動紀錄的退回那堂最後修改時間 */
  readonly cancelledAt: string | null;
  /** 查出席／名單看這一堂：已補＝補課那堂，停課沒補＝null，其餘＝sessionId */
  readonly takenSessionId: string | null;
  /** 要看的那堂（`takenSessionId`）的名單（`sessions.attendee_ids`，#3471）；沒補、或沒有名單＝null */
  readonly attendeeIds: readonly string[] | null;
  /** 原本那堂是收班取消的（不管後來有沒有補）。`state` 是全班的；沒排進補課的人要看這個 */
  readonly classEndCancelled: boolean;
  /** 誰以試聽身分上這堂（或它的補課那堂）：試聽費已經收了，那堂不算進他的學費（#3489）。`at`＝什麼時候排的 */
  readonly trials: readonly OwnTrial[];
}

interface OwnTrial {
  readonly studentId: string;
  readonly at: string;
}

/**
 * 班期內跨月調課（1/27 調到 2/3，班沒結束）也照原本那天歸期（計畫席 12-26，擁有者知會、可否決）。
 * 改成 false＝只有調到班結束後的才照原本那天，班期內的照新的那天。
 */
export const MOVED_WITHIN_TERM_BY_ORIGINAL_DATE = true;

interface Row {
  id: string;
  class_id: string;
  session_date: string;
  start_time: string;
  status: string;
  first_original: string | null;
  cancelled_at: string | null;
  class_end_date: string | null;
  class_end_cancelled: boolean;
  makeup_id: string | null;
  makeup_date: string | null;
  makeup_start: string | null;
  attendee_ids: string[] | null;
  makeup_attendees: string[] | null;
  trials: OwnTrial[] | null;
}

/**
 * 這堂是哪一次收班取消的（SQL，`s`＝sessions；回 `class_end_runs.id`，不是收班取消＝null）。
 * 收班時補建的看 `class_end_run_id`（沒有課務異動紀錄；復課時觸發器清掉）；其餘看最近一次停課是不是收班那批，
 * 不用日期猜（反方席 12-26，原 #3469）。要比班級：批次停用好幾班會共用一個 batch_id（n1、n2 12-26）。n1 #3469、n7 #3471 用同一份
 */
export const CLASS_END_RUN_ID_SQL = `case when s.status = 'cancelled' then coalesce(s.class_end_run_id, (
  select r.id
    from (select sc.org_id, sc.batch_id from public.schedule_changes sc
           where sc.session_id = s.id and sc.change_type = 'cancellation'
           order by sc.created_at desc, sc.id desc limit 1) latest
    join public.class_end_runs r on r.org_id = latest.org_id and r.class_id = s.class_id
                                and r.batch_id = latest.batch_id
   limit 1)) end`;

/** 排定或上完的試聽（SQL，`ts`＝trial_sessions，`$1` 機構）；同堂數制 `NOT_OWN_TRIAL_SQL`（R35） */
const TRIALS_FROM_SQL = `public.trial_sessions ts
  join public.trial_requests tr on tr.id = ts.trial_request_id
   and tr.org_id = $1::uuid and tr.status in ('scheduled', 'completed')`;

/**
 * 這堂是單獨加開的（SQL，`s`＝sessions）：有「加開」的課務異動。不看 `schedule_id`，刪掉固定課表後會變空。
 * 學費的分母不算它；也只有它能指定為補課（#3471）
 */
export const SINGLY_ADDED_SQL = `exists (select 1 from public.schedule_changes sc
   where sc.session_id = s.id and sc.change_type = 'creation')`;

/** 一班一期一份（多班一次撈，回 classId → 那班的堂，依原本日期排） */
export async function periodSessions(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly classIds: readonly string[];
    readonly period: DateRange;
  },
): Promise<Map<string, PeriodSession[]>> {
  const out = new Map<string, PeriodSession[]>();
  if (input.classIds.length === 0) return out;
  const { rows } = await db.query(
    `select s.id, s.class_id, s.session_date::text as session_date,
            to_char(s.start_time, 'HH24:MI') as start_time, s.status::text as status,
            (select sc.original_session_date::text from public.schedule_changes sc
              where sc.session_id = s.id and sc.change_type = 'reschedule'
                and sc.original_session_date is not null
              order by sc.created_at, sc.id limit 1) as first_original,
            case when s.status = 'cancelled' then coalesce(
              (select max(sc.created_at) from public.schedule_changes sc
                where sc.session_id = s.id and sc.change_type = 'cancellation'),
              case when s.class_end_run_id is not null then s.created_at end,
              s.updated_at) end as cancelled_at,
            c.end_date::text as class_end_date,
            (${CLASS_END_RUN_ID_SQL}) is not null as class_end_cancelled,
            m.id as makeup_id, m.session_date::text as makeup_date,
            to_char(m.start_time, 'HH24:MI') as makeup_start,
            s.attendee_ids, m.attendee_ids as makeup_attendees,
            (select json_agg(json_build_object('studentId', tr.student_id, 'at', ts.created_at))
               from ${TRIALS_FROM_SQL} where ts.session_id in (s.id, m.id)) as trials
       from public.sessions s
       join public.classes c on c.id = s.class_id and c.org_id = s.org_id
       left join public.sessions m
         on m.makeup_for_session_id = s.id and m.org_id = s.org_id and m.status <> 'cancelled'
      where s.org_id = $1::uuid and s.class_id = any($2::uuid[])
        and s.makeup_for_session_id is null
        -- 純加課不算：沒有對應原本哪一堂的單堂加開（補課已經在上面排除）
        and not ${SINGLY_ADDED_SQL}
        and (s.session_date between $3::date and $4::date
             or exists (select 1 from public.schedule_changes sc
                         where sc.session_id = s.id and sc.change_type = 'reschedule'
                           and sc.original_session_date between $3::date and $4::date))`,
    [input.orgId, [...input.classIds], input.period.start, input.period.end],
  );
  for (const r of rows as Row[]) {
    const originalDate = originalDateOf(r);
    if (originalDate < input.period.start || originalDate > input.period.end) continue;
    const list = out.get(r.class_id) ?? [];
    list.push(toPeriodSession(r, originalDate));
    out.set(r.class_id, list);
  }
  for (const list of out.values()) {
    list.sort(
      (a, b) =>
        a.originalDate.localeCompare(b.originalDate) || a.sessionId.localeCompare(b.sessionId),
    );
  }
  return out;
}

/** 開帳數堂用的一堂：還沒產生的課沒有 id */
export type CountedSession = Omit<PeriodSession, 'sessionId'> & {
  readonly sessionId: string | null;
  /** 還沒產生的課才給：停權看下課時刻（#3455） */
  readonly endTime?: string;
};

/** 開帳用的一班一期（`billableSessions`） */
export interface BillableSessions {
  /** 已經產生的課＋照固定課表數的（`sessionId` 是 null） */
  readonly rows: readonly CountedSession[];
  /** 排過一段，但後面 7 天以上沒有固定課表：數不出來，整班這期照天數 */
  readonly openEnded: boolean;
  /** 這期有試聽的那幾天（按天折算用） */
  readonly trialDays: readonly TrialDay[];
}

export interface TrialDay extends OwnTrial {
  readonly date: string;
}

/** 哪幾天有人試聽（按天折算用）。直接看那堂上課的日子，不經過「這期的堂」：加開的堂也能排試聽。停課的照算：學費本來就沒收那堂 */
export async function trialDaysOf(
  db: Queryable,
  { orgId, classIds, period }: Parameters<typeof periodSessions>[1],
): Promise<Map<string, TrialDay[]>> {
  const out = new Map<string, TrialDay[]>();
  if (classIds.length === 0) return out;
  const { rows } = await db.query(
    `select s.class_id, tr.student_id as "studentId", s.session_date::text as date, ts.created_at as at
       from ${TRIALS_FROM_SQL}
       join public.sessions s on s.id = ts.session_id and s.org_id = tr.org_id
      where s.class_id = any($2::uuid[]) and s.session_date between $3::date and $4::date`,
    [orgId, [...classIds], period.start, period.end],
  );
  for (const r of rows as Array<{ class_id: string; studentId: string; date: string; at: Date }>) {
    const day = { studentId: r.studentId, date: r.date, at: new Date(r.at).toISOString() };
    out.set(r.class_id, [...(out.get(r.class_id) ?? []), day]);
  }
  return out;
}

/**
 * 開帳用的「這期的堂」：`periodSessions`＋固定課表上有、但還沒產生的課（#3501）。
 * 期繳常只先排第一個月；不補的話第二個月才插班的人會數成「4 堂中 0 堂」，開 0 元。
 *
 * 從「課已經排到的那天」（`SESSIONS_THROUGH_SQL`，#3459）的隔天、期初、班開始日最晚的那天補到期末或班結束日：
 * 排到的那天以前沒有的課是刻意不上（例如放假），不補。還沒排到的日子不知道哪天放假，照課表算。
 * 只拿來數，不寫進資料庫。
 */
export async function billableSessions(
  db: Queryable,
  input: Parameters<typeof periodSessions>[1],
): Promise<Map<string, BillableSessions>> {
  const generated = await periodSessions(db, input);
  const trials = await trialDaysOf(db, input);
  const out = new Map<string, BillableSessions>(
    [...new Set([...generated.keys(), ...trials.keys()])].map((classId) => [
      classId,
      {
        rows: generated.get(classId) ?? [],
        openEnded: false,
        trialDays: trials.get(classId) ?? [],
      },
    ]),
  );
  if (input.classIds.length === 0) return out;
  const { rows } = await db.query(
    `select c.id as class_id, slot.weekday, slot.effective_from::text as effective_from,
            slot.effective_to::text as effective_to,
            to_char(slot.start_time, 'HH24:MI') as start_time, to_char(slot.end_time, 'HH24:MI') as end_time,
            r.fill_from::text as fill_from, r.fill_to::text as fill_to
       from public.classes c
       cross join lateral (select greatest(${SESSIONS_THROUGH_SQL} + 1, $3::date, c.start_date) as fill_from,
                                  least(c.end_date, $4::date) as fill_to) r
       left join public.schedules slot on slot.class_id = c.id
      where c.org_id = $1::uuid and c.id = any($2::uuid[]) and r.fill_from <= r.fill_to`,
    [input.orgId, [...input.classIds], input.period.start, input.period.end],
  );
  for (const [classId, slots] of groupByClass(rows as UnscheduledRow[])) {
    const { fill_from: from, fill_to: to } = slots[0]!;
    const schedules = slots.flatMap((r) =>
      r.weekday === null
        ? []
        : {
            id: '',
            weekday: r.weekday,
            startTime: r.start_time,
            endTime: r.end_time,
            teacherId: null,
            effectiveFrom: r.effective_from,
            effectiveTo: r.effective_to,
          },
    );
    const before = generated.get(classId) ?? [];
    const trialDays = trials.get(classId) ?? [];
    const covered = coveredThrough(schedules, from, to) ?? addDaysToDateString(from, -1);
    if (addDaysToDateString(covered, OPEN_ENDED_DAYS) <= to) {
      // 一堂都沒排過的班維持沒有堂數（照天數、寫「還沒排課」）
      out.set(classId, { rows: before, openEnded: before.length > 0, trialDays });
      continue;
    }
    const { preview } = buildSessionGenerationPlan({
      orgId: input.orgId,
      classId,
      from,
      to,
      includeUnassigned: true,
      schedules,
      existingKeys: new Set(),
      excludeDates: new Set(),
      // 只數「排到的那天」之後還沒排的日子；刪過課的日子（#3481）一定在那之前（刪除時把 sessions_through
      // 推到那天），所以不必讀 session_skips
      skippedDates: new Map(),
    });
    const planned = preview.map((p): CountedSession => ({
      sessionId: null,
      originalDate: p.sessionDate,
      actualDate: p.sessionDate,
      startTime: p.startTime.slice(0, 5),
      endTime: p.endTime,
      state: 'held',
      cancelledAt: null,
      takenSessionId: null,
      attendeeIds: null,
      classEndCancelled: false,
      trials: [],
    }));
    out.set(classId, { rows: [...before, ...planned], openEnded: false, trialDays });
  }
  return out;
}

/**
 * 從哪天起還沒排課（#3531）：課排到的那天、固定課表接著涵蓋到的那天，取晚的，隔天起。
 * 離 `to`（班結束日）不到 `OPEN_ENDED_DAYS` 天＝已經排完，回 null。
 * 不能看 `billableSessions` 的 `openEnded`：後面一堂都沒產生時它是 false。
 */
export async function unscheduledFrom(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly classId: string;
    readonly from: string;
    readonly to: string;
  },
): Promise<string | null> {
  const { rows } = await db.query(
    `select (${SESSIONS_THROUGH_SQL})::text as through,
            coalesce((select json_agg(json_build_object('effectiveFrom', slot.effective_from,
                                                        'effectiveTo', slot.effective_to))
                        from public.schedules slot where slot.class_id = c.id), '[]') as schedules
       from public.classes c where c.org_id = $1::uuid and c.id = $2::uuid`,
    [input.orgId, input.classId],
  );
  const { through, schedules } = rows[0] as { through: string | null; schedules: ScheduleRange[] };
  const next = through ? addDaysToDateString(through, 1) : input.from;
  if (next > input.to) return null;
  const covered = coveredThrough(schedules, next, input.to) ?? addDaysToDateString(next, -1);
  return addDaysToDateString(covered, OPEN_ENDED_DAYS) <= input.to
    ? addDaysToDateString(covered, 1)
    : null;
}

/** 尾端連續幾天沒有固定課表，就當作後面的課還沒排（討論席 12-27，#3501） */
const OPEN_ENDED_DAYS = 7;

interface UnscheduledRow {
  class_id: string;
  /** 沒有任何時段的班是 null（left join），其他時段欄位也是 */
  weekday: number | null;
  effective_from: string;
  effective_to: string | null;
  start_time: string;
  end_time: string;
  fill_from: string;
  fill_to: string;
}

function groupByClass(rows: readonly UnscheduledRow[]): Map<string, UnscheduledRow[]> {
  const out = new Map<string, UnscheduledRow[]>();
  for (const r of rows) out.set(r.class_id, [...(out.get(r.class_id) ?? []), r]);
  return out;
}

function originalDateOf(r: Row): string {
  if (!r.first_original || r.first_original === r.session_date) return r.session_date;
  const movedPastEnd = r.class_end_date !== null && r.session_date > r.class_end_date;
  return movedPastEnd || MOVED_WITHIN_TERM_BY_ORIGINAL_DATE ? r.first_original : r.session_date;
}

function toPeriodSession(r: Row, originalDate: string): PeriodSession {
  // 收班取消＝那堂最近一次取消是收班那批（不看日期：調過課的兩邊都會猜錯）
  const classEndCancelled = r.status === 'cancelled' && r.class_end_cancelled;
  const trials = (r.trials ?? []).map((t) => ({ ...t, at: new Date(t.at).toISOString() }));
  const base = { sessionId: r.id, originalDate, attendeeIds: null, classEndCancelled, trials };
  if (r.status === 'cancelled') {
    const cancelledAt = r.cancelled_at ? new Date(r.cancelled_at).toISOString() : null;
    if (r.makeup_id) {
      return {
        ...base,
        actualDate: r.makeup_date,
        startTime: r.makeup_start,
        state: 'made_up',
        cancelledAt,
        takenSessionId: r.makeup_id,
        attendeeIds: r.makeup_attendees,
      };
    }
    return {
      ...base,
      actualDate: null,
      startTime: null,
      state: classEndCancelled ? 'class_ended' : 'cancelled',
      cancelledAt,
      takenSessionId: null,
    };
  }
  return {
    ...base,
    actualDate: r.session_date,
    startTime: r.start_time,
    state: originalDate === r.session_date ? 'held' : 'moved',
    cancelledAt: null,
    takenSessionId: r.id,
    attendeeIds: r.attendee_ids,
  };
}

export interface PayableEnrollment {
  /** 對補課名單用（#3471）；還沒建的學生給 null＝不在任何名單上 */
  readonly studentId: string | null;
  readonly effectiveFrom: string;
  /** 最後上課日；null＝讀到期末 */
  readonly effectiveTo: string | null;
  /** 最後那天上到幾點以前（#3292），`HH:MM` */
  readonly lastDayUntil: string | null;
  /** `enrollments.created_at`（ISO）；還沒建的（試算、續課預估）給現在 */
  readonly createdAt: string;
  readonly classEndDate: string | null;
  /**
   * `classEndOf`：跟著班結束的不當提早退班，班重開之後也一樣（#3471）。必填，漏了會少收補課那堂。
   * `effectiveTo` 不是他報名的結束日時（退班試算選的日子、還沒建的報名）給 null
   */
  readonly classEnd: ClassEndMark | null;
  /** 同一班同一位學生的其他報名（退掉又重報）；沒有給 []。必填，漏了一堂會收兩次或沒人收（#3471） */
  readonly others: readonly EnrollmentSpan[];
  /** 看已經開的帳單才給：開帳那一刻（ISO）。之後才排的試聽，那堂已經收過學費，照算（#3489） */
  readonly billedAt?: string;
}

/** 這是他的試聽，不算學費 */
export const isOwnTrial = (
  trials: readonly OwnTrial[],
  who: Pick<PayableEnrollment, 'studentId' | 'billedAt'>,
): boolean =>
  trials.some(
    (t) =>
      t.studentId === who.studentId &&
      (who.billedAt === undefined || Date.parse(t.at) <= Date.parse(who.billedAt)),
  );

export interface PayableOptions {
  /**
   * 比班早退班時，最後上課日以前停課沒補的那堂收不收。擁有者定案⑩：預設不收、行政可改
   * （上 4 堂、停 1 堂＝收 1,500）。整期上完才退班的跟班上的決定（＝照收，之後由停課名單退）
   */
  readonly cancelledBeforeLastDay?: 'waive' | 'charge';
  /** 不收的日期區間（可多段）：區間內的堂留在分母、不進分子（同月收掉又重開，擁有者定案⑫第 3 題） */
  readonly notChargedRanges?: readonly DateRange[];
}

/** 停課沒補的那堂，期中退班時預設不收（擁有者定案⑩） */
export const CANCELLED_BEFORE_LAST_DAY_DEFAULT: 'waive' | 'charge' = 'waive';

const TAIPEI_MIDNIGHT = (date: string) => Date.parse(`${date}T00:00:00+08:00`);

/** 這一堂對他來說是什麼：補課、調課、恢復的課沒排他，就當作停課沒補（#3471）。逐位學生列堂的（退費勾堂）也用這支 */
export function forStudent<T extends CountedSession>(row: T, studentId: string | null): T {
  if (isOnAttendeeList(row.attendeeIds, studentId)) return row;
  return {
    ...row,
    state: row.classEndCancelled ? 'class_ended' : 'cancelled',
    actualDate: null,
    startTime: null,
  };
}

/**
 * 這位學生這期要付哪幾堂。分子＝`payable` 的數量，分母＝`rows.length`。
 * 補課沒排他的（#3471）：對他來說那堂就是停課沒補（或收班取消），回傳的 `state` 仍是全班的。
 * 歸期看原本那天（`periodSessions` 已篩）；收不收：照常上、調過課的看實際上課那天，停課與停課已補的看原本那天。
 */
export function payableSessions(
  rows: readonly CountedSession[],
  enrollment: PayableEnrollment,
  period: DateRange,
  options: PayableOptions = {},
): Array<CountedSession & { readonly payable: boolean }> {
  const { effectiveFrom: from, effectiveTo: to, lastDayUntil, classEndDate } = enrollment;
  // 報名那一刻＝least(created_at, effective_from 當天 00:00)：補登過去日期的用 effective_from（計畫席 12-26）
  const enrolledAt = Math.min(Date.parse(enrollment.createdAt), TAIPEI_MIDNIGHT(from));
  // 比班早退班：有最後上課日、早於班結束日（班沒有結束日就算）
  const endsBefore = to !== null && (classEndDate === null || to < classEndDate);
  // 跟著班結束的不算提早退班：班後來恢復到後面，他停在原本那天不是自己走的（#3471）
  const leftBehind = endsBefore && leftWithClass(enrollment);
  const beforeClassEnd = endsBefore && !leftBehind;
  // 同班退掉又重報，一堂只算一筆（#3471 定案甲）：原本那天在「跟著班結束」的舊報名期間就算舊的，其餘算那天有效的
  const ofOlder = (date: string) =>
    enrollment.others.some(
      (o) => o.effectiveFrom < from && coversSession(o, date) && leftWithClass(o),
    );
  /** 那天有效的新報名（待繳費、停權的也算） */
  const newerOn = (date: string) =>
    enrollment.others.filter((o) => o.effectiveFrom > from && coversSession(o, date));
  /** 那天他有新的報名，來得了 */
  const reenrolled = (date: string) => newerOn(date).some((o) => pauseOn(o, date) !== 'suspended');
  /** 班結束之後、名單上有他的那堂（同點名名單） */
  const listedAfterEnd = (s: CountedSession) =>
    s.actualDate !== null &&
    !!enrollment.studentId &&
    !!s.attendeeIds?.includes(enrollment.studentId) &&
    endedWithClassBefore(enrollment, s.actualDate);
  // 「早於期末」只給停課沒補的堂用（⑩）：整期上完才退班的停課跟班上的決定
  const leftEarly = beforeClassEnd && to < period.end;
  // 整期都不在：插班日晚於期末、或最後上課日早於期初，這期一堂都不收（計畫席 12-26，#3500 第 3 處）
  const absent = from > period.end || (to !== null && to < period.start);
  const inGap = (date: string) => ranges.some((r) => date >= r.start && date <= r.end);
  const ranges = options.notChargedRanges ?? [];
  const cancelledRule = options.cancelledBeforeLastDay ?? CANCELLED_BEFORE_LAST_DAY_DEFAULT;

  // 最後上課日那天、上到幾點以前（#3292）之後的堂：沒上到。讀到班結束的人班最後一天也一樣
  const cutOnLastDay = (date: string, time: string | null) =>
    to !== null && date === to && !!lastDayUntil && !!time && time >= lastDayUntil.slice(0, 5);
  const beforeLastDay = (date: string, time: string | null) =>
    to === null || date < to || (date === to && !cutOnLastDay(date, time));

  const isPayable = (s: CountedSession): boolean => {
    if (isOwnTrial(s.trials, enrollment)) return false;
    // 歸哪一期看原本那天（periodSessions 已經篩過）；這個人收不收：
    // 照常上、調過課的看實際上課那天（#3245 晚五題第 2 題，插班同一條；反方席＋討論席 12-26）
    if (s.state === 'class_ended' || ofOlder(s.originalDate)) return false;
    const actual = s.actualDate ?? s.originalDate;
    if (listedAfterEnd(s)) {
      // 2/8 調到 2/10：重新報名之後的課，算新的那筆
      if (s.originalDate > to! && newerOn(actual).length > 0) return false;
      return actual >= from && !inGap(actual);
    }
    if (absent) return false;
    // 讀到班結束的照原本那天收（1/27 調到 2/3 不算沒上到），只扣最後一天幾點以後的
    const tookIt = (date: string, time: string | null) =>
      beforeClassEnd ? beforeLastDay(date, time) : !cutOnLastDay(date, time);
    if (s.state === 'held' || s.state === 'moved') {
      // 班恢復到後面、他沒回來：原本就在他結束日之後的課不是他的（期繳到 6 月，2/6 不收）；
      // 調到他結束日之後、沒有名單的，重新報名了才上得到，不然由班結束名單問（名單上有他的前面算過了）
      const mine = !leftBehind || (s.originalDate <= to! && (actual <= to! || reenrolled(actual)));
      return mine && actual >= from && !inGap(actual) && tookIt(actual, s.startTime);
    }
    // 停課、停課已補：插班這一側看原本那天，報名前就停掉的不付（補課有自己的名單，新來的預設不收）
    const started =
      s.originalDate >= from &&
      !inGap(s.originalDate) &&
      !(s.cancelledAt !== null && Date.parse(s.cancelledAt) < enrolledAt);
    if (!started) return false;
    if (s.state === 'cancelled') {
      // 停課沒補：最後上課日以後的本來就沒上；比班早退（而且早於期末）的，以前那幾堂預設不收（⑩）
      const inRange = to === null || s.originalDate <= to;
      return inRange && (!leftEarly || cancelledRule === 'charge');
    }
    // 停課已補（made_up）：補課那天早於插班日的不收（退掉又重報、之後才指定成補課的，不收兩次；反方席 12-26）。
    // 比班早退的只看補課實際那天在不在最後上課日以前，不另看原本那天
    // （1/27 停課、1/11 補完、1/13 退班 → 上過了要收；補在 2/3、1/31 退班 → 沒上到不收。計畫席 12-26）
    if (actual < from) return false;
    // 補課實際那天在最後上課日以前＝上過了，一律收；讀到班結束的另外照原本那天收（補在結束後也不算沒上到），
    // 班恢復、他沒回來的不照原本那天：補在他結束日之後又沒有名單，重新報名了才上得到（#3471）。
    // 班結束日提前到補課之後、原本那天之前的，不因此漏收（1/27 停、1/11 補，班改 1/20 結束；計畫席 12-26，reviewer3）
    const tookMakeup = s.actualDate !== null && beforeLastDay(s.actualDate, s.startTime);
    return (
      tookMakeup ||
      ((!endsBefore || (leftBehind && reenrolled(actual))) &&
        (to === null || s.originalDate <= to) &&
        !cutOnLastDay(actual, s.startTime))
    );
  };

  return rows.map((row) => ({ ...row, payable: isPayable(forStudent(row, enrollment.studentId)) }));
}

/** 記在學費明細上的堂數（`invoice_items.billed_sessions`，#3501）：這位要上幾堂；這期一堂都沒排＝數不到，留空 */
export const billedSessionsOf = (
  counts: { readonly total: number; readonly payable: number } | null,
): number | null => (counts && counts.total > 0 ? counts.payable : null);

/**
 * 開帳當時這期整班排了幾堂（`invoice_items.billed_total_sessions`，#3481）：`billedSessionsOf` 的分母。
 * 只有刪課的課表更正拿來算少收的比例；數不到時跟 `billed_sessions` 一起留空
 */
export const billedTotalOf = (
  counts: { readonly total: number; readonly payable: number } | null,
): number | null => (counts && counts.total > 0 ? counts.total : null);

/** 分母、分子 */
export function sessionCounts(
  rows: readonly CountedSession[],
  ...args: Parameters<typeof payableSessions> extends [unknown, ...infer R] ? R : never
): { readonly total: number; readonly payable: number } {
  return {
    total: rows.length,
    payable: payableSessions(rows, ...args).filter((s) => s.payable).length,
  };
}

/** 開帳用的分母、分子（`prorate` 吃這個）。`openEnded` 的班數不出來，堂數一律 0 → 照天數 */
export interface BillableCounts {
  readonly total: number;
  readonly payable: number;
  /** 分母裡有幾堂還沒排、是照固定課表數的 */
  readonly unscheduled?: number;
  /** 排過一段、後面沒有固定課表，數不出來 */
  readonly openEnded?: boolean;
  /** 他試聽的那幾天，按天折算不算進讀的天數（#3489） */
  readonly trialDays?: readonly string[];
}

/** 數得出來的堂；後面的課還沒排的班整期都數不出來 */
export const countableRows = (billable: BillableSessions | undefined): readonly CountedSession[] =>
  billable && !billable.openEnded ? billable.rows : [];

export function billableCounts(
  billable: BillableSessions | undefined,
  ...args: Parameters<typeof payableSessions> extends [unknown, ...infer R] ? R : never
): BillableCounts {
  const trialDays = (billable?.trialDays ?? [])
    .filter((t) => isOwnTrial([t], args[0]))
    .map((t) => t.date);
  if (!billable || billable.openEnded) {
    return {
      total: 0,
      payable: 0,
      unscheduled: 0,
      openEnded: billable?.openEnded ?? false,
      trialDays,
    };
  }
  return {
    ...sessionCounts(billable.rows, ...args),
    unscheduled: billable.rows.filter((s) => s.sessionId === null).length,
    openEnded: false,
    trialDays,
  };
}

/** `PayableEnrollment.others`，報名是用 REST 撈的地方用；沒有的不在回傳裡 */
export async function otherEnrollments(
  db: Queryable,
  p: { readonly orgId: string; readonly enrollmentIds: readonly string[] },
): Promise<Map<string, EnrollmentSpan[]>> {
  const { rows } = await db.query(
    `select e.id, ${OTHER_ENROLLMENTS_SQL} as others from public.enrollments e
      where e.org_id = $1::uuid and e.id = any($2::uuid[])
        and exists (select 1 from public.enrollments o
                     where o.class_id = e.class_id and o.student_id = e.student_id and o.id <> e.id)`,
    [p.orgId, p.enrollmentIds],
  );
  return new Map(
    (rows as Array<{ id: string; others: EnrollmentRangeRow[] }>).map((r) => [
      r.id,
      otherEnrollmentsOf(r.others),
    ]),
  );
}

/** 同上，報名還沒建的用（剛建好的查到自己也沒關係：`payableSessions` 只看更早、更晚開始的） */
export async function othersInClass(
  db: Queryable,
  p: { readonly classId: string; readonly studentId: string | null },
): Promise<EnrollmentSpan[]> {
  if (!p.studentId) return [];
  const { rows } = await db.query(
    `select ${OTHER_ENROLLMENTS_SQL} as others
       from (select '00000000-0000-0000-0000-000000000000'::uuid as id, $1::uuid as class_id, $2::uuid as student_id) e`,
    [p.classId, p.studentId],
  );
  return otherEnrollmentsOf((rows as Array<{ others: EnrollmentRangeRow[] }>)[0]!.others);
}
