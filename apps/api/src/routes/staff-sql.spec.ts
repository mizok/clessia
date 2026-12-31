import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { STAFF_LIST_SQL, type StaffListSqlResult } from '../lib/staff-list-sql';
import staffApp from './staff';

/**
 * `GET /api/staff` 先走 SQL、失敗才走 builder（#1595 P2 第二刀）。這裡守**接線與退路、REST 支數**；
 * 兩條路結果逐欄相同由 `contract/staff-list.contract.ts` 對真 DB 驗。
 */

const ORG = '00000000-0000-0000-0000-00000000000a';
const CA = '00000000-0000-0000-0000-0000000000ca';
const STAFF = '00000000-0000-0000-0000-000000000001';
const USER = '00000000-0000-0000-0000-0000000000a1';

afterEach(() => vi.restoreAllMocks());

const SQL_RESULT: StaffListSqlResult = {
  emptyByFilter: false,
  rows: [
    {
      id: STAFF,
      user_id: USER,
      org_id: ORG,
      display_name: 'SQL 回的老師',
      nickname: null,
      birthday: null,
      notes: null,
      status: 'active',
      created_at: '2026-10-01T00:00:00+00:00',
      updated_at: '2026-10-01T00:00:00+00:00',
    },
  ],
  total: 1,
  campusRows: [{ staff_id: STAFF, campus_id: CA }],
  subjectRows: [],
  roleRows: [{ user_id: USER, role: 'teacher', permissions: [] }],
  baUserRows: [{ id: USER, email: 't@example.test', phone: null, emailVerified: true }],
  summaryRows: [{ user_id: USER, status: 'active', emailVerified: true }],
  summaryRoleRows: [{ user_id: USER, role: 'teacher', permissions: [] }],
  // #3651：擁有者沒分校（看得到全部分校）不算未指派、仍算全部；沒分校的老師算未指派
  chipRows: [
    { id: STAFF, user_id: USER, campusIds: [CA] },
    { id: 'owner', user_id: 'u-owner', campusIds: [] },
    { id: 'teacher-no-campus', user_id: 'u-t2', campusIds: [] },
  ],
  chipRoleRows: [
    { user_id: USER, role: 'teacher', permissions: [] },
    { user_id: 'u-owner', role: 'admin', permissions: ['*'] },
    { user_id: 'u-t2', role: 'teacher', permissions: [] },
  ],
  // #2920：這位老師也是家長（SQL 一起撈，不多打 REST）
  parentRows: [{ id: '00000000-0000-0000-0000-0000000000f1', user_id: USER }],
};

/** 記錄 REST 支數的 supabase 替身：builder 那條會回一位名字不同的人 */
function restDouble() {
  let calls = 0;
  const b = (): Record<string, unknown> => {
    const q: Record<string, unknown> = {};
    for (const op of ['select', 'eq', 'in', 'or', 'ilike', 'order', 'range']) q[op] = () => q;
    q['then'] = (resolve: (v: unknown) => unknown) => resolve({ data: [], count: 0, error: null });
    return q;
  };
  return {
    client: {
      from: () => {
        calls++;
        return b();
      },
    },
    calls: () => calls,
  };
}

function appWith(
  pool: unknown,
  campusScope: readonly string[] | null = null,
  permissions: readonly string[] = ['manage_staff'],
) {
  const rest = restDouble();
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', rest.client);
    set('orgId', ORG);
    set('userId', 'user-1');
    set('roles', ['admin']);
    set('permissions', permissions);
    set('campusScope', campusScope);
    set('auth', pool === undefined ? undefined : { pool });
    await next();
  });
  app.route('/', staffApp as unknown as Hono);
  return { app, rest };
}

