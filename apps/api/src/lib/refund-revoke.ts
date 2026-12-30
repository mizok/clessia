import type { PoolClient } from 'pg';

import type { Queryable } from './identity-sql';
import { paidSince, rechargeWaiverInTx } from './session-waivers';

/**
 * 撤回一次退費、補收指定堂（#3434 R22：「選錯可以改選並留紀錄；已經重新收款的不能改」）。
 * 鎖序：先帳單、再報名（同 withdraw-settlement）。分校範圍與財務權限由路由先擋。
 */

export type RevokeBlock =
  | 'not-found'
  | 'voided'
  | 'already-revoked'
  | 'not-latest'
  | 'paid-since'
  | 'withdrawn-since'
  | 'recharged-since'
  /** 退的錢記在作廢的舊單上（重開後搬過來的退費）：沖掉會讓舊單淨額不是 0，只能選「錢已經給了」 */
  | 'refund-on-voided'
  /** 退班時決定的（#3477）：減了帳單的要加回走補收，照收的沒東西可撤；全部加回了寫已加回（#3578 第 8 點） */
  | 'withdrawal-waive'
  | 'withdrawal-recharged'
  | 'withdrawal-keep'
  /** 刪課的課表更正少收（#3481，擁有者 12-30）：已經通知家長，不能收回 */
  | 'schedule-fix'
  /** 班結束後決定的（#3404）：要改走班結束名單的「改決定」，直接撤回會少抵已經補收的 */
  | 'class-end';

export const REVOKE_BLOCK_MESSAGE: Record<Exclude<RevokeBlock, 'not-found'>, string> = {
  voided: '這張已作廢',
  'already-revoked': '這筆已經撤回過了',
  'not-latest': '之後還有別的退費，只能先撤回最近那筆',
  'paid-since': '之後已經收過錢，不能撤回；要收回請用補收',
  'withdrawn-since': '已經退班，撤回救不回來；要回來上課請重新加人',
  'recharged-since': '之後補收過其中一堂，不能撤回；要收回請用補收',
  'refund-on-voided': '這筆退的錢記在作廢的舊帳單上，只能選「給了，家長要再繳」',
  'withdrawal-waive': '退班時減了帳單。要加回，請在上面的堂按〔補收〕',
  'withdrawal-recharged': '已加回帳單',
  'withdrawal-keep': '退班時決定照收',
  'schedule-fix': '課表更正的少收已經通知家長，不能收回',
  'class-end': '班結束時的決定，要改請到班結束名單按〔改決定〕',
};

interface Meal {
  readonly id: string;
  readonly itemId: string | null;
  readonly price: number;
  readonly date: string;
}

export interface RevokeTarget {
  readonly enrollment_id: string | null;
  readonly payment_id: string | null;
  readonly invoice_item_id: string | null;
  readonly created_at: string;
  readonly meals: readonly Meal[];
}

/** 退費動作 `a` 減的錢加回了沒；家長端「結算中」（`overpaid-queue`）也用這句 */
export const RECHARGED_SQL = `case when exists (select 1 from public.session_waivers sw where sw.refund_action_id = a.id)
                 then not exists (select 1 from public.session_waivers sw
                                   where sw.refund_action_id = a.id and sw.recharged_at is null)
                 else coalesce((select sum(ri.amount) from public.invoice_items ri
                                 where ri.refund_action_id = a.id), 0) >= 0 end`;

