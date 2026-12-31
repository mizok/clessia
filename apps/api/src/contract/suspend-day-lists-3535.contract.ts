import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN, SEED_ADMIN_USER } from '../test-utils/seed-borrow';

/**
 * **#3535 停權當天的考試名單與聯絡簿**，對真的本機 DB 跑。
 *
 * 考試與聯絡簿只有日期：停權期間中間的日子不算；恢復那天算；停權那天，只有當天有課、
 * 而且每一堂都在停權之後才下課，才不算。每個情況各一個分校、一個班、一位學生、一場考試、一篇聯絡簿，
 * 考試的五個地方與聯絡簿的兩個地方要講一樣的話。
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

const DAY = addDaysToDateString(getCurrentTaipeiDateString(), -3);
const at = (time: string, offset = 0) => `${addDaysToDateString(DAY, offset)}T${time}:00+08:00`;

const MORNING = ['09:00', '11:00', 'scheduled'] as const;
const EVENING = ['19:00', '21:00', 'scheduled'] as const;
type Lesson = readonly [start: string, end: string, status: string];
type Pause = readonly [from: string, to: string | null];
/** 情況、當天的課、停權起訖、算不算他 */
const CASES: ReadonlyArray<readonly [string, readonly Lesson[], readonly Pause[], boolean]> = [
  ['早上有課，14:00 停權', [MORNING], [[at('14:00'), null]], true],
  ['只有晚上有課，14:00 停權', [EVENING], [[at('14:00'), null]], false],
  ['早晚各一堂，14:00 停權', [MORNING, EVENING], [[at('14:00'), null]], true],
  ['早上有課，15:00 恢復', [MORNING], [[at('10:00', -5), at('15:00')]], true],
  ['早晚各一堂，15:00 恢復', [MORNING, EVENING], [[at('10:00', -5), at('15:00')]], true],
  ['沒課，14:00 停權', [], [[at('14:00'), null]], true],
  ['沒課，15:00 恢復', [], [[at('10:00', -5), at('15:00')]], true],
  ['停權期間中間的日子（有課）', [MORNING], [[at('10:00', -1), at('10:00', 1)]], false],
  ['停權期間中間的日子（沒課）', [], [[at('10:00', -1), null]], false],
  ['晚上的課停課了，14:00 停權', [['19:00', '21:00', 'cancelled']], [[at('14:00'), null]], true],
  ['只有晚上有課，14:00 停權、16:00 恢復', [EVENING], [[at('14:00'), at('16:00')]], true],
];

