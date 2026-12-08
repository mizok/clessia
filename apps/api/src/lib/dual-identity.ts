import type { SupabaseClient } from '@supabase/supabase-js';

import type { CampusScope } from './campus-scope';
import { inChunks } from './in-chunks';
import { resolveScopedParentIds } from './parent-campus-scope';

/**
 * 同一個帳號兩個身分（人員＋家長，`staff-as-parent` 那條路建出來的）互相標示（#2920）。
 *
 * - 對方的 id：同 org、同 `user_id` 的那一列；沒有就不在 map 裡
 * - `inScope`：呼叫者看不看得到對方那頁（受限管理員看不到就只顯示文字、不連）。判準跟對方那頁的讀取一致：
 *   家長看孩子的報名（`resolveScopedParentIds`），人員看**任一**分校在範圍內（`staffOutOfScope` 的 read）
 * - 查失敗：當沒有另一個身分（只是少一顆標示，不讓整頁 500）；範圍查失敗一律當看不到（fail-closed，c1）
 */
export interface OtherIdentity {
  readonly id: string;
  readonly inScope: boolean;
}

/**
 * 這些人員帳號的家長身分：user_id → 家長。`known`：已經查好的家長列（人員列表 SQL 一起撈了，#2920），
 * 給了就不再查 —— 不受限的人那條路維持 0 支 REST；受限的人有家長身分時才多查範圍
 */
export async function parentIdentities(
  supabase: SupabaseClient,
  orgId: string,
  scope: CampusScope,
  userIds: readonly string[],
  known?: ReadonlyArray<{ id: string; user_id: string }>,
): Promise<Map<string, OtherIdentity>> {
  const out = new Map<string, OtherIdentity>();
  const ids = [...new Set(userIds.filter(Boolean))];
  if (ids.length === 0) return out;
  let rows: Array<{ id: string; user_id: string }>;
  if (known) {
    rows = [...known];
  } else {
    const { data, error } = await inChunks(ids, (chunk) =>
      supabase.from('parents').select('id, user_id').eq('org_id', orgId).in('user_id', chunk),
    );
    if (error) return out;
    rows = (data ?? []) as Array<{ id: string; user_id: string }>;
  }
  if (rows.length === 0) return out;
  let visible: Set<string> | null = null;
  if (scope !== null) {
    try {
      visible = new Set((await resolveScopedParentIds(supabase, scope)) ?? []);
    } catch {
      visible = new Set();
    }
  }
  for (const r of rows) out.set(r.user_id, { id: r.id, inScope: !visible || visible.has(r.id) });
  return out;
}

/** 這些家長帳號的人員身分：user_id → 人員 */
export async function staffIdentities(
  supabase: SupabaseClient,
  orgId: string,
  scope: CampusScope,
  userIds: readonly string[],
): Promise<Map<string, OtherIdentity>> {
  const out = new Map<string, OtherIdentity>();
  const ids = [...new Set(userIds.filter(Boolean))];
  if (ids.length === 0) return out;
  const { data, error } = await inChunks(ids, (chunk) =>
    supabase.from('staff').select('id, user_id').eq('org_id', orgId).in('user_id', chunk),
  );
  if (error || !data?.length) return out;
  const rows = data as Array<{ id: string; user_id: string }>;
  let campusesOf: Map<string, string[]> | null = null;
  if (scope !== null) {
    campusesOf = new Map();
    const { data: sc, error: scError } = await inChunks(
      rows.map((r) => r.id),
      (chunk) =>
        supabase.from('staff_campuses').select('staff_id, campus_id').in('staff_id', chunk),
    );
    if (!scError) {
      for (const r of (sc ?? []) as Array<{ staff_id: string; campus_id: string }>) {
        campusesOf.set(r.staff_id, [...(campusesOf.get(r.staff_id) ?? []), r.campus_id]);
      }
    }
  }
  for (const r of rows) {
    const inScope =
      scope === null || (campusesOf?.get(r.id) ?? []).some((campusId) => scope.includes(campusId));
    out.set(r.user_id, { id: r.id, inScope });
  }
  return out;
}
