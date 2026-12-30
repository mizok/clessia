import type { PoolClient } from 'pg';

import type { Queryable } from './identity-sql';
import { RECHARGED_SQL } from './refund-revoke';
import { readHead } from './refunds';

/**
 * 待退清單（#3477 PR2，計畫席 12-27 定甲）：沒作廢、已繳比應繳多的帳單。
 * 退完（已繳 ≤ 應繳）自然不列；財務選「不退」寫原因 → 記一筆 refund_actions（reason keep_overpaid，
 * amount＝當時多繳多少、note＝原因）。多繳金額跟記下的不同（之後又繳、部分退掉），或記了之後又有收款或退費，就回到清單，
 * 不然多收的錢會藏起來。待辦列的數字跟點開的清單用同一支（數字＝筆數）。
 * 每句帶 org_id（c1）；分校照帳單分校（#3458）。
 */
/**
 * 還算數的「決定不退」：沒撤回、金額＝現在多繳的，而且記了之後這張帳單沒有變過——沒有新的收款或退款、
 * 沒有新的明細（補收一堂、整筆補收、手動加明細與折扣），也沒有新增或撤回的退費。帳單變了就要重新決定，
 * 往多問一次的方向錯，不讓該退的錢默默藏起來（#3617，討論席定、反方席同意）。
 * 只比金額不夠：不退 500 → 直接退 500 → 又多繳 500，同額會被舊的決定藏起來、也不能重記（主審核席 #3579）；
 * 停課退錢 → 不退 → 撤回 → 重選退錢也是同額（#3617）。
 * 退費不算的兩種：「不退」自己（不能自己讓自己失效），與退班、班結束的決定 `withdrawal_settle`／`class_end_settle`——全部照收時也寫一筆 0 元，
 * 算進來別人照收就會白問一次；退班真的減了帳單會留新明細，上面那句抓得到。之後加的收班決定也照這樣排除。
 * ponytail: 刪明細、取消已開帳的餐（cancelMeals）直接改金額、不留痕跡；要先刪一筆折扣再取消餐、金額又剛好一樣才會漏，
 *   不為它加欄位，真的遇到再給明細記刪除時間。
 * 清單、記錄、停課頁頂端的人數共用這一句；`$1` 是 org_id
 */
export const standingKeepSql = (invoice: string, overpaid: string) =>
  `exists (select 1 from public.refund_actions k
            where k.org_id = $1::uuid and k.invoice_id = ${invoice} and k.reason = 'keep_overpaid'
              and k.revoked_at is null and k.amount = ${overpaid}
              and not exists (select 1 from public.payment_records p
                               where p.invoice_id = k.invoice_id and p.created_at > k.created_at)
              and not exists (select 1 from public.invoice_items ii
                               where ii.invoice_id = k.invoice_id and ii.created_at > k.created_at)
              and not exists (select 1 from public.refund_actions r
                               where r.invoice_id = k.invoice_id
                                 and r.reason not in ('keep_overpaid', 'withdrawal_settle', 'class_end_settle')
                                 and (r.created_at > k.created_at or r.revoked_at > k.created_at)))`;

/**
 * 這張多繳是哪幾班退班來的（#3512）：退班減過、沒加回、減了之後這張還沒退過錢的班名；空的＝不是退班造成的。
 * 認明細連到的退費動作，不比對備註（手打的折扣也可能寫「退班：」）。之後退過錢就不算：退完了、別班又多繳，
 * 不能再說這班結算中。作廢重開時退費動作跟著搬、退的錢留在舊單，所以兩邊都看。
 * 轉班共用退班結算（#3299）：退費原因一樣是 withdrawal_settle，靠新報名指回舊報名分；`transferOnly` 只算轉班的。
 * 轉班折抵（class_transfer）不算「之後退過錢」：抵完還多的那段一樣是轉班結算中。`$1` 是 org_id
 */
const settlingClassesSql = (invoice: string, transferOnly = false) =>
  `array(select distinct c.name
           from public.invoice_items w
           join public.refund_actions a on a.id = w.refund_action_id and a.org_id = $1::uuid
           join public.enrollments e on e.id = a.enrollment_id
           join public.classes c on c.id = e.class_id
          where w.invoice_id = ${invoice} and w.amount < 0 and a.reason = 'withdrawal_settle'
            ${transferOnly ? 'and exists (select 1 from public.enrollments t where t.transferred_from_enrollment_id = e.id)' : ''}
            and not (${RECHARGED_SQL})
            and not exists (select 1 from public.payment_records p
                             where p.invoice_id = w.invoice_id and p.kind = 'refund'
                               and p.method <> 'class_transfer' and p.created_at > a.created_at)
            and not exists (select 1 from public.refund_actions r
                             where r.invoice_id = w.invoice_id and r.payment_id is not null
                               and r.created_at > a.created_at)
          order by c.name)`;

export interface WithdrawSettling {
  /** 退了、帳還沒結完的班 */
  readonly classNames: readonly string[];
  /** 財務決定不退，而且還算數 */
  readonly kept: boolean;
  /** 其中有轉班來的（#3299）：家長端寫「轉班」 */
  readonly transfer: boolean;
}

