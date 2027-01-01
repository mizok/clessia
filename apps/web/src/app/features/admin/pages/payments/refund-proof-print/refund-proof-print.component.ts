import {
  ChangeDetectorRef,
  Component,
  inject,
  signal,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { firstValueFrom, type Observable } from 'rxjs';

import { SystemClockService } from '@core/system-clock.service';
import {
  PAYMENT_METHOD_LABELS,
  type PaymentMethod,
  type RefundProof,
} from '@core/invoices.service';

import { PrintHeaderComponent } from '../print-header/print-header.component';
import { fillPrintWindow, openPrintWindow } from '../print-doc';

/**
 * 退費證明的紙本（#3505；藏著，印的時候搬到獨立視窗，同 receipt-print）。
 * 為什麼退全讀退費當下存的快照，正本與補印一字不差（抬頭是分校現在的設定，跟收據共用，#3506）；補印多寫「補印」＋今天。
 * 轉帳退的不印簽收欄。紙上不出現「折讓」。
 */
@Component({
  selector: 'app-refund-proof-print',
  imports: [DecimalPipe, PrintHeaderComponent],
  templateUrl: './refund-proof-print.component.html',
  host: { hidden: '', 'aria-hidden': 'true' },
})
export class RefundProofPrintComponent {
  protected readonly PAYMENT_METHOD_LABELS = PAYMENT_METHOD_LABELS;
  protected readonly today = inject(SystemClockService).todayTaipei;
  protected readonly proof = signal<RefundProof | null>(null);
  protected readonly reprint = signal(false);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly area = viewChild.required<ElementRef<HTMLElement>>('area');

  protected method(m: string): string {
    return PAYMENT_METHOD_LABELS[m as PaymentMethod] ?? m;
  }

  /** 'YYYY-MM-DD…' → 'M/D' */
  protected md(d: string): string {
    return `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
  }

  /**
   * 要在點擊的同一個 tick 呼叫（先開視窗再讀）。回 'blocked'＝彈出視窗被擋；讀失敗丟例外（視窗已關）。
   */
  async print(load: Observable<RefundProof>, reprint: boolean): Promise<'done' | 'blocked'> {
    const win = openPrintWindow();
    if (!win) return 'blocked';
    try {
      const proof = await firstValueFrom(load);
      this.proof.set(proof);
      this.reprint.set(reprint);
      this.cdr.detectChanges();
      fillPrintWindow(win, this.area().nativeElement, `退費證明 第 ${proof.receiptNo} 號`);
      return 'done';
    } catch (err) {
      win.close();
      throw err;
    }
  }
}
