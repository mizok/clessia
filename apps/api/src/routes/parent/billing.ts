import { statusBeforeClassEnd, WITH_CLASS_EMBED } from '../../lib/session-roster';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../../index';
import { isChildAllowed, isParentRole } from '../../lib/child-scope';
import { INVOICE_SELECT, toInvoiceResponse, type InvoiceResponse } from '../../lib/invoice-query';
import { isOpenInvoice } from '../../lib/invoice-status';
import { remainingSessions } from '../../lib/session-pack';
import { getCurrentTaipeiDateString } from '../../lib/taipei-date';
import { WITHDRAW_NOTE } from '../../lib/withdraw-settlement';
import { DbUuidSchema } from '../../lib/validation';
import { waitUntilFrom } from '../../lib/wait-until';
import { paymentInfoEntries } from '../../lib/payment-info';
import type { ChildDb } from '../../lib/child-db';
import type { WithdrawSettling } from '../../lib/overpaid-queue';
import {
  InvoiceMealRecordSchema,
  MEAL_RECORD_COLUMNS,
  mealItemIdsOf,
  toMealRecords,
} from '../../lib/invoice-meal-records';

/**
 * 家長端的帳單列表。複用 `routes/invoices.ts`（admin）的 select 與 mapper
 * （`lib/invoice-query.ts`），換掉查詢用的 client（`supabase` → `childDb`），
 * 再過一層 **allowlist**（不是 denylist）映射砍掉內部備註與經手人 ——
 * allowlist 讓將來新增的欄位預設不外流，denylist 會預設外流。
 * 見 kb/wiki/architecture/parent-read-endpoints.md。
 */

const ParentInvoiceItemSchema = z
  .object({
    id: DbUuidSchema,
    /** `trial`＝試聽單（④）：安排試聽開的，0 元或試聽費 */
    type: z.enum(['tuition', 'meal', 'session_pack', 'misc', 'adjustment', 'trial']),
    amount: z.number(),
    periodMonth: z.string().nullable(),
    /** 班名（#1314 PP2）：掛在報名的明細才有；餐費等沒報名的 → null */
    className: z.string().nullable(),
    /**
     * 期繳明細的收費期間名（家長繳費重做 Q3）：「2026 年 9 月–2027 年 1 月期」；月繳、餐費等 → null。
     * 只回名稱，不回 `billingPeriodId`（allowlist）
     */
    billingPeriodName: z.string().nullable(),
    /** 班延期改過期的學費（#3529）：「原 10–12 月，班延到 1/5 開課」；沒改過是 null */
    movedFrom: z.object({ label: z.string(), opensOn: z.string() }).nullable(),
    /** 退班時減的那筆（#3300）：畫面寫「退班」不寫「折扣」。備註本身不給家長看 */
    isWithdrawal: z.boolean(),
    /** 沒上的課不收，減的那筆（#3455）：畫面寫「沒上的課」不寫「折扣」 */
    isWaived: z.boolean(),
  })
  .openapi('ParentInvoiceItem');

const ParentPaymentRecordSchema = z
  .object({
    id: DbUuidSchema,
    kind: z.enum(['payment', 'refund']),
    amount: z.number(),
    method: z.enum(['cash', 'transfer']),
    paidAt: z.string(),
    receiptNo: z.number().nullable(),
  })
  .openapi('ParentPaymentRecord');

const ParentReportSchema = z
  .object({
    status: z.enum(['pending', 'dismissed']),
    reportedAt: z.string(),
    last5: z.string().nullable(),
    amount: z.number().nullable(),
  })
  .openapi('ParentPaymentReport');
type ParentReport = z.infer<typeof ParentReportSchema>;

const ParentInvoiceSchema = z
  .object({
    id: DbUuidSchema,
    /** INV-YYMM-NNN（#1459）；回填前的舊單 → null */
    invoiceNo: z.string().nullable(),
    issuedAt: z.string(),
    dueDate: z.string().nullable(),
    status: z.enum(['unpaid', 'partial', 'paid', 'void', 'overrefunded']),
    total: z.number(),
    netPaid: z.number(),
    /** #898。作廢理由與經手人不外流（跟 note 一樣是行政內部），只給時間 */
    voidedAt: z.string().nullable(),
    /** 這張帳單屬於哪間分校（#3298）：兩校的帳戶不同，家長要知道匯到哪個 */
    campusName: z.string().nullable(),
    items: z.array(ParentInvoiceItemSchema),
    payments: z.array(ParentPaymentRecordSchema),
    /**
     * 這張最新一筆「我已轉帳」回報（R5-7）：pending＝等櫃檯確認、dismissed＝櫃檯沒對到；
     * confirmed 不回（收款紀錄已在 payments）。沒回報過 → null。備註、經手人不回
     */
    report: ParentReportSchema.nullable(),
    /**
     * 多繳是退班造成的（#3512）：哪幾班、財務決定不退了沒。不帶原因（只給行政）。
     * 不是退班來的、沒多繳、退完了 → null
     */
    withdrawal: z.object({ classNames: z.array(z.string()), kept: z.boolean() }).nullable(),
    createdAt: z.string(),
  })
  .openapi('ParentInvoice');

