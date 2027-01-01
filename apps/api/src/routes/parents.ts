import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { checkStaffTarget } from '../lib/role-assignment';
import { authorizeActingAs } from './login-links/authorize';
import { chunkByUrlLength, inChunks } from '../lib/in-chunks';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Context } from 'hono';
import type { Pool, PoolClient } from 'pg';
import { getAuth } from '../lib/get-auth';
import { mintLoginLinkForRequest } from './login-links/mint';
import { requireAdminMiddleware } from '../middleware/auth';
import { campusSelection, getCampusScope } from '../lib/campus-scope';
import {
  countParentsByCampus,
  isParentWithinScope,
  parentCampusFilter,
  resolveScopedParentIds,
} from '../lib/parent-campus-scope';
import type { AppEnv } from '../index';
import { logAudit } from '../utils/audit';
import { waitUntilFrom } from '../lib/wait-until';
import {
  CampusCountsSchema,
  DbUuidSchema,
  QueryBooleanSchema,
  UuidListQuerySchema,
} from '../lib/validation';
import {
  checkRowsInFile,
  normalizeName,
  rowNumberOf,
  sameStudentData,
  studentConflictMessage,
  type ImportRow,
  type ImportRowError,
} from '../lib/import-rows';
import { inOrg } from '../lib/org-scope';
import { checkChildren, replaceParentChildren } from '../lib/parent-children';
import { withTx } from '../lib/pg-tx';
import { hasPermission } from '../lib/permissions';
import { staffIdentities } from '../lib/dual-identity';
import {
  PARENT_RELATIONS,
  ParentRowsAbort,
  dryRunNewStudentEnroll,
  writeParentRows,
  type EnrollFailure,
  type ParentRowsInput,
} from '../lib/parent-create';
import {
  chosenStudent,
  findSameNameStudents,
  needsAsk,
  sameNameConflict,
  type SameNameResult,
} from '../lib/same-name-students';
import { studentNameKey } from '../lib/same-name';
import {
  BatchAbort,
  batchEnrollInTx,
  type BatchFirstInvoiceOutcome,
} from '../lib/enrollment-first-invoice';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import {
  CLASS_INACTIVE_ERROR,
  classEndedError,
  isClassEnded,
  isCurrentEnrollment,
} from '../lib/session-roster';
import {
  BatchPlanFields,
  batchPlanError,
  freeNeedsFinance,
  noBillingPeriodError,
  checkBatchPlan,
} from './enrollments';
import {
  decideExistingAccount,
  findExistingAccounts,
  linkStaffAsParent,
} from '../lib/staff-as-parent';

// ============================================================
// Schemas
// ============================================================

const ParentStatusSchema = z.enum(['active', 'inactive', 'archived']).openapi('ParentStatus');

const ParentSchema = z
  .object({
    id: DbUuidSchema,
    userId: z.string(), // ba_user.id is text, not uuid
    orgId: DbUuidSchema,
    name: z.string(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    // **名字是密碼時代留下的，沒有人用它登入** —— 這個系統沒有帳號密碼登入。
    // 它是列表上用來辨識「這是哪一位家長的帳號」的識別字串：email 優先，否則 phone。
    // 改名要動 API + web + 型別，留待有其他理由動這支 API 時一起處理。
    loginAccount: z.string(),
    status: ParentStatusSchema,
    studentCount: z.number(),
    studentNames: z.array(z.string()), // 關聯學生姓名列表
    notes: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('Parent');

const ParentDetailStudentSchema = z
  .object({
    id: DbUuidSchema,
    name: z.string(),
    grade: z.string(),
    relation: z.string().nullable(),
    isPrimary: z.boolean(),
  })
  .openapi('ParentDetailStudent');

const ParentDetailSchema = ParentSchema.extend({
  students: z.array(ParentDetailStudentSchema),
  /**
   * 同一個帳號也是人員（#2920）：那位人員的 id；不是就 null。議價、開單時看得出是員工子女（擁有者 12-08）
   */
  staffId: DbUuidSchema.nullable(),
  /** 呼叫者看不看得到那位人員（受限管理員看不到就只標字、不連） */
  staffInScope: z.boolean(),
}).openapi('ParentDetail');

/** 列表多帶孩子的 id，名字才能點進學生檔案（#1314 PA2）。只在列表 —— 單筆有更完整的 `students` */
const ParentListItemSchema = ParentSchema.extend({
  /**
   * 這位家長登入過沒有（列表的「還沒登入過」小標，#1314）。來源是 `ba_user."emailVerified"`
   * —— **它在這個系統的意思是「成功登入過」，不是「驗證過信箱」**（沒有人寄信）：
   * 建帳號（`createUser`）預設 false，第一次兌換登入連結（magic-link verify）或走 LINE 登入
   * （`lineProfileToUser` 寫 true）才翻 true。不用 `ba_session`（會過期）、
   * 也不用 `ba_account(line)`（只用連結登入的人沒有）。查不到 `ba_user` 一律回 true＝不顯示小標，
   * 寧可漏報不誤報。**只讀 `ba_*`（c2）**。
   */
  hasLoggedIn: z.boolean(),
  /**
   * 孩子一筆報名都沒有（含沒有孩子）＝「孩子未報名」chip 收的那群（#2801，判準同 `PARENT_ANY_ENROLLMENT_EMBED`）。
   * 列上標「孩子未報名」。受限管理員看不到這群人，所以對他永遠是 false。讀不到報名時回 false，寧可漏報不誤報
   */
  childrenUnenrolled: z.boolean(),
  /** grade：列表孩子名旁的年級（#1314 (b)） */
  students: z.array(z.object({ id: DbUuidSchema, name: z.string(), grade: z.string().nullable() })),
  /**
   * 同一個帳號也是人員（#2920）：那位人員的 id；不是就 null。議價、開單時看得出是員工子女（擁有者 12-08）
   */
  staffId: DbUuidSchema.nullable(),
  /** 呼叫者看不看得到那位人員（受限管理員看不到就只標字、不連） */
  staffInScope: z.boolean(),
}).openapi('ParentListItem');

const ParentListResponseSchema = z
  .object({
    data: z.array(ParentListItemSchema),
    summary: z.object({
      total: z.number(),
      activeCount: z.number(),
      inactiveCount: z.number(),
      archivedCount: z.number(),
      campusCounts: CampusCountsSchema,
    }),
    meta: z.object({
      total: z.number(),
      page: z.number(),
      pageSize: z.number(),
      totalPages: z.number(),
    }),
  })
  .openapi('ParentListResponse');

const CreateParentSchema = z
  .object({
    name: z.string().min(1).max(100),
    email: z.email().optional(),
    phone: z.string().max(20).optional(),
    studentIds: z.array(DbUuidSchema).optional(),
    notes: z.string().max(2000).nullable().optional(),
    /**
     * #1844：Email／手機已是本機構教職員的帳號時，畫面確認後帶回 409 `STAFF_ACCOUNT_EXISTS` 給的 `userId`，
     * 表示「把這位教職員設為家長」。後端會重新判斷，只在仍然是同一個人時才做。
     */
    linkExistingUserId: z.string().min(1).optional(),
    /** 與學生的關係（#2899），套在這次掛上的孩子（`studentIds` 與 `newStudent`） */
    relation: z.enum(PARENT_RELATIONS).optional(),
    /** 同一個交易新建一位學生並掛上（#2899：公開申請一鍵轉入；一般新增家長也能用） */
    newStudent: z
      .object({
        name: z.string().trim().min(1).max(50),
        grade: z.enum(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'J1', 'J2', 'J3', 'S1', 'S2', 'S3']),
        schoolId: DbUuidSchema.nullable().optional(),
      })
      .optional(),
    /** 新學生有同名時的選擇（#3762）：`"new"` 照建；`{ studentId }` 就是名單裡這位，不建新學生 */
    sameName: z.union([z.literal('new'), z.object({ studentId: DbUuidSchema })]).optional(),
    /** 報名類申請轉入：新學生報名到這個班＋開第一張（照方案價或不收費，同批次報名） */
    enroll: z
      .object({ classId: DbUuidSchema, ...BatchPlanFields })
      .superRefine(checkBatchPlan)
      .optional(),
    /** 試聽類申請轉入：新學生建一筆待處理的試聽申請（之後走「安排試聽」） */
    trial: z
      .object({
        courseId: DbUuidSchema,
        classId: DbUuidSchema.nullable().optional(),
        preferredTimes: z.string().max(500).nullable().optional(),
        note: z.string().max(2000).nullable().optional(),
      })
      .optional(),
  })
  .refine((v) => (!v.enroll && !v.trial) || !!v.newStudent, {
    message: '報名或試聽要搭配新學生',
    path: ['newStudent'],
  })
  .refine((v) => !(v.enroll && v.trial), { message: '報名與試聽只能擇一', path: ['trial'] })
  .refine((v) => !v.sameName || !!v.newStudent, {
    message: '同名的選擇要搭配新學生',
    path: ['sameName'],
  })
  .openapi('CreateParent');

const UpdateParentSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    email: z.email().nullable().optional(),
    phone: z.string().max(20).nullable().optional(),
    studentIds: z.array(DbUuidSchema).optional(), // 全量替換；[] 表示解除所有關聯
    notes: z.string().max(2000).nullable().optional(),
  })
  .openapi('UpdateParent');

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('ParentError');

// ============================================================
// Helpers (exported for unit testing)
// ============================================================

export function generatePlaceholderEmail(phone: string, domain: string | undefined): string {
  return `${phone}@${domain ?? 'phone.internal'}`;
}

export function isPlaceholderEmail(email: string | null, domain: string): boolean {
  if (!email) return false;
  return email.endsWith(`@${domain}`);
}

export function toParentResponse(
  row: Record<string, unknown>,
  studentCount = 0,
  baUser?: { email: string | null; phone: string | null },
  studentNames: string[] = [],
) {
  const email = baUser?.email ?? (row['email'] as string | null) ?? null;
  const phone = baUser?.phone ?? (row['phone'] as string | null) ?? null;
  return {
    id: row['id'] as string,
    userId: row['user_id'] as string,
    orgId: row['org_id'] as string,
    name: row['name'] as string,
    phone,
    email,
    loginAccount: email ?? phone ?? '',
    status: row['status'] as 'active' | 'inactive' | 'archived',
    studentCount,
    studentNames,
    notes: (row['notes'] as string | null) ?? null,
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
  };
}

/** #1844 擋下時的訊息（判斷在 lib/staff-as-parent.ts，這裡只是把碼翻成人看得懂的話） */
function rejectMessage(code: string, details?: Record<string, unknown>): string {
  switch (code) {
    case 'DUPLICATE_EMAIL':
      return 'Email 已被使用';
    case 'DUPLICATE_PHONE':
      return '此手機已被使用';
    case 'ACCOUNT_CONFLICT':
      return 'Email 與手機分別屬於不同帳號';
    case 'PARENT_ALREADY_EXISTS':
      return details?.['name']
        ? `已經是家長「${String(details['name'])}」，請到列表編輯那一筆`
        : '這個帳號已經是家長，請到列表編輯那一筆';
    case 'SELF_LINK_FORBIDDEN':
      return '請由其他管理員把你設為家長';
    case 'STAFF_NOT_ACTIVE':
      return `${String(details?.['staffName'] ?? '這位教職員')} 的教職員帳號已停用，不能設為家長`;
    default:
      return '無法建立家長';
  }
}

export function isDuplicateEmailError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    (normalized.includes('already') && normalized.includes('registered')) ||
    normalized.includes('email_exists') ||
    normalized.includes('email already')
  );
}

export function isDuplicateUsernameError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    (normalized.includes('username') &&
      (normalized.includes('taken') ||
        normalized.includes('already') ||
        normalized.includes('unique'))) ||
    normalized.includes('username_exists') ||
    normalized.includes('ba_user_username_key')
  );
}

