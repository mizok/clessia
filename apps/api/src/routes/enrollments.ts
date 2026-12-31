import type { Pool } from 'pg';
import { dueBeforeIssueError } from '../lib/date-limits';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import {
  syncLeaveAttendanceForBatch,
  syncLeaveAttendanceForEnrollment,
} from '../lib/enrollment-leave-sync';
import { requireAdminMiddleware } from '../middleware/auth';
import type { AppEnv } from '../index';
import { DbUuidSchema } from '../lib/validation';
import {
  checkEnrollmentPreconditions,
  endedError,
  findClassInScope,
  findEnrollmentInScope,
} from './enrollments/validation';
import {
  batchEnrollWithFirstInvoices,
  directEnrollWithFirstInvoice,
  noBillingPeriodMessage,
  endsTooEarly,
  countTrialPriced,
  priceFirstItem,
  zeroAmountMessage,
  type FirstInvoiceOutcome,
  type NoBillingPeriod,
  type NoLessonsLeft,
  type ZeroAmount,
} from '../lib/enrollment-first-invoice';
import { hasPermission } from '../lib/permissions';
import { afterActivated, arrivalsToMark } from '../lib/after-activated';
import { ArrivalsSchema } from '../lib/unpaid-arrivals';
import {
  changeBilling,
  type BillingChangeError,
  type BillingChangePlan,
} from '../lib/change-billing';
import { getAuth } from '../lib/get-auth';
import {
  ENROLLMENT_EVENT_KINDS,
  buildPeriodFilter,
  buildSelect,
  eventFilter,
  sortColumn,
  studentNamePattern,
} from './enrollments/list-query';
import {
  applyCampusFilter,
  filtersCampus,
  getCampusScope,
  type CampusScope,
} from '../lib/campus-scope';
import { logAudit } from '../utils/audit';
import { studentInScope } from '../lib/invoice-campus-scope';
import { waitUntilFrom } from '../lib/wait-until';
import { auditFieldDiff } from '../lib/audit-diff';
import {
  buildEnrollmentAuditResourceName,
  buildEnrollmentCreateDetails,
} from '../lib/enrollment-audit';
import { outOfCampusScope } from './students/read-scope';
import { getCurrentTaipeiDateString, taipeiDateOf } from '../lib/taipei-date';
import { taipeiTimeNow } from '../lib/withdraw-enrollment';
import { planTransfer, transferWithSettlement, type TransferBlock } from '../lib/class-transfer';
import {
  planSettlement,
  withdrawWithSettlement,
  type SettlementError,
} from '../lib/withdraw-settlement';
import { planSuspension, suspendEnrollment } from '../lib/suspend-enrollment';
import { fillActivatedAttendance } from '../lib/uncancel-attendance';
import {
  invoicesToAsk,
  invoicesToOpen,
  planResume,
  resumeEnrollment,
} from '../lib/resume-enrollment';
import {
  cancelScheduledWithdrawal,
  scheduleWithdrawal,
  type ScheduleResult,
} from '../lib/withdrawal-schedule';
import {
  planRemoval,
  REMOVAL_BLOCK_MESSAGE,
  REMOVAL_REFUSAL_MESSAGE,
  removeEnrollment,
} from '../lib/remove-enrollment';
import { isScheduleEffectiveOn, scheduleRangeOf } from '../lib/schedule-effective';
import {
  CLASS_INACTIVE_ERROR,
  classEndedError,
  currentEnrollmentOr,
  orEndedWithClass,
  statusBeforeClassEnd,
  WITH_CLASS_EMBED,
} from '../lib/session-roster';

// ============================================================
// Schemas
// ============================================================

const EnrollmentStatusSchema = z
  .enum(['pending_payment', 'active', 'suspended', 'withdrawal', 'void'])
  .openapi('EnrollmentStatus');

/**
 * 計費模式。**掛在報名上不是班級上** —— 同一班可以同時有月繳生與期繳生
 * （kb/wiki/rules/billing-rules.md 規則 1）。取代了舊的 payment_cycle：
 * 舊的 `semester` 對應到 `period`，差別是新制的「期」是機構自訂的日期區間，
 * 不是寫死的學期。
 */
const BillingModeSchema = z.enum(['monthly', 'period', 'session_pack']).openapi('BillingMode');

const EnrollmentSchema = z
  .object({
    id: DbUuidSchema,
    orgId: DbUuidSchema,
    classId: DbUuidSchema,
    className: z.string(),
    campusId: DbUuidSchema.nullable(),
    campusName: z.string().nullable(),
    courseId: DbUuidSchema,
    courseName: z.string(),
    studentId: DbUuidSchema,
    studentName: z.string(),
    studentSchool: z.string(),
    studentGrade: z.string(),
    status: EnrollmentStatusSchema,
    billingMode: BillingModeSchema.nullable(),
    feeTemplateId: DbUuidSchema.nullable(),
    /** 談定的每月／每期金額。與價目表的定價分開 —— 議價是常態不是例外（規則 2） */
    agreedAmount: z.number().nullable(),
    adjustmentNote: z.string().nullable(),
    effectiveFrom: z.string(),
    effectiveTo: z.string().nullable(),
    notes: z.string().nullable(),
    /** 最近一次狀態變更的台北日期（#1314 EN5）；舊資料為 null */
    statusChangedAt: z.string().nullable(),
    /** 那次變更的原因（暫停／退班／作廢）；恢復或舊資料為 null。**不再寫進 notes** */
    statusReason: z.string().nullable(),
    /** 預定退班（#3405）：上到哪天、原因。已經退班還有值＝帳還沒算 */
    scheduledWithdrawal: z.object({ lastDay: z.string(), reason: z.string() }).nullable(),
    /** 跟著班結束的（收班或上到結束日，#3476）：班結束前的狀態；自己辦退班的、還沒結束的是 null */
    statusBeforeClassEnd: EnrollmentStatusSchema.nullable(),
    /** 停權過幾次就幾段，舊到新（R47，#3402）。`to`＝恢復那天，null＝沒恢復。只有列表給、只給有財務管理權限的人 */
    suspensions: z
      .array(
        z.object({ from: z.string(), to: z.string().nullable(), reason: z.string().nullable() }),
      )
      .optional(),
    createdBy: z.string().nullable(),
    createdByName: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    attendanceCount: z.number().int().min(0),
    /** 班目前有效的上課時段（#1314 SD1）：`effective_to` 空或 ≥ 台北今天，依星期、開始時間排 */
    classSchedule: z.array(
      z.object({
        /** 1=週一 … 7=週日 */
        weekday: z.number().int(),
        startTime: z.string(),
        endTime: z.string(),
        teacherName: z.string().nullable(),
      }),
    ),
    /** 各時段老師去重、以「、」連；沒有指派 → null */
    teacherName: z.string().nullable(),
    /**
     * 只在 `hasInvoice=false`（未開單名單）時帶：這位學生有處理中的續課異動（#1122）＝暫停自動開單。
     * 名單照樣列出、標示，批次開單預設不勾（gate Q4 (a)：手動開單不擋）
     */
    renewalPending: z.boolean().optional(),
  })
  .openapi('Enrollment');

const ScheduleConflictWarningSchema = z
  .object({
    studentId: DbUuidSchema,
    conflictingClassId: DbUuidSchema,
    conflictingClassName: z.string(),
    conflictingCourseName: z.string(),
    weekday: z.number().int().min(1).max(7),
    startTime: z.string(),
    endTime: z.string(),
  })
  .openapi('ScheduleConflictWarning');

const EnrollmentListResponseSchema = z
  .object({
    data: z.array(EnrollmentSchema),
    meta: z.object({
      total: z.number(),
      page: z.number(),
      pageSize: z.number(),
      totalPages: z.number(),
    }),
  })
  .openapi('EnrollmentListResponse');

const CreateEnrollmentSchema = z
  .object({
    classId: DbUuidSchema,
    studentId: DbUuidSchema,
    billingMode: BillingModeSchema,
    feeTemplateId: DbUuidSchema,
    agreedAmount: z.number().int().min(0).optional(),
    adjustmentNote: z.string().optional(),
    effectiveFrom: z.string().date().optional(),
    effectiveTo: z.string().date().nullable().optional(),
    notes: z.string().max(2000).optional(),
    skipConflictCheck: z.boolean().optional(),
    /**
     * **報名一律開單**（擁有者 12-07，#2801 後續）：同一個交易開第一期帳單，跟家長申請核准共用
     * `lib/enrollment-first-invoice.ts`。報名＝`pending_payment`＋第一期帳單，收到錢才正式；
     * 0 元單（免收）直接 `active`。原本「不建立繳費單、直接 active」那條拿掉了 —— 免費生、
     * 先上再說、沒財務權限的櫃台都走那裡，之後誰該收錢系統不知道。
     */
    firstInvoice: z.object({
      /** 行政改過的首期金額；不給 = 伺服器試算。改了要 `manage_finance` */
      amount: z.number().int().min(0).optional(),
      /** 第一張帳單金額跟試算不同時必填 */
      amountNote: z.string().max(500).optional(),
      /** 不給 = 開帳日 + 機構預設天數 */
      dueDate: z.string().date().optional(),
      /** 堂數制必填 */
      sessionCount: z.number().int().min(1).optional(),
    }),
  })
  .superRefine((v, ctx) => {
    if (v.billingMode === 'session_pack' && !v.firstInvoice.sessionCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['firstInvoice', 'sessionCount'],
        message: '堂數制要有堂數',
      });
    }
  })
  .openapi('CreateEnrollment');

// 不收開始日（#3313）：收款後往前改，缺席跟著變多、帳單不變。畫面本來就沒有這個欄位；
// 要改走 R18 移除原報名再重報。`.strict()`：還帶 effectiveFrom 來的回 400，不默默吞掉
// 也不收計費（#3373）：改方式要連帳單一起處理，只有 `PUT /{id}/billing` 一條路
// 也不收結束日（#3559）：直接改日期會繞過退班結算（少收、退錢），要提早結束走退班
const UpdateEnrollmentSchema = z
  .object({
    notes: z.string().max(2000).nullable().optional(),
  })
  .strict()
  .openapi('UpdateEnrollment');

const UpdateEnrollmentStatusSchema = z
  .object({
    /**
     * 只剩標失效。退班、停權、恢復要一起處理帳單或餐：`POST /:id/withdrawal`（#3300）、
     * `POST /:id/suspension`（#3403）、`POST /:id/resume`（#3455）；待繳費收到錢才轉正式（#3295）
     */
    status: z.literal('void'),
    /** 狀態變更的原因，寫進 `status_reason`（#1314 EN5 起不再覆寫 `notes`） */
    notes: z.string().max(2000).optional(),
  })
  .openapi('UpdateEnrollmentStatus');

/**
 * 批次報名／複製名單的計費（擁有者 12-07 ②）：**整批一個方案**、照方案價，同一個交易每人開第一張。
 * 帶 `freeReason`＝這批不收費（#3592）：每位談定金額存 0，要 `manage_finance`。
 */
export const BatchPlanFields = {
  billingMode: BillingModeSchema,
  feeTemplateId: DbUuidSchema,
  /** 堂數制必填，整批同一個堂數 */
  sessionCount: z.number().int().min(1).optional(),
  /** 這批不收費的原因；不給＝照方案價 */
  freeReason: z.string().trim().min(1, '不收費要寫原因').max(500).optional(),
};
export function checkBatchPlan(
  v: { billingMode: string; sessionCount?: number; freeReason?: string },
  ctx: z.RefinementCtx,
): void {
  if (v.billingMode !== 'session_pack') return;
  if (!v.sessionCount) {
    ctx.addIssue({ code: 'custom', path: ['sessionCount'], message: '堂數制要有堂數' });
  }
  // 免費的堂數之後改收費還留著，會一直顯示還有剩、漏收（#3592）
  if (v.freeReason !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['freeReason'], message: '堂數制不能整批不收費' });
  }
}
const FirstInvoiceResultSchema = z.object({
  id: DbUuidSchema,
  invoiceNo: z.string().nullable(),
  amount: z.number(),
  dueDate: z.string(),
});

const BatchCreateEnrollmentSchema = z
  .object({
    classId: DbUuidSchema,
    studentIds: z.array(DbUuidSchema).min(1).max(50),
    skipConflictCheck: z.boolean().optional(),
    // 不給就是今天。名單補灌時要往前調到開課日，否則過去的課堂名單會是空的
    effectiveFrom: z.string().date().optional(),
    ...BatchPlanFields,
  })
  .superRefine(checkBatchPlan)
  .openapi('BatchCreateEnrollment');

const BatchCreateResultItemSchema = z.object({
  studentId: DbUuidSchema,
  status: z.enum(['enrolled', 'already_exists', 'error']),
  enrollmentId: DbUuidSchema.optional(),
  /** 同交易開的第一張（enrolled 才有） */
  invoice: FirstInvoiceResultSchema.optional(),
  message: z.string().optional(),
});

const BatchCreateResultSchema = z
  .object({
    results: z.array(BatchCreateResultItemSchema),
    warnings: z.array(ScheduleConflictWarningSchema).optional(),
  })
  .openapi('BatchCreateEnrollmentResult');

const BatchMatchBodySchema = z
  .object({
    classId: DbUuidSchema,
    items: z
      .array(
        z.object({
          name: z.string().min(1),
          school: z.string().min(1),
        }),
      )
      .min(1)
      .max(200),
  })
  .openapi('BatchMatchBody');

const BatchMatchCandidateSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    grade: z.string(),
    school: z.string(),
    birthday: z.string().nullable().optional(),
  })
  .openapi('BatchMatchCandidate');

const BatchMatchResultItemSchema = z
  .object({
    index: z.number(),
    status: z.enum(['matched', 'ambiguous', 'not_found', 'already_enrolled', 'out_of_scope']),
    studentId: z.string().optional(),
    candidates: z.array(BatchMatchCandidateSchema).optional(),
  })
  .openapi('BatchMatchResultItem');

const BatchMatchResponseSchema = z
  .object({
    results: z.array(BatchMatchResultItemSchema),
  })
  .openapi('BatchMatchResponse');

const CopyFromClassBodySchema = z
  .object({
    targetClassId: DbUuidSchema,
    sourceClassId: DbUuidSchema,
    statuses: z
      .array(z.enum(['pending_payment', 'active', 'suspended', 'withdrawal', 'void']))
      .min(1),
    ...BatchPlanFields,
  })
  .superRefine(checkBatchPlan)
  .openapi('CopyFromClassBody');

const CopyFromClassResponseSchema = z
  .object({
    copied: z.number().int().min(0),
    skipped: z.number().int().min(0),
    /** 開出去的第一張帳單金額合計（0 元單不會有：批次不收 0 元方案） */
    invoicedTotal: z.number().int().min(0),
  })
  .openapi('CopyFromClassResponse');

// ============================================================
// Helper
// ============================================================

function openWithdrawalPlan(row: any): { lastDay: string; reason: string } | null {
  const plans = (row.enrollment_withdrawal_plans ?? []) as Array<{
    last_day: string;
    reason: string;
    ended_at: string | null;
  }>;
  const open = plans.find((p) => p.ended_at === null);
  return open ? { lastDay: open.last_day, reason: open.reason } : null;
}

