import { Component, inject } from '@angular/core';
import { ButtonModule } from 'primeng/button';
import { TooltipModule } from 'primeng/tooltip';
import { MessageService } from 'primeng/api';
import { DynamicDialogRef, DynamicDialogConfig } from 'primeng/dynamicdialog';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { QRCodeComponent } from 'angularx-qrcode';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';

/**
 * 建立帳號後顯示一次性登入連結的 QR。
 *
 * **櫃檯當場掃是綁定成功率最高的時刻** —— 家長本人在場、有真人可以帶著操作，
 * 長輩不需要看懂連結或自己完成任何步驟。錯過就得事後追。
 *
 * ⚠️ **上面那段是家長流程的理由，而這支對話框後來也被人員流程重用了**（#666 之二）：
 * 建完一個坐辦公室的職員之後跳的也是這一個，卻叫他「用自己的手機掃描」。
 * 使用者裁定**同一個能力、兩套措辭** —— 家長版一字不動，職員版換一句。
 *
 * **`audience` 預設是 `'parent'`**，所以沒傳的呼叫端（`parents.page.ts`）行為完全不變。
 *
 * 連結太長（含 token 與 callbackURL），沒有人會用手打，所以：
 * - 主要路徑是 QR
 * - 掃不到就複製連結傳給對方（不限 LINE，擁有者 12-04）
 * - 「列印」印的是含 QR 的頁面，不是印那串網址
 */
export type LoginLinkAudience = 'parent' | 'staff' | 'kiosk';

const NOTICE_BY_AUDIENCE: Record<LoginLinkAudience, string> = {
  parent: '請對方用自己的手機掃描下方 QR，登入後綁定 LINE。',
  staff: '請同仁用手機掃描綁定，或複製連結傳給他。',
  // #1127：機台是門口的平板，不是人 —— 登入後直接進打卡頁，沒有 LINE 要綁
  kiosk: '請用門口平板的相機掃描，或在平板上打開這條連結；登入後會直接進到班打卡頁。',
};

@Component({
  selector: 'app-login-link-dialog',
  standalone: true,
  imports: [
    DialogFrameComponent,
    ButtonModule,
    TooltipModule,
    QRCodeComponent,
    InlineNoticeComponent,
  ],
  templateUrl: './login-link-dialog.component.html',
})
export class LoginLinkDialogComponent {
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly config = inject(DynamicDialogConfig);

  protected readonly loginUrl = () => (this.config.data?.loginUrl ?? '') as string;
  protected readonly personName = () => (this.config.data?.personName ?? '') as string;
  /** 標題：呼叫端可講明是誰的帳號、是新建還是重發（#2924 S2 學生帳號）；沒傳維持「帳號已建立」 */
  protected readonly title = () => (this.config.data?.title ?? '帳號已建立') as string;

  /**
   * 兩套措辭只差在「要請誰做什麼」那一句。
   *
   * **後半那句不分對象**：連結會過期、只能用一次**是事實不是措辭** ——
   * 拿掉它，職員不會知道這條連結 24 小時後就沒用了。
   */
  protected readonly noticeDetail = () =>
    NOTICE_BY_AUDIENCE[(this.config.data?.audience ?? 'parent') as LoginLinkAudience] +
    '連結 24 小時內有效、只能使用一次。';

  protected onHide(): void {
    this.ref.close();
  }

  /**
   * 用瀏覽器內建的列印。原本這裡是 pdfmake 產生帳號資訊卡 —— 那在有密碼的年代合理
   * （一張可以帶走的紙），但連結只有配 QR 才有意義，而 QR 已經在畫面上了。
   * 少一個 CommonJS 依賴（pdfmake 是建置時的警告來源之一）。
   */
  protected print(): void {
    window.print();
  }

  protected copyToClipboard(text: string, label: string): void {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        this.messageService.add({
          severity: 'success',
          summary: '已複製',
          detail: `${label} 已複製到剪貼簿`,
          life: 2000,
        });
      })
      .catch(() => {
        this.messageService.add({
          severity: 'error',
          summary: '複製失敗',
          detail: '請手動選取並複製文字',
          life: 3000,
        });
      });
  }
}
