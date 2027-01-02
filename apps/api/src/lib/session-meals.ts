import type { Queryable } from './identity-sql';
import { studentsOnLeave } from './leave-covers-session';
import { elsewhereNamesSql, hasOtherClassSql } from './meal-other-class-sql';
import { enrolledOnSessionSql, ON_ATTENDEE_LIST_SQL, SUSPENSIONS_SQL } from './session-roster';

/**
 * 停課、調課、恢復上課那天的餐（#3479，擁有者 12-26 晚五題第 1 題）。
 *
 * **先改課、再叫這裡**：課改完之後，那天少了課的人問餐要不要取消，多了課的人問要不要訂回。
 * 預覽跑同一段再整筆退回，所以看到的就是按下去的結果，整批往後挪、別的課剛好補進來也算得對。
 * 「那天還有沒有別的課」用 `hasOtherClassSql`（#3468），不另寫。
 * 便當只由它訂的那校決定（#3764，規則見 meal-rules.md）：只看課所在那校的餐，別校的不列、不動。
 */

/** 一堂課改之前、改之後在哪一天。停課的 `to`＝null，恢復上課的 `from`＝null */
export interface SessionDayChange {
  readonly sessionId: string;
  readonly from: { readonly date: string; readonly start: string; readonly end: string } | null;
  readonly to: { readonly date: string; readonly start: string; readonly end: string } | null;
}

export interface SessionMeal {
  readonly mealId: string;
  readonly studentId: string;
  readonly studentName: string;
  readonly date: string;
  readonly today: boolean;
  /** 他是因為哪一班列出來的（跟餐同一校）；那校同一天好幾班只算一班，通知才不會寫兩次 */
  readonly classId: string;
  /** 只來試聽的：課務通知只找有報名的人，要請行政自己通知 */
  readonly trialOnly: boolean;
  /** 餐訂在哪一校（＝那班的分校） */
  readonly campusName: string;
}

export interface SessionMealPlan {
  /** 可以取消的。`elsewhere`＝那天別校還有課的分校名 */
  readonly cancellable: Array<SessionMeal & { readonly elsewhere: string[] }>;
  /** 已經開進帳單的：這裡不動，只列名字 */
  readonly billed: SessionMeal[];
  /** 之前因為課沒了取消、現在又有課的 */
  readonly restorable: Array<SessionMeal & { readonly onLeave: boolean }>;
}

/** 列出來的每一份都要選到，少一份多一份都不收 */
export interface SessionMealChoice {
  readonly cancel: readonly string[];
  readonly keep: readonly string[];
  readonly restore: readonly string[];
  readonly drop: readonly string[];
}

/** 名單跟行政看到的不一樣了（剛開帳、剛有人訂）：整筆退回，請他重看 */
export class MealsChangedError extends Error {
  constructor() {
    super('訂餐剛剛有變動，請重新確認');
  }
}

/**
 * 便當看的「這堂有他」（報名 `e`、課 `s`）：還沒繳費的算（人會來，#3468）、看生效區間；停權的不算；
 * 補課只算名單上的。今天的便當名單（`meals-today.ts`，#3705 D）共用這一句
 */
export const MEAL_ENROLLED_ON_SESSION_SQL = `${ON_ATTENDEE_LIST_SQL}
       and case when e.status = 'pending_payment' then e.effective_from <= s.session_date
             and (e.effective_to is null or e.effective_to >= s.session_date)
           else ${enrolledOnSessionSql(SUSPENSIONS_SQL)} end`;

/** 試聽的（`trial_requests` 別名 `tr`）也算有課（#3494）：排好的、上完的 */
export const MEAL_TRIAL_SQL = `tr.student_id is not null and tr.status in ('scheduled', 'completed')`;

/**
 * 這幾堂課（`$2`）的名單：學生、日期、分校、班。別名 `e`、`s` 給共用判準用。
 */
const ROSTER = `
  slots as (
    select x.id, x.class_id, x.attendee_ids, cl.campus_id,
           j.date as session_date, j.start as start_time, j."end" as end_time
      from jsonb_to_recordset($2::jsonb) as j(id uuid, date date, start time, "end" time)
      join public.sessions x on x.id = j.id and x.org_id = $1::uuid
      join public.classes cl on cl.id = x.class_id
  ),
  roster as (
    select e.student_id, s.session_date as day, s.campus_id, s.class_id, false as trial
      from slots s
      join public.enrollments e on e.class_id = s.class_id and e.org_id = $1::uuid
     where ${MEAL_ENROLLED_ON_SESSION_SQL}
    union all
    select tr.student_id, s.session_date, s.campus_id, s.class_id, true
      from slots s
      join public.trial_sessions ts on ts.session_id = s.id
      join public.trial_requests tr on tr.id = ts.trial_request_id
     where tr.org_id = $1::uuid and ${MEAL_TRIAL_SQL}
  ),
  -- 一人一天一校一列：餐照分校接，兩校的課一起停才不會掛到別校的班（#3764）
  people as (
    select student_id, day, campus_id, bool_and(trial) as trial_only,
           (array_agg(class_id order by trial, class_id))[1] as class_id
      from roster group by student_id, day, campus_id
  )`;

