import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { applyClassEnd } from '../lib/class-end';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { createServiceClientFromEnv } from '../lib/supabase';
import { withdrawWithSettlement } from '../lib/withdraw-settlement';
import { runDueWithdrawals, scheduleWithdrawal } from '../lib/withdrawal-schedule';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **R26（擁有者 12-25，#3361）：班級結束日之後的月份不開學費；這期當中結束的照原價、預覽提醒只上幾堂**，
 * 對真的本機 PostgREST（`classes!inner(name, end_date, campus_id)` 的 embed）＋Postgres 跑。
 *
 * fixture（月繳 3,000、2026-01-01 起、都是 active）：
 * - 甲在「寒假班」，班 2/10 結束 → 3 月整個月在結束日之後：預覽不列、開帳不開
 * - 乙、丙在「衝刺班」，班 3/10 結束，3 月有 3/3、3/10 兩堂（3/5 停課不算；3/24 在結束日之後不算）。
 *   停課那堂刻意排在結束日**之前**：排在之後會被「到結束日為止」先濾掉，拿掉停課條件也測不出來（#3388 G6）
 *   → 照原價各 3,000，預覽 `endingClasses` 一列：結束日 3/10、2 堂、2 筆報名
 * - 丁在「常態班」，沒有結束日 → 照舊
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
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', null);
      set('auth', {
        pool: {
          query: pool!.query.bind(pool),
          connect: pool!.connect.bind(pool),
          end: async () => undefined,
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('R26：班級結束日與整批開帳（#3361）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { winter: '', sprint: '', regular: '', 甲: '', 乙: '', 丙: '', 丁: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3361 契約：班級結束日')", []);
    const campus = await one('insert into campuses (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '本校',
    ]);
    const subject = await one('insert into subjects (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '數學',
    ]);
    const course = await one(
      'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
      [ctx.orgId, campus, '數學', subject],
    );
    const klass = (name: string, endDate: string | null) =>
      one(
        `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
         values ($1, $2, $3, $4, '2026-01-01', $5)`,
        [ctx.orgId, campus, course, name, endDate],
      );
    fx.winter = await klass('寒假班', '2026-02-10');
    fx.sprint = await klass('衝刺班', '2026-03-10');
    fx.regular = await klass('常態班', null);
    for (const [name, cls] of [
      ['甲', fx.winter],
      ['乙', fx.sprint],
      ['丙', fx.sprint],
      ['丁', fx.regular],
    ] as const) {
      fx[name] = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
        ctx.orgId,
        name,
      ]);
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'active', 'monthly', 3000, '2026-01-01')`,
        [ctx.orgId, cls, fx[name]],
      );
    }
    for (const [date, status] of [
      ['2026-03-03', 'scheduled'],
      ['2026-03-10', 'scheduled'],
      ['2026-03-05', 'cancelled'],
      ['2026-03-24', 'scheduled'],
    ] as const) {
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '18:00', '19:00', $4, 'unassigned')`,
        [ctx.orgId, fx.sprint, date, status],
      );
    }
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from enrollment_end_snapshots where org_id = $1',
      'delete from class_end_runs where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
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

  const call = async (path: string, body: unknown) => {
    const res = await app.request(
      `/api/billing-runs${path}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  /** 3 月開出的學費：學生名 → 金額 */
  const marchTuition = async () =>
    Object.fromEntries(
      (
        await q<{ name: string; amount: string }>(
          `select s.name, ii.amount from invoice_items ii
             join invoices i on i.id = ii.invoice_id join students s on s.id = i.student_id
            where i.org_id = $1 and ii.type = 'tuition' and ii.period_month = '2026-03-01'`,
          [ctx.orgId],
        )
      ).map((r) => [r.name, Number(r.amount)]),
    );

  it('預覽（按堂）：寒假班不列；衝刺班照原價、endingClasses 帶結束日與堂數；不寫入', async () => {
    const r = await call('/preview', { periodMonth: '2026-03' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ students: 3, tuitionEnrollments: 3, tuitionTotal: 9000 });
    expect(r.body['endingClasses']).toEqual([
      {
        classId: fx.sprint,
        className: '衝刺班',
        endDate: '2026-03-10',
        sessions: 2,
        enrollments: 2,
      },
    ]);
    expect(await marchTuition()).toEqual({});
  });

  it('預覽（按天）：堂數另外查，結束日前那堂停課不算（#3388 G6）', async () => {
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    try {
      const r = await call('/preview', { periodMonth: '2026-03' });
      expect(r.body['endingClasses']).toEqual([
        expect.objectContaining({ className: '衝刺班', sessions: 2, enrollments: 2 }),
      ]);
      expect(r.body['tuitionTotal']).toBe(9000);
    } finally {
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    }
  });

  it('開帳：甲（寒假班）不開；乙、丙照原價 3,000（不折算）；丁照舊', async () => {
    const r = await call('', { periodMonth: '2026-03' });
    expect(r.status).toBe(200);
    expect(await marchTuition()).toEqual({ 乙: 3000, 丙: 3000, 丁: 3000 });
    // 開過之後再預覽：已開的不再列，endingClasses 也跟著空
    const again = await call('/preview', { periodMonth: '2026-03' });
    expect(again.body).toMatchObject({ tuitionEnrollments: 0, endingClasses: [] });
  });

  it('4 月：衝刺班也整個月在結束日之後 → 只開丁', async () => {
    const r = await call('/preview', { periodMonth: '2026-04' });
    expect(r.body).toMatchObject({ tuitionEnrollments: 1, tuitionTotal: 3000, endingClasses: [] });
  });

  /**
   * #3459：班 5/15 提早收班，報名同一個交易改成退班、effective_to 收到 5/15（結束快照記原本是 active）。
   * 只看 active 的話 5 月的帳永遠不會開；照乙只收上到的：按堂 4 堂中 2 堂＝1,500，按天 31 天中 15 天＝1,452。
   * 己：快照原本是停權 → 不收；庚：自己退班（沒有快照）→ 照舊不收（#3478 另一張）
   */
  it('5 月：跟班一起結束的照收到結束那天；停權跟著結束的、自己退班的不收', async () => {
    const klass = await one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       select org_id, campus_id, course_id, '提早收班', '2026-05-01', '2026-05-15' from classes where id = $1`,
      [fx.regular],
    );
    const run = await one(
      `insert into class_end_runs (org_id, class_id, batch_id, class_end_date_before, end_date)
       values ($1, $2, gen_random_uuid(), '2026-06-30', '2026-05-15')`,
      [ctx.orgId, klass],
    );
    for (const [name, before] of [
      ['戊', 'active'],
      ['己', 'suspended'],
      ['庚', null],
    ] as const) {
      const kid = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
        ctx.orgId,
        name,
      ]);
      const enr = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount,
                                  effective_from, effective_to)
         values ($1, $2, $3, 'withdrawal', 'monthly', 3000, '2026-05-01', '2026-05-15')`,
        [ctx.orgId, klass, kid],
      );
      if (before) {
        await q(
          `insert into enrollment_end_snapshots (org_id, enrollment_id, run_id, status)
           values ($1, $2, $3, $4)`,
          [ctx.orgId, enr, run, before],
        );
      }
    }
    for (const [date, status] of [
      ['2026-05-05', 'completed'],
      ['2026-05-12', 'completed'],
      ['2026-05-19', 'cancelled'],
      ['2026-05-26', 'cancelled'],
    ] as const) {
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '18:00', '19:00', $4, 'unassigned')`,
        [ctx.orgId, klass, date, status],
      );
    }
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    try {
      const days = await call('/preview', { periodMonth: '2026-05' });
      expect(days.body).toMatchObject({ tuitionEnrollments: 2, tuitionTotal: 3000 + 1452 });
    } finally {
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    }
    const r = await call('', { periodMonth: '2026-05' });
    expect(r.status).toBe(200);
    const may = await q<{ name: string; amount: string }>(
      `select s.name, ii.amount from invoice_items ii
         join invoices i on i.id = ii.invoice_id join students s on s.id = i.student_id
        where i.org_id = $1 and ii.type = 'tuition' and ii.period_month = '2026-05-01'`,
      [ctx.orgId],
    );
    expect(Object.fromEntries(may.map((m) => [m.name, Number(m.amount)]))).toEqual({
      丁: 3000,
      戊: 1500,
    });
  });

  /**
   * #3459（n1、計畫席 12-26）：班 7/10 設定 7/30 結束，留了快照；之後才自己退班的不算跟班一起結束，照庚不收（#3478 另一張）。
   * 走真的收班與退班，不手寫快照：
   * - 辛：7/20 自己退班；壬：預定上到 7/20，隔天排程退
   * - 癸：沒退。7/25 班又停用（最後一堂 7/28 取消）→ 4 堂上 3 堂＝2,250。快照只留第一次的，
   *   所以不能拿快照那次的結束日（7/30）比：會連癸也不收
   */
  it('7 月：先設好未來的結束日，之後自己退班的不收；留到收班的照收到結束那天', async () => {
    const klass = await one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       select org_id, campus_id, course_id, '先設結束日', '2026-07-01', '2026-08-31' from classes where id = $1`,
      [fx.regular],
    );
    const enr = { 辛: '', 壬: '', 癸: '' };
    for (const name of ['辛', '壬', '癸'] as const) {
      const kid = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
        ctx.orgId,
        name,
      ]);
      enr[name] = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount,
                                  effective_from, created_at)
         values ($1, $2, $3, 'active', 'monthly', 3000, '2026-07-01', '2026-07-01')`,
        [ctx.orgId, klass, kid],
      );
    }
    for (const date of ['2026-07-07', '2026-07-14', '2026-07-21', '2026-07-28']) {
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned')`,
        [ctx.orgId, klass, date],
      );
    }
    const endClass = (today: string, endDate: string, deactivate: boolean) =>
      withTx(pool!, (db) =>
        applyClassEnd(db, {
          orgId: ctx.orgId,
          classId: klass,
          userId: ctx.userId,
          today,
          now: '12:00:00',
          endDate,
          deactivate,
          reason: '收班',
          batchId: crypto.randomUUID(),
          actorName: null,
        }),
      );
    expect(await endClass('2026-07-10', '2026-07-30', false)).toMatchObject({
      preview: { ending: [{}, {}, {}] },
    });

    const leave = {
      orgId: ctx.orgId,
      userId: ctx.userId,
      now: '12:00',
      lastDay: '2026-07-20',
      reason: '搬家',
      cancelMeals: [],
    };
    expect(
      await scheduleWithdrawal(pool!, { ...leave, enrollmentId: enr.壬, today: '2026-07-15' }),
    ).toMatchObject({ ok: true });
    expect(
      await withdrawWithSettlement(pool!, {
        ...leave,
        enrollmentId: enr.辛,
        today: '2026-07-20',
        invoices: [],
      }),
    ).toMatchObject({ ok: true, lastDay: '2026-07-20' });
    await withTx(pool!, (db) => runDueWithdrawals(db, '2026-07-21', [ctx.orgId]));
    expect(await q('select status from enrollments where id = $1', [enr.壬])).toEqual([
      { status: 'withdrawal' },
    ]);

    // 丁 3,000（常態班）＋癸 3,000：辛、壬不在裡面
    const before = await call('/preview', { periodMonth: '2026-07' });
    expect(before.body).toMatchObject({ tuitionEnrollments: 2, tuitionTotal: 6000 });

    expect(await endClass('2026-07-25', '2026-07-25', true)).toMatchObject({
      preview: { ending: [{ enrollmentId: enr.癸 }] },
    });
    const r = await call('', { periodMonth: '2026-07' });
    expect(r.status).toBe(200);
    const july = await q<{ name: string; amount: string }>(
      `select s.name, ii.amount from invoice_items ii
         join invoices i on i.id = ii.invoice_id join students s on s.id = i.student_id
        where i.org_id = $1 and ii.type = 'tuition' and ii.period_month = '2026-07-01'`,
      [ctx.orgId],
    );
    expect(Object.fromEntries(july.map((j) => [j.name, Number(j.amount)]))).toEqual({
      丁: 3000,
      癸: 2250,
    });
  });
});
