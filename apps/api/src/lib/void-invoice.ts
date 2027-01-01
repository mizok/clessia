import type { Pool, PoolClient } from 'pg';

import type { Queryable } from './identity-sql';
import { invoiceTotals, voidBlockReason, type VoidBlockReason } from './invoice-status';
import { withTx } from './pg-tx';
import { cancelWaiversOnVoid, classFeeLeft, waivedOnInvoice } from './session-waivers';
import {
  activatePendingOnInvoice,
  completeRequestsOnInvoice,
  type ActivatedRow,
  type ChangedRow,
} from './record-payment';
import {
  cancelsMeal,
  planRemoval,
  removalMeals,
  removeEnrollmentInTx,
  type RemovalBlock,
  type RemovalMeal,
  type RemovalPlan,
  type RemovalRefusal,
  type RemoveResult,
} from './remove-enrollment';
import {
  ArrivalsStale,
  settleArrivalsInTx,
  type ArrivalsInput,
  type TickedArrival,
} from './unpaid-arrivals';

/** 這張作廢後就沒有帳單可以收錢的待繳費報名 */
export interface PendingEnrollment {
  readonly id: string;
  readonly className: string;
  readonly studentName: string;
}

/**
 * 待繳費的報名要收到錢才能正式（#3295），帳單沒了就永遠卡住 —— 所以作廢當下就要決定怎麼辦（#3296）。
 * 手上還有別張沒作廢的帳單的不算（例如重複開了兩張）。
 */
export async function pendingLeftWithoutInvoice(
  db: Queryable,
  orgId: string,
  invoiceId: string,
): Promise<PendingEnrollment[]> {
  const { rows } = await db.query(
    `select e.id, c.name as class_name, s.name as student_name
       from public.enrollments e
       join public.classes c on c.id = e.class_id
       join public.students s on s.id = e.student_id
      where e.org_id = $1::uuid and e.status = 'pending_payment'
        and exists (select 1 from public.invoice_items ii
                     where ii.invoice_id = $2::uuid and ii.enrollment_id = e.id)
        and not exists (select 1 from public.invoice_items ii
                          join public.invoices i on i.id = ii.invoice_id
                         where ii.enrollment_id = e.id and i.id <> $2::uuid
                           and i.voided_at is null)
      order by c.name, e.id`,
    [orgId, invoiceId],
  );
  return (rows as { id: string; class_name: string; student_name: string }[]).map((r) => ({
    id: r.id,
    className: r.class_name,
    studentName: r.student_name,
  }));
}

export interface VoidPreview {
  /** 空的＝不用選，直接作廢 */
  readonly pending: readonly PendingEnrollment[];
  /** 選「他不報了」會被擋的原因 */
  readonly removalBlocked: RemovalBlock | null;
  /** 被擋是因為上過課或收過錢：要先辦退班的那一筆（#3488）。別的原因擋的是 null */
  readonly withdrawFirst: (PendingEnrollment & { readonly reason: 'attended' | 'paid' }) | null;
  /** 選「他不報了」之後這張單還留著的金額（別班、餐費…）；null＝整張作廢 */
  readonly remaining: number | null;
  /** 同上，今天的餐也選取消的話。折扣可能讓整張作廢，前端不能自己減 */
  readonly remainingIfTodayCancelled: number | null;
  readonly lastClassWithCard: boolean;
  /** 作廢不重開會一起取消的少收（重開帳單後要再填） */
  readonly waived: number;
  /** 開帳時扣過停權的學費明細各扣幾堂；重開把金額改高就當作沒扣（#3455） */
  readonly suspendedDeducted: Array<{ readonly itemId: string; readonly count: number }>;
  /** 選「他不報了」之後那天就沒有課的餐：之後的一起取消，今天的要選（#3494） */
  readonly meals: readonly RemovalMeal[];
}

