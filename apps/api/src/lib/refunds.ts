import type { PoolClient } from 'pg';

import type { Queryable } from './identity-sql';
import { checkRevoke, REVOKE_BLOCK_MESSAGE } from './refund-revoke';
import { countDeductedSessions } from './session-pack';
import { attendanceStatusesViaSql } from './session-pack-sql';
import {
  invoicePricing,
  wholeShares,
  type PricedSession,
  type PricingError,
} from './session-waivers';
import { recordPaymentInTx } from './record-payment';

/**
 * 退費先問原因、金額由系統算（#3434 R22，擁有者 2026-12-26 定案；#3245「R22 細節」）。
 *
 * 試算（preview）與送出（commit）走同一支 `planRefund`：送出時在鎖住帳單之後重算，不吃前端的數字。
 * - overpaid 只退多繳（退完仍繳清）：不問原因，金額＝多繳的全部。
 * - withdrawn／class_ended 已經結束的報名：不問 1、2，直接退多繳的。
 * - sessions 還會來、有幾堂不收：勾堂（月繳、期繳）或填退幾堂（堂數制），寫「不收」紀錄。
 * - item 退教材、雜項或餐費：教材雜項整項退；餐費只退還沒吃的，連訂餐一起取消。
 * - mistake 收錯了：已收的全退，帳單回到原應繳。
 * 「不來了」不在這裡：前端開退班視窗（#3429）。帳單分校範圍由路由先查。
 */

export type RefundReason =
  'overpaid' | 'withdrawn' | 'class_ended' | 'sessions' | 'item' | 'mistake';

export interface RefundRequest {
  readonly reason: RefundReason;
  /** 一張帳單有好幾班時先選班；只有一班時可省略 */
  readonly enrollmentId?: string | null;
  readonly sessionIds?: readonly string[];
  /** 勾了請假、缺席那幾堂要填原因：sessionId → 原因 */
  readonly sessionNotes?: Readonly<Record<string, string>>;
  readonly packCount?: number;
  readonly itemId?: string;
}

export interface RefundLine {
  readonly label: string;
  readonly amount: number;
}

export interface WaiverWrite {
  readonly sessionId: string | null;
  readonly packId: string | null;
  readonly packCount: number | null;
  readonly amount: number;
  readonly whole: boolean;
  readonly reason: string | null;
  /** 已經有列（部分免或 0）：補高到 amount，delta＝補了多少 */
  readonly topup: {
    readonly waiverId: string;
    readonly delta: number;
    readonly wasWhole: boolean;
  } | null;
}

export interface RefundPlan {
  readonly reason: RefundReason;
  readonly enrollmentId: string | null;
  /** 帳單現在應繳 */
  readonly total: number;
  readonly netPaid: number;
  /** 這次帳單減多少 */
  readonly lowerBy: number;
  /** 這次退多少（0＝只減帳單，「這次不會退錢」） */
  readonly refund: number;
  readonly lines: readonly RefundLine[];
  readonly waivers: readonly WaiverWrite[];
  readonly lowerItem: {
    readonly id: string;
    readonly amount: number;
    readonly misc: boolean;
    /** 退的負明細掛在原明細那一班（講義沒掛班就不掛），退班結算才不會把它當這班的折扣 */
    readonly enrollmentId: string | null;
  } | null;
  readonly meals: ReadonlyArray<{
    readonly id: string;
    readonly itemId: string | null;
    readonly price: number;
    readonly date: string;
  }>;
}

export type RefundError =
  | 'not-found'
  | 'voided'
  | 'pick-enrollment'
  | 'not-overpaid'
  | 'overpaid-only'
  | 'ended'
  | 'still-enrolled'
  | 'nothing-paid'
  | 'nothing-picked'
  | 'session-not-pickable'
  | 'session-class-cancel'
  | 'note-required'
  | 'pack-exceeds'
  | 'item-not-refundable'
  | 'stale'
  | PricingError;

interface InvoiceHead {
  readonly total: number;
  readonly netPaid: number;
  readonly voided: boolean;
  readonly enrollments: readonly string[];
}

