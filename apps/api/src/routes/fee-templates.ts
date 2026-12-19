import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { applyCampusFilter, filtersCampus, getCampusScope } from '../lib/campus-scope';
import type { AppEnv } from '../index';
import { logAudit } from '../utils/audit';
import { waitUntilFrom } from '../lib/wait-until';
import { DbUuidSchema } from '../lib/validation';
import { findInOrg } from '../lib/org-scope';

/**
 * 價目表：org 層的定價，報名時挑選。
 *
 * **只給定價，不給折扣。** kb/wiki/rules/billing-rules.md 規則 2：折數看老闆當下心情、
 * 每個客人可能不一樣 —— 現實裡不存在結構化的折扣規則，只存在議價。所以這裡沒有任何
 * discount 欄位；實際談定的金額存在 `enrollments.agreed_amount`。
 *
 * **停用不刪除**：`is_active = false` 的價目表不出現在報名的選單裡，但留著讓歷史報名
 * 看得懂當初引用的是什麼。真的要刪的話 FK 是 RESTRICT，被引用過就刪不掉。
 *
 * 沒有分頁 —— 一個機構的價目表是十幾筆的量級，同 billing-periods。
 *
 * **期繳方案指一個期制**（`calendar_id`，DB CHECK：period 非空、其他模式為空）：報名的期制＝它方案的期制，
 * 期 run 靠它挑報名（billing-rules 規則 1「期制」）。有報名在用的方案不能換期制 —— 那等於把那些
 * 報名搬到另一組期去收；要換就建新方案。
 *
 * **堂數包方案帶堂數**（`session_count`，#2945，DB CHECK：堂數包非空且 > 0、其他模式為空）：公開目錄靠它寫
 * 「6,000 元／12 堂」，報名時拿它當購買堂數的預設（行政仍可改，實際買幾堂存在 `session_packs`）。
 * 所以有報名在用也能改 —— 改的只是之後報名的預設。
 */

const BILLING_MODES = ['monthly', 'period', 'session_pack'] as const;

const FeeTemplateSchema = z
  .object({
    id: DbUuidSchema,
    orgId: DbUuidSchema,
    name: z.string(),
    billingMode: z.enum(BILLING_MODES),
    /** 期繳方案的期制；其他模式一定是 null */
    calendarId: DbUuidSchema.nullable(),
    /** 堂數包的堂數；其他模式一定是 null */
    sessionCount: z.number().int().nullable(),
    amount: z.number(),
    isActive: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('FeeTemplate');

const FeeTemplateListItemSchema = FeeTemplateSchema.extend({
  /**
   * 引用它的報名數（#1314 F1／F2）—— **不分狀態**：`enrollments.fee_template_id` 是 RESTRICT，
   * 已結束的報名也擋刪除，「N 筆在用，無法刪除」要跟刪除的 409 同源。全 org 數（價目表是 org 層級）。
   */
  inUseCount: z.number().int(),
}).openapi('FeeTemplateListItem');

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('FeeTemplateError');

const CreateFeeTemplateSchema = z
  .object({
    name: z.string().min(1).max(100).openapi({ example: '國中主科月繳' }),
    billingMode: z.enum(BILLING_MODES),
    // 台幣沒有小數 —— 整數存，避免「1000.00 vs 1000.0」的比對問題
    amount: z.number().int().min(0).openapi({ example: 4500 }),
    isActive: z.boolean().optional(),
    /** 期繳必填、其他模式不給 */
    calendarId: DbUuidSchema.nullable().optional(),
    /** 堂數包必填、其他模式不給（上限同報名的堂數） */
    sessionCount: z.number().int().min(1).max(1000).nullable().optional(),
  })
  .openapi('CreateFeeTemplate');

const UpdateFeeTemplateSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    billingMode: z.enum(BILLING_MODES).optional(),
    amount: z.number().int().min(0).optional(),
    isActive: z.boolean().optional(),
    calendarId: DbUuidSchema.nullable().optional(),
    sessionCount: z.number().int().min(1).max(1000).nullable().optional(),
  })
  .openapi('UpdateFeeTemplate');

