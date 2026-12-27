import { OCCUPYING_SESSION_STATUSES } from '../lib/session-occupancy';
import { periodMoves } from '../lib/period-moves';
import { completeTakenSessions } from '../lib/session-completion';
import { fillUncancelledAttendance } from '../lib/uncancel-attendance';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { loadDisplayName } from '../lib/display-name';
import { createMiddleware } from 'hono/factory';
import type { Pool } from 'pg';
import type { Context } from 'hono';
import type { AppEnv } from '../index';
import { formatAuditClassResourceName, logAudit, logAuditMany } from '../utils/audit';
import { GRADE_KEYS, classGradeLevels, ownClassGradeLevels } from '../lib/class-grade-levels';
import { DbUuidSchema } from '../lib/validation';
import { findInOrg, inOrg } from '../lib/org-scope';
import { checkTeacherEligibility } from '../lib/teacher-eligibility';
import {
  coveredThrough,
  isScheduleCurrentOrUpcoming,
  isScheduleEffectiveOn,
  scheduleOverlaps,
  scheduleRangeOf,
} from '../lib/schedule-effective';
import { buildSessionGenerationPlan } from '../domain/session-assignment/session-generation-planner';
import { deriveAssignmentStatus } from '../domain/session-assignment/session-assignment.rules';
import { campusFilterIds, getCampusScope } from '../lib/campus-scope';
import { classWriteScope, resourceCampusAllowed } from '../lib/campus-write-guard';
import { classDays } from '../lib/class-days';
import { deleteClasses, type ClassDeleteOutcome } from '../lib/class-delete';
import { splitSchedule, type ScheduleSplitOutcome } from '../lib/schedule-split';
import { getAuth } from '../lib/get-auth';
import { writeSessionBatch } from '../lib/session-batch-write';
import {
  backfillMovedSessions,
  isSessionHeld,
  loadSessionAttendance,
  toSlot,
} from '../lib/session-move-attendance';
import { getCurrentTaipeiDateString, taipeiTimeOf } from '../lib/taipei-date';
import { classEndingStatus, notifyClassEndingParents } from '../lib/class-ending';
import type {
  BatchAssignMode,
  BatchAssignPlanOutput,
  BatchAssignConflict,
} from '../domain/session-assignment/session-assignment.types';
import { waitUntilFrom } from '../lib/wait-until';
import { queueLeavesOnSessions } from '../lib/notify-leave';
import { classEndedError, isClassEnded } from '../lib/session-roster';
import { notifyClassEndOnly, queueScheduleChangeNotice } from '../lib/notify-schedule';
import {
  ELSEWHERE_NOTE,
  applyClassEnd,
  endClasses,
  previewClassEnd,
  withPackRemaining,
  type ClassEndDone,
  type ClassEndError,
  type ClassEndPreview,
} from '../lib/class-end';
import { withTx } from '../lib/pg-tx';
import { adminsForCampuses, notify } from '../lib/notify';
import { batchActivateClasses } from '../lib/class-batch-active';
import { hasPermission } from '../lib/permissions';
import { loadLatestExams, type LatestExam } from '../lib/class-latest-exam';
import { loadClassListStats, type ClassListStats } from '../lib/class-list-stats';
import { loadClassListViaSql, type ClassListResult } from '../lib/class-list-sql';
import {
  normalizeTime,
  toMinutes,
  isTimeOverlap,
  toWeekdayFromString,
} from '../domain/session-assignment/time-utils';

// ============================================================
// Schemas
// ============================================================

const DateOnlySchema = z.string().date();

const ScheduleSchema = z
  .object({
    id: DbUuidSchema,
    classId: DbUuidSchema,
    weekday: z.number().int().min(1).max(7),
    startTime: z.string(),
    endTime: z.string(),
    teacherId: DbUuidSchema.nullable(),
    teacherName: z.string().optional(),
    /** 從哪天起生效（含，#1100 #22） */
    effectiveFrom: z.string(),
    effectiveTo: z.string().nullable(),
    /** 指定的教室（#1796）；null = 不指定。教室刪掉時 DB 會把它設回 null */
    classroomId: DbUuidSchema.nullable(),
    classroomName: z.string().nullable(),
  })
  .openapi('Schedule');

const GradeLevelsSchema = z.array(z.enum(GRADE_KEYS)).max(GRADE_KEYS.length);

const ClassSchema = z
  .object({
    id: DbUuidSchema,
    orgId: DbUuidSchema,
    campusId: DbUuidSchema,
    courseId: DbUuidSchema,
    courseName: z.string().optional(),
    courseIsActive: z
      .boolean()
      .optional()
      .openapi({ description: '所屬課程是否啟用（只有列表有；課程頁「產生課堂」判斷用）' }),
    subjectId: z.string().uuid().nullable().optional(),
    subjectName: z.string().nullable().optional(),
    campusName: z.string().optional(),
    name: z.string(),
    maxStudents: z.number(),
    /** 適用年級的合併值：班級自己有填就用自己的，沒填＝課程的（`classGradeLevels`）。列表、家長端看這個 */
    gradeLevels: z.array(z.string()),
    /** 班級自己存的年級；空＝沿用課程。只給班級表單分辨「沿用」用 */
    ownGradeLevels: z.array(z.string()),
    nextClassId: DbUuidSchema.nullable(),
    isActive: z.boolean(),
    /** 國小／國中模式的開關（kb/wiki/rules/contact-book-rules.md 規則 2）。
     *  開 = 用個人聯絡簿；關 = 走 class_logs 教務日誌 */
    usesContactBook: z.boolean(),
    /** 目錄參考價的範本（#1175）。只回 id，金額去 `/api/fee-templates` 讀（12-07 起所有管理員都讀得到） */
    defaultFeeTemplateId: DbUuidSchema.nullable(),
    /** 家長端「推薦加選」的人工標記（#1118） */
    isRecommended: z.boolean(),
    /** 出現在匿名的公開報名／試聽表單（#1665 Q5）；家長端不受影響 */
    isPublicEnrollment: z.boolean(),
    /** 開放試聽（擁有者 12-08）：關掉的班不算進「可試聽課程」（公開與家長端都是） */
    isTrialOpen: z.boolean(),
    scheduleCount: z.number().optional(),
    scheduleTeacherIds: z.array(z.string()).optional(),
    hasUpcomingSessions: z.boolean().optional(),
    // 判準在 lib/class-past-sessions.ts（#2544）：點名制看 completed、日到班看日期且沒停課
    hasPastSessions: z.boolean().optional(),
    upcomingCancelledCount: z.number().optional(),
    upcomingUnassignedCount: z.number().optional(),
    upcomingClassConflictCount: z.number().optional(),
    upcomingTeacherConflictCount: z.number().optional(),
    /** 列表才有：佔名額的人數＝目前在班的正式＋待繳費（`lib/class-list-stats.ts`，#3311、#3377）；A6「17／24 人」 */
    enrolledCount: z.number().int().optional(),
    /** 列表才有：其中待繳費的（#3377「5／5　待繳費 4」） */
    pendingCount: z.number().int().optional(),
    /** 單筆才有：班延期後，幾位的學費要處理，不含開課前就離開的（#3529）。只有人數，名單要財務權限 */
    periodMoveCount: z.number().int().optional(),
    /** 列表才有：最近一場有成績的校內考（#1314 G6，`lib/class-latest-exam.ts`）；沒考過＝null，查詢失敗＝不回 */
    latestExam: z
      .object({
        examId: z.string(),
        name: z.string(),
        examDate: z.string(),
        totalScore: z.number(),
        avgScore: z.number().nullable(),
        failCount: z.number().int(),
        absentCount: z.number().int(),
      })
      .nullable()
      .optional(),
    schedules: z.array(ScheduleSchema).optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    updatedBy: z.string().nullable().optional(),
    updatedByName: z.string().nullable().optional(),
    startDate: z.string().nullable().optional(), // 'yyyy-MM-dd' or null
    endDate: z.string().nullable().optional(),
  })
  .openapi('Class');

const ClassListResponseSchema = z
  .object({
    data: z.array(ClassSchema),
    meta: z.object({
      total: z.number(),
      page: z.number(),
      pageSize: z.number(),
      totalPages: z.number(),
    }),
  })
  .openapi('ClassListResponse');

const CreateClassSchema = z
  .object({
    courseId: DbUuidSchema,
    name: z.string().min(1).max(50),
    maxStudents: z.number().int().min(1).max(200).optional(),
    /** 適用年級（A6 `.grades`）；空陣列＝沿用課程的 */
    gradeLevels: GradeLevelsSchema.optional(),
    nextClassId: DbUuidSchema.nullable().optional(),
    /** #1175：要 `manage_finance`；沒有時**不要帶這個 key**（帶了整筆 403） */
    defaultFeeTemplateId: DbUuidSchema.nullable().optional(),
    isRecommended: z.boolean().optional(),
    isPublicEnrollment: z.boolean().optional(),
    isTrialOpen: z.boolean().optional(),
    /** A6 新增班級表單有「狀態」（啟用／停用）；不給就用 DB 的 default true */
    isActive: z.boolean().optional(),
    // 不給就用 DB 的 default false（現況全是紙本）
    usesContactBook: z.boolean().optional(),
    startDate: z.string().date().nullable().optional(),
    endDate: z.string().date().nullable().optional(),
  })
  .openapi('CreateClass');

const UpdateClassSchema = z
  .object({
    name: z.string().min(1).max(50).optional(),
    maxStudents: z.number().int().min(1).max(200).optional(),
    /** 適用年級（A6 `.grades`）；空陣列＝沿用課程的 */
    gradeLevels: GradeLevelsSchema.optional(),
    nextClassId: DbUuidSchema.nullable().optional(),
    /** #1175：要 `manage_finance`；沒有時**不要帶這個 key**（帶了整筆 403） */
    defaultFeeTemplateId: DbUuidSchema.nullable().optional(),
    isRecommended: z.boolean().optional(),
    isPublicEnrollment: z.boolean().optional(),
    isTrialOpen: z.boolean().optional(),
    isActive: z.boolean().optional(),
    usesContactBook: z.boolean().optional(),
    startDate: z.string().date().nullable().optional(),
    endDate: z.string().date().nullable().optional(),
  })
  .openapi('UpdateClass');

const CreateScheduleSchema = z
  .object({
    weekday: z.number().int().min(1).max(7),
    startTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
    endTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
    teacherId: DbUuidSchema.nullable().optional(),
    /** 從哪天起生效（#1100 #22）；新增時沒帶＝班級開課日，班級沒填開課日就是今天（台北） */
    effectiveFrom: DateOnlySchema.optional(),
    effectiveTo: z.string().date().nullable().optional(),
    /** 要跟班級同一個分校（#1796）；null = 不指定 */
    classroomId: DbUuidSchema.nullable().optional(),
  })
  .openapi('CreateSchedule');

/** 「從某日起改時段」（#1100 #22）：舊段止於 fromDate − 1、新段起於 fromDate */
const SplitScheduleSchema = z
  .object({
    fromDate: DateOnlySchema,
    weekday: z.number().int().min(1).max(7),
    startTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
    endTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
    teacherId: DbUuidSchema.nullable(),
    classroomId: DbUuidSchema.nullable(),
    /** 不要排課的日子（放假日）；不給＝照預覽 `dates` 的預設（#3482） */
    excludeDates: z.array(DateOnlySchema).optional(),
    /** true＝整段照跑再回滾，只回預覽（受影響的課堂） */
    dryRun: z.boolean().optional(),
  })
  .openapi('SplitSchedule');

const SplitScheduleResultSchema = z
  .object({
    dryRun: z.boolean(),
    /** dryRun 時是 null（那一列已回滾） */
    newSchedule: ScheduleSchema.nullable(),
    /** 刪掉、由新時段重產的舊課堂數 */
    removedCount: z.number().int(),
    createdCount: z.number().int(),
    /** 重排範圍內新時段碰到的每一天；`skipReason` 有值＝預設不排（原本沒有課／舊課留著，#3482） */
    dates: z.array(
      z.object({
        sessionDate: z.string(),
        skipReason: z.enum(['no_session', 'kept']).nullable(),
      }),
    ),
    /** 有點名／請假／異動等資料而保留的舊課堂，要行政自己處理（Q2） */
    kept: z.array(
      z.object({
        id: DbUuidSchema,
        sessionDate: z.string(),
        startTime: z.string(),
        reasons: z.array(
          z.enum(['status', 'attendance', 'schedule_change', 'leave', 'makeup', 'waiver']),
        ),
      }),
    ),
  })
  .openapi('SplitScheduleResult');

const SessionPreviewSchema = z
  .object({
    sessionDate: z.string(),
    startTime: z.string(),
    endTime: z.string(),
    teacherId: DbUuidSchema.nullable(),
    teacherName: z.string().optional(),
    weekday: z.number(),
    exists: z.boolean(),
    canCreate: z.boolean(),
    willBeUnassigned: z.boolean(),
    skipReason: z.enum(['exists', 'no_teacher']).nullable(),
  })
  .openapi('SessionPreview');

const BatchAssignTimeRangeSchema = z.object({
  startTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  endTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
});

const BatchAssignBodySchema = z.object({
  from: z.string().date(),
  to: z.string().date(),
  weekday: z.array(z.number().int().min(1).max(7)).optional(),
  timeRanges: z.array(BatchAssignTimeRangeSchema).optional(),
  toTeacherId: DbUuidSchema,
  mode: z.enum(['skip-conflicts', 'strict', 'force']).default('skip-conflicts'),
  includeAssigned: z.boolean().default(false),
  dryRun: z.boolean().optional(),
});

const BatchAssignConflictSchema = z.object({
  sessionId: DbUuidSchema,
  sessionDate: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  conflictWithSessionId: DbUuidSchema,
});

// 上限 100（#2232）：再多 `.in('id', …)` 的 URL 就放不下（#1928 實測 ~200 個 uuid 就 414）。
// 這幾支 web 沒有呼叫端（課表走 `/sessions/batch-*`，那邊分段送），所以只擋、不分段
const BatchSessionTargetSchema = z.object({
  sessionIds: z.array(DbUuidSchema).min(1).max(100),
  dryRun: z.boolean().optional(),
});

const BatchUpdateSessionTimeBodySchema = BatchSessionTargetSchema.extend({
  startTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  endTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
});

const BatchCancelSessionsBodySchema = BatchSessionTargetSchema;

const BatchSessionConflictSchema = z.object({
  sessionId: DbUuidSchema,
  sessionDate: z.string(),
  reason: z.enum([
    'status_not_editable',
    'already_held',
    'status_not_cancellable',
    'status_not_reopenable',
    'class_conflict',
    'teacher_conflict',
    'makeup_target_already_covered',
  ]),
  detail: z.string(),
  conflictingSessionId: DbUuidSchema.optional(),
});

const BatchSessionActionResponseSchema = z.object({
  updated: z.number(),
  skipped: z.number(),
  processableIds: z.array(DbUuidSchema),
  conflicts: z.array(BatchSessionConflictSchema),
  dryRun: z.boolean(),
  /** 只有復課會帶：出勤回補失敗幾位（#3229）。沒帶＝沒有失敗；null＝有失敗但不知道幾位 */
  attendanceBackfillFailed: z.number().int().nullable().optional(),
});

const GenerateSessionsResponseSchema = z.object({
  createdAssigned: z.number(),
  createdUnassigned: z.number(),
  skippedExisting: z.number(),
  skippedNoTeacher: z.number(),
  totalPlanned: z.number(),
});

const ErrorSchema = z
  .object({
    error: z.string(),
    code: z.string().optional(),
  })
  .openapi('Error');

const CheckConflictsRequestSchema = z
  .object({
    schedules: z.array(
      z.object({
        weekday: z.number().int().min(1).max(7),
        startTime: z.string(),
        endTime: z.string(),
        teacherId: DbUuidSchema.nullable(),
        /** 生效起始日（#1100 #22）；沒帶＝不限起點 */
        effectiveFrom: z.string().date().nullable().optional(),
        effectiveTo: z.string().date().nullable().optional(),
      }),
    ),
    excludeClassId: DbUuidSchema.optional(),
  })
  .openapi('CheckConflictsRequest');

const ScheduleConflictItemSchema = z
  .object({
    scheduleIndex: z.number().int(),
    teacherName: z.string(),
    conflictingClassId: DbUuidSchema,
    conflictingClassName: z.string(),
    conflictingCourseName: z.string(),
    conflictingWeekday: z.number().int(),
    conflictingStartTime: z.string(),
    conflictingEndTime: z.string(),
  })
  .openapi('ScheduleConflictItem');

const QueryParamsSchema = z.object({
  page: z.string().optional(),
  pageSize: z.string().optional(),
  search: z.string().optional(),
  campusId: DbUuidSchema.optional(),
  courseId: DbUuidSchema.optional(),
  isActive: z.string().optional(),
  includeHistorical: z.string().optional(), // 'true' | undefined
  historicalFrom: z.string().date().optional(),
  historicalTo: z.string().date().optional(),
});

// ============================================================
// Helpers
// ============================================================

function mapSchedule(row: Record<string, unknown>) {
  return {
    id: row['id'] as string,
    classId: row['class_id'] as string,
    weekday: row['weekday'] as number,
    startTime: row['start_time'] as string,
    endTime: row['end_time'] as string,
    teacherId: (row['teacher_id'] as string | null) ?? null,
    teacherName: (row['staff'] as { display_name: string } | null)?.display_name,
    effectiveFrom: row['effective_from'] as string,
    effectiveTo: (row['effective_to'] as string | null) ?? null,
    classroomId: (row['classroom_id'] as string | null) ?? null,
    classroomName: (row['classrooms'] as { name: string } | null)?.name ?? null,
  };
}

