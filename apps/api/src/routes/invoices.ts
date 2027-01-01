import { afterActivated, arrivalsToMark, auditTickedArrivals } from '../lib/after-activated';
import { ensureAttendanceSessionEvents } from '../lib/attendance-session-events';
import {
  ARRIVALS_STALE,
  ArrivalsInputSchema,
  ArrivalsSchema,
  ArrivalsStale,
  unpaidArrivals,
  type ArrivalsInput,
} from '../lib/unpaid-arrivals';
import { dueBeforeIssueError, futureDateError } from '../lib/date-limits';
import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { Pool } from 'pg';
import type { AppEnv } from '../index';
import { logAudit } from '../utils/audit';
import { getAuth } from '../lib/get-auth';
import {
  recordPayment,
  type ActivatedRow,
  type ChangedRow,
  type ConfirmedReport,
  type RecordPaymentOutcome,
} from '../lib/record-payment';
import {
  notifyPaymentConfirmed,
  notifyPaymentDismissed,
  notifyRefundRecorded,
  notifyBillOwedAgain,
} from '../lib/notify-events';
import { INVOICE_SELECT, toInvoiceResponse } from '../lib/invoice-query';
import {
  InvoiceMealRecordSchema,
  MEAL_RECORD_COLUMNS,
  mealItemIdsOf,
  toMealRecords,
} from '../lib/invoice-meal-records';
import { sliceDerivedPage } from '../lib/derived-page';
import { waitUntilFrom } from '../lib/wait-until';
import { DbUuidSchema } from '../lib/validation';
import {
  attachParentContacts,
  PARENT_RELATION_COLUMNS,
  type ParentRelationRow,
} from '../lib/student-parents';
import { paymentInfoEntries } from '../lib/payment-info';
import { isPlaceholderEmail } from './parents';
import { findInOrg, inOrg, missingInOrg } from '../lib/org-scope';
import { campusFilterIds, getCampusScope, type CampusScope } from '../lib/campus-scope';
import { invoiceInScope, studentInScope } from '../lib/invoice-campus-scope';
import { enrollmentCampuses, itemCampusError, resolveInvoiceCampus } from '../lib/invoice-campus';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { dueStateOn, whereDueWithin, whereOverdue } from '../lib/invoice-overdue';
import { summarizeInvoices } from '../lib/invoice-summary';
import { fetchAllPages } from '../lib/fetch-all-pages';
import { lastContactAtByStudent } from '../lib/last-contact';
import { pendingReportInvoiceIds, pendingReportsByInvoice } from '../lib/payment-reports';
import { hasPermission } from '../lib/permissions';
import { REMOVAL_BLOCK_MESSAGE, REMOVAL_REFUSAL_MESSAGE } from '../lib/remove-enrollment';
import { previewVoid, voidInvoice, type VoidOutcome } from '../lib/void-invoice';
import {
  allocateOldestFirst,
  openInvoices,
  recordPaymentsBatch,
} from '../lib/record-payments-batch';
import { keepOverpaidInTx, type KeepOverpaidResult, overpaidQueue } from '../lib/overpaid-queue';
import { toCsv, TAIPEI_TIME_NOTE } from '../lib/csv';
import { REFUND_LOG_CSV_COLUMNS, refundLog, refundLogCsvRow } from '../lib/refund-log';
import { withTx } from '../lib/pg-tx';
import { refundProof } from '../lib/refund-proof';
import {
  commitRefundInTx,
  planRefund,
  refundOptions,
  type CommitRefundResult,
  type RefundError,
  type RefundPlan,
} from '../lib/refunds';
import {
  RECHARGE_BLOCK_MESSAGE,
  REVOKE_BLOCK_MESSAGE,
  rechargeActionInTx,
  rechargeSessionsInTx,
  revokeRefundInTx,
} from '../lib/refund-revoke';
import { isOpenInvoice, type InvoiceStatus, type VoidBlockReason } from '../lib/invoice-status';

/**
 * 帳單、明細、收款、催繳。
 *
 * **狀態不是欄位**（`lib/invoice-status.ts`）。每一支會回傳帳單的端點都用同一組
 * 巢狀 select 把 items 與 payments 一起撈出來再推導 —— 不這樣做就會變成 N+1。
 *
 * 業務規則見 kb/wiki/rules/billing-rules.md。
 */

/** 回應看得到的明細型別；`trial`（試聽單，④）只由安排試聽開（`lib/trial-schedule.ts`） */
const ITEM_TYPES = ['tuition', 'meal', 'session_pack', 'misc', 'adjustment', 'trial'] as const;
/** 手開帳單、加明細收的型別：不收 `trial` —— 試聽單跟著試聽走（billing-rules §9） */
const WRITE_ITEM_TYPES = ['tuition', 'meal', 'session_pack', 'misc', 'adjustment'] as const;
const PAYMENT_KINDS = ['payment', 'refund'] as const;
const PAYMENT_METHODS = ['cash', 'transfer'] as const;
const INVOICE_STATUSES = ['unpaid', 'partial', 'paid', 'void', 'overrefunded'] as const;
const DUE_STATES = ['overdue', 'dueSoon', 'notDue'] as const;

/** 作廢單凍結（#898）。四支寫入共用的回應 —— DB trigger 另有一層，催繳那支沒有 */
const VOIDED = { error: '這張帳單已作廢，不能再修改', code: 'INVOICE_VOIDED' } as const;

const InvoiceItemSchema = z
  .object({
    id: DbUuidSchema,
    type: z.enum(ITEM_TYPES),
    enrollmentId: DbUuidSchema.nullable(),
    amount: z.number(),
    billingPeriodId: DbUuidSchema.nullable(),
    periodMonth: z.string().nullable(),
    note: z.string().nullable(),
    /** 明細所屬報名的班名（#2924 A16）；沒有報名（餐費、雜項、折扣…）是 null */
    className: z.string().nullable(),
    /** 明細所屬報名的狀態；沒有報名是 null */
    enrollmentStatus: z
      .enum(['pending_payment', 'active', 'suspended', 'withdrawal', 'void'])
      .nullable(),
    /** 期繳明細的收費期間名；月繳、餐費等是 null */
    billingPeriodName: z.string().nullable(),
    /** 班延期改過期的學費（#3529）：「原 10–12 月，班延到 1/5 開課」；沒改過是 null */
    movedFrom: z.object({ label: z.string(), opensOn: z.string() }).nullable(),
    /** 少收、補收寫的明細；作廢重開時照抄，不能手改（#3434） */
    waiverRole: z.enum(['waive', 'recharge']).nullable(),
  })
  .openapi('InvoiceItem');

const PaymentRecordSchema = z
  .object({
    id: DbUuidSchema,
    kind: z.enum(PAYMENT_KINDS),
    amount: z.number(),
    method: z.enum(PAYMENT_METHODS),
    paidAt: z.string(),
    proofPath: z.string().nullable(),
    receiptNo: z.number().nullable(),
    note: z.string().nullable(),
    recordedBy: z.string().nullable(),
  })
  .openapi('PaymentRecord');

