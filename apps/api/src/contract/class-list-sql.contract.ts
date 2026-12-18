import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { Hono } from 'hono';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadClassListViaSql, type ClassListParams } from '../lib/class-list-sql';
import classesRoute from '../routes/classes';

/**
 * **`GET /api/classes` 的列表 SQL 與原本的 PostgREST 查詢對真 DB 逐欄相同**（#1595 P2，計畫席 12-18）。
 *
 * 對照組（oracle）是**原本路由裡那支 PostgREST 查詢**，原樣抄在這裡（正式碼已經不用它）：同一組參數各跑一次，
 * 列要逐欄相同、總數相同。涵蓋分校範圍（不受限／一間／兩間／沒指派）× 搜尋、課程、啟用、歷史班級、分頁。
 *
 * **別的 org**：自建 org B，故意讓它的班指到 org A 的分校與課程（FK 不擋跨 org）。SQL 少了 `org_id = $1`，
 * org B 的班就會混進 org A 的列表 → 跟 oracle 不同而且「別 org 的班」那條會紅。測完刪掉。
 *
 * **整支請求不碰 REST**：路由那條把 `supabase` 換成一碰就丟的替身，列表、統計、最新考試照樣 200。
 *
 * **經過路由的授權與分頁**（審核席二讀 R1／R2）：受限管理員（`campusScope = [A]`）只看到 A 的班、指名 B 也撐不大；
 * `page=2` 拿到的是第二頁。這兩件事在路由組參數時決定（`campusFilterIds`、`offset`），只測 SQL 那層守不到。
 *
 * **排序與更新者**（Q7／Q10）：org B 另放三個 `created_at` 錯開的班（其中一個有 `updated_by`），
 * seed 的班多半同一刻建立、`updated_by` 是空的，比 oracle 抓不到「排反了」與「更新者沒帶出來」。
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

/** 原本路由的 select，一字不改 */
const ORIGINAL_SELECT =
  '*, courses(name, grade_levels, is_active, subjects(id, name)), campuses(name), schedules(*, staff(display_name), classrooms(name)), ba_user!updated_by(name)';

/** 原本路由的查詢組法（#1595 P2 之前的 `routes/classes.ts`） */
async function viaRest(supabase: SupabaseClient, p: ClassListParams) {
  let q = supabase
    .from('classes')
    .select(ORIGINAL_SELECT, { count: 'exact' })
    .eq('org_id', p.orgId);
  if (p.search) q = q.ilike('name', `%${p.search}%`);
  if (p.campusIds) q = q.in('campus_id', [...p.campusIds]);
  if (p.courseId) q = q.eq('course_id', p.courseId);
  if (p.isActive !== null) q = q.eq('is_active', p.isActive);
  if (!p.includeHistorical) q = q.or(`end_date.is.null,end_date.gte.${p.today}`);
  q = q.order('created_at', { ascending: false });
  if (p.limit !== null) q = q.range(p.offset, p.offset + p.limit - 1);
  const { data, count, error } = await q;
  if (error) throw new Error(`oracle 失敗：${error.message}`);
  return { rows: (data ?? []) as Record<string, unknown>[], total: count ?? 0 };
}

/** 列的順序在同一刻建立的班之間不定（原本也是），embed 的 schedules 也不排序 → 比內容不比順序 */
const canon = (rows: Record<string, unknown>[]) =>
  [...rows]
    .map((r): Record<string, unknown> => ({
      ...r,
      schedules: [...((r['schedules'] as Array<{ id: string }>) ?? [])].sort((a, b) =>
        a.id.localeCompare(b.id),
      ),
    }))
    .sort((a, b) => String(a['id']).localeCompare(String(b['id'])));

