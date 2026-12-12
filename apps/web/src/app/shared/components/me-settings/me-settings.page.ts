import {
  Component,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { firstValueFrom } from 'rxjs';

import { AuthService } from '@core/auth.service';
import {
  AuthProvidersService,
  PROVIDER_NAMES,
  type ProviderId,
  isLineInAppBrowser,
} from '@core/auth-providers.service';
import { ChildScopeService } from '@core/child-scope.service';
import { ReferenceDataService } from '@core/reference-data.service';
import type { RouteObj } from '@core/smart-enums/routes-catalog';
import { handheldSignal } from '@shared/utils/handheld.util';
import { UserSettingsService, type UserSettings } from '@core/user-settings.service';
import { environment } from '@env/environment';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { PushSettingsComponent } from '@shared/components/push-settings/push-settings.component';

/** 個人資料欄（#2396：編輯 → 一顆儲存；取消時回到上次讀到／存好的值，儲存只送改過的） */
interface Profile {
  displayName: string;
  nickname: string;
  birthday: string;
  email: string;
  phone: string;
}

/**
 * 個人設定（`/admin/me`、`/teacher/me`、`/parent/me`，頭像選單進來）。三個身分同一個元件，
 * 段落看**現在的身分**出：預設分校只給管理員、預設孩子與通知只給家長／學生（計畫席 12-12）。
 *
 * - 帳號：原本「帳號設定」對話框的內容（#2390／#2396），唯讀檢視 ↔ 編輯，一次只送改過的
 * - 登入方式：LINE／Google 綁了沒（#1842 G-3），綁兩個以上才給解除（使用者 11-02）
 * - 外觀：慣用手（先只存值，手機底部列之後接）。深色等 token 做好再加（#3024）
 * - 預設分校／預設孩子：`user_settings`，改了就存
 * - 通知：`app-push-settings`（原本在家長通知頁的彈窗）
 */
@Component({
  selector: 'app-me-settings',
  imports: [FormsModule, PageOpenComponent, PushSettingsComponent],
  providers: [DialogService],
  templateUrl: './me-settings.page.html',
})
export class MeSettingsPage {
  readonly page = input<RouteObj>();

  private readonly http = inject(HttpClient);
  protected readonly auth = inject(AuthService);
  private readonly dialogService = inject(DialogService);
  private readonly messages = inject(MessageService);
  private readonly injector = inject(Injector);
  private readonly userSettings = inject(UserSettingsService);
  private readonly refData = inject(ReferenceDataService);
  private readonly childScope = inject(ChildScopeService);

  protected readonly role = this.auth.activeRole;
  protected readonly isAdmin = computed(() => this.role() === 'admin');
  /** 觸控裝置才有慣用手（#3033） */
  protected readonly handheld = handheldSignal();
  protected readonly isFamily = computed(
    () => this.role() === 'parent' || this.role() === 'student',
  );
  /** 學生帳號 v1：個人資料由行政維護，學生不自己改（API 也擋） */
  protected readonly canEdit = computed(() => this.role() !== 'student');
  /** 暱稱存在 staff 列上（#1665 Q6′）：只有人員身分看得到這一欄 */
  protected readonly hasStaffRole = computed(() =>
    this.auth.roles().some((r) => r === 'admin' || r === 'teacher'),
  );

  // ── 帳號 ─────────────────────────────────────────────────────────────
  /** A6 `.acset__in`：桌機 36、手機 44；焦點框 zinc-900 */
  protected readonly inputClass =
    'h-11 w-full min-w-0 rounded-md border border-solid border-zinc-300 bg-white px-3 text-lg text-zinc-900 focus:border-zinc-900 focus:outline-none disabled:opacity-60 wide:h-9 wide:text-base';
  protected readonly editing = signal(false);
  protected readonly saving = signal(false);
  protected readonly saveError = signal<string | null>(null);
  protected displayName = this.auth.profile()?.display_name ?? '';
  protected nickname = '';
  protected email = this.auth.user()?.email ?? '';
  protected phone = '';
  /** 原生 date 的值：yyyy-MM-dd；空字串＝沒填 */
  protected birthday = '';
  private saved: Profile = this.snapshot();

  // ── 登入方式 ─────────────────────────────────────────────────────────
  protected readonly providers = inject(AuthProvidersService).providers;
  protected readonly names = PROVIDER_NAMES;
  /** Google 一律擋 LINE 內建瀏覽器：那裡不給「綁定 Google」，改一行提示 */
  protected readonly inLineApp = isLineInAppBrowser();
  /** 綁了哪些（providerId）；null＝還在讀 */
  protected readonly linked = signal<readonly string[] | null>(null);
  protected readonly linkedLoadFailed = signal(false);
  protected readonly methodBusy = signal<ProviderId | null>(null);
  protected readonly methodError = signal<string | null>(null);
  /** 數的是伺服器回的全部帳號（伺服器擋最後一個也是這樣數），不是畫面上列的那幾個 */
  protected readonly canUnlink = computed(() => (this.linked()?.length ?? 0) >= 2);
  protected readonly onlyOneLeft = computed(() => this.linked()?.length === 1);

  // ── 外觀／預設 ───────────────────────────────────────────────────────
  protected readonly settings = computed<UserSettings>(() => this.userSettings.settings() ?? {});
  protected readonly settingsBusy = signal(false);
  protected readonly settingsError = signal<string | null>(null);
  /**
   * 還在存的那份：畫面先顯示它，存好／存失敗都清掉回到 `settings()`。失敗時綁定值有「新 → 舊」的變化，
   * Angular 才會把使用者點的那個 radio／option 改回來（只綁 settings() 的話值沒變、DOM 不回寫，看起來像存好了）
   */
  private readonly pending = signal<UserSettings | null>(null);
  protected readonly view = computed(() => this.pending() ?? this.settings());
  protected readonly hands = [
    { value: 'right', label: '右手' },
    { value: 'left', label: '左手' },
  ] as const;
  /** 只有一間分校就沒得選，整段不出 */
  protected readonly campuses = this.refData.campuses;
  protected readonly children = this.childScope.children;

  constructor() {
    void this.loadMe();
    void this.loadLinked();
    this.userSettings.get().subscribe();
    if (this.isAdmin()) this.refData.loadCampuses();
    if (this.role() === 'parent') this.childScope.load();
    // 帶錨點進來（頭像選單「登入方式」→ #login、通知頁 → #notify）：捲動的是 main，不是 window，
    // 路由的 anchorScrolling 碰不到 —— 自己捲
    const fragment = inject(ActivatedRoute).snapshot.fragment;
    if (fragment)
      afterNextRender(() => document.getElementById(fragment)?.scrollIntoView(), {
        injector: this.injector,
      });
  }

  protected setHand(hand: 'left' | 'right') {
    this.saveSettings({ ...this.view(), hand });
  }

  /** select 的值：空字串＝沒設（API 存 null） */
  protected setDefault(key: 'defaultCampusId' | 'defaultChildId', value: string) {
    this.saveSettings({ ...this.view(), [key]: value || null });
  }

  private saveSettings(next: UserSettings) {
    this.settingsBusy.set(true);
    this.settingsError.set(null);
    this.pending.set(next);
    this.userSettings.save(next).subscribe({
      next: () => {
        this.settingsBusy.set(false);
        this.pending.set(null);
        this.messages.add({ severity: 'success', summary: '已儲存' });
      },
      error: () => {
        this.settingsBusy.set(false);
        this.pending.set(null);
        this.settingsError.set('沒有存成功，請再試一次');
      },
    });
  }

  // ── 登入方式 ─────────────────────────────────────────────────────────
  private async loadLinked() {
    try {
      const linked = await this.auth.linkedProviders();
      this.linked.set(linked ?? []);
      this.linkedLoadFailed.set(linked === null);
    } catch {
      this.linked.set([]);
      this.linkedLoadFailed.set(true);
    }
  }

  protected isLinked(provider: ProviderId): boolean {
    return this.linked()?.includes(provider) ?? false;
  }

  /** 綁定：跟綁定頁同一支，瀏覽器會被導去 LINE／Google，成功回 /select-role */
  protected async link(provider: ProviderId) {
    this.methodError.set(null);
    this.methodBusy.set(provider);
    try {
      const msg = await this.auth.linkProvider(provider);
      if (msg) this.methodError.set(msg);
    } catch {
      this.methodError.set(`無法連線到 ${PROVIDER_NAMES[provider]}，請稍後再試`);
    } finally {
      this.methodBusy.set(null);
    }
  }

  protected confirmUnlink(provider: ProviderId) {
    const others = (this.linked() ?? [])
      .filter((p) => p !== provider)
      .map((p) => PROVIDER_NAMES[p as ProviderId] ?? p)
      .join('、');
    this.confirm(
      {
        message: `解除之後就不能用 ${PROVIDER_NAMES[provider]} 登入，之後請用 ${others} 登入。`,
        acceptLabel: '解除綁定',
        rejectLabel: '取消',
      },
      () => void this.unlink(provider),
    );
  }

  private async unlink(provider: ProviderId) {
    this.methodError.set(null);
    this.methodBusy.set(provider);
    try {
      const msg = await this.auth.unlinkProvider(provider);
      if (msg) this.methodError.set(msg);
    } catch {
      this.methodError.set(`解除 ${PROVIDER_NAMES[provider]} 綁定失敗，請稍後再試`);
    } finally {
      this.methodBusy.set(null);
      await this.loadLinked();
    }
  }

  // ── 帳號 ─────────────────────────────────────────────────────────────
  private async loadMe() {
    try {
      const me = await firstValueFrom(
        this.http.get<{
          displayName: string;
          email: string | null;
          phone: string | null;
          birthday: string | null;
          nickname: string | null;
        }>(`${environment.apiUrl}/api/me`),
      );
      this.displayName = me.displayName ?? '';
      this.email = me.email ?? '';
      this.phone = me.phone ?? '';
      this.birthday = me.birthday ? me.birthday.slice(0, 10) : '';
      this.nickname = me.nickname ?? '';
      this.saved = this.snapshot();
    } catch {
      // 初始值已從 auth 帶入
    }
  }

  private snapshot(): Profile {
    return {
      displayName: this.displayName.trim(),
      nickname: this.nickname.trim(),
      birthday: this.birthday,
      email: this.email.trim(),
      phone: this.phone.trim(),
    };
  }

  protected startEdit() {
    this.saveError.set(null);
    this.editing.set(true);
    afterNextRender(() => document.getElementById('me-name')?.focus(), {
      injector: this.injector,
    });
  }

  protected cancelEdit() {
    Object.assign(this, this.saved);
    this.saveError.set(null);
    this.editing.set(false);
  }

  /** 只送改過的欄位；空字串＝清掉（API 存 null） */
  private changes(): Record<string, string | null> {
    const now = this.snapshot();
    const was = this.saved;
    const out: Record<string, string | null> = {};
    if (now.displayName !== was.displayName) out['displayName'] = now.displayName;
    if (this.hasStaffRole() && now.nickname !== was.nickname)
      out['nickname'] = now.nickname || null;
    if (now.birthday !== was.birthday) out['birthday'] = now.birthday || null;
    if (now.email !== was.email) out['email'] = now.email;
    if (now.phone !== was.phone) out['phone'] = now.phone || null;
    return out;
  }

  protected save() {
    if (this.saving()) return;
    if (!this.displayName.trim()) {
      this.saveError.set('顯示名稱不能空白');
      return;
    }
    const payload = this.changes();
    if (Object.keys(payload).length === 0) {
      this.editing.set(false);
      return;
    }
    // Email 是補習班產生一次性登入連結時的查人鍵（不是登入帳號），改錯就發不出連結 —— 二次確認
    if ('email' in payload)
      this.confirm(
        {
          message: `確定要將 Email 改為「${payload['email']}」嗎？之後補習班要用新的 Email 才能幫你產生登入連結。`,
          acceptLabel: '確定修改',
          rejectLabel: '取消',
        },
        () => this.patchMe(payload),
      );
    else this.patchMe(payload);
  }

  private patchMe(payload: Record<string, string | null>) {
    this.saving.set(true);
    this.saveError.set(null);
    this.http.patch(`${environment.apiUrl}/api/me`, payload).subscribe({
      next: () => {
        this.saving.set(false);
        Object.assign(this, this.snapshot());
        this.saved = this.snapshot();
        this.editing.set(false);
        this.messages.add({ severity: 'success', summary: '已儲存' });
        void this.auth.refreshRoles();
      },
      error: (err) => {
        this.saving.set(false);
        const code = (err.error as { code?: string } | null)?.code;
        this.saveError.set(
          code === 'EMAIL_ALREADY_IN_USE' ? '此 Email 已被使用' : '儲存失敗，請稍後再試',
        );
      },
    });
  }

  private confirm(data: ConfirmDialogData, onAccept: () => void): void {
    this.dialogService
      .open(ConfirmDialogComponent, {
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        data,
      })
      ?.onClose.subscribe((ok) => {
        if (ok) onAccept();
      });
  }
}