describe('GET /api/staff 先走 SQL（#1595 P2）', () => {
  it('有 pool：一次往返組完回應，**0 支 REST**（改前最壞 5 波 16 支）', async () => {
    const query = vi.fn(async () => ({ rows: [{ result: SQL_RESULT }] }));
    const { app, rest } = appWith({ query });

    const res = await app.request('/?role=teacher&search=老師');
    const body = (await res.json()) as {
      data: Array<Record<string, unknown>>;
      summary: { teacherCount: number; byRole: Record<string, number> };
    };

    expect(res.status).toBe(200);
    expect(body.data[0]).toMatchObject({
      displayName: 'SQL 回的老師',
      campusIds: [CA],
      roles: ['teacher'],
      campusUnassigned: false,
      email: 't@example.test',
      parentId: '00000000-0000-0000-0000-0000000000f1',
      parentInScope: true,
    });
    expect(body.summary.teacherCount).toBe(1);
    expect(body.summary.byRole).toEqual({ admin: 0, teacher: 1, kiosk: 0, inactiveOrArchived: 0 });
    expect(query).toHaveBeenCalledTimes(1);
    expect((query.mock.calls[0] as unknown[])[0]).toBe(STAFF_LIST_SQL);
    expect(rest.calls()).toBe(0);
  });

  // #3651：「未指派」篩選拿掉了（人員頁沒有地方送）；帶了也不影響分校條件，SQL 沒有它的參數
  it('includeUnassigned 不再收：帶了照樣只篩勾的分校', async () => {
    const query = vi.fn(async () => ({ rows: [{ result: SQL_RESULT }] }));
    await appWith({ query }).app.request(`/?campusIds=${CA}&includeUnassigned=true`);
    const params = (query.mock.calls[0] as unknown[][])[1]!;
    expect(params).toHaveLength(9);
    expect(params[1]).toEqual([CA]);
  });

  it('多值 campusIds：$2 是勾的那幾間', async () => {
    const CB = '00000000-0000-0000-0000-0000000000cb';
    const query = vi.fn(async () => ({ rows: [{ result: SQL_RESULT }] }));
    await appWith({ query }).app.request(`/?campusIds=${CA},${CB}`);
    expect(query.mock.calls.map((c) => (c as unknown[][])[1]![1])).toEqual([[CA, CB]]);
  });

  it('campusIds 有不是 id 的值 → 400，不進 SQL', async () => {
    const query = vi.fn(async () => ({ rows: [{ result: SQL_RESULT }] }));
    const res = await appWith({ query }).app.request(`/?campusIds=${CA},abc`);
    expect(res.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('summary.campusCounts：不受限有全部與未指派（擁有者算全部、不算未指派，#3651）；受限只有範圍內的分校、沒有未指派', async () => {
    const query = vi.fn(async () => ({ rows: [{ result: SQL_RESULT }] }));
    const open = (await (await appWith({ query }).app.request('/')).json()) as {
      summary: { campusCounts: unknown };
    };
    expect(open.summary.campusCounts).toEqual({ total: 3, unassigned: 1, byCampus: { [CA]: 1 } });
    const limited = (await (await appWith({ query }, [CA]).app.request('/')).json()) as {
      summary: { campusCounts: unknown };
    };
    expect(limited.summary.campusCounts).toEqual({
      total: 1,
      unassigned: null,
      byCampus: { [CA]: 1 },
    });
  });

  // ST6：還沒登入過的人數也從摘要列算（SQL 摘要列帶 ba_user."emailVerified"）
  it('summary.neverLoggedInCount：摘要列 emailVerified=false 的算進去', async () => {
    const result = {
      ...SQL_RESULT,
      summaryRows: [
        { user_id: USER, status: 'active', emailVerified: false },
        { user_id: 'u-2', status: 'active', emailVerified: true },
      ],
    };
    const query = vi.fn(async () => ({ rows: [{ result }] }));
    const body = (await (await appWith({ query }).app.request('/')).json()) as {
      summary: { neverLoggedInCount: number };
    };
    expect(body.summary.neverLoggedInCount).toBe(1);
  });

  it('SQL 拋錯 → 500，不退回 builder（#2230 ③：builder 會 414、吞錯），記一行 [staff-sql]', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { app, rest } = appWith({
      query: async () => {
        throw Object.assign(new Error('boom'), { code: 'XX000' });
      },
    });
    const res = await app.request('/');
    expect(res.status).toBe(500);
    expect(rest.calls()).toBe(0);
    expect(log.mock.calls.some((c) => String(c[0]).includes('[staff-sql]'))).toBe(true);
  });

  it('篩選讓結果為空（emptyByFilter）：跟 builder 提早回的形狀一樣', async () => {
    const query = vi.fn(async () => ({
      rows: [{ result: { ...SQL_RESULT, emptyByFilter: true, rows: [], total: 0 } }],
    }));
    const res = await appWith({ query }).app.request('/?pageSize=0&page=3');
    expect(await res.json()).toMatchObject({
      data: [],
      // 篩到沒人，chip 照樣有數字
      summary: { campusCounts: { total: 3, unassigned: 1 } },
      meta: { total: 0, page: 3, pageSize: 0, totalPages: 0 },
    });
  });

  it('分校條件用 campusSelection 算：不受限 null、受限是範圍、沒被指派是空陣列', async () => {
    const query = vi.fn(async () => ({ rows: [{ result: SQL_RESULT }] }));
    await appWith({ query }, null).app.request('/');
    await appWith({ query }, [CA]).app.request('/');
    await appWith({ query }, []).app.request('/');
    expect(query.mock.calls.map((c) => (c as unknown[][])[1]![1])).toEqual([null, [CA], []]);
  });

  // #3705：課表的老師下拉給普通管理員用，只給這六欄；角色固定老師、搜尋不比 email／電話
  it('沒有 manage_staff：只有老師的六個欄位、沒有 summary；要別的角色也只給老師', async () => {
    const query = vi.fn(async () => ({ rows: [{ result: SQL_RESULT }] }));
    const { app } = appWith({ query }, null, ['basic_operations']);
    const body = (await (await app.request('/?role=admin&search=0912')).json()) as {
      data: Array<Record<string, unknown>>;
    };
    expect(Object.keys(body).sort()).toEqual(['data', 'meta']);
    expect(Object.keys(body.data[0]!).sort()).toEqual([
      'campusIds',
      'displayName',
      'id',
      'status',
      'subjectIds',
      'subjectNames',
    ]);
    const params = (query.mock.calls[0] as unknown[][])[1]!;
    expect(params[3]).toBe('teacher');
    expect(params[8]).toBe(false);
  });

  it('沒有 manage_staff：看單筆 403', async () => {
    const { app, rest } = appWith(undefined, null, ['basic_operations']);
    expect((await app.request(`/${CA}`)).status).toBe(403);
    expect(rest.calls()).toBe(0);
  });

  it('沒有 pool：走 builder', async () => {
    const { app, rest } = appWith(undefined);
    expect((await app.request('/')).status).toBe(200);
    expect(rest.calls()).toBeGreaterThan(0);
  });
});
