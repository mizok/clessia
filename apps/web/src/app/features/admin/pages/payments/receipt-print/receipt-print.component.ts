import { Component, computed, inject, input, viewChild, type ElementRef } from '@angular/core';
import { DecimalPipe } from '@angular/common';

import { SystemClockService } from '@core/system-clock.service';
import { PAYMENT_METHOD_LABELS, type Invoice } from '@core/invoices.service';

import { outstanding, receiptNoOf } from '../payments.util';
import { printDoc } from '../print-doc';

/**
 * 收據的紙本版面（藏著，`print()` 搬到獨立視窗印）。帳單詳情與收款結果畫面（#2621 C-46）共用。
 * 用 host 的 hidden 而不是 display:none 的 class —— importNode 搬的是裡面那層，屬性不跟過去。
 */
@Component({
  selector: 'app-receipt-print',
  imports: [DecimalPipe],
  templateUrl: './receipt-print.component.html',
  host: { hidden: '', 'aria-hidden': 'true' },
})
export class ReceiptPrintComponent {
  readonly invoice = input.required<Invoice>();

  protected readonly PAYMENT_METHOD_LABELS = PAYMENT_METHOD_LABELS;
  protected readonly today = inject(SystemClockService).todayTaipei;
  protected readonly receiptNo = computed(() => receiptNoOf(this.invoice()));
  protected readonly outstandingAmount = computed(() => outstanding(this.invoice()));
  private readonly area = viewChild.required<ElementRef<HTMLElement>>('area');

  /** 回 false＝彈出視窗被擋；要在點擊的同一個 tick 呼叫 */
  print(): boolean {
    return printDoc(this.area().nativeElement, `收據 — ${this.invoice().studentName ?? ''}`);
  }
}
