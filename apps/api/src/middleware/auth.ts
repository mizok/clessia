import { createMiddleware } from 'hono/factory';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getAuth } from '../lib/get-auth';
import { createServiceClientFromEnv } from '../lib/supabase';
import { createLatencyProbe } from '../lib/supabase-latency-probe';
import { getCachedIdentity, setCachedIdentity } from '../lib/identity-cache';
import { loadIdentityViaSql, type IdentityRows } from '../lib/identity-sql';
import { isAccountUsable } from './account-status';
import { usableRoleRows } from './usable-roles';
import { hasPermission } from '../lib/permissions';
import { isCampusAllowed, resolveCampusScope } from '../lib/campus-scope';
import { resolveStudentScope } from '../lib/child-scope';
import { createChildDb } from '../lib/child-db';
import { resolveActiveRole } from '../lib/active-role';
import type { AppEnv } from '../index';

export const authMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  const auth = getAuth(c);

  // Get session from request (supports both cookie and Authorization header)
  const session = await auth.api.getSession({
    headers: c.req.raw.headers,
  });

  if (!session) {
    return c.json({ error: 'Unauthorized', code: 'NO_SESSION' }, 401);
  }

  // Create service role client (no RLS - auth is handled at middleware level)
  // ⚠️ **臨時**的延遲探針（2026-09-03 立案，跑一天拿掉）——
  // 統計這個請求打了幾支 supabase 查詢、合計多久、最慢是哪一支。
  // 要回答的是「業務路由要不要改走 pg」，而那個數字從外部量不到。
  const probe = createLatencyProbe();
  const supabase: SupabaseClient = createServiceClientFromEnv(c.env, probe);

  // org 的唯一真相是 `ba_user.orgId`（Better Auth additionalField），不是 `profiles.org_id`。
  //
  // 這裡曾經查 profiles，但 `profiles` 只剩 seed.sql 會寫入 —— 原本自動建列的
  // `handle_new_user()` 觸發器在 Better Auth 遷移（20260222000001）時就被 DROP 了，沒有替代品。
  // 而 staff.ts 與 parents.ts 建立帳號時寫的都是 `ba_user.orgId`。結果是**任何透過 app 建立的
  // 使用者都沒有 profiles 列，每一個請求都會拿到 400 NO_ORG**，等於完全無法使用系統。
  const orgId = (session.user as { orgId?: string | null }).orgId;

  if (!orgId) {
    return c.json({ error: '無法取得組織資訊', code: 'NO_ORG' }, 400);
  }

  // 角色每次請求查表，不從 session 讀。
  //
  // Better Auth 的 session 是登入當下的快照 —— 管理員撤銷某人的 teacher 角色後，
  // 那個人的 session 還在，讀 session 的話他就還是 teacher，權限要等到重新登入才生效。
  //
  // 帳號狀態也在這裡查。這個檢查原本住在 POST /api/login，那支端點隨密碼登入一起被
  // 刪除時**檢查沒有搬家** —— 被停用的家長只要還握著 LINE 綁定就能繼續進系統。
  // 放在這裡的代價是每個請求多一次查詢，但它跟角色查詢平行發，不多一次往返。
  //
  // 結果在 isolate 內快取 IDENTITY_TTL_MS（30 秒）—— 上面「撤銷要立刻生效」因此變成
  // 「最遲 30 秒生效」，上限由 lib/identity-cache.ts 與 auth.spec.ts 守（#1595 P1b）。
  let identity = getCachedIdentity<IdentityRows>(session.user.id);
  if (!identity) {
    // 先走 SQL（Hyperdrive，一次往返、繞過 PostgREST）；失敗或形狀不對就走原本的 REST 三查
    // （見 lib/identity-sql.ts）。兩條路回同一個形狀，下游的授權推導完全相同
    const loaded =
      (auth.pool ? await loadIdentityViaSql(auth.pool, session.user.id, orgId) : null) ??
      (await loadIdentity(supabase, session.user.id, orgId));
    if (!loaded) return c.json({ error: '伺服器錯誤', code: 'SERVER_ERROR' }, 500);
    setCachedIdentity(session.user.id, loaded);
    identity = loaded;
  }
  const { roleRows, staffRows, parentRows, studentRows } = identity;

  // 學生帳號（students.user_id）也是一種身分：學生停用或帳號停用 → status 'inactive' → 登不進來
  const statuses = [...staffRows, ...parentRows, ...studentRows].map(
    (row) => (row as { status: string }).status,
  );

  if (!isAccountUsable(statuses)) {
    return c.json({ error: '帳號已停用，請聯繫管理員', code: 'ACCOUNT_DISABLED' }, 403);
  }

  c.set('userId', session.user.id);
  // #2027 交接要求 session 晚於交接建立；取不到就不設（complete 會 fail-closed 擋下）
  const sessionCreatedAt = (session as { session?: { createdAt?: Date | string } }).session
    ?.createdAt;
  if (sessionCreatedAt) c.set('sessionCreatedAt', new Date(sessionCreatedAt).toISOString());
  c.set('orgId', orgId);
  // 角色跟著身分資料的狀態走（#1846）：staff 停用就沒有老師／管理員身分，parents 停用就沒有家長身分。
  // 每個請求從快取裡的原始列（含 status）重算，停用最遲在下一次快取刷新（30 秒）生效
  const activeRoleRows = usableRoleRows(
    roleRows as Array<{ role: string; permissions?: unknown }>,
    staffRows as Array<{ status: string }>,
    parentRows as Array<{ status: string }>,
    studentRows,
  );
  // 細部權限跟角色一樣**每個請求查表**（經 30 秒快取），不從 session 讀。
  // 一個人可以有多個角色，權限是它們的聯集。
  const permissionsOf = (rows: typeof activeRoleRows) =>
    rows.flatMap((row) =>
      Array.isArray((row as { permissions?: unknown }).permissions)
        ? ((row as { permissions: unknown[] }).permissions as string[])
        : [],
    );
  const allRoles = activeRoleRows.map((row) => row.role as string);
  // 前端目前選定的身分（見 lib/active-role.ts）。找不到或不是這個人的角色之一 → null。
  const activeRole = resolveActiveRole(c.req.header('X-Active-Role'), allRoles);
  c.set('activeRole', activeRole);
  // **選定老師或家長身分 → 這個請求只帶那一個角色的授權**（#2694）：兼管理員的老師在老師端
  // 跟純老師完全同一套範圍，不會因為 roles 裡有 admin 就拿到全校。下游 36 處
  // `roles.includes('admin')` 都從這裡吃到縮過的值。選 admin 或沒帶 header → 不縮。
  // 「我是誰」（/api/me 的身分切換、推播偏好）讀 allRoles／allPermissions。
  const scopedRows =
    activeRole === 'teacher' || activeRole === 'parent' || activeRole === 'student'
      ? activeRoleRows.filter((row) => row.role === activeRole)
      : activeRoleRows;
  const roles = scopedRows.map((row) => row.role as string);
  const permissions = permissionsOf(scopedRows);
  c.set('roles', roles);
  c.set('permissions', permissions);
  c.set('allRoles', allRoles);
  c.set('allPermissions', permissionsOf(activeRoleRows));
  c.set('supabase', supabase);
  const assignedCampusIds = staffRows.flatMap((row) => {
    const links = (row as { staff_campuses?: { campus_id: string }[] | null }).staff_campuses;
    return Array.isArray(links) ? links.map((link) => link.campus_id) : [];
  });
  // /api/me 顯示名稱與生日用（#1595 P2a）。跟授權欄位同一份快取，所以最遲 30 秒才反映修改。
  // `assignedCampusIds` 是下面 campusScope 用的**同一份**，給前端挑預設分校（#1607），不是授權
  c.set('selfRows', {
    staff: (staffRows[0] as { display_name?: string | null; birthday?: string | null }) ?? null,
    parent: (parentRows[0] as { name?: string | null }) ?? null,
    assignedCampusIds,
  });

  // 這個家長看得到哪些學生。`null` = 不是家長身分（不受限）；空陣列 = 是家長但沒有
  // 任何 parent_student_relations（什麼都看不到）。見 lib/child-scope.ts、
  // kb/wiki/architecture/parent-data-scope.md。
  const studentScope = resolveStudentScope({
    roles,
    relatedStudentIds: parentRows.flatMap((row) => {
      const links = (row as { parent_student_relations?: { student_id: string }[] | null })
        .parent_student_relations;
      return Array.isArray(links) ? links.map((link) => link.student_id) : [];
    }),
    ownStudentIds: studentRows.filter((row) => row.status === 'active').map((row) => row.id),
  });
  c.set('studentScope', studentScope);
  // 家長端 route 只拿得到這個，拿不到原始 supabase（見 lib/child-db.ts）。
  c.set('childDb', createChildDb(supabase, studentScope, orgId, auth.pool));

  // 看得到哪些分校。`null` = 不受分校限制（跨分校的管理員，或由更窄的範圍
  // 限制把關的老師與家長）；空陣列 = 一個分校都沒被指派，什麼都看不到。
  c.set(
    'campusScope',
    resolveCampusScope({
      roles: roles,
      permissions: permissions,
      assignedCampusIds,
    }),
  );

  await next();

  // ⚠️ 臨時：**在這裡印，不是讓探針自己猜「平行查詢跑完了沒」** ——
  // 猜的版本會在第一支結束時就印出 `count: 1`。跟 `lib/get-auth.ts` 的池收尾
  // 同一個形狀：收尾要等 response 成形。
  const probeLine = probe.format(`${c.req.method} ${new URL(c.req.url).pathname}`);
  if (probeLine) console.error(probeLine);

  return;
});

