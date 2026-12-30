import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { modeNow, parseCardPeriods } from '../lib/attendance-mode';
import { cardPeriodsOf } from '../test-utils/card-periods';

import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { createMultiOrgDb } from '../test-utils/multi-org-db';
import * as campusesRoute from './campuses';

describe('buildCampusSummary', () => {
  it('builds global campus summary counts from filtered rows', () => {
    const buildCampusSummary = (campusesRoute as Record<string, unknown>)['buildCampusSummary'] as
      | ((rows: Array<{ is_active: boolean }>) => {
          total: number;
          activeCount: number;
          inactiveCount: number;
        })
      | undefined;

    expect(buildCampusSummary).toBeTypeOf('function');

    const summary = buildCampusSummary?.([
      { is_active: true },
      { is_active: false },
      { is_active: true },
    ]);

    expect(summary).toEqual({
      total: 3,
      activeCount: 2,
      inactiveCount: 1,
    });
  });

  /**
   * #751：三個數字要對得起來。
   *
   * `activeCount` / `inactiveCount` 一直是從**未套 `isActive` 篩選**的 rows 算的
   * （`campuses.ts` 那行註解：「summary 不套用 isActive filter，永遠反映全機構的
   * 真實總數」），但 `total` 原本是主清單查詢的 `count`，那一支**有**套篩選。
   * 於是隱藏停用分校時畫面印出「12 個分校 / 12 啟用中 / 1 已停用」—— 12 ≠ 12+1。
   *
   * **上面那條既有測試沒抓到，是因為它給的 rows.length 與 total 剛好相等。**
   * 這一條刻意讓兩者不一致。
   */
  it('#751 總數含停用 —— 三個數字必須自洽，不受清單篩選影響', () => {
    const buildCampusSummary = (campusesRoute as Record<string, unknown>)['buildCampusSummary'] as (
      rows: Array<{ is_active: boolean }>,
    ) => { total: number; activeCount: number; inactiveCount: number };

    // 全機構 3 間（2 啟用 1 停用），而清單當下只顯示啟用的那 2 間
    const summary = buildCampusSummary([
      { is_active: true },
      { is_active: false },
      { is_active: true },
    ]);

    expect(summary.total).toBe(3);
    expect(summary.activeCount).toBe(2);
    expect(summary.inactiveCount).toBe(1);
    expect(summary.total).toBe(summary.activeCount + summary.inactiveCount);
  });
});

/**
 * 分校範圍要套在**清單與統計兩支查詢上**（#515 下半）。
 *
 * `campuses.ts:156` 與 `:183` 各套一次 `applyCampusFilter(…, 'id', campusScope)`，
 * 而 `:182` 的註解寫著理由：**「統計要跟清單同範圍，否則『共 5 間』配上 2 列」**。
 *
 * **所以這裡釘的是次數不是「有出現過」** —— 兩處產生同樣形狀的呼叫，
 * 只斷言「有出現」的話，其中一處掉了另一處仍然滿足（attendance 那支實測過：
 * 拿掉其中一處，`toContainEqual` 版本照樣綠）。
 *
 * 這條只能斷言查詢形狀：替身回的是固定資料，條件下對下錯回一樣的東西。
 */
describe('GET /api/campuses —— 分校範圍要套在清單與統計兩支查詢上', () => {
  function fakeSupabase() {
    const inCalls: Array<{ column: string; values: string[] }> = [];
    const builder: Record<string, unknown> = {};
    const chain = () => builder as never;

    Object.assign(builder, {
      select: () => chain(),
      eq: () => chain(),
      ilike: () => chain(),
      order: () => chain(),
      range: () => chain(),
      in: (column: string, values: readonly string[]) => {
        inCalls.push({ column, values: [...values] });
        return chain();
      },
      then: (resolve: (value: { data: unknown[]; count: number; error: null }) => unknown) =>
        resolve({ data: [], count: 0, error: null }),
    });

    return { inCalls, from: () => builder };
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
      set('campusScope', campusScope);
      await next();
    });
    app.route('/', campusesRoute.default as unknown as Hono);

    const res = await app.request('/');
    expect(res.status).toBe(200);

    return supabase.inCalls;
  }

  it('受限管理員：清單與統計各帶一次他的分校清單', async () => {
    const inCalls = await list(['campus-1']);

    const scoped = inCalls.filter((call) => call.column === 'id');
    expect(scoped).toHaveLength(2);
    for (const call of scoped) {
      expect(call.values).toEqual(['campus-1']);
    }
  });

  it('不受分校限制時兩支都不下這個條件（確認上一條不是無腦通過）', async () => {
    const inCalls = await list(null);

    expect(inCalls.some((call) => call.column === 'id')).toBe(false);
  });
});