/** 撤回前的檢查；退費視窗列〔撤回〕時用同一支（lock=false），真的撤回時在交易裡鎖住再判一次 */
export async function checkRevoke(
  db: Queryable,
  input: { orgId: string; invoiceId: string; actionId: string; lock: boolean },
): Promise<{ block: RevokeBlock } | { action: RevokeTarget }> {
  const { orgId, invoiceId, actionId } = input;
  const lock = input.lock ? ' for update' : '';
  const inv = (await db.query(
    `select voided_at from public.invoices where id = $1 and org_id = $2${lock}`,
    [invoiceId, orgId],
  )) as { rows: Array<{ voided_at: string | null }> };
  if (inv.rows.length === 0) return { block: 'not-found' };
  const { rows } = await db.query(
    `select a.enrollment_id, a.payment_id, a.invoice_item_id, a.revoked_at, a.created_at::text as created_at,
            a.meals, a.after_withdrawal, a.reason::text as reason,
            exists (select 1 from public.invoice_items w
                     where w.refund_action_id = a.id and w.waiver_role = 'waive') as waived,
            -- 減了之後加回了沒（#3578 第 8 點）：列得出堂的看每堂都補收了沒，列不出堂的看明細加總回到 0
            ${RECHARGED_SQL} as recharged,
            -- 退班、班結束時的決定、決定不退多繳的（#3477 PR2）不算「之後的退費」：都沒動到錢，算進來先前的退費就撤不回
            -- （#3477 二讀）；同一筆報名退班前的退費另由 withdrawn-since 擋
            exists (select 1 from public.refund_actions b
                     where b.invoice_id = a.invoice_id and b.revoked_at is null
                       and b.reason not in ('withdrawal_settle', 'class_end_settle', 'keep_overpaid')
                       and b.id <> a.id and b.created_at >= a.created_at) as later
       from public.refund_actions a
      where a.org_id = $1::uuid and a.invoice_id = $2::uuid and a.id = $3::uuid`,
    [orgId, invoiceId, actionId],
  );
  const a = rows[0] as
    | {
        enrollment_id: string | null;
        payment_id: string | null;
        invoice_item_id: string | null;
        revoked_at: string | null;
        created_at: string;
        meals: Meal[];
        after_withdrawal: boolean;
        later: boolean;
        reason: string;
        waived: boolean;
        recharged: boolean;
      }
    | undefined;
  if (!a) return { block: 'not-found' };
  if (a.reason === 'class_end_settle') return { block: 'class-end' };
  if (a.reason === 'withdrawal_settle') {
    if (!a.waived) return { block: 'withdrawal-keep' };
    return { block: a.recharged ? 'withdrawal-recharged' : 'withdrawal-waive' };
  }
  if (inv.rows[0]!.voided_at) return { block: 'voided' };
  if (a.revoked_at) return { block: 'already-revoked' };
  // 課表更正的少收（含只有取消餐的那筆）不能撤回：家長已經收到「少收」，課之後加回來也由補習班吸收（擁有者 12-30）
  if (a.reason === 'schedule_fix') return { block: 'schedule-fix' };
  // 決定不退（#3477 PR2）：沒有錢、明細、每堂紀錄，撤回只是回到待退清單；不看之後的退費、收款、退班
  if (a.reason === 'keep_overpaid') return { action: a };
  if (a.later) return { block: 'not-latest' };
  if (await paidSince(db, { orgId, invoiceId, since: a.created_at })) {
    return { block: 'paid-since' };
  }
  if (a.enrollment_id && !a.after_withdrawal) {
    // 退費之後才退班的才擋（退費當下就已退班的，例如退班後退多繳，撤回不影響退班）。
    // 因收班而結束、還沒結算的不算退過班（#3459）：錢沒算過，撤了不會跟結算打架；報名狀態不動。
    // 收班前就辦了退班的（快照記的是退班）照擋；自己退班會刪快照，也照擋。
    const { rows: e } = (await db.query(
      `select e.status = 'withdrawal' and not exists (
                select 1 from public.enrollment_end_snapshots x
                 where x.org_id = e.org_id and x.enrollment_id = e.id
                   and x.status <> 'withdrawal' and x.settled_at is null) as withdrawn
         from public.enrollments e where e.id = $1 and e.org_id = $2${lock}`,
      [a.enrollment_id, orgId],
    )) as { rows: Array<{ withdrawn: boolean }> };
    if (e[0]?.withdrawn) return { block: 'withdrawn-since' };
  }
  const { rows: recharged } = await db.query(
    `select 1 from public.session_waivers
      where org_id = $1::uuid and refund_action_id = $2::uuid and recharged_at is not null limit 1`,
    [orgId, actionId],
  );
  if (recharged.length > 0) return { block: 'recharged-since' };
  return { action: a };
}

