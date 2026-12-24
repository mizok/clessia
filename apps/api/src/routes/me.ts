import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../index';
import { resolveDisplayName, updateDisplayName } from '../lib/display-name';
import { getAuth } from '../lib/get-auth';
import { loadMeExtrasViaSql, loadNickname, loadOrgName, type MeExtras } from '../lib/identity-sql';
import childrenRoute from './parent/children';
import attendanceRoute from './parent/attendance';
import gradesRoute from './parent/grades';
import billingRoute from './parent/billing';
import classLogsRoute from './parent/class-logs';
import contactBookRoute from './parent/contact-book';
import { handoffCompleteRoute } from './auth-handoff';
import enrollmentRequestsRoute from './parent/enrollment-requests';
import trialRequestsRoute from './parent/trial-requests';
import sessionsRoute from './parent/sessions';
import catalogRoute from './parent/catalog';
import renewalRoute from './parent/renewal';
import renewalRequestsRoute from './parent/renewal-requests';
import mealsRoute from './parent/meals';
import leavesRoute from './parent/leaves';
import mePushRoute from './me-push';
import meSettingsRoute from './me-settings';
import { inOrg } from '../lib/org-scope';
import { NicknameSchema } from '../lib/validation';
import { closeOwnParentIdentity, linkStaffAsParent } from '../lib/staff-as-parent';
import { logAudit } from '../utils/audit';
import { waitUntilFrom } from '../lib/wait-until';

