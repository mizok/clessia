import type { Pool } from 'pg';

import { buildSessionGenerationPlan } from '../domain/session-assignment/session-generation-planner';
import type {
  SessionGenerationInsertRow,
  SessionGenerationSchedule,
} from '../domain/session-assignment/session-assignment.types';
import type { Queryable } from './identity-sql';
import { paidByItem, readInvoiceShareInput } from './invoice-paid-share';
import { withTx } from './pg-tx';
import { closeRequestsOnEnd } from './record-payment';
import { pausedOnSessionSql, SUSPENSIONS_SQL } from './session-roster';
import { coveredThrough, SESSIONS_THROUGH_SQL } from './schedule-effective';
import { packsLeft } from './session-pack-sql';
import { elsewhereNamesSql, hasOtherClassSql } from './meal-other-class-sql';
import { addDaysToDateString } from './taipei-date';
import { MEAL_TRIAL_SQL } from './session-meals';
import { TRIAL_ROSTER_STATUSES } from './trial-roster';

/**
 * 班級提前結束／停用（R29，#3365，擁有者 12-25；設計計畫席 12-25 同意）。
 *
 * 預覽與執行共用同一組條件（`BASE`），視窗看到的數字就是按下去會動的那些：
 * - **課**：結束日之後、還沒開始的（#3312）；停用＝今天結束，今天還沒開始的也取消。已上完、已取消的不碰
 * - **還沒排的課**（#3404，反方席 12-26）：結束日之後固定課表上該有、還沒產生的，補建成取消的（`class_end_run_id`），
 *   金額才會跟「排好了再收班」一樣（期繳 12 堂上 4 堂＝4÷12，不是 4÷4）。沒人看過這些課：不寫課務異動、不算進停課堂數
 * - **結束日**：只能提早，不能延後（晚於原結束日 → `later`）；停用＝今天結束，但班早就結束了就留原結束日
 * - **報名**：在籍、待繳費、停權，且生效到結束日之後的；已辦退班、最後一天晚於結束日的也收（狀態不變）。
 *   結束日 ≤ 今天：在籍與停權改退班；待繳費只把 effective_to 收到結束日，留給 R49 名單（#3404）取消報名、作廢帳單。
 *   結束日在未來：只收 effective_to，到那天照 R29 自然結束
 * - **餐**：結束日之後、這位學生**那天在這間分校沒有別的課**的（R23，判準見 `hasOtherClassSql`，同退班）。沒開進帳單的取消（ordered=false）；
 *   已開進帳單、已繳的跟學費一起算進 `paidAfter`，不自動退
 * - **這校沒課、別校還有課的餐**（#3468）：不自動取消，列姓名與日期，行政勾了才取消（視窗預設勾）
 * - **今天的餐**：停用時才列（改結束日的話今天照上課），行政勾了才取消；今天這班還有沒取消的課就不列（同退班，#3300）
 * - **試聽、還沒處理的申請**：只列、不動。試聽＝會取消的那幾堂上的試聽生；申請＝家長 App 的待審核與候補、公開表單的新送進來與已聯絡
 * - **已繳之後的錢**：月繳那個月的月底晚於結束日、期繳那一期的最後一天晚於結束日的學費明細，
 *   已繳多少用 `paidByItem`（#3754，跟家長繳費頁同一份）；作廢單、已繳 0 元的不列。
 *   堂數制還有剩堂的也列（`withPackRemaining`，「還剩 N 堂」，沒有金額 —— 沒有現成的堂數換錢，不另寫）
 *
 * 每句帶 org_id（c1）。呼叫端先確認班級在範圍內（`classScopeGuard`）。
 */
export interface ClassEndInput {
  readonly orgId: string;
  readonly classId: string;
  /** 新的結束日（YYYY-MM-DD，台北）；停用時＝今天 */
  readonly endDate: string;
  /** 台北的今天、現在（HH:MM:SS） */
  readonly today: string;
  readonly now: string;
  /** 停用：今天還沒開始的課也取消 */
  readonly deactivate: boolean;
  /** 一次結束好幾班（#3454、#3463）：整批的班，各自的結束日。單班不給 */
  readonly batch?: readonly ClassEndBatchItem[];
  /** 同一批前面幾班剛收掉的報名：餐訂在那幾校的，也等這位學生的最後一班才處理。單班不給 */
  readonly batchEnded?: readonly string[];
}

interface ClassEndItem {
  readonly classId: string;
  readonly endDate: string;
  readonly deactivate: boolean;
}
interface ClassEndBatchItem extends ClassEndItem {
  /** 還沒輪到 */
  readonly later: boolean;
}

