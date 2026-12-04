import { createMiddleware } from 'hono/factory';

/**
 * JSON GET 的 ETag／304（「看現況」四頁的自動刷新，12-04）。
 *
 * 頁面開著每 30／60 秒重讀一次；資料沒變時回 304，省下 body。web 端靠 ETag 判斷「沒變」，
 * 回上一份 body 的引用，signal 不通知、畫面不重排（`apps/web/src/app/core/etag.interceptor.ts`）。
 *
 * - **掛在 authMiddleware 之後**：401／403 是 `!ok`，本來就不算 ETag
 * - **只算 `application/json`**：檔案下載、串流不碰（不 clone 大檔去算雜湊）
 * - `Cache-Control: private, no-cache`：瀏覽器可以存，但每次都得回來驗 —— 不會拿過期的資料顯示
 * - 不用 hono/etag：它對所有 content-type 都算，沒有排除的開口
 */
export const jsonEtag = createMiddleware(async (c, next) => {
  await next();
  if (c.req.method !== 'GET' || !c.res.ok) return;
  if (!c.res.headers.get('content-type')?.includes('application/json')) return;

  const body = await c.res.clone().arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', body));
  const tag = `W/"${Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')}"`;

  const ifNoneMatch = c.req.header('If-None-Match') ?? '';
  const matched = ifNoneMatch.split(',').some((t) => t.trim().replace(/^W\//, '') === tag.slice(2));
  if (matched) {
    c.res = new Response(null, {
      status: 304,
      headers: { ETag: tag, 'Cache-Control': 'private, no-cache' },
    });
    return;
  }
  c.res.headers.set('ETag', tag);
  c.res.headers.set('Cache-Control', 'private, no-cache');
});
