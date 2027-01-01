import { DAILY_SESSION_SQL } from './attendance-mode';
import { CARD_ON_DAY_SQL, SESSION_ENDED_SQL } from './card-days';
import { clearKeepsInTx, undecidedSessions, type KeepUndoAudit } from './cancelled-unmade';
import type { Queryable } from './identity-sql';
import { CLASS_END_RUN_ID_SQL, JOINED_AFTER_CANCEL_SQL, SINGLY_ADDED_SQL } from './period-sessions';
import { makeupLeaves } from './makeup-leave';
import { hasOtherClassSql } from './meal-other-class-sql';
import { missedByMakeups, type MissedMakeup } from './missed-bill-notice';
import { recalcLeaveAttendance } from './session-move-attendance';
import { OCCUPYING_SESSION_STATUSES } from './session-occupancy';
import { packsLeft } from './session-pack-sql';
import {
  COVERS_SESSION_SQL,
  ENROLLED_ON_SESSION_SQL,
  ENROLLED_STATUS_SQL,
  pausedOnSessionSql,
  SUSPENSIONS_SQL,
} from './session-roster';
import { getCurrentTaipeiDateString } from './taipei-date';

/**
 * 排一堂補課（#3471 ②）：加課、連停課、存名單、寫異動，同一筆交易。單堂加補課與整批安排補課（#3472）共用。
 *
 * - 補課一律有名單，名單存 student id。能勾的是補課那堂在這班上的人。
 * - 這裡不驗老師（呼叫端用 `@clessia/schedule-rules`）、不管權限與分校、不發通知；通知在 commit 之後由呼叫端發一次「補課」。
 * - 先用 `lockForMakeupInTx` 一次鎖好整批，再一堂一堂寫；同批互撞也擋得到。
 */

export type MakeupErrorCode =
  | 'TARGET_NOT_FOUND'
  | 'TARGET_NOT_CANCELLED'
  | 'MAKEUP_TARGET_ALREADY_COVERED'
  | 'CLASS_CONFLICT'
  | 'CLASS_INACTIVE'
  | 'CLASS_NOT_REOPENED'
  | 'AFTER_CLASS_END'
  | 'INVALID_TIME_RANGE'
  | 'ATTENDEES_REQUIRED'
  | 'ATTENDEE_NOT_ELIGIBLE'
  | 'ATTENDEE_ALREADY_CAME'
  | 'ATTENDANCE_NOT_TAKEN'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_CANCELLED'
  | 'NOT_SINGLY_ADDED'
  | 'DIFFERENT_CLASS'
  | 'NO_ATTENDEE_LIST';

const MESSAGES: Record<MakeupErrorCode, string> = {
  TARGET_NOT_FOUND: '找不到要補的那堂課',
  TARGET_NOT_CANCELLED: '只能補已停課的課堂',
  MAKEUP_TARGET_ALREADY_COVERED: '那堂停課已經有補課了',
  CLASS_CONFLICT: '同班級於此時段已有課堂',
  CLASS_INACTIVE: '班級已停用',
  CLASS_NOT_REOPENED: '這堂是班級結束時取消的，要先恢復開班才能補',
  AFTER_CLASS_END: '補課日期晚於班級結束日，請改日期或先改班級結束日',
  INVALID_TIME_RANGE: '開始時間需早於結束時間',
  ATTENDEES_REQUIRED: '補課名單裡沒有學生，請先加人',
  ATTENDEE_NOT_ELIGIBLE: '名單裡有人補課那天不在這班，請重新整理後再選',
  ATTENDEE_ALREADY_CAME: '這堂已經有人出席，有出席的學生不能拿掉',
  ATTENDANCE_NOT_TAKEN: '這堂課還沒有點名。請先點名，再指定成補課。',
  SESSION_NOT_FOUND: '課堂不存在',
  SESSION_CANCELLED: '這堂課已經停課，不能當補課',
  NOT_SINGLY_ADDED: '這是平常排定的課，不能當補課。請到停課那堂按「加開補課」。',
  DIFFERENT_CLASS: '只能補同一個班的課堂',
  NO_ATTENDEE_LIST: '這堂是全班一起上的課，沒有補課名單可以改',
};

export class MakeupError extends Error {
  constructor(
    readonly code: MakeupErrorCode,
    /** 整批時知道是哪一堂 */
    readonly cancelledSessionId: string,
    message: string = MESSAGES[code],
  ) {
    super(message);
  }
}

/** 一次鎖好要補的停課堂、班那天、老師那天，都照固定順序，兩批同時存才不會互卡 */
export async function lockForMakeupInTx(
  db: Queryable,
  orgId: string,
  items: ReadonlyArray<{
    readonly cancelledSessionId: string;
    readonly date: string;
    readonly teacherId: string | null;
  }>,
): Promise<void> {
  const { rows } = await db.query(
    `select id, class_id from public.sessions
      where org_id = $1::uuid and id = any($2::uuid[]) order by id for update`,
    [orgId, items.map((i) => i.cancelledSessionId)],
  );
  const classOf = new Map(
    (rows as Array<{ id: string; class_id: string }>).map((r) => [r.id, r.class_id]),
  );
  const keys = items.flatMap((i) => [
    `makeup:${orgId}:class:${classOf.get(i.cancelledSessionId) ?? ''}:${i.date}`,
    ...(i.teacherId ? [`makeup:${orgId}:teacher:${i.teacherId}:${i.date}`] : []),
  ]);
  for (const key of [...new Set(keys)].sort()) {
    await db.query('select pg_advisory_xact_lock(hashtextextended($1::text, 0))', [key]);
  }
}

