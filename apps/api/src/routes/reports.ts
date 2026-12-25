import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../index';
import { aggregateRevenue, type RevenueInvoice, type RevenuePayment } from '../lib/revenue-report';
import { TAIPEI_TIME_NOTE, toCsv, type CsvValue } from '../lib/csv';
import { type CampusScope, getCampusScope } from '../lib/campus-scope';
import { invoiceInScope, invoiceInSelectedCampus } from '../lib/invoice-campus-scope';
import { fetchAllPages } from '../lib/fetch-all-pages';
import { DbUuidSchema } from '../lib/validation';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';

/**
 * 營收報表的聚合端點。
 *
 * **這支存在的理由是 `specs/admin/finance/reports.md` 的 🔴 實作陷阱**：列表 API 的
 * `pageSize` 上限是 100，抓一頁明細自己加總會在量大的月份**悄悄少算，而且錯得沒有
 * 任何徵兆**。所以報表的每個數字都從這裡出來，前端不做任何加總。
 *
 * 權限是 **`view_reports` 不是 `manage_finance`**（spec 有專節）：
 * `manage_finance` 是改價目表／開帳單／收款（**寫**），`view_reports` 是看營收（**唯讀**）。
 * 老闆可能只給主任看報表而不給動錢。
 *
 * ## 分校／課程怎麼歸屬
 *
 * 錢的歸屬要繞一圈：`payment_records → invoices → invoice_items → enrollments →
 * classes → campus/course`。而**一張帳單可以跨班**（同一個學生修兩科），也可以完全
 * 沒有班（純餐費帳單）。
 *
 * - **篩選**（`campusId` / `courseId`）＝「這張帳單有沒有沾到」，任一明細命中就算
 * - **分組**＝一張帳單只進一個組。跨兩個分校的進 `（跨分校）`，沒有班的進 `（未分類）`
 * - **沒有班的帳單（雜項、餐費）的分校看學生報名的班**，篩選與分組都是（#3218）。判準跟帳單頁同一支
 *   （`lib/invoice-campus-scope.ts`）—— 這裡曾經另寫一份、漏了這一條，兩頁同一個月差了雜項的錢
 *
 * 刻意**不做比例拆分** —— 那會產生沒有人能跟收據對得起來的數字。也刻意**不重複計入
 * 多個組** —— 那會讓小計加起來大於總計。用一個看得見的「跨分校」組，代價是多一列，
 * 換來小計永遠加得回總計，而且模糊的地方是**明著標出來的**而不是藏起來的。
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CROSS_CAMPUS = '（跨分校）';
const CROSS_COURSE = '（跨課程）';
const UNCLASSIFIED = '（未分類）';
/** 營收明細 CSV 的欄名。**唯一一份**：CSV 表頭用它，也由 `/revenue` 的 `csvColumns` 帶給前端確認浮層 */
const REVENUE_CSV_COLUMNS = ['日期', '分校', '課程', '金額', '類型', '備註'] as const;

const FiguresSchema = z.object({
  received: z.number(),
  refunded: z.number(),
  billed: z.number(),
  outstanding: z.number(),
  overdueOutstanding: z.number(),
  /** 免收（0 元）帳單張數，不進營收 */
  waivedCount: z.number(),
});

const ErrorSchema = z.object({ error: z.string(), code: z.string() });
/** 讀到一半失敗就不回半套數字（#3226）—— 少算的報表看起來完全正常 */
const READ_FAILED = '讀取營收資料失敗，請稍後再試';

const app = new OpenAPIHono<AppEnv>();

/** 一張帳單的明細沾到哪些班 —— 巢狀 select 回來的形狀在這裡攤平 */
interface ClassContext {
  campusId: string | null;
  campusName: string | null;
  courseId: string | null;
  courseName: string | null;
}