/**
 * 時段指定的教室要屬於本 org、**而且跟班級同一個分校**（#1796）。
 * FK 只保證教室存在，擋不住別 org、別分校的教室（#1765 migration 註解：由 API 驗）。
 * 不在本 org（或不存在）→ 404；在本 org 但別分校 → 409。查詢失敗丟（500），不折成「通過」。
 */
async function classroomProblem(
  supabase: AppEnv['Variables']['supabase'],
  orgId: string,
  classCampusId: string | null,
  classroomId: string,
): Promise<{ status: 404 | 409; error: string; code: string } | null> {
  const room = await findInOrg(supabase, 'classrooms', orgId, classroomId, 'campus_id');
  if (!room) return { status: 404, error: '教室不存在', code: 'CLASSROOM_NOT_FOUND' };
  if (room['campus_id'] !== classCampusId) {
    return { status: 409, error: '教室不在這個班級的分校', code: 'CLASSROOM_CAMPUS_MISMATCH' };
  }
  return null;
}

/**
 * #854：排課指定任課老師要驗分校與科目，跟代課同一個判準、同一個錯誤碼。
 * 改時段（PUT）與「從某日起改時段」（split）共用這一份；呼叫端只在老師真的換了才叫（理由見 PUT）。
 */
async function teacherEligibilityProblem(
  supabase: AppEnv['Variables']['supabase'],
  orgId: string,
  classId: string,
  teacherId: string,
): Promise<{ status: 400 | 409 | 500; error: string; code: string } | null> {
  const { data: classRow } = await supabase
    .from('classes')
    .select('id, campus_id, course_id')
    .eq('org_id', orgId)
    .eq('id', classId)
    .maybeSingle();
  const { data: courseRow } = await supabase
    .from('courses')
    .select('subject_id')
    .eq('org_id', orgId)
    .eq('id', (classRow?.['course_id'] as string | undefined) ?? '')
    .maybeSingle();

  const campusId = classRow?.['campus_id'] as string | undefined;
  const subjectId = courseRow?.['subject_id'] as string | undefined;

  if (!campusId || !subjectId) {
    return {
      status: 409,
      error: '這個班級缺少分校或科目設定，無法指派老師',
      code: 'TEACHER_NOT_ELIGIBLE',
    };
  }

  const eligibility = await checkTeacherEligibility(supabase, {
    staffId: teacherId,
    orgId,
    campusId,
    subjectId,
  });

  if (!eligibility.eligible) {
    if ('dbError' in eligibility) {
      return { status: 500, error: eligibility.dbError, code: 'DB_ERROR' };
    }
    return { status: 409, error: eligibility.reason, code: 'TEACHER_NOT_ELIGIBLE' };
  }
  return null;
}

interface ClassExtras {
  schedules?: unknown[];
  scheduleCount?: number;
  scheduleTeacherIds?: string[];
  hasUpcomingSessions?: boolean;
  // 判準在 lib/class-past-sessions.ts（#2544）：點名制看 completed、日到班看日期且沒停課
  hasPastSessions?: boolean;
  upcomingCancelledCount?: number;
  upcomingUnassignedCount?: number;
  upcomingClassConflictCount?: number;
  upcomingTeacherConflictCount?: number;
  enrolledCount?: number;
  pendingCount?: number;
  latestExam?: LatestExam | null;
  updatedByName?: string | null;
}

/**
 * #1175：班級的目錄參考價。改它等於改家長在目錄上看到的價錢，所以門檻跟價目表同一個
 * （`/api/fee-templates` 的寫入要 `manage_finance`），不是班級本身的 `manage_courses`。
 * 範本要屬於本 org（c1）且仍在使用 —— 停用的價目表不再對外報價（同報名挑範本只看 active）。
 * `undefined`（沒帶 key）＝不動，回 null 放行。
 */
async function rejectDefaultFeeTemplate(
  c: Context<AppEnv>,
  templateId: string | null | undefined,
): Promise<
  | { status: 403; body: { error: string; code: 'FEE_TEMPLATE_FORBIDDEN' } }
  | { status: 400; body: { error: string; code: 'INVALID_FEE_TEMPLATE' } }
  | null
> {
  if (templateId === undefined) return null;
  if (!hasPermission(c.get('permissions') ?? [], 'manage_finance')) {
    return {
      status: 403,
      body: { error: '需要「財務管理」才能設定目錄參考價', code: 'FEE_TEMPLATE_FORBIDDEN' },
    };
  }
  if (templateId === null) return null;
  const { data } = await c
    .get('supabase')
    .from('fee_templates')
    .select('id')
    .eq('id', templateId)
    .eq('org_id', c.get('orgId'))
    .eq('is_active', true)
    .maybeSingle();
  return data
    ? null
    : { status: 400, body: { error: '價目範本不存在或已停用', code: 'INVALID_FEE_TEMPLATE' } };
}

export function mapClass(row: Record<string, unknown>, extras?: ClassExtras) {
  const course = row['courses'] as {
    name: string;
    grade_levels: string[];
    is_active?: boolean;
    subjects?: { id: string; name: string | null } | null;
  } | null;

  return {
    id: row['id'] as string,
    orgId: row['org_id'] as string,
    campusId: row['campus_id'] as string,
    courseId: row['course_id'] as string,
    courseName: course?.name,
    // 只有列表的 select 撈 `courses(is_active)`；其他地方沒撈就不給，不猜
    ...(course?.is_active === undefined ? {} : { courseIsActive: course.is_active }),
    subjectId: course?.subjects?.id ?? null,
    subjectName: course?.subjects?.name ?? null,
    campusName: (row['campuses'] as { name: string } | null)?.name,
    name: row['name'] as string,
    maxStudents: row['max_students'] as number,
    gradeLevels: classGradeLevels(row['grade_levels'], course?.grade_levels),
    ownGradeLevels: ownClassGradeLevels(row['grade_levels']),
    nextClassId: (row['next_class_id'] as string | null) ?? null,
    isActive: row['is_active'] as boolean,
    // 欄位是 NOT NULL DEFAULT false，但舊的 select 可能沒撈到 —— 退回 false 而不是
    // undefined，前端拿 undefined 去畫開關會變成不確定狀態
    usesContactBook: (row['uses_contact_book'] as boolean | undefined) ?? false,
    defaultFeeTemplateId: (row['default_fee_template_id'] as string | null | undefined) ?? null,
    isRecommended: (row['is_recommended'] as boolean | undefined) ?? false,
    // DB 是 NOT NULL DEFAULT true（Q5′）；沒撈到就照 DB 預設
    isPublicEnrollment: (row['is_public_enrollment'] as boolean | undefined) ?? true,
    isTrialOpen: (row['is_trial_open'] as boolean | undefined) ?? true,
    scheduleCount: extras?.scheduleCount,
    scheduleTeacherIds: extras?.scheduleTeacherIds,
    hasUpcomingSessions: extras?.hasUpcomingSessions,
    hasPastSessions: extras?.hasPastSessions,
    upcomingCancelledCount: extras?.upcomingCancelledCount,
    upcomingUnassignedCount: extras?.upcomingUnassignedCount,
    upcomingClassConflictCount: extras?.upcomingClassConflictCount,
    upcomingTeacherConflictCount: extras?.upcomingTeacherConflictCount,
    enrolledCount: extras?.enrolledCount,
    pendingCount: extras?.pendingCount,
    latestExam: extras?.latestExam,
    schedules: extras?.schedules?.map((s) => mapSchedule(s as Record<string, unknown>)),
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
    updatedBy: (row['updated_by'] as string | null) ?? null,
    updatedByName:
      extras?.updatedByName || (row['ba_user'] as { name: string } | null)?.name || null,
    startDate: (row['start_date'] as string | null) ?? null,
    endDate: (row['end_date'] as string | null) ?? null,
  };
}

function classAuditResourceName(row: Record<string, unknown> | null | undefined): string | null {
  return formatAuditClassResourceName({
    className: row?.['name'] as string | null | undefined,
    courseName: (row?.['courses'] as { name?: string } | null | undefined)?.name ?? null,
    campusName: (row?.['campuses'] as { name?: string } | null | undefined)?.name ?? null,
  });
}

export function applyClassDetailScheduleScope<
  T extends { eq: (column: string, value: unknown) => T },
>(query: T, classId: string): T {
  return query.eq('class_id', classId);
}

/**
 * 決策 5.5 的 uncancel 守衛（#499）：**哪些「要復課的補課」的目標已經被別人補走了。**
 *
 * 停課的補課要復課時，如果它補的那一堂**已經另外有一堂有效的補課**，復課會撞上
 * 部分唯一索引（`sessions_makeup_for_unique`）而變成 update 時的 500。
 * 這一道把它變成一筆看得懂的 `conflicts`。
 *
 * **排除條件跟索引述詞逐字一致** —— `WHERE makeup_for_session_id IS NOT NULL
 * AND status <> 'cancelled'`：**停掉的補課不佔位子**（索引也不擋），
 * 所以這裡擋了就是誤擋。
 *
 * 回傳 `要復課的 session id → 佔住目標的那堂 session id`，
 * 後者要放進 `conflictingSessionId` 讓使用者知道去解除哪一個連結。
 */
export function findCoveredMakeupTargets(
  targets: ReadonlyArray<{ id: string; makeup_for_session_id: string | null }>,
  siblings: ReadonlyArray<{ id: string; makeup_for_session_id: string | null; status: string }>,
): Map<string, string> {
  const covered = new Map<string, string>();

  for (const target of targets) {
    if (!target.makeup_for_session_id) continue;

    const holder = siblings.find(
      (sibling) =>
        sibling.makeup_for_session_id === target.makeup_for_session_id &&
        sibling.id !== target.id &&
        sibling.status !== 'cancelled',
    );

    if (holder) covered.set(target.id, holder.id);
  }

  return covered;
}

type BatchSessionConflictReason =
  | 'status_not_editable'
  | 'already_held'
  | 'status_not_cancellable'
  | 'status_not_reopenable'
  | 'class_conflict'
  | 'teacher_conflict'
  | 'makeup_target_already_covered';

interface BatchSessionConflictItem {
  readonly sessionId: string;
  readonly sessionDate: string;
  readonly reason: BatchSessionConflictReason;
  readonly detail: string;
  readonly conflictingSessionId?: string;
}

// ============================================================
// Routes
// ============================================================

const app = new OpenAPIHono<AppEnv>();

const EMPTY_STATS: ClassListStats = {
  hasUpcomingSessions: false,
  hasPastSessions: false,
  upcomingCancelledCount: 0,
  upcomingUnassignedCount: 0,
  upcomingClassConflictCount: 0,
  upcomingTeacherConflictCount: 0,
  enrolledCount: 0,
  pendingCount: 0,
};

/**
 * **寫入面的分校範圍（#1797）**：路徑帶班級 id 的寫入（改班、停用、刪除、時段 CRUD、產生／批次改課堂…）
 * 一律先比班級的分校 —— 只管 A 校的管理員改不到 B 校的班。讀取面早就套了 `applyCampusFilter`，
 * 唯獨這裡的寫入沒接（scores／sessions／class-logs 都有）。
 *
 * 掛成中介層而不是逐支加：之後新增的 `/{id}/…` 寫入自動被守住，不會有「新的那支忘了加」。
 * - 不受限（scope null）直接放行，不多查一次
 * - 範圍外 → 403（同 #1783 `campusForClassrooms`）；別 org 或不存在 → 交給路由自己回 404
 * - 路徑段不是 UUID（`/batch`、`/check-conflicts`）不是班級 id，放行 —— 那幾支在路由裡自己比
 *
 * **讀取面（#1800）**：`GET /{id}`、`GET /{id}/sessions/preview` 原本只守 org。同一支中介層也擋
 * GET，但範圍外回 **404**、body 跟路由的「班級不存在」一字不差 —— 讀取不洩漏「別校有這個班」；
 * 寫入回 403 是因為行政已經拿著 id 要動它，告訴他「沒權限」比「不存在」好排查。
 */
const CLASS_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const classScopeGuard = createMiddleware<AppEnv>(async (c, next) => {
  const scope = getCampusScope(c);
  const id = c.req.param('id');
  if (scope === null || !id || !CLASS_ID.test(id)) return next();
  if ((await classWriteScope(c.get('supabase'), c.get('orgId'), scope, id)) === 'out-of-scope') {
    return c.req.method === 'GET'
      ? c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404)
      : c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }
  return next();
});
// `/:id/*` 也吃得到 `/:id` 本身（改班、刪班）—— 兩條都掛是多餘的，campus-scope-classes.spec 守著
app.use('/:id/*', classScopeGuard);

// GET /api/classes
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Classes'],
    summary: '取得班級列表',
    request: { query: QueryParamsSchema },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: ClassListResponseSchema } },
      },
      500: { description: '讀取統計失敗（#2226：不再吞成 0／空）' },
    },
  }),
  async (c) => {
    const query = c.req.valid('query');
    const page = Math.max(parseInt(query.page || '1'), 1);
    const rawPageSize = query.pageSize !== undefined ? parseInt(query.pageSize) : 50;
    const unpaginated = rawPageSize === 0;
    // 上限 200（#2226，同其他列表）；`pageSize=0` 是「全部」，照舊
    const pageSize = unpaginated ? 0 : Math.min(Math.max(rawPageSize, 1), 200);
    const offset = (page - 1) * pageSize;

    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(
      new Date(),
    );

    // #1595 P2：列表一支 SQL（lib/class-list-sql.ts），整支請求不碰 REST。統計也要 pool，沒有就 500（同下面）
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀取班級失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    let list: ClassListResult;
    try {
      list = await loadClassListViaSql(pool, {
        orgId: c.get('orgId'),
        campusIds: campusFilterIds(getCampusScope(c), query.campusId),
        search: query.search || null,
        courseId: query.courseId ?? null,
        isActive: query.isActive === undefined ? null : query.isActive === 'true',
        // 歷史班級：預設排除，includeHistorical=true 時拉全部（JS post-filter 處理日期範圍）
        includeHistorical: query.includeHistorical === 'true',
        today: todayStr,
        limit: unpaginated ? null : pageSize,
        offset: unpaginated ? 0 : offset,
      });
    } catch {
      // 讀不到要說讀不到：原本只記 log、回空陣列，課程頁每門課都顯示「還沒有班」（課程管理 G2）
      return c.json({ error: '讀取班級失敗', code: 'DB_ERROR' }, 500);
    }
    const count = list.total;

    let rows = list.rows;

    if (query.includeHistorical === 'true' && (query.historicalFrom || query.historicalTo)) {
      const from = query.historicalFrom;
      const to = query.historicalTo;

      rows = rows.filter((row) => {
        const endDate = row['end_date'] as string | null;
        const startDate = row['start_date'] as string | null;
        const isHistorical = endDate != null && endDate < todayStr;

        if (!isHistorical) return true; // 現役班級永遠保留

        // 歷史班級：檢查有效期間是否與查詢範圍重疊
        if (from && endDate < from) return false;
        if (to && startDate != null && startDate > to) return false;
        return true;
      });
    }

    const classIds = rows.map((r) => r['id'] as string);

    // #2226：課堂與在籍統計在 DB 端一支 SQL 數好（`lib/class-list-stats.ts`）。原本 4 支 `.in(classIds)`
    // 撈逐堂原始列回來數：`pageSize=0` 班一多就 414、逐堂列被 max_rows 截斷，錯誤還被吞成 0
    let stats: Map<string, ClassListStats> = new Map();
    let latestExamMap: Map<string, LatestExam | null> = new Map();
    if (classIds.length > 0) {
      try {
        // 台北時間，不是 UTC —— 見 lib/taipei-date.ts 檔頭
        [stats, latestExamMap] = await Promise.all([
          loadClassListStats(pool, c.get('orgId'), classIds, getCurrentTaipeiDateString()),
          loadLatestExams(pool, c.get('orgId'), classIds),
        ]);
      } catch (err) {
        console.error('[classes] 列表統計失敗:', err instanceof Error ? err.message : err);
        return c.json({ error: '讀取班級失敗', code: 'STATS_FAILED' }, 500);
      }
    }

    // 有 JS post-filter 時，DB count 會不准，改用 rows.length
    const effectiveTotal =
      query.includeHistorical === 'true' && (query.historicalFrom || query.historicalTo)
        ? rows.length
        : (count ?? 0);

    const listToday = getCurrentTaipeiDateString();
    return c.json({
      data: rows.map((r) => {
        const id = r['id'] as string;
        const allSchedules = (r['schedules'] as Record<string, unknown>[]) || [];
        // #1100 #22：列表的時段（摘要、時段數）看「那天」有效的 —— 今天，還沒開課的班看開課日
        // （不然下個月才開的班會變成「沒有時段」）。老師篩選沒有日期脈絡，照 Q3 看今天有效或未來有效
        const startDate = (r['start_date'] as string | null) ?? null;
        const asOf = startDate && startDate > listToday ? startDate : listToday;
        const schedules = allSchedules.filter((s) =>
          isScheduleEffectiveOn(scheduleRangeOf(s), asOf),
        );
        return mapClass(r as Record<string, unknown>, {
          schedules,
          scheduleCount: schedules.length,
          scheduleTeacherIds: allSchedules
            .filter((s) => isScheduleCurrentOrUpcoming(scheduleRangeOf(s), listToday))
            .map((s) => s['teacher_id'] as string | null)
            .filter((tid): tid is string => !!tid),
          ...(stats.get(id) ?? EMPTY_STATS),
          latestExam: latestExamMap.get(id) ?? null,
        });
      }),
      meta: {
        total: effectiveTotal,
        page: unpaginated ? 1 : page,
        pageSize: unpaginated ? effectiveTotal : pageSize,
        totalPages: unpaginated ? 1 : Math.ceil(effectiveTotal / pageSize),
      },
    });
  },
);

