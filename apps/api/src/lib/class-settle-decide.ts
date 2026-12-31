import type { Pool, PoolClient } from 'pg';

import type { CampusScope } from './campus-scope';
import { OPEN_CLASS_END_ROW, TAKE_OVER_CLASS_END } from './cancelled-unmade';
import { classSettleForm, type ClassSettleForm, type SettleFormInvoice } from './class-settle';
import { withTx } from './pg-tx';
import { removeEnrollmentInTx, type RemovalRefusal, type RemoveResult } from './remove-enrollment';
import { rechargeWaiverInTx, splitAmount } from './session-waivers';
import {
  checkInput,
  closePaidOff,
  lockForWithdrawal,
  openUnbilled,
  owedByInvoice,
  packConsumption,
  readEnrollment,
  writeAction,
  type OpenedInvoice,
  type PaidOff,
  type SettleInput,
} from './withdraw-settlement';

/**
 * 班結束名單的決定與改決定（R49，#3404；設計 issuecomment-8119184912 第 3～5 節）。
 *
 * 金額一律財務填，規則同退班（`checkInput`）。**不走 `settleInTx`**：它會改結束日、刪收班快照，快照一刪就認不出是
 * 班結束。每張帳單各記一筆 `refund_actions`（class_end_settle）；收班取消的堂另外每堂一列（少收、照收都記，
 * 停課清單與 #3469 靠它知道問過了），停權沒來、數不出幾堂的只記在 `refund_actions`。
 */
export const CLASS_END_NOTE = '班結束：';
const REDO_NOTE = '改決定';

export type ClassSettleError =
  /** 班重開、別人先處理了，或帳單、課、還沒開帳的月跟畫面不同 */
  | 'stale'
  | 'other-campus'
  | 'negative'
  | 'amount-invalid'
  | 'note-required'
  /** 看不到（別校）；取消報名還有：不在名單上 */
  | 'not-listed'
  /** 取消報名：不是待繳費 */
  | 'not-pending'
  | RemovalRefusal;

class Abort extends Error {
  constructor(readonly reason: ClassSettleError) {
    super(reason);
  }
}

type Outcome<T> =
  ({ readonly ok: true } & T) | { readonly ok: false; readonly reason: ClassSettleError };

async function abortable<T>(pool: Pool, fn: (db: PoolClient) => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, ...(await withTx(pool, fn)) };
  } catch (err) {
    if (err instanceof Abort) return { ok: false, reason: err.reason };
    throw err;
  }
}

interface Target {
  readonly orgId: string;
  readonly userId: string;
  readonly enrollmentId: string;
  readonly campusIds: CampusScope;
  readonly today: string;
}

export interface ClassSettleInput
  extends Target, Pick<SettleInput, 'invoices' | 'unbilled' | 'keepNote'> {
  /** 畫面上看到的處理時間（`settled_at` 原文）；null＝還沒處理過。不同＝別人先處理或改過了 */
  readonly settledAt: string | null;
}

export interface ClassSettled {
  readonly form: ClassSettleForm;
  readonly redo: boolean;
  readonly invoices: ReadonlyArray<{
    readonly id: string;
    readonly waive: number | null;
    readonly previous: number | null;
  }>;
  readonly opened: readonly OpenedInvoice[];
  readonly paidOff: readonly PaidOff[];
  /** 改決定讓本來沒欠的帳單變成要再繳：通知家長「帳單有更正」（同補收 #3519） */
  readonly owedAgain: ReadonlyArray<{ readonly invoiceId: string; readonly actionId: string }>;
}

/** 鎖帳單、報名、快照、這班停掉的課，再照現在的資料重算一次 */
async function lockForm(db: PoolClient, input: Target) {
  await lockForWithdrawal(db, { ...input, cancelMeals: [] });
  if (!(await visible(db, input))) throw new Abort('not-listed');
  await db.query(
    `select 1 from public.enrollment_end_snapshots
      where org_id = $1::uuid and enrollment_id = $2::uuid for update`,
    [input.orgId, input.enrollmentId],
  );
  // 有課正在恢復上課：等它做完再算，才不會替有上的課記一筆照收（#3469）
  await db.query(
    `select 1 from public.sessions
      where org_id = $1::uuid and status = 'cancelled'
        and class_id = (select class_id from public.enrollments where id = $2::uuid)
      order by id for share`,
    [input.orgId, input.enrollmentId],
  );
  const form = await classSettleForm(db, input);
  if (!form) throw new Abort('stale');
  if (form.otherCampus) throw new Abort('other-campus');
  return form;
}

