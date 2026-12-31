import { z } from '@hono/zod-openapi';

import { DAILY_SESSION_SQL } from './attendance-mode';
import { CARD_ON_DAY_SQL, SESSION_ENDED_SQL } from './card-days';
import { checkinAttendanceRows, fromCardRow } from './checkin-attendance';
import type { Queryable } from './identity-sql';
import { leaveCoversSession, toLeaveWindow } from './leave-covers-session';
import { COVERS_SESSION_SQL, pausedOnSessionSql, SUSPENSIONS_SQL } from './session-roster';
import { addDaysToDateString } from './taipei-date';
import { DbUuidSchema } from './validation';

/**
 * 還沒繳費就刷卡來上課（#3490，擁有者 2026-12-26）：收款讓報名轉正式時，把繳費前那幾堂列給行政確認。
 *
 * **清單只在這一支算**：預覽、收款與作廢重開（在同一筆交易裡重算）、不是收款也轉正式的那幾條路的提醒都用它。
 * 一張卡算不算來上這堂，照刷卡寫出席那一份（`checkinAttendanceRows`）。
 */

const ArrivalSessionSchema = z.object({
  sessionId: DbUuidSchema,
  date: z.string(),
  startTime: z.string().nullable(),
});

/** 一筆報名的四份清單 */
export const ArrivalsSchema = z
  .object({
    enrollmentId: DbUuidSchema,
    classId: DbUuidSchema,
    studentName: z.string(),
    className: z.string(),
    /** 收款日（含）以前有刷卡：行政勾的才寫「有來」，沒勾的維持「繳費前」 */
    toConfirm: z.array(ArrivalSessionSchema),
    /** 收款日隔天起有刷卡：照一般規則算有來 */
    present: z.array(ArrivalSessionSchema),
    /** 收款日隔天起沒刷卡也沒請假：會算缺席。只提醒 */
    absent: z.array(ArrivalSessionSchema),
    /** 收款日隔天起、隨堂點名還沒點他。只提醒 */
    unmarked: z.array(ArrivalSessionSchema),
  })
  .openapi('UnpaidArrivals');

export type Arrivals = z.infer<typeof ArrivalsSchema>;
type ArrivalSession = z.infer<typeof ArrivalSessionSchema>;

/** 收款、作廢重開帶來的：畫面上看到的兩份，與勾了哪幾堂 */
export const ArrivalsInputSchema = z
  .object({
    toConfirm: z.array(DbUuidSchema).max(500),
    present: z.array(DbUuidSchema).max(500),
    ticked: z.array(DbUuidSchema).max(500),
  })
  .refine((a) => a.ticked.every((id) => a.toConfirm.includes(id)), {
    message: '勾了清單上沒有的課',
    path: ['ticked'],
  });
export type ArrivalsInput = z.infer<typeof ArrivalsInputSchema>;

export const ARRIVALS_STALE = {
  error: '清單剛剛有變動，請再看一次',
  code: 'ARRIVALS_STALE',
} as const;
/** 丟出去讓整筆交易退回 */
export class ArrivalsStale extends Error {}

interface Row {
  enrollment_id: string;
  student_id: string;
  student_name: string;
  class_id: string;
  class_name: string;
  campus_id: string;
  effective_from: string;
  effective_to: string | null;
  last_day_until: string | null;
  session_id: string;
  event_id: string | null;
  session_date: string;
  start_time: string | null;
  end_time: string | null;
  attendee_ids: string[] | null;
  daily: boolean;
  card_day: boolean;
  cards: Record<string, unknown>[];
  leaves: Record<string, unknown>[];
}

interface Writer {
  readonly studentId: string;
  readonly eventId: string | null;
  readonly cardBy: string | null;
}

interface Listed {
  readonly arrivals: Arrivals[];
  /** 會寫進出勤的堂：學生，與卡是誰刷的（`present` 那份記系統用） */
  readonly writers: ReadonlyMap<string, Writer>;
}

/**
 * 這幾筆報名（還在待繳費，或剛在同一筆交易裡轉正式）繳費前後已經上完、還沒有紀錄的堂。
 * `paidAt`：收款日；沒有收款（作廢重開、少收到 0 元）給今天。
 */
