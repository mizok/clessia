import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, Injector, computed, effect, inject, signal } from '@angular/core';
import { Router, type NavigationExtras } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { environment } from '@env/environment';
import { authClient } from './auth-client';
import { PROVIDER_NAMES, type ProviderId } from './auth-providers.service';
import { CampusContextService } from './campus-context.service';
import { UserSettingsService } from './user-settings.service';
import { returnUrlForRole, withReturnUrl } from './return-url';

export type UserRole = 'admin' | 'teacher' | 'parent' | 'kiosk' | 'student';

/**
 * 每個角色登入後的落點。**不要用 `/${role}` 自己組** —— 機台沒有 shell，`/kiosk` 不是路由，
 * 組出來會被 wildcard 送回 `/login`、guestGuard 再送回 `/kiosk`，無限轉址整頁卡死（#2868）。
 */
export const ROLE_HOME: Readonly<Record<UserRole, string>> = {
  admin: '/admin',
  teacher: '/teacher',
  parent: '/parent',
  // 學生帳號 v1：學生＝「孩子只有自己」的家長，進同一個家長端
  student: '/parent',
  // 機台沒有 shell：登入後直接是打卡頁（#1127）
  kiosk: '/kiosk/checkin',
};

/**
 * `auth.interceptor.ts` 也要讀這把鑰匙來組 `X-Active-Role` header —— 兩邊各寫一份
 * 字面值的話，改名時漏改一處是不會報錯的那種漂移。
 */
export const ACTIVE_ROLE_STORAGE_KEY = 'clessia:active-role';

/** 這台裝置記得的預設分校，**一個帳號一格**：換人登入不會用到上一個人的（#3665） */
const defaultCampusKey = (userId: string) => `clessia.defaultCampus.${userId}`;

function storeDefaultCampus(userId: string, campusId: string | null): void {
  try {
    if (campusId) localStorage.setItem(defaultCampusKey(userId), campusId);
    else localStorage.removeItem(defaultCampusKey(userId));
  } catch {
    // 存不了就是下次打開照舊等個人設定
  }
}

/** index.html 先發的 `/api/me` 等這麼久還沒回就放棄、改走 HttpClient（不能卡住開站） */
export const EARLY_ME_TIMEOUT_MS = 10_000;

export interface Profile {
  id: string;
  display_name: string;
  branch_id: string | null;
  /** 帳號上的手機（人員頁改手機時同步寫這裡）。「開啟家長身分」直接用它，不另填 */
  phone?: string | null;
}

interface MeResponse {
  userId: string;
  orgId: string;
  displayName: string;
  email: string | null;
  phone: string | null;
  birthday: string | null;
  roles: UserRole[];
  permissions: string[];
  /** 被指派的分校（#1607）；只拿來挑頂欄預設分校，不是權限。舊版 API 沒有這欄 */
  assignedCampusIds?: string[];
  /** 機構名（頭像選單底部，擁有者 12-12） */
  orgName?: string | null;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly router = inject(Router);
  private readonly http = inject(HttpClient);
  private readonly campusCtx = inject(CampusContextService);
  private readonly userSettings = inject(UserSettingsService);
  /** 「預設分校」只在開 app（第一次讀到身分）時套一次；之後 refreshRoles 不把頂欄選的蓋回去 */
  private campusDefaultApplied = false;
  private readonly injector = inject(Injector);

  private readonly _user = signal<{ id: string; email?: string | null; name?: string } | null>(
    null,
  );
  private readonly _profile = signal<Profile | null>(null);
  private readonly _roles = signal<UserRole[]>([]);
  private readonly _permissions = signal<string[]>([]);
  private readonly _orgName = signal<string | null>(null);
  private readonly _activeRole = signal<UserRole | null>(null);
  private readonly _loading = signal(true);
  private readonly _connectionError = signal(false);
  private readonly _accountDisabled = signal(false);

  readonly user = this._user.asReadonly();
  readonly profile = this._profile.asReadonly();
  readonly roles = this._roles.asReadonly();
  readonly permissions = this._permissions.asReadonly();
  /** 機構名（`/api/me` 帶的；三個身分都有，家長讀不到 `/api/org`） */
  readonly orgName = this._orgName.asReadonly();
  readonly activeRole = this._activeRole.asReadonly();
  readonly loading = this._loading.asReadonly();
  readonly isAuthenticated = computed(() => !!this._user());

