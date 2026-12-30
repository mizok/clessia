import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AppEnv } from '../index';
import { taipeiDateOf } from '../lib/taipei-date';
import { writeRequiresAdmin } from '../middleware/auth';
import { hasPermission } from '../lib/permissions';
import { logAudit } from '../utils/audit';
import { waitUntilFrom } from '../lib/wait-until';
import { REFUND_TERMS_MAX, builtinRefundTerms, normalizeRefundTerms } from '../lib/refund-terms';
import { PAYMENT_INFO_MAX, normalizePaymentInfo } from '../lib/payment-info';

const AttendanceResponsibleSchema = z.enum(['admin', 'teacher']).openapi('AttendanceResponsible');

/** 插班／退班比例試算的基準。預設 days —— 按天永遠算得出來，按堂依賴 sessions 已生成 */
const ProrationBasisSchema = z.enum(['days', 'sessions']).openapi('ProrationBasis');

/**
 * 家長繳費提醒時間點（#1660，#1626 Q2）：相對到期日的天數，負 = 到期前、0 = 當天、正 = 逾期第 N 天。
 * 範圍與上限跟 DB 的 CHECK（20261016073848_push_notifications）同一組；不重複只在這裡擋。
 * 推播排程讀這一欄決定哪天推（kb/wiki/architecture/web-push.md §5）。
 * ⚠️ 不是 `billingReminderDays`（#1305，行政的待開單提醒）。
 */
export const INVOICE_REMINDER_OFFSET_MIN = -30;
export const INVOICE_REMINDER_OFFSET_MAX = 60;
export const INVOICE_REMINDER_OFFSETS_MAX_COUNT = 6;
export const DEFAULT_INVOICE_REMINDER_OFFSETS = [-3, 0, 1, 7];

const InvoiceReminderOffsetsSchema = z
  .array(z.number().int().min(INVOICE_REMINDER_OFFSET_MIN).max(INVOICE_REMINDER_OFFSET_MAX))
  .max(INVOICE_REMINDER_OFFSETS_MAX_COUNT)
  .refine((xs) => new Set(xs).size === xs.length, { message: '提醒時間點不能重複' });

const OrgSettingsSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    attendanceResponsible: AttendanceResponsibleSchema,
    attendanceRetroactiveDays: z.number().int().min(0),
    /** 學年升級日（`MM-DD`，#1820）。只用來提醒管理員，不自動執行 */
    gradePromotionMonthDay: z.string(),
    /** 升級日前幾天提醒（0＝不提醒） */
    gradePromotionReminderDays: z.number().int().min(0).max(60),
    /** 申請送出幾天還沒處理就提醒（#1821，0＝關） */
    applicationReviewDays: z.number().int().min(0).max(30),
    /** 試聽日之後幾天還沒報名就提醒跟進（#1821，0＝關） */
    trialFollowupDays: z.number().int().min(0).max(30),
    // 下面三個是**財務設定**，只回給有 `manage_finance` 的管理員。
    // 老師與其他管理員拿到的回應裡沒有這幾個 key —— 不是 0、不是 null，是不存在，
    // 因為「餐費單價是 0」跟「你不該知道餐費單價」是兩件不同的事。
    /** 開帳時 due_date 的預設天數（規則 7：對齊發袋後兩三週的節奏） */
    invoiceDueDays: z.number().int().min(0).optional(),
    /** 待開單提醒的提前天數（#1305）：期的開始日前這麼多天，儀表板「待開單」就會出現 */
    billingReminderDays: z.number().int().min(1).max(90).optional(),
    /** 連續請假滿幾個上課日可以不收費（#1732）：只用來提醒，不改帳單 */
    leaveWaiverDays: z.number().int().min(2).max(30).optional(),
    /** 餐費的預設單價。單價存在每一筆餐記錄上，這只是開單時的起始值 */
    mealDefaultPrice: z.number().int().min(0).optional(),
    prorationBasis: ProrationBasisSchema.optional(),
    /**
     * 補習班帳戶資訊的**機構預設**（#1073），多行文字；`null` = 還沒設定。分校可覆寫
     * （`campuses.payment_info`），家長看到的是生效值（`lib/payment-info.ts`）。
     * 歸財務設定：改它等於改家長匯款的去向。
     */
    paymentInfo: z.string().nullable().optional(),
    /** 家長繳費提醒時間點（#1660），由小到大 */
    invoiceReminderOffsets: z.array(z.number().int()).optional(),
    /** 不同期制的期可否重疊（易用性第 2 線④）；false＝建期／改日期撞到別期制的期回 400 */
    allowCrossCalendarOverlap: z.boolean().optional(),
    /** 收據上的退費規定（#3506）；null＝沒填，印標準文字。每改一次留一版（`refund_terms_versions`） */
    refundTerms: z.string().nullable().optional(),
    /** 沒填時印的標準文字，給設定頁看 */
    refundTermsDefault: z.string().optional(),
  })
  .openapi('OrgSettings');

