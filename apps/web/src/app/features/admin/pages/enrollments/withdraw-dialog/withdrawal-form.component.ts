import { Component, computed, input, linkedSignal, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TextareaModule } from 'primeng/textarea';

import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import {
  invoiceOptions,
  settle,
  type InvoiceChoice,
  type PackChoice,
  type WithdrawalQuote,
} from './withdrawal-quote';

const monthDay = (date: string) => date.slice(5).split('-').map(Number).join('/');
const addDays = (date: string, days: number) =>
  new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * 離開一個班要處理的事（R23，#3300）：最後上課日、還沒繳清的帳單、之後的餐、原因、總額。
 * 退班與轉班（#3299）共用這一塊，`mode` 只換字；沒有的項目不顯示。
 */
@Component({
  selector: 'app-withdrawal-form',
  imports: [FormsModule, TextareaModule, InlineNoticeComponent],
  templateUrl: './withdrawal-form.component.html',
})
export class WithdrawalFormComponent {
  readonly quote = input.required<WithdrawalQuote>();
  readonly mode = input<'withdraw' | 'transfer'>('withdraw');
  readonly reason = model('');

  readonly lastDay = linkedSignal(() => this.quote().lastDay);
  readonly finishToday = linkedSignal({ source: this.quote, computation: () => false });
  readonly choices = linkedSignal<Readonly<Record<string, InvoiceChoice>>>(() =>
    Object.fromEntries(
      this.quote().invoices.map((invoice) => [invoice.id, invoiceOptions(invoice)[0]!.value]),
    ),
  );
  /** 退錢還是留著沒有預設：選錯一邊少退、一邊把堂數弄沒 */
  readonly packChoice = linkedSignal<WithdrawalQuote, PackChoice | null>({
    source: this.quote,
    computation: () => null,
  });
  /** 選了未來的日期：只定日子、取消之後的餐，錢等那天過了再算 */
  readonly planned = computed(() => this.lastDay() > this.quote().today);
  /** 還差什麼才能送出（原因另外看）；都好了是 null */
  readonly missing = computed(() =>
    !this.planned() && this.quote().packs && !this.packChoice() ? '先選堂數要退費還是保留' : null,
  );
  /** 沒勾＝照送照收。當天的餐通常已經訂了，預設不勾，由行政決定 */
  readonly keptMeals = linkedSignal<ReadonlySet<string>>(
    () =>
      new Set(
        this.quote()
          .meals.filter((meal) => meal.isToday)
          .map((meal) => meal.date),
      ),
  );

  protected readonly pillClass =
    'flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-solid border-zinc-300 bg-white px-3 py-1 font-semibold text-zinc-900 has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset wide:min-h-10';
  protected readonly todayOptions = [
    { value: false, label: '不上了' },
    { value: true, label: '會上完再走' },
  ];

  protected readonly askToday = computed(
    () =>
      this.lastDay() === this.quote().today &&
      this.quote().attendedToday &&
      this.quote().upcoming.length > 0,
  );
  protected readonly packOptions = computed(() => {
    const refund = this.quote().packs?.refund ?? 0;
    return [
      { value: 'refund' as const, label: '退費', note: this.money(refund) },
      { value: 'keep' as const, label: '保留', note: '回來還能用' },
    ];
  });
  protected readonly meals = computed(() => {
    const { today, meals } = this.quote();
    const day = this.lastDay();
    return meals.filter((meal) => (meal.isToday ? day <= today : meal.date > day));
  });
  protected readonly dayHint = computed(() => {
    const { today, upcoming } = this.quote();
    if (this.planned()) {
      const next = monthDay(addDays(this.lastDay(), 1));
      return `上到 ${monthDay(this.lastDay())}，這之前照常上課、佔名額。帳單先不動，${next} 自動退班，再通知有財務管理權限的人來算錢。`;
    }
    const times = upcoming.join('、');
    if (this.askToday()) return `今天 ${times} 還有課：`;
    if (times && this.lastDay() < today) {
      return `今天 ${times} 的課不上了。會上完再走，就選今天。`;
    }
    if (times) return `今天 ${times} 的課會上完，明天起才算退班。`;
    return '錢算到這天，之後的缺席會清掉。';
  });
  protected readonly rows = computed(() =>
    this.quote().invoices.map((invoice) => {
      const options = invoiceOptions(invoice);
      const picked = options.find((o) => o.value === this.choices()[invoice.id]) ?? options[0]!;
      return {
        invoice,
        options,
        picked,
        paidText: invoice.paid > 0 ? `已繳 ${this.money(invoice.paid)}` : '還沒繳',
        refund: invoice.paid - picked.amount,
      };
    }),
  );
  protected readonly refundRows = computed(() =>
    this.quote().refunds.map((invoice) => ({ invoice, refund: invoice.paid - invoice.used })),
  );
  protected readonly refundNext = computed(() =>
    this.mode() === 'withdraw' ? '退班後到帳單記退費。' : '可以抵新班的學費。',
  );
  private readonly mealCharge = computed(() =>
    this.meals()
      .filter((meal) => this.keptMeals().has(meal.date))
      .reduce((sum, meal) => sum + meal.price, 0),
  );
  /** 還要收或可以退的總額，外框放在底部列；沒有帳單也沒有餐就不寫 */
  readonly totalText = computed(() => {
    const { invoices, refunds, packs } = this.quote();
    if (this.planned()) return null;
    if (![invoices, refunds, this.meals()].some((list) => list.length > 0) && !packs) return null;
    if (this.missing()) return this.missing();
    const settled = settle(invoices, this.choices(), this.mealCharge());
    const { due } = settled;
    const refund =
      settled.refund +
      this.refundRows().reduce((sum, row) => sum + row.refund, 0) +
      (this.packChoice() === 'refund' ? packs!.refund : 0);
    const parts = [
      due > 0 ? `還要收 ${this.money(due)}` : '',
      refund > 0 ? `可以退 ${this.money(refund)}` : '',
    ].filter(Boolean);
    return parts.length > 0 ? parts.join('，') : '沒有要再收或要退的錢';
  });

  protected choose(id: string, value: InvoiceChoice): void {
    this.choices.update((prev) => ({ ...prev, [id]: value }));
  }

  protected toggleMeal(date: string): void {
    this.keptMeals.update((prev) => {
      const next = new Set(prev);
      if (!next.delete(date)) next.add(date);
      return next;
    });
  }

  protected money(amount: number): string {
    return `${amount.toLocaleString('en-US')} 元`;
  }
}