function suspensionsOf(row: any): { from: string; to: string | null; reason: string | null }[] {
  return ((row.enrollment_pauses ?? []) as any[])
    .filter((p) => p.kind === 'suspended')
    .map((p) => ({
      from: taipeiDateOf(p.started_at),
      to: p.ended_at ? taipeiDateOf(p.ended_at) : null,
      reason: p.reason ?? null,
    }))
    .sort((a, b) => a.from.localeCompare(b.from));
}

export function toEnrollmentResponse(row: any): z.infer<typeof EnrollmentSchema> {
  const today = getCurrentTaipeiDateString();
  // 那天有效的時段（#1100 #22：舊段與「下個月起」的新段不能同時列）。還沒開始讀的報名看它開始那天，
  // 不然下個月才開課的班會一個時段都沒有
  const asOf = row.effective_from && row.effective_from > today ? row.effective_from : today;
  const classSchedule = ((row.classes?.schedules ?? []) as any[])
    .filter((slot) => isScheduleEffectiveOn(scheduleRangeOf(slot), asOf))
    .map((slot) => ({
      weekday: Number(slot.weekday),
      startTime: String(slot.start_time ?? '').slice(0, 5),
      endTime: String(slot.end_time ?? '').slice(0, 5),
      teacherName: (slot.staff?.display_name as string | undefined) ?? null,
    }))
    .sort((a, b) => a.weekday - b.weekday || a.startTime.localeCompare(b.startTime));
  const teachers = [
    ...new Set(classSchedule.flatMap((slot) => (slot.teacherName ? [slot.teacherName] : []))),
  ];
  return {
    id: row.id,
    orgId: row.org_id,
    classId: row.class_id,
    className: row.classes?.name ?? '',
    campusId: row.classes?.campus_id ?? null,
    campusName: row.classes?.campuses?.name ?? null,
    courseId: row.classes?.courses?.id ?? '',
    courseName: row.classes?.courses?.name ?? '',
    studentId: row.student_id,
    studentName: row.students?.name ?? '',
    studentSchool: row.students?.schools?.name ?? '',
    studentGrade: row.students?.grade ?? '',
    status: row.status,
    billingMode: row.billing_mode ?? null,
    feeTemplateId: row.fee_template_id ?? null,
    // numeric 從 postgrest 回來是字串
    agreedAmount: row.agreed_amount == null ? null : Number(row.agreed_amount),
    adjustmentNote: row.adjustment_note ?? null,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to ?? null,
    notes: row.notes ?? null,
    statusChangedAt: row.status_changed_at ?? null,
    statusReason: row.status_reason ?? null,
    scheduledWithdrawal: openWithdrawalPlan(row),
    statusBeforeClassEnd: statusBeforeClassEnd(row),
    createdBy: row.created_by ?? null,
    createdByName: row.creator?.name ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    attendanceCount: row.attendances?.[0]?.count ?? 0,
    classSchedule,
    teacherName: teachers.length > 0 ? teachers.join('、') : null,
  };
}

interface CopyFromClassStudentRow {
  student_id: string;
}

interface CopyFromClassPlan {
  sourceStudentIds: string[];
  toInsertStudentIds: string[];
  skipped: number;
}

export function buildCopyFromClassPlan(
  sourceEnrollments: ReadonlyArray<CopyFromClassStudentRow>,
  targetActiveEnrollments: ReadonlyArray<CopyFromClassStudentRow>,
): CopyFromClassPlan {
  const sourceStudentIds = Array.from(new Set(sourceEnrollments.map((row) => row.student_id)));
  const alreadyInSet = new Set(targetActiveEnrollments.map((row) => row.student_id));
  const toInsertStudentIds = sourceStudentIds.filter((studentId) => !alreadyInSet.has(studentId));

  return {
    sourceStudentIds,
    toInsertStudentIds,
    skipped: sourceStudentIds.length - toInsertStudentIds.length,
  };
}

// ============================================================
// Shared schemas
// ============================================================

const ErrorSchema = z
  .object({
    error: z.string(),
    code: z.string().optional(),
  })
  .openapi('EnrollmentError');

const OverQuotaErrorSchema = ErrorSchema.extend({
  quota: z.number().optional(),
  currentActive: z.number().optional(),
  adding: z.number().optional(),
});

const ScheduleConflictErrorSchema = ErrorSchema.extend({
  warnings: z.array(ScheduleConflictWarningSchema).optional(),
});

/** 期還沒建 → 回應：寫得出要建哪個期制、包含哪天的期；建期要財務權限 */
export function noBillingPeriodError(c: Context<AppEnv>, r: NoBillingPeriod) {
  const canOpen = hasPermission(c.get('permissions') ?? [], 'manage_finance');
  return c.json({ error: noBillingPeriodMessage(r, canOpen), code: 'NO_BILLING_PERIOD' }, 409);
}

/** 不收費卻沒有財務權限（整批沒寫）→ 回應 */
export const freeNeedsFinance = (c: Context<AppEnv>) =>
  c.json({ error: '不收費需要財務管理權限', code: 'FINANCE_REQUIRED' }, 403);

/** 批次／複製名單的方案不符（整批沒寫）→ 回應。文案說得出下一步 */
export function batchPlanError(
  c: Context<AppEnv>,
  outcome:
    NoBillingPeriod | ZeroAmount | NoLessonsLeft | { readonly status: 'invalid-fee-template' },
) {
  const canSetPrice = hasPermission(c.get('permissions') ?? [], 'manage_finance');
  switch (outcome.status) {
    case 'invalid-fee-template':
      return c.json(
        { error: '費用方案不存在、已停用或計費方式不符', code: 'INVALID_FEE_TEMPLATE' },
        400,
      );
    case 'no-billing-period':
      return noBillingPeriodError(c, outcome);
    case 'no-lessons-left':
      return c.json({ error: outcome.message, code: 'NO_LESSONS_LEFT' }, 400);
    case 'zero-amount-note-required':
      return c.json(
        {
          error: zeroAmountMessage(
            outcome,
            canSetPrice
              ? '這個方案是 0 元，整批不收費請勾「這批不收費」並寫原因'
              : '這個方案是 0 元，請交給有財務管理權限的人報名',
            '要逐筆報名寫原因',
          ),
          code: 'ZERO_AMOUNT_NOTE_REQUIRED',
        },
        400,
      );
  }
}

// ============================================================
// Routes
// ============================================================

const app = new OpenAPIHono<AppEnv>();

const EnrollmentEventKindSchema = z.enum(ENROLLMENT_EVENT_KINDS).openapi('EnrollmentEventKind');

/** 列表與事件計數共用的篩選參數 —— 計數數的就是列表那一批（#1507） */
const ListFilterQuerySchema = z.object({
  classId: DbUuidSchema.optional(),
  studentId: DbUuidSchema.optional(),
  /** 部分姓名，一次篩出多位學生（#1100 #30）；跟 `studentId` 同時給就兩個都要成立 */
  studentName: z.string().trim().min(1).max(50).optional(),
  campusId: DbUuidSchema.optional(),
  status: EnrollmentStatusSchema.optional(),
  /** 用這個費用方案的報名（#1314 F1b：費用方案頁「N 筆報名在用」連過來）；只篩 id，不碰計費 */
  feeTemplateId: DbUuidSchema.optional(),
  // 期間內「發生過事情」：新報名、退班（含到期結束）、暫停、作廢，判準見 list-query.ts
  from: z.string().date().optional(),
  to: z.string().date().optional(),
});

interface ListFilters {
  readonly orgId: string;
  readonly campusScope: CampusScope;
  readonly campusId?: string;
  readonly classId?: string;
  readonly studentId?: string;
  readonly studentName?: string;
  readonly status?: string;
  readonly feeTemplateId?: string;
}

function applyListFilters<
  T extends {
    eq(column: string, value: string): T;
    in(column: string, values: string[]): T;
    ilike(column: string, pattern: string): T;
  },
>(query: T, filters: ListFilters): T {
  let q = query.eq('org_id', filters.orgId);
  if (filters.classId) q = q.eq('class_id', filters.classId);
  if (filters.studentId) q = q.eq('student_id', filters.studentId);
  // select 那邊要配 `students!inner`（buildSelect 第三個參數），不然只是把 students 變成 null
  if (filters.studentName) q = q.ilike('students.name', studentNamePattern(filters.studentName));
  q = applyCampusFilter(q, 'classes.campus_id', filters.campusScope, filters.campusId);
  if (filters.status) q = q.eq('status', filters.status);
  if (filters.feeTemplateId) q = q.eq('fee_template_id', filters.feeTemplateId);
  return q;
}

// GET /api/enrollments
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Enrollments'],
    request: {
      query: ListFilterQuerySchema.extend({
        /** 只留期間內發生過這種事件的列（#1507）；沒給期間時只比狀態 */
        event: EnrollmentEventKindSchema.optional(),
        sort: z.enum(['createdAt', 'updatedAt']).optional(),
        /**
         * 有沒有開過帳單（`invoice_items.enrollment_id` 有沒有對到這筆報名）。
         *
         * 「報名＝開帳」的流程要找的是 **`false`** 那一邊：哪些報名還沒開過帳。
         * 這個判斷放在伺服器是因為前端算的話得先把所有帳單項目撈回去比對，
         * 而分頁一介入就必然算錯（撈回來的只有這一頁）。
         */
        hasInvoice: z
          .enum(['true', 'false'])
          .optional()
          .transform((value) => (value === undefined ? undefined : value === 'true')),
        /**
         * 只留**結束日還沒過**的（#3311，結束當天還算）：班級詳情的名單用。報名到期不改 status，
         * 不帶這條就會把已經結束的人當成還在班上。狀態照 `status` 或呼叫端自己挑（名單要列暫停的人）
         */
        current: z
          .enum(['true', 'false'])
          .optional()
          .transform((value) => value === 'true'),
        /** 配 `status`：跟著班結束的照結束前的狀態算（#3476）。「還沒開單」用，班結束了學費還是要開 */
        includeEnded: z
          .enum(['true', 'false'])
          .optional()
          .transform((value) => value === 'true'),
        page: z.coerce.number().int().min(1).default(1).optional(),
        pageSize: z.coerce.number().int().min(1).max(100).default(20).optional(),
      }),
    },
    responses: {
      200: {
        content: { 'application/json': { schema: EnrollmentListResponseSchema } },
        description: 'OK',
      },
      500: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Internal Server Error',
      },
    },
  }),
  async (c) => {
    const {
      classId,
      studentId,
      studentName,
      campusId,
      status,
      feeTemplateId,
      from,
      to,
      event,
      sort,
      hasInvoice,
      current,
      includeEnded,
      page = 1,
      pageSize = 20,
    } = c.req.valid('query');
    const orgId = c.get('orgId');
    const supabase = c.get('supabase');
    // **select 的 inner join 與下面的 applyCampusFilter 必須同一個判準**（#815）——
    // 問「會不會下條件」，不是問「使用者有沒有傳 campusId」
    let campusScope = getCampusScope(c);
    // #2864（計畫席 12-08）：分校權限只決定能不能打開學生，打開後整個人都看得到 ——
    // 查一位學生、而且他在範圍內（同 GET /students/{id} 的 outOfCampusScope），就給他全部分校的報名。
    // 指定了 campusId 照舊只給那一間
    if (
      studentId &&
      !campusId &&
      campusScope !== null &&
      !(await outOfCampusScope(supabase, orgId, studentId, campusScope))
    ) {
      campusScope = null;
    }

    let query = supabase
      .from('enrollments')
      .select(buildSelect(filtersCampus(campusScope, campusId), hasInvoice, !!studentName), {
        count: 'exact',
      })
      .order(sortColumn(sort), { ascending: false })
      .range((page - 1) * pageSize, page * pageSize - 1);
    query = applyListFilters(query, {
      orgId,
      campusScope,
      campusId,
      classId,
      studentId,
      studentName,
      status: includeEnded ? undefined : status,
      feeTemplateId,
    });
    if (includeEnded && status) {
      query = query.eq('enrollment_end_snapshots.status', status).or(orEndedWithClass(status));
    }

    // `true` 的過濾由 select 裡的 `!inner` 完成；`false` 要再下這一條
    // 兩個方向都先把作廢單的明細篩掉（#898）—— 作廢 = 收費項回到未開帳
    if (hasInvoice !== undefined) query = query.is('invoice_items.invoices.voided_at', null);
    if (hasInvoice === false) query = query.is('invoice_items', null);

    // 指定事件時，事件條件本身就帶著期間
    const today = getCurrentTaipeiDateString();
    const periodFilter = event
      ? eventFilter(event, from, to, today)
      : buildPeriodFilter(from, to, today);
    if (periodFilter) query = query.or(periodFilter);
    // 兩個 `or` 在 PostgREST 是 AND，不會吃掉期間條件
    if (current) query = query.or(currentEnrollmentOr(today));

    const { data, count, error } = await query;
    if (error) return c.json({ error: error.message }, 500);

    const total = count ?? 0;
    const finance = canWithdraw(c);
    let rows = (data ?? []).map((row) => ({
      ...toEnrollmentResponse(row),
      ...(finance ? { suspensions: suspensionsOf(row) } : {}),
    }));
    if (hasInvoice === false && rows.length > 0) {
      const { data: pending, error: pendingError } = await supabase
        .from('renewal_requests')
        .select('student_id')
        .eq('org_id', orgId)
        .eq('status', 'pending')
        .in('student_id', [...new Set(rows.map((r) => r.studentId))]);
      if (pendingError) return c.json({ error: pendingError.message }, 500);
      const paused = new Set((pending ?? []).map((r) => (r as { student_id: string }).student_id));
      rows = rows.map((r) => ({ ...r, renewalPending: paused.has(r.studentId) }));
    }
    return c.json(
      {
        data: rows,
        meta: { total, page, pageSize, totalPages: Math.ceil(total / pageSize) },
      },
      200,
    );
  },
);

// GET /api/enrollments/event-counts —— 報名進出 Hero 數字句與摘要（#1507）
app.openapi(
  createRoute({
    method: 'get',
    path: '/event-counts',
    tags: ['Enrollments'],
    request: { query: ListFilterQuerySchema },
    responses: {
      200: {
        content: {
          'application/json': {
            schema: z.object({
              // 數的是發生過的事：報了又退的人兩邊各算一次，加起來可以大於列表的 total
              data: z.object({
                joined: z.number(),
                left: z.number(),
                paused: z.number(),
                voided: z.number(),
              }),
            }),
          },
        },
        description: 'OK',
      },
      500: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Internal Server Error',
      },
    },
  }),
  async (c) => {
    const { from, to, ...rest } = c.req.valid('query');
    const supabase = c.get('supabase');
    const campusScope = getCampusScope(c);
    const filters: ListFilters = { orgId: c.get('orgId'), campusScope, ...rest };
    const today = getCurrentTaipeiDateString();
    // 分校條件走 classes 的 inner join，判準同列表（#815）
    // 型別標成 string：字面值會讓 supabase-js 去解析 select，配上泛型 filter 會遞迴過深
    const select: string =
      (filtersCampus(campusScope, rest.campusId) ? 'id, classes!inner(id)' : 'id') +
      (rest.studentName ? ', students!inner(name)' : '');

    const results = await Promise.all(
      ENROLLMENT_EVENT_KINDS.map(async (kind) => {
        const base = supabase.from('enrollments').select(select, { count: 'exact', head: true });
        let query = applyListFilters(base, filters);
        const condition = eventFilter(kind, from, to, today);
        if (condition) query = query.or(condition);
        const { count, error } = await query;
        return { kind, count: count ?? 0, error };
      }),
    );

    const failed = results.find((result) => result.error);
    if (failed?.error) return c.json({ error: failed.error.message }, 500);

    return c.json(
      {
        data: Object.fromEntries(results.map(({ kind, count }) => [kind, count])) as Record<
          (typeof ENROLLMENT_EVENT_KINDS)[number],
          number
        >,
      },
      200,
    );
  },
);

