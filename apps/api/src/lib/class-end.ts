import type { SupabaseClient } from '@supabase/supabase-js';
import type { Pool } from 'pg';

import type { Queryable } from './identity-sql';
import { withTx } from './pg-tx';
import { remainingSessions } from './session-pack';
import { packStatusesViaSql } from './session-pack-sql';
import { ENROLLED_STATUS_SQL } from './session-roster';

/**
 * 班級提前結束／停用（R29，#3365，擁有者 12-25；設計計畫席 12-25 同意）。
 *
 * 預覽與執行共用同一組條件（`BASE`），視窗看到的數字就是按下去會動的那些：
 * - **課**：結束日之後、還沒開始的（#3312）；停用＝今天結束，今天還沒開始的也取消。已上完、已取消的不碰
 * - **結束日**：只能提早，不能延後（晚於原結束日 → `later`）；停用＝今天結束，但班早就結束了就留原結束日
 * - **報名**：在籍、待繳費、停權，且生效到結束日之後的；已辦退班、最後一天晚於結束日的也收（狀態不變）。
 *   結束日 ≤ 今天：在籍與停權改退班；待繳費只把 effective_to 收到結束日，留給 R49 名單（#3404）取消報名、作廢帳單。
 *   結束日在未來：只收 effective_to，到那天照 R29 自然結束
 * - **餐**：結束日之後、這位學生**那天沒有別的課**的（R23；不分分校，同 #3429；別班在籍用 `ENROLLED_STATUS_SQL`）。沒開進帳單的取消（ordered=false）；
 *   已開進帳單、已繳的跟學費一起算進 `paidAfter`，不自動退
 * - **已繳之後的錢**：月繳那個月的月底晚於結束日、期繳那一期的最後一天晚於結束日的學費明細，
 *   照 #2962 分攤（淨收 × 這筆 ÷ 整張正項，不超過淨收）；作廢單、淨收 ≤ 0 的不算。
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
  /** 這次算的結束日（停用＝今天，班早就結束了就是原結束日） */
  readonly endDate: string;
  readonly ending: readonly {
    readonly enrollmentId: string;
    readonly name: string;
    /** 改之前的狀態：停權的不通知家長（#3365 R4），通知在改完之後才發 */
    readonly status: string;
    readonly statusChangedAt: string | null;
    readonly billingMode: string;
  }[];
  readonly meals: readonly {
    /** 批次停用合計時認人用（同一位可能跨兩班、同名的是兩位），不回給單班的預覽 */
    readonly studentId: string;
    readonly enrollmentId: string;
    readonly name: string;
    readonly count: number;
  }[];
  readonly paidAfter: readonly {
    readonly enrollmentId: string;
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

/** $1 org、$2 class、$3 結束日、$4 今天、$5 現在、$6 停用 */
const params = (i: ClassEndInput) => [i.orgId, i.classId, i.endDate, i.today, i.now, i.deactivate];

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
  -- R23：那天還有別的課（別班、有效報名、課沒取消）就不動那天的餐。
  -- 只取消今天之後的：結束日在過去時，結束日到今天之間已經吃過的餐照收；當天的也不動（同 R48，計畫席 12-26）
  after_meals as (
    select m.id, m.student_id, m.invoice_item_id, m.unit_price, m.chargeable, m.meal_date
      from public.meal_records m
     where m.org_id = $1::uuid and m.ordered and m.meal_date > greatest($3::date, $4::date)
       and m.student_id in (select student_id from ending)
       -- 不分分校（同 #3429）：訂餐沒有記分校，別校那天有課的話那份餐可能是在那裡吃的
       -- ponytail: #3429 合入後換成 ENROLLED_ON_SESSION_SQL（多看退班當天 last_day_until）
       and not exists (
         select 1
           from public.enrollments e
           join public.sessions s on s.class_id = e.class_id and s.org_id = e.org_id
          where e.org_id = $1::uuid and e.student_id = m.student_id and e.class_id <> $2::uuid
            and ${ENROLLED_STATUS_SQL}
            and e.effective_from <= m.meal_date
            and (e.effective_to is null or e.effective_to >= m.meal_date)
            and s.session_date = m.meal_date and s.status <> 'cancelled')
  ),
  inv as (
    select i.id,
           coalesce((select sum(case p.kind when 'refund' then -p.amount else p.amount end)
                       from public.payment_records p where p.invoice_id = i.id), 0) as net,
           (select sum(ii.amount) from public.invoice_items ii
             where ii.invoice_id = i.id and ii.amount > 0) as charges
      from public.invoices i
     where i.org_id = $1::uuid and i.voided_at is null
  ),
  paid_items as (
    select e.id as enrollment_id, e.name,
           case when ii.period_month is not null
                then extract(month from ii.period_month)::int || ' 月學費'
                else bp.name || '學費' end as label,
           least(round(inv.net * ii.amount / inv.charges), inv.net)::int as paid,
           coalesce(ii.period_month, bp.start_date) as sort_date
      from public.invoice_items ii
      join ending e on e.id = ii.enrollment_id
      join inv on inv.id = ii.invoice_id and inv.net > 0
      left join public.billing_periods bp on bp.id = ii.billing_period_id
     where ii.type = 'tuition' and ii.amount > 0
       and ((ii.period_month is not null
             and (ii.period_month + interval '1 month - 1 day')::date > $3::date)
            or bp.end_date > $3::date)
    union all
    -- 已開進帳單的之後的餐：照單價加總，再以那筆餐費明細的已繳份為上限
    select e.id, e.name, extract(month from min(m.meal_date))::int || ' 月餐費',
           least(sum(case when m.chargeable then m.unit_price else 0 end),
                 round(inv.net * ii.amount / inv.charges), inv.net)::int,
           min(m.meal_date)
      from after_meals m
      join ending e on e.student_id = m.student_id
      join public.invoice_items ii on ii.id = m.invoice_item_id
      join inv on inv.id = ii.invoice_id and inv.net > 0
     group by e.id, e.name, ii.id, ii.amount, inv.net, inv.charges
  )`;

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
            coalesce((select json_agg(json_build_object('enrollmentId', id, 'name', name,
                                                        'status', status,
                                                        'statusChangedAt', status_changed_at,
                                                        'billingMode', billing_mode) order by name)
                        from ending), '[]') as ending,
            coalesce((select json_agg(x order by x->>'name') from (
                        select json_build_object('studentId', e.student_id, 'enrollmentId', min(e.id::text), 'name', e.name,
                                                 'count', count(distinct m.id)) as x
                          from after_meals m join ending e on e.student_id = m.student_id
                         where m.invoice_item_id is null
                         group by e.student_id, e.name) t), '[]') as meals,
            coalesce((select json_agg(json_build_object('enrollmentId', enrollment_id, 'name', name,
                                                        'label', label, 'paid', paid)
                                      order by name, sort_date)
                        from paid_items where paid > 0), '[]') as paid_after`,
    params(input),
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
        paid_after: ClassEndPreview['paidAfter'];
      }
    | undefined;
  if (!row?.cls) return 'not-found';
  return {
    endDate: input.endDate,
    className: row.cls.name,
    courseId: row.cls.course_id,
    campusId: row.cls.campus_id,
    campusName: row.cls.campus_name,
    fromDate: row.cls.end_date,
    sessions: row.sessions,
    ending: row.ending,
    meals: row.meals,
    paidAfter: row.paid_after,
  };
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
  },
): Promise<{ readonly preview: ClassEndPreview; readonly sessionIds: string[] } | ClassEndError> {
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

  // 餐要在報名改掉之前取消：after_meals 靠 ending 找學生。沒有要取消的就不送這句（條件最重；批次停用逐班跑，省得每班都算一次）
  if (preview.meals.length > 0) {
    await db.query(
      `with ${BASE}
       update public.meal_records m set ordered = false
        where m.org_id = $1::uuid and m.id in (select id from after_meals where invoice_item_id is null)
          -- 等鎖期間剛開進帳單的不動（R5）：列鎖之後只重查這幾個直接條件
          and m.invoice_item_id is null and m.ordered`,
      params(resolved),
    );
  }

  const { rows: cancelled } = await db.query(
    `with ${BASE}, cancelled as (
       update public.sessions s set status = 'cancelled'
        where s.org_id = $1::uuid and s.id in (select id from target_sessions)
       returning s.id
     )
     insert into public.schedule_changes
       (org_id, session_id, operation_source, batch_id, change_type, reason, created_by_name)
     select $1::uuid, cancelled.id, 'batch', $7::uuid, 'cancellation'::public.schedule_change_type,
            $8::text, $9::text
       from cancelled
     returning session_id`,
    [...params(resolved), input.batchId, input.reason, input.actorName],
  );

  await db.query(
    `with ${BASE}
     update public.enrollments e
        set effective_to = $3::date,
            status = case when $3::date <= $4::date and e.status in ('active', 'suspended')
                          then 'withdrawal'::public.enrollment_status else e.status end,
            status_changed_at = case when $3::date <= $4::date and e.status in ('active', 'suspended')
                                     then $4::date else e.status_changed_at end,
            status_reason = case when $3::date <= $4::date and e.status in ('active', 'suspended')
                                 then $7::text else e.status_reason end
      where e.org_id = $1::uuid and e.id in (select id from ending)`,
    [...params(resolved), input.reason],
  );

  await db.query(
    `update public.classes
        set end_date = $3::date, updated_by = $4::text,
            is_active = case when $5::boolean then false else is_active end
      where org_id = $1::uuid and id = $2::uuid`,
    [input.orgId, input.classId, resolved.endDate, input.userId, input.deactivate],
  );

  return {
    preview,
    sessionIds: (cancelled as Array<{ session_id: string }>).map((r) => r.session_id),
  };
}