async function readHead(
  db: Queryable,
  orgId: string,
  invoiceId: string,
): Promise<InvoiceHead | null> {
  const { rows } = await db.query(
    `select i.voided_at is not null as voided,
            coalesce((select sum(ii.amount) from public.invoice_items ii where ii.invoice_id = i.id), 0)::int as total,
            coalesce((select sum(case when p.kind = 'refund' then -p.amount else p.amount end)
                        from public.payment_records p where p.invoice_id = i.id), 0)::int as net_paid,
            coalesce((select array_agg(distinct ii.enrollment_id) from public.invoice_items ii
                       where ii.invoice_id = i.id and ii.enrollment_id is not null
                         and ii.type in ('tuition', 'session_pack')), '{}') as enrollments
       from public.invoices i where i.org_id = $1::uuid and i.id = $2::uuid`,
    [orgId, invoiceId],
  );
  const r = rows[0] as
    { voided: boolean; total: number; net_paid: number; enrollments: string[] } | undefined;
  return r
    ? { total: r.total, netPaid: r.net_paid, voided: r.voided, enrollments: r.enrollments }
    : null;
}

const money = (n: number) => n.toLocaleString('en-US');

/** 這筆報名已經結束了沒：退班＝withdrawn；上到結束日之後＝class_ended；還在＝null */
async function endedAs(
  db: Queryable,
  orgId: string,
  enrollmentId: string,
  today: string,
): Promise<'withdrawn' | 'class_ended' | null> {
  const { rows } = await db.query(
    `select status::text as status, effective_to::text as effective_to from public.enrollments
      where org_id = $1::uuid and id = $2::uuid`,
    [orgId, enrollmentId],
  );
  const e = rows[0] as { status: string; effective_to: string | null } | undefined;
  if (!e) return null;
  if (e.status === 'withdrawal') return 'withdrawn';
  // ponytail: 「因班級結束而結束」待 #3459 enrollment_end_snapshots；先用結束日已過判斷
  return e.effective_to && e.effective_to < today ? 'class_ended' : null;
}

export async function planRefund(
  db: Queryable,
  input: { orgId: string; invoiceId: string; request: RefundRequest; today: string; now: Date },
): Promise<RefundPlan | RefundError> {
  const { orgId, invoiceId, request } = input;
  const head = await readHead(db, orgId, invoiceId);
  if (!head) return 'not-found';
  if (head.voided) return 'voided';
  const enrollmentId =
    request.enrollmentId ?? (head.enrollments.length === 1 ? head.enrollments[0]! : null);
  if (head.enrollments.length > 1 && !enrollmentId) return 'pick-enrollment';
  if (enrollmentId && !head.enrollments.includes(enrollmentId)) return 'pick-enrollment';
  const overpaid = head.netPaid - head.total;
  const ended = enrollmentId ? await endedAs(db, orgId, enrollmentId, input.today) : null;
  const base = {
    enrollmentId,
    total: head.total,
    netPaid: head.netPaid,
    waivers: [],
    lowerItem: null,
    meals: [],
  };

  switch (request.reason) {
    case 'overpaid':
    case 'withdrawn':
    case 'class_ended': {
      if (overpaid <= 0) return 'not-overpaid';
      const reason: RefundReason =
        request.reason === 'overpaid' ? 'overpaid' : (ended ?? 'overpaid');
      if (request.reason !== 'overpaid' && !ended) return 'still-enrolled';
      return {
        ...base,
        reason,
        lowerBy: 0,
        refund: overpaid,
        lines: [{ label: `多繳的 ${money(overpaid)} 元全部退回`, amount: overpaid }],
      };
    }
    case 'mistake': {
      if (head.netPaid <= 0) return 'nothing-paid';
      return {
        ...base,
        reason: 'mistake',
        lowerBy: 0,
        refund: head.netPaid,
        lines: [
          {
            label: `已收的 ${money(head.netPaid)} 元全部退回，帳單回到該繳的金額`,
            amount: head.netPaid,
          },
        ],
      };
    }
    case 'item':
      if (overpaid > 0) return 'overpaid-only';
      return planItem(db, { ...input, head, base });
    case 'sessions': {
      if (overpaid > 0) return 'overpaid-only';
      if (!enrollmentId) return 'pick-enrollment';
      if (ended) return 'ended';
      return request.packCount !== undefined
        ? planPack(db, { ...input, head, enrollmentId, count: request.packCount })
        : planSessions(db, { ...input, head, enrollmentId });
    }
  }
}

const refundOf = (head: InvoiceHead, lowerBy: number) =>
  Math.max(0, head.netPaid - (head.total - lowerBy));

