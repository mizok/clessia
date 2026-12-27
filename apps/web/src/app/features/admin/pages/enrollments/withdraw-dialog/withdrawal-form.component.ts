import { Component, computed, input, model, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { InputTextModule } from 'primeng/inputtext';
import { TextareaModule } from 'primeng/textarea';

import type { WithdrawalPlan, WithdrawalUnbilled, WithdrawInput } from '@core/enrollments.service';
import { shortDate } from '@shared/utils/schedule-effective.util';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { MealCancelListComponent } from './meal-cancel-list.component';
import { canWaive, invoiceTitle, keepNoteLabel, settle, usageText } from './withdrawal-options';

type Mode = 'waive' | 'full';
/** 正整數或 0 的字串才算數；其他（空白、小數、負數）＝還沒填好 */
const wholeOf = (text: string): number | null =>
  /^\d+$/.test(text.trim()) ? Number(text.trim()) : null;
const unbilledKey = (u: WithdrawalUnbilled) => u.billingPeriodId ?? u.periodMonth ?? '';

/**
 * 離開一個班要處理的事（R23，#3300）：最後上課日、還沒繳清的帳單、可以退的、之後的餐、原因、總額。
 * 退班與轉班（#3299）共用這一塊，`mode` 只換字；沒有的項目不顯示。
 * 日期一改由外層重問伺服器換 `plan`；選過的收法與餐留著。
 */
@Component({
  selector: 'app-withdrawal-form',
  imports: [
    FormsModule,
    InputTextModule,
    TextareaModule,
    InlineNoticeComponent,
    MealCancelListComponent,
  ],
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
  /** 一堂都不上（#3539）：不選日期。只有 `plan().startDay` 有值的人才有這題 */
  readonly noClass = model(false);
  /** 選了未來的日期（#3405）：只定日子、取消還沒開帳的餐，錢等那天過了再算 */
  readonly planned = computed(() => this.lastDay() > this.plan().today);
  readonly reason = model('');

  /** 每張選少收還是全部照收、少收填多少；沒選過＝還沒處理（#3477：每張都要處理才能送） */
  private readonly modes = signal<Readonly<Record<string, Mode>>>({});
  private readonly waiveTexts = signal<Readonly<Record<string, string>>>({});
  private readonly unbilledTexts = signal<Readonly<Record<string, string>>>({});
  protected readonly keepNote = signal('');
  /** 改過的餐；沒改的照預設：今天的通常已經訂了，留著，之後的取消 */
  private readonly mealPicks = signal<Readonly<Record<string, boolean>>>({});

  protected readonly pillClass =
    'flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-solid border-zinc-300 bg-white px-3 py-1 font-semibold text-zinc-900 has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset wide:min-h-10';
  protected readonly todayOptions = [
    { value: false, label: '不上了' },
    { value: true, label: '會上完再走' },
  ];

  protected readonly startOptions = computed(() => [
    { value: true, label: `一堂都不上，現在${this.mode() === 'withdraw' ? '退班' : '轉班'}` },
    { value: false, label: '上到某一天' },
  ]);

  protected readonly askToday = computed(() => {
    const { today, startedToday, upcoming } = this.plan();
    return this.lastDay() === today && startedToday && upcoming.length > 0;
  });
  protected readonly dayHint = computed(() => {
    const { today, upcoming, startDay } = this.plan();
    if (this.noClass() && startDay) {
      return `${startDay === today ? '今天' : `${shortDate(startDay)} `}才開始上課，還沒上過。`;
    }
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
    this.plan().invoices.map((invoice) => {
      const ask = canWaive(invoice);
      const mode: Mode | null = ask ? (this.modes()[invoice.id] ?? null) : 'full';
      const text = this.waiveTexts()[invoice.id] ?? '';
      const typed = wholeOf(text);
      const min = Math.max(1, invoice.laterSessions);
      const error =
        mode !== 'waive' || text.trim() === ''
          ? null
          : typed === null || typed < 1
            ? '請填大於 0 的整數'
            : typed > invoice.maxWaive
              ? `最多 ${this.money(invoice.maxWaive)}`
              : typed < min
                ? `之後還有 ${invoice.laterSessions} 堂，每堂至少 1 元，最少 ${this.money(min)}`
                : null;
      // null＝全部照收；undefined＝還沒處理好（沒選、沒填、填錯）
      const waive: number | null | undefined =
        mode === 'full' ? null : mode === 'waive' && typed !== null && !error ? typed : undefined;
      return {
        invoice,
        ask,
        mode,
        text,
        error,
        waive,
        title: invoiceTitle(invoice),
        usage: usageText(invoice),
        paidText: invoice.netPaid > 0 ? `已繳 ${this.money(invoice.netPaid)}` : '還沒繳',
        refund: invoice.netPaid - invoice.othersAmount - (invoice.amount - (waive ?? 0)),
        // 少收了卻退不到錢：已繳的先抵同一張的別的項目（A 班少收、錢算到 B 班，#3477）
        paidToOthers:
          (waive ?? 0) > 0 &&
          invoice.othersAmount > 0 &&
          invoice.netPaid > 0 &&
          invoice.netPaid - invoice.othersAmount - (invoice.amount - (waive ?? 0)) <= 0
            ? Math.min(invoice.netPaid, invoice.othersAmount)
            : 0,
        hint:
          invoice.laterSessions > 0
            ? `最多 ${this.money(invoice.maxWaive)}；之後還有 ${invoice.laterSessions} 堂，少收會平均記到這幾堂`
            : `最多 ${this.money(invoice.maxWaive)}`,
      };
    }),
  );
  protected readonly unbilledRows = computed(() =>
    this.plan().unbilled.map((row) => {
      const key = unbilledKey(row);
      const text = this.unbilledTexts()[key] ?? '';
      const amount = wholeOf(text);
      return {
        row,
        key,
        text,
        amount,
        error: text.trim() !== '' && amount === null ? '請填 0 或正整數' : null,
        title: `${invoiceTitle(row)}（還沒開帳）`,
        usage: usageText(row),
      };
    }),
  );
  /** 照收／少收原因那一格：null＝不用問 */
  protected readonly keepNoteTitle = computed(() =>
    keepNoteLabel(
      this.rows().map((r) => ({ invoice: r.invoice, waive: r.waive ?? null })),
      this.unbilledRows().map((u) => ({ row: u.row, amount: u.amount })),
    ),
  );
  /** 每張都處理好、還沒開帳的都填了、要寫原因的寫了，才能送 */
  readonly ready = computed(
    () =>
      this.planned() ||
      (this.rows().every((r) => r.waive !== undefined) &&
        this.unbilledRows().every((u) => u.amount !== null) &&
        (this.keepNoteTitle() === null || this.keepNote().trim() !== '')),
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
      cancelled: this.isCancelled(meal.date),
    })),
  );
  protected readonly refundNext = computed(() =>
    this.mode() === 'withdraw' ? '這裡不會直接退錢，退班後到帳單記退費。' : '可以抵新班的學費。',
  );
  /** 還要收或可以退的總額，外框放在底部列；沒有帳單也沒有餐就不寫 */
  readonly totalText = computed(() => {
    if (this.planned()) return null;
    const { invoices, unbilled, meals, unbilledMeals } = this.plan();
    const nothing = [invoices, unbilled, meals].every((list) => list.length === 0);
    if (nothing && unbilledMeals.count === 0) return null;
    const waives = new Map(this.rows().map((r) => [r.invoice.id, r.waive ?? 0]));
    const { due, refund } = settle(
      this.plan(),
      (invoice) => waives.get(invoice.id) ?? 0,
      this.unbilledRows().reduce((n, u) => n + (u.amount ?? 0), 0),
      (date) => this.isCancelled(date),
    );
    const parts = [
      due > 0 ? `還要收 ${this.money(due)}` : '',
      refund > 0 ? `可以退 ${this.money(refund)}（${this.refundNext()}）` : '',
    ].filter(Boolean);
    return parts.length > 0 ? parts.join('，') : '沒有要再收或要退的錢';
  });
  /** 送給伺服器的那一包；`charge` 是畫面上看到的金額，不一樣伺服器會擋 */
  readonly payload = computed<WithdrawInput>(() => ({
    ...(this.noClass() ? { noClass: true as const } : { lastDay: this.lastDay() }),
    finishToday: this.askToday() && this.finishToday(),
    reason: this.reason().trim(),
    invoices: this.rows().map(({ invoice, waive }) => ({
      id: invoice.id,
      waive: waive ?? null,
      total: invoice.amount + invoice.othersAmount,
      netPaid: invoice.netPaid,
    })),
    unbilled: this.unbilledRows().map(({ row, amount }) => ({
      periodMonth: row.periodMonth,
      billingPeriodId: row.billingPeriodId,
      amount: amount ?? 0,
    })),
    keepNote: this.keepNoteTitle() === null ? null : this.keepNote().trim() || null,
    cancelMeals: this.mealRows()
      .filter((meal) => meal.cancelled)
      .map((meal) => meal.date),
  }));

  protected choose(id: string, mode: Mode): void {
    this.modes.update((prev) => ({ ...prev, [id]: mode }));
  }

  protected typeWaive(id: string, text: string): void {
    this.waiveTexts.update((prev) => ({ ...prev, [id]: text }));
  }

  protected typeUnbilled(key: string, text: string): void {
    this.unbilledTexts.update((prev) => ({ ...prev, [key]: text }));
  }

  protected toggleMeal(date: string): void {
    const cancelled = !this.isCancelled(date);
    this.mealPicks.update((prev) => ({ ...prev, [date]: cancelled }));
  }

  protected money(amount: number): string {
    return `${amount.toLocaleString('en-US')} 元`;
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
