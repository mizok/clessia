import type { PoolClient } from 'pg';

import type { Queryable } from './identity-sql';
import { forStudent, isOwnTrial, periodSessions } from './period-sessions';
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

/** `cancelled` 停課沒補（到停課名單改）、`class_ended` 收班取消；這兩種不能勾 */
export type SessionState =
  'attended' | 'future' | 'absent' | 'on_leave' | 'open' | 'cancelled' | 'class_ended';

export interface InvoiceSession {
  readonly id: string;
  readonly date: string;
  readonly startTime: string;
  readonly state: SessionState;
  /** 已經有的「不收」列（金額 0＝問過、決定照收） */
  readonly waiver: { readonly id: string; readonly amount: number; readonly source: string } | null;
  /** 停權期間（預設勾；選過不退的不預設勾，由 #3455 接上） */
  readonly suspended: 'none' | 'default_on' | 'kept';
}

/** 列不出這期的堂：退費勾堂清單不給勾，金額照樣能填（擁有者 12-27） */
export type SessionsError = 'no-tuition' | 'multi-period' | 'no-period' | 'no-sessions';

/**
 * 這張帳單這班這期的堂（月繳、期繳），給退費勾「哪幾堂」當紀錄用；不算每堂多少錢。
 *
 * 這期的堂照 #3480 `periodSessions`（停課留著、調課照原本那天歸期、補課併一列、純加課不算）。
 */
export async function invoiceSessions(
  db: Queryable,
  input: {
    orgId: string;
    invoiceId: string;
    enrollmentId: string;
    now: Date;
    /** 退班試算用原本的結束日（預定退班期間報名的結束日是預定那天，之後的堂要列出來，#3477） */
    effectiveTo?: string | null;
  },
): Promise<InvoiceSession[] | SessionsError> {
  const { orgId, invoiceId, enrollmentId } = input;
  const { rows: items } = await db.query(
    `select ii.period_month::text as period_month,
            bp.start_date::text as period_start, bp.end_date::text as period_end,
            coalesce(ii.priced_at, i.created_at)::text as priced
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
    priced: string;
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

  const { rows: ens } = await db.query(
    `select class_id, student_id, effective_from::text as effective_from,
            effective_to::text as effective_to
       from public.enrollments where org_id = $1::uuid and id = $2::uuid`,
    [orgId, enrollmentId],
  );
  const e = ens[0] as
    | { class_id: string; student_id: string; effective_from: string; effective_to: string | null }
    | undefined;
  if (!e) return 'no-sessions';
  if (input.effectiveTo !== undefined) e.effective_to = input.effectiveTo;
  // 這期的堂用 #3480 的同一份（停課的也在，財務看得到）；只留報名期間內的（看實際那天，停課看原本那天）。
  // 期間外但這筆報名記過不收的也留（退班少收記到最後上課日之後的堂，退費視窗要補收得到，#3477 二讀）
  // 補課沒排他的（#3471）對他是停課沒補，不看別人補課那堂
  const all = (
    (await periodSessions(db, { orgId, classIds: [e.class_id], period })).get(e.class_id) ?? []
  ).map((p) => forStudent(p, e.student_id));
  const { rows: ws } = await db.query(
    `select id, session_id, amount, source::text as source from public.session_waivers
      where enrollment_id = $1::uuid and session_id = any($2::uuid[])`,
    [enrollmentId, all.map((p) => p.sessionId)],
  );
  const waiverOf = new Map(
    (ws as Array<{ id: string; session_id: string; amount: number; source: string }>).map((w) => [
      w.session_id,
      { id: w.id, amount: w.amount, source: w.source },
    ]),
  );
  const list = all.filter((p) => {
    const day = p.actualDate ?? p.originalDate;
    // 他的試聽不在這張的學費裡，沒有錢可以退（#3489）
    const trial = isOwnTrial(p.trials, { studentId: e.student_id, billedAt: t.priced });
    return (
      (!trial && day >= e.effective_from && (!e.effective_to || day <= e.effective_to)) ||
      waiverOf.has(p.sessionId)
    );
  });
  if (list.length === 0) return 'no-sessions';
  const taken = list.flatMap((p) => (p.takenSessionId ? [p.takenSessionId] : []));
  const { rows } = await db.query(
    `select s.id, (s.session_date + s.start_time) > ($3::timestamptz at time zone 'Asia/Taipei') as future,
            (select ar.status::text from public.attendance_records ar
              where ar.event_id = s.event_id and ar.student_id = $2::uuid and ar.org_id = s.org_id
              limit 1) as att
       from public.sessions s where s.org_id = $1::uuid and s.id = any($4::uuid[])`,
    [orgId, e.student_id, input.now.toISOString(), taken],
  );
  const facts = new Map(
    (rows as Array<{ id: string; future: boolean; att: string | null }>).map((r) => [r.id, r]),
  );
  const stateOf = (p: (typeof list)[number]): SessionState => {
    if (p.state === 'cancelled' || p.state === 'class_ended') return p.state;
    const f = p.takenSessionId ? facts.get(p.takenSessionId) : undefined;
    if (f?.att === 'present') return 'attended';
    if (f?.future) return 'future';
    return f?.att === 'absent' || f?.att === 'on_leave' ? f.att : 'open';
  };
  const sessions = list.map((p) => ({
    id: p.sessionId,
    date: p.actualDate ?? p.originalDate,
    startTime: p.startTime ?? '',
    state: stateOf(p),
    waiver: waiverOf.get(p.sessionId) ?? null,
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
 * 由 #3455 接上（計畫席 12-27 定案；#3477 不接這支）。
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
