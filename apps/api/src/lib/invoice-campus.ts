import type { SupabaseClient } from '@supabase/supabase-js';

import type { CampusScope } from './campus-scope';

/**
 * 手動開單、加明細時決定「這張帳單算哪間分校」（#3298，走查六 R24 B）。
 *
 * - 明細有班：就是那班的分校；兩校以上擋下，請另開一張
 * - 都沒有班（雜項、餐費、調整）：看指定的分校；沒指定時，操作的人只管一校、或學生只在一校上課就自動帶入，
 *   判斷不出來才要求選
 *
 * 呼叫端先驗過學生、報名屬於本 org 且在範圍內。查詢失敗丟（500），不折成「沒有班」。
 */
export type InvoiceCampusOutcome =
  | { readonly ok: true; readonly campusId: string }
  | {
      readonly ok: false;
      readonly status: 400 | 404;
      readonly error: string;
      readonly code: string;
    };

interface EnrollmentCampus {
  readonly campusId: string;
  readonly campusName: string;
}

/** 這些報名的班在哪幾間分校（去重） */
export async function enrollmentCampuses(
  supabase: SupabaseClient,
  orgId: string,
  enrollmentIds: readonly string[],
): Promise<EnrollmentCampus[]> {
  if (enrollmentIds.length === 0) return [];
  const { data, error } = await supabase
    .from('enrollments')
    .select('id, classes(campus_id, campuses(name))')
    .eq('org_id', orgId)
    .in('id', [...new Set(enrollmentIds)]);
  if (error) throw new Error(`enrollmentCampuses failed: ${error.message}`);
  const byId = new Map<string, string>();
  for (const row of (data ?? []) as unknown as Array<{
    classes: { campus_id: string; campuses: { name: string } | null } | null;
  }>) {
    if (row.classes) byId.set(row.classes.campus_id, row.classes.campuses?.name ?? '別的分校');
  }
  return [...byId].map(([campusId, campusName]) => ({ campusId, campusName }));
}

const crossCampus = (names: readonly string[]) =>
  ({
    ok: false,
    status: 400,
    error: `一張帳單只能放同一間分校的項目，${names.join('、')}的班請另開一張`,
    code: 'INVOICE_CROSS_CAMPUS',
  }) as const;

/** 加明細：報名的班要跟帳單同校。回 null＝可以加 */
export function itemCampusError(campuses: readonly EnrollmentCampus[], invoiceCampusId: string) {
  const other = campuses.filter((c) => c.campusId !== invoiceCampusId);
  return other.length > 0 ? crossCampus(other.map((c) => c.campusName)) : null;
}

export async function resolveInvoiceCampus(
  supabase: SupabaseClient,
  p: {
    readonly orgId: string;
    readonly scope: CampusScope;
    /** 前端選的分校 */
    readonly requested: string | undefined;
    /** 明細的班在哪幾間分校（`enrollmentCampuses`） */
    readonly itemCampuses: readonly EnrollmentCampus[];
    /** 學生報名的班所在分校 */
    readonly studentCampusIds: readonly string[];
  },
): Promise<InvoiceCampusOutcome> {
  const { requested, scope } = p;
  if (requested) {
    const { data, error } = await supabase
      .from('campuses')
      .select('id')
      .eq('org_id', p.orgId)
      .eq('id', requested)
      .maybeSingle();
    if (error) throw new Error(`resolveInvoiceCampus failed: ${error.message}`);
    // 範圍外跟不存在一樣（c1）
    if (!data || (scope !== null && !scope.includes(requested))) {
      return { ok: false, status: 404, error: '分校不存在', code: 'CAMPUS_NOT_FOUND' };
    }
  }

  const fromItems = p.itemCampuses;
  if (requested) {
    return itemCampusError(fromItems, requested) ?? { ok: true, campusId: requested };
  }
  if (fromItems.length > 1) return crossCampus(fromItems.slice(1).map((c) => c.campusName));
  if (fromItems[0]) return { ok: true, campusId: fromItems[0].campusId };

  if (scope?.length === 1) return { ok: true, campusId: scope[0]! };
  const own = [...new Set(p.studentCampusIds)].filter((id) => scope === null || scope.includes(id));
  if (own.length === 1) return { ok: true, campusId: own[0]! };
  return { ok: false, status: 400, error: '請選這張帳單屬於哪間分校', code: 'CAMPUS_REQUIRED' };
}