export async function previewVoid(
  db: Queryable,
  orgId: string,
  invoiceId: string,
  today: string,
): Promise<VoidPreview> {
  const pending = await pendingLeftWithoutInvoice(db, orgId, invoiceId);
  // ponytail: 好幾班時逐班問，折扣可能讓「逐班」擋、「一起」其實可以；擋了就先到帳單改調整金額
  const plans: RemovalPlan[] = [];
  for (const e of pending) plans.push(await planRemoval(db, orgId, e.id, today));
  // 退班一次辦一筆，辦完那筆就不在這張單的待繳費裡。這張有還沒對帳的回報時每筆都是 `reported`，不會走到退班
  const first = plans.findIndex((p) => p.blocked === 'attended' || p.blocked === 'paid');
  const why = plans[first]?.blocked;
  // 幾班一起算：分開問的話，另一班那天的課會讓餐看起來還要留
  const meals = await removalMeals(
    db,
    orgId,
    pending.map((e) => e.id),
    today,
  );
  // 「還有別的」跟移除的 planInvoices 同一個判準：調整、餐全取消的餐費明細都不算
  const remainingWithout = async (cancelled: readonly RemovalMeal[]): Promise<number | null> => {
    if (pending.length === 0) return null;
    const { rows } = await db.query(
      `select coalesce(sum(ii.amount - off.amount), 0)::int as total,
              coalesce(bool_or(ii.type <> 'adjustment' and not off.gone), false) as keeps
         from public.invoice_items ii
         cross join lateral (
           select coalesce(sum(m.unit_price) filter (where m.meal_date = any($3::date[])), 0)::int as amount,
                  coalesce(bool_and(m.meal_date = any($3::date[])), false) as gone
             from public.meal_records m where m.invoice_item_id = ii.id) off
        where ii.invoice_id = $1::uuid
          and (ii.enrollment_id is null or ii.enrollment_id <> all($2::uuid[]))`,
      [invoiceId, pending.map((e) => e.id), cancelled.map((m) => m.date)],
    );
    const rest = rows[0] as { total: number; keeps: boolean };
    return rest.keeps ? rest.total : null;
  };
  const { rows: deducted } = await db.query(
    `select id as "itemId", cardinality(suspended_session_ids) as count from public.invoice_items
      where invoice_id = $1::uuid and cardinality(suspended_session_ids) > 0 order by created_at, id`,
    [invoiceId],
  );
  return {
    pending,
    removalBlocked: why ?? plans.find((p) => p.blocked)?.blocked ?? null,
    withdrawFirst:
      why === 'attended' || why === 'paid' ? { ...pending[first]!, reason: why } : null,
    remaining: await remainingWithout(meals.filter((m) => cancelsMeal(m, false))),
    remainingIfTodayCancelled: await remainingWithout(meals.filter((m) => cancelsMeal(m, true))),
    lastClassWithCard: plans.some((p) => p.lastClassWithCard),
    waived: await waivedOnInvoice(db, { orgId, invoiceIds: [invoiceId] }),
    suspendedDeducted: deducted as VoidPreview['suspendedDeducted'],
    meals,
  };
}

export type VoidChoice =
  /** 照原內容重開一張；`amounts` 是改過金額的明細，`dueDate` 沒給就沿用原本的 */
  | {
      readonly kind: 'reopen';
      readonly amounts: Readonly<Record<string, number>>;
      readonly dueDate?: string;
      /** 重開成 0 元會轉正式：繳費前刷卡那幾堂，行政看到的與勾的（#3490）；沒帶＝不補 */
      readonly arrivals?: ArrivalsInput;
    }
  /** 他不報了：走移除報名（R18，#3280） */
  | { readonly kind: 'remove'; readonly cancelTodayMeal?: boolean };