/** 為什麼不用補、或要標什麼。沒收過錢的兩種（`…_unbilled`）照樣要補 */
export type MakeupNote =
  | 'refunded'
  | 'not_enrolled_then'
  | 'not_listed_then'
  | 'suspended_then'
  | 'no_sessions_left'
  | 'class_end_unbilled'
  | 'suspended_unbilled';

/** 停課那堂（`t`）這位學生（`st`）的錢：退過、班結束時沒收、開帳時因停權沒收 */
const waivedSql = (source: string) => `exists (
  select 1 from public.session_waivers w join public.enrollments e on e.id = w.enrollment_id
   where w.session_id = t.id and e.student_id = st.id and w.amount > 0 and ${source})`;
const REFUNDED_SQL = waivedSql("w.source <> 'class_end'");
const CLASS_END_UNBILLED_SQL = waivedSql("w.source = 'class_end'");
const SUSPENDED_UNBILLED_SQL = `exists (
  select 1 from public.invoice_items ii
    join public.invoices i on i.id = ii.invoice_id
    join public.enrollments e on e.id = ii.enrollment_id
   where i.org_id = t.org_id and i.voided_at is null and ii.type = 'tuition'
     and e.class_id = t.class_id and e.student_id = st.id and t.id = any(ii.suspended_session_ids))`;

export interface MakeupCandidate {
  readonly studentId: string;
  readonly enrollmentId: string;
  readonly name: string;
  /** 在不在名單上：存過名單的照名單，還沒存過的由後端判 */
  readonly checked: boolean;
  readonly notes: readonly MakeupNote[];
  /** 那堂他已經出席：一定在名單上，不能拿掉 */
  readonly attended: boolean;
  /** 那堂請假了；留在名單上，刪假單就自己恢復 */
  readonly onLeave: boolean;
  /** 堂數制還剩幾堂；不是堂數制＝null */
  readonly sessionsLeft: number | null;
  /** 不勾他時那天的餐：`cancel` 會取消、`today` 今天的照收、`billed` 已開進帳單；沒有餐、那天還有別的課＝null */
  readonly meal: 'cancel' | 'today' | 'billed' | null;
  /** 上完了、第一次指定，他還沒點名：點完才能指定（不然分不出誰來過） */
  readonly unmarked: boolean;
  /** 財務對停課那堂選過「不退」；排進補課就取消 */
  readonly decision: 'keep' | null;
  /** 有家長收得到通知（同 `notifyParents`）；學生本人有帳號不算 */
  readonly parentReachable: boolean;
}

/** 停課那堂（`t`）這位學生（`st`）算不算在班上，跟學費同一條；繳費前那段照收，所以照算 */
const onCancelledSql = (suspended: boolean) => `exists (
  select 1 from public.sessions s
    join public.enrollments e on e.class_id = s.class_id and e.student_id = st.id
   where s.id = t.id and ${ENROLLED_STATUS_SQL} and ${COVERS_SESSION_SQL}
     and not (${JOINED_AFTER_CANCEL_SQL})
     and ${suspended ? '' : 'not '}${pausedOnSessionSql(SUSPENSIONS_SQL)})`;

/** 停掉的那堂（`t`）自己就是補課、名單上沒有他（`st`）。停課以後才報名的不算，那是另一個原因 */
const NOT_LISTED_THEN_SQL = `(st.id <> all(t.attendee_ids) and exists (
  select 1 from public.sessions s
    join public.enrollments e on e.class_id = s.class_id and e.student_id = st.id
   where s.id = t.id and e.effective_from <= s.session_date and not (${JOINED_AFTER_CANCEL_SQL})))`;

/** 離開 `sessionParam` 那堂之後，那天還有沒有別的課。`m`＝餐、`xc`＝那堂的班 */
const staysForMealSql = (sessionParam: string) =>
  hasOtherClassSql({
    leaving: `s.id = ${sessionParam}::uuid`,
    leavingStillComes: 'false',
    leavingCampuses: 'select xc.campus_id',
  });

/**
 * 每一堂停課可以排誰來補（補課那堂在這班上的人），`checked` 是要補的。順序同 `items`。
 * 停課那堂傳補課自己＝連結已經解除、只改名單：沒有對應的停課，不標退費以外的事。
 * `sessionId`＝拿已經加開的那堂來補：存過名單的照名單，不重新算；還沒存過而且上完了，只有出席的算（擁有者 1/1）。
 */