const InvoiceSchema = z
  .object({
    id: DbUuidSchema,
    orgId: DbUuidSchema,
    /** 這張帳單屬於哪間分校（一張只屬於一間，#3298） */
    campusId: DbUuidSchema,
    campusName: z.string().nullable(),
    /** INV-YYMM-NNN（#1459）。null 只會是回填前的舊單 */
    invoiceNo: z.string().nullable(),
    studentId: DbUuidSchema,
    studentName: z.string().nullable(),
    studentGrade: z.string().nullable(),
    issuedAt: z.string(),
    dueDate: z.string().nullable(),
    note: z.string().nullable(),
    /** 推導值，不是欄位 —— 唯一例外是 void，它來自 voided_at（#898） */
    status: z.enum(INVOICE_STATUSES),
    total: z.number(),
    /** 收款減退費 */
    netPaid: z.number(),
    voidedAt: z.string().nullable(),
    voidedBy: z.string().nullable(),
    voidReason: z.string().nullable(),
    items: z.array(InvoiceItemSchema),
    payments: z.array(PaymentRecordSchema),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('Invoice');

/**
 * 列表的一列多帶這位學生最近一次聯絡家長的時間（#2651 N-10：「還沒聯絡／N 天前聯絡」）。
 * 只在列表：只查這一頁的學生，單張與收款回應不帶
 */
const CONTACT_READ_FAILED = {
  error: '讀取帳單失敗',
  code: 'LIST_FAILED',
  message: '聯絡紀錄讀取失敗',
} as const;
/**
 * 家長「我已轉帳」回報（R5-7）：這張帳單等確認的那一筆（一張同時只有一筆）。只在未繳清的帳單上帶；
 * 回報不等於收款，金額與狀態不受它影響
 */
const ParentReportSchema = z
  .object({
    id: DbUuidSchema,
    last5: z.string().nullable(),
    amount: z.number().nullable(),
    note: z.string().nullable(),
    reportedAt: z.string(),
  })
  .nullable()
  .openapi('InvoiceParentReport');
const InvoiceListItemSchema = InvoiceSchema.extend({
  lastContactAt: z.string().nullable(),
  parentReport: ParentReportSchema,
});

/** 列表這一頁補上 lastContactAt；讀不到聯絡紀錄就回 null（路由回 500，不假裝「還沒聯絡」） */
async function withLastContact<T extends { studentId: string }>(
  supabase: AppEnv['Variables']['supabase'],
  orgId: string,
  rows: T[],
): Promise<Array<T & { lastContactAt: string | null }> | null> {
  const { map, error } = await lastContactAtByStudent(
    supabase,
    orgId,
    rows.map((row) => row.studentId),
  );
  if (error) return null;
  return rows.map((row) => ({ ...row, lastContactAt: map.get(row.studentId) ?? null }));
}

/** 這一頁帳單補上 parentReport（R5-7）；讀不到回 null（路由回 500，不假裝「沒有回報」） */
async function withParentReports<T extends { id: string; status: InvoiceStatus }>(
  supabase: AppEnv['Variables']['supabase'],
  orgId: string,
  rows: T[],
) {
  const { map, error } = await pendingReportsByInvoice(
    supabase,
    orgId,
    rows.map((row) => row.id),
  );
  if (error) return null;
  return rows.map((row) => ({
    ...row,
    // 收款繳清會結掉回報（#3216）；作廢、或改明細改到繳清的帳單上還可能留著 pending，不畫
    parentReport: isOpenInvoice(row.status) ? (map.get(row.id) ?? null) : null,
  }));
}
const REPORT_READ_FAILED = {
  error: '讀取帳單失敗',
  code: 'LIST_FAILED',
  message: '家長回報讀取失敗',
} as const;

/**
 * 單張帳單才有的欄位（#1625 快速聯絡家長）。**列表不帶** —— 一次幾百張，不該順便帶出幾百位家長的個資。
 * 家長只在帳單過了 `findScopedInvoice`（org＋分校範圍）之後才讀，授權跟著帳單走。
 */
const InvoiceDetailSchema = InvoiceSchema.extend({
  parentReport: ParentReportSchema,
  parents: z.array(
    z.object({
      id: DbUuidSchema,
      name: z.string(),
      relation: z.string().nullable(),
      phone: z.string().nullable(),
      /** 只留電話的家長，`ba_user.email` 是系統產的 placeholder —— 回 null（沒有留 email） */
      email: z.string().nullable(),
      isPrimary: z.boolean(),
    }),
  ),
  /** 帳單所屬分校的匯款資料（分校覆寫優先）；分校沒填就是機構預設 */
  paymentInfo: z.array(z.object({ campusName: z.string().nullable(), text: z.string() })),
}).openapi('InvoiceDetail');

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('InvoiceError');

const CampusIdQuerySchema = DbUuidSchema.optional().openapi({
  description: '只看這間分校的帳單（與受限範圍取交集；不帶＝範圍內全部）',
});

const app = new OpenAPIHono<AppEnv>();

// ponytail: 帳單列表／彙總撈到底（`lib/fetch-all-pages`）是 O(全部帳單) 每次呼叫；量大時升級成 DB 側 view／RPC

/** 'YYYY-MM' → 下個月 1 號 'YYYY-MM-01' */
function nextMonthStart(month: string): string {
  const [year, m] = month.split('-').map(Number) as [number, number];
  return m === 12 ? `${year + 1}-01-01` : `${year}-${String(m + 1).padStart(2, '0')}-01`;
}

/**
 * 以 id 取一張帳單，**org 與分校範圍都套**（#1381）。範圍外跟不存在一樣回 null → 路由回 404
 * （同 `findInOrg` 慣例：以 id 指名的單筆資源，不透露存在；計畫席 10-08 gate 裁定）。
 * 查詢失敗丟（500），不是 404。
 */
async function findScopedInvoice(
  c: Context<AppEnv>,
  id: string,
  columns: string,
): Promise<Record<string, unknown> | null> {
  const select: string = `campus_id, ${columns}`;
  const { data, error } = await c
    .get('supabase')
    .from('invoices')
    .select(select)
    .eq('id', id)
    .eq('org_id', c.get('orgId'))
    .maybeSingle();
  // 讀取失敗丟（500），不折成 null —— 否則畫面跟「帳單不存在」一模一樣（#1630）
  if (error) throw new Error(`findScopedInvoice failed: ${error.message}`);
  const row = (data as Record<string, unknown> | null) ?? null;
  return row && invoiceInScope(row, getCampusScope(c)) ? row : null;
}

/** body 指名的報名，班在範圍外的有沒有（#1381）—— 受限者指名別校的班跟不存在一樣 */
function outOfScope(campuses: ReadonlyArray<{ campusId: string }>, scope: CampusScope): boolean {
  return scope !== null && campuses.some((c) => !scope.includes(c.campusId));
}

const ListQuerySchema = z.object({
  studentId: DbUuidSchema.optional(),
  search: z.string().optional().openapi({
    description: '學生姓名、任一位家長姓名、或帳單編號（部分比對）—— 家長來繳錢時找帳單',
  }),
  overdue: z.string().optional().openapi({ description: 'true = 只看過期未繳清' }),
  outstanding: z
    .string()
    .optional()
    .openapi({ description: 'true = 只看未繳清（不看到期日）—— 催繳母體' }),
  dueWithin: z
    .string()
    .optional()
    .openapi({ description: '天數 N = 只看 N 天內到期且未繳清（今天與第 N 天都含）' }),
  status: z
    .enum(INVOICE_STATUSES)
    .optional()
    .openapi({ description: '推導出來的狀態，與 overdue 可並用' }),
  dueState: z.enum(DUE_STATES).optional().openapi({
    description:
      '未繳清的互斥章（#1314 P1）：overdue／dueSoon（7 天內，含今天）／notDue（之後或沒有到期日）。與 overdue／dueWithin 並用＝AND',
  }),
  issuedMonth: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional()
    .openapi({
      description: 'YYYY-MM = 只看這個月開立的（匯出用，#1314 P4；同彙總「本月」的定義）',
    }),
  reported: z
    .string()
    .optional()
    .openapi({ description: 'true = 只看有家長回報已轉帳、等確認的未繳清帳單（R5-7）' }),
  campusId: CampusIdQuerySchema,
  page: z.string().optional(),
  pageSize: z.string().optional(),
});

type ListQuery = z.infer<typeof ListQuerySchema>;

/**
 * 帳單列表的條件 → 查詢與記憶體篩選（#2651 N-9 抽出來：依學生分組的列表吃同一組條件，篩選不寫兩份）。
 * `build` 是 DB 查詢（不含分頁）；`derivedFilter` 為真時要撈到底再 `finish`（推導條件 DB 篩不了）。
 */
// 回傳型別交給推導：supabase 查詢鏈的型別寫明會撞 TS2589
async function planInvoiceList(c: Context<AppEnv>, params: ListQuery) {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const overdue = params.overdue === 'true';
  const outstanding = params.outstanding === 'true';
  // 天數只收非負整數 —— 收不到就當沒帶，不要靜靜篩成空的（NaN 進日期運算會產出
  // 一個看起來像日期的字串，而那批清單會空得毫無訊號）
  const dueWithinRaw = params.dueWithin === undefined ? NaN : Number(params.dueWithin);
  const dueWithinDays =
    Number.isInteger(dueWithinRaw) && dueWithinRaw >= 0 ? dueWithinRaw : undefined;

  // 三者是同一個母體（未繳清）的子集,差別只在日期那一半:
  //   outstanding  沒有日期條件                 —— 催繳母體
  //   overdue      due_date < 今天              —— 已逾期
  //   dueWithin    今天 <= due_date <= 今天+N   —— 快到期
  // **「未繳清」那一半三者共用**,所以下面只有一個 isOpenInvoice。
  // dueState（#1314 P1）是同一個母體的互斥分章，判準在 lib/invoice-overdue 的 dueStateOn
  const reported = params.reported === 'true';
  const unpaidOnly =
    overdue ||
    outstanding ||
    reported ||
    dueWithinDays !== undefined ||
    params.dueState !== undefined;
  // 帳單自己記分校（#3298）：受限範圍 ∩ 指名分校直接下在 DB。空範圍 `in.()` 是零筆（fail-closed）
  const campusScope = campusFilterIds(getCampusScope(c), params.campusId);
  // 全都是推導條件 —— 帶了任一個就不能讓 DB 分頁，否則被篩掉的那些會在頁與頁之間留洞
  const derivedFilter = unpaidOnly || Boolean(params.status);

  const select: string = INVOICE_SELECT;
  // 搜尋先解析成學生 id（姓名或家長姓名），再當條件下 —— 兩條分頁路徑都吃得到。
  // 沒命中 = 空集合（`in.()` 零筆），不是「不篩」
  const search = params.search?.trim().replace(/[,()*%"\\]/g, '');
  let searchStudentIds: string[] | null = null;
  if (params.search !== undefined) {
    if (!search) return { kind: 'empty' } as const;
    const [byName, byParent] = await Promise.all([
      supabase.from('students').select('id').eq('org_id', orgId).ilike('name', `%${search}%`),
      supabase
        .from('parent_student_relations')
        .select('student_id, parents!inner(name, org_id)')
        .eq('parents.org_id', orgId)
        .ilike('parents.name', `%${search}%`),
    ]);
    // 查不到 ≠ 沒這個人：回空清單的話行政會以為「沒有他的帳單」（reviewer 二讀 #1460）
    const searchError = byName.error ?? byParent.error;
    if (searchError) return { kind: 'search-failed', message: searchError.message } as const;
    searchStudentIds = [
      ...new Set([
        ...((byName.data ?? []) as Array<{ id: string }>).map((row) => row.id),
        ...((byParent.data ?? []) as Array<{ student_id: string }>).map((row) => row.student_id),
      ]),
    ];
  }

  // 家長回報待確認（R5-7）：先解析成帳單 id。沒有 = 空集合，讀不到 = 失敗（不是「沒有回報」）
  let reportedInvoiceIds: string[] | null = null;
  if (reported) {
    const { ids, error } = await pendingReportInvoiceIds(supabase, orgId);
    if (error) {
      return {
        kind: 'search-failed',
        message: (error as { message?: string }).message ?? '',
      } as const;
    }
    if (ids.length === 0) return { kind: 'empty' } as const;
    reportedInvoiceIds = ids;
  }

  const build = () => {
    let query = supabase
      .from('invoices')
      .select(select, derivedFilter ? undefined : { count: 'exact' })
      .eq('org_id', orgId);
    if (campusScope !== null) query = query.in('campus_id', campusScope);
    if (params.studentId) query = query.eq('student_id', params.studentId);
    if (reportedInvoiceIds) query = query.in('id', reportedInvoiceIds);
    // 學生（姓名／家長）或帳單編號（#1459）其一命中。空的 `in.()` 合法、只是那一半不命中
    if (searchStudentIds) {
      query = query.or(
        `student_id.in.(${searchStudentIds.join(',')}),invoice_no.ilike.%${search}%`,
      );
    }
    // `issued_at` 是 date 欄（台北日期），月份直接比字串區間
    if (params.issuedMonth) {
      query = query
        .gte('issued_at', `${params.issuedMonth}-01`)
        .lt('issued_at', nextMonthStart(params.issuedMonth));
    }
    // 台北時間，不是 UTC —— 這是過濾條件不是預設值，算錯一天會讓整份清單的成員
    // 錯位（在台北凌晨看繳費頁，一批帳單會被錯誤地列為逾期或錯誤地不列，
    // 行政可能因此去催繳一個還沒到期的家長）。見 lib/taipei-date.ts 檔頭。
    // 「過了到期日沒」這條判斷本身在 lib/invoice-overdue.ts —— 營收報表用的是同一支。
    if (overdue) query = whereOverdue(query, getCurrentTaipeiDateString());
    // **沒有到期日的帳單**（還沒發收費袋）:`outstanding` **含**、`overdue` 與
    // `dueWithin` **不含**。使用者 2026-09-07 裁定 —— 帳單存在 = 這筆錢記下來了,
    // 所以未繳清的統計要含它;但沒有到期日 = 還沒告訴家長什麼時候要繳,
    // **去催一個你從沒通知過期限的人是錯的**。
    // 機制上這不需要額外的分支:`outstanding` 沒有日期條件所以 NULL 那批通得過,
    // 另外兩個用的比較對 NULL 回 NULL,那些列撈不出來。
    if (dueWithinDays !== undefined) {
      const today = getCurrentTaipeiDateString();
      query = whereDueWithin(query, today, addDaysToDateString(today, dueWithinDays));
    }
    return query.order('issued_at', { ascending: false });
  };

  const finish = (fetched: Array<Record<string, unknown>>) => {
    let rows = fetched.map((row) => toInvoiceResponse(row));
    // 作廢單不在母體裡（#898）—— 它的 total − netPaid 是全額，放進來就是叫行政去催一張
    // 不存在的帳單。所以是 isOpenInvoice，不是 `!== 'paid'`
    if (unpaidOnly) rows = rows.filter((invoice) => isOpenInvoice(invoice.status));
    if (params.status) rows = rows.filter((invoice) => invoice.status === params.status);
    if (params.dueState) {
      // 在記憶體用同一支判準篩 —— 不另寫 SQL 版，免得同一條分界出現第三個實作
      const today = getCurrentTaipeiDateString();
      rows = rows.filter((invoice) => dueStateOn(invoice.dueDate, today) === params.dueState);
    }

    // 逾期依到期日升冪（＝逾期天數多→少）整份排好再切頁（#2447）：最該先追的在第 1 頁，
    // 不是只在頁內排（那樣最久的會落在最後一頁）。sort 是穩定的，同到期日沿用 DB 的開立日新到舊、再 id
    if (overdue || params.dueState === 'overdue') {
      rows.sort((a, b) => (a.dueDate ?? '').localeCompare(b.dueDate ?? ''));
    }

    return rows;
  };
  return { kind: 'ok', derivedFilter, build, finish } as const;
}

// ============================================================
// GET /api/invoices
//
// **分頁有兩條路徑，因為狀態是推導值。**
//
// `status`（未繳／部分繳／繳清）與 `overdue`（過了 due_date 且還沒繳清）都要先把
// items 與 payments 加總出來才知道，DB 濾不掉。帶了任一個就走「全撈 → 篩 → 自己切頁」；
// 那是行政要一張張處理的工作清單（數十筆的量級），不是無上限的歷史資料。
//
// 沒帶推導條件時走一般的 DB 分頁 —— 那條才是會長大的路徑，`total` 取 `count: 'exact'`。
//
// ⚠️ 兩條路徑的 `meta.total` 都必須是**篩後全體**的筆數。切頁之後才數是這裡踩過的坑：
// 除了最後一頁以外 total 永遠等於 pageSize，前端算出來的總頁數就永遠是 1 或 2。
// 推導那條的切頁固定在 `lib/derived-page.ts`，就是為了讓那個順序有地方被測。
// ============================================================
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Invoices'],
    summary: '帳單列表',
    request: {
      query: ListQuerySchema,
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(InvoiceListItemSchema),
              meta: z.object({ total: z.number(), page: z.number(), pageSize: z.number() }),
            }),
          },
        },
      },
      500: {
        description: '查詢失敗（含搜尋子查詢）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const params = c.req.valid('query');
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');

    const page = Math.max(1, Number(params.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Number(params.pageSize ?? 20)));
    const plan = await planInvoiceList(c, params);
    if (plan.kind === 'empty') return c.json({ data: [], meta: { total: 0, page, pageSize } }, 200);
    // 查不到 ≠ 沒這個人：回空清單的話行政會以為「沒有他的帳單」（reviewer 二讀 #1460）
    if (plan.kind === 'search-failed') {
      return c.json({ error: '搜尋帳單失敗', code: 'SEARCH_FAILED', message: plan.message }, 500);
    }
    const { build, derivedFilter } = plan;

    if (!derivedFilter) {
      const { data, error, count } = await build().range(
        (page - 1) * pageSize,
        page * pageSize - 1,
      );
      // 查不到 ≠ 沒有帳單：回空清單會讓繳費頁顯示「沒有帳單」（計畫席 10-10 裁，同 SEARCH_FAILED）
      if (error) {
        return c.json({ error: '讀取帳單失敗', code: 'LIST_FAILED', message: error.message }, 500);
      }
      // 這條路徑沒有分校條件、沒撈明細的分校 —— 跨校算不出來
      const mapped = (data ?? []).map((row) => ({
        ...toInvoiceResponse(row as unknown as Record<string, unknown>),
      }));
      const withContact = await withLastContact(supabase, orgId, mapped);
      if (!withContact) return c.json(CONTACT_READ_FAILED, 500);
      const withReports = await withParentReports(supabase, orgId, withContact);
      if (!withReports) return c.json(REPORT_READ_FAILED, 500);
      // DB 已經切好頁了 —— total 要拿 DB 的總數，不是這一頁的長度
      return c.json(
        { data: withReports, meta: { total: count ?? mapped.length, page, pageSize } },
        200,
      );
    }

    // 推導路徑撈到底（原本一次撈，破千會被 max_rows 靜默截斷）；id 是同日開立時的穩定排序
    const { rows: fetched, error } = await fetchAllPages((from, to) =>
      build().order('id').range(from, to),
    );
    if (error) {
      const message = (error as { message?: string }).message ?? String(error);
      return c.json({ error: '讀取帳單失敗', code: 'LIST_FAILED', message }, 500);
    }

    const rows = plan.finish(fetched);

    const paged = sliceDerivedPage(rows, page, pageSize);
    const withContact = await withLastContact(supabase, orgId, paged.rows);
    if (!withContact) return c.json(CONTACT_READ_FAILED, 500);
    const withReports = await withParentReports(supabase, orgId, withContact);
    if (!withReports) return c.json(REPORT_READ_FAILED, 500);

    return c.json({ data: withReports, meta: { total: paged.total, page, pageSize } }, 200);
  },
);

