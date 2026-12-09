import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';

import type { SupabaseClient } from '@supabase/supabase-js';

import type { AppEnv } from '../../index';
import { getCampusScope } from '../../lib/campus-scope';
import { getAuth } from '../../lib/get-auth';
import { invalidateIdentity } from '../../lib/identity-cache';
import { findInOrg } from '../../lib/org-scope';
import { DbUuidSchema } from '../../lib/validation';
import { waitUntilFrom } from '../../lib/wait-until';
import { logAudit } from '../../utils/audit';
import { mintLoginLinkForRequest } from '../login-links/mint';
import {
  generatePlaceholderEmail,
  isDuplicateEmailError,
  isDuplicateUsernameError,
} from '../parents';
import { outOfCampusScope } from './read-scope';

/**
 * 學生帳號 v1 ③（kb/wiki/rules/student-account-rules.md）：行政在學生詳情建立、停用／啟用。
 * 重發連結不在這裡 —— 走 `POST /api/login-links`（login-links/permission.ts 對 student 要 manage_students）。
 *
 * 寫入權限由 mount 的 `write: 'manage_students'` 把關；分校範圍同學生的其他單筆寫入（`outOfCampusScope`，範圍外＝404）。
 * 建帳號照 `parents.ts` 那段：createUser **不給密碼**（scrypt 會撞爆 Workers 的 CPU）、ba_user.orgId、
 * user_roles student、students.user_id；任何一步失敗就 removeUser 收掉，不留孤兒帳號。
 */

export const StudentAccountSchema = z
  .object({
    userId: z.string(),
    /** 只有手機時 ba_user 的 email 是佔位字串，不外露（同家長） */
    email: z.string().nullable(),
    phone: z.string().nullable(),
    /** `students.account_active`。學生本身停用時一樣登不進來（身分查詢兩者 AND） */
    active: z.boolean(),
  })
  .openapi('StudentAccount');

const CreateAccountSchema = z
  .object({
    email: z.email().optional(),
    phone: z.string().min(1).max(20).optional(),
  })
  .refine((b) => !!b.email || !!b.phone, { message: '請填 Email 或手機' })
  .openapi('CreateStudentAccount');

const ErrorSchema = z.object({ error: z.string(), code: z.string() });
const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

/** 學生詳情帶的帳號區塊；沒有帳號 → null。ba_user 讀不到要讓呼叫端回錯，不能當成沒有帳號 */
export async function loadStudentAccount(
  supabase: SupabaseClient,
  row: Record<string, unknown>,
  placeholderDomain: string | undefined,
): Promise<{ account: z.infer<typeof StudentAccountSchema> | null; error: unknown }> {
  const userId = row['user_id'] as string | null;
  if (!userId) return { account: null, error: null };
  const { data, error } = await supabase
    .from('ba_user')
    .select('email, phone')
    .eq('id', userId)
    .maybeSingle();
  if (error) return { account: null, error };
  const email = (data?.['email'] as string | null) ?? null;
  return {
    account: {
      userId,
      email: email?.endsWith(`@${placeholderDomain ?? 'phone.internal'}`) ? null : email,
      phone: (data?.['phone'] as string | null) ?? null,
      active: row['account_active'] !== false,
    },
    error: null,
  };
}

const app = new OpenAPIHono<AppEnv>();

