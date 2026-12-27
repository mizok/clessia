// scope-contract: POST /api/courses/:id/deactivate-preview
// scope-contract: POST /api/courses/:id/deactivate
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **停用課程（#3463）**，對真的本機 PostgREST＋Postgres 跑：
 * - 班也一起停用：只收開班中的班，跟批次停用同一段；一班失敗課程也不停
 * - 只是不再開新班：沒有結束日的班要填；填了就走提前結束，每班各自的日期
 * - 停用之後：現有的班照常排課到結束日；不能清空結束日、不能恢復開班、不能開新班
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
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

interface Preview {
  classes: Array<{ classId: string; endDate: string; sessionCount: number; endingCount: number }>;
  meals: Array<{ name: string; count: number }>;
  openClasses: Array<{
    classId: string;
    className: string;
    endDate: string | null;
    suggestedEndDate: string | null;
  }>;
}

run('停用課程（#3463）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', other: '', subject: '' };

  const course = (name: string, campus = fx.campus) =>
    one('insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)', [
      ctx.orgId,
      campus,
      name,
      fx.subject,
    ]);
  const klass = async (courseId: string, name: string, endDate: string | null, id?: string) => {
    const classId = id ?? crypto.randomUUID();
    await q(
      'insert into classes (id, org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, $4, $5, $6)',
      [classId, ctx.orgId, fx.campus, courseId, name, endDate],
    );
    return classId;
  };
  const student = (name: string) =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [ctx.orgId, name]);
  const addSession = (cls: string, date: string, status = 'scheduled') =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '18:00', '19:00', $4, 'unassigned')`,
      [ctx.orgId, cls, date, status],
    );
  const enroll = (cls: string, kid: string, until: string | null = null) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from, effective_to)
       values ($1, $2, $3, 'active', 'monthly', 3000, $4, $5)`,
      [ctx.orgId, cls, kid, plus(-60), until],
    );
  const meal = (kid: string, date: string) =>
    one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80)`,
      [ctx.orgId, kid, date],
    );
  const ordered = async (id: string) =>
    (await q<{ ordered: boolean }>('select ordered from meal_records where id = $1', [id]))[0]!
      .ordered;
  const isActive = async (table: 'courses' | 'classes', id: string) =>
    (await q<{ is_active: boolean }>(`select is_active from ${table} where id = $1`, [id]))[0]!
      .is_active;
  const endOf = async (id: string) =>
    (
      await q<{ d: string | null }>('select end_date::text as d from classes where id = $1', [id])
    )[0]!.d;
  const send = (method: string, path: string, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
  const preview = async (id: string, body: unknown) => {
    const res = await send('POST', `/api/courses/${id}/deactivate-preview`, body);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Preview }).data;
  };
  const deactivate = (id: string, body: unknown) =>
    send('POST', `/api/courses/${id}/deactivate`, body);
  const code = async (res: Response) => ((await res.json()) as { code: string }).code;

  beforeAll(async () => {
    ctx.userId = (await q<{ user_id: string }>(BORROW_SEED_ADMIN))[0]!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3463 契約：停用課程')", []);
    fx.subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [ctx.orgId]);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
    await q(`create or replace function contract_3463_fail() returns trigger language plpgsql as $$
      begin raise exception 'contract 3463 boom'; end $$`);
    await q(`create trigger contract_3463_cls before update on classes for each row
      when (old.org_id = '${ctx.orgId}' and old.name = '會失敗的班') execute function contract_3463_fail()`);
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    await q('drop trigger if exists contract_3463_cls on classes');
    await q('drop function if exists contract_3463_fail()');
    if (!ctx.orgId) return;
    await q('delete from schedules where class_id in (select id from classes where org_id = $1)', [
      ctx.orgId,
    ]);
    await q(
      'delete from trial_sessions where session_id in (select id from sessions where org_id = $1)',
      [ctx.orgId],
    );
    for (const t of [
      'trial_requests',
      'notifications',
      'meal_records',
      'schedule_changes',
      'sessions',
      'enrollment_end_snapshots',
      'class_end_runs',
      'enrollments',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
      'audit_logs',
    ]) {
      await q(`delete from ${t} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  it('班也一起停用：只收開班中的班，課、報名、餐一起收，課程關掉；預覽什麼都不寫', async () => {
    const c = await course('國中數學');
    const open = await klass(c, 'A 班', plus(60));
    const noEnd = await klass(c, 'B 班', null);
    const ended = await klass(c, '早就結束的班', plus(-10));
    const stopped = await klass(c, '停用的班', plus(60));
    await q('update classes set is_active = false where id = $1', [stopped]);
    const kid = await student('甲');
    const enr = await enroll(open, kid);
    await enroll(noEnd, kid);
    for (const cls of [open, noEnd, stopped]) await addSession(cls, plus(12));
    const lunch = await meal(kid, plus(12));

    const seen = await preview(c, { mode: 'end_classes' });
    expect(seen.classes.map((x) => x.classId).sort()).toEqual([open, noEnd].sort());
    expect(seen.classes.map((x) => [x.endDate, x.sessionCount, x.endingCount])).toEqual([
      [plus(0), 1, 1],
      [plus(0), 1, 1],
    ]);
    expect(seen.meals).toMatchObject([{ name: '甲', count: 1 }]);
    expect(await isActive('courses', c)).toBe(true);
    expect(await isActive('classes', open)).toBe(true);
    expect(await ordered(lunch)).toBe(true);

    const res = await deactivate(c, { mode: 'end_classes', classIds: [noEnd, open] });
    expect(res.status).toBe(200);
    expect(await isActive('courses', c)).toBe(false);
    for (const cls of [open, noEnd]) {
      expect(await isActive('classes', cls)).toBe(false);
      expect(await endOf(cls)).toBe(plus(0));
    }
    expect(await isActive('classes', ended)).toBe(true);
    expect(await endOf(ended)).toBe(plus(-10));
    expect(await endOf(stopped)).toBe(plus(60));
    expect(await ordered(lunch)).toBe(false);
    expect((await q('select status from enrollments where id = $1', [enr]))[0]).toMatchObject({
      status: 'withdrawal',
    });
    // 一次停用一個批次；原因寫課程停用。停用的班殘留的課不動
    expect(
      await q(
        `select reason, count(*)::int as n, count(distinct batch_id)::int as batches
           from schedule_changes sc join sessions s on s.id = sc.session_id
          where s.class_id = any($1) group by reason`,
        [[open, noEnd, stopped]],
      ),
    ).toEqual([{ reason: '課程停用', n: 2, batches: 1 }]);
    // 課程的操作紀錄記得那次的批次（#3469 重新啟用要靠它找當時一起停用的班）
    await vi.waitFor(async () => {
      expect(
        await q(
          `select details->>'mode' as mode,
                  details->>'batchId' = (select min(batch_id::text) from class_end_runs where class_id = $2) as same
             from audit_logs where resource_type = 'course' and resource_id = $1`,
          [c, open],
        ),
      ).toEqual([{ mode: 'end_classes', same: true }]);
    });
  });

  it('送出時底下的班跟視窗看到的不一樣：409，什麼都沒動', async () => {
    const c = await course('班有變動的課');
    const a = await klass(c, '看過的班', null);
    const b = await klass(c, '剛開的班', null);
    const gone = await klass(c, '剛結束的班', plus(-1));
    // 多一班、少一班、換掉一班（數目一樣）
    for (const classIds of [[a], [a, b, gone], [a, gone]]) {
      const res = await deactivate(c, { mode: 'end_classes', classIds });
      expect(res.status).toBe(409);
      expect(await code(res)).toBe('CLASSES_CHANGED');
    }
    expect(await isActive('courses', c)).toBe(true);
    expect(await endOf(a)).toBeNull();
    expect(await endOf(b)).toBeNull();
  });

  it('一班失敗：500，別班與課程都沒動', async () => {
    const c = await course('會失敗的課');
    const ok = await klass(c, '好的班', plus(60));
    const bad = await klass(c, '會失敗的班', plus(60));
    const res = await deactivate(c, { mode: 'end_classes', classIds: [ok, bad] });
    expect(res.status).toBe(500);
    expect(await isActive('courses', c)).toBe(true);
    expect(await isActive('classes', ok)).toBe(true);
  });

  it('只是不再開新班：沒結束日的要填、帶入最後一堂；沒填 400，填了照提前結束收', async () => {
    const c = await course('不再開新班的課');
    const has = await klass(c, '有結束日', plus(40));
    const none = await klass(c, '沒結束日', null);
    const empty = await klass(c, '沒有課', null);
    const kid = await student('乙');
    const enr = await enroll(none, kid);
    await addSession(has, plus(30));
    await addSession(none, plus(5));
    const last = await addSession(none, plus(20));
    await addSession(none, plus(25), 'cancelled');
    await addSession(empty, plus(-5));

    const seen = await preview(c, { mode: 'keep_classes', endDates: [] });
    expect(seen.classes).toEqual([]);
    expect(
      Object.fromEntries(
        seen.openClasses.map((x) => [x.className, [x.endDate, x.suggestedEndDate]]),
      ),
    ).toEqual({
      有結束日: [plus(40), null],
      沒結束日: [null, plus(20)],
      沒有課: [null, null],
    });

    const missing = await deactivate(c, {
      mode: 'keep_classes',
      endDates: [{ classId: none, endDate: plus(10) }],
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({
      code: 'END_DATE_REQUIRED',
      details: { classes: [{ classId: empty, className: '沒有課' }] },
    });
    expect(await isActive('courses', c)).toBe(true);
    expect(await endOf(none)).toBeNull();

    const endDates = [
      { classId: none, endDate: plus(10) },
      { classId: empty, endDate: plus(0) },
    ];
    const impact = await preview(c, { mode: 'keep_classes', endDates });
    expect(impact.classes.find((x) => x.classId === none)).toMatchObject({
      endDate: plus(10),
      sessionCount: 1,
      endingCount: 1,
    });
    expect((await deactivate(c, { mode: 'keep_classes', endDates })).status).toBe(200);
    expect(await isActive('courses', c)).toBe(false);
    for (const cls of [has, none, empty]) expect(await isActive('classes', cls)).toBe(true);
    expect([await endOf(has), await endOf(none), await endOf(empty)]).toEqual([
      plus(40),
      plus(10),
      plus(0),
    ]);
    expect(
      (
        await q('select status, effective_to::text as until from enrollments where id = $1', [enr])
      )[0],
    ).toEqual({ status: 'active', until: plus(10) });
    expect(await q('select reason from schedule_changes where session_id = $1', [last])).toEqual([
      { reason: `班級提前在 ${md(plus(10))} 結束` },
    ]);
  });

  it.each([true, false])(
    '只是不再開新班：兩班結束日不同，學生中間沒課那天的餐也取消、還有課那天的留著（先後 %s）',
    async (first) => {
      const c = await course(`跨班的課 ${first}`);
      const ids = [crypto.randomUUID(), crypto.randomUUID()].sort();
      const [early, late] = first ? ids : [...ids].reverse();
      await klass(c, '早結束', null, early);
      await klass(c, '晚結束', null, late);
      const kid = await student('丙');
      await enroll(early!, kid);
      await enroll(late!, kid);
      // 早結束那班本來就只到 3 天後：輪到那班時他不在名單上，之後的餐要由晚結束那班收
      const leaver = await student('丁');
      await enroll(early!, leaver, plus(3));
      await enroll(late!, leaver);
      await addSession(early!, plus(15));
      await addSession(late!, plus(18));
      await addSession(late!, plus(35));
      const gone = await meal(kid, plus(15));
      const stays = await meal(kid, plus(18));
      const after = await meal(kid, plus(35));
      const leaverAfter = await meal(leaver, plus(35));
      // 只報早結束那班、25 天後去晚結束那班試聽：那堂還會上，那天的餐留著
      const trying = await student('戊');
      await enroll(early!, trying);
      const trialMeal = await meal(trying, plus(25));
      const trial = await one(
        `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
         values ($1, $2, $3, 'scheduled', $4)`,
        [ctx.orgId, trying, c, ctx.userId],
      );
      await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
        trial,
        await addSession(late!, plus(25)),
      ]);
      const res = await deactivate(c, {
        mode: 'keep_classes',
        endDates: [
          { classId: early, endDate: plus(10) },
          { classId: late, endDate: plus(30) },
        ],
      });
      expect(res.status).toBe(200);
      expect({
        gone: await ordered(gone),
        stays: await ordered(stays),
        trialMeal: await ordered(trialMeal),
        after: await ordered(after),
        leaverAfter: await ordered(leaverAfter),
      }).toEqual({ gone: false, stays: true, trialMeal: true, after: false, leaverAfter: false });
    },
  );

  it('填的日期不對：早於今天、本來就有結束日的班、別門課的班都 400，什麼都沒動', async () => {
    const c = await course('日期不對的課');
    const has = await klass(c, '有結束日', plus(40));
    const none = await klass(c, '沒結束日', null);
    const foreign = await klass(await course('別門課'), '別門課的班', null);
    const good = { classId: none, endDate: plus(10) };
    for (const endDates of [
      [{ classId: none, endDate: plus(-1) }],
      [good, { classId: has, endDate: plus(10) }],
      [good, { classId: foreign, endDate: plus(10) }],
    ]) {
      expect((await deactivate(c, { mode: 'keep_classes', endDates })).status).toBe(400);
    }
    expect(await isActive('courses', c)).toBe(true);
    expect([await endOf(has), await endOf(none), await endOf(foreign)]).toEqual([
      plus(40),
      null,
      null,
    ]);
  });

  it('超過 50 班：預覽就擋 409；只是不再開新班只數要填日期的', async () => {
    const c = await course('很多班的課');
    await q(
      `insert into classes (org_id, campus_id, course_id, name, end_date)
       select $1, $2, $3, '第 ' || g || ' 班', $4::date from generate_series(1, 51) g`,
      [ctx.orgId, fx.campus, c, plus(60)],
    );
    const res = await send('POST', `/api/courses/${c}/deactivate-preview`, { mode: 'end_classes' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'TOO_MANY_CLASSES',
      error: '這門課有 51 個班在開，一次最多停 50 個，請先用批次處理停掉一部分',
    });
    expect((await preview(c, { mode: 'keep_classes', endDates: [] })).openClasses).toHaveLength(51);
  });

  it('範圍：別校的課程 404、已經停用的課程 409；沒有班直接停', async () => {
    const far = await course('分校的課', fx.other);
    ctx.campusScope = [fx.campus];
    try {
      for (const path of ['deactivate-preview', 'deactivate']) {
        const res = await send('POST', `/api/courses/${far}/${path}`, {
          mode: 'keep_classes',
          endDates: [],
        });
        expect(res.status).toBe(404);
      }
    } finally {
      ctx.campusScope = null;
    }
    expect(await isActive('courses', far)).toBe(true);
    const body = { mode: 'keep_classes', endDates: [] };
    expect((await deactivate(far, body)).status).toBe(200);
    expect(await isActive('courses', far)).toBe(false);
    expect((await deactivate(far, body)).status).toBe(409);
  });

  it('PUT /courses/:id 不收停用', async () => {
    const c = await course('不能這樣停');
    expect((await send('PUT', `/api/courses/${c}`, { isActive: false })).status).toBe(400);
    expect(await isActive('courses', c)).toBe(true);
    await q('update courses set is_active = false where id = $1', [c]);
    expect((await send('PUT', `/api/courses/${c}`, { isActive: true })).status).toBe(200);
    expect(await isActive('courses', c)).toBe(true);
  });

  it('課程停用後：班照常排課到結束日，超過就 400；結束日不能清空、班不能恢復、不能開新班', async () => {
    const c = await course('停用後的課');
    const live = await klass(c, '還在上的班', plus(14));
    const off = await klass(c, '停用的班', plus(14));
    await q('update classes set is_active = false where id = $1', [off]);
    for (const weekday of [1, 2, 3, 4, 5, 6, 7]) {
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
         values ($1, $2, '18:00', '19:00', $3)`,
        [live, weekday, plus(-30)],
      );
    }
    await q('update courses set is_active = false where id = $1', [c]);

    const range = (to: string) => ({ from: plus(1), to });
    const tooFar = await send('POST', `/api/classes/${live}/sessions/generate`, range(plus(15)));
    expect(tooFar.status).toBe(400);
    expect(await tooFar.json()).toMatchObject({
      error: `這班 ${md(plus(14))} 結束，課只能排到那天`,
    });
    expect(
      (await send('GET', `/api/classes/${live}/sessions/preview?from=${plus(1)}&to=${plus(15)}`))
        .status,
    ).toBe(400);
    expect(
      (await send('GET', `/api/classes/${live}/sessions/preview?from=${plus(1)}&to=${plus(14)}`))
        .status,
    ).toBe(200);
    const made = await send('POST', `/api/classes/${live}/sessions/generate`, range(plus(14)));
    expect([200, 201]).toContain(made.status);
    expect(
      (
        await q<{ n: number }>('select count(*)::int as n from sessions where class_id = $1', [
          live,
        ])
      )[0]!.n,
    ).toBe(14);

    const cleared = await send('PUT', `/api/classes/${live}`, { endDate: null });
    expect(cleared.status).toBe(400);
    expect(await cleared.json()).toMatchObject({ error: '課程已停用，班要有結束日' });
    expect(await endOf(live)).toBe(plus(14));
    // 改別的欄位照常
    expect((await send('PUT', `/api/classes/${live}`, { maxStudents: 9 })).status).toBe(200);
    // 還開著的班一起送批次啟用：不變，也不害別門課的班被擋
    const other = await klass(await course('還在開的課'), '停過的班', plus(14));
    await q('update classes set is_active = false where id = $1', [other]);
    expect(
      (await send('PATCH', '/api/classes/batch-set-active', { ids: [live, other], isActive: true }))
        .status,
    ).toBe(200);
    expect(await isActive('classes', other)).toBe(true);

    for (const res of [
      await send('PATCH', `/api/classes/${off}/toggle-active`),
      await send('PUT', `/api/classes/${off}`, { isActive: true }),
      await send('PATCH', '/api/classes/batch-set-active', { ids: [off], isActive: true }),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'COURSE_INACTIVE',
        error: '課程已停用，請先啟用課程',
      });
    }
    expect(await isActive('classes', off)).toBe(false);
    expect((await send('POST', '/api/classes', { courseId: c, name: '新班' })).status).toBe(409);
  });

  it('課程停用後改晚結束日：已經結束的班不行，還在上的（含今天最後一天）可以；啟用課程後都可以', async () => {
    const c = await course('停用後要延的課');
    const ended = await klass(c, '已結束的班', plus(-1));
    const lastDay = await klass(c, '今天最後一天的班', plus(0));
    const live = await klass(c, '還在上的班', plus(14));
    await q('update courses set is_active = false where id = $1', [c]);
    const later = (id: string) => send('PUT', `/api/classes/${id}`, { endDate: plus(20) });

    const blocked = await later(ended);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      code: 'COURSE_INACTIVE',
      error: `這班 ${md(plus(-1))} 已經結束，課程也停用了。要再開這班，請先啟用課程。`,
    });
    expect(await endOf(ended)).toBe(plus(-1));
    for (const id of [lastDay, live]) {
      expect((await later(id)).status).toBe(200);
      expect(await endOf(id)).toBe(plus(20));
    }
    // 編輯視窗每次都送結束日：沒改的放行，過期的班還能改名
    expect(
      (await send('PUT', `/api/classes/${ended}`, { name: '改過名的班', endDate: plus(-1) }))
        .status,
    ).toBe(200);

    await q('update courses set is_active = true where id = $1', [c]);
    expect((await later(ended)).status).toBe(200);
    expect(await endOf(ended)).toBe(plus(20));
  });

  it('同時有人在停課程：等他停完才判，開新班、恢復開班、清空結束日、已結束的班改晚都擋下', async () => {
    const c = await course('正在停的課');
    const live = await klass(c, '還在上的班', plus(14));
    const off = await klass(c, '停用的班', plus(14));
    const going = await klass(c, '送出時還開著的班', plus(14));
    const ended = await klass(c, '已結束的班', plus(-1));
    await q('update classes set is_active = false where id = $1', [off]);
    const db = await pool!.connect();
    let results: Response[] = [];
    try {
      await db.query('begin');
      await db.query('update courses set is_active = false where id = $1', [c]);
      await db.query('update classes set is_active = false where id = $1', [going]);
      const pending = Promise.all([
        send('POST', '/api/classes', { courseId: c, name: '插隊的班' }),
        send('PATCH', `/api/classes/${off}/toggle-active`),
        send('PUT', `/api/classes/${off}`, { isActive: true }),
        send('PATCH', '/api/classes/batch-set-active', { ids: [off], isActive: true }),
        send('PUT', `/api/classes/${live}`, { endDate: null }),
        send('PUT', `/api/classes/${ended}`, { endDate: plus(20) }),
        send('PATCH', '/api/classes/batch-set-active', { ids: [going], isActive: true }),
      ]);
      await new Promise((r) => setTimeout(r, 800));
      await db.query('commit');
      results = await pending;
    } finally {
      db.release();
    }
    expect(results.map((r) => r.status)).toEqual([409, 409, 409, 409, 400, 409, 409]);
    expect(
      await q('select name from classes where course_id = $1 order by name', [c]),
    ).toHaveLength(4);
    expect(await isActive('classes', off)).toBe(false);
    expect(await isActive('classes', going)).toBe(false);
    expect(await endOf(live)).toBe(plus(14));
  });

  it('停用時有人正按住課程開新班：等他做完才列班，沒看過的新班不停（409）', async () => {
    const c = await course('有人在開新班的課');
    const a = await klass(c, '看過的班', null);
    const db = await pool!.connect();
    let res: Response;
    try {
      await db.query('begin');
      await db.query('select 1 from courses where id = $1 for share', [c]);
      const pending = deactivate(c, { mode: 'end_classes', classIds: [a] });
      await new Promise((r) => setTimeout(r, 800));
      await db.query(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, fx.campus, c, '剛開的班'],
      );
      await db.query('commit');
      res = await pending;
    } finally {
      db.release();
    }
    expect(res.status).toBe(409);
    expect(await code(res)).toBe('CLASSES_CHANGED');
    expect(await isActive('courses', c)).toBe(true);
    expect(await endOf(a)).toBeNull();
  });
});