async function planSessions(
  db: Queryable,
  input: {
    orgId: string;
    invoiceId: string;
    request: RefundRequest;
    now: Date;
    head: InvoiceHead;
    enrollmentId: string;
  },
): Promise<RefundPlan | RefundError> {
  const { request, head, enrollmentId } = input;
  const picked = new Set(request.sessionIds ?? []);
  if (picked.size === 0) return 'nothing-picked';
  const pricing = await invoicePricing(db, { ...input, enrollmentId });
  if (typeof pricing === 'string') return pricing;
  const byId = new Map(pricing.sessions.map((s) => [s.id, s]));
  for (const id of picked) {
    const s = byId.get(id);
    if (s?.waiver?.source === 'class_cancel') return 'session-class-cancel';
    if (!s || !pickable(s)) return 'session-not-pickable';
    if ((s.state === 'absent' || s.state === 'on_leave') && !request.sessionNotes?.[id]?.trim()) {
      return 'note-required';
    }
  }
  const already = pricing.sessions.filter((s) => s.waiver?.whole && s.waiver.amount > 0).length;
  const chosen = pricing.sessions.filter((s) => picked.has(s.id));
  const shares = wholeShares(pricing.fee, pricing.denominator, already, chosen.length);
  const all: WaiverWrite[] = chosen.map((s, i) => {
    const full = shares[i]!;
    const note = request.sessionNotes?.[s.id]?.trim() || null;
    return s.waiver
      ? {
          sessionId: s.id,
          packId: null,
          packCount: null,
          amount: full,
          whole: true,
          reason: note,
          // 部分不收的金額可能因四捨五入等於或超過這堂的份額：差額夾到 0（計畫席讀 diff 第 3 題）
          topup: {
            waiverId: s.waiver.id,
            delta: Math.max(0, full - s.waiver.amount),
            wasWhole: s.waiver.whole,
          },
        }
      : {
          sessionId: s.id,
          packId: null,
          packCount: null,
          amount: full,
          whole: true,
          reason: note,
          topup: null,
        };
  });
  // 差額 0 的不寫也不列：試算與寫入同一份
  // 退的總額以「淨學費 − 已經不收的」為上限（#3434 二讀第 3 點）：不收之後又加折扣、或補收過再勾，
  // 照每堂份額算會超過剩下的學費
  const waivedSoFar = pricing.sessions.reduce((n, s) => n + (s.waiver?.amount ?? 0), 0);
  const waivers = capWaivers(all, pricing.fee - waivedSoFar);
  if (waivers.length === 0) return 'nothing-picked';
  const lowerBy = waivers.reduce((n, w) => n + lowerOf(w), 0);
  const dateOf = new Map(chosen.map((s) => [s.id, s.date]));
  return {
    reason: 'sessions',
    enrollmentId,
    total: head.total,
    netPaid: head.netPaid,
    lowerBy,
    refund: refundOf(head, lowerBy),
    lines: waivers.map((w) => ({
      label: `${dateOf.get(w.sessionId!)} 那堂不收`,
      amount: lowerOf(w),
    })),
    waivers,
    lowerItem: null,
    meals: [],
  };
}

const lowerOf = (w: WaiverWrite) => (w.topup ? w.topup.delta : w.amount);

/** 從最後一列往前削到不超過 cap；削到 0 的不寫也不列（試算與寫入同一份） */
function capWaivers(list: readonly WaiverWrite[], cap: number): WaiverWrite[] {
  let over = list.reduce((n, w) => n + lowerOf(w), 0) - Math.max(0, cap);
  const out = [...list];
  for (let i = out.length - 1; i >= 0 && over > 0; i--) {
    const w = out[i]!;
    const cut = Math.min(over, lowerOf(w));
    over -= cut;
    out[i] = w.topup
      ? { ...w, amount: w.amount - cut, topup: { ...w.topup, delta: w.topup.delta - cut } }
      : { ...w, amount: w.amount - cut };
  }
  return out.filter((w) => lowerOf(w) > 0);
}

/**
 * 出席的、還沒到的不能勾；已經整堂免了的也不能（部分免、決定照收的可以再勾，補到全額）。
 * 停課的（不管退了沒、金額多少）到停課名單改，同補收的擋法
 */
export const pickable = (s: PricedSession): boolean =>
  s.waiver?.source !== 'class_cancel' &&
  s.state !== 'attended' &&
  s.state !== 'future' &&
  !(s.waiver && s.waiver.whole && s.waiver.amount > 0);

