import { Component, computed, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import {
  AuthProvidersService,
  PROVIDER_NAMES,
  isLineInAppBrowser,
} from '@core/auth-providers.service';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { LoginButtonsComponent } from './login-buttons.component';
import { oauthErrorFor } from './oauth-error';

@Component({
  selector: 'app-login',
  imports: [InlineNoticeComponent, LoginButtonsComponent],
  templateUrl: './login.component.html',
  // 桌機在白面裡垂直置中；手機表單面從返回列下方開始排（A6），不撐滿高度，否則多出一截空捲動
  host: {
    class:
      'flex min-h-full items-center justify-center max-[1024px]:min-h-0 max-[1024px]:items-start',
  },
})
export class LoginComponent {
  private readonly route = inject(ActivatedRoute);
  protected readonly error = signal<string | null>(null);
  /** 這個部署掛了哪些（#1842：不寫死） */
  protected readonly providers = inject(AuthProvidersService).providers;
  /** 「LINE 或 Google」—— 依清單組字，不點名沒掛的 */
  protected readonly providerNames = computed(() =>
    this.providers()
      .map((p) => PROVIDER_NAMES[p])
      .join(' 或 '),
  );
  /** 未登記的人需要「怎麼被登記」，不是「再試一次」也不是一條連到空殼頁的連結（#694） */
  protected readonly showRegisterHint = signal(false);
  /**
   * guard 判斷 `/api/me` 是暫時性錯誤（5xx、斷線）而不是真的未登入時，
   * 會帶 `?reason=connection-error` 把人導來這裡（見 auth.guard.ts）。
   * 這種情況不是「登入失敗」，是「不知道」——訊息跟一般未登入不同，且要給重試。
   */
  protected readonly showRetry = signal(false);

  constructor() {
    // OAuth 的失敗是被導回來時寫在網址上的，不是函式回傳值
    const query = this.route.snapshot.queryParamMap;
    const oauthError = oauthErrorFor(
      query.get('error'),
      query.get('provider'),
      this.providers(),
      isLineInAppBrowser(),
    );
    if (oauthError) {
      this.error.set(oauthError.message);
      this.showRegisterHint.set(oauthError.showRegisterHint);
    }

    if (this.route.snapshot.queryParamMap.get('reason') === 'connection-error') {
      this.error.set('連線異常，請重試。若持續發生請聯繫補習班。');
      this.showRetry.set(true);
    }
  }

  /** 重新整理讓 AuthService 重跑一次 /api/me —— 通常是後端偶發性的 5xx，重試就好 */
  protected retry(): void {
    window.location.reload();
  }
}
