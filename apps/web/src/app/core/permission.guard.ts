import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { unauthenticatedRedirect } from './auth.guard';
import { AuthService } from './auth.service';
import type { PagePermission } from './smart-enums/routes-catalog';

/**
 * 頁面要的權限有沒有：一個就看那一個；給好幾個＝**任一個就行**（#3472 停課頁：課程或財務都進得來，
 * 進來後各自能做的事由頁面與 API 再分）。沒宣告＝不限；空陣列＝誰都不行。選單與 `permissionGuard` 共用這支。
 */
export function anyPermission(
  need: PagePermission | undefined,
  has: (permission: string) => boolean,
): boolean {
  if (need === undefined) return true;
  return (typeof need === 'string' ? [need] : need).some(has);
}

export function permissionGuard(permission: PagePermission): CanActivateFn {
  const guard: CanActivateFn = async (_route, state) => {
    const auth = inject(AuthService);
    const router = inject(Router);

    if (!(await auth.isAuthenticatedWhenReady())) {
      return unauthenticatedRedirect(auth, router, state.url);
    }

    // Check if user has the required permission
    if (anyPermission(permission, (p) => auth.hasPermission(p))) {
      return true;
    }

    // If not, redirect to their default shell or show access denied
    // For now, redirect to matching role shell or home
    const role = auth.activeRole();
    if (role) {
      // If they are admin but don't have permission, maybe redirect to admin dashboard root
      // preventing infinite loop if root also requires permission (unlikely for dashboard home)
      return router.createUrlTree(['/' + role]);
    }

    return router.createUrlTree(['/login']);
  };

  // 守的是哪一個權限要看得見 —— 否則「路由掛了 guard」與「掛的是對的 guard」
  // 在測試裡無法區分（見 app.routes.spec.ts）。
  return Object.assign(guard, { permission });
}