export async function revokeRefundInTx(
  db: PoolClient,
  input: {
    orgId: string;
    userId: string;
    invoiceId: string;
    actionId: string;
    moneyReturned: boolean;
    note: string;
    today: string;
  },
): Promise<
  | { status: 'done'; notice: RevokeNotice; refundedOn: string }
  | { status: 'blocked'; block: RevokeBlock }
> {
  const { orgId, invoiceId, actionId } = input;
  const checked = await checkRevoke(db, { orgId, invoiceId, actionId, lock: true });
  if ('block' in checked) return { status: 'blocked', block: checked.block };
  const a = checked.action;
  const owedBefore = await owedOn(db, invoiceId);
  if (!input.moneyReturned && a.payment_id) {
    const { rows: own } = await db.query(
      'select 1 from public.payment_records where id = $1 and invoice_id = $2',
      [a.payment_id, invoiceId],
    );
    if (own.length === 0) return { status: 'blocked', block: 'refund-on-voided' };
  }

  // 這次記的不收整列拿掉（堂數照數還回去），負明細一起刪
  const { rows: packs } = await db.query<{ session_pack_id: string; pack_count: number }>(
    `delete from public.session_waivers where org_id = $1::uuid and refund_action_id = $2::uuid
     returning session_pack_id, pack_count`,
    [orgId, actionId],
  );
  for (const p of packs.filter((r) => r.session_pack_id)) {
    await db.query(
      'update public.session_packs set released_count = released_count - $3 where id = $1 and org_id = $2',
      [p.session_pack_id, orgId, p.pack_count],
    );
  }
  await db.query(
    'delete from public.invoice_items where invoice_id = $1 and refund_action_id = $2',
    [invoiceId, actionId],
  );
  // 退餐費取消的餐：還沒過的訂回、帳單照收；過了的不訂回也不收（計畫席 12-26 Q1 (a)）
  const back = a.meals.filter((m) => m.date > input.today);
  // 只訂回仍是取消狀態的：退掉之後又訂回、開進別張的，不再收一次（#3434 二讀第 5 點）
  if (back.length > 0) {
    const { rows: again } = await db.query<{ price: number }>(
      `update public.meal_records set ordered = true, invoice_item_id = $3
        where org_id = $1::uuid and id = any($2::uuid[]) and not ordered and invoice_item_id is null
        returning unit_price::int as price`,
      // 重開過的餐費明細換了 id：invoice_item_id 跟著搬（void-invoice），jsonb 裡的是舊的
      [orgId, back.map((m) => m.id), a.invoice_item_id ?? back[0]!.itemId],
    );
    const add = again.reduce((n, m) => n + m.price, 0);
    if (add > 0) {
      await db.query('update public.invoice_items set amount = amount + $2 where id = $1', [
        a.invoice_item_id ?? back[0]!.itemId,
        add,
      ]);
    }
  }
  // 錢還沒給家長：那筆退費一起沖掉；給了就留著，帳單回升、家長要再繳
  if (!input.moneyReturned && a.payment_id) {
    await db.query('delete from public.payment_records where id = $1 and org_id = $2', [
      a.payment_id,
      orgId,
    ]);
  }
  await db.query(
    `update public.refund_actions
        set revoked_at = now(), revoked_by = $2, revoke_note = $3, money_returned = $4
      where id = $1`,
    [actionId, input.userId, input.note, input.moneyReturned],
  );
  // 錢沒給＝那張退費證明作廢：它印過的少收清掉記號，下次退費再列（#3505）
  if (!input.moneyReturned && a.payment_id) {
    await db.query(
      'update public.invoice_items set proof_action_id = null where proof_action_id = $1',
      [actionId],
    );
  }
  const { rows: day } = await db.query<{ d: string }>(
    `select to_char(created_at at time zone 'Asia/Taipei', 'FMMM/FMDD') as d
       from public.refund_actions where id = $1`,
    [actionId],
  );
  // #3519 定案：欠得更多，而且（這筆退過錢，或撤回前沒欠）才發；本來就欠、這筆又沒退到錢的不發
  const owedMore = (await owedOn(db, invoiceId)) > owedBefore;
  const notice: RevokeNotice = !owedMore
    ? null
    : a.payment_id
      ? 'refund'
      : owedBefore === 0
        ? 'corrected'
        : null;
  return { status: 'done', notice, refundedOn: day[0]?.d ?? '' };
}