export async function makeupCandidates(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly items: ReadonlyArray<{
      readonly cancelledSessionId: string;
      readonly date: string;
      readonly startTime: string;
      readonly endTime: string;
      readonly sessionId?: string;
    }>;
  },
): Promise<MakeupCandidate[][]> {
  const { orgId } = input;
  const out: MakeupCandidate[][] = [];
  for (const item of input.items) {
    const { rows } = await db.query(
      `select distinct on (st.name, st.id)
              e.id as enrollment_id, st.id as student_id, st.name, e.billing_mode::text as billing_mode,
              t.id = $6::uuid or ${onCancelledSql(false)} as was_in,
              ${onCancelledSql(true)} as suspended_then,
              ${NOT_LISTED_THEN_SQL} as not_listed_then,
              ${REFUNDED_SQL} as refunded,
              ${CLASS_END_UNBILLED_SQL} as class_end_unbilled,
              ${SUSPENDED_UNBILLED_SQL} as suspended_unbilled,
              (select st.id = any(d.attendee_ids) from public.sessions d
                where d.id = $6::uuid and d.org_id = t.org_id) as listed,
              (select ar.status::text from public.sessions d
                 join public.attendance_records ar on ar.event_id = d.event_id
                where d.id = $6::uuid and d.org_id = t.org_id and ar.student_id = st.id) as att,
              exists (select 1 from public.sessions s
                       where s.id = $6::uuid and s.org_id = t.org_id and ${SESSION_ENDED_SQL}) as ended,
              -- 刷卡分校那天有人刷過卡，沒紀錄就是沒來，不算還沒點
              exists (select 1 from public.sessions s
                        join public.classes c on c.id = s.class_id
                        join public.campuses ca on ca.id = c.campus_id
                       where s.id = $6::uuid and s.org_id = t.org_id and s.attendee_ids is null
                         and ${SESSION_ENDED_SQL} and not (${DAILY_SESSION_SQL} and ${CARD_ON_DAY_SQL})
                         and not exists (select 1 from public.attendance_records ar
                                          where ar.event_id = s.event_id and ar.student_id = st.id)
                     ) as unmarked,
              exists (select 1 from public.session_waivers w
                        join public.enrollments e on e.id = w.enrollment_id
                       where w.session_id = t.id and e.student_id = st.id
                         and w.source = 'class_cancel' and w.keep_reason is not null) as kept,
              exists (select 1 from public.parent_student_relations r
                        join public.parents p on p.id = r.parent_id
                       where r.student_id = st.id and p.org_id = t.org_id
                         and p.status = 'active') as parent_reachable,
              (select case when m.invoice_item_id is not null then 'billed'
                           when m.meal_date > $7::date then 'cancel' else 'today' end
                 from public.sessions x
                 join public.classes xc on xc.id = x.class_id
                 join public.meal_records m on m.org_id = x.org_id and m.meal_date = x.session_date
                where x.id = $6::uuid and x.org_id = t.org_id and m.student_id = st.id and m.ordered
                  and m.meal_date >= $7::date and not ${staysForMealSql('$6')}
                order by 1 limit 1) as meal
         from public.sessions t
         cross join lateral (select t.class_id, $3::date as session_date, $4::time as start_time,
                                    $5::time as end_time, null::uuid[] as attendee_ids) s
         join public.enrollments e on e.class_id = t.class_id and e.org_id = t.org_id
         join public.students st on st.id = e.student_id
        where t.org_id = $1::uuid and t.id = $2::uuid and ${ENROLLED_ON_SESSION_SQL}
        order by st.name, st.id, e.effective_from desc, e.id`,
      [
        orgId,
        item.cancelledSessionId,
        item.date,
        item.startTime,
        item.endTime,
        item.sessionId ?? null,
        getCurrentTaipeiDateString(),
      ],
    );
    const people = rows as Array<{
      enrollment_id: string;
      student_id: string;
      name: string;
      billing_mode: string;
      was_in: boolean;
      suspended_then: boolean;
      /** 那堂沒有名單＝null */
      not_listed_then: boolean | null;
      refunded: boolean;
      class_end_unbilled: boolean;
      suspended_unbilled: boolean;
      /** 在不在那堂現在的名單上；還沒有名單＝null */
      listed: boolean | null;
      att: string | null;
      ended: boolean;
      unmarked: boolean;
      kept: boolean;
      parent_reachable: boolean;
      meal: MakeupCandidate['meal'];
    }>;
    // ponytail: 有堂數的人逐位查出勤；整批清單慢了再改成一次查多人
    const lefts = await packsLeft(db, {
      orgId,
      enrollmentIds: people.map((p) => p.enrollment_id),
      today: getCurrentTaipeiDateString(),
    });
    out.push(
      people.map((p) => {
        const left = lefts.get(p.enrollment_id) ?? (p.billing_mode === 'session_pack' ? 0 : null);
        const off: MakeupNote[] = [
          ...(p.refunded ? (['refunded'] as const) : []),
          ...(p.was_in
            ? []
            : ([
                p.not_listed_then
                  ? 'not_listed_then'
                  : p.suspended_then
                    ? 'suspended_then'
                    : 'not_enrolled_then',
              ] as const)),
          ...(left !== null && left <= 0 ? (['no_sessions_left'] as const) : []),
        ];
        return {
          studentId: p.student_id,
          enrollmentId: p.enrollment_id,
          name: p.name,
          // 換補另一堂也照存過的名單：重新算的話，上完沒來的人會變成補到（#3471）
          checked: p.att === 'present' || (p.listed ?? (!p.ended && off.length === 0)),
          attended: p.att === 'present',
          onLeave: p.att === 'on_leave',
          notes: [
            ...off,
            ...(p.class_end_unbilled ? (['class_end_unbilled'] as const) : []),
            ...(p.suspended_unbilled ? (['suspended_unbilled'] as const) : []),
          ],
          sessionsLeft: left,
          meal: p.meal,
          unmarked: p.unmarked,
          decision: p.kept ? 'keep' : null,
          parentReachable: p.parent_reachable,
        };
      }),
    );
  }
  return out;
}

