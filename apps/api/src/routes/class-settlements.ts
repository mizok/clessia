import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';

import type { AppEnv } from '../index';
import { afterActivated, arrivalsToMark } from '../lib/after-activated';
import { ArrivalsSchema } from '../lib/unpaid-arrivals';
import { campusFilterIds, getCampusScope } from '../lib/campus-scope';
import { classSettleForm, classSettleList, settledList } from '../lib/class-settle';
import {
  cancelClassSettle,
  decideClassSettle,
  type ClassSettleError,
} from '../lib/class-settle-decide';
import { getAuth } from '../lib/get-auth';
import { notifyBillOwedAgain } from '../lib/notify-events';
import { REMOVAL_REFUSAL_MESSAGE } from '../lib/remove-enrollment';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { DbUuidSchema } from '../lib/validation';
import { waitUntilFrom } from '../lib/wait-until';
import { logAudit } from '../utils/audit';

/**
 * 班結束後要處理（R49，#3404）：名單、單人表單、決定與改決定、取消報名。權限在 mount（`manage_finance`）。
 * 班與帳單不同校時兩校的財務都看得到，`otherCampus`＝有一邊不在他的範圍，只能看不能送。
 */
const app = new OpenAPIHono<AppEnv>();

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('ClassSettlementsError');

const InvoiceSchema = z.object({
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
  /** 這張剩的堂數；少收這張＝連剩的堂一起收回 */
  packLeft: z.number(),
  /** 要填少收或照收的；false＝只是還欠錢 */
  asked: z.boolean(),
});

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
    invoices: z.array(InvoiceSchema),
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
    request: {
      query: z.object({ classId: DbUuidSchema.optional(), campusId: DbUuidSchema.optional() }),
    },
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
    const { classId = null, campusId } = c.req.valid('query');
    const rows = await classSettleList(pool, {
      orgId: c.get('orgId'),
      campusIds: getCampusScope(c),
      classId,
      today: getCurrentTaipeiDateString(),
    });
    // 選了分校：班或帳單有一邊在那校就列。算「有別校帳單」照他全部的範圍，不能拿選的那校去算
    const picked = campusFilterIds(getCampusScope(c), campusId);
    const data = rows
      .filter((r) => !campusId || r.campusIds.some((id) => picked?.includes(id)))
      .map(({ campusIds: _campusIds, ...r }) => r);
    // 讀出來的是 readonly，回應型別要可變的
    return c.json({ data: data as z.infer<typeof RowSchema>[] }, 200);
  },
);

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});
const IdParam = z.object({ enrollmentId: DbUuidSchema });
const NO_POOL = { error: '查詢失敗', code: 'DB_POOL_UNAVAILABLE' } as const;

app.openapi(
  createRoute({
    method: 'get',
    path: '/settled',
    tags: ['ClassSettlements'],
    summary: '處理過的，最近的在前',
    request: {
      query: z.object({
        classId: DbUuidSchema.optional(),
        campusId: DbUuidSchema.optional(),
      }),
    },
    responses: {
      200: json(
        z.object({
          data: z.array(
            z.object({
              enrollmentId: z.string(),
              studentId: z.string(),
              studentName: z.string(),
              classId: z.string(),
              className: z.string(),
              endDate: z.string(),
              settledAt: z.string(),
              waived: z.number(),
            }),
          ),
        }),
        '成功',
      ),
      500: json(ErrorSchema, '查詢失敗'),
    },
  }),
  async (c) => {
    const pool = getAuth(c).pool;
    if (!pool) return c.json(NO_POOL, 500);
    const { classId = null, campusId } = c.req.valid('query');
    const rows = await settledList(pool, {
      orgId: c.get('orgId'),
      campusIds: campusFilterIds(getCampusScope(c), campusId),
      classId,
    });
    return c.json({ data: rows }, 200);
  },
);