// POST /api/enrollments
app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['Enrollments'],
    request: { body: { content: { 'application/json': { schema: CreateEnrollmentSchema } } } },
    responses: {
      201: {
        content: {
          'application/json': {
            schema: z.object({
              data: EnrollmentSchema,
              warnings: z.array(ScheduleConflictWarningSchema).optional(),
              /** 開出來的第一期帳單（0 元單 `amount` 是 0，報名已是 active） */
              invoice: z.object({
                id: z.string(),
                invoiceNo: z.string().nullable(),
                amount: z.number(),
                dueDate: z.string(),
              }),
            }),
          },
        },
        description: 'Created',
      },
      400: {
        content: { 'application/json': { schema: OverQuotaErrorSchema } },
        description:
          '額滿；生效迄早於生效起或開課日；費用方案不符、金額改了沒寫原因、金額 0 沒寫原因、期限早於開帳日',
      },
      403: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: '議價、免費或改第一張帳單金額需要財務權限',
      },
      404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Not Found' },
      409: {
        content: { 'application/json': { schema: ScheduleConflictErrorSchema } },
        description: 'Conflict',
      },
      500: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Internal Server Error',
      },
    },
  }),
  async (c) => {
    const body = c.req.valid('json');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const supabase = c.get('supabase');
    // 台北時間，不是 UTC —— 這個值會直接寫進 enrollments.effective_from，
    // countEnrolledOn 靠它判斷在籍範圍（parent-class-logs-read.md 用它擋轉班過度
    // 曝光）。算錯一天不只是欄位差一天，是授權範圍差一天。見 lib/taipei-date.ts。
    const effectiveFrom = body.effectiveFrom ?? getCurrentTaipeiDateString();
    const effectiveTo = body.effectiveTo ?? null;
    const skipConflictCheck = body.skipConflictCheck === true;
    const firstInvoice = body.firstInvoice;
    const issuedAt = getCurrentTaipeiDateString();

    const dueError = dueBeforeIssueError(firstInvoice.dueDate, issuedAt);
    if (dueError) return c.json(dueError, 400);

    const preconditions = await checkEnrollmentPreconditions({
      supabase,
      orgId,
      classId: body.classId,
      studentIds: [body.studentId],
      effectiveFrom,
      effectiveTo,
      scope: getCampusScope(c),
    });

    if (preconditions.error) {
      switch (preconditions.error.code) {
        case 'CLASS_NOT_FOUND':
          return c.json({ error: preconditions.error.message, code: 'CLASS_NOT_FOUND' }, 404);
        case 'CLASS_ENDED':
        case 'ENROLLMENT_AFTER_CLASS_END':
        case 'CLASS_INACTIVE':
          return c.json(
            { error: preconditions.error.message, code: preconditions.error.code },
            400,
          );
        case 'SERVER_ERROR':
          return c.json({ error: preconditions.error.message, code: 'SERVER_ERROR' }, 500);
      }
    }

    if (!skipConflictCheck && preconditions.conflicts.length > 0) {
      return c.json(
        {
          error: 'SCHEDULE_CONFLICT',
          code: 'SCHEDULE_CONFLICT',
          // conflicts 是 readonly 陣列，OpenAPI schema 期望可變陣列，展開一層即可
          warnings: [...preconditions.conflicts],
        },
        409,
      );
    }

    // 名額判斷與寫入在同一個交易、鎖住班級（#1726 Q9）—— 先數再另一個請求寫，兩人會同時搶到最後一位
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '建立報名失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);

    let r: Awaited<ReturnType<typeof directEnrollWithFirstInvoice>>;
    try {
      r = await directEnrollWithFirstInvoice(pool, {
        orgId,
        userId,
        studentId: body.studentId,
        classId: body.classId,
        // 範圍外跟不存在一樣（c1，同 #2443）
        scope: getCampusScope(c),
        billingMode: body.billingMode,
        feeTemplateId: body.feeTemplateId,
        agreedAmount: body.agreedAmount ?? null,
        adjustmentNote: body.adjustmentNote ?? null,
        effectiveFrom,
        effectiveTo,
        amount: firstInvoice.amount ?? null,
        amountNote: firstInvoice.amountNote ?? null,
        issuedAt,
        // 開第一張單跟著報名走（manage_students）；議價／免費／改首期金額才要 manage_finance（12-07）
        canSetPrice: hasPermission(c.get('permissions') ?? [], 'manage_finance'),
        dueDate: firstInvoice.dueDate ?? null,
        sessionCount: firstInvoice.sessionCount ?? null,
        notes: body.notes ?? null,
      });
    } catch (err) {
      console.error('[enrollments] create with first invoice failed', err);
      return c.json({ error: '建立報名失敗' }, 500);
    }
    switch (r.status) {
      case 'not-found':
        return c.json({ error: '班級不存在', code: 'CLASS_NOT_FOUND' }, 404);
      case 'class-ended':
        return c.json(classEndedError(r.endDate), 400);
      case 'class-inactive':
        return c.json(CLASS_INACTIVE_ERROR, 400);
      case 'over-quota':
        return c.json(
          {
            error: '班級人數已達上限',
            code: 'OVER_QUOTA',
            quota: r.quota,
            currentActive: r.currentActive,
          },
          400,
        );
      case 'ends-too-early':
        return c.json({ error: r.message, code: 'EFFECTIVE_TO_TOO_EARLY' }, 400);
      case 'no-lessons-left':
        return c.json({ error: r.message, code: 'NO_LESSONS_LEFT' }, 400);
      case 'already-enrolled':
        return c.json({ error: '此學生已在此班', code: 'ALREADY_ENROLLED' }, 409);
      case 'no-billing-period':
        return noBillingPeriodError(c, r);
      case 'invalid-fee-template':
        return c.json(
          { error: '費用方案不存在、已停用或計費方式不符', code: 'INVALID_FEE_TEMPLATE' },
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
    const createdId = r.enrollmentId;
    const invoice = {
      id: r.invoiceId,
      invoiceNo: r.invoiceNo,
      amount: r.amount,
      dueDate: r.dueDate,
    };

    const { data, error } = await supabase
      .from('enrollments')
      .select(ENROLLMENT_ROW)
      .eq('id', createdId)
      .eq('org_id', orgId)
      .single();

    if (error) return c.json({ error: error.message }, 500);

    // 0 元單直接 active（同收款轉正式），回補已請整天假的出勤
    if (r.enrollmentStatus === 'active') {
      await syncLeaveAttendanceForEnrollment({
        supabase,
        orgId,
        studentId: body.studentId,
        classId: body.classId,
        effectiveFrom,
        effectiveTo,
        recordedBy: userId,
      });
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: data.id as string,
        // 報名沒有名字 —— 追問的形狀是「誰把**這個學生**加進**這個班**」（#846）
        resourceName: buildEnrollmentAuditResourceName(data),
        action: 'create',
        details: {
          ...buildEnrollmentCreateDetails(data as Record<string, unknown>),
          invoice_id: invoice.id,
          invoice_no: invoice.invoiceNo,
          amount: invoice.amount,
          due_date: invoice.dueDate,
        },
      },
      waitUntilFrom(c),
    );

    return c.json({ data: toEnrollmentResponse(data), invoice }, 201);
  },
);

/**
 * 單筆報名回應的列：跟列表 `buildSelect` 同形狀（`as const` 字面才拿得到列型別）；
 * schedules 給 classSchedule（#1314 SD1）
 */
const ENROLLMENT_ROW =
  'id, org_id, class_id, student_id, status, billing_mode, fee_template_id, agreed_amount, adjustment_note, effective_from, effective_to, notes, status_changed_at, status_reason, created_by, created_at, updated_at, classes(name, campus_id, campuses(name), courses(id, name), schedules(weekday, start_time, end_time, effective_from, effective_to, staff(display_name))), students(name, grade, schools(id, name, short_name)), creator:ba_user!created_by(name), enrollment_withdrawal_plans(last_day, reason, ended_at), enrollment_end_snapshots(status)' as const;

// PATCH /api/enrollments/:id
app.openapi(
  createRoute({
    method: 'patch',
    path: '/:id',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: UpdateEnrollmentSchema } } },
    },
    responses: {
      200: {
        content: { 'application/json': { schema: z.object({ data: EnrollmentSchema }) } },
        description: 'OK',
      },
      400: {
        content: { 'application/json': { schema: ErrorSchema } },
        description:
          '帶了不收的欄位（開始日不能改，#3313；計費走 PUT /{id}/billing，#3373；結束日走退班，#3559）',
      },
      404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Not Found' },
      500: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Server Error',
      },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const supabase = c.get('supabase');

    // #2493 W1：班在範圍外的報名跟不存在一樣（原本只看 org）
    const { data: inScope } = await findEnrollmentInScope(supabase, orgId, id, getCampusScope(c));
    if (!inScope) return c.json({ error: 'NOT_FOUND' }, 404);

    // 改動前先讀一次，稽核才寫得出改了什麼
    const { data: before } = await supabase
      .from('enrollments')
      .select('*')
      .eq('id', id)
      .eq('org_id', orgId)
      .single();

    const updates: Record<string, unknown> = {};
    if (body.notes !== undefined) updates['notes'] = body.notes;

    const { data, error } = await supabase
      .from('enrollments')
      .update(updates)
      .eq('id', id)
      .eq('org_id', orgId)
      .select(ENROLLMENT_ROW)
      .single();

    if (error) return c.json({ error: 'NOT_FOUND' }, 404);

    if (data.status === 'active') {
      await syncLeaveAttendanceForEnrollment({
        supabase,
        orgId,
        studentId: data.student_id,
        classId: data.class_id,
        effectiveFrom: data.effective_from,
        effectiveTo: data.effective_to ?? null,
        recordedBy: c.get('userId'),
      });
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: id,
        resourceName: buildEnrollmentAuditResourceName(data),
        action: 'update',
        details: auditFieldDiff(before as Record<string, unknown> | null, updates),
      },
      waitUntilFrom(c),
    );

    return c.json({ data: toEnrollmentResponse(data) }, 200);
  },
);

// ── 計費設定（R36，#3373）：先試算、再存 ─────────────────────
const BillingChangeSchema = z
  .object({
    billingMode: BillingModeSchema,
    feeTemplateId: DbUuidSchema,
    /** null＝照方案定價 */
    agreedAmount: z.number().int().min(0).nullable(),
    adjustmentNote: z.string().max(500).nullable(),
    /** 待繳費改成堂數制必填 */
    sessionCount: z.number().int().positive().nullable(),
  })
  .openapi('BillingChange');

const BillingChangePlanSchema = z
  .object({
    /** 待繳費：會作廢重開的那張；null＝不動帳單 */
    reissue: z
      .object({
        invoiceId: DbUuidSchema,
        invoiceNo: z.string().nullable(),
        oldTotal: z.number().int(),
        newTotal: z.number().int(),
        dueDate: z.string().date().nullable(),
        note: z.string().nullable(),
        reported: z.boolean(),
      })
      .nullable(),
    /** 付過錢的：新方式從哪天起算 */
    from: z.string().date().nullable(),
    sessionsLeft: z.number().int().nullable(),
  })
  .openapi('BillingChangePlan');

const BILLING_CHANGE_ERROR: Record<BillingChangeError, { status: 400 | 404 | 409; error: string }> =
  {
    'not-found': { status: 404, error: '找不到這筆報名' },
    closed: { status: 409, error: '這筆報名已經退班或作廢，不能改計費方式' },
    'invalid-fee-template': { status: 400, error: '這個方案不能用，請重新選一個' },
    'session-count-required': { status: 400, error: '請填買幾堂' },
    'note-required': { status: 400, error: '金額跟定價不同，或算出來是 0 元，請寫原因' },
    'many-invoices': {
      status: 409,
      error: '這筆報名有兩筆以上還沒繳的學費，請先到帳單把多的作廢',
    },
    'negative-total': { status: 409, error: '帳單上的折扣比新的學費還多，請先到帳單調整' },
    'pack-refunded': {
      status: 409,
      error: '這張帳單的堂數退過，請先到帳單撤回那筆退費再改方案',
    },
    stale: { status: 409, error: '帳單剛剛有變動，請看過新的金額再存一次' },
  };

const BillingErrorResponses = {
  400: { content: { 'application/json': { schema: ErrorSchema } }, description: '資料不對' },
  403: {
    content: { 'application/json': { schema: ErrorSchema } },
    description: '需要「財務管理」權限',
  },
  404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Not Found' },
  409: {
    content: { 'application/json': { schema: ErrorSchema } },
    description: '已退班／有兩筆未繳學費／合計會變負數／跟試算不一樣',
  },
  500: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Server Error' },
};

/** 試算與存檔共用：權限、範圍、跑 `changeBilling`、錯誤轉成回應 */
async function runBillingChange(
  c: Context<AppEnv>,
  id: string,
  body: z.infer<typeof BillingChangeSchema>,
  expected?: Pick<BillingChangePlan, 'reissue' | 'from'>,
) {
  if (!hasPermission(c.get('permissions') ?? [], 'manage_finance')) {
    return {
      status: 403,
      body: { error: '改計費設定需要「財務管理」權限', code: 'FINANCE_REQUIRED' },
    } as const;
  }
  const orgId = c.get('orgId');
  const { data: inScope } = await findEnrollmentInScope(
    c.get('supabase'),
    orgId,
    id,
    getCampusScope(c),
  );
  if (!inScope) return { status: 404, body: { error: 'NOT_FOUND', code: 'NOT_FOUND' } } as const;
  const pool = getAuth(c).pool;
  if (!pool) {
    return { status: 500, body: { error: '伺服器錯誤', code: 'DB_POOL_UNAVAILABLE' } } as const;
  }
  try {
    const result = await changeBilling(
      pool,
      {
        ...body,
        orgId,
        userId: c.get('userId'),
        enrollmentId: id,
        today: getCurrentTaipeiDateString(),
      },
      expected,
    );
    if (!result.ok) {
      if (typeof result.reason === 'object') {
        // 走到這裡已經有財務權限
        const error = noBillingPeriodMessage(result.reason, true, '再存一次');
        return { status: 409, body: { error, code: result.reason.status } } as const;
      }
      const { status, error } = BILLING_CHANGE_ERROR[result.reason];
      return { status, body: { error, code: result.reason } } as const;
    }
    return { status: 200, result } as const;
  } catch (err) {
    console.error('[enrollments] billing change failed', err);
    return { status: 500, body: { error: '沒有存成，請再試一次', code: 'SERVER_ERROR' } } as const;
  }
}

// POST /api/enrollments/:id/billing/preview —— 只試算，什麼都不寫
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/billing/preview',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: BillingChangeSchema } } },
    },
    responses: {
      200: {
        content: { 'application/json': { schema: z.object({ data: BillingChangePlanSchema }) } },
        description: 'OK',
      },
      ...BillingErrorResponses,
    },
  }),
  async (c) => {
    const r = await runBillingChange(c, c.req.valid('param').id, c.req.valid('json'));
    if (r.status !== 200) return c.json(r.body, r.status);
    return c.json({ data: r.result.plan }, 200);
  },
);