function classContexts(invoiceRow: Record<string, unknown>): ClassContext[] {
  const items = (invoiceRow['invoice_items'] as Record<string, unknown>[] | null) ?? [];

  return items
    .map((item) => {
      const enrollment = item['enrollments'] as Record<string, unknown> | null;
      const cls = enrollment?.['classes'] as Record<string, unknown> | null;
      if (!cls) return null;
      return {
        campusId: (cls['campus_id'] as string | null) ?? null,
        campusName: (cls['campuses'] as { name?: string } | null)?.name ?? null,
        courseId: (cls['course_id'] as string | null) ?? null,
        courseName: (cls['courses'] as { name?: string } | null)?.name ?? null,
      };
    })
    .filter((ctx): ctx is ClassContext => ctx !== null);
}

/** 一張帳單進哪一組。跨組的進「（跨分校）」而不是重複計入或比例拆分 */
function groupKeyOf(
  contexts: ClassContext[],
  groupBy: 'campus' | 'course' | 'month',
  monthSource: string,
): string {
  if (groupBy === 'month') return monthSource.slice(0, 7);

  const names = Array.from(
    new Set(
      contexts
        .map((ctx) => (groupBy === 'campus' ? ctx.campusName : ctx.courseName))
        .filter((name): name is string => Boolean(name)),
    ),
  );

  if (names.length === 0) return UNCLASSIFIED;
  if (names.length === 1) return names[0] as string;
  return groupBy === 'campus' ? CROSS_CAMPUS : CROSS_COURSE;
}

/** 沒有班的帳單歸到學生報名的分校（同 `invoiceInSelectedCampus`）；課程推不出來，留空 */
function studentContexts(invoiceRow: Record<string, unknown>): ClassContext[] {
  const student = invoiceRow['scope_student'] as Record<string, unknown> | null | undefined;
  const enrollments = (student?.['enrollments'] as Record<string, unknown>[] | null) ?? [];
  return enrollments.map((enrollment) => {
    const cls = enrollment['classes'] as Record<string, unknown> | null;
    return {
      campusId: (cls?.['campus_id'] as string | null) ?? null,
      campusName: (cls?.['campuses'] as { name?: string } | null)?.name ?? null,
      courseId: null,
      courseName: null,
    };
  });
}

/** 這張帳單歸屬哪些分校／課程：有班看明細的班，沒有班看學生 */
function invoiceContexts(invoiceRow: Record<string, unknown>): ClassContext[] {
  const contexts = classContexts(invoiceRow);
  return contexts.length > 0 ? contexts : studentContexts(invoiceRow);
}

/** 授權範圍與選校走帳單頁那同一支判準（#2493 R8、#3218）；課程是「沾到就算」 */
function matchesFilter(
  invoice: Record<string, unknown>,
  campusId: string | undefined,
  courseId: string | undefined,
  campusScope: CampusScope,
): boolean {
  const row = { ...invoice, scope_items: invoice['invoice_items'] };
  return (
    invoiceInScope(row, campusScope) &&
    invoiceInSelectedCampus(row, campusId) &&
    (!courseId || classContexts(invoice).some((ctx) => ctx.courseId === courseId))
  );
}

const INVOICE_SELECT =
  'id, issued_at, due_date, voided_at, scope_student:students(enrollments(classes(campus_id, campuses(name)))),' +
  ' invoice_items(amount, enrollments(classes(campus_id, course_id, campuses(name), courses(name)))),' +
  ' payment_records(kind, amount)';