/** 這張帳單上這班的堂數包，還剩幾堂可退（先買的先用；從最後買的那包收回，所以倒過來排） */
async function packCandidates(
  db: Queryable,
  orgId: string,
  invoiceId: string,
  enrollmentId: string,
) {
  const { rows } = await db.query(
    `select sp.id, sp.purchased_count, sp.released_count, sp.invoice_item_id, ii.amount::int as amount,
            e.class_id, e.student_id, c.leave_deducts_session
       from public.session_packs sp
       join public.enrollments e on e.id = sp.enrollment_id
       join public.classes c on c.id = e.class_id
       left join public.invoice_items ii on ii.id = sp.invoice_item_id
      where sp.org_id = $1::uuid and sp.enrollment_id = $2::uuid
      order by sp.purchased_at, sp.created_at, sp.id`,
    [orgId, enrollmentId],
  );
  const packs = rows as Array<{
    id: string;
    purchased_count: number;
    released_count: number;
    invoice_item_id: string | null;
    amount: number | null;
    class_id: string;
    student_id: string;
    leave_deducts_session: boolean;
  }>;
  const mine = packs.filter((p) => p.amount !== null);
  if (mine.length === 0) return null;
  const first = packs[0]!;
  const statuses = await attendanceStatusesViaSql(db, {
    orgId,
    classId: first.class_id,
    studentId: first.student_id,
  });
  // 先買的先用：用掉的從最早那包扣起，剩下的從最後買的那包收回
  let used = countDeductedSessions(statuses, first.leave_deducts_session);
  const left = packs.map((p) => {
    const usable = p.purchased_count - p.released_count;
    const u = Math.min(used, usable);
    used -= u;
    return { ...p, left: usable - u };
  });
  const onThis = left.filter((p) => p.invoice_item_id && p.amount !== null);
  const { rows: onInvoice } = await db.query(
    `select id from public.invoice_items where invoice_id = $1::uuid and type = 'session_pack'`,
    [invoiceId],
  );
  const items = new Set((onInvoice as Array<{ id: string }>).map((r) => r.id));
  const billed = onThis.filter((p) => items.has(p.invoice_item_id!));
  // 跟著這班的折扣／補收要攤進每包的金額（#3434 二讀）：照原價退會多退。
  // 沒指名的只在這張只有這班時算這班的（同 invoicePricing）；不收、退費寫的明細不算
  const { rows: adj } = await db.query(
    `select coalesce(sum(ii.amount), 0)::int as d from public.invoice_items ii
      where ii.invoice_id = $1::uuid and ii.type = 'adjustment'
        and ii.waiver_role is null and ii.refund_action_id is null
        and (ii.enrollment_id = $2::uuid
             or (ii.enrollment_id is null and not exists (
                   select 1 from public.invoice_items o
                    where o.invoice_id = $1::uuid and o.enrollment_id is not null
                      and o.enrollment_id <> $2::uuid and o.type <> 'adjustment')))`,
    [invoiceId, enrollmentId],
  );
  const gross = billed.reduce((n, p) => n + p.amount!, 0);
  const net = Math.max(0, gross + (adj[0] as { d: number }).d);
  // 累計差分攤：加總剛好等於淨額
  let cum = 0;
  const priced = billed.map((p) => {
    const before = gross > 0 ? Math.round((net * cum) / gross) : 0;
    cum += p.amount!;
    const after = gross > 0 ? Math.round((net * cum) / gross) : 0;
    return { ...p, amount: after - before };
  });
  // 這班的堂數包在這張已經不收多少（上限＝淨額 − 這個）
  const { rows: w } = await db.query(
    `select coalesce(sum(amount), 0)::int as w from public.session_waivers
      where invoice_id = $1::uuid and enrollment_id = $2::uuid and session_pack_id is not null`,
    [invoiceId, enrollmentId],
  );
  const waived = (w[0] as { w: number }).w;
  return priced.reverse().map((p) => ({ ...p, net, waived }));
}

const packLeftFee = (candidates: ReadonlyArray<{ net: number; waived: number }>) =>
  candidates.length > 0 ? candidates[0]!.net - candidates[0]!.waived : 0;

