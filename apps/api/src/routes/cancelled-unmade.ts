import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';

import type { AppEnv } from '../index';
import { afterActivated, arrivalsToMark } from '../lib/after-activated';
import { ArrivalsSchema } from '../lib/unpaid-arrivals';
import { getCampusScope } from '../lib/campus-scope';
import {
  clearKeepsInTx,
  DecisionRejected,
  invoiceMoney,
  laterRecharges,
  saveDecisionsInTx,
  undecidedSessions,
  type DecisionError,
  type DecisionResult,
} from '../lib/cancelled-unmade';
import { decidedSessions, memberSummary } from '../lib/cancelled-decided';
import { loadDisplayName } from '../lib/display-name';
import { getAuth } from '../lib/get-auth';
import { hasPermission } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { classFeeLeft } from '../lib/session-waivers';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { DbUuidSchema } from '../lib/validation';
import { standingKeepSql } from '../lib/overpaid-queue';
import { logAudit } from '../utils/audit';
import { waitUntilFrom } from '../lib/wait-until';

/**
 * 停課沒補課（#3472）：一堂停課沒排補課，月繳／期繳的學生這堂要決定退錢、不退。
 *
 * 權限（後端清單 5.11）：名單課務（manage_courses）或財務（manage_finance）都能看；
 * 沒有財務權限的**不回任何金額欄位**（不是前端藏）。退錢、不退、改選只有財務。
 * 排補課是課務的事，走既有的補課路由，不在這支。
 *
 * 改選：退錢那筆用帳單的撤回（POST /api/invoices/{id}/refunds/{actionId}/revoke，#3434 認得這個形狀）；
 * 不退的用這支的 DELETE /keeps。
 */
const app = new OpenAPIHono<AppEnv>();

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('CancelledUnmadeError');

const perms = (c: Context<AppEnv>) => c.get('permissions') ?? [];
const FORBIDDEN = { error: '沒有權限', code: 'FORBIDDEN' } as const;

const RowSchema = z.object({
  sessionId: z.string(),
  classId: z.string(),
  className: z.string(),
  /** 停掉那堂現在的日期；名單照它由舊到新、同一天照班名（5.9） */
  sessionDate: z.string(),
  date: z.string(),
  startTime: z.string(),
  enrollmentId: z.string(),
  studentId: z.string(),
  studentName: z.string(),
  billingMode: z.enum(['monthly', 'period']),
  periodKey: z.string(),
  periodLabel: z.string(),
  /** 排到補課、上課前就請假的（#3471）：補課那堂與請假的時間；其他人 null */
  makeupSessionId: z.string().nullable(),
  makeupLeaveAt: z.string().nullable(),
  invoiceId: z.string().nullable(),
  source: z.enum(['cancel', 'class_end']),
  /** 開帳時沒收這堂、之後另外補收過，要財務一位一位看、不放進批次（#3723）；補收的金額與說明只在 `money` */
  maybePaid: z.boolean(),
});

const MoneySchema = z.object({
  invoiceId: z.string(),
  enrollmentId: z.string(),
  /** 這張帳單上這位的學費（明細原價，分組「月繳 3,000 元」用） */
  tuition: z.number(),
  /** 還能退的上限（學費扣掉已經退的） */
  left: z.number(),
  total: z.number(),
  netPaid: z.number(),
  /** 這張學費開帳之後另外收他的，一筆一列、由舊到新；給 `maybePaid` 的列看（#3723） */
  recharges: z.array(
    z.object({
      /** 補收那張帳單（不是學費那張），跟它的開立日、應收、已繳 */
      invoiceId: z.string(),
      /** 開在他看不到的分校、打不開時才有：那間的名字；打得開＝null */
      otherCampus: z.string().nullable(),
      issuedAt: z.string(),
      total: z.number(),
      netPaid: z.number(),
      amount: z.number(),
      note: z.string().nullable(),
      /** 這筆補收之後，因停課沒補課退過他的，一堂一列（跨班也列、撤回的不列） */
      refunds: z.array(z.object({ date: z.string(), amount: z.number() })),
    }),
  ),
});

