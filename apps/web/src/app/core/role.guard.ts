import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { MessageService } from 'primeng/api';
import { unauthenticatedRedirect } from './auth.guard';
import { AuthService, type UserRole } from './auth.service';
import { RETURN_URL_PARAM, safeReturnUrl } from './return-url';
import { RoutesCatalog } from './smart-enums/routes-catalog';

export function roleGuard(...allowed: UserRole[]): CanActivateFn {
  return async (_route, state) => {
    const auth = inject(AuthService);
    const router = inject(Router);

    if (!(await auth.isAuthenticatedWhenReady())) {
      return unauthenticatedRedirect(auth, router, state.url);
    }

    const active = auth.activeRole();
    if (active && allowed.includes(active)) {
      return true;
    }

    // 目前的身分進不了這頁：去選身分（帶著原網址，選對身分就回來，#2735 H）；沒有身分就去登入
    if (auth.roles().length === 0) return router.createUrlTree(['/login']);
    const returnUrl = safeReturnUrl(state.url);
    return router.createUrlTree(['/select-role'], {
      queryParams: returnUrl ? { [RETURN_URL_PARAM]: returnUrl } : {},
    });
  };
}

/**
 * 學生帳號 v1：家長端裡「只給家長」的頁（錢與申請，`RoutesCatalog.PARENT_ONLY`）。
 * 掛在 `roleGuard('parent', 'student')` 底下，所以到這裡一定已登入、身分是兩者之一。
 *
 * 學生直接回首頁，**不走 roleGuard 的選身分**：學生只有一個身分，而 returnUrl 又落在 /parent 範圍內，
 * 選完會被送回同一頁 —— 無限轉址。
 */
export const parentOnlyGuard: CanActivateFn = () => {
  if (inject(AuthService).activeRole() !== 'student') return true;
  // #2924 S5：默默回首頁會讓人以為連結壞了；說一句這頁是家長的
  inject(MessageService).add({ severity: 'info', summary: '這一頁只有家長看得到' });
  return inject(Router).createUrlTree([RoutesCatalog.PARENT_DASHBOARD.absolutePath]);
};
