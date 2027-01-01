import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * **寫入與單筆讀取的 `org_id` 範圍（c1，#966 B 批）。**
 *
 * API 用 service role，RLS 不擋 —— `org_id` 過濾是唯一的一道牆。而少寫一個
 * `.eq('org_id', orgId)` 不會報任何錯：別 org 的 id 照樣改得動、刪得掉。
 * 所以範圍收斂在這兩支有名字的函式上，harness A23 認得它們
 * （`tools/agent-harness/lib/org-scope-writes.mjs`），對 org 表的 update / delete
 * 沒帶 `inOrg` 或 `.eq('org_id')` 就紅。
 *
 * **型別即清單**：只有有 `org_id` 欄位的表能傳進 `findInOrg`。子表（`schedules`、
 * `invoice_items`…）傳進來是型別錯誤 —— 它們要驗的是父列。
 * 這份 union 由 A23 對照 migration 推導出的集合，**新增一張帶 `org_id` 的表時要一起改**。
 */
export type OrgTable =
  | 'academy_exams'
  | 'announcements'
  | 'attendance_records'
  | 'audit_logs'
  | 'billing_calendars'
  | 'billing_periods'
  | 'campuses'
  | 'checkin_cards'
  | 'class_end_runs'
  | 'class_logs'
  | 'classes'
  | 'classrooms'
  | 'contact_logs'
  | 'contact_book_entries'
  | 'courses'
  | 'daily_checkins'
  | 'enrollment_pauses'
  | 'enrollment_end_snapshots'
  | 'enrollment_requests'
  | 'enrollment_withdrawal_plans'
  | 'enrollments'
  | 'events'
  | 'fee_templates'
  | 'grade_promotion_items'
  | 'grade_promotions'
  | 'invoices'
  | 'invoice_no_counters'
  | 'leave_requests'
  | 'leave_request_sessions'
  | 'leave_streak_reviews'
  | 'meal_records'
  | 'notification_preferences'
  | 'notifications'
  | 'parents'
  | 'payment_records'
  | 'payment_reports'
  | 'public_applications'
  | 'push_subscriptions'
  | 'receipt_counters'
  | 'renewal_requests'
  | 'refund_actions'
  | 'refund_terms_versions'
  | 'schedule_changes'
  | 'school_calendar_events'
  | 'school_exams'
  | 'schools'
  | 'session_packs'
  | 'session_waivers'
  | 'sessions'
  | 'staff'
  | 'students'
  | 'subjects'
  | 'trial_requests';

/**
 * 查詢尾端接這個 = `.eq('org_id', orgId)`，但有名字、可 grep、A23 認得。
 *
 * **寫入本身也要帶**，不能只靠前面 `findInOrg` 讀過一次 —— c1 的字面要求是寫入以
 * `org_id` 過濾，而且讀寫之間不互相信任。
 */
export function inOrg<Q extends { eq(column: string, value: string): Q }>(
  query: Q,
  orgId: string,
): Q {
  return query.eq('org_id', orgId);
}

/**
 * 以 org 範圍取單筆。**別 org 的 id 跟不存在的 id 一樣回 `null`** —— 路由回 404，
 * 不回 403：403 會告訴對方「這個 id 存在，只是不是你的」。
 *
 * 查詢失敗直接丟（500），不折成 `null` —— 「DB 掛了」跟「沒有這筆」是兩件事。
 */
export async function findInOrg(
  supabase: SupabaseClient,
  table: OrgTable,
  orgId: string,
  id: string,
  columns = 'id',
): Promise<Record<string, unknown> | null> {
  const { data, error } = await inOrg(
    supabase.from(table).select(columns).eq('id', id),
    orgId,
  ).maybeSingle();
  if (error) throw new Error(`findInOrg(${table}) failed: ${error.message}`);
  return (data as Record<string, unknown> | null) ?? null;
}

/** 一次查詢最多帶幾個 id（GET URL 長度；約 200 個 uuid 就 414） */
export const ID_CHUNK = 100;

/**
 * 一批 id 裡**不屬於本 org**（含不存在）的那些 —— body 指名一批外部 id 時用（#966 B4）。
 * 回空陣列 = 全部在 org 內。查詢失敗丟例外，理由同 `findInOrg`。
 */
export async function missingInOrg(
  supabase: SupabaseClient,
  table: OrgTable,
  orgId: string,
  ids: readonly string[],
): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const found = new Set<string>();
  // 分段：id 進 GET URL，一次 200 個左右的 uuid 就 414（#2138：餐費一次存 300 位學生整批 500）
  for (let i = 0; i < unique.length; i += ID_CHUNK) {
    // 直接 `.eq('org_id')` 而不是 `inOrg(…)`：`.in()` 之後的 builder 交給 inOrg 的泛型推導會撞 TS2589
    const { data, error } = await supabase
      .from(table)
      .select('id')
      .eq('org_id', orgId)
      .in('id', unique.slice(i, i + ID_CHUNK));
    if (error) throw new Error(`missingInOrg(${table}) failed: ${error.message}`);
    for (const row of (data ?? []) as Array<{ id: string }>) found.add(row.id);
  }
  return unique.filter((id) => !found.has(id));
}
