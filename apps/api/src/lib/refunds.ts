import type { PoolClient } from 'pg';

import { TAKE_OVER_CLASS_END } from './cancelled-unmade';
import type { Queryable } from './identity-sql';
import { writeProofInTx } from './refund-proof';
import { checkRevoke, REVOKE_BLOCK_MESSAGE } from './refund-revoke';
import { countDeductedSessions } from './session-pack';
import { attendanceStatusesViaSql, packSince } from './session-pack-sql';
import {
  classFeeLeft,
  invoiceSessions,
  splitAmount,
  type InvoiceSession,
  type SessionsError,
} from './session-waivers';
import {
  activatePendingOnInvoice,
  completeRequestsOnInvoice,
  recordPaymentInTx,
  type ActivatedRow,
  type ChangedRow,
} from './record-payment';
import { refundOf } from '@clessia/refund-rules';

/**
 * 退費先問原因、少收多少由財務填（#3434 R22；擁有者 2026-12-27：「給齊課堂資訊條件、學生上課的狀況，
 * 讓有財務管理權限的人自己決定」）。系統只做減法：退錢＝已繳 −（應收 − 少收），小於 0 就是 0。
 *
 * 試算（preview）與送出（commit）走同一支 `planRefund`：送出時鎖住帳單、比對應收已繳後重算。
 * - overpaid 只退多繳（退完仍繳清）：不問原因，金額＝多繳的全部。
 * - withdrawn／class_ended 已經結束的報名退多繳的。
 * - sessions 少收：填金額（不超過這班在這張帳單剩下的學費）；勾哪幾堂選填、只當紀錄（平均記到勾的堂，
 *   給撤回、補收用）。堂數制填退幾堂＋退多少錢。已退班、班結束的也能填。
 * - item 退教材、雜項填金額（上限那項）；餐費只退還沒吃的，照單價，連訂餐一起取消。
 * - mistake 收錯了：已收的全退，帳單回到原應繳。
 * 帳單分校範圍由路由先查。
 */

export type RefundReason =
  'overpaid' | 'withdrawn' | 'class_ended' | 'sessions' | 'item' | 'mistake';

/** 這三種要寫原因（財務自己填的金額、退哪一項、收錯了，之後才查得回來）；退多繳的不問（#3434 規格第 2 點） */
export const NOTE_REQUIRED: ReadonlySet<RefundReason> = new Set(['sessions', 'item', 'mistake']);

export interface RefundRequest {
  readonly reason: RefundReason;
  /** 一張帳單有好幾班時先選班；只有一班時可省略 */
  readonly enrollmentId?: string | null;
  /** 選填：哪幾堂不收（只當紀錄） */
  readonly sessionIds?: readonly string[];
  /** 選填：勾的堂各寫一句原因 */
  readonly sessionNotes?: Readonly<Record<string, string>>;
  readonly packCount?: number;
  readonly itemId?: string;
  /** 少收多少（已繳清＝退多少）：sessions、堂數制、教材雜項要填 */
  readonly amount?: number;
}

export interface RefundLine {
  readonly label: string;
  readonly amount: number;
}

