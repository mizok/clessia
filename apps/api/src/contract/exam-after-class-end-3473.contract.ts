import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { endFinishedClasses } from '../lib/class-auto-end';
import { applyClassEnd } from '../lib/class-end';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN, SEED_STAFF_USER } from '../test-utils/seed-borrow';

/**
 * **#3473 班結束後補課那天有考試：考試名單認補課名單**，對真的本機 DB 跑。
 *
 * 看人不看班：那天報名還有效的照舊；跟著班結束、考試在他結束日之後的，補課名單上有他才算。
 * 每則各一個分校、一個班、一場考試；考試列表、登分名單、單班成績、考試彙總、成績總覽要講一樣的話。
 * 班結束一律走真的收班程式（`endFinishedClasses`、`applyClassEnd`），不自己寫快照。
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

const ctx = { orgId: '', admin: '', teacher: '', role: 'admin' as 'admin' | 'teacher' };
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
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.role === 'admin' ? ctx.admin : ctx.teacher);
      set('roles', [ctx.role]);
      set('permissions', ctx.role === 'admin' ? [...PERMISSIONS] : []);
      set('activeRole', ctx.role);
      set('studentScope', null);
      set('childDb', createChildDb(supabase, null, ctx.orgId, authPool as never));
      set('campusScope', null);
      set('auth', { pool: authPool });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const TODAY = getCurrentTaipeiDateString();
const day = (offset: number) => addDaysToDateString(TODAY, offset);
/** 班的結束日、結束後補課考試那天、班期內補課考試那天 */
const END = day(-10);
const AFTER = day(-5);
const WITHIN = day(-15);

