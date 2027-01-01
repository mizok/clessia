import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import * as staffRoute from './staff';

describe('buildStaffSummary', () => {
  /**
   * **`adminCount + teacherCount` 大於 `total` 是刻意的，不是這個測試寫錯**。
   * `adminCount` / `teacherCount` 是**角色人次**，不是 `total`（不重複人數）的分割——
   * 同時具備 admin 與 teacher 兩個角色的人（分校主任兼授課老師，補習班很常見）
   * 會在兩邊都被算一次。
   *
   * P1-4 事故（tester 回報「101 位人員・13 管理員・89 老師，13+89=102」）就是這個
   * 不變式第一次被誤讀成 bug：**101 與 102 都是對的**，只是前端把兩種數字（人數 vs
   * 人次）畫成看起來同一種東西。`multiRoleCount` 是這次補的——把「有沒有兼」明確
   * 算出來，不是讓消費端自己去導 `adminCount + teacherCount - total` 這個不明顯的
   * 不變式（角色種類以後增加的話，那個推導方式會先壞掉）。
   *
   * 這個 3 人的 fixture 刻意包含 1 個雙角色的人，讓 `2 + 2 ≠ 3` 這個看起來像
   * bug 的斷言留在測試裡——**下一個看到這個不一致的人不該去「修好」它**。
   */
  it('adminCount 跟 teacherCount 是角色人次，同一人可能兩邊都算——不是 total 的分割', () => {
    const buildStaffSummary = (staffRoute as Record<string, unknown>)['buildStaffSummary'] as
      | ((
          rows: Array<{ user_id: string; status: string }>,
          roleInfoMap: Map<string, { roles: Array<'admin' | 'teacher'> }>,
        ) => {
          total: number;
          adminCount: number;
          teacherCount: number;
          multiRoleCount: number;
          activeCount: number;
          inactiveCount: number;
          archivedCount: number;
        })
      | undefined;

    expect(buildStaffSummary).toBeTypeOf('function');

    const summary = buildStaffSummary?.(
      [
        { user_id: 'user-1', status: 'active' },
        { user_id: 'user-2', status: 'inactive' },
        { user_id: 'user-3', status: 'archived' },
      ],
      new Map([
        ['user-1', { roles: ['admin'] }],
        ['user-2', { roles: ['teacher'] }],
        // user-3 同時是 admin 又是 teacher —— 這是 adminCount+teacherCount > total 的來源
        ['user-3', { roles: ['admin', 'teacher'] }],
      ]),
    );

    expect(summary).toEqual({
      total: 3,
      adminCount: 2,
      teacherCount: 2,
      multiRoleCount: 1,
      activeCount: 1,
      inactiveCount: 1,
      archivedCount: 1,
    });
  });
});

/**
 * 人員清單的分校範圍（#515 下半）。
 *
 * `staff.ts:527-531` 的註解：**「只管 A 校的主任不該看得到 B 校的員工名單與
 * 聯絡方式」** —— 那是這一支比其他列表更敏感的原因（洩漏的是同事的個資，
 * 不是課表）。而 `staff.spec.ts` 在此之前**只有純函式測試**。
 *
 * 這裡只能斷言查詢形狀：替身回的是固定資料，條件下對下錯回一樣的東西。
 */
describe('GET /api/staff —— 分校範圍要下到 staff_campuses 的查詢上', () => {
  function fakeSupabase() {
    const inCalls: Array<{ table: string; column: string; values: string[] }> = [];

    const make = (table: string) => {
      const builder: Record<string, unknown> = {};
      const chain = () => builder as never;
      Object.assign(builder, {
        select: () => chain(),
        eq: () => chain(),
        or: () => chain(),
        ilike: () => chain(),
        order: () => chain(),
        range: () => chain(),
        limit: () => chain(),
        maybeSingle: () => Promise.resolve({ data: null, error: null }),
        in: (column: string, values: readonly string[]) => {
          inCalls.push({ table, column, values: [...values] });
          return chain();
        },
        then: (resolve: (value: { data: unknown[]; count: number; error: null }) => unknown) =>
          resolve({ data: [], count: 0, error: null }),
      });

      return builder;
    };

    return { inCalls, from: (table: string) => make(table) };
  }

  async function list(campusScope: readonly string[] | null) {
    const supabase = fakeSupabase();
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', '00000000-0000-0000-0000-0000000000aa');
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', campusScope);
      await next();
    });
    app.route('/', staffRoute.default as unknown as Hono);

    const res = await app.request('/');
    expect(res.status).toBe(200);

    return supabase.inCalls;
  }

  it('受限管理員：用他的分校去撈 staff_campuses', async () => {
    const inCalls = await list(['campus-1']);

    expect(inCalls).toContainEqual({
      table: 'staff_campuses',
      column: 'campus_id',
      values: ['campus-1'],
    });
  });

  it('不受分校限制時不下這個條件（確認上一條不是無腦通過）', async () => {
    const inCalls = await list(null);

    expect(inCalls.some((call) => call.table === 'staff_campuses')).toBe(false);
  });
});

