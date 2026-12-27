import type { Pool, PoolClient } from 'pg';

import type { Queryable } from './identity-sql';
import { withTx } from './pg-tx';
import { cancelWaiversOnVoid } from './session-waivers';
import { addDaysToDateString } from './taipei-date';
import { cancelMeals, mealsAfterLeaving } from './withdraw-settlement';

/** 擋的原因：收過錢（含已退）／家長回報已轉帳還沒對帳／這次報名來上過課／拿掉這班後帳單會變負數 */
export type RemovalBlock = 'paid' | 'reported' | 'attended' | 'adjustment';

export interface RemovalInvoice {
  readonly id: string;
  readonly invoiceNo: string | null;
  /** `void`＝整張作廢；`trim`＝還有別班或餐費，只拿掉這班的明細（取消的餐另外扣） */
  readonly action: 'void' | 'trim';
  /** 不用再繳的金額：整張作廢是整張的金額，只拿明細是這班的部分 */
  readonly amount: number;
}

/** 移除後那天就沒有課的餐（#3494）：今天的由行政決定；之後的一起取消，別校還有課的留著（#3468） */
export interface RemovalMeal {
  readonly date: string;
  readonly unitPrice: number;
  readonly today: boolean;
  /** 已經開進哪一張帳單；還沒開是 null */
  readonly invoiceId: string | null;
  /** 這校沒課了、那天還有課的別校 */
  readonly campusNames: readonly string[];
}

/** 這次會不會取消。別校還有課的留著：可能是另外幫他訂的，留錯了還能到餐費頁取消，取消錯了學生沒便當 */
export const cancelsMeal = (m: RemovalMeal, cancelToday: boolean): boolean =>
  m.today ? cancelToday : m.campusNames.length === 0;

export interface RemovalPlan {
  readonly blocked: RemovalBlock | null;
  readonly invoices: readonly RemovalInvoice[];
  readonly meals: readonly RemovalMeal[];
  /** 移除後沒有別的班、而且手上有能用的到班卡：機台之後會拒刷，確認框要提醒 */
  readonly lastClassWithCard: boolean;
}

interface ItemRow {
  readonly invoice_id: string;
  readonly invoice_no: string | null;
  readonly enrollment_id: string | null;
  readonly type: string;
  readonly amount: number;
  /** 這筆餐費明細裡要取消的餐，合計多少 */
  readonly meals_off?: number;
  /** 這筆餐費明細的餐全部要取消。不看金額：單價可能是 0 元，金額也可能被改過 */
  readonly meals_gone?: boolean;
  /** 這張有收款紀錄（含已退）或家長回報還沒對帳：變 0 元也不作廢，照多繳處理 */
  readonly touched?: boolean;
}

/**
 * 帳單怎麼處理。只剩人工調整的明細不算「還有別的」：調整是跟著這班的學費開的，單獨留下沒有意義。
 * 還有別的但減完會是負數（折扣原本是給這班的）→ 不猜，請人先改帳單。
 * 餐取消光了的餐費明細也不算「還有別的」：不留 0 元帳單（#3494）。只有餐費的帳單沒作廢就不列，那張只是少幾餐。
 */
export function planInvoices(
  items: readonly ItemRow[],
  enrollmentId: string,
): { readonly invoices: RemovalInvoice[]; readonly negative: boolean } {
  const byInvoice = new Map<string, ItemRow[]>();
  for (const item of items) {
    byInvoice.set(item.invoice_id, [...(byInvoice.get(item.invoice_id) ?? []), item]);
  }
  const sum = (rows: readonly ItemRow[]) => rows.reduce((n, row) => n + row.amount, 0);
  let negative = false;
  const invoices = [...byInvoice].flatMap(([id, rows]): RemovalInvoice[] => {
    const rest = rows.filter((row) => row.enrollment_id !== enrollmentId);
    const off = (row: ItemRow) => row.meals_off ?? 0;
    const trim =
      rows.some((row) => row.touched) ||
      rest.some((row) => row.type !== 'adjustment' && !row.meals_gone);
    if (trim && sum(rest) - rest.reduce((n, row) => n + off(row), 0) < 0) negative = true;
    if (trim && rest.length === rows.length) return [];
    return [
      {
        id,
        invoiceNo: rows[0]!.invoice_no,
        action: trim ? 'trim' : 'void',
        amount: trim ? sum(rows) - sum(rest) : sum(rows),
      },
    ];
  });
  return { invoices, negative };
}

