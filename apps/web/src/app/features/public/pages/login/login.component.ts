import { Component, ElementRef, inject, signal, viewChild } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { AuthProvidersService, isLineInAppBrowser } from '@core/auth-providers.service';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import { LoginButtonsComponent } from './login-buttons.component';
import { oauthErrorFor } from './oauth-error';
import { leaveOverlay, cancelLeave } from '@shared/utils/overlay-enter.util';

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
  /** 未登記的人需要「怎麼被登記」，不是「再試一次」也不是一條連到空殼頁的連結（#694） */
  protected readonly showRegisterHint = signal(false);
  /**
   * guard 判斷 `/api/me` 是暫時性錯誤（5xx、斷線）而不是真的未登入時，
   * 會帶 `?reason=connection-error` 把人導來這裡（見 auth.guard.ts）。
   * 這種情況不是「登入失敗」，是「不知道」——訊息跟一般未登入不同，且要給重試。
   */
  protected readonly showRetry = signal(false);

  private readonly info = viewChild<ElementRef<HTMLButtonElement>>('info');
  private readonly tip = viewChild<ElementRef<HTMLElement>>('tip');
  /** 只有真的有 hover 的裝置才用 hover 開關（觸控的 mouseenter 是點擊合成的，會跟點一下打架） */
  private readonly canHover = () => window.matchMedia?.('(hover: hover)').matches ?? false;

  protected hoverShow(): void {
    if (this.canHover()) this.openAtButton();
  }
  protected hoverHide(): void {
    if (this.canHover() && document.activeElement !== this.info()?.nativeElement) this.hide();
  }
  /** 鍵盤 focus 才用（觸控的 focus 是點擊的副作用，點小卡內容會讓它失焦，不能因此關掉） */
  protected focusShow(): void {
    if (this.canHover()) this.openAtButton();
  }
  protected focusHide(): void {
    if (this.canHover()) this.hide();
  }
  protected openAtButton(): void {
    const tip = this.tip()?.nativeElement;
    if (tip && !cancelLeave(tip) && !tip.matches(':popover-open')) tip.showPopover();
  }
  protected hide(): void {
    const tip = this.tip()?.nativeElement;
    if (tip?.matches(':popover-open')) leaveOverlay(tip);
  }
  /** popover 在 top layer、預設開在正中：開啟時貼到 ⓘ 下方，左右夾在視窗內（用 clientWidth，c6 不用 vw） */
  protected place(e: Event): void {
    if ((e as ToggleEvent).newState !== 'open') return;
    const tip = this.tip()?.nativeElement;
    const r = this.info()?.nativeElement.getBoundingClientRect();
    if (!tip || !r) return;
    const margin = 16;
    const maxLeft = document.documentElement.clientWidth - tip.offsetWidth - margin;
    tip.style.inset = 'auto';
    tip.style.top = `${r.bottom + 4}px`;
    tip.style.left = `${Math.max(margin, Math.min(r.left, maxLeft))}px`;
  }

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
    // #2924 S4：被停用的人下一次換頁就回到這裡，要說為什麼
    if (this.route.snapshot.queryParamMap.get('reason') === 'account-disabled') {
      this.error.set('這個帳號已停用。需要再使用請聯絡補習班櫃檯。');
    }
  }

  /** 重新整理讓 AuthService 重跑一次 /api/me —— 通常是後端偶發性的 5xx，重試就好 */
  protected retry(): void {
    window.location.reload();
  }
}
