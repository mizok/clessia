import type { Queryable } from './identity-sql';
import { getCurrentTaipeiDateString, taipeiDateOf } from './taipei-date';

/**
 * 課堂列表的人數統計 —— **在記憶體裡算，不是每堂各發一次查詢**。
 *
 * 原本的實作對每一堂課各發兩支查詢（`attendance_records` 一支、`enrollments` 的
 * count 一支）。儀表板一次要兩份課堂列表（今日 + 回溯 7 天，`pageSize: 100`），
 * 所以最壞情況是 **400 次額外的往返**，全部從 Worker 打到 Supabase。
 *
 * 空資料庫時是 0 次（所以它不是「空 DB 也很慢」的原因），但**有資料之後這是最大的
 * 一塊** —— 而且它隨著課堂數線性成長，正好是「用得越多越慢」的那種退化。
 *
 * 改成兩支批次查詢（`.in('event_id', ...)` 與 `.in('class_id', ...)`）之後，
 * 每筆課堂的計數在這裡算。
 */

/**
 * **哪些報名狀態算在籍**（#953，計畫席 11-13 裁）：`active`、`suspended`（停著的那段不算，#3310、#3402），
 * 或**有結束日的** `withdrawal`。
 * 退班唯一入口一定寫 `effective_to`；萬一資料不一致（退班卻沒有結束日），**fail-closed 不算** ——
 * 與其從退班那天起算到永遠，不如不算。生效區間與停著的時間仍由 `isEnrolledOn` 判。
 *
 * 規則只寫這裡一份，三種寫法：`isEnrolledStatus`（JS）、REST（PostgREST `.in('status', ENROLLED_STATUSES).or(ENROLLED_STATUS_OR)`）
 * 與 SQL（`ENROLLED_STATUS_SQL`，報名表別名 `e`）。
 */
export const ENROLLED_STATUSES = ['active', 'suspended', 'withdrawal'];
export const ENROLLED_STATUS_OR = 'status.neq.withdrawal,effective_to.not.is.null';
export const ENROLLED_STATUS_SQL =
  "e.status in ('active', 'suspended', 'withdrawal') and (e.status <> 'withdrawal' or e.effective_to is not null)";

/** 沒有下課時間的算到那天結束（同 `SESSION_ENDED_SQL`） */
const SESSION_END_AT =
  "((s.session_date + coalesce(s.end_time, time '24:00')) at time zone 'Asia/Taipei')";

/**
 * 這堂課（`s`）落在這筆報名（`e`）停著的時間裡：停權期間，或繳費前（擁有者 R47，#3402）。看**下課時刻** ——
 * 下午停權，早上上完的照算、晚上的不算；恢復、繳費當天還沒下課的那堂開始算。起訖由觸發器記（`enrollment_pauses`）。
 * 沒恢復就退班的，那段沒有結束時刻，照樣算停著。JS 版是 `pauseOn`，**停著的時間只在這兩處判**。
 * `pauses` 換成別的來源（同樣三欄）就只看那些段
 */
export const pausedOnSessionSql = (pauses = 'public.enrollment_pauses') => `exists (
  select 1 from ${pauses} p
   where p.enrollment_id = e.id
     and (p.started_at is null or ${SESSION_END_AT} > p.started_at)
     and (p.ended_at is null or ${SESSION_END_AT} <= p.ended_at))`;

/**
 * 只看停權的那幾段，當 `pauses` 傳。餐用這個：還沒繳費的人會來吃（出勤、扣堂才把繳費前當沒來），
 * 繳了費不能反而變成沒課（#3468）
 */
export const SUSPENSIONS_SQL = "(select * from public.enrollment_pauses where kind = 'suspended')";

/** 補課名單有沒有這筆報名（`e`）的學生；一般課堂（沒有名單）不篩。JS 版是 `isOnAttendeeList`（#3471） */
export const ON_ATTENDEE_LIST_SQL =
  '(s.attendee_ids is null or e.student_id = any(s.attendee_ids))';

/** 有還沒到的預定退班的，不算跟著班結束 */
const NO_OPEN_PLAN_SQL = `not exists (
  select 1 from public.enrollment_withdrawal_plans xw where xw.enrollment_id = e.id and xw.ended_at is null)`;
const CLASS_END_FROM_SQL = `public.classes xc
    left join public.enrollment_end_snapshots xs on xs.enrollment_id = e.id
    left join public.class_end_runs xr on xr.id = xs.run_id`;

/** 這筆報名（`e`）停在結束日是因為班結束。只給算錢用（停權到班結束的也算）；JS 版是 `leftWithClass` */
export const LEFT_WITH_CLASS_SQL = `(e.effective_to is not null and exists (
  select 1 from ${CLASS_END_FROM_SQL}
   where xc.id = e.class_id
     and (e.status = 'active' or (e.status = 'withdrawal' and xs.status = 'active')
          or (e.status in ('suspended', 'withdrawal') and xs.status = 'suspended'))
     and case when xs.id is null then e.effective_to >= xc.end_date
              else xs.effective_to is null or xs.effective_to > e.effective_to
                   or xs.effective_to >= xr.class_end_date_before end)
  and ${NO_OPEN_PLAN_SQL})`;

/** 同一班又重新報名，這堂（`s`）那天新的那筆有效。點名不認待繳費的，算錢要認（同 `PayableEnrollment.others`） */
const reenrolledThatDay = (statuses: string) => `exists (
  select 1 from public.enrollments xe
   where xe.class_id = e.class_id and xe.student_id = e.student_id and xe.id <> e.id
     and xe.status in (${statuses}) and xe.effective_from <= s.session_date
     and (xe.effective_to >= s.session_date or (xe.effective_to is null and xe.status <> 'withdrawal')))`;