const QueryParamsSchema = z.object({
  search: z.string().optional().openapi({ description: '搜尋名稱' }),
  isActive: z.string().optional().openapi({ description: 'true / false' }),
  billingMode: z.enum(BILLING_MODES).optional(),
});

/**
 * 把查詢參數翻成 supabase 的篩選值。抽出來是為了測得到 —— `isActive: false` 被當成
 * 「沒給」是這種轉換最典型的錯法。
 */
export function buildFeeTemplateFilters(params: {
  search?: string;
  isActive?: boolean;
  billingMode?: string;
}): {
  searchFilter: string | null;
  isActiveFilter: boolean | null;
  billingModeFilter: string | null;
} {
  return {
    searchFilter: params.search ? `%${params.search}%` : null,
    isActiveFilter: params.isActive === undefined ? null : params.isActive,
    billingModeFilter: params.billingMode ?? null,
  };
}

function mapFeeTemplate(row: Record<string, unknown>) {
  return {
    id: row['id'] as string,
    orgId: row['org_id'] as string,
    name: row['name'] as string,
    billingMode: row['billing_mode'] as (typeof BILLING_MODES)[number],
    calendarId: (row['calendar_id'] as string | null) ?? null,
    sessionCount: (row['session_count'] as number | null) ?? null,
    // numeric 從 postgrest 回來是字串
    amount: Number(row['amount']),
    isActive: row['is_active'] as boolean,
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
  };
}

/**
 * 模式與期制要配得起來（DB CHECK 的同一條，在這裡先回 400 講人話）。期繳的期制要是這個機構、還在用的。
 * 回 null＝沒問題。
 */
async function calendarProblem(
  supabase: AppEnv['Variables']['supabase'],
  orgId: string,
  billingMode: string,
  calendarId: string | null,
): Promise<{ status: 400 | 404; error: string; code: string } | null> {
  if (billingMode !== 'period') {
    return calendarId
      ? { status: 400, error: '只有期繳方案要選期制', code: 'CALENDAR_NOT_ALLOWED' }
      : null;
  }
  if (!calendarId) return { status: 400, error: '期繳方案要選一個期制', code: 'CALENDAR_REQUIRED' };
  const calendar = await findInOrg(
    supabase,
    'billing_calendars',
    orgId,
    calendarId,
    'id, is_active',
  );
  if (!calendar) return { status: 404, error: '期制不存在', code: 'CALENDAR_NOT_FOUND' };
  if (!calendar['is_active']) {
    return { status: 400, error: '這個期制已停用，請選別的期制', code: 'CALENDAR_INACTIVE' };
  }
  return null;
}

/** 模式與堂數要配得起來（DB CHECK 的同一條，先回 400 講人話）。回 null＝沒問題 */
function sessionCountProblem(
  billingMode: string,
  sessionCount: number | null,
): { error: string; code: string } | null {
  if (billingMode !== 'session_pack') {
    return sessionCount === null
      ? null
      : { error: '只有堂數包方案要填堂數', code: 'SESSION_COUNT_NOT_ALLOWED' };
  }
  return sessionCount === null
    ? { error: '堂數包方案要填幾堂', code: 'SESSION_COUNT_REQUIRED' }
    : null;
}

const app = new OpenAPIHono<AppEnv>();

