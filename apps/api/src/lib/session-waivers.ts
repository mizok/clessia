import type { PoolClient } from 'pg';

import type { Queryable } from './identity-sql';
import { monthRange, type DateRange } from './proration';

/**
 * 共用的「不收」紀錄（#3434 R22，擁有者 2026-12-26 定案；表見 migration session_waivers_refund_actions）。
 *
 * 同一堂只能免一次：退費、退班、停權恢復、停課、收班都寫 `session_waivers`，DB 的 UNIQUE 擋重複。
 * 少收多少由財務填（擁有者 2026-12-27），系統不算每堂單價；這支放大家共用的：這張帳單這期有哪些堂、
 * 作廢時少收怎麼處理、補收、「之後收過錢沒」。
 * 寫入一律在呼叫端的交易裡，鎖由呼叫端先拿（先帳單 order by id、再報名）。
 */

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

export type SessionState = 'attended' | 'future' | 'absent' | 'on_leave' | 'open';

export interface InvoiceSession {
  readonly id: string;
  readonly date: string;
  readonly startTime: string;
  readonly state: SessionState;
  /** 已經有的「不收」列（金額 0＝問過、決定照收） */
  readonly waiver: { readonly id: string; readonly amount: number; readonly source: string } | null;
  /** 停權期間（預設勾；選過不退的不預設勾，由 #3477 接上） */
  readonly suspended: 'none' | 'default_on' | 'kept';
}

/** 列不出這期的堂：退費勾堂清單不給勾，金額照樣能填（擁有者 12-27） */
export type SessionsError = 'no-tuition' | 'multi-period' | 'no-period' | 'no-sessions';

/**
 * 這張帳單這班這期的堂（月繳、期繳），給退費勾「哪幾堂」當紀錄用；不算每堂多少錢。
 *
 * ponytail: 「這期的堂」暫用 DB 排好、沒取消、不是補課那堂的課；d2 #3480 lib/period-sessions.ts
 * 進 main 後整段換成它。
 */