const MeResponseSchema = z
  .object({
    userId: z.string(),
    orgId: z.string(),
    displayName: z.string(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    birthday: z.string().nullable(),
    /** 對外暱稱（#1665 Q6′）。沒有 staff 身分的人（家長）一律 null */
    nickname: z.string().nullable(),
    roles: z.array(z.string()),
    permissions: z.array(z.string()),
    /** 被指派的分校（`staff_campuses`）。**只給前端挑預設分校**，範圍仍由後端 campusScope 判（c1） */
    assignedCampusIds: z.array(z.string()),
    /** 機構名（頭像選單底部，擁有者 12-12）；三個身分都要，家長讀不到 `/api/org` */
    orgName: z.string().nullable(),
  })
  .openapi('MeResponse');

const PatchMeSchema = z
  .object({
    displayName: z.string().min(1).optional(),
    email: z.string().email().optional(),
    phone: z.string().nullable().optional(),
    birthday: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable()
      .optional(),
    /** 只寫得進有 staff 身分的人自己那一列；家長帶了也不會寫到任何地方 */
    nickname: NicknameSchema.optional(),
  })
  .openapi('PatchMeRequest');

const ErrorSchema = z.object({ error: z.string(), code: z.string() });

const app = new OpenAPIHono<AppEnv>();

/** 純機台帳號（#1127）：有 kiosk、沒有同時是管理員 */
const isKioskOnly = (roles: readonly string[] | undefined) =>
  (roles ?? []).includes('kiosk') && !(roles ?? []).includes('admin');

/** 學生帳號（v1）：選了學生身分，或只有學生身分 */
const isStudentOnly = (roles: readonly string[] | undefined) =>
  (roles ?? []).length > 0 && (roles ?? []).every((r) => r === 'student');

/**
 * #2705：機台要讀自己的身分才進得了掃碼頁，所以掛載層（`index.ts` 的 `ME_ROLES`）放行 kiosk；
 * 但這支 route 底下掛了家長的一整串子路徑與寫入，掛載層分不出方法與路徑，所以在這裡收窄成「只有 GET /」。
 */
app.use('*', async (c, next) => {
  if (
    isKioskOnly(c.get('roles')) &&
    !(c.req.method === 'GET' && /\/api\/me\/?$/.test(c.req.path))
  ) {
    return c.json({ error: '掃碼機台只能讀自己的身分', code: 'FORBIDDEN' }, 403);
  }
  // 學生帳號 v1：個人資料是行政在學生詳情維護的（姓名、聯絡方式），學生不自己改；
  // 「把家長身分加到自己」是教職員用的。家長端子路徑各自判斷（canReadAsFamily／isParentRole）
  if (
    isStudentOnly(c.get('roles')) &&
    ((c.req.method === 'PATCH' && /\/api\/me\/?$/.test(c.req.path)) ||
      /\/api\/me\/parent-identity\/?$/.test(c.req.path))
  ) {
    return c.json({ error: '學生帳號不能修改這項資料', code: 'FORBIDDEN' }, 403);
  }
  return next();
});

// GET /api/me
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Me'],
    summary: '取得目前登入用戶的 profile 和 roles',
    responses: {
      200: {
        description: '成功',
        content: { 'application/json': { schema: MeResponseSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const userId = c.get('userId');
    const orgId = c.get('orgId');

    // 角色、權限、staff／parents 列都是 auth middleware 已經查好的（#1595 P2a）——
    // 這裡原本各查一次，user_roles 那支跟 middleware 完全重複
    const { staff, parent, assignedCampusIds } = c.get('selfRows');
    const kiosk = isKioskOnly(c.get('roles'));
    // 先走 SQL（Hyperdrive，一次往返），失敗或形狀不對就走原本的兩支 REST（見 lib/identity-sql.ts）
    const auth = getAuth(c);
    const viaRest = async (): Promise<MeExtras> => {
      const [u, nickname, orgName] = await Promise.all([
        supabase.from('ba_user').select('name, email, phone').eq('id', userId).single(),
        staff ? loadNickname(supabase, userId, orgId) : null,
        loadOrgName(supabase, orgId),
      ]);
      return {
        baUser: u.data as MeExtras['baUser'],
        nickname,
        orgName,
      };
    };
    const { baUser, nickname, orgName }: MeExtras =
      (auth.pool ? await loadMeExtrasViaSql(auth.pool, userId, orgId) : null) ?? (await viaRest());

    return c.json(
      {
        userId,
        orgId,
        // profiles 不是可靠的來源 —— 見 lib/display-name.ts
        displayName: resolveDisplayName({
          staff,
          parent,
          baUser,
        }),
        // 機台只回身分與分校：email 是系統給的佔位、其餘個資機台沒有也不該帶（#2705）
        email: kiosk ? null : (baUser?.email ?? null),
        phone: kiosk ? null : (baUser?.phone ?? null),
        birthday: kiosk ? null : (staff?.birthday ?? null),
        nickname: staff && !kiosk ? nickname : null,
        // 全部身分，不是選定身分縮過的那份（#2694）：前端靠它決定能切到哪些身分
        roles: c.get('allRoles'),
        permissions: c.get('allPermissions'),
        assignedCampusIds,
        orgName,
      },
      200,
    );
  },
);

// PATCH /api/me
app.openapi(
  createRoute({
    method: 'patch',
    path: '/',
    tags: ['Me'],
    summary: '更新個人資料',
    request: {
      body: { content: { 'application/json': { schema: PatchMeSchema } } },
    },
    responses: {
      200: {
        description: '更新成功',
        content: { 'application/json': { schema: MeResponseSchema } },
      },
      409: {
        description: 'Email 已被使用',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: {
        description: '伺服器錯誤',
        content: { 'application/json': { schema: ErrorSchema } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const body = c.req.valid('json');

    if (body.displayName !== undefined) {
      await updateDisplayName(supabase, orgId, userId, body.displayName);
    }

    if (body.email !== undefined) {
      const { error: emailError } = await supabase
        .from('ba_user')
        .update({ email: body.email })
        .eq('id', userId);
      if (emailError) {
        if (emailError.code === '23505') {
          return c.json({ error: '此 Email 已被使用', code: 'EMAIL_ALREADY_IN_USE' }, 409);
        }
        return c.json({ error: emailError.message, code: 'UPDATE_EMAIL_FAILED' }, 500);
      }
    }

    if (body.phone !== undefined) {
      const { data: baUser } = await supabase
        .from('ba_user')
        .select('email')
        .eq('id', userId)
        .single();

      // **phone 走 Better Auth 的 API（c2 的合規路徑）。**
      // `phone` 是 `auth.ts` 宣告的 additionalField 且 `input: true`，所以
      // `updateUser` 收得下它。這支是「本人改自己」，session headers 拿得到 ——
      // 而 `updateUser` 掛 `sessionMiddleware`，沒有 headers 就走不通
      //（管理員改別人的那兩處因此無法比照，見 constitution-enforcement.md）。
      await getAuth(c).api.updateUser({
        body: { phone: body.phone },
        headers: c.req.raw.headers,
      });

      // **這不是登入帳號的殘留，不要刪 —— 而且它只能直寫。** 沒有 email 的家長
      //（只留電話那種）靠 `ba_user.username` 當唯一性鍵，家長匯入的重複偵測會拿它
      // 比對電話（`routes/parents.ts` 的 `buildPostgrestEq('username', phone)`）。
      //
      // **`username` 沒有 API 路徑**：username plugin 已被刻意移除（`auth.ts`，
      // 它提供的 `/sign-in/username` 也是密碼登入），所以它不是宣告過的
      // additionalField —— 傳給 `updateUser` 會被**靜默丟棄**（`parseInputData`
      // 迭代的是宣告過的 schema，未宣告的 key 連看都不看）。
      // 也就是說「一起塞進上面那個呼叫」不會報錯，只會不寫入。c2 永久豁免。
      // 見 kb/wiki/specs/admin/roles-and-auth.md
      if ((baUser as Record<string, unknown> | null)?.['email'] == null) {
        await supabase.from('ba_user').update({ username: body.phone }).eq('id', userId);
      }
    }

    if (body.birthday !== undefined || body.nickname !== undefined) {
      await inOrg(
        supabase
          .from('staff')
          .update({
            ...(body.birthday === undefined ? {} : { birthday: body.birthday }),
            ...(body.nickname === undefined ? {} : { nickname: body.nickname }),
          })
          .eq('user_id', userId),
        orgId,
      );
    }

    const [rolesResult, staffResult, parentResult, baUserResult] = await Promise.all([
      supabase.from('user_roles').select('role, permissions').eq('user_id', userId),
      supabase.from('staff').select('display_name, birthday').eq('user_id', userId).maybeSingle(),
      supabase.from('parents').select('name').eq('user_id', userId).maybeSingle(),
      supabase.from('ba_user').select('name, email, phone').eq('id', userId).single(),
    ]);

    return c.json(
      {
        userId,
        orgId: c.get('orgId'),
        displayName: resolveDisplayName({
          staff: staffResult.data,
          parent: parentResult.data,
          baUser: baUserResult.data,
        }),
        email: (baUserResult.data?.email as string | null) ?? null,
        phone: (baUserResult.data?.phone as string | null) ?? null,
        birthday: (staffResult.data?.birthday as string | null) ?? null,
        nickname: staffResult.data ? await loadNickname(supabase, userId, orgId) : null,
        roles: (rolesResult.data ?? []).map((r: { role: string }) => r.role),
        permissions: (rolesResult.data ?? []).flatMap((r: { permissions: unknown[] }) =>
          Array.isArray(r.permissions) ? (r.permissions as string[]) : [],
        ),
        // 改個人資料動不到分校指派，沿用 middleware 那份
        assignedCampusIds: c.get('selfRows').assignedCampusIds,
        orgName: await loadOrgName(supabase, orgId),
      },
      200,
    );
  },
);

// POST /api/me/parent-identity —— 教職員自己開啟家長身分（計畫席 12-05，擁有者看過模型圖）
const PARENT_DISABLED_TEXT = '家長身分已被停用，請找櫃台';

const ParentIdentityResponseSchema = z
  .object({ parentId: z.string(), created: z.boolean() })
  .openapi('ParentIdentityResponse');

app.openapi(
  createRoute({
    method: 'post',
    path: '/parent-identity',
    tags: ['Me'],
    summary:
      '把家長身分加到自己的帳號（只限本人；姓名、手機取人員資料，不另收；已是家長就回既有的）',
    responses: {
      200: {
        description: '已經是家長，回既有的家長資料',
        content: { 'application/json': { schema: ParentIdentityResponseSchema } },
      },
      201: {
        description: '已建立家長資料並加上家長角色',
        content: { 'application/json': { schema: ParentIdentityResponseSchema } },
      },
      400: {
        description: '沒有人員資料，或人員資料沒有手機',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '家長身分被管理員停用（PARENT_DISABLED），本人開不回來',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    // 只限本人：不收任何 body，對象永遠是登入者
    const userId = c.get('userId');

    const existingParent = async () =>
      (
        await supabase
          .from('parents')
          .select('id, status')
          .eq('org_id', orgId)
          .eq('user_id', userId)
          .maybeSingle()
      ).data as { id: string; status: string } | null;

    const existing = await existingParent();
    // 停用是管理員的決定，本人開不回來；原本照回成功，但角色每個請求看 status，其實切不過去（#3278）
    if (existing && existing.status !== 'active') {
      return c.json({ error: PARENT_DISABLED_TEXT, code: 'PARENT_DISABLED' }, 409);
    }
    if (existing) return c.json({ parentId: existing.id, created: false }, 200);

    // 人員資料：本機構的 staff 列（管理員、老師才有；家長、機台沒有）。手機存在帳號上（ba_user.phone，
    // 人員頁改手機時同步寫那裡，staff 沒有 phone 欄）—— 家長的手機是比對報名與通知的鍵，一人一支，不另填
    const [{ data: staff }, { data: baUser }] = await Promise.all([
      supabase
        .from('staff')
        .select('display_name')
        .eq('org_id', orgId)
        .eq('user_id', userId)
        .maybeSingle(),
      supabase.from('ba_user').select('name, phone').eq('id', userId).single(),
    ]);
    if (!staff || !(baUser?.phone as string | null)) {
      return c.json(
        { error: '人員資料還沒有手機，先到個人設定補上', code: 'STAFF_PHONE_REQUIRED' },
        400,
      );
    }
    const name = resolveDisplayName({ staff, baUser }) || '家長'; // ponytail: parents.name NOT NULL，兩處都空才走到

    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '開啟家長身分失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    // 同 #1844「把教職員設為家長」：一個交易建 parents 列＋加 parent 角色。孩子之後由櫃檯掛
    const out = await linkStaffAsParent(pool, {
      orgId,
      userId,
      name,
      notes: null,
      studentIds: [],
      scope: null,
    }).catch((err: unknown) => {
      console.error('[me] 開啟家長身分失敗:', err);
      return null;
    });
    if (!out) return c.json({ error: '開啟家長身分失敗', code: 'LINK_PARENT_FAILED' }, 500);
    if (out.status !== 'done') {
      // 只可能是 already-parent（沒有孩子要驗）：兩個請求同時送出，後到的撞唯一鍵 → 回先到的那筆
      const raced = await existingParent();
      if (raced) return c.json({ parentId: raced.id, created: false }, 200);
      return c.json({ error: '開啟家長身分失敗', code: 'LINK_PARENT_FAILED' }, 500);
    }

    const parentId = out.parent['id'] as string;
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'parent',
        resourceId: parentId,
        resourceName: name,
        action: 'create',
        details: { selfParentIdentity: true },
      },
      waitUntilFrom(c),
    );
    return c.json({ parentId, created: true }, 201);
  },
);

// GET /api/me/parent-identity —— 頭像選單「關閉家長身分」能不能按（#3278）
app.openapi(
  createRoute({
    method: 'get',
    path: '/parent-identity',
    tags: ['Me'],
    summary: '自己的家長身分有沒有掛孩子（有就不能自己關）',
    responses: {
      200: {
        description: '成功；不是家長時 hasChildren 是 false',
        content: { 'application/json': { schema: z.object({ hasChildren: z.boolean() }) } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { data, error } = await c
      .get('supabase')
      .from('parents')
      .select('parent_student_relations(count)')
      .eq('org_id', c.get('orgId'))
      .eq('user_id', c.get('userId'))
      .maybeSingle();
    if (error) return c.json({ error: '讀取家長身分失敗', code: 'DB_ERROR' }, 500);
    const children = (data as { parent_student_relations: Array<{ count: number }> } | null)
      ?.parent_student_relations[0]?.count;
    return c.json({ hasChildren: (children ?? 0) > 0 }, 200);
  },
);

// DELETE /api/me/parent-identity —— 本人關閉家長身分（擁有者 12-24 走查六 R16，#3278）
app.openapi(
  createRoute({
    method: 'delete',
    path: '/parent-identity',
    tags: ['Me'],
    summary: '關閉自己的家長身分（只限本人、沒掛孩子；之後可以自己再開）',
    responses: {
      200: {
        description: '已關閉',
        content: { 'application/json': { schema: z.object({ success: z.boolean() }) } },
      },
      403: {
        description: '還掛著孩子（HAS_CHILDREN）／只有家長這個身分（ONLY_IDENTITY）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: {
        description: '不是家長（NOT_PARENT）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      409: {
        description: '家長身分被管理員停用（PARENT_DISABLED）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '關閉家長身分失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const out = await closeOwnParentIdentity(pool, { orgId, userId }).catch((err: unknown) => {
      console.error('[me] 關閉家長身分失敗:', err);
      return null;
    });
    if (!out) return c.json({ error: '關閉家長身分失敗', code: 'CLOSE_PARENT_FAILED' }, 500);
    switch (out.status) {
      case 'not-parent':
        return c.json({ error: '你還沒有家長身分', code: 'NOT_PARENT' }, 404);
      case 'disabled':
        return c.json({ error: PARENT_DISABLED_TEXT, code: 'PARENT_DISABLED' }, 409);
      case 'has-children':
        return c.json({ error: '有掛孩子，請找櫃台處理', code: 'HAS_CHILDREN' }, 403);
      case 'only-identity':
        return c.json({ error: '這個帳號只有家長身分，請找櫃台處理', code: 'ONLY_IDENTITY' }, 403);
    }
    logAudit(
      c.get('supabase'),
      {
        orgId,
        userId,
        resourceType: 'parent',
        resourceId: out.parentId,
        resourceName: out.name,
        action: 'delete',
        details: { selfParentIdentity: true },
      },
      waitUntilFrom(c),
    );
    return c.json({ success: true }, 200);
  },
);

// 推播訂閱與通知偏好（#1659）：/push-config、/push-subscriptions、/notification-preferences
app.route('/', mePushRoute);
app.route('/', meSettingsRoute);
app.route('/children', childrenRoute);
app.route('/attendance', attendanceRoute);
app.route('/grades', gradesRoute);
app.route('/renewal-preview', renewalRoute);
app.route('/renewal-requests', renewalRequestsRoute);
app.route('/meals', mealsRoute);
app.route('/billing', billingRoute);
app.route('/class-logs', classLogsRoute);
// #2027：Safari 那邊登入完成後標記 PWA 的外部登入交接（任何角色）
app.route('/auth-handoff', handoffCompleteRoute);
app.route('/contact-book', contactBookRoute);
app.route('/enrollment-requests', enrollmentRequestsRoute);
app.route('/trial-requests', trialRequestsRoute);
app.route('/sessions', sessionsRoute);
app.route('/catalog', catalogRoute);
app.route('/leaves', leavesRoute);

export default app;
