import type { Pool, PoolClient } from 'pg';

import { resolveCampusScope } from './campus-scope';
import { hasPermission } from './permissions';
import { withTx } from './pg-tx';
import { closeRequestsOnEnd } from './record-payment';
import { RECIPIENTS_SQL, type Recipient } from './staff-digests';
import {
  cancelMeals,
  lockForWithdrawal,
  planSettlement,
  readEnrollment,
  SNAPSHOT_CLOSED_PLAN,
  SNAPSHOT_ORIGINAL_END,
  type SettlementError,
} from './withdraw-settlement';

/**
 * 預定退班（R23 延伸，#3405）：最後上課日選未來，先只定日子，錢等那天過了再用同一個退班視窗算。
 *
 * 預定期間 `enrollments.effective_to` 就寫成那天，所以名單、請假、機台、開帳都不用另外認得「預定」；
 * 原本的結束日留在 `enrollment_withdrawal_plans.prior_effective_to`，取消時還原。
 * 班先收班（結束日收短）、預定才到期的：到期退班時改寫成收班前原本的結束日（從收班快照搬來，快照同時刪掉）。
 * 那時預定已經不能取消，這欄只剩算帳用：帳單的分母照開立當時算（#3459，計畫席 12-26）。
 */

interface PlanKey {
  readonly orgId: string;
  readonly enrollmentId: string;
}

export interface ScheduleInput extends PlanKey {
  readonly userId: string;
  readonly today: string;
  readonly now: string;
  readonly lastDay: string;
  readonly reason: string;
  readonly cancelMeals: readonly string[];
}

type ScheduleError = SettlementError | 'stale' | 'not-future' | 'no-plan';
export type ScheduleResult =
  | {
      readonly ok: true;
      readonly mealsCancelled: number;
      /** 舊的預定期間開過只算到那天的學費，新的日期更晚：差的那段要另外補收 */
      readonly shortBilledTo: string | null;
    }
  | { readonly ok: false; readonly reason: ScheduleError };

/** 預定，或改預定的日期 */
export async function scheduleWithdrawal(
  pool: Pool,
  input: ScheduleInput,
): Promise<ScheduleResult> {
  return withTx(pool, async (db) => {
    await lockForWithdrawal(db, input);
    if (input.lastDay <= input.today) return { ok: false, reason: 'not-future' };
    const result = await planSettlement(db, input);
    if (!result.ok) return result;
    // 已經開進帳單的餐先不動：帳單等那天過了、算帳時一起處理
    const mealDates = new Set(
      result.plan.meals.filter((m) => m.invoiceId === null).map((m) => m.date),
    );
    if (!input.cancelMeals.every((d) => mealDates.has(d))) return { ok: false, reason: 'stale' };

    const enrollment = (await readEnrollment(db, input.orgId, input.enrollmentId))!;
    const shortBilledTo = await endOpenPlan(db, input, input.lastDay);
    await db.query(
      `insert into public.enrollment_withdrawal_plans
         (org_id, enrollment_id, last_day, reason, prior_effective_to, created_by)
       values ($1, $2, $3::date, $4, $5::date, $6)`,
      [
        input.orgId,
        input.enrollmentId,
        input.lastDay,
        input.reason,
        enrollment.effective_to,
        input.userId,
      ],
    );
    await setEnd(db, input, input.lastDay);
    const mealsCancelled = await cancelMeals(db, input, enrollment.student_id);
    return { ok: true, mealsCancelled, shortBilledTo };
  });
}

/** 取消預定：結束日還原。取消掉的餐不訂回來 */
export async function cancelScheduledWithdrawal(
  pool: Pool,
  input: PlanKey & { readonly today: string },
): Promise<ScheduleResult> {
  return withTx(pool, async (db) => {
    await lockForWithdrawal(db, { ...input, cancelMeals: [] });
    const enrollment = await readEnrollment(db, input.orgId, input.enrollmentId);
    if (!enrollment) return { ok: false, reason: 'not-found' };
    if (!enrollment.plan_last_day) return { ok: false, reason: 'no-plan' };
    // 那天過了就是已經離開，要回來走重新報名
    if (
      ['withdrawal', 'void'].includes(enrollment.status) ||
      enrollment.plan_last_day < input.today
    ) {
      return { ok: false, reason: 'closed' };
    }
    const shortBilledTo = await endOpenPlan(db, input, null);
    await setEnd(db, input, enrollment.effective_to);
    return { ok: true, mealsCancelled: 0, shortBilledTo };
  });
}

const setEnd = (db: PoolClient, { orgId, enrollmentId }: PlanKey, day: string | null) =>
  db.query(
    'update public.enrollments set effective_to = $3::date where org_id = $1::uuid and id = $2::uuid',
    [orgId, enrollmentId, day],
  );

/**
 * 結束進行中的預定。回傳預定期間開過、只算到哪天的學費：新的結束日 `until`（null＝沒有）比那天晚就是少開了。
 * 看整段預定歷史，不只最後一次 —— 日期往前改再取消，更早那次少開的一樣要補。
 */
