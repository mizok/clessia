import { dueBeforeIssueError } from '../lib/date-limits';
import { noBillingPeriodError } from './enrollments';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';

import type { AppEnv } from '../index';
import {
  campusChipCounts,
  campusSelection,
  getCampusScope,
  inCampusSelection,
  type CampusScope,
} from '../lib/campus-scope';
import {
  CampusCountsSchema,
  DbUuidSchema,
  QueryBooleanSchema,
  UuidListQuerySchema,
} from '../lib/validation';
import { logAudit } from '../utils/audit';
import { waitUntilFrom } from '../lib/wait-until';
import { approveEnrollmentRequest } from '../lib/enrollment-approve';
import { zeroAmountMessage } from '../lib/enrollment-first-invoice';
import { notifyEnrollmentApproved } from '../lib/notify-events';
import { syncLeaveAttendanceForEnrollment } from '../lib/enrollment-leave-sync';
import { getAuth } from '../lib/get-auth';
import { fetchAllPages } from '../lib/fetch-all-pages';
import { hasPermission } from '../lib/permissions';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { CLASS_INACTIVE_ERROR, classEndedError } from '../lib/session-roster';
import {
  MealsChangedError,
  mealAuditDetails,
  type SessionMealChoice,
  type SessionMealPlan,
} from '../lib/session-meals';
import { SessionMealChoiceSchema, SessionMealPlanSchema } from '../lib/session-meals-schema';
import { scheduleTrial, unscheduleTrial } from '../lib/trial-schedule';
import { checkEnrollmentPreconditions } from './enrollments/validation';

/**
 * 管理端：家長登入後在 app 裡送的報名（`enrollment_requests`）／試聽（`trial_requests`）申請（#1707）。
 * 寫入在家長端 `routes/parent/{enrollment,trial}-requests.ts`；這支只給管理端看、改狀態。
 * 前端跟 `/api/public-applications` 合在同一頁（`/admin/applications`），各自打各自的 API。
 *
 * - 授權照 `/api/public-applications`：掛 `manage_students`、**讀也擋**（學生、家長聯絡方式）。
 * - **分校範圍（c1）**：兩張表都沒有分校欄。報名看班的 `campus_id`、試聽看課程的 `campus_id` ——
 *   不能看學生的分校：學生的分校來自 enrollment，送申請的時候還沒有。PATCH 用同一判準，範圍外跟不存在一樣 404。
 *   班或課程被刪會 CASCADE 刪掉申請，所以沒有「目標不見了」的孤兒（public_applications 才有）。
 * - **兩套狀態不合併**（範圍說明 §2）：報名是「審核 → 待繳費 → 完成」，試聽是「排定 → 完成」。
 *   列表用 `group` 把兩套對到同一組分頁（待處理／進行中／已完成／不受理／已取消）。
 * - **報名的拒絕**走 PATCH；已經 `awaiting_payment`（帳單開了）的不能拒絕，409。
 * - **報名的核准**走 `POST /enrollment/{id}/approve`（#1726，金額路徑）：建報名＋開帳單＋申請轉待付款，
 *   一個交易（`lib/enrollment-approve.ts`）。只要 `manage_students` 就能照方案價核准開單；議價（談定 ≠ 方案，
 *   含 0）或改首期金額才要 `manage_finance`（12-07 取代 10-21 的 Q6，跟直接報名一致）。
 * - **試聽**（12-07 提案第二段）：安排＝掛班、勾那個班的 1～N 堂、開試聽單，走
 *   `POST /trial/{id}/schedule`（`lib/trial-schedule.ts`，一個交易）；已安排再送一次＝改安排（作廢舊單、開新單）。
 *   PATCH 只管完成（手動標）、取消、退回待處理；取消與退回待處理同一個交易作廢試聽單。
 *   試聽單收過錢就不動（409），到帳單頁處理。
 * - **試聽拿掉、改日期那天的便當**（#3765）：兩支都可以 `dryRun` 先列，送出帶 `meals`；對不上 409 `MEALS_CHANGED`，
 *   試聽與便當都不動。能取消試聽的人就能選，不寫金額。
 */

const TRIAL_STATUSES = ['pending', 'scheduled', 'completed', 'cancelled'] as const;

/** 頁面的分組 → 兩張表各自的狀態（範圍說明 §2 的表） */
const GROUPS = {
  pending: { enrollment: ['pending', 'waitlist'], trial: ['pending'], renewal: ['pending'] },
  active: { enrollment: ['awaiting_payment'], trial: ['scheduled'], renewal: [] },
  done: { enrollment: ['completed'], trial: ['completed'], renewal: ['resolved'] },
  rejected: { enrollment: ['rejected'], trial: [], renewal: [] },
  cancelled: { enrollment: ['cancelled', 'expired'], trial: ['cancelled'], renewal: ['withdrawn'] },
} as const satisfies Record<
  string,
  { enrollment: readonly string[]; trial: readonly string[]; renewal: readonly string[] }
