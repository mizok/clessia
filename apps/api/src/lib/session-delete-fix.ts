import type { PoolClient } from 'pg';

import { invoiceMoney, writeLowerInTx, type InvoiceMoney } from './cancelled-unmade';
import type { Queryable } from './identity-sql';
import { hasOtherClassSql } from './meal-other-class-sql';
import { pushFor } from './notify-schedule';
import { classDays } from './class-days';
import { billableSessions, forStudent, payableSessions, sessionCounts } from './period-sessions';
import { monthRange, type DateRange } from './proration';
import { activatePendingOnInvoice, completeRequestsOnInvoice } from './record-payment';
import {
  CLASS_END_COLUMNS_SQL,
  ENROLLMENT_PAUSES_SQL,
  isOnDayRoster,
  toEnrollmentRange,
  type ClassEndRow,
} from './session-roster';
import { classFeeLeft } from './session-waivers';
import {
  billedWho,
  cancelMeals,
  itemCover,
  readEnrollment,
  readInvoiceItems,
} from './withdraw-settlement';

/**
 * 刪課的課表更正（#3481，擁有者 12-30 定案、反方席 10 點）：照堂數折算的人當場少收、那天的餐、通知家長。
 * 少收多少由系統先算、財務只能改多（〔改〕，下限＝系統算的）—— 停課、退班那些仍是財務自己填（12-27），這是唯一的例外：
 * 帳單上本來就印著折算的算式，刪掉一堂有固定答案。少收之後不能撤回（已經通知家長，`checkRevoke` 擋）。
 */

export interface FixRow {
  readonly enrollmentId: string;
  readonly studentId: string;
  readonly studentName: string;
  readonly invoiceId: string;
  /** 月繳寫「這個月」、期繳寫「這期」（第 10 點） */
  readonly term: boolean;
  /**
   * 為什麼照堂數算（擁有者 01-01，#3481）：視窗第一句寫真正的原因。null＝開帳時上滿（之後才要少收），寫原本那句。
   * 起訖用開帳當時的（`itemCover`），不看現在的報名日期；分不出來就是 `other`。
   */
  readonly reason: FixReason | null;
  /** 畫面上的「before → after」：那筆學費減掉之前課表更正過的，再減這次的 */
  readonly before: number;
  readonly after: number;
  /** 系統算的少收（不超過 `left`）；也是〔改〕的下限——只能改多、不能改少（擁有者 12-30） */
  readonly suggested: number;
  /** 這張帳單上這班還剩的學費（〔改〕的上限）；`suggested` 等於它時不能改 */
  readonly left: number;
  readonly expected: InvoiceMoney;
}

/**
 * - `joined`：他開始那天之前，這期已經有課（中途加入；同時中途離開也寫這個）
 * - `leaving`：開帳當時已經排好上到 `until`，之後這期還有課
 * - `other`：其他（例如停權扣掉的堂）
 */
export type FixReason =
  | { readonly kind: 'joined' }
  | { readonly kind: 'leaving'; readonly until: string }
  | { readonly kind: 'other' };

export interface FixMeal {
  readonly studentId: string;
  readonly name: string;
  /** 已經開進帳單：取消會改帳單金額 */
  readonly invoiced: boolean;
  readonly price: number;
  /** 開在哪張（鎖帳單用） */
  readonly invoiceId: string | null;
}

export interface FixPlan {
  readonly rows: readonly FixRow[];
  readonly meals: readonly FixMeal[];
  /**
   * 那期學費系統算不出來的學生名字（手動開、沒記堂數；或同一期有兩筆以上沒作廢的學費，例如行政手動再加一筆）：
   * 視窗寫名字（連學生檔案，擁有者 12-31）、請自己看；不擋刪除
   */
  readonly manual: readonly ManualStudent[];
  /** 「其他同學的學費不用改」〔為什麼？〕的說法：機構照天數折算、或這班是期繳的寫法不同（擁有者 01-01） */
  readonly basis: 'sessions' | 'days';
  /**
   * 這班的計費（只看月繳、期繳、不是免收的報名；堂數制與免收不算）：全月繳、全期繳、混著（擁有者 01-01，討論席）。
   * 〔為什麼？〕照這個寫「整個月…月費」「整期…這一期固定的學費」「從頭到尾…固定的學費」
   */
  readonly billing: 'monthly' | 'period' | 'mixed';
}

