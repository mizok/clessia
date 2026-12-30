import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { planSettlement, withdrawWithSettlement } from '../lib/withdraw-settlement';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **恢復停權**（#3455，設計 kb/wiki/architecture/resume-suspension.md），對真的本機 Postgres 跑。
 *
 * 期繳 3,000。第一期（42 天前～3 天前）8 堂：前 4 堂上過，之後停權，錯過 4 堂。
 * 第二期（2 天前～30 天後）4 堂：昨天那堂錯過，剩 3 堂還沒到。第三期再後面。
 * 已經開的帳單由財務填少收多少；還沒開的由系統開，只收恢復後的課。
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

const ctx: {
  orgId: string;
  userId: string;
  permissions: readonly string[];
  scope: string[] | null;
} = { orgId: '', userId: '', permissions: PERMISSIONS, scope: null };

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
      set('permissions', [...ctx.permissions]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', ctx.scope);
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

const day = getCurrentTaipeiDateString();
const d = (n: number) => addDaysToDateString(day, n);
const FIRST = [-41, -37, -33, -29, -24, -20, -16, -12];
const MISSED = FIRST.slice(4).map(d);
const SECOND = [-1, 5, 12, 19];

run('恢復停權（#3455）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', other: '', course: '', template: '', p1: '', p2: '', p3: '' };

  const send = async (path: string, body: unknown = {}, method = 'POST') => {
    const res = await app.request(
      path,
      { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const preview = async (e: string) => {
    const res = await send(`/api/enrollments/${e}/resume/preview`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body['data'];
  };
  /** `invoices`：每張填少收多少，`null`＝全部照收；`seen` 改掉畫面上看到的，用來撞 409 */
  const resume = async (
    e: string,
    invoices: Array<[id: string, amount: number | null, seen?: Record<string, unknown>]> = [],
    newInvoicesTotal = 0,
    note: string | null = '契約',
  ) => {
    const plan = await send(`/api/enrollments/${e}/resume/preview`);
    const asked: any[] = plan.body['data']?.invoices ?? [];
    return send(`/api/enrollments/${e}/resume`, {
      invoices: invoices.map(([id, amount, seen]) => {
        const { total = 0, paid = 0, dates = [] } = asked.find((i) => i.id === id) ?? {};
        return { id, amount, total, paid, dates, ...seen };
      }),
      newInvoicesTotal,
      note,
    });
  };
  const billRun = (period: string) => send('/api/billing-runs', { billingPeriodId: period });

  const session = async (
    classId: string,
    date: string,
    status = 'scheduled',
    makeup?: string,
    start = '10:00',
    end = '11:00',
  ) => {
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, $4, $5, $3)`,
      [ctx.orgId, date, fx.campus, start, end],
    );
    return one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status,
                             event_id, makeup_for_session_id)
       values ($1, $2, $3, $7, $8, $4, 'unassigned', $5, $6)`,
      [ctx.orgId, classId, date, status, event, makeup ?? null, start, end],
    );
  };
  const present = (sessionId: string, studentId: string) =>
    q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       select $1, event_id, $3, 'present', 'admin' from sessions where id = $2`,
      [ctx.orgId, sessionId, studentId],
    );

  /** 一班一位學生：兩期的課排好、報名在開課前 */
  const setup = async ({ mode = 'period', campus = fx.campus } = {}) => {
    const klass = await one(
      // 課已經排到第三期以後：沒有的課就是沒課，不照固定課表補（#3501）
      `insert into classes (org_id, campus_id, course_id, name, max_students, sessions_through)
       values ($1, $2, $3, $4, 20, $5)`,
      [ctx.orgId, campus, fx.course, `班${Math.random()}`, d(90)],
    );
    const first: string[] = [];
    for (const n of FIRST) first.push(await session(klass, d(n)));
    const second: string[] = [];
    for (const n of SECOND) second.push(await session(klass, d(n)));
    const student = await one(
      "insert into students (org_id, name, grade) values ($1, '王小明', 'J2')",
      [ctx.orgId],
    );
    const e = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id,
                                effective_from, created_at)
       values ($1, $2, $3, 'active', $4::billing_mode, $5, $6, $7)`,
      [ctx.orgId, klass, student, mode, fx.template, d(-42), `${d(-50)}T10:00:00+08:00`],
    );
    for (const s of first.slice(0, 4)) await present(s, student);
    return { klass, first, second, student, e };
  };
  /** `n` 天前（那天零點）停權 */
  const suspend = (e: string, n = 26) =>
    q(
      "update enrollments set status = 'suspended', status_reason = '出國', status_changed_at = $2 where id = $1",
      [e, d(-n)],
    );
  /** 不經視窗直接改回正式（今天恢復），只用來測整批開帳 */
  const back = (e: string) =>
    q("update enrollments set status = 'active', status_changed_at = $2 where id = $1", [e, day]);
  const bill = async (
    e: string,
    period: string,
    { amount = 3000, paid = 0, discount = 0 } = {},
  ) => {
    const id = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       select $1, c.campus_id, e.student_id, $3, $3, $4
         from enrollments e join classes c on c.id = e.class_id where e.id = $2`,
      [ctx.orgId, e, d(-42), ctx.userId],
    );
    await q(
      "insert into invoice_items (invoice_id, type, enrollment_id, amount, billing_period_id) values ($1, 'tuition', $2, $3, $4)",
      [id, e, amount, period],
    );
    if (discount) {
      await q(
        "insert into invoice_items (invoice_id, type, enrollment_id, amount) values ($1, 'adjustment', $2, $3)",
        [id, e, -discount],
      );
    }
    if (paid) {
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
         values ($1, $2, 'payment', $3, $4, 'cash', $5)`,
        [ctx.orgId, id, paid, d(-40), ctx.userId],
      );
    }
    return id;
  };
  const total = async (invoice: string) =>
    Number(
      (
        await q<{ n: string }>('select sum(amount) as n from invoice_items where invoice_id = $1', [
          invoice,
        ])
      )[0]!.n,
    );
  const waivers = (e: string) =>
    q<{ amount: number; invoice_id: string | null; item: number | null }>(
      `select w.amount, w.invoice_id, ii.amount::int as item from session_waivers w
         join sessions s on s.id = w.session_id left join invoice_items ii on ii.id = w.adjustment_item_id
        where w.enrollment_id = $1 and w.source = 'suspension' order by s.session_date`,
      [e],
    );
  const amounts = async (e: string) => (await waivers(e)).map((w) => w.amount);
  const pauses = (e: string) =>
    q<{ resolution: string | null; resolution_note: string | null; ended: boolean }>(
      `select resolution::text, resolution_note, ended_at is not null as ended
         from enrollment_pauses where enrollment_id = $1 order by started_at`,
      [e],
    );
  const statusOf = async (e: string) =>
    (await q<{ s: string }>('select status::text as s from enrollments where id = $1', [e]))[0]!.s;
  const billsIn = (e: string, period: string) =>
    q<{ id: string; total: number }>(
      `select i.id, (select sum(amount) from invoice_items where invoice_id = i.id)::int as total
         from invoices i join invoice_items ii on ii.invoice_id = i.id and ii.type = 'tuition'
        where i.voided_at is null and ii.enrollment_id = $1 and ii.billing_period_id = $2`,
      [e, period],
    );
  /** 第二期已經開好、繳清：只看第一期 */
  const second = (e: string) => bill(e, fx.p2, { paid: 3000 });

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3455 契約：恢復停權')", []);
    const campus = (name: string) =>
      one('insert into campuses (org_id, name) values ($1, $2)', [ctx.orgId, name]);
    fx.campus = await campus('本校');
    fx.other = await campus('別校');
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    const calendar = await one("insert into billing_calendars (org_id, name) values ($1, '期繳')", [
      ctx.orgId,
    ]);
    const period = (name: string, from: number, to: number) =>
      one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, calendar, name, d(from), d(to)],
      );
    fx.p1 = await period('第一期', -42, -3);
    fx.p2 = await period('第二期', -2, 30);
    fx.p3 = await period('第三期', 31, 60);
    fx.template = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
       values ($1, '期繳', 'period', 3000, $2)`,
      [ctx.orgId, calendar],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  beforeEach(() => {
    ctx.permissions = PERMISSIONS;
    ctx.scope = null;
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    const db = await pool!.connect();
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    for (const sql of [
      'delete from session_waivers where org_id = $1',
      'delete from enrollment_pauses where org_id = $1',
      'delete from payment_records where org_id = $1',
      'delete from session_packs where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from schedule_changes where org_id = $1',
      'delete from attendance_records where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from events where org_id = $1',
      'delete from fee_templates where org_id = $1',
      'delete from billing_periods where org_id = $1',
      'delete from billing_calendars where org_id = $1',
      'delete from schedules where class_id in (select id from classes where org_id = $1)',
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

  /** 只留這位學生在正式，別的測試的報名先移開（整批開帳是整個機構一起開） */
  const alone = (klass: string) =>
    q("update enrollments set status = 'suspended' where org_id = $1 and class_id <> $2", [
      ctx.orgId,
      klass,
    ]);
  /** 第二期不在這組測試裡：已經開好繳清，昨天那堂當作來過 */
  const onlyFirst = async (opts?: Parameters<typeof setup>[0]) => {
    const made = await setup(opts);
    const p2 = await second(made.e);
    await present(made.second[0]!, made.student);
    return { ...made, p2 };
  };

  it('沒繳：列出錯過的日期、不列每堂金額；填少收 1,000 記到各堂，補開的只收恢復後的課', async () => {
    const { e } = await setup();
    const inv = await bill(e, fx.p1);
    await suspend(e, 26);
    const plan = await preview(e);
    expect(plan).toEqual({
      invoices: [{ id: inv, title: '第一期學費', total: 3000, paid: 0, max: 3000, dates: MISSED }],
      // 第二期沒開過 → 補開：4 堂錯過 1 堂
      unscheduled: [],
      newInvoices: [{ title: '第二期學費', amount: 2250, uncounted: null }],
      packRemaining: null,
      full: null,
      cancelledMeals: 0,
      pendingReports: 0,
    });
    // 試算不寫
    expect(await statusOf(e)).toBe('suspended');
    expect(await waivers(e)).toEqual([]);

    expect(await resume(e, [[inv, 1000]], 2250, '出國')).toMatchObject({
      status: 200,
      body: { data: { refundable: 0 } },
    });
    expect(await statusOf(e)).toBe('active');
    expect(await total(inv)).toBe(2000);
    // 補開的是一筆淨額，不寫減項、不寫「不收」
    const [opened] = await billsIn(e, fx.p2);
    expect(
      await q('select amount::int, note from invoice_items where invoice_id = $1', [opened!.id]),
    ).toEqual([{ amount: 2250, note: '停權沒上的 1 堂不收：3,000 × 3 ÷ 4 ＝ 2,250' }]);
    // 開在那班的分校（#3298）
    expect(
      await q(
        `select i.campus_id = c.campus_id as same from invoices i, enrollments e
           join classes c on c.id = e.class_id where i.id = $1 and e.id = $2`,
        [opened!.id, e],
      ),
    ).toEqual([{ same: true }]);
    expect(await waivers(e)).toEqual(
      MISSED.map(() => ({ amount: 250, invoice_id: inv, item: -1000 })),
    );
    expect(await pauses(e)).toEqual([
      { resolution: 'reduce', resolution_note: '出國', ended: true },
    ]);
  });

  it('除不盡：各堂加起來剛好是填的金額', async () => {
    const { e } = await onlyFirst();
    const inv = await bill(e, fx.p1);
    await suspend(e);
    expect((await resume(e, [[inv, 1001]])).status).toBe(200);
    expect((await amounts(e)).reduce((n, a) => n + a, 0)).toBe(1001);
    expect(await total(inv)).toBe(1999);
  });

  it.each([
    [0, 500, 0, 'reduce'],
    [1000, 3000, 1000, 'refund'],
    [1000, 500, 0, 'reduce'],
    [2000, 1000, 0, 'reduce'],
    [2000, 1500, 500, 'refund'],
    [3000, 700, 700, 'refund'],
    [0, null, 0, 'no_reduce'],
    [1000, null, 0, 'no_reduce'],
    [3000, null, 0, 'no_refund'],
  ] as const)(
    '繳了 %i、填 %s：可以退 %i，記成 %s',
    async (paid, amount, refundable, resolution) => {
      const { e } = await onlyFirst();
      const inv = await bill(e, fx.p1, { paid });
      await suspend(e);
      expect(await resume(e, [[inv, amount]])).toMatchObject({
        status: 200,
        body: { data: { refundable } },
      });
      expect(await total(inv)).toBe(3000 - (amount ?? 0));
      expect(await pauses(e)).toMatchObject([{ resolution }]);
      // 照收的每堂也留一列 0，之後不再問
      if (amount === null) expect(await amounts(e)).toEqual([0, 0, 0, 0]);
    },
  );

  it('兩張各填各的：一張照收、一張退；整段記成退', async () => {
    const { e } = await setup();
    const inv = await bill(e, fx.p1);
    const p2 = await second(e);
    await suspend(e);
    expect(
      (
        await resume(e, [
          [inv, null],
          [p2, 600],
        ])
      ).status,
    ).toBe(200);
    expect([await total(inv), await total(p2)]).toEqual([3000, 2400]);
    expect(await amounts(e)).toEqual([0, 0, 0, 0, 600]);
    expect(await pauses(e)).toMatchObject([{ resolution: 'refund' }]);
  });

  it('一張退、一張少收：整段記成退', async () => {
    const { e } = await setup();
    const paid = await bill(e, fx.p1, { paid: 3000 });
    const unpaid = await bill(e, fx.p2);
    await suspend(e);
    expect(
      await resume(e, [
        [paid, 700],
        [unpaid, 500],
      ]),
    ).toMatchObject({ status: 200, body: { data: { refundable: 700 } } });
    expect([await total(paid), await total(unpaid)]).toEqual([2300, 2500]);
    expect(await pauses(e)).toMatchObject([{ resolution: 'refund', ended: true }]);
  });

  it('沒有停權起訖紀錄（觸發器上線前就停權的）：不列堂、不問少收，照樣恢復，沒開的這期收整期', async () => {
    const { e } = await setup();
    const inv = await bill(e, fx.p1);
    await suspend(e);
    await q('delete from enrollment_pauses where enrollment_id = $1', [e]);
    expect(await preview(e)).toMatchObject({
      invoices: [],
      newInvoices: [{ title: '第二期學費', amount: 3000, uncounted: null }],
      cancelledMeals: 0,
    });
    expect(await resume(e, [], 3000, null)).toMatchObject({
      status: 200,
      body: { data: { refundable: 0 } },
    });
    expect(await statusOf(e)).toBe('active');
    expect(await total(inv)).toBe(3000);
    expect((await billsIn(e, fx.p2)).map((i) => i.total)).toEqual([3000]);
    expect([await pauses(e), await waivers(e)]).toEqual([[], []]);
  });

  /** 退費視窗的勾堂清單：每堂寫什麼、預設勾哪幾堂、能勾哪幾堂 */
  const marks = async (invoice: string, e: string) => {
    const res = await app.request(
      `/api/invoices/${invoice}/refund-options?enrollmentId=${e}`,
      {},
      env,
    );
    const body = (await res.json()) as Record<string, any>;
    expect(res.status, JSON.stringify(body)).toBe(200);
    const all = body['data'].sessions as any[];
    expect(all.length).toBeGreaterThan(0);
    const dates = (keep: (s: any) => boolean) => all.filter(keep).map((s) => s.date);
    return {
      marked: Object.fromEntries(all.filter((s) => s.mark).map((s) => [s.date, s.mark])),
      on: dates((s) => s.defaultOn),
      locked: dates((s) => !s.pickable),
    };
  };
  const all = (mark: string, days = MISSED) => Object.fromEntries(days.map((day) => [day, mark]));
  const cancelSession = async (id: string) => {
    await q("update sessions set status = 'cancelled' where id = $1", [id]);
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source)
       values ($1, $2, 'cancellation', 'single')`,
      [ctx.orgId, id],
    );
  };

  describe('退費勾堂清單的停權堂（#3455 issuecomment-8107958875 的表）', () => {
    /** 第一期開好、停權中 */
    const paused = async (opts: Parameters<typeof bill>[2] = { paid: 3000 }) => {
      const made = await onlyFirst();
      const inv = await bill(made.e, fx.p1, opts);
      await suspend(made.e);
      return { ...made, inv };
    };

    it('還沒決定、也沒少收過：停權沒來、預設勾；停權前上過的沒有字', async () => {
      const { e, inv } = await paused();
      expect(await marks(inv, e)).toEqual({ marked: all('suspended'), on: MISSED, locked: [] });
    });

    it('大於 0 的紀錄：已不收、不能勾；停權又停課也一樣', async () => {
      const { e, inv, first } = await paused();
      await cancelSession(first[4]!);
      expect((await resume(e, [[inv, 700]])).status).toBe(200);
      expect(await marks(inv, e)).toEqual({ marked: all('waived'), on: [], locked: MISSED });
    });

    it('0 元紀錄：之前決定不退、不能勾；停課的也是', async () => {
      const { e, inv, first } = await paused();
      await cancelSession(first[4]!);
      expect((await resume(e, [[inv, null]])).status).toBe(200);
      expect(await marks(inv, e)).toEqual({ marked: all('kept'), on: [], locked: MISSED });
    });

    it('補收過：已補收、不能勾；不是停權的堂也一樣', async () => {
      const { e, inv, first } = await paused({});
      expect((await resume(e, [[inv, 700]])).status).toBe(200);
      const cut = await send(`/api/invoices/${inv}/refunds`, {
        reason: 'sessions',
        sessionIds: [first[0]],
        amount: 100,
        method: 'cash',
        note: '契約',
        expected: { total: 2300, netPaid: 0 },
      });
      expect(cut.status, JSON.stringify(cut.body)).toBe(201);
      const recharged = await send(`/api/invoices/${inv}/recharges`, {
        enrollmentId: e,
        sessionIds: [first[0], first[4]],
        note: '契約',
      });
      expect(recharged.status, JSON.stringify(recharged.body)).toBeLessThan(300);
      const before = d(FIRST[0]!);
      expect(await marks(inv, e)).toEqual({
        marked: { ...all('waived'), [before]: 'recharged', [MISSED[0]!]: 'recharged' },
        on: [],
        locked: [before, ...MISSED],
      });
    });

    it('停課、沒有紀錄：到停課名單改、不能勾', async () => {
      const { e, inv, first } = await paused();
      await cancelSession(first[4]!);
      expect(await marks(inv, e)).toEqual({
        marked: { ...all('suspended'), [MISSED[0]!]: 'class_cancel' },
        on: MISSED.slice(1),
        locked: [MISSED[0]],
      });
    });

    it('還停著、還沒下課的堂：不勾、沒有字', async () => {
      const { e } = await setup();
      const p2 = await second(e);
      await suspend(e);
      expect(await marks(p2, e)).toEqual({
        marked: all('suspended', [d(-1)]),
        on: [d(-1)],
        locked: [],
      });
    });

    it('決定過、沒有紀錄：寫先看帳單明細、不勾', async () => {
      const { e, inv } = await paused({ discount: 3000 });
      expect((await resume(e, [], 0, null)).status).toBe(200);
      expect(await marks(inv, e)).toEqual({ marked: all('handled'), on: [], locked: [] });
    });

    it('少收過但沒勾哪幾堂：停權沒來、不預設勾', async () => {
      const { e, inv } = await paused({});
      const cut = await send(`/api/invoices/${inv}/refunds`, {
        reason: 'sessions',
        amount: 500,
        method: 'cash',
        note: '契約',
        expected: { total: 3000, netPaid: 0 },
      });
      expect(cut.status, JSON.stringify(cut.body)).toBe(201);
      expect(await marks(inv, e)).toEqual({ marked: all('suspended'), on: [], locked: [] });
    });

    it('收班時系統寫的 0 元、班又重開：當作沒有，照停權沒來走，勾了也退得成', async () => {
      const { e, inv, first, klass } = await paused({});
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id)
         select $1, $2, unnest($3::uuid[]), 'class_end', 0, $4`,
        [ctx.orgId, e, [first[0], first[4]], inv],
      );
      // 班還結束著：那堂是「收班取消」，不能勾、不另外寫字
      const ending = await one(
        `insert into class_end_runs (org_id, class_id, end_date, created_by)
         values ($1, $2, $3, $4)`,
        [ctx.orgId, klass, d(-25), ctx.userId],
      );
      await q("update sessions set status = 'cancelled', class_end_run_id = $2 where id = $1", [
        first[4],
        ending,
      ]);
      await q('update classes set end_date = $2 where id = $1', [klass, d(-25)]);
      const ended = await marks(inv, e);
      expect(ended.marked[MISSED[0]!]).toBeUndefined();
      expect(ended.locked).toContain(MISSED[0]);
      // 重開
      await q('update classes set end_date = null where id = $1', [klass]);
      await q("update sessions set status = 'scheduled' where id = $1", [first[4]]);
      expect(await marks(inv, e)).toEqual({ marked: all('suspended'), on: MISSED, locked: [] });
      const cut = await send(`/api/invoices/${inv}/refunds`, {
        reason: 'sessions',
        sessionIds: [first[4]],
        amount: 100,
        method: 'cash',
        note: '契約',
        expected: { total: 3000, netPaid: 0 },
      });
      expect(cut.status, JSON.stringify(cut.body)).toBe(201);
      expect(await marks(inv, e)).toEqual({
        marked: { ...all('suspended'), [MISSED[0]!]: 'waived' },
        on: [],
        locked: [MISSED[0]],
      });
    });

    it.each([
      ['停權時決定照收', 'suspension', false, 'SESSION_NOT_PICKABLE'],
      ['退費後補收', 'refund', true, 'SESSION_NOT_PICKABLE'],
      ['停課名單寫的', 'class_cancel', false, 'SESSION_CLASS_CANCEL'],
    ] as const)(
      '別種 0 元（%s）退費不能蓋掉：擋下來、什麼都不寫',
      async (_n, source, again, code) => {
        const { e, inv, first } = await paused({});
        await q(
          `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id, recharged_at)
         values ($1, $2, $3, $4::waiver_source, 0, $5, case when $6 then now() end)`,
          [ctx.orgId, e, first[4], source, inv, again],
        );
        const row = () => q('select * from session_waivers where enrollment_id = $1', [e]);
        const before = await row();
        expect(
          await send(`/api/invoices/${inv}/refunds`, {
            reason: 'sessions',
            sessionIds: [first[4]],
            amount: 100,
            method: 'cash',
            note: '契約',
            expected: { total: 3000, netPaid: 0 },
          }),
        ).toMatchObject({ status: 409, body: { code } });
        expect(await row()).toEqual(before);
        expect(await total(inv)).toBe(3000);
      },
    );

    it('收班退過、後來補收、班又重開：照停權沒來標、可以勾；退了就清掉補收的記號', async () => {
      const { e, inv, first } = await paused({});
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id, recharged_at, recharged_by)
         values ($1, $2, $3, 'class_end', 0, $4, now(), $5)`,
        [ctx.orgId, e, first[4], inv, ctx.userId],
      );
      expect(await marks(inv, e)).toEqual({ marked: all('suspended'), on: MISSED, locked: [] });
      const cut = await send(`/api/invoices/${inv}/refunds`, {
        reason: 'sessions',
        sessionIds: [first[4]],
        amount: 100,
        method: 'cash',
        note: '契約',
        expected: { total: 3000, netPaid: 0 },
      });
      expect(cut.status, JSON.stringify(cut.body)).toBe(201);
      expect(
        await q(
          `select source::text, amount, recharged_at, recharged_by from session_waivers where enrollment_id = $1`,
          [e],
        ),
      ).toEqual([{ source: 'refund', amount: 100, recharged_at: null, recharged_by: null }]);
    });

    it('收班的 0 元、有人決定過照收：之前決定不退、不能勾', async () => {
      const { e, inv, first } = await paused({});
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id, decided_at)
         values ($1, $2, $3, 'class_end', 0, $4, now())`,
        [ctx.orgId, e, first[4], inv],
      );
      expect(await marks(inv, e)).toEqual({
        marked: { ...all('suspended'), [MISSED[0]!]: 'kept' },
        on: MISSED.slice(1),
        locked: [MISSED[0]],
      });
    });

    it.each([
      ['停權時決定照收', 'suspension', 0],
      ['收班記的、金額大於 0', 'class_end', 100],
    ] as const)(
      '勾完、還沒寫之前那堂被別人先記了（%s）：整筆退回，不蓋掉',
      async (_n, source, amount) => {
        const { e, inv, first } = await paused({});
        const row = () =>
          q('select source::text, amount from session_waivers where enrollment_id = $1', [e]);
        const other = await pool!.connect();
        try {
          await other.query('BEGIN');
          const { rows } = await other.query('select pg_backend_pid() as pid');
          await other.query(
            `insert into session_waivers (org_id, enrollment_id, session_id, source, amount)
             values ($1, $2, $3, $4::waiver_source, $5)`,
            [ctx.orgId, e, first[4], source, amount],
          );
          const refund = send(`/api/invoices/${inv}/refunds`, {
            reason: 'sessions',
            sessionIds: [first[4]],
            amount: 100,
            method: 'cash',
            note: '契約',
            expected: { total: 3000, netPaid: 0 },
          });
          // 退費已經算完、正在等這條連線放鎖，才提交
          await vi.waitFor(
            async () =>
              expect(
                await q(
                  'select 1 from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))',
                  [rows[0].pid],
                ),
              ).toHaveLength(1),
            { timeout: 10_000, interval: 50 },
          );
          await other.query('COMMIT');
          expect((await refund).status).toBe(500);
        } finally {
          await other.query('ROLLBACK');
          other.release();
        }
        expect(await row()).toEqual([{ source, amount }]);
        expect(await total(inv)).toBe(3000);
      },
    );

    it('沒有停權起訖紀錄：不標，也不出錯', async () => {
      const { e, inv } = await paused();
      await q('delete from enrollment_pauses where enrollment_id = $1', [e]);
      expect(await marks(inv, e)).toEqual({ marked: {}, on: [], locked: [] });
    });

    describe('開帳時已扣', () => {
      const reasonless = { marked: {}, on: [], locked: [] };
      const deductedIn = async (invoice: string) =>
        (
          await q<{ ids: string[] | null }>(
            "select suspended_session_ids as ids from invoice_items where invoice_id = $1 and type = 'tuition' and suspended_session_ids is not null",
            [invoice],
          )
        )[0]?.ids ?? null;

      it('決定過、還沒決定都寫已扣、不預設勾；開帳後又停權的才預設勾', async () => {
        const decided = await onlyFirst();
        await suspend(decided.e);
        expect((await resume(decided.e, [], 1500)).status).toBe(200);
        const [a] = await billsIn(decided.e, fx.p1);
        expect(await marks(a!.id, decided.e)).toEqual({ ...reasonless, marked: all('deducted') });

        const { e, klass, first } = await onlyFirst();
        await suspend(e);
        await back(e);
        await q('update enrollment_pauses set ended_at = $2 where enrollment_id = $1', [
          e,
          `${d(-18)}T00:00:00+08:00`,
        ]);
        await alone(klass);
        await billRun(fx.p1);
        const [b] = await billsIn(e, fx.p1);
        expect(b!.total).toBe(2250);
        expect((await deductedIn(b!.id))!.sort()).toEqual(first.slice(4, 6).sort());
        expect(await pauses(e)).toMatchObject([{ resolution: null }]);
        const two = all('deducted', MISSED.slice(0, 2));
        expect(await marks(b!.id, e)).toEqual({ ...reasonless, marked: two });

        await suspend(e, 17);
        expect(await marks(b!.id, e)).toEqual({
          marked: { ...two, ...all('suspended', MISSED.slice(2)) },
          on: MISSED.slice(2),
          locked: [],
        });
        // 恢復視窗也只問沒扣過的
        expect((await preview(e)).invoices).toMatchObject([{ id: b!.id, dates: MISSED.slice(2) }]);
      });

      it('還沒排課、照原價開，之後補排課：不寫已扣，恢復視窗照樣要問', async () => {
        const { e, klass, first } = await onlyFirst();
        const gone = first.slice();
        await q(
          'delete from attendance_records where event_id in (select event_id from sessions where id = any($1::uuid[]))',
          [gone],
        );
        await q('delete from sessions where id = any($1::uuid[])', [gone]);
        await session(klass, d(-43)); // 這期之前就開課了（#3529）
        await suspend(e);
        await back(e);
        await alone(klass);
        await billRun(fx.p1);
        const [inv] = await billsIn(e, fx.p1);
        expect(inv!.total).toBe(3000);
        expect(await deductedIn(inv!.id)).toBeNull();
        await session(klass, MISSED[0]!);
        expect(await marks(inv!.id, e)).toEqual({
          marked: all('suspended', [MISSED[0]!]),
          on: [MISSED[0]],
          locked: [],
        });
        await suspend(e, 1);
        expect((await preview(e)).invoices).toMatchObject([{ id: inv!.id, dates: [MISSED[0]] }]);
      });

      it('扣 3 堂、第 4 堂有補課；之後補課取消：只有原本 3 堂寫已扣', async () => {
        const { e, klass, first } = await onlyFirst();
        await cancelSession(first[4]!);
        const makeup = await session(klass, d(3), 'scheduled', first[4]);
        await suspend(e);
        await back(e);
        await alone(klass);
        await billRun(fx.p1);
        const [inv] = await billsIn(e, fx.p1);
        expect((await deductedIn(inv!.id))!.sort()).toEqual(first.slice(5).sort());
        await cancelSession(makeup);
        const seen = await marks(inv!.id, e);
        expect(Object.keys(seen.marked).filter((k) => seen.marked[k] === 'deducted')).toEqual(
          MISSED.slice(1),
        );
        expect(Object.values(seen.marked)).toContain('class_cancel');
      });

      it.each([
        ['按天計價', 'days', d(-42), 4],
        ['插班加停權', 'sessions', d(-30), 4],
      ] as const)('%s：記下的堂跟算式的堂數一致', async (_name, basis, from, n) => {
        const { e, klass, first } = await onlyFirst();
        await q('update enrollments set effective_from = $2 where id = $1', [e, from]);
        await q('update organizations set proration_basis = $2 where id = $1', [ctx.orgId, basis]);
        try {
          await suspend(e);
          await back(e);
          await alone(klass);
          await billRun(fx.p1);
        } finally {
          await q("update organizations set proration_basis = 'sessions' where id = $1", [
            ctx.orgId,
          ]);
        }
        const [inv] = await billsIn(e, fx.p1);
        expect((await deductedIn(inv!.id))!.sort()).toEqual(first.slice(-n).sort());
        expect(
          await q("select note from invoice_items where invoice_id = $1 and type = 'tuition'", [
            inv!.id,
          ]),
        ).toEqual([{ note: expect.stringContaining(`停權沒上的 ${n} 堂不收`) }]);
      });
    });
  });

  describe('停權的人後來退班（#3477 的退班視窗）', () => {
    const at = (e: string) => ({
      orgId: ctx.orgId,
      enrollmentId: e,
      today: day,
      now: '23:00',
      lastDay: d(-29),
    });
    const quit = async (e: string, waive: number) => {
      const res = await planSettlement(pool!, at(e));
      if (!res.ok) throw new Error(res.reason);
      const [bill] = res.plan.invoices;
      const done = await withdrawWithSettlement(pool!, {
        ...at(e),
        userId: ctx.userId,
        reason: '搬家',
        invoices: [
          {
            id: bill!.id,
            waive,
            total: bill!.amount + bill!.othersAmount,
            netPaid: bill!.netPaid,
          },
        ],
        unbilled: [],
        keepNote: '契約',
        cancelMeals: [],
      });
      expect(done).toMatchObject({ ok: true });
      return bill!;
    };
    const written = (e: string) =>
      q(
        `select w.session_id, w.source::text as source, w.amount from session_waivers w
           join sessions s on s.id = w.session_id where w.enrollment_id = $1 order by s.session_date`,
        [e],
      );

    it('收班時系統寫的 0 元還佔著那堂：照樣記到那堂、蓋掉', async () => {
      const { e, first } = await setup();
      const inv = await bill(e, fx.p1);
      await suspend(e);
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id)
         values ($1, $2, $3, 'class_end', 0, $4)`,
        [ctx.orgId, e, first[4], inv],
      );
      expect(await quit(e, 1000)).toMatchObject({ laterSessions: 4 });
      expect(await written(e)).toEqual(
        first.slice(4).map((id) => ({ session_id: id, source: 'withdrawal', amount: 250 })),
      );
      expect(await total(inv)).toBe(2000);
    });

    it('開帳時已扣的兩堂：不算在共幾堂裡，少收也不記到那兩堂', async () => {
      const { e, klass, first } = await setup();
      await suspend(e);
      await back(e);
      await q('update enrollment_pauses set ended_at = $2 where enrollment_id = $1', [
        e,
        `${d(-18)}T00:00:00+08:00`,
      ]);
      await alone(klass);
      await billRun(fx.p1);
      expect(await quit(e, 750)).toMatchObject({
        amount: 2250,
        usage: { used: 4, total: 6, unit: 'session' },
        laterSessions: 2,
      });
      expect(await written(e)).toEqual(
        first.slice(6).map((id) => ({ session_id: id, source: 'withdrawal', amount: 375 })),
      );
    });
  });

  describe('退班視窗分開寫停權沒來的堂（#3580）', () => {
    /** 退班試算，照畫面拿到的那份 */
    const quote = async (e: string, lastDay = d(-3)) => {
      const res = await app.request(`/api/enrollments/${e}/withdrawal?lastDay=${lastDay}`, {}, env);
      const body = (await res.json()) as Record<string, any>;
      expect(res.status, JSON.stringify(body)).toBe(200);
      return body['data'];
    };
    const quit = (
      e: string,
      plan: Record<string, any>,
      waive: number | null,
      unbilled: number[] = [],
    ) =>
      send(`/api/enrollments/${e}/withdrawal`, {
        lastDay: plan['lastDay'],
        reason: '搬家',
        invoices: plan['invoices'].map((i: any) => ({
          id: i.id,
          waive,
          total: i.amount + i.othersAmount,
          netPaid: i.netPaid,
        })),
        unbilled: plan['unbilled'].map((u: any, n: number) => ({
          periodMonth: u.periodMonth,
          billingPeriodId: u.billingPeriodId,
          amount: unbilled[n],
        })),
        keepNote: '契約',
        cancelMeals: [],
      });
    const usage = (used: number, total: number, suspended = 0, handled = 0, unit = 'session') => ({
      used,
      total,
      unit,
      suspended,
      handled,
    });
    const byDays = async (fn: () => Promise<void>) => {
      const set = (basis: string) =>
        q('update organizations set proration_basis = $2 where id = $1', [ctx.orgId, basis]);
      await set('days');
      try {
        await fn();
      } finally {
        await set('sessions');
      }
    };

    it('先開帳後停權：上了 4、停權沒來 4、共 8；少收存得進去，不寫「不收」紀錄', async () => {
      const { e } = await setup();
      const inv = await bill(e, fx.p1, { paid: 3000 });
      await suspend(e);
      const plan = await quote(e);
      expect(plan.invoices).toMatchObject([{ usage: usage(4, 8, 4), laterSessions: 0 }]);
      expect((await quit(e, plan, 1200)).status).toBe(200);
      expect(await total(inv)).toBe(1800);
      expect(await q('select 1 from session_waivers where enrollment_id = $1', [e])).toHaveLength(
        0,
      );
    });

    it('照收：帳單不變，要寫原因', async () => {
      const { e } = await setup();
      const inv = await bill(e, fx.p1);
      await suspend(e);
      const plan = await quote(e);
      expect((await quit(e, plan, null)).status).toBe(200);
      expect(await total(inv)).toBe(3000);
      expect(await q('select note from refund_actions where enrollment_id = $1', [e])).toEqual([
        { note: '契約' },
      ]);
    });

    it('按天計價：天數不動，停權沒來的另外寫，可以少收', async () => {
      await byDays(async () => {
        const { e } = await setup();
        const inv = await bill(e, fx.p1);
        await suspend(e);
        const plan = await quote(e);
        expect(plan.invoices[0].usage).toMatchObject({ unit: 'day', suspended: 4, handled: 0 });
        expect(plan.invoices[0].usage.used).toBe(plan.invoices[0].usage.total);
        expect((await quit(e, plan, 500)).status).toBe(200);
        expect(await total(inv)).toBe(2500);
      });
    });

    it.each([
      ['照收', null, 3000],
      ['少收 1,000', 1000, 2000],
    ] as const)('恢復時選過%s再退班：寫之前處理過，不再問', async (_n, amount, left) => {
      const { e } = await onlyFirst();
      const inv = await bill(e, fx.p1);
      await suspend(e);
      expect((await resume(e, [[inv, amount]])).status).toBe(200);
      const plan = await quote(e, day);
      const mine = plan.invoices.find((i: any) => i.id === inv);
      expect(mine).toMatchObject({ usage: usage(8, 8, 0, 4), laterSessions: 0 });
      // 沒有可少收的：填了會擋
      const sent = await send(`/api/enrollments/${e}/withdrawal`, {
        lastDay: day,
        reason: '搬家',
        invoices: plan.invoices.map((i: any) => ({
          id: i.id,
          waive: i.id === inv ? 100 : null,
          total: i.amount + i.othersAmount,
          netPaid: i.netPaid,
        })),
        unbilled: [],
        keepNote: '契約',
        cancelMeals: [],
      });
      expect(sent.status).toBe(400);
      expect(await total(inv)).toBe(left);
    });

    it('停權期間有一堂真的來：算上過；沒停過、繳費前沒來的不算停權', async () => {
      const { e, first, student } = await setup();
      await bill(e, fx.p1);
      expect((await quote(e)).invoices[0].usage).toEqual(usage(8, 8));
      // 繳費前那段不算停權
      await q(
        `insert into enrollment_pauses (org_id, enrollment_id, kind, started_at, ended_at)
         values ($1, $2, 'unpaid', $3, $4)`,
        [ctx.orgId, e, `${d(-42)}T00:00:00+08:00`, `${d(-30)}T00:00:00+08:00`],
      );
      expect((await quote(e)).invoices[0].usage).toEqual(usage(8, 8));
      await suspend(e);
      await present(first[5]!, student);
      expect((await quote(e)).invoices[0].usage).toEqual(usage(5, 8, 3));
    });

    it('還沒開帳：上了 4、停權沒來 4、共 8；開的單記下那 4 堂，退費不預設勾', async () => {
      const { e, first } = await setup();
      await suspend(e);
      const plan = await quote(e);
      expect(plan.unbilled).toEqual([
        {
          periodMonth: null,
          billingPeriodId: fx.p1,
          periodName: '第一期',
          usage: usage(4, 8, 4),
          billedSessions: 8,
        },
      ]);
      expect(plan.pausedPeriods).toEqual([]);
      expect((await quit(e, plan, null, [1500])).status).toBe(200);
      const [opened] = await billsIn(e, fx.p1);
      const [item] = await q<{ ids: string[]; billed: number }>(
        `select suspended_session_ids as ids, billed_sessions as billed from invoice_items
          where invoice_id = $1`,
        [opened!.id],
      );
      expect([...item!.ids].sort()).toEqual(first.slice(4).sort());
      expect(item!.billed).toBe(8);
      const seen = await marks(opened!.id, e);
      expect(Object.keys(seen.marked).filter((k) => seen.marked[k] === 'deducted')).toEqual(MISSED);
      expect(seen.on.filter((date: string) => MISSED.includes(date))).toEqual([]);
    });

    it('插班加停權：共幾堂用整班的 8 堂，跟整批開帳同一個分母', async () => {
      const { e } = await setup();
      await q('update enrollments set effective_from = $2 where id = $1', [e, d(-30)]);
      await suspend(e);
      expect((await quote(e)).unbilled[0]).toMatchObject({
        usage: usage(1, 8, 4),
        billedSessions: 5,
      });
    });

    it('按天、插班：已開帳的分母只算他那段（錢折過了），還沒開帳的是班這期本來有上的天數', async () => {
      await byDays(async () => {
        const { e } = await setup();
        await q('update enrollments set effective_from = $2 where id = $1', [e, d(-30)]);
        expect((await quote(e)).unbilled[0].usage).toEqual(usage(28, 40, 0, 0, 'day'));
        await bill(e, fx.p1);
        const after = await quote(e);
        expect(after.unbilled).toEqual([]);
        expect(after.invoices[0].usage).toEqual(usage(28, 28, 0, 0, 'day'));
      });
    });

    it('按天計價加停權：天數跟整批開帳同一組，另外寫停權沒來幾堂', async () => {
      await byDays(async () => {
        const { e } = await setup();
        await q('update enrollments set effective_from = $2 where id = $1', [e, d(-30)]);
        await suspend(e);
        // 這期 40 天；他從 30 天前讀到期末＝28 天
        expect((await quote(e)).unbilled[0]).toMatchObject({ usage: usage(28, 40, 4, 0, 'day') });
      });
    });

    it('後面的課還沒產生、有固定課表：共幾堂照課表數進去', async () => {
      const { e, klass } = await setup();
      await q('update classes set sessions_through = $2 where id = $1', [klass, d(-12)]);
      await q('delete from sessions where class_id = $1 and session_date > $2', [klass, d(-12)]);
      // 每週一堂：這期剩下的只有 5 天前那堂
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
         values ($1, extract(isodow from $2::date), '10:00', '11:00', $3)`,
        [klass, d(-5), d(-42)],
      );
      await suspend(e);
      expect((await quote(e, d(-10))).unbilled[0]).toMatchObject({ usage: usage(4, 9, 4) });
    });

    it('後面的課還沒排：寫上了幾堂，共幾堂是 0（看不出）', async () => {
      const { e, klass } = await setup();
      await q('update classes set sessions_through = $2 where id = $1', [klass, d(-12)]);
      await q('delete from sessions where class_id = $1 and session_date > $2', [klass, d(-12)]);
      await suspend(e);
      expect((await quote(e)).unbilled[0]).toMatchObject({ usage: usage(4, 0, 4) });
    });

    it('整期都停權：不開單，回一行是哪一期；只停一部分的那期照列', async () => {
      const { e } = await setup();
      await suspend(e);
      const plan = await quote(e, day);
      expect(plan.unbilled.map((u: any) => u.periodName)).toEqual(['第一期']);
      expect(plan.pausedPeriods).toEqual([
        { periodMonth: null, billingPeriodId: fx.p2, periodName: '第二期' },
      ]);
      expect((await quit(e, plan, null, [1500])).status).toBe(200);
      expect(await billsIn(e, fx.p2)).toEqual([]);
    });
  });

  describe('擋下來的什麼都不寫', () => {
    const ready = async (opts: Parameters<typeof bill>[2] = {}) => {
      const made = await onlyFirst();
      const inv = await bill(made.e, fx.p1, opts);
      await suspend(made.e);
      return { ...made, inv };
    };
    const untouched = async (e: string) => {
      expect(await statusOf(e)).toBe('suspended');
      expect(await waivers(e)).toEqual([]);
    };

    it('少收、照收都要寫原因', async () => {
      const { e, inv } = await ready();
      for (const amount of [500, null]) {
        expect(await resume(e, [[inv, amount]], 0, '  ')).toMatchObject({
          status: 400,
          body: { code: 'NOTE_REQUIRED' },
        });
      }
      await untouched(e);
    });

    it('0、負數、小數不收；超過這班剩下的學費 400，剛好可以', async () => {
      const { e, inv } = await ready({ discount: 600 });
      expect((await preview(e)).invoices).toMatchObject([{ total: 2400, max: 2400 }]);
      for (const amount of [0, -100, 1.5]) {
        expect((await resume(e, [[inv, amount]])).status).toBe(400);
      }
      expect(await resume(e, [[inv, 2401]])).toMatchObject({
        status: 400,
        body: { code: 'RESUME_TOO_MUCH' },
      });
      await untouched(e);
      expect((await resume(e, [[inv, 2400]])).status).toBe(200);
      expect(await total(inv)).toBe(0);
    });

    it('同一張還有教材：上限只算這班的學費', async () => {
      const { e, inv } = await ready();
      await q(
        "insert into invoice_items (invoice_id, type, enrollment_id, amount) values ($1, 'misc', $2, 500)",
        [inv, e],
      );
      expect((await preview(e)).invoices).toMatchObject([{ total: 3500, max: 3000 }]);
    });

    it('應收、已繳、錯過的課、補開金額跟畫面不同，或少填一張 → 409', async () => {
      const { e, inv } = await ready({ paid: 2000 });
      for (const res of [
        await resume(e, [[inv, 500, { total: 2900 }]]),
        await resume(e, [[inv, 500, { paid: 0 }]]),
        await resume(e, [[inv, 500, { dates: MISSED.slice(1) }]]),
        await resume(e, []),
        await resume(e, [[inv, 500]], 750),
      ]) {
        expect(res).toMatchObject({ status: 409, body: { code: 'RESUME_CHANGED' } });
      }
      await untouched(e);
      expect(await total(inv)).toBe(3000);
    });

    it('兩個人同時恢復：一個成功、只減一次', async () => {
      const { e, inv } = await ready({ paid: 2000 });
      const seen = { total: 3000, paid: 2000, dates: MISSED };
      const both = await Promise.all(
        [1, 2].map(() =>
          send(`/api/enrollments/${e}/resume`, {
            invoices: [{ id: inv, amount: 1500, ...seen }],
            newInvoicesTotal: 0,
            note: '契約',
          }),
        ),
      );
      expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
      expect(await total(inv)).toBe(1500);
    });
  });

  it('這班已經沒有學費可以少收（之前全部減掉了、免費生）：不問，也不寫「照收」', async () => {
    const { e } = await onlyFirst();
    await bill(e, fx.p1, { discount: 3000 });
    await suspend(e);
    expect((await preview(e)).invoices).toEqual([]);
    expect((await resume(e, [], 0, null)).status).toBe(200);
    expect(await waivers(e)).toEqual([]);
    expect(await pauses(e)).toMatchObject([{ resolution: 'no_reduce' }]);
  });

  it('哪些堂算錯過：來過的、問過的、恢復後才補課的不列；停課沒補的、請假的要列', async () => {
    const { e, klass, first, student } = await onlyFirst();
    const inv = await bill(e, fx.p1);
    await suspend(e);
    const [came, off, moved, asked] = first.slice(4) as [string, string, string, string];
    await present(came, student);
    const cancel = async (id: string) => {
      await q("update sessions set status = 'cancelled' where id = $1", [id]);
      await q(
        `insert into schedule_changes (org_id, session_id, change_type, operation_source)
         values ($1, $2, 'cancellation', 'single')`,
        [ctx.orgId, id],
      );
    };
    await cancel(off);
    await cancel(moved);
    await session(klass, d(3), 'scheduled', moved);
    // 停權前就停掉、停權中才補的那堂：看補課那天，他請假
    await cancel(first[3]!);
    await q(
      'delete from attendance_records where event_id = (select event_id from sessions where id = $1)',
      [first[3]],
    );
    const makeup = await session(klass, d(-9), 'scheduled', first[3]);
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       select $1, event_id, $3, 'on_leave', 'admin' from sessions where id = $2`,
      [ctx.orgId, makeup, student],
    );
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id)
       values ($1, $2, $3, 'class_cancel', 0, $4)`,
      [ctx.orgId, e, asked, inv],
    );
    expect((await preview(e)).invoices[0].dates).toEqual([MISSED[1], d(-9)]);
  });

  it('收班留下的列：系統寫的 0 元（含補收過）照問、恢復時蓋掉；決定過的、金額大於 0 的不問也不動', async () => {
    const { e, first } = await onlyFirst();
    const inv = await bill(e, fx.p1);
    await suspend(e);
    const [system, recharged, decided, waived] = first.slice(4) as string[];
    await q(
      `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, recharged_at, decided_at)
       select $1, $2, r.id, 'class_end', r.amount, r.recharged_at, r.decided_at
         from (values ($3::uuid, 0, null::timestamptz, null::timestamptz), ($4, 0, now(), null),
                      ($5, 0, null, now()), ($6, 100, null, null)) as r(id, amount, recharged_at, decided_at)`,
      [ctx.orgId, e, system, recharged, decided, waived],
    );
    expect((await preview(e)).invoices[0].dates).toEqual(MISSED.slice(0, 2));
    expect((await resume(e, [[inv, 500]])).status).toBe(200);
    expect(
      await q(
        `select w.source::text, w.amount, w.recharged_at is not null as recharged from session_waivers w
           join sessions s on s.id = w.session_id where w.enrollment_id = $1 order by s.session_date`,
        [e],
      ),
    ).toEqual([
      { source: 'suspension', amount: 250, recharged: false },
      { source: 'suspension', amount: 250, recharged: false },
      { source: 'class_end', amount: 0, recharged: false },
      { source: 'class_end', amount: 100, recharged: false },
    ]);
  });

  it('停權那天、恢復那天早晚各一堂：看下課時刻', async () => {
    const { e, klass } = await onlyFirst();
    const evening = (n: number) => session(klass, d(n), 'scheduled', undefined, '19:00', '20:00');
    await evening(-24);
    await evening(-16);
    await bill(e, fx.p1);
    // -24 下午 3 點停權 → 早上那堂上過（照收）、晚上那堂不收；-16 下午 3 點恢復則相反
    await suspend(e, 24);
    await q(
      `update enrollment_pauses set started_at = $2::timestamptz, ended_at = $3::timestamptz
        where enrollment_id = $1`,
      [e, `${d(-24)}T15:00:00+08:00`, `${d(-16)}T15:00:00+08:00`],
    );
    // 已經恢復、還沒決定的那段，下次停權恢復時一起問
    await back(e);
    await suspend(e, 0);
    expect((await preview(e)).invoices[0].dates).toEqual([d(-24), d(-20), d(-16)]);
  });

  it('課上到一半停權、恢復：看下課時刻，停權那堂要列、恢復那堂不列', async () => {
    const { e, klass } = await onlyFirst();
    const afternoon = (n: number) => session(klass, d(n), 'scheduled', undefined, '14:00', '16:00');
    await afternoon(-24);
    await afternoon(-16);
    await bill(e, fx.p1);
    await suspend(e, 24);
    await q(
      `update enrollment_pauses set started_at = $2::timestamptz, ended_at = $3::timestamptz
        where enrollment_id = $1`,
      [e, `${d(-24)}T15:00:00+08:00`, `${d(-16)}T15:00:00+08:00`],
    );
    await back(e);
    await suspend(e, 0);
    expect((await preview(e)).invoices[0].dates).toEqual([d(-24), d(-20), d(-16)]);
  });

  it('繳費前沒來的堂不算停權錯過', async () => {
    const { e, first } = await onlyFirst();
    await bill(e, fx.p1);
    await q(
      'delete from attendance_records where event_id = (select event_id from sessions where id = $1)',
      [first[0]],
    );
    await q(
      "insert into enrollment_pauses (org_id, enrollment_id, kind, ended_at) values ($1, $2, 'unpaid', $3)",
      [ctx.orgId, e, `${d(-40)}T00:00:00+08:00`],
    );
    await suspend(e);
    expect((await preview(e)).invoices[0].dates).toEqual(MISSED);
  });

  it('兩班同一張、整張有大折扣：最多少收到帳單 0 元', async () => {
    const { e } = await onlyFirst();
    const sibling = await setup();
    const inv = await bill(e, fx.p1);
    await q(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount)
       values ($1, 'tuition', $2, 1000), ($1, 'adjustment', null, -3500)`,
      [inv, sibling.e],
    );
    await suspend(e);
    expect((await preview(e)).invoices).toMatchObject([{ total: 500, max: 500 }]);
    expect(await resume(e, [[inv, 501]])).toMatchObject({
      status: 400,
      body: { code: 'RESUME_TOO_MUCH' },
    });
    expect(await total(inv)).toBe(500);
  });

  it('兩段都還沒決定：一次列出、一次寫完；決定過的那段之後不再列', async () => {
    const { e, first, student } = await onlyFirst();
    const inv = await bill(e, fx.p1);
    await present(first[6]!, student); // 停權中還是來了
    await suspend(e, 26); // 錯過 -24
    await q("update enrollments set status = 'active', status_changed_at = $2 where id = $1", [
      e,
      d(-22),
    ]);
    await suspend(e, 18); // -20 在班上；-16 有來；錯過 -12
    expect((await preview(e)).invoices[0].dates).toEqual([MISSED[0], MISSED[3]]);
    expect((await resume(e, [[inv, 750]])).status).toBe(200);
    expect(await pauses(e)).toMatchObject([{ resolution: 'reduce' }, { resolution: 'reduce' }]);
    // 決定完才把那堂更正成沒來：那段已經決定過，不再問
    await q(
      'delete from attendance_records where event_id = (select event_id from sessions where id = $1)',
      [first[6]],
    );
    await suspend(e, 0);
    expect((await preview(e)).invoices).toEqual([]);
    expect((await resume(e, [], 0, null)).status).toBe(200);
    // 沒有錯過的課也要有決定，不留空
    expect((await pauses(e))[2]).toMatchObject({ resolution: 'no_reduce', ended: true });
    expect(await total(inv)).toBe(2250);
  });

  describe('還沒開的帳單：原本要收的 ×（要上的堂 − 停權沒來的）÷ 要上的堂', () => {
    it('8 堂停 4 堂：1,500；停權中還是來了的照收', async () => {
      const { e, first, student } = await onlyFirst();
      await suspend(e);
      expect((await preview(e)).newInvoices).toMatchObject([{ amount: 1500 }]);
      await present(first[4]!, student);
      expect((await preview(e)).newInvoices).toMatchObject([{ amount: 1875 }]);
    });

    it.each(['sessions', 'days'])('插班後要上 5 堂、停 2 堂（%s）：分母不一起扣', async (basis) => {
      const { e, klass } = await onlyFirst();
      await q('update organizations set proration_basis = $2 where id = $1', [ctx.orgId, basis]);
      try {
        // 插班後 5 堂：按堂 3,000 × 5 ÷ 8 ＝ 1,875；按天剩 27／40 天 ＝ 2,025
        await q('update enrollments set effective_from = $2 where id = $1', [e, d(-29)]);
        await suspend(e, 18); // 錯過 -16、-12
        const amount = basis === 'sessions' ? 1125 : 1215;
        expect((await preview(e)).newInvoices).toMatchObject([{ amount }]);
        // 整批開帳同一個數字
        await back(e);
        await alone(klass);
        expect((await billRun(fx.p1)).body).toMatchObject({ invoicesCreated: 1 });
        expect((await billsIn(e, fx.p1)).map((i) => i.total)).toEqual([amount]);
      } finally {
        await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
      }
    });

    describe('課還沒產生、照固定課表數的堂（#3501）', () => {
      const PLANNED = [-27, -20, -13, -6].map(d);
      /** 第一期只產生前 4 堂，後 4 堂只在每週的固定課表上：共 8 堂 */
      const unscheduled = async () => {
        const made = await onlyFirst();
        await q(
          `with gone as (delete from sessions where class_id = $1 and session_date >= $2 returning event_id)
           delete from attendance_records where event_id in (select event_id from gone)`,
          [made.klass, d(-28)],
        );
        await q(
          `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
           values ($1, extract(isodow from $2::date), '10:00', '11:00', $3)`,
          [made.klass, PLANNED[0], d(-42)],
        );
        await q('update classes set sessions_through = null where id = $1', [made.klass]);
        return made;
      };
      const tuitionOf = async (e: string) =>
        (
          await q(
            `select ii.amount::int as amount, ii.billed_sessions as sessions, ii.note,
                    ii.suspended_session_ids as ids
               from invoice_items ii join invoices i on i.id = ii.invoice_id and i.voided_at is null
              where ii.enrollment_id = $1 and ii.billing_period_id = $2 and ii.type = 'tuition'`,
            [e, fx.p1],
          )
        )[0];

      it('分母照 8 堂，停權期間那 4 堂從分子扣：恢復補開與整批開帳都是 1,500', async () => {
        const { e, klass } = await unscheduled();
        await suspend(e, 28);
        expect((await preview(e)).newInvoices).toEqual([
          { title: '第一期學費', amount: 1500, uncounted: null },
        ]);
        await back(e);
        await alone(klass);
        expect(
          (await send('/api/billing-runs/preview', { billingPeriodId: fx.p1 })).body,
        ).toMatchObject({ tuitionTotal: 1500, suspendedUncounted: [] });
        await billRun(fx.p1);
        expect(await tuitionOf(e)).toEqual({
          amount: 1500,
          sessions: 8,
          note: '停權沒上的 4 堂不收：3,000 × 4 ÷ 8 ＝ 1,500',
          ids: null,
        });
      });

      it('看課表上的下課時刻：課上到一半停權要扣、上到一半恢復不扣', async () => {
        const { e, klass } = await unscheduled();
        await suspend(e, 28);
        await back(e);
        await q(
          'update enrollment_pauses set started_at = $2, ended_at = $3 where enrollment_id = $1',
          [e, `${PLANNED[0]}T10:30:00+08:00`, `${PLANNED[3]}T10:30:00+08:00`],
        );
        await alone(klass);
        await billRun(fx.p1);
        expect(await tuitionOf(e)).toMatchObject({ amount: 1875 });
      });

      it('有些已經產生、有些還沒：兩種都扣，只記得住已經產生的', async () => {
        const { e, klass } = await unscheduled();
        const made = await session(klass, PLANNED[0]!);
        await suspend(e, 28);
        await back(e);
        await alone(klass);
        await billRun(fx.p1);
        expect(await tuitionOf(e)).toMatchObject({ amount: 1500, ids: [made] });
      });

      it('恢復時補開扣掉了，課後來才產生：恢復視窗不再問；退費清單標 `handled`、不預設勾', async () => {
        const { e, klass } = await unscheduled();
        await suspend(e, 28);
        expect((await resume(e, [], 1500)).status).toBe(200);
        const [inv] = await billsIn(e, fx.p1);
        for (const date of PLANNED) await session(klass, date);
        expect(await marks(inv!.id, e)).toEqual({
          marked: all('handled', PLANNED),
          on: [],
          locked: [],
        });
        await suspend(e, 1);
        expect((await preview(e)).invoices).toEqual([]);
      });

      it('排過一段、後面沒有固定課表：數不出來，照原價開並提醒，明細留備註', async () => {
        const note = '停權過，後面的課還沒排，停權沒上的堂先沒扣';
        const noted = (e: string) =>
          q<{ amount: number; note: string }>(
            `select ii.amount::int as amount, ii.note from invoice_items ii
              where ii.enrollment_id = $1 and ii.billing_period_id = $2 and ii.type = 'tuition'`,
            [e, fx.p2],
          );
        const openEnded = async () => {
          const made = await setup();
          await q('update classes set sessions_through = null where id = $1', [made.klass]);
          await bill(made.e, fx.p1, { paid: 3000 });
          await suspend(made.e, 10);
          return made;
        };
        const { e } = await openEnded();
        expect((await preview(e)).newInvoices).toEqual([
          { title: '第二期學費', amount: 3000, uncounted: 'open_ended' },
        ]);
        expect((await resume(e, [], 3000)).status).toBe(200);
        expect(await noted(e)).toEqual([{ amount: 3000, note }]);

        // 整批開帳同一句
        const other = await openEnded();
        await back(other.e);
        await alone(other.klass);
        expect(
          (await send('/api/billing-runs/preview', { billingPeriodId: fx.p2 })).body,
        ).toMatchObject({ suspendedUncounted: [{ uncounted: 'open_ended' }] });
        await billRun(fx.p2);
        expect(await noted(other.e)).toEqual([{ amount: 3000, note }]);
      });

      it('停權前就開好帳單的：還沒產生的堂寫期別與日期；後來才產生的不預設勾、下次恢復不再問', async () => {
        const { e, klass } = await unscheduled();
        const inv = await bill(e, fx.p1, { paid: 3000 });
        await suspend(e, 28);
        expect(await preview(e)).toMatchObject({
          invoices: [],
          newInvoices: [],
          unscheduled: [{ id: inv, title: '第一期學費', dates: PLANNED }],
        });
        expect((await resume(e)).status).toBe(200);
        for (const date of PLANNED) await session(klass, date);
        expect(await marks(inv, e)).toEqual({
          marked: all('handled', PLANNED),
          on: [],
          locked: [],
        });
        await suspend(e, 1);
        expect(await preview(e)).toMatchObject({ invoices: [], unscheduled: [] });
      });

      it('部分產生、部分還沒：兩邊都列；這班已經沒有學費可以少收的不提醒', async () => {
        const { e, klass } = await unscheduled();
        const inv = await bill(e, fx.p1);
        await session(klass, PLANNED[0]!);
        await suspend(e, 28);
        expect(await preview(e)).toMatchObject({
          invoices: [{ id: inv, dates: [PLANNED[0]] }],
          unscheduled: [{ id: inv, dates: PLANNED.slice(1) }],
        });
        await q(
          "insert into invoice_items (invoice_id, type, enrollment_id, amount) values ($1, 'adjustment', $2, -3000)",
          [inv, e],
        );
        expect(await preview(e)).toMatchObject({ invoices: [], unscheduled: [] });
      });

      it('已經開好、後面沒有固定課表：停到還沒排的那段才提醒數不出來', async () => {
        const { e, klass } = await onlyFirst();
        await q('update classes set sessions_through = null where id = $1', [klass]);
        const inv = await bill(e, fx.p1, { paid: 3000 });
        const mine = async () =>
          (await preview(e)).unscheduled.filter((u: { id: string }) => u.id === inv);
        await q('delete from sessions where class_id = $1 and session_date > $2', [klass, d(-20)]);
        await suspend(e, 26);
        expect((await preview(e)).invoices).toMatchObject([{ id: inv, dates: MISSED.slice(0, 2) }]);
        expect(await mine()).toEqual([{ id: inv, title: '第一期學費', dates: [] }]);
        // 排到的那天以前就恢復的那段不算
        await q('update enrollment_pauses set ended_at = $2 where enrollment_id = $1', [
          e,
          `${d(-21)}T00:00:00+08:00`,
        ]);
        await suspend(e, 0);
        expect(await mine()).toEqual([]);
      });
    });

    it('整期都停權：不開；之後再跑那期整批開帳也不開', async () => {
      const { e, klass, student } = await onlyFirst();
      await q(
        `delete from attendance_records where student_id = $1
            and event_id in (select event_id from sessions where class_id = $2 and session_date < $3)`,
        [student, klass, d(-3)],
      );
      await suspend(e, 42);
      expect((await preview(e)).newInvoices).toEqual([]);
      expect((await resume(e, [], 0, null)).status).toBe(200);
      expect(await pauses(e)).toMatchObject([{ resolution: 'reduce' }]);
      expect(await waivers(e)).toEqual([]);
      await alone(klass);
      expect(
        (await send('/api/billing-runs/preview', { billingPeriodId: fx.p1 })).body,
      ).toMatchObject({ students: 0 });
      expect((await billRun(fx.p1)).body).toMatchObject({ invoicesCreated: 0 });
      expect(await billsIn(e, fx.p1)).toEqual([]);
    });

    it('還沒排課、數不出堂：只停一段照原價開並提醒，整期都停不開', async () => {
      const { e, klass } = await onlyFirst();
      await q(
        `delete from attendance_records where event_id in
           (select event_id from sessions where class_id = $1 and session_date < $2)`,
        [klass, d(-3)],
      );
      await q('delete from sessions where class_id = $1 and session_date < $2', [klass, d(-3)]);
      await session(klass, d(-43)); // 這期之前就開課了（#3529）
      await suspend(e, 26);
      expect((await preview(e)).newInvoices).toEqual([
        { title: '第一期學費', amount: 3000, uncounted: 'none_scheduled' },
      ]);
      await back(e);
      await alone(klass);
      const ask = () => send('/api/billing-runs/preview', { billingPeriodId: fx.p1 });
      expect((await ask()).body).toMatchObject({
        tuitionTotal: 3000,
        suspendedUncounted: [{ studentName: '王小明', uncounted: 'none_scheduled' }],
      });
      await q('update enrollment_pauses set started_at = $2 where enrollment_id = $1', [
        e,
        `${d(-42)}T00:00:00+08:00`,
      ]);
      expect((await ask()).body).toMatchObject({ students: 0, suspendedUncounted: [] });
    });

    it('繳費前沒來的不扣：整批開帳照收 3,000', async () => {
      const { e, klass } = await onlyFirst();
      await q(
        `insert into enrollment_pauses (org_id, enrollment_id, kind, ended_at)
         values ($1, $2, 'unpaid', $3)`,
        [ctx.orgId, e, `${d(-3)}T00:00:00+08:00`],
      );
      await alone(klass);
      await billRun(fx.p1);
      expect((await billsIn(e, fx.p1)).map((i) => i.total)).toEqual([3000]);
    });

    it.each([
      ['系統寫的', false, false, 1500],
      ['補收過', true, false, 1500],
      ['有人決定過照收', false, true, 1875],
    ])('停權那堂有收班的 0 元（%s）：整批開帳', async (_n, recharged, decided, amount) => {
      const { e, klass, first } = await onlyFirst();
      await suspend(e);
      await back(e);
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, recharged_at, decided_at)
         values ($1, $2, $3, 'class_end', 0, case when $4 then now() end, case when $5 then now() end)`,
        [ctx.orgId, e, first[4], recharged, decided],
      );
      await alone(klass);
      await billRun(fx.p1);
      expect((await billsIn(e, fx.p1)).map((i) => i.total)).toEqual([amount]);
    });

    it('下一期：同班有人開過才一起補開；沒人開過就留給整批開帳', async () => {
      const { e, klass } = await setup();
      for (const n of [35, 45]) await session(klass, d(n));
      await bill(e, fx.p1, { paid: 3000 });
      await suspend(e, 10);
      expect((await preview(e)).newInvoices).toMatchObject([{ title: '第二期學費', amount: 2250 }]);
      const mate = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
         values ($1, $2, $3, 'active', 'period', $4, $5)`,
        [
          ctx.orgId,
          klass,
          await one("insert into students (org_id, name, grade) values ($1, '同學', 'J2')", [
            ctx.orgId,
          ]),
          fx.template,
          d(-42),
        ],
      );
      await bill(mate, fx.p3);
      expect((await preview(e)).newInvoices).toMatchObject([
        { title: '第二期學費', amount: 2250 },
        { title: '第三期學費', amount: 3000 },
      ]);
      expect((await resume(e, [], 5250)).status).toBe(200);
      expect((await billsIn(e, fx.p2)).map((i) => i.total)).toEqual([2250]);
      expect((await billsIn(e, fx.p3)).map((i) => i.total)).toEqual([3000]);
    });

    it('班延期、學費還沒改到第二期（#3529）：第二期先不補開，改期後就是原本那張，不收兩次', async () => {
      const { e, klass, student } = await setup();
      await bill(e, fx.p1, { paid: 3000 });
      await suspend(e, 10);
      expect((await preview(e)).newInvoices).toMatchObject([{ title: '第二期學費' }]);
      // 一堂都沒上過，班延到第二期才開課
      await q('delete from attendance_records where student_id = $1', [student]);
      await q('delete from sessions where class_id = $1 and session_date < $2', [klass, d(3)]);
      await q('update classes set start_date = $2 where id = $1', [klass, d(3)]);
      expect(await preview(e)).toMatchObject({ invoices: [], newInvoices: [] });
      expect((await resume(e, [], 0, null)).status).toBe(200);
      expect(await billsIn(e, fx.p2)).toEqual([]);
      const [item] = await q<{ id: string }>(
        "select id from invoice_items where enrollment_id = $1 and type = 'tuition'",
        [e],
      );
      const moved = await send('/api/period-moves', {
        items: [{ itemId: item!.id, billingPeriodId: fx.p2, periodMonth: null }],
      });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      expect((await billsIn(e, fx.p2)).map((i) => i.total)).toEqual([3000]);
      expect(await billsIn(e, fx.p1)).toEqual([]);
    });

    it('只擋要改過去的那期、只擋他自己：再下一期照補開；同學要改期，不影響沒開過帳的他', async () => {
      const { e, klass, student } = await setup();
      const mate = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
         values ($1, $2, $3, 'active', 'period', $4, $5)`,
        [
          ctx.orgId,
          klass,
          await one("insert into students (org_id, name, grade) values ($1, '同學', 'J2')", [
            ctx.orgId,
          ]),
          fx.template,
          d(-42),
        ],
      );
      await session(klass, d(35));
      await bill(mate, fx.p1);
      await bill(mate, fx.p3);
      await suspend(e, 10);
      await q('delete from attendance_records where student_id = $1', [student]);
      await q('delete from sessions where class_id = $1 and session_date < $2', [klass, d(3)]);
      await q('update classes set start_date = $2 where id = $1', [klass, d(3)]);
      const titles = async () => (await preview(e)).newInvoices.map((i: any) => i.title);
      expect(await titles()).toEqual(['第二期學費', '第三期學費']);
      await bill(e, fx.p1);
      expect(await titles()).toEqual(['第三期學費']);
    });

    it('下一期一堂都還沒排：不當成整期都停，照開整期', async () => {
      const { e, klass } = await onlyFirst();
      await bill(e, fx.p1, { paid: 3000 });
      const mate = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
         values ($1, $2, $3, 'active', 'period', $4, $5)`,
        [
          ctx.orgId,
          klass,
          await one("insert into students (org_id, name, grade) values ($1, '同學', 'J2')", [
            ctx.orgId,
          ]),
          fx.template,
          d(-42),
        ],
      );
      await bill(mate, fx.p3);
      await suspend(e, 10);
      expect((await preview(e)).newInvoices).toEqual([
        { title: '第三期學費', amount: 3000, uncounted: null },
      ]);
      expect((await resume(e, [], 3000)).status).toBe(200);
      expect((await billsIn(e, fx.p3)).map((i) => i.total)).toEqual([3000]);
    });

    it('月繳的下個月：同班有人開過才一起補開', async () => {
      const { e, klass } = await setup({ mode: 'monthly' });
      const month = (first: string) => `${Number(first.slice(5, 7))} 月學費`;
      const thisMonth = `${day.slice(0, 7)}-01`;
      const next = `${addDaysToDateString(thisMonth, 31).slice(0, 7)}-01`;
      await session(klass, addDaysToDateString(next, 9));
      await suspend(e, 0);
      const titles = async () =>
        (await preview(e)).newInvoices.map((i: { title: string }) => i.title);
      expect(await titles()).toEqual([month(thisMonth)]);

      const mate = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
         values ($1, $2, $3, 'active', 'monthly', $4, $5)`,
        [
          ctx.orgId,
          klass,
          await one("insert into students (org_id, name, grade) values ($1, '同學', 'J2')", [
            ctx.orgId,
          ]),
          fx.template,
          d(-42),
        ],
      );
      const inv = await bill(mate, fx.p3);
      await q(
        'update invoice_items set billing_period_id = null, period_month = $2 where invoice_id = $1',
        [inv, next],
      );
      expect(await titles()).toEqual([month(thisMonth), month(next)]);

      const sum = (await preview(e)).newInvoices.reduce(
        (n: number, i: { amount: number }) => n + i.amount,
        0,
      );
      expect((await resume(e, [], sum)).status).toBe(200);
      expect(
        await q(
          `select amount::int from invoice_items where enrollment_id = $1 and period_month = $2`,
          [e, next],
        ),
      ).toEqual([{ amount: 3000 }]);
    });

    it('跟整批開帳同時跑：那期只有一張', async () => {
      const { e } = await setup();
      await bill(e, fx.p1, { paid: 3000 });
      await suspend(e, 10);
      const [res] = await Promise.all([resume(e, [], 2250), billRun(fx.p2)]);
      expect(res.status).toBe(200);
      await billRun(fx.p2);
      expect((await billsIn(e, fx.p2)).map((i) => i.total)).toEqual([2250]);
    });

    it('續課還在處理：這期先不開，之後整批開帳只收恢復後的課', async () => {
      const { e, student } = await setup();
      await bill(e, fx.p1, { paid: 3000 });
      await suspend(e, 10);
      const request = await one(
        `insert into renewal_requests (org_id, student_id, enrollment_id, kind, detail, requested_by)
         values ($1, $2, $3, 'stop', '契約', $4)`,
        [ctx.orgId, student, e, ctx.userId],
      );
      expect((await preview(e)).newInvoices).toEqual([]);
      expect((await resume(e)).status).toBe(200);
      expect(await billsIn(e, fx.p2)).toEqual([]);
      await q('delete from renewal_requests where id = $1', [request]);
      await billRun(fx.p2);
      expect((await billsIn(e, fx.p2)).map((i) => i.total)).toEqual([2250]);
    });
  });

  describe('恢復之後那張帳單作廢', () => {
    const voidIt = async (inv: string, body: Record<string, unknown> = {}) => {
      const res = await send(`/api/invoices/${inv}/void`, { reason: '開錯', ...body });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body;
    };
    /** 重開只在作廢後會有待繳費的報名沒帳單時才有得選：同一張再掛一班待繳費的 1,000 */
    const addPending = async (inv: string, student: string) => {
      const klass = await one(
        'insert into classes (org_id, campus_id, course_id, name, max_students) values ($1, $2, $3, $4, 20)',
        [ctx.orgId, fx.campus, fx.course, `班${Math.random()}`],
      );
      const e = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
         values ($1, $2, $3, 'pending_payment', 'period', $4, $5)`,
        [ctx.orgId, klass, student, fx.template, day],
      );
      await q(
        "insert into invoice_items (invoice_id, type, enrollment_id, amount, billing_period_id) values ($1, 'tuition', $2, 1000, $3)",
        [inv, e, fx.p1],
      );
    };
    const reopen = { pending: { kind: 'reopen' } };

    it.each([
      [500, 1500],
      [null, 3000],
    ])('填 %s、作廢沒重開、再跑整批開帳：%i', async (amount, again) => {
      const { e } = await onlyFirst();
      const inv = await bill(e, fx.p1);
      await suspend(e);
      expect((await resume(e, [[inv, amount]])).status).toBe(200);
      await voidIt(inv);
      await billRun(fx.p1);
      expect((await billsIn(e, fx.p1)).map((i) => i.total)).toEqual([again]);
    });

    it('作廢重開照抄：少收過的仍是 2,500；開帳時扣過停權的仍是 1,500，不再扣一次', async () => {
      const a = await onlyFirst();
      const inv = await bill(a.e, fx.p1);
      await suspend(a.e);
      expect((await resume(a.e, [[inv, 500]])).status).toBe(200);
      await addPending(inv, a.student);
      await voidIt(inv, reopen);
      expect((await billsIn(a.e, fx.p1)).map((i) => i.total)).toEqual([2500 + 1000]);

      const b = await onlyFirst();
      await suspend(b.e);
      expect((await resume(b.e, [], 1500)).status).toBe(200);
      const [opened] = await billsIn(b.e, fx.p1);
      await addPending(opened!.id, b.student);
      await voidIt(opened!.id, reopen);
      expect((await billsIn(b.e, fx.p1)).map((i) => i.total)).toEqual([1500 + 1000]);
    });

    it('停權後手動開 3,000（系統沒扣過）、再作廢重開：停權那幾堂仍預設勾', async () => {
      const { e, student } = await onlyFirst();
      await suspend(e);
      const made = await send('/api/invoices', {
        studentId: student,
        items: [{ type: 'tuition', enrollmentId: e, amount: 3000, billingPeriodId: fx.p1 }],
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const [inv] = await billsIn(e, fx.p1);
      expect(inv!.total).toBe(3000);
      const still = { marked: all('suspended'), on: MISSED, locked: [] };
      expect(await marks(inv!.id, e)).toEqual(still);
      // 四堂的下課都早於原帳單建立時間：不能拿時間判「開帳時已扣」
      expect(
        await q(
          `select count(*)::int as n from sessions s join enrollments e on e.class_id = s.class_id, invoices i
            where e.id = $1 and i.id = $2 and s.session_date = any($3::date[])
              and (s.session_date + s.end_time) at time zone 'Asia/Taipei' < i.created_at`,
          [e, inv!.id, MISSED],
        ),
      ).toEqual([{ n: MISSED.length }]);

      await addPending(inv!.id, student);
      await voidIt(inv!.id, reopen);
      const [opened] = await billsIn(e, fx.p1);
      expect(opened!.id).not.toBe(inv!.id);
      expect(await marks(opened!.id, e)).toEqual(still);
      expect((await preview(e)).invoices).toMatchObject([{ id: opened!.id, dates: MISSED }]);
    });

    it.each([
      ['同金額', null, true],
      ['改低', 1400, true],
      ['改高', 3000, false],
    ] as const)('系統扣過停權、%s重開', async (_name, amount, kept) => {
      const { e, student } = await onlyFirst();
      await suspend(e);
      expect((await resume(e, [], 1500)).status).toBe(200);
      const [inv] = await billsIn(e, fx.p1);
      await addPending(inv!.id, student);
      const item = (
        await q<{ id: string }>(
          "select id from invoice_items where invoice_id = $1 and enrollment_id = $2 and type = 'tuition'",
          [inv!.id, e],
        )
      )[0]!.id;
      const seen = await app.request(`/api/invoices/${inv!.id}/void-preview`, {}, env);
      expect(((await seen.json()) as any).data.suspendedDeducted).toEqual([
        { itemId: item, count: 4 },
      ]);
      await voidIt(inv!.id, {
        pending: {
          kind: 'reopen',
          ...(amount !== null && { amounts: [{ itemId: item, amount }] }),
        },
      });
      const [opened] = await billsIn(e, fx.p1);
      expect(opened!.id).not.toBe(inv!.id);
      expect(await marks(opened!.id, e)).toEqual({
        // 改高＝沒扣過；那段停權已經決定過，所以標 `handled`
        marked: all(kept ? 'deducted' : 'handled'),
        on: [],
        locked: [],
      });
    });

    describe('停權期間那堂又停課、沒補課：停課名單問不問退（#3472）', () => {
      const asked = async (klass: string) => {
        const { undecidedSessions } = await import('../lib/cancelled-unmade');
        return (await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [klass] }))
          .map((u) => ({ e: u.enrollmentId, session: u.sessionId, invoice: u.invoiceId }))
          .sort((a, b) => a.e.localeCompare(b.e));
      };

      it('開帳時扣過的不列，停權前停課的、同班沒停權的照列；作廢重開後也不列，改高（又收了）就列', async () => {
        const { e, klass, first, student } = await onlyFirst();
        const mate = await one(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id,
                                    effective_from, created_at)
           values ($1, $2, $3, 'active', 'period', $4, $5, $6)`,
          [
            ctx.orgId,
            klass,
            await one("insert into students (org_id, name, grade) values ($1, '同學', 'J2')", [
              ctx.orgId,
            ]),
            fx.template,
            d(-42),
            `${d(-50)}T10:00:00+08:00`,
          ],
        );
        const mateInv = await bill(mate, fx.p1);
        // 停權前停課的那堂沒扣過：就算同一張扣過別堂，也照列
        await cancelSession(first[0]!);
        await cancelSession(first[4]!);
        await suspend(e);
        expect((await resume(e, [], 1500)).status).toBe(200);
        const listed = async (mine: string[]) => {
          const [now] = await billsIn(e, fx.p1);
          const rows = await asked(klass);
          expect(rows.filter((x) => x.e === e)).toEqual(
            mine.map((session) => ({ e, session, invoice: now!.id })),
          );
          expect(rows.filter((x) => x.e === mate)).toEqual(
            [first[0]!, first[4]!].map((session) => ({ e: mate, session, invoice: mateInv })),
          );
        };
        await listed([first[0]!]);

        const again = async (amount?: number) => {
          const [now] = await billsIn(e, fx.p1);
          await addPending(now!.id, student);
          const items = await q<{ id: string }>(
            "select id from invoice_items where invoice_id = $1 and enrollment_id = $2 and type = 'tuition'",
            [now!.id, e],
          );
          await voidIt(now!.id, {
            pending: {
              kind: 'reopen',
              ...(amount !== undefined && { amounts: [{ itemId: items[0]!.id, amount }] }),
            },
          });
          const [opened] = await billsIn(e, fx.p1);
          expect(opened!.id).not.toBe(now!.id);
        };
        await again();
        await listed([first[0]!]);
        await again(3000);
        await listed([first[0]!, first[4]!]);
      });

      it('退費清單那堂寫開帳時已扣、不叫人去停課名單，仍不能勾；改高重開（沒扣）才寫到停課名單改', async () => {
        const { e, first, student } = await onlyFirst();
        await cancelSession(first[4]!);
        await suspend(e);
        expect((await resume(e, [], 1500)).status).toBe(200);
        const [inv] = await billsIn(e, fx.p1);
        expect(await marks(inv!.id, e)).toEqual({
          marked: all('deducted'),
          on: [],
          locked: [MISSED[0]],
        });
        await addPending(inv!.id, student);
        const [item] = await q<{ id: string }>(
          "select id from invoice_items where invoice_id = $1 and enrollment_id = $2 and type = 'tuition'",
          [inv!.id, e],
        );
        await voidIt(inv!.id, {
          pending: { kind: 'reopen', amounts: [{ itemId: item!.id, amount: 3000 }] },
        });
        const [high] = await billsIn(e, fx.p1);
        expect(await marks(high!.id, e)).toEqual({
          marked: { ...all('handled'), [MISSED[0]!]: 'class_cancel' },
          on: [],
          locked: [MISSED[0]],
        });
      });

      it('停權前照原價開的、沒扣過：照列', async () => {
        const { e, klass, first } = await onlyFirst();
        const inv = await bill(e, fx.p1);
        await cancelSession(first[4]!);
        await suspend(e);
        await back(e);
        expect(await asked(klass)).toEqual([{ e, session: first[4], invoice: inv }]);
      });
    });

    it('先開帳、之後停權、再作廢重開：停權那幾堂仍預設勾（重開不算開帳時已扣）', async () => {
      const { e, student } = await onlyFirst();
      const inv = await bill(e, fx.p1);
      await suspend(e);
      await addPending(inv, student);
      await voidIt(inv, reopen);
      const [opened] = await billsIn(e, fx.p1);
      expect(opened!.id).not.toBe(inv);
      expect(await marks(opened!.id, e)).toEqual({
        marked: all('suspended'),
        on: MISSED,
        locked: [],
      });
    });
  });

  it('堂數制：不問錢、寫剩幾堂，決定記 no_reduce', async () => {
    const { e } = await setup({ mode: 'session_pack' });
    await q(
      // 10 堂退掉 1 堂；另一包已經收掉
      `insert into session_packs (org_id, enrollment_id, purchased_count, released_count, purchased_at, closed_on)
       values ($1, $2, 10, 1, $3, null), ($1, $2, 7, 0, $3, $4)`,
      [ctx.orgId, e, d(-42), d(-30)],
    );
    await suspend(e);
    // 上過 4 堂；停權那幾堂不扣
    expect(await preview(e)).toMatchObject({ invoices: [], newInvoices: [], packRemaining: 5 });
    expect((await resume(e, [], 0, null)).status).toBe(200);
    expect(await pauses(e)).toMatchObject([{ resolution: 'no_reduce' }]);
    expect(await waivers(e)).toEqual([]);
  });

  it('權限與範圍：沒有財務管理 403、別的分校 404、不是停權 400；改狀態的入口不能恢復', async () => {
    const { e } = await setup();
    const inv = await bill(e, fx.p1, { paid: 3000 });
    await second(e);
    expect(await resume(e)).toMatchObject({ status: 400, body: { code: 'NOT_SUSPENDED' } });
    await suspend(e);
    ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_finance');
    expect((await send(`/api/enrollments/${e}/resume/preview`)).status).toBe(403);
    expect((await resume(e)).status).toBe(403);
    ctx.permissions = PERMISSIONS;
    ctx.scope = [fx.other];
    expect((await send(`/api/enrollments/${e}/resume/preview`)).status).toBe(404);
    expect((await resume(e)).status).toBe(404);
    ctx.scope = null;
    const patch = await send(`/api/enrollments/${e}/status`, { status: 'active' }, 'PATCH');
    expect(patch.status).toBe(400);
    expect(await statusOf(e)).toBe('suspended');
    expect(await total(inv)).toBe(3000);
  });

  it('停權的人繳了錢仍是停權', async () => {
    const { e } = await setup();
    const inv = await bill(e, fx.p1);
    await suspend(e);
    const paid = await send(`/api/invoices/${inv}/payments`, {
      kind: 'payment',
      amount: 3000,
      method: 'cash',
      paidAt: day,
    });
    expect(paid.status).toBe(201);
    expect(await statusOf(e)).toBe('suspended');
  });
});