app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['CancelledUnmade'],
    summary: '還沒決定的（一堂一人一列；有財務權限才回金額）',
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(RowSchema),
              /** 沒有財務權限＝不回這個 key（5.12） */
              money: z.array(MoneySchema).optional(),
              /** 停課退過、多繳還沒退給家長的，一張一列（「還有 N 位的錢沒退」照學生算人）；沒有財務權限＝不回這個 key */
              owed: z
                .array(
                  z.object({
                    invoiceId: z.string(),
                    studentId: z.string(),
                    studentName: z.string(),
                    amount: z.number(),
                  }),
                )
                .optional(),
            }),
          },
        },
      },
      403: { description: '沒有權限', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const p = perms(c);
    const finance = hasPermission(p, 'manage_finance');
    if (!finance && !hasPermission(p, 'manage_courses')) return c.json(FORBIDDEN, 403);
    const orgId = c.get('orgId');
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '查詢失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const campusIds = getCampusScope(c);
    const rows = await undecidedSessions(pool, { orgId, campusIds });

    const names = await namesOf(pool, orgId, rows);
    const data = rows.map((r) => ({
      ...r,
      className: names.classes.get(r.classId) ?? '',
      studentName: names.students.get(r.studentId) ?? '',
    }));
    data.sort(
      (a, b) =>
        a.sessionDate.localeCompare(b.sessionDate) ||
        a.className.localeCompare(b.className, 'zh-Hant') ||
        a.startTime.localeCompare(b.startTime),
    );
    if (!finance) return c.json({ data }, 200);

    const pairs = [
      ...new Map(
        rows.flatMap((r) =>
          r.invoiceId ? [[`${r.invoiceId}|${r.enrollmentId}`, r] as const] : [],
        ),
      ).values(),
    ];
    const heads = await invoiceMoney(
      pool,
      orgId,
      pairs.map((r) => r.invoiceId!),
    );
    const { rows: fees } = await pool.query<{
      invoice_id: string;
      enrollment_id: string;
      n: number;
    }>(
      `select invoice_id, enrollment_id, sum(amount)::int as n from public.invoice_items
        where invoice_id = any($1::uuid[]) and type = 'tuition' group by invoice_id, enrollment_id`,
      [pairs.map((r) => r.invoiceId!)],
    );
    const recharges = await laterRecharges(
      pool,
      orgId,
      rows.filter((r) => r.maybePaid).map((r) => r.enrollmentId),
    );
    const money = [];
    for (const r of pairs) {
      const h = heads.get(r.invoiceId!)!;
      money.push({
        invoiceId: r.invoiceId!,
        enrollmentId: r.enrollmentId,
        tuition:
          fees.find((f) => f.invoice_id === r.invoiceId && f.enrollment_id === r.enrollmentId)?.n ??
          0,
        left: await classFeeLeft(pool, {
          orgId,
          invoiceId: r.invoiceId!,
          enrollmentId: r.enrollmentId,
        }),
        total: h.total,
        netPaid: h.netPaid,
        recharges: recharges
          .filter((x) => x.enrollmentId === r.enrollmentId && x.tuitionInvoiceId === r.invoiceId)
          .map(({ enrollmentId: _e, tuitionInvoiceId: _t, campusId, campusName, ...x }) => ({
            ...x,
            otherCampus: campusIds && !campusIds.includes(campusId) ? campusName : null,
          })),
      });
    }
    return c.json({ data, money, owed: await owedRefunds(pool, orgId, campusIds) }, 200);
  },
);

