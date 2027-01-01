import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { makeupCandidates, replaceAttendeesInTx } from '../lib/makeup-session';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';

/**
 * 便當記在哪一校，就只由那一校決定（#3764）：補課名單拿掉人這一處。其他入口的在各自的契約
 * （停課 `session-meals-3479`、收班 `class-end-*`、退班停權 `withdraw-3300`、移除報名、作廢帳單）。
 * 整段在一筆交易裡，驗完 ROLLBACK，不留資料。
 */
const DB = process.env['DATABASE_URL'];
const run = DB ? describe : describe.skip;
const pool = DB ? new Pool({ connectionString: DB, max: 1 }) : null;
afterAll(() => pool?.end());

run('補課名單拿掉人，不動別校的便當（#3764）', () => {
  it('便當訂在這校的取消、訂在別校的留著；勾選畫面只提示這校那份', async () => {
    const db = await pool!.connect();
    const one = async (table: string, row: Record<string, unknown>) => {
      const keys = Object.keys(row);
      const { rows } = await db.query<{ id: string }>(
        `insert into ${table} (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
        Object.values(row),
      );
      return rows[0]!.id;
    };
    const date = addDaysToDateString(getCurrentTaipeiDateString(), 7);
    await db.query('begin');
    try {
      const org = await one('organizations', { name: '#3764 契約：補課名單與別校便當' });
      const [a, b] = [
        await one('campuses', { org_id: org, name: 'A 校' }),
        await one('campuses', { org_id: org, name: 'B 校' }),
      ];
      const subject = await one('subjects', { org_id: org, name: '英文' });
      const course = await one('courses', {
        org_id: org,
        campus_id: a,
        name: '國三英文',
        subject_id: subject,
      });
      const klass = await one('classes', {
        org_id: org,
        campus_id: a,
        course_id: course,
        name: '英文',
      });
      const kid = async (name: string, campus: string | null) => {
        const student = await one('students', { org_id: org, name, grade: 'J2' });
        await one('enrollments', {
          org_id: org,
          class_id: klass,
          student_id: student,
          status: 'active',
          billing_mode: 'monthly',
          agreed_amount: 3000,
          effective_from: addDaysToDateString(date, -60),
        });
        if (campus)
          await one('meal_records', {
            org_id: org,
            student_id: student,
            meal_date: date,
            ordered: true,
            campus_id: campus,
            unit_price: 80,
          });
        return student;
      };
      const [stays, home, away] = [
        await kid('小強', null),
        await kid('小明', a),
        await kid('小文', b),
      ];
      const sessionId = await one('sessions', {
        org_id: org,
        class_id: klass,
        session_date: date,
        start_time: '18:00',
        end_time: '20:00',
        status: 'scheduled',
        assignment_status: 'unassigned',
        attendee_ids: [stays, home, away],
      });

      const [candidates] = await makeupCandidates(db, {
        orgId: org,
        items: [
          { cancelledSessionId: sessionId, date, startTime: '18:00', endTime: '20:00', sessionId },
        ],
      });
      expect(Object.fromEntries(candidates!.map((x) => [x.name, x.meal]))).toEqual({
        小強: null,
        小明: 'cancel',
        小文: null,
      });

      const { removed, cancelledMeals } = await replaceAttendeesInTx(db, {
        orgId: org,
        sessionId,
        attendeeIds: [stays],
        userId: org,
        actorName: null,
      });
      expect([...removed].sort()).toEqual([home, away].sort());
      expect([...cancelledMeals]).toEqual([[home, [date]]]);
      const { rows } = await db.query(
        'select student_id, ordered from public.meal_records where org_id = $1',
        [org],
      );
      expect(Object.fromEntries(rows.map((r) => [r.student_id, r.ordered]))).toEqual({
        [home]: false,
        [away]: true,
      });
    } finally {
      await db.query('rollback');
      db.release();
    }
  });
});