async function planPack(
  db: Queryable,
  input: {
    orgId: string;
    invoiceId: string;
    head: InvoiceHead;
    enrollmentId: string;
    count: number;
  },
): Promise<RefundPlan | RefundError> {
  const { orgId, invoiceId, head, enrollmentId, count } = input;
  if (!Number.isInteger(count) || count <= 0) return 'nothing-picked';
  const candidates = await packCandidates(db, orgId, invoiceId, enrollmentId);
  if (!candidates) return 'no-tuition';
  const remaining = candidates.reduce((n, p) => n + p.left, 0);
  if (count > remaining) return 'pack-exceeds';
  let need = count;
  const waivers: WaiverWrite[] = [];
  for (const p of candidates) {
    if (need === 0) break;
    const take = Math.min(need, p.left);
    if (take === 0) continue;
    need -= take;
    const amount = wholeShares(p.amount!, p.purchased_count, p.released_count, take).reduce(
      (a, b) => a + b,
      0,
    );
    waivers.push({
      sessionId: null,
      packId: p.id,
      packCount: take,
      amount,
      whole: true,
      reason: null,
      topup: null,
    });
  }
  const capped = capWaivers(waivers, packLeftFee(candidates));
  if (capped.length === 0) return 'nothing-picked';
  const lowerBy = capped.reduce((n, w) => n + w.amount, 0);
  return {
    reason: 'sessions',
    enrollmentId,
    total: head.total,
    netPaid: head.netPaid,
    lowerBy,
    refund: refundOf(head, lowerBy),
    lines: [{ label: `退 ${count} 堂`, amount: lowerBy }],
    waivers: capped,
    lowerItem: null,
    meals: [],
  };
}

const itemRefunded = async (db: Queryable, orgId: string, itemId: string) =>
  (
    await db.query(
      `select 1 from public.refund_actions
        where org_id = $1::uuid and invoice_item_id = $2::uuid and revoked_at is null limit 1`,
      [orgId, itemId],
    )
  ).rows.length > 0;

async function planItem(
  db: Queryable,
  input: {
    orgId: string;
    invoiceId: string;
    request: RefundRequest;
    today: string;
    head: InvoiceHead;
    base: { enrollmentId: string | null };
  },
): Promise<RefundPlan | RefundError> {
  const { orgId, invoiceId, request, head, today } = input;
  if (!request.itemId) return 'nothing-picked';
  const { rows } = await db.query(
    `select ii.id, ii.type::text as type, ii.amount::int as amount, ii.note, ii.enrollment_id
       from public.invoice_items ii join public.invoices i on i.id = ii.invoice_id
      where i.org_id = $1::uuid and i.id = $2::uuid and ii.id = $3::uuid`,
    [orgId, invoiceId, request.itemId],
  );
  const item = rows[0] as
    | {
        id: string;
        type: string;
        amount: number;
        note: string | null;
        enrollment_id: string | null;
      }
    | undefined;
  if (!item || item.amount <= 0) return 'item-not-refundable';
  if (item.type === 'misc') {
    // 原明細金額不變（退的是另一筆負明細）：沒撤回的退過一次就不能再退（計畫席讀 diff 第 1 題）
    if (await itemRefunded(db, orgId, item.id)) return 'item-not-refundable';
    return {
      reason: 'item',
      enrollmentId: input.base.enrollmentId,
      total: head.total,
      netPaid: head.netPaid,
      lowerBy: item.amount,
      refund: refundOf(head, item.amount),
      lines: [{ label: `${item.note ?? '雜項'}整項退`, amount: item.amount }],
      waivers: [],
      lowerItem: { id: item.id, amount: item.amount, misc: true, enrollmentId: item.enrollment_id },
      meals: [],
    };
  }
  if (item.type !== 'meal') return 'item-not-refundable';
  // 只能退還沒吃的：明天以後的餐，連訂餐一起取消
  const { rows: meals } = await db.query(
    `select id, meal_date::text as date, unit_price::int as price from public.meal_records
      where org_id = $1::uuid and invoice_item_id = $2::uuid and ordered and chargeable
        and meal_date > $3::date
      order by meal_date`,
    [orgId, item.id, today],
  );
  const list = meals as Array<{ id: string; date: string; price: number }>;
  if (list.length === 0) return 'item-not-refundable';
  const lowerBy = list.reduce((n, m) => n + m.price, 0);
  return {
    reason: 'item',
    enrollmentId: input.base.enrollmentId,
    total: head.total,
    netPaid: head.netPaid,
    lowerBy,
    refund: refundOf(head, lowerBy),
    lines: list.map((m) => ({ label: `${m.date} 的餐取消`, amount: m.price })),
    waivers: [],
    lowerItem: null,
    meals: list.map((m) => ({ ...m, itemId: item.id })),
  };
}

