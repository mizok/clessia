import { DecimalPipe } from '@angular/common';
import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { EMPTY, Subject, catchError, switchMap } from 'rxjs';

import { CampusContextService } from '@core/campus-context.service';
import {
  InvoicesService,
  PAYMENT_METHOD_LABELS,
  type RefundLog,
  type RefundLogRow,
} from '@core/invoices.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SystemClockService } from '@core/system-clock.service';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';

import {
  OverpaidDialogComponent,
  type OverpaidDialogResult,
} from '../overpaid-dialog/overpaid-dialog.component';
import { PRINT_BLOCKED_TOAST } from '../print-doc';
import { RefundProofPrintComponent } from '../refund-proof-print/refund-proof-print.component';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 'YYYY-MM' 往前後推 n 個月 */
export function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y!, m! - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

/**
 * 退費紀錄（#3560，擁有者 12-30 看過稿說「可以」）：一列一筆已經退出去的錢。
 * 分校只跟頂欄（反方席：頁內不再放一個）；月份在網址（`?month=`），補印的列印視窗關掉回來還在同一個月。
 * 原因的字、合計、撤回狀態都由 API 算（apps/api lib/refund-log.ts），這裡不重算。
 */
@Component({
  selector: 'app-refund-log-page',
  imports: [
    DecimalPipe,
    RouterLink,
    PageOpenComponent,
    SkeletonComponent,
    LoadFailedComponent,
    RefundProofPrintComponent,
  ],
  providers: [DialogService],
  templateUrl: './refund-log.page.html',
})
export class RefundLogPage {
  private readonly invoices = inject(InvoicesService);
  private readonly campusCtx = inject(CampusContextService);
  /** 接上頂欄分校（會順便載分校清單；不接的話直接開這頁會停在骨架，#3560 看圖時撞到） */
  private readonly campus = this.campusCtx.use();
  private readonly refData = inject(ReferenceDataService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly dialogService = inject(DialogService);
  private readonly overlay = inject(OverlayContainerService);
  private readonly messages = inject(MessageService);
  private readonly thisMonth = inject(SystemClockService).todayTaipei().slice(0, 7);

  protected readonly METHOD = PAYMENT_METHOD_LABELS;

  private readonly query = toSignal(this.route.queryParamMap, {
    initialValue: this.route.snapshot.queryParamMap,
  });
  protected readonly month = computed(() => {
    const m = this.query().get('month');
    return m && MONTH_RE.test(m) ? m : this.thisMonth;
  });
  protected readonly monthLabel = computed(() => {
    const [y, m] = this.month().split('-');
    return `${y} 年 ${+m!} 月`;
  });
  protected readonly monthShort = computed(() => `${+this.month().slice(5)} 月`);
  /** 下個月還沒到：不給往後翻 */
  protected readonly atLatest = computed(() => this.month() >= this.thisMonth);
  protected readonly campusName = computed(() => this.campusCtx.name() ?? '');

  protected readonly log = signal<RefundLog | null>(null);
  protected readonly loading = signal(true);
  protected readonly failed = signal(false);
  protected readonly exporting = signal(false);
  protected readonly rows = computed(() => this.log()?.data ?? []);
  protected readonly unpaidCount = computed(
    () => this.rows().filter((r) => r.status === 'revoked_unpaid').length,
  );

  private readonly reload$ = new Subject<{ month: string; campusId: string | undefined }>();

  constructor() {
    this.reload$
      .pipe(
        switchMap(({ month, campusId }) => {
          // 先清掉上一次的：換月、換分校、讀失敗時，副行與表格不能留著別的月份的金額（二讀 12-30）
          this.log.set(null);
          this.loading.set(true);
          this.failed.set(false);
          // 錯誤在裡面接住：流到外層訂閱就結束，之後重試、換月、換分校都不會再讀
          return this.invoices.refundLog(month, campusId).pipe(
            catchError(() => {
              this.failed.set(true);
              this.loading.set(false);
              return EMPTY;
            }),
          );
        }),
        takeUntilDestroyed(),
      )
      .subscribe((log) => {
        this.log.set(log);
        this.loading.set(false);
      });
    // 分校清單到了才讀（同帳單頁 C2a：不先打一輪全機構）；月份或頂欄分校換了重讀
    effect(() => {
      if (!this.refData.campusesLoaded()) return;
      const month = this.month();
      const campusId = this.campus.id() ?? undefined;
      untracked(() => this.reload$.next({ month, campusId }));
    });
  }

  protected load(): void {
    this.reload$.next({ month: this.month(), campusId: this.campus.id() ?? undefined });
  }

  protected step(n: number): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { month: shiftMonth(this.month(), n) },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** 'YYYY-MM-DD' → 'M/D' */
  protected md(d: string): string {
    return `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
  }

  protected exportCsv(): void {
    if (this.exporting()) return;
    this.exporting.set(true);
    this.invoices.refundLogCsv(this.month(), this.campus.id() ?? undefined).subscribe({
      next: (blob) => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `退費紀錄_${this.month()}.csv`;
        a.click();
        URL.revokeObjectURL(url);
        this.exporting.set(false);
      },
      error: () => {
        this.exporting.set(false);
        this.messages.add({ severity: 'error', summary: '匯出失敗', detail: '請稍後再試一次' });
      },
    });
  }

  /** 要在點擊的同一個 tick 呼叫（先開視窗再讀快照），同退費視窗的補印 */
  protected reprint(row: RefundLogRow, printer: RefundProofPrintComponent): void {
    if (!row.paymentId) return;
    printer
      .print(this.invoices.refundProof(row.invoiceId, row.paymentId), true)
      .then((r) => {
        if (r === 'blocked') this.messages.add(PRINT_BLOCKED_TOAST);
      })
      .catch(() =>
        this.messages.add({ severity: 'error', summary: '補印失敗', detail: '請稍後再試一次' }),
      );
  }

  /** 〔看待退的〕：開帳單頁同一個待退清單；退了錢回來重讀這個月 */
  protected openOverpaid(): void {
    this.dialogService
      .open(OverpaidDialogComponent, {
        width: 'var(--dlg-w-lg)',
        modal: true,
        showHeader: false,
        appendTo: this.overlay.getContainer() || 'body',
      })
      ?.onClose.subscribe((result: OverpaidDialogResult | undefined) => {
        if (result?.changed) this.load();
      });
  }
}
