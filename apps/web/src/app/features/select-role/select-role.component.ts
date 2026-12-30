import {
  Component,
  DOCUMENT,
  DestroyRef,
  ElementRef,
  EnvironmentInjector,
  computed,
  createEnvironmentInjector,
  inject,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { take } from 'rxjs';

import { AppVersionService } from '@core/app-version.service';
import { AuthService, type UserRole } from '@core/auth.service';
import { isChunkLoadFailure } from '@core/chunk-recovery';
import { RETURN_URL_PARAM } from '@core/return-url';
import { NARROW_QUERY, ROLE_LAUNCH_INFO } from '@core/route-transition';
import { BrandMarkComponent } from '@shared/components/brand-mark/brand-mark.component';
import { startRoleLaunch, type RoleLaunch } from './role-launch';

/**
 * `/select-role` 的薄殼：路由是骨架，彈窗是長相。
 *
 * 為什麼不回到 root component 掛 DialogService（#34 之前的做法）——
 * LINE OAuth 是整頁離開再整頁回來，登入後的第一眼**必然**是一次全新的頁面載入，
 * 所以「原地彈窗」這個場景根本不存在，而那個做法要付 140 kB 的初始 bundle。
 * 全文見 `kb/wiki/architecture/login-experience.md`。
 *
 * DialogService 與彈窗內容都是 `await import(...)` 進來的 —— 這是初始 bundle
 * 維持在 575 kB 的唯一理由。**不要把 primeng/dynamicdialog 改成靜態 import**，
 * 那會讓整棵 dialog 依賴樹回到初始 chunk。
 */
@Component({
  selector: 'app-select-role',
  imports: [BrandMarkComponent],
  templateUrl: './select-role.component.html',
  host: { class: 'block h-full' },
})
export class SelectRoleComponent {
  private readonly auth = inject(AuthService);
  private readonly envInjector = inject(EnvironmentInjector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly version = inject(AppVersionService);
  private readonly document = inject(DOCUMENT);
  private readonly brand = viewChild.required<ElementRef<HTMLElement>>('brand');
  /**
   * 登入前原本要看的那頁（#2735 H，OAuth callbackURL 帶回來的）：選定角色後，落在那個角色範圍就回去。
   * 多角色不因它替人選角色 —— 選了別的身分就進那個身分的首頁。
   */
  private readonly returnUrl =
    inject(ActivatedRoute).snapshot.queryParamMap.get(RETURN_URL_PARAM) ?? null;

  private destroyed = false;
  /** 選了、還沒進去：彈窗淡出那一瞬間還點得到，第二次不理 */
  private entering = false;
  /** 正在播的動畫（只有手機、選了身分才有） */
  private launch: RoleLaunch | null = null;

  /**
   * 這個帳號沒有任何身分。**不開空彈窗、也不亂導向**（沒有 shell 可去），
   * 所以留在這一頁講清楚 —— 否則使用者看到的是只剩字標的空白頁，
   * 那跟「載入中卡住」長得一模一樣。
   */
  protected readonly noRoles = computed(() => this.auth.roles().length === 0);

  constructor() {
    this.destroyRef.onDestroy(() => (this.destroyed = true));
    void this.openPicker();
  }

  async onRoleChosen(role: UserRole): Promise<void> {
    if (this.entering) return;
    this.entering = true;
    const launch = (this.launch = this.startLaunch());
    let ok = false;
    try {
      ok = await (launch
        ? this.auth.navigateToRoleShell(role, this.returnUrl, {
            info: { [ROLE_LAUNCH_INFO]: true },
          })
        : this.auth.navigateToRoleShell(role, this.returnUrl));
    } catch (err) {
      // 新版本造成的：handleChunkNavigationError 已經在整頁重載，畫面就停在這裡等它
      if (isChunkLoadFailure(err) && !this.version.recoveryFailed()) return;
      console.error('[select-role] 進入身分首頁失敗', err);
    }
    // 看這一頁還在不在，不只看 ok：被 guard 又導回選身分頁時，router 也回 true
    if (ok && this.destroyed) return launch?.arrived();

    launch?.abort();
    this.launch = null;
    this.entering = false;
    // 還在往別處去（按了上一頁）就不重開
    if (this.destroyed || this.router.currentNavigation()) return;
    await this.openPicker(true);
  }

  /** 手機才播；單一身分、減少動態效果不播（#3562） */
  private startLaunch(): RoleLaunch | null {
    if (this.auth.roles().length < 2) return null;
    if (!matchMedia(NARROW_QUERY).matches) return null;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
    const mask = this.document.querySelector('.p-dialog-mask:has(.role-picker-dialog)');
    // 沒有名字就只寫「你好！」，不拿 email 頂替（#3586）
    const name = this.auth.profile()?.display_name?.trim() ?? '';
    return startRoleLaunch(this.brand().nativeElement, mask, name);
  }

  /** `failed`＝剛才選的沒有進去，重開讓他再選（單一身分也開，不然沒東西可按） */
  private async openPicker(failed = false): Promise<void> {
    // 一個角色就沒有選擇可做 —— **直接進去，不要問**。
    //
    // 這條路徑原本只在登入流程實作，`/select-role` 被直接打開時沒有。
    // 後果是單一角色的帳號看到「這個帳號有**多個**身分，請選擇要進入的介面」
    // 卻只有一個選項，而彈窗刻意關不掉 —— 一個沒有選擇的選擇畫面。
    //
    // 修法不是把文案改成條件式，而是**讓這個畫面對他不存在**：
    // 文案在真的有多個身分時是對的，錯的是他不該來到這裡。
    // AGENTS.md 早就寫了「單一角色直接導向對應 shell」，這裡只是補上遺漏的入口。
    const roles = this.auth.roles();
    if (roles.length === 1 && !failed) {
      void this.onRoleChosen(roles[0]);
      return;
    }

    // 零角色是更糟的死路：空的、關不掉的彈窗。不開它 —— 也不能亂導向
    // （沒有 shell 可去），所以留在這一頁由頁面自己說明。
    if (roles.length === 0) {
      return;
    }

    const [{ DialogService }, { RolePickerComponent }] = await Promise.all([
      import('primeng/dynamicdialog'),
      import('./role-picker/role-picker.component'),
    ]);

    // 選完角色會馬上導航離開，而 import 是非同步的 —— 元件已經死了就別再開窗，
    // 否則會留下一個沒有主人的彈窗（NG0911）。
    if (this.destroyed) {
      return;
    }

    // DialogService 一向是元件層級的 provider，而它現在才被載進來 —— 用一個以目前
    // environment injector 為父的子 injector 現場建一個，並跟著元件一起銷毀。
    const injector = createEnvironmentInjector([DialogService], this.envInjector);
    const ref = injector.get(DialogService).open(RolePickerComponent, {
      // 單一公式，不用斷點：原本 400px ＋ breakpoints { '640px': '90%' } 在 640px 寬時是 576、
      // 641px 時跳回 400（#1086）。% 不是 viewport 單位，不違反 c6。
      width: 'min(400px, calc(100% - 32px))',
      // 沒選角色就沒有下一步 —— 這個彈窗刻意關不掉
      closable: false,
      closeOnEscape: false,
      dismissableMask: false,
      showHeader: false,
      modal: true,
      // 進場與焦點由 RolePickerComponent 接手（enterOverlay）：PrimeNG 自己把焦點放第一個選項，
      // 觸控開啟時那個選項會亮框，看起來像預選了（擁有者 12-04）
      focusOnShow: false,
      data: { failed },
      styleClass: 'role-picker-dialog overlay-motion overlay-motion--deferred',
    });

    // open() 在 SSR / 沒有 document 的環境回 null
    ref?.onClose.subscribe((role?: UserRole) => {
      if (role) {
        void this.onRoleChosen(role);
      }
    });
    ref?.onDestroy.pipe(take(1)).subscribe(() => injector.destroy());

    // 離開這條路由時彈窗要跟著消失。用 destroy() 而不是 close()——
    // close() 會走 onClose，那條路是「使用者選了角色」的意思。
    // 正在播動畫時不拆：首頁可能比彈窗淡出還早到，讓它自己淡完再拆（#3562）
    this.destroyRef.onDestroy(() => {
      if (!this.launch) ref?.destroy();
    });
  }
}