export type CommitRefundResult =
  | { readonly status: 'done'; readonly actionId: string; readonly plan: RefundPlan }
  | { readonly status: 'error'; readonly error: RefundError };

/** 送出：鎖帳單 → 重算 → 寫「不收」與負明細、取消餐、記退費（有錢才記）、退費動作 */
export async function commitRefundInTx(
  db: PoolClient,
  input: {
    orgId: string;
    userId: string;
    invoiceId: string;
    request: RefundRequest;
    method: string;
    paidAt: string;
    note: string | null;
    today: string;
    now: Date;
    /** 畫面上看到的金額：重算後不同＝視窗開著時有人改過帳，回 stale 不寫（同退班的 charge 比對） */
    expected: { lowerBy: number; refund: number };
  },
): Promise<CommitRefundResult> {
  const { orgId, invoiceId, userId } = input;
  await db.query('select 1 from public.invoices where id = $1 and org_id = $2 for update', [
    invoiceId,
    orgId,
  ]);
  const plan = await planRefund(db, input);
  if (typeof plan === 'string') return { status: 'error', error: plan };
  if (plan.lowerBy !== input.expected.lowerBy || plan.refund !== input.expected.refund) {
    return { status: 'error', error: 'stale' };
  }
  if (plan.enrollmentId) {
    await db.query('select 1 from public.enrollments where id = $1 and org_id = $2 for update', [
      plan.enrollmentId,
      orgId,
    ]);
  }

  let paymentId: string | null = null;
  if (plan.refund > 0) {
    const r = await recordPaymentInTx(db, {
      orgId,
      userId,
      invoiceId,
      kind: 'refund',
      amount: plan.refund,
      method: input.method,
      paidAt: input.paidAt,
      proofPath: null,
      note: input.note,
      today: input.today,
    });
    if (r.status !== 'done')
      return { status: 'error', error: r.status === 'voided' ? 'voided' : 'not-found' };
    paymentId = r.paymentId;
  }
  const { rows: act } = await db.query<{ id: string }>(
    `insert into public.refund_actions
       (org_id, invoice_id, enrollment_id, reason, payment_id, amount, note, created_by, invoice_item_id,
        after_withdrawal)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9,
             coalesce((select status = 'withdrawal' from public.enrollments where id = $3), false))
     returning id`,
    [
      orgId,
      invoiceId,
      plan.enrollmentId,
      plan.reason,
      paymentId,
      plan.refund,
      input.note,
      userId,
      plan.lowerItem?.id ?? plan.meals[0]?.itemId ?? null,
    ],
  );
  const actionId = act[0]!.id;

  const label = `退費不收（${plan.lines.map((l) => l.label).join('、')}）`;
  const fresh = plan.waivers.filter((w) => !w.topup);
  if (fresh.length > 0) {
    const sum = fresh.reduce((n, w) => n + w.amount, 0);
    const { rows: it } = await db.query<{ id: string }>(
      `insert into public.invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role, refund_action_id)
       values ($1, $2, 'adjustment', $3, $4, 'waive', $5) returning id`,
      [invoiceId, plan.enrollmentId, -sum, label, actionId],
    );
    for (const w of fresh) {
      await db.query(
        `insert into public.session_waivers (org_id, enrollment_id, session_id, session_pack_id, pack_count,
                                             source, amount, whole, invoice_id, adjustment_item_id,
                                             refund_action_id, reason, created_by)
         values ($1, $2, $3, $4, $5, 'refund', $6, $7, $8, $9, $10, $11, $12)`,
        [
          orgId,
          plan.enrollmentId,
          w.sessionId,
          w.packId,
          w.packCount,
          w.amount,
          w.whole,
          invoiceId,
          it[0]!.id,
          actionId,
          w.reason,
          userId,
        ],
      );
      if (w.packId) {
        await db.query(
          'update public.session_packs set released_count = released_count + $3 where id = $1 and org_id = $2',
          [w.packId, orgId, w.packCount],
        );
      }
    }
  }
  const topups = plan.waivers.filter((w) => w.topup && w.topup.delta > 0);
  if (topups.length > 0) {
    const delta = topups.reduce((n, w) => n + w.topup!.delta, 0);
    const { rows: it } = await db.query<{ id: string }>(
      `insert into public.invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role, refund_action_id)
       values ($1, $2, 'adjustment', $3, $4, 'topup', $5) returning id`,
      [invoiceId, plan.enrollmentId, -delta, `${label}：補免`, actionId],
    );
    const record = [];
    for (const w of topups) {
      await db.query(
        // 問過照收（0）的那列原本沒有明細可指：補高後指向這筆補免，撤回時再放掉
        `update public.session_waivers set amount = amount + $3, whole = true,
                adjustment_item_id = coalesce(adjustment_item_id, $4)
          where id = $1 and org_id = $2`,
        [w.topup!.waiverId, orgId, w.topup!.delta, it[0]!.id],
      );
      record.push({
        waiverId: w.topup!.waiverId,
        delta: w.topup!.delta,
        wasWhole: w.topup!.wasWhole,
        itemId: it[0]!.id,
      });
    }
    await db.query('update public.refund_actions set waiver_topups = $2::jsonb where id = $1', [
      actionId,
      JSON.stringify(record),
    ]);
  }
  if (plan.lowerItem) {
    await db.query(
      `insert into public.invoice_items (invoice_id, enrollment_id, type, amount, note, refund_action_id)
       values ($1, $2, 'adjustment', $3, $4, $5)`,
      [invoiceId, plan.lowerItem.enrollmentId, -plan.lowerItem.amount, label, actionId],
    );
  }
  if (plan.meals.length > 0) {
    await db.query(
      `update public.meal_records set ordered = false, invoice_item_id = null
        where org_id = $1::uuid and id = any($2::uuid[])`,
      [orgId, plan.meals.map((m) => m.id)],
    );
    await db.query('update public.invoice_items set amount = amount - $2 where id = $1', [
      plan.meals[0]!.itemId,
      plan.lowerBy,
    ]);
    await db.query('update public.refund_actions set meals = $2::jsonb where id = $1', [
      actionId,
      JSON.stringify(plan.meals),
    ]);
  }
  return { status: 'done', actionId, plan };
}

