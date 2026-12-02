import type { SupabaseClient } from '@supabase/supabase-js';
import type { Context } from 'hono';

import type { AppEnv } from '../index';
import { logAudit } from '../utils/audit';
import { auditFieldDiff } from './audit-diff';
import { getCampusScope } from './campus-scope';
import { resourceCampusAllowed } from './campus-write-guard';
import { findInOrg, inOrg } from './org-scope';
import { DbUuidSchema } from './validation';
import { waitUntilFrom } from './wait-until';

/**
 * 分校照片與課程封面（#2695）。物件放 public bucket `media`，DB 欄位只存路徑，網址由這裡組。
 * bucket 本身也限 5 MB、png/jpeg（migration 20261202224727）—— 這裡擋是為了回人話，不是唯一防線。
 */
export const MEDIA_BUCKET = 'media';
export const MEDIA_MAX_BYTES = 5 * 1024 * 1024;
export const MEDIA_REJECT_MESSAGE = '只收 PNG／JPG，5 MB 以內';

/**
 * 路由裡取 Storage 網址的根。精簡測試 app 不帶 env（幾十支既有 spec 這樣組），沒 env 就當空字串 ——
 * 只影響「有圖時」的網址，正式與 wrangler dev 一定有 SUPABASE_URL。
 */
export const supabaseUrlOf = (c: Context<AppEnv>): string =>
  (c.env as Partial<AppEnv['Bindings']> | undefined)?.SUPABASE_URL ?? '';

export function mediaUrl(supabaseUrl: string, path: unknown): string | null {
  return typeof path === 'string' && path
    ? `${supabaseUrl}/storage/v1/object/public/${MEDIA_BUCKET}/${path}`
    : null;
}

/** 看檔頭不看 Content-Type —— 副檔名與 MIME 都是呼叫端說了算 */
export function sniffImage(bytes: Uint8Array): { ext: 'png' | 'jpg'; contentType: string } | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ext: 'png', contentType: 'image/png' };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', contentType: 'image/jpeg' };
  }
  return null;
}

export type MediaResult =
  { ok: true; path: string | null } | { ok: false; status: 422 | 500; error: string; code: string };

/**
 * 換圖（`file`）或拿掉圖（`file === null`）。順序：**先傳新檔 → 寫欄位 → 成功才刪舊檔**。
 * 反過來的話，寫欄位失敗會留下「欄位指向已刪的檔」；這個順序最壞只是 Storage 多一個孤兒檔。
 * 刪舊檔失敗只記 log，不回錯 —— 欄位已經換好，對使用者來說事情做完了。
 *
 * 呼叫端負責先確認 id 在 org 與分校範圍內（c1），並傳入讀到的舊路徑。
 */
export async function replaceMedia(
  supabase: SupabaseClient,
  target: {
    table: 'campuses' | 'courses';
    column: 'photo_path' | 'cover_path';
    orgId: string;
    id: string;
    oldPath: string | null;
  },
  file: File | null,
): Promise<MediaResult> {
  const { table, column, orgId, id, oldPath } = target;
  const storage = supabase.storage.from(MEDIA_BUCKET);

  let newPath: string | null = null;
  if (file) {
    if (file.size > MEDIA_MAX_BYTES) {
      return { ok: false, status: 422, error: MEDIA_REJECT_MESSAGE, code: 'INVALID_IMAGE' };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const kind = sniffImage(bytes);
    if (!kind) {
      return { ok: false, status: 422, error: MEDIA_REJECT_MESSAGE, code: 'INVALID_IMAGE' };
    }
    // 每次新檔名：public URL 會被 CDN 快取，覆寫同名檔家長會看到舊圖
    newPath = `${orgId}/${table}/${id}/${crypto.randomUUID()}.${kind.ext}`;
    const { error } = await storage.upload(newPath, bytes, { contentType: kind.contentType });
    if (error)
      return { ok: false, status: 500, error: '上傳失敗，請再試一次', code: 'UPLOAD_FAILED' };
  }

  const { error } = await inOrg(
    supabase
      .from(table)
      .update({ [column]: newPath })
      .eq('id', id),
    orgId,
  );
  if (error) {
    if (newPath) await storage.remove([newPath]);
    return { ok: false, status: 500, error: '儲存失敗，請再試一次', code: 'UPDATE_FAILED' };
  }

  if (oldPath && oldPath !== newPath) {
    const { error: removeError } = await storage.remove([oldPath]);
    if (removeError) console.warn(`[media] 刪舊檔失敗 ${oldPath}: ${removeError.message}`);
  }
  return { ok: true, path: newPath };
}

const TARGETS = {
  campus: { table: 'campuses', column: 'photo_path', label: '分校', campusOf: 'id' },
  course: { table: 'courses', column: 'cover_path', label: '課程', campusOf: 'campus_id' },
} as const;

/**
 * `PUT /{id}/photo|cover`（multipart `file`）與 `DELETE` 同一支。授權同那張表的其他寫入：
 * 角色與 write 權限在 index.ts 的 mount 擋；這裡擋 org（別 org 的 id 回 404，c1）與分校範圍（403，#1133）。
 * 回 `{ data: { url } }`，url 為 null ＝ 已拿掉。
 */
export async function handleMediaWrite(c: Context<AppEnv>, kind: keyof typeof TARGETS) {
  const { table, column, label, campusOf } = TARGETS[kind];
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const id = c.req.param('id') ?? '';
  const notFound = () => c.json({ error: `${label}不存在`, code: 'NOT_FOUND' }, 404);
  if (!DbUuidSchema.safeParse(id).success) return notFound();

  const row = await findInOrg(supabase, table, orgId, id, '*');
  if (!row) return notFound();
  if (!resourceCampusAllowed(getCampusScope(c), row[campusOf] as string | null)) {
    // 跟同表其他寫入一致：分校回 403（#1133），課程範圍外跟不存在一樣回 404（#2493 W2）
    return kind === 'course'
      ? notFound()
      : c.json({ error: `沒有這個${label}的權限`, code: 'FORBIDDEN' }, 403);
  }

  let file: File | null = null;
  if (c.req.method === 'PUT') {
    const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    if (!(body['file'] instanceof File)) {
      return c.json({ error: MEDIA_REJECT_MESSAGE, code: 'INVALID_IMAGE' }, 422);
    }
    file = body['file'];
  }

  const result = await replaceMedia(
    supabase,
    { table, column, orgId, id, oldPath: (row[column] as string | null) ?? null },
    file,
  );
  if (!result.ok) return c.json({ error: result.error, code: result.code }, result.status);

  logAudit(
    supabase,
    {
      orgId,
      userId: c.get('userId'),
      resourceType: kind,
      resourceId: id,
      resourceName: (row['name'] as string | null) ?? null,
      action: 'update',
      details: auditFieldDiff(row, { [column]: result.path }),
    },
    waitUntilFrom(c),
  );
  return c.json({ data: { url: mediaUrl(supabaseUrlOf(c), result.path) } }, 200);
}