/** 補課那天停權的人：排不進名單，只告訴行政為什麼沒有他。`sessionId`＝這班的任一堂 */
export async function suspendedOnDay(
  db: Queryable,
  p: {
    readonly orgId: string;
    readonly sessionId: string;
    readonly date: string;
    readonly startTime: string;
    readonly endTime: string;
  },
): Promise<string[]> {
  const { rows } = await db.query(
    `select st.name
       from public.sessions t
       cross join lateral (select t.class_id, $3::date as session_date, $4::time as start_time,
                                  $5::time as end_time, null::uuid[] as attendee_ids) s
       join public.enrollments e on e.class_id = t.class_id and e.org_id = t.org_id
       join public.students st on st.id = e.student_id
      where t.org_id = $1::uuid and t.id = $2::uuid and ${ENROLLED_STATUS_SQL}
        and ${COVERS_SESSION_SQL}
      group by st.id, st.name
     having bool_and(${pausedOnSessionSql(SUSPENSIONS_SQL)})
      order by st.name, st.id`,
    [p.orgId, p.sessionId, p.date, p.startTime, p.endTime],
  );
  return (rows as Array<{ name: string }>).map((r) => r.name);
}

export interface CreateMakeupInput {
  readonly orgId: string;
  readonly cancelledSessionId: string;
  readonly date: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly teacherId: string | null;
  /** student id */
  readonly attendeeIds: readonly string[];
  readonly reason: string | null;
  readonly userId: string;
  readonly actorName: string | null;
  /** 整批安排時同一批一個；單堂 null */
  readonly batchId: string | null;
}

export interface CreatedMakeup {
  readonly sessionId: string;
  readonly classId: string;
  /** 之前記「不退（照收）」、這次排到補課所以拿掉的；稽核由呼叫端 commit 之後寫 */
  readonly clearedKeeps: ReadonlyArray<{ enrollmentId: string; sessionId: string }>;
  /** 這次排到補課的人裡，開帳時沒算到那堂的（#3697）；通知由呼叫端 commit 之後發 */
  readonly missedMakeups: readonly MissedMakeup[];
}

/** 寫一堂補課；不成立丟 `MakeupError`，呼叫端整筆 rollback。先呼叫過 `lockForMakeupInTx` */
export async function createMakeupSessionInTx(
  db: Queryable,
  input: CreateMakeupInput,
): Promise<CreatedMakeup> {
  const { orgId, cancelledSessionId, date, startTime, endTime } = input;
  const fail = (code: MakeupErrorCode) => new MakeupError(code, cancelledSessionId);
  const attendeeIds = [...new Set(input.attendeeIds)];
  if (startTime >= endTime) throw fail('INVALID_TIME_RANGE');
  if (attendeeIds.length === 0) throw fail('ATTENDEES_REQUIRED');

  const { rows } = await db.query(
    `select s.class_id, s.status, s.session_date::text as session_date, c.is_active,
            c.end_date::text as class_end, r.id is not null and r.reopened_at is null as class_ended,
            exists (select 1 from public.sessions m where m.org_id = s.org_id
                     and m.makeup_for_session_id = s.id and m.status <> 'cancelled') as covered,
            exists (select 1 from public.sessions o
                     where o.org_id = s.org_id and o.class_id = s.class_id and o.session_date = $3::date
                       and (o.start_time = $4::time or (o.status = any($6::text[])
                            and o.start_time < $5::time and o.end_time > $4::time))) as clash
       from public.sessions s
       join public.classes c on c.id = s.class_id and c.org_id = s.org_id
       left join public.class_end_runs r on r.id = (${CLASS_END_RUN_ID_SQL})
      where s.org_id = $1::uuid and s.id = $2::uuid`,
    [orgId, cancelledSessionId, date, startTime, endTime, [...OCCUPYING_SESSION_STATUSES]],
  );
  const target = rows[0] as
    | {
        class_id: string;
        status: string;
        session_date: string;
        is_active: boolean;
        class_end: string | null;
        class_ended: boolean;
        covered: boolean;
        clash: boolean;
      }
    | undefined;
  if (!target) throw fail('TARGET_NOT_FOUND');
  if (target.status !== 'cancelled') throw fail('TARGET_NOT_CANCELLED');
  if (target.class_ended) throw fail('CLASS_NOT_REOPENED');
  if (!target.is_active) throw fail('CLASS_INACTIVE');
  if (target.covered) throw fail('MAKEUP_TARGET_ALREADY_COVERED');
  if (target.class_end && date > target.class_end) throw fail('AFTER_CLASS_END');
  // 同一時間開始的連停課那堂也算撞（唯一鍵 class_id＋日期＋開始時間）
  if (target.clash) throw fail('CLASS_CONFLICT');

  const [candidates] = await makeupCandidates(db, {
    orgId,
    items: [{ cancelledSessionId, date, startTime, endTime }],
  });
  const eligible = new Set(candidates!.map((x) => x.studentId));
  if (attendeeIds.some((id) => !eligible.has(id))) throw fail('ATTENDEE_NOT_ELIGIBLE');

  const arranged = await enrollmentsOf(db, orgId, target.class_id, attendeeIds);
  const { rows: made } = await db.query(
    `insert into public.sessions (org_id, class_id, session_date, start_time, end_time, teacher_id,
       assignment_status, status, created_by, makeup_for_session_id, attendee_ids)
     values ($1, $2, $3, $4, $5, $6::uuid, $7, 'scheduled', $8, $9, $10::uuid[]) returning id`,
    [
      orgId,
      target.class_id,
      date,
      startTime,
      endTime,
      input.teacherId,
      input.teacherId ? 'assigned' : 'unassigned',
      input.userId,
      cancelledSessionId,
      attendeeIds,
    ],
  );
  const sessionId = (made[0] as { id: string }).id;
  const missedMakeups = await missedByMakeups(db, {
    orgId,
    makeupIds: [sessionId],
    enrollmentIds: arranged,
  });
  // 兩筆都要：學費靠 `creation` 認加開的課，只寫 `makeup` 的話，解除連結後那堂會算進學費的堂數
  await db.query(
    `insert into public.schedule_changes (org_id, session_id, change_type, new_session_date,
       new_start_time, new_end_time, reason, created_by_name, operation_source, batch_id)
     values ($1, $2, 'creation', $3, $4, $5, $6, $7, $8, $9),
            ($1, $2, 'makeup', $3, $4, $5, $10, $7, $8, $9)`,
    [
      orgId,
      sessionId,
      date,
      startTime,
      endTime,
      input.reason,
      input.actorName,
      input.batchId ? 'batch' : 'single',
      input.batchId,
      `補 ${target.session_date} 停課`,
    ],
  );
  const clearedKeeps = await clearKeepsInTx(db, {
    orgId,
    sessionIds: [cancelledSessionId],
    enrollmentIds: arranged,
    audit: keepUndoAudit(input, sessionId),
  });
  return { sessionId, classId: target.class_id, clearedKeeps, missedMakeups };
}