/** 身分四查。任何一支失敗回 null（呼叫端回 500），失敗原因印進 log。 */
export async function loadIdentity(
  supabase: SupabaseClient,
  userId: string,
  orgId: string,
): Promise<IdentityRows | null> {
  const [
    { data: roleRows, error: rolesError },
    { data: staffRows, error: staffError },
    { data: parentRows, error: parentError },
    { data: studentRows, error: studentError },
  ] = await Promise.all([
    // `user_roles` 沒有 org_id 欄位：它的 org 由 `ba_user.orgId`（session）決定，一個 user 只屬於一個 org
    supabase.from('user_roles').select('role, permissions').eq('user_id', userId),
    // 分校指派跟著 staff 一起查 —— 授權要在 middleware 層成立（c1），
    // 各路由自己去查的話總有一支會忘記，而忘記的方式是安靜的。
    // display_name、birthday 是給 /api/me 的（#1595 P2a）：順手帶、跟著快取，省它自己再查一次
    supabase
      .from('staff')
      .select('status, display_name, birthday, staff_campuses(campus_id)')
      .eq('user_id', userId)
      // staff／parents 的唯一鍵是 (user_id, org_id)：只用 user_id 的話，同一個人在別的 org 的列
      // （停用狀態、別 org 的分校指派）會被合進來算（#1603，縱深防禦）
      .eq('org_id', orgId),
    // `parent_student_relations` 跟 status 一起查 —— 理由跟 staff_campuses 那行一樣：
    // 授權要在 middleware 層成立（c1），各路由自己查的話總有一支會忘記。
    supabase
      .from('parents')
      .select('status, name, parent_student_relations(student_id)')
      .eq('user_id', userId)
      .eq('org_id', orgId),
    // 學生帳號（v1）：狀態＝學生在籍 AND 帳號沒被停用，形狀跟 identity-sql.ts 那條折成同一份
    supabase
      .from('students')
      .select('id, is_active, account_active')
      .eq('user_id', userId)
      .eq('org_id', orgId),
  ]);

  // **失敗的原因要留下來。** 這三個 error 物件原本讀完就丟 —— 於是這條路只會在正式站
  // 產生一個沒有線索的 500：不知道是哪一支查詢、也不知道錯在什麼。
  // 而它是**每個受保護請求都會跑**的路徑，所以任何一次連線層的抖動都長這個樣子。
  //
  // 回應本身刻意維持原狀（不把 DB 錯誤吐給前端），細節只進 `console.error` ——
  // 那是 `wrangler tail` 看得到的地方。
  const identityFailures = (
    [
      ['user_roles', rolesError],
      ['staff', staffError],
      ['parents', parentError],
      ['students', studentError],
    ] as const
  ).filter(([, error]) => error);

  if (identityFailures.length > 0) {
    console.error(
      '[auth] 身分查詢失敗：' +
        identityFailures
          .map(([table, error]) => `${table}=${(error as { message?: string })?.message ?? error}`)
          .join('; '),
    );
    return null;
  }

  return {
    roleRows: roleRows ?? [],
    staffRows: staffRows ?? [],
    parentRows: parentRows ?? [],
    studentRows: (
      (studentRows ?? []) as Array<{ id: string; is_active: boolean; account_active: boolean }>
    ).map((row) => ({
      id: row.id,
      status: row.is_active && row.account_active ? 'active' : 'inactive',
    })),
  };
}

