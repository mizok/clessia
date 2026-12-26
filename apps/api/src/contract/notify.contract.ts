import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import {
  adminsForCampuses,
  notify,
  teachersForSessionGroups,
  teachersForSessions,
} from '../lib/notify';
import { groupByClass } from '../lib/notify-schedule';
import { RECIPIENTS_SQL } from '../lib/staff-digests';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * #1693：收件人推導對**真的** PostgREST 跑，結果要跟「同一題用 SQL 獨立算一次」逐筆相同
 * （照 identity-sql.contract 的做法）。**只讀 seed** —— user_roles 是全域的（不分 org），
 * 改它會影響別人，所以不造管理員，拿 seed 現有的 13 位（3 位全分校、其餘被指派分校）來對。
 * 寫入那一條自己建 org、測完刪掉。
 *
 * **課堂只挑 seed 的 org**：別的契約檔會同時建自己的 org、建完就刪（課堂、換過手的時段）。
 * 挑「全庫最新」會挑到那些暫時資料，挑完到比對之間被刪掉或改掉，全套平行跑時偶發紅。
 */
const SEED_ORG = `SELECT id FROM organizations WHERE slug = 'demo'`;

const DB = process.env['DATABASE_URL'];
const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
if ((!DB || !URL || !KEY) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL／SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY',
  );
}
const run = DB && URL && KEY ? describe : describe.skip;