/** 他（報名 `e`）跟著班結束，而這堂（`s`）在他結束日之後（#3471）；不看有沒有重新報名。JS 版是 `endedWithClassBefore`（條件的說明在那裡） */
const AFTER_OWN_END_SQL = `(e.effective_to < s.session_date and exists (
  select 1 from ${CLASS_END_FROM_SQL}
   where xc.id = e.class_id
     and (e.status = 'active' or (e.status = 'withdrawal' and xs.status = 'active'))
     and case when xs.id is null then e.effective_to >= xc.end_date
              else xs.effective_to is null or xs.effective_to >= s.session_date
                   or xs.effective_to >= xr.class_end_date_before end)
  and ${NO_OPEN_PLAN_SQL})`;

/**
 * 同上，給點名用，兩版用同一組例子對（`contract/roster-after-class-end-3471.contract.ts`）。
 * 多一個 JS 版看不到的：同一班又重新報名、那天新的那筆有效，名單上只留新的
 */
export const ENDED_WITH_CLASS_BEFORE_SQL = `(${AFTER_OWN_END_SQL}
  and not ${reenrolledThatDay("'active', 'suspended', 'withdrawal'")})`;

const originalDaySql = (alias: string) => `coalesce(
  (select sc.original_session_date from public.schedule_changes sc
    where sc.session_id = ${alias}.id and sc.change_type = 'reschedule'
      and sc.original_session_date is not null
    order by sc.created_at, sc.id limit 1), ${alias}.session_date)`;
/** 這堂（`s`）原本是哪天：調過課的看第一次調課以前，補課看停課那堂（同 `periodSessions` 的 `originalDate`） */
export const ORIGINAL_DAY_SQL = `coalesce(
  (select ${originalDaySql('os')} from public.sessions os where os.id = s.makeup_for_session_id),
  ${originalDaySql('s')})`;

/**
 * 這堂（`s`）對這筆報名（`e`）是班結束後的補課，算錢用：重新報名之後，原本就在他結束日以前的課還是舊的這筆的，
 * 新期間內的課（2/8 調到 2/10）是新的那筆的平常課
 */
export const MAKEUP_AFTER_OWN_END_SQL = `(${AFTER_OWN_END_SQL}
  and (${ORIGINAL_DAY_SQL} <= e.effective_to
       or not ${reenrolledThatDay("'active', 'suspended', 'withdrawal', 'pending_payment'")}))`;

/**
 * 這堂課（`s`）在報名（`e`）的生效區間裡，不管停沒停；有補課名單的還要在名單上（#3471）——
 * 沒排他的補課，停權中也不列。跟著班結束的人，結束日之後只認有名單的課。JS 版是 `coversRosterSession`
 */
export const COVERS_SESSION_SQL = `${ON_ATTENDEE_LIST_SQL} and e.effective_from <= s.session_date
  and (e.effective_to is null or e.effective_to > s.session_date
       or (e.effective_to = s.session_date
           and (e.last_day_until is null or s.start_time is null or s.start_time < e.last_day_until))
       or (s.attendee_ids is not null and ${ENDED_WITH_CLASS_BEFORE_SQL}))`;

/**
 * `isEnrolledStatus`＋`isEnrolledOn` 的 SQL 版：這筆報名（別名 `e`）在這堂課（`sessions`，別名 `s`）算不算在籍。
 * 退班當天選「不上了」的，只算 `last_day_until` 之前開始的課（#3277、#3432）。`pauses` 見 `pausedOnSessionSql`。
 */
export const enrolledOnSessionSql = (pauses?: string) => `${ENROLLED_STATUS_SQL}
  and not ${pausedOnSessionSql(pauses)}
  and ${COVERS_SESSION_SQL}`;
export const ENROLLED_ON_SESSION_SQL = enrolledOnSessionSql();

/**
 * 這堂課（`s`）這位學生停著（`rosterStateOf` 是停權或繳費前）：**這種堂只有「出席」算數**（R47，#3402）。
 * 停之前就寫好的缺席、請假（課上到一半停權、先請了下週的假）不刪，讀的時候不算。`studentId` 是 SQL 運算式。
 * 有另一筆報名正常在籍、或來試聽這堂的，不算停著
 */
export const studentPausedSql = (studentId: string) => `(exists (
  select 1 from public.enrollments e
   where e.class_id = s.class_id and e.student_id = ${studentId} and ${COVERS_SESSION_SQL}
     and (e.status = 'pending_payment' or (${ENROLLED_STATUS_SQL} and ${pausedOnSessionSql()})))
  and not exists (
  select 1 from public.enrollments e
   where e.class_id = s.class_id and e.student_id = ${studentId} and ${ENROLLED_ON_SESSION_SQL})
  and not exists (
  select 1 from public.trial_sessions pt join public.trial_requests pr on pr.id = pt.trial_request_id
   where pt.session_id = s.id and pr.student_id = ${studentId} and pr.status in ('scheduled', 'completed')))`;

/** 出勤紀錄（`ar`，機構 `$1`）算不算數：停著的堂只算出席。沒有 join 課堂的查詢用 */
export const COUNTED_RECORD_SQL = `(ar.status = 'present' or not exists (
  select 1 from public.sessions s
   where s.event_id = ar.event_id and s.org_id = $1::uuid and ${studentPausedSql('ar.student_id')}))`;

