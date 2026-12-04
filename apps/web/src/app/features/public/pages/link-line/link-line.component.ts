import { Component, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AuthService } from '@core/auth.service';
import { RETURN_URL_PARAM, safeReturnUrl } from '@core/return-url';
import {
  AuthProvidersService,
  PROVIDER_NAMES,
  type ProviderId,
  isIosHomeScreenApp,
} from '@core/auth-providers.service';
import { oauthErrorFor } from '../login/oauth-error';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';

/**
 * 一次性連結兌換完就落在這裡。**點連結進來的人下一步就是綁定 LINE／Google**（#1842：依部署掛了哪些）。
 * 路由維持 `/link-line`：已經印出去、傳出去的綁定連結都導到這裡，改名會讓舊連結落空。
 *
 * 綁定之後他們用 LINE 登入，不再需要向補習班要連結。臨櫃註冊完當場掃 QR 是成功率
 * 最高的時刻（家長本人在場、有真人可以帶著操作）。
 *
 * 「稍後再說」是刻意留的：破窗進來的人（供應商幫客戶處理問題）不會想把自己的 LINE
 * 綁上客戶的帳號。**沒綁定是合法且永久的狀態** —— 系統不會因此不能運作。
 */
@Component({
  selector: 'app-link-line',
  imports: [InlineNoticeComponent],
  templateUrl: './link-line.component.html',
  host: { class: 'u-centered-flex' },
})
export class LinkLineComponent {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);

  private readonly route = inject(ActivatedRoute);

  /** 原網址（#2735 H）：綁定完、或「先進入系統」都帶去 /select-role，選定角色後回那頁 */
  private readonly returnUrl = safeReturnUrl(
    this.route.snapshot.queryParamMap.get(RETURN_URL_PARAM),
  );

  protected readonly error = signal<string | null>(null);
  /** 正在前往哪一家；null＝沒有在送出 */
  protected readonly submitting = signal<ProviderId | null>(null);
  protected readonly providers = inject(AuthProvidersService).providers;
  protected readonly names = PROVIDER_NAMES;
  /** 兌換連結的人（ba_user.name；沒有就用 profile 的顯示名） */
  protected readonly name = computed(
    () => this.auth.user()?.name || this.auth.profile()?.display_name || '',
  );
  /**
   * 這個帳號已經綁了哪些（擁有者 12-04 實機：已綁 LINE 的人落到這裡仍看到「綁定 LINE 帳號」，再按會重綁）。
   * 三態：undefined＝還沒回來（鈕區留位置不畫鈕 —— 先畫再換掉，已綁的人會看到鈕閃一下）；
   * null＝讀不到（照舊給鈕，不擋人）；陣列＝依綁定狀態
   */
  private readonly linked = signal<readonly string[] | null | undefined>(undefined);
  protected readonly linkedPending = computed(() => this.linked() === undefined);
  protected readonly isLinked = (p: ProviderId) => this.linked()?.includes(p) ?? false;
  /** 部署掛的每一家都綁好了：整頁換成「都綁好了」＋進入系統 */
  protected readonly allLinked = computed(
    () => this.providers().length > 0 && this.providers().every((p) => this.isLinked(p)),
  );
  protected readonly providerNames = computed(() =>
    this.providers()
      .map((p) => PROVIDER_NAMES[p])
      .join(' 或 '),
  );

  constructor() {
    // 綁定失敗（例如這個帳號已經綁給別人）會被導回這裡，錯誤寫在網址上
    const query = this.route.snapshot.queryParamMap;
    this.error.set(oauthErrorFor(query.get('error'), query.get('provider'))?.message ?? null);

    // 掃碼機台（#1127）是平板不是人，沒有 LINE 可綁：兌換完連結直接進打卡頁
    // （這條路由掛 authGuard，所以 roles 已經載入）
    void this.auth.linkedProviders().then((ids) => this.linked.set(ids));

    const roles = this.auth.roles();
    if (roles.length === 1 && roles[0] === 'kiosk') {
      void this.auth.navigateToRoleShell('kiosk'); // 導航失敗由 Router 處理，同 shell-layout
    }
  }

  protected async link(provider: ProviderId): Promise<void> {
    this.error.set(null);
    this.submitting.set(provider);

    try {
      // iOS 主畫面 App 綁 LINE：留在這個視窗（不跳 LINE App），state 才對得上（#2063）。
      // LINE 內建瀏覽器**不走這條**：留在視窗裡 LINE 要帳密＋顯示在 LINE App 的驗證碼，人看不到
      // （擁有者 12-04 實機）。連結現在在兌換前就被 /join 送出 LINE（join.util.ts），不會落到這裡
      const errorMsg =
        provider === 'line' && isIosHomeScreenApp()
          ? await this.auth.linkLineInline(this.returnUrl)
          : await this.auth.linkProvider(provider, this.returnUrl);
      if (errorMsg) {
        this.error.set(errorMsg);
      }
      // 成功的話瀏覽器已經被導去 LINE／Google
    } catch {
      this.error.set(`無法連線到 ${PROVIDER_NAMES[provider]}，請稍後再試`);
    } finally {
      this.submitting.set(null);
    }
  }

  protected skip(): void {
    void this.router.navigate(['/select-role'], {
      queryParams: this.returnUrl ? { [RETURN_URL_PARAM]: this.returnUrl } : {},
    });
  }
}