// PUT /api/enrollments/:id/billing —— 照試算存；待繳費的同時作廢舊單、重開新單
app.openapi(
  createRoute({
    method: 'put',
    path: '/{id}/billing',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: BillingChangeSchema.extend({
              /** 畫面上看到的試算；跟現在算的不同就不寫（409） */
              expected: BillingChangePlanSchema.pick({ reissue: true, from: true }),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        content: {
          'application/json': {
            schema: z.object({
              data: EnrollmentSchema,
              plan: BillingChangePlanSchema,
              /** 報名因此轉正式、繳費前有刷卡，要行政自己補「有來」的堂（#3490）；null＝讀不到 */
              arrivalsToMark: z.array(ArrivalsSchema).nullable(),
            }),
          },
        },
        description: 'OK',
      },
      ...BillingErrorResponses,
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { expected, ...body } = c.req.valid('json');
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const read = () =>
      supabase
        .from('enrollments')
        .select(ENROLLMENT_ROW)
        .eq('id', id)
        .eq('org_id', orgId)
        .maybeSingle();
    const { data: before } = await read();
    const r = await runBillingChange(c, id, body, expected);
    if (r.status !== 200) return c.json(r.body, r.status);
    const { plan, reopened } = r.result;
    const { data: after } = await read();
    if (!after) return c.json({ error: '已經存好，但重新讀取失敗，請重新整理' }, 500);

    const wu = waitUntilFrom(c);
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: id,
        resourceName: buildEnrollmentAuditResourceName(after),
        action: 'update',
        details: {
          ...auditFieldDiff(before as Record<string, unknown> | null, {
            billing_mode: body.billingMode,
            fee_template_id: body.feeTemplateId,
            agreed_amount: body.agreedAmount,
            adjustment_note: body.adjustmentNote,
          }),
          ...(plan.from ? { billingFrom: plan.from } : {}),
        },
      },
      wu,
    );
    if (plan.reissue && reopened) {
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'invoice',
          resourceId: plan.reissue.invoiceId,
          action: 'invoice.void',
          details: {
            via: 'enrollment.billing',
            total: plan.reissue.oldTotal,
            reopenedId: reopened.id,
            reopenedTotal: plan.reissue.newTotal,
          },
        },
        wu,
      );
      await afterActivated(c, reopened.id, reopened, { via: 'zero_invoice' });
    }
    return c.json(
      {
        data: toEnrollmentResponse(after),
        plan,
        arrivalsToMark: await arrivalsToMark(c, reopened?.activated ?? []),
      },
      200,
    );
  },
);

const canWithdraw = (c: Context<AppEnv>) =>
  hasPermission(c.get('permissions') ?? [], 'manage_finance');
const WITHDRAW_FORBIDDEN = {
  error: 'FINANCE_REQUIRED',
  message: '退班要「財務管理」權限',
} as const;
const TRANSFER_FORBIDDEN = {
  error: 'FINANCE_REQUIRED',
  message: '轉班要「財務管理」權限',
} as const;
const SUSPEND_FORBIDDEN = {
  error: 'FINANCE_REQUIRED',
  message: '停權與恢復要「財務管理」權限',
} as const;

type WithdrawalFailure =
  SettlementError | 'stale' | 'negative' | 'amount-invalid' | 'note-required';

const WITHDRAWAL_MESSAGE: Record<WithdrawalFailure, string> = {
  'not-found': '找不到這筆報名',
  closed: '這筆報名已經退班或作廢了，請重新整理',
  'class-ended': '這個班已經結束了。要退錢或少收，請到「班結束後要處理」決定',
  'before-start': '最後上課日不能早於報名開始日。還沒上過課、也沒繳過錢的，請改用「移除」',
  'too-early': '最後上課日不能早於最後一次出席的那天',
  'too-late': '最後上課日不能晚於這班的結束日',
  future: '最後上課日不能晚於今天',
  stale: '帳單、出席或訂餐剛剛有變動，請看過新的金額再按一次',
  negative: '減掉之後帳單會變成負數，請先到帳單改折扣的金額',
  'amount-invalid': '退錢、少收或還沒開帳的金額不對，請重新填',
  'note-required': '請寫帳單這樣處理的原因（家長看不到）',
};

const SCHEDULE_MESSAGE = {
  'not-future': '預定退班要選明天以後的日期；今天就不上了，請直接退班',
  'no-plan': '這筆報名沒有預定退班，請重新整理',
};

const withdrawalError = (reason: WithdrawalFailure) => ({
  error: reason,
  message: WITHDRAWAL_MESSAGE[reason],
});

const SettlementInvoiceSchema = z.object({
  id: z.string(),
  invoiceNo: z.string().nullable(),
  type: z.enum(['tuition', 'session_pack']),
  periodName: z.string().nullable(),
  periodMonth: z.string().nullable(),
  /** 上了幾堂；按天折算或還沒排課時是天數。`total` 0＝看不出涵蓋哪一段，全部都要收 */
  usage: z.object({ used: z.number(), total: z.number(), unit: z.enum(['session', 'day']) }),
  /** 這班在這張帳單上的錢 */
  amount: z.number(),
  /** 同一張帳單上別班、餐費的錢 */
  othersAmount: z.number(),
  /** 整張帳單已收淨額 */
  netPaid: z.number(),
  /** 最多能少收多少：這班在這張帳單剩下的學費 */
  maxWaive: z.number(),
  /** 最後上課日之後、這期還能免的堂數（少收平均記到這幾堂，每堂至少 1 元） */
  laterSessions: z.number(),
});

const WithdrawalPlanSchema = z
  .object({
    lastDay: z.string(),
    /** 還沒上過課、可以選「一堂都不上」的人的開始日；其他人是 null（#3539） */
    startDay: z.string().nullable(),
    /** 這份試算是一堂都不上 */
    noClass: z.boolean(),
    minDay: z.string(),
    /** 最晚能選哪天；沒有結束日是 null。晚於今天＝預定（#3405） */
    maxDay: z.string().nullable(),
    today: z.string(),
    /** 已經預定的；`due`：那天過了，等著算帳 */
    scheduled: z.object({ lastDay: z.string(), reason: z.string(), due: z.boolean() }).nullable(),
    finishToday: z.boolean(),
    lastDayUntil: z.string().nullable(),
    /** 今天這班還沒開始的課（`HH:MM`） */
    upcoming: z.array(z.string()),
    /** 今天這班已經有課開始了 */
    startedToday: z.boolean(),
    /** 家長說已轉帳、還沒對帳的 */
    pendingReports: z.array(
      z.object({
        invoiceId: z.string(),
        amount: z.number().nullable(),
        last5: z.string().nullable(),
      }),
    ),
    /** 這班的帳單，沒繳清、已繳清都列：每張填少收或全部照收（#3477） */
    invoices: z.array(SettlementInvoiceSchema),
    /** 最後上課日那期（含之前）還沒開學費的：財務填多少就當場開，0 也開 */
    unbilled: z.array(
      z.object({
        periodMonth: z.string().nullable(),
        billingPeriodId: z.string().nullable(),
        periodName: z.string().nullable(),
        usage: z.object({
          used: z.number(),
          total: z.number(),
          unit: z.enum(['session', 'day']),
        }),
        /** 這段到最後上課日要上幾堂（同整批開帳的算法，數不到 null）；當場開的學費明細記成 billed_sessions（#3501） */
        billedSessions: z.number().nullable(),
      }),
    ),
    /** 最後上課日之後訂的餐，那天在這間分校沒有別的課 */
    meals: z.array(
      z.object({ date: z.string(), unitPrice: z.number(), invoiceId: z.string().nullable() }),
    ),
    /** 吃過、還沒開進帳單的餐：照收 */
    unbilledMeals: z.object({ count: z.number(), amount: z.number() }),
  })
  .openapi('WithdrawalPlan');

/** `message` 是給行政看的那句 */
const WithdrawalErrorSchema = ErrorSchema.extend({ message: z.string() });

const WITHDRAWAL_ERRORS = {
  400: {
    content: { 'application/json': { schema: WithdrawalErrorSchema } },
    description: '日期或報名狀態不對',
  },
  403: {
    content: { 'application/json': { schema: WithdrawalErrorSchema } },
    description: '要財務管理權限',
  },
  404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Not Found' },
  500: {
    content: { 'application/json': { schema: ErrorSchema } },
    description: 'Internal Server Error',
  },
};

/** 退班與轉班（#3299）共用的舊班那一段 */
const WITHDRAWAL_BODY = {
  /** 不給＝`noClass` */
  lastDay: z.string().date().optional(),
  /** 一堂都不上：日期由伺服器在這一刻算，過了午夜才按也不會錯（#3539） */
  noClass: z.boolean().default(false),
  finishToday: z.boolean().default(false),
  reason: z.string().trim().min(1).max(500),
  /**
   * 這班的每張帳單都要有：`waive` 少收多少、null＝全部照收；`total`／`netPaid` 是畫面上看到的，
   * 跟伺服器鎖住後重算的不同就 409
   */
  invoices: z
    .array(
      z.object({
        id: DbUuidSchema,
        // 上限同 parent-requests 的金額欄
        waive: z.number().int().positive().max(1_000_000).nullable(),
        total: z.number().int(),
        netPaid: z.number().int(),
      }),
    )
    .max(100),
  /** 還沒開帳的月或期都要有：填多少就開多少，0 也開 */
  unbilled: z
    .array(
      z.object({
        periodMonth: z.string().date().nullable(),
        billingPeriodId: DbUuidSchema.nullable(),
        amount: z.number().int().nonnegative().max(1_000_000),
      }),
    )
    .max(24)
    .default([]),
  /** 照收、少收、不收的原因（家長看不到）；跟退班原因分開 */
  keepNote: z.string().trim().max(500).nullable().default(null),
  cancelMeals: z.array(z.string().date()).max(200).default([]),
};
const PICK_LAST_DAY = { message: '請選最後上課日', path: ['lastDay'] };

// GET /api/enrollments/:id/withdrawal —— 退班視窗：帳單、餐、能選的日期；改日期就帶 lastDay 再問一次（#3300）
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/withdrawal',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      query: z.object({
        lastDay: z.string().date().optional(),
        noClass: z.literal('true').optional(),
        finishToday: z.enum(['true', 'false']).optional(),
      }),
    },
    responses: {
      200: {
        content: { 'application/json': { schema: z.object({ data: WithdrawalPlanSchema }) } },
        description: 'OK',
      },
      ...WITHDRAWAL_ERRORS,
    },
  }),
  async (c) => {
    if (!canWithdraw(c)) return c.json(WITHDRAW_FORBIDDEN, 403);
    const { id } = c.req.valid('param');
    const { lastDay, noClass, finishToday } = c.req.valid('query');
    const orgId = c.get('orgId');
    const { data: inScope } = await findEnrollmentInScope(
      c.get('supabase'),
      orgId,
      id,
      getCampusScope(c),
    );
    if (!inScope) return c.json({ error: 'NOT_FOUND' }, 404);
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: 'DB_POOL_UNAVAILABLE' }, 500);
    const result = await planSettlement(pool, {
      orgId,
      enrollmentId: id,
      today: getCurrentTaipeiDateString(),
      now: taipeiTimeNow(),
      lastDay,
      noClass: noClass === 'true',
      finishToday: finishToday === undefined ? undefined : finishToday === 'true',
    });
    if (!result.ok) {
      if (result.reason === 'not-found') return c.json({ error: 'NOT_FOUND' }, 404);
      return c.json(withdrawalError(result.reason), 400);
    }
    const { plan } = result;
    return c.json(
      {
        data: {
          ...plan,
          upcoming: [...plan.upcoming],
          pendingReports: [...plan.pendingReports],
          // 最後上課日之後那幾堂的 id 是伺服器自己用的，不給
          invoices: plan.invoices.map(({ later: _later, ...invoice }) => invoice),
          unbilled: [...plan.unbilled],
          meals: [...plan.meals],
          unbilledMeals: plan.unbilledMeals,
        },
      },
      200,
    );
  },
);

// POST /api/enrollments/:id/withdrawal —— 退班：最後上課日、未繳帳單、之後的餐同一筆交易（#3300）
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/withdrawal',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.object(WITHDRAWAL_BODY).refine((b) => b.noClass || b.lastDay, PICK_LAST_DAY),
          },
        },
      },
    },
    responses: {
      200: {
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({
                lastDay: z.string(),
                /** 還要收、可以退：處理完之後的合計 */
                due: z.number(),
                refund: z.number(),
                /** 同一張帳單付清讓別班轉正式、繳費前有刷卡，要行政自己補「有來」的堂（#3490）；null＝讀不到 */
                arrivalsToMark: z.array(ArrivalsSchema).nullable(),
              }),
            }),
          },
        },
        description: 'OK',
      },
      ...WITHDRAWAL_ERRORS,
      409: {
        content: { 'application/json': { schema: WithdrawalErrorSchema } },
        description: 'Conflict',
      },
    },
  }),
  async (c) => {
    if (!canWithdraw(c)) return c.json(WITHDRAW_FORBIDDEN, 403);
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const supabase = c.get('supabase');
    const { data: inScope } = await findEnrollmentInScope(supabase, orgId, id, getCampusScope(c));
    if (!inScope) return c.json({ error: 'NOT_FOUND' }, 404);
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: 'DB_POOL_UNAVAILABLE' }, 500);
    const { data: before } = await supabase
      .from('enrollments')
      .select(ENROLLMENT_ROW)
      .eq('id', id)
      .eq('org_id', orgId)
      .single();

    const result = await withdrawWithSettlement(pool, {
      orgId,
      userId,
      enrollmentId: id,
      today: getCurrentTaipeiDateString(),
      now: taipeiTimeNow(),
      ...body,
    });
    if (!result.ok) {
      const { reason } = result;
      if (reason === 'not-found') return c.json({ error: 'NOT_FOUND' }, 404);
      if (reason === 'stale' || reason === 'negative') return c.json(withdrawalError(reason), 409);
      return c.json(withdrawalError(reason), 400);
    }
    // A 班少收讓同一張付清：B 轉正式、申請完成之後的事（同收款付清，#3477）
    for (const p of result.paidOff) {
      if (p.activated.length > 0 || p.completed.length > 0) {
        await afterActivated(c, p.invoiceId, p, { via: 'withdrawal', enrollmentId: id });
      }
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: id,
        resourceName: before ? buildEnrollmentAuditResourceName(before) : undefined,
        action: 'update',
        details: {
          before: { status: before?.status ?? null },
          after: {
            status: 'withdrawal',
            status_reason: body.reason,
            effective_to: result.lastDay,
            last_day_until: result.lastDayUntil,
          },
          // 動了哪幾張帳單、少收多少、當場開了哪幾張：之後查得到這筆應收為什麼變了
          invoices: result.invoices,
          opened: result.opened,
          keep_note: body.keepNote,
          mealsCancelled: result.mealsCancelled,
          attendanceCleared: result.attendanceCleared,
        },
      },
      waitUntilFrom(c),
    );
    return c.json(
      {
        data: {
          lastDay: result.lastDay,
          due: result.due,
          refund: result.refund,
          arrivalsToMark: await arrivalsToMark(
            c,
            result.paidOff.flatMap((p) => p.activated),
          ),
        },
      },
      200,
    );
  },
);

