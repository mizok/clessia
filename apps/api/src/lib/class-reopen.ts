import type { Pool, PoolClient } from 'pg';

import { closeEnrollments, snapshotEnrollments } from './class-end';
import type { Queryable } from './identity-sql';
import { findMissedBills, type MissedBill } from './missed-bill-notice';
import { CLASS_END_RUN_ID_SQL } from './period-sessions';
import { withTx } from './pg-tx';
import { writeSessionBatchInTx } from './session-batch-write';
import { packsLeft } from './session-pack-sql';
import { addDaysToDateString } from './taipei-date';

/**
 * 班結束後恢復、還在上的班延長（#3469；設計 issuecomment-8224771702、8231711841）。規則全文：
 * kb/wiki/rules/enrollment-rules.md「班級恢復與延長」。
 *
 * 預覽與執行共用 `readClassReopen`：執行時鎖住之後重讀，跟送來的對不上（有不能勾的人、不能排回的課）就整筆擋下，
 * 不默默跳過。鎖的順序同收班與到期排程：課程 → 班 → 報名 → 課（課在 `writeSessionBatchInTx` 照 id 鎖）。
 *
 * 一個人「原本的那天」＝收班快照記的結束日（沒有快照的看他現在的）；沒填、或就是班當時的結束日＝跟著班走（`own` null）。
 * 預定退班的一定算自己的那天。
 */
export interface ClassReopenInput {
  readonly orgId: string;
  readonly classId: string;
  /** null＝不設結束日 */
  readonly endDate: string | null;
  /** 台北的今天、現在（HH:MM:SS） */
  readonly today: string;
  readonly now: string;
}

export interface ReopenStudent {
  readonly enrollmentId: string;
  readonly studentId: string;
  readonly name: string;
  readonly status: string;
  readonly selectable: boolean;
  /** 先勾好 */
  readonly selected: boolean;
  /** 不能勾的原因，或已經報名下一期 */
  readonly note: string | null;
  /** 勾了會上到哪天；null＝不設結束日 */
  readonly until: string | null;
  /** 這次收班之後少收過多少（錢沒退）；沒有是 null */
  readonly waived: number | null;
  /** 堂數制還剩幾堂；不是堂數制是 null */
  readonly packLeft: number | null;
}

export interface ReopenSession {
  readonly sessionId: string;
  readonly date: string;
  readonly startTime: string;
  readonly endTime: string;
  /** 收班時還沒排、系統補建的：家長沒看過，也沒排除放假日 */
  readonly unscheduled: boolean;
  /** 不能排回的原因 */
  readonly blocked: string | null;
  /** 老師已封存：排回來但沒有老師 */
  readonly teacherGone: boolean;
  /** 有補課名單：排回就會通知名單上的家長，跟勾了誰無關 */
  readonly listed: boolean;
}

export interface ClassReopenPreview {
  readonly className: string;
  /** 已經結束（含停用）、還在上、還沒開課：視窗與通知的字照它寫 */
  readonly stage: 'ended' | 'running' | 'upcoming';
  readonly fromDate: string | null;
  readonly endDate: string | null;
  readonly maxStudents: number;
  readonly students: readonly ReopenStudent[];
  readonly sessions: readonly ReopenSession[];
  /** 收班時跟著取消的家長申請，要重新送：哪幾位學生的 */
  readonly cancelledRequests: string[];
  /** 收班時取消、還沒到的餐：不會自動訂回 */
  readonly cancelledMeals: readonly { readonly name: string; readonly dates: string[] }[];
}

export type ClassReopenError =
  | 'not-found'
  | 'course-inactive'
  /** 課程停用著：還在上的可以延，但一定要有結束日 */
  | 'end-date-required'
  | 'not-later'
  /** 名單或課跟畫面看到的不同了 */
  | 'stale';

interface StudentRow {
  id: string;
  student_id: string;
  name: string;
  status: string;
  effective_to: string | null;
  own: string | null;
  own_until: string | null;
  snapshot_status: string | null;
  /** 收班時關掉的預定 */
  closed_plan: string | null;
  in_class_again: boolean;
  newer_row: boolean;
  refunded: boolean;
  in_next_class: boolean;
  waived: number;
}