/** 課已經改完了，原本那堂不用再當「要離開的」排除 */
const AFTER = { leaving: 'false', leavingStillComes: 'false' };

interface MealRow {
  id: string;
  student_id: string;
  name: string;
  date: string;
  today: boolean;
  class_id: string;
  trial_only: boolean;
  campus_name: string;
}

const COLUMNS = `m.id::text as id, m.student_id::text as student_id, st.name, m.meal_date::text as date,
  m.meal_date = $3::date as today, p.class_id::text as class_id, p.trial_only,
  (select cp.name from public.campuses cp where cp.id = m.campus_id) as campus_name`;

const toMeal = (r: MealRow): SessionMeal => ({
  mealId: r.id,
  studentId: r.student_id,
  studentName: r.name,
  date: r.date,
  today: r.today,
  classId: r.class_id,
  trialOnly: r.trial_only,
  campusName: r.campus_name,
});

const slotsJson = (changes: readonly SessionDayChange[], side: 'from' | 'to') =>
  JSON.stringify(changes.flatMap((c) => (c[side] ? [{ id: c.sessionId, ...c[side] }] : [])));

/** 今天以前的一律不列。改課之後、同一筆交易裡叫 */
export async function planSessionMeals(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly today: string;
    readonly changes: readonly SessionDayChange[];
  },
): Promise<SessionMealPlan> {
  const { orgId, today } = input;
  // 日期沒變的（只改時間）那天的課沒有少
  const moved = input.changes.filter((c) => c.from?.date !== c.to?.date);
  if (moved.length === 0) return { cancellable: [], billed: [], restorable: [] };

  return planMeals(
    db,
    { orgId, today },
    { people: ROSTER, lost: slotsJson(moved, 'from'), gained: slotsJson(moved, 'to') },
  );
}

/** 試聽的某一天：在哪一校、哪一班 */
export interface TrialDay {
  readonly student_id: string;
  readonly date: string;
  readonly campus_id: string;
  readonly class_id: string;
}

const TRIAL_PEOPLE = `
  people as (
    select j.student_id, j.date as day, j.campus_id, true as trial_only, (array_agg(j.class_id))[1] as class_id
      from jsonb_to_recordset($2::jsonb) as j(student_id uuid, date date, campus_id uuid, class_id uuid)
     group by j.student_id, j.date, j.campus_id
  )`;

/**
 * 試聽取消、改日期（#3765）：改完之後、同一筆交易裡叫。給改之前、改之後排在哪幾天 ——
 * 那時課堂的名單上已經查不到他原本的堂。同一天只換時間的不算少了、也不算多了。
 */
export function planTrialMeals(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly today: string;
    readonly before: readonly TrialDay[];
    readonly after: readonly TrialDay[];
  },
): Promise<SessionMealPlan> {
  const key = (d: TrialDay) => `${d.date}|${d.campus_id}`;
  const only = (days: readonly TrialDay[], other: readonly TrialDay[]) => {
    const kept = new Set(other.map(key));
    return JSON.stringify(days.filter((d) => !kept.has(key(d))));
  };
  return planMeals(db, input, {
    people: TRIAL_PEOPLE,
    lost: only(input.before, input.after),
    gained: only(input.after, input.before),
  });
}

async function planMeals(
  db: Queryable,
  { orgId, today }: { readonly orgId: string; readonly today: string },
  from: { readonly people: string; readonly lost: string; readonly gained: string },
): Promise<SessionMealPlan> {
  const { rows: lost } = await db.query(
    `with ${from.people}
     select ${COLUMNS}, m.invoice_item_id is not null as billed, ${elsewhereNamesSql(AFTER)} as elsewhere
       from people p
       join public.meal_records m on m.org_id = $1::uuid and m.student_id = p.student_id
                                 and m.meal_date = p.day and m.campus_id = p.campus_id
       join public.students st on st.id = m.student_id
      where m.ordered and m.meal_date >= $3::date
        and not ${hasOtherClassSql({
          ...AFTER,
          leavingCampuses: 'select p.campus_id',
        })}
      order by m.meal_date, st.name, m.id`,
    [orgId, from.lost, today],
  );
  const { rows: gained } = await db.query(
    `with ${from.people}
     select ${COLUMNS}
       from people p
       join public.meal_records m on m.org_id = $1::uuid and m.student_id = p.student_id
                                 and m.meal_date = p.day and m.campus_id = p.campus_id
       join public.students st on st.id = m.student_id
      -- 沒有批號的是行政自己取消的，不問
      where not m.ordered and m.cancelled_batch_id is not null and m.meal_date >= $3::date
      order by m.meal_date, st.name, m.id`,
    [orgId, from.gained, today],
  );

  const meals = lost as Array<MealRow & { billed: boolean; elsewhere: string[] }>;
  const back = gained as MealRow[];
  const away = await onLeaveKeys(db, orgId, back);
  return {
    cancellable: meals
      .filter((r) => !r.billed)
      .map((r) => ({ ...toMeal(r), elsewhere: r.elsewhere })),
    billed: meals.filter((r) => r.billed).map(toMeal),
    restorable: back.map((r) => ({
      ...toMeal(r),
      onLeave: away.has(`${r.student_id}|${r.date}`),
    })),
  };
}

