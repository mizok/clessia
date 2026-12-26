import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppEnv } from '../index';
import { auditCampusIdsBeforeDelete, logAudit } from '../utils/audit';
import { waitUntilFrom } from '../lib/wait-until';
import {
  countDeductedSessions,
  remainingSessions,
  type AttendanceStatus,
} from '../lib/session-pack';
import { DbUuidSchema } from '../lib/validation';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import type { Queryable } from '../lib/identity-sql';
import { attendanceStatusesViaSql } from '../lib/session-pack-sql';
import { getCampusScope, type CampusScope } from '../lib/campus-scope';

/**
 * 堂數包：買 N 堂慢慢上完。
 *
 * **剩餘堂數是推導的**（`lib/session-pack.ts`）。這支路由的工作是把推導需要的三樣
 * 東西湊齊：買了幾包、這個報名的班有哪些出勤記錄、這個班請假扣不扣堂。
 *
 * 見 kb/wiki/rules/billing-rules.md 規則 1 與 8。
 */

const SessionPackSchema = z
  .object({
    id: DbUuidSchema,
    enrollmentId: DbUuidSchema,
    purchasedCount: z.number(),
    /** 沒收錢、收回的堂數（退班或不收了，#3300） */
    releasedCount: z.number(),
    purchasedAt: z.string(),
    expiresAt: z.string().nullable(),
    invoiceItemId: DbUuidSchema.nullable(),
    note: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi('SessionPack');

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('SessionPackError');

function toSessionPack(row: Record<string, unknown>) {
  return {
    id: row['id'] as string,
    enrollmentId: row['enrollment_id'] as string,
    purchasedCount: Number(row['purchased_count']),
    releasedCount: Number(row['released_count']),
    purchasedAt: row['purchased_at'] as string,
    expiresAt: (row['expires_at'] as string | null) ?? null,
    invoiceItemId: (row['invoice_item_id'] as string | null) ?? null,
    note: (row['note'] as string | null) ?? null,
    createdAt: row['created_at'] as string,
  };
}

/**
 * 把某個報名的堂數帳算出來。
 *
 * **出勤記錄一定要濾到這個報名的班**：`attendance_records` 是 (event, student) 粒度，
 * 要經 `sessions.event_id → sessions.class_id` 對到 enrollment 的班。不濾的話會把別班
 * 的出席也算進來 —— daily_checkin 模式尤其明顯，那個模式的衍生記錄是「當天分校**所有**
 * events」（`routes/daily-checkins.ts`），一天可能替好幾個班各建一筆。
 */
type SessionPackResponse = ReturnType<typeof toSessionPack>;

interface EnrollmentSessionSummary {
  packs: SessionPackResponse[];
  purchased: number;
  released: number;
  deducted: number;
  remaining: number;
  leaveDeductsSession: boolean;
}

/**
 * 讀取失敗（#1928）：剩餘堂數會被拿去判斷要不要續購或收費，讀不到就不能回一個算出來的數字 ——
 * 原本每支只拿 `data`，堂數包讀不到時剩餘變負數（像該追補買），出勤讀不到時已扣 0（剩餘＝已購）。
 */
type ReadFailure = { error: 'READ_FAILED'; step: string; message: string };
/**
 * 分校範圍（#2147）：**這筆報名的班在範圍內**，跟報名列表（`classes!inner` 依分校篩）同一條判準。
 * 跟 #2141 餐費同寫法：用 embed 依分校篩，不先撈範圍內的 id；空範圍（一個分校都沒被指派）`.in()` 給一個
 * 不存在的 id，什麼都不中（fail-closed）。範圍外跟不存在同一個回應（404）。
 */
const NO_ID = '00000000-0000-0000-0000-000000000000';
const scopeCampusIds = (scope: CampusScope): string[] | null =>
  scope === null ? null : scope.length > 0 ? [...scope] : [NO_ID];

const readFailed = (step: string, err: { message?: string }): ReadFailure => ({
  error: 'READ_FAILED',
  step,
  message: err.message ?? 'unknown',
});

async function summariseEnrollment(
  supabase: SupabaseClient,
  enrollmentId: string,
  orgId: string,
  db: Queryable | undefined,
  campusIds: string[] | null,
): Promise<{ error: 'NOT_FOUND' } | ReadFailure | EnrollmentSessionSummary> {
  // 不受限（null）時 select 與條件都跟原本一樣；受限時班改 inner join、依分校篩（class_id NOT NULL，不會少列）
  let enrollmentQuery = supabase
    .from('enrollments')
    .select(
      campusIds === null
        ? 'id, class_id, student_id, billing_mode, billing_from, classes(leave_deducts_session)'
        : 'id, class_id, student_id, billing_mode, billing_from, classes!inner(leave_deducts_session, campus_id)',
    )
    .eq('id', enrollmentId)
    .eq('org_id', orgId);
  if (campusIds) enrollmentQuery = enrollmentQuery.in('classes.campus_id', campusIds);
  const { data: enrollment, error: enrollmentError } = await enrollmentQuery.maybeSingle();

  // 讀不到 ≠ 不存在
  if (enrollmentError) return readFailed('報名', enrollmentError);
  if (!enrollment) return { error: 'NOT_FOUND' };

  const leaveDeductsSession = Boolean(
    (enrollment['classes'] as { leave_deducts_session?: boolean } | null)?.leave_deducts_session,
  );

  const { data: packRows, error: packError } = await supabase
    .from('session_packs')
    .select('*')
    .eq('enrollment_id', enrollmentId)
    // 改成月繳或期繳之後，舊的堂數不再算（#3373）
    .or(`closed_on.is.null,closed_on.gt.${getCurrentTaipeiDateString()}`)
    .order('purchased_at', { ascending: false });
  if (packError) return readFailed('堂數包', packError);

  const packs: SessionPackResponse[] = (packRows ?? []).map((row) =>
    toSessionPack(row as Record<string, unknown>),
  );

  // 這個班的所有 session 對應的 event —— 出勤記錄要靠它濾班
  //
  // **停課的課堂不算**（使用者 2026-09-06 裁定 2(b)，issue #485）。
  //
  // 使用者裁的原話是「**看有沒有補課 —— 補了才扣，沒補不扣**」。而計畫席查證後
  // 回報了一個限制：**這個系統裡沒有「補課」這個概念** —— `schedule_changes` 的
  // `change_type` 只有 `reschedule` / `substitute` / `cancellation` / `uncancel` /
  // `time_change`。課要嘛被**改期**（`reschedule`，課本身沒停，在新日期正常上、
  // 正常扣），要嘛被**停課**（`cancellation`，沒有任何東西接續它）。
  // **不存在「停課 A 之後補了 B、兩者相連」這種資料。**
  //
  // 所以這條裁示在現行模型下的實際行為等於「不扣」——**不是因為規則是不扣，
  // 是因為「補了」這個狀態現在無法成立**。
  //
  // ⚠️ **將來新增補課功能時，這裡要跟著改，而不是重新討論規則。**
  // 規則已經裁定過了（補了才扣），改的是「怎麼判斷補了」。
  //
  // 為什麼這一道守在扣課側而不是只靠掃碼側（#498）：停課只改 `sessions.status`，
  // 那筆 event 與它上面**已經存在的** `attendance_records` 都留著。掃碼側的過濾
  // 只擋得住之後新寫的，**擋不住老師在停課之前就點好的名**，也擋不住請假連動寫下
  // 的 `on_leave`（`routes/leaves.ts` 走另一條路）。這一道是「不論那筆紀錄從哪裡
  // 來」的最後一關 —— 它守的是金額。
  let statuses: AttendanceStatus[] = [];
  if (db) {
    // 正式環境：一條 SQL 數好（不把班級歷來所有 event 塞進網址、也不受 1000 列截斷，#1928）
    try {
      statuses = await attendanceStatusesViaSql(db, {
        orgId,
        classId: enrollment['class_id'] as string,
        studentId: enrollment['student_id'] as string,
        since:
          enrollment['billing_mode'] === 'session_pack'
            ? ((enrollment['billing_from'] as string | null) ?? null)
            : null,
      });
    } catch (err) {
      return readFailed('出勤', { message: err instanceof Error ? err.message : String(err) });
    }
  } else {
    // 沒有 pool（單元測試的精簡 app）：原本的兩步 REST
    const { data: sessionRows, error: sessionError } = await supabase
      .from('sessions')
      .select('event_id')
      .eq('class_id', enrollment['class_id'])
      .neq('status', 'cancelled')
      .not('event_id', 'is', null);
    if (sessionError) return readFailed('課堂', sessionError);

    const eventIds = (sessionRows ?? [])
      .map((row) => (row as Record<string, unknown>)['event_id'] as string)
      .filter(Boolean);

    if (eventIds.length > 0) {
      const { data: attendanceRows, error: attendanceError } = await supabase
        .from('attendance_records')
        .select('status')
        .eq('student_id', enrollment['student_id'])
        .in('event_id', eventIds);
      if (attendanceError) return readFailed('出勤', attendanceError);

      statuses = (attendanceRows ?? []).map(
        (row) => (row as Record<string, unknown>)['status'] as AttendanceStatus,
      );
    }
  }

  return {
    packs,
    purchased: packs.reduce((sum, pack) => sum + pack.purchasedCount, 0),
    released: packs.reduce((sum, pack) => sum + pack.releasedCount, 0),
    deducted: countDeductedSessions(statuses, leaveDeductsSession),
    remaining: remainingSessions(packs, statuses, leaveDeductsSession),
    leaveDeductsSession,
  };
}

const app = new OpenAPIHono<AppEnv>();

// ============================================================
// GET /api/session-packs?enrollmentId=...
// ============================================================
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['SessionPacks'],
    summary: '某個報名的堂數帳（含推導出的剩餘堂數）',
    request: { query: z.object({ enrollmentId: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(SessionPackSchema),
              summary: z.object({
                purchased: z.number(),
                /** 沒收錢、收回的堂數 */
                released: z.number(),
                deducted: z.number(),
                /** 可以是負數 —— 堂數用完不硬擋上課，負數就是該追補買的訊號 */
                remaining: z.number(),
                leaveDeductsSession: z.boolean(),
              }),
            }),
          },
        },
      },
      404: { description: '報名不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: {
        description: '讀取失敗（#1928），不回算錯的剩餘堂數',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { enrollmentId } = c.req.valid('query');

    const result = await summariseEnrollment(
      supabase,
      enrollmentId,
      orgId,
      c.get('auth')?.pool,
      scopeCampusIds(getCampusScope(c)),
    );

    if ('error' in result) {
      if (result.error === 'READ_FAILED') {
        console.error(`[session-packs] ${result.step}讀取失敗：${result.message}`);
        return c.json({ error: '讀取堂數資料失敗，請稍後再試', code: 'READ_FAILED' }, 500);
      }
      return c.json({ error: '報名不存在', code: 'NOT_FOUND' }, 404);
    }

    return c.json(
      {
        data: result.packs,
        summary: {
          purchased: result.purchased,
          released: result.released,
          deducted: result.deducted,
          remaining: result.remaining,
          leaveDeductsSession: result.leaveDeductsSession,
        },
      },
      200,
    );
  },
);