function quotePostgrestValue(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

function buildPostgrestEq(field: string, value: string): string {
  return `${field}.eq.${quotePostgrestValue(value)}`;
}

// ============================================================
// Routes
// ============================================================

/**
 * 建完家長帳號之後給它 `parent` 角色（#877）。
 *
 * **原本這一步不存在** —— `parents.ts` 全檔零 `user_roles` 寫入，而 `staff.ts` 有 13 處。
 * 後果不只是「產生登入連結」回 422（`login-links.ts:68` 的 `NO_ROLES`）：
 * **沒有 `parent` 角色的帳號登入後過不了 `roleGuard`，根本進不了家長端。**
 *
 * 之所以沒有人發現，是因為 seed 的家長角色是 `seed.sql:90` 直接 INSERT 的 ——
 * **「家長有角色」是 seed 的性質，不是產品的**，而在 seed 資料上點永遠不會撞到。
 *
 * ## `permissions` 給空陣列是刻意的
 *
 * `user_roles.permissions` 只有 admin 在用（`staff.ts:997` 逐字是
 * `role === 'admin' ? normalizeAdminPermissions(...) : []` —— **teacher 拿到的也是 `[]`**），
 * 而 `auth.hasPermission()` 的呼叫端全部是管理端的細部職責（`view_revenue`、`manage_staff` …）。
 * **家長端沒有任何 `permissionGuard`**，它的可見範圍由「這是誰的孩子」決定，不由權限字串決定。
 *
 * 寫在這裡是因為**不寫理由，下一個人會合理地把它當缺失補上**。
 */
async function insertParentRole(
  supabase: SupabaseClient,
  userId: string,
): Promise<{ error: { message: string } | null }> {
  const { error } = await supabase
    .from('user_roles')
    .insert({ user_id: userId, role: 'parent', permissions: [] });

  return { error: error ? { message: error.message } : null };
}

/** 家長列表的搜尋 embed（#2230 ②）：孩子用 `!inner` 讓沒命中的關聯列消失，`rel` 才會是空的 */
const SEARCH_EMBED =
  ', rel:parent_student_relations(students!inner(name)), account:ba_user(email, phone)';

const app = new OpenAPIHono<AppEnv>();

// GET /api/parents
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Parents'],
    summary: '取得家長列表',
    request: {
      query: z.object({
        search: z.string().optional(),
        status: ParentStatusSchema.optional(),
        // 沒指定 status 時預設不含封存（列表頁用）；不帶這個參數＝維持原行為（全部）
        excludeArchived: z.enum(['true']).optional(),
        // 分校 chip（12-05，多選）：只能縮小範圍，撐不大（`campusSelection` 取交集；越權指名由 campusRequestGuard 403）。
        // 家長的分校＝孩子報名的分校（lib/parent-campus-scope.ts）
        campusIds: UuidListQuerySchema.optional(),
        // 「未指派」chip：孩子一筆報名都沒有的家長（只對不受分校限制的人生效）
        includeUnassigned: QueryBooleanSchema.optional(),
        page: z.coerce.number().min(1).default(1).optional(),
        pageSize: z.coerce.number().min(1).max(100).default(20).optional(),
      }),
    },
    responses: {
      200: {
        description: '家長列表',
        content: { 'application/json': { schema: ParentListResponseSchema } },
      },
      500: {
        description: '伺服器錯誤',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const {
      search,
      status,
      excludeArchived,
      campusIds: requestedCampusIds,
      includeUnassigned,
      page = 1,
      pageSize = 20,
    } = c.req.valid('query');
    const offset = (page - 1) * pageSize;

    // 分校範圍（#816）＋頂欄分校（K4）。判準跟其餘 8 個端點同一條（`lib/parent-campus-scope.ts`，#821），
    // 但列表用 embed 版直接在 parents 上下條件：先撈家長 id 再 `.in('id', …)` 會讓 URL 隨家長數變長而 414。
    // 空清單也是條件 —— `.in(col, [])` 實測是零筆而不是「沒有條件」（量測紀錄在 `campusFilterIds` 檔頭）
    const campusScope = getCampusScope(c);
    const campus = parentCampusFilter(
      campusSelection(campusScope, requestedCampusIds ?? [], includeUnassigned ?? false),
    );
    const scopeEmbed = campus.embed;

    let query = supabase
      .from('parents')
      // `rel`／`account` 只當搜尋條件用（回應由 toParentResponse 逐欄取，不會帶出去）
      .select('*' + scopeEmbed + (search ? SEARCH_EMBED : ''), { count: 'exact' })
      .eq('org_id', orgId)
      // 先依狀態（enum 宣告序 active→inactive→archived）：前端依狀態分章，翻頁時章才連續（#1314 PA1）
      .order('status')
      .order('name');

    query = campus.apply(query);

    if (search) {
      // 三種命中（家長姓名、帳號 email／電話、孩子姓名）在 DB 端一條查詢篩（#2230 ②）：
      // 帳號與孩子各用一個 embed，embed 裡下條件，root 的 or 用「embed 不為空」表示有命中。
      // 原本先撈命中的 user id 與家長 id 再 `user_id.in.(…)`／`id.in.(…)` 塞進同一條 URL ——
      // 帳號那支**沒有 org 條件**（撈全平台命中的帳號），三支前置查詢的錯誤也都被吞
      query = query
        .ilike('rel.students.name', `%${search}%`)
        .or(`email.ilike.%${search}%,phone.ilike.%${search}%`, { referencedTable: 'account' })
        .or(`name.ilike.%${search}%,rel.not.is.null,account.not.is.null`);
    }
    if (status) {
      query = query.eq('status', status);
    } else if (excludeArchived) {
      query = query.neq('status', 'archived');
    }

    query = query.range(offset, offset + pageSize - 1);

    const { data, error, count } = await query;

    if (error) {
      return c.json({ error: '讀取家長列表失敗', message: error.message }, 500);
    }

    const rows = (data ?? []) as unknown as Array<Record<string, unknown>>;
    // 取得本頁家長的 student 關聯（含學生 id 與姓名）。只撈本頁 —— 先撈全 org 家長 id
    // 會被 max_rows（1000）靜默截斷，後面的人孩子數變 0（#1314 PA2）
    const parentIdList = rows.map((r) => r['id'] as string);
    const studentRelMap = new Map<
      string,
      Array<{ id: string; name: string; grade: string | null }>
    >();
    // 有孩子報名過的家長（#2801）
    // ponytail: 本頁孩子的報名 id 全撈（一頁 ≤100 位家長）；量大時加 limit(1, { referencedTable: 'students.enrollments' })
    const enrolledParents = new Set<string>();
    let relFailed = false;
    if (parentIdList.length > 0) {
      const { data: relRows, error: relError } = await supabase
        .from('parent_student_relations')
        .select('parent_id, students(id, name, grade, enrollments(id))')
        .in('parent_id', parentIdList);
      relFailed = !!relError;
      for (const rel of relRows ?? []) {
        const r = rel as unknown as {
          parent_id: string;
          students: {
            id: string;
            name: string;
            grade: string | null;
            enrollments?: unknown[] | null;
          } | null;
        };
        if (!r.students) continue;
        if (r.students.enrollments?.length) enrolledParents.add(r.parent_id);
        const existing = studentRelMap.get(r.parent_id) ?? [];
        existing.push({
          id: r.students.id,
          name: r.students.name,
          grade: r.students.grade ?? null,
        });
        studentRelMap.set(r.parent_id, existing);
      }
    }

    const userIds = rows.map((r) => r['user_id'] as string).filter(Boolean);
    const baUserMap = new Map<
      string,
      { email: string | null; phone: string | null; hasLoggedIn: boolean }
    >();
    if (userIds.length > 0) {
      const { data: baUsers } = await supabase
        .from('ba_user')
        .select('id, email, phone, emailVerified')
        .in('id', userIds);
      const placeholderDomain = c.env.PLACEHOLDER_EMAIL_DOMAIN;
      for (const u of baUsers ?? []) {
        const rawEmail = (u.email as string | null) ?? null;
        baUserMap.set(u.id as string, {
          email: isPlaceholderEmail(rawEmail, placeholderDomain) ? null : rawEmail,
          phone: (u.phone as string | null) ?? null,
          hasLoggedIn: u.emailVerified === true,
        });
      }
    }
    const total = count ?? 0;
    const staffOf = await staffIdentities(
      supabase,
      orgId,
      campusScope,
      rows.map((r) => r['user_id'] as string),
    );

    const parents = rows.map((row) => {
      const parentStudents = studentRelMap.get(row['id'] as string) ?? [];
      return {
        ...toParentResponse(
          row,
          parentStudents.length,
          baUserMap.get(row['user_id'] as string),
          parentStudents.map((s) => s.name),
        ),
        students: parentStudents,
        hasLoggedIn: baUserMap.get(row['user_id'] as string)?.hasLoggedIn ?? true,
        childrenUnenrolled: !relFailed && !enrolledParents.has(row['id'] as string),
        staffId: staffOf.get(row['user_id'] as string)?.id ?? null,
        staffInScope: staffOf.get(row['user_id'] as string)?.inScope ?? false,
      };
    });

    // Summary（不受 status filter 影響）。跟列表同一個分校範圍（#1338），
    // 每個狀態一支 head count 讓 DB 數 —— 撈列回來數會被 max_rows（1000）靜默截斷
    // chip 人數（不受 chip 與其他篩選影響）同一輪發；數不出來丟給全域 onError（500），不回 0
    const [campusCounts, ...summaryCounts] = await Promise.all([
      countParentsByCampus(supabase, orgId, campusScope),
      ...(['active', 'inactive', 'archived'] as const).map((s) =>
        campus.apply(
          supabase
            .from('parents')
            .select('id' + scopeEmbed, { count: 'exact', head: true })
            .eq('org_id', orgId)
            .eq('status', s),
        ),
      ),
    ]);
    // 數不出來就不回 0
    const summaryError = summaryCounts.find((r) => r.error)?.error;
    if (summaryError) {
      return c.json({ error: '讀取家長統計失敗', message: summaryError.message }, 500);
    }
    const [activeCount, inactiveCount, archivedCount] = summaryCounts.map((r) => r.count ?? 0) as [
      number,
      number,
      number,
    ];
    // parent_status enum 恰三值（20260317000001），total 就是三者和
    const summaryTotal = activeCount + inactiveCount + archivedCount;

    return c.json(
      {
        data: parents,
        summary: { total: summaryTotal, activeCount, inactiveCount, archivedCount, campusCounts },
        meta: { total, page, pageSize, totalPages: Math.ceil(total / pageSize) },
      },
      200,
    );
  },
);

/** 新學生報名不成（#2899）→ 回應；同批次報名的錯誤碼 */
function enrollFailureResponse(
  c: Context<AppEnv>,
  outcome: EnrollFailure | { readonly status: 'course-not-found' },
) {
  switch (outcome.status) {
    case 'class-not-found':
      return c.json({ error: '找不到這個班', code: 'CLASS_NOT_FOUND' }, 404);
    case 'class-ended':
      return c.json(classEndedError(outcome.endDate), 400);
    case 'class-inactive':
      return c.json(CLASS_INACTIVE_ERROR, 400);
    case 'course-not-found':
      return c.json({ error: '找不到這個課程', code: 'COURSE_NOT_FOUND' }, 404);
    case 'over-quota':
      return c.json(
        {
          error: `這個班滿了（上限 ${outcome.quota} 人、已報 ${outcome.currentActive} 人），換一個班或先排候補`,
          code: 'OVER_QUOTA',
        },
        400,
      );
    case 'invalid-fee-template':
      return c.json(
        { error: '費用方案不存在、已停用或計費方式不符', code: 'INVALID_FEE_TEMPLATE' },
        400,
      );
    case 'no-billing-period':
      return noBillingPeriodError(c, outcome);
    case 'zero-amount-note-required':
    case 'no-lessons-left':
      return batchPlanError(c, outcome);
    case 'finance-required':
      return freeNeedsFinance(c);
    default:
      // 剛建的學生、不改首期金額，不會發生（已在班上、改金額要原因）
      throw new Error(`enroll new student: ${outcome.status}`);
  }
}

// POST /api/parents
app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['Parents'],
    summary: '新增家長（同步建立 BA user）',
    request: {
      body: { content: { 'application/json': { schema: CreateParentSchema } } },
    },
    responses: {
      201: {
        description: '建立成功',
        content: {
          'application/json': {
            schema: z.object({
              data: ParentSchema,
              loginUrl: z.string().nullable(),
              /** #2899：新建的學生、報名開的第一張、試聽申請（沒有就 null） */
              newStudentId: z.string().nullable(),
              invoice: z
                .object({ invoiceNo: z.string().nullable(), amount: z.number() })
                .nullable(),
              trialRequestId: z.string().nullable(),
              /** 選了既有的學生、他已經在那班（#3762）：這次沒有重複報名、沒有開帳單 */
              alreadyEnrolled: z.boolean(),
            }),
          },
        },
      },
      400: {
        description:
          '資料驗證錯誤；受限管理員沒掛孩子（CHILDREN_REQUIRED，#2801）；新學生報名不成（OVER_QUOTA／INVALID_FEE_TEMPLATE／ZERO_AMOUNT_NOTE_REQUIRED，#2899）；選的學生不在同名名單裡（SAME_NAME_CHOICE_INVALID，#3762）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      403: {
        description: '要掛的孩子不在你的分校範圍內（#1843）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description:
          '要掛的孩子不屬於本機構（#1843）；報名的班、試聽的課程找不到或不在範圍內（#2899）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description:
          '重複帳號；NO_BILLING_PERIOD（#2899）；有同名的學生、還沒選（SAME_NAME_STUDENTS，帶名單）；選的學生已停用又要報名或試聽（SAME_NAME_STUDENT_INACTIVE，#3762）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const body = c.req.valid('json');

    /**
     * **受限管理員建家長一定要掛孩子（#2801，計畫席 12-07）。**
     *
     * 家長身上沒有分校，歸屬由孩子的報名決定（`lib/parent-campus-scope.ts`）。沒掛孩子的家長
     * 不在任何分校範圍內：受限管理員建完，清單看不到、點進去 403，連自己剛建的人都找不回來。
     * 所以對受限者：`studentIds` 必填（空的 400 `CHILDREN_REQUIRED`）；孩子要在範圍內由下面的
     * `checkChildren`（範圍外 403，#1843）擋。範圍內的孩子＝在他分校有報名，掛上之後家長就在範圍內。
     * 不受分校限制的人照舊可以建沒孩子的家長 —— 他看得到「孩子未報名」那群。
     */
    const scope = getCampusScope(c);
    /**
     * #2899：新學生剛建、沒報名＝不在任何分校，所以**只有報名到範圍內的班才算掛上範圍內的孩子**
     * （班的範圍由下面的試跑判）；試聽類轉入、單純新建學生，受限者還是要另掛一位範圍內既有孩子
     */
    // 選了同名名單裡的既有學生（#3762）：名單只列看得到的＝在範圍內有報名，算範圍內的孩子；不在名單裡下面會 400
    const pickedExisting = body.sameName !== undefined && body.sameName !== 'new';
    if (scope !== null && !body.studentIds?.length && !body.enroll && !pickedExisting) {
      return c.json(
        {
          error: body.newStudent
            ? '新學生報名後才算你的分校：先另外掛一位在你分校有報名的孩子，不然建完你找不回這位家長'
            : '你只看得到孩子在你分校有報名的家長，先掛上孩子才找得回來',
          code: 'CHILDREN_REQUIRED',
        },
        400,
      );
    }

    if (!body.email && !body.phone) {
      return c.json({ error: 'Email 或手機號碼至少填一個', code: 'EMAIL_OR_PHONE_REQUIRED' }, 400);
    }

    // 新增前先問（#3762）：帳號建了收不回，所以同名在建帳號前就問
    let existingStudentId: string | null = null;
    if (body.newStudent) {
      const samePool = getAuth(c).pool;
      if (!samePool) return c.json({ error: '建立家長失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
      const found = await findSameNameStudents(samePool, orgId, body.newStudent.name, scope);
      if (needsAsk(found, body.sameName)) return c.json(sameNameConflict(found), 409);
      if (pickedExisting) {
        const chosen = chosenStudent(found, body.sameName);
        if (!chosen)
          return c.json({ error: '選的學生不在同名名單裡', code: 'SAME_NAME_CHOICE_INVALID' }, 400);
        if (!chosen.isActive && (body.enroll || body.trial))
          return c.json(
            {
              error: '這位學生已停用，要報名或試聽請先到學生頁恢復。',
              code: 'SAME_NAME_STUDENT_INACTIVE',
            },
            409,
          );
        existingStudentId = chosen.studentId;
      }
    }

    // #2899：新學生、報名、試聽 —— 兩條建立路（新帳號、教職員設為家長）共用同一組
    const extra = {
      actorId: c.get('userId'),
      canSetPrice: hasPermission(c.get('permissions') ?? [], 'manage_finance'),
      relation: body.relation ?? null,
      newStudent: body.newStudent ?? null,
      existingStudentId,
      enroll: body.enroll ?? null,
      trial: body.trial ?? null,
      scope,
      today: getCurrentTaipeiDateString(),
    } satisfies Partial<ParentRowsInput>;
    // 名額、方案、期、0 元、班在範圍外 —— 帳號建了收不回，所以在建帳號前試跑（lib/parent-create.ts）
    if (body.enroll) {
      const pool = getAuth(c).pool;
      if (!pool) return c.json({ error: '建立家長失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
      const dry = await dryRunNewStudentEnroll(pool, {
        orgId,
        userId: '',
        name: '',
        notes: null,
        studentIds: [],
        ...extra,
      }).catch((err: unknown) => {
        console.error('[parents] 報名試跑失敗:', err);
        return null;
      });
      if (!dry) return c.json({ error: '建立家長失敗', code: 'SERVER_ERROR' }, 500);
      if (dry.status !== 'ok') return enrollFailureResponse(c, dry);
    }
    // 試聽的課程：本機構、範圍內（範圍外跟不存在一樣）
    if (body.trial) {
      const { data: course } = await supabase
        .from('courses')
        .select('id, campus_id')
        .eq('id', body.trial.courseId)
        .eq('org_id', orgId)
        .maybeSingle();
      const campusId = (course as { campus_id: string } | null)?.campus_id;
      if (!course || (scope !== null && !scope.includes(campusId ?? ''))) {
        return c.json({ error: '找不到這個課程', code: 'COURSE_NOT_FOUND' }, 404);
      }
      // 班已結束（#3367）、停用（#3487）也要在建帳號前擋；寫入的交易裡會再判一次
      if (body.trial.classId) {
        const { data: cls } = await supabase
          .from('classes')
          .select('end_date, is_active')
          .eq('id', body.trial.classId)
          .eq('course_id', body.trial.courseId)
          .eq('org_id', orgId)
          .maybeSingle();
        const klass = cls as { end_date: string | null; is_active: boolean } | null;
        const endDate = klass?.end_date;
        if (endDate && isClassEnded(endDate, extra.today)) {
          return c.json(classEndedError(endDate), 400);
        }
        if (klass?.is_active === false) return c.json(CLASS_INACTIVE_ERROR, 400);
      }
    }

    // #1844：Email／手機已經是某個帳號 —— 能不能把那位教職員設為家長（規格 parents.md 那張表）。
    // 查詢失敗時退回原本的行為：照常走 createUser，既有帳號由它回 409 DUPLICATE_*
    const existing = decideExistingAccount(
      await findExistingAccounts(supabase, orgId, { email: body.email, phone: body.phone }).catch(
        (err: unknown) => {
          console.error('[parents] 查既有帳號失敗，照舊建帳號:', err);
          return [];
        },
      ),
      { orgId, requesterUserId: c.get('userId'), permissions: c.get('permissions') ?? [] },
    );
    if (existing.kind === 'reject') {
      return c.json(
        {
          error: rejectMessage(existing.code, existing.details),
          code: existing.code,
          ...(existing.details ? { details: existing.details } : {}),
        },
        existing.status,
      );
    }
    if (existing.kind === 'link') {
      const { userId, staffName } = existing;
      if (!body.linkExistingUserId) {
        return c.json(
          {
            error: `這是 ${staffName}（教職員）的帳號，要把他設為家長嗎？`,
            code: 'STAFF_ACCOUNT_EXISTS',
            details: { userId, staffName },
          },
          409,
        );
      }
      if (body.linkExistingUserId !== userId) {
        return c.json({ error: '帳號資料已經變了，請重新送出', code: 'LINK_TARGET_CHANGED' }, 409);
      }
      const pool = getAuth(c).pool;
      if (!pool) return c.json({ error: '設為家長失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
      const out = await linkStaffAsParent(pool, {
        orgId,
        userId,
        name: staffName,
        notes: body.notes ?? null,
        studentIds: body.studentIds ?? [],
        ...extra,
      }).catch((err: unknown) => {
        console.error('[parents] 設為家長失敗:', err);
        return null;
      });
      if (!out) return c.json({ error: '設為家長失敗', code: 'LINK_PARENT_FAILED' }, 500);
      if (out.status === 'out-of-scope') {
        return c.json({ error: '有孩子不在你的分校範圍內', code: 'STUDENT_OUT_OF_SCOPE' }, 403);
      }
      if (out.status === 'student-not-found') {
        return c.json({ error: '有孩子不屬於本機構', code: 'STUDENT_NOT_FOUND' }, 404);
      }
      if (out.status === 'already-parent') {
        return c.json(
          { error: rejectMessage('PARENT_ALREADY_EXISTS'), code: 'PARENT_ALREADY_EXISTS' },
          409,
        );
      }
      if (out.status !== 'done') return enrollFailureResponse(c, out);

      const parentId = out.parent['id'] as string;
      logAudit(
        supabase,
        {
          orgId,
          userId: c.get('userId'),
          resourceType: 'parent',
          resourceId: parentId,
          resourceName: staffName,
          action: 'create',
          details: { linkedExistingUser: true },
        },
        waitUntilFrom(c),
      );
      return c.json(
        {
          data: toParentResponse(
            out.parent,
            new Set(body.studentIds ?? []).size + (out.newStudentId ? 1 : 0),
            { email: body.email ?? null, phone: body.phone ?? null },
          ),
          // 對方已經有帳號、平常怎麼登入就怎麼登入，不發新的登入連結
          loginUrl: null,
          newStudentId: out.newStudentId,
          invoice: out.invoice,
          trialRequestId: out.trialRequestId,
          alreadyEnrolled: out.alreadyEnrolled,
        },
        201,
      );
    }
    // 沒有既有帳號，卻帶著確認過的 id：那個帳號在兩次送出之間不見了（或 Email／手機改了）
    if (body.linkExistingUserId) {
      return c.json({ error: '帳號資料已經變了，請重新送出', code: 'LINK_TARGET_CHANGED' }, 409);
    }

    // #1843：孩子要屬於本 org、受限管理員還要在範圍內 —— 在建帳號之前驗，擋下來就什麼都沒建
    if (body.studentIds?.length) {
      const pool = getAuth(c).pool;
      if (!pool) return c.json({ error: '建立家長失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
      const check = await checkChildren(pool, orgId, getCampusScope(c), [
        ...new Set(body.studentIds),
      ]).catch(() => null);
      if (check === null)
        return c.json({ error: '建立家長失敗', code: 'CHECK_STUDENTS_FAILED' }, 500);
      // 別 org／不存在 404、範圍外 403 —— 同 studentWriteScope 的三態
      if (check !== 'ok') {
        return check === 'out-of-scope'
          ? c.json({ error: '有孩子不在你的分校範圍內', code: 'STUDENT_OUT_OF_SCOPE' }, 403)
          : c.json({ error: '有孩子不屬於本機構', code: 'STUDENT_NOT_FOUND' }, 404);
      }
    }

    const auth = getAuth(c);
    // **刻意不給 password**（Better Auth 的 createUser 明說不給就是「magic link 或
    // social login only user」）。給了會做一次 scrypt —— 那正是撞爆 Workers 10ms CPU 的東西。
    let createdUserId: string | null = null;

    const isPhoneOnly = !body.email && !!body.phone;
    const authEmail =
      body.email ?? generatePlaceholderEmail(body.phone!, c.env.PLACEHOLDER_EMAIL_DOMAIN);

    try {
      const newUser = await (auth.api as any).createUser({
        body: {
          name: body.name,
          email: authEmail,
          data: {
            ...(body.phone ? { phone: body.phone } : {}),
            ...(isPhoneOnly ? { username: body.phone } : {}),
          },
        },
        asResponse: false,
      });
      createdUserId = newUser.user.id;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isDuplicateEmailError(msg)) {
        return c.json({ error: 'Email 已被使用', code: 'DUPLICATE_EMAIL' }, 409);
      }
      if (isDuplicateUsernameError(msg)) {
        return c.json({ error: '此手機已被使用', code: 'DUPLICATE_PHONE' }, 409);
      }
      // Better Auth 撞到既有 email 回「User already exists」（#2924 S3 同一個洞）。只填手機時 email 是手機產生的佔位，
      // 撞到＝這支手機已經有帳號
      if (/user already exists/i.test(msg)) {
        return isPhoneOnly
          ? c.json({ error: '這支手機已經有帳號，換一支', code: 'DUPLICATE_PHONE' }, 409)
          : c.json({ error: '這個 Email 已經有帳號，換一個', code: 'DUPLICATE_EMAIL' }, 409);
      }
      console.error('[parents] 建立帳號失敗（非預期）:', error);
      return c.json({ error: msg || '建立帳號失敗', code: 'CREATE_AUTH_USER_FAILED' }, 400);
    }

    const rollback = async () => {
      if (!createdUserId) return;
      try {
        await auth.api.removeUser({ body: { userId: createdUserId }, asResponse: false });
      } catch (rollbackError) {
        console.error(`[parents] rollback 失敗，孤兒 ba_user=${createdUserId}:`, rollbackError);
      }
    };

    // 更新 orgId
    const { error: updateOrgError } = await supabase
      .from('ba_user')
      .update({ orgId })
      .eq('id', createdUserId);

    if (updateOrgError) {
      await rollback();
      return c.json({ error: updateOrgError.message, code: 'UPDATE_USER_ORG_FAILED' }, 400);
    }

    // 家長列、角色、新學生、關聯、報名＋第一張或試聽申請：一個交易（#2899；原本三個 PostgREST 請求）
    const pool = getAuth(c).pool;
    let written: Awaited<ReturnType<typeof writeParentRows>> | null = null;
    if (pool) {
      written = await withTx(pool, async (db) => {
        const r = await writeParentRows(db, {
          orgId,
          userId: createdUserId!,
          name: body.name,
          notes: body.notes ?? null,
          studentIds: [...new Set(body.studentIds ?? [])],
          ...extra,
        });
        if (r.status !== 'done') throw new ParentRowsAbort(r);
        return r;
      }).catch((err: unknown) => {
        if (err instanceof ParentRowsAbort) return err.outcome;
        console.error('[parents] 建立家長資料失敗:', err);
        return null;
      });
    }
    if (written?.status !== 'done') {
      await rollback();
      // 試跑過了還不成＝跟別人同時報滿（競態）；其餘照原本的錯誤
      return written
        ? enrollFailureResponse(c, written)
        : c.json({ error: '建立家長資料失敗', code: 'CREATE_PARENT_FAILED' }, 400);
    }
    const parentRow = written.parent;

    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'parent',
        resourceId: (parentRow as Record<string, unknown>)['id'] as string,
        resourceName: body.name,
        action: 'create',
      },
      waitUntilFrom(c),
    );

    return c.json(
      {
        // 回應是**建立後**的狀態（#1198）：ba_user 已經寫了 email／手機、關聯表已經寫了孩子。
        // 原本 `toParentResponse(row, 0)` 回 `phone: null`、`studentCount: 0`。
        // email 只回使用者填的那個 —— 只有手機時 ba_user 的 email 是佔位字串，不外露（同 GET）。
        data: toParentResponse(
          parentRow,
          new Set(body.studentIds ?? []).size + (written.newStudentId ? 1 : 0),
          { email: body.email ?? null, phone: body.phone ?? null },
        ),
        // 取代 initialPassword：櫃檯把它變成 QR 給家長當場掃
        loginUrl: await mintLoginLinkForRequest(c, authEmail),
        newStudentId: written.newStudentId,
        invoice: written.invoice,
        trialRequestId: written.trialRequestId,
        alreadyEnrolled: written.alreadyEnrolled,
      },
      201,
    );
  },
);

// GET /api/parents/:id
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}',
    tags: ['Parents'],
    summary: '取得家長詳情（含關聯學生）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      403: {
        description: '沒有權限存取這位家長（不在你的分校範圍內）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      200: {
        description: '家長詳情',
        content: { 'application/json': { schema: z.object({ data: ParentDetailSchema }) } },
      },
      404: { description: '家長不存在', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');

    // **#821：越權回 403，不默默回空** —— 跟既有的 `campusRequestGuard` 一致
    //（`isCampusAllowed` 檔頭：默默回空會讓越權嘗試看起來像「那個分校那天沒有人」）。
    // 判準與 `GET /` 共用同一支函式，不在這裡重算。
    if (!(await isParentWithinScope(supabase, getCampusScope(c), id))) {
      return c.json({ error: '沒有權限存取這位家長' }, 403);
    }

    const { data, error } = await supabase
      .from('parents')
      .select(
        `*, parent_student_relations(
          id, is_primary, relation,
          students(id, name, grade)
        )`,
      )
      .eq('id', id)
      .eq('org_id', orgId)
      .single();

    if (error || !data) {
      return c.json({ error: '家長不存在', code: 'NOT_FOUND' }, 404);
    }

    const row = data as Record<string, unknown>;
    const { data: baUserData } = await supabase
      .from('ba_user')
      .select('email, phone')
      .eq('id', row['user_id'] as string)
      .maybeSingle();
    const placeholderDomain = c.env.PLACEHOLDER_EMAIL_DOMAIN;
    const rawEmail = baUserData ? (baUserData.email as string | null) : null;
    const baUser = baUserData
      ? {
          email: isPlaceholderEmail(rawEmail, placeholderDomain) ? null : rawEmail,
          phone: baUserData.phone as string | null,
        }
      : undefined;
    const relations =
      (row['parent_student_relations'] as Array<{
        id: string;
        is_primary: boolean;
        relation: string | null;
        students: { id: string; name: string; grade: string } | null;
      }>) ?? [];

    const staff = (
      await staffIdentities(supabase, orgId, getCampusScope(c), [row['user_id'] as string])
    ).get(row['user_id'] as string);

    const students = relations
      .filter((r) => r.students)
      .map((r) => ({
        id: r.students!.id,
        name: r.students!.name,
        grade: r.students!.grade,
        relation: r.relation,
        isPrimary: r.is_primary,
      }));

    return c.json(
      {
        data: {
          ...toParentResponse(
            row,
            students.length,
            baUser,
            students.map((s) => s.name),
          ),
          students,
          staffId: staff?.id ?? null,
          staffInScope: staff?.inScope ?? false,
        },
      },
      200,
    );
  },
);

// PUT /api/parents/:id
app.openapi(
  createRoute({
    method: 'put',
    path: '/{id}',
    tags: ['Parents'],
    summary: '更新家長基本資料 + 關聯學生',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: UpdateParentSchema } } },
    },
    responses: {
      403: {
        description: '沒有權限存取這位家長（不在你的分校範圍內）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      200: {
        description: '更新成功',
        content: { 'application/json': { schema: z.object({ data: ParentSchema }) } },
      },
      400: {
        description: '更新失敗；受限管理員改完範圍內一個孩子都不剩（CHILDREN_REQUIRED，#2801）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '家長不存在，或要掛的孩子不屬於本機構',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');

    // **#821：越權回 403，不默默回空** —— 跟既有的 `campusRequestGuard` 一致
    //（`isCampusAllowed` 檔頭：默默回空會讓越權嘗試看起來像「那個分校那天沒有人」）。
    // 判準與 `GET /` 共用同一支函式，不在這裡重算。
    if (!(await isParentWithinScope(supabase, getCampusScope(c), id))) {
      return c.json({ error: '沒有權限存取這位家長' }, 403);
    }
    const body = c.req.valid('json');

    // 確認家長存在
    const { data: existing, error: fetchError } = await supabase
      .from('parents')
      .select('*')
      .eq('id', id)
      .eq('org_id', orgId)
      .single();

    if (fetchError || !existing) {
      return c.json({ error: '家長不存在', code: 'NOT_FOUND' }, 404);
    }

    const existingRow = existing as Record<string, unknown>;

    // 改這位家長帳號的 Email／電話（#3705）。表單存檔會原樣帶回，真的改了才看：
    // - Email：登入連結認的帳號識別，跟產連結同一套判斷
    //   （`authorizeActingAs`：依角色要的權限、擁有者只有本人、權限比較、分校範圍）。
    // - 電話：不能拿來登入，是聯絡與識別資料；對象兼管理員時跟人員頁同一條（`checkStaffTarget`）。
    // 本人改自己、還沒有帳號的家長（只有 parents 列）不看。查詢失敗不等於「沒有角色」：丟給全域 onError（500），什麼都不寫。
    const targetUserId = existingRow['user_id'] as string | null;
    if (
      targetUserId &&
      targetUserId !== c.get('userId') &&
      (body.email !== undefined || body.phone !== undefined)
    ) {
      const [{ data: roleRows, error: roleError }, { data: account, error: accountError }] =
        await Promise.all([
          supabase.from('user_roles').select('role, permissions').eq('user_id', targetUserId),
          supabase.from('ba_user').select('email, phone').eq('id', targetUserId).maybeSingle(),
        ]);
      if (roleError || accountError) {
        throw new Error(`家長帳號讀取失敗：${(roleError ?? accountError)!.message}`);
      }
      const rows = (roleRows ?? []) as Array<{ role: string; permissions?: unknown }>;
      const current = (account ?? {}) as { email?: string | null; phone?: string | null };
      const emailChanged = body.email != null && body.email !== current.email;
      const phoneChanged =
        body.phone !== undefined && (body.phone ?? null) !== (current.phone ?? null);

      if (emailChanged) {
        const verdict = await authorizeActingAs(c, targetUserId, rows);
        if (!verdict.ok) {
          if (verdict.status === 500) {
            return c.json({ error: verdict.error, code: verdict.code }, 500);
          }
          return c.json({ error: verdict.error, code: verdict.code }, 403);
        }
      }
      const adminPermissions = rows.find((r) => r.role === 'admin')?.permissions;
      if (phoneChanged && rows.some((r) => r.role === 'admin')) {
        const verdict = checkStaffTarget({
          permissions: c.get('permissions') ?? [],
          requesterUserId: c.get('userId'),
          targetUserId,
          target: {
            roles: ['admin'],
            permissions: Array.isArray(adminPermissions) ? (adminPermissions as string[]) : [],
          },
        });
        if (!verdict.ok) return c.json({ error: verdict.message, code: verdict.code }, 403);
      }
    }

    // studentIds 全量替換（#1843）：一個交易、只動差集。**先做這一步** —— 孩子驗不過（別 org、
    // 範圍外）時整個請求擋下，名字、Email 都還沒改
    if (body.studentIds !== undefined) {
      const pool = getAuth(c).pool;
      if (!pool) return c.json({ error: '更新孩子失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
      const outcome = await replaceParentChildren(pool, {
        orgId,
        parentId: id,
        studentIds: body.studentIds,
        scope: getCampusScope(c),
      }).catch(() => null);
      if (outcome === null) {
        return c.json({ error: '更新孩子失敗', code: 'UPDATE_RELATIONS_FAILED' }, 500);
      }
      if (outcome.status === 'not-found') {
        return c.json({ error: '家長不存在', code: 'NOT_FOUND' }, 404);
      }
      // #2801：受限者把孩子拆到範圍內一個不剩 —— 同 POST，家長會掉出他的範圍
      if (outcome.status === 'children-required') {
        return c.json(
          {
            error: '你只看得到孩子在你分校有報名的家長，至少要留一位在你分校有報名的孩子',
            code: 'CHILDREN_REQUIRED',
          },
          400,
        );
      }
      if (outcome.status !== 'done') {
        return outcome.status === 'out-of-scope'
          ? c.json({ error: '有孩子不在你的分校範圍內', code: 'STUDENT_OUT_OF_SCOPE' }, 403)
          : c.json({ error: '有孩子不屬於本機構', code: 'STUDENT_NOT_FOUND' }, 404);
      }
    }

    // 更新 parents 表
    const updatePayload: Record<string, unknown> = {};
    if (body.name !== undefined) updatePayload['name'] = body.name;
    if (body.notes !== undefined) updatePayload['notes'] = body.notes;

    if (Object.keys(updatePayload).length > 0) {
      const { error: updateError } = await inOrg(
        supabase.from('parents').update(updatePayload).eq('id', id),
        orgId,
      );
      if (updateError) {
        return c.json({ error: updateError.message, code: 'UPDATE_PARENT_FAILED' }, 400);
      }
    }

    // 同步 ba_user email/username
    const userId = existingRow['user_id'] as string;

    if (body.email !== undefined && body.email !== null) {
      // 直接更新 ba_user email（best effort，忽略重複 email 錯誤）
      await supabase.from('ba_user').update({ email: body.email }).eq('id', userId);
    }

    if (body.phone !== undefined) {
      await supabase.from('ba_user').update({ phone: body.phone }).eq('id', userId);
    }

    // 讀取更新後的資料
    const { data: updatedRow, error: readError } = await supabase
      .from('parents')
      .select('*')
      .eq('id', id)
      .single();

    if (readError || !updatedRow) {
      return c.json({ error: '讀取更新後資料失敗', code: 'READ_AFTER_UPDATE_FAILED' }, 400);
    }

    // 計算 student count + 取得學生姓名
    const { data: updatedRels } = await supabase
      .from('parent_student_relations')
      .select('students(id, name)')
      .eq('parent_id', id);
    const updatedStudents = (updatedRels ?? []).flatMap((r: unknown) => {
      const students = (r as { students: Array<{ id: string; name: string }> }).students ?? [];
      return students;
    });

    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'parent',
        resourceId: id,
        resourceName: (updatedRow as Record<string, unknown>)['name'] as string,
        action: 'update',
      },
      waitUntilFrom(c),
    );

    return c.json(
      {
        data: toParentResponse(
          updatedRow as Record<string, unknown>,
          updatedStudents.length,
          undefined,
          updatedStudents.map((s) => s.name),
        ),
      },
      200,
    );
  },
);

// 原本這裡有 POST /{id}/reset-password（重設家長密碼、回傳新密碼）。
// 這個系統沒有密碼了 —— 替代品是 POST /api/login-links，產生一次性登入連結。
// 差別不只是換個做法：連結會過期、只能用一次，而密碼會被寫在便條紙上留著。

// PATCH /api/parents/:id/activate
app.openapi(
  createRoute({
    method: 'patch',
    path: '/{id}/activate',
    tags: ['Parents'],
    summary: '啟用家長帳號（inactive → active）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      403: {
        description: '沒有權限存取這位家長（不在你的分校範圍內）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      200: {
        description: '啟用成功',
        content: { 'application/json': { schema: z.object({ success: z.boolean() }) } },
      },
      400: { description: '啟用失敗', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '家長不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');

    // **#821：越權回 403，不默默回空** —— 跟既有的 `campusRequestGuard` 一致
    //（`isCampusAllowed` 檔頭：默默回空會讓越權嘗試看起來像「那個分校那天沒有人」）。
    // 判準與 `GET /` 共用同一支函式，不在這裡重算。
    if (!(await isParentWithinScope(supabase, getCampusScope(c), id))) {
      return c.json({ error: '沒有權限存取這位家長' }, 403);
    }

    const { data: parentRow, error: fetchError } = await supabase
      .from('parents')
      .select('user_id, name, status')
      .eq('id', id)
      .eq('org_id', orgId)
      .single();

    if (fetchError || !parentRow) {
      return c.json({ error: '家長不存在', code: 'NOT_FOUND' }, 404);
    }

    const { error: updateError } = await inOrg(
      supabase.from('parents').update({ status: 'active' }).eq('id', id),
      orgId,
    );

    if (updateError) {
      return c.json({ error: updateError.message, code: 'DB_ERROR' }, 500);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'parent',
        resourceId: id,
        resourceName: (parentRow as Record<string, unknown>)['name'] as string,
        action: 'activate',
      },
      waitUntilFrom(c),
    );

    return c.json({ success: true }, 200);
  },
);

