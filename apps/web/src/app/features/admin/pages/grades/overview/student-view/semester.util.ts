/**
 * 固定校曆（#3063，計畫席 12-16 裁定）：學年 8/1 起，上學期 8/1–1/31、下學期 2/1–7/31。
 * 不綁機構自訂的收費期間。日期一律台北曆日字串 `yyyy-MM-dd`。
 */
export interface DateRange {
  readonly from: string;
  readonly to: string;
}

const range = (fromYear: number, fromMd: string, toYear: number, toMd: string): DateRange => ({
  from: `${fromYear}-${fromMd}`,
  to: `${toYear}-${toMd}`,
});

/** 今天所在的學期 */
export function currentSemester(today: string): DateRange {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  if (month >= 8) return range(year, '08-01', year + 1, '01-31');
  if (month === 1) return range(year - 1, '08-01', year, '01-31');
  return range(year, '02-01', year, '07-31');
}

/** 今天所在學期的前一個學期 */
export function previousSemester(today: string): DateRange {
  const { from } = currentSemester(today);
  const year = Number(from.slice(0, 4));
  return from.endsWith('-08-01')
    ? range(year, '02-01', year, '07-31')
    : range(year - 1, '08-01', year, '01-31');
}

/** `2026-08-01`～`2027-01-31` → `8/1–1/31` */
export function rangeLabel({ from, to }: DateRange): string {
  const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  return `${md(from)}–${md(to)}`;
}
