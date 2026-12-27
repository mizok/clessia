import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { loadLeaveStreaks } from '../lib/leave-streak';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3310 停權當天起不算在籍 —— 每個呼叫端各守一則**（#3450 二讀退補），對真的本機 DB 跑。
 *
 * 規則本身（`isEnrolledOn`、`ENROLLED_ON_SESSION_SQL`）由 `enrolled-on-session-date-953` 等守；
 * 這裡守的是「這一支有把停權日帶進去判」。每則兩半：停權前一天算、停權當天不算。
 *
 * fixture：停權生在 SUSPENDED_ON 停權，班在 EARLIER、BEFORE、SUSPENDED_ON 各一堂。
 * 「他到了」只能記當天，另外用日到班分校今天的一堂：一位今天停權、一位明天才停權。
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

const ctx = { orgId: '', userId: '', role: 'admin' as 'admin' | 'parent', childId: '' };
const client = () =>
  createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never);

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const supabase = client();
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      const authPool = {
        query: pool!.query.bind(pool),
        connect: pool!.connect.bind(pool),
        end: async () => undefined,
      };
      const scope = ctx.role === 'parent' ? [ctx.childId] : null;
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', [ctx.role]);
      set('permissions', ctx.role === 'admin' ? [...PERMISSIONS] : []);
      set('activeRole', ctx.role);
      set('studentScope', scope);
      set('childDb', createChildDb(supabase, scope, ctx.orgId, authPool as never));
      set('campusScope', null);
      set('auth', { pool: authPool });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const today = getCurrentTaipeiDateString();
const EARLIER = addDaysToDateString(today, -11);
const BEFORE = addDaysToDateString(today, -10);
const SUSPENDED_ON = addDaysToDateString(today, -9);