/** 同一份規則的 JS 版：已經撈回來的列用（家長端請假，`childDb.pluck` 不帶狀態條件） */
export function isEnrolledStatus(status: unknown, effectiveTo: string | null): boolean {
  return (
    status === 'active' ||
    status === 'suspended' ||
    (status === 'withdrawal' && effectiveTo !== null)
  );
}

/** 家長端看不看這筆報名：同點名名單，還沒繳費的也看（R37）；作廢的不看（#3571） */
export const isVisibleToParent = (status: unknown, effectiveTo: string | null): boolean =>
  status === 'pending_payment' || isEnrolledStatus(status, effectiveTo);

/**
 * **目前在班**（#3311，計畫席 12-25 裁）：在籍或待繳費（跟佔名額的 `SEATED` 同一組），而且**結束日還沒過**
 *（結束當天還算；開始日還沒到也算 —— 開學前批次招生的班才不會是 0 人）。報名到期不改 status（不做 cron），
 * 所以「目前在班」一律在讀的時候用今天判。班級列表人數、班級詳情名單、學生列表的班名都用這一份；
 * 名額判斷另外看（#3360）。
 *
 * 三種寫法：`isCurrentEnrollment`（JS）、REST（`.in('status', CURRENT_ENROLLMENT_STATUSES).or(currentEnrollmentOr(today))`）
 * 與 SQL（`currentEnrollmentSql(別名, 今天的參數)`）。
 */
export const CURRENT_ENROLLMENT_STATUSES = ['active', 'pending_payment'];
export const currentEnrollmentOr = (today: string) =>
  `effective_to.is.null,effective_to.gte.${today}`;
export const currentEnrollmentSql = (alias: string, today: string) =>
  `${alias}.status in ('active', 'pending_payment') and (${alias}.effective_to is null or ${alias}.effective_to >= ${today})`;

export function isCurrentEnrollment(
  enrollment: { status?: string | null; effectiveTo?: string | null },
  today: string,
): boolean {
  return (
    CURRENT_ENROLLMENT_STATUSES.includes(enrollment.status ?? '') &&
    (enrollment.effectiveTo == null || enrollment.effectiveTo >= today)
  );
}

/**
 * **班已結束**（#3367，擁有者 12-25 R30）：結束日過了就不能再加學生、也不能排試聽，沒有例外；
 * 結束當天還可以。要繼續開就把班重新打開（改結束日）。
 *
 * 真正的擋點在鎖住班級的交易裡（`lockClassSeats`、`scheduleTrial`、`writeParentRows`）；
 * 路由前置檢查也用同一支，只是讓使用者先看到「已結束」而不是撞課。
 */
export const isClassEnded = (endDate: string | null | undefined, today: string): boolean =>
  !!endDate && endDate < today;

/** 班的結束日擋不擋這次報名：班已結束，或開始日晚於結束日（#3392：佔了名額卻一堂都上不到）。結束當天開始可以 */
export const isPastClassEnd = (
  endDate: string | null | undefined,
  effectiveFrom: string,
  today: string,
): endDate is string => !!endDate && (isClassEnded(endDate, today) || effectiveFrom > endDate);

/**
 * `isPastClassEnd` 擋下時的 400 內容：班已結束說「這班 2/10 已結束」；
 * 還沒結束＝是開始日太晚，說「這班 2/10 結束，開始日不能晚於 2/10」
 */
export function classEndedError(endDate: string, today = getCurrentTaipeiDateString()) {
  const [, month, day] = endDate.split('-').map(Number);
  const on = `${month}/${day}`;
  return isClassEnded(endDate, today)
    ? { error: `這班 ${on} 已結束`, code: 'CLASS_ENDED' as const }
    : {
        error: `這班 ${on} 結束，開始日不能晚於 ${on}`,
        code: 'ENROLLMENT_AFTER_CLASS_END' as const,
      };
}

/**
 * 班級**自己**停用時的 400 內容（#3487）。課程停用不算：課程選「只是不再開新班」時，
 * 現有的班照常上課、行政仍可加學生（#3463）
 */
export const CLASS_INACTIVE_ERROR = { error: '這班已停用', code: 'CLASS_INACTIVE' as const };

export interface EnrollmentRange {
  classId: string;
  /**
   * 有給就依學生去重（#953）：退班不再靠 status 排除之後，同一天退班又重報同一班的學生
   * 會有兩筆報名同時涵蓋那一天（舊的 effective_to＝新的 effective_from＝當天）。
   * 補課名單（#3471）也靠它對；沒給的一律當作不在名單上
   */
  studentId?: string;
  effectiveFrom: string;
  /** null = 還在讀 */
  effectiveTo: string | null;
  /** `effectiveTo` 那天只算這個時刻**之前開始**的課（退班「不上了」，#3277）；沒有＝整天都算 */
  lastDayUntil?: string | null;
  /** 停權期間、繳費前（R47，#3402）：這兩段裡的課不算缺席、不扣堂 */
  pauses: readonly EnrollmentPause[];
  /** 判他是不是跟著班結束的兩個日子（`classEndOf`）。必填：漏撈會讓他從班結束後的補課名單消失（#3471） */
  readonly classEnd: ClassEndMark | null;
}

export interface ClassEndMark {
  /** 他自己的結束日，收過班的看收班前；null＝沒填 */
  readonly own: string | null;
  /** 班的結束日，收過班的看收班前；null＝沒有期限 */
  readonly classBefore: string | null;
  /** 收班時停權：只有算錢（`leftWithClass`）認，班結束後的名單不認 */
  readonly suspended?: boolean;
}

