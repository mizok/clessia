import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type { HttpErrorResponse } from '@angular/common/http';
import { ButtonModule } from 'primeng/button';
import { MessageService } from 'primeng/api';

import { InvoicesService, type InvoiceParentReport } from '@core/invoices.service';
import { parentReportBlock } from '../payments.util';

/**
 * 家長「我已轉帳」回報那一塊（R5-7）：收款對話框與帳單詳情共用。
 * 回報不等於收款 —— 這裡只給兩條路：對到了就帶進收款（`apply`），沒對到就標「沒收到」（家長會看到、可以再報）。
 * 「沒收到」要再確認一次，確認句寫在塊內（不疊第三層 dialog，同作廢面板）。
 */
@Component({
  selector: 'app-parent-report-block',
  imports: [ButtonModule],
  templateUrl: './parent-report-block.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ParentReportBlockComponent {
  private readonly service = inject(InvoicesService);
  private readonly messageService = inject(MessageService);

  readonly invoiceId = input.required<string>();
  readonly report = input.required<InvoiceParentReport>();
  /** 主鈕字：收款對話框「帶入」、詳情「收款」 */
  readonly applyLabel = input.required<string>();
  /** 收款對話框已帶入 */
  readonly applied = input(false);
  readonly apply = output<void>();
  readonly unapply = output<void>();
  /** 標成沒收到了（或已被別人處理）：呼叫端把回報拿掉、讓列表重讀 */
  readonly dismissed = output<void>();

  protected readonly text = computed(() => parentReportBlock(this.report()));
  protected readonly confirming = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  protected dismiss(): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    this.service.dismissReport(this.invoiceId(), this.report().id).subscribe({
      next: () => {
        this.busy.set(false);
        this.messageService.add({ severity: 'success', summary: '已標成沒收到' });
        this.dismissed.emit();
      },
      error: (err: HttpErrorResponse) => {
        this.busy.set(false);
        if ((err.error as { code?: string } | null)?.code === 'REPORT_RESOLVED') {
          // 另一台櫃台先收了款或標過了
          this.messageService.add({ severity: 'info', summary: '這筆回報已經有人處理了' });
          this.dismissed.emit();
          return;
        }
        this.error.set('沒有標成功，請再試一次');
      },
    });
  }
}
