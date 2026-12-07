import type { SupabaseClient } from '@supabase/supabase-js';

import { campusFilterIds, type CampusCounts, type CampusScope } from './campus-scope';

/**
 * 家長的分校範圍。**判準只有一份，住在這裡。**
 *
 * 家長身上沒有 `campus_id` —— 分校歸屬由**報名**決定（`AGENTS.md`：學生分校來自
 * enrollments），所以範圍要走三跳：
 *
 * ```
 * parent_student_relations → students → enrollments → classes.campus_id（三層 !inner，條件下在最底層）
 * ```
 *
 * 判準：**分校管理員看得到的家長 = 孩子在他的分校有報名的家長。**
 * 孩子跨分校時任一分校的管理員都看得到那位家長 —— 不做「只看得到自己分校那半的孩子」
 * 的細切（#816 的裁定）。
 *
 * ## 為什麼抽出來（#821）
 *
 * #816 把這段內嵌在 `GET /api/parents` 裡。其餘 8 個端點也要同一個範圍，
 * 而**在 9 個地方各寫一次就是 9 個會分岔的判準** —— #815 的成因逐字是這個形狀：
 * 兩處各自推論同一件事，在某個輸入上分岔。
 */

/**
 * 同一條判準的 **embed 版**，給列表直接在 `parents` 上下條件（K4，#1314 盤點）：
 * `select('*' + PARENT_SCOPE_EMBED)` 配 `.in(PARENT_SCOPE_FILTER, 分校)`。
 *
 * 列表**不要**先用 {@link resolveScopedParentIds} 撈出家長 id 再 `.in('id', …)` 回去：一個分校幾百位家長，
 * id 進 GET URL 約 200 個就 414（#1928 型，計畫席 11-02）。這裡的 URL 只有分校 id。
 * 三跳、三層 `!inner` 跟下面那支同一條路徑 —— 改一邊要改兩邊。
 */
export const PARENT_SCOPE_EMBED =
  ', scope_rel:parent_student_relations!inner(students!inner(enrollments!inner(classes!inner(campus_id))))';
export const PARENT_SCOPE_FILTER = 'scope_rel.students.enrollments.classes.campus_id';

/**
 * 「未指派」chip（12-05）：孩子一筆報名都沒有的家長 —— 任何分校的範圍都不含他，所以只有不受限的人看得到。
 *
 * 跟分校一起勾時，分校那半改用 **left 版**（{@link PARENT_SCOPE_LEFT_EMBED}：條件只篩 embed、不排除家長），
 * 再用 {@link PARENT_SCOPE_OR_UNASSIGNED} 收「分校 embed 有東西」或「一筆報名都沒有」。
 * 本機 PostgREST 實測（12-05）：`any_rel=is.null` 是反向 join；搜尋的 `or` 跟這條 `or` 同時在時是 AND。
 */
export const PARENT_SCOPE_LEFT_EMBED =
  ', scope_rel:parent_student_relations(students!inner(enrollments!inner(classes!inner(campus_id))))';
export const PARENT_ANY_ENROLLMENT_EMBED =
  ', any_rel:parent_student_relations(students!inner(enrollments!inner(id)))';
export const PARENT_SCOPE_OR_UNASSIGNED = 'scope_rel.not.is.null,any_rel.is.null';

/** 家長清單上的分校條件：`campusSelection` 的結果 → select 要加的 embed＋套條件 */
export function parentCampusFilter(sel: {
  campusIds: readonly string[] | null;
  unassigned: boolean;
}): {
  embed: string;
  apply: <Q extends { in(c: string, v: string[]): Q; or(f: string): Q }>(q: Q) => Q;
} {
  if (sel.campusIds === null) return { embed: '', apply: (q) => q };
  const ids = [...sel.campusIds];
  if (!sel.unassigned) {
    return { embed: PARENT_SCOPE_EMBED, apply: (q) => q.in(PARENT_SCOPE_FILTER, ids) };
  }

  return {
    embed: PARENT_SCOPE_LEFT_EMBED + PARENT_ANY_ENROLLMENT_EMBED,
    apply: (q) => q.in(PARENT_SCOPE_FILTER, ids).or(PARENT_SCOPE_OR_UNASSIGNED),
  };
}

/**
 * 家長清單的 chip 人數（不含封存、不受其他篩選影響）。一個家長的孩子跨兩間就兩邊各算。
 * 每間一支 head count 讓 DB 數 —— 撈列回來數會被 max_rows 截斷。
 * ponytail: 分校數＋2 支 head count／每次清單請求；分校多時改成一支 RPC
 */