/**
 * **#837：分校的稽核 `details` 全是 `{}`** —— `update` 只留改完後的名字，
 * 「這一筆改了什麼」完全查不到（labor-8 實按比對六種 `resource_type` 時發現）。
 *
 * 分校是 13 個實例的實體、改名／停用是行政上會被追問的動作 ——
 * 稽核答得出誰／何時、答不出改成什麼，等於只有一半。
 *
 * ⚠️ **工單說「五顆都補」，而 API 只有三個端點**：UI 的停用／啟用走的是
 * `PUT /{id}`（改 `is_active`），所以那五次操作在稽核上是
 * `create` / `update` ×3 / `delete`。三個端點補完就涵蓋五顆。
 */
describe('campuses 的稽核 details（#837）', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  const CAMPUS = '00000000-0000-0000-0000-0000000000c1';
  const BEFORE = {
    id: CAMPUS,
    name: '中正分校',
    address: '舊地址',
    phone: null,
    is_active: true,
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  };

  // 真的照條件過濾的替身 —— 路由先以 org 範圍讀「改動前那一列」（#966 B1），
  // 回固定資料的替身分不出條件有沒有下對
  const fakeDb = () => createMultiOrgDb({ campuses: [{ ...BEFORE, org_id: ORG }] });

  async function request(path: string, method: string, body?: unknown) {
    const db = fakeDb();
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', db.client);
      set('orgId', ORG);
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', null);
      await next();
    });
    app.route('/', campusesRoute.default as unknown as Hono);

    const res = await app.request(path, {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    // 稽核是 fire-and-forget，等它落地
    await new Promise((resolve) => setTimeout(resolve, 0));

    return { status: res.status, auditRows: db.rows('audit_logs') };
  }

  it('改名：details 記得下 from 與 to，只含這次送出的欄位', async () => {
    const { status, auditRows } = await request(`/${CAMPUS}`, 'PUT', { name: '中正旗艦校' });

    expect(status).toBe(200);
    const row = auditRows.find((r) => r['action'] === 'update');
    expect(row?.['details']).toEqual({
      fields: ['name'],
      from: { name: '中正分校' },
      to: { name: '中正旗艦校' },
    });
  });

  // 停用走的是同一支 PUT —— 所以它也要記得下 is_active 的 before
  it('停用：details 的 from 記得下原本是啟用的', async () => {
    const { auditRows } = await request(`/${CAMPUS}`, 'PUT', { isActive: false });

    const row = auditRows.find((r) => r['action'] === 'update');
    expect(row?.['details']).toEqual({
      fields: ['is_active'],
      from: { is_active: true },
      to: { is_active: false },
    });
  });

  it('刪除：details 是刪前快照，不含 created_at 這類不是人改的欄位', async () => {
    const { auditRows } = await request(`/${CAMPUS}`, 'DELETE');

    const row = auditRows.find((r) => r['action'] === 'delete');
    expect(row?.['details']).toEqual({
      name: '中正分校',
      address: '舊地址',
      phone: null,
      is_active: true,
    });
    expect(row?.['details']).not.toHaveProperty('created_at');
  });
});

/**
 * 點名方式只有分校一層（12-05 拿掉機構層），一定有值 —— 不收 null（沒有機構可跟）。
 *
 * 改它要 `manage_org_settings` ——
 * 分校這支 PUT 本身只要 admin，若不另擋，沒有那個權限的管理員就改得到這個開關。
 * 受分校限制的管理員也只能改自己管的分校。
 */
