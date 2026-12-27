import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { endEach } from '../lib/class-end';
import { withTx } from '../lib/pg-tx';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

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

const ctx = {
  orgId: '',
  userId: '',
};

/** 台北的今天加 n 天 */
const plus = (n: number) => {
  const d = new Date(Date.now() + 8 * 3600_000 + n * 86400_000);
  return d.toISOString().slice(0, 10);
};

/**
 * 一次結束好幾班、每班結束日不同時，跨班學生的餐（#3463）。早班上到 10 天後、晚班上到 30 天後；
 * 班的 id 誰在前都要一樣。同一天結束的（批次停用）由 `class-end-batch-3454` 守。
 */
run('一起結束、結束日不同的兩班（#3463）', () => {
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', other: '', subject: '' };

  const course = (name: string, campus = fx.campus) =>
    one('insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)', [
      ctx.orgId,
      campus,
      name,
      fx.subject,
    ]);
  const klass = async (courseId: string, name: string, endDate: string | null, id?: string) => {
    const classId = id ?? crypto.randomUUID();
    await q(
      'insert into classes (id, org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, $4, $5, $6)',
      [classId, ctx.orgId, fx.campus, courseId, name, endDate],
    );
    return classId;
  };
  const student = (name: string) =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [ctx.orgId, name]);
  const addSession = (cls: string, date: string, status = 'scheduled') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '18:00', '19:00', $4, 'unassigned')`,
      [ctx.orgId, cls, date, status],
    );
  const enroll = (cls: string, kid: string, until: string | null = null) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, effective_to)
       values ($1, $2, $3, 'active', 'monthly', 3000, $4, $5)`,
      [ctx.orgId, cls, kid, plus(-60), until],
    );
  const meal = (kid: string, date: string) =>
    one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80)`,
      [ctx.orgId, kid, date],
    );
  const ordered = async (id: string) =>
    (await q<{ ordered: boolean }>('select ordered from meal_records where id = $1', [id]))[0]!
      .ordered;
  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3463 契約：結束日不同的兩班')",
      [],
    );
    fx.subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [ctx.orgId]);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    await q('delete from schedules where class_id in (select id from classes where org_id = $1)', [
      ctx.orgId,
    ]);
    await q(
      'delete from trial_sessions where session_id in (select id from sessions where org_id = $1)',
      [ctx.orgId],
    );
    for (const t of [
      'trial_requests',
      'notifications',
      'meal_records',
      'schedule_changes',
      'sessions',
      'enrollment_end_snapshots',
      'class_end_runs',
      'enrollments',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
      'audit_logs',
    ]) {
      await q(`delete from ${t} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  /** 早班、晚班；`first`＝早班的 id 在前 */
  const pair = async (first: boolean) => {
    const c = await course(`跨班 ${crypto.randomUUID()}`);
    const ids = [crypto.randomUUID(), crypto.randomUUID()].sort();
    const [early, late] = first ? ids : [...ids].reverse();
    await klass(c, '早班', null, early);
    await klass(c, '晚班', null, late);
    return { c, early: early!, late: late! };
  };
  const end = ({ early, late }: { early: string; late: string }) =>
    withTx(pool!, (db) =>
      endEach(
        db,
        {
          orgId: ctx.orgId,
          today: plus(0),
          now: '00:00:00',
          userId: ctx.userId,
          batchId: crypto.randomUUID(),
          actorName: null,
        },
        [early, late].sort().map((classId) => ({
          classId,
          endDate: plus(classId === early ? 10 : 30),
          deactivate: false,
          reason: '測試',
        })),
      ),
    );

  it.each([true, false])(
    '兩班都報：早班結束後、只有早班有課的那天，餐取消；晚班還有課的那天留著（早班在前 %s）',
    async (first) => {
      const k = await pair(first);
      const kid = await student('丙');
      await enroll(k.early, kid);
      await enroll(k.late, kid);
      await addSession(k.early, plus(15));
      await addSession(k.late, plus(18));
      const gone = await meal(kid, plus(15));
      const stays = await meal(kid, plus(18));
      await end(k);
      expect([await ordered(gone), await ordered(stays)]).toEqual([false, true]);
    },
  );

  it.each([true, false])(
    '在早班的報名本來就先結束：晚班結束後的餐照樣取消（早班在前 %s）',
    async (first) => {
      const k = await pair(first);
      const kid = await student('丁');
      await enroll(k.early, kid, plus(3));
      await enroll(k.late, kid);
      await addSession(k.late, plus(35));
      const after = await meal(kid, plus(35));
      await end(k);
      expect(await ordered(after)).toBe(false);
    },
  );

  it.each([true, false])(
    '只報早班、去晚班試聽：晚班結束日以前的那堂還會上，餐留著；結束日之後的取消（早班在前 %s）',
    async (first) => {
      const k = await pair(first);
      const kid = await student('戊');
      await enroll(k.early, kid);
      const trial = await one(
        `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
         values ($1, $2, $3, 'scheduled', $4)`,
        [ctx.orgId, kid, k.c, ctx.userId],
      );
      for (const n of [25, 35]) {
        await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
          trial,
          await addSession(k.late, plus(n)),
        ]);
      }
      const stays = await meal(kid, plus(25));
      const gone = await meal(kid, plus(35));
      await end(k);
      expect([await ordered(stays), await ordered(gone)]).toEqual([true, false]);
    },
  );
});
