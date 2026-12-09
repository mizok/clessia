import type { SupabaseClient } from '@supabase/supabase-js';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';

/**
 * 學生帳號 v1 ③：行政在學生詳情建立、停用／啟用學生帳號；詳情帶帳號、列表標「有帳號」。
 * Better Auth 的 createUser／removeUser 與登入連結是替身；DB 是會照條件過濾的雙 org 替身。
 */
const authApi = {
  createUser: vi.fn(),
  removeUser: vi.fn(),
};
vi.mock('../lib/get-auth', () => ({ getAuth: () => ({ api: authApi }) }));
const invalidateIdentity = vi.fn();
vi.mock('../lib/identity-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/identity-cache')>()),
  invalidateIdentity: (userId: string) => invalidateIdentity(userId),
}));
// 老師的任課範圍（#1098）不是這裡要守的；這裡只守「非管理員拿不到帳號」
vi.mock('./students/read-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./students/read-scope')>()),
  teacherCannotRead: async () => false,
}));
vi.mock('./login-links/mint', () => ({
  mintLoginLinkForRequest: vi.fn(async () => 'https://login.example/link'),
}));

import studentsRoute from './students';

const A = '00000000-0000-0000-0000-00000000000a';
const B = '00000000-0000-0000-0000-00000000000b';
const SID = '00000000-0000-0000-0000-000000000101';
const OTHER = '00000000-0000-0000-0000-000000000202';
const ENV = { PLACEHOLDER_EMAIL_DOMAIN: 'phone.internal' };

function setup(
  opts: {
    student?: Record<string, unknown>;
    roles?: string[];
    campusScope?: string[] | null;
    baUser?: Record<string, unknown>[];
  } = {},
) {
  const db = createMultiOrgDb({
    students: [
      {
        id: SID,
        org_id: A,
        name: '王小明',
        grade: 'J1',
        schools: null,
        is_active: true,
        user_id: null,
        account_active: true,
        parent_student_relations: [],
        enrollments: [],
        ...opts.student,
      },
      { id: OTHER, org_id: B, name: '別家的', user_id: null, account_active: true },
    ],
    ba_user: opts.baUser ?? [],
    user_roles: [],
    audit_logs: [],
  });
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', A);
    set('userId', 'admin-a');
    set('roles', opts.roles ?? ['admin']);
    set('permissions', ['manage_students']);
    set('campusScope', opts.campusScope ?? null);
    await next();
  });
  app.route('/', studentsRoute as unknown as Hono);
  const send = (method: string, path: string, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      ENV,
    );
  const student = () => db.rows('students').find((r) => r['id'] === SID)!;
  return { db, send, student };
}

beforeEach(() => {
  authApi.createUser.mockReset().mockResolvedValue({ user: { id: 'new-user' } });
  authApi.removeUser.mockReset().mockResolvedValue({});
  invalidateIdentity.mockReset();
});

