import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { waitUntilFrom } from '../lib/wait-until';
import type { AppEnv } from '../index';
import {
  attendanceModeLocked,
  modeNow,
  parseCardPeriods,
  wholeCardPeriods,
} from '../lib/attendance-mode';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { logAudit } from '../utils/audit';
import { auditDeleteSnapshot, auditFieldDiff } from '../lib/audit-diff';
import { applyCampusFilter, getCampusScope } from '../lib/campus-scope';
import { findInOrg, inOrg } from '../lib/org-scope';
import { hasPermission } from '../lib/permissions';
import { resourceCampusAllowed } from '../lib/campus-write-guard';
import { DbUuidSchema } from '../lib/validation';
import { PAYMENT_INFO_MAX, normalizePaymentInfo } from '../lib/payment-info';
import { MEDIA_BUCKET, handleMediaWrite, mediaUrl, supabaseUrlOf } from '../lib/media';

// ============================================================
// Schemas (with OpenAPI metadata)
// ============================================================

const CampusSchema = z
  .object({
    id: DbUuidSchema,
    orgId: DbUuidSchema,
    name: z.string(),
    address: z.string().nullable(),
    phone: z.string().nullable(),
    /** 營業時間（櫃台時間），單行自由文字（#2677）。null = 沒填 */
    businessHours: z.string().nullable(),
    isActive: z.boolean(),
    /** 點名方式。只有分校一層（12-05 拿掉機構層），一定有值 */
    attendanceMode: z.enum(['per_session', 'daily_checkin']),
    /** 帳戶資訊（#1073）。null = 沿用機構預設（`organizations.payment_info`） */
    paymentInfo: z.string().nullable(),
    /** 分校門口照的網址（#2695）。null = 沒圖 */
    photoUrl: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('Campus');

const CampusListResponseSchema = z
  .object({
    /** `classroomCount`：列上的「N 間教室／還沒有教室」（#1314 SE3） */
    data: z.array(CampusSchema.extend({ classroomCount: z.number() })),
    summary: z.object({
      total: z.number(),
      activeCount: z.number(),
      inactiveCount: z.number(),
    }),
    meta: z.object({
      total: z.number(),
      page: z.number(),
      pageSize: z.number(),
      totalPages: z.number(),
    }),
  })
  .openapi('CampusListResponse');

/** 單行、上限 60；空白視同沒填（#2677） */
const BusinessHoursInput = z
  .string()
  .max(60)
  .regex(/^[^\r\n]*$/, '營業時間只能一行')
  .nullable()
  .optional()
  .openapi({ description: '營業時間（櫃台時間），單行自由文字' });

const CreateCampusSchema = z
  .object({
    name: z.string().min(1).max(100).openapi({ description: '分校名稱', example: '台北信義校' }),
    address: z.string().max(255).nullable().optional().openapi({ description: '分校地址' }),
    phone: z.string().max(30).nullable().optional().openapi({ description: '分校電話' }),
    businessHours: BusinessHoursInput,
    isActive: z.boolean().optional().openapi({ description: '是否啟用' }),
    /** 同 UpdateCampus：要 `manage_org_settings`；不帶＝日到班（DB 預設，#976）。不收 null（沒有機構層可跟） */
    attendanceMode: z.enum(['per_session', 'daily_checkin']).optional(),
    /** 同 UpdateCampus：要 `manage_finance`；不帶／空白 = 沿用機構預設 */
    paymentInfo: z.string().max(PAYMENT_INFO_MAX).nullable().optional(),
  })
  .openapi('CreateCampus');

const UpdateCampusSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    address: z.string().max(255).nullable().optional(),
    phone: z.string().max(30).nullable().optional(),
    businessHours: BusinessHoursInput,
    isActive: z.boolean().optional(),
    /** 要 `manage_org_settings`。不收 null（沒有機構層可跟，12-05） */
    attendanceMode: z.enum(['per_session', 'daily_checkin']).optional(),
    /** null／空白 = 改回沿用機構預設。要 `manage_finance`（跟機構預設同一個門檻，#1073） */
    paymentInfo: z.string().max(PAYMENT_INFO_MAX).nullable().optional(),
  })
  .openapi('UpdateCampus');

