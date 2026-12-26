import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';

import type { AppEnv } from '../index';
import { NullableDbUuidSchema } from '../lib/validation';

/**
 * 個人設定（`user_settings`，頭像選單 →「個人設定」頁）。掛在 `/api/me` 底下：
 * **只有自己的** —— `user_id` 一律取自 session，body 只收設定本身（c1）。
 *
 * 預設分校／預設孩子是**偏好不是權限**：存什麼都不會讓人看到範圍外的資料（分校範圍由
 * `getCampusScope`、孩子由 parent 端各路由判）；前端拿到清單裡沒有的 id 就當沒設。
 * 深色模式等 token 做好再加（#3024）。
 */
export const SettingsSchema = z
  .object({
    /** 慣用手：手機底部列靠哪一邊（先只存值） */
    hand: z.enum(['left', 'right']).optional(),
    /** 管理員：登入後停在哪間分校 */
    defaultCampusId: NullableDbUuidSchema.optional(),
    /** 家長：進家長端先看哪個孩子 */
    defaultChildId: NullableDbUuidSchema.optional(),
  })
  .strict()
  .openapi('UserSettings');

const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const db500 = {
  description: '資料庫錯誤',
  content: { 'application/json': { schema: ErrorSchema } },
};
const ok = (description: string) => ({
  description,
  content: { 'application/json': { schema: SettingsSchema } },
});

const app = new OpenAPIHono<AppEnv>();

// GET /api/me/settings —— 沒有那一列＝全部用預設（回 {}）
app.openapi(
  createRoute({
    method: 'get',
    path: '/settings',
    tags: ['Me'],
    responses: { 200: ok('自己的設定'), 500: db500 },
  }),
  async (c) => {
    const { data, error } = await c
      .get('supabase')
      .from('user_settings')
      .select('settings')
      .eq('user_id', c.get('userId'))
      .maybeSingle();
    if (error) return c.json({ error: '讀取失敗', code: 'DB_ERROR' }, 500);
    // 存著的形狀可能比現在的 schema 舊／新：不認得的鍵丟掉，不讓一個壞值擋掉整頁
    const parsed = z
      .object(SettingsSchema.shape)
      .safeParse((data as { settings?: unknown } | null)?.settings ?? {});
    return c.json(parsed.success ? parsed.data : {}, 200);
  },
);

// PUT /api/me/settings —— 整份覆寫（前端手上就是整份）
app.openapi(
  createRoute({
    method: 'put',
    path: '/settings',
    tags: ['Me'],
    request: { body: { content: { 'application/json': { schema: SettingsSchema } } } },
    responses: { 200: ok('已儲存'), 500: db500 },
  }),
  async (c) => {
    const settings = c.req.valid('json');
    const { error } = await c
      .get('supabase')
      .from('user_settings')
      .upsert(
        { user_id: c.get('userId'), settings, updated_at: new Date().toISOString() },
        { onConflict: 'user_id' },
      );
    if (error) return c.json({ error: '儲存失敗', code: 'DB_ERROR' }, 500);
    return c.json(settings, 200);
  },
);

export default app;