// ============================================================
// GET /api/reports/revenue
// ============================================================
app.openapi(
  createRoute({
    method: 'get',
    path: '/revenue',
    tags: ['Reports'],
    summary: '營收摘要（實收／退款／應收未收）',
    request: {
      query: z.object({
        dateFrom: z.string().regex(DATE),
        dateTo: z.string().regex(DATE),
        campusId: DbUuidSchema.optional(),
        courseId: DbUuidSchema.optional(),
        groupBy: z.enum(['campus', 'course', 'month']).optional(),
      }),
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              summary: FiguresSchema,
              groups: z.array(FiguresSchema.extend({ key: z.string() })),
              // 匯出明細 CSV 的欄名：前端確認浮層照這份列欄位，不另存一份
              csvColumns: z.array(z.string()),
            }),
          },
        },
      },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const params = c.req.valid('query');
    const campusScope = getCampusScope(c);
    const groupBy = params.groupBy ?? 'campus';
    // 台北時間，不是 UTC —— 見 lib/taipei-date.ts 檔頭。這個值餵給
    // aggregateRevenue() 算逾期分類，跟 invoices.ts:140 是同一份判斷邏輯的
    // 第二個獨立實作（尚未收斂，記在 backlog 技術債）——這裡先只修時區。
    const today = getCurrentTaipeiDateString();

    // 撈到底：一次撈會被 max_rows（1000）靜默截斷（#3226）
    const [paymentPages, invoicePages] = await Promise.all([
      // 實收／退款：**收款日**落在區間內，帳單開在什麼時候不影響
      fetchAllPages((from, to) =>
        supabase
          .from('payment_records')
          .select(`kind, amount, paid_at, invoices!inner(${INVOICE_SELECT})`)
          .eq('org_id', orgId)
          .gte('paid_at', params.dateFrom)
          .lte('paid_at', params.dateTo)
          .order('id')
          .range(from, to),
      ),
      // 應收未收：**開帳日**落在區間內的帳單，已收算它至今收到的全部
      // （三月開的帳單四月才繳，現在就不算欠了）
      fetchAllPages((from, to) =>
        supabase
          .from('invoices')
          .select(INVOICE_SELECT)
          .eq('org_id', orgId)
          .gte('issued_at', params.dateFrom)
          .lte('issued_at', params.dateTo)
          .order('id')
          .range(from, to),
      ),
    ]);
    const readError = paymentPages.error ?? invoicePages.error;
    if (readError) {
      console.error('[reports] 營收讀取失敗：', readError);
      return c.json({ error: READ_FAILED, code: 'DB_ERROR' }, 500);
    }

    const payments: RevenuePayment[] = [];
    for (const row of paymentPages.rows) {
      // `invoices!inner`：一定有
      const invoice = row['invoices'] as Record<string, unknown>;
      if (!matchesFilter(invoice, params.campusId, params.courseId, campusScope)) continue;
      const contexts = invoiceContexts(invoice);

      payments.push({
        kind: (row['kind'] as 'payment' | 'refund') ?? 'payment',
        amount: Number(row['amount']),
        groupKey: groupKeyOf(contexts, groupBy, row['paid_at'] as string),
      });
    }

    const invoices: RevenueInvoice[] = [];
    for (const row of invoicePages.rows) {
      // 作廢單的應收已經不存在（#898）。**只跳過應收這一腿** —— 上面收款那一腿照算：
      // 作廢要求淨額歸零，所以它的收款與退款是真的現金流，兩欄互相抵銷。
      // 在記憶體篩而不是下在查詢上，跟分校過濾同一個理由：替身不模擬過濾，這樣測得到。
      if (row['voided_at']) continue;
      if (!matchesFilter(row, params.campusId, params.courseId, campusScope)) continue;
      const contexts = invoiceContexts(row);

      const items = (row['invoice_items'] as Record<string, unknown>[] | null) ?? [];
      const records = (row['payment_records'] as Record<string, unknown>[] | null) ?? [];

      const billed = items.reduce((sum, item) => sum + Number(item['amount']), 0);
      invoices.push({
        billed,
        // 判準同 deriveInvoiceStatus 的 0 元單：有明細、應繳 0
        waived: items.length > 0 && billed === 0,
        // 至今收到的**淨額**：退款要扣回去，否則退完款的帳單看起來還是繳清的
        paid: records.reduce(
          (sum, record) =>
            sum +
            (record['kind'] === 'refund' ? -Number(record['amount']) : Number(record['amount'])),
          0,
        ),
        dueDate: (row['due_date'] as string | null) ?? null,
        groupKey: groupKeyOf(contexts, groupBy, row['issued_at'] as string),
      });
    }

    return c.json(
      { ...aggregateRevenue({ payments, invoices, today }), csvColumns: [...REVENUE_CSV_COLUMNS] },
      200,
    );
  },
);

