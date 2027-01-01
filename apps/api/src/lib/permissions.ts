/**
 * 細部權限的唯一詞彙表（`user_roles.permissions` 的值）。
 *
 * **這裡是清單的家，不是 `routes/staff.ts`。** 它原本長在那支路由的 zod schema 裡，
 * 於是「有哪些權限」跟「怎麼建員工」綁在一起 —— 而問「這個權限有沒有真的擋住什麼」
 * 的人不會去那裡找。
 *
 * 每一個值都必須至少被 `index.ts` 的一個 `mount()` 使用，由 harness gate 守
 * （見 kb/wiki/architecture/authorization-scope.md 的洞 2）。**沒有 mount 用到的權限
 * 等於只擋前端，直接打 API 就繞過去了。**
 */
export const PERMISSIONS = [
  'basic_operations',
  'manage_courses',
  'manage_students',
  'manage_finance',
  'manage_staff',
  'manage_roles',
  'manage_org_settings',
  'view_reports',
  // 跨分校。**沒有它的管理員只看得到 `staff_campuses` 指派給他的分校** ——
  // 用明確的權限宣告，而不是「沒有指派列就看得到全部」那種 fail-open 的讀法。
  'all_campuses',
  // 發布公告（#1686）。只擋 POST /api/announcements（路由上的 writeRequiresAdmin），
  // 讀取與標已讀不受影響 —— 沒有它的管理員照樣看得到已發布的公告。
  'send_announcements',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/**
 * 管理員只分兩級（#3705，擁有者 12-31）：`basic`＝普通、高級都有；`advanced`＝只有高級；
 * `owner`＝兩級都不含：看全部分校只有擁有者能給；管管理員（`manage_roles`）誰都給不出去（`role-assignment.ts`）。
 * 用 `Record` 是為了**漏標就編譯不過** —— 新增權限時一定要決定它屬於哪一級。級別不另存，用這兩組值比對。
 */
export const PERMISSION_LEVEL: Record<Permission, 'basic' | 'advanced' | 'owner'> = {
  basic_operations: 'basic',
  manage_courses: 'advanced',
  manage_students: 'advanced',
  manage_finance: 'advanced',
  manage_staff: 'advanced',
  manage_roles: 'owner',
  manage_org_settings: 'advanced',
  view_reports: 'advanced',
  all_campuses: 'owner',
  send_announcements: 'advanced',
};

/** 「普通」給的那一組 */
export const BASIC_PERMISSIONS: readonly Permission[] = PERMISSIONS.filter(
  (p) => PERMISSION_LEVEL[p] === 'basic',
);
/** 「高級」給的那一組（含普通的） */
export const ADVANCED_PERMISSIONS: readonly Permission[] = PERMISSIONS.filter(
  (p) => PERMISSION_LEVEL[p] !== 'owner',
);

/** `*` 通吃 —— bootstrap 建的第一個管理員拿的就是它。 */
export const WILDCARD_PERMISSION = '*';

export function hasPermission(held: readonly string[], required: string): boolean {
  return held.some((p) => p === required || p === WILDCARD_PERMISSION);
}

/**
 * **機構擁有者**（擁有者 2026-12-05 裁定）：admin 角色且權限含 `*` 的那一位。每個機構最多一位
 * （DB trigger `user_roles_single_org_owner` 守），只有開站腳本寫得出 `*`，API 一律拒收。
 * 他的 admin 角色與權限任何人都不能改（含本人）；別人也不能改他的其他角色、狀態，不能封存他。
 * 本人可以加或拿掉自己的老師角色（小補習班老闆常帶課，計畫席 12-05）。
 *
 * ponytail: 沒有「轉移擁有者」—— 要轉移時加一支只有擁有者本人能呼叫的端點，在同一個
 * transaction 裡把 `*` 從舊的拿掉、給新的（trigger 看的是交易當下，順序要先拿後給）。
 */
export function isOwner(roles: readonly string[], permissions: readonly string[]): boolean {
  return roles.includes('admin') && permissions.includes(WILDCARD_PERMISSION);
}
