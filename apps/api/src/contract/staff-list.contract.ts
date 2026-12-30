import { writeFileSync, readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { SEED_ORG_ID } from '../test-utils/seed-borrow';

/**
 * **`GET /api/staff` 的兩條路對真 DB 逐欄相同**（#1595 P2 第二刀，模式同 `course-list.contract.ts`）。
 *
 * SQL（`lib/staff-list-sql.ts`，Hyperdrive 主路徑）與 query builder（退路）各寫一份條件，所以把同一組請求
 * 各打一次：有 pool → SQL、pool 拋錯 → builder，回應要**完全相同**。涵蓋分校範圍（不受限／一間／多間／
 * 沒指派）× 指定分校（無／範圍內／範圍外）× 篩選（角色、科目、搜尋、狀態）與分頁。
 *
 * **別的 org**：自建 org B，它的人員指到 org A 的使用者、分校、科目（FK 不擋跨 org）。SQL 少任何一個
 * `org_id = $1`，org B 的人就會混進 org A 的回應 → 紅。測完刪掉。
 *
 * **改前基準**（計畫席：錄改前回應當基準）：`STAFF_BASELINE_WRITE=<檔>` 時把 builder 的回應寫出去
 * （在改之前的 main 上跑），`STAFF_BASELINE_READ=<檔>` 時拿現在兩條路跟它比。改前 builder 的列序與陣列序
 * 不固定（seed 的人員 `created_at` 全部相同），所以基準比對先正規化排序；兩條路之間則逐字相同。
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

const ctx: {
  orgId: string;
  userId: string;
  campusScope: string[] | null;
  usePool: boolean;
  /** #2554：池在、但 query 丟錯（Hyperdrive 斷線、SQL 壞掉）→ 要 500，不能悄悄改走 PostgREST */
  poolThrows: boolean;
} = {
  orgId: '',
  userId: '',
  campusScope: null,
  usePool: true,
  poolThrows: false,
};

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
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', ctx.campusScope);
      // builder 模式：不給 pool。SQL 失敗已經不退回 builder（#2230 ③，回 500），
      // builder 只剩「沒有 pool」這條路（單元測試的環境）
      if (ctx.usePool) {
        const query = ctx.poolThrows
          ? async () => {
              throw Object.assign(new Error('pool down'), { code: 'ECONNRESET' });
            }
          : pool!.query.bind(pool);
        set('auth', { pool: { query, end: async () => undefined } });
      }
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

type Body = {
  data: Array<Record<string, unknown> & { id: string }>;
  summary: Record<string, unknown>;
  meta: Record<string, unknown>;
};

/** 基準比對用：改前 builder 的列序與陣列序不固定 */
const normalize = (b: { status: number; body: Body }) => ({
  status: b.status,
  summary: b.body.summary,
  meta: b.body.meta,
  data: [...(b.body.data ?? [])]
    .map((s) =>
      Object.fromEntries(
        Object.entries(s).map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v]),
      ),
    )
    .sort((x, y) => String(x['id']).localeCompare(String(y['id']))),
});

