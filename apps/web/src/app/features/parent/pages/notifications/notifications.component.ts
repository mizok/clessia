import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AuthService } from '@core/auth.service';
import { PushService } from '@core/push.service';
import { RouteObj } from '@core/smart-enums/routes-catalog';
import { AnnouncementInboxComponent } from '@shared/components/announcement-inbox/announcement-inbox.component';

/**
 * 家長的通知中心 —— 收件匣本身在 `shared/components/announcement-inbox`，
 * 老師端是同一個東西（見那支的檔頭）。這一層提供頁面標題，以及推播通知設定（#1663）。
 *
 * **通知設定在個人設定頁**（`/parent/me#notify`，計畫席 12-12；之前是這頁的彈窗，#1888）：
 * 工具列一顆「通知設定：未開啟／已開啟」連過去。設定不在這頁，所以**還沒開過**（state=default）時
 * 色面句下面多一行提示＋開啟鈕，開了就消失。
 */
@Component({
  selector: 'app-notifications',
  imports: [RouterLink, AnnouncementInboxComponent],
  templateUrl: './notifications.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NotificationsComponent {
  readonly page = input.required<RouteObj>();

  protected readonly push = inject(PushService);
  private readonly auth = inject(AuthService);
  protected readonly isSelf = computed(() => this.auth.activeRole() === 'student');
  protected readonly enabling = signal(false);
  protected readonly enableFailed = signal(false);

  /** 工具列鈕上的狀態字；偵測中先不寫，免得閃一下「未開啟」 */
  protected readonly status = computed(() => {
    const s = this.push.state();
    return s === 'loading' ? null : s === 'enabled' ? '已開啟' : '未開啟';
  });

  constructor() {
    // 鈕上的狀態字與提示列要先知道這台裝置的狀態；refresh 失敗會退回 default，提示列的鈕就是重試
    void this.push.refresh().catch(() => undefined);
  }

  /** 提示列的開啟鈕 —— 要從按鈕直接呼叫（iOS 規定權限要由使用者操作觸發） */
  protected async enable(): Promise<void> {
    this.enabling.set(true);
    this.enableFailed.set(false);
    try {
      await this.push.enable();
    } catch {
      this.enableFailed.set(true);
    } finally {
      this.enabling.set(false);
    }
  }
}