const ListResponseSchema = z
  .object({
    data: z.array(ParentInvoiceSchema),
    meta: z.object({
      total: z.number().int().min(0),
      /** 全量張數（#2446）：待繳＝unpaid/partial、已繳清＝paid/overrefunded、作廢 —— 不受分頁截斷 */
      counts: z.object({
        pending: z.number().int().min(0),
        paid: z.number().int().min(0),
        voided: z.number().int().min(0),
        /** 不用繳（#3469）：沒作廢、應繳 0、已收 0、一筆收退款都沒有。算在 `paid` 裡面 */
        free: z.number().int().min(0),
      }),
      /** 待繳裡最早、且已過的期限（#2446「最久的逾期」）；沒有 → null */
      overdueSince: z.string().nullable(),
      /** 待繳裡最早、且還沒過的期限（今天到期算這邊）；沒有 → null */
      nextDue: z.string().nullable(),
      page: z.number().int().min(1),
      pageSize: z.number().int().min(1),
      /** 這個孩子全部未繳清帳單的 (total − netPaid) 加總，不分頁截斷 */
      totalDue: z.number(),
      /** 已繳清但收的比應繳多的部分加總（多繳，#3219），不分頁截斷；多退、作廢、退班造成的（#3512）不算 */
      overpaid: z.number(),
      /** 退了、帳還沒結完的班（#3512），不分頁截斷；財務決定不退的不算 */
      settlingClasses: z.array(z.string()),
      /**
       * 補習班帳戶資訊（#1073）：**待繳帳單所屬分校**的生效值（分校覆寫 → 機構預設，#3298），以內容去重；
       * 沒有待繳的帳單就看在籍分校。
       * 多筆時標分校名。全都沒設定 → `[]`。
       */
      paymentInfo: z.array(z.object({ campusName: z.string().nullable(), text: z.string() })),
      /**
       * 在籍分校的電話（#2672）：「怎麼繳」沒帳戶資訊時退回「請洽櫃檯」帶得出撥號。
       * 只列有電話的分校、以電話去重；不在籍 → `[]`。
       */
      contacts: z.array(
        z.object({
          campusName: z.string(),
          phone: z.string(),
          /** 營業時間（#2677）；null = 沒填 */
          businessHours: z.string().nullable(),
        }),
      ),
      /**
       * 上方摘要（R40，#3378，擁有者 12-25）：這個孩子現在的報名**照繳費方式一行一筆，不加總**。
       * 報名＝在學／停權中／退班中且生效期間涵蓋台北今天，加上待繳費的。`paid` 一律是「每張帳單淨收（收款－退款）×
       * 命中的正項明細 ÷ 整張正項明細合計」，不超過淨收、作廢不算（#2962 第 14 列的分攤法，多切到報名這一層）：
       * 月繳＝這筆報名本月的明細；期繳＝涵蓋今天那一期的明細；堂數＝這筆報名的堂數包明細（不分期）。
       */
      lines: z.array(
        z.object({
          enrollmentId: DbUuidSchema,
          className: z.string(),
          mode: z.enum(['monthly', 'period', 'session_pack']),
          /** 停權中（#3495）：照列，畫面多寫「停權中」 */
          suspended: z.boolean(),
          /** 月繳：本月 YYYY-MM；其他 null */
          month: z.string().nullable(),
          /** 期繳：涵蓋今天的收費期間；沒有那一期或不是期繳 → null */
          period: z
            .object({ name: z.string(), startDate: z.string(), endDate: z.string() })
            .nullable(),
          paid: z.number(),
          /** 這個月（月繳）／這期（期繳）有沒作廢的學費明細、而且全部是 0（#3469）；還沒開單、堂數制 → false */
          free: z.boolean(),
          /** 堂數制：買了幾堂、還剩幾堂（可以是負的＝超上，不 clamp）；其他 null */
          purchased: z.number().nullable(),
          remaining: z.number().nullable(),
          /** 堂數制：退掉（收回）幾堂；其他 null */
          released: z.number().nullable(),
          /** 堂數制：已繳是扣掉退款之後的 */
          refunded: z.boolean(),
          /** 上完了但堂數還有剩（#3404）：class＝跟著班結束、withdrawn＝自己退班；還在上＝null */
          ended: z.enum(['class', 'withdrawn']).nullable(),
          /** 結束後財務已經決定把剩的堂數留著；還沒決定是 false */
          kept: z.boolean(),
          /** 結束後，同一班又重新報名了 */
          reenrolled: z.boolean(),
          /** 結束後還要來上的補課 YYYY-MM-DD，早的在前 */
          makeups: z.array(z.string()),
          /** 結束的那個班的分校電話；沒填或還在上 → []。不用 `contacts`：那是在籍分校，結束的班不一定在裡面 */
          contacts: z.array(
            z.object({
              campusName: z.string(),
              phone: z.string(),
              businessHours: z.string().nullable(),
            }),
          ),
        }),
      ),
    }),
  })
  .openapi('ParentInvoiceListResponse');