>;

/** 拒絕只收這兩個：`awaiting_payment` 已經開了帳單，拒絕會留下一張沒人處理的帳單 */
const REJECTABLE = ['pending', 'waitlist'];

/**
 * 送申請的家長：電話取 `ba_user`、名字取本 org 的 `parents`（同一個帳號可能在別的 org 也是家長，
 * 由 `contactOf` 挑本 org 那筆）。`requested_by` 有 FK 指向 `ba_user`，直接 embed（#2230 ②）——
 * 原本另外撈齊 user id 再兩支 `.in()`，錯誤被吞、聯絡資訊整欄變 null。`ba_*` 可讀不可寫（c2）
 */
const REQUESTER = `requester:ba_user!requested_by(phone, parents(name, org_id))`;

export const SELECT = {
  enrollment: `id, status, preferred_start_date, note, reject_reason, requested_by, created_at,
    student_id, class_id, billing_mode, students(name),
    classes(name, campus_id, end_date, default_fee_template_id, campuses(name)), ${REQUESTER}`,
  trial: `id, status, preferred_times, note, requested_by, created_at,
    course_id, class_id, invoice_id, trial_class:classes(name),
    trial_sessions(sessions(id, session_date, start_time, end_time, status)),
    student_id, students(name), courses(name, campus_id, campuses(name)), ${REQUESTER}`,
  // #1122 續課異動：目標是那筆報名的班（分校範圍同報名申請看班的 campus_id）
  renewal: `id, status, kind, detail, note, resolution_note, requested_by, created_at,
    student_id, students(name), enrollments(classes(name, campus_id, campuses(name))), ${REQUESTER}`,
} as const;
const TABLE = {
  enrollment: 'enrollment_requests',
  trial: 'trial_requests',
  renewal: 'renewal_requests',
} as const;
type Kind = keyof typeof TABLE;

const TrialSessionSchema = z.object({
  id: z.string(),
  date: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  cancelled: z.boolean(),
});
const TrialPlanSchema = z
  .object({
    classId: z.string(),
    className: z.string(),
    invoiceId: z.string().nullable(),
    sessions: z.array(TrialSessionSchema),
  })
  .openapi('TrialPlan');

const RequestSchema = z
  .object({
    id: DbUuidSchema,
    kind: z.enum(['enrollment', 'trial', 'renewal']),
    /** 報名與試聽各自的狀態值（不合併） */
    status: z.string(),
    createdAt: z.string(),
    student: z.object({ id: z.string(), name: z.string() }),
    /** 送出申請的家長（本 org 的家長資料＋帳號電話）；查不到就 null */
    parent: z.object({ name: z.string().nullable(), phone: z.string().nullable() }),
    target: z.object({ name: z.string(), campusName: z.string().nullable() }),
    preferredStartDate: z.string().nullable(),
    preferredTimes: z.string().nullable(),
    note: z.string().nullable(),
    /** 報名被拒絕時寫給家長看的原因 */
    rejectReason: z.string().nullable(),
    /** 報名才有（核准對話框用，#1726）：開課班、家長選的繳費週期、班級預設價目表（只用於預選） */
    classId: z.string().nullable(),
    /** 報名才有：班的結束日，生效起不能晚於它（#3392） */
    classEndDate: z.string().nullable(),
    billingMode: z.enum(['monthly', 'period', 'session_pack']).nullable(),
    defaultFeeTemplateId: z.string().nullable(),
    /** 試聽才有：申請的課程（安排對話框用它列班）；報名、續課是 null */
    courseId: z.string().nullable(),
    /**
     * 試聽才有、安排過才有（12-07 提案第二段）：試聽哪一班、哪幾堂（日期排序）、試聽單。
     * 堂之後被取消的話 `cancelled` 是 true（列還在）。還沒安排、報名、續課都是 null
     */
    trial: TrialPlanSchema.nullable(),
    /** 續課異動才有（#1122）：轉班／停課（不續報）／變更繳費方式、想怎麼改、結案備註 */
    renewalKind: z.enum(['transfer', 'stop', 'billing_mode']).nullable(),
    detail: z.string().nullable(),
    resolutionNote: z.string().nullable(),
  })
  .openapi('ParentRequest');

const ErrorSchema = z
  .object({ error: z.string(), code: z.string() })
  .openapi('ParentRequestAdminError');

type Row = Record<string, any>;
const one = (v: unknown): Row | null => (Array.isArray(v) ? v[0] : v) ?? null;
const targetOf = (kind: Kind, row: Row) =>
  kind === 'renewal'
    ? one(one(row['enrollments'])?.['classes'])
    : one(kind === 'enrollment' ? row['classes'] : row['courses']);

/**
 * 試聽安排過的班、堂、單；沒安排是 null。**看試聽單不看班**：擁有者 12-08 起班是申請時就選好的，
 * 待處理的申請也有 `class_id`；安排一定開單（0 元也開），退回待處理清掉單
 */
