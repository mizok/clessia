import { Component, computed, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { TextareaModule } from 'primeng/textarea';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { AuthService } from '@core/auth.service';
import type { TodayMealChoice } from '@core/enrollments.service';
import {
  invoiceItemLabel,
  InvoicesService,
  type ArrivalsPreviewInput,
  type Invoice,
  type VoidPendingChoice,
  type VoidPreview,
  type VoidResult,
} from '@core/invoices.service';
import { SystemClockService } from '@core/system-clock.service';
import {
  removalMealNotes,
  todayMealQuestion,
  withdrawInstead,
} from '../../courses/class-detail/removal-message.util';
import { isArrivalsStale } from '../payments.util';
import { UnpaidArrivalsPickerComponent } from '../unpaid-arrivals/unpaid-arrivals-picker.component';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';

/** 關窗時帶回詳情：API 結果＋選了哪一個；`withdraw`＝什麼都沒作廢，要接著開這筆的退班視窗（#3488） */
export type VoidDialogResult =
  | (VoidResult & { readonly choice: VoidPendingChoice['kind'] | null })
  | { readonly withdraw: NonNullable<VoidPreview['withdrawFirst']> };

/**
 * 作廢確認（#898）：疊在帳單詳情上的確認對話框。淨額歸零才能作廢（後端另有一層），
 * 沒歸零就把原因與下一步（先記退款）寫出來並讓確認鈕停用。
 *
 * 帳單上有還在待繳費的報名時，同一步決定怎麼辦（#3296）：重開一張，或他不報了 ——
 * 沒有帳單就收不到錢、報名永遠轉不了正式，所以沒有「晚點再處理」。
 */
@Component({
  selector: 'app-void-invoice-dialog',
  standalone: true,
  imports: [
    DialogFrameComponent,
    ButtonModule,
    InputNumberModule,
    InputTextModule,
    TextareaModule,
    FormsModule,
    UnpaidArrivalsPickerComponent,
  ],
  template: `
    <app-dialog-frame title="作廢這張帳單？" (closed)="cancel()">
      <div class="flex flex-col gap-3">
        <p class="m-0 text-base text-zinc-700">作廢後不能修改、不能收款，不可撤銷。</p>
        @if (previewFailed()) {
          <p class="m-0 text-sm text-error-700" role="alert">
            讀不到這張帳單的報名，先不能作廢。
            <button
              type="button"
              class="min-h-11 cursor-pointer border-0 bg-transparent px-1 font-semibold text-error-700 underline"
              (click)="loadPreview()"
            >
              再試一次
            </button>
          </p>
        }
        @if (blocked(); as why) {
          <p class="m-0 text-sm text-error-700" data-testid="void-blocked">{{ why }}</p>
        } @else if (pending().length > 0) {
          <div class="min-w-0" data-testid="void-pending">
            <p class="m-0 mb-1 text-md font-semibold text-zinc-700" id="void-choice-label">
              {{ pendingTitle() }}
            </p>
            <div class="flex flex-col gap-2" role="radiogroup" aria-labelledby="void-choice-label">
              <label [class]="optionClass">
                <input
                  type="radio"
                  name="void-choice"
                  class="m-0 mt-1 accent-zinc-900"
                  value="reopen"
                  [checked]="choice() === 'reopen'"
                  (change)="choice.set('reopen')"
                />
                <span class="min-w-0">
                  <span class="block font-semibold text-zinc-900">開錯了，重開一張</span>
                  <span class="block text-sm text-zinc-600">內容照原本的，金額可以改</span>
                </span>
              </label>
              <label [class]="optionClass">
                <input
                  type="radio"
                  name="void-choice"
                  class="m-0 mt-1 accent-zinc-900"
                  value="remove"
                  [disabled]="removeBlocked() !== null"
                  [checked]="choice() === 'remove'"
                  (change)="choice.set('remove')"
                />
                <span class="min-w-0">
                  <span class="block font-semibold text-zinc-900">他不報了</span>
                  <span class="block text-sm text-zinc-600" data-testid="void-remove-hint">{{
                    removeBlocked() ?? removeHint()
                  }}</span>
                </span>
              </label>
            </div>
          </div>
          @if (choice() === 'remove' && !withdrawing() && waivedNote(); as note) {
            <p class="m-0 text-sm text-zinc-700" data-testid="void-waived">{{ note }}</p>
          }
          @if (choice() === 'remove' && !withdrawing() && mealQuestion(); as question) {
            <div class="min-w-0" data-testid="void-today-meal">
              <p class="m-0 mb-1 text-md font-semibold text-zinc-700" id="void-today-meal-label">
                {{ question }}
              </p>
              <div
                class="flex flex-wrap gap-2"
                role="radiogroup"
                aria-labelledby="void-today-meal-label"
              >
                @for (opt of todayMealOptions; track opt.value) {
                  <label [class]="optionClass">
                    <input
                      type="radio"
                      name="void-today-meal"
                      class="m-0 mt-1 accent-zinc-900"
                      [value]="opt.value"
                      [checked]="todayMeal() === opt.value"
                      (change)="todayMeal.set(opt.value)"
                    />
                    <span class="font-semibold text-zinc-900">{{ opt.label }}</span>
                  </label>
                }
              </div>
            </div>
          }
          @if (choice() === 'reopen') {
            <div class="flex flex-col gap-2" data-testid="reopen-items">
              @for (item of items; track item.id) {
                <div class="grid grid-cols-[minmax(0,1fr)_9rem] items-center gap-2">
                  <span class="min-w-0 text-base break-words text-zinc-900">{{ item.label }}</span>
                  <p-inputnumber
                    styleClass="w-full min-w-0"
                    inputStyleClass="w-full min-w-0 text-right"
                    mode="currency"
                    currency="TWD"
                    locale="zh-TW"
                    [maxFractionDigits]="0"
                    [min]="item.min"
                    [ngModel]="amounts()[item.id]"
                    (ngModelChange)="setAmount(item.id, $event)"
                    [ariaLabel]="item.label + '的金額'"
                  />
                  @if (deductedOf(item.id); as count) {
                    <p class="col-span-2 m-0 text-sm text-zinc-700" data-testid="reopen-suspended">
                      開帳時已扣停權 {{ count }} 堂；金額改高就當作沒扣。
                    </p>
                  }
                </div>
              }
              @for (item of fixedItems; track item.id) {
                <div
                  class="grid grid-cols-[minmax(0,1fr)_9rem] items-center gap-2"
                  data-testid="reopen-fixed"
                >
                  <span class="min-w-0 text-base break-words text-zinc-900"
                    >{{ item.label }}
                    <span class="block text-sm text-zinc-600">照抄到新帳單，不能改</span></span
                  >
                  <span class="text-right text-base text-zinc-900">{{ item.amountText }}</span>
                </div>
              }
              <p
                class="m-0 text-sm"
                [class]="newTotal() < 0 ? 'text-error-700' : 'text-zinc-700'"
                data-testid="reopen-total"
                aria-live="polite"
              >
                {{ totalNote() }}
              </p>
              <label class="mt-1 text-sm font-medium text-zinc-900" for="reopen-due"
                >繳費期限</label
              >
              <input
                id="reopen-due"
                type="date"
                pInputText
                class="w-full"
                aria-describedby="reopen-due-note"
                [min]="today()"
                [ngModel]="dueDate()"
                (ngModelChange)="dueDate.set($event ?? '')"
              />
              <p
                id="reopen-due-note"
                class="m-0 text-sm"
                [class]="dueProblem() ? 'text-error-700' : 'text-zinc-700'"
                data-testid="reopen-due-note"
                aria-live="polite"
              >
                {{ dueProblem() ?? dueNote() }}
              </p>
              <app-unpaid-arrivals-picker [request]="arrivalsRequest()" />
            </div>
          }
        } @else {
          @if (waivedNote(); as note) {
            <p class="m-0 text-sm text-zinc-700" data-testid="void-waived">{{ note }}</p>
          }
          @for (line of reissueNotes(); track line) {
            <p class="m-0 text-sm text-zinc-700" data-testid="void-reissue">{{ line }}</p>
          }
          @if (mealItemCount() > 0) {
            <p class="m-0 text-sm text-zinc-700">
              這張帳單的餐費會回到未結算，下次帳務作業會重新計入。
            </p>
          }
        }
        @if (!withdrawing()) {
          <label class="text-sm font-medium text-zinc-900" for="invoice-void-reason"
            >作廢原因（必填）</label
          >
          <textarea
            id="invoice-void-reason"
            class="w-full"
            pTextarea
            rows="2"
            maxlength="500"
            placeholder="例如：開錯月份、重複開帳"
            [ngModel]="reason()"
            (ngModelChange)="reason.set($event)"
          ></textarea>
        }
        @if (error()) {
          <p class="m-0 text-sm text-error-700" role="alert">{{ error() }}</p>
        }
      </div>
      <ng-container dialogFoot>
        <p-button label="取消" [text]="true" severity="secondary" (onClick)="cancel()" />
        <p-button
          [label]="confirmLabel()"
          [severity]="withdrawing() ? 'primary' : 'danger'"
          data-testid="void-confirm"
          [loading]="voiding()"
          [disabled]="!canConfirm()"
          (onClick)="confirm()"
        />
      </ng-container>
    </app-dialog-frame>
  `,
})
export class VoidInvoiceDialogComponent {
  private readonly service = inject(InvoicesService);
  private readonly auth = inject(AuthService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly invoice = inject(DynamicDialogConfig).data.invoice as Invoice;

  protected readonly optionClass =
    'flex min-h-11 cursor-pointer items-start gap-2 rounded-md border border-solid border-zinc-300 bg-white px-3 py-2 has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset has-disabled:cursor-not-allowed has-disabled:bg-zinc-50';

  protected readonly reason = signal('');
  protected readonly voiding = signal(false);
  protected readonly error = signal<string | null>(null);
  private readonly preview = signal<VoidPreview | null>(null);
  protected readonly previewFailed = signal(false);
  protected readonly choice = signal<VoidPendingChoice['kind']>('reopen');
  // 少收、補收寫的明細照抄到新帳單、不給改（#3434，擁有者 12-27：不重算）
  protected readonly fixedItems = this.invoice.items
    .filter((item) => item.waiverRole)
    .map((item) => ({
      id: item.id,
      amount: item.amount,
      label: item.note ?? '少收',
      amountText: `${item.amount.toLocaleString('en-US')} 元`,
    }));
  protected readonly items = this.invoice.items
    .filter((item) => !item.waiverRole)
    .map((item) => ({
      id: item.id,
      amount: item.amount,
      label: [item.className, invoiceItemLabel(item)].filter(Boolean).join(' '),
      // 折扣、補收可正可負，其他明細不收負數
      min: item.type === 'adjustment' ? undefined : 0,
    }));
  protected readonly amounts = signal<Readonly<Record<string, number | null>>>(
    Object.fromEntries(this.items.map((item) => [item.id, item.amount])),
  );

  /** 沿用原本的，逾期就還是逾期（擁有者 12-25）；要延由行政在這裡改 */
  private readonly oldDueDate = this.invoice.dueDate ?? '';
  protected readonly today = inject(SystemClockService).todayTaipei;
  protected readonly dueDate = signal(this.oldDueDate);
  protected readonly dueProblem = computed(() => {
    const due = this.dueDate();
    if (due === this.oldDueDate) return null;
    if (!due) return '請填繳費期限';
    return due < this.today() ? '繳費期限不能改成今天以前' : null;
  });
  protected readonly dueNote = computed(() => {
    if (this.dueDate() !== this.oldDueDate) return '';
    if (!this.oldDueDate) return '原本沒有期限，要設再填';
    return this.oldDueDate < this.today()
      ? '原本的期限已經過了，不改的話新帳單一開出來就是逾期'
      : '照原本的期限';
  });

  protected readonly pending = computed(() => this.preview()?.pending ?? []);
  protected readonly pendingTitle = computed(
    () =>
      `${this.pending()
        .map((e) => e.className)
        .join('、')}還沒繳費，作廢後要怎麼處理？`,
  );
  private readonly withdrawFirst = computed(() => this.preview()?.withdrawFirst ?? null);
  /** 選了他不報了、但他上過課或收過錢：這裡不作廢，接著開退班視窗（#3488） */
  protected readonly withdrawing = computed(
    () => this.choice() === 'remove' && this.withdrawFirst() !== null,
  );
  /** 改辦退班只要財務管理（能作廢的人都有），移除才要學生管理 */
  protected readonly removeBlocked = computed(() =>
    this.withdrawFirst()
      ? null
      : (this.preview()?.removalBlocked ??
        (this.auth.hasPermission('manage_students') ? null : '需要「學生管理」權限')),
  );
  /** 選「他不報了」後這張還剩多少；null＝整張作廢。小於 0（折扣比剩的多）伺服器會擋 */
  private readonly rest = computed(() => {
    const preview = this.preview();
    return (
      (this.todayMeal() === 'cancel' ? preview?.remainingIfTodayCancelled : preview?.remaining) ??
      null
    );
  });
  protected readonly removeHint = computed(() => {
    const first = this.withdrawFirst();
    if (first) {
      const several = this.pending().length > 1;
      return [
        several ? `${first.className}：` : '',
        withdrawInstead(first.reason),
        '這張帳單不會作廢。',
        several ? '辦完再回來處理其他班。' : '',
      ].join('');
    }
    const preview = this.preview();
    const rest = this.rest();
    if (rest !== null && rest < 0) {
      return '拿掉這班和取消的餐後帳單會變成負數，請先到帳單改人工調整的金額';
    }
    return [
      '報名會移除，不會留在名單上。',
      rest === null ? '' : `這張帳單只拿掉這班，還剩 ${rest.toLocaleString('en-US')} 元照收。`,
      preview?.lastClassWithCard
        ? '這是最後一個在讀的班，移除後到班卡刷不進去；之後報了別班，同一張卡就能用。'
        : '',
      ...removalMealNotes(preview?.meals ?? []),
    ].join('');
  });
  /** 今天的餐要不要取消（#3494）：不給預設，沒選不能送 */
  protected readonly todayMeal = signal<TodayMealChoice | null>(null);
  protected readonly mealQuestion = computed(() => todayMealQuestion(this.preview()?.meals ?? []));
  protected readonly todayMealOptions = [
    { value: 'cancel', label: '取消這餐' },
    { value: 'keep', label: '照送照收' },
  ] as const;
  protected readonly newTotal = computed(
    () =>
      Object.values(this.amounts()).reduce<number>((sum, amount) => sum + (amount ?? 0), 0) +
      this.fixedItems.reduce((sum, item) => sum + item.amount, 0),
  );
  protected readonly totalNote = computed(() => {
    const total = this.newTotal();
    if (total < 0) return '合計不能小於 0';
    if (total === 0) return '新帳單 0 元，不用收款，報名會直接變正式。';
    return `新帳單合計 ${total.toLocaleString('en-US')} 元`;
  });
  private readonly arrivals = viewChild(UnpaidArrivalsPickerComponent);
  private readonly changedAmounts = computed(() => {
    const amounts = this.amounts();
    return this.items
      .filter((item) => amounts[item.id] !== item.amount)
      .map((item) => ({ itemId: item.id, amount: amounts[item.id] ?? 0 }));
  });
  /** 重開成 0 元才會直接轉正式（#3490） */
  protected readonly arrivalsRequest = computed<ArrivalsPreviewInput | null>(() =>
    this.choice() === 'reopen' && this.pending().length > 0 && this.newTotal() === 0
      ? { kind: 'reopen', invoiceId: this.invoice.id, amounts: this.changedAmounts() }
      : null,
  );
  /** 作廢不重開：少收一起取消（#3434）。#3455 在這句後面接停權堂數 */
  protected readonly waivedNote = computed(() => {
    const waived = this.preview()?.waived ?? 0;
    return waived > 0
      ? `之前少收的 ${waived.toLocaleString('en-US')} 元也會取消，重開帳單後要再填。`
      : null;
  });

  /** 沒重開的話之後怎麼收（#3434 反方席條件）：整批開帳才認得月份；已退班的不會再開 */
  protected readonly reissueNotes = computed(() => {
    const lines = this.invoice.items
      .filter((item) => item.type === 'tuition')
      .map((item) => {
        if (item.enrollmentStatus === 'withdrawal') {
          return `${item.className ?? '這班'}已經退班，作廢後不會再開。`;
        }
        if (item.periodMonth) {
          const m = Number(item.periodMonth.slice(5, 7));
          return `${m} 月學費要到「開帳」選 ${m} 月重開，不要手動開。`;
        }
        if (item.billingPeriodName) {
          return `${item.billingPeriodName}的學費要到「開帳」選${item.billingPeriodName}重開，不要手動開。`;
        }
        return null;
      })
      .filter((line): line is string => line !== null);
    return [...new Set(lines)];
  });

  protected readonly mealItemCount = computed(
    () => this.invoice.items.filter((item) => item.type === 'meal').length,
  );
  /** 淨額不是 0 就不能作廢：給下一步，不只說不行 */
  protected readonly blocked = computed(() => {
    const net = this.invoice.netPaid;
    if (net > 0) {
      // 要退班的不用先退款：退班視窗會一起算（#3488）
      const reading = this.invoice.items.some((item) =>
        ['active', 'suspended', 'pending_payment'].includes(item.enrollmentStatus ?? ''),
      );
      return `已收淨額 ${net.toLocaleString('en-US')} 元 —— 先記一筆退款把淨額歸零，才能作廢。${reading ? '他不報了的話請改辦退班，不用先退款。' : ''}`;
    }
    if (net < 0) {
      return `退款比收款多 ${(-net).toLocaleString('en-US')} 元 —— 淨額要歸零才能作廢。`;
    }
    // 待繳費的堂數跟著重開或移除；其他的作廢了會留下沒收錢的堂數（後端 409 當第二道）
    if (
      this.preview() &&
      this.pending().length === 0 &&
      this.invoice.items.some((item) => item.type === 'session_pack')
    ) {
      return '這張帳單連到堂數包，先處理堂數包才能作廢';
    }
    return null;
  });
  protected readonly canConfirm = computed(() => {
    if (this.withdrawing()) return !this.blocked();
    if (!this.preview() || this.blocked() || this.reason().trim() === '') return false;
    if (this.pending().length === 0) return true;
    if (this.choice() === 'remove') {
      return (
        this.removeBlocked() === null &&
        (this.rest() ?? 0) >= 0 &&
        (!this.mealQuestion() || this.todayMeal() !== null)
      );
    }
    return (
      this.newTotal() >= 0 &&
      Object.values(this.amounts()).every((amount) => amount !== null) &&
      this.dueProblem() === null &&
      this.arrivals()?.ready() === true
    );
  });
  protected readonly confirmLabel = computed(() => {
    if (this.pending().length === 0) return '確認作廢';
    if (this.withdrawing()) return '改辦退班';
    return this.choice() === 'reopen' ? '作廢並重開' : '移除報名';
  });

  constructor() {
    this.loadPreview();
  }

  protected loadPreview(): void {
    this.previewFailed.set(false);
    this.service.voidPreview(this.invoice.id).subscribe({
      next: (res) => this.preview.set(res.data),
      error: () => this.previewFailed.set(true),
    });
  }

  protected deductedOf(itemId: string): number {
    return this.preview()?.suspendedDeducted.find((d) => d.itemId === itemId)?.count ?? 0;
  }

  protected setAmount(id: string, amount: number | null): void {
    this.amounts.update((prev) => ({ ...prev, [id]: amount }));
  }

  protected cancel(): void {
    this.ref.close();
  }

  protected confirm(): void {
    if (!this.canConfirm() || this.voiding()) return;
    const withdraw = this.withdrawFirst();
    if (this.withdrawing() && withdraw) {
      this.ref.close({ withdraw } satisfies VoidDialogResult);
      return;
    }
    this.voiding.set(true);
    this.error.set(null);
    const choice = this.pendingChoice();
    this.service.voidInvoice(this.invoice.id, this.reason().trim(), choice).subscribe({
      next: (res) =>
        this.ref.close({ ...res, choice: choice?.kind ?? null } satisfies VoidDialogResult),
      // 409 的訊息是後端寫好的完整句子（淨額、堂數包、已作廢），原樣顯示
      error: (err) => {
        if (isArrivalsStale(err)) this.arrivals()?.reload(true);
        else this.error.set(err.error?.error || '作廢失敗，請稍後再試');
        this.voiding.set(false);
      },
    });
  }

  private pendingChoice(): VoidPendingChoice | undefined {
    if (this.pending().length === 0) return undefined;
    if (this.choice() === 'remove') {
      const todayMeal = this.mealQuestion() && this.todayMeal();
      return { kind: 'remove', ...(todayMeal ? { todayMeal } : {}) };
    }
    const arrivals = this.arrivals()?.value();
    return {
      kind: 'reopen',
      amounts: this.changedAmounts(),
      ...(arrivals ? { arrivals } : {}),
      ...(this.dueDate() !== this.oldDueDate ? { dueDate: this.dueDate() } : {}),
    };
  }
}
