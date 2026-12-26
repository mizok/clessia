import { Component, computed, input, model, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TextareaModule } from 'primeng/textarea';

import type {
  WithdrawalPlan,
  WithdrawalPlanInvoice,
  WithdrawInput,
} from '@core/enrollments.service';
import { shortDate } from '@shared/utils/schedule-effective.util';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import {
  invoiceOptions,
  invoiceTitle,
  settle,
  usageText,
  type InvoiceChoice,
  type InvoiceOption,
} from './withdrawal-options';

/** `12/28（一）` */
const dayLabel = (date: string) =>
  `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}（${'日一二三四五六'[new Date(date).getUTCDay()]}）`;

/**
 * 離開一個班要處理的事（R23，#3300）：最後上課日、還沒繳清的帳單、可以退的、之後的餐、原因、總額。
 * 退班與轉班（#3299）共用這一塊，`mode` 只換字；沒有的項目不顯示。
 * 日期一改由外層重問伺服器換 `plan`；選過的收法與餐留著。
 */
@Component({
  selector: 'app-withdrawal-form',
  imports: [FormsModule, TextareaModule, InlineNoticeComponent],
  templateUrl: './withdrawal-form.component.html',
})
export class WithdrawalFormComponent {
  readonly plan = input.required<WithdrawalPlan>();
  readonly subject = input.required<string>();
  readonly mode = input<'withdraw' | 'transfer'>('withdraw');
  /** 這個日期不行的原因（伺服器給的） */
  readonly dayError = input<string | null>(null);
  readonly lastDay = model.required<string>();
  readonly finishToday = model(false);
  /** 選了未來的日期（#3405）：只定日子、取消還沒開帳的餐，錢等那天過了再算 */
  readonly planned = computed(() => this.lastDay() > this.plan().today);
  readonly reason = model('');

  private readonly choices = signal<Readonly<Record<string, InvoiceChoice>>>({});
  /** 改過的餐；沒改的照預設：今天的通常已經訂了，留著，之後的取消 */
  private readonly mealPicks = signal<Readonly<Record<string, boolean>>>({});

  protected readonly pillClass =
    'flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-solid border-zinc-300 bg-white px-3 py-1 font-semibold text-zinc-900 has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset wide:min-h-10';
  protected readonly todayOptions = [
    { value: false, label: '不上了' },
    { value: true, label: '會上完再走' },
  ];

  protected readonly askToday = computed(() => {
    const { today, startedToday, upcoming } = this.plan();
    return this.lastDay() === today && startedToday && upcoming.length > 0;
  });
  protected readonly dayHint = computed(() => {
    const { today, upcoming } = this.plan();
    if (this.planned()) {
      const next = new Date(Date.parse(this.lastDay()) + 86_400_000).toISOString().slice(0, 10);
      return `上到 ${shortDate(this.lastDay())}，這之前照常上課。帳單先不動，${shortDate(next)} 自動退班，再通知有財務管理權限的人來算帳。`;
    }
    const times = upcoming.join('、');
    if (this.askToday()) return `今天 ${times} 還有課：`;
    if (times && this.lastDay() < today) {
      return `今天 ${times} 的課不上了。會上完再走，就選今天。`;
    }
    if (times) return `今天 ${times} 的課會上完，明天起才算退班。`;
    return '錢算到這天，之後的缺席會清掉。';
  });
  protected readonly reportText = computed(() => {
    const reports = this.plan().pendingReports;
    if (reports.length === 0) return null;
    const each = reports.map(({ amount, last5 }) =>
      [amount === null ? '沒寫金額' : this.money(amount), last5 && `末五碼 ${last5}`]
        .filter(Boolean)
        .join('，'),
    );
    return `家長回報已轉帳：${each.join('；')}。先到帳單對帳再辦${this.mode() === 'withdraw' ? '退班' : '轉班'}，金額才會對。`;
  });

  /** 已經預定過的提醒：轉班會取消預定，退班看那天到了沒 */
  protected readonly scheduledNotice = computed(() => {
    const { scheduled } = this.plan();
    if (!scheduled) return null;
    const day = shortDate(scheduled.lastDay);
    if (scheduled.due) {
      return { summary: `${day} 上完，已經退班`, detail: '帳還沒算，請在這裡算完。' };
    }
    return {
      summary: `已經預定 ${day} 退班`,
      detail:
        this.mode() === 'transfer'
          ? '轉班之後，這個預定就取消。'
          : '可以改日期，或取消預定。之前取消的餐不會自動訂回。',
    };
  });

