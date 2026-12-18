import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import classesRoute, { mapClass } from './classes';

/**
 * 課程管理頁（#2735 重做）要的兩件事：
 * - G2：班級列表讀不到要 500，不能回空陣列（課程頁會把每門課畫成「還沒有班」）
 * - 列表帶 `courseIsActive`（「產生課堂」看課程停用與否，不能拿這一頁的課程去猜）
 */

/** 每個方法都回自己、await 時回 DB 錯誤的假查詢 */
function failingDb() {
  const chain: Record<string, unknown> = {};
  const self = () => chain;
  for (const m of ['select', 'eq', 'in', 'or', 'ilike', 'order', 'range', 'gte', 'lte', 'is']) {
    chain[m] = self;
  }
  chain['then'] = (resolve: (v: unknown) => unknown) =>
    resolve({ data: null, count: null, error: { message: 'boom', code: 'XX000' } });
  return { from: () => chain };
}

describe('GET /api/classes 讀不到', () => {
  // 列表走 pg（#1595 P2）：pool 拋錯、沒有 pool 都要 500，不能回空陣列
  function app(pool: unknown) {
    const a = new Hono();
    a.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', failingDb());
      set('orgId', 'org-a');
      set('userId', 'u');
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', null);
      // 沒有 pool 也要設 auth：沒設的話 getAuth 會用 c.env 現建一個（測試裡沒有 env）
      set('auth', { pool });
      await next();
    });
    a.route('/', classesRoute);
    return a;
  }

  it('DB 出錯回 500，不回空陣列', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await app({
      query: async () => Promise.reject(Object.assign(new Error('boom'), { code: 'XX000' })),
    }).request('/?pageSize=0');

    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: 'DB_ERROR' });
  });

  it('沒有 pool → 500，不回空陣列', async () => {
    const res = await app(undefined).request('/?pageSize=0');

    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: 'DB_POOL_UNAVAILABLE' });
  });
});

describe('mapClass 的 courseIsActive', () => {
  const row = (courses: Record<string, unknown>) => ({
    id: 'c1',
    org_id: 'o',
    campus_id: 'cp',
    course_id: 'k1',
    name: 'A 班',
    is_active: true,
    courses,
  });

  it('撈了 courses.is_active 就照給（停用 false、啟用 true）', () => {
    expect(mapClass(row({ name: '國中數學', grade_levels: [], is_active: false }))).toMatchObject({
      courseIsActive: false,
    });
    expect(mapClass(row({ name: '國中數學', grade_levels: [], is_active: true }))).toMatchObject({
      courseIsActive: true,
    });
  });

  it('沒撈就不給（不猜成啟用）', () => {
    expect(mapClass(row({ name: '國中數學', grade_levels: [] }))).not.toHaveProperty(
      'courseIsActive',
    );
  });
});