// ============================================================
// 轉班（R21，#3299 設計第 2 版）：舊班照退班結算＋新班照直接報名，同一個交易；新班直接正式
// ============================================================
const TRANSFER_MESSAGE: Record<TransferBlock, string> = {
  'pending-payment': '還沒繳費轉正式，不能轉班。請先移除，再報新班',
  suspended: '停權中，請先恢復再轉班',
  'same-class': '要轉到別的班',
  overlap: '新班的開始日要晚於舊班的最後上課日（同一天不收兩次）',
  'class-not-found': '找不到要轉去的班',
  'class-ended': '要轉去的班已經結束了',
  'class-inactive': '要轉去的班已停用',
  full: '要轉去的班額滿了',
};
const TRANSFER_STATUS: Record<TransferBlock, 400 | 404 | 409> = {
  'pending-payment': 409,
  suspended: 409,
  'same-class': 400,
  overlap: 400,
  'class-not-found': 404,
  'class-ended': 409,
  'class-inactive': 409,
  full: 409,
};
const transferError = (reason: TransferBlock) => ({
  error: reason,
  message: TRANSFER_MESSAGE[reason],
});
const isTransferBlock = (r: string): r is TransferBlock => r in TRANSFER_MESSAGE;

/** 新班開不成：照直接報名同一套字與狀態碼（`POST /api/enrollments`） */
function firstInvoiceFailure(r: Exclude<FirstInvoiceOutcome, { status: 'done' }>): {
  status: 400 | 403 | 409;
  body: { error: string; message: string; suggested?: number };
} {
  switch (r.status) {
    case 'already-enrolled':
      return {
        status: 409,
        body: { error: 'ALREADY_ENROLLED', message: '這個學生已經在要轉去的班了' },
      };
    case 'invalid-fee-template':
      return {
        status: 400,
        body: { error: 'INVALID_FEE_TEMPLATE', message: '費用方案不存在、已停用或計費方式不符' },
      };
    case 'no-billing-period':
      // 轉班要 manage_finance，看得到「請先建立」那一句
      return {
        status: 409,
        body: { error: 'NO_BILLING_PERIOD', message: noBillingPeriodMessage(r, true, '再轉班') },
      };
    case 'no-lessons-left':
      return { status: 400, body: { error: 'NO_LESSONS_LEFT', message: r.message } };
    case 'amount-note-required':
      return {
        status: 400,
        body: {
          error: 'AMOUNT_NOTE_REQUIRED',
          message: '新班第一張帳單金額跟試算不同，要寫原因',
          suggested: r.suggested,
        },
      };
    case 'zero-amount-note-required':
      return {
        status: 400,
        body: {
          error: 'ZERO_AMOUNT_NOTE_REQUIRED',
          message: zeroAmountMessage(r, '0 元要寫原因（為什麼不收）', '要寫原因（為什麼不收）'),
        },
      };
    case 'finance-required':
      return {
        status: 403,
        body: { error: 'FINANCE_REQUIRED', message: '議價、免費或改第一張帳單金額需要財務權限' },
      };
  }
}

const TRANSFER_ERRORS = {
  ...WITHDRAWAL_ERRORS,
  409: {
    content: { 'application/json': { schema: WithdrawalErrorSchema } },
    description: '待繳費、停權、額滿、已結束，或視窗開著時資料變了',
  },
};

// GET /api/enrollments/:id/transfer —— 轉班視窗：舊班結算（同退班視窗）、能不能轉、同不同分校
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/transfer',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      query: z.object({
        classId: DbUuidSchema,
        startDate: z.string().date(),
        lastDay: z.string().date().optional(),
        noClass: z.literal('true').optional(),
        finishToday: z.enum(['true', 'false']).optional(),
      }),
    },
    responses: {
      200: {
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({
                plan: WithdrawalPlanSchema,
                /** 不能轉的原因；null＝可以 */
                block: z.object({ error: z.string(), message: z.string() }).nullable(),
                /** 同分校：舊班這次可以退的錢直接抵新班第一張（換分校不抵） */
                sameCampus: z.boolean(),
              }),
            }),
          },
        },
        description: 'OK',
      },
      ...WITHDRAWAL_ERRORS,
    },
  }),
  async (c) => {
    if (!canWithdraw(c)) return c.json(TRANSFER_FORBIDDEN, 403);
    const { id } = c.req.valid('param');
    const q = c.req.valid('query');
    const orgId = c.get('orgId');
    const scope = getCampusScope(c);
    const { data: inScope } = await findEnrollmentInScope(c.get('supabase'), orgId, id, scope);
    if (!inScope) return c.json({ error: 'NOT_FOUND' }, 404);
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: 'DB_POOL_UNAVAILABLE' }, 500);
    const result = await planTransfer(pool, {
      orgId,
      enrollmentId: id,
      today: getCurrentTaipeiDateString(),
      now: taipeiTimeNow(),
      lastDay: q.lastDay,
      noClass: q.noClass === 'true',
      finishToday: q.finishToday === undefined ? undefined : q.finishToday === 'true',
      scope,
      classId: q.classId,
      startDate: q.startDate,
    });
    if (!result.ok) {
      if (result.reason === 'not-found') return c.json({ error: 'NOT_FOUND' }, 404);
      return c.json(withdrawalError(result.reason), 400);
    }
    const { plan } = result;
    return c.json(
      {
        data: {
          plan: {
            ...plan,
            upcoming: [...plan.upcoming],
            pendingReports: [...plan.pendingReports],
            invoices: plan.invoices.map(({ later: _later, ...invoice }) => invoice),
            unbilled: [...plan.unbilled],
            meals: [...plan.meals],
            unbilledMeals: plan.unbilledMeals,
          },
          block: result.block ? transferError(result.block) : null,
          sameCampus: result.sameCampus,
        },
      },
      200,
    );
  },
);

// POST /api/enrollments/:id/transfer —— 轉班：新班報名＋舊班結算＋同分校折抵，同一筆交易
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/transfer',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z
              .object({
                ...WITHDRAWAL_BODY,
                classId: DbUuidSchema,
                /** 新班從哪天開始；可以是過去，要晚於舊班最後上課日 */
                startDate: z.string().date(),
                billingMode: BillingModeSchema,
                feeTemplateId: DbUuidSchema,
                agreedAmount: z.number().int().min(0).optional(),
                adjustmentNote: z.string().max(500).optional(),
                /** 新班第一張：同直接報名。堂數制的堂數、金額都能改（改了金額要寫原因） */
                firstInvoice: z.object({
                  amount: z.number().int().min(0).optional(),
                  amountNote: z.string().max(500).optional(),
                  dueDate: z.string().date().optional(),
                  sessionCount: z.number().int().min(1).optional(),
                }),
              })
              .refine((b) => b.noClass || b.lastDay, PICK_LAST_DAY)
              .refine((b) => b.billingMode !== 'session_pack' || !!b.firstInvoice.sessionCount, {
                message: '堂數制要有堂數',
                path: ['firstInvoice', 'sessionCount'],
              }),
          },
        },
      },
    },
    responses: {
      200: {
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({
                enrollmentId: z.string(),
                invoice: FirstInvoiceResultSchema,
                /** 轉班折抵：從舊班哪張抵了多少（換分校是空的） */
                credits: z.array(z.object({ fromInvoiceId: z.string(), amount: z.number() })),
                /** 新班那張抵完還要繳 */
                newDue: z.number(),
                /** 舊班處理完：還要收、抵完還多（要退給家長） */
                oldDue: z.number(),
                refund: z.number(),
                lastDay: z.string(),
                /** 開始日早於今天、那幾天刷過卡的堂：給行政自己補（#3490）；讀不到是 null */
                arrivalsToMark: z.array(ArrivalsSchema).nullable(),
              }),
            }),
          },
        },
        description: 'OK',
      },
      ...TRANSFER_ERRORS,
    },
  }),
  async (c) => {
    if (!canWithdraw(c)) return c.json(TRANSFER_FORBIDDEN, 403);
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const supabase = c.get('supabase');
    const scope = getCampusScope(c);
    const { data: inScope } = await findEnrollmentInScope(supabase, orgId, id, scope);
    if (!inScope) return c.json({ error: 'NOT_FOUND' }, 404);
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: 'DB_POOL_UNAVAILABLE' }, 500);
    const issuedAt = getCurrentTaipeiDateString();
    const dueError = dueBeforeIssueError(body.firstInvoice.dueDate, issuedAt);
    if (dueError) return c.json({ error: dueError.code, message: dueError.error }, 400);
    const { data: before } = await supabase
      .from('enrollments')
      .select(ENROLLMENT_ROW)
      .eq('id', id)
      .eq('org_id', orgId)
      .single();

    const result = await transferWithSettlement(pool, {
      orgId,
      userId,
      enrollmentId: id,
      today: issuedAt,
      now: taipeiTimeNow(),
      lastDay: body.lastDay,
      noClass: body.noClass,
      finishToday: body.finishToday,
      reason: body.reason,
      invoices: body.invoices,
      unbilled: body.unbilled,
      keepNote: body.keepNote,
      cancelMeals: body.cancelMeals,
      scope,
      classId: body.classId,
      startDate: body.startDate,
      billingMode: body.billingMode,
      feeTemplateId: body.feeTemplateId,
      agreedAmount: body.agreedAmount ?? null,
      adjustmentNote: body.adjustmentNote ?? null,
      amount: body.firstInvoice.amount ?? null,
      amountNote: body.firstInvoice.amountNote ?? null,
      issuedAt,
      dueDate: body.firstInvoice.dueDate ?? null,
      sessionCount: body.firstInvoice.sessionCount ?? null,
      // 轉班本來就要 manage_finance（canWithdraw），議價、改首期金額照直接報名的規則
      canSetPrice: true,
    });
    if (!result.ok) {
      const { reason } = result;
      if (reason === 'first-invoice') {
        const f = firstInvoiceFailure(
          result.outcome as Exclude<FirstInvoiceOutcome, { status: 'done' }>,
        );
        return c.json(f.body, f.status);
      }
      if (reason === 'not-found') return c.json({ error: 'NOT_FOUND' }, 404);
      if (isTransferBlock(reason)) {
        const status = TRANSFER_STATUS[reason];
        if (status === 404) return c.json({ error: 'NOT_FOUND' }, 404);
        return c.json(transferError(reason), status);
      }
      if (reason === 'stale' || reason === 'negative') return c.json(withdrawalError(reason), 409);
      return c.json(withdrawalError(reason), 400);
    }

    // 以下都在 commit 之後：錢與報名已經寫好，任何一步失敗只記 log，不能回 500 讓人以為沒轉（二讀 3）
    const studentId = before?.student_id as string;
    // 新班直接正式：已請好的整天假補成請假，再把今天刷過的卡算進還沒下課的那堂（同收款轉正式的
    // afterActivated；不直接走它，因為它的稽核寫「待繳費 → 正式」，轉班沒有待繳費那一段）
    await syncLeaveAttendanceForEnrollment({
      supabase,
      orgId,
      studentId,
      classId: body.classId,
      effectiveFrom: body.startDate,
      effectiveTo: null,
      recordedBy: userId,
    })
      .catch((err: unknown) =>
        console.error('[enrollments] 轉班後回補請假出勤失敗（已轉班）:', err),
      )
      .then(() => fillActivatedAttendance(supabase, orgId, { studentId, classId: body.classId }))
      .catch((err: unknown) => console.error('[enrollments] 轉班後補刷卡出席失敗（已轉班）:', err));
    // 舊班少收讓同一張帳單付清：別班轉正式、申請完成之後的事（同退班）
    for (const p of result.paidOff) {
      if (p.activated.length > 0 || p.completed.length > 0) {
        await afterActivated(c, p.invoiceId, p, { via: 'withdrawal', enrollmentId: id }).catch(
          (err: unknown) =>
            console.error('[enrollments] 轉班後別班轉正式的收尾失敗（已轉班）:', err),
        );
      }
    }
    // 新報名自己的「誰把這個學生加進這個班」（同直接報名的 create），寫明從哪一筆轉來
    const { data: created } = await supabase
      .from('enrollments')
      .select(ENROLLMENT_ROW)
      .eq('id', result.enrollmentId)
      .eq('org_id', orgId)
      .maybeSingle();
    if (created) {
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'enrollment',
          resourceId: result.enrollmentId,
          resourceName: buildEnrollmentAuditResourceName(created),
          action: 'create',
          details: {
            ...buildEnrollmentCreateDetails(created as Record<string, unknown>),
            invoice_id: result.invoiceId,
            invoice_no: result.invoiceNo,
            amount: result.amount,
            transferred_from_enrollment_id: id,
            credits: result.credits,
          },
        },
        waitUntilFrom(c),
      );
    }
    // 開始日早於今天：那幾天刷過卡的堂列給行政自己補（#3490，不是收款也轉正式的那幾條路一樣只提醒）
    const arrivals = await arrivalsToMark(c, [
      {
        id: result.enrollmentId,
        studentId,
        studentName: '',
        className: '',
        classId: body.classId,
        effectiveFrom: body.startDate,
        effectiveTo: null,
      },
    ]);
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: id,
        resourceName: before ? buildEnrollmentAuditResourceName(before) : undefined,
        action: 'update',
        details: {
          before: { status: before?.status ?? null },
          after: { status: 'withdrawal', status_reason: body.reason, effective_to: result.lastDay },
          transfer: {
            to_enrollment_id: result.enrollmentId,
            to_class_id: body.classId,
            start_date: body.startDate,
            invoice_id: result.invoiceId,
            amount: result.amount,
            credits: result.credits,
            same_campus: result.sameCampus,
          },
          invoices: result.settled.invoices,
          opened: result.settled.opened,
          keep_note: body.keepNote,
          mealsCancelled: result.settled.mealsCancelled,
          attendanceCleared: result.settled.attendanceCleared,
        },
      },
      waitUntilFrom(c),
    );
    return c.json(
      {
        data: {
          enrollmentId: result.enrollmentId,
          invoice: {
            id: result.invoiceId,
            invoiceNo: result.invoiceNo,
            amount: result.amount,
            dueDate: result.dueDate,
          },
          credits: result.credits.map((x) => ({
            fromInvoiceId: x.fromInvoiceId,
            amount: x.amount,
          })),
          newDue: result.newDue,
          oldDue: result.oldDue,
          refund: result.refund,
          lastDay: result.lastDay,
          arrivalsToMark: arrivals,
        },
      },
      200,
    );
  },
);

const ScheduledSchema = z.object({
  data: z.object({
    /** 預定期間開過只算到這天的學費，差的那段要另外補收；沒有是 null */
    shortBilledTo: z.string().nullable(),
  }),
});

