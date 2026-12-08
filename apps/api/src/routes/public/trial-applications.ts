import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { notifyNewApplication } from '../../lib/notify-events';
import { waitUntilFrom } from '../../lib/wait-until';

import type { AppEnv } from '../../index';
import { ENROLLABLE_CLASS_SELECT, isTrialClass, type Row } from '../../lib/catalog-class';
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
 * 公開試聽申請（#1124，免登入）。`specs/public/trial.md`。
 *
 * 同 #1123 寫進 `public_applications`（`kind='trial'`）—— 不寫 `trial_requests`（家長端表，要學生與帳號）。
 * **選班不選課程**（擁有者 12-08）：班要是「可試聽班」（`isTrialClass`：可報名、開放線上報名、開放試聽），
 * targets 寫 `class_id` —— 行政轉入時班已經定了，安排試聽只剩選堂。試聽不佔名額，沒有候補。
 * 同一聯絡方式 7 天內對同一班重送 → 200「已收到」、不新增（擁有者 12-08）。
 */

const CreateTrialSchema = z
  .object({
    ...ApplicantFields,
    classIds: z.array(DbUuidSchema).min(1).max(10),
    /** 方便的時段（「週三晚上」） */
    preferredTimes: z.string().trim().max(100).optional(),
  })
  .openapi('PublicTrialApplicationInput');

const CreatedSchema = z
  .object({
    id: DbUuidSchema,
    /** true＝這些班 7 天內已經收過同一聯絡方式的申請，這次沒有新增（回 200） */
    alreadyReceived: z.boolean(),
  })
  .openapi('PublicTrialApplicationCreated');

const app = new OpenAPIHono<AppEnv>();

// POST /api/public/trial-applications
app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['Public'],
    summary: '公開試聽申請（免登入；寫成待聯絡的申請，不建帳號）',
    request: { body: { content: { 'application/json': { schema: CreateTrialSchema } } } },
    responses: {
      200: {
        description: '7 天內已收過（不新增）',
        content: { 'application/json': { schema: CreatedSchema } },
      },
      201: { description: '已送出', content: { 'application/json': { schema: CreatedSchema } } },
      400: {
        description: '班不開放試聽／聯絡方式缺',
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
    const guard = await guardSubmission(c, body, 'trial');
    // honeypot：回假成功、不寫 —— 不讓機器人知道被擋
    if (guard.kind === 'honeypot') {
      return c.json({ id: crypto.randomUUID(), alreadyReceived: false }, 201);
    }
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
    const open = new Set(
      ((rows ?? []) as Row[])
        .filter((row) => isTrialClass(row, today, true))
        .map((row) => row['id'] as string),
    );
    // 別 org、不存在、停用、沒開放試聽 —— 都跟「沒有這個班」一樣回（不透露哪一種）
    if (classIds.some((id) => !open.has(id))) {
      return c.json(
        { error: '選的班目前不開放試聽，請重新整理後再選', code: 'INVALID_CLASS' },
        400,
      );
    }

    const recent = await recentTargets(supabase, orgId, 'trial', body.parent);
    if (!recent) return failed();
    const fresh = classIds.filter((id) => !recent.has(id));
    // 全部 7 天內都送過 → 回「已收到」那筆，不新增；有新的班只寫新的
    if (fresh.length === 0) {
      return c.json({ id: recent.get(classIds[0]!)!, alreadyReceived: true }, 200);
    }

    const applicationId = await insertApplication(
      supabase,
      orgId,
      'trial',
      body,
      { preferred_times: body.preferredTimes || null, client_ip_hash: guard.ipHash },
      fresh.map((classId) => ({ class_id: classId })),
    );
    if (!applicationId) return failed();

    // #1693：通知分校的管理員（有 manage_students 的）。背景跑、不擋回應；失敗只記 log
    const job = notifyNewApplication(supabase, {
      orgId,
      applicationId,
      kind: 'trial',
      studentName: body.student.name,
      classIds: fresh,
    });
    const wu = waitUntilFrom(c);
    if (wu) wu(job);
    else await job;

    return c.json({ id: applicationId, alreadyReceived: false }, 201);
  },
);

export default app;
