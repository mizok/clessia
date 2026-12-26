import type { PoolClient } from 'pg';

import type { Queryable } from './identity-sql';
import { monthRange, type DateRange } from './proration';

/**
 * 共用的「不收」紀錄（#3434 R22，擁有者 2026-12-26 定案；表見 migration session_waivers_refund_actions）。
 *
 * 同一堂只能免一次：退費、退班、停權恢復、停課、收班都寫 `session_waivers`，DB 的 UNIQUE 擋重複。
 * 這支放大家共用的算法：每堂多少錢、這張帳單哪些堂可以勾、學費改了怎麼重算、補收、「之後收過錢沒」。
 * 寫入一律在呼叫端的交易裡，鎖由呼叫端先拿（先帳單 order by id、再報名）。
 */

/** 第 from+1 到 from+count 堂整堂免各多少：累計差分，尾差自然落在列上、加總＝round(學費×堂數÷分母) */
export function wholeShares(
  fee: number,
  denominator: number,
  from: number,
  count: number,
): number[] {
  const at = (i: number) => Math.round((fee * i) / denominator);
  return Array.from({ length: count }, (_, k) => at(from + k + 1) - at(from + k));
}

export interface RepriceRow {
  readonly id: string;
  readonly amount: number;
  readonly whole: boolean;
}

/**
 * 學費改了（作廢重開、整批開帳扣減）怎麼重算：整堂免的照新的每堂金額（累計差分），部分免的維持原金額、
 * 上限新的每堂金額，0 還是 0。total＝各列加總：全免剛好等於學費，學費沒改的重開扣額不變。
 */
export function repriceWaivers(input: {
  readonly fee: number;
  readonly denominator: number;
  readonly rows: readonly RepriceRow[];
}): { rows: Array<{ id: string; amount: number }>; total: number } {
  const { fee, denominator } = input;
  const per = denominator > 0 ? Math.round(fee / denominator) : 0;
  const wholes = input.rows.filter((r) => r.whole && r.amount > 0);
  const shares = denominator > 0 ? wholeShares(fee, denominator, 0, wholes.length) : [];
  const byId = new Map(wholes.map((r, i) => [r.id, shares[i]!]));
  const rows = input.rows.map((r) => ({
    id: r.id,
    amount: byId.get(r.id) ?? (r.amount > 0 ? Math.min(r.amount, per) : 0),
  }));
  return { rows, total: rows.reduce((n, r) => n + r.amount, 0) };
}

/**
 * 把財務填的總額照權重拆開（勾的堂各 1；堂數制各包＝退的堂數）：各份無條件捨去，零頭放最後一份，
 * 加總剛好等於總額。只給撤回與補收用，不當每堂單價。
 */
export function splitAmount(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((n, w) => n + w, 0);
  const out = weights.map((w) => (sum > 0 ? Math.floor((total * w) / sum) : 0));
  if (out.length > 0) out[out.length - 1]! += total - out.reduce((n, a) => n + a, 0);
  return out;
}

/**
 * 這班在這張帳單還剩的學費（少收的上限，擁有者 12-27「不超過這班在這張帳單剩下的學費」）：
 * 學費或堂數包＋跟著這班的折扣補收＋已經少收、補收的明細。沒指名班的折扣只在這張只有這班時算
 * （同 withdraw-settlement readInvoices）；教材、餐費、退教材寫的負明細不算。
 */
