import { Hono } from 'hono';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, describe } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { createServiceClientFromEnv } from '../lib/supabase';
import childrenRoute from '../routes/parent/children';

/**
 * #3306：`GET /api/me/children` 的順序固定（建立順序）。沒有 ORDER BY 時 Postgres 照實體位置回，
 * 改過任一位孩子的資料，順序就跟著變 —— 替身看不出來，要對真 DB 驗。
 */
const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
const DB = process.env['DATABASE_URL'];
if ((!URL || !KEY || !DB) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY／DATABASE_URL',
  );
}
const run = URL && KEY && DB ? describe : describe.skip;

run('GET /api/me/children 的順序（#3306）', () => {
  const pool = new Pool({ connectionString: DB });
  let orgId = '';
  const ids: Record<string, string> = {};
  const q = async <T>(sql: string, params: unknown[]) =>
    (await pool.query(sql, params)).rows as T[];

  beforeAll(async () => {
    [{ id: orgId }] = (await q<{ id: string }>(
      "INSERT INTO organizations (name) VALUES ('#3306 契約：孩子順序') RETURNING id",
      [],
    )) as [{ id: string }];
    // 寫入順序跟建立時間相反；乙、丙同一時間建立（同一批匯入）
    for (const [name, at] of [
      ['丙', '2026-03-02'],
      ['乙', '2026-03-02'],
      ['甲', '2026-03-01'],
    ] as const) {
      const [row] = await q<{ id: string }>(
        "INSERT INTO students (org_id, name, grade, created_at) VALUES ($1, $2, 'J1', $3) RETURNING id",
        [orgId, name, at],
      );
      ids[name] = row!.id;
    }
  });

  afterAll(async () => {
    if (orgId) {
      await q('DELETE FROM students WHERE org_id = $1', [orgId]);
      await q('DELETE FROM organizations WHERE id = $1', [orgId]);
    }
    await pool.end();
  });

  it('照建立順序，同時建立的比 id；中間改過某個孩子的資料，順序不變', async () => {
    const supabase = createServiceClientFromEnv({
      SUPABASE_URL: URL!,
      SUPABASE_SECRET_KEY: KEY!,
    } as never);
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('roles', ['parent']);
      set('childDb', createChildDb(supabase as never, Object.values(ids), orgId));
      await next();
    });
    app.route('/', childrenRoute as unknown as Hono);
    const list = async () => {
      const res = await app.request('/');
      expect(res.status).toBe(200);
      return ((await res.json()) as { data: Array<{ id: string }> }).data.map((k) => k.id);
    };

    const expected = [ids['甲'], ...[ids['乙'], ids['丙']].sort()];
    expect(await list()).toEqual(expected);
    for (const name of ['甲', '乙', '丙']) {
      await q("UPDATE students SET grade = 'J2' WHERE id = $1", [ids[name]]);
      expect(await list()).toEqual(expected);
    }
  });
});