/** 這次報名期間、這個班的出勤；試聽那堂不算（#3231 同一個判準：試聽是另一件事，留著） */
const ATTENDANCE_OF_ENROLLMENT = `
  from public.enrollments e
  join public.sessions s on s.class_id = e.class_id and s.org_id = e.org_id
   and s.session_date >= e.effective_from
   and (e.effective_to is null or s.session_date <= e.effective_to)
  join public.attendance_records ar
    on ar.event_id = s.event_id and ar.student_id = e.student_id and ar.org_id = e.org_id
 where e.org_id = $1::uuid and e.id = $2::uuid
   and not exists (
     select 1 from public.trial_sessions ts
       join public.trial_requests tr on tr.id = ts.trial_request_id
      where ts.session_id = s.id and tr.org_id = e.org_id and tr.student_id = e.student_id
        and tr.status in ('scheduled', 'completed'))`;

/** 移除這幾筆報名後，今天起那天就沒有課的餐 */
export async function removalMeals(
  db: Queryable,
  orgId: string,
  enrollmentIds: readonly string[],
  today: string,
): Promise<RemovalMeal[]> {
  const [enrollmentId, ...alsoLeaving] = enrollmentIds;
  const { rows } = await db.query(
    'select student_id from public.enrollments where org_id = $1::uuid and id = $2::uuid',
    [orgId, enrollmentId],
  );
  const enrollment = rows[0] as { student_id: string } | undefined;
  if (!enrollmentId || !enrollment) return [];
  // 最後上課日當成昨天：今天起這班的課都不算
  const meals = await mealsAfterLeaving(
    db,
    { orgId, enrollmentId, today, alsoLeaving },
    enrollment,
    addDaysToDateString(today, -1),
  );
  return meals.map((m) => ({ ...m, today: m.date === today }));
}

/**
 * 能不能移除、帳單與餐會怎樣。確認框與真的移除用同一支；真的移除時在交易裡、鎖住之後再算一次。
 * 確認框還不知道今天的餐要不要取消，先當成留著。
 */
export async function planRemoval(
  db: Queryable,
  orgId: string,
  enrollmentId: string,
  today: string,
  cancelTodayMeal = false,
): Promise<RemovalPlan> {
  const ids = [orgId, enrollmentId];
  // 一條連線只能一句一句來（交易裡是同一個 client）
  const flags = await db.query(
    `select
       exists (select 1 from public.payment_records p
                 join public.invoice_items ii on ii.invoice_id = p.invoice_id
                where p.org_id = $1::uuid and ii.enrollment_id = $2::uuid) as paid,
       exists (select 1 from public.payment_reports r
                 join public.invoice_items ii on ii.invoice_id = r.invoice_id
                where r.org_id = $1::uuid and ii.enrollment_id = $2::uuid
                  and r.status = 'pending') as reported,
       exists (select 1 ${ATTENDANCE_OF_ENROLLMENT} and ar.status = 'present') as attended,
       exists (select 1 from public.checkin_cards k
                 join public.enrollments e on e.student_id = k.student_id and e.org_id = k.org_id
                where e.org_id = $1::uuid and e.id = $2::uuid and k.revoked_at is null)
         and not exists (
           select 1 from public.enrollments e
             join public.enrollments o on o.student_id = e.student_id and o.org_id = e.org_id
            where e.org_id = $1::uuid and e.id = $2::uuid and o.id <> e.id
              and o.status not in ('withdrawal', 'void')
              and (o.effective_to is null
                   or o.effective_to >= (now() at time zone 'Asia/Taipei')::date))
         as last_class_with_card`,
    ids,
  );
  const flag = flags.rows[0] as {
    paid: boolean;
    reported: boolean;
    attended: boolean;
    last_class_with_card: boolean;
  };
  const meals = await removalMeals(db, orgId, [enrollmentId], today);
  const items = await db.query(
    `with off as (
       select m.invoice_item_id as id, sum(m.unit_price)::int as amount
         from public.meal_records m
         join public.enrollments e on e.student_id = m.student_id and e.org_id = m.org_id
        where e.org_id = $1::uuid and e.id = $2::uuid and m.meal_date = any($3::date[])
          and m.invoice_item_id is not null
        group by m.invoice_item_id)
     select i.id as invoice_id, i.invoice_no, ii.enrollment_id, ii.type::text as type,
            ii.amount::int as amount, coalesce(off.amount, 0) as meals_off,
            off.id is not null and not exists (
              select 1 from public.meal_records k
               where k.invoice_item_id = ii.id and k.meal_date <> all($3::date[])) as meals_gone,
            exists (select 1 from public.payment_records p where p.invoice_id = i.id)
              or exists (select 1 from public.payment_reports r
                          where r.invoice_id = i.id and r.status = 'pending') as touched
       from public.invoices i join public.invoice_items ii on ii.invoice_id = i.id
       left join off on off.id = ii.id
      where i.org_id = $1::uuid and i.voided_at is null
        and exists (select 1 from public.invoice_items mine
                     where mine.invoice_id = i.id
                       and (mine.enrollment_id = $2::uuid or mine.id in (select id from off)))
      order by i.issued_at, i.id`,
    [...ids, meals.filter((m) => cancelsMeal(m, cancelTodayMeal)).map((m) => m.date)],
  );
  const { invoices, negative } = planInvoices(items.rows as ItemRow[], enrollmentId);
  return {
    blocked: flag.paid
      ? 'paid'
      : flag.reported
        ? 'reported'
        : flag.attended
          ? 'attended'
          : negative
            ? 'adjustment'
            : null,
    invoices,
    meals,
    lastClassWithCard: flag.last_class_with_card,
  };
}