/** 撤回後通知家長哪一句：退過錢＝「退費已撤回」、沒退過錢＝「帳單有更正」（#3519） */
export type RevokeNotice = 'refund' | 'corrected' | null;

/** 這張還要繳多少（不出負數）：撤回、補收後通知家長看帳單、不看錢給了沒（#3519） */
async function owedOn(db: Queryable, invoiceId: string): Promise<number> {
  const { rows } = (await db.query(
    `select greatest(0,
              (select coalesce(sum(amount), 0) from public.invoice_items where invoice_id = $1)
            - (select coalesce(sum(case when kind = 'refund' then -amount else amount end), 0)
                 from public.payment_records where invoice_id = $1))::int as owed`,
    [invoiceId],
  )) as { rows: Array<{ owed: number }> };
  return rows[0]?.owed ?? 0;
}

export type RechargeBlock = 'not-found' | 'voided' | 'nothing' | 'class-cancel' | 'has-sessions';

export const RECHARGE_BLOCK_MESSAGE: Record<Exclude<RechargeBlock, 'not-found'>, string> = {
  voided: '這張已作廢',
  nothing: '這堂沒有免，不用補收',
  'has-sessions': '這筆有記到哪幾堂，請在上面的堂一堂一堂補收',
  'class-cancel': '這堂是停課退的，請到停課名單改',
};

/** 補收指定堂：每堂金額改 0＋正明細（rechargeWaiverInTx），不刪列 */
export async function rechargeSessionsInTx(
  db: PoolClient,
  input: {
    orgId: string;
    userId: string;
    invoiceId: string;
    enrollmentId: string;
    sessionIds: readonly string[];
    note: string;
  },
): Promise<
  | { status: 'done'; amount: number; notifyItemId: string | null }
  | { status: 'blocked'; block: RechargeBlock }
> {
  const { orgId, invoiceId } = input;
  const inv = await db.query<{ voided_at: string | null }>(
    'select voided_at from public.invoices where id = $1 and org_id = $2 for update',
    [invoiceId, orgId],
  );
  if (inv.rows.length === 0) return { status: 'blocked', block: 'not-found' };
  if (inv.rows[0]!.voided_at) return { status: 'blocked', block: 'voided' };
  await db.query('select 1 from public.enrollments where id = $1 and org_id = $2 for update', [
    input.enrollmentId,
    orgId,
  ]);
  const { rows } = await db.query<{
    id: string;
    source: string;
    amount: number;
    session_id: string | null;
  }>(
    `select id, source::text as source, amount, session_id from public.session_waivers
      where org_id = $1::uuid and invoice_id = $2::uuid and enrollment_id = $3::uuid
        and session_id = any($4::uuid[])
      order by id for update`,
    [orgId, invoiceId, input.enrollmentId, input.sessionIds],
  );
  if (rows.length !== new Set(input.sessionIds).size)
    return { status: 'blocked', block: 'not-found' };
  for (const w of rows) {
    if (w.amount <= 0) return { status: 'blocked', block: 'nothing' };
    // 停課退的（x2 #3472）：那期之後又收過款才放行並改停課名單的決定，接線在 #3472 加
    if (w.source === 'class_cancel') return { status: 'blocked', block: 'class-cancel' };
  }
  const owedBefore = await owedOn(db, invoiceId);
  let amount = 0;
  const items: string[] = [];
  for (const w of rows) {
    amount += w.amount;
    items.push(
      await rechargeWaiverInTx(db, { orgId, waiverId: w.id, by: input.userId, note: input.note }),
    );
  }
  // #3519：補收前沒欠、補收後變欠才通知家長（一次補幾堂只發一則）；去重用這次的補收明細，
  // 同一筆退費的幾堂分次補收、付清後再補下一堂還會再發
  const owed = owedBefore === 0 && (await owedOn(db, invoiceId)) > 0;
  return { status: 'done', amount, notifyItemId: owed ? items[0]! : null };
}