export interface DesignateMakeupInput {
  readonly orgId: string;
  /** 單獨加開的那堂；已經上完的也可以 */
  readonly sessionId: string;
  readonly cancelledSessionId: string;
  /** student id */
  readonly attendeeIds: readonly string[];
  readonly userId: string;
  readonly actorName: string | null;
}

/** 把一堂單獨加開的課指定成補課：連結、名單、流水、清掉「不退」同一筆交易；不成立丟 `MakeupError` */
export async function designateMakeupInTx(
  db: Queryable,
  input: DesignateMakeupInput,
): Promise<
  CreatedMakeup &
    RosterSideEffects & {
      readonly date: string;
      readonly added: readonly string[];
      readonly swap: MakeupSwap | null;
    }
> {
  const { orgId, sessionId, cancelledSessionId } = input;
  const fail = (code: MakeupErrorCode, message?: string) =>
    new MakeupError(code, cancelledSessionId, message);
  const attendeeIds = [...new Set(input.attendeeIds)];
  // 兩堂一起鎖、照固定順序：同時指定同一堂停課的，後到的看得到前一個
  await db.query(
    `select id from public.sessions
      where org_id = $1::uuid and id = any($2::uuid[]) order by id for update`,
    [orgId, [sessionId, cancelledSessionId]],
  );
  const { rows } = await db.query(
    `select s.id, s.class_id, s.status::text as status, s.session_date::text as date,
            to_char(s.start_time, 'HH24:MI') as start_time, to_char(s.end_time, 'HH24:MI') as end_time,
            ${SINGLY_ADDED_SQL} as added, s.attendee_ids, s.makeup_for_session_id,
            r.id is not null and r.reopened_at is null as class_ended,
            exists (select 1 from public.sessions m where m.org_id = s.org_id and m.id <> $2::uuid
                     and m.makeup_for_session_id = s.id and m.status <> 'cancelled') as covered
       from public.sessions s
       left join public.class_end_runs r on r.id = (${CLASS_END_RUN_ID_SQL})
      where s.org_id = $1::uuid and s.id in ($2::uuid, $3::uuid)`,
    [orgId, sessionId, cancelledSessionId],
  );
  const found = rows as Array<{
    id: string;
    class_id: string;
    status: string;
    date: string;
    start_time: string;
    end_time: string;
    added: boolean;
    attendee_ids: string[] | null;
    makeup_for_session_id: string | null;
    class_ended: boolean;
    covered: boolean;
  }>;
  const session = found.find((r) => r.id === sessionId);
  const target = found.find((r) => r.id === cancelledSessionId);
  if (!session) throw fail('SESSION_NOT_FOUND');
  if (!target) throw fail('TARGET_NOT_FOUND');
  if (target.class_id !== session.class_id) throw fail('DIFFERENT_CLASS');
  if (target.status !== 'cancelled') throw fail('TARGET_NOT_CANCELLED');
  if (session.status === 'cancelled') throw fail('SESSION_CANCELLED');
  if (!session.added) {
    const [, month, dayOfMonth] = target.date.split('-').map(Number);
    throw fail(
      'NOT_SINGLY_ADDED',
      `這是平常排定的課，不能當補課。請到 ${month}/${dayOfMonth} 停課那堂按「加開補課」。`,
    );
  }
  if (target.class_ended) throw fail('CLASS_NOT_REOPENED');
  if (target.covered) throw fail('MAKEUP_TARGET_ALREADY_COVERED');
  if (attendeeIds.length === 0) throw fail('ATTENDEES_REQUIRED');

  const [candidates] = await makeupCandidates(db, {
    orgId,
    items: [
      {
        cancelledSessionId,
        date: session.date,
        startTime: session.start_time,
        endTime: session.end_time,
        sessionId,
      },
    ],
  });
  const eligible = new Set(candidates!.map((x) => x.studentId));
  if (attendeeIds.some((id) => !eligible.has(id))) throw fail('ATTENDEE_NOT_ELIGIBLE');
  if (candidates!.some((x) => x.attended && !attendeeIds.includes(x.studentId))) {
    throw fail('ATTENDEE_ALREADY_CAME');
  }
  const unmarked = candidates!.filter((x) => x.unmarked);
  if (unmarked.length > 0) {
    throw fail(
      'ATTENDANCE_NOT_TAKEN',
      unmarked.length < candidates!.length
        ? `${unmarked.map((x) => x.name).join('、')}還沒有點名。請先點完，再指定成補課。`
        : undefined,
    );
  }

  const roster = rosterDiff(session.attendee_ids ?? [...eligible], attendeeIds, eligible);
  const arranged = await enrollmentsOf(db, orgId, session.class_id, attendeeIds);
  // 本來就補這堂的：連結沒變，只有新加進來的人才算剛排到
  const relinked = session.makeup_for_session_id !== cancelledSessionId;
  await db.query(
    `update public.sessions set makeup_for_session_id = $3, attendee_ids = $4::uuid[]
      where org_id = $1::uuid and id = $2::uuid`,
    [orgId, sessionId, cancelledSessionId, roster.attendeeIds],
  );
  const missedMakeups = await missedByMakeups(db, {
    orgId,
    makeupIds: [sessionId],
    enrollmentIds: relinked
      ? arranged
      : await enrollmentsOf(db, orgId, session.class_id, roster.added),
  });
  let changeId: string | null = null;
  if (relinked) {
    const { rows: change } = await db.query(
      `insert into public.schedule_changes (org_id, session_id, change_type, reason, created_by_name)
       values ($1, $2, 'makeup', $3, $4) returning id`,
      [orgId, sessionId, `補 ${target.date} 停課`, input.actorName],
    );
    changeId = (change[0] as { id: string }).id;
  }
  const clearedKeeps = await clearKeepsInTx(db, {
    orgId,
    sessionIds: [cancelledSessionId],
    enrollmentIds: arranged,
    audit: keepUndoAudit(input, sessionId),
  });
  const effects = await applyRosterChange(db, {
    orgId,
    sessionId,
    userId: input.userId,
    added: roster.added,
    removed: roster.removed,
  });
  const removedEnrollments = await enrollmentsOf(db, orgId, session.class_id, roster.removed);
  const from = session.makeup_for_session_id;
  const swap =
    from && changeId
      ? {
          changeId,
          toDate: target.date,
          ...(await swapEffects(db, { orgId, from, to: cancelledSessionId })),
        }
      : null;
  return {
    sessionId,
    classId: session.class_id,
    date: session.date,
    added: roster.added,
    clearedKeeps,
    missedMakeups,
    removedEnrollments,
    swap,
    ...effects,
  };
}