  /**
   * `/api/me` 失敗，但不是 401/403 —— 5xx、逾時、連線中斷。**不代表沒登入**，
   * 只是不知道。guard 靠這個訊號決定要不要把人彈去 /login：401/403 才彈，
   * 這個是 true 的話要留在原地顯示「連線異常，請重試」（見 auth.guard.ts）。
   */
  readonly connectionError = this._connectionError.asReadonly();

  /**
   * `/api/me` 回 403 `ACCOUNT_DISABLED`（帳號被行政停用，#2924 S4）。也是「確定沒登入」，
   * 但 guard 要帶 `reason=account-disabled`，登入頁才說得出為什麼被登出，不是默默回登入頁。
   */
  readonly accountDisabled = this._accountDisabled.asReadonly();

  /**
   * 首次載入完成的訊號。**guard 靠它取代輪詢** —— 在這之前 `isAuthenticated()` 還是
   * 初始值，誰讀誰得到錯的答案（已登入的人會被判定成沒登入、彈去 /login）。
   *
   * 一定會 resolve，連線失敗也一樣：卡住的話整個 app 就進不去了。
   */
  readonly ready: Promise<void>;

  constructor() {
    // 個人設定讀到或存好時記一份在這台裝置（在這裡改了預設，下次打開就直接對）。讀失敗是 null，不動記著的
    effect(() => {
      const settings = this.userSettings.settings();
      const userId = this._user()?.id;
      if (settings && userId) storeDefaultCampus(userId, settings.defaultCampusId ?? null);
    });
    this.ready = this.init();
  }

  /**
   * 開站只打**一趟** `/api/me`：200 就是已登入（身分、角色、權限一次拿齊），
   * 401 就是未登入。
   *
   * 原本是先 `getSession()` 再 `await loadProfile()` 兩趟**序列**往返，而 guard 在
   * 期間用 50ms 輪詢空轉、路由不放行 —— 每一趟都是 Worker → 東京 Postgres，
   * 已登入的人開站看到一兩秒白畫面。`/api/me` 本來就會驗 session，多問一次沒有換到
   * 任何資訊。
   */
  private async init(): Promise<void> {
    // 只用一次：之後的 refreshRoles() 要的是「現在」的身分，不是開站那一份
    const w = window as { __clessiaEarlyMe?: Promise<Response> };
    const early = w.__clessiaEarlyMe ?? null;
    delete w.__clessiaEarlyMe;
    try {
      if (!(await this.loadProfile(early))) {
        this._user.set(null);
      }
    } finally {
      this._loading.set(false);
    }
  }

  /**
   * guard 專用：等首次載入完成之後才回報登入狀態。
   *
   * 存在的理由是「先等再讀」這個順序很容易被寫掉 —— 兩個 guard 各自 `await` 再各自
   * 讀 signal 的話，哪天有人少寫一行 await 也不會有人發現，症狀是偶發的登出彈跳。
   */
  async isAuthenticatedWhenReady(): Promise<boolean> {
    await this.ready;
    return this.isAuthenticated();
  }

