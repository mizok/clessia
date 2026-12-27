import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { loadDisplayName } from '../lib/display-name';
import { waitUntilFrom } from '../lib/wait-until';
import {
  BatchClassEndSchema,
  CLASS_END_MAX,
  announceClassEnd,
  batchClassEndPublic,
  classEndCrashed,
  withPacks,
} from '../lib/class-end-announce';
import { deactivateCourse } from '../lib/course-deactivate';
import { getAuth } from '../lib/get-auth';
import type { AppEnv } from '../index';
import { formatAuditCourseResourceName, logAudit } from '../utils/audit';
import {
  applyCampusFilter,
  campusFilterIds,
  getCampusScope,
  isCampusAllowed,
} from '../lib/campus-scope';
import { loadCourseListViaSql, type CourseListResult } from '../lib/course-list-sql';
import { getCurrentTaipeiDateString, taipeiTimeOf } from '../lib/taipei-date';
import { findInOrg, inOrg } from '../lib/org-scope';
import { resourceCampusAllowed } from '../lib/campus-write-guard';
import { DbUuidSchema } from '../lib/validation';

// ============================================================
// Schemas (with OpenAPI metadata)
// ============================================================

const CourseSchema = z
  .object({
    id: DbUuidSchema,
    orgId: DbUuidSchema,
    campusId: DbUuidSchema,
    campusName: z.string().optional(),
    name: z.string(),
    subjectId: DbUuidSchema,
    subjectName: z.string(),
    description: z.string().nullable(),
    isActive: z.boolean(),
    gradeLevels: z.array(z.string()).default([]).openapi({ description: '適合年級' }),
    /** 課程封面的網址（#2695）。null = 沒圖 */
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('Course');

/** 列表才有（#1314 (c)）。單筆 `GET /courses/{id}` 不帶 */
const CourseListItemSchema = CourseSchema.extend({
  /** 進行中的班數：`is_active` 且未結束（`end_date` 空或 ≥ 台北今天），套分校範圍 */
  activeClassCount: z.number(),
  /** 已結束的班數：`end_date` 早於台北今天（不論是否啟用），套分校範圍。給「另有 N 個已結束的班」提示用 */
  endedClassCount: z.number(),
}).openapi('CourseListItem');

const CourseListResponseSchema = z
  .object({
    data: z.array(CourseListItemSchema),
    summary: z.object({
      bySubject: z
        .array(
          z.object({
            subjectId: DbUuidSchema,
            subjectName: z.string(),
            count: z.number().int(),
          }),
        )
        .openapi({
          description:
            '各科目的課程數（依科目排序，含 0 門的科目）。跟列表同一個分校範圍，不吃 search／isActive／subjectId',
        }),
    }),
    meta: z.object({
      total: z.number(),
      page: z.number(),
      pageSize: z.number(),
      totalPages: z.number(),
    }),
  })
  .openapi('CourseListResponse');

const CreateCourseSchema = z
  .object({
    campusId: DbUuidSchema.openapi({ description: '所屬分校 ID' }),
    name: z.string().min(1).max(50).openapi({ description: '課程名稱', example: '國一數學' }),
    subjectId: DbUuidSchema.openapi({ description: '科目 ID' }),
    description: z.string().max(500).nullable().optional().openapi({ description: '課程說明' }),
    gradeLevels: z.array(z.string()).min(1).openapi({ description: '適合年級' }),
    isActive: z
      .boolean()
      .optional()
      .openapi({ description: '狀態，預設啟用（A6 新增課程表單的啟用／停用）' }),
  })
  .openapi('CreateCourse');

const UpdateCourseSchema = z
  .object({
    name: z.string().min(1).max(50).optional(),
    subjectId: DbUuidSchema.optional(),
    description: z.string().max(500).nullable().optional(),
    /** 只收啟用；停用走 `/deactivate`（#3463） */
    isActive: z.literal(true).optional(),
    gradeLevels: z.array(z.string()).min(1).optional(),
  })
  .openapi('UpdateCourse');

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
  search: z.string().optional().openapi({ description: '搜尋課程名稱' }),
  campusId: DbUuidSchema.optional().openapi({ description: '篩選分校' }),
  subjectId: DbUuidSchema.optional().openapi({ description: '篩選科目 ID' }),
  isActive: z.string().optional().openapi({ description: '篩選狀態 (true/false)' }),
});