// POST /api/classes/check-conflicts
// 注意：必須在所有 /{id} 路由之前定義，否則 check-conflicts 會被當成 :id
app.openapi(
  createRoute({
    method: 'post',
    path: '/check-conflicts',
    tags: ['Classes'],
    summary: '排課衝突預檢（soft check，不阻擋儲存）',
    request: {
      body: { content: { 'application/json': { schema: CheckConflictsRequestSchema } } },
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({ conflicts: z.array(ScheduleConflictItemSchema) }),
          },
        },
      },
      500: { description: '讀取失敗（#1928：不再當成「沒有衝突」回 200）' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { schedules, excludeClassId } = c.req.valid('json');

    const schedulesToCheck = schedules.filter((s) => s.teacherId != null);
    if (schedulesToCheck.length === 0) {
      return c.json({ conflicts: [] }, 200);
    }

    const teacherIds = [...new Set(schedulesToCheck.map((s) => s.teacherId as string))];

    // 這些老師在本 org 的所有時段。**org 範圍在 join 裡套**（`classes!inner` ＋ `classes.org_id`，#1928）——
    // 原本先撈整個 org 歷年所有班級 id 再塞回 `.in('class_id', …)`：班一多網址太長 → 414，
    // 而且那份清單本身也被 max_rows（1000）截斷。老師 id 只有表單上那幾位，`.in` 很短。
    let query = supabase
      .from('schedules')
      .select('*, staff(display_name), classes!inner(org_id, name, courses(name))')
      .eq('classes.org_id', orgId)
      .in('teacher_id', teacherIds);
    if (excludeClassId) query = query.neq('class_id', excludeClassId);
    const { data: existingSchedules, error } = await query;

    if (error) {
      console.error('check-conflicts DB error:', error);
      return c.json({ error: '讀取時段失敗', code: 'DB_ERROR' }, 500);
    }

    type ConflictItem = {
      scheduleIndex: number;
      teacherName: string;
      conflictingClassId: string;
      conflictingClassName: string;
      conflictingCourseName: string;
      conflictingWeekday: number;
      conflictingStartTime: string;
      conflictingEndTime: string;
    };

    const conflicts: ConflictItem[] = [];

    for (let i = 0; i < schedules.length; i++) {
      const s = schedules[i];
      if (!s.teacherId) continue;

      const sStart = s.startTime.substring(0, 5);
      const sEnd = s.endTime.substring(0, 5);

      for (const existing of existingSchedules || []) {
        if (existing.teacher_id !== s.teacherId) continue;
        if (existing.weekday !== s.weekday) continue;

        // 時間重疊：兩段 [s1,e1) 與 [s2,e2) 重疊條件 = s1 < e2 && s2 < e1
        const eStart = (existing.start_time as string).substring(0, 5);
        const eEnd = (existing.end_time as string).substring(0, 5);
        if (sStart >= eEnd || eStart >= sEnd) continue;

        // 生效期間也要有交集才算衝突（#1100 #22；原本算了 sTo／eTo 卻沒用到，已經結束的舊時段也報衝突）
        const sFrom = s.effectiveFrom ?? null;
        const sTo = s.effectiveTo ?? null;
        if (!scheduleOverlaps(scheduleRangeOf(existing), sFrom, sTo)) continue;

        const clsData = existing.classes as {
          name: string;
          courses: { name: string } | null;
        } | null;
        const teacherData = existing.staff as { display_name: string } | null;

        conflicts.push({
          scheduleIndex: i,
          teacherName: teacherData?.display_name ?? '未知老師',
          conflictingClassId: existing.class_id as string,
          conflictingClassName: clsData?.name ?? '未知班級',
          conflictingCourseName: clsData?.courses?.name ?? '未知課程',
          conflictingWeekday: existing.weekday as number,
          conflictingStartTime: existing.start_time as string,
          conflictingEndTime: existing.end_time as string,
        });
      }
    }

    return c.json({ conflicts }, 200);
  },
);

// PATCH /api/classes/batch-set-active
app.openapi(
  createRoute({
    method: 'patch',
    path: '/batch-set-active',
    tags: ['Classes'],
    summary: '批次啟用班級（停用走 /batch-end，#3454）',
    request: {
      body: {
        content: {
          'application/json': {
            // 上限 200（#2230 裁定）：前端一次勾選的量級；走 pg 之後不會 414，上限是擋濫用
            schema: z.object({ ids: z.array(DbUuidSchema).max(200), isActive: z.literal(true) }),
          },
        },
      },
    },
    responses: {
      403: {
        description: '不在分校範圍（#1797）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ updated: z.number() }) } },
      },
      404: {
        description: '有班級不存在（含別 org 的 id）—— 整批不動',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { ids } = c.req.valid('json');
    if (ids.length === 0) return c.json({ updated: 0 }, 200);

    // 本 org／分校範圍的判斷與更新同一筆交易（#2230 ①，`lib/class-batch-active.ts`）：
    // 任何一個 id 不屬於本 org → 整批 404（c1，#966 B2）；不在分校範圍 → 整批 403（#1797）
    const result = await batchActivateClasses(getAuth(c).pool, {
      orgId,
      ids,
      userId,
      campusScope: getCampusScope(c),
    });
    if (result.status === 'not-found') {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }
    if (result.status === 'forbidden') {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'class',
        action: 'batch_activate',
        details: { count: ids.length },
      },
      waitUntilFrom(c),
    );

    return c.json({ updated: result.updatedIds.length }, 200);
  },
);

interface ClassDeleteFailure {
  readonly http: 404 | 409 | 500;
  readonly body: { error: string; code: string; classIds?: string[] };
}

/**
 * 刪班級的交易入口（#1652）：拿這個請求的 pg 池、帶 org 與分校範圍，把「什麼都沒動」的結果對成 HTTP。
 * **池不在就 500，不退回舊的 PostgREST 逐步刪** —— 那條就是沒有交易、會刪一半的 bug 本身。
 */
async function deleteClassesForRequest(
  c: Context<AppEnv>,
  ids: readonly string[],
  onBlocked: 'abort' | 'skip',
): Promise<Extract<ClassDeleteOutcome, { status: 'done' }> | ClassDeleteFailure> {
  const pool = getAuth(c).pool;
  if (!pool) return { http: 500, body: { error: '刪除班級失敗', code: 'DB_POOL_UNAVAILABLE' } };
  let result: ClassDeleteOutcome;
  try {
    result = await deleteClasses(pool, {
      orgId: c.get('orgId'),
      ids,
      scope: getCampusScope(c),
      onBlocked,
    });
  } catch (err) {
    console.error('[classes] delete transaction failed:', err);
    return { http: 500, body: { error: '刪除班級失敗', code: 'DB_ERROR' } };
  }
  switch (result.status) {
    case 'done':
      return result;
    case 'not-found':
      return { http: 404, body: { error: '班級不存在', code: 'NOT_FOUND' } };
    case 'has-invoice-items':
      return {
        http: 409,
        body: {
          error: '這個班已經有帳單，不能刪除，請改為停用',
          code: 'HAS_INVOICE_ITEMS',
          classIds: result.classIds,
        },
      };
    case 'in-use':
      return { http: 409, body: { error: '班級還有其他資料引用，無法刪除', code: 'IN_USE' } };
  }
}

// DELETE /api/classes/batch
app.openapi(
  createRoute({
    method: 'delete',
    path: '/batch',
    tags: ['Classes'],
    summary: '批次刪除班級（有歷史課堂或堂數包的略過；有帳單整批擋）',
    request: {
      body: {
        content: {
          'application/json': { schema: z.object({ ids: z.array(DbUuidSchema) }) },
        },
      },
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              deleted: z.number(),
              deletedIds: z.array(z.string()),
              skipped: z.number(),
            }),
          },
        },
      },
      404: {
        description: '有班級不存在或不在分校範圍（含別 org 的 id）—— 整批不動',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '有班級已有帳單明細（HAS_INVOICE_ITEMS，body 帶 classIds）—— 整批不動',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: {
        description: '交易失敗 —— 整批不動',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { ids } = c.req.valid('json');
    if (ids.length === 0) return c.json({ deleted: 0, deletedIds: [], skipped: 0 }, 200);

    // 範圍、守門、刪除全在同一個交易裡，跟單筆共用（#1652，見 lib/class-delete.ts）：
    // 任何一個 id 不在 org／分校範圍 → 整批 404（c1，#966 B2）；有帳單明細 → 整批 409；
    // 有過去課堂或堂數包的班略過。
    const result = await deleteClassesForRequest(c, ids, 'skip');
    if ('http' in result) {
      if (result.http === 404) return c.json(result.body, 404);
      if (result.http === 409) return c.json(result.body, 409);
      return c.json(result.body, 500);
    }
    const toDeleteIds = result.deletedIds;
    const skipped = ids.length - toDeleteIds.length;
    if (toDeleteIds.length === 0) {
      return c.json({ deleted: 0, deletedIds: [], skipped }, 200);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'class',
        action: 'batch_delete',
        details: { count: toDeleteIds.length },
      },
      waitUntilFrom(c),
    );

    return c.json({ deleted: toDeleteIds.length, deletedIds: toDeleteIds, skipped }, 200);
  },
);

// GET /api/classes/:id（含 schedules）
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}',
    tags: ['Classes'],
    summary: '取得單一班級（含上課時間）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: ClassSchema }) } },
      },
      404: {
        description: '不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');

    const classQuery = supabase
      .from('classes')
      .select(
        '*, courses(name, grade_levels, subjects(id, name)), campuses(name), ba_user!updated_by(name)',
      )
      .eq('id', id)
      .eq('org_id', orgId)
      .single();
    const scheduleQuery = applyClassDetailScheduleScope(
      supabase.from('schedules').select('*, staff(display_name), classrooms(name)') as any,
      id,
    ) as any;

    const [classResult, schedulesResult] = await Promise.all([classQuery, scheduleQuery]);

    if (classResult.error || !classResult.data) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    // 最後修改者的姓名（#1839：原本讀 profiles，那張表已經沒有人寫，新的人一律是 null）
    const updatedByUserId = classResult.data.updated_by as string | null;
    const updatedByName = updatedByUserId
      ? await loadDisplayName(supabase, orgId, updatedByUserId)
      : null;

    const pool = c.get('auth')?.pool;
    const moves = pool
      ? await periodMoves(pool, {
          orgId,
          classIds: [id],
          scope: getCampusScope(c),
          today: getCurrentTaipeiDateString(),
        })
      : [];

    return c.json(
      {
        data: {
          ...mapClass(classResult.data as Record<string, unknown>, {
            schedules: schedulesResult.data || [],
            updatedByName,
          }),
          periodMoveCount: new Set(
            moves.filter((m) => m.blocked !== 'LEAVES_BEFORE_OPENING').map((m) => m.enrollmentId),
          ).size,
        },
      },
      200,
    );
  },
);

// POST /api/classes
app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['Classes'],
    summary: '新增班級',
    request: {
      body: { content: { 'application/json': { schema: CreateClassSchema } } },
    },
    responses: {
      201: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: ClassSchema }) } },
      },
      400: {
        description: '驗證錯誤',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      403: {
        description: '設定目錄參考價需要 manage_finance（#1175）；或課程不在分校範圍（#1797）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '下一期班級不存在或不在分校範圍（#2493）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '班名重複',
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

    // 從 course 取得 campus_id 與啟用狀態
    const { data: course } = await supabase
      .from('courses')
      .select('campus_id, is_active')
      .eq('id', body.courseId)
      .eq('org_id', orgId)
      .single();

    if (!course) {
      return c.json({ error: '課程不存在', code: 'COURSE_NOT_FOUND' }, 400);
    }
    // 新班開在課程的分校：受限者只能在自己的分校開班（#1797）
    if (!resourceCampusAllowed(getCampusScope(c), course.campus_id as string | null)) {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }
    if (!(course.is_active as boolean)) {
      return c.json({ error: '課程已停用，無法新增班級', code: 'COURSE_INACTIVE' }, 409);
    }
    // #2493 W7：下一期班級原本連 org 都沒驗（c1）—— 指到別校（或別 org）的班，升級時學生會被帶過去
    if (body.nextClassId) {
      const nextClass = await findInOrg(supabase, 'classes', orgId, body.nextClassId, 'campus_id');
      if (
        !nextClass ||
        !resourceCampusAllowed(getCampusScope(c), nextClass['campus_id'] as string)
      ) {
        return c.json({ error: '下一期班級不存在', code: 'NOT_FOUND' }, 404);
      }
    }
    const feeRejection = await rejectDefaultFeeTemplate(c, body.defaultFeeTemplateId);
    if (feeRejection?.status === 403) return c.json(feeRejection.body, 403);
    if (feeRejection?.status === 400) return c.json(feeRejection.body, 400);

    const { data, error } = await supabase
      .from('classes')
      .insert({
        org_id: orgId,
        campus_id: course.campus_id,
        course_id: body.courseId,
        name: body.name,
        max_students: body.maxStudents ?? 20,
        next_class_id: body.nextClassId ?? null,
        grade_levels: [...new Set(body.gradeLevels ?? [])],
        default_fee_template_id: body.defaultFeeTemplateId ?? null,
        ...(body.isRecommended === undefined ? {} : { is_recommended: body.isRecommended }),
        ...(body.isPublicEnrollment === undefined
          ? {}
          : { is_public_enrollment: body.isPublicEnrollment }),
        ...(body.isTrialOpen === undefined ? {} : { is_trial_open: body.isTrialOpen }),
        ...(body.usesContactBook === undefined ? {} : { uses_contact_book: body.usesContactBook }),
        ...(body.isActive === undefined ? {} : { is_active: body.isActive }),
        start_date: body.startDate ?? null,
        end_date: body.endDate ?? null,
        updated_by: userId,
      })
      .select('*, courses(name, grade_levels, subjects(id, name)), campuses(name)')
      .single();

    if (error) {
      if (error.code === '23505') {
        return c.json({ error: '此課程已有同名班級', code: 'DUPLICATE' }, 409);
      }
      return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'class',
        resourceId: data.id as string,
        resourceName: classAuditResourceName(data as Record<string, unknown>),
        action: 'create',
      },
      waitUntilFrom(c),
    );

    return c.json({ data: mapClass(data as Record<string, unknown>, {}) }, 201);
  },
);

/** 停用（＝今天結束）、結束日改早或補填只走 `POST /{id}/end`：那裡才會取消課、結束報名、處理餐、通知家長（R29，#3522） */
const CLASS_END_REQUIRED = {
  error: '要讓班提前結束，請用「提前結束」',
  code: 'CLASS_END_REQUIRED',
};