export async function classFeeLeft(
  db: Queryable,
  input: { orgId: string; invoiceId: string; enrollmentId: string },
): Promise<number> {
  const { rows } = await db.query(
    `select coalesce(sum(ii.amount), 0)::int as n
       from public.invoice_items ii join public.invoices i on i.id = ii.invoice_id
      where i.org_id = $1::uuid and ii.invoice_id = $2::uuid
        and ((ii.enrollment_id = $3::uuid
              and (ii.type in ('tuition', 'session_pack')
                   or (ii.type = 'adjustment' and (ii.waiver_role is not null or ii.refund_action_id is null))))
          or (ii.enrollment_id is null and ii.type = 'adjustment'
              and ii.waiver_role is null and ii.refund_action_id is null
              and not exists (select 1 from public.invoice_items o
                               where o.invoice_id = ii.invoice_id and o.enrollment_id is not null
                                 and o.enrollment_id <> $3::uuid and o.type <> 'adjustment')))`,
    [input.orgId, input.invoiceId, input.enrollmentId],
  );
  return (rows[0] as { n: number }).n;
}

export type SessionState = 'attended' | 'future' | 'absent' | 'on_leave' | 'open';

export interface PricedSession {
  readonly id: string;
  readonly date: string;
  readonly startTime: string;
  readonly state: SessionState;
  /** 已經有的「不收」列（金額 0＝問過、決定照收） */
  readonly waiver: { readonly id: string; readonly amount: number; readonly whole: boolean } | null;
  /** 停權期間（預設勾；選過不退的不預設勾，由 #3477 接上） */
  readonly suspended: 'none' | 'default_on' | 'kept';
}

export interface InvoicePricing {
  readonly tuitionItemId: string;
  /** 這班在這張帳單的淨學費：學費＋跟著這班的折扣補收，不含教材餐費、不含「不收」寫的明細 */
  readonly fee: number;
  readonly denominator: number;
  readonly sessions: readonly PricedSession[];
}

export type PricingError = 'no-tuition' | 'multi-period' | 'no-period' | 'no-sessions';

/**
 * 這張帳單這班的每堂金額與這期的堂（月繳、期繳）。
 *
 * ponytail: 「這期的堂」暫用 DB 排好、沒取消、不是補課那堂的課；d2 #3480 lib/period-sessions.ts
 * 進 main 後整段換成它（停課留分母、調到班結束後照原本那天、純加課不算），分母跟著它走。
 */
