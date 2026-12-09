import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const queued = vi.hoisted(() =>
  vi.fn(async (_c: unknown, _input: unknown): Promise<number | null> => 3),
);
vi.mock('../lib/notify-contact-book', () => ({ sendContactBookPublished: queued }));

import classLogsRoute from './class-logs';

/**
 * #2862：教務日誌（聯絡簿，一班一天）**第一次**發布才排通知；已發布再按一次不再排。
 * #2924 第五輪 T1：第一次發布回 notifiedCount（通知了幾位），卡片寫「已發布・通知了 N 位」。
 * 收件人、去重、偏好在契約 contact-book-published-2862（真 DB）。
 */
const ORG = '00000000-0000-0000-0000-0000000000aa';
const CAMPUS = '00000000-0000-0000-0000-0000000000c1';
const CLASS = '00000000-0000-0000-0000-0000000000e3';
const ROW = '00000000-0000-0000-0000-0000000000e4';

/** 每次 `.update(payload)` 記下來：通知失敗時不能寫回 notified_count（審核 N4） */
const updates: Array<Record<string, unknown>> = [];

function fakeDb(rows: Record<string, Array<Record<string, unknown>>>) {
  const make = (table: string) => {
    const data = rows[table] ?? [];
    const terminal = {
      maybeSingle: () => Promise.resolve({ data: data[0] ?? null, error: null }),
      single: () => Promise.resolve({ data: data[0] ?? null, error: null }),
      then: (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data, count: data.length, error: null }).then(resolve),
    };
    const builder: Record<string, unknown> = new Proxy(terminal, {
      get(target, prop: string) {
        if (prop in target) return (target as Record<string, unknown>)[prop];
        if (prop === 'update')
          return (payload: Record<string, unknown>) => {
            updates.push(payload);
            return builder;
          };
        return () => builder;
      },
    });
    return builder;
  };
  return { from: (table: string) => make(table) };
}

async function publish(publishedAt: string | null) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set(
      'supabase',
      fakeDb({
        class_logs: [
          {
            id: ROW,
            class_id: CLASS,
            log_date: '2026-12-08',
            published_at: publishedAt,
            classes: { name: '國二數學' },
          },
        ],
        classes: [{ id: CLASS, campus_id: CAMPUS }],
      }),
    );
    set('orgId', ORG);
    set('userId', 'caller');
    set('roles', ['admin']);
    set('permissions', ['*']);
    set('campusScope', null);
    await next();
  });
  app.route('/', classLogsRoute as unknown as Hono);
  return app.request(`/${ROW}/publish`, { method: 'POST' });
}

describe('POST /api/class-logs/:id/publish 的發布通知（#2862）', () => {
  beforeEach(() => {
    queued.mockClear();
    updates.length = 0;
  });

  it('草稿第一次發布：排一次通知，帶班、班名、日期', async () => {
    const res = await publish(null);
    expect(res.status).toBe(200);
    expect(queued).toHaveBeenCalledTimes(1);
    expect(queued.mock.calls[0]![1]).toEqual({
      classId: CLASS,
      className: '國二數學',
      date: '2026-12-08',
    });
    expect(((await res.json()) as { notifiedCount: number | null }).notifiedCount).toBe(3);
    expect(updates).toContainEqual({ notified_count: 3 });
  });

  it('通知失敗：發布照樣成功，notifiedCount 是 null（不寫成通知了 0 位）', async () => {
    queued.mockResolvedValueOnce(null);
    const res = await publish(null);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { notifiedCount: number | null }).notifiedCount).toBeNull();
    expect(updates.some((u) => 'notified_count' in u)).toBe(false);
  });

  it('已經發布過再按：不再排通知', async () => {
    const res = await publish('2026-12-08T10:00:00Z');
    expect(res.status).toBe(200);
    expect(queued).not.toHaveBeenCalled();
  });
});