// ============================================================
// GET /api/invoices/by-student —— 依學生分組的帳單（#2651 N-9）
//
// 催繳與收款的單位是學生（家長），不是帳單：同一位學生 20 張逾期，列表上是一列，展開才看各張。
// 條件跟列表同一組（planInvoiceList）；一律撈到底再分組，**分頁單位是學生**（meta.total＝學生數）。
// 組內依到期日（沒有到期日的最後）、組間依最早到期日 —— 最該先追的在第 1 頁（#2447 同口徑）。
// 必須註冊在 `/{id}` 之前。
// ============================================================
const StudentGroupSchema = z
  .object({
    studentId: DbUuidSchema,
    studentName: z.string().nullable(),
    studentGrade: z.string().nullable(),
    count: z.number().int(),
    /** 組裡最早的到期日；全組都沒有到期日是 null */
    oldestDueDate: z.string().nullable(),
    /** 組裡未繳清各張的 total − 已收淨額 合計（每張不小於 0；作廢、繳清、多退算 0） */
    outstanding: z.number(),
    /** 這位學生最近一次聯絡家長（#2651 N-10）；組內各張也帶同一個值 */
    lastContactAt: z.string().nullable(),
    invoices: z.array(InvoiceListItemSchema),
  })
  .openapi('InvoiceStudentGroup');

/** 到期日升冪、沒有到期日的最後（null 比任何日期晚） */
const byDue = (a: string | null, b: string | null) =>
  (a === null ? 1 : 0) - (b === null ? 1 : 0) || (a ?? '').localeCompare(b ?? '');

app.openapi(
  createRoute({
    method: 'get',
    path: '/by-student',
    tags: ['Invoices'],
    summary: '依學生分組的帳單（分頁單位是學生）',
    request: { query: ListQuerySchema },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(StudentGroupSchema),
              meta: z.object({
                total: z.number(),
                invoiceCount: z.number(),
                /** 全部組（不是這一頁）的 outstanding 合計 —— 逾期章頭的金額，跟位數、張數同一支（#2735） */
                outstanding: z.number(),
                page: z.number(),
                pageSize: z.number(),
              }),
            }),
          },
        },
      },
      500: {
        description: '查詢失敗（含搜尋子查詢）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const params = c.req.valid('query');
    const page = Math.max(1, Number(params.page ?? 1));
    const pageSize = Math.min(200, Math.max(1, Number(params.pageSize ?? 20)));
    const empty = { data: [], meta: { total: 0, invoiceCount: 0, outstanding: 0, page, pageSize } };

    const plan = await planInvoiceList(c, params);
    if (plan.kind === 'empty') return c.json(empty, 200);
    if (plan.kind === 'search-failed') {
      return c.json({ error: '搜尋帳單失敗', code: 'SEARCH_FAILED', message: plan.message }, 500);
    }
    const { rows: fetched, error } = await fetchAllPages((from, to) =>
      plan.build().order('id').range(from, to),
    );
    if (error) {
      const message = (error as { message?: string }).message ?? String(error);
      return c.json({ error: '讀取帳單失敗', code: 'LIST_FAILED', message }, 500);
    }
    const rows = plan.finish(fetched);

    const groups = new Map<string, typeof rows>();
    for (const invoice of rows) {
      const list = groups.get(invoice.studentId) ?? [];
      list.push(invoice);
      groups.set(invoice.studentId, list);
    }
    const all = [...groups.values()]
      .map((invoices) => {
        invoices.sort((a, b) => byDue(a.dueDate, b.dueDate));
        const first = invoices[0]!;
        return {
          studentId: first.studentId,
          studentName: first.studentName,
          studentGrade: first.studentGrade,
          count: invoices.length,
          oldestDueDate: first.dueDate,
          // 作廢單不欠（#898）：不帶篩選時它會在組裡，total − netPaid 是全額。判準同 summary
          outstanding: invoices.reduce(
            (sum, i) => sum + (isOpenInvoice(i.status) ? Math.max(0, i.total - i.netPaid) : 0),
            0,
          ),
          invoices,
        };
      })
      .sort(
        (a, b) =>
          byDue(a.oldestDueDate, b.oldestDueDate) ||
          (a.studentName ?? '').localeCompare(b.studentName ?? ''),
      );
    const paged = sliceDerivedPage(all, page, pageSize);
    const withContact = await withLastContact(c.get('supabase'), c.get('orgId'), paged.rows);
    if (!withContact) return c.json(CONTACT_READ_FAILED, 500);
    const withReports = await withParentReports(
      c.get('supabase'),
      c.get('orgId'),
      withContact.flatMap((g) => g.invoices),
    );
    if (!withReports) return c.json(REPORT_READ_FAILED, 500);
    const reportOf = new Map(withReports.map((i) => [i.id, i.parentReport]));
    const data = withContact.map((g) => ({
      ...g,
      invoices: g.invoices.map((i) => ({
        ...i,
        lastContactAt: g.lastContactAt,
        parentReport: reportOf.get(i.id) ?? null,
      })),
    }));
    return c.json(
      {
        data,
        meta: {
          total: paged.total,
          invoiceCount: rows.length,
          outstanding: all.reduce((sum, g) => sum + g.outstanding, 0),
          page,
          pageSize,
        },
      },
      200,
    );
  },
);

const BucketSchema = z.object({ count: z.number().int(), outstanding: z.number() });
const CountSchema = z.object({ count: z.number().int() });
const InvoiceSummarySchema = z
  .object({
    byStatus: z.object({
      unpaid: BucketSchema,
      partial: BucketSchema,
      paid: CountSchema.extend({ received: z.number() }),
      overrefunded: CountSchema,
      void: CountSchema,
    }),
    overdue: BucketSchema,
    dueSoon: BucketSchema.extend({ days: z.number().int() }),
    notDue: BucketSchema,
    outstanding: z.number(),
    month: z.object({ month: z.string(), billed: z.number(), received: z.number() }),
  })
  .openapi('InvoiceSummary');

// ============================================================
// GET /api/invoices/student/{studentId} —— 學生檔案帳單章（#2962 第 6 列，計畫席 12-10）
//
// 清單與摘要**同一次回應**（kb/wiki/rules/single-source-numbers.md）：這位學生的帳單撈到底（不設 200 上限），
// `summary` 由同一份 `data` 加總（`summarizeInvoices`，判準同 /summary）—— 契約釘 summary＝data 聚合。
// 範圍同列表（planInvoiceList：受限者只看得到範圍內的）。必須註冊在 `/{id}` 之前。
// ============================================================
app.openapi(
  createRoute({
    method: 'get',
    path: '/student/{studentId}',
    tags: ['Invoices'],
    summary: '一位學生的全部帳單＋由同一份清單加總的摘要',
    request: { params: z.object({ studentId: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(InvoiceListItemSchema),
              summary: InvoiceSummarySchema,
            }),
          },
        },
      },
      500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { studentId } = c.req.valid('param');
    const today = getCurrentTaipeiDateString();
    const plan = await planInvoiceList(c, { studentId });
    if (plan.kind === 'empty')
      return c.json({ data: [], summary: summarizeInvoices([], today) }, 200);
    if (plan.kind === 'search-failed') {
      return c.json({ error: '讀取帳單失敗', code: 'LIST_FAILED', message: plan.message }, 500);
    }
    // 撈一半失敗就不回半套（不回 200＋少算的摘要）
    const { rows: fetched, error } = await fetchAllPages((from, to) =>
      plan.build().order('id').range(from, to),
    );
    if (error) {
      const message = (error as { message?: string }).message ?? String(error);
      return c.json({ error: '讀取帳單失敗', code: 'LIST_FAILED', message }, 500);
    }
    const rows = plan.finish(fetched);
    const summary = summarizeInvoices(
      rows.map((i) => ({
        issuedAt: i.issuedAt,
        dueDate: i.dueDate,
        voided: i.voidedAt !== null,
        items: i.items.map((item) => ({ amount: item.amount })),
        payments: i.payments.map((p) => ({ kind: p.kind, amount: p.amount })),
      })),
      today,
    );
    const withContact = await withLastContact(c.get('supabase'), c.get('orgId'), rows);
    if (!withContact) return c.json(CONTACT_READ_FAILED, 500);
    const withReports = await withParentReports(c.get('supabase'), c.get('orgId'), withContact);
    if (!withReports) return c.json(REPORT_READ_FAILED, 500);
    return c.json({ data: withReports, summary }, 200);
  },
);

// ============================================================
// GET /api/invoices/summary —— 帳本頁的彙總（#1314 P1／P2）
//
// 狀態是推導值，DB 數不出來，所以撈回來用 lib/invoice-summary 加總。**撈到底**（`fetchAllPages`）。
// 分校範圍跟列表同一支判準（#1381）。
// 必須註冊在 `/{id}` 之前，否則 `summary` 會被當成 id 驗 uuid 回 400。
// ============================================================

app.openapi(
  createRoute({
    method: 'get',
    path: '/summary',
    tags: ['Invoices'],
    summary: '帳單彙總（各狀態張數與待收、逾期、本月應收／已收）',
    request: {
      // 學生檔案帳單章（#1314 P3）：只算這位學生的帳單；範圍外的學生回全零（同列表帶 studentId）
      query: z.object({ studentId: DbUuidSchema.optional(), campusId: CampusIdQuerySchema }),
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: InvoiceSummarySchema,
          },
        },
      },
      500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');

    const { studentId, campusId } = c.req.valid('query');
    const campusScope = campusFilterIds(getCampusScope(c), campusId);
    const select =
      'id, issued_at, due_date, voided_at, invoice_items(amount), payment_records(kind, amount)';
    const { rows: fetched, error } = await fetchAllPages((from, to) => {
      let query = supabase.from('invoices').select(select).eq('org_id', orgId);
      if (campusScope !== null) query = query.in('campus_id', campusScope);
      if (studentId) query = query.eq('student_id', studentId);
      return query.order('id').range(from, to);
    });
    // 撈一半失敗就不回半套數字
    if (error) return c.json({ error: '查詢帳單彙總失敗', code: 'DB_ERROR' }, 500);
    const summary = summarizeInvoices(fetched.map(toSummaryInvoice), getCurrentTaipeiDateString());

    return c.json(summary, 200);
  },
);

// postgrest 的 numeric 回來是字串
function toSummaryInvoice(row: Record<string, unknown>) {
  return {
    issuedAt: row['issued_at'] as string,
    dueDate: (row['due_date'] as string | null) ?? null,
    voided: Boolean(row['voided_at']),
    items: ((row['invoice_items'] as Array<Record<string, unknown>> | null) ?? []).map((item) => ({
      amount: Number(item['amount'] ?? 0),
    })),
    payments: ((row['payment_records'] as Array<Record<string, unknown>> | null) ?? []).map(
      (p) => ({ kind: p['kind'] as 'payment' | 'refund', amount: Number(p['amount'] ?? 0) }),
    ),
  };
}

// ============================================================
// 待退清單（#3477 PR2）：沒作廢、已繳比應繳多的帳單；收費頁待辦列的數字＝這支回的筆數
// ============================================================
const OverpaidRowSchema = z.object({
  invoiceId: z.string(),
  invoiceNo: z.string().nullable(),
  studentId: z.string(),
  studentName: z.string(),
  classNames: z.array(z.string()),
  total: z.number(),
  netPaid: z.number(),
  overpaid: z.number(),
  /** 退班造成的（#3512） */
  fromWithdrawal: z.boolean(),
});

app.openapi(
  createRoute({
    method: 'get',
    path: '/overpaid-queue',
    tags: ['Invoices'],
    summary: '待退清單：已繳比應繳多、還沒退也沒決定不退的帳單',
    request: { query: z.object({ campusId: CampusIdQuerySchema }) },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: z.array(OverpaidRowSchema) }) } },
      },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀取失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const { campusId } = c.req.valid('query');
    const data = await overpaidQueue(pool, {
      orgId: c.get('orgId'),
      campusIds: campusFilterIds(getCampusScope(c), campusId),
    });
    return c.json({ data: data.map((r) => ({ ...r, classNames: [...r.classNames] })) }, 200);
  },
);