// GET /api/parents/:id/deactivate-check
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/deactivate-check',
    tags: ['Parents'],
    summary: '停用／封存前先查：哪些還在上課的孩子會沒有家長收通知（只提醒，不擋；#3398）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '會沒有人收通知的孩子名字；沒有就是空陣列',
        content: {
          'application/json': {
            schema: z.object({ childrenWithoutReachableParent: z.array(z.string()) }),
          },
        },
      },
      403: {
        description: '不在分校範圍',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: { description: '家長不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');
    if (!(await isParentWithinScope(supabase, getCampusScope(c), id))) {
      return c.json({ error: '沒有權限存取這位家長' }, 403);
    }

    const { data, error } = await supabase
      .from('parents')
      .select(
        `status, parent_student_relations(students(name, enrollments(status, effective_to),
           parent_student_relations(parents(id, org_id, status))))`,
      )
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();
    if (error) return c.json({ error: '檢查失敗', code: 'DB_ERROR' }, 500);
    if (!data) return c.json({ error: '家長不存在', code: 'NOT_FOUND' }, 404);

    const parent = data as unknown as {
      status: string;
      parent_student_relations: {
        students: {
          name: string;
          enrollments: { status: string; effective_to: string | null }[];
          parent_student_relations: {
            parents: { id: string; org_id: string; status: string } | null;
          }[];
        } | null;
      }[];
    };
    const today = getCurrentTaipeiDateString();
    const names = parent.parent_student_relations.flatMap(({ students: child }) => {
      if (!child) return [];
      const inClass = child.enrollments.some((e) =>
        isCurrentEnrollment({ status: e.status, effectiveTo: e.effective_to }, today),
      );
      // 收得到＝本機構、啟用中（同停課／調課通知的收件人，`lib/notify-schedule.ts`）
      const reachable = child.parent_student_relations.some(
        ({ parents: p }) => p && p.id !== id && p.org_id === orgId && p.status === 'active',
      );
      return inClass && !reachable ? [child.name] : [];
    });
    // 已經停用的帳號本來就收不到，再封存不會少一個人收
    return c.json(
      { childrenWithoutReachableParent: parent.status === 'active' ? names.sort() : [] },
      200,
    );
  },
);

