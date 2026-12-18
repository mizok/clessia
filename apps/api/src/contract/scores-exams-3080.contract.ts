// scope-contract: GET /api/scores/exams
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3080 考試視角的分校範圍**，對真的本機 PostgREST 跑（替身不解析 select，embed 寫錯它看不出來）。
 *
 * fixture：一校、二校各 1 班 1 場校內考（一校 2 位在籍登 1 位、二校 1 位登 1 位）；
 * 一所國中有段考，一校的 a 與二校的 b 各登國文。斷言不受限、受限一校、受限一校指名二校（403）、
 * 空範圍四種，外加 `GET /school-exams/{id}` 的各班比較（byClass）受限一校只看到一校的班。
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

const ctx = { orgId: '', adminUser: '', campusScope: null as string[] | null };

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set(
        'supabase',
        createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never),
      );
      set('orgId', ctx.orgId);
      set('userId', ctx.adminUser);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('campusScope', ctx.campusScope);
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('#3080 考試視角：分校範圍', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { c1: '', c2: '', k1: '', k2: '', se: '' };
  const RANGE = '?dateFrom=2026-08-01&dateTo=2027-01-31';

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.adminUser = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3080 契約：考試視角')", []);
    const subject = await one('insert into subjects (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '國文',
    ]);
    const school = await one('insert into schools (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '#3080 國中',
    ]);
    const students: Record<string, string> = {};
    for (const key of ['c1', 'c2'] as const) {
      const campus = await one('insert into campuses (org_id, name) values ($1, $2)', [
        ctx.orgId,
        key,
      ]);
      fx[key] = campus;
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, `國文 ${key}`, subject],
      );
      const klass = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, course, `${key} 國文班`],
      );
      fx[key === 'c1' ? 'k1' : 'k2'] = klass;
      const names = key === 'c1' ? ['a', 'a2'] : ['b'];
      for (const name of names) {
        students[name] = await one(
          "insert into students (org_id, name, grade, school_id) values ($1, $2, 'J2', $3)",
          [ctx.orgId, name, school],
        );
        await q(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
           values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
          [ctx.orgId, klass, students[name]],
        );
      }
      const exam = await one(
        `insert into academy_exams (org_id, campus_id, name, exam_date, subject_id)
         values ($1, $2, $3, '2026-10-01', $4)`,
        [ctx.orgId, campus, `${key} 小考`, subject],
      );
      await q('insert into academy_exam_classes (exam_id, class_id) values ($1, $2)', [
        exam,
        klass,
      ]);
      await q(
        `insert into academy_scores (exam_id, student_id, score, status) values ($1, $2, 50, 'scored')`,
        [exam, students[names[0]!]],
      );
    }
    fx.se = await one(
      `insert into school_exams (org_id, academic_year, semester, exam_type, label, exam_date, school_id, status)
       values ($1, 115, 1, 'term_exam', '#3080 段考', '2026-10-15', $2, 'active')`,
      [ctx.orgId, school],
    );
    for (const [name, score] of [
      ['a', 55],
      ['b', 90],
    ] as const) {
      await q(
        `insert into school_scores (school_exam_id, student_id, subject_id, score, status)
         values ($1, $2, $3, $4, 'scored')`,
        [fx.se, students[name], subject, score],
      );
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from school_scores where school_exam_id in (select id from school_exams where org_id = $1)',
      'delete from school_exams where org_id = $1',
      'delete from academy_scores where exam_id in (select id from academy_exams where org_id = $1)',
      'delete from academy_exam_classes where exam_id in (select id from academy_exams where org_id = $1)',
      'delete from academy_exams where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schools where org_id = $1',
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

  type Row = {
    kind: string;
    name: string;
    recordedCount: number;
    expectedCount: number;
    avgScore: number | null;
    failCount: number;
  };
  const get = async (scope: string[] | null, path: string) => {
    ctx.campusScope = scope;
    try {
      return await app.request(path, {}, env);
    } finally {
      ctx.campusScope = null;
    }
  };
  const exams = async (scope: string[] | null, query = '') => {
    const res = await get(scope, `/api/scores/exams${RANGE}${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as { data: Row[]; meta: { total: number } };
  };
  const pick = (rows: Row[]) =>
    rows
      .map((r) => [r.name, r.recordedCount, r.expectedCount, r.avgScore, r.failCount])
      // 同一天兩場校內考的先後看 id（隨機），比內容不比順序
      .sort((x, y) => String(x[0]).localeCompare(String(y[0])));

  it('不受限：兩校的校內考＋段考（兩校的學生都算）', async () => {
    const body = await exams(null);
    expect(pick(body.data)).toEqual([
      ['#3080 段考', 2, 3, 72.5, 1],
      ['c1 小考', 1, 2, 50, 1],
      ['c2 小考', 1, 1, 50, 1],
    ]);
  });

  it('受限一校：只有一校的校內考；段考只算一校的學生', async () => {
    const body = await exams([fx.c1]);
    expect(pick(body.data)).toEqual([
      ['#3080 段考', 1, 2, 55, 1],
      ['c1 小考', 1, 2, 50, 1],
    ]);
  });

  it('受限一校指名二校：整條擋下（403）', async () => {
    const res = await get([fx.c1], `/api/scores/exams${RANGE}&campusId=${fx.c2}`);
    expect(res.status).toBe(403);
  });

  it('空範圍：0 列', async () => {
    const body = await exams([]);
    expect(body.meta.total).toBe(0);
  });

  it('段考各班比較：受限一校只看到一校的班', async () => {
    const all = await get(null, `/api/school-exams/${fx.se}`);
    const allBody = (await all.json()) as {
      data: { summary: { byClass: Array<{ classId: string }> } };
    };
    expect(allBody.data.summary.byClass.map((c) => c.classId).sort()).toEqual(
      [fx.k1, fx.k2].sort(),
    );
    const scoped = await get([fx.c1], `/api/school-exams/${fx.se}`);
    const scopedBody = (await scoped.json()) as {
      data: { summary: { byClass: Array<{ classId: string; averageScore: number }> } };
    };
    expect(scopedBody.data.summary.byClass).toMatchObject([{ classId: fx.k1, averageScore: 55 }]);
  });

  it('段考名單帶頂欄分校：不受限指名二校只剩二校的學生；受限一校指名二校 403', async () => {
    const names = async (scope: string[] | null, query: string) => {
      const res = await get(scope, `/api/school-exams/${fx.se}/scores${query}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { data: Array<{ studentName: string }> }).data
        .map((r) => r.studentName)
        .sort();
    };
    expect(await names(null, '')).toEqual(['a', 'b']);
    expect(await names(null, `?campusId=${fx.c2}`)).toEqual(['b']);
    // 指名範圍外：全域分校守衛（middleware/auth.ts）整條擋下，同 /scores/exams
    const res = await get([fx.c1], `/api/school-exams/${fx.se}/scores?campusId=${fx.c2}`);
    expect(res.status).toBe(403);
  });
});