run('GET /api/staff：SQL 與 builder 對真 DB 逐欄相同（#1595 P2）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  let campuses: string[] = [];
  let subject = '';
  let otherOrg = '';
  let otherStaff = '';
  /**
   * #2199（ST6 二讀存活的突變）：本機 seed 的人員全是 `emailVerified = t`，「還沒登入過」兩條路都是 0，
   * 一起錯也照樣一致。補三位從沒登入過的：一般（算）、封存（不算）、只有機台身分（不算）。
   * 帳號一律經 better-auth 的 API 建、刪，不直寫 ba_*（c2）
   */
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
  const invited: Array<{ userId: string; staffId: string }> = [];
  let inviteOrg = '';
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];

  beforeAll(async () => {
    const [org] = await q<{ id: string }>("select id from organizations where slug = 'demo'");
    ctx.orgId = org!.id;
    const [admin] = await q<{ user_id: string }>(
      `select s.user_id from staff s join user_roles r on r.user_id = s.user_id and r.role = 'admin'
        where s.org_id = $1 order by s.user_id limit 1`,
      [ctx.orgId],
    );
    ctx.userId = admin!.user_id;
    campuses = (
      await q<{ id: string }>('select id from campuses where org_id = $1 order by id', [ctx.orgId])
    ).map((r) => r.id);
    [{ id: subject }] = (await q<{ id: string }>(
      `select ss.subject_id as id from staff_subjects ss join staff s on s.id = ss.staff_id
        where s.org_id = $1 group by ss.subject_id order by count(*) desc limit 1`,
      [ctx.orgId],
    )) as [{ id: string }];
    // org B：人員指到 org A 的使用者、分校、科目
    [{ id: otherOrg }] = (await q<{ id: string }>(
      "insert into organizations (name) values ('#1595 契約：人員列表別 org') returning id",
    )) as [{ id: string }];
    [{ id: otherStaff }] = (await q<{ id: string }>(
      `insert into staff (org_id, user_id, display_name) values ($1, $2, '別 org 的老師') returning id`,
      [otherOrg, ctx.userId],
    )) as [{ id: string }];
    await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [
      otherStaff,
      campuses[0],
    ]);
    await q('insert into staff_subjects (staff_id, subject_id) values ($1, $2)', [
      otherStaff,
      subject,
    ]);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    await auth.pool.end();
    if (!otherOrg) return;
    await q('delete from staff_campuses where staff_id = $1', [otherStaff]);
    await q('delete from staff_subjects where staff_id = $1', [otherStaff]);
    await q('delete from staff where org_id = $1', [otherOrg]);
    await q('delete from organizations where id = $1', [otherOrg]);
  });

  const fallbackLogs = (log: { mock: { calls: unknown[][] } }) =>
    log.mock.calls.filter((c) => String(c[0]).includes('[staff-sql]')).length;
  const hit = async (url: string, usePool: boolean) => {
    ctx.usePool = usePool;
    const res = await app.request(url, {}, env);
    return { status: res.status, body: (await res.json()) as Body };
  };

  const SCOPES = ['all', 'one', 'many', 'none'] as const;
  const REQUESTED = ['none', 'inScope', 'outOfScope', 'two'] as const;
  /** 一種分校範圍 × 一種指定分校，配全部篩選（campuses 在 beforeAll 才有，所以在測試裡才組） */
  const casesOf = (sk: (typeof SCOPES)[number], rk: (typeof REQUESTED)[number]) => {
    const scopes: Record<(typeof SCOPES)[number], string[] | null> = {
      all: null,
      one: [campuses[0]!],
      many: campuses,
      none: [],
    };
    // 分校 chip（12-05）：多值 campusIds（「未指派」篩選 #3651 拿掉了）
    const requested: Record<(typeof REQUESTED)[number], string | null> = {
      none: null,
      inScope: `campusIds=${campuses[0]!}`,
      outOfScope: `campusIds=${campuses[campuses.length - 1]!}`,
      two: `campusIds=${campuses[0]!},${campuses[campuses.length - 1]!}`,
    };
    const filters = [
      '',
      'role=admin',
      'role=teacher',
      'role=kiosk',
      `subjectId=${subject}`,
      'search=老師',
      'search=example',
      'search=09',
      'status=active',
      'status=archived',
      'pageSize=5&page=2',
      'pageSize=0',
      'page=999',
    ];
    return filters.map((f) => {
      const qs = [requested[rk] ?? '', f].filter(Boolean).join('&');
      return { key: `${sk}|${rk}|${f}`, url: `/api/staff${qs ? `?${qs}` : ''}`, scope: scopes[sk] };
    });
  };

  const baselineOut: Record<string, unknown> = {};
  const baselineIn = process.env['STAFF_BASELINE_READ']
    ? (JSON.parse(readFileSync(process.env['STAFF_BASELINE_READ'], 'utf8')) as Record<
        string,
        unknown
      >)
    : null;

  // 4 種範圍 × 6 種指定分校 × 13 種篩選＝312 組。原本擠在一則裡，機器忙時會超過 30 秒；逾時後迴圈還在背景
  // 改共用的 `ctx`，下一則跟著紅（#3327）。所以每則 13 組，逾時就用 `signal` 停下來。
  it.for(SCOPES.flatMap((sk) => REQUESTED.map((rk) => [sk, rk] as const)))(
    '分校範圍 %s × 指定分校 %s × 每種篩選：兩條路回應完全相同，SQL 沒有退回 builder，別 org 不混入',
    async ([sk, rk], { signal }) => {
      const log = vi.spyOn(console, 'error');
      const diffs: string[] = [];
      const cases = casesOf(sk, rk);
      for (const c of cases) {
        signal.throwIfAborted();
        ctx.campusScope = c.scope;
        const viaBuilder = await hit(c.url, false);
        if (process.env['STAFF_BASELINE_WRITE']) {
          baselineOut[c.key] = normalize(viaBuilder);
          continue;
        }
        signal.throwIfAborted();
        const before = fallbackLogs(log);
        const viaSql = await hit(c.url, true);
        if (fallbackLogs(log) !== before) diffs.push(`${c.key}：SQL 退回了 builder`);
        // builder 本來就壞的題（改前基準也是 500）：SQL 回 200，另外用獨立 SQL 驗它
        if (viaBuilder.status >= 500 && viaSql.status === 200) continue;
        if (JSON.stringify(viaSql) !== JSON.stringify(viaBuilder)) diffs.push(c.key);
        if (JSON.stringify(viaSql).includes(otherStaff)) diffs.push(`${c.key}：混進別 org`);
        if (baselineIn) {
          // 改前同分沒有末鍵：結果超過一頁時拿到哪幾位本來就不固定 —— 那種情況只比摘要與 meta
          const now = normalize(viaSql);
          const was = baselineIn[c.key] as ReturnType<typeof normalize>;
          const whole = viaSql.body.meta?.['total'] === viaSql.body.data?.length;
          const same = whole
            ? JSON.stringify(now) === JSON.stringify(was)
            : JSON.stringify([now.status, now.summary, now.meta]) ===
              JSON.stringify([was.status, was.summary, was.meta]);
          if (!same) diffs.push(`${c.key}：跟改前基準不同`);
        }
      }
      signal.throwIfAborted();
      ctx.campusScope = null;
      if (process.env['STAFF_BASELINE_WRITE']) {
        writeFileSync(process.env['STAFF_BASELINE_WRITE'], JSON.stringify(baselineOut));
        return;
      }
      expect(cases).toHaveLength(13);
      expect(diffs).toEqual([]);
      // builder 撞 URL 上限（414 → 500）的那幾題上面已逐題確認 SQL 回 200（#1928、#2230 ③）。
      // 以前這裡釘「乾淨 seed 一定撞到 many|none|role=teacher」—— 那靠 seed.sql 的 88 位老師；
      // #2673 起 seed-demo 把 demo 機構收成 9 位人員，撞不到了，所以不再釘題目
    },
  );

  // #2554：把 #2230 ③ 的裁定釘住 —— 池的 query 丟錯時回 500，不退回 builder（builder 在大 org 會 414，
  // 而且退回去就是「同一份資料兩條路」的維護成本）。不打 PostgREST 才算沒退回
  it('池的 query 丟錯：回 500，不退回 builder（不打 PostgREST）', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    ctx.poolThrows = true;
    try {
      const res = await hit('/api/staff', true);
      expect(res.status).toBe(500);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join(' ')).toContain('[staff-sql] /api/staff 查詢失敗');
    } finally {
      ctx.poolThrows = false;
      fetchSpy.mockRestore();
      log.mockRestore();
    }
  });

  it('builder 撞 URL 上限的那題：SQL 的總數與章節等於直接數 DB', async () => {
    ctx.campusScope = campuses;
    const { status, body } = await hit('/api/staff?role=teacher', true);
    ctx.campusScope = null;
    const [n] = await q<{ total: number; active: number }>(
      `select count(*)::int total, count(*) filter (where s.status = 'active'
                and not exists (select 1 from user_roles a where a.user_id = s.user_id and a.role = 'admin'))::int active
         from staff s
        where s.org_id = $1
          and s.user_id in (select user_id from user_roles where role = 'teacher')
          and s.id in (select sc.staff_id from staff_campuses sc where sc.campus_id = any($2::uuid[]))`,
      [ctx.orgId, campuses],
    );
    expect(status).toBe(200);
    expect(body.meta['total']).toBe(n!.total);
    expect((body.summary['byRole'] as Record<string, number>)['teacher']).toBe(n!.active);
  });

  // #2199：「還沒登入過」要對一次具體數字 —— 兩條路一起錯（例：SQL 摘要把 emailVerified 讀成 true）也會紅
  it('「還沒登入過」人數等於直接數 DB，而且不是 0（兩條路都是）', async () => {
    // 在這條裡才建、測完就刪：`user_roles` 不分 org，多出來的老師／機台會讓全域的角色 id 清單變長，
    // 前面那條矩陣的 builder 退路就有別題跟著撞 URL 上限（#1928）
    const demoOrg = ctx.orgId;
    try {
      [{ id: inviteOrg }] = (await q<{ id: string }>(
        "insert into organizations (name) values ('#2199 契約：還沒登入過') returning id",
      )) as [{ id: string }];
      for (const [name, role, status] of [
        ['#2199 還沒登入的老師', 'teacher', 'active'],
        ['#2199 還沒登入但封存', 'teacher', 'archived'],
        ['#2199 還沒登入的機台', 'kiosk', 'active'],
      ] as const) {
        const { user } = (await auth.api.createUser({
          body: { email: `c2199-${crypto.randomUUID()}@phone.internal`, name },
        })) as { user: { id: string } };
        await q('insert into user_roles (user_id, role) values ($1, $2)', [user.id, role]);
        const [staff] = await q<{ id: string }>(
          'insert into staff (org_id, user_id, display_name, status) values ($1, $2, $3, $4) returning id',
          [inviteOrg, user.id, name, status],
        );
        invited.push({ userId: user.id, staffId: staff!.id });
      }
      ctx.orgId = inviteOrg;
      const [n] = await q<{ n: number }>(
        `select count(*)::int n from staff s join ba_user u on u.id = s.user_id
        where s.org_id = $1 and s.status <> 'archived' and u."emailVerified" = false
          and not exists (select 1 from user_roles k where k.user_id = s.user_id and k.role = 'kiosk')`,
        [inviteOrg],
      );
      // 三位裡只有「一般」那位算：封存的、只有機台身分的不算
      expect(n!.n).toBe(1);
      for (const usePool of [true, false]) {
        const { status, body } = await hit('/api/staff?pageSize=0', usePool);
        expect(status).toBe(200);
        expect(body.summary['neverLoggedInCount']).toBe(n!.n);
      }
    } finally {
      ctx.orgId = demoOrg;
      const authCtx = await auth.$context;
      for (const { userId, staffId } of invited) {
        await q('delete from staff where id = $1', [staffId]);
        await q('delete from user_roles where user_id = $1', [userId]);
        await authCtx.internalAdapter.deleteUser(userId);
      }
      if (inviteOrg) await q('delete from organizations where id = $1', [inviteOrg]);
    }
  });

  // #3651（反方席 12-30）：看得到全部分校的管理員（擁有者）沒分校＝灰字「全部分校」：列上 campusUnassigned=false、
  // 不算未指派、仍算全部；有分校的照算各校。純老師、只管部分分校的管理員沒分校＝未指派。
  // includeUnassigned 拿掉了：分校視角不再補沒分校的人。借 seed 帳號（@demo.clessia.app，固定），獨立 org，測完刪
  it('未指派（#3651）：列上旗標與人數兩條路一致；帶 includeUnassigned 也不補沒分校的人', async () => {
    const demoOrg = ctx.orgId;
    let org = '';
    const pick = async (having: string, n = 1) =>
      (
        await q<{ user_id: string }>(
          `select r.user_id from user_roles r join ba_user u on u.id = r.user_id
            where u.email like '%@demo.clessia.app'
            group by r.user_id having ${having} order by r.user_id limit ${n}`,
        )
      ).map((x) => x.user_id);
    const wideSql = "r.role = 'admin' and (r.permissions ? 'all_campuses' or r.permissions ? '*')";
    try {
      const wide = await pick(`bool_or(${wideSql}) and not bool_or(r.role = 'teacher')`, 2);
      const [teacher] = await pick("bool_and(r.role = 'teacher')");
      const [limited] = await pick(
        "bool_and(r.role = 'admin') and not bool_or(r.permissions ? 'all_campuses' or r.permissions ? '*')",
      );
      expect(wide).toHaveLength(2);
      expect(teacher && limited).toBeTruthy();
      [{ id: org }] = (await q<{ id: string }>(
        "insert into organizations (name) values ('契約：#3651 未指派') returning id",
      )) as [{ id: string }];
      const [campus] = await q<{ id: string }>(
        "insert into campuses (org_id, name) values ($1, '契約：#3651 分校') returning id",
        [org],
      );
      const add = async (user: string, name: string) =>
        (
          await q<{ id: string }>(
            'insert into staff (org_id, user_id, display_name) values ($1, $2, $3) returning id',
            [org, user, name],
          )
        )[0]!.id;
      const wideNone = await add(wide[0]!, '看得到全部、沒分校');
      const wideOne = await add(wide[1]!, '看得到全部、有一間');
      const teacherNone = await add(teacher!, '純老師、沒分校');
      const limitedNone = await add(limited!, '只管部分、沒分校');
      await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [
        wideOne,
        campus!.id,
      ]);
      ctx.orgId = org;
      ctx.campusScope = null;
      for (const usePool of [true, false]) {
        const { status, body } = await hit('/api/staff?pageSize=0', usePool);
        expect(status).toBe(200);
        const flag = Object.fromEntries(body.data.map((s) => [s.id, s['campusUnassigned']]));
        expect(flag).toEqual({
          [wideNone]: false,
          [wideOne]: false,
          [teacherNone]: true,
          [limitedNone]: true,
        });
        expect(body.summary['campusCounts']).toEqual({
          total: 4,
          unassigned: 2,
          byCampus: { [campus!.id]: 1 },
        });
        const picked = await hit(
          `/api/staff?pageSize=0&campusIds=${campus!.id}&includeUnassigned=true`,
          usePool,
        );
        expect(picked.status).toBe(200);
        expect(picked.body.data.map((s) => s.id)).toEqual([wideOne]);
      }
    } finally {
      ctx.campusScope = null;
      ctx.orgId = demoOrg;
      if (org) {
        await q(
          'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
          [org],
        );
        await q('delete from staff where org_id = $1', [org]);
        await q('delete from campuses where org_id = $1', [org]);
        await q('delete from organizations where id = $1', [org]);
      }
    }
  });

  it('chip 人數等於直接數 DB：不受限各分校與未指派、受限只有範圍內（兩條路都是）', async () => {
    // 未指派照 #3651：沒分校列，而且不是「管理員、不是老師、有 all_campuses 或 *」的人
    const [unassignedDb] = await q<{ n: number }>(
      `select count(*)::int n from staff s
        where s.org_id = $1 and s.status <> 'archived'
          and not exists (select 1 from staff_campuses sc join campuses cp on cp.id = sc.campus_id
                           where sc.staff_id = s.id)
          and not (exists (select 1 from user_roles r where r.user_id = s.user_id and r.role = 'admin'
                             and (r.permissions ? 'all_campuses' or r.permissions ? '*'))
                   and not exists (select 1 from user_roles r where r.user_id = s.user_id
                                    and r.role = 'teacher'))`,
      [ctx.orgId],
    );
    const rows = await q<{ campus_id: string | null; n: number }>(
      `select sc.campus_id, count(distinct s.id)::int n
         from staff s
         left join (staff_campuses sc join campuses cp on cp.id = sc.campus_id) on sc.staff_id = s.id
        where s.org_id = $1 and s.status <> 'archived'
        group by sc.campus_id`,
      [ctx.orgId],
    );
    const [all] = await q<{ n: number }>(
      "select count(*)::int n from staff where org_id = $1 and status <> 'archived'",
      [ctx.orgId],
    );
    const byCampus = Object.fromEntries(
      rows.filter((r) => r.campus_id).map((r) => [r.campus_id, r.n] as const),
    );
    const one = campuses.find((id) => byCampus[id])!;
    const [inOne] = await q<{ n: number }>(
      `select count(distinct s.id)::int n from staff s join staff_campuses sc on sc.staff_id = s.id
        where s.org_id = $1 and s.status <> 'archived' and sc.campus_id = $2`,
      [ctx.orgId, one],
    );
    for (const usePool of [true, false]) {
      ctx.campusScope = null;
      const open = (await hit('/api/staff?pageSize=0', usePool)).body.summary['campusCounts'] as {
        total: number;
        unassigned: number;
        byCampus: Record<string, number>;
      };
      expect(open.total).toBe(all!.n);
      expect(open.unassigned).toBe(unassignedDb!.n);
      expect(open.byCampus).toEqual(byCampus);
      ctx.campusScope = [one];
      const limited = (await hit('/api/staff?pageSize=0', usePool)).body.summary['campusCounts'];
      expect(limited).toEqual({ total: inOne!.n, unassigned: null, byCampus: { [one]: inOne!.n } });
    }
    ctx.campusScope = null;
  });

  // 擁有者 12-05 正式站：bootstrap 建的帳號沒有 staff_campuses。不受限者按「全部」（不帶 campusIds）
  // 要列出他 —— 跟 chip「全部」的人數（campusChipCounts.total，含未指派）同一個口徑
  it('「全部」列出沒有分校的人（兩條路都是），人數跟 chip 全部一致', async () => {
    const demoOrg = ctx.orgId;
    let org = '';
    try {
      [{ id: org }] = (await q<{ id: string }>(
        "insert into organizations (name) values ('契約：全部含未指派') returning id",
      )) as [{ id: string }];
      const [campus] = await q<{ id: string }>(
        "insert into campuses (org_id, name) values ($1, '契約：全部分校') returning id",
        [org],
      );
      const [other] = await q<{ id: string }>(
        // 只借 seed 機構的人（#2881）：全庫借會借到別支契約暫建、隨時被刪的帳號
        `select id from ba_user where id <> $1 and id in (select user_id from staff where org_id = '${SEED_ORG_ID}') order by id limit 1`,
        [ctx.userId],
      );
      const [owner] = await q<{ id: string }>(
        `insert into staff (org_id, user_id, display_name) values ($1, $2, '擁有者（沒分校）') returning id`,
        [org, ctx.userId],
      );
      const [withCampus] = await q<{ id: string }>(
        `insert into staff (org_id, user_id, display_name) values ($1, $2, '有分校') returning id`,
        [org, other!.id],
      );
      await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [
        withCampus!.id,
        campus!.id,
      ]);
      ctx.orgId = org;
      ctx.campusScope = null;
      for (const usePool of [true, false]) {
        const { status, body } = await hit('/api/staff?pageSize=0', usePool);
        expect(status).toBe(200);
        expect(body.data.map((s) => s.id).sort()).toEqual([owner!.id, withCampus!.id].sort());
        expect(body.summary['campusCounts']).toEqual({
          total: 2,
          unassigned: 1,
          byCampus: { [campus!.id]: 1 },
        });
      }
    } finally {
      ctx.orgId = demoOrg;
      if (org) {
        await q(
          'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
          [org],
        );
        await q('delete from staff where org_id = $1', [org]);
        await q('delete from campuses where org_id = $1', [org]);
        await q('delete from organizations where id = $1', [org]);
      }
    }
  });

  // 審核席突變（#2812）：chip 人數「不含封存」兩條路都要守 —— 一位封存、有分校的人不能被算進去
  it('chip 人數不算封存的人（兩條路都是）', async () => {
    const demoOrg = ctx.orgId;
    let org = '';
    try {
      [{ id: org }] = (await q<{ id: string }>(
        "insert into organizations (name) values ('契約：chip 不算封存') returning id",
      )) as [{ id: string }];
      const [campus] = await q<{ id: string }>(
        "insert into campuses (org_id, name) values ($1, '契約：chip 分校') returning id",
        [org],
      );
      const [other] = await q<{ id: string }>(
        // 只借 seed 機構的人（#2881）：全庫借會借到別支契約暫建、隨時被刪的帳號
        `select id from ba_user where id <> $1 and id in (select user_id from staff where org_id = '${SEED_ORG_ID}') order by id limit 1`,
        [ctx.userId],
      );
      for (const [user, status] of [
        [ctx.userId, 'active'],
        [other!.id, 'archived'],
      ] as const) {
        const [s] = await q<{ id: string }>(
          `insert into staff (org_id, user_id, display_name, status) values ($1, $2, $3, $4) returning id`,
          [org, user, `chip ${status}`, status],
        );
        await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [
          s!.id,
          campus!.id,
        ]);
      }
      ctx.orgId = org;
      ctx.campusScope = null;
      for (const usePool of [true, false]) {
        const { status, body } = await hit('/api/staff?pageSize=0', usePool);
        expect(status).toBe(200);
        // 清單（不帶狀態）兩位都在，chip 只算在職那位
        expect(body.data).toHaveLength(2);
        expect(body.summary['campusCounts']).toEqual({
          total: 1,
          unassigned: 0,
          byCampus: { [campus!.id]: 1 },
        });
      }
    } finally {
      ctx.orgId = demoOrg;
      if (org) {
        await q(
          'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
          [org],
        );
        await q('delete from staff where org_id = $1', [org]);
        await q('delete from campuses where org_id = $1', [org]);
        await q('delete from organizations where id = $1', [org]);
      }
    }
  });

  it('有資料可比（不是兩邊都空）：不受限時有人、有分校、有科目、章節分得開', async () => {
    const { body } = await hit('/api/staff?pageSize=0', true);
    // #2673 起 demo 機構是 9 位人員（六位老師、櫃台、離職老師、掃碼機台）
    expect(body.data.length).toBeGreaterThan(5);
    expect(body.data.some((s) => (s['campusIds'] as unknown[]).length > 0)).toBe(true);
    expect(body.data.some((s) => (s['subjectNames'] as unknown[]).length > 0)).toBe(true);
    const byRole = body.summary['byRole'] as Record<string, number>;
    expect(byRole['admin']).toBeGreaterThan(0);
    expect(byRole['teacher']).toBeGreaterThan(0);
  });
});
