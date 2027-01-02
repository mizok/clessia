import type { BatchClassEnd } from '@core/classes.service';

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

/** 整班家長都會通知的班數：跟 `announceClassEnd` 發整班通知同一個條件 */
const toldCount = (d: BatchClassEnd) => d.classes.filter((c) => tellsParents([c])).length;

/** 只有部分的班會通知：首句寫幾個班，哪幾班標在那一班底下（#3576） */
export const tellsSome = (d: BatchClassEnd) => {
  const n = toldCount(d);
  return n > 0 && n < d.classes.length;
};

/** 不發整班通知的班寫這句（#3616）。取消了餐的那位照樣收到通知；沒有學生要結束就不用寫 */
export const notTold = (endingCount: number, hasMeals: boolean) =>
  endingCount > 0
    ? `不會通知這班的家長${hasMeals ? '（有取消餐的那位除外）' : ''}，需要的話請自己聯絡`
    : '';

type MealLists = Pick<BatchClassEnd, 'meals' | 'todayMeals' | 'elsewhereMeals'>;
type AnyMeals = { readonly [K in keyof MealLists]: readonly unknown[] };
export const hasMeals = (d: AnyMeals) =>
  d.meals.length + d.todayMeals.length + d.elsewhereMeals.length > 0;

/** 首句後半：會通知哪些家長（#3549）。沒有課要取消的班，取消了餐一樣會通知那位家長 */
export function willTellParents(d: BatchClassEnd): string {
  const n = toldCount(d);
  if (n > 0 && n === d.classes.length) return '，並通知這些班的家長';
  if (n > 0)
    return `，並通知其中 ${n} 個班的家長（下面有標）；其他班沒有課要取消，有取消餐的才通知那位家長`;
  return hasMeals(d) ? '，有取消餐的會通知那位家長' : '';
}

/** 一開始勾要取消的：別校還有課的（#3468）、來試聽的人之後的便當（#3765）；今天的不勾，可能已經送來了 */
export const defaultPicked = (
  d: Pick<BatchClassEnd, 'elsewhereMeals' | 'trialMeals'>,
): readonly string[] => [
  ...d.elsewhereMeals.map((m) => m.mealId),
  ...d.trialMeals.filter((m) => !m.today && !m.billed).map((m) => m.mealId),
];

/** 完成提示的後半；`picked`＝行政勾了要取消的餐，來試聽的不算（不會通知他的家長） */
export function toldParents(d: BatchClassEnd, picked: ReadonlySet<string>): string {
  const n = toldCount(d);
  if (n > 0) return n === d.classes.length ? '，已通知這些班的家長' : `，已通知 ${n} 個班的家長`;
  const trial = new Set(d.trialMeals.map((m) => m.mealId));
  return d.meals.length > 0 || [...picked].some((id) => !trial.has(id))
    ? '，已通知取消餐的家長'
    : '';
}