/**
 * 「未指派」（#3651）：`includeUnassigned` 篩選拿掉了（人員頁沒有地方送）；人數與列上的 `campusUnassigned`
 * 改問 `staffCampusUnassigned`——看得到全部分校的管理員（擁有者）不算未指派、仍算全部人數。
 * builder 那條（沒有 pool 時）跟 `lib/staff-list-sql.ts` 各一份，真 DB 逐欄比對在 `contract/staff-list.contract.ts`。
 */
describe('GET /api/staff —— 未指派（#3651）', () => {
  const CAMPUS = '00000000-0000-0000-0000-0000000000c1';
  async function call(qs: string) {
    const idIn: string[][] = [];
    const rows: Record<string, unknown[]> = {
      // org 裡三位：a 有服務分校、owner（admin＋*）沒有、t（純老師）沒有
      staff: [
        { id: 's-a', user_id: 'u-a', status: 'active' },
        { id: 's-owner', user_id: 'u-owner', status: 'active' },
        { id: 's-t', user_id: 'u-t', status: 'active' },
      ],
      staff_campuses: [{ staff_id: 's-a', campus_id: CAMPUS }],
      user_roles: [
        { user_id: 'u-a', role: 'teacher', permissions: [] },
        { user_id: 'u-owner', role: 'admin', permissions: ['*'] },
        { user_id: 'u-t', role: 'teacher', permissions: [] },
      ],
    };
    const supabase = {
      from: (table: string) => {
        const b: Record<string, unknown> = {};
        for (const op of ['select', 'eq', 'or', 'ilike', 'order', 'range', 'limit'])
          b[op] = () => b;
        b['in'] = (column: string, values: string[]) => {
          if (table === 'staff' && column === 'id') idIn.push([...values]);
          return b;
        };
        b['then'] = (resolve: (v: unknown) => unknown) =>
          resolve({ data: rows[table] ?? [], count: 0, error: null });
        return b;
      },
    };
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', '00000000-0000-0000-0000-0000000000aa');
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', null);
      await next();
    });
    app.route('/', staffRoute.default as unknown as Hono);
    const res = await app.request(`/?${qs}`);
    return {
      ids: idIn.flat(),
      body: (await res.json()) as { summary?: { campusCounts?: unknown } },
    };
  }

  it('帶了 includeUnassigned 也不補沒分校的人（參數拿掉了）', async () => {
    const { ids } = await call(`campusIds=${CAMPUS}&includeUnassigned=true`);
    expect(ids).not.toContain('s-owner');
    expect(ids).not.toContain('s-t');
  });

  it('人數：擁有者沒分校算進全部、不算未指派；純老師沒分校算未指派；有分校的照算各校', async () => {
    const { body } = await call('');
    expect(body.summary?.campusCounts).toEqual({
      total: 3,
      unassigned: 1,
      byCampus: { [CAMPUS]: 1 },
    });
  });
});

/**
 * #680：**改 `roles` 而不帶 `permissions` 會把既有權限靜默清空。**
 *
 * `PUT /api/staff/:id` 改角色時是「先刪光再重建」，而重建那一列的 permissions 取自
 * `body.permissions` —— 沒帶就是 `undefined`，`normalizeAdminPermissions` 把它變成 `[]`。
 *
 * **API 回 200、schema 上那個欄位是 `.optional()`**，所以「不帶」是合法請求，
 * 而「不帶」的語意被實作成「清空」—— 那是 PUT 與 PATCH 語意的混淆。
 * 洗掉的是**權限**，失效方向是「這個管理員突然看不到東西了」，**而沒有任何紀錄說明為什麼**。
 *
 * 使用者裁定**甲：不帶就不動**。
 *
 * 前端不受影響（已查）：`staff-form-dialog.component.ts:187` **永遠明式送
 * `permissions`**（非 admin 時送 `[]`），而 `staffService.update` 全 repo 只有那一個呼叫端。
 * 所以「從 UI 清空權限」走的是明式 `[]`，不是省略。
 */