export interface ClassEndPreview {
  readonly className: string;
  readonly courseId: string;
  readonly campusId: string;
  readonly campusName: string;
  readonly fromDate: string | null;
  readonly sessions: {
    readonly count: number;
    readonly first: string | null;
    readonly last: string | null;
  };
  /** 結束日之後、固定課表上該有但還沒產生的課：收班時補建成取消的 */
  readonly unscheduled: {
    readonly count: number;
    readonly first: string | null;
    readonly last: string | null;
  };
  /** 結束日以前、照固定課表有課但沒有排的日子：只列（排到哪天之前沒有的是刻意不上，不算） */
  readonly missedDates: readonly string[];
  /** 這次算的結束日（停用＝今天，班早就結束了就是原結束日） */
  readonly endDate: string;
  readonly ending: readonly {
    readonly enrollmentId: string;
    readonly studentId: string;
    readonly name: string;
    /** 改之前的狀態（結束快照要記原本的狀態） */
    readonly status: string;
    readonly statusChangedAt: string | null;
  }[];
  readonly meals: readonly {
    /** 批次停用合計時認人用（同一位可能跨兩班、同名的是兩位），不回給單班的預覽 */
    readonly studentId: string;
    readonly enrollmentId: string;
    readonly name: string;
    readonly count: number;
  }[];
  /** 停用時今天訂了的餐，行政勾了才取消（#3459） */
  readonly todayMeals: readonly { readonly mealId: string; readonly name: string }[];
  /** 之後的餐：這間分校那天沒課了、別校還有課，行政勾了才取消（#3468） */
  readonly elsewhereMeals: readonly {
    readonly mealId: string;
    readonly name: string;
    readonly date: string;
    /** 餐訂在哪校（那天沒課了） */
    readonly campusName: string;
    /** 那天還有課的分校 */
    readonly campusNames: readonly string[];
  }[];
  /** 來試聽的人那幾天的便當（#3765）：行政勾了才取消；已經開進帳單的只列 */
  readonly trialMeals: readonly {
    readonly mealId: string;
    readonly name: string;
    readonly date: string;
    readonly today: boolean;
    readonly campusName: string;
    /** 那天還有課的別校 */
    readonly campusNames: readonly string[];
    readonly billed: boolean;
  }[];
  /** 排在會取消的課上的試聽：只列 */
  readonly trials: readonly {
    readonly requestId: string;
    readonly name: string;
    readonly dates: readonly string[];
  }[];
  /** 想報這班、還沒處理的申請：只列 */
  readonly requests: readonly {
    readonly id: string;
    readonly name: string;
    readonly waitlist: boolean;
  }[];
  readonly paidAfter: readonly {
    readonly enrollmentId: string;
    /** 帳單在哪校（剩堂＝班的分校）：通知那校的財務，不回給畫面 */
    readonly campusId: string;
    readonly name: string;
    readonly label: string;
    /** 堂數制剩堂是 null（只寫堂數） */
    readonly paid: number | null;
  }[];
}

export type ClassEndError = 'not-found' | 'later';

/** 結束日只能提早（R2）；停用時班早就結束了，留原結束日不往後改（R1） */
async function resolveEnd(
  db: Queryable,
  input: ClassEndInput,
): Promise<ClassEndInput | ClassEndError> {
  const { rows } = await db.query(
    `select to_char(end_date, 'YYYY-MM-DD') as end_date from public.classes
      where org_id = $1::uuid and id = $2::uuid`,
    [input.orgId, input.classId],
  );
  const cls = rows[0] as { end_date: string | null } | undefined;
  if (!cls) return 'not-found';
  const current = cls.end_date;
  if (input.deactivate)
    return current && current < input.endDate ? { ...input, endDate: current } : input;
  return current && input.endDate > current ? 'later' : input;
}

const nextDay = (d: string) => addDaysToDateString(d, 1);

/** $1 org、$2 class、$3 結束日、$4 今天、$5 現在、$6 停用、$7 同一批前面幾班收掉的報名、$8 每班的日子（`BATCH`） */
const params = (i: ClassEndInput) => [
  i.orgId,
  i.classId,
  i.endDate,
  i.today,
  i.now,
  i.deactivate,
  i.batchEnded ?? [],
  JSON.stringify(
    (i.batch ?? [{ ...i, later: false }]).map((b) => ({
      id: b.classId,
      end_date: b.endDate,
      // 停用：今天起的試聽都不算；改結束日：那天以前的課照上
      last_day: b.deactivate ? addDaysToDateString(i.today, -1) : b.endDate,
      later: b.later,
    })),
  ),
];

const BATCH = `jsonb_to_recordset($8::jsonb) as b(id uuid, end_date date, last_day date, later boolean)`;

/** 已繳餐費那行的附註（#3468）：人可能還會來吃，財務先確認再退 */
export const ELSEWHERE_NOTE = '（有幾天別校還有課）';

/** 這班整個不上了：自己的課不算；同一批的班在各自結束日之後的試聽也不算，不管輪到了沒 */
const LEAVING = {
  leaving: 'e.class_id = $2::uuid',
  leavingStillComes: 'false',
  trialCounts: `not exists (select 1 from ${BATCH}
         where b.id = s.class_id and s.session_date > b.last_day)`,
};

/**
 * 「要離開的那校」＝這班，加上他在同一批前面幾班**這次才收掉**的報名的分校。外層要有 `m`（餐）。
 * 早就退掉的班不算（#3764）：那校的餐當時已經問過。看名單不看狀態 —— 輪到後面的班時，前面的都已經改成退班了
 */
const LEAVING_CAMPUSES = `select lc.campus_id from public.classes lc
           where lc.org_id = $1::uuid and (lc.id = $2::uuid or lc.id in (
             select le.class_id from public.enrollments le
              where le.id = any($7::uuid[]) and le.student_id = m.student_id))`;

