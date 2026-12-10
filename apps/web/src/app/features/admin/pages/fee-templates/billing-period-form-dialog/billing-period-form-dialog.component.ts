import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { ButtonModule } from 'primeng/button';
import { DatePickerModule } from 'primeng/datepicker';
import { InputTextModule } from 'primeng/inputtext';
import { MessageService } from 'primeng/api';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { BillingPeriodsService, type BillingPeriod } from '@core/billing-periods.service';
import type { BillingCalendar } from '@core/billing-calendars.service';

/**
 * 收費期間表單。期一定屬於一個期制（從期制的章裡開；編輯時沿用、不能換）。
 *
 * 前端只驗結束日不早於開始日；**同期制不得重疊**由 API 擋（409 `OVERLAP`，訊息說撞到哪一期），
 * 跨期制重疊在機構沒開允許時也擋（400 `CROSS_CALENDAR_OVERLAP`，訊息帶「到系統設定打開」），
 * 訊息顯示在日期欄下，不是 toast —— 要改的就是日期（billing-rules 規則 1「期制」）。
 */
@Component({
  selector: 'app-billing-period-form-dialog',
  standalone: true,
  imports: [DialogFrameComponent, FormsModule, ButtonModule, InputTextModule, DatePickerModule],
  templateUrl: './billing-period-form-dialog.component.html',
})
export class BillingPeriodFormDialogComponent {
  private readonly service = inject(BillingPeriodsService);
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig);

  protected readonly period = signal<BillingPeriod | null>(this.config.data?.period ?? null);
  protected readonly calendar = signal<BillingCalendar | null>(this.config.data?.calendar ?? null);
  /** 日期欄下的錯誤：結束日早於開始日、或跟同期制的期重疊（API 409） */
  protected readonly dateError = signal<string | null>(null);
  protected readonly isEditing = computed(() => this.period() !== null);
  protected readonly saving = signal(false);

  protected readonly form = signal({
    name: this.period()?.name ?? '',
    startDate: toDate(this.period()?.startDate),
    endDate: toDate(this.period()?.endDate),
  });

  protected update<K extends keyof ReturnType<typeof this.form>>(
    field: K,
    value: ReturnType<typeof this.form>[K],
  ): void {
    this.form.update((f) => ({ ...f, [field]: value }));
    if (field !== 'name') this.dateError.set(null);
  }

  protected save(): void {
    const form = this.form();
    const name = form.name.trim();

    if (!name || !form.startDate || !form.endDate) {
      this.messageService.add({
        severity: 'warn',
        summary: '請填完整',
        detail: '名稱、起始日、結束日都是必填',
      });
      return;
    }

    const startDate = toIsoDate(form.startDate);
    const endDate = toIsoDate(form.endDate);

    if (endDate < startDate) {
      this.dateError.set('結束日不得早於開始日');
      return;
    }

    this.saving.set(true);
    const payload = { name, startDate, endDate };
    const request = this.isEditing()
      ? this.service.update(this.period()!.id, payload)
      : this.service.create({ ...payload, calendarId: this.calendar()!.id });

    request.subscribe({
      next: (res) => {
        this.messageService.add({
          severity: 'success',
          summary: this.isEditing() ? '更新成功' : '新增成功',
          detail: `「${name}」已儲存`,
        });
        this.ref.close(res.data);
      },
      error: (err) => {
        // 同期制 409、跨期制 400（機構沒開允許，易用性第 2 線④）都是日期的問題：寫在日期欄下
        if (err.error?.code === 'OVERLAP' || err.error?.code === 'CROSS_CALENDAR_OVERLAP') {
          this.dateError.set(err.error.error);
          this.saving.set(false);
          return;
        }
        this.messageService.add({
          severity: 'error',
          summary: this.isEditing() ? '更新失敗' : '新增失敗',
          detail: err.error?.error || '請稍後再試',
        });
        this.saving.set(false);
      },
    });
  }

  protected cancel(): void {
    this.ref.close();
  }
}

function toDate(value?: string): Date | null {
  return value ? new Date(`${value}T00:00:00`) : null;
}

/** 本地時區的 YYYY-MM-DD —— `toISOString()` 會先轉 UTC，在台灣早上八點前會少一天 */
function toIsoDate(date: Date): string {
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}