export type VoidOutcome =
  | { readonly status: 'not-found' }
  | { readonly status: 'blocked'; readonly reason: VoidBlockReason; readonly net: number }
  /** 有待繳費的報名會沒有帳單，卻沒說怎麼辦 */
  | { readonly status: 'choice-required' }
  /** 說了怎麼辦，但已經沒有這種報名（剛被移除或收了錢） */
  | { readonly status: 'choice-stale' }
  | { readonly status: 'bad-amounts' }
  | { readonly status: 'bad-due-date' }
  | { readonly status: 'arrivals-stale' }
  | { readonly status: 'removal-blocked'; readonly reason: RemovalRefusal }
  | {
      readonly status: 'done';
      readonly mealRecordsReleased: number;
      readonly removed: ReadonlyArray<{
        readonly enrollment: PendingEnrollment;
        readonly result: Extract<RemoveResult, { ok: true }>;
      }>;
      readonly reopened: {
        readonly id: string;
        readonly changes: ReadonlyArray<{ readonly from: number; readonly to: number }>;
        /** 重開成 0 元：沒有錢可收，報名當場正式（同報名時開 0 元單） */
        readonly activated: readonly ActivatedRow[];
        readonly completed: readonly ChangedRow[];
      } | null;
      /** 行政勾了「有來」的那幾堂（#3490） */
      readonly ticked: readonly TickedArrival[];
    };

/** 移除做到一半被擋：前面寫的要整筆退回 */
class RemovalBlocked extends Error {
  constructor(readonly reason: RemovalRefusal) {
    super(reason);
  }
}

/**
 * 作廢帳單，連同「待繳費的報名怎麼辦」一起做（擁有者 2026-12-24 R20，#3296）。
 * 全部同一筆交易：作廢了卻沒重開，會留下一個沒有帳單可收、也轉不了正式的學生。
 */
export async function voidInvoice(
  pool: Pool,
  input: {
    readonly orgId: string;
    readonly userId: string;
    readonly invoiceId: string;
    readonly reason: string;
    readonly today: string;
    readonly choice: VoidChoice | null;
  },
): Promise<VoidOutcome> {
  const { orgId, userId, invoiceId, reason, today, choice } = input;
  try {
    return await withTx(pool, async (db): Promise<VoidOutcome> => {
      // 鎖的順序同收款、移除：先帳單再報名
      const inv = await db.query<{ voided_at: string | null }>(
        'select voided_at from public.invoices where id = $1 and org_id = $2 for update',
        [invoiceId, orgId],
      );
      if (inv.rows.length === 0) return { status: 'not-found' };
      const paid = await db.query<{ kind: 'payment' | 'refund'; amount: string }>(
        'select kind, amount from public.payment_records where invoice_id = $1',
        [invoiceId],
      );
      const { net } = invoiceTotals(
        [],
        paid.rows.map((r) => ({ kind: r.kind, amount: Number(r.amount) })),
      );
      const packs = await db.query(
        `select 1 from public.session_packs p join public.invoice_items ii on ii.id = p.invoice_item_id
          where ii.invoice_id = $1 limit 1`,
        [invoiceId],
      );
      const blockedBy = voidBlockReason({
        voided: inv.rows[0]!.voided_at !== null,
        netPaid: net,
        // 重開時堂數跟著搬到新單、移除時跟著收掉；只有單純作廢才會留下沒收錢的堂數
        hasSessionPack: choice === null && packs.rows.length > 0,
      });
      // 鎖住這張上的待繳費報名再數：同一位的兩張同時作廢時，第二個會看到第一張已經作廢
      await db.query(
        `select 1 from public.enrollments
          where org_id = $1 and status = 'pending_payment'
            and id in (select enrollment_id from public.invoice_items where invoice_id = $2)
          order by id for update`,
        [orgId, invoiceId],
      );
      const pending = await pendingLeftWithoutInvoice(db, orgId, invoiceId);
      // 堂數包放最後講：待繳費的堂數制首張一定連著堂數，要先問怎麼辦，不是叫人去處理堂數
      if (blockedBy && blockedBy !== 'HAS_SESSION_PACK') {
        return { status: 'blocked', reason: blockedBy, net };
      }
      if (pending.length > 0 && !choice) return { status: 'choice-required' };
      if (pending.length === 0 && choice) return { status: 'choice-stale' };
      if (blockedBy) return { status: 'blocked', reason: blockedBy, net };

      if (choice?.kind === 'remove') {
        const removed = [];
        for (const enrollment of pending) {
          const result = await removeEnrollmentInTx(db, {
            orgId,
            enrollmentId: enrollment.id,
            userId,
            today,
            cancelTodayMeal: choice.cancelTodayMeal,
            reason,
          });
          if (!result.ok) throw new RemovalBlocked(result.reason);
          removed.push({ enrollment, result });
        }
        return {
          status: 'done',
          mealRecordsReleased: 0,
          removed,
          reopened: null,
          ticked: [],
        };
      }

      const reopened = choice?.kind === 'reopen' ? await reopenInvoice(db, input, choice) : null;
      if (typeof reopened === 'string') return { status: reopened };
      await markVoided(db, input);
      // 沒重開：這張上的少收一起取消，重開帳單後財務再填（#3434）
      if (!reopened) await cancelWaiversOnVoid(db, { orgId, invoiceIds: [invoiceId] });
      // 重開時餐費已經搬到新單，這裡只會放掉沒重開的
      const meals = await db.query(
        `update public.meal_records set invoice_item_id = null
          where org_id = $1
            and invoice_item_id in (select id from public.invoice_items where invoice_id = $2)`,
        [orgId, invoiceId],
      );
      const ticked =
        reopened && choice?.kind === 'reopen' && choice.arrivals
          ? await settleArrivalsInTx(db, {
              orgId,
              userId,
              enrollmentIds: reopened.activated.map((e) => e.id),
              paidAt: today,
              today,
              seen: choice.arrivals,
            })
          : [];
      return {
        status: 'done',
        mealRecordsReleased: meals.rowCount ?? 0,
        removed: [],
        reopened,
        ticked,
      };
    });
  } catch (err) {
    if (err instanceof RemovalBlocked) return { status: 'removal-blocked', reason: err.reason };
    if (err instanceof BadAmounts) return { status: 'bad-amounts' };
    if (err instanceof ArrivalsStale) return { status: 'arrivals-stale' };
    throw err;
  }
}

