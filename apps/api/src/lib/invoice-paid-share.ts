/**
 * 一張帳單收到的錢，各項算繳了多少（#3754 定案）。收款只記在帳單、不記是繳哪一項，所以要分。
 * 家長繳費頁每班的「已繳」、提早結束班級預覽的「已繳」都用這一份，兩邊數字才會一樣。只影響看到的數字，不改帳。
 *
 * 已繳 ＝ 這項剩下的 ÷ 各項剩下的合計 × min(整張淨收, 整張應繳)
 *
 * 「這項剩下的」＝原金額，扣掉指名扣它的：
 * - 退教材：扣 `refund_actions.invoice_item_id` 那一項（同班的學費不動）
 * - 少收與補收、刪課的課表更正（`schedule_fix`，#3481）、有指名班的折扣：扣那一班的學費或堂數。同班有好幾個月時，查得到是哪堂的歸那堂**原本的日期**
 *   那個月，查不到的在那幾項間照比例
 * - 沒指名的（整張的折扣、退教材找不到是哪一項、指名的班在這張沒有學費）：不用另外扣，
 *   應繳已經少了，分的時候自然照比例
 */
import type { Queryable } from './identity-sql';

export interface ShareItem {
  readonly id: string;
  readonly type: string;
  readonly enrollmentId: string | null;
  readonly amount: number;
  /** 學費收的是哪一段（月繳那個月、期繳那一期） */
  readonly from: string | null;
  readonly to: string | null;
  readonly waiverRole: 'waive' | 'recharge' | null;
  readonly refundActionId: string | null;
  /** 退教材那筆負明細退的是哪一項 */
  readonly refundedItemId: string | null;
  /** 退費動作的原因（`refund_actions.reason`）：`schedule_fix`＝刪課的課表更正 */
  readonly refundReason: string | null;
}

export interface ShareInvoice {
  readonly id: string;
  /** 收款 − 退費 */
  readonly netPaid: number;
  readonly items: readonly ShareItem[];
  /** 有記到哪一堂的少收：現在的金額（補收過的是 0）、那堂原本的日期 */
  readonly waived: ReadonlyArray<{
    readonly enrollmentId: string;
    readonly date: string;
    readonly amount: number;
  }>;
}

const isClassFee = (i: ShareItem) => i.type === 'tuition' || i.type === 'session_pack';

/** 每一項已繳多少（明細 id → 元）；只有收費的那幾項，扣錢與補收的明細不在裡面 */
export function paidByItem(invoice: ShareInvoice): Map<string, number> {
  const { items } = invoice;
  const charges = items.filter((i) => i.amount > 0 && i.waiverRole !== 'recharge');
  const left = new Map(charges.map((i) => [i.id, i.amount]));
  const take = (id: string, amount: number) =>
    left.set(id, Math.max(0, (left.get(id) ?? 0) - amount));

  /** 每班要扣的合計（補收是負的，抵掉少收） */
  const byClass = new Map<string, number>();
  for (const i of items) {
    if (left.has(i.id)) continue;
    // 有退費動作、不是少收、不是課表更正＝退教材：不能算到同班的學費上。
    // 課表更正（刪課少收，waiver_role 空）跟少收一樣扣自己那班（#3481）
    if (i.refundActionId && !i.waiverRole && i.refundReason !== 'schedule_fix') {
      if (i.refundedItemId && left.has(i.refundedItemId)) take(i.refundedItemId, -i.amount);
    } else if (i.enrollmentId) {
      byClass.set(i.enrollmentId, (byClass.get(i.enrollmentId) ?? 0) - i.amount);
    }
  }
  for (const [enrollmentId, total] of byClass) {
    const fees = charges.filter((i) => i.enrollmentId === enrollmentId && isClassFee(i));
    let rest = total;
    for (const w of invoice.waived) {
      if (w.enrollmentId !== enrollmentId) continue;
      const fee = fees.find((i) => i.from && i.to && i.from <= w.date && w.date <= i.to);
      if (!fee) continue;
      // 只減真的扣到的：那個月扣到 0 還有剩，留給這班其他月，不然會變成別班幫它少
      const before = left.get(fee.id)!;
      take(fee.id, w.amount);
      rest -= before - left.get(fee.id)!;
    }
    const sum = fees.reduce((n, i) => n + left.get(i.id)!, 0);
    if (sum > 0) for (const i of fees) take(i.id, (left.get(i.id)! * rest) / sum);
  }

  const due = items.reduce((n, i) => n + i.amount, 0);
  const paid = Math.max(0, Math.min(invoice.netPaid, due));
  const sum = [...left.values()].reduce((n, x) => n + x, 0);
  return new Map([...left].map(([id, x]) => [id, sum > 0 ? Math.round((x * paid) / sum) : 0]));
}

/** 讀 `paidByItem` 要的資料，只讀不算；作廢的不回。給 `studentId` 就只回那位學生的（家長端） */
export async function readInvoiceShareInput(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly invoiceIds: readonly string[];
    readonly studentId?: string;
  },
): Promise<ShareInvoice[]> {
  if (input.invoiceIds.length === 0) return [];
  const { rows } = await db.query(
    `select i.id,
            (select coalesce(sum(case p.kind when 'refund' then -p.amount else p.amount end), 0)::int
               from public.payment_records p
              where p.org_id = i.org_id and p.invoice_id = i.id) as "netPaid",
            coalesce((select json_agg(json_build_object(
                        'id', ii.id, 'type', ii.type, 'enrollmentId', ii.enrollment_id,
                        'amount', ii.amount::int,
                        'from', coalesce(ii.period_month, bp.start_date),
                        'to', coalesce((ii.period_month + interval '1 month - 1 day')::date, bp.end_date),
                        'waiverRole', ii.waiver_role, 'refundActionId', ii.refund_action_id,
                        'refundedItemId', a.invoice_item_id, 'refundReason', a.reason) order by ii.created_at, ii.id)
                        from public.invoice_items ii
                        left join public.billing_periods bp on bp.id = ii.billing_period_id
                        left join public.refund_actions a
                          on a.id = ii.refund_action_id and a.org_id = i.org_id
                       where ii.invoice_id = i.id), '[]') as items,
            -- 調過課的看最早那次改期之前的日期（同 period-sessions 的歸期）
            coalesce((select json_agg(json_build_object(
                        'enrollmentId', w.enrollment_id, 'amount', w.amount,
                        'date', coalesce(
                          (select sc.original_session_date from public.schedule_changes sc
                            where sc.session_id = s.id and sc.change_type = 'reschedule'
                              and sc.original_session_date is not null
                            order by sc.created_at, sc.id limit 1), s.session_date)))
                        from public.session_waivers w
                        join public.sessions s on s.id = w.session_id and s.org_id = w.org_id
                       where w.org_id = i.org_id and w.invoice_id = i.id and w.amount > 0), '[]') as waived
       from public.invoices i
      where i.org_id = $1::uuid and i.id = any($2::uuid[]) and i.voided_at is null
        and ($3::uuid is null or i.student_id = $3::uuid)`,
    [input.orgId, [...input.invoiceIds], input.studentId ?? null],
  );
  return rows as ShareInvoice[];
}
