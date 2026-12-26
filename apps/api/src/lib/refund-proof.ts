import type { PoolClient } from 'pg';

/**
 * 退費證明（#3505）：退到錢的那一筆退費，存檔同一個交易把「為什麼退」算好存進 refund_actions.proof，
 * 正本、補印、通知都讀這份——撤回、作廢、重開之後明細會變，補印要跟家長手上那張一字不差。
 * 設計見 issue 留言 8101428690、8101438637（定案）。
 */
export interface ProofSnapshot {
  readonly lines: readonly string[];
  readonly handlerName: string;
}

const money = (n: number) => `${n.toLocaleString('en-US')} 元`;
/** 'YYYY-MM-DD' → 'M/D' */
const md = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;

/**
 * 每筆少收／補收一行，不印每堂金額（每堂的數字是平均分的、勾堂也是選填）。
 * 「停課」只給停課名單（class_cancel）來的；其他有勾堂寫「12/9、12/10 的課不收」、沒勾寫「學費少收」。
 * 退多繳時列帳單上還沒印過的（proof_action_id is null），不看建立時間——重開會重抄明細。
 */
async function unprintedWaivers(
  db: Pick<PoolClient, 'query'>,
  invoiceId: string,
): Promise<Array<{ id: string; label: string; value: number }>> {
  const { rows } = await db.query<{
    id: string;
    amount: number;
    role: string;
    cancel: boolean;
    dates: string[] | null;
  }>(
    `select ii.id, ii.amount::int as amount, ii.waiver_role::text as role,
            coalesce(bool_or(w.source = 'class_cancel'), false) as cancel,
            array_agg(s.session_date::text order by s.session_date) filter (where s.id is not null) as dates
       from public.invoice_items ii
       left join public.session_waivers w on w.adjustment_item_id = ii.id
       left join public.sessions s on s.id = w.session_id
      where ii.invoice_id = $1 and ii.waiver_role is not null and ii.proof_action_id is null
        and ii.amount <> 0
      group by ii.id
      order by min(ii.created_at), ii.id`,
    [invoiceId],
  );
  return rows.map((r) => {
    if (r.role === 'recharge')
      return { id: r.id, label: `補收：−${money(r.amount)}`, value: -r.amount };
    const dates = [...new Set(r.dates ?? [])].map(md).join('、');
    const head = r.cancel
      ? dates
        ? `停課 ${dates}`
        : '停課'
      : dates
        ? `${dates} 的課不收`
        : '學費少收';
    return { id: r.id, label: `${head}：${money(-r.amount)}`, value: -r.amount };
  });
}

/** 在 commitRefundInTx 寫完明細之後呼叫；只在退到錢（有收款紀錄）時呼叫 */
export async function writeProofInTx(
  db: PoolClient,
  input: {
    orgId: string;
    invoiceId: string;
    actionId: string;
    paymentId: string;
    userId: string;
    reason: string;
    refund: number;
    /** 這筆退的教材／餐（不是少收明細的那種）：一行 */
    own: { label: string; value: number } | null;
  },
): Promise<void> {
  let lines: string[];
  if (input.reason === 'mistake') {
    lines = [`收錯了，已收的全退：${money(input.refund)}`];
  } else {
    const waivers = await unprintedWaivers(db, input.invoiceId);
    const listed = input.own ? [...waivers, input.own] : waivers;
    lines = listed.map((l) => l.label);
    const sum = listed.reduce((s, l) => s + l.value, 0);
    if (sum > input.refund) {
      lines.push(
        `少收 ${money(sum)}，扣掉還沒繳的 ${money(sum - input.refund)}，實退 ${money(input.refund)}`,
      );
    } else if (sum < input.refund) {
      lines.push(`多繳 ${money(input.refund - sum)}退回`);
    }
    if (waivers.length > 0) {
      await db.query(
        'update public.invoice_items set proof_action_id = $2 where id = any($1::uuid[])',
        [waivers.map((w) => w.id), input.actionId],
      );
    }
  }
  const { rows } = await db.query<{ name: string }>(
    'select name from public.ba_user where id = $1',
    [input.userId],
  );
  const proof: ProofSnapshot = { lines, handlerName: rows[0]?.name ?? '' };
  await db.query(
    `update public.refund_actions
        set proof = $2::jsonb,
            receipt_no = (select receipt_no from public.payment_records where id = $3)
      where id = $1 and org_id = $4`,
    [input.actionId, JSON.stringify(proof), input.paymentId, input.orgId],
  );
}