export interface RefundOptions {
  readonly total: number;
  readonly netPaid: number;
  readonly overpaid: number;
  readonly enrollments: ReadonlyArray<{
    readonly id: string;
    readonly studentName: string;
    readonly className: string;
    readonly pack: boolean;
  }>;
  readonly enrollmentId: string | null;
  readonly ended: 'withdrawn' | 'class_ended' | null;
  readonly sessions: ReadonlyArray<{
    readonly id: string;
    readonly date: string;
    readonly startTime: string;
    readonly state: PricedSession['state'];
    readonly waivedAmount: number | null;
    readonly pickable: boolean;
    /** 停課的堂：視窗寫「停課的堂到停課名單改」 */
    readonly classCancel: boolean;
    readonly defaultOn: boolean;
    readonly keptBefore: boolean;
  }>;
  readonly pricingError: PricingError | null;
  readonly packRemaining: number | null;
  readonly items: ReadonlyArray<{
    readonly id: string;
    readonly type: 'misc' | 'meal';
    readonly label: string;
    readonly amount: number;
  }>;
  readonly actions: ReadonlyArray<{
    readonly id: string;
    readonly reason: RefundReason | 'transfer';
    readonly amount: number;
    readonly createdAt: string;
    readonly revokedAt: string | null;
    /** 撤不了的那句話（null＝可以撤；撤回過的也是 null，看 revokedAt） */
    readonly block: string | null;
  }>;
}