interface SessionRow {
  id: string;
  date: string;
  start_time: string;
  end_time: string;
  unscheduled: boolean;
  class_busy: boolean;
  teacher_busy: boolean;
  covered: boolean;
  teacher_gone: boolean;
  listed: boolean;
}

interface ClassRow {
  name: string;
  start_date: string | null;
  end_date: string | null;
  is_active: boolean;
  max_students: number;
  course_active: boolean;
}

interface Read {
  readonly cls: ClassRow;
  readonly rows: readonly StudentRow[];
  readonly preview: ClassReopenPreview;
}

const IN_CLASS = `('active', 'pending_payment', 'suspended')`;
const OVERLAPS = `o.org_id = s.org_id and o.id <> s.id and o.session_date = s.session_date
  and o.status in ('scheduled', 'completed') and o.start_time < s.end_time and o.end_time > s.start_time`;

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
/** null＝沒有結束日＝最晚 */
const earlier = (a: string | null, b: string | null) =>
  a === null ? b : b === null || a < b ? a : b;

const stageOf = (cls: ClassRow, today: string): ClassReopenPreview['stage'] =>
  !cls.is_active || (cls.end_date !== null && cls.end_date < today)
    ? 'ended'
    : cls.start_date !== null && cls.start_date > today
      ? 'upcoming'
      : 'running';

function refuse(cls: ClassRow, { endDate, today }: ClassReopenInput): ClassReopenError | null {
  if (!cls.course_active) {
    if (stageOf(cls, today) === 'ended') return 'course-inactive';
    if (endDate === null) return 'end-date-required';
  }
  if (endDate !== null && endDate < today) return 'not-later';
  if (cls.is_active) {
    if (cls.end_date === null) return 'not-later';
    return endDate !== null && endDate <= cls.end_date ? 'not-later' : null;
  }
  return endDate !== null && cls.end_date !== null && endDate < cls.end_date ? 'not-later' : null;
}

/** 不能勾的原因；null＝可以勾 */
function whyNot(r: StudentRow, today: string): string | null {
  if (r.status === 'void') return '他的報名已經取消了。';
  if (r.in_class_again) return '他已經在班上了。';
  if ((r.snapshot_status ?? r.status) === 'withdrawal') return '班結束前，他就已經退班了。';
  if (r.newer_row) return '他後來又報名過一次，請勾那一筆。';
  if (r.refunded) return '學費已經退給他了。';
  if (r.own !== null && r.own < today) return `他原本就只到 ${md(r.own)}，那天已經過了。`;
  return null;
}

