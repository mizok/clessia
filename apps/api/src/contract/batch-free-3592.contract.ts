import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3592：批次報名可以選「這批不收費」**（保留類：開帳），對真 DB。
 *
 * 後端三條路、四支：加入學生（Excel 匯入同一支）、複製名單、匯入家長、新增家長。每支各走一次：
 * 報名當場正式、談定金額存 0、開 0 元單、原因寫在報名與明細；沒有財務權限、沒寫原因、堂數制都擋，一筆都沒寫。
 * 存 0 才會之後每期都是 0：接著開下個月的帳，再到計費設定清掉，確認照方案價。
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

const ctx = {
  orgId: '',
  userId: '',
  permissions: [...PERMISSIONS] as string[],
  /** 開帳那支直接拿 `c.get('auth')`；其餘由 getAuth 自己建 */
  auth: undefined as unknown,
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
      set('permissions', ctx.permissions);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', null);
      set('auth', ctx.auth);
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('整批不收費（#3592）', () => {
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
  const today = getCurrentTaipeiDateString();
  const REASON = '試用期間';
  const fx = { campus: '', course: '', fee: '', pack: '', free: '' };
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;

  let seq = 0;
  const klass = () =>
    one('insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)', [
      ctx.orgId,
      fx.campus,
      fx.course,
      `班 ${++seq}`,
    ]);
  const student = () =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
      ctx.orgId,
      `學生 ${++seq}`,
    ]);
  const email = () => `c3592-${crypto.randomUUID()}@example.com`;
  const plan = () => ({ billingMode: 'monthly', feeTemplateId: fx.fee });
  const freePlan = () => ({ ...plan(), freeReason: REASON });

  /** 整個機構現在有幾筆：擋下來的那次，前後要一模一樣 */
  const written = async () =>
    (
      await q<Record<string, number>>(
        `select (select count(*)::int from enrollments where org_id = $1) enrollments,
                (select count(*)::int from invoices where org_id = $1) invoices,
                (select count(*)::int from students where org_id = $1) students,
                (select count(*)::int from parents where org_id = $1) parents,
                (select count(*)::int from ba_user where email like 'c3592-%') accounts`,
        [ctx.orgId],
      )
    )[0];
  /** 那一班每筆報名與它開過的學費 */
  const enrolled = (classId: string) =>
    q(
      `select e.status::text, e.agreed_amount::int agreed, e.adjustment_note reason,
              (select json_agg(json_build_array(ii.amount::int, ii.note) order by ii.period_month)
                 from invoice_items ii where ii.enrollment_id = e.id) items
         from enrollments e where e.class_id = $1`,
      [classId],
    );

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3592 契約：整批不收費')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, 'C')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    const fee = (mode: string, amount: number, count: number | null) =>
      one(
        'insert into fee_templates (org_id, name, billing_mode, amount, session_count) values ($1, $2, $3, $4, $5)',
        [ctx.orgId, `${mode} ${amount}`, mode, amount, count],
      );
    fx.fee = await fee('monthly', 3100, null);
    fx.free = await fee('monthly', 0, null);
    fx.pack = await fee('session_pack', 6000, 10);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    const users = await q<{ id: string }>("select id from ba_user where email like 'c3592-%'");
    for (const sql of [
      'delete from trial_sessions where trial_request_id in (select id from trial_requests where org_id = $1)',
      'delete from trial_requests where org_id = $1',
      'delete from enrollment_requests where org_id = $1',
      'delete from attendance_records where org_id = $1',
      'delete from leave_requests where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from parent_student_relations where parent_id in (select id from parents where org_id = $1)',
      'delete from parents where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schools where org_id = $1',
      'delete from fee_templates where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from events where org_id = $1',
      'delete from schedules where class_id in (select id from classes where org_id = $1)',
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
    for (const { id } of users) {
      await q('delete from user_roles where user_id = $1', [id]);
      await authCtx.internalAdapter.deleteUser(id);
    }
  }, 120_000);

  const send = async (method: string, path: string, body: unknown) => {
    const res = await app.request(
      `/api${path}`,
      { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const post = (path: string, body: unknown) => send('POST', path, body);

  type Plan = Record<string, unknown>;
  /** 先備好要的資料，回傳「送出」：備資料的不算在前後比對裡 */
  const ENTRIES: ReadonlyArray<
    [string, (classId: string) => Promise<(p: Plan) => ReturnType<typeof post>>]
  > = [
    [
      '加入學生',
      async (classId) => {
        const id = await student();
        return (p) => post('/enrollments/batch', { classId, studentIds: [id], ...p });
      },
    ],
    [
      '複製名單',
      async (classId) => {
        const source = await klass();
        await q(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
           values ($1, $2, $3, 'active', 'monthly', 1000, '2026-01-01')`,
          [ctx.orgId, source, await student()],
        );
        return (p) =>
          post('/enrollments/copy-from-class', {
            sourceClassId: source,
            targetClassId: classId,
            statuses: ['active'],
            ...p,
          });
      },
    ],
    [
      '匯入家長',
      async (classId) => {
        const rows = [
          {
            parentName: '匯入家長',
            parentEmail: email(),
            studentName: `匯入 ${++seq}`,
            studentGrade: 'J1',
            studentSchool: '某國中',
          },
        ];
        return (p) => post('/parents/batch-import', { rows, enroll: { classId, ...p } });
      },
    ],
    [
      '新增家長',
      async (classId) => {
        const body = {
          name: '新家長',
          email: email(),
          newStudent: { name: `新生 ${++seq}`, grade: 'J1' },
        };
        return (p) => post('/parents', { ...body, enroll: { classId, ...p } });
      },
    ],
  ];

  describe.each(ENTRIES)('%s', (_name, prepare) => {
    it('不收費：當場正式、談定 0、開 0 元單、原因留著；照方案價的還是待繳費', async () => {
      const free = await klass();
      const r = await (await prepare(free))(freePlan());
      expect([200, 201], JSON.stringify(r.body)).toContain(r.status);
      expect(await enrolled(free)).toEqual([
        { status: 'active', agreed: 0, reason: REASON, items: [[0, REASON]] },
      ]);

      const paid = await klass();
      const p = await (await prepare(paid))(plan());
      expect([200, 201], JSON.stringify(p.body)).toContain(p.status);
      const [row] = (await enrolled(paid)) as Array<Record<string, any>>;
      expect(row).toMatchObject({ status: 'pending_payment', agreed: null, reason: null });
      expect(row!['items'][0][0]).toBeGreaterThan(0);
    });

    it('沒有財務權限：403，一筆都沒寫；方案本身 0 元也一樣', async () => {
      const go = await prepare(await klass());
      const before = await written();
      ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_finance');
      try {
        for (const feeTemplateId of [fx.fee, fx.free]) {
          expect(await go({ ...freePlan(), feeTemplateId })).toEqual({
            status: 403,
            body: { error: '不收費需要財務管理權限', code: 'FINANCE_REQUIRED' },
          });
        }
      } finally {
        ctx.permissions = [...PERMISSIONS];
      }
      expect(await written()).toEqual(before);
    });

    it('沒寫原因、選堂數制：400，一筆都沒寫', async () => {
      const go = await prepare(await klass());
      const before = await written();
      expect((await go({ ...plan(), freeReason: '  ' })).status).toBe(400);
      const pack = { billingMode: 'session_pack', feeTemplateId: fx.pack, sessionCount: 10 };
      expect((await go({ ...pack, freeReason: REASON })).status).toBe(400);
      expect(await written()).toEqual(before);
    });
  });

  it.each(ENTRIES.slice(0, 2))('%s：已經請好整天假的，那堂補成請假', async (_name, prepare) => {
    const classId = await klass();
    const go = await prepare(classId);
    const [{ id: kid }] = (await q<{ id: string }>(
      'select id from students where org_id = $1 order by created_at desc limit 1',
      [ctx.orgId],
    )) as [{ id: string }];
    const day = addDaysToDateString(today, 3);
    const event = await one(
      `insert into events (org_id, event_type, title, campus_id, event_date, start_time, end_time)
       values ($1, 'session', '課', $2, $3, '18:00', '20:00')`,
      [ctx.orgId, fx.campus, day],
    );
    await q(
      `insert into sessions (org_id, class_id, event_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, $4, '18:00', '20:00', 'scheduled', 'unassigned')`,
      [ctx.orgId, classId, event, day],
    );
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, $4, 'admin')`,
      [ctx.orgId, kid, day, ctx.userId],
    );
    expect((await go(freePlan())).status).toBe(200);
    expect(
      await q('select student_id, status::text from attendance_records where event_id = $1', [
        event,
      ]),
    ).toEqual([{ student_id: kid, status: 'on_leave' }]);
  });

  it('下個月開帳還是 0 元；到計費設定清掉談定金額，再下個月照方案價', async () => {
    const classId = await klass();
    const id = await student();
    await post('/enrollments/batch', { classId, studentIds: [id], ...freePlan() });
    /** n 個月後的 1 號 */
    const month = (n: number) => {
      const [y, m] = today.split('-').map(Number);
      return new Date(Date.UTC(y!, m! - 1 + n, 1)).toISOString().slice(0, 10);
    };
    const run = async (n: number) => {
      ctx.auth = {
        pool: {
          query: pool!.query.bind(pool),
          connect: pool!.connect.bind(pool),
          end: async () => undefined,
        },
      };
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${month(n)}T04:00:00Z`) });
      try {
        const r = await post('/billing-runs', { periodMonth: month(n).slice(0, 7) });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
      } finally {
        vi.useRealTimers();
        ctx.auth = undefined;
      }
    };
    await run(1);
    const [row] = (await enrolled(classId)) as Array<Record<string, any>>;
    expect(row!['items']).toEqual([
      [0, REASON],
      [0, REASON],
    ]);

    const [e] = await q<{ id: string }>('select id from enrollments where class_id = $1', [
      classId,
    ]);
    const change = { ...plan(), agreedAmount: null, adjustmentNote: null, sessionCount: null };
    const preview = await post(`/enrollments/${e!.id}/billing/preview`, change);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const { reissue, from } = preview.body['data'];
    const saved = await send('PUT', `/enrollments/${e!.id}/billing`, {
      ...change,
      expected: { reissue, from },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await run(2);
    const [after] = (await enrolled(classId)) as Array<Record<string, any>>;
    expect(after!['items'].map((i: [number, string]) => i[0])).toEqual([0, 0, 3100]);
  });
});