export type PauseKind = 'suspended' | 'unpaid';
export interface EnrollmentPause {
  readonly kind: PauseKind;
  /** null＝從報名開始就算（繳費前） */
  readonly from: string | null;
  /** null＝還停著；沒恢復就退班、沒繳就退班的也是 */
  readonly to: string | null;
}

/** 問的是哪一堂課。只問「那天」（考試、聯絡簿）就不給 */
export interface SessionSlot {
  readonly startTime: string | null;
  readonly endTime: string | null;
}

/** 問「誰在這一堂」要的課堂欄位。`attendeeIds` 必填：查詢漏撈 `attendee_ids` 會把補課當成全班都來 */
export interface RosterSession extends SessionSlot {
  /** `null`＝還沒排定時間，不套生效區間 */
  readonly date: string | null;
  /** 補課名單（`sessions.attendee_ids`，#3471）：null＝一般課堂；空陣列＝沒人來 */
  readonly attendeeIds: readonly string[] | null | undefined;
}

/**
 * `classEndOf` 要的關聯（REST）；已經含在 `ENROLLMENT_RANGE_COLUMNS`，不要再疊 `WITH_CLASS_EMBED`。
 * supabase-js 會把一對一的嵌入推成陣列，實際回的是物件。
 * 班要用欄位名 `class_id(…)` 嵌：寫 `classes(…)` 的話，同一個查詢再嵌一次班、又用 `classes.…` 篩選時會認到這個
 */
export const CLASS_END_EMBED =
  'enrollment_end_snapshots(status, effective_to, class_end_runs(class_end_date_before)), own_class:class_id(end_date), enrollment_withdrawal_plans(ended_at)';

/** 先用日期濾報名的 REST 查詢要多放的一項（`.or` 裡）：跟著班結束的人，要不要算由 TS 看名單 */
export const ENDED_WITH_CLASS_OR =
  'status.eq.active,and(status.eq.withdrawal,enrollment_end_snapshots.not.is.null)';

/** 判在不在籍要撈的報名欄位（REST）。跟 `toEnrollmentRange` 一組：問 `isEnrolledOn` 的都走這兩個（#3310） */
export const ENROLLMENT_RANGE_COLUMNS = `status, effective_from, effective_to, last_day_until, enrollment_pauses(kind, started_at, ended_at), ${CLASS_END_EMBED}`;

/** `classEndOf` 要的列 */
export interface ClassEndRow {
  readonly status: string;
  readonly effective_to: string | null;
  readonly enrollment_end_snapshots: {
    readonly status: string;
    readonly effective_to: string | null;
    readonly class_end_runs: { readonly class_end_date_before: string | null } | null;
  } | null;
  readonly own_class: { readonly end_date: string | null } | null;
  readonly enrollment_withdrawal_plans: ReadonlyArray<{ readonly ended_at: string | null }>;
}

/** `ENROLLMENT_RANGE_COLUMNS` 撈回來的列 */
export interface EnrollmentRangeRow extends ClassEndRow {
  readonly effective_from: string;
  readonly last_day_until: string | null;
  readonly enrollment_pauses: ReadonlyArray<{
    readonly kind: PauseKind;
    readonly started_at: string | null;
    readonly ended_at: string | null;
  }>;
}

/** 自己用 SQL 撈報名（別名 `e`）時的 `enrollment_pauses` 欄，形狀跟 REST 一樣 */
export const ENROLLMENT_PAUSES_SQL = `(
  select coalesce(json_agg(json_build_object(
           'kind', p.kind, 'started_at', p.started_at, 'ended_at', p.ended_at)), '[]'::json)
    from public.enrollment_pauses p where p.enrollment_id = e.id)`;

/** 自己用 SQL 撈報名（別名 `e`）時的 `CLASS_END_EMBED`：欄名 → 運算式，形狀跟 REST 一樣 */
const CLASS_END_PARTS: Readonly<Record<string, string>> = {
  enrollment_end_snapshots: `(
  select json_build_object('status', x.status, 'effective_to', x.effective_to,
           'class_end_runs', json_build_object('class_end_date_before', r.class_end_date_before))
    from public.enrollment_end_snapshots x join public.class_end_runs r on r.id = x.run_id
   where x.enrollment_id = e.id)`,
  own_class: `(select json_build_object('end_date', oc.end_date) from public.classes oc where oc.id = e.class_id)`,
  enrollment_withdrawal_plans: `(
  select coalesce(json_agg(json_build_object('ended_at', w.ended_at)), '[]'::json)
    from public.enrollment_withdrawal_plans w where w.enrollment_id = e.id)`,
};
export const CLASS_END_COLUMNS_SQL = Object.entries(CLASS_END_PARTS)
  .map(([name, sql]) => `${sql} as ${name}`)
  .join(', ');
/** 同上，放進 `json_build_object` 用 */
export const CLASS_END_JSON_SQL = Object.entries(CLASS_END_PARTS)
  .map(([name, sql]) => `'${name}', ${sql}`)
  .join(', ');

export type EnrollmentSpan = Omit<EnrollmentRange, 'classId' | 'studentId'>;

/**
 * 自己用 SQL 撈報名（別名 `e`）時，同一班同一位學生的其他報名（退掉又重報，含待繳費的）：`EnrollmentRangeRow` 的陣列，
 * 用 `otherEnrollmentsOf` 轉。算錢要靠它分一堂算在哪一筆（#3471）
 */