async function read(db: Queryable, input: ClassReopenInput): Promise<Read | ClassReopenError> {
  const { orgId, classId, endDate, today } = input;
  const { rows: found } = await db.query(
    `select c.name, c.start_date::text as start_date, c.end_date::text as end_date, c.is_active, c.max_students, co.is_active as course_active
       from public.classes c join public.courses co on co.id = c.course_id
      where c.org_id = $1::uuid and c.id = $2::uuid`,
    [orgId, classId],
  );
  const cls = found[0] as ClassRow | undefined;
  if (!cls) return 'not-found';
  const refused = refuse(cls, input);
  if (refused) return refused;

  const { rows: people } = await db.query(
    `select e.id, e.student_id, st.name, e.status::text as status, e.effective_to::text as effective_to,
            x.status::text as snapshot_status, closed.id as closed_plan,
            (case when closed.id is not null or open.id is not null then o.day
                  when o.day >= coalesce(case when x.id is null then c.end_date else r.class_end_date_before end,
                                         'infinity'::date) then null
                  else o.day end)::text as own,
            (case when x.id is null then e.last_day_until else x.last_day_until end)::text as own_until,
            exists (select 1 from public.enrollments n
                     where n.class_id = e.class_id and n.student_id = e.student_id and n.id <> e.id
                       and n.status in ${IN_CLASS}) as in_class_again,
            exists (select 1 from public.enrollments n
                      join public.enrollment_end_snapshots nx on nx.enrollment_id = n.id
                     where n.class_id = e.class_id and n.student_id = e.student_id
                       and (n.created_at, n.id) > (e.created_at, e.id)) as newer_row,
            -- 這次收班之後真的退過錢（不是只減帳單）
            exists (select 1 from public.refund_actions a
                     where a.enrollment_id = e.id and a.revoked_at is null and a.payment_id is not null
                       and a.amount > 0 and a.created_at >= r.created_at) as refunded,
            exists (select 1 from public.enrollments n
                     where n.class_id = c.next_class_id and n.student_id = e.student_id
                       and n.status in ${IN_CLASS}) as in_next_class,
            coalesce((select -sum(ii.amount) from public.invoice_items ii
                        join public.invoices i on i.id = ii.invoice_id and i.voided_at is null
                       where ii.enrollment_id = e.id and ii.waiver_role is not null
                         and ii.created_at >= r.created_at), 0)::int as waived
       from public.classes c
       join public.enrollments e on e.class_id = c.id and e.org_id = c.org_id
       join public.students st on st.id = e.student_id
       left join public.enrollment_end_snapshots x on x.enrollment_id = e.id
       left join public.class_end_runs r on r.id = x.run_id
       cross join lateral (
         select case when x.id is null then e.effective_to else x.effective_to end as day) o
       left join public.enrollment_withdrawal_plans open
         on open.enrollment_id = e.id and open.ended_at is null
       -- 收班跟關掉預定是同一筆交易，時間相同；自己取消的預定不會撞上
       left join lateral (
         select w.id from public.enrollment_withdrawal_plans w
          where w.enrollment_id = e.id and w.ended_at = r.created_at
          order by w.created_at desc limit 1) closed on true
      where c.org_id = $1::uuid and c.id = $2::uuid
        -- 以前退過、現在又在班上的：舊的那筆不列
        and not (x.id is null and e.status in ('withdrawal', 'void')
                 and exists (select 1 from public.enrollments n
                              where n.class_id = e.class_id and n.student_id = e.student_id and n.id <> e.id
                                and n.status in ${IN_CLASS}))
      order by st.name, e.created_at, e.id`,
    [orgId, classId],
  );
  const rows = people as StudentRow[];

  const { rows: lessons } = await db.query(
    `select s.id, s.session_date::text as date, to_char(s.start_time, 'HH24:MI') as start_time,
            to_char(s.end_time, 'HH24:MI') as end_time, s.class_end_run_id is not null as unscheduled,
            exists (select 1 from public.sessions o where o.class_id = s.class_id and ${OVERLAPS}) as class_busy,
            exists (select 1 from public.sessions o
                     where o.teacher_id = s.teacher_id and t.status = 'active' and ${OVERLAPS}) as teacher_busy,
            exists (select 1 from public.sessions m
                     where (m.makeup_for_session_id = s.id or m.makeup_for_session_id = s.makeup_for_session_id)
                       and m.org_id = s.org_id and m.id <> s.id and m.status <> 'cancelled') as covered,
            s.teacher_id is not null and t.status is distinct from 'active' as teacher_gone,
            coalesce(cardinality(s.attendee_ids), 0) > 0 as listed
       from public.sessions s
       left join public.staff t on t.id = s.teacher_id
      where s.org_id = $1::uuid and s.class_id = $2::uuid and s.status = 'cancelled'
        and (s.session_date > $3::date or (s.session_date = $3::date and s.start_time > $4::time))
        and ($5::date is null or s.session_date <= $5::date)
        and (${CLASS_END_RUN_ID_SQL}) is not null
      order by s.session_date, s.start_time`,
    [orgId, classId, today, input.now, endDate],
  );

  const { rows: extra } = await db.query(
    `select (select coalesce(json_agg(distinct st.name), '[]') from public.enrollment_requests q
               join public.enrollments e on e.id = q.enrollment_id
               join public.students st on st.id = e.student_id
               join public.enrollment_end_snapshots x on x.enrollment_id = e.id
               join public.class_end_runs r on r.id = x.run_id
              where e.org_id = $1::uuid and e.class_id = $2::uuid
                and q.status = 'cancelled' and q.updated_at >= r.created_at) as requests,
            coalesce((select json_agg(json_build_object('name', m.name, 'dates', m.dates) order by m.name)
                        from (select st.name, json_agg(mr.meal_date order by mr.meal_date) as dates
                                from public.meal_records mr join public.students st on st.id = mr.student_id
                               where mr.org_id = $1::uuid and not mr.ordered and mr.meal_date >= $3::date
                                 and mr.cancelled_batch_id in (
                                   select r.batch_id from public.class_end_runs r where r.class_id = $2::uuid)
                                 and mr.student_id in (
                                   select e.student_id from public.enrollments e where e.class_id = $2::uuid)
                               group by st.id, st.name) m), '[]') as meals`,
    [orgId, classId, today],
  );
  const packs = await packsLeft(db, { orgId, enrollmentIds: rows.map((r) => r.id), today });
  const { requests, meals } = extra[0] as {
    requests: string[];
    meals: { name: string; dates: string[] }[];
  };

  return {
    cls,
    rows,
    preview: {
      className: cls.name,
      stage: stageOf(cls, today),
      fromDate: cls.end_date,
      endDate,
      maxStudents: cls.max_students,
      students: rows.map((r) => {
        const reason = whyNot(r, today);
        // 現在的最後一天還沒到（含當天），看日期、不看狀態
        const last = earlier(r.effective_to, cls.end_date);
        return {
          enrollmentId: r.id,
          studentId: r.student_id,
          name: r.name,
          status: r.status,
          selectable: reason === null,
          selected: reason === null && !r.in_next_class && (last === null || last >= today),
          note: reason ?? (r.in_next_class ? '他已經報名下一期了。' : null),
          until: earlier(r.own, endDate),
          waived: r.waived > 0 ? r.waived : null,
          packLeft: packs.get(r.id) ?? null,
        };
      }),
      sessions: (lessons as SessionRow[]).map((s) => ({
        sessionId: s.id,
        date: s.date,
        startTime: s.start_time,
        endTime: s.end_time,
        unscheduled: s.unscheduled,
        blocked: s.covered
          ? '已經另外有補課'
          : s.class_busy
            ? '這班那個時間已經有課'
            : s.teacher_busy
              ? '老師那個時間有別的課'
              : null,
        teacherGone: s.teacher_gone,
        listed: s.listed,
      })),
      cancelledRequests: requests,
      cancelledMeals: meals,
    },
  };
}