const ErrorSchema = z.object({ error: z.string(), code: z.string() }).openapi('ParentInvoiceError');

/**
 * allowlist：明確列出保留的欄位。**`note`（帳單/明細/收款的內部備註，例如
 * 「家長來電抱怨」「特殊減免原因」）與 `recordedBy`（內部經手人）一律不回**，
 * `proofPath`（收款憑證檔案路徑）這輪也不回 —— 家長端 v1 沒有檔案下載的 UI，
 * 回一個打不開的路徑沒有意義，要開放是另一個牽涉檔案存取授權的決定。
 */
function toParentInvoice(
  invoice: InvoiceResponse,
  classNames: ReadonlyMap<string, string>,
  periodNames: ReadonlyMap<string, string>,
  reports: ReadonlyMap<string, ParentReport>,
  /** 試聽單 id → 試聽的班名（④）：試聽明細沒有報名，明細的 note 又不外流 */
  trialClassNames: ReadonlyMap<string, string>,
  withdrawals: ReadonlyMap<string, WithdrawSettling>,
) {
  return {
    id: invoice.id,
    invoiceNo: invoice.invoiceNo,
    issuedAt: invoice.issuedAt,
    dueDate: invoice.dueDate,
    status: invoice.status,
    total: invoice.total,
    netPaid: invoice.netPaid,
    voidedAt: invoice.voidedAt,
    campusName: invoice.campusName,
    items: invoice.items.map((item) => ({
      id: item.id,
      type: item.type,
      amount: item.amount,
      periodMonth: item.periodMonth,
      className:
        (item.type === 'trial'
          ? trialClassNames.get(invoice.id)
          : item.enrollmentId && classNames.get(item.enrollmentId)) || null,
      billingPeriodName: (item.billingPeriodId && periodNames.get(item.billingPeriodId)) || null,
      movedFrom: item.movedFrom,
      isWithdrawal: item.type === 'adjustment' && !!item.note?.startsWith(WITHDRAW_NOTE),
      isWaived: item.waiverRole === 'waive',
    })),
    payments: invoice.payments.map((payment) => ({
      id: payment.id,
      kind: payment.kind,
      amount: payment.amount,
      method: payment.method,
      paidAt: payment.paidAt,
      receiptNo: payment.receiptNo,
    })),
    report: reports.get(invoice.id) ?? null,
    withdrawal: withdrawalOf(withdrawals.get(invoice.id)),
    createdAt: invoice.createdAt,
  };
}

const withdrawalOf = (w: WithdrawSettling | undefined) =>
  w ? { classNames: [...w.classNames], kept: w.kept } : null;

/** 每張帳單最新一筆回報（R5-7）；最新的是 confirmed 就不回（那張已經有收款紀錄） */
function latestReports(rows: Array<Record<string, unknown>>): Map<string, ParentReport> {
  const seen = new Set<string>();
  const out = new Map<string, ParentReport>();
  for (const row of rows) {
    const invoiceId = row['invoice_id'] as string;
    if (seen.has(invoiceId)) continue; // 已依 created_at 新到舊
    seen.add(invoiceId);
    if (row['status'] === 'confirmed') continue;
    out.set(invoiceId, {
      status: row['status'] as ParentReport['status'],
      reportedAt: row['created_at'] as string,
      last5: (row['last5'] as string | null) ?? null,
      amount: row['amount'] === null ? null : Number(row['amount']),
    });
  }
  return out;
}

/** 在籍＝佔名額的那兩種狀態（跟 `enrollments/validation.ts` 的額滿判斷同一組） */
const ENROLLED_STATUSES = new Set(['active', 'pending_payment']);

/** 在籍分校與各分校的帳戶資訊（#1073）、電話（#2672）。讀法全走 childDb，不碰原始 supabase */
async function readCampuses(childDb: ChildDb, childId: string) {
  const [enrollments, campuses, org] = await Promise.all([
    childDb
      .from('enrollments', 'student_id')
      .pluck(`id, status, classes(campus_id), ${WITH_CLASS_EMBED}`, 'id', childId),
    // 一個機構幾間而已，整批撈來對
    childDb.orgRef('campuses').select('id, name, payment_info, phone, business_hours'),
    childDb.orgPaymentInfo(),
  ]);
  const enrolledIds = new Set(
    enrollments.rows
      // 跟著班結束的照結束前的狀態算：帳還沒繳清，要找得到分校電話（#3476）
      .filter((r) => {
        const row = r as unknown as Parameters<typeof statusBeforeClassEnd>[0];
        return ENROLLED_STATUSES.has(statusBeforeClassEnd(row) ?? row.status);
      })
      .map((r) => (r['classes'] as { campus_id?: string } | null)?.campus_id),
  );
  const all = (campuses.data ?? []) as unknown as CampusRow[];
  return {
    error: enrollments.error ?? campuses.error ?? org.error,
    all,
    enrolled: all.filter((r) => enrolledIds.has(r.id)),
    orgPaymentInfo: org.paymentInfo,
  };
}