export const OTHER_ENROLLMENTS_SQL = `(
  select coalesce(json_agg(json_build_object(
           'status', e.status, 'effective_from', e.effective_from, 'effective_to', e.effective_to,
           'last_day_until', to_char(e.last_day_until, 'HH24:MI'),
           'enrollment_pauses', ${ENROLLMENT_PAUSES_SQL}, ${CLASS_END_JSON_SQL})), '[]'::json)
    from (select e.id, e.class_id, e.student_id) me
    join public.enrollments e
      on e.class_id = me.class_id and e.student_id = me.student_id and e.id <> me.id
   where e.status = 'pending_payment' or (${ENROLLED_STATUS_SQL}))`;
export const otherEnrollmentsOf = (rows: readonly EnrollmentRangeRow[]): EnrollmentSpan[] =>
  rows.map(toEnrollmentRange);

export function toEnrollmentRange(row: EnrollmentRangeRow): EnrollmentSpan {
  return {
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    lastDayUntil: row.last_day_until,
    // 沒停過的占大多數；單元測試的假資料也多半不帶這個關聯
    // 還在等繳費的，起訖要等繳了才記，現在整段都是繳費前
    pauses:
      row.status === 'pending_payment'
        ? [{ kind: 'unpaid', from: null, to: null }]
        : (row.enrollment_pauses ?? []).map((p) => ({
            kind: p.kind,
            from: p.started_at,
            to: p.ended_at,
          })),
    classEnd: classEndOf(row),
  };
}

/**
 * 判他是不是跟著班結束的兩個日子：有收班快照的看快照（不管現在在籍還是退班，重開沒勾回來的仍在籍），
 * 沒有的看現在的（班還沒結束就先排好補課的人）。要在籍、或收班時在籍；有還沒到的預定退班不算（#3471）
 */
export function classEndOf(row: ClassEndRow): ClassEndMark | null {
  const snapshot = row.enrollment_end_snapshots;
  const active =
    row.status === 'active' || (row.status === 'withdrawal' && snapshot?.status === 'active');
  const suspended =
    snapshot?.status === 'suspended' && ['suspended', 'withdrawal'].includes(row.status);
  // 單元測試的假資料多半不帶這幾個關聯
  if (
    (!active && !suspended) ||
    (row.enrollment_withdrawal_plans ?? []).some((p) => p.ended_at === null)
  ) {
    return null;
  }
  return snapshot
    ? {
        own: snapshot.effective_to,
        classBefore: snapshot.class_end_runs?.class_end_date_before ?? null,
        ...(suspended && { suspended }),
      }
    : { own: row.effective_to, classBefore: row.own_class?.end_date ?? null };
}

/**
 * 這堂（或這天）落在停權期間還是繳費前；都不是＝null。SQL 版見 `pausedOnSessionSql`。
 * 問某一堂看下課時刻。只問那天的只看停權（停權那天算停、恢復那天算在班）：還沒繳費的人也在這個班上，
 * 考試、聯絡簿照算，繳費前只管那堂課算不算缺席、扣不扣堂
 */
export function pauseOn(
  range: Pick<EnrollmentRange, 'pauses'>,
  date: string,
  slot?: SessionSlot,
): PauseKind | null {
  const hit = range.pauses.find(({ kind, from, to }) => {
    if (!slot) {
      return (
        kind === 'suspended' &&
        (from === null || taipeiDateOf(from) <= date) &&
        (to === null || date < taipeiDateOf(to))
      );
    }
    const end = Date.parse(`${date}T${slot.endTime?.slice(0, 5) ?? '24:00'}:00+08:00`);
    return (from === null || end > Date.parse(from)) && (to === null || end <= Date.parse(to));
  });
  return hit?.kind ?? null;
}

/** 補課名單有沒有他；一般課堂（沒有名單）不篩。只看名單，不看在不在籍 */
export const isOnAttendeeList = (
  attendeeIds: readonly string[] | null | undefined,
  studentId: string | null | undefined,
): boolean => attendeeIds == null || (!!studentId && attendeeIds.includes(studentId));

/**
 * 這筆報名在不在**這一堂**的名單上（#3471）；SQL 版是 `ENROLLED_ON_SESSION_SQL`。
 * 補課要在名單上，**而且**那堂在籍、沒停（`isEnrolledOn`，狀態由呼叫端先濾）。
 * 考試用 `isOnExamRoster`；只看「那天」但要認補課的用 `isOnDayRoster`。
 */
export const isOnSessionRoster = (
  range: EnrollmentSpan,
  studentId: string | null | undefined,
  session: RosterSession,
): boolean =>
  coversRosterSession(range, studentId, session) &&
  (session.date === null || pauseOn(range, session.date, session) === null);

/** 這堂在他的報名範圍內，不管停沒停；有名單的還要在名單上。SQL 版是 `COVERS_SESSION_SQL` */
export const coversRosterSession = (
  range: EnrollmentSpan,
  studentId: string | null | undefined,
  session: RosterSession,
): boolean =>
  isOnAttendeeList(session.attendeeIds, studentId) &&
  (coversSession(range, session.date, session) ||
    (session.date !== null && !!session.attendeeIds && endedWithClassBefore(range, session.date)));

/**
 * 他跟著班結束、`date` 在他結束日之後、沒停權，而那天有一堂的補課名單寫了他（#3471、#3473）。
 * 沒有名單的課不算全班都來，所以不用 `isOnAttendeeList`（它遇到 null 回 true）
 */