export interface WaiverWrite {
  readonly sessionId: string | null;
  readonly packId: string | null;
  readonly packCount: number | null;
  /** 填的總額平均分到這列（splitAmount），不是每堂單價 */
  readonly amount: number;
  readonly reason: string | null;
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
  | 'still-enrolled'
  | 'nothing-paid'
  | 'nothing-picked'
  | 'amount-required'
  | 'amount-exceeds'
  | 'pack-count-required'
  | 'session-not-pickable'
  | 'session-class-cancel'
  | 'note-required'
  /** 金額比勾的堂數（堂數制：退的堂數）少：會有堂分到 0＝「問過照收」，之後勾不了也補收不了 */
  | 'amount-too-small'
  /** 餐費明細改過（重開改低）：照單價退會比明細多、明細變負（#3434 二讀） */
  | 'meal-over-item'
  | 'pack-exceeds'
  | 'item-not-refundable'
  | 'stale'
  | 'no-tuition';

interface InvoiceHead {
  readonly total: number;
  readonly netPaid: number;
  readonly voided: boolean;
  readonly enrollments: readonly string[];
}

export async function readHead(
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
    `select e.status::text as status, e.effective_to::text as effective_to,
            coalesce(x.status <> 'withdrawal', false) as with_class
       from public.enrollments e
       left join public.enrollment_end_snapshots x on x.enrollment_id = e.id
      where e.org_id = $1::uuid and e.id = $2::uuid`,
    [orgId, enrollmentId],
  );
  const e = rows[0] as
    { status: string; effective_to: string | null; with_class: boolean } | undefined;
  if (!e) return null;
  // 跟著班結束的（收班或到期自動結束）也是退班狀態，看快照分；收班前就辦退班的算退班
  if (e.status === 'withdrawal') return e.with_class ? 'class_ended' : 'withdrawn';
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
      const amount = request.amount;
      if (amount === undefined || !Number.isInteger(amount) || amount <= 0)
        return 'amount-required';
      const pack = await hasPack(db, invoiceId, enrollmentId);
      if (amount > (await classFeeLeft(db, { orgId, invoiceId, enrollmentId })))
        return 'amount-exceeds';
      return pack
        ? planPack(db, { ...input, head, enrollmentId, count: request.packCount ?? 0, amount })
        : planSessions(db, { ...input, head, enrollmentId, amount });
    }
  }
}

const hasPack = async (db: Queryable, invoiceId: string, enrollmentId: string) =>
  (
    await db.query(
      `select 1 from public.invoice_items
        where invoice_id = $1::uuid and enrollment_id = $2::uuid and type = 'session_pack' limit 1`,
      [invoiceId, enrollmentId],
    )
  ).rows.length > 0;

async function planSessions(
  db: Queryable,
  input: {
    orgId: string;
    invoiceId: string;
    request: RefundRequest;
    now: Date;
    head: InvoiceHead;
    enrollmentId: string;
    amount: number;
  },
): Promise<RefundPlan | RefundError> {
  const { request, head, enrollmentId, amount } = input;
  const picked = new Set(request.sessionIds ?? []);
  let chosen: InvoiceSession[] = [];
  if (picked.size > 0) {
    const sessions = await invoiceSessions(db, { ...input, enrollmentId });
    if (typeof sessions === 'string') return 'session-not-pickable';
    const byId = new Map(sessions.map((s) => [s.id, s]));
    for (const id of picked) {
      const s = byId.get(id);
      if (
        s?.waiver?.source === 'class_cancel' ||
        s?.state === 'cancelled' ||
        s?.state === 'class_ended'
      )
        return 'session-class-cancel';
      if (!s || !pickable(s)) return 'session-not-pickable';
    }
    chosen = sessions.filter((s) => picked.has(s.id));
  }
  if (amount < chosen.length) return 'amount-too-small';
  const shares = splitAmount(
    amount,
    chosen.map(() => 1),
  );
  const waivers: WaiverWrite[] = chosen.map((s, i) => ({
    sessionId: s.id,
    packId: null,
    packCount: null,
    amount: shares[i]!,
    reason: request.sessionNotes?.[s.id]?.trim() || null,
  }));
  return {
    reason: 'sessions',
    enrollmentId,
    total: head.total,
    netPaid: head.netPaid,
    lowerBy: amount,
    refund: refundOf(head, amount),
    lines: [
      {
        label: chosen.length
          ? `少收 ${money(amount)} 元（${chosen.map((s) => s.date).join('、')} 不收）`
          : `少收 ${money(amount)} 元`,
        amount,
      },
    ],
    waivers,
    lowerItem: null,
    meals: [],
  };
}