  protected readonly rows = computed(() =>
    this.plan().open.map((invoice) => {
      const picked = this.pickedOf(invoice);
      return {
        invoice,
        title: invoiceTitle(invoice),
        usage: usageText(invoice),
        options: invoiceOptions(invoice),
        picked,
        paidText: invoice.netPaid > 0 ? `已繳 ${this.money(invoice.netPaid)}` : '還沒繳',
        refund: invoice.netPaid - invoice.othersAmount - picked.amount,
      };
    }),
  );
  protected readonly refundRows = computed(() =>
    this.plan().refundable.map((invoice) => ({
      invoice,
      title: invoiceTitle(invoice),
      usage: usageText(invoice),
    })),
  );
  /** 預定時開進帳單的餐先不動 */
  private readonly listedMeals = computed(() =>
    this.plan().meals.filter((meal) => !this.planned() || meal.invoiceId === null),
  );
  protected readonly laterMeals = computed(
    () => this.plan().meals.length - this.listedMeals().length,
  );
  protected readonly mealRows = computed(() =>
    this.listedMeals().map((meal) => ({
      ...meal,
      label: dayLabel(meal.date) + (meal.date === this.plan().today ? '（今天，已經訂了）' : ''),
      cancelled: this.isCancelled(meal.date),
    })),
  );
  /** 取消的餐有已經開進帳單的 */
  protected readonly billedMeals = computed(() =>
    this.mealRows().some((meal) => meal.cancelled && meal.invoiceId !== null),
  );
  protected readonly refundNext = computed(() =>
    this.mode() === 'withdraw' ? '退班後到帳單記退費。' : '可以抵新班的學費。',
  );
  /** 還要收或可以退的總額，外框放在底部列；沒有帳單也沒有餐就不寫 */
  readonly totalText = computed(() => {
    if (this.planned()) return null;
    const { open, refundable, meals } = this.plan();
    if (![open, refundable, meals].some((list) => list.length > 0)) return null;
    const { due, refund } = settle(
      this.plan(),
      (invoice) => this.pickedOf(invoice),
      (date) => this.isCancelled(date),
    );
    const parts = [
      due > 0 ? `還要收 ${this.money(due)}` : '',
      refund > 0 ? `可以退 ${this.money(refund)}` : '',
    ].filter(Boolean);
    return parts.length > 0 ? parts.join('，') : '沒有要再收或要退的錢';
  });
  /** 送給伺服器的那一包；`charge` 是畫面上看到的金額，不一樣伺服器會擋 */
  readonly payload = computed<WithdrawInput>(() => ({
    lastDay: this.lastDay(),
    finishToday: this.askToday() && this.finishToday(),
    reason: this.reason().trim(),
    invoices: this.rows().map(({ invoice, picked }) => ({
      id: invoice.id,
      choice: picked.value,
      charge: picked.amount,
    })),
    cancelMeals: this.mealRows()
      .filter((meal) => meal.cancelled)
      .map((meal) => meal.date),
  }));

  protected choose(id: string, value: InvoiceChoice): void {
    this.choices.update((prev) => ({ ...prev, [id]: value }));
  }

  protected toggleMeal(date: string): void {
    const cancelled = !this.isCancelled(date);
    this.mealPicks.update((prev) => ({ ...prev, [date]: cancelled }));
  }

  protected money(amount: number): string {
    return `${amount.toLocaleString('en-US')} 元`;
  }

  private pickedOf(invoice: WithdrawalPlanInvoice): InvoiceOption {
    const options = invoiceOptions(invoice);
    return options.find((o) => o.value === this.choices()[invoice.id]) ?? options[0]!;
  }

  /** 沒改過的預設：今天的留著；預定那時就看過、留下來的也留著；其他取消 */
  private isCancelled(date: string): boolean {
    const { today, scheduled, meals } = this.plan();
    const kept =
      scheduled !== null &&
      date > scheduled.lastDay &&
      meals.some((meal) => meal.date === date && meal.invoiceId === null);
    return this.mealPicks()[date] ?? (date !== today && !kept);
  }
}