export async function invoicePricing(
  db: Queryable,
  input: { orgId: string; invoiceId: string; enrollmentId: string; now: Date },
): Promise<InvoicePricing | PricingError> {
  const { orgId, invoiceId, enrollmentId } = input;
  const { rows: items } = await db.query(
    `select ii.id, ii.type::text as type, ii.amount::int as amount, ii.enrollment_id,
            ii.waiver_role::text as waiver_role, ii.refund_action_id, ii.period_month::text as period_month,
            bp.start_date::text as period_start, bp.end_date::text as period_end
       from public.invoice_items ii
       join public.invoices i on i.id = ii.invoice_id
       left join public.billing_periods bp on bp.id = ii.billing_period_id
      where i.org_id = $1::uuid and i.id = $2::uuid`,
    [orgId, invoiceId],
  );
  const list = items as Array<{
    id: string;
    type: string;
    amount: number;
    enrollment_id: string | null;
    waiver_role: string | null;
    refund_action_id: string | null;
    period_month: string | null;
    period_start: string | null;
    period_end: string | null;
  }>;
  const tuition = list.filter((i) => i.type === 'tuition' && i.enrollment_id === enrollmentId);
  if (tuition.length === 0) return 'no-tuition';
  if (tuition.length > 1) return 'multi-period';
  const t = tuition[0]!;
  const period: DateRange | null = t.period_month
    ? monthRange(t.period_month)
    : t.period_start && t.period_end
      ? { start: t.period_start, end: t.period_end }
      : null;
  if (!period) return 'no-period';
  // 只有這班的帳單，沒指名的折扣／補收算這班的（同 withdraw-settlement readInvoices）
  const shared = list.some(
    (i) => i.enrollment_id && i.enrollment_id !== enrollmentId && i.type !== 'adjustment',
  );
  const fee = list
    .filter(
      (i) =>
        i.waiver_role === null &&
        i.refund_action_id === null &&
        (i.id === t.id ||
          (i.type === 'adjustment' &&
            (i.enrollment_id === enrollmentId || (!i.enrollment_id && !shared)))),
    )
    .reduce((n, i) => n + i.amount, 0);

  const { rows } = await db.query(
    `select s.id, s.session_date::text as d, to_char(s.start_time, 'HH24:MI') as t,
            (s.session_date + s.start_time) > ($4::timestamptz at time zone 'Asia/Taipei') as future,
            (select ar.status::text from public.attendance_records ar
              where ar.event_id = s.event_id and ar.student_id = e.student_id and ar.org_id = e.org_id
              limit 1) as att,
            w.id as waiver_id, w.amount as waiver_amount, w.whole as waiver_whole
       from public.enrollments e
       join public.sessions s on s.class_id = e.class_id and s.org_id = e.org_id
        and s.session_date between greatest(e.effective_from, $5::date)
                               and least(coalesce(e.effective_to, $6::date), $6::date)
       left join public.session_waivers w on w.enrollment_id = e.id and w.session_id = s.id
      where e.org_id = $1::uuid and e.id = $2::uuid and s.status <> 'cancelled'
        and s.makeup_for_session_id is null and $3::uuid is not null
      order by s.session_date, s.start_time`,
    [orgId, enrollmentId, invoiceId, input.now.toISOString(), period.start, period.end],
  );
  if (rows.length === 0) return 'no-sessions';
  const sessions: PricedSession[] = (
    rows as Array<{
      id: string;
      d: string;
      t: string;
      future: boolean;
      att: string | null;
      waiver_id: string | null;
      waiver_amount: number | null;
      waiver_whole: boolean | null;
    }>
  ).map((r) => ({
    id: r.id,
    date: r.d,
    startTime: r.t,
    state:
      r.att === 'present'
        ? 'attended'
        : r.future
          ? 'future'
          : r.att === 'absent' || r.att === 'on_leave'
            ? r.att
            : 'open',
    waiver: r.waiver_id
      ? { id: r.waiver_id, amount: r.waiver_amount ?? 0, whole: r.waiver_whole ?? false }
      : null,
    suspended: 'none',
  }));
  const suspended = await suspendedSessionsForRefund(db, {
    orgId,
    enrollmentId,
    sessionIds: sessions.map((s) => s.id),
  });
  return {
    tuitionItemId: t.id,
    fee,
    denominator: sessions.length,
    sessions: sessions.map((s) => ({ ...s, suspended: suspended.get(s.id) ?? 'none' })),
  };
}

/**
 * 停權的堂在退費勾堂清單的預設：停權中或還沒決定＝預設勾；決定過而且那堂沒免（金額 0 或沒列）＝
 * 不預設勾、標「之前決定不退」。
 *
 * ponytail: 停權起訖與恢復決定在 #3402（enrollment_pauses）才有，main 現在沒有這張表，先回「沒有停權」。
 * 由 #3477 接上（計畫席 12-26：#3402＋本張 → #3477 → #3455）。
 */
export async function suspendedSessionsForRefund(
  _db: Queryable,
  _input: { orgId: string; enrollmentId: string; sessionIds: readonly string[] },
): Promise<Map<string, 'default_on' | 'kept'>> {
  return new Map();
}

/**
 * 帳單作廢而不重開：上面月繳、期繳的「不收」改回還沒開單（#3434 計畫席裁定、反方席條件 (1)）——
 * 帳單與負明細兩欄一起清空（金額 0 的也清，否則 invoice_check 擋），金額與 whole 不動，
 * 由下次整批開帳扣掉再回填（扣減在 #3455）。作廢的每一處都走這支（void-invoice、remove-enrollment、
 * #3431 的 markVoided）；重開的不走這支，由 carryWaivers 帶到新單。
 * 堂數制的列不改回（計畫席 12-26 定案）：它跟著那一包——單純作廢有堂數包會被擋、移除報名刪包時 cascade、
 * 重開跟包一起搬；真的遇到就丟錯（不該發生），不默默清。整批開帳扣減也只看 session_id 的列。
 */
