/**
 * 上課時段的生效區間（#1100 #22）：`schedules.effective_from`（含）～ `effective_to`（含，null＝持續）。
 *
 * 同一個時段（班＋星期＋開始時間）可以前後接續，所以**直接讀 `schedules` 的地方都要先決定看哪一天或哪一段期間**，
 * 不然「下個月起改週三」之後，舊段與新段會被當成兩個同時存在的時段。規則只放這一份。
 */

export interface ScheduleRange {
  effectiveFrom: string;
  /** null = 持續有效 */
  effectiveTo: string | null;
}

/** DB 列（snake_case）→ 區間 */
export function scheduleRangeOf(row: Record<string, unknown>): ScheduleRange {
  return {
    effectiveFrom: row['effective_from'] as string,
    effectiveTo: (row['effective_to'] as string | null) ?? null,
  };
}

/** 這個時段在 `date` 那天有沒有效（兩端都含） */
export function isScheduleEffectiveOn(range: ScheduleRange, date: string): boolean {
  return range.effectiveFrom <= date && (range.effectiveTo === null || range.effectiveTo >= date);
}

/**
 * 這個時段跟 `[from, to]` 這段期間有沒有交集（兩端都含）。
 * `from` 是 null＝不限起點、`to` 是 null＝不限終點。
 */
export function scheduleOverlaps(
  range: ScheduleRange,
  from: string | null,
  to: string | null,
): boolean {
  if (to !== null && range.effectiveFrom > to) return false;
  return from === null || range.effectiveTo === null || range.effectiveTo >= from;
}

/**
 * 這段期間（兩端都含）裡固定課表有涵蓋到的最後一天；一個時段都沒涵蓋回 null。寫 `classes.sessions_through` 用。
 * 選到 3/31、課表只到 1/31 → 1/31：直接記 3/31 會把 2、3 月當成刻意不上（#3404，反方席 12-26）
 */
export function coveredThrough(
  ranges: readonly ScheduleRange[],
  from: string,
  to: string,
): string | null {
  return (
    ranges
      .filter((r) => scheduleOverlaps(r, from, to))
      .map((r) => (r.effectiveTo !== null && r.effectiveTo < to ? r.effectiveTo : to))
      .sort()
      .at(-1) ?? null
  );
}

/**
 * 課已經排到哪一天（SQL，`c`＝classes）：`sessions_through` 與最後一堂固定課的原本日期取晚的；都沒有是 null。
 * 那天以前沒有的課＝刻意不上（例如排除的假日）。補課、純加課不算；調過課的看原本那天
 */
export const SESSIONS_THROUGH_SQL = `greatest(c.sessions_through, (
  select max(coalesce((select sc.original_session_date from public.schedule_changes sc
                        where sc.session_id = s.id and sc.change_type = 'reschedule'
                          and sc.original_session_date is not null
                        order by sc.created_at, sc.id limit 1), s.session_date))
    from public.sessions s
   where s.org_id = c.org_id and s.class_id = c.id and s.makeup_for_session_id is null
     and not exists (select 1 from public.schedule_changes sc
                      where sc.session_id = s.id and sc.change_type = 'creation')))`;

/** 今天有效或還沒生效的未來時段（沒有日期脈絡時「現在與之後的課」，#22 Q3） */
export function isScheduleCurrentOrUpcoming(range: ScheduleRange, today: string): boolean {
  return range.effectiveTo === null || range.effectiveTo >= today;
}
