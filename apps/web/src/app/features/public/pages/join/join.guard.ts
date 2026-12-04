import { inject } from '@angular/core';
import type { CanActivateFn } from '@angular/router';

import { AuthService } from '@core/auth.service';
import { isLineInAppBrowser } from '@core/auth-providers.service';
import { environment } from '@env/environment';

import { joinNav, verifyUrlFor } from './join.util';

/**
 * 沒登入的一般瀏覽器：路由啟用前就導去 verify，使用者看不到這一頁。
 * 放行、由 `JoinComponent` 畫卡的三種情況：LINE 內建瀏覽器（不兌換）、沒有 t、**已經登入**
 * （擁有者 12-04：兌換會把現在的帳號換掉，先問一次）。
 *
 * 已登入與否等 `auth.ready`：那趟 `/api/me` 是 index.html 在下載 bundle 時就先發的（#1595 P3a），
 * 走到這裡通常已經回來，沒登入的人不會因此多等。401 與讀不到都當沒登入，照舊導走。
 *
 * 導走之後回永遠不結束的 promise、不回 `false`：回 `false` 時 router 會取消初次導航、
 * 先把網址換回 `/` 才被 assign 帶走（本機量得到這一筆多出來的導航）；讓 router 一直等著就沒有這筆。
 */
export const joinRedirectGuard: CanActivateFn = async (route) => {
  const token = route.queryParamMap.get('t');
  if (!token || isLineInAppBrowser()) return true;
  if (await inject(AuthService).isAuthenticatedWhenReady()) return true;
  joinNav.assign(verifyUrlFor(token, environment.apiUrl, window.location.origin));
  // ponytail: 永遠 pending —— 這一頁本來就要被 assign 換掉，沒有「之後」
  return new Promise<boolean>(() => undefined);
};