// #1314 SE3：分校的教室（設計稿 kb/wiki/specs/admin/system/campus-classrooms.md §3）
const ClassroomSchema = z
  .object({
    id: DbUuidSchema,
    campusId: DbUuidSchema,
    name: z.string(),
    /** 只顯示，不擋班級人數上限（Q3）；null = 沒填 */
    capacity: z.number().nullable(),
    equipment: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('Classroom');

// 長度跟 DB 的 CHECK 一致（`20261021055640_classrooms.sql`）；空白先 trim 掉，否則撞 CHECK 變 500
const ClassroomBodySchema = z
  .object({
    name: z.string().trim().min(1).max(50).openapi({ example: 'C 教室' }),
    capacity: z.number().int().positive().nullable().optional().openapi({ example: 20 }),
    equipment: z
      .string()
      .trim()
      .max(200)
      .nullable()
      .optional()
      .openapi({ example: '投影機、白板' }),
  })
  .openapi('ClassroomBody');

const ClassroomParamsSchema = z.object({ id: DbUuidSchema, roomId: DbUuidSchema });

const ErrorSchema = z
  .object({
    error: z.string(),
    code: z.string().optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .openapi('Error');

const QueryParamsSchema = z.object({
  page: z.string().optional().openapi({ description: '頁碼', example: '1' }),
  pageSize: z.string().optional().openapi({ description: '每頁筆數', example: '20' }),
  search: z.string().optional().openapi({ description: '搜尋分校名稱' }),
  isActive: z.string().optional().openapi({ description: '篩選狀態 (true/false)' }),
});

// ============================================================
// Helper function to map DB row to Campus
// ============================================================

function normalizeBusinessHours(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** 分校現在的點名方式（#3493）：欄位記的是哪幾段時間刷卡 */
const modeOfRow = (row: Record<string, unknown>) =>
  modeNow(parseCardPeriods(row['card_periods'] as string));

function mapCampus(row: Record<string, unknown>, supabaseUrl: string) {
  return {
    id: row['id'] as string,
    orgId: row['org_id'] as string,
    name: row['name'] as string,
    address: row['address'] as string | null,
    phone: row['phone'] as string | null,
    businessHours: normalizeBusinessHours(row['business_hours']),
    isActive: row['is_active'] as boolean,
    attendanceMode: modeOfRow(row),
    paymentInfo: normalizePaymentInfo(row['payment_info']),
    photoUrl: mediaUrl(supabaseUrl, row['photo_path']),
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
  };
}

function mapClassroom(row: Record<string, unknown>) {
  return {
    id: row['id'] as string,
    campusId: row['campus_id'] as string,
    name: row['name'] as string,
    capacity: (row['capacity'] as number | null) ?? null,
    equipment: (row['equipment'] as string | null) ?? null,
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
  };
}

interface CampusSummary {
  total: number;
  activeCount: number;
  inactiveCount: number;
}

/**
 * 三個數字必須來自**同一個集合**（#751）。
 *
 * 原本的簽章是 `(rows, total)`，而呼叫端傳進來的 `total` 是**主清單查詢的
 * `count`** —— 那一支有套 `isActive` 篩選，`rows` 沒有。於是隱藏停用分校時
 * 畫面會印出「12 個分校 / 12 啟用中 / 1 已停用」，**12 ≠ 12 + 1**，
 * 而按下「顯示停用分校」之後第一個數字自己變成 13。
 *
 * **拿掉那個參數而不是修正它的來源**：一個「傳進來但不該被信任」的參數
 * 是下一個人會再踩一次的坑。現在 `total` 只能是 `rows.length`，
 * 三個數字在結構上不可能對不起來。
 *
 * ⚠️ **這跟分頁的 `meta.total` 是兩件事** —— 那一個必須維持「篩選後的筆數」，
 * 否則頁數會算錯。前端的統計列讀 `summary.total`、分頁讀 `meta.total`。
 */
export function buildCampusSummary(rows: Array<{ is_active: boolean }>): CampusSummary {
  const activeCount = rows.filter((row) => row.is_active).length;
  const inactiveCount = rows.length - activeCount;

  return {
    total: rows.length,
    activeCount,
    inactiveCount,
  };
}

// ============================================================
// Routes
// ============================================================

const app = new OpenAPIHono<AppEnv>();

// GET /api/campuses - 取得分校列表
const listRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Campuses'],
  summary: '取得分校列表',
  description: '取得分校列表，支援分頁、搜尋、篩選',
  request: {
    query: QueryParamsSchema,
  },
  responses: {
    200: {
      description: '成功取得分校列表',
      content: {
        'application/json': {
          schema: CampusListResponseSchema,
        },
      },
    },
  },
});

app.openapi(listRoute, async (c) => {
  const supabase = c.get('supabase');
  const query = c.req.valid('query');
  const campusScope = getCampusScope(c);

  const page = Math.max(parseInt(query.page || '1'), 1);
  const rawPageSize = query.pageSize !== undefined ? parseInt(query.pageSize) : 20;
  const unpaginated = rawPageSize === 0;
  const pageSize = unpaginated ? 0 : Math.max(rawPageSize, 1);
  const offset = (page - 1) * pageSize;

  // Build query
  const orgId = c.get('orgId');
  let dbQuery = supabase.from('campuses').select('*', { count: 'exact' }).eq('org_id', orgId);

  // **分校清單自己也要縮。** 只管 A 校的人不該在下拉選單裡看到 B 校 ——
  // 這裡用 `id` 而不是 `campus_id`，因為這張表的每一列就是一個分校。
  dbQuery = applyCampusFilter(dbQuery, 'id', campusScope);

  // Apply filters
  if (query.search) {
    dbQuery = dbQuery.ilike('name', `%${query.search}%`);
  }
  if (query.isActive !== undefined) {
    dbQuery = dbQuery.eq('is_active', query.isActive === 'true');
  }

  // Pagination
  dbQuery = dbQuery.order('created_at', { ascending: false });
  if (!unpaginated) dbQuery = dbQuery.range(offset, offset + pageSize - 1);

  // summary 不套用 isActive filter，永遠反映全機構的真實總數
  let summaryQuery = supabase.from('campuses').select('is_active').eq('org_id', orgId);

  // 統計要跟清單同範圍，否則「共 5 間」配上 2 列
  summaryQuery = applyCampusFilter(summaryQuery, 'id', campusScope);

  if (query.search) {
    summaryQuery = summaryQuery.ilike('name', `%${query.search}%`);
  }

  // #949：summary 不用列表的結果 —— 同一輪發出去
  const [{ data, count, error }, { data: summaryRows, error: summaryError }] = await Promise.all([
    dbQuery,
    summaryQuery,
  ]);

  if (error) {
    console.error('DB Error:', error);
  }

  // 教室數：這一頁的分校一次撈 campus_id 自己數，不 N+1（#1314 SE3）。
  // 讀失敗就 500 —— 印「還沒有教室」會讓人以為真的沒有而重建一輪
  const pageIds = (data || []).map((row) => (row as { id: string }).id);
  const classroomCount = new Map<string, number>();
  if (pageIds.length > 0) {
    const { data: rooms, error: roomsError } = await supabase
      .from('classrooms')
      .select('campus_id')
      .eq('org_id', orgId)
      .in('campus_id', pageIds);
    if (roomsError) throw new Error(`classrooms count failed: ${roomsError.message}`);
    for (const room of (rooms ?? []) as Array<{ campus_id: string }>) {
      classroomCount.set(room.campus_id, (classroomCount.get(room.campus_id) ?? 0) + 1);
    }
  }

  const campuses = (data || []).map((row) => ({
    ...mapCampus(row as Record<string, unknown>, supabaseUrlOf(c)),
    classroomCount: classroomCount.get((row as { id: string }).id) ?? 0,
  }));
  const total = count || 0;

  if (summaryError) {
    console.error('DB Error:', summaryError);
  }

  const summary = buildCampusSummary((summaryRows || []) as Array<{ is_active: boolean }>);

  return c.json(
    {
      data: campuses,
      summary,
      meta: {
        total,
        page: unpaginated ? 1 : page,
        pageSize: unpaginated ? total : pageSize,
        totalPages: unpaginated ? 1 : Math.ceil(total / pageSize),
      },
    },
    200,
  );
});

// GET /api/campuses/:id - 取得單一分校
const getRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Campuses'],
  summary: '取得單一分校',
  request: {
    params: z.object({
      id: DbUuidSchema.openapi({ description: '分校 ID' }),
    }),
  },
  responses: {
    200: {
      description: '成功取得分校',
      content: {
        'application/json': {
          schema: z.object({
            /** `attendanceModeLocked`：這個月已有出勤或到班卡，點名方式下個月 1 日起才能切（#3246） */
            data: CampusSchema.extend({ attendanceModeLocked: z.boolean() }),
          }),
        },
      },
    },
    500: {
      description: '讀取失敗',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    404: {
      description: '分校不存在',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
  },
});

app.openapi(getRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const { id } = c.req.valid('param');

  // 別 org 的 id 跟不存在一樣回 404（c1，#1133）—— 原本只 `.eq('id', id)`，任一 org 的管理員都讀得到
  const data = await findInOrg(supabase, 'campuses', orgId, id, '*');
  // #2493 R2：範圍外的分校跟不存在一樣（回應含收款帳戶 paymentInfo）
  if (!data || !resourceCampusAllowed(getCampusScope(c), id)) {
    return c.json({ error: '分校不存在', code: 'NOT_FOUND' }, 404);
  }

  const lock = await attendanceModeLocked(supabase, orgId, id, getCurrentTaipeiDateString());
  if (lock.error) {
    console.error('[campuses] 點名方式能不能切換讀取失敗：', lock.error.message);
    return c.json({ error: '讀取分校失敗，請稍後再試', code: 'DB_ERROR' }, 500);
  }

  return c.json(
    {
      data: {
        ...mapCampus(data as Record<string, unknown>, supabaseUrlOf(c)),
        attendanceModeLocked: lock.locked,
      },
    },
    200,
  );
});

// POST /api/campuses - 新增分校
const createCampusRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Campuses'],
  summary: '新增分校',
  request: {
    body: {
      content: {
        'application/json': {
          schema: CreateCampusSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: '成功新增分校',
      content: {
        'application/json': {
          schema: z.object({ data: CampusSchema }),
        },
      },
    },
    400: {
      description: '驗證錯誤',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    403: {
      description: '帶了出勤模式／帳戶資訊但沒有對應權限',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    409: {
      description: '分校名稱重複',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(createCampusRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const body = c.req.valid('json');

  // #2493 ?2（計畫席 11-13 裁）：新增分校是機構層的事，受分校限制的管理員一律 403
  //（同 grade-promotions 的 campusRestricted）——建了自己也不在那個分校，卻多了一個分校
  if (getCampusScope(c) !== null) {
    return c.json({ error: '新增分校需要「所有分校」權限', code: 'REQUIRES_ALL_CAMPUSES' }, 403);
  }

  const insertData: Record<string, unknown> = {
    org_id: orgId,
    name: body.name,
    address: body.address || null,
    phone: body.phone || null,
    business_hours: normalizeBusinessHours(body.businessHours),
  };

  if (body.isActive !== undefined) {
    insertData['is_active'] = body.isActive;
  }

  // 門檻跟 PUT 同一個（#1112、#1073）—— 不然沒權限的人改用「新建一個」就繞過了
  const permissions = c.get('permissions') ?? [];
  if (body.attendanceMode !== undefined) {
    if (!hasPermission(permissions, 'manage_org_settings')) {
      return c.json({ error: '沒有權限設定分校的出勤模式', code: 'FORBIDDEN' }, 403);
    }
    insertData['card_periods'] = wholeCardPeriods(body.attendanceMode);
  }
  if (body.paymentInfo !== undefined) {
    if (!hasPermission(permissions, 'manage_finance')) {
      return c.json({ error: '需要「財務管理」才能設定帳戶資訊', code: 'FORBIDDEN' }, 403);
    }
    insertData['payment_info'] = normalizePaymentInfo(body.paymentInfo);
  }

  const { data, error } = await supabase.from('campuses').insert(insertData).select('*').single();

  if (error) {
    if (error.code === '23505') {
      return c.json({ error: '此組織已有同名分校', code: 'DUPLICATE' }, 409);
    }
    return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
  }

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'campus',
      resourceId: data.id as string,
      resourceName: data.name as string,
      action: 'create',
      // **形狀刻意跟 `update` 一致**（`from` 全是 null）—— 查稽核的人會寫一個
      // 處理 `details.from/to` 的查詢，兩種形狀會讓他寫兩個。
      // 而建立時 `from` 全 null 正好表達「原本不存在」（#837）。
      details: auditFieldDiff(null, {
        name: data.name,
        address: data.address,
        phone: data.phone,
        business_hours: data.business_hours,
        is_active: data.is_active,
        attendance_mode: modeOfRow(data),
        payment_info: data.payment_info,
      }),
    },
    waitUntilFrom(c),
  );

  return c.json({ data: mapCampus(data as Record<string, unknown>, supabaseUrlOf(c)) }, 201);
});

// PUT /api/campuses/:id - 更新分校
const updateRoute = createRoute({
  method: 'put',
  path: '/{id}',
  tags: ['Campuses'],
  summary: '更新分校',
  request: {
    params: z.object({
      id: DbUuidSchema,
    }),
    body: {
      content: {
        'application/json': {
          schema: UpdateCampusSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: '成功更新分校',
      content: {
        'application/json': {
          schema: z.object({ data: CampusSchema }),
        },
      },
    },
    403: {
      description: '不在自己管的分校範圍，或沒有權限修改出勤模式（#1112）',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    409: {
      description: '這個月已有出勤或到班卡，不能切換點名方式（#3246）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: {
      description: '讀取失敗，沒有寫入',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    404: {
      description: '分校不存在',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
  },
});

app.openapi(updateRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id } = c.req.valid('param');
  // 受分校限制者只能改／刪自己管的分校（#1133）—— 清單已照範圍縮，寫得到的 = 看得到的
  if (!resourceCampusAllowed(getCampusScope(c), id)) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }
  const body = c.req.valid('json');

  const updateData: Record<string, unknown> = {};
  if (body.name !== undefined) updateData['name'] = body.name;
  if (body.address !== undefined) updateData['address'] = body.address;
  if (body.phone !== undefined) updateData['phone'] = body.phone;
  if (body.businessHours !== undefined) {
    updateData['business_hours'] = normalizeBusinessHours(body.businessHours);
  }
  if (body.isActive !== undefined) updateData['is_active'] = body.isActive;

  // #1112：點名方式要 manage_org_settings —— 這支 PUT 只要 admin，
  // 不另擋的話沒有 manage_org_settings 的管理員就改得到這個開關（機構層 12-05 拿掉，門檻照舊）。
  // 受分校限制者只能改自己管的分校（這支 PUT 的其餘欄位目前沒有分校範圍，那是另一張單）。
  if (body.attendanceMode !== undefined) {
    if (
      !hasPermission(c.get('permissions') ?? [], 'manage_org_settings') ||
      !resourceCampusAllowed(getCampusScope(c), id)
    ) {
      return c.json({ error: '沒有權限修改這個分校的出勤模式', code: 'FORBIDDEN' }, 403);
    }
  }

  // #1073：帳戶資訊跟機構預設（`PATCH /api/org/settings`）同一個門檻 —— 改帳號等於改家長匯款的去向
  if (body.paymentInfo !== undefined) {
    if (!hasPermission(c.get('permissions') ?? [], 'manage_finance')) {
      return c.json({ error: '需要「財務管理」才能修改帳戶資訊', code: 'FORBIDDEN' }, 403);
    }
    updateData['payment_info'] = normalizePaymentInfo(body.paymentInfo);
  }

  // **改動前先讀一次** —— 稽核要答得出「原本是什麼」，而改完就查不到了（#837）。
  // UI 的停用／啟用走的也是這支 PUT，所以這一讀同時涵蓋那兩顆。
  // 別 org 的 id 跟不存在一樣回 404（c1，#966 B1）
  const before = await findInOrg(supabase, 'campuses', orgId, id, '*');
  if (!before) {
    return c.json({ error: '分校不存在', code: 'NOT_FOUND' }, 404);
  }

  // 真的換了才查：表單每次存都會帶目前的值，只改電話不能被擋
  const beforeMode = modeOfRow(before);
  // 沒換就寫回原本的時間段：改寫成「一直都是」會把以前切換過的時段洗掉
  if (body.attendanceMode === beforeMode) updateData['card_periods'] = before['card_periods'];
  if (body.attendanceMode !== undefined && body.attendanceMode !== beforeMode) {
    updateData['card_periods'] = wholeCardPeriods(body.attendanceMode);
    const lock = await attendanceModeLocked(supabase, orgId, id, getCurrentTaipeiDateString());
    if (lock.error) {
      console.error('[campuses] 點名方式能不能切換讀取失敗：', lock.error.message);
      return c.json({ error: '讀取出勤紀錄失敗，沒有儲存，請稍後再試', code: 'DB_ERROR' }, 500);
    }
    if (lock.locked) {
      return c.json(
        {
          error: '這個月已有出勤紀錄，下個月 1 日起才能切換點名方式',
          code: 'ATTENDANCE_MODE_LOCKED',
        },
        409,
      );
    }
  }

  const { data, error } = await inOrg(
    supabase.from('campuses').update(updateData).eq('id', id),
    orgId,
  )
    .select('*')
    .single();

  if (error || !data) {
    return c.json({ error: '分校不存在', code: 'NOT_FOUND' }, 404);
  }

  const { card_periods: periods, ...rest } = updateData;
  const auditedUpdate =
    periods === undefined ? rest : { ...rest, attendance_mode: body.attendanceMode };
  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'campus',
      resourceId: id,
      resourceName: data.name as string,
      action: 'update',
      // 稽核照舊寫「隨堂／刷卡」，不寫時間段
      details: auditFieldDiff({ ...before, attendance_mode: beforeMode }, auditedUpdate),
    },
    waitUntilFrom(c),
  );

  return c.json({ data: mapCampus(data as Record<string, unknown>, supabaseUrlOf(c)) }, 200);
});

// DELETE /api/campuses/:id - 刪除分校
const deleteRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Campuses'],
  summary: '刪除分校',
  description: '刪除分校（僅限無課程的分校）',
  request: {
    params: z.object({
      id: DbUuidSchema,
    }),
  },
  responses: {
    200: {
      description: '成功刪除分校',
      content: {
        'application/json': {
          schema: z.object({ success: z.boolean() }),
        },
      },
    },
    403: {
      description: '不在自己管的分校範圍',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    404: {
      description: '分校不存在',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    409: {
      description: '分校有關聯的課程，無法刪除',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
  },
});

app.openapi(deleteRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id } = c.req.valid('param');
  // 受分校限制者只能改／刪自己管的分校（#1133）—— 清單已照範圍縮，寫得到的 = 看得到的
  if (!resourceCampusAllowed(getCampusScope(c), id)) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  // **`select('*')` 而不是只取 name** —— 刪完就查不到了，這是留下快照的唯一機會（#837）。
  // 同時是 org 範圍的存在檢查：別 org 的 id 跟不存在一樣回 404（c1，#966 B1）
  const existing = await findInOrg(supabase, 'campuses', orgId, id, '*');
  if (!existing) {
    return c.json({ error: '分校不存在', code: 'NOT_FOUND' }, 404);
  }

  // Check for related courses
  const { count } = await supabase
    .from('courses')
    .select('id', { count: 'exact', head: true })
    .eq('campus_id', id);

  if (count && count > 0) {
    return c.json({ error: `此分校有 ${count} 個課程，無法刪除`, code: 'HAS_COURSES' }, 409);
  }

  const { error } = await inOrg(supabase.from('campuses').delete().eq('id', id), orgId);

  if (error) {
    return c.json({ error: '分校不存在', code: 'NOT_FOUND' }, 404);
  }
  // 刪掉分校順手刪門口照（#2695）；失敗只是 Storage 多一個孤兒檔，不回錯
  if (existing['photo_path']) {
    await supabase.storage.from(MEDIA_BUCKET).remove([existing['photo_path'] as string]);
  }

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'campus',
      resourceId: id,
      resourceName: (existing['name'] as string | null) ?? null,
      action: 'delete',
      // 刪完 trigger 反查不到（#2496）—— 刪的就是這個分校
      campusIds: [id],
      // 只挑會被追問的欄位 —— 整列會把 `created_at` / `updated_at` 這些
      // 「不是人改的」欄位一起塞進去（#837）
      details: auditDeleteSnapshot(existing, ['name', 'address', 'phone', 'is_active']),
    },
    waitUntilFrom(c),
  );

  return c.json({ success: true }, 200);
});

// 分校門口照（#2695）：PUT multipart `file`／DELETE，見 lib/media.ts
app.put('/:id/photo', (c) => handleMediaWrite(c, 'campus'));
app.delete('/:id/photo', (c) => handleMediaWrite(c, 'campus'));

// ============================================================
// 分校的教室（#1314 SE3）—— 判準跟分校本身的寫入一致（#1133）：
// 分校範圍外 403、不存在／別 org 404；讀寫同一個判準。
// ============================================================

const classroomErrorResponses = {
  403: {
    description: '不在自己管的分校範圍',
    content: { 'application/json': { schema: ErrorSchema } },
  },
  404: {
    description: '分校或教室不存在',
    content: { 'application/json': { schema: ErrorSchema } },
  },
};

/**
 * 分校範圍＋org 檢查，過了回分校那一列。**寫教室時 `org_id` 用這一列的**，不收前端給的 ——
 * `classrooms` 的 FK 只保證分校存在，擋不住「別 org 的分校、本 org 的 org_id」這種組合。
 */
async function campusForClassrooms(c: Context<AppEnv>, id: string) {
  if (!resourceCampusAllowed(getCampusScope(c), id)) {
    return {
      ok: false,
      res: c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403),
    } as const;
  }
  const campus = await findInOrg(
    c.get('supabase'),
    'campuses',
    c.get('orgId'),
    id,
    'id, org_id, name',
  );
  if (!campus) {
    return { ok: false, res: c.json({ error: '分校不存在', code: 'NOT_FOUND' }, 404) } as const;
  }
  return { ok: true, campus } as const;
}

/** 教室要同時屬於本 org **和這個分校** —— 只驗 org 的話，A 校的網址改得到 B 校的教室 */
async function findClassroom(c: Context<AppEnv>, campusId: string, roomId: string) {
  const { data, error } = await inOrg(
    c.get('supabase').from('classrooms').select('*').eq('id', roomId).eq('campus_id', campusId),
    c.get('orgId'),
  ).maybeSingle();
  if (error) throw new Error(`findClassroom failed: ${error.message}`);
  return (data as Record<string, unknown> | null) ?? null;
}

const nameTaken = (c: Context<AppEnv>) =>
  c.json({ error: '這個分校已有同名教室', code: 'CLASSROOM_NAME_TAKEN' }, 409);

// GET /api/campuses/:id/classrooms
const listClassroomsRoute = createRoute({
  method: 'get',
  path: '/{id}/classrooms',
  tags: ['Campuses'],
  summary: '分校的教室（依名稱排序）',
  request: { params: z.object({ id: DbUuidSchema }) },
  responses: {
    200: {
      description: '成功',
      content: { 'application/json': { schema: z.object({ data: z.array(ClassroomSchema) }) } },
    },
    ...classroomErrorResponses,
  },
});

app.openapi(listClassroomsRoute, async (c) => {
  const { id } = c.req.valid('param');
  const found = await campusForClassrooms(c, id);
  if (!found.ok) return found.res;

  const { data, error } = await inOrg(
    c.get('supabase').from('classrooms').select('*').eq('campus_id', id),
    c.get('orgId'),
  ).order('name', { ascending: true });
  if (error) throw new Error(`list classrooms failed: ${error.message}`);

  return c.json(
    { data: (data ?? []).map((row) => mapClassroom(row as Record<string, unknown>)) },
    200,
  );
});

// POST /api/campuses/:id/classrooms
const createClassroomRoute = createRoute({
  method: 'post',
  path: '/{id}/classrooms',
  tags: ['Campuses'],
  summary: '新增教室',
  request: {
    params: z.object({ id: DbUuidSchema }),
    body: { content: { 'application/json': { schema: ClassroomBodySchema } } },
  },
  responses: {
    201: {
      description: '成功',
      content: { 'application/json': { schema: z.object({ data: ClassroomSchema }) } },
    },
    ...classroomErrorResponses,
    409: {
      description: '同分校已有同名教室',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

app.openapi(createClassroomRoute, async (c) => {
  const { id } = c.req.valid('param');
  const found = await campusForClassrooms(c, id);
  if (!found.ok) return found.res;
  const body = c.req.valid('json');

  const { data, error } = await c
    .get('supabase')
    .from('classrooms')
    .insert({
      org_id: found.campus['org_id'],
      campus_id: id,
      name: body.name,
      capacity: body.capacity ?? null,
      equipment: body.equipment || null,
    })
    .select('*')
    .single();
  if (error) {
    if (error.code === '23505') return nameTaken(c);
    throw new Error(`create classroom failed: ${error.message}`);
  }

  logAudit(
    c.get('supabase'),
    {
      orgId: c.get('orgId'),
      userId: c.get('userId'),
      resourceType: 'campus',
      resourceId: id,
      resourceName: found.campus['name'] as string,
      action: 'classroom.create',
      details: {
        classroomId: data.id,
        ...auditFieldDiff(null, {
          name: data.name,
          capacity: data.capacity,
          equipment: data.equipment,
        }),
      },
    },
    waitUntilFrom(c),
  );

  return c.json({ data: mapClassroom(data as Record<string, unknown>) }, 201);
});

// PUT /api/campuses/:id/classrooms/:roomId
const updateClassroomRoute = createRoute({
  method: 'put',
  path: '/{id}/classrooms/{roomId}',
  tags: ['Campuses'],
  summary: '修改教室（改名、容量、設備）',
  request: {
    params: ClassroomParamsSchema,
    body: { content: { 'application/json': { schema: ClassroomBodySchema } } },
  },
  responses: {
    200: {
      description: '成功',
      content: { 'application/json': { schema: z.object({ data: ClassroomSchema }) } },
    },
    ...classroomErrorResponses,
    409: {
      description: '同分校已有同名教室',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

app.openapi(updateClassroomRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const { id, roomId } = c.req.valid('param');
  const found = await campusForClassrooms(c, id);
  if (!found.ok) return found.res;
  const before = await findClassroom(c, id, roomId);
  if (!before) return c.json({ error: '教室不存在', code: 'NOT_FOUND' }, 404);
  const body = c.req.valid('json');

  const updateData: Record<string, unknown> = { name: body.name };
  if (body.capacity !== undefined) updateData['capacity'] = body.capacity;
  if (body.equipment !== undefined) updateData['equipment'] = body.equipment || null;

  const { data, error } = await inOrg(
    supabase.from('classrooms').update(updateData).eq('id', roomId).eq('campus_id', id),
    orgId,
  )
    .select('*')
    .single();
  if (error) {
    if (error.code === '23505') return nameTaken(c);
    throw new Error(`update classroom failed: ${error.message}`);
  }

  logAudit(
    c.get('supabase'),
    {
      orgId: c.get('orgId'),
      userId: c.get('userId'),
      resourceType: 'campus',
      resourceId: id,
      resourceName: found.campus['name'] as string,
      action: 'classroom.update',
      details: { classroomId: roomId, ...auditFieldDiff(before, updateData) },
    },
    waitUntilFrom(c),
  );

  return c.json({ data: mapClassroom(data as Record<string, unknown>) }, 200);
});

// DELETE /api/campuses/:id/classrooms/:roomId
const deleteClassroomRoute = createRoute({
  method: 'delete',
  path: '/{id}/classrooms/{roomId}',
  tags: ['Campuses'],
  summary: '刪除教室',
  description: '硬刪；指定這間教室的時段改回「不指定」（FK ON DELETE SET NULL，Q4）',
  request: { params: ClassroomParamsSchema },
  responses: {
    200: {
      description: '成功；`affectedSchedules` = 改回不指定的時段數（給前端寫進 toast）',
      content: {
        'application/json': {
          schema: z.object({ success: z.boolean(), affectedSchedules: z.number() }),
        },
      },
    },
    ...classroomErrorResponses,
  },
});

app.openapi(deleteClassroomRoute, async (c) => {
  const supabase = c.get('supabase');
  const { id, roomId } = c.req.valid('param');
  const found = await campusForClassrooms(c, id);
  if (!found.ok) return found.res;
  const existing = await findClassroom(c, id, roomId);
  if (!existing) return c.json({ error: '教室不存在', code: 'NOT_FOUND' }, 404);

  // schedules 沒有 org_id；教室已驗過屬於本 org 本分校，以 classroom_id 數即可。
  // ponytail: 數與刪不同交易，併發改時段時 toast 的數字可能差一兩個 —— 只是提示，不值得 withTx
  const { count, error: countError } = await supabase
    .from('schedules')
    .select('id', { count: 'exact', head: true })
    .eq('classroom_id', roomId);
  if (countError) throw new Error(`count schedules failed: ${countError.message}`);

  const { error } = await inOrg(
    supabase.from('classrooms').delete().eq('id', roomId).eq('campus_id', id),
    c.get('orgId'),
  );
  if (error) throw new Error(`delete classroom failed: ${error.message}`);

  logAudit(
    supabase,
    {
      orgId: c.get('orgId'),
      userId: c.get('userId'),
      resourceType: 'campus',
      resourceId: id,
      resourceName: found.campus['name'] as string,
      action: 'classroom.delete',
      details: {
        classroomId: roomId,
        affectedSchedules: count ?? 0,
        ...auditDeleteSnapshot(existing, ['name', 'capacity', 'equipment']),
      },
    },
    waitUntilFrom(c),
  );

  return c.json({ success: true, affectedSchedules: count ?? 0 }, 200);
});

export default app;
