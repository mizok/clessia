/**
 * 班級名單匯入的比對（`POST /enrollments/batch-match`，#3762 第 1 張）。純函式，只判不查。
 *
 * 系統不能自己認人：只有「範圍內剛好一位、沒停用、沒有別的同名同校（別校的也算）、檔案裡也只有這一列、
 * 年級沒寫或對得上」才配；其他都交給行政逐列選，並把看得到的同名同校都列出來（含已停用、已在班）。
 * 同名＝姓名去掉所有空白、英文不分大小寫（`studentNameKey`）；同校＝同一個 `school_id`。
 */
import { studentNameKey } from './same-name';

export interface RosterCandidate {
  readonly id: string;
  readonly name: string;
  /** 年級代碼（J2），中文在前端轉 */
  readonly grade: string;
  readonly schoolId: string;
  readonly school: string;
  readonly birthday: string | null;
  readonly parentNames: string[];
  readonly isActive: boolean;
  /**
   * 在不在行政看得到的分校範圍裡（有報名在範圍內的分校；一筆報名都沒有的＝範圍外）。
   * 範圍外的只用來判「別的分校有同名」，不回給畫面
   */
  readonly inScope: boolean;
  /** 已經在這個班（沒退班、沒作廢） */
  readonly enrolled: boolean;
}

export interface RosterItem {
  readonly name: string;
  /** 學校對不到就是 null */
  readonly schoolId: string | null;
  /** 檔案上選填的年級（代碼）；只拿來提示，不拿來自動配 */
  readonly grade: string | null;
}

export type ShownCandidate = Omit<RosterCandidate, 'schoolId' | 'inScope'>;

/**
 * 要逐列選的原因：
 * - `same_name`：還有另一位同名同校（範圍內兩位以上，或別的分校也有）
 * - `inactive`：同名同校的有停用的
 * - `duplicate_rows`：檔案裡同名同校兩列以上
 * - `grade_mismatch`：檔案寫的年級跟那位不同
 */
export type RosterReason = 'same_name' | 'inactive' | 'duplicate_rows' | 'grade_mismatch';

export type RosterMatch =
  | { readonly status: 'not_found' }
  /** 同名同校的只在別的分校：不給是誰 */
  | { readonly status: 'out_of_scope' }
  | { readonly status: 'matched'; readonly student: ShownCandidate }
  | { readonly status: 'already_enrolled'; readonly student: ShownCandidate }
  | {
      readonly status: 'ambiguous';
      readonly candidates: ShownCandidate[];
      readonly reasons: RosterReason[];
      /** 別的分校也有同名同校的（不給是誰） */
      readonly elsewhere: boolean;
    };

const keyOf = (name: string, schoolId: string) => `${studentNameKey(name)}|${schoolId}`;

const show = ({ schoolId: _s, inScope: _i, ...rest }: RosterCandidate): ShownCandidate => rest;

export function matchRoster(
  items: readonly RosterItem[],
  candidates: readonly RosterCandidate[],
): RosterMatch[] {
  const byKey = new Map<string, RosterCandidate[]>();
  for (const c of candidates) {
    const key = keyOf(c.name, c.schoolId);
    byKey.set(key, [...(byKey.get(key) ?? []), c]);
  }
  const rows = new Map<string, number>();
  for (const i of items) {
    if (i.schoolId)
      rows.set(keyOf(i.name, i.schoolId), (rows.get(keyOf(i.name, i.schoolId)) ?? 0) + 1);
  }

  return items.map((item): RosterMatch => {
    if (!item.schoolId) return { status: 'not_found' };
    const key = keyOf(item.name, item.schoolId);
    const all = byKey.get(key) ?? [];
    const mine = all.filter((c) => c.inScope);
    if (all.length === 0) return { status: 'not_found' };
    if (mine.length === 0) return { status: 'out_of_scope' };

    const elsewhere = mine.length < all.length;
    const reasons: RosterReason[] = [];
    if (mine.length > 1 || elsewhere) reasons.push('same_name');
    if (mine.some((c) => !c.isActive)) reasons.push('inactive');
    if ((rows.get(key) ?? 0) > 1) reasons.push('duplicate_rows');
    const only = mine[0]!;
    if (reasons.length === 0 && item.grade && only.grade !== item.grade) {
      reasons.push('grade_mismatch');
    }
    if (reasons.length > 0) {
      return { status: 'ambiguous', candidates: mine.map(show), reasons, elsewhere };
    }
    return { status: only.enrolled ? 'already_enrolled' : 'matched', student: show(only) };
  });
}
