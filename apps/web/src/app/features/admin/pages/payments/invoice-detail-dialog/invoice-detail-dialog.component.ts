import { Component, computed, inject, signal, viewChild, ElementRef } from '@angular/core';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { DecimalPipe, formatDate } from '@angular/common';

import { ButtonModule } from 'primeng/button';
import { MessageService } from 'primeng/api';
import type { MenuItem } from 'primeng/api';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { AuthService } from '@core/auth.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { SystemClockService } from '@core/system-clock.service';
import {
  invoiceItemDescription,
  invoiceItemLabel,
  INVOICE_STATUS_LABELS,
  InvoicesService,
  PAYMENT_METHOD_LABELS,
  type Invoice,
} from '@core/invoices.service';
import { shortDate } from '@shared/utils/schedule-effective.util';
import {
  ContactParentDialogComponent,
  type ContactParentDialogData,
  type ContactParentDialogResult,
} from '../contact-parent-dialog/contact-parent-dialog.component';

import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';

import { VoidInvoiceDialogComponent, type VoidDialogResult } from './void-invoice-dialog.component';
import {
  RefundDialogComponent,
  type RefundDialogResult,
} from '../refund-dialog/refund-dialog.component';
import { openWithdrawal } from '../../enrollments/withdraw-dialog/open-withdrawal';
import type { WithdrawTarget } from '../../enrollments/withdraw-dialog/withdraw-dialog.component';
import { PaymentFormDialogComponent } from '../payment-form-dialog/payment-form-dialog.component';
import {
  daysOverdue,
  isOverdue,
  lastContactText,
  outstanding,
  overRefunded,
  receiptNoOf,
  voidedToast,
} from '../payments.util';
import { mealSheet, type MealSheet } from '@shared/utils/meal-sheet.util';
import { signedAmount } from '@shared/utils/signed-amount.util';
import { PRINT_BLOCKED_TOAST, printDoc } from '../print-doc';
import { ReceiptPrintComponent } from '../receipt-print/receipt-print.component';
import { ParentReportBlockComponent } from '../parent-report-block/parent-report-block.component';
import {
  StatusDotComponent,
  type StatusTone,
} from '@shared/components/status/status-dot/status-dot.component';
import { ResponsiveTableComponent } from '@shared/components/responsive-table/responsive-table.component';
import { RtColCellDirective } from '@shared/components/responsive-table/rt-col-cell.directive';
import { RtColDefDirective } from '@shared/components/responsive-table/rt-col-def.directive';
import { RtRowDirective } from '@shared/components/responsive-table/rt-row.directive';

/**
 * 帳單詳情：明細、收款記錄、聯絡家長（#1625），以及兩種列印。
 *
 * **為什麼是 dialog 不是獨立路由**：`routes-catalog` 沒有帳單詳情這條，而帳單永遠是
 * 從列表點進去的 —— 它不是會被 bookmark 或從選單進入的「家」。加一條路由就要同時動
 * catalog、`app.routes.ts`、`app.routes.spec.ts` 三個地方，換來一個沒有人會直接輸入的網址。
 *
 * **作廢是頁內 inline 面板不是第三層 dialog**：為它開一個疊在 dialog 上的 dialog 不划算，
 * 而且 modal 疊 modal 的焦點管理是額外的坑。
 *
 * **聯絡家長在小視窗**（#3596，`contact-parent-dialog`）：這裡只寫上次什麼時候聯絡、放一顆鈕。
 *
 * 明細目前**唯讀** —— `POST/DELETE /{id}/items` 端點存在，但這一輪的工單沒有涵蓋
 * 「事後改明細」，沒有需求就不做按鈕。
 */
