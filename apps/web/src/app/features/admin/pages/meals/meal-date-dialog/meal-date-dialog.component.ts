import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { format, parseISO } from 'date-fns';
import { DatePickerModule } from 'primeng/datepicker';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';

/**
 * 餐費「日曆」：整月月曆（週一起始、繁中都是全域設定），點哪天就關窗回那天的 `yyyy-MM-dd`。
 * 有餐記錄的日子（`data.markedDates`）在格子上畫一個小點。
 */
@Component({
  selector: 'app-meal-date-dialog',
  standalone: true,
  imports: [DialogFrameComponent, DatePickerModule, FormsModule],
  template: `
    <app-dialog-frame title="選日期" (closed)="cancel()">
      <div class="flex" data-testid="meal-calendar">
        <p-datepicker
          class="block w-full"
          styleClass="w-full"
          [inline]="true"
          [ngModel]="selected()"
          [defaultDate]="selected()"
          (onSelect)="pick($event)"
        >
          <ng-template pTemplate="date" let-date>
            <span class="relative inline-flex flex-col items-center">
              {{ date.day }}
              @if (marked(date)) {
                <span
                  class="absolute -bottom-1 size-1 rounded-full bg-accent-vivid"
                  data-testid="meal-day-dot"
                  aria-hidden="true"
                ></span>
              }
            </span>
          </ng-template>
        </p-datepicker>
      </div>
    </app-dialog-frame>
  `,
})
export class MealDateDialogComponent {
  private readonly ref = inject(DynamicDialogRef);
  private readonly data = inject(DynamicDialogConfig).data as {
    date: string;
    markedDates: string[];
  };

  protected readonly selected = signal<Date>(parseISO(this.data.date));
  private readonly marks = new Set(this.data.markedDates);

  protected marked(date: { year: number; month: number; day: number }): boolean {
    const key = `${date.year}-${String(date.month + 1).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;
    return this.marks.has(key);
  }

  protected pick(value: Date): void {
    this.ref.close(format(value, 'yyyy-MM-dd'));
  }

  protected cancel(): void {
    this.ref.close();
  }
}
