// scope-contract: POST /api/classes/batch-end-preview
// scope-contract: POST /api/classes/batch-end
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { createChildDb } from '../lib/child-db';
import { classEndedKey } from '../lib/class-settle-notice';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN, SEED_PARENT_USER } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **一次停用好幾班（#3454）**，對真的本機 PostgREST＋Postgres 跑：
 * 預覽＝執行（跨班的餐也對）、預覽後 DB 與通知表都沒變、一班失敗整批不動、範圍、鎖不到回 409。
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
  seesMoney: true,
  failPacks: false,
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
      set(
        'permissions',
        PERMISSIONS.filter((p) => ctx.seesMoney || p !== 'manage_finance'),
      );
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', ctx.campusScope);
      set('auth', {
        pool: {
          // failPacks：模擬算剩堂那支查詢失敗（交易走 connect，不受影響）
          query: (sql: string, values?: unknown[]) =>
            ctx.failPacks && sql.includes('session_packs')
              ? Promise.reject(new Error('contract 3454 packs down'))
              : pool!.query(sql, values),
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

run('批次停用班級（#3454）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', other: '', course: '', parentUser: '', broken: '', far: '' };

  // 建的帳號（只管一間分校的財務）：收尾刪掉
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
  const financeOf = async (campus: string) => {
    const { user } = (await auth.api.createUser({
      body: {
        email: `c3454-finance-${crypto.randomUUID()}@example.com`,
        name: '分校財務',
        data: { orgId: ctx.orgId },
      },
    })) as { user: { id: string } };
    users.push(user.id);
    await q(
      `insert into user_roles (user_id, role, permissions) values ($1, 'admin', '["manage_finance"]')`,
      [user.id],
    );
    const staff = await one(
      "insert into staff (org_id, user_id, display_name, status) values ($1, $2, '分校財務', 'active')",
      [ctx.orgId, user.id],
    );
    await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [staff, campus]);
    return user.id;
  };
  /** 本校、分校各一班。班照 id 排，指定 id 讓兩種先後都測到 */
  const homeAndFar = async (homeFirst: boolean, tag: string) => {
    const ids = [crypto.randomUUID(), crypto.randomUUID()].sort();
    const [home, far] = homeFirst ? ids : [...ids].reverse();
    for (const [id, campus, name] of [
      [home, fx.campus, `本校班${tag}`],
      [far, fx.other, `分校班${tag}`],
    ]) {
      await q(
        `insert into classes (id, org_id, campus_id, course_id, name, end_date)
         values ($1, $2, $3, $4, $5, $6)`,
        [id, ctx.orgId, campus, fx.course, name, plus(90)],
      );
    }
    return { home: home!, far: far! };
  };
  const klass = (name: string, campus = fx.campus) =>
    one(
      'insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, $4, $5)',
      [ctx.orgId, campus, fx.course, name, plus(90)],
    );
  const student = (name: string) =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [ctx.orgId, name]);
  const addSession = (cls: string, date: string) =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned')`,
      [ctx.orgId, cls, date],
    );
  const enroll = (cls: string, kid: string) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 3000, $4)`,
      [ctx.orgId, cls, kid, plus(-60)],
    );
  const post = async (
    path: 'batch-end' | 'batch-end-preview',
    ids: string[],
    extra: Record<string, unknown> = {},
  ) => {
    const res = await app.request(
      `/api/classes/${path}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids, ...extra }),
      },
      env,
    );
    // 操作紀錄在回應之後才寫：等它落地，否則會掉進下一則測試的前後比對
    if (path === 'batch-end' && res.status === 200) {
      await vi.waitFor(async () => {
        const rows = await q(
          "select distinct resource_id from audit_logs where org_id = $1 and action = 'end_class' and resource_id = any($2)",
          [ctx.orgId, ids],
        );
        expect(rows).toHaveLength(new Set(ids).size);
      });
    }
    return res;
  };
  const parentOf = async (kid: string) => {
    const parent =
      (await q<{ id: string }>('select id from parents where org_id = $1', [ctx.orgId]))[0]?.id ??
      (await one(
        "insert into parents (org_id, user_id, name, status) values ($1, $2, '家長', 'active')",
        [ctx.orgId, fx.parentUser],
      ));
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      parent,
      kid,
    ]);
  };
  const notesLike = (prefix: string) =>
    q<{ role: string; title: string; body: string }>(
      `select role::text, payload->>'title' as title, payload->>'body' as body from notifications
        where org_id = $1 and role = 'parent' and payload->>'title' like $2 || '%'`,
      [ctx.orgId, prefix],
    );
  /** 這個機構所有會被動到的表，整列比（含 updated_at）；稽核與通知也在內 */
  const TABLES = [
    'classes',
    'sessions',
    'enrollments',
    'meal_records',
    'schedule_changes',
    'notifications',
    'audit_logs',
    'class_end_runs',
    'enrollment_end_snapshots',
    'enrollment_withdrawal_plans',
  ];
  const snapshot = async () => {
    const out: Record<string, unknown> = {};
    for (const t of TABLES) {
      out[t] = await q(`select to_jsonb(x) as row from ${t} x where org_id = $1 order by id`, [
        ctx.orgId,
      ]);
    }
    return out;
  };

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    fx.parentUser = (
      await q<{ user_id: string }>(
        `select user_id from user_roles where role = 'parent' and ${SEED_PARENT_USER} limit 1`,
      )
    )[0]!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3454 契約：批次停用')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.broken = await klass('會失敗的班');
    fx.far = await klass('分校的班', fx.other);
    // 財務收件人（不寫 user_roles／ba_user，c2；同 class-end-3365）
    const staff = await one(
      "insert into staff (org_id, user_id, display_name, status) values ($1, $2, '王主任', 'active')",
      [ctx.orgId, ctx.userId],
    );
    await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [staff, fx.campus]);
    await q(`create or replace function contract_3454_fail() returns trigger language plpgsql as $$
      begin raise exception 'contract 3454 boom'; end $$`);
    await q(`create trigger contract_3454_cls before update on classes for each row
      when (old.id = '${fx.broken}') execute function contract_3454_fail()`);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    await q('drop trigger if exists contract_3454_cls on classes');
    await q('drop function if exists contract_3454_fail()');
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from parent_student_relations where parent_id in (select id from parents where org_id = $1)',
      'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
      'delete from trial_sessions where trial_request_id in (select id from trial_requests where org_id = $1)',
      'delete from schedules where class_id in (select id from classes where org_id = $1)',
      ...[
        'notifications',
        'trial_requests',
        'meal_records',
        'payment_records',
        'invoices',
        'schedule_changes',
        'sessions',
        'enrollment_end_snapshots',
        'class_end_runs',
        'enrollments',
        'parents',
        'staff',
        'students',
        'classes',
        'courses',
        'subjects',
        'campuses',
        'audit_logs',
      ].map((t) => `delete from ${t} where org_id = $1`),
    ]) {
      await q(sql, [ctx.orgId]);
    }
    const authCtx = await auth.$context;
    for (const userId of users) {
      await q('delete from user_roles where user_id = $1', [userId]);
      await authCtx.internalAdapter.deleteUser(userId);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  it('兩班一起停：跨班的餐也取消；預覽什麼都不寫、不通知；執行的數字＝預覽', async () => {
    const a = await klass('A 班');
    const b = await klass('B 班');
    const both = await student('甲');
    const onlyA = await student('乙');
    const enrA = await enroll(a, both);
    await enroll(b, both);
    const enrOnlyA = await enroll(a, onlyA);
    for (const cls of [a, b]) await addSession(cls, plus(12));
    await addSession(a, plus(13));
    // 甲那天兩班都有課：單看哪一班都不取消，兩班都停才取消
    const shared = await one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80)`,
      [ctx.orgId, both, plus(12)],
    );
    const parent = await one(
      "insert into parents (org_id, user_id, name, status) values ($1, $2, '甲的家長', 'active')",
      [ctx.orgId, fx.parentUser],
    );
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      parent,
      both,
    ]);
    // 甲、乙都繳了之後那個月的 A 班學費；B 班沒有人繳
    for (const [kid, enr] of [
      [both, enrA],
      [onlyA, enrOnlyA],
    ]) {
      const inv = await one(
        `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
        [ctx.orgId, kid],
      );
      await one(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month)
         values ($1, $2, 'tuition', 3000, $3)`,
        [inv, enr, firstOfMonth(plus(40))],
      );
      await q(
        `insert into payment_records (org_id, invoice_id, amount, method) values ($1, $2, 3000, 'cash')`,
        [ctx.orgId, inv],
      );
    }
    for (const cls of [a, b]) {
      const alone = await app.request(`/api/classes/${cls}/end-preview?deactivate=true`, {}, env);
      expect(((await alone.json()) as { data: { meals: unknown[] } }).data.meals).toEqual([]);
    }

    const before = await snapshot();
    const preview = await post('batch-end-preview', [a, b]);
    expect(preview.status).toBe(200);
    const { data } = (await preview.json()) as {
      data: { classes: Array<Record<string, unknown>>; meals: unknown[] };
    };
    // 通知與稽核若有在背景寫，給它時間寫出來再比
    await new Promise((r) => setTimeout(r, 300));
    expect(await snapshot()).toEqual(before);

    const label = `${Number(plus(40).slice(5, 7))} 月學費`;
    expect(data.meals).toEqual([{ studentId: both, name: '甲', count: 1 }]);
    const byName = Object.fromEntries(data.classes.map((x) => [x['className'], x]));
    expect(byName['A 班']).toMatchObject({ classId: a, sessionCount: 2, endingCount: 2 });
    expect(
      (byName['A 班']!['paidAfter'] as Array<{ name: string; label: string; paid: number }>)
        .map((p) => `${p.name} ${p.label} ${p.paid}`)
        .sort(),
    ).toEqual([`乙 ${label} 3000`, `甲 ${label} 3000`].sort());
    expect(byName['B 班']).toMatchObject({ sessionCount: 1, endingCount: 1, paidAfter: [] });

    const res = await post('batch-end', [b, a]);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown }).data).toEqual(data);

    expect(await q('select ordered from meal_records where id = $1', [shared])).toEqual([
      { ordered: false },
    ]);
    expect(
      await q(
        "select distinct is_active, to_char(end_date, 'YYYY-MM-DD') as end_date from classes where id = any($1)",
        [[a, b]],
      ),
    ).toEqual([{ is_active: false, end_date: plus(0) }]);
    expect(
      await q('select distinct status::text from enrollments where class_id = any($1)', [[a, b]]),
    ).toEqual([{ status: 'withdrawal' }]);
    // 三堂同一批、都寫回通知人數（那一欄是空的＝家長那段沒跑完）
    expect(
      await q(
        `select count(*)::int n, count(distinct batch_id)::int batches, count(notified_count)::int noted
           from schedule_changes where org_id = $1`,
        [ctx.orgId],
      ),
    ).toEqual([{ n: 3, batches: 1, noted: 3 }]);
    const notes = await q<{ kind: string; title: string }>(
      `select kind::text, payload->>'title' as title from notifications
        where org_id = $1 and (role = 'parent' or kind = 'class_ended')`,
      [ctx.orgId],
    );
    // 家長一班一則；財務只有 A 班那則
    expect(
      notes
        .filter((n) => n.kind === 'schedule_change')
        .map((n) => n.title.slice(0, 3))
        .sort(),
    ).toEqual(['A 班', 'B 班']);
    expect(notes.filter((n) => n.kind === 'class_ended').map((n) => n.title)).toEqual([
      expect.stringMatching(/^A 班 .*還有 2 位的錢要處理$/),
    ]);
    await vi.waitFor(async () =>
      expect(
        await q(
          "select resource_id from audit_logs where org_id = $1 and action = 'end_class' order by resource_id",
          [ctx.orgId],
        ),
      ).toEqual([a, b].sort().map((id) => ({ resource_id: id }))),
    );
  });

  it('早就結束的班：結束日不往後改、已經吃過的餐不動；沒有財務權限只看到人數', async () => {
    const live = await klass('還在上的班');
    const past = await klass('早就結束的班');
    await q('update classes set end_date = $2 where id = $1', [past, plus(-20)]);
    const kid = await student('丙');
    const gone = await student('丁');
    const enr = await enroll(live, kid);
    await enroll(past, gone);
    const inv = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, kid],
    );
    await one(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month)
       values ($1, $2, 'tuition', 3000, $3)`,
      [inv, enr, firstOfMonth(plus(40))],
    );
    await q(
      `insert into payment_records (org_id, invoice_id, amount, method) values ($1, $2, 3000, 'cash')`,
      [ctx.orgId, inv],
    );
    const eaten = await one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80)`,
      [ctx.orgId, gone, plus(-5)],
    );
    ctx.seesMoney = false;
    let data: { classes: Array<Record<string, unknown>> };
    try {
      const preview = await (await post('batch-end-preview', [live, past])).json();
      const res = await post('batch-end', [live, past]);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual(preview);
      expect(text).not.toContain('月學費');
      data = (JSON.parse(text) as { data: typeof data }).data;
    } finally {
      ctx.seesMoney = true;
    }
    const byName = Object.fromEntries(data.classes.map((x) => [x['className'], x]));
    expect(byName['還在上的班']).toMatchObject({
      endDate: plus(0),
      paidAfter: [],
      paidAfterCount: 1,
    });
    expect(byName['早就結束的班']).toMatchObject({ endDate: plus(-20), paidAfterCount: 0 });
    expect(
      await q("select to_char(end_date, 'YYYY-MM-DD') as d, is_active from classes where id = $1", [
        past,
      ]),
    ).toEqual([{ d: plus(-20), is_active: false }]);
    expect(await q('select ordered from meal_records where id = $1', [eaten])).toEqual([
      { ordered: true },
    ]);
  });

  it('停用完算剩堂失敗：照樣 200、通知家長、寫稽核（班已經停用了，不能回 500）', async () => {
    const cls = await klass('剩堂讀不到的班');
    const kid = await student('戊');
    const enr = await enroll(cls, kid);
    await q("update enrollments set billing_mode = 'session_pack' where id = $1", [enr]);
    await addSession(cls, plus(3));
    await parentOf(kid);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    ctx.failPacks = true;
    try {
      expect((await post('batch-end', [cls])).status).toBe(200);
      // 真的走到失敗那條路，不是查詢沒被攔到
      expect(log.mock.calls.flat().join(' ')).toContain('contract 3454 packs down');
    } finally {
      ctx.failPacks = false;
      log.mockRestore();
    }
    expect(await q('select is_active from classes where id = $1', [cls])).toEqual([
      { is_active: false },
    ]);
    expect(
      await q(
        "select role::text from notifications where org_id = $1 and payload->>'title' like '剩堂讀不到的班%'",
        [ctx.orgId],
      ),
    ).toEqual([{ role: 'parent' }]);
    await vi.waitFor(async () =>
      expect(
        await q("select action from audit_logs where resource_id = $1 and action = 'end_class'", [
          cls,
        ]),
      ).toEqual([{ action: 'end_class' }]),
    );
  });

  it('停權的學生：批次停用時家長也收得到通知（整班結束都要知道，計畫席 12-26）', async () => {
    const [a, b] = [await klass('停權甲班'), await klass('停權乙班')];
    const kid = await student('己');
    const enr = await enroll(a, kid);
    await q("update enrollments set status = 'suspended', status_changed_at = $2 where id = $1", [
      enr,
      plus(-10),
    ]);
    for (const cls of [a, b]) await addSession(cls, plus(4));
    await parentOf(kid);
    expect((await post('batch-end', [a, b])).status).toBe(200);
    expect(await notesLike('停權')).toEqual([
      expect.objectContaining({ role: 'parent', title: expect.stringMatching(/^停權甲班/) }),
    ]);
  });

  it('取消的餐只寫在那一班的通知；沒有課被取消的兩班各發一則；今天的餐勾了才取消', async () => {
    const [a, b, c1, c2] = [
      await klass('餐甲班'),
      await klass('餐乙班'),
      await klass('餐丙班'),
      await klass('餐丁班'),
    ];
    const kid = await student('庚');
    const twin = await student('辛');
    for (const cls of [a, b]) {
      await enroll(cls, kid);
      await addSession(cls, plus(6));
    }
    // 丙、丁沒有課，各有一位學生訂了之後的餐：同一位家長要收到兩則
    const solo = await student('壬');
    await enroll(c1, twin);
    await enroll(c2, solo);
    for (const st of [kid, twin, solo]) await parentOf(st);
    const meal = (st: string, n: number) =>
      one(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80)`,
        [ctx.orgId, st, plus(n)],
      );
    for (const st of [kid, twin, solo]) await meal(st, 6);
    const today = await meal(kid, 0);
    const keep = await meal(twin, 0);

    const preview = (await (await post('batch-end-preview', [a, b, c1, c2])).json()) as {
      data: { todayMeals: Array<{ mealId: string }> };
    };
    // 庚同時在兩班，今天那份只列一次
    expect(preview.data.todayMeals.map((m) => m.mealId).sort()).toEqual([today, keep].sort());
    const res = await post('batch-end', [a, b, c1, c2], { cancelMealIds: [today] });
    expect(res.status).toBe(200);
    expect(
      await q('select id, ordered from meal_records where id = any($1) order by ordered', [
        [today, keep],
      ]),
    ).toEqual([
      { id: today, ordered: false },
      { id: keep, ordered: true },
    ]);

    const notes = await notesLike('餐');
    expect(notes.map((n) => n.title.slice(0, 3)).sort()).toEqual(
      ['餐甲班', '餐乙班', '餐丙班', '餐丁班'].sort(),
    );
    const ofKid = notes.filter((n) => /^餐[甲乙]班/.test(n.title));
    // 今天那份收第一班就取消、之後那份兩班都停才取消：不管分在哪幾則，每份餐只寫一次
    const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
    expect(
      ofKid.flatMap((n) => /便當（(.*?)）/.exec(n.body)?.[1]?.split('、') ?? []).sort(),
    ).toEqual([md(plus(0)), md(plus(6))].sort());
    for (const n of notes.filter((x) => /^餐[丙丁]班/.test(x.title))) {
      expect(n.body).toContain('1 份便當');
    }
  });

  it.each([false, true])(
    '兩校的班一起停（#3468，先輪到本校＝%s）：哪裡都沒課的自動取消、不問；第三間還有課的才問，沒勾就留著；已繳的只列一次',
    async (homeFirst) => {
      const tag = homeFirst ? '先' : '後';
      const third = await one('insert into campuses (org_id, name) values ($1, $2)', [
        ctx.orgId,
        `第三校${tag}`,
      ]);
      const { home, far } = await homeAndFar(homeFirst, tag);
      const stay = await klass(`第三校班${tag}`, third);
      const kid = await student(`癸${tag}`);
      for (const cls of [home!, far!, stay]) await enroll(cls, kid);
      for (const n of [6, 7, 8]) {
        await addSession(home!, plus(n));
        await addSession(far!, plus(n));
        if (n !== 6) await addSession(stay, plus(n));
      }
      await addSession(home!, plus(9));
      await addSession(far!, plus(9));
      const inv = await one(
        'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
        [ctx.orgId, fx.campus, kid],
      );
      const item = await one(
        "insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 80)",
        [inv],
      );
      await q(
        "insert into payment_records (org_id, invoice_id, amount, method) values ($1, $2, 80, 'cash')",
        [ctx.orgId, inv],
      );
      const meal = (n: number, campus: string, itemId: string | null = null) =>
        one(
          `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
           values ($1, $2, $3, $4, 80, $5)`,
          [ctx.orgId, campus, kid, plus(n), itemId],
        );
      const nowhere = await meal(6, fx.campus);
      const ask = await meal(7, fx.campus);
      const tick = await meal(8, fx.other);
      const paid = await meal(9, fx.campus, item);

      const res = await post('batch-end-preview', [home!, far!]);
      const { data } = (await res.json()) as {
        data: {
          meals: unknown;
          elsewhereMeals: Array<{ mealId: string }>;
          classes: Array<{ paidAfter: Array<{ label: string; paid: number }> }>;
        };
      };
      expect(data.meals).toEqual([{ studentId: kid, name: `癸${tag}`, count: 1 }]);
      const row = { name: `癸${tag}`, campusNames: [`第三校${tag}`] };
      expect(data.elsewhereMeals).toEqual([
        { ...row, mealId: ask, date: plus(7), campusName: '本校' },
        { ...row, mealId: tick, date: plus(8), campusName: '分校' },
      ]);
      expect(data.classes.flatMap((x) => x.paidAfter)).toMatchObject([
        { label: `${Number(plus(9).slice(5, 7))} 月餐費`, paid: 80 },
      ]);

      expect((await post('batch-end', [home!, far!], { cancelMealIds: [tick] })).status).toBe(200);
      const rows = await q<{ id: string; ordered: boolean }>(
        'select id, ordered from meal_records where student_id = $1',
        [kid],
      );
      expect(Object.fromEntries(rows.map((r) => [r.id, r.ordered]))).toEqual({
        [nowhere]: false,
        [ask]: true,
        [tick]: false,
        [paid]: true,
      });
    },
  );

  it.each([false, true])(
    '早就退掉本校那班、分校那班還在上，兩班一起停（#3764，先輪到本校＝%s）：本校選照留的餐不列、不動',
    async (homeFirst) => {
      const { home, far } = await homeAndFar(homeFirst, homeFirst ? '早退先' : '早退後');
      const kid = await student('早退');
      await q(
        "update enrollments set status = 'withdrawal', effective_to = $2, status_changed_at = $2 where id = $1",
        [await enroll(home, kid), plus(-10)],
      );
      await enroll(far, kid);
      // 本校那班這次也收掉別人：不能算成是他要離開本校
      await enroll(home, await student('同批別人'));
      for (const cls of [home, far]) await addSession(cls, plus(6));
      const ids: string[] = [];
      for (const [n, campus] of [
        [0, fx.campus],
        [6, fx.campus],
        [7, fx.other],
      ] as const) {
        ids.push(
          await one(
            `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
             values ($1, $2, $3, $4, 80)`,
            [ctx.orgId, campus, kid, plus(n)],
          ),
        );
      }
      const { data } = (await (await post('batch-end-preview', [home, far])).json()) as {
        data: Record<string, unknown>;
      };
      expect(data).toMatchObject({
        meals: [{ studentId: kid, count: 1 }],
        todayMeals: [],
        elsewhereMeals: [],
      });
      expect((await post('batch-end', [home, far])).status).toBe(200);
      const rows = await q<{ id: string; ordered: boolean }>(
        'select id, ordered from meal_records where id = any($1)',
        [ids],
      );
      expect(Object.fromEntries(rows.map((r) => [r.id, r.ordered]))).toEqual({
        [ids[0]!]: true,
        [ids[1]!]: true,
        [ids[2]!]: false,
      });
    },
  );

  it.each([false, true])(
    '來試聽的人的便當（#3765，先輪到本校＝%s）：同一份只列一次，看整批停完；勾了才取消',
    async (homeFirst) => {
      const tag = homeFirst ? '試先' : '試後';
      const { home, far } = await homeAndFar(homeFirst, tag);
      const near = await klass(`本校第二班${tag}`);
      const trial = async (kid: string, sessions: string[]) => {
        const id = await one(
          `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
           values ($1, $2, $3, 'scheduled', $4)`,
          [ctx.orgId, kid, fx.course, fx.parentUser],
        );
        for (const s of sessions) {
          await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
            id,
            s,
          ]);
        }
      };
      const meal = (kid: string, n: number, campus: string) =>
        one(
          `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
           values ($1, $2, $3, $4, 80)`,
          [ctx.orgId, campus, kid, plus(n)],
        );
      // 同校兩班、同一天都試聽；另一天在分校試聽
      const both = await student(`試聽${tag}`);
      await trial(both, [
        await addSession(home, plus(6)),
        await addSession(near, plus(6)),
        await addSession(far, plus(7)),
      ]);
      const [same, other] = [await meal(both, 6, fx.campus), await meal(both, 7, fx.other)];
      // 在一班就讀、在同校另一班試聽：照就讀的那份處理，不再列一次
      const enrolled = await student(`讀又試${tag}`);
      await enroll(near, enrolled);
      await trial(enrolled, [await addSession(home, plus(8))]);
      const auto = await meal(enrolled, 8, fx.campus);

      const ids = [home, far, near];
      const { data } = (await (await post('batch-end-preview', ids)).json()) as {
        data: { trialMeals: Array<{ mealId: string }>; meals: unknown };
      };
      expect(data.trialMeals.map((m) => m.mealId).sort()).toEqual([same, other].sort());
      expect(data.meals).toEqual([{ studentId: enrolled, name: `讀又試${tag}`, count: 1 }]);
      expect((await post('batch-end', ids, { cancelMealIds: [same] })).status).toBe(200);
      const rows = await q<{ id: string; ordered: boolean }>(
        'select id, ordered from meal_records where id = any($1)',
        [[same, other, auto]],
      );
      expect(Object.fromEntries(rows.map((r) => [r.id, r.ordered]))).toEqual({
        [same]: false,
        [other]: true,
        [auto]: false,
      });
    },
  );

  /** 已繳的餐：帳單與餐都在那校 */
  const paidMeal = async (kid: string, campus: string, date: string) => {
    const inv = await one(
      'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
      [ctx.orgId, campus, kid],
    );
    const item = await one(
      "insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 80)",
      [inv],
    );
    await q(
      "insert into payment_records (org_id, invoice_id, amount, method) values ($1, $2, 80, 'cash')",
      [ctx.orgId, inv],
    );
    return one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
       values ($1, $2, $3, $4, 80, $5)`,
      [ctx.orgId, campus, kid, date, item],
    );
  };

  it.each([false, true])(
    '兩校一起停、兩校都有人餐已繳（#3468，先輪到本校＝%s）：各通知帳單那校的財務，只寫自己分校的人',
    async (homeFirst) => {
      const tag = homeFirst ? '款先' : '款後';
      const { home, far } = await homeAndFar(homeFirst, tag);
      const [homeFinance, farFinance] = [await financeOf(fx.campus), await financeOf(fx.other)];
      // 兩位都同時上兩班：兩筆都列在最後輪到的那班底下
      const [ofHome, ofFar] = [await student(`丑${tag}`), await student(`辰${tag}`)];
      for (const cls of [home, far]) {
        await enroll(cls, ofHome);
        await enroll(cls, ofFar);
        await addSession(cls, plus(6));
      }
      await paidMeal(ofHome, fx.campus, plus(6));
      await paidMeal(ofFar, fx.other, plus(6));

      expect((await post('batch-end', [home, far])).status).toBe(200);
      const notes = await q<{
        user_id: string;
        key: string;
        title: string;
        body: string;
        url: string;
      }>(
        `select user_id, dedupe_key as key, payload->>'title' as title, payload->>'body' as body,
                payload->>'url' as url
           from notifications
          where org_id = $1 and kind = 'class_ended' and role = 'admin' and user_id = any($2)`,
        [ctx.orgId, [homeFinance, farFinance]],
      );
      const last = homeFirst ? far : home;
      const page = `/admin/payments/class-end?classId=${last}`;
      // 跟隔天那則同一把鍵：收班當下收到的人，隔天不再收（#3404）
      const [ended] = await q<{ id: string }>('select id from class_end_runs where class_id = $1', [
        last,
      ]);
      const key = classEndedKey(ended!.id);
      const title = expect.stringContaining('還有 1 位的錢要處理');
      // 班與帳單不同校，兩校的財務都在班結束名單看得到（#3404）
      expect(Object.fromEntries(notes.map(({ user_id, ...n }) => [user_id, n]))).toEqual({
        [homeFinance]: {
          key,
          title,
          body: expect.stringMatching(new RegExp(`^丑${tag}已繳`)),
          url: page,
        },
        [farFinance]: {
          key,
          title,
          body: expect.stringMatching(new RegExp(`^辰${tag}已繳`)),
          url: page,
        },
      });
      expect(notes).toHaveLength(2);
    },
  );

  it('還沒輪到的那班：停權中的等到那班才處理；早就離開的、只是試聽的不等（#3468）', async () => {
    const { home: first, far: last } = await homeAndFar(true, '等');
    const [paused, left, trying] = [
      await student('停等'),
      await student('離等'),
      await student('試等'),
    ];
    for (const kid of [paused, left, trying]) await enroll(first, kid);
    await q("update enrollments set status = 'suspended', status_changed_at = $2 where id = $1", [
      await enroll(last, paused),
      plus(-3),
    ]);
    await q("update enrollments set status = 'withdrawal', effective_to = $2 where id = $1", [
      await enroll(last, left),
      plus(-30),
    ]);
    await addSession(first, plus(6));
    const request = await one(
      `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
       values ($1, $2, $3, 'scheduled', $4)`,
      [ctx.orgId, trying, fx.course, fx.parentUser],
    );
    await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
      request,
      await addSession(last, plus(6)),
    ]);
    // 已繳的那份：兩班都收得到停權中的這位，只能列一次
    await paidMeal(paused, fx.campus, plus(6));
    for (const kid of [left, trying]) {
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
         values ($1, $2, $3, $4, 80)`,
        [ctx.orgId, fx.campus, kid, plus(6)],
      );
    }
    const { data } = (await (await post('batch-end-preview', [first, last])).json()) as {
      data: {
        meals: Array<{ name: string; count: number }>;
        elsewhereMeals: unknown[];
        classes: Array<{ paidAfter: Array<{ name: string }> }>;
      };
    };
    expect(data.classes.flatMap((x) => x.paidAfter.map((p) => p.name))).toEqual(['停等']);
    expect(data.meals.map((m) => [m.name, m.count]).sort()).toEqual(
      [
        ['離等', 1],
        ['試等', 1],
      ].sort(),
    );
    expect(data.elsewhereMeals).toEqual([]);
  });

  it.each([false, true])(
    '兩校一起停、今天訂的是本校的餐（#3468，先輪到本校＝%s）：分校上完了照問，本校上完了不問',
    async (homeFirst) => {
      const tag = homeFirst ? '今先' : '今後';
      const { home, far } = await homeAndFar(homeFirst, tag);
      const other = await homeAndFar(homeFirst, `${tag}二`);
      const done = async (cls: string) =>
        q(
          "update sessions set status = 'completed', start_time = '00:00', end_time = '00:01' where id = $1",
          [await addSession(cls, plus(0))],
        );
      const later = async (cls: string) =>
        q("update sessions set start_time = '23:58', end_time = '23:59' where id = $1", [
          await addSession(cls, plus(0)),
        ]);
      const today = (kid: string) =>
        one(
          `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
           values ($1, $2, $3, $4, 80)`,
          [ctx.orgId, fx.campus, kid, plus(0)],
        );
      const asked = await student(`寅${tag}`);
      for (const cls of [home, far]) await enroll(cls, asked);
      await done(far);
      await later(home);
      const ask = await today(asked);
      const ate = await student(`卯${tag}`);
      for (const cls of [other.home, other.far]) await enroll(cls, ate);
      await done(other.home);
      await later(other.far);
      await today(ate);

      const list = async (ids: string[]) =>
        (
          (await (await post('batch-end-preview', ids)).json()) as {
            data: { todayMeals: Array<{ mealId: string }> };
          }
        ).data.todayMeals.map((m) => m.mealId);
      expect(await list([home, far])).toEqual([ask]);
      expect(await list([other.home, other.far])).toEqual([]);
    },
  );

  /** 兩校一起停、本校今天的課上完了，今天訂的是本校的餐：那份餐，與預覽列出來問的 */
  const askedToday = async (homeFirst: boolean, name: string) => {
    const { home, far } = await homeAndFar(homeFirst, `${name}${homeFirst ? '先' : '後'}`);
    const kid = await student(name);
    const enr = await enroll(home, kid);
    if (name === '上完課才繳費') {
      await q("update enrollments set status = 'pending_payment' where id = $1", [enr]);
      await q("update enrollments set status = 'active' where id = $1", [enr]);
    } else {
      // 起點由觸發器記：三天前，或現在（課已經下課了）
      await q("update enrollments set status = 'suspended', status_changed_at = $2 where id = $1", [
        enr,
        name === '停權中' ? plus(-3) : plus(0),
      ]);
    }
    await enroll(far, kid);
    await q("update sessions set start_time = '00:00', end_time = '00:01' where id = $1", [
      await addSession(home, plus(0)),
    ]);
    const m = await one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
         values ($1, $2, $3, $4, 80)`,
      [ctx.orgId, fx.campus, kid, plus(0)],
    );
    const { data } = (await (await post('batch-end-preview', [home, far])).json()) as {
      data: { todayMeals: Array<{ mealId: string }> };
    };
    return { meal: m, asked: data.todayMeals.map((x) => x.mealId) };
  };

  it.each([
    { homeFirst: true, name: '停權中', listed: true },
    { homeFirst: false, name: '停權中', listed: true },
    { homeFirst: true, name: '上完課才停權', listed: false },
    { homeFirst: false, name: '上完課才停權', listed: false },
    { homeFirst: true, name: '上完課才繳費', listed: false },
    { homeFirst: false, name: '上完課才繳費', listed: false },
  ])(
    '兩校一起停、本校今天的課上完了，$name（#3468，先輪到本校＝$homeFirst）：今天的餐列出來＝$listed',
    async ({ homeFirst, name, listed }) => {
      const { meal, asked } = await askedToday(homeFirst, name);
      expect(asked).toEqual(listed ? [meal] : []);
    },
  );

  it('只停這校那班、另一班跟他無關（#3468）：別校還有課的餐要問，沒勾就留著', async () => {
    const [home, unrelated] = [await klass('問餐班'), await klass('無關的班')];
    const kid = await student('子');
    await enroll(home, kid);
    await enroll(fx.far, kid);
    await addSession(home, plus(6));
    await addSession(fx.far, plus(6));
    const m = await one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
       values ($1, $2, $3, $4, 80)`,
      [ctx.orgId, fx.campus, kid, plus(6)],
    );
    const res = await post('batch-end-preview', [home, unrelated]);
    expect(((await res.json()) as { data: Record<string, unknown> }).data).toMatchObject({
      meals: [],
      elsewhereMeals: [{ mealId: m, campusName: '本校', campusNames: ['分校'] }],
    });
    expect((await post('batch-end', [home, unrelated])).status).toBe(200);
    expect(await q('select ordered from meal_records where id = $1', [m])).toEqual([
      { ordered: true },
    ]);
  });

  it('課還沒排完就停：每班寫幾堂還沒排，全班家長收到「上到哪天為止」', async () => {
    const cls = await klass('沒排完的班');
    const other = await klass('沒排完的另一班');
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
       select $1, d, '18:00', '19:00', $2 from generate_series(1, 7) d`,
      [cls, plus(-60)],
    );
    const kid = await student('癸');
    await enroll(cls, kid);
    await parentOf(kid);
    const preview = await (await post('batch-end-preview', [cls, other])).json();
    const res = await (await post('batch-end', [cls, other])).json();
    expect(res).toEqual(preview);
    const row = (
      res as { data: { classes: Array<{ classId: string; unscheduledCount: number }> } }
    ).data.classes.find((x) => x.classId === cls)!;
    // 每天都有課、排到這個月底：明天到月底各一堂（月底當天跑就是 0，這時不驗）
    const daysLeft =
      new Date(Date.UTC(+plus(0).slice(0, 4), +plus(0).slice(5, 7), 0)).getUTCDate() -
      +plus(0).slice(8, 10);
    expect(row.unscheduledCount).toBe(daysLeft);
    if (daysLeft === 0) return;
    expect(await notesLike('沒排完')).toEqual([
      expect.objectContaining({ role: 'parent', body: expect.stringContaining('之後不再上課') }),
    ]);
  });

  it('一班失敗：500，整批不動、不通知', async () => {
    // 兩班各排在壞班前後都要退回：uuid 順序不定，放三班
    const rest = [await klass('好班一'), await klass('好班二'), await klass('好班三')];
    for (const cls of rest) await addSession(cls, plus(5));
    const before = await snapshot();
    const res = await post('batch-end', [...rest, fx.broken]);
    expect(res.status).toBe(500);
    // 視窗會直接顯示這句：不能帶資料庫的錯誤原文
    expect(await res.json()).toEqual({ error: '系統出錯，請稍後再試', code: 'DB_ERROR' });
    expect(await snapshot()).toEqual(before);
  });

  it('範圍：混一個別校的班 403、混一個不存在的 404，預覽與送出都擋、整批不動', async () => {
    const mine = await klass('本校的班');
    const before = await snapshot();
    for (const path of ['batch-end-preview', 'batch-end'] as const) {
      ctx.campusScope = [fx.campus];
      try {
        expect((await post(path, [mine, fx.far])).status).toBe(403);
      } finally {
        ctx.campusScope = null;
      }
      const missing = await post(path, [mine, '00000000-0000-4000-8000-000000003454']);
      expect(missing.status).toBe(404);
    }
    expect(await snapshot()).toEqual(before);
    // 只送自己分校的照常（防過度擋）
    ctx.campusScope = [fx.campus];
    try {
      expect((await post('batch-end-preview', [mine])).status).toBe(200);
    } finally {
      ctx.campusScope = null;
    }
  });

  it('有人正在處理同一班：預覽等 2 秒就回 409，不一直排著', async () => {
    const cls = await klass('有人在動的班');
    const db = await pool!.connect();
    try {
      await db.query('BEGIN');
      await db.query('select id from classes where id = $1 for update', [cls]);
      const t0 = Date.now();
      const res = await post('batch-end-preview', [cls]);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'CLASS_BUSY' });
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  });

  it('上限 50 班：50 班一次做完、通知人數每堂都寫回；51 班 400', async () => {
    const ids = (
      await q<{ id: string }>(
        `insert into classes (org_id, campus_id, course_id, name, end_date)
         select $1, $2, $3, '第 ' || g || ' 班', $4 from generate_series(1, 51) g returning id`,
        [ctx.orgId, fx.campus, fx.course, plus(90)],
      )
    ).map((r) => r.id);
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       select $1, c, $3::date + d, '18:00', '19:00', 'scheduled', 'unassigned'
         from unnest($2::uuid[]) c, generate_series(1, 20) d`,
      [ctx.orgId, ids, plus(0)],
    );
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       select $1, c, st.id, 'active', 'monthly', 3000, $3
         from unnest($2::uuid[]) c, (select id from students where org_id = $1 limit 2) st`,
      [ctx.orgId, ids, plus(-60)],
    );
    expect((await post('batch-end-preview', ids)).status).toBe(400);
    const batch = ids.slice(0, 50);
    expect((await post('batch-end-preview', batch)).status).toBe(200);
    expect((await post('batch-end', batch)).status).toBe(200);
    expect(
      await q(
        `select count(*)::int n, count(sc.notified_count)::int noted
           from schedule_changes sc join sessions s on s.id = sc.session_id
          where s.class_id = any($1)`,
        [batch],
      ),
    ).toEqual([{ n: 1000, noted: 1000 }]);
  }, 60_000);
});
