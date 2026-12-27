// scope-contract: GET /api/meals
// scope-contract: POST /api/meals/batch
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **餐費兩支端點套分校範圍**（#2138，保留類：授權面），對真的本機 PostgREST 跑 ——
 * 範圍判準是「學生任一報名的班在範圍內」，要 embed `enrollments(classes(campus_id))`，替身量不到。
 *
 * 自建一個 org：兩個分校各一個班，那天兩班都有課；a 只在 C1、b 只在 C2、ab 兩邊都有，
 * 三個人那天都有一筆餐費（80 元、要收費）。
 * 受限 C1 的管理員：讀不到 b（區間、單日的名單與記錄、金額摘要都不含 b），寫 b 整批 404 且 b 不變；
 * 空範圍什麼都看不到；不受限的管理員照舊三個都看得到、寫得到。測完整個 org 刪掉。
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

const ctx: { orgId: string; userId: string; campusScope: string[] | null; failLeave: boolean } = {
  orgId: '',
  userId: '',
  campusScope: null,
  // #2199：讀 leave_requests 失敗的情境 —— 把那張表換成不存在的名字，真的從 PostgREST 拿到錯誤
  failLeave: false,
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
      set(
        'supabase',
        new Proxy(supabase, {
          get(target, prop) {
            if (prop === 'from') {
              return (table: string) =>
                target.from(
                  ctx.failLeave && table === 'leave_requests' ? 'contract_no_such_table' : table,
                );
            }
            const value = Reflect.get(target, prop) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
      );
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', ctx.campusScope);
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('餐費的分校範圍（#2138）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const DAY = '2026-09-01';
  const fx = { c1: '', c2: '', k1: '', a: '', b: '', ab: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#2138 契約：餐費分校範圍') returning id",
      )
    )[0]!.id;
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [ctx.orgId],
    );
    const klass: Record<string, string> = {};
    for (const key of ['c1', 'c2'] as const) {
      const [campus] = await q<{ id: string }>(
        'insert into campuses (org_id, name) values ($1, $2) returning id',
        [ctx.orgId, key],
      );
      fx[key] = campus!.id;
      const [course] = await q<{ id: string }>(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, campus!.id, `數學 ${key}`, subject!.id],
      );
      const [k] = await q<{ id: string }>(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, campus!.id, course!.id, `班 ${key}`],
      );
      klass[key] = k!.id;
      // 單日名單的候選＝那天有課的班的在籍學生
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned')`,
        [ctx.orgId, k!.id, DAY],
      );
    }
    const student = async (name: string, classes: string[]) => {
      const [s] = await q<{ id: string }>(
        "insert into students (org_id, name, grade) values ($1, $2, 'P5') returning id",
        [ctx.orgId, name],
      );
      for (const k of classes) {
        await q(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
           values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
          [ctx.orgId, k, s!.id],
        );
      }
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, true, true, 80)`,
        [ctx.orgId, s!.id, DAY],
      );
      return s!.id;
    };
    fx.k1 = klass['c1']!;
    fx.a = await student('只在一校', [klass['c1']!]);
    fx.b = await student('只在二校', [klass['c2']!]);
    fx.ab = await student('兩校都有', [klass['c1']!, klass['c2']!]);
    // ME1：a 當天下午請半天（有起訖時間的單日假，按日判斷也算）；b 的假在前一天，不算
    for (const [sid, date, from, to] of [
      [fx.a, DAY, '14:00', '15:00'],
      [fx.b, '2026-08-31', null, null],
    ] as const) {
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, start_time, end_time, submitted_by, submitted_by_role)
         values ($1, $2, $3, $3, $4, $5, $6, 'admin')`,
        [ctx.orgId, sid, date, from, to, ctx.userId],
      );
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from meal_records where org_id = $1',
      'delete from leave_requests where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 120_000);

  type Scope = 'all' | 'c1' | 'none';
  const as = async (scope: Scope, path: string, init: RequestInit = {}) => {
    ctx.campusScope = scope === 'all' ? null : scope === 'c1' ? [fx.c1] : [];
    try {
      return await app.request(path, init, env);
    } finally {
      ctx.campusScope = null;
    }
  };
  type Meals = {
    data: Array<{ studentId: string; studentName: string; otherCampusName: string | null }>;
    meta: { total: number; totalAmount: number };
  };
  const get = async (scope: Scope, path: string) => {
    const res = await as(scope, path);
    expect(res.status).toBe(200);
    return (await res.json()) as Meals;
  };
  const ids = (m: Meals) => new Set(m.data.map((r) => r.studentId));
  const batch = (scope: Scope, studentId: string, unitPrice: number) =>
    as(scope, '/api/meals/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date: DAY,
        rows: [{ studentId, ordered: true, chargeable: true, unitPrice }],
      }),
    });
  const priceOf = async (studentId: string) =>
    Number(
      (
        await q<{ unit_price: string }>(
          'select unit_price from meal_records where student_id = $1 and meal_date = $2',
          [studentId, DAY],
        )
      )[0]!.unit_price,
    );

  it('區間查詢：受限 C1 只看得到算在 C1 的記錄（跨校生那份訂在 C1），金額也只算他們', async () => {
    const path = `/api/meals?dateFrom=${DAY}&dateTo=${DAY}`;
    const all = await get('all', path);
    expect(ids(all)).toEqual(new Set([fx.a, fx.b, fx.ab]));
    expect(all.meta).toMatchObject({ total: 3, totalAmount: 240 });

    const c1 = await get('c1', path);
    expect(ids(c1)).toEqual(new Set([fx.a, fx.ab]));
    expect(c1.meta).toMatchObject({ total: 2, totalAmount: 160 });
    expect(JSON.stringify(c1)).not.toContain('只在二校');

    const none = await get('none', path);
    expect(none.data).toEqual([]);
    expect(none.meta).toMatchObject({ total: 0, totalAmount: 0 });
  });

  it('區間查詢指名範圍外的學生（studentId）：受限的拿到空的', async () => {
    const c1 = await get('c1', `/api/meals?dateFrom=${DAY}&dateTo=${DAY}&studentId=${fx.b}`);
    expect(c1.data).toEqual([]);
    expect(c1.meta.total).toBe(0);
  });

  it('單日名單：受限 C1 的候選與摘要都沒有只在 C2 的學生', async () => {
    const path = `/api/meals?date=${DAY}`;
    const all = await get('all', path);
    expect(ids(all)).toEqual(new Set([fx.a, fx.b, fx.ab]));

    const c1 = await get('c1', path);
    expect(ids(c1)).toEqual(new Set([fx.a, fx.ab]));
    expect(c1.meta).toMatchObject({ total: 2, totalAmount: 160 });

    expect((await get('none', path)).data).toEqual([]);
  });

  // ME1（#1314）：單日名單的「今天有請假」—— 按日判斷（計畫席 11-02），半天假也算；別天的假不算
  it('單日名單的 onLeave：當天有假蓋到的學生為 true（含半天假），別天的假不算', async () => {
    const res = await as('all', `/api/meals?date=${DAY}`);
    const body = (await res.json()) as {
      data: Array<{ studentId: string; onLeave: boolean | null }>;
    };
    expect(Object.fromEntries(body.data.map((r) => [r.studentId, r.onLeave]))).toEqual({
      [fx.a]: true,
      [fx.b]: false,
      [fx.ab]: false,
    });
  });

  // #2199（ME1 二讀存活的突變）：讀不到假 ≠ 沒人請假 —— 名單照樣給，onLeave 是 null（不知道），記一行 log
  it('單日名單讀 leave_requests 失敗：照樣 200、每列 onLeave 都是 null、console.error 記一行', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    ctx.failLeave = true;
    try {
      const res = await as('all', `/api/meals?date=${DAY}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Array<{ onLeave: boolean | null }> };
      expect(body.data.length).toBe(3);
      expect(body.data.every((r) => r.onLeave === null)).toBe(true);
      expect(
        log.mock.calls.filter((c) => String(c[0]).includes('[meals] 讀取當天請假失敗')),
      ).toHaveLength(1);
    } finally {
      ctx.failLeave = false;
      log.mockRestore();
    }
  });

  it('區間查詢（dateFrom／dateTo）：每列 onLeave 都是 null（只有單日名單判斷請假）', async () => {
    const res = await as('all', `/api/meals?dateFrom=${DAY}&dateTo=${DAY}`);
    const body = (await res.json()) as {
      data: Array<{ studentId: string; onLeave: boolean | null }>;
    };
    // fx.a 那天有假 —— 區間模式照樣不判斷
    expect(body.data.map((r) => r.studentId)).toContain(fx.a);
    expect(body.data.every((r) => r.onLeave === null)).toBe(true);
  });

  it('批次寫入：受限 C1 寫範圍外的學生整批 404、對方的記錄不變；範圍內照常', async () => {
    const before = await priceOf(fx.b);
    const out = await as('c1', '/api/meals/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date: DAY,
        // 混一筆範圍內的：整批拒絕，不部分成功
        rows: [
          { studentId: fx.a, ordered: true, chargeable: true, unitPrice: 91 },
          { studentId: fx.b, ordered: true, chargeable: true, unitPrice: 99 },
        ],
      }),
    });
    expect(out.status).toBe(404);
    expect(await priceOf(fx.b)).toBe(before);
    expect(await priceOf(fx.a)).toBe(80);

    expect((await batch('none', fx.a, 95)).status).toBe(404);
    expect(await priceOf(fx.a)).toBe(80);

    const inScope = await batch('c1', fx.ab, 85);
    expect(inScope.status).toBe(200);
    expect(await priceOf(fx.ab)).toBe(85);
  });

  it('不受限的管理員照舊：寫得到 C2 的學生', async () => {
    const res = await batch('all', fx.b, 70);
    expect(res.status).toBe(200);
    expect(await priceOf(fx.b)).toBe(70);
  });

  // K4（#1314 盤點）：頂欄分校的 `campusId`。只能縮小範圍，撐不大
  it('campusId：不受限指名 C2 只剩算在 C2 的；跨校生那份訂在 C1，單日名單看得到、寫「c1」；受限 C1 指名自己＝不帶；指名別校 403', async () => {
    const range = `/api/meals?dateFrom=${DAY}&dateTo=${DAY}`;
    const day = `/api/meals?date=${DAY}`;

    const pickRange = await get('all', `${range}&campusId=${fx.c2}`);
    expect(ids(pickRange)).toEqual(new Set([fx.b]));
    expect(pickRange.meta.total).toBe(1);
    const pickDay = await get('all', `${day}&campusId=${fx.c2}`);
    expect(ids(pickDay)).toEqual(new Set([fx.b, fx.ab]));
    expect(pickDay.meta.total).toBe(1);
    expect(Object.fromEntries(pickDay.data.map((r) => [r.studentId, r.otherCampusName]))).toEqual({
      [fx.b]: null,
      [fx.ab]: 'c1',
    });

    const own = await get('c1', `${range}&campusId=${fx.c1}`);
    expect(ids(own)).toEqual(new Set([fx.a, fx.ab]));

    expect((await as('c1', `${range}&campusId=${fx.c2}`)).status).toBe(403);
    expect((await as('c1', `${day}&campusId=${fx.c2}`)).status).toBe(403);
  });

  // #1928 型（計畫席 11-02）：範圍不能靠「先撈學生 id 再 `.in()` 回去」—— 幾百個 uuid 進 GET URL 會 414，
  // 撈報名名單也會被 max_rows 截斷。C1 再多 300 位學生，受限的照樣 200、筆數完整
  it('分校有 300 位學生：受限 C1 的區間與單日查詢都是 200、筆數正確', async () => {
    await q(
      `with s as (
         insert into students (org_id, name, grade)
         select $1, '大量 ' || g, 'P5' from generate_series(1, 300) g
         returning id
       ), e as (
         insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         select $1, $2, id, 'active', 'monthly', 1000, '2026-01-01' from s
       )
       insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price)
       select $1, $4, id, $3, true, true, 80 from s`,
      [ctx.orgId, fx.k1, DAY, fx.c1],
    );

    const range = await get('c1', `/api/meals?dateFrom=${DAY}&dateTo=${DAY}`);
    // a、ab ＋ 300；區間模式一頁 100 筆，總數看摘要
    expect(range.meta.total).toBe(302);
    expect(range.data).toHaveLength(100);
    expect(ids(range).has(fx.b)).toBe(false);

    const day = await get('c1', `/api/meals?date=${DAY}`);
    expect(day.data).toHaveLength(302);
    expect(day.meta.total).toBe(302);
    expect(ids(day).has(fx.b)).toBe(false);

    // 寫入：一批 300 位範圍內的（分段確認範圍，不會 414）
    const many = await q<{ id: string }>(
      "select id from students where org_id = $1 and name like '大量 %' order by name",
      [ctx.orgId],
    );
    const res = await as('c1', '/api/meals/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date: DAY,
        rows: many.map((s) => ({ studentId: s.id, ordered: false })),
      }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { updated: number }).updated).toBe(300);
  });

  // #2962（single-source-numbers）：摘要原本單支查詢，超過 max_rows 1000 會安靜截斷、金額少算。
  // 一位學生 1100 天的記錄：摘要的筆數與金額＝逐頁撈完 items 的聚合
  it('區間摘要超過 1000 筆不截斷：meta.total／totalAmount＝逐頁 items 的聚合', async () => {
    const [stu] = await q<{ id: string }>(
      `with s as (insert into students (org_id, name, grade) values ($1, '千日生', 'P5') returning id),
         e as (insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
               select $1, $2, id, 'active', 'monthly', 1000, '2020-01-01' from s)
       select id from s`,
      [ctx.orgId, fx.k1],
    );
    await q(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price)
       select $1, ${STUDENT_CAMPUS_SQL}, $2, date '2020-01-01' + g, true, g % 2 = 0, 80 from generate_series(0, 1099) g`,
      [ctx.orgId, stu!.id],
    );
    const base = `/api/meals?dateFrom=2020-01-01&dateTo=2023-12-31&studentId=${stu!.id}`;
    const first = await get('all', `${base}&page=1&pageSize=100`);
    type Row = { ordered: boolean; chargeable: boolean; unitPrice: number };
    const items: Row[] = [];
    for (let page = 1; page <= Math.ceil(first.meta.total / 100); page++) {
      const res = await get('all', `${base}&page=${page}&pageSize=100`);
      items.push(...(res.data as unknown as Row[]));
    }
    expect(first.meta.total).toBe(1100);
    expect(items).toHaveLength(first.meta.total);
    const amount = items
      .filter((r) => r.ordered && r.chargeable)
      .reduce((sum, r) => sum + r.unitPrice, 0);
    expect(first.meta.totalAmount).toBe(amount);
    expect(amount).toBe(550 * 80);
  });
});