const DecisionBody = z.discriminatedUnion('choice', [
  z.object({
    choice: z.literal('refund'),
    reason: z.string().trim().min(1).max(500),
    rows: z
      .array(
        z.object({
          enrollmentId: DbUuidSchema,
          invoiceId: DbUuidSchema,
          sessionIds: z.array(DbUuidSchema).min(1),
          amount: z.number().int().positive(),
          /** 畫面上看到的應收、已繳：送出時不同就 409 */
          expected: z.object({ total: z.number().int(), netPaid: z.number().int() }),
        }),
      )
      .min(1),
  }),
  z.object({
    choice: z.literal('keep'),
    /** 不退的原因：自由文字、必填（擁有者：「不退的原因不用有選項」） */
    reason: z.string().trim().min(1).max(500),
    rows: z
      .array(z.object({ enrollmentId: DbUuidSchema, sessionIds: z.array(DbUuidSchema).min(1) }))
      .min(1),
  }),
]);

const DECISION_MESSAGE: Record<DecisionError['code'], { status: 400 | 409; error: string }> = {
  STALE: { status: 409, error: '有人剛處理過其中幾位，請重新整理再存' },
  MONEY_CHANGED: { status: 409, error: '帳單剛有人收款或改過，請重新整理再存' },
  AMOUNT_EXCEEDS: { status: 400, error: '退的金額超過這期剩下的學費' },
  AMOUNT_TOO_SMALL: { status: 400, error: '金額至少要跟勾的堂數一樣多（每堂至少 1 元）' },
  NO_INVOICE: { status: 400, error: '帳單還沒開，開帳後才能填' },
  WRONG_INVOICE: { status: 400, error: '這幾堂不在這張帳單上' },
};

app.openapi(
  createRoute({
    method: 'post',
    path: '/decisions',
    tags: ['CancelledUnmade'],
    summary: '存退錢（只減帳單，錢不會自動退）或不退（照收、要寫原因）；整批全存或全不存',
    request: { body: { content: { 'application/json': { schema: DecisionBody } } } },
    responses: {
      201: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              /** 這幾堂還剩幾位沒決定 */
              left: z.number(),
              /** 報名因此轉正式、繳費前有刷卡，要行政自己補「有來」的堂（#3490）；null＝讀不到 */
              arrivalsToMark: z.array(ArrivalsSchema).nullable(),
            }),
          },
        },
      },
      400: { description: '驗證錯誤', content: { 'application/json': { schema: ErrorSchema } } },
      403: {
        description: '沒有財務權限',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: { description: '資料變了', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '寫入失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    if (!hasPermission(perms(c), 'manage_finance')) return c.json(FORBIDDEN, 403);
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const body = c.req.valid('json');
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '記錄失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const seen = new Set<string>();
    for (const r of body.rows) {
      for (const s of r.sessionIds) {
        const k = `${r.enrollmentId}|${s}`;
        if (seen.has(k)) return c.json({ error: '同一位同一堂送了兩次', code: 'DUPLICATE' }, 400);
        seen.add(k);
      }
    }
    const userName = await loadDisplayName(c.get('supabase'), orgId, userId);
    let r: DecisionResult;
    try {
      r = await withTx(pool, (db) =>
        saveDecisionsInTx(db, {
          orgId,
          userId,
          userName,
          today: getCurrentTaipeiDateString(),
          campusIds: getCampusScope(c),
          ...body,
        }),
      );
    } catch (err) {
      if (err instanceof DecisionRejected) {
        const m = DECISION_MESSAGE[err.detail.code];
        return c.json({ error: m.error, code: err.detail.code }, m.status);
      }
      console.error('[cancelled-unmade] save failed', err);
      return c.json({ error: '記錄失敗', code: 'SERVER_ERROR' }, 500);
    }
    for (const a of r.activated) {
      await afterActivated(c, a.invoiceId, a, { via: 'refund', actionId: a.actionId });
    }
    logAudit(
      c.get('supabase'),
      {
        orgId,
        userId,
        resourceType: 'enrollment',
        resourceId: body.rows[0]!.enrollmentId,
        action: body.choice === 'refund' ? 'cancelled_unmade_refund' : 'cancelled_unmade_keep',
        details: { reason: body.reason, rows: body.rows },
      },
      waitUntilFrom(c),
    );
    return c.json(
      {
        left: r.left,
        arrivalsToMark: await arrivalsToMark(
          c,
          r.activated.flatMap((a) => a.activated),
        ),
      },
      201,
    );
  },
);

