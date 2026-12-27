import { SESSION_ENDED_SQL } from './card-days';
import { clearKeepsInTx } from './cancelled-unmade';
import type { Queryable } from './identity-sql';
import { CLASS_END_RUN_ID_SQL, SINGLY_ADDED_SQL } from './period-sessions';
import { OCCUPYING_SESSION_STATUSES } from './session-occupancy';
import { packsLeft } from './session-pack-sql';
import { ENROLLED_ON_SESSION_SQL } from './session-roster';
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
  | 'SESSION_NOT_FOUND'
  | 'SESSION_CANCELLED'
  | 'NOT_SINGLY_ADDED'
  | 'DIFFERENT_CLASS';

const MESSAGES: Record<MakeupErrorCode, string> = {
  TARGET_NOT_FOUND: '找不到要補的那堂課',
  TARGET_NOT_CANCELLED: '只能補已停課的課堂',
  MAKEUP_TARGET_ALREADY_COVERED: '那堂停課已經有補課了',
  CLASS_CONFLICT: '同班級於此時段已有課堂',
  CLASS_INACTIVE: '班級已停用',
  CLASS_NOT_REOPENED: '這堂是班級結束時取消的，要先恢復開班才能補',
  AFTER_CLASS_END: '補課日期晚於班級結束日，請改日期或先改班級結束日',
  INVALID_TIME_RANGE: '開始時間需早於結束時間',
  ATTENDEES_REQUIRED: '請勾選要來補課的學生',
  ATTENDEE_NOT_ELIGIBLE: '名單裡有人補課那天不在這班，請重新整理後再選',
  ATTENDEE_ALREADY_CAME: '這堂已經有人出席，有出席的學生不能取消勾選',
  SESSION_NOT_FOUND: '課堂不存在',
  SESSION_CANCELLED: '這堂課已經停課，不能當補課',
  NOT_SINGLY_ADDED: '這是平常排定的課，不能當補課。請到停課那堂按「加開補課」。',
  DIFFERENT_CLASS: '只能補同一個班的課堂',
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

/** 為什麼預設不勾、或要標什麼。`class_end_unbilled` 照樣預設勾 */
export type MakeupNote =
  'refunded' | 'not_enrolled_then' | 'no_sessions_left' | 'class_end_unbilled';

export interface MakeupCandidate {
  readonly studentId: string;
  readonly enrollmentId: string;
  readonly name: string;
  /** 預設勾不勾 */
  readonly checked: boolean;
  readonly notes: readonly MakeupNote[];
  /** 要指定的那堂他已經出席：一定要勾，不能取消 */
  readonly attended: boolean;
  /** 堂數制還剩幾堂；不是堂數制＝null */
  readonly sessionsLeft: number | null;
}

/**
 * 每一堂停課可以勾誰來補（補課那堂在這班上的人）。順序同 `items`。
 * `sessionId`＝拿已經加開的那堂來補：有出席的一定勾；已經上完的，其他人除了退過錢的都勾。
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
              exists (select 1 from public.sessions s join public.enrollments e
                          on e.class_id = s.class_id and e.student_id = st.id
                       where s.id = t.id and ${ENROLLED_ON_SESSION_SQL}) as was_in,
              exists (select 1 from public.session_waivers w join public.enrollments e on e.id = w.enrollment_id
                       where w.session_id = t.id and e.student_id = st.id and w.amount > 0
                         and w.source <> 'class_end') as refunded,
              exists (select 1 from public.session_waivers w join public.enrollments e on e.id = w.enrollment_id
                       where w.session_id = t.id and e.student_id = st.id and w.amount > 0
                         and w.source = 'class_end') as class_end_unbilled,
              exists (select 1 from public.sessions d join public.attendance_records ar on ar.event_id = d.event_id
                       where d.id = $6::uuid and d.org_id = t.org_id and ar.student_id = st.id
                         and ar.status = 'present') as attended,
              exists (select 1 from public.sessions s
                       where s.id = $6::uuid and s.org_id = t.org_id and ${SESSION_ENDED_SQL}) as ended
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
      ],
    );
    const people = rows as Array<{
      enrollment_id: string;
      student_id: string;
      name: string;
      billing_mode: string;
      was_in: boolean;
      refunded: boolean;
      class_end_unbilled: boolean;
      attended: boolean;
      ended: boolean;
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
          ...(p.was_in ? [] : (['not_enrolled_then'] as const)),
          ...(left !== null && left <= 0 ? (['no_sessions_left'] as const) : []),
        ];
        return {
          studentId: p.student_id,
          enrollmentId: p.enrollment_id,
          name: p.name,
          checked: p.attended || (p.ended ? !p.refunded : off.length === 0),
          attended: p.attended,
          notes: p.class_end_unbilled ? [...off, 'class_end_unbilled'] : off,
          sessionsLeft: left,
        };
      }),
    );
  }
  return out;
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
    enrollmentIds: await enrollmentsOf(db, orgId, target.class_id, attendeeIds),
  });
  return { sessionId, classId: target.class_id, clearedKeeps };
}

export interface DesignateMakeupInput {
  readonly orgId: string;
  /** 單獨加開的那堂；已經上完的也可以 */
  readonly sessionId: string;
  readonly cancelledSessionId: string;
  /** student id */
  readonly attendeeIds: readonly string[];
  readonly actorName: string | null;
}

/** 把一堂單獨加開的課指定成補課：連結、名單、流水、清掉「不退」同一筆交易；不成立丟 `MakeupError` */
export async function designateMakeupInTx(
  db: Queryable,
  input: DesignateMakeupInput,
): Promise<Omit<CreatedMakeup, 'classId'>> {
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
            ${SINGLY_ADDED_SQL} as added,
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

  await db.query(
    `update public.sessions set makeup_for_session_id = $3, attendee_ids = $4::uuid[]
      where org_id = $1::uuid and id = $2::uuid`,
    [orgId, sessionId, cancelledSessionId, attendeeIds],
  );
  await db.query(
    `insert into public.schedule_changes (org_id, session_id, change_type, reason, created_by_name)
     values ($1, $2, 'makeup', $3, $4)`,
    [orgId, sessionId, `補 ${target.date} 停課`, input.actorName],
  );
  const clearedKeeps = await clearKeepsInTx(db, {
    orgId,
    sessionIds: [cancelledSessionId],
    enrollmentIds: await enrollmentsOf(db, orgId, session.class_id, attendeeIds),
  });
  return { sessionId, clearedKeeps };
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