/**
 * 這個角色能不能呼叫這支 route。
 *
 * **fail-closed**：context 沒有 roles、帳號沒有任何角色、允許清單是空的 —— 一律拒絕。
 * 授權的洞幾乎都長在「不確定的時候放行」上，所以這裡每一種不確定都收斂到拒絕。
 */
export const requireRoles = (...allowed: string[]) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const roles = c.get('roles');

    if (!roles || roles.length === 0 || allowed.length === 0) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }

    if (!roles.some((role) => allowed.includes(role))) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }

    return next();
  });

/**
 * 請求指名分校時，它在不在這個人的範圍內。
 *
 * **掛在全域，不是各路由自己檢查。** `org_id` 之所以可信是因為它沒有例外（c1）；
 * 分校要的是同一種待遇。14 支路由收 `campusId`，靠每一支自己記得檢查的話，
 * 總有一支會忘記 —— 而忘記的方式是安靜的。
 *
 * **越權指名回 403 不是空清單。** 默默回空會讓越權嘗試看起來像「那個分校那天
 * 沒有人」：越權的人不知道自己被擋，被越權的機構也不會發現有人在試。
 *
 * 這一支只看 query string。**寫入時 body 帶的分校由各路由自己驗**
 * （middleware 讀 body 會跟 zod-openapi 的驗證器搶同一個 stream）。
 */