interface FixSession {
  readonly id: string;
  readonly classId: string;
  readonly sessionDate: string;
  /** `HH:MM`：最後上課日那天剩下不上的課（`last_day_until`）要比 */
  readonly startTime: string;
}

/**
 * 這班的錢已經算過、那堂在他最後上課日之後（反方席 8226674054、討論席 12-31 定案）：退班而且沒有進行中的預定退班
 * （同 `planSettlement` 回 closed 的條件）；跟班結束的還要財務處理過（`settled_at`；收班前就自己退班的那種快照不看）。這種人刪課不少收、餐不再問，
 * 照財務退班時的決定。預定退班、日子過了還沒算帳、停權的都不算，照常少收。
 * 「之後」含最後那天剩下不上的課：同一天、開始時間不早於 `last_day_until`。`en`＝報名別名，`date`／`time` 是 SQL 參數
 */
const settledAfterLastDaySql = (en: string, date: string, time: string) => `(
  ${en}.status = 'withdrawal' and ${en}.effective_to is not null
  and (${date} > ${en}.effective_to
       or (${date} = ${en}.effective_to and ${en}.last_day_until is not null and ${time} >= ${en}.last_day_until))
  and not exists (select 1 from public.enrollment_withdrawal_plans wp
                   where wp.enrollment_id = ${en}.id and wp.ended_at is null)
  and not exists (select 1 from public.enrollment_end_snapshots x
                   where x.enrollment_id = ${en}.id and x.settled_at is null
                     -- 收班前就自己退班的快照（status withdrawal）不進班結束名單、永遠沒有 settled_at，
                     -- 錢在退班時算過了（同 class-settle.ts candidates，reviewer3 8227495474）
                     and x.status <> 'withdrawal'))`;

/** 系統算不出少收、請自己看的學生；`invoiceId` 給視窗的〔看帳單〕（擁有者 12-31） */
export interface ManualStudent {
  readonly studentId: string;
  readonly name: string;
  readonly invoiceId: string;
}

interface EnrollmentRow {
  id: string;
  student_id: string;
  student_name: string;
  billing_mode: 'monthly' | 'period';
  calendar_id: string | null;
}

/** 那期那筆學費（沒作廢）：開帳當時的堂數、總堂數、停權扣掉的堂、之前課表更正少收過多少 */
interface TuitionItem {
  id: string;
  invoice_id: string;
  amount: number;
  billed_sessions: number | null;
  billed_total_sessions: number | null;
  deducted: string[] | null;
  fixed: number;
}

/**
 * 誰算「照堂數折算的人」：機構按堂折算、月繳或期繳、不是免收、那期的學費開在沒作廢的帳單上且記了開帳當時的
 * 堂數與總堂數（照天數、手動開的沒有；同一期兩筆以上也不算 → `manual` 列名字給視窗）、那堂算在他要上的堂裡、開帳時沒因停權扣掉那堂。
 *
 * 按比例算（討論席與反方席 12-30 定案，#3481 issuecomment-8215614834）：比例＝他的堂數 ÷ 總堂數。
 * - 該少收總數＝那筆學費 ×（1 − 刪後比例 ÷ 開帳時比例）
 * - 這次＝該少收總數 − 這張這班已經課表更正過的（沒撤回的 `schedule_fix`；停課、退費的不算進來）
 * - 上限：只刪這一堂的差額＝那筆學費 ÷ 開帳時比例 ×（刪前比例 − 刪後比例），以及 `classFeeLeft`
 * 拿那筆學費本身乘比例：方案金額、議定金額、手改過的金額都不影響。刪 → 加回來 → 再刪同一堂算出 0。
 * 開帳後課表別的變動（加開、改時段）由「只刪這一堂的差額」那道上限擋，不會一起算進來。
 *
 * 他的堂數：開帳時、刪前、刪後都扣那筆明細的停權堂（`suspended_session_ids`），起訖用開帳當時的
 * （`itemCover`／`billedWho`，開帳後才預定退班的不算）。**收班、停課的堂在課表更正的比例裡都照算，
 * 退不退各走各的名單**（班結束名單、停課名單）：收班的堂若不算，刪前比例會變小、多少收（#3481 issuecomment-8215702868 的 (c)）。
 */
const rowsOf = async <T>(db: Queryable, sql: string, values: unknown[]): Promise<T[]> =>
  (await db.query(sql, values)).rows as T[];

