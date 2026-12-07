import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { AuthService, ROLE_HOME } from './auth.service';
import { RETURN_URL_PARAM, returnUrlForRole, safeReturnUrl } from './return-url';

export const guestGuard: CanActivateFn = async (route) => {
  const auth = inject(AuthService);
  const router = inject(Router);

  if (!(await auth.isAuthenticatedWhenReady())) {
    return true;
  }

  // 已登入：送去他該去的地方。選過角色就直接進那個 shell，
  // 沒選過（多重角色）就先去選。
  // 登入頁帶著 returnUrl（#2735 H）：選過角色且那頁是他這個身分的，直接過去；沒選過就帶著去選
  const activeRole = auth.activeRole();
  const raw = route.queryParamMap.get(RETURN_URL_PARAM);
  const back = activeRole ? returnUrlForRole(raw, activeRole) : null;
  if (back) return router.parseUrl(back);
  if (activeRole) return router.parseUrl(ROLE_HOME[activeRole]);
  const returnUrl = safeReturnUrl(raw);
  return router.createUrlTree(['/select-role'], {
    queryParams: returnUrl ? { [RETURN_URL_PARAM]: returnUrl } : {},
  });
};
