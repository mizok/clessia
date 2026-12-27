import type { PoolClient } from 'pg';

import type { Queryable } from './identity-sql';
import { readHead } from './refunds';

/**
 * 待退清單（#3477 PR2，計畫席 12-27 定甲）：沒作廢、已繳比應繳多的帳單。
 * 退完（已繳 ≤ 應繳）自然不列；財務選「不退」寫原因 → 記一筆 refund_actions（reason keep_overpaid，
 * amount＝當時多繳多少、note＝原因）。多繳金額跟記下的不同（之後又繳、部分退掉），或記了之後又有收款或退費，就回到清單，
 * 不然多收的錢會藏起來。待辦列的數字跟點開的清單用同一支（數字＝筆數）。
 * 每句帶 org_id（c1）；分校照帳單分校（#3458）。
 */
/**
 * 還算數的「決定不退」：沒撤回、金額＝現在多繳的，而且記了之後這張沒再收款或退費。
 * 只比金額不夠：不退 500 → 直接退 500 → 又多繳 500，同額會被舊的決定藏起來、也不能重記（主審核席 #3579）。
 * 清單與記錄共用這一句；`$1` 是 org_id
 */
const standingKeepSql = (invoice: string, overpaid: string) =>
  `exists (select 1 from public.refund_actions k
            where k.org_id = $1::uuid and k.invoice_id = ${invoice} and k.reason = 'keep_overpaid'
              and k.revoked_at is null and k.amount = ${overpaid}
              and not exists (select 1 from public.payment_records p
                               where p.invoice_id = k.invoice_id and p.created_at > k.created_at))`;

export interface OverpaidRow {
  readonly invoiceId: string;
  readonly invoiceNo: string | null;
  readonly studentId: string;
  readonly studentName: string;
  readonly classNames: readonly string[];
  readonly total: number;
  readonly netPaid: number;
  readonly overpaid: number;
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
                   where ii.invoice_id = t.id order by c.name) as class_names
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
