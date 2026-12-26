import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { syncLeaveAttendanceForEnrollment } from '../lib/enrollment-leave-sync';
import { revertLeaveAttendance, writeLeaveAttendance } from '../lib/leave-write';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#2237：請假與它的出勤連動同一筆交易**，對真的本機 Postgres／PostgREST 跑。
 *
 * 原本先 COMMIT 請假、再用 PostgREST 寫 on_leave：寫失敗回 500 但假已經在，使用者重送撞 409，
 * 出勤永遠沒蓋到；刪除時先刪假、再撤 on_leave，撤失敗回 500 但假已經沒了，on_leave 沒人收得回來。
 * 這裡用一支**只對這位學生生效**的 trigger 讓 attendance_records 的寫入在 DB 端失敗，
 * 舊碼（PostgREST）與新碼（pg 交易）都吃得到同一個錯。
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
      set('childDb', createChildDb(supabase as never, null, ctx.orgId, authPool as never));
      set('campusScope', null);
      set('auth', { pool: authPool });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const D = '2027-03-01';
/** 批次點名不收未來的課，另備一堂過去的（#3228） */
const PAST = '2026-12-01';
const FN = 'public.contract_2237_fail';

run('#2237 請假與出勤連動同一筆交易（POST／DELETE /leaves）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const fx = { student: '', other: '', klass: '', enrollment: '', event: '', pastEvent: '' };

  /** 讓這位學生的出勤寫入（INSERT／UPDATE 或 DELETE）在 DB 端失敗，跑完 fn 就拆掉 */
  const withAttendanceFailing = async (
    op: 'INSERT OR UPDATE' | 'DELETE',
    fn: () => Promise<void>,
  ) => {
    const row = op === 'DELETE' ? 'old' : 'new';
    await q(`create or replace function ${FN}() returns trigger language plpgsql as $$
             begin raise exception 'contract 2237: attendance write blocked'; end $$`);
    await q(`create trigger contract_2237_fail before ${op} on public.attendance_records
             for each row when (${row}.student_id = '${fx.student}'::uuid) execute function ${FN}()`);
    try {
      await fn();
    } finally {
      await q('drop trigger if exists contract_2237_fail on public.attendance_records');
      await q(`drop function if exists ${FN}()`);
    }
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#2237 契約：請假出勤同交易') returning id",
      )
    )[0]!.id;
    const [campus] = await q<{ id: string }>(
      "insert into campuses (org_id, name) values ($1, '本校') returning id",
      [ctx.orgId],
    );
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [ctx.orgId],
    );
    const [course] = await q<{ id: string }>(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3) returning id",
      [ctx.orgId, campus!.id, subject!.id],
    );
    const [klass] = await q<{ id: string }>(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '班') returning id",
      [ctx.orgId, campus!.id, course!.id],
    );
    fx.klass = klass!.id;
    for (const [key, date] of [
      ['event', D],
      ['pastEvent', PAST],
    ] as const) {
      const [event] = await q<{ id: string }>(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '18:00', '19:00', $3) returning id`,
        [ctx.orgId, date, campus!.id],
      );
      fx[key] = event!.id;
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned', $4)`,
        [ctx.orgId, klass!.id, date, event!.id],
      );
    }
    for (const [key, name] of [
      ['student', '請假的學生'],
      ['other', '沒請假的學生'],
    ] as const) {
      fx[key] = (
        await q<{ id: string }>(
          "insert into students (org_id, name, grade) values ($1, $2, 'J1') returning id",
          [ctx.orgId, name],
        )
      )[0]!.id;
      const [enrollment] = await q<{ id: string }>(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
         values ($1, $2, $3, 'active', 'session_pack', '2026-11-01') returning id`,
        [ctx.orgId, klass!.id, fx[key]],
      );
      if (key === 'student') fx.enrollment = enrollment!.id;
    }
    await q(
      'insert into session_packs (org_id, enrollment_id, purchased_count) values ($1, $2, 10)',
      [ctx.orgId, fx.enrollment],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    await q('drop trigger if exists contract_2237_fail on public.attendance_records');
    await q(`drop function if exists ${FN}()`);
    for (const sql of [
      'delete from attendance_records where org_id = $1',
      'delete from daily_checkins where org_id = $1',
      'delete from leave_request_sessions where org_id = $1',
      'delete from leave_requests where org_id = $1',
      'update sessions set event_id = null where org_id = $1',
      'delete from events where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from session_packs where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 120_000);

  const leaves = () =>
    q<{ id: string }>('select id from leave_requests where org_id = $1 and student_id = $2', [
      ctx.orgId,
      fx.student,
    ]);
  const onLeave = () =>
    q<{ id: string }>(
      "select id from attendance_records where org_id = $1 and student_id = $2 and status = 'on_leave'",
      [ctx.orgId, fx.student],
    );
  const post = (time: { startTime?: string; endTime?: string } = {}) =>
    app.request(
      '/api/leaves',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ studentId: fx.student, startDate: D, endDate: D, ...time }),
      },
      env,
    );

  it('建立：出勤寫入失敗 → 500、假不在；重送 → 201、出勤 on_leave', async () => {
    await withAttendanceFailing('INSERT OR UPDATE', async () => {
      expect((await post()).status).toBe(500);
    });
    expect(await leaves()).toEqual([]);
    expect(await onLeave()).toEqual([]);

    expect((await post()).status).toBe(201);
    expect(await leaves()).toHaveLength(1);
    expect(await onLeave()).toHaveLength(1);
  });

  it('刪除：撤出勤失敗 → 500、假與 on_leave 都還在；重送 → 200、兩者都清掉', async () => {
    // 自己建起點，不靠上一條留下的狀態
    await q('delete from attendance_records where org_id = $1', [ctx.orgId]);
    await q('delete from leave_requests where org_id = $1', [ctx.orgId]);
    expect((await post()).status).toBe(201);
    expect(await onLeave()).toHaveLength(1);
    const [leave] = await leaves();
    const del = () => app.request(`/api/leaves/${leave!.id}?mode=full`, { method: 'DELETE' }, env);

    await withAttendanceFailing('DELETE', async () => {
      expect((await del()).status).toBe(500);
    });
    expect(await leaves()).toHaveLength(1);
    expect(await onLeave()).toHaveLength(1);

    expect((await del()).status).toBe(200);
    expect(await leaves()).toEqual([]);
    expect(await onLeave()).toEqual([]);
  });

  // 課是 18:00–19:00。body 帶 HH:MM、DB 回 HH:MM:SS，混著比會讓接續的假建立時算蓋到、刪除時不算
  it.each([
    ['接在課後', '19:00', '20:00', 0],
    ['接在課前', '17:00', '18:00', 0],
    ['重疊', '18:30', '20:00', 1],
  ])(
    '有時段的假（#3209，%s）：建立與刪除判斷一致，刪完沒有孤兒 on_leave',
    async (_, startTime, endTime, n) => {
      await q('delete from attendance_records where org_id = $1', [ctx.orgId]);
      await q('delete from leave_requests where org_id = $1', [ctx.orgId]);
      expect((await post({ startTime, endTime })).status).toBe(201);
      expect(await onLeave()).toHaveLength(n);
      const [leave] = await leaves();
      const res = await app.request(
        `/api/leaves/${leave!.id}?mode=full`,
        { method: 'DELETE' },
        env,
      );
      expect(res.status).toBe(200);
      expect(await onLeave()).toEqual([]);
    },
  );

  /** 自己建起點，不靠上一條留下的狀態 */
  const reset = async () => {
    await q('delete from daily_checkins where org_id = $1', [ctx.orgId]);
    await q('delete from attendance_records where org_id = $1', [ctx.orgId]);
    await q('delete from leave_requests where org_id = $1', [ctx.orgId]);
    await q('update events set attendance_taken_at = null where org_id = $1', [ctx.orgId]);
  };
  const record = async (event = fx.event) =>
    (
      await q<Record<string, unknown>>(
        `select status, recorded_by, recorded_by_role, replaced_status, replaced_by, replaced_by_role
           from attendance_records where event_id = $1 and student_id = $2`,
        [event, fx.student],
      )
    )[0] ?? null;
  const put = (status: string, role: string, event = fx.event) =>
    q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by, recorded_by_role)
       values ($1, $2, $3, $4::attendance_status, $5, $6)`,
      [ctx.orgId, event, fx.student, status, role === 'system' ? null : ctx.userId, role],
    );
  const plain = (status: string, role: string) => ({
    status,
    recorded_by: role === 'system' ? null : ctx.userId,
    recorded_by_role: role,
    replaced_status: null,
    replaced_by: null,
    replaced_by_role: null,
  });
  const removeLeave = async () => {
    const [leave] = await leaves();
    const res = await app.request(`/api/leaves/${leave!.id}?mode=full`, { method: 'DELETE' }, env);
    expect(res.status).toBe(200);
  };
  const deducted = async () => {
    const res = await app.request(`/api/session-packs?enrollmentId=${fx.enrollment}`, {}, env);
    return ((await res.json()) as { summary: { deducted: number } }).summary.deducted;
  };
  /** 假單直接進表、不經連動：模擬「假在、那堂的 on_leave 還沒寫」 */
  const leaveRowOnly = (date: string) =>
    q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, $4, 'admin')`,
      [ctx.orgId, fx.student, date, ctx.userId],
    );

  it('#3228 刷卡 present → 請假 → 刪假：present 與「誰記的」回來，扣堂跟著回來', async () => {
    await reset();
    await put('present', 'system');
    expect(await deducted()).toBe(1);

    expect((await post()).status).toBe(201);
    expect(await record()).toMatchObject({
      status: 'on_leave',
      replaced_status: 'present',
      replaced_by_role: 'system',
    });

    const [leave] = await leaves();
    const impact = await app.request(`/api/leaves/${leave!.id}/impact?mode=full`, {}, env);
    expect(await impact.json()).toEqual({
      data: { clearCount: 0, restoreCount: 1, presentCount: 0 },
    });

    await removeLeave();
    expect(await record()).toEqual(plain('present', 'system'));
    expect(await deducted()).toBe(1);
  });

  const cardOn = async (studentId: string) => {
    const scan = await app.request(
      '/api/daily-checkins',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ studentId, checkinDate: PAST }),
      },
      env,
    );
    expect(scan.status).toBe(201);
  };
  /** 先請假、後來才刷卡的那堂（#3256）。補登過去的日子，跟今天刷卡同一支寫入 */
  const leaveThenCard = async (card = true) => {
    await reset();
    const created = await app.request(
      '/api/leaves',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ studentId: fx.student, startDate: '2026-11-30', endDate: PAST }),
      },
      env,
    );
    expect(created.status).toBe(201);
    if (card) await cardOn(fx.student);
    // 刷了卡仍是請假，不扣堂
    expect(await record(fx.pastEvent)).toMatchObject({ status: 'on_leave', replaced_status: null });
    expect(await deducted()).toBe(0);
    return (await leaves())[0]!.id;
  };
  const impactOf = async (id: string) =>
    (
      (await (await app.request(`/api/leaves/${id}/impact?mode=full`, {}, env)).json()) as {
        data: unknown;
      }
    ).data;

  it('#3256 請假 → 刷卡 → 刪假：那堂出席、扣一堂；預覽先講明', async () => {
    const id = await leaveThenCard();
    expect(await impactOf(id)).toEqual({ clearCount: 0, restoreCount: 0, presentCount: 1 });
    await removeLeave();
    expect(await record(fx.pastEvent)).toMatchObject({
      status: 'present',
      recorded_by_role: 'system',
      replaced_status: null,
    });
    expect(await deducted()).toBe(1);
  });

  it('#3256 請假 → 刷卡 → 縮短假期：被砍掉那天出席', async () => {
    const id = await leaveThenCard();
    const res = await app.request(
      `/api/leaves/${id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endDate: '2026-11-30' }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(await record(fx.pastEvent)).toMatchObject({ status: 'present' });
  });

  it('#3256 同班同學同一天也刷卡：刪假後補的是請假那位自己的出席', async () => {
    const everyone = () =>
      q<{ student_id: string; status: string }>(
        `select student_id, status::text from attendance_records where event_id = $1
          order by student_id = $2 desc`,
        [fx.pastEvent, fx.student],
      );
    // 兩張卡誰先讀到都一樣：一堂只補一筆，不能補成同學那筆
    for (const last of [fx.other, fx.student]) {
      const id = await leaveThenCard();
      await cardOn(fx.other);
      await q(
        'update daily_checkins set checked_in_by = checked_in_by where org_id = $1 and student_id = $2',
        [ctx.orgId, last],
      );
      expect(await impactOf(id)).toEqual({ clearCount: 0, restoreCount: 0, presentCount: 1 });
      await removeLeave();
      expect(await everyone()).toEqual([
        { student_id: fx.student, status: 'present' },
        { student_id: fx.other, status: 'present' },
      ]);
    }

    // 只有同學刷卡：請假那位沒來，不補
    const id = await leaveThenCard(false);
    await cardOn(fx.other);
    expect(await impactOf(id)).toEqual({ clearCount: 1, restoreCount: 0, presentCount: 0 });
    await removeLeave();
    expect(await everyone()).toEqual([{ student_id: fx.other, status: 'present' }]);
  });

  it('#3256 勾堂次請的假 → 刷卡 → 改成不請那堂：那堂出席，還請著的不動', async () => {
    await reset();
    const sessionOf = async (event: string) =>
      (await q<{ id: string }>('select id from sessions where event_id = $1', [event]))[0]!.id;
    const [past, later] = [await sessionOf(fx.pastEvent), await sessionOf(fx.event)];
    const send = (path: string, method: string, body: object) =>
      app.request(
        path,
        { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        env,
      );
    const created = await send('/api/leaves', 'POST', {
      studentId: fx.student,
      startDate: PAST,
      endDate: D,
      sessionIds: [past, later],
    });
    expect(created.status).toBe(201);
    await cardOn(fx.student);
    expect(await record(fx.pastEvent)).toMatchObject({ status: 'on_leave' });

    const [leave] = await leaves();
    const changed = await send(`/api/leaves/${leave!.id}`, 'PATCH', { sessionIds: [later] });
    expect(changed.status).toBe(200);
    expect(await record(fx.pastEvent)).toMatchObject({
      status: 'present',
      recorded_by_role: 'system',
    });
    expect(await record()).toMatchObject({ status: 'on_leave' });
    expect(await deducted()).toBe(1);
  });

  it('#3256 那堂下課後才刷的卡：刪假後不算出席；還沒下課的算（#3227）', async () => {
    const cardAt = (time: string) =>
      q('update daily_checkins set checked_in_at = $2::timestamptz where org_id = $1', [
        ctx.orgId,
        `${PAST}T${time}:00+08:00`,
      ]);
    let id = await leaveThenCard();
    await cardAt('19:00');
    expect(await impactOf(id)).toEqual({ clearCount: 1, restoreCount: 0, presentCount: 0 });
    await removeLeave();
    expect(await record(fx.pastEvent)).toBeNull();

    id = await leaveThenCard();
    await cardAt('18:59');
    expect(await impactOf(id)).toEqual({ clearCount: 0, restoreCount: 0, presentCount: 1 });
  });

  it('#3256 行政代刷時沒勾的那堂（#3318）：刪假後不補出席，預覽也不算', async () => {
    const id = await leaveThenCard();
    await q(
      `update daily_checkins set unticked_session_ids =
         (select array_agg(id) from sessions where event_id = $2) where org_id = $1`,
      [ctx.orgId, fx.pastEvent],
    );
    expect(await impactOf(id)).toEqual({ clearCount: 1, restoreCount: 0, presentCount: 0 });
    await removeLeave();
    expect(await record(fx.pastEvent)).toBeNull();
  });

  it('#3256 沒刷卡、或隨堂點名分校：刪假後沒有紀錄', async () => {
    let id = await leaveThenCard(false);
    expect(await impactOf(id)).toEqual({ clearCount: 1, restoreCount: 0, presentCount: 0 });
    await removeLeave();
    expect(await record(fx.pastEvent)).toBeNull();

    await q("update campuses set attendance_mode = 'per_session' where org_id = $1", [ctx.orgId]);
    try {
      id = await leaveThenCard();
      expect(await impactOf(id)).toEqual({ clearCount: 1, restoreCount: 0, presentCount: 0 });
      await removeLeave();
      expect(await record(fx.pastEvent)).toBeNull();
    } finally {
      await q("update campuses set attendance_mode = 'daily_checkin' where org_id = $1", [
        ctx.orgId,
      ]);
    }
  });

  it('#3256 補出席寫入失敗 → 500，假與請假紀錄都還在（同一筆交易）', async () => {
    const id = await leaveThenCard();
    await withAttendanceFailing('INSERT OR UPDATE', async () => {
      const res = await app.request(`/api/leaves/${id}?mode=full`, { method: 'DELETE' }, env);
      expect(res.status).toBe(500);
    });
    expect(await leaves()).toHaveLength(1);
    expect(await record(fx.pastEvent)).toMatchObject({ status: 'on_leave' });
  });

  it('#3228 已點名 absent → 請假 → 刪假：回到 absent；已點名但沒有紀錄的 → 回到沒有紀錄', async () => {
    await reset();
    await q('update events set attendance_taken_at = now() where id = $1', [fx.event]);
    await put('absent', 'teacher');
    expect((await post()).status).toBe(201);
    expect((await record())?.['status']).toBe('on_leave');
    await removeLeave();
    expect(await record()).toEqual(plain('absent', 'teacher'));

    await q('delete from attendance_records where org_id = $1', [ctx.orgId]);
    expect((await post()).status).toBe(201);
    expect((await record())?.['status']).toBe('on_leave');
    await removeLeave();
    expect(await record()).toBeNull();
  });

  it('#3228 同一堂被請假寫兩次：保留第一次的原值，不會把 on_leave 當原值', async () => {
    await reset();
    await put('absent', 'teacher');
    const write = () =>
      writeLeaveAttendance(pool!, {
        orgId: ctx.orgId,
        studentId: fx.student,
        recordedBy: ctx.userId,
        eventIds: [fx.event],
      });
    await write();
    await write();
    expect(await record()).toMatchObject({ status: 'on_leave', replaced_status: 'absent' });
  });

  it('#3228 撤出勤：算完之後那堂被改成有來 → 不動、回 0（交易裡再判一次）', async () => {
    await reset();
    expect((await post()).status).toBe(201);
    const [rec] = await onLeave();
    await q("update attendance_records set status = 'present' where id = $1", [rec!.id]);
    expect(await revertLeaveAttendance(pool!, ctx.orgId, fx.student, [rec!.id])).toBe(0);
    expect((await record())?.['status']).toBe('present');

    // 對照：還是 on_leave 就撤得掉 —— 不是永遠回 0
    await q("update attendance_records set status = 'on_leave' where id = $1", [rec!.id]);
    expect(await revertLeaveAttendance(pool!, ctx.orgId, fx.student, [rec!.id])).toBe(1);
    expect(await record()).toBeNull();
  });

  it.each([
    ['刷卡寫的 present → 記原值，刪假後回來', 'system', 'present'],
    ['人標的 present（取消「有來」）→ 不記，刪假後沒有紀錄', 'teacher', null],
  ])('#3228 批次點名補寫 on_leave：%s', async (_name, role, after) => {
    await reset();
    await leaveRowOnly(PAST);
    await put('present', role, fx.pastEvent);
    const res = await app.request(
      '/api/attendance/batch',
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          eventId: fx.pastEvent,
          updates: [{ studentId: fx.other, status: 'present' }],
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { updated: number }).updated).toBe(2);
    expect(await record(fx.pastEvent)).toMatchObject({
      status: 'on_leave',
      replaced_status: after,
    });
    await removeLeave();
    expect((await record(fx.pastEvent))?.['status'] ?? null).toBe(after);
  });

  it('#3228 批次點名重存：請假當下記的原值不會被洗掉', async () => {
    await reset();
    await put('absent', 'teacher', fx.pastEvent);
    await leaveRowOnly(PAST);
    await writeLeaveAttendance(pool!, {
      orgId: ctx.orgId,
      studentId: fx.student,
      recordedBy: ctx.userId,
      eventIds: [fx.pastEvent],
    });
    const res = await app.request(
      '/api/attendance/batch',
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          eventId: fx.pastEvent,
          updates: [{ studentId: fx.other, status: 'present' }],
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(await record(fx.pastEvent)).toMatchObject({
      status: 'on_leave',
      replaced_status: 'absent',
    });
  });

  it('#3228 報名轉在籍回補 on_leave：蓋掉的原值也記，刪假後回來', async () => {
    await reset();
    await put('absent', 'teacher');
    await leaveRowOnly(D);
    await syncLeaveAttendanceForEnrollment({
      supabase: createServiceClientFromEnv({
        SUPABASE_URL: URL!,
        SUPABASE_SECRET_KEY: KEY!,
      } as never) as never,
      orgId: ctx.orgId,
      studentId: fx.student,
      classId: fx.klass,
      effectiveFrom: '2026-11-01',
      effectiveTo: null,
      recordedBy: ctx.userId,
    });
    expect(await record()).toMatchObject({ status: 'on_leave', replaced_status: 'absent' });
    await removeLeave();
    expect(await record()).toEqual(plain('absent', 'teacher'));
  });

  // 兩種堂要分兩批 upsert：混成一批時 PostgREST 會把沒帶的 replaced_* 補成 NULL
  it('#3228 報名回補同時有假蓋假與蓋刷卡出席：假蓋假那堂的原值還在', async () => {
    await reset();
    await put('absent', 'teacher');
    await leaveRowOnly(D);
    await writeLeaveAttendance(pool!, {
      orgId: ctx.orgId,
      studentId: fx.student,
      recordedBy: ctx.userId,
      eventIds: [fx.event],
    });
    await leaveRowOnly(PAST);
    await put('present', 'system', fx.pastEvent);

    await syncLeaveAttendanceForEnrollment({
      supabase: createServiceClientFromEnv({
        SUPABASE_URL: URL!,
        SUPABASE_SECRET_KEY: KEY!,
      } as never) as never,
      orgId: ctx.orgId,
      studentId: fx.student,
      classId: fx.klass,
      effectiveFrom: '2026-11-01',
      effectiveTo: null,
      recordedBy: ctx.userId,
    });

    expect(await record()).toMatchObject({
      status: 'on_leave',
      replaced_status: 'absent',
      replaced_by: ctx.userId,
      replaced_by_role: 'teacher',
    });
    // 對照：同一次回補真的也寫了另一批
    expect(await record(fx.pastEvent)).toMatchObject({
      status: 'on_leave',
      replaced_status: 'present',
      replaced_by: null,
      replaced_by_role: 'system',
    });
  });
});
