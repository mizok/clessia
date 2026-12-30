import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **課堂改日期／時間對出勤的處理**（#3238，擁有者 2026-12-24 R7），對真的本機 PostgREST＋Postgres 跑。
 *
 * 改到別天：清點名、新日期重算請假與刷卡。同一天換時間：出勤留著，只重算請假。已上完且點過名：不能改。
 * 四條路（單堂調課、批次調課、批次改時間、班級頁批次改時間）同一套。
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
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', null);
      set('auth', {
        pool: {
          query: pool!.query.bind(pool),
          connect: pool!.connect.bind(pool),
          end: async () => {},
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('課堂改日期／時間對出勤的處理（#3238）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  /** 台北今天起第 n 天 */
  const day = (n: number) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(
      new Date(Date.now() + n * 86_400_000),
    );
  const fx = { campus: '', klass: '', ann: '', ben: '', cat: '' };

  /** 一堂 18:00–19:00 的課與它的 event */
  const addSession = async (
    date: string,
    p: { status?: string; taken?: boolean; start?: string; end?: string } = {},
  ) => {
    const [start, end] = [p.start ?? '18:00', p.end ?? '19:00'];
    const event = await one(
      `insert into events (org_id, event_type, title, campus_id, event_date, start_time, end_time, attendance_taken_at)
       values ($1, 'session', '班', $2, $3, $4, $5, case when $6::boolean then now() end)`,
      [ctx.orgId, fx.campus, date, start, end, p.taken ?? false],
    );
    const id = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, $4, $5, $6, 'unassigned', $7)`,
      [ctx.orgId, fx.klass, date, start, end, p.status ?? 'scheduled', event],
    );
    return { id, event };
  };
  const mark = (event: string, student: string, status: string, replaced: string | null = null) =>
    q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by, recorded_by_role, replaced_status)
       values ($1, $2, $3, $4, $5, 'admin', $6)`,
      [ctx.orgId, event, student, status, ctx.userId, replaced],
    );
  const addLeave = async (
    student: string,
    date: string,
    p: { from?: string; to?: string; session?: string } = {},
  ) => {
    const id = await one(
      `insert into leave_requests (org_id, student_id, start_date, end_date, start_time, end_time, submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, $4, $5, $6, 'admin')`,
      [ctx.orgId, student, date, p.from ?? null, p.to ?? null, ctx.userId],
    );
    if (p.session) {
      await q(
        'insert into leave_request_sessions (leave_request_id, session_id, org_id) values ($1, $2, $3)',
        [id, p.session, ctx.orgId],
      );
    }
    return id;
  };
  /** 中午 12:00 刷的卡。時刻寫死：用 now() 的話，晚上七點後跑就算「下課才到」、不寫出席 */
  const addCard = (student: string, date: string) =>
    q(
      `insert into daily_checkins (org_id, student_id, checkin_date, campus_id, checked_in_by, checked_in_at)
       values ($1, $2, $3, $4, $5, ($3::date + time '12:00') at time zone 'Asia/Taipei')`,
      [ctx.orgId, student, date, fx.campus, ctx.userId],
    );
  /** `學生 狀態`，請假前有原值的加上「（原 X）」 */
  const records = async (event: string) =>
    (
      await q<{ line: string }>(
        `select st.name || ' ' || r.status || coalesce('（原 ' || r.replaced_status || '）', '') as line
           from attendance_records r join students st on st.id = r.student_id
          where r.event_id = $1 order by st.name`,
        [event],
      )
    ).map((r) => r.line);
  const state = async (id: string) =>
    (
      await q<{ date: string; start: string; status: string; taken: boolean }>(
        `select to_char(s.session_date, 'YYYY-MM-DD') as date, to_char(s.start_time, 'HH24:MI') as start,
                s.status, e.attendance_taken_at is not null as taken
           from sessions s join events e on e.id = s.event_id where s.id = $1`,
        [id],
      )
    )[0]!;
  const send = (method: string, path: string, body: Record<string, unknown>) =>
    app.request(
      path,
      { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
  const move = (id: string, date: string, start = '18:00', end = '19:00') =>
    send('POST', `/api/sessions/${id}/reschedule`, {
      newSessionDate: date,
      newStartTime: start,
      newEndTime: end,
    });

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3238 契約：調課與出勤')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.campus = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '本校', '{(2000-01-01 00:00+08,)}')",
      [ctx.orgId],
    );
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '班')",
      [ctx.orgId, fx.campus, course],
    );
    for (const key of ['ann', 'ben', 'cat'] as const) {
      fx[key] = await one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
        ctx.orgId,
        key,
      ]);
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, fx.klass, fx[key]],
      );
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async (tables: string[]) => {
    for (const table of tables) await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
  };
  const PER_CASE = [
    'attendance_records',
    'daily_checkins',
    'leave_requests',
    'schedule_changes',
    'sessions',
    'events',
    'audit_logs',
  ];
  beforeEach(() => clear(PER_CASE));

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear([
      ...PER_CASE,
      'notifications',
      'enrollments',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
    ]);
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  it('改到別天：點名清掉、退回未完成，新日期照請假重算；原點名寫進稽核，到班卡留在原日', async () => {
    const s = await addSession(day(1), { status: 'completed', taken: true });
    await mark(s.event, fx.ann, 'present');
    await mark(s.event, fx.ben, 'on_leave');
    await addLeave(fx.ben, day(1));
    await addLeave(fx.cat, day(2));
    await addCard(fx.ann, day(1));

    expect((await move(s.id, day(2))).status).toBe(200);

    expect(await state(s.id)).toEqual({
      date: day(2),
      start: '18:00',
      status: 'scheduled',
      taken: false,
    });
    expect(await records(s.event)).toEqual(['cat on_leave']);
    expect(
      await q(
        "select to_char(checkin_date, 'YYYY-MM-DD') as d from daily_checkins where org_id = $1",
        [ctx.orgId],
      ),
    ).toEqual([{ d: day(1) }]);
    await vi.waitFor(async () => {
      const [log] = await q<{ details: { clearedAttendance: Array<Record<string, unknown>> } }>(
        "select details from audit_logs where org_id = $1 and action = 'reschedule_session'",
        [ctx.orgId],
      );
      expect(log?.details.clearedAttendance).toEqual([
        {
          sessionId: s.id,
          takenAt: expect.any(String),
          records: expect.arrayContaining([
            expect.objectContaining({ student_id: fx.ann, status: 'present' }),
            expect.objectContaining({ student_id: fx.ben, status: 'on_leave' }),
          ]),
        },
      ]);
    });
  });

  it('改到今天：今天刷過卡的寫出席；刷了卡但請假的仍是請假', async () => {
    const s = await addSession(day(1));
    await addCard(fx.ann, day(0));
    await addCard(fx.ben, day(0));
    await addLeave(fx.ben, day(0));
    expect((await move(s.id, day(0))).status).toBe(200);
    expect(await records(s.event)).toEqual(['ann present', 'ben on_leave']);
  });

  it('改到過去某天：那天的卡、今天的卡都不拿來補出席（他那天未必上了這堂）', async () => {
    const s = await addSession(day(1));
    await addCard(fx.ann, day(-1));
    await addCard(fx.ann, day(0));
    expect((await move(s.id, day(-1))).status).toBe(200);
    expect((await state(s.id)).date).toBe(day(-1));
    expect(await records(s.event)).toEqual([]);
  });

  // 在籍判準跟點名名單同一份（#3217）：已退班、那天還沒到退班日的人照樣算
  it('改到別天：退班生在退班日以前的課照請假重算，退班日之後的不算', async () => {
    const enrollment = (status: string, until: string | null) =>
      q(
        'update enrollments set status = $3, effective_to = $4 where org_id = $1 and student_id = $2',
        [ctx.orgId, fx.ben, status, until],
      );
    await enrollment('withdrawal', day(2));
    try {
      const inside = await addSession(day(1));
      const after = await addSession(day(1), { start: '20:00', end: '21:00' });
      await addLeave(fx.ben, day(2));
      await addLeave(fx.ben, day(3));
      expect((await move(inside.id, day(2))).status).toBe(200);
      expect((await move(after.id, day(3))).status).toBe(200);
      expect(await records(inside.event)).toEqual(['ben on_leave']);
      expect(await records(after.event)).toEqual([]);
    } finally {
      await enrollment('active', null);
    }
  });

  it('同一天換時間：出勤、點名時間、已完成都留著，只重算時段型請假（蓋到的記原值、蓋不到的還原）', async () => {
    const s = await addSession(day(1), { status: 'completed', taken: true });
    await mark(s.event, fx.ann, 'present');
    await mark(s.event, fx.ben, 'on_leave', 'absent');
    await mark(s.event, fx.cat, 'present');
    await addLeave(fx.ben, day(1), { from: '18:00', to: '19:00' });
    await addLeave(fx.cat, day(1), { from: '20:00', to: '21:00' });

    expect((await move(s.id, day(1), '20:00', '21:00')).status).toBe(200);

    expect(await state(s.id)).toEqual({
      date: day(1),
      start: '20:00',
      status: 'completed',
      taken: true,
    });
    expect(await records(s.event)).toEqual([
      'ann present',
      'ben absent',
      'cat on_leave（原 present）',
    ]);
  });

  it('同一天換時間：請假前後都蓋到，老師按過的「有來」不被蓋回請假；沒有假單的手動請假不動', async () => {
    const s = await addSession(day(1), { taken: true });
    await mark(s.event, fx.ann, 'present');
    await addLeave(fx.ann, day(1));
    await mark(s.event, fx.ben, 'on_leave');
    expect((await move(s.id, day(1), '20:00', '21:00')).status).toBe(200);
    expect(await records(s.event)).toEqual(['ann present', 'ben on_leave']);
  });

  it('已上完：點過名的 409、什麼都不動；只有請假紀錄的不算點名，可以改', async () => {
    const held = await addSession(day(-1));
    await mark(held.event, fx.ann, 'present');
    const res = await move(held.id, day(2));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: '這堂已上完並點過名，不能改日期或時間。補課請另外加開一堂',
      code: 'SESSION_HELD',
    });
    expect((await state(held.id)).date).toBe(day(-1));
    expect(await records(held.event)).toEqual(['ann present']);

    const open = await addSession(day(-2));
    await mark(open.event, fx.ann, 'on_leave');
    expect((await move(open.id, day(3))).status).toBe(200);
    expect(await records(open.event)).toEqual([]);
  });

  it('綁定這一堂的假跟著課走：起訖日一起改，新日期仍是請假，撤假收得乾淨', async () => {
    const s = await addSession(day(1));
    const leave = await addLeave(fx.ann, day(1), { session: s.id });
    expect((await move(s.id, day(4))).status).toBe(200);
    expect(await records(s.event)).toEqual(['ann on_leave']);
    expect(
      await q(
        `select to_char(start_date, 'YYYY-MM-DD') as a, to_char(end_date, 'YYYY-MM-DD') as b
           from leave_requests where id = $1`,
        [leave],
      ),
    ).toEqual([{ a: day(4), b: day(4) }]);
    const res = await app.request(`/api/leaves/${leave}?mode=full`, { method: 'DELETE' }, env);
    expect(res.status).toBe(200);
    expect(await records(s.event)).toEqual([]);
  });

  it('批次改到別天：已上完點過名的略過，預覽寫出幾堂會清掉點名，送出後清掉、新日期照請假重算', async () => {
    const held = await addSession(day(-1));
    await mark(held.event, fx.ann, 'present');
    const marked = await addSession(day(1));
    await mark(marked.event, fx.ann, 'absent');
    const plain = await addSession(day(2));
    await addLeave(fx.ben, day(9));
    const body = { sessionIds: [held.id, marked.id, plain.id], dayOffset: 7 };

    const preview = await send('PATCH', '/api/sessions/batch-reschedule', body);
    expect(await preview.json()).toMatchObject({
      updated: 2,
      attendanceClearedCount: 1,
      conflicts: [{ sessionId: held.id, reason: 'already_held' }],
    });
    expect(await records(marked.event)).toEqual(['ann absent']);

    const res = await send('PATCH', '/api/sessions/batch-reschedule', { ...body, dryRun: false });
    expect(res.status).toBe(200);
    expect((await state(held.id)).date).toBe(day(-1));
    expect(await records(held.event)).toEqual(['ann present']);
    expect((await state(marked.id)).date).toBe(day(8));
    expect(await records(marked.event)).toEqual([]);
    expect(await records(plain.event)).toEqual(['ben on_leave']);
  });

  it('批次改到同一個星期幾：本來就在那天、只換時間的那堂不算進「會清掉點名」，出勤留著', async () => {
    const sameDay = await addSession(day(7), { taken: true });
    await mark(sameDay.event, fx.ann, 'present');
    // day(15) 是 sameDay 的星期幾的隔天，會改到它自己那一週的同一個星期幾
    const otherDay = await addSession(day(15), { taken: true });
    await mark(otherDay.event, fx.ann, 'present');
    const body = {
      sessionIds: [sameDay.id, otherDay.id],
      targetWeekday: new Date(`${day(7)}T00:00:00Z`).getUTCDay() || 7,
      startTime: '20:00',
      endTime: '21:00',
    };

    const preview = await send('PATCH', '/api/sessions/batch-reschedule', body);
    expect(await preview.json()).toMatchObject({ updated: 2, attendanceClearedCount: 1 });

    const res = await send('PATCH', '/api/sessions/batch-reschedule', { ...body, dryRun: false });
    expect(res.status).toBe(200);
    expect(await state(sameDay.id)).toMatchObject({ date: day(7), start: '20:00', taken: true });
    expect(await records(sameDay.event)).toEqual(['ann present']);
    expect(await records(otherDay.event)).toEqual([]);
  });

  // 停課的堂不算佔時段，檢查會放行，寫入時才撞唯一鍵（同班、同日、同開始時間）
  it('班級頁批次改時間撞到停課那堂的唯一鍵：409 CLASS_CONFLICT，課堂沒有更動', async () => {
    await addSession(day(1), { status: 'cancelled', start: '20:00', end: '21:00' });
    const s = await addSession(day(1));
    const res = await send('PATCH', `/api/classes/${fx.klass}/sessions/batch-update-time`, {
      sessionIds: [s.id],
      startTime: '20:00',
      endTime: '21:00',
      dryRun: false,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'CLASS_CONFLICT' });
    expect((await state(s.id)).start).toBe('18:00');
  });

  it.each([
    ['課表', () => '/api/sessions/batch-update-time'],
    ['班級頁', () => `/api/classes/${fx.klass}/sessions/batch-update-time`],
  ])('批次改時間（%s）：已上完點過名的略過，其他照新時段重算請假、出勤留著', async (_n, path) => {
    const held = await addSession(day(-1));
    await mark(held.event, fx.ann, 'present');
    const s = await addSession(day(1), { status: 'completed', taken: true });
    await mark(s.event, fx.ann, 'present');
    await addLeave(fx.ben, day(1), { from: '20:00', to: '21:00' });

    const res = await send('PATCH', path(), {
      sessionIds: [held.id, s.id],
      startTime: '20:00',
      endTime: '21:00',
      dryRun: false,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      updated: 1,
      conflicts: [{ sessionId: held.id, reason: 'already_held' }],
    });
    expect((await state(held.id)).start).toBe('18:00');
    expect(await state(s.id)).toMatchObject({ start: '20:00', status: 'completed', taken: true });
    expect(await records(s.event)).toEqual(['ann present', 'ben on_leave']);
  });
});
