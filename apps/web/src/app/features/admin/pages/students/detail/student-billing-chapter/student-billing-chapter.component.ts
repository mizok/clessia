import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import {
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  afterNextRender,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DecimalPipe } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { DialogService } from 'primeng/dynamicdialog';

import {
  invoiceItemLabel,
  invoiceStatusText,
  InvoicesService,
  isOpenInvoice,
  zeroItemText,
  type Invoice,
} from '@core/invoices.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { SystemClockService } from '@core/system-clock.service';
import { StatusDotComponent } from '@shared/components/status/status-dot/status-dot.component';

import { AuthService } from '@core/auth.service';
import { StudentLeaveStreaksComponent } from '../student-leave-streaks/student-leave-streaks.component';
import { InvoiceDetailDialogComponent } from '../../../payments/invoice-detail-dialog/invoice-detail-dialog.component';
import { daysOverdue, isOverdue, outstanding, overpaid } from '../../../payments/payments.util';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { MealsService } from '@core/meals.service';
import { signedAmount } from '@shared/utils/signed-amount.util';
import { currentSemester } from '../../../grades/overview/student-view/semester.util';

/**
 * 學生檔案的帳單章（#1314 P3 的前提）：摘要列收著，展開看每張帳單。
 *
 * **作廢與列印收費單在這裡**（使用者 10-08 裁留）：按鈕開既有的帳單詳情 dialog，
 * 作廢表單與列印都在 dialog 裡 —— 不複製第二份。
 *
 * 帳單與摘要列的「待繳」（學生檔案 hero「收款 NT$ N」也讀它）**同一次回應**：`GET /invoices/student/{id}`
 * 回這位學生的全部帳單＋由同一份清單加總的摘要（#2962 第 6 列，計畫席 12-10）—— 前端不加總金額，
 * 也不會一支成功一支失敗、或清單被 200 張截斷而摘要沒有。
 */
@Component({
  selector: 'app-student-billing-chapter',
  standalone: true,
  imports: [
    LoadFailedComponent,
    TextSwapDirective,
    DecimalPipe,
    RouterLink,
    StatusDotComponent,
    StudentLeaveStreaksComponent,
  ],
  // 帳單詳情 dialog 的結果訊息走全站的 MessageService（#1615）
  providers: [DialogService],
  templateUrl: './student-billing-chapter.component.html',
})
export class StudentBillingChapterComponent implements OnInit {
  readonly studentId = input.required<string>();

