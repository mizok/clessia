// scope-contract: GET /api/classes/:id/end-preview
// scope-contract: POST /api/classes/:id/end
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN, SEED_PARENT_USER } from '../test-utils/seed-borrow';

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

const ctx = { orgId: '', userId: '', campusScope: null as string[] | null };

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
  const fx = { campus: '', other: '', course: '', a: '', b: '', d: '', parentUser: '' };
  const kid: Record<string, string> = {};
  const enr: Record<string, string> = {};
  const endDate = plus(10);

  const addSession = (klass: string, date: string, start = '18:00', status = 'scheduled') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, $4, ($4::time + interval '1 hour')::time, $5, 'unassigned')`,
      [ctx.orgId, klass, date, start, status],
    );
  const enroll = (klass: string, student: string, status: string) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, $4, 'monthly', 3000, $5)`,
      [ctx.orgId, klass, student, status, plus(-60)],
    );
  const meal = (student: string, date: string, itemId: string | null = null) =>
    one(
      `insert into meal_records (org_id, student_id, meal_date, unit_price, invoice_item_id)
       values ($1, $2, $3, 80, $4)`,
      [ctx.orgId, student, date, itemId],
    );
  /** 一張單：明細 [enrollmentId|null, type, amount, period_month] ，繳 paid；void 就作廢 */
  const invoice = async (
    student: string,
    items: Array<[string | null, string, number, string | null]>,
    paid: number,
    voided = false,
  ) => {
    const inv = await one(`insert into invoices (org_id, student_id) values ($1, $2)`, [
      ctx.orgId,
      student,
    ]);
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
    const parent = await one(
      "insert into parents (org_id, user_id, name, status) values ($1, $2, '甲的家長', 'active')",
      [ctx.orgId, fx.parentUser],
    );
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
      for (const table of [
        'notifications',
        'meal_records',
        'payment_records',
        'invoices',
        'schedule_changes',
        'sessions',
        'enrollments',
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
    // 別校那天有課（訂餐沒記分校，可能在那裡吃）：不取消（#3429 同一條）
    const elsewhere = await one(
      "insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, '分校英文班', $4)",
      [ctx.orgId, fx.other, fx.course, plus(90)],
    );
    await enroll(elsewhere, kid['甲']!, 'active');
    await addSession(elsewhere, plus(25));
    const keptElsewhere = await meal(kid['甲']!, plus(25));
    // 別班的在籍跟點名名單同一份：待繳費不算有課 → 取消；預定退班、還沒到最後上課日算有課 → 不動
    await enroll(fx.b, kid['乙']!, 'pending_payment');
    const cutPending = await meal(kid['乙']!, plus(12));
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
    expect(data['meals']).toEqual([
      { enrollmentId: enr['乙'], name: '乙', count: 1 },
      { enrollmentId: enr['甲'], name: '甲', count: 1 },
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
      [[kept, cut, billedMeal, keptElsewhere, cutPending, keptLeaving]],
    );
    expect(Object.fromEntries(meals.map((m) => [m.id, m.ordered]))).toEqual({
      [kept]: true,
      [cut]: false,
      [billedMeal]: true,
      [keptElsewhere]: true,
      [cutPending]: false,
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

  it('停用＝今天結束：今天還沒開始的課取消、已開始的留著；在籍改退班，班級停用', async () => {
    const started = await addSession(fx.d, plus(0), '00:00');
    const later = await addSession(fx.d, plus(0), '23:59');
    const res = await post(fx.d, { deactivate: true });
    expect(res.status).toBe(200);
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