/** 重開時某班學費不夠減那班已經少收的（#3434）；丟出去讓交易整個回滾 */
export class BadAmounts extends Error {}

const markVoided = (
  db: PoolClient,
  i: { invoiceId: string; orgId: string; userId: string; reason: string },
) =>
  db.query(
    `update public.invoices set voided_at = now(), voided_by = $3, void_reason = $4
      where id = $1 and org_id = $2`,
    [i.invoiceId, i.orgId, i.userId, i.reason],
  );

/** 重開時換掉的那筆學費（待繳費改計費方式，#3373）；舊的堂數不搬，照新的堂數開一包 */
export interface ReplacedItem {
  readonly itemId: string;
  readonly type: 'tuition' | 'session_pack';
  readonly amount: number;
  readonly periodMonth: string | null;
  readonly billingPeriodId: string | null;
  readonly note: string | null;
  readonly billedSessions: number | null;
  readonly billedTotalSessions: number | null;
  readonly sessionCount: number | null;
}

/** 作廢舊的、重開一張。呼叫端要先鎖好帳單與報名、確認沒收過錢 */
export async function reissueInvoice(
  db: PoolClient,
  input: Parameters<typeof reopenInvoice>[1],
  choice: Extract<VoidChoice, { kind: 'reopen' }>,
  replace: ReplacedItem,
) {
  const reopened = await reopenInvoice(db, input, choice, replace);
  if (typeof reopened !== 'string') await markVoided(db, input);
  return reopened;
}

