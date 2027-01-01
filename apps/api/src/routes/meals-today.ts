import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';

import type { AppEnv } from '../index';
import { campusFilterIds, getCampusScope } from '../lib/campus-scope';
import { getAuth } from '../lib/get-auth';
import { mealsToday } from '../lib/meals-today';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { DbUuidSchema } from '../lib/validation';

/**
 * GET /api/meals-today —— 今天誰訂了便當（#3705 D），掛載要 `basic_operations`。
 * 只有台北的今天（不收日期參數），欄位見 `lib/meals-today.ts`；改便當名單走財務的 `/api/meals`。
 */
const app = new OpenAPIHono<AppEnv>();

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('MealsTodayError');

const RowSchema = z.object({
  studentId: z.string(),
  studentName: z.string(),
  campusName: z.string(),
  sessions: z.array(
    z.object({ className: z.string(), startTime: z.string(), onLeave: z.boolean() }),
  ),
  classElsewhere: z.boolean(),
});

app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Meals'],
    summary: '今天誰訂了便當（唯讀、沒有金額）',
    request: {
      // 頂欄分校：只能縮小範圍（越權指名由 campusRequestGuard 403）
      query: z.object({ campusId: DbUuidSchema.optional() }),
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: z.array(RowSchema) }) } },
      },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀取失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const data = await mealsToday(pool, {
      orgId: c.get('orgId'),
      date: getCurrentTaipeiDateString(),
      campusIds: campusFilterIds(getCampusScope(c), c.req.valid('query').campusId),
    });
    return c.json({ data }, 200);
  },
);

export default app;