describe('#680 PUT /api/staff/:id —— 改 roles 時沒帶 permissions 不得清空既有權限', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  const TARGET_STAFF = '00000000-0000-0000-0000-0000000000d9';
  const TARGET_USER = 'target-user';
  const EXISTING: string[] = ['manage_staff', 'basic_operations'];

  /** 記下每一次 insert，測試才看得到「重建出來的那一列帶什麼權限」 */
  function fakeDb() {
    const inserted: Array<{ table: string; rows: unknown }> = [];
    const updated: Array<{ table: string; patch: Record<string, unknown> }> = [];

    const make = (table: string) => {
      const builder: Record<string, unknown> = {};
      const chain = () => builder as never;
      Object.assign(builder, {
        select: () => chain(),
        insert: (rows: unknown) => {
          inserted.push({ table, rows });
          return chain();
        },
        update: (patch: Record<string, unknown>) => {
          updated.push({ table, patch });
          return chain();
        },
        delete: () => chain(),
        eq: () => chain(),
        in: () => chain(),
        order: () => chain(),
        limit: () => chain(),
        maybeSingle: () =>
          Promise.resolve({
            data:
              table === 'staff'
                ? { id: TARGET_STAFF, user_id: TARGET_USER, org_id: ORG }
                : table === 'user_roles'
                  ? { role: 'admin' } // checkUserIsAdmin（問的是**請求者**）
                  : null,
            error: null,
          }),
        single: () => Promise.resolve({ data: null, error: null }),
        then: (resolve: (value: unknown) => unknown) =>
          resolve({
            // 這一條是「既有權限」的來源：`select('permissions')` 的清單查詢
            data:
              table === 'user_roles'
                ? [{ role: 'admin', permissions: EXISTING }]
                : table === 'staff_campuses'
                  ? [{ campus_id: ORG }]
                  : [],
            count: 0,
            error: null,
          }),
      });

      return builder;
    };

    return { inserted, updated, from: (table: string) => make(table) };
  }

  async function put(body: unknown) {
    const db = fakeDb();
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', db);
      set('orgId', ORG);
      set('userId', 'requester-user'); // **不是 target** —— 否則被「不能改自己」擋掉
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', null);
      await next();
    });
    app.route('/', staffRoute.default as unknown as Hono);

    const res = await app.request(`/${TARGET_STAFF}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const adminRow = db.inserted
      .filter((call) => call.table === 'user_roles')
      .flatMap((call) => (Array.isArray(call.rows) ? call.rows : [call.rows]))
      .find((row) => (row as { role?: string }).role === 'admin') as
      { permissions?: string[] } | undefined;

    const staffPatch = db.updated.find((u) => u.table === 'staff')?.patch;
    return { status: res.status, adminRow, staffPatch };
  }

  // #1665 Q6：暱稱開給所有人員（老師、行政、管理員）；跟帳號設定同一條 NicknameSchema
  it('nickname：去頭尾空白後寫；空字串寫 null；沒帶 key 不動；超過 20 字 400', async () => {
    expect((await put({ nickname: ' 大文老師 ' })).staffPatch).toEqual({ nickname: '大文老師' });
    expect((await put({ nickname: '' })).staffPatch).toEqual({ nickname: null });
    expect((await put({ displayName: '陳大文' })).staffPatch).not.toHaveProperty('nickname');
    expect((await put({ nickname: '字'.repeat(21) })).status).toBe(400);
  });

  it('不帶 permissions 時沿用既有的，不是清成空陣列', async () => {
    const { status, adminRow } = await put({ roles: ['admin'] });

    expect(status).toBe(200);
    expect(adminRow?.permissions).toEqual(EXISTING);
  });

  /**
   * **反向對照 1**：明式送 `[]` 仍然要清空。
   * 這是**前端唯一的清空路徑**（`staff-form-dialog:187` 非 admin 時送 `[]`）——
   * 修法如果把「空陣列」也當成「不動」，UI 上的「取消勾選全部」就永遠生效不了。
   */
  it('明式送空陣列時照樣清空 —— 那是前端真正在用的清空路徑', async () => {
    const { status, adminRow } = await put({ roles: ['admin'], permissions: [] });

    expect(status).toBe(200);
    expect(adminRow?.permissions).toEqual([]);
  });

  /**
   * **反向對照 2**：有帶值時用帶的那個，不要被「沿用既有」蓋掉。
   */
  it('有帶 permissions 時用帶的那一份', async () => {
    const { status, adminRow } = await put({ roles: ['admin'], permissions: ['manage_courses'] });

    expect(status).toBe(200);
    expect(adminRow?.permissions).toEqual(['manage_courses']);
  });

  /**
   * **反向對照 3**：`teacher` 那一列永遠是空的，沿用邏輯不能溢出到它身上。
   */
  it('teacher 那一列的 permissions 永遠是空的', async () => {
    const db = fakeDb();
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', db);
      set('orgId', ORG);
      set('userId', 'requester-user');
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', null);
      await next();
    });
    app.route('/', staffRoute.default as unknown as Hono);

    await app.request(`/${TARGET_STAFF}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roles: ['teacher'] }),
    });

    const teacherRow = db.inserted
      .filter((call) => call.table === 'user_roles')
      .flatMap((call) => (Array.isArray(call.rows) ? call.rows : [call.rows]))
      .find((row) => (row as { role?: string }).role === 'teacher') as
      { permissions?: string[] } | undefined;

    expect(teacherRow?.permissions).toEqual([]);
  });
});