interface CampusRow {
  readonly id: string;
  readonly name: string;
  readonly payment_info: string | null;
  readonly phone: string | null;
  readonly business_hours: string | null;
}

/** 在籍分校的電話，以電話去重 */
function contactsOf(campuses: readonly CampusRow[]) {
  const contacts = new Map<string, { campusName: string; businessHours: string | null }>();
  for (const r of campuses) {
    const phone = r.phone?.trim();
    if (phone && !contacts.has(phone)) {
      contacts.set(phone, { campusName: r.name, businessHours: r.business_hours?.trim() || null });
    }
  }
  return [...contacts].map(([phone, c]) => ({ phone, ...c }));
}

function groupOf(status: InvoiceResponse['status']): 'pending' | 'paid' | 'voided' {
  if (status === 'void') return 'voided';
  return isOpenInvoice(status) ? 'pending' : 'paid';
}

const GROUP_ORDER = { pending: 0, paid: 1, voided: 2 } as const;

/**
 * 家長端的列順序（#2446，同 A6 `p-payments.html`）：待繳依期限升冪（沒期限墊底）→
 * 已繳清依開立日新到舊 → 作廢依開立日新到舊。前端分章靠這個順序，所以第 1 頁就是最該先繳的。
 */
function sortForParent(invoices: InvoiceResponse[]): InvoiceResponse[] {
  return [...invoices].sort((a, b) => {
    const ga = groupOf(a.status);
    const gb = groupOf(b.status);
    if (ga !== gb) return GROUP_ORDER[ga] - GROUP_ORDER[gb];
    if (ga === 'pending') {
      const da = a.dueDate ?? '9999';
      const db = b.dueDate ?? '9999';
      if (da !== db) return da < db ? -1 : 1;
    }
    return a.issuedAt < b.issuedAt ? 1 : a.issuedAt > b.issuedAt ? -1 : 0;
  });
}

const app = new OpenAPIHono<AppEnv>();

