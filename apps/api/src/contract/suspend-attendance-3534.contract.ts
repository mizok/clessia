import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3534 早上刷過卡、下午停權：還沒開始的課不能留著「有來」**，對真的本機 DB 跑。
 *
 * 日到班分校刷一次卡，會把當天還沒下課的課都寫成出席；停權要把還沒開始的那幾堂清掉，同一天恢復再照卡補回。
 *
 * 時鐘用前天：停權起訖由觸發器記資料庫的現在，日子是更早的就記那天零點，之後改寫成要的時刻 ——
 * 這樣不管幾點跑結果都一樣，而且堂次都已經下課，扣不扣堂看得出來。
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

const ctx = { orgId: '', userId: '' };

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const supabase = createServiceClientFromEnv({
        SUPABASE_URL: URL!,
        SUPABASE_SECRET_KEY: KEY!,
      } as never);
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      const authPool = {
        query: pool!.query.bind(pool),
        connect: pool!.connect.bind(pool),
        end: async () => undefined,
      };
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase, null, ctx.orgId, authPool as never));
      set('campusScope', null);
      set('auth', { pool: authPool });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const DAY = addDaysToDateString(getCurrentTaipeiDateString(), -2);
const at = (time: string) => `${DAY}T${time}:00+08:00`;