// ============================================================
// POST /api/session-packs —— 買一包
// ============================================================
app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['SessionPacks'],
    summary: '記錄一次堂數購買',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              enrollmentId: DbUuidSchema,
              purchasedCount: z.number().int().positive(),
              purchasedAt: z.string().date().optional(),
              // 受訪公司不設效期，通用設計留空間（規則 1）
              expiresAt: z.string().date().nullable().optional(),
              invoiceItemId: DbUuidSchema.optional(),
              note: z.string().optional(),
            }),
          },
        },
      },
    },
    responses: {
      201: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: SessionPackSchema }) } },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: {
        description: '報名或帳單明細不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const body = c.req.valid('json');

    // 分校範圍（#2147）：範圍外的報名跟不存在一樣
    const campusIds = scopeCampusIds(getCampusScope(c));
    let enrollmentQuery = supabase
      .from('enrollments')
      .select(campusIds === null ? 'id' : 'id, classes!inner(campus_id)')
      .eq('id', body.enrollmentId)
      .eq('org_id', orgId);
    if (campusIds) enrollmentQuery = enrollmentQuery.in('classes.campus_id', campusIds);
    const { data: enrollment } = await enrollmentQuery.maybeSingle();

    if (!enrollment) {
      return c.json({ error: '報名不存在', code: 'NOT_FOUND' }, 404);
    }

    // #2493 W6：明細原本連 org 都沒驗（c1）—— 掛到別校／別 org 帳單的明細上，那張帳單就作廢不了
    //（invoices.ts 的 HAS_SESSION_PACK）。必須是同 org、**同一筆報名**的明細；報名已過分校範圍，分校跟著它走。
    if (body.invoiceItemId) {
      const { data: item } = await supabase
        .from('invoice_items')
        .select('id, invoices!inner(org_id)')
        .eq('id', body.invoiceItemId)
        .eq('enrollment_id', body.enrollmentId)
        .eq('invoices.org_id', orgId)
        .maybeSingle();
      if (!item) {
        return c.json({ error: '帳單明細不存在', code: 'NOT_FOUND' }, 404);
      }
    }

    const { data, error } = await supabase
      .from('session_packs')
      .insert({
        org_id: orgId,
        enrollment_id: body.enrollmentId,
        purchased_count: body.purchasedCount,
        // 台北時間，不是 UTC —— 見 lib/taipei-date.ts 檔頭
        purchased_at: body.purchasedAt ?? getCurrentTaipeiDateString(),
        expires_at: body.expiresAt ?? null,
        invoice_item_id: body.invoiceItemId ?? null,
        note: body.note ?? null,
        created_by: userId,
      })
      .select('*')
      .single();

    if (error || !data) {
      return c.json({ error: error?.message ?? '建立失敗', code: 'DB_ERROR' }, 500);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'session_pack',
        resourceId: data['id'] as string,
        action: 'create',
      },
      waitUntilFrom(c),
    );

    return c.json({ data: toSessionPack(data as Record<string, unknown>) }, 201);
  },
);