// `.strict()`：點名方式 12-05 拿掉機構層（只在分校，`PUT /api/campuses/:id`）——
// 還帶 `attendanceMode` 來的是舊畫面，回 400 讓它看得到，不默默吞掉
const UpdateOrgSettingsSchema = z
  .object({
    attendanceResponsible: AttendanceResponsibleSchema.optional(),
    attendanceRetroactiveDays: z.coerce.number().int().min(0).optional(),
    gradePromotionMonthDay: z
      .string()
      .regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/, '格式要是 MM-DD')
      .optional(),
    gradePromotionReminderDays: z.coerce.number().int().min(0).max(60).optional(),
    applicationReviewDays: z.coerce.number().int().min(0).max(30).optional(),
    trialFollowupDays: z.coerce.number().int().min(0).max(30).optional(),
    invoiceDueDays: z.coerce.number().int().min(0).optional(),
    billingReminderDays: z.coerce.number().int().min(1).max(90).optional(),
    leaveWaiverDays: z.coerce.number().int().min(2).max(30).optional(),
    mealDefaultPrice: z.coerce.number().int().min(0).optional(),
    prorationBasis: ProrationBasisSchema.optional(),
    /** 空字串存成 null（= 未設定） */
    paymentInfo: z.string().max(PAYMENT_INFO_MAX).nullable().optional(),
    /** 存的時候排序；空陣列 = 不推任何繳費提醒 */
    invoiceReminderOffsets: InvoiceReminderOffsetsSchema.optional(),
    allowCrossCalendarOverlap: z.boolean().optional(),
    /** 空白＝改回標準文字 */
    refundTerms: z.string().max(REFUND_TERMS_MAX).nullable().optional(),
  })
  .strict()
  .openapi('UpdateOrgSettings');

/**
 * 這幾個 key 只給有 `manage_finance` 的人。
 *
 * **它們目前在這支端點是零消費者**：沒有任何畫面讀或編輯，而真正需要它們的
 * `meals.ts` / `invoices.ts` / `billing-runs.ts` / `lib/proration.ts` 是直接讀
 * `organizations` 那張表。所以在這裡發給每一個老師，換不到任何東西。
 *
 * `paymentInfo`（#1073）例外：系統設定頁要讀它來編輯。它不是秘密（本來就要給家長看），
 * 放進這組是為了**寫**的門檻 —— 改帳號等於改家長匯款的去向。家長端走自己的窄讀法
 * （`childDb.orgPaymentInfo()`），不經這支。
 */
export const FINANCE_SETTING_KEYS = [
  'invoiceDueDays',
  'billingReminderDays',
  'leaveWaiverDays',
  'mealDefaultPrice',
  'prorationBasis',
  'paymentInfo',
  'invoiceReminderOffsets',
  'allowCrossCalendarOverlap',
  'refundTerms',
] as const;

