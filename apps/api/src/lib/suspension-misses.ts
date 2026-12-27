import { OPEN_CLASS_END_ROW } from './cancelled-unmade';
import type { Queryable } from './identity-sql';
import type { BillableSessions, CountedSession } from './period-sessions';
import type { DateRange } from './proration';
import { pausedOnSessionSql } from './session-roster';

/**
 * 停權期間沒來的堂（#3455，算法定案：#3455 issuecomment-8097747131）。
 * 整批開帳與恢復時補開都用這支，兩邊同一個數字。
 */

export interface SuspensionMiss<Id extends string | null = string> {
  readonly enrollmentId: string;
  /** 停掉那堂；「不收」紀錄寫這個。還沒產生的課是 null */
  readonly sessionId: Id;
  /** 實際上課那天 */
  readonly date: string;
  readonly pauseId: string;
  /** 恢復時還沒決定過、也沒有「不收」紀錄：恢復視窗要列 */
  readonly toAsk: boolean;
  /**
   * 之前選過「不少收」：之後再開帳照收。**唯一讀「不收」紀錄的地方**，只看照不照收（金額 0），不拿金額。
   * 收班時系統寫、還沒人決定的 0 不算（`OPEN_CLASS_END_ROW`）
   */
  readonly charged: boolean;
}

/** 只看 `u` 這一段；還停著的算到現在 */
const THIS_PAUSE =
  '(select u.enrollment_id, u.started_at, coalesce(u.ended_at, now()) as ended_at)';

/** 看**下課時刻**（同點名、扣堂）：有補課的看補課那堂。真的有來的不算，請假的算。還停著的那段算到現在 */
export async function suspensionMisses<S extends CountedSession>(
  db: Queryable,
  orgId: string,
  list: ReadonlyArray<{ enrollmentId: string; sessions: readonly S[] }>,
): Promise<Array<SuspensionMiss<S['sessionId']>>> {
  const all = list.flatMap(({ enrollmentId, sessions }) =>
    sessions.map((s) => ({ enrollmentId, s })),
  );
  const keys = all.filter((k) => k.s.sessionId !== null);
  const planned = await plannedMisses(
    db,
    orgId,
    all.filter((k) => k.s.sessionId === null),
  );
  if (keys.length === 0) return planned as Array<SuspensionMiss<S['sessionId']>>;
  const { rows } = await db.query(
    `select distinct on (k.enrollment_id, k.session_id)
            k.enrollment_id as "enrollmentId", k.session_id as "sessionId",
            s.session_date::text as date, u.id as "pauseId",
            u.resolution is null
              and (w.id is null or (${OPEN_CLASS_END_ROW})) as "toAsk",
            coalesce(w.amount = 0 and not (${OPEN_CLASS_END_ROW}), false) as charged
       from unnest($2::uuid[], $3::uuid[], $4::uuid[]) as k(enrollment_id, session_id, taken_id)
       join public.enrollments e on e.id = k.enrollment_id and e.org_id = $1::uuid
       join public.sessions s on s.id = k.taken_id and s.org_id = $1::uuid
       join public.enrollment_pauses u on u.enrollment_id = e.id and u.kind = 'suspended'
       left join public.session_waivers w on w.enrollment_id = e.id and w.session_id = k.session_id
      where ${pausedOnSessionSql(THIS_PAUSE)}
        and (s.status = 'cancelled' or not exists (
              select 1 from public.attendance_records ar
               where ar.event_id = s.event_id and ar.student_id = e.student_id
                 and ar.status = 'present'))
      order by k.enrollment_id, k.session_id, u.resolution nulls first, u.started_at`,
    [
      orgId,
      keys.map((k) => k.enrollmentId),
      keys.map((k) => k.s.sessionId),
      keys.map((k) => k.s.takenSessionId ?? k.s.sessionId),
    ],
  );
  return [...rows, ...planned] as Array<SuspensionMiss<S['sessionId']>>;
}

/** 固定課表上有、還沒產生的課（#3501）：沒有出席也沒有「不收」紀錄，只看課表上的時間在不在停權裡 */
async function plannedMisses(
  db: Queryable,
  orgId: string,
  keys: ReadonlyArray<{ readonly enrollmentId: string; readonly s: CountedSession }>,
): Promise<Array<SuspensionMiss<null>>> {
  if (keys.length === 0) return [];
  const { rows } = await db.query(
    `select e.id as "enrollmentId", null as "sessionId", s.session_date::text as date,
            u.id as "pauseId", u.resolution is null as "toAsk", false as charged
       from unnest($2::uuid[], $3::date[], $4::time[]) as s(enrollment_id, session_date, end_time)
       join public.enrollments e on e.id = s.enrollment_id and e.org_id = $1::uuid
       join public.enrollment_pauses u on u.enrollment_id = e.id and u.kind = 'suspended'
      where ${pausedOnSessionSql(THIS_PAUSE)}`,
    [
      orgId,
      keys.map((k) => k.enrollmentId),
      keys.map((k) => k.s.originalDate),
      keys.map((k) => k.s.endTime ?? null),
    ],
  );
  return rows as Array<SuspensionMiss<null>>;
}

