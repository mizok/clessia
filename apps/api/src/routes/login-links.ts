import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../index';
import { mintLoginLinkForRequest } from './login-links/mint';
import { decideLoginLinkTarget } from './login-links/target';
import { checkLoginLinkAdminTarget, requiredPermissionsForTarget } from './login-links/permission';
import { loadTargetReach, reachWithinScope } from './login-links/scope';
import { hasPermission } from '../lib/permissions';
import { getCampusScope } from '../lib/campus-scope';

const app = new OpenAPIHono<AppEnv>();

const RequestSchema = z.object({ userId: z.string().min(1) }).openapi('CreateLoginLinkRequest');

const ResponseSchema = z
  .object({
    /** 完整連結。前端把它變成 QR 或可複製的文字，**不要記錄到任何 log** */
    url: z.string(),
    /** 給畫面顯示用，例如「24 小時內有效」 */
    expiresInSeconds: z.number(),
  })
  .openapi('CreateLoginLinkResponse');

const ErrorSchema = z.object({ error: z.string(), code: z.string() }).openapi('LoginLinkError');

/**
 * POST /api/login-links —— 替某個使用者產生一次性登入連結。
 *
 * 用途是**綁定**：家長／老師點開連結就登入了，接著在畫面上綁定 LINE。之後他們用 LINE
 * 登入，這條連結就不再需要。臨櫃註冊完當場顯示 QR 是成功率最高的時刻。
 *
 * 連結就是帳號 —— 跨組織的檢查在 `decideLoginLinkTarget()`，那是這支端點唯一重要的事。
 */
const createLinkRouteDef = createRoute({
  method: 'post',
  path: '/',
  tags: ['LoginLinks'],
  summary: '產生一次性登入連結（供綁定 LINE 用）',
  request: { body: { content: { 'application/json': { schema: RequestSchema } } } },
  responses: {
    200: { description: '成功', content: { 'application/json': { schema: ResponseSchema } } },
    403: { description: '權限不足', content: { 'application/json': { schema: ErrorSchema } } },
    404: { description: '找不到', content: { 'application/json': { schema: ErrorSchema } } },
    422: { description: '無法產生', content: { 'application/json': { schema: ErrorSchema } } },
    500: {
      description: '查不出對象的分校',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

app.openapi(createLinkRouteDef, async (c) => {
  const { userId } = c.req.valid('json');
  const supabase = c.get('supabase');
  const callerOrgId = c.get('orgId');

  const [{ data: baUser }, { data: roleRows }] = await Promise.all([
    supabase.from('ba_user').select('email, orgId').eq('id', userId).maybeSingle(),
    // permissions 是給分校範圍那一層算「對象是不是不受限的管理員」用的
    supabase.from('user_roles').select('role, permissions').eq('user_id', userId),
  ]);

  const decision = decideLoginLinkTarget(
    baUser
      ? {
          orgId: (baUser['orgId'] as string | null) ?? null,
          roles: (roleRows ?? []).map((r: { role: string }) => r.role),
        }
      : null,
    callerOrgId,
  );

  if (!decision.ok) {
    // 分開寫是因為 zod-openapi 要求字面量狀態碼，不吃 404 | 422 的聯集
    if (decision.code === 'NO_ROLES') {
      return c.json({ error: '這個帳號還沒有任何角色', code: 'NO_ROLES' }, 422);
    }
    return c.json({ error: '找不到這個使用者', code: 'NOT_FOUND' }, 404);
  }

  /**
   * **依對象要求權限**（#464）。掛在 handler 而不是 `mount()` 上，
   * 理由逐字取自裁決：「**route 層讀不到 body 的對象，掛單一權限不是太鬆就是太緊**」。
   *
   * 這支端點原本只有 `ADMIN_ONLY` —— 一個只有 `basic_operations` 的行政
   * 可以替**任何人**產生連結，包含替總管理員產生一條。**登入連結就是帳號。**
   *
   * 對象同時是老師與家長時（`seed.sql` 的 `teacher0005` 就是）**兩個權限都要**：
   * 產不出連結的代價是找另一個管理員，產得出不該產的連結的代價是有人拿到別人的帳號。
   */
  const targetRoles = (roleRows ?? []).map((r: { role: string }) => r.role);
  const callerPermissions = c.get('permissions') ?? [];
  const missing = requiredPermissionsForTarget(targetRoles).filter(
    (needed) => !hasPermission(callerPermissions, needed),
  );

  if (missing.length > 0) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }

  const adminRow = (roleRows ?? []).find((r: { role: string }) => r.role === 'admin') as
    { permissions?: unknown } | undefined;
  const adminTarget = checkLoginLinkAdminTarget({
    callerUserId: c.get('userId'),
    callerPermissions,
    targetUserId: userId,
    targetRoles,
    targetAdminPermissions: Array.isArray(adminRow?.permissions)
      ? (adminRow.permissions as string[])
      : [],
  });
  if (adminTarget === 'owner-self-only') {
    return c.json({ error: '機構擁有者的登入連結只有本人能產生', code: 'OWNER_SELF_ONLY' }, 403);
  }
  if (adminTarget === 'exceeds-own') {
    return c.json({ error: '這個人的權限比你多，無法替他產生連結', code: 'EXCEEDS_OWN' }, 403);
  }

  /**
   * **分校範圍**（#966 A 批）。連結就是帳號，所以鑄的人拿到的是對象看得到的全部 ——
   * 對象看得到的分校必須全部在呼叫者範圍內。少了這層，只管 A 校的管理員替不受限的
   * 管理員鑄一條連結就全拿了。判準在 `login-links/scope.ts`。
   *
   * 不受限的呼叫者不多查；查詢失敗一律拒絕（查不到 ≠ 沒有分校）。
   */
  const callerScope = getCampusScope(c);
  if (callerScope !== null) {
    let reach;
    try {
      reach = await loadTargetReach(supabase, callerOrgId, userId, roleRows ?? []);
    } catch {
      return c.json({ error: '查不出這個人的分校，無法產生連結', code: 'SCOPE_CHECK_FAILED' }, 500);
    }
    if (!reachWithinScope(callerScope, reach)) {
      return c.json(
        { error: '這個人有你管理範圍以外的分校，無法替他產生連結', code: 'OUT_OF_SCOPE' },
        403,
      );
    }
  }

  const email = baUser?.['email'] as string | null;
  if (!email) {
    // ba_user.email 可為 NULL；magic-link 用 email 當識別碼，沒有就產不出來
    return c.json({ error: '這個帳號沒有 email，無法產生連結', code: 'NO_EMAIL' }, 422);
  }

  const url = await mintLoginLinkForRequest(c, email);

  if (!url) {
    return c.json({ error: '產生連結失敗', code: 'LINK_FAILED' }, 422);
  }

  // 明寫 200：不帶狀態碼的話 Hono 會推導成所有宣告狀態的聯集，型別對不起來
  return c.json({ url, expiresInSeconds: 60 * 60 * 24 }, 200);
});

export default app;
