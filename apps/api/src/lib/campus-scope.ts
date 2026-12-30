import { hasPermission, WILDCARD_PERMISSION } from './permissions';

/**
 * 取用 `campusScope` 時只需要 `c.get`，**刻意不收整個 `Context<AppEnv>`** ——
 * `AppEnv` 住在 `index.ts`，而 `index.ts` import 這個檔。型別匯入雖然會被抹除、
 * 不產生 runtime 循環，但結構型別讓這支函式連那個依賴都不需要
 *（`lib/wait-until.ts` 收 `Context` 是因為它真的要 `executionCtx`）。
 */
interface CampusScopeCarrier {
  get(key: 'campusScope'): CampusScope | undefined;
}

/**
 * 一個使用者看得到哪些分校。
 *
 * **`org_id` 之所以可信，是因為它沒有例外（憲法 c1）。分校要的是同一種待遇。**
 * 在單一功能裡自己做一層分校過濾，會得到一個守得住的畫面和其餘全部守不住的畫面，
 * 而使用者無從分辨哪些是哪些 —— 那比全都不守更糟，它讓人相信系統有隔離。
 *
 * 見 kb/wiki/architecture/authorization-scope.md 洞 5。
 */

/**
 * `null` = **不受分校限制**，兩種來源：
 *
 * - 管理員有 `all_campuses`（或 `*`）—— 真的跨分校
 * - 不是管理員 —— 老師由 teacher-scope 限制（只碰自己任課的班，那比分校更窄），
 *   家長由自己的孩子限制。**對他們套分校範圍沒有增加安全性，只會把沒有
 *   `staff_campuses` 列的老師整個鎖死。**
 *
 * 空陣列 = 這個管理員一個分校都沒被指派 → 看不到任何東西（fail-closed）。
 */
export type CampusScope = readonly string[] | null;

export interface CampusScopeInput {
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  /** 這個人在 `staff_campuses` 裡的分校 id */
  readonly assignedCampusIds: readonly string[];
}

export function resolveCampusScope(input: CampusScopeInput): CampusScope {
  // #1127：掃碼機台綁一個分校 —— 下面那條「非管理員不受限」對它是全開，要先攔
  if (input.roles.includes('kiosk') && !input.roles.includes('admin')) {
    return input.assignedCampusIds;
  }
  if (!input.roles.includes('admin')) return null;
  if (hasPermission(input.permissions, 'all_campuses')) return null;

  return input.assignedCampusIds;
}

/**
 * 人員「還沒指派分校」（#3651，反方席 12-30 審過）：沒有分校列，而且**不是**「看得到全部分校的管理員」。
 * 看得到全部分校＝管理員、不是老師、{@link resolveCampusScope} 回 `null`（有 `all_campuses` 或 `*`，擁有者也是）。
 *
 * - **老師照算**：排課要老師有那一間的分校列，有跨分校權限也沒有例外（擁有者兼老師也是紅字）。
 * - **不能只看 `resolveCampusScope` 回 null**：純老師也回 null（老師另由任課的班限制），那樣沒分校的老師全會變成「不用指派」。
 * - 掃碼機台不是管理員 → 照算。
 *
 * 人員列上的 `campusUnassigned` 與分校人數的「未指派」都問這一支，web 不自己判權限。
 */
export function staffCampusUnassigned(p: {
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly campusIds: readonly string[];
}): boolean {
  if (p.campusIds.length > 0) return false;
  const seesAllCampuses =
    p.roles.includes('admin') &&
    !p.roles.includes('teacher') &&
    resolveCampusScope({ roles: p.roles, permissions: p.permissions, assignedCampusIds: [] }) ===
      null;
  return !seesAllCampuses;
}

export class CampusScopeMissingError extends Error {
  readonly code = 'CAMPUS_SCOPE_MISSING';

  constructor() {
    // **訊息要說得出為什麼。** 「沒有分校範圍」會讓人去查資料；
    // 「這支路由沒有經過 authMiddleware」直接指到原因。
    super('campusScope 未設定 —— 這支路由沒有經過 authMiddleware');
    this.name = 'CampusScopeMissingError';
  }
}