const BASE = `
  cls as (
    select c.id, c.name, c.course_id, c.campus_id, c.end_date, cp.name as campus_name
      from public.classes c join public.campuses cp on cp.id = c.campus_id
     where c.org_id = $1::uuid and c.id = $2::uuid
  ),
  target_sessions as (
    select s.id, s.session_date
      from public.sessions s
     where s.org_id = $1::uuid and s.class_id = $2::uuid
       and s.status not in ('completed', 'cancelled')
       -- 結束日在過去（停用早就結束的班）：過去沒標完成的課不取消，只看今天之後（計畫席 12-26）
       and (s.session_date > greatest($3::date, $4::date)
            or ($6::boolean and s.session_date = $4::date and s.start_time > $5::time))
  ),
  ending as (
    select e.id, e.student_id, e.status, e.status_changed_at, e.billing_mode, st.name
      from public.enrollments e join public.students st on st.id = e.student_id
     where e.org_id = $1::uuid and e.class_id = $2::uuid
       and ((e.status in ('active', 'pending_payment', 'suspended')
             and (e.effective_to is null or e.effective_to > $3::date))
            -- 已辦退班、最後一天還沒到的（R3）：只收日期，狀態不變
            or (e.status = 'withdrawal' and e.effective_to > $3::date))
  ),
  -- R23：那天在這間分校還有別的課就不動那天的餐（判準見 hasOtherClassSql）
  free_meals as (
    select m.id, m.student_id, m.campus_id, m.invoice_item_id, m.unit_price, m.chargeable, m.meal_date,
           -- 這校沒課了、別校還有課的那幾校；空的＝那天哪裡都沒課
           ${elsewhereNamesSql(LEAVING)} as elsewhere
      from public.meal_records m
     where m.org_id = $1::uuid and m.ordered and m.meal_date >= $4::date
       and m.student_id in (select student_id from ending)
       -- 一次停好幾班（#3468）：一份餐只在這位學生輪到的最後一班處理，那時其他班都停了；
       -- 否則同一份會這班問、那班自動取消，已繳的也列兩次，而且隨班的順序變
       and not exists (
         select 1 from public.enrollments le join ${BATCH} on b.later and b.id = le.class_id
          where le.org_id = $1::uuid and le.student_id = m.student_id
            and le.status in ('active', 'pending_payment', 'suspended', 'withdrawal')
            -- 看那班自己的結束日：那時已經不在那班名單上的，那班不會處理他的餐
            and (le.effective_to is null or le.effective_to > b.end_date))
       and not ${hasOtherClassSql({ ...LEAVING, leavingCampuses: LEAVING_CAMPUSES })}
  ),
  -- 只有今天之後的：結束日在過去時，結束日到今天之間已經吃過的餐照收（計畫席 12-26）
  after_meals as (
    select * from free_meals where meal_date > greatest($3::date, $4::date)
  ),
  -- 自動取消的：那天哪裡都沒課、還沒開進帳單
  auto_meals as (
    select * from after_meals where invoice_item_id is null and cardinality(elsewhere) = 0
  ),
  -- 別校還有課的不自動取消，列給行政勾（#3468）：可能是另外幫他訂的，或分校記的不是實際吃的那校
  elsewhere_meals as (
    select * from after_meals where invoice_item_id is null and cardinality(elsewhere) > 0
  ),
  -- 當天的不自動動（同 R48），停用時列給行政勾；這班今天有課留著（已開始或上完）就不列。
  -- 只看餐訂在的那校，同 hasOtherClassSql：
  -- 批次的前幾班在那裡判，最後這班在這裡判，問不問才不隨班的順序變
  today_meals as (
    select m.* from free_meals m
     where $6::boolean and m.meal_date = $4::date and m.invoice_item_id is null
       and not exists (
         select 1 from public.sessions s, cls
          where s.org_id = $1::uuid and s.class_id = $2::uuid and s.session_date = $4::date
            and cls.campus_id = m.campus_id
            and s.status <> 'cancelled' and s.id not in (select id from target_sessions)
            -- 沒排他的補課不算有課（#3471）
            and (s.attendee_ids is null or m.student_id = any(s.attendee_ids))
            -- 停權中的那堂不會來，不算有課（看下課時刻）；還沒繳費的人會來，只看停權那幾段
            and not exists (
              select 1 from public.enrollments e
               where e.id in (select id from ending) and e.student_id = m.student_id
                 and ${pausedOnSessionSql(SUSPENSIONS_SQL)}))
  ),
  -- 來試聽的人那幾天的便當（#3765）：不自動取消，列給行政勾。只看這班那校的餐
  trial_meals as (
    select m.id, m.student_id, m.campus_id, m.meal_date, m.invoice_item_id is not null as billed,
           ${elsewhereNamesSql(LEAVING)} as elsewhere
      from public.meal_records m join cls on cls.campus_id = m.campus_id
     where m.org_id = $1::uuid and m.ordered and m.meal_date >= $4::date
       and exists (
         select 1 from target_sessions t
           join public.trial_sessions ts on ts.session_id = t.id
           join public.trial_requests tr on tr.id = ts.trial_request_id
          where t.session_date = m.meal_date and tr.org_id = $1::uuid
            and tr.student_id = m.student_id and ${MEAL_TRIAL_SQL})
       -- 他也在這校的班就讀、那班這次一起收：照就讀的那份處理（free_meals），不再列一次
       and not exists (
         select 1 from public.enrollments le
           join public.classes lc on lc.id = le.class_id and lc.campus_id = m.campus_id
           left join ${BATCH} on b.later and b.id = le.class_id
          where le.org_id = $1::uuid and le.student_id = m.student_id
            and (le.id in (select id from ending)
              or le.id = any($7::uuid[])
                 and (le.effective_to < m.meal_date or $6::boolean and m.meal_date = $4::date)
              or b.id is not null and le.status in ('active', 'pending_payment', 'suspended', 'withdrawal')
                 and (le.effective_to is null or le.effective_to > b.end_date)
                 and (b.end_date < m.meal_date or $6::boolean and m.meal_date = $4::date)))
       -- 同一天也在這批後面的班試聽：那班再列
       and not exists (
         select 1 from ${BATCH}
           join public.classes lc on lc.id = b.id and lc.campus_id = m.campus_id
           join public.sessions ls on ls.class_id = b.id and ls.session_date = m.meal_date
                                  and ls.session_date > b.last_day and ls.status not in ('completed', 'cancelled')
           join public.trial_sessions ts on ts.session_id = ls.id
           join public.trial_requests tr on tr.id = ts.trial_request_id
          where b.later and tr.org_id = $1::uuid and tr.student_id = m.student_id and ${MEAL_TRIAL_SQL})
       and not ${hasOtherClassSql({ ...LEAVING, leavingCampuses: 'select cls.campus_id' })}
  ),
  -- 結束日之後已繳的錢，這裡只列是哪幾筆明細；各繳了多少由 paidByItem 算（#3754）
  paid_items as (
    select e.id as enrollment_id, e.name, i.campus_id, i.id as invoice_id, ii.id as item_id,
           case when ii.period_month is not null
                then extract(month from ii.period_month)::int || ' 月學費'
                else bp.name || '學費' end as label,
           null::int as cap,
           coalesce(ii.period_month, bp.start_date) as sort_date
      from public.invoice_items ii
      join ending e on e.id = ii.enrollment_id
      join public.invoices i on i.id = ii.invoice_id and i.org_id = $1::uuid and i.voided_at is null
      left join public.billing_periods bp on bp.id = ii.billing_period_id
     where ii.type = 'tuition' and ii.amount > 0
       and ((ii.period_month is not null
             and (ii.period_month + interval '1 month - 1 day')::date > $3::date)
            or bp.end_date > $3::date)
    union all
    -- 已開進帳單的之後的餐：照單價加總（cap），再以那筆餐費明細的已繳份為上限
    select e.id, e.name, i.campus_id, i.id, ii.id, extract(month from min(m.meal_date))::int || ' 月餐費'
             || case when bool_or(cardinality(m.elsewhere) > 0) then '${ELSEWHERE_NOTE}' else '' end,
           sum(case when m.chargeable then m.unit_price else 0 end)::int,
           min(m.meal_date)
      from after_meals m
      join ending e on e.student_id = m.student_id
      join public.invoice_items ii on ii.id = m.invoice_item_id
      join public.invoices i on i.id = ii.invoice_id and i.org_id = $1::uuid and i.voided_at is null
     group by e.id, e.name, i.campus_id, i.id, ii.id
  )`;