async function listArrivals(
  db: Queryable,
  input: { orgId: string; enrollmentIds: readonly string[]; paidAt: string },
): Promise<Listed> {
  const writers = new Map<string, Writer>();
  if (input.enrollmentIds.length === 0) return { arrivals: [], writers };
  const { rows } = await db.query(
    `select e.id as enrollment_id, e.student_id, st.name as student_name,
            e.class_id, c.name as class_name, c.campus_id,
            e.effective_from::text as effective_from, e.effective_to::text as effective_to,
            e.last_day_until::text as last_day_until,
            s.id as session_id, s.event_id, s.session_date::text as session_date,
            s.start_time::text as start_time, s.end_time::text as end_time, s.attendee_ids,
            ${DAILY_SESSION_SQL} as daily, ${CARD_ON_DAY_SQL} as card_day,
            (select coalesce(json_agg(k), '[]'::json) from public.daily_checkins k
              where k.org_id = e.org_id and k.student_id = e.student_id
                and k.checkin_date = s.session_date) as cards,
            (select coalesce(json_agg(json_build_object(
                      'start_date', l.start_date, 'end_date', l.end_date,
                      'start_time', l.start_time, 'end_time', l.end_time,
                      'leave_request_sessions', (
                        select coalesce(json_agg(json_build_object(
                                 'session_id', b.session_id,
                                 'sessions', json_build_object('session_date', bs.session_date))), '[]'::json)
                          from public.leave_request_sessions b
                          join public.sessions bs on bs.id = b.session_id
                         where b.leave_request_id = l.id))), '[]'::json)
               from public.leave_requests l
              where l.org_id = e.org_id and l.student_id = e.student_id
                and s.session_date between l.start_date and l.end_date) as leaves
       from public.enrollments e
       join public.students st on st.id = e.student_id
       join public.classes c on c.id = e.class_id
       join public.campuses ca on ca.id = c.campus_id
       join public.sessions s on s.class_id = e.class_id and s.org_id = e.org_id
      where e.org_id = $1::uuid and e.id = any($2::uuid[])
        and s.status <> 'cancelled' and ${SESSION_ENDED_SQL}
        and ${COVERS_SESSION_SQL}
        -- 停權的那段不列；繳費前那段正是要列的
        and not ${pausedOnSessionSql(SUSPENSIONS_SQL)}
        and not exists (select 1 from public.attendance_records ar
                         where ar.event_id = s.event_id and ar.student_id = e.student_id)
      order by c.name, e.id, s.session_date, s.start_time, s.id`,
    [input.orgId, input.enrollmentIds],
  );

  const byEnrollment = new Map<string, Arrivals>();
  for (const row of rows as Row[]) {
    const list = byEnrollment.get(row.enrollment_id) ?? {
      enrollmentId: row.enrollment_id,
      classId: row.class_id,
      studentName: row.student_name,
      className: row.class_name,
      toConfirm: [],
      present: [],
      absent: [],
      unmarked: [],
    };
    byEnrollment.set(row.enrollment_id, list);
    const session: ArrivalSession = {
      sessionId: row.session_id,
      date: row.session_date,
      startTime: row.start_time?.slice(0, 5) ?? null,
    };
    const afterPaid = row.session_date > input.paidAt;
    const leaves = row.leaves.map(toLeaveWindow);
    // 請假照請假算：轉正式之後另外補（`syncLeaveAttendanceForEnrollment`）
    if (
      leaves.some((leave) =>
        leaveCoversSession(leave, {
          sessionId: row.session_id,
          date: row.session_date,
          startTime: row.start_time,
          endTime: row.end_time,
        }),
      )
    )
      continue;
    if (!row.daily) {
      if (afterPaid) list.unmarked.push(session);
      continue;
    }
    const [came] = checkinAttendanceRows({
      orgId: input.orgId,
      date: row.session_date,
      modes: { ofSession: () => 'daily_checkin' },
      events: [
        {
          id: row.session_id,
          campus_id: row.campus_id,
          start_time: row.start_time,
          end_time: row.end_time,
          sessions: {
            id: row.session_id,
            class_id: row.class_id,
            status: 'scheduled',
            attendee_ids: row.attendee_ids,
          } as never,
        },
      ],
      cards: row.cards.map((card) => ({
        ...fromCardRow(card, row.session_date),
        studentId: row.student_id,
        // 當作已經轉正式、沒停過（停權的堂上面濾掉了）
        enrollments: [
          {
            ...row,
            status: 'active',
            enrollment_pauses: [],
            enrollment_end_snapshots: null,
            own_class: null,
            enrollment_withdrawal_plans: [],
          },
        ],
        trialSessionIds: [],
        leaves,
      })),
    });
    if (came) {
      (afterPaid ? list.present : list.toConfirm).push(session);
      writers.set(row.session_id, {
        studentId: row.student_id,
        eventId: row.event_id,
        cardBy: came.recorded_by,
      });
    } else if (afterPaid && row.card_day) list.absent.push(session);
  }
  return {
    arrivals: [...byEnrollment.values()].filter(
      (a) => a.toConfirm.length + a.present.length + a.absent.length + a.unmarked.length > 0,
    ),
    writers,
  };
}

