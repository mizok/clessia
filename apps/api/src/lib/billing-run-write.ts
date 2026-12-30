import type { Queryable } from './identity-sql';
import type { PlannedTuitionItem } from './billing-run';
import { alreadyBilledViaSql } from './billing-run-sql';

/**
 * 帳務作業的寫入：**每張帳單（一位學生 × 一間分校，#3298）一筆交易**（#1943，計畫席 10-23 裁定）。呼叫端用 `withTx` 包。
 *
 * **為什麼**：原本每位學生依序打 4～5 支 supabase-js 寫入，每支一個 PostgREST 交易、錯誤幾乎沒檢查：
 * - 學費明細 insert 失敗 → 留下沒有明細的空帳單，回應照樣成功
 * - Workers 免費方案每個請求 50 個 subrequest，supabase-js 每句都算一個 → **月結大概十位學生就跑到一半失敗**，
 *   前面的開了、後面的沒開（repo 已有三處因此改寫：`sessions.ts`、`utils/audit.ts`、`lib/notify.ts`）
 * 經 `auth.pool`（Hyperdrive）走 pg 不算 subrequest；一位學生的讀寫都在同一條連線、同一筆交易。
 *
 * 規則照 `kb/wiki/architecture/pg-pool-writes.md`：參數化 SQL、每句帶 `org_id`、
 * **冪等在交易裡重做**（`FOR UPDATE` 鎖住這位學生要開的報名再查一次，同一個月同時按兩次 run 也不會重複開）、
 * 交易裡不做對外 I/O（稽核在交易外）。
 */

export interface StudentBillInput {
  readonly orgId: string;
  readonly userId: string;
  readonly studentId: string;
  /** 這張帳單的分校：`tuition` 都是這校的班，餐費只收這校的 */
  readonly campusId: string;
  readonly issuedAt: string;
  readonly dueDate: string;
  readonly invoiceNote: string;
  readonly periodMonth: string | null;
  readonly billingPeriodId: string | null;
  /** 交易外規劃好的學費（`planTuitionItems`）；交易裡會再確認一次沒開過 */
  readonly tuition: readonly PlannedTuitionItem[];
  /** 交易外判斷這位學生有待開餐費；實際蓋到幾筆以交易裡的 UPDATE 為準 */
  readonly withMeal: boolean;
  /** 餐費收到哪一天（含）：月底與開帳日取早的；更早沒開過的一起收（R13 A，#3248） */
  readonly mealThrough: string;
}

export interface StudentBillResult {
  readonly tuitionItems: number;
  readonly mealItem: boolean;
  readonly mealRecords: number;
  /** 這張帳單開了多少錢（學費＋蓋到的餐費）—— 結果畫面的「合計 X 元」 */
  readonly amount: number;
}

/**
 * 這位學生這次沒有任何東西可開（交易裡重查後學費都開過了、餐費也被別的 run 先蓋走）。
 * 丟這個讓交易 ROLLBACK —— **不開空帳單**。呼叫端把它當「略過」，不算失敗。
 */
export class NothingToBill extends Error {
  constructor() {
    super('NOTHING_TO_BILL');
  }
}

/**
 * 期 run：這位學生有處理中的續課異動（#1122）＝暫停自動開單，整位略過（gate Q3 (a)：只擋期 run 的學費，
 * 月 run 的月繳學費與餐費照開）。在交易裡判斷 —— 家長送申請與 run 同時發生時以交易時點為準。
 */
export class PausedForRenewal extends Error {
  constructor() {
    super('PAUSED_FOR_RENEWAL');
  }
}