export function decideClassSettle(
  pool: Pool,
  input: ClassSettleInput,
): Promise<Outcome<ClassSettled>> {
  return abortable(pool, async (db) => {
    const { orgId } = input;
    const form = await lockForm(db, input);
    const redo = form.settledAt !== null;
    if (form.settledAt !== input.settledAt || (!redo && !form.needsDecision))
      throw new Abort('stale');
    const asked = form.invoices.filter((i) => i.asked);
    const bad = checkInput(
      {
        // 只列出來看的（課都上完、還欠錢）沒有東西可以少收
        invoices: form.invoices.map((i) => ({
          id: i.id,
          usage: { used: 0, total: 1, unit: 'session' as const, suspended: 0, handled: 0 },
          amount: i.total,
          othersAmount: 0,
          netPaid: i.netPaid,
          maxWaive: i.asked ? i.feeLeft : 0,
          laterSessions: i.sessions.length,
        })),
        unbilled: form.unbilled,
        meals: [],
      },
      { ...input, cancelMeals: [] },
    );
    if (bad) throw new Abort(bad);

    const ids = form.invoices.map((i) => i.id);
    const owedBefore = await owedByInvoice(db, orgId, ids);
    if (redo) await undo(db, input, asked);
    const waiveOf = new Map(input.invoices.map((i) => [i.id, i.waive]));
    const note = input.keepNote?.trim() || null;
    const actions = new Map<string, string>();
    for (const i of asked) {
      actions.set(i.id, await writeDecision(db, input, i, waiveOf.get(i.id)!, note));
    }
    const opened = await openUnbilled(db, input, form, CLASS_END_NOTE);
    await markSettled(db, input, form.settledAt);

    const owed = await owedByInvoice(db, orgId, ids);
    const { rows: below } = await db.query(
      `select 1 from public.invoice_items where invoice_id = any($1::uuid[])
        group by invoice_id having sum(amount) < 0`,
      [ids],
    );
    if (below.length > 0) throw new Abort('negative');
    return {
      form,
      redo,
      invoices: asked.map((i) => ({
        id: i.id,
        waive: waiveOf.get(i.id)!,
        previous: i.previous?.waive ?? null,
      })),
      opened,
      paidOff: await closePaidOff(db, input, owedBefore, owed),
      owedAgain: [...actions].flatMap(([invoiceId, actionId]) =>
        owedBefore.get(invoiceId)! <= 0 && owed.get(invoiceId)! > 0
          ? [{ invoiceId, actionId }]
          : [],
      ),
    };
  });
}

/** 收尾：處理時間還是畫面上那個才寫得進去，被別人搶先就整筆退回 */
async function markSettled(db: PoolClient, input: Target, was: string | null): Promise<void> {
  const { rowCount } = await db.query(
    `update public.enrollment_end_snapshots set settled_at = now()
      where org_id = $1::uuid and enrollment_id = $2::uuid
        and settled_at is not distinct from $3::timestamptz`,
    [input.orgId, input.enrollmentId, was],
  );
  if (rowCount === 0) throw new Abort('stale');
}

