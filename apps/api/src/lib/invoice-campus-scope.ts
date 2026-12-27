import type { CampusScope } from './campus-scope';

/**
 * 帳單的分校範圍（#1381、#3298）。**一張帳單只屬於一間分校**（走查六 R24 B），記在 `invoices.campus_id` ——
 * 範圍、選校、報表分組都只看這一欄，所以列表、色面、收款、報表的數字同源，各校加總＝全部分校。
 *
 * 明細不會跨校：開單與加明細都擋（`lib/invoice-campus.ts`），整批開帳按分校拆（`routes/billing-runs.ts`）。
 */

type Row = Record<string, unknown>;

const campusOf = (enrollment: unknown): string | null =>
  (((enrollment as Row | null)?.['classes'] as Row | null)?.['campus_id'] as string | null) ?? null;

/** 學生的報名（`students(enrollments(classes(campus_id)))` 那一層）有沒有任一筆在範圍內 */
export function studentInScope(enrollments: unknown, scope: CampusScope): boolean {
  if (scope === null) return true;
  return ((enrollments as unknown[] | null) ?? []).some((enrollment) => {
    const campusId = campusOf(enrollment);
    return campusId !== null && scope.includes(campusId);
  });
}

/** 帳單列（select 要帶 `campus_id`）在不在範圍內。沒帶到就是看不到（fail-closed） */
export function invoiceInScope(row: Row, scope: CampusScope): boolean {
  return scope === null || scope.includes(row['campus_id'] as string);
}
