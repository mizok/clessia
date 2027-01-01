import {
  ChangeDetectorRef,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { MessageService } from 'primeng/api';
import { firstValueFrom } from 'rxjs';

import { SystemClockService } from '@core/system-clock.service';
import {
  InvoicesService,
  PAYMENT_METHOD_LABELS,
  invoiceItemDescription,
  invoiceItemLabel,
  type Invoice,
  type InvoiceItem,
  type ReceiptInfo,
} from '@core/invoices.service';
import { signedAmount } from '@shared/utils/signed-amount.util';

import { headerMissing, outstanding, periodSpan, periodText, receiptNoOf } from '../payments.util';
import { PrintHeaderComponent } from '../print-header/print-header.component';
import { fillPrintWindow, openPrintWindow } from '../print-doc';

/**
 * 收據的紙本版面（藏著，`print()` 搬到獨立視窗印）。帳單詳情與收款結果畫面（#2621 C-46）共用。
 * 用 host 的 hidden 而不是 display:none 的 class —— importNode 搬的是裡面那層，屬性不跟過去。
 *
 * 照《短期補習班設立及管理準則》第 23 條載明（#3506）：抬頭與修業期間按下去才向伺服器讀，
 * 明細與收款用畫面手上的帳單。收款備註是內部的，不印。
 */
@Component({
  selector: 'app-receipt-print',
  imports: [DecimalPipe, PrintHeaderComponent],
  templateUrl: './receipt-print.component.html',
  host: { hidden: '', 'aria-hidden': 'true' },
})
export class ReceiptPrintComponent {
  readonly invoice = input.required<Invoice>();

  protected readonly PAYMENT_METHOD_LABELS = PAYMENT_METHOD_LABELS;
  protected readonly invoiceItemLabel = invoiceItemLabel;
  protected readonly signedAmount = signedAmount;
  protected readonly today = inject(SystemClockService).todayTaipei;
  protected readonly info = signal<ReceiptInfo | null>(null);
  protected readonly receiptNo = computed(() => receiptNoOf(this.invoice()));
  protected readonly outstandingAmount = computed(() => outstanding(this.invoice()));
  protected readonly span = computed(() => periodSpan(this.info()?.periods ?? []));
  private readonly service = inject(InvoicesService);
  private readonly messages = inject(MessageService);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly destroyRef = inject(DestroyRef);
  private readonly area = viewChild.required<ElementRef<HTMLElement>>('area');

  /** 班名 · 期名（起訖）；同繳費通知單的寫法，多了起訖 */
  protected describe(item: InvoiceItem): string {
    const text = invoiceItemDescription(item) ?? '';
    const period = this.info()?.periods.find((p) => p.itemId === item.id);
    return period ? `${text}（${periodText(period)}）` : text;
  }

  /**
   * 回 false＝彈出視窗被擋，呼叫端提示；要在點擊的同一個 tick 呼叫（先開視窗再讀）。
   * 讀失敗、分校資料沒填，這裡自己提示。`remind`：一次印好幾張時只有第一張提示沒填
   */
  print(remind = true): boolean {
    const win = openPrintWindow();
    if (!win) return false;
    void this.fill(win, remind);
    return true;
  }

  private async fill(win: Window, remind: boolean): Promise<void> {
    try {
      const info = await firstValueFrom(this.service.receipt(this.invoice().id));
      // 讀到之前視窗就關了：紙本節點不會再更新，寧可請他再按一次，不印出空的
      if (this.destroyRef.destroyed) throw new Error('destroyed');
      this.info.set(info);
      this.cdr.detectChanges();
      fillPrintWindow(win, this.area().nativeElement, `收據 — ${this.invoice().studentName ?? ''}`);
      const missing = headerMissing(info.header);
      if (remind && missing.length > 0) {
        this.messages.add({
          severity: 'warn',
          summary: `收據上沒有${missing.join('、')}`,
          detail: `到「系統設定」的「分校」，編輯「${info.header.campusName}」填上，之後印的就會有`,
          life: 8000,
        });
      }
    } catch {
      win.close();
      this.messages.add({
        severity: 'error',
        summary: '印不出收據',
        detail: '收款已經記好了，不用重記。到帳單詳情再按一次〔列印收據〕',
      });
    }
  }
}
