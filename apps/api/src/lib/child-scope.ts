/**
 * 一個家長（或學生本人，學生帳號 v1）看得到哪些學生。三層授權維度的第三層（org → 分校 → 學生），
 * 形狀照抄 `campus-scope.ts` —— 見 kb/wiki/architecture/parent-data-scope.md。
 */

/**
 * `null` = **不是家長身分**，不受這層限制（跟 `CampusScope` 對管理員的約定一致）。
 *
 * 空陣列 = **是家長，但 `parent_student_relations` 一筆都沒有** —— 什麼都看不到，
 * 不是「不受限」。**這兩者的差別是這層最容易寫錯的地方**：把 `[]` 當成 `null`
 * 處理，等於讓沒綁小孩的家長看到全部。
 */
export type StudentScope = readonly string[] | null;

export interface StudentScopeInput {
  readonly roles: readonly string[];
  /** 這個人在 `parent_student_relations` 裡關聯到的 student id */
  readonly relatedStudentIds: readonly string[];
  /** 學生帳號：`students.user_id` 是這個人的那一列（最多一列，UNIQUE），只算 active 的 */
  readonly ownStudentIds: readonly string[];
}

/**
 * 學生是家長的退化情形（parent-data-scope.md 擴充節）：scope 只含自己。
 * 同一個人同時有 parent 與 student 角色（建帳號時擋，不該發生）→ 以家長那份為準、**不合併**：
 * 合併等於讓兩份身分互相加寬。選了學生身分（X-Active-Role）時 roles 只剩 student，走第二條。
 */
export function resolveStudentScope(input: StudentScopeInput): StudentScope {
  if (input.roles.includes('parent')) return input.relatedStudentIds;
  if (input.roles.includes('student')) return input.ownStudentIds;
  return null;
}

/**
 * 家長端「單一孩子」端點（出缺席／成績／繳費）的指名檢查。**必須指名**，
 * 不像 `isCampusAllowed` 那樣「沒指名就放行」——這三支端點的 `childId` 是
 * 必填 query 參數（一次只看一個孩子，不是全部混在一起，見
 * kb/wiki/architecture/parent-read-endpoints.md）。
 *
 * **跟 `isCampusAllowed` 刻意不同的地方**：`scope === null` 在這裡回 `false`，
 * 不是「不受限」。`isCampusAllowed` 的 `null` 代表「這個角色沒有分校限制」是
 * 合法狀態；這裡的 `null` 代表「這個人根本不是家長」，對這三支端點來說
 * 那是異常狀態，fail-closed 是正解，不是放行。
 */
export function isChildAllowed(scope: StudentScope, childId: string): boolean {
  return scope !== null && scope.includes(childId);
}

/**
 * 家長端**唯讀**頁的身分判斷（學生帳號 v1）：家長，或學生本人。
 * 範圍不在這裡決定 —— 讀什麼一律走 `childDb`，它已經綁好 `studentScope`（學生＝[自己]）。
 */
export function canReadAsFamily(roles: readonly string[] | undefined): boolean {
  return (roles ?? []).includes('parent') || (roles ?? []).includes('student');
}

/**
 * 家長端**寫入、錢、申請**：只有家長（擁有者 12-07 裁 Q2／Q4／Q5：請假、繳費、餐費、報名／試聽／續課申請、
 * 聯絡簿簽收都是家長的事，學生只看）。刻意跟 `canReadAsFamily` 分成兩支具名函式：
 * 新增一支家長端 route 時要選一個，選的那一刻就是在決定學生能不能用。
 */
export function isParentRole(roles: readonly string[] | undefined): boolean {
  return (roles ?? []).includes('parent');
}
