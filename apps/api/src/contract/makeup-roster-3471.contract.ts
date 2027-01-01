import { Pool, type PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { ensureAttendanceSessionEvents } from '../lib/attendance-session-events';
import { undecidedSessions } from '../lib/cancelled-unmade';
import { createChildDb } from '../lib/child-db';
import { previewClassEnd } from '../lib/class-end';
import { syncLeaveAttendanceForEnrollment } from '../lib/enrollment-leave-sync';
import { loadLeaveStreaks } from '../lib/leave-streak';
import { hasOtherClassSql } from '../lib/meal-other-class-sql';
import { notifyContactBookPublished } from '../lib/notify-contact-book';
import { notifyLeavesOnSessions } from '../lib/notify-leave';
import { notifyRosterChange, notifyScheduleChange } from '../lib/notify-schedule';
import { payableSessions, periodSessions } from '../lib/period-sessions';
import { PERMISSIONS } from '../lib/permissions';
import { backfillMovedSessions } from '../lib/session-move-attendance';
import { ENROLLED_ON_SESSION_SQL, studentPausedSql } from '../lib/session-roster';
import { invoiceSessions } from '../lib/session-waivers';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { fillUncancelledAttendance } from '../lib/uncancel-attendance';
import { withdrawalSessions } from '../lib/withdraw-enrollment';
import { canWaive, planSettlement } from '../lib/withdraw-settlement';
import { cardPeriodsOf } from '../test-utils/card-periods';
import { BORROW_SEED_ADMIN, SEED_ADMIN_USER, SEED_STAFF_USER } from '../test-utils/seed-borrow';
import { rollCallAbsent } from '../test-utils/roll-call';

// 只為了讓「通知發不出去」能發生；平常走真的那支
vi.mock('../lib/notify-schedule', async (original) => {
  const real = await original<typeof import('../lib/notify-schedule')>();
  return { ...real, notifyRosterChange: vi.fn(real.notifyRosterChange) };
});

/**
 * **#3471 補課名單（`sessions.attendee_ids`）—— 每個呼叫端各守一則**，對真的本機 DB 跑。
 *
 * 規則本身由 `lib/session-roster.spec.ts` 守；這裡守「這一支真的有把名單撈出來判」——
 * 漏撈那一欄不會報錯，只會把補課當成全班都來。
 *
 * 小華、小明同班。REGULAR 停課，補在 MAKEUP（那天只有補課）；BOTH 那天有平常課、又有一堂補課。
 * 兩堂補課都只勾小華。日到班分校今天另有一班，平常課、補課各一堂，補課也只勾小華。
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
const REGULAR = addDaysToDateString(today, -12);
const MAKEUP = addDaysToDateString(today, -10);
const BOTH = addDaysToDateString(today, -9);

run('#3471 補課名單：各呼叫端', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;

  interface Slot {
    readonly id: string;
    readonly event: string;
  }
  const slot = {} as Record<
    'cancelled' | 'makeup' | 'plain' | 'extra' | 'todayPlain' | 'todayMakeup',
    Slot
  >;
  let classId = '';
  let campusId = '';
  let hua = '';
  let ming = '';
  const enrollmentOf: Record<string, string> = {};
  const parentOf: Record<string, string> = {};

  const call = async (role: 'admin' | 'parent', path: string, body?: unknown, method = 'POST') => {
    ctx.role = role;
    const res = await app.request(
      path,
      body
        ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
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
  /** 這兩位各看得到什麼：`[小華, 小明]` */
  const both = async <T>(ask: (studentId: string) => Promise<T>): Promise<[T, T]> => {
    const out: T[] = [];
    for (const studentId of [hua, ming]) {
      ctx.childId = studentId;
      out.push(await ask(studentId));
    }
    return out as [T, T];
  };
  const recordsOf = async (studentId: string, status: string) =>
    (
      await q<{ event_id: string }>(
        'select event_id from attendance_records where student_id = $1 and status = $2',
        [studentId, status],
      )
    )
      .map((r) => r.event_id)
      .sort();
  const events = (...slots: Slot[]) => slots.map((s) => s.event).sort();
  const names = (rows: Array<{ user_id: string }>) =>
    [hua, ming].filter((id) => rows.some((r) => r.user_id === parentOf[id]));

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    const users = (
      await q<{ id: string }>(
        `select distinct user_id as id from user_roles
          where ${SEED_ADMIN_USER} and user_id <> $1 order by user_id limit 2`,
        [ctx.userId],
      )
    ).map((u) => u.id);
    ctx.orgId = await one('insert into organizations (name, leave_waiver_days) values ($1, 2)', [
      `c-3471-${Date.now()}`,
    ]);
    const org = ctx.orgId;
    const campusOf = (name: string, mode: 'per_session' | 'daily_checkin') =>
      one('insert into campuses (org_id, name, card_periods) values ($1, $2, $3)', [
        org,
        name,
        cardPeriodsOf(mode),
      ]);
    const campus = await campusOf('A 校', 'per_session');
    campusId = campus;
    const daily = await campusOf('B 校', 'daily_checkin');
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [org]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [org, campus, subject],
    );
    const klass = (campusId: string, name: string) =>
      one(
        `insert into classes (org_id, campus_id, course_id, name, uses_contact_book)
         values ($1, $2, $3, $4, true)`,
        [org, campusId, course, name],
      );
    classId = await klass(campus, '補課班');
    const dailyClass = await klass(daily, '日到班班');
    for (const [i, name] of ['小華', '小明'].entries()) {
      const id = await one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
        org,
        name,
      ]);
      const parent = await one(
        "insert into parents (org_id, name, user_id, status) values ($1, $2, $3, 'active')",
        [org, `${name}的家長`, users[i]],
      );
      await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
        parent,
        id,
      ]);
      parentOf[id] = users[i]!;
      if (i === 0) hua = id;
      else ming = id;
      for (const cls of [classId, dailyClass]) {
        enrollmentOf[`${id}|${cls}`] = await one(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
           values ($1, $2, $3, 'active', 'monthly', 1000, $4)`,
          [org, cls, id, addDaysToDateString(today, -60)],
        );
      }
    }
    const session = async (
      cls: string,
      campusId: string,
      date: string,
      [start, end]: [string, string],
      over: { status?: string; attendees?: string[]; makeupFor?: string } = {},
    ): Promise<Slot> => {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, $3, $4, $5)`,
        [org, date, start, end, campusId],
      );
      const id = await one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status,
           assignment_status, event_id, attendee_ids, makeup_for_session_id)
         values ($1, $2, $3, $4, $5, $6, 'unassigned', $7, $8, $9)`,
        [
          org,
          cls,
          date,
          start,
          end,
          over.status ?? 'scheduled',
          event,
          over.attendees ?? null,
          over.makeupFor ?? null,
        ],
      );
      return { id, event };
    };
    const day: [string, string] = ['14:00', '15:00'];
    const night: [string, string] = ['18:00', '19:00'];
    // 今天那兩堂排到最晚：還沒下課，刷卡才會寫出席
    slot.cancelled = await session(classId, campus, REGULAR, night, { status: 'cancelled' });
    slot.makeup = await session(classId, campus, MAKEUP, night, {
      attendees: [hua],
      makeupFor: slot.cancelled.id,
    });
    slot.plain = await session(classId, campus, BOTH, day);
    slot.extra = await session(classId, campus, BOTH, night, { attendees: [hua] });
    slot.todayPlain = await session(dailyClass, daily, today, ['23:57', '23:58']);
    slot.todayMakeup = await session(dailyClass, daily, today, ['23:58', '23:59'], {
      attendees: [hua],
    });
    for (const date of [MAKEUP, BOTH]) {
      await q(
        `insert into class_logs (org_id, class_id, log_date, homework, published_at)
         values ($1, $2, $3, '習作', now())`,
        [org, classId, date],
      );
    }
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
      'delete from parent_student_relations where student_id in (select id from students where org_id = $1)',
      [ctx.orgId],
    );
    await q('update sessions set makeup_for_session_id = null where org_id = $1', [ctx.orgId]);
    for (const t of [
      'class_logs',
      'session_waivers',
      'sessions',
      'events',
      'enrollments',
      'parents',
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
  }, 60_000);

  /** 停課那堂改成收班取消、班已重開 */
  const byClassEnd = async (check: () => Promise<void>) => {
    const ending = await one(
      `insert into class_end_runs (org_id, class_id, end_date, created_by, reopened_at)
       values ($1, $2, $3, $4, now())`,
      [ctx.orgId, classId, REGULAR, ctx.userId],
    );
    await q('update sessions set class_end_run_id = $2 where id = $1', [slot.cancelled.id, ending]);
    try {
      await check();
    } finally {
      await q('update sessions set class_end_run_id = null where id = $1', [slot.cancelled.id]);
      await q('delete from class_end_runs where id = $1', [ending]);
    }
  };
  /** 小明在這班停權（一直沒恢復） */
  const paused = async (check: () => Promise<void>) => {
    const e = enrollmentOf[`${ming}|${classId}`]!;
    await q("update enrollments set status = 'suspended' where id = $1", [e]);
    await q('update enrollment_pauses set started_at = $2 where enrollment_id = $1', [
      e,
      `${addDaysToDateString(REGULAR, -1)}T00:00:00+08:00`,
    ]);
    try {
      await check();
    } finally {
      await q("update enrollments set status = 'active' where id = $1", [e]);
      await q('delete from enrollment_pauses where enrollment_id = $1', [e]);
    }
  };

  // ---- 點名、出勤 ----

  it('停權中的小明：平常課照列、標停權；沒排他的補課不列，SQL 也不當成停著', async () => {
    const roster = async (s: Slot) =>
      JSON.stringify(await read('admin', `/api/attendance/roster/${s.event}`)).includes(ming);
    const stopped = async (s: Slot) =>
      (
        await q<{ paused: boolean }>(
          `select ${studentPausedSql('$2::uuid')} as paused from sessions s where s.id = $1`,
          [s.id, ming],
        )
      )[0]!.paused;
    await paused(async () => {
      expect([await roster(slot.plain), await roster(slot.extra)]).toEqual([true, false]);
      expect([await stopped(slot.plain), await stopped(slot.extra)]).toEqual([true, false]);
    });
  });

  it('點名名單：補課只有小華，平常課兩位都在', async () => {
    const roster = async (s: Slot) => {
      const text = JSON.stringify(await read('admin', `/api/attendance/roster/${s.event}`));
      return [hua, ming].filter((id) => text.includes(id));
    };
    expect(await roster(slot.makeup)).toEqual([hua]);
    expect(await roster(slot.extra)).toEqual([hua]);
    expect(await roster(slot.plain)).toEqual([hua, ming]);
  });

  it('單筆點名：名單外的人寫不進補課', async () => {
    const mark = (studentId: string, s: Slot) =>
      call('admin', '/api/attendance', { eventId: s.event, studentId, status: 'present' });
    expect((await mark(ming, slot.todayMakeup)).status).toBeGreaterThanOrEqual(400);
    expect(await recordsOf(ming, 'present')).toEqual([]);
    expect((await mark(hua, slot.todayMakeup)).status).toBe(201);
    expect((await mark(ming, slot.todayPlain)).status).toBe(201);
  });

  it('整批點名：帶了名單外的人就擋下，一筆都不寫', async () => {
    const batch = (ids: string[], s: Slot) =>
      call(
        'admin',
        '/api/attendance/batch',
        { eventId: s.event, updates: ids.map((studentId) => ({ studentId, status: 'present' })) },
        'PATCH',
      );
    expect((await batch([hua, ming], slot.todayMakeup)).status).toBe(400);
    expect(await recordsOf(hua, 'present')).toEqual([]);
    expect((await batch([hua, ming], slot.todayPlain)).status).toBe(200);
  });

  it('課堂人數：補課 1 位、平常課 2 位（課表與點名列表）', async () => {
    const list = (await read('admin', `/api/sessions?from=${MAKEUP}&to=${BOTH}&pageSize=100`))[
      'data'
    ] as Array<{ id: string; attendanceEnrolledCount: number }>;
    const count = Object.fromEntries(list.map((s) => [s.id, s.attendanceEnrolledCount]));
    expect(count).toMatchObject({ [slot.makeup.id]: 1, [slot.plain.id]: 2, [slot.extra.id]: 1 });

    const cards = (
      await read('admin', `/api/attendance/sessions?dateFrom=${MAKEUP}&dateTo=${BOTH}&pageSize=100`)
    )['data'] as Array<{ sessionId: string; enrolledCount: number }>;
    const enrolled = Object.fromEntries(cards.map((s) => [s.sessionId, s.enrolledCount]));
    expect(enrolled).toMatchObject({ [slot.makeup.id]: 1, [slot.plain.id]: 2 });
  });

  it('刷卡：小明只寫平常課的出席，小華兩堂都寫；確認畫面列的也一樣', async () => {
    const shown = await both(async (studentId) => {
      const res = await call('admin', '/api/daily-checkins', { studentId, checkinDate: today });
      expect(res.status).toBeLessThan(300);
      return JSON.stringify(res.body);
    });
    expect(await recordsOf(hua, 'present')).toEqual(events(slot.todayPlain, slot.todayMakeup));
    expect(await recordsOf(ming, 'present')).toEqual(events(slot.todayPlain));
    expect(shown.map((body) => body.includes(slot.todayMakeup.id))).toEqual([true, false]);
  });

  it('「他到了」：補課名單外的人記不了', async () => {
    const arrive = (studentId: string) =>
      call('admin', `/api/attendance/roster/${slot.todayMakeup.event}/check-in`, { studentId });
    expect(await arrive(ming)).toMatchObject({ status: 404, body: { code: 'NOT_ENROLLED' } });
    expect((await arrive(hua)).status).toBe(201);
  });

  // ---- 請假 ----

  it('行政請假：小明的假不寫到補課', async () => {
    await both(async (studentId) => {
      const res = await call('admin', '/api/leaves', {
        studentId,
        startDate: MAKEUP,
        endDate: BOTH,
      });
      expect(res.status).toBe(201);
      return res;
    });
    expect(await recordsOf(hua, 'on_leave')).toEqual(events(slot.makeup, slot.plain, slot.extra));
    expect(await recordsOf(ming, 'on_leave')).toEqual(events(slot.plain));
    // 假單列表寫的「蓋到哪幾堂」同一份
    const covered = await both(async (studentId) =>
      JSON.stringify(await read('admin', `/api/leaves?studentId=${studentId}`)),
    );
    expect(covered.map((body) => body.includes(slot.makeup.id))).toEqual([true, false]);
  });

  it('勾堂請假：不能替小明勾補課那堂', async () => {
    const [ok, denied] = await both((studentId) =>
      call('admin', '/api/leaves', {
        studentId,
        startDate: MAKEUP,
        endDate: MAKEUP,
        sessionIds: [slot.makeup.id],
      }),
    );
    expect(ok.status).toBe(201);
    expect(denied.status).toBe(400);
  });

  it('家長請假：那天只有補課，小明沒有課可以請', async () => {
    const [ok, denied] = await both((studentId) =>
      call('parent', '/api/me/leaves', { studentId, startDate: MAKEUP, endDate: MAKEUP }),
    );
    expect(ok.status).toBe(201);
    expect(denied).toMatchObject({ status: 400, body: { code: 'NO_SESSIONS' } });
    expect(await recordsOf(hua, 'on_leave')).toEqual(events(slot.makeup));
  });

  it('連續請假：小明的那一段不含補課', async () => {
    for (const id of [hua, ming]) {
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
         values ($1, $2, $3, $4, $5, 'admin')`,
        [ctx.orgId, id, MAKEUP, BOTH, ctx.userId],
      );
    }
    const { sessionsByStudent } = await loadLeaveStreaks(
      client(),
      ctx.orgId,
      [hua, ming],
      REGULAR,
      BOTH,
    );
    const ids = (id: string) => (sessionsByStudent.get(id) ?? []).map((s) => s.sessionId).sort();
    expect(ids(hua)).toEqual([slot.makeup.id, slot.plain.id, slot.extra.id].sort());
    expect(ids(ming)).toEqual([slot.plain.id]);

    // 「已扣 N 堂，可補回」：上課前就請的補課沒扣，不算；上課後才請的照算
    const deducted = async () => {
      const detail = await read('admin', `/api/leave-streaks/students/${hua}`);
      return detail['data'][0].enrollments
        .filter((e: { classId: string }) => e.classId === classId)
        .map((e: Record<string, unknown>) => [e['leaveDeductsSession'], e['sessionCount']]);
    };
    await q('update classes set leave_deducts_session = true where id = $1', [classId]);
    try {
      expect(await deducted()).toEqual([[true, 3]]);
      await q('update leave_requests set created_at = $2 where org_id = $1', [
        ctx.orgId,
        `${REGULAR}T00:00:00+08:00`,
      ]);
      expect(await deducted()).toEqual([[true, 1]]);
      await q("update sessions set status = 'cancelled' where id = $1", [slot.plain.id]);
      expect(await deducted()).toEqual([[false, 0]]);
    } finally {
      await q("update sessions set status = 'scheduled' where id = $1", [slot.plain.id]);
      await q('update classes set leave_deducts_session = false where id = $1', [classId]);
    }
  });

  it('報名轉在籍回補請假：不替小明寫補課那堂', async () => {
    for (const id of [hua, ming]) {
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
         values ($1, $2, $3, $4, $5, 'admin')`,
        [ctx.orgId, id, MAKEUP, BOTH, ctx.userId],
      );
      await syncLeaveAttendanceForEnrollment({
        supabase: client(),
        orgId: ctx.orgId,
        studentId: id,
        classId,
        effectiveFrom: MAKEUP,
        effectiveTo: null,
        recordedBy: ctx.userId,
      });
    }
    expect(await recordsOf(hua, 'on_leave')).toEqual(events(slot.makeup, slot.plain, slot.extra));
    expect(await recordsOf(ming, 'on_leave')).toEqual(events(slot.plain));
  });

  // ---- 家長、學生看到的 ----

  it('家長課表與出缺席：小明只有平常課那堂', async () => {
    const seen = (path: string) =>
      both(async () => {
        const text = JSON.stringify(
          await read('parent', `${path}?childId=${ctx.childId}&dateFrom=${MAKEUP}&dateTo=${BOTH}`),
        );
        return Object.values(slot)
          .map((s) => s.id)
          .filter((id) => text.includes(id))
          .sort();
      });
    const expected = [[slot.makeup.id, slot.plain.id, slot.extra.id].sort(), [slot.plain.id]];
    expect(await seen('/api/me/sessions')).toEqual(expected);
    expect(await seen('/api/me/attendance/days')).toEqual(expected);
  });

  it('學生單日、學生檔案到班格：小明沒有補課那堂', async () => {
    const single = await both(async (studentId) =>
      JSON.stringify(
        await read('admin', `/api/attendance/student-day?studentId=${studentId}&date=${MAKEUP}`),
      ),
    );
    expect(single.map((t) => t.includes(slot.makeup.id))).toEqual([true, false]);
    const days = await both(async (studentId) =>
      JSON.stringify(
        await read('admin', `/api/students/${studentId}/attendance-days?from=${MAKEUP}&to=${BOTH}`),
      ),
    );
    expect(days.map((t) => t.includes(MAKEUP))).toEqual([true, false]);
    expect(days.map((t) => t.includes(BOTH))).toEqual([true, true]);
  });

  it('家長教務日誌：只有補課的那天小明看不到，同一天有平常課的看得到', async () => {
    const dates = await both(async () => {
      const { data, meta } = await read('parent', `/api/me/class-logs?childId=${ctx.childId}`);
      return [data.map((r: { logDate: string }) => r.logDate).sort(), meta.recentCount];
    });
    expect(dates).toEqual([
      [[MAKEUP, BOTH], 2],
      [[BOTH], 1],
    ]);
  });

  it('家長通知頁的課務異動：小明點開看不到補課那堂', async () => {
    const id = await one(
      `insert into notifications (org_id, user_id, role, kind, dedupe_key, payload)
       values ($1, $2, 'parent', 'schedule_change', $3, $4)`,
      [
        ctx.orgId,
        ctx.userId,
        `c-3471-${ctx.orgId}`,
        JSON.stringify({ sessionIds: [slot.makeup.id, slot.plain.id] }),
      ],
    );
    const seen = await both(async () =>
      (await read('parent', `/api/notifications/${id}/schedule-change`))['data'].map(
        (r: { sessionId: string }) => r.sessionId,
      ),
    );
    expect(seen).toEqual([[slot.makeup.id, slot.plain.id], [slot.plain.id]]);
  });

  // ---- 通知；只看「那天」的 ----

  it('課務通知：補課只通知小華家；同一批有平常課的兩家都通知', async () => {
    const send = async (...slots: Slot[]) => {
      await notifyScheduleChange(client(), {
        orgId: ctx.orgId,
        actorUserId: ctx.userId,
        rows: slots.map((s) => ({ session_id: s.id, change_type: 'makeup' as const })),
      });
      const rows = await q<{ user_id: string }>(
        "delete from notifications where org_id = $1 and role = 'parent' returning user_id",
        [ctx.orgId],
      );
      return names(rows);
    };
    expect(await send(slot.extra)).toEqual([hua]);
    expect(await send(slot.extra, slot.plain)).toEqual([hua, ming]);
  });

  it('聯絡簿發布通知：只有補課的那天不通知小明家', async () => {
    const send = async (date: string) => {
      await notifyContactBookPublished(client(), {
        orgId: ctx.orgId,
        actorUserId: ctx.userId,
        classId,
        className: '補課班',
        date,
        homework: '習作',
      });
      return names(
        await q<{ user_id: string }>(
          'delete from notifications where org_id = $1 returning user_id',
          [ctx.orgId],
        ),
      );
    };
    expect(await send(MAKEUP)).toEqual([hua]);
    expect(await send(BOTH)).toEqual([hua, ming]);
  });

  it('課堂換時段的請假通知：小明的假沒蓋到補課', async () => {
    await q('update sessions set session_date = $2 where id = $1', [
      slot.todayMakeup.id,
      addDaysToDateString(today, 3),
    ]);
    try {
      for (const id of [hua, ming]) {
        await q(
          `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
           values ($1, $2, $3, $3, $4, 'admin')`,
          [ctx.orgId, id, addDaysToDateString(today, 3), ctx.userId],
        );
      }
      // 這堂沒有老師就不發，借一位：看的是「通知誰請假」
      const teacher = (
        await q<{ user_id: string }>(
          `select user_id from user_roles where role = 'teacher' and ${SEED_STAFF_USER} and user_id <> $1 limit 1`,
          [ctx.userId],
        )
      )[0]!.user_id;
      const staff = await one(
        `insert into staff (org_id, user_id, display_name) values ($1, $2, '老師')`,
        [ctx.orgId, teacher],
      );
      await q("update sessions set teacher_id = $2, assignment_status = 'assigned' where id = $1", [
        slot.todayMakeup.id,
        staff,
      ]);
      await notifyLeavesOnSessions(client(), {
        orgId: ctx.orgId,
        actorUserId: ctx.userId,
        sessionIds: [slot.todayMakeup.id],
      });
      const rows = await q<{ payload: { title: string } }>(
        "select payload from notifications where org_id = $1 and kind = 'leave_for_my_class'",
        [ctx.orgId],
      );
      expect(rows.map((r) => r.payload.title.slice(0, 2))).toEqual(['小華']);
    } finally {
      await q(
        "update sessions set session_date = $2, teacher_id = null, assignment_status = 'unassigned' where id = $1",
        [slot.todayMakeup.id, today],
      );
      await q('delete from staff where org_id = $1', [ctx.orgId]);
    }
  });

  it('訂餐候選與聯絡簿缺漏：只有補課的那天沒有小明，同一天有平常課的有', async () => {
    const who = async (path: string) => {
      const text = JSON.stringify((await read('admin', path))['data']);
      return [hua, ming].filter((id) => text.includes(id));
    };
    expect(await who(`/api/meals?date=${MAKEUP}`)).toEqual([hua]);
    expect(await who(`/api/meals?date=${BOTH}`)).toEqual([hua, ming]);
    expect(await who(`/api/contact-book/missing?date=${MAKEUP}`)).toEqual([hua]);
    expect(await who(`/api/contact-book/missing?date=${BOTH}`)).toEqual([hua, ming]);
    const summary = await read(
      'admin',
      `/api/contact-book/missing/summary?dateFrom=${MAKEUP}&dateTo=${BOTH}`,
    );
    expect(summary['data']).toEqual([
      { date: MAKEUP, missingCount: 1 },
      { date: BOTH, missingCount: 2 },
    ]);
  });

  it('訂餐候選：同一天原本那堂停了、補課沒排小明，不列小明；整天都停課的一位都不列（#3479）', async () => {
    const who = async (date: string) => {
      const text = JSON.stringify((await read('admin', `/api/meals?date=${date}`))['data']);
      return [hua, ming].filter((id) => text.includes(id));
    };
    // 那天唯一的補課也停了：那天沒有課
    await q("update sessions set status = 'cancelled' where id = $1", [slot.makeup.id]);
    try {
      expect(await who(MAKEUP)).toEqual([]);
    } finally {
      await q("update sessions set status = 'scheduled' where id = $1", [slot.makeup.id]);
    }
    const stopped = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '10:00', '11:00', 'cancelled', 'unassigned')`,
      [ctx.orgId, classId, MAKEUP],
    );
    try {
      expect(await who(MAKEUP)).toEqual([hua]);
      expect(await who(REGULAR)).toEqual([]);
    } finally {
      await q('delete from sessions where id = $1', [stopped]);
    }
  });

  // ---- 刷卡之後才有的課 ----

  it('復課、調課、剛建事件的補出席：補課都只補小華', async () => {
    for (const studentId of [hua, ming]) {
      await call('admin', '/api/daily-checkins', { studentId, checkinDate: today });
    }
    /** 清掉出席再補一次，回誰補到了補課那堂 */
    const refill = async (fill: () => Promise<unknown>) => {
      await q('delete from attendance_records where org_id = $1', [ctx.orgId]);
      await fill();
      const rows = await q<{ student_id: string }>(
        `select r.student_id from attendance_records r join sessions s on s.event_id = r.event_id
          where s.id = $1 and r.status = 'present'`,
        [slot.todayMakeup.id],
      );
      return rows.map((r) => r.student_id);
    };
    const { id } = slot.todayMakeup;
    const dailyClass = (
      await q<{ class_id: string }>('select class_id from sessions where id = $1', [id])
    )[0]!.class_id;
    expect(
      await refill(() =>
        fillUncancelledAttendance(client(), ctx.orgId, [
          { id, class_id: dailyClass, session_date: today },
        ]),
      ),
    ).toEqual([hua]);
    expect(
      await refill(() => backfillMovedSessions(client(), ctx.orgId, [{ id, newDate: today }])),
    ).toEqual([hua]);
    await q('update sessions set event_id = null where id = $1', [id]);
    expect(
      await refill(() =>
        ensureAttendanceSessionEvents({
          supabase: client(),
          orgId: ctx.orgId,
          campusScope: null,
          courseIdList: [],
          classIdList: [dailyClass],
          statusList: ['scheduled', 'completed'],
          dateFromValue: today,
          dateToValue: today,
        }),
      ),
    ).toEqual([hua]);
    const event = (
      await q<{ event_id: string }>('select event_id from sessions where id = $1', [id])
    )[0]!;
    slot.todayMakeup = { id, event: event.event_id };
  });

  it('指定既有的課為補課：這次多勾到的人當天刷過卡，補上出席', async () => {
    await call('admin', '/api/daily-checkins', { studentId: ming, checkinDate: today });
    // 刷卡時間固定在早上：用「現在」的話，23:55 之後跑就晚於那堂課的下課，不算到（#3711）
    await q(
      `update daily_checkins set checked_in_at = ($3 || ' 08:00+08')::timestamptz
        where org_id = $1 and student_id = $2`,
      [ctx.orgId, ming, today],
    );
    const dailyClass = (
      await q<{ class_id: string }>('select class_id from sessions where id = $1', [
        slot.todayMakeup.id,
      ])
    )[0]!.class_id;
    const add = (date: string, status: string, attendees: string[] | null) =>
      one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status,
                               assignment_status, attendee_ids)
         values ($1, $2, $3, '23:50', '23:55', $4, 'unassigned', $5)`,
        [ctx.orgId, dailyClass, date, status, attendees],
      );
    const target = await add(addDaysToDateString(today, -22), 'cancelled', null);
    // 之前指定過又解除：名單還留著小華
    const id = await add(today, 'scheduled', [hua]);
    await q(
      "insert into schedule_changes (org_id, session_id, change_type) values ($1, $2, 'creation')",
      [ctx.orgId, id],
    );
    const came = async () =>
      (
        await q<{ student_id: string }>(
          `select r.student_id from attendance_records r join sessions s on s.event_id = r.event_id
            where s.id = $1 and r.status = 'present'`,
          [id],
        )
      ).map((r) => r.student_id);
    try {
      expect(await came()).toEqual([]);
      const res = await call(
        'admin',
        `/api/sessions/${id}/makeup`,
        { makeupForSessionId: target, attendeeIds: [hua, ming] },
        'PATCH',
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await came()).toContain(ming);
    } finally {
      await q(
        'delete from attendance_records where event_id = (select event_id from sessions where id = $1)',
        [id],
      );
      await q('delete from sessions where id = $1', [id]);
      await q('delete from sessions where id = $1', [target]);
    }
  });

  // ---- SQL 版 ----

  it('SQL 版名單（到班率、堂數、調課重算、訂餐都用它）與 JS 同一份；空的名單沒人', async () => {
    const roster = async (sessionId: string) =>
      (
        await q<{ student_id: string }>(
          `select e.student_id from enrollments e join sessions s on s.class_id = e.class_id
            where s.id = $1 and ${ENROLLED_ON_SESSION_SQL}`,
          [sessionId],
        )
      )
        .map((r) => r.student_id)
        .sort();
    expect(await roster(slot.makeup.id)).toEqual([hua]);
    expect(await roster(slot.plain.id)).toEqual([hua, ming].sort());
    await q("update sessions set attendee_ids = '{}' where id = $1", [slot.makeup.id]);
    try {
      expect(await roster(slot.makeup.id)).toEqual([]);
    } finally {
      await q('update sessions set attendee_ids = $2 where id = $1', [slot.makeup.id, [hua]]);
    }
  });

  it('退班視窗的「今天還有課」：小明只有平常課', async () => {
    const dailyClass = (
      await q<{ class_id: string }>('select class_id from sessions where id = $1', [
        slot.todayPlain.id,
      ])
    )[0]!.class_id;
    const eventsOf = async (id: string) =>
      (await withdrawalSessions(pool!, ctx.orgId, enrollmentOf[`${id}|${dailyClass}`]!, today))
        .map((s) => s.eventId)
        .sort();
    expect(await eventsOf(hua)).toEqual(events(slot.todayPlain, slot.todayMakeup));
    expect(await eventsOf(ming)).toEqual(events(slot.todayPlain));
  });

  it('學費：收班取消的那堂重開後補課，只勾小華 → 小華收、小明不收；一般停課小明照收', async () => {
    const period = { start: REGULAR, end: BOTH };
    const charged = async () => {
      const rows = (await periodSessions(pool!, { orgId: ctx.orgId, classIds: [classId], period }))
        .get(classId)!
        .filter((s) => s.sessionId === slot.cancelled.id);
      return [hua, ming].map(
        (studentId) =>
          payableSessions(
            rows,
            {
              studentId,
              effectiveFrom: addDaysToDateString(today, -60),
              effectiveTo: null,
              lastDayUntil: null,
              createdAt: `${addDaysToDateString(today, -60)}T00:00:00Z`,
              classEndDate: null,
              classEnd: null,
              others: [],
            },
            period,
          )[0]!.payable,
      );
    };
    expect(await charged()).toEqual([true, true]);
    // 認收班那次取消，不看日期：班的結束日早於那堂、但不是收班取消的，照收
    await q('update classes set end_date = $2 where id = $1', [
      classId,
      addDaysToDateString(REGULAR, -1),
    ]);
    try {
      expect(await charged()).toEqual([true, true]);
    } finally {
      await q('update classes set end_date = null where id = $1', [classId]);
    }
    await byClassEnd(async () => expect(await charged()).toEqual([true, false]));
  });

  it('退費勾堂：補課沒排小明，他那堂是停課沒補；小華看到補課那天', async () => {
    const lineOf = async (studentId: string) => {
      const invoiceId = await one(
        `insert into invoices (org_id, student_id, issued_at, due_date, created_by, campus_id)
         values ($1, $2, $3, $3, $4, $5)`,
        [ctx.orgId, studentId, today, ctx.userId, campusId],
      );
      const enrollmentId = enrollmentOf[`${studentId}|${classId}`]!;
      await q(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month)
         values ($1, $2, 'tuition', 1000, date_trunc('month', $3::date))`,
        [invoiceId, enrollmentId, REGULAR],
      );
      try {
        const list = await invoiceSessions(pool!, {
          orgId: ctx.orgId,
          invoiceId,
          enrollmentId,
          now: new Date(),
        });
        if (typeof list === 'string') throw new Error(list);
        const line = list.find((s) => s.id === slot.cancelled.id)!;
        return { date: line.date, cancelled: line.state === 'cancelled' };
      } finally {
        await q('delete from invoices where id = $1', [invoiceId]);
      }
    };
    expect(await lineOf(hua)).toEqual({ date: MAKEUP, cancelled: false });
    expect(await lineOf(ming)).toEqual({ date: REGULAR, cancelled: true });
  });

  it('停課名單逐人看：只有沒排到補課的小明要問；沒有名單＝全班補到、都不問', async () => {
    const asked = async () =>
      (await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [classId] }))
        .filter((u) => u.sessionId === slot.cancelled.id)
        .map((u) => u.studentId);
    const list = (ids: string[] | null) =>
      q('update sessions set attendee_ids = $2 where id = $1', [slot.makeup.id, ids]);
    try {
      expect(await asked()).toEqual([ming]);
      await list([]);
      expect((await asked()).sort()).toEqual([hua, ming].sort());
      await list(null);
      expect(await asked()).toEqual([]);
    } finally {
      await list([hua]);
    }
  });

  it('那天還有沒有別的課（要不要取消餐）：沒排他的補課不算，待繳費的也一樣', async () => {
    const has = async (studentId: string, date: string) =>
      (
        await q<{ has: boolean }>(
          `select ${hasOtherClassSql({
            leaving: 'false',
            leavingStillComes: 'false',
            leavingCampuses: 'select $4::uuid',
          })} as has
             from (select $1::uuid as org_id, $2::uuid as student_id, $3::date as meal_date,
                          $4::uuid as campus_id) m`,
          [ctx.orgId, studentId, date, campusId],
        )
      )[0]!.has;
    const both = async () => [
      await has(hua, MAKEUP),
      await has(ming, MAKEUP),
      await has(ming, BOTH),
    ];
    expect(await both()).toEqual([true, false, true]);
    const e = enrollmentOf[`${ming}|${classId}`]!;
    await q("update enrollments set status = 'pending_payment' where id = $1", [e]);
    try {
      expect(await both()).toEqual([true, false, true]);
    } finally {
      await q("update enrollments set status = 'active' where id = $1", [e]);
      await q('delete from enrollment_pauses where enrollment_id = $1', [e]);
    }
  });

  /** 同分校另開一班，小華小明都報名；整段在一筆交易裡，驗完 ROLLBACK，不留資料 */
  const inOtherClass = async (
    from: string,
    check: (c: {
      db: PoolClient;
      id: string;
      enrollment: Record<string, string>;
      insert: (table: string, row: Record<string, unknown>) => Promise<string>;
      session: (date: string, over?: Record<string, unknown>) => Promise<string>;
    }) => Promise<void>,
  ) => {
    const db = await pool!.connect();
    const insert = async (table: string, row: Record<string, unknown>) => {
      const keys = Object.keys(row);
      const { rows } = await db.query(
        `insert into ${table} (${keys.join(', ')})
         values (${keys.map((_, n) => `$${n + 1}`).join(', ')}) returning id`,
        Object.values(row),
      );
      return (rows[0] as { id: string }).id;
    };
    try {
      await db.query('BEGIN');
      const { rows } = await db.query('select course_id from classes where id = $1', [classId]);
      const id = await insert('classes', {
        org_id: ctx.orgId,
        campus_id: campusId,
        course_id: (rows[0] as { course_id: string }).course_id,
        name: '另一班',
      });
      const enrollment: Record<string, string> = {};
      for (const student of [hua, ming]) {
        enrollment[student] = await insert('enrollments', {
          org_id: ctx.orgId,
          class_id: id,
          student_id: student,
          status: 'active',
          billing_mode: 'monthly',
          agreed_amount: 3000,
          effective_from: from,
          created_at: `${from}T00:00:00+08:00`,
        });
      }
      const session = (date: string, over: Record<string, unknown> = {}) =>
        insert('sessions', {
          org_id: ctx.orgId,
          class_id: id,
          session_date: date,
          start_time: '18:00',
          end_time: '19:00',
          status: 'scheduled',
          assignment_status: 'unassigned',
          ...over,
        });
      await check({ db, id, enrollment, insert, session });
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  };

  it('退班結算：開帳後被收班取消、重開後補課沒排小明，那堂還是原本要付的（3／4）', async () => {
    const month = addDaysToDateString(today, -45).slice(0, 7);
    const at = (d: string) => `${month}-${d}`;
    await inOtherClass(at('01'), async (c) => {
      for (const d of ['06', '13', '20']) await c.session(at(d));
      const ending = await c.insert('class_end_runs', {
        org_id: ctx.orgId,
        class_id: c.id,
        end_date: at('21'),
        created_at: at('21'),
        reopened_at: at('22'),
      });
      const cancelled = await c.session(at('27'), {
        status: 'cancelled',
        class_end_run_id: ending,
        created_at: at('21'),
      });
      await c.session(at('28'), { makeup_for_session_id: cancelled, attendee_ids: [hua] });
      const usedOf = async (student: string, lastDay: string) => {
        const invoice = await c.insert('invoices', {
          org_id: ctx.orgId,
          student_id: student,
          issued_at: at('02'),
          due_date: at('02'),
          created_by: ctx.userId,
          campus_id: campusId,
          created_at: at('02'),
        });
        await c.insert('invoice_items', {
          invoice_id: invoice,
          enrollment_id: c.enrollment[student],
          type: 'tuition',
          amount: 3000,
          period_month: at('01'),
        });
        const res = await planSettlement(c.db, {
          orgId: ctx.orgId,
          enrollmentId: c.enrollment[student]!,
          today,
          now: '12:00',
          lastDay,
        });
        if (!res.ok) throw new Error(res.reason);
        const line = res.plan.invoices[0]!;
        return [line.usage.used, line.usage.total, canWaive(line)];
      };
      // 算成 3／3 的話，就不會問財務要不要少收
      expect(await usedOf(ming, at('20'))).toEqual([3, 4, true]);
      expect(await usedOf(hua, at('28'))).toEqual([4, 4, false]);
    });
  });

  it('退班當場開單：停課補課沒排小明，他上 2 堂、小華 3 堂；整段只有別人的補課就不列', async () => {
    const month = addDaysToDateString(today, -45).slice(0, 7);
    const at = (d: string) => `${month}-${d}`;
    await inOtherClass(at('01'), async (c) => {
      const unbilled = async (student: string, lastDay: string) => {
        const res = await planSettlement(c.db, {
          orgId: ctx.orgId,
          enrollmentId: c.enrollment[student]!,
          today,
          now: '12:00',
          lastDay,
        });
        if (!res.ok) throw new Error(res.reason);
        return res.plan.unbilled.map((u) => [u.usage.used, u.usage.total, u.billedSessions]);
      };
      const cancelled = await c.session(at('06'), { status: 'cancelled' });
      await c.session(at('08'), { makeup_for_session_id: cancelled, attendee_ids: [hua] });
      expect(await unbilled(ming, at('09'))).toEqual([]);
      expect(await unbilled(hua, at('09'))).toHaveLength(1);
      // 按天折算的班照天數，擋不到「上了 0 堂」，只靠「那段有沒有他的課」
      const basis = (to: string) =>
        c.db.query('update organizations set proration_basis = $2::proration_basis where id = $1', [
          ctx.orgId,
          to,
        ]);
      await basis('days');
      expect(await unbilled(ming, at('09'))).toEqual([]);
      expect(await unbilled(hua, at('09'))).toHaveLength(1);
      await basis('sessions');
      await c.session(at('13'));
      await c.session(at('20'));
      // 課已經排到月底，後面沒有課；沒標的話系統數不到堂數，回 null
      await c.db.query('update classes set sessions_through = $2 where id = $1', [
        c.id,
        addDaysToDateString(at('28'), 5),
      ]);
      expect(await unbilled(hua, at('20'))).toEqual([[3, 3, 3]]);
      expect(await unbilled(ming, at('20'))).toEqual([[2, 3, 2]]);
    });
  });

  it('今天停用：今天只剩別人的補課，小明今天的餐要列給行政，小華的不列', async () => {
    await inOtherClass(addDaysToDateString(today, -30), async (c) => {
      await c.session(today, { start_time: '00:01', end_time: '00:02', attendee_ids: [hua] });
      for (const student of [hua, ming]) {
        await c.insert('meal_records', {
          org_id: ctx.orgId,
          student_id: student,
          meal_date: today,
          unit_price: 80,
          campus_id: campusId,
        });
      }
      const preview = await previewClassEnd(c.db, {
        orgId: ctx.orgId,
        classId: c.id,
        endDate: today,
        today,
        now: '12:00:00',
        deactivate: true,
      });
      if (typeof preview === 'string') throw new Error(preview);
      expect(preview.todayMeals.map((m) => m.name)).toEqual(['小明']);
    });
  });

  it('刷卡沒勾的堂：沒排小明的補課不算他沒勾', async () => {
    const unticked = await both(async (studentId) => {
      const res = await call('admin', '/api/daily-checkins', {
        studentId,
        checkinDate: today,
        sessionIds: [slot.todayPlain.id],
      });
      expect(res.status).toBeLessThan(300);
      const [card] = await q<{ ids: string[] | null }>(
        'select unticked_session_ids as ids from daily_checkins where student_id = $1',
        [studentId],
      );
      return card!.ids ?? [];
    });
    expect(unticked).toEqual([[slot.todayMakeup.id], []]);
  });

  it('學生單日的「下一堂」：小明跳過沒排他的補課', async () => {
    const next = await both(
      async (studentId) =>
        (
          await read(
            'admin',
            `/api/attendance/student-day?studentId=${studentId}&date=${addDaysToDateString(MAKEUP, -1)}`,
          )
        )['data'].nextSession?.date,
    );
    expect(next).toEqual([MAKEUP, BOTH]);
  });

  it('撤假照到班卡補出席：之後移出名單的小明，補課那堂不補', async () => {
    await both(async (studentId) => {
      const card = await call('admin', '/api/daily-checkins', { studentId, checkinDate: today });
      expect(card.status).toBeLessThan(300);
      const leave = await call('admin', '/api/leaves', {
        studentId,
        startDate: today,
        endDate: today,
      });
      expect(leave.status).toBe(201);
      // 請假當時還在名單上，寫過這堂的請假
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status)
         values ($1, $2, $3, 'on_leave')
         on conflict (event_id, student_id) do update set status = 'on_leave', replaced_status = null`,
        [ctx.orgId, slot.todayMakeup.event, studentId],
      );
      const [row] = await q<{ id: string }>('select id from leave_requests where student_id = $1', [
        studentId,
      ]);
      const gone = await call('admin', `/api/leaves/${row!.id}`, {}, 'DELETE');
      expect(gone.status).toBeLessThan(300);
    });
    expect(await recordsOf(hua, 'present')).toEqual(events(slot.todayPlain, slot.todayMakeup));
    expect(await recordsOf(ming, 'present')).toEqual(events(slot.todayPlain));
  });

  // 以下兩則放最後：留下的紀錄跟著學生、課堂一起清
  it('提醒老師寫聯絡簿：只有補課的那天，小華寫了就是都寫了', async () => {
    const remind = () => call('admin', '/api/contact-book/remind', { classId, date: MAKEUP });
    expect((await remind()).body['code']).not.toBe('NOTHING_MISSING');
    await q(
      `insert into contact_book_entries (org_id, student_id, entry_date, content) values ($1, $2, $3, '習作')`,
      [ctx.orgId, hua, MAKEUP],
    );
    expect(await remind()).toMatchObject({ status: 409, body: { code: 'NOTHING_MISSING' } });
  });

  it('家長通知頁：補課改期，原本那天也不露給沒排到的小明', async () => {
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, original_session_date, new_session_date)
       values ($1, $2, 'reschedule', $3, $4)`,
      [ctx.orgId, slot.makeup.id, addDaysToDateString(MAKEUP, -1), MAKEUP],
    );
    const id = await one(
      `insert into notifications (org_id, user_id, role, kind, dedupe_key, payload)
       values ($1, $2, 'parent', 'schedule_change', $3, $4)`,
      [
        ctx.orgId,
        ctx.userId,
        `c-3471-moved-${ctx.orgId}`,
        JSON.stringify({ sessionIds: [slot.makeup.id, slot.plain.id] }),
      ],
    );
    const seen = await both(async () =>
      (await read('parent', `/api/notifications/${id}/schedule-change`))['data'].map(
        (r: { sessionId: string }) => r.sessionId,
      ),
    );
    expect(seen).toEqual([[slot.makeup.id, slot.plain.id], [slot.plain.id]]);
  });

  it('加補課一次寫完：課、連結、名單、兩筆異動；只通知名單上的一次；不成立什麼都不寫', async () => {
    const stopped = addDaysToDateString(today, -20);
    const date = addDaysToDateString(today, 3);
    const cancelledIn = (cls: string) =>
      one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '10:00', '11:00', 'cancelled', 'unassigned')`,
        [ctx.orgId, cls, stopped],
      );
    const target = await cancelledIn(classId);
    const [dailyClass] = await q<{ class_id: string }>(
      'select class_id from sessions where id = $1',
      [slot.todayPlain.id],
    );
    const elsewhere = await cancelledIn(dailyClass!.class_id);
    const post = (over: Record<string, unknown> = {}) =>
      call('admin', '/api/sessions', {
        classId,
        sessionDate: date,
        startTime: '10:00',
        endTime: '11:00',
        makeupForSessionId: target,
        attendeeIds: [hua],
        ...over,
      });
    const codeOf = async (over: Record<string, unknown>) => {
      const res = await post(over);
      return [res.status, res.body['code']];
    };
    const written = async () =>
      (
        await q<{ id: string }>(
          'select id from sessions where class_id = $1 and session_date = $2',
          [classId, date],
        )
      ).length;

    expect(await codeOf({ attendeeIds: undefined })).toEqual([400, 'ATTENDEES_REQUIRED']);
    // 停課那堂是別班的：分校是用這班驗的，不能靠它繞過去
    expect(await codeOf({ makeupForSessionId: elsewhere })).toEqual([409, 'DIFFERENT_CLASS']);
    expect((await post({ makeupForSessionId: undefined })).status).toBe(400);
    // 老師那個時段在別班有課
    const teacherId = await one(
      `insert into staff (org_id, user_id, display_name) values ($1, $2, '老師')`,
      [ctx.orgId, ctx.userId],
    );
    const busy = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, teacher_id)
       values ($1, $2, $3, '10:30', '11:30', 'scheduled', 'assigned', $4)`,
      [ctx.orgId, dailyClass!.class_id, date, teacherId],
    );
    expect(await codeOf({ teacherId })).toEqual([409, 'TEACHER_CONFLICT']);
    await q('delete from sessions where id = $1', [busy]);
    await q('delete from staff where id = $1', [teacherId]);
    expect(await written()).toBe(0);

    const res = await post();
    expect(res).toMatchObject({
      status: 201,
      body: { data: { attendanceEnrolledCount: 1, makeupFor: { id: target } } },
    });
    const id = res.body['data'].id as string;
    const changes = await q<{ t: string }>(
      'select change_type::text as t from schedule_changes where session_id = $1 order by 1',
      [id],
    );
    expect(changes.map((x) => x.t)).toEqual(['creation', 'makeup']);
    await vi.waitFor(async () => {
      const sent = await q<{ user_id: string; key: string }>(
        `select user_id, dedupe_key as key from notifications where org_id = $1 and role = 'parent'`,
        [ctx.orgId],
      );
      expect(names(sent)).toEqual([hua]);
      expect(sent).toHaveLength(1);
    });
    expect(await codeOf({ startTime: '12:00', endTime: '13:00' })).toEqual([
      409,
      'MAKEUP_TARGET_ALREADY_COVERED',
    ]);
    expect(await written()).toBe(1);
  });

  it('指定既有的課為補課：平常課清單是空的、存檔 409；加開的可以；解除後名單留著、平常課也解除得掉', async () => {
    const add = async (date: string, over: { status?: string; creation?: boolean } = {}) => {
      const id = await one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '08:00', '09:00', $4, 'unassigned')`,
        [ctx.orgId, classId, date, over.status ?? 'scheduled'],
      );
      if (over.creation) {
        await q(
          "insert into schedule_changes (org_id, session_id, change_type) values ($1, $2, 'creation')",
          [ctx.orgId, id],
        );
      }
      return id;
    };
    const target = await add(addDaysToDateString(today, -19), { status: 'cancelled' });
    const extra = await add(addDaysToDateString(today, 8), { creation: true });
    const regular = await add(addDaysToDateString(today, 9));
    const patch = (id: string, body: unknown) =>
      call('admin', `/api/sessions/${id}/makeup`, body, 'PATCH');
    const targets = async (id: string) =>
      (await read('admin', `/api/sessions/${id}/makeup-candidates`))['data'].map(
        (r: { id: string }) => r.id,
      );
    const row = async (id: string) =>
      (
        await q<{ m: string | null; a: string[] | null }>(
          'select makeup_for_session_id as m, attendee_ids as a from sessions where id = $1',
          [id],
        )
      )[0];

    expect(await targets(regular)).toEqual([]);
    expect(await targets(extra)).toContain(target);
    const people = await read(
      'admin',
      `/api/sessions/${target}/makeup-attendees?sessionId=${extra}`,
    );
    expect(people['suspended']).toEqual([]);
    const hers = people['data'].find((p: { studentId: string }) => p.studentId === hua);
    expect(hers).toEqual({
      studentId: hua,
      name: expect.any(String),
      checked: true,
      attended: false,
      onLeave: false,
      notes: [],
      sessionsLeft: null,
      meal: null,
      refundTwice: false,
      unmarked: false,
      decision: null,
      parentReachable: true,
    });
    expect(
      await call('admin', `/api/sessions/${target}/makeup-attendees`, undefined, 'GET'),
    ).toMatchObject({ status: 400, body: { code: 'SLOT_REQUIRED' } });

    const body = { makeupForSessionId: target, attendeeIds: [hua] };
    expect(await patch(regular, body)).toMatchObject({
      status: 409,
      body: { code: 'NOT_SINGLY_ADDED' },
    });
    expect(await patch(extra, { makeupForSessionId: target })).toMatchObject({
      status: 400,
      body: { code: 'ATTENDEES_REQUIRED' },
    });
    expect(await row(extra)).toEqual({ m: null, a: null });
    const [mine] = await q<{ id: string }>(
      'select id from enrollments where class_id = $1 and student_id = $2',
      [classId, hua],
    );
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, keep_reason, decided_at)
       values ($1, $2, $3, 'class_cancel', 0, '不補不退', now())`,
      [ctx.orgId, mine!.id, target],
    );
    expect((await patch(extra, body)).status).toBe(200);
    // 之前記的「不退」拿掉了，要查得到是哪一次
    await vi.waitFor(async () =>
      expect(
        await q(
          `select resource_id as e, details->>'makeupSessionId' as m from audit_logs
            where org_id = $1 and action = 'cancelled_unmade_keep_undo'`,
          [ctx.orgId],
        ),
      ).toEqual([{ e: mine!.id, m: extra }]),
    );
    expect(await row(extra)).toEqual({ m: target, a: [hua] });

    expect((await patch(extra, { makeupForSessionId: null })).status).toBe(200);
    expect(await row(extra)).toEqual({ m: null, a: [hua] });
    await q('update sessions set makeup_for_session_id = $2 where id = $1', [regular, target]);
    expect((await patch(regular, { makeupForSessionId: null })).status).toBe(200);
    expect((await row(regular))!.m).toBeNull();
  });

  it('復課一堂已停的補課，原本那堂已有別的補課：兩支批次復課都列為衝突，同一批兩堂只復一堂', async () => {
    const add = (date: string, status: string, makeupFor: string | null = null) =>
      one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status,
                               makeup_for_session_id, attendee_ids)
         values ($1, $2, $3, '06:00', '06:30', $4, 'unassigned', $5, $6)`,
        [ctx.orgId, classId, date, status, makeupFor, makeupFor ? [hua] : null],
      );
    const day = (n: number) => addDaysToDateString(today, n);
    const target = await add(day(-17), 'cancelled');
    const [first, second] = [
      await add(day(10), 'cancelled', target),
      await add(day(11), 'cancelled', target),
    ];
    const statusOf = async (id: string) =>
      (await q<{ s: string }>('select status::text as s from sessions where id = $1', [id]))[0]!.s;
    const uncancel = (sessionIds: string[]) =>
      call('admin', '/api/sessions/batch-uncancel', { sessionIds, dryRun: false }, 'PATCH');
    expect(await uncancel([first, second])).toMatchObject({
      status: 200,
      body: {
        updated: 1,
        conflicts: [{ sessionId: second, reason: 'makeup_target_already_covered' }],
      },
    });
    expect([await statusOf(first), await statusOf(second)]).toEqual(['scheduled', 'cancelled']);
    expect(await uncancel([second])).toMatchObject({
      status: 200,
      body: {
        updated: 0,
        conflicts: [{ reason: 'makeup_target_already_covered', conflictingSessionId: first }],
      },
    });
  });

  it('假單事後改到蓋住已經上過的補課 → 409、假單不變；改日期、改時段、改勾選三條路都擋，另外新增一張可以', async () => {
    const past = addDaysToDateString(today, -9);
    const before = addDaysToDateString(today, -10);
    const add = (date: string, start: string, attendees: string[] | null) =>
      one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, attendee_ids)
         values ($1, $2, $3, $4::time, $4::time + interval '30 minutes', 'scheduled', 'unassigned', $5)`,
        [ctx.orgId, classId, date, start, attendees],
      );
    const makeup = await add(past, '20:00', [hua]);
    const other = await add(before, '20:00', null);
    const made: string[] = [];
    const create = async (body: Record<string, unknown>) => {
      const res = await call('admin', '/api/leaves', { studentId: hua, ...body });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const [row] = await q<{ id: string }>(
        'select id from leave_requests where org_id = $1 and student_id = $2 order by created_at desc limit 1',
        [ctx.orgId, hua],
      );
      made.push(row!.id);
      return row!.id;
    };
    const drop = () => q('delete from leave_requests where id = any($1::uuid[])', [made]);
    const patch = (id: string, body: unknown) => call('admin', `/api/leaves/${id}`, body, 'PATCH');
    const rejected = { status: 409, body: { code: 'MAKEUP_ALREADY_STARTED' } };
    try {
      const range = await create({ startDate: before, endDate: before });
      expect(await patch(range, { endDate: past })).toMatchObject(rejected);
      expect(
        await q('select end_date::text as d from leave_requests where id = $1', [range]),
      ).toEqual([{ d: before }]);
      // 只改事由照舊
      expect((await patch(range, { reason: '改事由' })).status).toBe(200);
      // 另外新增一張可以
      await create({ startDate: past, endDate: past });
      await drop();

      const hours = await create({
        startDate: past,
        endDate: past,
        startTime: '09:00',
        endTime: '10:00',
      });
      expect(await patch(hours, { endTime: '21:00' })).toMatchObject(rejected);
      await drop();

      const bound = await create({ startDate: before, endDate: before, sessionIds: [other] });
      expect(await patch(bound, { sessionIds: [other, makeup] })).toMatchObject(rejected);
      await drop();

      // 不擋的：原本就蓋到那堂、那堂停掉了、還沒開始上
      const covered = await create({ startDate: past, endDate: past });
      expect((await patch(covered, { endDate: addDaysToDateString(today, -8) })).status).toBe(200);
      await drop();
      const early = addDaysToDateString(today, -15);
      const off = addDaysToDateString(today, -14);
      await add(early, '20:00', null);
      await q("update sessions set status = 'cancelled' where id = $1", [
        await add(off, '20:00', [hua]),
      ]);
      const stopped = await create({ startDate: early, endDate: early });
      expect((await patch(stopped, { endDate: off })).status).toBe(200);
      await drop();
      const soon = addDaysToDateString(today, 20);
      const next = addDaysToDateString(today, 21);
      await add(soon, '20:00', [hua]);
      await add(next, '20:00', [hua]);
      const ahead = await create({ startDate: soon, endDate: soon });
      expect((await patch(ahead, { endDate: next })).status).toBe(200);
    } finally {
      await drop();
    }
  });

  describe('指定既有的課為補課：沒勾到的人收「不用來」', () => {
    let hour = 12;
    /** 停課一堂＋單獨加開一堂（換個時段，不跟別則撞） */
    const setup = async (n: number) => {
      hour += 1;
      const add = (date: string, status: string) =>
        one(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
           values ($1, $2, $3, $4, $5, $6, 'unassigned')`,
          [ctx.orgId, classId, date, `${hour}:00`, `${hour}:30`, status],
        );
      const target = await add(addDaysToDateString(today, -20), 'cancelled');
      const date = addDaysToDateString(today, n);
      const id = await add(date, 'scheduled');
      await q(
        "insert into schedule_changes (org_id, session_id, change_type) values ($1, $2, 'creation')",
        [ctx.orgId, id],
      );
      const [, m, d] = date.split('-').map(Number);
      return { id, target, date, short: `${m}/${d}` };
    };
    const designate = (s: { id: string; target: string }) =>
      call(
        'admin',
        `/api/sessions/${s.id}/makeup`,
        { makeupForSessionId: s.target, attendeeIds: [hua] },
        'PATCH',
      );
    const notesOf = (sessionId: string) =>
      q<{ user_id: string; role: string; title: string; body: string }>(
        `select user_id, role::text as role, payload->>'title' as title, payload->>'body' as body
           from notifications where org_id = $1 and payload->'sessionIds' ? $2 order by payload->>'title'`,
        [ctx.orgId, sessionId],
      );

    it('有勾的只收補課；沒勾的收不用來；同一位家長兩個孩子各收一則、名字對', async () => {
      const relation = [ming, hua].map((id) => parentOf[id]!);
      await q(
        `insert into parent_student_relations (parent_id, student_id)
         select id, $2 from parents where org_id = $1 and user_id = $3`,
        [ctx.orgId, hua, relation[0]],
      );
      try {
        const s = await setup(31);
        expect(await designate(s)).toMatchObject({
          status: 200,
          body: { ok: true, notified: true },
        });
        await vi.waitFor(async () => expect(await notesOf(s.id)).toHaveLength(3));
        const notes = await notesOf(s.id);
        expect(notes.filter((n) => n.user_id === parentOf[hua]).map((n) => n.title)).toEqual([
          `補課班 ${s.short} 補課`,
        ]);
        const both = notes.filter((n) => n.user_id === parentOf[ming]);
        expect(both.map((n) => [n.title, n.body])).toEqual(
          expect.arrayContaining([
            [`補課班 ${s.short} 不用來`, `小明 ${s.short} 這堂補課不用來`],
            [
              `補課班 ${s.short} 補課`,
              `小華 補課班 ${s.short} 補課。不能來的話，請在上課前請假。沒有請假又沒來，這堂課還是算上過。`,
            ],
          ]),
        );
      } finally {
        await q(
          `delete from parent_student_relations r using parents p
            where p.id = r.parent_id and p.org_id = $1 and p.user_id = $3 and r.student_id = $2`,
          [ctx.orgId, hua, relation[0]],
        );
      }
    });

    it('加開課改成補課：已退錢的不在名單上，照名單存就收到不用來', async () => {
      const s = await setup(34);
      const [his] = await q<{ id: string }>(
        'select id from enrollments where class_id = $1 and student_id = $2',
        [classId, ming],
      );
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, decided_at)
         values ($1, $2, $3, 'class_cancel', 750, now())`,
        [ctx.orgId, his!.id, s.target],
      );
      const { data } = await read(
        'admin',
        `/api/sessions/${s.target}/makeup-attendees?sessionId=${s.id}`,
      );
      const of = (id: string) => data.find((p: { studentId: string }) => p.studentId === id);
      expect([of(ming).checked, of(ming).notes, of(hua).checked]).toEqual([
        false,
        ['refunded'],
        true,
      ]);
      const attendeeIds = data
        .filter((p: { checked: boolean }) => p.checked)
        .map((p: { studentId: string }) => p.studentId);
      const body = { makeupForSessionId: s.target, attendeeIds };
      expect((await call('admin', `/api/sessions/${s.id}/makeup`, body, 'PATCH')).status).toBe(200);
      await vi.waitFor(async () =>
        expect(
          (await notesOf(s.id)).filter((n) => n.user_id === parentOf[ming]).map((n) => n.title),
        ).toEqual([`補課班 ${s.short} 不用來`]),
      );
    });

    it('一則只講一個孩子：點下去是填好日期時段的請假表單', async () => {
      const s = await setup(33);
      expect((await designate(s)).status).toBe(200);
      const url = async () =>
        (
          await q<{ url: string }>(
            `select payload->>'url' as url from notifications
              where org_id = $1 and payload->'sessionIds' ? $2 and user_id = $3`,
            [ctx.orgId, s.id, parentOf[hua]],
          )
        ).map((n) => n.url);
      await vi.waitFor(async () => expect(await url()).toHaveLength(1));
      const [slot] = await q<{ a: string; b: string }>(
        "select to_char(start_time, 'HH24:MI') as a, to_char(end_time, 'HH24:MI') as b from sessions where id = $1",
        [s.id],
      );
      expect(await url()).toEqual([
        `/parent/attendance?leave=1&date=${s.date}&start=${slot!.a}&end=${slot!.b}&child=${hua}`,
      ]);
    });

    it('有訂餐的多一句餐已取消；已經上完的不發', async () => {
      const s = await setup(32);
      await q(
        `insert into meal_records (org_id, student_id, campus_id, meal_date, ordered, unit_price)
         values ($1, $2, $3, $4, true, 80)`,
        [ctx.orgId, ming, campusId, s.date],
      );
      expect((await designate(s)).status).toBe(200);
      const off = (await notesOf(s.id)).filter((n) => n.title.endsWith('不用來'));
      expect(off.map((n) => n.body)).toEqual([
        `小明 ${s.short} 這堂補課不用來。訂的 1 份便當（${s.short}）已取消，不會收費`,
      ]);

      const past = await setup(-1);
      await rollCallAbsent(q, ctx.orgId, past.id);
      expect((await designate(past)).status).toBe(200);
      await vi.waitFor(async () => expect((await notesOf(past.id)).length).toBeGreaterThan(0));
      expect((await notesOf(past.id)).filter((n) => n.title.endsWith('不用來'))).toEqual([]);
    });
  });

  it('改名單：加進來的收補課（不能來要說）、拿掉的收不用來；老師與管理員沒有；空的 400', async () => {
    const date = addDaysToDateString(today, 6);
    const target = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '07:00', '08:00', 'cancelled', 'unassigned')`,
      [ctx.orgId, classId, addDaysToDateString(today, -18)],
    );
    const id = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status,
                             makeup_for_session_id, attendee_ids)
       values ($1, $2, $3, '07:00', '08:00', 'scheduled', 'unassigned', $4, $5)`,
      [ctx.orgId, classId, date, target, [hua]],
    );
    const path = `/api/sessions/${id}/attendees`;
    const checked = async () =>
      (await read('admin', path))['data']
        .filter((p: { checked: boolean }) => p.checked)
        .map((p: { studentId: string }) => p.studentId);
    const put = (attendeeIds: string[]) => call('admin', path, { attendeeIds }, 'PUT');
    const seen = async () =>
      q<{ role: string; title: string; body: string }>(
        `select role::text as role, payload->>'title' as title, payload->>'body' as body
           from notifications where org_id = $1 and payload->'sessionIds' ? $2`,
        [ctx.orgId, id],
      );
    expect(await checked()).toEqual([hua]);
    expect((await put([])).status).toBe(400);
    expect(await put([ming])).toMatchObject({
      status: 200,
      body: { data: { added: 1, removed: 1, notified: true } },
    });
    expect(await checked()).toEqual([ming]);
    const notes = await seen();
    const [, m, d] = date.split('-').map(Number);
    const makeup = notes.filter((n) => n.title.endsWith('補課'));
    const off = notes.filter((n) => n.title.endsWith('不用來'));
    expect(makeup.length).toBeGreaterThan(0);
    expect(off.length).toBeGreaterThan(0);
    expect(notes).toHaveLength(makeup.length + off.length);
    for (const n of makeup)
      expect(n.body).toMatch(
        new RegExp(
          `${m}/${d} 補課。不能來的話，請(在上課前請假。沒有請假又沒來，這堂課還是算上過|家長在上課前請假)。$`,
        ),
      );
    for (const n of off) expect(n.body).toMatch(new RegExp(`${m}/${d} 這堂補課不用來$`));
    expect(notes.filter((n) => `${n.title}${n.body}`.includes('停課'))).toEqual([]);
    expect(notes.every((n) => ['parent', 'student'].includes(n.role))).toBe(true);
    // 通知發不出去：名單照存，要說沒發出去
    vi.mocked(notifyRosterChange).mockRejectedValueOnce(new Error('x'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await put([hua, ming])).toMatchObject({
      status: 200,
      body: { data: { added: 1, notified: false } },
    });
    quiet.mockRestore();
    expect(await checked()).toHaveLength(2);
    await q('update sessions set attendee_ids = $2 where id = $1', [id, [ming]]);
    // 沒改到人就不再發
    expect(await put([ming])).toMatchObject({ body: { data: { added: 0, removed: 0 } } });
    expect(await seen()).toHaveLength(notes.length);
  });
});