export async function previewClassReopen(
  db: Queryable,
  input: ClassReopenInput,
): Promise<ClassReopenPreview | ClassReopenError> {
  const found = await read(db, input);
  return typeof found === 'string' ? found : found.preview;
}

export interface ClassReopened {
  readonly preview: ClassReopenPreview;
  readonly batchId: string;
  /** 勾回來的；`before`＝恢復前會上到哪天，跟 `until` 一樣就是他的日期沒變 */
  readonly students: readonly (ReopenStudent & { readonly before: string | null })[];
  /** 排回的課；`attendees`＝補課名單（沒有名單是 null） */
  readonly sessions: readonly (ReopenSession & { readonly attendees: readonly string[] | null })[];
  /** 開帳時沒算到的（#3697），通知由路由 commit 之後發：帳單在停著的時候開的、這次排回來的課 */
  readonly missedBills: {
    readonly reopened: readonly MissedBill[];
    readonly back: readonly MissedBill[];
  };
}

export function reopenClass(
  pool: Pool,
  input: ClassReopenInput & {
    readonly enrollmentIds: readonly string[];
    readonly sessionIds: readonly string[];
    readonly userId: string;
    readonly userName: string | null;
    /** 按下去的時間：按天算錢看它（`classDays`） */
    readonly at: Date;
  },
): Promise<ClassReopened | ClassReopenError> {
  return withTx(pool, async (db) => {
    const { orgId, classId, userId } = input;
    await db.query(
      `select 1 from public.courses where org_id = $1::uuid
          and id = (select course_id from public.classes where org_id = $1::uuid and id = $2::uuid) for share`,
      [orgId, classId],
    );
    await db.query(
      'select 1 from public.classes where org_id = $1::uuid and id = $2::uuid for update',
      [orgId, classId],
    );
    await db.query(
      'select 1 from public.enrollments where org_id = $1::uuid and class_id = $2::uuid for update',
      [orgId, classId],
    );
    const found = await read(db, input);
    if (typeof found === 'string') return found;
    const { cls, rows, preview } = found;
    const picked = new Set(input.enrollmentIds);
    const backIds = new Set(input.sessionIds);
    const students = preview.students.filter((s) => picked.has(s.enrollmentId) && s.selectable);
    const lessons = preview.sessions.filter((s) => backIds.has(s.sessionId) && !s.blocked);
    if (students.length !== picked.size || lessons.length !== backIds.size) return 'stale';

    const runId = await markReopened(db, input, cls.end_date);
    await bringBack(db, input, rows, students);
    await leaveBehind(
      db,
      input,
      runId,
      cls.end_date,
      preview.students.filter((s) => s.selectable && !picked.has(s.enrollmentId)),
      rows,
    );

    await extendSchedules(db, classId, cls.end_date, input.endDate, input.at.toISOString());
    await db.query(
      `update public.classes set end_date = $3::date, is_active = true, updated_by = $4
        where org_id = $1::uuid and id = $2::uuid`,
      [orgId, classId, input.endDate, userId],
    );

    // 班已經恢復、課還沒排回時查：排回的就不在停課裡了
    const missedReopened = await findMissedBills(
      db,
      { orgId, classIds: [classId], enrollmentIds: [...picked], reopenedAt: input.at },
      'reopened',
    );
    let missedBack: readonly MissedBill[] = [];
    const batchId = crypto.randomUUID();
    const ids = lessons.map((s) => s.sessionId);
    const { rows: lists } = await db.query(
      'select id, attendee_ids from public.sessions where org_id = $1::uuid and id = any($2::uuid[])',
      [orgId, ids],
    );
    if (ids.length > 0) {
      const only = (gone: boolean) =>
        lessons.filter((s) => s.teacherGone === gone).map((s) => s.sessionId);
      const written = await writeSessionBatchInTx(db, orgId, {
        updates: [
          { ids: only(false), set: { status: 'scheduled' } },
          {
            ids: only(true),
            set: { status: 'scheduled', assignment_status: 'unassigned', teacher_id: null },
          },
        ],
        uncancelledBy: { userId, userName: input.userName },
      });
      missedBack = written.missedBills;
      // 收班時補建的本來就沒有異動紀錄、沒人看過：不記，之後改固定時段才換得掉
      await db.query(
        `insert into public.schedule_changes
           (org_id, session_id, operation_source, batch_id, change_type, reason, created_by_name)
         select $1::uuid, t.id, 'batch', $3::uuid, 'uncancel', '班級恢復', $4
           from unnest($2::uuid[]) as t(id)`,
        [
          orgId,
          lessons.filter((s) => !s.unscheduled).map((s) => s.sessionId),
          batchId,
          input.userName,
        ],
      );
    }
    const attendees = new Map(
      (lists as Array<{ id: string; attendee_ids: string[] | null }>).map((r) => [
        r.id,
        r.attendee_ids,
      ]),
    );
    const lastOf = new Map(rows.map((r) => [r.id, earlier(r.effective_to, cls.end_date)]));
    return {
      preview,
      batchId,
      students: students.map((s) => ({ ...s, before: lastOf.get(s.enrollmentId) ?? null })),
      missedBills: { reopened: missedReopened, back: missedBack },
      sessions: lessons.map((s) => ({ ...s, attendees: attendees.get(s.sessionId) ?? null })),
    };
  });
}

