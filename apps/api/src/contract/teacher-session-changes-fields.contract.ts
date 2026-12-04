import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { createServiceClientFromEnv } from '../lib/supabase';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { SEED_STAFF_USER } from '../test-utils/seed-borrow';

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
      set('roles', ['teacher']);
      set('permissions', []);
      set('activeRole', 'teacher');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', null);
      set('auth', { pool: { query: pool!.query.bind(pool), end: async () => {} } });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const shift = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * 老師課務異動的新欄位（老師課表重做 ⑥），對真的本機 PG 跑（SQL 在 pg，替身量不到）。
 * 我＝A，現任 K 班。代課方向看「這堂原本是誰的」（第一筆代課列的原老師）與「現在誰上」。
 */
run('老師課務異動：代課方向、交給誰、調出區間、原時段、補課（課表重做 ⑥）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const TODAY = getCurrentTaipeiDateString();
  const FROM = shift(TODAY, -6);
  const user = { A: '', B: '', C: '' };
  const st = { A: '', B: '', C: '', X: '', Y: '' };
  const s = {
    reassigned: '',
    ab: '',
    abc: '',
    aba: '',
    xy: '',
    ended: '',
    moved: '',
    timed: '',
    makeup: '',
  };

  beforeAll(async () => {
    const users = await q<{ user_id: string }>(
      `select distinct user_id from user_roles where role = 'teacher' and ${SEED_STAFF_USER} order by user_id limit 5`,
    );
    const ids = users.map((u) => u.user_id);
    [user.A, user.B, user.C] = ids as [string, string, string];
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('課表重做 ⑥ 契約：異動欄位') returning id",
      )
    )[0]!.id;
    const one = async (sql: string, values: unknown[]) =>
      (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
    const campus = await one("insert into campuses (org_id, name) values ($1, 'c')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus, subject],
    );
    const klass = (name: string) =>
      one('insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)', [
        ctx.orgId,
        campus,
        course,
        name,
      ]);
    const [K, P] = [await klass('K'), await klass('P 任期早就結束')];
    for (const [k, name, i] of [
      ['A', '甲', 0],
      ['B', '乙', 1],
      ['C', '丙', 2],
      ['X', '戊', 3],
      ['Y', '己', 4],
    ] as const) {
      st[k] = await one('insert into staff (org_id, user_id, display_name) values ($1, $2, $3)', [
        ctx.orgId,
        ids[i],
        name,
      ]);
    }
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from, effective_to)
       values ($1, 1, '18:00', '19:00', $2, $3, null), ($4, 1, '18:00', '19:00', $2, $3, $5)`,
      [K, st.A, shift(TODAY, -200), P, shift(TODAY, -100)],
    );
    let hour = 8;
    const session = (classId: string, date: string, teacher: string, makeupFor?: string) =>
      one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, teacher_id, makeup_for_session_id)
         values ($1, $2, $3, make_time($5, 0, 0), make_time($5, 50, 0), 'scheduled', 'assigned', $4, $6)`,
        [ctx.orgId, classId, date, teacher, hour++, makeupFor ?? null],
      );
    let seq = 0;
    const sub = (sessionId: string, from: string, fromName: string, to: string) =>
      q(
        `insert into schedule_changes (org_id, session_id, change_type, original_teacher_id, original_teacher_name, substitute_teacher_id, created_at)
         values ($1, $2, 'substitute', $3, $4, $5, now() + make_interval(secs => $6))`,
        [ctx.orgId, sessionId, from, fromName, to, seq++],
      );
    const D = shift(TODAY, -2);
    s.ab = await session(K, D, st.B);
    await sub(s.ab, st.A, '甲', st.B);
    s.abc = await session(K, D, st.C);
    await sub(s.abc, st.A, '甲', st.B);
    await sub(s.abc, st.B, '乙', st.C);
    // 代課給乙之後，行政又把這堂直接改派給丙（不經代課）：交給「現在的」丙，不是 substitute_teacher_id 的乙
    s.reassigned = await session(K, D, st.C);
    await sub(s.reassigned, st.A, '甲', st.B);
    s.aba = await session(K, D, st.A);
    await sub(s.aba, st.A, '甲', st.B);
    await sub(s.aba, st.B, '乙', st.A);
    s.xy = await session(K, D, st.Y);
    await sub(s.xy, st.X, '戊', st.Y);
    s.ended = await session(P, D, st.B);
    await sub(s.ended, st.A, '甲', st.B);
    // 調出區間：現在在 14 天後，原本在區間內
    s.moved = await session(K, shift(TODAY, 14), st.A);
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, original_session_date, original_start_time, original_end_time, new_session_date)
       values ($1, $2, 'reschedule', $3, '18:00', '19:00', $4)`,
      [ctx.orgId, s.moved, D, shift(TODAY, 14)],
    );
    s.timed = await session(K, D, st.A);
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, original_start_time, original_end_time)
       values ($1, $2, 'time_change', '18:00', '19:00')`,
      [ctx.orgId, s.timed],
    );
    s.makeup = await session(K, shift(TODAY, -1), st.A, s.timed);
    await q(
      "insert into schedule_changes (org_id, session_id, change_type) values ($1, $2, 'makeup')",
      [ctx.orgId, s.makeup],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from schedule_changes where org_id = $1',
      'update sessions set makeup_for_session_id = null where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from schedules where class_id in (select id from classes where org_id = $1)',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from staff where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 120_000);

  type Row = {
    sessionId: string;
    changeType: string;
    sessionStartTime: string | null;
    sessionEndTime: string | null;
    substituteDirection: 'in' | 'out' | null;
    handedTo: string | null;
    originalTeacherName: string | null;
    fromDate: string | null;
    fromStartTime: string | null;
    fromEndTime: string | null;
    makeupForDate: string | null;
  };
  const as = async (who: 'A' | 'B' | 'C') => {
    ctx.userId = user[who];
    const res = await app.request(
      `/api/teacher/session-changes?from=${FROM}&to=${TODAY}&pageSize=100`,
      {},
      env,
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Row[] }).data;
  };
  const of = (rows: Row[], id: string) => rows.filter((r) => r.sessionId === id);

  it('A→B：A 看到 out、交給乙；B 看到 in、代甲', async () => {
    const [a] = of(await as('A'), s.ab);
    expect(a).toMatchObject({ substituteDirection: 'out', handedTo: '乙' });
    const [b] = of(await as('B'), s.ab);
    expect(b).toMatchObject({ substituteDirection: 'in', originalTeacherName: '甲' });
  });

  it('A→B→C：交給「現在的」丙、只有最新那列帶值；C 看到代甲', async () => {
    const rows = of(await as('A'), s.abc);
    expect(rows.map((r) => r.substituteDirection)).toEqual(['out', 'out']);
    expect(rows.map((r) => r.handedTo)).toEqual(['丙', null]);
    const c = of(await as('C'), s.abc);
    expect(c.every((r) => r.substituteDirection === 'in' && r.originalTeacherName === '甲')).toBe(
      true,
    );
  });

  it('代課後又被直接改派：交給現在的上課老師', async () => {
    const [r] = of(await as('A'), s.reassigned);
    expect(r).toMatchObject({ substituteDirection: 'out', handedTo: '丙' });
  });

  it('A→B→A 回到自己手上：方向都是 null', async () => {
    expect(of(await as('A'), s.aba).map((r) => r.substituteDirection)).toEqual([null, null]);
  });

  it('同班別位老師之間（戊→己）：A 看得到但方向 null', async () => {
    expect(of(await as('A'), s.xy).map((r) => r.substituteDirection)).toEqual([null]);
  });

  it('任期早就結束的班：A 仍看得到自己交出去的那堂', async () => {
    const [r] = of(await as('A'), s.ended);
    expect(r).toMatchObject({ substituteDirection: 'out', handedTo: '乙' });
  });

  it('調出區間：現在在區間外、原日期在區間內 → 看得到，帶原日期與原時段', async () => {
    const [r] = of(await as('A'), s.moved);
    expect(r).toMatchObject({
      changeType: 'reschedule',
      fromDate: shift(TODAY, -2),
      fromStartTime: '18:00',
      fromEndTime: '19:00',
    });
  });

  it('改時間帶原時段、不帶原日期；課堂起訖有值；補課帶補哪天', async () => {
    const [t] = of(await as('A'), s.timed);
    expect(t).toMatchObject({ fromDate: null, fromStartTime: '18:00', fromEndTime: '19:00' });
    expect(t!.sessionStartTime).toMatch(/^\d{2}:\d{2}$/);
    expect(t!.sessionEndTime).toMatch(/^\d{2}:50$/);
    const [m] = of(await as('A'), s.makeup);
    expect(m).toMatchObject({ makeupForDate: shift(TODAY, -2) });
  });
});
