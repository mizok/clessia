import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN, SEED_STAFF_USER } from '../test-utils/seed-borrow';

/**
 * #3472 安排補課的「老師與時段」（GET /api/sessions/teacher-availability）。對真的 Postgres 跑。
 *
 * 守四件事：看不到的分校不露班名與課堂 id（只有校名與時間）；停用的老師不列，原本那位例外；
 * 固定課表還沒產生成課堂的那天也算有課；別的分校的課也算有課。
 *
 * 本校「高一英文 A 班」11/11（三）19:00 停課，林老師教；要排到 11/18（三）。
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

const ctx = { orgId: '', userId: '', campusScope: null as string[] | null };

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
      set('campusScope', ctx.campusScope);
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

interface Busy {
  start: string;
  end: string;
  campusName: string;
  className: string | null;
  sessionId: string | null;
}
interface Body {
  targets: Array<{ sessionId: string; subjectName: string; teacherId: string | null }>;
  slotTimes: Array<{ campusId: string; times: string[] }>;
  teachers: Array<{ id: string; name: string; status: string; subjectIds: string[] }>;
  teacherBusy: Array<Busy & { teacherId: string }>;
  studentBusy: Array<Busy & { studentId: string }>;
  classBusy: Array<{ classId: string; start: string; status: string }>;
}

// scope-contract: GET /api/sessions/teacher-availability
run('老師與時段（#3472）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = {
    home: '',
    xindian: '',
    eng: '',
    klass: '',
    klassB: '',
    xdClass: '',
    lin: '',
    wang: '',
    chen: '',
    target: '',
    student: '',
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    const users = await q<{ user_id: string }>(
      `select distinct user_id from user_roles where role = 'teacher' and ${SEED_STAFF_USER} order by user_id limit 3`,
    );
    expect(users).toHaveLength(3);
    ctx.orgId = await one("insert into organizations (name) values ('c3472 老師與時段')", []);
    fx.eng = await one("insert into subjects (org_id, name) values ($1, '英文')", [ctx.orgId]);
    const math = await one("insert into subjects (org_id, name) values ($1, '數學')", [ctx.orgId]);
    fx.home = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.xindian = await one("insert into campuses (org_id, name) values ($1, '新店校')", [
      ctx.orgId,
    ]);
    const engCourse = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '英文', $3)",
      [ctx.orgId, fx.home, fx.eng],
    );
    const mathCourse = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.xindian, math],
    );
    const klass = (campus: string, course: string, name: string, through: string | null) =>
      one(
        `insert into classes (org_id, campus_id, course_id, name, sessions_through)
         values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, campus, course, name, through],
      );
    fx.klass = await klass(fx.home, engCourse, '高一英文 A 班', '2026-12-31');
    // B 班的課只排到 11/10：11/18 那堂還沒產生，但固定課表說林老師 17:00 有課
    fx.klassB = await klass(fx.home, engCourse, '高一英文 B 班', '2026-11-10');
    fx.xdClass = await klass(fx.xindian, mathCourse, '國二數學', '2026-12-31');

    const staff = (i: number, name: string) =>
      one('insert into staff (org_id, user_id, display_name) values ($1, $2, $3)', [
        ctx.orgId,
        users[i]!.user_id,
        name,
      ]);
    fx.lin = await staff(0, '林老師');
    fx.wang = await staff(1, '王老師');
    fx.chen = await staff(2, '陳老師');
    for (const t of [fx.lin, fx.wang, fx.chen]) {
      await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [t, fx.home]);
      await q('insert into staff_subjects (staff_id, subject_id) values ($1, $2)', [t, fx.eng]);
    }
    await q(
      // effective_from 預設是今天，要往前設
      `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from)
       values ($1, 3, '17:00', '18:30', $2, '2026-09-01'), ($3, 3, '19:00', '20:30', $2, '2026-09-01'),
              -- 星期五的固定課表：11/18（三）的平常開課時間不能有它
              ($1, 5, '13:00', '14:30', $2, '2026-09-01')`,
      [fx.klassB, fx.lin, fx.klass],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const session = (
    klass: string,
    date: string,
    start: string,
    end: string,
    teacher: string,
    status = 'scheduled',
  ) =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, teacher_id)
       values ($1, $2, $3, $4, $5, $6, 'assigned', $7)`,
      [ctx.orgId, klass, date, start, end, status, teacher],
    );

  const clear = async () => {
    for (const sql of [
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from sessions where org_id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
    await q("update staff set status = 'active' where org_id = $1", [ctx.orgId]);
  };

  beforeEach(async () => {
    ctx.campusScope = null;
    await clear();
    fx.target = await session(fx.klass, '2026-11-11', '19:00', '20:30', fx.lin, 'cancelled');
    // 王老師 11/18 19:00 在新店校教國二數學
    await session(fx.xdClass, '2026-11-18', '19:00', '20:00', fx.wang);
    // 小明同時上 A 班與新店的國二數學
    fx.student = await one("insert into students (org_id, name, grade) values ($1, '小明', 'S1')", [
      ctx.orgId,
    ]);
    for (const c of [fx.klass, fx.xdClass]) {
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 3000, '2026-09-01')`,
        [ctx.orgId, c, fx.student],
      );
    }
  });

  afterAll(async () => {
    if (ctx.orgId) {
      await clear();
      await q(
        'delete from schedules where class_id in (select id from classes where org_id = $1)',
        [ctx.orgId],
      );
      await q(
        'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
        [ctx.orgId],
      );
      await q(
        'delete from staff_subjects where staff_id in (select id from staff where org_id = $1)',
        [ctx.orgId],
      );
      for (const t of ['staff', 'classes', 'courses', 'subjects', 'campuses']) {
        await q(`delete from ${t} where org_id = $1`, [ctx.orgId]);
      }
      await q('delete from organizations where id = $1', [ctx.orgId]);
    }
    await pool!.end();
  });

  const get = async (ids: string[] = [fx.target], date = '2026-11-18') =>
    app.request(
      `/api/sessions/teacher-availability?date=${date}&sessionIds=${ids.join(',')}`,
      {},
      env,
    );

  it('別的分校的課算有課；看得到全部分校的人看得到班名', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(body.targets[0]).toMatchObject({ subjectName: '英文', teacherId: fx.lin });
    expect(body.teacherBusy.find((b) => b.teacherId === fx.wang)).toMatchObject({
      start: '19:00',
      end: '20:00',
      campusName: '新店校',
      className: '國二數學',
    });
  });

  it('受限管理員：別校的課只有校名與時間，不露班名、課堂 id（老師與學生都是）', async () => {
    ctx.campusScope = [fx.home];
    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    const wang = body.teacherBusy.find((b) => b.teacherId === fx.wang)!;
    expect(wang).toMatchObject({
      start: '19:00',
      campusName: '新店校',
      className: null,
      sessionId: null,
    });
    const kid = body.studentBusy.find((b) => b.studentId === fx.student)!;
    expect(kid).toMatchObject({
      start: '19:00',
      campusName: '新店校',
      className: null,
      sessionId: null,
    });
    expect(JSON.stringify(body)).not.toContain('國二數學');
  });

  it('一堂看得到、一堂在範圍外，混著查也是 404（不能只回看得到的那堂）', async () => {
    const away = await session(fx.xdClass, '2026-11-11', '19:00', '20:00', fx.wang, 'cancelled');
    expect((await get([fx.target, away])).status).toBe(200);
    ctx.campusScope = [fx.home];
    expect((await get([fx.target, away])).status).toBe(404);
  });

  it('停課的課不算老師有課', async () => {
    await session(fx.klassB, '2026-11-18', '21:00', '22:00', fx.wang, 'cancelled');
    const body = (await (await get()).json()) as Body;
    expect(body.teacherBusy.filter((b) => b.teacherId === fx.wang).map((b) => b.start)).toEqual([
      '19:00',
    ]);
  });

  it('看不到那堂停課的分校、空範圍＝404', async () => {
    ctx.campusScope = [fx.xindian];
    expect((await get()).status).toBe(404);
    ctx.campusScope = [];
    expect((await get()).status).toBe(404);
  });

  it('固定課表還沒產生成課堂的那天也算有課（課只排到 11/10）', async () => {
    // B 班另有一段還沒排老師的固定課表：不能變成 teacherId 是 null 的一列
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from)
       values ($1, 3, '15:00', '16:00', null, '2026-09-01')`,
      [fx.klassB],
    );
    const body = (await (await get()).json()) as Body;
    expect(body.teacherBusy).toContainEqual(
      expect.objectContaining({
        teacherId: fx.lin,
        start: '17:00',
        end: '18:30',
        className: '高一英文 B 班',
      }),
    );
    // A 班課排到 12/31：11/18 沒有產生的課＝刻意不上，不算
    expect(body.teacherBusy.filter((b) => b.teacherId === fx.lin)).toHaveLength(1);
    expect(body.teacherBusy.every((b) => typeof b.teacherId === 'string')).toBe(true);
    await q("delete from schedules where class_id = $1 and start_time = '15:00'", [fx.klassB]);
  });

  it('停用的老師不列；原本那位就算停用也列（畫面寫「林老師已停用」）', async () => {
    await q("update staff set status = 'inactive' where id = any($1::uuid[])", [[fx.lin, fx.chen]]);
    const body = (await (await get()).json()) as Body;
    const ids = body.teachers.map((t) => t.id);
    expect(ids).toContain(fx.lin);
    expect(ids).not.toContain(fx.chen);
    expect(body.teachers.find((t) => t.id === fx.lin)).toMatchObject({ status: 'inactive' });
  });

  it('那班那天的其他堂（含停課的）放在 classBusy；分校平常開課時間照那天星期幾', async () => {
    await session(fx.klass, '2026-11-18', '19:00', '20:30', fx.lin, 'cancelled');
    const body = (await (await get()).json()) as Body;
    expect(body.classBusy).toEqual([
      expect.objectContaining({ classId: fx.klass, start: '19:00', status: 'cancelled' }),
    ]);
    expect(body.slotTimes).toEqual([{ campusId: fx.home, times: ['17:00', '19:00'] }]);
  });

  // #3556 代課視窗：排的就是那堂自己的日期。名單上鎖住的，要跟按下送出時後端擋的是同一位
  it('代課（單堂、同一天）：自己那堂不算撞；受限的人看得到老師在別校有課，送出也擋；停用的不列', async () => {
    const day = '2026-11-18';
    const own = await session(fx.klass, day, '19:00', '20:30', fx.lin);
    await q("update staff set status = 'inactive' where id = $1", [fx.chen]);
    ctx.campusScope = [fx.home];
    const body = (await (await get([own], day)).json()) as Body;
    expect(body.teachers.map((t) => t.id).sort()).toEqual([fx.lin, fx.wang].sort());
    expect(body.teacherBusy.filter((b) => b.start === '19:00')).toEqual([
      expect.objectContaining({ teacherId: fx.wang, className: null, sessionId: null }),
    ]);
    const res = await app.request(
      `/api/sessions/${own}/substitute`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ substituteTeacherId: fx.wang }),
      },
      env,
    );
    expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([
      409,
      'TEACHER_CONFLICT',
    ]);
  });

  it('課堂 id 格式不對回 400', async () => {
    const res = await app.request(
      '/api/sessions/teacher-availability?date=2026-11-18&sessionIds=abc',
      {},
      env,
    );
    expect(res.status).toBe(400);
  });
});
