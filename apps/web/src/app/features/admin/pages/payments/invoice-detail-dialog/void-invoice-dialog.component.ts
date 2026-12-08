import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { TextareaModule } from 'primeng/textarea';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { InvoicesService, type Invoice } from '@core/invoices.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';

/**
 * 作廢確認（#898）：疊在帳單詳情上的確認對話框。淨額歸零才能作廢（後端另有一層），
 * 沒歸零就把原因與下一步（先記退款）寫出來並讓確認鈕停用。成功關閉時回整張新帳單。
 */
@Component({
  selector: 'app-void-invoice-dialog',
  standalone: true,
  imports: [DialogFrameComponent, ButtonModule, TextareaModule, FormsModule],
  template: `
    <app-dialog-frame title="作廢這張帳單？" (closed)="cancel()">
      <div class="flex flex-col gap-3">
        <p class="m-0 text-base text-zinc-700">作廢後不能修改、不能收款，不可撤銷。</p>
        @if (blocked(); as why) {
          <p class="m-0 text-sm text-error-700" data-testid="void-blocked">{{ why }}</p>
        } @else if (mealItemCount() > 0) {
          <p class="m-0 text-sm text-zinc-700">
            這張帳單的餐費會回到未結算，下次帳務作業會重新計入。
          </p>
        }
        <label class="text-sm font-medium text-zinc-900" for="invoice-void-reason"
          >作廢原因（必填）</label
        >
        <textarea
          id="invoice-void-reason"
          class="w-full"
          pTextarea
          rows="2"
          maxlength="500"
          placeholder="例如：開錯月份、重複開帳"
          [ngModel]="reason()"
          (ngModelChange)="reason.set($event)"
        ></textarea>
        @if (error()) {
          <p class="m-0 text-sm text-error-700" role="alert">{{ error() }}</p>
        }
      </div>
      <ng-container dialogFoot>
        <p-button label="取消" [text]="true" severity="secondary" (onClick)="cancel()" />
        <p-button
          label="確認作廢"
          severity="danger"
          data-testid="void-confirm"
          [loading]="voiding()"
          [disabled]="!canConfirm()"
          (onClick)="confirm()"
        />
      </ng-container>
    </app-dialog-frame>
  `,
})
export class VoidInvoiceDialogComponent {
  private readonly service = inject(InvoicesService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly invoice = inject(DynamicDialogConfig).data.invoice as Invoice;

  protected readonly reason = signal('');
  protected readonly voiding = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly mealItemCount = computed(
    () => this.invoice.items.filter((item) => item.type === 'meal').length,
  );
  /** 淨額不是 0 就不能作廢：給下一步，不只說不行 */
  protected readonly blocked = computed(() => {
    const net = this.invoice.netPaid;
    if (net > 0) {
      return `已收淨額 ${net.toLocaleString('en-US')} 元 —— 先記一筆退款把淨額歸零，才能作廢。`;
    }
    if (net < 0) {
      return `退款比收款多 ${(-net).toLocaleString('en-US')} 元 —— 淨額要歸零才能作廢。`;
    }
    // 後端 409 留著當第二道；這裡先判，確認鈕一開始就是停用的
    if (this.invoice.items.some((item) => item.type === 'session_pack')) {
      return '這張帳單連到堂數包，先處理堂數包才能作廢';
    }
    return null;
  });
  protected readonly canConfirm = computed(() => !this.blocked() && this.reason().trim() !== '');

  protected cancel(): void {
    this.ref.close();
  }

  protected confirm(): void {
    if (!this.canConfirm() || this.voiding()) return;
    this.voiding.set(true);
    this.error.set(null);
    this.service.voidInvoice(this.invoice.id, this.reason().trim()).subscribe({
      next: (res) => this.ref.close(res.data),
      // 409 的訊息是後端寫好的完整句子（淨額、堂數包、已作廢），原樣顯示
      error: (err) => {
        this.error.set(err.error?.error || '作廢失敗，請稍後再試');
        this.voiding.set(false);
      },
    });
  }
}