  /**
   * 讀取 `/api/me`。**回傳「有沒有讀到」**，呼叫端要靠它區分兩件不同的事：
   * 讀不到（連線失敗、session 失效）vs 讀到了但這個帳號真的沒有角色。
   *
   * 原本這裡把 `catch` 吞掉、一律把 roles 設成空陣列，於是跨站 cookie 沒送出去
   * 造成的 401 被顯示成「此帳號尚未被指派角色」—— 排查方向一度指向 bootstrap
   * 沒寫 user_roles。訊息說錯地方比沒有訊息更糟。
   *
   * **500 不等於未登入。** 原本 catch 不分青紅皂白一律清空 profile/roles，
   * 於是後端偶發 5xx 會讓行政人員被彈去 /login，以為自己被登出。現在只有
   * 401/403 才當成「確定沒登入」清空狀態；其他失敗（5xx、逾時、斷線）只設
   * `connectionError`，保留現有 profile/roles —— `refreshRoles()` 是在已登入
   * 狀態下被叫的（見 account-settings-dialog），一次暫時性的 500 不該把
   * 正在編輯的人踢出畫面。
   */
  private async loadProfile(early: Promise<Response> | null = null): Promise<boolean> {
    try {
      const me =
        (early && (await this.takeEarlyMe(early))) ??
        (await firstValueFrom(
          this.http.get<MeResponse>(`${environment.apiUrl}/api/me`, { withCredentials: true }),
        ));

      this._connectionError.set(false);
      // 共用平板：上一位被停用、下一位登入成功 —— 不清的話之後登出再回來會看到「帳號已停用」
      this._accountDisabled.set(false);
      this._user.set({ id: me.userId, email: me.email, name: me.displayName });
      this._profile.set({
        id: me.userId,
        display_name: me.displayName,
        branch_id: null,
        phone: me.phone,
      });
      this._roles.set(me.roles);
      this._permissions.set(me.permissions);
      this._orgName.set(me.orgName ?? null);
      this.campusCtx.setAssigned(me.assignedCampusIds ?? []);
      this.applyDefaultCampus(me.roles, me.userId);

      if (me.roles.length === 1) {
        this._activeRole.set(me.roles[0]);
      } else {
        const savedRole = localStorage.getItem(ACTIVE_ROLE_STORAGE_KEY) as UserRole | null;
        if (savedRole && me.roles.includes(savedRole)) {
          this._activeRole.set(savedRole);
        }
      }

      return true;
    } catch (err) {
      const status = err instanceof HttpErrorResponse ? err.status : 0;
      const confirmedUnauthenticated = status === 401 || status === 403;
      const code =
        err instanceof HttpErrorResponse ? (err.error as { code?: string } | null)?.code : null;

      this._connectionError.set(!confirmedUnauthenticated);
      this._accountDisabled.set(status === 403 && code === 'ACCOUNT_DISABLED');

      if (confirmedUnauthenticated) {
        this._profile.set(null);
        this._roles.set([]);
        this._permissions.set([]);
        this.campusCtx.setAssigned([]);
      }

      return false;
    }
  }

  /**
   * 個人設定的預設分校（管理員）優先於上次選的；沒設就照舊（計畫席 12-12）。
   *
   * 個人設定是另外讀的，頁面不等它：只靠它的話，會先抓上次那間、畫出它的待辦提示，再整塊清掉換成預設那間（#3665）。
   * 所以先用這台裝置記得的，讀回來再核對。第一次用、剛在別台改過預設，還是會換一次
   */
  private applyDefaultCampus(roles: readonly UserRole[], userId: string) {
    if (this.campusDefaultApplied || !roles.includes('admin')) return;
    this.campusDefaultApplied = true;
    let remembered: string | null = null;
    try {
      remembered = localStorage.getItem(defaultCampusKey(userId));
    } catch {
      // 讀不到就等個人設定
    }
    if (remembered) this.campusCtx.prefer(remembered);
    this.userSettings.get().subscribe((s) => {
      if (s.defaultCampusId === remembered) return;
      if (s.defaultCampusId) this.campusCtx.select(s.defaultCampusId);
      // 讀到了、在別台把預設拿掉了：回到上次看的。讀失敗不算
      else if (remembered && this.userSettings.settings()) this.campusCtx.prefer(null);
    });
  }

