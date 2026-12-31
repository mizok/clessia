import { filter } from 'rxjs';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import {
  Component,
  computed,
  inject,
  signal,
  viewChild,
  viewChildren,
  ElementRef,
  Injector,
  afterNextRender,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { format, parseISO } from 'date-fns';
import { ButtonModule } from 'primeng/button';
import { DatePickerModule } from 'primeng/datepicker';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { SelectModule } from 'primeng/select';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import {
  InvoicesService,
  PAYMENT_METHOD_LABELS,
  type ArrivalsPreviewInput,
  type Invoice,
  type PaymentMethod,
} from '@core/invoices.service';
import {
  hasPendingEnrollment,
  invoicePeriodLabel,
  isArrivalsStale,
  outstanding,
  paymentWriteFailedToast,
  paidBeforeIssueMessage,
} from '../payments.util';
import { PRINT_BLOCKED_TOAST } from '../print-doc';
import { UnpaidArrivalsPickerComponent } from '../unpaid-arrivals/unpaid-arrivals-picker.component';
import { ReceiptPrintComponent } from '../receipt-print/receipt-print.component';

/** 到期日升冪、沒有到期日的最後 —— 跟伺服器沖銷同一個順序（lib/record-payments-batch） */
const byDue = (a: Invoice, b: Invoice) =>
  (a.dueDate === null ? 1 : 0) - (b.dueDate === null ? 1 : 0) ||
  (a.dueDate ?? '').localeCompare(b.dueDate ?? '') ||
  a.id.localeCompare(b.id);

const n = (v: number) => v.toLocaleString('zh-TW');

/**
 * 同一位學生的幾張一次收（#2651 N-9）。勾哪幾張、金額預設勾選的尚欠合計；伺服器依到期日先後沖、
 * 每張各一筆收款與收據號（`POST /api/invoices/payments/batch`）。不能溢收：多出來的不知道掛哪張。
 * 收完換成結果畫面（同單張 #2621 C-46）：每張收了多少，〔列印收據〕一張一頁（合併收據不做）。
 * 關窗回 true＝有收到錢，呼叫端重抓。
 */
@Component({
  selector: 'app-batch-payment-dialog',
  // 確認框從這個對話框裡開；元件層提供，跟帳單頁的 DialogService 分開
  providers: [DialogService],
  imports: [
    FormsModule,
    ButtonModule,
    DatePickerModule,
    InputNumberModule,
    InputTextModule,
    SelectModule,
    DialogFrameComponent,
    ReceiptPrintComponent,
    UnpaidArrivalsPickerComponent,
  ],
  templateUrl: './batch-payment-dialog.component.html',
})
export class BatchPaymentDialogComponent {
  private readonly service = inject(InvoicesService);
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig);
  private readonly clock = inject(SystemClockService);
  private readonly dialogService = inject(DialogService);
  /** 收款日最晚今天（API 也擋） */
  protected readonly today = parseISO(this.clock.todayTaipei());
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  protected readonly rows = ([...this.config.data.invoices] as Invoice[])
    .sort(byDue)
    .map((inv) => ({
      invoice: inv,
      period: invoicePeriodLabel(inv),
      outstanding: outstanding(inv),
    }));
  protected readonly studentName = this.rows[0]?.invoice.studentName ?? '未知學生';
  protected readonly checked = signal(new Set(this.rows.map((r) => r.invoice.id)));
  protected readonly checkedTotal = computed(() =>
    this.rows
      .filter((r) => this.checked().has(r.invoice.id))
      .reduce((s, r) => s + r.outstanding, 0),
  );
  protected readonly saving = signal(false);
  protected readonly amountError = signal<string | null>(null);
  protected readonly result = signal<{
    amount: number;
    lines: string[];
    invoices: Invoice[];
  } | null>(null);
  private readonly receipts = viewChildren(ReceiptPrintComponent);

  protected readonly title = computed(() => {
    const done = this.result();
    return done
      ? `已收 ${n(done.amount)} 元`
      : `一次收 ${this.studentName} 的 ${this.config.data.invoices.length} 張帳單`;
  });
  protected readonly n = n;
  protected readonly methodOptions = (Object.keys(PAYMENT_METHOD_LABELS) as PaymentMethod[]).map(
    (value) => ({ value, label: PAYMENT_METHOD_LABELS[value] }),
  );
  protected readonly form = signal({
    amount: this.checkedTotal(),
    method: 'cash' as PaymentMethod,
    paidAt: parseISO(this.clock.todayTaipei()),
    note: '',
  });

  protected readonly arrivals = viewChild(UnpaidArrivalsPickerComponent);
  /** 錢可能沖不到後面幾張，那幾班就不會轉正式：金額也要帶 */
  protected readonly arrivalsRequest = computed<ArrivalsPreviewInput | null>(() => {
    const picked = this.rows.filter((r) => this.checked().has(r.invoice.id));
    const amount = Math.round(this.form().amount ?? 0);
    if (amount <= 0 || !picked.some((r) => hasPendingEnrollment(r.invoice))) return null;
    return {
      kind: 'payment',
      invoiceIds: picked.map((r) => r.invoice.id),
      amount,
      paidAt: format(this.form().paidAt, 'yyyy-MM-dd'),
    };
  });

  protected update<K extends keyof ReturnType<typeof this.form>>(
    field: K,
    value: ReturnType<typeof this.form>[K],
  ): void {
    this.form.update((f) => ({ ...f, [field]: value }));
    if (field === 'amount') this.amountError.set(null);
  }

  /** 勾選變了，金額跟著換成勾選的合計 —— 行政改過的數字也換掉：勾選範圍變了，舊數字沒有意義 */
  protected toggle(id: string): void {
    this.checked.update((set) => {
      const next = new Set(set);
      if (!next.delete(id)) next.add(id);
      return next;
    });
    this.update('amount', this.checkedTotal());
  }

  protected save(): void {
    const form = this.form();
    const amount = Math.round(form.amount ?? 0);
    const max = this.checkedTotal();
    if (amount <= 0) {
      this.amountError.set('請輸入這次實際收到的金額');
      return;
    }
    if (amount > max) {
      this.amountError.set(`這幾張一共尚欠 ${n(max)} 元，最多收 ${n(max)} 元`);
      return;
    }
    const picked = this.rows.filter((r) => this.checked().has(r.invoice.id));
    const paidAt = format(form.paidAt, 'yyyy-MM-dd');
    this.confirmPaidAt(
      paidAt,
      picked.map((r) => r.invoice.issuedAt),
      () => this.send(picked, amount, paidAt),
    );
  }

  private send(picked: typeof this.rows, amount: number, paidAt: string): void {
    const form = this.form();
    this.saving.set(true);
    this.service
      .recordPaymentsBatch({
        invoiceIds: picked.map((r) => r.invoice.id),
        amount,
        method: form.method,
        paidAt,
        note: form.note.trim() || undefined,
        arrivals: this.arrivals()?.value(),
      })
      .subscribe({
        next: (res) => {
          const byId = new Map(res.data.map((inv) => [inv.id, inv]));
          const lines = res.allocations.map((a) => {
            const row = picked.find((r) => r.invoice.id === a.invoiceId)!;
            const after = byId.get(a.invoiceId);
            const left = after ? outstanding(after) : 0;
            return `${row.period} 收 ${n(a.amount)} 元 · ${left > 0 ? `尚欠 ${n(left)} 元` : '繳清'}`;
          });
          const invoices = res.allocations
            .map((a) => byId.get(a.invoiceId))
            .filter((inv): inv is Invoice => inv !== undefined);
          this.focusClose();
          this.result.set({ amount, lines, invoices });
          this.saving.set(false);
        },
        error: (err) => {
          if (isArrivalsStale(err)) this.arrivals()?.reload(true);
          else this.messageService.add(paymentWriteFailedToast(err));
          this.saving.set(false);
        },
      });
  }

  /** 收款日早於開立日先問一次（#3368）；不早就直接送 */
  private confirmPaidAt(paidAt: string, issuedAts: readonly string[], send: () => void): void {
    const message = paidBeforeIssueMessage(paidAt, issuedAts);
    if (!message) {
      send();
      return;
    }
    const data: ConfirmDialogData = { message, acceptLabel: '記錄收款', rejectLabel: '回去改' };
    this.dialogService
      .open(ConfirmDialogComponent, {
        header: '收款日早於開立日',
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        data,
      })
      ?.onClose.pipe(filter((ok) => ok === true))
      .subscribe(send);
  }

  /** 成功畫面換掉了送出鈕，焦點會掉到 body、Esc 收不到（#3220）：放到關閉鈕上 */
  private focusClose(): void {
    afterNextRender(
      () =>
        this.host.nativeElement.querySelector<HTMLElement>('.dialog-header-inline__close')?.focus(),
      { injector: this.injector },
    );
  }

  protected cancel(): void {
    this.ref.close(this.result() !== null);
  }

  /** 每張一個視窗 —— 同一個點擊裡開（晚一個 tick 會被擋）；被擋一次就停 */
  protected printReceipts(): void {
    for (const r of this.receipts()) {
      if (!r.print()) {
        this.messageService.add(PRINT_BLOCKED_TOAST);
        return;
      }
    }
  }
}