/**
 * 這個請求的分校範圍。**`campusScope` 是取用分校範圍的唯一入口**（harness gate
 * A20 禁止其他地方裸用 `c.get('campusScope')`）。
 *
 * ## 缺席是錯誤狀態，不是一種範圍
 *
 * | 值 | 意思 |
 * | --- | --- |
 * | `null` | 這個角色不受分校限制（跨分校的管理員；或老師與家長 —— 他們由更窄的範圍把關） |
 * | `[]` | 是管理員但一個分校都沒被指派，什麼都看不到（fail-closed） |
 * | **缺席** | **`authMiddleware` 沒跑過** |
 *
 * **缺席時丟，不是回 `[]`。** 三個理由：
 *
 * 1. **那不是一種範圍，是程式錯誤。** 能走到這裡而 scope 缺席，只可能是
 *    「一支讀分校範圍、但沒經過 `mount()` 的路由」—— `mount()` 掛的
 *    `requireRoles` 對缺席的 `roles` 已經 403（`middleware/auth.ts:173`）。
 * 2. **回 `[]` 對老師與家長是錯的方向。** 他們的合法值是 `null`；給 `[]` 會讓他們
 *    看到空的，而**那看起來像資料 bug 不像設定 bug**，於是有人會去查資料。
 * 3. **默默回空正是本檔 `isCampusAllowed` 檔頭反對的行為。** 同構的理由：
 *    默默回空會讓「middleware 沒掛」看起來像「那個分校今天沒資料」。
 *
 * 丟出去之後由全域 `app.onError` 記錄（`method` + `path` + 訊息，`wrangler tail`
 * 看得到），回應本身不吐細節。**那不是一個沒有線索的 500。**
 *
 * ## ⚠️ 今天沒有產線路徑會走到這裡 —— 而那正是它要存在的理由
 *
 * `authMiddleware` 走到底一定會 set（它之前的每個提前 return 都是錯誤回應），
 * 而所有讀取點都在 `mount()` 底下、被 `requireRoles` 順便蓋住。
 *
 * > **一個被守住的洞，跟一個被別的東西順便蓋住的洞，在「今天沒事」上長得一模一樣。**
 *
 * 那道守衛守的是「你有沒有角色」，不是這件事 —— 它變動時（某支端點刻意允許匿名、
 * 或用別的 guard 取代 `mount()`）這個洞會無聲打開。見 issue #515。
 */
export function getCampusScope(c: CampusScopeCarrier): CampusScope {
  const scope = c.get('campusScope');
  if (scope === undefined) throw new CampusScopeMissingError();

  return scope;
}

/**
 * 請求指名某個分校時，它在不在允許範圍內。
 *
 * **不在就要 403，不是默默回空陣列** —— 默默回空會讓越權嘗試看起來像
 * 「那個分校那天沒有人」，越權的人不知道自己被擋，被越權的人也不會發現。
 */
export function isCampusAllowed(
  scope: CampusScope | undefined,
  campusId: string | undefined | null,
): boolean {
  // **缺席一律拒絕**，跟 `getCampusScope` 同一個判準：那不是一種範圍，是
  // `authMiddleware` 沒跑。這裡不丟例外是因為呼叫端要的是一個布林值來回 403 ——
  // 而 403 對「middleware 沒掛」也是對的答案（比默默放行安全）。
  // ⚠️ `daily-checkins.ts` 的 body 守衛走的是這一支、**不經過 `getCampusScope`**，
  // 所以兩個入口都要各自 fail-closed。
  if (scope === undefined) return false;
  if (!campusId) return true;
  if (scope === null) return true;

  return scope.includes(campusId);
}

/**
 * 清單版的 `isCampusAllowed` —— 指派多個分校時（`staff.campusIds`）每一個都要在範圍內。
 *
 * **一個都不能超出**：只要有一個範圍外的就整批拒絕，不是默默過濾掉它。默默過濾會讓
 * 呼叫端以為指派成功了，而少掉的那個分校沒有人會發現。
 */
export function campusIdsWithinScope(
  scope: CampusScope,
  campusIds: readonly string[] | undefined | null,
): boolean {
  if (!campusIds) return true;

  return campusIds.every((campusId) => isCampusAllowed(scope, campusId));
}

