import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../../index';
import { isChildAllowed, isParentRole } from '../../lib/child-scope';
import { prorate } from '../../lib/proration';
import { billableCounts, type BillableSessions } from '../../lib/period-sessions';
import { renewalRows, type RenewalPeriod } from '../../lib/renewal-items';
import { classEndOf, type ClassEndRow } from '../../lib/session-roster';
import { getCurrentTaipeiDateString } from '../../lib/taipei-date';
import { DbUuidSchema } from '../../lib/validation';
import { scheduleOverlaps, scheduleRangeOf } from '../../lib/schedule-effective';
import {
  RenewalRequestSchema,
  SELECT as REQUEST_SELECT,
  toRenewalRequest,
} from './renewal-requests';

/**
 * 家長端續課預覽（#1121）：這個孩子下一期會繼續上哪些課、預估多少錢。
 *
 * **系統沒有「自動續課」也沒有「自動開單」** —— 帳單是行政手動跑 billing-runs 開的
 * （月 run 開月繳、期 run 開期繳）。這支只是**照期 run 會用的同一套規則**先算給家長看。
 * - 列哪些、每列用哪一期、開單了沒：`lib/renewal-items.ts`（#3528、#3470；送異動申請共用）
 * - **只列期繳**（`billing_mode = 'period'`）—— 月繳每月照開沒有「續」；堂數制不進 run
 * - 預估費用：沿用原班 → `agreed_amount ?? 報名的範本定價` 再 `prorate`（跟期 run 的
 *   `planTuitionItems` 同一條，預覽的數字就是 run 會開的數字）；升班 → 新班的預設範本整期，
 *   沒設、停用、月繳或別的期制就 `null`（前端顯示「待確認」）—— 原報名的議定價不一定適用新班；
 *   那一期已經開單 → 不給預估，看帳單
 * - **不回自動開單日**：系統給不出真的值
 *
 * 計畫席 10-22（家長端續課頁）：
 * - `teacherNames`：下期那個班、下期仍有效的時段的老師（`schedules.teacher_id → staff`）。
 *   **只收同機構的 staff、只回 display_name** —— 嵌入不經 orgRef 的 org 過濾（同下一班那條）
 * - `hasMonthlyEnrollments`：這個孩子有沒有在讀的月繳報名。期繳清單是空的時候，前端用它決定要不要說
 *   「月繳的課每月照常開單，不需要續課」＋要調整找補習班（#2498；沒上課的孩子不說）
 */

const ScheduleSlotSchema = z.object({
  weekday: z.number().int(),
  startTime: z.string(),
  endTime: z.string(),
});

const RenewalItemSchema = z
  .object({
    enrollmentId: DbUuidSchema,
    courseName: z.string().nullable(),
    currentClassName: z.string(),
    nextClassName: z.string(),
    /** 下期換到 `next_class_id` 那個班（升班） */
    upgraded: z.boolean(),
    schedules: z.array(ScheduleSlotSchema),
    /** 下期時段的老師（去重、同機構） */
    teacherNames: z.array(z.string()),
    estimatedAmount: z.number().nullable(),
    /** `enrollment`＝照這筆報名的價格比例試算；`next_class_default`＝新班的預設參考價；`null`＝算不出來 */
    estimateSource: z.enum(['enrollment', 'next_class_default']).nullable(),
    /** 這列是哪一期（每筆報名用自己方案的期制，同一個孩子可能不只一種） */
    period: z.object({ name: z.string(), startDate: z.string(), endDate: z.string() }),
    /** 那一期的學費已經開單 */
    billed: z.boolean(),
    /** 報名還沒繳費；列出來但不能申請異動 */
    pendingPayment: z.boolean(),
  })
  .openapi('ParentRenewalItem');

const ResponseSchema = z
  .object({
    data: z.object({
      items: z.array(RenewalItemSchema),
      /** 這個孩子有在讀的月繳報名（月繳不列在預覽裡） */
      hasMonthlyEnrollments: z.boolean(),
      /** 處理中的續課異動（#1122）；有＝這個孩子暫停自動開單 */
      pendingRequest: RenewalRequestSchema.nullable(),
    }),
  })
  .openapi('ParentRenewalPreviewResponse');

const ErrorSchema = z.object({ error: z.string(), code: z.string() }).openapi('ParentRenewalError');

type Row = Record<string, any>;
const one = (value: unknown): Row | null => (Array.isArray(value) ? value[0] : value) ?? null;
const many = (value: unknown): Row[] =>
  Array.isArray(value) ? value : value ? [value as Row] : [];

const app = new OpenAPIHono<AppEnv>();

