import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { classEndingStatus, notifyClassEndingParents } from '../lib/class-ending';

import classesApp from './classes';

// #3362：路由只把 lib 的結果翻成 HTTP（判準與寫入由 class-ending.spec／class-ending-3362.contract 守）
vi.mock('../lib/class-ending', () => ({
  classEndingStatus: vi.fn(),
  notifyClassEndingParents: vi.fn(),
}));
const status = vi.mocked(classEndingStatus);
const notify = vi.mocked(notifyClassEndingParents);

const CLASS = '11111111-1111-4111-8111-111111111111';

function createApp() {
  const inserts: Array<{ table: string; row: unknown }> = [];
  const chain = (table: string): unknown =>
    new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'then') {
            return (ok: (v: unknown) => void) => ok({ data: null, error: null });
          }
          return (...args: unknown[]) => {
            if (prop === 'insert') inserts.push({ table, row: args[0] });
            return chain(table);
          };
        },
      },
    );
  const app = new Hono();
  app.use('/api/*', async (c, next) => {
    const ctx = c as unknown as { set: (k: string, v: unknown) => void };
    ctx.set('supabase', { from: (t: string) => chain(t) });
    ctx.set('orgId', 'org-1');
    ctx.set('userId', 'user-1');
    ctx.set('roles', ['admin']);
    ctx.set('campusScope', null);
    await next();
  });
  app.route('/api/classes', classesApp);
  return { app, inserts };
}

beforeEach(() => {
  status.mockReset();
  notify.mockReset();
});

describe('POST /api/classes/{id}/notify-ending-parents（#3362）', () => {
  const post = (app: Hono) =>
    app.request(`/api/classes/${CLASS}/notify-ending-parents`, { method: 'POST' });

  it('發出：200 帶結束日與家長數，寫一筆稽核', async () => {
    notify.mockResolvedValue({ kind: 'sent', endDate: '2027-01-08', parents: 4 });
    const { app, inserts } = createApp();
    const res = await post(app);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { endDate: '2027-01-08', parents: 4 } });
    expect(notify).toHaveBeenCalledWith(expect.anything(), 'org-1', CLASS, expect.any(String));
    await new Promise((r) => setTimeout(r, 0));
    expect(inserts.filter((i) => i.table === 'audit_logs')).toEqual([
      {
        table: 'audit_logs',
        row: expect.objectContaining({ action: 'notify_ending_parents' }),
      },
    ]);
  });

  it('同一個結束日第二次：409 ALREADY_SENT，寫「已於 M/D 通知」並帶日期', async () => {
    notify.mockResolvedValue({ kind: 'already', notifiedOn: '2026-12-20' });
    const res = await post(createApp().app);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: '已於 12/20 通知',
      code: 'ALREADY_SENT',
      notifiedOn: '2026-12-20',
    });
  });

  it.each([
    ['no-parents', 422, 'NO_PARENTS', '這班沒有家長帳號可以通知'],
    ['not-ending', 422, 'NOT_ENDING_SOON', '這班不是 14 天內結束'],
    ['inactive', 422, 'CLASS_INACTIVE', '這班已停用，不能通知家長'],
    ['not-found', 404, 'NOT_FOUND', '班級不存在'],
  ] as const)('%s → %i %s', async (kind, code, errCode, error) => {
    notify.mockResolvedValue({ kind } as never);
    const res = await post(createApp().app);
    expect(res.status).toBe(code);
    expect(await res.json()).toEqual({ error, code: errCode });
  });
});

describe('GET /api/classes/{id}/ending-notice（#3362）', () => {
  it('窗內回提示資料，窗外 data 是 null', async () => {
    const { app } = createApp();
    status.mockResolvedValueOnce({
      endDate: '2027-01-08',
      currentCount: 12,
      parentsNotifiedOn: null,
    });
    const res = await app.request(`/api/classes/${CLASS}/ending-notice`);
    expect(await res.json()).toEqual({
      data: { endDate: '2027-01-08', currentCount: 12, parentsNotifiedOn: null },
    });
    status.mockResolvedValueOnce(null);
    expect(await (await app.request(`/api/classes/${CLASS}/ending-notice`)).json()).toEqual({
      data: null,
    });
  });
});