app.openapi(
  createRoute({
    method: 'delete',
    path: '/keeps',
    tags: ['CancelledUnmade'],
    summary: '改選：拿掉不退（照收）的決定，這幾堂回到還沒決定',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              enrollmentId: DbUuidSchema,
              sessionIds: z.array(DbUuidSchema).min(1),
              /** 為什麼撤（必填，#3624）：連同原本的不退原因、誰哪天選的寫進稽核 */
              note: z.string().trim().min(1).max(500),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: z.object({ removed: z.number() }) } },
      },
      400: { description: '沒填原因', content: { 'application/json': { schema: ErrorSchema } } },
      403: {
        description: '沒有財務權限',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: { description: '找不到', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '寫入失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    if (!hasPermission(perms(c), 'manage_finance')) return c.json(FORBIDDEN, 403);
    const orgId = c.get('orgId');
    const body = c.req.valid('json');
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '記錄失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const userId = c.get('userId');
    const audit = {
      userId,
      userName: await loadDisplayName(c.get('supabase'), orgId, userId),
      note: body.note,
    };
    // 刪列與稽核同一筆交易（#3624）
    const removed = await withTx(pool, (db) =>
      clearKeepsInTx(db, {
        orgId,
        sessionIds: body.sessionIds,
        enrollmentIds: [body.enrollmentId],
        campusIds: getCampusScope(c),
        audit,
      }),
    );
    if (removed.length === 0)
      return c.json({ error: '找不到這幾堂不退的紀錄', code: 'NOT_FOUND' }, 404);
    return c.json({ removed: removed.length }, 200);
  },
);

const DecidedPersonSchema = z.object({
  enrollmentId: z.string(),
  studentId: z.string(),
  studentName: z.string(),
  choice: z.enum(['refund', 'keep']),
  reason: z.string(),
  decidedBy: z.string().nullable(),
  decidedOn: z.string(),
  /** 退錢：改選要撤的那筆（POST /api/invoices/{invoiceId}/refunds/{actionId}/revoke） */
  invoiceId: z.string().nullable(),
  actionId: z.string().nullable(),
  /** 這筆退費退多少；沒有財務權限不回 */
  amount: z.number().nullable().optional(),
  actionDates: z.array(z.string()),
  /** 不能改的那句話；null＝可以改（不退：DELETE /keeps 帶 enrollmentId 與這堂） */
  locked: z.string().nullable(),
});

app.openapi(
  createRoute({
    method: 'get',
    path: '/decided',
    tags: ['CancelledUnmade'],
    summary: '已經選過的（一堂一列，每位帶改選要撤的那筆；有財務權限才回金額）',
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.array(
                z.object({
                  sessionId: z.string(),
                  classId: z.string(),
                  className: z.string(),
                  sessionDate: z.string(),
                  startTime: z.string(),
                  people: z.array(DecidedPersonSchema),
                }),
              ),
            }),
          },
        },
      },
      403: { description: '沒有權限', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const p = perms(c);
    const finance = hasPermission(p, 'manage_finance');
    if (!finance && !hasPermission(p, 'manage_courses')) return c.json(FORBIDDEN, 403);
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '查詢失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const rows = await decidedSessions(pool, {
      orgId: c.get('orgId'),
      campusIds: getCampusScope(c),
    });
    const data = rows.map((r) => ({
      ...r,
      people: r.people.map(({ amount, actionDates, ...rest }) => {
        const p = { ...rest, actionDates: [...actionDates] };
        return finance ? { ...p, amount } : p;
      }),
    }));
    return c.json({ data }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'get',
    path: '/member',
    tags: ['CancelledUnmade'],
    summary: '點某位的灰框：這期幾堂、上過、請假、缺席、停課沒補哪幾天、還沒上',
    request: { query: z.object({ enrollmentId: DbUuidSchema, invoiceId: DbUuidSchema }) },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              summary: z
                .object({
                  sessions: z.number(),
                  attended: z.number(),
                  onLeave: z.number(),
                  absent: z.number(),
                  cancelled: z.array(z.string()),
                  future: z.number(),
                })
                .nullable(),
              /** 列不出這期的堂（同退費視窗 sessionsError）：灰框只寫帳單上有的 */
              unavailable: z
                .enum(['no-tuition', 'multi-period', 'no-period', 'no-sessions'])
                .nullable(),
            }),
          },
        },
      },
      403: { description: '沒有權限', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '找不到', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const p = perms(c);
    if (!hasPermission(p, 'manage_finance') && !hasPermission(p, 'manage_courses'))
      return c.json(FORBIDDEN, 403);
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '查詢失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const orgId = c.get('orgId');
    const { enrollmentId, invoiceId } = c.req.valid('query');
    const campusIds = getCampusScope(c);
    const { rows: seen } = await pool.query(
      `select 1 from public.enrollments e join public.classes cl on cl.id = e.class_id
        where e.org_id = $1 and e.id = $2 and ($3::uuid[] is null or cl.campus_id = any($3::uuid[]))`,
      [orgId, enrollmentId, campusIds],
    );
    if (!seen.length) return c.json({ error: '找不到這位學生', code: 'NOT_FOUND' }, 404);
    const r = await memberSummary(pool, {
      orgId,
      invoiceId,
      enrollmentId,
      now: new Date(),
      today: getCurrentTaipeiDateString(),
    });
    if (typeof r === 'string') return c.json({ summary: null, unavailable: r }, 200);
    return c.json({ summary: { ...r, cancelled: [...r.cancelled] }, unavailable: null }, 200);
  },
);

