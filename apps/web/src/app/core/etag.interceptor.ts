import { HttpResponse, type HttpInterceptorFn } from '@angular/common/http';
import { environment } from '@env/environment';
import { map } from 'rxjs';

/** 記住的網址數上限（日期在網址裡，開久了會一直長） */
const MAX_ENTRIES = 200;
const seen = new Map<string, { etag: string; body: unknown }>();

export type EtagResult = 'same' | 'changed';
const listeners = new Set<(r: EtagResult) => void>();
/**
 * 每個 API GET 回應都報一次：ETag 跟上次同網址相同＝`same`，其餘（第一次、換了、沒有 ETag）＝`changed`。
 * `liveRefresh` 用它判斷「這輪重讀有沒有東西變」，不看頁面怎麼包 body（forkJoin 新陣列、並行亂序都不影響）。
 */
export function onEtagResult(cb: (r: EtagResult) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
const report = (r: EtagResult) => listeners.forEach((cb) => cb(r));

/**
 * API GET 的 ETag 跟同一個網址上次相同 → 交回**上次那份 body 物件**（自動刷新，12-04）。
 *
 * 瀏覽器自己帶 `If-None-Match`、把伺服器的 304 轉成 200＋快取 body（`api/src/middleware/json-etag.ts`），
 * 所以 JS 看不到 304，只看得到 ETag 沒變。引用不變 → 頁面 `signal.set` 不通知、畫面不重排。
 * 選 ETag 比對而不是 body hash：伺服器已經算過雜湊了。
 */
export const etagInterceptor: HttpInterceptorFn = (req, next) => {
  if (req.method !== 'GET' || !req.url.startsWith(environment.apiUrl)) return next(req);
  const key = req.urlWithParams;
  return next(req).pipe(
    map((event) => {
      if (!(event instanceof HttpResponse)) return event;
      const etag = event.headers.get('ETag');
      if (!etag) {
        report('changed');
        return event;
      }
      const prev = seen.get(key);
      seen.delete(key);
      if (prev?.etag === etag) {
        seen.set(key, prev);
        report('same');
        return event.clone({ body: prev.body });
      }
      report('changed');
      seen.set(key, { etag, body: event.body });
      // ponytail: 超過上限丟最舊的一筆（Map 依插入順序）
      if (seen.size > MAX_ENTRIES) seen.delete(seen.keys().next().value!);
      return event;
    }),
  );
};
