import type { CanActivateFn } from '@angular/router';

import { isLineInAppBrowser } from '@core/auth-providers.service';
import { environment } from '@env/environment';

import { joinNav, verifyUrlFor } from './join.util';

/**
 * 一般瀏覽器：路由啟用前就導去 verify（不等元件、不等資料），使用者看不到這一頁。
 * LINE 內建瀏覽器、或沒有 t：放行，由 `JoinComponent` 講話（不兌換）。
 *
 * **導走之後回一個永遠不結束的 promise，不回 false**（擁有者 12-04 實機：按「繼續」到了外部瀏覽器卻沒進綁定頁）。
 * 回 false 的話 router 取消這次初次導航、把網址換回 `/`（再被導去 `/login`）——
 * 這個 SPA 網址替換發生在 `location.assign` 還在進行中的時候，Safari 會把 assign 取消，人就停在登入頁。
 * 讓 router 一直等著，它就不做任何收尾導航，頁面由 assign 帶走。
 */
export const joinRedirectGuard: CanActivateFn = (route) => {
  const token = route.queryParamMap.get('t');
  if (!token || isLineInAppBrowser()) return true;
  joinNav.assign(verifyUrlFor(token, environment.apiUrl, window.location.origin));
  // ponytail: 永遠 pending —— 這一頁本來就要被 assign 換掉，沒有「之後」
  return new Promise<boolean>(() => undefined);
};
