import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { notifyNewApplication } from '../../lib/notify-events';
import { waitUntilFrom } from '../../lib/wait-until';

import type { AppEnv } from '../../index';
import {
  ENROLLABLE_CLASS_SELECT,
  isEnrollableClass,
  takenSeats,
  type Row,
} from '../../lib/catalog-class';
import { getCurrentTaipeiDateString } from '../../lib/taipei-date';
import { DbUuidSchema } from '../../lib/validation';
import {
  ApplicantFields,
  ApplicationErrorSchema as ErrorSchema,
  EMAIL_OR_PHONE_REQUIRED,
  guardSubmission,
  hasContact,
  insertApplication,
  recentTargets,
} from './application-common';

/**
 * 公開報名送出（#1123，免登入）。`specs/public/enrollment.md`。
 *
 * 寫進 `public_applications`（未驗證的申請，計畫席 10-04 裁 A）—— **不建家長、學生、帳號**：
 * 那是首次收款時的事（rules/enrollment-rules.md 1.4），而且讓匿名請求建帳號是最大的濫用面。
 * 管理員在審核頁（#1245）聯絡過才走既有的建檔與報名流程。
 *
 * **班與額滿一律伺服器判定**：班要是部署 org 的「可報名班」（`isEnrollableClass`，同公開目錄），任一不符整筆不寫；
 * 額滿（同目錄的名額算法）的那幾班記成候補（使用者 10-03 裁）。
 * 期望開始日要在今天～所選班最早的結束日之間（擁有者 12-08）。
 * 同一聯絡方式 7 天內對同一班重送 → 200「已收到」、不新增；有新的班只寫新的（擁有者 12-08）。
 *
 * 防濫用（Turnstile／rate limit／honeypot）在 #1126；正式環境 `PUBLIC_ORG_SLUG` 沒設之前這支是關著的。
 */

const CreateApplicationSchema = z
  .object({
    ...ApplicantFields,
    classIds: z.array(DbUuidSchema).min(1).max(10),
    preferredStartDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .openapi('PublicEnrollmentApplicationInput');

const CreatedSchema = z
  .object({
    id: DbUuidSchema,
    /** 送出當下額滿、記成候補的班 —— 成功頁要講清楚 */
    waitlistClassIds: z.array(DbUuidSchema),
    /** true＝這些班 7 天內已經收過同一聯絡方式的申請，這次沒有新增（回 200） */
    alreadyReceived: z.boolean(),
  })
  .openapi('PublicEnrollmentApplicationCreated');

const app = new OpenAPIHono<AppEnv>();

// POST /api/public/enrollment-applications
app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['Public'],
    summary: '公開報名送出（免登入；寫成待聯絡的申請，不建帳號）',
    request: { body: { content: { 'application/json': { schema: CreateApplicationSchema } } } },
    responses: {
      200: {
        description: '7 天內已收過（不新增）',
        content: { 'application/json': { schema: CreatedSchema } },
      },
      201: { description: '已送出', content: { 'application/json': { schema: CreatedSchema } } },
      400: {
        description: '班不開放／聯絡方式缺／期望開始日不在範圍',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      429: {
        description: '送出太多次（#1126 rate limit）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      503: {
        description: '機器人驗證服務或限流計數暫時無法使用（fail-closed）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '這個部署沒有開放公開頁',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const body = c.req.valid('json');
    const failed = () => c.json({ error: '送出失敗，請稍後再試', code: 'SUBMIT_FAILED' }, 500);

    // #1126：honeypot → rate limit → CAPTCHA，都過了才走原本的驗證
    const guard = await guardSubmission(c, body, 'enrollment');
    // honeypot：回假成功、不寫 —— 不讓機器人知道被擋
    if (guard.kind === 'honeypot')
      return c.json({ id: crypto.randomUUID(), waitlistClassIds: [], alreadyReceived: false }, 201);
    if (guard.kind === 'reject') {
      if (guard.status === 429) {
        c.header('Retry-After', String(guard.retryAfterSeconds));
        return c.json(guard.body, 429);
      }
      if (guard.status === 503) return c.json(guard.body, 503);
      return c.json(guard.body, 400);
    }

    if (!hasContact(body)) return c.json(EMAIL_OR_PHONE_REQUIRED, 400);

    const classIds = [...new Set(body.classIds)];
    const today = getCurrentTaipeiDateString();
    const { data: rows, error } = await supabase
      .from('classes')
      .select(ENROLLABLE_CLASS_SELECT)
      .eq('org_id', orgId)
      .in('id', classIds);
    if (error) return failed();
    const open = new Map(
      ((rows ?? []) as Row[])
        .filter((row) => isEnrollableClass(row, today, true))
        .map((row) => [row['id'] as string, row]),
    );
    // 別 org、不存在、停用、已結束、課程停用 —— 都跟「沒有這個班」一樣回（不透露哪一種）
    if (classIds.some((cid) => !open.has(cid))) {
      return c.json(
        { error: '選的班目前不開放報名，請重新整理後再選', code: 'INVALID_CLASS' },
        400,
      );
    }

    const start = body.preferredStartDate;
    if (start && start < today) {
      return c.json(
        { error: '期望開始日已經過了，請選今天或之後的日期', code: 'INVALID_START_DATE' },
        400,
      );
    }
    // 所選班裡最早結束的那班：開始日不能晚於它的結束日
    const firstEnding = classIds
      .map((cid) => open.get(cid)!)
      .filter((row) => !!row['end_date'])
      .sort((a, b) => (a['end_date'] as string).localeCompare(b['end_date'] as string))[0];
    if (start && firstEnding && start > firstEnding['end_date']) {
      const [, m, d] = (firstEnding['end_date'] as string).split('-').map(Number);
      return c.json(
        {
          error: `「${firstEnding['name']}」${m}/${d} 就結束了，期望開始日請選在這之前`,
          code: 'INVALID_START_DATE',
        },
        400,
      );
    }

    const { taken, error: countError } = await takenSeats(supabase, orgId, classIds);
    if (countError) return failed();
    const isFull = (cid: string) =>
      (taken.get(cid) ?? 0) >= (open.get(cid)!['max_students'] as number);

    const recent = await recentTargets(supabase, orgId, 'enrollment', body.parent);
    if (!recent) return failed();
    const fresh = classIds.filter((cid) => !recent.has(cid));
    // 全部 7 天內都送過 → 回「已收到」那筆，不新增
    if (fresh.length === 0) {
      return c.json(
        {
          id: recent.get(classIds[0]!)!,
          waitlistClassIds: classIds.filter(isFull),
          alreadyReceived: true,
        },
        200,
      );
    }

    const applicationId = await insertApplication(
      supabase,
      orgId,
      'enrollment',
      body,
      { preferred_start_date: body.preferredStartDate ?? null, client_ip_hash: guard.ipHash },
      fresh.map((cid) => ({ class_id: cid, is_waitlist: isFull(cid) })),
    );
    if (!applicationId) return failed();

    // #1693：通知分校的管理員（有 manage_students 的）。背景跑、不擋回應；失敗只記 log
    const job = notifyNewApplication(supabase, {
      orgId,
      applicationId,
      kind: 'enrollment',
      studentName: body.student.name,
      classIds: fresh,
    });
    const wu = waitUntilFrom(c);
    if (wu) wu(job);
    else await job;

    return c.json(
      { id: applicationId, waitlistClassIds: classIds.filter(isFull), alreadyReceived: false },
      201,
    );
  },
);

export default app;