/**
 * 固定課表上該有、還沒產生的課（#3404）。從「已經排到哪一天」的隔天起，到「原本的班結束日」與
 * 「這些報名的收費期最後一天」（結束日所在那期、已開帳的更後面那期）先到的那天。
 * 結束日之後的要補建（`fill`）；結束日以前的只列（`missedDates`），行政可能還會去排。
 * 固定課表沒涵蓋的日子數不出來，不補。
 */
async function unscheduledSessions(
  db: Queryable,
  input: ClassEndInput,
): Promise<{
  readonly fill: SessionGenerationInsertRow[];
  readonly missedDates: string[];
  /** 補建之後課排到哪一天；沒有補建是 null */
  readonly through: string | null;
}> {
  const { rows } = await db.query(
    `with ${BASE},
     until as (
       select max(d) as d from (
         select ($3::date - extract(day from $3::date)::int + 1 + interval '1 month - 1 day')::date as d
           from ending where billing_mode = 'monthly'
         union all
         select bp.end_date
           from ending en
           join public.enrollments e on e.id = en.id
           join public.fee_templates ft on ft.id = e.fee_template_id
           join public.billing_periods bp on bp.org_id = e.org_id and bp.calendar_id = ft.calendar_id
          where en.billing_mode = 'period' and $3::date between bp.start_date and bp.end_date
         union all
         select coalesce((ii.period_month + interval '1 month - 1 day')::date, bp.end_date)
           from public.invoice_items ii
           join public.invoices i on i.id = ii.invoice_id and i.org_id = $1::uuid and i.voided_at is null
           left join public.billing_periods bp on bp.id = ii.billing_period_id
          where ii.type = 'tuition' and ii.enrollment_id in (select id from ending)) t
     )
     select ${SESSIONS_THROUGH_SQL}::text as through,
            -- least 略過 null：班沒設結束日就到收費期最後一天；沒有收費期（只有堂數制）不補
            (select case when until.d is not null then least(until.d, c.end_date) end from until)::text as until,
            coalesce((select json_agg(json_build_object(
                        'id', sch.id, 'weekday', sch.weekday, 'startTime', sch.start_time,
                        'endTime', sch.end_time, 'teacherId', sch.teacher_id,
                        'effectiveFrom', sch.effective_from, 'effectiveTo', sch.effective_to))
                        from public.schedules sch where sch.class_id = c.id), '[]') as schedules,
            coalesce((select json_agg(s.session_date || '|' || s.start_time) from public.sessions s
                       where s.org_id = c.org_id and s.class_id = c.id), '[]') as existing
       from public.classes c where c.org_id = $1::uuid and c.id = $2::uuid`,
    params(input),
  );
  const row = rows[0] as {
    through: string | null;
    until: string | null;
    schedules: SessionGenerationSchedule[];
    existing: string[];
  };
  const until = row.until && row.until > input.endDate ? row.until : input.endDate;
  const planned = buildSessionGenerationPlan({
    orgId: input.orgId,
    classId: input.classId,
    from: nextDay(row.through ?? input.endDate),
    to: until,
    includeUnassigned: true,
    schedules: row.schedules,
    existingKeys: new Set(row.existing),
    excludeDates: new Set(),
  }).toInsert;
  const fill = planned.filter((s) => s.session_date > input.endDate);
  return {
    fill,
    missedDates: [
      ...new Set(planned.filter((s) => s.session_date <= input.endDate).map((s) => s.session_date)),
    ],
    through: fill.length > 0 ? coveredThrough(row.schedules, nextDay(input.endDate), until) : null,
  };
}

