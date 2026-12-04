import type { CanActivateFn } from '@angular/router';

import { isLineInAppBrowser } from '@core/auth-providers.service';
import { environment } from '@env/environment';

import { joinNav, verifyUrlFor } from './join.util';

/**
 * 一般瀏覽器：路由啟用前就導去 verify（不等元件、不等資料），使用者看不到這一頁。
 * LINE 內建瀏覽器、或沒有 t：放行，由 `JoinComponent` 講話（不兌換）。
 */
export const joinRedirectGuard: CanActivateFn = (route) => {
  const token = route.queryParamMap.get('t');
  if (!token || isLineInAppBrowser()) return true;
  joinNav.assign(verifyUrlFor(token, environment.apiUrl, window.location.origin));
  return false;
};