export const isListedAfterClassEnd = (
  range: EnrollmentSpan,
  studentId: string | null | undefined,
  date: string,
  attendeeLists: ReadonlyArray<readonly string[] | null | undefined>,
): boolean =>
  !!studentId &&
  attendeeLists.some((ids) => ids?.includes(studentId)) &&
  endedWithClassBefore(range, date) &&
  pauseOn(range, date) === null;

/**
 * 只看「那天」的課務通知：那天任何一堂有他就算（#3471）。聯絡簿、教務日誌用 `isListedWithMakeups`。
 * `attendeeLists`＝這班那天**沒停課的每一堂**的 `attendee_ids`；一堂都沒有的照報名日期。
 */
export const isOnDayRoster = (
  range: EnrollmentSpan,
  studentId: string | null | undefined,
  date: string,
  attendeeLists: ReadonlyArray<readonly string[] | null>,
): boolean =>
  isListedAfterClassEnd(range, studentId, date, attendeeLists) ||
  (isEnrolledOn(range, date) &&
    (attendeeLists.length === 0 || attendeeLists.some((ids) => isOnAttendeeList(ids, studentId))));

/**
 * 某一堂這個班有幾個在籍學生。
 *
 * `date` 是 null 時（課堂還沒排定時間）**不套生效區間**，只依班級算 ——
 * 原本的實作會把 null 丟進 `.lte('effective_from', null)`，那個查詢的結果沒有人說得準。
 */
export function countEnrolledOn(
  enrollments: readonly EnrollmentRange[],
  classId: string,
  session: RosterSession,
): number {
  const hits = enrollments.filter(
    (row) => row.classId === classId && isOnSessionRoster(row, row.studentId, session),
  );
  return new Set(hits.map((row, i) => row.studentId ?? i)).size;
}

/**
 * 這筆報名在 `date` 那天涵不涵蓋得到 —— **「某一天在不在籍」的唯一定義**。
 * 問「這一堂有沒有他」不要直接用它，用 `isOnSessionRoster`（補課有自己的名單，#3471）。
 *
 * 從 `countEnrolledOn` 裡抽出來，因為第二個問題出現了：**考試的分母是「考試日在籍的
 * 學生有幾個」，而一個學生可能同時在同一場考試的多個班裡**（數學 A 班 + 數學進階班），
 * 所以那裡要的是「不重複的學生集合」而不是「報名筆數」，`countEnrolledOn` 的
 * 筆數形狀會把同一個人算兩次。**形狀不同、規則相同** —— 規則就該只有一份。
 *
 * `date` 是 `null` 時**不套生效區間**（課堂還沒排定時間的情況）。
 *
 * `slot`：問的是**某一堂課**時一定要帶 —— 退班當天「不上了」的人，剩下那幾堂不算他（#3277）；
 * 停權、恢復、繳費當天也要看那堂幾點下課（#3402）。考試、聯絡簿只有日期，走 `isListedOn`，不走這支。
 *
 * **狀態前提（#953，計畫席 11-13 裁「在籍依課堂日期」做滿）**：呼叫端只撈 `ENROLLED_STATUSES`，
 * 再交給生效區間判。退班一定會寫 `effective_to`（退班端點 `POST /enrollments/:id/withdrawal`），
 * 所以上個月的課不會因為這個月退班而少一人，退班日之後的課也不會有他。
 * 停權期間與繳費前的課不算（`pauseOn`）：停權以前上過的照看，恢復之後那段也還是不算。
 * 不算的：作廢（這筆報名不算數）、待繳費（還沒生效）。
 * 點名名單、點名寫入驗證、課堂列表人數、作業台、今日應到、到班掃碼、請假連動都走這個前提（#3217）；
 * 帳單批次仍是 `status = 'active'`（那是收費，不是「那天在不在班」）。
 */
export function isEnrolledOn(
  range: EnrollmentSpan,
  date: string | null,
  slot?: SessionSlot,
): boolean {
  return coversSession(range, date, slot) && (date === null || pauseOn(range, date, slot) === null);
}

/** 只看生效區間、不管停沒停：點名名單要把停著的人也列出來標記、讓行政補登（#3402） */
export function coversSession(
  range: EnrollmentSpan,
  date: string | null,
  slot?: SessionSlot,
): boolean {
  if (date === null) return true;
  if (range.effectiveFrom > date) return false;
  if (date === range.effectiveTo && range.lastDayUntil && slot?.startTime) {
    // `HH:MM` 與 `HH:MM:SS` 都會進來，截到分再比（分是排課的最小單位）
    return slot.startTime.slice(0, 5) < range.lastDayUntil.slice(0, 5);
  }
  // 結束當天還算在籍
  return range.effectiveTo === null || range.effectiveTo >= date;
}

/** 某班某天沒停課的課，鍵是 `班 id|日期`（`loadDaySlots`、`toDaySlots`） */
export type DaySlots = ReadonlyMap<
  string,
  ReadonlyArray<SessionSlot & { readonly attendeeIds?: readonly string[] | null }>
>;

/**
 * 只有日期、沒有時刻的東西（考試、聯絡簿）那天要不要算他（#3535，計畫席 12-27）——
 * 應登人數、登分名單、單班成績、成績總覽、考試彙總、聯絡簿的通知與家長端列表都走這一支：
 * - 停權期間中間的日子不算；恢復那天算（人回來了，要有地方登分、收得到作業）
 * - 停權那天：當天有課、而且每一堂都在停權之後才下課，才不算；早上上過課的、當天沒課的都算
 * - 還沒繳費的照算
 *
 * 寧可多列：多一位標缺考就好，少一位沒有地方登。`slots` 必填，漏帶就編譯不過。
 */