/**
 * **#833：刪除人員之後 `ba_user` 變成孤兒，那個 email 永久不能再用。**
 *
 * `DELETE /api/staff/{id}` 刪掉 `staff` 與 `user_roles`，但 `ba_user` 留著 ——
 * 而 `ba_user.email` 有 UNIQUE 索引、`ba_*` 表可讀不可寫（憲法 c2），
 * 所以 app 裡沒有任何東西清得掉它。
 *
 * **工單原本指定「走 Better Auth 的 admin API 刪使用者」，那條路在這個專案走不通**：
 * `auth.api.removeUser` 有 `use: [adminMiddleware]`（`createUser` 沒有），
 * 它的 handler 第一件事是 `hasPermission({ role: session.user.role, permissions: { user: ['delete'] } })`，
 * 而這個專案 `ba_user.role` 全部是 `DEFAULT 'user'`（`20260223000002_ba_user_role.sql`
 * 的註解自己寫「separate from our app-level user_roles table」）、`auth.ts` 是零選項的
 * `adminPlugin()` —— **沒有任何人的 Better Auth role 是 admin，所以必定 403**。
 * 既有的 `rollbackCreatedUser()` 也呼叫它，而它的 catch 訊息逐字寫著
 * 「rollback 失敗，孤兒 ba_user=」—— **那個 rollback 從來沒成功過，它是孤兒的第二個來源。**
 *
 * 所以裁定走 C：**止血（DELETE 明確拒絕）＋ 解藥（建立時接管孤兒）**。
 */
