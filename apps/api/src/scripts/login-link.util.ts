/**
 * magic-link 兌換完成後要導去的位置：**綁定 LINE 的頁面**。
 *
 * 點連結進來的人下一步就是綁定 —— 直接落在那一頁，不要他自己去找。破窗用的人
 * 不想綁的話那一頁有「稍後再說」。
 *
 * **一定要是前端**。導到 API 自己的網域的話，使用者兌換完會看到一坨 JSON 而不是
 * 登入後的畫面 —— 而且那個狀態下 session 其實已經建立了，症狀會很難懂。
 */
export function loginLinkCallbackUrl(webUrl: string): string {
  const trimmed = webUrl.trim();

  if (!trimmed) {
    throw new Error('WEB_URL 未設定 —— 沒有它就不知道兌換後要把人導去哪');
  }

  let origin: string;
  try {
    origin = new URL(trimmed).origin;
  } catch {
    throw new Error(`WEB_URL 不是合法網址：${trimmed}`);
  }

  return `${origin}/link-line`;
}

/**
 * QR／複製文字給出去的網址：**web 的落點頁 `/join?t=<token>`**，不是 Better Auth 的 verify URL。
 *
 * 台灣使用者幾乎都用 LINE 掃 QR：直接指 verify 的話連結在 LINE 內建瀏覽器裡就被兌換掉，
 * 之後綁 LINE 要帳密＋顯示在 LINE App 裡的驗證碼（人在 LINE 的瀏覽器裡看不到）。
 * 落點頁在 LINE 裡不兌換、請人改用手機的瀏覽器開；一般瀏覽器立刻導去 verify（擁有者 12-04 實機）。
 *
 * **只帶 token**：帶整條 verify URL 的話落點頁就成了「導去參數裡任何網址」＝開放重導。
 * web 自己組回 verify（`features/public/pages/join/join.util.ts` 的 `verifyUrlFor`），
 * callbackURL 同 `loginLinkCallbackUrl`。抽不到 token 回 null（呼叫端照「沒交出連結」處理）。
 */
export function loginLinkLandingUrl(webUrl: string, verifyUrl: string): string | null {
  const callback = loginLinkCallbackUrl(webUrl);
  const token = new URL(verifyUrl).searchParams.get('token');
  if (!token) return null;
  return `${new URL(callback).origin}/join?t=${encodeURIComponent(token)}`;
}
