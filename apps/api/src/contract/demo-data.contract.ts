import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * 展示資料 v2（#2673）的機器版驗收清單 —— `kb/wiki/architecture/demo-data.md` 那張逐頁狀態表
 * 裡「靠資料才看得到」的關鍵筆數。seed-demo.sql 不准 RAISE（#838），所以資料在不在由這支查。
 *
 * 「今天」不用測試當下的日期，而是從資料推回 seed 套用的那天（今天停課的那堂）——
 * 本機庫可能是昨天套的，用測試當天會假紅。
 */

const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB ? describe : describe.skip;
const pool = DB ? new Pool({ connectionString: DB }) : null;
afterAll(() => pool?.end());

const ORG = '11111111-1111-1111-1111-111111111111';

async function one<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> {
  const { rows } = await pool!.query(sql, params);
  return rows[0] as T;
}
async function n(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await one<{ n: string }>(sql, params)).n);
}

/** seed 檔裡 anchor 區塊那一行（單行運算式），把 v_now_local 換成參數 */
function anchorExpr(): string {
  const file = readFileSync(resolve(__dirname, '../../../../supabase/seed-demo.sql'), 'utf8');
  const block = file.split('-- anchor:start')[1]?.split('-- anchor:end')[0] ?? '';
  const line = block.split('\n').find((l) => l.trim().startsWith('v_anchor :='));
  if (!line) throw new Error('seed-demo.sql 找不到 anchor 區塊的 v_anchor := 那一行');
  return line
    .trim()
    .replace(/^v_anchor :=\s*/, '')
    .replace(/;\s*$/, '')
    .replaceAll('v_now_local', '$1::timestamp');
}

run('seed-demo 今天 5 堂的錨定：取整到 :00／:30、夾在 15:00–18:00', () => {
  it.each([
    ['2026-12-02 10:10', '15:00:00', '13:00:00'], // 早上：五堂全在下午、都還沒開始
    ['2026-12-02 17:29', '17:00:00', '15:00:00'],
    ['2026-12-02 17:40', '17:30:00', '15:30:00'],
    ['2026-12-02 21:50', '18:00:00', '16:00:00'], // 晚上：夾回，最後一堂 20:00–21:30
  ])('%s → 基準 %s、第一堂 %s', async (now, anchor, first) => {
    const row = await one<{ anchor: string; first: string; last_end: string }>(
      `select (a)::time::text as anchor, (a - interval '2 hours')::time::text as first,
              (a + interval '2 hours' + interval '90 minutes')::time::text as last_end
         from (select ${anchorExpr()} as a) x`,
      [now],
    );
    expect(row.anchor).toBe(anchor);
    expect(row.first).toBe(first);
    expect(row.last_end <= '21:30:00').toBe(true);
  });
});

