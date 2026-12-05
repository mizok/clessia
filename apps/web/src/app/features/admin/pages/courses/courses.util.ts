import type { Campus } from '@core/campuses.service';
import type { Class } from '@core/classes.service';

/**
 * 課程管理頁的狀態判斷（規格 `kb/wiki/specs/admin/academic/courses.md` ③ 名詞）。純函式：今天由呼叫端給
 * （`SystemClockService.todayTaipei()`，`YYYY-MM-DD`），不碰 `new Date()`。
 */

/** 已結束：`endDate` 有值且早於今天（台北，字串比較） */
export function isEnded(cls: Pick<Class, 'endDate'>, today: string): boolean {
  return !!cls.endDate && cls.endDate.slice(0, 10) < today;
}

/** 開班中：班啟用且沒結束。**課程停用不影響**（停用只管能不能再開新班） */
export function isOpen(cls: Pick<Class, 'isActive' | 'endDate'>, today: string): boolean {
  return cls.isActive && !isEnded(cls, today);
}

export type InterventionReason = 'no-schedule' | 'no-upcoming' | 'unassigned' | 'conflict';

/** 需介入的原因（依序歸屬，一個班只歸一種）；不需介入回 null */
export function interventionReason(cls: Class, today: string): InterventionReason | null {
  if (!isOpen(cls, today)) return null;
  if ((cls.scheduleCount ?? 0) === 0) return 'no-schedule';
  if (!cls.hasUpcomingSessions && (cls.upcomingCancelledCount ?? 0) === 0) return 'no-upcoming';
  if ((cls.upcomingUnassignedCount ?? 0) > 0) return 'unassigned';
  if ((cls.upcomingClassConflictCount ?? 0) + (cls.upcomingTeacherConflictCount ?? 0) > 0)
    return 'conflict';
  return null;
}

const REASON_ORDER: readonly InterventionReason[] = [
  'no-schedule',
  'no-upcoming',
  'unassigned',
  'conflict',
];
const REASON_TEXT: Record<InterventionReason, (n: number) => string> = {
  'no-schedule': (n) => `${n} 個班還沒有上課時段`,
  'no-upcoming': (n) => `${n} 個班沒有未來的課堂，家長看不到下一堂`,
  unassigned: (n) => `${n} 個班有課堂還沒排老師`,
  conflict: (n) => `${n} 個班的時段撞到別的課`,
};

/** C1 冒號後面那段：有幾種原因寫幾句、「；」接、句尾「。」；沒有需介入回 null */
export function interventionSentence(classes: readonly Class[], today: string): string | null {
  const counts = new Map<InterventionReason, number>();
  for (const cls of classes) {
    const r = interventionReason(cls, today);
    if (r) counts.set(r, (counts.get(r) ?? 0) + 1);
  }
  const parts = REASON_ORDER.filter((r) => counts.has(r)).map((r) =>
    REASON_TEXT[r](counts.get(r)!),
  );
  return parts.length ? `${parts.join('；')}。` : null;
}

/** 課程列班數欄的尾巴（D1–D3）：「個班」之後的字；k＝班數（含已結束）、j＝開班中 */
export function classCountSuffix(k: number, j: number): string {
  if (k === 0 || j === k) return '';
  return j > 0 ? `，開班中 ${j}` : '，都沒有在開';
}

/** 新增課程的分校欄（F1）：頂欄有分校就鎖住；全部分校（日常頁不會發生）才給選；沒有分校就不能建 */
export type FormCampus =
  | { readonly kind: 'locked'; readonly campus: Campus }
  | { readonly kind: 'choose'; readonly campuses: readonly Campus[] }
  | { readonly kind: 'none' };

export function formCampus(ctxId: string | null, campuses: readonly Campus[]): FormCampus {
  if (campuses.length === 0) return { kind: 'none' };
  if (ctxId === null) return { kind: 'choose', campuses };
  const campus = campuses.find((c) => c.id === ctxId);
  return campus ? { kind: 'locked', campus } : { kind: 'none' };
}