export function isListedOn(
  range: EnrollmentSpan,
  classId: string,
  date: string,
  slots: DaySlots,
): boolean {
  if (!coversSession(range, date)) return false;
  if (pauseOn(range, date) === null) return true;
  if (!suspendedFrom(range, date)) return false;
  const lessons = slots.get(`${classId}|${date}`) ?? [];
  return lessons.length === 0 || lessons.some((s) => pauseOn(range, date, s) !== 'suspended');
}

/**
 * 聯絡簿的 `isListedOn`：再認補課名單（#3471）。那天只有補課、他又不在名單上就不算；
 * 停權那天也只看他自己的課。`attendeeLists`＝這班那天沒停課的每一堂的名單，一堂都沒有的照報名日期。
 * 考試在班期內不看名單，走 `academy-exam-roster` 的 `isOnExamRoster`。
 */
export function isListedWithMakeups(
  range: EnrollmentSpan,
  studentId: string | null | undefined,
  classId: string,
  date: string,
  slots: DaySlots,
  attendeeLists: ReadonlyArray<readonly string[] | null>,
): boolean {
  if (isListedAfterClassEnd(range, studentId, date, attendeeLists)) return true;
  if (attendeeLists.length > 0 && !attendeeLists.some((ids) => isOnAttendeeList(ids, studentId))) {
    return false;
  }
  const key = `${classId}|${date}`;
  const own = (slots.get(key) ?? []).filter((s) => isOnAttendeeList(s.attendeeIds, studentId));
  return isListedOn(range, classId, date, new Map([[key, own]]));
}

/** 停權是不是從這天開始的 */
const suspendedFrom = (range: Pick<EnrollmentRange, 'pauses'>, date: string) =>
  range.pauses.some((p) => p.kind === 'suspended' && p.from && taipeiDateOf(p.from) === date);

/** `isListedOn` 要看哪幾班、哪幾天的課：有人在那天停權的才要。沒有人停權就是 null，不用查 */
export function daySlotsNeeded(
  rows: ReadonlyArray<{ class_id: string } & Pick<EnrollmentRangeRow, 'enrollment_pauses'>>,
): { classIds: string[]; dates: string[] } | null {
  const starts = rows.flatMap((row) =>
    (row.enrollment_pauses ?? []).flatMap((p) =>
      p.kind === 'suspended' && p.started_at
        ? [{ classId: row.class_id, date: taipeiDateOf(p.started_at) }]
        : [],
    ),
  );
  if (starts.length === 0) return null;
  return {
    classIds: [...new Set(starts.map((s) => s.classId))],
    dates: [...new Set(starts.map((s) => s.date))],
  };
}

export const DAY_SLOT_COLUMNS = 'class_id, session_date, start_time, end_time, attendee_ids';

export function toDaySlots(
  rows: ReadonlyArray<{
    class_id: string;
    session_date: string;
    start_time: string | null;
    end_time: string | null;
    attendee_ids?: string[] | null;
  }>,
): DaySlots {
  const slots = new Map<string, Array<SessionSlot & { attendeeIds: string[] | null }>>();
  for (const r of rows) {
    const key = `${r.class_id}|${r.session_date}`;
    const slot = {
      startTime: r.start_time,
      endTime: r.end_time,
      attendeeIds: r.attendee_ids ?? null,
    };
    slots.set(key, [...(slots.get(key) ?? []), slot]);
  }
  return slots;
}

/**
 * 考試名單要看的課：有人在那天停權的（`isListedOn`），與有人跟著班結束、考試在那之後的（看補課名單，#3473）。
 * 走 pg：班的清單放進 PostgREST 網址，班一多會 414。連線傳函式：用不到就不取。
 * `examDates` 必填：漏帶會讓班結束後補課那天的考試沒有人
 */
export async function loadDaySlots(
  getDb: () => Queryable | null | undefined,
  orgId: string,
  rows: ReadonlyArray<{ class_id: string } & EnrollmentRangeRow>,
  examDates: readonly string[],
): Promise<DaySlots> {
  const paused = daySlotsNeeded(rows);
  const ended = [...new Set(examDates)].flatMap((date) =>
    rows.flatMap((row) =>
      endedWithClassBefore(toEnrollmentRange(row), date) ? [{ classId: row.class_id, date }] : [],
    ),
  );
  if (!paused && ended.length === 0) return new Map();
  const need = {
    classIds: [...new Set([...(paused?.classIds ?? []), ...ended.map((e) => e.classId)])],
    dates: [...new Set([...(paused?.dates ?? []), ...ended.map((e) => e.date)])],
  };
  const db = getDb();
  if (!db) throw new Error('讀不到考試那天的課（沒有資料庫連線）');
  const { rows: lessons } = await db.query(
    `select class_id, session_date::text as session_date,
            start_time::text as start_time, end_time::text as end_time, attendee_ids
       from public.sessions
      where org_id = $1::uuid and class_id = any($2::uuid[]) and session_date = any($3::date[])
        and status <> 'cancelled'`,
    [orgId, need.classIds, need.dates],
  );
  return toDaySlots(lessons as Parameters<typeof toDaySlots>[0]);
}

