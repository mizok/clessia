import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  cancelScheduledModeInTx,
  fillAfterSwitch,
  loadAttendanceModeState,
  switchAttendanceModeInTx,
  type SwitchResult,
} from '../lib/attendance-mode-switch';
import { DAILY_SESSION_SQL, USES_CARDS_SQL, dayModeSql } from '../lib/attendance-mode';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * 分校切換點名方式、預約、取消（#3492、#3493，擁有者定案⑬），對真 DB 跑。
 * 重點：以前扣的堂數不變；兩個方向都能約下個月 1 號；過了那一刻才按的不能變成別的結果。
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

const ctx = {
  orgId: '',
  userId: '',
  children: null as string[] | null,
  permissions: [...PERMISSIONS] as string[],
  scope: null as string[] | null,
};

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
      const role = ctx.children ? 'parent' : 'admin';
      const db = {
        query: pool!.query.bind(pool),
        connect: pool!.connect.bind(pool),
        end: async () => undefined,
      };
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', [role]);
      set('permissions', ctx.permissions);
      set('activeRole', role);
      set('studentScope', ctx.children);
      set('childDb', createChildDb(supabase as never, ctx.children, ctx.orgId, db as never));
      set('campusScope', ctx.scope);
      set('auth', { pool: db });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('分校切換點名方式（#3493）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', klass: '', kid: '', mate: '', enrollment: '' };
  const DAILY = '{("2000-01-01 00:00+08",)}';
  const today = getCurrentTaipeiDateString();
  /** 上個月的日子：本月沒有紀錄才能當天切 */
  const past = addDaysToDateString(`${today.slice(0, 7)}-01`, -5);

  const setPeriods = (periods: string) =>
    q('update campuses set card_periods = $2 where id = $1', [fx.campus, periods]);
  const periods = async () =>
    (
      await q<{ p: string }>('select card_periods::text as p from campuses where id = $1', [
        fx.campus,
      ])
    )[0]!.p;

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3493 契約：切換點名方式')",
      [],
    );
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '堂數班')",
      [ctx.orgId, fx.campus, course],
    );
    for (const key of ['kid', 'mate'] as const) {
      fx[key] = await one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
        ctx.orgId,
        key,
      ]);
      const enrollment = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
         values ($1, $2, $3, 'active', 'session_pack', '2026-01-01')`,
        [ctx.orgId, fx.klass, fx[key]],
      );
      if (key === 'kid') fx.enrollment = enrollment;
    }
    await q(
      'insert into session_packs (org_id, enrollment_id, purchased_count) values ($1, $2, 10)',
      [ctx.orgId, fx.enrollment],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of [
      'attendance_records',
      'daily_checkins',
      'leave_requests',
      'checkin_cards',
      'sessions',
      'events',
      'audit_logs',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  };
  beforeEach(async () => {
    await clear();
    ctx.permissions = [...PERMISSIONS];
    ctx.scope = null;
    await setPeriods(DAILY);
  });
  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'session_packs',
      'enrollments',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const base = () => `/api/campuses/${fx.campus}/attendance-mode`;
  const change = (mode: string, from: string) => call('POST', base(), { mode, from });
  const cancel = (mode: string) => call('DELETE', `${base()}/scheduled?mode=${mode}`);
  const addSession = (date: string, start = '18:00', end = '19:30') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, $4, $5, 'scheduled', 'unassigned')`,
      [ctx.orgId, fx.klass, date, start, end],
    );
  const scan = (student: string, date: string, at: string) =>
    q(
      `insert into daily_checkins (org_id, student_id, campus_id, checkin_date, checked_in_at, source)
       values ($1, $2, $3, $4, $5, 'scan')`,
      [ctx.orgId, student, fx.campus, date, at],
    );
  const deducted = async () =>
    (await call('GET', `/api/session-packs?enrollmentId=${fx.enrollment}`)).body['summary']
      .deducted as number;

  /** 在交易裡指定「現在幾點」跑一串動作，跑完整個退回 */
  const at = async <T>(fn: (db: PoolClient) => Promise<T>): Promise<T> => {
    const db = await pool!.connect();
    try {
      await db.query('begin');
      return await fn(db);
    } finally {
      await db.query('rollback');
      db.release();
    }
  };
  const ids = () => ({ orgId: ctx.orgId, campusId: fx.campus });
  const outcome = (r: SwitchResult) =>
    r.error ?? { changed: r.changed, mode: r.after.mode, scheduled: r.after.scheduled };

  describe('以前扣的堂數不變', () => {
    it('刷卡 → 隨堂 → 刷卡：沒刷卡的那堂一直是缺席扣一堂；切換不寫出勤紀錄', async () => {
      await addSession(past);
      await scan(fx.mate, past, `${past}T17:50:00+08:00`);
      expect(await deducted()).toBe(1);
      const records = () =>
        q<{ n: number }>('select count(*)::int n from attendance_records where org_id = $1', [
          ctx.orgId,
        ]);
      const before = await records();
      // 建 event、讀堂數都可能補出勤；這裡只看切換
      for (const mode of ['per_session', 'daily_checkin']) {
        expect(await change(mode, 'now')).toMatchObject({ status: 200, body: { data: { mode } } });
        expect(await deducted()).toBe(1);
      }
      expect(await records()).toEqual(before);
    });

    it('中午改回隨堂：早上那堂的缺席照扣，晚上那堂要點名才算', async () => {
      await addSession(past, '09:00', '10:00');
      await addSession(past);
      await scan(fx.mate, past, `${past}T08:50:00+08:00`);
      expect(await deducted()).toBe(2);
      await setPeriods(`{("2000-01-01 00:00+08","${past} 12:00+08"]}`);
      expect(await deducted()).toBe(1);
    });

    it('隨堂 → 刷卡：以前沒點名、那天剛好有人刷過卡的課，不會變成缺席，也還在未點名清單', async () => {
      await setPeriods('{}');
      await addSession(past);
      await scan(fx.mate, past, `${past}T17:50:00+08:00`);
      const untaken = async () =>
        (
          await call(
            'GET',
            `/api/attendance/sessions?attendanceTaken=false&endedOnly=true&dateFrom=${past}&dateTo=${past}`,
          )
        ).body['meta'].total;
      expect([await deducted(), await untaken()]).toEqual([0, 1]);
      expect((await change('daily_checkin', 'now')).status).toBe(200);
      expect([await deducted(), await untaken()]).toEqual([0, 1]);
    });

    it('先請假、切回隨堂、再撤假：沒刷卡的那堂照扣', async () => {
      await addSession(past);
      await scan(fx.mate, past, `${past}T17:50:00+08:00`);
      const leave = await one(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by_role, submitted_by)
         values ($1, $2, $3, $3, 'admin', $4)`,
        [ctx.orgId, fx.kid, past, ctx.userId],
      );
      expect(await deducted()).toBe(0);
      expect((await change('per_session', 'now')).status).toBe(200);
      await q('delete from leave_requests where id = $1', [leave]);
      expect(await deducted()).toBe(1);
    });

    it('刷卡時期停的課，切回隨堂後復課：那天刷過卡的人補回出席', async () => {
      const session = await addSession(past);
      await q("update sessions set status = 'cancelled' where id = $1", [session]);
      await scan(fx.kid, past, `${past}T17:50:00+08:00`);
      expect((await change('per_session', 'now')).status).toBe(200);
      expect(
        (
          await call('PATCH', '/api/sessions/batch-uncancel', {
            sessionIds: [session],
            dryRun: false,
          })
        ).status,
      ).toBe(200);
      expect(
        await q(
          "select student_id from attendance_records where org_id = $1 and status = 'present'",
          [ctx.orgId],
        ),
      ).toEqual([{ student_id: fx.kid }]);
    });
  });

  describe('預約與取消', () => {
    const NOON = '2026-12-10 12:00+08';

    it.each([
      ['daily_checkin', DAILY, 'per_session'],
      ['per_session', '{}', 'daily_checkin'],
    ] as const)(
      '現在 %s：約下個月 1 號，到之前照舊、到了自動換；取消後恢復原樣',
      async (now, start, mode) => {
        await setPeriods(start);
        await at(async (db) => {
          const read = async (time: string) =>
            (await loadAttendanceModeState(db, ctx.orgId, fx.campus, time))!.mode;
          const raw = async () =>
            (await db.query('select card_periods::text p from campuses where id = $1', [fx.campus]))
              .rows[0].p as string;
          const original = await raw();
          const booked = { changed: true, mode: now, scheduled: { mode, from: '2027-01-01' } };
          const book = () =>
            switchAttendanceModeInTx(db, { ...ids(), mode, from: '2027-01-01', at: NOON });
          expect(outcome(await book())).toEqual(booked);
          // 再按一次：結果一樣，不算有改
          expect(outcome(await book())).toEqual({ ...booked, changed: false });
          // 剛好那一刻還是舊的（左開右閉），下一刻才換
          expect(await read('2027-01-01 00:00+08')).toBe(now);
          expect(await read('2027-01-01 00:01+08')).toBe(mode);

          const undo = (time: string) => cancelScheduledModeInTx(db, { ...ids(), mode, at: time });
          // 過了時刻才按取消：不動
          const booking = await raw();
          expect(outcome(await undo('2027-01-01 00:01+08'))).toBe('ALREADY_STARTED');
          expect(await raw()).toBe(booking);
          expect(outcome(await undo(NOON))).toEqual({ changed: true, mode: now, scheduled: null });
          expect(await raw()).toBe(original);
          expect(outcome(await undo(NOON))).toMatchObject({ changed: false });
        });
      },
    );

    it('約 1/1 切換：12/31 整天算舊的、1/1 整天算新的；兩個方向都是。沒寫下課時間當 24:00', async () => {
      const read = async (periods: string, date: string) =>
        (
          await q<Record<string, unknown>>(
            `select ${dayModeSql('$2::date')} as day, ${DAILY_SESSION_SQL} as session
               from (select $1::tstzmultirange as card_periods) ca,
                    (select $2::date as session_date, null::time as end_time) s`,
            [periods, date],
          )
        )[0];
      const daily = { day: 'daily_checkin', session: true };
      const per = { day: 'per_session', session: false };
      const until = '{("2000-01-01 00:00+08","2027-01-01 00:00+08"]}';
      const since = '{("2027-01-01 00:00+08",)}';
      expect(await read(until, '2026-12-31')).toEqual(daily);
      expect(await read(until, '2027-01-01')).toEqual(per);
      expect(await read(since, '2026-12-31')).toEqual(per);
      expect(await read(since, '2027-01-01')).toEqual(daily);
      // 切換可以在任何一刻：23:59 之後切的，24:00 才下課的課照新的
      expect(await read('{("2027-01-01 23:59:30+08",)}', '2027-01-01')).toEqual(daily);
    });

    it('要不要發卡：約好改刷卡的先發；約好改隨堂的到期前照發、到期後不發', async () => {
      const uses = async (periods: string) =>
        (
          await q<{ uses: boolean }>(
            `select ${USES_CARDS_SQL} as uses from (select $1::tstzmultirange as card_periods) ca`,
            [periods],
          )
        )[0]!.uses;
      expect(await uses('{}')).toBe(false);
      expect(await uses('{("2099-01-01 00:00+08",)}')).toBe(true);
      expect(await uses('{("2000-01-01 00:00+08","2099-01-01 00:00+08"]}')).toBe(true);
      expect(await uses('{("2000-01-01 00:00+08","2026-01-01 00:00+08"]}')).toBe(false);
    });

    it('有預約時改成「現在」：原本的預約被取代；想維持現在這種要先取消', async () => {
      await at(async (db) => {
        const go = (mode: 'per_session' | 'daily_checkin', from: string) =>
          switchAttendanceModeInTx(db, { ...ids(), mode, from, at: NOON }).then(outcome);
        await go('per_session', '2027-01-01');
        expect(await go('daily_checkin', 'now')).toBe('STALE');
        expect(await go('per_session', 'now')).toEqual({
          changed: true,
          mode: 'per_session',
          scheduled: null,
        });
      });
    });

    it('隨堂已約刷卡、改成現在就刷卡：預約那段併進去，不留兩段', async () => {
      await setPeriods('{}');
      await at(async (db) => {
        for (const from of ['2027-01-01', 'now']) {
          await switchAttendanceModeInTx(db, { ...ids(), mode: 'daily_checkin', from, at: NOON });
        }
        const { rows } = await db.query(
          `select card_periods = tstzmultirange(tstzrange($2::timestamptz, null, '()')) as ok
             from campuses where id = $1`,
          [fx.campus, NOON],
        );
        expect(rows[0].ok).toBe(true);
      });
    });

    it('跨月才按：畫面寫 1/1、已經是 1 月 → 擋下，不會約成 2/1；台北 1/1 早上（UTC 還是 12/31）算 1 月', async () => {
      await at(async (db) => {
        const morning = '2027-01-01 07:00+08';
        const go = (from: string) =>
          switchAttendanceModeInTx(db, { ...ids(), mode: 'per_session', from, at: morning });
        expect(outcome(await go('2027-01-01'))).toBe('STALE');
        expect(outcome(await go('2027-02-01'))).toMatchObject({
          scheduled: { mode: 'per_session', from: '2027-02-01' },
        });
        expect(await loadAttendanceModeState(db, ctx.orgId, fx.campus, morning)).toMatchObject({
          today: '2027-01-01',
          nextMonth: '2027-02-01',
        });
      });
    });

    it('已經是刷卡又約「下個月改刷卡」→ 跟畫面對不上，擋下', async () => {
      await at(async (db) => {
        expect(
          outcome(
            await switchAttendanceModeInTx(db, {
              ...ids(),
              mode: 'daily_checkin',
              from: '2027-01-01',
              at: NOON,
            }),
          ),
        ).toBe('STALE');
      });
    });

    it('本月有紀錄：不能當天切，照樣能約下個月 1 號；改分校電話不影響預約', async () => {
      await scan(fx.mate, today, `${today}T00:01:00+08:00`);
      const state = (await call('GET', base())).body['data'];
      expect(state).toMatchObject({ mode: 'daily_checkin', locked: true, scheduled: null });
      expect(await change('per_session', 'now')).toMatchObject({
        status: 409,
        body: { code: 'ATTENDANCE_MODE_LOCKED' },
      });
      expect(await periods()).toContain(',)');
      expect((await change('per_session', state.nextMonth)).status).toBe(200);
      const booked = await periods();
      expect(
        (
          await call('PUT', `/api/campuses/${fx.campus}`, {
            phone: '02-1',
            attendanceMode: 'per_session',
          })
        ).status,
      ).toBe(200);
      expect(await periods()).toBe(booked);
      expect((await cancel('per_session')).body['data']).toMatchObject({ scheduled: null });
      expect((await cancel('daily_checkin')).body['code']).toBe('ATTENDANCE_MODE_STARTED');
    });

    it('稽核：真的改到才記一筆，重複按不記', async () => {
      // 稽核是回應之後才寫，前一題的可能這時才到：用專屬的分校名稱只認自己的
      const NAME = '稽核這題的分校';
      await q('update campuses set name = $2 where id = $1', [fx.campus, NAME]);
      const audits = () =>
        q<{ details: Record<string, any> }>(
          'select details from audit_logs where org_id = $1 and resource_name = $2',
          [ctx.orgId, NAME],
        );
      await change('per_session', 'now');
      await vi.waitFor(async () => expect(await audits()).toHaveLength(1));
      expect((await audits())[0]!.details).toMatchObject({
        from: { attendance_mode: 'daily_checkin' },
        to: { attendance_mode: 'per_session', scheduled_attendance_mode: null },
      });
      expect((await change('per_session', 'now')).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await audits()).toHaveLength(1);
    });
  });

  // scope-contract: GET /api/campuses/:id/attendance-mode
  // scope-contract: POST /api/campuses/:id/attendance-mode
  // scope-contract: DELETE /api/campuses/:id/attendance-mode/scheduled
  it('權限、分校範圍、別的機構：讀寫都擋，資料不變', async () => {
    const before = await periods();
    const all = async () => [
      (await call('GET', base())).status,
      (await change('per_session', 'now')).status,
      (await cancel('per_session')).status,
    ];
    ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_org_settings');
    expect(await all()).toEqual([403, 403, 403]);
    ctx.permissions = [...PERMISSIONS];
    // 只管別校、一校都不管：都擋；只管這一校：看得到
    for (const scope of [['00000000-0000-4000-8000-000000000001'], []]) {
      ctx.scope = scope;
      expect(await all()).toEqual([403, 403, 403]);
    }
    ctx.scope = [fx.campus];
    expect((await call('GET', base())).status).toBe(200);
    ctx.scope = null;
    const mine = ctx.orgId;
    const stranger = await one(
      "insert into organizations (name) values ('#3493 契約：別的機構')",
      [],
    );
    try {
      ctx.orgId = stranger;
      expect(await all()).toEqual([404, 404, 404]);
    } finally {
      ctx.orgId = mine;
      await q('delete from organizations where id = $1', [stranger]);
    }
    expect(await periods()).toBe(before);
  });

  it('還沒有卡的人數＝名冊「沒有卡」那份名單；今天還沒下課的堂數不含停課', async () => {
    await q(
      `insert into checkin_cards (org_id, student_id, code) values ($1, $2, 'CK1-' || upper(substr(md5(random()::text), 1, 16)))`,
      [ctx.orgId, fx.mate],
    );
    await addSession(today, '00:00', '00:01');
    await addSession(today, '00:01', '23:59');
    const off = await addSession(today, '00:02', '23:59');
    await q("update sessions set status = 'cancelled' where id = $1", [off]);
    const { data } = (await call('GET', base())).body;
    const list = await call(
      'GET',
      `/api/students?withoutCard=true&isActive=true&campusIds=${fx.campus}`,
    );
    expect(data).toMatchObject({ withoutCard: 1, remainingToday: 1 });
    expect(list.body['meta'].total).toBe(1);
  });

  it('切成刷卡那一刻剛好有人刷卡、只記到班：補上今天還沒下課那堂的出席', async () => {
    await addSession(today, '00:01', '23:59');
    await scan(fx.kid, today, `${today}T00:00:30+08:00`);
    const supabase = createServiceClientFromEnv({
      SUPABASE_URL: URL!,
      SUPABASE_SECRET_KEY: KEY!,
    } as never);
    expect(await fillAfterSwitch(pool!, supabase, ctx.orgId, fx.campus)).toBe(true);
    expect(
      await q('select student_id, status from attendance_records where org_id = $1', [ctx.orgId]),
    ).toEqual([{ student_id: fx.kid, status: 'present' }]);
  });
});