/** 勾堂只擋：已經記過不收的（含 0 元「問過、決定照收」）、停課的（到停課名單改）、收班取消的 */
export const pickable = (s: InvoiceSession): boolean =>
  s.waiver === null && s.state !== 'cancelled' && s.state !== 'class_ended';

/**
 * 這張帳單上這班的堂數包，還剩幾堂可退（先買的先用；從最後買的那包收回，所以倒過來排）。
 * 改成月繳、期繳而收掉的包不算，出勤起算日照 `packSince`（#3503，挑包的條件同它）
 */
async function packCandidates(
  db: Queryable,
  orgId: string,
  invoiceId: string,
  enrollmentId: string,
  today: string,
) {
  const { rows } = await db.query(
    `select sp.id, sp.purchased_count, sp.released_count, sp.invoice_item_id,
            ii.invoice_id = $3::uuid as on_this,
            e.class_id, e.student_id, c.leave_deducts_session
       from public.session_packs sp
       join public.enrollments e on e.id = sp.enrollment_id
       join public.classes c on c.id = e.class_id
       left join public.invoice_items ii on ii.id = sp.invoice_item_id
      where sp.org_id = $1::uuid and sp.enrollment_id = $2::uuid
        and (sp.closed_on is null or sp.closed_on > $4::date)
      order by sp.purchased_at, sp.created_at, sp.id`,
    [orgId, enrollmentId, invoiceId, today],
  );
  const packs = rows as Array<{
    id: string;
    purchased_count: number;
    released_count: number;
    invoice_item_id: string | null;
    on_this: boolean | null;
    class_id: string;
    student_id: string;
    leave_deducts_session: boolean;
  }>;
  if (packs.length === 0) return [];
  const first = packs[0]!;
  const statuses = await attendanceStatusesViaSql(db, {
    orgId,
    classId: first.class_id,
    studentId: first.student_id,
    since: await packSince(db, { orgId, enrollmentId, asOf: today }),
  });
  // 先買的先用：用掉的從最早那包扣起，剩下的從最後買的那包收回
  let used = countDeductedSessions(statuses, first.leave_deducts_session);
  const left = packs.map((p) => {
    const usable = p.purchased_count - p.released_count;
    const u = Math.min(used, usable);
    used -= u;
    return { id: p.id, onThis: p.on_this === true, left: usable - u };
  });
  return left.filter((p) => p.onThis).reverse();
}

const isWithdrawn = async (db: Queryable, orgId: string, enrollmentId: string) =>
  (
    await db.query(
      `select 1 from public.enrollments where org_id = $1::uuid and id = $2::uuid and status = 'withdrawal'`,
      [orgId, enrollmentId],
    )
  ).rows.length > 0;

