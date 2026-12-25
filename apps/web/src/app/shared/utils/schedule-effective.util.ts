/**
 * 上課時段的生效區間怎麼寫成字（#1100 #22）。API 回 `YYYY-MM-DD`；畫面寫 `11/1`。
 * 同一個時段可以前後接續（「下個月起改週三」），所以未來的段要標「X 起」、會結束的段要標「至 Y」。
 */

/** `2026-11-01` → `11/1` */
export const shortDate = (date: string): string =>
  `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

/** 目錄時段：還沒生效的加「（11/1 起）」，已生效（null）不加 */
export const effectiveFromSuffix = (effectiveFrom: string | null | undefined): string =>
  effectiveFrom ? `（${shortDate(effectiveFrom)} 起）` : '';

/**
 * 管理端時段的區間：已生效且不止＝''；未來＝`11/1 起`；會結束＝`至 10/31`；兩者＝`11/1–12/31`
 */
export function effectiveRangeLabel(
  effectiveFrom: string,
  effectiveTo: string | null,
  today: string,
): string {
  const future = effectiveFrom > today;
  if (future && effectiveTo) return `${shortDate(effectiveFrom)}–${shortDate(effectiveTo)}`;
  if (future) return `${shortDate(effectiveFrom)} 起`;
  if (effectiveTo) return `至 ${shortDate(effectiveTo)}`;
  return '';
}

/** 兩段區間有沒有交集（兩端都含；null＝不限） */
export const rangesOverlap = (
  a: { effectiveFrom: string | null; effectiveTo: string | null },
  b: { effectiveFrom: string | null; effectiveTo: string | null },
): boolean =>
  (a.effectiveTo === null || b.effectiveFrom === null || a.effectiveTo >= b.effectiveFrom) &&
  (b.effectiveTo === null || a.effectiveFrom === null || b.effectiveTo >= a.effectiveFrom);

/**
 * 同星期、同起訖的時段合成一個（擁有者 12-08）：前後接續的兩段（今天有效＋下個月起）是同一個時間，
 * 只寫一次；有一段已經生效就不寫「起」，都還沒生效寫最早那天「M/D 起」
 */
export function mergeSlots<
  EffectiveSlot extends {
    weekday: number;
    startTime: string;
    endTime: string;
    effectiveFrom?: string | null;
  },
>(slots: EffectiveSlot[]): EffectiveSlot[] {
  const merged = new Map<string, EffectiveSlot>();
  for (const s of slots) {
    const key = `${s.weekday} ${s.startTime} ${s.endTime}`;
    const prev = merged.get(key);
    const from = (x: EffectiveSlot | undefined) => x?.effectiveFrom ?? null;
    if (!prev) merged.set(key, s);
    else if (from(prev) && (!from(s) || from(s)! < from(prev)!)) merged.set(key, s);
  }
  return [...merged.values()];
}

/** 報名的開始日晚於班的結束日（#3392，API 也擋 400）：回要說的那句；可以、或班沒有結束日回 null */
export const afterClassEnd = (from: string, endDate: string | null | undefined): string | null =>
  endDate && from > endDate
    ? `這班 ${shortDate(endDate)} 結束，開始日不能晚於 ${shortDate(endDate)}`
    : null;

/** 班的起訖「9/1–1/31」；只有一端寫「9/1 起」「1/31 止」；都沒有回空字串 */
export function dateRange(start: string | null, end: string | null): string {
  if (start && end) return `${shortDate(start)}–${shortDate(end)}`;
  if (start) return `${shortDate(start)} 起`;
  return end ? `${shortDate(end)} 止` : '';
}