// PUT /api/classes/:id
app.openapi(
  createRoute({
    method: 'put',
    path: '/{id}',
    tags: ['Classes'],
    summary: '更新班級',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: UpdateClassSchema } } },
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: ClassSchema }) } },
      },
      400: {
        description: '價目範本不存在或已停用（#1175）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      403: {
        description: '設定目錄參考價需要 manage_finance（#1175）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description:
          '停用開班中的班、結束日改早或補填：走 `POST /{id}/end`；結束日剛被別人改過（`CLASS_CHANGED`）（#3522）',
          content: { 'application/json': { schema: ErrorSchema } },
        },
      500: {
        description: '讀不到上課紀錄',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    // 班級本身與 body 指名的下一期班級都要屬於本 org（c1，#966 B2）
    const [current, nextClass] = await Promise.all([
      findInOrg(supabase, 'classes', orgId, id, 'is_active, start_date, end_date'),
      body.nextClassId
        ? findInOrg(supabase, 'classes', orgId, body.nextClassId, 'id, campus_id')
        : null,
    ]);
    // #2493 W7：下一期班級也要在呼叫者的分校範圍內（原本只驗 org）
    if (
      !current ||
      (body.nextClassId &&
        (!nextClass || !resourceCampusAllowed(getCampusScope(c), nextClass['campus_id'] as string)))
    ) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    if (body.isActive === false && current['is_active']) return c.json(CLASS_END_REQUIRED, 409);

    const feeRejection = await rejectDefaultFeeTemplate(c, body.defaultFeeTemplateId);
    if (feeRejection?.status === 403) return c.json(feeRejection.body, 403);
    if (feeRejection?.status === 400) return c.json(feeRejection.body, 400);

    // 結束日改早（或原本沒設、現在設了）只走 `POST /:id/end`：那裡才會取消課、結束報名、留下原本的結束日，
    // 折算的分母要用（#3501）
    // 還沒開始的班是在做開班設定，照收；看資料庫現在的開始日（沒填＝已開始），不看這次送來的
    const { start_date: start, end_date: endBefore = null } = current as {
      start_date?: string | null;
      end_date?: string | null;
    };
    const started = !start || start <= getCurrentTaipeiDateString();
    if (started && body.endDate && (endBefore === null || body.endDate < endBefore)) {
      return c.json(CLASS_END_REQUIRED, 409);
    }

    // 上過課的班，開始日不能晚於最早一次有人出席的那天（#3529）：沿用舊班收新學期會把帳開錯期。
    // 編輯視窗每次都送開始日，值沒變的不查
    if (body.startDate && body.startDate !== (start ?? null)) {
      const pool = getAuth(c).pool;
      if (!pool) return c.json({ error: '更新班級失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
      const first = (await classDays(pool, { orgId, classIds: [id] })).get(id)?.firstAttended;
      if (first && body.startDate > first.day) {
        // 調過或補過的課，點名紀錄在另一天：兩個日期都寫，行政才對得上
        const held =
          first.heldOn === first.day
            ? `這班 ${md(first.day)} 就有人來上課，開始日不能晚於這天`
            : `這班 ${md(first.day)} 的課（改到 ${md(first.heldOn)} 上）已經有人來上，開始日不能晚於 ${md(first.day)}`;
        return c.json(
          {
            error: `${held}。新學期請開新班，再用「從既有班級複製名單」。`,
            code: 'CLASS_ALREADY_HELD',
          },
          400,
        );
      }
    }

    // 只改一邊也要比；兩個都沒變的不擋（編輯視窗每次都送）
    const newStart = body.startDate === undefined ? start : body.startDate;
    const newEnd = body.endDate === undefined ? endBefore : body.endDate;
    const datesChanged = newStart !== (start ?? null) || newEnd !== endBefore;
    if (datesChanged && newStart && newEnd && newEnd < newStart) {
      return c.json({ error: '結束日期不能早於開始日期', code: 'INVALID_RANGE' }, 400);
    }

    const updateData: Record<string, unknown> = { updated_by: userId };
    if (body.defaultFeeTemplateId !== undefined) {
      updateData['default_fee_template_id'] = body.defaultFeeTemplateId;
    }
    if (body.name !== undefined) updateData['name'] = body.name;
    if (body.maxStudents !== undefined) updateData['max_students'] = body.maxStudents;
    if (body.nextClassId !== undefined) updateData['next_class_id'] = body.nextClassId;
    if (body.gradeLevels !== undefined) updateData['grade_levels'] = [...new Set(body.gradeLevels)];
    // 這裡只開得了班；送 false 的是本來就停用的班，不用寫
    if (body.isActive) updateData['is_active'] = true;
    if (body.usesContactBook !== undefined) updateData['uses_contact_book'] = body.usesContactBook;
    if (body.isRecommended !== undefined) updateData['is_recommended'] = body.isRecommended;
    if (body.isPublicEnrollment !== undefined) {
      updateData['is_public_enrollment'] = body.isPublicEnrollment;
    }
    if (body.isTrialOpen !== undefined) updateData['is_trial_open'] = body.isTrialOpen;
    if (body.startDate !== undefined) updateData['start_date'] = body.startDate;
    if (body.endDate !== undefined) updateData['end_date'] = body.endDate;

    let update = inOrg(supabase.from('classes').update(updateData).eq('id', id), orgId);
    // 讀完到寫入之間有人辦了提前結束：照寫會把結束日蓋回去，所以再比一次
    if (body.endDate !== undefined) {
      update = endBefore ? update.eq('end_date', endBefore) : update.is('end_date', null);
    }
    const { data, error } = await update
      .select('*, courses(name, grade_levels, subjects(id, name)), campuses(name)')
      .maybeSingle();

    if (!error && !data && body.endDate !== undefined) {
      return c.json(
        { error: '這班的結束日剛剛被改過，請重新整理後再存', code: 'CLASS_CHANGED' },
        409,
      );
    }
    if (error || !data) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'class',
        resourceId: id,
        resourceName: classAuditResourceName(data as Record<string, unknown>),
        action: 'update',
      },
      waitUntilFrom(c),
    );

    return c.json({ data: mapClass(data as Record<string, unknown>, {}) }, 200);
  },
);

// PATCH /api/classes/:id/toggle-active
app.openapi(
  createRoute({
    method: 'patch',
    path: '/{id}/toggle-active',
    tags: ['Classes'],
    summary: '恢復開班（停用走 `POST /{id}/end`，#3522）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: ClassSchema }) } },
      },
      404: {
        description: '不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '要把開班中的班停用：走 `POST /{id}/end`（#3522）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');

    // 別 org 的 id 跟不存在一樣回 404（c1，#966 B2）
    const current = await findInOrg(supabase, 'classes', orgId, id, 'is_active');

    if (!current) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }
    if (current['is_active']) return c.json(CLASS_END_REQUIRED, 409);

    const { data, error } = await inOrg(
      supabase.from('classes').update({ is_active: true, updated_by: userId }).eq('id', id),
      orgId,
    )
      .select('*, courses(name, grade_levels, subjects(id, name)), campuses(name)')
      .single();

    if (error || !data) {
      return c.json({ error: '更新失敗', code: 'UPDATE_FAILED' }, 404);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'class',
        resourceId: id,
        resourceName: classAuditResourceName(data as Record<string, unknown>),
        action: 'toggle_active',
        details: { isActive: true },
      },
      waitUntilFrom(c),
    );

    return c.json({ data: mapClass(data as Record<string, unknown>, {}) }, 200);
  },
);

// DELETE /api/classes/:id
app.openapi(
  createRoute({
    method: 'delete',
    path: '/{id}',
    tags: ['Classes'],
    summary: '刪除班級（無過去課堂、堂數包、帳單才可刪）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ success: z.boolean() }) } },
      },
      404: {
        description: '不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '已有過去課堂、堂數包或帳單明細（HAS_INVOICE_ITEMS），無法刪除',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: {
        description: '交易失敗 —— 什麼都沒刪（fail closed）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');

    // 刪之前先讀（稽核要名字），同時是 org 範圍的存在檢查 —— 排在所有守門查詢之前，
    // 否則別 org 的 id 會先拿到 409，等於告訴對方「這個班有歷史課堂」（c1，#966 B2）
    const existing = await findInOrg(
      supabase,
      'classes',
      orgId,
      id,
      'name, campus_id, courses(name), campuses(name)',
    );
    if (!existing) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    // 範圍、守門、刪除全在同一個交易裡（#1652，見 lib/class-delete.ts）。上面那次讀只為了稽核的名字，
    // 不是權威 —— 交易裡會用 FOR UPDATE 重做 org／分校範圍判斷。
    const result = await deleteClassesForRequest(c, [id], 'abort');
    if ('http' in result) {
      if (result.http === 404) return c.json(result.body, 404);
      if (result.http === 409) return c.json(result.body, 409);
      return c.json(result.body, 500);
    }
    if (result.pastSessionIds.length > 0) {
      return c.json(
        { error: '此班級已有歷史課堂記錄，無法刪除，請改為停用', code: 'HAS_PAST_SESSIONS' },
        409,
      );
    }
    if (result.sessionPackIds.length > 0) {
      return c.json(
        { error: '此班級已有學生購買堂數包，無法刪除，請改為停用', code: 'HAS_SESSION_PACK' },
        409,
      );
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'class',
        resourceId: id,
        resourceName: classAuditResourceName(existing),
        action: 'delete',
        // 刪完 trigger 反查不到（#2496）：刪前讀的那一列就有分校
        campusIds: [existing['campus_id'] as string],
      },
      waitUntilFrom(c),
    );

    return c.json({ success: true }, 200);
  },
);

// POST /api/classes/:id/schedules
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/schedules',
    tags: ['Classes'],
    summary: '新增上課時間',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: CreateScheduleSchema } } },
    },
    responses: {
      201: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: ScheduleSchema }) } },
      },
      400: {
        description: '驗證錯誤',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '班級不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '時段重複，或教室不在這個班級的分校（CLASSROOM_CAMPUS_MISMATCH）',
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

    // `schedules` 沒有 org_id 欄位，要驗的是父班級屬於本 org（c1，#966 B2）
    const cls = await findInOrg(
      supabase,
      'classes',
      orgId,
      id,
      'name, campus_id, start_date, courses(name), campuses(name)',
    );
    if (!cls) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    // 指名的老師要屬於本 org（c1，#966 B5a）。任課資格（分校／科目）是 #854 的另一題，不在這裡
    if (body.teacherId && !(await findInOrg(supabase, 'staff', orgId, body.teacherId))) {
      return c.json({ error: '老師不存在', code: 'TEACHER_NOT_FOUND' }, 404);
    }
    if (body.classroomId) {
      const problem = await classroomProblem(
        supabase,
        orgId,
        (cls['campus_id'] as string | null) ?? null,
        body.classroomId,
      );
      if (problem) return c.json({ error: problem.error, code: problem.code }, problem.status);
    }

    const { data, error } = await supabase
      .from('schedules')
      .insert({
        class_id: id,
        weekday: body.weekday,
        start_time: body.startTime,
        end_time: body.endTime,
        teacher_id: body.teacherId ?? null,
        // #1100 #22：沒帶＝班級開課日（同 migration 對既有時段的回填），沒開課日＝今天
        effective_from:
          body.effectiveFrom ??
          (cls['start_date'] as string | null) ??
          getCurrentTaipeiDateString(),
        effective_to: body.effectiveTo ?? null,
        classroom_id: body.classroomId ?? null,
      })
      .select('*, staff(display_name), classrooms(name)')
      .single();

    if (error) {
      // 23505：舊的唯一鍵；23P01：#1100 #22 換成的排除約束（同時段生效區間重疊）
      if (error.code === '23505' || error.code === '23P01') {
        return c.json({ error: '此時段已存在', code: 'DUPLICATE' }, 409);
      }
      if (error.code === '23514') {
        return c.json({ error: '結束日不能早於生效日', code: 'INVALID_RANGE' }, 400);
      }
      return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'class',
        resourceId: id,
        resourceName: classAuditResourceName(cls),
        action: 'add_schedule',
        details: {
          weekday: body.weekday,
          startTime: body.startTime,
          endTime: body.endTime,
          classroomId: body.classroomId ?? null,
        },
      },
      waitUntilFrom(c),
    );

    return c.json({ data: mapSchedule(data as Record<string, unknown>) }, 201);
  },
);

// PUT /api/classes/:id/schedules/:sid
app.openapi(
  createRoute({
    method: 'put',
    path: '/{id}/schedules/{sid}',
    tags: ['Classes'],
    summary: '更新上課時間',
    request: {
      params: z.object({ id: DbUuidSchema, sid: DbUuidSchema }),
      body: { content: { 'application/json': { schema: CreateScheduleSchema.partial() } } },
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: ScheduleSchema }) } },
      },
      400: {
        description: 'DB 錯誤',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description:
          '這位老師未被指派到本分校或科目（#854，跟代課同一個錯誤碼）；或教室不在這個班級的分校（CLASSROOM_CAMPUS_MISMATCH，#1796）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id, sid } = c.req.valid('param');
    const body = c.req.valid('json');

    // `schedules` 沒有 org_id 欄位，要驗的是父班級屬於本 org（c1，#966 B2）
    const cls = await findInOrg(supabase, 'classes', orgId, id, 'campus_id');
    if (!cls) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    /**
     * **#854：排課指定任課老師要驗分校與科目，跟代課同一個判準、同一個錯誤碼。**
     *
     * 原本這裡完全不驗，而代課（409）與批次指派（skip）都驗 —— 三處讀同一張表、一處漏。
     * 後果：A 校老師被排進 B 校的課，**那堂課從此找不到代課老師**，而畫面上一切正常。
     *
     * ⚠️ **只在 `teacherId` 真的變動時驗。** 前端的排課對話框把既有 `teacherId`
     * 原封不動送回來（它的老師下拉在 D4 已被移除），所以「改個上課時間」也會帶著舊老師。
     * 不分變動與否一律驗的話，**歷史資料裡任何一筆不合格的排課會從此無法編輯**
     * —— 那不是擋，那是鎖死（#854 的邊界「既有已排的不回溯」真正的含意）。
     */
    const { data: existingSchedule } = await supabase
      .from('schedules')
      .select('id, class_id, teacher_id, classroom_id')
      .eq('id', sid)
      .eq('class_id', id)
      .maybeSingle();

    const nextTeacherId = body.teacherId;
    const teacherChanged =
      nextTeacherId !== undefined &&
      nextTeacherId !== ((existingSchedule?.['teacher_id'] as string | null) ?? null);

    // `null` 是取消指派 —— 沒有人要驗資格
    if (teacherChanged && nextTeacherId) {
      const problem = await teacherEligibilityProblem(supabase, orgId, id, nextTeacherId);
      if (problem) return c.json({ error: problem.error, code: problem.code }, problem.status);
    }

    // 教室同老師：**只在真的換了才驗**。前端把既有 classroomId 原封送回，班級後來換了分校的話，
    // 一律驗會讓那筆時段從此改不動（同上面 #854 的理由）；null 是改回不指定，不用驗
    const classroomChanged =
      body.classroomId !== undefined &&
      body.classroomId !== ((existingSchedule?.['classroom_id'] as string | null) ?? null);
    if (classroomChanged && body.classroomId) {
      const problem = await classroomProblem(
        supabase,
        orgId,
        (cls['campus_id'] as string | null) ?? null,
        body.classroomId,
      );
      if (problem) return c.json({ error: problem.error, code: problem.code }, problem.status);
    }

    const updateData: Record<string, unknown> = {};
    if (body.weekday !== undefined) updateData['weekday'] = body.weekday;
    if (body.startTime !== undefined) updateData['start_time'] = body.startTime;
    if (body.endTime !== undefined) updateData['end_time'] = body.endTime;
    if (body.teacherId !== undefined) updateData['teacher_id'] = body.teacherId;
    if (body.effectiveFrom !== undefined) updateData['effective_from'] = body.effectiveFrom;
    if (body.effectiveTo !== undefined) updateData['effective_to'] = body.effectiveTo;
    if (body.classroomId !== undefined) updateData['classroom_id'] = body.classroomId;

    const { data, error } = await supabase
      .from('schedules')
      .update(updateData)
      .eq('id', sid)
      .eq('class_id', id)
      .select('*, staff(display_name), classrooms(name)')
      .single();

    // 改了生效日／時間後跟同時段的另一段重疊（#1100 #22）
    if (error?.code === '23505' || error?.code === '23P01') {
      return c.json({ error: '此時段已存在', code: 'DUPLICATE' }, 409);
    }
    if (error?.code === '23514') {
      return c.json({ error: '結束日不能早於生效日', code: 'INVALID_RANGE' }, 400);
    }
    if (error || !data) {
      return c.json({ error: '時段不存在', code: 'NOT_FOUND' }, 404);
    }

    return c.json({ data: mapSchedule(data as Record<string, unknown>) }, 200);
  },
);

// POST /api/classes/:id/schedules/:sid/split
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/schedules/{sid}/split',
    tags: ['Classes'],
    summary: '從某日起改時段（舊時段止於前一天、新時段從這天起；dryRun 只預覽）',
    request: {
      params: z.object({ id: DbUuidSchema, sid: DbUuidSchema }),
      body: { content: { 'application/json': { schema: SplitScheduleSchema } } },
    },
    responses: {
      200: {
        description: '成功（dryRun 時什麼都沒寫）',
        content: { 'application/json': { schema: z.object({ data: SplitScheduleResultSchema }) } },
      },
      400: {
        description: '生效日早於今天，或不在舊時段的區間內（INVALID_DATE）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '班級或時段不存在（含分校範圍外）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description:
          '新時段跟同班同星期同開始時間的另一段重疊（DUPLICATE）；老師資格不符（TEACHER_NOT_ELIGIBLE）；教室不在本分校',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: {
        description: '交易失敗，整筆已回滾',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id, sid } = c.req.valid('param');
    const body = c.req.valid('json');

    // 過去的課堂不跟著改：今天以前的歷史留在舊時段
    if (body.fromDate < getCurrentTaipeiDateString()) {
      return c.json({ error: '生效日不能早於今天', code: 'INVALID_DATE' }, 400);
    }

    // 交易外的讀取只拿來驗資格與寫稽核；範圍與區間在交易裡重做（pg-pool-writes 規則 4）
    const { data: existing } = await supabase
      .from('schedules')
      .select(
        'teacher_id, classroom_id, classes!inner(name, campus_id, org_id, courses(name), campuses(name))',
      )
      .eq('id', sid)
      .eq('class_id', id)
      .eq('classes.org_id', orgId)
      .maybeSingle();
    if (!existing) return c.json({ error: '時段不存在', code: 'NOT_FOUND' }, 404);
    const cls = existing['classes'] as unknown as Record<string, unknown>;

    // 老師、教室：同 PUT，只在真的換了才驗（#854、#1796）
    if (body.teacherId && body.teacherId !== existing['teacher_id']) {
      if (!(await findInOrg(supabase, 'staff', orgId, body.teacherId))) {
        return c.json({ error: '老師不存在', code: 'TEACHER_NOT_FOUND' }, 404);
      }
      const problem = await teacherEligibilityProblem(supabase, orgId, id, body.teacherId);
      if (problem) return c.json({ error: problem.error, code: problem.code }, problem.status);
    }
    if (body.classroomId && body.classroomId !== existing['classroom_id']) {
      const problem = await classroomProblem(
        supabase,
        orgId,
        (cls['campus_id'] as string | null) ?? null,
        body.classroomId,
      );
      if (problem) return c.json({ error: problem.error, code: problem.code }, problem.status);
    }

    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '改時段失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    let result: ScheduleSplitOutcome;
    try {
      result = await splitSchedule(pool, {
        orgId,
        classId: id,
        scheduleId: sid,
        scope: getCampusScope(c),
        fromDate: body.fromDate,
        weekday: body.weekday,
        startTime: body.startTime,
        endTime: body.endTime,
        teacherId: body.teacherId,
        classroomId: body.classroomId,
        createdBy: userId ?? null,
        excludeDates: body.excludeDates,
        dryRun: body.dryRun ?? false,
      });
    } catch (err) {
      console.error('[classes] split schedule transaction failed:', err);
      return c.json({ error: '改時段失敗', code: 'DB_ERROR' }, 500);
    }

    switch (result.status) {
      case 'not-found':
        return c.json({ error: '時段不存在', code: 'NOT_FOUND' }, 404);
      case 'invalid-date':
        return c.json(
          {
            error: `生效日要晚於 ${result.effectiveFrom}${result.effectiveTo ? `、不晚於 ${result.effectiveTo}` : ''}`,
            code: 'INVALID_DATE',
          },
          400,
        );
      case 'overlap':
        return c.json({ error: '這個時段在那段期間已經有了', code: 'DUPLICATE' }, 409);
    }

    let newSchedule: ReturnType<typeof mapSchedule> | null = null;
    if (!result.dryRun) {
      const { data } = await supabase
        .from('schedules')
        .select('*, staff(display_name), classrooms(name)')
        .eq('id', result.newScheduleId)
        .single();
      newSchedule = data ? mapSchedule(data as Record<string, unknown>) : null;

      await queueLeavesOnSessions(c, result.createdIds); // 重產的堂可能落在假裡（#3307）

      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'class',
          resourceId: id,
          resourceName: classAuditResourceName(cls),
          action: 'split_schedule',
          details: {
            fromScheduleId: sid,
            toScheduleId: result.newScheduleId,
            fromDate: body.fromDate,
            weekday: body.weekday,
            startTime: body.startTime,
            endTime: body.endTime,
            removedSessions: result.removedCount,
            createdSessions: result.createdCount,
            keptSessions: result.kept.length,
          },
        },
        waitUntilFrom(c),
      );
    }

    return c.json(
      {
        data: {
          dryRun: result.dryRun,
          newSchedule,
          removedCount: result.removedCount,
          createdCount: result.createdCount,
          dates: [...result.dates],
          kept: result.kept,
        },
      },
      200,
    );
  },
);

