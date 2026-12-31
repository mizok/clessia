import { hasPermission, isOwner, type Permission } from '../../lib/permissions';

/**
 * 替某個對象產生登入連結，需要哪些權限（#464）。
 *
 * **登入連結就是憑證** —— 拿到就能登入。這支端點原本只有 `ADMIN_ONLY` 的角色檢查，
 * 於是一個只有 `basic_operations` 的行政可以替**任何人**產生連結，包含總管理員。
 *
 * 計畫席的裁決是**依對象分**：家長 → `manage_students`、職員 → `manage_staff`。
 * 規則住在這裡而不是 `mount()` 上，理由逐字是「**route 層讀不到 body 的對象，
 * 掛單一權限不是太鬆就是太緊**」。
 */
export function requiredPermissionsForTarget(targetRoles: readonly string[]): Permission[] {
  const required = new Set<Permission>();

  // 學生帳號 v1 ③：學生帳號在學生詳情建立，重發連結跟建立同一個門檻
  if (targetRoles.includes('parent') || targetRoles.includes('student')) {
    required.add('manage_students');
  }
  // kiosk（#1127）：機台帳號在人員頁建立，重鑄登入 QR 跟建立同一個門檻
  if (targetRoles.includes('teacher') || targetRoles.includes('kiosk')) {
    required.add('manage_staff');
  }
  // 管理員帳號是擁有者在管的事（#3705）：跟開帳號、改權限同一個門檻。
  // 擁有者只有本人、對象的權限不能比呼叫者多，這兩條要看權限內容，在 handler 判（`checkLoginLinkAdminTarget`）
  if (targetRoles.includes('admin')) {
    required.add('manage_roles');
  }

  /**
   * **不認得的角色（含空陣列）不能回空陣列。**
   *
   * 呼叫端會用「每一項都有」來判斷，而空集合對 `every()` 恆真 —— 那是 fail-open，
   * 在一支產生憑證的端點上是最不能接受的失效方向。
   *
   * 回一個現有詞彙裡最嚴的那個（`manage_roles` 是「能調整他人權限」），
   * 等於「除非你本來就能提權，否則這條路走不通」。**不新造權限名**（裁決的原則）。
   */
  if (required.size === 0) {
    required.add('manage_roles');
  }

  return [...required];
}

/**
 * 對象是管理員時另外兩條（#3705）：
 * - 對象是擁有者 → 只有本人，有 `manage_roles` 也不行。
 * - 對象的權限不能比呼叫者多 —— 連結就是帳號，產得出來就等於拿到對方的權限
 *   （跟 `role-assignment.ts` 的「權限只能給自己有的」同一條）。
 *
 * `targetAdminPermissions` 是對象 admin 那一列的 permissions。產自己的連結不擋。
 */
export function checkLoginLinkAdminTarget(input: {
  readonly callerUserId: string;
  readonly callerPermissions: readonly string[];
  readonly targetUserId: string;
  readonly targetRoles: readonly string[];
  readonly targetAdminPermissions: readonly string[];
}): 'ok' | 'owner-self-only' | 'exceeds-own' {
  if (!input.targetRoles.includes('admin') || input.targetUserId === input.callerUserId) {
    return 'ok';
  }
  if (isOwner(input.targetRoles, input.targetAdminPermissions)) return 'owner-self-only';
  const beyond = input.targetAdminPermissions.some(
    (permission) => !hasPermission(input.callerPermissions, permission),
  );
  return beyond ? 'exceeds-own' : 'ok';
}
