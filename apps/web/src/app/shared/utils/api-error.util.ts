import { HttpErrorResponse } from '@angular/common/http';

/**
 * 從 API 錯誤回應裡取出一句人看得懂的話，永遠回字串，永遠不把物件直接塞進畫面。
 *
 * 這個專案的錯誤回應**有兩種不同形狀**，呼叫端常常只認得其中一種：
 * - **業務邏輯拋的**：`{ error: string, code? }`（`apps/api/src/index.ts` 的 `onError`
 *   與大多數 route 手寫的 `c.json({ error: '...' }, 4xx)`）
 * - **Zod 驗證失敗的**：`{ success: false, error: ZodError }`——**`error` 是物件不是
 *   字串**，因為全 API 沒有任何一處設定 `defaultHook`（`@hono/zod-openapi` 的預設
 *   行為）。既有的 `err.error?.error` 寫法在這種形狀下會塞進畫面，Angular 模板把
 *   物件轉成字串顯示就是 `[object Object]`——tester 在餐費「確認名單」撞到的就是這個。
 *
 * 這支只治前端這一半（不管上游哪種形狀，畫面上一定是一句話）。後端讓兩種形狀
 * 收斂成一種是另一個題目，不在這支處理範圍。
 */
export function extractErrorMessage(err: unknown, fallback = '請稍後再試'): string {
  if (!(err instanceof HttpErrorResponse)) return fallback;

  const body: unknown = err.error;

  if (typeof body === 'string' && body.trim().length > 0) return body;

  if (body && typeof body === 'object') {
    const inner = (body as Record<string, unknown>)['error'];

    if (typeof inner === 'string' && inner.trim().length > 0) return inner;

    // Zod 驗證失敗的形狀：inner 是 { name: 'ZodError', message: string }
    if (inner && typeof inner === 'object') {
      const message = (inner as Record<string, unknown>)['message'];
      if (typeof message === 'string' && message.trim().length > 0) return message;
    }

    const message = (body as Record<string, unknown>)['message'];
    if (typeof message === 'string' && message.trim().length > 0) return message;
  }

  return fallback;
}

/**
 * 操作失敗的說明（#2621 C-29 後半，rules/ui-wording「操作失敗」）：帶原因與下一步，**網路與權限分開講**。
 * 連不上（status 0）與沒權限（403）用固定句；其餘用伺服器的那句（業務錯誤本來就寫好了原因），
 * 都沒有才退回「〇〇沒有完成，請再試一次。」。`what` 是動作名，例：「調課」。
 * 不要求 `HttpErrorResponse` 實例：呼叫端拿到的常是 `{ status, error }` 形狀的物件
 */
export function operationErrorMessage(err: unknown, what: string): string {
  const e = (err ?? {}) as { status?: number; error?: unknown };
  if (e.status === 0) return `連不上伺服器，${what}沒有完成。檢查網路後再試一次。`;
  if (e.status === 403) return `你沒有${what}的權限，請找有權限的管理員。`;
  const body = e.error as { error?: unknown; message?: unknown } | string | undefined;
  if (typeof body === 'string' && body.trim()) return body;
  if (body && typeof body === 'object') {
    if (typeof body.error === 'string' && body.error.trim()) return body.error;
    if (typeof body.message === 'string' && body.message.trim()) return body.message;
  }
  return extractErrorMessage(err, `${what}沒有完成，請再試一次。`);
}
