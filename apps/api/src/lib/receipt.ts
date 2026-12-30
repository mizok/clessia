import type { PoolClient } from 'pg';

import { classDays } from './class-days';
import { PRINT_HEADER_SQL, type PrintHeader } from './print-header';
import { monthRange } from './proration';
import { refundTermsForInvoice, type ReceiptRefundTerms } from './refund-terms';
import { itemCover, readEnrollment, readInvoiceItems } from './withdraw-settlement';

/** 一筆明細的修業期間；`to` null＝沒有結束日，紙上寫「起」 */
export interface ReceiptPeriod {
  readonly itemId: string;
  readonly from: string;
  readonly to: string | null;
}

/** 收據上帳單本身沒有的部分（#3506）：抬頭、修業期間、退費規定。其餘（明細、收款）畫面手上的帳單就有 */
export interface ReceiptInfo {
  readonly header: PrintHeader;
  readonly periods: readonly ReceiptPeriod[];
  readonly refundTerms: ReceiptRefundTerms;
}

const earliest = (...days: Array<string | null>): string | null =>
  days.filter((d) => d !== null).sort()[0] ?? null;

/**
 * 沒有這張、或已作廢（不能印收據）回 null。
 * 學費照開立當時涵蓋的期間（`itemCover`：插班從起算日、班先結束到結束日，之後才退班或收班的不改）；
 * 手動開、沒寫哪一期的用報名起訖；堂數包從購買日到到期日。餐費、雜項、試聽、調整沒有修業期間。
 */
export async function receiptInfo(
  db: Pick<PoolClient, 'query'>,
  input: { readonly orgId: string; readonly invoiceId: string },
): Promise<ReceiptInfo | null> {
  const { orgId, invoiceId } = input;
  const head = await db.query<{ header: PrintHeader }>(
    `select ${PRINT_HEADER_SQL} as header
       from public.invoices i
       join public.organizations o on o.id = i.org_id
       join public.campuses c on c.id = i.campus_id
      where i.id = $1 and i.org_id = $2 and i.voided_at is null`,
    [invoiceId, orgId],
  );
  if (!head.rows[0]) return null;

  const { rows: items } = await db.query<{
    id: string;
    type: string;
    enrollment_id: string | null;
    period_month: string | null;
    period_start: string | null;
    period_end: string | null;
    purchased_at: string | null;
    expires_at: string | null;
  }>(
    `select ii.id, ii.type::text as type, ii.enrollment_id, ii.period_month::text as period_month,
            bp.start_date::text as period_start, bp.end_date::text as period_end,
            sp.purchased_at::text as purchased_at, sp.expires_at::text as expires_at
       from public.invoice_items ii
       left join public.billing_periods bp on bp.id = ii.billing_period_id
       left join lateral (select p.purchased_at, p.expires_at from public.session_packs p
                           where p.invoice_item_id = ii.id
                           order by p.created_at limit 1) sp on true
      where ii.invoice_id = $1 and ii.type in ('tuition', 'session_pack')
      order by ii.created_at, ii.id`,
    [invoiceId],
  );

  const periods = new Map<string, ReceiptPeriod>();
  const tuition = items.filter((i) => i.type === 'tuition');
  for (const i of items) {
    if (i.type === 'session_pack' && i.purchased_at) {
      periods.set(i.id, { itemId: i.id, from: i.purchased_at, to: i.expires_at });
    }
  }
  // 沒有報名的學費（手動開）：有寫哪一期就印那一期
  for (const i of tuition.filter((t) => !t.enrollment_id)) {
    const range = i.period_month
      ? monthRange(i.period_month)
      : i.period_start && i.period_end
        ? { start: i.period_start, end: i.period_end }
        : null;
    if (range) periods.set(i.id, { itemId: i.id, from: range.start, to: range.end });
  }
  for (const enrollmentId of new Set(tuition.flatMap((i) => i.enrollment_id ?? []))) {
    const enrollment = await readEnrollment(db, orgId, enrollmentId);
    if (!enrollment) continue;
    const { class_id: classId } = enrollment;
    const cls = (await classDays(db, { orgId, classIds: [classId] })).get(classId);
    for (const item of await readInvoiceItems(db, { orgId, enrollmentId }, enrollment)) {
      if (item.invoice_id !== invoiceId || item.enrollment_id !== enrollmentId) continue;
      if (item.type !== 'tuition') continue;
      const cover = itemCover(enrollment, item, cls?.start ?? null);
      const range = cover
        ? { from: cover.range.start, to: cover.range.end }
        : {
            from: enrollment.billable_from,
            to:
              item.billed_to ??
              earliest(enrollment.original_to, item.billed_run_end, item.billed_class_end),
          };
      periods.set(item.id, { itemId: item.id, ...range });
    }
  }
  return {
    header: head.rows[0].header,
    // 照明細的順序
    periods: items.flatMap((i) => periods.get(i.id) ?? []),
    refundTerms: await refundTermsForInvoice(db, input),
  };
}