export async function planFix(db: Queryable, orgId: string, s: FixSession): Promise<FixPlan> {
  const [cls] = await rowsOf<Pick<FixPlan, 'basis' | 'billing'>>(
    db,
    `select o.proration_basis::text as basis,
            case when bool_and(e.billing_mode = 'period') then 'period'
                 when bool_or(e.billing_mode = 'period') then 'mixed'
                 else 'monthly' end as billing
       from public.organizations o
       left join public.enrollments e on e.org_id = o.id and e.class_id = $2::uuid and e.status <> 'void'
        and e.billing_mode in ('monthly', 'period') and e.agreed_amount is distinct from 0
      where o.id = $1::uuid
      group by o.proration_basis`,
    [orgId, s.classId],
  );
  const basis = cls?.basis ?? 'days';
  const { rows, manual } =
    basis === 'sessions' ? await planRows(db, orgId, s) : { rows: [], manual: [] };
  return {
    rows,
    meals: await planMeals(db, orgId, s),
    manual,
    basis,
    billing: cls?.billing ?? 'monthly',
  };
}

async function planRows(
  db: Queryable,
  orgId: string,
  s: FixSession,
): Promise<{ rows: FixRow[]; manual: ManualStudent[] }> {
  const ens = await rowsOf<EnrollmentRow>(
    db,
    `select e.id, e.student_id, st.name as student_name, e.billing_mode::text as billing_mode, ft.calendar_id
       from public.enrollments e
       join public.students st on st.id = e.student_id
       left join public.fee_templates ft on ft.id = e.fee_template_id
      where e.org_id = $1::uuid and e.class_id = $2::uuid and e.status <> 'void'
        and e.billing_mode in ('monthly', 'period') and e.agreed_amount is distinct from 0
        -- 錢已經算過的不列，也不列進「請自己看」
        and not ${settledAfterLastDaySql('e', '$3::date', '$4::time')}
      order by e.id`,
    [orgId, s.classId, s.sessionDate, s.startTime],
  );
  const classStart =
    (await classDays(db, { orgId, classIds: [s.classId] })).get(s.classId)?.start ?? null;
  const out: FixRow[] = [];
  const manual: ManualStudent[] = [];
  // ponytail: 一位一位查（班上幾十人），慢了再合成一條 SQL
  for (const e of ens) {
    const found = await tuitionOf(db, orgId, e, s.sessionDate);
    if (!found) continue;
    const { period, items } = found;
    const item = items[0]!;
    // 同一期兩筆以上（行政手動再加一筆）或沒記堂數：系統算不出來，列名字請自己看（計畫席 12-30，reviewer2 ②）
    if (items.length > 1 || item.billed_sessions === null || item.billed_total_sessions === null) {
      // ponytail: 同一期兩筆在不同張帳單時只連最早那張，〔看帳單〕那張裡看得到另一筆再說
      manual.push({ studentId: e.student_id, name: e.student_name, invoiceId: item.invoice_id });
      continue;
    }
    if (item.amount <= 0 || item.billed_total_sessions <= 0) continue;
    if (item.deducted?.includes(s.id)) continue;
    const enrollment = await readEnrollment(db, orgId, e.id);
    const billed = enrollment
      ? (await readInvoiceItems(db, { orgId, enrollmentId: e.id }, enrollment)).find(
          (r) => r.id === item.id,
        )
      : undefined;
    const cover = enrollment && billed ? itemCover(enrollment, billed, classStart) : null;
    if (!enrollment || !billed || !cover) continue;
    const billable = (await billableSessions(db, { orgId, classIds: [s.classId], period })).get(
      s.classId,
    );
    if (!billable || billable.openEnded) continue;
    const who = billedWho(enrollment, billed, cover);
    // 收班的堂照算成他的堂（同停課的堂）：退不退由班結束名單處理，這裡不碰
    const rows = billable.rows
      .map((r) => forStudent(r, enrollment.student_id))
      .map((r) =>
        r.state === 'class_ended'
          ? { ...r, state: 'held' as const, actualDate: r.originalDate }
          : r,
      );
    const own = payableSessions(rows, who, period).find((r) => r.sessionId === s.id);
    if (!own?.payable) continue;
    const suspended = (list: typeof rows) =>
      list.filter((r) => r.sessionId && item.deducted?.includes(r.sessionId)).length;
    const ratio = (list: typeof rows) => {
      const c = sessionCounts(list, who, period);
      return c.total > 0 ? (c.payable - suspended(list)) / c.total : 0;
    };
    // billed_sessions 含停權堂（billing-runs.ts 的 billableCounts），金額由 withoutMissed 另扣，所以這裡減一次才對得上金額
    const atBilling =
      (item.billed_sessions - (item.deducted?.length ?? 0)) / item.billed_total_sessions;
    if (atBilling <= 0) continue;
    // 離開只看他自己的迄日；班被收到哪天（billed_run_end）不是他要離開，比它早才算（reviewer3 01-01）
    const last = billed.billed_to ?? enrollment.original_to;
    const to =
      last !== null && (billed.billed_run_end === null || last < billed.billed_run_end)
        ? last
        : null;
    const reason: FixReason | null =
      atBilling >= 1
        ? null
        : rows.some((r) => r.originalDate < cover.from)
          ? { kind: 'joined' }
          : to !== null && rows.some((r) => r.originalDate > to)
            ? { kind: 'leaving', until: to }
            : { kind: 'other' };
    const kept = rows.filter((r) => r.sessionId !== s.id);
    const beforeRatio = ratio(rows);
    const afterRatio = ratio(kept);
    const owed = item.amount * (1 - afterRatio / atBilling) - item.fixed;
    const thisOne = (item.amount / atBilling) * (beforeRatio - afterRatio);
    const left = await classFeeLeft(db, { orgId, invoiceId: item.invoice_id, enrollmentId: e.id });
    const suggested = Math.round(Math.min(owed, thisOne, left));
    if (suggested <= 0) continue;
    const money = (await invoiceMoney(db, orgId, [item.invoice_id])).get(item.invoice_id)!;
    const before = item.amount - item.fixed;
    out.push({
      enrollmentId: e.id,
      studentId: enrollment.student_id,
      studentName: e.student_name,
      invoiceId: item.invoice_id,
      term: e.billing_mode === 'period',
      reason,
      before,
      after: before - suggested,
      suggested,
      left,
      expected: money,
    });
  }
  return { rows: out, manual };
}