run('seed-demo 展示資料：逐頁狀態表的關鍵筆數', () => {
  let day = '';
  beforeAll(async () => {
    const row = await one<{ d: string }>(
      `select se.session_date::text as d from schedule_changes sc join sessions se on se.id = sc.session_id
        where sc.org_id = $1 and sc.change_type = 'cancellation' and sc.reason = '何老師臨時有事'`,
      [ORG],
    );
    day = row?.d ?? '';
  });

  it('兩個分校、一間停辦；六位老師；40 位學生（停用 1）', async () => {
    expect(await n(`select count(*) n from campuses where org_id = $1 and is_active`, [ORG])).toBe(
      2,
    );
    expect(
      await n(`select count(*) n from campuses where org_id = $1 and not is_active`, [ORG]),
    ).toBe(1);
    expect(
      await n(
        `select count(*) n from staff s join user_roles r on r.user_id = s.user_id and r.role = 'teacher'
          where s.org_id = $1 and s.status = 'active'`,
        [ORG],
      ),
    ).toBe(6);
    expect(await n(`select count(*) n from students where org_id = $1`, [ORG])).toBe(40);
    expect(
      await n(`select count(*) n from students where org_id = $1 and not is_active`, [ORG]),
    ).toBe(1);
  });

  it('兩個營業中的分校都填了營業時間（#2677）', async () => {
    expect(
      await n(
        `select count(*) n from campuses where org_id = $1 and is_active and nullif(trim(business_hours), '') is not null`,
        [ORG],
      ),
    ).toBe(2);
  });

  it('今天 5 堂：已點名 1、沒點名 1、代課 1、停課 1', async () => {
    expect(day).not.toBe('');
    expect(
      await n(`select count(*) n from sessions where org_id = $1 and session_date = $2`, [
        ORG,
        day,
      ]),
    ).toBe(5);
    expect(
      await n(
        `select count(*) n from sessions where org_id = $1 and session_date = $2 and status = 'cancelled'`,
        [ORG, day],
      ),
    ).toBe(1);
    expect(
      await n(
        `select count(*) n from schedule_changes sc join sessions se on se.id = sc.session_id
          where sc.org_id = $1 and se.session_date = $2 and sc.change_type = 'substitute'`,
        [ORG, day],
      ),
    ).toBe(1);
    expect(
      await n(
        `select count(*) n from events where org_id = $1 and event_date = $2 and attendance_taken_at is not null`,
        [ORG, day],
      ),
    ).toBe(1);
    // 已上完卻沒點名的那堂（國三自然 B 班）
    expect(
      await n(
        `select count(*) n from events where org_id = $1 and event_date = $2 and title = '國三自然 B 班'
            and attendance_taken_at is null`,
        [ORG, day],
      ),
    ).toBe(1);
  });

  it('課務異動 7 種都有', async () => {
    expect(
      await n(`select count(distinct change_type) n from schedule_changes where org_id = $1`, [
        ORG,
      ]),
    ).toBe(7);
  });

  it('帳單：逾期 2 個家庭（最久約 70 天）、部分繳 1、作廢 1、退費 1、本月沒開單 2', async () => {
    const owed = `
      with t as (
        select i.id, i.student_id, i.due_date,
               (select coalesce(sum(amount), 0) from invoice_items where invoice_id = i.id) as total,
               (select coalesce(sum(case kind when 'payment' then amount else -amount end), 0)
                  from payment_records where invoice_id = i.id) as paid
          from invoices i where i.org_id = $1 and i.voided_at is null)`;
    expect(
      await n(
        `${owed} select count(distinct student_id) n from t where paid < total and due_date < $2`,
        [ORG, day],
      ),
    ).toBe(2);
    expect(
      await n(`${owed} select max($2::date - due_date) n from t where paid < total`, [ORG, day]),
    ).toBe(70);
    expect(await n(`${owed} select count(*) n from t where paid > 0 and paid < total`, [ORG])).toBe(
      1,
    );
    expect(
      await n(`select count(*) n from invoices where org_id = $1 and voided_at is not null`, [ORG]),
    ).toBe(1);
    expect(
      await n(`select count(*) n from payment_records where org_id = $1 and kind = 'refund'`, [
        ORG,
      ]),
    ).toBe(1);
    expect(
      await n(
        `select count(*) n from enrollments e where e.org_id = $1 and e.status = 'active'
            and e.billing_mode = 'monthly' and e.effective_from = date_trunc('month', $2::date)
            and not exists (select 1 from invoice_items ii where ii.enrollment_id = e.id
                              and ii.period_month = date_trunc('month', $2::date))`,
        [ORG, day],
      ),
    ).toBe(2);
  });

  it('報名狀態：待繳費 2、暫停 1、退班 ≥1、作廢 1', async () => {
    const by = async (s: string) =>
      n(`select count(*) n from enrollments where org_id = $1 and status = $2`, [ORG, s]);
    expect(await by('pending_payment')).toBe(2);
    expect(await by('suspended')).toBe(1);
    expect(await by('withdrawal')).toBeGreaterThanOrEqual(1);
    expect(await by('void')).toBe(1);
  });

  it('申請：家長報名 7 種狀態、試聽 4 種、公開申請 5 種、續課異動 3 種', async () => {
    const distinct = (t: string) =>
      n(`select count(distinct status) n from ${t} where org_id = $1`, [ORG]);
    expect(await distinct('enrollment_requests')).toBe(7);
    expect(await distinct('trial_requests')).toBe(4);
    expect(await distinct('public_applications')).toBe(5);
    expect(await distinct('renewal_requests')).toBe(3);
  });

  it('今天請假 3 位（含跨日）；聯絡簿今天欠 2 則（國三數學 A 班）', async () => {
    expect(
      await n(
        `select count(*) n from leave_requests where org_id = $1 and $2::date between start_date and end_date`,
        [ORG, day],
      ),
    ).toBe(3);
    expect(
      await n(
        `select count(*) n from enrollments e join classes c on c.id = e.class_id
          where c.org_id = $1 and c.name = '國三數學 A 班' and e.status = 'active'
            and not exists (select 1 from contact_book_entries cb
                             where cb.student_id = e.student_id and cb.entry_date = $2)`,
        [ORG, day],
      ),
    ).toBe(2);
  });

  it('收件匣：主任 8、周雅琳 4、張建國 5；三組以上手足', async () => {
    const inbox = (email: string) =>
      n(
        `select count(*) n from notifications x join ba_user u on u.id = x.user_id
          where x.org_id = $1 and u.email = $2`,
        [ORG, email],
      );
    expect(await inbox('admin@demo.clessia.app')).toBe(8);
    expect(await inbox('teacher0001@demo.clessia.app')).toBe(4);
    expect(await inbox('parent03@demo.clessia.app')).toBe(5);
    expect(
      await n(
        `select count(*) n from (select parent_id from parent_student_relations r
            join parents p on p.id = r.parent_id where p.org_id = $1
          group by parent_id having count(*) > 1) x`,
        [ORG],
      ),
    ).toBeGreaterThanOrEqual(3);
  });
});