async function writeDecision(
  db: PoolClient,
  input: Target,
  invoice: SettleFormInvoice,
  waive: number | null,
  note: string | null,
): Promise<string> {
  const { orgId, enrollmentId, userId } = input;
  const { actionId, itemId } = await writeAction(db, input, {
    invoiceId: invoice.id,
    reason: 'class_end_settle',
    prefix: CLASS_END_NOTE,
    waive,
    note,
  });
  const packs = waive === null ? [] : await releasePacks(db, input, invoice.id);
  // 每堂、每包平均分；沒有每堂紀錄的（停權沒來）那份只留在這筆決定上，改決定時整筆加回
  const shares = splitAmount(waive ?? 0, [
    ...invoice.sessions.map(() => 1),
    ...packs.map((p) => p.count),
  ]);
  for (const [n, s] of invoice.sessions.entries()) {
    if (!s.classEnd) continue;
    const { rowCount } =
      waive === null
        ? // 少收過又改成照收的：留著補收時間與原本的明細，#3469 復課時靠它分辨
          await db.query(
            `insert into public.session_waivers as w (org_id, enrollment_id, session_id, source, amount,
                                                      invoice_id, reason, keep_reason, created_by,
                                                      decided_at, decided_by)
             values ($1, $2, $3, 'class_end', 0, $4, $5, $5, $6, now(), $6)
             on conflict (enrollment_id, session_id) where session_id is not null do update
               set reason = excluded.reason, keep_reason = excluded.keep_reason,
                   decided_at = excluded.decided_at, decided_by = excluded.decided_by
             where ${OPEN_CLASS_END_ROW}`,
            [orgId, enrollmentId, s.id, invoice.id, note, userId],
          )
        : await db.query(
            `insert into public.session_waivers as w (org_id, enrollment_id, session_id, source, amount,
                                                      invoice_id, adjustment_item_id, refund_action_id,
                                                      reason, created_by, decided_at, decided_by)
             values ($1, $2, $3, 'class_end', $4, $5, $6, $7, $8, $9, now(), $9)
             ${TAKE_OVER_CLASS_END}`,
            [orgId, enrollmentId, s.id, shares[n], invoice.id, itemId, actionId, note, userId],
          );
    if (!rowCount) throw new Abort('stale');
  }
  for (const [n, p] of packs.entries()) {
    await db.query(
      `insert into public.session_waivers (org_id, enrollment_id, session_pack_id, pack_count, source, amount,
                                           invoice_id, adjustment_item_id, refund_action_id, reason,
                                           created_by, decided_at, decided_by)
       values ($1, $2, $3, $4, 'class_end', $5, $6, $7, $8, $9, $10, now(), $10)`,
      [
        orgId,
        enrollmentId,
        p.id,
        p.count,
        shares[invoice.sessions.length + n],
        invoice.id,
        itemId,
        actionId,
        note,
        userId,
      ],
    );
  }
  return actionId;
}

/** 少收的那張，連著的堂數包剩的堂一起收回（買了幾堂不改）；照收＝保留 */
async function releasePacks(
  db: PoolClient,
  input: Target,
  invoiceId: string,
): Promise<Array<{ readonly id: string; readonly count: number }>> {
  const enrollment = (await readEnrollment(db, input.orgId, input.enrollmentId))!;
  const { rows } = await db.query<{ id: string }>(
    `select id from public.invoice_items where invoice_id = $1::uuid and type = 'session_pack'`,
    [invoiceId],
  );
  const items = new Set(rows.map((r) => r.id));
  const packs = (await packConsumption(db, input, enrollment, input.today, null))
    .filter((p) => p.invoice_item_id && items.has(p.invoice_item_id) && p.usable > p.used)
    .map((p) => ({ id: p.id, count: p.usable - p.used }));
  for (const p of packs) {
    await db.query(
      'update public.session_packs set released_count = released_count + $3 where id = $1 and org_id = $2',
      [p.id, input.orgId, p.count],
    );
  }
  return packs;
}

/**
 * 把上次的決定抵掉：每堂走補收（已經補收過的不再補）、收回的堂數還回去、剩下的補一筆正明細，舊決定標成撤回。
 * 舊明細不刪，帳單看得到前後。這次收班決定過的列都清成「還沒決定」，接著由新的決定蓋過去
 */