run('停權清掉還沒開始的課的出席、同一天恢復照卡補回（#3534）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;
  const fx = { campus: '', course: '', klass: '', other: '', kid: '', enrollment: '' };
  /** 名稱 → 堂次 id */
  const lesson: Record<string, string> = {};

  const addLesson = async (name: string, klass: string, start: string, end: string) => {
    const event = await one(
      `insert into events (org_id, event_type, title, campus_id, event_date, start_time, end_time)
       values ($1, 'session', '課', $2, $3, $4, $5)`,
      [ctx.orgId, fx.campus, DAY, start, end],
    );
    lesson[name] = await one(
      `insert into sessions (org_id, class_id, event_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, $4, $5, $6, 'scheduled', 'unassigned')`,
      [ctx.orgId, klass, event, DAY, start, end],
    );
  };

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    );
    const json = (await res.json()) as Record<string, any>;
    expect(res.status, `${path} ${JSON.stringify(json)}`).toBeLessThan(300);
    return json;
  };
  /** 幾點刷卡：真的打卡端點，當天還沒下課的課都會寫成出席 */
  const tapCard = async (time: string) => {
    vi.setSystemTime(at(time));
    await send('POST', '/api/daily-checkins', {
      studentId: fx.kid,
      campusId: fx.campus,
      checkinDate: DAY,
    });
    // checked_in_at 由資料庫記現在，改成要的時刻
    await q('update daily_checkins set checked_in_at = $2 where org_id = $1', [
      ctx.orgId,
      at(time),
    ]);
  };
  const suspendAt = async (time: string) => {
    vi.setSystemTime(at(time));
    await send('POST', `/api/enrollments/${fx.enrollment}/suspension`, { reason: '出國' });
    await q('update enrollment_pauses set started_at = $2 where enrollment_id = $1', [
      fx.enrollment,
      at(time),
    ]);
  };
  const resumeAt = async (time: string) => {
    vi.setSystemTime(at(time));
    await send('POST', `/api/enrollments/${fx.enrollment}/resume`, {
      invoices: [],
      newInvoicesTotal: 0,
      note: null,
    });
    await q('update enrollment_pauses set ended_at = $2 where enrollment_id = $1', [
      fx.enrollment,
      at(time),
    ]);
  };
  /** 每一堂寫了什麼；沒有紀錄就沒有那個鍵 */
  const records = async () =>
    Object.fromEntries(
      (
        await q<{ id: string; status: string }>(
          `select s.id, ar.status from attendance_records ar join sessions s on s.event_id = ar.event_id
            where ar.org_id = $1 and ar.student_id = $2`,
          [ctx.orgId, fx.kid],
        )
      ).map((r) => [Object.keys(lesson).find((k) => lesson[k] === r.id)!, r.status]),
    );
  const deducted = async () =>
    (await send('GET', `/api/session-packs?enrollmentId=${fx.enrollment}`))['summary']
      .deducted as number;
  /** 點名名單上他那一列 */
  const rosterRow = async (name: string) => {
    const [row] = await q<{ event_id: string }>('select event_id from sessions where id = $1', [
      lesson[name],
    ]);
    const res = await send('GET', `/api/attendance/roster/${row!.event_id}`);
    const { status, pause } = (res['students'] as Array<Record<string, any>>).find(
      (r) => r['studentId'] === fx.kid,
    )!;
    return { status, pause };
  };

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3534 契約：停權清出席')", []);
    const org = ctx.orgId;
    fx.campus = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '本校', '{(2000-01-01 00:00+08,)}')",
      [org],
    );
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [org]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [org, fx.campus, subject],
    );
    for (const [key, name] of [
      ['klass', '停權班'],
      ['other', '別班'],
    ] as const) {
      fx[key] = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [org, fx.campus, fx.course, name],
      );
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    fx.kid = await one("insert into students (org_id, name, grade) values ($1, '甲', 'J1')", [
      ctx.orgId,
    ]);
    const enroll = (klass: string) =>
      one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
         values ($1, $2, $3, 'active', 'session_pack', '2026-01-01')`,
        [ctx.orgId, klass, fx.kid],
      );
    fx.enrollment = await enroll(fx.klass);
    await enroll(fx.other);
    await q(
      'insert into session_packs (org_id, enrollment_id, purchased_count) values ($1, $2, 10)',
      [ctx.orgId, fx.enrollment],
    );
    await addLesson('早', fx.klass, '09:00', '11:00');
    await addLesson('晚', fx.klass, '19:00', '21:00');
    await addLesson('別班晚', fx.other, '18:30', '20:00');
  });

  const clear = async () => {
    for (const table of [
      'trial_requests',
      'attendance_records',
      'daily_checkins',
      'leave_requests',
      'sessions',
      'events',
      'session_packs',
      'enrollments',
      'notifications',
      'students',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    for (const k of Object.keys(lesson)) delete lesson[k];
  };
  afterEach(async () => {
    vi.useRealTimers();
    await clear();
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of ['classes', 'courses', 'subjects', 'campuses', 'audit_logs']) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 60_000);

  it('8:00 刷卡、14:00 停權：早上扣一堂，晚上寫停權、不扣；別班的不變、卡還在', async () => {
    await tapCard('08:00');
    expect(await records()).toEqual({ 早: 'present', 晚: 'present', 別班晚: 'present' });
    await suspendAt('14:00');
    expect(await records()).toEqual({ 早: 'present', 別班晚: 'present' });
    expect(await deducted()).toBe(1);
    expect(await rosterRow('晚')).toEqual({ status: null, pause: 'suspended' });
    expect(await rosterRow('早')).toEqual({ status: 'present', pause: null });
    expect(await q('select 1 from daily_checkins where org_id = $1', [ctx.orgId])).toHaveLength(1);
  });

  it('同班同學晚上那堂的出席不動', async () => {
    const mate = await one("insert into students (org_id, name, grade) values ($1, '乙', 'J1')", [
      ctx.orgId,
    ]);
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status)
       select $1, event_id, $2, 'present' from sessions where id = $3`,
      [ctx.orgId, mate, lesson['晚']],
    );
    await suspendAt('14:00');
    expect(
      await q('select status from attendance_records where student_id = $1', [mate]),
    ).toHaveLength(1);
  });

  it('16:00 恢復：晚上那堂照早上的卡補回出席，扣兩堂', async () => {
    await tapCard('08:00');
    await suspendAt('14:00');
    await resumeAt('16:00');
    expect(await records()).toEqual({ 早: 'present', 晚: 'present', 別班晚: 'present' });
    expect(await deducted()).toBe(2);
  });

  it('停權期間下課的不補；恢復時還沒下課的補', async () => {
    await addLesson('下午一', fx.klass, '14:30', '15:30');
    await addLesson('下午二', fx.klass, '15:30', '17:00');
    await tapCard('08:00');
    await suspendAt('14:00');
    await resumeAt('16:00');
    expect(await records()).toEqual({
      早: 'present',
      下午二: 'present',
      晚: 'present',
      別班晚: 'present',
    });
  });

  it('上到一半停權、已經有出席：照算、扣一堂', async () => {
    await tapCard('08:00');
    await suspendAt('10:00');
    expect(await records()).toEqual({ 早: 'present', 別班晚: 'present' });
    expect(await deducted()).toBe(1);
  });

  it('剛好開始那一刻停權：算已經開始，不清', async () => {
    await tapCard('08:00');
    await suspendAt('19:00');
    expect(await records()).toEqual({ 早: 'present', 晚: 'present', 別班晚: 'present' });
  });

  it('還沒開始的課寫好的缺席、請假不刪', async () => {
    const mark = (name: string, status: string) =>
      q(
        `insert into attendance_records (org_id, event_id, student_id, status)
         select $1, event_id, $2, $3::attendance_status from sessions where id = $4`,
        [ctx.orgId, fx.kid, status, lesson[name]],
      );
    await addLesson('傍晚', fx.klass, '17:00', '18:00');
    await mark('傍晚', 'absent');
    await mark('晚', 'on_leave');
    await suspendAt('14:00');
    expect(await records()).toEqual({ 傍晚: 'absent', 晚: 'on_leave' });
  });

  it('晚上那堂是試聽：停權不清', async () => {
    const trial = await one(
      `insert into trial_requests (org_id, student_id, course_id, class_id, status, requested_by)
       values ($1, $2, $3, $4, 'scheduled', $5)`,
      [ctx.orgId, fx.kid, fx.course, fx.klass, ctx.userId],
    );
    await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
      trial,
      lesson['晚'],
    ]);
    await tapCard('08:00');
    await suspendAt('14:00');
    expect(await records()).toEqual({ 早: 'present', 晚: 'present', 別班晚: 'present' });
  });

  it('同一天恢復、當天請了整天假：晚上那堂寫請假，不因為有卡變成出席', async () => {
    await tapCard('08:00');
    await suspendAt('14:00');
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by_role, submitted_by)
       values ($1, $2, $3, $3, 'admin', $4)`,
      [ctx.orgId, fx.kid, DAY, ctx.userId],
    );
    await resumeAt('16:00');
    expect((await records())['晚']).toBe('on_leave');
  });
});
