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

const OVERPAID_REASONS: ReadonlySet<string> = new Set(['overpaid', 'withdrawn', 'class_ended']);

const money = (n: number) => `${n.toLocaleString('en-US')} 元`;
/** 'YYYY-MM-DD' → 'M/D' */
const md = (d: string) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;

/**
 * 每筆少收／補收一行，不印每堂金額（每堂的數字是平均分的、勾堂也是選填）。
 * 「停課」只給停課名單（class_cancel）來的；其他有勾堂寫「12/9、12/10 的課不收」、沒勾寫「學費少收」。
 * 退多繳時列帳單上還沒印過的（proof_action_id is null），不看建立時間——重開會重抄明細。
 * `onlyAction` 給了＝只列這筆退費自己寫的少收（少收幾堂、退教材或餐費：證明只寫這次為什麼退）。
 */
async function unprintedWaivers(
  db: Pick<PoolClient, 'query'>,
  invoiceId: string,
  onlyAction: string | null,
): Promise<Array<{ id: string; label: string; value: number }>> {
  const { rows } = await db.query<{
    id: string;
    amount: number;
    role: string;
    cancel: boolean;
    dates: string[] | null;
    packs: number;
  }>(
    `select ii.id, ii.amount::int as amount, ii.waiver_role::text as role,
            coalesce(bool_or(w.source = 'class_cancel'), false) as cancel,
            array_agg(s.session_date::text order by s.session_date) filter (where s.id is not null) as dates,
            coalesce(sum(w.pack_count) filter (where w.session_pack_id is not null), 0)::int as packs
       from public.invoice_items ii
       left join public.session_waivers w on w.adjustment_item_id = ii.id
       left join public.sessions s on s.id = w.session_id
      where ii.invoice_id = $1 and ii.waiver_role is not null and ii.proof_action_id is null
        and ($2::uuid is null or ii.refund_action_id = $2)
        and ii.amount <> 0
      group by ii.id
      order by min(ii.created_at), ii.id`,
    [invoiceId, onlyAction],
  );
  return rows.map((r) => {
    if (r.role === 'recharge')
      return { id: r.id, label: `補收 ${money(r.amount)}`, value: -r.amount };
    const dates = [...new Set(r.dates ?? [])].map(md).join('、');
    const head = r.cancel
      ? dates
        ? `停課 ${dates}`
        : '停課'
      : dates
        ? `${dates} 的課不收`
        : r.packs > 0
          ? `退 ${r.packs} 堂` // 堂數制：寫退幾堂、不印單價（討論席 PR #3513）
          : '學費少收';
    return { id: r.id, label: `${head}：${money(-r.amount)}`, value: -r.amount };
  });
}

/**
 * 對帳句（PR #3513 對帳句定案）：除了收錯了每張都印、整句存進快照。
 * 已繳＝這張帳單的收款合計；之前退過＝這筆以外的退費（撤回選「還沒給」的收款紀錄已刪，自然不算；選「給了」的還在，算）；
 * 應繳＝這筆少收扣掉之後的；沒有任何少收明細（單純多繳）寫「應繳」而不是「調整後應繳」。
 */
async function settleLine(
  db: Pick<PoolClient, 'query'>,
  input: { invoiceId: string; paymentId: string; refund: number; due: number; adjusted: boolean },
): Promise<string> {
  // 轉班折抵（class_transfer）沒有退出現金：不算「之前退過」，另寫「其中 N 元已轉到新班」（#3299）
  const { rows } = await db.query<{ paid: number; before: number; moved: number }>(
    `select coalesce(sum(amount) filter (where kind = 'payment'), 0)::int as paid,
            coalesce(sum(amount) filter (where kind = 'refund' and id <> $2 and method <> 'class_transfer'), 0)::int as before,
            coalesce(sum(amount) filter (where kind = 'refund' and method = 'class_transfer'), 0)::int as moved
       from public.payment_records where invoice_id = $1`,
    [input.invoiceId, input.paymentId],
  );
  const { paid, before, moved } = rows[0] ?? { paid: 0, before: 0, moved: 0 };
  const due = `${input.adjusted ? '調整後應繳' : '應繳'} ${money(input.due)}`;
  const head = `這張帳單已繳 ${money(paid)}${moved > 0 ? `，其中 ${money(moved)}已轉到新班` : ''}`;
  return before > 0
    ? `${head}，之前退過 ${money(before)}，${due}，這次退回 ${money(input.refund)}`
    : moved > 0
      ? `${head}，${due}，這次退回 ${money(input.refund)}`
      : `${head}，${due}，退回 ${money(input.refund)}`;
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
    /** 這筆減完之後的應繳（plan.total − plan.lowerBy），對帳句用（PR #3513 對帳句定案規則 1） */
    due: number;
    /** 這筆退的教材／餐（不是少收明細的那種）：一行 */
    own: { label: string; value: number } | null;
  },
): Promise<void> {
  let lines: string[];
  if (input.reason === 'mistake') {
    // 收錯了：只這一行，不印對帳句（定案規則 5）
    lines = [`收錯了，已收的全退：${money(input.refund)}`];
  } else {
    // 退多繳才列帳單上所有還沒印過的少收；其他原因只列這筆自己的那一行（計畫席讀 diff 12-27）
    const waivers = await unprintedWaivers(
      db,
      input.invoiceId,
      OVERPAID_REASONS.has(input.reason) ? null : input.actionId,
    );
    const listed = input.own ? [...waivers, input.own] : waivers;
    lines = listed.map((l) => l.label);
    lines.push(await settleLine(db, { ...input, adjusted: listed.length > 0 }));
    if (waivers.length > 0) {
      await db.query(
        'update public.invoice_items set proof_action_id = $2 where id = any($1::uuid[])',
        [waivers.map((w) => w.id), input.actionId],
      );
    }
  }
  // 經手人照 resolveDisplayName 的順序：這個機構的 staff.display_name → parents.name → ba_user.name
  // （改顯示名稱只寫 staff／parents，不寫 ba_user；display-name.ts）
  const { rows } = await db.query<{ name: string }>(
    `select coalesce(nullif(trim(st.display_name), ''), nullif(trim(pa.name), ''), trim(u.name), '') as name
       from public.ba_user u
       left join public.staff st on st.user_id = u.id and st.org_id = $2
       left join public.parents pa on pa.user_id = u.id and pa.org_id = $2
      where u.id = $1
      limit 1`,
    [input.userId, input.orgId],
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
  };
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
    campus_name: string;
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
       -- 印錢所在那張帳單的分校（#3298：一張帳單只屬於一間）
       join public.campuses c on c.id = i.campus_id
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
    campus: { name: r.campus_name, address: r.address, phone: r.phone },
  };
}