/** 照原內容（含同單別班、餐費）開新的一張；堂數、餐費紀錄、家長回報的轉帳跟著搬過去 */
async function reopenInvoice(
  db: PoolClient,
  input: {
    readonly orgId: string;
    readonly userId: string;
    readonly invoiceId: string;
    readonly reason: string;
    readonly today: string;
  },
  { amounts, dueDate: newDueDate }: Extract<VoidChoice, { kind: 'reopen' }>,
  replace?: ReplacedItem,
) {
  const { orgId, userId, invoiceId, reason, today } = input;
  // 少收、補收的明細照抄、不能改金額（#3434，擁有者 12-27：不重算）；沒勾堂的那筆也一起帶。
  // 刪課的課表更正少收（#3481）也照抄、不能改（不能撤回）；但改計費方式重算那班學費時不帶：
  // 重算用的是刪課後的課表，那堂已經不在分母裡，再帶就少收兩次（reviewer3 二讀 2）
  const { rows: all } = await db.query<{
    id: string;
    amount: number;
    enrollment_id: string | null;
    written: boolean;
    schedule_fix: boolean;
  }>(
    `select ii.id, ii.amount::int as amount, ii.enrollment_id,
            (ii.waiver_role is not null or a.reason = 'schedule_fix') as written,
            coalesce(a.reason = 'schedule_fix', false) as schedule_fix
       from public.invoice_items ii
       left join public.refund_actions a on a.id = ii.refund_action_id
      where ii.invoice_id = $1 order by ii.created_at, ii.id`,
    [invoiceId],
  );
  const repriced = replace ? all.find((i) => i.id === replace.itemId)?.enrollment_id : undefined;
  const items = all.filter((i) => !(i.schedule_fix && repriced && i.enrollment_id === repriced));
  const known = new Set(items.filter((i) => !i.written).map((i) => i.id));
  const amountOf = (item: { id: string; amount: number }) =>
    item.id === replace?.itemId ? replace.amount : (amounts[item.id] ?? item.amount);
  const total = items.reduce((sum, item) => sum + amountOf(item), 0);
  if (Object.keys(amounts).some((id) => !known.has(id)) || total < 0) return 'bad-amounts' as const;

  const { rows: heads } = await db.query<{ due_date: string | null }>(
    'select due_date::text as due_date from public.invoices where id = $1',
    [invoiceId],
  );
  // 沿用原期限，原本逾期就還是逾期（擁有者 12-25）；要延由行政改，改的那天不能是過去
  const oldDueDate = heads[0]!.due_date;
  const dueDate = newDueDate ?? oldDueDate;
  if (dueDate !== oldDueDate && dueDate! < today) return 'bad-due-date' as const;
  const { rows: created } = await db.query<{ id: string }>(
    `insert into public.invoices (org_id, campus_id, student_id, issued_at, due_date, note, created_by)
     select org_id, campus_id, student_id, $2::date, $3::date, note, $4 from public.invoices where id = $1
     returning id`,
    [invoiceId, today, dueDate, userId],
  );
  const newId = created[0]!.id;

  for (const item of items) {
    if (item.id === replace?.itemId) {
      await insertReplaced(db, { orgId, userId, today, newId }, replace);
      continue;
    }
    const amount = amountOf(item);
    const { rows } = await db.query<{ id: string }>(
      // 金額改過：原本的備註是舊金額的算法（「按 8/12 堂」），換成這次的原因
      `insert into public.invoice_items
         (invoice_id, type, enrollment_id, amount, billing_period_id, period_month, note,
          billed_sessions, billed_total_sessions, priced_at, refund_action_id, waiver_role, proof_action_id,
          suspended_session_ids,
          original_billing_period_id, original_period_month, original_period_label, moved_opens_on)
       select $2, ii.type, ii.enrollment_id, $3, ii.billing_period_id, ii.period_month,
              case when $4 then $5 else ii.note end,
              -- 堂數與開帳時間照抄第一張，改過金額也一樣（#3501）
              ii.billed_sessions, ii.billed_total_sessions,
              case when ii.type = 'tuition' then coalesce(ii.priced_at, i.created_at) end,
              ii.refund_action_id, ii.waiver_role, ii.proof_action_id,
              -- 金額改高＝停權那幾堂的錢又收了，當作沒扣（#3455）
              case when $3::numeric <= ii.amount then ii.suspended_session_ids end,
              -- 改過期的照抄（#3529）
              ii.original_billing_period_id, ii.original_period_month,
              ii.original_period_label, ii.moved_opens_on
         from public.invoice_items ii join public.invoices i on i.id = ii.invoice_id
        where ii.id = $1 returning id`,
      [item.id, newId, amount, amount !== item.amount, reason],
    );
    // 不收紀錄跟著明細搬到新單（金額不動）
    await db.query(
      `update public.session_waivers set invoice_id = $3, adjustment_item_id = $2
        where adjustment_item_id = $1 and org_id = $4`,
      [item.id, rows[0]!.id, newId, orgId],
    );
    // refund_actions：退過的教材跟著搬，新單那一列一樣不能再退
    for (const table of ['session_packs', 'meal_records', 'refund_actions']) {
      await db.query(
        `update public.${table} set invoice_item_id = $2 where invoice_item_id = $1 and org_id = $3`,
        [item.id, rows[0]!.id, orgId],
      );
    }
  }
  await db.query(
    `update public.payment_reports set invoice_id = $2
      where invoice_id = $1 and org_id = $3 and status = 'pending'`,
    [invoiceId, newId, orgId],
  );
  // 退費動作跟著少收明細搬過去，新單才撤得回來（#3434 二讀 2）；退的錢（payment_id）留在舊單，
  // 撤回時只能選「錢已經給了」（refund-revoke 的 refund-on-voided）
  await db.query(
    'update public.refund_actions set invoice_id = $2 where invoice_id = $1 and org_id = $3',
    [invoiceId, newId, orgId],
  );
  // 0 元的不收列沒掛明細，直接搬
  await db.query(
    `update public.session_waivers set invoice_id = $2
      where invoice_id = $1 and org_id = $3 and adjustment_item_id is null`,
    [invoiceId, newId, orgId],
  );
  // 學費改到不夠減那班已經少收的：擋（逐班算，不讓應收變負）
  for (const enrollmentId of new Set(items.filter((i) => i.written).map((i) => i.enrollment_id!))) {
    if ((await classFeeLeft(db, { orgId, invoiceId: newId, enrollmentId })) < 0)
      throw new BadAmounts();
  }
  return {
    id: newId,
    changes: items
      .filter((item) => amountOf(item) !== item.amount)
      .map((item) => ({ from: item.amount, to: amountOf(item) })),
    activated: total === 0 ? await activatePendingOnInvoice(db, orgId, newId, today) : [],
    completed: total === 0 ? await completeRequestsOnInvoice(db, orgId, newId) : [],
  };
}

