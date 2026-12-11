import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DynamicDialogRef } from 'primeng/dynamicdialog';
import { AuthService } from '@core/auth.service';
import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';

/** 哪一個設定；決定「改設定」連到設定頁哪個分頁、哪一段（錨點＝設定頁段落的 id） */
export type SettingSourceKey =
  'attendance-responsible' | 'attendance-mode' | 'finance' | 'payment-info';

/**
 * 每個設定：連到哪（頁、錨點）＋**改得動要哪些權限**（全部都要有）。門檻對齊 API 的寫入檢查，
 * 不然會給出點了才發現改不了的連結（#3001 退件）
 */
const TARGET: Record<SettingSourceKey, readonly [RouteObj, string | undefined, readonly string[]]> =
  {
    'attendance-responsible': [
      RoutesCatalog.ADMIN_SETTINGS_GENERAL,
      'attendance-responsible',
      ['manage_org_settings'],
    ],
    // 點名方式是每間分校各自的（分校表單裡），連到分校分頁；API campuses.ts 要 manage_org_settings
    'attendance-mode': [RoutesCatalog.ADMIN_CAMPUSES, undefined, ['manage_org_settings']],
    // API org-settings.ts：路由要 manage_org_settings，碰到財務欄位另外要 manage_finance（設定頁那段也要它才畫）
    finance: [
      RoutesCatalog.ADMIN_SETTINGS_GENERAL,
      'finance',
      ['manage_org_settings', 'manage_finance'],
    ],
    // 收款帳戶每間分校各自填（沒填沿用機構的），連到分校分頁；API campuses.ts 與分校表單都只看 manage_finance
    'payment-info': [RoutesCatalog.ADMIN_CAMPUSES, undefined, ['manage_finance']],
  };

/**
 * 繳費期限留白時的「依設定：開立日起 14 天」（#2991 第 10 列）。只寫天數、不算日期（日期只由後端算）；
 * 讀不到設定（沒有財務權限，API 不給這個 key）時寫設定名
 */
export function dueSourceValue(days: number | undefined): string {
  return days === undefined ? '預設繳費期限' : `開立日起 ${days} 天`;
}

/**
 * 折算試算旁的「依設定：按堂數折算（…）」（#2991 第 12 列）。字跟設定頁「插班退班怎麼折算」的選項同一組；
 * 讀不到設定（沒有財務權限，API 不給這個 key）時寫設定名，不猜。
 */
export function prorationSourceValue(basis: 'days' | 'sessions' | undefined): string {
  // 按堂數時，沒選班或那段期間一堂都沒排，伺服器改按天數（算式會寫「依剩餘天數」）——寫出來，不然兩句打架
  if (basis === 'sessions') return '按堂數折算（算不出堂數時按天數）';
  if (basis === 'days') return '按天數折算';
  return '插班退班怎麼折算';
}

/**
 * 「依設定：行政點名 · 改設定」（易用性策略第 5 線）：句子的行為由機構／分校設定決定時，旁邊寫出來源，
 * 不然兩端看到的不一樣（老師端不能點名、管理端以為老師會點）卻不知道為什麼。
 * 盤點見 #2991。
 *
 * 「改設定」只給**管理端、有那個設定寫入權限**的人（`TARGET` 每個 key 的門檻；帳務的要 `manage_finance`）；
 * 沒權限的管理員只看到「依設定：…」——知道是設定，不給點了才 403 的連結。
 *
 * **只用在管理端頁面**（擁有者 12-11 裁）：家長端、老師端只寫白話那句（「日到班：刷卡一次，…」「每堂由行政人員點名。」），
 * 不出現「依設定」——那是管理者的說法。`activeRole` 的檢查留著，是防共用元件（點名名單）被放回非管理端時多一道。
 */
@Component({
  selector: 'app-setting-source',
  imports: [RouterLink],
  template: `依設定：{{ value() }}
    @if (canEdit()) {
      ·
      <a
        class="inline-flex min-h-11 items-center font-semibold text-inherit underline underline-offset-2 wide:min-h-0"
        [routerLink]="target()[0].absolutePath"
        [fragment]="target()[1]"
        (click)="dialogRef?.close()"
        >改設定</a
      >
    }`,
  // 字色跟著所在的句子（色面上是 band-ink、白底上是灰），只定字級
  host: { class: 'text-sm', 'data-testid': 'setting-source' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingSourceComponent {
  private readonly auth = inject(AuthService);
  /**
   * 放在 PrimeNG 動態對話框裡（手動開一張、帳單詳情）時：換頁不會帶走對話框，會蓋在設定頁上。
   * 點「改設定」先關掉它（同按 ✕）；不在對話框裡是 null
   */
  protected readonly dialogRef = inject(DynamicDialogRef, { optional: true });

  /** 生效值，用使用者的話（「行政點名」「日到班」「按堂數」） */
  readonly value = input.required<string>();
  readonly setting = input.required<SettingSourceKey>();

  protected readonly target = computed(() => TARGET[this.setting()]);
  protected readonly canEdit = computed(
    () =>
      this.auth.activeRole() === 'admin' &&
      this.target()[2].every((permission) => this.auth.hasPermission(permission)),
  );
}
