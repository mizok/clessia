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
  type Invoice,
  type PaymentKind,
  type PaymentMethod,
  type RecordPaymentResult,
  type RefundDisposition,
} from '@core/invoices.service';

import {
  invoicePeriodLabel,
  outstanding,
  paymentWriteFailedToast,
  pendingClassesNote,
  paidBeforeIssueMessage,
} from '../payments.util';
import { PRINT_BLOCKED_TOAST } from '../print-doc';
import { ReceiptPrintComponent } from '../receipt-print/receipt-print.component';
import { ParentReportBlockComponent } from '../parent-report-block/parent-report-block.component';

/**
 * 這次收款的連帶結果（#1778，有才寫）：第一筆收款就把待付款的報名轉正式、
 * 繳清時完成家長的報名申請（伺服器同一個交易做的）
 */
export function paymentFollowUps(
  res: Pick<RecordPaymentResult, 'activatedEnrollments' | 'completedRequests'>,
): string[] {
  const parts: string[] = [];
  const activated = res.activatedEnrollments ?? [];
  if (activated.length > 0) {
    // 行政的話（#2735 J1）：「轉正式」是系統語
    parts.push(
      `${activated.map((e) => `${e.studentName}（${e.className}）`).join('、')}可以開始上課了`,
    );
  }
  if ((res.completedRequests ?? []).length > 0) parts.push('家長的報名申請處理完了');
  return parts;
}

/** 記退費後的 toast 內文：金額，加上連帶結果 */
export function paymentToastDetail(
  amount: number,
  refund: boolean,
  res: Pick<RecordPaymentResult, 'activatedEnrollments' | 'completedRequests'>,
): string {
  return [
    `${refund ? '退費' : '收款'} ${amount.toLocaleString('zh-TW')} 元`,
    ...paymentFollowUps(res),
  ].join(' · ');
}

/**
 * 記一筆收款或退費。
 *
 * **收款與退費共用這一個元件**：送的是同一支端點、同一組欄位，差別只有 `kind`
 * 與「退費必須寫原因」。拆成兩個元件會是同一份程式碼複製兩次。
 *
 * 部分收款是常態（billing-rules）—— 金額小於應繳**不需要任何額外確認**，
 * 帳單狀態自己會變成「部分繳」。新生定金就是這條路徑，備註寫「定金」。
 *
 * **收款成功後換成結果畫面**（#2621 C-46）：「已收 N 元」＋〔列印收據〕〔完成〕——收完最常見的
 * 下一步就是印收據，原本要關掉、再開帳單詳情、再開 ⋯。退費照舊 toast 後關掉。
 * 結果畫面怎麼關（完成、×、Esc）都回傳更新後的帳單：錢已經記了，呼叫端要重抓。
 */
@Component({
  selector: 'app-payment-form-dialog',
  // 確認框從這個對話框裡開；元件層提供，跟帳單頁的 DialogService 分開
  providers: [DialogService],
  standalone: true,
  imports: [
    FormsModule,
    ButtonModule,
    DatePickerModule,
    InputNumberModule,
    InputTextModule,
    SelectModule,
    DialogFrameComponent,
    ReceiptPrintComponent,
    ParentReportBlockComponent,
  ],
  templateUrl: './payment-form-dialog.component.html',
})
export class PaymentFormDialogComponent {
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

  protected readonly invoice = signal<Invoice>(this.config.data.invoice);
  protected readonly kind = signal<PaymentKind>(this.config.data.kind ?? 'payment');
  protected readonly isRefund = computed(() => this.kind() === 'refund');
  protected readonly saving = signal(false);
  /** 收款成功後的結果畫面；null＝還在填表 */
  protected readonly result = signal<{ invoice: Invoice; amount: number; notes: string[] } | null>(
    null,
  );
  private readonly receiptPrint = viewChild(ReceiptPrintComponent);

  protected readonly outstandingAmount = computed(() => outstanding(this.invoice()));
  /** 收的是哪一期（#2316）；帳單在開窗後不會換 */
  private readonly period = invoicePeriodLabel(this.config.data.invoice);
  protected readonly title = computed(() => {
    const done = this.result();
    if (done) return `已收 ${done.amount.toLocaleString('zh-TW')} 元`;
    return (this.isRefund() ? '記錄退費' : '記錄收款') + (this.period ? ` · ${this.period}` : '');
  });
  /** 學生 · 應繳／已收／尚欠 · 到期（#2316：到期日放在金額旁） */
  protected readonly context = computed(() => {
    const inv = this.invoice();
    const n = (v: number) => v.toLocaleString('zh-TW');
    return [
      inv.studentName ?? '未知學生',
      `應繳 ${n(inv.total)} 元`,
      `已收 ${n(inv.netPaid)} 元`,
      ...(this.outstandingAmount() > 0 ? [`尚欠 ${n(this.outstandingAmount())} 元`] : []),
      `到期 ${inv.dueDate ?? '未設定'}`,
    ].join(' · ');
  });