function trialPlanOf(kind: Kind, row: Row) {
  if (kind !== 'trial' || !row['invoice_id']) return null;
  const sessions = ((row['trial_sessions'] as Row[] | null | undefined) ?? [])
    .map((ts) => one(ts['sessions']))
    .filter((x): x is Row => x !== null)
    .map((x) => ({
      id: x['id'] as string,
      date: x['session_date'] as string,
      startTime: hhmm(x['start_time']) ?? '',
      endTime: hhmm(x['end_time']) ?? '',
      cancelled: x['status'] === 'cancelled',
    }))
    .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
  return {
    classId: row['class_id'] as string,
    className: (one(row['trial_class'])?.['name'] as string | undefined) ?? '',
    invoiceId: (row['invoice_id'] as string | null | undefined) ?? null,
    sessions,
  };
}

/** 這筆申請的分校（目標班／課程所在分校；CASCADE 刪，所以一定有） */
const campusIdsOf = (kind: Kind, row: Row): string[] => {
  const id = targetOf(kind, row)?.['campus_id'] as string | undefined;
  return id ? [id] : [];
};

function visible(kind: Kind, row: Row, scope: CampusScope): boolean {
  if (scope === null) return true;
  const campusId = targetOf(kind, row)?.['campus_id'] as string | undefined;
  return !!campusId && scope.includes(campusId);
}

interface Contact {
  name: string | null;
  phone: string | null;
}

function contactOf(row: Row, orgId: string): Contact {
  const user = one(row['requester']);
  const parent = ((user?.['parents'] as Row[] | null | undefined) ?? []).find(
    (p) => p['org_id'] === orgId,
  );
  return {
    name: (parent?.['name'] as string | undefined) ?? null,
    phone: (user?.['phone'] as string | null | undefined) ?? null,
  };
}

function toResponse(kind: Kind, row: Row, orgId: string) {
  const target = targetOf(kind, row);
  return {
    id: row['id'] as string,
    kind,
    status: row['status'] as string,
    createdAt: row['created_at'] as string,
    student: {
      id: row['student_id'] as string,
      name: (one(row['students'])?.['name'] as string | undefined) ?? '',
    },
    parent: contactOf(row, orgId),
    target: {
      // 試聽申請時就選班（擁有者 12-08）：有班寫班名，班被刪了退回課程名
      name:
        ((kind === 'trial' ? one(row['trial_class'])?.['name'] : null) as string | undefined) ??
        (target?.['name'] as string | undefined) ??
        '',
      campusName: (one(target?.['campuses'])?.['name'] as string | undefined) ?? null,
    },
    preferredStartDate: (row['preferred_start_date'] as string | null) ?? null,
    preferredTimes: (row['preferred_times'] as string | null) ?? null,
    note: (row['note'] as string | null) ?? null,
    rejectReason: (row['reject_reason'] as string | null) ?? null,
    classId: (row['class_id'] as string | null | undefined) ?? null,
    classEndDate:
      kind === 'enrollment' ? ((target?.['end_date'] as string | null | undefined) ?? null) : null,
    billingMode:
      (row['billing_mode'] as 'monthly' | 'period' | 'session_pack' | null | undefined) ?? null,
    defaultFeeTemplateId:
      (target?.['default_fee_template_id'] as string | null | undefined) ?? null,
    courseId: kind === 'trial' ? ((row['course_id'] as string | undefined) ?? null) : null,
    trial: trialPlanOf(kind, row),
    renewalKind: kind === 'renewal' ? (row['kind'] as 'transfer' | 'stop' | 'billing_mode') : null,
    detail: (row['detail'] as string | null | undefined) ?? null,
    resolutionNote: (row['resolution_note'] as string | null | undefined) ?? null,
  };
}

/** 稽核用：試聽帶班與堂的日期 */
const trialAuditOf = (kind: Kind, row: Row) => {
  const plan = trialPlanOf(kind, row);
  return kind === 'trial'
    ? { classId: plan?.classId ?? null, sessionDates: plan?.sessions.map((x) => x.date) ?? [] }
    : {};
};

const TRIAL_PAID = {
  error: '這張試聽單收過錢，先到帳單處理退款再取消',
  code: 'TRIAL_INVOICE_PAID',
} as const;

const mealsChanged = (err: MealsChangedError) =>
  ({ error: err.message, code: 'MEALS_CHANGED' }) as const;

/** 有選到便當才記 */
const trialMealAudit = (
  batchId: string,
  plan: SessionMealPlan,
  choice: SessionMealChoice | undefined,
) => (choice ? { meals: mealAuditDetails(batchId, plan, choice) } : {});

/** DB 的 time 是 `HH:MM:SS`，回 `HH:MM`（同 routes/parent/trial-requests.ts） */
const hhmm = (t: unknown) => (typeof t === 'string' ? t.slice(0, 5) : null);

const app = new OpenAPIHono<AppEnv>();