export async function previewClassEnd(
  db: Queryable,
  raw: ClassEndInput,
): Promise<ClassEndPreview | ClassEndError> {
  const input = await resolveEnd(db, raw);
  if (typeof input === 'string') return input;
  const { rows } = await db.query(
    `with ${BASE}
     select (select row_to_json(cls) from cls) as cls,
            (select json_build_object('count', count(*), 'first', min(session_date), 'last', max(session_date))
               from target_sessions) as sessions,
            coalesce((select json_agg(json_build_object('enrollmentId', id, 'studentId', student_id, 'name', name,
                                                        'status', status,
                                                        'statusChangedAt', status_changed_at) order by name)
                        from ending), '[]') as ending,
            coalesce((select json_agg(x order by x->>'name') from (
                        select json_build_object('studentId', e.student_id, 'enrollmentId', min(e.id::text), 'name', e.name,
                                                 'count', count(distinct m.id)) as x
                          from auto_meals m join ending e on e.student_id = m.student_id
                         group by e.student_id, e.name) t), '[]') as meals,
            coalesce((select json_agg(json_build_object('mealId', t.id, 'name', st.name, 'date', t.meal_date,
                                                        'campusName', cp.name, 'campusNames', t.elsewhere)
                                      order by st.name, t.student_id, t.meal_date)
                        from elsewhere_meals t join public.students st on st.id = t.student_id
                        join public.campuses cp on cp.id = t.campus_id), '[]')
              as elsewhere_meals,
            coalesce((select json_agg(json_build_object('mealId', t.id, 'name', st.name) order by st.name, t.id)
                        from today_meals t join public.students st on st.id = t.student_id), '[]') as today_meals,
            coalesce((select json_agg(json_build_object('mealId', t.id, 'name', st.name, 'date', t.meal_date,
                                                        'today', t.meal_date = $4::date, 'campusName', cp.name,
                                                        'campusNames', t.elsewhere, 'billed', t.billed)
                                      order by st.name, t.student_id, t.meal_date)
                        from trial_meals t join public.students st on st.id = t.student_id
                        join public.campuses cp on cp.id = t.campus_id), '[]') as trial_meals,
            coalesce((select json_agg(x order by x->>'name') from (
                        select json_build_object('requestId', tr.id, 'name', st.name,
                                                 'dates', json_agg(distinct s.session_date)) as x
                          from target_sessions s
                          join public.trial_sessions ts on ts.session_id = s.id
                          join public.trial_requests tr on tr.id = ts.trial_request_id
                          join public.students st on st.id = tr.student_id
                         where tr.org_id = $1::uuid and tr.status::text = any($9::text[])
                         group by tr.id, st.name) t), '[]') as trials,
            coalesce((select json_agg(json_build_object('id', r.id, 'name', r.name, 'waitlist', r.waitlist)
                                      order by r.created_at, r.id) from (
                        select er.id, st.name, er.status = 'waitlist' as waitlist, er.created_at
                          from public.enrollment_requests er join public.students st on st.id = er.student_id
                         where er.org_id = $1::uuid and er.class_id = $2::uuid
                           and er.status in ('pending', 'waitlist')
                        union all
                        select pa.id, pa.student_name, bool_or(t.is_waitlist), pa.created_at
                          from public.public_applications pa
                          join public.public_application_targets t on t.application_id = pa.id
                         where pa.org_id = $1::uuid and t.class_id = $2::uuid
                           and pa.status in ('new', 'contacted')
                         group by pa.id) r), '[]') as requests,
            coalesce((select json_agg(json_build_object('campusId', campus_id, 'enrollmentId', enrollment_id, 'name', name,
                                                        'label', label, 'cap', cap,
                                                        'invoiceId', invoice_id, 'itemId', item_id)
                                      order by name, sort_date)
                        from paid_items), '[]') as paid_after`,
    [...params(input), [...TRIAL_ROSTER_STATUSES]],
  );
  const row = rows[0] as
    | {
        cls: {
          name: string;
          course_id: string;
          campus_id: string;
          campus_name: string;
          end_date: string | null;
        } | null;
        sessions: ClassEndPreview['sessions'];
        ending: ClassEndPreview['ending'];
        meals: ClassEndPreview['meals'];
        today_meals: ClassEndPreview['todayMeals'];
        elsewhere_meals: ClassEndPreview['elsewhereMeals'];
        trial_meals: ClassEndPreview['trialMeals'];
        trials: ClassEndPreview['trials'];
        requests: ClassEndPreview['requests'];
        paid_after: Array<
          Omit<ClassEndPreview['paidAfter'][number], 'paid'> & {
            cap: number | null;
            invoiceId: string;
            itemId: string;
          }
        >;
      }
    | undefined;
  if (!row?.cls) return 'not-found';
  const { fill, missedDates } = await unscheduledSessions(db, input);
  const shares = await readInvoiceShareInput(db, {
    orgId: input.orgId,
    invoiceIds: [...new Set(row.paid_after.map((p) => p.invoiceId))],
  });
  const paidOf = new Map(shares.flatMap((i) => [...paidByItem(i)]));
  const paidAfter = row.paid_after
    .map(({ cap, invoiceId: _, itemId, ...rest }) => ({
      ...rest,
      paid: Math.min(paidOf.get(itemId) ?? 0, cap ?? Infinity),
    }))
    .filter((p) => p.paid > 0);
  return {
    endDate: input.endDate,
    className: row.cls.name,
    courseId: row.cls.course_id,
    campusId: row.cls.campus_id,
    campusName: row.cls.campus_name,
    fromDate: row.cls.end_date,
    sessions: row.sessions,
    unscheduled: {
      count: fill.length,
      first: fill[0]?.session_date ?? null,
      last: fill.at(-1)?.session_date ?? null,
    },
    missedDates,
    ending: row.ending,
    meals: row.meals,
    todayMeals: row.today_meals,
    elsewhereMeals: row.elsewhere_meals,
    trialMeals: row.trial_meals,
    trials: row.trials,
    requests: row.requests,
    paidAfter,
  };
}

