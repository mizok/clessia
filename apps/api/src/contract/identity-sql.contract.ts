import { createClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import {
  IDENTITY_SQL,
  loadIdentityViaSql,
  loadMeExtrasViaSql,
  loadOrgName,
  loadNickname,
  type IdentityRows,
} from '../lib/identity-sql';
import { loadIdentity } from '../middleware/auth';
import { SEED_ORG_ID } from '../test-utils/seed-borrow';

/**
 * Hyperdrive A（#1595）：身分 SQL 對**真的** Postgres 跑，結果要跟 REST 那條（真的 PostgREST）
 * **逐列相同** —— 每一個有登入的 seed 帳號都比。同時這也是 c12 退路的驗證：這裡沒有 Hyperdrive
 * binding，走的是標準的 `DATABASE_URL`（CI 由 `supabase status` 的 `DB_URL` 帶進來）。
 */

const DB = process.env['DATABASE_URL'];
const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];

if ((!DB || !URL || !KEY) && process.env['CONTRACT_REQUIRED']) {
  // skip 會顯示成綠（#1435 第三跑就是這樣），CI 上拿不到就紅
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL／SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY',
  );
}
const run = DB && URL && KEY ? describe : describe.skip;

/** 陣列順序不重要（json_agg 與 REST 都不保證順序），排序後再比 */
function normalize(rows: IdentityRows) {
  const sortDeep = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sortDeep).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sortDeep(x)]))
        : v;
  return sortDeep(rows);
}

