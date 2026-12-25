// scope-contract: GET /api/parents
// scope-contract: GET /api/parents/:id
// scope-contract: POST /api/parents
// scope-contract: PUT /api/parents/:id
// scope-contract: PATCH /api/parents/:id/activate
// scope-contract: PATCH /api/parents/:id/deactivate
// scope-contract: PATCH /api/parents/:id/archive
// scope-contract: POST /api/parents/batch-check
// scope-contract: POST /api/parents/batch-import
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#2493 R10：家長匯入的電話／Email 反查不能帶出範圍外家長的姓名**（保留類：授權範圍），
 * 對真的本機 PostgREST＋Postgres 跑。
 *
 * 原本受限管理員在預檢（batch-check）填一支別校家長的電話，錯誤訊息就寫出那位家長是誰；匯入
 * （batch-import）的「名字不符」檢查排在範圍檢查前面，訊息同樣帶出姓名，範圍外那則也帶。等於用
 * 電話反查別校家長。裁定（11-13）：反查照樣擋（帳號就是那一位，建不出第二個），**範圍外的訊息不帶姓名**；
 * 範圍內照舊帶（受限者本來就看得到那位家長）。
 *
 * fixture：C1、C2 各一班；「別校家長甲」（有電話）的孩子只報在 C2。管理員只被指派 C1。
 * 帳號經 better-auth 的 API 建、刪，不直寫 ba_*（c2）。測完整個 org 刪掉。
 *
 * 下半是舊端點的契約認領（#2493 上半，盤點時範圍已 OK）：列表、單筆讀、改、啟用／停用／封存，
 * 受限 C1 看不到、動不了只在 C2 有孩子的家長（403、狀態沒變）；新增掛 C2 的孩子 403、什麼都沒建；不受限照常。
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

const OTHER = '別校家長甲';