export const campusRequestGuard = createMiddleware<AppEnv>(async (c, next) => {
  const scope = c.get('campusScope');
  if (scope === null) return next();

  const url = new URL(c.req.url);
  // **參數名是這道守衛的盲區。** 它守的是「名字」不是「概念」——`GET /api/academy-exams`
  // 的列表用的是 snake_case 的 `campus_id`（routes/academy-exams.ts:491），
  // 而它會被餵進 `applyCampusFilter` 的 `requested`，**覆蓋**（不是交集）使用者的範圍。
  // 少了 snake_case 這兩個名字，那支端點等於沒有分校隔離。
  const requested = [
    ...url.searchParams.getAll('campusId'),
    ...url.searchParams.getAll('campus_id'),
    // 複數版是逗號分隔的清單
    ...url.searchParams.getAll('campusIds').flatMap((value) => value.split(',')),
    ...url.searchParams.getAll('campus_ids').flatMap((value) => value.split(',')),
  ]
    .map((value) => value.trim())
    .filter(Boolean);

  if (requested.some((campusId) => !isCampusAllowed(scope, campusId))) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  return next();
});

/**
 * 這個**管理員**有沒有某個細部權限（`user_roles.permissions`）。
 *
 * **在金流之前 API 完全沒有這一層** —— `permissions` 只經由 `/api/me` 回給前端，
 * 由 web 的 `permissionGuard` 擋。那是畫面控制不是授權：直接打 API 就繞過去了。
 * 所以「有 manage_finance 才能改價目表」這件事必須在這裡成立，前端那層只是不要
 * 讓人點到一個必然失敗的按鈕。
 *
 * `*` 通吃 —— bootstrap 建的第一個管理員拿的就是它。規則跟 web 的
 * `auth.hasPermission()` 一致，兩邊不同步會變成「畫面看得到、API 打不進去」。
 *
 * **fail-closed**：context 沒有 permissions（例如有人在 authMiddleware 之外掛了它）、
 * 清單是空的 —— 一律拒絕。
 *
 * **同時擁有 admin 與 teacher 的人**：在管理員端（或沒帶 `X-Active-Role`）缺權限一律拒絕；
 * 在老師端 `authMiddleware` 已把這個請求縮成只有 teacher（#2694），這裡就照老師放行、
 * 範圍交給 teacher-scope —— 是他自己選的身分，不是授權偷偷降級。
 *
 * **陣列＝任一**（#1314 D2）：聯絡紀錄是櫃台（`basic_operations`）與學生資料管理者
 * （`manage_students`）都要能記的 —— 而 KB 權限對照裡兩者互不包含（admin01 只有前者、
 * admin03 只有後者），所以不能只寫其中一個。
 */
export const requireAdminPermission = (permission: string | readonly string[]) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const roles = c.get('roles');

    // 沒有角色的一律拒絕，理由同 requireRoles。
    if (!roles || roles.length === 0) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }

    // **不是管理員就不看權限。** 老師的 `permissions` 一律是空陣列
    // （`staff.ts` 的 normalizeAdminPermissions 只對 admin 回非空），所以純粹的
    // permission 檢查會把 `['admin','teacher']` 那些 mount 上的老師全部鎖在門外。
    // 老師的範圍由角色層 + 各路由的 teacher-scope 把關，那是另一套尺。
    if (!roles.includes('admin')) {
      return next();
    }

    const permissions = c.get('permissions');

    const anyOf = typeof permission === 'string' ? [permission] : permission;
    if (!permissions || !anyOf.some((p) => hasPermission(permissions, p))) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }

    return next();
  });

/**
 * 寫入只有管理員能做、而且要有這個權限；讀取不受限制。
 *
 * 跟 `mount()` 那層的 write 權限**刻意不同**：那一層碰到老師會放行（老師的範圍
 * 由 teacher-scope 把關），這一支碰到老師直接拒絕。用在「這件事本來就不是老師的事，
 * 但他讀得到」的路由上 —— 目前是組織設定：老師要讀點名時窗與模式，但不該改得動
 * 自己的補登天數。
 *
 * 見 kb/wiki/architecture/authorization-scope.md 洞 1。
 */
export const writeRequiresAdmin = (permission: string) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') {
      return next();
    }

    const roles = c.get('roles');
    if (!roles || !roles.includes('admin')) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }

    const permissions = c.get('permissions');
    if (!permissions || !hasPermission(permissions, permission)) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }

    return next();
  });

/**
 * 舊的別名。角色已經在 authMiddleware 查好放進 context，這裡不再各自查一次 ——
 * 同一個請求原本會查兩次 user_roles，現在一次。
 */
export const requireAdminMiddleware = requireRoles('admin');