const FormSchema = RowSchema.extend({
  invoices: z.array(
    InvoiceSchema.extend({
      /** 上次填的（改決定時帶出來）；`waive` null＝照收 */
      previous: z.object({ waive: z.number().nullable(), note: z.string().nullable() }).nullable(),
    }),
  ),
  /** 送出時原樣帶回；null＝還沒處理過 */
  settledAt: z.string().nullable(),
}).openapi('ClassSettlementForm');

app.openapi(
  createRoute({
    method: 'get',
    path: '/{enrollmentId}',
    tags: ['ClassSettlements'],
    summary: '一位的表單；處理過的帶出上次填的',
    request: { params: IdParam },
    responses: {
      200: json(z.object({ data: FormSchema }), '成功'),
      404: json(ErrorSchema, '不在名單上'),
      500: json(ErrorSchema, '查詢失敗'),
    },
  }),
  async (c) => {
    const pool = getAuth(c).pool;
    if (!pool) return c.json(NO_POOL, 500);
    const found = await classSettleForm(pool, {
      orgId: c.get('orgId'),
      campusIds: getCampusScope(c),
      enrollmentId: c.req.valid('param').enrollmentId,
      today: getCurrentTaipeiDateString(),
    });
    if (!found) return c.json({ error: MESSAGE.stale, code: 'NOT_FOUND' }, 404);
    const { campusIds: _campusIds, ...form } = found;
    const data = {
      ...form,
      invoices: form.invoices.map(({ sessions: _s, previous, ...i }) => ({
        ...i,
        previous: previous && { waive: previous.waive, note: previous.note },
      })),
      unbilled: form.unbilled.map(({ periodMonth, billingPeriodId, periodName }) => ({
        periodMonth,
        billingPeriodId,
        periodName,
      })),
    };
    return c.json({ data: data as z.infer<typeof FormSchema> }, 200);
  },
);

const MESSAGE: Record<ClassSettleError, string> = {
  ...REMOVAL_REFUSAL_MESSAGE,
  stale: '資料剛剛變了，請重新整理再看一次',
  'other-campus': '有另一校的帳單，請總管理者處理',
  negative: '減完之後帳單會變成負數，請改小一點',
  'amount-invalid': '少收的金額不對：不能超過這班剩下的學費，也不能少於沒上到的堂數',
  'note-required': '請寫原因',
  'not-listed': '這位不在班結束名單上',
  'not-pending': '這筆報名不是待繳費，請改填少收或照收',
};
const refuse = (reason: ClassSettleError) =>
  ({ error: MESSAGE[reason], code: reason.toUpperCase().replace(/-/g, '_') }) as const;
const statusOf = (reason: ClassSettleError) =>
  reason === 'not-listed'
    ? 404
    : reason === 'amount-invalid' || reason === 'note-required'
      ? 400
      : 409;
const ERRORS = {
  400: json(ErrorSchema, '金額不對、沒寫原因'),
  404: json(ErrorSchema, '不在名單上'),
  409: json(ErrorSchema, '資料變了、有另一校的帳單、不能取消'),
  500: json(ErrorSchema, '寫入失敗'),
};

