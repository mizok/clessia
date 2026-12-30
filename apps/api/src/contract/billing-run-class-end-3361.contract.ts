import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { applyClassEnd } from '../lib/class-end';
import { periodSessions } from '../lib/period-sessions';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { createServiceClientFromEnv } from '../lib/supabase';
import { withdrawWithSettlement } from '../lib/withdraw-settlement';
import { runDueWithdrawals, scheduleWithdrawal } from '../lib/withdrawal-schedule';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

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
      'delete from schedules where class_id in (select id from classes where org_id = $1)',
      'delete from enrollment_end_snapshots where org_id = $1',
      'delete from class_end_runs where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from fee_templates where org_id = $1',
      'delete from billing_periods where org_id = $1',
      'delete from billing_calendars where org_id = $1',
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
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, class_end_run_id)
         values ($1, $2, $3, '18:00', '19:00', $4, 'unassigned', $5)`,
        [ctx.orgId, klass, date, status, status === 'cancelled' ? run : null],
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
        // 7 月還沒開帳：退班視窗當場開（這裡填 0，#3477）；之後整批開帳認得開過了，不再收
        unbilled: [{ periodMonth: '2026-07-01', billingPeriodId: null, amount: 0 }],
        keepNote: '退班時決定不收',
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
    // 辛的 0 元是退班時當場開的那張（#3477），整批開帳沒有再開；壬預定到期的排程退班不算帳，也沒開
    expect(Object.fromEntries(july.map((j) => [j.name, Number(j.amount)]))).toEqual({
      丁: 3000,
      癸: 2250,
      辛: 0,
    });
  });

  /**
   * 課還沒排完就收班（#3404／#3459，反方席驗算表 12-26）：固定課表上還沒產生的課補建成取消的，
   * 金額照「收班取消的課」算。期 2027/1/1–3/31；班原本上到 3/28、每週一一堂＝整期 12 堂。
   */
  const unfinished = async (
    name: string,
    o: {
      readonly weekdays: readonly number[];
      readonly sessions: readonly string[];
      readonly through: string | null;
      readonly endDate: string;
      readonly slotsTo?: string;
      readonly classEnd?: string | null;
      readonly template?: string;
      readonly billed?: string;
      readonly pack?: boolean;
      readonly before?: (klass: string) => Promise<unknown>;
    },
  ) => {
    const klass = await one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date, sessions_through)
       select org_id, campus_id, course_id, $2, '2027-01-01', $3, $4 from classes where id = $1`,
      [fx.regular, name, o.classEnd === undefined ? '2027-03-28' : o.classEnd, o.through],
    );
    for (const weekday of o.weekdays) {
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, effective_from, effective_to)
         values ($1, $2, '18:00', '19:00', '2027-01-01', $3)`,
        [klass, weekday, o.slotsTo ?? null],
      );
    }
    for (const date of o.sessions) {
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, created_at)
         values ($1, $2, $3, '18:00', '19:00', 'completed', 'unassigned', '2026-12-20')`,
        [ctx.orgId, klass, date],
      );
    }
    const kid = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
      ctx.orgId,
      name,
    ]);
    const enr = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount,
                                fee_template_id, effective_from, created_at)
       values ($1, $2, $3, 'active', $4::billing_mode, $5, $6, '2027-01-01', '2026-12-20')`,
      [
        ctx.orgId,
        klass,
        kid,
        o.pack ? 'session_pack' : o.template ? 'period' : 'monthly',
        o.template ? 15000 : 3000,
        o.template ?? null,
      ],
    );
    if (o.billed) {
      const inv = await one(
        `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
        [ctx.orgId, kid],
      );
      await q(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month)
         values ($1, $2, 'tuition', 3000, $3)`,
        [inv, enr, o.billed],
      );
    }
    await o.before?.(klass);
    const done = await withTx(pool!, (db) =>
      applyClassEnd(db, {
        orgId: ctx.orgId,
        classId: klass,
        userId: ctx.userId,
        today: o.endDate,
        now: '20:00:00',
        endDate: o.endDate,
        deactivate: false,
        reason: '收班',
        batchId: crypto.randomUUID(),
        actorName: null,
      }),
    );
    if (typeof done === 'string') throw new Error(done);
    const filled = await q<{ d: string; status: string; changes: number }>(
      `select s.session_date::text as d, s.status,
              (select count(*)::int from schedule_changes c where c.session_id = s.id) as changes
         from sessions s where s.class_id = $1 and s.class_end_run_id is not null order by 1`,
      [klass],
    );
    const [cls] = await q<{ through: string | null }>(
      'select sessions_through::text as through from classes where id = $1',
      [klass],
    );
    return { klass, enr, done, filled, dates: filled.map((f) => f.d), through: cls!.through };
  };
  /** 某一期開出的學費：學生名 → 金額 */
  const tuitionOf = async (names: readonly string[]) =>
    Object.fromEntries(
      (
        await q<{ name: string; amount: string }>(
          `select s.name, ii.amount from invoice_items ii
             join invoices i on i.id = ii.invoice_id join students s on s.id = i.student_id
            where i.org_id = $1 and ii.type = 'tuition' and s.name = any($2)`,
          [ctx.orgId, [...names]],
        )
      ).map((r) => [r.name, Number(r.amount)]),
    );
  const JAN = ['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25'];
  const FEB = ['2027-02-01', '2027-02-08', '2027-02-15', '2027-02-22'];
  const MAR = ['2027-03-01', '2027-03-08', '2027-03-15', '2027-03-22'];

  it('課沒排完就收班，月繳：補到月底，按堂 3,000×4÷8＝1,500、按天 1,452；排完的（含排除的假日）照原價 3,000', async () => {
    const half = await unfinished('沒排完', {
      weekdays: [1, 2],
      sessions: ['2027-01-04', '2027-01-05', '2027-01-11', '2027-01-12'],
      through: '2027-01-15',
      endDate: '2027-01-15',
    });
    // 只補到 1 月底（收費期最後一天早於班結束日 3/28）；直接是取消的、不寫課務異動
    expect(half.filled).toEqual(
      ['2027-01-18', '2027-01-19', '2027-01-25', '2027-01-26'].map((d) => ({
        d,
        status: 'cancelled',
        changes: 0,
      })),
    );
    expect(half.through).toBe('2027-01-31');
    expect(half.done.sessionIds).toEqual([]);
    expect(half.done.preview).toMatchObject({
      sessions: { count: 0 },
      unscheduled: { count: 4, first: '2027-01-18', last: '2027-01-26' },
    });

    // 1/25 是排課時排除的假日（已經排到 1/31）：1/22 收班後面沒有少上課，不補、照原價
    const finished = await unfinished('排完了', {
      weekdays: [1],
      sessions: JAN.slice(0, 3),
      through: '2027-01-31',
      endDate: '2027-01-22',
    });
    expect(finished.dates).toEqual([]);

    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    try {
      // 丁 3,000＋沒排完 1,452＋排完了 3,000（後面沒少上課＝本來就排到那天，#3501）
      const days = await call('/preview', { periodMonth: '2027-01' });
      expect(days.body['tuitionTotal']).toBe(3000 + 1452 + 3000);
    } finally {
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    }
    expect((await call('', { periodMonth: '2027-01' })).status).toBe(200);
    expect(await tuitionOf(['沒排完', '排完了'])).toEqual({ 沒排完: 1500, 排完了: 3000 });
  });

  it('課沒排完就收班，期繳：1/31 收班補 2、3 月 8 堂，按堂 15,000×4÷12＝5,000、按天 5,167', async () => {
    const calendar = await one("insert into billing_calendars (org_id, name) values ($1, '期')", [
      ctx.orgId,
    ]);
    const period = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '冬季', '2027-01-01', '2027-03-31')`,
      [ctx.orgId, calendar],
    );
    const template = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
       values ($1, '期繳', 'period', 15000, $2)`,
      [ctx.orgId, calendar],
    );
    const o = {
      weekdays: [1],
      sessions: JAN,
      through: '2027-01-31',
      endDate: '2027-01-31',
      template,
    };
    // 沒設班結束日：補到期末，3/29 也算（13 堂）。按天看的也是它：期 90 天讀 31 天
    expect((await unfinished('沒結束日', { ...o, classEnd: null })).dates).toEqual([
      ...FEB,
      ...MAR,
      '2027-03-29',
    ]);
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    try {
      const days = await call('/preview', { billingPeriodId: period });
      expect(days.body['tuitionTotal']).toBe(5167);
    } finally {
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    }
    const term = await unfinished('期繳', o);
    // 補到原本的班結束日 3/28（早於期末 3/31）：3/29 那個週一不算
    expect(term.dates).toEqual([...FEB, ...MAR]);
    expect(term.through).toBe('2027-03-28');
    // 固定課表也只設到 1/31：數不出來，不補、也不把「排到哪天」往後推（#3404 用天數當建議）
    const noSlots = await unfinished('沒課表', { ...o, slotsTo: '2027-01-31' });
    expect(noSlots).toMatchObject({ dates: [], through: '2027-01-31' });
    // 欄位是空的（舊班、展示資料）：退回看最後一堂
    expect((await unfinished('空欄', { ...o, through: null })).dates).toEqual([...FEB, ...MAR]);

    expect((await call('', { billingPeriodId: period })).status).toBe(200);
    expect(await tuitionOf(['期繳', '空欄', '沒結束日'])).toEqual({
      期繳: 5000,
      空欄: 5000,
      沒結束日: 4615, // 15,000×4÷13
    });
  });

  it('課沒排完就收班：沒記排到哪天的看最後一堂原本的日子（1/25 調到 2/3 算 1/25；純加課、補課不算）；只有堂數制的不補', async () => {
    const extra = async (klass: string) => {
      const add = (date: string, makeupFor: string | null = null) =>
        one(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, assignment_status, makeup_for_session_id)
           values ($1, $2, $3, '10:00', '11:00', 'unassigned', $4)`,
          [ctx.orgId, klass, date, makeupFor],
        );
      const change = (session: string, type: string, original: string | null) =>
        q(
          `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
           values ($1, $2, $3::schedule_change_type, 'single', $4)`,
          [ctx.orgId, session, type, original],
        );
      const moved = await add('2027-02-03');
      await change(moved, 'reschedule', '2027-01-25');
      await change(await add('2027-02-20'), 'creation', null);
      await add('2027-02-17', moved);
    };
    const o = { weekdays: [1], sessions: JAN.slice(0, 2), through: null, endDate: '2027-01-15' };
    const last = await unfinished('看最後一堂', { ...o, billed: '2027-02-01', before: extra });
    // 1/18 在最後一堂（原本 1/25）之前：刻意不上，不補
    expect(last.dates).toEqual(FEB);

    const pack = await unfinished('堂數制', { ...o, pack: true });
    expect(pack).toMatchObject({ dates: [], through: null });
  });

  it('課沒排完就收班：已開帳的下個月也補；收班前漏排的日子只列出來、不補；再提早一次不重複補', async () => {
    const billed = await unfinished('已開二月', {
      weekdays: [1],
      sessions: JAN.slice(0, 2),
      through: '2027-01-15',
      endDate: '2027-01-31',
      billed: '2027-02-01',
    });
    expect(billed.dates).toEqual(FEB);
    expect(billed.through).toBe('2027-02-28');
    expect(billed.done.preview.missedDates).toEqual(['2027-01-18', '2027-01-25']);

    const again = await withTx(pool!, (db) =>
      applyClassEnd(db, {
        orgId: ctx.orgId,
        classId: billed.klass,
        userId: ctx.userId,
        today: '2027-01-20',
        now: '20:00:00',
        endDate: '2027-01-20',
        deactivate: false,
        reason: '收班',
        batchId: crypto.randomUUID(),
        actorName: null,
      }),
    );
    expect(again).toMatchObject({ preview: { unscheduled: { count: 0 }, missedDates: [] } });
    const kept = await q<{ run: string }>(
      'select distinct class_end_run_id as run from sessions where class_id = $1 and class_end_run_id is not null',
      [billed.klass],
    );
    expect(kept).toHaveLength(1);

    // 復課就是一般的課：欄位清掉；其他更新不動它
    const one1 = 'select id from sessions where class_id = $1 and session_date = $2';
    const [feb1] = await q<{ id: string }>(one1, [billed.klass, FEB[0]]);
    await q("update sessions set start_time = '17:30' where id = $1", [feb1!.id]);
    const flag = async () =>
      (
        await q<{ set: boolean }>(
          'select class_end_run_id is not null as set from sessions where id = $1',
          [feb1!.id],
        )
      )[0]!.set;
    expect(await flag()).toBe(true);
    // 收班取消、時間＝收班那一刻（不是最後修改時間：之後被動到不能變成「開帳後才取消」）
    const feb = await periodSessions(pool!, {
      orgId: ctx.orgId,
      classIds: [billed.klass],
      period: { start: '2027-02-01', end: '2027-02-28' },
    });
    const [run1] = await q<{ at: Date }>(
      'select created_at as at from class_end_runs where class_id = $1 order by created_at limit 1',
      [billed.klass],
    );
    expect(feb.get(billed.klass)!.map((s) => [s.state, s.cancelledAt])).toEqual(
      FEB.map(() => ['class_ended', run1!.at.toISOString()]),
    );
    await q("update sessions set status = 'scheduled' where id = $1", [feb1!.id]);
    expect(await flag()).toBe(false);
  });
});
