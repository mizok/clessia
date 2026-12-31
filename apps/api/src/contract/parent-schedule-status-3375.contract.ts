import { createClient } from '@supabase/supabase-js';
import { Hono } from 'hono';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import parentSessionsRoute from '../routes/parent/sessions';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * R37（#3375）家長課表對真 DB：待繳費的課照列、帶帳單；停權日起的課不列、回提示，之前的照列。
 * 替身不解析 select，這裡驗報名帶班名、帳單明細對回報名的 select 真的讀得動。自己建 org，跑完刪掉。
 */
const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
const DB = process.env['DATABASE_URL'];
if (!(URL && KEY && DB) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY／DATABASE_URL',
  );
}
const run = URL && KEY && DB ? describe : describe.skip;

run('家長課表的報名狀態（R37）', () => {
  const pool = new Pool({ connectionString: DB });
  const supabase = createClient(URL!, KEY!, { auth: { persistSession: false } });
  const today = getCurrentTaipeiDateString();
  const past = addDaysToDateString(today, -7);
  const next = addDaysToDateString(today, 7);
  let org = '';
  let student = '';
  let unpaidClass = '';
  let suspendedClass = '';
  let invoice = '';

  const q = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
  const one = async (sql: string, params: unknown[]) =>
    ((await q(`${sql} RETURNING id`, params))[0] as { id: string }).id;

  beforeAll(async () => {
    org = await one('INSERT INTO organizations (name) VALUES ($1)', [`c-3375-${Date.now()}`]);
    const campus = await one(`INSERT INTO campuses (org_id, name) VALUES ($1, '分校')`, [org]);
    const subject = await one(`INSERT INTO subjects (org_id, name) VALUES ($1, '數學')`, [org]);
    const course = await one(
      `INSERT INTO courses (org_id, campus_id, name, subject_id) VALUES ($1, $2, '國一數學', $3)`,
      [org, campus, subject],
    );
    student = await one(`INSERT INTO students (org_id, name, grade) VALUES ($1, '測試生', 'J1')`, [
      org,
    ]);
    const enroll = async (name: string, status: string, changedAt: string | null) => {
      const klass = await one(
        'INSERT INTO classes (org_id, campus_id, course_id, name) VALUES ($1, $2, $3, $4)',
        [org, campus, course, name],
      );
      // 下課寫到最晚：今天「現在」才停權，已經下課的那堂算停權前上完的（#3402）
      for (const date of [past, today, next]) {
        await q(
          `INSERT INTO sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
           VALUES ($1, $2, $3, '17:00', '23:59', 'scheduled', 'unassigned')`,
          [org, klass, date],
        );
      }
      const enrollment = await one(
        `INSERT INTO enrollments (org_id, class_id, student_id, billing_mode, effective_from, status, status_changed_at)
         VALUES ($1, $2, $3, 'monthly', $4, $5, $6)`,
        [org, klass, student, addDaysToDateString(today, -30), status, changedAt],
      );
      return { klass, enrollment };
    };
    const unpaid = await enroll('待繳班', 'pending_payment', null);
    unpaidClass = unpaid.klass;
    suspendedClass = (await enroll('停權班', 'suspended', today)).klass;
    // 停權的起點是資料庫寫的「現在」：深夜 23:59 後跑會晚於下課，今天那堂就算停權前上完（#3711）。固定在中午
    await q(
      `UPDATE enrollment_pauses SET started_at = ($2 || ' 12:00+08')::timestamptz WHERE org_id = $1`,
      [org, today],
    );
    invoice = await one(
      `INSERT INTO invoices (org_id, campus_id, student_id) VALUES ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [org, student],
    );
    await q(
      `INSERT INTO invoice_items (invoice_id, type, enrollment_id, amount) VALUES ($1, 'tuition', $2, 3000)`,
      [invoice, unpaid.enrollment],
    );
  }, 60_000);

  afterAll(async () => {
    if (org) {
      await q(
        'DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE org_id = $1)',
        [org],
      );
      for (const t of [
        'invoices',
        'enrollments',
        'sessions',
        'classes',
        'courses',
        'subjects',
        'students',
        'campuses',
      ]) {
        await q(`DELETE FROM ${t} WHERE org_id = $1`, [org]);
      }
      await q('DELETE FROM organizations WHERE id = $1', [org]);
    }
    await pool.end();
  });

  it('待繳費三堂都列、帶帳單；停權只列停權日之前那堂，並回停權提示', async () => {
    const app = new Hono();
    app.use('*', async (c, nextFn) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('roles', ['parent']);
      set('studentScope', [student]);
      set('childDb', createChildDb(supabase as never, [student], org));
      await nextFn();
    });
    app.route('/', parentSessionsRoute as unknown as Hono);
    const res = await app.request(`/?childId=${student}&dateFrom=${past}&dateTo=${next}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{ classId: string; date: string; pendingPayment: unknown }>;
      notices: unknown[];
    };
    const of = (klass: string) =>
      body.data.filter((s) => s.classId === klass).map((s) => [s.date, s.pendingPayment]);
    expect(of(unpaidClass)).toEqual([past, today, next].map((d) => [d, { invoiceId: invoice }]));
    expect(of(suspendedClass)).toEqual([[past, null]]);
    expect(body.notices).toEqual([
      { type: 'suspended', classId: suspendedClass, className: '停權班', since: today },
    ]);
  });
});
