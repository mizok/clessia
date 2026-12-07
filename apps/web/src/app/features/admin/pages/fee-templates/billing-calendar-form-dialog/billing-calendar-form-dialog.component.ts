import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { InputTextModule } from 'primeng/inputtext';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';

import { BillingCalendarsService, type BillingCalendar } from '@core/billing-calendars.service';

/**
 * 期制表單：名稱＋說明。期制是一組不重疊的期（billing-rules 規則 1「期制」）；
 * 停用／啟用在列的「⋯」選單，不在這裡。名稱同機構不得重複（409 顯示在名稱欄下）。
 */
@Component({
  selector: 'app-billing-calendar-form-dialog',
  imports: [DialogFrameComponent, FormsModule, InputTextModule],
  templateUrl: './billing-calendar-form-dialog.component.html',
})
export class BillingCalendarFormDialogComponent {
  private readonly service = inject(BillingCalendarsService);
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig);

  protected readonly calendar = signal<BillingCalendar | null>(this.config.data?.calendar ?? null);
  protected readonly isEditing = computed(() => this.calendar() !== null);
  protected readonly saving = signal(false);
  protected readonly name = signal(this.calendar()?.name ?? '');
  protected readonly description = signal(this.calendar()?.description ?? '');
  /** 名稱欄下的錯誤（空白、同名） */
  protected readonly nameError = signal<string | null>(null);

  protected save(): void {
    if (this.saving()) return;
    const name = this.name().trim();
    if (!name) {
      this.nameError.set('請填期制名稱');
      return;
    }
    this.nameError.set(null);
    this.saving.set(true);
    const payload = { name, description: this.description().trim() || null };
    const request = this.isEditing()
      ? this.service.update(this.calendar()!.id, payload)
      : this.service.create(payload);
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
        this.saving.set(false);
        if (err.error?.code === 'DUPLICATE') {
          this.nameError.set(err.error.error);
          return;
        }
        this.messageService.add({
          severity: 'error',
          summary: this.isEditing() ? '更新失敗' : '新增失敗',
          detail: err.error?.error || '請稍後再試',
        });
      },
    });
  }

  protected cancel(): void {
    this.ref.close();
  }
}
