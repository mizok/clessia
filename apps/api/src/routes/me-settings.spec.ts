import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import meSettingsRoute from './me-settings';

/**
 * 個人設定 —— 只有自己的。替身是**真的會套用 eq 過濾**的記憶體表：
 * 拿掉路由裡的 `.eq('user_id', …)`，讀到別人那一列的那條就會紅。
 */
type Row = { user_id: string; settings: unknown; updated_at?: string };

function memoryDb(seed: Row[] = []) {
  const rows: Row[] = structuredClone(seed);
  const from = (table: string) => {
    expect(table).toBe('user_settings');
    const filters: Array<(r: Row) => boolean> = [];
    const b = {
      select: () => b,
      eq: (k: keyof Row, v: unknown) => (filters.push((r) => r[k] === v), b),
      maybeSingle: () =>
        Promise.resolve({
          data: rows.filter((r) => filters.every((f) => f(r)))[0] ?? null,
          error: null,
        }),
      upsert: (row: Row, opts: { onConflict: string }) => {
        expect(opts.onConflict).toBe('user_id');
        const hit = rows.find((r) => r.user_id === row.user_id);
        if (hit) Object.assign(hit, row);
        else rows.push(row);
        return Promise.resolve({ error: null });
      },
    };
    return b;
  };
  return { rows, client: { from } };
}

function call(db: ReturnType<typeof memoryDb>, userId = 'me') {
  const a = new Hono();
  a.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('userId', userId);
    await next();
  });
  a.route('/', meSettingsRoute as unknown as Hono);
  return (method: string, body?: unknown) =>
    a.request('/settings', {
      method,
      ...(body
        ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }
        : {}),
    });
}

const CAMPUS = '11111111-1111-4111-8111-111111111111';

describe('GET /settings', () => {
  it('沒有那一列 → {}；只讀自己那一列，不讀別人的', async () => {
    const db = memoryDb([{ user_id: 'other', settings: { hand: 'left' } }]);
    const res = await call(db)('GET');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it('存著的設定照回；不認得的鍵丟掉', async () => {
    const db = memoryDb([{ user_id: 'me', settings: { hand: 'left', theme: 'dark' } }]);
    expect(await (await call(db)('GET')).json()).toEqual({ hand: 'left' });
  });
});

describe('PUT /settings', () => {
  it('寫進自己那一列（user_id 取自 session，body 帶別人的被擋）', async () => {
    const db = memoryDb();
    const res = await call(db)('PUT', { hand: 'right', defaultCampusId: CAMPUS });
    expect(res.status).toBe(200);
    expect(db.rows).toEqual([
      expect.objectContaining({
        user_id: 'me',
        settings: { hand: 'right', defaultCampusId: CAMPUS },
      }),
    ]);
    const sneaky = await call(db)('PUT', { hand: 'left', user_id: 'other' });
    expect(sneaky.status).toBe(400);
  });

  it('整份覆寫：第二次沒帶的鍵就不在了', async () => {
    const db = memoryDb([{ user_id: 'me', settings: { hand: 'left', defaultCampusId: CAMPUS } }]);
    await call(db)('PUT', { hand: 'right' });
    expect(db.rows[0].settings).toEqual({ hand: 'right' });
  });

  it.each([[{ hand: 'up' }], [{ defaultCampusId: 'x' }], [{ theme: 'dark' }]])(
    '壞值 %j → 400，不寫',
    async (body) => {
      const db = memoryDb();
      expect((await call(db)('PUT', body)).status).toBe(400);
      expect(db.rows).toEqual([]);
    },
  );
});
