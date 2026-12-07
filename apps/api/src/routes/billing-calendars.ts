import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../index';
import { logAudit } from '../utils/audit';
import { waitUntilFrom } from '../lib/wait-until';
import { DbUuidSchema } from '../lib/validation';
import { findInOrg } from '../lib/org-scope';

/**
 * 期制：一組彼此不重疊的期（「國中部學期制」「會考衝刺制」），期繳方案指一個期制
 * （kb/wiki/rules/billing-rules.md 規則 1「期制」）。
 *
 * **只停用不刪**：期與方案都有 FK 指著它；停用＝不能再在底下建期、不能再被新方案選。
 * 機構層級的資料（同期間、方案），沒有分校；受限管理員看得到全部（同 `billing-periods`）。
 */

const BillingCalendarSchema = z
  .object({
    id: DbUuidSchema,
    name: z.string(),
    description: z.string().nullable(),
    isActive: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('BillingCalendar');

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('BillingCalendarError');

const CreateSchema = z
  .object({
    name: z.string().trim().min(1).max(100).openapi({ example: '國中部學期制' }),
    description: z.string().trim().max(500).nullable().optional(),
  })
  .openapi('CreateBillingCalendar');

const UpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .openapi('UpdateBillingCalendar');

function mapCalendar(row: Record<string, unknown>) {
  return {
    id: row['id'] as string,
    name: row['name'] as string,
    description: (row['description'] as string | null) ?? null,
    isActive: row['is_active'] as boolean,
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
  };
}

const DUPLICATE = { error: '已有同名的期制', code: 'DUPLICATE' } as const;

const app = new OpenAPIHono<AppEnv>();

app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['BillingCalendars'],
    summary: '期制列表（含停用）',
    responses: {
      200: {
        description: '成功，依名稱排序',
        content: {
          'application/json': { schema: z.object({ data: z.array(BillingCalendarSchema) }) },
        },
      },
      500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { data, error } = await c
      .get('supabase')
      .from('billing_calendars')
      .select('*')
      .eq('org_id', c.get('orgId'))
      .order('name', { ascending: true });
    if (error) return c.json({ error: '查詢期制失敗', code: 'DB_ERROR' }, 500);
    return c.json({ data: ((data ?? []) as Record<string, unknown>[]).map(mapCalendar) }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['BillingCalendars'],
    summary: '新增期制',
    request: { body: { content: { 'application/json': { schema: CreateSchema } } } },
    responses: {
      201: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: BillingCalendarSchema }) } },
      },
      409: { description: '名稱重複', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const body = c.req.valid('json');
    const { data, error } = await supabase
      .from('billing_calendars')
      .insert({ org_id: orgId, name: body.name, description: body.description || null })
      .select('*')
      .single();
    if (error || !data) {
      if (error?.code === '23505') return c.json(DUPLICATE, 409);
      return c.json({ error: '建立失敗', code: 'DB_ERROR' }, 500);
    }
    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'billing_calendar',
        resourceId: data['id'] as string,
        resourceName: data['name'] as string,
        action: 'create',
        // 機構層級：DB 的分校反查不認這個 type，明確帶 {}（受限管理員也看得到）
        campusIds: [],
      },
      waitUntilFrom(c),
    );
    return c.json({ data: mapCalendar(data) }, 201);
  },
);

app.openapi(
  createRoute({
    method: 'put',
    path: '/{id}',
    tags: ['BillingCalendars'],
    summary: '改名、改說明、停用／啟用期制',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: UpdateSchema } } },
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: BillingCalendarSchema }) } },
      },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: { description: '名稱重複', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    if (!(await findInOrg(supabase, 'billing_calendars', orgId, id))) {
      return c.json({ error: '期制不存在', code: 'NOT_FOUND' }, 404);
    }
    const updates: Record<string, unknown> = {};
    if (body.name !== undefined) updates['name'] = body.name;
    if (body.description !== undefined) updates['description'] = body.description || null;
    if (body.isActive !== undefined) updates['is_active'] = body.isActive;

    const { data, error } = await supabase
      .from('billing_calendars')
      .update(updates)
      .eq('id', id)
      .eq('org_id', orgId)
      .select('*')
      .single();
    if (error || !data) {
      if (error?.code === '23505') return c.json(DUPLICATE, 409);
      return c.json({ error: '更新失敗', code: 'DB_ERROR' }, 500);
    }
    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'billing_calendar',
        resourceId: id,
        resourceName: data['name'] as string,
        action: 'update',
        details: updates,
        campusIds: [],
      },
      waitUntilFrom(c),
    );
    return c.json({ data: mapCalendar(data) }, 200);
  },
);

export default app;