describe('PUT /api/campuses/:id —— 出勤模式（#1112）', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  const MINE = '00000000-0000-0000-0000-0000000000c1';
  const THEIRS = '00000000-0000-0000-0000-0000000000c2';
  const row = (id: string) => ({
    id,
    org_id: ORG,
    name: id === MINE ? '中正' : '信義',
    address: null,
    phone: null,
    is_active: true,
    card_periods: cardPeriodsOf('daily_checkin'),
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  });

  async function put(
    id: string,
    body: unknown,
    who: {
      permissions?: string[];
      campusScope?: readonly string[] | null;
      periods?: string;
    } = {},
  ) {
    const mine = who.periods ? { ...row(MINE), card_periods: who.periods } : row(MINE);
    const db = createMultiOrgDb({ campuses: [mine, row(THEIRS)] });
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', db.client);
      set('orgId', ORG);
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('permissions', who.permissions ?? ['manage_org_settings']);
      set('campusScope', who.campusScope ?? null);
      await next();
    });
    app.route('/', campusesRoute.default as unknown as Hono);
    const res = await app.request(`/${id}`, {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const raw = db.rows('campuses').find((r) => r['id'] === id)!['card_periods'] as string;
    const stored = modeNow(parseCardPeriods(raw));
    const audit = db.rows('audit_logs');
    return { status: res.status, body: (await res.json()) as any, stored, raw, audit };
  }

  it('有 manage_org_settings：寫得進去，回應帶 attendanceMode', async () => {
    const { status, body, stored } = await put(MINE, { attendanceMode: 'per_session' });

    expect(status).toBe(200);
    expect(stored).toBe('per_session');
    expect(body.data.attendanceMode).toBe('per_session');
  });

  // #3493：以前切換過的時段是舊課的依據，表單每次存都帶點名方式，沒換就不能洗掉
  it('切換過的分校存別的欄位（帶同一個點名方式）：時段原樣留著，稽核不寫時段', async () => {
    const periods =
      '{("2026-03-01 00:00:00+08","2026-06-01 00:00:00+08"],("2026-09-01 00:00:00+08",)}';
    const { status, raw, audit } = await put(
      MINE,
      { attendanceMode: 'daily_checkin', phone: '02-1234-5678' },
      { periods },
    );
    expect(status).toBe(200);
    expect(raw).toBe(periods);
    expect(JSON.stringify(audit)).toContain('phone');
    expect(JSON.stringify(audit)).not.toContain('card_periods');
  });

  it('null 不收（沒有「跟機構走」了）：400，原值不動', async () => {
    const { status, stored } = await put(MINE, { attendanceMode: null });

    expect(status).toBe(400);
    expect(stored).toBe('daily_checkin');
  });

  it('沒有 manage_org_settings：403，沒寫', async () => {
    const { status, stored } = await put(
      MINE,
      { attendanceMode: 'per_session' },
      { permissions: ['basic_operations'] },
    );

    expect(status).toBe(403);
    expect(stored).toBe('daily_checkin');
  });

  it('沒有 manage_org_settings 但只改名：不受這道影響', async () => {
    const { status } = await put(MINE, { name: '中正旗艦' }, { permissions: [] });

    expect(status).toBe(200);
  });

  it('受分校限制：改別人管的分校 403，沒寫', async () => {
    const { status, stored } = await put(
      THEIRS,
      { attendanceMode: 'per_session' },
      { campusScope: [MINE] },
    );

    expect(status).toBe(403);
    expect(stored).toBe('daily_checkin');
  });

  it('受分校限制：自己的分校照常', async () => {
    const { status } = await put(MINE, { attendanceMode: 'per_session' }, { campusScope: [MINE] });

    expect(status).toBe(200);
  });
});