export function toOrgSettingsResponse(row: Record<string, unknown>, includeFinance = true) {
  const base = {
    id: row['id'] as string,
    name: row['name'] as string,
    attendanceResponsible: (row['attendance_responsible'] as 'admin' | 'teacher') ?? 'admin',
    attendanceRetroactiveDays: (row['attendance_retroactive_days'] as number) ?? 0,
    gradePromotionMonthDay: (row['grade_promotion_month_day'] as string | undefined) ?? '09-01',
    gradePromotionReminderDays: (row['grade_promotion_reminder_days'] as number | undefined) ?? 7,
    applicationReviewDays: (row['application_review_days'] as number | undefined) ?? 3,
    trialFollowupDays: (row['trial_followup_days'] as number | undefined) ?? 1,
  };

  if (!includeFinance) return base;

  return {
    ...base,
    invoiceDueDays: (row['invoice_due_days'] as number) ?? 14,
    billingReminderDays: (row['billing_reminder_days'] as number | undefined) ?? 14,
    leaveWaiverDays: (row['leave_waiver_days'] as number | undefined) ?? 3,
    mealDefaultPrice: Number(row['meal_default_price'] ?? 0),
    prorationBasis: (row['proration_basis'] as 'days' | 'sessions') ?? 'sessions',
    paymentInfo: normalizePaymentInfo(row['payment_info']),
    invoiceReminderOffsets:
      (row['invoice_reminder_offsets'] as number[] | undefined) ?? DEFAULT_INVOICE_REMINDER_OFFSETS,
    allowCrossCalendarOverlap: row['allow_cross_calendar_overlap'] === true,
  };
}

/** 這次更新有沒有動到財務設定 —— 有的話要 `manage_finance`，不是 `manage_org_settings`。 */
export function touchesFinanceSettings(body: Record<string, unknown>): boolean {
  return FINANCE_SETTING_KEYS.some((key) => body[key] !== undefined);
}

const app = new OpenAPIHono<AppEnv>();

/** 現在的退費規定＝最新一版；一列都沒有＝沒填 */
async function currentRefundTerms(
  supabase: AppEnv['Variables']['supabase'],
  orgId: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('refund_terms_versions')
    .select('terms')
    .eq('org_id', orgId)
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(error.message);
  return (data?.[0]?.['terms'] as string | null | undefined) ?? null;
}

/** 回應：有財務權限的再帶退費規定（讀不到就整支失敗，不能當成沒填） */
async function settingsResponse(c: Context<AppEnv>, row: Record<string, unknown>) {
  const finance = hasPermission(c.get('permissions') ?? [], 'manage_finance');
  const base = toOrgSettingsResponse(row, finance);
  if (!finance) return base;
  return {
    ...base,
    refundTerms: await currentRefundTerms(c.get('supabase'), c.get('orgId')),
    refundTermsDefault: builtinRefundTerms(taipeiDateOf(new Date())),
  };
}

// 讀是全域的（老師要知道自己的點名時窗），
// 但**改組織設定只有管理員、而且要有 manage_org_settings**。
// 這一行原本不存在 —— 見 kb/wiki/architecture/authorization-scope.md 洞 1。
app.use('/settings', writeRequiresAdmin('manage_org_settings'));

const SELECT_FIELDS =
  'id, name, attendance_responsible, attendance_retroactive_days, invoice_due_days, billing_reminder_days, leave_waiver_days, meal_default_price, proration_basis, payment_info, invoice_reminder_offsets, allow_cross_calendar_overlap, grade_promotion_month_day, grade_promotion_reminder_days, application_review_days, trial_followup_days';