/**
 * 這次查詢實際要用的分校清單。
 *
 * - 沒有範圍限制且請求沒指定 → `null`（不加條件）
 * - 請求指定了、而且落在範圍內 → 就那一個（縮小，正常路徑）
 * - 有範圍限制、請求沒指定 → 他被指派的全部
 * - **請求指定了範圍外的分校 → 空清單**（見下）
 *
 * ## 兩層防線的分工：守衛負責大聲，這裡負責保底
 *
 * **越權指名的正常結局是 403，不是這裡的空清單。** 那道 403 由
 * `middleware/auth.ts` 的 `campusRequestGuard` 給，理由寫在 `isCampusAllowed`
 * 的檔頭：默默回空會讓越權嘗試看起來像「那個分校那天沒有人」，越權的人不知道
 * 自己被擋，被越權的人也不會發現。**那個立場沒有改變。**
 *
 * 但那道守衛是**白名單**：它列舉參數名（`campusId` / `campus_id` / 複數版），
 * 而白名單擋不住還沒被列舉的名字 —— 2026-09-06 的 `academy-exams` 就是這樣漏的
 * （它的參數叫 snake_case 的 `campus_id`，而守衛當時只認 camelCase）。
 *
 * 所以這裡取**交集**而不是讓 `requested` 覆蓋 `scope`：**萬一將來又有一個沒被
 * 列舉的名字漏進來，最壞情況是拿不到別人的資料，而不是拿得到。**
 *
 * > **走到空清單這條路本身是一個 bug 的徵兆** —— 它代表有一個載體繞過了守衛。
 * > 使用者看到的「查無資料」不是這裡的設計意圖，是兜底啟動了。
 *
 * 空清單會讓呼叫端下出 `.in(col, [])`。**那確實是零筆，不是「沒有條件」**
 * ——本機 PostgREST 實測（2026-09-06）：
 *
 * ```
 * GET /rest/v1/campuses?select=id           → Content-Range: 0-10/11
 * GET /rest/v1/campuses?select=id&id=in.()  → 200, Content-Range: * /0, body []
 * supabase-js .in('id', [])                 → count 0, error none
 * ```
 *
 * 這個前提原本只有設計註解、沒有量測，而**「一個分校都沒被指派」的 fail-closed
 * 從第一天就靠它**。
 */
export function campusFilterIds(
  scope: CampusScope,
  requested: string | undefined | null,
): readonly string[] | null {
  if (!requested) return scope;
  // 不受分校限制的管理員指定單一分校 —— 這是正常的篩選，不是縮限。
  //
  // **`== null` 是刻意的鬆比較**：型別上 `CampusScope` 是 `readonly string[] | null`，
  // 但 context 沒有掛 `authMiddleware` 時 `c.get('campusScope')` 會是 `undefined`
  //（測試裡的精簡 app 就是這樣）。舊版的 `if (requested) return [requested]` 根本沒碰
  // `scope`，所以那個情況一直被當成「不受限」；這裡維持同樣的行為，**不趁機改語意** ——
  // 「context 沒有 campusScope 時該不該 fail-closed」是另一個問題，見 #503 系列的回報。
  if (scope == null) return [requested];

  // 交集：指名只能縮小範圍，撐不大它
  return scope.includes(requested) ? [requested] : [];
}

/**
 * 人的頁面（人員、家長、學生、申請）的分校 chip（12-05 擁有者裁定）：**多選，加一顆「未指派」**。
 *
 * - `campusIds`：同 {@link campusFilterIds} 的意思（`null`＝不篩、空陣列＝零筆）。
 *   沒勾任何分校 → 範圍本身；勾了 → **跟範圍取交集**（指名只能縮小，同單選版）。
 * - `unassigned`：連「一間分校都沒有」的人一起列。**只給不受分校限制的人**：受限管理員的範圍裡
 *   沒有沒分校的人（單筆讀本來就 403），他也沒有那顆 chip。
 * - 只勾「未指派」→ `campusIds` 是空陣列＋`unassigned`：只列沒分校的人。
 *   受限者只勾未指派 → 空陣列＋false＝零筆（他的範圍裡沒有這種人），不是退回他的全部。
 */
export function campusSelection(
  scope: CampusScope,
  requested: readonly string[],
  includeUnassigned: boolean,
): { campusIds: readonly string[] | null; unassigned: boolean } {
  const unassigned = includeUnassigned && scope === null;
  if (requested.length === 0) return { campusIds: includeUnassigned ? [] : scope, unassigned };
  // `== null` 同 campusFilterIds：精簡測試 app 沒掛 authMiddleware 時是 undefined
  const campusIds = scope == null ? [...requested] : requested.filter((id) => scope.includes(id));

  return { campusIds, unassigned };
}

/**
 * 在記憶體裡篩的清單（申請頁：範圍本來就在 JS 層濾）套分校 chip：這一筆留不留。
 * `campusIds` 是這一筆所屬的分校（沒有＝未指派）；`sel` 是 {@link campusSelection} 的結果。
 * 範圍由呼叫端先濾過，這裡只管 chip。
 */
export function inCampusSelection(
  campusIds: readonly string[],
  sel: { campusIds: readonly string[] | null; unassigned: boolean },
): boolean {
  const picked = sel.campusIds;
  if (picked === null) return true;
  if (campusIds.length === 0) return sel.unassigned;
  return campusIds.some((id) => picked.includes(id));
}