/**
 * 時段的結束日跟班一樣的跟著延（收班不動時段，所以也比 `reopenedAt` 這次恢復的、收班前的結束日）。
 * 後面還有別段的是排好要換的，不延；新結束日之後才開始的不動
 */
const extendSchedules = (
  db: PoolClient,
  classId: string,
  oldEnd: string | null,
  endDate: string | null,
  reopenedAt: string | null,
) =>
  db.query(
    `update public.schedules set effective_to = $3::date
      where class_id = $1::uuid
        and (effective_to = $2::date or effective_to in (
          select class_end_date_before from public.class_end_runs
           where class_id = $1::uuid and reopened_at = $4::timestamptz))
        and ($3::date is null or effective_from <= $3::date)
        and not exists (select 1 from public.schedules n
                         where n.class_id = schedules.class_id and n.effective_from > schedules.effective_to)`,
    [classId, oldEnd, endDate, reopenedAt],
  );

/**
 * 編輯班級把結束日改晚或清空：還沒開課、沒人報名、也沒收過班的才直接改（在做開班設定）；其他的要走 `reopenClass`。
 * 先鎖班再查有沒有人：加人的路也鎖班（`lockClassSeats`），剛好報進來的等他做完就看得到。
 * 「有人」不看日期；停權的、收班時留了快照的都算，自己退班、已取消的不算
 */