  /**
   * 接手 index.html 先發的 `/api/me`（#1595 P3a）。回 null＝這份不能用，呼叫端退回
   * HttpClient 原流程：連線失敗、逾時、5xx、回的不是 JSON 都算。
   * **401/403 是伺服器的確定答案**，照原流程的語意丟出去（＝未登入），不再多問一趟。
   */
  private async takeEarlyMe(early: Promise<Response>): Promise<MeResponse | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        early,
        new Promise<never>((_, reject) => (timer = setTimeout(reject, EARLY_ME_TIMEOUT_MS))),
      ]);
      if (res.status === 401 || res.status === 403) {
        // 403 的 body 帶 code（ACCOUNT_DISABLED），登入頁要靠它說明
        const error: unknown = await res.json().catch(() => null);
        throw new HttpErrorResponse({ status: res.status, url: res.url, error });
      }
      if (!res.ok) return null;
      return (await res.json()) as MeResponse;
    } catch (err) {
      if (err instanceof HttpErrorResponse) throw err;
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  setActiveRole(role: UserRole) {
    this._activeRole.set(role);
    localStorage.setItem(ACTIVE_ROLE_STORAGE_KEY, role);
  }

  hasPermission(permission: string): boolean {
    return this.permissions().includes(permission) || this.permissions().includes('*');
  }

  /** 回傳有沒有讀到 —— 呼叫端要區分「讀不到」和「沒有角色」時會用到 */
  async refreshRoles(): Promise<boolean> {
    return this.loadProfile();
  }

  /**
   * 把家長身分加到自己的帳號（`POST /api/me/parent-identity`，計畫席 12-05）。姓名、手機由後端取人員資料；
   * 成功後重讀 `/api/me`，帳戶選單的身分清單立刻多一個家長。失敗照樣丟出 HttpErrorResponse
   */
  async openParentIdentity(): Promise<void> {
    await firstValueFrom(
      this.http.post(`${environment.apiUrl}/api/me/parent-identity`, {}, { withCredentials: true }),
    );
    await this.loadProfile();
  }

  /** 自己的家長身分有沒有掛孩子（有就不能自己關）；讀不到回 null（#3278） */
  async parentHasChildren(): Promise<boolean | null> {
    return firstValueFrom(
      this.http.get<{ hasChildren: boolean }>(`${environment.apiUrl}/api/me/parent-identity`, {
        withCredentials: true,
      }),
    ).then(
      (r) => r.hasChildren,
      () => null,
    );
  }

  /** 關閉自己的家長身分（#3278）；成功後重讀 `/api/me`。失敗照樣丟出 HttpErrorResponse */
  async closeParentIdentity(): Promise<void> {
    await firstValueFrom(
      this.http.delete(`${environment.apiUrl}/api/me/parent-identity`, { withCredentials: true }),
    );
    await this.loadProfile();
  }

  /**
   * 把使用者交給 LINE／Google。成功的話瀏覽器會被導走，這個 Promise 不會 resolve 到有意義的東西。
   *
   * 回傳非 null 表示**還沒離開這一頁就失敗了** —— 最常見的原因是 API 沒設定那個 provider 的
   * client id／secret，那時 provider 根本沒掛上。
   *
   * Google 在 iOS 主畫面 App 也走這裡：Google 登入頁不會被 iOS 交給別的 App，一般流程本來就是
   * 同一個視窗發起與回呼（#1842）。只有 LINE 要 `signInWithLineInline`（#2063）。
   */
  async signInWith(provider: ProviderId, returnUrl?: string | null): Promise<string | null> {
    const { error } = await authClient.signIn.social({
      provider,
      // 登入完回原本那一頁（#2735 H）：returnUrl 跟著 callbackURL 走，/select-role 選定角色後導過去
      callbackURL: withReturnUrl(`${window.location.origin}/select-role`, returnUrl),
      // 失敗時導回登入頁並帶 ?error= —— 不設的話會落在 Better Auth 的預設頁面，
      // 使用者看到一個不屬於這個系統的畫面。`provider=` 讓登入頁說對是哪一家（#1842）
      errorCallbackURL: withReturnUrl(
        `${window.location.origin}/login?provider=${provider}`,
        returnUrl,
      ),
    });

    if (error) {
      return `${PROVIDER_NAMES[provider]} 登入失敗，請稍後再試或聯繫補習班`;
    }

    return null;
  }

  /**
   * iOS 主畫面 App 的 LINE 登入（#2063，使用者 10-28 iPhone 實測成功後裁定）：整段留在 App 裡。
   * 不讓 Better Auth 自動跳轉，拿到 LINE 的授權網址後加上 `disable_auto_login=true`（不跳 LINE App，
   * 留在網頁登入；LINE 文件建議用它取代舊的 `disable_ios_auto_login`），再由**這個視窗**頂層導航 ——
   * 發起與回呼若都在 App 這個視窗，state cookie 就在同一個 jar。會不會被 iOS 丟去 Safari、
   * LINE 網頁登入畫面家長看得懂嗎，都要靠實機。伺服器不用動（LINE provider 不傳額外參數，所以在前端加）。
   */
  async signInWithLineInline(returnUrl?: string | null): Promise<string | null> {
    const { data, error } = await authClient.signIn.social({
      provider: 'line',
      callbackURL: withReturnUrl(`${window.location.origin}/select-role`, returnUrl),
      errorCallbackURL: withReturnUrl(`${window.location.origin}/login?provider=line`, returnUrl),
      disableRedirect: true,
    });
    const url = (data as { url?: string } | null)?.url;
    if (error || !url) {
      return 'LINE 登入失敗，請稍後再試或聯繫補習班';
    }
    const authorize = new URL(url);
    authorize.searchParams.set('disable_auto_login', 'true');
    this.navigate(authorize.toString());
    return null;
  }

  /** 頂層導航（spec 換掉它） */
  protected navigate(url: string): void {
    window.location.assign(url);
  }

  /**
   * 把目前登入的帳號跟 LINE／Google 綁在一起。之後這個人就能直接用它登入。
   *
   * 前提是**已經登入** —— 使用者是點一次性連結進來的。
   * 失敗（例如這個帳號已經綁給別人）導回綁定頁並帶 `?error=&provider=`，綁定頁翻成人話。
   */
  async linkProvider(provider: ProviderId, returnUrl?: string | null): Promise<string | null> {
    const { error } = await authClient.linkSocial({
      provider,
      callbackURL: withReturnUrl(`${window.location.origin}/select-role`, returnUrl),
      errorCallbackURL: withReturnUrl(
        `${window.location.origin}/link-line?provider=${provider}`,
        returnUrl,
      ),
    });

    if (error) {
      return `綁定 ${PROVIDER_NAMES[provider]} 失敗，請稍後再試`;
    }

    return null;
  }

  /**
   * LINE 內建瀏覽器、iOS 主畫面 App 的 LINE 綁定（同 `signInWithLineInline` 的 #2063 做法）：
   * 一般 `linkSocial` 自動跳轉後，LINE 會在 App 裡自動登入再回來，回來的地方不在發起的 cookie jar，
   * state 對不上 → 綁定失敗（擁有者 12-04 實機：職員用 LINE 掃 QR 開綁定連結）。
   * 改成拿授權網址、加 `disable_auto_login=true`，由這個視窗頂層導航，發起與回呼同一個 jar。
   */
  async linkLineInline(returnUrl?: string | null): Promise<string | null> {
    const { data, error } = await authClient.linkSocial({
      provider: 'line',
      callbackURL: withReturnUrl(`${window.location.origin}/select-role`, returnUrl),
      errorCallbackURL: withReturnUrl(
        `${window.location.origin}/link-line?provider=line`,
        returnUrl,
      ),
      disableRedirect: true,
    });
    const url = (data as { url?: string } | null)?.url;
    if (error || !url) {
      return `綁定 ${PROVIDER_NAMES.line} 失敗，請稍後再試`;
    }
    const authorize = new URL(url);
    authorize.searchParams.set('disable_auto_login', 'true');
    this.navigate(authorize.toString());
    return null;
  }

  /** 這個人綁了哪些登入方式（better-auth `list-accounts`，回 providerId）；讀不到回 null（#1842 G-3） */
  async linkedProviders(): Promise<string[] | null> {
    const { data, error } = await authClient.listAccounts();
    return error || !data ? null : data.map((a) => a.providerId);
  }

  /**
   * 解除綁定（better-auth `unlink-account`）。**最後一個由伺服器擋**（`FAILED_TO_UNLINK_LAST_ACCOUNT`，
   * 契約 `auth-google.contract.ts` 證明過）；帳號設定只在綁了兩個以上時才給按鈕，這裡是第二道。
   */
  async unlinkProvider(provider: ProviderId): Promise<string | null> {
    const failed = `解除 ${PROVIDER_NAMES[provider]} 綁定失敗，請稍後再試`;
    // better-auth 1.7 的 unlink 吃本地 account.id，不吃 providerId（#2540）
    const { data } = await authClient.listAccounts();
    const accountId = data?.find((a) => a.providerId === provider)?.id;
    if (!accountId) return failed;
    const { error } = await authClient.unlinkAccount({ accountId });
    if (!error) return null;
    switch (error.code) {
      case 'FAILED_TO_UNLINK_LAST_ACCOUNT':
        return '至少要留一個登入方式';
      // 1.7 起解除綁定要「新鮮」session（建立 24 小時內）；計畫席 11-18 裁：不調 freshAge
      case 'SESSION_NOT_FRESH':
        return '為了安全，請重新登入後再解除綁定';
      default:
        return failed;
    }
  }

  /** 回 router 的結果：`true` 才是真的到了那個 shell（被 guard 擋下或導航取消是 `false`） */
  /** `returnUrl` 落在這個角色的範圍才去那頁（#2735 H），不然進 shell 首頁 */
  navigateToRoleShell(
    role: UserRole,
    returnUrl?: string | null,
    extras: Pick<NavigationExtras, 'info'> = {},
  ): Promise<boolean> {
    this.setActiveRole(role);
    const back = returnUrlForRole(returnUrl, role);
    return back
      ? this.router.navigateByUrl(back, extras)
      : this.router.navigate([ROLE_HOME[role]], extras);
  }

  /**
   * 登出所有裝置：撤銷這個人全部工作階段（含這台）。撤銷失敗就照舊只登出這台，回 false 讓呼叫端提示。
   */
  async signOutEverywhere(): Promise<boolean> {
    // 推播訂閱要在撤銷前刪（DELETE 要帶登入 cookie）；之後這台的 session 已不在，signOut 的 API 呼叫會被忽略
    await this.forgetPushDevice();
    const res = await authClient
      .revokeSessions({ fetchOptions: { credentials: 'include' } })
      .catch(() => ({ error: true }));
    await this.signOut();
    return !res.error;
  }

  /**
   * push.service 只在登出時用得到，動態載入（#3031）：同步 import 會把它拉進 initial bundle，
   * 而它只對開過推播的家長／學生有事做。載入失敗（例如換版後舊 chunk 不在）不擋登出 ——
   * 跟 `forgetThisDevice` 自己失敗時一樣，伺服器那筆之後送不到會被清掉。
   */
  private async forgetPushDevice(): Promise<void> {
    try {
      const { PushService } = await import('./push.service');
      await this.injector.get(PushService).forgetThisDevice();
    } catch {
      // 不擋登出
    }
  }

  async signOut() {
    // **先刪這台裝置的推播訂閱，再登出**（#1663）：不刪的話，上一個人的繳費提醒會繼續跳到
    // 這台裝置上 —— 換手機給家人用、補習班櫃台的共用平板都會遇到。DELETE 要帶登入 cookie，
    // 所以一定排在 signOut 之前；它自己最多等 3 秒，失敗也不擋登出。
    await this.forgetPushDevice();
    await authClient.signOut({ fetchOptions: { credentials: 'include' } });
    this.clearLocalSession();
    this._accountDisabled.set(false);
    this.router.navigate(['/login']);
  }

  /**
   * 開著頁面時帳號被停用（#3351）：`/api/me` 以外的請求回 403 `ACCOUNT_DISABLED`，由
   * `authInterceptor` 叫這裡。只清本機狀態、不打 `authClient.signOut`（伺服器已經不認這個帳號），
   * 導到登入頁帶 `reason=account-disabled`，登入頁照 #2924 S4 說明。好幾支同時 403 只導一次。
   */
  handleAccountDisabled(): void {
    if (this._accountDisabled()) return;
    this._accountDisabled.set(true);
    this.clearLocalSession();
    void this.router.navigate(['/login'], { queryParams: { reason: 'account-disabled' } });
  }

  /** 登出與被停用共用：清掉這台裝置記得的身分（不碰伺服器） */
  private clearLocalSession(): void {
    const userId = this._user()?.id;
    if (userId) storeDefaultCampus(userId, null);
    this.campusCtx.prefer(null);
    this._user.set(null);
    this._profile.set(null);
    this._roles.set([]);
    this._permissions.set([]);
    this.campusCtx.setAssigned([]);
    this.userSettings.reset();
    this.campusDefaultApplied = false;
    this._activeRole.set(null);
    localStorage.removeItem(ACTIVE_ROLE_STORAGE_KEY);
  }
}