/** 分校 chip 上的人數（{@link campusChipCounts}） */
export interface CampusCounts {
  /** 「全部」：範圍內的人（不受限者含沒分校的人） */
  readonly total: number;
  /** 「未指派」：沒有任何分校、而且該指派的人（人員見 {@link staffCampusUnassigned}）；受限者沒有這顆 chip → `null` */
  readonly unassigned: number | null;
  /** 各分校的人數，**只有範圍內的分校**；一個人跨兩間就兩邊各算一次。鍵依 id 排序（兩條路逐字相同） */
  readonly byCampus: Record<string, number>;
}

/**
 * 每個人的分校清單 → chip 人數。範圍在這裡套：範圍外的分校不出現、只在範圍外的人不算。
 * 呼叫端給的是「本機構、要算的那些人」（不受其他篩選影響），一人一列。
 */
export function campusChipCounts(
  rows: ReadonlyArray<{
    readonly campusIds: readonly string[];
    /**
     * 沒分校時算不算「未指派」（人員頁才給，#3651）：看得到全部分校的管理員不算，但仍算進 `total`。
     * **不濾人**：有分校的照樣算進各校人數。沒給＝算（家長、學生、申請照舊）。
     */
    readonly unassigned?: boolean;
  }>,
  scope: CampusScope,
): CampusCounts {
  const counts = new Map<string, number>();
  let total = 0;
  let unassigned = 0;
  for (const row of rows) {
    if (row.campusIds.length === 0) {
      if (scope != null) continue;
      if (row.unassigned ?? true) unassigned++;
      total++;
      continue;
    }
    const ids = scope == null ? row.campusIds : row.campusIds.filter((id) => scope.includes(id));
    if (ids.length === 0) continue;
    total++;
    for (const id of new Set(ids)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const byCampus = Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

  return { total, unassigned: scope == null ? unassigned : null, byCampus };
}

/**
 * 這次查詢會不會實際下分校條件。
 *
 * **給過濾巢狀欄位的呼叫端用**（`classes.campus_id`、`events.campus_id` 這種）：
 * PostgREST 的巢狀過濾預設走 left join，條件不成立的列不會被排除、只會把關聯變成
 * null 留在結果裡 —— 所以 select 必須配 `!inner`，**而且「要不要 inner」與
 * 「有沒有下條件」必須是同一個判準**。
 *
 * #815 漏的正是這件事：select 那邊問的是「使用者有沒有傳 `campusId`」，
 * 條件這邊問的是 scope，兩邊在「只被指派一個分校的管理員不帶參數」時分岔 ——
 * 於是條件下去了、join 卻是 left，該被排除的列全部留著。
 * **兩處問同一支函式，就不會再分岔。**
 */
export function filtersCampus(scope: CampusScope, requested?: string | null): boolean {
  return campusFilterIds(scope, requested) !== null;
}

/**
 * 把分校範圍套到一個查詢上。**各路由的呼叫端只有一行，因為漏掉一行就是一個洞。**
 *
 * `column` 各路由不同（`campus_id` / `classes.campus_id` / `events.campus_id`），
 * 所以由呼叫端給 —— 那是這支 helper 唯一需要判斷的地方，其餘（要不要加條件、
 * 加哪些 id）一律在這裡決定。
 *
 * 呼叫端**不必先驗 `requested` 合不合法** —— 全域的 `campusRequestGuard` 已經擋掉
 * 範圍外的指名（403）。這裡拿到的 `requested` 一定是允許的。
 */
export function applyCampusFilter<T extends { in(column: string, values: string[]): T }>(
  query: T,
  column: string,
  scope: CampusScope,
  requested?: string | null,
): T {
  const ids = campusFilterIds(scope, requested);

  return ids ? query.in(column, [...ids]) : query;
}

/**
 * 受限的呼叫者要發出 `all_campuses` —— **等於發出一個不受分校限制的帳號，一律不行**（#966 A 批）。
 *
 * `checkRoleAssignment` 只擋「改自己」與「沒有 manage_roles」，不看發出去的權限有多大；
 * 而建帳號的回應會附上新帳號的登入連結，所以只管 A 校的管理員建一個 `all_campuses`
 * 的管理員，下一秒就不受限了。`campusIdsWithinScope` 守的是 `campusIds` 這個載體，
 * 這支守 permission 這個載體。
 */
export function grantsWiderThanScope(
  scope: CampusScope,
  grantedPermissions: readonly string[] | undefined,
): boolean {
  // `*` 涵蓋 all_campuses（#1829 起 PUT 收得到 `*`）
  return (
    scope !== null &&
    (grantedPermissions ?? []).some((p) => p === 'all_campuses' || p === WILDCARD_PERMISSION)
  );
}
