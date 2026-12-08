import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#2899：建家長時同一個交易新建學生（公開申請一鍵轉入）**（保留類：開單路徑、授權範圍），對真 DB。
 *
 * - 關係字（父／母／其他）寫進這次掛上的每一個孩子（既有＋新建）
 * - 報名類：新學生報名到班＋第一張，同一個交易；受限者報到範圍內的班＝家長在他範圍內（不用另掛孩子）
 * - 報名不成（班在範圍外、額滿）在建帳號之前就擋：帳號建了收不回（`removeUser` 必 403）
 * - 試聽類：建一筆 pending 的 trial_requests，requested_by＝這位家長的帳號
 *
 * fixture：C1、C2 各一門課一個班；一位在 C1 有報名的既有孩子；月繳方案。帳號經 better-auth 建、刪（c2）。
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

const ctx: { orgId: string; userId: string; campusScope: string[] | null } = {
  orgId: '',
  userId: '',
  campusScope: null,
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
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('建家長時新建學生、報名、試聽（#2899）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = {
    ENVIRONMENT: 'contract',
    WEB_URL: 'http://localhost:4200',
    ALLOWED_ORIGINS: '',
    DATABASE_URL: DB,
    BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:8787',
    PLACEHOLDER_EMAIL_DOMAIN: 'phone.internal',
  };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const auth = createAuth(
    {
      DATABASE_URL: DB ?? '',
      BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
      BETTER_AUTH_URL: 'http://localhost:8787',
      WEB_URL: 'http://localhost:4200',
      ALLOWED_ORIGINS: '',
      LINE_CLIENT_ID: '',
      LINE_CLIENT_SECRET: '',
    } as never,
    () => undefined,
  );
  const fx = {
    c1: '',
    c2: '',
    course1: '',
    course2: '',
    class1: '',
    class2: '',
    fee: '',
    kid: '',
    school: '',
    otherOrg: '',
    otherSchool: '',
  };
  const email = () => `c2899-${crypto.randomUUID()}@example.com`;

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#2899 契約：建家長新學生') returning id",
      )
    )[0]!.id;
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [ctx.orgId],
    );
    for (const key of ['1', '2'] as const) {
      const [campus] = await q<{ id: string }>(
        'insert into campuses (org_id, name) values ($1, $2) returning id',
        [ctx.orgId, `c${key}`],
      );
      fx[`c${key}`] = campus!.id;
      const [course] = await q<{ id: string }>(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, campus!.id, `數學 c${key}`, subject!.id],
      );
      fx[`course${key}`] = course!.id;
      const [klass] = await q<{ id: string }>(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, campus!.id, course!.id, `班 c${key}`],
      );
      fx[`class${key}`] = klass!.id;
    }
    fx.fee = (
      await q<{ id: string }>(
        "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, 'm', 'monthly', 3100) returning id",
        [ctx.orgId],
      )
    )[0]!.id;
    fx.school = (
      await q<{ id: string }>(
        "insert into schools (org_id, name) values ($1, '某國中') returning id",
        [ctx.orgId],
      )
    )[0]!.id;
    // 別的機構的學校（P7：不屬於本機構的學校當作沒填）
    fx.otherOrg = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#2899 契約：別的機構') returning id",
      )
    )[0]!.id;
    fx.otherSchool = (
      await q<{ id: string }>(
        "insert into schools (org_id, name) values ($1, '別人的國中') returning id",
        [fx.otherOrg],
      )
    )[0]!.id;
    fx.kid = (
      await q<{ id: string }>(
        "insert into students (org_id, name, grade) values ($1, '既有的孩子', 'J1') returning id",
        [ctx.orgId],
      )
    )[0]!.id;
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, fx.class1, fx.kid],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (fx.otherOrg) {
      await q('delete from schools where org_id = $1', [fx.otherOrg]);
      await q('delete from organizations where id = $1', [fx.otherOrg]);
    }
    if (!ctx.orgId) return;
    const users = await q<{ user_id: string }>('select user_id from parents where org_id = $1', [
      ctx.orgId,
    ]);
    for (const sql of [
      'delete from trial_requests where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from parent_student_relations where parent_id in (select id from parents where org_id = $1)',
      'delete from parents where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schools where org_id = $1',
      'delete from fee_templates where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from invoice_no_counters where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
    const authCtx = await auth.$context;
    for (const { user_id } of users) {
      await q('delete from user_roles where user_id = $1', [user_id]);
      await authCtx.internalAdapter.deleteUser(user_id);
    }
  }, 120_000);

  const post = async (scope: 'all' | 'c1', body: Record<string, unknown>) => {
    ctx.campusScope = scope === 'all' ? null : [fx.c1];
    try {
      const res = await app.request(
        '/api/parents',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: '轉入家長', ...body }),
        },
        env,
      );
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    } finally {
      ctx.campusScope = null;
    }
  };
  const accounts = async (mail: string) =>
    (await q<{ n: number }>('select count(*)::int n from ba_user where email = $1', [mail]))[0]!.n;
  const newStudent = (name: string) => ({ name, grade: 'J2', schoolId: fx.school });
  const enrollC = (classId: string) => ({ classId, billingMode: 'monthly', feeTemplateId: fx.fee });

  it('不受限：新學生＋既有孩子都掛上、關係都寫「母」，學生的年級與學校照填', async () => {
    const { status, body } = await post('all', {
      email: email(),
      studentIds: [fx.kid],
      newStudent: newStudent('新來的甲'),
      relation: '母',
    });
    expect(status).toBe(201);
    expect(body['data'].studentCount).toBe(2);
    const rels = await q<{ student_id: string; relation: string }>(
      'select student_id, relation from parent_student_relations where parent_id = $1 order by student_id',
      [body['data'].id],
    );
    expect(rels.map((r) => r.relation)).toEqual(['母', '母']);
    expect(rels.map((r) => r.student_id).sort()).toEqual([fx.kid, body['newStudentId']].sort());
    const [s] = await q<{ grade: string; school_id: string }>(
      'select grade, school_id from students where id = $1',
      [body['newStudentId']],
    );
    expect(s).toEqual({ grade: 'J2', school_id: fx.school });
    expect(body['invoice']).toBeNull();
    expect(body['trialRequestId']).toBeNull();
  });

  it('受限 C1、報名類轉入 C1 的班：不用另掛孩子；報名 pending_payment＋第一張，家長在他範圍內', async () => {
    const { status, body } = await post('c1', {
      email: email(),
      newStudent: newStudent('新來的乙'),
      relation: '父',
      enroll: enrollC(fx.class1),
    });
    expect(status).toBe(201);
    const rows = await q<{ status: string; amount: string }>(
      `select e.status, ii.amount from enrollments e join invoice_items ii on ii.enrollment_id = e.id
        where e.student_id = $1 and e.class_id = $2`,
      [body['newStudentId'], fx.class1],
    );
    expect(rows.map((r) => r.status)).toEqual(['pending_payment']);
    expect(body['invoice'].amount).toBe(Number(rows[0]!.amount));
    expect(body['invoice'].amount).toBeGreaterThan(0);
    ctx.campusScope = [fx.c1];
    try {
      const detail = await app.request(`/api/parents/${body['data'].id}`, {}, env);
      expect(detail.status).toBe(200);
    } finally {
      ctx.campusScope = null;
    }
  });

  it('受限 C1、報到二校的班：404，帳號、學生都沒建', async () => {
    const mail = email();
    const { status, body } = await post('c1', {
      email: mail,
      newStudent: newStudent('新來的丙'),
      enroll: enrollC(fx.class2),
    });
    expect(status).toBe(404);
    expect(body['code']).toBe('CLASS_NOT_FOUND');
    expect(await accounts(mail)).toBe(0);
    const [n] = await q<{ n: number }>(
      "select count(*)::int n from students where org_id = $1 and name = '新來的丙'",
      [ctx.orgId],
    );
    expect(n!.n).toBe(0);
  });

  it('班額滿：400 OVER_QUOTA、講人話，帳號、學生、報名都沒建', async () => {
    await q('update classes set max_students = 1 where id = $1', [fx.class1]);
    try {
      const mail = email();
      const { status, body } = await post('all', {
        email: mail,
        newStudent: newStudent('新來的丁'),
        enroll: enrollC(fx.class1),
      });
      expect(status).toBe(400);
      expect(body['code']).toBe('OVER_QUOTA');
      expect(body['error']).toContain('這個班滿了');
      expect(await accounts(mail)).toBe(0);
      const [n] = await q<{ n: number }>(
        "select count(*)::int n from students where org_id = $1 and name = '新來的丁'",
        [ctx.orgId],
      );
      expect(n!.n).toBe(0);
    } finally {
      await q('update classes set max_students = 20 where id = $1', [fx.class1]);
    }
  });

  it('試聽類轉入：建一筆待處理的試聽申請，requested_by＝新家長的帳號，課程與班照目標', async () => {
    const { status, body } = await post('all', {
      email: email(),
      newStudent: newStudent('新來的戊'),
      relation: '其他',
      trial: {
        courseId: fx.course1,
        classId: fx.class1,
        preferredTimes: '週三晚上',
        note: '想先聽',
      },
    });
    expect(status).toBe(201);
    const [t] = await q<Record<string, unknown>>(
      `select t.status::text, t.student_id, t.course_id, t.class_id, t.preferred_times, t.note,
              t.requested_by = p.user_id as by_parent
         from trial_requests t, parents p where t.id = $1 and p.id = $2`,
      [body['trialRequestId'], body['data'].id],
    );
    expect(t).toEqual({
      status: 'pending',
      student_id: body['newStudentId'],
      course_id: fx.course1,
      class_id: fx.class1,
      preferred_times: '週三晚上',
      note: '想先聽',
      by_parent: true,
    });
  });

  it('受限 C1、試聽類只帶新學生：400 CHILDREN_REQUIRED，沒建帳號（要另掛範圍內既有孩子）', async () => {
    const mail = email();
    const { status, body } = await post('c1', {
      email: mail,
      newStudent: newStudent('新來的己'),
      trial: { courseId: fx.course1 },
    });
    expect(status).toBe(400);
    expect(body['code']).toBe('CHILDREN_REQUIRED');
    expect(await accounts(mail)).toBe(0);
  });

  // ── 審核突變補強（#2912 二讀）──
  it('受限 C1、試聽類指到二校的課程：404 COURSE_NOT_FOUND，帳號、學生、試聽申請都沒建（c1）', async () => {
    const mail = email();
    const { status, body } = await post('c1', {
      email: mail,
      studentIds: [fx.kid],
      newStudent: newStudent('新來的庚'),
      trial: { courseId: fx.course2 },
    });
    expect(status).toBe(404);
    expect(body['code']).toBe('COURSE_NOT_FOUND');
    expect(await accounts(mail)).toBe(0);
    const [n] = await q<{ s: number; t: number }>(
      `select (select count(*)::int from students where org_id = $1 and name = '新來的庚') s,
              (select count(*)::int from trial_requests where org_id = $1 and course_id = $2) t`,
      [ctx.orgId, fx.course2],
    );
    expect(n).toEqual({ s: 0, t: 0 });
  });

  it('新學生的學校是別的機構的：當作沒填（school_id null）', async () => {
    const { status, body } = await post('all', {
      email: email(),
      newStudent: { name: '新來的辛', grade: 'J2', schoolId: fx.otherSchool },
    });
    expect(status).toBe(201);
    const [s] = await q<{ school_id: string | null }>(
      'select school_id from students where id = $1',
      [body['newStudentId']],
    );
    expect(s!.school_id).toBeNull();
  });

  it('試聽的班不屬於那門課：試聽申請照建，班留空（class_id null）', async () => {
    const { status, body } = await post('all', {
      email: email(),
      newStudent: newStudent('新來的壬'),
      trial: { courseId: fx.course1, classId: fx.class2 },
    });
    expect(status).toBe(201);
    const [t] = await q<{ course_id: string; class_id: string | null }>(
      'select course_id, class_id from trial_requests where id = $1',
      [body['trialRequestId']],
    );
    expect(t).toEqual({ course_id: fx.course1, class_id: null });
  });
});