// DELETE /api/classes/:id/schedules/:sid
app.openapi(
  createRoute({
    method: 'delete',
    path: '/{id}/schedules/{sid}',
    tags: ['Classes'],
    summary: '刪除上課時間',
    request: { params: z.object({ id: DbUuidSchema, sid: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ success: z.boolean() }) } },
      },
      404: {
        description: '不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id, sid } = c.req.valid('param');

    // `schedules` 沒有 org_id 欄位，要驗的是父班級屬於本 org（c1，#966 B2）
    const cls = await findInOrg(
      supabase,
      'classes',
      orgId,
      id,
      'name, courses(name), campuses(name)',
    );
    if (!cls) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    const { error } = await supabase.from('schedules').delete().eq('id', sid).eq('class_id', id);

    if (error) {
      return c.json({ error: '時段不存在', code: 'NOT_FOUND' }, 404);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'class',
        resourceId: id,
        resourceName: classAuditResourceName(cls),
        action: 'delete_schedule',
      },
      waitUntilFrom(c),
    );

    return c.json({ success: true }, 200);
  },
);

// GET /api/classes/:id/sessions/preview
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/sessions/preview',
    tags: ['Classes'],
    summary: '預覽將產生的課堂',
    request: {
      params: z.object({ id: DbUuidSchema }),
      query: z.object({
        from: z.string().date(),
        to: z.string().date(),
        excludeDates: z.string().optional(),
        includeUnassigned: z.string().optional(),
      }),
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': { schema: z.object({ data: z.array(SessionPreviewSchema) }) },
        },
      },
      404: {
        description: '班級不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '班級或課程已停用',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      400: {
        description: '參數錯誤',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');
    const { from, to, excludeDates, includeUnassigned } = c.req.valid('query');

    const fromDate = new Date(from);
    const toDate = new Date(to);

    if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime()) || fromDate > toDate) {
      return c.json({ error: '無效日期格式', code: 'INVALID_DATE' }, 400);
    }

    const includeUnassignedValue = includeUnassigned !== 'false';
    const excludeSet = new Set(excludeDates ? excludeDates.split(',').filter(Boolean) : []);

    const { data: cls, error: clsError } = await supabase
      .from('classes')
      .select('id, is_active, end_date, courses(id, is_active)')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (clsError) {
      return c.json({ error: clsError.message, code: 'DB_ERROR' }, 500);
    }
    if (!cls) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }
    // 已結束的班不再產生課堂（#3413）；要繼續開先把班重新打開
    const endDate = cls.end_date as string | null;
    if (endDate && isClassEnded(endDate, getCurrentTaipeiDateString())) {
      return c.json(classEndedError(endDate), 400);
    }
    if (!(cls.is_active as boolean)) {
      return c.json({ error: '班級已停用，無法新增未來課程排程', code: 'CLASS_INACTIVE' }, 409);
    }
    const linkedCourseRaw = cls.courses as
      | { id?: string; is_active?: boolean | null }
      | Array<{ id?: string; is_active?: boolean | null }>
      | null;
    const linkedCourse = Array.isArray(linkedCourseRaw) ? linkedCourseRaw[0] : linkedCourseRaw;
    if (linkedCourse && linkedCourse.is_active === false) {
      return c.json({ error: '課程已停用，無法新增未來課程排程', code: 'COURSE_INACTIVE' }, 409);
    }

    const { data: schedules } = await supabase
      .from('schedules')
      .select('*, staff(display_name)')
      .eq('class_id', id);

    if (!schedules || schedules.length === 0) {
      return c.json({ data: [] }, 200);
    }

    const { data: existingSessions } = await supabase
      .from('sessions')
      .select('session_date, start_time')
      .eq('class_id', id)
      .gte('session_date', from)
      .lte('session_date', to);

    const existingSet = new Set(
      (existingSessions || []).map(
        (s: { session_date: string; start_time: string }) =>
          `${s.session_date}|${normalizeTime(s.start_time)}`,
      ),
    );

    const plan = buildSessionGenerationPlan({
      orgId: c.get('orgId'),
      classId: id,
      from,
      to,
      includeUnassigned: includeUnassignedValue,
      schedules: (schedules || []).map((schedule) => ({
        id: schedule.id as string,
        weekday: schedule.weekday as number,
        startTime: schedule.start_time as string,
        endTime: schedule.end_time as string,
        teacherId: (schedule.teacher_id as string | null) ?? null,
        teacherName: (schedule.staff as { display_name: string } | null)?.display_name,
        effectiveFrom: schedule.effective_from as string,
        effectiveTo: (schedule.effective_to as string | null) ?? null,
      })),
      existingKeys: existingSet,
      excludeDates: excludeSet,
    });

    return c.json({ data: plan.preview }, 200);
  },
);

// GET /api/classes/:id/school-calendar
/**
 * 產生課堂的學校行事曆疊圖（#1160 PR4 用）：這班**在讀**（active／pending_payment）學生的學校、
 * 在區間內（重疊即列）的行事曆，每筆帶該校在這班有幾位學生。只標示、不自動排除（內文：自動避開之後再談）。
 * `meta.studentCount` 給前端判斷「這班還沒有學生」（gate Q3 (a)：不疊、寫原因）。
 * 分校範圍由上面的 `/:id/*` 守門擋（GET 範圍外回 404）。
 */
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/school-calendar',
    tags: ['Classes'],
    summary: '這班學生的學校在區間內的行事曆',
    request: {
      params: z.object({ id: DbUuidSchema }),
      query: z.object({ from: z.string().date(), to: z.string().date() }),
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(
                z.object({
                  kind: z.string(),
                  startDate: z.string(),
                  endDate: z.string(),
                  note: z.string().nullable(),
                  schoolId: z.string(),
                  schoolName: z.string(),
                  studentCount: z.number().int(),
                }),
              ),
              meta: z.object({ studentCount: z.number().int() }),
            }),
          },
        },
      },
      404: { description: '班級不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const orgId = c.get('orgId');
    const supabase = c.get('supabase');
    const { id } = c.req.valid('param');
    const { from, to } = c.req.valid('query');

    const cls = await supabase
      .from('classes')
      .select('id')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();
    if (cls.error) return c.json({ error: cls.error.message, code: 'DB_ERROR' }, 500);
    if (!cls.data) return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);

    const enrolled = await supabase
      .from('enrollments')
      .select('student_id, students!inner(school_id)')
      .eq('org_id', orgId)
      .eq('class_id', id)
      .in('status', ['active', 'pending_payment']);
    if (enrolled.error) return c.json({ error: enrolled.error.message, code: 'DB_ERROR' }, 500);

    // 每校幾位「不同的」學生（同一位學生兩筆報名只算一次）
    const studentsBySchool = new Map<string, Set<string>>();
    const students = new Set<string>();
    for (const row of (enrolled.data ?? []) as unknown as Array<{
      student_id: string;
      students: { school_id: string | null } | null;
    }>) {
      students.add(row.student_id);
      const school = row.students?.school_id;
      if (!school) continue;
      if (!studentsBySchool.has(school)) studentsBySchool.set(school, new Set());
      studentsBySchool.get(school)!.add(row.student_id);
    }
    const meta = { studentCount: students.size };
    if (studentsBySchool.size === 0) return c.json({ data: [], meta }, 200);

    const events = await supabase
      .from('school_calendar_events')
      .select('kind, start_date, end_date, note, school_id, schools(name)')
      .eq('org_id', orgId)
      .in('school_id', [...studentsBySchool.keys()])
      .lte('start_date', to)
      .gte('end_date', from)
      .order('start_date', { ascending: true });
    if (events.error) return c.json({ error: events.error.message, code: 'DB_ERROR' }, 500);

    return c.json(
      {
        data: (
          (events.data ?? []) as unknown as Array<{
            kind: string;
            start_date: string;
            end_date: string;
            note: string | null;
            school_id: string;
            schools: { name: string } | null;
          }>
        ).map((e) => ({
          kind: e.kind,
          startDate: e.start_date,
          endDate: e.end_date,
          note: e.note,
          schoolId: e.school_id,
          schoolName: e.schools?.name ?? '',
          studentCount: studentsBySchool.get(e.school_id)?.size ?? 0,
        })),
        meta,
      },
      200,
    );
  },
);

// POST /api/classes/:id/sessions/generate
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/sessions/generate',
    tags: ['Classes'],
    summary: '批次建立課堂',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              from: z.string().date(),
              to: z.string().date(),
              excludeDates: z.array(z.string().date()).optional(),
              includeUnassigned: z.boolean().optional(),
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
            schema: GenerateSessionsResponseSchema,
          },
        },
      },
      404: {
        description: '班級不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '班級或課程已停用',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      400: {
        description: '參數錯誤',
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
    const { from, to, excludeDates, includeUnassigned } = c.req.valid('json');

    const fromDate = new Date(from);
    const toDate = new Date(to);

    if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime()) || fromDate > toDate) {
      return c.json({ error: '無效日期格式', code: 'INVALID_DATE' }, 400);
    }

    const excludeSet = new Set(excludeDates ?? []);
    const includeUnassignedValue = includeUnassigned ?? true;

    const { data: cls, error: clsError } = await supabase
      .from('classes')
      .select(
        'id, name, is_active, end_date, courses!course_id(id, name, is_active, campus:campuses!campus_id(name))',
      )
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (clsError) {
      return c.json({ error: clsError.message, code: 'DB_ERROR' }, 500);
    }
    if (!cls) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }
    // 已結束的班不再產生課堂（#3413）；要繼續開先把班重新打開
    const endDate = cls.end_date as string | null;
    if (endDate && isClassEnded(endDate, getCurrentTaipeiDateString())) {
      return c.json(classEndedError(endDate), 400);
    }
    if (!(cls.is_active as boolean)) {
      return c.json({ error: '班級已停用，無法新增未來課程排程', code: 'CLASS_INACTIVE' }, 409);
    }
    const linkedCourseRaw = cls.courses as
      | {
          id?: string;
          name?: string | null;
          is_active?: boolean | null;
          campus?: { name?: string | null } | Array<{ name?: string | null }> | null;
        }
      | Array<{
          id?: string;
          name?: string | null;
          is_active?: boolean | null;
          campus?: { name?: string | null } | Array<{ name?: string | null }> | null;
        }>
      | null;
    const linkedCourse = Array.isArray(linkedCourseRaw) ? linkedCourseRaw[0] : linkedCourseRaw;
    const linkedCampusRaw = linkedCourse?.campus;
    const linkedCampus = Array.isArray(linkedCampusRaw) ? linkedCampusRaw[0] : linkedCampusRaw;
    const courseName = linkedCourse?.name ?? null;
    const campusName = linkedCampus?.name ?? null;
    if (linkedCourse && linkedCourse.is_active === false) {
      return c.json({ error: '課程已停用，無法新增未來課程排程', code: 'COURSE_INACTIVE' }, 409);
    }

    const { data: schedules } = await supabase.from('schedules').select('*').eq('class_id', id);

    if (!schedules || schedules.length === 0) {
      return c.json(
        {
          createdAssigned: 0,
          createdUnassigned: 0,
          skippedExisting: 0,
          skippedNoTeacher: 0,
          totalPlanned: 0,
        },
        200,
      );
    }

    const { data: existingSessions } = await supabase
      .from('sessions')
      .select('session_date, start_time')
      .eq('class_id', id)
      .gte('session_date', from)
      .lte('session_date', to);

    const existingSet = new Set(
      (existingSessions || []).map(
        (s: { session_date: string; start_time: string }) =>
          `${s.session_date}|${normalizeTime(s.start_time)}`,
      ),
    );

    const plan = buildSessionGenerationPlan({
      orgId,
      classId: id,
      createdBy: userId,
      from,
      to,
      includeUnassigned: includeUnassignedValue,
      schedules: schedules.map((schedule) => ({
        id: schedule.id as string,
        weekday: schedule.weekday as number,
        startTime: schedule.start_time as string,
        endTime: schedule.end_time as string,
        teacherId: (schedule.teacher_id as string | null) ?? null,
        effectiveFrom: schedule.effective_from as string,
        effectiveTo: (schedule.effective_to as string | null) ?? null,
      })),
      existingKeys: existingSet,
      excludeDates: excludeSet,
    });

    // 課已經排到哪一天（#3404）：只往後推。全部排除、一堂都沒建也要記；寫失敗回錯，再按一次不會重複建課。
    // 沒老師又沒勾「也建立」的時段這次沒排，不算
    const through = coveredThrough(
      schedules.filter((s) => s.teacher_id || includeUnassignedValue).map(scheduleRangeOf),
      from,
      to,
    );
    const saveThrough = async () =>
      through === null
        ? null
        : (
            await supabase
              .from('classes')
              .update({ sessions_through: through })
              .eq('id', id)
              .eq('org_id', orgId)
              .or(`sessions_through.is.null,sessions_through.lt.${through}`)
          ).error;

    if (plan.toInsert.length === 0) {
      const throughError = await saveThrough();
      if (throughError) return c.json({ error: throughError.message, code: 'DB_ERROR' }, 500);
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'session',
          action: 'generate_sessions',
          resourceName: formatAuditClassResourceName({
            className: (cls.name as string | null | undefined) ?? null,
            courseName,
            campusName,
          }),
          details: { from, to, created: 0 },
        },
        waitUntilFrom(c),
      );

      return c.json(plan.summary, 200);
    }

    // upsert with ignoreDuplicates to skip existing sessions
    const { data: inserted, error } = await supabase
      .from('sessions')
      .upsert(plan.toInsert, {
        onConflict: 'class_id,session_date,start_time',
        ignoreDuplicates: true,
      })
      .select('id, assignment_status');

    if (error) {
      return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
    }
    const throughError = await saveThrough();

    const insertedRows = inserted ?? [];
    const createdAssigned = insertedRows.filter(
      (row) => row.assignment_status === 'assigned',
    ).length;
    const createdUnassigned = insertedRows.filter(
      (row) => row.assignment_status === 'unassigned',
    ).length;
    const raceConditionSkipped = plan.toInsert.length - insertedRows.length;

    // 產生課堂不發課務異動，但可能落在已經請好的假裡（#3307）
    await queueLeavesOnSessions(
      c,
      insertedRows.map((row) => row.id as string),
    );
    // 課已經建了：請假通知照發，再回錯請他重按
    if (throughError) return c.json({ error: throughError.message, code: 'DB_ERROR' }, 500);

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'session',
        action: 'generate_sessions',
        resourceName: formatAuditClassResourceName({
          className: (cls.name as string | null | undefined) ?? null,
          courseName,
          campusName,
        }),
        details: { from, to, createdAssigned, createdUnassigned },
      },
      waitUntilFrom(c),
    );

    return c.json(
      {
        createdAssigned,
        createdUnassigned,
        skippedExisting: plan.summary.skippedExisting + raceConditionSkipped,
        skippedNoTeacher: plan.summary.skippedNoTeacher,
        totalPlanned: plan.summary.totalPlanned,
      },
      200,
    );
  },
);