/** 換補另一堂之後，原本那堂會多退一次的人 */
export interface RefundTwice {
  readonly studentId: string;
  readonly name: string;
  /** 新補的那堂：退過錢；false＝班結束或停權，那時就沒收 */
  readonly refunded: boolean;
}

export interface MakeupSwap {
  /** 這次異動那一筆，通知去重用 */
  readonly changeId: string;
  readonly fromDate: string;
  readonly toDate: string;
  readonly refundTwice: readonly RefundTwice[];
}

/**
 * 補課從 `from` 換成補 `to` 之後（連結已經換好才呼叫）：`to` 退過錢或沒收過錢、又算補到的人，
 * `from` 會回停課清單，財務再退就退兩堂（#3471，反方席 12-31）。
 * 誰回清單、誰算補到都問停課清單自己那兩支：勾了沒來的照收＝算補到，上課前先請假的不算。
 */
async function swapEffects(
  db: Queryable,
  p: { readonly orgId: string; readonly from: string; readonly to: string },
): Promise<Pick<MakeupSwap, 'fromDate' | 'refundTwice'>> {
  const back = await undecidedSessions(db, { orgId: p.orgId, sessionIds: [p.from] });
  const left = await makeupLeaves(db, { orgId: p.orgId, sessionIds: [p.to] });
  const { rows } = await db.query(
    `select st.id as "studentId", st.name, ${REFUNDED_SQL} as refunded
       from public.sessions t
       join public.sessions m on m.org_id = t.org_id and m.makeup_for_session_id = t.id
        and m.status <> 'cancelled'
       join public.students st on st.id = any(m.attendee_ids)
      where t.org_id = $1::uuid and t.id = $2::uuid and st.id = any($3::uuid[])
        and (${REFUNDED_SQL} or ${CLASS_END_UNBILLED_SQL} or ${SUSPENDED_UNBILLED_SQL})
      order by st.name, st.id`,
    [p.orgId, p.to, back.map((b) => b.studentId)],
  );
  const { rows: from } = await db.query(
    'select session_date::text as date from public.sessions where org_id = $1::uuid and id = $2::uuid',
    [p.orgId, p.from],
  );
  return {
    fromDate: (from[0] as { date: string }).date,
    refundTwice: (rows as RefundTwice[]).filter((r) => !left.has(`${p.to}|${r.studentId}`)),
  };
}

