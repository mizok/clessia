import { createClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChildDb } from '../lib/child-db';

/**
 * #2924 第五輪 T6：家長到班頁的「隨堂點名：每堂由誰點名」照機構的「誰負責點名」
 * （`organizations.attendance_responsible`，#920）。`childDb.orgAttendanceResponsible()` 對真 DB：
 * 欄位名、兩個值、讀不到的預設。單元測試的替身 DB 抓不到欄位拼錯，所以釘在這裡。
 */
const DB = process.env['DATABASE_URL'];
const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
if ((!DB || !URL || !KEY) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL／SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY',
  );
}
const run = DB && URL && KEY ? describe : describe.skip;

run('家長端「誰負責點名」（#2924 T6）對真 DB', () => {
  const pool = new Pool({ connectionString: DB });
  const supabase = createClient(URL!, KEY!, { auth: { persistSession: false } });
  let orgId = '';

  beforeAll(async () => {
    const { rows } = await pool.query(
      "insert into organizations (name) values ('#2924 契約：誰負責點名') returning id",
    );
    orgId = rows[0].id as string;
  });

  afterAll(async () => {
    if (orgId) await pool.query('delete from organizations where id = $1', [orgId]);
    await pool.end();
  });

  const read = () => createChildDb(supabase as never, [], orgId).orgAttendanceResponsible();

  it('新機構預設行政負責 → admin；改成老師負責 → teacher', async () => {
    expect(await read()).toMatchObject({ responsible: 'admin', error: null });
    await pool.query("update organizations set attendance_responsible = 'teacher' where id = $1", [
      orgId,
    ]);
    expect(await read()).toMatchObject({ responsible: 'teacher', error: null });
  });
});