/** R9 B（#3246）。SQL 條件（別校、請假、NULL 卡）由 daily-checkins-per-campus 契約對真 DB 驗 */
describe('分校切換點名方式：本月已有出勤就擋（#3246）', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  const ID = '00000000-0000-0000-0000-0000000000c1';
  const today = getCurrentTaipeiDateString();
  const lastMonth = addDaysToDateString(`${today.slice(0, 7)}-01`, -1);
  const record = (date: string) => ({
    id: 'r1',
    org_id: ORG,
    status: 'present',
    events: { campus_id: ID, event_date: date },
  });

  async function call(records: Array<Record<string, unknown>>, body?: unknown, broken = false) {
    const db = createMultiOrgDb({
      campuses: [
        { id: ID, org_id: ORG, name: '中正', card_periods: cardPeriodsOf('daily_checkin') },
      ],
      attendance_records: records,
      daily_checkins: [],
    });
    const real = db.client as { from: (table: string) => unknown };
    const failing: unknown = new Proxy(
      {},
      {
        get: (_t, key) =>
          key === 'then'
            ? (done: (r: unknown) => void) => done({ data: null, error: { message: 'boom' } })
            : () => failing,
      },
    );
    const client = {
      from: (table: string) =>
        broken && table === 'attendance_records' ? failing : real.from(table),
    };
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', client);
      set('orgId', ORG);
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', null);
      await next();
    });
    app.route('/', campusesRoute.default as unknown as Hono);
    const res = await app.request(
      `/${ID}`,
      body
        ? {
            method: 'PUT',
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json' },
          }
        : {},
    );
    return {
      status: res.status,
      body: (await res.json()) as any,
      stored: modeNow(parseCardPeriods(db.rows('campuses')[0]!['card_periods'] as string)),
    };
  }

  it('本月有紀錄：409 帶原因、沒寫；GET 回 attendanceModeLocked', async () => {
    const res = await call([record(today)], { attendanceMode: 'per_session' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: '這個月已有出勤紀錄，下個月 1 日起才能切換點名方式',
      code: 'ATTENDANCE_MODE_LOCKED',
    });
    expect(res.stored).toBe('daily_checkin');
    expect((await call([record(today)])).body.data.attendanceModeLocked).toBe(true);
  });

  it('只有上個月的紀錄：可以切', async () => {
    const res = await call([record(lastMonth)], { attendanceMode: 'per_session' });
    expect(res.status).toBe(200);
    expect(res.stored).toBe('per_session');
    expect((await call([record(lastMonth)])).body.data.attendanceModeLocked).toBe(false);
  });

  it('讀不到出勤：500、沒寫，不當成可以切', async () => {
    const res = await call([], { attendanceMode: 'per_session' }, true);
    expect(res.status).toBe(500);
    expect(res.stored).toBe('daily_checkin');
    expect((await call([], undefined, true)).status).toBe(500);
  });
});

/**
 * #1073：分校的帳戶資訊覆寫。null／空白 = 沿用機構預設。
 * 門檻是 `manage_finance`（跟機構預設同一個）—— 改帳號等於改家長匯款的去向。
 */
describe('PUT /api/campuses/:id —— 帳戶資訊（#1073）', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  const ID = '00000000-0000-0000-0000-0000000000c1';

  async function put(body: unknown, permissions: string[]) {
    const db = createMultiOrgDb({
      campuses: [
        {
          id: ID,
          org_id: ORG,
          name: '中正',
          address: null,
          phone: null,
          is_active: true,
          card_periods: cardPeriodsOf('daily_checkin'),
          payment_info: null,
          created_at: '2026-01-01',
          updated_at: '2026-01-01',
        },
      ],
    });
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', db.client);
      set('orgId', ORG);
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('permissions', permissions);
      set('campusScope', null);
      await next();
    });
    app.route('/', campusesRoute.default as unknown as Hono);
    const res = await app.request(`/${ID}`, {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return {
      status: res.status,
      body: (await res.json()) as any,
      stored: db.rows('campuses')[0]?.['payment_info'],
    };
  }

  it('有 manage_finance：寫得進去，回應帶 paymentInfo', async () => {
    const { status, body, stored } = await put({ paymentInfo: '中正專戶\n帳號 999' }, [
      'manage_finance',
    ]);

    expect(status).toBe(200);
    expect(stored).toBe('中正專戶\n帳號 999');
    expect(body.data.paymentInfo).toBe('中正專戶\n帳號 999');
  });

  it('清成空白 = 改回沿用機構預設（存 null）', async () => {
    const { status, stored } = await put({ paymentInfo: '   ' }, ['manage_finance']);

    expect(status).toBe(200);
    expect(stored).toBeNull();
  });

  it('只有 manage_org_settings（改得了出勤模式）也不能改帳戶資訊：403，沒寫', async () => {
    const { status, stored } = await put({ paymentInfo: '詐騙帳戶' }, ['manage_org_settings']);

    expect(status).toBe(403);
    expect(stored).toBeNull();
  });
});

