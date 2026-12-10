import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import invoicesRoute from './invoices';

/**
 * #1630：`findScopedInvoice` 讀 DB 失敗要 500，不能折成 404 ——
 * 404 跟「帳單不存在或不在你的範圍」在畫面上一模一樣，壞掉會看起來像正常。
 * 五個呼叫端都走它，所以五條都驗；也驗失敗時沒有寫入任何東西。
 */

const ID = '00000000-0000-0000-0000-000000000001';
const ITEM = '00000000-0000-0000-0000-000000000002';

function failingDb() {
  const writes: string[] = [];
  const from = (table: string) => {
    const builder: Record<string, unknown> = {};
    const write = (op: string) => () => {
      writes.push(`${op} ${table}`);
      return builder;
    };
    Object.assign(builder, {
      select: () => builder,
      eq: () => builder,
      in: () => builder,
      maybeSingle: () => Promise.resolve({ data: null, error: { message: 'boom' } }),
      single: () => Promise.resolve({ data: null, error: { message: 'boom' } }),
      insert: write('insert'),
      update: write('update'),
      delete: write('delete'),
      upsert: write('upsert'),
    });
    return builder;
  };
  return { writes, client: { from } };
}

async function call(method: string, path: string, body?: unknown) {
  const db = failingDb();
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', 'org-1');
    set('userId', 'admin-a');
    set('roles', ['admin']);
    set('permissions', ['manage_finance']);
    set('campusScope', null);
    await next();
  });
  app.route('/', invoicesRoute as unknown as Hono);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const res = await app.request(path, {
    method,
    ...(body
      ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }
      : {}),
  });
  return { status: res.status, writes: db.writes };
}

describe('findScopedInvoice 讀取失敗 → 500，不是 404（#1630）', () => {
  it.each([
    ['GET /:id', 'GET', `/${ID}`, undefined],
    ['POST /:id/items', 'POST', `/${ID}/items`, { type: 'adjustment', amount: 100 }],
    ['DELETE /:id/items/:itemId', 'DELETE', `/${ID}/items/${ITEM}`, undefined],
    [
      'POST /:id/payments',
      'POST',
      `/${ID}/payments`,
      { amount: 100, method: 'cash', paidAt: '2026-10-16' },
    ],
    ['POST /:id/void', 'POST', `/${ID}/void`, { reason: 'x' }],
  ])('%s', async (_label, method, path, body) => {
    const { status, writes } = await call(method, path, body);
    expect(status).toBe(500);
    expect(writes).toEqual([]);
  });
});

// #2962 第 6 列：學生檔案帳單章一次回清單＋summary。撈到一半（第二頁）失敗不回半套 —— 少一頁的 summary 會是錯的待繳
describe('GET /student/:studentId 撈一半失敗 → 500 LIST_FAILED，不回 data／summary', () => {
  it('第一頁滿 1000 張、第二頁回錯', async () => {
    const ranges: number[] = [];
    const builder: Record<string, unknown> = new Proxy(
      {
        range: (from: number) => {
          ranges.push(from);
          return Promise.resolve(
            from === 0
              ? { data: Array.from({ length: 1000 }, (_, i) => ({ id: String(i) })), error: null }
              : { data: null, error: { message: 'boom' } },
          );
        },
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: [], error: null }).then(resolve),
      },
      {
        get(target, prop: string) {
          if (prop in target) return (target as Record<string, unknown>)[prop];
          return () => builder;
        },
      },
    );
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', { from: () => builder });
      set('orgId', 'org-1');
      set('userId', 'admin-a');
      set('roles', ['admin']);
      set('permissions', ['manage_finance']);
      set('campusScope', null);
      await next();
    });
    app.route('/', invoicesRoute as unknown as Hono);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await app.request(`/student/${ID}`);
    const body = (await res.json()) as Record<string, unknown>;
    expect(ranges).toEqual([0, 1000]);
    expect(res.status).toBe(500);
    expect(body['code']).toBe('LIST_FAILED');
    expect(body).not.toHaveProperty('data');
    expect(body).not.toHaveProperty('summary');
  });
});