describe('#833 人員刪除與孤兒 ba_user', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  const TARGET_STAFF = '00000000-0000-0000-0000-0000000000d9';
  const ORPHAN_USER = 'orphan-user-id';

  /**
   * `orphanRelations` 決定那個既有 `ba_user` 掛著什麼：
   * 三張表都空＝完全脫離的孤兒（可接管）；任何一張有東西＝屬於別人（不可接管）。
   */
  function fakeDb(options: {
    existingEmailUserId?: string | null;
    orphanRelations?: { staff?: unknown[]; parents?: unknown[]; userRoles?: unknown[] };
  }) {
    const inserted: Array<{ table: string; rows: unknown }> = [];
    const deleted: string[] = [];
    const auditRows: Array<Record<string, unknown>> = [];
    const rel = options.orphanRelations ?? {};

    const make = (table: string) => {
      const builder: Record<string, unknown> = {};
      const chain = () => builder as never;
      Object.assign(builder, {
        select: () => chain(),
        insert: (rows: Record<string, unknown>) => {
          if (table === 'audit_logs') {
            auditRows.push(rows);
            return Promise.resolve({ error: null });
          }
          inserted.push({ table, rows });
          return chain();
        },
        update: () => chain(),
        delete: () => {
          deleted.push(table);
          return chain();
        },
        eq: () => chain(),
        in: () => chain(),
        order: () => chain(),
        limit: () => chain(),
        maybeSingle: () =>
          Promise.resolve({
            data:
              table === 'staff'
                ? { id: TARGET_STAFF, user_id: 'some-user', org_id: ORG }
                : table === 'user_roles'
                  ? { role: 'admin' } // checkUserIsAdmin（問的是請求者）
                  : table === 'ba_user'
                    ? options.existingEmailUserId
                      ? { id: options.existingEmailUserId }
                      : null
                    : table === 'profiles'
                      ? null // logAudit 會查它
                      : null,
            error: null,
          }),
        single: () =>
          Promise.resolve({
            data: table === 'staff' ? { id: TARGET_STAFF, user_id: ORPHAN_USER } : null,
            error: null,
          }),
        then: (resolve: (value: unknown) => unknown) =>
          resolve({
            data:
              table === 'staff'
                ? (rel.staff ?? [])
                : table === 'parents'
                  ? (rel.parents ?? [])
                  : table === 'user_roles'
                    ? (rel.userRoles ?? [])
                    : // `validateCampusIdsInOrg` 比對「查回來的筆數 === 送進來的筆數」，
                      // 所以這裡要回一筆，否則 handler 在 INVALID_CAMPUSES 就 return 了
                      table === 'campuses'
                      ? [{ id: ORG }]
                      : [],
            count: 0,
            error: null,
          }),
      });

      return builder;
    };

    return { inserted, deleted, auditRows, from: (table: string) => make(table) };
  }

  function appWith(db: ReturnType<typeof fakeDb>) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', db);
      set('orgId', ORG);
      set('userId', 'requester-user');
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', null);
      await next();
    });
    app.route('/', staffRoute.default as unknown as Hono);

    return app;
  }

  describe('解藥：建立時接管完全脫離的孤兒 ba_user', () => {
    // `campusIds` 不能空：沒有「看全部分校」的管理員至少一間，空的會先被擋，
    // 於是測到的是驗證器不是接管邏輯（這一輪第三次踩到 fixture 不合 schema）
    const body = {
      email: 'qa-758-r2@demo.clessia.app',
      displayName: '回鍋老師',
      // 用 admin 不用 teacher：`teacher` 另有「至少一個教學科目」的前置驗證，
      // 而這組測的是接管邏輯不是那條規則
      roles: ['admin'],
      permissions: [],
      campusIds: [ORG],
    };

    async function post(db: ReturnType<typeof fakeDb>) {
      const res = await appWith(db).request('/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

      // logAudit 是 fire-and-forget
      await Promise.resolve();
      await Promise.resolve();

      return res;
    }

    it('三張表都空 → 接管那一列，不再回 409', async () => {
      const db = fakeDb({ existingEmailUserId: ORPHAN_USER, orphanRelations: {} });

      const res = await post(db);

      expect(res.status).not.toBe(409);
      // 接管＝用既有的 user id 建 staff，而不是建一個新的 ba_user
      const staffInsert = db.inserted.find((call) => call.table === 'staff');
      expect((staffInsert?.rows as { user_id?: string })?.user_id).toBe(ORPHAN_USER);
    });

    it('接管時寫一筆 audit，details 說得出這是接管不是新建', async () => {
      const db = fakeDb({ existingEmailUserId: ORPHAN_USER, orphanRelations: {} });

      await post(db);

      const created = db.auditRows.find((row) => row['action'] === 'create');
      expect(created).toBeDefined();
      expect(JSON.stringify(created?.['details'])).toContain('reclaimed_orphan_ba_user');
    });

    /**
     * **三個反向對照，一張表一個** —— 少查任何一張的後果都是「把別人的帳號接過來」，
     * 而那在畫面上看起來完全正常（名字會被改成新人員的名字）。
     */
    it('掛著 staff（在職或已封存的人員）→ 不接管，照舊 409', async () => {
      const db = fakeDb({
        existingEmailUserId: ORPHAN_USER,
        orphanRelations: { staff: [{ id: 'other-staff' }] },
      });

      expect((await post(db)).status).toBe(409);
    });

    it('掛著 parents（家長帳號）→ 不接管，照舊 409', async () => {
      const db = fakeDb({
        existingEmailUserId: ORPHAN_USER,
        orphanRelations: { parents: [{ id: 'some-parent' }] },
      });

      expect((await post(db)).status).toBe(409);
    });

    it('掛著 user_roles（還有角色）→ 不接管，照舊 409', async () => {
      const db = fakeDb({
        existingEmailUserId: ORPHAN_USER,
        orphanRelations: { userRoles: [{ role: 'teacher' }] },
      });

      expect((await post(db)).status).toBe(409);
    });
  });

  describe('止血：DELETE 明確拒絕，不製造新的孤兒', () => {
    it('回 409 並說得出該走哪條路，而不是 success:true', async () => {
      const db = fakeDb({});
      const res = await appWith(db).request(`/${TARGET_STAFF}`, { method: 'DELETE' });

      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string; code: string };
      expect(body.error).toContain('封存');
    });

    // **關鍵的那一半**：擋下來之後不能還是把 staff / user_roles 刪掉了
    it('被拒絕時什麼都沒刪', async () => {
      const db = fakeDb({});
      await appWith(db).request(`/${TARGET_STAFF}`, { method: 'DELETE' });

      expect(db.deleted).not.toContain('staff');
      expect(db.deleted).not.toContain('user_roles');
    });
  });
});

/**
 * #1829 → 機構擁有者（12-05）：`["*"]` 要能讀出來（GET 帶 isOwner）；寫入一律不收 `*`（400）。
 * 擁有者的權限、admin 角色、狀態任何人都不能改（403 OWNER_IMMUTABLE），別人不能動他的老師角色，
 * 只有本人可以；原樣送回（表單存檔永遠帶 roles）照常放行。
 *
 * 原本 GET 把 `*` 濾掉 → 表單全沒勾 → 別人替這個帳號存檔，admin 列就被重建成 `[]`。
 */
