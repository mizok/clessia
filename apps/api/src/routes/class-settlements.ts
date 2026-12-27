import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';

import type { AppEnv } from '../index';
import { getCampusScope } from '../lib/campus-scope';
import { classSettleList } from '../lib/class-settle';
import { getAuth } from '../lib/get-auth';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { DbUuidSchema } from '../lib/validation';

/**
 * 班結束後要處理（R49，#3404）：名單讀取。權限在 mount（`manage_finance`）。
 * 班與帳單不同校時兩校的財務都看得到，`otherCampus`＝有一邊不在他的範圍。決定、改決定在後續那張。
 */
const app = new OpenAPIHono<AppEnv>();

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('ClassSettlementsError');

const RowSchema = z
  .object({
    enrollmentId: z.string(),
    studentId: z.string(),
    studentName: z.string(),
    classId: z.string(),
    className: z.string(),
    courseId: z.string(),
    campusId: z.string(),
    /** 他上到哪天 */
    endDate: z.string(),
    /** false＝只差繳費，或只有餐要退 */
    needsDecision: z.boolean(),
    pending: z.boolean(),
    suspended: z.boolean(),
    packLeft: z.number().nullable(),
    invoices: z.array(
      z.object({
        id: z.string(),
        invoiceNo: z.string().nullable(),
        campusId: z.string(),
        months: z.array(z.string()),
        periodNames: z.array(z.string()),
        total: z.number(),
        netPaid: z.number(),
        /** 這班在這張剩下的學費＝最多能少收多少 */
        feeLeft: z.number(),
        /** 之前已經少收過多少 */
        waived: z.number(),
        /** 收了錢沒上到的日期 */
        missed: z.array(z.string()),
        /** 停權期間沒來的日期 */
        suspended: z.array(z.string()),
        /** 之後的課沒排過，數不出幾堂 */
        uncounted: z.boolean(),
      }),
    ),
    /** 上過課、還沒開帳的月或期 */
    unbilled: z.array(
      z.object({
        periodMonth: z.string().nullable(),
        billingPeriodId: z.string().nullable(),
        periodName: z.string().nullable(),
      }),
    ),
    /** 已開帳、之後還訂著的餐：到帳單按「退餐費」 */
    meals: z.array(
      z.object({
        date: z.string(),
        amount: z.number(),
        invoiceId: z.string(),
        campusNames: z.array(z.string()),
      }),
    ),
    otherCampus: z.boolean(),
  })
  .openapi('ClassSettlement');

app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['ClassSettlements'],
    summary: '班結束後要處理的人（一筆報名一列）',
    request: { query: z.object({ classId: DbUuidSchema.optional() }) },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ data: z.array(RowSchema) }) } },
      },
      500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '查詢失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const rows = await classSettleList(pool, {
      orgId: c.get('orgId'),
      campusIds: getCampusScope(c),
      classId: c.req.valid('query').classId ?? null,
      today: getCurrentTaipeiDateString(),
    });
    // 讀出來的是 readonly，回應型別要可變的
    return c.json({ data: rows as z.infer<typeof RowSchema>[] }, 200);
  },
);

export default app;
