import type { Context } from 'hono';
import type { AppEnv } from '../../index';
import { getCampusScope } from '../../lib/campus-scope';
import { hasPermission } from '../../lib/permissions';
import { checkLoginLinkAdminTarget, requiredPermissionsForTarget } from './permission';
import { loadTargetReach, reachWithinScope } from './scope';

export type ActingAsVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 403 | 500;
      readonly code: string;
      readonly error: string;
    };

/**
 * **呼叫者能不能替這個人產生登入連結**（#464、#966 A 批、#3705）。
 *
 * Email 是登入連結認的帳號識別，`PUT /api/parents/:id` 改別人的 Email 時也走這支（#3705）。照順序：
 *
 * 1. **依對象要求權限**（`requiredPermissionsForTarget`）：家長／學生 `manage_students`、
 *    老師／機台 `manage_staff`、管理員 `manage_roles`，兼兩種角色就兩個都要。掛在這裡而不是
 *    `mount()` 上，理由逐字取自裁決：「route 層讀不到 body 的對象，掛單一權限不是太鬆就是太緊」。
 * 2. **擁有者只有本人；對象的權限不能比呼叫者多**（`checkLoginLinkAdminTarget`）。
 * 3. **分校範圍**：對象看得到的分校必須全部在呼叫者範圍內（子集，不是交集）。
 *    不受限的呼叫者不多查；查詢失敗一律拒絕（查不到 ≠ 沒有分校）。
 *
 * `roleRows` 是對象全部的 `user_roles`（含 permissions）；查詢失敗由呼叫端先擋，不能傳空陣列進來。
 */
export async function authorizeActingAs(
  c: Context<AppEnv>,
  targetUserId: string,
  roleRows: ReadonlyArray<{ role: string; permissions?: unknown }>,
): Promise<ActingAsVerdict> {
  const targetRoles = roleRows.map((r) => r.role);
  const callerPermissions = c.get('permissions') ?? [];
  const missing = requiredPermissionsForTarget(targetRoles).filter(
    (needed) => !hasPermission(callerPermissions, needed),
  );
  if (missing.length > 0) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: '權限不足' };
  }

  const adminPermissions = roleRows.find((r) => r.role === 'admin')?.permissions;
  const adminTarget = checkLoginLinkAdminTarget({
    callerUserId: c.get('userId'),
    callerPermissions,
    targetUserId,
    targetRoles,
    targetAdminPermissions: Array.isArray(adminPermissions) ? (adminPermissions as string[]) : [],
  });
  if (adminTarget === 'owner-self-only') {
    return {
      ok: false,
      status: 403,
      code: 'OWNER_SELF_ONLY',
      error: '機構擁有者的帳號只有本人能處理',
    };
  }
  if (adminTarget === 'exceeds-own') {
    return {
      ok: false,
      status: 403,
      code: 'EXCEEDS_OWN',
      error: '這個人的權限比你多，無法替他處理帳號',
    };
  }

  const callerScope = getCampusScope(c);
  if (callerScope !== null) {
    let reach;
    try {
      reach = await loadTargetReach(c.get('supabase'), c.get('orgId'), targetUserId, roleRows);
    } catch {
      return {
        ok: false,
        status: 500,
        code: 'SCOPE_CHECK_FAILED',
        error: '查不出這個人的分校，無法處理',
      };
    }
    if (!reachWithinScope(callerScope, reach)) {
      return {
        ok: false,
        status: 403,
        code: 'OUT_OF_SCOPE',
        error: '這個人有你管理範圍以外的分校，無法替他處理帳號',
      };
    }
  }
  return { ok: true };
}