// PATCH /api/classes/:id/sessions/batch-assign-teacher
app.openapi(
  createRoute({
    method: 'patch',
    path: '/{id}/sessions/batch-assign-teacher',
    tags: ['Classes'],
    summary: '批次指派班級課堂老師（單班級）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: BatchAssignBodySchema } } },
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              updated: z.number(),
              skippedConflicts: z.number(),
              skippedNotEligible: z.number(),
              conflicts: z.array(BatchAssignConflictSchema),
              dryRun: z.boolean(),
            }),
          },
        },
      },
      404: {
        description: '班級不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '教師時段衝突（strict 模式）',
        content: {
          'application/json': {
            schema: z.object({
              error: z.string(),
              code: z.string(),
              updated: z.number(),
              skippedConflicts: z.number(),
              skippedNotEligible: z.number(),
              conflicts: z.array(BatchAssignConflictSchema),
              dryRun: z.boolean(),
            }),
          },
        },
      },
      400: {
        description: '參數或資料錯誤',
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

    const fromDate = new Date(body.from);
    const toDate = new Date(body.to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate > toDate) {
      return c.json({ error: '無效日期格式', code: 'INVALID_DATE_RANGE' }, 400);
    }

    const weekdaySet = new Set(body.weekday ?? []);
    const timeRanges = (body.timeRanges ?? []).map((range) => ({
      startTime: normalizeTime(range.startTime),
      endTime: normalizeTime(range.endTime),
    }));

    const { data: cls } = await supabase
      .from('classes')
      .select('id, name, courses(name), campuses(name)')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (!cls) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    // 指名的老師要屬於本 org（c1，#966 B5a）
    if (!(await findInOrg(supabase, 'staff', orgId, body.toTeacherId))) {
      return c.json({ error: '老師不存在', code: 'TEACHER_NOT_FOUND' }, 404);
    }

    const { data: classSessions, error: classSessionsError } = await supabase
      .from('sessions')
      .select('id, session_date, start_time, end_time, status, assignment_status, teacher_id')
      .eq('org_id', orgId)
      .eq('class_id', id)
      .gte('session_date', body.from)
      .lte('session_date', body.to);

    if (classSessionsError) {
      return c.json({ error: classSessionsError.message, code: 'DB_ERROR' }, 500);
    }

    const filteredSessions = (classSessions || []).filter((session) => {
      const sessionDate = session.session_date as string;
      const sessionStart = normalizeTime(session.start_time as string);
      const sessionEnd = normalizeTime(session.end_time as string);

      if (weekdaySet.size > 0 && !weekdaySet.has(toWeekdayFromString(sessionDate))) {
        return false;
      }

      if (timeRanges.length === 0) return true;
      return timeRanges.some((range) =>
        isTimeOverlap(sessionStart, sessionEnd, range.startTime, range.endTime),
      );
    });

    const { data: teacherBusySessions, error: teacherBusyError } = await supabase
      .from('sessions')
      .select('id, session_date, start_time, end_time')
      .eq('org_id', orgId)
      .eq('teacher_id', body.toTeacherId)
      .in('status', OCCUPYING_SESSION_STATUSES)
      .gte('session_date', body.from)
      .lte('session_date', body.to);

    if (teacherBusyError) {
      return c.json({ error: teacherBusyError.message, code: 'DB_ERROR' }, 500);
    }

    const mode = body.mode as BatchAssignMode;
    const dryRun = body.dryRun ?? false;
    const includeAssigned = body.includeAssigned ?? false;

    // Inline planBatchAssign logic
    const targetSessions = filteredSessions.map((session) => ({
      id: session.id as string,
      sessionDate: session.session_date as string,
      startTime: normalizeTime(session.start_time as string),
      endTime: normalizeTime(session.end_time as string),
      status: session.status as 'scheduled' | 'completed' | 'cancelled',
      assignmentStatus:
        (session.assignment_status as 'assigned' | 'unassigned' | null) ??
        deriveAssignmentStatus((session.teacher_id as string | null) ?? null),
    }));
    const teacherBusySlots = (teacherBusySessions || []).map((session) => ({
      sessionId: session.id as string,
      sessionDate: session.session_date as string,
      startTime: normalizeTime(session.start_time as string),
      endTime: normalizeTime(session.end_time as string),
    }));

    const updatedIds: string[] = [];
    const conflicts: BatchAssignConflict[] = [];
    let skippedNotEligible = 0;
    const conflictSessionIds = new Set<string>();

    for (const session of targetSessions) {
      const eligible =
        session.status === 'scheduled' &&
        (session.assignmentStatus === 'unassigned' || includeAssigned);
      if (!eligible) {
        skippedNotEligible += 1;
        continue;
      }

      if (mode === 'force') {
        updatedIds.push(session.id);
        continue;
      }

      const sessionConflicts = teacherBusySlots.filter(
        (busy) =>
          busy.sessionDate === session.sessionDate &&
          busy.sessionId !== session.id &&
          isTimeOverlap(session.startTime, session.endTime, busy.startTime, busy.endTime),
      );

      if (sessionConflicts.length > 0) {
        conflictSessionIds.add(session.id);
        for (const conflict of sessionConflicts) {
          conflicts.push({
            sessionId: session.id,
            sessionDate: session.sessionDate,
            startTime: session.startTime,
            endTime: session.endTime,
            conflictWithSessionId: conflict.sessionId,
          });
        }
        continue;
      }

      updatedIds.push(session.id);
    }

    let plan: BatchAssignPlanOutput;
    if (mode === 'strict' && conflicts.length > 0) {
      plan = {
        updatedIds: [],
        skippedConflicts: conflictSessionIds.size,
        skippedNotEligible,
        conflicts,
      };
    } else {
      plan = {
        updatedIds,
        skippedConflicts: conflictSessionIds.size,
        skippedNotEligible,
        conflicts,
      };
    }

    if (!dryRun && mode === 'strict' && plan.conflicts.length > 0) {
      return c.json(
        {
          error: '老師時段衝突，未執行更新',
          code: 'TEACHER_CONFLICT',
          updated: 0,
          skippedConflicts: plan.skippedConflicts,
          skippedNotEligible: plan.skippedNotEligible,
          conflicts: plan.conflicts,
          dryRun: false,
        },
        409,
      );
    }

    if (!dryRun && plan.updatedIds.length > 0) {
      const { error: updateError } = await inOrg(
        supabase
          .from('sessions')
          .update({ teacher_id: body.toTeacherId, assignment_status: 'assigned' })
          .in('id', plan.updatedIds),
        orgId,
      );

      if (updateError) {
        return c.json({ error: updateError.message, code: 'DB_ERROR' }, 500);
      }

      // #1693：這支不寫流水，通知照樣發（Q3）；原老師與新老師都收
      const batchId = crypto.randomUUID();
      const previousTeacher = new Map(
        (classSessions ?? []).map((s) => [s.id as string, (s.teacher_id as string | null) ?? null]),
      );
      await queueScheduleChangeNotice(
        c,
        plan.updatedIds.map((sessionId) => ({
          session_id: sessionId,
          change_type: 'assign_teacher' as const,
          batch_id: batchId,
          original_teacher_id: previousTeacher.get(sessionId) ?? null,
          substitute_teacher_id: body.toTeacherId,
        })),
      );

      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'class',
          resourceId: id,
          resourceName: classAuditResourceName(cls as Record<string, unknown>),
          action: 'batch_assign_teacher',
          details: {
            from: body.from,
            to: body.to,
            mode,
            updated: plan.updatedIds.length,
            skippedConflicts: plan.skippedConflicts,
            skippedNotEligible: plan.skippedNotEligible,
          },
        },
        waitUntilFrom(c),
      );
    }

    return c.json(
      {
        updated: plan.updatedIds.length,
        skippedConflicts: plan.skippedConflicts,
        skippedNotEligible: plan.skippedNotEligible,
        conflicts: plan.conflicts,
        dryRun,
      },
      200,
    );
  },
);