/** 存檔前先算：真的換一次再退回，跟存檔後的通知同一份條件。要在交易裡呼叫；沒有在補別堂＝空的 */
export async function previewRefundTwice(
  db: Queryable,
  p: {
    readonly orgId: string;
    readonly sessionId: string;
    readonly to: string;
    /** 可以勾的人都放進去，由畫面照現在的勾挑 */
    readonly studentIds: readonly string[];
  },
): Promise<ReadonlySet<string>> {
  const { rows } = await db.query(
    `select makeup_for_session_id as "from" from public.sessions
      where org_id = $1::uuid and id = $2::uuid`,
    [p.orgId, p.sessionId],
  );
  const from = (rows[0] as { from: string | null } | undefined)?.from;
  if (!from || from === p.to) return new Set();
  await db.query('savepoint swap_preview', []);
  try {
    await db.query(
      `update public.sessions set makeup_for_session_id = $3, attendee_ids = $4::uuid[]
        where org_id = $1::uuid and id = $2::uuid
          -- 剛被別堂補走的不換（唯一鍵），存檔時會回 409
          and not exists (select 1 from public.sessions m where m.makeup_for_session_id = $3::uuid
                           and m.status <> 'cancelled' and m.id <> $2::uuid)`,
      [p.orgId, p.sessionId, p.to, p.studentIds],
    );
    const { refundTwice } = await swapEffects(db, { orgId: p.orgId, from, to: p.to });
    return new Set(refundTwice.map((r) => r.studentId));
  } finally {
    await db.query('rollback to savepoint swap_preview', []);
  }
}

export interface RosterSideEffects {
  /** 拿掉的人那天沒有別的課，一起取消的餐：學生 id → 日期（已開帳、今天的不動） */
  readonly cancelledMeals: ReadonlyMap<string, readonly string[]>;
  /** 拿掉的人在這班的報名（發「不用來」用） */
  readonly removedEnrollments: readonly string[];
}

/**
 * 名單怎麼變。名單存好後才退班、停權的人已經不能勾，沒送來不算拿掉：不通知、不動餐，名單留著他（#3471）——
 * 他本來就不在那堂的範圍內（在籍另外判），停權恢復了就照舊要來。
 */
const rosterDiff = (
  before: readonly string[],
  picked: readonly string[],
  eligible: ReadonlySet<string>,
) => ({
  added: picked.filter((id) => !before.includes(id)),
  removed: before.filter((id) => eligible.has(id) && !picked.includes(id)),
  attendeeIds: [...picked, ...before.filter((id) => !eligible.has(id))],
});

/** 名單寫好之後：拿掉的人清掉那堂的請假、缺席與那天的餐；加進來的人有請假就記上 */
async function applyRosterChange(
  db: Queryable,
  p: {
    readonly orgId: string;
    readonly sessionId: string;
    readonly userId: string;
    readonly added: readonly string[];
    readonly removed: readonly string[];
  },
): Promise<Pick<RosterSideEffects, 'cancelledMeals'>> {
  const { orgId, sessionId, removed, added } = p;
  const cancelledMeals = new Map<string, string[]>();
  if (removed.length > 0) {
    await db.query(
      `delete from public.attendance_records r using public.sessions s
        where s.org_id = $1::uuid and s.id = $2::uuid and r.event_id = s.event_id
          and r.org_id = s.org_id and r.student_id = any($3::uuid[]) and r.status <> 'present'`,
      [orgId, sessionId, removed],
    );
    // 今天的餐可能已經訂出去，不自動取消（同班級提前結束，R23）
    const { rows } = await db.query(
      `update public.meal_records m set ordered = false
         from public.sessions x join public.classes xc on xc.id = x.class_id
        where x.org_id = $1::uuid and x.id = $2::uuid and m.org_id = x.org_id
          and m.meal_date = x.session_date and m.meal_date > $4::date
          and m.student_id = any($3::uuid[]) and m.ordered and m.invoice_item_id is null
          and not ${staysForMealSql('$2')}
       returning m.student_id, m.meal_date::text as date`,
      [orgId, sessionId, removed, getCurrentTaipeiDateString()],
    );
    for (const r of rows as Array<{ student_id: string; date: string }>) {
      cancelledMeals.set(r.student_id, [r.date]);
    }
  }
  if (added.length > 0) {
    await recalcLeaveAttendance(db, {
      orgId,
      recordedBy: p.userId,
      before: [{ id: sessionId, sessionDate: '', startTime: '', endTime: '' }],
      added,
    });
  }
  return { cancelledMeals };
}