run('家長匯入的反查不帶出範圍外家長姓名（#2493 R10）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  // POST / 要真的 better-auth（建帳號）與 pool（checkChildren）：由 getAuth 照 env 建
  const env = {
    ENVIRONMENT: 'contract',
    WEB_URL: 'http://localhost:4200',
    ALLOWED_ORIGINS: '',
    DATABASE_URL: DB,
    BETTER_AUTH_SECRET: 'contract-secret-at-least-32-characters-long',
    BETTER_AUTH_URL: 'http://localhost:8787',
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
  // 每次跑換一支電話：ba_user 的電話全域唯一，上一次沒收乾淨也不會撞
  const PHONE = `09${String(Date.now()).slice(-8)}`;
  const fx = {
    c1: '',
    c2: '',
    class1: '',
    class2: '',
    fee: '',
    parent: '',
    parentUser: '',
    student: '',
    createdUser: '',
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = (
      await q<{ id: string }>(
        "insert into organizations (name) values ('#2493 R10 契約：家長反查') returning id",
      )
    )[0]!.id;
    const [subject] = await q<{ id: string }>(
      "insert into subjects (org_id, name) values ($1, '數學') returning id",
      [ctx.orgId],
    );
    const classIn: Record<'1' | '2', string> = { '1': '', '2': '' };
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
      const [klass] = await q<{ id: string }>(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, campus!.id, course!.id, `班 c${key}`],
      );
      classIn[key] = klass!.id;
    }
    fx.class1 = classIn['1'];
    fx.class2 = classIn['2'];
    fx.fee = (
      await q<{ id: string }>(
        "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, 'm', 'monthly', 3100) returning id",
        [ctx.orgId],
      )
    )[0]!.id;
    const [student] = await q<{ id: string }>(
      "insert into students (org_id, name, grade) values ($1, '只在二校的孩子', 'P5') returning id",
      [ctx.orgId],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
      [ctx.orgId, classIn['2'], student!.id],
    );
    const { user } = (await auth.api.createUser({
      body: {
        email: `c2493-r10-${crypto.randomUUID()}@example.com`,
        name: OTHER,
        data: { phone: PHONE },
      },
    })) as { user: { id: string } };
    fx.parentUser = user.id;
    const [parent] = await q<{ id: string }>(
      'insert into parents (org_id, user_id, name) values ($1, $2, $3) returning id',
      [ctx.orgId, user.id, OTHER],
    );
    fx.parent = parent!.id;
    fx.student = student!.id;
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      fx.parent,
      student!.id,
    ]);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    // #2849 匯入建的家長帳號（不是 fixture 建的）：先記下來，刪完業務列再走 better-auth 刪
    const importedUsers = await q<{ user_id: string }>(
      'select user_id from parents where org_id = $1 and user_id <> $2',
      [ctx.orgId, fx.parentUser],
    );
    for (const sql of [
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from parent_student_relations where parent_id in (select id from parents where org_id = $1)',
      'delete from parents where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from fee_templates where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
    const authCtx = await auth.$context;
    for (const userId of [fx.parentUser, fx.createdUser, ...importedUsers.map((u) => u.user_id)]) {
      if (!userId) continue;
      await q('delete from user_roles where user_id = $1', [userId]);
      await authCtx.internalAdapter.deleteUser(userId);
    }
  }, 120_000);

  const send = async (scope: 'all' | 'c1', path: string, body: unknown) => {
    ctx.campusScope = scope === 'all' ? null : [fx.c1];
    try {
      return await app.request(
        path,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        env,
      );
    } finally {
      ctx.campusScope = null;
    }
  };
  /** 受限者匯入一定要選班（#2849）：報到 C1 的班 */
  const enrollC1 = () => ({ classId: fx.class1, billingMode: 'monthly', feeTemplateId: fx.fee });
  const post = async (scope: 'all' | 'c1', path: string, rows: unknown[]) => {
    ctx.campusScope = scope === 'all' ? null : [fx.c1];
    try {
      const res = await app.request(
        path,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            path.endsWith('batch-import') && scope === 'c1'
              ? { rows, enroll: enrollC1() }
              : { rows },
          ),
        },
        env,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    } finally {
      ctx.campusScope = null;
    }
  };

  describe('POST /api/parents/batch-check', () => {
    const contactErrors = async (scope: 'all' | 'c1') => {
      // 第二列跟既有家長同名：batch-check 的 Step 2 查不到任何同名家長時會提早回空結果，
      // 電話／Email 反查（Step 5）根本不跑 —— 那是另一個既有問題（另報），這裡先讓 Step 5 跑得到
      const body = (await post(scope, '/api/parents/batch-check', [
        { parentName: '另一個名字', parentPhone: PHONE },
        { parentName: OTHER },
      ])) as { errors: { rowIndex: number; type: string; message: string }[] };
      return body.errors.filter(
        (e) => e.rowIndex === 0 && e.type === 'contact_belongs_to_another_parent',
      );
    };

    it('受限 C1、電話是別校家長的：照樣擋，但訊息不帶那位家長的姓名', async () => {
      const errors = await contactErrors('c1');
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).not.toContain(OTHER);
      expect(errors[0]!.message).toContain('不在你分校範圍內');
    });

    it('不受限：照舊寫出是哪一位家長（防過度擋）', async () => {
      const errors = await contactErrors('all');
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toContain(OTHER);
    });
  });

  describe('POST /api/parents/batch-import', () => {
    const kid = (parentName: string) => ({
      parentName,
      parentPhone: PHONE,
      studentName: '新的孩子',
      studentGrade: 'P5',
      studentSchool: '某國小',
    });
    const importRow = async (parentName: string) => {
      const body = (await post('c1', '/api/parents/batch-import', [kid(parentName)])) as {
        results: { status: string; error?: string }[];
      };
      return body.results[0]!;
    };

    // #3301：電話是別人家長的 → 整批 400 帶列號（原本這一筆 failed）；範圍外照樣不帶姓名
    it.each(['c1', 'all'] as const)(
      '%s：電話是別的家長的、名字不同 → 400 帶列號，什麼都沒建；只有看得到那位家長的人才寫姓名',
      async (scope) => {
        const good = { ...kid('好家長'), parentPhone: `09${String(Date.now() + 7).slice(-8)}` };
        const res = await send(scope, '/api/parents/batch-import', {
          rows: [good, { ...kid('另一個名字'), rowNumber: 5 }],
          ...(scope === 'c1' ? { enroll: enrollC1() } : {}),
        });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { code: string; error: string };
        expect(body.code).toBe('IMPORT_ROWS_INVALID');
        expect(body.error).toMatch(/^第 5 列：此電話／Email 已屬於/);
        expect(body.error.includes(OTHER)).toBe(scope === 'all');
        const [n] = await q<{ n: number }>('select count(*)::int n from ba_user where phone = $1', [
          good.parentPhone,
        ]);
        expect(n!.n).toBe(0);
      },
    );

    it('受限 C1、同名同電話（要合併到別校家長）：這一筆失敗，訊息不帶姓名', async () => {
      const r = await importRow(OTHER);
      expect(r.status).toBe('failed');
      expect(r.error).not.toContain(OTHER);
    });

    it('兩次都沒有把孩子掛到別校家長底下', async () => {
      const [n] = await q<{ n: number }>(
        'select count(*)::int n from parent_student_relations where parent_id = $1',
        [fx.parent],
      );
      expect(n!.n).toBe(1);
    });
  });

  // ── 舊端點認領（#2493 上半） ──
  const call = async (scope: 'all' | 'c1', method: string, path: string, body?: unknown) => {
    ctx.campusScope = scope === 'all' ? null : [fx.c1];
    try {
      return await app.request(
        `/api/parents${path}`,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        env,
      );
    } finally {
      ctx.campusScope = null;
    }
  };
  /**
   * **#2849：受限管理員匯入的家長與孩子，匯入完自己看得到。** 孩子沒報名就不屬於任何分校，
   * 所以受限者匯入一定要選他範圍內的班：每位新孩子報名並開第一張，同一個交易；報名不成整批不建，
   * 這次新建的家長帳號也收回（不然留下沒孩子的家長，重匯會撞「不在範圍內」）。
   */
  describe('POST /api/parents/batch-import 匯入時報名（#2849）', () => {
    const newRow = (phone: string, studentName: string) => ({
      parentName: `匯入家長${phone.slice(-4)}`,
      parentPhone: phone,
      studentName,
      studentGrade: 'P5',
      studentSchool: '某國小',
    });
    const phone = () => `09${String(Date.now() + Math.floor(Math.random() * 1e6)).slice(-8)}`;
    const parentsWithPhone = async (p: string) =>
      (
        await q<{ n: number }>(
          `select count(*)::int n from parents pa join ba_user u on u.id = pa.user_id
            where pa.org_id = $1 and u.phone = $2`,
          [ctx.orgId, p],
        )
      )[0]!.n;

    it('受限 C1 沒選班：400 CLASS_REQUIRED，沒建任何家長', async () => {
      const p = phone();
      const res = await send('c1', '/api/parents/batch-import', { rows: [newRow(p, '甲')] });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('CLASS_REQUIRED');
      expect(await parentsWithPhone(p)).toBe(0);
    });

    it('受限 C1 選了二校的班：404，沒建任何家長', async () => {
      const p = phone();
      const res = await send('c1', '/api/parents/batch-import', {
        rows: [newRow(p, '乙')],
        enroll: { ...enrollC1(), classId: fx.class2 },
      });
      expect(res.status).toBe(404);
      expect(await parentsWithPhone(p)).toBe(0);
    });

    it('受限 C1 選 C1 的班：孩子報名＋開第一張，匯入完列得到、點得進去', async () => {
      const p = phone();
      const res = await send('c1', '/api/parents/batch-import', {
        rows: [newRow(p, '丙'), newRow(p, '丁')],
        enroll: enrollC1(),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        parentsCreated: number;
        studentsCreated: number;
        enrolledCount: number;
        invoicedTotal: number;
        results: { status: string; parentId: string; studentId: string }[];
      };
      expect(body.results.map((r) => r.status)).toEqual(['success', 'success']);
      expect([body.parentsCreated, body.studentsCreated, body.enrolledCount]).toEqual([1, 2, 2]);
      const rows = await q<{ status: string; amount: string }>(
        `select e.status, ii.amount from enrollments e
           join invoice_items ii on ii.enrollment_id = e.id
          where e.class_id = $1 and e.student_id = any($2::uuid[])`,
        [fx.class1, body.results.map((r) => r.studentId)],
      );
      expect(rows.map((r) => r.status)).toEqual(['pending_payment', 'pending_payment']);
      // 選班這條路徑的孩子也照 Excel 寫學校（跟不選班那條同一個比對）
      const schools = await q<{ name: string | null }>(
        `select sc.name from students s left join schools sc on sc.id = s.school_id
          where s.id = any($1::uuid[])`,
        [body.results.map((r) => r.studentId)],
      );
      expect(schools.map((r) => r.name)).toEqual(['某國小', '某國小']);
      expect(body.invoicedTotal).toBe(rows.reduce((s, r) => s + Number(r.amount), 0));
      expect(body.invoicedTotal).toBeGreaterThan(0);
      // 症狀本身：受限者自己匯入的人找得到
      const parentId = body.results[0]!.parentId;
      expect((await call('c1', 'GET', `/${parentId}`)).status).toBe(200);
      const list = JSON.stringify(await (await call('c1', 'GET', '?pageSize=100')).json());
      expect(list).toContain(parentId);
    });

    it('名額不夠：400 OVER_QUOTA，學生、報名都沒建，這次新建的家長帳號收回', async () => {
      await q('update classes set max_students = 0 where id = $1', [fx.class1]);
      try {
        const p = phone();
        const res = await send('c1', '/api/parents/batch-import', {
          rows: [newRow(p, '戊')],
          enroll: enrollC1(),
        });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { code: string }).code).toBe('OVER_QUOTA');
        expect(await parentsWithPhone(p)).toBe(0);
        const [u] = await q<{ n: number }>('select count(*)::int n from ba_user where phone = $1', [
          p,
        ]);
        expect(u!.n).toBe(0);
        const [st] = await q<{ n: number }>(
          "select count(*)::int n from students where org_id = $1 and name = '戊'",
          [ctx.orgId],
        );
        expect(st!.n).toBe(0);
      } finally {
        await q('update classes set max_students = 20 where id = $1', [fx.class1]);
      }
    });

    /** #3301：檔內同一位學生寫了兩列，原本建兩個同名學生、各開一張帳單 */
    describe('檔內重複列（#3301）', () => {
      const kidsAndInvoices = async (parentId: string) => {
        const [r] = await q<{ kids: number; invoices: number; enrollments: number }>(
          `select count(distinct s.id)::int kids, count(distinct i.id)::int invoices,
                  count(distinct e.id)::int enrollments
             from parent_student_relations r join students s on s.id = r.student_id
             left join invoices i on i.student_id = s.id
             left join enrollments e on e.student_id = s.id
            where r.parent_id = $1`,
          [parentId],
        );
        return r;
      };
      type Result = {
        studentsCreated: number;
        enrolledCount: number;
        results: { status: string; parentId: string; studentId: string; error?: string }[];
      };

      it('選了班、同一位寫兩列：一位學生、一筆報名、一張帳單，兩列都回那一位', async () => {
        const p = phone();
        // 名額只剩一個：重複列不能佔名額
        const [{ n }] = (await q<{ n: number }>(
          "select count(*)::int n from enrollments where class_id = $1 and status in ('active', 'pending_payment')",
          [fx.class1],
        )) as [{ n: number }];
        await q('update classes set max_students = $2 where id = $1', [fx.class1, n + 1]);
        try {
          const res = await send('c1', '/api/parents/batch-import', {
            rows: [newRow(p, '庚'), newRow(p, ' 庚 ')],
            enroll: enrollC1(),
          });
          expect(res.status).toBe(200);
          const body = (await res.json()) as Result;
          expect([body.studentsCreated, body.enrolledCount]).toEqual([1, 1]);
          expect(body.results.map((r) => r.status)).toEqual(['success', 'success']);
          expect(body.results[1]!.studentId).toBe(body.results[0]!.studentId);
          expect(await kidsAndInvoices(body.results[0]!.parentId)).toEqual({
            kids: 1,
            invoices: 1,
            enrollments: 1,
          });
          // 同一份檔再匯一次：系統裡已經有這位，不新建、不再開單
          await q('update classes set max_students = 20 where id = $1', [fx.class1]);
          const again = (await (
            await send('c1', '/api/parents/batch-import', {
              rows: [newRow(p, '庚')],
              enroll: enrollC1(),
            })
          ).json()) as Result;
          expect([again.studentsCreated, again.enrolledCount]).toEqual([0, 0]);
          expect(again.results[0]!.studentId).toBe(body.results[0]!.studentId);
          expect((await kidsAndInvoices(body.results[0]!.parentId))!.invoices).toBe(1);
        } finally {
          await q('update classes set max_students = 20 where id = $1', [fx.class1]);
        }
      });

      it('一列寫電話、一列寫 Email，對到系統裡同一位家長：一樣只建一位、開一張；資料不同的那列失敗', async () => {
        const p = phone();
        const email = `c3301-${p}@example.com`;
        const first = (await (
          await send('all', '/api/parents/batch-import', {
            rows: [{ ...newRow(p, '辛'), parentEmail: email }],
          })
        ).json()) as Result;
        const parentId = first.results[0]!.parentId;
        const byEmail = (over = {}) => ({
          ...newRow(p, '壬'),
          parentPhone: undefined,
          parentEmail: email,
          ...over,
        });
        const body = (await (
          await send('all', '/api/parents/batch-import', {
            rows: [
              newRow(p, '壬'),
              byEmail(),
              byEmail({ studentName: '癸' }),
              {
                ...newRow(p, '癸'),
                studentGrade: 'P6',
              },
            ],
            enroll: enrollC1(),
          })
        ).json()) as Result;
        expect(body.results.map((r) => r.status)).toEqual([
          'success',
          'success',
          'success',
          'failed',
        ]);
        expect(body.results[3]!.error).toBe('跟第 3 列是同一位學生，但資料不同');
        expect(body.results[1]!.studentId).toBe(body.results[0]!.studentId);
        // 辛、壬、癸各一位；辛沒報名，壬、癸各一張
        expect(await kidsAndInvoices(parentId)).toEqual({ kids: 3, invoices: 2, enrollments: 2 });
      });

      it('同一位學生但年級不同：400 帶列號，家長、學生都沒建', async () => {
        const p = phone();
        const res = await send('c1', '/api/parents/batch-import', {
          rows: [newRow(p, '子'), { ...newRow(p, '子'), studentGrade: 'P6' }],
          enroll: enrollC1(),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error:
            '第 1 列：跟第 2 列是同一位學生，但資料不同；第 2 列：跟第 1 列是同一位學生，但資料不同',
          code: 'IMPORT_ROWS_INVALID',
        });
        expect(await parentsWithPhone(p)).toBe(0);
      });

      it('預檢標出重複列、資料不同的列、同電話不同家長的列（用畫面上的序號）', async () => {
        const [p, p2] = [phone(), phone()];
        const body = (await post('all', '/api/parents/batch-check', [
          { ...newRow(p, '丑'), rowNumber: 2 },
          { ...newRow(p, '丑'), rowNumber: 3 },
          { ...newRow(p2, '寅'), rowNumber: 6 },
          { ...newRow(p2, '寅'), studentSchool: '別的國小', rowNumber: 7 },
          { ...newRow(p, '卯'), parentName: '別人', rowNumber: 8 },
        ])) as {
          warnings: { rowIndex: number; type: string; message: string }[];
          errors: { rowIndex: number; message: string }[];
        };
        expect(body.warnings.filter((w) => w.type === 'duplicate_in_file')).toEqual([
          { rowIndex: 1, type: 'duplicate_in_file', message: '跟第 2 列重複，只會匯入一次' },
        ]);
        expect(body.errors.map((e) => [e.rowIndex, e.message])).toEqual([
          [2, '跟第 7 列是同一位學生，但資料不同'],
          [3, '跟第 6 列是同一位學生，但資料不同'],
          [4, '電話／Email 跟第 2 列一樣，但家長姓名不同'],
        ]);
      });
    });

    it('不受限可以不選班：只建人，孩子沒有報名（照舊）', async () => {
      const p = phone();
      const res = await send('all', '/api/parents/batch-import', { rows: [newRow(p, '己')] });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        enrolledCount: number;
        results: { status: string; studentId: string }[];
      };
      expect(body.results[0]!.status).toBe('success');
      expect(body.enrolledCount).toBe(0);
      const [e] = await q<{ n: number }>(
        'select count(*)::int n from enrollments where student_id = $1',
        [body.results[0]!.studentId],
      );
      expect(e!.n).toBe(0);
    });
  });

  const row = async () =>
    (
      await q<{ status: string; notes: string | null }>(
        'select status, notes from parents where id = $1',
        [fx.parent],
      )
    )[0]!;

  it('GET /：受限 C1 列不到別校家長；不受限列得到', async () => {
    const names = async (scope: 'all' | 'c1') =>
      JSON.stringify(await (await call(scope, 'GET', '?pageSize=100')).json());
    expect(await names('c1')).not.toContain(OTHER);
    expect(await names('all')).toContain(OTHER);
  });

  it('GET /:id、PUT /:id：受限 C1 → 403、沒改；不受限照常', async () => {
    const read = await call('c1', 'GET', `/${fx.parent}`);
    expect(read.status).toBe(403);
    expect(JSON.stringify(await read.json())).not.toContain(OTHER);
    expect((await call('c1', 'PUT', `/${fx.parent}`, { notes: '被改了' })).status).toBe(403);
    expect((await row()).notes).toBeNull();
    expect((await call('all', 'GET', `/${fx.parent}`)).status).toBe(200);
    expect((await call('all', 'PUT', `/${fx.parent}`, { notes: '不受限改的' })).status).toBe(200);
    expect((await row()).notes).toBe('不受限改的');
  });

  it('PATCH 停用／啟用／封存：受限 C1 → 403、狀態沒變；不受限照常（封存放最後）', async () => {
    for (const action of ['deactivate', 'activate', 'archive']) {
      expect((await call('c1', 'PATCH', `/${fx.parent}/${action}`)).status).toBe(403);
      expect((await row()).status).toBe('active');
    }
    expect((await call('all', 'PATCH', `/${fx.parent}/deactivate`)).status).toBe(200);
    expect((await row()).status).toBe('inactive');
    expect((await call('all', 'PATCH', `/${fx.parent}/activate`)).status).toBe(200);
    expect((await row()).status).toBe('active');
    expect((await call('all', 'PATCH', `/${fx.parent}/archive`)).status).toBe(200);
    expect((await row()).status).toBe('archived');
  });

  it('POST /：受限 C1 掛 C2 的孩子 → 403、沒建家長；不受限照常 201', async () => {
    const count = async () =>
      (
        await q<{ n: number }>('select count(*)::int n from parents where org_id = $1', [ctx.orgId])
      )[0]!.n;
    const before = await count();
    const body = (email: string) => ({ name: '新家長', email, studentIds: [fx.student] });
    const denied = await call('c1', 'POST', '', body(`c2493-p-${crypto.randomUUID()}@example.com`));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: 'STUDENT_OUT_OF_SCOPE' });
    expect(await count()).toBe(before);
    const ok = await call('all', 'POST', '', body(`c2493-p-${crypto.randomUUID()}@example.com`));
    expect(ok.status).toBe(201);
    const { data } = (await ok.json()) as { data: { id: string } };
    fx.createdUser = (
      await q<{ user_id: string }>('select user_id from parents where id = $1', [data.id])
    )[0]!.user_id;
    expect(await count()).toBe(before + 1);
  });
});