export async function billStudent(db: Queryable, p: StudentBillInput): Promise<StudentBillResult> {
  // 1. 冪等在交易裡重做：先鎖住這位學生要開的報名，別的 run 要等這筆交易結束才查得到
  let tuition = [...p.tuition];
  if (tuition.length > 0) {
    // 鎖的同時重查狀態（#3477 定案 (b)）：等鎖期間自己退班的跳過——退班視窗當場開了那幾個月（或填 0 開 0 元單），
    // 這裡再開就重複。隨班結束（#3459，有收班快照）的照開：收班不算帳，錢由整批開帳補
    const { rows: locked } = await db.query(
      `select e.id, e.status::text as status,
              exists (select 1 from public.enrollment_end_snapshots x where x.enrollment_id = e.id) as with_class
         from public.enrollments e where e.org_id = $1::uuid and e.id = any($2::uuid[]) for update of e`,
      [p.orgId, tuition.map((t) => t.enrollmentId)],
    );
    const withdrawn = new Set(
      (locked as Array<{ id: string; status: string; with_class: boolean }>)
        .filter((e) => e.status === 'withdrawal' && !e.with_class)
        .map((e) => e.id),
    );
    tuition = tuition.filter((t) => !withdrawn.has(t.enrollmentId));
    const billed = await alreadyBilledViaSql(db, {
      orgId: p.orgId,
      enrollmentIds: tuition.map((t) => t.enrollmentId),
      periodMonth: p.periodMonth,
      billingPeriodId: p.billingPeriodId,
    });
    tuition = tuition.filter((t) => !billed.has(t.enrollmentId));
  }
  if (p.billingPeriodId && tuition.length > 0) {
    const { rows } = await db.query(
      `select 1 from public.renewal_requests
        where org_id = $1::uuid and student_id = $2::uuid and status = 'pending' limit 1`,
      [p.orgId, p.studentId],
    );
    if (rows.length > 0) throw new PausedForRenewal();
  }
  if (tuition.length === 0 && !p.withMeal) throw new NothingToBill();

  // 2. 帳單（invoice_no 由既有的 BEFORE INSERT trigger 取號；計數器的鎖握到這筆交易結束）
  const { rows: invoiceRows } = await db.query(
    `insert into public.invoices (org_id, student_id, issued_at, due_date, note, created_by, campus_id)
     values ($1::uuid, $2::uuid, $3::date, $4::date, $5, $6, $7::uuid) returning id`,
    [p.orgId, p.studentId, p.issuedAt, p.dueDate, p.invoiceNote, p.userId, p.campusId],
  );
  const invoiceId = (invoiceRows[0] as { id: string }).id;

  // 3. 學費明細
  if (tuition.length > 0) {
    await db.query(
      `insert into public.invoice_items
         (invoice_id, type, enrollment_id, amount, billing_period_id, period_month, note,
          billed_sessions, billed_total_sessions, priced_at, suspended_session_ids)
       select $1::uuid, 'tuition', t.enrollment_id, t.amount, $4::uuid, $5::date, t.note, t.sessions, t.total,
              now(), t.suspended::uuid[]
         from unnest($2::uuid[], $3::numeric[], $6::text[], $7::int[], $8::text[], $9::int[])
           as t(enrollment_id, amount, note, sessions, suspended, total)`,
      [
        invoiceId,
        tuition.map((t) => t.enrollmentId),
        tuition.map((t) => t.amount),
        p.billingPeriodId,
        p.periodMonth,
        tuition.map((t) => t.note),
        tuition.map((t) => t.billedSessions),
        // unnest 會把二維陣列攤平，每筆用一個陣列字面值
        tuition.map((t) => t.suspendedSessionIds && `{${t.suspendedSessionIds.join(',')}}`),
        tuition.map((t) => t.billedTotalSessions),
      ],
    );
  }

  // 4. 餐費：開 item → 蓋章 → 金額＝蓋章總額、備註＝實際蓋到的日期範圍，**一句做完**。同一筆交易裡不會再有「0 元＋已蓋章」的中間態
  let mealRecords = 0;
  let mealTotal = 0;
  if (p.withMeal) {
    const { rows: itemRows } = await db.query(
      `insert into public.invoice_items (invoice_id, type, amount, period_month)
       values ($1::uuid, 'meal', 0, $2::date) returning id`,
      [invoiceId, p.periodMonth],
    );
    const mealItemId = (itemRows[0] as { id: string }).id;
    const { rows: stampedRows } = await db.query(
      `with stamped as (
         update public.meal_records
            set invoice_item_id = $1::uuid
          where org_id = $2::uuid and student_id = $3::uuid
            and meal_date <= $4::date
            and campus_id = $5::uuid
            and ordered and chargeable and invoice_item_id is null
         returning unit_price, meal_date
       )
       update public.invoice_items
          set amount = (select coalesce(sum(unit_price), 0) from stamped),
              note = (select concat_ws('～', min(meal_date)::text, nullif(max(meal_date), min(meal_date))::text)
                             || ' 餐費' from stamped)
        where id = $1::uuid
       returning (select count(*) from stamped)::int as n,
                 (select coalesce(sum(unit_price), 0) from stamped)::text as total`,
      [mealItemId, p.orgId, p.studentId, p.mealThrough, p.campusId],
    );
    const stampedRow = stampedRows[0] as { n: number; total: string };
    mealRecords = stampedRow.n;
    mealTotal = Number(stampedRow.total);
    // 交易外看到有待開餐費、交易裡卻一筆都沒蓋到（別的 run 先蓋走了）→ 不留 0 元的餐費 item
    if (mealRecords === 0) {
      await db.query('delete from public.invoice_items where id = $1::uuid', [mealItemId]);
    }
  }

  // 5. 不開空帳單
  if (tuition.length === 0 && mealRecords === 0) throw new NothingToBill();

  return {
    tuitionItems: tuition.length,
    mealItem: mealRecords > 0,
    mealRecords,
    amount: tuition.reduce((sum, t) => sum + t.amount, 0) + mealTotal,
  };
}