/**
 * 退班、班結束（#3404）時減了帳單的那筆整筆補收（#3477，討論席 12-27「每一種都要能改回來」）：列不出堂、沒有每堂紀錄的
 * （堂數制、手動開的帳單只寫了負明細）才走這裡；有每堂紀錄的一堂一堂補（`rechargeSessionsInTx`）。
 * 補一筆正明細（waiver_role recharge、帶同一筆 refund_action_id），這筆的明細加起來回到 0＝補過了。
 */
export async function rechargeActionInTx(
  db: PoolClient,
  input: { orgId: string; userId: string; invoiceId: string; actionId: string; note: string },
): Promise<
  | { status: 'done'; amount: number; notifyItemId: string | null }
  | { status: 'blocked'; block: RechargeBlock }
> {
  const { orgId, invoiceId, actionId } = input;
  const inv = await db.query<{ voided_at: string | null }>(
    'select voided_at from public.invoices where id = $1 and org_id = $2 for update',
    [invoiceId, orgId],
  );
  if (inv.rows.length === 0) return { status: 'blocked', block: 'not-found' };
  if (inv.rows[0]!.voided_at) return { status: 'blocked', block: 'voided' };
  const { rows } = await db.query<{
    enrollment_id: string | null;
    left: number;
    sessions: boolean;
    reason: string;
  }>(
    `select a.enrollment_id, a.reason::text as reason,
            (select coalesce(-sum(ii.amount), 0)::int from public.invoice_items ii
              where ii.refund_action_id = a.id) as left,
            exists (select 1 from public.session_waivers w where w.refund_action_id = a.id) as sessions
       from public.refund_actions a
      where a.org_id = $1::uuid and a.invoice_id = $2::uuid and a.id = $3::uuid
        and a.reason in ('withdrawal_settle', 'class_end_settle') and a.revoked_at is null`,
    [orgId, invoiceId, actionId],
  );
  const a = rows[0];
  if (!a) return { status: 'blocked', block: 'not-found' };
  if (a.sessions) return { status: 'blocked', block: 'has-sessions' };
  if (a.left <= 0) return { status: 'blocked', block: 'nothing' };
  const owedBefore = await owedOn(db, invoiceId);
  const item = await db.query<{ id: string }>(
    `insert into public.invoice_items (invoice_id, enrollment_id, type, note, amount, waiver_role, refund_action_id)
     values ($1, $2, 'adjustment', $3, $4, 'recharge', $5) returning id`,
    [
      invoiceId,
      a.enrollment_id,
      `補收：加回${a.reason === 'class_end_settle' ? '班結束' : '退班'}時減的（${input.note}）`,
      a.left,
      actionId,
    ],
  );
  // #3519：同一堂一堂補收——補收前沒欠、補收後變欠才通知家長「帳單有更正」，去重用這筆補收明細
  const owed = owedBefore === 0 && (await owedOn(db, invoiceId)) > 0;
  return { status: 'done', amount: a.left, notifyItemId: owed ? item.rows[0]!.id : null };
}