/** 給畫面看的（預覽、提醒）；不寫任何東西 */
export async function unpaidArrivals(
  db: Queryable,
  input: { orgId: string; enrollmentIds: readonly string[]; paidAt: string },
): Promise<Arrivals[]> {
  return (await listArrivals(db, input)).arrivals;
}

const sameIds = (a: readonly string[], b: readonly string[]) =>
  [...new Set(a)].sort().join() === [...new Set(b)].sort().join();

/** 行政勾的那幾堂，交易外寫稽核用 */
export interface TickedArrival {
  readonly enrollmentId: string;
  readonly studentName: string;
  readonly className: string;
  readonly eventId: string;
  readonly date: string;
}

/**
 * 報名剛轉正式、同一筆交易裡：重算清單、跟行政看到的比對，再把起訖與出勤寫好。
 * 要寫的堂跟看到的不一樣就丟 `ArrivalsStale`，整筆退回；只提醒的那兩份不比對。
 */
export async function settleArrivalsInTx(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly userId: string;
    readonly enrollmentIds: readonly string[];
    readonly paidAt: string;
    readonly today: string;
    readonly seen: ArrivalsInput;
  },
): Promise<TickedArrival[]> {
  const { orgId, enrollmentIds, seen } = input;
  // 先鎖住那幾堂再算：停課的要嘛已經算進清單，要嘛等這筆寫完
  await db.query(
    `select 1 from public.sessions where org_id = $1::uuid and id = any($2::uuid[])
      order by id for share`,
    [orgId, [...seen.toConfirm, ...seen.present]],
  );
  const { arrivals, writers } = await listArrivals(db, input);
  const toConfirm = arrivals.flatMap((a) => a.toConfirm.map((s) => s.sessionId));
  const present = arrivals.flatMap((a) => a.present.map((s) => s.sessionId));
  if (!sameIds(toConfirm, seen.toConfirm) || !sameIds(present, seen.present))
    throw new ArrivalsStale();

  // 補登以前收的錢：「繳費前」到收款日那天為止。只動這次轉正式剛結束的那一段（觸發器用同一個 now()）
  if (input.paidAt < input.today && enrollmentIds.length > 0) {
    await db.query(
      `update public.enrollment_pauses
          set ended_at = greatest(started_at, $3::date::timestamp at time zone 'Asia/Taipei')
        where org_id = $1::uuid and enrollment_id = any($2::uuid[])
          and kind = 'unpaid' and ended_at = now()`,
      [orgId, enrollmentIds, addDaysToDateString(input.paidAt, 1)],
    );
  }

  const ticked = new Set(seen.ticked);
  const write = [
    ...[...ticked].map((id) => ({ id, by: input.userId, role: 'admin' })),
    ...present.map((id) => ({ id, by: writers.get(id)!.cardBy, role: 'system' })),
  ];
  if (write.length > 0) {
    const wrote = (await db.query(
      `insert into public.attendance_records
         (org_id, event_id, student_id, status, recorded_by, recorded_by_role)
       select s.org_id, s.event_id, w.student_id, 'present', w.recorded_by, w.role
         from unnest($2::uuid[], $3::uuid[], $4::text[], $5::text[])
              as w(session_id, student_id, recorded_by, role)
         join public.sessions s on s.id = w.session_id and s.org_id = $1::uuid
        where s.event_id is not null
       on conflict (student_id, event_id) do nothing`,
      [
        orgId,
        write.map((w) => w.id),
        write.map((w) => writers.get(w.id)!.studentId),
        write.map((w) => w.by),
        write.map((w) => w.role),
      ],
    )) as { rowCount?: number | null };
    // 少一筆＝有人剛補登，或那堂還沒有出勤事件
    if (wrote.rowCount !== write.length) throw new ArrivalsStale();
  }
  return arrivals.flatMap((a) =>
    a.toConfirm
      .filter((s) => ticked.has(s.sessionId))
      .map((s) => ({
        enrollmentId: a.enrollmentId,
        studentName: a.studentName,
        className: a.className,
        // 走到這裡都寫進去了，一定有出勤事件
        eventId: writers.get(s.sessionId)!.eventId!,
        date: s.date,
      })),
  );
}
