import { Component, computed, input, output } from '@angular/core';

export interface MealPick {
  readonly date: string;
  readonly unitPrice: number;
  readonly invoiceId: string | null;
  readonly cancelled: boolean;
}

/** `12/28（一）` */
const dayLabel = (date: string) =>
  `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}（${'日一二三四五六'[new Date(date).getUTCDay()]}）`;

/** 逐日勾要取消哪幾天的餐：退班（#3300）、停權（#3403）共用。標題與說明由外層寫 */
@Component({
  selector: 'app-meal-cancel-list',
  template: `
    @for (meal of meals(); track meal.date) {
      <label class="flex min-h-11 cursor-pointer items-center gap-2 text-base text-zinc-900">
        <input
          type="checkbox"
          class="m-0 size-4 accent-zinc-900"
          [checked]="meal.cancelled"
          (change)="toggled.emit(meal.date)"
        />
        <span class="flex-1"
          >{{ dayLabel(meal.date) }}{{ meal.date === today() ? '（今天，已經訂了）' : '' }}</span
        >
        <span class="text-sm text-zinc-600 tabular-nums"
          >{{ meal.unitPrice.toLocaleString('en-US') }} 元</span
        >
      </label>
    }
    @if (billed()) {
      <p class="m-0 text-sm text-zinc-600">
        已經開進帳單的，取消後從那張帳單扣掉；已經繳了的，到帳單記退費。
      </p>
    }
  `,
  host: { class: 'flex flex-col' },
})
export class MealCancelListComponent {
  readonly meals = input.required<readonly MealPick[]>();
  readonly today = input.required<string>();
  readonly toggled = output<string>();

  /** 取消的餐有已經開進帳單的 */
  protected readonly billed = computed(() =>
    this.meals().some((meal) => meal.cancelled && meal.invoiceId !== null),
  );
  protected readonly dayLabel = dayLabel;
}
