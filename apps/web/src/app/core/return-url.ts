/**
 * 登入後回原本那一頁（#2735 H）：從推播點進來、登入完原本要看的那頁不能丟。
 *
 * 原網址一路用 `?returnUrl=` 帶著走：guard → /login → LINE／Google 的 callbackURL（`/select-role?returnUrl=`）
 * → 選定角色後導過去。只收**站內路徑**，其他一律當沒有 —— 這個參數會被放進網址，
 * 不擋的話就是 open redirect（`?returnUrl=//evil.com` 登入完被送去別人的網站）。
 */
export const RETURN_URL_PARAM = 'returnUrl';

/** 登入流程本身的頁：回到這些等於繞圈 */
const AUTH_FLOW_PATHS = new Set(['/login', '/select-role', '/link-line']);

export function safeReturnUrl(raw: string | null | undefined): string | null {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return null;
  // 控制字元（瀏覽器解析網址時會吃掉 tab／換行，`/\t/evil.com` 會變成 `//evil.com`）
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  const base = 'http://clessia.invalid';
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.origin !== base) return null;
  if (AUTH_FLOW_PATHS.has(url.pathname)) return null;
  return raw;
}

/**
 * 選定角色之後：原網址落在這個角色的範圍（`/parent/…` 給家長）才回去，
 * 不然就進那個角色的首頁 —— 不把人塞進他這個身分看不到的頁（多角色選了別的身分時）。
 */
export function returnUrlForRole(raw: string | null | undefined, role: string): string | null {
  const safe = safeReturnUrl(raw);
  if (!safe) return null;
  // 學生本人走家長端（學生帳號 v1），他的範圍是 /parent/…
  const area = `/${role === 'student' ? 'parent' : role}`;
  const path = new URL(safe, 'http://clessia.invalid').pathname;
  return path === area || path.startsWith(area + '/') ? safe : null;
}

/** 把 returnUrl 接在一個完整網址後面（OAuth 的 callbackURL）；不合法就原樣回傳 */
export function withReturnUrl(url: string, raw: string | null | undefined): string {
  const safe = safeReturnUrl(raw);
  if (!safe) return url;
  const u = new URL(url);
  u.searchParams.set(RETURN_URL_PARAM, safe);
  return u.toString();
}