describe('#1829 PUT /api/staff/:id —— 機構擁有者與改自己', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  const STAFF = '00000000-0000-0000-0000-0000000000d9';
  const ME = 'me-user';

  interface Setup {
    /** 被改的那個人；等於 `ME` 就是改自己 */
    readonly targetUser: string;
    /** 請求者的權限（auth middleware 塞的） */
    readonly requesterPermissions: string[];
    /** 被改的人原本在 user_roles 的列 */
    readonly priorRows: Array<{ role: string; permissions: string[] }>;
    /** 請求者的分校範圍；沒給＝不受限 */
    readonly scope?: string[] | null;
    /** 讀對象角色（`.in('role', …)` 那一查）失敗（#3705） */
    readonly rolesError?: boolean;
  }

  function fakeDb(setup: Setup) {
    const inserted: Array<{ role?: string; permissions?: string[] }> = [];
    const deletes: string[] = [];
    const updated: Array<{ table: string; patch: Record<string, unknown> }> = [];
    const adminRow = setup.priorRows.find((row) => row.role === 'admin');

    const make = (table: string) => {
      const builder: Record<string, unknown> = {};
      const chain = () => builder as never;
      // 照 `.in('role', …)` 過濾（#1831 二讀 R2：讀 selfPrior 的條件要真的生效，替身不能全吐）
      let roleIn: string[] | null = null;
      Object.assign(builder, {
        select: () => chain(),
        insert: (rows: unknown) => {
          if (table === 'user_roles') inserted.push(...(Array.isArray(rows) ? rows : [rows]));
          return chain();
        },
        update: (patch: Record<string, unknown>) => {
          updated.push({ table, patch });
          return chain();
        },
        delete: () => {
          deletes.push(table);
          return chain();
        },
        eq: () => chain(),
        in: (column: string, values: string[]) => {
          if (column === 'role') roleIn = values;
          return chain();
        },
        order: () => chain(),
        limit: () => chain(),
        maybeSingle: () =>
          Promise.resolve({
            data:
              table === 'staff'
                ? {
                    id: STAFF,
                    user_id: setup.targetUser,
                    org_id: ORG,
                    display_name: '某人',
                    status: 'active',
                  }
                : table === 'user_roles'
                  ? // checkUserIsAdmin（請求者是 admin）與「原本的 admin 權限」共用這一條
                    { role: 'admin', permissions: adminRow?.permissions ?? [] }
                  : null,
            error: null,
          }),
        single: () => Promise.resolve({ data: null, error: null }),
        then: (resolve: (value: unknown) => unknown) =>
          table === 'user_roles' && setup.rolesError && roleIn
            ? resolve({ data: null, count: 0, error: { message: 'boom' } })
            : resolve({
                data:
                  table === 'user_roles'
                    ? setup.priorRows
                        .filter((row) => !roleIn || roleIn.includes(row.role))
                        .map((row) => ({ ...row, user_id: setup.targetUser }))
                    : // #2493 W3：被改的人在請求者的分校內 —— 這組測的是 `*`，不是分校範圍
                      table === 'staff_campuses'
                      ? (setup.scope ?? [ORG]).map((campus_id) => ({ staff_id: STAFF, campus_id }))
                      : [],
                count: 0,
                error: null,
              }),
      });
      return builder;
    };

    return { inserted, deletes, updated, from: (table: string) => make(table) };
  }

  function appWith(setup: Setup) {
    const db = fakeDb(setup);
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', db);
      set('orgId', ORG);
      set('userId', ME);
      set('roles', ['admin']);
      set('permissions', setup.requesterPermissions);
      set('campusScope', setup.scope ?? null);
      await next();
    });
    app.route('/', staffRoute.default as unknown as Hono);
    return { app, db };
  }

  async function put(setup: Setup, body: unknown) {
    const { app, db } = appWith(setup);
    const res = await app.request(`/${STAFF}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as { code?: string };
    return { status: res.status, code: json.code, db };
  }

  const superMe: Setup = {
    targetUser: ME,
    requesterPermissions: ['*'],
    priorRows: [{ role: 'admin', permissions: ['*'] }],
  };
  /** 別人（有 manage_staff＋manage_roles＋跨分校）改擁有者 */
  const otherOnOwner: Setup = {
    targetUser: 'owner',
    requesterPermissions: ['manage_staff', 'manage_roles', 'all_campuses'],
    priorRows: [{ role: 'admin', permissions: ['*'] }],
  };

  it('GET 讀得到 `*`，並標 isOwner —— 不再被濾掉', async () => {
    const { app } = appWith({ ...superMe, targetUser: 'someone' });
    const res = await app.request(`/${STAFF}`);
    const body = (await res.json()) as { data: { permissions: string[]; isOwner: boolean } };

    expect(res.status).toBe(200);
    expect(body.data.permissions).toEqual(['*']);
    expect(body.data.isOwner).toBe(true);
  });

  it('GET 明列全部權限但沒有 `*` 的人 → isOwner false', async () => {
    const { app } = appWith({
      ...superMe,
      targetUser: 'someone',
      priorRows: [{ role: 'admin', permissions: ['manage_staff', 'all_campuses'] }],
    });
    const body = (await (await app.request(`/${STAFF}`)).json()) as { data: { isOwner: boolean } };
    expect(body.data.isOwner).toBe(false);
  });

  it('擁有者替自己加 teacher（不帶 permissions）→ 200，admin 列仍是 ["*"]', async () => {
    const { status, db } = await put(superMe, { roles: ['admin', 'teacher'] });

    expect(status).toBe(200);
    expect(db.inserted).toEqual([
      { user_id: ME, role: 'admin', permissions: ['*'] },
      { user_id: ME, role: 'teacher', permissions: [] },
    ]);
  });

  it('擁有者改自己的 permissions → 403 OWNER_IMMUTABLE，什麼都沒動', async () => {
    const { status, code, db } = await put(superMe, {
      roles: ['admin'],
      permissions: ['manage_staff'],
    });

    expect(status).toBe(403);
    expect(code).toBe('OWNER_IMMUTABLE');
    expect(db.deletes).toEqual([]);
  });

  it('擁有者拿掉自己的 admin → 403 OWNER_IMMUTABLE', async () => {
    const { status, code, db } = await put(
      { ...superMe, priorRows: [...superMe.priorRows, { role: 'teacher', permissions: [] }] },
      { roles: ['teacher'] },
    );

    expect(status).toBe(403);
    expect(code).toBe('OWNER_IMMUTABLE');
    expect(db.deletes).toEqual([]);
  });

  it('沒有 `*` 的人替自己加 teacher → 403', async () => {
    const own = ['manage_staff', 'manage_roles'];
    const { status } = await put(
      {
        targetUser: ME,
        requesterPermissions: own,
        priorRows: [{ role: 'admin', permissions: own }],
      },
      { roles: ['admin', 'teacher'], permissions: own },
    );

    expect(status).toBe(403);
  });

  // #3705：對象是本人時前面的「管理員帳號」檢查不擋，只剩這一道；只帶其中一欄也要擋
  it.each([
    [
      '只送權限，替自己多加一項',
      { permissions: ['manage_staff', 'manage_roles', 'manage_finance'] },
    ],
    ['只送角色，把自己改成老師', { roles: ['teacher'] }],
  ])('管理員改自己：%s → 403，什麼都沒動', async (_, body) => {
    const own = ['manage_staff', 'manage_roles'];
    const { status, db } = await put(
      {
        targetUser: ME,
        requesterPermissions: own,
        priorRows: [{ role: 'admin', permissions: own }],
      },
      body,
    );

    expect(status).toBe(403);
    expect(db.deletes).toEqual([]);
    expect(db.updated).toEqual([]);
  });

  it('擁有者替自己改名（表單照樣帶 roles）→ 200，角色權限不變', async () => {
    const { status, db } = await put(superMe, { displayName: '新名字', roles: ['admin'] });

    expect(status).toBe(200);
    expect(db.updated.find((u) => u.table === 'staff')?.patch).toEqual({ display_name: '新名字' });
    expect(db.inserted).toEqual([{ user_id: ME, role: 'admin', permissions: ['*'] }]);
  });

  it('permissions 送 `*` → 400（只有開站腳本能給），什麼都沒動', async () => {
    const { status, db } = await put(
      {
        targetUser: 'someone',
        requesterPermissions: ['*'],
        priorRows: [{ role: 'admin', permissions: ['basic_operations'] }],
      },
      { roles: ['admin'], permissions: ['*'] },
    );

    expect(status).toBe(400);
    expect(db.deletes).toEqual([]);
    expect(db.inserted).toEqual([]);
  });

  // #3705：擁有者的資料（姓名、電話、分校）只有本人能改，原樣送回也一樣
  it('別人替擁有者存檔（改名、roles 原樣）→ 403 OWNER_SELF_ONLY，什麼都沒寫', async () => {
    const { status, code, db } = await put(otherOnOwner, { displayName: '某人', roles: ['admin'] });

    expect(status).toBe(403);
    expect(code).toBe('OWNER_SELF_ONLY');
    expect(db.inserted).toEqual([]);
    expect(db.updated).toEqual([]);
  });

  it('別人替擁有者加 teacher → 403（老師角色只有本人能動）', async () => {
    const { status, code, db } = await put(otherOnOwner, { roles: ['admin', 'teacher'] });

    expect(status).toBe(403);
    expect(code).toBe('OWNER_SELF_ONLY');
    expect(db.deletes).toEqual([]);
  });

  it('別人把擁有者改成停用 → 403，狀態不動', async () => {
    const { status, code, db } = await put(otherOnOwner, { status: 'inactive' });

    expect(status).toBe(403);
    expect(code).toBe('OWNER_SELF_ONLY');
    expect(db.updated).toEqual([]);
  });

  // 審核席突變 S2：狀態原樣送回不算改（表單存檔會帶 status）—— 本人存檔照常
  it('擁有者本人存檔、狀態原樣（active）→ 200', async () => {
    const { status } = await put(superMe, {
      displayName: '某人',
      status: 'active',
      roles: ['admin'],
    });

    expect(status).toBe(200);
  });

  it('擁有者本人把自己改成停用 → 403 OWNER_IMMUTABLE，狀態不動', async () => {
    const { status, code, db } = await put(superMe, { status: 'inactive' });

    expect(status).toBe(403);
    expect(code).toBe('OWNER_IMMUTABLE');
    expect(db.updated).toEqual([]);
  });

  it('別人把擁有者的權限改成明列 → 403', async () => {
    const { status, code } = await put(otherOnOwner, {
      roles: ['admin'],
      permissions: ['manage_staff'],
    });

    expect(status).toBe(403);
    expect(code).toBe('OWNER_SELF_ONLY');
  });

  // #3705：查對象角色失敗不能當成「不是管理員」放行
  it('讀對象角色失敗：PUT → 500，什麼都沒寫', async () => {
    const { status, db } = await put(
      { ...otherOnOwner, rolesError: true },
      { displayName: '改掉' },
    );

    expect(status).toBe(500);
    expect(db.updated).toEqual([]);
    expect(db.inserted).toEqual([]);
    expect(db.deletes).toEqual([]);
  });

  it.each([
    ['PATCH', 'archive'],
    ['PATCH', 'deactivate'],
    ['PATCH', 'activate'],
    ['DELETE', ''],
  ])('讀對象角色失敗：%s /%s → 500，什麼都沒寫', async (method, action) => {
    const { app, db } = appWith({ ...otherOnOwner, rolesError: true });
    const res = await app.request(action ? `/${STAFF}/${action}` : `/${STAFF}`, { method });

    expect(res.status).toBe(500);
    expect(db.updated).toEqual([]);
    expect(db.deletes).toEqual([]);
  });

  it.each([
    ['PATCH', 'archive'],
    ['PATCH', 'deactivate'],
    ['DELETE', ''],
  ])('%s /%s 擁有者 → 403 OWNER_IMMUTABLE，什麼都沒寫', async (method, action) => {
    const { app, db } = appWith(otherOnOwner);
    const res = await app.request(action ? `/${STAFF}/${action}` : `/${STAFF}`, { method });
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(403);
    expect(body.code).toBe('OWNER_IMMUTABLE');
    expect(db.updated).toEqual([]);
    expect(db.deletes).toEqual([]);
  });
});

/**
 * #2493 W3（審核席突變存活）：`staffOutOfScope` 讀 `staff_campuses` 失敗時必須**拒絕**，不是放行。
 * 讀不到就放行＝DB 一閃，受限管理員就讀寫得到別校人員。
 */
describe('#2493 人員範圍 —— staff_campuses 讀取失敗時 fail-closed', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  const STAFF = '00000000-0000-0000-0000-0000000000d7';

  function appWith(scope: readonly string[] | null) {
    const make = (table: string) => {
      const builder: Record<string, unknown> = {};
      const chain = () => builder as never;
      const result =
        table === 'staff_campuses'
          ? { data: null, error: { message: 'boom' } }
          : { data: [], count: 0, error: null };
      Object.assign(builder, {
        select: () => chain(),
        update: () => chain(),
        insert: () => chain(),
        delete: () => chain(),
        eq: () => chain(),
        in: () => chain(),
        order: () => chain(),
        limit: () => chain(),
        maybeSingle: () =>
          Promise.resolve({
            data:
              table === 'staff'
                ? { id: STAFF, user_id: 'target-user', org_id: ORG, display_name: '某人' }
                : table === 'user_roles'
                  ? { role: 'admin', permissions: [] }
                  : null,
            error: null,
          }),
        single: () => Promise.resolve({ data: null, error: null }),
        then: (resolve: (value: unknown) => unknown) => resolve(result),
      });
      return builder;
    };
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', { from: (table: string) => make(table) });
      set('orgId', ORG);
      set('userId', 'requester');
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', scope);
      await next();
    });
    app.route('/', staffRoute.default as unknown as Hono);
    return app;
  }

  it('受限管理員：GET 與 PUT 都 404（讀不到人員的分校就當範圍外）', async () => {
    const app = appWith(['campus-1']);
    expect((await app.request(`/${STAFF}`)).status).toBe(404);
    const put = await app.request(`/${STAFF}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ notes: 'x' }),
    });
    expect(put.status).toBe(404);
  });

  it('不受限管理員不查 staff_campuses 的範圍，照常讀得到', async () => {
    expect((await appWith(null).request(`/${STAFF}`)).status).not.toBe(404);
  });
});

// #2924 S3 同一個洞：Better Auth 撞到既有 email 實際回「User already exists」——要當成 Email 重複（409），不是 400 建立失敗
describe('isDuplicateEmailError', () => {
  it('「User already exists」與舊的「already registered」都算 Email 重複；其他錯誤不算', () => {
    expect(staffRoute.isDuplicateEmailError('User already exists. Use another email.')).toBe(true);
    expect(staffRoute.isDuplicateEmailError('User already registered')).toBe(true);
    expect(staffRoute.isDuplicateEmailError('Failed to create user')).toBe(false);
  });
});