// PATCH /api/parents/:id/deactivate
app.openapi(
  createRoute({
    method: 'patch',
    path: '/{id}/deactivate',
    tags: ['Parents'],
    summary: '停用家長帳號（active → inactive）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      403: {
        description: '沒有權限存取這位家長（不在你的分校範圍內）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      200: {
        description: '停用成功',
        content: { 'application/json': { schema: z.object({ success: z.boolean() }) } },
      },
      400: { description: '停用失敗', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '家長不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');

    // **#821：越權回 403，不默默回空** —— 跟既有的 `campusRequestGuard` 一致
    //（`isCampusAllowed` 檔頭：默默回空會讓越權嘗試看起來像「那個分校那天沒有人」）。
    // 判準與 `GET /` 共用同一支函式，不在這裡重算。
    if (!(await isParentWithinScope(supabase, getCampusScope(c), id))) {
      return c.json({ error: '沒有權限存取這位家長' }, 403);
    }

    const { data: parentRow, error: fetchError } = await supabase
      .from('parents')
      .select('user_id, name')
      .eq('id', id)
      .eq('org_id', orgId)
      .single();

    if (fetchError || !parentRow) {
      return c.json({ error: '家長不存在', code: 'NOT_FOUND' }, 404);
    }

    const { error: updateError } = await inOrg(
      supabase.from('parents').update({ status: 'inactive' }).eq('id', id),
      orgId,
    );

    if (updateError) {
      return c.json({ error: updateError.message, code: 'DB_ERROR' }, 500);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'parent',
        resourceId: id,
        resourceName: (parentRow as Record<string, unknown>)['name'] as string,
        action: 'deactivate',
      },
      waitUntilFrom(c),
    );

    return c.json({ success: true }, 200);
  },
);

