// scope-contract: GET /api/classes/:id/end-preview
// scope-contract: POST /api/classes/:id/end
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { applyClassEnd } from '../lib/class-end';
import { loadClassListStats } from '../lib/class-list-stats';
import { CLASS_END_RUN_ID_SQL, periodSessions } from '../lib/period-sessions';
import { withTx } from '../lib/pg-tx';
import { PERMISSIONS } from '../lib/permissions';
import { remainingSessions } from '../lib/session-pack';
import { attendanceStatusesViaSql } from '../lib/session-pack-sql';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN, SEED_PARENT_USER } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **班級提前結束／停用（R29，#3365）**，對真的本機 PostgREST＋Postgres 跑：預覽的數字＝按下去動到的，
 * 一個交易裡取消課、結束報名、取消餐；家長收到停課通知（報名已收到結束日也收得到）、財務收到 class_ended。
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
  campusScope: null as string[] | null,
  permissions: [...PERMISSIONS] as string[],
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
      set('campusScope', ctx.campusScope);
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

/** 台北的今天加 n 天 */
const plus = (n: number) => {
  const d = new Date(Date.now() + 8 * 3600_000 + n * 86400_000);
  return d.toISOString().slice(0, 10);
};
const firstOfMonth = (d: string) => `${d.slice(0, 7)}-01`;