export interface RefundProof {
  readonly receiptNo: number;
  readonly lines: readonly string[];
  readonly handlerName: string;
  readonly amount: number;
  readonly method: string;
  readonly paidAt: string;
  /** 撤回選「錢已經給了」：紙本仍有效，補印加一行「這筆退費 M/D 已撤回」 */
  readonly revokedAt: string | null;
  /** 錢所在的那張（作廢重開後是舊單） */
  readonly invoiceNo: string | null;
  readonly invoiceVoided: boolean;
  /** 作廢重開：退費動作搬去的新單編號 */
  readonly reissuedAs: string | null;
  readonly studentName: string;
  readonly orgName: string;
  readonly campus: {
    readonly name: string;
    readonly address: string | null;
    readonly phone: string | null;
  } | null;
}

/**
 * 補印讀這支：用收款紀錄（payment_id）找，作廢的舊單也找得到。
 * 撤回選「還沒給」會刪掉收款紀錄 → 找不到（不能再印）。
 */
export async function refundProof(
  db: Pick<PoolClient, 'query'>,
  input: {
    orgId: string;
    paymentId: string;
    /** 網址上的帳單：錢所在的舊單或動作搬去的新單都可以 */ invoiceId?: string;
  },
): Promise<RefundProof | null> {
  const { rows } = await db.query<{
    receipt_no: number;
    proof: ProofSnapshot;
    amount: number;
    method: string;
    paid_at: string;
    revoked_at: string | null;
    invoice_no: string | null;
    voided: boolean;
    reissued_as: string | null;
    student_name: string;
    org_name: string;
    campus_name: string | null;
    address: string | null;
    phone: string | null;
  }>(
    `select ra.receipt_no, ra.proof, p.amount::int as amount, p.method::text as method,
            p.paid_at::text as paid_at, ra.revoked_at::text as revoked_at,
            i.invoice_no, i.voided_at is not null as voided,
            case when ra.invoice_id <> i.id then ni.invoice_no end as reissued_as,
            st.name as student_name, o.name as org_name,
            c.name as campus_name, c.address, c.phone
       from public.refund_actions ra
       join public.payment_records p on p.id = ra.payment_id
       join public.invoices i on i.id = p.invoice_id
       join public.invoices ni on ni.id = ra.invoice_id
       join public.students st on st.id = i.student_id
       join public.organizations o on o.id = ra.org_id
       -- 帳單的 campus_id 沒人填：用明細那班的分校（同轉帳回報通知 notifyPaymentReported）
       left join public.campuses c on c.id = coalesce(i.campus_id, (
         select cl.campus_id from public.invoice_items ii
           join public.enrollments e on e.id = ii.enrollment_id
           join public.classes cl on cl.id = e.class_id
          where ii.invoice_id = i.id order by ii.created_at limit 1))
      where ra.payment_id = $1 and ra.org_id = $2 and ra.proof is not null
        and ($3::uuid is null or $3 in (p.invoice_id, ra.invoice_id))`,
    [input.paymentId, input.orgId, input.invoiceId ?? null],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    receiptNo: r.receipt_no,
    lines: r.proof.lines,
    handlerName: r.proof.handlerName,
    amount: r.amount,
    method: r.method,
    paidAt: r.paid_at,
    revokedAt: r.revoked_at,
    invoiceNo: r.invoice_no,
    invoiceVoided: r.voided,
    reissuedAs: r.reissued_as,
    studentName: r.student_name,
    orgName: r.org_name,
    campus: r.campus_name ? { name: r.campus_name, address: r.address, phone: r.phone } : null,
  };
}

/** 撤回後要不要通知家長（看帳單、不看錢給了沒）：還要繳變多→owe_more；選「還沒給」→cancelled；其他不發 */
export type RevokeNotice = 'owe_more' | 'cancelled' | null;

export async function owedOn(db: Pick<PoolClient, 'query'>, invoiceId: string): Promise<number> {
  const { rows } = await db.query<{ owed: number }>(
    `select greatest(0,
              (select coalesce(sum(amount), 0) from public.invoice_items where invoice_id = $1)
            - (select coalesce(sum(case when kind = 'refund' then -amount else amount end), 0)
                 from public.payment_records where invoice_id = $1))::int as owed`,
    [invoiceId],
  );
  return rows[0]?.owed ?? 0;
}