export async function invoiceSessions(
  db: Queryable,
  input: { orgId: string; invoiceId: string; enrollmentId: string; now: Date },
): Promise<InvoiceSession[] | SessionsError> {
  const { orgId, invoiceId, enrollmentId } = input;
  const { rows: items } = await db.query(
    `select ii.period_month::text as period_month,
            bp.start_date::text as period_start, bp.end_date::text as period_end
       from public.invoice_items ii
       join public.invoices i on i.id = ii.invoice_id
       left join public.billing_periods bp on bp.id = ii.billing_period_id
      where i.org_id = $1::uuid and i.id = $2::uuid and ii.type = 'tuition'
        and ii.enrollment_id = $3::uuid`,
    [orgId, invoiceId, enrollmentId],
  );
  const tuition = items as Array<{
    period_month: string | null;
    period_start: string | null;
    period_end: string | null;
  }>;
  if (tuition.length === 0) return 'no-tuition';
  if (tuition.length > 1) return 'multi-period';
  const t = tuition[0]!;
  const period: DateRange | null = t.period_month
    ? monthRange(t.period_month)
    : t.period_start && t.period_end
      ? { start: t.period_start, end: t.period_end }
      : null;
  if (!period) return 'no-period';

  const { rows } = await db.query(
    `select s.id, s.session_date::text as d, to_char(s.start_time, 'HH24:MI') as t,
            (s.session_date + s.start_time) > ($3::timestamptz at time zone 'Asia/Taipei') as future,
            (select ar.status::text from public.attendance_records ar
              where ar.event_id = s.event_id and ar.student_id = e.student_id and ar.org_id = e.org_id
              limit 1) as att,
            w.id as waiver_id, w.amount as waiver_amount, w.source::text as waiver_source
       from public.enrollments e
       join public.sessions s on s.class_id = e.class_id and s.org_id = e.org_id
        and s.session_date between greatest(e.effective_from, $4::date)
                               and least(coalesce(e.effective_to, $5::date), $5::date)
       left join public.session_waivers w on w.enrollment_id = e.id and w.session_id = s.id
      where e.org_id = $1::uuid and e.id = $2::uuid and s.status <> 'cancelled'
        and s.makeup_for_session_id is null
      order by s.session_date, s.start_time`,
    [orgId, enrollmentId, input.now.toISOString(), period.start, period.end],
  );
  if (rows.length === 0) return 'no-sessions';
  const sessions = (
    rows as Array<{
      id: string;
      d: string;
      t: string;
      future: boolean;
      att: string | null;
      waiver_id: string | null;
      waiver_amount: number | null;
      waiver_source: string | null;
    }>
  ).map((r) => ({
    id: r.id,
    date: r.d,
    startTime: r.t,
    state: (r.att === 'present'
      ? 'attended'
      : r.future
        ? 'future'
        : r.att === 'absent' || r.att === 'on_leave'
          ? r.att
          : 'open') as SessionState,
    waiver: r.waiver_id
      ? { id: r.waiver_id, amount: r.waiver_amount ?? 0, source: r.waiver_source ?? '' }
      : null,
  }));
  const suspended = await suspendedSessionsForRefund(db, {
    orgId,
    enrollmentId,
    sessionIds: sessions.map((s) => s.id),
  });
  return sessions.map((s) => ({ ...s, suspended: suspended.get(s.id) ?? 'none' }));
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
 * 帳單作廢而不重開：上面的少收一起取消（#3434，擁有者 12-27 方向；重開帳單後財務再填）——
 * 金額大於 0 的列刪掉（負明細留在作廢的帳單上當紀錄），0 元的「問過、決定照收」留著。
 * 作廢的每一處都走這支（void-invoice、remove-enrollment、#3431 的 markVoided）；重開的不走這支，
 * 少收明細照抄到新單（void-invoice reopenInvoice）。
 * 堂數制的列不該走到這裡（單純作廢有堂數包會被擋、移除報名刪包時 cascade）：遇到就丟錯，不默默刪。
 */
export async function cancelWaiversOnVoid(
  db: Queryable,
  input: { orgId: string; invoiceIds: readonly string[] },
): Promise<void> {
  if (input.invoiceIds.length === 0) return;
  const { rows: packs } = await db.query(
    `select 1 from public.session_waivers
      where org_id = $1::uuid and invoice_id = any($2::uuid[]) and session_pack_id is not null limit 1`,
    [input.orgId, input.invoiceIds],
  );
  if (packs.length > 0)
    throw new Error('作廢不重開的帳單上有堂數制的不收列（應先被 HAS_SESSION_PACK 擋下）');
  await db.query(
    `delete from public.session_waivers
      where org_id = $1::uuid and invoice_id = any($2::uuid[]) and amount > 0`,
    [input.orgId, input.invoiceIds],
  );
}

/** 作廢不重開會取消的少收（視窗寫「之前少收的 750 也會取消」）：少收的負明細扣掉補收回來的 */
export async function waivedOnInvoice(
  db: Queryable,
  input: { orgId: string; invoiceIds: readonly string[] },
): Promise<number> {
  const { rows } = await db.query(
    `select coalesce(-sum(ii.amount), 0)::int as n from public.invoice_items ii
       join public.invoices i on i.id = ii.invoice_id
      where i.org_id = $1::uuid and ii.invoice_id = any($2::uuid[]) and ii.waiver_role is not null`,
    [input.orgId, input.invoiceIds],
  );
  return (rows[0] as { n: number }).n;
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
 * 明細標 waiver_role='recharge'：作廢重開照抄、不能改；算這班剩下的學費時算進去。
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
    `update public.session_waivers set amount = 0, recharged_at = now(), recharged_by = $3
      where org_id = $1::uuid and id = $2::uuid`,
    [input.orgId, input.waiverId, input.by],
  );
  return (ins.rows[0] as { id: string }).id;
}