// GET /api/parent-requests
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['ParentRequests'],
    summary: '家長在 app 送的報名／試聽申請（預設待處理）',
    request: {
      query: z.object({
        group: z.enum(['pending', 'active', 'done', 'rejected', 'cancelled']).optional(),
        kind: z.enum(['enrollment', 'trial', 'renewal']).optional(),
        // 分校 chip（12-05，多選）：同 /api/public-applications
        campusIds: UuidListQuerySchema.optional(),
        includeUnassigned: QueryBooleanSchema.optional(),
      }),
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(RequestSchema),
              /** 分校 chip 的筆數：這組狀態與類型下、不受 chip 影響（家長申請沒有未指派，不受限者是 0） */
              campusCounts: CampusCountsSchema,
            }),
          },
        },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { group = 'pending', kind, campusIds, includeUnassigned } = c.req.valid('query');
    const kinds = (kind ? [kind] : ['enrollment', 'trial', 'renewal']) as Kind[];
    const scope = getCampusScope(c);

    // ponytail: 分校範圍在記憶體濾、不分頁 —— 同 public-applications，一間補習班的待處理申請是個位數到幾十筆
    const results = await Promise.all(
      kinds.map(async (k) => {
        const statuses = GROUPS[group][k] as readonly string[];
        if (statuses.length === 0) return { k, rows: [] as Row[], error: null };
        // 直接 `.eq('org_id')` 不經 `inOrg`：embed 的 builder 交給 inOrg 會撞 TS2589（同 public-applications）
        // 撈齊（#2230 ②）：done／cancelled 是歷史累積，一次撈會被 max_rows（1000）截斷
        const { rows, error } = await fetchAllPages((from, to) =>
          supabase
            .from(TABLE[k])
            // 收窄成 string：三種 select 字串的聯集讓 postgrest 的型別推導撞 TS2589
            .select(SELECT[k] as string)
            .eq('org_id', orgId)
            .in('status', [...statuses])
            .order('id')
            .range(from, to),
        );
        return { k, rows: (rows as Row[]).filter((r) => visible(k, r, scope)), error };
      }),
    );
    if (results.some((r) => r.error)) {
      return c.json({ error: '讀取家長申請失敗', code: 'FETCH_FAILED' }, 500);
    }

    const sel = campusSelection(scope, campusIds ?? [], includeUnassigned ?? false);
    const rows = results.flatMap((r) => r.rows.map((row) => ({ k: r.k, row })));
    const data = rows
      .filter(({ k, row }) => inCampusSelection(campusIdsOf(k, row), sel))
      .map(({ k, row }) => toResponse(k, row, orgId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const campusCounts = campusChipCounts(
      rows.map(({ k, row }) => ({ campusIds: campusIdsOf(k, row) })),
      scope,
    );
    return c.json({ data, campusCounts }, 200);
  },
);