// ============================================================
// Helper function to map DB row to Course
// ============================================================

function mapCourse(row: Record<string, unknown>) {
  return {
    id: row['id'] as string,
    orgId: row['org_id'] as string,
    campusId: row['campus_id'] as string,
    campusName: (row['campuses'] as Record<string, unknown> | null)?.['name'] as string | undefined,
    name: row['name'] as string,
    subjectId: row['subject_id'] as string,
    subjectName: ((row['subjects'] as { name: string } | null)?.name ?? '') as string,
    description: row['description'] as string | null,
    isActive: row['is_active'] as boolean,
    gradeLevels: (row['grade_levels'] as string[]) ?? [],
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
  };
}

// ============================================================
// Routes
// ============================================================

const app = new OpenAPIHono<AppEnv>();

// GET /api/courses - 取得課程列表
const listRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Courses'],
  summary: '取得課程列表',
  description: '取得課程列表，支援分頁、搜尋、篩選',
  request: {
    query: QueryParamsSchema,
  },
  responses: {
    200: {
      description: '成功取得課程列表',
      content: {
        'application/json': {
          schema: CourseListResponseSchema,
        },
      },
    },
    400: {
      description: '資料庫錯誤',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    500: {
      description: '章節計數失敗',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

/**
 * `withChapterFilters` 會用到的 builder 方法。泛型不加約束、在裡面轉型 —— 有約束的版本拿
 * supabase-js 的 builder 去比會撞 TS2589（同 staff.ts 的 `StaffFilterable`）
 */
interface CourseFilterable {
  eq(column: string, value: unknown): CourseFilterable;
  in(column: string, values: string[]): CourseFilterable;
  ilike(column: string, pattern: string): CourseFilterable;
  or(filters: string): CourseFilterable;
}

app.openapi(listRoute, async (c) => {
  const supabase = c.get('supabase');
  const query = c.req.valid('query');

  const page = Math.max(parseInt(query.page || '1'), 1);
  const rawPageSize = query.pageSize !== undefined ? parseInt(query.pageSize) : 20;
  const unpaginated = rawPageSize === 0;
  const pageSize = unpaginated ? 0 : Math.max(rawPageSize, 1);
  const offset = (page - 1) * pageSize;
  const today = getCurrentTaipeiDateString();

  // 兩條路共用的回應組裝：SQL 與 builder 交出同一個形狀，回應只在這裡組一次
  const respond = (r: CourseListResult) => {
    const courses = r.rows.map((row) => {
      const course = mapCourse(row);
      return {
        ...course,
        activeClassCount: r.classCounts[course.id]?.active ?? 0,
        endedClassCount: r.classCounts[course.id]?.ended ?? 0,
      };
    });
    // 必須明寫 200：不帶狀態碼時型別無法選中 200 分支，會去跟 400 的 error schema 比對而報錯。
    return c.json(
      {
        data: courses,
        summary: { bySubject: r.bySubject },
        meta: {
          total: r.total,
          page: unpaginated ? 1 : page,
          pageSize: unpaginated ? r.total : pageSize,
          totalPages: unpaginated ? 1 : Math.ceil(r.total / pageSize),
        },
      },
      200,
    );
  };

  // 有 pool 就走 SQL（Hyperdrive，一次往返，#1595 P2）；失敗或形狀不對 → 500，不退回 builder（#2230 (c)）。
  // 分校條件在這裡用 campusFilterIds 算好再傳進去 —— 判準只有 lib/campus-scope.ts 一份。
  // 班數只吃範圍、不吃指定分校（跟 builder 的 applyCampusFilter(…, scope, undefined) 同一個行為）
  // auth middleware 已經用 getAuth 把它放進 context；這裡只讀、不建（沒有就走 builder，例：單元測試的精簡 app）
  const pool = c.get('auth')?.pool;
  if (pool)
    return respond(
      await loadCourseListViaSql(pool, {
        orgId: c.get('orgId'),
        courseCampusIds: campusFilterIds(getCampusScope(c), query.campusId),
        classCampusIds: campusFilterIds(getCampusScope(c), undefined),
        search: query.search || null,
        isActive: query.isActive !== undefined ? query.isActive === 'true' : null,
        subjectId: query.subjectId ?? null,
        limit: unpaginated ? null : pageSize,
        offset: unpaginated ? 0 : offset,
        today,
      }),
    );

  // ── 沒有 pool 才走：原本的 query builder（條件跟 lib/course-list-sql.ts 各一份，由 contract/course-list.contract.ts 逐欄比對）──
  let dbQuery = supabase
    .from('courses')
    // `sort_order` 必須在 embed 的 select 裡：PostgREST 對 `order=subjects(sort_order)` 只認選了的欄，
    // 少了回 400「courses_subjects_1.sort_order does not exist」（#1423 上線後整頁載入失敗）
    .select('*, campuses(name), subjects(name, sort_order)', { count: 'exact' })
    .eq('org_id', c.get('orgId'));

  // 搜尋也比對旗下班名（同 SQL 的 exists）：先撈名字中的班所屬的課程 id，再跟課程名 OR 起來。
  // 班限本 org —— 別 org 的班可以指到本 org 的課（FK 不擋）
  // ponytail: 班名命中的課程 id 一次撈（上限 1000 列）；命中破千才會漏 —— 那時改 SQL 路（pool）就沒有這個上限
  let searchCourseIds: string[] = [];
  if (query.search) {
    const { data: hitClasses, error: hitError } = await supabase
      .from('classes')
      .select('course_id')
      .eq('org_id', c.get('orgId'))
      .ilike('name', `%${query.search}%`);
    if (hitError) return c.json({ error: hitError.message, code: 'DB_ERROR' }, 500);
    searchCourseIds = [...new Set((hitClasses ?? []).map((r) => r.course_id as string))];
  }
  // PostgREST `or=(…)` 的值要加雙引號（搜尋字可能有逗號、括號），裡面的 \ 與 " 跳脫
  const quoted = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

  // 列表與章節計數共用的篩選（search／isActive／分校）—— 兩邊各寫一份就會對同一份名單給出兩個數字。
  // subjectId 不在裡面：章節要列出其他科（同 staff.ts 的 withSummaryFilters）
  const withChapterFilters = <Q>(q: Q): Q => {
    let next = q as unknown as CourseFilterable;
    if (query.search)
      next =
        searchCourseIds.length > 0
          ? next.or(
              `name.ilike.${quoted(`%${query.search}%`)},id.in.(${searchCourseIds.join(',')})`,
            )
          : next.ilike('name', `%${query.search}%`);
    if (query.isActive !== undefined) next = next.eq('is_active', query.isActive === 'true');
    return applyCampusFilter(next, 'campus_id', getCampusScope(c), query.campusId) as unknown as Q;
  };

  // Apply filters
  dbQuery = withChapterFilters(dbQuery);
  if (query.subjectId) {
    dbQuery = dbQuery.eq('subject_id', query.subjectId);
  }

  // 依科目分章（#1314 C1）：章節順序＝ subjects 的 sort_order，同序再比 subject_id（sort_order 預設 0、
  // 沒有 unique，少這一鍵兩科的課會交錯，分章翻頁就斷）。章內依課名，末鍵 id 讓同名課翻頁穩定。
  // 章節計數那支 subjects 查詢用同一個順序（sort_order, id）。
  dbQuery = dbQuery.order('subjects(sort_order)').order('subject_id').order('name').order('id');
  if (!unpaginated) dbQuery = dbQuery.range(offset, offset + pageSize - 1);

  const { data, count, error } = await dbQuery;

  if (error) {
    return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
  }

  const pageCourses = (data || []).map((row) => mapCourse(row as Record<string, unknown>));
  const classCounts: CourseListResult['classCounts'] = {};

  // 進行中的班數（#1314 (c)）：本頁課程一次撈、記憶體數。「進行中」同班級列表預設排除歷史班那條
  // （end_date 空或 ≥ 今天）再加 is_active；受限者只數範圍內的班
  // ponytail: 一次撈本頁課程的進行中班（上限 1000 列）；不分頁列全部課程且班數破千時才會截斷 —— 那時改 head count
  if (pageCourses.length > 0) {
    // ponytail: 全撈本頁課程的班（含已結束的）再在記憶體分類 —— 受 PostgREST 單次回傳上限（max_rows 1000 列）
    // 限制；本頁課程的班數加起來破千（不分頁列全部課程、班數很多）才會被靜默截斷、兩個計數偏少。
    // 升級路徑：改兩支 head count（進行中一支、已結束一支，各自 count:'exact'），
    // 但兩支各自過濾的 supabase 鏈在這個函式裡會踩 TS2589，要先把查詢抽成獨立函式。
    // 一支查詢同時數「進行中」與「已結束」（兩支各自過濾的版本會讓 supabase 的型別推導過深，TS2589）
    // supabase 的查詢型別丟進泛型的 `applyCampusFilter` 會推導過深（TS2589），用最小形狀轉一下
    type ScopedQuery = PromiseLike<{
      data: Array<{ course_id: string; is_active: boolean; end_date: string | null }> | null;
      error: { message: string } | null;
    }> & { in(column: string, values: string[]): ScopedQuery };
    const { data: classRows, error: classError } = await applyCampusFilter(
      supabase
        .from('classes')
        .select('course_id, is_active, end_date')
        .eq('org_id', c.get('orgId'))
        .in(
          'course_id',
          pageCourses.map((course) => course.id),
        ) as unknown as ScopedQuery,
      'campus_id',
      getCampusScope(c),
      undefined,
    );
    if (classError) return c.json({ error: classError.message, code: 'DB_ERROR' }, 500);
    for (const row of classRows ?? []) {
      const ended = row.end_date !== null && row.end_date < today;
      const n = (classCounts[row.course_id] ??= { active: 0, ended: 0 });
      // 已結束：判準同班級列表的「歷史班」（end_date 早於台北今天），不看 is_active
      if (ended) n.ended += 1;
      else if (row.is_active) n.active += 1;
    }
  }

  // 依科目分章的章節計數（#1314 C1）。每科一支 head count 讓 DB 數 —— 撈列回來數會被
  // max_rows（1000）靜默截斷。跟列表吃同一組 search／isActive／分校（`withChapterFilters`），
  // 章名的數字＝這個篩選下該科有幾門；**不吃 subjectId**，篩了一科時其他科的章名照樣在。
  const orgId = c.get('orgId');
  const { data: subjects, error: subjectsError } = await supabase
    .from('subjects')
    .select('id, name')
    .eq('org_id', orgId)
    .order('sort_order')
    .order('id');
  if (subjectsError) {
    return c.json({ error: subjectsError.message, code: 'DB_ERROR' }, 500);
  }
  const subjectRows = (subjects ?? []) as Array<{ id: string; name: string }>;
  const subjectCounts = await Promise.all(
    subjectRows.map((subject) => {
      const countQuery = supabase
        .from('courses')
        .select('id', { count: 'exact', head: true })
        .eq('org_id', orgId)
        .eq('subject_id', subject.id);
      return withChapterFilters(countQuery);
    }),
  );
  // 數不出來就不回 0
  const countError = subjectCounts.find((r) => r.error)?.error;
  if (countError) {
    return c.json({ error: countError.message, code: 'DB_ERROR' }, 500);
  }
  const bySubject = subjectRows.map((subject, i) => ({
    subjectId: subject.id,
    subjectName: subject.name,
    count: subjectCounts[i]?.count ?? 0,
  }));

  return respond({
    rows: (data || []) as Record<string, unknown>[],
    total: count || 0,
    classCounts,
    bySubject,
  });
});

// GET /api/courses/:id - 取得單一課程
const getRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Courses'],
  summary: '取得單一課程',
  request: {
    params: z.object({
      id: DbUuidSchema.openapi({ description: '課程 ID' }),
    }),
  },
  responses: {
    200: {
      description: '成功取得課程',
      content: {
        'application/json': {
          schema: z.object({ data: CourseSchema }),
        },
      },
    },
    404: {
      description: '課程不存在',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    400: {
      description: '操作失敗',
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
  const { id } = c.req.valid('param');

  // 別 org 的 id 跟不存在一樣 404（#1429，c1）
  const data = await findInOrg(
    supabase,
    'courses',
    c.get('orgId'),
    id,
    '*, campuses(name), subjects(name)',
  );
  // #2493 R1：範圍外分校的課程跟不存在一樣
  if (!data || !resourceCampusAllowed(getCampusScope(c), data['campus_id'] as string)) {
    return c.json({ error: '課程不存在', code: 'NOT_FOUND' }, 404);
  }

  return c.json(
    {
      data: mapCourse(data),
    },
    200,
  );
});

// POST /api/courses - 新增課程
const createCourseRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Courses'],
  summary: '新增課程',
  request: {
    body: {
      content: {
        'application/json': {
          schema: CreateCourseSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: '成功新增課程',
      content: {
        'application/json': {
          schema: z.object({ data: CourseSchema }),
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
      description: '沒有這個分校的權限',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    404: {
      description: '分校或科目不存在（含別機構的）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    409: {
      description: '課程名稱重複',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(createCourseRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const body = c.req.valid('json');

  // 分校範圍在寫入路徑上也要成立 —— 沒有這段，只管 A 校的管理員可以在 B 校建課程，
  // **而且建完自己看不到**（讀取被範圍過濾），沒有人會發現它是誰建的。
  if (!isCampusAllowed(getCampusScope(c), body.campusId)) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }
  // c1：範圍檢查對不受限的管理員（scope null）直接放行，不看分校是哪個機構的 ——
  // 沒有這段就能帶別機構的分校 id，把課程掛到別人的分校底下（courses.campus_id 只有 FK、不比 org）
  if (!(await findInOrg(supabase, 'campuses', orgId, body.campusId))) {
    return c.json({ error: '分校不存在', code: 'NOT_FOUND' }, 404);
  }
  // 科目同理：`subject_id` 也只有 FK，別機構的科目 id 會被掛上來
  if (!(await findInOrg(supabase, 'subjects', orgId, body.subjectId))) {
    return c.json({ error: '科目不存在', code: 'NOT_FOUND' }, 404);
  }

  const { data, error } = await supabase
    .from('courses')
    .insert({
      org_id: orgId,
      campus_id: body.campusId,
      name: body.name,
      subject_id: body.subjectId,
      description: body.description || null,
      grade_levels: body.gradeLevels,
      is_active: body.isActive ?? true,
    })
    .select('*, campuses(name), subjects(name)')
    .single();

  if (error) {
    if (error.code === '23505') {
      return c.json({ error: '此分校已有同名課程', code: 'DUPLICATE' }, 409);
    }
    return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
  }

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'course',
      resourceId: data.id as string,
      resourceName: formatAuditCourseResourceName({
        courseName: data.name as string,
        campusName: (data.campuses as Record<string, unknown> | null)?.['name'] as string | null,
      }),
      action: 'create',
    },
    waitUntilFrom(c),
  );

  return c.json({ data: mapCourse(data as Record<string, unknown>) }, 201);
});

// PUT /api/courses/:id - 更新課程
const updateRoute = createRoute({
  method: 'put',
  path: '/{id}',
  tags: ['Courses'],
  summary: '更新課程',
  request: {
    params: z.object({
      id: DbUuidSchema,
    }),
    body: {
      content: {
        'application/json': {
          schema: UpdateCourseSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: '成功更新課程',
      content: {
        'application/json': {
          schema: z.object({ data: CourseSchema }),
        },
      },
    },
    404: {
      description: '課程不存在；或要換的科目不存在（含別機構的）',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    400: {
      description: '操作失敗',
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
  const body = c.req.valid('json');

  // 別 org 的 id 跟不存在一樣回 404（c1，#966 B1）
  const existingCourse = await findInOrg(supabase, 'courses', orgId, id, 'id, campus_id');

  // #2493 W2：範圍外分校的課程跟不存在一樣
  if (
    !existingCourse ||
    !resourceCampusAllowed(getCampusScope(c), existingCourse['campus_id'] as string)
  ) {
    return c.json({ error: '課程不存在', code: 'NOT_FOUND' }, 404);
  }
  // c1：換科目時科目要是本機構的（同 POST）
  if (
    body.subjectId !== undefined &&
    !(await findInOrg(supabase, 'subjects', orgId, body.subjectId))
  ) {
    return c.json({ error: '科目不存在', code: 'NOT_FOUND' }, 404);
  }

  const updateData: Record<string, unknown> = {};
  if (body.name !== undefined) updateData['name'] = body.name;
  if (body.subjectId !== undefined) updateData['subject_id'] = body.subjectId;
  if (body.description !== undefined) updateData['description'] = body.description;
  if (body.isActive !== undefined) updateData['is_active'] = body.isActive;
  if (body.gradeLevels !== undefined) updateData['grade_levels'] = body.gradeLevels;

  const { data, error } = await inOrg(
    supabase.from('courses').update(updateData).eq('id', id),
    orgId,
  )
    .select('*, campuses(name), subjects(name)')
    .single();

  if (error || !data) {
    return c.json({ error: '課程不存在', code: 'NOT_FOUND' }, 404);
  }

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'course',
      resourceId: id,
      resourceName: formatAuditCourseResourceName({
        courseName: data.name as string,
        campusName: (data.campuses as Record<string, unknown> | null)?.['name'] as string | null,
      }),
      action: 'update',
    },
    waitUntilFrom(c),
  );

  return c.json({ data: mapCourse(data as Record<string, unknown>) }, 200);
});

// ── 停用課程（#3463）：預覽與執行跑同一段 `deactivateCourse`，預覽最後 ROLLBACK ──
const ClassEndDatesSchema = z
  .array(z.object({ classId: DbUuidSchema, endDate: z.string().date() }))
  .max(CLASS_END_MAX);
const CourseDeactivateBodySchema = z.discriminatedUnion('mode', [
  z.object({
    /** 底下開班中的班一起停用 */
    mode: z.literal('end_classes'),
    /** 視窗看到的那幾班；送出時對不上就 409（預覽不用帶） */
    classIds: z.array(DbUuidSchema).max(CLASS_END_MAX).optional(),
    cancelMealIds: z.array(DbUuidSchema).max(5000).optional(),
  }),
  z.object({
    /** 只是不再開新班：沒有結束日的班各填一天（預覽可以先不填） */
    mode: z.literal('keep_classes'),
    endDates: ClassEndDatesSchema,
    cancelMealIds: z.array(DbUuidSchema).max(5000).optional(),
  }),
]);
const CourseDeactivateSchema = BatchClassEndSchema.extend({
  /** 這門課所有開班中的班 */
  openClasses: z.array(
    z.object({
      classId: z.string(),
      className: z.string(),
      endDate: z.string().nullable(),
      suggestedEndDate: z.string().nullable(),
    }),
  ),
}).openapi('CourseDeactivate');

const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorSchema } },
});

for (const preview of [true, false]) {
  app.openapi(
    createRoute({
      method: 'post',
      path: preview ? '/{id}/deactivate-preview' : '/{id}/deactivate',
      tags: ['Courses'],
      summary: preview
        ? '停用課程前的預覽：什麼都不寫、不通知（#3463）'
        : '停用課程：底下的班一起停用，或上到各自的結束日；一個交易，一班失敗全部不動（#3463）',
      request: {
        params: z.object({ id: DbUuidSchema }),
        body: { content: { 'application/json': { schema: CourseDeactivateBodySchema } } },
      },
      responses: {
        200: {
          description: '成功；預覽與執行回同一種形狀',
          content: { 'application/json': { schema: z.object({ data: CourseDeactivateSchema }) } },
        },
        400: errorResponse('有班沒填結束日，或填的日期不對'),
        403: errorResponse('底下有班不在分校範圍'),
        404: errorResponse('課程不存在（含不在分校範圍的）'),
        409: errorResponse('已經停用、班太多、底下的班有變動、有人正在處理'),
        500: errorResponse('DB 錯誤'),
      },
    }),
    async (c) => {
      const supabase = c.get('supabase');
      const orgId = c.get('orgId');
      const userId = c.get('userId');
      const { id } = c.req.valid('param');
      const { cancelMealIds, ...choice } = c.req.valid('json');
      const pool = getAuth(c).pool;
      if (!pool) return classEndCrashed(c, 'DB_POOL_UNAVAILABLE');
      const today = getCurrentTaipeiDateString();
      const batchId = crypto.randomUUID();
      const result = await deactivateCourse(
        pool,
        {
          orgId,
          courseId: id,
          choice,
          campusScope: getCampusScope(c),
          today,
          now: taipeiTimeOf(new Date()),
          userId,
          batchId,
          actorName: await loadDisplayName(supabase, orgId, userId),
          cancelMealIds: cancelMealIds ?? [],
        },
        { preview },
      ).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
      if (result instanceof Error) return classEndCrashed(c, result);
      switch (result.status) {
        case 'not-found':
          return c.json({ error: '課程不存在', code: 'NOT_FOUND' }, 404);
        case 'forbidden':
          return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
        case 'inactive':
          return c.json({ error: '課程已經停用了', code: 'COURSE_INACTIVE' }, 409);
        case 'busy':
          return c.json({ error: '有人正在處理這幾班，請稍後再試', code: 'CLASS_BUSY' }, 409);
        case 'changed':
          return c.json({ error: '底下的班有變動，請關掉重開', code: 'CLASSES_CHANGED' }, 409);
        case 'too-many':
          return c.json(
            {
              error: `這門課有 ${result.count} 個班在開，一次最多停 ${CLASS_END_MAX} 個，請先用批次處理停掉一部分`,
              code: 'TOO_MANY_CLASSES',
            },
            409,
          );
        case 'bad-end-date':
          return c.json(
            {
              error: '結束日不能早於今天，也只能填還沒有結束日的班，請關掉重開',
              code: 'INVALID_END_DATE',
            },
            400,
          );
        case 'end-date-required':
          return c.json(
            {
              error: '有班還沒填結束日',
              code: 'END_DATE_REQUIRED',
              details: { classes: result.classes },
            },
            400,
          );
      }
      const classes = await withPacks(pool, { orgId, today }, result.classes, { preview });
      if (!preview) {
        await announceClassEnd(c, {
          orgId,
          deactivate: choice.mode === 'end_classes',
          batchId,
          classes,
        });
        logAudit(
          supabase,
          {
            orgId,
            userId,
            resourceType: 'course',
            resourceId: id,
            resourceName: formatAuditCourseResourceName({
              courseName: result.courseName,
              campusName: result.campusName,
            }),
            action: 'update',
            // batchId：重新啟用時靠它找當時一起停用的班（`class_end_runs.batch_id`，#3469）
            details: { isActive: false, mode: choice.mode, endedClasses: classes.length, batchId },
          },
          waitUntilFrom(c),
        );
      }
      return c.json(
        {
          data: {
            ...batchClassEndPublic(today, classes, c.get('permissions') ?? []),
            openClasses: result.openClasses.map((x) => ({ ...x })),
          },
        },
        200,
      );
    },
  );
}

// DELETE /api/courses/:id - 刪除課程
const deleteRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Courses'],
  summary: '刪除課程',
  description: '刪除課程（僅限無開課班的課程）',
  request: {
    params: z.object({
      id: DbUuidSchema,
    }),
  },
  responses: {
    200: {
      description: '成功刪除課程',
      content: {
        'application/json': {
          schema: z.object({ success: z.boolean() }),
        },
      },
    },
    404: {
      description: '課程不存在',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    409: {
      description: '課程有關聯的開課班，無法刪除',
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

  // 刪之前先讀（稽核要名字），同時是 org 範圍的存在檢查（c1，#966 B1）
  const existing = await findInOrg(
    supabase,
    'courses',
    orgId,
    id,
    'name, campus_id, campuses(name)',
  );
  // #2493 W2：範圍外分校的課程跟不存在一樣
  if (!existing || !resourceCampusAllowed(getCampusScope(c), existing['campus_id'] as string)) {
    return c.json({ error: '課程不存在', code: 'NOT_FOUND' }, 404);
  }

  // Check for related classes
  const { count } = await supabase
    .from('classes')
    .select('id', { count: 'exact', head: true })
    .eq('course_id', id);

  if (count && count > 0) {
    return c.json({ error: `此課程有 ${count} 個開課班，無法刪除`, code: 'HAS_CLASSES' }, 409);
  }

  const { error } = await inOrg(supabase.from('courses').delete().eq('id', id), orgId);

  if (error) {
    return c.json({ error: '課程不存在', code: 'NOT_FOUND' }, 404);
  }
  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'course',
      resourceId: id,
      resourceName: formatAuditCourseResourceName({
        courseName: existing['name'] as string | null | undefined,
        campusName: (existing['campuses'] as Record<string, unknown> | null | undefined)?.[
          'name'
        ] as string | null,
      }),
      action: 'delete',
      // 刪完 trigger 反查不到（#2496）：刪前讀的那一列就有分校
      campusIds: [existing['campus_id'] as string],
    },
    waitUntilFrom(c),
  );

  return c.json({ success: true }, 200);
});

export default app;