// ============================================================
// GET /api/fee-templates
// ============================================================
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['FeeTemplates'],
    summary: '價目表列表',
    request: { query: QueryParamsSchema },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': { schema: z.object({ data: z.array(FeeTemplateListItemSchema) }) },
        },
      },
      500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const params = c.req.valid('query');

    const { searchFilter, isActiveFilter, billingModeFilter } = buildFeeTemplateFilters({
      search: params.search,
      isActive: params.isActive === undefined ? undefined : params.isActive === 'true',
      billingMode: params.billingMode,
    });

    let query = supabase.from('fee_templates').select('*').eq('org_id', orgId);

    if (searchFilter) query = query.ilike('name', searchFilter);
    if (isActiveFilter !== null) query = query.eq('is_active', isActiveFilter);
    if (billingModeFilter) query = query.eq('billing_mode', billingModeFilter);

    const { data, error } = await query.order('name');

    if (error) {
      return c.json({ data: [] }, 200);
    }

    const rows = data ?? [];
    // #2493 R11：受限管理員只數自己範圍的報名，同 billing-periods（全機構的數字是看別校規模的側管道）。
    // 代價：別校在用、自己範圍 0 筆時，刪除仍會 409（FK）—— 那是機構層的價目表，訊息會說在用中
    const scope = getCampusScope(c);
    const select: string = filtersCampus(scope) ? 'id, classes!inner(campus_id)' : 'id';
    // 每個價目表一支 head count，讓 DB 數 —— 撈列回來數會被 max_rows（1000）靜默截斷
    const counts = await Promise.all(
      rows.map((row) =>
        applyCampusFilter(
          supabase
            .from('enrollments')
            .select(select, { count: 'exact', head: true })
            .eq('org_id', orgId)
            .eq('fee_template_id', row['id'] as string),
          'classes.campus_id',
          scope,
        ),
      ),
    );
    // 數不出來就不回 0 —— 「0 筆在用」會讓人去按一個必然 409 的刪除
    if (counts.some((r) => r.error)) {
      return c.json({ error: '查詢引用數失敗', code: 'DB_ERROR' }, 500);
    }

    return c.json(
      {
        data: rows.map((row, i) => ({
          ...mapFeeTemplate(row),
          inUseCount: counts[i]!.count ?? 0,
        })),
      },
      200,
    );
  },
);

// ============================================================
// POST /api/fee-templates
// ============================================================
app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['FeeTemplates'],
    summary: '新增價目表',
    request: { body: { content: { 'application/json': { schema: CreateFeeTemplateSchema } } } },
    responses: {
      201: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: FeeTemplateSchema }) } },
      },
      400: {
        description: '驗證錯誤（含期制、堂數跟模式配不起來）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: { description: '期制不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: { description: '名稱重複', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const body = c.req.valid('json');

    const calendarId = body.calendarId ?? null;
    const problem = await calendarProblem(supabase, orgId, body.billingMode, calendarId);
    if (problem) return c.json({ error: problem.error, code: problem.code }, problem.status);
    const sessionCount = body.sessionCount ?? null;
    const countProblem = sessionCountProblem(body.billingMode, sessionCount);
    if (countProblem) return c.json(countProblem, 400);

    const insert: Record<string, unknown> = {
      org_id: orgId,
      name: body.name,
      billing_mode: body.billingMode,
      calendar_id: calendarId,
      session_count: sessionCount,
      amount: body.amount,
    };
    if (body.isActive !== undefined) insert['is_active'] = body.isActive;

    const { data, error } = await supabase
      .from('fee_templates')
      .insert(insert)
      .select('*')
      .single();

    if (error || !data) {
      if (error?.code === '23505') {
        return c.json({ error: '已有同名的價目表', code: 'DUPLICATE' }, 409);
      }
      return c.json({ error: error?.message ?? '建立失敗', code: 'DB_ERROR' }, 500);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'fee_template',
        resourceId: data['id'] as string,
        resourceName: data['name'] as string,
        action: 'create',
      },
      waitUntilFrom(c),
    );

    return c.json({ data: mapFeeTemplate(data) }, 201);
  },
);