/**
 * 這個人在這堂的名單上是什麼情況（#3402）：不在名單＝undefined；停權／繳費前＝原因（照列、標出來、不算應到）；
 * 正常＝null。退班又重報會有兩筆報名，有一筆沒停就是正常。
 * 補課沒排到他＝不在名單，停權中也不列（#3471）。`ranges` 都是這位學生在這班的報名
 */
export function rosterStateOf(
  ranges: readonly EnrollmentSpan[],
  studentId: string | null | undefined,
  session: RosterSession & { readonly date: string },
): PauseKind | null | undefined {
  // 同一班又重新報名的：那天有效的那筆說了算，跟著班結束的舊報名不算（SQL 版同一條）
  const current = ranges.filter((range) => coversSession(range, session.date, session));
  const states = (current.length > 0 ? current : ranges)
    .filter((range) => coversRosterSession(range, studentId, session))
    .map((range) => pauseOn(range, session.date, session));
  return states.includes(null) ? null : states[0];
}

export interface AttendanceTally {
  presentCount: number;
  onLeaveCount: number;
  absentCount: number;
}

/**
 * 出勤記錄依 event 分組計數。
 *
 * 沒有記錄的 event **不會出現在回傳的 map 裡** —— 呼叫端要自己給零值。
 * 回一個「全 0」的預設物件會讓「這堂沒點名」跟「這堂全缺席」長得一樣。
 */
export function tallyAttendance(
  records: ReadonlyArray<{ eventId: string; status: string }>,
): Map<string, AttendanceTally> {
  return tallyAttendanceCounts(records.map((record) => ({ ...record, count: 1 })));
}

/**
 * 同上，但吃「每個 event × 狀態有幾筆」（#1928：在 SQL 裡 `count … group by` 好，不把出勤列撈回來數，
 * 才不會被 PostgREST 的 1000 列截斷）。**狀態對應只寫在這裡一份**，`tallyAttendance` 也走這支。
 */
export function tallyAttendanceCounts(
  rows: ReadonlyArray<{ eventId: string; status: string; count: number }>,
): Map<string, AttendanceTally> {
  const tally = new Map<string, AttendanceTally>();

  for (const row of rows) {
    let entry = tally.get(row.eventId);
    if (!entry) {
      entry = { presentCount: 0, onLeaveCount: 0, absentCount: 0 };
      tally.set(row.eventId, entry);
    }

    // 未知狀態不計入任何一欄。enum 只有三種，多出來的值是資料問題不是新分類
    if (row.status === 'present') entry.presentCount += row.count;
    else if (row.status === 'on_leave') entry.onLeaveCount += row.count;
    else if (row.status === 'absent') entry.absentCount += row.count;
  }

  return tally;
}

/**
 * 跟著班結束、原本在籍的，照在籍算（#3476）：狀態是退班，但收班快照記的是在籍。REST 三段一起用：
 * select 加 `WITH_CLASS_EMBED`、`.eq('enrollment_end_snapshots.status', 'active')`（只篩嵌入的列）、
 * `.or(orEndedWithClass(…))`。SQL 版是 `period-moves.ts` 的 `BILLABLE_SQL`
 */
export const WITH_CLASS_EMBED = 'enrollment_end_snapshots(status)';
export const orEndedWithClass = (...statuses: string[]): string =>
  `status.in.(${statuses.join(',')}),and(status.eq.withdrawal,enrollment_end_snapshots.not.is.null)`;

/** 跟著班結束的人，班結束前的狀態；自己退班的、還沒結束的是 null。列要帶 `WITH_CLASS_EMBED` */
export function statusBeforeClassEnd<S extends string>(row: {
  readonly status: S;
  readonly enrollment_end_snapshots?: { readonly status: S } | null;
}): S | null {
  // enrollment_id 是 unique，PostgREST 回一個物件；收班前就辦了退班的，快照記的是退班
  const before = row.enrollment_end_snapshots?.status;
  return row.status === 'withdrawal' && before && before !== 'withdrawal' ? before : null;
}

/**
 * 他是跟著班結束的，而且 `date` 在他結束日之後 —— 這種人那天只認補課名單（#3473、#3471）。SQL 版是 `ENDED_WITH_CLASS_BEFORE_SQL`。
 * 看他自己的結束日，不看班的：班重開、他沒勾回來的，名單上有他就還算。
 *
 * 本來就排定提早離開的不算：他的結束日早於班的結束日，也早於 `date`（收過班的都看收班前）。
 * 改到期日不會把他從補課名單拿掉，收班記的又是在籍，不擋會把他算進離開之後的課。
 */
export function endedWithClassBefore(
  range: Pick<EnrollmentSpan, 'effectiveTo' | 'classEnd'>,
  date: string,
): boolean {
  if (
    !range.classEnd ||
    range.classEnd.suspended ||
    range.effectiveTo === null ||
    range.effectiveTo >= date
  )
    return false;
  const { own, classBefore } = range.classEnd;
  return own === null || own >= date || (classBefore !== null && own >= classBefore);
}

/** 他停在 `effectiveTo` 是因為班結束，不是自己提早走（算錢用，班重開之後才分得出來）。停權到班結束的也算。沒有結束日的是 false */
export const leftWithClass = ({
  effectiveTo: to,
  classEnd: mark,
}: Pick<EnrollmentSpan, 'effectiveTo' | 'classEnd'>): boolean =>
  !!mark &&
  to !== null &&
  (mark.own === null ||
    mark.own > to ||
    (mark.classBefore !== null && mark.own >= mark.classBefore));