/** 那天請假的（同餐費頁的判法）：`學生|日期` */
async function onLeaveKeys(
  db: Queryable,
  orgId: string,
  meals: readonly MealRow[],
): Promise<ReadonlySet<string>> {
  if (meals.length === 0) return new Set();
  const { rows } = await db.query(
    `select lr.student_id::text as student_id, lr.start_date::text as start_date,
            lr.end_date::text as end_date, lr.start_time::text as start_time, lr.end_time::text as end_time,
            coalesce((select json_agg(json_build_object('session_id', b.session_id,
                               'sessions', json_build_object('session_date', s.session_date)))
                        from public.leave_request_sessions b join public.sessions s on s.id = b.session_id
                       where b.leave_request_id = lr.id), '[]') as leave_request_sessions
       from public.leave_requests lr
      where lr.org_id = $1::uuid and lr.student_id = any($2::uuid[])
        and lr.start_date <= $4::date and lr.end_date >= $3::date`,
    [orgId, meals.map((m) => m.student_id), meals[0]!.date, meals.at(-1)!.date],
  );
  return new Set(
    [...new Set(meals.map((m) => m.date))].flatMap((date) =>
      [
        ...studentsOnLeave(
          (rows as Array<Record<string, unknown>>).filter(
            (r) => (r['start_date'] as string) <= date && (r['end_date'] as string) >= date,
          ),
          date,
        ),
      ].map((id) => `${id}|${date}`),
    ),
  );
}

const sameIds = (listed: readonly SessionMeal[], picked: readonly string[]) =>
  picked.length === listed.length &&
  new Set(picked).size === listed.length &&
  listed.every((m) => picked.includes(m.mealId));

/** 照行政選的寫。`batchId`＝這次異動的批號，恢復上課時靠它認出是因為課沒了才取消的 */
export async function writeSessionMeals(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly batchId: string;
    readonly plan: SessionMealPlan;
    readonly choice: SessionMealChoice;
  },
): Promise<void> {
  const { orgId, plan, choice } = input;
  if (
    !sameIds(plan.cancellable, [...choice.cancel, ...choice.keep]) ||
    !sameIds(plan.restorable, [...choice.restore, ...choice.drop])
  ) {
    throw new MealsChangedError();
  }
  const write = async (ids: readonly string[], sql: string, extra: readonly unknown[] = []) => {
    if (ids.length === 0) return;
    const { rows } = await db.query(sql, [orgId, [...ids], ...extra]);
    // 列出來之後才開帳、才改訂的：條件對不上就少一列
    if (rows.length !== ids.length) throw new MealsChangedError();
  };

  await write(
    choice.cancel,
    `update public.meal_records m set ordered = false, cancelled_batch_id = $3::uuid
      where m.org_id = $1::uuid and m.id = any($2::uuid[]) and m.ordered and m.invoice_item_id is null
     returning m.id`,
    [input.batchId],
  );
  await write(
    choice.restore,
    `update public.meal_records m set ordered = true, cancelled_batch_id = null
      where m.org_id = $1::uuid and m.id = any($2::uuid[]) and not m.ordered
        and m.cancelled_batch_id is not null
     returning m.id`,
  );
  // 說過不要的不再問：之後恢復別的課，不會又預設訂回
  await write(
    choice.drop,
    `update public.meal_records m set cancelled_batch_id = null
      where m.org_id = $1::uuid and m.id = any($2::uuid[]) and not m.ordered
        and m.cancelled_batch_id is not null
     returning m.id`,
  );
}

/** 稽核記這幾份餐怎麼決定的；重發恢復上課的通知從這裡查誰訂回、誰沒訂回 */
export function mealAuditDetails(
  batchId: string,
  plan: SessionMealPlan,
  choice: SessionMealChoice,
): Record<string, unknown> {
  const pick = (listed: readonly SessionMeal[], ids: readonly string[]) =>
    listed
      .filter((m) => ids.includes(m.mealId))
      .map(({ studentId, date, classId }) => ({ studentId, date, classId }));
  return {
    batchId,
    cancelled: pick(plan.cancellable, choice.cancel),
    kept: pick(plan.cancellable, choice.keep),
    restored: pick(plan.restorable, choice.restore),
    notRestored: pick(plan.restorable, choice.drop),
  };
}