async function planPack(
  db: Queryable,
  input: {
    orgId: string;
    invoiceId: string;
    head: InvoiceHead;
    enrollmentId: string;
    count: number;
    amount: number;
    today: string;
  },
): Promise<RefundPlan | RefundError> {
  const { orgId, invoiceId, head, enrollmentId, count, amount } = input;
  const candidates = await packCandidates(db, orgId, invoiceId, enrollmentId, input.today);
  const remaining = candidates.reduce((n, p) => n + p.left, 0);
  // 已退班、剩 0 堂的：只填金額就能退（#3477 (c)，退班時沒用完的堂數已經收回了）
  if (count === 0 && remaining === 0 && (await isWithdrawn(db, orgId, enrollmentId))) {
    return {
      reason: 'sessions',
      enrollmentId,
      total: head.total,
      netPaid: head.netPaid,
      lowerBy: amount,
      refund: refundOf(head, amount),
      lines: [{ label: `少收 ${money(amount)} 元`, amount }],
      waivers: [],
      lowerItem: null,
      meals: [],
    };
  }
  if (!Number.isInteger(count) || count <= 0) return 'pack-count-required';
  if (amount < count) return 'amount-too-small';
  if (count > remaining) return 'pack-exceeds';
  let need = count;
  const takes: Array<{ id: string; take: number }> = [];
  for (const p of candidates) {
    const take = Math.min(need, p.left);
    if (take === 0) continue;
    need -= take;
    takes.push({ id: p.id, take });
  }
  // 金額照各包退的堂數拆，零頭放最後一包（計畫席 12-27）
  const shares = splitAmount(
    amount,
    takes.map((t) => t.take),
  );
  return {
    reason: 'sessions',
    enrollmentId,
    total: head.total,
    netPaid: head.netPaid,
    lowerBy: amount,
    refund: refundOf(head, amount),
    lines: [{ label: `退 ${count} 堂、少收 ${money(amount)} 元`, amount }],
    waivers: takes.map((t, i) => ({
      sessionId: null,
      packId: t.id,
      packCount: t.take,
      amount: shares[i]!,
      reason: null,
    })),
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
    const amount = request.amount;
    if (amount === undefined || !Number.isInteger(amount) || amount <= 0) return 'amount-required';
    if (amount > item.amount) return 'amount-exceeds';
    return {
      reason: 'item',
      enrollmentId: input.base.enrollmentId,
      total: head.total,
      netPaid: head.netPaid,
      lowerBy: amount,
      refund: refundOf(head, amount),
      lines: [{ label: `${item.note ?? '雜項'}退 ${money(amount)} 元`, amount }],
      waivers: [],
      lowerItem: { id: item.id, amount, enrollmentId: item.enrollment_id },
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
  // 不削到明細金額：撤回照單價加回，削了會多加
  if (lowerBy > item.amount) return 'meal-over-item';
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
  | {
      readonly status: 'done';
      readonly actionId: string;
      /** 退到錢的那筆收款紀錄（印退費證明用）；只減帳單的是 null */
      readonly paymentId: string | null;
      readonly plan: RefundPlan;
      /** 少收到付清（或 0 元）：同收款付清，報名轉正式、申請完成（#3434 二讀 1） */
      readonly activated: readonly ActivatedRow[];
      readonly completed: readonly ChangedRow[];
    }
  | { readonly status: 'error'; readonly error: RefundError };

/** 送出：鎖帳單 → 比對應收已繳 → 重算 → 寫少收負明細與不收紀錄、取消餐、記退費（有錢才記）、退費動作 */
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
    /** 畫面上看到的應收、已繳：不同＝視窗開著時有人收款或改過帳，回 stale 不寫 */
    expected: { total: number; netPaid: number };
  },
): Promise<CommitRefundResult> {
  const { orgId, invoiceId, userId } = input;
  if (NOTE_REQUIRED.has(input.request.reason) && !input.note?.trim()) {
    return { status: 'error', error: 'note-required' };
  }
  await db.query('select 1 from public.invoices where id = $1 and org_id = $2 for update', [
    invoiceId,
    orgId,
  ]);
  const plan = await planRefund(db, input);
  if (typeof plan === 'string') return { status: 'error', error: plan };
  if (plan.total !== input.expected.total || plan.netPaid !== input.expected.netPaid) {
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

  const label = `退費（${plan.lines.map((l) => l.label).join('、')}）`;
  if (plan.reason === 'sessions') {
    // 一筆負明細＝財務填的金額；勾的堂（或堂數包）各記一列，金額是平均分到的
    const { rows: it } = await db.query<{ id: string }>(
      `insert into public.invoice_items (invoice_id, enrollment_id, type, amount, note, waiver_role, refund_action_id)
       values ($1, $2, 'adjustment', $3, $4, 'waive', $5) returning id`,
      [invoiceId, plan.enrollmentId, -plan.lowerBy, label, actionId],
    );
    for (const w of plan.waivers) {
      const { rowCount } = await db.query(
        `insert into public.session_waivers as w (org_id, enrollment_id, session_id, session_pack_id, pack_count,
                                             source, amount, invoice_id, adjustment_item_id,
                                             refund_action_id, reason, created_by)
         values ($1, $2, $3, $4, $5, 'refund', $6, $7, $8, $9, $10, $11)
         -- 班重開後，收班時系統寫的 0 元還佔著那堂：蓋掉
         ${TAKE_OVER_CLASS_END}`,
        [
          orgId,
          plan.enrollmentId,
          w.sessionId,
          w.packId,
          w.packCount,
          w.amount,
          invoiceId,
          it[0]!.id,
          actionId,
          w.reason,
          userId,
        ],
      );
      // 少寫一列＝那堂剛被別的不收佔走，帳單卻減了：整筆退回
      if (rowCount !== 1) throw new Error('REFUND_WAIVER_CONFLICT');
      if (w.packId) {
        await db.query(
          'update public.session_packs set released_count = released_count + $3 where id = $1 and org_id = $2',
          [w.packId, orgId, w.packCount],
        );
      }
    }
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
  if (paymentId) {
    let own: { label: string; value: number } | null = null;
    if (plan.lowerItem) {
      const { rows } = await db.query<{ note: string | null }>(
        'select note from public.invoice_items where id = $1',
        [plan.lowerItem.id],
      );
      own = {
        label: `${rows[0]?.note ?? '雜項'}：${money(plan.lowerItem.amount)} 元`,
        value: plan.lowerItem.amount,
      };
    } else if (plan.meals.length > 0) {
      const dates = plan.meals
        .map((m) => `${+m.date.slice(5, 7)}/${+m.date.slice(8, 10)}`)
        .join('、');
      own = {
        label: `餐費 ${dates}（${plan.meals.length} 餐）：${money(plan.lowerBy)} 元`,
        value: plan.lowerBy,
      };
    }
    await writeProofInTx(db, {
      orgId,
      invoiceId,
      actionId,
      paymentId,
      userId,
      reason: plan.reason,
      refund: plan.refund,
      due: plan.total - plan.lowerBy,
      own,
    });
  }
  // 少收到付清：沒有錢可收了，做收款付清時同樣的事（record-payment）——報名轉正式、申請完成、家長回報結案
  const paidOff = plan.lowerBy > 0 && plan.netPaid - plan.refund >= plan.total - plan.lowerBy;
  if (!paidOff) return { status: 'done', actionId, paymentId, plan, activated: [], completed: [] };
  const activated = await activatePendingOnInvoice(db, orgId, invoiceId, input.today);
  const completed = await completeRequestsOnInvoice(db, orgId, invoiceId);
  await db.query(
    `update public.payment_reports set status = 'confirmed', resolved_by = $3, resolved_at = now()
      where invoice_id = $1 and org_id = $2 and status = 'pending'`,
    [invoiceId, orgId, userId],
  );
  return { status: 'done', actionId, paymentId, plan, activated, completed };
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
    readonly state: InvoiceSession['state'];
    readonly waivedAmount: number | null;
    readonly pickable: boolean;
    readonly mark: InvoiceSession['mark'];
    readonly defaultOn: boolean;
  }>;
  /** 列不出這期的堂（沒排課、手動開的帳單…）：不給勾，金額照樣能填 */
  readonly sessionsError: SessionsError | null;
  readonly packRemaining: number | null;
  /** 選的那班在這張帳單還剩的學費＝少收的上限 */
  readonly feeLeft: number | null;
  readonly items: ReadonlyArray<{
    readonly id: string;
    readonly type: 'misc' | 'meal';
    readonly label: string;
    readonly amount: number;
  }>;
  readonly actions: ReadonlyArray<{
    readonly id: string;
    readonly reason:
      RefundReason | 'transfer' | 'withdrawal_settle' | 'class_end_settle' | 'keep_overpaid';
    readonly amount: number;
    readonly createdAt: string;
    readonly revokedAt: string | null;
    /** 撤不了的那句話（null＝可以撤；撤回過的也是 null，看 revokedAt） */
    readonly block: string | null;
    /** 退的錢記在作廢的舊單上（重開搬過來的）：撤回只能選「給了，家長要再繳」 */
    readonly moneyOnVoided: boolean;
    /** 退費證明號碼（退到錢的才有；撤回選「還沒給」後仍顯示「第 N 號，已撤回」，#3505） */
    readonly receiptNo: number | null;
    /** 補印用；撤回選「還沒給」收款紀錄刪了＝null（不能再印） */
    readonly paymentId: string | null;
    /** 退班時少收、列不出堂的：還能整筆補收多少；其他是 null（#3477） */
    readonly rechargeable: number | null;
    /** 退班的決定其實是轉班（#3299）：寫「轉班時的決定」 */
    readonly transfer: boolean;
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
  let sessionsError: SessionsError | null = null;
  let packRemaining: number | null = null;
  if (picked && !picked.pack) {
    const list = await invoiceSessions(db, {
      orgId,
      invoiceId,
      enrollmentId: picked.id,
      now: input.now,
    });
    if (typeof list === 'string') sessionsError = list;
    else
      sessions = list.map((s) => ({
        id: s.id,
        date: s.date,
        startTime: s.startTime,
        state: s.state,
        waivedAmount: s.waiver ? s.waiver.amount : null,
        pickable: pickable(s),
        mark: s.mark,
        defaultOn: s.defaultOn,
      }));
  }
  if (picked?.pack) {
    const candidates = await packCandidates(db, orgId, invoiceId, picked.id, input.today);
    packRemaining = candidates.reduce((n, p) => n + p.left, 0);
  }
  const feeLeft = picked
    ? await classFeeLeft(db, { orgId, invoiceId, enrollmentId: picked.id })
    : null;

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
    `select id, reason::text as reason, amount, created_at::text as created_at, revoked_at::text as revoked_at,
            receipt_no, payment_id,
            -- 退班、班結束時少收、列不出堂的：還能整筆補收多少（有每堂紀錄的在上面一堂一堂補，#3477）
            case when reason in ('withdrawal_settle', 'class_end_settle') and revoked_at is null
                  and not exists (select 1 from public.session_waivers w where w.refund_action_id = ra.id)
                 then (select coalesce(-sum(ii.amount), 0)::int from public.invoice_items ii
                        where ii.refund_action_id = ra.id) end as rechargeable,
            exists (select 1 from public.payment_records p
                     where p.id = ra.payment_id and p.invoice_id <> ra.invoice_id) as money_on_voided,
            -- 轉班共用退班結算，原因一樣是 withdrawal_settle：靠新報名指回這筆報名分（#3299）
            (reason = 'withdrawal_settle' and exists (select 1 from public.enrollments t
                     where t.transferred_from_enrollment_id = ra.enrollment_id)) as transfer
       from public.refund_actions ra where org_id = $1::uuid and invoice_id = $2::uuid
      order by created_at desc, id`,
    [orgId, invoiceId],
  );
  const actions = [];
  for (const a of acts as Array<{
    id: string;
    reason: RefundReason | 'transfer' | 'withdrawal_settle' | 'class_end_settle' | 'keep_overpaid';
    amount: number;
    created_at: string;
    revoked_at: string | null;
    money_on_voided: boolean;
    receipt_no: number | null;
    payment_id: string | null;
    rechargeable: number | null;
    transfer: boolean;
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
      moneyOnVoided: a.money_on_voided,
      receiptNo: a.receipt_no,
      paymentId: a.payment_id,
      rechargeable: a.rechargeable !== null && a.rechargeable > 0 ? a.rechargeable : null,
      transfer: a.transfer,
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
    sessionsError,
    packRemaining,
    feeLeft,
    items,
    actions,
  };
}