// GET /api/me/renewal-preview
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Me'],
    summary: '這個孩子下一期的續課預覽（只列期繳）',
    request: { query: z.object({ childId: DbUuidSchema }) },
    responses: {
      200: { description: '續課預覽', content: { 'application/json': { schema: ResponseSchema } } },
      403: {
        description: '不是家長，或這個孩子不在家長範圍內',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    if (!isParentRole(c.get('roles'))) {
      return c.json({ error: '不是家長身分', code: 'NOT_PARENT' }, 403);
    }
    const { childId } = c.req.valid('query');
    if (!isChildAllowed(c.get('studentScope'), childId)) {
      return c.json({ error: '沒有這個孩子的權限', code: 'CHILD_OUT_OF_SCOPE' }, 403);
    }
    const failed = () => c.json({ error: '讀取續課預覽失敗', code: 'FETCH_RENEWAL_FAILED' }, 500);

    const childDb = c.get('childDb');
    const orgId = c.get('orgId');

    const [renewal, monthlyRes, pendingRes] = await Promise.all([
      renewalRows(childDb, { orgId, childId, today: getCurrentTaipeiDateString() }),
      childDb
        .from('enrollments', 'student_id')
        .select('id')
        .eq('student_id', childId)
        .eq('status', 'active')
        .eq('billing_mode', 'monthly')
        .limit(1),
      childDb
        .from('renewal_requests', 'student_id')
        .select(REQUEST_SELECT)
        .eq('student_id', childId)
        .eq('status', 'pending')
        .limit(1),
    ]);
    if (renewal.error || monthlyRes.error || pendingRes.error) return failed();
    const pendingRow = ((pendingRes.data ?? []) as unknown as Record<string, unknown>[])[0];
    const pendingRequest = pendingRow ? toRenewalRequest(pendingRow) : null;
    const hasMonthlyEnrollments = ((monthlyRes.data ?? []) as unknown[]).length > 0;

    // 折算依據（#2961）：按堂時用那期的「這期的堂」（#3480；還沒排的照固定課表數，沒有課表才按天，#3501）
    const { basis, error: basisError } = await childDb.orgProrationBasis();
    if (basisError) return failed();
    const sessionsOf = new Map<string, Map<string, BillableSessions>>();
    if (basis === 'sessions') {
      const priced = renewal.rows.filter((r) => !r.upgraded && !r.billed);
      for (const period of new Set(priced.map((r) => r.period))) {
        const { sessions, error } = await childDb.periodSessionsOf(
          priced.filter((r) => r.period === period).map((r) => r.current['id'] as string),
          { start: period.startDate, end: period.endDate },
        );
        if (error) return failed();
        sessionsOf.set(period.id, sessions);
      }
    }

    const liveInPeriod = (classRow: Row, period: RenewalPeriod) =>
      many(classRow['schedules'])
        // 跟「下期」這段期間有交集的時段（#1100 #22：下期才生效的新段要列、下期開始前就換掉的舊段不列）
        .filter((s) => scheduleOverlaps(scheduleRangeOf(s), period.startDate, period.endDate))
        .sort(
          (a, b) => a['weekday'] - b['weekday'] || a['start_time'].localeCompare(b['start_time']),
        );
    const slotsInPeriod = (classRow: Row, period: RenewalPeriod) =>
      liveInPeriod(classRow, period).map((s) => ({
        weekday: s['weekday'] as number,
        startTime: (s['start_time'] as string).slice(0, 5),
        endTime: (s['end_time'] as string).slice(0, 5),
      }));

    const items = renewal.rows.map((row) => {
      const { enrollment, current, target, upgraded, period, billed, pendingPayment } = row;
      const range = { start: period.startDate, end: period.endDate };

      let estimatedAmount: number | null = null;
      let estimateSource: 'enrollment' | 'next_class_default' | null = null;
      if (upgraded) {
        const template = one(target['fee_template']);
        // 月繳方案沒有期制（DB 限制），比期制就一起擋掉
        if (template?.['is_active'] && template['calendar_id'] === period.calendarId) {
          estimatedAmount = Number(template['amount']);
          estimateSource = 'next_class_default';
        }
      } else if (!billed) {
        // 跟期 run 同一條（billing-runs.ts：agreed_amount 優先，沒有才用範本定價）
        const full = Number(
          enrollment['agreed_amount'] ?? one(enrollment['fee_templates'])?.['amount'] ?? 0,
        );
        const { amount } = prorate(
          basis,
          full,
          range,
          {
            from: enrollment['billable_from'] as string,
            to: (enrollment['effective_to'] as string | null) ?? null,
          },
          basis === 'sessions'
            ? billableCounts(
                sessionsOf.get(period.id)?.get(enrollment['class_id'] as string),
                {
                  studentId: childId,
                  effectiveFrom: enrollment['billable_from'] as string,
                  effectiveTo: (enrollment['effective_to'] as string | null) ?? null,
                  lastDayUntil: (enrollment['last_day_until'] as string | null) ?? null,
                  createdAt: enrollment['created_at'] as string,
                  classEndDate: (current['end_date'] as string | null) ?? null,
                  classEnd: classEndOf(enrollment as unknown as ClassEndRow),
                  // 下一期的課，原本那天不會落在已經結束的舊報名裡
                  others: [],
                },
                range,
              )
            : null,
          renewal.days.get(enrollment['class_id'] as string) ?? null,
        );
        if (amount > 0) {
          estimatedAmount = amount;
          estimateSource = 'enrollment';
        }
      }

      return {
        enrollmentId: enrollment['id'] as string,
        courseName: (one(current['courses'])?.['name'] as string | undefined) ?? null,
        currentClassName: current['name'] as string,
        nextClassName: target['name'] as string,
        upgraded,
        schedules: slotsInPeriod(target, period),
        teacherNames: [
          ...new Set(
            liveInPeriod(target, period)
              .map((s) => one(s['teacher']))
              .filter((t) => t?.['org_id'] === orgId && !!t?.['display_name'])
              .map((t) => t!['display_name'] as string),
          ),
        ],
        estimatedAmount,
        estimateSource,
        period: { name: period.name, startDate: period.startDate, endDate: period.endDate },
        billed,
        pendingPayment,
      };
    });

    return c.json({ data: { items, hasMonthlyEnrollments, pendingRequest } }, 200);
  },
);

export default app;
