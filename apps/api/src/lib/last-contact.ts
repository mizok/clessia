import type { AppEnv } from '../index';
import { fetchAllPages } from './fetch-all-pages';

/**
 * 每位學生最近一次聯絡家長的時間（#2651 N-10：帳單列「N 天前聯絡」）。contact_logs 不綁帳單 ——
 * 為什麼打的都算（計畫席 12-02 裁）。只查傳進來的學生（帳單列表的這一頁）。
 *
 * 新到舊撈到底、每人取第一筆。ponytail: 撈的是這幾位學生的全部紀錄；一位學生累積上千筆聯絡才需要改成
 * pg 的 `distinct on`（workbench 的 lastContactByStudent 那種寫法）。
 */
export async function lastContactAtByStudent(
  supabase: AppEnv['Variables']['supabase'],
  orgId: string,
  studentIds: readonly string[],
): Promise<{ map: Map<string, string>; error: unknown }> {
  const map = new Map<string, string>();
  const ids = [...new Set(studentIds)];
  if (ids.length === 0) return { map, error: null };
  const { rows, error } = await fetchAllPages((from, to) =>
    supabase
      .from('contact_logs')
      .select('id, student_id, created_at')
      .eq('org_id', orgId)
      .in('student_id', ids)
      .order('created_at', { ascending: false })
      .order('id')
      .range(from, to),
  );
  if (error) return { map, error };
  for (const row of rows) {
    const id = row['student_id'] as string;
    if (!map.has(id)) map.set(id, row['created_at'] as string);
  }
  return { map, error: null };
}
