import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';

import type { AppEnv } from '../index';
import { getCampusScope } from '../lib/campus-scope';
import { confirmPeriodMoves, periodMoves, PeriodMovesChanged } from '../lib/period-moves';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { DbUuidSchema } from '../lib/validation';
import { loadDisplayName } from '../lib/display-name';

/** 班延期：學費改成新開課那期（#3529）。整支要 `manage_finance`（掛載處），範圍外的班當不存在 */
const ErrorSchema = z.object({ error: z.string(), code: z.string() }).openapi('PeriodMoveError');

const PeriodRefSchema = z.object({
  label: z.string(),
  billingPeriodId: DbUuidSchema.nullable(),
  periodMonth: z.string().nullable(),
});

const PeriodMoveSchema = z
  .object({
    itemId: DbUuidSchema,
    invoiceId: DbUuidSchema,
    invoiceNo: z.string().nullable(),
    enrollmentId: DbUuidSchema,
    studentName: z.string(),
    classId: DbUuidSchema,
    className: z.string(),
    amount: z.number().int(),
    paid: z.boolean(),
    from: PeriodRefSchema,
    to: PeriodRefSchema.nullable(),
    opensOn: z.string(),
    startsOn: z.string(),
    dueDate: z.string().nullable(),
    suggestedDueDate: z.string().nullable(),
    sharedWith: z.array(z.string()),
    waivedAmount: z.number().int(),
    partial: z.object({ amount: z.number().int(), fullAmount: z.number().int() }).nullable(),
    blocked: z
      .enum(['NO_BILLING_PERIOD', 'TARGET_BILLED', 'BILLING_CHANGED', 'LEAVES_BEFORE_OPENING'])
      .nullable(),
    otherInvoice: z
      .object({ id: DbUuidSchema, invoiceNo: z.string().nullable(), paid: z.boolean() })
      .nullable(),
  })
  .openapi('PeriodMove');

const app = new OpenAPIHono<AppEnv>();
const NO_POOL = { error: '伺服器錯誤', code: 'DB_POOL_UNAVAILABLE' } as const;

app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['PeriodMoves'],
    summary: '班延期後，學費要改到新開課那期的人',
    request: { query: z.object({ classId: DbUuidSchema }) },
    responses: {
      200: {
        description: '名單（含不能改的與原因）',
        content: {
          'application/json': { schema: z.object({ data: z.array(PeriodMoveSchema) }) },
        },
      },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const pool = c.get('auth')?.pool;
    if (!pool) return c.json(NO_POOL, 500);
    const data = await periodMoves(pool, {
      orgId: c.get('orgId'),
      classIds: [c.req.valid('query').classId],
      scope: getCampusScope(c),
      today: getCurrentTaipeiDateString(),
    });
    return c.json({ data: data as z.infer<typeof PeriodMoveSchema>[] }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['PeriodMoves'],
    summary: '確認改期：學費明細改成新那期，不作廢重開',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              items: z
                .array(
                  z.object({
                    itemId: DbUuidSchema,
                    billingPeriodId: DbUuidSchema.nullable(),
                    periodMonth: z.string().date().nullable(),
                    dueDate: z.string().date().nullable().optional(),
                  }),
                )
                .min(1)
                .max(200),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        description: '改了幾筆',
        content: { 'application/json': { schema: z.object({ moved: z.number().int() }) } },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      409: {
        description: '名單在看過之後變了，一筆都沒改',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const pool = c.get('auth')?.pool;
    if (!pool) return c.json(NO_POOL, 500);
    const { items } = c.req.valid('json');
    const today = getCurrentTaipeiDateString();
    if (items.some((i) => i.dueDate && i.dueDate < today)) {
      return c.json({ error: '繳費期限不能早於今天', code: 'DUE_DATE_PAST' }, 400);
    }
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    try {
      const moved = await confirmPeriodMoves(pool, {
        orgId,
        userId,
        userName: await loadDisplayName(c.get('supabase'), orgId, userId),
        scope: getCampusScope(c),
        today,
        items,
      });
      return c.json({ moved }, 200);
    } catch (err) {
      if (!(err instanceof PeriodMovesChanged)) throw err;
      return c.json(
        { error: '名單剛剛變了，這次都沒有改。請重新整理再確認', code: 'PERIOD_MOVES_CHANGED' },
        409,
      );
    }
  },
);

export default app;