export interface ClassEndDone {
  readonly classId: string;
  readonly preview: ClassEndPreview;
  readonly sessionIds: readonly string[];
}

export type BatchClassEndResult =
  | { readonly status: 'done'; readonly classes: readonly ClassEndDone[] }
  | { readonly status: 'not-found' | 'forbidden' | 'busy' };

/** 預覽跑完要丟掉的那一份：靠丟例外讓 `withTx` ROLLBACK */
class PreviewRollback extends Error {
  constructor(readonly result: BatchClassEndResult) {
    super('class end preview');
  }
}

/** 55P03 鎖等逾時、40P01 死結：有人正在處理同一批，請他再按一次 */
const isLockBusy = (err: unknown): boolean =>
  ['55P03', '40P01'].includes(String((err as { code?: unknown } | null)?.code));

/**
 * 一次停用好幾班（#3454）：一個交易，依 id 順序鎖班、逐班跑 `applyClassEnd`，一班失敗整批不動。
 *
 * - **逐班而不是一次算完**：學生同時上這次要停的兩班時，先收掉甲班，輪到乙班「那天沒有別的課」才成立，餐才會取消
 * - **預覽（`preview`）＝同一段跑完再 ROLLBACK**：數字就是按下去的結果，不另寫一份條件。鎖等不到就回 busy，
 *   不排在正在執行的人後面。通知與稽核在路由、只有真的執行才發
 * - 範圍在交易裡比（同 `class-batch-active.ts`）：有一班不在本機構整批 not-found，不在分校範圍整批 forbidden
 */