// PATCH /api/parent-requests/:kind/:id
app.openapi(
  createRoute({
    method: 'patch',
    path: '/{kind}/{id}',
    tags: ['ParentRequests'],
    summary: '改家長申請的狀態（報名只能拒絕＋原因；試聽完成／取消／退回待處理）',
    request: {
      params: z.object({ kind: z.enum(['enrollment', 'trial', 'renewal']), id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              status: z.string(),
              /** 報名拒絕時必填，家長看得到 */
              rejectReason: z.string().trim().max(500).optional(),
              /** 續課異動結案時的備註（選填，#1122） */
              resolutionNote: z.string().trim().max(200).optional(),
              /** 取消試聽、退回待處理：只列那幾天的便當，什麼都不寫（#3765） */
              dryRun: z.boolean().optional(),
              meals: SessionMealChoiceSchema.optional(),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: RequestSchema,
              /** 取消、退回待處理的試聽：他已經報名那班，學費要不要改請到帳單處理（#3489） */
              enrolled: z.boolean(),
              /** 取消試聽、退回待處理才有 */
              meals: SessionMealPlanSchema.optional(),
            }),
          },
        },
      },
      400: {
        description: '狀態不合法、缺拒絕原因，或用 PATCH 排試聽（要走安排試聽）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '不存在或不在範圍內',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description:
          '已核准待繳費，不能拒絕；試聽單收過錢，不能取消；便當跟列出來的不一樣（MEALS_CHANGED）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { kind, id } = c.req.valid('param');
    const body = c.req.valid('json');
    const invalid = (error: string) => c.json({ error, code: 'INVALID_STATUS' }, 400);

    const unschedules =
      kind === 'trial' && (body.status === 'pending' || body.status === 'cancelled');
    if (body.dryRun && !unschedules) return invalid('這個動作不能先預覽');

    // 先驗內容、再查列：不合法的請求不必碰 DB
    const patch: Record<string, unknown> = { status: body.status };
    if (kind === 'enrollment') {
      if (body.status !== 'rejected') return invalid('報名申請在這裡只能拒絕');
      if (!body.rejectReason) return invalid('拒絕要寫原因，家長看得到');
      patch['reject_reason'] = body.rejectReason;
    } else if (kind === 'renewal') {
      // #1122：管理員只做一件事 —— 標為已處理（＝解除這個學生的暫停）。撤回是家長的動作
      if (body.status !== 'resolved') return invalid('續課異動在這裡只能標為已處理');
      patch['resolution_note'] = body.resolutionNote || null;
      patch['resolved_by'] = c.get('userId');
      patch['resolved_at'] = new Date().toISOString();
    } else if (!(TRIAL_STATUSES as readonly string[]).includes(body.status)) {
      return invalid('試聽狀態不合法');
    } else if (body.status === 'scheduled') {
      // 排試聽要選班、勾堂、開試聽單 —— 走 POST /trial/{id}/schedule
      return c.json({ error: '排試聽請用「安排試聽」選班和堂', code: 'USE_SCHEDULE' }, 400);
    }

    const { data: before } = await supabase
      .from(TABLE[kind])
      .select(SELECT[kind] as string) // 同 GET：收窄避開 TS2589
      .eq('org_id', orgId)
      .eq('id', id)
      .maybeSingle();
    if (!before || !visible(kind, before as Row, getCampusScope(c))) {
      return c.json({ error: '找不到這筆申請', code: 'NOT_FOUND' }, 404);
    }
    const prev = before as Row;
    if (kind === 'enrollment' && !REJECTABLE.includes(prev['status'] as string)) {
      return c.json({ error: '這筆申請已經不是待審核，不能拒絕', code: 'NOT_REJECTABLE' }, 409);
    }

    let after: Row = { ...prev, ...patch };
    let voidedInvoiceId: string | null = null;
    let enrolled = false;
    let meals: SessionMealPlan | undefined;
    const batchId = crypto.randomUUID();
    if (kind === 'trial' && (body.status === 'pending' || body.status === 'cancelled')) {
      // 取消／退回待處理：作廢試聽單＋清掉試聽的堂，一個交易（計畫席 12-08）
      const pool = getAuth(c).pool;
      if (!pool) return c.json({ error: '更新失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
      let r: Awaited<ReturnType<typeof unscheduleTrial>>;
      try {
        r = await unscheduleTrial(pool, {
          orgId,
          userId: c.get('userId'),
          requestId: id,
          scope: getCampusScope(c),
          status: body.status,
          preview: body.dryRun,
          batchId,
          mealChoice: body.meals,
        });
      } catch (err) {
        if (err instanceof MealsChangedError) return c.json(mealsChanged(err), 409);
        console.error('[parent-requests] unschedule trial failed', err);
        return c.json({ error: '更新失敗', code: 'UPDATE_FAILED' }, 500);
      }
      if (r.status === 'not-found') {
        return c.json({ error: '找不到這筆申請', code: 'NOT_FOUND' }, 404);
      }
      if (r.status === 'paid') return c.json(TRIAL_PAID, 409);
      voidedInvoiceId = r.voidedInvoiceId;
      enrolled = r.enrolled;
      meals = r.meals;
      if (body.dryRun) return c.json({ data: toResponse(kind, prev, orgId), enrolled, meals }, 200);
      const { data: fresh } = await supabase
        .from(TABLE.trial)
        .select(SELECT.trial)
        .eq('org_id', orgId)
        .eq('id', id)
        .maybeSingle();
      if (fresh) after = fresh as Row;
    } else {
      // 報名的拒絕帶上「狀態還是可拒絕」當條件：讀完到寫入之間別人可能已經核准了（#1726 上線後就會發生），
      // 沒寫到任何一列就是被搶先了 → 409，不蓋掉已經開了帳單的那一筆（審核席 #1728 建議）
      // 直接 `.eq('org_id')` 不經 `inOrg`：條件式的 builder 交給 inOrg 會撞 TS2589（同上面的讀取）
      const update = supabase.from(TABLE[kind]).update(patch).eq('org_id', orgId).eq('id', id);
      const { data: written, error } = await (
        kind === 'enrollment'
          ? update.in('status', REJECTABLE)
          : kind === 'renewal'
            ? update.eq('status', 'pending') // 家長同時撤回的話不蓋掉
            : update
      ).select('id');
      if (error) return c.json({ error: '更新失敗', code: 'UPDATE_FAILED' }, 500);
      if (!written || (written as unknown[]).length === 0) {
        // 續課異動：已結案、已撤回、或讀完到寫之間家長撤回了 —— 一律以 update 的狀態條件為準
        if (kind === 'renewal') {
          return c.json({ error: '這筆續課異動已經結案或被撤回', code: 'NOT_PENDING' }, 409);
        }
        return c.json({ error: '這筆申請已經不是待審核，不能拒絕', code: 'NOT_REJECTABLE' }, 409);
      }
    }

    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        // 續課異動記在學生名下（gate：不動 audit_logs_resource_type_check）
        resourceType:
          kind === 'enrollment'
            ? 'enrollment_request'
            : kind === 'trial'
              ? 'trial_request'
              : 'student',
        resourceId: kind === 'renewal' ? (prev['student_id'] as string) : id,
        resourceName: `${one(prev['students'])?.['name'] ?? ''}（${targetOf(kind, prev)?.['name'] ?? ''}）`,
        action: 'update',
        details: {
          ...(kind === 'renewal' ? { renewalRequestId: id } : {}),
          before: {
            status: prev['status'],
            rejectReason: prev['reject_reason'] ?? null,
            ...trialAuditOf(kind, prev),
          },
          after: {
            status: after['status'],
            rejectReason: after['reject_reason'] ?? null,
            ...trialAuditOf(kind, after),
          },
          ...(voidedInvoiceId ? { voidedInvoiceId } : {}),
          ...(meals ? trialMealAudit(batchId, meals, body.meals) : {}),
        },
      },
      waitUntilFrom(c),
    );

    return c.json({ data: toResponse(kind, after, orgId), enrolled, ...(meals && { meals }) }, 200);
  },
);