/** 預定與取消預定共用：權限、範圍、錯誤、稽核 */
async function changeSchedule(
  c: Context<AppEnv>,
  id: string,
  after: Record<string, unknown>,
  run: (pool: Pool) => Promise<ScheduleResult>,
) {
  if (!canWithdraw(c)) return { status: 403, body: WITHDRAW_FORBIDDEN } as const;
  const orgId = c.get('orgId');
  const supabase = c.get('supabase');
  const { data: inScope } = await findEnrollmentInScope(supabase, orgId, id, getCampusScope(c));
  if (!inScope) return { status: 404, body: { error: 'NOT_FOUND' } } as const;
  const pool = getAuth(c).pool;
  if (!pool) return { status: 500, body: { error: 'DB_POOL_UNAVAILABLE' } } as const;
  const readRow = () =>
    supabase.from('enrollments').select(ENROLLMENT_ROW).eq('id', id).eq('org_id', orgId).single();
  const { data: before } = await readRow();

  const result = await run(pool);
  if (!result.ok) {
    const { reason } = result;
    if (reason === 'not-found') return { status: 404, body: { error: 'NOT_FOUND' } } as const;
    if (reason === 'not-future' || reason === 'no-plan') {
      return { status: 400, body: { error: reason, message: SCHEDULE_MESSAGE[reason] } } as const;
    }
    if (reason === 'stale') return { status: 409, body: withdrawalError(reason) } as const;
    return { status: 400, body: withdrawalError(reason) } as const;
  }

  const { data: row } = await readRow();
  // 結束日往後的話，那幾天本來就請好的假要補上（同改結束日）
  if (row?.status === 'active') {
    await syncLeaveAttendanceForEnrollment({
      supabase,
      orgId,
      studentId: row.student_id,
      classId: row.class_id,
      effectiveFrom: row.effective_from,
      effectiveTo: row.effective_to ?? null,
      recordedBy: c.get('userId'),
    });
  }
  logAudit(
    supabase,
    {
      orgId,
      userId: c.get('userId'),
      resourceType: 'enrollment',
      resourceId: id,
      resourceName: before ? buildEnrollmentAuditResourceName(before) : undefined,
      action: 'update',
      details: {
        before: { scheduled_withdrawal: before ? openWithdrawalPlan(before) : null },
        after,
        mealsCancelled: result.mealsCancelled,
      },
    },
    waitUntilFrom(c),
  );
  return { status: 200, body: { data: { shortBilledTo: result.shortBilledTo } } } as const;
}

const SCHEDULE_RESPONSES = {
  200: { content: { 'application/json': { schema: ScheduledSchema } }, description: 'OK' },
  ...WITHDRAWAL_ERRORS,
  409: {
    content: { 'application/json': { schema: WithdrawalErrorSchema } },
    description: '訂餐剛剛有變動',
  },
};

const SuspensionMealSchema = z.object({
  date: z.string(),
  unitPrice: z.number(),
  invoiceId: z.string().nullable(),
});

const SuspensionPlanSchema = z
  .object({
    today: z.string(),
    /** 這筆報名的帳單還有多少沒繳：只提醒，停權不改金額 */
    unpaid: z.number(),
    /** 明天起訂了的餐，那天在這間分校沒有別的課 */
    mealsAfter: z.array(SuspensionMealSchema),
    /** 今天的 */
    mealsToday: z.array(SuspensionMealSchema),
  })
  .openapi('SuspensionPlan');

const SUSPENSION_MESSAGE = {
  'not-active': '只有在學的可以停權，請重新整理',
  stale: '訂餐剛剛有變動，請看過再按一次',
  negative: WITHDRAWAL_MESSAGE.negative,
};

/** 停權兩支共用：權限、範圍、連線 */
async function suspensionPool(c: Context<AppEnv>, id: string) {
  if (!canWithdraw(c)) return { status: 403, body: SUSPEND_FORBIDDEN } as const;
  const { data: inScope } = await findEnrollmentInScope(
    c.get('supabase'),
    c.get('orgId'),
    id,
    getCampusScope(c),
  );
  if (!inScope) return { status: 404, body: { error: 'NOT_FOUND' } } as const;
  const pool = getAuth(c).pool;
  if (!pool) return { status: 500, body: { error: 'DB_POOL_UNAVAILABLE' } } as const;
  return { status: 200, pool } as const;
}

// GET /api/enrollments/:id/suspension —— 停權視窗：之後的餐、今天的餐、還有多少沒繳（R48，#3403）
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/suspension',
    tags: ['Enrollments'],
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        content: { 'application/json': { schema: z.object({ data: SuspensionPlanSchema }) } },
        description: 'OK',
      },
      ...WITHDRAWAL_ERRORS,
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const ready = await suspensionPool(c, id);
    if (ready.status !== 200) return c.json(ready.body as never, ready.status);
    const result = await planSuspension(ready.pool, {
      orgId: c.get('orgId'),
      enrollmentId: id,
      today: getCurrentTaipeiDateString(),
    });
    if (!result.ok) {
      if (result.reason === 'not-found') return c.json({ error: 'NOT_FOUND' }, 404);
      return c.json({ error: result.reason, message: SUSPENSION_MESSAGE[result.reason] }, 400);
    }
    const { plan } = result;
    return c.json(
      { data: { ...plan, mealsAfter: [...plan.mealsAfter], mealsToday: [...plan.mealsToday] } },
      200,
    );
  },
);

// POST /api/enrollments/:id/suspension —— 停權，連同勾選要取消的餐（R47、R48，#3403）
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/suspension',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              reason: z.string().trim().min(1).max(500),
              cancelMeals: z.array(z.string().date()).max(200).default([]),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        content: {
          'application/json': {
            schema: z.object({ data: z.object({ mealsCancelled: z.number().int() }) }),
          },
        },
        description: 'OK',
      },
      ...WITHDRAWAL_ERRORS,
      409: {
        content: { 'application/json': { schema: WithdrawalErrorSchema } },
        description: '訂餐剛剛有變動，或減掉後帳單會變負數',
      },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { reason, cancelMeals } = c.req.valid('json');
    const ready = await suspensionPool(c, id);
    if (ready.status !== 200) return c.json(ready.body as never, ready.status);
    const orgId = c.get('orgId');
    const supabase = c.get('supabase');
    const today = getCurrentTaipeiDateString();
    const result = await suspendEnrollment(ready.pool, {
      orgId,
      enrollmentId: id,
      today,
      now: taipeiTimeNow(),
      reason,
      cancelMeals,
    });
    if (!result.ok) {
      if (result.reason === 'not-found') return c.json({ error: 'NOT_FOUND' }, 404);
      const body = { error: result.reason, message: SUSPENSION_MESSAGE[result.reason] };
      return c.json(body, result.reason === 'not-active' ? 400 : 409);
    }
    const { data: row } = await supabase
      .from('enrollments')
      .select(ENROLLMENT_ROW)
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();
    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'enrollment',
        resourceId: id,
        resourceName: row ? buildEnrollmentAuditResourceName(row) : undefined,
        action: 'update',
        details: {
          ...auditFieldDiff(
            { status: 'active' },
            { status: 'suspended', status_changed_at: today, status_reason: reason },
          ),
          mealsCancelled: result.mealsCancelled,
          attendanceCleared: result.attendanceCleared,
        },
      },
      waitUntilFrom(c),
    );
    return c.json({ data: { mealsCancelled: result.mealsCancelled } }, 200);
  },
);

const ResumePlanSchema = z
  .object({
    /** 有錯過課的帳單，一張填一次 */
    invoices: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        total: z.number(),
        paid: z.number(),
        /** 最多少收多少＝這班在這張帳單剩下的學費 */
        max: z.number(),
        /** 停權期間錯過的課，由早到晚 */
        dates: z.array(z.string()),
      }),
    ),
    /** 已經開的帳單裡，停權期間還沒排的課：這裡不能少收，請到帳單改。`dates` 空的＝後面的課還沒排，數不出來 */
    unscheduled: z.array(
      z.object({ id: z.string(), title: z.string(), dates: z.array(z.string()) }),
    ),
    /**
     * 停權期間沒開到、恢復時補開的帳單，只收恢復後的課。
     * `uncounted`＝數不出停幾堂、照原價：`none_scheduled` 這期還沒排課、`open_ended` 後面的課還沒排
     */
    newInvoices: z.array(
      z.object({
        title: z.string(),
        amount: z.number(),
        uncounted: z.enum(['none_scheduled', 'open_ended']).nullable(),
      }),
    ),
    packRemaining: z.number().nullable(),
    full: z.object({ taken: z.number(), quota: z.number() }).nullable(),
    cancelledMeals: z.number(),
    pendingReports: z.number(),
  })
  .openapi('ResumePlan');

const RESUME_ERROR = {
  'not-suspended': { status: 400, code: 'NOT_SUSPENDED', message: '這位學生沒有停權，請重新整理' },
  'note-required': { status: 400, code: 'NOTE_REQUIRED', message: '請寫原因' },
  'too-much': {
    status: 400,
    code: 'RESUME_TOO_MUCH',
    message: '超過這班在這張帳單剩下的學費，請改小一點',
  },
  changed: { status: 409, code: 'RESUME_CHANGED', message: '金額剛剛變了，請再看一次' },
} as const;

// POST /api/enrollments/:id/resume/preview —— 恢復停權的視窗：錯過的課、每張帳單怎麼選、會補開什麼。不寫入（#3455）
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/resume/preview',
    tags: ['Enrollments'],
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        content: { 'application/json': { schema: z.object({ data: ResumePlanSchema }) } },
        description: 'OK',
      },
      ...WITHDRAWAL_ERRORS,
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const ready = await suspensionPool(c, id);
    if (ready.status !== 200) return c.json(ready.body as never, ready.status);
    const result = await planResume(ready.pool, {
      orgId: c.get('orgId'),
      enrollmentId: id,
      today: getCurrentTaipeiDateString(),
    });
    if (!result.ok) {
      if (result.reason === 'not-found') return c.json({ error: 'NOT_FOUND' }, 404);
      const { code, message } = RESUME_ERROR['not-suspended'];
      return c.json({ error: code, code, message }, 400);
    }
    const { plan } = result;
    return c.json(
      {
        data: {
          invoices: invoicesToAsk(plan).map(({ sessions, ...invoice }) => ({
            ...invoice,
            dates: sessions.map((x) => x.date),
          })),
          unscheduled: plan.unscheduled.map((u) => ({ ...u, dates: [...u.dates] })),
          newInvoices: invoicesToOpen(plan),
          packRemaining: plan.packRemaining,
          full: plan.full,
          cancelledMeals: plan.cancelledMeals,
          pendingReports: plan.pendingReports,
        },
      },
      200,
    );
  },
);

// POST /api/enrollments/:id/resume —— 恢復停權，連同每張帳單的決定（#3455）
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/resume',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              /**
               * `amount`＝少收（退）多少，`null`＝全部照收。
               * 其餘是畫面上看到的，跟現在的不同就 409
               */
              invoices: z
                .array(
                  z.object({
                    id: DbUuidSchema,
                    amount: z.number().int().positive().nullable(),
                    total: z.number().int(),
                    paid: z.number().int(),
                    dates: z.array(z.string().date()).max(1000),
                  }),
                )
                .max(100),
              newInvoicesTotal: z.number().int(),
              note: z.string().trim().max(500).nullable().default(null),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        content: {
          'application/json': {
            schema: z.object({
              /** 減完之後多繳、可以退的。這裡不退錢，到帳單記退費 */
              data: z.object({ refundable: z.number() }),
            }),
          },
        },
        description: 'OK',
      },
      ...WITHDRAWAL_ERRORS,
      409: {
        content: { 'application/json': { schema: WithdrawalErrorSchema } },
        description: '帳單或錯過的課剛剛變了',
      },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const ready = await suspensionPool(c, id);
    if (ready.status !== 200) return c.json(ready.body as never, ready.status);
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const supabase = c.get('supabase');
    const result = await resumeEnrollment(ready.pool, {
      orgId,
      userId,
      enrollmentId: id,
      today: getCurrentTaipeiDateString(),
      ...body,
      note: body.note || null,
    });
    if (!result.ok) {
      if (result.reason === 'not-found') return c.json({ error: 'NOT_FOUND' }, 404);
      const { status, code, message } = RESUME_ERROR[result.reason];
      return c.json({ error: code, code, message }, status);
    }
    const { data: row } = await supabase
      .from('enrollments')
      .select(ENROLLMENT_ROW)
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: id,
        resourceName: row ? buildEnrollmentAuditResourceName(row) : undefined,
        action: 'update',
        details: {
          ...auditFieldDiff({ status: 'suspended' }, { status: 'active' }),
          invoices: result.invoices,
          newInvoicesTotal: result.opened,
          note: body.note || null,
        },
      },
      waitUntilFrom(c),
    );
    // 停權期間請的假，恢復後的課要補上請假紀錄
    if (row) {
      await syncLeaveAttendanceForEnrollment({
        supabase,
        orgId,
        studentId: result.studentId,
        classId: result.classId,
        effectiveFrom: row.effective_from,
        effectiveTo: row.effective_to ?? null,
        recordedBy: userId,
      });
    }
    // 停權時清掉的出席照當天的卡補回來（#3534）。恢復已經成立，補不到只記 log
    await fillActivatedAttendance(supabase, orgId, result).catch((err: unknown) =>
      console.error('[enrollments] 恢復後補刷卡出席失敗（已恢復）:', err),
    );
    return c.json({ data: { refundable: result.refundable } }, 200);
  },
);

// PUT /api/enrollments/:id/scheduled-withdrawal —— 預定退班、改日期：只定日子與還沒開帳的餐，帳單不動（#3405）
app.openapi(
  createRoute({
    method: 'put',
    path: '/{id}/scheduled-withdrawal',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              lastDay: z.string().date(),
              reason: z.string().trim().min(1).max(500),
              cancelMeals: z.array(z.string().date()).max(200).default([]),
            }),
          },
        },
      },
    },
    responses: SCHEDULE_RESPONSES,
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const { status, body: out } = await changeSchedule(
      c,
      id,
      { scheduled_withdrawal: { lastDay: body.lastDay, reason: body.reason } },
      (pool) =>
        scheduleWithdrawal(pool, {
          orgId: c.get('orgId'),
          userId: c.get('userId'),
          enrollmentId: id,
          today: getCurrentTaipeiDateString(),
          now: taipeiTimeNow(),
          ...body,
        }),
    );
    return c.json(out as never, status);
  },
);