export async function countParentsByCampus(
  supabase: SupabaseClient,
  orgId: string,
  scope: CampusScope,
): Promise<CampusCounts> {
  let campusIds: readonly string[];
  if (scope === null) {
    const { data, error } = await supabase
      .from('campuses')
      .select('id')
      .eq('org_id', orgId)
      .order('id');
    if (error) throw new Error(`countParentsByCampus failed: ${error.message}`);
    campusIds = ((data ?? []) as Array<{ id: string }>).map((r) => r.id);
  } else {
    campusIds = [...scope].sort();
  }
  const live = (embed: string) =>
    supabase
      .from('parents')
      .select('id' + embed, { count: 'exact', head: true })
      .eq('org_id', orgId)
      .neq('status', 'archived');
  const [total, unassigned, ...perCampus] = await Promise.all([
    scope === null ? live('') : live(PARENT_SCOPE_EMBED).in(PARENT_SCOPE_FILTER, [...scope]),
    scope === null ? live(PARENT_ANY_ENROLLMENT_EMBED).is('any_rel', null) : null,
    ...campusIds.map((id) => live(PARENT_SCOPE_EMBED).eq(PARENT_SCOPE_FILTER, id)),
  ]);
  const failed = [total, unassigned, ...perCampus].find((r) => r?.error)?.error;
  if (failed) throw new Error(`countParentsByCampus failed: ${failed.message}`);
  const byCampus = Object.fromEntries(
    campusIds.map((id, i) => [id, perCampus[i]!.count ?? 0] as const).filter(([, n]) => n > 0),
  );

  return {
    total: total!.count ?? 0,
    unassigned: unassigned ? (unassigned.count ?? 0) : null,
    byCampus,
  };
}

/** ponytail: O(範圍內關聯列) 每次呼叫；量大時升級成 RPC／view（migration） */
const PAGE = 1000;

/**
 * 這個請求看得到哪些家長的 id。
 *
 * - `null` = **不受分校限制**（跨分校的管理員；或非 admin —— 他們由更窄的範圍把關）
 * - `[]` = 範圍內一個家長都沒有。**空清單也是條件** ——
 *   `.in(col, [])` 實測是零筆而不是「沒有條件」（量測紀錄在 `campus-scope.ts`）
 */
export async function resolveScopedParentIds(
  supabase: SupabaseClient,
  scope: CampusScope,
): Promise<string[] | null> {
  const campusIds = campusFilterIds(scope, undefined);
  if (!campusIds) return null;

  // ⚠️ **三層 `!inner` 是寫死的，不跟任何條件連動。** PostgREST 的巢狀過濾走 left join，
  // 條件不成立的子列不會把父列排除、只會把關聯變成 null 留著。#815 就是因為 `!inner`
  // 跟著「使用者有沒有傳 campusId」走、而條件跟著 scope 走，兩邊分岔。
  // **這裡沒有第二個判準可以分岔。** 三層都 inner，條件才會一路往上傳到關聯列。
  //
  // 從關聯表出發（#1374）：一列＝一條關聯，不是一筆報名。原本先撈報名（破千被 `max_rows`
  // 靜默截斷）、再把學生 id 整串塞進 `.in()`（同樣截斷，學生一多還會撞 URL 長度）。
  // 撈到底：每頁 1000（= `max_rows`），照 id 翻到不足一頁為止。
  const parentIds = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('parent_student_relations')
      .select('id, parent_id, students!inner(enrollments!inner(classes!inner(campus_id)))')
      .in('students.enrollments.classes.campus_id', [...campusIds])
      .order('id')
      .range(from, from + PAGE - 1);
    // 「查詢失敗」不能長得像「範圍內沒有家長」—— 後者在單筆端點是 403、在匯入是「同名家長不能合併」。
    // 丟出去由全域 onError 回 500（呼叫端 9 處都沒接 error）
    if (error) throw new Error(`resolveScopedParentIds failed: ${error.message}`);
    for (const row of (data ?? []) as Array<{ parent_id: string | null }>) {
      if (row.parent_id) parentIds.add(row.parent_id);
    }
    if ((data ?? []).length < PAGE) break;
  }

  return [...parentIds];
}

/**
 * 這位家長在不在這個請求的範圍內。**越權的正常結局是 403**，
 * 跟既有的 `campusRequestGuard` 一致（`isCampusAllowed` 檔頭：默默回空會讓越權嘗試
 * 看起來像「那個分校那天沒有人」）。
 *
 * ⚠️ **孩子一筆報名都沒有的家長對受限者回 `false`**，刻意不開例外（#2801，判準同沒有報名的學生）。
 * 受限管理員自己建不出這種家長 —— `POST /api/parents` 要他至少掛一位範圍內的孩子（`CHILDREN_REQUIRED`）。
 *
 * ponytail: 走 `resolveScopedParentIds` 再 `includes`，多兩支查詢換「判準只有一份」。
 * 反向查（從 `parentId` 往回找它孩子的報名分校）更省，但**那是第二個實作**，
 * 而 #815 的教訓是兩個判準必分岔。要優化就把兩支都改成問同一個 SQL view。
 */
export async function isParentWithinScope(
  supabase: SupabaseClient,
  scope: CampusScope,
  parentId: string,
): Promise<boolean> {
  const scopedParentIds = await resolveScopedParentIds(supabase, scope);

  return scopedParentIds === null || scopedParentIds.includes(parentId);
}