// PATCH /api/parents/:id/archive
app.openapi(
  createRoute({
    method: 'patch',
    path: '/{id}/archive',
    tags: ['Parents'],
    summary: '封存家長帳號（單向，無法透過 API 解除）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      403: {
        description: '沒有權限存取這位家長（不在你的分校範圍內）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      200: {
        description: '封存成功',
        content: { 'application/json': { schema: z.object({ success: z.boolean() }) } },
      },
      400: { description: '封存失敗', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '家長不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');

    // **#821：越權回 403，不默默回空** —— 跟既有的 `campusRequestGuard` 一致
    //（`isCampusAllowed` 檔頭：默默回空會讓越權嘗試看起來像「那個分校那天沒有人」）。
    // 判準與 `GET /` 共用同一支函式，不在這裡重算。
    if (!(await isParentWithinScope(supabase, getCampusScope(c), id))) {
      return c.json({ error: '沒有權限存取這位家長' }, 403);
    }

    const { data: parentRow, error: fetchError } = await supabase
      .from('parents')
      .select('user_id, name, status')
      .eq('id', id)
      .eq('org_id', orgId)
      .single();

    if (fetchError || !parentRow) {
      return c.json({ error: '家長不存在', code: 'NOT_FOUND' }, 404);
    }

    const currentStatus = (parentRow as Record<string, unknown>)['status'] as string;
    if (currentStatus === 'archived') {
      return c.json({ error: '家長已封存', code: 'ALREADY_ARCHIVED' }, 400);
    }

    const { error: updateError } = await inOrg(
      supabase.from('parents').update({ status: 'archived' }).eq('id', id),
      orgId,
    );

    if (updateError) {
      return c.json({ error: updateError.message, code: 'DB_ERROR' }, 500);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'parent',
        resourceId: id,
        resourceName: (parentRow as Record<string, unknown>)['name'] as string,
        action: 'archive',
      },
      waitUntilFrom(c),
    );

    return c.json({ success: true }, 200);
  },
);

// ============================================================
// POST /api/parents/batch-check
// ============================================================

const BatchCheckRowSchema = z
  .object({
    parentName: z.string().min(1).max(100),
    parentPhone: z.string().optional(),
    parentEmail: z.string().optional(),
    studentName: z.string().max(50).optional(), // optional: skip student check if absent
    // 檔內比對用（#3301）
    rowNumber: z.number().int().min(1).optional(),
    studentGrade: z.string().max(20).optional(),
    studentSchool: z.string().max(100).optional(),
    studentBirthday: z.string().date().optional(),
    studentGender: z.string().max(20).optional(),
  })
  .openapi('BatchCheckRow');

const BatchCheckBodySchema = z
  .object({
    rows: z.array(BatchCheckRowSchema).min(1).max(500),
  })
  .openapi('BatchCheckBody');

const BatchCheckWarningSchema = z
  .object({
    rowIndex: z.number().int().min(0),
    type: z.enum([
      'same_name_exists',
      'student_already_exists',
      'merging_with_existing',
      'duplicate_in_file',
    ]),
    message: z.string(),
  })
  .openapi('BatchCheckWarning');

const BatchCheckErrorSchema = z
  .object({
    rowIndex: z.number().int().min(0),
    type: z.enum([
      'student_already_exists',
      'contact_belongs_to_another_parent',
      'student_data_conflict',
    ]),
    message: z.string(),
  })
  .openapi('BatchCheckError');

const SameNameCandidateSchema = z.object({
  studentId: z.string(),
  name: z.string(),
  grade: z.string(),
  schoolName: z.string().nullable(),
  parentNames: z.array(z.string()),
  birthday: z.string().nullable(),
  isActive: z.boolean(),
});

const BatchCheckResponseSchema = z
  .object({
    warnings: z.array(BatchCheckWarningSchema),
    errors: z.array(BatchCheckErrorSchema),
    /**
     * 孩子跟系統裡的學生同名的列（#3762），匯入時每列都要帶選擇。`existingChildId`＝這列會併進的既有家長
     * 本來就有的那位同名孩子（畫面直接當「就是這位」，不用再問）
     */
    sameName: z.array(
      z.object({
        rowIndex: z.number().int().min(0),
        students: z.array(SameNameCandidateSchema),
        hiddenElsewhere: z.boolean(),
        existingChildId: z.string().nullable(),
      }),
    ),
  })
  .openapi('BatchCheckResponse');