// POST /api/parent-requests/enrollment/{id}/approve —— 核准報名申請（#1726）
const ApproveSchema = z
  .object({
    billingMode: z.enum(['monthly', 'period', 'session_pack']),
    feeTemplateId: DbUuidSchema,
    /** 議定價；填了要附原因（enrollment-rules 5.3） */
    agreedAmount: z.number().int().min(0).optional(),
    adjustmentNote: z.string().trim().min(1).max(500).optional(),
    effectiveFrom: z.string().date(),
    /** 行政改過的首期金額；不給 = 伺服器試算值。跟試算不同要附 `amountNote` */
    amount: z.number().int().min(0).optional(),
    amountNote: z.string().trim().max(500).optional(),
    /** 不給 = 開帳日 + 機構設定天數 */
    dueDate: z.string().date().optional(),
    /** 堂數制必填 */
    sessionCount: z.number().int().min(1).max(1000).optional(),
    skipConflictCheck: z.boolean().optional(),
  })
  .refine((v) => v.agreedAmount === undefined || Boolean(v.adjustmentNote), {
    message: '議定金額要寫原因',
    path: ['adjustmentNote'],
  })
  .refine((v) => v.billingMode !== 'session_pack' || v.sessionCount !== undefined, {
    message: '堂數制要填堂數',
    path: ['sessionCount'],
  });

