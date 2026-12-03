import { Component, computed, inject, input, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { AppVersionService } from '@core/app-version.service';
import { AuthService } from '@core/auth.service';
import { RETURN_URL_PARAM } from '@core/return-url';
import {
  AuthProvidersService,
  PROVIDER_NAMES,
  type ProviderId,
  isLineInAppBrowser,
} from '@core/auth-providers.service';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { providerButtonLabel } from './provider-label';

/**
 * 登入鍵組（LINE／Google）。**品牌面（手機第一屏）與表單面（桌機右側）共用同一份** ——
 * 手機的登入鍵必須在首屏（#2621 C-49），而表單面在第二屏；兩處各長一個實例，各自管自己的送出中與失敗訊息。
 *
 * 依 /api/auth-providers 畫（#1842）：只設 LINE 時只有 LINE 鍵；兩個都有時 LINE 在上（家長以 LINE 為主）。
 */
@Component({
  selector: 'app-login-buttons',
  imports: [InlineNoticeComponent],
  templateUrl: './login-buttons.component.html',
  host: { class: 'flex flex-col gap-3' },
})
export class LoginButtonsComponent {
  private readonly auth = inject(AuthService);
  private readonly version = inject(AppVersionService);
  /** guard 帶來的原網址（#2735 H）：交給 OAuth 的 callbackURL，登入完回那頁 */
  private readonly returnUrl =
    inject(ActivatedRoute).snapshot.queryParamMap.get(RETURN_URL_PARAM) ?? null;
  /** 這個部署掛了哪些（#1842：不寫死；只設 LINE 時畫面跟以前一樣） */
  protected readonly providers = inject(AuthProvidersService).providers;
  /** Google 一律擋 LINE 內建瀏覽器（403 disallowed_useragent）：那裡不畫 Google 鍵，改一行提示（使用者 11-02） */
  protected readonly inLineApp = isLineInAppBrowser();
  /**
   * LINE 內建瀏覽器的出口（#2651 N-18）：目前網址加 `openExternalBrowser=1`，LINE 會改用手機預設瀏覽器開
   * （LINE 官方支援的參數）。進了外部瀏覽器網址殘留這個參數無害，不另清。
   */
  protected readonly externalUrl = (() => {
    const url = new URL(location.href);
    url.searchParams.set('openExternalBrowser', '1');
    return url.toString();
  })();
  protected readonly names = PROVIDER_NAMES;
  /** 兩家都有時提醒「用你當初綁的那一個」。LINE 內也要（#2679）：Google 那顆是外開連結，仍是一個選項 */
  /** 鍵下「請用你當初綁定的那一個登入」：桌機右欄把它提到鍵上的分流裡（#2735 login D），傳 false；手機面板照舊 */
  readonly whichHint = input(true);
  protected readonly showWhichHint = computed(
    () => this.whichHint() && this.providers().length > 1,
  );
  /** 鍵上的字：錯誤訊息也讀同一份（#2679） */
  protected readonly lineLabel = providerButtonLabel('line', this.inLineApp);
  protected readonly googleLabel = providerButtonLabel('google', this.inLineApp);
  /** 正在前往哪一家（按鈕上寫「前往 ○○...」）；null＝沒有在送出 */
  protected readonly submitting = signal<ProviderId | null>(null);
  protected readonly error = signal<string | null>(null);

  /**
   * 這個系統沒有密碼。原因見 `kb/wiki/architecture/line-oauth-login.md`：
   * 密碼雜湊超過 Cloudflare Workers 的 CPU 上限，登入間歇性 503。
   *
   * 第一次進來的人還沒有可以按的 —— 他們拿的是管理員產生的一次性連結，
   * 點開就登入，然後在畫面上綁定 LINE／Google。之後才走這些按鈕。
   */
  protected async signIn(provider: ProviderId): Promise<void> {
    this.error.set(null);
    this.submitting.set(provider);

    try {
      // iOS 主畫面 App 的 LINE（#2063，使用者 10-28 實測後裁定）：整段留在 App 裡 —— 不跳 LINE App
      // （`disable_auto_login`），發起與回呼都在這個視窗，state cookie 才在同一個 jar。
      // Google 不會被交給別的 App，一般流程就是同一個視窗；其他平台（含 Android 的 PWA）照舊
      const errorMsg =
        provider === 'line' && isIosHomeScreenApp()
          ? await this.auth.signInWithLineInline(this.returnUrl)
          : await this.auth.signInWith(provider, this.returnUrl);
      if (errorMsg) {
        this.error.set(errorMsg);
      }
      // 成功的話瀏覽器已經被導去 LINE／Google，這裡不會再執行到
    } catch (err) {
      // 不接住的話按鈕會永遠卡在「登入中」。
      // 舊版 chunk（現在這條路上沒有 import()，將來 auth client 改 lazy 時才會有）：亮提示條就好
      if (this.version.recoverFromImportFailure(err)) return;
      // #1718：原本寫「無法連線到 LINE」—— 但丟例外的是我們的 API（連線層），不是 LINE，
      // 而使用者實際上是重新整理之後就好了。原始錯誤記下來，下次撞到才查得到（原本整個丟掉）
      console.warn('[line-login]', redactedError(err));
      this.error.set('連不上伺服器，請重新整理頁面後再試');
    } finally {
      this.submitting.set(null);
    }
  }
}

/** iOS 主畫面 App：`navigator.standalone` 只有 iOS 有 */
function isIosHomeScreenApp(): boolean {
  return (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** 只留錯誤名與訊息；網址的 query（OAuth 的 state、token）遮掉，不印進 console（#1718 計畫席） */
function redactedError(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.replace(/\?[^\s]*/g, '?…');
}
