import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3370（擁有者 12-25 R32）：考試當天（台北）起才能登成績**，校內考與段考同一條規則，對真的本機 Postgres 跑。
 *
 * - 考試日今天可登、明天 400 `EXAM_NOT_HELD` 而且一筆都沒寫；段考沒填日期可登
 * - 有成績後日期改到明天 400、改到昨天可；沒成績的隨便改；段考清空日期可
 * - 還沒考的不算待登錄（清單、件數、依班），段考沒填日期的照算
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

const ctx = { orgId: '', userId: '', roles: ['admin'] as string[] };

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
      set('roles', ctx.roles);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', ctx.roles[0]);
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

run('#3370 考試當天起才能登成績', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const today = getCurrentTaipeiDateString();
  const tomorrow = addDaysToDateString(today, 1);
  const yesterday = addDaysToDateString(today, -1);
  const fx = { subject: '', school: '', student: '', cls: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3370 契約：考試日')", []);
    fx.subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [ctx.orgId]);
    fx.school = await one("insert into schools (org_id, name) values ($1, 'S 國中')", [ctx.orgId]);
    fx.student = await one(
      "insert into students (org_id, name, grade, school_id) values ($1, '甲生', 'J2', $2)",
      [ctx.orgId, fx.school],
    );
    const campus = await one("insert into campuses (org_id, name) values ($1, 'c1')", [ctx.orgId]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus, fx.subject],
    );
    fx.cls = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, 'A 班')",
      [ctx.orgId, campus, course],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active'::enrollment_status, 'monthly', 1000, '2000-01-01')`,
      [ctx.orgId, fx.cls, fx.student],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  beforeEach(async () => {
    await q('delete from academy_exams where org_id = $1', [ctx.orgId]);
    await q('delete from school_exams where org_id = $1', [ctx.orgId]);
  });

  afterAll(async () => {
    for (const sql of [
      'delete from academy_exams where org_id = $1',
      'delete from school_exams where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schools where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 120_000);

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  const kinds = [
    {
      kind: '校內考',
      base: '/api/academy-exams',
      table: 'academy_exams',
      scores: 'academy_scores',
      fk: 'exam_id',
      create: async (date: string | null) => {
        const id = await one(
          "insert into academy_exams (org_id, name, subject_id, exam_date, status) values ($1, '小考', $2, $3, 'active')",
          [ctx.orgId, fx.subject, date],
        );
        await q('insert into academy_exam_classes (exam_id, class_id) values ($1, $2)', [
          id,
          fx.cls,
        ]);
        return id;
      },
      row: () => ({ studentId: fx.student, score: 80, status: 'scored' }),
    },
    {
      kind: '段考',
      base: '/api/school-exams',
      table: 'school_exams',
      scores: 'school_scores',
      fk: 'school_exam_id',
      create: (date: string | null) =>
        one(
          `insert into school_exams (org_id, academic_year, semester, exam_type, label, exam_date, school_id, status)
           values ($1, 115, 1, 'term_exam', '段考', $2, $3, 'active')`,
          [ctx.orgId, date, fx.school],
        ),
      row: () => ({ studentId: fx.student, subjectId: fx.subject, score: 80, status: 'scored' }),
    },
  ];

  describe.each(kinds)('$kind', (k) => {
    const save = (id: string, row: object = k.row()) =>
      send('POST', `${k.base}/${id}/scores`, { scores: [row] });
    const scoreCount = async (id: string) =>
      (await q(`select 1 from ${k.scores} where ${k.fk} = $1`, [id])).length;
    const dateOf = async (id: string) =>
      (
        await q<{ d: string | null }>(`select exam_date::text as d from ${k.table} where id = $1`, [
          id,
        ])
      )[0]!.d;

    it('考試日是今天、昨天：可以登', async () => {
      for (const date of [today, yesterday]) {
        const id = await k.create(date);
        expect((await save(id)).status).toBe(200);
        expect(await scoreCount(id)).toBe(1);
      }
    });

    it('考試日是明天：400 EXAM_NOT_HELD、訊息寫考試日期、一筆都沒寫；缺考也一樣擋', async () => {
      const id = await k.create(tomorrow);
      const [, m, d] = tomorrow.split('-').map(Number);
      for (const row of [k.row(), { ...k.row(), score: null, status: 'absent' }]) {
        const res = await save(id, row);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({
          error: `考試 ${m}/${d} 才開始，之後才能登`,
          code: 'EXAM_NOT_HELD',
        });
      }
      expect(await scoreCount(id)).toBe(0);
    });

    it('有成績後：日期改到明天 400 而且沒改到；改到昨天可以；沒動日期的修改照存', async () => {
      const id = await k.create(today);
      expect((await save(id)).status).toBe(200);
      const res = await send('PUT', `${k.base}/${id}`, { examDate: tomorrow });
      expect(res.status).toBe(400);
      expect(res.body['code']).toBe('EXAM_DATE_HAS_SCORES');
      expect(await dateOf(id)).toBe(today);
      expect((await send('PUT', `${k.base}/${id}`, { examDate: yesterday })).status).toBe(200);
      expect(await dateOf(id)).toBe(yesterday);
      expect((await send('PUT', `${k.base}/${id}`, { examDate: yesterday })).status).toBe(200);
    });

    it('沒有成績：日期可以改到明天', async () => {
      const id = await k.create(today);
      expect((await send('PUT', `${k.base}/${id}`, { examDate: tomorrow })).status).toBe(200);
      expect(await dateOf(id)).toBe(tomorrow);
    });

    it('待登錄清單與件數：今天的算、明天的不算', async () => {
      const due = await k.create(today);
      await k.create(tomorrow);
      const list = await send('GET', `${k.base}?todo=true`);
      expect((list.body['data'] as { id: string }[]).map((e) => e.id)).toEqual([due]);
      expect((await send('GET', `${k.base}/todo-count`)).body['count']).toBe(1);
      // 一般清單照樣兩場都在
      expect(((await send('GET', k.base)).body['data'] as unknown[]).length).toBe(2);
    });
  });

  it('校內考依班的待登錄：明天的不算', async () => {
    await kinds[0]!.create(tomorrow);
    expect((await send('GET', '/api/academy-exams/todo-by-class')).body['data']).toEqual([]);
    await kinds[0]!.create(today);
    expect(
      ((await send('GET', '/api/academy-exams/todo-by-class')).body['data'] as unknown[]).length,
    ).toBe(1);
  });

  it('段考沒填日期：可以登、算待登錄；有成績後把日期清空可以', async () => {
    const school = kinds[1]!;
    const id = await school.create(null);
    expect((await send('GET', '/api/school-exams/todo-count')).body['count']).toBe(1);
    expect(
      (await send('POST', `/api/school-exams/${id}/scores`, { scores: [school.row()] })).status,
    ).toBe(200);
    const dated = await school.create(today);
    await send('POST', `/api/school-exams/${dated}/scores`, { scores: [school.row()] });
    expect((await send('PUT', `/api/school-exams/${dated}`, { examDate: null })).status).toBe(200);
  });
});