run('#3310 停權當天起不算在籍：各呼叫端', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;

  const sessionOf: Record<string, string> = {};
  const eventOf: Record<string, string> = {};
  const academyExamOf: Record<string, string> = {};
  const schoolExamOf: Record<string, string> = {};
  let classId = '';
  let otherClassId = '';
  let dailyEvent = '';
  let suspendedToday = '';
  let suspendedTomorrow = '';

  const call = async (role: 'admin' | 'parent', path: string, body?: unknown) => {
    ctx.role = role;
    const res = await app.request(
      path,
      body
        ? {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
        : {},
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const read = async (role: 'admin' | 'parent', path: string) => {
    const res = await call(role, path);
    expect(res).toMatchObject({ status: 200 });
    return res.body;
  };
  /** 這位學生被寫成請假的日子 */
  const onLeaveDays = async () =>
    (
      await q<{ d: string }>(
        `select e.event_date::text d from attendance_records r join events e on e.id = r.event_id
          where r.student_id = $1 and r.status = 'on_leave' order by 1`,
        [ctx.childId],
      )
    ).map((r) => r.d);

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one('insert into organizations (name, leave_waiver_days) values ($1, 2)', [
      `c-3310-${Date.now()}`,
    ]);
    const org = ctx.orgId;
    const campus = await one(
      "insert into campuses (org_id, name, attendance_mode) values ($1, 'A 校', 'per_session')",
      [org],
    );
    const daily = await one(
      "insert into campuses (org_id, name, attendance_mode) values ($1, 'B 校', 'daily_checkin')",
      [org],
    );
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [org]);
    const school = await one("insert into schools (org_id, name) values ($1, '測試國中')", [org]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [org, campus, subject],
    );
    const klass = (campusId: string, name: string) =>
      one('insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)', [
        org,
        campusId,
        course,
        name,
      ]);
    const student = (name: string) =>
      one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [org, name]);
    // 停權從 `since` 零點起算；平常由觸發器記辦理的當下，這裡要指定日子（含明天），改寫起點
    const suspend = async (cls: string, studentId: string, since: string) => {
      const id = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, status_changed_at)
         values ($1, $2, $3, 'suspended', 'monthly', 1000, $4, $5)`,
        [org, cls, studentId, addDaysToDateString(today, -60), since],
      );
      await q(
        `update enrollment_pauses set started_at = $2::timestamp at time zone 'Asia/Taipei'
          where enrollment_id = $1`,
        [id, since],
      );
    };
    const session = async (cls: string, campusId: string, date: string) => {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '18:00', '19:00', $3)`,
        [org, date, campusId],
      );
      const id = await one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned', $4)`,
        [org, cls, date, event],
      );
      return { id, event };
    };

    classId = await klass(campus, '停權班');
    otherClassId = await klass(campus, '沒報過的班');
    for (const cls of [classId, otherClassId]) {
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
         values ($1, 1, '18:00', '19:00', $2)`,
        [cls, addDaysToDateString(today, -60)],
      );
    }
    ctx.childId = await student('停權生');
    await suspend(classId, ctx.childId, SUSPENDED_ON);

    for (const date of [EARLIER, BEFORE, SUSPENDED_ON]) {
      const s = await session(classId, campus, date);
      sessionOf[date] = s.id;
      eventOf[date] = s.event;
    }
    for (const date of [BEFORE, SUSPENDED_ON]) {
      academyExamOf[date] = await one(
        `insert into academy_exams (org_id, campus_id, name, subject_id, exam_date)
         values ($1, $2, '小考', $3, $4)`,
        [org, campus, subject, date],
      );
      await q('insert into academy_exam_classes (exam_id, class_id) values ($1, $2)', [
        academyExamOf[date],
        classId,
      ]);
      schoolExamOf[date] = await one(
        `insert into school_exams (org_id, academic_year, semester, exam_type, name, label, exam_date, school_id, subject_id)
         values ($1, 115, 1, 'other', $2, $2, $3, $4, $5)`,
        [org, `段考 ${date}`, date, school, subject],
      );
      await q(
        `insert into school_scores (school_exam_id, student_id, subject_id, score, status)
         values ($1, $2, $3, 80, 'scored')`,
        [schoolExamOf[date], ctx.childId, subject],
      );
      await q(
        `insert into class_logs (org_id, class_id, log_date, homework, published_at)
         values ($1, $2, $3, '習作', now())`,
        [org, classId, date],
      );
    }

    const dailyClass = await klass(daily, '日到班班');
    dailyEvent = (await session(dailyClass, daily, today)).event;
    suspendedToday = await student('今天停權');
    suspendedTomorrow = await student('明天停權');
    await suspend(dailyClass, suspendedToday, today);
    await suspend(dailyClass, suspendedTomorrow, addDaysToDateString(today, 1));

    app = (await import('../index')).default as never;
  }, 60_000);

  afterEach(async () => {
    for (const t of ['attendance_records', 'daily_checkins', 'leave_requests', 'notifications']) {
      await q(`delete from ${t} where org_id = $1`, [ctx.orgId]);
    }
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    await q(
      'delete from school_scores where school_exam_id in (select id from school_exams where org_id = $1)',
      [ctx.orgId],
    );
    await q(
      'delete from academy_exam_classes where exam_id in (select id from academy_exams where org_id = $1)',
      [ctx.orgId],
    );
    await q('delete from schedules where class_id in (select id from classes where org_id = $1)', [
      ctx.orgId,
    ]);
    for (const t of [
      'school_exams',
      'academy_exams',
      'class_logs',
      'sessions',
      'events',
      'enrollments',
      'students',
      'classes',
      'courses',
      'subjects',
      'schools',
      'campuses',
      'audit_logs',
    ]) {
      await q(`delete from ${t} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 60_000);

  // ---- 會寫資料、或決定能不能操作 ----

  it('「他到了」：明天才停權的記得到，今天停權的不在名單、什麼都沒寫', async () => {
    const arrive = (studentId: string) =>
      call('admin', `/api/attendance/roster/${dailyEvent}/check-in`, { studentId });
    expect(await arrive(suspendedToday)).toMatchObject({
      status: 404,
      body: { code: 'NOT_ENROLLED' },
    });
    expect(await arrive(suspendedTomorrow)).toMatchObject({ status: 201 });
    const rows = await q<{ student_id: string }>(
      'select student_id from daily_checkins where org_id = $1',
      [ctx.orgId],
    );
    expect(rows.map((r) => r.student_id)).toEqual([suspendedTomorrow]);
  });

  it('行政請一段假：只把停權日之前的堂寫成請假', async () => {
    const res = await call('admin', '/api/leaves', {
      studentId: ctx.childId,
      startDate: BEFORE,
      endDate: SUSPENDED_ON,
    });
    expect(res).toMatchObject({ status: 201 });
    expect(await onLeaveDays()).toEqual([BEFORE]);
  });

  it('連續請假：停權當天那堂不算進這一段', async () => {
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
       values ($1, $2, $3, $4, $5, 'admin')`,
      [ctx.orgId, ctx.childId, EARLIER, SUSPENDED_ON, ctx.userId],
    );
    const { byStudent } = await loadLeaveStreaks(
      client(),
      ctx.orgId,
      [ctx.childId],
      EARLIER,
      today,
    );
    expect(byStudent.get(ctx.childId)?.map((s) => s.days.map((d) => d.date))).toEqual([
      [EARLIER, BEFORE],
    ]);
  });

  it('成績登錄名單：停權前一天考的有他，停權當天考的沒有', async () => {
    const ids = async (date: string) =>
      (await read('admin', `/api/academy-exams/${academyExamOf[date]}/scores`))['data'].map(
        (r: { studentId: string }) => r.studentId,
      );
    expect(await ids(BEFORE)).toEqual([ctx.childId]);
    expect(await ids(SUSPENDED_ON)).toEqual([]);
  });

  it('勾堂請假：停權前一天那堂可以勾，停權當天那堂擋下', async () => {
    const book = (date: string) =>
      call('admin', '/api/leaves', {
        studentId: ctx.childId,
        startDate: date,
        endDate: date,
        sessionIds: [sessionOf[date]],
      });
    const denied = await book(SUSPENDED_ON);
    expect(denied.status).toBe(400);
    expect(JSON.stringify(denied.body)).toContain('學生那天不在這個班');
    expect(await book(BEFORE)).toMatchObject({ status: 201 });
    expect(await onLeaveDays()).toEqual([BEFORE]);
  });

  it('家長請假：停權當天沒有課可以請，前一天可以', async () => {
    const ask = (date: string) =>
      call('parent', '/api/me/leaves', {
        studentId: ctx.childId,
        startDate: date,
        endDate: date,
      });
    expect(await ask(SUSPENDED_ON)).toMatchObject({ status: 400, body: { code: 'NO_SESSIONS' } });
    expect(await ask(BEFORE)).toMatchObject({ status: 201 });
    expect(await onLeaveDays()).toEqual([BEFORE]);
  });

  it('家長選課：停權中的班仍算報過，不能再報一次', async () => {
    const { data } = await read('parent', `/api/me/catalog?childId=${ctx.childId}`);
    const enrolled = Object.fromEntries(
      (data as Array<{ classId: string; enrolled: boolean }>).map((r) => [r.classId, r.enrolled]),
    );
    expect(enrolled).toEqual({ [classId]: true, [otherClassId]: false });
  });

  // ---- 只影響顯示 ----

  it('學生單日：停權前一天有課，停權當天沒有', async () => {
    const ids = async (date: string) =>
      (await read('admin', `/api/attendance/student-day?studentId=${ctx.childId}&date=${date}`))[
        'data'
      ].sessions.map((s: { sessionId: string }) => s.sessionId);
    expect(await ids(BEFORE)).toEqual([sessionOf[BEFORE]]);
    expect(await ids(SUSPENDED_ON)).toEqual([]);
  });

  it('家長通知頁的課務異動：只列停權日之前的堂', async () => {
    const id = await one(
      `insert into notifications (org_id, user_id, role, kind, dedupe_key, payload)
       values ($1, $2, 'parent', 'schedule_change', $3, $4)`,
      [
        ctx.orgId,
        ctx.userId,
        `c-3310-${ctx.orgId}`,
        JSON.stringify({ sessionIds: [sessionOf[BEFORE], sessionOf[SUSPENDED_ON]] }),
      ],
    );
    const { data } = await read('parent', `/api/notifications/${id}/schedule-change`);
    expect(data.map((r: { sessionId: string }) => r.sessionId)).toEqual([sessionOf[BEFORE]]);
  });

  it('家長聯絡簿：只看得到停權日之前的，近 7 天發布的篇數也是', async () => {
    const { data, meta } = await read('parent', `/api/me/class-logs?childId=${ctx.childId}`);
    expect(data.map((r: { logDate: string }) => r.logDate)).toEqual([BEFORE]);
    expect(meta).toMatchObject({ total: 1, recentCount: 1 });
  });

  it('家長課表：只列停權日之前的堂', async () => {
    const { data } = await read(
      'parent',
      `/api/me/sessions?childId=${ctx.childId}&dateFrom=${BEFORE}&dateTo=${SUSPENDED_ON}`,
    );
    expect(data.map((r: { date: string }) => r.date)).toEqual([BEFORE]);
  });

  it('學校考試的各班比較：停權前一天考的算這班，停權當天考的不算', async () => {
    const classes = async (date: string) =>
      (await read('admin', `/api/school-exams/${schoolExamOf[date]}`))['data'].summary.byClass.map(
        (r: { classId: string }) => r.classId,
      );
    expect(await classes(BEFORE)).toEqual([classId]);
    expect(await classes(SUSPENDED_ON)).toEqual([]);
  });

  it('班級考試統計：停權前一天考的應考一人，停權當天考的零人', async () => {
    const stats = async (date: string) =>
      (await read('admin', `/api/scores/class/${classId}/exam/${academyExamOf[date]}`))['data'];
    expect((await stats(BEFORE)).summary.expectedCount).toBe(1);
    expect((await stats(SUSPENDED_ON)).summary.expectedCount).toBe(0);
  });
});
