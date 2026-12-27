const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
/** `2027-01-18` → `1/18（一）`；年份不同才寫年 */
export function day(date: string, withYear = false): string {
  const d = new Date(`${date}T00:00:00Z`);
  const md = `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
  return `${withYear ? `${d.getUTCFullYear()}/` : ''}${md}（${WEEK[d.getUTCDay()]}）`;
}
export const money = (n: number) => n.toLocaleString('en-US');
export const sum = (list: readonly { readonly count: number }[]) =>
  list.reduce((acc, m) => acc + m.count, 0);
export const days = (dates: readonly string[]) => dates.map((d) => day(d)).join('、');
/** 有課取消、或還沒排的課不上了，才發家長通知（計畫席 12-26 裁 C①、#3404） */
export const tellsParents = (
  classes: readonly { readonly sessionCount: number; readonly unscheduledCount: number }[],
) => classes.some((x) => x.sessionCount + x.unscheduledCount > 0);
