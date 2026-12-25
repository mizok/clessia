import { Component, inject, signal } from '@angular/core';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { WithdrawalFormComponent } from './withdrawal-form.component';
import type { WithdrawalQuote } from './withdrawal-quote';

/** 退班視窗（R23，#3300）：班級名單、報名管理、學生頁三處開同一個 */
@Component({
  selector: 'app-withdraw-dialog',
  imports: [DialogFrameComponent, WithdrawalFormComponent],
  template: `
    <app-dialog-frame title="退班" (closed)="ref.close()">
      <app-withdrawal-form #form [quote]="quote" [(reason)]="reason" />
      <ng-container dialogFoot>
        @if (form.totalText(); as total) {
          <p
            class="form-dialog__why m-0 mr-auto text-base font-semibold text-zinc-900"
            data-testid="withdraw-total"
            aria-live="polite"
          >
            {{ total }}
          </p>
        }
        @if (quote.scheduled) {
          <button
            type="button"
            class="mr-auto min-h-11"
            [class]="buttonClass + ' border-zinc-300 bg-white hover:bg-zinc-50'"
            (click)="ref.close()"
          >
            取消預定
          </button>
        }
        <button
          type="button"
          class="min-h-11"
          [class]="buttonClass + ' border-zinc-300 bg-white hover:bg-zinc-50'"
          (click)="ref.close()"
        >
          {{ quote.scheduled ? '關閉' : '取消' }}
        </button>
        <button
          type="button"
          class="min-h-11"
          [class]="buttonClass + ' ' + primaryClass"
          [disabled]="!reason().trim() || !!form.missing()"
          (click)="ref.close()"
        >
          {{ !form.planned() ? '退班' : quote.scheduled ? '改日期' : '預定退班' }}
        </button>
      </ng-container>
    </app-dialog-frame>
  `,
})
export class WithdrawDialogComponent {
  protected readonly ref = inject(DynamicDialogRef);
  protected readonly quote = inject(DynamicDialogConfig).data.quote as WithdrawalQuote;
  protected readonly reason = signal('');
  protected readonly buttonClass =
    'inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid px-4 text-md font-semibold whitespace-nowrap text-zinc-900 wide:h-9';
  protected readonly primaryClass =
    'border-accent-vivid bg-accent-vivid hover:bg-accent-vivid-2 disabled:cursor-not-allowed disabled:opacity-55';
}
