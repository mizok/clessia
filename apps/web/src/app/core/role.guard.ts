import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { unauthenticatedRedirect } from './auth.guard';
import { AuthService, type UserRole } from './auth.service';
import { RETURN_URL_PARAM, safeReturnUrl } from './return-url';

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
