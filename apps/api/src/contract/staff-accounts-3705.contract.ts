import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { ADVANCED_PERMISSIONS, BASIC_PERMISSIONS, PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';

/**
 * **#3705：高級管理員開、改老師與機台帳號；看全部分校的管理員可以不選分校**（保留類：權限），
 * 對真的本機 PostgREST＋Postgres 跑。
 *
 * - 沒有 `manage_roles`：開老師、機台可以；開或改成管理員 403。
 * - 分校可以空 ⇔ 有「看全部分校」、不是老師的管理員，看改完之後的樣子；三樣都沒變就不問。
 * - 分校範圍受限的人開不出、也改不出「看全部分校、分校空著」的人。
 *
 * 自建機構；帳號走 Better Auth `createUser`、清掉走 `internalAdapter.deleteUser`（c2）。
 */

const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
const DB = process.env['DATABASE_URL'];
if ((!URL || !KEY || !DB) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY／DATABASE_URL',
  );
}
const run = URL && KEY && DB ? describe : describe.skip;

const pool = DB ? new Pool({ connectionString: DB }) : null;
afterAll(() => pool?.end());

const ctx = {
  orgId: '',
  userId: '',
  permissions: [] as string[],
  campusScope: null as string[] | null,
};

const auth = createAuth(
  {
    DATABASE_URL: DB ?? '',
    BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:8787',
    WEB_URL: 'http://localhost:4200',
    ALLOWED_ORIGINS: '',
    LINE_CLIENT_ID: '',
    LINE_CLIENT_SECRET: '',
  } as never,
  () => undefined,
);

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const supabase = createServiceClientFromEnv({
        SUPABASE_URL: URL!,
        SUPABASE_SECRET_KEY: KEY!,
      } as never);
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      set('permissions', ctx.permissions);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', ctx.campusScope);
      set('auth', {
        api: auth.api,
        pool: {
          query: pool!.query.bind(pool),
          connect: pool!.connect.bind(pool),
          end: async () => {},
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('#3705 高級管理員開帳號、看全部分校可以不選分校', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', subject: '' };
  const users: string[] = [];

  const account = async (name: string, roles: Record<string, readonly string[]>) => {
    const { user } = (await auth.api.createUser({
      body: {
        email: `c3705b-${crypto.randomUUID()}@example.com`,
        name,
        data: { orgId: ctx.orgId },
      },
    })) as { user: { id: string } };
    users.push(user.id);
    for (const [role, permissions] of Object.entries(roles)) {
      await q('insert into user_roles (user_id, role, permissions) values ($1, $2, $3::jsonb)', [
        user.id,
        role,
        JSON.stringify(permissions),
      ]);
    }
    return user.id;
  };
  /** 直接寫進資料庫的人員；`campus` 給 false＝沒有分校 */
  const person = async (name: string, roles: Record<string, readonly string[]>, campus = true) => {
    const userId = await account(name, roles);
    const id = await one('insert into staff (org_id, user_id, display_name) values ($1, $2, $3)', [
      ctx.orgId,
      userId,
      name,
    ]);
    if (campus) {
      await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [id, fx.campus]);
    }
    return { id, userId };
  };

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      `/api/staff${path}`,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    const json = (await res.json()) as any;
    if (method === 'POST' && json.data) users.push(json.data.userId);
    return { status: res.status, code: json.code as string | undefined, body: json };
  };
  const email = () => `c3705b-${crypto.randomUUID()}@example.com`;
  const campusesOf = async (id: string) =>
    (await q('select 1 from staff_campuses where staff_id = $1', [id])).length;
  const rolesOf = async (id: string) =>
    (
      await q<{ role: string }>(
        `select ur.role::text from user_roles ur join staff s on s.user_id = ur.user_id
          where s.id = $1 order by 1`,
        [id],
      )
    ).map((r) => r.role);

  /** 高級：沒有 manage_roles */
  const asAdvanced = () => {
    ctx.permissions = [...ADVANCED_PERMISSIONS];
    ctx.campusScope = null;
  };
  /** 機構擁有者 */
  const asOwner = () => {
    ctx.permissions = ['*'];
    ctx.campusScope = null;
  };
  /** 看得到全部分校、有 manage_roles */
  const asFull = () => {
    ctx.permissions = [...PERMISSIONS];
    ctx.campusScope = null;
  };
  /** 有 manage_roles，只管本校 */
  const asScoped = () => {
    ctx.permissions = [...PERMISSIONS];
    ctx.campusScope = [fx.campus];
  };

  beforeAll(async () => {
    ctx.orgId = await one("insert into organizations (name) values ('#3705 契約：開帳號')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [ctx.orgId]);
    ctx.userId = await account('操作的人', { admin: PERMISSIONS });
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    const staffUsers = await q<{ user_id: string }>('select user_id from staff where org_id = $1', [
      ctx.orgId,
    ]);
    for (const sql of [
      'delete from staff_subjects where staff_id in (select id from staff where org_id = $1)',
      'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
      'delete from staff where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
    const { internalAdapter } = await auth.$context;
    for (const id of new Set([...users, ...staffUsers.map((s) => s.user_id)])) {
      await q('delete from user_roles where user_id = $1', [id]);
      await internalAdapter.deleteUser(id);
    }
  }, 120_000);

  // 普通看單筆 403、名單只有老師的精簡欄位：`permission-levels-3705`；進不了人員頁：web `admin-levels.spec.ts`
  it('普通：新增、修改、停用、封存、刪除都 403，什麼都沒動（#3772）', async () => {
    const { id } = await person('林老師', { teacher: [] });
    const now = () =>
      q('select display_name, status::text from staff where org_id = $1 order by id', [ctx.orgId]);
    const before = await now();
    const to = email();
    const tries = [
      () =>
        send('POST', '', {
          displayName: '新老師',
          email: to,
          roles: ['teacher'],
          campusIds: [fx.campus],
          subjectIds: [fx.subject],
        }),
      () => send('PUT', `/${id}`, { displayName: '不該存' }),
      () => send('PATCH', `/${id}/deactivate`),
      () => send('PATCH', `/${id}/archive`),
      () => send('DELETE', `/${id}`),
    ];
    ctx.permissions = [...BASIC_PERMISSIONS];
    ctx.campusScope = null;
    for (const attempt of tries) expect(await attempt()).toMatchObject({ status: 403 });
    expect(await now()).toEqual(before);
    expect(await q('select 1 from ba_user where email = $1', [to])).toHaveLength(0);
    // 同樣的內容換成高級就做得到：擋的是級別，不是內容不合
    asAdvanced();
    expect(await tries[0]!()).toMatchObject({ status: 201 });
    expect(await tries[1]!()).toMatchObject({ status: 200 });
  });

  describe('高級（沒有 manage_roles）', () => {
    it('開老師、開機台都可以', async () => {
      asAdvanced();
      const teacher = await send('POST', '', {
        displayName: '新老師',
        email: email(),
        roles: ['teacher'],
        campusIds: [fx.campus],
        subjectIds: [fx.subject],
      });
      expect([teacher.status, teacher.code]).toEqual([201, undefined]);
      expect(await rolesOf(teacher.body.data.id)).toEqual(['teacher']);
      const kiosk = await send('POST', '', {
        displayName: '門口平板',
        roles: ['kiosk'],
        campusIds: [fx.campus],
      });
      expect([kiosk.status, kiosk.code]).toEqual([201, undefined]);
    });

    it.each([[['admin']], [['admin', 'teacher']]])(
      '開帳號帶 %j → 403，沒有建出來',
      async (roles) => {
        asAdvanced();
        const to = email();
        const res = await send('POST', '', {
          displayName: '新管理員',
          email: to,
          roles,
          campusIds: [fx.campus],
          subjectIds: [fx.subject],
        });
        expect(res).toMatchObject({ status: 403, code: 'FORBIDDEN' });
        expect(await q('select 1 from ba_user where email = $1', [to])).toHaveLength(0);
      },
    );

    it('改老師：帶著原本的角色存檔可以；改成管理員 403、角色沒動', async () => {
      asAdvanced();
      const { id } = await person('林老師', { teacher: [] });
      const saved = await send('PUT', `/${id}`, {
        displayName: '林大文',
        roles: ['teacher'],
        permissions: [],
        campusIds: [fx.campus],
        subjectIds: [fx.subject],
      });
      expect([saved.status, saved.body.data?.displayName]).toEqual([200, '林大文']);
      for (const roles of [['admin'], ['admin', 'teacher']]) {
        expect(await send('PUT', `/${id}`, { roles })).toMatchObject({ status: 403 });
      }
      expect(await rolesOf(id)).toEqual(['teacher']);
    });

    // 普通、高級、全部分校都是同一格 permissions；停用與封存走另外的端點
    it('替管理員選普通或高級、選全部分校、停用管理員：都 403、什麼都沒動；有 manage_roles 就可以', async () => {
      const choices = [
        BASIC_PERMISSIONS,
        ADVANCED_PERMISSIONS,
        [...BASIC_PERMISSIONS, 'all_campuses'],
      ];
      const create = (to: string, permissions: readonly string[]) =>
        send('POST', '', {
          displayName: '新管理員',
          email: to,
          roles: ['admin'],
          permissions,
          campusIds: [fx.campus],
        });
      const start = [...BASIC_PERMISSIONS, 'send_announcements'];
      const { id, userId } = await person('原本的管理員', { admin: start });
      const now = async () => ({
        ...(await q('select permissions from user_roles where user_id = $1', [userId]))[0]!,
        ...(await q('select status::text from staff where id = $1', [id]))[0]!,
      });

      asAdvanced();
      for (const permissions of choices) {
        const to = email();
        expect(await create(to, permissions)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
        expect(await q('select 1 from ba_user where email = $1', [to])).toHaveLength(0);
        expect(await send('PUT', `/${id}`, { permissions })).toMatchObject({
          status: 403,
          code: 'FORBIDDEN',
        });
      }
      for (const [method, path] of [
        ['PATCH', `/${id}/deactivate`],
        ['PATCH', `/${id}/archive`],
        ['DELETE', `/${id}`],
      ] as const) {
        expect(await send(method, path), path).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      }
      expect(await now()).toEqual({ permissions: start, status: 'active' });

      // 同樣的內容換成有 manage_roles 的人做得到：上面擋的是權限，不是內容不合
      asFull();
      for (const permissions of choices) {
        expect(await create(email(), permissions)).toMatchObject({ status: 201 });
        expect(await send('PUT', `/${id}`, { permissions })).toMatchObject({ status: 200 });
        expect(await now()).toEqual({ permissions: [...permissions], status: 'active' });
      }
      expect(await send('PATCH', `/${id}/deactivate`)).toMatchObject({ status: 200 });
      expect(await now()).toMatchObject({ status: 'inactive' });
    });

    it('改機台的名稱與分校可以', async () => {
      asAdvanced();
      const { id } = await person('平板', { kiosk: [] });
      const res = await send('PUT', `/${id}`, { displayName: '後門', campusIds: [fx.campus] });
      expect([res.status, res.body.data?.displayName]).toEqual([200, '後門']);
    });
  });

  describe('管管理員的權限不給任何人（擁有者送也一樣）', () => {
    const WITH = ['basic_operations', 'manage_roles'];

    it('新增管理員帶它 → 403，沒有建出來', async () => {
      asOwner();
      const to = email();
      const res = await send('POST', '', {
        displayName: '新管理員',
        email: to,
        roles: ['admin'],
        permissions: WITH,
        campusIds: [fx.campus],
      });
      expect(res).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect(await q('select 1 from ba_user where email = $1', [to])).toHaveLength(0);
    });

    it('修改時加上它 → 403，權限與姓名都沒動；老師改成管理員時帶也一樣', async () => {
      asOwner();
      const { id } = await person('陳主任', { admin: ['basic_operations'] });
      expect(
        await send('PUT', `/${id}`, { displayName: '不該存', roles: ['admin'], permissions: WITH }),
      ).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect((await send('GET', `/${id}`)).body.data).toMatchObject({
        displayName: '陳主任',
        permissions: ['basic_operations'],
      });
      const teacher = await person('林老師', { teacher: [] });
      expect(
        await send('PUT', `/${teacher.id}`, { roles: ['admin'], permissions: WITH }),
      ).toMatchObject({ status: 403 });
      expect(await rolesOf(teacher.id)).toEqual(['teacher']);
    });

    it('原本就有的：照原樣存可以，拿掉也可以；拿掉之後加不回來', async () => {
      asOwner();
      const { id } = await person('舊主任', { admin: WITH });
      const put = (permissions: string[]) =>
        send('PUT', `/${id}`, { roles: ['admin'], permissions });
      expect((await put(WITH)).status).toBe(200);
      expect((await put(['basic_operations'])).status).toBe(200);
      expect((await put(WITH)).status).toBe(403);
    });
  });

  describe('分校可以空：看全部分校、不是老師的管理員', () => {
    const ALL = ['basic_operations', 'all_campuses'];

    it('新增：可以空；沒有看全部分校、或兼老師的 400', async () => {
      asFull();
      const create = (roles: string[], permissions: string[]) =>
        send('POST', '', {
          displayName: '不選分校',
          email: email(),
          roles,
          permissions,
          campusIds: [],
          subjectIds: [fx.subject],
        });
      const ok = await create(['admin'], ALL);
      expect([ok.status, ok.code]).toEqual([201, undefined]);
      expect(await campusesOf(ok.body.data.id)).toBe(0);
      for (const [roles, permissions] of [
        [['admin'], ['basic_operations']],
        [['admin', 'teacher'], ALL],
        [['teacher'], ALL],
      ] as const) {
        expect(await create([...roles], [...permissions]), `${roles}`).toMatchObject({
          status: 400,
          code: 'CAMPUS_REQUIRED',
        });
      }
    });

    it('修改：給了看全部分校就能清空；清空之後拿掉權限、加老師角色都 400，什麼都沒改', async () => {
      asFull();
      const { id } = await person('陳主任', { admin: ['basic_operations'] });
      expect(await send('PUT', `/${id}`, { campusIds: [] })).toMatchObject({
        status: 400,
        code: 'CAMPUS_REQUIRED',
      });
      expect(await campusesOf(id)).toBe(1);
      const res = await send('PUT', `/${id}`, {
        roles: ['admin'],
        permissions: ALL,
        campusIds: [],
      });
      expect([res.status, res.code]).toEqual([200, undefined]);
      expect(await campusesOf(id)).toBe(0);

      for (const body of [
        { permissions: ['basic_operations'] },
        { permissions: ['basic_operations'], campusIds: [] },
        { roles: ['admin', 'teacher'] },
        { roles: ['teacher'] },
      ]) {
        expect(
          await send('PUT', `/${id}`, { displayName: '不該存', ...body }),
          JSON.stringify(body),
        ).toMatchObject({ status: 400, code: 'CAMPUS_REQUIRED' });
      }
      expect((await send('GET', `/${id}`)).body.data).toMatchObject({
        displayName: '陳主任',
        roles: ['admin'],
        permissions: ALL,
      });
      // 同時選了分校就可以
      expect(
        (await send('PUT', `/${id}`, { permissions: ['basic_operations'], campusIds: [fx.campus] }))
          .status,
      ).toBe(200);
    });

    it('兼老師又看全部的管理員改成只當老師：權限清空，分校還是原本存的那間（#3772）', async () => {
      asOwner();
      const other = await one("insert into campuses (org_id, name) values ($1, '別校')", [
        ctx.orgId,
      ]);
      const { id, userId } = await person('許主任', { admin: ALL, teacher: [] });
      expect((await send('GET', `/${id}`)).body.data.permissions).toEqual(ALL);
      // 表單只送角色：沒有 permissions，分校沒動過也不送
      expect((await send('PUT', `/${id}`, { roles: ['teacher'] })).status).toBe(200);
      expect((await send('GET', `/${id}`)).body.data).toMatchObject({
        roles: ['teacher'],
        permissions: [],
        campusIds: [fx.campus],
      });
      expect(
        await q('select role::text, permissions from user_roles where user_id = $1', [userId]),
      ).toEqual([{ role: 'teacher', permissions: [] }]);
      await q('delete from campuses where id = $1', [other]);
    });

    it('本來就沒有分校的擁有者兼老師：只改姓名電話，帶著原本的角色存得了', async () => {
      asFull();
      const { id, userId } = await person('老闆', { admin: ['*'], teacher: [] }, false);
      const before = ctx.userId;
      ctx.userId = userId; // 擁有者只有本人能改
      try {
        ctx.permissions = ['*'];
        const res = await send('PUT', `/${id}`, {
          displayName: '大老闆',
          phone: '0912000111',
          roles: ['teacher', 'admin'],
          campusIds: [],
          subjectIds: [fx.subject],
        });
        expect([res.status, res.body.data?.displayName]).toEqual([200, '大老闆']);
      } finally {
        ctx.userId = before;
      }
    });

    it('只管本校的管理員：開不出、改不出「看全部分校、分校空著」的人', async () => {
      asScoped();
      const created = await send('POST', '', {
        displayName: '越權',
        email: email(),
        roles: ['admin'],
        permissions: ALL,
        campusIds: [],
      });
      expect(created).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      const plain = await person('本校行政', { admin: ['basic_operations'] });
      expect(await send('PUT', `/${plain.id}`, { permissions: ALL, campusIds: [] })).toMatchObject({
        status: 403,
      });
      // 對方已經有看全部分校、掛在本校：不帶權限、只清空分校也不行
      const wide = await person('總部行政', { admin: ALL });
      expect(await send('PUT', `/${wide.id}`, { campusIds: [] })).toMatchObject({ status: 403 });
      expect([await campusesOf(plain.id), await campusesOf(wide.id)]).toEqual([1, 1]);
    });

    it('分校空的人：列表看得到、點得開、能編輯，不算未指派、算進全部', async () => {
      asFull();
      const counts = async () => (await send('GET', '?pageSize=100')).body;
      const before = await counts();
      const { id } = await person('總部會計', { admin: ALL }, false);
      const after = await counts();
      const pick = (body: any) => body.summary.campusCounts;
      expect(pick(after)).toEqual({ ...pick(before), total: pick(before).total + 1 });
      expect(after.data.find((s: { id: string }) => s.id === id)).toMatchObject({
        campusIds: [],
        campusUnassigned: false,
      });
      const inCampus = (await send('GET', `?campusIds=${fx.campus}&pageSize=100`)).body;
      expect(inCampus.data.some((s: { id: string }) => s.id === id)).toBe(false);
      expect((await send('GET', `/${id}`)).status).toBe(200);
      const saved = await send('PUT', `/${id}`, {
        displayName: '總部會計二',
        roles: ['admin'],
        permissions: ALL,
        campusIds: [],
      });
      expect([saved.status, saved.body.data?.displayName]).toEqual([200, '總部會計二']);
    });
  });
});