app.openapi(
  createRoute({
    method: 'post',
    path: '/batch-check',
    tags: ['Parents'],
    summary: '批次匯入前 DB 同名衝突預檢（僅讀取）',
    middleware: [requireAdminMiddleware] as const,
    request: {
      body: { content: { 'application/json': { schema: BatchCheckBodySchema } } },
    },
    responses: {
      200: {
        description: '預檢結果（warnings 為空代表無衝突）',
        content: { 'application/json': { schema: BatchCheckResponseSchema } },
      },
      400: {
        description: '請求格式錯誤',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      403: { description: '權限不足', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { rows } = c.req.valid('json');
    const placeholderDomain = c.env.PLACEHOLDER_EMAIL_DOMAIN ?? 'phone.internal';

    /**
     * **#821 第 8 項（C 案）：這支端點要套範圍，但警告不能整個消失。**
     *
     * 它原本回「系統已有同名家長『X』」——對受限管理員洩漏別校家長的姓名。
     * 三個選項的權衡：
     *
     * - **A 套範圍**（警告整個消失）→ 跨分校重複家長變得**建得出來且零訊號**
     * - **B 不套** → 就是 #816 認定的那種洩漏
     * - **C 套範圍 ＋ 不含姓名的警告** ← 計畫席裁定
     *
     * C 有兩半，兩半都必要：
     *
     * 1. **範圍外的同名家長不能當 `mergeTarget`** —— 否則這支說「可以合併」而
     *    `batch-import` 會擋，**兩支端點對同一筆資料給出相反的答案**
     * 2. 那則警告**不含姓名**（防重複成立、不洩漏也成立）
     */
    const scopedParentIds = await resolveScopedParentIds(supabase, getCampusScope(c));
    const isInScope = (parentId: string) =>
      scopedParentIds === null || scopedParentIds.includes(parentId);

    // Step 1: 收集不重複的正規化姓名
    const nameMap = new Map<string, number[]>(); // normalizedName -> rowIndexes
    for (let i = 0; i < rows.length; i++) {
      const normalized = normalizeName(rows[i].parentName);
      if (!normalized) continue;
      const bucket = nameMap.get(normalized) ?? [];
      bucket.push(i);
      nameMap.set(normalized, bucket);
    }

    if (nameMap.size === 0) {
      return c.json({ warnings: [], errors: [] }, 200);
    }

    // Step 2: 查詢 DB 同名家長（ilike 縮小範圍，JS 端精確比對）
    // 姓名照 URL 編碼後的長度分段（#2232：中文名一字 9 bytes，整串一百多列就 414）
    const namesToQuery = Array.from(nameMap.keys());
    const { data: dbParents, error: parentsError } = await inChunks<{
      id: string;
      name: string;
      user_id: string;
    }>(
      namesToQuery,
      (part) =>
        supabase
          .from('parents')
          .select('id, name, user_id')
          .eq('org_id', orgId)
          .or(part.map((n) => `name.ilike."${n.replace(/"/g, '\\"')}"`).join(',')),
      chunkByUrlLength(namesToQuery),
    );

    if (parentsError || !dbParents) {
      console.error('[batch-check] Step2 query parents failed:', parentsError);
      return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
    }

    // #2525：查不到同名家長**不能提早回空** —— 原本在這裡 return，Step 5 的電話／Email 反查就不跑，
    // 「新名字＋別人已經在用的電話」預檢說沒問題、要到真的匯入才失敗。沒有同名家長時 Step 3／3.5 的
    // `inChunks` 收到空陣列一支都不查、Step 4 比不到任何人，自然空轉
    // Step 3: 查詢每個 DB 家長的聯絡資訊
    const userIds = dbParents.map((p: { user_id: string }) => p.user_id);
    const { data: baUsers, error: baUsersError } = await inChunks(userIds, (part) =>
      supabase.from('ba_user').select('id, phone, email').in('id', part),
    );
    // 讀不到聯絡資訊就回錯：吞掉會讓「電話／Email 已屬於別的家長」的檢查無聲失效（#2232）
    if (baUsersError) {
      console.error('[batch-check] Step3 query ba_user failed:', baUsersError);
      return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
    }

    const userContactMap = new Map<string, { phone: string | null; email: string | null }>();
    for (const u of (baUsers ?? []) as Array<{
      id: string;
      phone: string | null;
      email: string | null;
    }>) {
      userContactMap.set(u.id, {
        phone: u.phone ?? null,
        email: isPlaceholderEmail(u.email, placeholderDomain) ? null : (u.email ?? null),
      });
    }

    // Step 3.5: 預載所有 dbParent 的學生名稱（批次查詢，避免 N+1）
    const allDbParentIds = (dbParents as Array<{ id: string }>).map((p) => p.id);
    const { data: allRelData, error: allRelError } = await inChunks(allDbParentIds, (part) =>
      supabase
        .from('parent_student_relations')
        .select('parent_id, student_id')
        .in('parent_id', part),
    );

    if (allRelError || !allRelData) {
      console.error('[batch-check] Step3.5 query parent_student_relations failed:', allRelError);
      return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
    }

    const allStudentIds = [
      ...new Set((allRelData ?? []).map((r: { student_id: string }) => r.student_id)),
    ];
    const parentStudentNamesMap = new Map<string, Set<string>>(); // parentId -> Set<normalizedStudentName>

    if (allStudentIds.length > 0) {
      const { data: allStudents, error: allStudentsError } = await inChunks(allStudentIds, (part) =>
        supabase.from('students').select('id, name').in('id', part),
      );

      if (allStudentsError || !allStudents) {
        console.error('[batch-check] Step3.5 query students failed:', allStudentsError);
        return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
      }

      const studentNameById = new Map<string, string>();
      for (const s of (allStudents ?? []) as Array<{ id: string; name: string }>) {
        studentNameById.set(s.id, s.name.trim().toLowerCase());
      }

      for (const rel of (allRelData ?? []) as Array<{ parent_id: string; student_id: string }>) {
        const sName = studentNameById.get(rel.student_id);
        if (!sName) continue;
        const bucket = parentStudentNamesMap.get(rel.parent_id) ?? new Set<string>();
        bucket.add(sName);
        parentStudentNamesMap.set(rel.parent_id, bucket);
      }
    }

    // Step 4: 比對每個匯入行
    const mergeTargetOf = new Map<number, string>();
    const warnings: Array<{
      rowIndex: number;
      type: z.infer<typeof BatchCheckWarningSchema>['type'];
      message: string;
    }> = [];
    // 檔內列跟列先比（#3301），跟 batch-import 同一套
    const inFile = checkRowsInFile(rows);
    const errors: ImportRowError[] = [...inFile.errors];
    for (const [i, first] of inFile.duplicateOf) {
      warnings.push({
        rowIndex: i,
        type: 'duplicate_in_file',
        message: `跟第 ${rowNumberOf(rows, first)} 列重複，只會匯入一次`,
      });
    }

    for (const [normalizedName, rowIndexes] of nameMap.entries()) {
      const matchingDbParents = (
        dbParents as Array<{ id: string; name: string; user_id: string }>
      ).filter((p) => normalizeName(p.name) === normalizedName);
      if (matchingDbParents.length === 0) continue;

      for (const rowIndex of rowIndexes) {
        const row = rows[rowIndex];
        const importPhone = (row.parentPhone ?? '').trim();
        const importEmail = (row.parentEmail ?? '').trim().toLowerCase();

        // 找第一個可合併的 DB 家長（phone 或 email 任一匹配）
        const mergeTarget = matchingDbParents.find((p) => {
          // 範圍外的家長不可合併（#821 C 案的第 1 半）——
          // 合併的下一步是 `batch-import`，而它對範圍外的家長會讓該筆失敗
          if (!isInScope(p.id)) return false;
          const contact = userContactMap.get(p.user_id);
          if (!contact) return false;
          const phoneMatch = importPhone && contact.phone && importPhone === contact.phone;
          const emailMatch =
            importEmail && contact.email && importEmail === contact.email.toLowerCase();
          return !!(phoneMatch || emailMatch);
        });

        if (!mergeTarget) {
          // canMerge = false → 同名不同聯絡，**或**同名家長全都在範圍外（#821 C 案）
          const namedTarget = matchingDbParents.find((p) => isInScope(p.id));
          warnings.push({
            rowIndex,
            type: 'same_name_exists',
            // **範圍內的才具名** —— 「請確認是否為不同人」需要知道是誰才做得到；
            // 範圍外的只說「有」不說「是誰」：重複防得住，姓名不外流。
            message: namedTarget
              ? `系統已有同名家長「${namedTarget.name}」，請確認是否為不同人`
              : '系統中已有同名家長，請洽總管理者確認',
          });
          continue;
        }

        mergeTargetOf.set(rowIndex, mergeTarget.id);
        // canMerge = true → 查重複學生
        const importStudentName = (row.studentName ?? '').trim().toLowerCase();

        if (importStudentName) {
          // 使用 Step 3.5 預載的 Map，O(1) 查詢，無 N+1 問題
          const isDuplicateStudent =
            parentStudentNamesMap.get(mergeTarget.id)?.has(importStudentName) ?? false;

          if (isDuplicateStudent) {
            warnings.push({
              rowIndex,
              type: 'student_already_exists',
              message: `家長「${row.parentName.trim()}」及其學生「${row.studentName!.trim()}」皆已存在於系統，無需重複匯入`,
            });
            continue;
          }
        }

        // canMerge = true + 無重複學生
        warnings.push({
          rowIndex,
          type: 'merging_with_existing',
          message: '此家長已存在於系統，匯入將合併至現有帳號',
        });
      }
    }

    // Step 5: 反向查詢 — 電話/Email 是否已屬於「不同名」的家長（跟 batch-import 同一支，#3301）
    const contacts = await contactConflicts(supabase, orgId, rows, isInScope, placeholderDomain);
    if (!contacts) return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
    const flagged = new Set(errors.map((e) => e.rowIndex));
    errors.push(...contacts.filter((e) => !flagged.has(e.rowIndex)));

    // Step 6（#3762）：孩子同名 —— 跟匯入時同一套（去空白、含停用、受限只列看得到的）
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '伺服器錯誤', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const sameName: Array<z.infer<typeof BatchCheckResponseSchema>['sameName'][number]> = [];
    for (const [i, row] of rows.entries()) {
      if (!row.studentName?.trim() || inFile.duplicateOf.has(i)) continue;
      const found = await findSameNameStudents(pool, orgId, row.studentName, getCampusScope(c));
      if (!needsAsk(found, undefined)) continue;
      const target = mergeTargetOf.get(i);
      const { rows: mine } = target
        ? await pool.query(
            'select student_id from public.parent_student_relations where parent_id = $1 and student_id = any($2::uuid[])',
            [target, found.students.map((s) => s.studentId)],
          )
        : { rows: [] };
      const existingChildId = (mine as Array<{ student_id: string }>)[0]?.student_id ?? null;
      sameName.push({
        rowIndex: i,
        existingChildId,
        students: found.students.map((st) => ({ ...st, parentNames: [...st.parentNames] })),
        hiddenElsewhere: found.hiddenElsewhere,
      });
    }

    return c.json({ warnings, errors, sameName }, 200);
  },
);

/**
 * 電話／Email 已經是系統裡**不同名**家長的列。預檢與匯入共用（#3301：原本只有預檢擋，直接打匯入 API
 * 會把孩子掛到別人名下）。讀不到回 null —— 不能當成沒有衝突。
 */
/** 這幾位學生裡，有沒有人已經是「電話或 Email 跟這列一樣的家長」的孩子（#3762：重匯同一份檔不用再問） */
async function isChildOfContact(
  pool: Pool,
  orgId: string,
  studentIds: string[],
  row: { parentPhone?: string; parentEmail?: string },
): Promise<boolean> {
  const phone = (row.parentPhone ?? '').trim();
  const email = (row.parentEmail ?? '').trim().toLowerCase();
  if (!studentIds.length || (!phone && !email)) return false;
  const { rows } = await pool.query(
    `select 1 from public.parent_student_relations psr
       join public.parents p on p.id = psr.parent_id and p.org_id = $1
       join public.ba_user u on u.id = p.user_id
      where psr.student_id = any($2::uuid[])
        and (($3::text <> '' and (u.phone = $3 or u.username = $3))
          or ($4::text <> '' and lower(u.email) = $4))
      limit 1`,
    [orgId, studentIds, phone, email],
  );
  return rows.length > 0;
}

async function contactConflicts(
  supabase: AppEnv['Variables']['supabase'],
  orgId: string,
  rows: readonly ImportRow[],
  isInScope: (parentId: string) => boolean,
  placeholderDomain: string,
): Promise<ImportRowError[] | null> {
  const errors: ImportRowError[] = [];
  const phoneRowMap = new Map<string, number[]>();
  const emailRowMap = new Map<string, number[]>();

  for (let i = 0; i < rows.length; i++) {
    const phone = (rows[i].parentPhone ?? '').trim();
    const email = (rows[i].parentEmail ?? '').trim().toLowerCase();
    if (phone) {
      const b = phoneRowMap.get(phone) ?? [];
      b.push(i);
      phoneRowMap.set(phone, b);
    }
    if (email) {
      const b = emailRowMap.get(email) ?? [];
      b.push(i);
      emailRowMap.set(email, b);
    }
  }

  const contactOrParts: string[] = [];
  for (const phone of phoneRowMap.keys()) {
    contactOrParts.push(buildPostgrestEq('phone', phone));
    contactOrParts.push(buildPostgrestEq('username', phone));
  }
  for (const email of emailRowMap.keys()) {
    contactOrParts.push(buildPostgrestEq('email', email));
  }

  if (contactOrParts.length > 0) {
    const { data: contactMatches, error: contactMatchesError } = await inChunks<{ id: string }>(
      contactOrParts,
      (part) => supabase.from('ba_user').select('id, phone, email, username').or(part.join(',')),
      chunkByUrlLength(contactOrParts),
    );

    if (contactMatchesError || !contactMatches) {
      console.error('[contact-conflicts] query ba_user contacts failed:', contactMatchesError);
      return null;
    }

    if (contactMatches.length > 0) {
      const matchedUserIds = [...new Set(contactMatches.map((u) => u.id))];
      const { data: contactParents, error: contactParentsError } = await inChunks(
        matchedUserIds,
        (part) =>
          supabase
            .from('parents')
            .select('id, name, user_id')
            .eq('org_id', orgId)
            .in('user_id', part),
      );
      if (contactParentsError) {
        console.error('[contact-conflicts] query parents failed:', contactParentsError);
        return null;
      }

      const userIdToParent = new Map<string, { id: string; name: string }>();
      for (const p of (contactParents ?? []) as Array<{
        id: string;
        user_id: string;
        name: string;
      }>) {
        userIdToParent.set(p.user_id, { id: p.id, name: p.name.trim() });
      }

      const errorRowIndexSet = new Set<number>();
      for (const u of contactMatches as Array<{
        id: string;
        phone: string | null;
        email: string | null;
        username: string | null;
      }>) {
        const existing = userIdToParent.get(u.id);
        if (!existing) continue;
        const existingName = existing.name;

        const affectedIndexes = new Set<number>();
        if (u.phone) phoneRowMap.get(u.phone)?.forEach((i) => affectedIndexes.add(i));
        if (u.username) phoneRowMap.get(u.username)?.forEach((i) => affectedIndexes.add(i));
        if (u.email && !isPlaceholderEmail(u.email, placeholderDomain)) {
          emailRowMap.get(u.email.toLowerCase())?.forEach((i) => affectedIndexes.add(i));
        }

        for (const rowIndex of affectedIndexes) {
          const importName = rows[rowIndex].parentName.trim();
          if (normalizeName(importName) === normalizeName(existingName)) continue; // 同名 → Step 4 已處理
          if (errorRowIndexSet.has(rowIndex)) continue;
          // #2493 R10：電話／Email 反查到的家長在範圍外 → 照樣擋（帳號就是那一位），但**不帶姓名**
          //（同 Step 4 的 C：防重複成立、不洩漏也成立）
          errors.push({
            rowIndex,
            type: 'contact_belongs_to_another_parent',
            message: isInScope(existing.id)
              ? `此電話／Email 已屬於家長「${existingName}」，無法建立為「${importName}」`
              : `此電話／Email 已屬於一位不在你分校範圍內的家長，無法建立為「${importName}」`,
          });
          errorRowIndexSet.add(rowIndex);
        }
      }
    }
  }

  return errors;
}

/** 建一位學生＋掛到家長（主要聯絡人），在呼叫端的交易裡 */
async function insertStudentWithParent(
  db: PoolClient,
  orgId: string,
  parentId: string,
  row: z.infer<typeof BatchImportRowSchema>,
  schoolId: string | null,
): Promise<string> {
  const id = await insertStudent(db, orgId, row, schoolId);
  await db.query(
    `INSERT INTO parent_student_relations (parent_id, student_id, is_primary, relation)
     VALUES ($1, $2, true, NULL)`,
    [parentId, id],
  );
  return id;
}

async function insertStudent(
  db: PoolClient,
  orgId: string,
  row: z.infer<typeof BatchImportRowSchema>,
  schoolId: string | null,
): Promise<string> {
  const { rows: created } = await db.query<{ id: string }>(
    `INSERT INTO students (org_id, name, grade, school_id, birthday, gender, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, true) RETURNING id`,
    [
      orgId,
      row.studentName,
      row.studentGrade,
      schoolId,
      row.studentBirthday ?? null,
      row.studentGender ?? null,
    ],
  );
  return created[0]!.id;
}

/** 匯入時批次報名不成（#2849）；跟建家長的 `enrollFailureResponse`（#2899）是不同的失敗型別 */
type BatchEnrollFailure = Exclude<BatchFirstInvoiceOutcome, { status: 'done' }>;

function batchEnrollFailureResponse(c: Context<AppEnv>, outcome: BatchEnrollFailure) {
  switch (outcome.status) {
    case 'not-found':
      return c.json({ error: '找不到這個班', code: 'CLASS_NOT_FOUND' }, 404);
    case 'class-ended':
      return c.json(classEndedError(outcome.endDate), 400);
    case 'class-inactive':
      return c.json(CLASS_INACTIVE_ERROR, 400);
    case 'over-quota':
      return c.json(
        {
          error: `班級名額不夠：上限 ${outcome.quota} 人、已報 ${outcome.currentActive} 人、這次 ${outcome.adding} 人`,
          code: 'OVER_QUOTA',
        },
        400,
      );
    case 'finance-required':
      return freeNeedsFinance(c);
    default:
      return batchPlanError(c, outcome);
  }
}

// ============================================================
// POST /api/parents/batch-import
// ============================================================

const BatchImportRowSchema = z
  .object({
    parentName: z.string().min(1).max(100),
    parentPhone: z.string().max(20).optional(),
    parentEmail: z.string().email().optional(),
    parentNotes: z.string().max(2000).optional(),
    studentName: z.string().min(1).max(50),
    studentGrade: z.enum(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'J1', 'J2', 'J3', 'S1', 'S2', 'S3']),
    studentSchool: z.string().min(1).max(100),
    studentBirthday: z.string().date().optional(),
    studentGender: z.enum(['male', 'female', 'prefer_not_to_say']).optional(),
    /** 畫面上的序號，錯誤訊息用（#3301） */
    rowNumber: z.number().int().min(1).optional(),
    /** 孩子有同名時的選擇（#3762）：`"new"` 照建；`{ studentId }` 掛到名單裡這位，不建、不報名、不開帳單 */
    sameName: z.union([z.literal('new'), z.object({ studentId: DbUuidSchema })]).optional(),
  })
  .openapi('BatchImportRow');

/**
 * 匯入時順便報名到一個班（#2849）：每位**新建的孩子**報名並開第一張，整批一個方案、照方案價或整批不收費
 * （同批次報名 #2870、#3592）。**受分校限制的人必填**：孩子沒報名就不屬於任何分校，受限者匯入完自己找不回來
 */
const BatchImportEnrollSchema = z
  .object({ classId: DbUuidSchema, ...BatchPlanFields })
  .superRefine(checkBatchPlan)
  .openapi('BatchImportEnroll');

const BatchImportBodySchema = z
  .object({
    rows: z.array(BatchImportRowSchema).min(1).max(500),
    enroll: BatchImportEnrollSchema.optional(),
  })
  .openapi('BatchImportBody');

const BatchImportResultItemSchema = z
  .object({
    rowIndex: z.number(),
    status: z.enum(['success', 'failed']),
    parentId: z.string().optional(),
    studentId: z.string().optional(),
    error: z.string().optional(),
    /** 掛到同名名單裡既有的學生（#3762）：沒建、沒報名、沒開帳單 */
    linkedExisting: z.boolean().optional(),
  })
  .openapi('BatchImportResultItem');

const BatchImportResponseSchema = z
  .object({
    parentsCreated: z.number(),
    studentsCreated: z.number(),
    /** 有帶 `enroll` 時：報名幾人（＝開幾張）、首期合計 */
    enrolledCount: z.number(),
    invoicedTotal: z.number(),
    results: z.array(BatchImportResultItemSchema),
  })
  .openapi('BatchImportResponse');

app.openapi(
  createRoute({
    method: 'post',
    path: '/batch-import',
    tags: ['Parents'],
    summary: '批次匯入家長與學生（Excel 批次建立）',
    middleware: [requireAdminMiddleware] as const,
    request: {
      body: { content: { 'application/json': { schema: BatchImportBodySchema } } },
    },
    responses: {
      200: {
        description: '批次匯入結果（部分失敗仍回傳 200）',
        content: { 'application/json': { schema: BatchImportResponseSchema } },
      },
      400: {
        description:
          '請求格式錯誤；IMPORT_ROWS_INVALID（同一位學生資料不同、電話是別的家長，帶列號，整批沒建）；CLASS_REQUIRED（受限者沒選班）；報名不成（OVER_QUOTA／INVALID_FEE_TEMPLATE／ZERO_AMOUNT_NOTE_REQUIRED）時整批沒建',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      403: { description: '權限不足', content: { 'application/json': { schema: ErrorSchema } } },
      404: {
        description: 'CLASS_NOT_FOUND（班不存在或不在範圍內）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description:
          'NO_BILLING_PERIOD：整批沒建；SAME_NAME_STUDENTS：有孩子同名還沒選（帶每列的名單，#3762），整批沒建',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const body = c.req.valid('json');
    const { rows, enroll } = body;
    const scope = getCampusScope(c);

    // #2849：受限者匯入的孩子一定要報名到他範圍內的班，否則匯入完自己看不到（家長、學生都不屬於任何分校）。
    // 班的範圍由下面的試跑驗（`batchEnrollInTx` 鎖班時判，範圍外跟不存在一樣，c1）
    if (scope !== null && !enroll) {
      return c.json(
        {
          error: '你只管部分分校：匯入時要選一個班，孩子報名後你才找得到他們',
          code: 'CLASS_REQUIRED',
        },
        400,
      );
    }
    // 檔內有錯誤列就整批不建，帶列號請人改檔（#3301）；重複列不處理，最後指到第一列那位學生
    const { duplicateOf, errors: inFileErrors } = checkRowsInFile(rows);
    const rowsInvalid = (errors: ImportRowError[]) =>
      c.json(
        {
          error:
            errors
              .slice(0, 5)
              .map((e) => `第 ${rowNumberOf(rows, e.rowIndex)} 列：${e.message}`)
              .join('；') + (errors.length > 5 ? `；另外還有 ${errors.length - 5} 列` : ''),
          code: 'IMPORT_ROWS_INVALID',
        },
        400,
      );
    if (inFileErrors.length > 0) return rowsInvalid(inFileErrors);
    const pool = getAuth(c).pool;
    const enrollInput = (studentIds: string[]) => ({
      orgId,
      userId: c.get('userId'),
      classId: enroll!.classId,
      scope,
      studentIds,
      billingMode: enroll!.billingMode,
      feeTemplateId: enroll!.feeTemplateId,
      effectiveFrom: getCurrentTaipeiDateString(),
      issuedAt: getCurrentTaipeiDateString(),
      sessionCount: enroll!.sessionCount ?? null,
      // 孩子是這次新建的，不會有先請好的假，不用補請假出勤
      freeReason: enroll!.freeReason,
      canSetPrice: hasPermission(c.get('permissions') ?? [], 'manage_finance'),
    });
    // 新增前先問（#3762）：建任何帳號之前，每列孩子有同名就要有選擇；選「就是這位」要在名單裡。
    // 連線池不在時不查：那樣每列建學生都會失敗（下面 Step 3），不會建出沒問過的學生
    const chosenByRow = new Map<number, string>();
    const unanswered: Array<{ rowIndex: number } & SameNameResult> = [];
    const badChoice: number[] = [];
    // ponytail: 一列一支查詢（500 列＝500 支）；慢了再改成整批姓名一次查
    for (const [i, row] of rows.entries()) {
      if (duplicateOf.has(i) || !pool) continue;
      const found = await findSameNameStudents(pool, orgId, row.studentName, scope);
      // 這列的電話／Email 對到的家長本來就有這位孩子：不用問，下面 Step 3 照舊略過（重匯同一份檔）
      if (
        needsAsk(found, row.sameName) &&
        !(await isChildOfContact(
          pool,
          orgId,
          found.students.map((st) => st.studentId),
          row,
        ))
      )
        unanswered.push({ rowIndex: i, ...found });
      else if (row.sameName !== undefined && row.sameName !== 'new') {
        const chosen = chosenStudent(found, row.sameName);
        if (chosen) chosenByRow.set(i, chosen.studentId);
        else badChoice.push(i);
      }
    }
    if (unanswered.length > 0)
      return c.json(
        {
          error: '有孩子跟系統裡的學生同名，請逐列確認是不是同一位。',
          code: 'SAME_NAME_STUDENTS',
          rows: unanswered,
        },
        409,
      );
    if (badChoice.length > 0)
      return c.json(
        {
          error: `第 ${badChoice.map((i) => rowNumberOf(rows, i)).join('、')} 列選的學生不在同名名單裡，請重新選`,
          code: 'SAME_NAME_CHOICE_INVALID',
        },
        400,
      );
    if (enroll) {
      if (!pool) return c.json({ error: '伺服器錯誤', code: 'DB_POOL_UNAVAILABLE' }, 500);
      /**
       * **報名試跑，在建任何家長帳號之前**：名額、方案、期、0 元不符要整批不建 —— 但家長帳號建了就收不回
       * （`removeUser` 在本專案必定 403，見 `lib/orphan-auth-user.ts`），留下沒孩子的家長，受限者重匯會撞
       * 「不在範圍內」。所以用同一套開單算法在交易裡跑一次，再整個回滾（單號是計數表，回滾不跳號）。
       * ponytail: 名額用列數估（檔內重複列已扣掉；含系統裡已有、之後才失敗的列），少數情況會多擋；要精準得等 Step 3 再判
       */
      let dry: BatchFirstInvoiceOutcome;
      try {
        dry = await withTx(pool, async (db) => {
          const ids: string[] = [];
          for (const [i, row] of rows.entries()) {
            if (!duplicateOf.has(i) && !chosenByRow.has(i))
              ids.push(await insertStudent(db, orgId, row, null));
          }
          throw new BatchAbort(await batchEnrollInTx(db, enrollInput(ids)));
        });
      } catch (err) {
        if (!(err instanceof BatchAbort)) {
          console.error('[batch-import] 報名試跑失敗', err);
          return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
        }
        dry = err.outcome;
      }
      if (dry.status !== 'done') return batchEnrollFailureResponse(c, dry);
    }

    /**
     * **#821：這支端點不只建立新家長 —— 同名同聯絡時會 match 到既有家長，
     * 然後在那個家長底下建學生。** 所以受限管理員的匯入可以把學生掛到一位
     * 他看不到的別校家長底下，那是**寫入越權**。
     *
     * 在迴圈外算一次（不是每一筆各算一次）—— 50 列的匯入會變成 100 支查詢。
     * `null` = 不受分校限制。
     */
    const scopedParentIds = await resolveScopedParentIds(supabase, scope);
    // 建任何帳號之前先擋「電話是別人家長的」（#3301，跟預檢同一支）
    const contactErrors = await contactConflicts(
      supabase,
      orgId,
      rows,
      (id) => scopedParentIds === null || scopedParentIds.includes(id),
      c.env.PLACEHOLDER_EMAIL_DOMAIN ?? 'phone.internal',
    );
    if (!contactErrors) return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
    if (contactErrors.length > 0) return rowsInvalid(contactErrors);

    // 結果陣列
    const results: Array<{
      rowIndex: number;
      status: 'success' | 'failed';
      parentId?: string;
      studentId?: string;
      error?: string;
      linkedExisting?: boolean;
    }> = [];

    let parentsCreated = 0;
    let studentsCreated = 0;

    // ────────────────────────────────────────────────────────
    // Step 1：按 phone / email 分組，決定哪些 rows 共用同一家長
    // ────────────────────────────────────────────────────────
    type GroupKey = string; // normalize(phone) or normalize(email)
    // 對應 groupKey → rowIndexes
    const groupKeyToRowIndexes = new Map<GroupKey, number[]>();
    // rowIndex → groupKey（可能有多個 key 對到同一組，以第一個為主）
    const rowIndexToGroupKey = new Map<number, GroupKey>();

    // 先蒐集每個 row 的 normalize key（phone 優先，其次 email）
    for (let i = 0; i < rows.length; i++) {
      if (duplicateOf.has(i)) continue;
      const row = rows[i];
      const normalizedPhone = row.parentPhone ? row.parentPhone.trim().toLowerCase() : null;
      const normalizedEmail = row.parentEmail ? row.parentEmail.trim().toLowerCase() : null;
      const key: GroupKey | null = normalizedPhone ?? normalizedEmail ?? null;

      if (key) {
        const existing = groupKeyToRowIndexes.get(key);
        if (existing) {
          existing.push(i);
        } else {
          groupKeyToRowIndexes.set(key, [i]);
        }
        rowIndexToGroupKey.set(i, key);
      } else {
        // 沒有 phone 也沒有 email：無法建立家長帳號，直接失敗
        results.push({
          rowIndex: i,
          status: 'failed',
          error: 'parentPhone 或 parentEmail 至少填一個',
        });
      }
    }

    // ────────────────────────────────────────────────────────
    // Step 2：逐 group key 解析對應的「代表 row」（取第一個）
    //         並查找 / 建立家長帳號
    // ────────────────────────────────────────────────────────
    const groupKeyToParentId = new Map<GroupKey, string>();

    for (const [groupKey, rowIndexes] of groupKeyToRowIndexes) {
      const representativeRowIdx = rowIndexes[0];
      const representativeRow = rows[representativeRowIdx];

      let parentId: string | null = null;

      try {
        // 2a. 查 ba_user
        const normalizedPhone = representativeRow.parentPhone?.trim().toLowerCase() ?? null;
        const normalizedEmail = representativeRow.parentEmail?.trim().toLowerCase() ?? null;

        let baUserId: string | null = null;

        if (normalizedPhone || normalizedEmail) {
          const orParts: string[] = [];
          if (normalizedEmail) orParts.push(buildPostgrestEq('email', normalizedEmail));
          if (normalizedPhone) {
            orParts.push(buildPostgrestEq('phone', normalizedPhone));
            // phone-only 家長的 username 即為 phone，舊資料 phone 欄位可能為 null
            orParts.push(buildPostgrestEq('username', normalizedPhone));
          }

          const { data: baMatches } = await supabase
            .from('ba_user')
            .select('id')
            .or(orParts.join(','))
            .limit(1);

          if (baMatches && baMatches.length > 0) {
            baUserId = (baMatches[0] as { id: string }).id;
          }
        }

        // 2b. 若找到 baUserId，查 parents 表
        if (baUserId) {
          const { data: parentMatch } = await supabase
            .from('parents')
            .select('id, name')
            .eq('user_id', baUserId)
            .eq('org_id', orgId)
            .limit(1)
            .maybeSingle();

          if (parentMatch) {
            const existingName = (parentMatch as { id: string; name: string }).name.trim();
            const importedName = representativeRow.parentName.trim();
            const matchedParentId = (parentMatch as { id: string }).id;
            // **越權讓「這一筆」失敗，不是整批失敗**（#821）：批次匯入既有的語意
            // 是逐筆 `results.push({ status })`，整批擋掉會讓一個越權列把其餘
            // 合法的列一起關在外面。`throw` 走下面那個 catch 的逐筆標記路徑。
            // #2493 R10：範圍檢查排在「名字不符」之前，範圍外的訊息不帶姓名 —— 原本名字不符先擋，
            // 訊息就把範圍外家長的姓名帶出去了（用電話反查別校家長是誰）
            if (scopedParentIds && !scopedParentIds.includes(matchedParentId)) {
              throw new Error('此電話／Email 已屬於一位不在你分校範圍內的家長，無法匯入');
            }
            if (normalizeName(existingName) !== normalizeName(importedName)) {
              throw new Error(
                `此電話／Email 已屬於另一位家長「${existingName}」，無法建立為「${importedName}」`,
              );
            }
            parentId = matchedParentId;
          }
        }

        // 2c. 若無既有家長 → 建立新帳號
        if (!parentId) {
          const auth = getAuth(c);
          // 同上：不給密碼。批次一次建 50 個帳號，50 次 scrypt 一定超過 CPU 上限
          const isPhoneOnlyRow = !representativeRow.parentEmail && !!representativeRow.parentPhone;
          const rowAuthEmail =
            representativeRow.parentEmail ??
            generatePlaceholderEmail(
              representativeRow.parentPhone!,
              c.env.PLACEHOLDER_EMAIL_DOMAIN,
            );

          let createdUserId: string | null = null;
          try {
            const newUser = await (auth.api as any).createUser({
              body: {
                name: representativeRow.parentName,
                email: rowAuthEmail,
                data: {
                  ...(representativeRow.parentPhone
                    ? { phone: representativeRow.parentPhone }
                    : {}),
                  ...(isPhoneOnlyRow ? { username: representativeRow.parentPhone } : {}),
                },
              },
              asResponse: false,
            });
            createdUserId = newUser.user.id;
          } catch (authErr) {
            const msg = authErr instanceof Error ? authErr.message : String(authErr);
            // Better Auth 可能因為 duplicate 拋錯，嘗試再查一次
            if (
              isDuplicateEmailError(msg) ||
              isDuplicateUsernameError(msg) ||
              /user already exists/i.test(msg) // Better Auth 實際的說法（#2924 S3）
            ) {
              const orParts: string[] = [];
              // rowAuthEmail 涵蓋真實 email 或 placeholder（phone@phone.internal）
              orParts.push(buildPostgrestEq('email', rowAuthEmail));
              if (normalizedPhone) {
                orParts.push(buildPostgrestEq('phone', normalizedPhone));
                orParts.push(buildPostgrestEq('username', normalizedPhone));
              }

              if (orParts.length > 0) {
                const { data: retryMatches } = await supabase
                  .from('ba_user')
                  .select('id')
                  .or(orParts.join(','))
                  .limit(1);

                if (retryMatches && retryMatches.length > 0) {
                  const existingBaUserId = (retryMatches[0] as { id: string }).id;
                  const { data: retryParent } = await supabase
                    .from('parents')
                    .select('id, name')
                    .eq('user_id', existingBaUserId)
                    .eq('org_id', orgId)
                    .limit(1)
                    .maybeSingle();

                  if (retryParent) {
                    const existingName = (retryParent as { id: string; name: string }).name.trim();
                    const importedName = representativeRow.parentName.trim();
                    // #1845：同 2b —— 撞到的既有家長在範圍外，這一筆失敗（原本這條路沒驗）
                    // #2493 R10：同 2b，範圍先擋、範圍外不帶姓名
                    const retryParentId = (retryParent as { id: string }).id;
                    if (scopedParentIds && !scopedParentIds.includes(retryParentId)) {
                      throw new Error('此電話／Email 已屬於一位不在你分校範圍內的家長，無法匯入');
                    }
                    if (normalizeName(existingName) !== normalizeName(importedName)) {
                      throw new Error(
                        `此電話／Email 已屬於另一位家長「${existingName}」，無法建立為「${importedName}」`,
                      );
                    }
                    parentId = retryParentId;
                    groupKeyToParentId.set(groupKey, parentId);
                    continue;
                  }
                }
              }
            }
            throw authErr;
          }

          // 更新 orgId
          const { error: updateOrgError } = await supabase
            .from('ba_user')
            .update({ orgId })
            .eq('id', createdUserId);
          if (updateOrgError) {
            try {
              await auth.api.removeUser({ body: { userId: createdUserId! }, asResponse: false });
            } catch {
              // ignore rollback error
            }
            throw new Error('更新組織資訊失敗，已回滾帳號建立');
          }

          // INSERT parents
          const { data: newParentRow, error: insertParentError } = await supabase
            .from('parents')
            .insert({
              user_id: createdUserId,
              org_id: orgId,
              name: representativeRow.parentName,
              notes: representativeRow.parentNotes ?? null,
              status: 'active',
            })
            .select('id')
            .single();

          if (insertParentError || !newParentRow) {
            // 嘗試 rollback BA user
            try {
              await auth.api.removeUser({ body: { userId: createdUserId! }, asResponse: false });
            } catch {
              // ignore
            }
            throw new Error('建立家長資料失敗，請稍後再試');
          }

          parentId = (newParentRow as { id: string }).id;

          const { error: insertRoleError } = await insertParentRole(supabase, createdUserId!);

          if (insertRoleError) {
            await inOrg(supabase.from('parents').delete().eq('id', parentId), orgId);
            try {
              await auth.api.removeUser({ body: { userId: createdUserId! }, asResponse: false });
            } catch {
              // ignore
            }
            throw new Error('建立家長角色失敗，請稍後再試');
          }

          parentsCreated++;
        }

        groupKeyToParentId.set(groupKey, parentId);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(
          `[batch-import] Step2 failed for groupKey="${groupKey}" rowIndexes=${JSON.stringify(rowIndexes)}:`,
          errMsg,
          err,
        );
        // 將這個 group 內的所有 rows 標記為失敗
        for (const rowIdx of rowIndexes) {
          // 若該 rowIdx 還未被處理過（沒有 email/phone 缺少的錯誤）
          if (!results.find((r) => r.rowIndex === rowIdx)) {
            results.push({ rowIndex: rowIdx, status: 'failed', error: errMsg });
          }
        }
      }
    }

    // ────────────────────────────────────────────────────────
    // Step 3：逐 row 建立學生 + parent_student_relations
    // ────────────────────────────────────────────────────────

    // 預先整理所有 rows 的學校名稱 → school_id（不存在則建立）
    const uniqueSchoolNames = Array.from(
      new Set(rows.map((r) => r.studentSchool.trim()).filter(Boolean)),
    );
    const schoolIdByName = new Map<string, string>();
    if (uniqueSchoolNames.length > 0) {
      // 校名照 URL 長度分段（#2232）；讀不到不擋：下面的 upsert 照樣會建好或回傳既有的
      const { data: existingSchools } = await inChunks(
        uniqueSchoolNames,
        (part) => supabase.from('schools').select('id, name').eq('org_id', orgId).in('name', part),
        chunkByUrlLength(uniqueSchoolNames),
      );
      for (const s of (existingSchools ?? []) as Array<{ id: string; name: string }>) {
        schoolIdByName.set(s.name, s.id);
      }
      const missingSchools = uniqueSchoolNames.filter((n) => !schoolIdByName.has(n));
      if (missingSchools.length > 0) {
        const { data: insertedSchools, error: insertSchoolsError } = await supabase
          .from('schools')
          .upsert(
            missingSchools.map((name) => ({ org_id: orgId, name })),
            { onConflict: 'org_id,name' },
          )
          .select('id, name');
        if (insertSchoolsError) {
          console.error('[batch-import] Step3 upsert schools error:', insertSchoolsError);
        }
        for (const s of (insertedSchools ?? []) as Array<{ id: string; name: string }>) {
          schoolIdByName.set(s.name, s.id);
        }
      }
    }

    const pendingStudents: Array<{
      rowIndex: number;
      parentId: string;
      row: (typeof rows)[number];
      schoolId: string | null;
    }> = [];
    // 家長＋孩子姓名 → 這批第一次出現的那列。檔內看不出同一位、對到系統裡同一位家長的
    //（一列寫電話、一列寫 Email）在這裡才知道：選了班的孩子還沒建，跟 DB 比不到（#3301）
    const firstOfStudent = new Map<string, number>();
    for (let i = 0; i < rows.length; i++) {
      // 已處理過（失敗的）rows、檔內重複列跳過
      if (duplicateOf.has(i) || results.find((r) => r.rowIndex === i)) continue;

      const row = rows[i];
      const groupKey = rowIndexToGroupKey.get(i);
      const parentId = groupKey ? groupKeyToParentId.get(groupKey) : undefined;

      if (!parentId) {
        console.error(
          `[batch-import] Step3 row=${i}: parentId not found for groupKey="${groupKey}"`,
        );
        results.push({ rowIndex: i, status: 'failed', error: '無法取得家長 ID' });
        continue;
      }

      const studentKey = `${parentId}|${normalizeName(row.studentName)}`;
      const first = firstOfStudent.get(studentKey);
      if (first !== undefined) {
        if (sameStudentData(rows[first], row)) duplicateOf.set(i, first);
        else
          results.push({
            rowIndex: i,
            status: 'failed',
            parentId,
            error: studentConflictMessage(rowNumberOf(rows, first)),
          });
        continue;
      }
      firstOfStudent.set(studentKey, i);

      // 同名名單裡選了「就是這位」（#3762）：掛到既有的學生，不建、不報名、不開帳單；已經是這位家長的孩子不重複掛
      const chosenId = chosenByRow.get(i);
      if (chosenId) {
        try {
          await pool.query(
            `insert into public.parent_student_relations (parent_id, student_id, is_primary, relation)
             select $1::uuid, $2::uuid,
                    not exists (select 1 from public.parent_student_relations
                                 where student_id = $2::uuid and is_primary), null
              where not exists (select 1 from public.parent_student_relations
                                 where parent_id = $1::uuid and student_id = $2::uuid)`,
            [parentId, chosenId],
          );
          results.push({
            rowIndex: i,
            status: 'success',
            parentId,
            studentId: chosenId,
            linkedExisting: true,
          });
        } catch (err) {
          console.error(`[batch-import] Step3 row=${i} 掛既有學生失敗:`, err);
          results.push({ rowIndex: i, status: 'failed', parentId, error: '掛到原本的學生失敗' });
        }
        continue;
      }

      try {
        // 查重複學生：若同名學生已存在於此家長下，略過建立
        const { data: existingRelData } = await supabase
          .from('parent_student_relations')
          .select('student_id')
          .eq('parent_id', parentId);

        const existingStudentIds = (existingRelData ?? []).map(
          (r: { student_id: string }) => r.student_id,
        );
        if (existingStudentIds.length > 0) {
          const { data: existingStudentData } = await supabase
            .from('students')
            .select('id, name')
            .eq('org_id', orgId)
            .in('id', existingStudentIds);

          // 比法同新增前先問（#3762）：去掉所有空白、不分大小寫
          const duplicate = (existingStudentData ?? []).find(
            (s: { id: string; name: string }) =>
              studentNameKey(s.name) === studentNameKey(row.studentName),
          );

          if (duplicate) {
            // 已存在，略過學生建立，直接標記成功
            results.push({
              rowIndex: i,
              status: 'success',
              parentId,
              studentId: (duplicate as { id: string }).id,
            });
            continue;
          }
        }

        const studentSchoolId = schoolIdByName.get(row.studentSchool.trim()) ?? null;
        // 要報名：孩子留到下面跟報名同一個交易建（一人不符整批不寫）
        if (enroll) {
          pendingStudents.push({ rowIndex: i, parentId, row, schoolId: studentSchoolId });
          continue;
        }
        // INSERT students ＋ parent_student_relations：一個交易（#1845）。原本兩個 PostgREST 請求，
        // 關聯失敗時靠 best-effort 刪學生回滾 —— 刪失敗就留下一個沒有家長的學生
        if (!pool) throw new Error('建立學生失敗，請稍後再試');
        const studentId = await withTx(pool, (db) =>
          insertStudentWithParent(db, orgId, parentId, row, studentSchoolId),
        ).catch((err: unknown) => {
          console.error(`[batch-import] Step3 row=${i} INSERT student/relation error:`, err);
          throw new Error('建立學生失敗，請稍後再試');
        });
        studentsCreated++;

        results.push({ rowIndex: i, status: 'success', parentId, studentId });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error(`[batch-import] Step3 row=${i} failed:`, errMsg, err);
        results.push({ rowIndex: i, status: 'failed', parentId, error: errMsg });
      }
    }

    // ────────────────────────────────────────────────────────
    // Step 4（#2849，有選班時）：新孩子＋關係＋報名＋第一張，同一個交易
    // ────────────────────────────────────────────────────────
    let enrolledCount = 0;
    let invoicedTotal = 0;
    if (enroll && pendingStudents.length > 0) {
      let outcome: BatchFirstInvoiceOutcome;
      let created: string[] = [];
      try {
        ({ outcome, created } = await withTx(pool!, async (db) => {
          const ids: string[] = [];
          for (const p of pendingStudents) {
            ids.push(await insertStudentWithParent(db, orgId, p.parentId, p.row, p.schoolId));
          }
          const r = await batchEnrollInTx(db, enrollInput(ids));
          if (r.status !== 'done') throw new BatchAbort(r);
          return { outcome: r, created: ids };
        }));
      } catch (err) {
        if (!(err instanceof BatchAbort)) {
          console.error('[batch-import] Step4 enroll failed', err);
          return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
        }
        outcome = err.outcome;
      }
      // 試跑過了還不成＝跟別人同時報滿（競態）：孩子沒建，這次新建的家長留著（收不回，見上）
      if (outcome.status !== 'done') return batchEnrollFailureResponse(c, outcome);
      pendingStudents.forEach((p, k) =>
        results.push({
          rowIndex: p.rowIndex,
          status: 'success',
          parentId: p.parentId,
          studentId: created[k],
        }),
      );
      studentsCreated += created.length;
      enrolledCount = outcome.enrolled.length;
      invoicedTotal = outcome.enrolled.reduce((sum, r) => sum + r.amount, 0);
      logAudit(
        supabase,
        {
          orgId,
          userId: c.get('userId'),
          resourceType: 'enrollment',
          resourceId: enroll.classId,
          resourceName: `家長匯入報名 / ${enrolledCount} 人`,
          action: 'create',
          details: {
            class_id: enroll.classId,
            student_ids: outcome.enrolled.map((r) => r.studentId),
            count: enrolledCount,
            ...(enroll.freeReason ? { free_reason: enroll.freeReason } : {}),
          },
        },
        waitUntilFrom(c),
      );
    }

    // 重複列跟它重複的那列同一個結果（同一位學生；那列失敗它也失敗）
    const resultOf = new Map(results.map((r) => [r.rowIndex, r]));
    for (const i of duplicateOf.keys()) {
      let first = i;
      while (duplicateOf.has(first)) first = duplicateOf.get(first)!;
      const r = resultOf.get(first);
      if (r) results.push({ ...r, rowIndex: i });
    }

    // 依 rowIndex 排序
    results.sort((a, b) => a.rowIndex - b.rowIndex);

    return c.json({ parentsCreated, studentsCreated, enrolledCount, invoicedTotal, results }, 200);
  },
);

export default app;
