import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppEnv } from '../index';

const link = vi.fn();
const close = vi.fn();
vi.mock('../lib/staff-as-parent', () => ({
  linkStaffAsParent: (...a: unknown[]) => link(...a),
  closeOwnParentIdentity: (...a: unknown[]) => close(...a),
}));
vi.mock('../utils/audit', () => ({ logAudit: vi.fn() }));

const { default: meRoute } = await import('./me');
const { logAudit } = await import('../utils/audit');

/**
 * POST /api/me/parent-identity（計畫席 12-05 定稿）：教職員自己開啟家長身分。
 * 只限本人、冪等（已有家長列回既有的）；姓名、手機取人員資料，不收 body —— 沒有人員列或沒手機 → 400。
 * 建列＋加角色走 #1844 的 linkStaffAsParent。
 */
describe('POST /api/me/parent-identity', () => {
  beforeEach(() => link.mockReset());

  function appWith(opts: {
    /** 每次查 parents 依序回的列（第一次＝開頭的冪等檢查，第二次＝撞唯一鍵後重讀） */
    parentRows?: Array<{ id: string; status: string } | null>;
    /** 本機構的人員列；null＝沒有（家長、機台） */
    staff?: { display_name: string | null } | null;
    accountPhone?: string | null;
    /** 讀 parents 回錯誤 */
    parentsError?: { message: string };
  }) {
    const parentRows = [...(opts.parentRows ?? [null])];
    const staff = opts.staff === undefined ? { display_name: '林主任' } : opts.staff;
    const supabase = {
      from(table: string) {
        const builder: Record<string, unknown> = {};
        Object.assign(builder, {
          select: () => builder,
          eq: () => builder,
          maybeSingle: () =>
            Promise.resolve({
              data: table === 'parents' ? parentRows.shift() : table === 'staff' ? staff : null,
              error: (table === 'parents' && opts.parentsError) || null,
            }),
          single: () =>
            Promise.resolve({
              data:
                table === 'ba_user'
                  ? {
                      name: '帳號名',
                      phone: opts.accountPhone === undefined ? '0911222333' : opts.accountPhone,
                    }
                  : null,
              error: null,
            }),
        });
        return builder;
      },
    };
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('userId', 'me');
      c.set('orgId', 'o1');
      c.set('roles', ['admin']);
      c.set('allRoles', ['admin']);
      c.set('supabase', supabase as never);
      c.set('auth', { pool: {} } as never);
      await next();
    });
    app.route('/api/me', meRoute);
    return app;
  }

  const post = (app: Hono<AppEnv>, body: unknown = {}) =>
    app.request('/api/me/parent-identity', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const code = async (res: Response) => ((await res.json()) as { code?: string }).code;

  it('還不是家長 → 201，替登入者建列＋加角色（姓名取人員資料、沒有孩子）', async () => {
    link.mockResolvedValue({ status: 'done', parent: { id: 'p-new' } });
    const res = await post(appWith({}));

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ parentId: 'p-new', created: true });
    expect(link).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ orgId: 'o1', userId: 'me', name: '林主任', studentIds: [] }),
    );
  });

  it('已經是家長 → 200 回既有那筆，什麼都不建（冪等）', async () => {
    const res = await post(appWith({ parentRows: [{ id: 'p-old', status: 'active' }] }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ parentId: 'p-old', created: false });
    expect(link).not.toHaveBeenCalled();
  });

  it('只限本人：body 帶別人的 userId、姓名、手機都不看', async () => {
    link.mockResolvedValue({ status: 'done', parent: { id: 'p-new' } });
    await post(appWith({}), { userId: 'someone-else', name: '別人', phone: '0999' });

    expect(link.mock.calls[0]![1]).toMatchObject({ userId: 'me', name: '林主任' });
  });

  it('人員資料沒有手機 → 400 STAFF_PHONE_REQUIRED，什麼都沒建（body 給手機也不收）', async () => {
    const res = await post(appWith({ accountPhone: null }), { phone: '0922333444' });

    expect(res.status).toBe(400);
    expect(await code(res)).toBe('STAFF_PHONE_REQUIRED');
    expect(link).not.toHaveBeenCalled();
  });

  it('沒有人員列（家長、機台）→ 400 STAFF_PHONE_REQUIRED', async () => {
    const res = await post(appWith({ staff: null }));

    expect(res.status).toBe(400);
    expect(await code(res)).toBe('STAFF_PHONE_REQUIRED');
    expect(link).not.toHaveBeenCalled();
  });

  it('同時送兩次、後到的撞唯一鍵 → 200 回先到的那筆', async () => {
    link.mockResolvedValue({ status: 'already-parent' });
    const res = await post(appWith({ parentRows: [null, { id: 'p-first', status: 'active' }] }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ parentId: 'p-first', created: false });
  });

  it.each(['inactive', 'archived'])(
    '被管理員設成 %s → 409 請找櫃台，不回「已開啟」（#3278）',
    async (status) => {
      const res = await post(appWith({ parentRows: [{ id: 'p-off', status }] }));

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: '家長身分已被停用，請找櫃台',
        code: 'PARENT_DISABLED',
      });
      expect(link).not.toHaveBeenCalled();
    },
  );

  it('GET 讀錯 → 500 DB_ERROR，不當成「沒有孩子」（#3278）', async () => {
    const res = await appWith({ parentsError: { message: 'boom' } }).request(
      '/api/me/parent-identity',
    );
    expect(res.status).toBe(500);
    expect(await code(res)).toBe('DB_ERROR');
  });

  describe('DELETE：本人關閉（#3278）', () => {
    beforeEach(() => close.mockReset());
    const del = () => appWith({}).request('/api/me/parent-identity', { method: 'DELETE' });

    it('對象永遠是登入者', async () => {
      close.mockResolvedValue({ status: 'done', parentId: 'p1', name: '林主任' });
      expect((await del()).status).toBe(200);
      expect(close).toHaveBeenCalledWith({}, { orgId: 'o1', userId: 'me' });
      // 稽核看得出是本人自己關的，不是管理員刪家長
      expect(vi.mocked(logAudit).mock.lastCall![1]).toMatchObject({
        action: 'delete',
        resourceId: 'p1',
        details: { selfParentIdentity: true },
      });
    });

    it.each([
      ['has-children', 403, '有掛孩子，請找櫃台處理'],
      ['only-identity', 403, '這個帳號只有家長身分，請找櫃台處理'],
      ['disabled', 409, '家長身分已被停用，請找櫃台'],
      ['not-parent', 404, '你還沒有家長身分'],
    ])('%s → %i「%s」', async (status, http, error) => {
      close.mockResolvedValue({ status });
      const res = await del();
      expect(res.status).toBe(http);
      expect(((await res.json()) as { error: string }).error).toBe(error);
    });
  });
});