// GET /api/me/billing
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Me'],
    summary: '這個孩子的帳單列表',
    request: {
      query: z.object({
        childId: DbUuidSchema,
        page: z.coerce.number().int().min(1).default(1).optional(),
        pageSize: z.coerce.number().int().min(1).max(100).default(20).optional(),
      }),
    },
    responses: {
      200: { description: '成功', content: { 'application/json': { schema: ListResponseSchema } } },
      403: {
        description: '不是家長身分或這個孩子不在範圍內',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    if (!isParentRole(c.get('roles'))) {
      return c.json({ error: '不是家長身分', code: 'NOT_PARENT' }, 403);
    }

    const { childId, page = 1, pageSize = 20 } = c.req.valid('query');

    if (!isChildAllowed(c.get('studentScope'), childId)) {
      return c.json({ error: '沒有這個孩子的權限', code: 'CHILD_OUT_OF_SCOPE' }, 403);
    }

    const childDb = c.get('childDb');
    const from = (page - 1) * pageSize;

    // 撈這個孩子的**全部**帳單，排序與分頁在記憶體做（#2446）：`totalDue`、張數、期限都要全量，
    // 分頁截斷不能拿來算；而排序是「待繳依期限」，DB 單一 order 排不出這種分組順序。
    // ponytail: 一個孩子幾十到幾百張；真的上千張再改成 DB 端分組排序。
    const today = getCurrentTaipeiDateString();
    const [
      allResult,
      campuses,
      termResult,
      enrollmentNames,
      periodRows,
      lineRows,
      reportRows,
      trialRows,
    ] = await Promise.all([
      childDb.from('invoices', 'student_id').select(INVOICE_SELECT).eq('student_id', childId),
      readCampuses(childDb, childId),
      childDb
        .orgRef('billing_periods')
        .select('id, name, start_date, end_date')
        .lte('start_date', today)
        .gte('end_date', today)
        .order('start_date', { ascending: false })
        .limit(1),
      // 明細 → 報名 → 班名（PP2）。含退班的報名：舊帳單的班名不該因為退班就消失
      childDb.from('enrollments', 'student_id').pluck('id, classes(name)', 'id', childId),
      // 期繳明細的期間名（Q3）：機構的收費期間一年幾筆，整批撈來對 id；不動 INVOICE_SELECT（管理端共用）
      childDb.orgRef('billing_periods').select('id, name'),
      // 上方摘要的報名（R40）：在學／停權中／退班中／待繳費，生效期間在記憶體篩
      childDb
        .from('enrollments', 'student_id')
        .select(
          'id, class_id, status, billing_mode, billing_from, effective_from, effective_to, classes(name, leave_deducts_session, end_date, campus_id), enrollment_end_snapshots(status, settled_at), enrollment_withdrawal_plans(ended_at), session_packs(purchased_count, released_count)',
        )
        .eq('student_id', childId)
        .in('status', ['active', 'suspended', 'withdrawal', 'pending_payment']),
      // 「我已轉帳」回報（R5-7）：這個孩子的全部回報，新到舊，每張取第一筆
      childDb
        .from('payment_reports', 'student_id')
        .select('invoice_id, status, last5, amount, created_at')
        .eq('student_id', childId)
        .order('created_at', { ascending: false }),
      // 試聽單 → 試聽的班名（④）。改安排作廢的舊單不再連著申請，那張就只寫「試聽」
      childDb
        .from('trial_requests', 'student_id')
        .select('invoice_id, classes(name)')
        .eq('student_id', childId),
    ]);

    if (
      allResult.error ||
      campuses.error ||
      termResult.error ||
      enrollmentNames.error ||
      periodRows.error ||
      lineRows.error ||
      reportRows.error ||
      trialRows.error
    ) {
      return c.json({ error: '讀取帳單失敗', code: 'FETCH_BILLING_FAILED' }, 500);
    }

    const allRows = (allResult.data ?? []) as unknown as Record<string, unknown>[];

    const classNames = new Map<string, string>();
    for (const row of enrollmentNames.rows) {
      const name = (row['classes'] as { name?: string } | null)?.name;
      if (name) classNames.set(row['id'] as string, name);
    }
    const trialClassNames = new Map<string, string>();
    for (const row of (trialRows.data ?? []) as unknown as Array<Record<string, unknown>>) {
      const name = (row['classes'] as { name?: string } | null)?.name;
      if (row['invoice_id'] && name) trialClassNames.set(row['invoice_id'] as string, name);
    }
    const periodNames = new Map(
      ((periodRows.data ?? []) as unknown as Array<{ id: string; name: string }>).map((r) => [
        r.id,
        r.name,
      ]),
    );
    const reports = latestReports(
      (reportRows.data ?? []) as unknown as Array<Record<string, unknown>>,
    );
    const allInvoices = sortForParent(allRows.map((row) => toInvoiceResponse(row)));
    const overpaidInvoices = allInvoices.filter(
      // 只看繳清的：多退（淨額 < 0）與作廢各有自己的狀態
      (invoice) => invoice.status === 'paid' && invoice.netPaid > invoice.total,
    );
    const withdrawals = overpaidInvoices.length
      ? await childDb.withdrawSettling(
          childId,
          overpaidInvoices.map((invoice) => invoice.id),
        )
      : { rows: new Map<string, WithdrawSettling>(), error: null };
    if (withdrawals.error) {
      console.error('[me/billing] 退班結算讀取失敗', withdrawals.error);
      return c.json({ error: '讀取帳單失敗', code: 'FETCH_BILLING_FAILED' }, 500);
    }
    const mapped = allInvoices
      .slice(from, from + pageSize)
      .map((invoice) =>
        toParentInvoice(
          invoice,
          classNames,
          periodNames,
          reports,
          trialClassNames,
          withdrawals.rows,
        ),
      );
    const pendingDues = allInvoices
      .filter((invoice) => isOpenInvoice(invoice.status) && invoice.dueDate !== null)
      .map((invoice) => invoice.dueDate!); // 已依期限升冪
    const counts = { pending: 0, paid: 0, voided: 0, free: 0 };
    for (const invoice of allInvoices) {
      counts[groupOf(invoice.status)]++;
      // 不用繳（#3469）：退到 0 的跟它 total、netPaid 一樣，只能看有沒有收退款
      if (
        invoice.status === 'paid' &&
        invoice.total === 0 &&
        invoice.netPaid === 0 &&
        invoice.payments.length === 0
      )
        counts.free++;
    }
    const totalDue = allInvoices
      // isOpenInvoice 而不是 `!== 'paid'` —— 作廢單的 total − netPaid 是全額（#898）
      .filter((invoice) => isOpenInvoice(invoice.status))
      .reduce((sum, invoice) => sum + (invoice.total - invoice.netPaid), 0);

    // 怎麼繳：匯到待繳帳單那間分校的帳戶；都繳清了才看在籍分校
    const openCampusIds = new Set(
      allInvoices.filter((invoice) => isOpenInvoice(invoice.status)).map((i) => i.campusId),
    );
    const payTo = openCampusIds.size
      ? campuses.all.filter((r) => openCampusIds.has(r.id))
      : campuses.enrolled;

    // 退班造成的另外說「已退班，結算中」，不叫家長去問多繳（#3512）
    const overpaid = overpaidInvoices
      .filter((invoice) => !withdrawals.rows.has(invoice.id))
      .reduce((sum, invoice) => sum + (invoice.netPaid - invoice.total), 0);

    const period = ((termResult.data ?? []) as unknown as Array<Record<string, string>>)[0];
    // 每張淨收照命中的正項明細比例分攤（#2962 第 14 列）：跨期／跨班合開的單只算命中那份，部分繳照比例，
    // 折扣（負項）按比例攤掉，不超過淨收；作廢不算
    const paidShare = (hit: (item: InvoiceResponse['items'][number]) => boolean) =>
      allInvoices
        .filter((invoice) => invoice.status !== 'void')
        .reduce((sum, invoice) => {
          // 補收是把少收的加回來，不是另外買的東西：算進來會把已繳攤薄（#3404）
          const charges = invoice.items.filter(
            (item) => item.amount > 0 && item.waiverRole !== 'recharge',
          );
          const chargeTotal = charges.reduce((acc, item) => acc + item.amount, 0);
          const part = charges.filter(hit).reduce((acc, item) => acc + item.amount, 0);
          if (part === 0 || invoice.netPaid <= 0) return sum;
          return (
            sum + Math.min(Math.round((invoice.netPaid * part) / chargeTotal), invoice.netPaid)
          );
        }, 0);

    type LineRow = {
      id: string;
      class_id: string;
      status: string;
      billing_mode: 'monthly' | 'period' | 'session_pack' | null;
      billing_from: string | null;
      effective_from: string;
      effective_to: string | null;
      classes: {
        name: string;
        leave_deducts_session: boolean;
        end_date?: string | null;
        campus_id?: string;
      } | null;
      enrollment_end_snapshots?: { status: string; settled_at: string | null } | null;
      enrollment_withdrawal_plans?: Array<{ ended_at: string | null }>;
      session_packs?: Array<{ purchased_count: number; released_count: number }>;
    };
    /**
     * 他的課結束了沒（#3404 定案）。自己退班的沒有收班快照（退班時刪掉），或快照記的是退班；
     * 過了午夜、排程還沒寫快照的，看班的結束日
     */
    const endedAs = (e: LineRow): 'class' | 'withdrawn' | null => {
      const past = e.effective_to !== null && e.effective_to < today;
      if (e.status === 'withdrawal') {
        return !past ? null : statusBeforeClassEnd(e) !== null ? 'class' : 'withdrawn';
      }
      const classOver = (e.classes?.end_date ?? today) < today;
      return classOver || (past && e.enrollment_end_snapshots) ? 'class' : null;
    };
    /** 預定退班到期、財務還沒算錢的，那筆預定還開著（排程還沒把他改成退班時也是）；當場退班的算完錢才會變退班 */
    const settling = (e: LineRow) =>
      (e.enrollment_withdrawal_plans ?? []).some((p) => p.ended_at === null);
    const hasPack = (e: LineRow) =>
      (e.session_packs ?? []).some((p) => p.purchased_count > p.released_count);
    const current = ((lineRows.data ?? []) as unknown as LineRow[])
      .filter(
        (e) =>
          e.billing_mode !== null &&
          (endedAs(e)
            ? // 還沒繳錢的「待繳」本來就看得到
              e.status !== 'pending_payment' && hasPack(e) && !settling(e)
            : e.status === 'pending_payment' ||
              (e.effective_from <= today && (e.effective_to === null || e.effective_to >= today))),
      )
      // 還在上的在前；再來先報的在前（同 #3306 孩子清單照建立順序）；同一天報的照班名
      .sort(
        (a, b) =>
          Number(endedAs(a) !== null) - Number(endedAs(b) !== null) ||
          a.effective_from.localeCompare(b.effective_from) ||
          (a.classes?.name ?? '').localeCompare(b.classes?.name ?? ''),
      );
    // 換了計費方式、還沒到起算日（#3373）：這段時間照舊，不能先寫成新方式「已繳 0 元」
    const notYet = (e: LineRow) => e.billing_from !== null && e.billing_from > today;
    // 結束的看還有沒有包，不看現在的計費方式（同班結束名單，#3503）
    const packEnrollments = current.filter(
      (e) => e.billing_mode === 'session_pack' || notYet(e) || endedAs(e) !== null,
    );
    const balances = packEnrollments.length
      ? await childDb.sessionPackBalances(
          childId,
          packEnrollments.map((e) => ({ id: e.id, classId: e.class_id })),
        )
      : { rows: new Map<string, never>(), error: null };
    if (balances.error) {
      console.error('[me/billing] 堂數餘額讀取失敗', balances.error);
      return c.json({ error: '讀取帳單失敗', code: 'FETCH_BILLING_FAILED' }, 500);
    }
    const month = today.slice(0, 7);
    const modeNow = (e: LineRow) => {
      if (endedAs(e)) return 'session_pack';
      if (!notYet(e)) return e.billing_mode!;
      const billed = (hit: (item: InvoiceResponse['items'][number]) => boolean) =>
        allInvoices.some(
          (i) => i.status !== 'void' && i.items.some((x) => x.enrollmentId === e.id && hit(x)),
        );
      if (period && billed((x) => x.billingPeriodId === period['id'])) return 'period';
      if (billed((x) => x.periodMonth?.slice(0, 7) === month)) return 'monthly';
      return balances.rows.get(e.id)?.purchased ? 'session_pack' : e.billing_mode!;
    };
    const allLines = current.map((e) => {
      const mode = modeNow(e);
      const base = {
        enrollmentId: e.id,
        className: e.classes?.name ?? '',
        mode,
        suspended: e.status === 'suspended' && !endedAs(e),
        month: null as string | null,
        period: null as { name: string; startDate: string; endDate: string } | null,
        purchased: null as number | null,
        remaining: null as number | null,
        released: null as number | null,
        refunded: false,
        ended: endedAs(e),
        kept: false,
        reenrolled: false,
        makeups: [] as string[],
        contacts: [] as ReturnType<typeof contactsOf>,
      };
      const mine = (item: InvoiceResponse['items'][number]) => item.enrollmentId === e.id;
      // 這個月（期）開了學費、全部是 0（#3469）：最上面那行寫「不收學費」，不寫「已繳 0 元」
      const freeTuition = (hit: (item: InvoiceResponse['items'][number]) => boolean) => {
        const tuition = allInvoices
          .filter((invoice) => invoice.status !== 'void')
          .flatMap((invoice) => invoice.items)
          .filter((item) => item.type === 'tuition' && mine(item) && hit(item));
        return tuition.length > 0 && tuition.every((item) => item.amount === 0);
      };
      if (mode === 'monthly') {
        const thisMonth = (item: InvoiceResponse['items'][number]) =>
          item.periodMonth?.slice(0, 7) === month;
        return {
          ...base,
          month,
          paid: paidShare((item) => mine(item) && thisMonth(item)),
          free: freeTuition(thisMonth),
        };
      }
      if (mode === 'period') {
        if (!period) return { ...base, paid: 0, free: false };
        return {
          ...base,
          period: {
            name: period['name']!,
            startDate: period['start_date']!,
            endDate: period['end_date']!,
          },
          paid: paidShare((item) => mine(item) && item.billingPeriodId === period['id']),
          free: freeTuition((item) => item.billingPeriodId === period['id']),
        };
      }
      const ownPack = (item: InvoiceResponse['items'][number]) =>
        mine(item) && item.type === 'session_pack';
      // 退堂數、退班、班結束減帳單都寫這筆報名的 waive，撤回寫 recharge 抵掉；餐費、折扣、重複繳的都沒有
      const lowered = (i: InvoiceResponse) =>
        i.items.filter((x) => mine(x) && x.waiverRole).reduce((sum, x) => sum + x.amount, 0) < 0;
      const b = balances.rows.get(e.id) ?? {
        purchased: 0,
        released: 0,
        statuses: [],
        makeups: [],
      };
      return {
        ...base,
        purchased: b.purchased,
        released: b.released,
        remaining: remainingSessions(
          [{ purchasedCount: b.purchased, releasedCount: b.released }],
          b.statuses,
          Boolean(e.classes?.leave_deducts_session),
        ),
        // ponytail: 分不出「堂數少收但沒退到錢、同一張又退過餐費」；要分得看 refund_actions 每筆退的是什麼
        refunded: allInvoices.some(
          (i) =>
            i.status !== 'void' &&
            i.items.some(ownPack) &&
            lowered(i) &&
            i.payments.some((p) => p.kind === 'refund'),
        ),
        // 決定退的當下剩堂就收回了，所以處理過又還有剩＝保留
        kept:
          base.ended === 'withdrawn' ||
          (base.ended === 'class' && Boolean(e.enrollment_end_snapshots?.settled_at)),
        reenrolled:
          base.ended !== null &&
          current.some((o) => o.id !== e.id && o.class_id === e.class_id && !endedAs(o)),
        makeups: base.ended ? [...b.makeups] : [],
        contacts: base.ended
          ? contactsOf(campuses.all.filter((r) => r.id === e.classes?.campus_id))
          : [],
        paid: paidShare(ownPack),
        // 堂數制那行照舊寫剩幾堂（#3469 計畫席定）
        free: false,
      };
    });
    // 結束後退掉、用完、超上的不列；包已收掉（改了計費方式）的也不列
    const lines = allLines.filter((l) => !l.ended || (l.remaining ?? 0) > 0);

    return c.json(
      {
        data: mapped,
        meta: {
          total: allInvoices.length,
          counts,
          overdueSince: pendingDues.find((d) => d < today) ?? null,
          nextDue: pendingDues.find((d) => d >= today) ?? null,
          page,
          pageSize,
          totalDue,
          overpaid,
          settlingClasses: [
            ...new Set(
              [...withdrawals.rows.values()].filter((w) => !w.kept).flatMap((w) => w.classNames),
            ),
          ],
          paymentInfo: paymentInfoEntries(
            payTo.map((r) => ({ name: r.name, paymentInfo: r.payment_info })),
            campuses.orgPaymentInfo,
          ),
          contacts: contactsOf(campuses.enrolled),
          lines,
        },
      },
      200,
    );
  },
);