/** 給 `planTuitionItems`：這期要上幾堂、其中停權沒來哪幾堂 */
export interface SuspendedCount {
  readonly payable: number;
  /** 其中停權沒來、不收的；開帳時記在 `invoice_items.suspended_session_ids` */
  readonly misses: ReadonlyArray<Pick<SuspensionMiss<string | null>, 'sessionId'>>;
  /** 數不出堂、但停權過。`whole`＝整期都停，不開 */
  readonly uncounted: 'whole' | Uncounted | null;
}

/** 停權過、但數不出停幾堂，照原價開請財務自己看：這期一堂都沒排、或排過一段但後面的課還沒排 */
export type Uncounted = 'none_scheduled' | 'open_ended';

export interface SuspendedEnrollment {
  readonly enrollmentId: string;
  /** 這班這期的堂（`billableSessions`） */
  readonly sessions: BillableSessions | undefined;
  /** 其中這位要上的 */
  readonly payable: readonly CountedSession[];
  /** 這位這期從哪天上到哪天 */
  readonly active: DateRange;
}

export async function countSuspended(
  db: Queryable,
  orgId: string,
  list: readonly SuspendedEnrollment[],
): Promise<
  Map<
    string,
    Omit<SuspendedCount, 'misses'> & {
      readonly misses: ReadonlyArray<SuspensionMiss<string | null>>;
    }
  >
> {
  if (list.length === 0) return new Map();
  const misses = await suspensionMisses(
    db,
    orgId,
    list.map((e) => ({ enrollmentId: e.enrollmentId, sessions: e.payable })),
  );
  const uncountable = ({ sessions }: SuspendedEnrollment) =>
    !sessions || sessions.openEnded || sessions.rows.length === 0;
  const spans = list.some(uncountable) ? await suspendedSpans(db, orgId, list) : [];
  return new Map(
    list.map((e) => {
      const mine = misses.filter((m) => m.enrollmentId === e.enrollmentId && !m.charged);
      const overlap = spans.filter(
        (s) =>
          uncountable(e) &&
          s.enrollmentId === e.enrollmentId &&
          s.from <= e.active.end &&
          s.to >= e.active.start,
      );
      const part = e.sessions?.openEnded ? 'open_ended' : 'none_scheduled';
      const whole = overlap.some((s) => s.from <= e.active.start && s.to >= e.active.end);
      return [
        e.enrollmentId,
        {
          payable: e.payable.length,
          uncounted: whole ? 'whole' : overlap.length > 0 ? part : null,
          misses: mine,
        },
      ];
    }),
  );
}

/** 停權的起訖日（台北）；還停著的算到今天：下一期不能當成整期都停 */
async function suspendedSpans(
  db: Queryable,
  orgId: string,
  list: readonly SuspendedEnrollment[],
): Promise<Array<{ enrollmentId: string; from: string; to: string }>> {
  const { rows } = await db.query(
    `select enrollment_id as "enrollmentId",
            coalesce(to_char(started_at at time zone 'Asia/Taipei', 'YYYY-MM-DD'), '0001-01-01') as "from",
            to_char(coalesce(ended_at, now()) at time zone 'Asia/Taipei', 'YYYY-MM-DD') as "to"
       from public.enrollment_pauses
      where org_id = $1::uuid and enrollment_id = any($2::uuid[]) and kind = 'suspended'`,
    [orgId, list.map((e) => e.enrollmentId)],
  );
  return rows as Array<{ enrollmentId: string; from: string; to: string }>;
}

/** 停權過的報名：只有這些要逐堂看，整批開帳不必替每個人查。繳費前（unpaid）的不算 */
export async function everSuspended(
  db: Queryable,
  orgId: string,
  enrollmentIds: readonly string[],
): Promise<Set<string>> {
  if (enrollmentIds.length === 0) return new Set();
  const { rows } = await db.query(
    `select distinct p.enrollment_id as id from public.enrollment_pauses p
      where p.org_id = $1::uuid and p.enrollment_id = any($2::uuid[]) and p.kind = 'suspended'`,
    [orgId, [...enrollmentIds]],
  );
  return new Set((rows as Array<{ id: string }>).map((r) => r.id));
}