/** 被班級結束收掉的報名，改之前的原值（#3459）。收班與到期自動結束（`class-auto-end.ts`）共用 */
export async function snapshotEnrollments(
  db: Queryable,
  orgId: string,
  runId: string,
  ids: readonly string[],
): Promise<void> {
  await db.query(
    `insert into public.enrollment_end_snapshots
       (org_id, enrollment_id, run_id, status, effective_to, status_changed_at, status_reason, last_day_until)
     select e.org_id, e.id, $3::uuid, e.status, e.effective_to, e.status_changed_at, e.status_reason,
            e.last_day_until
       from public.enrollments e
      where e.org_id = $1::uuid and e.id = any($2::uuid[])
     -- 停權時設了未來的結束日、之後復學的：狀態記最近一次，開帳只挑原本在籍的（#3459）。
     -- 已經被收班改成退班的不蓋（n1）。原本的結束日與哪次收班只留最初那次
     on conflict (enrollment_id) do update
        set status = excluded.status, status_changed_at = excluded.status_changed_at,
            status_reason = excluded.status_reason
      where excluded.status <> 'withdrawal'`,
    [orgId, [...ids], runId],
  );
}

/**
 * 報名收到 `endDate`（自己的結束日更早就留自己的）；那天已經到了的，在籍與停權改退班。
 * 待繳費、已辦退班的只收日期。收班與到期自動結束共用
 */
export async function closeEnrollments(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly ids: readonly string[];
    readonly endDate: string | null;
    readonly today: string;
    readonly reason: string;
    /** 結案續報申請的人；排程到期（`class-auto-end`）是 null */
    readonly userId: string | null;
  },
): Promise<void> {
  const { rows } = await db.query(
    `with t as (
       select id, last_day, last_day <= $4::date and status in ('active', 'suspended') as leaves
         from (select id, status, least(effective_to, $3::date) as last_day
                 from public.enrollments where org_id = $1::uuid and id = any($2::uuid[])) x
     )
     update public.enrollments e
        -- 停權的也收到這天：停權那段記在 enrollment_pauses，退班後照樣不算缺席、不扣堂（#3402）
        set effective_to = t.last_day,
            -- 退班當天算到幾點（#3292）是舊的那一天的；日子改了就清掉（第三審核席 12-26）
            last_day_until = case when e.effective_to = t.last_day then e.last_day_until end,
            status = case when t.leaves then 'withdrawal'::public.enrollment_status else e.status end,
            status_changed_at = case when t.leaves then $4::date else e.status_changed_at end,
            status_reason = case when t.leaves then $5::text else e.status_reason end
       from t
      where e.org_id = $1::uuid and e.id = t.id
     returning e.id, t.leaves`,
    [input.orgId, [...input.ids], input.endDate, input.today, input.reason],
  );
  // 狀態真的改成退班的才取消等繳費的申請；結束日在未來、還在讀的不動（#3477 反方席補充二）。
  // 收班（applyClassEnd）與排程到期（class-auto-end）都走這裡
  await closeRequestsOnEnd(db, {
    orgId: input.orgId,
    enrollmentIds: (rows as Array<{ id: string; leaves: boolean }>)
      .filter((r) => r.leaves)
      .map((r) => r.id),
    userId: input.userId,
    note: input.reason,
  });
}

/**
 * 一次做完（呼叫端包 `withTx`）：先算預覽（通知財務要用已繳那份，動了報名就算不到了），再依序寫。
 * 回傳預覽＋取消的課堂 id（呼叫端發停課通知、通知財務、寫稽核）。
 */
export async function applyClassEnd(
  db: Queryable,
  input: ClassEndInput & {
    readonly userId: string;
    readonly reason: string;
    readonly batchId: string;
    readonly actorName: string | null;
    /** 行政勾了要取消的餐；不在 `today_meals`、`elsewhere_meals` 裡的（已開進帳單、別班的）不動 */
    readonly cancelMealIds?: readonly string[];
  },
): Promise<
  | {
      readonly preview: ClassEndPreview;
      readonly runId: string;
      readonly sessionIds: string[];
      /** 這次取消的餐：學生 id → 日期（通知家長用） */
      readonly cancelledMeals: ReadonlyMap<string, readonly string[]>;
      readonly trialMealsCancelled: number;
    }
  | ClassEndError