// 退費紀錄（#3560）：一列一筆已經退出去的錢；權限跟整支 /api/invoices 一樣是 manage_finance（index.ts mount），
// 範圍外的 campusId 由全域 campusRequestGuard 擋，這裡再跟登入者的範圍取交集
const RefundLogQuerySchema = z.object({
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .openapi({ description: '退費日所在的月份 YYYY-MM' }),
  campusId: CampusIdQuerySchema,
});

const RefundLogRowSchema = z.object({
  paymentId: z.string().nullable(),
  invoiceId: z.string(),
  date: z.string(),
  studentName: z.string(),
  classLabel: z.string(),
  amount: z.number(),
  method: z.string().nullable(),
  reason: z.string(),
  detail: z.array(z.string()),
  receiptNo: z.number().nullable(),
  handlerName: z.string(),
  status: z.enum(['normal', 'revoked_paid', 'revoked_unpaid']),
  canReprint: z.boolean(),
});

app.openapi(
  createRoute({
    method: 'get',
    path: '/refund-log',
    tags: ['Invoices'],
    summary: '退費紀錄：這個月已經退出去的錢（含兩種撤回；錢沒給就撤回的不算合計）',
    request: { query: RefundLogQuerySchema },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(RefundLogRowSchema),
              summary: z.object({ total: z.number(), count: z.number() }),
            }),
          },
        },
      },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀取失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const { month, campusId } = c.req.valid('query');
    const log = await refundLog(pool, {
      orgId: c.get('orgId'),
      month,
      campusIds: campusFilterIds(getCampusScope(c), campusId),
    });
    return c.json(
      {
        data: log.rows.map((r) => ({ ...r, detail: [...r.detail] })),
        summary: { total: log.total, count: log.count },
      },
      200,
    );
  },
);