describe('POST /api/students/:id/account —— 建立學生帳號', () => {
  it('只有手機：佔位 email＋username＝手機、學生角色、連到學生、回登入連結；email 不外露佔位字串', async () => {
    const { db, send, student } = setup();
    const res = await send('POST', `/${SID}/account`, { phone: '0912345678' });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      data: { userId: 'new-user', email: null, phone: '0912345678', active: true },
      loginUrl: 'https://login.example/link',
    });
    expect(authApi.createUser).toHaveBeenCalledWith({
      body: {
        name: '王小明',
        email: '0912345678@phone.internal',
        data: { phone: '0912345678', username: '0912345678' },
      },
      asResponse: false,
    });
    // createUser 刻意不給密碼（Workers CPU）
    expect(authApi.createUser.mock.calls[0]![0].body).not.toHaveProperty('password');
    expect(db.rows('user_roles')).toEqual([
      expect.objectContaining({ user_id: 'new-user', role: 'student', permissions: [] }),
    ]);
    expect(student()['user_id']).toBe('new-user');
  });

  it('有 email：用那個 email、不設 username', async () => {
    const { send } = setup();
    const res = await send('POST', `/${SID}/account`, { email: 'ming@example.com' });
    expect(res.status).toBe(201);
    expect(authApi.createUser.mock.calls[0]![0].body).toEqual({
      name: '王小明',
      email: 'ming@example.com',
      data: {},
    });
  });

  it('email 與手機都沒填 → 400，什麼都沒建', async () => {
    const { send } = setup();
    expect((await send('POST', `/${SID}/account`, {})).status).toBe(400);
    expect(authApi.createUser).not.toHaveBeenCalled();
  });

  it('已經有帳號 → 409 ACCOUNT_EXISTS，不建第二個', async () => {
    const { send } = setup({ student: { user_id: 'old-user' } });
    const res = await send('POST', `/${SID}/account`, { phone: '0912345678' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('ACCOUNT_EXISTS');
    expect(authApi.createUser).not.toHaveBeenCalled();
  });

  it('別 org 的學生 → 404，不建帳號', async () => {
    const { send } = setup();
    expect((await send('POST', `/${OTHER}/account`, { phone: '0912345678' })).status).toBe(404);
    expect(authApi.createUser).not.toHaveBeenCalled();
  });

  it('受限管理員、學生不在範圍內 → 404，不建帳號', async () => {
    const { send } = setup({ campusScope: ['campus-x'] });
    expect((await send('POST', `/${SID}/account`, { phone: '0912345678' })).status).toBe(404);
    expect(authApi.createUser).not.toHaveBeenCalled();
  });

  it('Email 已被使用 → 409 DUPLICATE_EMAIL；手機已被使用 → 409 DUPLICATE_PHONE', async () => {
    const { send } = setup();
    authApi.createUser.mockRejectedValueOnce(new Error('User already registered'));
    const dupEmail = await send('POST', `/${SID}/account`, { email: 'x@example.com' });
    expect([dupEmail.status, ((await dupEmail.json()) as { code: string }).code]).toEqual([
      409,
      'DUPLICATE_EMAIL',
    ]);
    authApi.createUser.mockRejectedValueOnce(new Error('Username is already taken'));
    const dupPhone = await send('POST', `/${SID}/account`, { phone: '0912345678' });
    expect([dupPhone.status, ((await dupPhone.json()) as { code: string }).code]).toEqual([
      409,
      'DUPLICATE_PHONE',
    ]);
  });

  // #2924 S3：Better Auth 實際回的是「User already exists」—— 原本落到 400「建立帳號失敗」，畫面只寫稍後再試
  it('Better Auth「User already exists」→ 409，照實說換一個（填 Email／只填手機各一句）', async () => {
    const { send } = setup();
    authApi.createUser.mockRejectedValueOnce(new Error('User already exists. Use another email.'));
    const byEmail = await send('POST', `/${SID}/account`, { email: 'teacher0005@example.com' });
    expect(byEmail.status).toBe(409);
    expect(await byEmail.json()).toEqual({
      error: '這個 Email 已經有帳號，換一個',
      code: 'DUPLICATE_EMAIL',
    });
    authApi.createUser.mockRejectedValueOnce(new Error('User already exists. Use another email.'));
    const byPhone = await send('POST', `/${SID}/account`, { phone: '0941141139' });
    expect(byPhone.status).toBe(409);
    expect(await byPhone.json()).toEqual({
      error: '這支手機已經有帳號，換一支',
      code: 'DUPLICATE_PHONE',
    });
  });

  it('連到學生那步失敗（別人搶先建好）→ 收掉剛建的帳號與角色，不留孤兒', async () => {
    const { db, send, student } = setup();
    // 兩個行政同時按：createUser 回來之前，學生已經被連上另一個帳號
    authApi.createUser.mockImplementationOnce(async () => {
      await (db.client as SupabaseClient)
        .from('students')
        .update({ user_id: 'someone-else' })
        .eq('id', SID);
      return { user: { id: 'new-user' } };
    });
    const res = await send('POST', `/${SID}/account`, { phone: '0912345678' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('LINK_STUDENT_FAILED');
    expect(student()['user_id']).toBe('someone-else');
    expect(authApi.removeUser).toHaveBeenCalledWith({
      body: { userId: 'new-user' },
      asResponse: false,
    });
    expect(db.rows('user_roles')).toEqual([]);
  });
});

describe('PATCH /api/students/:id/account —— 停用／啟用', () => {
  it('停用：account_active=false；再啟用回 true', async () => {
    const { send, student } = setup({ student: { user_id: 'u-st' } });
    const off = await send('PATCH', `/${SID}/account`, { active: false });
    expect([off.status, await off.json()]).toEqual([200, { data: { active: false } }]);
    expect(student()['account_active']).toBe(false);
    await send('PATCH', `/${SID}/account`, { active: true });
    expect(student()['account_active']).toBe(true);
  });

  it('停用／啟用都清掉這個學生帳號的身分快取（不然快取到期前還登得進來）', async () => {
    const { send } = setup({ student: { user_id: 'u-st' } });
    await send('PATCH', `/${SID}/account`, { active: false });
    expect(invalidateIdentity).toHaveBeenCalledWith('u-st');
    invalidateIdentity.mockClear();
    await send('PATCH', `/${SID}/account`, { active: true });
    expect(invalidateIdentity).toHaveBeenCalledWith('u-st');
  });

  it('受限管理員、學生不在範圍內 → 404，帳號狀態不變、不清快取', async () => {
    const { send, student } = setup({ student: { user_id: 'u-st' }, campusScope: ['campus-x'] });
    expect((await send('PATCH', `/${SID}/account`, { active: false })).status).toBe(404);
    expect(student()['account_active']).toBe(true);
    expect(invalidateIdentity).not.toHaveBeenCalled();
  });

  it('沒有帳號的學生 → 404 NO_ACCOUNT，什麼都沒改', async () => {
    const { send, student } = setup();
    const res = await send('PATCH', `/${SID}/account`, { active: false });
    expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([
      404,
      'NO_ACCOUNT',
    ]);
    expect(student()['account_active']).toBe(true);
  });

  it('別 org 的學生 → 404，什麼都沒改', async () => {
    const { db, send } = setup();
    await (db.client as SupabaseClient).from('students').update({ user_id: 'u-b' }).eq('id', OTHER);
    expect((await send('PATCH', `/${OTHER}/account`, { active: false })).status).toBe(404);
    expect(db.rows('students').find((r) => r['id'] === OTHER)!['account_active']).toBe(true);
  });
});

describe('GET /api/students/:id —— 帳號區塊', () => {
  it('管理員：有帳號帶 email／手機／狀態，佔位 email 不外露', async () => {
    const { send } = setup({
      student: { user_id: 'u-st', account_active: false },
      baUser: [{ id: 'u-st', email: '0912345678@phone.internal', phone: '0912345678' }],
    });
    const res = await send('GET', `/${SID}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { account: unknown } }).data.account).toEqual({
      userId: 'u-st',
      email: null,
      phone: '0912345678',
      active: false,
    });
  });

  it('不是管理員（老師）：不帶帳號 email／手機，account 是 null', async () => {
    const { send } = setup({
      roles: ['teacher'],
      student: { user_id: 'u-st' },
      baUser: [{ id: 'u-st', email: 'st@example.com', phone: '0912345678' }],
    });
    const res = await send('GET', `/${SID}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect((JSON.parse(text) as { data: { account: unknown } }).data.account).toBeNull();
    expect(text).not.toContain('st@example.com');
  });

  it('沒有帳號 → null', async () => {
    const { send } = setup();
    const body = (await (await send('GET', `/${SID}`)).json()) as { data: { account: unknown } };
    expect(body.data.account).toBeNull();
  });
});

describe('PUT /api/students/:id —— 學生停用＝帳號登不進來', () => {
  it('改 isActive 且有帳號：清掉那個帳號的身分快取', async () => {
    const { send } = setup({ student: { user_id: 'u-st' } });
    expect((await send('PUT', `/${SID}`, { isActive: false })).status).toBe(200);
    expect(invalidateIdentity).toHaveBeenCalledWith('u-st');
  });

  it('沒改 isActive：不清快取', async () => {
    const { send } = setup({ student: { user_id: 'u-st' } });
    expect((await send('PUT', `/${SID}`, { notes: '備註' })).status).toBe(200);
    expect(invalidateIdentity).not.toHaveBeenCalled();
  });
});