  private readonly invoicesService = inject(InvoicesService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly clock = inject(SystemClockService);
  private readonly destroyRef = inject(DestroyRef);

  /** #1732：連續請假可不收費的明細只給財務（API 也擋） */
  protected readonly canFinance = inject(AuthService).hasPermission('manage_finance');
  /** 從「連續請假」通知點進來（`#billing`）就直接打開這一章 */
  protected readonly openFromLink = inject(ActivatedRoute).snapshot.fragment === 'billing';

  constructor() {
    // 路由沒開 anchorScrolling：自己捲過來
    const host = inject(ElementRef<HTMLElement>);
    afterNextRender(() => {
      if (this.openFromLink) host.nativeElement.querySelector('#billing')?.scrollIntoView?.();
    });
  }

  /** 學生檔案的工具列（收款鈕、紀錄時間軸）讀這幾個——同一份資料不重打 API */
  readonly invoices = signal<Invoice[]>([]);
  /** null＝還沒回來或失敗；失敗時摘要列只寫「帳單」不騙人說沒有待繳 */
  readonly totalOutstanding = signal<number | null>(null);
  protected readonly loading = signal(true);
  protected readonly failed = signal(false);

  protected readonly allInvoicesLink = RoutesCatalog.ADMIN_PAYMENTS.absolutePath;
  protected readonly invoiceStatusText = invoiceStatusText;
  protected readonly zeroItemText = zeroItemText;
  /** 溢繳的不寫負的待繳，另外標「溢繳 N」（#3219） */
  protected readonly openAmount = (invoice: Invoice) => Math.max(0, outstanding(invoice));
  protected readonly overpaid = overpaid;
  protected readonly signedAmount = signedAmount;

  private readonly today = this.clock.todayTaipei;

  /** 摘要列右邊那句：最該處理的一張（逾期優先、其次最早到期） */
  protected readonly dueNote = computed(() => {
    const today = this.today();
    const open = this.invoices().filter((i) => isOpenInvoice(i.status) && i.dueDate !== null);
    const overdue = open.filter((i) => isOverdue(i, today));
    if (overdue.length > 0) {
      const days = Math.max(...overdue.map((i) => daysOverdue(i, today)));
      return `逾期 ${days} 天`;
    }
    const next = open.map((i) => i.dueDate!).sort()[0];
    return next ? `${Number(next.slice(5, 7))}/${Number(next.slice(8, 10))} 到期` : '';
  });

  protected readonly hasOverdue = computed(() => {
    const today = this.today();
    return this.invoices().some((i) => isOverdue(i, today));
  });

  /**
   * 這學期的餐費（#3102，擁有者 12-18）：走既有區間 API 只讀 meta（一頁 1 筆）。
   * null＝還沒回來、讀不到、或這學期一筆都沒有 —— 三種都不畫那行（提示，不擋帳單）
   */
  protected readonly meals = signal<{ ordered: number; amount: number } | null>(null);
  private readonly semester = computed(() => currentSemester(this.today()));
  /** 看明細 → 餐費頁「查學生」分頁（#3118），期間在那邊預設這學期 */
  protected readonly mealsLink = computed(() => ({ mode: 'student', studentId: this.studentId() }));
  private readonly mealsService = inject(MealsService);

  ngOnInit(): void {
    this.load();
    const { from, to } = this.semester();
    this.mealsService
      .range({ dateFrom: from, dateTo: to, studentId: this.studentId(), page: 1, pageSize: 1 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ meta }) =>
          this.meals.set(
            meta.total > 0 ? { ordered: meta.orderedCount, amount: meta.totalAmount } : null,
          ),
        error: () => this.meals.set(null),
      });
  }

  protected load(): void {
    const studentId = this.studentId();
    this.loading.set(true);
    this.failed.set(false);
    this.invoicesService
      .forStudent(studentId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.invoices.set(res.data);
          this.totalOutstanding.set(res.summary.outstanding);
          this.loading.set(false);
        },
        error: () => {
          // 讀不到＝不知道：摘要退回「帳單」、hero 不寫收款金額（不是 0）
          this.totalOutstanding.set(null);
          this.failed.set(true);
          this.loading.set(false);
        },
      });
  }

  protected isOverdue(invoice: Invoice): boolean {
    return isOverdue(invoice, this.today());
  }

  protected itemLabel(item: Invoice['items'][number]): string {
    const base = invoiceItemLabel(item);
    return item.note ? `${base}（${item.note}）` : base;
  }

  /**
   * 工具列的「收款」入口（#1314 SD，金額入口）：開**最早到期未繳**那張的既有帳單詳情，
   * 收款本身走 dialog 裡原本那條路徑，這裡不碰金額。沒有到期日的排最後。
   */
  collect(): void {
    const open = this.invoices().filter((i) => isOpenInvoice(i.status) && outstanding(i) > 0);
    const first = open.sort((a, b) =>
      (a.dueDate ?? '9999-12-31').localeCompare(b.dueDate ?? '9999-12-31'),
    )[0];
    if (first) this.openDetail(first);
  }

  protected openDetail(invoice: Invoice): void {
    const ref = this.dialogService.open(InvoiceDetailDialogComponent, {
      width: 'var(--dlg-w-lg)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainerService.getContainer() || 'body',
      data: { invoice },
    });
    // 只有真的動過（作廢、收款）才重抓
    ref?.onClose.subscribe((updated: Invoice | undefined) => {
      if (updated) this.load();
    });
  }
}