// ============================================================
// PUT /api/fee-templates/:id
// ============================================================
app.openapi(
  createRoute({
    method: 'put',
    path: '/{id}',
    tags: ['FeeTemplates'],
    summary: '更新價目表',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: UpdateFeeTemplateSchema } } },
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: FeeTemplateSchema }) } },
      },
      400: {
        description: '驗證錯誤（含期制、堂數跟模式配不起來）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: {
        description: '名稱重複，或有報名在用時換期制（code CALENDAR_IN_USE）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    const existing = await findInOrg(
      supabase,
      'fee_templates',
      orgId,
      id,
      'billing_mode, calendar_id, session_count',
    );
    if (!existing) return c.json({ error: '價目表不存在', code: 'NOT_FOUND' }, 404);

    // 改成非期繳＝期制跟著清掉；期繳沒給就沿用原本的
    const mode = body.billingMode ?? (existing['billing_mode'] as string);
    const calendarId =
      mode !== 'period'
        ? (body.calendarId ?? null)
        : body.calendarId !== undefined
          ? body.calendarId
          : ((existing['calendar_id'] as string | null) ?? null);
    const calendarChanged = calendarId !== ((existing['calendar_id'] as string | null) ?? null);
    if (calendarChanged || mode !== existing['billing_mode']) {
      const problem = await calendarProblem(supabase, orgId, mode, calendarId);
      if (problem) return c.json({ error: problem.error, code: problem.code }, problem.status);
    }
    // 改成非堂數包＝堂數跟著清掉；堂數包沒給就沿用原本的
    const sessionCount =
      mode !== 'session_pack'
        ? (body.sessionCount ?? null)
        : body.sessionCount !== undefined
          ? body.sessionCount
          : ((existing['session_count'] as number | null) ?? null);
    const countProblem = sessionCountProblem(mode, sessionCount);
    if (countProblem) return c.json(countProblem, 400);
    if (calendarChanged) {
      // 換期制＝把在用的報名搬去另一組期收，不讓它悄悄發生
      const { count, error: countError } = await supabase
        .from('enrollments')
        .select('id', { count: 'exact', head: true })
        .eq('org_id', orgId)
        .eq('fee_template_id', id);
      if (countError) return c.json({ error: '查詢引用數失敗', code: 'DB_ERROR' }, 500);
      if ((count ?? 0) > 0) {
        return c.json(
          {
            error: `已有 ${count} 筆報名用這個方案，不能換期制或計費模式。要換請建一個新方案`,
            code: 'CALENDAR_IN_USE',
          },
          409,
        );
      }
    }

    const updates: Record<string, unknown> = {};
    if (body.name !== undefined) updates['name'] = body.name;
    if (body.billingMode !== undefined) updates['billing_mode'] = body.billingMode;
    if (calendarChanged) updates['calendar_id'] = calendarId;
    if (sessionCount !== ((existing['session_count'] as number | null) ?? null)) {
      updates['session_count'] = sessionCount;
    }
    if (body.amount !== undefined) updates['amount'] = body.amount;
    if (body.isActive !== undefined) updates['is_active'] = body.isActive;

    const { data, error } = await supabase
      .from('fee_templates')
      .update(updates)
      .eq('id', id)
      .eq('org_id', orgId)
      .select('*')
      .maybeSingle();

    if (error) {
      if (error.code === '23505') {
        return c.json({ error: '已有同名的價目表', code: 'DUPLICATE' }, 409);
      }
      return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
    }

    if (!data) {
      return c.json({ error: '價目表不存在', code: 'NOT_FOUND' }, 404);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'fee_template',
        resourceId: id,
        resourceName: data['name'] as string,
        action: 'update',
      },
      waitUntilFrom(c),
    );

    return c.json({ data: mapFeeTemplate(data) }, 200);
  },
);

// ============================================================
// DELETE /api/fee-templates/:id
//
// 被報名引用過就刪不掉（FK 是 RESTRICT）—— 那時該做的是停用而不是刪除。
// ============================================================
app.openapi(
  createRoute({
    method: 'delete',
    path: '/{id}',
    tags: ['FeeTemplates'],
    summary: '刪除價目表',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ success: z.boolean() }) } },
      },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: { description: '已被引用', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');

    const { data: existing } = await supabase
      .from('fee_templates')
      .select('name')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (!existing) {
      return c.json({ error: '價目表不存在', code: 'NOT_FOUND' }, 404);
    }

    const { error } = await supabase
      .from('fee_templates')
      .delete()
      .eq('id', id)
      .eq('org_id', orgId);

    if (error) {
      if (error.code === '23503') {
        return c.json({ error: '這份價目表已被報名引用，請改為停用', code: 'IN_USE' }, 409);
      }
      return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'fee_template',
        resourceId: id,
        resourceName: existing['name'] as string,
        action: 'delete',
      },
      waitUntilFrom(c),
    );

    return c.json({ success: true }, 200);
  },
);

export default app;
