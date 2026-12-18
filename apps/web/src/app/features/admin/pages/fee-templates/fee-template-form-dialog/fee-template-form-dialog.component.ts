import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { ButtonModule } from 'primeng/button';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { SelectModule } from 'primeng/select';
import { SelectButtonModule } from 'primeng/selectbutton';
import { MessageService } from 'primeng/api';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import {
  BILLING_MODE_LABELS,
  FeeTemplatesService,
  type BillingMode,
  type FeeTemplate,
} from '@core/fee-templates.service';
import { BillingCalendarsService, type BillingCalendar } from '@core/billing-calendars.service';

/**
 * 價目表表單。**沒有折扣欄位** —— 那是 billing-rules 規則 2 的刻意決定，不是漏掉的。
 * 實際談定的金額寫在每筆報名的 `agreedAmount` 上。
 *
 * **期繳方案必選一個期制**（billing-rules 規則 1「期制」）：報名的期制＝它方案的期制，期 run 靠它挑報名。
 * 選單只列啟用中的期制（編輯時原本的期制就算停用了也留著）；有報名在用時換期制，API 回 409，訊息顯示在欄下。
 *
 * **堂數包方案要填幾堂**（#2945）：公開報名頁寫「6,000 元／12 堂」，報名時帶入當購買堂數（可改）。
 */
@Component({
  selector: 'app-fee-template-form-dialog',
  standalone: true,
  imports: [
    DialogFrameComponent,
    FormsModule,
    ButtonModule,
    InputTextModule,
    InputNumberModule,
    SelectModule,
    SelectButtonModule,
  ],
  templateUrl: './fee-template-form-dialog.component.html',
})
export class FeeTemplateFormDialogComponent {
  private readonly service = inject(FeeTemplatesService);
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig);
  private readonly calendarsService = inject(BillingCalendarsService);

  protected readonly template = signal<FeeTemplate | null>(this.config.data?.template ?? null);
  protected readonly isEditing = computed(() => this.template() !== null);
  protected readonly saving = signal(false);

  protected readonly billingModeOptions = (Object.keys(BILLING_MODE_LABELS) as BillingMode[]).map(
    (value) => ({ value, label: BILLING_MODE_LABELS[value] }),
  );

  /** 啟用用兩個選項（A6 F6）：看得到兩種結果，不是一個要猜開關方向的 toggle */
  protected readonly activeOptions = [
    { label: '啟用', value: true },
    { label: '停用', value: false },
  ];

  private readonly calendars = signal<BillingCalendar[]>([]);
  protected readonly calendarOptions = computed(() =>
    this.calendars().filter((c) => c.isActive || c.id === this.template()?.calendarId),
  );
  /** 期制欄下的錯誤（沒選、在用不能換、停用） */
  protected readonly calendarError = signal<string | null>(null);
  /** 堂數欄下的錯誤 */
  protected readonly sessionCountError = signal<string | null>(null);

  constructor() {
    this.calendarsService.list().subscribe({
      next: (res) => this.calendars.set(res.data),
      error: () => this.calendarError.set('讀不到期制，請關掉再開一次'),
    });
  }

  protected readonly form = signal({
    name: this.template()?.name ?? '',
    billingMode: (this.template()?.billingMode ?? 'monthly') as BillingMode,
    calendarId: this.template()?.calendarId ?? null,
    sessionCount: this.template()?.sessionCount ?? null,
    amount: this.template()?.amount ?? 0,
    isActive: this.template()?.isActive ?? true,
  });

  protected update<K extends keyof ReturnType<typeof this.form>>(
    field: K,
    value: ReturnType<typeof this.form>[K],
  ): void {
    this.form.update((f) => ({ ...f, [field]: value }));
    if (field === 'billingMode' || field === 'calendarId') this.calendarError.set(null);
    if (field === 'billingMode' || field === 'sessionCount') this.sessionCountError.set(null);
  }

  protected save(): void {
    const form = this.form();
    const name = form.name.trim();

    if (!name) {
      this.messageService.add({
        severity: 'warn',
        summary: '請填寫方案名稱',
        detail: '方案名稱為必填欄位',
      });
      return;
    }

    // 台幣沒有小數 —— 後端收的是整數，這裡先取整免得送出 4500.0000001
    const amount = Math.round(form.amount ?? 0);
    if (amount < 0) {
      this.messageService.add({
        severity: 'warn',
        summary: '金額不能是負數',
        detail: '請重新輸入',
      });
      return;
    }

    const isPeriod = form.billingMode === 'period';
    if (isPeriod && !form.calendarId) {
      this.calendarError.set('期繳方案要選一個期制');
      return;
    }
    const isPack = form.billingMode === 'session_pack';
    if (isPack && !(Number.isInteger(form.sessionCount) && form.sessionCount! >= 1)) {
      this.sessionCountError.set('堂數包方案要填幾堂');
      return;
    }

    this.saving.set(true);
    const payload = {
      name,
      billingMode: form.billingMode,
      amount,
      isActive: form.isActive,
      // 非期繳一律送 null：從期繳改成月繳時期制跟著清掉
      calendarId: isPeriod ? form.calendarId : null,
      // 非堂數包一律送 null：從堂數包改成月繳時堂數跟著清掉
      sessionCount: isPack ? form.sessionCount : null,
    };
    const request = this.isEditing()
      ? this.service.update(this.template()!.id, payload)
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
        const code = err.error?.code as string | undefined;
        if (code?.startsWith('CALENDAR_')) {
          this.calendarError.set(err.error.error);
          this.saving.set(false);
          return;
        }
        if (code?.startsWith('SESSION_COUNT_')) {
          this.sessionCountError.set(err.error.error);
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