// PATCH /api/classes/:id/sessions/batch-update-time
app.openapi(
  createRoute({
    method: 'patch',
    path: '/{id}/sessions/batch-update-time',
    tags: ['Classes'],
    summary: '批次修改課堂時間（固定略過衝突）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: BatchUpdateSessionTimeBodySchema } } },
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: BatchSessionActionResponseSchema } },
      },
      404: {
        description: '班級不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      400: {
        description: '參數或資料錯誤',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '同班同時段撞堂（整批已回滾）',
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

    const uniqueSessionIds = [...new Set(body.sessionIds)];
    const dryRun = body.dryRun ?? true;
    const newStartTime = normalizeTime(body.startTime);
    const newEndTime = normalizeTime(body.endTime);

    if (toMinutes(newStartTime) >= toMinutes(newEndTime)) {
      return c.json({ error: '開始時間需早於結束時間', code: 'INVALID_TIME_RANGE' }, 400);
    }

    const { data: cls } = await supabase
      .from('classes')
      .select('id, name, courses(name), campuses(name)')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (!cls) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    const { data: sessionRows, error: sessionRowsError } = await supabase
      .from('sessions')
      .select('id, session_date, start_time, end_time, status, teacher_id')
      .eq('org_id', orgId)
      .eq('class_id', id)
      .in('id', uniqueSessionIds);

    if (sessionRowsError) {
      return c.json({ error: sessionRowsError.message, code: 'DB_ERROR' }, 500);
    }

    const targetSessions = (sessionRows ?? []) as Array<{
      id: string;
      session_date: string;
      start_time: string;
      end_time: string;
      status: 'scheduled' | 'completed' | 'cancelled';
      teacher_id: string | null;
    }>;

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
    const targetTeacherIds = [
      ...new Set(
        targetSessions
          .map((session) => session.teacher_id)
          .filter((teacherId): teacherId is string => !!teacherId),
      ),
    ];

    const { data: classDateSessions, error: classDateSessionsError } = await supabase
      .from('sessions')
      .select('id, session_date, start_time, end_time, status, teacher_id')
      .eq('org_id', orgId)
      .eq('class_id', id)
      .in('status', OCCUPYING_SESSION_STATUSES)
      .in('session_date', targetDates);

    if (classDateSessionsError) {
      return c.json({ error: classDateSessionsError.message, code: 'DB_ERROR' }, 500);
    }

    const teacherDateSessionsResult =
      targetTeacherIds.length === 0
        ? { data: [], error: null }
        : await supabase
            .from('sessions')
            .select('id, session_date, start_time, end_time, status, teacher_id')
            .eq('org_id', orgId)
            .in('status', OCCUPYING_SESSION_STATUSES)
            .in('teacher_id', targetTeacherIds)
            .in('session_date', targetDates);

    if (teacherDateSessionsResult.error) {
      return c.json({ error: teacherDateSessionsResult.error.message, code: 'DB_ERROR' }, 500);
    }

    const classPeers = (classDateSessions ?? []) as Array<{
      id: string;
      session_date: string;
      start_time: string;
      end_time: string;
    }>;
    const teacherPeers = (teacherDateSessionsResult.data ?? []) as Array<{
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

    const conflicts: BatchSessionConflictItem[] = [];
    const processableIds: string[] = [];

    for (const target of targetSessions) {
      if (isSessionHeld({ ...toSlot(target), status: target.status }, attendance.of(target.id))) {
        conflicts.push({
          sessionId: target.id,
          sessionDate: target.session_date,
          reason: 'already_held',
          detail: '已上完並點過名，補課請另外加開',
        });
        continue;
      }

      // completed 但還沒下課的照樣能改（#3238，跟 `planBatchUpdateTime` 同一套）
      if (target.status === 'cancelled') {
        conflicts.push({
          sessionId: target.id,
          sessionDate: target.session_date,
          reason: 'status_not_editable',
          detail: '停課的課堂不能改',
        });
        continue;
      }

      const classConflict = classPeers.find(
        (peer) =>
          peer.id !== target.id &&
          peer.session_date === target.session_date &&
          isTimeOverlap(
            newStartTime,
            newEndTime,
            normalizeTime(peer.start_time),
            normalizeTime(peer.end_time),
          ),
      );

      if (classConflict) {
        conflicts.push({
          sessionId: target.id,
          sessionDate: target.session_date,
          reason: 'class_conflict',
          detail: '同班級於此時段已有課堂',
          conflictingSessionId: classConflict.id,
        });
        continue;
      }

      if (target.teacher_id) {
        const teacherConflict = teacherPeers.find(
          (peer) =>
            peer.id !== target.id &&
            peer.teacher_id === target.teacher_id &&
            peer.session_date === target.session_date &&
            isTimeOverlap(
              newStartTime,
              newEndTime,
              normalizeTime(peer.start_time),
              normalizeTime(peer.end_time),
            ),
        );

        if (teacherConflict) {
          conflicts.push({
            sessionId: target.id,
            sessionDate: target.session_date,
            reason: 'teacher_conflict',
            detail: '老師於此時段已有其他課堂',
            conflictingSessionId: teacherConflict.id,
          });
          continue;
        }
      }

      processableIds.push(target.id);
    }

    const missingCount = uniqueSessionIds.length - targetSessions.length;
    const updated = processableIds.length;
    const skipped = conflicts.length + missingCount;

    if (!dryRun && updated > 0) {
      const before = new Map(targetSessions.map((session) => [session.id, session]));

      const actorName = await loadDisplayName(supabase, orgId, userId);

      const batchId = crypto.randomUUID();
      const slots = targetSessions
        .filter((session) => processableIds.includes(session.id))
        .map(toSlot);
      try {
        // 改時間、請假重算、流水同一筆交易（#3238）
        await writeSessionBatch(getAuth(c).pool, orgId, {
          updates: [
            { ids: processableIds, set: { start_time: newStartTime, end_time: newEndTime } },
          ],
          moved: { recordedBy: userId, before: slots },
          changes: processableIds.map((sessionId) => ({
            org_id: orgId,
            session_id: sessionId,
            // #1195：原本沒寫 operation_source（DB 預設 single），/admin/changes 把整批記成一堆單堂
            operation_source: 'batch',
            batch_id: batchId,
            change_type: 'reschedule',
            // 原時段：家長課表寫「從幾點改來」、夜間要不要照推都靠它（#3399）
            original_session_date: before.get(sessionId)?.session_date ?? null,
            original_start_time: before.get(sessionId)?.start_time ?? null,
            original_end_time: before.get(sessionId)?.end_time ?? null,
            new_session_date: before.get(sessionId)?.session_date ?? null,
            new_start_time: newStartTime,
            new_end_time: newEndTime,
            reason: '批次改時間',
            created_by_name: actorName,
          })),
        });
      } catch (err) {
        console.error(
          '[classes/batch-update-time] 寫入失敗（已回滾）:',
          err instanceof Error ? err.message : err,
        );
        if ((err as { code?: string }).code === '23505') {
          return c.json({ error: '同班級於此時段已有課堂', code: 'CLASS_CONFLICT' }, 409);
        }
        return c.json({ error: '寫入失敗，課堂沒有更動', code: 'WRITE_FAILED' }, 500);
      }
      await backfillMovedSessions(
        supabase,
        orgId,
        slots.map((slot) => ({ id: slot.id, newDate: slot.sessionDate })),
      );

      // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
      await queueScheduleChangeNotice(
        c,
        processableIds.map((sessionId) => ({
          session_id: sessionId,
          change_type: 'reschedule' as const,
          batch_id: batchId,
        })),
      );

      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'class',
          resourceId: id,
          resourceName: classAuditResourceName(cls as Record<string, unknown>),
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
  },
);

// PATCH /api/classes/:id/sessions/batch-cancel
app.openapi(
  createRoute({
    method: 'patch',
    path: '/{id}/sessions/batch-cancel',
    tags: ['Classes'],
    summary: '批次停課（固定略過不可停課項目）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: BatchCancelSessionsBodySchema } } },
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: BatchSessionActionResponseSchema } },
      },
      404: {
        description: '班級不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      400: {
        description: '參數或資料錯誤',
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

    const uniqueSessionIds = [...new Set(body.sessionIds)];
    const dryRun = body.dryRun ?? true;

    const { data: cls } = await supabase
      .from('classes')
      .select('id, name, courses(name), campuses(name)')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (!cls) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    const { data: sessionRows, error: sessionRowsError } = await supabase
      .from('sessions')
      .select('id, session_date, status')
      .eq('org_id', orgId)
      .eq('class_id', id)
      .in('id', uniqueSessionIds);

    if (sessionRowsError) {
      return c.json({ error: sessionRowsError.message, code: 'DB_ERROR' }, 500);
    }

    const targetSessions = (sessionRows ?? []) as Array<{
      id: string;
      session_date: string;
      status: 'scheduled' | 'completed' | 'cancelled';
    }>;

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

    if (!dryRun && updated > 0) {
      const { error: cancelError } = await supabase
        .from('sessions')
        .update({ status: 'cancelled' })
        .eq('org_id', orgId)
        .eq('class_id', id)
        .in('id', processableIds);

      if (cancelError) {
        return c.json({ error: cancelError.message, code: 'DB_ERROR' }, 500);
      }

      const actorName = await loadDisplayName(supabase, orgId, userId);

      const batchId = crypto.randomUUID();
      const { error: insertChangeError } = await supabase.from('schedule_changes').insert(
        processableIds.map((sessionId) => ({
          org_id: orgId,
          session_id: sessionId,
          // #1195：原本沒寫 operation_source（DB 預設 single），/admin/changes 把整批記成一堆單堂
          operation_source: 'batch',
          batch_id: batchId,
          change_type: 'cancellation',
          reason: '批次停課',
          created_by_name: actorName,
        })),
      );

      if (insertChangeError) {
        return c.json({ error: insertChangeError.message, code: 'DB_ERROR' }, 500);
      }

      // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
      await queueScheduleChangeNotice(
        c,
        processableIds.map((sessionId) => ({
          session_id: sessionId,
          change_type: 'cancellation' as const,
          batch_id: batchId,
        })),
      );

      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'class',
          resourceId: id,
          resourceName: classAuditResourceName(cls as Record<string, unknown>),
          action: 'batch_cancel_session',
          details: {
            requested: uniqueSessionIds.length,
            updated,
            skipped,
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
  },
);

// PATCH /api/classes/:id/sessions/batch-uncancel
app.openapi(
  createRoute({
    method: 'patch',
    path: '/{id}/sessions/batch-uncancel',
    tags: ['Classes'],
    summary: '批次取消停課（恢復為已排定，固定略過衝突）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: BatchCancelSessionsBodySchema } } },
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: BatchSessionActionResponseSchema } },
      },
      404: {
        description: '班級不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      400: {
        description: '參數或資料錯誤',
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

    const uniqueSessionIds = [...new Set(body.sessionIds)];
    const dryRun = body.dryRun ?? true;

    const { data: cls } = await supabase
      .from('classes')
      .select('id, name, courses(name), campuses(name)')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (!cls) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    const { data: sessionRows, error: sessionRowsError } = await supabase
      .from('sessions')
      .select('id, class_id, session_date, start_time, end_time, status, teacher_id')
      .eq('org_id', orgId)
      .eq('class_id', id)
      .in('id', uniqueSessionIds);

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
    const targetTeacherIds = [
      ...new Set(
        targetSessions
          .map((session) => session.teacher_id)
          .filter((teacherId): teacherId is string => !!teacherId),
      ),
    ];

    const { data: classDateSessions, error: classDateSessionsError } = await supabase
      .from('sessions')
      .select(
        'id, class_id, session_date, start_time, end_time, status, teacher_id, makeup_for_session_id',
      )
      .eq('org_id', orgId)
      .eq('class_id', id)
      .in('status', OCCUPYING_SESSION_STATUSES)
      .in('session_date', targetDates);

    if (classDateSessionsError) {
      return c.json({ error: classDateSessionsError.message, code: 'DB_ERROR' }, 500);
    }

    const teacherDateSessionsResult =
      targetTeacherIds.length === 0
        ? { data: [], error: null }
        : await supabase
            .from('sessions')
            .select('id, session_date, start_time, end_time, status, teacher_id')
            .eq('org_id', orgId)
            .in('status', OCCUPYING_SESSION_STATUSES)
            .in('teacher_id', targetTeacherIds)
            .in('session_date', targetDates);

    if (teacherDateSessionsResult.error) {
      return c.json({ error: teacherDateSessionsResult.error.message, code: 'DB_ERROR' }, 500);
    }

    const classPeers = (classDateSessions ?? []) as Array<{
      id: string;
      session_date: string;
      start_time: string;
      end_time: string;
    }>;
    const teacherPeers = (teacherDateSessionsResult.data ?? []) as Array<{
      id: string;
      session_date: string;
      start_time: string;
      end_time: string;
      teacher_id: string | null;
    }>;

    // 決策 5.5：要復課的補課，它補的那一堂是不是已經被另一堂有效的補課佔住了。
    // 撈「補同一個目標的其他課堂」—— **不限本班**，因為唯一索引是全表的。
    const makeupTargetIds = [
      ...new Set(
        targetSessions
          .map((session) => session.makeup_for_session_id)
          .filter((targetId): targetId is string => !!targetId),
      ),
    ];

    const makeupSiblingsResult =
      makeupTargetIds.length === 0
        ? { data: [], error: null }
        : await supabase
            .from('sessions')
            .select('id, makeup_for_session_id, status')
            .eq('org_id', orgId)
            .in('makeup_for_session_id', makeupTargetIds);

    if (makeupSiblingsResult.error) {
      return c.json({ error: makeupSiblingsResult.error.message, code: 'DB_ERROR' }, 500);
    }

    const coveredMakeupTargets = findCoveredMakeupTargets(
      targetSessions,
      (makeupSiblingsResult.data ?? []) as Array<{
        id: string;
        makeup_for_session_id: string | null;
        status: string;
      }>,
    );

    const conflicts: BatchSessionConflictItem[] = [];
    const processableIds: string[] = [];

    for (const target of targetSessions) {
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

      const classConflict = classPeers.find(
        (peer) =>
          peer.session_date === target.session_date &&
          isTimeOverlap(
            targetStart,
            targetEnd,
            normalizeTime(peer.start_time),
            normalizeTime(peer.end_time),
          ),
      );

      if (classConflict) {
        conflicts.push({
          sessionId: target.id,
          sessionDate: target.session_date,
          reason: 'class_conflict',
          detail: '同班級於此時段已有課堂',
          conflictingSessionId: classConflict.id,
        });
        continue;
      }

      if (target.teacher_id) {
        const teacherConflict = teacherPeers.find(
          (peer) =>
            peer.teacher_id === target.teacher_id &&
            peer.session_date === target.session_date &&
            isTimeOverlap(
              targetStart,
              targetEnd,
              normalizeTime(peer.start_time),
              normalizeTime(peer.end_time),
            ),
        );

        if (teacherConflict) {
          conflicts.push({
            sessionId: target.id,
            sessionDate: target.session_date,
            reason: 'teacher_conflict',
            detail: '老師於此時段已有其他課堂',
            conflictingSessionId: teacherConflict.id,
          });
          continue;
        }
      }

      // 決策 5.5 —— 擋在 push 之前，不要讓它變成 update 撞唯一索引的 500
      const holderId = coveredMakeupTargets.get(target.id);
      if (holderId) {
        conflicts.push({
          sessionId: target.id,
          sessionDate: target.session_date,
          reason: 'makeup_target_already_covered',
          detail: '這堂補課的目標已經另外有補課了，要復課請先解除那一個連結',
          conflictingSessionId: holderId,
        });
        continue;
      }

      processableIds.push(target.id);
    }

    const missingCount = uniqueSessionIds.length - targetSessions.length;
    const updated = processableIds.length;
    const skipped = conflicts.length + missingCount;

    let attendanceBackfillFailed: number | null | undefined;
    if (!dryRun && updated > 0) {
      const { error: reopenError } = await supabase
        .from('sessions')
        .update({ status: 'scheduled' })
        .eq('org_id', orgId)
        .eq('class_id', id)
        .in('id', processableIds);

      if (reopenError) {
        return c.json({ error: reopenError.message, code: 'DB_ERROR' }, 500);
      }

      // #2546：復課的堂若已點名過，回到 completed（不是 scheduled）
      await completeTakenSessions(supabase, orgId, processableIds);

      // #3229：停課期間刷過卡的在籍者補出勤
      attendanceBackfillFailed = await fillUncancelledAttendance(
        supabase,
        orgId,
        targetSessions.filter((session) => processableIds.includes(session.id)),
      );

      // #1693：這支不寫流水，通知照樣發（Q3）
      const batchId = crypto.randomUUID();
      await queueScheduleChangeNotice(
        c,
        processableIds.map((sessionId) => ({
          session_id: sessionId,
          change_type: 'uncancel' as const,
          batch_id: batchId,
        })),
      );

      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'class',
          resourceId: id,
          resourceName: classAuditResourceName(cls as Record<string, unknown>),
          action: 'batch_uncancel_session',
          details: {
            requested: uniqueSessionIds.length,
            updated,
            skipped,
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
      },
      200,
    );
  },
);

// ── 班級提前結束／停用（R29，#3365）：預覽與執行共用 lib/class-end.ts 的條件 ──
const ClassEndPreviewSchema = z
  .object({
    className: z.string(),
    campusName: z.string(),
    fromDate: z.string().nullable(),
    /** 這次算的結束日（停用＝台北今天） */
    endDate: z.string(),
    sessions: z.object({
      count: z.number(),
      first: z.string().nullable(),
      last: z.string().nullable(),
    }),
    /** 結束日之後、固定課表上該有但還沒產生的課（#3404）：跟取消的課分開寫 */
    unscheduled: z.object({
      count: z.number(),
      first: z.string().nullable(),
      last: z.string().nullable(),
    }),
    /** 結束日以前、照固定課表有課但沒有排的日子：只列 */
    missedDates: z.array(z.string()),
    ending: z.array(z.object({ enrollmentId: z.string(), name: z.string() })),
    meals: z.array(z.object({ enrollmentId: z.string(), name: z.string(), count: z.number() })),
    /** 停用時今天訂了的餐：送出時帶 `cancelMealIds` 才取消（#3459） */
    todayMeals: z.array(z.object({ mealId: z.string(), name: z.string() })),
    /** 之後的餐：這間分校那天沒課了、別校還有課；送出時帶 `cancelMealIds` 才取消（#3468） */
    elsewhereMeals: z.array(
      z.object({
        mealId: z.string(),
        name: z.string(),
        date: z.string(),
        /** 餐訂在哪校 */
        campusName: z.string(),
        /** 那天還有課的分校 */
        campusNames: z.array(z.string()),
      }),
    ),
    /** 排在會取消的課上的試聽：只列、不動 */
    trials: z.array(
      z.object({ requestId: z.string(), name: z.string(), dates: z.array(z.string()) }),
    ),
    /** 想報這班、還沒處理的申請：只列、不動。姓名只給有 manage_students 的人（同公開申請頁）；沒有的只看 `requestCount` */
    requests: z.array(z.object({ id: z.string(), name: z.string(), waitlist: z.boolean() })),
    requestCount: z.number(),
    /** 姓名與金額只給有 manage_finance 的人（計畫席 12-26 裁 A）；沒有的是空陣列，只看 `paidAfterCount` */
    paidAfter: z.array(
      z.object({
        enrollmentId: z.string(),
        name: z.string(),
        label: z.string(),
        /** 堂數制剩堂是 null（只寫「還剩 N 堂」） */
        paid: z.number().nullable(),
      }),
    ),
    /** 有已繳之後的錢（含堂數制剩堂）的人數，會通知財務 */
    paidAfterCount: z.number(),
  })
  .openapi('ClassEndPreview');

const ClassEndQuerySchema = z.object({
  /** 停用＝今天結束，今天還沒開始的課也取消；不帶就是改結束日 */
  deactivate: z.enum(['true', 'false']).optional(),
  endDate: z.string().date().optional(),
});

/** 結束日不能早於今天（ponytail: 要補「結束日早於今天、不早於最後一次出席」時再放寬）；停用一律今天 */
function classEndInput(
  orgId: string,
  classId: string,
  q: { deactivate?: 'true' | 'false'; endDate?: string },
) {
  const today = getCurrentTaipeiDateString();
  const deactivate = q.deactivate === 'true';
  const endDate = deactivate ? today : q.endDate;
  if (!endDate || endDate < today) return null;
  return { orgId, classId, endDate, today, now: taipeiTimeOf(new Date()), deactivate };
}

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/** 姓名與金額只給看得到錢的人，其他人只有人數（計畫席 12-26 裁 A）。單班與批次共用 */
const paidAfterPublic = (p: ClassEndPreview, permissions: readonly string[]) => ({
  paidAfter: hasPermission(permissions, 'manage_finance')
    ? p.paidAfter.map(({ campusId: _, ...rest }) => rest)
    : [],
  paidAfterCount: new Set(p.paidAfter.map((x) => x.enrollmentId)).size,
});

const classEndPublic = (p: ClassEndPreview, permissions: readonly string[]) => ({
  endDate: p.endDate,
  className: p.className,
  campusName: p.campusName,
  fromDate: p.fromDate,
  sessions: { ...p.sessions },
  unscheduled: { ...p.unscheduled },
  missedDates: [...p.missedDates],
  ending: p.ending.map((e) => ({ enrollmentId: e.enrollmentId, name: e.name })),
  meals: p.meals.map(({ enrollmentId, name, count }) => ({ enrollmentId, name, count })),
  todayMeals: [...p.todayMeals],
  elsewhereMeals: p.elsewhereMeals.map((m) => ({ ...m, campusNames: [...m.campusNames] })),
  trials: p.trials.map((t) => ({ ...t, dates: [...t.dates] })),
  requests: hasPermission(permissions, 'manage_students') ? [...p.requests] : [],
  requestCount: p.requests.length,
  ...paidAfterPublic(p, permissions),
});

const classEndFailed = (c: Context<AppEnv>, error: ClassEndError) =>
  error === 'later'
    ? c.json({ error: '結束日只能提早，不能晚於原本的結束日', code: 'END_DATE_LATER' }, 400)
    : c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);

/** 提前結束／停用沒做成：視窗會直接顯示 `error`，所以給固定字，原文只進 log（#3454） */
const classEndCrashed = (c: Context<AppEnv>, err: unknown) => {
  console.error('[class-end] 沒做成:', err);
  return c.json({ error: '系統出錯，請稍後再試', code: 'DB_ERROR' }, 500);
};

/** COMMIT 之後算剩堂：班已經結束，算不出來只記 log、照樣通知與寫稽核，不回 500（計畫席 12-26） */
const packsAfterCommit = (
  pool: Pool,
  input: Parameters<typeof withPackRemaining>[1],
  p: ClassEndPreview,
) =>
  withPackRemaining(pool, input, p).catch((err: unknown) => {
    console.error(
      '[class-end] 算剩堂失敗（班級已結束，通知不含剩堂）:',
      err instanceof Error ? err.message : err,
    );
    return p;
  });

/**
 * 班級結束之後（交易外）：通知家長、通知財務、寫稽核。單班與批次停用（#3454）共用。
 * 每一步各自接住、只記 log，不回滾、不拖累後面——稽核一定要寫（pg-pool-writes rule 7）。**預覽絕不能呼叫這支**。
 */
async function announceClassEnd(
  c: Context<AppEnv>,
  input: {
    readonly orgId: string;
    readonly deactivate: boolean;
    readonly batchId: string;
    readonly classes: readonly ClassEndDone[];
  },
): Promise<void> {
  const supabase = c.get('supabase');
  const { orgId, deactivate, batchId, classes } = input;
  // 家長：照停課發（R46 #3399 會讓它馬上推、不能關）。收件人直接給這次結束的報名（含停權、待繳費、已排退班但最後一天
  // 在後面的）：報名剛收到結束日，看各堂日期就沒人了；整班結束都要知道（計畫席 12-26）。
  // 整批同一個 batch_id，通知那邊照班分、一班一則；同一批取消的餐併進那一班那則（#3459）
  const notifying = classes.filter((x) => x.sessionIds.length > 0);
  if (notifying.length > 0) {
    await queueScheduleChangeNotice(
      c,
      notifying
        .flatMap((x) => x.sessionIds)
        .map((sessionId) => ({
          session_id: sessionId,
          change_type: 'cancellation' as const,
          batch_id: batchId,
        })),
      {
        recipients: new Set(notifying.flatMap((x) => x.preview.ending.map((e) => e.enrollmentId))),
        cancelledMeals: new Map(notifying.map((x) => [x.classId, x.cancelledMeals])),
      },
    ).catch((err: unknown) =>
      console.error(
        '[notify] 班級結束通知家長失敗（班級已結束）:',
        err instanceof Error ? err.message : err,
      ),
    );
  }
  // 沒有課被取消：另發一則「國三衝刺班 1/30 結束」＋取消的餐（#3459）。課還沒排完就收班的（#3404）
  // 全班家長都要知道後面不上了；他們沒看過那幾堂，只寫上到哪天、不寫堂數
  const quiet = classes.filter(
    (x) =>
      x.sessionIds.length === 0 && (x.cancelledMeals.size > 0 || x.preview.unscheduled.count > 0),
  );
  if (quiet.length > 0) {
    const job = Promise.all(
      quiet.map(({ classId, preview, cancelledMeals }) =>
        notifyClassEndOnly(supabase, {
          orgId,
          actorUserId: c.get('userId'),
          batchId,
          classId,
          title: `${preview.className} ${md(preview.endDate)} 結束`,
          ...(preview.unscheduled.count > 0
            ? {
                ended: {
                  studentIds: preview.ending.map((e) => e.studentId),
                  sentence: `${preview.className}上到 ${md(preview.endDate)} 為止，之後不再上課`,
                },
              }
            : {}),
          cancelledMeals,
        }).catch((err: unknown) =>
          console.error(
            '[notify] 班級結束（沒有課被取消）的通知失敗（班級已結束）:',
            err instanceof Error ? err.message : err,
          ),
        ),
      ),
    );
    const wu = waitUntilFrom(c);
    if (wu) wu(job);
    else await job;
  }
  // 財務：有人已繳之後的錢才發（R29：不自動退，由有財務權限的人決定退費或轉班），一班一則；這則就是 R49 那則（#3404）
  const owing = classes.filter((x) => x.preview.paidAfter.length > 0);
  if (owing.length > 0) {
    const job = (async () => {
      // 一間分校查一次收件人，不是一班一次。收件人看**帳單**的分校（#3468）：批次停用時，本校的餐可能
      // 列在分校的班底下，要通知的是看得到那張帳單的本校財務；每個人只看到自己分校的那幾位
      const byCampus = new Map<string, string[]>();
      for (const campusId of new Set(
        owing.flatMap((x) => [x.preview.campusId, ...x.preview.paidAfter.map((p) => p.campusId)]),
      )) {
        byCampus.set(
          campusId,
          await adminsForCampuses(supabase, orgId, [campusId], { permission: 'manage_finance' }),
        );
      }
      const sees = (userId: string, campusId: string) =>
        (byCampus.get(campusId) ?? []).includes(userId);
      await notify(
        supabase,
        owing.flatMap(({ classId, preview, sessionIds }) => {
          const unscheduledLine =
            preview.unscheduled.count === 0
              ? ''
              : `${sessionIds.length > 0 ? `取消 ${sessionIds.length} 堂，` : ''}另外 ${preview.unscheduled.count} 堂還沒排、也不上了。`;
          const recipients = new Set(
            preview.paidAfter.flatMap((p) => byCampus.get(p.campusId) ?? []),
          );
          return [...recipients].map((recipient) => {
            const paid = preview.paidAfter.filter((p) => sees(recipient, p.campusId));
            // 人數用報名算（同名的兩位學生要算兩位，跟畫面的 paidAfterCount 一致）；名字照列
            const payerCount = new Set(paid.map((p) => p.enrollmentId)).size;
            const payers = [...new Set(paid.map((p) => p.name))];
            return {
              orgId,
              userId: recipient,
              role: 'admin' as const,
              kind: 'class_ended' as const,
              dedupeKey: `class_ended:${classId}:${preview.endDate}`,
              title: `${preview.className} ${md(preview.endDate)} 結束，還有 ${payerCount} 位的錢要處理`,
              body: `${payers.join('、')}已繳結束日之後的學費、餐費或還有剩堂，不會自動退，請決定退費或轉班。${
                paid.some((p) => p.label.endsWith(ELSEWHERE_NOTE))
                  ? '有餐費那幾天別校還有課，先確認要不要留。'
                  : ''
              }${unscheduledLine}`,
              // 別校的班他打不開，改連帳單
              url: sees(recipient, preview.campusId)
                ? `/admin/courses/${preview.courseId}/classes/${classId}`
                : '/admin/payments',
            };
          });
        }),
      );
    })().catch((err: unknown) =>
      console.error(
        '[notify] 班級結束通知財務失敗（班級已結束）:',
        err instanceof Error ? err.message : err,
      ),
    );
    const wu = waitUntilFrom(c);
    if (wu) wu(job);
    else await job;
  }

  logAuditMany(
    supabase,
    { orgId, userId: c.get('userId'), resourceType: 'class', action: 'end_class' },
    classes.map(({ classId, preview, sessionIds: cancelled, cancelledMeals }) => ({
      resourceId: classId,
      resourceName: preview.className,
      details: {
        endDate: preview.endDate,
        fromDate: preview.fromDate,
        deactivate,
        cancelledSessions: cancelled.length,
        unscheduledSessions: preview.unscheduled.count,
        endedEnrollments: preview.ending.length,
        cancelledMeals: [...cancelledMeals.values()].reduce((n, dates) => n + dates.length, 0),
        paidAfter: preview.paidAfter.length,
        batchId,
      },
    })),
    waitUntilFrom(c),
  );
}

