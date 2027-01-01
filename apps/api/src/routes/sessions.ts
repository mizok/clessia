import { loadAttendanceModes } from '../lib/attendance-mode';
import { loadMakeupHolders, MAKEUP_COVERED_DETAIL } from '../lib/makeup-uncancel';
import { OCCUPYING_SESSION_STATUSES } from '../lib/session-occupancy';
import { completeTakenSessions } from '../lib/session-completion';
import { fillUncancelledAttendance } from '../lib/uncancel-attendance';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { loadDisplayName } from '../lib/display-name';
import { waitUntilFrom } from '../lib/wait-until';
import {
  notifyRosterChange,
  queueScheduleChangeNotice,
  retryParentNotice,
} from '../lib/notify-schedule';
import type { AppEnv } from '../index';
import { requireAdminPermission } from '../middleware/auth';
import { DbUuidSchema } from '../lib/validation';
import { buildSubstitutedAwayEntries, type SubstitutedAwayRow } from './sessions/substituted-away';
import {
  describeChange,
  SCHEDULE_CHANGE_TYPES,
  SESSION_HISTORY_TYPES,
  type ChangeLogRow,
  type ChangeType,
} from './sessions/change-log';
import { logAudit, formatAuditSessionResourceName } from '../utils/audit';
import {
  assertSessionOperable,
  SessionCancelledError,
  SessionCompletedError,
  SessionUnassignedError,
} from '../domain/session-assignment/session-operation-guard';
import { planBatchUpdateTime } from '../domain/session-assignment/batch-update-time-planner';
import { toWeekdayFromString } from '../domain/session-assignment/time-utils';
import { inChunks } from '../lib/in-chunks';
import {
  isDeadlock,
  previewSessionMeals,
  SESSIONS_BUSY,
  writeSessionBatch,
  type SessionUpdate,
} from '../lib/session-batch-write';
import {
  mealAuditDetails,
  MealsChangedError,
  type SessionDayChange,
  type SessionMealChoice,
  type SessionMealPlan,
} from '../lib/session-meals';
import { noticeWaivedAttended } from '../lib/waived-attended';
import {
  backText,
  noticeMissedBills,
  noticeMissedMakeups,
  type MissedMakeup,
} from '../lib/missed-bill-notice';
import {
  backfillMovedSessions,
  clearedAttendanceDetails,
  isAttendanceTaken,
  isSessionHeld,
  loadSessionAttendance,
  SESSION_HELD_MESSAGE,
  toSlot,
} from '../lib/session-move-attendance';
import type { Context } from 'hono';
import type { Pool } from 'pg';
import {
  createMakeupSessionInTx,
  designateMakeupInTx,
  makeupCandidates,
  replaceAttendeesInTx,
  type MakeupCandidate,
  type ReplacedRoster,
  type RosterSideEffects,
  lockForMakeupInTx,
  MakeupError,
  type CreateMakeupInput,
  type MakeupErrorCode,
} from '../lib/makeup-session';
import { getAuth } from '../lib/get-auth';
import { withTx } from '../lib/pg-tx';
import { checkSessionDelete, deleteSession } from '../lib/session-delete';
import { hasPermission } from '../lib/permissions';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { hasSessionEndedByNow } from '../lib/session-end-time';
import { sliceDerivedPage } from '../lib/derived-page';
import {
  countEnrolledOn,
  tallyAttendanceCounts,
  type AttendanceTally,
  type EnrollmentRange,
  ENROLLED_STATUSES,
  ENROLLED_STATUS_OR,
  ENROLLMENT_RANGE_COLUMNS,
  toEnrollmentRange,
  type EnrollmentRangeRow,
} from '../lib/session-roster';
import {
  campusFilterIds,
  getCampusScope,
  isCampusAllowed,
  type CampusScope,
} from '../lib/campus-scope';
import { changeLogViaSql } from '../lib/change-log-sql';
import {
  attendanceCountsViaSql,
  enrollmentRangesViaSql,
  latestChangesViaSql,
} from '../lib/session-list-sql';
import { classWriteScope, resourceCampusAllowed } from '../lib/campus-write-guard';
import { findInOrg } from '../lib/org-scope';
import { teacherDay } from '../lib/teacher-eligibility';
import {
  applyAttendanceTakenFilter,
  ensureAttendanceSessionEvents,
  eventsJoinModifier,
} from '../lib/attendance-session-events';

// ============================================================
// Schemas
// ============================================================

const DateSchema = z
  .string()
  .date()
  .openapi({ description: '日期（YYYY-MM-DD）', example: '2026-02-24' });

const TimeSchema = z
  .string()
  .regex(/^\d{2}:\d{2}$/)
  .openapi({ description: '時間（HH:mm）', example: '14:30' });

const SessionStatusSchema = z
  .enum(['scheduled', 'completed', 'cancelled'])
  .openapi('SessionStatus');

const SessionAssignmentStatusSchema = z
  .enum(['assigned', 'unassigned'])
  .openapi('SessionAssignmentStatus');

// 從 `SESSION_HISTORY_TYPES` 導出 —— 這份清單以前是手抄的，`makeup` 上線當天就漏了。
const SessionHistoryTypeSchema = z.enum(SESSION_HISTORY_TYPES).openapi('SessionHistoryType');

const SessionListQuerySchema = z
  .object({
    from: DateSchema.optional(),
    to: DateSchema.optional(),
    campusId: DbUuidSchema.optional().openapi({ description: '分校 ID（單一，舊版）' }),
    campusIds: z.string().optional().openapi({ description: '分校 ID（逗號分隔，多選）' }),
    courseId: DbUuidSchema.optional().openapi({ description: '課程 ID（單一，舊版）' }),
    courseIds: z.string().optional().openapi({ description: '課程 ID（逗號分隔，多選）' }),
    teacherId: DbUuidSchema.optional().openapi({ description: '教師 ID（單一）' }),
    teacherIds: z.string().optional().openapi({ description: '教師 ID（逗號分隔，多選）' }),
    classIds: z.string().optional().openapi({ description: '班級 ID（逗號分隔，多選）' }),
    classId: DbUuidSchema.optional().openapi({ description: '班級 ID' }),
    page: z.coerce.number().optional().openapi({ description: '頁碼' }),
    pageSize: z.coerce.number().optional().openapi({ description: '每頁筆數' }),
    statuses: z
      .string()
      .optional()
      .openapi({ description: '課堂狀態（逗號分隔）：scheduled,completed,cancelled' }),
    assignmentStatus: z
      .enum(['assigned', 'unassigned'])
      .optional()
      .openapi({ description: '指派狀態' }),
    /**
     * 有沒有點名過。**跟 `/api/attendance/sessions` 的同名參數是同一個概念**——
     * 語意刻意對齊那支（`attendance.ts` 的 `attendanceTaken`），不是各自定義一次：
     * 儀表板「未點名課堂」的數字來自那支，本頁的深連結與「今日未點名」pill
     * 要接同一個答案，不然兩處的數字會漂移。
     */
    attendanceTaken: z
      .enum(['true', 'false'])
      .optional()
      .transform((value) => (value === undefined ? undefined : value === 'true'))
      .openapi({ description: '有沒有點名過' }),
    /**
     * 只回「已經上完」的課堂 —— 跟 `/api/attendance/sessions` 的同名參數是
     * 同一支 `hasSessionEndedByNow()`（lib/session-end-time.ts）。配
     * `attendanceTaken=false` 一次查出「沒點名而且已經上完」，儀表板卡片與
     * 本頁的深連結才不會因為「今天還在進行中的課」而對不上數字。
     *
     * 配這個參數時**不走 DB 分頁** —— 「上完了沒」是推導值，DB 濾不掉，
     * 撈候選集合（見下方 `SESSIONS_ENDED_ONLY_CANDIDATE_LIMIT`）、應用層過濾、
     * `sliceDerivedPage` 切頁，跟 `/api/attendance/sessions` 同一個形狀。
     */
    endedOnly: z
      .enum(['true'])
      .optional()
      .transform((value) => value === 'true')
      .openapi({ description: '只回已經上完的課堂' }),
  })
  .openapi('SessionListQuery');

const SessionIdParamsSchema = z
  .object({
    id: DbUuidSchema.openapi({ description: '課堂 ID' }),
  })
  .openapi('SessionIdParams');

const SessionMakeupLinkSchema = z
  .object({
    id: DbUuidSchema,
    sessionDate: DateSchema,
    status: SessionStatusSchema,
  })
  .openapi('SessionMakeupLink');

const MakeupCandidateSchema = z
  .object({
    id: DbUuidSchema,
    sessionDate: DateSchema,
    startTime: TimeSchema,
    endTime: TimeSchema,
  })
  .openapi('MakeupCandidate');

const MakeupCandidateListResponseSchema = z
  .object({ data: z.array(MakeupCandidateSchema) })
  .openapi('MakeupCandidateListResponse');

/** 不回金額：排課的人看不到錢，只知道退過了 */
const MakeupAttendeeSchema = z
  .object({
    studentId: DbUuidSchema,
    name: z.string(),
    /** 預設勾不勾 */
    checked: z.boolean(),
    /** 那堂已經出席，不能取消勾 */
    attended: z.boolean(),
    /** 那堂請假了 */
    onLeave: z.boolean(),
    notes: z.array(
      z.enum(['refunded', 'not_enrolled_then', 'no_sessions_left', 'class_end_unbilled']),
    ),
    /** 堂數制還剩幾堂；不是堂數制＝null */
    sessionsLeft: z.number().int().nullable(),
    /** 不勾他時那天的餐：會取消／今天的照收／已開進帳單；沒有餐、那天還有別的課＝null */
    meal: z.enum(['cancel', 'today', 'billed']).nullable(),
  })
  .openapi('MakeupAttendee');

const SessionListItemSchema = z
  .object({
    id: DbUuidSchema,
    sessionDate: DateSchema,
    startTime: TimeSchema,
    endTime: TimeSchema,
    status: SessionStatusSchema,
    classId: DbUuidSchema,
    className: z.string(),
    courseId: DbUuidSchema,
    courseName: z.string(),
    campusId: DbUuidSchema,
    campusName: z.string(),
    teacherId: DbUuidSchema.nullable(),
    teacherName: z.string().nullable(),
    assignmentStatus: SessionAssignmentStatusSchema,
    hasChanges: z.boolean(),
    /**
     * 最新一筆異動（照 `created_at`），課塊寫「代課・原 X」用（#1194）。沒有異動是 null。
     * `hasChanges` 留著：舊呼叫端只看它。
     */
    latestChange: z
      .object({
        type: z.enum(SCHEDULE_CHANGE_TYPES),
        reason: z.string().nullable(),
        originalTeacherName: z.string().nullable(),
        originalDate: DateSchema.nullable(),
        originalStartTime: TimeSchema.nullable(),
        originalEndTime: TimeSchema.nullable(),
        createdAt: z.string(),
      })
      .nullable(),
    /** 這堂補的是哪一堂停課（#499 正向）。一般課堂是 null。 */
    makeupFor: SessionMakeupLinkSchema.nullable(),
    /**
     * 這堂停課被哪一堂**有效的**補課補了（#499 反向）。
     * 停掉的補課不算 —— 排除條件跟部分唯一索引的述詞一致，見 `mapSessionMakeup`。
     */
    madeUpBy: SessionMakeupLinkSchema.nullable(),
    /** 收班時補建、本來還沒排的課（#3404）：標「收班時還沒排」，不算停課 */
    unscheduledAtClassEnd: z.boolean(),

    // ── 出勤摘要 ──────────────────────────────────────────────────────────
    //
    // ⚠️ **這五個以前沒有被宣告，而 `mapSession` 一直在回、web 一直在用**
    // （issue #611）。這個框架**不驗 response**，所以漂移了很久沒有任何訊號 ——
    // 唯一的後果是 OpenAPI 文件說謊，而讀那份文件的人不在場。
    //
    // 現在 `mapSession` 的回傳型別錨定到 `z.infer<typeof SessionListItemSchema>`，
    // **多回一個沒宣告的欄位會變成編譯期的 `TS2353`**。
    /**
     * 這堂課的出勤事件（點名入口要用）。`null` = 停課 —— 停課刻意不補建 event（#123），
     * 其餘狀態在查詢前已由 `ensureAttendanceSessionEvents` 補齊。
     */
    eventId: DbUuidSchema.nullable(),
    /** 這堂課的出勤事件被點名的時間；`null` = 還沒點名 */
    attendanceTakenAt: z.string().nullable(),
    /**
     * 這堂課所屬班級**課堂當天**在籍的人數（分母）—— `lib/session-roster.ts` 的
     * `countEnrolledOn`，跟 `/api/attendance/sessions` 與點名名單同一份規則（#950）
     */
    attendanceEnrolledCount: z.number(),
    attendancePresentCount: z.number(),
    attendanceOnLeaveCount: z.number(),
    attendanceAbsentCount: z.number(),
  })
  .openapi('SessionListItem');

const SessionListResponseSchema = z
  .object({
    data: z.array(SessionListItemSchema),
    meta: z.object({
      total: z.number(),
      page: z.number(),
      pageSize: z.number(),
      totalPages: z.number(),
      monthUnassignedCount: z.number(),
      todayPendingAttendanceCount: z.number(),
      /** 狀態篩選有指定且不含停課時，同一組其他條件下被藏起來的停課數；否則 0 */
      hiddenCancelledCount: z.number(),
    }),
  })
  .openapi('SessionListResponse');

