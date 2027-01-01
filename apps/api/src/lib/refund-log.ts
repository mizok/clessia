import type { PoolClient } from 'pg';
import type { ProofSnapshot } from './refund-proof';

/**
 * 退費紀錄（#3560，擁有者 12-27 定案、12-30 看過稿）：一列一筆已經退出去的錢。設計全文在 #3560 的留言。
 *
 * 取兩邊，只查一邊會漏：
 * 1. `payment_records` 的退款（真的退出去的錢，含「錢已給又撤回」——那筆收款紀錄還在）。用 `refund_actions.payment_id`
 *    對到原因、證明號碼、經手人；**對不到動作的也列**（報表的退款總額算了它們，合計要對得上）。
 * 2. 「錢沒給就撤回」的 `refund_actions`：收款紀錄已刪（外鍵 on delete set null → `payment_id` 是 null），
 *    **只收有退費證明號碼的**（反方席 12-30）：真的退過錢才有號碼。決定不退後撤回、只減帳單後撤回、
 *    改過的 0 元決定（退班、班結束、不退多繳）都沒有號碼，自然不進來。只列出來看，不算合計。
 *
 * 跟報表一致（`routes/reports.ts` 營收的退款）：月份照 `paid_at`（錢沒給的照動作建立的台北日期），
 * 分校照**錢所在那張帳單**的 `invoices.campus_id`（作廢重開過的照舊單，跟退費證明一樣）。
 * 直接用 pg 讀，不經 PostgREST 的 1000 筆上限。每句帶 org_id（c1）。
 */

/** 退費原因的字：照退費視窗（refund-dialog）的說法；畫面與匯出共用這份（設計：對照表只放一處） */
export const REFUND_REASON_LABEL: Readonly<Record<string, string>> = {
  overpaid: '退多繳的',
  withdrawn: '退班後退多繳的',
  class_ended: '班結束後退多繳的',
  sessions: '有幾堂不收',
  item: '退教材或餐費',
  mistake: '收錯了，全退',
  transfer: '轉班',
};

/** 帳單上沒有班時寫項目（反方席：試聽費收錯全退、只有餐費或教材的帳單） */
const ITEM_LABEL: Readonly<Record<string, string>> = {
  trial: '試聽費',
  meal: '餐費',
  misc: '雜項',
  session_pack: '堂數包',
  tuition: '學費',
};

export const REFUND_METHOD_LABEL: Readonly<Record<string, string>> = {
  cash: '現金',
  transfer: '轉帳',
};

export type RefundLogStatus = 'normal' | 'revoked_paid' | 'revoked_unpaid';

export const REFUND_STATUS_LABEL: Readonly<Record<RefundLogStatus, string>> = {
  normal: '',
  revoked_paid: '已撤回，錢已給，家長要再繳',
  revoked_unpaid: '已撤回，錢沒給',
};

export interface RefundLogRow {
  /** 有收款紀錄的用它（補印要帶）；錢沒給就撤回的是 null */
  readonly paymentId: string | null;
  /** 錢所在的那張帳單（補印網址帶這張） */
  readonly invoiceId: string;
  readonly date: string;
  readonly studentName: string;
  /** 指定的班 → 那班；沒指定 → 帳單上全部的班；沒有班 → 項目 */
  readonly classLabel: string;
  readonly amount: number;
  /** `cash`／`transfer`；錢沒給就撤回的是 null（畫面寫「—」） */
  readonly method: string | null;
  /** 第一行：退費視窗的說法；對不到動作的寫收款備註 */
  readonly reason: string;
  /** 第二行：退費證明存的那幾行，不含最後的對帳句；收錯了、單純多繳的沒有 */
  readonly detail: readonly string[];
  readonly receiptNo: number | null;
  readonly handlerName: string;
  readonly status: RefundLogStatus;
  readonly canReprint: boolean;
}

export interface RefundLog {
  readonly rows: readonly RefundLogRow[];
  /** 算進合計的（錢沒給就撤回的不算）：跟報表同月、同分校的退款總額同一個數 */
  readonly total: number;
  readonly count: number;
}

