import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { loadStudentListViaBuilder } from '../lib/student-list-builder';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { SEED_STAFF_USER } from '../test-utils/seed-borrow';

/**
 * 班結束後老師再看 30 天（#3527，擁有者 12-27 甲）：結束日＋30 當天仍是現任（讀寫都可以），＋31 起改成前任
 * （只讀、只看任期內）。對真的本機 PostgREST 跑 —— 前任的列表條件是 `.or(and(...))`，替身不解析它。
 *
 * 老師 T 教三個班，各一位在籍學生、一場班結束前考的校內考：
 * - D30：班結束日是 30 天前，時段自己也填了結束日（同一天）—— 時段最後一天不早於班結束日，也給 30 天
 * - D31：班結束日是 31 天前，時段沒填結束日
 * - SWAP：班昨天才結束，但 T 的時段在那之前 10 天就結束（中途換老師）—— 不給 30 天，照前任
 * - REOPEN：收過一次班、重開後 5 天前又結束；第一次收班沒勾回來的人不列
 * - RUN：還在上的班；中途退班的學生
 *
 * 名單判準（反方席 12-27 核）：看報名**現在的**結束日（不看快照的）、收班前停權的不列。
 * 學生詳情、到班格、家長聯絡紀錄跟名單同一個條件；聯絡簿、成績照舊（`taughtStudentIds`，中途退班的仍可補寫）。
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
      set('roles', ['teacher']);
      set('permissions', []);
      set('activeRole', 'teacher');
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

const shift = addDaysToDateString;

run('班結束後老師再看 30 天（#3527）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const TODAY = getCurrentTaipeiDateString();
  type Key = 'd30' | 'd31' | 'swap' | 'reopen' | 'run';
  /** 每班除了上面那位，另外加的人 */
  type Extra =
    | 'd30early'
    | 'd30susp'
    | 'd30suspNow'
    | 'd30resumed'
    | 'd30last'
    | 'd30pend'
    | 'd31pend'
    | 'reopenLeft'
    | 'runLeft';
  const fx = {
    user: '',
    klass: {} as Record<Key, string>,
    student: {} as Record<Key | Extra, string>,
    exam: {} as Record<Key, string>,
    examDate: {} as Record<Key, string>,
  };

  beforeAll(async () => {
    const [u] = await q<{ user_id: string }>(
      `select distinct user_id from user_roles where role = 'teacher' and ${SEED_STAFF_USER} order by user_id limit 1`,
    );
    fx.user = u!.user_id;
    ctx.userId = fx.user;
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#3527 契約：班結束後再看 30 天') returning id",
      )
    )[0]!.id;
    const one = async (sql: string, values: unknown[]) =>
      (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
    const campus = await one('insert into campuses (org_id, name) values ($1, $2)', [
      ctx.orgId,
      'c',
    ]);
    const subject = await one('insert into subjects (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '數學',
    ]);
    const course = await one(
      'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
      [ctx.orgId, campus, '數學', subject],
    );
    const staff = await one(
      "insert into staff (org_id, user_id, display_name) values ($1, $2, '王老師')",
      [ctx.orgId, fx.user],
    );
    const START = shift(TODAY, -200);
    const cases: Array<[Key, string, string | null]> = [
      // [班, 班結束日, 時段結束日]
      ['d30', shift(TODAY, -30), shift(TODAY, -30)],
      ['d31', shift(TODAY, -31), null],
      ['swap', shift(TODAY, -1), shift(TODAY, -11)],
      ['reopen', shift(TODAY, -5), null],
      ['run', shift(TODAY, 60), null],
    ];
    for (const [key, endDate, scheduleTo] of cases) {
      fx.klass[key] = await one(
        `insert into classes (org_id, campus_id, course_id, name, uses_contact_book, start_date, end_date)
         values ($1, $2, $3, $4, true, $5, $6)`,
        [ctx.orgId, campus, course, `班 ${key}`, START, endDate],
      );
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from, effective_to)
         values ($1, 1, '18:00', '19:00', $2, $3, $4)`,
        [fx.klass[key], staff, START, scheduleTo],
      );
      fx.student[key] = await one(
        "insert into students (org_id, name, grade) values ($1, $2, 'P5')",
        [ctx.orgId, `學生 ${key}`],
      );
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, $4)`,
        [ctx.orgId, fx.klass[key], fx.student[key], START],
      );
      // 考在任期內（時段結束前 5 天）
      fx.examDate[key] = shift(scheduleTo ?? endDate, -5);
      fx.exam[key] = await one(
        'insert into academy_exams (org_id, name, exam_date) values ($1, $2, $3)',
        [ctx.orgId, `考 ${key}`, fx.examDate[key]],
      );
      await q('insert into academy_exam_classes (exam_id, class_id) values ($1, $2)', [
        fx.exam[key],
        fx.klass[key],
      ]);
      await q(
        `insert into contact_book_entries (org_id, student_id, entry_date, content) values ($1, $2, $3, $4)`,
        [ctx.orgId, fx.student[key], fx.examDate[key], `聯絡簿 ${key}`],
      );
    }

    // 另外的人：[誰, 班, 狀態, 他的結束日, 快照狀態（null＝沒快照）]
    const D30 = shift(TODAY, -30);
    const D31 = shift(TODAY, -31);
    const extras: Array<[Extra, Key, string, string | null, string | null]> = [
      ['d30early', 'd30', 'withdrawal', shift(D30, -10), 'active'], // 自己先結束
      ['d30susp', 'd30', 'withdrawal', D30, 'suspended'], // 收班前停權（#3525 自動結束的形狀）
      ['d30suspNow', 'd30', 'suspended', null, null], // main 上停權的
      // 收班日訂在未來時停權（快照記停權），之後復學上到最後一天：現在在籍，照列（主審核席 #3542）
      ['d30resumed', 'd30', 'active', null, 'suspended'],
      // 收班後最常見的樣子（提早收班、#3525 之後）：退班、上到班最後一天、快照在籍——列，班名帶 endedOn
      ['d30last', 'd30', 'withdrawal', D30, 'active'],
      ['d30pend', 'd30', 'pending_payment', D30, 'pending_payment'], // 待繳費，30 天內列
      ['d31pend', 'd31', 'pending_payment', D31, null], // 待繳費，過了 30 天不列
      // 第一次收班（40 天前）沒勾回來：快照仍是「在籍、沒結束日」，他現在的結束日停在第一次收班
      ['reopenLeft', 'reopen', 'withdrawal', shift(TODAY, -40), 'active'],
      ['runLeft', 'run', 'withdrawal', shift(TODAY, -10), null], // 班還在上、中途退班
    ];
    for (const [who, key, status, effectiveTo, snapshot] of extras) {
      fx.student[who] = await one(
        "insert into students (org_id, name, grade) values ($1, $2, 'P5')",
        [ctx.orgId, `學生 ${who}`],
      );
      const enrollment = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, effective_to)
         values ($1, $2, $3, $4, 'monthly', 1000, $5, $6)`,
        [ctx.orgId, fx.klass[key], fx.student[who], status, START, effectiveTo],
      );
      if (snapshot) {
        const runId = await one(
          'insert into class_end_runs (org_id, class_id, end_date) values ($1, $2, $3)',
          [ctx.orgId, fx.klass[key], effectiveTo ?? D30],
        );
        await q(
          `insert into enrollment_end_snapshots (org_id, enrollment_id, run_id, status)
           values ($1, $2, $3, $4)`,
          [ctx.orgId, enrollment, runId, snapshot],
        );
      }
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from academy_scores where exam_id in (select id from academy_exams where org_id = $1)',
      'delete from academy_exam_classes where exam_id in (select id from academy_exams where org_id = $1)',
      'delete from academy_exams where org_id = $1',
      'delete from contact_book_entries where org_id = $1',
      'delete from enrollment_end_snapshots where org_id = $1',
      'delete from contact_logs where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from class_end_runs where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schedules where class_id in (select id from classes where org_id = $1)',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from staff where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 120_000);

  const call = async (path: string, init?: RequestInit) => {
    const res = await app.request(path, init, env);
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  const writeScore = (key: Key) =>
    call(`/api/academy-exams/${fx.exam[key]}/scores`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scores: [{ studentId: fx.student[key], score: 90, status: 'scored' }],
      }),
    });

  it('結束日＋30 當天：照現任 —— 名單有、詳情 200、可以補成績', async () => {
    const list = await call('/api/students?pageSize=50');
    expect(list.body.data.map((s: { id: string }) => s.id)).toContain(fx.student.d30);
    expect((await call(`/api/students/${fx.student.d30}`)).status).toBe(200);
    expect((await writeScore('d30')).status).toBe(200);
  });

  it('結束日＋31 起：前任 —— 名單沒有、詳情 403、不能寫成績；任期內的校內考與聯絡簿仍讀得到', async () => {
    const list = await call('/api/students?pageSize=50');
    expect(list.body.data.map((s: { id: string }) => s.id)).not.toContain(fx.student.d31);
    expect((await call(`/api/students/${fx.student.d31}`)).status).toBe(403);
    expect((await writeScore('d31')).status).toBe(403);

    expect((await call(`/api/academy-exams/${fx.exam.d31}`)).status).toBe(200);
    const day = fx.examDate.d31;
    const book = await call(`/api/contact-book?from=${day}&to=${day}`);
    expect(book.body.data.map((r: { content: string }) => r.content)).toContain('聯絡簿 d31');
  });

  it('中途換老師（時段比班早結束）：不給 30 天，照前任', async () => {
    expect((await call(`/api/students/${fx.student.swap}`)).status).toBe(403);
    expect((await writeScore('swap')).status).toBe(403);
    expect((await call(`/api/academy-exams/${fx.exam.swap}`)).status).toBe(200);
  });

  const roster = async () =>
    (await call('/api/students?pageSize=100&withToday=false')).body.data as Array<{
      id: string;
      classes?: Array<{ id: string; endedOn?: string }>;
    }>;

  it('名單：已結束的班帶 endedOn；上到最後一天的退班、待繳費列；自己先結束、停權、過期待繳費、重開沒勾回來不列', async () => {
    const rows = await roster();
    const ids = rows.map((r) => r.id);
    for (const who of ['d30', 'd30pend', 'd30resumed', 'd30last', 'reopen', 'run'] as const)
      expect(ids).toContain(fx.student[who]);
    for (const who of [
      'd30early',
      'd30susp',
      'd30suspNow',
      'd31pend',
      'reopenLeft',
      'runLeft',
    ] as const) {
      expect(ids).not.toContain(fx.student[who]);
    }
    const d30 = rows.find((r) => r.id === fx.student.d30)!;
    expect(d30.classes).toEqual([
      expect.objectContaining({ id: fx.klass.d30, endedOn: shift(TODAY, -30) }),
    ]);
    const last = rows.find((r) => r.id === fx.student.d30last)!;
    expect(last.classes).toEqual([
      expect.objectContaining({ id: fx.klass.d30, endedOn: shift(TODAY, -30) }),
    ]);
    const running = rows.find((r) => r.id === fx.student.run)!;
    expect(running.classes![0]).not.toHaveProperty('endedOn');
  });

  it('學生詳情那道門跟名單同一個條件：詳情、到班格、家長聯絡紀錄', async () => {
    for (const who of ['d30pend', 'd30resumed', 'd30last', 'reopen'] as const) {
      expect((await call(`/api/students/${fx.student[who]}`)).status).toBe(200);
    }
    for (const who of ['d30early', 'd30susp', 'reopenLeft', 'runLeft'] as const) {
      const id = fx.student[who];
      expect((await call(`/api/students/${id}`)).status).toBe(403);
      expect(
        (await call(`/api/students/${id}/attendance-days?from=${shift(TODAY, -30)}&to=${TODAY}`))
          .status,
      ).toBe(403);
      expect((await call(`/api/contact-logs?studentId=${id}`)).status).toBe(403);
    }
  });

  it('聯絡簿、成績不受詳情那道門影響：班還在上、中途退班的學生，退班前那天仍可補寫', async () => {
    const day = shift(TODAY, -12);
    const put = await call('/api/contact-book', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ studentId: fx.student.runLeft, entryDate: day, content: '補寫' }),
    });
    expect(put.status).toBe(200);
    const exam = (
      await q<{ id: string }>(
        `insert into academy_exams (org_id, name, exam_date) values ($1, '退班前的考試', $2) returning id`,
        [ctx.orgId, day],
      )
    )[0]!.id;
    await q('insert into academy_exam_classes (exam_id, class_id) values ($1, $2)', [
      exam,
      fx.klass.run,
    ]);
    const score = await call(`/api/academy-exams/${exam}/scores`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scores: [{ studentId: fx.student.runLeft, score: 70, status: 'scored' }],
      }),
    });
    expect(score.status).toBe(200);
  });

  it('考試詳情每班帶 myAccess：30 天內 edit、過期 read（分數讀得到、送出 403）、中途換手 read', async () => {
    await q(
      `insert into academy_scores (exam_id, student_id, score) values ($1, $2, 66)
       on conflict do nothing`,
      [fx.exam.d31, fx.student.d31],
    );
    const access = async (key: Key) =>
      (
        (await call(`/api/academy-exams/${fx.exam[key]}`)).body.data.classes as Array<{
          classId: string;
          myAccess?: string;
        }>
      ).map((k) => [k.classId, k.myAccess]);
    expect(await access('d30')).toEqual([[fx.klass.d30, 'edit']]);
    expect(await access('d31')).toEqual([[fx.klass.d31, 'read']]);
    expect(await access('swap')).toEqual([[fx.klass.swap, 'read']]);

    // #3545：列表帶同一個值，「只能看」列表與點進去才寫得一樣；管理員不帶（詳情也不帶）
    const listed = (await call('/api/academy-exams?pageSize=200')).body.data as Array<{
      id: string;
      classes: Array<{ id: string; myAccess?: string }>;
    }>;
    for (const [key, want] of [
      ['d30', 'edit'],
      ['d31', 'read'],
      ['swap', 'read'],
    ] as const) {
      expect(listed.find((e) => e.id === fx.exam[key])?.classes, key).toEqual([
        expect.objectContaining({ id: fx.klass[key], myAccess: want }),
      ]);
    }

    const scores = await call(`/api/academy-exams/${fx.exam.d31}/scores`);
    expect(scores.status).toBe(200);
    expect(JSON.stringify(scores.body)).toContain(fx.student.d31);
    expect((await writeScore('d31')).status).toBe(403);
  });

  // 寫死已知差異（計畫席 12-27）：沒有 pool 的 builder 用班的條件篩，看不到快照，「收班前停權、狀態退班、
  // 上到最後一天」那位會多列；正式站走的 SQL（上面幾則）不列。要補見 student-list-builder.ts 的 ponytail
  it('已知差異：builder（沒有 pool）會多列「快照記停權」那位，SQL 路不列', async () => {
    const supabase = createServiceClientFromEnv({
      SUPABASE_URL: URL!,
      SUPABASE_SECRET_KEY: KEY!,
    } as never);
    const viaBuilder = await loadStudentListViaBuilder(supabase as never, {
      orgId: ctx.orgId,
      campusIds: null,
      unassigned: false,
      studentIds: null,
      teacherClasses: {
        running: [],
        ended: [{ classId: fx.klass.d30, endDate: shift(TODAY, -30) }],
      },
      grade: null,
      isActive: null,
      schoolMismatch: false,
      withoutCard: false,
      cardIssuedToday: false,
      cardDayStart: `${TODAY}T00:00:00+08:00`,
      cardDayEnd: `${shift(TODAY, 1)}T00:00:00+08:00`,
      limit: 100,
      offset: 0,
      withPhone: false,
      search: null,
      searchRelated: false,
      searchPhone: false,
      todayIds: null,
    });
    const builderIds = viaBuilder.rows.map((r) => r['id']);
    // 其餘條件兩條路一致：上到最後一天的、待繳費列，自己先結束的、main 上停權的不列
    for (const who of ['d30', 'd30pend', 'd30resumed', 'd30last'] as const) {
      expect(builderIds).toContain(fx.student[who]);
    }
    for (const who of ['d30early', 'd30suspNow'] as const) {
      expect(builderIds).not.toContain(fx.student[who]);
    }
    expect(builderIds).toContain(fx.student.d30susp);
    expect((await roster()).map((r) => r.id)).not.toContain(fx.student.d30susp);
  });
});
