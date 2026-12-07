import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import meRoute from '../me';

/**
 * 學生帳號 v1（擁有者 12-07：Q2 不能請假、Q4 看不到帳單餐費、Q5 簽收是家長、申請＝承諾付款是家長的事）。
 *
 * 每一支家長端子路徑都要選一邊：`canReadAsFamily`（學生跟家長同待遇）或 `isParentRole`（學生 403）。
 * 這支用**同一份 context** 各打一次家長與學生：唯讀的要拿到跟家長一模一樣的回應（範圍由 childDb 決定，
 * scope 含指名的孩子，越權檢查不會先擋），寫入／錢／申請的學生要拿到 NOT_PARENT。
 * 請求都帶合法的參數與 body，確保走得到 handler 的身分判斷，不是被 zod 先擋成 400。
 */

const U = '11111111-1111-4111-8111-111111111111';
const Q = `?childId=${U}&dateFrom=2026-12-01&dateTo=2026-12-07`;

/** 任何查詢都回空、任何寫入都回 outOfScope：不讓測試因為替身不完整而走到別的分支 */
const childDb: unknown = new Proxy(() => undefined, {
  get: (_t, key) =>
    key === 'then'
      ? (resolve: (v: unknown) => void) => resolve({ data: [], error: null, count: 0 })
      : childDb,
  apply: () => childDb,
});

type Who = 'parent' | 'student' | 'parent+student';

function appAs(who: Who) {
  const roles = who.split('+');
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('roles', roles);
    set('allRoles', roles);
    set('activeRole', roles[0]);
    // scope 含這個孩子：越權檢查放行，兩者唯一的差別就是身分判斷
    set('studentScope', [U]);
    set('childDb', childDb);
    set('orgId', 'org-1');
    set('userId', 'user-1');
    await next();
  });
  app.route('/api/me', meRoute as unknown as Hono);
  return app;
}

const call = async (role: Who, method: string, path: string, body?: unknown) => {
  const res = await appAs(role).request(`/api/me${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json().catch(() => ({}))) as { code?: string };
  return { status: res.status, code: json.code };
};

const READ: Array<[string, string]> = [
  ['孩子清單', '/children'],
  ['出缺席', `/attendance${Q}`],
  ['到班紀錄', `/attendance/checkins${Q}`],
  ['出缺席（日）', `/attendance/days${Q}`],
  ['成績', `/grades${Q}`],
  ['課表', `/sessions${Q}`],
  ['教務日誌', `/class-logs${Q}`],
  ['聯絡簿', `/contact-book${Q}`],
];

const PARENT_ONLY: Array<[string, string, string, unknown?]> = [
  ['繳費紀錄', 'GET', `/billing${Q}`],
  ['回報轉帳', 'POST', `/billing/${U}/reports`, {}],
  ['餐費', 'GET', `/meals${Q}`],
  ['報名目錄', 'GET', `/catalog?childId=${U}`],
  ['續課預覽', 'GET', `/renewal-preview?childId=${U}`],
  ['報名申請清單', 'GET', '/enrollment-requests'],
  ['送報名申請', 'POST', '/enrollment-requests', { studentId: U, classId: U }],
  ['撤回報名申請', 'POST', `/enrollment-requests/${U}/cancel`],
  ['試聽申請清單', 'GET', '/trial-requests'],
  ['送試聽申請', 'POST', '/trial-requests', { studentId: U, courseIds: [U] }],
  [
    '送續課申請',
    'POST',
    '/renewal-requests',
    { childId: U, enrollmentId: U, kind: 'stop', detail: '停' },
  ],
  ['撤回續課申請', 'POST', `/renewal-requests/${U}/withdraw`],
  [
    '請假',
    'POST',
    '/leaves',
    {
      studentId: U,
      startDate: '2026-12-10',
      endDate: '2026-12-10',
      startTime: '17:00',
      endTime: '18:00',
    },
  ],
  ['聯絡簿簽收', 'POST', `/contact-book/${U}/sign`],
];

describe('家長端子路徑：學生帳號能用哪些', () => {
  it.each(READ)('唯讀「%s」→ 學生跟家長拿到同一個回應（不是 NOT_PARENT）', async (_l, path) => {
    const asStudent = await call('student', 'GET', path);
    const asParent = await call('parent', 'GET', path);
    expect(asStudent.status).not.toBe(400); // 參數要過得了 zod，才真的走到身分判斷
    expect(asStudent.code).not.toBe('NOT_PARENT');
    expect(asStudent).toEqual(asParent);
  });

  it.each(PARENT_ONLY)(
    '只給家長「%s」→ 學生 403 NOT_PARENT、家長不是',
    async (_l, m, path, body) => {
      expect(await call('student', m, path, body)).toEqual({ status: 403, code: 'NOT_PARENT' });
      const asParent = await call('parent', m, path, body);
      expect(asParent.status).not.toBe(400);
      expect(asParent.code).not.toBe('NOT_PARENT');
    },
  );
});

describe('/api/me 本身：學生只讀', () => {
  it('學生不能 PATCH 個人資料（行政在學生詳情維護）', async () => {
    expect(await call('student', 'PATCH', '', { displayName: '改名' })).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
  });

  it('同時有家長與學生身分（roles 兩個都在）→ 不被這道擋，跟純家長一樣', async () => {
    const both = await call('parent+student', 'PATCH', '', { displayName: '改名' });
    expect(both).toEqual(await call('parent', 'PATCH', '', { displayName: '改名' }));
    expect(both.code).not.toBe('FORBIDDEN');
  });

  it('學生不能「把家長身分加到自己」', async () => {
    expect(await call('student', 'POST', '/parent-identity')).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
  });
});