// DELETE /api/enrollments/:id/scheduled-withdrawal —— 取消預定（#3405）
app.openapi(
  createRoute({
    method: 'delete',
    path: '/{id}/scheduled-withdrawal',
    tags: ['Enrollments'],
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: SCHEDULE_RESPONSES,
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { status, body: out } = await changeSchedule(
      c,
      id,
      { scheduled_withdrawal: null },
      (pool) =>
        cancelScheduledWithdrawal(pool, {
          orgId: c.get('orgId'),
          enrollmentId: id,
          today: getCurrentTaipeiDateString(),
        }),
    );
    return c.json(out as never, status);
  },
);

// PATCH /api/enrollments/:id/status
app.openapi(
  createRoute({
    method: 'patch',
    path: '/:id/status',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: UpdateEnrollmentStatusSchema } } },
    },
    responses: {
      200: {
        content: {
          'application/json': {
            schema: z.object({
              data: EnrollmentSchema,
            }),
          },
        },
        description: 'OK',
      },
      400: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Bad Request' },
      403: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: '要學生管理權限',
      },
      404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Not Found' },
      500: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Internal Server Error',
      },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { status, notes } = c.req.valid('json');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const supabase = c.get('supabase');

    if (!notes?.trim()) return c.json({ error: 'NOTES_REQUIRED' }, 400);

    // #2493 W1：班在範圍外的報名跟不存在一樣（原本只看 org）
    const { data: inScope } = await findEnrollmentInScope(supabase, orgId, id, getCampusScope(c));
    if (!inScope) return c.json({ error: 'NOT_FOUND' }, 404);

    const { data: existing } = await supabase
      .from('enrollments')
      .select('status')
      .eq('id', id)
      .eq('org_id', orgId)
      .single();

    if (!existing) return c.json({ error: 'NOT_FOUND' }, 404);

    if (['withdrawal', 'void'].includes(existing.status)) {
      return c.json({ error: 'TERMINAL_STATE' }, 400);
    }

    // 原因寫獨立欄位，不覆寫 notes（#1314 EN5）—— notes 是行政自己的備註。
    const today = getCurrentTaipeiDateString();
    const updates: Record<string, unknown> = {
      status,
      status_changed_at: today,
      status_reason: notes.trim(),
      // 台北時間，不是 UTC：effective_to 也是判斷在籍範圍的邊界
      effective_to: today,
    };

    const { data, error } = await supabase
      .from('enrollments')
      .update(updates)
      .eq('id', id)
      .eq('org_id', orgId)
      .select(ENROLLMENT_ROW)
      .single();

    if (error) return c.json({ error: error.message }, 500);

    // #846：在籍狀態變更（含退班）要留痕 —— 「誰在什麼時候把這個學生退掉」
    // 是行政上最常被追問的事，而在這之前只能靠計數推。
    // `existing.status` 是上面已經讀過的舊值，不必多查一次。
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: id,
        resourceName: buildEnrollmentAuditResourceName(data),
        action: 'update',
        details: auditFieldDiff({ status: existing.status }, updates),
      },
      waitUntilFrom(c),
    );

    return c.json({ data: toEnrollmentResponse(data) }, 200);
  },
);

// POST /api/enrollments/proration-preview
//
// 第一張帳單的試算，不寫任何東西，也不要求報名已經存在。算在哪個月（哪一期）、收多少，都跟真的開單走
// 同一支 `priceFirstItem`：畫面自己挑期的話，開課前先收的新生會試算到還沒開課的那期（#3529）。
const ProrationPreviewSchema = z
  .object({
    /** 堂數制不折算，不用試算 */
    billingMode: z.enum(['monthly', 'period']),
    effectiveFrom: z.string().date(),
    effectiveTo: z.string().date().nullable().optional(),
    classId: DbUuidSchema,
    feeTemplateId: DbUuidSchema,
    /** 談定金額；給了就蓋過方案的定價（billing-rules 規則 2） */
    agreedAmount: z.number().int().min(0).optional(),
    /** 選好的學生：他在這班試聽的那堂不收學費（#3489） */
    studentId: DbUuidSchema.optional(),
    /** 一次報好幾個人：回 `trialCount` */
    studentIds: z.array(DbUuidSchema).max(1000).optional(),
  })
  .openapi('ProrationPreview');

const ProrationPreviewResultSchema = z
  .object({
    /** 未按比例的原價 —— 讓行政看得出來折了多少 */
    fullAmount: z.number().int(),
    amount: z.number().int(),
    /**
     * 算式的說明（「依剩餘天數折算：31 天中讀 12 天，3,100 × 12 ÷ 31 ＝ 1,200」）。**跟金額一樣重要**：
     * 只給一個數字的話沒有人知道它怎麼來的，也就沒有人敢改它 ——
     * 而規則 2 說金額永遠可以人工覆寫。整期都在讀時是 null（沒有東西要解釋）。
     */
    note: z.string().nullable(),
    /** 算在哪一期：月繳「2 月」、期繳是期的名稱 */
    periodLabel: z.string(),
    /** 報名比開課早時的開課日；其餘 null */
    opensOn: z.string().nullable(),
    /** 報名那期已經沒有他要付的課、算在下一堂課那期（#3531）：那堂哪天上；其餘 null */
    nextLessonOn: z.string().nullable(),
    /** `studentIds` 裡有幾位試聽過這班、開出來的金額會跟 `amount` 不一樣（#3489） */
    trialCount: z.number().int(),
  })
  .openapi('ProrationPreviewResult');

app.openapi(
  createRoute({
    method: 'post',
    path: '/proration-preview',
    tags: ['Enrollments'],
    summary: '第一張帳單的試算（不寫入）',
    request: { body: { content: { 'application/json': { schema: ProrationPreviewSchema } } } },
    responses: {
      200: {
        content: { 'application/json': { schema: ProrationPreviewResultSchema } },
        description: 'OK',
      },
      400: {
        content: { 'application/json': { schema: ErrorSchema } },
        description:
          '方案不能用；EFFECTIVE_TO_TOO_EARLY：生效迄早於生效起或開課日；NO_LESSONS_LEFT：課都排完了，班結束或生效迄以前沒有課',
      },
      409: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'NO_BILLING_PERIOD：要用的期還沒建',
      },
      500: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: '沒有資料庫連線',
      },
    },
  }),
  async (c) => {
    const { studentIds = [], ...body } = c.req.valid('json');
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '試算失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const input = {
      ...body,
      orgId: c.get('orgId'),
      studentId: body.studentId ?? null,
      agreedAmount: body.agreedAmount ?? null,
      effectiveTo: body.effectiveTo ?? null,
    };
    const tooEarly = await endsTooEarly(pool, input);
    if (tooEarly) return c.json({ error: tooEarly, code: 'EFFECTIVE_TO_TOO_EARLY' }, 400);
    const priced = await priceFirstItem(pool, input);
    if (priced.status !== 'ok') return batchPlanError(c, priced);
    if (priced.noLessons?.never) {
      return batchPlanError(c, { status: 'no-lessons-left', message: priced.noLessons.text });
    }
    const { fullAmount, amount, note, opensOn, nextLessonOn } = priced;
    const trialCount = await countTrialPriced(pool, input, studentIds, amount);
    return c.json(
      {
        fullAmount,
        amount,
        note,
        opensOn,
        nextLessonOn,
        periodLabel: priced.periodLabel ?? '',
        trialCount,
      },
      200,
    );
  },
);

// POST /api/enrollments/batch
app.openapi(
  createRoute({
    method: 'post',
    path: '/batch',
    tags: ['Enrollments'],
    request: { body: { content: { 'application/json': { schema: BatchCreateEnrollmentSchema } } } },
    responses: {
      200: {
        content: { 'application/json': { schema: BatchCreateResultSchema } },
        description: 'OK',
      },
      400: {
        content: { 'application/json': { schema: OverQuotaErrorSchema } },
        description: 'Bad Request (OVER_QUOTA / INVALID_FEE_TEMPLATE / ZERO_AMOUNT_NOTE_REQUIRED)',
      },
      403: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'FINANCE_REQUIRED：整批不收費需要財務權限',
      },
      404: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Class not found',
      },
      409: {
        content: { 'application/json': { schema: ScheduleConflictErrorSchema } },
        description: 'Conflict',
      },
      500: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Internal Server Error',
      },
    },
  }),
  async (c) => {
    const {
      classId,
      studentIds,
      skipConflictCheck,
      effectiveFrom,
      billingMode,
      feeTemplateId,
      sessionCount,
      freeReason,
    } = c.req.valid('json');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const supabase = c.get('supabase');
    const uniqueStudentIds = Array.from(new Set(studentIds));

    // 台北時間，不是 UTC —— 同一個理由：見上面單筆建立那處的說明
    const startDate = effectiveFrom ?? getCurrentTaipeiDateString();
    const preconditions = await checkEnrollmentPreconditions({
      supabase,
      orgId,
      classId,
      studentIds: uniqueStudentIds,
      effectiveFrom: startDate,
      effectiveTo: null,
      scope: getCampusScope(c),
    });

    if (preconditions.error) {
      switch (preconditions.error.code) {
        case 'CLASS_NOT_FOUND':
          return c.json({ error: 'CLASS_NOT_FOUND', code: 'CLASS_NOT_FOUND' }, 404);
        case 'CLASS_ENDED':
        case 'ENROLLMENT_AFTER_CLASS_END':
        case 'CLASS_INACTIVE':
          return c.json(
            { error: preconditions.error.message, code: preconditions.error.code },
            400,
          );
        case 'SERVER_ERROR':
          return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
      }
    }

    if (!skipConflictCheck && preconditions.conflicts.length > 0) {
      return c.json(
        {
          error: 'SCHEDULE_CONFLICT',
          code: 'SCHEDULE_CONFLICT',
          // conflicts 是 readonly 陣列，OpenAPI schema 期望可變陣列，展開一層即可
          warnings: [...preconditions.conflicts],
        },
        409,
      );
    }

    // 名額、寫入、開單同一個交易（#1726 Q9；擁有者 12-07 ②）：名額不夠或方案不符整批不寫，已在班上的跳過。
    // 報名＝pending_payment＋第一張，收到錢才正式；整批不收費的當場正式（#3592）
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '伺服器錯誤', code: 'DB_POOL_UNAVAILABLE' }, 500);
    let outcome: Awaited<ReturnType<typeof batchEnrollWithFirstInvoices>>;
    try {
      outcome = await batchEnrollWithFirstInvoices(pool, {
        orgId,
        userId,
        classId,
        scope: getCampusScope(c),
        studentIds: uniqueStudentIds,
        billingMode,
        feeTemplateId,
        effectiveFrom: startDate,
        issuedAt: getCurrentTaipeiDateString(),
        sessionCount: sessionCount ?? null,
        freeReason,
        canSetPrice: hasPermission(c.get('permissions') ?? [], 'manage_finance'),
      });
    } catch (err) {
      console.error('[enrollments] batch create failed', err);
      return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
    }
    switch (outcome.status) {
      case 'not-found':
        return c.json({ error: 'CLASS_NOT_FOUND', code: 'CLASS_NOT_FOUND' }, 404);
      case 'class-ended':
        return c.json(classEndedError(outcome.endDate), 400);
      case 'class-inactive':
        return c.json(CLASS_INACTIVE_ERROR, 400);
      case 'over-quota':
        // 帶數字才有辦法告訴使用者超了幾個 —— 只說「已達上限」等於要他自己去數
        return c.json(
          {
            error: '班級人數已達上限',
            code: 'OVER_QUOTA',
            quota: outcome.quota,
            currentActive: outcome.currentActive,
            adding: outcome.adding,
          },
          400,
        );
      case 'invalid-fee-template':
      case 'no-billing-period':
      case 'zero-amount-note-required':
      case 'no-lessons-left':
        return batchPlanError(c, outcome);
      case 'finance-required':
        return freeNeedsFinance(c);
    }

    // 不收費＝直接正式，同單人報名補上已請的假；照方案價的等收款轉正式再補
    if (freeReason) {
      await syncLeaveAttendanceForBatch(pool, {
        supabase,
        orgId,
        studentIds: outcome.enrolled.map((r) => r.studentId),
        classId,
        effectiveFrom: startDate,
        recordedBy: userId,
      });
    }

    const enrolledBy = new Map(outcome.enrolled.map((r) => [r.studentId, r]));
    const results: z.infer<typeof BatchCreateResultItemSchema>[] = uniqueStudentIds.map(
      (studentId) => {
        const r = enrolledBy.get(studentId);
        return r
          ? {
              studentId,
              status: 'enrolled' as const,
              enrollmentId: r.enrollmentId,
              invoice: {
                id: r.invoiceId,
                invoiceNo: r.invoiceNo,
                amount: r.amount,
                dueDate: r.dueDate,
              },
            }
          : { studentId, status: 'already_exists' as const };
      },
    );

    /**
     * **批次記一筆，不是每個學生一筆**（#846）。
     *
     * 一次匯入 40 個學生記 40 筆稽核，會把 audit_logs 洗成一面牆 ——
     * 而行政追問的形狀是「**那一批**是誰匯的」，不是「第 17 個學生是誰加的」。
     * 名單放在 `details.student_ids` 裡，要逐個追仍然追得到。
     *
     * ⚠️ **這支端點也是 Excel 匯入的落地點**（前端 `roster-import-dialog` 走
     * `batch-match`（唯讀比對）→ `batchCreate` → 這裡），所以接了它就涵蓋工單列的
     * 「Excel 匯入」—— 那不是一支獨立的 API。
     */
    const createdIds = results
      // status 的值域是 'enrolled' | 'already_exists' | 'error'（編譯器抓到我一開始寫錯成 'created'）
      .filter((r) => r.status === 'enrolled')
      .map((r) => r.studentId as string);
    if (createdIds.length > 0) {
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'enrollment',
          resourceId: classId,
          resourceName: `批次報名 / ${createdIds.length} 人`,
          action: 'create',
          details: {
            class_id: classId,
            student_ids: createdIds,
            count: createdIds.length,
            ...(freeReason ? { free_reason: freeReason } : {}),
          },
        },
        waitUntilFrom(c),
      );
    }

    return c.json({ results, warnings: [...preconditions.conflicts] }, 200);
  },
);

// GET /api/enrollments/:id/removal —— 移除前的確認框要講的事：能不能移除、哪些帳單會怎樣（#3280）
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/removal',
    tags: ['Enrollments'],
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({
                /** 不能移除的原因；null＝可以 */
                blocked: z
                  .object({
                    code: z.enum(['paid', 'reported', 'attended', 'adjustment']),
                    message: z.string(),
                  })
                  .nullable(),
                invoices: z.array(
                  z.object({
                    id: z.string(),
                    invoiceNo: z.string().nullable(),
                    action: z.enum(['void', 'trim']),
                    amount: z.number(),
                  }),
                ),
                lastClassWithCard: z.boolean(),
                /** 移除後那天就沒有課的餐（#3494）：之後的一起取消，今天的要選 */
                meals: z.array(
                  z.object({
                    date: z.string(),
                    unitPrice: z.number(),
                    today: z.boolean(),
                    invoiceId: z.string().nullable(),
                    /** 那天還有課的別校：之後的餐留著，不取消（#3468） */
                    campusNames: z.array(z.string()),
                  }),
                ),
              }),
            }),
          },
        },
        description: 'OK',
      },
      404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Not Found' },
      500: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Internal Server Error',
      },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const orgId = c.get('orgId');
    const { data: inScope } = await findEnrollmentInScope(
      c.get('supabase'),
      orgId,
      id,
      getCampusScope(c),
    );
    if (!inScope) return c.json({ error: 'NOT_FOUND' }, 404);
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: 'DB_POOL_UNAVAILABLE' }, 500);
    const { blocked, invoices, lastClassWithCard, meals } = await planRemoval(
      pool,
      orgId,
      id,
      getCurrentTaipeiDateString(),
    );
    return c.json(
      {
        data: {
          blocked: blocked && { code: blocked, message: REMOVAL_BLOCK_MESSAGE[blocked] },
          invoices: [...invoices],
          lastClassWithCard,
          meals: meals.map((m) => ({ ...m, campusNames: [...m.campusNames] })),
        },
      },
      200,
    );
  },
);

