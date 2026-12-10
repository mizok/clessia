import { Component, computed, input } from '@angular/core';

import type { BillingCalendar } from '@core/billing-calendars.service';
import type { BillingPeriod } from '@core/billing-periods.service';
import { periodTimeline, shortDate } from './period-timeline.util';

/**
 * 收費期間分頁上方的時間軸（易用性第 2 線②）。每個期制一條軌、所有軌共用日期軸；
 * 不同期制的期重疊時，下面一句一行講出撞到哪段（色塊只是輔助，字才是答案）。
 * 手機軌道太窄，整塊橫向捲動（最小寬 40rem），名字欄固定在左。
 */
@Component({
  selector: 'app-period-timeline',
  standalone: true,
  template: `
    @if (layout(); as l) {
      <figure class="m-0 flex flex-col gap-3" data-testid="period-timeline">
        <figcaption class="sr-only">收費期間時間軸</figcaption>
        <div class="overflow-x-auto">
          <div class="grid min-w-[40rem] grid-cols-[8rem_minmax(0,1fr)] gap-x-3 gap-y-2">
            <span></span>
            <div class="relative h-10 border-b border-zinc-200" aria-hidden="true">
              @for (t of l.ticks; track t.left) {
                <span
                  class="absolute bottom-0 flex flex-col border-l border-zinc-300 pl-1 text-xs leading-4 whitespace-nowrap text-zinc-600 tabular-nums"
                  [style.left.%]="t.left"
                  ><span class="font-semibold text-zinc-900">{{ t.year ?? '' }}</span
                  >{{ t.label }}</span
                >
              }
            </div>
            @for (lane of l.lanes; track lane.calendar.id) {
              <span class="truncate self-center text-sm font-semibold text-zinc-900">{{
                lane.calendar.name
              }}</span>
              <div class="relative h-9 rounded-md bg-zinc-50" data-testid="timeline-lane">
                @if (l.today !== null) {
                  <span
                    class="absolute inset-y-0 w-px bg-accent-600"
                    [style.left.%]="l.today"
                    aria-hidden="true"
                  ></span>
                }
                @for (bar of lane.bars; track bar.period.id) {
                  <span
                    class="absolute inset-y-1 flex items-center overflow-hidden rounded border border-solid border-zinc-400 bg-white px-2 text-xs font-semibold whitespace-nowrap text-zinc-900"
                    [style.left.%]="bar.left"
                    [style.width.%]="bar.width"
                    [attr.title]="bar.period.name + ' ' + range(bar.period)"
                    data-testid="timeline-bar"
                    >{{ bar.period.name }}</span
                  >
                }
              </div>
            }
          </div>
        </div>
        @if (l.overlaps.length > 0) {
          <ul class="m-0 flex list-none flex-col gap-1 p-0" data-testid="timeline-overlaps">
            @for (o of l.overlaps; track $index) {
              <li class="text-sm text-zinc-700">
                {{ o.a.calendar }}「{{ o.a.period }}」和{{ o.b.calendar }}「{{ o.b.period }}」在
                {{ short(o.start) }}–{{ short(o.end) }} 重疊（各收各的報名，不會收兩次）
              </li>
            }
          </ul>
        } @else {
          <p class="m-0 text-sm text-zinc-600" data-testid="timeline-overlaps">
            期制之間沒有重疊的期
          </p>
        }
      </figure>
    }
  `,
})
export class PeriodTimelineComponent {
  readonly calendars = input.required<readonly BillingCalendar[]>();
  readonly periods = input.required<readonly BillingPeriod[]>();
  readonly today = input.required<string>();

  protected readonly layout = computed(() =>
    periodTimeline(this.calendars(), this.periods(), this.today()),
  );
  protected readonly short = shortDate;
  protected range(p: Pick<BillingPeriod, 'startDate' | 'endDate'>): string {
    return `${shortDate(p.startDate)}–${shortDate(p.endDate)}`;
  }
}
