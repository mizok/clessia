// scope-contract: POST /api/parents, POST /api/parents/batch-check, POST /api/parents/batch-import
/**
 * 新增前先問（#3762）：家長表單、申請轉入、Excel 匯入新建孩子時，系統裡有同名的學生要先問。
 *
 * - 家長帳號建了收不回，所以 409 一定在建帳號前：問了之後 `ba_user` 沒有多一筆
 * - 選「就是這位」：不建新學生；報名、試聽做在那位身上（f）；已經在那班就不重複報名、不開帳單
 * - 選的是停用的學生又要報名或試聽：擋，先到學生頁恢復（c）
 * - 選的要在這次的名單裡：別的機構、看不到、不同名的都 400
 * - 匯入：沒選的列整批 409；選「就是這位」只掛家長，不報名、不開帳單（d）
 */
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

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

run('新增家長／匯入時同名學生要先問（#3762）', () => {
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
    cA: '',
    cB: '',
    courseA: '',
    classA: '',
    classB: '',
    fee: '',
    wangA: '',
    wangB: '',
    lin: '',
    otherOrg: '',
    otherWang: '',
  };
  const email = () => `c3762-${crypto.randomUUID()}@example.com`;

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#3762 契約：同名家長') returning id",
      )
    )[0]!.id;
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [ctx.orgId],
    );
    for (const key of ['A', 'B'] as const) {
      const [campus] = await q<{ id: string }>(
        'insert into campuses (org_id, name) values ($1, $2) returning id',
        [ctx.orgId, `校${key}`],
      );
      fx[`c${key}`] = campus!.id;
      const [course] = await q<{ id: string }>(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, campus!.id, `數學${key}`, subject!.id],
      );
      if (key === 'A') fx.courseA = course!.id;
      const [klass] = await q<{ id: string }>(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, campus!.id, course!.id, `班${key}`],
      );
      fx[`class${key}`] = klass!.id;
    }
    fx.fee = (
      await q<{ id: string }>(
        "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, 'm', 'monthly', 3100) returning id",
        [ctx.orgId],
      )
    )[0]!.id;
    const student = async (org: string, name: string, active = true) =>
      (
        await q<{ id: string }>(
          "insert into students (org_id, name, grade, is_active) values ($1, $2, 'J2', $3) returning id",
          [org, name, active],
        )
      )[0]!.id;
    fx.wangA = await student(ctx.orgId, '王小明');
    fx.wangB = await student(ctx.orgId, '王小明');
    fx.lin = await student(ctx.orgId, '林小華', false);
    for (const [kid, klass] of [
      [fx.wangA, fx.classA],
      [fx.wangB, fx.classB],
    ] as const) {
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
        [ctx.orgId, klass, kid],
      );
    }
    fx.otherOrg = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#3762 契約：別的機構') returning id",
      )
    )[0]!.id;
    fx.otherWang = await student(fx.otherOrg, '王小明');
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (fx.otherOrg) {
      await q('delete from students where org_id = $1', [fx.otherOrg]);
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

  const post = async (
    path: string,
    body: Record<string, unknown>,
    scope: string[] | null = null,
  ) => {
    ctx.campusScope = scope;
    try {
      const res = await app.request(
        `/api${path}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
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
  const studentCount = async () =>
    (
      await q<{ n: number }>('select count(*)::int n from students where org_id = $1', [ctx.orgId])
    )[0]!.n;
  const enrollRows = async (kid: string, klass: string) =>
    q<{ status: string }>(
      'select status from enrollments where student_id = $1 and class_id = $2 order by created_at',
      [kid, klass],
    );
  const parentBody = (mail: string, extra: Record<string, unknown> = {}) => ({
    name: '同名家長',
    email: mail,
    newStudent: { name: ' 王 小明 ', grade: 'J2' },
    ...extra,
  });

  describe('POST /api/parents', () => {
    it('有同名沒選：409 帶名單，帳號沒建（ba_user 沒有多一筆）、學生沒建', async () => {
      const mail = email();
      const before = await studentCount();
      const r = await post('/parents', parentBody(mail));
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body['code']).toBe('SAME_NAME_STUDENTS');
      expect(r.body['students'].map((s: { studentId: string }) => s.studentId).sort()).toEqual(
        [fx.wangA, fx.wangB].sort(),
      );
      expect(r.body['hiddenElsewhere']).toBe(false);
      expect(await accounts(mail)).toBe(0);
      expect(await studentCount()).toBe(before);
    });

    it('選「是另一位」：照建新學生', async () => {
      const before = await studentCount();
      const r = await post('/parents', parentBody(email(), { sameName: 'new' }));
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body['newStudentId']).not.toBe(fx.wangA);
      expect(await studentCount()).toBe(before + 1);
    });

    it('選「就是這位」＋報名別班：不建學生，報名與第一張開在那位身上，回傳的 newStudentId 就是他', async () => {
      const before = await studentCount();
      const r = await post(
        '/parents',
        parentBody(email(), {
          sameName: { studentId: fx.wangA },
          enroll: { classId: fx.classB, billingMode: 'monthly', feeTemplateId: fx.fee },
        }),
      );
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body['newStudentId']).toBe(fx.wangA);
      expect(r.body['alreadyEnrolled']).toBe(false);
      expect(r.body['invoice']).not.toBeNull();
      expect(await studentCount()).toBe(before);
      expect(await enrollRows(fx.wangA, fx.classB)).toEqual([{ status: 'pending_payment' }]);
      const rel = await q(
        'select 1 from parent_student_relations where parent_id = $1 and student_id = $2',
        [r.body['data'].id, fx.wangA],
      );
      expect(rel).toHaveLength(1);
    });

    it('選「就是這位」、他已經在那班：不重複報名、不開帳單，回 alreadyEnrolled', async () => {
      const invoices = async () =>
        (
          await q<{ n: number }>('select count(*)::int n from invoices where org_id = $1', [
            ctx.orgId,
          ])
        )[0]!.n;
      const before = await invoices();
      const r = await post(
        '/parents',
        parentBody(email(), {
          sameName: { studentId: fx.wangB },
          enroll: { classId: fx.classB, billingMode: 'monthly', feeTemplateId: fx.fee },
        }),
      );
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body['alreadyEnrolled']).toBe(true);
      expect(r.body['invoice']).toBeNull();
      expect(await enrollRows(fx.wangB, fx.classB)).toEqual([{ status: 'active' }]);
      expect(await invoices()).toBe(before);
    });

    it('選了停用的學生又要試聽：409 請先恢復，帳號沒建；不報名不試聽只掛家長可以', async () => {
      const mail = email();
      const r = await post('/parents', {
        name: '同名家長',
        email: mail,
        newStudent: { name: '林小華', grade: 'J2' },
        sameName: { studentId: fx.lin },
        trial: { courseId: fx.courseA },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body['code']).toBe('SAME_NAME_STUDENT_INACTIVE');
      expect(await accounts(mail)).toBe(0);

      const ok = await post('/parents', {
        name: '同名家長',
        email: email(),
        newStudent: { name: '林小華', grade: 'J2' },
        sameName: { studentId: fx.lin },
      });
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(ok.body['newStudentId']).toBe(fx.lin);
      const [s] = await q<{ is_active: boolean }>('select is_active from students where id = $1', [
        fx.lin,
      ]);
      expect(s!.is_active).toBe(false);
    });

    it('選的不在名單裡（別的機構、不同名、看不到）：400，帳號沒建', async () => {
      for (const [studentId, scope] of [
        [fx.otherWang, null],
        [fx.lin, null],
        [fx.wangB, [fx.cA]],
      ] as const) {
        const mail = email();
        const r = await post(
          '/parents',
          parentBody(mail, {
            sameName: { studentId },
            ...(scope ? { studentIds: [fx.wangA] } : {}),
          }),
          scope as string[] | null,
        );
        expect(r.status, `${studentId} ${JSON.stringify(r.body)}`).toBe(400);
        expect(r.body['code']).toBe('SAME_NAME_CHOICE_INVALID');
        expect(await accounts(mail)).toBe(0);
      }
    });

    it('受限只管校A：名單只有看得到的那位，另一位只說「別的分校也有」', async () => {
      const r = await post('/parents', parentBody(email(), { studentIds: [fx.wangA] }), [fx.cA]);
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body['students'].map((s: { studentId: string }) => s.studentId)).toEqual([fx.wangA]);
      expect(r.body['hiddenElsewhere']).toBe(true);
    });
  });

  describe('匯入', () => {
    const row = (extra: Record<string, unknown> = {}) => ({
      parentName: '匯入家長',
      parentEmail: email(),
      studentName: '王小明',
      studentGrade: 'J2',
      studentSchool: '某國中',
      ...extra,
    });

    it('預檢列出同名的列與名單', async () => {
      const r = await post('/parents/batch-check', {
        rows: [row(), row({ studentName: '沒有同名' })],
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body['sameName']).toHaveLength(1);
      expect(r.body['sameName'][0].rowIndex).toBe(0);
      expect(r.body['sameName'][0].existingChildId).toBeNull();
      // 前面「是另一位，照樣新增」那則又建了一位王小明：名單＝這個機構所有的王小明
      const all = await q<{ id: string }>(
        "select id from students where org_id = $1 and replace(name, ' ', '') = '王小明'",
        [ctx.orgId],
      );
      expect(
        r.body['sameName'][0].students.map((s: { studentId: string }) => s.studentId).sort(),
      ).toEqual(all.map((s) => s.id).sort());
      expect(all.map((s) => s.id)).toEqual(expect.arrayContaining([fx.wangA, fx.wangB]));
    });

    it('有同名沒選：整批 409，帳號都沒建', async () => {
      const rows = [row({ studentName: '另一個人' }), row()];
      const r = await post('/parents/batch-import', { rows });
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect(r.body['code']).toBe('SAME_NAME_STUDENTS');
      expect(r.body['rows'].map((x: { rowIndex: number }) => x.rowIndex)).toEqual([1]);
      for (const x of rows) expect(await accounts(x.parentEmail as string)).toBe(0);
    });

    it('選「就是這位」＋選了班：只掛家長，不報名、不開帳單；選「是另一位」的照建照報名', async () => {
      const before = await studentCount();
      const r = await post('/parents/batch-import', {
        rows: [row({ sameName: { studentId: fx.wangA } }), row({ sameName: 'new' })],
        enroll: { classId: fx.classA, billingMode: 'monthly', feeTemplateId: fx.fee },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const [linked, created] = r.body['results'];
      expect(linked).toMatchObject({
        status: 'success',
        studentId: fx.wangA,
        linkedExisting: true,
      });
      expect(created.status).toBe('success');
      expect(created.studentId).not.toBe(fx.wangA);
      expect(r.body['enrolledCount']).toBe(1);
      expect(await studentCount()).toBe(before + 1);
      expect(await enrollRows(fx.wangA, fx.classA)).toEqual([{ status: 'active' }]);
    });

    it('選的不在名單裡：400，帳號沒建', async () => {
      const x = row({ sameName: { studentId: fx.otherWang } });
      const r = await post('/parents/batch-import', { rows: [x] });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(r.body['code']).toBe('SAME_NAME_CHOICE_INVALID');
      expect(await accounts(x.parentEmail as string)).toBe(0);
    });
  });
});
