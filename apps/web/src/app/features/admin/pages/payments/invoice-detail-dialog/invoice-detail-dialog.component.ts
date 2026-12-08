import {
  Component,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { DecimalPipe, SlicePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';

import { ButtonModule } from 'primeng/button';
import { TextareaModule } from 'primeng/textarea';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { ContactLogsService, type ContactChannel } from '@core/contact-logs.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { SystemClockService } from '@core/system-clock.service';
import {
  INVOICE_ITEM_TYPE_LABELS,
  INVOICE_STATUS_LABELS,
  InvoicesService,
  PAYMENT_METHOD_LABELS,
  type Invoice,
  type InvoiceParentContact,
  type InvoicePaymentInfo,
  type PaymentKind,
} from '@core/invoices.service';
import { contactMessage, contactSubject, mailtoHref, smsHref, telHref } from '../contact-links';

import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';

import { PaymentFormDialogComponent } from '../payment-form-dialog/payment-form-dialog.component';
import { daysOverdue, isOverdue, outstanding, overRefunded, receiptNoOf } from '../payments.util';
import { mealSheet, type MealSheet } from '@shared/utils/meal-sheet.util';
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
 * **催繳紀錄拿掉了（#1625）**：只記「有沒有用某種軟體催過」沒有意義，改成這裡直接聯絡家長 ——
 * 撥號、簡訊、email 都預先帶好內文。家長個資只在單張 GET 回（授權跟著帳單走），列表不帶。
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
    SlicePipe,
    FormsModule,
    ButtonModule,
    TextareaModule,
    InlineNoticeComponent,
    ParentReportBlockComponent,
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

  protected readonly INVOICE_ITEM_TYPE_LABELS = INVOICE_ITEM_TYPE_LABELS;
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
    const at = voidedAt ? voidedAt.slice(0, 16).replace('T', ' ') : '';
    return `${at} 作廢 · 理由：${voidReason ?? '—'}`;
  });
  /** 作廢後會回到未結算的餐費筆數提示 —— 行政要知道下次帳務作業會重新計入 */
  protected readonly mealItemCount = computed(
    () => this.invoice().items.filter((item) => item.type === 'meal').length,
  );
  /**
   * 收費單附的整月訂餐表（擁有者 12-08）：有餐費明細才讀；`loading` 時不讓印（印出來會少一張表），
   * `failed` 印一行說沒附上 —— 不悄悄少印
   */
  protected readonly mealSheet = signal<MealSheet | 'loading' | 'failed' | null>(null);
  protected readonly voidFormOpen = signal(false);
  /** 標題旁「⋯」開著沒（原生 popover 的 toggle 事件回寫，給 aria-expanded） */
  protected readonly moreOpen = signal(false);
  private readonly moreButton = viewChild.required<ElementRef<HTMLElement>>('moreButton');
  private readonly moreMenu = viewChild.required<ElementRef<HTMLElement>>('moreMenu');
  protected readonly voidReason = signal('');
  protected readonly voiding = signal(false);
  protected readonly voidError = signal<string | null>(null);

  // ── 聯絡家長（#1625）──────────────────────────────────────────────
  // 列表帶進來的帳單沒有家長個資，開啟時打一次單張 GET
  protected readonly parents = signal<InvoiceParentContact[]>([]);
  private readonly paymentInfo = signal<InvoicePaymentInfo[]>([]);
  protected readonly contactsLoading = signal(true);
  protected readonly contactsFailed = signal(false);

  private readonly message = computed(() =>
    contactMessage({
      studentName: this.invoice().studentName ?? '貴子弟',
      outstanding: this.outstandingAmount(),
      dueDate: this.invoice().dueDate,
      paymentInfo: this.paymentInfo(),
    }),
  );
  protected readonly telHref = telHref;
  protected readonly smsHrefOf = (phone: string) => smsHref(phone, this.message());
  protected readonly mailtoHrefOf = (email: string) =>
    mailtoHref(
      email,
      contactSubject(this.invoice().studentName ?? '貴子弟', this.outstandingAmount()),
      this.message(),
    );

  // ── 記下已聯絡（#2651 N-10）──────────────────────────────────────────
  // 撥號／簡訊只是連結，撥出去不等於聯絡到（沒接、轉語音）—— 聯絡到了才按「記下已聯絡」（同儀表板 #2621 C-04）。
  // 管道跟著最後點的連結：電話記 phone，簡訊／email 記 other（contact_channel 沒有這兩種）
  private readonly contactLogs = inject(ContactLogsService);
  private readonly contactSection = viewChild<ElementRef<HTMLElement>>('contactSection');
  private lastChannel: ContactChannel = 'phone';
  protected readonly recording = signal(false);
  protected readonly recordedAt = signal<string | null>(null);
  protected readonly recordFailed = signal(false);

  protected pickChannel(channel: ContactChannel): void {
    this.lastChannel = channel;
  }

  protected recordContact(): void {
    if (this.recording()) return;
    this.recording.set(true);
    this.recordFailed.set(false);
    this.contactLogs
      .create({ studentId: this.invoice().studentId, channel: this.lastChannel })
      .subscribe({
        next: ({ data }) => {
          this.recordedAt.set(
            new Intl.DateTimeFormat('zh-TW', {
              timeZone: 'Asia/Taipei',
              hour: '2-digit',
              minute: '2-digit',
              hourCycle: 'h23',
            }).format(new Date(data.createdAt)),
          );
          // 關掉時讓列表重抓，列上的「還沒聯絡」才會變「今天聯絡過」
          this.dirty.set(true);
          this.recording.set(false);
        },
        error: () => {
          this.recordFailed.set(true);
          this.recording.set(false);
        },
      });
  }

  // ── 列印 ──────────────────────────────────────────────────────────────
  private readonly invoicePrintArea =
    viewChild.required<ElementRef<HTMLElement>>('invoicePrintArea');
  private readonly receiptPrint = viewChild.required(ReceiptPrintComponent);

  constructor() {
    this.loadContacts();
    this.loadMealSheet();
    // 從列上「聯絡家長」進來（#2651 N-10）：焦點直接落在聯絡區，瀏覽器會把它捲進視野
    if (this.config.data.focusContacts) {
      afterNextRender(() => this.contactSection()?.nativeElement.focus());
    }
  }

  private get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  private loadContacts(): void {
    this.service.get(this.invoice().id).subscribe({
      next: (res) => {
        this.parents.set(res.data.parents);
        this.paymentInfo.set(res.data.paymentInfo);
        this.contactsLoading.set(false);
      },
      // 聯絡方式讀不到不該讓整張帳單看不了 —— 這一塊自己失敗就好
      error: () => {
        this.contactsFailed.set(true);
        this.contactsLoading.set(false);
      },
    });
  }

  private loadMealSheet(): void {
    if (this.mealItemCount() === 0) return;
    this.mealSheet.set('loading');
    this.service.mealRecords(this.invoice().id).subscribe({
      next: (res) => this.mealSheet.set(mealSheet(res.data)),
      error: () => this.mealSheet.set('failed'),
    });
  }

  /** 桌機撥不出去（#1625）：一鍵複製號碼或整段內文 */
  protected copy(text: string, what: string): void {
    navigator.clipboard?.writeText(text).then(
      () => this.messageService.add({ severity: 'success', summary: `已複製${what}` }),
      () => this.messageService.add({ severity: 'error', summary: '複製失敗', detail: text }),
    );
  }

  protected copyMessage(): void {
    this.copy(this.message(), '簡訊內文');
  }

  protected openPaymentDialog(kind: PaymentKind): void {
    const dialogRef = this.dialogService.open(PaymentFormDialogComponent, {
      header: kind === 'refund' ? '記錄退費' : '記錄收款',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { invoice: this.invoice(), kind },
    });

    dialogRef?.onClose.subscribe((updated: Invoice | undefined) => {
      if (!updated) return;
      // 後端回的是重新推導過狀態的整張帳單，直接換掉不必再打一次 GET
      this.invoice.set(updated);
      this.dirty.set(true);
    });
  }

  /** R5-7 標成沒收到：塊拿掉，關窗時讓列表重讀（列上那行、待處理數都變了） */
  protected reportDismissed(): void {
    this.invoice.update((inv) => ({ ...inv, parentReport: null }));
    this.dirty.set(true);
  }

  /** 「⋯」：原生 popover，定位在按鈕下緣、右緣對齊（同教室對話框） */
  protected toggleMore(): void {
    const menu = this.moreMenu().nativeElement;
    if (this.moreOpen()) {
      menu.hidePopover?.();
      return;
    }
    const rect = this.moreButton().nativeElement.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.inset = 'auto';
    menu.style.top = `${rect.bottom + 4}px`;
    menu.style.right = `${document.documentElement.clientWidth - rect.right}px`;
    menu.showPopover?.();
  }

  /** 選單項目傳 key 由這裡分派（ng-template／@for 裡傳方法參考會丟 this） */
  protected runMore(action: 'refund' | 'printInvoice' | 'printReceipt' | 'void'): void {
    // jsdom 沒有 hidePopover
    this.moreMenu().nativeElement.hidePopover?.();
    if (action === 'refund') this.openPaymentDialog('refund');
    else if (action === 'printInvoice') this.printInvoice();
    else if (action === 'printReceipt') this.printReceipt();
    else this.openVoidForm();
  }

  protected openVoidForm(): void {
    this.voidReason.set('');
    this.voidError.set(null);
    this.voidFormOpen.set(true);
  }

  protected cancelVoid(): void {
    this.voidFormOpen.set(false);
  }

  protected confirmVoid(): void {
    const reason = this.voidReason().trim();
    if (!reason) return;

    this.voiding.set(true);
    this.voidError.set(null);
    this.service.voidInvoice(this.invoice().id, reason).subscribe({
      next: (res) => {
        this.invoice.set(res.data);
        this.dirty.set(true);
        this.voiding.set(false);
        this.voidFormOpen.set(false);
        this.messageService.add({
          severity: 'success',
          summary: '帳單已作廢',
          detail: '要重新收費請另開一張新帳單',
        });
      },
      // 409 的訊息是後端寫好的完整句子（淨額、堂數包、已作廢），原樣顯示在面板裡
      error: (err) => {
        this.voidError.set(err.error?.error || '作廢失敗，請稍後再試');
        this.voiding.set(false);
      },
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
