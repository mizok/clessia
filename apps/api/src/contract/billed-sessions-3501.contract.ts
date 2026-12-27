import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { changeBilling } from '../lib/change-billing';
import { createChildDb } from '../lib/child-db';
import { directEnrollWithFirstInvoice } from '../lib/enrollment-first-invoice';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * 開帳時記下這位要上幾堂、什麼時候開的；期繳只排了第一個月、第二個月插班不再開 0 元（#3501）。對真的本機 Postgres 跑。
 *
 * 期 9/7（一）～11/29（日）、15,000 元，班每週一上課：9 月 4 堂、10 月 4 堂、11 月 4 堂。
 * 只產生了 9 月的課，10/1 插班 → 12 堂中 8 堂＝10,000。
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
          end: async () => {},
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('開帳時記下堂數與時間（#3501）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { course: '', campus: '', period: '', term: '', monthly: '', pack: '' };

  const post = async (path: string, body: unknown) => {
    const res = await app.request(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const student = () =>
    one("insert into students (org_id, name, grade) values ($1, '小明', 'J2')", [ctx.orgId]);
  /** 每週一 18:00 的班，已經產生 `dates` 這幾堂 */
  const klass = async (dates: readonly string[], endDate: string | null = null) => {
    const id = await one(
      `insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, '國三班' || gen_random_uuid(), $4)`,
      [ctx.orgId, fx.campus, fx.course, endDate],
    );
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
       values ($1, 1, '18:00', '20:00', '2026-08-01')`,
      [id],
    );
    for (const date of dates) await session(id, date);
    return id;
  };
  const session = (classId: string, date: string) =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '18:00', '20:00', 'scheduled', 'unassigned')`,
      [ctx.orgId, classId, date],
    );
  const SEP = ['2026-09-07', '2026-09-14', '2026-09-21', '2026-09-28'];
  const enroll = async (
    classId: string,
    from: string,
    over: { mode?: 'monthly' | 'period' | 'session_pack'; to?: string } = {},
  ) => {
    const mode = over.mode ?? 'period';
    const r = await directEnrollWithFirstInvoice(pool!, {
      orgId: ctx.orgId,
      userId: ctx.userId,
      studentId: await student(),
      classId,
      scope: null,
      billingMode: mode,
      feeTemplateId: { period: fx.term, monthly: fx.monthly, session_pack: fx.pack }[mode],
      agreedAmount: null,
      adjustmentNote: null,
      effectiveFrom: from,
      effectiveTo: over.to ?? null,
      amount: null,
      amountNote: null,
      issuedAt: from,
      dueDate: null,
      sessionCount: mode === 'session_pack' ? 10 : null,
      notes: null,
      canSetPrice: true,
    });
    if (r.status !== 'done') throw new Error(r.status);
    return r;
  };
  /** 直接寫一筆在讀的報名，留給整批開帳去開 */
  const reading = async (classId: string, from: string) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
       values ($1, $2, $3, 'active', 'period', $4, $5)`,
      [ctx.orgId, classId, await student(), fx.term, from],
    );
  const billed = async (enrollmentId: string) =>
    q<{ amount: number; sessions: number | null; fresh: boolean | null }>(
      `select ii.amount::int as amount, ii.billed_sessions as sessions,
              ii.priced_at > now() - interval '1 minute' as fresh
         from invoice_items ii join invoices i on i.id = ii.invoice_id
        where ii.enrollment_id = $1 and i.voided_at is null`,
      [enrollmentId],
    );
  const preview = async (classId: string, from: string) => {
    const res = await post('/api/enrollments/proration-preview', {
      billingPeriodId: fx.period,
      effectiveFrom: from,
      classId,
      agreedAmount: 15000,
    });
    return { amount: res.body['amount'], note: res.body['note'] };
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3501 契約：開帳堂數')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    const calendar = await one("insert into billing_calendars (org_id, name) values ($1, '學期')", [
      ctx.orgId,
    ]);
    fx.period = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '秋季班', '2026-09-07', '2026-11-29')`,
      [ctx.orgId, calendar],
    );
    const template = (name: string, mode: string, amount: number, cal: string | null) =>
      one(
        `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id, session_count) values ($1, $2, $3, $4, $5, $6)`,
        [ctx.orgId, name, mode, amount, cal, mode === 'session_pack' ? 10 : null],
      );
    fx.term = await template('期繳', 'period', 15000, calendar);
    fx.monthly = await template('月繳', 'monthly', 3000, null);
    fx.pack = await template('十堂', 'session_pack', 5000, null);
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of ['session_packs', 'invoices', 'enrollments', 'sessions', 'classes']) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  };
  beforeEach(async () => {
    await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    await clear();
  });
  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'audit_logs',
      'students',
      'fee_templates',
      'billing_periods',
      'billing_calendars',
      'courses',
      'subjects',
      'campuses',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  it('期繳只排了 9 月、10/1 插班：試算、第一張、整批開帳都是 12 堂中 8 堂＝10,000，記 8 堂', async () => {
    const c = await klass(SEP);
    expect(await preview(c, '2026-10-01')).toEqual({
      amount: 10000,
      note: '依剩餘堂數折算：這期 12 堂（其中 8 堂還沒排，照固定課表數）中上 8 堂，15,000 × 8 ÷ 12 ＝ 10,000',
    });
    const first = await enroll(c, '2026-10-01');
    expect(await billed(first.enrollmentId)).toEqual([{ amount: 10000, sessions: 8, fresh: true }]);

    const late = await reading(c, '2026-10-01');
    const whole = await reading(c, '2026-09-01');
    expect((await post('/api/billing-runs', { billingPeriodId: fx.period })).status).toBe(200);
    expect(await billed(late)).toEqual([{ amount: 10000, sessions: 8, fresh: true }]);
    expect(await billed(whole)).toEqual([{ amount: 15000, sessions: 12, fresh: true }]);
    // 只拿來數，沒有真的把課排出來
    expect(await q('select 1 from sessions where class_id = $1', [c])).toHaveLength(4);
  });

  it('開帳預覽：有人的學費用到還沒排的課才列那個班，寫幾堂、其中幾堂、影響幾位；排完就不列', async () => {
    const c = await klass(SEP);
    await reading(c, '2026-10-01');
    await reading(c, '2026-10-12');
    await reading(c, '2026-09-07'); // 整期在讀：全額，不受堂數影響，不算
    await reading(await klass(SEP), '2026-09-07'); // 全班都整期 → 不列
    const runPreview = async () => {
      const res = await post('/api/billing-runs/preview', { billingPeriodId: fx.period });
      expect(res.status).toBe(200);
      return res.body['unscheduledClasses'];
    };
    expect(await runPreview()).toEqual([
      { classId: c, className: expect.any(String), sessions: 12, unscheduled: 8, enrollments: 2 },
    ]);
    // 後面沒有固定課表 → 照天數，也要列（兩個堂數是 null）；整期全額的那位一樣不算
    await slotsUntil(c, '2026-09-30');
    expect(await runPreview()).toEqual([
      {
        classId: c,
        className: expect.any(String),
        sessions: null,
        unscheduled: null,
        enrollments: 2,
      },
    ]);
    for (const d of ['10-05', '10-12', '10-19', '10-26', '11-02', '11-09', '11-16', '11-23']) {
      await session(c, `2026-${d}`);
    }
    expect(await runPreview()).toEqual([]);
  });

  it('開帳預覽：整期沒排也沒課表、排過但一堂都沒有的班，照天數算也列；整期在讀的不算', async () => {
    const none = await klass([]);
    await slotsUntil(none, null);
    const skipped = await klass([]);
    await q("update classes set sessions_through = '2026-11-29' where id = $1", [skipped]);
    for (const c of [none, skipped]) {
      await reading(c, '2026-10-01');
      await reading(c, '2026-09-07');
    }
    const res = await post('/api/billing-runs/preview', { billingPeriodId: fx.period });
    const rows = res.body['unscheduledClasses'] as Array<{ classId: string }>;
    expect(rows).toHaveLength(2);
    for (const c of [none, skipped]) {
      expect(rows.find((r) => r.classId === c)).toEqual({
        classId: c,
        className: expect.any(String),
        sessions: 0,
        unscheduled: null,
        enrollments: 1,
      });
    }
  });

  it('只排到 9/14：9/15 插班 12 堂中 10 堂＝12,500、10/1 插班 12 堂中 8 堂＝10,000', async () => {
    const c = await klass(SEP.slice(0, 2));
    expect((await preview(c, '2026-09-15')).amount).toBe(12500);
    expect((await preview(c, '2026-10-01')).amount).toBe(10000);
    const [early, later] = [await reading(c, '2026-09-15'), await reading(c, '2026-10-01')];
    expect((await post('/api/billing-runs', { billingPeriodId: fx.period })).status).toBe(200);
    expect(await billed(early)).toEqual([{ amount: 12500, sessions: 10, fresh: true }]);
    expect(await billed(later)).toEqual([{ amount: 10000, sessions: 8, fresh: true }]);
  });

  it('月繳只排到 9/14、9/15 插班：9 月 4 堂中 2 堂＝1,500，不是 0 元', async () => {
    const r = await enroll(await klass(SEP.slice(0, 2)), '2026-09-15', { mode: 'monthly' });
    expect(await billed(r.enrollmentId)).toEqual([{ amount: 1500, sessions: 2, fresh: true }]);
  });

  // 以下五則對應討論席定的五條邊界（#3501 issuecomment-8100364988）
  it('邊界 1：只補還沒排到的日子 —— 整期排好、排到一半，10/1 插班都是 12 堂中 8 堂', async () => {
    const rest = ['10-05', '10-12', '10-19', '10-26', '11-02', '11-09', '11-16', '11-23'].map(
      (d) => `2026-${d}`,
    );
    for (const dates of [
      [...SEP, ...rest],
      [...SEP, ...rest.slice(0, 5)],
    ]) {
      expect(await preview(await klass(dates), '2026-10-01')).toMatchObject({
        amount: 10000,
        note: expect.stringMatching(/這期 12 堂.*中上 8 堂/),
      });
    }
    // 還沒排到的日子照那天有效的時段：11/1 起一週兩次 → 4＋4＋8，10/1 起 12 堂
    const twice = await klass(SEP);
    await q(
      `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
       values ($1, 4, '18:00', '20:00', '2026-11-01')`,
      [twice],
    );
    expect((await preview(twice, '2026-10-01')).amount).toBe(11250);
  });

  it('邊界 2：已排的範圍以實際課堂為準 —— 停課那堂不多補一堂，刪掉的（含最後一堂）不補回來', async () => {
    const c = await klass(SEP);
    await q("update classes set sessions_through = '2026-09-30' where id = $1", [c]);
    const [off] = await q<{ id: string }>(
      `update sessions set status = 'cancelled' where class_id = $1 and session_date = '2026-09-21'
       returning id`,
      [c],
    );
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source)
       values ($1, $2, 'cancellation', 'single')`,
      [ctx.orgId, off!.id],
    );
    // 停課留在分母，還是 12 堂
    expect((await preview(c, '2026-10-01')).amount).toBe(10000);
    await q(
      "delete from sessions where class_id = $1 and session_date in ('2026-09-14', '2026-09-28')",
      [c],
    );
    expect(await preview(c, '2026-10-01')).toMatchObject({
      amount: 12000,
      note: expect.stringMatching(/這期 10 堂.*中上 8 堂/),
    });
  });

  it('邊界 3：產生課堂時排除的放假日不算 —— 9/28 放假，11 堂中 8 堂', async () => {
    const c = await klass(SEP.slice(0, 3));
    await q("update classes set sessions_through = '2026-09-30' where id = $1", [c]);
    expect((await preview(c, '2026-10-01')).amount).toBe(10909);
  });

  it('真的走「產生課堂」並排除放假日，再整批開帳：9/28 不補回來，11 堂中 8 堂；沒排除就是 12 堂', async () => {
    for (const [excludeDates, amount] of [
      [['2026-09-28'], 10909],
      [[], 10000],
    ] as const) {
      await clear();
      const c = await klass([]);
      const made = await post(`/api/classes/${c}/sessions/generate`, {
        from: '2026-09-07',
        to: '2026-09-30',
        excludeDates,
        includeUnassigned: true,
      });
      expect(made.status).toBe(200);
      const e = await reading(c, '2026-10-01');
      expect((await post('/api/billing-runs', { billingPeriodId: fx.period })).status).toBe(200);
      expect(await billed(e)).toEqual([{ amount, sessions: 8, fresh: true }]);
    }
  });

  it('邊界 4：班級結束日之後不算 —— 10/31 結束，8 堂中 4 堂', async () => {
    expect((await preview(await klass(SEP, '2026-10-31'), '2026-10-01')).amount).toBe(7500);
  });

  it('邊界 5：分子分母同一份堂數 —— 補的課兩邊都進，插班前後兩段加起來等於整期', async () => {
    const c = await klass(SEP.slice(0, 2));
    const parts = [
      await enroll(c, '2026-09-07', { to: '2026-10-11' }),
      await enroll(c, '2026-10-12'),
    ];
    // 10/5 以前 5 堂、10/12 起 7 堂，分母都是 12
    expect(await billed(parts[0]!.enrollmentId)).toEqual([
      { amount: 6250, sessions: 5, fresh: true },
    ]);
    expect(await billed(parts[1]!.enrollmentId)).toEqual([
      { amount: 8750, sessions: 7, fresh: true },
    ]);
  });

  it('最後一堂調到下個月：照原本那天看排到哪個月，10 月照補', async () => {
    const c = await klass(SEP.slice(0, 3));
    const moved = await session(c, '2026-10-02');
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
       values ($1, $2, 'reschedule', 'single', '2026-09-28')`,
      [ctx.orgId, moved],
    );
    // 9 月 4 堂（一堂實際在 10/2）＋10、11 月 8 堂；10/1 插班付 9 堂
    expect((await preview(c, '2026-10-01')).amount).toBe(11250);
  });

  /** 把固定課表收在這天（null＝整份刪掉） */
  const slotsUntil = (classId: string, date: string | null) =>
    date
      ? q('update schedules set effective_to = $2 where class_id = $1', [classId, date])
      : q('delete from schedules where class_id = $1', [classId]);

  it('後面 7 天以上沒設固定課表：整班這期照天數、堂數留空；缺不到 7 天照堂數', async () => {
    const c = await klass(SEP);
    await slotsUntil(c, '2026-09-30');
    expect(await preview(c, '2026-10-01')).toEqual({
      amount: 10714,
      note: '後面的課還沒排，照天數算：84 天中讀 60 天，15,000 × 60 ÷ 84 ＝ 10,714',
    });
    const late = await enroll(c, '2026-10-01');
    expect(await billed(late.enrollmentId)).toEqual([
      { amount: 10714, sessions: null, fresh: true },
    ]);
    const whole = await reading(c, '2026-09-07');
    expect((await post('/api/billing-runs', { billingPeriodId: fx.period })).status).toBe(200);
    expect(await billed(whole)).toEqual([{ amount: 15000, sessions: null, fresh: true }]);

    // 期末 11/29：課表到 11/22 → 缺 7 天，照天數；到 11/23 → 缺 6 天，照堂數
    await slotsUntil(c, '2026-11-22');
    expect((await preview(c, '2026-10-01')).amount).toBe(10714);
    await slotsUntil(c, '2026-11-23');
    expect((await preview(c, '2026-10-01')).amount).toBe(10000);
    // 班 9/30 結束：後面本來就沒課，不算缺
    await slotsUntil(c, '2026-09-30');
    await q("update classes set end_date = '2026-09-30' where id = $1", [c]);
    expect((await preview(c, '2026-09-15')).amount).toBe(7500);
  });

  it('整期都還沒排課、有固定課表（含只排到期初以前）：照課表 12 堂中 8 堂，三條路同數', async () => {
    for (const dates of [[], ['2026-08-24', '2026-08-31']]) {
      const c = await klass(dates);
      expect(await preview(c, '2026-10-01')).toEqual({
        amount: 10000,
        note: '依剩餘堂數折算：這期 12 堂（其中 12 堂還沒排，照固定課表數）中上 8 堂，15,000 × 8 ÷ 12 ＝ 10,000',
      });
      const first = await enroll(c, '2026-10-01');
      const late = await reading(c, '2026-10-01');
      expect((await post('/api/billing-runs', { billingPeriodId: fx.period })).status).toBe(200);
      for (const id of [first.enrollmentId, late]) {
        expect(await billed(id)).toEqual([{ amount: 10000, sessions: 8, fresh: true }]);
      }
    }
    // 班 9/21 才開始：10 堂中 8 堂
    const later = await klass([]);
    await q("update classes set start_date = '2026-09-21' where id = $1", [later]);
    expect((await preview(later, '2026-10-01')).amount).toBe(12000);
  });

  it('整期沒課也沒課表、或排過這期刻意一堂都沒有：照天數，堂數留空', async () => {
    const none = await klass([]);
    await slotsUntil(none, null);
    const skipped = await klass([]);
    await q("update classes set sessions_through = '2026-11-29' where id = $1", [skipped]);
    for (const c of [none, skipped]) {
      expect((await preview(c, '2026-10-01')).note).toBe(
        '這段期間還沒排課，依剩餘天數折算：84 天中讀 60 天，15,000 × 60 ÷ 84 ＝ 10,714',
      );
      const r = await enroll(c, '2026-10-01');
      expect(await billed(r.enrollmentId)).toEqual([
        { amount: 10714, sessions: null, fresh: true },
      ]);
    }
  });

  it('按天的機構：金額照天數，堂數照記；堂數制兩欄都空', async () => {
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    const c = await klass(SEP);
    const first = await enroll(c, '2026-10-01');
    expect(await billed(first.enrollmentId)).toEqual([{ amount: 10714, sessions: 8, fresh: true }]);
    const late = await reading(c, '2026-10-01');
    expect((await post('/api/billing-runs', { billingPeriodId: fx.period })).status).toBe(200);
    expect(await billed(late)).toEqual([{ amount: 10714, sessions: 8, fresh: true }]);
    const pack = await enroll(c, '2026-10-01', { mode: 'session_pack' });
    expect(await billed(pack.enrollmentId)).toEqual([
      { amount: 5000, sessions: null, fresh: null },
    ]);
  });

  it('作廢重開照抄第一張的堂數與時間：金額改過、之後又排了課、重開兩次都一樣', async () => {
    const c = await klass(SEP);
    const { enrollmentId, invoiceId } = await enroll(c, '2026-10-01');
    await q(
      "update invoice_items set priced_at = '2026-10-01T09:00:00+08:00' where invoice_id = $1",
      [invoiceId],
    );
    await session(c, '2026-10-05');
    await q('update classes set end_date = $2 where id = $1', [c, '2026-10-31']);
    const now = async () =>
      (
        await q<{ invoice: string; item: string; amount: number; sessions: number; at: Date }>(
          `select i.id as invoice, ii.id as item, ii.amount::int as amount,
                  ii.billed_sessions as sessions, ii.priced_at as at
             from invoice_items ii join invoices i on i.id = ii.invoice_id
            where ii.enrollment_id = $1 and i.voided_at is null`,
          [enrollmentId],
        )
      )[0]!;
    for (const amount of [10000, 9000]) {
      const old = await now();
      const res = await post(`/api/invoices/${old.invoice}/void`, {
        reason: '開錯',
        pending: { kind: 'reopen', amounts: [{ itemId: old.item, amount }] },
      });
      expect(res.status).toBe(200);
      const next = await now();
      expect(next.invoice).not.toBe(old.invoice);
      expect(next).toMatchObject({ amount, sessions: 8, at: new Date('2026-10-01T01:00:00Z') });
    }
  });

  it('作廢重開、原本沒記時間的學費：抄舊帳單的開立時間；餐費留空', async () => {
    const { enrollmentId, invoiceId } = await enroll(await klass(SEP), '2026-10-01');
    await q("insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 80)", [
      invoiceId,
    ]);
    await q('update invoice_items set priced_at = null where invoice_id = $1', [invoiceId]);
    await q("update invoices set created_at = '2026-10-02T09:00:00+08:00' where id = $1", [
      invoiceId,
    ]);
    const res = await post(`/api/invoices/${invoiceId}/void`, {
      reason: '開錯',
      pending: { kind: 'reopen' },
    });
    expect(res.status).toBe(200);
    expect(
      await q(
        `select ii.type::text, ii.priced_at as at from invoice_items ii join invoices i on i.id = ii.invoice_id
          where i.voided_at is null
            and i.student_id = (select student_id from enrollments where id = $1) order by ii.type::text`,
        [enrollmentId],
      ),
    ).toEqual([
      { type: 'meal', at: null },
      { type: 'tuition', at: new Date('2026-10-02T01:00:00Z') },
    ]);
  });

  it('待繳費改計費方式：換掉的學費照新方式重記；改成堂數制就清空', async () => {
    const c = await klass(SEP);
    const { enrollmentId } = await enroll(c, '2026-10-01', { mode: 'monthly' });
    const change = async (mode: 'period' | 'session_pack', template: string) => {
      const input = {
        orgId: ctx.orgId,
        userId: ctx.userId,
        enrollmentId,
        today: '2026-10-01',
        billingMode: mode,
        feeTemplateId: template,
        agreedAmount: null,
        adjustmentNote: null,
        sessionCount: mode === 'session_pack' ? 10 : null,
      };
      // 先試算、再帶著試算存檔，跟畫面一樣
      const tried = await changeBilling(pool!, input);
      return tried.ok ? changeBilling(pool!, input, tried.plan) : tried;
    };
    expect(await change('period', fx.term)).toMatchObject({ ok: true });
    expect(await billed(enrollmentId)).toEqual([{ amount: 10000, sessions: 8, fresh: true }]);
    expect(await change('session_pack', fx.pack)).toMatchObject({ ok: true });
    expect(await billed(enrollmentId)).toEqual([{ amount: 5000, sessions: null, fresh: null }]);
  });
});