const SessionChangeItemSchema = z
  .object({
    id: DbUuidSchema,
    changeType: SessionHistoryTypeSchema,
    originalSessionDate: DateSchema.nullable(),
    originalStartTime: TimeSchema.nullable(),
    originalEndTime: TimeSchema.nullable(),
    newSessionDate: DateSchema.nullable(),
    newStartTime: TimeSchema.nullable(),
    newEndTime: TimeSchema.nullable(),
    originalTeacherId: DbUuidSchema.nullable(),
    originalTeacherName: z.string().nullable(),
    substituteTeacherId: DbUuidSchema.nullable(),
    substituteTeacherName: z.string().nullable(),
    operationSource: z.enum(['single', 'batch']).nullable(),
    /** 同一次批次操作共用的識別碼（#1195）；單堂、與 #1195 之前的舊資料為 null */
    batchId: z.string().nullable(),
    reason: z.string().nullable(),
    createdByName: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi('SessionChangeItem');

const SessionChangesResponseSchema = z
  .object({
    data: z.array(SessionChangeItemSchema),
  })
  .openapi('SessionChangesResponse');

/** 停課、調課、恢復上課那天的餐（#3479）：預覽列出來的每一份都要選到，少一份多一份都回 409 */
const MealIdsSchema = z.array(DbUuidSchema).max(10000).default([]);
const SessionMealChoiceSchema = z
  .object({
    cancel: MealIdsSchema,
    keep: MealIdsSchema,
    restore: MealIdsSchema,
    drop: MealIdsSchema,
  })
  .openapi('SessionMealChoice');

const SessionMealSchema = z.object({
  mealId: z.string(),
  studentId: z.string(),
  studentName: z.string(),
  date: DateSchema,
  today: z.boolean(),
  classId: z.string(),
  /** 只來試聽的：不會收到課務通知，要請行政自己通知 */
  trialOnly: z.boolean(),
  /** 餐訂在哪一校；別校的也列，已開帳的別校餐要請那校處理 */
  campusName: z.string(),
});
const SessionMealPlanSchema = z
  .object({
    /** 那天沒課了、可以取消的；`elsewhere`＝那天還有課的別校 */
    cancellable: z.array(SessionMealSchema.extend({ elsewhere: z.array(z.string()) })),
    /** 已經開進帳單，這裡不動 */
    billed: z.array(SessionMealSchema),
    /** 之前因為沒課取消、現在又有課的 */
    restorable: z.array(
      // `restoreCampusName`＝選訂回的話會訂在哪一校
      SessionMealSchema.extend({ onLeave: z.boolean(), restoreCampusName: z.string() }),
    ),
  })
  .openapi('SessionMealPlan');

/** 單堂停課、調課：`dryRun` 只列那天的餐，什麼都不寫 */
const MealFields = {
  dryRun: z.boolean().optional(),
  meals: SessionMealChoiceSchema.optional(),
};

const CancelSessionBodySchema = z
  .object({
    reason: z.string().max(500).optional().openapi({ description: '停課原因' }),
    ...MealFields,
  })
  .openapi('CancelSessionBody');

const SubstituteSessionBodySchema = z
  .object({
    substituteTeacherId: DbUuidSchema.openapi({ description: '代課老師 ID' }),
    reason: z.string().max(500).optional().openapi({ description: '代課原因' }),
  })
  .openapi('SubstituteSessionBody');

const RescheduleSessionBodySchema = z
  .object({
    newSessionDate: DateSchema,
    newStartTime: TimeSchema,
    newEndTime: TimeSchema,
    reason: z.string().max(500).optional().openapi({ description: '調課原因' }),
    ...MealFields,
  })
  .openapi('RescheduleSessionBody');

const BatchSessionTargetSchema = z
  .object({
    sessionIds: z.array(DbUuidSchema).min(1).max(1000),
    dryRun: z.boolean().optional(),
  })
  .openapi('BatchSessionTarget');

const BatchAssignTeacherBodySchema = z
  .object({
    sessionIds: z.array(DbUuidSchema).min(1).max(1000),
    teacherId: DbUuidSchema,
    includeAssigned: z.boolean().default(false),
    dryRun: z.boolean().default(false),
  })
  .openapi('SessionBatchAssignTeacherBody');

const BatchAssignConflictSchema = z
  .object({
    sessionId: DbUuidSchema,
    sessionDate: DateSchema,
    startTime: TimeSchema,
    endTime: TimeSchema,
    conflictWithSessionId: DbUuidSchema,
  })
  .openapi('SessionBatchAssignConflict');

const BatchAssignTeacherResultSchema = z
  .object({
    updated: z.number(),
    skippedConflicts: z.number(),
    skippedNotEligible: z.number(),
    conflicts: z.array(BatchAssignConflictSchema),
    dryRun: z.boolean(),
  })
  .openapi('SessionBatchAssignTeacherResult');

const BatchUpdateTimeBodySchema = BatchSessionTargetSchema.extend({
  startTime: TimeSchema,
  endTime: TimeSchema,
}).openapi('SessionBatchUpdateTimeBody');

const BatchCancelBodySchema = BatchSessionTargetSchema.extend({
  meals: SessionMealChoiceSchema.optional(),
  reason: z.string().max(500).optional(),
}).openapi('SessionBatchCancelBody');

const BatchUncancelBodySchema = BatchSessionTargetSchema.extend({
  meals: SessionMealChoiceSchema.optional(),
}).openapi('SessionBatchUncancelBody');

const BatchSessionConflictSchema = z
  .object({
    sessionId: DbUuidSchema,
    sessionDate: DateSchema,
    reason: z.enum([
      'status_not_editable',
      'status_not_cancellable',
      'status_not_reopenable',
      'class_conflict',
      'teacher_conflict',
      'unassigned',
      'same_teacher',
      'teacher_not_eligible',
      'no_change',
      'already_held',
      'makeup_target_already_covered',
    ]),
    detail: z.string(),
    conflictingSessionId: DbUuidSchema.optional(),
  })
  .openapi('SessionBatchConflict');

const BatchSessionActionResultSchema = z
  .object({
    /** 影響幾堂。`dryRun` 時是「會影響幾堂」、不寫入，五支批次同一套（#3214） */
    updated: z.number(),
    skipped: z.number(),
    processableIds: z.array(DbUuidSchema),
    conflicts: z.array(BatchSessionConflictSchema),
    dryRun: z.boolean(),
    /** 只有復課會帶：出勤回補失敗幾位（#3229）。沒帶＝沒有失敗；null＝有失敗但不知道幾位 */
    attendanceBackfillFailed: z.number().int().nullable().optional(),
    /** 停課、調課、恢復上課的預覽才帶：那天的餐（#3479） */
    meals: SessionMealPlanSchema.optional(),
  })
  .openapi('SessionBatchActionResult');

/** 單堂停課、調課：預覽時帶那天的餐 */
const SingleSessionResultSchema = z
  .object({ success: z.boolean(), meals: SessionMealPlanSchema.optional() })
  .openapi('SingleSessionResult');

const SuccessResponseSchema = z
  .object({
    success: z.boolean(),
  })
  .openapi('SessionSuccessResponse');

const ErrorSchema = z
  .object({
    error: z.string(),
    code: z.string().optional(),
  })
  .openapi('SessionError');

// ============================================================
// Helpers
// ============================================================

function toHHmm(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.slice(0, 5);
}

function normalizeTime(value: string): string {
  return value.length >= 5 ? value.slice(0, 5) : value;
}

function toMinutes(value: string): number {
  const [h = '0', m = '0'] = normalizeTime(value).split(':');
  return Number(h) * 60 + Number(m);
}

function isTimeOverlap(startA: string, endA: string, startB: string, endB: string): boolean {
  return toMinutes(startA) < toMinutes(endB) && toMinutes(startB) < toMinutes(endA);
}

/**
 * 批次寫入的分校範圍（#1110、#1221）：任一堂不在呼叫者範圍內 → 整批拒絕（計畫席裁）。
 * `campusById` 用班級 id 或課堂 id 當鍵都行，`ids` 對得上就好。
 * 受限管理員畫面上看不到別校的課，送進來就是前端 bug 或試探，fail-closed 而且看得見；
 * 當成「不符資格」跳過會混進 skipped 裡沒人發現。判準跟 `classWriteScope` 同一份。
 */
function batchOutOfCampusScope(
  scope: CampusScope,
  ids: readonly string[],
  campusById: ReadonlyMap<string, string | null>,
): boolean {
  return scope !== null && ids.some((id) => !resourceCampusAllowed(scope, campusById.get(id)));
}

type BatchSessionConflictReason =
  | 'status_not_editable'
  | 'status_not_cancellable'
  | 'status_not_reopenable'
  | 'class_conflict'
  | 'teacher_conflict'
  | 'unassigned'
  | 'same_teacher'
  | 'teacher_not_eligible'
  | 'no_change'
  | 'already_held'
  | 'makeup_target_already_covered';

interface BatchSessionConflictItem {
  readonly sessionId: string;
  readonly sessionDate: string;
  readonly reason: BatchSessionConflictReason;
  readonly detail: string;
  readonly conflictingSessionId?: string;
}

interface SessionOperationState {
  readonly assignmentStatus: 'assigned' | 'unassigned';
  readonly status: 'scheduled' | 'completed' | 'cancelled';
  readonly classId: string;
  readonly className?: string | null;
  readonly courseName?: string | null;
  readonly campusName?: string | null;
  readonly sessionDate: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly teacherId: string | null;
  readonly teacherName: string | null;
}

interface SingleSessionChangeInsertInput {
  readonly orgId: string;
  readonly sessionId: string;
  readonly changeType: 'cancellation' | 'substitute' | 'reschedule' | 'uncancel';
  readonly sessionState: SessionOperationState;
  readonly createdByName: string | null;
  readonly reason?: string | null;
  readonly substituteTeacherId?: string | null;
  readonly newSessionDate?: string | null;
  readonly newStartTime?: string | null;
  readonly newEndTime?: string | null;
}

interface BatchSessionChangeState extends SessionOperationState {
  readonly sessionId: string;
}

interface BatchSessionChangeInsertInput {
  readonly orgId: string;
  readonly createdByName: string | null;
  readonly changeType: 'cancellation' | 'reschedule' | 'uncancel' | 'time_change';
  /**
   * 同一次批次呼叫共用的識別碼（#1195）。**必填** —— optional 的話漏傳的呼叫點會靜靜寫成 null，
   * 那一批在 /admin/changes 就收不起來，而且沒有任何訊號（charter 1155 §二）
   */
  readonly batchId: string;
  readonly sessionStates: readonly BatchSessionChangeState[];
  readonly reason?: string | null;
  readonly newStartTime?: string | null;
  readonly newEndTime?: string | null;
}

function mapSession(
  row: Record<string, unknown>,
  latestChange: z.infer<typeof SessionListItemSchema>['latestChange'],
  attendanceTally: Map<string, AttendanceTally>,
  enrollmentRanges: readonly EnrollmentRange[],
): z.infer<typeof SessionListItemSchema> {
  const classRow = row['classes'] as Record<string, unknown> | null;
  const courseRow = classRow?.['courses'] as Record<string, unknown> | null;
  const campusRow = classRow?.['campuses'] as Record<string, unknown> | null;
  const teacherRow = row['staff'] as Record<string, unknown> | null;
  const eventRow = row['events'] as Record<string, unknown> | null;

  const eventId = row['event_id'] as string | null;
  const classId = row['class_id'] as string;
  const attendanceCounts = eventId ? attendanceTally.get(eventId) : undefined;
  const sessionDate = row['session_date'] as string;

  return {
    id: row['id'] as string,
    sessionDate,
    startTime: toHHmm(row['start_time'] as string | null) ?? '',
    endTime: toHHmm(row['end_time'] as string | null) ?? '',
    status: row['status'] as 'scheduled' | 'completed' | 'cancelled',
    classId,
    className: (classRow?.['name'] as string | undefined) ?? '',
    courseId: (courseRow?.['id'] as string | undefined) ?? '',
    courseName: (courseRow?.['name'] as string | undefined) ?? '',
    campusId: (campusRow?.['id'] as string | undefined) ?? '',
    campusName: (campusRow?.['name'] as string | undefined) ?? '',
    teacherId: (row['teacher_id'] as string | null) ?? null,
    teacherName: (teacherRow?.['display_name'] as string | undefined) ?? null,
    assignmentStatus: (row['assignment_status'] as 'assigned' | 'unassigned' | null) ?? 'assigned',
    hasChanges: latestChange !== null,
    latestChange,
    attendanceTakenAt: (eventRow?.['attendance_taken_at'] as string | null) ?? null,
    eventId: eventId ?? null,
    attendanceEnrolledCount: countEnrolledOn(enrollmentRanges, classId, {
      date: sessionDate,
      startTime: row['start_time'] as string,
      endTime: row['end_time'] as string,
      attendeeIds: row['attendee_ids'] as string[] | null,
    }),
    attendancePresentCount: attendanceCounts?.presentCount ?? 0,
    attendanceOnLeaveCount: attendanceCounts?.onLeaveCount ?? 0,
    attendanceAbsentCount: attendanceCounts?.absentCount ?? 0,
    ...mapSessionMakeup(row),
    unscheduledAtClassEnd: Boolean(row['class_end_run_id']),
  };
}

/** 補課連結的一端（`makeup_for` 正向 / `made_up_by` 反向共用這個形狀） */
export interface SessionMakeupLink {
  readonly id: string;
  readonly sessionDate: string;
  readonly status: 'scheduled' | 'completed' | 'cancelled';
}

/**
 * 補課的兩個方向（#499）。**自我參照 FK，PostgREST 對兩個方向回不同的形狀**，
 * 本機實測（2026-09-07）：
 *
 * | 方向 | select | 空的時候回 |
 * | --- | --- | --- |
 * | 正向「這堂補的是哪一堂」 | `makeup_for:makeup_for_session_id(...)` | `null`（to-one） |
 * | 反向「這堂停課被誰補了」 | `made_up_by:sessions!makeup_for_session_id(...)` | `[]`（to-many） |
 *
 * 兩者可以並存不歧義；**hint 用欄位名不是約束名**（用約束名回 `PGRST200`）。
 *
 * ---
 *
 * ⚠️ **反向的陣列裡含停掉的補課**，所以要自己濾。排除條件**必須跟部分唯一索引的
 * 述詞逐字一致** —— `20260906083827_add_session_makeup.sql` 的
 * `WHERE makeup_for_session_id IS NOT NULL AND status <> 'cancelled'`
 * （陣列裡每一列的 `makeup_for_session_id` 依定義都是我，所以這裡只剩 `status <> 'cancelled'`）。
 *
 * 不一致的話，「有幾堂補課」與「有幾堂**有效的**補課」會給出不同答案，
 * 而可補清單會列出一個存進去會被索引拒絕的選項。
 *
 * **不要拿 `normalizeRelationRow` 處理反向** —— 它取的是 `[0]`，
 * 停掉的那筆排在前面時會被選中，而那是一堂沒有發生的補課。
 */
export function mapSessionMakeup(row: Record<string, unknown>): {
  makeupFor: SessionMakeupLink | null;
  madeUpBy: SessionMakeupLink | null;
} {
  const toLink = (value: Record<string, unknown> | null): SessionMakeupLink | null =>
    value
      ? {
          id: value['id'] as string,
          sessionDate: value['session_date'] as string,
          status: value['status'] as SessionMakeupLink['status'],
        }
      : null;

  const madeUpByRows = Array.isArray(row['made_up_by'])
    ? (row['made_up_by'] as Array<Record<string, unknown>>)
    : row['made_up_by']
      ? [row['made_up_by'] as Record<string, unknown>]
      : [];

  // 1:1 由部分唯一索引保證 —— 有效的補課至多一堂
  const effectiveMakeup = madeUpByRows.find((makeupRow) => makeupRow['status'] !== 'cancelled');

  return {
    makeupFor: toLink(normalizeRelationRow(row['makeup_for'])),
    madeUpBy: toLink(effectiveMakeup ?? null),
  };
}

/**
 * 課堂列表的 select。**抽出來是為了讓它可以被斷言**（#499）。
 *
 * ⚠️ **補課的兩個 embed 都不能加 `!inner`。** 本機 PostgREST 實測（2026-09-07，
 * api-2 先發現、本席獨立復現）：
 *
 * | select | 回幾筆 |
 * | --- | --- |
 * | 兩個方向都不加 `!inner` | **19**（全部） |
 * | 正向加 `!inner` | **0** |
 * | 反向加 `!inner` | **0** |
 *
 * `!inner` 會把「沒有補課連結的課堂」整批篩掉 —— 也就是**幾乎所有課堂**。
 * 症狀是**課表突然空了**，而那離原因很遠，沒有人會想到是一個 embed 的修飾字。
 *
 * **為什麼下一個人會想加它**：`classes!inner` / `courses!inner` 就在上面幾行，
 * 兩個補課 embed 沒有 `!inner` **看起來像漏寫的不對稱**，
 * 而「補齊它」是一個看起來像改進的動作。
 *
 * `events` 那個修飾字是**有條件的**（只有在要用 `attendance_taken_at` 篩父列時才加
 * `!inner`），跟補課這兩個不同 —— 見 `eventsJoinModifier`。
 */
export function sessionListSelect(requireEvent: boolean): string {
  return `
      id, session_date, start_time, end_time, status, assignment_status,
      class_id, teacher_id, event_id, class_end_run_id, attendee_ids,
      classes!inner (
        name, campus_id,
        courses!inner ( id, name ),
        campuses!inner ( id, name )
      ),
      staff ( display_name ),
      events${eventsJoinModifier(requireEvent)} ( attendance_taken_at ),
      makeup_for:makeup_for_session_id ( id, session_date, status ),
      made_up_by:sessions!makeup_for_session_id ( id, session_date, status )
    `;
}

/**
 * 課堂所屬班級的分校 —— `sessions` 沒有 `campus_id`，只能經
 * `class_id → classes.campus_id` 間接取得（呼叫端要 embed `classes(campus_id)`）。
 *
 * ⚠️ **回 `null` 會被 `isCampusAllowed` 當成「不指名分校」而放行。**
 * 今天不會發生：`classes.campus_id` 與 `sessions.class_id` 都是 `NOT NULL`
 * （2026-09-07 查 `information_schema` 確認），而呼叫端用 `classes!inner`，
 * 所以撈得到 session 就一定撈得到 campus。
 * **那是一個成立的前提，不是一個被守著的前提** —— 哪天 `campus_id` 變成
 * nullable，這裡要跟著改成拒絕。
 */
export function sessionCampusId(row: Record<string, unknown>): string | null {
  const classRow = normalizeRelationRow(row['classes']);
  return (classRow?.['campus_id'] as string | null | undefined) ?? null;
}

/** 可補清單的上限。**這是安全閥不是容量規劃** —— 見 `listMakeupCandidatesRoute` 的檔頭。 */
const MAKEUP_CANDIDATE_LIMIT = 100;

/**
 * 可補清單：這個班裡「**還沒有被補過**」的停課課堂（#499，使用者 2026-09-07 裁定隱藏已補過的）。
 *
 * ⚠️ **排除條件不是另外寫一份,是重用 `mapSessionMakeup`** —— 它算出來的 `madeUpBy`
 * 已經是「**有效的**補課」（停掉的補課不算,見該函式）。所以「可補」就是 `madeUpBy === null`。
 *
 * **為什麼要重用而不是在這裡再寫一次 `status <> 'cancelled'`**：
 * `20260906083827_add_session_makeup.sql:44-45` 那支 migration 自己寫著
 *
 * > 可補清單的排除條件**必須跟這個述詞逐字一致**,否則清單會列出一個索引會拒絕的選項,
 * > 或藏起一個其實補得成的 —— **同一條規則的兩個載體之間漂移。**
 *
 * **重用讓「兩個載體」變成一個**,漂移在結構上不可能發生。
 */
export function filterMakeupCandidates(
  rows: ReadonlyArray<Record<string, unknown>>,
): Array<{ id: string; sessionDate: string; startTime: string; endTime: string }> {
  return rows
    .filter((row) => mapSessionMakeup(row).madeUpBy === null)
    .map((row) => ({
      id: row['id'] as string,
      sessionDate: row['session_date'] as string,
      startTime: toHHmm(row['start_time'] as string | null) ?? '',
      endTime: toHHmm(row['end_time'] as string | null) ?? '',
    }));
}

export function buildSessionCreationHistory(input: {
  readonly sessionId: string;
  readonly sessionCreatedAt: string;
  readonly createdByName?: string | null;
}) {
  return {
    id: input.sessionId,
    changeType: 'creation' as const,
    originalSessionDate: null,
    originalStartTime: null,
    originalEndTime: null,
    newSessionDate: null,
    newStartTime: null,
    newEndTime: null,
    originalTeacherId: null,
    originalTeacherName: null,
    substituteTeacherId: null,
    substituteTeacherName: null,
    operationSource: null,
    batchId: null,
    reason: null,
    createdByName: input.createdByName ?? null,
    createdAt: input.sessionCreatedAt,
  };
}

export const SESSION_CHANGES_SELECT = `
      id, change_type,
      original_session_date, original_start_time, original_end_time,
      new_session_date, new_start_time, new_end_time,
      original_teacher_id, original_teacher_name,
      operation_source, batch_id,
      reason, created_by_name, created_at,
      staff!substitute_teacher_id ( id, display_name )
    `;

export function mapSessionChange(row: Record<string, unknown>) {
  const substituteTeacher = normalizeRelationRow(row['staff']);

  return {
    id: row['id'] as string,
    changeType: row['change_type'] as ChangeType,
    originalSessionDate: (row['original_session_date'] as string | null) ?? null,
    originalStartTime: toHHmm(row['original_start_time'] as string | null),
    originalEndTime: toHHmm(row['original_end_time'] as string | null),
    newSessionDate: (row['new_session_date'] as string | null) ?? null,
    newStartTime: toHHmm(row['new_start_time'] as string | null),
    newEndTime: toHHmm(row['new_end_time'] as string | null),
    originalTeacherId: (row['original_teacher_id'] as string | null) ?? null,
    originalTeacherName: (row['original_teacher_name'] as string | null) ?? null,
    substituteTeacherId: (substituteTeacher?.['id'] as string | undefined) ?? null,
    substituteTeacherName: (substituteTeacher?.['display_name'] as string | undefined) ?? null,
    operationSource: ((row['operation_source'] as 'single' | 'batch' | null) ?? 'single') as
      'single' | 'batch' | null,
    batchId: (row['batch_id'] as string | null) ?? null,
    reason: (row['reason'] as string | null) ?? null,
    createdByName: (row['created_by_name'] as string | null) ?? null,
    createdAt: row['created_at'] as string,
  };
}

export function normalizeRelationRow(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    const firstValue = value[0];
    return firstValue && typeof firstValue === 'object'
      ? (firstValue as Record<string, unknown>)
      : null;
  }

  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

async function loadSessionOperationState(
  supabase: AppEnv['Variables']['supabase'],
  orgId: string,
  id: string,
): Promise<(SessionOperationState & { readonly campusId: string | null }) | null> {
  const { data, error } = await supabase
    .from('sessions')
    .select(
      'status, assignment_status, teacher_id, class_id, session_date, start_time, end_time, teacher:staff!teacher_id(display_name), class:classes!class_id(name, campus_id, course:courses!course_id(name, campus:campuses!campus_id(name)))',
    )
    .eq('org_id', orgId)
    .eq('id', id)
    .maybeSingle();

  if (error || !data) return null;

  const teacherRow = normalizeRelationRow(data.teacher);
  const classRow = normalizeRelationRow(data.class);
  const courseRow = normalizeRelationRow(classRow?.['course']);
  const campusRow = normalizeRelationRow(courseRow?.['campus']);

  const assignmentStatus =
    (data.assignment_status as 'assigned' | 'unassigned' | null) ??
    ((data.teacher_id as string | null) ? 'assigned' : 'unassigned');

  return {
    assignmentStatus,
    status: data.status as 'scheduled' | 'completed' | 'cancelled',
    classId: data.class_id as string,
    className: (classRow?.['name'] as string | null | undefined) ?? null,
    courseName: (courseRow?.['name'] as string | null | undefined) ?? null,
    campusName: (campusRow?.['name'] as string | null | undefined) ?? null,
    sessionDate: data.session_date as string,
    startTime: data.start_time as string,
    endTime: data.end_time as string,
    teacherId: (data.teacher_id as string | null) ?? null,
    teacherName: (teacherRow?.['display_name'] as string | null | undefined) ?? null,
    // 分校取 classes.campus_id（跟列表的分校過濾同一欄）—— 單堂寫入的範圍檢查用（#1221）
    campusId: (classRow?.['campus_id'] as string | null | undefined) ?? null,
  };
}

export function buildSingleSessionChangeInsert(input: SingleSessionChangeInsertInput) {
  return {
    org_id: input.orgId,
    session_id: input.sessionId,
    change_type: input.changeType,
    original_session_date:
      input.changeType === 'reschedule' ? input.sessionState.sessionDate : null,
    original_start_time: input.changeType === 'reschedule' ? input.sessionState.startTime : null,
    original_end_time: input.changeType === 'reschedule' ? input.sessionState.endTime : null,
    new_session_date: input.changeType === 'reschedule' ? (input.newSessionDate ?? null) : null,
    new_start_time: input.changeType === 'reschedule' ? (input.newStartTime ?? null) : null,
    new_end_time: input.changeType === 'reschedule' ? (input.newEndTime ?? null) : null,
    original_teacher_id:
      input.changeType === 'substitute' ? (input.sessionState.teacherId ?? null) : null,
    original_teacher_name:
      input.changeType === 'substitute' ? (input.sessionState.teacherName ?? null) : null,
    substitute_teacher_id:
      input.changeType === 'substitute' ? (input.substituteTeacherId ?? null) : null,
    reason: input.reason ?? null,
    created_by_name: input.createdByName,
    operation_source: 'single' as const,
  };
}

export function buildBatchSessionChangeInserts(input: BatchSessionChangeInsertInput) {
  return input.sessionStates.map((sessionState) => ({
    org_id: input.orgId,
    session_id: sessionState.sessionId,
    change_type: input.changeType,
    original_session_date:
      input.changeType === 'reschedule' || input.changeType === 'time_change'
        ? sessionState.sessionDate
        : null,
    original_start_time:
      input.changeType === 'reschedule' || input.changeType === 'time_change'
        ? sessionState.startTime
        : null,
    original_end_time:
      input.changeType === 'reschedule' || input.changeType === 'time_change'
        ? sessionState.endTime
        : null,
    new_session_date: input.changeType === 'reschedule' ? sessionState.sessionDate : null,
    // time_change 只改時間，日期不變，所以 new_session_date = null
    new_start_time:
      input.changeType === 'reschedule' || input.changeType === 'time_change'
        ? (input.newStartTime ?? null)
        : null,
    new_end_time:
      input.changeType === 'reschedule' || input.changeType === 'time_change'
        ? (input.newEndTime ?? null)
        : null,
    original_teacher_id: null,
    original_teacher_name: null,
    substitute_teacher_id: null,
    reason: input.reason ?? null,
    created_by_name: input.createdByName,
    operation_source: 'batch' as const,
    batch_id: input.batchId,
  }));
}

// ============================================================
// Routes
// ============================================================

const app = new OpenAPIHono<AppEnv>();

type WriteOutcome<T> = { readonly failed: Response } | { readonly failed: null; readonly value: T };

/**
 * 課堂批次的寫入（#2232）：改課堂＋流水（與那天的餐，#3479）同一筆交易、id 不進 URL
 * （`lib/session-batch-write.ts`）。失敗時 `failed` 是要送出的回應 —— 池不在 500（不退回非交易的舊寫法，
 * pg-pool-writes 規則 6）、`23505` 同班同時段撞堂 409、餐跟行政看到的不一樣 409、其他 500。整筆已回滾，不用補償。
 */
async function runSessionBatchWrite(
  c: Context<AppEnv>,
  orgId: string,
  write: Parameters<typeof writeSessionBatch>[2],
  label: string,
  failCode = 'WRITE_FAILED',
): Promise<WriteOutcome<SessionMealPlan | null>> {
  return poolOutcome(c, label, failCode, async (pool) => {
    const { reverted, meals, missedBills, missedMakeups } = await writeSessionBatch(
      pool,
      orgId,
      write,
    );
    await noticeWaivedAttended(c.get('supabase'), orgId, reverted);
    const operation = crypto.randomUUID();
    await noticeMissedBills(c.get('supabase'), orgId, missedBills, operation, backText);
    await noticeMissedMakeups(c.get('supabase'), orgId, missedMakeups, operation);
    return meals;
  });
}

/** 停課、調課、恢復上課的預覽：那天的餐（#3479）。沒有要改的堂就不用開交易 */
async function runMealPreview(
  c: Context<AppEnv>,
  updates: readonly SessionUpdate[],
  days: readonly SessionDayChange[],
): Promise<WriteOutcome<SessionMealPlan>> {
  if (days.length === 0) {
    return { failed: null, value: { cancellable: [], billed: [], restorable: [] } };
  }
  return poolOutcome(c, 'meal-preview', 'PREVIEW_FAILED', (pool) =>
    previewSessionMeals(pool, c.get('orgId'), {
      updates,
      today: getCurrentTaipeiDateString(),
      days,
    }),
  );
}

async function poolOutcome<T>(
  c: Context<AppEnv>,
  label: string,
  failCode: string,
  run: (pool: Pool) => Promise<T>,
): Promise<WriteOutcome<T>> {
  const pool = c.get('auth')?.pool;
  if (!pool) {
    return { failed: c.json({ error: '資料庫連線不可用', code: 'POOL_UNAVAILABLE' }, 500) };
  }
  try {
    return { failed: null, value: await run(pool) };
  } catch (err) {
    if (err instanceof MealsChangedError) {
      return { failed: c.json({ error: err.message, code: 'MEALS_CHANGED' }, 409) };
    }
    console.error(
      `[sessions/${label}] 寫入失敗（已回滾）:`,
      err instanceof Error ? err.message : err,
    );
    if ((err as { code?: string }).code === '23505') {
      return { failed: c.json({ error: '同班級於此時段已有課堂', code: 'CLASS_CONFLICT' }, 409) };
    }
    if (isDeadlock(err)) return { failed: c.json(SESSIONS_BUSY, 409) };
    return { failed: c.json({ error: '寫入失敗，課堂沒有更動', code: failCode }, 500) };
  }
}

/** 行政選的餐：沒帶就不動餐（畫面還沒接的入口） */
const mealWrite = (
  batchId: string,
  choice: SessionMealChoice | undefined,
  days: readonly SessionDayChange[],
) => (choice ? { batchId, today: getCurrentTaipeiDateString(), days, choice } : undefined);

const mealAudit = (
  batchId: string,
  plan: SessionMealPlan | null,
  choice: SessionMealChoice | undefined,
) => (plan && choice ? { meals: mealAuditDetails(batchId, plan, choice) } : {});

/** 一堂在哪一天、幾點 */
const daySlot = (s: { session_date: string; start_time: string; end_time: string }) => ({
  date: s.session_date,
  start: s.start_time,
  end: s.end_time,
});

/**
 * `endedOnly` 撈候選集合時的上限 —— 跟 `attendance.ts` 的
 * `ENDED_ONLY_CANDIDATE_LIMIT` 同一個數字、同一個理由：單一 org、一段查詢
 * 區間下留了遠超實際量級的餘裕。**真的頂到這個上限時，該做的是把呼叫端的
 * 日期區間縮小，不是調高它**。
 */
const SESSIONS_ENDED_ONLY_CANDIDATE_LIMIT = 1000;

const listSessionsRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Sessions'],
  summary: '查詢課堂列表',
  request: {
    query: SessionListQuerySchema,
  },
  responses: {
    200: {
      description: '成功',
      content: {
        'application/json': {
          schema: SessionListResponseSchema,
        },
      },
    },
    400: {
      description: '查詢失敗',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    500: {
      description: '出勤或在籍讀取失敗（#1928）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

app.openapi(listSessionsRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const {
    from,
    to,
    campusId,
    campusIds,
    courseId,
    courseIds,
    teacherId,
    teacherIds,
    classIds,
    classId,
    page,
    pageSize,
    statuses,
    assignmentStatus,
    attendanceTaken,
    endedOnly,
  } = c.req.valid('query');
  const campusScope = getCampusScope(c);

  // 請求指定了就用指定的（合法性由全域 campusRequestGuard 擋過），沒指定就用他的範圍。
  // **不能只在「有指定」時才加條件** —— 那樣受限的管理員不指定就看得到全部。
  const requestedCampusIds = campusIds
    ? campusIds.split(',').filter(Boolean)
    : campusId
      ? [campusId]
      : [];
  const effectiveCampusFilter =
    requestedCampusIds.length > 0 ? requestedCampusIds : campusScope ? [...campusScope] : null;

  const courseIdList = courseIds
    ? courseIds.split(',').filter(Boolean)
    : courseId
      ? [courseId]
      : [];
  const classIdList = classIds ? classIds.split(',').filter(Boolean) : classId ? [classId] : [];
  const statusList = statuses
    ? (statuses.split(',').filter(Boolean) as ('scheduled' | 'completed' | 'cancelled')[])
    : [];

  // 補建出勤事件 —— **每次都跑**（#950）。回應要帶 `eventId`，而懶生成的課堂還沒有
  // event；這原本是課堂頁第 2 段請求（`/api/attendance/sessions`）的副作用，搬過來而已。
  // 另一個理由不變：`attendanceTaken` 的條件下在 embed 的 `events` 上、配 `!inner`
  // （不配會靜靜地什麼都不篩，見 lib/session-summary.ts 的表），還沒補建的課堂會被
  // inner join 誤判成「不存在」而不是「未點名」。
  //
  // ⚠️ 這一步會**寫入**，分校範圍不能只靠讀取端過濾 —— 範圍由 ensure 內部的
  // `applyCampusFilter(…, campusScope, campusId)` 套上（lib/attendance-session-events.ts）。
  // 停課不補建（#123）：只查停課時整段跳過。
  const ensureStatusList = (
    statusList.length > 0 ? statusList : (['scheduled', 'completed'] as const)
  ).filter((status) => status !== 'cancelled');
  if (ensureStatusList.length > 0) {
    const ensureResult = await ensureAttendanceSessionEvents({
      supabase,
      orgId,
      campusScope,
      campusId,
      courseIdList,
      classIdList,
      statusList: ensureStatusList,
      dateFromValue: from,
      dateToValue: to,
    });
    if (ensureResult.error) {
      return c.json({ error: '補齊課堂事件失敗', code: 'DB_ERROR' }, 500);
    }
  }

  // 主查詢與停課計數**共用同一組條件**（狀態除外）—— 停課計數問的是「我現在這個範圍裡
  // 藏了幾堂」，兩邊各寫一份條件的話會漂（#640）。select 也用同一份，join 語意才一致。
  const listSelect = sessionListSelect(attendanceTaken !== undefined);
  const filteredSessions = (options: { count: 'exact'; head?: boolean }) => {
    let query = supabase
      .from('sessions')
      .select(listSelect, options)
      .eq('org_id', orgId)
      .order('session_date')
      .order('start_time');
    if (from) query = query.gte('session_date', from);
    if (to) query = query.lte('session_date', to);
    if (effectiveCampusFilter) query = query.in('classes.campus_id', effectiveCampusFilter);
    if (courseIdList.length > 0) query = query.in('classes.course_id', courseIdList);
    const teacherIdList = teacherIds ? teacherIds.split(',').filter(Boolean) : [];
    if (teacherIdList.length > 0) query = query.in('teacher_id', teacherIdList);
    else if (!teacherIds && teacherId) query = query.eq('teacher_id', teacherId);
    if (classIdList.length > 0) query = query.in('class_id', classIdList);
    if (assignmentStatus) query = query.eq('assignment_status', assignmentStatus);
    return applyAttendanceTakenFilter(query, attendanceTaken);
  };

  // 兩個 DB 濾不掉的推導條件：「上完了沒」（`endedOnly`），與「沒點名」只算隨堂點名的課
  // （看這堂的下課時刻，#3493）—— 刷卡的課沒有點名這個動作。有任一個就撈候選、應用層過濾再切頁
  const untakenOnly = attendanceTaken === false;
  const derived = endedOnly || untakenOnly;
  const modesPromise = loadAttendanceModes(supabase, orgId, effectiveCampusFilter ?? undefined);

  // Pagination
  const resolvedPage = page ?? 1;
  const resolvedPageSize = pageSize ?? 50;
  const offset = (resolvedPage - 1) * resolvedPageSize;

  let mainQuery = filteredSessions({ count: 'exact' });
  if (statusList.length > 0) mainQuery = mainQuery.in('status', statusList);
  // 跟 attendance.ts 同一個形狀：不走 DB `.range()`，改撈候選集合、應用層過濾、`sliceDerivedPage` 切頁
  mainQuery = derived
    ? mainQuery.limit(SESSIONS_ENDED_ONLY_CANDIDATE_LIMIT)
    : mainQuery.range(offset, offset + resolvedPageSize - 1);

  // 被狀態篩選藏起來的停課數（#640 → #950 從前端第 4 段請求搬進 meta）。
  // 狀態沒指定時停課本來就看得到，不發這支。有推導條件時撈候選列套同一個推導。
  const hidesCancelled = statusList.length > 0 && !statusList.includes('cancelled');
  const cancelledQuery = hidesCancelled
    ? derived
      ? filteredSessions({ count: 'exact' })
          .in('status', ['cancelled'])
          .is('class_end_run_id', null)
          .limit(SESSIONS_ENDED_ONLY_CANDIDATE_LIMIT)
      : filteredSessions({ count: 'exact', head: true })
          .in('status', ['cancelled'])
          .is('class_end_run_id', null)
    : null;

  // 本月未指派 / 今日未點名 — 受 campus filter 影響，但不受其他 filter 影響
  // 沒指定分校時退回呼叫者的範圍 —— 跟主查詢用同一個結果，兩邊不能各算一次
  const effectiveCampusIds = effectiveCampusFilter;

  const { monthStart, monthEnd } = getCurrentTaipeiMonthRange();
  let monthUnassignedQuery = supabase
    .from('sessions')
    .select('id, classes!inner(campus_id)', { count: 'exact', head: true })
    .eq('org_id', orgId)
    .eq('assignment_status', 'unassigned')
    .eq('status', 'scheduled')
    .gte('session_date', monthStart)
    .lte('session_date', monthEnd);
  if (effectiveCampusIds) {
    monthUnassignedQuery = monthUnassignedQuery.in('classes.campus_id', effectiveCampusIds);
  }

  // 今日未點名＝今天、隨堂點名的課、沒點名、**已經上完**（R5-3）—— 跟儀表板未點名卡（#2736）與 `endedOnly`
  // 同一支 `hasSessionEndedByNow()`。「上完了沒」DB 濾不掉，撈今天的列回來數（一個分校一天幾十堂）
  const today = getCurrentTaipeiDateString();
  let todayPendingQuery = supabase
    .from('sessions')
    .select(
      'session_date, start_time, end_time, classes!inner(campus_id), events!inner(attendance_taken_at)',
    )
    .eq('org_id', orgId)
    .eq('session_date', today)
    .neq('status', 'cancelled')
    .is('events.attendance_taken_at', null);
  if (effectiveCampusIds) {
    todayPendingQuery = todayPendingQuery.in('classes.campus_id', effectiveCampusIds);
  }

  // 第一輪：四支互不相依（#950 / #948 A 節）
  const [
    { data, count, error },
    { count: monthUnassignedCount },
    { data: todayPendingRows },
    cancelledResult,
    { modes, error: modeError },
  ] = await Promise.all([
    mainQuery,
    monthUnassignedQuery,
    todayPendingQuery,
    cancelledQuery ?? Promise.resolve(null),
    modesPromise,
  ]);
  if (error) {
    return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
  }
  if (modeError) {
    return c.json({ error: '讀取出勤模式失敗', code: 'DB_ERROR' }, 500);
  }
  const hasEnded = (row: Record<string, unknown>) =>
    hasSessionEndedByNow({
      date: row['session_date'] as string,
      startTime: toHHmm(row['start_time'] as string | null) ?? '',
      endTime: toHHmm(row['end_time'] as string | null) ?? '',
    });
  const isPerSession = (row: Record<string, unknown>) =>
    modes.ofSession((row['classes'] as { campus_id?: string } | null)?.campus_id, {
      date: row['session_date'] as string,
      endTime: (row['end_time'] as string | null) ?? null,
    }) === 'per_session';
  const matchesDerived = (row: Record<string, unknown>) =>
    (!endedOnly || hasEnded(row)) && (!untakenOnly || isPerSession(row));

  // 算不出來就給 0 —— 一個猜的數字比沒有數字糟（沿用前端原本的處理）
  const hiddenCancelledCount = !cancelledResult
    ? 0
    : derived
      ? ((cancelledResult.data ?? []) as unknown as Record<string, unknown>[]).filter(
          matchesDerived,
        ).length
      : (cancelledResult.count ?? 0);

  const rows = (data ?? []) as unknown as Record<string, unknown>[];
  const sessionIds = rows.map((row) => row['id'] as string);
  const eventIds = rows
    .map((row) => row['event_id'] as string | null)
    .filter((id): id is string => Boolean(id));
  const uniqueClassIds = [...new Set(rows.map((row) => row['class_id'] as string))];

  // 第二輪：三支都只依賴主查詢的結果，彼此不相依。
  // 月檢視一次 500 堂（#1928）：有 pool（正式環境）走 pg —— id 走 bind 參數（不會 414），
  // 出勤在 SQL 裡 count／group by 好（不受 max_rows 1000 截斷）。沒有 pool（單元測試的精簡 app）才走 REST。
  // 範圍條件不在這三支裡：只吃主查詢已經套過分校範圍的 id，外加 org_id
  const db = c.get('auth')?.pool;
  let changeRows: Array<Record<string, unknown>>;
  let attendanceCounts: Array<{ eventId: string; status: string; count: number }>;
  let enrollmentRows: Array<Record<string, unknown>>;
  if (db) {
    try {
      [changeRows, attendanceCounts, enrollmentRows] = await Promise.all([
        latestChangesViaSql(db, orgId, sessionIds),
        attendanceCountsViaSql(db, orgId, eventIds),
        // 在籍**依課堂日期**（使用者 2026-10-01 裁定，#950）—— 撈生效區間、每堂用
        // `countEnrolledOn` 算，跟 `/api/attendance/sessions` 與點名名單同一份規則
        enrollmentRangesViaSql(db, orgId, uniqueClassIds),
      ]);
    } catch (err) {
      console.error(
        '[sessions] 課堂列表的異動／出勤／在籍讀取失敗：',
        err instanceof Error ? err.message : err,
      );
      return c.json({ error: '讀取出勤或在籍資料失敗，請稍後再試', code: 'READ_FAILED' }, 500);
    }
  } else {
    const [changesResult, attendanceResult, enrollmentResult] = await Promise.all([
      sessionIds.length > 0
        ? supabase
            .from('schedule_changes')
            .select(
              'session_id, change_type, reason, original_teacher_name, original_session_date, original_start_time, original_end_time, created_at',
            )
            .in('session_id', sessionIds)
            .order('created_at', { ascending: false })
        : Promise.resolve({ data: [], error: null }),
      eventIds.length > 0
        ? supabase
            .from('attendance_records')
            .select('event_id, status')
            .in('event_id', eventIds)
            .eq('org_id', orgId)
        : Promise.resolve({ data: [], error: null }),
      // 在籍**依課堂日期**（使用者 2026-10-01 裁定，#950）—— 撈生效區間、每堂用
      // `countEnrolledOn` 算，跟 `/api/attendance/sessions` 與點名名單同一份規則
      uniqueClassIds.length > 0
        ? supabase
            .from('enrollments')
            .select(`class_id, student_id, ${ENROLLMENT_RANGE_COLUMNS}`)
            .in('class_id', uniqueClassIds)
            .in('status', ENROLLED_STATUSES)
            .or(ENROLLED_STATUS_OR)
            .eq('org_id', orgId)
        : Promise.resolve({ data: [], error: null }),
    ]);

    if (changesResult.error) {
      return c.json({ error: changesResult.error.message, code: 'DB_ERROR' }, 500);
    }
    // 出勤數、在籍數讀不到就不回（#1928）：原本只拿 data，`.in()` 帶 500 個 id 回 414 時
    // 兩個數字靜默變 0、照樣 200 —— 畫面上「0 人到」跟「讀不到」分不出來
    const readError = attendanceResult.error ?? enrollmentResult.error;
    if (readError) {
      console.error('[sessions] 課堂列表的出勤／在籍讀取失敗：', readError.message);
      return c.json({ error: '讀取出勤或在籍資料失敗，請稍後再試', code: 'READ_FAILED' }, 500);
    }
    changeRows = (changesResult.data ?? []) as Array<Record<string, unknown>>;
    attendanceCounts = ((attendanceResult.data ?? []) as Array<Record<string, unknown>>).map(
      (row) => ({ eventId: row['event_id'] as string, status: row['status'] as string, count: 1 }),
    );
    enrollmentRows = (enrollmentResult.data ?? []) as Array<Record<string, unknown>>;
  }
  // 新到舊排好了，每堂第一筆就是最新的
  const latestChanges = new Map<string, z.infer<typeof SessionListItemSchema>['latestChange']>();
  for (const row of changeRows) {
    const sessionId = row['session_id'] as string;
    if (latestChanges.has(sessionId)) continue;
    latestChanges.set(sessionId, {
      type: row['change_type'] as (typeof SCHEDULE_CHANGE_TYPES)[number],
      reason: (row['reason'] as string | null) ?? null,
      originalTeacherName: (row['original_teacher_name'] as string | null) ?? null,
      originalDate: (row['original_session_date'] as string | null) ?? null,
      originalStartTime: toHHmm(row['original_start_time'] as string | null),
      originalEndTime: toHHmm(row['original_end_time'] as string | null),
      createdAt: row['created_at'] as string,
    });
  }
  const attendanceTally = tallyAttendanceCounts(attendanceCounts);
  const enrollmentRanges: EnrollmentRange[] = enrollmentRows.map((row) => ({
    classId: row['class_id'] as string,
    studentId: row['student_id'] as string,
    ...toEnrollmentRange(row as unknown as EnrollmentRangeRow),
  }));

  const mappedRows = rows.map((row) =>
    mapSession(
      row,
      latestChanges.get(row['id'] as string) ?? null,
      attendanceTally,
      enrollmentRanges,
    ),
  );

  const sideCounts = {
    monthUnassignedCount: monthUnassignedCount ?? 0,
    todayPendingAttendanceCount: (
      (todayPendingRows ?? []) as unknown as Record<string, unknown>[]
    ).filter((row) => hasEnded(row) && isPerSession(row)).length,
    hiddenCancelledCount,
  };

  if (derived) {
    // `mappedRows` 跟 `rows` 同一個順序
    const matched = mappedRows.filter((_, i) => matchesDerived(rows[i]!));
    const { rows: pageRows, total } = sliceDerivedPage(matched, resolvedPage, resolvedPageSize);

    return c.json(
      {
        data: pageRows,
        meta: {
          total,
          page: resolvedPage,
          pageSize: resolvedPageSize,
          totalPages: Math.ceil(total / resolvedPageSize),
          ...sideCounts,
        },
      },
      200,
    );
  }

  return c.json(
    {
      data: mappedRows,
      meta: {
        total: count ?? 0,
        page: resolvedPage,
        pageSize: resolvedPageSize,
        totalPages: Math.ceil((count ?? 0) / resolvedPageSize),
        ...sideCounts,
      },
    },
    200,
  );
});

// ============================================================
// POST /api/sessions —— 加開單堂（#1109）
// ============================================================
//
// 唯一的另一條建課路徑是班級的「產生課堂」（照 schedules 批次產生，`schedule_id` 有值）。
// 這裡建的課堂 `schedule_id = null`，並寫一筆 `creation` 流水（使用者裁「留歷程」）。
//
// **不是交易**，順序照 makeup（檔頭說明在 `PATCH /:id/makeup`）：
//   ① 建 session → ② 寫流水 → 流水失敗就把剛建的 session 刪掉
// 計畫席 10-03 裁：這是「第二個需要跨語句原子性的地方」，仍不引入 RPC ——
// 補償刪的是一列剛建、還沒被任何東西引用的課堂。補償也失敗時查得出來：
//   SELECT id FROM sessions s WHERE schedule_id IS NULL AND NOT EXISTS (
//     SELECT 1 FROM schedule_changes sc WHERE sc.session_id = s.id AND sc.change_type = 'creation');
// （#1109 之前的資料不會有 schedule_id 為 null 的課堂 —— 那時沒有這條路徑。）
const CreateSessionBodySchema = z
  .object({
    classId: DbUuidSchema,
    sessionDate: DateSchema,
    startTime: TimeSchema,
    endTime: TimeSchema,
    /** 不帶或 null = 未指派 */
    teacherId: DbUuidSchema.nullable().optional(),
    reason: z.string().max(500).optional(),
    /** 補哪一堂停課（#3471）。帶了就要帶 `attendeeIds`；不帶＝單純加開 */
    makeupForSessionId: DbUuidSchema.optional(),
    /** 補課名單（student id） */
    attendeeIds: z.array(DbUuidSchema).max(500).optional(),
  })
  .refine((b) => !!b.makeupForSessionId || !b.attendeeIds, {
    message: '只有補課可以帶名單',
    path: ['attendeeIds'],
  })
  .openapi('CreateSessionBody');

/** 剛加開的那堂：寫稽核，回列表的形狀（單純加開與補課共用） */
async function createdSessionRow(
  c: Context<AppEnv>,
  body: z.infer<typeof CreateSessionBodySchema>,
  sessionId: string,
) {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const teacherId = body.teacherId ?? null;
  const startTime = normalizeTime(body.startTime);
  const endTime = normalizeTime(body.endTime);

  // 讀回列表的形狀（新課堂沒有 event、沒有點名，只差在籍人數要查）
  const [{ data: row }, { data: enrollmentRows }] = await Promise.all([
    supabase
      .from('sessions')
      .select(sessionListSelect(false))
      .eq('org_id', orgId)
      .eq('id', sessionId)
      .single(),
    supabase
      .from('enrollments')
      .select(`class_id, student_id, ${ENROLLMENT_RANGE_COLUMNS}`)
      .eq('class_id', body.classId)
      .in('status', ENROLLED_STATUSES)
      .or(ENROLLED_STATUS_OR)
      .eq('org_id', orgId),
  ]);
  const enrollmentRanges: EnrollmentRange[] = (
    (enrollmentRows ?? []) as Array<Record<string, unknown>>
  ).map((r) => ({
    classId: r['class_id'] as string,
    studentId: r['student_id'] as string,
    ...toEnrollmentRange(r as unknown as EnrollmentRangeRow),
  }));

  const classRow = normalizeRelationRow(
    (row as unknown as Record<string, unknown> | null)?.['classes'],
  );
  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'session',
      resourceId: sessionId,
      action: 'create_session',
      resourceName: (classRow?.['name'] as string | undefined) ?? 'session',
      details: {
        classId: body.classId,
        sessionDate: body.sessionDate,
        startTime,
        endTime,
        teacherId,
        ...(body.makeupForSessionId && {
          makeupForSessionId: body.makeupForSessionId,
          attendeeIds: body.attendeeIds,
        }),
      },
    },
    waitUntilFrom(c),
  );

  return mapSession(
    row as unknown as Record<string, unknown>,
    {
      type: 'creation',
      reason: body.reason ?? null,
      originalTeacherName: null,
      originalDate: null,
      originalStartTime: null,
      originalEndTime: null,
      createdAt: new Date().toISOString(),
    },
    new Map(),
    enrollmentRanges,
  );
}

const MAKEUP_STATUS: Partial<Record<MakeupErrorCode, 400 | 404>> = {
  TARGET_NOT_FOUND: 404,
  INVALID_TIME_RANGE: 400,
  ATTENDEES_REQUIRED: 400,
  ATTENDEE_NOT_ELIGIBLE: 400,
  SESSION_NOT_FOUND: 404,
};

class MakeupRejected extends Error {
  constructor(
    readonly code: 'DIFFERENT_CLASS' | 'TEACHER_CONFLICT',
    message: string,
  ) {
    super(message);
  }
}

/** 排到補課的人裡，開帳時沒算到那堂的：通知財務（#3697） */
const noticeMakeupBills = (
  c: Context<AppEnv>,
  { missedMakeups }: { readonly missedMakeups: readonly MissedMakeup[] },
) => noticeMissedMakeups(c.get('supabase'), c.get('orgId'), missedMakeups, crypto.randomUUID());

/** 單堂加補課（#3471）：課、連結、名單、流水同一筆交易，不成立就什麼都不寫。分校與老師存不存在由路由先驗 */
async function createMakeup(
  c: Context<AppEnv>,
  { classId, ...input }: CreateMakeupInput & { readonly classId: string },
): Promise<
  { sessionId: string } | { error: { error: string; code: string }; status: 400 | 404 | 409 | 500 }
> {
  const pool = getAuth(c).pool;
  if (!pool) return { error: { error: '建立失敗', code: 'DB_POOL_UNAVAILABLE' }, status: 500 };
  try {
    const made = await withTx(pool, async (db) => {
      await lockForMakeupInTx(db, input.orgId, [input]);
      if (input.teacherId) {
        const { rowCount } = await db.query(
          `select 1 from public.sessions
            where org_id = $1::uuid and teacher_id = $2::uuid and session_date = $3::date
              and status = any($4::text[]) and start_time < $6::time and end_time > $5::time limit 1`,
          [
            input.orgId,
            input.teacherId,
            input.date,
            [...OCCUPYING_SESSION_STATUSES],
            input.startTime,
            input.endTime,
          ],
        );
        if (rowCount) {
          throw new MakeupRejected('TEACHER_CONFLICT', '老師於此時段已有其他課堂');
        }
      }
      const out = await createMakeupSessionInTx(db, input);
      // 分校是用 body 的班驗的，停課那堂不是這班就等於繞過分校範圍
      if (out.classId !== classId) {
        throw new MakeupRejected('DIFFERENT_CLASS', '只能補同一個班的課堂');
      }
      return out;
    });
    await noticeMakeupBills(c, made);
    return { sessionId: made.sessionId };
  } catch (err) {
    if (err instanceof MakeupError) {
      return {
        error: { error: err.message, code: err.code },
        status: MAKEUP_STATUS[err.code] ?? 409,
      };
    }
    if (err instanceof MakeupRejected) {
      return { error: { error: err.message, code: err.code }, status: 409 };
    }
    console.error('[sessions/create makeup]', err);
    return { status: 500, error: { error: '建立失敗', code: 'DB_ERROR' } };
  }
}

const createSessionRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Sessions'],
  summary: '加開單堂課',
  request: {
    body: { content: { 'application/json': { schema: CreateSessionBodySchema } } },
  },
  responses: {
    201: {
      description: '已建立',
      content: {
        'application/json': { schema: z.object({ data: SessionListItemSchema }) },
      },
    },
    400: { description: '時段不合法', content: { 'application/json': { schema: ErrorSchema } } },
    403: {
      description: '沒有這個分校的權限',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    404: {
      description: '班級或老師不存在',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    409: {
      description: '班級已停用、或同班／老師同時段已有課堂',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: { description: '建立失敗', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(createSessionRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const body = c.req.valid('json');
  const teacherId = body.teacherId ?? null;
  const startTime = normalizeTime(body.startTime);
  const endTime = normalizeTime(body.endTime);

  // body 帶 classId：全域 campusRequestGuard 只看 query，分校要自己驗
  const scoped = await classWriteScope(supabase, orgId, getCampusScope(c), body.classId);
  if (scoped === 'not-found') {
    return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
  }
  if (scoped === 'out-of-scope') {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }
  if (teacherId && !(await findInOrg(supabase, 'staff', orgId, teacherId))) {
    return c.json({ error: '老師不存在', code: 'TEACHER_NOT_FOUND' }, 404);
  }
  if (toMinutes(startTime) >= toMinutes(endTime)) {
    return c.json({ error: '開始時間需早於結束時間', code: 'INVALID_TIME_RANGE' }, 400);
  }

  if (body.makeupForSessionId) {
    const made = await createMakeup(c, {
      classId: body.classId,
      orgId,
      cancelledSessionId: body.makeupForSessionId,
      date: body.sessionDate,
      startTime,
      endTime,
      teacherId,
      attendeeIds: body.attendeeIds ?? [],
      reason: body.reason ?? null,
      userId,
      actorName: await loadDisplayName(supabase, orgId, userId),
      batchId: null,
    });
    if ('error' in made) return c.json(made.error, made.status);
    // 通知只發「補課」一則；流水有加開、補課兩筆
    await queueScheduleChangeNotice(c, [{ session_id: made.sessionId, change_type: 'makeup' }]);
    return c.json({ data: await createdSessionRow(c, body, made.sessionId) }, 201);
  }

  const cls = await findInOrg(supabase, 'classes', orgId, body.classId, 'id, is_active');
  if (cls?.['is_active'] === false) {
    return c.json({ error: '班級已停用', code: 'CLASS_INACTIVE' }, 409);
  }

  const [classSessionsResult, teacherSessionsResult] = await Promise.all([
    supabase
      .from('sessions')
      .select('id, start_time, end_time')
      .eq('org_id', orgId)
      .eq('class_id', body.classId)
      .eq('session_date', body.sessionDate)
      .in('status', OCCUPYING_SESSION_STATUSES),
    teacherId
      ? supabase
          .from('sessions')
          .select('id, start_time, end_time')
          .eq('org_id', orgId)
          .eq('teacher_id', teacherId)
          .eq('session_date', body.sessionDate)
          .in('status', OCCUPYING_SESSION_STATUSES)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (classSessionsResult.error || teacherSessionsResult.error) {
    const message = (classSessionsResult.error ?? teacherSessionsResult.error)?.message;
    return c.json({ error: message ?? '查詢失敗', code: 'DB_ERROR' }, 500);
  }
  const overlaps = (rows: ReadonlyArray<{ start_time: string; end_time: string }> | null) =>
    (rows ?? []).some((peer) =>
      isTimeOverlap(
        startTime,
        endTime,
        normalizeTime(peer.start_time),
        normalizeTime(peer.end_time),
      ),
    );
  if (overlaps(classSessionsResult.data)) {
    return c.json({ error: '同班級於此時段已有課堂', code: 'CLASS_CONFLICT' }, 409);
  }
  if (overlaps(teacherSessionsResult.data)) {
    return c.json({ error: '老師於此時段已有其他課堂', code: 'TEACHER_CONFLICT' }, 409);
  }

  // ① 建 session。唯一鍵 (class_id, session_date, start_time) 也會擋到停課的那堂 ——
  // 上面只比 scheduled，所以撞鍵一樣回 CLASS_CONFLICT。
  const { data: created, error: createError } = await supabase
    .from('sessions')
    .insert({
      org_id: orgId,
      class_id: body.classId,
      schedule_id: null,
      session_date: body.sessionDate,
      start_time: startTime,
      end_time: endTime,
      teacher_id: teacherId,
      assignment_status: teacherId ? 'assigned' : 'unassigned',
      status: 'scheduled',
      created_by: userId,
    })
    .select('id')
    .single();
  if (createError || !created) {
    if (createError?.code === '23505') {
      return c.json({ error: '同班級於此時段已有課堂', code: 'CLASS_CONFLICT' }, 409);
    }
    return c.json({ error: createError?.message ?? '建立失敗', code: 'DB_ERROR' }, 500);
  }
  const sessionId = (created as { id: string }).id;

  const actorName = await loadDisplayName(supabase, orgId, userId);

  // ② 寫流水
  const { error: logError } = await supabase.from('schedule_changes').insert({
    org_id: orgId,
    session_id: sessionId,
    change_type: 'creation',
    new_session_date: body.sessionDate,
    new_start_time: startTime,
    new_end_time: endTime,
    reason: body.reason ?? null,
    created_by_name: actorName,
    operation_source: 'single',
  });
  if (logError) {
    // 補償：刪掉剛建的課堂，回到什麼都沒發生
    const { error: revertError } = await supabase
      .from('sessions')
      .delete()
      .eq('id', sessionId)
      .eq('org_id', orgId);
    console.error(
      '[sessions/create] 流水寫入失敗' +
        (revertError ? '，而且補償也失敗 —— 課堂有、流水沒有，用檔頭那支 SQL 查' : '，已補償'),
    );
    return c.json({ error: '加開課堂失敗', code: 'CREATE_LOG_FAILED' }, 500);
  }

  // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
  await queueScheduleChangeNotice(c, [{ session_id: sessionId, change_type: 'creation' }]);

  return c.json({ data: await createdSessionRow(c, body, sessionId) }, 201);
});

const SubstitutedAwayQuerySchema = z.object({
  teacherId: DbUuidSchema,
  from: z.string().date(),
  to: z.string().date(),
});

const SubstitutedAwayEntrySchema = z
  .object({
    changeId: DbUuidSchema,
    sessionId: DbUuidSchema,
    sessionDate: z.string().nullable(),
    startTime: z.string().nullable(),
    endTime: z.string().nullable(),
    className: z.string().nullable(),
    substituteTeacherName: z.string().nullable(),
    reason: z.string().nullable(),
    changedAt: z.string(),
  })
  .openapi('SubstitutedAwayEntry');

// ============================================================
// GET /api/sessions/teacher-availability —— 老師與時段（#3472 安排補課；#3556 代課視窗用單堂）
// ============================================================
// 給日期和要排的幾堂，一次回：誰可以被排、每個人那天哪些時段有課、這幾班那天的其他堂、分校平常開課的時間。
// 能不能來的判斷在 `@clessia/schedule-rules`（前端即時算、存檔重驗同一份），這支只給事實。
// 看不到的分校只回校名與時間，不回班名、課堂 id。
const BusySchema = z.object({
  start: z.string(),
  end: z.string(),
  campusId: z.string(),
  campusName: z.string(),
  className: z.string().nullable(),
  sessionId: z.string().nullable(),
});
const TeacherAvailabilitySchema = z
  .object({
    targets: z.array(
      z.object({
        sessionId: z.string(),
        classId: z.string(),
        className: z.string(),
        campusId: z.string(),
        campusName: z.string(),
        subjectId: z.string(),
        subjectName: z.string(),
        sessionDate: z.string(),
        startTime: z.string(),
        endTime: z.string(),
        teacherId: z.string().nullable(),
      }),
    ),
    slotTimes: z.array(z.object({ campusId: z.string(), times: z.array(z.string()) })),
    teachers: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        status: z.enum(['active', 'inactive', 'archived']),
        isTeacher: z.boolean(),
        campusIds: z.array(z.string()),
        subjectIds: z.array(z.string()),
      }),
    ),
    teacherBusy: z.array(BusySchema.extend({ teacherId: z.string() })),
    studentBusy: z.array(BusySchema.extend({ studentId: z.string() })),
    classBusy: z.array(
      z.object({ classId: z.string(), start: z.string(), end: z.string(), status: z.string() }),
    ),
  })
  .openapi('TeacherAvailability');

app.openapi(
  createRoute({
    method: 'get',
    path: '/teacher-availability',
    tags: ['Sessions'],
    summary: '老師與時段：要排的幾堂那天誰可以排、誰哪些時段有課',
    request: {
      query: z.object({
        date: DateSchema,
        sessionIds: z.string().openapi({ description: '要排的課堂 id（逗號分隔，最多 50 堂）' }),
      }),
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: TeacherAvailabilitySchema } },
      },
      400: { description: '參數錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: {
        description: '有課堂不存在或不在你的分校範圍',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { date, sessionIds } = c.req.valid('query');
    const ids = sessionIds
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    if (!ids.length || ids.length > 50 || !ids.every((x) => DbUuidSchema.safeParse(x).success)) {
      return c.json({ error: '課堂 id 格式不對', code: 'INVALID_SESSION_IDS' }, 400);
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '查詢失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const day = await teacherDay(pool, {
      orgId: c.get('orgId'),
      date,
      sessionIds: ids,
      campusIds: getCampusScope(c),
    });
    if (!day) return c.json({ error: '找不到課堂', code: 'SESSION_NOT_FOUND' }, 404);
    // lib 回 readonly 陣列，zod 推出來的是可變的；內容一樣
    return c.json(day as z.infer<typeof TeacherAvailabilitySchema>, 200);
  },
);

const getSubstitutedAwayRoute = createRoute({
  method: 'get',
  path: '/substituted-away',
  tags: ['Sessions'],
  summary: '查詢某位老師原本排到、但被換掉的課堂',
  request: { query: SubstitutedAwayQuerySchema },
  responses: {
    200: {
      description: '成功',
      content: {
        'application/json': { schema: z.object({ data: z.array(SubstitutedAwayEntrySchema) }) },
      },
    },
    400: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(getSubstitutedAwayRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const { teacherId, from, to } = c.req.valid('query');

  // 代課時 sessions.teacher_id 已被改寫成代課老師，所以原老師只能從
  // schedule_changes.original_teacher_id 找回來（見 substituted-away.ts 的說明）。
  // #2493 R4：受限管理員只看範圍內分校的課堂（原本帶任一老師 id 就看得到他在別校被代的課）
  const awayCampusIds = campusFilterIds(getCampusScope(c), undefined);
  if (awayCampusIds !== null && awayCampusIds.length === 0) return c.json({ data: [] }, 200);
  let awayQuery = supabase
    .from('schedule_changes')
    .select(
      `
      id, session_id, created_at, original_teacher_id, reason,
      sessions!inner ( session_date, start_time, end_time, classes!inner ( name, campus_id ) ),
      staff!substitute_teacher_id ( id, display_name )
    `,
    )
    .eq('org_id', orgId)
    .eq('change_type', 'substitute')
    .eq('original_teacher_id', teacherId)
    .gte('sessions.session_date', from)
    .lte('sessions.session_date', to);
  if (awayCampusIds) awayQuery = awayQuery.in('sessions.classes.campus_id', [...awayCampusIds]);
  const { data, error } = await awayQuery;

  if (error) {
    return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
  }

  return c.json(
    { data: buildSubstitutedAwayEntries((data ?? []) as unknown as SubstitutedAwayRow[]) },
    200,
  );
});

const ChangeLogQuerySchema = z.object({
  from: z.string().date(),
  to: z.string().date(),
  // `creation` 篩得到的只有加開的課堂（#1109）—— 批次產生的不寫列，它們的「建立」是合成的。
  changeType: z.enum(SCHEDULE_CHANGE_TYPES).optional(),
  campusId: DbUuidSchema.optional(),
  /** 老師或班級（#1412）：比對班名、原老師名、代課老師名 */
  q: z.string().trim().max(50).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

/** PostgREST `or` 字串的保留字元與 LIKE 萬用字元 —— 留著會拆壞條件或變成萬用比對 */
const CHANGE_SEARCH_RESERVED = /[,()*%"\\]/g;

const ChangeLogEntrySchema = z
  .object({
    id: DbUuidSchema,
    sessionId: DbUuidSchema,
    changeType: z.string(),
    summary: z.string(),
    sessionDate: z.string().nullable(),
    /** 該堂現在的開始時間 HH:mm（調課後是新時間）；#1314 A6 時間欄 */
    sessionStartTime: z.string().nullable(),
    className: z.string().nullable(),
    reason: z.string().nullable(),
    createdByName: z.string().nullable(),
    createdAt: z.string(),
    isBatch: z.boolean(),
    /** 同一批共用（#1195）—— 前端用它把「停課 14 堂」收成一則；單堂與舊資料為 null */
    batchId: z.string().nullable(),
    /** 該堂的班（#2759：一批跨班時依班加總通知數） */
    classId: z.string().nullable(),
    /** 通知到幾位家長（該堂所屬班）；null＝還沒寫回（#2759） */
    notifiedCount: z.number().int().nullable(),
    /** 其中已讀幾位（從 notifications 聚合）；notifiedCount 為 null 時也是 null */
    readCount: z.number().int().nullable(),
    /** 最後一次發家長通知失敗；null＝沒有失敗。畫面寫「通知沒發出去」＋〔重發〕 */
    notifyError: z.string().nullable(),
  })
  .openapi('ChangeLogEntry');

const listChangeLogRoute = createRoute({
  method: 'get',
  path: '/changes',
  tags: ['Sessions'],
  summary: '跨課堂的課務異動紀錄',
  request: { query: ChangeLogQuerySchema },
  responses: {
    200: {
      description: '成功',
      content: {
        'application/json': {
          schema: z.object({
            data: z.array(ChangeLogEntrySchema),
            /**
             * total／pageSize 數的是「則」（一批或一筆，#1314 S3）；rowTotal 是列數（＝堂次），
             * 「停課 N 堂」這種要數堂的用它
             */
            meta: z.object({
              total: z.number(),
              rowTotal: z.number(),
              page: z.number(),
              pageSize: z.number(),
              /**
               * 開場用：同一個日期窗＋分校、**不看類型與搜尋**的則數與停課堂數。跟清單同一次查詢
               * （kb/wiki/rules/single-source-numbers.md）；不篩時 monthTotal＝total（契約釘）
               */
              monthTotal: z.number(),
              monthCancelledSessions: z.number(),
              /** 依類型的列數（堂次），跟清單同一組篩選；加總＝rowTotal。不數當頁（#2962 第 7 列） */
              typeRows: z.record(z.string(), z.number()),
            }),
          }),
        },
      },
    },
    400: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    403: {
      description: '指名的分校不在範圍內',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(listChangeLogRoute, async (c) => {
  const orgId = c.get('orgId');
  const { from, to, changeType, campusId, q, page, pageSize } = c.req.valid('query');

  // 分校範圍（#1314 S3 一併補的既有缺口：舊版沒指名分校時不收斂，受限管理員看得到別校的異動）。
  // 指名範圍外的 campusId 由全域的 campusRequestGuard 回 403（middleware/auth.ts），這裡不重寫一份
  const campusScope = getCampusScope(c);
  const campusIds = campusId ? [campusId] : campusScope ? [...campusScope] : null;

  // 搜尋（#1412）：剝掉保留字元後空了＝什麼都比不到，清單回空，不能變成「不篩」——
  // 傳 '' 給 SQL（不是提早回），月總數照算
  const term = q ? q.replace(CHANGE_SEARCH_RESERVED, '') : null;

  // 分頁單位是「一則」（一批或一筆，#1314 S3）：在 SQL 裡分組後分頁，見 lib/change-log-sql.ts。
  // 排序用各組最新的 created_at：這是 log 檢視，關心的是「最近發生了什麼」。
  const db = c.get('auth')?.pool;
  if (!db) return c.json({ error: '查詢異動失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
  let result: Awaited<ReturnType<typeof changeLogViaSql>>;
  try {
    result = await changeLogViaSql(db, {
      orgId,
      from,
      to,
      changeType: changeType ?? null,
      campusIds,
      term,
      page,
      pageSize,
    });
  } catch (err) {
    console.error('[sessions/changes] 讀取失敗：', err instanceof Error ? err.message : err);
    return c.json({ error: '查詢異動失敗', code: 'DB_ERROR' }, 500);
  }

  return c.json(
    {
      data: (result.rows as unknown as ChangeLogRow[]).map(describeChange),
      meta: {
        total: result.total,
        rowTotal: result.rowTotal,
        page,
        pageSize,
        monthTotal: result.monthTotal,
        monthCancelledSessions: result.monthCancelledSessions,
        typeRows: result.typeRows,
      },
    },
    200,
  );
});

const retryChangeNoticeRoute = createRoute({
  method: 'post',
  path: '/changes/{id}/notify-retry',
  tags: ['Sessions'],
  summary: '重發課務異動的家長通知（只補沒收到的人）',
  description:
    '#2759：重跑同一個事件的家長通知，去重鍵跟第一次相同，已收到的人不會再收一則。' +
    '一批的話整批重發（受限管理員只發自己分校的班）。權限同做異動（mount 擋 manage_courses）。',
  request: { params: z.object({ id: DbUuidSchema }) },
  responses: {
    200: {
      description:
        '重發完成；回這筆異動最新的通知人數（notifiedCount）與這次新發的則數（sentCount，已收到的不算）',
      content: {
        'application/json': {
          schema: z.object({
            data: z.object({
              notifiedCount: z.number().int().nullable(),
              /** #3309 G1-2：這次重發真的新寫進去幾則。notifiedCount 是「應收人數」，畫面拿它蓋掉列上的數 */
              sentCount: z.number().int(),
              notifyError: z.string().nullable(),
            }),
          }),
        },
      },
    },
    403: { description: '不在分校範圍', content: { 'application/json': { schema: ErrorSchema } } },
    404: {
      description: '找不到這筆異動',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: { description: '發送失敗', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(retryChangeNoticeRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const { id } = c.req.valid('param');
  const scope = getCampusScope(c);
  let result: Awaited<ReturnType<typeof retryParentNotice>>;
  try {
    result = await retryParentNotice(supabase, {
      orgId,
      actorUserId: c.get('userId'),
      changeId: id,
      campusScope: scope ? [...scope] : null,
    });
  } catch (err) {
    console.error(
      '[sessions/changes] 重發家長通知失敗：',
      err instanceof Error ? err.message : err,
    );
    return c.json({ error: '通知沒發出去', code: 'NOTIFY_FAILED' }, 500);
  }
  if (result === 'not-found') return c.json({ error: '找不到這筆異動', code: 'NOT_FOUND' }, 404);
  if (result === 'out-of-scope') {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }
  const { sent } = result;
  const { data, error } = await supabase
    .from('schedule_changes')
    .select('notified_count, notify_error')
    .eq('org_id', orgId)
    .eq('id', id)
    .single();
  if (error) return c.json({ error: '查詢異動失敗', code: 'DB_ERROR' }, 500);
  return c.json(
    {
      data: {
        notifiedCount: (data.notified_count as number | null) ?? null,
        sentCount: sent,
        notifyError: (data.notify_error as string | null) ?? null,
      },
    },
    200,
  );
});

const getSessionChangesRoute = createRoute({
  method: 'get',
  path: '/{id}/changes',
  tags: ['Sessions'],
  summary: '查詢單一課堂異動紀錄',
  request: {
    params: SessionIdParamsSchema,
  },
  responses: {
    200: {
      description: '成功',
      content: {
        'application/json': {
          schema: SessionChangesResponseSchema,
        },
      },
    },
    400: {
      description: '查詢失敗',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(getSessionChangesRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const { id } = c.req.valid('param');

  // #2493 R4：範圍外分校的課堂跟不存在一樣（本支對不存在回 200 空陣列，範圍外同一個回應）
  const changeCampusIds = campusFilterIds(getCampusScope(c), undefined);
  let sessionQuery = supabase
    .from('sessions')
    .select(
      `
      id,
      created_at,
      created_by,
      creator:ba_user!created_by ( name ),
      classes!inner ( campus_id )
    `,
    )
    .eq('org_id', orgId)
    .eq('id', id);
  if (changeCampusIds) sessionQuery = sessionQuery.in('classes.campus_id', [...changeCampusIds]);
  const { data: sessionData, error: sessionError } = await sessionQuery.maybeSingle();

  if (sessionError) {
    return c.json({ error: sessionError.message, code: 'DB_ERROR' }, 500);
  }

  if (!sessionData) {
    return c.json({ data: [] }, 200);
  }

  const { data, error } = await supabase
    .from('schedule_changes')
    .select(SESSION_CHANGES_SELECT)
    .eq('org_id', orgId)
    .eq('session_id', id)
    .order('created_at', { ascending: false });

  if (error) {
    return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
  }

  const sessionId = sessionData['id'] as string;
  const sessionCreatedAt = sessionData['created_at'] as string | undefined;
  const creatorRow = normalizeRelationRow(sessionData['creator']);
  const sessionCreatedByName = (creatorRow?.['name'] as string | null | undefined) ?? null;
  const historyItems = (data ?? []).map((row) => mapSessionChange(row as Record<string, unknown>));
  // 加開的課堂（#1109）有真的 creation 列，不再合成第二筆
  if (sessionCreatedAt && !historyItems.some((item) => item.changeType === 'creation')) {
    historyItems.push(
      buildSessionCreationHistory({
        sessionId,
        sessionCreatedAt,
        createdByName: sessionCreatedByName,
      }),
    );
  }
  historyItems.sort((left, right) => right.createdAt.localeCompare(left.createdAt));

  return c.json(
    {
      data: historyItems,
    },
    200,
  );
});

// ============================================================
// PATCH /api/sessions/:id/makeup —— 設定/清除「這堂補的是哪一堂停課」
// ============================================================
//
// 指定：只有單獨加開的課可以（#3471），要帶名單；連結、名單、流水同一筆交易（`lib/makeup-session.ts`）。
// 解除：平常課以前連過的也能解除；名單留著，流水不動。設計見 kb/wiki/architecture/session-makeup.md。
const setSessionMakeupRoute = createRoute({
  method: 'patch',
  path: '/{id}/makeup',
  tags: ['Sessions'],
  summary: '設定或清除「這堂課補的是哪一堂停課」',
  request: {
    params: z.object({ id: DbUuidSchema }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            /** `null` = 清除連結。清除**不寫流水** —— 舊的那筆就是它的歷史 */
            makeupForSessionId: DbUuidSchema.nullable(),
            /** 要來補課的學生；指定時必填，至少一位 */
            attendeeIds: z.array(DbUuidSchema).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: '已更新',
      content: {
        'application/json': {
          schema: z.object({
            ok: z.boolean(),
            /** 沒勾到的人有沒有收到「不用來」；false＝名單存了、通知沒發出去。解除連結不發，沒有這欄 */
            notified: z.boolean().optional(),
          }),
        },
      },
    },
    400: {
      description: '沒有勾學生，或名單裡有人那天不在這班',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    403: {
      description: '沒有這個分校的權限',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    404: { description: '課堂不存在', content: { 'application/json': { schema: ErrorSchema } } },
    409: {
      description:
        '平常排定的課、不是同一個班、目標不是停課、那堂停課已經有補課、或取消勾了已出席的人',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: { description: '操作失敗', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

/** 補課名單變了的通知；發不出去回 false，名單已經存了，由畫面告訴行政 */
async function noticeRoster(
  c: Context<AppEnv>,
  made: Pick<ReplacedRoster, 'sessionId' | 'addedEnrollments'> & RosterSideEffects,
): Promise<boolean> {
  try {
    await notifyRosterChange(c.get('supabase'), {
      orgId: c.get('orgId'),
      actorUserId: c.get('userId'),
      sessionId: made.sessionId,
      added: new Set(made.addedEnrollments),
      removed: new Set(made.removedEnrollments),
      cancelledMeals: made.cancelledMeals,
    });
    return true;
  } catch (err) {
    console.error('[sessions/roster notify]', err);
    return false;
  }
}

app.openapi(setSessionMakeupRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id } = c.req.valid('param');
  const { makeupForSessionId, attendeeIds } = c.req.valid('json');

  // **分校範圍要自己驗（#561）。** 全域的 `campusRequestGuard` 只看 query string，
  // 而這支端點的標的來自 **path 與 body** —— A21 gate 也只看 query 參數，
  // 所以這條路徑沒有任何自動機制在守，少了下面兩道，只管 A 校的管理員
  // 可以把 B 校的課堂設成補課。
  //
  // `sessions` 沒有 `campus_id`，要經 `class_id → classes.campus_id` 間接取得，
  // 所以查詢要 embed 它。`classes!inner` 是刻意的：撈不到班的 session 直接
  // 當成不存在（404）而不是繼續往下跑。
  const campusScope = getCampusScope(c);

  const { data: session } = await supabase
    .from('sessions')
    .select('id, class_id, status, session_date, makeup_for_session_id, classes!inner(campus_id)')
    .eq('id', id)
    .eq('org_id', orgId)
    .maybeSingle();

  if (!session) {
    return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
  }

  if (!isCampusAllowed(campusScope, sessionCampusId(session as Record<string, unknown>))) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  // ── 清除連結 ──────────────────────────────────────────────────────────────
  // **不寫流水。** 連結被解除時 FK 是 null 而舊的那筆流水仍記著它發生過 ——
  // 那是正確的，不要去修流水（計畫席裁定）。多寫一筆「解除」會讓上面那條
  // 不變量查詢多一種例外。
  if (makeupForSessionId === null) {
    const { error } = await supabase
      .from('sessions')
      .update({ makeup_for_session_id: null })
      .eq('id', id)
      .eq('org_id', orgId);

    if (error) return c.json({ error: error.message, code: 'DB_ERROR' }, 500);

    return c.json({ ok: true }, 200);
  }

  // ── 設定連結 ──────────────────────────────────────────────────────────────
  const { data: target } = await supabase
    .from('sessions')
    .select('id, class_id, status, session_date, classes!inner(campus_id)')
    .eq('id', makeupForSessionId)
    .eq('org_id', orgId)
    .single();

  if (!target) {
    return c.json({ error: '找不到要補的那堂課', code: 'TARGET_NOT_FOUND' }, 404);
  }

  // **第二次，而且是刻意的。** 下面的「同班限制」會讓兩堂課必然同分校，
  // 所以這一道**今天**是多餘的 —— 但那是「被別的檢查順便蓋住」，不是被守住。
  // 同班限制是**業務規則**（設計文件決策 1），哪天它放寬（例如允許跨班補課），
  // 這裡就是唯一擋著越權的東西。**授權不要靠業務規則順便成立。**
  if (!isCampusAllowed(campusScope, sessionCampusId(target as Record<string, unknown>))) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }
  const pool = getAuth(c).pool;
  if (!pool) return c.json({ error: '設定補課失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
  const actorName = await loadDisplayName(supabase, orgId, userId);
  let made: Awaited<ReturnType<typeof designateMakeupInTx>>;
  try {
    made = await withTx(pool, (db) =>
      designateMakeupInTx(db, {
        orgId,
        sessionId: id,
        cancelledSessionId: makeupForSessionId,
        attendeeIds: attendeeIds ?? [],
        userId,
        actorName,
      }),
    );
  } catch (err) {
    if (err instanceof MakeupError) {
      return c.json({ error: err.message, code: err.code }, MAKEUP_STATUS[err.code] ?? 409);
    }
    console.error('[sessions/makeup]', err);
    return c.json({ error: '設定補課失敗', code: 'DB_ERROR' }, 500);
  }

  await noticeMakeupBills(c, made);
  // 多勾到的人今天或之前刷過卡就補出席；自己記 log，不擋（名單已經存了）
  if (made.added.length > 0) {
    await fillUncancelledAttendance(supabase, orgId, [
      { id, class_id: made.classId, session_date: made.date },
    ]);
  }
  // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
  await queueScheduleChangeNotice(c, [{ session_id: id, change_type: 'makeup' }]);
  // 加開時全班都收過通知，沒勾到的要告訴他不用來
  const notified = await noticeRoster(c, { ...made, addedEnrollments: [] });

  return c.json({ ok: true, notified }, 200);
});

// ============================================================
// GET /api/sessions/:id/makeup-candidates —— 這堂課可以補哪幾堂停課
// ============================================================
//
// 使用者 2026-09-07 裁定：**隱藏已經被補過的**（不是灰掉，是不出現）。
//
// 只有單獨加開的課能指定（#3471）；平常排定的課回空清單。
//
// **不分頁，回全部 + 一個上限**（design-web 2026-09-07 的構圖）：
// 消費端是 `p-select` 下拉，而下拉本來就翻不了頁。
// ⚠️ **`MAKEUP_CANDIDATE_LIMIT` 是安全閥不是容量規劃** —— 它沒有經過任何量測
// （本機 `cancelled` 只有 1 筆、`makeup_for_session_id` 非空 0 筆，量不出分布）。
// **N 真的大到需要翻頁時，正解是換控制項，不是加 `cursor` 參數。**
const listMakeupCandidatesRoute = createRoute({
  method: 'get',
  path: '/{id}/makeup-candidates',
  tags: ['Sessions'],
  summary: '這堂課可以補哪幾堂停課（同班、尚未被補過）',
  request: { params: z.object({ id: DbUuidSchema }) },
  responses: {
    200: {
      description: '可補的停課課堂',
      content: { 'application/json': { schema: MakeupCandidateListResponseSchema } },
    },
    400: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    403: {
      description: '沒有這個分校的權限',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    404: { description: '課堂不存在', content: { 'application/json': { schema: ErrorSchema } } },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(listMakeupCandidatesRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const { id } = c.req.valid('param');

  // 分校範圍照 `PATCH /{id}/makeup` 同一道（#561）—— 標的來自 path，
  // 而 `campusRequestGuard` 與 A21 gate 都只看 query 參數。
  const campusScope = getCampusScope(c);

  const { data: session } = await supabase
    .from('sessions')
    .select('id, class_id, classes!inner(campus_id)')
    .eq('id', id)
    .eq('org_id', orgId)
    .maybeSingle();

  if (!session) {
    return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
  }

  if (!isCampusAllowed(campusScope, sessionCampusId(session as Record<string, unknown>))) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  const { data: added, error: addedError } = await supabase
    .from('schedule_changes')
    .select('id')
    .eq('org_id', orgId)
    .eq('session_id', id)
    .eq('change_type', 'creation')
    .limit(1);
  if (addedError) return c.json({ error: addedError.message, code: 'DB_ERROR' }, 500);
  if ((added ?? []).length === 0) return c.json({ data: [] }, 200);

  // 反向 embed 帶回「誰補了這堂」——「已經被補過」的判定交給
  // `filterMakeupCandidates`（重用 `mapSessionMakeup`），**不在這裡再寫一次條件**。
  // ⚠️ `made_up_by` 不能加 `!inner`：那會把「沒有補課的停課」整批篩掉 ——
  // 也就是把清單裡唯一該出現的東西篩光（本機實測 `!inner` 讓 19 筆變 0 筆）。
  const { data, error } = await supabase
    .from('sessions')
    .select(
      'id, session_date, start_time, end_time, made_up_by:sessions!makeup_for_session_id(id, session_date, status)',
    )
    .eq('org_id', orgId)
    .eq('class_id', (session as { class_id: string }).class_id)
    .eq('status', 'cancelled')
    .order('session_date')
    .order('start_time')
    .limit(MAKEUP_CANDIDATE_LIMIT);

  if (error) {
    return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
  }

  return c.json(
    { data: filterMakeupCandidates((data ?? []) as Array<Record<string, unknown>>) },
    200,
  );
});

// ============================================================
// GET /api/sessions/:id/makeup-attendees —— 這堂停課要補，可以勾誰（#3471）
// ============================================================
const toMakeupAttendee = ({ enrollmentId: _, notes, ...rest }: MakeupCandidate) => ({
  ...rest,
  notes: [...notes],
});

const makeupAttendeesRoute = createRoute({
  method: 'get',
  path: '/{id}/makeup-attendees',
  // 排補課的人才看得到誰退過費、剩幾堂；mount 只擋寫，這支讀也要（#3705）
  middleware: [requireAdminPermission('manage_courses')] as const,
  tags: ['Sessions'],
  summary: '這堂停課的補課可以勾哪些學生、預設勾誰',
  request: {
    /** 停課的那堂 */
    params: z.object({ id: DbUuidSchema }),
    query: z.object({
      /** 拿已經加開的這堂來補；不帶就是新加一堂，要帶日期與時間 */
      sessionId: DbUuidSchema.optional(),
      date: DateSchema.optional(),
      startTime: TimeSchema.optional(),
      endTime: TimeSchema.optional(),
    }),
  },
  responses: {
    200: {
      description: '補課那堂在這班上的學生',
      content: {
        'application/json': {
          schema: z.object({ data: z.array(MakeupAttendeeSchema) }),
        },
      },
    },
    400: {
      description: '沒帶加開的課，也沒帶日期與時間',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    403: {
      description: '沒有這個分校的權限',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    404: { description: '課堂不存在', content: { 'application/json': { schema: ErrorSchema } } },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(makeupAttendeesRoute, async (c) => {
  const orgId = c.get('orgId');
  const { id } = c.req.valid('param');
  const query = c.req.valid('query');
  const pool = getAuth(c).pool;
  if (!pool) return c.json({ error: '讀不到名單', code: 'DB_POOL_UNAVAILABLE' }, 500);
  try {
    const { rows } = await pool.query<{
      id: string;
      class_id: string;
      campus_id: string;
      date: string;
      start_time: string;
      end_time: string;
    }>(
      `select s.id, s.class_id, c.campus_id, s.session_date::text as date,
              to_char(s.start_time, 'HH24:MI') as start_time, to_char(s.end_time, 'HH24:MI') as end_time
         from public.sessions s join public.classes c on c.id = s.class_id
        where s.org_id = $1::uuid and s.id = any($2::uuid[])`,
      [orgId, [id, ...(query.sessionId ? [query.sessionId] : [])]],
    );
    const target = rows.find((r) => r.id === id);
    if (!target) return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
    if (!isCampusAllowed(getCampusScope(c), target.campus_id)) {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }
    let slot: { date: string; startTime: string; endTime: string; sessionId?: string };
    if (query.sessionId) {
      const session = rows.find((r) => r.id === query.sessionId);
      if (!session || session.class_id !== target.class_id) {
        return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
      }
      slot = {
        date: session.date,
        startTime: session.start_time,
        endTime: session.end_time,
        sessionId: session.id,
      };
    } else if (query.date && query.startTime && query.endTime) {
      slot = { date: query.date, startTime: query.startTime, endTime: query.endTime };
    } else {
      return c.json({ error: '請先選補課的日期和時間', code: 'SLOT_REQUIRED' }, 400);
    }
    const [people] = await makeupCandidates(pool, {
      orgId,
      items: [{ cancelledSessionId: id, ...slot }],
    });
    return c.json(
      {
        data: people!.map(toMakeupAttendee),
      },
      200,
    );
  } catch (err) {
    console.error('[sessions/makeup-attendees]', err);
    return c.json({ error: '讀不到名單', code: 'DB_ERROR' }, 500);
  }
});

// ============================================================
// GET／PUT /api/sessions/:id/attendees —— 補課名單（#3471）
// ============================================================
const AttendeesResponseSchema = z.object({ data: z.array(MakeupAttendeeSchema) });

/** 路由共用：這堂在不在本機構、在不在他管的分校 */
async function sessionWriteScope(
  c: Context<AppEnv>,
  id: string,
): Promise<'ok' | 'not-found' | 'out-of-scope'> {
  const { data, error } = await c
    .get('supabase')
    .from('sessions')
    .select('id, classes!inner(campus_id)')
    .eq('id', id)
    .eq('org_id', c.get('orgId'))
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return 'not-found';
  return isCampusAllowed(getCampusScope(c), sessionCampusId(data as Record<string, unknown>))
    ? 'ok'
    : 'out-of-scope';
}

const attendeesErrors = {
  403: {
    description: '沒有這個分校的權限',
    content: { 'application/json': { schema: ErrorSchema } },
  },
  404: { description: '課堂不存在', content: { 'application/json': { schema: ErrorSchema } } },
  409: {
    description: '沒有補課名單、已停課、或拿掉了已出席的人',
    content: { 'application/json': { schema: ErrorSchema } },
  },
  500: { description: '操作失敗', content: { 'application/json': { schema: ErrorSchema } } },
};

app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/attendees',
    // 同 makeup-attendees：名單會寫誰退過費、剩幾堂（#3705）
    middleware: [requireAdminPermission('manage_courses')] as const,
    tags: ['Sessions'],
    summary: '改補課名單用：可以勾的學生，勾著的是現在名單上的',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '名單',
        content: { 'application/json': { schema: AttendeesResponseSchema } },
      },
      ...attendeesErrors,
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const orgId = c.get('orgId');
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀不到名單', code: 'DB_POOL_UNAVAILABLE' }, 500);
    try {
      const scope = await sessionWriteScope(c, id);
      if (scope === 'not-found') return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
      if (scope === 'out-of-scope') {
        return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
      }
      const { rows } = await pool.query<{
        attendee_ids: string[] | null;
        target: string;
        date: string;
        start_time: string;
        end_time: string;
      }>(
        `select attendee_ids, coalesce(makeup_for_session_id, id) as target, session_date::text as date,
                to_char(start_time, 'HH24:MI') as start_time, to_char(end_time, 'HH24:MI') as end_time
           from public.sessions where org_id = $1::uuid and id = $2::uuid`,
        [orgId, id],
      );
      const session = rows[0];
      // 一般課沒有補課名單
      if (!session?.attendee_ids) return c.json({ data: [] }, 200);
      const [people] = await makeupCandidates(pool, {
        orgId,
        items: [
          {
            cancelledSessionId: session.target,
            date: session.date,
            startTime: session.start_time,
            endTime: session.end_time,
            sessionId: id,
          },
        ],
      });
      const onList = new Set(session.attendee_ids);
      return c.json(
        {
          data: people!.map((p) => ({ ...toMakeupAttendee(p), checked: onList.has(p.studentId) })),
        },
        200,
      );
    } catch (err) {
      console.error('[sessions/attendees read]', err);
      return c.json({ error: '讀不到名單', code: 'DB_ERROR' }, 500);
    }
  },
);

app.openapi(
  createRoute({
    method: 'put',
    path: '/{id}/attendees',
    tags: ['Sessions'],
    summary: '改補課名單，傳整份',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': { schema: z.object({ attendeeIds: z.array(DbUuidSchema) }) },
        },
      },
    },
    responses: {
      200: {
        description: '已存。`notified` false＝名單已改，通知沒發出去',
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({
                added: z.number().int(),
                removed: z.number().int(),
                notified: z.boolean(),
              }),
            }),
          },
        },
      },
      400: {
        description: '一位都沒勾，或有人那天不在這班',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      ...attendeesErrors,
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { attendeeIds } = c.req.valid('json');
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '名單沒有存成功', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const actorName = await loadDisplayName(supabase, orgId, userId);
    let made: Awaited<ReturnType<typeof replaceAttendeesInTx>>;
    try {
      const scope = await sessionWriteScope(c, id);
      if (scope === 'not-found') return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
      if (scope === 'out-of-scope') {
        return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
      }
      made = await withTx(pool, (db) =>
        replaceAttendeesInTx(db, { orgId, sessionId: id, attendeeIds, userId, actorName }),
      );
    } catch (err) {
      if (err instanceof MakeupError) {
        return c.json({ error: err.message, code: err.code }, MAKEUP_STATUS[err.code] ?? 409);
      }
      console.error('[sessions/attendees write]', err);
      return c.json({ error: '名單沒有存成功', code: 'DB_ERROR' }, 500);
    }
    if (made.added.length + made.removed.length > 0) {
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'session',
          resourceId: id,
          action: 'update_makeup_attendees',
          details: { added: [...made.added], removed: [...made.removed] },
        },
        waitUntilFrom(c),
      );
    }
    await noticeMakeupBills(c, made);
    // 今天或之前刷過卡的人補出席；自己記 log，不擋（名單已經存了）
    if (made.added.length > 0) {
      await fillUncancelledAttendance(supabase, orgId, [
        { id, class_id: made.classId, session_date: made.date },
      ]);
    }
    const notified = await noticeRoster(c, made);
    return c.json(
      { data: { added: made.added.length, removed: made.removed.length, notified } },
      200,
    );
  },
);

const cancelSessionRoute = createRoute({
  method: 'post',
  path: '/{id}/cancel',
  tags: ['Sessions'],
  summary: '停課',
  request: {
    params: SessionIdParamsSchema,
    body: {
      content: {
        'application/json': {
          schema: CancelSessionBodySchema,
        },
      },
    },
  },
  responses: {
    403: {
      description: '課堂不在呼叫者的分校範圍（批次：任一堂就整批拒絕）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    200: {
      description: '成功',
      content: {
        'application/json': {
          schema: SingleSessionResultSchema,
        },
      },
    },
    404: {
      description: '課堂不存在',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    409: {
      description: '課堂狀態不可停課；或訂餐剛有變動（MEALS_CHANGED）',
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
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(cancelSessionRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');

  const sessionState = await loadSessionOperationState(supabase, orgId, id);
  if (!sessionState) {
    return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
  }
  if (!resourceCampusAllowed(getCampusScope(c), sessionState.campusId)) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }
  // #2546：已點名（completed）的堂也能停課 → cancelled，出勤紀錄保留；已停課的才擋
  if (sessionState.status === 'cancelled') {
    return c.json(
      { error: '僅可停課狀態為「scheduled」或「completed」的課堂', code: 'STATUS_NOT_CANCELLABLE' },
      409,
    );
  }

  const updates = [{ ids: [id], set: { status: 'cancelled' } }];
  const days: SessionDayChange[] = [
    {
      sessionId: id,
      from: {
        date: sessionState.sessionDate,
        start: sessionState.startTime,
        end: sessionState.endTime,
      },
      to: null,
    },
  ];
  if (body.dryRun) {
    const preview = await runMealPreview(c, updates, days);
    if (preview.failed) return preview.failed as never;
    return c.json({ success: true, meals: preview.value }, 200);
  }

  const actorName = await loadDisplayName(supabase, orgId, userId);
  const batchId = crypto.randomUUID();
  const change = {
    ...buildSingleSessionChangeInsert({
      orgId,
      sessionId: id,
      changeType: 'cancellation',
      sessionState,
      createdByName: actorName,
      reason: body.reason ?? null,
    }),
    // 單堂也有批號：取消的餐記同一顆，恢復上課才認得（#3479）
    batch_id: batchId,
  };
  // 停課、流水、餐同一筆交易（#3479）
  const written = await runSessionBatchWrite(
    c,
    orgId,
    { updates, changes: [change], meals: mealWrite(batchId, body.meals, days) },
    'cancel',
  );
  if (written.failed) return written.failed as never; // 409／500，見 runSessionBatchWrite

  // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
  await queueScheduleChangeNotice(c, [change]);

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'session',
      resourceId: id,
      resourceName: formatAuditSessionResourceName({
        courseName: sessionState.courseName,
        className: sessionState.className,
        sessionDate: sessionState.sessionDate,
        startTime: sessionState.startTime,
      }),
      action: 'cancel_session',
      details: {
        reason: body.reason ?? null,
        ...mealAudit(batchId, written.value, body.meals),
      },
    },
    waitUntilFrom(c),
  );

  return c.json({ success: true }, 200);
});

const substituteSessionRoute = createRoute({
  method: 'post',
  path: '/{id}/substitute',
  tags: ['Sessions'],
  summary: '代課',
  request: {
    params: SessionIdParamsSchema,
    body: {
      content: {
        'application/json': {
          schema: SubstituteSessionBodySchema,
        },
      },
    },
  },
  responses: {
    403: {
      description: '課堂不在呼叫者的分校範圍（批次：任一堂就整批拒絕）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    200: {
      description: '成功',
      content: {
        'application/json': {
          schema: SuccessResponseSchema,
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
    404: {
      description: '課堂不存在',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    409: {
      description: '課堂未指派老師',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(substituteSessionRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');

  const sessionState = await loadSessionOperationState(supabase, orgId, id);
  if (!sessionState) {
    return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
  }
  if (!resourceCampusAllowed(getCampusScope(c), sessionState.campusId)) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }
  try {
    assertSessionOperable(sessionState, { allowCompleted: true });
  } catch (error) {
    if (error instanceof SessionUnassignedError) {
      return c.json({ error: error.message, code: error.code }, 409);
    }
    if (error instanceof SessionCancelledError || error instanceof SessionCompletedError) {
      return c.json({ error: error.message, code: error.code }, 409);
    }
    throw error;
  }

  if (sessionState.teacherId === body.substituteTeacherId) {
    return c.json({ error: '代課老師不可與原老師相同', code: 'INVALID_SUBSTITUTE_TEACHER' }, 400);
  }

  const [
    { data: classRow, error: classRowError },
    { data: teacherSubjectRows, error: teacherSubjectRowsError },
    { data: teacherCampusRows, error: teacherCampusRowsError },
    { data: teacherRow, error: teacherRowError },
  ] = await Promise.all([
    supabase
      .from('classes')
      .select('course_id, campus_id')
      .eq('org_id', orgId)
      .eq('id', sessionState.classId)
      .maybeSingle(),
    supabase.from('staff_subjects').select('subject_id').eq('staff_id', body.substituteTeacherId),
    supabase.from('staff_campuses').select('campus_id').eq('staff_id', body.substituteTeacherId),
    supabase
      .from('staff')
      .select('id, user_id, status')
      .eq('org_id', orgId)
      .eq('id', body.substituteTeacherId)
      .maybeSingle(),
  ]);

  if (classRowError) {
    return c.json({ error: classRowError.message, code: 'DB_ERROR' }, 500);
  }
  if (teacherSubjectRowsError) {
    return c.json({ error: teacherSubjectRowsError.message, code: 'DB_ERROR' }, 500);
  }
  if (teacherCampusRowsError) {
    return c.json({ error: teacherCampusRowsError.message, code: 'DB_ERROR' }, 500);
  }
  if (teacherRowError) {
    return c.json({ error: teacherRowError.message, code: 'DB_ERROR' }, 500);
  }

  const classCourseId = classRow?.['course_id'] as string | undefined;
  const classCampusId = classRow?.['campus_id'] as string | undefined;
  if (!classCourseId || !classCampusId || !teacherRow) {
    return c.json({ error: '代課老師不符合課程科目或分校資格', code: 'TEACHER_NOT_ELIGIBLE' }, 409);
  }

  const substituteTeacherUserId = teacherRow['user_id'] as string | undefined;
  const substituteTeacherStatus = (teacherRow['status'] as string | null) ?? 'inactive';
  if (!substituteTeacherUserId || substituteTeacherStatus !== 'active') {
    return c.json({ error: '代課老師不符合課程科目或分校資格', code: 'TEACHER_NOT_ELIGIBLE' }, 409);
  }

  const { data: substituteTeacherRole, error: substituteTeacherRoleError } = await supabase
    .from('user_roles')
    .select('role')
    .eq('user_id', substituteTeacherUserId)
    .eq('role', 'teacher')
    .maybeSingle();

  if (substituteTeacherRoleError) {
    return c.json({ error: substituteTeacherRoleError.message, code: 'DB_ERROR' }, 500);
  }

  if (!substituteTeacherRole) {
    return c.json({ error: '代課老師不符合課程科目或分校資格', code: 'TEACHER_NOT_ELIGIBLE' }, 409);
  }

  const { data: courseRow, error: courseRowError } = await supabase
    .from('courses')
    .select('subject_id')
    .eq('org_id', orgId)
    .eq('id', classCourseId)
    .maybeSingle();

  if (courseRowError) {
    return c.json({ error: courseRowError.message, code: 'DB_ERROR' }, 500);
  }

  const courseSubjectId = courseRow?.['subject_id'] as string | undefined;
  if (!courseSubjectId) {
    return c.json({ error: '代課老師不符合課程科目或分校資格', code: 'TEACHER_NOT_ELIGIBLE' }, 409);
  }

  const teacherSubjectIds = new Set<string>();
  for (const row of teacherSubjectRows ?? []) {
    const subjectId = row['subject_id'] as string | undefined;
    if (subjectId) {
      teacherSubjectIds.add(subjectId);
    }
  }
  const teacherCampusIds = new Set<string>();
  for (const row of teacherCampusRows ?? []) {
    const campusId = row['campus_id'] as string | undefined;
    if (campusId) {
      teacherCampusIds.add(campusId);
    }
  }

  /**
   * **#854：這個判準已經抽成 `lib/teacher-eligibility.ts`，排課那支也用它。**
   *
   * 這裡保留上面那幾行就地查詢（`teacherSubjectRows` / `teacherCampusRows` 是跟
   * `classRow` 一起用 `Promise.all` 撈的，拆掉會多兩趟往返），
   * 但**判斷式本身指向共用函式的語意**：兩處必須同時為真才算合格。
   * 哪天判準要加第五項（例如「不能是自己」），改的是那支函式 —— 而**這裡會因為
   * `classes.spec.ts` 與 `sessions.spec.ts` 兩邊的測試同時紅而被發現**。
   */
  if (!teacherSubjectIds.has(courseSubjectId) || !teacherCampusIds.has(classCampusId)) {
    return c.json({ error: '代課老師不符合課程科目或分校資格', code: 'TEACHER_NOT_ELIGIBLE' }, 409);
  }

  const { data: teacherConflictRows, error: teacherConflictError } = await supabase
    .from('sessions')
    .select('id, start_time, end_time')
    .eq('org_id', orgId)
    .eq('teacher_id', body.substituteTeacherId)
    .eq('session_date', sessionState.sessionDate)
    .in('status', OCCUPYING_SESSION_STATUSES)
    .neq('id', id);

  if (teacherConflictError) {
    return c.json({ error: teacherConflictError.message, code: 'DB_ERROR' }, 500);
  }

  const substituteStartTime = normalizeTime(sessionState.startTime);
  const substituteEndTime = normalizeTime(sessionState.endTime);
  const teacherConflict = (teacherConflictRows ?? []).find((peer) =>
    isTimeOverlap(
      substituteStartTime,
      substituteEndTime,
      normalizeTime(peer.start_time as string),
      normalizeTime(peer.end_time as string),
    ),
  );
  if (teacherConflict) {
    return c.json({ error: '老師於此時段已有其他課堂', code: 'TEACHER_CONFLICT' }, 409);
  }

  const { data: updatedSession, error: updateError } = await supabase
    .from('sessions')
    .update({
      teacher_id: body.substituteTeacherId,
      assignment_status: 'assigned',
    })
    .eq('id', id)
    .eq('org_id', orgId)
    .select('id')
    .maybeSingle();

  if (updateError) {
    return c.json({ error: updateError.message, code: 'DB_ERROR' }, 500);
  }
  if (!updatedSession) {
    return c.json({ error: '更新失敗', code: 'UPDATE_FAILED' }, 400);
  }

  const actorName = await loadDisplayName(supabase, orgId, userId);

  const { error: insertError } = await supabase.from('schedule_changes').insert(
    buildSingleSessionChangeInsert({
      orgId,
      sessionId: id,
      changeType: 'substitute',
      sessionState,
      createdByName: actorName,
      reason: body.reason ?? null,
      substituteTeacherId: body.substituteTeacherId,
    }),
  );

  if (insertError) {
    return c.json({ error: insertError.message, code: 'DB_ERROR' }, 500);
  }

  // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
  await queueScheduleChangeNotice(c, [
    {
      session_id: id,
      change_type: 'substitute',
      original_teacher_id: sessionState.teacherId ?? null,
      substitute_teacher_id: body.substituteTeacherId,
    },
  ]);

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'session',
      resourceId: id,
      resourceName: formatAuditSessionResourceName({
        courseName: sessionState.courseName,
        className: sessionState.className,
        sessionDate: sessionState.sessionDate,
        startTime: sessionState.startTime,
      }),
      action: 'substitute_teacher',
      details: { newTeacherId: body.substituteTeacherId },
    },
    waitUntilFrom(c),
  );

  return c.json({ success: true }, 200);
});

const rescheduleSessionRoute = createRoute({
  method: 'post',
  path: '/{id}/reschedule',
  tags: ['Sessions'],
  summary: '調課',
  request: {
    params: SessionIdParamsSchema,
    body: {
      content: {
        'application/json': {
          schema: RescheduleSessionBodySchema,
        },
      },
    },
  },
  responses: {
    403: {
      description: '課堂不在呼叫者的分校範圍（批次：任一堂就整批拒絕）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    200: {
      description: '成功',
      content: {
        'application/json': {
          schema: SingleSessionResultSchema,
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
    404: {
      description: '課堂不存在',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    409: {
      description: '課堂狀態不可調整、發生排程衝突，或訂餐剛有變動（MEALS_CHANGED）',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(rescheduleSessionRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');

  const sessionState = await loadSessionOperationState(supabase, orgId, id);
  if (!sessionState) {
    return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
  }
  if (!resourceCampusAllowed(getCampusScope(c), sessionState.campusId)) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  if (sessionState.status === 'cancelled') {
    return c.json({ error: '停課的課堂不能調課', code: 'STATUS_NOT_EDITABLE' }, 409);
  }

  const before = {
    id,
    sessionDate: sessionState.sessionDate,
    startTime: sessionState.startTime,
    endTime: sessionState.endTime,
  };
  const attendance = await loadSessionAttendance(supabase, orgId, [id]);
  if (attendance.error) {
    return c.json({ error: attendance.error.message, code: 'DB_ERROR' }, 500);
  }
  if (isSessionHeld({ ...before, status: sessionState.status }, attendance.of(id))) {
    return c.json({ error: SESSION_HELD_MESSAGE, code: 'SESSION_HELD' }, 409);
  }

  const newStartTime = normalizeTime(body.newStartTime);
  const newEndTime = normalizeTime(body.newEndTime);

  // 驗證是否有實際變更
  const normalizedCurrentStart = normalizeTime(sessionState.startTime);
  const normalizedCurrentEnd = normalizeTime(sessionState.endTime);

  if (
    body.newSessionDate === sessionState.sessionDate &&
    newStartTime === normalizedCurrentStart &&
    newEndTime === normalizedCurrentEnd
  ) {
    return c.json({ error: '調課日期與時間與現有課堂相同，無需調整', code: 'NO_CHANGE' }, 400);
  }

  if (toMinutes(newStartTime) >= toMinutes(newEndTime)) {
    return c.json({ error: '開始時間需早於結束時間', code: 'INVALID_TIME_RANGE' }, 400);
  }

  const classSessionsPromise = supabase
    .from('sessions')
    .select('id, start_time, end_time')
    .eq('org_id', orgId)
    .eq('class_id', sessionState.classId)
    .eq('session_date', body.newSessionDate)
    .in('status', OCCUPYING_SESSION_STATUSES)
    .neq('id', id);

  const teacherSessionsPromise = sessionState.teacherId
    ? supabase
        .from('sessions')
        .select('id, start_time, end_time')
        .eq('org_id', orgId)
        .eq('teacher_id', sessionState.teacherId)
        .eq('session_date', body.newSessionDate)
        .in('status', OCCUPYING_SESSION_STATUSES)
        .neq('id', id)
    : Promise.resolve({ data: [], error: null });

  const [classSessionsResult, teacherSessionsResult] = await Promise.all([
    classSessionsPromise,
    teacherSessionsPromise,
  ]);

  if (classSessionsResult.error) {
    return c.json({ error: classSessionsResult.error.message, code: 'DB_ERROR' }, 500);
  }

  if (teacherSessionsResult.error) {
    return c.json({ error: teacherSessionsResult.error.message, code: 'DB_ERROR' }, 500);
  }

  const classConflict = (classSessionsResult.data ?? []).find((peer) =>
    isTimeOverlap(
      newStartTime,
      newEndTime,
      normalizeTime(peer.start_time as string),
      normalizeTime(peer.end_time as string),
    ),
  );

  if (classConflict) {
    return c.json({ error: '同班級於此時段已有課堂', code: 'CLASS_CONFLICT' }, 409);
  }

  const teacherConflict = (teacherSessionsResult.data ?? []).find((peer) =>
    isTimeOverlap(
      newStartTime,
      newEndTime,
      normalizeTime(peer.start_time as string),
      normalizeTime(peer.end_time as string),
    ),
  );

  if (teacherConflict) {
    return c.json({ error: '老師於此時段已有其他課堂', code: 'TEACHER_CONFLICT' }, 409);
  }

  const updates = [
    {
      ids: [id],
      set: { session_date: body.newSessionDate, start_time: newStartTime, end_time: newEndTime },
    },
  ];
  const days: SessionDayChange[] = [
    {
      sessionId: id,
      from: {
        date: sessionState.sessionDate,
        start: sessionState.startTime,
        end: sessionState.endTime,
      },
      to: { date: body.newSessionDate, start: newStartTime, end: newEndTime },
    },
  ];
  if (body.dryRun) {
    const preview = await runMealPreview(c, updates, days);
    if (preview.failed) return preview.failed as never;
    return c.json({ success: true, meals: preview.value }, 200);
  }

  const actorName = await loadDisplayName(supabase, orgId, userId);
  const batchId = crypto.randomUUID();
  const change = {
    ...buildSingleSessionChangeInsert({
      orgId,
      sessionId: id,
      changeType: 'reschedule',
      sessionState,
      createdByName: actorName,
      reason: body.reason ?? null,
      newSessionDate: body.newSessionDate,
      newStartTime,
      newEndTime,
    }),
    // 單堂也有批號：取消的餐記同一顆（#3479）
    batch_id: batchId,
  };

  // 改課堂、請假重算、流水、餐同一筆交易（#3238、#3479）；改到別天時出勤由觸發器清掉
  const written = await runSessionBatchWrite(
    c,
    orgId,
    {
      updates,
      moved: { recordedBy: userId, before: [before] },
      changes: [change],
      meals: mealWrite(batchId, body.meals, days),
    },
    'reschedule',
  );
  if (written.failed) return written.failed as never; // 409／500，見 runSessionBatchWrite
  await backfillMovedSessions(supabase, orgId, [{ id, newDate: body.newSessionDate }]);

  // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
  await queueScheduleChangeNotice(c, [change]);

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'session',
      resourceId: id,
      resourceName: formatAuditSessionResourceName({
        courseName: sessionState.courseName,
        className: sessionState.className,
        sessionDate: sessionState.sessionDate,
        startTime: sessionState.startTime,
      }),
      action: 'reschedule_session',
      details: {
        newDate: body.newSessionDate,
        newStartTime: body.newStartTime,
        newEndTime: body.newEndTime,
        // 改到別天清掉的原點名紀錄（#3238）
        clearedAttendance:
          body.newSessionDate === sessionState.sessionDate
            ? []
            : clearedAttendanceDetails([id], attendance.of),
        ...mealAudit(batchId, written.value, body.meals),
      },
    },
    waitUntilFrom(c),
  );

  return c.json({ success: true }, 200);
});

const batchAssignTeacherRoute = createRoute({
  method: 'patch',
  path: '/batch-assign-teacher',
  tags: ['Sessions'],
  summary: '批次指派老師（sessionIds）',
  request: {
    body: {
      content: {
        'application/json': {
          schema: BatchAssignTeacherBodySchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: '成功',
      content: {
        'application/json': {
          schema: BatchAssignTeacherResultSchema,
        },
      },
    },
    403: {
      description: '有課堂不在呼叫者的分校範圍（整批拒絕）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    400: {
      description: '參數或資料錯誤',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    409: {
      description: '同班同時段撞堂（整批已回滾，#2232）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: {
      description: '寫入失敗（整批已回滾）／資料庫連線不可用',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

app.openapi(batchAssignTeacherRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const body = c.req.valid('json');
  const uniqueSessionIds = [...new Set(body.sessionIds)];
  const includeAssigned = body.includeAssigned ?? false;
  const dryRun = body.dryRun ?? false;

  const { data: sessionRows, error: sessionRowsError } = await inChunks(uniqueSessionIds, (part) =>
    supabase
      .from('sessions')
      .select(
        'id, class_id, session_date, start_time, end_time, status, assignment_status, teacher_id',
      )
      .eq('org_id', orgId)
      .in('id', part),
  );

  if (sessionRowsError) {
    return c.json({ error: sessionRowsError.message, code: 'DB_ERROR' }, 500);
  }

  const targetSessions = (sessionRows ?? []) as Array<{
    id: string;
    class_id: string;
    session_date: string;
    start_time: string;
    end_time: string;
    status: 'scheduled' | 'completed' | 'cancelled';
    assignment_status: 'assigned' | 'unassigned' | null;
    teacher_id: string | null;
  }>;

  if (targetSessions.length === 0) {
    return c.json(
      {
        updated: 0,
        skippedConflicts: 0,
        skippedNotEligible: uniqueSessionIds.length,
        conflicts: [],
        dryRun,
      },
      200,
    );
  }

  const targetClassIds = [...new Set(targetSessions.map((session) => session.class_id))];
  const [
    { data: classRows, error: classRowsError },
    { data: teacherSubjectRows, error: teacherSubjectRowsError },
    { data: teacherCampusRows, error: teacherCampusRowsError },
    { data: teacherRow, error: teacherRowError },
  ] = await Promise.all([
    supabase
      .from('classes')
      .select('id, course_id, campus_id')
      .eq('org_id', orgId)
      .in('id', targetClassIds),
    supabase.from('staff_subjects').select('subject_id').eq('staff_id', body.teacherId),
    supabase.from('staff_campuses').select('campus_id').eq('staff_id', body.teacherId),
    supabase
      .from('staff')
      .select('id, user_id, status')
      .eq('org_id', orgId)
      .eq('id', body.teacherId)
      .maybeSingle(),
  ]);

  if (classRowsError) {
    return c.json({ error: classRowsError.message, code: 'DB_ERROR' }, 500);
  }
  if (
    batchOutOfCampusScope(
      getCampusScope(c),
      targetClassIds,
      new Map((classRows ?? []).map((row) => [row['id'] as string, row['campus_id'] as string])),
    )
  ) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }
  if (teacherSubjectRowsError) {
    return c.json({ error: teacherSubjectRowsError.message, code: 'DB_ERROR' }, 500);
  }
  if (teacherCampusRowsError) {
    return c.json({ error: teacherCampusRowsError.message, code: 'DB_ERROR' }, 500);
  }
  if (teacherRowError) {
    return c.json({ error: teacherRowError.message, code: 'DB_ERROR' }, 500);
  }
  if (!teacherRow) {
    return c.json(
      {
        updated: 0,
        skippedConflicts: 0,
        skippedNotEligible: uniqueSessionIds.length,
        conflicts: [],
        dryRun,
      },
      200,
    );
  }

  const batchTeacherUserId = teacherRow['user_id'] as string | undefined;
  const batchTeacherStatus = (teacherRow['status'] as string | null) ?? 'inactive';
  if (!batchTeacherUserId || batchTeacherStatus !== 'active') {
    return c.json(
      {
        updated: 0,
        skippedConflicts: 0,
        skippedNotEligible: uniqueSessionIds.length,
        conflicts: [],
        dryRun,
      },
      200,
    );
  }

  const { data: batchTeacherRole, error: batchTeacherRoleError } = await supabase
    .from('user_roles')
    .select('role')
    .eq('user_id', batchTeacherUserId)
    .eq('role', 'teacher')
    .maybeSingle();

  if (batchTeacherRoleError) {
    return c.json({ error: batchTeacherRoleError.message, code: 'DB_ERROR' }, 500);
  }
  if (!batchTeacherRole) {
    return c.json(
      {
        updated: 0,
        skippedConflicts: 0,
        skippedNotEligible: uniqueSessionIds.length,
        conflicts: [],
        dryRun,
      },
      200,
    );
  }

  const classCourseMap = new Map<string, string>();
  const classCampusMap = new Map<string, string>();
  for (const row of classRows ?? []) {
    const classId = row['id'] as string | undefined;
    const courseId = row['course_id'] as string | undefined;
    const campusId = row['campus_id'] as string | undefined;
    if (classId && courseId) {
      classCourseMap.set(classId, courseId);
    }
    if (classId && campusId) {
      classCampusMap.set(classId, campusId);
    }
  }

  const courseIds = [...new Set([...classCourseMap.values()])];
  const courseSubjectMap = new Map<string, string>();
  if (courseIds.length > 0) {
    const { data: courseRows, error: courseRowsError } = await supabase
      .from('courses')
      .select('id, subject_id')
      .eq('org_id', orgId)
      .in('id', courseIds);

    if (courseRowsError) {
      return c.json({ error: courseRowsError.message, code: 'DB_ERROR' }, 500);
    }

    for (const row of courseRows ?? []) {
      const courseId = row['id'] as string | undefined;
      const subjectId = row['subject_id'] as string | null | undefined;
      if (courseId && subjectId) {
        courseSubjectMap.set(courseId, subjectId);
      }
    }
  }

  const teacherSubjectIds = new Set<string>();
  for (const row of teacherSubjectRows ?? []) {
    const subjectId = row['subject_id'] as string | undefined;
    if (subjectId) {
      teacherSubjectIds.add(subjectId);
    }
  }
  const teacherCampusIds = new Set<string>();
  for (const row of teacherCampusRows ?? []) {
    const campusId = row['campus_id'] as string | undefined;
    if (campusId) {
      teacherCampusIds.add(campusId);
    }
  }

  const sessionDates = targetSessions.map((session) => session.session_date);
  const sortedDates = [...sessionDates].sort();
  const minDate = sortedDates[0];
  const maxDate = sortedDates[sortedDates.length - 1];

  const { data: teacherBusyRows, error: teacherBusyError } = await supabase
    .from('sessions')
    .select('id, session_date, start_time, end_time')
    .eq('org_id', orgId)
    .eq('teacher_id', body.teacherId)
    .in('status', OCCUPYING_SESSION_STATUSES)
    .gte('session_date', minDate)
    .lte('session_date', maxDate);

  if (teacherBusyError) {
    return c.json({ error: teacherBusyError.message, code: 'DB_ERROR' }, 500);
  }

  const teacherBusySlots = (teacherBusyRows ?? []).map((row) => ({
    sessionId: row.id as string,
    sessionDate: row.session_date as string,
    startTime: normalizeTime(row.start_time as string),
    endTime: normalizeTime(row.end_time as string),
  }));

  const sortedTargets = [...targetSessions].sort((a, b) => {
    const dateCompare = a.session_date.localeCompare(b.session_date);
    if (dateCompare !== 0) return dateCompare;
    return normalizeTime(a.start_time).localeCompare(normalizeTime(b.start_time));
  });

  let skippedNotEligible = uniqueSessionIds.length - targetSessions.length;
  let skippedConflicts = 0;
  const updatedIds: string[] = [];
  const conflicts: Array<{
    sessionId: string;
    sessionDate: string;
    startTime: string;
    endTime: string;
    conflictWithSessionId: string;
  }> = [];
  const plannedSlots: Array<{
    sessionId: string;
    sessionDate: string;
    startTime: string;
    endTime: string;
  }> = [];

  for (const session of sortedTargets) {
    const assignmentStatus =
      session.assignment_status ?? (session.teacher_id ? 'assigned' : 'unassigned');
    if (session.status !== 'scheduled') {
      skippedNotEligible += 1;
      continue;
    }
    if (!includeAssigned && assignmentStatus === 'assigned') {
      skippedNotEligible += 1;
      continue;
    }

    const courseId = classCourseMap.get(session.class_id);
    const subjectId = courseId ? courseSubjectMap.get(courseId) : undefined;
    const campusId = classCampusMap.get(session.class_id);
    if (
      !subjectId ||
      !teacherSubjectIds.has(subjectId) ||
      !campusId ||
      !teacherCampusIds.has(campusId)
    ) {
      skippedNotEligible += 1;
      continue;
    }

    const sessionStart = normalizeTime(session.start_time);
    const sessionEnd = normalizeTime(session.end_time);
    const conflict = [...teacherBusySlots, ...plannedSlots].find(
      (slot) =>
        slot.sessionId !== session.id &&
        slot.sessionDate === session.session_date &&
        isTimeOverlap(sessionStart, sessionEnd, slot.startTime, slot.endTime),
    );

    if (conflict) {
      skippedConflicts += 1;
      conflicts.push({
        sessionId: session.id,
        sessionDate: session.session_date,
        startTime: toHHmm(sessionStart) ?? sessionStart,
        endTime: toHHmm(sessionEnd) ?? sessionEnd,
        conflictWithSessionId: conflict.sessionId,
      });
      continue;
    }

    updatedIds.push(session.id);
    plannedSlots.push({
      sessionId: session.id,
      sessionDate: session.session_date,
      startTime: sessionStart,
      endTime: sessionEnd,
    });
  }

  if (!dryRun && updatedIds.length > 0) {
    // 這支不寫流水（#1100 §2）；寫入走池、id 不進 URL（#2232）
    const { failed } = await runSessionBatchWrite(
      c,
      orgId,
      {
        updates: [
          { ids: updatedIds, set: { teacher_id: body.teacherId, assignment_status: 'assigned' } },
        ],
      },
      'batch-assign-teacher',
    );
    if (failed) return failed as never; // 409／500，見 runSessionBatchWrite
  }

  if (!dryRun) {
    // #1693：這支不寫流水（#1100 §2），通知照樣發（Q3）；原老師與新老師都收
    const batchId = crypto.randomUUID();
    const previousTeacher = new Map(sortedTargets.map((t) => [t.id, t.teacher_id]));
    await queueScheduleChangeNotice(
      c,
      updatedIds.map((sessionId) => ({
        session_id: sessionId,
        change_type: 'assign_teacher' as const,
        batch_id: batchId,
        original_teacher_id: previousTeacher.get(sessionId) ?? null,
        substitute_teacher_id: body.teacherId,
      })),
    );

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'session',
        resourceName: null,
        action: 'batch_assign_teacher',
        details: {
          requested: uniqueSessionIds.length,
          updated: updatedIds.length,
          skippedConflicts,
          skippedNotEligible,
          teacherId: body.teacherId,
        },
      },
      waitUntilFrom(c),
    );
  }

  return c.json(
    {
      updated: updatedIds.length,
      skippedConflicts,
      skippedNotEligible,
      conflicts,
      dryRun,
    },
    200,
  );
});

// ============================================================
// PATCH /api/sessions/batch-substitute —— 批次代課（#1110）
// ============================================================
//
// 跟 batch-assign-teacher 不同：那支是「換人不留紀錄」（#1100 §2，語意不動），
// 這支是代課 —— 原老師留在 `schedule_changes`（逐堂一筆 substitute），課表才寫得出「代課・原 X」。
//
// 改 teacher_id 與寫流水同一筆交易（#2232，走池、id 不進 URL）；原本是非交易＋流水失敗就補償改回原老師。
const BatchSubstituteBodySchema = BatchSessionTargetSchema.extend({
  substituteTeacherId: DbUuidSchema,
  reason: z.string().max(500).optional(),
}).openapi('SessionBatchSubstituteBody');

const batchSubstituteRoute = createRoute({
  method: 'patch',
  path: '/batch-substitute',
  tags: ['Sessions'],
  summary: '批次代課（逐堂留代課紀錄；dryRun 預設 true）',
  request: {
    body: { content: { 'application/json': { schema: BatchSubstituteBodySchema } } },
  },
  responses: {
    200: {
      description: '成功（不符資格或衝突的堂列在 conflicts）',
      content: { 'application/json': { schema: BatchSessionActionResultSchema } },
    },
    400: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    403: {
      description: '有課堂不在呼叫者的分校範圍（整批拒絕）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    409: {
      description: '代課老師不是本機構在職的老師',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: { description: '寫入失敗', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(batchSubstituteRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const body = c.req.valid('json');
  const uniqueSessionIds = [...new Set(body.sessionIds)];
  // 同 batch-cancel／batch-update-time：不帶 dryRun 就只預覽
  const dryRun = body.dryRun ?? true;
  const substituteId = body.substituteTeacherId;

  const { data: sessionRows, error: sessionRowsError } = await inChunks(uniqueSessionIds, (part) =>
    supabase
      .from('sessions')
      .select('id, class_id, session_date, start_time, end_time, status, teacher_id')
      .eq('org_id', orgId)
      .in('id', part),
  );
  if (sessionRowsError) {
    return c.json({ error: sessionRowsError.message, code: 'DB_ERROR' }, 500);
  }
  const targets = (sessionRows ?? []) as Array<{
    id: string;
    class_id: string;
    session_date: string;
    start_time: string;
    end_time: string;
    status: string;
    teacher_id: string | null;
  }>;

  const classIds = [...new Set(targets.map((t) => t.class_id))];
  const [classResult, teacherResult, subjectResult, campusResult] = await Promise.all([
    classIds.length > 0
      ? supabase
          .from('classes')
          .select('id, campus_id, courses ( subject_id )')
          .eq('org_id', orgId)
          .in('id', classIds)
      : Promise.resolve({ data: [], error: null }),
    supabase
      .from('staff')
      .select('id, user_id, status')
      .eq('org_id', orgId)
      .eq('id', substituteId)
      .maybeSingle(),
    supabase.from('staff_subjects').select('subject_id').eq('staff_id', substituteId),
    supabase.from('staff_campuses').select('campus_id').eq('staff_id', substituteId),
  ]);
  const queryError =
    classResult.error ?? teacherResult.error ?? subjectResult.error ?? campusResult.error;
  if (queryError) {
    return c.json({ error: queryError.message, code: 'DB_ERROR' }, 500);
  }

  const campusByClass = new Map<string, string>();
  const subjectByClass = new Map<string, string>();
  for (const row of (classResult.data ?? []) as Array<Record<string, unknown>>) {
    campusByClass.set(row['id'] as string, row['campus_id'] as string);
    const subjectId = normalizeRelationRow(row['courses'])?.['subject_id'] as string | undefined;
    if (subjectId) subjectByClass.set(row['id'] as string, subjectId);
  }
  if (batchOutOfCampusScope(getCampusScope(c), classIds, campusByClass)) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  // 代課老師只有一位：不是本 org 在職的老師就整批不成立
  const teacherRow = teacherResult.data as { user_id?: string; status?: string } | null;
  const { data: teacherRole } = teacherRow?.user_id
    ? await supabase
        .from('user_roles')
        .select('role')
        .eq('user_id', teacherRow.user_id)
        .eq('role', 'teacher')
        .maybeSingle()
    : { data: null };
  if (
    !teacherRow ||
    teacherRow.status !== 'active' ||
    (teacherRole as { role?: string } | null)?.role !== 'teacher'
  ) {
    return c.json({ error: '代課老師不符合資格', code: 'TEACHER_NOT_ELIGIBLE' }, 409);
  }
  const teacherSubjects = new Set(
    ((subjectResult.data ?? []) as Array<{ subject_id: string }>).map((r) => r.subject_id),
  );
  const teacherCampuses = new Set(
    ((campusResult.data ?? []) as Array<{ campus_id: string }>).map((r) => r.campus_id),
  );

  const dates = targets.map((t) => t.session_date).sort();
  const { data: busyRows, error: busyError } =
    dates.length > 0
      ? await supabase
          .from('sessions')
          .select('id, session_date, start_time, end_time')
          .eq('org_id', orgId)
          .eq('teacher_id', substituteId)
          .in('status', OCCUPYING_SESSION_STATUSES)
          .gte('session_date', dates[0])
          .lte('session_date', dates[dates.length - 1])
      : { data: [], error: null };
  if (busyError) {
    return c.json({ error: busyError.message, code: 'DB_ERROR' }, 500);
  }
  const busySlots = ((busyRows ?? []) as Array<Record<string, unknown>>).map((row) => ({
    sessionId: row['id'] as string,
    sessionDate: row['session_date'] as string,
    startTime: normalizeTime(row['start_time'] as string),
    endTime: normalizeTime(row['end_time'] as string),
  }));

  const conflicts: BatchSessionConflictItem[] = [];
  const processable: typeof targets = [];
  const sorted = [...targets].sort(
    (a, b) =>
      a.session_date.localeCompare(b.session_date) ||
      normalizeTime(a.start_time).localeCompare(normalizeTime(b.start_time)),
  );
  for (const session of sorted) {
    const reject = (
      reason: BatchSessionConflictReason,
      detail: string,
      conflictingSessionId?: string,
    ) =>
      conflicts.push({
        sessionId: session.id,
        sessionDate: session.session_date,
        reason,
        detail,
        ...(conflictingSessionId ? { conflictingSessionId } : {}),
      });
    if (session.status !== 'scheduled') {
      reject('status_not_editable', '僅可代課狀態為「scheduled」的課堂');
      continue;
    }
    if (!session.teacher_id) {
      reject('unassigned', '尚未指派老師，請用「指派老師」');
      continue;
    }
    if (session.teacher_id === substituteId) {
      reject('same_teacher', '代課老師與原老師相同');
      continue;
    }
    const subjectId = subjectByClass.get(session.class_id);
    const campusId = campusByClass.get(session.class_id);
    if (
      !subjectId ||
      !teacherSubjects.has(subjectId) ||
      !campusId ||
      !teacherCampuses.has(campusId)
    ) {
      reject('teacher_not_eligible', '代課老師不符合課程科目或分校資格');
      continue;
    }
    const start = normalizeTime(session.start_time);
    const end = normalizeTime(session.end_time);
    const clash = busySlots.find(
      (slot) =>
        slot.sessionId !== session.id &&
        slot.sessionDate === session.session_date &&
        isTimeOverlap(start, end, slot.startTime, slot.endTime),
    );
    if (clash) {
      reject('teacher_conflict', '老師於此時段已有其他課堂', clash.sessionId);
      continue;
    }
    processable.push(session);
    busySlots.push({
      sessionId: session.id,
      sessionDate: session.session_date,
      startTime: start,
      endTime: end,
    });
  }

  const processableIds = processable.map((s) => s.id);
  const skipped = uniqueSessionIds.length - processableIds.length;

  if (!dryRun && processableIds.length > 0) {
    const originalTeacherIds = [...new Set(processable.map((s) => s.teacher_id as string))];
    const [{ data: nameRows }, actorName] = await Promise.all([
      supabase
        .from('staff')
        .select('id, display_name')
        .eq('org_id', orgId)
        .in('id', originalTeacherIds),
      loadDisplayName(supabase, orgId, userId),
    ]);
    const nameById = new Map(
      ((nameRows ?? []) as Array<{ id: string; display_name: string | null }>).map((r) => [
        r.id,
        r.display_name,
      ]),
    );

    // 改老師＋逐堂寫流水（同一次呼叫共用一顆 batch_id，#1195），同一筆交易（#2232）
    const batchId = crypto.randomUUID();
    const changeRows = processable.map((s) => ({
      org_id: orgId,
      session_id: s.id,
      change_type: 'substitute' as const,
      original_teacher_id: s.teacher_id,
      original_teacher_name: nameById.get(s.teacher_id as string) ?? null,
      substitute_teacher_id: substituteId,
      reason: body.reason ?? null,
      created_by_name: actorName,
      operation_source: 'batch' as const,
      batch_id: batchId,
    }));
    const { failed } = await runSessionBatchWrite(
      c,
      orgId,
      {
        updates: [
          { ids: processableIds, set: { teacher_id: substituteId, assignment_status: 'assigned' } },
        ],
        changes: changeRows,
      },
      'batch-substitute',
    );
    if (failed) return failed as never; // 409／500，見 runSessionBatchWrite

    // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
    await queueScheduleChangeNotice(c, changeRows);

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'session',
        resourceName: null,
        action: 'batch_substitute_teacher',
        details: {
          requested: uniqueSessionIds.length,
          updated: processableIds.length,
          skipped,
          substituteTeacherId: substituteId,
        },
      },
      waitUntilFrom(c),
    );
  }

  return c.json(
    {
      updated: processableIds.length,
      skipped,
      processableIds,
      conflicts,
      dryRun,
    },
    200,
  );
});

const batchUpdateTimeRoute = createRoute({
  method: 'patch',
  path: '/batch-update-time',
  tags: ['Sessions'],
  summary: '批次修改課堂時間（sessionIds）',
  request: {
    body: {
      content: {
        'application/json': {
          schema: BatchUpdateTimeBodySchema,
        },
      },
    },
  },
  responses: {
    403: {
      description: '課堂不在呼叫者的分校範圍（批次：任一堂就整批拒絕）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    200: {
      description: '成功',
      content: {
        'application/json': {
          schema: BatchSessionActionResultSchema,
        },
      },
    },
    400: {
      description: '參數或資料錯誤',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    409: {
      description: '同班同時段撞堂（整批已回滾，#2232）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: {
      description: '寫入失敗（整批已回滾）／資料庫連線不可用',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

app.openapi(batchUpdateTimeRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const body = c.req.valid('json');
  const uniqueSessionIds = [...new Set(body.sessionIds)];
  const dryRun = body.dryRun ?? true;
  const newStartTime = normalizeTime(body.startTime);
  const newEndTime = normalizeTime(body.endTime);

  if (toMinutes(newStartTime) >= toMinutes(newEndTime)) {
    return c.json({ error: '開始時間需早於結束時間', code: 'INVALID_TIME_RANGE' }, 400);
  }

  const { data: sessionRows, error: sessionRowsError } = await inChunks(uniqueSessionIds, (part) =>
    supabase
      .from('sessions')
      .select(
        'id, class_id, session_date, start_time, end_time, status, teacher_id, classes!inner(campus_id)',
      )
      .eq('org_id', orgId)
      .in('id', part),
  );

  if (sessionRowsError) {
    return c.json({ error: sessionRowsError.message, code: 'DB_ERROR' }, 500);
  }

  const targetSessions = (sessionRows ?? []) as Array<{
    id: string;
    class_id: string;
    session_date: string;
    start_time: string;
    end_time: string;
    status: 'scheduled' | 'completed' | 'cancelled';
    teacher_id: string | null;
  }>;
  if (
    batchOutOfCampusScope(
      getCampusScope(c),
      targetSessions.map((session) => session.id),
      new Map(
        ((sessionRows ?? []) as Array<Record<string, unknown>>).map((row) => [
          row['id'] as string,
          sessionCampusId(row),
        ]),
      ),
    )
  ) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  if (targetSessions.length === 0) {
    return c.json(
      {
        updated: 0,
        skipped: uniqueSessionIds.length,
        processableIds: [],
        conflicts: [],
        dryRun,
      },
      200,
    );
  }

  const targetDates = [...new Set(targetSessions.map((session) => session.session_date))];
  const targetClassIds = [...new Set(targetSessions.map((session) => session.class_id))];
  const targetTeacherIds = [
    ...new Set(
      targetSessions
        .map((session) => session.teacher_id)
        .filter((teacherId): teacherId is string => !!teacherId),
    ),
  ];

  const { data: classDateRows, error: classDateError } = await supabase
    .from('sessions')
    .select('id, class_id, session_date, start_time, end_time')
    .eq('org_id', orgId)
    .in('status', OCCUPYING_SESSION_STATUSES)
    .in('class_id', targetClassIds)
    .in('session_date', targetDates);

  if (classDateError) {
    return c.json({ error: classDateError.message, code: 'DB_ERROR' }, 500);
  }

  const teacherDateResult =
    targetTeacherIds.length === 0
      ? { data: [], error: null }
      : await supabase
          .from('sessions')
          .select('id, session_date, start_time, end_time, teacher_id')
          .eq('org_id', orgId)
          .in('status', OCCUPYING_SESSION_STATUSES)
          .in('teacher_id', targetTeacherIds)
          .in('session_date', targetDates);

  if (teacherDateResult.error) {
    return c.json({ error: teacherDateResult.error.message, code: 'DB_ERROR' }, 500);
  }

  const classPeers = (classDateRows ?? []) as Array<{
    id: string;
    class_id: string;
    session_date: string;
    start_time: string;
    end_time: string;
  }>;
  const teacherPeers = (teacherDateResult.data ?? []) as Array<{
    id: string;
    session_date: string;
    start_time: string;
    end_time: string;
    teacher_id: string | null;
  }>;

  const attendance = await loadSessionAttendance(
    supabase,
    orgId,
    targetSessions.map((target) => target.id),
  );
  if (attendance.error) {
    return c.json({ error: attendance.error.message, code: 'DB_ERROR' }, 500);
  }

  const batchPlan = planBatchUpdateTime({
    newStartTime,
    newEndTime,
    targetSessions: targetSessions.map((target) => ({
      id: target.id,
      classId: target.class_id,
      teacherId: target.teacher_id,
      sessionDate: target.session_date,
      status: target.status,
      held: isSessionHeld({ ...toSlot(target), status: target.status }, attendance.of(target.id)),
    })),
    existingClassPeers: classPeers.map((peer) => ({
      id: peer.id,
      classId: peer.class_id,
      sessionDate: peer.session_date,
      startTime: peer.start_time,
      endTime: peer.end_time,
    })),
    existingTeacherPeers: teacherPeers.map((peer) => ({
      id: peer.id,
      teacherId: peer.teacher_id,
      sessionDate: peer.session_date,
      startTime: peer.start_time,
      endTime: peer.end_time,
    })),
  });
  const conflicts: BatchSessionConflictItem[] = batchPlan.conflicts;
  const processableIds = batchPlan.processableIds;

  const missingCount = uniqueSessionIds.length - targetSessions.length;
  const updated = processableIds.length;
  const skipped = conflicts.length + missingCount;

  if (!dryRun && updated > 0) {
    const actorName = await loadDisplayName(supabase, orgId, userId);

    const changes = buildBatchSessionChangeInserts({
      orgId,
      batchId: crypto.randomUUID(),
      createdByName: actorName,
      changeType: 'time_change',
      sessionStates: targetSessions
        .filter((session) => processableIds.includes(session.id))
        .map((session) => ({
          sessionId: session.id,
          assignmentStatus: session.teacher_id ? 'assigned' : 'unassigned',
          status: session.status,
          classId: session.class_id,
          sessionDate: session.session_date,
          startTime: session.start_time,
          endTime: session.end_time,
          teacherId: session.teacher_id,
          teacherName: null,
        })),
      newStartTime,
      newEndTime,
    });

    // 改時間＋流水同一筆交易（#2232）
    const { failed } = await runSessionBatchWrite(
      c,
      orgId,
      {
        updates: [{ ids: processableIds, set: { start_time: newStartTime, end_time: newEndTime } }],
        changes,
        moved: {
          recordedBy: userId,
          before: targetSessions.filter((t) => processableIds.includes(t.id)).map(toSlot),
        },
      },
      'batch-update-time',
    );
    if (failed) return failed as never; // 409／500，見 runSessionBatchWrite

    await backfillMovedSessions(
      supabase,
      orgId,
      targetSessions
        .filter((t) => processableIds.includes(t.id))
        .map((t) => ({ id: t.id, newDate: t.session_date })),
    );

    // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
    await queueScheduleChangeNotice(c, changes);
  }

  if (!dryRun) {
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'session',
        resourceName: null,
        action: 'batch_update_session_time',
        details: {
          requested: uniqueSessionIds.length,
          updated,
          skipped,
          startTime: newStartTime,
          endTime: newEndTime,
        },
      },
      waitUntilFrom(c),
    );
  }

  return c.json(
    {
      updated,
      skipped,
      processableIds,
      conflicts,
      dryRun,
    },
    200,
  );
});

// ============================================================
// PATCH /api/sessions/batch-reschedule —— 批次改到別天（#1111）
// ============================================================
//
// batch-update-time 只改時段、日期不動（語意不動）；這支改日期（可順便改時段），
// 逐堂寫 reschedule 流水。設計與裁示見 #1111：
// - `dayOffset`（±1–28 天）或 `targetWeekday`（1=週一…7=週日，**同一週週一到週日**）二擇一
// - dryRun 預設 true，回 `planned`（每堂落點）給前端預覽
// - 照新落點分組 update（一組一次請求）—— 逐堂打最多 1000 次會撞 Workers subrequest 上限
// - 非交易：update 中途失敗或流水失敗，已搬的照原落點分組搬回去
const BatchRescheduleBodySchema = BatchSessionTargetSchema.extend({
  dayOffset: z.number().int().min(-28).max(28).optional(),
  targetWeekday: z.number().int().min(1).max(7).optional(),
  startTime: TimeSchema.optional(),
  endTime: TimeSchema.optional(),
  reason: z.string().max(500).optional(),
  meals: SessionMealChoiceSchema.optional(),
}).openapi('SessionBatchRescheduleBody');

const BatchRescheduleResultSchema = BatchSessionActionResultSchema.extend({
  planned: z.array(
    z.object({
      sessionId: DbUuidSchema,
      newSessionDate: DateSchema,
      newStartTime: TimeSchema,
      newEndTime: TimeSchema,
    }),
  ),
  /** 其中幾堂已點名、改到別天會清掉（#3238） */
  attendanceClearedCount: z.number(),
}).openapi('SessionBatchRescheduleResult');

const batchRescheduleRoute = createRoute({
  method: 'patch',
  path: '/batch-reschedule',
  tags: ['Sessions'],
  summary: '批次改到別天（逐堂留調課紀錄；dryRun 預設 true）',
  request: {
    body: { content: { 'application/json': { schema: BatchRescheduleBodySchema } } },
  },
  responses: {
    200: {
      description: '成功（不符或衝突的堂列在 conflicts）',
      content: { 'application/json': { schema: BatchRescheduleResultSchema } },
    },
    400: {
      description: '參數或資料錯誤',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    403: {
      description: '有課堂不在呼叫者的分校範圍（整批拒絕）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    409: {
      description: '寫入時撞到同班同時段（已全部搬回）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: { description: '寫入失敗', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

/** 依 dayOffset 或同一週（週一到週日）的 targetWeekday 算新日期 */
export function resolveRescheduleDate(
  sessionDate: string,
  target: { readonly dayOffset?: number; readonly targetWeekday?: number },
): string {
  const offset =
    target.dayOffset ?? (target.targetWeekday as number) - toWeekdayFromString(sessionDate);
  const date = new Date(`${sessionDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

app.openapi(batchRescheduleRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const body = c.req.valid('json');
  const uniqueSessionIds = [...new Set(body.sessionIds)];
  const dryRun = body.dryRun ?? true;

  if (
    (body.dayOffset === undefined) === (body.targetWeekday === undefined) ||
    body.dayOffset === 0
  ) {
    return c.json(
      { error: 'dayOffset（非 0）與 targetWeekday 要剛好帶一個', code: 'INVALID_TARGET' },
      400,
    );
  }
  if ((body.startTime === undefined) !== (body.endTime === undefined)) {
    return c.json({ error: '開始與結束時間要一起帶', code: 'INVALID_TIME_RANGE' }, 400);
  }
  if (
    body.startTime !== undefined &&
    toMinutes(normalizeTime(body.startTime)) >= toMinutes(normalizeTime(body.endTime as string))
  ) {
    return c.json({ error: '開始時間需早於結束時間', code: 'INVALID_TIME_RANGE' }, 400);
  }

  const { data: sessionRows, error: sessionRowsError } = await inChunks(uniqueSessionIds, (part) =>
    supabase
      .from('sessions')
      .select(
        'id, class_id, session_date, start_time, end_time, status, teacher_id, classes!inner(campus_id)',
      )
      .eq('org_id', orgId)
      .in('id', part),
  );
  if (sessionRowsError) {
    return c.json({ error: sessionRowsError.message, code: 'DB_ERROR' }, 500);
  }
  const targets = (sessionRows ?? []) as Array<{
    id: string;
    class_id: string;
    session_date: string;
    start_time: string;
    end_time: string;
    status: 'scheduled' | 'completed' | 'cancelled';
    teacher_id: string | null;
  }>;
  if (
    batchOutOfCampusScope(
      getCampusScope(c),
      targets.map((t) => t.id),
      new Map(
        ((sessionRows ?? []) as Array<Record<string, unknown>>).map((row) => [
          row['id'] as string,
          sessionCampusId(row),
        ]),
      ),
    )
  ) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  // 每堂的落點
  const landing = new Map(
    targets.map((t) => [
      t.id,
      {
        date: resolveRescheduleDate(t.session_date, body),
        start: normalizeTime(body.startTime ?? t.start_time),
        end: normalizeTime(body.endTime ?? t.end_time),
      },
    ]),
  );

  const noChange = targets.filter((t) => {
    const l = landing.get(t.id)!;
    return (
      t.status !== 'cancelled' &&
      l.date === t.session_date &&
      l.start === normalizeTime(t.start_time) &&
      l.end === normalizeTime(t.end_time)
    );
  });
  const movable = targets.filter((t) => !noChange.includes(t));

  const newDates = [...new Set([...landing.values()].map((l) => l.date))];
  const classIds = [...new Set(targets.map((t) => t.class_id))];
  const teacherIds = [
    ...new Set(targets.map((t) => t.teacher_id).filter((id): id is string => !!id)),
  ];
  // 只有**真的要搬走的**不擋位。`no_change`（落點就是原位、留在原地）照樣擋 —— 原本整批 target 都
  // 排除，別的堂會被允許搬到它頭上，實寫時撞唯一鍵（二讀時一併抓到的，#1111）
  const movingIds = new Set(movable.map((t) => t.id));
  const [classPeerResult, teacherPeerResult] = await Promise.all([
    newDates.length > 0
      ? supabase
          .from('sessions')
          .select('id, class_id, session_date, start_time, end_time')
          .eq('org_id', orgId)
          .in('status', OCCUPYING_SESSION_STATUSES)
          .in('class_id', classIds)
          .in('session_date', newDates)
      : Promise.resolve({ data: [], error: null }),
    newDates.length > 0 && teacherIds.length > 0
      ? supabase
          .from('sessions')
          .select('id, session_date, start_time, end_time, teacher_id')
          .eq('org_id', orgId)
          .in('status', OCCUPYING_SESSION_STATUSES)
          .in('teacher_id', teacherIds)
          .in('session_date', newDates)
      : Promise.resolve({ data: [], error: null }),
  ]);
  const peerError = classPeerResult.error ?? teacherPeerResult.error;
  if (peerError) {
    return c.json({ error: peerError.message, code: 'DB_ERROR' }, 500);
  }
  // 同一批要搬走的堂不擋位（它們的新位置由 planner 的 plannedSlots 比）。
  // ponytail: 被 planner 判衝突、留在原地的堂不會回頭擋後面的堂 —— 由唯一鍵兜底（下面 23505 → 409、全部搬回）
  const classPeers = ((classPeerResult.data ?? []) as Array<Record<string, unknown>>).filter(
    (row) => !movingIds.has(row['id'] as string),
  );
  const teacherPeers = ((teacherPeerResult.data ?? []) as Array<Record<string, unknown>>).filter(
    (row) => !movingIds.has(row['id'] as string),
  );

  const attendance = await loadSessionAttendance(
    supabase,
    orgId,
    movable.map((t) => t.id),
  );
  if (attendance.error) {
    return c.json({ error: attendance.error.message, code: 'DB_ERROR' }, 500);
  }

  const plan = planBatchUpdateTime({
    targetSessions: movable.map((t) => {
      const l = landing.get(t.id)!;
      return {
        id: t.id,
        classId: t.class_id,
        teacherId: t.teacher_id,
        sessionDate: t.session_date,
        status: t.status,
        held: isSessionHeld({ ...toSlot(t), status: t.status }, attendance.of(t.id)),
        newSessionDate: l.date,
        newStartTime: l.start,
        newEndTime: l.end,
      };
    }),
    existingClassPeers: classPeers.map((row) => ({
      id: row['id'] as string,
      classId: row['class_id'] as string,
      sessionDate: row['session_date'] as string,
      startTime: row['start_time'] as string,
      endTime: row['end_time'] as string,
    })),
    existingTeacherPeers: teacherPeers.map((row) => ({
      id: row['id'] as string,
      teacherId: row['teacher_id'] as string | null,
      sessionDate: row['session_date'] as string,
      startTime: row['start_time'] as string,
      endTime: row['end_time'] as string,
    })),
  });

  const conflicts: BatchSessionConflictItem[] = [
    ...noChange.map((t) => ({
      sessionId: t.id,
      sessionDate: t.session_date,
      reason: 'no_change' as const,
      detail: '新日期與時段跟原本相同',
    })),
    ...plan.conflicts,
  ];
  const processableIds = plan.processableIds;
  const processable = targets.filter((t) => processableIds.includes(t.id));
  const planned = processable.map((t) => {
    const l = landing.get(t.id)!;
    return {
      sessionId: t.id,
      newSessionDate: l.date,
      newStartTime: toHHmm(l.start) ?? l.start,
      newEndTime: toHHmm(l.end) ?? l.end,
    };
  });
  // 改到別天、會清掉出勤的（同一天換時間的不算）
  const changingDayIds = processable
    .filter((t) => landing.get(t.id)!.date !== t.session_date)
    .map((t) => t.id);
  const attendanceClearedCount = changingDayIds.filter((sessionId) =>
    isAttendanceTaken(attendance.of(sessionId)),
  ).length;
  const skipped = uniqueSessionIds.length - processableIds.length;

  const groupBy = (key: (t: (typeof processable)[number]) => string) => {
    const groups = new Map<string, string[]>();
    for (const t of processable) {
      const k = key(t);
      groups.set(k, [...(groups.get(k) ?? []), t.id]);
    }
    return groups;
  };
  const slotKey = (date: string, start: string, end: string) =>
    `${date}|${normalizeTime(start)}|${normalizeTime(end)}`;

  // 分組搬，同一筆交易裡依序執行（#2232；原本逐組 REST、失敗就逐組搬回）。
  //
  // **順序是設計的一部分**（二讀抓到的）：sessions 有 UNIQUE (class_id, session_date, start_time)，
  // 而 UPDATE 是逐組發的、每一句當下就檢查唯一鍵。整期往後挪一天時，若先搬 A（10/21→10/22）而 B 還在
  // 10/22，就撞唯一鍵 → 整批回滾 409 —— dryRun 說可以、實寫偶發失敗，取決於 processable 剛好是什麼順序。
  // 所以照落點排：**往後挪由晚到早、往前挪由早到晚**，鏈上的下一個位置一定先空出來。
  // 互擋的鏈只會出現在 dayOffset（全批同方向）；targetWeekday 的落點在同一週內，
  // 同班同時段兩堂落到同一天會被 planner 判 class_conflict，鏈接不起來 —— 照早到晚即可。
  // ponytail: 兩堂互換位置（A→B 的位置、B→A 的位置）這種環排不出順序，會撞唯一鍵 409、整批回滾
  const groups = [
    ...groupBy((t) => {
      const l = landing.get(t.id)!;
      return slotKey(l.date, l.start, l.end);
    }),
  ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if ((body.dayOffset ?? 0) > 0) groups.reverse();
  const updates = groups.map(([key, ids]) => {
    const [session_date, start_time, end_time] = key.split('|');
    return { ids, set: { session_date, start_time, end_time } };
  });
  const days: SessionDayChange[] = processable.map((t) => ({
    sessionId: t.id,
    from: daySlot(t),
    to: landing.get(t.id)!,
  }));
  let meals: SessionMealPlan | undefined;
  if (dryRun) {
    const preview = await runMealPreview(c, updates, days);
    if (preview.failed) return preview.failed as never;
    meals = preview.value;
  }

  if (!dryRun && processable.length > 0) {
    // 逐堂寫流水（同一次呼叫共用一顆 batch_id，#1195），跟搬移同一筆交易
    const batchId = crypto.randomUUID();
    const actorName = await loadDisplayName(supabase, orgId, userId);
    const changeRows = processable.map((t) => {
      const l = landing.get(t.id)!;
      return {
        org_id: orgId,
        session_id: t.id,
        change_type: 'reschedule' as const,
        original_session_date: t.session_date,
        original_start_time: t.start_time,
        original_end_time: t.end_time,
        new_session_date: l.date,
        new_start_time: l.start,
        new_end_time: l.end,
        reason: body.reason ?? null,
        created_by_name: actorName,
        operation_source: 'batch' as const,
        batch_id: batchId,
      };
    });
    const written = await runSessionBatchWrite(
      c,
      orgId,
      {
        updates,
        changes: changeRows,
        moved: { recordedBy: userId, before: processable.map(toSlot) },
        meals: mealWrite(batchId, body.meals, days),
      },
      'batch-reschedule',
      'RESCHEDULE_UPDATE_FAILED',
    );
    if (written.failed) return written.failed as never; // 409／500，見 runSessionBatchWrite

    await backfillMovedSessions(
      supabase,
      orgId,
      processable.map((t) => ({ id: t.id, newDate: landing.get(t.id)!.date })),
    );

    // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
    await queueScheduleChangeNotice(c, changeRows);

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'session',
        resourceName: null,
        action: 'batch_reschedule_sessions',
        details: {
          requested: uniqueSessionIds.length,
          updated: processable.length,
          skipped,
          dayOffset: body.dayOffset ?? null,
          targetWeekday: body.targetWeekday ?? null,
          // 改到別天清掉的原點名紀錄（#3238）
          clearedAttendance: clearedAttendanceDetails(changingDayIds, attendance.of),
          ...mealAudit(batchId, written.value, body.meals),
        },
      },
      waitUntilFrom(c),
    );
  }

  return c.json(
    {
      updated: processable.length,
      skipped,
      processableIds,
      conflicts,
      planned,
      attendanceClearedCount,
      dryRun,
      meals,
    },
    200,
  );
});

const batchCancelRoute = createRoute({
  method: 'patch',
  path: '/batch-cancel',
  tags: ['Sessions'],
  summary: '批次停課（sessionIds）',
  request: {
    body: {
      content: {
        'application/json': {
          schema: BatchCancelBodySchema,
        },
      },
    },
  },
  responses: {
    403: {
      description: '課堂不在呼叫者的分校範圍（批次：任一堂就整批拒絕）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    200: {
      description: '成功',
      content: {
        'application/json': {
          schema: BatchSessionActionResultSchema,
        },
      },
    },
    400: {
      description: '參數或資料錯誤',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    409: {
      description: '同班同時段撞堂（整批已回滾，#2232）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: {
      description: '寫入失敗（整批已回滾）／資料庫連線不可用',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

app.openapi(batchCancelRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const body = c.req.valid('json');
  const uniqueSessionIds = [...new Set(body.sessionIds)];
  const dryRun = body.dryRun ?? true;

  const { data: sessionRows, error: sessionRowsError } = await inChunks(uniqueSessionIds, (part) =>
    supabase
      .from('sessions')
      .select(
        'id, class_id, session_date, start_time, end_time, status, teacher_id, classes!inner(campus_id)',
      )
      .eq('org_id', orgId)
      .in('id', part),
  );

  if (sessionRowsError) {
    return c.json({ error: sessionRowsError.message, code: 'DB_ERROR' }, 500);
  }

  const targetSessions = (sessionRows ?? []) as Array<{
    id: string;
    class_id: string;
    session_date: string;
    start_time: string;
    end_time: string;
    status: 'scheduled' | 'completed' | 'cancelled';
    teacher_id: string | null;
  }>;
  if (
    batchOutOfCampusScope(
      getCampusScope(c),
      targetSessions.map((session) => session.id),
      new Map(
        ((sessionRows ?? []) as Array<Record<string, unknown>>).map((row) => [
          row['id'] as string,
          sessionCampusId(row),
        ]),
      ),
    )
  ) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  if (targetSessions.length === 0) {
    return c.json(
      {
        updated: 0,
        skipped: uniqueSessionIds.length,
        processableIds: [],
        conflicts: [],
        dryRun,
      },
      200,
    );
  }

  const conflicts: BatchSessionConflictItem[] = [];
  const processableIds: string[] = [];

  for (const target of targetSessions) {
    if (target.status === 'cancelled') {
      conflicts.push({
        sessionId: target.id,
        sessionDate: target.session_date,
        reason: 'status_not_cancellable',
        detail: '僅可停課狀態為「scheduled」或「completed」的課堂',
      });
      continue;
    }
    processableIds.push(target.id);
  }

  const missingCount = uniqueSessionIds.length - targetSessions.length;
  const updated = processableIds.length;
  const skipped = conflicts.length + missingCount;

  const processable = targetSessions.filter((session) => processableIds.includes(session.id));
  const updates = [{ ids: processableIds, set: { status: 'cancelled' } }];
  const days: SessionDayChange[] = processable.map((session) => ({
    sessionId: session.id,
    from: daySlot(session),
    to: null,
  }));
  let meals: SessionMealPlan | undefined;
  if (dryRun) {
    const preview = await runMealPreview(c, updates, days);
    if (preview.failed) return preview.failed as never;
    meals = preview.value;
  }

  let mealDetails: Record<string, unknown> = {};
  if (!dryRun && updated > 0) {
    const batchId = crypto.randomUUID();
    const actorName = await loadDisplayName(supabase, orgId, userId);

    const changeRows = buildBatchSessionChangeInserts({
      orgId,
      batchId,
      createdByName: actorName,
      changeType: 'cancellation',
      sessionStates: processable.map((session) => ({
        sessionId: session.id,
        assignmentStatus: session.teacher_id ? 'assigned' : 'unassigned',
        status: session.status,
        classId: session.class_id,
        sessionDate: session.session_date,
        startTime: session.start_time,
        endTime: session.end_time,
        teacherId: session.teacher_id,
        teacherName: null,
      })),
      reason: body.reason ?? null,
    });
    // 停課＋流水＋餐同一筆交易（#2232、#3479）
    const written = await runSessionBatchWrite(
      c,
      orgId,
      { updates, changes: changeRows, meals: mealWrite(batchId, body.meals, days) },
      'batch-cancel',
    );
    if (written.failed) return written.failed as never; // 409／500，見 runSessionBatchWrite
    mealDetails = mealAudit(batchId, written.value, body.meals);

    // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
    await queueScheduleChangeNotice(c, changeRows);
  }

  if (!dryRun) {
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'session',
        resourceName: null,
        action: 'batch_cancel_session',
        details: {
          requested: uniqueSessionIds.length,
          updated,
          skipped,
          ...mealDetails,
        },
      },
      waitUntilFrom(c),
    );
  }

  return c.json(
    {
      updated,
      skipped,
      processableIds,
      conflicts,
      dryRun,
      meals,
    },
    200,
  );
});

const batchUncancelRoute = createRoute({
  method: 'patch',
  path: '/batch-uncancel',
  tags: ['Sessions'],
  summary: '批次恢復課堂（sessionIds）',
  request: {
    body: {
      content: {
        'application/json': {
          schema: BatchUncancelBodySchema,
        },
      },
    },
  },
  responses: {
    403: {
      description: '課堂不在呼叫者的分校範圍（批次：任一堂就整批拒絕）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    200: {
      description: '成功',
      content: {
        'application/json': {
          schema: BatchSessionActionResultSchema,
        },
      },
    },
    400: {
      description: '參數或資料錯誤',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    409: {
      description: '同班同時段撞堂（整批已回滾，#2232）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: {
      description: '寫入失敗（整批已回滾）／資料庫連線不可用',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

app.openapi(batchUncancelRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const body = c.req.valid('json');
  const uniqueSessionIds = [...new Set(body.sessionIds)];
  const dryRun = body.dryRun ?? true;

  const { data: sessionRows, error: sessionRowsError } = await inChunks(uniqueSessionIds, (part) =>
    supabase
      .from('sessions')
      .select(
        'id, class_id, session_date, start_time, end_time, status, teacher_id, makeup_for_session_id, classes!inner(campus_id)',
      )
      .eq('org_id', orgId)
      .in('id', part),
  );

  if (sessionRowsError) {
    return c.json({ error: sessionRowsError.message, code: 'DB_ERROR' }, 500);
  }

  const targetSessions = (sessionRows ?? []) as Array<{
    id: string;
    class_id: string;
    session_date: string;
    start_time: string;
    end_time: string;
    status: 'scheduled' | 'completed' | 'cancelled';
    teacher_id: string | null;
    makeup_for_session_id: string | null;
  }>;
  if (
    batchOutOfCampusScope(
      getCampusScope(c),
      targetSessions.map((session) => session.id),
      new Map(
        ((sessionRows ?? []) as Array<Record<string, unknown>>).map((row) => [
          row['id'] as string,
          sessionCampusId(row),
        ]),
      ),
    )
  ) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  if (targetSessions.length === 0) {
    return c.json(
      {
        updated: 0,
        skipped: uniqueSessionIds.length,
        processableIds: [],
        conflicts: [],
        dryRun,
      },
      200,
    );
  }

  const targetDates = [...new Set(targetSessions.map((session) => session.session_date))];
  const targetClassIds = [...new Set(targetSessions.map((session) => session.class_id))];
  const targetTeacherIds = [
    ...new Set(
      targetSessions
        .map((session) => session.teacher_id)
        .filter((teacherId): teacherId is string => !!teacherId),
    ),
  ];

  const { data: classDateRows, error: classDateError } = await supabase
    .from('sessions')
    .select('id, class_id, session_date, start_time, end_time')
    .eq('org_id', orgId)
    .in('status', OCCUPYING_SESSION_STATUSES)
    .in('class_id', targetClassIds)
    .in('session_date', targetDates);

  if (classDateError) {
    return c.json({ error: classDateError.message, code: 'DB_ERROR' }, 500);
  }

  const teacherDateResult =
    targetTeacherIds.length === 0
      ? { data: [], error: null }
      : await supabase
          .from('sessions')
          .select('id, session_date, start_time, end_time, teacher_id')
          .eq('org_id', orgId)
          .in('status', OCCUPYING_SESSION_STATUSES)
          .in('teacher_id', targetTeacherIds)
          .in('session_date', targetDates);

  if (teacherDateResult.error) {
    return c.json({ error: teacherDateResult.error.message, code: 'DB_ERROR' }, 500);
  }

  const classPeers = (classDateRows ?? []) as Array<{
    id: string;
    class_id: string;
    session_date: string;
    start_time: string;
    end_time: string;
  }>;
  const teacherPeers = (teacherDateResult.data ?? []) as Array<{
    id: string;
    session_date: string;
    start_time: string;
    end_time: string;
    teacher_id: string | null;
  }>;

  const { holders, error: holdersError } = await loadMakeupHolders(supabase, orgId, targetSessions);
  if (holdersError) {
    return c.json({ error: holdersError.message, code: 'DB_ERROR' }, 500);
  }

  const conflicts: BatchSessionConflictItem[] = [];
  const processableIds: string[] = [];
  const plannedReopenSlots: Array<{
    sessionId: string;
    classId: string;
    teacherId: string | null;
    sessionDate: string;
    startTime: string;
    endTime: string;
  }> = [];
  const sortedTargets = [...targetSessions].sort((a, b) => {
    const dateCompare = a.session_date.localeCompare(b.session_date);
    if (dateCompare !== 0) return dateCompare;
    return normalizeTime(a.start_time).localeCompare(normalizeTime(b.start_time));
  });

  for (const target of sortedTargets) {
    if (target.status !== 'cancelled') {
      conflicts.push({
        sessionId: target.id,
        sessionDate: target.session_date,
        reason: 'status_not_reopenable',
        detail: '僅可取消已停課（cancelled）的課堂',
      });
      continue;
    }

    const targetStart = normalizeTime(target.start_time);
    const targetEnd = normalizeTime(target.end_time);

    const classConflictWithExisting = classPeers.find(
      (peer) =>
        peer.id !== target.id &&
        peer.class_id === target.class_id &&
        peer.session_date === target.session_date &&
        isTimeOverlap(
          targetStart,
          targetEnd,
          normalizeTime(peer.start_time),
          normalizeTime(peer.end_time),
        ),
    );

    if (classConflictWithExisting) {
      conflicts.push({
        sessionId: target.id,
        sessionDate: target.session_date,
        reason: 'class_conflict',
        detail: '同班級於此時段已有課堂',
        conflictingSessionId: classConflictWithExisting.id,
      });
      continue;
    }

    const classConflictWithPlanned = plannedReopenSlots.find(
      (slot) =>
        slot.classId === target.class_id &&
        slot.sessionDate === target.session_date &&
        isTimeOverlap(targetStart, targetEnd, slot.startTime, slot.endTime),
    );

    if (classConflictWithPlanned) {
      conflicts.push({
        sessionId: target.id,
        sessionDate: target.session_date,
        reason: 'class_conflict',
        detail: '同班級於此時段已有課堂',
        conflictingSessionId: classConflictWithPlanned.sessionId,
      });
      continue;
    }

    if (target.teacher_id) {
      const teacherConflictWithExisting = teacherPeers.find(
        (peer) =>
          peer.id !== target.id &&
          peer.teacher_id === target.teacher_id &&
          peer.session_date === target.session_date &&
          isTimeOverlap(
            targetStart,
            targetEnd,
            normalizeTime(peer.start_time),
            normalizeTime(peer.end_time),
          ),
      );

      if (teacherConflictWithExisting) {
        conflicts.push({
          sessionId: target.id,
          sessionDate: target.session_date,
          reason: 'teacher_conflict',
          detail: '老師於此時段已有其他課堂',
          conflictingSessionId: teacherConflictWithExisting.id,
        });
        continue;
      }

      const teacherConflictWithPlanned = plannedReopenSlots.find(
        (slot) =>
          slot.sessionId !== target.id &&
          slot.teacherId === target.teacher_id &&
          slot.sessionDate === target.session_date &&
          isTimeOverlap(targetStart, targetEnd, slot.startTime, slot.endTime),
      );

      if (teacherConflictWithPlanned) {
        conflicts.push({
          sessionId: target.id,
          sessionDate: target.session_date,
          reason: 'teacher_conflict',
          detail: '老師於此時段已有其他課堂',
          conflictingSessionId: teacherConflictWithPlanned.sessionId,
        });
        continue;
      }
    }

    const makeupTarget = target.makeup_for_session_id;
    const holderId = makeupTarget && holders.get(makeupTarget);
    if (holderId) {
      conflicts.push({
        sessionId: target.id,
        sessionDate: target.session_date,
        reason: 'makeup_target_already_covered',
        detail: MAKEUP_COVERED_DETAIL,
        conflictingSessionId: holderId,
      });
      continue;
    }

    if (makeupTarget) holders.set(makeupTarget, target.id);
    processableIds.push(target.id);
    plannedReopenSlots.push({
      sessionId: target.id,
      classId: target.class_id,
      teacherId: target.teacher_id,
      sessionDate: target.session_date,
      startTime: targetStart,
      endTime: targetEnd,
    });
  }

  const missingCount = uniqueSessionIds.length - targetSessions.length;
  const updated = processableIds.length;
  const skipped = conflicts.length + missingCount;

  const days: SessionDayChange[] = targetSessions
    .filter((session) => processableIds.includes(session.id))
    .map((session) => ({ sessionId: session.id, from: null, to: daySlot(session) }));
  let meals: SessionMealPlan | undefined;
  if (dryRun) {
    const preview = await runMealPreview(
      c,
      [{ ids: processableIds, set: { status: 'scheduled' } }],
      days,
    );
    if (preview.failed) return preview.failed as never;
    meals = preview.value;
  }

  let mealDetails: Record<string, unknown> = {};
  let attendanceBackfillFailed: number | null | undefined;
  if (!dryRun && updated > 0) {
    // 驗證老師狀態：收集 processableIds 對應課堂中有 teacher_id 的老師
    const processableSessions = targetSessions.filter((s) => processableIds.includes(s.id));
    const teacherIdsToCheck = [
      ...new Set(processableSessions.map((s) => s.teacher_id).filter((id): id is string => !!id)),
    ];

    // 批次查詢老師 status 狀態（若無老師則跳過）
    const activeTeacherIds = new Set<string>();
    if (teacherIdsToCheck.length > 0) {
      const { data: staffRows, error: staffError } = await supabase
        .from('staff')
        .select('id, status')
        .in('id', teacherIdsToCheck);

      if (staffError) {
        return c.json({ error: staffError.message, code: 'DB_ERROR' }, 500);
      }

      for (const staff of staffRows ?? []) {
        if ((staff as { id: string; status: string }).status === 'active') {
          activeTeacherIds.add((staff as { id: string; status: string }).id);
        }
      }
    }

    // 分兩批：老師有效 vs 老師無效（已封存）
    const validTeacherSessionIds = processableSessions
      .filter((s) => !s.teacher_id || activeTeacherIds.has(s.teacher_id))
      .map((s) => s.id);
    const invalidTeacherSessionIds = processableSessions
      .filter((s) => s.teacher_id && !activeTeacherIds.has(s.teacher_id))
      .map((s) => s.id);

    const actorName = await loadDisplayName(supabase, orgId, userId);

    const batchId = crypto.randomUUID();
    const changeRows = buildBatchSessionChangeInserts({
      orgId,
      batchId,
      createdByName: actorName,
      changeType: 'uncancel',
      sessionStates: targetSessions
        .filter((session) => processableIds.includes(session.id))
        .map((session) => ({
          sessionId: session.id,
          assignmentStatus: session.teacher_id ? 'assigned' : 'unassigned',
          status: session.status,
          classId: session.class_id,
          sessionDate: session.session_date,
          startTime: session.start_time,
          endTime: session.end_time,
          teacherId: session.teacher_id,
          teacherName: null,
        })),
    });
    // 兩組恢復（老師有效的保留 teacher_id；老師已封存的清空、設 unassigned）＋流水＋餐，同一筆交易（#2232、#3479）
    const written = await runSessionBatchWrite(
      c,
      orgId,
      {
        updates: [
          { ids: validTeacherSessionIds, set: { status: 'scheduled' } },
          {
            ids: invalidTeacherSessionIds,
            set: { status: 'scheduled', assignment_status: 'unassigned', teacher_id: null },
          },
        ],
        changes: changeRows,
        uncancelledBy: { userId, userName: actorName },
        meals: mealWrite(batchId, body.meals, days),
      },
      'batch-uncancel',
    );
    if (written.failed) return written.failed as never; // 409／500，見 runSessionBatchWrite
    mealDetails = mealAudit(batchId, written.value, body.meals);

    // #2546：復課的堂若已點名過，回到 completed（不是 scheduled）
    const taken = await completeTakenSessions(supabase, orgId, processableIds);
    if (taken.error) {
      console.error('[sessions/batch-uncancel] 課堂狀態收斂失敗：', taken.error.message);
    }

    // #3229：停課期間刷過卡的在籍者補出勤
    attendanceBackfillFailed = await fillUncancelledAttendance(
      supabase,
      orgId,
      targetSessions.filter((session) => processableIds.includes(session.id)),
    );

    // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
    await queueScheduleChangeNotice(c, changeRows);
  }

  if (!dryRun) {
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'session',
        resourceName: null,
        action: 'batch_uncancel_session',
        details: {
          requested: uniqueSessionIds.length,
          updated,
          skipped,
          ...mealDetails,
        },
      },
      waitUntilFrom(c),
    );
  }

  return c.json(
    {
      updated,
      skipped,
      processableIds,
      conflicts,
      dryRun,
      attendanceBackfillFailed,
      meals,
    },
    200,
  );
});

function getCurrentTaipeiMonthRange(): { monthStart: string; monthEnd: string } {
  const today = getCurrentTaipeiDateString();
  const [yearStr, monthStr] = today.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const monthStart = `${yearStr}-${monthStr}-01`;
  // JavaScript Date: month 0-indexed, day 0 of next month = last day of current month
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthEnd = `${yearStr}-${monthStr}-${String(lastDay).padStart(2, '0')}`;
  return { monthStart, monthEnd };
}

// ---- 刪除一堂（排錯了，#3481）：通知家長課表更正、照堂數折算的當場少收（擁有者 12-30）；擋的請改用停課 ----

const DeleteBlockSchema = z.enum([
  'started',
  'taken',
  'attendance',
  'leave',
  'checkin',
  'trial',
  'makeup',
  'waiver',
  'notified',
  'class_end',
  'class_log',
  'undecided',
]);

const MoneySchema = z.object({ total: z.number().int(), netPaid: z.number().int() });

/**
 * 刪課（預覽與刪除）要課程管理＋財務管理兩個都要（擁有者 12-31，#3705）。在路由裡擋、不用 mount 的 except：
 * except 對 GET 放行（預覽擋不到），而且是取代不是疊加（會變成只要財務）。
 */
const canDeleteSessions = (permissions: readonly string[]) =>
  hasPermission(permissions, 'manage_courses') && hasPermission(permissions, 'manage_finance');
const DELETE_FORBIDDEN = {
  error: '刪除課堂要有課程管理與財務管理權限',
  code: 'DELETE_PERMISSION_REQUIRED',
} as const;

const SessionDeleteCheckSchema = z.object({
  sessionId: z.string(),
  classId: z.string(),
  className: z.string(),
  courseName: z.string().nullable(),
  sessionDate: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  cancelled: z.boolean(),
  /** 空的＝可以刪；有值＝每種擋的原因（畫面照這個寫為什麼不能刪） */
  blocks: z.array(DeleteBlockSchema),
  /** 停課的那堂，名單上還沒決定退不退的人數：有就擋（`undecided`） */
  undecided: z.number(),
  fix: z.object({
    /** 照堂數折算、要當場少收的人（系統算的，財務只能改多：suggested ～ left） */
    rows: z.array(
      z.object({
        enrollmentId: z.string(),
        studentId: z.string(),
        studentName: z.string(),
        invoiceId: z.string(),
        term: z.boolean(),
        /** 為什麼照堂數算（開帳當時的起訖）：中途加入、開帳時已排好上到哪天、其他；null＝開帳時上滿 */
        reason: z
          .discriminatedUnion('kind', [
            z.object({ kind: z.literal('joined') }),
            z.object({ kind: z.literal('leaving'), until: z.string() }),
            z.object({ kind: z.literal('other') }),
          ])
          .nullable(),
        before: z.number().int(),
        after: z.number().int(),
        suggested: z.number().int(),
        left: z.number().int(),
        expected: MoneySchema,
      }),
    ),
    /** 那天有訂餐、沒有別的課的孩子：逐人選取消或保留 */
    meals: z.array(
      z.object({
        studentId: z.string(),
        name: z.string(),
        invoiced: z.boolean(),
        /** 餐費單價 */
        price: z.number().int(),
        invoiceId: z.string().nullable(),
      }),
    ),
    /** 那期學費系統算不出少收的學生（手動開、或同一期不只一筆學費）：請自己看；不擋。名字在視窗連學生檔案 */
    manual: z.array(z.object({ studentId: z.string(), name: z.string(), invoiceId: z.string() })),
    /** 機構怎麼折算（「其他同學的學費不用改」〔為什麼？〕照這個寫） */
    basis: z.enum(['sessions', 'days']),
    /** 這班的計費（月繳、期繳、不是免收的報名）：全月繳、全期繳、混著 */
    billing: z.enum(['monthly', 'period', 'mixed']),
  }),
  /** 會通知家長與學生本人（課表更正）；已停課的不發 */
  notifies: z.boolean(),
});

const SessionDeleteBodySchema = z.object({
  rows: z
    .array(
      z.object({
        enrollmentId: DbUuidSchema,
        amount: z.number().int(),
        expected: MoneySchema,
      }),
    )
    .max(500),
  meals: z.array(z.object({ studentId: DbUuidSchema, cancel: z.boolean() })).max(500),
});

const sessionDeleteErrors = {
  403: {
    description: '沒有課程管理＋財務管理權限；或沒有這個分校的權限',
    content: { 'application/json': { schema: ErrorSchema } },
  },
  404: { description: '課堂不存在', content: { 'application/json': { schema: ErrorSchema } } },
  500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
};

app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/delete-check',
    tags: ['Sessions'],
    summary: '刪除一堂之前先看：能不能刪、為什麼不能、要少收的人、那天的餐、會不會通知',
    request: { params: SessionIdParamsSchema },
    responses: {
      200: {
        description: '檢查結果',
        content: { 'application/json': { schema: SessionDeleteCheckSchema } },
      },
      ...sessionDeleteErrors,
    },
  }),
  async (c) => {
    if (!canDeleteSessions(c.get('permissions') ?? [])) return c.json(DELETE_FORBIDDEN, 403);
    const { id } = c.req.valid('param');
    const orgId = c.get('orgId');
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀取失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const scope = await sessionWriteScope(c, id);
    if (scope === 'not-found') return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
    if (scope === 'out-of-scope')
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    const check = await checkSessionDelete(pool, {
      orgId,
      sessionId: id,
      scope: getCampusScope(c),
    });
    if (!check) return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
    return c.json(
      {
        ...check,
        blocks: [...check.blocks],
        fix: {
          ...check.fix,
          rows: [...check.fix.rows],
          meals: [...check.fix.meals],
          manual: [...check.fix.manual],
        },
      },
      200,
    );
  },
);

app.openapi(
  createRoute({
    method: 'delete',
    path: '/{id}',
    tags: ['Sessions'],
    summary:
      '刪除一堂（排錯了）：通知課表更正、照堂數折算的少收、餐取消或保留；之後產生課堂不再排這天',
    request: {
      params: SessionIdParamsSchema,
      body: { content: { 'application/json': { schema: SessionDeleteBodySchema } } },
    },
    responses: {
      200: {
        description: '刪掉了',
        content: { 'application/json': { schema: SuccessResponseSchema } },
      },
      400: {
        description: '少收的金額不對（最少系統算的、最多這班在這張還剩的學費）',
        content: {
          'application/json': { schema: ErrorSchema.extend({ min: z.number(), left: z.number() }) },
        },
      },
      409: {
        description:
          '這堂不能刪（點過名、有人請假、通知過家長…，請改用停課），或視窗開著時名單、帳單變了（請重新看一次）',
        content: {
          'application/json': {
            schema: ErrorSchema.extend({ blocks: z.array(DeleteBlockSchema).optional() }),
          },
        },
      },
      ...sessionDeleteErrors,
    },
  }),
  async (c) => {
    if (!canDeleteSessions(c.get('permissions') ?? [])) return c.json(DELETE_FORBIDDEN, 403);
    const { id } = c.req.valid('param');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '刪除失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const scope = await sessionWriteScope(c, id);
    if (scope === 'not-found') return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
    if (scope === 'out-of-scope')
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    const out = await deleteSession(pool, {
      orgId,
      sessionId: id,
      scope: getCampusScope(c),
      userId,
      userName: await loadDisplayName(c.get('supabase'), orgId, userId),
      today: getCurrentTaipeiDateString(),
      decision: c.req.valid('json'),
    });
    if (out.status === 'not-found') return c.json({ error: '課堂不存在', code: 'NOT_FOUND' }, 404);
    if (out.status === 'blocked')
      return c.json(
        { error: '這堂不能刪，請改用停課', code: 'DELETE_BLOCKED', blocks: [...out.blocks] },
        409,
      );
    if (out.status === 'rejected') {
      const p = out.problem;
      if (p.code === 'AMOUNT')
        return c.json(
          {
            error: `少收的金額要在 ${p.min} 到 ${p.left} 元之間（只能比系統算的多）`,
            code: 'FIX_AMOUNT',
            min: p.min,
            left: p.left,
          },
          400,
        );
      return c.json({ error: '名單或帳單剛被改過，請重新看一次', code: 'FIX_STALE' }, 409);
    }
    return c.json({ success: true }, 200);
  },
);

export default app;
