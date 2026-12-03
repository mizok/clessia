import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { DecimalPipe, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';

import { RouterLink } from '@angular/router';
import { DrawerModule } from 'primeng/drawer';

import { RouteObj } from '@core/smart-enums/routes-catalog';
import { ChildScopeService } from '@core/child-scope.service';
import { FamilyDueService } from '@core/family-due.service';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import {
  ParentBillingService,
  type ParentInvoice,
  type ParentInvoiceListResponse,
} from '@core/parent-billing.service';
import { SystemClockService } from '@core/system-clock.service';
import { StatusDotComponent } from '@shared/components/status/status-dot/status-dot.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { ChildSwitcherComponent } from '../../shared/child-switcher/child-switcher.component';
import { SiblingDuesComponent } from '../../shared/sibling-dues/sibling-dues.component';
import { ChildScopeGateComponent } from '../../shared/child-scope-gate/child-scope-gate.component';
import {
  INVOICE_ITEM_TYPE_LABELS,
  INVOICE_STATUS_LABELS,
  PAYMENT_METHOD_LABELS,
  dueSummary,
  dueTag,
  familyPaymentInfo,
  groupInvoices,
  invoicePeriodLabel,
  invoiceTitle,
  latestPaymentDate,
  monthDay,
  accountNumber,
} from './payments.util';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import type { Subscription } from 'rxjs';
import { MessageService } from 'primeng/api';

/**
 * 每頁 100（API 上限）。**待繳一次載完**（#2672）：推播指的那張可能排在第 21 張之後；
 * 待繳排在最前，沒抓齊就接著抓。已繳清逐年累積，剩下的才用「看更早的已繳清」。
 */
const PAGE_SIZE = 100;

@Component({
  selector: 'app-payments',
  standalone: true,
  imports: [
    TextSwapDirective,
    SkeletonComponent,
    DecimalPipe,
    NgTemplateOutlet,
    RouterLink,
    StatusDotComponent,
    DrawerModule,
    PageOpenComponent,
    ChildSwitcherComponent,
    ChildScopeGateComponent,
    LoadFailedComponent,
    SiblingDuesComponent,
  ],
  templateUrl: './payments.page.html',
})
export class PaymentsPage implements OnInit {
  readonly page = input.required<RouteObj>();

  private readonly childScope = inject(ChildScopeService);
  private readonly messageService = inject(MessageService);
  private readonly billingService = inject(ParentBillingService);
  private readonly family = inject(FamilyDueService);
  protected readonly today = inject(SystemClockService).todayTaipei;

  protected readonly invoices = signal<ParentInvoice[]>([]);
  protected readonly total = signal(0);
  protected readonly totalDue = signal(0);
  /** 全量張數（#2446）：頁首、章頭、作廢都用它，不用已載入的列數 */
  protected readonly counts = signal({ pending: 0, paid: 0, voided: 0 });
  private readonly overdueSince = signal<string | null>(null);
  private readonly nextDue = signal<string | null>(null);
  /**
   * 本期已繳（#1314 PP1），`meta.term`；沒有涵蓋今天的收費期間 → null（不畫這個數字）。
   * 標籤用行政填的期間名（#2735 C）：「本學期」沒說是哪段，家長對不上清單。
   */
  protected readonly term = signal<{ name: string; paid: number } | null>(null);
  protected readonly copiedText = signal<string | null>(null);
  /** 剛複製的是什麼（帳號／金額／帳戶資訊），給螢幕閱讀器的 status 唸 */
  protected readonly copiedWhat = signal('');
  /** 補習班帳戶資訊（#1073），待付款詳情列出；空陣列退回「請洽行政人員」 */
  protected readonly paymentInfo = signal<ParentInvoiceListResponse['meta']['paymentInfo']>([]);
  protected readonly contacts = signal<ParentInvoiceListResponse['meta']['contacts']>([]);
  protected readonly currentPage = signal(1);
  protected readonly loading = signal(false);
  protected readonly failed = signal(false);
  /** 第一次的帳單回來（或失敗）之前；換孩子時不回到 false —— 色面留著上一個孩子的字，不縮回去 */
  private readonly settled = signal(false);
  /**
   * 色面要先畫成「有資料」的形狀（#1859）：第一次的帳單還沒回來，而且不是「沒有孩子」或孩子清單讀取失敗
   * （那兩種下面是 child-scope-gate 的說明，不會有帳單）。
   */
  protected readonly bandPending = computed(() => {
    if (this.settled() || this.childScope.status() === 'failed') return false;
    return !(this.childScope.status() === 'ready' && this.childScope.children().length === 0);
  });
  protected readonly selectedInvoice = signal<ParentInvoice | null>(null);
  protected readonly drawerVisible = signal(false);

  protected readonly groups = computed(() => groupInvoices(this.invoices()));
  protected readonly childName = computed(() => this.childScope.activeChild()?.name ?? '孩子');
  /** 色面副行（#2446）：最久的逾期＋下一張到期，兩個日期都是 API 的全量 */
  protected readonly dueSummary = computed(() =>
    dueSummary(this.overdueSince(), this.nextDue(), this.today()),
  );
  protected readonly chapters = computed(() => [
    {
      kind: 'pending',
      name: '待繳',
      rows: this.groups().pending,
      count: this.counts().pending,
      empty: '目前沒有待繳的帳單。',
    },
    {
      kind: 'paid',
      name: '已繳清',
      rows: this.groups().paid,
      count: this.counts().paid,
      empty: '還沒有已繳清的帳單。',
    },
  ]);
  /** 有待繳的其他孩子（#2651 N-15）：sibling-dues 列的就是這些 */
  protected readonly siblingsDue = computed(() =>
    this.family.dues().filter((d) => d.id !== this.childScope.activeChildId() && d.totalDue > 0),
  );
  /**
   * 全家待繳（#2651，計畫席裁 1）：各孩子 API `meta.totalDue` 相加，不是前端加帳單列。
   * 任一孩子摘要讀不到 → null，色面改寫「其他孩子還要繳」、數字列不畫這格。
   */
  protected readonly familyTotal = computed(() =>
    this.family.complete() ? this.family.dues().reduce((sum, d) => sum + d.totalDue, 0) : null,
  );
  /** 「怎麼繳」看全家（#2651 N-17）：目前孩子或任一手足有待繳就常駐 */
  protected readonly howInfo = computed(() => {
    const kids = [
      ...(this.counts().pending > 0
        ? [{ name: this.childName(), paymentInfo: this.paymentInfo() }]
        : []),
      ...this.siblingsDue(),
    ];
    return kids.length === 0 ? null : familyPaymentInfo(kids);
  });
  /**
   * 「複製金額」（#2735 E）：只有一種帳戶時才畫（多種時不知道這筆該轉哪個帳戶）。
   * 有手足待繳＝全家待繳（讀不到就不畫），否則這個孩子的待繳。
   */
  protected readonly copyAmount = computed(() => {
    if (this.howInfo()?.length !== 1) return null;
    const amount = this.siblingsDue().length > 0 ? this.familyTotal() : this.totalDue();
    return amount && amount > 0 ? amount : null;
  });
  protected readonly accountNumber = accountNumber;
  protected readonly hasMore = computed(() => this.invoices().length < this.total());
  /** 還沒載的只剩作廢單時字不能寫「已繳清」 */
  protected readonly moreLabel = computed(() =>
    this.groups().paid.length < this.counts().paid ? '看更早的已繳清' : '看其餘作廢的帳單',
  );
  protected readonly itemTypeLabels = INVOICE_ITEM_TYPE_LABELS;
  protected readonly paymentMethodLabels = PAYMENT_METHOD_LABELS;
  protected readonly statusLabels = INVOICE_STATUS_LABELS;

  constructor() {
    effect(() => {
      const childId = this.childScope.activeChildId();
      if (!childId) return;
      untracked(() => this.load(childId, 1));
    });
  }

  ngOnInit(): void {
    this.childScope.load();
  }

  protected readonly monthDay = monthDay;
  /** 明細的期別（#2446）：`2026-08` → 8，跟列上的「8 月學費」同一種寫法 */
  protected monthOf(periodMonth: string): number {
    return Number(periodMonth.slice(5, 7));
  }

  protected title(invoice: ParentInvoice): string {
    return invoiceTitle(invoice);
  }

  protected periodLabel(invoice: ParentInvoice): string {
    return invoicePeriodLabel(invoice);
  }

  protected dueTag(invoice: ParentInvoice) {
    return dueTag(invoice, this.today());
  }

  protected copyAccount(text: string, what = '帳戶資訊'): void {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        this.copiedText.set(text);
        this.copiedWhat.set(what);
      })
      .catch(() =>
        this.messageService.add({
          severity: 'warn',
          summary: '無法自動複製，請長按文字複製',
        }),
      );
  }

  protected latestPaymentDate(invoice: ParentInvoice): string | null {
    return latestPaymentDate(invoice);
  }

  protected openDetail(invoice: ParentInvoice): void {
    this.selectedInvoice.set(invoice);
    this.copiedText.set(null);
    this.drawerVisible.set(true);
  }

  protected closeDetail(): void {
    this.drawerVisible.set(false);
  }

  protected onDrawerVisibleChange(visible: boolean): void {
    this.drawerVisible.set(visible);
  }

  protected retry(): void {
    const childId = this.childScope.activeChildId();
    if (childId) this.load(childId, 1);
  }

  protected loadMore(): void {
    const childId = this.childScope.activeChildId();
    if (!childId) return;
    this.load(childId, this.currentPage() + 1, true);
  }

  /** 換孩子很快（A→B→A）時，上一個請求晚到不能蓋掉現在這個孩子的 —— 新的一發出就取消舊的（#1978） */
  private loadSub?: Subscription;

  private load(childId: string, page: number, append = false): void {
    this.loading.set(true);
    this.failed.set(false);

    this.loadSub?.unsubscribe();
    this.loadSub = this.billingService.list({ childId, page, pageSize: PAGE_SIZE }).subscribe({
      next: (res) => {
        this.invoices.set(append ? [...this.invoices(), ...res.data] : res.data);
        this.total.set(res.meta.total);
        this.totalDue.set(res.meta.totalDue);
        this.counts.set(res.meta.counts);
        this.overdueSince.set(res.meta.overdueSince);
        this.nextDue.set(res.meta.nextDue);
        this.term.set(
          res.meta.term ? { name: res.meta.term.name, paid: res.meta.term.paid } : null,
        );
        this.paymentInfo.set(res.meta.paymentInfo);
        this.contacts.set(res.meta.contacts);
        this.currentPage.set(page);
        this.loading.set(false);
        this.settled.set(true);
        // 待繳排在最前：已載張數還沒蓋過待繳張數就接著抓（#2672）
        if (this.invoices().length < res.meta.counts.pending && this.hasMore()) {
          this.load(childId, page + 1, true);
        }
      },
      error: () => {
        this.failed.set(true);
        this.loading.set(false);
        this.settled.set(true);
        if (!append) {
          this.invoices.set([]);
          this.total.set(0);
        }
      },
    });
  }
}