@Component({
  selector: 'app-invoice-detail-dialog',
  standalone: true,
  imports: [
    DialogFrameComponent,
    ReceiptPrintComponent,
    ResponsiveTableComponent,
    RtColDefDirective,
    RtColCellDirective,
    RtRowDirective,
    StatusDotComponent,
    DecimalPipe,
    ButtonModule,
    InlineNoticeComponent,
    ParentReportBlockComponent,
    PopupMenuComponent,
  ],
  templateUrl: './invoice-detail-dialog.component.html',
})
export class InvoiceDetailDialogComponent {
  private readonly service = inject(InvoicesService);
  private readonly messageService = inject(MessageService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig);

  protected readonly invoiceItemLabel = invoiceItemLabel;
  protected readonly signedAmount = signedAmount;
  protected readonly invoiceItemDescription = invoiceItemDescription;
  protected readonly INVOICE_STATUS_LABELS = INVOICE_STATUS_LABELS;
  protected readonly PAYMENT_METHOD_LABELS = PAYMENT_METHOD_LABELS;

  protected readonly invoice = signal<Invoice>(this.config.data.invoice);
  /** 有任何寫入就要讓列表重新取數，關閉時把最新的帳單帶回去 */
  private readonly dirty = signal(false);

  /** 台北日期，理由見 `payments.page.ts` 同名欄位（#467） */
  private readonly systemClock = inject(SystemClockService);
  protected readonly today = this.systemClock.todayTaipei;

  protected readonly overdue = computed(() => isOverdue(this.invoice(), this.today()));
  protected readonly overdueDays = computed(() => daysOverdue(this.invoice(), this.today()));
  protected readonly outstandingAmount = computed(() => outstanding(this.invoice()));
  /** 淨額 < 0 的那一段（#1034）—— 跟「溢繳」不同：溢繳是收多了，多退是退多了 */
  protected readonly overRefundedAmount = computed(() => overRefunded(this.invoice()));
  protected readonly receiptNo = computed(() => receiptNoOf(this.invoice()));

  /**
   * **逾期不是第四種狀態**（billing-rules 規則 7）—— 它是 `due_date` 的衍生標記，
   * 所以這裡只看 status，逾期由旁邊那顆獨立的標記承擔。
   *
   * 這樣「部分繳 + 逾期」才表達得出來：狀態說「部分繳」（還在等），
   * 旁邊的「逾期」說該處理了。把兩者塞進一個 tone 會少掉一半資訊。
   */
  protected readonly statusTone = computed<StatusTone>(() => {
    const status = this.invoice().status;
    if (status === 'void') return 'inactive';
    return status === 'paid' ? 'done' : 'pending';
  });

  // ── 作廢（#898）─────────────────────────────────────────────────────
  // 頁內面板不是第三層 dialog（理由見檔頭）。
  protected readonly isVoided = computed(() => this.invoice().status === 'void');
  protected readonly voidedSummary = computed(() => {
    const { voidedAt, voidReason } = this.invoice();
    // voidedBy 是帳號 id 不是姓名，前端沒有對照表 —— 顯示了也讀不懂，所以不列
    const at = voidedAt ? formatDate(voidedAt, 'yyyy-MM-dd HH:mm', 'en-US', '+0800') : '';
    return `${at} 作廢 · 理由：${voidReason ?? '—'}`;
  });
  /** 有幾筆餐費明細：決定要不要讀整月訂餐表（收費單附表） */
  private readonly mealItemCount = computed(
    () => this.invoice().items.filter((item) => item.type === 'meal').length,
  );
  private readonly auth = inject(AuthService);
  /** 作廢入口：有 manage_finance 且還沒作廢才畫 */
  protected readonly canVoid = computed(
    () => !this.isVoided() && this.auth.hasPermission('manage_finance'),
  );
  /**
   * 手機標題旁的 ⋯（#3156）：只有作廢帳單，跟 canVoid 一起出現。
   * 選單關掉時焦點掉到 body：先還給 ⋯，作廢確認關掉後才回得來（A18），詳情的 Esc 也才收得到
   */
  protected readonly moreItems: MenuItem[] = [
    {
      label: '作廢帳單',
      icon: 'pi pi-ban',
      danger: true,
      command: () => {
        this.moreButton()?.nativeElement.querySelector('button')?.focus();
        this.openVoidDialog();
      },
    },
  ];
  private readonly moreButton = viewChild('moreButton', { read: ElementRef });
  /**
   * 收費單附的整月訂餐表（擁有者 12-08）：有餐費明細才讀；`loading` 時不讓印（印出來會少一張表），
   * `failed` 印一行說沒附上 —— 不悄悄少印
   */
  protected readonly mealSheet = signal<MealSheet | 'loading' | 'failed' | null>(null);