/** 那天那期的學費明細（沒作廢的全部，最早的在前）；月繳看那個月、期繳看那堂落在的那期 */
async function tuitionOf(
  db: Queryable,
  orgId: string,
  e: EnrollmentRow,
  date: string,
): Promise<{ period: DateRange; items: TuitionItem[] } | null> {
  let period: DateRange = monthRange(date);
  let bpId: string | null = null;
  if (e.billing_mode === 'period') {
    if (!e.calendar_id) return null;
    const rows = await rowsOf<{ id: string; start_date: string; end_date: string }>(
      db,
      `select id, start_date::text as start_date, end_date::text as end_date from public.billing_periods
        where org_id = $1::uuid and calendar_id = $2::uuid and $3::date between start_date and end_date`,
      [orgId, e.calendar_id, date],
    );
    if (!rows[0]) return null;
    period = { start: rows[0].start_date, end: rows[0].end_date };
    bpId = rows[0].id;
  }
  const rows = await rowsOf<TuitionItem>(
    db,
    `select ii.id, ii.invoice_id, ii.amount::int as amount, ii.billed_sessions, ii.billed_total_sessions,
            ii.suspended_session_ids as deducted,
            coalesce((select sum(-fx.amount) from public.invoice_items fx
                        join public.refund_actions a on a.id = fx.refund_action_id
                       where fx.invoice_id = ii.invoice_id and fx.enrollment_id = ii.enrollment_id
                         and a.reason = 'schedule_fix' and a.revoked_at is null), 0)::int as fixed
       from public.invoice_items ii join public.invoices i on i.id = ii.invoice_id
      where i.org_id = $1::uuid and i.voided_at is null and ii.type = 'tuition'
        and ii.enrollment_id = $2::uuid
        and (case when $3::uuid is null then ii.period_month = $4::date else ii.billing_period_id = $3::uuid end)
      order by i.created_at, ii.created_at`,
    [orgId, e.id, bpId, period.start],
  );
  return rows.length > 0 ? { period, items: rows } : null;
}