// POST /api/students/:id/account
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/account',
    tags: ['Students'],
    summary: '建立學生帳號（回一次性登入連結）',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: { content: { 'application/json': { schema: CreateAccountSchema } } },
    },
    responses: {
      201: json(
        z.object({ data: StudentAccountSchema, loginUrl: z.string().nullable() }),
        '已建立',
      ),
      400: json(ErrorSchema, '建立失敗'),
      404: json(ErrorSchema, '學生不存在'),
      409: json(ErrorSchema, '已有帳號，或 Email／手機已被使用'),
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    const student = await findInOrg(supabase, 'students', orgId, id, 'id, name, user_id');
    if (!student || (await outOfCampusScope(supabase, orgId, id, getCampusScope(c)))) {
      return c.json({ error: '學生不存在', code: 'STUDENT_NOT_FOUND' }, 404);
    }
    if (student['user_id']) {
      return c.json({ error: '這位學生已經有帳號', code: 'ACCOUNT_EXISTS' }, 409);
    }

    const auth = getAuth(c);
    const isPhoneOnly = !body.email;
    const authEmail =
      body.email ?? generatePlaceholderEmail(body.phone!, c.env.PLACEHOLDER_EMAIL_DOMAIN);
    let userId: string;
    try {
      const created = await (auth.api as any).createUser({
        body: {
          name: student['name'] as string,
          email: authEmail,
          data: {
            ...(body.phone ? { phone: body.phone } : {}),
            ...(isPhoneOnly ? { username: body.phone } : {}),
          },
        },
        asResponse: false,
      });
      userId = created.user.id;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isDuplicateEmailError(msg)) {
        return c.json({ error: 'Email 已被使用', code: 'DUPLICATE_EMAIL' }, 409);
      }
      if (isDuplicateUsernameError(msg)) {
        return c.json({ error: '此手機已被使用', code: 'DUPLICATE_PHONE' }, 409);
      }
      // Better Auth 撞到既有 email 回「User already exists」（#2924 S3）。只填手機時 email 是手機產生的佔位，
      // 撞到＝這支手機已經有帳號（帶 email 時不設 username，所以這句只會是 email 撞）
      if (/user already exists/i.test(msg)) {
        return isPhoneOnly
          ? c.json({ error: '這支手機已經有帳號，換一支', code: 'DUPLICATE_PHONE' }, 409)
          : c.json({ error: '這個 Email 已經有帳號，換一個', code: 'DUPLICATE_EMAIL' }, 409);
      }
      console.error('[students/account] 建立帳號失敗（非預期）:', error);
      return c.json({ error: '建立帳號失敗', code: 'CREATE_AUTH_USER_FAILED' }, 400);
    }

    const fail = async (code: string) => {
      // 角色列先清（FK 指 ba_user），再收帳號
      await supabase.from('user_roles').delete().eq('user_id', userId);
      try {
        await auth.api.removeUser({ body: { userId }, asResponse: false });
      } catch (rollbackError) {
        console.error(`[students/account] rollback 失敗，孤兒 ba_user=${userId}:`, rollbackError);
      }
      return c.json({ error: '建立帳號失敗', code }, 400);
    };

    const { error: orgError } = await supabase.from('ba_user').update({ orgId }).eq('id', userId);
    if (orgError) return fail('UPDATE_USER_ORG_FAILED');

    const { error: roleError } = await supabase
      .from('user_roles')
      .insert({ user_id: userId, role: 'student', permissions: [] });
    if (roleError) return fail('CREATE_STUDENT_ROLE_FAILED');

    // `user_id is null` 一起當條件：兩個行政同時按，後到的那個不會蓋掉先建好的帳號
    const { data: linked, error: linkError } = await supabase
      .from('students')
      .update({ user_id: userId, account_active: true })
      .eq('id', id)
      .eq('org_id', orgId)
      .is('user_id', null)
      .select('id')
      .maybeSingle();
    if (linkError || !linked) return fail('LINK_STUDENT_FAILED');

    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'student',
        resourceId: id,
        resourceName: student['name'] as string,
        action: 'create',
        details: { account: 'created' },
      },
      waitUntilFrom(c),
    );

    return c.json(
      {
        data: { userId, email: body.email ?? null, phone: body.phone ?? null, active: true },
        loginUrl: await mintLoginLinkForRequest(c, authEmail),
      },
      201,
    );
  },
);

// PATCH /api/students/:id/account —— 停用／啟用
app.openapi(
  createRoute({
    method: 'patch',
    path: '/{id}/account',
    tags: ['Students'],
    summary: '停用或啟用學生帳號',
    request: {
      params: z.object({ id: DbUuidSchema }),
      body: {
        content: { 'application/json': { schema: z.object({ active: z.boolean() }) } },
      },
    },
    responses: {
      200: json(z.object({ data: z.object({ active: z.boolean() }) }), '已更新'),
      404: json(ErrorSchema, '學生不存在或沒有帳號'),
      500: json(ErrorSchema, '更新失敗'),
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');
    const { active } = c.req.valid('json');

    if (await outOfCampusScope(supabase, orgId, id, getCampusScope(c))) {
      return c.json({ error: '學生不存在', code: 'STUDENT_NOT_FOUND' }, 404);
    }
    const { data, error } = await supabase
      .from('students')
      .update({ account_active: active })
      .eq('id', id)
      .eq('org_id', orgId)
      .not('user_id', 'is', null)
      .select('id, name, user_id')
      .maybeSingle();
    if (error) return c.json({ error: '更新失敗', code: 'DB_ERROR' }, 500);
    if (!data) return c.json({ error: '這位學生沒有帳號', code: 'NO_ACCOUNT' }, 404);

    // 只清得到當下這個 isolate：其他 isolate 最遲 30 秒（lib/identity-cache.ts）
    invalidateIdentity(data['user_id'] as string);
    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'student',
        resourceId: id,
        resourceName: data['name'] as string,
        action: 'update',
        details: { accountActive: active },
      },
      waitUntilFrom(c),
    );
    return c.json({ data: { active } }, 200);
  },
);

export default app;
