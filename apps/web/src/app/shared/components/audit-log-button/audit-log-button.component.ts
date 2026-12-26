import { ChangeDetectionStrategy, Component, inject, output } from '@angular/core';

import { AuthService } from '@core/auth.service';

/** 讀操作紀錄要的權限；`/api/audit-logs` 整支用這個擋（api `index.ts` 的 mount） */
export const AUDIT_LOG_PERMISSION = 'view_reports';

/**
 * 全站「操作紀錄」的入口（#2006，使用者 10-23「開啟它們的按鈕也統一」）：工具列的時鐘鈕。
 * A6 `tbar__icon` 是純圖示；#2651 H10 起帶字（桌機「操作紀錄」、手機「紀錄」，R5 有列）。
 * 手機也在（不收進「⋯」、不佔底部托盤）。彈窗一律 `audit-log-dialog`，各頁自己開：
 *
 * ```html
 * <app-audit-log-button (opened)="openAuditLog()" />
 * ```
 *
 * 沒有權限的人不渲染（#3394，原本點開是 403）；收進「⋯」的那份由各頁用 `AUDIT_LOG_PERMISSION` 判斷。
 *
 * 用 `opened` 而不是在宿主上綁 `(click)`：宿主不是按鈕，綁在它上面會被觸控尺寸 gate 當成
 * 沒有高度下限的可點元素（它本來也不該是點擊目標，真正的目標是裡面那顆 44／40 的鈕）。
 */
@Component({
  selector: 'app-audit-log-button',
  templateUrl: './audit-log-button.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
})
export class AuditLogButtonComponent {
  protected readonly allowed = inject(AuthService).hasPermission(AUDIT_LOG_PERMISSION);
  readonly opened = output<void>();
}
