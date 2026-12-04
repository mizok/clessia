import { Component, computed, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import { AuthService } from '@core/auth.service';
import { isLineInAppBrowser } from '@core/auth-providers.service';
import { environment } from '@env/environment';

import { externalBrowserHref, joinNav, verifyUrlFor } from './join.util';

/**
 * 落點頁畫得出來的情況（沒登入的一般瀏覽器在 `joinRedirectGuard` 就導走了）：
 * LINE 內建瀏覽器 → 「即將轉至系統瀏覽器」的卡（蓋在殼層上，不是一頁）；
 * 一般瀏覽器但已經登入 → 先問一次（擁有者 12-04：兌換會換掉現在的帳號）；沒有 t → 連結不完整。
 */
@Component({
  selector: 'app-join',
  templateUrl: './join.component.html',
  host: { class: 'u-centered-flex' },
})
export class JoinComponent {
  private readonly auth = inject(AuthService);
  private readonly token = inject(ActivatedRoute).snapshot.queryParamMap.get('t');
  protected readonly hasToken = !!this.token;
  protected readonly inLineApp = isLineInAppBrowser();
  protected readonly externalHref = externalBrowserHref(window.location.href);
  /** 已登入的人的名字；沒登入（或還沒讀到）是 null */
  protected readonly currentName = computed(() =>
    this.auth.isAuthenticated()
      ? (this.auth.profile()?.display_name ?? this.auth.user()?.name ?? '')
      : null,
  );

  protected redeem(): void {
    joinNav.assign(verifyUrlFor(this.token!, environment.apiUrl, window.location.origin));
  }
}