export function postponeEmptyClass(
  pool: Pool,
  input: {
    readonly orgId: string;
    readonly classId: string;
    readonly endBefore: string;
    readonly endDate: string | null;
    readonly today: string;
  },
): Promise<'moved' | 'enrolled' | 'reopen' | 'end-date-required' | 'stale'> {
  const { orgId, classId, endBefore, endDate, today } = input;
  return withTx(pool, async (db) => {
    const { rows: courses } = await db.query<{ is_active: boolean }>(
      `select is_active from public.courses where org_id = $1::uuid
          and id = (select course_id from public.classes where org_id = $1::uuid and id = $2::uuid) for share`,
      [orgId, classId],
    );
    const { rows: found } = await db.query<{
      end_date: string | null;
      is_active: boolean;
      started: boolean;
    }>(
      `select end_date::text as end_date, is_active, coalesce(start_date <= $3::date, true) as started
         from public.classes where org_id = $1::uuid and id = $2::uuid for update`,
      [orgId, classId, today],
    );
    const cls = found[0];
    if (!cls || cls.end_date !== endBefore) return 'stale';
    if (!cls.is_active || cls.started) return 'reopen';
    const { rows: used } = await db.query<{ people: boolean; ended: boolean }>(
      `select exists (select 1 from public.enrollments e
                       where e.org_id = $1::uuid and e.class_id = $2::uuid
                         and (e.status in ${IN_CLASS} or exists (
                           select 1 from public.enrollment_end_snapshots x where x.enrollment_id = e.id))) as people,
              exists (select 1 from public.class_end_runs r
                       where r.org_id = $1::uuid and r.class_id = $2::uuid and r.reopened_at is null)
              -- 收過班、只恢復到一半：這次要延到的那段還有收班取消的課，直接改會停在那裡
              or exists (select 1 from public.sessions s
                          where s.org_id = $1::uuid and s.class_id = $2::uuid and s.status = 'cancelled'
                            and s.session_date > $3::date
                            and ($4::date is null or s.session_date <= $4::date)
                            and (${CLASS_END_RUN_ID_SQL}) is not null) as ended`,
      [orgId, classId, endBefore, endDate],
    );
    if (used[0]!.people) return 'enrolled';
    if (used[0]!.ended) return 'reopen';
    if (endDate === null && !courses[0]?.is_active) return 'end-date-required';
    await extendSchedules(db, classId, endBefore, endDate, null);
    await db.query(
      'update public.classes set end_date = $3::date where org_id = $1::uuid and id = $2::uuid',
      [orgId, classId, endDate],
    );
    return 'moved';
  });
}

/** 還沒重開的收班紀錄都記上重開；一次都沒有的（只是延長）補一列。回最近那列，沒勾的人要補快照時掛在它底下 */
async function markReopened(
  db: PoolClient,
  { orgId, classId, endDate, today, userId, at }: Parameters<typeof reopenClass>[1],
  oldEnd: string | null,
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `with marked as (
       update public.class_end_runs set reopened_at = $3::timestamptz, reopened_to = $4::date
        where org_id = $1::uuid and class_id = $2::uuid and reopened_at is null
       returning id, created_at
     ), added as (
       insert into public.class_end_runs
         (org_id, class_id, class_end_date_before, end_date, created_by, reopened_at, reopened_to)
       select $1::uuid, $2::uuid, $5::date, coalesce($5::date, $7::date), $6, $3::timestamptz, $4::date
        where not exists (select 1 from marked)
       returning id, created_at
     )
     select id from (select * from marked union all select * from added) t
      order by created_at desc, id desc limit 1`,
    [orgId, classId, at.toISOString(), endDate, oldEnd, userId, today],
  );
  return rows[0]!.id;
}

