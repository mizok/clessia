import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * `npm run db:demo`（#2673 PR③）跑過之後的帳號那一半。CI 不跑 db:demo（它只連本機），
 * 所以「沒有任何家長有電話」＝沒跑過 → skip；跑過了就每位 active 家長都要有電話、
 * 每位學生都要有家長。
 */

const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const pool = DB ? new Pool({ connectionString: DB }) : null;
afterAll(() => pool?.end());

const ORG = '11111111-1111-1111-1111-111111111111';

describe.skipIf(!DB)('db:demo 跑過之後（#2673）', () => {
  it('每位 active 家長有電話、每位學生有家長', async (ctx) => {
    const { rows } = await pool!.query(
      `select count(*) filter (where u.phone is not null)::int as with_phone,
              count(*) filter (where p.status = 'active' and u.phone is null)::int as active_no_phone,
              (select count(*)::int from public.students s
                where s.org_id = $1
                  and not exists (select 1 from public.parent_student_relations r
                                   where r.student_id = s.id)) as orphan_students
         from public.parents p join public.ba_user u on u.id = p.user_id
        where p.org_id = $1`,
      [ORG],
    );
    const r = rows[0] as { with_phone: number; active_no_phone: number; orphan_students: number };
    if (r.with_phone === 0) ctx.skip(); // 沒跑過 db:demo
    expect(r.active_no_phone).toBe(0);
    expect(r.orphan_students).toBe(0);
  });
});