app.openapi(
  createRoute({
    method: 'get',
    path: '/refund-log.csv',
    tags: ['Invoices'],
    summary: '退費紀錄匯出：欄位與筆數跟畫面一致；錢沒給就撤回的金額欄留空',
    request: { query: RefundLogQuerySchema },
    responses: {
      200: { description: 'CSV', content: { 'text/csv': { schema: z.string() } } },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀取失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const { month, campusId } = c.req.valid('query');
    const log = await refundLog(pool, {
      orgId: c.get('orgId'),
      month,
      campusIds: campusFilterIds(getCampusScope(c), campusId),
    });
    const csv = toCsv(
      [...REFUND_LOG_CSV_COLUMNS],
      [...log.rows.map(refundLogCsvRow), [TAIPEI_TIME_NOTE]],
    );
    return c.body(csv, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="refunds-${month}.csv"`,
    });
  },
);

const KEEP_OVERPAID_ERRORS = {
  'not-found': { status: 404, error: '帳單不存在' },
  voided: { status: 409, error: '這張已作廢' },
  stale: { status: 409, error: '帳單剛被改過，請重新看一次' },
  'not-overpaid': { status: 409, error: '這張已經沒有多繳的錢了' },
  'already-kept': { status: 409, error: '這筆已經決定不退了' },
} as const;

app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/keep-overpaid',
    tags: ['Invoices'],
    summary: '多繳的決定不退：記原因（家長看不到），從待退清單拿掉；多繳金額變了會再列出來',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              note: z.string().trim().min(1).max(500),
              expected: z.object({ total: z.number().int(), netPaid: z.number().int() }),
            }),
          },
        },
      },
    },
    responses: {
      201: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ actionId: z.string() }) } },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: { description: '不能記', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '寫入失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    if (!(await findScopedInvoice(c, id, 'id'))) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '記錄失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    let r: KeepOverpaidResult;
    try {
      r = await withTx(pool, (db) =>
        keepOverpaidInTx(db, {
          orgId,
          userId,
          invoiceId: id,
          note: body.note,
          expected: body.expected,
        }),
      );
    } catch (err) {
      console.error('[invoices] keep overpaid failed', err);
      return c.json({ error: '記錄失敗', code: 'SERVER_ERROR' }, 500);
    }
    if (r.status === 'error') {
      const e = KEEP_OVERPAID_ERRORS[r.error];
      return c.json({ error: e.error, code: r.error.toUpperCase().replace(/-/g, '_') }, e.status);
    }
    logAudit(
      c.get('supabase'),
      {
        orgId,
        userId,
        resourceType: 'payment_record',
        resourceId: id,
        action: 'update',
        details: { keep_overpaid: r.actionId, amount: r.overpaid, note: body.note },
      },
      waitUntilFrom(c),
    );
    return c.json({ actionId: r.actionId }, 201);
  },
);

// ============================================================
// GET /api/invoices/:id/meal-records —— 收費單附的整月訂餐表（擁有者 12-08）
// 帳單範圍同 GET /:id（看不到這張就 404、不查餐）；餐從這張的餐費明細反查 meal_records.invoice_item_id
// ============================================================
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/meal-records',
    tags: ['Invoices'],
    summary: '帳單的訂餐表（餐費明細開進去的那幾天）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功；沒有餐費明細回空陣列',
        content: {
          'application/json': { schema: z.object({ data: z.array(InvoiceMealRecordSchema) }) },
        },
      },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const invoice = await findScopedInvoice(c, id, 'id, invoice_items(id, type)');
    if (!invoice) return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    const itemIds = mealItemIdsOf(invoice);
    if (itemIds.length === 0) return c.json({ data: [] }, 200);
    const { data, error } = await c
      .get('supabase')
      .from('meal_records')
      .select(MEAL_RECORD_COLUMNS)
      .eq('org_id', c.get('orgId'))
      .in('invoice_item_id', itemIds);
    if (error) return c.json({ error: '讀取訂餐表失敗', code: 'SERVER_ERROR' }, 500);
    return c.json({ data: toMealRecords((data ?? []) as Record<string, unknown>[]) }, 200);
  },
);

// ============================================================
// GET /api/invoices/:id
// ============================================================
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}',
    tags: ['Invoices'],
    summary: '取得單一帳單（含明細與收款）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: InvoiceDetailSchema }) } },
      },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: {
        description: '讀取家長聯絡方式或匯款資料失敗',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');

    const data = await findScopedInvoice(c, id, INVOICE_SELECT);

    if (!data) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }

    // ⚠️ 以下兩段都在範圍判斷之後 —— 帳單看不到，就什麼家長都不讀（#1625 保留類）
    const [relations, campuses, org, reports] = await Promise.all([
      supabase
        .from('parent_student_relations')
        .select(PARENT_RELATION_COLUMNS)
        .eq('student_id', data['student_id'] as string),
      supabase
        .from('campuses')
        .select('name, payment_info')
        .eq('org_id', orgId)
        .eq('id', data['campus_id'] as string),
      supabase.from('organizations').select('payment_info').eq('id', orgId).maybeSingle(),
      pendingReportsByInvoice(supabase, orgId, [id]),
    ]);
    // 任一支讀不到就整張失敗（#1625 計畫席擋點）—— 吞掉的話回應是「沒有家長／沒有留電話」，
    // 跟真的沒有一模一樣，行政會以為聯絡不到而放棄
    const contacts = relations.error
      ? null
      : await attachParentContacts(
          supabase,
          orgId,
          (relations.data ?? []) as unknown as ParentRelationRow[],
        );
    const readError =
      relations.error ?? contacts?.error ?? campuses.error ?? org.error ?? reports.error;
    if (readError || !contacts) {
      return c.json({ error: '讀取家長聯絡方式失敗', code: 'SERVER_ERROR' }, 500);
    }
    // 預設網域跟 `generatePlaceholderEmail` 同一個，產生與判斷才對得上
    const placeholderDomain = c.env?.PLACEHOLDER_EMAIL_DOMAIN ?? 'phone.internal';
    const parents = contacts.parents
      .map((p) => ({
        id: p.id,
        name: p.name,
        relation: p.relation,
        phone: p.phone,
        email: isPlaceholderEmail(p.email, placeholderDomain) ? null : p.email,
        isPrimary: p.isPrimary,
      }))
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
    const invoice = toInvoiceResponse(data as unknown as Record<string, unknown>);
    const paymentInfo = paymentInfoEntries(
      ((campuses.data ?? []) as Array<{ name: string; payment_info: string | null }>).map((r) => ({
        name: r.name,
        paymentInfo: r.payment_info,
      })),
      (org.data as { payment_info?: string | null } | null)?.payment_info ?? null,
    );

    return c.json(
      {
        data: {
          ...invoice,
          parentReport: isOpenInvoice(invoice.status) ? (reports.map.get(id) ?? null) : null,
          parents,
          paymentInfo,
        },
      },
      200,
    );
  },
);

// ============================================================
// POST /api/invoices —— 手動開帳
//
// due_date 沒給就用 org 的 invoice_due_days 算（規則 7：對齊「發袋後兩三週沒回音才催」
// 的節奏）。每張都可以再改。
// ============================================================
/** 手開帳單與加明細共用。雜項只收正數（擁有者 12-08）；調整照舊可正可負 */
const WriteItemSchema = z
  .object({
    type: z.enum(WRITE_ITEM_TYPES),
    enrollmentId: DbUuidSchema.optional(),
    amount: z.number().int(),
    billingPeriodId: DbUuidSchema.optional(),
    periodMonth: z.string().date().optional(),
    note: z.string().optional(),
  })
  .refine((v) => v.type !== 'misc' || v.amount > 0, {
    message: '雜項金額要大於 0',
    path: ['amount'],
  })
  .openapi('WriteInvoiceItem');

const CreateInvoiceSchema = z
  .object({
    studentId: DbUuidSchema,
    /** 算哪間分校（#3298）。有班的明細就是那班的分校，可以不帶；都沒有班又判斷不出來才必填 */
    campusId: DbUuidSchema.optional(),
    issuedAt: z.string().date().optional(),
    dueDate: z.string().date().nullable().optional(),
    note: z.string().optional(),
    items: z.array(WriteItemSchema).optional(),
  })
  .openapi('CreateInvoice');

app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['Invoices'],
    summary: '開立帳單',
    request: { body: { content: { 'application/json': { schema: CreateInvoiceSchema } } } },
    responses: {
      201: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: InvoiceSchema }) } },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: {
        description: '學生或明細參照不存在',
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

    // 台北時間，不是 UTC —— 見 lib/taipei-date.ts 檔頭
    const today = getCurrentTaipeiDateString();
    const issuedAt = body.issuedAt ?? today;
    const dateError =
      futureDateError('issuedAt', issuedAt, today) ?? dueBeforeIssueError(body.dueDate, issuedAt);
    if (dateError) return c.json(dateError, 400);

    // body 指名的學生與明細參照都要屬於本 org，而且要在寫入**之前**驗 ——
    // 先開帳再發現明細不對的話，回滾那一步失敗就會留下空殼（c1，#966 B4）
    const items = body.items ?? [];
    const itemEnrollmentIds = items.flatMap((item) =>
      item.enrollmentId ? [item.enrollmentId] : [],
    );
    const scope = getCampusScope(c);
    const [student, foreignEnrollments, foreignPeriods, itemCampuses] = await Promise.all([
      findInOrg(supabase, 'students', orgId, body.studentId, 'id, enrollments(classes(campus_id))'),
      missingInOrg(supabase, 'enrollments', orgId, itemEnrollmentIds),
      missingInOrg(
        supabase,
        'billing_periods',
        orgId,
        items.flatMap((item) => (item.billingPeriodId ? [item.billingPeriodId] : [])),
      ),
      enrollmentCampuses(supabase, orgId, itemEnrollmentIds),
    ]);
    // 分校範圍外的學生跟不存在一樣（#1381）
    if (!student || !studentInScope(student['enrollments'], scope)) {
      return c.json({ error: '學生不存在', code: 'STUDENT_NOT_FOUND' }, 404);
    }
    if (
      foreignEnrollments.length > 0 ||
      foreignPeriods.length > 0 ||
      outOfScope(itemCampuses, scope)
    ) {
      return c.json({ error: '明細指名的報名或計費期不存在', code: 'REFERENCE_NOT_FOUND' }, 404);
    }
    const campus = await resolveInvoiceCampus(supabase, {
      orgId,
      scope,
      requested: body.campusId,
      itemCampuses,
      studentCampusIds: (
        (student['enrollments'] as Array<{ classes: { campus_id: string } | null }> | null) ?? []
      ).flatMap((e) => (e.classes ? [e.classes.campus_id] : [])),
    });
    if (!campus.ok) return c.json({ error: campus.error, code: campus.code }, campus.status);

    let dueDate = body.dueDate ?? null;
    if (dueDate === undefined || body.dueDate === undefined) {
      const { data: org } = await supabase
        .from('organizations')
        .select('invoice_due_days')
        .eq('id', orgId)
        .maybeSingle();
      const days = Number((org as { invoice_due_days?: number } | null)?.invoice_due_days ?? 14);
      const due = new Date(`${issuedAt}T00:00:00Z`);
      due.setUTCDate(due.getUTCDate() + days);
      dueDate = due.toISOString().slice(0, 10);
    }

    const { data: created, error } = await supabase
      .from('invoices')
      .insert({
        org_id: orgId,
        student_id: body.studentId,
        campus_id: campus.campusId,
        issued_at: issuedAt,
        due_date: dueDate,
        note: body.note ?? null,
        created_by: userId,
      })
      .select('id')
      .single();

    if (error || !created) {
      return c.json({ error: error?.message ?? '開帳失敗', code: 'DB_ERROR' }, 500);
    }

    const invoiceId = created['id'] as string;

    if (body.items && body.items.length > 0) {
      const { error: itemsError } = await supabase.from('invoice_items').insert(
        body.items.map((item) => ({
          invoice_id: invoiceId,
          type: item.type,
          enrollment_id: item.enrollmentId ?? null,
          amount: item.amount,
          billing_period_id: item.billingPeriodId ?? null,
          period_month: item.periodMonth ?? null,
          note: item.note ?? null,
        })),
      );

      if (itemsError) {
        // 明細寫不進去的話帳單留著只會是一張空殼，回滾掉比留著誤導好
        await inOrg(supabase.from('invoices').delete().eq('id', invoiceId), orgId);
        return c.json({ error: itemsError.message, code: 'CREATE_ITEMS_FAILED' }, 400);
      }
    }

    const { data } = await supabase
      .from('invoices')
      .select(INVOICE_SELECT)
      .eq('id', invoiceId)
      .single();

    logAudit(
      supabase,
      { orgId, userId, resourceType: 'invoice', resourceId: invoiceId, action: 'create' },
      waitUntilFrom(c),
    );

    return c.json({ data: toInvoiceResponse(data as unknown as Record<string, unknown>) }, 201);
  },
);

// ============================================================
// POST / DELETE /api/invoices/:id/items
// ============================================================
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/items',
    tags: ['Invoices'],
    summary: '新增帳單明細',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: WriteItemSchema,
          },
        },
      },
    },
    responses: {
      201: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: InvoiceSchema }) } },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '帳單不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: { description: '帳單已作廢', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    const invoice = await findScopedInvoice(c, id, 'id, voided_at');

    if (!invoice) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    if (invoice['voided_at']) return c.json(VOIDED, 409);
    // body 指名的報名與計費期要屬於本 org（#1409，同開單端點）—— 不受限的管理員不查範圍，
    // 少了這兩支就能把別 org 的 id 塞進本 org 的明細
    const enrollmentIds = body.enrollmentId ? [body.enrollmentId] : [];
    const [foreignEnrollments, foreignPeriods, itemCampuses] = await Promise.all([
      missingInOrg(supabase, 'enrollments', orgId, enrollmentIds),
      missingInOrg(
        supabase,
        'billing_periods',
        orgId,
        body.billingPeriodId ? [body.billingPeriodId] : [],
      ),
      enrollmentCampuses(supabase, orgId, enrollmentIds),
    ]);
    if (
      foreignEnrollments.length > 0 ||
      foreignPeriods.length > 0 ||
      outOfScope(itemCampuses, getCampusScope(c))
    ) {
      return c.json({ error: '明細指名的報名或計費期不存在', code: 'REFERENCE_NOT_FOUND' }, 404);
    }
    const crossCampus = itemCampusError(itemCampuses, invoice['campus_id'] as string);
    if (crossCampus) return c.json({ error: crossCampus.error, code: crossCampus.code }, 400);

    const { error } = await supabase.from('invoice_items').insert({
      invoice_id: id,
      type: body.type,
      enrollment_id: body.enrollmentId ?? null,
      amount: body.amount,
      billing_period_id: body.billingPeriodId ?? null,
      period_month: body.periodMonth ?? null,
      note: body.note ?? null,
    });

    if (error) {
      return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
    }

    const { data } = await supabase.from('invoices').select(INVOICE_SELECT).eq('id', id).single();

    logAudit(
      supabase,
      { orgId, userId, resourceType: 'invoice', resourceId: id, action: 'add_item' },
      waitUntilFrom(c),
    );

    return c.json({ data: toInvoiceResponse(data as unknown as Record<string, unknown>) }, 201);
  },
);

interface ItemWithEnrollment {
  readonly id: string;
  readonly enrollment_id: string | null;
  readonly enrollments: { readonly status: string } | null;
  readonly type?: string;
  readonly amount?: number | string;
  readonly waiver_role?: string | null;
  readonly refund_action_id?: string | null;
}

/**
 * 刪掉這筆學費後，那班在這張帳單剩的學費會不會小於 0（少收過的那班，#3434 二讀 4）。
 * 同 lib/session-waivers `classFeeLeft` 的這班部分：學費、堂數包，加這班的折扣與少收；不算教材、退教材
 */
function leavesNegativeClassFee(items: readonly ItemWithEnrollment[], itemId: string): boolean {
  const target = items.find((i) => i.id === itemId);
  if (!target?.enrollment_id || !['tuition', 'session_pack'].includes(target.type ?? ''))
    return false;
  const counted = items.filter(
    (i) =>
      i.id !== itemId &&
      i.enrollment_id === target.enrollment_id &&
      (['tuition', 'session_pack'].includes(i.type ?? '') ||
        (i.type === 'adjustment' && (i.waiver_role || !i.refund_action_id))),
  );
  return counted.reduce((n, i) => n + Number(i.amount ?? 0), 0) < 0;
}

/** 刪掉這筆之後，這張帳單上還有沒有同一筆待繳費報名的明細 */
function leavesPendingUnbilled(items: readonly ItemWithEnrollment[], itemId: string): boolean {
  const target = items.find((item) => item.id === itemId);
  if (target?.enrollments?.status !== 'pending_payment') return false;
  return !items.some((i) => i.id !== itemId && i.enrollment_id === target.enrollment_id);
}

app.openapi(
  createRoute({
    method: 'delete',
    path: '/{id}/items/{itemId}',
    tags: ['Invoices'],
    summary: '刪除帳單明細',
    request: { params: z.object({ id: DbUuidSchema, itemId: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: InvoiceSchema }) } },
      },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: {
        description: '帳單已作廢、試聽明細、待繳費報名的學費，或刪了會讓少收過的那班不夠減',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id, itemId } = c.req.valid('param');

    const invoice = await findScopedInvoice(
      c,
      id,
      'id, voided_at, invoice_items(id, enrollment_id, type, amount, waiver_role, refund_action_id, enrollments(status))',
    );

    if (!invoice) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    if (invoice['voided_at']) return c.json(VOIDED, 409);

    // 試聽明細跟著試聽走（④；billing-rules §9）：刪了帳單就跟試聽的堂對不上
    const { data: item } = await supabase
      .from('invoice_items')
      .select('type, waiver_role, refund_action_id')
      .eq('id', itemId)
      .eq('invoice_id', id)
      .maybeSingle();
    // 退費、不收、補收寫的明細跟著那筆紀錄走（#3434）：刪了「不收」紀錄就跟帳單對不上
    const written = item as {
      waiver_role?: string | null;
      refund_action_id?: string | null;
    } | null;
    if (written?.waiver_role || written?.refund_action_id) {
      return c.json(
        { error: '這筆是退費或不收寫的明細，要改請用撤回或補收', code: 'WAIVER_ITEM' },
        409,
      );
    }
    // 退過的教材原明細也不能刪：刪了只剩退費那筆負的（#3434 二讀第 9 點）
    const { data: refunded } = await supabase
      .from('refund_actions')
      .select('id')
      .eq('org_id', c.get('orgId'))
      .eq('invoice_item_id', itemId)
      .is('revoked_at', null);
    if ((refunded ?? []).length > 0) {
      return c.json({ error: '這一項退過費了，要改請先撤回那筆退費', code: 'REFUNDED_ITEM' }, 409);
    }
    if ((item as { type?: string } | null)?.type === 'trial') {
      return c.json(
        { error: '試聽明細跟著試聽走，要改請到申請頁改安排或取消', code: 'TRIAL_ITEM' },
        409,
      );
    }

    const target = invoice['invoice_items'] as ItemWithEnrollment[] | null;
    if (leavesNegativeClassFee(target ?? [], itemId)) {
      return c.json(
        {
          error:
            '刪掉這筆學費，這班在這張帳單會變負的（扣掉少收、折扣後不夠減）。要改請先撤回那筆少收或刪掉折扣',
          code: 'WAIVED_CLASS',
        },
        409,
      );
    }
    // 待繳費的報名只能靠收這張的錢轉正式：刪掉學費就沒有單可收了（#3296）
    if (leavesPendingUnbilled(target ?? [], itemId)) {
      return c.json(
        {
          error: '這筆是待繳費報名的學費，不能單獨刪掉。請作廢這張帳單，再選重開一張或他不報了',
          code: 'PENDING_ENROLLMENT',
        },
        409,
      );
    }

    await supabase.from('invoice_items').delete().eq('id', itemId).eq('invoice_id', id);

    const { data } = await supabase.from('invoices').select(INVOICE_SELECT).eq('id', id).single();

    logAudit(
      supabase,
      { orgId, userId, resourceType: 'invoice', resourceId: id, action: 'remove_item' },
      waitUntilFrom(c),
    );

    return c.json({ data: toInvoiceResponse(data as unknown as Record<string, unknown>) }, 200);
  },
);

const ChangedRowSchema = z.object({
  id: z.string(),
  studentId: z.string(),
  studentName: z.string(),
  className: z.string(),
});

/**
 * 收款／退費寫完之後、交易外的事（#1778；#2651 抽出來給一次收多張共用）：稽核、報名轉正式後回補請假出勤、
 * 申請完成通知。失敗只記 log，收款不回滾（pg-pool-writes rule 7）
 */
async function afterPaymentRecorded(
  c: Context<AppEnv>,
  invoiceId: string,
  kind: 'payment' | 'refund',
  r: {
    paymentId: string;
    activated: readonly ActivatedRow[];
    completed: readonly ChangedRow[];
    confirmedReport: ConfirmedReport | null;
  },
  amount: number,
): Promise<void> {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const wu = waitUntilFrom(c);
  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'payment_record',
      resourceId: invoiceId,
      action: kind === 'refund' ? 'refund' : 'payment',
    },
    wu,
  );
  await afterActivated(c, invoiceId, r, { via: 'payment', paymentId: r.paymentId });
  // R25 ②（#3352）：這筆收款結掉了家長回報 → 家長收到「已收到」。現場收款沒有回報，不發
  if (r.confirmedReport) {
    const job = notifyPaymentConfirmed(supabase, {
      orgId,
      reportId: r.confirmedReport.id,
      studentId: r.confirmedReport.studentId,
      studentName: r.confirmedReport.studentName,
      amount,
      outstanding: r.confirmedReport.outstanding,
    });
    if (wu) wu(job);
    else await job;
  }
}

// ============================================================
// POST /api/invoices/:id/payments —— 記一筆收款或退費
//
// 收款同一個交易裡把這張帳單上的 `pending_payment` 報名轉正式、繳清時完成申請（#1778，
// 交易本體在 `lib/record-payment.ts`）。退費在鎖住帳單之後才數淨額，兩筆退費同時進來不會一起超過。
//
// `receipt_no` **不由 API 指定**：DB 的 BEFORE INSERT trigger 在同一個交易裡取號
// （見 migration 檔頭）。API 讀 max+1 再寫的話兩筆同時進來就會撞號。
// ============================================================
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/payments',
    tags: ['Invoices'],
    summary: '記錄收款（退費走 POST /:id/refunds）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              // 退費改走 POST /:id/refunds（先問原因、少收多少由財務填，#3434）
              kind: z.literal('payment').optional(),
              // 金額恆正，正負由 kind 決定
              amount: z.number().int().positive(),
              method: z.enum(PAYMENT_METHODS),
              paidAt: z.string().date().optional(),
              proofPath: z.string().optional(),
              note: z.string().optional(),
              /**
               * 收款時帶入的家長回報（R5-7）：同一個交易把它標 confirmed、連到這筆收款。
               * 沒帶但這一筆收完就繳清，那張單上等確認的回報也一起結（#3216）。
               * 回報已被別人處理（不是 pending）不擋收款；只用在收款，退費帶了也不理
               */
              paymentReportId: DbUuidSchema.optional(),
              /** 繳費前刷卡那幾堂：畫面上看到的與勾的（#3490，見 `/payments/arrivals-preview`） */
              arrivals: ArrivalsInputSchema.optional(),
            }),
          },
        },
      },
    },
    responses: {
      201: {
        description:
          '成功；收款時一併帶出這筆轉為正式的報名、繳清而完成的申請（#1778，退費兩個都是空陣列）',
        content: {
          'application/json': {
            schema: z.object({
              data: InvoiceSchema,
              activatedEnrollments: z.array(
                ChangedRowSchema.extend({
                  classId: z.string(),
                  effectiveFrom: z.string(),
                  effectiveTo: z.string().nullable(),
                }),
              ),
              completedRequests: z.array(ChangedRowSchema),
            }),
          },
        },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '帳單不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '寫入失敗', content: { 'application/json': { schema: ErrorSchema } } },
      409: {
        description: '帳單已作廢；繳費前刷卡的清單變了（ARRIVALS_STALE）',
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
    const today = getCurrentTaipeiDateString();
    const dateError = futureDateError('paidAt', body.paidAt ?? today, today);
    if (dateError) return c.json(dateError, 400);

    // 分校範圍在這裡擋（範圍外 = 404）；作廢先擋一次省一趟交易，交易裡鎖住帳單再判一次（併發作廢）
    const invoice = await findScopedInvoice(c, id, 'id, voided_at');
    if (!invoice) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    if (invoice['voided_at']) return c.json(VOIDED, 409);
    // 收款與轉正式要全有或全無，不退回 supabase-js 逐句寫（pg-pool-writes rule 6）
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '記錄失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);

    const kind = 'payment' as const;
    let r: RecordPaymentOutcome;
    try {
      await ensureArrivalEvents(c, pool, [id], body.arrivals);
      r = await recordPayment(pool, {
        orgId,
        userId,
        invoiceId: id,
        kind,
        amount: body.amount,
        method: body.method,
        // 台北時間，不是 UTC —— 見 lib/taipei-date.ts 檔頭
        paidAt: body.paidAt ?? today,
        proofPath: body.proofPath ?? null,
        note: body.note ?? null,
        paymentReportId: body.paymentReportId ?? null,
        today,
        arrivals: body.arrivals,
      });
    } catch (err) {
      if (err instanceof ArrivalsStale) return c.json(ARRIVALS_STALE, 409);
      console.error('[invoices] record payment failed', err);
      return c.json({ error: '記錄失敗', code: 'SERVER_ERROR' }, 500);
    }

    switch (r.status) {
      case 'not-found':
        return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
      case 'voided':
        return c.json(VOIDED, 409);
      case 'refund-exceeds-paid':
        return c.json({ error: '記錄失敗', code: 'SERVER_ERROR' }, 500);
    }

    const { data } = await supabase.from('invoices').select(INVOICE_SELECT).eq('id', id).single();

    await afterPaymentRecorded(c, id, kind, r, body.amount);
    await auditTickedArrivals(c, r.ticked);

    return c.json(
      {
        data: toInvoiceResponse(data as unknown as Record<string, unknown>),
        activatedEnrollments: [...r.activated],
        completedRequests: [...r.completed],
      },
      201,
    );
  },
);

/** 勾的堂要有出勤事件才寫得進去；事件是有人看課表時才補建的，寫之前先補這幾張帳單上的班 */
async function ensureArrivalEvents(
  c: Context<AppEnv>,
  pool: Pool,
  invoiceIds: readonly string[],
  arrivals: ArrivalsInput | undefined,
): Promise<void> {
  const ids = [...(arrivals?.toConfirm ?? []), ...(arrivals?.present ?? [])];
  if (ids.length === 0) return;
  const { rows } = await pool.query<{ class_id: string; date: string }>(
    `select distinct s.class_id, s.session_date::text as date
       from public.sessions s
       join public.enrollments e on e.class_id = s.class_id and e.org_id = s.org_id
       join public.invoice_items ii on ii.enrollment_id = e.id
      where s.org_id = $1::uuid and s.id = any($2::uuid[]) and s.event_id is null
        and ii.invoice_id = any($3::uuid[])
      order by date`,
    [c.get('orgId'), ids, invoiceIds],
  );
  if (rows.length === 0) return;
  const { error } = await ensureAttendanceSessionEvents({
    supabase: c.get('supabase'),
    orgId: c.get('orgId'),
    campusScope: null,
    courseIdList: [],
    classIdList: [...new Set(rows.map((r) => r.class_id))],
    statusList: ['scheduled', 'completed'],
    dateFromValue: rows[0]!.date,
    dateToValue: rows[rows.length - 1]!.date,
  });
  if (error) throw new Error(error);
}

// POST /api/invoices/payments/arrivals-preview —— 收款、作廢重開之前：會轉正式的報名，繳費前有刷卡的是哪幾堂（#3490）
app.openapi(
  createRoute({
    method: 'post',
    path: '/payments/arrivals-preview',
    tags: ['Invoices'],
    summary: '收款前：會轉正式的報名繳費前有刷卡來上課的堂',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.discriminatedUnion('kind', [
              z.object({
                kind: z.literal('payment'),
                invoiceIds: z.array(DbUuidSchema).min(1).max(50),
                /** 一次收多張時錢可能沖不到後面幾張，那幾班不會轉正式 */
                amount: z.number().int().positive(),
                paidAt: z.string().date().optional(),
              }),
              z.object({
                kind: z.literal('reopen'),
                invoiceId: DbUuidSchema,
                amounts: z
                  .array(z.object({ itemId: DbUuidSchema, amount: z.number().int() }))
                  .max(100)
                  .optional(),
              }),
            ]),
          },
        },
      },
    },
    responses: {
      200: {
        description: '每筆報名四份；沒有要列的是空陣列',
        content: { 'application/json': { schema: z.object({ data: z.array(ArrivalsSchema) }) } },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '帳單不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const orgId = c.get('orgId');
    const body = c.req.valid('json');
    const today = getCurrentTaipeiDateString();
    const paidAt = body.kind === 'payment' ? (body.paidAt ?? today) : today;
    const dateError = futureDateError('paidAt', paidAt, today);
    if (dateError) return c.json(dateError, 400);
    const ids = body.kind === 'payment' ? [...new Set(body.invoiceIds)] : [body.invoiceId];
    const scoped = await Promise.all(ids.map((id) => findScopedInvoice(c, id, 'id')));
    if (scoped.some((row) => !row)) return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀取失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);

    // 哪幾張會讓報名轉正式：單張收款收多少都算；一次收多張只有沖到錢的；重開只有改成 0 元的
    let activating = ids;
    if (body.kind === 'payment' && ids.length > 1) {
      activating = allocateOldestFirst(await openInvoices(pool, orgId, ids), body.amount).map(
        (a) => a.invoiceId,
      );
    } else if (body.kind === 'reopen') {
      const amounts = new Map((body.amounts ?? []).map((a) => [a.itemId, a.amount]));
      const { rows } = await pool.query<{ id: string; amount: number }>(
        `select ii.id, ii.amount::int as amount from public.invoice_items ii
           join public.invoices i on i.id = ii.invoice_id
          where i.id = $1::uuid and i.org_id = $2::uuid`,
        [body.invoiceId, orgId],
      );
      const total = rows.reduce((sum, item) => sum + (amounts.get(item.id) ?? item.amount), 0);
      if (total !== 0) activating = [];
    }
    const pending = await pool.query<{ id: string }>(
      `select distinct e.id from public.enrollments e
         join public.invoice_items ii on ii.enrollment_id = e.id
        where e.org_id = $1::uuid and e.status = 'pending_payment' and ii.invoice_id = any($2::uuid[])`,
      [orgId, activating],
    );
    const data = await unpaidArrivals(pool, {
      orgId,
      enrollmentIds: pending.rows.map((r) => r.id),
      paidAt,
    });
    return c.json({ data }, 200);
  },
);

// ============================================================
// POST /api/invoices/payments/batch —— 同一位學生的幾張帳單一次收（#2651 N-9）
//
// 交易（鎖、鎖內數尚欠、依到期日沖、每張各一筆收款與收據號、全有或全無）在 lib/record-payments-batch。
// 這裡守分校範圍（任一張範圍外＝404，同單張收款）、把結果對成行政看得懂的話、逐張做交易外的事。
// 只收款，不退費：退費永遠是對一張帳單的事。
// ============================================================
app.openapi(
  createRoute({
    method: 'post',
    path: '/payments/batch',
    tags: ['Invoices'],
    summary: '同一位學生的幾張帳單一次收款',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              invoiceIds: z.array(DbUuidSchema).min(1).max(50),
              amount: z.number().int().positive(),
              method: z.enum(PAYMENT_METHODS),
              paidAt: z.string().date().optional(),
              note: z.string().optional(),
              arrivals: ArrivalsInputSchema.optional(),
            }),
          },
        },
      },
    },
    responses: {
      201: {
        description: '成功；依到期日先後沖到的各張帳單與分配',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(InvoiceSchema),
              allocations: z.array(
                z.object({ invoiceId: z.string(), amount: z.number(), paymentId: z.string() }),
              ),
            }),
          },
        },
      },
      400: {
        description: '驗證錯誤；不同學生（MIXED_STUDENTS）；超過尚欠合計（EXCEEDS_OUTSTANDING）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: { description: '帳單不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: {
        description: '有帳單已作廢；繳費前刷卡的清單變了（ARRIVALS_STALE）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '寫入失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const body = c.req.valid('json');
    const today = getCurrentTaipeiDateString();
    const dateError = futureDateError('paidAt', body.paidAt ?? today, today);
    if (dateError) return c.json(dateError, 400);
    const ids = [...new Set(body.invoiceIds)];

    const scoped = await Promise.all(ids.map((id) => findScopedInvoice(c, id, 'id')));
    if (scoped.some((row) => !row)) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '記錄失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);

    let r: Awaited<ReturnType<typeof recordPaymentsBatch>>;
    try {
      await ensureArrivalEvents(c, pool, ids, body.arrivals);
      r = await recordPaymentsBatch(pool, {
        orgId,
        userId: c.get('userId'),
        invoiceIds: ids,
        amount: body.amount,
        method: body.method,
        // 台北時間，不是 UTC —— 見 lib/taipei-date.ts 檔頭
        paidAt: body.paidAt ?? today,
        note: body.note ?? null,
        today,
        arrivals: body.arrivals,
      });
    } catch (err) {
      if (err instanceof ArrivalsStale) return c.json(ARRIVALS_STALE, 409);
      console.error('[invoices] batch payment failed', err);
      return c.json({ error: '記錄失敗', code: 'SERVER_ERROR' }, 500);
    }

    switch (r.status) {
      case 'not-found':
        return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
      case 'voided':
        return c.json(VOIDED, 409);
      case 'mixed-students':
        return c.json({ error: '一次只能收同一位學生的帳單', code: 'MIXED_STUDENTS' }, 400);
      case 'exceeds-outstanding': {
        const max = r.outstanding.toLocaleString('en-US');
        return c.json(
          {
            error: `收的錢比這幾張還欠的多：這幾張一共還欠 ${max} 元，最多收 ${max} 元`,
            code: 'EXCEEDS_OUTSTANDING',
          },
          400,
        );
      }
    }

    for (const a of r.allocations)
      await afterPaymentRecorded(c, a.invoiceId, 'payment', a, a.amount);
    await auditTickedArrivals(c, r.ticked);

    const { data } = await supabase.from('invoices').select(INVOICE_SELECT).in('id', ids);
    return c.json(
      {
        data: (data ?? []).map((row) =>
          toInvoiceResponse(row as unknown as Record<string, unknown>),
        ),
        allocations: r.allocations.map(({ invoiceId, amount, paymentId }) => ({
          invoiceId,
          amount,
          paymentId,
        })),
      },
      201,
    );
  },
);

// ============================================================
// POST /api/invoices/:id/void —— 作廢（#898）
//
// **作廢，不刪除；淨額歸零才能作廢；不可撤銷**（使用者 2026-09-30 裁定）。
// 堂數包連著的帳單也擋（裁決 D：作廢帳單但堂數還在 = 沒收錢的堂數）。
//
// 淨額與「已作廢」在 DB trigger 另有一層（`20260930072356_invoice_void.sql`）——
// 這裡先檢查是為了回看得懂的錯誤；**競態由 trigger 擋**，所以 update 的錯誤也要接。
//
// 作廢 = 這張帳單的收費項回到未開帳（裁決 B）：
// - 學費：`billing-runs.ts` 的冪等查詢排除作廢單，不用在這裡做事
// - 餐費：冪等靠蓋章，所以要在這裡把章解掉
//
// ⚠️ 作廢與解章是兩次呼叫（supabase-js 一次呼叫一個交易，跟 billing-runs 三步式同形）。
// 死在中間 = 作廢了但餐費還蓋著 → **少收，不會重複收**，而且再按一次作廢會補做解章
// （ALREADY_VOIDED 那條路也跑一次，where 只挑這張帳單的 item，冪等）。
// ============================================================

/** 前置檢查失敗時給行政看的話 —— 要說清楚下一步該做什麼 */
function voidBlockMessage(code: VoidBlockReason, netPaid: number): string {
  if (code === 'ALREADY_VOIDED') return '這張帳單已經作廢過了';
  if (code === 'HAS_SESSION_PACK') {
    return '這張帳單的明細連到堂數包 —— 先處理堂數包才能作廢';
  }
  const amount = Math.abs(netPaid).toLocaleString('en-US');
  return netPaid > 0
    ? `已收淨額 ${amount} 元 —— 請先記一筆退款把淨額歸零才能作廢`
    : `退款比收款多 ${amount} 元 —— 淨額要歸零才能作廢`;
}

app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/void',
    tags: ['Invoices'],
    summary: '作廢帳單（不可撤銷）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              reason: z.string().trim().min(1).max(500),
              /** 有待繳費的報名會沒有帳單時必填（#3296）：照原內容重開一張（可改金額），或他不報了 */
              pending: z
                .discriminatedUnion('kind', [
                  z.object({
                    kind: z.literal('reopen'),
                    amounts: z
                      .array(z.object({ itemId: DbUuidSchema, amount: z.number().int() }))
                      .max(100)
                      .optional(),
                    /** 沒給＝沿用原本的繳費期限（逾期就還是逾期）；改的話不能早於今天 */
                    dueDate: z.string().date().optional(),
                    /** 重開成 0 元會轉正式：繳費前刷卡那幾堂（#3490） */
                    arrivals: ArrivalsInputSchema.optional(),
                  }),
                  z.object({
                    kind: z.literal('remove'),
                    /** 今天的餐要不要取消；今天有訂餐時必填（#3494） */
                    todayMeal: z.enum(['cancel', 'keep']).optional(),
                  }),
                ])
                .optional(),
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
            schema: z.object({ data: InvoiceSchema, reopened: InvoiceSchema.nullable() }),
          },
        },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      403: {
        description: '沒有學生管理權限',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: { description: '帳單不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: {
        description: '已作廢／淨額不為 0／連到堂數包／待繳費的報名還沒選怎麼辦',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '檢查失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const { reason, pending } = c.req.valid('json');

    const row = await findScopedInvoice(c, id, INVOICE_SELECT);
    if (!row) return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    const before = toInvoiceResponse(row);
    // 「他不報了」動的是報名：這頁只看 manage_finance，移除報名本身要 manage_students
    if (
      pending?.kind === 'remove' &&
      !hasPermission(c.get('permissions') ?? [], 'manage_students')
    ) {
      return c.json(
        { error: '移除報名需要「學生管理」權限，請改選重開一張', code: 'STUDENTS_REQUIRED' },
        403,
      );
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '作廢失敗，請稍後再試', code: 'DB_POOL_UNAVAILABLE' }, 500);

    let r: VoidOutcome;
    try {
      await ensureArrivalEvents(
        c,
        pool,
        [id],
        pending?.kind === 'reopen' ? pending.arrivals : undefined,
      );
      r = await voidInvoice(pool, {
        orgId,
        userId,
        invoiceId: id,
        reason,
        today: getCurrentTaipeiDateString(),
        choice:
          pending?.kind === 'reopen'
            ? {
                kind: 'reopen',
                amounts: Object.fromEntries(
                  (pending.amounts ?? []).map((a) => [a.itemId, a.amount]),
                ),
                dueDate: pending.dueDate,
                arrivals: pending.arrivals,
              }
            : pending
              ? {
                  kind: 'remove',
                  cancelTodayMeal: pending.todayMeal && pending.todayMeal === 'cancel',
                }
              : null,
      });
    } catch (err) {
      console.error('[invoices] void failed', err);
      return c.json({ error: '作廢失敗，請稍後再試', code: 'SERVER_ERROR' }, 500);
    }

    switch (r.status) {
      case 'not-found':
        return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
      case 'bad-amounts':
        return c.json({ error: '重開的金額不對，合計不能小於 0', code: 'BAD_AMOUNTS' }, 400);
      case 'arrivals-stale':
        return c.json(ARRIVALS_STALE, 409);
      case 'bad-due-date':
        return c.json({ error: '繳費期限不能改成今天以前', code: 'BAD_DUE_DATE' }, 400);
      case 'blocked':
        return c.json({ error: voidBlockMessage(r.reason, r.net), code: r.reason }, 409);
      case 'choice-required':
        return c.json(
          {
            error: '這張帳單有還在待繳費的報名，請先選要重開一張還是他不報了',
            code: 'CHOICE_REQUIRED',
          },
          409,
        );
      case 'choice-stale':
        return c.json(
          { error: '這筆報名剛剛有變動，請關掉視窗重新整理再試', code: 'CHOICE_STALE' },
          409,
        );
      case 'removal-blocked':
        return c.json({ error: REMOVAL_REFUSAL_MESSAGE[r.reason], code: 'REMOVAL_BLOCKED' }, 409);
    }

    const ids = [id, ...(r.reopened ? [r.reopened.id] : [])];
    const { data } = await supabase.from('invoices').select(INVOICE_SELECT).in('id', ids);
    const byId = new Map(
      ((data ?? []) as unknown as Record<string, unknown>[]).map((d) => [
        d['id'] as string,
        toInvoiceResponse(d),
      ]),
    );
    const after = byId.get(id);
    const reopened = r.reopened ? byId.get(r.reopened.id) : null;
    if (!after || reopened === undefined) {
      return c.json({ error: '帳單已處理，但重新讀取失敗，請重新整理', code: 'READ_FAILED' }, 500);
    }

    const wu = waitUntilFrom(c);
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'invoice',
        resourceId: id,
        action: after.voidedAt ? 'invoice.void' : 'remove_item',
        details: {
          reason,
          total: before.total,
          mealRecordsReleased: r.mealRecordsReleased,
          ...(reopened
            ? {
                reopenedAs: reopened.invoiceNo,
                reopenedTotal: reopened.total,
                amounts: r.reopened?.changes,
              }
            : {}),
        },
      },
      wu,
    );
    for (const { enrollment, result } of r.removed) {
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'enrollment',
          resourceId: enrollment.id,
          resourceName: `${enrollment.studentName}（${enrollment.className}）`,
          action: 'delete',
          details: {
            via: 'invoice.void',
            reason,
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
        wu,
      );
    }
    if (r.reopened) await afterActivated(c, r.reopened.id, r.reopened, { via: 'zero_invoice' });
    await auditTickedArrivals(c, r.ticked);

    return c.json({ data: after, reopened }, 200);
  },
);

// GET /api/invoices/:id/void-preview —— 作廢視窗要不要問「重開一張／他不報了」（#3296）
app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/void-preview',
    tags: ['Invoices'],
    summary: '作廢前：哪些待繳費的報名會沒有帳單、選「他不報了」會怎樣',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({
                /** 空的＝不用選 */
                pending: z.array(
                  z.object({ id: z.string(), className: z.string(), studentName: z.string() }),
                ),
                /** 不能選「他不報了」的原因 */
                removalBlocked: z.string().nullable(),
                /** 上過課或收過錢的那一筆：改開退班視窗（#3488） */
                withdrawFirst: z
                  .object({
                    id: z.string(),
                    className: z.string(),
                    studentName: z.string(),
                    reason: z.enum(['attended', 'paid']),
                  })
                  .nullable(),
                /** 「他不報了」之後這張單還留著的金額；null＝整張作廢 */
                remaining: z.number().nullable(),
                /** 同上，今天的餐也選取消的話 */
                remainingIfTodayCancelled: z.number().nullable(),
                lastClassWithCard: z.boolean(),
                /** 作廢不重開會一起取消的少收 */
                waived: z.number(),
                suspendedDeducted: z.array(z.object({ itemId: z.string(), count: z.number() })),
                /** 選「他不報了」之後那天就沒有課的餐（#3494）：之後的一起取消，今天的要選 */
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
      },
      404: { description: '帳單不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    if (!(await findScopedInvoice(c, id, 'id'))) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀取失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const { removalBlocked, ...preview } = await previewVoid(
      pool,
      c.get('orgId'),
      id,
      getCurrentTaipeiDateString(),
    );
    return c.json(
      {
        data: {
          ...preview,
          pending: [...preview.pending],
          meals: preview.meals.map((m) => ({ ...m, campusNames: [...m.campusNames] })),
          removalBlocked: removalBlocked && REMOVAL_BLOCK_MESSAGE[removalBlocked],
        },
      },
      200,
    );
  },
);

// 催繳紀錄（`payment_reminders` 的三支端點、列表的 lastRemindedAt）在 #1625 拿掉：使用者裁定
// 「只記錄有沒有用某種軟體催過」沒有意義，改成帳單詳情直接聯絡家長。表與既有資料保留（加法優先）。

// ============================================================
// POST /api/invoices/:id/reports/:reportId/dismiss —— 家長回報「沒收到」（R5-7）
//
// 櫃檯對不到那筆轉帳：pending → dismissed。家長端那張帳單改寫「櫃檯沒有對到」，可以再報一次。
// 帳單分校範圍外＝404（同收款）；回報不是 pending（已確認、已標沒收到）＝409。
// ============================================================
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/reports/{reportId}/dismiss',
    tags: ['Invoices'],
    summary: '家長回報已轉帳：標成沒收到',
    request: { params: z.object({ id: DbUuidSchema, reportId: DbUuidSchema }) },
    responses: {
      204: { description: '已標成沒收到' },
      404: {
        description: '帳單或回報不存在',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '回報已經處理過（REPORT_RESOLVED）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '寫入失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id, reportId } = c.req.valid('param');

    const invoice = await findScopedInvoice(c, id, 'id');
    if (!invoice) return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);

    const { data, error } = await supabase
      .from('payment_reports')
      .update({
        status: 'dismissed',
        resolved_by: c.get('userId'),
        resolved_at: new Date().toISOString(),
      })
      .eq('id', reportId)
      .eq('invoice_id', id)
      .eq('org_id', orgId)
      .eq('status', 'pending')
      .select('id, student_id, amount, created_at, students(name)');
    if (error) return c.json({ error: '寫入失敗', code: 'SERVER_ERROR' }, 500);
    const dismissed = (data ?? [])[0] as Record<string, unknown> | undefined;
    if (dismissed) {
      // R25 ③（#3352）：標完才通知家長再回報；失敗只記 log
      const job = notifyPaymentDismissed(supabase, {
        orgId,
        reportId: dismissed['id'] as string,
        studentId: dismissed['student_id'] as string,
        studentName: (dismissed['students'] as { name: string } | null)?.name ?? '',
        amount: dismissed['amount'] === null ? null : Number(dismissed['amount']),
        reportedAt: dismissed['created_at'] as string,
      });
      const wu = waitUntilFrom(c);
      if (wu) wu(job);
      else await job;
      return c.body(null, 204);
    }

    // 0 列：分清楚是沒有這筆，還是已經處理過
    const exists = await supabase
      .from('payment_reports')
      .select('id')
      .eq('id', reportId)
      .eq('invoice_id', id)
      .eq('org_id', orgId)
      .maybeSingle();
    if (exists.error) return c.json({ error: '寫入失敗', code: 'SERVER_ERROR' }, 500);
    if (!exists.data) return c.json({ error: '回報不存在', code: 'NOT_FOUND' }, 404);
    return c.json({ error: '這筆回報已經處理過了', code: 'REPORT_RESOLVED' }, 409);
  },
);

// ============================================================
// 退費先問原因（#3434 R22，擁有者 12-26 定案）：試算、送出、撤回、補收、視窗要的選項
//
// 少收多少由財務填，系統只做減法；送出時鎖住帳單、比對應收已繳後重算（lib/refunds.ts）。「不來了」不走這裡，前端開退班視窗。
// 整支 /api/invoices 已要 manage_finance；分校範圍照 findScopedInvoice（範圍外＝404）。
// ============================================================

const REFUND_REASONS = [
  'overpaid',
  'withdrawn',
  'class_ended',
  'sessions',
  'item',
  'mistake',
] as const;

const RefundRequestSchema = z.object({
  reason: z.enum(REFUND_REASONS),
  enrollmentId: DbUuidSchema.optional(),
  sessionIds: z.array(DbUuidSchema).max(200).optional(),
  sessionNotes: z.record(z.string(), z.string().max(200)).optional(),
  packCount: z.number().int().positive().optional(),
  itemId: DbUuidSchema.optional(),
  /** 少收多少（已繳清＝退多少）；勾堂、堂數制、教材都要填（擁有者 12-27：財務自己填） */
  amount: z.number().int().optional(),
});

const REFUND_ERROR: Record<RefundError, { status: 400 | 404 | 409; error: string }> = {
  'not-found': { status: 404, error: '帳單不存在' },
  voided: { status: 409, error: VOIDED.error },
  'pick-enrollment': { status: 400, error: '這張帳單有好幾班，請先選退哪一班' },
  'not-overpaid': { status: 409, error: '這張帳單沒有多繳' },
  'overpaid-only': { status: 409, error: '這張帳單有多繳，請先退多繳的部分' },
  'still-enrolled': { status: 409, error: '還在班上，請選退費的原因' },
  'nothing-paid': { status: 409, error: '這張帳單還沒收過錢' },
  'nothing-picked': { status: 400, error: '請選要退的項目' },
  'amount-required': { status: 400, error: '請填金額，要大於 0 的整數' },
  'amount-exceeds': { status: 409, error: '超過上限（這班在這張帳單剩下的學費，或那一項的錢）' },
  'pack-count-required': { status: 400, error: '堂數制要填退幾堂' },
  'session-not-pickable': { status: 409, error: '這堂已經記過不收，不能再勾' },
  'session-class-cancel': {
    status: 409,
    error: '停課或班結束取消的堂不能勾（停課的到停課名單改）',
  },
  'meal-over-item': {
    status: 409,
    error: '這筆餐費的金額改過，照每餐單價退會比明細還多，不能這樣退',
  },
  'pack-exceeds': { status: 409, error: '超過這張帳單剩下的堂數' },
  'item-not-refundable': { status: 409, error: '這一項不能退（退過了，或餐費只能退還沒吃的）' },
  stale: { status: 409, error: '帳單剛剛變了（有人收款或改過），請看過新的金額再送出' },
  'note-required': { status: 400, error: '請寫退費原因——之後才查得回來為什麼退這個數' },
  'amount-too-small': {
    status: 400,
    error: '金額要不少於勾的堂數（堂數制：退的堂數），每堂至少記 1 元',
  },
  'no-tuition': { status: 409, error: '這張帳單沒有這班的學費' },
};

const refundErrorResponse = (c: Context<AppEnv>, e: RefundError) =>
  c.json(
    { error: REFUND_ERROR[e].error, code: e.toUpperCase().replace(/-/g, '_') },
    REFUND_ERROR[e].status,
  );

const RefundProofSchema = z.object({
  receiptNo: z.number(),
  lines: z.array(z.string()),
  handlerName: z.string(),
  amount: z.number(),
  method: z.string(),
  paidAt: z.string(),
  revokedAt: z.string().nullable(),
  invoiceNo: z.string().nullable(),
  invoiceVoided: z.boolean(),
  reissuedAs: z.string().nullable(),
  studentName: z.string(),
  orgName: z.string(),
  campus: z.object({
    name: z.string(),
    address: z.string().nullable(),
    phone: z.string().nullable(),
  }),
});

const RefundPlanSchema = z.object({
  reason: z.enum(REFUND_REASONS),
  enrollmentId: z.string().nullable(),
  total: z.number(),
  netPaid: z.number(),
  lowerBy: z.number(),
  refund: z.number(),
  lines: z.array(z.object({ label: z.string(), amount: z.number() })),
});

const toPlanResponse = (p: RefundPlan) => ({
  reason: p.reason,
  enrollmentId: p.enrollmentId,
  total: p.total,
  netPaid: p.netPaid,
  lowerBy: p.lowerBy,
  refund: p.refund,
  lines: [...p.lines],
});

app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/refund-options',
    tags: ['Invoices'],
    summary: '退費視窗要的選項：班、多繳、可勾的堂、可退的項目、退費紀錄與能不能撤回',
    request: {
      params: z.object({ id: DbUuidSchema }),
      query: z.object({ enrollmentId: DbUuidSchema.optional() }),
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': { schema: z.object({ data: z.record(z.string(), z.unknown()) }) },
        },
      },
      404: { description: '帳單不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');
    const { enrollmentId } = c.req.valid('query');
    if (!(await findScopedInvoice(c, id, 'id'))) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀取失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const data = await refundOptions(pool, {
      orgId,
      invoiceId: id,
      enrollmentId: enrollmentId ?? null,
      today: getCurrentTaipeiDateString(),
      now: new Date(),
    });
    if (!data) return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    return c.json({ data: data as unknown as Record<string, unknown> }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/refunds/preview',
    tags: ['Invoices'],
    summary: '退費試算（不寫入）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: RefundRequestSchema } } },
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: RefundPlanSchema }) } },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '帳單不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: {
        description: '這個原因不能退',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    if (!(await findScopedInvoice(c, id, 'id'))) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀取失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const plan = await planRefund(pool, {
      orgId: c.get('orgId'),
      invoiceId: id,
      request: body,
      today: getCurrentTaipeiDateString(),
      now: new Date(),
    });
    if (typeof plan === 'string') return refundErrorResponse(c, plan);
    return c.json({ data: toPlanResponse(plan) }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/refunds',
    tags: ['Invoices'],
    summary: '退費（先問原因、少收多少由財務填）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: RefundRequestSchema.extend({
              method: z.enum(PAYMENT_METHODS),
              paidAt: z.string().date().optional(),
              note: z.string().max(500).optional(),
              /** 畫面上看到的應收、已繳：送出時不同就回 409（視窗開著時有人收款或改帳） */
              expected: z.object({
                total: z.number().int(),
                netPaid: z.number().int(),
              }),
            }),
          },
        },
      },
    },
    responses: {
      201: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: InvoiceSchema,
              refund: RefundPlanSchema,
              actionId: z.string(),
              /** 退到錢才有：退費證明的收款紀錄與號碼（#3505）；只減帳單的是 null */
              paymentId: z.string().nullable(),
              receiptNo: z.number().nullable(),
              /** 少收到付清讓報名轉正式：繳費前有刷卡、要行政自己補「有來」的堂（#3490）；null＝讀不到 */
              arrivalsToMark: z.array(ArrivalsSchema).nullable(),
            }),
          },
        },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '帳單不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: {
        description: '這個原因不能退',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '寫入失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const today = getCurrentTaipeiDateString();
    const dateError = futureDateError('paidAt', body.paidAt ?? today, today);
    if (dateError) return c.json(dateError, 400);
    if (!(await findScopedInvoice(c, id, 'id'))) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '記錄失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    let r: CommitRefundResult;
    try {
      r = await withTx(pool, (db) =>
        commitRefundInTx(db, {
          orgId,
          userId,
          invoiceId: id,
          request: body,
          method: body.method,
          paidAt: body.paidAt ?? today,
          note: body.note ?? null,
          today,
          now: new Date(),
          expected: body.expected,
        }),
      );
    } catch (err) {
      console.error('[invoices] refund failed', err);
      return c.json({ error: '記錄失敗', code: 'SERVER_ERROR' }, 500);
    }
    if (r.status === 'error') return refundErrorResponse(c, r.error);
    // 少收到付清時報名轉正式：回補請假出勤、申請完成通知（同收款）
    if (r.activated.length > 0 || r.completed.length > 0) {
      await afterActivated(c, id, r, { via: 'refund', actionId: r.actionId });
    }
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'payment_record',
        resourceId: id,
        action: 'refund',
        details: {
          action_id: r.actionId,
          reason: r.plan.reason,
          refund: r.plan.refund,
          lower_by: r.plan.lowerBy,
        },
      },
      waitUntilFrom(c),
    );
    const { data } = await supabase.from('invoices').select(INVOICE_SELECT).eq('id', id).single();
    const invoice = toInvoiceResponse(data as unknown as Record<string, unknown>);
    const receiptNo =
      invoice.payments.find((p: { id: string }) => p.id === r.paymentId)?.receiptNo ?? null;
    // #3519（擁有者 12-27 改 R25）：退到錢才通知家長；只有少收不發
    if (r.paymentId) {
      const wu = waitUntilFrom(c);
      const job = notifyRefundRecorded(supabase, {
        orgId,
        actionId: r.actionId,
        studentId: invoice.studentId,
        studentName: invoice.studentName ?? '',
        unpaid: r.plan.reason === 'mistake' && invoice.total > invoice.netPaid,
      });
      if (wu) wu(job);
      else await job;
    }
    return c.json(
      {
        data: invoice,
        refund: toPlanResponse(r.plan),
        actionId: r.actionId,
        paymentId: r.paymentId,
        receiptNo,
        arrivalsToMark: await arrivalsToMark(c, r.activated),
      },
      201,
    );
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/refunds/{actionId}/revoke',
    tags: ['Invoices'],
    summary: '撤回一次退費（最近一筆、之後沒收過款也沒退班）',
    request: {
      params: z.object({ id: DbUuidSchema, actionId: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.object({
              moneyReturned: z.boolean(),
              note: z.string().trim().min(1).max(500),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: InvoiceSchema }) } },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: { description: '不能撤回', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '寫入失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id, actionId } = c.req.valid('param');
    const body = c.req.valid('json');
    if (!(await findScopedInvoice(c, id, 'id'))) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '記錄失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    let r: Awaited<ReturnType<typeof revokeRefundInTx>>;
    try {
      r = await withTx(pool, (db) =>
        revokeRefundInTx(db, {
          orgId,
          userId,
          invoiceId: id,
          actionId,
          moneyReturned: body.moneyReturned,
          note: body.note,
          today: getCurrentTaipeiDateString(),
        }),
      );
    } catch (err) {
      console.error('[invoices] revoke refund failed', err);
      return c.json({ error: '記錄失敗', code: 'SERVER_ERROR' }, 500);
    }
    if (r.status === 'blocked') {
      if (r.block === 'not-found')
        return c.json({ error: '退費紀錄不存在', code: 'NOT_FOUND' }, 404);
      return c.json(
        { error: REVOKE_BLOCK_MESSAGE[r.block], code: r.block.toUpperCase().replace(/-/g, '_') },
        409,
      );
    }
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'payment_record',
        resourceId: id,
        action: 'update',
        details: { revoke_refund: actionId, money_returned: body.moneyReturned, note: body.note },
      },
      waitUntilFrom(c),
    );
    const { data } = await supabase.from('invoices').select(INVOICE_SELECT).eq('id', id).single();
    const invoice = toInvoiceResponse(data as unknown as Record<string, unknown>);
    // #3519：欠得更多，而且（這筆退過錢，或撤回前沒欠）才通知
    if (r.notice) {
      const wu = waitUntilFrom(c);
      const job = notifyBillOwedAgain(supabase, {
        orgId,
        dedupeId: actionId,
        studentId: invoice.studentId,
        studentName: invoice.studentName ?? '',
        refundedOn: r.notice === 'refund' ? r.refundedOn : null,
      });
      if (wu) wu(job);
      else await job;
    }
    return c.json({ data: invoice }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/refund-proofs/{paymentId}',
    tags: ['Invoices'],
    summary: '退費證明要印的內容（正本與補印都讀退費當下存的快照；作廢的舊單也查得到，#3505）',
    request: { params: z.object({ id: DbUuidSchema, paymentId: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: RefundProofSchema }) } },
      },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { id, paymentId } = c.req.valid('param');
    if (!(await findScopedInvoice(c, id, 'id'))) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '讀取失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const proof = await refundProof(pool, { orgId: c.get('orgId'), paymentId, invoiceId: id });
    // 撤回選「還沒給」那筆收款已刪：查不到＝不能再印
    if (!proof) return c.json({ error: '沒有這張退費證明', code: 'NOT_FOUND' }, 404);
    return c.json({ data: { ...proof, lines: [...proof.lines] } }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/recharges',
    tags: ['Invoices'],
    summary:
      '補收指定堂（那堂改成照收，帳單加回免掉的金額）；帶 actionId＝退班時減了帳單、列不出堂的那筆整筆補收（#3477）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: {
          'application/json': {
            schema: z.union([
              z.object({
                enrollmentId: DbUuidSchema,
                sessionIds: z.array(DbUuidSchema).min(1).max(200),
                note: z.string().trim().min(1).max(500),
              }),
              z.object({
                actionId: DbUuidSchema,
                note: z.string().trim().min(1).max(500),
              }),
            ]),
          },
        },
      },
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': { schema: z.object({ data: InvoiceSchema, amount: z.number() }) },
        },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: { description: '不能補收', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '寫入失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    if (!(await findScopedInvoice(c, id, 'id'))) {
      return c.json({ error: '帳單不存在', code: 'NOT_FOUND' }, 404);
    }
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '記錄失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    let r: Awaited<ReturnType<typeof rechargeSessionsInTx | typeof rechargeActionInTx>>;
    try {
      r = await withTx(pool, (db) =>
        'actionId' in body
          ? rechargeActionInTx(db, { orgId, userId, invoiceId: id, ...body })
          : rechargeSessionsInTx(db, { orgId, userId, invoiceId: id, ...body }),
      );
    } catch (err) {
      console.error('[invoices] recharge failed', err);
      return c.json({ error: '記錄失敗', code: 'SERVER_ERROR' }, 500);
    }
    if (r.status === 'blocked') {
      if (r.block === 'not-found')
        return c.json(
          {
            error: 'actionId' in body ? '找不到這筆退班時減帳單的紀錄' : '找不到這幾堂的不收紀錄',
            code: 'NOT_FOUND',
          },
          404,
        );
      return c.json(
        { error: RECHARGE_BLOCK_MESSAGE[r.block], code: r.block.toUpperCase().replace(/-/g, '_') },
        409,
      );
    }
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'invoice',
        resourceId: id,
        action: 'update',
        details: {
          recharge: 'actionId' in body ? { actionId: body.actionId } : body.sessionIds,
          amount: r.amount,
          note: body.note,
        },
      },
      waitUntilFrom(c),
    );
    const { data } = await supabase.from('invoices').select(INVOICE_SELECT).eq('id', id).single();
    const invoice = toInvoiceResponse(data as unknown as Record<string, unknown>);
    // #3519：補收前沒欠、補收後變欠才通知（「帳單有更正」）
    if (r.notifyItemId) {
      const wu = waitUntilFrom(c);
      const job = notifyBillOwedAgain(supabase, {
        orgId,
        dedupeId: r.notifyItemId,
        studentId: invoice.studentId,
        studentName: invoice.studentName ?? '',
        refundedOn: null,
      });
      if (wu) wu(job);
      else await job;
    }
    return c.json({ data: invoice, amount: r.amount }, 200);
  },
);

export default app;