async function namesOf(
  db: { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> },
  orgId: string,
  rows: ReadonlyArray<{ classId: string; studentId: string }>,
) {
  const { rows: cs } = await db.query(
    'select id, name from public.classes where org_id = $1 and id = any($2::uuid[])',
    [orgId, [...new Set(rows.map((r) => r.classId))]],
  );
  const { rows: ss } = await db.query(
    'select id, name from public.students where org_id = $1 and id = any($2::uuid[])',
    [orgId, [...new Set(rows.map((r) => r.studentId))]],
  );
  const map = (xs: unknown[]) =>
    new Map((xs as Array<{ id: string; name: string }>).map((x) => [x.id, x.name]));
  return { classes: map(cs), students: map(ss) };
}

/**
 * 停課退過（減了帳單）、現在多繳的：錢要財務到帳單退給家長。待退清單裡有停課退錢的那幾張，同一個判準：
 * 財務選了不退、帳單之後沒變的不算（`standingKeepSql`，#3617）。一張一列，畫面照學生算人
 */
async function owedRefunds(
  db: { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> },
  orgId: string,
  campusIds: readonly string[] | null,
) {
  const { rows } = await db.query(
    `select i.id as invoice_id, st.id as student_id, st.name as student_name,
            (x.net_paid - x.total)::int as amount
       from public.invoices i
       join public.students st on st.id = i.student_id
       cross join lateral (
         select coalesce((select sum(ii.amount) from public.invoice_items ii where ii.invoice_id = i.id), 0) as total,
                coalesce((select sum(case when p.kind = 'refund' then -p.amount else p.amount end)
                            from public.payment_records p where p.invoice_id = i.id), 0) as net_paid) x
      where i.org_id = $1 and i.voided_at is null and x.net_paid > x.total
        -- 分校範圍只看帳單自己的分校（#3458）
        and ($2::uuid[] is null or i.campus_id = any($2::uuid[]))
        and exists (select 1 from public.session_waivers w
                     where w.invoice_id = i.id and w.source = 'class_cancel' and w.amount > 0)
        and not ${standingKeepSql('i.id', '(x.net_paid - x.total)::int')}
      order by st.name, i.id`,
    [orgId, campusIds],
  );
  return (
    rows as Array<{ invoice_id: string; student_id: string; student_name: string; amount: number }>
  ).map((r) => ({
    invoiceId: r.invoice_id,
    studentId: r.student_id,
    studentName: r.student_name,
    amount: r.amount,
  }));
}

export default app;
