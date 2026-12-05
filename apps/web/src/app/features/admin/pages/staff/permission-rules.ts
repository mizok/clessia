import type { Permission, Staff } from '@core/staff.service';

/**
 * 人員權限 UI 的「為什麼不能改」（#1314 ST3／ST8）。**判準是 API 的那一組，這裡只是提早說明**：
 * `apps/api/src/lib/role-assignment.ts`（改自己、`manage_roles`、只能發自己有的）與
 * `lib/campus-scope.ts` 的 `grantsWiderThanScope`、`routes/staff.ts` 的 OWNER_IMMUTABLE（機構擁有者，
 * 判準是 API 回的 `isOwner`）。API 仍是唯一的關卡，畫面放行的照樣可能被擋。
 */
export interface Requester {
  readonly isSelf: boolean;
  /** 我有沒有這個權限（`*` 算全部） */
  readonly has: (permission: string) => boolean;
}

/** 機構擁有者的權限、狀態：誰都不能改，含他本人（12-05） */
export const OWNER_LOCK = '機構擁有者的權限不能修改，任何人都一樣（包括他自己）。';

/** 一整張權限都不能改的原因；`null`＝可以改 */
export function permissionLock(
  me: Requester,
  target: Pick<Staff, 'permissions' | 'isOwner'>,
): string | null {
  if (target.isOwner) return OWNER_LOCK;
  if (me.isSelf) {
    return '這是你自己的帳號。任何人都不能改自己的權限，要調整請另一位有「角色管理」權限的人處理。';
  }
  if (!me.has('manage_roles')) {
    return '你沒有「角色管理」權限，只能查看。要調整請找有這個權限的人。';
  }
  // grantsWiderThanScope 看的是整份送出的清單：對方已有跨分校時，原樣送回也會被擋
  // （`*` 只有擁有者有，上面已經擋掉）
  if (!me.has('all_campuses') && target.permissions.includes('all_campuses')) {
    return '他有「跨分校」權限，而你的範圍受分校限制，不能改他的權限。';
  }
  return null;
}

/** 這一項不能「勾上」的原因（取消照樣可以）；`null`＝可以勾 */
export function cannotGrant(me: Requester, permission: Permission): string | null {
  if (!me.has(permission)) return '你沒有這個權限，不能發給別人';
  return null;
}

/**
 * 編輯表單的角色勾選框（`checkSelfAssignment`、OWNER_IMMUTABLE）：機構擁有者的管理員角色誰都不能動，
 * 他的老師角色只有他本人能加減（計畫席 12-05）；其他人改自己時角色都不能動；
 * 沒有 `manage_roles` 不能改別人的角色。
 */
export function roleLock(
  me: Requester,
  role: 'admin' | 'teacher',
  targetIsOwner: boolean,
): string | null {
  if (targetIsOwner) {
    if (role === 'admin') return '機構擁有者的管理員角色不能拿掉';
    if (!me.isSelf) return '機構擁有者的角色只有他本人能調整';
    return null;
  }
  if (me.isSelf) {
    if (role === 'admin') return '不能加上或拿掉自己的管理員角色';
    return '自己的角色要請另一位有「角色管理」權限的人調整';
  }
  if (!me.has('manage_roles')) return '你沒有「角色管理」權限，角色只能查看';
  return null;
}
