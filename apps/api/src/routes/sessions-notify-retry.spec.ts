import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import sessionsApp from './sessions';

/**
 * #2759：重發路由的接線。重發本身（收件人、寫回、範圍）由 notify-schedule.spec 與契約守；
 * 這裡只守「重發失敗 → 500 NOTIFY_FAILED，不是 200」與找不到 → 404。
 * 替身：異動列找得到、課堂有班，在籍查詢（發送那段）回錯；或異動列找不到。
 */
const ID = '11111111-1111-4111-8111-111111111111';

function createApp(behaviour: 'send-fails' | 'not-found') {
  const updates: Array<Record<string, unknown>> = [];
  const result = (table: string) => {
    if (table === 'sessions') {
      return {
        data: [
          {
            id: 'ses-1',
            class_id: 'k1',
            session_date: '2026-10-15',
            classes: { name: '數學班', campus_id: 'campus-a' },
          },
        ],
        error: null,
      };
    }
    // 發送那段（在籍查詢）失敗：這是重發 catch 裡面的失敗，不是一開始就找不到
    if (table === 'enrollments') return { data: null, error: { message: 'boom' } };
    return { data: null, error: null };
  };
  const from = (table: string) => {
    const query: Record<string, unknown> = {
      maybeSingle: () =>
        Promise.resolve(
          behaviour === 'not-found'
            ? { data: null, error: null }
            : {
                data: { id: ID, session_id: 'ses-1', change_type: 'cancellation', batch_id: null },
                error: null,
              },
        ),
      update: (v: Record<string, unknown>) => {
        updates.push(v);
        return query;
      },
      then: (ok: (v: unknown) => unknown) => Promise.resolve(result(table)).then(ok),
    };
    for (const m of ['select', 'eq', 'in', 'neq', 'lte', 'or', 'order', 'range'])
      query[m] = () => query;
    return query;
  };
  const app = new Hono();
  app.use('/api/*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', { from });
    set('orgId', 'org-1');
    set('userId', 'user-1');
    set('campusScope', null);
    await next();
  });
  app.route('/api/sessions', sessionsApp);
  return { app, updates };
}

const post = (app: Hono) =>
  app.request(`/api/sessions/changes/${ID}/notify-retry`, { method: 'POST' });

describe('POST /api/sessions/changes/:id/notify-retry（#2759）', () => {
  it('重發失敗（發送那段丟例外）→ 500 NOTIFY_FAILED，不是 200', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { app, updates } = createApp('send-fails');
    const res = await post(app);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: '通知沒發出去', code: 'NOTIFY_FAILED' });
    expect(updates).toEqual([{ notify_error: 'boom' }]); // 失敗也寫回那一列
    expect(log).toHaveBeenCalledWith(expect.stringContaining('重發家長通知失敗'), 'boom');
    log.mockRestore();
  });

  it('找不到這筆異動 → 404', async () => {
    const res = await post(createApp('not-found').app);
    expect(res.status).toBe(404);
  });
});