// GET /api/org/settings
app.openapi(
  createRoute({
    method: 'get',
    path: '/settings',
    tags: ['Org'],
    summary: '取得組織設定',
    responses: {
      200: {
        description: '組織設定',
        content: { 'application/json': { schema: OrgSettingsSchema } },
      },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');

    const { data, error } = await supabase
      .from('organizations')
      .select(SELECT_FIELDS)
      .eq('id', orgId)
      .single();

    if (error || !data) {
      return c.json({ error: '讀取組織設定失敗' }, 500);
    }

    return c.json(await settingsResponse(c, data), 200);
  },
);

// PATCH /api/org/settings
app.openapi(
  createRoute({
    method: 'patch',
    path: '/settings',
    tags: ['Org'],
    summary: '更新組織設定',
    request: {
      body: { content: { 'application/json': { schema: UpdateOrgSettingsSchema } } },
    },
    responses: {
      200: {
        description: '更新後的組織設定',
        content: { 'application/json': { schema: OrgSettingsSchema } },
      },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const body = c.req.valid('json');

    // 餐費單價、開帳天數、比例分攤基準是**財務設定** —— 改它們要 `manage_finance`，
    // 不是管組織設定的那個權限。任課老師本來就不該碰餐費，而負責點名規則的行政
    // 也不見得該動價目。
    if (
      touchesFinanceSettings(body) &&
      !hasPermission(c.get('permissions') ?? [], 'manage_finance')
    ) {
      return c.json({ error: '需要「財務管理」才能修改收費相關設定', code: 'FORBIDDEN' }, 403);
    }

    const updates: Record<string, unknown> = {};
    let refundTermsChange: Record<string, unknown> = {};
    if (body.attendanceResponsible !== undefined)
      updates['attendance_responsible'] = body.attendanceResponsible;
    if (body.attendanceRetroactiveDays !== undefined)
      updates['attendance_retroactive_days'] = body.attendanceRetroactiveDays;
    if (body.gradePromotionMonthDay !== undefined)
      updates['grade_promotion_month_day'] = body.gradePromotionMonthDay;
    if (body.gradePromotionReminderDays !== undefined)
      updates['grade_promotion_reminder_days'] = body.gradePromotionReminderDays;
    if (body.applicationReviewDays !== undefined)
      updates['application_review_days'] = body.applicationReviewDays;
    if (body.trialFollowupDays !== undefined)
      updates['trial_followup_days'] = body.trialFollowupDays;
    if (body.invoiceDueDays !== undefined) updates['invoice_due_days'] = body.invoiceDueDays;
    if (body.billingReminderDays !== undefined) {
      updates['billing_reminder_days'] = body.billingReminderDays;
    }
    if (body.leaveWaiverDays !== undefined) updates['leave_waiver_days'] = body.leaveWaiverDays;
    if (body.mealDefaultPrice !== undefined) updates['meal_default_price'] = body.mealDefaultPrice;
    if (body.prorationBasis !== undefined) updates['proration_basis'] = body.prorationBasis;
    if (body.paymentInfo !== undefined)
      updates['payment_info'] = normalizePaymentInfo(body.paymentInfo);
    if (body.allowCrossCalendarOverlap !== undefined)
      updates['allow_cross_calendar_overlap'] = body.allowCrossCalendarOverlap;
    if (body.invoiceReminderOffsets !== undefined) {
      updates['invoice_reminder_offsets'] = [...body.invoiceReminderOffsets].sort((a, b) => a - b);
    }

    // 退費規定存成新的一版，不改舊的（補印要印收款當時那版，#3506）；沒變就不加
    if (body.refundTerms !== undefined) {
      const terms = normalizeRefundTerms(body.refundTerms, taipeiDateOf(new Date()));
      if (terms !== (await currentRefundTerms(supabase, orgId))) {
        const { error } = await supabase
          .from('refund_terms_versions')
          .insert({ org_id: orgId, terms, created_by: userId });
        if (error) return c.json({ error: '儲存退費規定失敗' }, 500);
        refundTermsChange = { refund_terms: terms };
      }
    }

    // 只改退費規定時 organizations 沒有欄位要寫
    const org = supabase.from('organizations');
    const { data, error } = await (
      Object.keys(updates).length > 0
        ? org.update(updates).eq('id', orgId).select(SELECT_FIELDS)
        : org.select(SELECT_FIELDS).eq('id', orgId)
    ).single();

    if (error || !data) {
      return c.json({ error: '更新組織設定失敗' }, 500);
    }

    const changed = { ...updates, ...refundTermsChange };
    /**
     * **#828：組織設定改了要留痕跡**（當初起因是機構層的點名方式，12-05 已移到分校）。
     *
     * `details` 記的是**這次請求實際送出的欄位**（`updates` 的 key 是 snake_case 的
     * 欄位名），不是整張設定 —— 一次只改一個欄位時，稽核紀錄不該看起來像全部都動了。
     */
    logAudit(
      supabase,
      {
        orgId,
        userId,
        // `organization` 而不是 `org_settings`：被動到的實體就是 `organizations` 那一列
        //（理由寫在 20260913101500 那支 migration 的檔頭）
        resourceType: 'organization',
        resourceId: orgId,
        resourceName: null,
        action: 'update',
        details: { fields: Object.keys(changed), values: changed },
      },
      waitUntilFrom(c),
    );

    return c.json(await settingsResponse(c, data), 200);
  },
);

export default app;
