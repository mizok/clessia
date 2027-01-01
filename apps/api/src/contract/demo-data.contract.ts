import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * 展示資料 v2（#2673）的機器版驗收清單 —— `kb/wiki/architecture/demo-data.md` 那張逐頁狀態表
 * 裡「靠資料才看得到」的關鍵筆數。seed-demo.sql 不准 RAISE（#838），所以資料在不在由這支查。
 *
 * 數的是**這次自己套的** seed，不是共用庫的現況（#3324）：開一個交易重套 seed-demo.sql，在同一條連線上數，
 * 數完 ROLLBACK。別席在 demo 上收款、別支契約多發一則通知都數不到，共用庫也一列不變
 * （不必補跑 db:demo）。REPEATABLE READ＝套完之後別人才提交的列也看不到。
 * 交易會鎖住 demo 的列，所以 vitest.contract.config.mts 讓這支自己先跑完，別支才開始。
 */

const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB ? describe : describe.skip;
const db = DB ? new Client({ connectionString: DB }) : null;
const SEED = readFileSync(resolve(__dirname, '../../../../supabase/seed-demo.sql'), 'utf8');

beforeAll(async () => {
  if (!db) return;
  await db.connect();
  await db.query('begin isolation level repeatable read');
  await db.query(SEED);
});
afterAll(async () => {
  if (!db) return;
  await db.query('rollback');
  await db.end();
});

const ORG = '11111111-1111-1111-1111-111111111111';

async function one<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> {
  const { rows } = await db!.query(sql, params);
  return rows[0] as T;
}
async function n(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await one<{ n: string }>(sql, params)).n);
}

/** seed 檔裡 anchor 區塊那一行（單行運算式），把 v_now_local 換成參數 */
function anchorExpr(): string {
  const block = SEED.split('-- anchor:start')[1]?.split('-- anchor:end')[0] ?? '';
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

  it('兩個分校、一間停辦；六位老師；44 位學生（含同名驗收 4 位，#3762；停用 1）', async () => {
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
    expect(await n(`select count(*) n from students where org_id = $1`, [ORG])).toBe(44);
    expect(
      await n(`select count(*) n from students where org_id = $1 and not is_active`, [ORG]),
    ).toBe(1);
  });

  it('兩個營業中的分校都填了立案名稱與證號（#3506，收據印得出完整抬頭）', async () => {
    expect(
      await n(
        `select count(*) n from campuses where org_id = $1 and is_active and legal_name is not null and license_no is not null`,
        [ORG],
      ),
    ).toBe(2);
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

  it('四項補強（#2699）：林子晴逾期單只落一校、進行中考試缺考／補考各 1、張宇軒下週內停課＋補課、額滿 2 班', async () => {
    // ① 林子晴最久那張未繳單，明細的班只落一個分校（帳單分校篩選才列得出來）
    const lin = await one<{ campuses: string; unpaid: string }>(
      `select count(distinct c.campus_id)::text as campuses,
              (sum(ii.amount) - coalesce((select sum(amount) from payment_records where invoice_id = i.id), 0))::text as unpaid
         from invoices i join students s on s.id = i.student_id and s.name = '林子晴'
         join invoice_items ii on ii.invoice_id = i.id
         join enrollments en on en.id = ii.enrollment_id join classes c on c.id = en.class_id
        where i.org_id = $1 and i.voided_at is null and $2::date - i.due_date >= 60
        group by i.id
       having sum(ii.amount) > coalesce((select sum(amount) from payment_records where invoice_id = i.id), 0)`,
      [ORG, day],
    );
    expect(lin).toEqual({ campuses: '1', unpaid: '4800' });
    // ② 進行中的校內考：缺考、補考各 1，還有沒登的
    const exam = await one<{ absent: string; makeup: string; unlogged: string }>(
      `select count(*) filter (where sc.status = 'absent')::text as absent,
              count(*) filter (where sc.status = 'makeup')::text as makeup,
              ((select count(distinct en.student_id) from academy_exam_classes ac
                  join enrollments en on en.class_id = ac.class_id and en.status = 'active'
                 where ac.exam_id = e.id) - count(*))::text as unlogged
         from academy_exams e left join academy_scores sc on sc.exam_id = e.id
        where e.org_id = $1 and e.status = 'active' group by e.id`,
      [ORG],
    );
    expect(exam.absent).toBe('1');
    expect(exam.makeup).toBe('1');
    expect(Number(exam.unlogged)).toBeGreaterThanOrEqual(1);
    // ③ 張宇軒的班在今天起 7 天內有一堂停課、且有補課
    expect(
      await n(
        `select count(*) n from sessions se join enrollments en on en.class_id = se.class_id
           join students s on s.id = en.student_id and s.name = '張宇軒'
          where se.org_id = $1 and se.status = 'cancelled' and se.session_date between $2::date and $2::date + 7
            and exists (select 1 from sessions mk where mk.makeup_for_session_id = se.id)`,
        [ORG, day],
      ),
    ).toBeGreaterThanOrEqual(1);
    // ④ 在籍人數達上限的班（/enrollment 顯示額滿）
    expect(
      await n(
        `select count(*) n from classes c where c.org_id = $1 and c.is_active and c.max_students is not null
            and (select count(*) from enrollments e where e.class_id = c.id and e.status = 'active') >= c.max_students`,
        [ORG],
      ),
    ).toBe(2);
  });

  it('報名狀態：待繳費 2、停權 1、退班 ≥1、作廢 1', async () => {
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

  /**
   * #2735 G：原本今天的打卡寫 `now() − N 分`，凌晨套 seed 就是「05:04 到班了」配 16:00 的課。
   * 現在跟著該生今天第一堂往前推，但不晚於寫入當下（早上套的話是「剛剛到」，不寫未來時刻）。
   */
  it('今天的到班時間：不晚於第一堂開始、不晚於寫入當下，且在開始前或寫入前 30 分內', async () => {
    const { rows } = await db!.query<{ name: string; ok: boolean }>(
      `select st.name,
              (dc.checked_in_at <= x.first_start and dc.checked_in_at <= dc.created_at
               and (x.first_start - dc.checked_in_at <= interval '30 minutes'
                    or dc.created_at - dc.checked_in_at <= interval '30 minutes')) as ok
         from daily_checkins dc
         join students st on st.id = dc.student_id
         join lateral (
           select (dc.checkin_date + min(se.start_time)) at time zone 'Asia/Taipei' as first_start
             from enrollments e join sessions se on se.class_id = e.class_id
            where e.student_id = dc.student_id and e.status = 'active'
              and se.session_date = dc.checkin_date and se.status <> 'cancelled'
         ) x on true
        where dc.org_id = $1 and dc.checkin_date = $2::date`,
      [ORG, day],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => !r.ok).map((r) => r.name)).toEqual([]);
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