// DELETE /api/enrollments/:id —— 移除報名：標作廢，不真刪（#3280，擁有者 R18）
app.openapi(
  createRoute({
    method: 'delete',
    path: '/:id',
    tags: ['Enrollments'],
    request: {
      params: z.object({ id: DbUuidSchema }),
      /** 今天的餐要不要取消；今天有訂餐時必填 */
      query: z.object({ todayMeal: z.enum(['cancel', 'keep']).optional() }),
    },
    responses: {
      204: { description: 'No Content' },
      404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Not Found' },
      409: {
        content: { 'application/json': { schema: ErrorSchema } },
        description:
          '收過錢（paid）／家長回報已轉帳（reported）／來上過課（attended）／帳單會變負數（adjustment）／已經退班或作廢（changed）／今天有訂餐還沒選（today-meal）',
      },
      500: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Internal Server Error',
      },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { todayMeal } = c.req.valid('query');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const supabase = c.get('supabase');

    // #2493 W1：班在範圍外的報名跟不存在一樣（原本只看 org）
    const { data: inScope } = await findEnrollmentInScope(supabase, orgId, id, getCampusScope(c));
    if (!inScope) return c.json({ error: 'NOT_FOUND' }, 404);

    const { data: existing } = await supabase
      .from('enrollments')
      .select(
        'id, student_id, class_id, status, effective_from, effective_to, students(name), classes(name, campus_id)',
      )
      .eq('id', id)
      .eq('org_id', orgId)
      .single();

    if (!existing) return c.json({ error: 'NOT_FOUND' }, 404);

    // 不用 manage_finance：不退錢，只會讓繳過的餐費帳單變多繳（擁有者 R18）
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: 'DB_POOL_UNAVAILABLE' }, 500);
    const result = await removeEnrollment(pool, {
      orgId,
      enrollmentId: id,
      userId,
      today: getCurrentTaipeiDateString(),
      cancelTodayMeal: todayMeal && todayMeal === 'cancel',
    });
    if (!result.ok) {
      return c.json({ error: result.reason, message: REMOVAL_REFUSAL_MESSAGE[result.reason] }, 409);
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: id,
        resourceName: buildEnrollmentAuditResourceName(existing),
        action: 'delete',
        details: {
          student_id: existing.student_id ?? null,
          class_id: existing.class_id ?? null,
          status: existing.status ?? null,
          effective_from: existing.effective_from ?? null,
          // 一起收掉的：之後查得到這筆應收去哪了
          invoices: result.invoices.map(({ invoiceNo, action, amount }) => ({
            invoiceNo,
            action,
            amount,
          })),
          attendanceCleared: result.attendanceCleared,
          packsRemoved: result.packsRemoved,
          requestsCancelled: result.requestsCancelled,
          mealsCancelled: result.mealsCancelled,
        },
      },
      waitUntilFrom(c),
    );

    return new Response(null, { status: 204 });
  },
);

// POST /api/enrollments/copy-from-class
app.openapi(
  createRoute({
    method: 'post',
    path: '/copy-from-class',
    tags: ['Enrollments'],
    middleware: [requireAdminMiddleware] as const,
    request: {
      body: { content: { 'application/json': { schema: CopyFromClassBodySchema } } },
    },
    responses: {
      200: {
        content: { 'application/json': { schema: CopyFromClassResponseSchema } },
        description: 'OK',
      },
      400: {
        content: { 'application/json': { schema: ErrorSchema } },
        description:
          'Bad Request (SAME_CLASS / OVER_QUOTA / INVALID_FEE_TEMPLATE / ZERO_AMOUNT_NOTE_REQUIRED)',
      },
      403: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'FINANCE_REQUIRED：整批不收費需要財務權限',
      },
      409: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Conflict (NO_BILLING_PERIOD)',
      },
      404: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Class not found',
      },
      500: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Internal Server Error',
      },
    },
  }),
  async (c) => {
    const {
      targetClassId,
      sourceClassId,
      statuses,
      billingMode,
      feeTemplateId,
      sessionCount,
      freeReason,
    } = c.req.valid('json');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const supabase = c.get('supabase');

    if (sourceClassId === targetClassId) {
      return c.json({ error: '來源班級不能與目標班級相同', code: 'SAME_CLASS' }, 400);
    }

    // 範圍外的班（來源或目標）跟不存在一樣（#2443）：不讀別校的名冊、不報進別校的班
    const scope = getCampusScope(c);
    const { data: targetClass, error: targetClassError } = await findClassInScope(
      supabase,
      orgId,
      targetClassId,
      scope,
    );

    if (targetClassError) return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
    if (!targetClass) return c.json({ error: 'TARGET_CLASS_NOT_FOUND' }, 404);

    const { data: sourceClass, error: sourceClassError } = await findClassInScope(
      supabase,
      orgId,
      sourceClassId,
      scope,
    );

    if (sourceClassError) return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
    if (!sourceClass) return c.json({ error: 'SOURCE_CLASS_NOT_FOUND' }, 404);

    const { data: sourceEnrollments, error: sourceEnrollmentsError } = await supabase
      .from('enrollments')
      .select(`student_id, status, ${WITH_CLASS_EMBED}`)
      .eq('class_id', sourceClassId)
      .eq('org_id', orgId)
      .in('status', [...new Set([...statuses, 'withdrawal'])]);

    if (sourceEnrollmentsError) return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);

    // 跟著班結束的照結束前的狀態算（#3476）：上學期的班結束後才複製名單，不然全是退班
    const sourceRows = (
      (sourceEnrollments ?? []) as unknown as Array<
        CopyFromClassStudentRow & Parameters<typeof statusBeforeClassEnd>[0]
      >
    ).filter((row) => (statuses as string[]).includes(statusBeforeClassEnd(row) ?? row.status));
    if (sourceRows.length === 0) {
      return c.json({ copied: 0, skipped: 0, invoicedTotal: 0 }, 200);
    }

    const { data: activeEnrollments, error: activeEnrollmentsError } = await supabase
      .from('enrollments')
      .select('student_id')
      .eq('class_id', targetClassId)
      .eq('org_id', orgId)
      .in('status', ['active', 'pending_payment', 'suspended']);

    if (activeEnrollmentsError) return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);

    const activeRows = (activeEnrollments ?? []) as Array<CopyFromClassStudentRow>;
    const { toInsertStudentIds, skipped } = buildCopyFromClassPlan(sourceRows, activeRows);

    if (toInsertStudentIds.length === 0) {
      return c.json({ copied: 0, skipped, invoicedTotal: 0 }, 200);
    }

    // 名額與寫入同一個交易、鎖住目標班（#1726 Q9）
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '伺服器錯誤', code: 'DB_POOL_UNAVAILABLE' }, 500);
    // 台北時間，不是 UTC —— 同一個理由：見上面單筆建立那處的說明
    const today = getCurrentTaipeiDateString();
    // 同 `POST /batch`：一個方案套所有人、同交易每人開第一張（擁有者 12-07 ②）
    let outcome: Awaited<ReturnType<typeof batchEnrollWithFirstInvoices>>;
    try {
      outcome = await batchEnrollWithFirstInvoices(pool, {
        orgId,
        userId,
        classId: targetClassId,
        scope: getCampusScope(c),
        studentIds: toInsertStudentIds,
        billingMode,
        feeTemplateId,
        effectiveFrom: today,
        issuedAt: today,
        sessionCount: sessionCount ?? null,
        freeReason,
        canSetPrice: hasPermission(c.get('permissions') ?? [], 'manage_finance'),
      });
    } catch (err) {
      console.error('[enrollments] copy-from-class failed', err);
      return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
    }
    switch (outcome.status) {
      case 'not-found':
        return c.json({ error: 'TARGET_CLASS_NOT_FOUND' }, 404);
      case 'class-ended':
        return c.json(classEndedError(outcome.endDate), 400);
      case 'class-inactive':
        return c.json(CLASS_INACTIVE_ERROR, 400);
      case 'over-quota':
        return c.json({ error: '人數已達上限', code: 'OVER_QUOTA' }, 400);
      case 'invalid-fee-template':
      case 'no-billing-period':
      case 'zero-amount-note-required':
      case 'no-lessons-left':
        return batchPlanError(c, outcome);
      case 'finance-required':
        return freeNeedsFinance(c);
    }
    // 跟 plan 之間有人搶先報進來的，ON CONFLICT 跳過 —— 算進 skipped
    const copiedIds = outcome.enrolled.map((r) => r.studentId);
    if (freeReason) {
      await syncLeaveAttendanceForBatch(pool, {
        supabase,
        orgId,
        studentIds: copiedIds,
        classId: targetClassId,
        effectiveFrom: today,
        recordedBy: userId,
      });
    }
    const totalSkipped = skipped + toInsertStudentIds.length - copiedIds.length;
    const invoicedTotal = outcome.enrolled.reduce((sum, r) => sum + r.amount, 0);

    // 批次記一筆（理由同 `POST /batch`）：追問的是「那一批是誰複製的」，
    // 而名單放在 details 裡仍然追得到（#846）
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: targetClassId,
        resourceName: `複製名單 / ${copiedIds.length} 人`,
        action: 'create',
        details: {
          source_class_id: sourceClassId,
          target_class_id: targetClassId,
          student_ids: copiedIds,
          copied: copiedIds.length,
          skipped: totalSkipped,
          ...(freeReason ? { free_reason: freeReason } : {}),
        },
      },
      waitUntilFrom(c),
    );

    return c.json({ copied: copiedIds.length, skipped: totalSkipped, invoicedTotal }, 200);
  },
);

// POST /api/enrollments/batch-match
app.openapi(
  createRoute({
    method: 'post',
    path: '/batch-match',
    tags: ['Enrollments'],
    summary: '批次比對學生（唯讀）',
    request: { body: { content: { 'application/json': { schema: BatchMatchBodySchema } } } },
    responses: {
      200: {
        content: { 'application/json': { schema: BatchMatchResponseSchema } },
        description: 'OK',
      },
      400: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: '班已結束（CLASS_ENDED）、停用（CLASS_INACTIVE）',
      },
      404: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Class not found',
      },
      500: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Internal Server Error',
      },
    },
  }),
  async (c) => {
    const body = c.req.valid('json');
    const orgId = c.get('orgId');
    const supabase = c.get('supabase');

    // #2493 R9：範圍外的班跟不存在一樣（原本只看 org，帶別校班 id 就推得出那班名冊）
    const scope = getCampusScope(c);
    const { data: classData, error: classError } = await findClassInScope(
      supabase,
      orgId,
      body.classId,
      scope,
    );

    if (classError) return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
    if (!classData) return c.json({ error: 'CLASS_NOT_FOUND' }, 404);
    const ended = endedError(classData);
    if (ended) return c.json(ended, 400);

    const { data: enrolled, error: enrolledError } = await supabase
      .from('enrollments')
      .select('student_id')
      .eq('class_id', body.classId)
      .eq('org_id', orgId)
      .not('status', 'in', '(withdrawal,void)');

    if (enrolledError) return c.json({ error: enrolledError.message }, 500);

    const enrolledIds = new Set((enrolled ?? []).map((e) => e.student_id));
    const uniqueNames = Array.from(
      new Set(body.items.map((item) => item.name.trim()).filter(Boolean)),
    );
    const uniqueSchoolNames = Array.from(
      new Set(body.items.map((item) => item.school.trim()).filter(Boolean)),
    );

    const schoolIdByName = new Map<string, string>();
    const schoolIdByLowerName = new Map<string, string>();
    if (uniqueSchoolNames.length > 0) {
      const { data: schoolRows, error: schoolsError } = await supabase
        .from('schools')
        .select('id, name')
        .eq('org_id', orgId)
        .in('name', uniqueSchoolNames);
      if (schoolsError) return c.json({ error: schoolsError.message }, 500);
      for (const s of (schoolRows ?? []) as Array<{ id: string; name: string }>) {
        schoolIdByName.set(s.name, s.id);
        schoolIdByLowerName.set(s.name.toLowerCase(), s.id);
      }
    }
    const uniqueSchoolIds = Array.from(new Set(schoolIdByName.values()));

    type CandidateRow = {
      id: string;
      name: string;
      grade: string;
      birthday: string | null;
      school_id: string | null;
      schools: { name: string } | null;
    };
    let students: CandidateRow[] = [];
    const inScopeIds = new Set<string>();
    if (uniqueNames.length > 0 && uniqueSchoolIds.length > 0) {
      const { data: allCandidates, error: candidatesError } = await supabase
        .from('students')
        .select(
          'id, name, grade, birthday, school_id, schools(name), enrollments(classes(campus_id))',
        )
        .eq('org_id', orgId)
        .eq('is_active', true)
        .in('name', uniqueNames)
        .in('school_id', uniqueSchoolIds);

      if (candidatesError) return c.json({ error: candidatesError.message }, 500);
      const rows = (allCandidates ?? []) as unknown as (CandidateRow & { enrollments: unknown })[];
      students = rows;
      // #2493 R9：候選只能是範圍內的學生（同列表與 GET /students/:id 的 studentInScope 判準）——
      // 原本撈全 org，別校學生的 id、年級、生日都吐得出來
      for (const s of rows) if (studentInScope(s.enrollments, scope)) inScopeIds.add(s.id);
    }

    const toCandidate = (s: CandidateRow): z.infer<typeof BatchMatchCandidateSchema> => ({
      id: s.id,
      name: s.name,
      grade: s.grade,
      school: s.schools?.name ?? '',
      birthday: s.birthday,
    });

    const exactIndex = new Map<string, CandidateRow[]>();
    const ilikeIndex = new Map<string, CandidateRow[]>();

    for (const student of students) {
      if (!student.school_id) continue;
      const exactKey = `${student.name}|||${student.school_id}`;
      const ilikeKey = `${student.name.toLowerCase()}|||${student.school_id}`;

      const exactBucket = exactIndex.get(exactKey) ?? [];
      exactBucket.push(student);
      exactIndex.set(exactKey, exactBucket);

      const ilikeBucket = ilikeIndex.get(ilikeKey) ?? [];
      ilikeBucket.push(student);
      ilikeIndex.set(ilikeKey, ilikeBucket);
    }

    const results: z.infer<typeof BatchMatchResultItemSchema>[] = [];

    for (const [index, item] of body.items.entries()) {
      const schoolNameTrim = item.school.trim();
      const itemSchoolId =
        schoolIdByName.get(schoolNameTrim) ?? schoolIdByLowerName.get(schoolNameTrim.toLowerCase());
      if (!itemSchoolId) {
        results.push({ index, status: 'not_found' });
        continue;
      }
      const exactKey = `${item.name}|||${itemSchoolId}`;
      const ilikeKey = `${item.name.toLowerCase()}|||${itemSchoolId}`;

      const exactMatches = exactIndex.get(exactKey) ?? [];
      const ilikeMatches = ilikeIndex.get(ilikeKey) ?? [];
      const rawCandidates = exactMatches.length > 0 ? exactMatches : ilikeMatches;
      const scopedCandidates = rawCandidates.filter((s) => inScopeIds.has(s.id));
      // #2493 R9（計畫席 11-13 裁 b）：同名同校的人只在別校 —— 不能比成 not_found（前端會當成
      // 新學生），也不能吐他的個資。只回狀態，由總管理員處理
      if (rawCandidates.length > 0 && scopedCandidates.length === 0) {
        results.push({ index, status: 'out_of_scope' });
        continue;
      }
      const candidates = scopedCandidates.map(toCandidate);

      const available = candidates.filter((candidate) => !enrolledIds.has(candidate.id));

      if (candidates.length > 0 && available.length === 0) {
        results.push({ index, status: 'already_enrolled' });
      } else if (available.length === 1) {
        results.push({ index, status: 'matched', studentId: available[0].id });
      } else if (available.length > 1) {
        results.push({ index, status: 'ambiguous', candidates: available });
      } else {
        results.push({ index, status: 'not_found' });
      }
    }

    return c.json({ results }, 200);
  },
);

export default app;