app.openapi(
  createRoute({
    method: 'post',
    path: '/{enrollmentId}',
    tags: ['ClassSettlements'],
    summary: '決定每張帳單少收或照收；處理過的再送一次＝改決定',
    request: {
      params: IdParam,
      body: {
        content: {
          'application/json': {
            schema: z
              .object({
                /** 表單上的 `settledAt` 原樣帶回；不同＝別人先處理了 */
                settledAt: z.string().max(40).nullable(),
                /** 表單上的每張都要有；`total`／`netPaid` 是畫面上看到的，不同就 409 */
                invoices: z
                  .array(
                    z.object({
                      id: DbUuidSchema,
                      /** null＝照收；堂數包：填金額＝剩的堂一起收回，null＝保留 */
                      waive: z.number().int().positive().max(1_000_000).nullable(),
                      total: z.number().int(),
                      netPaid: z.number().int(),
                    }),
                  )
                  .max(100),
                /** 上過課、還沒開帳的：填多少就開多少，0 也開 */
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
                /** 原因（家長看不到） */
                note: z.string().trim().max(500).nullable().default(null),
              })
              .strict(),
          },
        },
      },
    },
    responses: {
      200: json(
        z.object({
          ok: z.literal(true),
          /** 同一張帳單付清讓別班轉正式、繳費前有刷卡，要行政自己補「有來」的堂（#3490）；null＝讀不到 */
          arrivalsToMark: z.array(ArrivalsSchema).nullable(),
        }),
        '成功',
      ),
      ...ERRORS,
    },
  }),
  async (c) => {
    const { enrollmentId } = c.req.valid('param');
    const { note, ...body } = c.req.valid('json');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const supabase = c.get('supabase');
    const pool = getAuth(c).pool;
    if (!pool) return c.json(NO_POOL, 500);
    const r = await decideClassSettle(pool, {
      orgId,
      userId,
      enrollmentId,
      campusIds: getCampusScope(c),
      today: getCurrentTaipeiDateString(),
      keepNote: note,
      ...body,
    });
    if (!r.ok) return c.json(refuse(r.reason), statusOf(r.reason));

    const wu = waitUntilFrom(c);
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: enrollmentId,
        resourceName: `${r.form.studentName}（${r.form.className}）`,
        action: 'update',
        details: {
          class_end_settle: r.redo ? 'redo' : 'decide',
          invoices: r.invoices,
          opened: r.opened,
          note,
        },
      },
      wu,
    );
    // 少收讓同一張付清：別班的報名轉正式、申請完成（同退班）
    for (const p of r.paidOff) {
      if (p.activated.length > 0 || p.completed.length > 0) {
        await afterActivated(c, p.invoiceId, p, { via: 'class_end_settle', enrollmentId });
      }
    }
    // 改決定讓帳單又要繳：同補收，發「帳單有更正」（#3519）
    for (const { actionId } of r.owedAgain) {
      const job = notifyBillOwedAgain(supabase, {
        orgId,
        dedupeId: actionId,
        studentId: r.form.studentId,
        studentName: r.form.studentName,
        refundedOn: null,
      });
      if (wu) wu(job);
      else await job;
    }
    return c.json(
      {
        ok: true as const,
        arrivalsToMark: await arrivalsToMark(
          c,
          r.paidOff.flatMap((p) => p.activated),
        ),
      },
      200,
    );
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/{enrollmentId}/cancel',
    tags: ['ClassSettlements'],
    summary: '一直沒繳的人：取消報名，帳單一起作廢（確認框用 GET /enrollments/:id/removal）',
    request: {
      params: IdParam,
      body: {
        content: {
          'application/json': {
            schema: z
              .object({
                /** 今天的餐要不要取消；今天有訂餐時必填 */
                cancelTodayMeal: z.boolean().optional(),
              })
              .strict(),
          },
        },
      },
    },
    responses: { 200: json(z.object({ ok: z.literal(true) }), '成功'), ...ERRORS },
  }),
  async (c) => {
    const { enrollmentId } = c.req.valid('param');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const pool = getAuth(c).pool;
    if (!pool) return c.json(NO_POOL, 500);
    const r = await cancelClassSettle(pool, {
      orgId,
      userId,
      enrollmentId,
      campusIds: getCampusScope(c),
      today: getCurrentTaipeiDateString(),
      ...c.req.valid('json'),
    });
    if (!r.ok) return c.json(refuse(r.reason), statusOf(r.reason));
    const { ok: _ok, invoices, ...rest } = r.removed;
    logAudit(
      c.get('supabase'),
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: enrollmentId,
        resourceName: `${r.form.studentName}（${r.form.className}）`,
        action: 'delete',
        details: {
          class_end_settle: 'cancel',
          status: 'pending_payment',
          invoices: invoices.map(({ invoiceNo, action, amount }) => ({
            invoiceNo,
            action,
            amount,
          })),
          ...rest,
        },
      },
      waitUntilFrom(c),
    );
    return c.json({ ok: true as const }, 200);
  },
);

export default app;