const REASON = '移除報名';

/** 移除被擋時的說明；家長回報與帳單調整先處理完還能再移除，另外兩種只能走退班 */
export const REMOVAL_BLOCK_MESSAGE: Record<RemovalBlock, string> = {
  paid: '這筆報名收過錢，請有財務管理權限的人辦理退班或退費',
  reported: '家長回報已轉帳，請先到帳單確認有沒有收到',
  attended: '這位學生已經來上過課，請有財務管理權限的人辦理退班',
  adjustment: '拿掉這班後帳單會變成負數，請先到帳單改人工調整的金額',
};

/** `changed`＝已經退班或作廢了；`today-meal`＝今天有訂餐，還沒說要不要取消 */
export type RemovalRefusal = RemovalBlock | 'changed' | 'today-meal';

export const REMOVAL_REFUSAL_MESSAGE: Record<RemovalRefusal, string> = {
  ...REMOVAL_BLOCK_MESSAGE,
  changed: '這筆報名剛剛已經退班或移除，請重新整理',
  'today-meal': '今天有訂餐，請關掉視窗再開一次，選今天的餐要不要取消',
};

export type RemoveResult =
  | {
      readonly ok: true;
      readonly invoices: readonly RemovalInvoice[];
      readonly attendanceCleared: number;
      readonly packsRemoved: number;
      readonly requestsCancelled: number;
      readonly mealsCancelled: number;
    }
  | { readonly ok: false; readonly reason: RemovalRefusal };

/**
 * 移除報名（擁有者 2026-12-24 R18，#3280）：報名標作廢，沒收過錢的帳單、堂數、缺席請假紀錄、
 * 線上申請、之後沒課的餐（#3494）一起收掉。全部同一筆交易 —— 只做一半會留下一張沒有報名的應收。到班卡不動。
 */
export async function removeEnrollment(
  pool: Pool,
  input: RemoveEnrollmentInput,
): Promise<RemoveResult> {
  return withTx(pool, (db) => removeEnrollmentInTx(db, input));
}

export interface RemoveEnrollmentInput {
  readonly orgId: string;
  readonly enrollmentId: string;
  readonly userId: string;
  readonly today: string;
  /** 今天的餐要不要取消；今天有餐時一定要說 */
  readonly cancelTodayMeal?: boolean;
  /** 寫進帳單作廢原因與報名狀態原因；不給就是「移除報名」 */
  readonly reason?: string;
}