run('#3535 停權當天的考試名單與聯絡簿', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;

  const org = { subject: '', course: '', parent: '' };
  type Fixture = Record<'campus' | 'klass' | 'kid' | 'enrollment' | 'exam' | 'log', string>;

  const call = async (role: 'admin' | 'parent', path: string, method = 'GET') => {
    ctx.role = role;
    const res = await app.request(path, { method }, env);
    const body = (await res.json()) as Record<string, any>;
    expect(res.status, `${path} ${JSON.stringify(body)}`).toBeLessThan(300);
    return body;
  };
  const pause = (enrollment: string, [from, to]: Pause) =>
    q(
      `insert into enrollment_pauses (org_id, enrollment_id, kind, started_at, ended_at)
       values ($1, $2, 'suspended', $3, $4)`,
      [ctx.orgId, enrollment, from, to],
    );

  const build = async (name: string, lessons: readonly Lesson[]): Promise<Fixture> => {
    const campus = await one('insert into campuses (org_id, name) values ($1, $2)', [
      ctx.orgId,
      name,
    ]);
    const klass = await one(
      'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
      [ctx.orgId, campus, org.course, name],
    );
    const kid = await one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
      ctx.orgId,
      name,
    ]);
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      org.parent,
      kid,
    ]);
    // 狀態不影響判斷（看的是停權起訖），一律 active，觸發器就不會自己多記一段
    const enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, $4)`,
      [ctx.orgId, klass, kid, addDaysToDateString(DAY, -60)],
    );
    for (const [start, end, status] of lessons) {
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, $4, $5, $6, 'unassigned')`,
        [ctx.orgId, klass, DAY, start, end, status],
      );
    }
    const exam = await one(
      `insert into academy_exams (org_id, campus_id, name, subject_id, exam_date)
       values ($1, $2, '小考', $3, $4)`,
      [ctx.orgId, campus, org.subject, DAY],
    );
    await q('insert into academy_exam_classes (exam_id, class_id) values ($1, $2)', [exam, klass]);
    const log = await one(
      "insert into class_logs (org_id, class_id, log_date, homework) values ($1, $2, $3, '習作')",
      [ctx.orgId, klass, DAY],
    );
    return { campus, klass, kid, enrollment, exam, log };
  };

  /** 同一場考試，五個地方各說應該有幾個人（總覽給的是「還沒登完的有幾場」） */
  const examCounts = async (f: Fixture) => {
    const inList = (rows: Array<Record<string, any>>, key: string) =>
      rows.find((r) => r[key] === f.exam)!['expectedCount'];
    const range = `dateFrom=${DAY}&dateTo=${DAY}&campusId=${f.campus}`;
    return {
      考試列表: inList(
        (await call('admin', `/api/academy-exams?campus_id=${f.campus}`))['data'],
        'id',
      ),
      登分名單: (await call('admin', `/api/academy-exams/${f.exam}/scores`))['data'].length,
      單班成績: (await call('admin', `/api/scores/class/${f.klass}/exam/${f.exam}`))['data'][
        'summary'
      ]['expectedCount'],
      考試彙總: inList((await call('admin', `/api/scores/exams?${range}`))['data'], 'examId'),
      總覽待登: (await call('admin', `/api/scores/overview?campusId=${f.campus}`))['exams'][
        'pendingCount'
      ],
    };
  };
  const publish = async (f: Fixture) =>
    (await call('admin', `/api/class-logs/${f.log}/publish`, 'POST'))['notifiedCount'];
  const parentLogs = async (f: Fixture) => {
    ctx.childId = f.kid;
    const body = await call('parent', `/api/me/class-logs?childId=${f.kid}`);
    return { 列表: body['data'].length, 最近: body['meta']['recentCount'] };
  };

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3535 契約：停權當天')", []);
    org.subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [ctx.orgId]);
    const campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [
      ctx.orgId,
    ]);
    org.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus, org.subject],
    );
    // 借一個種子帳號當家長（ba_user 不能寫，c2）；發布的人自己不收，所以不能是同一位
    const [user] = await q<{ id: string }>(
      `select user_id as id from user_roles
        where ${SEED_ADMIN_USER} and user_id <> $1 order by user_id limit 1`,
      [ctx.userId],
    );
    org.parent = await one(
      "insert into parents (org_id, user_id, name, status) values ($1, $2, '家長', 'active')",
      [ctx.orgId, user!.id],
    );
    app = (await import('../index')).default as never;
  }, 60_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from academy_exam_classes where exam_id in (select id from academy_exams where org_id = $1)',
      'delete from parent_student_relations where parent_id in (select id from parents where org_id = $1)',
      ...[
        'notifications',
        'academy_exams',
        'class_logs',
        'sessions',
        'enrollments',
        'parents',
        'students',
        'classes',
        'courses',
        'subjects',
        'campuses',
        'audit_logs',
      ].map((t) => `delete from ${t} where org_id = $1`),
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 60_000);

  it.each(CASES)('%s', async (name, lessons, pauses, listed) => {
    const f = await build(name, lessons);
    for (const p of pauses) await pause(f.enrollment, p);
    const n = listed ? 1 : 0;
    expect({
      ...(await examCounts(f)),
      聯絡簿通知: await publish(f),
      ...(await parentLogs(f)),
    }).toEqual({
      考試列表: n,
      登分名單: n,
      單班成績: n,
      考試彙總: n,
      總覽待登: n,
      聯絡簿通知: n,
      列表: n,
      最近: n,
    });
  });

  it('中午發布、家長收到了，下午才停權：那篇還看得到', async () => {
    const f = await build('中午發布', [MORNING]);
    expect(await publish(f)).toBe(1);
    await pause(f.enrollment, [at('14:00'), null]);
    expect(await parentLogs(f)).toEqual({ 列表: 1, 最近: 1 });
  });

  it('同一天早上恢復、下午又停權，只有晚上有課：照停權那天算，不算他', async () => {
    const f = await build('恢復又停權', [EVENING]);
    await pause(f.enrollment, [at('10:00', -5), at('10:00')]);
    await pause(f.enrollment, [at('14:00'), null]);
    expect(await examCounts(f)).toEqual({
      考試列表: 0,
      登分名單: 0,
      單班成績: 0,
      考試彙總: 0,
      總覽待登: 0,
    });
  });
});
