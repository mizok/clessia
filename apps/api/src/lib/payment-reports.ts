import type { AppEnv } from '../index';
import { fetchAllPages } from './fetch-all-pages';

/**
 * 家長「我已轉帳」回報（R5-7）管理端讀法。回報不等於收款：這裡只讀 pending，給帳務頁列上與收款對話框看。
 * 一張帳單同時只有一筆 pending（DB partial unique），所以以帳單 id 對一筆。
 */
export interface PendingReport {
  readonly id: string;
  readonly last5: string | null;
  readonly amount: number | null;
  readonly note: string | null;
  readonly reportedAt: string;
}

type Supabase = AppEnv['Variables']['supabase'];

/** 這幾張帳單的 pending 回報（帳單列表的這一頁、單張詳情） */
export async function pendingReportsByInvoice(
  supabase: Supabase,
  orgId: string,
  invoiceIds: readonly string[],
): Promise<{ map: Map<string, PendingReport>; error: unknown }> {
  const map = new Map<string, PendingReport>();
  const ids = [...new Set(invoiceIds)];
  if (ids.length === 0) return { map, error: null };
  // 分批 `.in()`：學生檔案帳單章一次是這位學生的全部帳單（#2962 第 6 列），兩百多個 id 一次塞進網址
  // 會超過 PostgREST 的網址長度（契約 invoices-scope-2493 206 張那案實打 500）
  // ponytail: 每批 100 個 id 是循序查；一位學生上千張才需要改成 pg 陣列參數
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase
      .from('payment_reports')
      .select('id, invoice_id, last5, amount, note, created_at')
      .eq('org_id', orgId)
      .eq('status', 'pending')
      .in('invoice_id', ids.slice(i, i + 100));
    if (error) return { map, error };
    rows.push(...((data ?? []) as Array<Record<string, unknown>>));
  }
  for (const row of rows) {
    map.set(row['invoice_id'] as string, {
      id: row['id'] as string,
      last5: (row['last5'] as string | null) ?? null,
      amount: row['amount'] === null ? null : Number(row['amount']),
      note: (row['note'] as string | null) ?? null,
      reportedAt: row['created_at'] as string,
    });
  }
  return { map, error: null };
}

/** 有 pending 回報的帳單 id（帳務頁「家長回報待確認」篩選）。分校範圍與「未繳清」由列表那邊判 */
export async function pendingReportInvoiceIds(
  supabase: Supabase,
  orgId: string,
): Promise<{ ids: string[]; error: unknown }> {
  const { rows, error } = await fetchAllPages((from, to) =>
    supabase
      .from('payment_reports')
      .select('id, invoice_id')
      .eq('org_id', orgId)
      .eq('status', 'pending')
      .order('id')
      .range(from, to),
  );
  return { ids: rows.map((r) => r['invoice_id'] as string), error };
}
