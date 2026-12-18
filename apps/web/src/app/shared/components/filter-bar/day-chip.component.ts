import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { addDays, format } from 'date-fns';
import { DatePickerModule } from 'primeng/datepicker';
import { PopoverModule } from 'primeng/popover';

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];
/** 曆日字串 `2026-12-17` 當本地午夜，不經 UTC（跟頁面挑日期的曆法一致） */
const toDate = (day: string): Date => new Date(`${day}T00:00:00`);
const shift = (day: string, delta: number): string =>
  format(addDays(toDate(day), delta), 'yyyy-MM-dd');

/**
 * 單日 chip（#3081，擁有者 12-17 定案 P1）：‹ 前一天｜「12/17（四） ▾」｜後一天 ›，點中間開日曆挑任意一天。
 * 跟 app-filter-bar 手機條件 chip 同款（方角、視覺 34、熱區 44），給把單日選擇塞在章節標題旁的地方，
 * 取代整顆 select。值是曆日字串 `yyyy-MM-dd`，頁面持有，改了發 `valueChange`。
 */
@Component({
  selector: 'app-day-chip',
  imports: [FormsModule, DatePickerModule, PopoverModule],
  template: `
    <div class="flex items-center" role="group" [attr.aria-label]="label()">
      <button
        type="button"
        class="day-chip__step inline-flex size-11 cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-zinc-900 disabled:cursor-default disabled:text-zinc-300"
        aria-label="前一天"
        data-testid="day-chip-prev"
        (click)="valueChange.emit(prev())"
      >
        <span
          class="inline-flex size-[34px] items-center justify-center rounded-sm border border-solid border-zinc-300 bg-white"
          ><i class="pi pi-chevron-left text-xs" aria-hidden="true"></i
        ></span>
      </button>
      <button
        type="button"
        class="day-chip__day inline-flex min-h-11 cursor-pointer items-center border-0 bg-transparent p-0"
        aria-haspopup="dialog"
        data-testid="day-chip-day"
        [attr.aria-label]="label() + '：' + text() + '，換日期'"
        (click)="calendar.toggle($event)"
      >
        <span
          class="inline-flex h-[34px] items-center gap-1 rounded-sm border border-solid border-zinc-300 bg-white px-2.5 text-sm font-semibold whitespace-nowrap text-zinc-900 tabular-nums"
          >{{ text()
          }}<i class="pi pi-chevron-down ml-0.5 text-[10px] text-zinc-500" aria-hidden="true"></i
        ></span>
      </button>
      <button
        type="button"
        class="day-chip__step inline-flex size-11 cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-zinc-900 disabled:cursor-default disabled:text-zinc-300"
        aria-label="後一天"
        data-testid="day-chip-next"
        [disabled]="atMax()"
        (click)="valueChange.emit(next())"
      >
        <span
          class="inline-flex size-[34px] items-center justify-center rounded-sm border border-solid border-zinc-300 bg-white"
          ><i class="pi pi-chevron-right text-xs" aria-hidden="true"></i
        ></span>
      </button>
    </div>
    <p-popover #calendar appendTo="body" styleClass="day-chip__calendar">
      <p-datepicker
        [inline]="true"
        [ngModel]="date()"
        [maxDate]="maxDate()"
        (ngModelChange)="pick($event); calendar.hide()"
      />
    </p-popover>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'day-chip inline-flex' },
})
export class DayChipComponent {
  /** 選中的那天，`yyyy-MM-dd` */
  readonly value = input.required<string>();
  /** 整組的可及名稱（「缺漏名單的日期」） */
  readonly label = input.required<string>();
  /** 今天（台北曆日）：那天寫「今天」、前一天寫「昨天」 */
  readonly today = input<string | null>(null);
  /** 最晚可選到哪天（含）；到了「後一天」就不能按、日曆也挑不到之後 */
  readonly max = input<string | null>(null);
  readonly valueChange = output<string>();

  protected readonly prev = computed(() => shift(this.value(), -1));
  protected readonly next = computed(() => shift(this.value(), 1));
  protected readonly atMax = computed(() => {
    const max = this.max();
    return max !== null && this.value() >= max;
  });
  protected readonly date = computed(() => toDate(this.value()));
  protected readonly maxDate = computed(() => {
    const max = this.max();
    return max ? toDate(max) : null;
  });
  /** A6 短日期不補零：`12/17（四）`；今天、昨天加前綴（跟原本的下拉選項同一套字） */
  protected readonly text = computed(() => {
    const day = this.value();
    const today = this.today();
    const prefix = day === today ? '今天 ' : today && day === shift(today, -1) ? '昨天 ' : '';
    const weekday = WEEKDAY[toDate(day).getDay()];
    return `${prefix}${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}（${weekday}）`;
  });

  protected pick(value: Date | null): void {
    if (value) this.valueChange.emit(format(value, 'yyyy-MM-dd'));
  }
}