/** 退費視窗要的選項（讀，不寫）；撤回能不能按用 checkRevoke 同一支 */
export async function refundOptions(
  db: Queryable,
  input: {
    orgId: string;
    invoiceId: string;
    enrollmentId: string | null;
    today: string;
    now: Date;
  },
): Promise<RefundOptions | null> {
  const { orgId, invoiceId } = input;
  const head = await readHead(db, orgId, invoiceId);
  if (!head) return null;
  const { rows: ens } = await db.query(
    `select distinct e.id, st.name as student, c.name as class_name,
            bool_or(ii.type = 'session_pack') over (partition by e.id) as pack
       from public.invoice_items ii
       join public.enrollments e on e.id = ii.enrollment_id
       join public.students st on st.id = e.student_id
       join public.classes c on c.id = e.class_id
      where ii.invoice_id = $1::uuid and ii.type in ('tuition', 'session_pack')`,
    [invoiceId],
  );
  const enrollments = (
    ens as Array<{ id: string; student: string; class_name: string; pack: boolean }>
  ).map((e) => ({ id: e.id, studentName: e.student, className: e.class_name, pack: e.pack }));
  const enrollmentId = input.enrollmentId ?? (enrollments.length === 1 ? enrollments[0]!.id : null);
  const ended = enrollmentId ? await endedAs(db, orgId, enrollmentId, input.today) : null;
  const picked = enrollments.find((e) => e.id === enrollmentId);

  let sessions: RefundOptions['sessions'] = [];
  let pricingError: PricingError | null = null;
  let packRemaining: number | null = null;
  if (picked && !ended && !picked.pack) {
    const pricing = await invoicePricing(db, {
      orgId,
      invoiceId,
      enrollmentId: picked.id,
      now: input.now,
    });
    if (typeof pricing === 'string') pricingError = pricing;
    else {
      // 下一堂整堂不收的份額：部分不收已經到這個數的，補不出差額，不給勾
      const already = pricing.sessions.filter((s) => s.waiver?.whole && s.waiver.amount > 0).length;
      const next = wholeShares(pricing.fee, pricing.denominator, already, 1)[0] ?? 0;
      const canPick = (s: PricedSession) => pickable(s) && !(s.waiver && s.waiver.amount >= next);
      sessions = pricing.sessions.map((s) => ({
        id: s.id,
        date: s.date,
        startTime: s.startTime,
        state: s.state,
        waivedAmount: s.waiver ? s.waiver.amount : null,
        pickable: canPick(s),
        classCancel: s.waiver?.source === 'class_cancel',
        defaultOn: canPick(s) && s.suspended === 'default_on',
        keptBefore: s.suspended === 'kept',
      }));
    }
  }
  if (picked && !ended && picked.pack) {
    const candidates = await packCandidates(db, orgId, invoiceId, picked.id);
    packRemaining = (candidates ?? []).reduce((n, p) => n + p.left, 0);
  }

  const { rows: its } = await db.query(
    `select ii.id, ii.type::text as type, ii.amount::int as amount, ii.note,
            (select count(*)::int from public.meal_records m
              where m.invoice_item_id = ii.id and m.ordered and m.chargeable and m.meal_date > $2::date) as future_meals
       from public.invoice_items ii
      where ii.invoice_id = $1::uuid and ii.type in ('misc', 'meal') and ii.amount > 0
        and not (ii.type = 'misc' and exists (select 1 from public.refund_actions ra
                  where ra.invoice_item_id = ii.id and ra.revoked_at is null))
      order by ii.created_at, ii.id`,
    [invoiceId, input.today],
  );
  const items = (
    its as Array<{
      id: string;
      type: 'misc' | 'meal';
      amount: number;
      note: string | null;
      future_meals: number;
    }>
  )
    .filter((i) => i.type === 'misc' || i.future_meals > 0)
    .map((i) => ({
      id: i.id,
      type: i.type,
      label: i.type === 'meal' ? `餐費（還沒吃的 ${i.future_meals} 份）` : (i.note ?? '雜項'),
      amount: i.amount,
    }));

  const { rows: acts } = await db.query(
    `select id, reason::text as reason, amount, created_at::text as created_at, revoked_at::text as revoked_at
       from public.refund_actions where org_id = $1::uuid and invoice_id = $2::uuid
      order by created_at desc, id`,
    [orgId, invoiceId],
  );
  const actions = [];
  for (const a of acts as Array<{
    id: string;
    reason: RefundReason;
    amount: number;
    created_at: string;
    revoked_at: string | null;
  }>) {
    const checked = a.revoked_at
      ? { block: 'already-revoked' as const }
      : await checkRevoke(db, { orgId, invoiceId, actionId: a.id, lock: false });
    actions.push({
      id: a.id,
      reason: a.reason,
      amount: a.amount,
      createdAt: a.created_at,
      revokedAt: a.revoked_at,
      block:
        'block' in checked && checked.block !== 'already-revoked' && checked.block !== 'not-found'
          ? REVOKE_BLOCK_MESSAGE[checked.block]
          : null,
    });
  }
  return {
    total: head.total,
    netPaid: head.netPaid,
    overpaid: Math.max(0, head.netPaid - head.total),
    enrollments,
    enrollmentId,
    ended,
    sessions,
    pricingError,
    packRemaining,
    items,
    actions,
  };
}
