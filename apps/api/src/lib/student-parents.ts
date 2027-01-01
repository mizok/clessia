import type { SupabaseClient } from '@supabase/supabase-js';

/** 讀學生的家長一律選這些欄：`ownParents` 要用 `org_id`、`created_at`、`id` */
export const PARENT_RELATION_COLUMNS =
  'id, is_primary, relation, created_at, parents(id, name, user_id, org_id)';

/** {@link PARENT_RELATION_COLUMNS} 那一層 */
export interface ParentRelationRow {
  id: string;
  is_primary: boolean;
  relation: string | null;
  created_at: string;
  parents: { id: string; name: string; user_id: string | null; org_id: string } | null;
}

/**
 * 學生的家長：只認本機構的，順序固定 —— 主要的在前，其餘照建立時間、再照 id（#3720）。
 * 名冊的 SQL（`student-list-sql`）是同一套條件與順序，改一邊要改另一邊
 */
export function ownParents<T extends ParentRelationRow>(
  relations: readonly T[],
  orgId: string,
): Array<T & { parents: NonNullable<T['parents']> }> {
  return relations
    .filter((r): r is T & { parents: NonNullable<T['parents']> } => r.parents?.org_id === orgId)
    .sort(
      (a, b) =>
        Number(b.is_primary) - Number(a.is_primary) ||
        compare(a.created_at, b.created_at) ||
        compare(a.id, b.id),
    );
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export interface StudentParentContact {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  relation: string | null;
  isPrimary: boolean;
}

/**
 * 學生的家長＋聯絡方式。電話與 email 的真身在 `ba_user`（`parents` 的 phone／email 在 unified login 時拿掉了），
 * **只讀**（c2）。學生詳情（`GET /api/students/:id`）與單張帳單（#1625）共用 —— 兩條路都要先過各自的範圍判斷
 * 才能呼叫這裡，這裡只濾掉不是本機構的家長（`ownParents`）。
 *
 * **`ba_user` 讀不到要回 `error`，不能當成「沒有留電話」**（#1625 計畫席擋點）：吞掉的話畫面跟
 * 真的沒留一模一樣，行政會以為聯絡不到而放棄（kb lessons/broken-looks-identical-to-normal）。
 */
export async function attachParentContacts(
  supabase: SupabaseClient,
  orgId: string,
  relations: readonly ParentRelationRow[],
): Promise<{ parents: StudentParentContact[]; error: unknown }> {
  const own = ownParents(relations, orgId);
  const userIds = own.map((r) => r.parents.user_id).filter((id): id is string => !!id);

  const baUserMap = new Map<string, { email: string | null; phone: string | null }>();
  if (userIds.length > 0) {
    const { data: baUsers, error } = await supabase
      .from('ba_user')
      .select('id, email, phone')
      .in('id', userIds);
    if (error) return { parents: [], error };
    for (const u of baUsers ?? []) {
      baUserMap.set(u.id as string, {
        email: (u.email as string | null) ?? null,
        phone: (u.phone as string | null) ?? null,
      });
    }
  }

  const parents = own.map((r) => {
    const baUser = baUserMap.get(r.parents.user_id ?? '') ?? { email: null, phone: null };
    return {
      id: r.parents.id,
      name: r.parents.name,
      phone: baUser.phone,
      email: baUser.email,
      relation: r.relation,
      isPrimary: r.is_primary,
    };
  });
  return { parents, error: null };
}
