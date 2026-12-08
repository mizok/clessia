import { z } from '@hono/zod-openapi';

/**
 * 一張帳單的訂餐表（擁有者 12-08）：餐費明細開進去的那幾天（`meal_records.invoice_item_id` 反查）。
 * 管理端收費單、家長端帳單詳情共用這個形狀；兩邊各自用自己的讀法（管理端帳單範圍、家長端 childDb）。
 */
export const InvoiceMealRecordSchema = z
  .object({
    /** 訂餐日（yyyy-MM-dd） */
    date: z.string(),
    unitPrice: z.number(),
  })
  .openapi('InvoiceMealRecord');

export type InvoiceMealRecord = z.infer<typeof InvoiceMealRecordSchema>;

/** 這張帳單的餐費明細 id；沒有就不必查 */
export function mealItemIdsOf(invoice: Record<string, unknown>): string[] {
  return ((invoice['invoice_items'] as Array<Record<string, unknown>> | null) ?? [])
    .filter((item) => item['type'] === 'meal')
    .map((item) => item['id'] as string);
}

export const MEAL_RECORD_COLUMNS = 'meal_date, unit_price';

export function toMealRecords(rows: ReadonlyArray<Record<string, unknown>>): InvoiceMealRecord[] {
  return rows
    .map((r) => ({ date: r['meal_date'] as string, unitPrice: Number(r['unit_price'] ?? 0) }))
    .sort((a, b) => a.date.localeCompare(b.date));
}
