import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { ADVANCED_PERMISSIONS, BASIC_PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { SEED_ADMIN_ID } from '../test-utils/seed-borrow';

/**
 * 普通與高級管理員讀到的欄位（#3705），對真的本機 PostgREST＋Postgres 跑。
 * 哪幾支整支擋掉由 `mount-authz.spec.ts` 掃全部路由守；這裡守「讀得到、但少給欄位」的那幾支：
 * 人員清單、學生名單與詳情、報名列表，加上移除報名的預覽。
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

const ctx = { orgId: '', userId: SEED_ADMIN_ID, permissions: [] as string[], usePool: true };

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
      set('permissions', ctx.permissions);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', null);
      // 不給 pool＝人員列表走 query builder 那條
      if (ctx.usePool)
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

run('普通與高級讀到的欄位（#3705）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = {
    klass: '',
    campus: '',
    student: '',
    enrollment: '',
    teacher: '',
    admin: '',
    email: '',
    phone: `0999${String(Date.now()).slice(-6)}`,
  };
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
  let person = '';

  const LEVELS = { basic: BASIC_PERMISSIONS, advanced: ADVANCED_PERMISSIONS };
  const get = async (level: keyof typeof LEVELS, path: string, usePool = true) => {
    ctx.permissions = [...LEVELS[level]];
    ctx.usePool = usePool;
    const res = await app.request(path, {}, env);
    return { status: res.status, body: (await res.json()) as any };
  };

  beforeAll(async () => {
    ctx.orgId = await one("insert into organizations (name) values ('#3705 契約：兩級權限')", []);
    // 老師與家長是同一個自建帳號：要有 Email 與電話才驗得出「給不給」。
    // 不借 seed 的：seed 沒有電話，跑過 db:demo 才有
    fx.email = `c3705-${crypto.randomUUID()}@example.test`;
    const { user } = (await auth.api.createUser({
      body: {
        email: fx.email,
        name: '林老師',
        data: { orgId: ctx.orgId, phone: fx.phone },
      } as never,
    })) as { user: { id: string } };
    person = user.id;
    await q("insert into user_roles (user_id, role) values ($1, 'teacher')", [person]);
    fx.campus = await one(
      "insert into campuses (org_id, name, payment_info) values ($1, '本校', '測試專戶 999')",
      [ctx.orgId],
    );
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    const klass = (fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '數學班')",
      [ctx.orgId, fx.campus, course],
    ));
    const staff = (user: string, name: string) =>
      one(
        `insert into staff (org_id, user_id, display_name, birthday, notes)
         values ($1, $2, $3, '1990-01-01', '內部備註')`,
        [ctx.orgId, user, name],
      );
    fx.teacher = await staff(person, '林老師');
    fx.admin = await staff(SEED_ADMIN_ID, '王主任');
    for (const id of [fx.teacher, fx.admin])
      await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [id, fx.campus]);
    await q('insert into staff_subjects (staff_id, subject_id) values ($1, $2)', [
      fx.teacher,
      subject,
    ]);
    fx.student = await one(
      `insert into students (org_id, name, grade, email, address, notes)
       values ($1, '小明', 'J1', 'ming@example.test', '測試路 1 號', '花生過敏')`,
      [ctx.orgId],
    );
    const parent = await one(
      "insert into parents (org_id, user_id, name, notes) values ($1, $2, '明媽', '家長備註')",
      [ctx.orgId, person],
    );
    await q(
      `insert into parent_student_relations (parent_id, student_id, relation, is_primary)
       values ($1, $2, '母', true)`,
      [parent, fx.student],
    );
    fx.enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, status_reason, billing_mode, agreed_amount, adjustment_note, effective_from)
       values ($1, $2, $3, 'active', '家裡有事', 'monthly', 3000, '兄弟檔', '2026-01-01')`,
      [ctx.orgId, klass, fx.student],
    );
    await q(
      `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, created_by)
       values ($1, $2, '2099-01-31', '搬家', $3)`,
      [ctx.orgId, fx.enrollment, ctx.userId],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const table of [
      'enrollments',
      'audit_logs',
      'parents',
      'students',
      'classes',
      'courses',
      'staff',
      'subjects',
      'campuses',
    ])
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    await q('delete from organizations where id = $1', [ctx.orgId]);
    if (!person) return;
    await q('delete from user_roles where user_id = $1', [person]);
    await (await auth.$context).internalAdapter.deleteUser(person);
  });

  // 兩條取數路（SQL／query builder）條件各寫一份，都要驗
  describe.each([
    ['SQL', true],
    ['query builder', false],
  ])('人員清單（%s）', (_name, usePool) => {
    const list = (level: keyof typeof LEVELS, qs = '') => get(level, `/api/staff${qs}`, usePool);
    const names = (r: { body: any }) => r.body.data.map((s: any) => s.displayName).sort();

    it('普通：只有老師，只有六個欄位，沒有 summary', async () => {
      const { status, body } = await list('basic');
      expect(status).toBe(200);
      expect(Object.keys(body).sort()).toEqual(['data', 'meta']);
      expect(body.meta.total).toBe(1);
      expect(body.data).toEqual([
        {
          id: fx.teacher,
          displayName: '林老師',
          status: 'active',
          campusIds: [fx.campus],
          subjectIds: [expect.any(String)],
          subjectNames: ['數學'],
        },
      ]);
    });

    it('普通：指定 role=admin 也不會列出管理員', async () => {
      expect(names(await list('basic', '?role=admin'))).toEqual(['林老師']);
    });

    it('搜尋：普通只比姓名，拿 Email 去試找不到人；高級照舊找得到', async () => {
      const byEmail = `?search=${encodeURIComponent(fx.email)}`;
      expect(names(await list('basic', byEmail))).toEqual([]);
      expect(names(await list('advanced', byEmail))).toEqual(['林老師']);
      expect(names(await list('basic', `?search=${encodeURIComponent('林老')}`))).toEqual([
        '林老師',
      ]);
    });

    it('高級：全部的人、完整欄位、有 summary', async () => {
      const r = await list('advanced');
      expect(names(r)).toEqual(['林老師', '王主任'].sort());
      expect(r.body.summary).toBeDefined();
      expect(r.body.data.find((s: any) => s.id === fx.teacher)).toMatchObject({
        email: fx.email,
        notes: '內部備註',
        roles: expect.arrayContaining(['teacher']),
      });
    });
  });

  it('單筆人員：普通 403、高級 200', async () => {
    expect((await get('basic', `/api/staff/${fx.teacher}`)).status).toBe(403);
    expect((await get('advanced', `/api/staff/${fx.teacher}`)).status).toBe(200);
  });

  it('學生名單：普通沒有 Email 與地址，學生備註與家長電話照給', async () => {
    const basic = (await get('basic', '/api/students')).body.data[0];
    expect(basic).toMatchObject({
      name: '小明',
      email: null,
      address: null,
      notes: '花生過敏',
      parentNames: ['明媽'],
      primaryParentPhone: fx.phone,
    });
    expect((await get('advanced', '/api/students')).body.data[0]).toEqual({
      ...basic,
      email: 'ming@example.test',
      address: '測試路 1 號',
    });
  });

  it('學生詳情：普通的家長只有姓名、關係、電話；整包回應裡找不到任何 Email、地址、家長備註', async () => {
    const path = `/api/students/${fx.student}`;
    const basic = (await get('basic', path)).body.data;
    expect(basic).toMatchObject({ email: null, address: null, notes: '花生過敏', account: null });
    expect(basic.parents).toEqual([
      {
        id: expect.any(String),
        name: '明媽',
        relation: '母',
        phone: fx.phone,
        email: null,
        isPrimary: true,
      },
    ]);
    for (const secret of [fx.email, 'ming@example.test', '測試路', '家長備註'])
      expect(JSON.stringify(basic)).not.toContain(secret);

    const advanced = (await get('advanced', path)).body.data;
    expect(advanced).toMatchObject({ email: 'ming@example.test', address: '測試路 1 號' });
    expect(advanced.parents[0].email).toBe(fx.email);
  });

  it('報名列表：普通的金額與三個原因是空的，預定退班的日期與其他欄跟高級一樣', async () => {
    const path = `/api/enrollments?studentId=${fx.student}`;
    const advanced = (await get('advanced', path)).body.data[0];
    expect(advanced).toMatchObject({
      agreedAmount: 3000,
      adjustmentNote: '兄弟檔',
      statusReason: '家裡有事',
      scheduledWithdrawal: { lastDay: '2099-01-31', reason: '搬家' },
    });
    const { suspensions, ...rest } = advanced;
    expect(suspensions).toEqual([]);
    expect((await get('basic', path)).body.data[0]).toEqual({
      ...rest,
      agreedAmount: null,
      adjustmentNote: null,
      statusReason: null,
      scheduledWithdrawal: { lastDay: '2099-01-31', reason: null },
    });
  });

  it.each(['列表', '單筆'])('分校%s：普通沒有收款帳戶，其他欄跟高級一樣', async (kind) => {
    const read = async (level: keyof typeof LEVELS) => {
      const { body } = await get(level, `/api/campuses${kind === '單筆' ? `/${fx.campus}` : ''}`);
      return kind === '單筆' ? body.data : body.data[0];
    };
    const advanced = await read('advanced');
    expect(advanced.paymentInfo).toBe('測試專戶 999');
    expect(await read('basic')).toEqual({ ...advanced, paymentInfo: null });
  });

  // 這班沒有結束過，恢復預覽本來就回 400；這裡只驗過不過得了權限，內容由 class-reopen-3469 守
  it('結束與恢復班級的預覽：普通 403、高級過得了權限', async () => {
    const path = (kind: string) => `/api/classes/${fx.klass}/${kind}?endDate=2099-01-31`;
    expect((await get('basic', path('end-preview'))).status).toBe(403);
    expect((await get('basic', path('reopen-preview'))).status).toBe(403);
    expect((await get('advanced', path('end-preview'))).status).toBe(200);
    expect((await get('advanced', path('reopen-preview'))).status).toBe(400);
  });

  it('移除報名的預覽（有帳單金額）：普通 403、高級 200', async () => {
    const path = `/api/enrollments/${fx.enrollment}/removal`;
    expect((await get('basic', path)).status).toBe(403);
    expect((await get('advanced', path)).status).toBe(200);
  });
});