  /** 收這筆會一起變正式的班（兩班以上才寫）；退費不倒轉，不寫 */
  protected readonly pendingNote = computed(() =>
    this.isRefund() ? null : pendingClassesNote(this.invoice()),
  );

  // ── 退費之後這張帳單怎麼辦（#3297 R22，擁有者 12-25）──────────────
  /** 預設「不收了」；退完仍繳清（只退多繳的部分）不問 */
  protected readonly disposition = signal<RefundDisposition>('waive');
  /** 選項框：跟作廢視窗「待繳費的報名怎麼辦」同一個樣子 */
  protected readonly optionClass =
    'flex min-h-11 cursor-pointer items-start gap-2 rounded-md border border-solid border-zinc-300 bg-white px-3 py-2 has-checked:border-zinc-900 has-checked:ring-1 has-checked:ring-zinc-900 has-checked:ring-inset';
  private readonly refundAmount = computed(() => Math.round(this.form().amount ?? 0));
  protected readonly askDisposition = computed(() => {
    const inv = this.invoice();
    const amount = this.refundAmount();
    return this.isRefund() && amount > 0 && inv.netPaid - amount < inv.total;
  });
  /** 「不收了」會少收多少：退的錢扣掉多繳的那一段（跟後端 waiveAmount 同一條） */
  protected readonly waiveAmount = computed(() => {
    const inv = this.invoice();
    const amount = this.refundAmount();
    return Math.max(0, Math.min(amount, inv.total - (inv.netPaid - amount)));
  });
  /** 帳單上的班（不含 R22 補的那列）；兩班以上「不收了」要選退的是哪一班的錢 */
  protected readonly refundClasses = computed(() => {
    const seen = new Map<string, string>();
    for (const item of this.invoice().items) {
      if (item.enrollmentId && !item.refundPaymentId && !seen.has(item.enrollmentId)) {
        seen.set(item.enrollmentId, item.className ?? '這一班');
      }
    }
    return [...seen].map(([value, label]) => ({ value, label }));
  });
  protected readonly refundEnrollment = signal<string | null>(null);
  protected readonly needsClass = computed(
    () =>
      this.askDisposition() && this.disposition() === 'waive' && this.refundClasses().length > 1,
  );
  /** 退的那班是堂數包：「不收了」一起扣堂，可以自己填，不填照金額換算 */
  protected readonly packRefund = computed(() => {
    if (!this.askDisposition() || this.disposition() !== 'waive') return false;
    const id = this.needsClass() ? this.refundEnrollment() : this.refundClasses()[0]?.value;
    return this.invoice().items.some((i) => i.enrollmentId === id && i.type === 'session_pack');
  });
  protected readonly releasedSessions = signal<number | null>(null);
  /** 全額退、帳單上還有正式學生的班：提醒要不要一起退班，不強制 */
  protected readonly withdrawHint = computed(() => {
    const inv = this.invoice();
    const amount = this.refundAmount();
    return (
      this.isRefund() &&
      amount > 0 &&
      amount >= inv.netPaid &&
      inv.items.some((i) => i.enrollmentStatus === 'active')
    );
  });

  protected readonly methodOptions = (Object.keys(PAYMENT_METHOD_LABELS) as PaymentMethod[]).map(
    (value) => ({ value, label: PAYMENT_METHOD_LABELS[value] }),
  );

  private readonly initialForm = {
    // 退費預設不填金額 —— 退多少是行政判斷，預設一個數字會被順手按下去
    amount:
      this.config.data.kind === 'refund' ? 0 : Math.max(0, outstanding(this.config.data.invoice)),
    method: 'cash' as PaymentMethod,
    // 台北今天（瀏覽器本地日在台北凌晨、機器在別的時區時會記成昨天）
    paidAt: parseISO(this.clock.todayTaipei()),
    note: '',
  };
  protected readonly form = signal(this.initialForm);