  // ── 聯絡家長（#3596）：這裡只留一行，電話與簡訊在小視窗 ─────────────
  // 收款、退費回來的帳單不帶 lastContactAt，所以開窗時記一份；沒帶（undefined）就不寫，不說「還沒聯絡過」
  private readonly lastContactAt = signal<string | null | undefined>(this.invoice().lastContactAt);
  protected readonly lastContact = computed(() =>
    lastContactText(this.lastContactAt(), this.today()),
  );
  /** 「9/30」；逾期另由模板接「（逾期 N 天）」 */
  protected readonly dueShort = computed(() => {
    const due = this.invoice().dueDate;
    return due ? shortDate(due) : '未設定';
  });
  /** 未繳清才有「記錄收款」（底部主鈕與收款空狀態的連結同一條件，D10） */
  protected readonly canRecordPayment = computed(() =>
    ['unpaid', 'partial'].includes(this.invoice().status),
  );

  // ── 列印 ──────────────────────────────────────────────────────────────
  private readonly invoicePrintArea =
    viewChild.required<ElementRef<HTMLElement>>('invoicePrintArea');
  private readonly receiptPrint = viewChild.required(ReceiptPrintComponent);

  /** 明細 → 開帳時預定上到哪天（#3755）。另外放一份：收款、作廢回來的整張帳單沒有這欄 */
  protected readonly billedTo = signal<ReadonlyMap<string, string>>(new Map());

  constructor() {
    this.loadMealSheet();
    this.loadBilledTo();
  }

  /** 列表的帳單沒有這欄，開詳情時讀單張。只是補充說明，讀不到就不寫，不擋其他操作 */
  private loadBilledTo(): void {
    const { id, items } = this.invoice();
    if (!items.some((i) => i.type === 'tuition' && i.enrollmentId)) return;
    this.service.get(id).subscribe({
      next: ({ data }) =>
        this.billedTo.set(
          new Map(data.shortBilled.map((s) => [s.itemId, shortDate(s.billedTo)] as const)),
        ),
      error: () => undefined,
    });
  }

  private get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  private loadMealSheet(): void {
    if (this.mealItemCount() === 0) return;
    this.mealSheet.set('loading');
    this.service.mealRecords(this.invoice().id).subscribe({
      next: (res) => this.mealSheet.set(mealSheet(res.data)),
      error: () => this.mealSheet.set('failed'),
    });
  }

  /** 小視窗疊在詳情上：自己查這位學生全部沒繳的，不只這一張 */
  protected openContactDialog(): void {
    const trigger = document.activeElement as HTMLElement | null;
    const { studentId, studentName } = this.invoice();
    const data: ContactParentDialogData = {
      studentId,
      studentName,
      fromDetail: true,
      onContacted: (id, at) => {
        this.lastContactAt.set(at);
        // 列表就地換成「今天聯絡過」（#3219）；帳單本身沒變，關窗不必整頁重抓
        this.config.data.onContacted?.(id, at);
      },
    };
    this.dialogService
      .open(ContactParentDialogComponent, {
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: this.overlayContainer || 'body',
        data,
      })
      ?.onClose.subscribe((result: ContactParentDialogResult) => {
        if (result === 'leave') this.close();
        // 同作廢確認（#2924 A18）：焦點還給原來那顆鈕，詳情的 Esc 才收得到
        else if (trigger?.isConnected) trigger.focus();
      });
  }

