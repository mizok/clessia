import { Component, computed, input, model, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { moneySplit } from '@clessia/refund-rules';
import { InputTextModule } from 'primeng/inputtext';
import { TextareaModule } from 'primeng/textarea';

import type { WithdrawalPlan, WithdrawalUnbilled, WithdrawInput } from '@core/enrollments.service';
import { shortDate } from '@shared/utils/schedule-effective.util';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { MealCancelListComponent } from './meal-cancel-list.component';
import {
  billedUsage,
  canWaive,
  invoiceTitle,
  KEEP_OPTION,
  keepNoteLabel,
  moneyLines,
  paidState,
  periodLabel,
  settle,
  unbilledUsage,
  WAIVE_OPTION,
  WAIVE_VERB,
} from './withdrawal-options';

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

  /** 這個視窗在辦什麼：退班或轉班 */
  protected readonly leave = computed(() => (this.mode() === 'withdraw' ? '退班' : '轉班'));
  /** 送出鈕的字：預定那天過了、來算帳的是「算完了」 */
  protected readonly submitName = computed(() =>
    this.plan().scheduled?.due ? '算完了' : this.leave(),
  );
  protected readonly startOptions = computed(() => [
    { value: true, label: `一堂都不上，現在${this.leave()}` },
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
      return `最後一天是 ${shortDate(this.lastDay())}，當天有課照上。帳單先不動，${shortDate(next)} 自動退班，再通知有財務管理權限的人來算帳。`;
    }
    const times = upcoming.join('、');
    if (this.askToday()) return `今天 ${times} 還有課：`;
    // 過去的日子當天整天都算（含當天）；選今天的照原本的字（#3578 第 6 點）
    if (times && this.lastDay() < today) {
      return `錢算到這天（含當天）。今天 ${times} 的課不上了，會上完再走就選今天。`;
    }
    if (times) return `今天 ${times} 的課會上完，明天起才算退班。`;
    return '他上到這一天（含當天）。這天以後如果有登記缺席，會自動拿掉。';
  });
  protected readonly reportText = computed(() => {
    const reports = this.plan().pendingReports;
    if (reports.length === 0) return null;
    const each = reports.map(({ amount, last5 }) =>
      [amount === null ? '沒寫金額' : this.money(amount), last5 && `末五碼 ${last5}`]
        .filter(Boolean)
        .join('，'),
    );
    return `家長回報已轉帳：${each.join('；')}。先到帳單對帳再辦${this.leave()}，金額才會對。`;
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
      const paid = paidState(invoice);
      const verb = WAIVE_VERB[paid];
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
        lines: [
          // 學費已經 0 元又看不出堂數的，不叫他去退費
          ...(invoice.amount <= 0 && invoice.usage.total === 0 && invoice.usage.used === 0
            ? []
            : billedUsage(invoice, ask, this.leave())),
          ...moneyLines(
            invoice,
            this.mealRows().some((meal) => meal.invoiceId === invoice.id),
            (n) => this.money(n),
          ),
          // 功能名稱用粗體
        ].map((line) => line.split(/(「退費」)/)),
        // 填完寫「少收 500 元、退 500 元」：拿整張（含別班、餐）比，還沒繳的先少收、超過的才退（#3578 第 1 點；
        // 同停課頁，算法在 packages/refund-rules，前後端共用）
        splitText: waive ? this.splitText(invoice, waive) : null,
        paid,
        verb,
        option: WAIVE_OPTION[paid],
        fullOption: `${KEEP_OPTION[paid]}，帳單不變`,
        // 第 3、5 點：上限分兩句，動詞跟選項；堂數制寫剩下的會一起收回；怎麼分到各堂不寫
        hint: [
          `這張的${invoice.type === 'session_pack' ? '堂數' : '學費'}最多可以${verb} ${this.money(invoice.maxWaive)}。`,
          invoice.type === 'session_pack'
            ? invoice.usage.total - invoice.usage.used > 0
              ? `剩下的 ${invoice.usage.total - invoice.usage.used} 堂會一起收回。`
              : ''
            : invoice.laterSessions > 0
              ? `${this.leave()}後還有 ${invoice.laterSessions} 堂沒上。`
              : '',
        ].join(''),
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
        name: invoiceTitle(row),
        usage: unbilledUsage(row),
      };
    }),
  );
  /** 整段都在停權的：寫一行，財務才不會以為漏了（#3580） */
  protected readonly pausedText = computed(() => {
    const { pausedPeriods, lastDay } = this.plan();
    if (pausedPeriods.length === 0) return null;
    // 只看到最後上課日為止，那個月還沒過完的要講；期別不知道哪天結束，一律講
    const nextDay = new Date(Date.parse(lastDay) + 86_400_000).toISOString().slice(0, 7);
    const partly = pausedPeriods.some((p) => (p.periodMonth ?? nextDay).slice(0, 7) === nextDay);
    return `${partly ? '到最後上課日，' : ''}${pausedPeriods.map(periodLabel).join('、')}他的課都因為停權沒有來，所以不用開帳單。`;
  });
  /** 照收／少收原因那一格：null＝不用問 */
  protected readonly keepNoteTitle = computed(() =>
    keepNoteLabel(
      this.rows().map((r) => ({ invoice: r.invoice, waive: r.waive })),
      this.unbilledRows().map((u) => ({ row: u.row, amount: u.amount })),
    ),
  );
  /** 有沒有要選的；都不用選就不叫他一張一張看 */
  protected readonly asks = computed(() => this.rows().some((r) => r.ask));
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
    this.mode() === 'withdraw' ? '錢不會自動退，要還給家長後到帳單記退費。' : '可以抵新班的學費。',
  );
  /** 每張都選好填好、還沒開帳的也填了，才出底部總額（#3578 第 2 點） */
  private readonly settled = computed(
    () =>
      this.rows().every((r) => r.waive !== undefined) &&
      this.unbilledRows().every((u) => u.amount !== null),
  );
  /**
   * 「退班」還不能按時，總額那個位置寫還差什麼；一次寫第一個，由上往下（#3578 第 7 點）。
   * 試算中、預定沒改日期由外框寫（它才知道）
   */
  readonly blocker = computed<string | null>(() => {
    if (this.reason().trim() === '') return `請先寫為什麼要${this.leave()}`;
    if (this.dayError()) return this.dayError();
    if (this.planned()) return null;
    for (const r of this.rows()) {
      if (r.waive !== undefined) continue;
      if (r.mode === null) return `請先選 ${r.title}要不要${WAIVE_OPTION[r.paid]}`;
      return r.error ? `${r.title}：${r.error}` : `請先填 ${r.title}要${r.verb}多少`;
    }
    for (const u of this.unbilledRows()) {
      if (u.amount !== null) continue;
      return u.error ? `${u.name}：${u.error}` : `請先填 ${u.name}要收多少`;
    }
    const note = this.keepNoteTitle();
    if (note !== null && this.keepNote().trim() === '') return `請先寫${note}`;
    return null;
  });
  /** 還要收或可以退的總額，外框放在底部列；沒有帳單也沒有餐就不寫 */
  readonly totalText = computed(() => {
    if (this.planned() || !this.settled()) return null;
    const { invoices, unbilled, meals, unbilledMeals } = this.plan();
    const nothing = [invoices, unbilled, meals].every((list) => list.length === 0);
    if (nothing && unbilledMeals.count === 0) return null;
    const waives = new Map(this.rows().map((r) => [r.invoice.id, r.waive ?? 0]));
    const { due, refund, mealsInRefund } = settle(
      this.plan(),
      (invoice) => waives.get(invoice.id) ?? 0,
      this.unbilledRows().reduce((n, u) => n + (u.amount ?? 0), 0),
      (date) => this.isCancelled(date),
    );
    // 「錢不會自動退…」只在這裡寫一次；可以退的那張有取消的餐才寫含它（第 8 點）
    const parts = [
      due > 0 ? `還要收 ${this.money(due)}` : '',
      refund > 0 ? `可以退 ${this.money(refund)}${mealsInRefund ? '（含取消的餐）' : ''}` : '',
    ].filter(Boolean);
    if (parts.length === 0) return '沒有要再收或要退的錢';
    return refund > 0 ? `${parts.join('，')}。${this.refundNext()}` : parts.join('，');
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

  private splitText(invoice: WithdrawalPlan['invoices'][number], waive: number): string {
    const { less, refund } = moneySplit(
      { total: invoice.amount + invoice.othersAmount, netPaid: invoice.netPaid },
      waive,
    );
    return [
      less > 0 ? `少收 ${this.money(less)}` : '',
      refund > 0 ? `退 ${this.money(refund)}` : '',
    ]
      .filter(Boolean)
      .join('、');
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