run('#3473 班結束後補課那天的考試名單', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;
  const org = { subject: '', course: '', staff: '', school: '' };

  const call = async (path: string, init?: RequestInit) => {
    const res = await app.request(path, init, env);
    const body = (await res.json()) as Record<string, any>;
    expect(res.status, `${path} ${JSON.stringify(body)}`).toBeLessThan(300);
    return body;
  };

  const newClass = (campus: string, name: string, endDate: string | null) =>
    one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       values ($1, $2, $3, $4, $5, $6)`,
      [ctx.orgId, campus, org.course, name, day(-90), endDate],
    );
  /** 一個分校、一個班、三位學生 */
  const build = async (endDate: string | null = END) => {
    const name = crypto.randomUUID().slice(0, 8);
    const campus = await one('insert into campuses (org_id, name) values ($1, $2)', [
      ctx.orgId,
      name,
    ]);
    const klass = await newClass(campus, name, endDate);
    const kids: Record<string, string> = {};
    for (const kid of ['安', '華', '明']) {
      kids[kid] = await one(
        "insert into students (org_id, name, grade, school_id) values ($1, $2, 'J1', $3)",
        [ctx.orgId, kid, org.school],
      );
      await enroll(klass, kids[kid]);
    }
    return { campus, klass, an: kids['安']!, hua: kids['華']!, ming: kids['明']! };
  };
  const enroll = (klass: string, student: string) =>
    q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, $4)`,
      [ctx.orgId, klass, student, day(-60)],
    );
  /** `list` 給 null＝一般的課（沒有名單） */
  const session = (klass: string, date: string, list: string[] | null, start = '19:00') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, attendee_ids)
       values ($1, $2, $3, $4, $4::time + interval '1 hour', 'scheduled', 'unassigned', $5)`,
      [ctx.orgId, klass, date, start, list],
    );
  const newExam = async (campus: string, classes: string[], date = AFTER) => {
    const id = await one(
      `insert into academy_exams (org_id, campus_id, name, subject_id, exam_date)
       values ($1, $2, '小考', $3, $4)`,
      [ctx.orgId, campus, org.subject, date],
    );
    await q('insert into academy_exam_classes (exam_id, class_id) select $1, unnest($2::uuid[])', [
      id,
      classes,
    ]);
    return id;
  };
  /** 班上到結束日，隔天的排程把學生算結束 */
  const autoEnd = () => endFinishedClasses(pool!, TODAY, [ctx.orgId]);
  /** 提早收班：在 `endDate` 那天收 */
  const endEarly = (klass: string, endDate = END) =>
    withTx(pool!, (db) =>
      applyClassEnd(db, {
        orgId: ctx.orgId,
        classId: klass,
        endDate,
        today: endDate,
        now: '12:00',
        deactivate: false,
        userId: ctx.admin,
        reason: '班級提前結束',
        batchId: crypto.randomUUID(),
        actorName: null,
      }),
    );

  /** 同一場考試，五個地方各說有誰、有幾個人（總覽給的是「還沒登完的有幾場」） */
  const rosterOf = async (campus: string, klass: string, exam: string, date = AFTER) => {
    ctx.role = 'admin';
    const count = (rows: Array<Record<string, any>>, key: string) =>
      rows.find((r) => r[key] === exam)!['expectedCount'];
    const names = (rows: Array<Record<string, any>>) => rows.map((r) => r['studentName']).sort();
    const range = `dateFrom=${date}&dateTo=${date}&campusId=${campus}`;
    const single = (await call(`/api/scores/class/${klass}/exam/${exam}`))['data'];
    return {
      考試列表: count((await call(`/api/academy-exams?campus_id=${campus}`))['data'], 'id'),
      登分名單: names((await call(`/api/academy-exams/${exam}/scores`))['data']),
      單班成績: names(single['scores']),
      單班應登: single['summary']['expectedCount'],
      考試彙總: count((await call(`/api/scores/exams?${range}`))['data'], 'examId'),
      總覽待登: (await call(`/api/scores/overview?campusId=${campus}`))['exams']['pendingCount'],
    };
  };
  const expected = (...names: string[]) => ({
    考試列表: names.length,
    登分名單: [...names].sort(),
    單班成績: [...names].sort(),
    單班應登: names.length,
    考試彙總: names.length,
    總覽待登: names.length > 0 ? 1 : 0,
  });
  const statusOf = async (klass: string, student: string) =>
    (
      await q<{ status: string; effective_to: string | null; snap: string | null }>(
        `select e.status, e.effective_to::text as effective_to, x.status as snap
           from enrollments e left join enrollment_end_snapshots x on x.enrollment_id = e.id
          where e.class_id = $1 and e.student_id = $2`,
        [klass, student],
      )
    )[0]!;

  beforeAll(async () => {
    ctx.admin = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.teacher = (
      await q<{ user_id: string }>(
        `select distinct user_id from user_roles
          where role = 'teacher' and ${SEED_STAFF_USER} and user_id <> $1 order by user_id limit 1`,
        [ctx.admin],
      )
    )[0]!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3473 契約：班結束後的考試')",
      [],
    );
    org.subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [ctx.orgId]);
    org.school = await one("insert into schools (org_id, name) values ($1, '某國中')", [ctx.orgId]);
    const campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [
      ctx.orgId,
    ]);
    org.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus, org.subject],
    );
    org.staff = await one(
      "insert into staff (org_id, user_id, display_name) values ($1, $2, '老師')",
      [ctx.orgId, ctx.teacher],
    );
    app = (await import('../index')).default as never;
  }, 60_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from academy_exam_classes where exam_id in (select id from academy_exams where org_id = $1)',
      'delete from schedules where class_id in (select id from classes where org_id = $1)',
      ...[
        'notifications',
        'leave_requests',
        'academy_exams',
        'school_exams',
        'schedule_changes',
        'sessions',
        'enrollments',
        'students',
        'schools',
        'classes',
        'courses',
        'subjects',
        'staff',
        'campuses',
        'audit_logs',
      ].map((t) => `delete from ${t} where org_id = $1`),
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 60_000);

  it('班上到結束日，之後補課那天考試：勾到的算，沒勾的不算', async () => {
    const f = await build();
    await session(f.klass, AFTER, [f.an, f.hua]);
    const exam = await newExam(f.campus, [f.klass]);
    await autoEnd();
    expect(await statusOf(f.klass, f.an)).toEqual({
      status: 'withdrawal',
      effective_to: END,
      snap: 'active',
    });
    expect(await rosterOf(f.campus, f.klass, exam)).toEqual(expected('安', '華'));
  });

  it('提早收班之後補課那天考試：一樣只算勾到的', async () => {
    const f = await build(day(60));
    await endEarly(f.klass);
    await session(f.klass, AFTER, [f.an]);
    const exam = await newExam(f.campus, [f.klass]);
    expect(await statusOf(f.klass, f.an)).toMatchObject({ status: 'withdrawal', snap: 'active' });
    expect(await rosterOf(f.campus, f.klass, exam)).toEqual(expected('安'));
  });

  it('班期內補課只排一位、同一天考試：全班都算，班結束後再看也一樣', async () => {
    const f = await build();
    await session(f.klass, WITHIN, [f.an]);
    const exam = await newExam(f.campus, [f.klass], WITHIN);
    const all = expected('安', '華', '明');
    expect(await rosterOf(f.campus, f.klass, exam, WITHIN)).toEqual(all);
    await autoEnd();
    expect(await rosterOf(f.campus, f.klass, exam, WITHIN)).toEqual(all);
  });

  it('同一天兩堂補課、名單不同：合起來，兩堂都有的只算一次', async () => {
    const f = await build();
    await session(f.klass, AFTER, [f.an, f.hua], '14:00');
    await session(f.klass, AFTER, [f.hua, f.ming], '19:00');
    const exam = await newExam(f.campus, [f.klass]);
    await autoEnd();
    expect(await rosterOf(f.campus, f.klass, exam)).toEqual(expected('安', '華', '明'));
  });

  it('停權後才跟著班結束的，名單上有他也不算', async () => {
    const f = await build();
    await session(f.klass, AFTER, [f.an, f.hua]);
    const exam = await newExam(f.campus, [f.klass]);
    await q("update enrollments set status = 'suspended' where class_id = $1 and student_id = $2", [
      f.klass,
      f.hua,
    ]);
    await autoEnd();
    expect(await statusOf(f.klass, f.hua)).toMatchObject({
      status: 'withdrawal',
      snap: 'suspended',
    });
    expect(await rosterOf(f.campus, f.klass, exam)).toEqual(expected('安'));
  });

  it('自己先退班的，名單上有他也不算', async () => {
    const f = await build();
    await session(f.klass, AFTER, [f.an, f.hua]);
    const exam = await newExam(f.campus, [f.klass]);
    await q(
      "update enrollments set status = 'withdrawal', effective_to = $3 where class_id = $1 and student_id = $2",
      [f.klass, f.hua, day(-20)],
    );
    await autoEnd();
    expect(await statusOf(f.klass, f.hua)).toMatchObject({ status: 'withdrawal', snap: null });
    expect(await rosterOf(f.campus, f.klass, exam)).toEqual(expected('安'));
  });

  // 定案：#3473 issuecomment-8251981858 第 3 題（條件同 #3471 第 3 張第 1 節）
  it('補課前就排定離開、名字還留在名單上的不算；同一天其他人照算', async () => {
    const f = await build();
    await session(f.klass, WITHIN, [f.an, f.hua]);
    const exam = await newExam(f.campus, [f.klass], WITHIN);
    await q('update enrollments set effective_to = $3 where class_id = $1 and student_id = $2', [
      f.klass,
      f.hua,
      day(-20),
    ]);
    await autoEnd();
    // 收班記的是在籍，只看「跟著班結束＋名單上有他」會把他算進去
    expect(await statusOf(f.klass, f.hua)).toEqual({
      status: 'withdrawal',
      effective_to: day(-20),
      snap: 'active',
    });
    expect(await rosterOf(f.campus, f.klass, exam, WITHIN)).toEqual(expected('安', '明'));
  });

  it('補課停掉：不算；已經登過分的還在', async () => {
    const f = await build();
    const makeup = await session(f.klass, AFTER, [f.an, f.hua]);
    const exam = await newExam(f.campus, [f.klass]);
    await autoEnd();
    await q("update sessions set status = 'cancelled' where id = $1", [makeup]);
    expect(await rosterOf(f.campus, f.klass, exam)).toEqual(expected());
    await q('insert into academy_scores (exam_id, student_id, score) values ($1, $2, 80)', [
      exam,
      f.an,
    ]);
    // 登了一位、應登也是一位：沒有待登
    expect(await rosterOf(f.campus, f.klass, exam)).toEqual({ ...expected('安'), 總覽待登: 0 });
  });

  it('那天的課沒有名單：不當成全班都來', async () => {
    const f = await build();
    await session(f.klass, AFTER, null);
    const exam = await newExam(f.campus, [f.klass]);
    await autoEnd();
    expect(await rosterOf(f.campus, f.klass, exam)).toEqual(expected());
  });

  it('班又重開、他沒勾回來：名單上有他就照算', async () => {
    const f = await build(day(60));
    await endEarly(f.klass);
    await session(f.klass, AFTER, [f.an]);
    const exam = await newExam(f.campus, [f.klass]);
    // 考試那天已經在班的結束日以前，但不在他自己的結束日以前
    await q('update classes set end_date = $2 where id = $1', [f.klass, day(30)]);
    expect(await rosterOf(f.campus, f.klass, exam)).toEqual(expected('安'));
  });

  it('一場考試兩個班：這班的名單只管這班的報名', async () => {
    const f = await build();
    const other = await newClass(f.campus, '別班', END);
    const zhen = await one("insert into students (org_id, name, grade) values ($1, '珍', 'J1')", [
      ctx.orgId,
    ]);
    await enroll(other, zhen);
    // 珍只在別班，名字卻出現在這班的名單上；別班那天沒有課
    await session(f.klass, AFTER, [f.an, zhen]);
    const exam = await newExam(f.campus, [f.klass, other]);
    await autoEnd();
    expect(await rosterOf(f.campus, f.klass, exam)).toEqual(expected('安'));
  });

  // 定案：#3473 issuecomment-8251981858 第 2 題（寧可多列，#3535）
  it('勾了要來、那天請假的照列', async () => {
    const f = await build();
    await session(f.klass, AFTER, [f.an, f.hua]);
    const exam = await newExam(f.campus, [f.klass]);
    await autoEnd();
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, $4, 'admin')`,
      [ctx.orgId, f.hua, AFTER, ctx.admin],
    );
    expect(await rosterOf(f.campus, f.klass, exam)).toEqual(expected('安', '華'));
  });

  it('老師替名單上的學生登分：存得進去，應登跟已登對得上', async () => {
    const f = await build();
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from)
       values ($1, 1, '18:00', '19:00', $2, $3)`,
      [f.klass, org.staff, day(-90)],
    );
    await session(f.klass, AFTER, [f.an, f.hua]);
    const exam = await newExam(f.campus, [f.klass]);
    await autoEnd();
    ctx.role = 'teacher';
    const rows = (await call(`/api/academy-exams/${exam}/scores`))['data'] as Array<{
      studentId: string;
    }>;
    expect(rows.map((r) => r.studentId).sort()).toEqual([f.an, f.hua].sort());
    await call(`/api/academy-exams/${exam}/scores`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scores: rows.map((r) => ({ studentId: r.studentId, score: 90, status: 'scored' })),
      }),
    });
    ctx.role = 'admin';
    const [listed] = (await call(`/api/academy-exams?campus_id=${f.campus}`))['data'];
    expect(listed).toMatchObject({ expectedCount: 2, scoreCount: 2 });
    expect((await rosterOf(f.campus, f.klass, exam)).總覽待登).toBe(0);
  });

  it('學校段考不看補課名單：各班比較照報名日期', async () => {
    const f = await build();
    await session(f.klass, AFTER, [f.an]);
    const exam = async (date: string) => {
      const id = await one(
        `insert into school_exams (org_id, academic_year, semester, exam_type, label, exam_date, school_id, status)
         values ($1, 115, 1, 'term_exam', $2, $3, $4, 'active')`,
        [ctx.orgId, `段考 ${date}`, date, org.school],
      );
      await q(
        `insert into school_scores (school_exam_id, student_id, subject_id, score, status)
         values ($1, $2, $3, 70, 'scored')`,
        [id, f.an, org.subject],
      );
      return id;
    };
    const [within, after] = [await exam(WITHIN), await exam(AFTER)];
    await autoEnd();
    ctx.role = 'admin';
    const classesOf = async (id: string) =>
      (await call(`/api/school-exams/${id}`))['data']['summary']['byClass'].length;
    expect(await classesOf(within)).toBe(1);
    expect(await classesOf(after)).toBe(0);
  });
});
