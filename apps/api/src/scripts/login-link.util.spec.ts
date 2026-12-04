import { describe, expect, it } from 'vitest';

import { loginLinkCallbackUrl, loginLinkLandingUrl } from './login-link.util';

// 兌換連結之後要落在前端，不是 API。落錯地方的話使用者會看到一坨 JSON。
describe('loginLinkCallbackUrl', () => {
  // 點連結進來的人下一步就是綁定 LINE —— 直接落在那一頁，不要他自己找
  it('導到綁定 LINE 的頁面', () => {
    expect(loginLinkCallbackUrl('https://app.example.com')).toBe(
      'https://app.example.com/link-line',
    );
  });

  it('尾斜線不會變成雙斜線', () => {
    expect(loginLinkCallbackUrl('https://app.example.com/')).toBe(
      'https://app.example.com/link-line',
    );
  });

  it('本機開發也要能用', () => {
    expect(loginLinkCallbackUrl('http://localhost:4200')).toBe('http://localhost:4200/link-line');
  });

  // WEB_URL 沒設時導到 API 自己的網域，使用者會看到 JSON 而不是登入畫面 —— 寧可早點爆
  it('WEB_URL 空的時候丟錯，不要默默產生壞連結', () => {
    expect(() => loginLinkCallbackUrl('')).toThrow(/WEB_URL/);
    expect(() => loginLinkCallbackUrl('   ')).toThrow(/WEB_URL/);
  });

  it('不是合法網址就丟錯', () => {
    expect(() => loginLinkCallbackUrl('not-a-url')).toThrow(/WEB_URL/);
  });
});

// 擁有者 12-04 實機：LINE 掃 QR → 連結在 LINE 內建瀏覽器被兌換 → 綁 LINE 要帳密＋看不到的驗證碼。
// 給出去的改成 web 落點頁，LINE 裡不兌換；token 原樣帶過去（web 的 join.util.spec 守組回 verify 那一半，
// 兩邊用同一個 token 字串）
describe('loginLinkLandingUrl', () => {
  const TOKEN = 'aB3-_~.xYz09';
  const verify = `https://api.example.com/api/auth/magic-link/verify?token=${TOKEN}&callbackURL=${encodeURIComponent('https://app.example.com/link-line')}`;

  it('指 web 的 /join，只帶 token（原樣），不帶 verify 網址', () => {
    const url = loginLinkLandingUrl('https://app.example.com/', verify)!;
    expect(url).toBe(`https://app.example.com/join?t=${TOKEN}`);
    expect(new URL(url).searchParams.get('t')).toBe(TOKEN);
    expect(url).not.toContain('verify');
    expect(url).not.toContain('callbackURL');
  });

  it('需要編碼的字元編過去、讀回來一樣', () => {
    const odd = 'a+b/c=d';
    const url = loginLinkLandingUrl(
      'https://app.example.com',
      `https://api.example.com/api/auth/magic-link/verify?token=${encodeURIComponent(odd)}`,
    )!;
    expect(new URL(url).searchParams.get('t')).toBe(odd);
  });

  it('verify 網址沒有 token → null（呼叫端照「沒交出連結」處理）', () => {
    expect(
      loginLinkLandingUrl(
        'https://app.example.com',
        'https://api.example.com/api/auth/magic-link/verify',
      ),
    ).toBeNull();
  });
});