/** `removeEnrollment` 的本體，跑在呼叫端給的交易裡（作廢帳單選「他不報了」，#3296）。被擋時什麼都還沒寫 */
export async function removeEnrollmentInTx(
  db: PoolClient,
  input: RemoveEnrollmentInput,
): Promise<RemoveResult> {
  const { orgId, enrollmentId, userId, today, cancelTodayMeal, reason = REASON } = input;
  const ids = [orgId, enrollmentId];
  // 先鎖帳單再鎖報名：跟收款同一個順序（收款鎖帳單、再轉報名狀態），免得互等
  const lockInvoices = () =>
    db.query(
      `select i.id from public.invoices i
          where i.org_id = $1::uuid
            and exists (select 1 from public.invoice_items ii
                         where ii.invoice_id = i.id
                           and (ii.enrollment_id = $2::uuid
                                or ii.id in (select m.invoice_item_id from public.meal_records m
                                               join public.enrollments e on e.student_id = m.student_id
                                              where e.id = $2::uuid and m.meal_date >= $3::date)))
          order by i.id for update`,
      [...ids, today],
    );
  await lockInvoices();
  const locked = await db.query<{ student_id: string }>(
    `select student_id from public.enrollments
        where org_id = $1::uuid and id = $2::uuid and status not in ('withdrawal', 'void')
          for update`,
    ids,
  );
  if (locked.rows.length === 0) return { ok: false, reason: 'changed' };
  // 等鎖的時候可能剛開了一張新的（開帳會鎖報名）
  await lockInvoices();

  const plan = await planRemoval(db, orgId, enrollmentId, today, cancelTodayMeal);
  if (plan.blocked) return { ok: false, reason: plan.blocked };
  if (cancelTodayMeal === undefined && plan.meals.some((m) => m.today)) {
    return { ok: false, reason: 'today-meal' };
  }

  const packs = await db.query(
    'delete from public.session_packs where org_id = $1::uuid and enrollment_id = $2::uuid',
    ids,
  );
  const of = (action: RemovalInvoice['action']) =>
    plan.invoices.filter((i) => i.action === action).map((i) => i.id);
  // 要整張作廢的先跟餐脫鉤：作廢的帳單留著原本的金額，只從還要收的帳單扣
  await db.query(
    `update public.meal_records set invoice_item_id = null
        where org_id = $1::uuid
          and invoice_item_id in (select id from public.invoice_items where invoice_id = any($2::uuid[]))`,
    [orgId, of('void')],
  );
  const mealsCancelled = await cancelMeals(
    db,
    {
      orgId,
      cancelMeals: plan.meals
        .filter((m) => cancelsMeal(m, cancelTodayMeal ?? false))
        .map((m) => m.date),
    },
    locked.rows[0]!.student_id,
  );
  await db.query(
    `delete from public.invoice_items ii using public.invoices i
        where i.id = ii.invoice_id and i.org_id = $1::uuid and ii.enrollment_id = $2::uuid
          and i.id = any($3::uuid[])`,
    [...ids, of('trim')],
  );
  await db.query(
    `update public.invoices set voided_at = now(), voided_by = $3, void_reason = $4
        where org_id = $1::uuid and id = any($2::uuid[]) and voided_at is null`,
    [orgId, of('void'), userId, reason],
  );
  // 作廢不重開：同張別班的少收一起取消（#3434）
  await cancelWaiversOnVoid(db, { orgId, invoiceIds: of('void') });
  const attendance = await db.query(
    `delete from public.attendance_records
        where org_id = $1::uuid and id in (select ar.id ${ATTENDANCE_OF_ENROLLMENT})`,
    ids,
  );
  const requests = await db.query(
    `update public.enrollment_requests set status = 'cancelled'
        where org_id = $1::uuid and enrollment_id = $2::uuid
          and status in ('pending', 'waitlist', 'awaiting_payment', 'completed')`,
    ids,
  );
  // 續報申請掛在這筆報名上，報名沒了就沒有人會去處理它
  await db.query(
    `update public.renewal_requests
          set status = 'resolved', resolved_by = $3, resolved_at = now(), resolution_note = $4
        where org_id = $1::uuid and enrollment_id = $2::uuid and status = 'pending'`,
    [...ids, userId, reason],
  );
  await db.query(
    `update public.enrollments
          set status = 'void', status_changed_at = $3::date, status_reason = $4
        where org_id = $1::uuid and id = $2::uuid`,
    [...ids, today, reason],
  );
  return {
    ok: true,
    invoices: plan.invoices,
    attendanceCleared: attendance.rowCount ?? 0,
    packsRemoved: packs.rowCount ?? 0,
    requestsCancelled: requests.rowCount ?? 0,
    mealsCancelled,
  };
}