/**
 * #1133（c1）：`GET /{id}` 原本 `select('*').eq('id', id)`，沒有 org 條件 ——
 * 任一 org 的管理員拿到 id 就讀得到別 org 的分校。同檔 PUT／DELETE 早就走 `findInOrg`。
 * 順帶：受分校限制的管理員只能改／刪自己管的分校（清單已照範圍縮，寫得到的 = 看得到的）。
 */
describe('campuses —— org 與分校範圍（#1133）', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  const OTHER_ORG = '00000000-0000-0000-0000-0000000000bb';
  const MINE = '00000000-0000-0000-0000-0000000000c1';
  const THEIRS = '00000000-0000-0000-0000-0000000000c2';
  const FOREIGN = '00000000-0000-0000-0000-0000000000c9';
  const row = (id: string, orgId = ORG) => ({
    id,
    org_id: orgId,
    name: id,
    address: null,
    phone: null,
    is_active: true,
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  });

  async function call(method: string, id: string, campusScope: readonly string[] | null = null) {
    const db = createMultiOrgDb({
      campuses: [row(MINE), row(THEIRS), row(FOREIGN, OTHER_ORG)],
    });
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', db.client);
      set('orgId', ORG);
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', campusScope);
      await next();
    });
    app.route('/', campusesRoute.default as unknown as Hono);
    const res = await app.request(`/${id}`, {
      method,
      ...(method === 'PUT'
        ? { body: JSON.stringify({ name: '改' }), headers: { 'content-type': 'application/json' } }
        : {}),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { status: res.status, rows: db.rows('campuses') };
  }

  it('GET 別 org 的分校：404（跟不存在一樣）', async () => {
    expect((await call('GET', FOREIGN)).status).toBe(404);
  });

  it('GET 本 org 的分校：200', async () => {
    expect((await call('GET', MINE)).status).toBe(200);
  });

  it('受限管理員 PUT 別人管的分校：403，名字沒變', async () => {
    const { status, rows } = await call('PUT', THEIRS, [MINE]);
    expect(status).toBe(403);
    expect(rows.find((r) => r['id'] === THEIRS)?.['name']).toBe(THEIRS);
  });

  it('受限管理員 DELETE 別人管的分校：403，沒刪', async () => {
    const { status, rows } = await call('DELETE', THEIRS, [MINE]);
    expect(status).toBe(403);
    expect(rows.some((r) => r['id'] === THEIRS)).toBe(true);
  });

  it('受限管理員改自己的分校：照常', async () => {
    expect((await call('PUT', MINE, [MINE])).status).toBe(200);
  });
});

/**
 * #1314 SE3：A6 的新增分校表單就有出勤模式與帳戶。門檻跟 PUT 一樣 ——
 * 不擋的話，沒有 manage_org_settings／manage_finance 的人改用「新建一個分校」就繞過了。
 */