app.openapi(
  createRoute({
    method: 'post',
    path: '/enrollment/{id}/approve',
    tags: ['ParentRequests'],
    summary: '核准家長的報名申請：建待繳費報名、開帳單、申請轉待付款（一個交易）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: ApproveSchema } } },
    },
    responses: {
      200: {
        description: '已核准',
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({
                enrollmentId: z.string(),
                invoiceId: z.string(),
                invoiceNo: z.string().nullable(),
                amount: z.number(),
                dueDate: z.string(),
              }),
            }),
          },
        },
      },
      400: {
        description: '價目表不符、金額改了沒寫原因、金額 0 沒寫原因、期限早於開帳日',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      403: {
        description: '議價、免費或改第一張帳單金額需要財務權限',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '不存在或不在範圍內',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '不是待審核／候補、額滿、已在班上、撞課、沒有涵蓋的繳費期',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '核准失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);

    const issuedAt = getCurrentTaipeiDateString();
    const dueError = dueBeforeIssueError(body.dueDate, issuedAt);
    if (dueError) return c.json(dueError, 400);

    const scope = getCampusScope(c);
    const { data: found, error: readError } = await supabase
      .from(TABLE.enrollment)
      .select(SELECT.enrollment)
      .eq('org_id', orgId)
      .eq('id', id)
      .maybeSingle();
    if (readError) return c.json({ error: '核准失敗', code: 'SERVER_ERROR' }, 500);
    if (!found || !visible('enrollment', found as Row, scope)) {
      return c.json({ error: '找不到這筆申請', code: 'NOT_FOUND' }, 404);
    }
    const prev = found as Row;

    // 撞課是提醒不是守門（同直接報名）：列出來，行政勾「仍要報名」再送
    if (!body.skipConflictCheck) {
      const pre = await checkEnrollmentPreconditions({
        supabase,
        orgId,
        classId: prev['class_id'] as string,
        studentIds: [prev['student_id'] as string],
        effectiveFrom: body.effectiveFrom,
        effectiveTo: null,
        scope,
      });
      if (pre.error?.code === 'SERVER_ERROR') {
        return c.json({ error: '核准失敗', code: 'SERVER_ERROR' }, 500);
      }
      if (pre.conflicts.length > 0) {
        return c.json(
          {
            error: '跟孩子的其他班撞時間',
            code: 'SCHEDULE_CONFLICT',
            details: { conflicts: [...pre.conflicts] },
          },
          409,
        );
      }
    }

    let r: Awaited<ReturnType<typeof approveEnrollmentRequest>>;
    try {
      r = await approveEnrollmentRequest(pool, {
        orgId,
        userId,
        requestId: id,
        scope,
        billingMode: body.billingMode,
        feeTemplateId: body.feeTemplateId,
        agreedAmount: body.agreedAmount ?? null,
        adjustmentNote: body.adjustmentNote ?? null,
        effectiveFrom: body.effectiveFrom,
        amount: body.amount ?? null,
        amountNote: body.amountNote ?? null,
        issuedAt,
        dueDate: body.dueDate ?? null,
        sessionCount: body.sessionCount ?? null,
        canSetPrice: hasPermission(c.get('permissions') ?? [], 'manage_finance'),
      });
    } catch (err) {
      console.error('[parent-requests] approve failed', err);
      return c.json({ error: '核准失敗', code: 'SERVER_ERROR' }, 500);
    }

    switch (r.status) {
      case 'not-found':
        return c.json({ error: '找不到這筆申請', code: 'NOT_FOUND' }, 404);
      case 'not-approvable':
        return c.json({ error: '這筆申請已經不是待審核', code: 'NOT_APPROVABLE' }, 409);
      case 'class-ended':
        return c.json(classEndedError(r.endDate), 400);
      case 'class-inactive':
        return c.json(CLASS_INACTIVE_ERROR, 400);
      case 'class-full':
        return c.json({ error: '這班已額滿', code: 'CLASS_FULL' }, 409);
      case 'already-enrolled':
        return c.json({ error: '孩子已經在這班', code: 'ALREADY_ENROLLED' }, 409);
      case 'no-billing-period':
        return noBillingPeriodError(c, r);
      case 'no-lessons-left':
        return c.json({ error: r.message, code: 'NO_LESSONS_LEFT' }, 400);
      case 'invalid-fee-template':
        return c.json(
          { error: '價目表不存在、已停用或計費方式不符', code: 'INVALID_FEE_TEMPLATE' },
          400,
        );
      case 'amount-note-required':
        return c.json(
          {
            error: '第一張帳單金額跟試算不同，要寫原因',
            code: 'AMOUNT_NOTE_REQUIRED',
            details: { suggested: r.suggested },
          },
          400,
        );
      case 'zero-amount-note-required':
        return c.json(
          {
            error: zeroAmountMessage(r, '0 元要寫原因（為什麼不收）', '要寫原因（為什麼不收）'),
            code: 'ZERO_AMOUNT_NOTE_REQUIRED',
          },
          400,
        );
      case 'finance-required':
        return c.json(
          { error: '議價、免費或改第一張帳單金額需要財務權限', code: 'FINANCE_REQUIRED' },
          403,
        );
    }
    const free = r.enrollmentStatus === 'active';
    // 0 元單：報名直接正式（同收款轉正式），回補已請整天假的出勤
    if (free) {
      await syncLeaveAttendanceForEnrollment({
        supabase,
        orgId,
        studentId: r.studentId,
        classId: r.classId,
        effectiveFrom: body.effectiveFrom,
        effectiveTo: null,
        recordedBy: userId,
      });
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'enrollment_request',
        resourceId: id,
        resourceName: `${one(prev['students'])?.['name'] ?? ''}（${targetOf('enrollment', prev)?.['name'] ?? ''}）`,
        action: 'approve',
        details: {
          before: { status: prev['status'] },
          after: { status: free ? 'completed' : 'awaiting_payment' },
          enrollment_id: r.enrollmentId,
          invoice_id: r.invoiceId,
          invoice_no: r.invoiceNo,
          billing_mode: body.billingMode,
          fee_template_id: body.feeTemplateId,
          amount: r.amount,
          due_date: r.dueDate,
        },
      },
      waitUntilFrom(c),
    );

    // 通知家長（Q1 (b)，站內＋推播）。背景跑、不擋回應；失敗只記 log
    const job = notifyEnrollmentApproved(supabase, {
      orgId,
      requestId: id,
      studentId: r.studentId,
      studentName: (one(prev['students'])?.['name'] as string | undefined) ?? '',
      className: (targetOf('enrollment', prev)?.['name'] as string | undefined) ?? '',
      amount: r.amount,
      dueDate: r.dueDate,
    });
    const wu = waitUntilFrom(c);
    if (wu) wu(job);
    else await job;

    return c.json(
      {
        data: {
          enrollmentId: r.enrollmentId,
          invoiceId: r.invoiceId,
          invoiceNo: r.invoiceNo,
          amount: r.amount,
          dueDate: r.dueDate,
        },
      },
      200,
    );
  },
);

