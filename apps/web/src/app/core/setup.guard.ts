import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { catchError, map, of } from 'rxjs';
import { AuthService } from './auth.service';
import { SetupProgressService } from './setup-progress.service';
import { RoutesCatalog } from './smart-enums/routes-catalog';

/**
 * 管理端首頁：機構還沒建置完，帶去「開始使用」（易用性策略 E，擁有者 12-10 裁）。
 * 只對有 `manage_org_settings` 的人 —— 受限主任建不了機構層的東西，帶過去只會卡住（計畫席 12-10）。
 * 讀失敗就放行：看不到進度不該擋住首頁。完成過一次就不再問（`SetupProgressService.complete`）。
 */
export const setupGuard: CanActivateFn = () => {
  const setup = inject(SetupProgressService);
  if (setup.complete() || !inject(AuthService).hasPermission('manage_org_settings')) return true;
  const router = inject(Router);
  return setup.get().pipe(
    map((p) => p.complete || router.parseUrl(RoutesCatalog.ADMIN_GETTING_STARTED.absolutePath)),
    catchError(() => of(true)),
  );
};

/**
 * 「開始使用」頁只在建置未完成時存在（擁有者 12-11 裁）：完成了就導回儀表板。
 * 讀失敗放行：頁面自己會顯示讀取失敗、可以重試。
 */
export const gettingStartedGuard: CanActivateFn = () => {
  const setup = inject(SetupProgressService);
  const dashboard = inject(Router).parseUrl(RoutesCatalog.ADMIN_DASHBOARD.absolutePath);
  if (setup.complete()) return dashboard;
  return setup.get().pipe(
    map((p) => (p.complete ? dashboard : true)),
    catchError(() => of(true)),
  );
};
