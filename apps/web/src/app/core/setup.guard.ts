import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { catchError, map, of } from 'rxjs';
import { AuthService } from './auth.service';
import { SetupProgressService } from './setup-progress.service';
import { RoutesCatalog } from './smart-enums/routes-catalog';

/** 建置完成過一次就不再問：完成不會倒退回未完成（資料刪光是極端情況，不值得每次多一支請求） */
let knownComplete = false;

/**
 * 管理端首頁：機構還沒建置完，帶去「建置進度」（易用性策略 E，擁有者 12-10 裁）。
 * 只對有 `manage_org_settings` 的人 —— 受限主任建不了機構層的東西，帶過去只會卡住（計畫席 12-10）。
 * 讀失敗就放行：看不到進度不該擋住首頁。
 */
export const setupGuard: CanActivateFn = () => {
  if (knownComplete || !inject(AuthService).hasPermission('manage_org_settings')) return true;
  const router = inject(Router);
  return inject(SetupProgressService)
    .get()
    .pipe(
      map((p) => {
        knownComplete = p.complete;
        return p.complete || router.parseUrl(RoutesCatalog.ADMIN_SETTINGS_SETUP.absolutePath);
      }),
      catchError(() => of(true)),
    );
};

/** 測試用：模組層的記憶要能清 */
export function resetSetupGuardMemo(): void {
  knownComplete = false;
}
