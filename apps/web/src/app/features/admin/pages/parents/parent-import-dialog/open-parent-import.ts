import { inject } from '@angular/core';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { OverlayContainerService } from '@core/overlay-container.service';
import { ParentsService } from '@core/parents.service';
import { LoginLinkDialogComponent } from '@shared/components/login-link-dialog/login-link-dialog.component';
import { loginLinkErrorDetail } from '@shared/utils/login-link-error.util';
import { ParentDetailDialogComponent } from '../parent-detail-dialog/parent-detail-dialog.component';
import { ParentImportDialogComponent } from './parent-import-dialog.component';

/**
 * 「匯入學生與家長」入口（易用性策略 A，擁有者 12-10）：學生頁與家長頁同一顆、同一個對話框。
 * 開窗端只給「匯入成功要重抓什麼」；結果頁點家長名字開詳情、〔登入連結〕直接產生，兩頁一樣。
 *
 * 要在注入環境裡呼叫（欄位初始化），而且頁面要 `providers: [DialogService]`。
 */
export function injectOpenParentImport(): (onImported: () => void) => void {
  const dialogService = inject(DialogService);
  const overlay = inject(OverlayContainerService);
  const parents = inject(ParentsService);
  const messages = inject(MessageService);
  const appendTo = () => overlay.getContainer() || 'body';

  const loginLinkFailed = (err: unknown) =>
    messages.add({
      severity: 'error',
      summary: '產生失敗',
      detail: loginLinkErrorDetail(err, '家長'),
    });

  return (onImported) => {
    // #1007：匯入**成功的當下**就刷新，不等關閉時的回傳值 —— 關窗的路不只「完成」一條
    dialogService.open(ParentImportDialogComponent, {
      header: '匯入學生與家長',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: appendTo(),
      data: {
        onImported,
        // #2849：結果頁每位家長點名字看詳情、〔登入連結〕直接產生（不用回列表一個個找）
        openParent: (p: { id: string; name: string }) =>
          dialogService.open(ParentDetailDialogComponent, {
            header: p.name,
            width: 'var(--dlg-w-md)',
            modal: true,
            showHeader: false,
            appendTo: appendTo(),
            data: { parentId: p.id },
          }),
        issueLoginLink: (p: { id: string; name: string }) =>
          parents.get(p.id).subscribe({
            next: (res) => {
              const userId = res.data.userId;
              if (!userId) {
                messages.add({
                  severity: 'warn',
                  summary: '無法產生',
                  detail: '這位家長還沒有帳號，無法產生連結',
                });
                return;
              }
              parents.createLoginLink(userId).subscribe({
                next: (link) =>
                  dialogService.open(LoginLinkDialogComponent, {
                    width: '480px',
                    modal: true,
                    showHeader: false,
                    appendTo: appendTo(),
                    data: { loginUrl: link.url, personName: res.data.name },
                  }),
                error: loginLinkFailed,
              });
            },
            error: loginLinkFailed,
          }),
      },
    });
  };
}
