import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadDailyAttendance } from '../lib/today-attendance';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **日到班「今天誰請假」在應到人數很多時也對**（#1928）。
 *
 * 原本把今天全部應到學生的 id 塞進 `.in('student_id', …)`：幾百人就 414，而錯誤沒檢查 →
 * 請假的學生顯示成「該到沒到」。改成撈 org 當天有效的假、只留應到名單裡的人。
 *
 * 兩個 org：900 人應到（請假那支的 `.in` 414）、1200 人應到＋1100 人打卡（在籍、打卡超過 max_rows 1000 要翻到底）；
 * 另一個班今天沒課，那班的學生也請了假（不在應到名單，不能列進來）。測完整個 org 刪掉。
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

const pool = DB ? new Pool({ connectionString: DB }) : null;
afterAll(() => pool?.end());

const DATE = '2026-06-01';

interface Seeded {
  orgId: string;
  campus: string;
  course: string;
  todayClass: string;
  otherClass: string;
  eventId: string;
  leaverId: string;
}

run('日到班：應到很多人時的請假、在籍、打卡（#1928）', () => {
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(sql, values))[0]!.id;
  const orgs: string[] = [];
  let adminId = '';

  /**
   * 一個 org：一個班今天有課、`students` 人在籍，前 `checkins` 人今天打了卡，第 `leaver` 人請假；
   * 另一個班今天沒課，那班的學生也請了假（不在應到名單，不能列進來）
   */
  async function seed(students: number, leaver: number, checkins: number): Promise<Seeded> {
    const orgId = await one('insert into organizations (name) values ($1) returning id', [
      `#1928 契約：日到班 ${students} 人`,
    ]);
    orgs.push(orgId);
    const campus = await one(
      "insert into campuses (org_id, name) values ($1, '總校') returning id",
      [orgId],
    );
    const subject = await one(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [orgId],
    );
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3) returning id",
      [orgId, campus, subject],
    );
    const todayClass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '今天有課') returning id",
      [orgId, campus, course],
    );
    const otherClass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '今天沒課') returning id",
      [orgId, campus, course],
    );
    // 「今天有課」由 DB 裡當天的課堂決定（#2227：在籍名單用 embed 篩，不再吃呼叫端給的班 id）
    const eventId = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '今天有課', $2, '16:00', '17:00', $3) returning id`,
      [orgId, DATE, campus],
    );
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, '16:00', '17:00', 'scheduled', 'unassigned', $4)`,
      [orgId, todayClass, DATE, eventId],
    );
    await q(
      `with s as (
         insert into students (org_id, name, grade)
         select $1, '生' || lpad(g::text, 4, '0'), 'J1' from generate_series(1, $2::int) g
         returning id
       )
       insert into enrollments (org_id, class_id, student_id, status, effective_from)
       select $1, $3, s.id, 'active', '2026-01-01' from s`,
      [orgId, students, todayClass],
    );
    await q(
      `insert into daily_checkins (org_id, student_id, checkin_date, checked_in_at)
       select $1, id, $2, now() from students
        where org_id = $1 and name <= '生' || lpad($3::text, 4, '0')`,
      [orgId, DATE, checkins],
    );
    // 刷卡寫的那筆出席：到了沒看它，不看卡（#3227）
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status)
       select $1, $2, id, 'present' from students
        where org_id = $1 and name <= '生' || lpad($3::text, 4, '0')`,
      [orgId, eventId, checkins],
    );
    const outsider = await one(
      "insert into students (org_id, name, grade) values ($1, '沒課的人', 'J1') returning id",
      [orgId],
    );
    await q(
      "insert into enrollments (org_id, class_id, student_id, status, effective_from) values ($1, $2, $3, 'active', '2026-01-01')",
      [orgId, otherClass, outsider],
    );
    const leaverId = await one('select id from students where org_id = $1 and name = $2', [
      orgId,
      `生${String(leaver).padStart(4, '0')}`,
    ]);
    for (const studentId of [leaverId, outsider]) {
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
         values ($1, $2, $3, $3, $4, 'parent')`,
        [orgId, studentId, DATE, adminId],
      );
    }
    return { orgId, campus, course, todayClass, otherClass, eventId, leaverId };
  }

  const load = (s: Seeded) =>
    // 原料走 pg（#1595 P2 ①）：一支 SQL 沒有 URL 長度與 max_rows 的問題，這兩題照樣要對
    loadDailyAttendance(
      pool!,
      s.orgId,
      DATE,
      [
        {
          classId: s.todayClass,
          className: '今天有課',
          startTime: '16:00',
          campusId: null,
          campusName: null,
          status: 'scheduled',
        },
      ],
      { campusIds: null, classIds: null },
    );

  let small: Seeded;
  let big: Seeded;

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    adminId = admin!.user_id;
    small = await seed(900, 850, 0);
    big = await seed(1200, 1150, 1100);
  }, 180_000);

  afterAll(async () => {
    for (const orgId of orgs) {
      for (const t of [
        'attendance_records',
        'daily_checkins',
        'leave_requests',
        'enrollments',
        'students',
        'sessions',
        'events',
        'classes',
        'courses',
        'subjects',
        'campuses',
      ])
        await q(`delete from ${t} where org_id = $1`, [orgId]);
      await q('delete from organizations where id = $1', [orgId]);
    }
  }, 180_000);

  it('900 人應到：請假的是第 850 人那一位（沒課的那位不算；應到名單塞進 .in 會 414）', async () => {
    const res = await load(small);
    expect(res.expected).toHaveLength(900);
    expect(res.onLeave.map((l) => l.studentId)).toEqual([small.leaverId]);
  });

  it('1200 人應到、1100 人打卡：超過 max_rows（1000）也全部讀到，不會靜默截斷', async () => {
    const res = await load(big);
    expect(res.expected).toHaveLength(1200);
    expect(res.arrived).toHaveLength(1100);
    expect(res.onLeave.map((l) => l.studentId)).toEqual([big.leaverId]);
  });

  it('當天切換過的分校：只收刷卡的課——隨堂那堂的在籍、試聽、出席都不算（#3493）', async () => {
    const s = await seed(2, 2, 1);
    const since = (time: string) =>
      q('update campuses set card_periods = $2 where id = $1', [
        s.campus,
        `{("${DATE} ${time}+08",)}`,
      ]);
    // 第二堂 18:00–19:00：沒課的人與生0001 都在籍，沒有人到
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '晚上那堂', $2, '18:00', '19:00', $3) returning id`,
      [s.orgId, DATE, s.campus],
    );
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned', $4)`,
      [s.orgId, s.otherClass, DATE, event],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, effective_from)
       select $1, $2, id, 'active', '2026-01-01' from students where org_id = $1 and name = '生0001'`,
      [s.orgId, s.otherClass],
    );
    // 下午那堂的試聽生
    const guest = await one(
      "insert into students (org_id, name, grade) values ($1, '試聽的人', 'J1') returning id",
      [s.orgId],
    );
    const trial = await one(
      `insert into trial_requests (org_id, student_id, course_id, class_id, status, requested_by)
       values ($1, $2, $3, $4, 'scheduled', $5) returning id`,
      [s.orgId, guest, s.course, s.todayClass, adminId],
    );
    await q(
      `insert into trial_sessions (trial_request_id, session_id)
       select $1, id from sessions where event_id = $2`,
      [trial, s.eventId],
    );
    const names = async () => {
      const res = await load(s);
      const nameOf = new Map(res.expected.map((e) => [e.studentId, e.studentName]));
      return {
        expected: res.expected.map((e) => e.studentName).sort(),
        arrived: res.arrived.map((r) => nameOf.get(r.studentId)),
      };
    };
    try {
      await since('16:59');
      expect(await names()).toEqual({
        expected: ['沒課的人', '生0001', '生0002', '試聽的人'].sort(),
        arrived: ['生0001'],
      });
      // 剛好在切換那刻下課＝照切換前
      await since('17:00');
      expect(await names()).toEqual({ expected: ['沒課的人', '生0001'].sort(), arrived: [] });
    } finally {
      await q('delete from trial_requests where org_id = $1', [s.orgId]);
    }
  });

  // 一人一校一天一筆（12-06）：同一天三張卡 —— 別校最早（不算）、不限分校 09:00、本校 10:00。
  // 只算蓋得到這堂的卡、一人一列、取最早那張（NULL 09:00）。
  // id 刻意讓「最早那張」排最小：SQL 若改依 id 倒序就會挑到 10:00 那張（審核席 C3）；
  // SQL 若漏帶 campus_id，每張都當 NULL 卡，會挑到別校 08:00 那張（C2）
  it('多張卡：時刻只拿蓋得到這堂的、一人一列、取最早；沒有出席紀錄就不算到（#3227）', async () => {
    const [{ id: studentId }] = await q<{ id: string }>(
      "select id from students where org_id = $1 and name = '生0002'",
      [small.orgId],
    );
    const [{ id: own }] = await q<{ id: string }>(
      "select id from campuses where org_id = $1 and name = '總校'",
      [small.orgId],
    );
    const other = await one(
      "insert into campuses (org_id, name) values ($1, '別校') returning id",
      [small.orgId],
    );
    const card = (id: string, campus: string | null, at: string) =>
      q(
        `insert into daily_checkins (id, org_id, student_id, checkin_date, campus_id, checked_in_at)
         values ($1, $2, $3, $4, $5, $6)`,
        [id, small.orgId, studentId, DATE, campus, at],
      );
    const NULL_CARD = '00000000-0000-4000-8000-00000000000a';
    await card('00000000-0000-4000-8000-0000000000ff', own!, `${DATE}T10:00:00+08:00`);
    await card(NULL_CARD, null, `${DATE}T09:00:00+08:00`);
    await card('00000000-0000-4000-8000-000000000001', other, `${DATE}T08:00:00+08:00`);
    const read = () =>
      loadDailyAttendance(
        pool!,
        small.orgId,
        DATE,
        [
          {
            classId: small.todayClass,
            className: '今天有課',
            startTime: '16:00',
            campusId: own!,
            campusName: '總校',
            status: 'scheduled',
          },
        ],
        { campusIds: null, classIds: null },
      );
    const mine = async () => (await read()).arrived.filter((a) => a.studentId === studentId);
    try {
      expect(await mine()).toEqual([]); // 三張卡、沒有紀錄
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'present')`,
        [small.orgId, small.eventId, studentId],
      );
      expect((await mine()).map((a) => a.checkinId)).toEqual([NULL_CARD]);
      await q("update attendance_records set status = 'absent' where student_id = $1", [studentId]);
      expect(await mine()).toEqual([]); // 人改成缺席
    } finally {
      await q('delete from attendance_records where student_id = $1', [studentId]);
      await q('delete from daily_checkins where student_id = $1', [studentId]);
      await q('delete from campuses where id = $1', [other]);
    }
  });

  // #2706：停用的學生不在應到名單（也不算已到）。放最後：改了列、測完還原，不影響上面兩條的人數
  it('還沒有卡：沒發過、作廢沒補的標；有卡的、分校已不用卡的不標；預約改隨堂到期前照標（#3492）', async () => {
    const s = await seed(3, 3, 1); // 生0001 那天刷過卡、記出席
    const card = (name: string, revoked: boolean) =>
      q(
        `insert into checkin_cards (org_id, student_id, code, issued_by, revoked_at)
         select $1, id, 'CK1-' || upper(substr(md5(id::text), 1, 16)), $3, case when $4 then now() end
           from students where org_id = $1 and name = $2`,
        [s.orgId, name, adminId, revoked],
      );
    await card('生0001', false);
    await card('生0002', true);
    const marked = async () =>
      (await load(s)).expected
        .filter((e) => e.needsCard)
        .map((e) => e.studentName)
        .sort();
    const periods = (text: string) =>
      q('update campuses set card_periods = $2 where id = $1', [s.campus, text]);
    expect(await marked()).toEqual(['生0002', '生0003']);
    await periods('{("2000-01-01 00:00+08","2099-01-01 00:00+08"]}');
    expect(await marked()).toEqual(['生0002', '生0003']);
    const people = async () => {
      const { expected, arrived } = await load(s);
      return { expected: expected.map((e) => e.studentName).sort(), arrived };
    };
    const before = await people();
    expect([before.expected.length, before.arrived.length]).toEqual([3, 1]);
    // 17:00 下課、17:30 改回隨堂：發不了卡就不標；那堂該到誰、誰到了照舊
    await periods(`{("2000-01-01 00:00+08","${DATE} 17:30+08"]}`);
    expect(await marked()).toEqual([]);
    expect(await people()).toEqual(before);
  });

  it('停用的學生不進應到名單', async () => {
    const [{ id }] = await q<{ id: string }>(
      "select id from students where org_id = $1 and name = '生0001'",
      [small.orgId],
    );
    await q('update students set is_active = false where id = $1', [id!]);
    try {
      const res = await load(small);
      expect(res.expected).toHaveLength(899);
      expect(res.expected.map((e) => e.studentId)).not.toContain(id);
    } finally {
      await q('update students set is_active = true where id = $1', [id!]);
    }
  });
});