/** 勾回來的：現在是退班的才照快照還原狀態（設了未來結束日之後才停權、才繳費的不動），日期接到 `until`，快照刪掉 */
async function bringBack(
  db: PoolClient,
  { orgId, endDate }: Parameters<typeof reopenClass>[1],
  rows: readonly StudentRow[],
  students: readonly ReopenStudent[],
): Promise<void> {
  if (students.length === 0) return;
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  const ids = students.map((s) => s.enrollmentId);
  await db.query(
    `update public.enrollments e
        set effective_to = t.until,
            -- 退班當天算到幾點只屬於他自己的那天（#3292）
            last_day_until = t.until_time,
            status = case when e.status = 'withdrawal' then x.status else e.status end,
            status_changed_at = case when e.status = 'withdrawal' then x.status_changed_at else e.status_changed_at end,
            status_reason = case when e.status = 'withdrawal' then x.status_reason else e.status_reason end
       from unnest($2::uuid[], $3::date[], $4::time[]) as t(id, until, until_time)
       left join public.enrollment_end_snapshots x on x.enrollment_id = t.id
      where e.org_id = $1::uuid and e.id = t.id`,
    [
      orgId,
      ids,
      students.map((s) => s.until),
      students.map((s) => {
        const r = rowOf.get(s.enrollmentId)!;
        return r.own !== null && r.own === s.until ? r.own_until : null;
      }),
    ],
  );
  // 留著快照，到期排程會當成沒勾回來的再退一次
  await db.query(
    'delete from public.enrollment_end_snapshots where org_id = $1::uuid and enrollment_id = any($2::uuid[])',
    [orgId, ids],
  );
  // 預定退班那天早於新結束日的，預定也接回去
  const plans = students
    .map((s) => rowOf.get(s.enrollmentId)!)
    .filter((r) => r.closed_plan && r.own && (endDate === null || r.own < endDate))
    .map((r) => r.closed_plan);
  await db.query(
    `insert into public.enrollment_withdrawal_plans
       (org_id, enrollment_id, last_day, reason, prior_effective_to, created_by)
     select org_id, enrollment_id, last_day, reason, prior_effective_to, created_by
       from public.enrollment_withdrawal_plans where org_id = $1::uuid and id = any($2::uuid[])`,
    [orgId, plans],
  );
}

/**
 * 能勾而沒勾的：結束日留在舊的那天、快照留著。沒有快照的當場補一筆，不然到期排程看到「班還在上、他自己到期、
 * 沒有快照」不會處理。那天已過的現在就改退班，還沒到的由排程改。不能勾的人不進來、完全不動
 */
async function leaveBehind(
  db: PoolClient,
  { orgId, today, userId }: Parameters<typeof reopenClass>[1],
  runId: string,
  oldEnd: string | null,
  students: readonly ReopenStudent[],
  rows: readonly StudentRow[],
): Promise<void> {
  if (students.length === 0) return;
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  const ids = students.map((s) => s.enrollmentId);
  await snapshotEnrollments(
    db,
    orgId,
    runId,
    ids.filter((id) => rowOf.get(id)!.snapshot_status === null),
  );
  const close = (due: boolean) =>
    closeEnrollments(db, {
      orgId,
      ids: ids.filter((id) => {
        const last = earlier(rowOf.get(id)!.effective_to, oldEnd);
        return (last !== null && last < today) === due;
      }),
      endDate: oldEnd,
      // 今天還在上：`closeEnrollments` 會把「今天到期」也改退班，所以當成昨天，只收日期
      today: due ? today : addDaysToDateString(today, -1),
      reason: '班級結束',
      userId,
    });
  await close(true);
  await close(false);
}