  /** R5-7：家長回報已轉帳、等確認的那一筆（退費不畫） */
  protected readonly report = signal(
    this.config.data.kind === 'refund' ? null : (this.invoice().parentReport ?? null),
  );
  /** 帶入了：送出時一起帶 paymentReportId，收款成功同一個交易把回報標成已確認 */
  protected readonly reportApplied = signal(false);

  /** 帶入：金額（家長沒填就不動）、轉帳、備註寫末五碼 */
  protected applyReport(): void {
    const r = this.report();
    if (!r) return;
    this.form.update((f) => ({
      ...f,
      amount: r.amount ?? f.amount,
      method: 'transfer',
      note: r.last5 ? `末五碼 ${r.last5}` : f.note,
    }));
    this.reportApplied.set(true);
  }

  protected unapplyReport(): void {
    this.form.update((f) => ({ ...this.initialForm, paidAt: f.paidAt }));
    this.reportApplied.set(false);
  }

  /** 標成沒收到：塊拿掉；收款對話框照常可以收（現金那種） */
  protected reportDismissed(): void {
    this.report.set(null);
    this.reportApplied.set(false);
  }

  protected update<K extends keyof ReturnType<typeof this.form>>(
    field: K,
    value: ReturnType<typeof this.form>[K],
  ): void {
    this.form.update((f) => ({ ...f, [field]: value }));
  }

  protected save(): void {
    const form = this.form();
    // 台幣沒有小數，後端收的是正整數
    const amount = Math.round(form.amount ?? 0);

    if (amount <= 0) {
      this.messageService.add({
        severity: 'warn',
        summary: '金額必須大於零',
        detail: this.isRefund() ? '退費金額填正數即可' : '請輸入這次實際收到的金額',
      });
      return;
    }

    const note = form.note.trim();
    // 退費要留得住為什麼 —— 經手人由後端記，原因只有人寫得出來
    if (this.isRefund() && !note) {
      this.messageService.add({
        severity: 'warn',
        summary: '請填寫退費原因',
        detail: '退費必須說明原因，之後才查得回來',
      });
      return;
    }

    if (this.needsClass() && !this.refundEnrollment()) {
      this.messageService.add({
        severity: 'warn',
        summary: '要選退的是哪一班的錢',
        detail: '這張帳單有好幾班，「不收了」只少收那一班',
      });
      return;
    }

    const paidAt = format(form.paidAt, 'yyyy-MM-dd');
    const issuedAts = this.isRefund() ? [] : [this.invoice().issuedAt];
    this.confirmPaidAt(paidAt, issuedAts, () => this.send(amount, note, paidAt));
  }

  private send(amount: number, note: string, paidAt: string): void {
    const ask = this.askDisposition();
    const waive = ask && this.disposition() === 'waive';
    this.saving.set(true);
    this.service
      .recordPayment(this.invoice().id, {
        kind: this.kind(),
        amount,
        method: this.form().method,
        paidAt,
        note: note || undefined,
        paymentReportId: this.reportApplied() ? this.report()?.id : undefined,
        disposition: ask ? this.disposition() : undefined,
        enrollmentId:
          waive && this.needsClass() ? (this.refundEnrollment() ?? undefined) : undefined,
        releasedSessions:
          waive && this.packRefund() && this.releasedSessions() !== null
            ? Math.round(this.releasedSessions()!)
            : undefined,
      })
      .subscribe({
        next: (res) => {
          // 回傳整張帳單 —— 狀態已由後端重新推導，呼叫端直接換掉手上那份
          if (!this.isRefund()) {
            const left = outstanding(res.data);
            this.focusClose();
            this.result.set({
              invoice: res.data,
              amount,
              notes: [
                ...(left > 0 ? [`這張尚欠 ${left.toLocaleString('zh-TW')} 元`] : []),
                ...paymentFollowUps(res),
              ],
            });
            this.saving.set(false);
            return;
          }
          this.messageService.add({
            severity: 'success',
            summary: '已記錄退費',
            detail: paymentToastDetail(amount, true, res),
          });
          this.ref.close(res.data);
        },
        error: (err) => {
          this.messageService.add(paymentWriteFailedToast(err));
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

  /** 填表時＝不收；結果畫面時＝完成（帶回更新後的帳單） */
  protected cancel(): void {
    this.ref.close(this.result()?.invoice);
  }

  /** 同一個點擊裡開列印視窗（晚一個 tick 會被擋） */
  protected printReceipt(): void {
    if (!this.receiptPrint()?.print()) this.messageService.add(PRINT_BLOCKED_TOAST);
  }
}