// ============================================================
// DELETE /api/session-packs/:id —— 買錯了
// ============================================================
app.openapi(
  createRoute({
    method: 'delete',
    path: '/{id}',
    tags: ['SessionPacks'],
    summary: '刪除一筆堂數購買',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ success: z.boolean() }) } },
      },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');

    // 分校範圍（#2147）：這包所屬報名的班在範圍內才刪得到；範圍外跟不存在一樣
    const campusIds = scopeCampusIds(getCampusScope(c));
    let existingQuery = supabase
      .from('session_packs')
      .select(campusIds === null ? 'id' : 'id, enrollments!inner(classes!inner(campus_id))')
      .eq('id', id)
      .eq('org_id', orgId);
    if (campusIds) existingQuery = existingQuery.in('enrollments.classes.campus_id', campusIds);
    const { data: existing } = await existingQuery.maybeSingle();

    if (!existing) {
      return c.json({ error: '堂數記錄不存在', code: 'NOT_FOUND' }, 404);
    }

    // 刪完 trigger 反查不到（#2496）：先算好分校
    const auditCampusIds = await auditCampusIdsBeforeDelete(supabase, 'session_pack', id);
    await supabase.from('session_packs').delete().eq('id', id).eq('org_id', orgId);

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'session_pack',
        resourceId: id,
        action: 'delete',
        campusIds: auditCampusIds,
      },
      waitUntilFrom(c),
    );

    return c.json({ success: true }, 200);
  },
);

export default app;
