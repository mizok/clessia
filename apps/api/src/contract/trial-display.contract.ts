import { createClient } from '@supabase/supabase-js';
import { Hono } from 'hono';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { attendanceCountsViaSql, trialCountsViaSql } from '../lib/session-list-sql';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { trialStudentsOfSession } from '../lib/trial-roster';
import parentSessionsRoute from '../routes/parent/sessions';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * ④ 試聽顯示對真 DB（計畫席 12-08）：替身不解析 select／嵌入過濾，這裡驗
 * - 點名名單的試聽生（`trial_requests!inner` 的 org／狀態過濾，c1）
 * - 每堂試聽人數（`trialCountsViaSql`）、試聽生的點名不算出勤（`attendanceCountsViaSql`）
 * - 家長課表的巢狀 select（`trial_requests → trial_sessions → sessions`）、家長繳費反查班名的 select
 *
 * 自己建 org；只借 seed 既有使用者當申請人（c2），跑完刪掉。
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

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

run('④ 試聽顯示對真 DB', () => {
  const pool = new Pool({ connectionString: DB });
  const supabase = createClient(URL!, KEY!, { auth: { persistSession: false } });
  const today = getCurrentTaipeiDateString();
  const day = addDays(today, 2);
  let orgId = '';
  let strangerOrg = '';
  let userId = '';
  let course = '';
  let klass = '';
  let event = '';
  let s1 = '';
  let s2 = '';
  const st: Record<string, string> = {};

  const q = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;
  const one = async (sql: string, params: unknown[]) =>
    ((await q(`${sql} RETURNING id`, params))[0] as { id: string }).id;
  const trial = async (org: string, student: string, status: string, sessionId: string) => {
    const req = await one(
      `INSERT INTO trial_requests (org_id, student_id, course_id, requested_by, status, class_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [org, student, course, userId, status, klass],
    );
    await q('INSERT INTO trial_sessions (trial_request_id, session_id) VALUES ($1, $2)', [
      req,
      sessionId,
    ]);
  };

  beforeAll(async () => {
    orgId = await one(`INSERT INTO organizations (name) VALUES ($1)`, [
      `c-trial-display-${Date.now()}`,
    ]);
    strangerOrg = await one(`INSERT INTO organizations (name) VALUES ($1)`, [
      `c-trial-display-stranger-${Date.now()}`,
    ]);
    [{ user_id: userId }] = (await q(BORROW_SEED_ADMIN)) as Array<{ user_id: string }>;
    const campus = await one(`INSERT INTO campuses (org_id, name) VALUES ($1, '分校')`, [orgId]);
    const subject = await one(`INSERT INTO subjects (org_id, name) VALUES ($1, '數學')`, [orgId]);
    course = await one(
      `INSERT INTO courses (org_id, campus_id, name, subject_id) VALUES ($1, $2, '國一數學', $3)`,
      [orgId, campus, subject],
    );
    klass = await one(
      `INSERT INTO classes (org_id, campus_id, course_id, name) VALUES ($1, $2, $3, '國一數學 A 班')`,
      [orgId, campus, course],
    );
    event = await one(
      `INSERT INTO events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       VALUES ($1, 'session', '課', $2, '17:00', '19:00', $3)`,
      [orgId, day, campus],
    );
    const session = (date: string, eventId: string | null) =>
      one(
        `INSERT INTO sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         VALUES ($1, $2, $3, '17:00', '19:00', 'scheduled', 'unassigned', $4)`,
        [orgId, klass, date, eventId],
      );
    s1 = await session(day, event);
    s2 = await session(addDays(today, 4), null);
    for (const k of ['enrolled', 'trial', 'cancelled', 'stranger']) {
      st[k] = await one(`INSERT INTO students (org_id, name, grade) VALUES ($1, $2, 'J1')`, [
        k === 'stranger' ? strangerOrg : orgId,
        `生-${k}`,
      ]);
    }
    await q(
      `INSERT INTO enrollments (org_id, class_id, student_id, billing_mode, effective_from, status)
       VALUES ($1, $2, $3, 'monthly', $4, 'active')`,
      [orgId, klass, st['enrolled'], addDays(today, -30)],
    );
    await trial(orgId, st['trial']!, 'scheduled', s1);
    await trial(orgId, st['cancelled']!, 'cancelled', s1);
    // 別機構的申請掛到這堂（不該發生，但 org 過濾要擋得住，c1）
    await trial(strangerOrg, st['stranger']!, 'scheduled', s1);
    for (const [k, status] of [
      ['enrolled', 'present'],
      ['trial', 'absent'],
    ] as const) {
      await q(
        `INSERT INTO attendance_records (org_id, event_id, student_id, status) VALUES ($1, $2, $3, $4)`,
        [orgId, event, st[k], status],
      );
    }
  }, 60_000);

  afterAll(async () => {
    const orgs = [orgId, strangerOrg].filter(Boolean);
    if (orgs.length) {
      await q(
        'DELETE FROM trial_sessions WHERE trial_request_id IN (SELECT id FROM trial_requests WHERE org_id = ANY($1))',
        [orgs],
      );
      for (const t of [
        'attendance_records',
        'trial_requests',
        'enrollments',
        'sessions',
        'events',
        'classes',
        'courses',
        'subjects',
        'students',
        'campuses',
      ]) {
        await q(`DELETE FROM ${t} WHERE org_id = ANY($1)`, [orgs]);
      }
      await q('DELETE FROM organizations WHERE id = ANY($1)', [orgs]);
    }
    await pool.end();
  });

  it('點名名單的試聽生：只有本機構、已排定／已完成的', async () => {
    const { data, error } = await trialStudentsOfSession(supabase as never, orgId, s1);
    expect(error).toBeNull();
    expect(data.map((x) => [x.studentId, x.name])).toEqual([[st['trial'], '生-trial']]);
  });

  it('每堂試聽人數：同上條件；沒試聽的堂不回', async () => {
    const counts = await trialCountsViaSql(pool, orgId, [s1, s2]);
    expect([...counts]).toEqual([[s1, 1]]);
  });

  it('出勤統計不算試聽生的紀錄（裁定 1）', async () => {
    const rows = await attendanceCountsViaSql(pool, orgId, [event]);
    expect(rows.map((r) => [r.status, r.count])).toEqual([['present', 1]]);
  });

  it('家長課表：沒報名的試聽生看得到那堂、標 trial；繳費反查班名的 select 讀得動', async () => {
    const childDb = createChildDb(supabase as never, [st['trial']!], orgId);
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('roles', ['parent']);
      set('studentScope', [st['trial']]);
      set('childDb', childDb);
      await next();
    });
    app.route('/', parentSessionsRoute as unknown as Hono);
    const res = await app.request(
      `/?childId=${st['trial']}&dateFrom=${today}&dateTo=${addDays(today, 10)}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<Record<string, unknown>> };
    expect(body.data.map((d) => [d['sessionId'], d['trial'], d['className']])).toEqual([
      [s1, true, '國一數學 A 班'],
    ]);

    const names = await childDb
      .from('trial_requests', 'student_id')
      .select('invoice_id, classes(name)')
      .eq('student_id', st['trial']!);
    expect(names.error).toBeNull();
    expect(names.data).toEqual([{ invoice_id: null, classes: { name: '國一數學 A 班' } }]);
  });
});