run('站內通知的收件人推導對真 DB（#1693）', () => {
  const pool = new Pool({ connectionString: DB });
  const supabase = createClient(URL!, KEY!, { auth: { persistSession: false } });
  const testOrgs: string[] = [];
  afterAll(async () => {
    if (testOrgs.length)
      await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [testOrgs]);
    await pool.end();
  });

  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, params)).rows;
  const sorted = (xs: string[]) => [...xs].sort();

  /**
   * 獨立的 SQL 版（#3232 起不只看教職員列）：本機構的人＝ba_user."orgId" 是本機構 ∪ 在本機構有教職員列；
   * 有教職員列就要有 active 的；權限看 admin 那一列；範圍 = 全分校權限 或 本機構教職員列被指派到其中一個分校
   */
  const adminsBySql = async (orgId: string, campusIds: string[], permission?: string) =>
    (
      await q<{ user_id: string }>(
        `WITH members AS (
           SELECT id AS user_id FROM ba_user WHERE "orgId" = $1
           UNION SELECT user_id FROM staff WHERE org_id = $1)
         SELECT m.user_id FROM members m
         JOIN user_roles ur ON ur.user_id = m.user_id AND ur.role = 'admin'
         WHERE (NOT EXISTS (SELECT 1 FROM staff s WHERE s.user_id = m.user_id AND s.org_id = $1)
                OR EXISTS (SELECT 1 FROM staff s WHERE s.user_id = m.user_id AND s.org_id = $1 AND s.status = 'active'))
           AND ($3::text IS NULL OR ur.permissions ? $3 OR ur.permissions ? '*')
           AND (ur.permissions ? 'all_campuses' OR ur.permissions ? '*'
                OR EXISTS (SELECT 1 FROM staff s JOIN staff_campuses sc ON sc.staff_id = s.id
                           WHERE s.user_id = m.user_id AND s.org_id = $1 AND sc.campus_id = ANY($2::uuid[])))`,
        [orgId, campusIds, permission ?? null],
      )
    ).map((r) => r.user_id);

  it('每個分校：adminsForCampuses 與 SQL 逐筆相同（含 manage_finance 版）；有被指派分校的管理員才有鑑別力', async () => {
    // **只掃 seed 的 org**（同 #2059 對課堂的處理）：別的契約檔會同時建自己的 org，用 seed 裡 id 最小的
    // 管理員（`BORROW_SEED_ADMIN`）建 staff、測完就刪。掃全庫會掃到那些暫時的 org，
    // 而它在「lib 查一次、SQL 再查一次」之間被刪掉 → 兩邊對不上（main 1e916379 的 CI 紅；本機用
    // 「一直建 org＋staff 再刪」的壓力法重現得出來）
    const campuses = await q<{ id: string; org_id: string }>(
      `SELECT c.id, c.org_id FROM campuses c
       WHERE c.org_id = (${SEED_ORG})
         AND EXISTS (SELECT 1 FROM staff s WHERE s.org_id = c.org_id)`,
    );
    expect(campuses.length).toBeGreaterThan(1); // 至少兩個分校，「別的分校收不到」才驗得到
    let discriminating = 0;
    for (const c of campuses) {
      const viaLib = sorted(await adminsForCampuses(supabase, c.org_id, [c.id]));
      expect(viaLib).toEqual(sorted(await adminsBySql(c.org_id, [c.id])));
      expect(
        sorted(
          await adminsForCampuses(supabase, c.org_id, [c.id], { permission: 'manage_finance' }),
        ),
      ).toEqual(sorted(await adminsBySql(c.org_id, [c.id], 'manage_finance')));
      const allInOrg = await adminsBySql(
        c.org_id,
        campuses.filter((x) => x.org_id === c.org_id).map((x) => x.id),
      );
      if (viaLib.length < allInOrg.length) discriminating++; // 有人被排除 = 分校範圍真的在作用
    }
    expect(discriminating).toBeGreaterThan(0);
  });

  // #3232：總管理者（`*`、沒有教職員資料）原本一則都收不到。seed 的機構裡就有這種人
  it('沒有教職員列的總管理者：每個分校都收得到（REST 與排程的 RECIPIENTS_SQL 兩條都是）', async () => {
    const [owner] = await q<{ user_id: string; org_id: string }>(
      `SELECT ur.user_id, u."orgId" AS org_id FROM user_roles ur JOIN ba_user u ON u.id = ur.user_id
        WHERE ur.role = 'admin' AND ur.permissions ? '*' AND u."orgId" = (${SEED_ORG})
          AND NOT EXISTS (SELECT 1 FROM staff s WHERE s.user_id = ur.user_id AND s.org_id = u."orgId")
        ORDER BY ur.user_id LIMIT 1`,
    );
    expect(owner).toBeDefined();
    const campuses = await q<{ id: string }>(`SELECT id FROM campuses WHERE org_id = $1`, [
      owner!.org_id,
    ]);
    for (const c of campuses) {
      expect(await adminsForCampuses(supabase, owner!.org_id, [c.id])).toContain(owner!.user_id);
    }
    const recipients = await q<{ user_id: string; permissions: string[] }>(RECIPIENTS_SQL, [
      [owner!.org_id],
    ]);
    expect(recipients.find((r) => r.user_id === owner!.user_id)?.permissions).toContain('*');
  });

  it('課堂的老師：teachersForSessions 與 SQL 逐筆相同', async () => {
    const sessions = await q<{ id: string; org_id: string }>(
      `SELECT id, org_id FROM sessions WHERE org_id = (${SEED_ORG})
        ORDER BY session_date DESC, id LIMIT 30`,
    );
    expect(sessions.length).toBeGreaterThan(0);
    let nonEmpty = 0;
    for (const s of sessions) {
      const bySql = (
        await q<{ user_id: string }>(
          `SELECT DISTINCT st.user_id FROM staff st
           JOIN user_roles ur ON ur.user_id = st.user_id AND ur.role = 'teacher'
           WHERE st.org_id = $1 AND st.status = 'active' AND st.id IN (
             SELECT teacher_id FROM sessions WHERE id = $2 AND org_id = $1 AND teacher_id IS NOT NULL
             UNION
             SELECT sc.teacher_id FROM schedules sc JOIN classes c ON c.id = sc.class_id
             JOIN sessions ss ON ss.id = $2 AND ss.org_id = $1 AND ss.class_id = sc.class_id
             WHERE c.org_id = $1 AND sc.teacher_id IS NOT NULL
               -- 那堂課當天有效的時段（#1100 #22 Q3）；課堂沒排日期就不篩 —— 跟 lib 同一條規則
               AND (ss.session_date IS NULL OR (sc.effective_from <= ss.session_date
                    AND (sc.effective_to IS NULL OR sc.effective_to >= ss.session_date))))`,
          [s.org_id, s.id],
        )
      ).map((r) => r.user_id);
      const viaLib = await teachersForSessions(supabase, s.org_id, [s.id]);
      expect(sorted(viaLib)).toEqual(sorted(bySql));
      if (bySql.length > 0) nonEmpty++;
    }
    expect(nonEmpty).toBeGreaterThan(0); // 全空的話什麼都沒比到
  });

  it('課務異動一批跨班：groupByClass＋teachersForSessionGroups 每班與 SQL 逐筆相同（#1693）', async () => {
    // 同一個 org 裡挑兩個班、各兩堂，當成同一批
    const picked = await q<{
      id: string;
      org_id: string;
      class_id: string;
      name: string;
      campus_id: string | null;
    }>(
      `WITH k AS (
         SELECT s.org_id, s.class_id FROM sessions s WHERE s.org_id = (${SEED_ORG})
         GROUP BY s.org_id, s.class_id
         HAVING count(*) >= 2 ORDER BY s.org_id, s.class_id LIMIT 2)
       SELECT s.id, s.org_id, s.class_id, c.name, c.campus_id FROM k
       CROSS JOIN LATERAL (SELECT id, org_id, class_id FROM sessions
         WHERE class_id = k.class_id ORDER BY session_date, id LIMIT 2) s
       JOIN classes c ON c.id = s.class_id`,
    );
    const orgId = picked[0]!.org_id;
    const rows = picked
      .filter((p) => p.org_id === orgId)
      .map((p) => ({ session_id: p.id, change_type: 'cancellation' as const }));
    expect(new Set(picked.filter((p) => p.org_id === orgId).map((p) => p.class_id)).size).toBe(2);

    const groups = await groupByClass(supabase, orgId, rows);
    const recipients = await teachersForSessionGroups(supabase, orgId, groups);
    for (const p of picked.filter((x) => x.org_id === orgId)) {
      expect(groups.get(p.class_id)?.name).toBe(p.name); // classes(name) 的嵌入真的取得到
      // #1023：管理員依班的分校挑，campus_id 要真的從嵌入取得到
      expect(groups.get(p.class_id)?.campusId).toBe(p.campus_id);
    }
    let nonEmpty = 0;
    for (const [classId, g] of groups) {
      const bySql = (
        await q<{ user_id: string }>(
          `SELECT DISTINCT st.user_id FROM staff st
           JOIN user_roles ur ON ur.user_id = st.user_id AND ur.role = 'teacher'
           WHERE st.org_id = $1 AND st.status = 'active' AND st.id IN (
             SELECT teacher_id FROM sessions WHERE id = ANY($2) AND org_id = $1 AND teacher_id IS NOT NULL
             UNION
             SELECT sc.teacher_id FROM schedules sc JOIN classes c ON c.id = sc.class_id
             JOIN sessions ss ON ss.id = ANY($2) AND ss.org_id = $1 AND ss.class_id = sc.class_id
             WHERE c.org_id = $1 AND sc.class_id = $3 AND sc.teacher_id IS NOT NULL
               AND (ss.session_date IS NULL OR (sc.effective_from <= ss.session_date
                    AND (sc.effective_to IS NULL OR sc.effective_to >= ss.session_date))))`,
          [orgId, g.sessionIds, classId],
        )
      ).map((r) => r.user_id);
      expect(sorted(recipients.get(classId) ?? [])).toEqual(sorted(bySql));
      if (bySql.length > 0) nonEmpty++;
    }
    expect(nonEmpty).toBeGreaterThan(0);
  });

  it('notify：寫進去就是 skipped／ROLE_PUSH_DISABLED；同一個鍵再寫一次不會多一則', async () => {
    const orgId = (
      await q<{ id: string }>(`INSERT INTO organizations (name) VALUES ($1) RETURNING id`, [
        `c1693-${randomUUID()}`,
      ])
    )[0]!.id;
    testOrgs.push(orgId);
    const [user] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    const row = {
      orgId,
      userId: user!.user_id,
      role: 'admin' as const,
      kind: 'application_received' as const,
      dedupeKey: `application:${randomUUID()}`,
      title: '新的報名申請',
      body: 'x',
      url: '/admin/applications',
    };
    expect(await notify(supabase, [row])).toBe(1);
    expect(await notify(supabase, [row])).toBe(0);
    expect(
      await q(
        `SELECT role, kind, push_status, push_error, read_at FROM notifications WHERE org_id = $1`,
        [orgId],
      ),
    ).toEqual([
      {
        role: 'admin',
        kind: 'application_received',
        push_status: 'skipped',
        push_error: 'ROLE_PUSH_DISABLED',
        read_at: null,
      },
    ]);
  });
});
