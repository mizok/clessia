/**
 * 班從哪天上到哪天：按天折算的頭尾（#3501，#3476 定案）。
 *
 * `originalEnd`（分母的尾端）＝現在的結束日，跟「真的有取消課的收班」之前的結束日，取最晚的；有一個沒設就是沒有尾端。
 * 沒取消課的（原本沒設、補填結束日）本來就排到那天，不算收班。跟按堂同一個道理：收班取消的堂留在分母。
 * `closed`＝收掉又重開、中間停的那段（收班隔天～重開前一天），不收（擁有者 12-26）。`planned`＝那段裡沒有一次收班取消過課，
 * 本來就排到那天：結束日所在的那一期照原價（計畫席 12-27），怎麼算見 `prorateByDays`。
 *
 * `opensOn`＝開課日（#3529）：班開始日與最早一堂沒取消的課取晚的，一堂都還沒產生的看固定課表：
 * 班開始日與時段生效日取晚的那天起，第一次輪到那個星期幾（#3531）；已經結束的時段、算出來晚於時段或班結束日的不算。
 * **有人來上過課，開課日就不晚於最早那次出席**：開始日改錯時，那期的帳照開、
 * 提醒照來（反方席 12-27）。存班級時已經擋（`firstAttended`），這是後盾。`start` 也一樣，不然按天會折成 0 天。
 * 哪些堂算、算哪一天，同 `periodSessions`：調過的照原本那天、停課已補的算、純加課與補課不算。
 */
import type { Queryable } from './identity-sql';
import { CLASS_END_RUN_ID_SQL } from './period-sessions';
import type { ClassDays } from './proration';

export async function classDays(
  db: Queryable,
  input: { readonly orgId: string; readonly classIds: readonly string[] },
): Promise<Map<string, ClassDays & { readonly firstAttended: FirstAttended | null }>> {
  if (input.classIds.length === 0) return new Map();
  const { rows } = await db.query(
    `select c.id, (case when c.start_date is not null then least(c.start_date, lessons.first_attended) end)::text as start, c.end_date::text as end,
            (case when c.end_date is null or runs.open then null
                  else greatest(c.end_date, runs.latest) end)::text as original_end,
            coalesce(gaps.closed, '[]'::json) as closed,
            -- greatest／least 都跳過 null
            least(greatest(c.start_date, coalesce(lessons.first,
              (select min(f.day) from public.schedules slot
                cross join lateral (select greatest(c.start_date, slot.effective_from) as since) x
                cross join lateral (
                  select x.since + (slot.weekday - extract(isodow from x.since)::int + 7) % 7 as day) f
                where slot.class_id = c.id
                  and (slot.effective_to is null
                       or slot.effective_to >= greatest(f.day, (now() at time zone 'Asia/Taipei')::date))
                  and (c.end_date is null or f.day <= c.end_date)))), lessons.first_attended)::text as opens_on,
            lessons.first_attended::text as first_attended,
            lessons.first_held::text as first_held
       from public.classes c
       cross join lateral (
         select min(x.day) as first, min(x.day) filter (where x.attended) as first_attended,
                (array_agg(x.held order by x.day) filter (where x.attended))[1] as first_held
           from (select coalesce(
                          (select sc.original_session_date from public.schedule_changes sc
                            where sc.session_id = s.id and sc.change_type = 'reschedule'
                              and sc.original_session_date is not null
                            order by sc.created_at, sc.id limit 1), s.session_date) as day,
                        a.held is not null as attended, a.held
                   from public.sessions s
                   left join public.sessions m on m.makeup_for_session_id = s.id and m.status <> 'cancelled'
                   cross join lateral (
                     select min(case ar.event_id when s.event_id then s.session_date else m.session_date end) as held
                       from public.attendance_records ar
                      where ar.org_id = c.org_id and ar.status = 'present'
                        and ar.event_id in (s.event_id, m.event_id)) a
                  where s.class_id = c.id and s.makeup_for_session_id is null
                    and (s.status <> 'cancelled' or m.id is not null)
                    and not exists (select 1 from public.schedule_changes sc
                                     where sc.session_id = s.id and sc.change_type = 'creation')) x) lessons
       cross join lateral (
         -- 收兩次再重開的會重疊，先合併才不會扣兩次
         select coalesce(bool_or(x.before is null) filter (where x.cut), false) as open,
                max(x.before) filter (where x.cut) as latest,
                coalesce(range_agg(x.gap) filter (where x.cut), '{}') as cut_gaps,
                range_agg(x.gap) as all_gaps
           from (select r.class_end_date_before as before,
                        r.id in (select ${CLASS_END_RUN_ID_SQL} from public.sessions s
                                  where s.class_id = c.id and s.status = 'cancelled') as cut,
                        case when d.reopened > r.end_date
                             then daterange(r.end_date + 1, d.reopened) end as gap
                   from public.class_end_runs r
                   cross join lateral (
                     select (r.reopened_at at time zone 'Asia/Taipei')::date as reopened) d
                  where r.org_id = c.org_id and r.class_id = c.id) x) runs
       cross join lateral (
         select json_agg(json_build_object('start', lower(g.r), 'end', upper(g.r) - 1,
                                           'planned', not g.r && runs.cut_gaps)) as closed
           from (select unnest(runs.all_gaps) as r) g) gaps
      where c.org_id = $1::uuid and c.id = any($2::uuid[])`,
    [input.orgId, [...input.classIds]],
  );
  return new Map(
    (
      rows as Array<{
        id: string;
        start: string | null;
        end: string | null;
        original_end: string | null;
        closed: ClassDays['closed'];
        opens_on: string | null;
        first_attended: string | null;
        first_held: string | null;
      }>
    ).map((r) => [
      r.id,
      {
        start: r.start,
        end: r.end,
        originalEnd: r.original_end,
        closed: r.closed,
        opensOn: r.opens_on,
        firstAttended: r.first_attended
          ? { day: r.first_attended, heldOn: r.first_held ?? r.first_attended }
          : null,
      },
    ]),
  );
}

/** 最早一次有人出席的課：`day` 原本排的那天（算帳看它），`heldOn` 實際上課、點名的那天（調課、補課會不同） */
export interface FirstAttended {
  readonly day: string;
  readonly heldOn: string;
}

/**
 * 恢復或延長過的班，這期一堂都沒排時要等排課、先不開學費的（#3469）。這期有沒有課由呼叫端看。兩種：
 * - 整期都在當時結束日之後：4/30 延到 5/31，5 月等、4 月本來就該收、不等。
 * - 中間真的停過（同上面 `closed` 的判法），而且這期結束前就恢復：3/2 收、3/10 恢復，3 月等；4/10 才恢復的 3 月不等。
 */
export async function classesAwaitingSchedule(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly classIds: readonly string[];
    readonly period: { readonly start: string; readonly end: string };
  },
): Promise<Set<string>> {
  if (input.classIds.length === 0) return new Set();
  const { rows } = await db.query(
    `select distinct r.class_id
       from public.class_end_runs r
      cross join lateral (select (r.reopened_at at time zone 'Asia/Taipei')::date as reopened) d
      where r.org_id = $1::uuid and r.class_id = any($2::uuid[]) and r.reopened_at is not null
        and (r.end_date < $3::date or (d.reopened > r.end_date and d.reopened <= $4::date))`,
    [input.orgId, [...input.classIds], input.period.start, input.period.end],
  );
  return new Set((rows as Array<{ class_id: string }>).map((r) => r.class_id));
}