export async function releaseWaiversOnVoid(
  db: Queryable,
  input: { orgId: string; invoiceIds: readonly string[] },
): Promise<void> {
  if (input.invoiceIds.length === 0) return;
  // 計畫席 12-26 定案：堂數制的列不改回；走到這裡＝前面該擋的沒擋，丟錯回滾，不默默清
  const { rows: packs } = await db.query(
    `select 1 from public.session_waivers
      where org_id = $1::uuid and invoice_id = any($2::uuid[]) and session_pack_id is not null limit 1`,
    [input.orgId, input.invoiceIds],
  );
  if (packs.length > 0)
    throw new Error('作廢不重開的帳單上有堂數制的不收列（應先被 HAS_SESSION_PACK 擋下）');
  await db.query(
    `update public.session_waivers set invoice_id = null, adjustment_item_id = null
      where org_id = $1::uuid and invoice_id = any($2::uuid[]) and session_id is not null`,
    [input.orgId, input.invoiceIds],
  );
}

/** 這張帳單在 `since`（timestamptz 原文）之後有沒有收款；在 SQL 裡比，不經 JS Date 掉到毫秒 */
export async function paidSince(
  db: Queryable,
  input: { orgId: string; invoiceId: string; since: string },
): Promise<boolean> {
  const { rows } = await db.query(
    `select exists (select 1 from public.payment_records
                     where org_id = $1::uuid and invoice_id = $2::uuid and kind = 'payment'
                       and created_at > $3::timestamptz) as yes`,
    [input.orgId, input.invoiceId, input.since],
  );
  return (rows[0] as { yes: boolean }).yes;
}

/** 那筆「不收」之後，它的帳單有沒有再收款（停課退→不退要走補收的條件，x2 #3472 名單也用這支） */
export async function paidSinceWaiver(
  db: Queryable,
  input: { orgId: string; waiverId: string },
): Promise<boolean> {
  const { rows } = await db.query(
    `select exists (select 1 from public.session_waivers w
                      join public.payment_records p on p.invoice_id = w.invoice_id and p.kind = 'payment'
                     where w.org_id = $1::uuid and w.id = $2::uuid and p.created_at > w.created_at) as yes`,
    [input.orgId, input.waiverId],
  );
  return (rows[0] as { yes: boolean }).yes;
}

/**
 * 補收一堂：那列金額改 0（問過、決定照收）、同張帳單加一筆正明細＝目前全部金額，負明細不動、不刪列。
 * 一般補收會被攤進每堂金額，所以明細標 waiver_role='recharge'，算每堂金額與作廢重開都排除它。
 */
export async function rechargeWaiverInTx(
  db: PoolClient,
  input: { orgId: string; waiverId: string; by: string; note: string },
): Promise<string> {
  const { rows } = await db.query(
    `select w.amount, w.invoice_id, w.enrollment_id, s.session_date::text as d
       from public.session_waivers w left join public.sessions s on s.id = w.session_id
      where w.org_id = $1::uuid and w.id = $2::uuid`,
    [input.orgId, input.waiverId],
  );
  const w = rows[0] as {
    amount: number;
    invoice_id: string;
    enrollment_id: string;
    d: string | null;
  };
  const ins = await db.query(
    `insert into public.invoice_items (invoice_id, enrollment_id, type, note, amount, waiver_role)
     values ($1, $2, 'adjustment', $3, $4, 'recharge') returning id`,
    [w.invoice_id, w.enrollment_id, `補收：${w.d ?? ''} 那堂（${input.note}）`, w.amount],
  );
  await db.query(
    `update public.session_waivers set amount = 0, whole = false, recharged_at = now(), recharged_by = $3
      where org_id = $1::uuid and id = $2::uuid`,
    [input.orgId, input.waiverId, input.by],
  );
  return (ins.rows[0] as { id: string }).id;
}