run('GET /api/classes 列表：SQL 與原本的 PostgREST 查詢對真 DB 逐欄相同（#1595 P2）', () => {
  let supabase: SupabaseClient;
  let orgId = '';
  let campuses: string[] = [];
  let someCourse = '';
  let otherOrg = '';
  let editorName = '';
  let tag = '';
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());

  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const base = (over: Partial<ClassListParams> = {}): ClassListParams => ({
    orgId,
    campusIds: null,
    search: null,
    courseId: null,
    isActive: null,
    includeHistorical: false,
    today,
    limit: null,
    offset: 0,
    ...over,
  });

  beforeAll(async () => {
    supabase = createClient(URL!, KEY!);
    // 班最多的 org（seed 的展示機構）；別支契約的暫存機構沒有班或很少
    const [top] = await q<{ org_id: string }>(
      'select org_id from classes group by org_id order by count(*) desc, org_id limit 1',
    );
    orgId = top!.org_id;
    campuses = (
      await q<{ id: string }>('select id from campuses where org_id = $1 order by id', [orgId])
    ).map((r) => r.id);
    expect(campuses.length).toBeGreaterThan(1); // 一間分校的話「只看一間」驗不到
    someCourse = (
      await q<{ course_id: string }>(
        'select course_id from classes where org_id = $1 group by course_id order by count(*) desc, course_id limit 1',
        [orgId],
      )
    )[0]!.course_id;

    // org B 的班：指到 org A 的分校與課程、名稱以 org A 某班開頭
    otherOrg = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#1595 P2 契約：別的 org') returning id",
      )
    )[0]!.id;
    const [aClass] = await q<{ name: string }>(
      'select name from classes where org_id = $1 order by id limit 1',
      [orgId],
    );
    await q('insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)', [
      otherOrg,
      campuses[0],
      someCourse,
      `${aClass!.name}（別 org）`, // (course_id, name) 唯一：前綴同 org A 的班，搜尋照樣中
    ]);

    // Q7／Q10：org B 再放三個 created_at 錯開的班。班名帶 org B 的 id：(course_id, name) 唯一，
    // 兩席同時跑共用 DB 不會撞
    const [editor] = await q<{ id: string; name: string }>(
      "select id, name from ba_user where coalesce(name, '') <> '' order by id limit 1",
    );
    editorName = editor!.name;
    tag = `#1595 Q7 ${otherOrg.slice(0, 8)}`;
    for (const [month, createdAt, updatedBy] of [
      ['一月', '2026-01-01T00:00:00Z', null],
      ['三月', '2026-03-01T00:00:00Z', editor!.id],
      ['二月', '2026-02-01T00:00:00Z', null],
    ] as const) {
      await q(
        `insert into classes (org_id, campus_id, course_id, name, created_at, updated_by)
         values ($1, $2, $3, $4, $5, $6)`,
        [otherOrg, campuses[0], someCourse, `${tag} ${month}`, createdAt, updatedBy],
      );
    }
  });

  afterAll(async () => {
    if (!otherOrg) return;
    await q('delete from classes where org_id = $1', [otherOrg]);
    await q('delete from organizations where id = $1', [otherOrg]);
  });

  const cases: Array<[string, () => Partial<ClassListParams>]> = [
    ['不受限、預設（排除歷史班）', () => ({})],
    ['含歷史班', () => ({ includeHistorical: true })],
    ['只看一間分校', () => ({ campusIds: [campuses[0]!] })],
    ['兩間分校', () => ({ campusIds: campuses.slice(0, 2) })],
    ['沒指派任何分校＝零筆', () => ({ campusIds: [] })],
    ['指定課程', () => ({ courseId: someCourse })],
    ['只看啟用', () => ({ isActive: true })],
    ['只看停用', () => ({ isActive: false })],
    ['搜尋「班」', () => ({ search: '班' })],
    ['搜尋 * 當萬用字元', () => ({ search: '國*班' })],
    ['搜不到', () => ({ search: '不可能有這個班名zz' })],
    [
      '分校＋課程＋啟用＋歷史',
      () => ({
        campusIds: [campuses[0]!],
        courseId: someCourse,
        isActive: true,
        includeHistorical: true,
      }),
    ],
  ];

  it.each(cases)('%s：列與總數逐欄相同', async (_name, over) => {
    const p = base(over());
    const [sql, rest] = await Promise.all([loadClassListViaSql(pool!, p), viaRest(supabase, p)]);
    expect(sql.total).toBe(rest.total);
    expect(canon(sql.rows)).toEqual(canon(rest.rows));
  });

  it('真的有資料可比：預設列表、含 schedules 與課程 embed 的班都至少一班', async () => {
    const { rows } = await loadClassListViaSql(pool!, base({ includeHistorical: true }));
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.some((r) => (r['schedules'] as unknown[]).length > 0)).toBe(true);
    expect(rows.some((r) => r['courses'] !== null)).toBe(true);
  });

  it('分頁：總數同 oracle；各頁接起來＝不分頁的全部，不重複不漏', async () => {
    const all = await loadClassListViaSql(pool!, base({ includeHistorical: true }));
    const size = 3;
    const ids: string[] = [];
    for (let offset = 0; offset < all.total; offset += size) {
      const page = await loadClassListViaSql(
        pool!,
        base({ includeHistorical: true, limit: size, offset }),
      );
      const rest = await viaRest(supabase, base({ includeHistorical: true, limit: size, offset }));
      expect(page.total).toBe(rest.total);
      expect(page.rows.length).toBe(rest.rows.length);
      ids.push(...page.rows.map((r) => r['id'] as string));
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual(all.rows.map((r) => r['id'] as string).sort());
  });

  it('別 org 的班（指到本 org 的分校與課程、同名）不會出現', async () => {
    const bIds = (
      await q<{ id: string }>('select id from classes where org_id = $1', [otherOrg])
    ).map((r) => r.id);
    expect(bIds.length).toBe(4);
    for (const p of [
      base({ includeHistorical: true }),
      base({ campusIds: [campuses[0]!] }),
      base({ courseId: someCourse }),
    ]) {
      const { rows } = await loadClassListViaSql(pool!, p);
      const ids = rows.map((r) => r['id']);
      for (const id of bIds) expect(ids).not.toContain(id);
    }
  });

  /** 只掛 classes 路由的 app；`supabase` 一碰就丟（記在 touched），pool 接真 DB */
  const routeApp = (campusScope: readonly string[] | null) => {
    const touched: string[] = [];
    const noRest = new Proxy(
      {},
      {
        get: (_t, prop) => {
          touched.push(String(prop));
          throw new Error(`碰到 REST：${String(prop)}`);
        },
      },
    );
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', noRest);
      set('orgId', orgId);
      set('userId', 'contract');
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', campusScope);
      set('auth', { pool: { query: pool!.query.bind(pool), end: async () => undefined } });
      await next();
    });
    app.route('/', classesRoute as unknown as Hono);
    const get = async (path: string) => {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      return (await res.json()) as {
        data: Array<{ id: string; campusId: string }>;
        meta: { total: number };
      };
    };
    return { get, touched };
  };

  it('路由整支不碰 REST：supabase 一碰就丟，照樣 200、筆數同 SQL', async () => {
    const { get, touched } = routeApp(null);
    const body = await get('/?pageSize=0&includeHistorical=true');
    const sql = await loadClassListViaSql(pool!, base({ includeHistorical: true }));
    expect(body.data.length).toBe(sql.rows.length);
    expect(touched).toEqual([]);
  });

  it('受限管理員（只管 A 分校）經路由只看到 A 的班；指名 B 分校也撐不大（R1）', async () => {
    // 有班的兩間分校（依 id 排第一的那間不一定有班）；只有一間有班的話「只看到 A」驗不到
    const [a, b] = (
      await q<{ campus_id: string }>(
        'select campus_id from classes where org_id = $1 group by campus_id order by count(*) desc, campus_id limit 2',
        [orgId],
      )
    ).map((r) => r.campus_id);
    expect(b).toBeDefined();

    const { get } = routeApp([a!]);
    const own = await get('/?pageSize=0&includeHistorical=true');
    const onlyA = await loadClassListViaSql(
      pool!,
      base({ includeHistorical: true, campusIds: [a!] }),
    );
    expect(own.data.length).toBeGreaterThan(0);
    expect(own.data.every((r) => r.campusId === a)).toBe(true);
    expect(own.meta.total).toBe(onlyA.total);

    const other = await get(`/?pageSize=0&includeHistorical=true&campusId=${b}`);
    expect(other.data).toEqual([]);
    expect(other.meta.total).toBe(0);
  });

  it('經路由的分頁：page=2 拿到第二頁（跟 SQL 的 offset=pageSize 同一批），不是第一頁（R2）', async () => {
    const size = 3;
    const all = await loadClassListViaSql(pool!, base({ includeHistorical: true }));
    expect(all.total).toBeGreaterThan(size); // 要有第二頁
    const { get } = routeApp(null);
    const p1 = await get(`/?includeHistorical=true&pageSize=${size}&page=1`);
    const p2 = await get(`/?includeHistorical=true&pageSize=${size}&page=2`);
    const second = await loadClassListViaSql(
      pool!,
      base({ includeHistorical: true, limit: size, offset: size }),
    );
    expect(p2.data.map((r) => r.id)).toEqual(second.rows.map((r) => r['id']));
    expect(p2.data.map((r) => r.id)).not.toEqual(p1.data.map((r) => r.id));
  });

  it('排序：created_at 不同的班新的在前（Q7）', async () => {
    const { rows } = await loadClassListViaSql(pool!, base({ orgId: otherOrg, search: tag }));
    expect(rows.map((r) => r['name'])).toEqual([`${tag} 三月`, `${tag} 二月`, `${tag} 一月`]);
  });

  it('有 updated_by 的班帶出更新者名字（ba_user embed，同原本 PostgREST）（Q10）', async () => {
    const p = base({ orgId: otherOrg, search: tag });
    const [sql, rest] = await Promise.all([loadClassListViaSql(pool!, p), viaRest(supabase, p)]);
    const byName = (rows: Record<string, unknown>[], name: string) =>
      rows.find((r) => r['name'] === name)?.['ba_user'];
    expect(byName(sql.rows, `${tag} 三月`)).toEqual({ name: editorName });
    expect(byName(sql.rows, `${tag} 一月`)).toBeNull();
    expect(canon(sql.rows)).toEqual(canon(rest.rows));
  });
});