/** 家長端（#3512）：這個孩子的多繳帳單裡，退班造成的那幾張。不是退班來的不在結果裡 */
export async function withdrawSettling(
  db: Queryable,
  input: { orgId: string; studentId: string; invoiceIds: readonly string[] },
): Promise<Map<string, WithdrawSettling>> {
  const { rows } = await db.query(
    `with t as (
       select i.id,
              (coalesce((select sum(case when p.kind = 'refund' then -p.amount else p.amount end)
                           from public.payment_records p where p.invoice_id = i.id), 0)
             - coalesce((select sum(ii.amount) from public.invoice_items ii where ii.invoice_id = i.id), 0))::int as overpaid
         from public.invoices i
        where i.org_id = $1::uuid and i.student_id = $2::uuid and i.id = any($3::uuid[]) and i.voided_at is null
     )
     select t.id, ${settlingClassesSql('t.id')} as class_names,
            cardinality(${settlingClassesSql('t.id', true)}) > 0 as transfer,
            ${standingKeepSql('t.id', 't.overpaid')} as kept
       from t where t.overpaid > 0`,
    [input.orgId, input.studentId, input.invoiceIds],
  );
  return new Map(
    (rows as Array<{ id: string; class_names: string[]; kept: boolean; transfer: boolean }>)
      .filter((r) => r.class_names.length > 0)
      .map((r) => [r.id, { classNames: r.class_names, kept: r.kept, transfer: r.transfer }]),
  );
}

export interface OverpaidRow {
  readonly invoiceId: string;
  readonly invoiceNo: string | null;
  readonly studentId: string;
  readonly studentName: string;
  readonly classNames: readonly string[];
  readonly total: number;
  readonly netPaid: number;
  readonly overpaid: number;
  /** 退班造成的：決定不退之後，家長會在帳單看到一句（#3512）；轉班也算 */
  readonly fromWithdrawal: boolean;
  /** 轉班造成的（#3299）：寫「轉班」 */
  readonly fromTransfer: boolean;
}

export async function overpaidQueue(
  db: Queryable,
  input: { orgId: string; campusIds: readonly string[] | null },
): Promise<OverpaidRow[]> {
  const { rows } = await db.query(
    `with t as (
       select i.id, i.invoice_no, i.student_id, i.issued_at, i.created_at,
              coalesce((select sum(ii.amount) from public.invoice_items ii where ii.invoice_id = i.id), 0)::int as total,
              coalesce((select sum(case when p.kind = 'refund' then -p.amount else p.amount end)
                          from public.payment_records p where p.invoice_id = i.id), 0)::int as net_paid
         from public.invoices i
        where i.org_id = $1::uuid and i.voided_at is null
          and ($2::uuid[] is null or i.campus_id = any($2::uuid[]))
     )
     select t.id, t.invoice_no, t.student_id, s.name as student_name, t.total, t.net_paid,
            array(select distinct c.name from public.invoice_items ii
                    join public.enrollments e on e.id = ii.enrollment_id
                    join public.classes c on c.id = e.class_id
                   where ii.invoice_id = t.id order by c.name) as class_names,
            cardinality(${settlingClassesSql('t.id')}) > 0 as from_withdrawal,
            cardinality(${settlingClassesSql('t.id', true)}) > 0 as from_transfer
       from t join public.students s on s.id = t.student_id
      where t.net_paid > t.total
        and not ${standingKeepSql('t.id', 't.net_paid - t.total')}
      order by t.issued_at, t.created_at, t.id`,
    [input.orgId, input.campusIds],
  );
  return (
    rows as Array<{
      id: string;
      invoice_no: string | null;
      student_id: string;
      student_name: string;
      total: number;
      net_paid: number;
      class_names: string[];
      from_withdrawal: boolean;
      from_transfer: boolean;
    }>
  ).map((r) => ({
    invoiceId: r.id,
    invoiceNo: r.invoice_no,
    studentId: r.student_id,
    studentName: r.student_name,
    classNames: r.class_names,
    total: r.total,
    netPaid: r.net_paid,
    overpaid: r.net_paid - r.total,
    fromWithdrawal: r.from_withdrawal,
    fromTransfer: r.from_transfer,
  }));
}

export type KeepOverpaidResult =
  | { status: 'done'; actionId: string; overpaid: number }
  | { status: 'error'; error: 'not-found' | 'voided' | 'stale' | 'not-overpaid' | 'already-kept' };

/** 選「不退」：鎖帳單、照畫面看到的應繳已繳比（不同＝stale），記一筆 keep_overpaid */
export async function keepOverpaidInTx(
  db: PoolClient,
  input: {
    orgId: string;
    userId: string;
    invoiceId: string;
    note: string;
    expected: { total: number; netPaid: number };
  },
): Promise<KeepOverpaidResult> {
  const { orgId, invoiceId } = input;
  await db.query('select 1 from public.invoices where id = $1 and org_id = $2 for update', [
    invoiceId,
    orgId,
  ]);
  const head = await readHead(db, orgId, invoiceId);
  if (!head) return { status: 'error', error: 'not-found' };
  if (head.voided) return { status: 'error', error: 'voided' };
  if (head.total !== input.expected.total || head.netPaid !== input.expected.netPaid) {
    return { status: 'error', error: 'stale' };
  }
  const overpaid = head.netPaid - head.total;
  if (overpaid <= 0) return { status: 'error', error: 'not-overpaid' };
  const { rows: kept } = await db.query<{ kept: boolean }>(
    `select ${standingKeepSql('$2::uuid', '$3::int')} as kept`,
    [orgId, invoiceId, overpaid],
  );
  if (kept[0]?.kept) return { status: 'error', error: 'already-kept' };
  const { rows } = await db.query<{ id: string }>(
    `insert into public.refund_actions (org_id, invoice_id, reason, amount, note, created_by)
     values ($1, $2, 'keep_overpaid', $3, $4, $5) returning id`,
    [orgId, invoiceId, overpaid, input.note, input.userId],
  );
  return { status: 'done', actionId: rows[0]!.id, overpaid };
}
