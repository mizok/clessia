import { enrolledOnSessionSql, ON_ATTENDEE_LIST_SQL, SUSPENSIONS_SQL } from './session-roster';

/**
 * 那天的餐要不要取消，都看這一份（R23、R48，#3468）：退班、停權、移除報名（`readMeals`）與班級提前結束
 * （`class-end.ts`）共用，停課、調課那天的餐（#3479）也從這裡接，不要各寫一次。
 *
 * 外層要有 `public.meal_records m`；裡面的別名 `e`＝報名、`s`＝課、`cl`＝班。
 */
interface OtherClassInput {
  /** 這筆報名（`e`）在這堂課（`s`）是不是這次要離開的；停課寫 `s.id = any(…)` */
  readonly leaving: string;
  /** 要離開的報名在那天還算不算有課 */
  readonly leavingStillComes: string;
  /** 哪些試聽的課（`s`）算數；班級結束、停課時，那幾堂會一起取消，不能算 */
  readonly trialCounts?: string;
}

/**
 * 那天還有別的課的分校（一欄 `campus_id`，任何一校）。別班還在待繳費、試聽都算有課
 * （錢沒收，但人會來，#3494），後來繳了費也一樣；停權不算、補課沒排他的也不算（#3471）。
 */
function otherClassCampusesSql(p: OtherClassInput): string {
  return `(select cl.campus_id from public.sessions s
      join public.classes cl on cl.id = s.class_id
      join public.enrollments e on e.class_id = s.class_id and e.org_id = s.org_id
     where s.org_id = m.org_id and s.session_date = m.meal_date and s.status <> 'cancelled'
       and e.student_id = m.student_id and ${ON_ATTENDEE_LIST_SQL}
       and case when ${p.leaving} then ${p.leavingStillComes}
           when e.status = 'pending_payment' then e.effective_from <= s.session_date
             and (e.effective_to is null or e.effective_to >= s.session_date)
           else ${enrolledOnSessionSql(SUSPENSIONS_SQL)} end
    union all
    select cl.campus_id from public.sessions s
      join public.classes cl on cl.id = s.class_id
      join public.trial_sessions ts on ts.session_id = s.id
      join public.trial_requests tr on tr.id = ts.trial_request_id
     where s.org_id = m.org_id and s.session_date = m.meal_date and s.status <> 'cancelled'
       and tr.org_id = m.org_id and tr.student_id = m.student_id
       and tr.status in ('scheduled', 'completed') and ${p.trialCounts ?? 'true'})`;
}

/**
 * 有就不動那天的餐。便當記在哪一校，就只由那一校決定（擁有者 2027-01-01，#3764）：
 * 餐不在這次要離開的分校 → 一律不動；在的話，只看那校那天還有沒有課。
 */
export function hasOtherClassSql(
  p: OtherClassInput & {
    /** 要離開的班在哪幾間分校（子查詢，一欄 `campus_id`） */
    readonly leavingCampuses: string;
  },
): string {
  return `(m.campus_id not in (${p.leavingCampuses})
     or exists (select 1 from ${otherClassCampusesSql(p)} oc where oc.campus_id = m.campus_id))`;
}

/** 那天還有別的課的分校名（陣列，空的＝哪裡都沒課）。「別的課」跟 `hasOtherClassSql` 同一組條件 */
export function elsewhereNamesSql(p: OtherClassInput): string {
  return `array(select distinct cp.name from ${otherClassCampusesSql(p)} oc
     join public.campuses cp on cp.id = oc.campus_id order by cp.name)`;
}
