import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppEnv } from '../index';

const link = vi.fn();
vi.mock('../lib/staff-as-parent', () => ({ linkStaffAsParent: (...a: unknown[]) => link(...a) }));
vi.mock('../utils/audit', () => ({ logAudit: vi.fn() }));

const { default: meRoute } = await import('./me');

/**
 * POST /api/me/parent-identity（計畫席 12-05）：管理員自己開啟家長身分。
 * 只限本人、冪等（已有家長列回既有的）、帳號沒手機時要填。建列＋加角色走 #1844 的 linkStaffAsParent。
 */
describe('POST /api/me/parent-identity', () => {
  const updateUser = vi.fn();

  beforeEach(() => {
    link.mockReset();
    updateUser.mockReset();
  });

  function appWith(opts: {
    roles?: string[];
    /** 每次查 parents 依序回的列（第一次＝開頭的冪等檢查，第二次＝撞唯一鍵後重讀） */
    parentRows?: Array<{ id: string } | null>;
    accountPhone?: string | null;
  }) {
    const parentRows = [...(opts.parentRows ?? [null])];
    const supabase = {
      from(table: string) {
        const builder: Record<string, unknown> = {};
        Object.assign(builder, {
          select: () => builder,
          eq: () => builder,
          maybeSingle: () =>
            Promise.resolve({ data: table === 'parents' ? parentRows.shift() : null, error: null }),
          single: () =>
            Promise.resolve({
              data:
                table === 'ba_user'
                  ? {
                      name: '林文哲',
                      phone: opts.accountPhone === undefined ? '0911' : opts.accountPhone,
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
      c.set('allRoles', opts.roles ?? ['admin']);
      c.set('supabase', supabase as never);
      c.set('auth', { api: { updateUser }, pool: {} } as never);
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

  it('還不是家長 → 201，替登入者建列＋加角色（名字取帳號、沒有孩子）', async () => {
    link.mockResolvedValue({ status: 'done', parent: { id: 'p-new' } });
    const res = await post(appWith({}));

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ parentId: 'p-new', created: true });
    expect(link).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ orgId: 'o1', userId: 'me', name: '林文哲', studentIds: [] }),
    );
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('已經是家長 → 200 回既有那筆，什麼都不建（冪等）', async () => {
    const res = await post(appWith({ parentRows: [{ id: 'p-old' }] }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ parentId: 'p-old', created: false });
    expect(link).not.toHaveBeenCalled();
  });

  it('只限本人：body 帶別人的 userId 也只會設登入者', async () => {
    link.mockResolvedValue({ status: 'done', parent: { id: 'p-new' } });
    await post(appWith({}), { userId: 'someone-else' });

    expect(link.mock.calls[0]![1]).toMatchObject({ userId: 'me' });
  });

  it('帳號沒有手機、也沒填 → 400 PHONE_REQUIRED，什麼都沒建', async () => {
    const res = await post(appWith({ accountPhone: null }));

    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('PHONE_REQUIRED');
    expect(link).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('帳號沒有手機、填了 → 經 Better Auth 寫進帳號再建（c2）', async () => {
    link.mockResolvedValue({ status: 'done', parent: { id: 'p-new' } });
    const res = await post(appWith({ accountPhone: null }), { phone: '0922333444' });

    expect(res.status).toBe(201);
    expect(updateUser).toHaveBeenCalledWith(
      expect.objectContaining({ body: { phone: '0922333444' } }),
    );
  });

  it('手機已被別的帳號用 → 409 DUPLICATE_PHONE，沒建家長', async () => {
    updateUser.mockRejectedValue(new Error('duplicate key value violates unique constraint'));
    const res = await post(appWith({ accountPhone: null }), { phone: '0922333444' });

    expect(res.status).toBe(409);
    expect(link).not.toHaveBeenCalled();
  });

  it('不是管理員 → 403', async () => {
    const res = await post(appWith({ roles: ['teacher'] }));

    expect(res.status).toBe(403);
    expect(link).not.toHaveBeenCalled();
  });

  it('同時送兩次、後到的撞唯一鍵 → 200 回先到的那筆', async () => {
    link.mockResolvedValue({ status: 'already-parent' });
    const res = await post(appWith({ parentRows: [null, { id: 'p-first' }] }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ parentId: 'p-first', created: false });
  });
});