/** 那天（今天以後）這班有訂餐、而且那天沒有別的課的孩子（有別的課的餐照舊、不列；別的課怎麼算看 `hasOtherClassSql`） */
async function planMeals(db: Queryable, orgId: string, s: FixSession): Promise<FixMeal[]> {
  const rows = await rowsOf<{
    student_id: string;
    name: string;
    invoiced: boolean;
    price: number;
    invoice_id: string | null;
  }>(
    db,
    `select distinct on (st.id) st.id as student_id, st.name, m.invoice_item_id is not null as invoiced,
            m.unit_price::int as price, ii.invoice_id
       from public.meal_records m
       join public.students st on st.id = m.student_id
       left join public.invoice_items ii on ii.id = m.invoice_item_id
      where m.org_id = $1::uuid and m.meal_date = $2::date and m.ordered and m.cancelled_batch_id is null
        and exists (select 1 from public.enrollments en
                     where en.student_id = m.student_id and en.class_id = $3::uuid and en.org_id = m.org_id
                       and en.status <> 'void'
                       -- 錢已經算過的：餐留不留退班時決定過了，只因為這種報名才列到的不列
                       and not ${settledAfterLastDaySql('en', '$2::date', '$5::time')})
        -- 過去的餐（停課的課可以刪過去的）已經吃過，不列（reviewer3 二讀 3）
        and m.meal_date >= (now() at time zone 'Asia/Taipei')::date
        -- 那天還有沒有別的課：共用那一份（補課沒排他、停權不算有課；試聽、待繳費算）。
        -- 餐記在別的分校一律不動，由那校決定（#3764）
        and not ${hasOtherClassSql({
          leaving: 's.id = $4::uuid',
          leavingStillComes: 'false',
          leavingCampuses: 'select campus_id from public.classes where id = $3::uuid',
          trialCounts: 's.id <> $4::uuid',
        })}
      order by st.id, st.name`,
    [orgId, s.sessionDate, s.classId, s.id, s.startTime],
  );
  return rows
    .map((r) => ({
      studentId: r.student_id,
      name: r.name,
      invoiced: r.invoiced,
      price: r.price,
      invoiceId: r.invoice_id,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
}

/** 送來的決定：少收的人（金額可以〔改〕）、那天的餐取消或保留 */
export interface FixDecision {
  readonly rows: ReadonlyArray<{
    readonly enrollmentId: string;
    readonly amount: number;
    readonly expected: InvoiceMoney;
  }>;
  readonly meals: ReadonlyArray<{ readonly studentId: string; readonly cancel: boolean }>;
}

export type FixProblem =
  /** 名單變了（有人加進來、餐被改了…）或應收、已繳變了：重新載入（第 4 點） */
  | { readonly code: 'STALE' }
  | {
      readonly code: 'AMOUNT';
      readonly enrollmentId: string;
      readonly min: number;
      readonly left: number;
    };

/** 送來的決定跟現在算的對不對得上；對不上回原因（交易內、鎖過之後再判一次） */
export function checkDecision(plan: FixPlan, d: FixDecision): FixProblem | null {
  const sameSet = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && [...a].sort().join() === [...b].sort().join();
  if (
    !sameSet(
      plan.rows.map((r) => r.enrollmentId),
      d.rows.map((r) => r.enrollmentId),
    ) ||
    !sameSet(
      plan.meals.map((m) => m.studentId),
      d.meals.map((m) => m.studentId),
    )
  )
    return { code: 'STALE' };
  for (const r of d.rows) {
    const p = plan.rows.find((x) => x.enrollmentId === r.enrollmentId)!;
    if (p.expected.total !== r.expected.total || p.expected.netPaid !== r.expected.netPaid)
      return { code: 'STALE' };
    // 只能改多、不能改少：下限＝系統算的（擁有者 12-30），上限＝這班在這張剩的學費
    if (!Number.isInteger(r.amount) || r.amount < p.suggested || r.amount > p.left)
      return { code: 'AMOUNT', enrollmentId: r.enrollmentId, min: p.suggested, left: p.left };
  }
  return null;
}

/** 寫進去之後每人的結果，給通知與稽核 */
export interface FixWritten {
  readonly rows: ReadonlyArray<
    FixRow & { readonly amount: number; readonly overpaid: boolean; readonly actionId: string }
  >;
  readonly meals: ReadonlyArray<FixMeal & { readonly lowered: number; readonly overpaid: boolean }>;
}

/**
 * 少收與取消餐（呼叫端已經鎖好帳單、報名、那堂）。少收寫一筆 `schedule_fix` 退費動作＋負明細，
 * 不記成錢已退（已繳的自己出現在待退清單）、**不寫 `session_waivers`**（寫了課刪不掉，課刪了也指向不存在的課）。
 * 少收（含取消已開帳的餐）讓帳單付清的，同收款付清：待繳費的報名轉正式、申請完成——學費與餐都寫完才判斷（reviewer3 二讀 5）。
 * 只取消餐、沒有學費要少收的帳單也記一筆（金額 0、只帶 meals），待退清單才標得出課表更正。
 */
export async function writeFixInTx(
  db: PoolClient,
  input: {
    readonly orgId: string;
    readonly userId: string;
    readonly date: string;
    readonly today: string;
    readonly plan: FixPlan;
    readonly decision: FixDecision;
  },
): Promise<FixWritten> {
  const { orgId, userId, plan, decision } = input;
  const md = `${Number(input.date.slice(5, 7))}/${Number(input.date.slice(8, 10))}`;
  const touched = new Set([
    ...plan.rows.map((r) => r.invoiceId),
    ...plan.meals.flatMap((m) =>
      m.invoiceId && decision.meals.find((x) => x.studentId === m.studentId)?.cancel
        ? [m.invoiceId]
        : [],
    ),
  ]);
  const before = await invoiceMoney(db, orgId, [...touched]);
  const rows: Array<Omit<FixWritten['rows'][number], 'overpaid'>> = [];
  for (const r of plan.rows) {
    const amount = decision.rows.find((x) => x.enrollmentId === r.enrollmentId)!.amount;
    const { actionId } = await writeLowerInTx(db, {
      orgId,
      userId,
      invoiceId: r.invoiceId,
      enrollmentId: r.enrollmentId,
      reason: 'schedule_fix',
      note: SCHEDULE_FIX_NOTE,
      amount,
      label: `${SCHEDULE_FIX_NOTE}：${md} 多排的課已刪除，少收 ${amount.toLocaleString('en-US')} 元`,
    });
    rows.push({ ...r, amount, actionId });
  }

  const meals: Array<Omit<FixWritten['meals'][number], 'overpaid'> & { invoiceIds: string[] }> = [];
  /** 只有餐、沒有學費要少收的帳單：一張記一筆 */
  const mealOnly = new Map<string, string>();
  for (const m of plan.meals) {
    if (!decision.meals.find((x) => x.studentId === m.studentId)!.cancel) continue;
    // 先記下開在哪張、哪一筆，cancelMeals 會把 invoice_item_id 清掉
    const { rows: before } = await db.query<{
      id: string;
      item: string | null;
      invoice_id: string | null;
      price: number;
    }>(
      `select m.id, m.invoice_item_id as item, ii.invoice_id, m.unit_price::int as price
         from public.meal_records m left join public.invoice_items ii on ii.id = m.invoice_item_id
        where m.org_id = $1::uuid and m.student_id = $2::uuid and m.meal_date = $3::date and m.ordered`,
      [orgId, m.studentId, input.date],
    );
    await cancelMeals(db, { orgId, cancelMeals: [input.date] }, m.studentId);
    const billed = before.filter((b) => b.item && b.invoice_id);
    for (const b of billed) {
      // 同一張已經有這次的少收動作就掛上去，沒有就記一筆只有餐的
      const own =
        rows.find((r) => r.invoiceId === b.invoice_id)?.actionId ?? mealOnly.get(b.invoice_id!);
      const actionId =
        own ??
        (
          await writeLowerInTx(db, {
            orgId,
            userId,
            invoiceId: b.invoice_id!,
            enrollmentId: null,
            reason: 'schedule_fix',
            note: SCHEDULE_FIX_NOTE,
            amount: 0,
            label: '',
          })
        ).actionId;
      mealOnly.set(b.invoice_id!, actionId);
      // 跟退餐費同一個形狀（refunds.ts）：撤回時把還沒過的餐訂回去
      await db.query(
        `update public.refund_actions set meals = meals || $2::jsonb where id = $1::uuid`,
        [
          actionId,
          JSON.stringify([{ id: b.id, itemId: b.item, price: b.price, date: input.date }]),
        ],
      );
    }
    meals.push({
      ...m,
      lowered: billed.reduce((n, b) => n + b.price, 0),
      invoiceIds: billed.map((b) => b.invoice_id!),
    });
  }

  for (const id of mealOnly.keys()) touched.add(id);
  const after = await invoiceMoney(db, orgId, [...touched]);
  const overpaid = (id: string) => {
    const m = after.get(id);
    return !!m && m.netPaid > m.total;
  };
  for (const id of touched) {
    const was = before.get(id);
    const now = after.get(id);
    if (now && was && now.netPaid >= now.total && was.netPaid < was.total) {
      await activatePendingOnInvoice(db, orgId, id, input.today);
      await completeRequestsOnInvoice(db, orgId, id);
    }
  }
  return {
    rows: rows.map((r) => ({ ...r, overpaid: overpaid(r.invoiceId) })),
    meals: meals.map(({ invoiceIds, ...m }) => ({ ...m, overpaid: invoiceIds.some(overpaid) })),
  };
}

/** 明細與退費動作的 note 開頭；前端看這個寫「課表更正」，不寫「沒上的課」 */
export const SCHEDULE_FIX_NOTE = '課表更正';

const WEEKDAY = '日一二三四五六';

/** 通知第一段（家長、學生本人都有）：「國二數學 12/25（四）沒有課。…」 */
export function fixHeadline(className: string, date: string): string {
  const day = WEEKDAY[new Date(`${date}T00:00:00Z`).getUTCDay()];
  return `${className} ${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}（${day}）沒有課。之前課表多排了這一堂，已經更正，其他課照常。造成不便，不好意思。`;
}

/** 家長那則一個孩子的錢與餐（第 6、9、10 點）；`who` 是兩個孩子以上時加的名字 */
export function fixMoneyLines(
  who: string,
  row: { readonly amount: number; readonly term: boolean; readonly overpaid: boolean } | undefined,
  meal: { readonly lowered: number; readonly overpaid?: boolean } | undefined,
): string {
  const out: string[] = [];
  if (row) {
    out.push(
      `${who}${row.term ? '這期' : '這個月'}學費少收 ${row.amount.toLocaleString('en-US')} 元。`,
    );
  }
  if (meal) {
    out.push(
      `${who}那天的訂餐已取消${meal.lowered > 0 ? `，餐費少收 ${meal.lowered.toLocaleString('en-US')} 元` : ''}。`,
    );
  }
  // 學費與餐都更正完、真的多繳才寫（只繳一部分、還有欠的不寫）
  if (row?.overpaid || meal?.overpaid) out.push('已繳的會退給您。');
  return out.join('');
}

/**
 * 通知家長與學生本人：課表更正。在刪課的交易內寫好內容——課刪了，事後查不到誰在那堂。
 * 那天在班上的（`isOnDayRoster`：停權日起、補課名單外的不算）家長收完整的課表更正、學生本人收沒有金額的那則（第 8 點）；
 * 有少收或取消餐的，不在班上或那堂已停課（家長收過停課通知）也通知家長，只寫課表更正與金額，學生本人不發
 * （反方席 8226674054）。已停課又沒有人少收的不發。操作的人自己不發。
 * 回通知到的人數（家長＋學生本人，同 notified_count 的算法）。
 */
export async function writeFixNoticesInTx(
  db: PoolClient,
  input: {
    readonly orgId: string;
    readonly actorUserId: string;
    readonly session: FixSession & {
      readonly className: string;
      readonly startTime: string;
      readonly endTime: string;
    };
    readonly written: FixWritten;
    /** 那堂已經停課：家長收過停課通知，班上的人不再通知課表更正，只通知有少收或取消餐的 */
    readonly cancelled: boolean;
  },
): Promise<number> {
  const { orgId, session: s } = input;
  const { rows: lists } = await db.query<{ ids: string[] | null }>(
    `select attendee_ids as ids from public.sessions
      where org_id = $1::uuid and class_id = $2::uuid and session_date = $3::date and status <> 'cancelled'`,
    [orgId, s.classId, s.sessionDate],
  );
  const { rows: ens } = await db.query<
    {
      student_id: string;
      name: string;
      user_id: string | null;
      can_login: boolean;
      status: string;
      effective_from: string;
      effective_to: string | null;
      last_day_until: string | null;
      enrollment_pauses: Array<{
        kind: 'suspended' | 'unpaid';
        started_at: string | null;
        ended_at: string | null;
      }>;
      parents: string[];
    } & Pick<ClassEndRow, 'enrollment_end_snapshots' | 'own_class' | 'enrollment_withdrawal_plans'>
  >(
    `select e.student_id, st.name, st.user_id, (st.is_active and st.account_active) as can_login,
            e.status::text as status, e.effective_from::text as effective_from,
            e.effective_to::text as effective_to, to_char(e.last_day_until, 'HH24:MI') as last_day_until,
            ${ENROLLMENT_PAUSES_SQL} as enrollment_pauses, ${CLASS_END_COLUMNS_SQL},
            array(select p.user_id from public.parent_student_relations r
                    join public.parents p on p.id = r.parent_id
                   where r.student_id = st.id and p.org_id = $1::uuid and p.status = 'active'
                     and p.user_id is not null) as parents
       from public.enrollments e join public.students st on st.id = e.student_id
      where e.org_id = $1::uuid and e.class_id = $2::uuid and e.status <> 'void'
      order by e.id`,
    [orgId, s.classId],
  );
  // 有少收或取消餐的一定通知家長（反方席 8226674054）：不管那天在不在班上、那堂是不是已停課
  const changed = new Set([
    ...input.written.rows.map((r) => r.studentId),
    ...input.written.meals.map((m) => m.studentId),
  ]);
  /** 家長 → 那天在班上的孩子（寫完整的課表更正）、不在班上但有金額的孩子（只寫課表更正與金額） */
  const onDay = new Map<string, Map<string, string>>();
  const offDay = new Map<string, Map<string, string>>();
  const students = new Set<string>();
  for (const e of ens) {
    const roster =
      !input.cancelled &&
      isOnDayRoster(
        toEnrollmentRange(e),
        e.student_id,
        s.sessionDate,
        lists.map((l) => l.ids),
      );
    if (!roster && !changed.has(e.student_id)) continue;
    // 學生本人那則沒有金額：不在班上的不用發
    if (roster && e.user_id && e.can_login && e.user_id !== input.actorUserId)
      students.add(e.user_id);
    const into = roster ? onDay : offDay;
    for (const p of e.parents) {
      if (p === input.actorUserId) continue;
      into.set(p, (into.get(p) ?? new Map()).set(e.student_id, e.name));
    }
  }
  const push = pushFor(
    'cancellation',
    [{ date: s.sessionDate, startTime: s.startTime, endTime: s.endTime }],
    new Date(),
  );
  const head = fixHeadline(s.className, s.sessionDate);
  const md = `${Number(s.sessionDate.slice(5, 7))}/${Number(s.sessionDate.slice(8, 10))}`;
  /** 不在班上、或已經收過停課通知的：不再說沒有課、其他課照常 */
  const short = `${s.className} ${md} 課表更正，`;
  const title = `${s.className} 課表更正`;
  const payload = (body: string, url: string) =>
    JSON.stringify({ title, body, url, ...(push.night ? { nightPush: true } : {}) });
  const notices: Array<[string, 'parent' | 'student', string]> = [];
  const byName = (kids: Map<string, string>) =>
    [...kids.keys()].sort((a, b) => kids.get(a)!.localeCompare(kids.get(b)!, 'zh-Hant'));
  for (const userId of new Set([...onDay.keys(), ...offDay.keys()])) {
    const on = onDay.get(userId) ?? new Map<string, string>();
    const off = offDay.get(userId) ?? new Map<string, string>();
    const kids = new Map([...on, ...off]);
    const ids = byName(kids);
    const many = ids.length > 1;
    const lead =
      on.size > 0
        ? `${byName(on)
            .map((id) => on.get(id))
            .join('、')} ${head}`
        : `${byName(off)
            .map((id) => off.get(id))
            .join('、')} ${short}`;
    const money = ids
      .map((id) =>
        fixMoneyLines(
          many ? kids.get(id)! : '',
          input.written.rows.find((r) => r.studentId === id),
          input.written.meals.find((m) => m.studentId === id),
        ),
      )
      .join('');
    notices.push([
      userId,
      'parent',
      payload(
        `${lead}${money}`,
        ids.length === 1 ? `/parent/schedule?child=${ids[0]}` : '/parent/schedule',
      ),
    ]);
  }
  for (const userId of students)
    notices.push([userId, 'student', payload(head, '/parent/schedule')]);
  for (const [userId, role, body] of notices) {
    await db.query(
      `insert into public.notifications (org_id, user_id, role, kind, dedupe_key, payload, push_status, push_error)
       values ($1::uuid, $2, $3, 'schedule_change', $4, $5::jsonb, $6, $7)
       on conflict (user_id, dedupe_key) do nothing`,
      [
        orgId,
        userId,
        role,
        `schedule_change:${role}:delete:${s.id}:${s.classId}`,
        body,
        push.status,
        push.error,
      ],
    );
  }
  return new Set([...onDay.keys(), ...offDay.keys()]).size + students.size;
}