  protected openPaymentDialog(): void {
    const dialogRef = this.dialogService.open(PaymentFormDialogComponent, {
      header: '記錄收款',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { invoice: this.invoice() },
    });

    dialogRef?.onClose.subscribe((updated: Invoice | undefined) => {
      if (!updated) return;
      // 後端回的是重新推導過狀態的整張帳單，直接換掉不必再打一次 GET
      this.invoice.set(updated);
      this.dirty.set(true);
    });
  }

  /** 退費視窗（#3434）：送出、撤回、補收回整張帳單；走退班視窗的回 'reload'，要重讀 */
  protected openRefundDialog(): void {
    this.dialogService
      .open(RefundDialogComponent, {
        header: '退費',
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: this.overlayContainer || 'body',
        data: { invoice: this.invoice() },
      })
      ?.onClose.subscribe((result: RefundDialogResult) => {
        if (!result) return;
        this.dirty.set(true);
        if (result !== 'reload') {
          this.invoice.set(result);
          return;
        }
        this.service.get(this.invoice().id).subscribe(({ data }) => this.invoice.set(data));
      });
  }

  /** 他不報了、但上過課或收過錢：照退班辦，帳單留著收上過的（#3488）。關掉不辦就什麼都沒動 */
  private withdrawInstead(enrollment: WithdrawTarget): void {
    openWithdrawal(
      {
        dialogs: this.dialogService,
        container: this.overlayContainer,
        reason: '他不報了',
      },
      enrollment,
    ).subscribe((toast) => {
      this.messageService.add(toast);
      this.dirty.set(true);
      this.service.get(this.invoice().id).subscribe(({ data }) => this.invoice.set(data));
    });
  }

  /** R5-7 標成沒收到：塊拿掉，關窗時讓列表重讀（列上那行、待處理數都變了） */
  protected reportDismissed(): void {
    this.invoice.update((inv) => ({ ...inv, parentReport: null }));
    this.dirty.set(true);
  }

  /** 作廢確認：疊在詳情上的確認對話框，成功回整張新帳單 */
  protected openVoidDialog(): void {
    // #2924 A18：確認框關掉後焦點掉到 body，詳情的 Esc（掛在 dialog-frame 上）就收不到了 —— 還給原來那顆鈕
    const trigger = document.activeElement as HTMLElement | null;
    const ref = this.dialogService.open(VoidInvoiceDialogComponent, {
      header: '作廢這張帳單？',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { invoice: this.invoice() },
    });
    ref?.onClose.subscribe((result: VoidDialogResult | undefined) => {
      if (!result) {
        if (trigger?.isConnected) trigger.focus();
        return;
      }
      if ('withdraw' in result) {
        // 先還焦點：退班視窗關掉後才回得來（A18）
        if (trigger?.isConnected) trigger.focus();
        this.withdrawInstead(result.withdraw);
        return;
      }
      // 重開了就換成新的那一張：接下來要收款、傳給家長的是它
      this.invoice.set(result.reopened ?? result.data);
      this.dirty.set(true);
      this.messageService.add(voidedToast(result));
    });
  }

  protected printInvoice(): void {
    if (this.mealSheet() === 'loading') {
      this.messageService.add({
        severity: 'info',
        summary: '訂餐表還在讀取',
        detail: '收費單要附上整月訂餐表，請稍候再印',
      });
      return;
    }
    const ok = printDoc(
      this.invoicePrintArea().nativeElement,
      `收費單 — ${this.invoice().studentName ?? ''}`,
    );
    if (!ok) this.messageService.add(PRINT_BLOCKED_TOAST);
  }

  protected printReceipt(): void {
    if (!this.receiptPrint().print()) this.messageService.add(PRINT_BLOCKED_TOAST);
  }

  protected close(): void {
    this.ref.close(this.dirty() ? this.invoice() : undefined);
  }
}