// POST /api/parent-requests/trial/{id}/schedule —— 安排試聽：掛班、勾堂、開試聽單（12-07 提案第二段）
const ScheduleTrialSchema = z.object({
  classId: DbUuidSchema,
  /** 那個班今天以後、沒取消的堂；1～20 堂 */
  sessionIds: z.array(DbUuidSchema).min(1).max(20),
  /** 試聽費；不給或 0 = 免費試聽（照樣開一張 0 元的試聽單）。要收錢需要財務權限 */
  fee: z.number().int().min(0).max(1_000_000).optional(),
  /** 只列便當，什麼都不寫（#3765） */
  dryRun: z.boolean().optional(),
  meals: SessionMealChoiceSchema.optional(),
});

app.openapi(
  createRoute({
    method: 'post',
    path: '/trial/{id}/schedule',
    tags: ['ParentRequests'],
    summary: '安排試聽：掛班、勾 1～N 堂、開試聽單、申請轉已排定（一個交易）；已安排再送＝改安排',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: ScheduleTrialSchema } } },
    },
    responses: {
      200: {
        description: '已安排',
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({
                className: z.string(),
                sessions: z.array(TrialSessionSchema.omit({ cancelled: true })),
                invoiceId: z.string(),
                invoiceNo: z.string().nullable(),
                amount: z.number(),
                dueDate: z.string(),
                /** 改安排：他已經報名原本那班，學費要不要改請到帳單處理（#3489） */
                enrolled: z.boolean(),
                meals: SessionMealPlanSchema,
              }),
            }),
          },
        },
      },
      400: {
        description: '班不屬於這門課、堂不屬於這個班或已取消／已過',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      403: {
        description: '收試聽費需要財務權限',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '不存在或不在範圍內',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description:
          '已完成或已取消；他那天已經在這班；改安排時舊的試聽單收過錢；便當跟列出來的不一樣（MEALS_CHANGED）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const fee = body.fee ?? 0;

    // 收試聽費是錢的決定（提案「權限」：改金額、試聽費、作廢仍要 manage_finance）
    if (fee > 0 && !hasPermission(c.get('permissions') ?? [], 'manage_finance')) {
      return c.json({ error: '收試聽費需要財務權限', code: 'FINANCE_REQUIRED' }, 403);
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '安排失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);

    const batchId = crypto.randomUUID();
    let r: Awaited<ReturnType<typeof scheduleTrial>>;
    try {
      r = await scheduleTrial(pool, {
        orgId,
        userId,
        requestId: id,
        scope: getCampusScope(c),
        classId: body.classId,
        sessionIds: body.sessionIds,
        fee,
        today: getCurrentTaipeiDateString(),
        preview: body.dryRun,
        batchId,
        mealChoice: body.meals,
      });
    } catch (err) {
      if (err instanceof MealsChangedError) return c.json(mealsChanged(err), 409);
      console.error('[parent-requests] schedule trial failed', err);
      return c.json({ error: '安排失敗', code: 'SERVER_ERROR' }, 500);
    }

    switch (r.status) {
      case 'not-found':
        return c.json({ error: '找不到這筆申請', code: 'NOT_FOUND' }, 404);
      case 'not-schedulable':
        return c.json(
          { error: '這筆試聽已經完成或取消，不能再安排', code: 'NOT_SCHEDULABLE' },
          409,
        );
      case 'class-mismatch':
        return c.json({ error: '這個班不是這門課的班，請重新選班', code: 'CLASS_MISMATCH' }, 400);
      case 'class-ended':
        return c.json(classEndedError(r.endDate), 400);
      case 'class-inactive':
        return c.json(CLASS_INACTIVE_ERROR, 400);
      case 'session-mismatch':
        return c.json(
          {
            error: '有堂不在這個班、已經取消或已經過了，請重新勾選',
            code: 'SESSION_MISMATCH',
          },
          400,
        );
      case 'already-in-class':
        return c.json({ error: '他已經在這班，不用再試聽', code: 'ALREADY_IN_CLASS' }, 409);
      case 'paid':
        return c.json(
          {
            error: '這張試聽單收過錢，先到帳單處理退款再改安排',
            code: 'TRIAL_INVOICE_PAID',
          },
          409,
        );
    }

    const data = {
      className: r.className,
      sessions: [...r.sessions],
      invoiceId: r.invoiceId,
      invoiceNo: r.invoiceNo,
      amount: r.amount,
      dueDate: r.dueDate,
      enrolled: r.enrolled,
      meals: r.meals,
    };
    if (body.dryRun) return c.json({ data }, 200);

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'trial_request',
        resourceId: id,
        resourceName: r.className,
        action: 'update',
        details: {
          after: {
            status: 'scheduled',
            classId: body.classId,
            sessionDates: r.sessions.map((x) => x.date),
          },
          invoice_id: r.invoiceId,
          invoice_no: r.invoiceNo,
          amount: r.amount,
          ...(r.voidedInvoiceId ? { voidedInvoiceId: r.voidedInvoiceId } : {}),
          ...trialMealAudit(batchId, r.meals, body.meals),
        },
      },
      waitUntilFrom(c),
    );

    return c.json({ data }, 200);
  },
);

export default app;
