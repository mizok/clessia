import type { PoolClient } from 'pg';

/** 寫入上限（Zod）；縣市公告的退費說明有接近 1,000 字的 */
export const REFUND_TERMS_MAX = 2000;

/**
 * 沒填退費規定時印的標準文字，照《短期補習班設立及管理準則》第 24、25 條（110-01-05 修正）。
 * **只加不改**：準則修法就在最後加一筆新日期，舊收據補印才會是當時的文字。
 */
export const BUILTIN_REFUND_TERMS: ReadonlyArray<{ readonly from: string; readonly text: string }> =
  [
    {
      from: '2021-01-05',
      text: [
        '1. 開課日前申請：退還約定繳納費用總額的九成；扣下的一成超過 1,000 元的部分也退還。',
        '2. 開課日起、未達全期或總課程時數三分之一：退還二分之一。',
        '3. 達全期或總課程時數三分之一以上：得不退還。',
        '4. 計算退費時，不另外扣除報名費、訂位金或其他收費項目。',
        '5. 代辦費全額退還；已購置成品的，發給成品。',
        '6. 開課後才報名插班的，以報名後最近一次上課日為開課日，以課程剩餘期間為總課程時數。',
        '7. 沒有開班、停班或停課的（包括天災等不可抗力），依《短期補習班設立及管理準則》第 25 條退費。',
        '8. 所在縣市的規定對學生更有利的，照縣市規定。',
      ].join('\n'),
    },
  ];

/** 某一天（台北 YYYY-MM-DD）適用的標準文字；比第一筆還早的用第一筆 */
export function builtinRefundTerms(day: string, list = BUILTIN_REFUND_TERMS): string {
  return (list.filter((v) => v.from <= day).at(-1) ?? list[0]!).text;
}

/** 空白＝沒填（印標準文字）；跟標準文字一字不差也當沒填，準則修法時才會跟著換 */
export function normalizeRefundTerms(value: string | null, today: string): string | null {
  const text = value?.trim();
  return text && text !== builtinRefundTerms(today) ? text : null;
}

export interface ReceiptRefundTerms {
  readonly text: string;
  /** 最近一輪第一筆收款的日期（YYYY-MM-DD）；還沒收款是 null */
  readonly paidAt: string | null;
}

/**
 * 收據要印哪一版：這張帳單**最近一輪收款的第一筆**那一刻適用的（討論席 12-31 定案）。
 * 那一刻＝登打時間與收款日結束取早的：同一天先收後改印舊的；補登以前的收款照收款日。
 *
 * 一輪從「淨額是 0 時收的那筆」開始：分次繳、退一部分都不換；退光再收才換。退光還沒再收印上一輪的，
 * 補印才會跟家長手上那張一樣。最後以「收錯了」退光的那輪不算，除非沒有別輪可用；
 * 只退掉多收的一部分、或之後才因別的原因退光，都是真的收過，照算。
 * 順序寫死：那一刻、登打時間、收款先於退費（同一時刻不當成退光再收；
 * `order by kind` 靠 `payment_kind` 的宣告順序 payment、refund）、id。
 */
export async function refundTermsForInvoice(
  db: Pick<PoolClient, 'query'>,
  input: { readonly orgId: string; readonly invoiceId: string },
  builtin = BUILTIN_REFUND_TERMS,
): Promise<ReceiptRefundTerms> {
  const { rows } = await db.query<{ paid_at: string | null; day: string; terms: string | null }>(
    `with entry as (
       select p.id, p.kind, p.paid_at, p.created_at,
              case p.kind when 'payment' then p.amount else -p.amount end as signed,
              least(p.created_at,
                    (p.paid_at + 1)::timestamp at time zone 'Asia/Taipei' - interval '1 microsecond') as at,
              exists (select 1 from public.refund_actions a
                       where a.payment_id = p.id and a.reason = 'mistake'
                         and a.revoked_at is null) as mistake
         from public.payment_records p
        where p.invoice_id = $1 and p.org_id = $2),
     running as (
       select *, kind = 'payment' and sum(signed) over ord - signed <= 0 as opens
         from entry window ord as (order by at, created_at, kind, id)),
     numbered as (
       select *, count(*) filter (where opens) over (order by at, created_at, kind, id) as round
         from running),
     first as (
       select min(paid_at) filter (where opens) as paid_at, min(at) filter (where opens) as at
         from numbered where round > 0
        group by round
        order by sum(signed) <= 0
                   and (array_agg(mistake order by at desc, created_at desc, kind desc, id desc))[1],
                 round desc limit 1),
     moment as (select coalesce((select at from first), now()) as at)
     select (select paid_at::text from first) as paid_at,
            (m.at at time zone 'Asia/Taipei')::date::text as day,
            (select v.terms from public.refund_terms_versions v
              where v.org_id = $2 and v.created_at <= m.at
              order by v.created_at desc, v.id limit 1) as terms
       from moment m`,
    [input.invoiceId, input.orgId],
  );
  const r = rows[0]!;
  return { text: r.terms ?? builtinRefundTerms(r.day, builtin), paidAt: r.paid_at };
}