async function endOpenPlan(
  db: PoolClient,
  { orgId, enrollmentId }: PlanKey,
  until: string | null,
): Promise<string | null> {
  await db.query(
    `update public.enrollment_withdrawal_plans set ended_at = now()
      where org_id = $1::uuid and enrollment_id = $2::uuid and ended_at is null`,
    [orgId, enrollmentId],
  );
  const { rows } = await db.query<{ billed_to: string | null }>(
    `select min(w.last_day)::text as billed_to
       from public.enrollment_withdrawal_plans w
       join public.invoice_items ii on ii.enrollment_id = w.enrollment_id and ii.type = 'tuition'
       join public.invoices i on i.id = ii.invoice_id and i.voided_at is null
        and i.created_at >= w.created_at and i.created_at < w.ended_at
       left join public.billing_periods bp on bp.id = ii.billing_period_id
      where w.org_id = $1::uuid and w.enrollment_id = $2::uuid
        and coalesce(bp.end_date, (ii.period_month + interval '1 month - 1 day')::date) > w.last_day
        and ($3::date is null or $3::date > w.last_day)`,
    [orgId, enrollmentId, until],
  );
  return rows[0]?.billed_to ?? null;
}

const monthDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

/**
 * 預定的那天過了：轉成退班，通知這個分校有財務管理權限的人來算錢。由通知排程（`runPush`）每輪呼叫，
 * 沒有到期的只多一句。同一筆預定只通知一次（鍵帶預定的 id）。
 */
export async function runDueWithdrawals(
  db: PoolClient,
  today: string,
  orgs: string[] | null,
): Promise<number> {
  const { rows: due } = await db.query<{
    plan_id: string;
    enrollment_id: string;
    reason: string;
    org_id: string;
    campus_id: string;
    student_id: string;
    student_name: string;
    class_name: string;
    last_day: string;
  }>(
    `with due as (update public.enrollments e
        set status = 'withdrawal', status_changed_at = $1::date, status_reason = w.reason
       from public.enrollment_withdrawal_plans w, public.classes c, public.students s
      where w.enrollment_id = e.id and w.ended_at is null and w.last_day < $1::date
        and e.status not in ('withdrawal', 'void')
        -- 等鎖的時候剛改了日期或取消：重看報名這一列就知道，不照舊的預定退
        and e.effective_to < $1::date
        and c.id = e.class_id and s.id = e.student_id
        and ($2::uuid[] is null or e.org_id = any($2))
      returning w.id as plan_id, e.id as enrollment_id, w.reason, e.org_id, c.campus_id, e.student_id,
                s.name as student_name, c.name as class_name, w.last_day::text as last_day),
     original as (select x.enrollment_id, ${SNAPSHOT_ORIGINAL_END} as day
                    from public.enrollment_end_snapshots x
                    join due on due.enrollment_id = x.enrollment_id and due.org_id = x.org_id
                    ${SNAPSHOT_CLOSED_PLAN}),
     -- 收班前原本的結束日搬到這筆預定上，算帳時的分母要用（檔頭）
     kept as (update public.enrollment_withdrawal_plans w set prior_effective_to = o.day
                from due join original o on o.enrollment_id = due.enrollment_id
               where w.id = due.plan_id),
     -- 自己退班的不算跟班一起結束，收班快照跟著刪（同 settleInTx，#3459）
     dropped as (delete from public.enrollment_end_snapshots x using due
                  where x.org_id = due.org_id and x.enrollment_id = due.enrollment_id)
     select plan_id, enrollment_id, reason, org_id, campus_id, student_id, student_name, class_name, last_day
       from due`,
    [today, orgs],
  );
  if (due.length === 0) return 0;
  // 到期才取消等繳費的申請，預定當下不動（討論席 12-27，#3477）
  for (const d of due) {
    await closeRequestsOnEnd(db, {
      orgId: d.org_id,
      enrollmentIds: [d.enrollment_id],
      userId: null,
      note: d.reason,
    });
  }

  const { rows: staff } = await db.query<Recipient>(RECIPIENTS_SQL, [
    [...new Set(due.map((d) => d.org_id))],
  ]);
  const notices = staff
    .filter((s) => hasPermission(s.permissions, 'manage_finance'))
    .flatMap((s) => {
      const scope = resolveCampusScope({
        roles: s.roles,
        permissions: s.permissions,
        assignedCampusIds: s.campus_ids,
      });
      return due
        .filter((d) => d.org_id === s.org_id && (scope === null || scope.includes(d.campus_id)))
        .map((d) => ({
          org: s.org_id,
          user: s.user_id,
          key: `withdrawal_due:${d.plan_id}`,
          payload: {
            title: '退班還沒算帳',
            body: `${d.student_name}・${d.class_name}上到 ${monthDay(d.last_day)}，已經自動退班，帳還沒算`,
            url: `/admin/students/${d.student_id}`,
          },
        }));
    });
  if (notices.length === 0) return 0;
  const { rowCount } = await db.query(
    `insert into public.notifications (org_id, user_id, role, kind, dedupe_key, payload, push_status, push_error)
     select x.org_id, x.user_id, 'admin', 'withdrawal_due', x.dedupe_key, x.payload,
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