async function undo(
  db: PoolClient,
  input: Target,
  invoices: readonly SettleFormInvoice[],
): Promise<void> {
  const { orgId, enrollmentId, userId } = input;
  for (const { id: invoiceId, previous } of invoices) {
    if (!previous) continue;
    const { actionId } = previous;
    const { rows: waived } = await db.query<{ id: string }>(
      `select id from public.session_waivers
        where org_id = $1::uuid and refund_action_id = $2::uuid and session_id is not null and amount > 0
        order by id`,
      [orgId, actionId],
    );
    for (const w of waived) {
      await rechargeWaiverInTx(db, { orgId, waiverId: w.id, by: userId, note: REDO_NOTE });
    }
    const { rows: packs } = await db.query<{ session_pack_id: string; pack_count: number }>(
      `delete from public.session_waivers
        where org_id = $1::uuid and refund_action_id = $2::uuid and session_pack_id is not null
        returning session_pack_id, pack_count`,
      [orgId, actionId],
    );
    for (const p of packs) {
      await db.query(
        'update public.session_packs set released_count = released_count - $3 where id = $1 and org_id = $2',
        [p.session_pack_id, orgId, p.pack_count],
      );
    }
    await db.query(
      `insert into public.invoice_items (invoice_id, enrollment_id, type, note, amount, waiver_role, refund_action_id)
       select $1::uuid, $2::uuid, 'adjustment', $3::text, -sum(ii.amount), 'recharge', $4::uuid
         from public.invoice_items ii where ii.refund_action_id = $4::uuid having sum(ii.amount) < 0`,
      [invoiceId, enrollmentId, `補收：加回班結束時減的（${REDO_NOTE}）`, actionId],
    );
    await db.query(
      `update public.refund_actions
          set revoked_at = now(), revoked_by = $2, revoke_note = $3, money_returned = false
        where id = $1`,
      [actionId, userId, REDO_NOTE],
    );
  }
  await db.query(
    `update public.session_waivers w set decided_at = null, decided_by = null
       from public.enrollment_end_snapshots x
      where w.org_id = $1::uuid and w.enrollment_id = $2::uuid and x.enrollment_id = w.enrollment_id
        and w.source = 'class_end' and w.amount = 0 and w.decided_at >= x.created_at`,
    [orgId, enrollmentId],
  );
}

/**
 * 一直沒繳的人選「取消報名」（R49；討論席 12-30 定，條件在 #3404 最後一則）：沿用移除報名（帳單作廢或拿掉這班），
 * 繳過錢、上過課、家長回報還沒對的會被擋。只要財務管理，所以**只收**名單上、待繳費、他的結束日已過、還沒處理過的，
 * 不能變成第二條移除報名的路。`removeEnrollmentInTx` 自己不擋在籍的，這些檢查要在同一筆交易裡
 */
export function cancelClassSettle(
  pool: Pool,
  input: Target & { readonly cancelTodayMeal?: boolean },
): Promise<
  Outcome<{ readonly form: ClassSettleForm; readonly removed: RemoveResult & { ok: true } }>
> {
  return abortable(pool, async (db) => {
    if (!(await visible(db, input))?.listed) throw new Abort('not-listed');
    const form = await lockForm(db, input);
    if (form.settledAt !== null) throw new Abort('stale');
    if (!form.pending) throw new Abort('not-pending');
    const removed = await removeEnrollmentInTx(db, {
      ...input,
      reason: `${CLASS_END_NOTE}取消報名`,
    });
    if (!removed.ok) throw new Abort(removed.reason);
    await markSettled(db, input, null);
    return { form, removed };
  });
}

/** 班或帳單看得到＝有回；`listed`＝有收班快照（結束日沒到、處理過的也算：那兩種回 409，不是 404） */
async function visible(
  db: PoolClient,
  input: Target,
): Promise<{ readonly listed: boolean } | undefined> {
  const { rows } = await db.query<{ listed: boolean }>(
    `select coalesce(x.status <> 'withdrawal', false) as listed
       from public.enrollments e
       join public.classes c on c.id = e.class_id
       left join public.enrollment_end_snapshots x on x.enrollment_id = e.id
      where e.org_id = $1::uuid and e.id = $2::uuid
        and ($3::uuid[] is null or c.campus_id = any($3::uuid[])
             or exists (select 1 from public.invoice_items ii
                          join public.invoices i on i.id = ii.invoice_id and i.voided_at is null
                         where ii.enrollment_id = e.id and i.campus_id = any($3::uuid[])))`,
    [input.orgId, input.enrollmentId, input.campusIds],
  );
  return rows[0];
}