run('班級提前結束／停用（R29，#3365）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', other: '', course: '', a: '', b: '', d: '', parentUser: '', parent: '' };
  // 建的帳號（沒有財務權限的管理員）：收尾刪掉
  const users: string[] = [];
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
  const kid: Record<string, string> = {};
  const enr: Record<string, string> = {};
  const endDate = plus(10);

  const addSession = (klass: string, date: string, start = '18:00', status = 'scheduled') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, $4, ($4::time + interval '1 hour')::time, $5, 'unassigned')`,
      [ctx.orgId, klass, date, start, status],
    );
  const newClass = (name: string, end: string) =>
    one(
      'insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, $4, $5)',
      [ctx.orgId, fx.campus, fx.course, name, end],
    );
  const newKid = (name: string) =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [ctx.orgId, name]);
  const preview = async (klass: string, query: string) => {
    const res = await app.request(`/api/classes/${klass}/end-preview?${query}`, {}, env);
    return {
      status: res.status,
      data: ((await res.json()) as { data: Record<string, unknown> }).data,
    };
  };
  /** `changedAt`：停權日要在插入時就給，停權起訖由觸發器當下記（#3402），事後改這欄不會跟著動 */
  const enroll = (
    klass: string,
    student: string,
    status: string,
    changedAt: string | null = null,
  ) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, status_changed_at)
       values ($1, $2, $3, $4, 'monthly', 3000, $5, $6)`,
      [ctx.orgId, klass, student, status, plus(-60), changedAt],
    );
  const meal = (student: string, date: string, itemId: string | null = null) =>
    one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80, $4)`,
      [ctx.orgId, student, date, itemId],
    );
  /** 一張單：明細 [enrollmentId|null, type, amount, period_month] ，繳 paid；void 就作廢 */
  const invoice = async (
    student: string,
    items: Array<[string | null, string, number, string | null]>,
    paid: number,
    voided = false,
  ) => {
    const inv = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, student],
    );
    const ids: string[] = [];
    for (const [e, type, amount, month] of items) {
      ids.push(
        await one(
          `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month)
           values ($1, $2, $3, $4, $5)`,
          [inv, e, type, amount, month],
        ),
      );
    }
    if (paid > 0) {
      await q(
        `insert into payment_records (org_id, invoice_id, amount, method) values ($1, $2, $3, 'cash')`,
        [ctx.orgId, inv, paid],
      );
    }
    if (voided) {
      await q(`update invoices set voided_at = now(), void_reason = '開錯了' where id = $1`, [inv]);
    }
    return ids;
  };
  const post = (klass: string, body: object) =>
    app.request(
      `/api/classes/${klass}/end`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );

  const invoiceOf = async (itemId: string) =>
    (
      await q<{ id: string }>('select invoice_id as id from invoice_items where id = $1', [itemId])
    )[0]!.id;
  const send = (path: string, body: object) =>
    app.request(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
  /** 帳單上按「退費」（#3434）：已繳清 `total` 的單少收一筆，回這次退費的 id */
  const refund = async (invoiceId: string, total: number, fields: object) => {
    const res = await send(`/api/invoices/${invoiceId}/refunds`, {
      reason: 'sessions',
      method: 'cash',
      note: '契約',
      expected: { total, netPaid: total },
      ...fields,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return (
      await q<{ id: string }>('select id from refund_actions where invoice_id = $1', [invoiceId])
    )[0]!.id;
  };

  /** 這班的結束稽核。在回應之後寫（沒有 waitUntil 時是背景 promise），等一下 */
  const endAudits = async (klass: string) => {
    for (let i = 0; ; i++) {
      const rows = await q<{ details: Record<string, unknown> }>(
        "select details from audit_logs where org_id = $1 and action = 'end_class' and resource_id = $2",
        [ctx.orgId, klass],
      );
      if (rows.length > 0 || i === 20) return rows.map((r) => r.details);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    const [parentUser] = await q<{ user_id: string }>(
      `select user_id from user_roles where role = 'parent' and ${SEED_PARENT_USER} limit 1`,
    );
    fx.parentUser = parentUser!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3365 契約：班級提前結束')",
      [],
    );
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    for (const [key, name] of [
      ['a', '國二數學 A 班'],
      ['b', '國二數學 B 班'],
      ['d', '國三數學班'],
    ] as const) {
      fx[key] = await one(
        'insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, $4, $5)',
        [ctx.orgId, fx.campus, fx.course, name, plus(90)],
      );
    }
    for (const name of ['甲', '乙', '丙', '丁', '戊']) {
      kid[name] = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
        ctx.orgId,
        name,
      ]);
    }
    enr['甲'] = await enroll(fx.a, kid['甲']!, 'active');
    enr['乙'] = await enroll(fx.a, kid['乙']!, 'pending_payment');
    enr['丙'] = await enroll(fx.a, kid['丙']!, 'suspended');
    enr['丁'] = await enroll(fx.a, kid['丁']!, 'withdrawal'); // 早就退了：不列、不動
    await enroll(fx.b, kid['甲']!, 'active'); // 甲在同分校 B 班也有課
    enr['戊'] = await enroll(fx.d, kid['戊']!, 'active');

    // 財務收件人：seed 管理員在這個機構建教職員列（不寫 user_roles／ba_user，c2；同 leave-streak 契約）
    const staff = await one(
      "insert into staff (org_id, user_id, display_name, status) values ($1, $2, '王主任', 'active')",
      [ctx.orgId, ctx.userId],
    );
    await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [staff, fx.campus]);
    const parent = (fx.parent = await one(
      "insert into parents (org_id, user_id, name, status) values ($1, $2, '甲的家長', 'active')",
      [ctx.orgId, fx.parentUser],
    ));
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      parent,
      kid['甲'],
    ]);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    // 已作廢帳單的明細刪不掉（guard_voided_invoice_children）：子表在 replica 模式逐張刪（同 class-delete 契約）
    const db = await pool!.connect(); // BEGIN／SET LOCAL／COMMIT 要在同一條連線上
    try {
      await db.query('BEGIN');
      await db.query('SET LOCAL session_replication_role = replica');
      await db.query(
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        [ctx.orgId],
      );
      await db.query(
        'delete from parent_student_relations where parent_id in (select id from parents where org_id = $1)',
        [ctx.orgId],
      );
      await db.query(
        'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
        [ctx.orgId],
      );
      await db.query(
        'delete from trial_sessions where trial_request_id in (select id from trial_requests where org_id = $1)',
        [ctx.orgId],
      );
      await db.query(
        'delete from public_application_targets where application_id in (select id from public_applications where org_id = $1)',
        [ctx.orgId],
      );
      await db.query(
        'delete from schedules where class_id in (select id from classes where org_id = $1)',
        [ctx.orgId],
      );
      for (const table of [
        'session_waivers',
        'refund_actions',
        'trial_requests',
        'enrollment_requests',
        'public_applications',
        'notifications',
        'attendance_records',
        'meal_records',
        'payment_records',
        'invoices',
        'billing_periods',
        'billing_calendars',
        'schedule_changes',
        'sessions',
        'events',
        'session_packs',
        'enrollment_end_snapshots',
        'class_end_runs',
        'enrollments',
        'daily_checkins',
        'parents',
        'staff',
        'students',
        'classes',
        'courses',
        'subjects',
        'campuses',
        'audit_logs',
      ]) {
        await db.query(`delete from ${table} where org_id = $1`, [ctx.orgId]);
      }
      await db.query('COMMIT');
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    } finally {
      db.release();
    }
    // 帳號在交易外刪：better-auth 走自己的連線，放在交易裡會等這個交易的鎖、卡死
    const authCtx = await auth.$context;
    for (const userId of users) {
      await q('delete from user_roles where user_id = $1', [userId]);
      await authCtx.internalAdapter.deleteUser(userId);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  it('提前結束：預覽的數字＝實際處理的；之後的課取消、報名收到結束日、餐照 R23、已繳之後的錢分攤', async () => {
    const keep = await addSession(fx.a, plus(5));
    const cut1 = await addSession(fx.a, plus(12));
    const cut2 = await addSession(fx.a, plus(20));
    const done = await addSession(fx.a, plus(15), '18:00', 'completed'); // 已上完的不碰（邊界外的資料亂入）
    await addSession(fx.b, plus(12)); // 甲那天在 B 班有課

    const kept = await meal(kid['甲']!, plus(12)); // 那天 B 班有課：不動
    const cut = await meal(kid['甲']!, plus(20)); // 取消
    // 那天只在別校有課（#3468）：餐訂在別校不動，訂在這校的不自動取消，列給行政勾
    const elsewhere = await one(
      "insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, '分校英文班', $4)",
      [ctx.orgId, fx.other, fx.course, plus(90)],
    );
    await enroll(elsewhere, kid['甲']!, 'active');
    await addSession(elsewhere, plus(25));
    await addSession(elsewhere, plus(26));
    const keptElsewhere = await meal(kid['甲']!, plus(25));
    await q('update meal_records set campus_id = $2 where id = $1', [keptElsewhere, fx.other]);
    const heldHere = await meal(kid['甲']!, plus(26));
    // 別班待繳費（錢沒收，但人會來，#3468）、預定退班還沒到最後上課日：都算有課 → 不動
    await enroll(fx.b, kid['乙']!, 'pending_payment');
    const keptPending = await meal(kid['乙']!, plus(12));
    const leaving = await enroll(fx.b, kid['丙']!, 'withdrawal');
    await q('update enrollments set effective_to = $2 where id = $1', [leaving, plus(30)]);
    const keptLeaving = await meal(kid['丙']!, plus(12));
    // 甲：月繳兩筆合一張（之後那個月 3000、之前那個月 2000），繳了 2500 → 之後那份 1500
    await invoice(
      kid['甲']!,
      [
        [enr['甲']!, 'tuition', 3000, firstOfMonth(plus(40))],
        [enr['甲']!, 'tuition', 2000, firstOfMonth(plus(-40))],
      ],
      2500,
    );
    // 作廢單（作廢時淨收一定是 0，DB 擋）：不列
    await invoice(kid['甲']!, [[enr['甲']!, 'tuition', 3000, firstOfMonth(plus(70))]], 0, true);
    // 丙：之後的一餐已開進帳單、繳清 → 算已繳之後的餐費，不取消
    const [mealItem] = await invoice(kid['丙']!, [[null, 'meal', 80, null]], 80);
    const billedMeal = await meal(kid['丙']!, plus(20), mealItem!);

    const preview = await app.request(
      `/api/classes/${fx.a}/end-preview?endDate=${endDate}`,
      {},
      env,
    );
    expect(preview.status).toBe(200);
    const { data } = (await preview.json()) as { data: Record<string, unknown> };
    expect(data['sessions']).toEqual({ count: 2, first: plus(12), last: plus(20) });
    expect((data['ending'] as Array<{ name: string }>).map((e) => e.name)).toEqual([
      '丙',
      '乙',
      '甲',
    ]);
    expect(data['meals']).toEqual([{ enrollmentId: enr['甲'], name: '甲', count: 1 }]);
    expect(data['elsewhereMeals']).toEqual([
      { mealId: heldHere, name: '甲', date: plus(26), campusName: '本校', campusNames: ['分校'] },
    ]);
    expect(
      (data['paidAfter'] as Array<{ name: string; label: string; paid: number }>).map((p) => [
        p.name,
        p.label,
        p.paid,
      ]),
    ).toEqual([
      ['丙', `${Number(plus(20).slice(5, 7))} 月餐費`, 80],
      ['甲', `${Number(plus(40).slice(5, 7))} 月學費`, 1500],
    ]);

    const res = await post(fx.a, { endDate });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown }).data).toEqual(data);

    const statuses = await q<{ id: string; status: string }>(
      'select id, status from sessions where id = any($1)',
      [[keep, cut1, cut2, done]],
    );
    expect(Object.fromEntries(statuses.map((s) => [s.id, s.status]))).toEqual({
      [keep]: 'scheduled',
      [cut1]: 'cancelled',
      [cut2]: 'cancelled',
      [done]: 'completed',
    });
    const changes = await q<{ reason: string }>(
      'select reason from schedule_changes where session_id = any($1)',
      [[cut1, cut2]],
    );
    expect(changes.map((c) => c.reason)).toEqual([
      expect.stringContaining('提前'),
      expect.stringContaining('提前'),
    ]);
    // 結束日在未來：狀態不動，effective_to 收到結束日；早就退的丁不動
    const rows = await q<{ id: string; status: string; effective_to: string | null }>(
      "select id, status, to_char(effective_to, 'YYYY-MM-DD') as effective_to from enrollments where id = any($1)",
      [[enr['甲'], enr['乙'], enr['丙'], enr['丁']]],
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, [r.status, r.effective_to]]))).toEqual({
      [enr['甲']!]: ['active', endDate],
      [enr['乙']!]: ['pending_payment', endDate],
      [enr['丙']!]: ['suspended', endDate],
      [enr['丁']!]: ['withdrawal', null],
    });
    const meals = await q<{ id: string; ordered: boolean }>(
      'select id, ordered from meal_records where id = any($1)',
      [[kept, cut, billedMeal, keptElsewhere, heldHere, keptPending, keptLeaving]],
    );
    expect(Object.fromEntries(meals.map((m) => [m.id, m.ordered]))).toEqual({
      [kept]: true,
      [cut]: false,
      [billedMeal]: true,
      [keptElsewhere]: true,
      [heldHere]: true, // 沒勾就留著
      [keptPending]: true,
      [keptLeaving]: true,
    });
    const [cls] = await q<{ end_date: string; is_active: boolean }>(
      "select to_char(end_date, 'YYYY-MM-DD') as end_date, is_active from classes where id = $1",
      [fx.a],
    );
    expect(cls).toEqual({ end_date: endDate, is_active: true });

    // 家長：報名已收到結束日，之後的課還是通知得到；財務：class_ended 一則，寫出誰已繳之後的錢
    const notes = await q<{ user_id: string; kind: string; title: string }>(
      "select user_id, kind::text, payload->>'title' as title from notifications where org_id = $1 order by kind",
      [ctx.orgId],
    );
    expect(notes).toContainEqual(
      expect.objectContaining({ user_id: fx.parentUser, kind: 'schedule_change' }),
    );
    expect(notes).toContainEqual({
      user_id: ctx.userId,
      kind: 'class_ended',
      title: `國二數學 A 班 ${Number(endDate.slice(5, 7))}/${Number(endDate.slice(8, 10))} 結束，還有 2 位的錢要處理`,
    });
  });

  it('等繳費的申請：狀態真的改成退班的才取消；結束日在未來、待繳費的不動（#3477 契約 9）', async () => {
    const req = (student: string, enrollment: string) =>
      one(
        `insert into enrollment_requests (org_id, student_id, class_id, status, enrollment_id, requested_by)
         values ($1, $2, $3, 'awaiting_payment', $4, $5)`,
        [ctx.orgId, student, klass, enrollment, ctx.userId],
      );
    // 自己一個班：收班會改班的結束日，不能動到別則共用的班
    const klass = await one(
      'insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, $4, $5)',
      [ctx.orgId, fx.campus, fx.course, '申請收班', plus(60)],
    );
    const ren = await newKid('壬');
    const active = await req(ren, await enroll(klass, ren, 'active'));
    const gui = await newKid('癸');
    const pending = await req(gui, await enroll(klass, gui, 'pending_payment'));
    const statuses = async () =>
      (
        await q<{ status: string }>(
          'select status::text from enrollment_requests where id = any($1) order by id = $2 desc',
          [[active, pending], active],
        )
      ).map((r) => r.status);
    expect((await post(klass, { endDate: plus(10) })).status).toBe(200);
    expect(await statuses()).toEqual(['awaiting_payment', 'awaiting_payment']);
    expect((await post(klass, { deactivate: true })).status).toBe(200);
    expect(await statuses()).toEqual(['cancelled', 'awaiting_payment']);
  });

  it('停用＝今天結束：今天還沒開始的課取消、已開始的留著；在籍改退班，班級停用', async () => {
    const started = await addSession(fx.d, plus(0), '00:00');
    const later = await addSession(fx.d, plus(0), '23:59');
    // 己：停權（停權日在前）、庚：待繳費 → 整班結束也通知家長（計畫席 12-26）；庚只收日期、之後的餐取消
    const ji = await newKid('己');
    const jiEnr = await enroll(fx.d, ji, 'suspended', plus(-10));
    const geng = await newKid('庚');
    const gengEnr = await enroll(fx.d, geng, 'pending_payment');
    const gengMeal = await meal(geng, plus(3));
    for (const k of [kid['戊']!, ji, geng]) {
      await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
        fx.parent,
        k,
      ]);
    }
    const res = await post(fx.d, { deactivate: true });
    expect(res.status).toBe(200);
    expect(await endAudits(fx.d)).toEqual([expect.objectContaining({ deactivate: true })]);
    const statuses = await q<{ id: string; status: string }>(
      'select id, status from sessions where id = any($1)',
      [[started, later]],
    );
    expect(Object.fromEntries(statuses.map((s) => [s.id, s.status]))).toEqual({
      [started]: 'scheduled',
      [later]: 'cancelled',
    });
    const [e] = await q<{ status: string; effective_to: string; status_reason: string }>(
      "select status, to_char(effective_to, 'YYYY-MM-DD') as effective_to, status_reason from enrollments where id = $1",
      [enr['戊']],
    );
    expect(e).toEqual({ status: 'withdrawal', effective_to: plus(0), status_reason: '班級停用' });
    const [cls] = await q<{ end_date: string; is_active: boolean }>(
      "select to_char(end_date, 'YYYY-MM-DD') as end_date, is_active from classes where id = $1",
      [fx.d],
    );
    expect(cls).toEqual({ end_date: plus(0), is_active: false });
    const others = await q<{ id: string; status: string; effective_to: string }>(
      "select id, status, to_char(effective_to, 'YYYY-MM-DD') as effective_to from enrollments where id = any($1)",
      [[jiEnr, gengEnr]],
    );
    expect(Object.fromEntries(others.map((r) => [r.id, [r.status, r.effective_to]]))).toEqual({
      // 停權的也收到結束日，停著的課由起訖排除（#3476、#3402）
      [jiEnr]: ['withdrawal', plus(0)],
      [gengEnr]: ['pending_payment', plus(0)],
    });
    const [m] = await q<{ ordered: boolean; batched: boolean }>(
      'select ordered, cancelled_batch_id is not null as batched from meal_records where id = $1',
      [gengMeal],
    );
    expect(m).toEqual({ ordered: false, batched: true });
    // #3459：這次收班一列；被截掉的報名留原值（停權的也留，開帳與重開要用）
    const runs = await q<{ id: string; batch_id: string; deactivated: boolean; end_date: string }>(
      "select id, batch_id, deactivated, to_char(end_date, 'YYYY-MM-DD') as end_date from class_end_runs where class_id = $1",
      [fx.d],
    );
    expect(runs).toEqual([
      expect.objectContaining({
        deactivated: true,
        end_date: plus(0),
        batch_id: expect.any(String),
      }),
    ]);
    const snaps = await q<{ enrollment_id: string; status: string; run_id: string }>(
      'select enrollment_id, status::text as status, run_id from enrollment_end_snapshots where enrollment_id = any($1)',
      [[enr['戊'], jiEnr, gengEnr]],
    );
    expect(Object.fromEntries(snaps.map((r) => [r.enrollment_id, [r.status, r.run_id]]))).toEqual({
      [enr['戊']!]: ['active', runs[0]!.id],
      [jiEnr]: ['suspended', runs[0]!.id],
      [gengEnr]: ['pending_payment', runs[0]!.id],
    });
    // 停用之後家長真的收到；同一位家長的三個孩子一則、名字都寫（停權的己、待繳費的庚也要知道班收了）
    const [note] = await q<{ body: string }>(
      `select payload->>'body' as body from notifications
        where org_id = $1 and user_id = $2 and kind = 'schedule_change' and payload->>'body' like '%國三數學班%'`,
      [ctx.orgId, fx.parentUser],
    );
    expect(note?.body).toContain('戊');
    expect(note?.body).toContain('己');
    expect(note?.body).toContain('庚');
    // 同一批取消的餐併進這則（#3459）：三個孩子，前面帶名字
    const d3 = plus(3);
    expect(note?.body).toContain(
      `庚之後訂的 1 份便當（${Number(d3.slice(5, 7))}/${Number(d3.slice(8, 10))}）已取消，不會收費`,
    );
  });

  // #3459：只取消了餐、沒有課被取消 → 家長另收一則「某班 M/D 結束」＋餐那句
  /** 每週七天 18:00 都有固定時段的班；`to`＝時段到哪一天 */
  const slotClass = async (name: string, end: string, to: string | null = null) => {
    const klass = await newClass(name, end);
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, effective_from, effective_to)
       select $1, d, '18:00', '19:00', $2::date, $3::date from generate_series(1, 7) d`,
      [klass, plus(-60), to],
    );
    return klass;
  };
  const generate = (klass: string, body: object) =>
    app.request(
      `/api/classes/${klass}/sessions/generate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ includeUnassigned: true, ...body }),
      },
      env,
    );
  const through = async (klass: string) =>
    (
      await q<{ d: string | null }>(
        'select sessions_through::text as d from classes where id = $1',
        [klass],
      )
    )[0]!.d;

  it('產生課堂記下課已經排到哪一天：固定課表涵蓋到的最後一天，只往後推；全排除也記，沒時段涵蓋不記（#3404）', async () => {
    // 選到第 30 天、課表只到第 5 天 → 記第 5 天
    const klass = await slotClass('排到哪天', plus(60), plus(5));
    expect((await generate(klass, { from: plus(1), to: plus(30) })).status).toBe(200);
    expect(await through(klass)).toBe(plus(5));
    // 之後補排比較早的一段：不往回蓋
    expect((await generate(klass, { from: plus(1), to: plus(3) })).status).toBe(200);
    expect(await through(klass)).toBe(plus(5));
    // 整段都沒有時段涵蓋：不動
    expect((await generate(klass, { from: plus(10), to: plus(20) })).status).toBe(200);
    expect(await through(klass)).toBe(plus(5));

    // 一堂都沒建（那兩天是放假日）也記
    const holiday = await slotClass('全排除', plus(60));
    const res = await generate(holiday, {
      from: plus(1),
      to: plus(2),
      excludeDates: [plus(1), plus(2)],
    });
    expect(await res.json()).toMatchObject({ createdUnassigned: 0 });
    expect(await through(holiday)).toBe(plus(2));

    // 沒老師又沒勾「也建立」：那些時段沒排過，不記
    const noTeacher = await slotClass('沒老師', plus(60));
    expect(
      (await generate(noTeacher, { from: plus(1), to: plus(2), includeUnassigned: false })).status,
    ).toBe(200);
    expect(await through(noTeacher)).toBeNull();
  });

  it('課沒排完就收班：預覽分開列取消與還沒排的堂數；沒有課被取消時家長收一則「上到哪天」、不寫堂數（#3404）', async () => {
    const md = (x: string) => `${Number(x.slice(5, 7))}/${Number(x.slice(8, 10))}`;
    const bill = async (klass: string, name: string) => {
      const student = await newKid(name);
      const e = await enroll(klass, student, 'active');
      await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
        fx.parent,
        student,
      ]);
      // 已開、已繳到班結束日之後的那個月：補建到原本的班結束日
      await invoice(student, [[e, 'tuition', 3000, firstOfMonth(plus(60))]], 3000);
    };
    const notes = (name: string) =>
      q<{ title: string; body: string }>(
        `select payload->>'title' as title, payload->>'body' as body from notifications
          where org_id = $1 and payload->>'title' like $2 order by kind::text`,
        [ctx.orgId, `${name}%`],
      );

    // 排到第 12 天、上到第 10 天、原本第 20 天結束：取消 2 堂、另外 8 堂還沒排
    const some = await slotClass('排了一點', plus(20));
    await bill(some, '巳');
    await generate(some, { from: plus(1), to: plus(12) });
    const { data } = await preview(some, `endDate=${plus(10)}`);
    expect(data).toMatchObject({
      sessions: { count: 2, first: plus(11), last: plus(12) },
      unscheduled: { count: 8, first: plus(13), last: plus(20) },
      missedDates: [],
    });
    expect(
      ((await (await post(some, { endDate: plus(10) })).json()) as { data: unknown }).data,
    ).toEqual(data);
    expect(await through(some)).toBe(plus(20));
    // 家長照停課那則（2 堂），看不到那 8 堂；財務那則寫清楚
    const someNotes = await notes('排了一點');
    const parentNote = someNotes.find((n) => n.title.endsWith('停課'))!;
    expect(parentNote.title).toContain('等 2 堂');
    expect(parentNote.body).not.toContain('8 堂');
    expect(someNotes.find((n) => n.title.includes('的錢要處理'))!.body).toContain(
      '取消 2 堂，另外 8 堂還沒排、也不上了',
    );

    // 剛好排到結束日：沒有課被取消，家長還是要知道
    const none = await slotClass('排到結束', plus(20));
    await bill(none, '午');
    await generate(none, { from: plus(1), to: plus(10) });
    expect((await post(none, { endDate: plus(10) })).status).toBe(200);
    const noneNotes = await notes('排到結束');
    expect(noneNotes).toContainEqual({
      title: `排到結束 ${md(plus(10))} 結束`,
      body: `排到結束上到 ${md(plus(10))} 為止，之後不再上課`,
    });
    expect(noneNotes.find((n) => n.title.includes('的錢要處理'))!.body).toContain(
      '另外 10 堂還沒排、也不上了',
    );

    // 作廢的帳單不算已開帳：只補到結束日所在的那個月底
    const voided = await slotClass('作廢單班', plus(90));
    const student = await newKid('未');
    const e = await enroll(voided, student, 'active');
    await invoice(student, [[e, 'tuition', 3000, firstOfMonth(plus(70))]], 0, true);
    await generate(voided, { from: plus(1), to: plus(10) });
    const left = Array.from({ length: 31 }, (_, i) => plus(11 + i)).filter(
      (d) => d.slice(0, 7) === plus(10).slice(0, 7),
    );
    expect((await preview(voided, `endDate=${plus(10)}`)).data).toMatchObject({
      unscheduled: { count: left.length, last: left.at(-1) ?? null },
    });

    // 班級列不會寫「未來的課都停了」：補建的不是停課
    const stats = await loadClassListStats(pool!, ctx.orgId, [some, none], plus(0));
    expect([some, none].map((k) => stats.get(k)!.upcomingCancelledCount)).toEqual([2, 0]);

    // 課務異動看不到補建的課；課表列表標得出來，也不算進「已隱藏 N 堂停課」
    const log = await app.request(
      `/api/sessions/changes?from=${plus(0)}&to=${plus(30)}&pageSize=100`,
      {},
      env,
    );
    const changes = ((await log.json()) as { data: Array<{ className?: string }> }).data;
    expect(changes.filter((x) => x.className === '排了一點')).toHaveLength(2);
    const list = async (status: string) =>
      (await (
        await app.request(
          `/api/sessions?classId=${some}&statuses=${status}&from=${plus(0)}&to=${plus(30)}`,
          {},
          env,
        )
      ).json()) as {
        data: Array<{ sessionDate: string; unscheduledAtClassEnd: boolean }>;
        meta: { hiddenCancelledCount: number };
      };
    expect((await list('scheduled')).meta.hiddenCancelledCount).toBe(2);
    expect(
      (await list('cancelled')).data
        .filter((s) => s.unscheduledAtClassEnd)
        .map((s) => s.sessionDate),
    ).toEqual([13, 14, 15, 16, 17, 18, 19, 20].map(plus));
  });

  it('收班只取消餐、沒有課可取消：家長另收一則，標題是班結束、內文是取消的餐', async () => {
    const klass = await newClass('只有餐班', plus(30));
    const kid = await newKid('辰');
    await enroll(klass, kid, 'active');
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      fx.parent,
      kid,
    ]);
    const m = await meal(kid, plus(15));
    expect((await post(klass, { endDate: plus(10) })).status).toBe(200);
    const [row] = await q<{ ordered: boolean }>('select ordered from meal_records where id = $1', [
      m,
    ]);
    expect(row?.ordered).toBe(false);
    const d = plus(10);
    const d15 = plus(15);
    const md = (x: string) => `${Number(x.slice(5, 7))}/${Number(x.slice(8, 10))}`;
    const notes = await q<{ title: string; body: string }>(
      `select payload->>'title' as title, payload->>'body' as body from notifications
        where org_id = $1 and user_id = $2 and kind = 'schedule_change' and payload->>'title' like '只有餐班%'`,
      [ctx.orgId, fx.parentUser],
    );
    expect(notes).toEqual([
      { title: `只有餐班 ${md(d)} 結束`, body: `之後訂的 1 份便當（${md(d15)}）已取消，不會收費` },
    ]);
  });

  it('停用：今天的餐列出來，只取消勾了的；別班今天有課、已開進帳單、別人的餐送了 id 也不動（#3459）', async () => {
    const klass = await newClass('今天有餐班', plus(30));
    const names = ['未', '申', '酉', '戌'] as const;
    const m: Record<string, string> = {};
    for (const name of names) {
      const s = await newKid(name);
      await enroll(klass, s, 'active');
      if (name === '戌') {
        const [item] = await invoice(s, [[null, 'meal', 80, null]], 0);
        m[name] = await meal(s, plus(0), item!);
      } else m[name] = await meal(s, plus(0));
      if (name === '酉') {
        const busy = await newClass('酉今天的別班', plus(30));
        await enroll(busy, s, 'active');
        await addSession(busy, plus(0), '09:00');
      }
      if (name === '未') {
        await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
          fx.parent,
          s,
        ]);
      }
    }
    const outsider = await meal(await newKid('亥'), plus(0)); // 不是這班的學生
    // 改結束日：今天照上課，不列今天的餐
    expect((await preview(klass, `endDate=${plus(0)}`)).data['todayMeals']).toEqual([]);
    const listed = (await preview(klass, 'deactivate=true')).data['todayMeals'] as unknown[];
    expect(listed).toHaveLength(2);
    expect(listed).toEqual(
      expect.arrayContaining([
        { mealId: m['未'], name: '未' },
        { mealId: m['申'], name: '申' },
      ]),
    );

    const res = await post(klass, {
      deactivate: true,
      cancelMealIds: [m['未'], m['酉'], m['戌'], outsider],
    });
    expect(res.status).toBe(200);
    const rows = await q<{ id: string; ordered: boolean; batched: boolean }>(
      'select id, ordered, cancelled_batch_id is not null as batched from meal_records where id = any($1)',
      [[...Object.values(m), outsider]],
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, [r.ordered, r.batched]]))).toEqual({
      [m['未']!]: [false, true],
      [m['申']!]: [true, false],
      [m['酉']!]: [true, false],
      [m['戌']!]: [true, false],
      [outsider]: [true, false],
    });
    // 通知寫今天那份，不寫「之後」
    const [note] = await q<{ body: string }>(
      `select payload->>'body' as body from notifications
        where org_id = $1 and user_id = $2 and payload->>'title' like '今天有餐班%'`,
      [ctx.orgId, fx.parentUser],
    );
    const today = plus(0);
    expect(note?.body).toBe(
      `訂的 1 份便當（${Number(today.slice(5, 7))}/${Number(today.slice(8, 10))}）已取消，不會收費`,
    );
  });

  it('停用：這班今天的課已經開始（留著）→ 今天的餐不列，送了 id 也不取消（#3459）', async () => {
    const klass = await newClass('今天上過課班', plus(30));
    const s = await newKid('子');
    await enroll(klass, s, 'active');
    await addSession(klass, plus(0), '00:00');
    const m = await meal(s, plus(0));
    expect((await preview(klass, 'deactivate=true')).data['todayMeals']).toEqual([]);
    expect((await post(klass, { deactivate: true, cancelMealIds: [m] })).status).toBe(200);
    const [row] = await q<{ ordered: boolean }>('select ordered from meal_records where id = $1', [
      m,
    ]);
    expect(row!.ordered).toBe(true);
  });

  it('那天有沒有別的課（#3468）：別班試聽算、停權不算、要結束那班自己的試聽不算；餐記在別校的都不動（#3764）', async () => {
    const klass = await newClass('看別的課', plus(60));
    const own = await addSession(klass, plus(12));
    const other = await addSession(fx.b, plus(12), '20:00');
    const setup = async (name: string) => {
      const student = await newKid(name);
      await enroll(klass, student, 'active');
      return { student, meal: await meal(student, plus(12)) };
    };
    const trial = async (student: string, session: string) => {
      const id = await one(
        `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
         values ($1, $2, $3, 'scheduled', $4)`,
        [ctx.orgId, student, fx.course, fx.parentUser],
      );
      await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
        id,
        session,
      ]);
    };
    const trying = await setup('午甲');
    await trial(trying.student, other);
    const sameClass = await setup('午乙');
    await trial(sameClass.student, own);
    const paused = await setup('午丙');
    await enroll(fx.b, paused.student, 'suspended');
    const wrongCampus = await setup('午丁');
    await enroll(fx.b, wrongCampus.student, 'active');
    const nowhere = await setup('午戊'); // 餐記在別校，那天哪裡都沒課：由那校決定，不動（#3764）
    await q('update meal_records set campus_id = $2 where id = any($1)', [
      [wrongCampus.meal, nowhere.meal],
      fx.other,
    ]);

    expect((await post(klass, { endDate: plus(10) })).status).toBe(200);
    const rows = await q<{ id: string; ordered: boolean }>(
      'select id, ordered from meal_records where id = any($1)',
      [[trying.meal, sameClass.meal, paused.meal, wrongCampus.meal, nowhere.meal]],
    );
    expect(Object.fromEntries(rows.map((m) => [m.id, m.ordered]))).toEqual({
      [trying.meal]: true,
      [sameClass.meal]: false,
      [paused.meal]: false,
      [wrongCampus.meal]: true,
      [nowhere.meal]: true,
    });
  });

  it('這校沒課、別校還有課的餐（#3468）：列出來不自動取消，勾了的才取消；已開進帳單的不列、繳過的列給財務', async () => {
    const klass = await newClass('兩校都上', plus(60));
    const far = await one(
      "insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, '分校的課', $4)",
      [ctx.orgId, fx.other, fx.course, plus(90)],
    );
    const student = await newKid('寅');
    await enroll(klass, student, 'active');
    await enroll(far, student, 'active');
    const m: string[] = [];
    for (const n of [12, 14]) {
      await addSession(klass, plus(n));
      await addSession(far, plus(n), '20:00');
      m.push(await meal(student, plus(n)));
    }
    await addSession(far, plus(16));
    const [item] = await invoice(student, [[null, 'meal', 80, null]], 80);
    const billed = await meal(student, plus(16), item!);
    // STUDENT_CAMPUS_SQL 挑哪一班不保證，明寫這校
    await q('update meal_records set campus_id = $2 where id = any($1)', [
      [...m, billed],
      fx.campus,
    ]);

    const { data } = await preview(klass, `endDate=${plus(10)}`);
    expect(data['meals']).toEqual([]);
    expect(data['elsewhereMeals']).toEqual([
      { mealId: m[0], name: '寅', date: plus(12), campusName: '本校', campusNames: ['分校'] },
      { mealId: m[1], name: '寅', date: plus(14), campusName: '本校', campusNames: ['分校'] },
    ]);
    // 開過帳又繳了的視窗不能勾，改列進已繳之後的錢，由財務決定（R29）
    expect(data['paidAfter']).toMatchObject([
      { name: '寅', label: `${Number(plus(16).slice(5, 7))} 月餐費（有幾天別校還有課）`, paid: 80 },
    ]);
    const res = await post(klass, { endDate: plus(10), cancelMealIds: [m[0], billed] });
    expect(res.status).toBe(200);
    const rows = await q<{ id: string; ordered: boolean; batched: boolean }>(
      'select id, ordered, cancelled_batch_id is not null as batched from meal_records where id = any($1)',
      [[...m, billed]],
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, [r.ordered, r.batched]]))).toEqual({
      [m[0]!]: [false, true],
      [m[1]!]: [true, false],
      [billed]: [true, false],
    });
    const [note] = await q<{ body: string }>(
      `select payload->>'body' as body from notifications
        where org_id = $1 and kind = 'class_ended' and payload->>'title' like '兩校都上%'`,
      [ctx.orgId],
    );
    expect(note?.body).toContain('寅已繳結束日之後的學費、餐費或還有剩堂');
    expect(note?.body).toContain('有餐費那幾天別校還有課，先確認要不要留。');
  });

  it('停用：這班今天的課已經開始，停權中的人不會來 → 他今天的餐照列、勾了送出真的取消；在籍的、剛繳費的不列，送了 id 也不動（#3468）', async () => {
    const klass = await newClass('停權今天班', plus(90));
    await q("update sessions set end_time = '00:01' where id = $1", [
      await addSession(klass, plus(0), '00:00'),
    ]);
    const paused = await newKid('停今');
    await enroll(klass, paused, 'suspended', plus(-3));
    const present = await newKid('在今');
    await enroll(klass, present, 'active');
    const mealId = await meal(paused, plus(0));
    const eaten = await meal(present, plus(0));
    // 上完課才繳費：那堂記成「繳費前」，但人來了
    const paid = await newKid('繳今');
    const paidEnr = await enroll(klass, paid, 'pending_payment');
    await q("update enrollments set status = 'active' where id = $1", [paidEnr]);
    const paidMeal = await meal(paid, plus(0));
    expect((await preview(klass, 'deactivate=true')).data['todayMeals']).toEqual([
      { mealId, name: '停今' },
    ]);
    const res = await post(klass, { deactivate: true, cancelMealIds: [mealId, eaten, paidMeal] });
    expect(res.status).toBe(200);
    const rows = await q<{ id: string; ordered: boolean }>(
      'select id, ordered from meal_records where id = any($1)',
      [[mealId, eaten, paidMeal]],
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, r.ordered]))).toEqual({
      [mealId]: false,
      [eaten]: true,
      [paidMeal]: true,
    });
  });

  it('停用：今天在同一校有別班（待繳費）或別班的試聽 → 今天的餐不列；只有這班自己的試聽照列（#3468）', async () => {
    const klass = await newClass('今天看別的課', plus(30));
    const own = await addSession(klass, plus(0), '23:59');
    const busy = await newClass('今天的別班', plus(30));
    const other = await addSession(busy, plus(0), '09:00');
    const kids: Record<string, string> = {};
    for (const name of ['卯甲', '卯乙', '卯丙']) {
      const s = await newKid(name);
      await enroll(klass, s, 'active');
      kids[name] = await meal(s, plus(0));
      if (name === '卯甲') await enroll(busy, s, 'pending_payment');
      else {
        const id = await one(
          `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
           values ($1, $2, $3, 'scheduled', $4)`,
          [ctx.orgId, s, fx.course, fx.parentUser],
        );
        await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
          id,
          name === '卯乙' ? other : own,
        ]);
      }
    }
    expect((await preview(klass, 'deactivate=true')).data['todayMeals']).toEqual([
      { mealId: kids['卯丙'], name: '卯丙' },
    ]);
  });

  it('來試聽的人的便當（#3765）：列出來給行政勾、不自動取消；那天這校還有別的課、訂在別校的不列；開進帳單的只列；不通知家長', async () => {
    const klass = await newClass('試聽便當班', plus(60));
    const busy = await newClass('試聽便當的別班', plus(60));
    const days = [
      await addSession(klass, plus(0), '23:59'),
      await addSession(klass, plus(12)),
      await addSession(klass, plus(14)),
    ];
    await addSession(busy, plus(12));
    const trial = async (name: string) => {
      const student = await newKid(name);
      const id = await one(
        `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
         values ($1, $2, $3, 'scheduled', $4)`,
        [ctx.orgId, student, fx.course, fx.parentUser],
      );
      for (const s of days) {
        await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
          id,
          s,
        ]);
      }
      return student;
    };
    const kid = await trial('試餐');
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      fx.parent,
      kid,
    ]);
    const [item] = await invoice(kid, [[null, 'meal', 80, null]], 0);
    const [today, later, billed, noClass] = [
      await meal(kid, plus(0)),
      await meal(kid, plus(12)),
      await meal(kid, plus(14), item),
      await meal(kid, plus(13)),
    ];
    const elsewhere = await trial('試餐別班');
    await enroll(busy, elsewhere, 'active');
    const kept = await meal(elsewhere, plus(12));
    const far = await trial('試餐別校');
    const farMeal = await meal(far, plus(12));
    await q('update meal_records set campus_id = $2 where id = $1', [farMeal, fx.other]);

    const row = { name: '試餐', campusName: '本校', campusNames: [], billed: false };
    const { data } = await preview(klass, 'deactivate=true');
    expect(data['trialMeals']).toEqual([
      { ...row, mealId: today, date: plus(0), today: true },
      { ...row, mealId: later, date: plus(12), today: false },
      { ...row, mealId: billed, date: plus(14), today: false, billed: true },
    ]);
    expect([data['meals'], data['todayMeals'], data['elsewhereMeals']]).toEqual([[], [], []]);
    // 改結束日：今天照常上課，不列
    expect(
      (
        (await preview(klass, `endDate=${plus(10)}`)).data['trialMeals'] as Array<{ date: string }>
      ).map((m) => m.date),
    ).toEqual([plus(12), plus(14)]);

    const all = [today, later, billed, noClass, kept, farMeal];
    const res = await post(klass, {
      deactivate: true,
      cancelMealIds: [later, billed, noClass, kept, farMeal],
    });
    expect(res.status).toBe(200);
    const rows = await q<{ id: string; ordered: boolean; batch: string | null }>(
      'select id, ordered, cancelled_batch_id as batch from meal_records where id = any($1)',
      [all],
    );
    expect(rows.filter((r) => !r.ordered)).toEqual([
      { id: later, ordered: false, batch: expect.any(String) },
    ]);
    expect(
      await q("select 1 from notifications where org_id = $1 and payload->>'body' like '%試餐%'", [
        ctx.orgId,
      ]),
    ).toEqual([]);
  });

  it('試聽與還沒處理的申請：只列、不動；結束日以前的試聽、已處理的申請、別班的不列；沒有 manage_students 只看筆數（#3459）', async () => {
    const klass = await newClass('有申請班', plus(60));
    const before = await addSession(klass, plus(5));
    const after1 = await addSession(klass, plus(12));
    const after2 = await addSession(klass, plus(14));
    const trial = async (name: string, status: string, sessions: string[]) => {
      const id = await one(
        `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
         values ($1, $2, $3, $4::trial_request_status, $5)`,
        [ctx.orgId, await newKid(name), fx.course, status, fx.parentUser],
      );
      for (const s of sessions) {
        await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
          id,
          s,
        ]);
      }
      return id;
    };
    const listedTrial = await trial('試甲', 'scheduled', [before, after1, after2]);
    await trial('試乙', 'scheduled', [before]);
    await trial('試丙', 'cancelled', [after1]);
    const request = async (target: string, name: string, status: string) =>
      one(
        `insert into enrollment_requests (org_id, student_id, class_id, status, requested_by)
         values ($1, $2, $3, $4::enrollment_request_status, $5)`,
        [ctx.orgId, await newKid(name), target, status, fx.parentUser],
      );
    const pending = await request(klass, '申甲', 'pending');
    const waiting = await request(klass, '申乙', 'waitlist');
    await request(klass, '申丙', 'rejected');
    await request(fx.b, '申丁', 'pending');
    const publicApp = async (name: string, status: string) => {
      const id = await one(
        `insert into public_applications
           (org_id, kind, status, parent_name, parent_phone, parent_relation, student_name,
            student_grade, student_school, consented_at)
         values ($1, 'enrollment', $2::public_application_status, '家長', '0900000000', '母親', $3, 'J2', '國中', now())`,
        [ctx.orgId, status, name],
      );
      await q('insert into public_application_targets (application_id, class_id) values ($1, $2)', [
        id,
        klass,
      ]);
      return id;
    };
    const fresh = await publicApp('公甲', 'new');
    const contacted = await publicApp('公乙', 'contacted');
    await publicApp('公丙', 'converted');

    const { data } = await preview(klass, `endDate=${endDate}`);
    expect(data['trials']).toEqual([
      { requestId: listedTrial, name: '試甲', dates: [plus(12), plus(14)] },
    ]);
    expect(data['requests']).toEqual([
      { id: pending, name: '申甲', waitlist: false },
      { id: waiting, name: '申乙', waitlist: true },
      { id: fresh, name: '公甲', waitlist: false },
      { id: contacted, name: '公乙', waitlist: false },
    ]);
    expect(data['requestCount']).toBe(4);

    const all = ctx.permissions;
    ctx.permissions = all.filter((p) => p !== 'manage_students');
    try {
      const limited = (await preview(klass, `endDate=${endDate}`)).data;
      expect(limited['requests']).toEqual([]);
      expect(limited['requestCount']).toBe(4);
    } finally {
      ctx.permissions = all;
    }

    expect((await post(klass, { endDate })).status).toBe(200);
    const left = await q<{ status: string }>(
      `select status::text as status from trial_requests where id = $1
       union all select status::text from enrollment_requests where id = any($2)
       union all select status::text from public_applications where id = any($3)`,
      [listedTrial, [pending, waiting], [fresh, contacted]],
    );
    expect(left.map((r) => r.status).sort()).toEqual(
      ['scheduled', 'pending', 'waitlist', 'new', 'contacted'].sort(),
    );
  });

  it('停用一個早就結束的班：結束日不往後改（R1）；過去與當天的餐、過去沒標完成的課都不動，只動今天之後的', async () => {
    const klass = await newClass('早結束班', plus(-5));
    const kid = await newKid('丑');
    await enroll(klass, kid, 'active');
    const eaten = await meal(kid, plus(-3));
    const today = await meal(kid, plus(0));
    const future = await meal(kid, plus(4));
    const pastSession = await addSession(klass, plus(-2));
    const futureSession = await addSession(klass, plus(3));
    const before = await preview(klass, 'deactivate=true');
    expect(before.data['meals']).toEqual([expect.objectContaining({ name: '丑', count: 1 })]);
    const res = await post(klass, { deactivate: true });
    expect(res.status).toBe(200);
    const [cls] = await q<{ end_date: string; is_active: boolean }>(
      "select to_char(end_date, 'YYYY-MM-DD') as end_date, is_active from classes where id = $1",
      [klass],
    );
    expect(cls).toEqual({ end_date: plus(-5), is_active: false });
    const meals = await q<{ id: string; ordered: boolean }>(
      'select id, ordered from meal_records where id = any($1)',
      [[eaten, today, future]],
    );
    expect(Object.fromEntries(meals.map((m) => [m.id, m.ordered]))).toEqual({
      [eaten]: true,
      [today]: true,
      [future]: false,
    });
    const sessions = await q<{ id: string; status: string }>(
      'select id, status from sessions where id = any($1)',
      [[pastSession, futureSession]],
    );
    expect(Object.fromEntries(sessions.map((x) => [x.id, x.status]))).toEqual({
      [pastSession]: 'scheduled',
      [futureSession]: 'cancelled',
    });
  });

  it('停權改退班：收到結束日，日到班的堂數制學生停權那段不補扣（#3476、#3402）', async () => {
    const daily = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '日到班校', '{(2000-01-01 00:00+08,)}')",
      [ctx.orgId],
    );
    const klass = await one(
      'insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, $4, $5)',
      [ctx.orgId, daily, fx.course, '日到班班', plus(30)],
    );
    const kid = await newKid('寅');
    const enr = await enroll(klass, kid, 'suspended', plus(-10));
    await q("update enrollments set billing_mode = 'session_pack' where id = $1", [enr]);
    await q(
      'insert into session_packs (org_id, enrollment_id, purchased_count) values ($1, $2, 10)',
      [ctx.orgId, enr],
    );
    // 停權期間上完的一堂，那天分校有人刷卡（日到班才會把沒紀錄的算缺席）
    await addSession(klass, plus(-5), '09:00', 'completed');
    const other = await newKid('卯');
    await q(
      "insert into daily_checkins (org_id, student_id, checkin_date, campus_id, source) values ($1, $2, $3, $4, 'scan')",
      [ctx.orgId, other, plus(-5), daily],
    );
    const left = async () =>
      remainingSessions(
        [{ purchasedCount: 10, releasedCount: 0 }],
        await attendanceStatusesViaSql(pool!, {
          orgId: ctx.orgId,
          classId: klass,
          studentId: kid,
          enrollmentId: enr,
          since: null,
        }),
        true,
      );
    const before = await left();
    expect((await post(klass, { deactivate: true })).status).toBe(200);
    const [e] = await q<{ status: string; effective_to: string }>(
      "select status, to_char(effective_to, 'YYYY-MM-DD') as effective_to from enrollments where id = $1",
      [enr],
    );
    expect(e).toEqual({ status: 'withdrawal', effective_to: plus(0) });
    expect(await left()).toBe(before);
  });

  // 改過計費方式（#3373）：起算日以前上的那堂不扣，收掉的那包不算；收掉日還沒到的照舊算。
  // 新的那包買 4 堂、收回過 1 堂（#3300）→ 剩 3 堂
  it('還剩幾堂：改成堂數制以前的課不扣堂，收掉的包不算；排定改走、還沒到那天的照原本的起算日（#3503）', async () => {
    const klass = await newClass('改計費班', plus(30));
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '改計費班', $2, '18:00', '19:00', $3)`,
      [ctx.orgId, plus(-6), fx.campus],
    );
    const held = await addSession(klass, plus(-6), '18:00', 'completed');
    await q('update sessions set event_id = $2 where id = $1', [held, event]);
    const attended = async (name: string) => {
      const student = await newKid(name);
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'present')`,
        [ctx.orgId, event, student],
      );
      return enroll(klass, student, 'active');
    };
    // 三天前改成堂數制：以前收掉的那包（5 堂）不算
    const switched = await attended('改成堂數制');
    await q(
      "update enrollments set billing_mode = 'session_pack', billing_from = $2 where id = $1",
      [switched, plus(-3)],
    );
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, closed_on)
       values ($1, $2, 5, $3), ($1, $2, 4, null)`,
      [ctx.orgId, switched, plus(-3)],
    );
    // 排定三天後改走月繳：計費方式當下就換了，那包還在用，只從它自己的起算日扣（#3503）
    const leaving = await attended('排定改月繳');
    await q('update enrollments set billing_from = $2 where id = $1', [leaving, plus(3)]);
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, closed_on, counts_from)
       values ($1, $2, 6, $3, $4)`,
      [ctx.orgId, leaving, plus(3), plus(-3)],
    );
    const { data } = await preview(klass, `endDate=${plus(10)}`);
    const left = (data['paidAfter'] as Array<{ name: string; label: string }>).map(
      (p): [string, string] => [p.name, p.label],
    );
    expect(Object.fromEntries(left)).toEqual({
      改成堂數制: '還剩 4 堂',
      排定改月繳: '還剩 6 堂',
    });
  });

  it('還剩幾堂：退過的堂數要扣掉——買 12、上 3、退 4 → 還剩 5 堂；退費走帳單的退費（#3434）', async () => {
    const klass = await newClass('退堂班', plus(30));
    const student = await newKid('退堂');
    const enrollment = await enroll(klass, student, 'active');
    await q("update enrollments set billing_mode = 'session_pack' where id = $1", [enrollment]);
    const [item] = await invoice(student, [[enrollment, 'session_pack', 6000, null]], 6000);
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, invoice_item_id) values ($1, $2, 12, $3)`,
      [ctx.orgId, enrollment, item],
    );
    for (const n of [-6, -5, -4]) {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '退堂班', $2, '18:00', '19:00', $3)`,
        [ctx.orgId, plus(n), fx.campus],
      );
      const held = await addSession(klass, plus(n), '18:00', 'completed');
      await q('update sessions set event_id = $2 where id = $1', [held, event]);
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'present')`,
        [ctx.orgId, event, student],
      );
    }
    const labels = async () =>
      (
        (await preview(klass, `endDate=${plus(10)}`)).data['paidAfter'] as Array<{ label: string }>
      ).map((p) => p.label);
    expect(await labels()).toEqual(['還剩 9 堂']);
    await refund(await invoiceOf(item!), 6000, { packCount: 4, amount: 2000 });
    expect(await labels()).toEqual(['還剩 5 堂']);
  });

  it('撤回退費：之後因收班而結束的可以撤，報名狀態不變；結算過的、自己退班的照擋（#3434）', async () => {
    const klass = await newClass('撤回班', plus(30));
    const make = async (name: string) => {
      const student = await newKid(name);
      const enrollment = await enroll(klass, student, 'active');
      const [item] = await invoice(student, [[enrollment, 'tuition', 3000, null]], 3000);
      const id = await invoiceOf(item!);
      return { enrollment, id, action: await refund(id, 3000, { amount: 500 }) };
    };
    const ended = await make('收班的');
    const settled = await make('結算過的');
    const left = await make('自己先退班的');
    // 辦好退班、最後一天還沒到（R3）：收班也會留快照，記的是退班
    await q("update enrollments set status = 'withdrawal', effective_to = $2 where id = $1", [
      left.enrollment,
      plus(3),
    ]);
    expect((await post(klass, { deactivate: true })).status).toBe(200);
    await q('update enrollment_end_snapshots set settled_at = now() where enrollment_id = $1', [
      settled.enrollment,
    ]);
    const enrollmentOf = (id: string) =>
      q(
        `select e.status::text as status, e.effective_to::text as effective_to, e.status_reason,
                x.status::text as snapshot, x.settled_at
           from enrollments e join enrollment_end_snapshots x on x.enrollment_id = e.id where e.id = $1`,
        [id],
      );
    const before = await enrollmentOf(ended.enrollment);
    expect(before).toMatchObject([{ status: 'withdrawal', snapshot: 'active' }]);

    const revoke = async (r: { id: string; action: string }) => {
      const res = await send(`/api/invoices/${r.id}/refunds/${r.action}/revoke`, {
        moneyReturned: false,
        note: '選錯了',
      });
      const [money] = await q<{ total: number; net: number }>(
        `select (select sum(amount)::int from invoice_items where invoice_id = $1) as total,
                (select sum(case when kind = 'refund' then -amount else amount end)::int
                   from payment_records where invoice_id = $1) as net`,
        [r.id],
      );
      return [res.status, ((await res.json()) as { code?: string }).code, money!.total, money!.net];
    };
    expect(await revoke(ended)).toEqual([200, undefined, 3000, 3000]);
    expect(await enrollmentOf(ended.enrollment)).toEqual(before);
    expect(await revoke(settled)).toEqual([409, 'WITHDRAWN_SINCE', 2500, 2500]);
    expect(await revoke(left)).toEqual([409, 'WITHDRAWN_SINCE', 2500, 2500]);
  });

  // 預定退班（#3405）：上到結束日之後的跟班一起截、預定關掉（不然那天過了排程又退一次、又叫財務算錢）；上到結束日以前的照舊
  it('預定退班：上到結束日之後的截到結束日、預定關掉；結束日以前的預定不動', async () => {
    const klass = await newClass('預定退班班', plus(30));
    const plan = async (name: string, lastDay: string) => {
      const enr = await enroll(klass, await newKid(name), 'active');
      await q('update enrollments set effective_to = $2 where id = $1', [enr, lastDay]);
      await q(
        `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason)
         values ($1, $2, $3, '搬家')`,
        [ctx.orgId, enr, lastDay],
      );
      return enr;
    };
    const late = await plan('巳', plus(20));
    const early = await plan('午', plus(5));
    expect((await post(klass, { endDate: plus(10) })).status).toBe(200);
    const rows = await q<{ id: string; effective_to: string; open: boolean }>(
      `select e.id, to_char(e.effective_to, 'YYYY-MM-DD') as effective_to,
              exists (select 1 from enrollment_withdrawal_plans w
                       where w.enrollment_id = e.id and w.ended_at is null) as open
         from enrollments e where e.id = any($1)`,
      [[late, early]],
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, [r.effective_to, r.open]]))).toEqual({
      [late]: [plus(10), false],
      [early]: [plus(5), true],
    });
  });

  // 收班取消看那堂最近一次取消是不是收班那批（class_end_runs.batch_id），不用日期猜（反方席 12-26，原 #3469）
  it('這期的堂：調到結束日後被收班取消的算收班取消；調到結束日前、之前就停課的仍是一般停課', async () => {
    const klass = await newClass('調課收班班', plus(30));
    const log = (session: string, type: string, original: string | null = null) =>
      q(
        `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
         values ($1, $2, $3, 'single', $4)`,
        [ctx.orgId, session, type, original],
      );
    // 甲：+5 調到 +15，之後班改 +10 結束、被收班取消
    const a = await addSession(klass, plus(15));
    await log(a, 'reschedule', plus(5));
    // 乙：+15 調到 +5，老師請假停掉
    const b = await addSession(klass, plus(5), '18:00', 'cancelled');
    await log(b, 'reschedule', plus(15));
    await log(b, 'cancellation');
    // 丙：+18 先停課又復課，之後被收班取消 → 看最近那次
    const c = await addSession(klass, plus(18));
    await log(c, 'cancellation');
    await log(c, 'uncancel');
    // 丁：+16 收班前就停掉（日子在結束日之後）：不是收班取消
    const d = await addSession(klass, plus(16), '18:00', 'cancelled');
    await log(d, 'cancellation');
    expect((await post(klass, { endDate: plus(10) })).status).toBe(200);
    const rows =
      (
        await periodSessions(pool!, {
          orgId: ctx.orgId,
          classIds: [klass],
          period: { start: plus(0), end: plus(20) },
        })
      ).get(klass) ?? [];
    expect(rows.map((r) => [r.sessionId, r.originalDate, r.state])).toEqual([
      [a, plus(5), 'class_ended'],
      [b, plus(15), 'cancelled'],
      [d, plus(16), 'cancelled'],
      [c, plus(18), 'class_ended'],
    ]);
  });

  it('停權時設了結束日、復學後再提早收一次：快照記收班前的在籍', async () => {
    const klass = await newClass('復學再收班', plus(30));
    const enr = await enroll(klass, await newKid('復學生'), 'suspended');
    const snapshot = async () =>
      (
        await q<{ status: string; effective_to: string | null }>(
          'select status::text as status, effective_to::text as effective_to from enrollment_end_snapshots where enrollment_id = $1',
          [enr],
        )
      )[0];
    expect((await post(klass, { endDate: plus(20) })).status).toBe(200);
    expect(await snapshot()).toEqual({ status: 'suspended', effective_to: null });
    await q("update enrollments set status = 'active', status_changed_at = $2 where id = $1", [
      enr,
      plus(0),
    ]);
    // 開帳只挑快照是在籍的（billing-runs）：還記停權的話，最後那期不會開
    expect((await post(klass, { endDate: plus(0) })).status).toBe(200);
    expect(await snapshot()).toEqual({ status: 'active', effective_to: null });
  });

  it('收到今天、改成退班之後再往前收 5 天：快照仍是原本的在籍、原因與狀態日期', async () => {
    const klass = await newClass('收錯日子班', plus(30));
    const enr = await enroll(klass, await newKid('收錯生'), 'active');
    await q("update enrollments set status_changed_at = $2, status_reason = '復學' where id = $1", [
      enr,
      plus(-20),
    ]);
    // 往前收到過去的日子，網頁送不出來（API 擋 400），所以直接呼叫函式
    for (const end of [plus(0), plus(-5)]) {
      const done = await withTx(pool!, (db) =>
        applyClassEnd(db, {
          orgId: ctx.orgId,
          classId: klass,
          userId: ctx.userId,
          today: plus(0),
          now: '12:00:00',
          endDate: end,
          deactivate: false,
          reason: '收班',
          batchId: crypto.randomUUID(),
          actorName: null,
        }),
      );
      expect(done).toMatchObject({ preview: { ending: [{ enrollmentId: enr }] } });
    }
    expect(
      await q(
        `select e.status::text as now, e.effective_to::text as last_day, x.status::text as status,
                x.status_reason, x.status_changed_at::text as changed
           from enrollments e join enrollment_end_snapshots x on x.enrollment_id = e.id where e.id = $1`,
        [enr],
      ),
    ).toEqual([
      {
        now: 'withdrawal',
        last_day: plus(-5),
        status: 'active',
        status_reason: '復學',
        changed: plus(-20),
      },
    ]);
  });

  it('兩班同一批收班（共用 batch_id）：每堂認到自己班那次收班，不會認到別班的', async () => {
    const batchId = crypto.randomUUID();
    const sessions: string[] = [];
    const klasses = [await newClass('同批一班', plus(30)), await newClass('同批二班', plus(30))];
    for (const klass of klasses) {
      sessions.push(await addSession(klass, plus(15)));
      await withTx(pool!, (db) =>
        applyClassEnd(db, {
          orgId: ctx.orgId,
          classId: klass,
          userId: ctx.userId,
          today: plus(0),
          now: '12:00:00',
          endDate: plus(10),
          deactivate: false,
          reason: '收班',
          batchId,
          actorName: null,
        }),
      );
    }
    const rows = await q<{ id: string; run_class: string }>(
      `select s.id, r.class_id as run_class
         from sessions s left join class_end_runs r on r.id = (${CLASS_END_RUN_ID_SQL})
        where s.id = any($1)`,
      [sessions],
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, r.run_class]))).toEqual({
      [sessions[0]!]: klasses[0],
      [sessions[1]!]: klasses[1],
    });
  });

  it('並行：另一個連線先把報名退在較早的日子，等它 COMMIT 後送出的提前結束不蓋掉那天', async () => {
    const klass = await newClass('並行班', plus(60));
    const kid = await newKid('辰');
    const enr = await enroll(klass, kid, 'active');
    const other = await pool!.connect();
    try {
      await other.query('begin');
      await other.query(
        "update enrollments set status = 'withdrawal', effective_to = $2 where id = $1",
        [enr, plus(5)],
      );
      const pending = post(klass, { endDate: plus(10) });
      await new Promise((r) => setTimeout(r, 300));
      await other.query('commit');
      expect((await pending).status).toBe(200);
    } finally {
      other.release();
    }
    const [e] = await q<{ status: string; effective_to: string }>(
      "select status, to_char(effective_to, 'YYYY-MM-DD') as effective_to from enrollments where id = $1",
      [enr],
    );
    expect(e).toEqual({ status: 'withdrawal', effective_to: plus(5) });
  });

  it('並行：餐剛被另一個連線開進帳單、等它 COMMIT 後送出的提前結束不取消那份餐', async () => {
    const klass = await newClass('並行餐班', plus(60));
    const kid = await newKid('巳');
    await enroll(klass, kid, 'active');
    const m = await meal(kid, plus(20));
    const [item] = await invoice(kid, [[null, 'meal', 80, null]], 0);
    const other = await pool!.connect();
    try {
      await other.query('begin');
      await other.query('update meal_records set invoice_item_id = $2 where id = $1', [m, item]);
      const pending = post(klass, { endDate: plus(10) });
      await new Promise((r) => setTimeout(r, 300));
      await other.query('commit');
      expect((await pending).status).toBe(200);
    } finally {
      other.release();
    }
    const [row] = await q<{ ordered: boolean }>('select ordered from meal_records where id = $1', [
      m,
    ]);
    expect(row!.ordered).toBe(true);
  });

  it('報名本來就比結束日早到期的不改晚；別班那堂停課、別班報名已到期、退班當天那堂不算、別班停權 → 那天的餐取消', async () => {
    const klass = await newClass('到期班', plus(60));
    const end = plus(10);
    // 午：報名 plus(5) 就到期 → 不動
    const wu = await newKid('午');
    const early = await enroll(klass, wu, 'active');
    await q('update enrollments set effective_to = $2 where id = $1', [early, plus(5)]);
    // 未：也在 Y 班（plus(12) 那堂停課、plus(16) 照上）與 Z 班（報名 plus(13) 到期、plus(14) 有課）
    const wei = await newKid('未');
    await enroll(klass, wei, 'active');
    const y = await newClass('Y 班', plus(90));
    await enroll(y, wei, 'active');
    await addSession(y, plus(12), '18:00', 'cancelled');
    await addSession(y, plus(16));
    const z = await newClass('Z 班', plus(90));
    const zEnr = await enroll(z, wei, 'active');
    await q('update enrollments set effective_to = $2 where id = $1', [zEnr, plus(13)]);
    await addSession(z, plus(14));
    // W 班：退班最後一天 plus(18)、只算到 12:00，那天的課 18:00 → 不算在籍（ENROLLED_ON_SESSION_SQL）
    const w = await newClass('W 班', plus(90));
    const wEnr = await enroll(w, wei, 'withdrawal');
    await q("update enrollments set effective_to = $2, last_day_until = '12:00' where id = $1", [
      wEnr,
      plus(18),
    ]);
    await addSession(w, plus(18));
    // V 班：停權中，plus(22) 有課 → 不算在籍
    const v = await newClass('V 班', plus(90));
    await enroll(v, wei, 'suspended', plus(-1));
    await addSession(v, plus(22));
    const m18 = await meal(wei, plus(18));
    const m22 = await meal(wei, plus(22));
    const m12 = await meal(wei, plus(12));
    const m14 = await meal(wei, plus(14));
    const m16 = await meal(wei, plus(16));

    expect((await post(klass, { endDate: end })).status).toBe(200);
    const [e] = await q<{ status: string; effective_to: string }>(
      "select status, to_char(effective_to, 'YYYY-MM-DD') as effective_to from enrollments where id = $1",
      [early],
    );
    expect(e).toEqual({ status: 'active', effective_to: plus(5) });
    const meals = await q<{ id: string; ordered: boolean }>(
      'select id, ordered from meal_records where id = any($1)',
      [[m12, m14, m16, m18, m22]],
    );
    expect(Object.fromEntries(meals.map((x) => [x.id, x.ordered]))).toEqual({
      [m12]: false,
      [m14]: false,
      [m16]: true,
      [m18]: false,
      [m22]: false,
    });
  });

  it('已繳之後的錢：退過款用淨額、期繳那期早於結束日不列、堂數制扣已上的堂、剩 0 不列；同一位兩筆算 1 位；財務通知只給有權限的人；寫稽核', async () => {
    const klass = await newClass('財務班', plus(90));
    const end = plus(10);
    // 申：月繳，之後那個月 3000 繳清後退 1000 → 2000；另有一份已開帳、繳清的之後的餐
    const shen = await newKid('申');
    const shenEnr = await enroll(klass, shen, 'active');
    const [tuition] = await invoice(
      shen,
      [[shenEnr, 'tuition', 3000, firstOfMonth(plus(45))]],
      3000,
    );
    const [inv] = await q<{ invoice_id: string }>(
      'select invoice_id from invoice_items where id = $1',
      [tuition],
    );
    await q(
      `insert into payment_records (org_id, invoice_id, amount, method, kind) values ($1, $2, 1000, 'cash', 'refund')`,
      [ctx.orgId, inv!.invoice_id],
    );
    const [mealItem] = await invoice(shen, [[null, 'meal', 80, null]], 80);
    await meal(shen, plus(20), mealItem!);
    // 酉：期繳，那一期 plus(5) 就結束 → 不列
    const you = await newKid('酉');
    const youEnr = await enroll(klass, you, 'active');
    await q("update enrollments set billing_mode = 'period' where id = $1", [youEnr]);
    const cal = await one("insert into billing_calendars (org_id, name) values ($1, '早期')", [
      ctx.orgId,
    ]);
    const bp = await one(
      "insert into billing_periods (org_id, calendar_id, name, start_date, end_date) values ($1, $2, '秋季', $3, $4)",
      [ctx.orgId, cal, plus(-60), plus(5)],
    );
    const youInv = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, you],
    );
    await q(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, billing_period_id)
       values ($1, $2, 'tuition', 6000, $3)`,
      [youInv, youEnr, bp],
    );
    await q(
      `insert into payment_records (org_id, invoice_id, amount, method) values ($1, $2, 6000, 'cash')`,
      [ctx.orgId, youInv],
    );
    // 戌：買 3 堂上過 1 堂 → 還剩 2 堂；亥：買 1 堂上過 1 堂 → 不列
    const attended = async (enrollment: string, student: string, bought: number, day: number) => {
      await q("update enrollments set billing_mode = 'session_pack' where id = $1", [enrollment]);
      await q(
        'insert into session_packs (org_id, enrollment_id, purchased_count) values ($1, $2, $3)',
        [ctx.orgId, enrollment, bought],
      );
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '財務班', $2, '18:00', '19:00', $3)`,
        [ctx.orgId, plus(day), fx.campus],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '18:00', '19:00', 'completed', 'unassigned', $4)`,
        [ctx.orgId, klass, plus(day), event],
      );
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'present')`,
        [ctx.orgId, event, student],
      );
    };
    const xu = await newKid('戌');
    await attended(await enroll(klass, xu, 'active'), xu, 3, -3);
    const hai = await newKid('亥');
    await attended(await enroll(klass, hai, 'active'), hai, 1, -4);
    // 同分校、只管課程沒有 manage_finance 的管理員：收不到財務通知
    const { user: plain } = (await auth.api.createUser({
      body: {
        email: `c3365-class-end-${crypto.randomUUID()}@example.com`,
        name: '沒財務權限的管理員',
        data: { orgId: ctx.orgId },
      },
    })) as { user: { id: string } };
    users.push(plain.id);
    await q(
      `insert into user_roles (user_id, role, permissions) values ($1, 'admin', '["all_campuses", "manage_courses"]')`,
      [plain.id],
    );

    const res = await post(klass, { endDate: end });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        paidAfter: Array<{ name: string; label: string; paid: number | null }>;
        paidAfterCount: number;
      };
    };
    expect(body.data.paidAfter.map((p) => [p.name, p.label, p.paid]).sort()).toEqual(
      [
        ['申', `${Number(firstOfMonth(plus(45)).slice(5, 7))} 月學費`, 2000],
        ['申', `${Number(plus(20).slice(5, 7))} 月餐費`, 80],
        ['戌', '還剩 2 堂', null],
      ].sort(),
    );
    expect(body.data.paidAfterCount).toBe(2);

    const notes = await q<{ user_id: string; title: string }>(
      `select user_id, payload->>'title' as title from notifications
        where org_id = $1 and kind = 'class_ended' and payload->>'title' like '財務班%'`,
      [ctx.orgId],
    );
    expect(notes.map((n) => n.user_id)).toContain(ctx.userId);
    expect(notes.map((n) => n.user_id)).not.toContain(plain.id);
    expect(notes[0]!.title).toContain('還有 2 位的錢要處理');

    // 提前結束不是停用，操作紀錄要分得出來
    expect(await endAudits(klass)).toEqual([
      expect.objectContaining({ endDate: end, paidAfter: 3, deactivate: false }),
    ]);
  });

  it('結束日晚於原結束日 → 400，什麼都沒動（R2）', async () => {
    const klass = await newClass('不能延後班', plus(20));
    const res = await post(klass, { endDate: plus(30) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('END_DATE_LATER');
    expect((await preview(klass, `endDate=${plus(30)}`)).status).toBe(400);
    const [cls] = await q<{ end_date: string }>(
      "select to_char(end_date, 'YYYY-MM-DD') as end_date from classes where id = $1",
      [klass],
    );
    expect(cls!.end_date).toBe(plus(20));
  });

  it('已辦退班、最後一天還沒到（R3）；堂數制剩堂、期繳已繳列入已繳之後的錢（B）；沒 manage_finance 只看人數（A）', async () => {
    const klass = await newClass('混合班', plus(90));
    const end = plus(10);
    // 壬：已辦退班、最後一天 plus(30) → 收到結束日、狀態不變、之後的餐取消
    const ren = await newKid('壬');
    const renEnr = await enroll(klass, ren, 'withdrawal');
    await q("update enrollments set effective_to = $2, last_day_until = '18:00' where id = $1", [
      renEnr,
      plus(30),
    ]);
    const renMeal = await meal(ren, plus(20));
    // 癸：堂數制買 10 堂、還沒上 → 還剩 10 堂
    const gui = await newKid('癸');
    const guiEnr = await enroll(klass, gui, 'active');
    await q("update enrollments set billing_mode = 'session_pack' where id = $1", [guiEnr]);
    await q(
      'insert into session_packs (org_id, enrollment_id, purchased_count) values ($1, $2, 10)',
      [ctx.orgId, guiEnr],
    );
    // 子：期繳，這一期到 plus(60)、6000 繳清 → 照 #2962 分攤＝6000
    const zi = await newKid('子');
    const ziEnr = await enroll(klass, zi, 'active');
    await q("update enrollments set billing_mode = 'period' where id = $1", [ziEnr]);
    const cal = await one("insert into billing_calendars (org_id, name) values ($1, '學期')", [
      ctx.orgId,
    ]);
    const bp = await one(
      "insert into billing_periods (org_id, calendar_id, name, start_date, end_date) values ($1, $2, '寒假班', $3, $4)",
      [ctx.orgId, cal, plus(-30), plus(60)],
    );
    const inv = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, zi],
    );
    await q(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, billing_period_id)
       values ($1, $2, 'tuition', 6000, $3)`,
      [inv, ziEnr, bp],
    );
    await q(
      `insert into payment_records (org_id, invoice_id, amount, method) values ($1, $2, 6000, 'cash')`,
      [ctx.orgId, inv],
    );

    const rows = (d: Record<string, unknown>) =>
      (d['paidAfter'] as Array<{ name: string; label: string; paid: number | null }>)
        .map((p) => [p.name, p.label, p.paid])
        .sort();
    const full = await preview(klass, `endDate=${end}`);
    expect(full.status).toBe(200);
    expect(rows(full.data)).toEqual([
      ['子', '寒假班學費', 6000],
      ['癸', '還剩 10 堂', null],
    ]);
    expect(full.data['paidAfterCount']).toBe(2);
    expect((full.data['ending'] as Array<{ name: string }>).map((e) => e.name).sort()).toEqual(
      ['壬', '子', '癸'].sort(),
    );

    ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_finance');
    try {
      const limited = await preview(klass, `endDate=${end}`);
      expect(limited.data['paidAfter']).toEqual([]);
      expect(limited.data['paidAfterCount']).toBe(2);
      const res = await post(klass, { endDate: end });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Record<string, unknown> };
      expect(body.data['paidAfter']).toEqual([]);
      expect(body.data['paidAfterCount']).toBe(2);
    } finally {
      ctx.permissions = [...PERMISSIONS];
    }

    const [e] = await q<{ status: string; effective_to: string; last_day_until: string | null }>(
      "select status, to_char(effective_to, 'YYYY-MM-DD') as effective_to, last_day_until::text from enrollments where id = $1",
      [renEnr],
    );
    // 退班當天算到幾點是舊那一天的，日子改了就清掉
    expect(e).toEqual({ status: 'withdrawal', effective_to: end, last_day_until: null });
    const [m] = await q<{ ordered: boolean }>('select ordered from meal_records where id = $1', [
      renMeal,
    ]);
    expect(m!.ordered).toBe(false);
    // 財務通知的人數含堂數制剩堂
    const [note] = await q<{ title: string }>(
      `select payload->>'title' as title from notifications
        where org_id = $1 and kind = 'class_ended' and payload->>'title' like '混合班%'`,
      [ctx.orgId],
    );
    expect(note?.title).toContain('還有 2 位的錢要處理');
  });

  it('別機構的班 → 預覽與送出都 404，那個班沒動', async () => {
    const [foreign] = await q<{ id: string; end_date: string | null; is_active: boolean }>(
      "select id, to_char(end_date, 'YYYY-MM-DD') as end_date, is_active from classes where org_id <> $1 limit 1",
      [ctx.orgId],
    );
    expect((await preview(foreign!.id, `endDate=${plus(10)}`)).status).toBe(404);
    expect((await post(foreign!.id, { deactivate: true })).status).toBe(404);
    const [after] = await q<{ end_date: string | null; is_active: boolean }>(
      "select to_char(end_date, 'YYYY-MM-DD') as end_date, is_active from classes where id = $1",
      [foreign!.id],
    );
    expect(after).toEqual({ end_date: foreign!.end_date, is_active: foreign!.is_active });
  });

  it('分校範圍：只管別校、空範圍 → 預覽 404、送出 403，什麼都沒動', async () => {
    try {
      for (const scope of [[fx.other], []]) {
        ctx.campusScope = scope;
        const preview = await app.request(
          `/api/classes/${fx.b}/end-preview?endDate=${plus(30)}`,
          {},
          env,
        );
        expect(preview.status).toBe(404);
        expect((await post(fx.b, { endDate: plus(30) })).status).toBe(403);
        expect((await post(fx.b, { deactivate: true })).status).toBe(403);
      }
      // 管這間的看得到
      ctx.campusScope = [fx.campus];
      const ok = await app.request(`/api/classes/${fx.b}/end-preview?endDate=${plus(30)}`, {}, env);
      expect(ok.status).toBe(200);
    } finally {
      ctx.campusScope = null;
    }
    const [cls] = await q<{ end_date: string; is_active: boolean }>(
      "select to_char(end_date, 'YYYY-MM-DD') as end_date, is_active from classes where id = $1",
      [fx.b],
    );
    expect(cls).toEqual({ end_date: plus(90), is_active: true });
  });

  it('結束日早於今天 → 400、什麼都沒動', async () => {
    const res = await post(fx.b, { endDate: plus(-1) });
    expect(res.status).toBe(400);
    const [cls] = await q<{ end_date: string }>(
      "select to_char(end_date, 'YYYY-MM-DD') as end_date from classes where id = $1",
      [fx.b],
    );
    expect(cls!.end_date).toBe(plus(90));
  });
});
