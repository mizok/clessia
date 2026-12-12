import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import type { AppEnv } from '../index';
import meRoute from './me';

/**
 * #1595 P2a：GET /api/me 原本自己查 5 支（其中 user_roles 跟 auth middleware 完全重複，
 * staff／parents 也是 middleware 剛查過的那幾列）。現在角色、權限、staff／parents
 * 都從 middleware 放進 context 的值拿，只剩 ba_user 一支（#1839 起不查 profiles）。
 */
describe('GET /api/me —— 查詢次數（#1595 P2a）', () => {
  /** `staffNickname`：'missing' 模擬欄位還沒套上（PostgREST 回 42703） */
  function fakeSupabase(queried: string[], staffNickname: string | null | 'missing' = '王老師') {
    return {
      from(table: string) {
        queried.push(table);
        const row =
          table === 'ba_user'
            ? { name: 'ba 名', email: 'a@example.com', phone: '0912' }
            : table === 'organizations'
              ? { name: '晨曦文理補習班' }
              : table === 'staff' && staffNickname !== 'missing'
                ? { nickname: staffNickname }
                : null;
        const error =
          table === 'staff' && staffNickname === 'missing'
            ? { code: '42703', message: 'column staff.nickname does not exist' }
            : null;
        const builder: Record<string, unknown> = {};
        Object.assign(builder, {
          select: () => builder,
          eq: () => builder,
          maybeSingle: () => Promise.resolve({ data: error ? null : row, error }),
          single: () => Promise.resolve({ data: row, error: null }),
        });
        return builder;
      },
    };
  }

  function appWith(
    queried: string[],
    selfRows: AppEnv['Variables']['selfRows'],
    staffNickname?: string | null | 'missing',
  ) {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('userId', 'u1');
      c.set('orgId', 'o1');
      // 在老師端打 /api/me：middleware 已把授權縮成老師（#2694），但身分切換要看全部
      c.set('roles', ['teacher']);
      c.set('permissions', []);
      c.set('allRoles', ['admin', 'teacher']);
      c.set('allPermissions', ['manage_students']);
      c.set('selfRows', selfRows);
      c.set('supabase', fakeSupabase(queried, staffNickname) as never);
      c.set('auth', {} as never); // 沒有 pool → 走 REST 那條（SQL 那條由 identity-sql spec 守）
      await next();
    });
    app.route('/api/me', meRoute);
    return app;
  }

  // REST 退路：有 staff 身分時多查自己的暱稱（#1665；正式站走 ME_EXTRAS_SQL，仍是一次往返）
  it('只查 ba_user（＋人員的 staff.nickname）；角色、權限（全部身分，不是選定身分縮過的，#2694）、名稱、生日來自 middleware；不查 profiles（#1839）', async () => {
    const queried: string[] = [];
    const res = await appWith(queried, {
      staff: { display_name: '王主任', birthday: '1990-01-02' },
      parent: null,
      assignedCampusIds: [],
    }).request('/api/me');

    expect(res.status).toBe(200);
    expect(queried.sort()).toEqual(['ba_user', 'organizations', 'staff']);
    expect(await res.json()).toMatchObject({
      displayName: '王主任',
      birthday: '1990-01-02',
      nickname: '王老師',
      email: 'a@example.com',
      phone: '0912',
      roles: ['admin', 'teacher'],
      permissions: ['manage_students'],
      // 頭像選單底部（擁有者 12-12）：家長讀不到 /api/org，跟著 /api/me 帶
      orgName: '晨曦文理補習班',
    });
  });

  it('家長：名稱用 parents.name；沒有 staff 列時生日是 null', async () => {
    const res = await appWith([], {
      staff: null,
      parent: { name: '林媽媽' },
      assignedCampusIds: [],
    }).request('/api/me');
    expect(await res.json()).toMatchObject({
      displayName: '林媽媽',
      birthday: null,
      nickname: null,
    });
  });

  // #1607：前端挑預設分校用。值就是 middleware 算 campusScope 的那份，不另查
  it('assignedCampusIds 原樣回 middleware 的值，不多查任何表', async () => {
    const queried: string[] = [];
    const res = await appWith(queried, {
      staff: { display_name: '王主任' },
      parent: null,
      assignedCampusIds: ['c2', 'c1'],
    }).request('/api/me');
    expect(queried.sort()).toEqual(['ba_user', 'organizations', 'staff']);
    expect(await res.json()).toMatchObject({ assignedCampusIds: ['c2', 'c1'] });
  });

  // 計畫席 10-16 裁：暱稱壞掉只能壞暱稱，/api/me 不能 500
  it('staff.nickname 欄位還沒套上（查詢回錯）：照樣 200，nickname 是 null，其他欄位照常', async () => {
    const res = await appWith(
      [],
      {
        staff: { display_name: '王主任', birthday: '1990-01-02' },
        parent: null,
        assignedCampusIds: [],
      },
      'missing',
    ).request('/api/me');

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      displayName: '王主任',
      birthday: '1990-01-02',
      nickname: null,
      email: 'a@example.com',
    });
  });

  it('家長（沒有 staff 列）不查 staff，nickname 是 null', async () => {
    const queried: string[] = [];
    await appWith(queried, {
      staff: null,
      parent: { name: '林媽媽' },
      assignedCampusIds: [],
    }).request('/api/me');
    expect(queried).not.toContain('staff');
  });
});

// #2705：機台（純 kiosk）要讀得到自己的身分，但只有身分與分校；route 底下的其他東西一律不開
describe('/api/me —— 掃碼機台（#2705）', () => {
  const selfRows = {
    staff: { display_name: '門口掃碼機台', birthday: '1990-01-02' },
    parent: null,
    assignedCampusIds: ['c1'],
  };
  const kioskApp = (roles = ['kiosk']) => {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('userId', 'u1');
      c.set('orgId', 'o1');
      c.set('roles', roles);
      c.set('permissions', []);
      c.set('allRoles', roles);
      c.set('allPermissions', []);
      c.set('selfRows', selfRows);
      c.set('supabase', {
        from: () => {
          const b: Record<string, unknown> = {};
          Object.assign(b, {
            select: () => b,
            eq: () => b,
            maybeSingle: () => Promise.resolve({ data: { nickname: '暱' }, error: null }),
            single: () =>
              Promise.resolve({
                data: { name: 'n', email: 'kiosk-x@p.internal', phone: '09' },
                error: null,
              }),
          });
          return b;
        },
      } as never);
      c.set('auth', {} as never);
      await next();
    });
    app.route('/api/me', meRoute);
    return app;
  };

  it('GET 200：只回身分與分校，email／phone／birthday／nickname 一律 null', async () => {
    const res = await kioskApp().request('/api/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      displayName: '門口掃碼機台',
      roles: ['kiosk'],
      assignedCampusIds: ['c1'],
      email: null,
      phone: null,
      birthday: null,
      nickname: null,
    });
  });

  it('PATCH 403：機台不能改個人資料', async () => {
    const res = await kioskApp().request('/api/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'x' }),
    });
    expect(res.status).toBe(403);
  });

  it('子路徑 403：家長那一串（children、leaves、push…）機台一條都碰不到', async () => {
    for (const path of ['/api/me/children', '/api/me/leaves', '/api/me/push-config']) {
      expect((await kioskApp().request(path)).status).toBe(403);
    }
  });

  it('同時是管理員的帳號不縮欄、也不被收窄', async () => {
    const res = await kioskApp(['kiosk', 'admin']).request('/api/me');
    expect(await res.json()).toMatchObject({
      email: 'kiosk-x@p.internal',
      phone: '09',
      nickname: '暱',
    });
  });
});
