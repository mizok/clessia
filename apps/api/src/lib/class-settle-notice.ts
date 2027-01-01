import type { Pool } from 'pg';

import { resolveCampusScope } from './campus-scope';
import { classSettleList, closesOnSql } from './class-settle';
import { hasPermission } from './permissions';
import { RECIPIENTS_SQL, type Recipient } from './staff-digests';

/**
 * 這次收班的那則：收班當下與隔天共用，一次收班每人最多一則。帶收班 id，重開後同一天再收會再發。
 * 結束後還有補課的，上完那則多帶最後一堂的日期：收班當下收過的人也要再知道一次（#3471）
 */
export const classEndedKey = (runId: string, lastMakeup: string | null = null) =>
  `class_ended:${runId}${lastMakeup ? `:${lastMakeup}` : ''}`;
/** 這堂（別名 `s`）勾了哪位跟著班結束、還沒處理的人 */
const waitingFor = (s: string) => `exists (
  select 1 from public.enrollments le join public.enrollment_end_snapshots lx on lx.enrollment_id = le.id
   where le.class_id = r.class_id and le.student_id = any(${s}.attendee_ids)
     and lx.settled_at is null and le.effective_to < ${s}.session_date)`;

export const classSettleUrl = (classId: string) => `/admin/payments/class-end?classId=${classId}`;

/** 班恢復之後照常在上：只等有勾到還沒處理的人的課 */
const CLOSES_ON = closesOnSql(
  'r.class_id',
  'r.end_date',
  `r.reopened_at is null or ${waitingFor('cs')}`,
);

/** 排程停擺幾天也補得到；再久就不補，收費頁的待辦還在 */
const NOTICE_DAYS = 7;
const monthDay = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/**
 * 班結束（有補課的等最後一堂上完）的隔天，名單上有人要決定或有餐要退，通知有財務管理的人（#3404）。收班當下已經收到的人不再收。
 * 只差繳費的不算：欠費本來就會催。收件人照班與帳單的分校，每個人只算看得到的那幾位。
 *
 * ponytail: 7 天內名單一直沒人的班每輪都會重查一次（先篩過快照，通常只多幾句）；班多到吃緊再記「查過了」
 */
export async function enqueueClassSettleNotices(
  pool: Pool,
  today: string,
  orgs: string[] | null,
): Promise<number> {
  const { rows: runs } = await pool.query<{
    id: string;
    org_id: string;
    class_id: string;
    class_name: string;
    end_date: string;
    last_makeup: string | null;
  }>(
    // 先取每班最近一次收班再比日期：同一班收兩次時快照只記最初那次，所以有沒有人沒處理要看整個班
    `select r.id, r.org_id, r.class_id, c.name as class_name, r.end_date::text as end_date,
            mk.last_makeup::text as last_makeup
       from (select distinct on (class_id) id, org_id, class_id, end_date, reopened_at
               from public.class_end_runs
              where $2::uuid[] is null or org_id = any($2)
              order by class_id, created_at desc, id desc) r
       join public.classes c on c.id = r.class_id
       -- 7 天從最晚那堂算，停掉的也算：補課前一天才停，結束日早就過了 7 天，不算就永遠不發
       cross join lateral (select max(s.session_date) as last_makeup from public.sessions s
                            where s.class_id = r.class_id and s.attendee_ids is not null
                              and s.session_date > r.end_date
                              and (r.reopened_at is null or ${waitingFor('s')})) mk
      where ${CLOSES_ON} < $1::date
        and greatest(r.end_date, mk.last_makeup) >= $1::date - ${NOTICE_DAYS}
        and exists (select 1 from public.enrollment_end_snapshots x
                      join public.enrollments e on e.id = x.enrollment_id
                     where e.class_id = r.class_id and x.settled_at is null and x.status <> 'withdrawal')
        -- 隔天那則發過了；收班當下發的不算，沒收到的人要補
        and not exists (select 1 from public.notifications n
                         where n.org_id = r.org_id and n.dedupe_key = 'class_ended:' || r.id || coalesce(':' || mk.last_makeup, '')
                           and (n.created_at at time zone 'Asia/Taipei')::date > r.end_date)`,
    [today, orgs],
  );
  if (runs.length === 0) return 0;
  const { rows: staff } = await pool.query<Recipient>(RECIPIENTS_SQL, [
    [...new Set(runs.map((r) => r.org_id))],
  ]);
  const finance = staff
    .filter((s) => hasPermission(s.permissions, 'manage_finance'))
    .map((s) => ({
      ...s,
      scope: resolveCampusScope({
        roles: s.roles,
        permissions: s.permissions,
        assignedCampusIds: s.campus_ids,
      }),
    }));

  const notices: Array<{ org: string; user: string; key: string; payload: object }> = [];
  for (const run of runs) {
    const people = finance.filter((s) => s.org_id === run.org_id);
    if (people.length === 0) continue;
    const rows = (
      await classSettleList(pool, {
        orgId: run.org_id,
        campusIds: null,
        classId: run.class_id,
        today,
      })
    ).filter((r) => r.needsDecision || r.meals.length > 0);
    for (const { user_id: user, scope } of people) {
      const mine = rows.filter(
        (r) => scope === null || r.campusIds.some((id) => scope.includes(id)),
      );
      if (mine.length === 0) continue;
      notices.push({
        org: run.org_id,
        user,
        key: classEndedKey(run.id, run.last_makeup),
        payload: {
          title: `${run.class_name} ${monthDay(run.end_date)} 結束，還有 ${mine.length} 位的錢要處理`,
          body: `${mine.map((r) => r.studentName).join('、')}：有沒上到的課、剩的堂數、沒繳的帳單或之後的餐，請到名單決定。`,
          url: classSettleUrl(run.class_id),
        },
      });
    }
  }
  if (notices.length === 0) return 0;
  const { rowCount } = await pool.query(
    `insert into public.notifications (org_id, user_id, role, kind, dedupe_key, payload, push_status, push_error)
     select x.org_id, x.user_id, 'admin', 'class_ended', x.dedupe_key, x.payload,
            'skipped', 'ROLE_PUSH_DISABLED'
       from unnest($1::uuid[], $2::text[], $3::text[], $4::jsonb[]) as x(org_id, user_id, dedupe_key, payload)
     on conflict (user_id, dedupe_key) do nothing`,
    [
      notices.map((n) => n.org),
      notices.map((n) => n.user),
      notices.map((n) => n.key),
      notices.map((n) => JSON.stringify(n.payload)),
    ],
  );
  return rowCount ?? 0;
}