> {
  // 鎖班級：同一班兩個人同時按，第二個等第一個做完再算
  const { rows: locked } = await db.query(
    `select id from public.classes where org_id = $1::uuid and id = $2::uuid for update`,
    [input.orgId, input.classId],
  );
  if (locked.length === 0) return 'not-found';
  // 報名也先鎖再算（R5）：同時有人退班，等他做完、讀到他寫的日子，才不會蓋回較晚的結束日
  await db.query(
    `select id from public.enrollments where org_id = $1::uuid and class_id = $2::uuid for update`,
    [input.orgId, input.classId],
  );
  const preview = await previewClassEnd(db, input);
  if (typeof preview === 'string') return preview;
  const resolved = { ...input, endDate: preview.endDate };

  // 這次收班一列（班級改結束日之前讀原本的結束日），被截掉的報名留原值（#3459）：
  // 開帳（R26）、重開還原（#3469）、財務處理名單（#3404）都讀它。同一筆報名只留一筆
  const { rows: runRows } = await db.query(
    `insert into public.class_end_runs
       (org_id, class_id, batch_id, class_end_date_before, end_date, deactivated, created_by)
     select $1::uuid, $2::uuid, $3::uuid, c.end_date, $4::date, $5::boolean, $6::text
       from public.classes c where c.org_id = $1::uuid and c.id = $2::uuid
     returning id`,
    [input.orgId, input.classId, input.batchId, resolved.endDate, input.deactivate, input.userId],
  );
  const runId = (runRows[0] as { id: string }).id;
  const ids = preview.ending.map((e) => e.enrollmentId);
  await snapshotEnrollments(db, input.orgId, runId, ids);

  // 還沒排的課補建成取消的（#3404）：要在班級與報名改掉之前算。跟這次收班同一個交易，建立時間相同
  const { fill, through } = await unscheduledSessions(db, resolved);
  if (fill.length > 0) {
    await db.query(
      `insert into public.sessions
         (org_id, class_id, schedule_id, session_date, start_time, end_time, teacher_id, created_by,
          status, assignment_status, class_end_run_id)
       select $1::uuid, $2::uuid, t.schedule_id, t.d, t.st, t.et, t.teacher_id, $3::text, 'cancelled',
              (case when t.teacher_id is null then 'unassigned' else 'assigned' end)::public.session_assignment_status,
              $4::uuid
         from unnest($5::uuid[], $6::date[], $7::time[], $8::time[], $9::uuid[])
              as t(schedule_id, d, st, et, teacher_id)
       on conflict (class_id, session_date, start_time) do nothing`,
      [
        input.orgId,
        input.classId,
        input.userId,
        (runRows[0] as { id: string }).id,
        fill.map((s) => s.schedule_id),
        fill.map((s) => s.session_date),
        fill.map((s) => s.start_time),
        fill.map((s) => s.end_time),
        fill.map((s) => s.teacher_id),
      ],
    );
    await db.query(
      `update public.classes set sessions_through = greatest(sessions_through, $3::date)
        where org_id = $1::uuid and id = $2::uuid`,
      [input.orgId, input.classId, through],
    );
  }

  // 預定退班上到結束日之後的（#3405）：跟班一起截到結束日，預定關掉 —— 不然那天一過排程又退一次、
  // 通知財務再算一次錢；這筆錢在班級頁的結束後名單算（#3404）。上到結束日以前的不在 ending，照舊排程。
  // ponytail: 快照的 effective_to 是預定那天；重開（#3404）要連預定一起還原時，從快照的 effective_to 重開一列
  await db.query(
    `with ${BASE}
     update public.enrollment_withdrawal_plans w set ended_at = now()
      where w.org_id = $1::uuid and w.ended_at is null and w.enrollment_id in (select id from ending)`,
    params(resolved),
  );

  // 餐要在報名改掉之前取消：這幾段靠 ending 找學生。記是哪一批取消的（訂回時清掉）。
  // 沒有要取消的就不送這句（條件最重；批次停用逐班跑，省得每班都算一次）
  const cancelMealIds = [...(input.cancelMealIds ?? [])];
  const { rows: meals } =
    preview.meals.length + cancelMealIds.length === 0
      ? { rows: [] }
      : await db.query(
          `with ${BASE}
           update public.meal_records m set ordered = false, cancelled_batch_id = $9::uuid
            where m.org_id = $1::uuid and (m.id in (select id from auto_meals)
                   or m.id = any($10::uuid[]) and m.id in (select id from today_meals
                                                          union all select id from elsewhere_meals
                                                          union all select id from trial_meals))
              -- 等鎖期間剛開進帳單的不動（R5）：列鎖之後只重查這幾個直接條件
              and m.invoice_item_id is null and m.ordered
           returning m.student_id::text as student_id, m.meal_date::text as meal_date,
                     m.id in (select id from trial_meals) as trial`,
          [...params(resolved), input.batchId, cancelMealIds],
        );

  const { rows: cancelled } = await db.query(
    `with ${BASE}, cancelled as (
       update public.sessions s set status = 'cancelled'
        where s.org_id = $1::uuid and s.id in (select id from target_sessions)
       returning s.id
     )
     insert into public.schedule_changes
       (org_id, session_id, operation_source, batch_id, change_type, reason, created_by_name)
     select $1::uuid, cancelled.id, 'batch', $9::uuid, 'cancellation'::public.schedule_change_type,
            $10::text, $11::text
       from cancelled
     returning session_id`,
    [...params(resolved), input.batchId, input.reason, input.actorName],
  );

  await closeEnrollments(db, {
    orgId: input.orgId,
    ids,
    endDate: resolved.endDate,
    today: input.today,
    reason: input.reason,
    userId: input.userId,
  });

  await db.query(
    `update public.classes
        set end_date = $3::date, updated_by = $4::text,
            is_active = case when $5::boolean then false else is_active end
      where org_id = $1::uuid and id = $2::uuid`,
    [input.orgId, input.classId, resolved.endDate, input.userId, input.deactivate],
  );

  const taken = meals as Array<{ student_id: string; meal_date: string; trial: boolean }>;
  return {
    preview,
    runId,
    sessionIds: (cancelled as Array<{ session_id: string }>).map((r) => r.session_id),
    trialMealsCancelled: taken.filter((r) => r.trial).length,
    cancelledMeals: taken
      .filter((r) => !r.trial)
      .sort((a, b) => a.meal_date.localeCompare(b.meal_date))
      .reduce(
        (m, r) => m.set(r.student_id, [...(m.get(r.student_id) ?? []), r.meal_date]),
        new Map<string, string[]>(),
      ),
  };
}

export interface ClassEndDone {
  readonly classId: string;
  readonly preview: ClassEndPreview;
  /** 這次收班（`class_end_runs.id`）：通知財務的去重鍵 */
  readonly runId: string;
  readonly sessionIds: readonly string[];
  /** 這班取消的餐：學生 id → 日期（通知家長用） */
  readonly cancelledMeals: ReadonlyMap<string, readonly string[]>;
  /** 取消了幾份來試聽的人的便當：他們不會收到通知，只記稽核（#3765） */
  readonly trialMealsCancelled: number;
}

export type BatchClassEndResult =
  | { readonly status: 'done'; readonly classes: readonly ClassEndDone[] }
  | { readonly status: 'not-found' | 'forbidden' | 'busy' };

