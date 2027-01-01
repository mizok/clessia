import type { SupabaseClient } from '@supabase/supabase-js';

import { inChunks } from './in-chunks';

/**
 * 這幾堂停課現在被哪一堂補課佔著（停課那堂 id → 補課 id），批次復課兩支路由共用（#499 決策 5.5、#3471）。
 *
 * 停掉的補課要復課時，原本那堂若已有別的補課，會撞 `sessions_makeup_for_unique`、整批退回。
 * 停著的補課不佔位子，條件同那個索引。呼叫端每放行一堂就記回這份 Map，同一批兩堂補同一堂也擋得到。
 */
export async function loadMakeupHolders(
  supabase: SupabaseClient,
  orgId: string,
  sessions: ReadonlyArray<{ readonly makeup_for_session_id: string | null }>,
): Promise<{ holders: Map<string, string>; error: { message: string } | null }> {
  const targets = [...new Set(sessions.flatMap((s) => s.makeup_for_session_id ?? []))];
  if (targets.length === 0) return { holders: new Map(), error: null };
  const { data, error } = await inChunks<{ id: string; makeup_for_session_id: string }>(
    targets,
    (part) =>
      supabase
        .from('sessions')
        .select('id, makeup_for_session_id')
        .eq('org_id', orgId)
        .in('makeup_for_session_id', part)
        .neq('status', 'cancelled'),
  );
  return { holders: new Map(data.map((r) => [r.makeup_for_session_id, r.id])), error };
}

export const MAKEUP_COVERED_DETAIL =
  '這堂補課的目標已經另外有補課了，要復課請先到那一堂的「改補課」按「不算補課」';