run('身分 SQL 對真 Postgres（Hyperdrive A）', () => {
  const pool = new Pool({ connectionString: DB });
  const supabase = createClient(URL!, KEY!, { auth: { persistSession: false } });
  afterAll(() => pool.end());

  it('每一個有登入的 seed 帳號：SQL 與 REST 逐列相同', async () => {
    const { rows: users } = await pool.query<{ user_id: string; org_id: string }>(`
      select distinct u.id as user_id, u."orgId"::text as org_id
      from public.ba_user u
      -- 只比 seed 機構、seed 寫死 id 的帳號（#2881）：別支契約暫建的帳號是 Better Auth 的隨機字串，
      -- 迴圈跑到一半被對方清場刪掉，SQL 就回 null
      where u."orgId" = '${SEED_ORG_ID}'
        and u.id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-'
        and (exists (select 1 from public.user_roles r where r.user_id = u.id)
          or exists (select 1 from public.staff s where s.user_id = u.id)
          or exists (select 1 from public.parents p where p.user_id = u.id))`);
    expect(users.length).toBeGreaterThan(0); // 沒有任何帳號就什麼都沒比到

    let withCampuses = 0;
    let withChildren = 0;
    for (const { user_id, org_id } of users) {
      const viaSql = await loadIdentityViaSql(pool, user_id, org_id);
      const viaRest = await loadIdentity(supabase, user_id, org_id);
      expect(viaSql, user_id).not.toBeNull();
      expect(normalize(viaSql!), user_id).toEqual(normalize(viaRest!));
      if (viaSql!.staffRows.some((s) => (s as { staff_campuses: unknown[] }).staff_campuses.length))
        withCampuses++;
      if (
        viaSql!.parentRows.some(
          (p) => (p as { parent_student_relations: unknown[] }).parent_student_relations.length,
        )
      )
        withChildren++;
    }
    // 確認比到的資料真的有分校指派與家長關聯，不是一群空陣列在比空陣列
    expect(withCampuses).toBeGreaterThan(0);
    expect(withChildren).toBeGreaterThan(0);
  });

  it('/api/me 的 ba_user＋暱稱：SQL 與 REST 相同', async () => {
    const { rows: users } = await pool.query<{ user_id: string; org_id: string }>(
      `select u.id as user_id, u."orgId"::text as org_id from public.ba_user u where u."orgId" is not null and u.email like '%@demo.clessia.app'`,
    );
    expect(users.length).toBeGreaterThan(0);
    for (const { user_id, org_id } of users) {
      const viaSql = await loadMeExtrasViaSql(pool, user_id, org_id);
      const [u, nickname, orgName] = await Promise.all([
        supabase.from('ba_user').select('name, email, phone').eq('id', user_id).single(),
        // #1665：REST 那條的暱稱規則（沒有 staff 列也是 null，跟 SQL 子查詢一致）
        loadNickname(supabase, user_id, org_id),
        loadOrgName(supabase, org_id),
      ]);
      // 確認比到的是真的機構名，不是兩邊都 null
      expect(orgName, user_id).toBeTruthy();
      expect(viaSql, user_id).toEqual({ baUser: u.data, nickname, orgName });
    }
  });

  // 學生帳號 v1：seed 沒有學生帳號，上面那條比不到 students 的折法。暫時把一位學生連到同 org 的一個帳號
  // （REST 看不到未提交的交易，所以真的寫、finally 還原），在籍／帳號停用兩種狀態都比
  it('學生帳號：students 列的 SQL 與 REST 逐列相同（is_active AND account_active 折法一致）', async () => {
    const { rows } = await pool.query<{ student_id: string; user_id: string; org_id: string }>(`
      select st.id::text as student_id, u.id as user_id, st.org_id::text as org_id
      from public.students st
      join public.ba_user u on u."orgId" = st.org_id
      where st.org_id = '${SEED_ORG_ID}' and st.user_id is null and st.is_active
        -- 只借 seed 機構的人（#2881）：別支契約在拋棄式 org 暫建的帳號，對方清場一刪就紅
        and u.id in (select user_id from public.staff where org_id = '${SEED_ORG_ID}')
        and not exists (select 1 from public.students x where x.user_id = u.id)
        -- roles 空的話 SQL 那條刻意回 null 走 REST（#1616），就比不到 SQL 了
        and exists (select 1 from public.user_roles r where r.user_id = u.id)
      order by st.id, u.id limit 1`);
    const fx = rows[0]!;
    expect(fx).toBeDefined();
    try {
      for (const accountActive of [true, false]) {
        await pool.query(
          'update public.students set user_id = $1, account_active = $2 where id = $3::uuid',
          [fx.user_id, accountActive, fx.student_id],
        );
        const viaSql = await loadIdentityViaSql(pool, fx.user_id, fx.org_id);
        const viaRest = await loadIdentity(supabase, fx.user_id, fx.org_id);
        expect(viaSql!.studentRows).toEqual([
          { id: fx.student_id, status: accountActive ? 'active' : 'inactive' },
        ]);
        expect(normalize(viaSql!)).toEqual(normalize(viaRest!));
      }
    } finally {
      await pool.query(
        'update public.students set user_id = null, account_active = true where id = $1::uuid',
        [fx.student_id],
      );
    }
  });

  // #2861 審核 S2／S7：c1 的 org 過濾也要套在學生列上。user_id 雖然 UNIQUE，DB 仍允許別 org 的學生指到這個帳號。
  // REST 看不到未提交的交易，所以真的寫一筆別 org 的學生、finally 刪掉（連同那個 org）
  it('只看本 org：別 org 的學生列指到這個帳號 → SQL 與 REST 都不撈進來', async () => {
    const { rows } = await pool.query<{ user_id: string; org_id: string }>(
      `select s.user_id, s.org_id::text from public.staff s
        where s.org_id = '${SEED_ORG_ID}' and s.status = 'active'
          and not exists (select 1 from public.students x where x.user_id = s.user_id)
        order by s.user_id limit 1`,
    );
    const me = rows[0]!;
    const { rows: org } = await pool.query<{ id: string }>(
      `insert into public.organizations (name) values ('別的補習班（#2861 contract）') returning id::text`,
    );
    const otherOrg = org[0]!.id;
    try {
      await pool.query(
        `insert into public.students (org_id, name, grade, user_id) values ($1::uuid, '別 org 的學生帳號', 'J1', $2)`,
        [otherOrg, me.user_id],
      );
      const viaSql = await loadIdentityViaSql(pool, me.user_id, me.org_id);
      const viaRest = await loadIdentity(supabase, me.user_id, me.org_id);
      expect(viaSql!.studentRows).toEqual([]);
      expect(viaRest!.studentRows).toEqual([]);
      // 對照：用那個 org 查得到，證明這筆真的寫進去、是 org 條件擋掉的
      expect((await loadIdentity(supabase, me.user_id, otherOrg))!.studentRows).toHaveLength(1);
    } finally {
      await pool.query('delete from public.students where org_id = $1::uuid', [otherOrg]);
      await pool.query('delete from public.organizations where id = $1::uuid', [otherOrg]);
    }
  });

  it('只看本 org：同一個人在別 org 的停用 staff 列、家長列（含關聯學生）都不會被撈進來（交易內建、最後 rollback）', async () => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      // 挑一個本 org 同時有 staff 身分的帳號；家長身分在交易裡另外建，別 org 那筆才有對照
      const { rows } = await client.query<{ user_id: string; org_id: string }>(
        // 只借 seed 機構的 staff（#2881）：全庫 limit 1 會借到別支契約拋棄式 org 暫建的 staff，對方清場一刪就紅
        `select s.user_id, s.org_id::text from public.staff s
          where s.org_id = '${SEED_ORG_ID}' and s.status = 'active' order by s.user_id limit 1`,
      );
      const me = rows[0]!;
      const { rows: org } = await client.query<{ id: string }>(
        `insert into public.organizations (name) values ('別的補習班（#1595 contract）') returning id::text`,
      );
      const otherOrg = org[0]!.id;
      await client.query(
        `insert into public.staff (user_id, org_id, display_name, status) values ($1, $2::uuid, '別 org 的同一個人', 'inactive')`,
        [me.user_id, otherOrg],
      );
      // 別 org 的家長列＋一個關聯學生（#1616 reviewer：原本只有 staff，拿掉 parents 的 org 過濾也全綠）
      const { rows: stu } = await client.query<{ id: string }>(
        `insert into public.students (org_id, name, grade) values ($1::uuid, '別 org 的孩子', 'J1') returning id::text`,
        [otherOrg],
      );
      const { rows: par } = await client.query<{ id: string }>(
        `insert into public.parents (user_id, org_id, name) values ($1, $2::uuid, '別 org 的家長身分') returning id::text`,
        [me.user_id, otherOrg],
      );
      await client.query(
        `insert into public.parent_student_relations (parent_id, student_id) values ($1::uuid, $2::uuid)`,
        [par[0]!.id, stu[0]!.id],
      );

      const { rows: result } = await client.query(IDENTITY_SQL, [me.user_id, me.org_id]);
      const { staff, parents } = result[0] as {
        staff: { status: string; display_name: string }[];
        parents: { name: string; parent_student_relations: { student_id: string }[] }[];
      };
      expect(staff.length).toBeGreaterThan(0);
      expect(staff.every((s) => s.status === 'active')).toBe(true);
      expect(staff.some((s) => s.display_name === '別 org 的同一個人')).toBe(false);
      expect(parents.some((p) => p.name === '別 org 的家長身分')).toBe(false);
      const children = parents.flatMap((p) => p.parent_student_relations.map((r) => r.student_id));
      expect(children).not.toContain(stu[0]!.id);
    } finally {
      await client.query('rollback');
      client.release();
    }
  });
});
