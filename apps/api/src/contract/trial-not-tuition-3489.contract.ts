import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { undecidedSessions } from '../lib/cancelled-unmade';
import { applyClassEnd } from '../lib/class-end';
import { directEnrollWithFirstInvoice } from '../lib/enrollment-first-invoice';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { classSettleList } from '../lib/class-settle';
import { createServiceClientFromEnv } from '../lib/supabase';
import { refundOptions } from '../lib/refunds';
import { planResume } from '../lib/resume-enrollment';
import { planSettlement } from '../lib/withdraw-settlement';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * 試聽過的那堂只收試聽費，不算進月繳、期繳的學費（#3489，討論席 12-30），對真的本機 Postgres 跑。
 *
 * 月費（期費）3,000，1 月 9 堂、2 月 4 堂。1/20 試聽當天報名，含那堂還剩 4 堂：以前收 4 堂＝1,333，
 * 現在收 3 堂＝1,000（試聽那堂留在分母）。已經開的帳單只認開帳以前就排好的試聽。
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

/** `child` 有值＝以這個孩子的家長身分打 */
const ctx = { orgId: '', userId: '', child: null as string | null };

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
      const scope = ctx.child ? [ctx.child] : null;
      set('roles', [ctx.child ? 'parent' : 'admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', ctx.child ? 'parent' : 'admin');
      set('studentScope', scope);
      set('childDb', createChildDb(supabase as never, scope, ctx.orgId, pool!));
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

/**
 * 程式的「今天」整檔固定：一月那期要在開始前 45 天內才開得了帳（看真的今天的話，只有 11 月中到 12 月底會綠）。
 * 固定在過去：資料庫的 now() 是真的今天，資料要全在它以前，才不會走到一半又紅
 */
const NOW = new Date('2025-12-20T12:00:00+08:00');
const Y = NOW.getUTCFullYear() + 1;
const d = (day: string) => `${Y}-${day}`;
const JAN = ['01-03', '01-06', '01-10', '01-13', '01-17', '01-20', '01-24', '01-27', '01-31'];
const FEB = ['02-03', '02-10', '02-17', '02-24'];

run('試聽過的那堂只收試聽費，不算進學費（#3489）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { course: '', campus: '', calendar: '', january: '', term: '', month: '', other: '' };

  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const student = (orgId = ctx.orgId) =>
    one("insert into students (org_id, name, grade) values ($1, '小明', 'J2')", [orgId]);

  /** 一班：1 月 9 堂、2 月 4 堂；`at[日期]`＝那堂的 id */
  const klass = async () => {
    const id = await one(
      `insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '班' || gen_random_uuid())`,
      [ctx.orgId, fx.campus, fx.course],
    );
    const at: Record<string, string> = {};
    for (const day of [...JAN, ...FEB]) {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '18:00', '20:00', $3)`,
        [ctx.orgId, d(day), fx.campus],
      );
      at[day] = await one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '18:00', '20:00', 'scheduled', 'unassigned', $4)`,
        [ctx.orgId, id, d(day), event],
      );
    }
    return { id, at };
  };
  type Klass = Awaited<ReturnType<typeof klass>>;
  const trial = async (
    studentId: string,
    { id, at }: Klass,
    days: string[],
    status = 'scheduled',
    orgId = ctx.orgId,
  ) => {
    const request = await one(
      `insert into trial_requests (org_id, student_id, course_id, class_id, status, requested_by)
       values ($1, $2, $3, $4, $5, $6)`,
      [orgId, studentId, fx.course, id, status, ctx.userId],
    );
    for (const day of days) {
      await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
        request,
        at[day],
      ]);
    }
    return request;
  };
  const attend = (studentId: string, { at }: Klass, day: string, status = 'present') =>
    q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       select $1, event_id, $2, $3, 'admin' from sessions where id = $4`,
      [ctx.orgId, studentId, status, at[day]],
    );
  /** 停掉 `day` 那堂；給 `makeup` 就在那天 10:00 補（`at['makeup']`） */
  const cancel = async (math: Klass, day: string, makeup?: string) => {
    await q("update sessions set status = 'cancelled' where id = $1", [math.at[day]]);
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source)
       values ($1, $2, 'cancellation', 'single')`,
      [ctx.orgId, math.at[day]],
    );
    if (makeup) math.at['makeup'] = await extra(math.id, makeup, math.at[day]);
  };
  /** 另外加一堂 10:00 的；`makeupFor` 是補哪一堂 */
  const extra = (classId: string, day: string, makeupFor: string | null = null) =>
    one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, makeup_for_session_id)
       values ($1, $2, $3, '10:00', '12:00', 'scheduled', 'unassigned', $4)`,
      [ctx.orgId, classId, d(day), makeupFor],
    );
  type Mode = 'monthly' | 'period';
  const template = (mode: Mode) => (mode === 'monthly' ? fx.month : fx.term);
  const preview = (classId: string, from: string, mode: Mode = 'period', extra: object = {}) =>
    send('POST', '/api/enrollments/proration-preview', {
      billingMode: mode,
      feeTemplateId: template(mode),
      effectiveFrom: d(from),
      classId,
      ...extra,
    });
  /** 真的報名開第一張 */
  const enroll = async (
    studentId: string,
    classId: string,
    from: string,
    mode: Mode = 'period',
  ) => {
    const done = await directEnrollWithFirstInvoice(pool!, {
      orgId: ctx.orgId,
      userId: ctx.userId,
      studentId,
      classId,
      scope: null,
      billingMode: mode,
      feeTemplateId: template(mode),
      agreedAmount: null,
      adjustmentNote: null,
      effectiveFrom: d(from),
      effectiveTo: null,
      amount: null,
      amountNote: null,
      issuedAt: d(from),
      dueDate: null,
      sessionCount: null,
      notes: null,
      canSetPrice: true,
    });
    if (done.status !== 'done') throw new Error(done.status);
    const [item] = await q<{
      sessions: number | null;
      month: string | null;
      period: string | null;
    }>(
      `select ii.billed_sessions as sessions, ii.period_month::text as month, bp.name as period
         from invoice_items ii left join billing_periods bp on bp.id = ii.billing_period_id
        where ii.invoice_id = $1`,
      [done.invoiceId],
    );
    return { ...done, ...item! };
  };
  /** 只建報名、不開帳單（給整批開帳用） */
  const enrollOnly = (studentId: string, classId: string, from: string, status = 'active') =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from)
       values ($1, $2, $3, $4, 'period', $5, $6)`,
      [ctx.orgId, classId, studentId, status, fx.term, d(from)],
    );
  const batch = async () => {
    const res = await send('POST', '/api/billing-runs/preview', { billingPeriodId: fx.january });
    expect(res.status).toBe(200);
    return res.body['tuitionTotal'] as number;
  };
  /** 退班視窗：`today` 那天辦、上到 `lastDay` */
  const leave = async (enrollmentId: string, today: string, lastDay = today) => {
    const r = await planSettlement(pool!, {
      orgId: ctx.orgId,
      enrollmentId,
      today: d(today),
      now: '22:00',
      lastDay: d(lastDay),
    });
    if (!r.ok) throw new Error(r.reason);
    return r.plan;
  };
  /** 提早收班：`day` 當天按、上到那天 */
  const endClass = async (classId: string, day: string) => {
    const ended = await withTx(pool!, (db) =>
      applyClassEnd(db, {
        orgId: ctx.orgId,
        classId,
        userId: ctx.userId,
        today: d(day),
        now: '12:00:00',
        endDate: d(day),
        deactivate: false,
        reason: '收班',
        batchId: crypto.randomUUID(),
        actorName: null,
      }),
    );
    if (typeof ended === 'string') throw new Error(ended);
  };
  const refundDays = async (invoiceId: string, enrollmentId: string) => {
    const r = await refundOptions(pool!, {
      orgId: ctx.orgId,
      invoiceId,
      enrollmentId,
      today: d('01-31'),
      now: new Date(`${d('01-31')}T22:00:00+08:00`),
    });
    return r!.sessions.map((s) => s.date.slice(5));
  };
  const byDays = async (go: () => Promise<void>) => {
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    try {
      await go();
    } finally {
      await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    }
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3489 契約：試聽不算學費')",
      [],
    );
    fx.other = await one("insert into organizations (name) values ('#3489 契約：別的機構')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.calendar = await one("insert into billing_calendars (org_id, name) values ($1, '單月')", [
      ctx.orgId,
    ]);
    const period = (name: string, start: string, end: string) =>
      one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, fx.calendar, name, d(start), d(end)],
      );
    fx.january = await period('一月', '01-01', '01-31');
    await period('二月', '02-01', '02-28');
    fx.term = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id) values ($1, '期繳', 'period', 3000, $2)`,
      [ctx.orgId, fx.calendar],
    );
    fx.month = await one(
      "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, '月繳', 'monthly', 3000)",
      [ctx.orgId],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    await q('delete from trial_requests where org_id = any($1::uuid[])', [[ctx.orgId, fx.other]]);
    for (const table of [
      'invoices',
      'enrollment_end_snapshots',
      'enrollment_pauses',
      'class_end_runs',
      'enrollments',
      'attendance_records',
      'sessions',
      'events',
      'classes',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
  };
  beforeEach(async () => {
    ctx.child = null;
    await clear();
  });
  afterAll(async () => {
    vi.useRealTimers();
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'audit_logs',
      'notifications',
      'students',
      'fee_templates',
      'billing_periods',
      'billing_calendars',
      'courses',
      'subjects',
      'campuses',
    ]) {
      // audit_logs.org_id 是 text
      await q(`delete from ${table} where org_id::text = any($1::text[])`, [[ctx.orgId, fx.other]]);
    }
    await q('delete from organizations where id = any($1::uuid[])', [[ctx.orgId, fx.other]]);
  }, 120_000);

  it.each<Mode>(['monthly', 'period'])(
    '%s：1/20 試聽當天報名，剩 4 堂只收 3 堂＝1,000；試算、開出來的一樣',
    async (mode) => {
      const math = await klass();
      const kid = await student();
      await trial(kid, math, ['01-20']);
      expect((await preview(math.id, '01-20', mode)).body['amount']).toBe(1333);
      const mine = await preview(math.id, '01-20', mode, { studentId: kid });
      expect(mine.body['amount']).toBe(1000);
      expect(mine.body['note']).toContain('9 堂中上 3 堂');
      expect(await enroll(kid, math.id, '01-20', mode)).toMatchObject({
        amount: 1000,
        sessions: 3,
      });
    },
  );

  it('整批開帳、家長續課預估也是 1,000；上完標完成的試聽一樣', async () => {
    const math = await klass();
    const kid = await student();
    await trial(kid, math, ['01-20'], 'completed');
    await enrollOnly(kid, math.id, '01-20');
    expect(await batch()).toBe(1000);
    ctx.child = kid;
    const renewal = await send('GET', `/api/me/renewal-preview?childId=${kid}`);
    expect(renewal.body['data']?.items[0]?.estimatedAmount).toBe(1000);
  });

  it('不受影響的：別人的試聽、別班的、取消的、試聽隔天才報名的', async () => {
    const math = await klass();
    const art = await klass();
    const kid = await student();
    await trial(await student(), math, ['01-20']);
    await trial(kid, art, ['01-20']);
    await trial(kid, math, ['01-20'], 'cancelled');
    expect((await preview(math.id, '01-20', 'period', { studentId: kid })).body['amount']).toBe(
      1333,
    );
    const next = await student();
    await trial(next, math, ['01-20']);
    // 1/21 起剩 1/24、1/27、1/31，試聽那堂本來就在報名前
    expect(await enroll(next, math.id, '01-21')).toMatchObject({ amount: 1000, sessions: 3 });
  });

  it('試聽兩堂：兩堂都不收（3,000 × 2 ÷ 9＝667）', async () => {
    const math = await klass();
    const kid = await student();
    await trial(kid, math, ['01-20', '01-24']);
    expect(await enroll(kid, math.id, '01-20')).toMatchObject({ amount: 667, sessions: 2 });
  });

  it('報名後試聽那堂停課、排了補課：不收；標在補課那堂的試聽也不收；別人的照收', async () => {
    for (const [on, total] of [
      ['01-24', 1000],
      ['makeup', 1000],
      [null, 1333],
    ] as const) {
      await clear();
      const math = await klass();
      const kid = await student();
      await enrollOnly(kid, math.id, '01-20');
      // 報名前就停掉的本來就不收，要報名後才停才看得出試聽
      await cancel(math, '01-24', '01-25');
      await trial(on ? kid : await student(), math, [on ?? '01-24']);
      expect(await batch(), String(on)).toBe(total);
    }
  });

  it('1 月只剩試聽那一堂：第一張開在 2 月、收整個月，整批開 1 月不開他', async () => {
    const math = await klass();
    const kid = await student();
    await trial(kid, math, ['01-31']);
    expect(await enroll(kid, math.id, '01-31')).toMatchObject({
      amount: 3000,
      period: '二月',
      sessions: 4,
    });
    await q('delete from invoices where org_id = $1', [ctx.orgId]);
    await q("update enrollments set status = 'active' where org_id = $1", [ctx.orgId]);
    expect(await batch()).toBe(0);
  });

  it('退班：這張收 3 堂、上到 1/24 是 1 堂；試聽那堂兩邊都不算；退費視窗也沒有那堂', async () => {
    const math = await klass();
    const kid = await student();
    await trial(kid, math, ['01-20']);
    const e = await enroll(kid, math.id, '01-20');
    await attend(kid, math, '01-20');
    await attend(kid, math, '01-24');
    const plan = await leave(e.enrollmentId, '01-24');
    expect(plan.invoices).toMatchObject([
      { amount: 1000, usage: { used: 1, total: 3, unit: 'session' }, laterSessions: 2 },
    ]);
    expect(await refundDays(e.invoiceId, e.enrollmentId)).toEqual(['01-24', '01-27', '01-31']);
  });

  it('試聽排在最後上課日之後：少收不會分到那堂', async () => {
    const math = await klass();
    const kid = await student();
    await trial(kid, math, ['01-20']);
    const e = await enroll(kid, math.id, '01-13');
    expect(e).toMatchObject({ amount: 1667, sessions: 5 });
    await attend(kid, math, '01-13');
    const [invoice] = (await leave(e.enrollmentId, '01-13')).invoices;
    expect(invoice).toMatchObject({ usage: { used: 1, total: 5 }, laterSessions: 4 });
    expect(invoice!.later).not.toContain(math.at['01-20']);
  });

  it('先開 9 堂的帳、之後才排試聽：那張照收 9 堂，退班、退費都算進去', async () => {
    const math = await klass();
    const kid = await student();
    const e = await enroll(kid, math.id, '01-01');
    expect(e).toMatchObject({ amount: 3000, sessions: 9 });
    await trial(kid, math, ['01-20']);
    await attend(kid, math, '01-03');
    expect((await leave(e.enrollmentId, '01-24')).invoices).toMatchObject([
      { usage: { used: 7, total: 9 }, laterSessions: 2 },
    ]);
    expect(await refundDays(e.invoiceId, e.enrollmentId)).toEqual(JAN);
  });

  it('1/31 試聽並報名、第一張開 2 月：2/10 退班不會說 1 月還沒開帳', async () => {
    const math = await klass();
    const kid = await student();
    await trial(kid, math, ['01-31']);
    const e = await enroll(kid, math.id, '01-31');
    await attend(kid, math, '01-31');
    await attend(kid, math, '02-10');
    const plan = await leave(e.enrollmentId, '02-10');
    expect(plan.unbilled).toEqual([]);
    expect(plan.invoices).toMatchObject([{ usage: { used: 2, total: 4 } }]);
  });

  it('1/28 報名、1 月只剩試聽那堂：退班不照天數說 1 月還沒開帳；那堂停課、提早補課也一樣', async () => {
    for (const makeup of [false, true]) {
      const math = await klass();
      const kid = await student();
      await trial(kid, math, ['01-31']);
      const e = await enroll(kid, math.id, '01-28');
      expect(e.period).toBe('二月');
      if (makeup) await cancel(math, '01-31', '01-29');
      await attend(kid, math, '02-10');
      expect((await leave(e.enrollmentId, '02-10')).unbilled, String(makeup)).toEqual([]);
    }
  });

  it('沒試聽過的人不變：1/28 報名、1 月只剩 1/24 停課補在 1/31 那堂，退班照天數列 1 月', async () => {
    const math = await klass();
    await q('delete from sessions where id = $1', [math.at['01-31']]);
    await cancel(math, '01-24', '01-31');
    const kid = await student();
    const e = await enroll(kid, math.id, '01-28');
    expect(e.period).toBe('二月');
    await attend(kid, math, '02-10');
    expect((await leave(e.enrollmentId, '02-10')).unbilled).toMatchObject([
      // 還沒開帳的分母同按天折算：班這期本來有上的天數（#3580）。整批開帳按堂算，這個月收 0 元、不開
      { periodName: '一月', usage: { used: 4, total: 31, unit: 'day' } },
    ]);
  });

  it('停課沒補的名單：開帳前就排的試聽沒收學費，不列；開帳後才排的收過了，照列', async () => {
    const math = await klass();
    const [before, after] = [await student(), await student()];
    await trial(before, math, ['01-20']);
    await enroll(before, math.id, '01-01');
    const paid = await enroll(after, math.id, '01-01');
    await trial(after, math, ['01-20']);
    await cancel(math, '01-20');
    const list = await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [math.id] });
    expect(list.map((r) => r.enrollmentId)).toEqual([paid.enrollmentId]);
  });

  it('班結束名單：待繳費的人 1 月只來過試聽，不說 1 月上過課沒開帳；2 月來過的照列', async () => {
    const math = await klass();
    const kid = await student();
    await trial(kid, math, ['01-27'], 'completed');
    await enrollOnly(kid, math.id, '01-27', 'pending_payment');
    await attend(kid, math, '01-27');
    await attend(kid, math, '01-31', 'absent');
    await attend(kid, math, '02-03');
    await endClass(math.id, '02-05');
    const list = await classSettleList(pool!, {
      orgId: ctx.orgId,
      campusIds: null,
      classId: math.id,
      today: d('02-06'),
    });
    expect(list.map((r) => r.unbilled.map((u) => u.periodName))).toEqual([['二月']]);
  });

  it('班結束名單：開帳之後才排的試聽，那堂收過學費也上了，不列成「收了錢沒上到」', async () => {
    const math = await klass();
    const kid = await student();
    const e = await enroll(kid, math.id, '01-01');
    await q("update enrollments set status = 'active' where id = $1", [e.enrollmentId]);
    await trial(kid, math, ['01-20']);
    await endClass(math.id, '01-24');
    const [row] = await classSettleList(pool!, {
      orgId: ctx.orgId,
      campusIds: null,
      classId: math.id,
      today: d('01-25'),
    });
    expect(row!.invoices.flatMap((i) => i.missed)).toEqual([d('01-27'), d('01-31')]);
  });

  it('按天的機構：1/20 起 12 天，試聽 2 天不算＝10÷31＝968；整批一樣；退班上到 1/27 是 10 天裡的 6 天', () =>
    byDays(async () => {
      const math = await klass();
      const kid = await student();
      await trial(kid, math, ['01-20', '01-24']);
      const mine = await preview(math.id, '01-20', 'period', { studentId: kid });
      expect(mine.body).toMatchObject({ amount: 968 });
      expect(mine.body['note']).toContain('31 天中讀 10 天');
      const e = await enroll(kid, math.id, '01-20');
      expect(e.amount).toBe(968);
      await attend(kid, math, '01-27');
      expect((await leave(e.enrollmentId, '01-27')).invoices).toMatchObject([
        { usage: { used: 6, total: 10, unit: 'day' } },
      ]);
      await q('delete from invoices where org_id = $1', [ctx.orgId]);
      await q("update enrollments set status = 'active' where org_id = $1", [ctx.orgId]);
      expect(await batch()).toBe(968);
    }));

  it('恢復停權：開帳前就排的試聽沒收學費，不問；開帳後才排的收過了，照問', async () => {
    const math = await klass();
    for (const [first, missed] of [
      ['trial', ['01-24', '01-27']],
      ['invoice', ['01-20', '01-24', '01-27']],
    ] as const) {
      const kid = await student();
      if (first === 'trial') await trial(kid, math, ['01-20']);
      const { enrollmentId } = await enroll(kid, math.id, '01-01');
      if (first === 'invoice') await trial(kid, math, ['01-20']);
      await q("update enrollments set status = 'suspended' where id = $1", [enrollmentId]);
      await q('delete from enrollment_pauses where enrollment_id = $1', [enrollmentId]);
      await q(
        `insert into enrollment_pauses (org_id, enrollment_id, kind, started_at, ended_at)
         values ($1, $2, 'suspended', $3, $4)`,
        [ctx.orgId, enrollmentId, `${d('01-19')}T09:00:00+08:00`, `${d('01-28')}T09:00:00+08:00`],
      );
      const r = await planResume(pool!, { orgId: ctx.orgId, enrollmentId, today: d('01-28') });
      if (!r.ok) throw new Error(r.reason);
      expect(r.plan.invoices.flatMap((i) => i.sessions.map((s) => s.date))).toEqual(missed.map(d));
    }
  });

  it('按天：同班別人的試聽不扣；一天兩堂試聽只扣一天', () =>
    byDays(async () => {
      const math = await klass();
      const kid = await student();
      const amount = async () =>
        (await preview(math.id, '01-20', 'period', { studentId: kid })).body['amount'];
      await trial(await student(), math, ['01-20']);
      expect(await amount()).toBe(1161);
      math.at['second'] = await extra(math.id, '01-20');
      await trial(kid, math, ['01-20', 'second']);
      expect(await amount()).toBe(1065);
    }));

  it('按堂的機構、課表還沒排（只有一堂加開給他試聽）：退回按天，試聽那天不算', async () => {
    const id = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '還沒排課')",
      [ctx.orgId, fx.campus, fx.course],
    );
    const added = await extra(id, '01-24');
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source)
       values ($1, $2, 'creation', 'single')`,
      [ctx.orgId, added],
    );
    const kid = await student();
    await trial(kid, { id, at: { '01-24': added } }, ['01-24']);
    const mine = await preview(id, '01-20', 'period', { studentId: kid });
    expect(mine.body['amount']).toBe(1065);
    expect((await preview(id, '01-20')).body['amount']).toBe(1161);
  });

  it('按天：試聽落在班停掉的那段（1/23–1/28），那天已經沒算，不再扣一次', () =>
    byDays(async () => {
      const math = await klass();
      const kid = await student();
      await endClass(math.id, '01-22');
      await q('update class_end_runs set reopened_at = $2 where class_id = $1', [
        math.id,
        `${d('01-29')}T10:00:00+08:00`,
      ]);
      await q('update classes set end_date = null where id = $1', [math.id]);
      await q(
        "update sessions set status = 'scheduled' where class_id = $1 and session_date >= $2",
        [math.id, d('01-29')],
      );
      await trial(kid, math, ['01-24']);
      // 1/20 起 12 天，停的 6 天不算
      const mine = await preview(math.id, '01-20', 'period', { studentId: kid });
      expect(mine.body['note']).toContain('31 天中讀 6 天');
    }));

  it('按天：試聽在最後上課日之後，讀了幾天不扣、總天數照扣', () =>
    byDays(async () => {
      const math = await klass();
      const kid = await student();
      await trial(kid, math, ['01-20', '01-31']);
      const e = await enroll(kid, math.id, '01-20');
      await attend(kid, math, '01-27');
      expect((await leave(e.enrollmentId, '01-27')).invoices).toMatchObject([
        { usage: { used: 7, total: 10, unit: 'day' } },
      ]);
    }));

  it('按天、開帳之後才排的試聽：退班照收的天數算，不扣', () =>
    byDays(async () => {
      const math = await klass();
      const kid = await student();
      const e = await enroll(kid, math.id, '01-20');
      await trial(kid, math, ['01-24']);
      await attend(kid, math, '01-27');
      expect((await leave(e.enrollmentId, '01-27')).invoices).toMatchObject([
        { usage: { used: 8, total: 12, unit: 'day' } },
      ]);
    }));

  it('一次報好幾個人：回有幾位試聽過、金額不一樣；試聽在報名日以前的不算', async () => {
    const math = await klass();
    const [tried, plain, before] = [await student(), await student(), await student()];
    await trial(tried, math, ['01-24']);
    await trial(before, math, ['01-06']);
    const ask = async (studentIds: string[]) =>
      (await preview(math.id, '01-20', 'period', { studentIds })).body;
    expect(await ask([tried, plain, before])).toMatchObject({ amount: 1333, trialCount: 1 });
    expect(await ask([plain, before])).toMatchObject({ amount: 1333, trialCount: 0 });
    expect((await preview(math.id, '01-20')).body['trialCount']).toBe(0);
  });

  it('別的機構的學生：試算讀不到他的試聽', async () => {
    const math = await klass();
    const stranger = await student(fx.other);
    await trial(stranger, math, ['01-20'], 'scheduled', fx.other);
    const one = await preview(math.id, '01-20', 'period', { studentId: stranger });
    expect(one.body['amount']).toBe(1333);
    const many = await preview(math.id, '01-20', 'period', { studentIds: [stranger] });
    expect(many.body).toMatchObject({ amount: 1333, trialCount: 0 });
    // 按天那段是另一支查詢
    await byDays(async () => {
      const r = await preview(math.id, '01-20', 'period', { studentId: stranger });
      expect(r.body['amount']).toBe(1161);
    });
  });

  it('取消、退回待處理、改安排：他已經報名那班才提示；沒報名、報別班、退班了、還沒排定、買堂數的不提示', async () => {
    const math = await klass();
    const art = await klass();
    const set = async (request: string, status: string) => {
      const r = await send('PATCH', `/api/parent-requests/trial/${request}`, { status });
      expect(r.status).toBe(200);
      return r.body['enrolled'];
    };
    const kid = async (classId: string | null, status = 'active') => {
      const id = await student();
      const request = await trial(id, math, ['01-20']);
      if (classId) await enrollOnly(id, classId, '01-20', status);
      return request;
    };
    expect(await set(await kid(math.id), 'cancelled')).toBe(true);
    expect(await set(await kid(math.id, 'pending_payment'), 'pending')).toBe(true);
    expect(await set(await kid(null), 'cancelled')).toBe(false);
    expect(await set(await kid(art.id), 'cancelled')).toBe(false);
    expect(await set(await kid(math.id, 'withdrawal'), 'cancelled')).toBe(false);
    // 還沒排定的：帳單沒有少收過
    const waiting = await student();
    await enrollOnly(waiting, math.id, '01-20');
    expect(await set(await trial(waiting, math, [], 'pending'), 'cancelled')).toBe(false);
    // 買堂數的：扣幾堂照紀錄即時算，沒有開好的金額要改
    const pack = await student();
    const request = await trial(pack, math, ['01-20']);
    await q(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
       values ($1, $2, $3, 'active', 'session_pack', $4)`,
      [ctx.orgId, math.id, pack, d('01-20')],
    );
    expect(await set(request, 'cancelled')).toBe(false);
    const move = async (request: string) =>
      (
        await send('POST', `/api/parent-requests/trial/${request}/schedule`, {
          classId: art.id,
          sessionIds: [art.at['01-20']],
        })
      ).body['data']?.enrolled;
    expect(await move(await kid(math.id))).toBe(true);
    expect(await move(await kid(null))).toBe(false);
  });
});