export interface ReplacedRoster extends RosterSideEffects {
  readonly sessionId: string;
  readonly classId: string;
  readonly date: string;
  /** student id */
  readonly added: readonly string[];
  readonly removed: readonly string[];
  /** 加進來的人在這班的報名（發通知用） */
  readonly addedEnrollments: readonly string[];
  readonly clearedKeeps: CreatedMakeup['clearedKeeps'];
  readonly missedMakeups: CreatedMakeup['missedMakeups'];
}

/** 改補課名單，傳整份；補課上完了仍可加人。不成立丟 `MakeupError`，呼叫端整筆 rollback */
export async function replaceAttendeesInTx(
  db: Queryable,
  input: Pick<DesignateMakeupInput, 'orgId' | 'sessionId' | 'attendeeIds' | 'userId' | 'actorName'>,
): Promise<ReplacedRoster> {
  const { orgId, sessionId } = input;
  const fail = (code: MakeupErrorCode) => new MakeupError(code, sessionId);
  const attendeeIds = [...new Set(input.attendeeIds)];
  // 先鎖那堂：兩個人同時改，後到的拿最新名單比，才知道誰是新加、誰是拿掉
  const { rows } = await db.query(
    `select class_id, status::text as status, session_date::text as date, makeup_for_session_id,
            attendee_ids, to_char(start_time, 'HH24:MI') as start_time, to_char(end_time, 'HH24:MI') as end_time
       from public.sessions where org_id = $1::uuid and id = $2::uuid for update`,
    [orgId, sessionId],
  );
  const session = rows[0] as
    | {
        class_id: string;
        status: string;
        date: string;
        makeup_for_session_id: string | null;
        attendee_ids: string[] | null;
        start_time: string;
        end_time: string;
      }
    | undefined;
  if (!session) throw fail('SESSION_NOT_FOUND');
  if (session.attendee_ids === null) throw fail('NO_ATTENDEE_LIST');
  if (session.status === 'cancelled') throw fail('SESSION_CANCELLED');
  if (attendeeIds.length === 0) throw fail('ATTENDEES_REQUIRED');
  const [candidates] = await makeupCandidates(db, {
    orgId,
    items: [
      {
        cancelledSessionId: session.makeup_for_session_id ?? sessionId,
        date: session.date,
        startTime: session.start_time,
        endTime: session.end_time,
        sessionId,
      },
    ],
  });
  const eligible = new Set(candidates!.map((x) => x.studentId));
  if (attendeeIds.some((id) => !eligible.has(id))) throw fail('ATTENDEE_NOT_ELIGIBLE');
  if (candidates!.some((x) => x.attended && !attendeeIds.includes(x.studentId))) {
    throw fail('ATTENDEE_ALREADY_CAME');
  }
  const { added, removed, ...roster } = rosterDiff(session.attendee_ids, attendeeIds, eligible);
  const addedEnrollments = await enrollmentsOf(db, orgId, session.class_id, added);
  await db.query(
    'update public.sessions set attendee_ids = $3::uuid[] where org_id = $1::uuid and id = $2::uuid',
    [orgId, sessionId, roster.attendeeIds],
  );
  const missedMakeups = await missedByMakeups(db, {
    orgId,
    makeupIds: [sessionId],
    enrollmentIds: addedEnrollments,
  });
  const effects = await applyRosterChange(db, {
    orgId,
    sessionId,
    userId: input.userId,
    added,
    removed,
  });
  const clearedKeeps = session.makeup_for_session_id
    ? await clearKeepsInTx(db, {
        orgId,
        sessionIds: [session.makeup_for_session_id],
        enrollmentIds: addedEnrollments,
        audit: keepUndoAudit(input, sessionId),
      })
    : [];
  return {
    sessionId,
    classId: session.class_id,
    date: session.date,
    added,
    removed,
    addedEnrollments,
    removedEnrollments: await enrollmentsOf(db, orgId, session.class_id, removed),
    clearedKeeps,
    missedMakeups,
    ...effects,
  };
}

/** 這幾位在這班的每一筆報名：退掉又重報的，舊那筆的決定也要一起拿掉 */
async function enrollmentsOf(
  db: Queryable,
  orgId: string,
  classId: string,
  studentIds: readonly string[],
): Promise<string[]> {
  const { rows } = await db.query(
    `select id from public.enrollments
      where org_id = $1::uuid and class_id = $2::uuid and student_id = any($3::uuid[])`,
    [orgId, classId, studentIds],
  );
  return (rows as Array<{ id: string }>).map((r) => r.id);
}

/** 排到補課拿掉的不退（#3624）：沒有人填原因，記系統句與哪一堂補課，跟改選同一筆稽核格式 */
function keepUndoAudit(
  actor: { readonly userId: string; readonly actorName: string | null },
  makeupSessionId: string,
): KeepUndoAudit {
  return { userId: actor.userId, userName: actor.actorName, note: '排到補課', makeupSessionId };
}