/** 預覽跑完要丟掉的那一份：靠丟例外讓 `withTx` ROLLBACK */
class PreviewRollback extends Error {
  constructor(readonly result: unknown) {
    super('class end preview');
  }
}

/** 55P03 鎖等逾時、40P01 死結：有人正在處理同一批，請他再按一次 */
const isLockBusy = (err: unknown): boolean =>
  ['55P03', '40P01'].includes(String((err as { code?: unknown } | null)?.code));

type BatchContext = Omit<ClassEndInput, 'classId' | 'endDate' | 'deactivate' | 'batch'> & {
  readonly userId: string;
  readonly batchId: string;
  readonly actorName: string | null;
  /** 行政勾了要取消的餐（今天的、別校還有課的）：每班都帶同一份，輪到處理那份的那班才取消 */
  readonly cancelMealIds?: readonly string[];
};

/**
 * 結束好幾班的那個交易（#3454、#3463）。**預覽（`preview`）＝同一段跑完再 ROLLBACK**：數字就是按下去的結果，
 * 不另寫一份條件。鎖等不到就回 busy，不排在正在執行的人後面。通知與稽核在路由、只有真的執行才發。
 */
export async function runClassEnds<R extends { readonly status: string }>(
  pool: Pool,
  preview: boolean,
  fn: (db: Queryable) => Promise<R>,
): Promise<R | { readonly status: 'busy' }> {
  try {
    return await withTx(pool, async (db) => {
      if (preview) await db.query("set local lock_timeout = '2s'");
      const result = await fn(db);
      if (preview) throw new PreviewRollback(result);
      return result;
    });
  } catch (err) {
    if (err instanceof PreviewRollback) return err.result as R;
    if (isLockBusy(err)) return { status: 'busy' };
    throw err;
  }
}

/**
 * 逐班跑 `applyClassEnd`（呼叫端已經照 id 順序鎖好班）。不能一次算完：學生同時上這次的兩班時，餐等到他的最後一班
 * 才處理（`later`），那時「那天沒有別的課」才成立；要不要問行政也用那時的狀態，不隨班的順序變（#3468）。
 * **結束日晚的先做**（#3463）：最後處理那份餐的是最早結束的班，兩班結束日之間的餐才收得到。
 */
export async function endEach(
  db: Queryable,
  ctx: BatchContext,
  items: readonly (ClassEndItem & { readonly reason: string })[],
): Promise<ClassEndDone[]> {
  const order = [...items].sort((a, b) => b.endDate.localeCompare(a.endDate));
  const classes: ClassEndDone[] = [];
  for (const [i, item] of order.entries()) {
    const done = await applyClassEnd(db, {
      ...ctx,
      ...item,
      batch: order.map((x, j) => ({ ...x, later: j > i })),
      batchEnded: classes.flatMap((x) => x.preview.ending.map((e) => e.enrollmentId)),
    });
    // 班剛剛鎖住、日期也比過了；真的發生要丟例外整批退回，不能 return（會 COMMIT 前面幾班）
    if (typeof done === 'string') throw new Error(`class ${item.classId}: ${done}`);
    classes.push({ classId: item.classId, ...done });
  }
  return classes;
}

/**
 * 一次停用好幾班（#3454）：一個交易，一班失敗整批不動。範圍在交易裡比（同 `class-batch-active.ts`）：
 * 有一班不在本機構整批 not-found，不在分校範圍整批 forbidden。
 */
export async function endClasses(
  pool: Pool,
  input: BatchContext & {
    readonly classIds: readonly string[];
    readonly campusScope: readonly string[] | null;
  },
  { preview }: { readonly preview: boolean },
): Promise<BatchClassEndResult> {
  const { classIds, campusScope: scope, ...ctx } = input;
  const ids = [...new Set(classIds)];
  return runClassEnds<BatchClassEndResult>(pool, preview, async (db) => {
    const { rows } = await db.query(
      `select id, campus_id from public.classes
        where org_id = $1::uuid and id = any($2::uuid[]) order by id for update`,
      [input.orgId, ids],
    );
    const found = rows as Array<{ id: string; campus_id: string | null }>;
    if (found.length !== ids.length) return { status: 'not-found' };
    if (scope && found.some((r) => !r.campus_id || !scope.includes(r.campus_id))) {
      return { status: 'forbidden' };
    }
    const classes = await endEach(
      db,
      ctx,
      found.map((r) => ({
        classId: r.id,
        endDate: input.today,
        deactivate: true,
        reason: '班級停用',
      })),
    );
    return { status: 'done', classes };
  });
}

/**
 * 堂數制還有剩堂的列進已繳之後的錢（計畫席 12-26 裁 B）：「還剩 N 堂」，沒有金額。
 * 剩餘不受這次取消的課影響；停權改退班的，停權那段照樣不扣（#3402），所以做完再算跟預覽相同。
 */
export async function withPackRemaining(
  db: Queryable,
  input: Pick<ClassEndInput, 'orgId' | 'classId' | 'today'>,
  preview: ClassEndPreview,
): Promise<ClassEndPreview> {
  if (preview.ending.length === 0) return preview;
  const left = await packsLeft(db, {
    orgId: input.orgId,
    enrollmentIds: preview.ending.map((p) => p.enrollmentId),
    today: input.today,
  });
  const extra = preview.ending.flatMap((p) => {
    const n = left.get(p.enrollmentId);
    return n === undefined || n <= 0
      ? []
      : [
          {
            enrollmentId: p.enrollmentId,
            campusId: preview.campusId,
            name: p.name,
            label: `還剩 ${n} 堂`,
            paid: null,
          },
        ];
  });
  if (extra.length === 0) return preview;
  return {
    ...preview,
    paidAfter: [...preview.paidAfter, ...extra].sort((a, b) =>
      a.name.localeCompare(b.name, 'zh-Hant'),
    ),
  };
}
