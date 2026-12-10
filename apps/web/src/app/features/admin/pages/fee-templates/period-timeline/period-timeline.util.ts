import type { BillingCalendar } from '@core/billing-calendars.service';
import type { BillingPeriod } from '@core/billing-periods.service';

/**
 * 收費期間時間軸（易用性第 2 線②，擁有者 12-10）：每個期制一條軌、期是色塊，
 * 所有軌共用同一條日期軸 —— 不同期制的期重疊時，上下對齊就看得出來，再用一句話講出撞到哪段。
 * 日期都是 `YYYY-MM-DD` 字串，用 UTC 算天數（同 api `lib/proration.ts`：本地時區會在跨日時差一天）。
 */
type Period = Pick<BillingPeriod, 'id' | 'calendarId' | 'name' | 'startDate' | 'endDate'>;
type Calendar = Pick<BillingCalendar, 'id' | 'name'>;

export interface TimelineBar {
  readonly period: Period;
  /** 0–100，對整條軸 */
  readonly left: number;
  readonly width: number;
}
export interface TimelineLane {
  readonly calendar: Calendar;
  readonly bars: readonly TimelineBar[];
}
export interface TimelineTick {
  /** 「9 月」 */
  readonly label: string;
  /** 第一格與一月在上一行標年（「2027」）；其他 null —— 同一行寫「2026 年 9 月」會跟下一格疊在一起 */
  readonly year: string | null;
  readonly left: number;
}
export interface TimelineOverlap {
  readonly a: { calendar: string; period: string };
  readonly b: { calendar: string; period: string };
  readonly start: string;
  readonly end: string;
}
export interface TimelineLayout {
  readonly lanes: readonly TimelineLane[];
  readonly ticks: readonly TimelineTick[];
  readonly overlaps: readonly TimelineOverlap[];
  /** 今天在軸上的位置；不在範圍內是 null */
  readonly today: number | null;
}

const DAY = 86_400_000;
const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);

export function periodTimeline(
  calendars: readonly Calendar[],
  periods: readonly Period[],
  todayTaipei: string,
): TimelineLayout | null {
  const ids = new Set(calendars.map((c) => c.id));
  const shown = periods.filter((p) => ids.has(p.calendarId));
  if (shown.length === 0) return null;

  const first = shown.reduce((m, p) => (p.startDate < m ? p.startDate : m), shown[0]!.startDate);
  const last = shown.reduce((m, p) => (p.endDate > m ? p.endDate : m), shown[0]!.endDate);
  // 軸從第一期那個月 1 日到最後一期的隔月 1 日：刻度落在月初，色塊含頭含尾
  const axisStart = `${first.slice(0, 7)}-01`;
  const lastMonth = new Date(ms(`${last.slice(0, 7)}-01`));
  const axisEndMs = Date.UTC(lastMonth.getUTCFullYear(), lastMonth.getUTCMonth() + 1, 1);
  const span = axisEndMs - ms(axisStart);
  const pos = (at: number) => ((at - ms(axisStart)) / span) * 100;

  const lanes = calendars.map((calendar) => ({
    calendar,
    bars: shown
      .filter((p) => p.calendarId === calendar.id)
      .sort((a, b) => a.startDate.localeCompare(b.startDate))
      .map((period) => ({
        period,
        left: pos(ms(period.startDate)),
        width: pos(ms(period.endDate) + DAY) - pos(ms(period.startDate)),
      })),
  }));

  const ticks: TimelineTick[] = [];
  for (let d = new Date(ms(axisStart)); d.getTime() < axisEndMs;) {
    const m = d.getUTCMonth() + 1;
    ticks.push({
      label: `${m} 月`,
      year: ticks.length === 0 || m === 1 ? `${d.getUTCFullYear()}` : null,
      left: pos(d.getTime()),
    });
    d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  }

  // 只有不同期制之間會重疊（同期制 API 擋）；兩端都含
  const name = new Map(calendars.map((c) => [c.id, c.name]));
  const overlaps: TimelineOverlap[] = [];
  shown.forEach((a, i) =>
    shown.slice(i + 1).forEach((b) => {
      if (a.calendarId === b.calendarId) return;
      const start = a.startDate > b.startDate ? a.startDate : b.startDate;
      const end = a.endDate < b.endDate ? a.endDate : b.endDate;
      if (start > end) return;
      overlaps.push({
        a: { calendar: name.get(a.calendarId)!, period: a.name },
        b: { calendar: name.get(b.calendarId)!, period: b.name },
        start,
        end,
      });
    }),
  );
  overlaps.sort((x, y) => x.start.localeCompare(y.start));

  const t = ms(todayTaipei);
  return { lanes, ticks, overlaps, today: t >= ms(axisStart) && t < axisEndMs ? pos(t) : null };
}

/** 「2026/03/01」→「3/1」：重疊句子裡的日期 */
export const shortDate = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
