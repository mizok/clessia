/**
 * 一次性登入連結的落點頁 `/join?t=<token>`（擁有者 12-04 實機，計畫席准）。
 *
 * QR／複製文字給的是這一頁，不是 Better Auth 的 verify（API `loginLinkLandingUrl`）：
 * LINE 掃 QR 會在 LINE 內建瀏覽器開，在那裡兌換的話綁 LINE 要帳密＋顯示在 LINE App 裡的驗證碼。
 * 所以 LINE 裡**不兌換**，請人改用手機的瀏覽器開；一般瀏覽器由 `joinRedirectGuard` 在路由啟用前就導去 verify。
 *
 * **token 不外流**：不打 API、不進 storage、不 log；只在記憶體組好網址就導過去。
 */

/**
 * 組回 verify：只收 token，網域與 callbackURL 都由這裡決定（收整條網址＝開放重導）。
 * callbackURL 同 API `loginLinkCallbackUrl`（同源 `/link-line`）。
 */
export function verifyUrlFor(token: string, apiUrl: string, origin: string): string {
  const query = new URLSearchParams({ token, callbackURL: `${origin}/link-line` });
  return `${apiUrl}/api/auth/magic-link/verify?${query}`;
}

/** LINE 官方參數：網址帶 `openExternalBrowser=1` 會改用手機預設瀏覽器開 */
export function externalBrowserHref(href: string): string {
  const url = new URL(href);
  url.searchParams.set('openExternalBrowser', '1');
  return url.toString();
}

/** 頂層導航（spec 換掉它） */
export const joinNav = {
  assign: (url: string): void => window.location.assign(url),
};