describe('POST /api/campuses —— 出勤模式與帳戶（#1314 SE3）', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';

  async function post(body: unknown, permissions: string[]) {
    const db = createMultiOrgDb({ campuses: [], audit_logs: [], profiles: [] });
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', db.client);
      set('orgId', ORG);
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('permissions', permissions);
      set('campusScope', null);
      await next();
    });
    app.route('/', campusesRoute.default as unknown as Hono);
    const res = await app.request('/', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { status: res.status, rows: db.rows('campuses'), audits: db.rows('audit_logs') };
  }

  it('新增時寫了出勤模式、帳戶 → 稽核查得到（帳戶要 manage_finance 才能寫，寫了什麼要留痕）', async () => {
    const { audits } = await post(
      { name: '新店', attendanceMode: 'per_session', paymentInfo: '新店專戶' },
      ['manage_org_settings', 'manage_finance'],
    );
    const audit = audits.find((r) => r['action'] === 'create');
    expect(audit?.['details']).toMatchObject({
      to: { attendance_mode: 'per_session', payment_info: '新店專戶' },
    });
  });

  it('有權限：兩欄寫得進去（帳戶空白存 null）', async () => {
    const { status, rows } = await post(
      { name: '新店', attendanceMode: 'per_session', paymentInfo: '新店專戶' },
      ['manage_org_settings', 'manage_finance'],
    );
    expect(status).toBe(201);
    expect(rows[0]).toMatchObject({ card_periods: '{}', payment_info: '新店專戶' });

    const blank = await post({ name: '木柵', paymentInfo: '  ' }, ['manage_finance']);
    expect(blank.rows[0]?.['payment_info']).toBeNull();
  });

  it('新增時帶 null 點名方式：400，沒建（只有分校一層，一定要有值）', async () => {
    const { status, rows } = await post({ name: '新店', attendanceMode: null }, [
      'manage_org_settings',
    ]);
    expect(status).toBe(400);
    expect(rows).toHaveLength(0);
  });

  it('帶出勤模式但沒有 manage_org_settings：403，沒建', async () => {
    const { status, rows } = await post({ name: '新店', attendanceMode: 'per_session' }, [
      'manage_finance',
    ]);
    expect(status).toBe(403);
    expect(rows).toHaveLength(0);
  });

  it('帶帳戶但沒有 manage_finance：403，沒建', async () => {
    const { status, rows } = await post({ name: '新店', paymentInfo: '詐騙帳戶' }, [
      'manage_org_settings',
    ]);
    expect(status).toBe(403);
    expect(rows).toHaveLength(0);
  });

  it('兩欄都不帶：不需要任何細部權限', async () => {
    expect((await post({ name: '新店' }, [])).status).toBe(201);
  });
});

/**
 * #2677：分校營業時間（櫃台時間）。單行自由文字、上限 60、空白存 null；
 * 跟電話一樣只要能改分校就能改（不另設權限，是對外聯絡資訊）。
 */
describe('分校營業時間（#2677）', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  const ID = '00000000-0000-0000-0000-0000000000c1';

  async function send(method: 'PUT' | 'POST', body: unknown) {
    const db = createMultiOrgDb({
      campuses: [
        {
          id: ID,
          org_id: ORG,
          name: '中正',
          address: null,
          phone: null,
          business_hours: null,
          is_active: true,
          created_at: '2026-01-01',
          updated_at: '2026-01-01',
        },
      ],
    });
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', db.client);
      set('orgId', ORG);
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('permissions', []);
      set('campusScope', null);
      await next();
    });
    app.route('/', campusesRoute.default as unknown as Hono);
    const res = await app.request(method === 'PUT' ? `/${ID}` : '/', {
      method,
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { status: res.status, body: (await res.json()) as any, rows: db.rows('campuses') };
  }

  it('修改：寫得進去、去空白，回應帶 businessHours', async () => {
    const { status, body, rows } = await send('PUT', { businessHours: ' 週一至週五 14:00–21:00 ' });
    expect(status).toBe(200);
    expect(rows[0]?.['business_hours']).toBe('週一至週五 14:00–21:00');
    expect(body.data.businessHours).toBe('週一至週五 14:00–21:00');
  });

  it('修改：清成空白存 null（整行不顯示，不是存一段空白）', async () => {
    const { status, rows } = await send('PUT', { businessHours: '   ' });
    expect(status).toBe(200);
    expect(rows[0]?.['business_hours']).toBeNull();
  });

  it('修改：超過 60 字或含換行 → 400，沒寫', async () => {
    for (const bad of ['長'.repeat(61), '週一\n週二']) {
      const { status, rows } = await send('PUT', { businessHours: bad });
      expect(status).toBe(400);
      expect(rows[0]?.['business_hours']).toBeNull();
    }
  });

  it('新增：帶營業時間存進去、稽核留痕；不帶則 null', async () => {
    const withHours = await send('POST', { name: '新店', businessHours: '每天 9:00–18:00' });
    expect(withHours.status).toBe(201);
    expect(withHours.rows.find((r) => r['name'] === '新店')?.['business_hours']).toBe(
      '每天 9:00–18:00',
    );
    const without = await send('POST', { name: '木柵' });
    expect(without.rows.find((r) => r['name'] === '木柵')?.['business_hours']).toBeNull();
  });
});
