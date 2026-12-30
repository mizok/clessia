import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ButtonModule } from 'primeng/button';
import { DialogService, DynamicDialogRef } from 'primeng/dynamicdialog';
import { ProgressSpinnerModule } from 'primeng/progressspinner';

import { CampusContextService } from '@core/campus-context.service';
import { ClassSettlementsService } from '@core/class-settlements.service';
import {
  InvoicesService,
  WITHDRAW_KEPT_TEXT,
  type Invoice,
  type OverpaidRow,
} from '@core/invoices.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';

import { RefundDialogComponent } from '../refund-dialog/refund-dialog.component';

/** 關窗回報有沒有動過（退了或決定不退）：動過 → 帳單頁重讀列表與待辦數字 */
export interface OverpaidDialogResult {
  readonly changed: boolean;
}

/**
 * 待退清單（#3477 PR2）：沒作廢、已繳比應繳多的帳單。〔退費〕開退費視窗（原因預選「退多繳的」），
 * 〔決定不退〕在列內寫原因（家長看不到）。退完或決定不退就從清單拿掉；多繳金額變了會再出現（後端判）。
 * 跟帳單頁待辦列的數字是同一支查詢（`overpaidQueue`）、同一個分校範圍。
 */
@Component({
  selector: 'app-overpaid-dialog',
  imports: [
    ButtonModule,
    DialogFrameComponent,
    FormsModule,
    LoadFailedComponent,
    ProgressSpinnerModule,
    RouterLink,
  ],
  templateUrl: './overpaid-dialog.component.html',
  // 退費視窗從這裡開；元件層提供，跟帳單頁的 DialogService 分開（同 uninvoiced-dialog）
  providers: [DialogService],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OverpaidDialogComponent {
  private readonly service = inject(InvoicesService);
  private readonly campusCtx = inject(CampusContextService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly dialogService = inject(DialogService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly keptText = WITHDRAW_KEPT_TEXT;
  protected readonly loading = signal(true);
  protected readonly failed = signal(false);
  protected readonly rows = signal<OverpaidRow[]>([]);
  /** 正在寫「決定不退」原因的那張 */
  protected readonly keeping = signal<string | null>(null);
  protected readonly note = signal('');
  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);
  /** 班結束了、應繳還沒決定的帳單（#3404）：現在退的只是原本多繳的那筆。讀不到就不寫 */
  protected readonly undecided = signal<ReadonlyMap<string, string>>(new Map());
  protected readonly classSettlePath = RoutesCatalog.ADMIN_CLASS_SETTLE.absolutePath;
  private changed = false;

  constructor() {
    this.load();
    inject(ClassSettlementsService)
      .undecidedInvoices()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((ids) => this.undecided.set(ids));
  }

  protected load(): void {
    this.failed.set(false);
    this.loading.set(true);
    this.service
      .overpaidQueue(this.campusCtx.id() ?? undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          this.rows.set(rows);
          this.loading.set(false);
        },
        error: () => {
          this.failed.set(true);
          this.loading.set(false);
        },
      });
  }

  protected money(n: number): string {
    return `${n.toLocaleString('en-US')} 元`;
  }

  protected refund(row: OverpaidRow): void {
    this.keeping.set(null);
    this.dialogService
      .open(RefundDialogComponent, {
        header: '退費',
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: 'body',
        data: { invoice: { id: row.invoiceId } as Invoice },
      })
      ?.onClose.subscribe((result: unknown) => {
        if (!result) return;
        this.changed = true;
        this.load();
      });
  }

  protected startKeep(row: OverpaidRow): void {
    this.error.set(null);
    this.note.set('');
    this.keeping.set(row.invoiceId);
  }

  protected confirmKeep(row: OverpaidRow): void {
    const note = this.note().trim();
    if (!note) return;
    this.saving.set(true);
    this.error.set(null);
    this.service
      .keepOverpaid(row.invoiceId, { note, expected: { total: row.total, netPaid: row.netPaid } })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.keeping.set(null);
          this.changed = true;
          this.load();
        },
        error: (err: { error?: { error?: string } }) => {
          this.saving.set(false);
          this.error.set(err.error?.error ?? '沒有記下來，請再試一次');
          // 帳單剛被改過：重讀，數字換成現在的
          this.changed = true;
          this.load();
        },
      });
  }

  protected close(): void {
    this.ref.close({ changed: this.changed } satisfies OverpaidDialogResult);
  }
}
