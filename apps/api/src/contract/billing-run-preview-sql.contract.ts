import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **開帳預覽的 SQL 條件**（開帳入口搬家 12-07，#2856 二讀），對真的本機 Postgres 跑。
 *
 * 預覽的餐費合計、續課略過、「這個月開過幾張」是新寫的 SQL／查詢；單元測試的替身照字串比對，
 * 條件寫錯（或被刪掉）它看不出來。每個條件放一筆「條件拿掉就會被算進來」的資料：
 * - 已開進帳單的餐（invoice_item_id 有值）、訂了但不收費的餐 → 不進餐費合計
 * - 已處理（resolved）的續課 → 期 run 不略過；處理中（pending）的才略過
 * - 月繳學生有處理中的續課 → 月 run 照開（只有期 run 會被續課擋，同 billStudent）
 * - 作廢的「YYYY-MM 帳務作業」帳單 → 不算這個月開過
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
      // 開帳寫入走 withTx（#1943），要 connect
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

run('開帳預覽的 SQL 條件（#2856）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = {
    period: '',
    month: '',
    stamped: '',
    paused: '',
    resolved: '',
    klass: '',
    campus: '',
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#2856 契約：開帳預覽')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    const campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [
      ctx.orgId,
    ]);
    const course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus, subject],
    );
    const klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '班')",
      [ctx.orgId, campus, course],
    );
    fx.klass = klass;
    fx.campus = campus;
    const calendar = await one(
      "insert into billing_calendars (org_id, name) values ($1, '學期制')",
      [ctx.orgId],
    );
    const template = await one(
      "insert into fee_templates (org_id, name, billing_mode, amount, calendar_id) values ($1, '期繳', 'period', 5000, $2)",
      [ctx.orgId, calendar],
    );
    fx.period = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '春', '2026-02-01', '2026-07-31')`,
      [ctx.orgId, calendar],
    );
    const student = (name: string) =>
      one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [ctx.orgId, name]);
    const enroll = (studentId: string, mode: 'monthly' | 'period') =>
      one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, fee_template_id, effective_from)
         values ($1, $2, $3, 'active', $4, $5, $6, '2026-01-01')`,
        [
          ctx.orgId,
          klass,
          studentId,
          mode,
          mode === 'monthly' ? 1000 : null,
          mode === 'period' ? template : null,
        ],
      );
    const renewal = (studentId: string, enrollmentId: string, status: 'pending' | 'resolved') =>
      q(
        `insert into renewal_requests (org_id, student_id, enrollment_id, kind, detail, status, requested_by)
         values ($1, $2, $3, 'stop', '契約', $4, $5)`,
        [ctx.orgId, studentId, enrollmentId, status, ctx.userId],
      );
    const meal = (
      studentId: string,
      day: string,
      chargeable: boolean,
      item: string | null = null,
    ) =>
      q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price, invoice_item_id)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, true, $4, 65, $5)`,
        [ctx.orgId, studentId, day, chargeable, item],
      );
    const runInvoice = (studentId: string, voided: boolean) =>
      one(
        `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by, note, voided_at, void_reason)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, '2026-03-01', '2026-03-15', $3, '2026-03 帳務作業', $4, $5)`,
        [
          ctx.orgId,
          studentId,
          ctx.userId,
          voided ? new Date().toISOString() : null,
          voided ? '契約：作廢' : null,
        ],
      );

    // 月繳甲：3 月兩份要收的餐＋一份訂了不收費的；另有處理中的續課（月 run 不該因此略過）
    fx.month = await student('月繳甲');
    const monthEnrollment = await enroll(fx.month, 'monthly');
    await meal(fx.month, '2026-03-02', true);
    await meal(fx.month, '2026-03-03', true);
    await meal(fx.month, '2026-03-04', false);
    await renewal(fx.month, monthEnrollment, 'pending');
    // 甲另有一份 3 月的餐已經開進（手動開的）帳單：不進餐費合計，也不算這個月開帳開過
    const manual = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by, note)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, '2026-03-10', '2026-03-24', $3, '補登便當')`,
      [ctx.orgId, fx.month, ctx.userId],
    );
    const manualItem = await one(
      "insert into invoice_items (invoice_id, type, amount, period_month) values ($1, 'meal', 65, '2026-03-01')",
      [manual],
    );
    await meal(fx.month, '2026-03-06', true, manualItem);

    // 已開過的丙：這個月開帳開出的有效帳單（＋已蓋章的一份餐）
    fx.stamped = await student('已開丙');
    const valid = await runInvoice(fx.stamped, false);
    const item = await one(
      "insert into invoice_items (invoice_id, type, amount, period_month) values ($1, 'meal', 65, '2026-03-01')",
      [valid],
    );
    await meal(fx.stamped, '2026-03-05', true, item);

    // 作廢的「2026-03 帳務作業」帳單：不算開過
    await runInvoice(await student('作廢丁'), true);

    // 期繳：續課處理中的略過、已處理的照開
    fx.paused = await student('期繳暫停');
    await renewal(fx.paused, await enroll(fx.paused, 'period'), 'pending');
    fx.resolved = await student('期繳已處理');
    await renewal(fx.resolved, await enroll(fx.resolved, 'period'), 'resolved');

    // ④：這期有一張手動開的學費單（掛這期的明細）—— 不算「開帳跑過」，待開單照樣提醒
    const manualStudent = await student('期繳手動戊');
    const manualEnrollment = await enroll(manualStudent, 'period');
    const manualPeriodInvoice = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by, note)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, '2026-02-01', '2026-02-15', $3, '補開學費')`,
      [ctx.orgId, manualStudent, ctx.userId],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, billing_period_id)
       values ($1, 'tuition', 5000, $2, $3)`,
      [manualPeriodInvoice, manualEnrollment, fx.period],
    );

    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    // 作廢單的明細有觸發器擋刪（#2924 A10 那筆作廢首期單）：清理時關觸發器，同其他契約
    const db = await pool!.connect();
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    for (const sql of [
      'update meal_records set invoice_item_id = null where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from meal_records where org_id = $1',
      'delete from renewal_requests where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from billing_periods where org_id = $1',
      'delete from fee_templates where org_id = $1',
      'delete from billing_calendars where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await db.query(sql, [ctx.orgId]);
    }
    await db.query('COMMIT');
    db.release();
  }, 120_000);

  const preview = async (body: unknown) => {
    const res = await app.request(
      '/api/billing-runs/preview',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  it('月：餐費只算要收費、還沒開進帳單的；續課處理中照開；作廢的帳務作業帳單不算開過', async () => {
    const { status, body } = await preview({ periodMonth: '2026-03' });
    expect(status).toBe(200);
    expect(body).toEqual({
      students: 1, // 月繳甲（學費＋餐費）；續課處理中不擋月 run
      invoices: 1,
      tuitionEnrollments: 1,
      tuitionTotal: 1000,
      mealRecords: 2, // 不收費的那份、已開進帳單的那份都不算
      mealTotal: 130,
      alreadyBilledStudents: 1, // 已開丙
      invoicesAlreadyOpened: 1, // 作廢的那張不算
      endingClasses: [], // 班沒有結束日（R26）
      suspendedUncounted: [],
      unscheduledClasses: [],
      periodMoves: [],
      heldForSchedule: [],
      skipped: [],
    });
  });

  it('期：只略過續課處理中的；已處理的照開', async () => {
    const { status, body } = await preview({ billingPeriodId: fx.period });
    expect(status).toBe(200);
    expect(body['students']).toBe(1);
    expect(body['tuitionTotal']).toBe(5000);
    expect(body['skipped']).toEqual([
      { studentId: fx.paused, studentName: '期繳暫停', reason: 'RENEWAL_PENDING' },
    ]);
  });

  // #2924 A10：報名還在待繳費、首期單已掛這期 → 預覽算「已開過」，但不進開帳候選（不會再開一張）；
  // 首期單作廢了就不算
  it('期：待繳費報名的首期單掛這期算已開過、不進候選；作廢、非待繳費、非學費、別期、範圍外的不算', async () => {
    const calendar = await one(
      "insert into billing_calendars (org_id, name) values ($1, '寒假制')",
      [ctx.orgId],
    );
    const template = await one(
      "insert into fee_templates (org_id, name, billing_mode, amount, calendar_id) values ($1, '寒假期繳', 'period', 3000, $2)",
      [ctx.orgId, calendar],
    );
    const winter = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '寒假', '2026-02-01', '2026-02-28')`,
      [ctx.orgId, calendar],
    );
    // 別期（同期制的下一期）：首期單掛那期的，這期不算（B5）
    const spring = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '寒假後', '2026-03-01', '2026-03-31')`,
      [ctx.orgId, calendar],
    );
    // 另一間分校的班（B6／B7：受限者只數自己分校的）
    const otherCampus = await one("insert into campuses (org_id, name) values ($1, '分校')", [
      ctx.orgId,
    ]);
    const otherSubject = await one("insert into subjects (org_id, name) values ($1, '英文')", [
      ctx.orgId,
    ]);
    const otherCourse = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '英文', $3)",
      [ctx.orgId, otherCampus, otherSubject],
    );
    const otherClass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '分校班')",
      [ctx.orgId, otherCampus, otherCourse],
    );
    const pendingWithFirst = async (
      name: string,
      over: {
        voided?: boolean;
        status?: string;
        type?: string;
        period?: string;
        klass?: string;
      } = {},
    ) => {
      const studentId = await one(
        "insert into students (org_id, name, grade) values ($1, $2, 'J2')",
        [ctx.orgId, name],
      );
      const enrollmentId = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
         values ($1, $2, $3, $4, 'period', $5, '2026-02-01')`,
        [ctx.orgId, over.klass ?? fx.klass, studentId, over.status ?? 'pending_payment', template],
      );
      const invoice = await one(
        `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by, note)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, '2026-01-20', '2026-02-03', $3, '首期')`,
        [ctx.orgId, studentId, ctx.userId],
      );
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id, billing_period_id)
         values ($1, $2, 3000, $3, $4)`,
        [invoice, over.type ?? 'tuition', enrollmentId, over.period ?? winter],
      );
      // 作廢單不能再加明細（觸發器擋），先開再作廢
      if (over.voided)
        await q("update invoices set voided_at = now(), void_reason = '契約：作廢' where id = $1", [
          invoice,
        ]);
    };
    await pendingWithFirst('待繳費己', {});
    // 以下每一筆都**不該**算進這期的「已開過」，各守 SQL 一個條件（#2944 二讀）
    await pendingWithFirst('待繳費作廢庚', { voided: true }); // B3 作廢單
    await pendingWithFirst('退班辛', { status: 'withdrawal' }); // B2 不是待繳費
    await pendingWithFirst('雜項壬', { type: 'misc' }); // B4 不是學費
    await pendingWithFirst('別期癸', { period: spring }); // B5 掛別期
    await pendingWithFirst('分校子', { klass: otherClass }); // B6／B7 別校（不受限時算）

    const { status, body } = await preview({ billingPeriodId: winter });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      students: 0, // 待繳費報名不進候選
      tuitionEnrollments: 0,
      alreadyBilledStudents: 2, // 己＋分校子（不受限）；庚辛壬癸都不算
      invoicesAlreadyOpened: 0, // 首期單不是開帳開的
    });

    // 受限只管本校：別校的分校子不算（SQL 的分校條件與 route 傳 scope 兩處）
    ctx.campusScope = [fx.campus];
    try {
      expect((await preview({ billingPeriodId: winter })).body['alreadyBilledStudents']).toBe(1);
    } finally {
      ctx.campusScope = null;
    }
  });

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const upcoming = async () =>
    (
      (await call('GET', '/api/billing-periods/upcoming-unbilled')).body['data'] as Array<
        Record<string, unknown>
      >
    ).filter((d) => d['periodId'] === fx.period);

  // 開帳入口搬家④（計畫席 12-08）：期「跑過沒」只認期 run 開出的單（備註「〔期名〕帳務作業」＋明細掛這期）
  it('期：手動單不算跑過、已結束照樣提醒；開帳跑過就不提醒、預覽數得到開過的張數；期改名也認得', async () => {
    // 在讀的有 3 位，其中一位已經手動開過這期學費，不會再開（#3529）
    expect(await upcoming()).toEqual([
      expect.objectContaining({ stage: 'ended', pendingEnrollmentCount: 2 }),
    ]);
    expect((await preview({ billingPeriodId: fx.period })).body['invoicesAlreadyOpened']).toBe(0);

    const run = await call('POST', '/api/billing-runs', { billingPeriodId: fx.period });
    expect(run.status).toBe(200);
    expect(run.body['invoicesCreated']).toBe(1);
    const [opened] = await q<{ note: string }>(
      "select note from invoices where org_id = $1 and note like '〔%〕帳務作業'",
      [ctx.orgId],
    );
    expect(opened?.note).toBe('〔春〕帳務作業');

    expect(await upcoming()).toEqual([]);
    expect((await preview({ billingPeriodId: fx.period })).body).toMatchObject({
      students: 0,
      invoicesAlreadyOpened: 1,
    });

    await q("update billing_periods set name = '春（改名）' where id = $1", [fx.period]);
    expect(await upcoming()).toEqual([]);
    expect((await preview({ billingPeriodId: fx.period })).body['invoicesAlreadyOpened']).toBe(1);
    // #2888 二讀 R1：同一期制的別一期（秋）沒跑過 —— 春的期 run 單不能數進秋的「已開」
    const autumn = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       select org_id, calendar_id, '秋', '2026-08-01', '2027-01-31' from billing_periods where id = $1`,
      [fx.period],
    );
    expect((await preview({ billingPeriodId: autumn })).body['invoicesAlreadyOpened']).toBe(0);
  });
});