// GET /api/classes/:id/end-preview
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/end-preview',
    tags: ['Classes'],
    summary:
      '提前結束／停用班級前的預覽：會取消的課、一起結束的報名、取消的餐、已繳之後的錢（R29）',
    request: { params: z.object({ id: DbUuidSchema }), query: ClassEndQuerySchema },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: ClassEndPreviewSchema }) } },
      },
      400: {
        description: '結束日早於今天',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: { description: '班級不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const input = classEndInput(c.get('orgId'), c.req.valid('param').id, c.req.valid('query'));
    if (!input) {
      return c.json({ error: '結束日不能早於今天', code: 'END_DATE_IN_PAST' }, 400);
    }
    const pool = getAuth(c).pool;
    if (!pool) return classEndCrashed(c, 'DB_POOL_UNAVAILABLE');
    const found = await previewClassEnd(pool, input);
    if (typeof found === 'string') return classEndFailed(c, found);
    const preview = await withPackRemaining(pool, input, found);
    return c.json({ data: classEndPublic(preview, c.get('permissions') ?? []) }, 200);
  },
);

// POST /api/classes/:id/end
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/end',
    tags: ['Classes'],
    summary:
      '提前結束／停用班級：一個交易取消之後的課、結束報名、取消之後的餐，通知家長與財務（R29）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: ClassEndQuerySchema.extend({
              deactivate: z.boolean().optional(),
              /** 行政勾了要取消的餐（預覽的 `todayMeals`、`elsewhereMeals`） */
              cancelMealIds: z.array(DbUuidSchema).max(5000).optional(),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        description: '成功；回傳做之前的預覽（就是實際處理的數字）',
        content: { 'application/json': { schema: z.object({ data: ClassEndPreviewSchema }) } },
      },
      400: {
        description: '結束日早於今天',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: { description: '班級不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const input = classEndInput(orgId, id, {
      ...(body.endDate ? { endDate: body.endDate } : {}),
      deactivate: body.deactivate ? 'true' : 'false',
    });
    if (!input) {
      return c.json({ error: '結束日不能早於今天', code: 'END_DATE_IN_PAST' }, 400);
    }
    const pool = getAuth(c).pool;
    if (!pool) return classEndCrashed(c, 'DB_POOL_UNAVAILABLE');

    const reason = input.deactivate ? '班級停用' : `班級提前在 ${md(input.endDate)} 結束`;
    const batchId = crypto.randomUUID();
    const actorName = await loadDisplayName(supabase, orgId, userId);
    const done = await withTx(pool, (db) =>
      applyClassEnd(db, {
        ...input,
        userId,
        reason,
        batchId,
        actorName,
        cancelMealIds: body.cancelMealIds ?? [],
      }),
    ).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
    if (done instanceof Error) return classEndCrashed(c, done);
    if (typeof done === 'string') return classEndFailed(c, done);
    const preview = await packsAfterCommit(pool, input, done.preview);
    await announceClassEnd(c, {
      orgId,
      deactivate: input.deactivate,
      batchId,
      classes: [{ ...done, classId: id, preview }],
    });

    return c.json({ data: classEndPublic(preview, c.get('permissions') ?? []) }, 200);
  },
);

// ── 一次停用好幾班（#3454）：預覽與執行跑同一段 `endClasses`，預覽最後 ROLLBACK ──
/** 每班約 6 句 SQL、鎖到整批做完，所以比其他批次的 200 小 */
const BATCH_END_MAX = 50;
const BatchClassEndSchema = z
  .object({
    /** 台北今天＝這幾班的結束日（早就結束的班除外，看各班的 endDate） */
    endDate: z.string(),
    classes: z.array(
      z.object({
        classId: z.string(),
        className: z.string(),
        campusName: z.string(),
        /** 班早就結束了就是原結束日，不往後改 */
        endDate: z.string(),
        sessionCount: z.number(),
        /** 還沒排、也不上了的課；結束日以前漏排的日子 */
        unscheduledCount: z.number(),
        missedDates: ClassEndPreviewSchema.shape.missedDates,
        endingCount: z.number(),
        /** 只列、不動：試聽、還沒處理的申請（只有筆數） */
        trials: ClassEndPreviewSchema.shape.trials,
        requestCount: ClassEndPreviewSchema.shape.requestCount,
        paidAfter: ClassEndPreviewSchema.shape.paidAfter,
        paidAfterCount: ClassEndPreviewSchema.shape.paidAfterCount,
      }),
    ),
    /** 整批合計、一位一列：一份餐可能同時跟兩班有關，不分班列 */
    meals: z.array(z.object({ studentId: z.string(), name: z.string(), count: z.number() })),
    /** 整批的今天的餐、別校還有課的餐：送出時帶 `cancelMealIds` 才取消 */
    todayMeals: ClassEndPreviewSchema.shape.todayMeals,
    elsewhereMeals: ClassEndPreviewSchema.shape.elsewhereMeals,
  })
  .openapi('BatchClassEnd');

const batchClassEndPublic = (
  endDate: string,
  classes: readonly ClassEndDone[],
  permissions: readonly string[],
) => {
  const meals = new Map<string, { studentId: string; name: string; count: number }>();
  for (const m of classes.flatMap((x) => x.preview.meals)) {
    const seen = meals.get(m.studentId);
    if (seen) seen.count += m.count;
    else meals.set(m.studentId, { studentId: m.studentId, name: m.name, count: m.count });
  }
  return {
    endDate,
    classes: classes.map(({ classId, preview: p }) => ({
      classId,
      className: p.className,
      campusName: p.campusName,
      endDate: p.endDate,
      sessionCount: p.sessions.count,
      unscheduledCount: p.unscheduled.count,
      missedDates: [...p.missedDates],
      endingCount: p.ending.length,
      trials: p.trials.map((t) => ({ ...t, dates: [...t.dates] })),
      requestCount: p.requests.length,
      ...paidAfterPublic(p, permissions),
    })),
    meals: [...meals.values()],
    // 一份餐只在一班處理（`ClassEndInput.batch`），不會重複
    todayMeals: classes.flatMap((x) => x.preview.todayMeals),
    elsewhereMeals: classes
      .flatMap((x) => x.preview.elsewhereMeals)
      .map((m) => ({ ...m, campusNames: [...m.campusNames] })),
  };
};

for (const preview of [true, false]) {
  app.openapi(
    createRoute({
      method: 'post',
      path: preview ? '/batch-end-preview' : '/batch-end',
      tags: ['Classes'],
      summary: preview
        ? '批次停用班級前的預覽：什麼都不寫、不通知（#3454）'
        : '批次停用班級：一個交易取消之後的課、結束報名、取消之後的餐，一班失敗整批不動（#3454）',
      request: {
        body: {
          content: {
            'application/json': {
              schema: z.object({
                ids: z.array(DbUuidSchema).min(1).max(BATCH_END_MAX),
                /** 行政勾了要取消的餐（預覽的 `todayMeals`、`elsewhereMeals`） */
                cancelMealIds: z.array(DbUuidSchema).max(5000).optional(),
              }),
            },
          },
        },
      },
      responses: {
        200: {
          description: '成功；預覽與執行回同一種形狀',
          content: { 'application/json': { schema: z.object({ data: BatchClassEndSchema }) } },
        },
        403: {
          description: '有班級不在分校範圍 —— 整批不動',
          content: { 'application/json': { schema: ErrorSchema } },
        },
        404: {
          description: '有班級不存在（含別 org 的 id）—— 整批不動',
          content: { 'application/json': { schema: ErrorSchema } },
        },
        409: {
          description: '有人正在處理這幾班',
          content: { 'application/json': { schema: ErrorSchema } },
        },
        500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      },
    }),
    async (c) => {
      const orgId = c.get('orgId');
      const userId = c.get('userId');
      const pool = getAuth(c).pool;
      if (!pool) return classEndCrashed(c, 'DB_POOL_UNAVAILABLE');
      const today = getCurrentTaipeiDateString();
      const batchId = crypto.randomUUID();
      const result = await endClasses(
        pool,
        {
          orgId,
          classIds: c.req.valid('json').ids,
          cancelMealIds: c.req.valid('json').cancelMealIds ?? [],
          campusScope: getCampusScope(c),
          today,
          now: taipeiTimeOf(new Date()),
          userId,
          batchId,
          actorName: await loadDisplayName(c.get('supabase'), orgId, userId),
        },
        { preview },
      ).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
      if (result instanceof Error) return classEndCrashed(c, result);
      if (result.status !== 'done') {
        if (result.status === 'not-found') {
          return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
        }
        if (result.status === 'forbidden') {
          return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
        }
        return c.json({ error: '有人正在處理這幾班，請稍後再試', code: 'CLASS_BUSY' }, 409);
      }
      // 剩堂不受這次取消影響，出了交易再算（跟單班同一支）
      const classes = await Promise.all(
        result.classes.map(async (x) => ({
          ...x,
          preview: await (preview ? withPackRemaining : packsAfterCommit)(
            pool,
            { orgId, classId: x.classId, today },
            x.preview,
          ),
        })),
      );
      if (!preview) await announceClassEnd(c, { orgId, deactivate: true, batchId, classes });
      return c.json({ data: batchClassEndPublic(today, classes, c.get('permissions') ?? []) }, 200);
    },
  );
}

// POST /api/classes/:id/cancel-future-sessions
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/cancel-future-sessions',
    tags: ['Classes'],
    summary: '取消此班級所有未來課堂排程（軟刪除，保留 schedule_change 紀錄）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({ cancelled: z.number() }),
          },
        },
      },
      400: {
        description: '操作失敗',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '班級不存在',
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

    // 確認班級存在（名稱給稽核用）。別 org 的班跟不存在一樣 404（#1345）
    const { data: cls } = await supabase
      .from('classes')
      .select('id, name, courses(name), campuses(name)')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (!cls) {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }

    // 台北時間，不是 UTC —— 見 lib/taipei-date.ts 檔頭。算錯一天會把台北昨天
    // 已經上過的課堂一併抓進來取消（軟刪除，保留 schedule_change，但語意錯）。
    const today = getCurrentTaipeiDateString();
    // 今天的課只停還沒開始的（#3312，#3245 定案）：已經開始、上完還沒點名的那堂照留
    const now = taipeiTimeOf(new Date());

    // 條件 update，一條 SQL（#2232）：原本先撈出 id 再 `.update().in('id', 全部)`，長期班未來的課
    // 超過 ~200 堂就 414（URL 放不下）。改成用同一組條件直接更新、回傳改到的 id 給流水與通知用
    const { data: updatedRows, error: updateError } = await supabase
      .from('sessions')
      .update({ status: 'cancelled' })
      .eq('org_id', orgId)
      .eq('class_id', id)
      .or(`session_date.gt.${today},and(session_date.eq.${today},start_time.gt.${now})`)
      .neq('status', 'completed')
      .select('id');

    if (updateError) {
      return c.json({ error: updateError.message, code: 'DB_ERROR' }, 500);
    }

    const sessionIds = (updatedRows ?? []).map((r) => r['id'] as string);

    if (sessionIds.length > 0) {
      // 取得操作者名稱
      const actorName = await loadDisplayName(supabase, orgId, userId);

      // 為每堂課建立 schedule_change 紀錄（整個班一次停用 = 一批，#1195）
      const batchId = crypto.randomUUID();
      const changeRecords = sessionIds.map((sessionId) => ({
        org_id: orgId,
        session_id: sessionId,
        operation_source: 'batch',
        batch_id: batchId,
        change_type: 'cancellation',
        reason: '班級停用',
        created_by_name: actorName,
      }));

      const { error: insertError } = await supabase.from('schedule_changes').insert(changeRecords);

      if (insertError) {
        return c.json({ error: insertError.message, code: 'DB_ERROR' }, 500);
      }

      // #1693：通知任課老師（業務與流水都寫成功之後；背景跑、失敗只記 log）
      await queueScheduleChangeNotice(
        c,
        sessionIds.map((sessionId) => ({
          session_id: sessionId,
          change_type: 'cancellation' as const,
          batch_id: batchId,
        })),
      );

      // 同 `/{id}/sessions/batch-cancel` 的稽核形狀（#1336）—— 整班未來課全停是影響最大的批次動作
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'class',
          resourceId: id,
          resourceName: classAuditResourceName(cls as Record<string, unknown>),
          action: 'batch_cancel_session',
          details: {
            requested: sessionIds.length,
            updated: sessionIds.length,
            skipped: 0,
            classId: id,
            scope: 'all_future',
            batchId,
          },
        },
        waitUntilFrom(c),
      );
    }

    return c.json({ cancelled: sessionIds.length }, 200);
  },
);

// #3362：班級快結束了 —— 班級頁的提示（結束日前 14 天內才有）與「通知家長」
const EndingNoticeSchema = z.object({
  endDate: z.string(),
  currentCount: z.number().int(),
  parentsNotifiedOn: z.string().nullable(),
});

// GET /api/classes/:id/ending-notice
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/ending-notice',
    tags: ['Classes'],
    summary: '班級快結束的提示（結束日前 14 天內；不在窗內 data 是 null）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': { schema: z.object({ data: EndingNoticeSchema.nullable() }) },
        },
      },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const data = await classEndingStatus(
      c.get('supabase'),
      c.get('orgId'),
      id,
      getCurrentTaipeiDateString(),
    );
    return c.json({ data }, 200);
  },
);

// POST /api/classes/:id/notify-ending-parents
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/notify-ending-parents',
    tags: ['Classes'],
    summary: '通知在班學生的家長：這班快結束了（同一個結束日只發一次）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '已發出',
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({ endDate: z.string(), parents: z.number().int() }),
            }),
          },
        },
      },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: {
        description: '這個結束日已經通知過（ALREADY_SENT）',
        content: {
          'application/json': { schema: ErrorSchema.extend({ notifiedOn: z.string() }) },
        },
      },
      422: {
        description:
          '不在結束前 14 天內（NOT_ENDING_SOON）、班已停用（CLASS_INACTIVE），或沒有家長帳號（NO_PARENTS）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');
    const out = await notifyClassEndingParents(
      c.get('supabase'),
      orgId,
      id,
      getCurrentTaipeiDateString(),
    );
    switch (out.kind) {
      case 'not-found':
        return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
      case 'inactive':
        return c.json({ error: '這班已停用，不能通知家長', code: 'CLASS_INACTIVE' }, 422);
      case 'not-ending':
        return c.json({ error: '這班不是 14 天內結束', code: 'NOT_ENDING_SOON' }, 422);
      case 'no-parents':
        return c.json({ error: '這班沒有家長帳號可以通知', code: 'NO_PARENTS' }, 422);
      case 'already': {
        const [, m, d] = out.notifiedOn.split('-').map(Number);
        return c.json(
          { error: `已於 ${m}/${d} 通知`, code: 'ALREADY_SENT', notifiedOn: out.notifiedOn },
          409,
        );
      }
      case 'sent':
        logAudit(
          c.get('supabase'),
          {
            orgId,
            userId: c.get('userId'),
            resourceType: 'class',
            resourceId: id,
            action: 'notify_ending_parents',
            details: { endDate: out.endDate, parents: out.parents },
          },
          waitUntilFrom(c),
        );
        return c.json({ data: { endDate: out.endDate, parents: out.parents } }, 200);
    }
  },
);

export default app;
