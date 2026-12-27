import type { Pool, PoolClient } from 'pg';

import { closeEnrollments, snapshotEnrollments } from './class-end';
import { withTx } from './pg-tx';

/**
 * 正常上到結束日的班，隔天學生自動算結束（R29，#3476）。由通知排程（`runPush`）每輪呼叫，沒有到期的只多一句。
 *
 * - 班的結束日過了：在籍、停權改退班；待繳費狀態不變、只收結束日。都留收班快照，之後開帳、重開（#3469）、
 *   結束後名單（#3404）找得到人。自己的結束日比班早的也在這時一起改，日期留他自己的（反方席 12-27）
 * - 重開時沒勾回來的（班延後了、他留在收班寫的那天、快照還在）：那天過了就改退班，快照只更新狀態。
 *   只看快照在不在，不比日期（反方席 12-27）：勾回來（#3469）或行政改他的結束日時，快照同一個交易刪掉
 * - 班還在上、只有他自己到期、沒有快照的不碰：替他寫收班紀錄會讓全班被當成收過班（另開單）
 * - 預定退班的不碰，走 `runDueWithdrawals`
 *
 * 跟提前結束（`applyClassEnd`）不同：不取消課與餐、不通知家長 —— 本來就排到這天。
 */
const DUE_SQL = `e.class_id = c.id
   and not exists (select 1 from public.enrollment_withdrawal_plans w
                    where w.enrollment_id = e.id and w.ended_at is null)
   and ((c.end_date < $1::date
         and (e.status in ('active', 'suspended') or (e.status = 'pending_payment' and x.id is null)))
        or (x.id is not null and e.effective_to < $1::date and e.status in ('active', 'suspended')))`;

const REASON = '班級結束';

/** 回傳處理了幾班。一班一筆交易：不會同時鎖很多班，一班失敗只記 log、下一輪再試 */
export async function endFinishedClasses(
  pool: Pool,
  today: string,
  orgs: string[] | null,
): Promise<number> {
  const { rows } = await pool.query<{ org_id: string; class_id: string }>(
    `select distinct c.org_id, c.id as class_id
       from public.classes c
       join public.enrollments e on e.org_id = c.org_id
       left join public.enrollment_end_snapshots x on x.enrollment_id = e.id
      where ${DUE_SQL} and ($2::uuid[] is null or c.org_id = any($2))
      order by c.org_id, c.id`,
    [today, orgs],
  );
  let done = 0;
  for (const r of rows) {
    try {
      if (await withTx(pool, (db) => endClass(db, r.org_id, r.class_id, today))) done += 1;
    } catch (err) {
      console.error(
        `[class-auto-end] 班級 ${r.class_id} 到期自動結束失敗（別班照常）:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return done;
}

async function endClass(
  db: PoolClient,
  orgId: string,
  classId: string,
  today: string,
): Promise<boolean> {
  // 先班再報名（順序同 `applyClassEnd` 與重開 #3469）；鎖到之後重查，等鎖時被改掉的不照舊的做
  const { rows: cls } = await db.query<{ end_date: string | null }>(
    `select end_date::text as end_date from public.classes
      where org_id = $1::uuid and id = $2::uuid for update`,
    [orgId, classId],
  );
  if (!cls[0]) return false;
  await db.query(
    'select id from public.enrollments where org_id = $1::uuid and class_id = $2::uuid for update',
    [orgId, classId],
  );
  const { rows: due } = await db.query<{ id: string; run_id: string | null }>(
    `select e.id, x.run_id
       from public.classes c
       join public.enrollments e on e.org_id = c.org_id
       left join public.enrollment_end_snapshots x on x.enrollment_id = e.id
      where ${DUE_SQL} and c.org_id = $2::uuid and c.id = $3::uuid`,
    [today, orgId, classId],
  );
  if (due.length === 0) return false;

  const ids = due.map((d) => d.id);
  // 快照已經有的只更新狀態，哪次收班照舊；要新寫的才需要這班的收班紀錄
  const runId = due.every((d) => d.run_id)
    ? due[0]!.run_id!
    : await naturalRun(db, orgId, classId, cls[0].end_date!);
  await snapshotEnrollments(db, orgId, runId, ids);
  await closeEnrollments(db, {
    orgId,
    ids,
    endDate: cls[0].end_date,
    today,
    reason: REASON,
    userId: null,
  });
  return true;
}

/** 這班結束在這天的收班紀錄：還沒重開的沿用，沒有就補一列（沒有批次；原本的結束日＝結束日，代表不是提早收） */
async function naturalRun(
  db: PoolClient,
  orgId: string,
  classId: string,
  endDate: string,
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `with latest as (
       select id, end_date, reopened_at from public.class_end_runs
        where org_id = $1::uuid and class_id = $2::uuid order by created_at desc, id desc limit 1
     ), added as (
       insert into public.class_end_runs (org_id, class_id, class_end_date_before, end_date)
       select $1::uuid, $2::uuid, $3::date, $3::date
        where not exists (select 1 from latest where end_date = $3::date and reopened_at is null)
       returning id
     )
     select id from added
     union all
     select id from latest where end_date = $3::date and reopened_at is null`,
    [orgId, classId, endDate],
  );
  return rows[0]!.id;
}