/** 'YYYY-MM' → 那個月的第一天與最後一天 */
export function monthRange(month: string): { from: string; to: string } {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

const SQL = `
with picked as (
  select p.id as payment_id, p.invoice_id, p.paid_at as day, p.amount::int as amount,
         p.method::text as method, p.note, p.recorded_by as by_user,
         ra.id as action_id, ra.reason::text as reason, ra.enrollment_id, ra.receipt_no, ra.proof,
         ra.revoked_at is not null as revoked, false as unpaid
    from public.payment_records p
    join public.invoices i on i.id = p.invoice_id and i.org_id = $1::uuid
    left join public.refund_actions ra on ra.payment_id = p.id and ra.org_id = $1::uuid
   where p.org_id = $1::uuid and p.kind = 'refund'
     and p.paid_at between $2::date and $3::date
     and ($4::uuid[] is null or i.campus_id = any($4::uuid[]))
  union all
  select null, ra.invoice_id, (ra.created_at at time zone 'Asia/Taipei')::date, ra.amount,
         null, null, ra.created_by,
         ra.id, ra.reason::text, ra.enrollment_id, ra.receipt_no, ra.proof,
         true, true
    from public.refund_actions ra
    join public.invoices i on i.id = ra.invoice_id and i.org_id = $1::uuid
   where ra.org_id = $1::uuid and ra.revoked_at is not null and ra.money_returned = false
     and ra.payment_id is null and ra.receipt_no is not null
     and (ra.created_at at time zone 'Asia/Taipei')::date between $2::date and $3::date
     and ($4::uuid[] is null or i.campus_id = any($4::uuid[]))
)
select r.payment_id, r.invoice_id, r.day::text as day, r.amount, r.method, r.note, r.action_id,
       r.reason, r.receipt_no, r.proof, r.revoked, r.unpaid,
       st.name as student_name,
       ec.name as action_class,
       array(select distinct c.name from public.invoice_items ii
               join public.enrollments e on e.id = ii.enrollment_id
               join public.classes c on c.id = e.class_id
              where ii.invoice_id = r.invoice_id order by c.name) as class_names,
       array(select distinct ii.type::text from public.invoice_items ii
              where ii.invoice_id = r.invoice_id and ii.type <> 'adjustment' order by 1) as item_types,
       -- 經手人：證明存的優先；沒有證明的照 resolveDisplayName 的順序（staff → parents → ba_user）
       coalesce(nullif(r.proof->>'handlerName', ''), (
         select coalesce(nullif(trim(sf.display_name), ''), nullif(trim(pa.name), ''), trim(u.name), '')
           from public.ba_user u
           left join public.staff sf on sf.user_id = u.id and sf.org_id = $1::uuid
           left join public.parents pa on pa.user_id = u.id and pa.org_id = $1::uuid
          where u.id = r.by_user limit 1), '') as handler
  from picked r
  join public.invoices i on i.id = r.invoice_id
  join public.students st on st.id = i.student_id
  left join public.enrollments e on e.id = r.enrollment_id
  left join public.classes ec on ec.id = e.class_id
 order by r.day desc, r.receipt_no desc nulls last, r.payment_id`;

export async function refundLog(
  db: Pick<PoolClient, 'query'>,
  input: { orgId: string; month: string; campusIds: readonly string[] | null },
): Promise<RefundLog> {
  const { from, to } = monthRange(input.month);
  const { rows } = await db.query<{
    payment_id: string | null;
    invoice_id: string;
    day: string;
    amount: number;
    method: string | null;
    note: string | null;
    action_id: string | null;
    reason: string | null;
    receipt_no: number | null;
    proof: ProofSnapshot | null;
    revoked: boolean;
    unpaid: boolean;
    student_name: string;
    action_class: string | null;
    class_names: string[];
    item_types: string[];
    handler: string;
  }>(SQL, [input.orgId, from, to, input.campusIds]);

  const out = rows.map((r): RefundLogRow => {
    const lines = r.proof?.lines ?? [];
    return {
      paymentId: r.payment_id,
      invoiceId: r.invoice_id,
      date: r.day,
      studentName: r.student_name,
      classLabel:
        r.action_class ??
        (r.class_names.length
          ? r.class_names.join('、')
          : r.item_types.map((t) => ITEM_LABEL[t] ?? t).join('、') || '—'),
      amount: r.amount,
      method: r.method,
      // 對不到動作的退款（記收款不再收退費之後只剩舊資料）：原因寫收款的備註
      reason: r.reason ? (REFUND_REASON_LABEL[r.reason] ?? r.reason) : r.note?.trim() || '—',
      // 收錯了只有一行、沒有對帳句；其他最後一行是對帳句（refund-proof.ts writeProofInTx）
      detail: r.reason === 'mistake' ? [] : lines.slice(0, -1),
      receiptNo: r.action_id ? r.receipt_no : null,
      handlerName: r.handler,
      status: r.unpaid ? 'revoked_unpaid' : r.revoked ? 'revoked_paid' : 'normal',
      canReprint: !r.unpaid && !!r.action_id && !!r.proof,
    };
  });
  const counted = out.filter((r) => r.status !== 'revoked_unpaid');
  return {
    rows: out,
    total: counted.reduce((sum, r) => sum + r.amount, 0),
    count: counted.length,
  };
}

export const REFUND_LOG_CSV_COLUMNS = [
  '退費日',
  '學生',
  '班',
  '金額',
  '現金或轉帳',
  '原因',
  '原因說明',
  '退費證明號碼',
  '經手人',
  '狀態',
] as const;

/** 匯出一列：錢沒給就撤回的金額欄留空、狀態寫原本多少（Excel 加總金額欄＝畫面合計＝報表，反方席 12-30） */
export function refundLogCsvRow(r: RefundLogRow): Array<string | number | null> {
  const unpaid = r.status === 'revoked_unpaid';
  return [
    r.date,
    r.studentName,
    r.classLabel,
    unpaid ? null : r.amount,
    r.method ? (REFUND_METHOD_LABEL[r.method] ?? r.method) : '—',
    r.reason,
    r.detail.join('；') || null,
    r.receiptNo,
    r.handlerName || null,
    unpaid
      ? `${REFUND_STATUS_LABEL.revoked_unpaid}，原本 ${r.amount.toLocaleString('en-US')} 元`
      : REFUND_STATUS_LABEL[r.status] || null,
  ];
}
