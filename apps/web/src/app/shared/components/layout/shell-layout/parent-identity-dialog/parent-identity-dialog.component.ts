import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, signal } from '@angular/core';
import { MessageService } from 'primeng/api';
import { DynamicDialogRef } from 'primeng/dynamicdialog';
import { AuthService } from '@core/auth.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';

/** 關窗時交回殼層的：`opened`＝已開啟；`settings`＝要去個人設定補手機；undefined＝取消 */
export type ParentIdentityDialogResult = 'opened' | 'settings' | undefined;

/**
 * 「開啟家長身分」（計畫席 12-05，擁有者看過模型圖）：帳戶選單「切換身分」底下那一列開這支。
 * 姓名、手機都是人員資料上的、唯讀 —— 家長的手機是比對報名與通知的鍵，一人一支，不另填。
 * 人員資料沒有手機時不給開啟，改成一句話＋「去個人設定」。寫入走 `AuthService.openParentIdentity`。
 */
@Component({
  selector: 'app-parent-identity-dialog',
  imports: [DialogFrameComponent],
  templateUrl: './parent-identity-dialog.component.html',
})
export class ParentIdentityDialogComponent {
  private readonly ref = inject(DynamicDialogRef);
  private readonly auth = inject(AuthService);
  private readonly messages = inject(MessageService);

  protected readonly name = this.auth.profile()?.display_name ?? '';
  protected readonly phone = this.auth.profile()?.phone ?? null;
  protected readonly saving = signal(false);

  protected async confirm(): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      await this.auth.openParentIdentity();
      this.messages.add({ severity: 'success', summary: '家長身分已開啟' });
      this.close('opened');
    } catch (err) {
      const server =
        err instanceof HttpErrorResponse ? (err.error?.error as string | undefined) : undefined;
      this.messages.add({
        severity: 'error',
        summary: '家長身分沒有開啟',
        detail: server ?? '可能是連線問題，請再試一次',
      });
      this.saving.set(false);
    }
  }

  protected close(result?: ParentIdentityDialogResult): void {
    this.ref.close(result);
  }
}