export async function endClasses(
  pool: Pool,
  input: Omit<ClassEndInput, 'classId' | 'endDate' | 'deactivate'> & {
    readonly classIds: readonly string[];
    readonly campusScope: readonly string[] | null;
    readonly userId: string;
    readonly batchId: string;
    readonly actorName: string | null;
  },
  { preview }: { readonly preview: boolean },
): Promise<BatchClassEndResult> {
  const { classIds, campusScope: scope, ...rest } = input;
  const ids = [...new Set(classIds)];
  try {
    return await withTx<BatchClassEndResult>(pool, async (db) => {
      if (preview) await db.query("set local lock_timeout = '2s'");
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
      const classes: ClassEndDone[] = [];
      for (const { id: classId } of found) {
        const done = await applyClassEnd(db, {
          ...rest,
          classId,
          endDate: input.today,
          deactivate: true,
          reason: '班級停用',
        });
        // 班剛剛鎖住、停用也不會「太晚」；真的發生要丟例外整批退回，不能 return（會 COMMIT 前面幾班）
        if (typeof done === 'string') throw new Error(`class ${classId}: ${done}`);
        classes.push({ classId, ...done });
      }
      const result: BatchClassEndResult = { status: 'done', classes };
      if (preview) throw new PreviewRollback(result);
      return result;
    });
  } catch (err) {
    if (err instanceof PreviewRollback) return err.result;
    if (isLockBusy(err)) return { status: 'busy' };
    throw err;
  }
}

/**
 * 堂數制還有剩堂的列進已繳之後的錢（計畫席 12-26 裁 B）：「還剩 N 堂」，沒有金額。
 * 跟堂數帳同一套算法（`packStatusesViaSql`＋`remainingSessions`）；剩餘不受這次取消的課影響，做完再算也一樣。
 */
export async function withPackRemaining(
  supabase: SupabaseClient,
  db: Queryable,
  input: Pick<ClassEndInput, 'orgId' | 'classId'>,
  preview: ClassEndPreview,
): Promise<ClassEndPreview> {
  const packs = preview.ending.filter((e) => e.billingMode === 'session_pack');
  if (packs.length === 0) return preview;
  const { rows } = await db.query(
    `select e.id, e.student_id, c.leave_deducts_session,
            (select coalesce(sum(sp.purchased_count), 0)::int from public.session_packs sp
              where sp.enrollment_id = e.id) as purchased
       from public.enrollments e join public.classes c on c.id = e.class_id
      where e.org_id = $1::uuid and e.id = any($2::uuid[])`,
    [input.orgId, packs.map((p) => p.enrollmentId)],
  );
  const extra: Array<ClassEndPreview['paidAfter'][number]> = [];
  for (const r of rows as Array<{
    id: string;
    student_id: string;
    leave_deducts_session: boolean;
    purchased: number;
  }>) {
    if (r.purchased <= 0) continue;
    const statuses = await packStatusesViaSql(supabase, db, {
      orgId: input.orgId,
      classId: input.classId,
      studentId: r.student_id,
    });
    const left = remainingSessions(
      [{ purchasedCount: r.purchased }],
      statuses,
      r.leave_deducts_session,
    );
    const name = packs.find((p) => p.enrollmentId === r.id)!.name;
    if (left > 0) extra.push({ enrollmentId: r.id, name, label: `還剩 ${left} 堂`, paid: null });
  }
  if (extra.length === 0) return preview;
  return {
    ...preview,
    paidAfter: [...preview.paidAfter, ...extra].sort((a, b) =>
      a.name.localeCompare(b.name, 'zh-Hant'),
    ),
  };
}