async function insertReplaced(
  db: PoolClient,
  { orgId, userId, today, newId }: Record<'orgId' | 'userId' | 'today' | 'newId', string>,
  item: ReplacedItem,
) {
  const { rows } = await db.query<{ id: string; enrollment_id: string }>(
    `insert into public.invoice_items
       (invoice_id, type, enrollment_id, amount, billing_period_id, period_month, note,
        billed_sessions, billed_total_sessions, priced_at)
     select $2, $3::public.invoice_item_type, enrollment_id, $4, $5, $6, $7, $8, $9,
            case when $3::public.invoice_item_type = 'tuition' then now() end
       from public.invoice_items where id = $1
     returning id, enrollment_id`,
    [
      item.itemId,
      newId,
      item.type,
      item.amount,
      item.billingPeriodId,
      item.periodMonth,
      item.note,
      item.billedSessions,
      item.billedTotalSessions,
    ],
  );
  await db.query('delete from public.session_packs where invoice_item_id = $1 and org_id = $2', [
    item.itemId,
    orgId,
  ]);
  if (item.sessionCount !== null) {
    await db.query(
      `insert into public.session_packs
         (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id, created_by)
       values ($1, $2, $3, $4, $5, $6)`,
      [orgId, rows[0]!.enrollment_id, item.sessionCount, today, rows[0]!.id, userId],
    );
  }
}