// GET /api/me/billing/{invoiceId}/meal-records —— 帳單詳情的訂餐表（擁有者 12-08，同管理端收費單）
// 帳單與餐都走 childDb：不是自己孩子的帳單＝404，餐也只讀得到自己孩子的
app.openapi(
  createRoute({
    method: 'get',
    path: '/{invoiceId}/meal-records',
    tags: ['Me'],
    summary: '家長看帳單的訂餐表',
    request: { params: z.object({ invoiceId: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功；沒有餐費明細回空陣列',
        content: {
          'application/json': { schema: z.object({ data: z.array(InvoiceMealRecordSchema) }) },
        },
      },
      403: {
        description: '不是家長身分',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '帳單不存在或不在這個家長的孩子範圍內',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    if (!isParentRole(c.get('roles'))) {
      return c.json({ error: '不是家長身分', code: 'NOT_PARENT' }, 403);
    }
    const { invoiceId } = c.req.valid('param');
    const childDb = c.get('childDb');
    const found = await childDb
      .from('invoices', 'student_id')
      .select('id, invoice_items(id, type)')
      .eq('id', invoiceId)
      .maybeSingle();
    if (found.error) return c.json({ error: '讀取失敗', code: 'SERVER_ERROR' }, 500);
    if (!found.data) return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    const itemIds = mealItemIdsOf(found.data as unknown as Record<string, unknown>);
    if (itemIds.length === 0) return c.json({ data: [] }, 200);
    const { data, error } = await childDb
      .from('meal_records', 'student_id')
      .select(MEAL_RECORD_COLUMNS)
      .in('invoice_item_id', itemIds);
    if (error) return c.json({ error: '讀取失敗', code: 'SERVER_ERROR' }, 500);
    return c.json(
      { data: toMealRecords((data ?? []) as unknown as Record<string, unknown>[]) },
      200,
    );
  },
);

// POST /api/me/billing/{invoiceId}/reports —— 家長「我已轉帳」（R5-7）
//
// 寫一筆待確認單給櫃檯對帳。**不是收款**：不碰帳單金額與狀態。帳單讀法走 childDb（scope 外＝404，
// 不說「有這張但不是你的」）；寫入走 childDb.insert（學生不在 scope 不送、org_id 蓋 session 的）。
// 一張帳單同時只有一筆 pending，由 DB 的 partial unique 擋（兩支手機同時按也擋得住）。
const CreateReportSchema = z
  .object({
    /** 帳號末五碼（選填） */
    last5: z
      .string()
      .regex(/^\d{5}$/)
      .optional(),
    /** 轉了多少（選填；前端預填這張還要繳的） */
    amount: z.number().int().positive().optional(),
    note: z.string().max(200).optional(),
  })
  .openapi('CreateParentPaymentReport');

app.openapi(
  createRoute({
    method: 'post',
    path: '/{invoiceId}/reports',
    tags: ['Me'],
    summary: '家長回報已轉帳（待櫃檯確認）',
    request: {
      params: z.object({ invoiceId: DbUuidSchema }),
      body: { content: { 'application/json': { schema: CreateReportSchema } } },
    },
    responses: {
      201: {
        description: '已回報',
        content: { 'application/json': { schema: z.object({ data: ParentReportSchema }) } },
      },
      403: {
        description: '不是家長身分',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '帳單不存在或不在這個家長的孩子範圍內',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description:
          '帳單已作廢（INVOICE_VOIDED）、已繳清（INVOICE_SETTLED），或已有一筆等確認（ALREADY_REPORTED）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    if (!isParentRole(c.get('roles'))) {
      return c.json({ error: '不是家長身分', code: 'NOT_PARENT' }, 403);
    }
    const { invoiceId } = c.req.valid('param');
    const body = c.req.valid('json');
    const childDb = c.get('childDb');

    const found = await childDb
      .from('invoices', 'student_id')
      .select(INVOICE_SELECT)
      .eq('id', invoiceId)
      .maybeSingle();
    if (found.error) return c.json({ error: '回報失敗', code: 'SERVER_ERROR' }, 500);
    if (!found.data) return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    const invoice = toInvoiceResponse(found.data as unknown as Record<string, unknown>);
    if (invoice.status === 'void') {
      return c.json({ error: '這張帳單已作廢，不用繳', code: 'INVOICE_VOIDED' }, 409);
    }
    if (!isOpenInvoice(invoice.status)) {
      return c.json({ error: '這張帳單已經繳清了', code: 'INVOICE_SETTLED' }, 409);
    }

    const { data, error, outOfScope } = await childDb.from('payment_reports', 'student_id').insert(
      {
        invoice_id: invoiceId,
        student_id: invoice.studentId,
        reported_by: c.get('userId'),
        last5: body.last5 ?? null,
        amount: body.amount ?? null,
        note: body.note?.trim() || null,
      },
      'id, status, last5, amount, created_at',
    );
    if (outOfScope) return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    if ((error as { code?: string } | null)?.code === '23505') {
      return c.json({ error: '這張已經回報過了，等櫃檯確認', code: 'ALREADY_REPORTED' }, 409);
    }
    if (error || !data) return c.json({ error: '回報失敗', code: 'SERVER_ERROR' }, 500);
    const row = data as Record<string, unknown>;
    // R25 ①（#3352）：回報寫進去之後才通知；通知失敗只記 log，不讓回報失敗
    const job = childDb.notifyPaymentReported(row['id'] as string);
    const wu = waitUntilFrom(c);
    if (wu) wu(job);
    else await job;
    return c.json(
      {
        data: {
          status: 'pending' as const,
          reportedAt: row['created_at'] as string,
          last5: (row['last5'] as string | null) ?? null,
          amount: row['amount'] === null ? null : Number(row['amount']),
        },
      },
      201,
    );
  },
);

export default app;