// ============================================================
// GET /api/reports/revenue.csv —— 明細匯出
//
// 欄位照 spec：日期、分校、課程、金額、類型（實收／退款）。
//
// **一列一筆收款，不是聚合** —— 聚合看 `/revenue`。兩支共用同一組歸屬邏輯
// （`classContexts` / `groupKeyOf`），所以把 CSV 依分校加總會跟報表上的分校小計對得起來。
// 不共用的話就會出現「報表說 12 萬、匯出加起來 11.8 萬」那種沒有人查得出來的差異。
//
// **沒有分頁，但有上限。** 匯出本來就是要整份；不過無上限地撈一段十年的區間會把
// Worker 撐爆。超過上限**明確回錯誤請人縮小範圍**，不靜靜截斷 —— 截斷的檔案看起來
// 完全正常，只是少了幾千筆。
// ============================================================

/** 一次匯出的筆數上限。超過就請人縮小日期範圍，不截斷 */
const CSV_ROW_LIMIT = 20000;

app.openapi(
  createRoute({
    method: 'get',
    path: '/revenue.csv',
    tags: ['Reports'],
    summary: '營收明細 CSV 匯出',
    request: {
      query: z.object({
        dateFrom: z.string().regex(DATE),
        dateTo: z.string().regex(DATE),
        campusId: DbUuidSchema.optional(),
        courseId: DbUuidSchema.optional(),
      }),
    },
    responses: {
      200: { description: 'CSV', content: { 'text/csv': { schema: z.string() } } },
      413: {
        description: '筆數超過上限',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '讀取失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const params = c.req.valid('query');
    const campusScope = getCampusScope(c);

    // 撈到底（#3226）。以前被 max_rows 截在 1000，下面那條 20000 的上限永遠碰不到
    const { rows: paymentRows, error } = await fetchAllPages((from, to) =>
      supabase
        .from('payment_records')
        .select(`kind, amount, paid_at, note, invoices!inner(${INVOICE_SELECT})`)
        .eq('org_id', orgId)
        .gte('paid_at', params.dateFrom)
        .lte('paid_at', params.dateTo)
        .order('paid_at', { ascending: true })
        .order('id')
        .range(from, to),
    );
    if (error) {
      console.error('[reports] 營收明細讀取失敗：', error);
      return c.json({ error: READ_FAILED, code: 'DB_ERROR' }, 500);
    }

    const rows: CsvValue[][] = [];
    for (const row of paymentRows) {
      // `invoices!inner`：一定有
      const invoice = row['invoices'] as Record<string, unknown>;
      if (!matchesFilter(invoice, params.campusId, params.courseId, campusScope)) continue;
      const contexts = invoiceContexts(invoice);

      rows.push([
        row['paid_at'] as string,
        groupKeyOf(contexts, 'campus', row['paid_at'] as string),
        groupKeyOf(contexts, 'course', row['paid_at'] as string),
        Number(row['amount']),
        row['kind'] === 'refund' ? '退款' : '實收',
        (row['note'] as string | null) ?? null,
      ]);
    }

    if (rows.length > CSV_ROW_LIMIT) {
      return c.json(
        { error: `筆數超過 ${CSV_ROW_LIMIT} 筆，請縮小日期範圍`, code: 'TOO_MANY_ROWS' },
        413,
      );
    }

    const csv = toCsv([...REVENUE_CSV_COLUMNS], [...rows, [TAIPEI_TIME_NOTE]]);

    return c.body(csv, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="revenue-${params.dateFrom}-${params.dateTo}.csv"`,
    });
  },
);

export default app;
