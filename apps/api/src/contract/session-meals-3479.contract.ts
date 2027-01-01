import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import {
  MealsChangedError,
  mealAuditDetails,
  planSessionMeals,
  writeSessionMeals,
  type SessionDayChange,
  type SessionMealChoice,
  type SessionMealPlan,
} from '../lib/session-meals';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **停課、調課、恢復上課那天的餐（#3479）**：對真 DB 驗「列哪些人」與寫入。情境編號同單上的契約清單。
 * 後半走真的路由：五支入口的預覽與寫入、409、權限、稽核。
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
      // 只有課務權限：取消還沒開帳的餐不用財務權限
      set('permissions', ['manage_courses']);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId, pool as never));
      set('campusScope', ctx.campusScope);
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

run('停課、調課、恢復上課那天的餐（#3479）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const fx = { a: '', b: '', course: '', english: '', math: '', science: '' };
  const today = getCurrentTaipeiDateString();
  const day = (n: number) => addDaysToDateString(today, n);
  const D7 = day(7);
  const NONE: SessionMealChoice = { cancel: [], keep: [], restore: [], drop: [] };

  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;

  const klass = (campus: string, name: string) =>
    one('insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)', [
      ctx.orgId,
      campus,
      fx.course,
      name,
    ]);
  const student = (name: string) =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [ctx.orgId, name]);
  const enroll = (
    studentId: string,
    classId: string,
    p: { status?: string; to?: string | null } = {},
  ) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount,
                                effective_from, effective_to)
       values ($1, $2, $3, $4, 'monthly', 3000, $5, $6)`,
      [ctx.orgId, classId, studentId, p.status ?? 'active', day(-60), p.to ?? null],
    );
  /** 在這幾班上課的學生 */
  const kid = async (name: string, ...classes: string[]) => {
    const id = await student(name);
    for (const c of classes) await enroll(id, c);
    return id;
  };
  const session = (classId: string, date: string, start = '18:00', attendees?: string[]) =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, attendee_ids)
       values ($1, $2, $3, $4::time, $4::time + interval '2 hours', 'scheduled', 'unassigned', $5)`,
      [ctx.orgId, classId, date, start, attendees ?? null],
    );
  const meal = (studentId: string, date = D7, campus = fx.a) =>
    one(
      `insert into meal_records (org_id, student_id, meal_date, ordered, campus_id, unit_price)
       values ($1, $2, $3, true, $4, 80)`,
      [ctx.orgId, studentId, date, campus],
    );
  const mealOf = async (id: string) =>
    (
      await q<{ ordered: boolean; batch: string | null; campus: string; price: number }>(
        `select ordered, cancelled_batch_id as batch, campus_id as campus, unit_price::int as price
           from meal_records where id = $1`,
        [id],
      )
    )[0]!;

  /** 這份餐開進那校的帳單 */
  const bill = async (studentId: string, mealId: string, campus = fx.a) => {
    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id, invoice_no, issued_at, due_date)
       values ($1, $2, $3, '3479-1', $4, $4)`,
      [ctx.orgId, campus, studentId, today],
    );
    const item = await one(
      "insert into invoice_items (invoice_id, type, amount, note) values ($1, 'meal', 80, '餐費')",
      [invoice],
    );
    await q('update meal_records set invoice_item_id = $2 where id = $1', [mealId, item]);
  };

  type Op = { cancel?: string[]; restore?: string[]; move?: Record<string, string> };
  /** 先改課再問，跟路由同一個順序；`choose` 沒給＝只預覽（退回） */
  const change = async (
    op: Op,
    choose?: (
      plan: SessionMealPlan,
      db: PoolClient,
    ) => SessionMealChoice | Promise<SessionMealChoice>,
    batchId: string = randomUUID(),
  ): Promise<{ plan: SessionMealPlan; batchId: string }> => {
    const db = await pool!.connect();
    try {
      await db.query('begin');
      const ids = [...(op.cancel ?? []), ...(op.restore ?? []), ...Object.keys(op.move ?? {})];
      const { rows } = await db.query<{ id: string; date: string; start: string; end: string }>(
        `select id, session_date::text as date, start_time::text as start, end_time::text as "end"
           from sessions where id = any($1)`,
        [ids],
      );
      const slot = new Map(rows.map(({ id, ...s }) => [id, s]));
      const changes: SessionDayChange[] = [
        ...(op.cancel ?? []).map((id) => ({ sessionId: id, from: slot.get(id)!, to: null })),
        ...(op.restore ?? []).map((id) => ({ sessionId: id, from: null, to: slot.get(id)! })),
        ...Object.entries(op.move ?? {}).map(([id, date]) => ({
          sessionId: id,
          from: slot.get(id)!,
          to: { ...slot.get(id)!, date },
        })),
      ];
      await db.query("update sessions set status = 'cancelled' where id = any($1)", [
        op.cancel ?? [],
      ]);
      await db.query("update sessions set status = 'scheduled' where id = any($1)", [
        op.restore ?? [],
      ]);
      for (const [id, date] of Object.entries(op.move ?? {})) {
        await db.query('update sessions set session_date = $2 where id = $1', [id, date]);
      }
      const plan = await planSessionMeals(db, { orgId: ctx.orgId, today, changes });
      if (choose) {
        const choice = await choose(plan, db);
        await writeSessionMeals(db, { orgId: ctx.orgId, batchId, plan, choice });
      }
      await db.query(choose ? 'commit' : 'rollback');
      return { plan, batchId };
    } catch (err) {
      await db.query('rollback');
      throw err;
    } finally {
      db.release();
    }
  };
  const cancelAll = (plan: SessionMealPlan) => ({
    ...NONE,
    cancel: plan.cancellable.map((m) => m.mealId),
  });
  const restoreAll = (plan: SessionMealPlan) => ({
    ...NONE,
    restore: plan.restorable.map((m) => m.mealId),
  });
  const names = (meals: readonly { studentName: string }[]) =>
    meals.map((m) => m.studentName).sort();

  const PER_TEST = [
    'meal_records',
    'invoices',
    'leave_requests',
    'trial_requests',
    'sessions',
    'events',
    'enrollments',
    'students',
    'classes',
  ];
  const wipe = async () => {
    for (const table of PER_TEST) await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
  };

  beforeAll(async () => {
    app = (await import('../index')).default as unknown as typeof app;
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3479 契約：停課那天的餐')",
      [],
    );
    fx.a = await one("insert into campuses (org_id, name) values ($1, 'A 校')", [ctx.orgId]);
    fx.b = await one("insert into campuses (org_id, name) values ($1, 'B 校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '英文')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '國三英文', $3)",
      [ctx.orgId, fx.a, subject],
    );
  });
  beforeEach(async () => {
    ctx.campusScope = null;
    await wipe();
    fx.english = await klass(fx.a, '英文');
    fx.math = await klass(fx.a, '數學');
    fx.science = await klass(fx.b, '自然');
  });
  afterAll(async () => {
    if (!ctx.orgId) return;
    await wipe();
    for (const table of ['courses', 'subjects', 'campuses', 'audit_logs']) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  });

  it('1、15 停之後的課：三位都列；選兩位取消、一位保留，照選的寫。只預覽什麼都沒變', async () => {
    const s = await session(fx.english, D7);
    const ids: string[] = [];
    for (const name of ['小明', '小美', '小強']) ids.push(await meal(await kid(name, fx.english)));

    const { plan: seen } = await change({ cancel: [s] });
    expect(names(seen.cancellable)).toEqual(['小強', '小明', '小美'].sort());
    expect(seen.cancellable.every((m) => !m.today && m.elsewhere.length === 0)).toBe(true);
    expect((await q('select status from sessions where id = $1', [s]))[0]).toEqual({
      status: 'scheduled',
    });
    expect((await mealOf(ids[0]!)).ordered).toBe(true);

    const { batchId } = await change({ cancel: [s] }, () => ({
      ...NONE,
      cancel: ids.slice(0, 2),
      keep: ids.slice(2),
    }));
    expect(await mealOf(ids[0]!)).toMatchObject({ ordered: false, batch: batchId });
    expect(await mealOf(ids[1]!)).toMatchObject({ ordered: false, batch: batchId });
    expect(await mealOf(ids[2]!)).toMatchObject({ ordered: true, batch: null });
  });

  it('2、3 今天的列出並標今天；過去的不列', async () => {
    const [now, past] = [await session(fx.english, today), await session(fx.english, day(-7))];
    const m = await kid('小明', fx.english);
    await meal(m, today);
    await meal(m, day(-7));
    const { plan } = await change({ cancel: [now, past] });
    expect(plan.cancellable.map((x) => [x.date, x.today])).toEqual([[today, true]]);
  });

  it('11 恢復上課：今天的問訂回，過去的不問', async () => {
    const both = [await session(fx.english, today), await session(fx.english, day(-7))];
    const m = await kid('小明', fx.english);
    for (const date of [today, day(-7)]) {
      await q('update meal_records set ordered = false, cancelled_batch_id = $2 where id = $1', [
        await meal(m, date),
        randomUUID(),
      ]);
    }
    await q("update sessions set status = 'cancelled' where id = any($1)", [both]);
    const { plan } = await change({ restore: both });
    expect(plan.restorable.map((x) => [x.date, x.today])).toEqual([[today, true]]);
  });

  it('4 那天還有別的課：同分校的不列、只剩別校的列出並帶校名；餐訂在別校的都不列（#3764）', async () => {
    const s = await session(fx.english, D7);
    await session(fx.math, D7, '15:00');
    await session(fx.science, D7, '15:00');
    await meal(await kid('小明', fx.english));
    await meal(await kid('小華', fx.english, fx.math));
    await meal(await kid('小美', fx.english, fx.science));
    await meal(await kid('小芳', fx.english, fx.math), D7, fx.b);
    await meal(await kid('小文', fx.english), D7, fx.b);
    const { plan } = await change({ cancel: [s] });
    expect(new Map(plan.cancellable.map((m) => [m.studentName, m.elsewhere]))).toEqual(
      new Map([
        ['小明', []],
        ['小美', ['B 校']],
      ]),
    );
  });

  it('5、22 已開進帳單的另外列、不能取消；硬送就整筆退回', async () => {
    const s = await session(fx.english, D7);
    const mine = await meal(await kid('小明', fx.english));
    const an = await kid('小安', fx.english);
    const billed = await meal(an);
    await bill(an, billed);

    const { plan } = await change({ cancel: [s] });
    expect([names(plan.cancellable), names(plan.billed)]).toEqual([['小明'], ['小安']]);
    await expect(
      change({ cancel: [s] }, () => ({ ...NONE, cancel: [mine, billed] })),
    ).rejects.toBeInstanceOf(MealsChangedError);
    expect(await mealOf(mine)).toMatchObject({ ordered: true, batch: null });
    expect((await q('select status from sessions where id = $1', [s]))[0]).toEqual({
      status: 'scheduled',
    });
  });

  it('6 待繳費、試聽的列（試聽另外標）；停權中、已退班、補課沒排他的不列', async () => {
    const s = await session(fx.english, D7);
    await meal(await kid('在籍', fx.english));
    const pending = await student('待繳費');
    await enroll(pending, fx.english, { status: 'pending_payment' });
    await meal(pending);
    const trial = await student('試聽');
    const request = await one(
      `insert into trial_requests (org_id, student_id, course_id, class_id, status, requested_by)
       values ($1, $2, $3, $4, 'scheduled', $5)`,
      [ctx.orgId, trial, fx.course, fx.english, ctx.userId],
    );
    await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
      request,
      s,
    ]);
    await meal(trial);
    const paused = await student('停權');
    const e = await enroll(paused, fx.english);
    await q("update enrollments set status = 'suspended' where id = $1", [e]);
    await meal(paused);
    const left = await student('退班');
    await enroll(left, fx.english, { status: 'withdrawal', to: day(3) });
    await meal(left);

    const { plan } = await change({ cancel: [s] });
    expect(new Map(plan.cancellable.map((m) => [m.studentName, m.trialOnly]))).toEqual(
      new Map([
        ['在籍', false],
        ['待繳費', false],
        ['試聽', true],
      ]),
    );

    const [listed, other] = [await kid('有排', fx.math), await kid('沒排', fx.math)];
    await meal(listed);
    await meal(other);
    const makeup = await session(fx.math, D7, '10:00', [listed]);
    expect(names((await change({ cancel: [makeup] })).plan.cancellable)).toEqual(['有排']);
  });

  it('7 一次停掉同一位的兩班：餐只列一次、只算在一班', async () => {
    const both = [await session(fx.english, D7), await session(fx.math, D7, '15:00')];
    const id = await meal(await kid('小華', fx.english, fx.math));
    const { plan, batchId } = await change({ cancel: both }, cancelAll);
    expect(plan.cancellable.map((m) => m.mealId)).toEqual([id]);
    expect(await mealOf(id)).toMatchObject({ ordered: false, batch: batchId });
  });

  it('8 分兩次停、只恢復先停的那班：一樣問訂回', async () => {
    const [english, math] = [await session(fx.english, D7), await session(fx.math, D7, '15:00')];
    const id = await meal(await kid('小華', fx.english, fx.math));
    expect((await change({ cancel: [math] }, cancelAll)).plan.cancellable).toEqual([]);
    expect((await change({ cancel: [english] }, cancelAll)).plan.cancellable).toHaveLength(1);
    const { plan } = await change({ restore: [math] }, restoreAll);
    expect(plan.restorable.map((m) => m.mealId)).toEqual([id]);
    expect(await mealOf(id)).toEqual({ ordered: true, batch: null, campus: fx.a, price: 80 });
  });

  it('9、10 調到別天問原本那天；日期沒變不問；調回來問訂回', async () => {
    const s = await session(fx.english, D7);
    const id = await meal(await kid('小明', fx.english));
    expect((await change({ move: { [s]: D7 } })).plan).toEqual({
      cancellable: [],
      billed: [],
      restorable: [],
    });
    const { plan } = await change({ move: { [s]: day(14) } }, cancelAll);
    expect(plan.cancellable.map((m) => m.date)).toEqual([D7]);
    expect((await mealOf(id)).ordered).toBe(false);
    const back = await change({ move: { [s]: D7 } }, restoreAll);
    expect(back.plan.restorable.map((m) => m.mealId)).toEqual([id]);
    expect(await mealOf(id)).toMatchObject({ ordered: true, batch: null });
  });

  it('9 恢復上課時沒選餐，之後同一天只改時間：不趁機問訂回', async () => {
    const s = await session(fx.english, D7);
    const id = await meal(await kid('小明', fx.english));
    const { batchId } = await change({ cancel: [s] }, cancelAll);
    await q("update sessions set status = 'scheduled' where id = $1", [s]);
    expect(await mealOf(id)).toMatchObject({ ordered: false, batch: batchId });
    expect((await change({ move: { [s]: D7 } })).plan.restorable).toEqual([]);
  });

  it('9c 整批往後一天、別班的課補進來的那天不列', async () => {
    const [english, math] = [await session(fx.english, day(6)), await session(fx.math, D7)];
    const hua = await kid('小華', fx.english, fx.math);
    await meal(hua, day(6));
    await meal(hua, D7);
    const { plan } = await change({ move: { [math]: day(8), [english]: D7 } });
    expect(plan.cancellable.map((m) => m.date)).toEqual([day(6)]);
  });

  it('11、20 訂回與不要：都不再留批號，不要的之後恢復別的課也不問；行政自己取消的不問', async () => {
    const both = [await session(fx.english, D7), await session(fx.math, D7, '15:00')];
    const ming = await meal(await kid('小明', fx.english, fx.math));
    const hua = await meal(await kid('小華', fx.english, fx.math));
    const own = await meal(await kid('自己取消', fx.english, fx.math));
    await q('update meal_records set ordered = false where id = $1', [own]);
    await change({ cancel: both }, cancelAll);

    const { plan } = await change({ restore: [both[1]!] }, () => ({
      ...NONE,
      restore: [ming],
      drop: [hua],
    }));
    expect(names(plan.restorable)).toEqual(['小華', '小明'].sort());
    expect(await mealOf(ming)).toMatchObject({ ordered: true, batch: null, price: 80 });
    expect(await mealOf(hua)).toMatchObject({ ordered: false, batch: null });
    expect((await change({ restore: [both[0]!] })).plan.restorable).toEqual([]);
  });

  it('12 只恢復有名單的補課：只問名單上的人', async () => {
    const [ming, mei] = [await kid('小明', fx.english), await kid('小美', fx.english)];
    await meal(ming);
    await meal(mei);
    const [usual, makeup] = [
      await session(fx.english, D7),
      await session(fx.english, D7, '15:00', [ming]),
    ];
    expect((await change({ cancel: [usual, makeup] }, cancelAll)).plan.cancellable).toHaveLength(2);
    expect(names((await change({ restore: [makeup] })).plan.restorable)).toEqual(['小明']);
  });

  it('13 恢復上課：只有餐訂的那校的課恢復才問，訂回還是那校（#3764）', async () => {
    const s = {
      english: await session(fx.english, D7),
      science: await session(fx.science, D7, '15:00'),
    };
    const id = await meal(await kid('小美', fx.english, fx.science));
    const { batchId } = await change({ cancel: [s.english, s.science] }, cancelAll);
    expect((await change({ restore: [s.science] }, restoreAll)).plan.restorable).toEqual([]);
    expect(await mealOf(id)).toMatchObject({ ordered: false, batch: batchId, campus: fx.a });
    const { plan } = await change({ restore: [s.english] }, restoreAll);
    expect(plan.restorable).toMatchObject([{ mealId: id, campusName: 'A 校' }]);
    expect(await mealOf(id)).toMatchObject({ ordered: true, batch: null, campus: fx.a });
  });

  it('兩校的課一起停：兩校的餐各列一次，掛在餐那校的班上（#3764）', async () => {
    const both = [await session(fx.english, D7), await session(fx.science, D7, '15:00')];
    const [ming, mei] = [
      await kid('小明', fx.english, fx.science),
      await kid('小美', fx.english, fx.science),
    ];
    await meal(ming, D7, fx.a);
    await meal(mei, D7, fx.b);
    const { plan, batchId } = await change({ cancel: both }, cancelAll);
    const where = (list: SessionMealPlan['cancellable'] | SessionMealPlan['restorable']) =>
      list.map((m) => [m.studentName, m.campusName, m.classId]).sort();
    const expected = [
      ['小明', 'A 校', fx.english],
      ['小美', 'B 校', fx.science],
    ].sort();
    expect(where(plan.cancellable)).toEqual(expected);
    // 家長通知照稽核這份找班
    expect(mealAuditDetails(batchId, plan, cancelAll(plan))['cancelled']).toEqual(
      plan.cancellable.map((m) => ({ studentId: m.studentId, date: D7, classId: m.classId })),
    );
    expect(where((await change({ restore: both })).plan.restorable)).toEqual(expected);
  });

  it('14 列出來之後有變：少選一份、或剛開進帳單，都整筆退回', async () => {
    const s = await session(fx.english, D7);
    const id = await meal(await kid('小明', fx.english));
    await expect(change({ cancel: [s] }, () => NONE)).rejects.toBeInstanceOf(MealsChangedError);
    await expect(
      change({ cancel: [s] }, async (plan, db) => {
        await db.query('update meal_records set ordered = false where id = $1', [id]);
        return cancelAll(plan);
      }),
    ).rejects.toBeInstanceOf(MealsChangedError);
    expect(await mealOf(id)).toMatchObject({ ordered: true, batch: null });
  });

  it('21 那天請假的列出並標請假；別天請假的不標', async () => {
    const s = await session(fx.english, D7);
    const [ming, mei] = [await kid('小明', fx.english), await kid('小美', fx.english)];
    await meal(ming);
    await meal(mei);
    await change({ cancel: [s] }, cancelAll);
    for (const [who, date] of [
      [ming, D7],
      [mei, day(8)],
    ]) {
      await one(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
         values ($1, $2, $3, $3, $4, 'admin')`,
        [ctx.orgId, who, date, ctx.userId],
      );
    }
    const { plan } = await change({ restore: [s] });
    expect(new Map(plan.restorable.map((m) => [m.studentName, m.onLeave]))).toEqual(
      new Map([
        ['小明', true],
        ['小美', false],
      ]),
    );
  });

  describe('走路由', () => {
    type Entry = '單堂停課' | '批次停課' | '單堂調課' | '批次調課' | '恢復上課';
    // 批次三支不帶 dryRun 就只預覽
    const PATHS: Record<Entry, (id: string) => [method: string, path: string, body: object]> = {
      單堂停課: (id) => ['POST', `/${id}/cancel`, {}],
      批次停課: (id) => ['PATCH', '/batch-cancel', { sessionIds: [id], dryRun: false }],
      單堂調課: (id) => [
        'POST',
        `/${id}/reschedule`,
        { newSessionDate: day(14), newStartTime: '18:00', newEndTime: '20:00' },
      ],
      批次調課: (id) => [
        'PATCH',
        '/batch-reschedule',
        { sessionIds: [id], dayOffset: 7, dryRun: false },
      ],
      恢復上課: (id) => ['PATCH', '/batch-uncancel', { sessionIds: [id], dryRun: false }],
    };
    const send = async (entry: Entry, id: string, extra: object = {}) => {
      const [method, path, body] = PATHS[entry](id);
      const res = await app.request(
        `/api/sessions${path}`,
        {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...body, ...extra }),
        },
        {
          ENVIRONMENT: 'contract',
          WEB_URL: 'http://localhost:4200',
          ALLOWED_ORIGINS: '',
          SUPABASE_URL: URL,
          SUPABASE_SECRET_KEY: KEY,
        },
      );
      return {
        status: res.status,
        body: (await res.json()) as { code?: string; meals?: SessionMealPlan },
      };
    };
    const sessionOf = async (id: string) =>
      (
        await q<{ status: string; date: string }>(
          'select status, session_date::text as date from sessions where id = $1',
          [id],
        )
      )[0]!;
    const changesOf = (id: string) =>
      q<{ change_type: string; batch_id: string | null }>(
        'select change_type, batch_id from schedule_changes where session_id = $1 order by created_at',
        [id],
      );
    /** 課堂、餐、出勤、流水整份，前後比對用 */
    const snapshot = async () => {
      const [row] = await q<{ all: string }>(
        `select jsonb_build_object(
           'sessions', (select jsonb_agg(to_jsonb(s) order by s.id) from sessions s where s.org_id = $1),
           'meals', (select jsonb_agg(to_jsonb(m) order by m.id) from meal_records m where m.org_id = $1),
           'events', (select jsonb_agg(to_jsonb(e) order by e.id) from events e where e.org_id = $1),
           'attendance', (select jsonb_agg(to_jsonb(a) order by a.id) from attendance_records a where a.org_id = $1),
           'changes', (select jsonb_agg(to_jsonb(c) order by c.id) from schedule_changes c where c.org_id = $1),
           'notices', (select count(*) from notifications n where n.org_id = $1)
         )::text as all`,
        [ctx.orgId],
      );
      return row!.all;
    };
    /** 英文一堂、小明訂了餐；要恢復的先停掉 */
    const arrange = async (entry: Entry) => {
      const s = await session(fx.english, D7);
      const id = await meal(await kid('小明', fx.english));
      if (entry === '恢復上課') await change({ cancel: [s] }, cancelAll);
      return { s, id };
    };
    /** 那堂點過名：班上每位都出席 */
    const takeAttendance = async (sessionId: string) => {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id, attendance_taken_at)
         values ($1, 'session', '英文', $2, '18:00', '20:00', $3, now())`,
        [ctx.orgId, D7, fx.a],
      );
      await q('update sessions set event_id = $2 where id = $1', [sessionId, event]);
      const { length } = await q(
        `insert into attendance_records (org_id, event_id, student_id, status, recorded_by, recorded_by_role)
         select e.org_id, $2, e.student_id, 'present', $3, 'admin'
           from enrollments e join sessions s on s.class_id = e.class_id where s.id = $1
         returning id`,
        [sessionId, event, ctx.userId],
      );
      expect(length).toBe(1);
    };
    const ENTRIES = Object.keys(PATHS) as Entry[];
    const LOSING = ENTRIES.filter((e) => e !== '恢復上課');

    it.each(ENTRIES)('15、16 %s的預覽：列出那份餐、不帶金額，什麼都沒寫', async (entry) => {
      const { s, id } = await arrange(entry);
      // 改日期會清掉點名（#3238 的觸發器），預覽退回後要還在
      if (entry.endsWith('調課')) await takeAttendance(s);
      const before = await snapshot();
      const { status, body } = await send(entry, s, { dryRun: true });
      expect(status).toBe(200);
      const listed = entry === '恢復上課' ? body.meals!.restorable : body.meals!.cancellable;
      expect(listed.map((m) => [m.mealId, m.date])).toEqual([[id, D7]]);
      expect(JSON.stringify(body)).not.toMatch(/price|amount|單價|金額/i);
      expect(await snapshot()).toBe(before);
    });

    it.each(LOSING)('1、9 %s選取消：餐的批號就是那列流水的批號', async (entry) => {
      const { s, id } = await arrange(entry);
      const { status } = await send(entry, s, { meals: { cancel: [id] } });
      expect(status).toBe(200);
      const [row, ...more] = await changesOf(s);
      expect(more).toEqual([]);
      expect(row!.batch_id).toEqual(expect.any(String));
      expect(await mealOf(id)).toMatchObject({ ordered: false, batch: row!.batch_id });
      expect(await sessionOf(s)).toEqual(
        entry.endsWith('停課')
          ? { status: 'cancelled', date: D7 }
          : { status: 'scheduled', date: day(14) },
      );
    });

    it('10 單堂調走再調回：問訂回，選了就訂回', async () => {
      const { s, id } = await arrange('單堂調課');
      await send('單堂調課', s, { meals: { cancel: [id] } });
      const back = { newSessionDate: D7 };
      const { body } = await send('單堂調課', s, { ...back, dryRun: true });
      expect(body.meals!.restorable.map((m) => m.mealId)).toEqual([id]);
      expect((await send('單堂調課', s, { ...back, meals: { restore: [id] } })).status).toBe(200);
      expect(await mealOf(id)).toMatchObject({ ordered: true, batch: null, price: 80 });
    });

    it('11 恢復上課：照選的訂回', async () => {
      const { s, id } = await arrange('恢復上課');
      expect((await send('恢復上課', s, { meals: { restore: [id] } })).status).toBe(200);
      expect(await sessionOf(s)).toMatchObject({ status: 'scheduled' });
      expect(await mealOf(id)).toMatchObject({ ordered: true, batch: null, price: 80 });
    });

    it.each(ENTRIES)('14 %s：看完預覽又有人訂或取消，回 409、什麼都沒寫', async (entry) => {
      const { s, id } = await arrange(entry);
      const late = await meal(await kid('小美', fx.english));
      if (entry === '恢復上課') {
        await q('update meal_records set ordered = false, cancelled_batch_id = $2 where id = $1', [
          late,
          randomUUID(),
        ]);
      }
      const before = await snapshot();
      const meals = entry === '恢復上課' ? { restore: [id] } : { cancel: [id] };
      const { status, body } = await send(entry, s, { meals });
      expect([status, body.code]).toEqual([409, 'MEALS_CHANGED']);
      expect(await snapshot()).toBe(before);
    });

    // 第 1 張先放行（畫面還沒接）；畫面接上後改成擋，不然會默默照收一份沒人吃的餐
    it.each(ENTRIES)('%s有餐要問卻沒帶選擇：回 409，課與餐都沒動', async (entry) => {
      const { s } = await arrange(entry);
      const before = await snapshot();
      const { status, body } = await send(entry, s);
      expect([status, body.code]).toEqual([409, 'MEALS_CHANGED']);
      expect(await snapshot()).toBe(before);
    });

    it('16 只管 B 校的不能停 A 校的課，預覽也不行', async () => {
      const { s, id } = await arrange('單堂停課');
      ctx.campusScope = [fx.b];
      const before = await snapshot();
      expect((await send('單堂停課', s, { dryRun: true })).status).toBe(403);
      expect((await send('單堂停課', s, { meals: { cancel: [id] } })).status).toBe(403);
      expect(await snapshot()).toBe(before);
    });

    // 便當記在哪一校，就只由那一校決定（擁有者 2027-01-01，#3764）：那天哪裡都沒課也一樣
    describe('停 A 校的課，餐訂在 B 校', () => {
      it.each(['全部分校', '只管 A 校'])('%s的人停課：不列、不動，硬塞就 409', async (who) => {
        const s = await session(fx.english, D7);
        const id = await meal(await kid('小文', fx.english), D7, fx.b);
        if (who === '只管 A 校') ctx.campusScope = [fx.a];
        const { body } = await send('單堂停課', s, { dryRun: true });
        expect(body.meals).toEqual({ cancellable: [], billed: [], restorable: [] });
        const before = await snapshot();
        const forced = await send('單堂停課', s, { meals: { cancel: [id] } });
        expect([forced.status, forced.body.code]).toEqual([409, 'MEALS_CHANGED']);
        expect(await snapshot()).toBe(before);
        expect((await send('單堂停課', s, { meals: {} })).status).toBe(200);
        expect(await sessionOf(s)).toMatchObject({ status: 'cancelled' });
        expect(await mealOf(id)).toMatchObject({ ordered: true, batch: null, campus: fx.b });
      });

      it('已經開進 B 校帳單：也不列，餐與帳單都不動', async () => {
        const s = await session(fx.english, D7);
        const student = await kid('小文', fx.english);
        const id = await meal(student, D7, fx.b);
        await bill(student, id, fx.b);
        const { body } = await send('單堂停課', s, { dryRun: true });
        expect(body.meals).toEqual({ cancellable: [], billed: [], restorable: [] });
        expect((await send('單堂停課', s, { meals: {} })).status).toBe(200);
        expect(await mealOf(id)).toMatchObject({ ordered: true, batch: null, campus: fx.b });
        expect(
          await q(
            `select i.campus_id as campus, ii.amount::int as amount
               from invoice_items ii join invoices i on i.id = ii.invoice_id where i.org_id = $1`,
            [ctx.orgId],
          ),
        ).toEqual([{ campus: fx.b, amount: 80 }]);
      });
    });

    const ACTIONS: Record<Entry, string> = {
      單堂停課: 'cancel_session',
      批次停課: 'batch_cancel_session',
      單堂調課: 'reschedule_session',
      批次調課: 'batch_reschedule_sessions',
      恢復上課: 'batch_uncancel_session',
    };
    it.each(ENTRIES)('%s的稽核：記批號、哪幾位、哪一天、怎麼決定的', async (entry) => {
      const s = await session(fx.english, D7);
      const [ming, mei] = [await kid('小明', fx.english), await kid('小美', fx.english)];
      const [a, b] = [await meal(ming), await meal(mei)];
      const back = entry === '恢復上課';
      if (back) await change({ cancel: [s] }, cancelAll);
      const choice = back ? { restore: [a], drop: [b] } : { cancel: [a], keep: [b] };
      expect((await send(entry, s, { meals: choice })).status).toBe(200);
      const batchId = (await changesOf(s))[0]!.batch_id;
      expect(batchId).toEqual(expect.any(String));
      const who = (studentId: string) => [{ studentId, date: D7, classId: fx.english }];
      await vi.waitFor(async () => {
        const rows = await q<{ action: string; meals: object }>(
          `select action, details->'meals' as meals from audit_logs
            where org_id = $1 and details->'meals'->>'batchId' = $2`,
          [ctx.orgId, batchId],
        );
        expect(rows).toEqual([
          {
            action: ACTIONS[entry],
            meals: {
              batchId,
              cancelled: back ? [] : who(ming),
              kept: back ? [] : who(mei),
              restored: back ? who(ming) : [],
              notRestored: back ? who(mei) : [],
            },
          },
        ]);
      });
    });
  });
});
