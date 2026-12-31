import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { changeBilling } from '../lib/change-billing';
import { classDays } from '../lib/class-days';
import { applyClassEnd } from '../lib/class-end';
import { approveEnrollmentRequest } from '../lib/enrollment-approve';
import { directEnrollWithFirstInvoice } from '../lib/enrollment-first-invoice';
import { PERMISSIONS } from '../lib/permissions';
import { periodMoves } from '../lib/period-moves';
import { withTx } from '../lib/pg-tx';
import { fetchUpcomingPeriods } from '../lib/staff-digests';
import { createServiceClientFromEnv } from '../lib/supabase';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { planSettlement } from '../lib/withdraw-settlement';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * 按天折算的頭尾看班（#3501，#3476 定案），對真的本機 Postgres 跑。
 *
 * 分母＝期初／班開始日取晚的 → 期末／班「原本的結束日」取早的；讀的天數再限到班現在的結束日。
 * 原本的結束日＝真的有取消課的收班之前的結束日與現在的結束日，取最晚的。收掉又重開，停的那段不收。
 * 期＝明年 1 月、期繳 3,000；班的課在 1/6、13、20、27、30。收班走真的 `applyClassEnd`。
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
 * 明年以後第一個二月 28 天的年份（台北的年份，#3713）：班還沒結束，才能真的報名、收班；
 * 下面「2/15 才報名＝14÷28」寫死二月 28 天
 */
const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const THIS_YEAR = Number(getCurrentTaipeiDateString().slice(0, 4));
let Y = THIS_YEAR + 1;
while (isLeap(Y)) Y += 1;
/** 去年（真的去年，不是 Y 的前一年）：「已結束」「已開始」看資料庫的今天 */
const LAST_YEAR = THIS_YEAR - 1;
/**
 * 程式的「今天」固定在那年 1 月前幾天（這支契約寫成時的日子）：整批開帳只預覽 45 天內開始的期，
 * 二月那期也要在窗內（#3713：不固定的話只有 11/17–12/31 會綠）。資料庫的今天照真的走，一樣早於 1 月
 */
/** 下面幾則自己撥時鐘的，撥完回到這裡（不是回真的今天） */
const pinToday = () =>
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${Y - 1}-12-28T12:00:00+08:00`) });
beforeAll(pinToday);
afterAll(() => {
  vi.useRealTimers();
});
const d = (day: string) => `${Y}-${day}`;
const JAN = { start: d('01-01'), end: d('01-31') };
const FROM = d('01-01');

run('按天折算看班的起訖日（#3501）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { course: '', campus: '', period: '', calendar: '', term: '' };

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
  const student = () =>
    one("insert into students (org_id, name, grade) values ($1, '小明', 'J2')", [ctx.orgId]);
  const klass = async (dates: { start?: string; end?: string } = {}) => {
    const id = await one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       values ($1, $2, $3, '班' || gen_random_uuid(), $4, $5)`,
      [ctx.orgId, fx.campus, fx.course, dates.start ?? null, dates.end ?? null],
    );
    for (const day of ['01-06', '01-13', '01-20', '01-27', '01-30'].map(d)) {
      if (day < (dates.start ?? '')) continue;
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '18:00', '20:00', 'scheduled', 'unassigned')`,
        [ctx.orgId, id, day],
      );
    }
    return id;
  };
  const read = async (classId: string, from = FROM, to: string | null = null) => {
    const studentId = await student();
    const id = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id, effective_from, effective_to)
       values ($1, $2, $3, 'active', 'period', $4, $5, $6)`,
      [ctx.orgId, classId, studentId, fx.term, from, to],
    );
    return { id, studentId, classId };
  };
  type Reading = Awaited<ReturnType<typeof read>>;
  const end = async (classId: string, day: string) => {
    const done = await withTx(pool!, (db) =>
      applyClassEnd(db, {
        orgId: ctx.orgId,
        classId,
        userId: ctx.userId,
        today: d('01-02'),
        now: '12:00:00',
        endDate: d(day),
        deactivate: false,
        reason: '收班',
        batchId: crypto.randomUUID(),
        actorName: null,
      }),
    );
    if (typeof done === 'string') throw new Error(done);
  };
  /** 重開（#3469 還沒進來，照它要寫的兩欄）：那天起的課恢復到新的結束日，報名接回去 */
  const reopen = async (classId: string, day: string, to: string | null) => {
    await q(
      'update class_end_runs set reopened_at = $2, reopened_to = $3 where class_id = $1 and reopened_at is null',
      [classId, `${d(day)}T10:00:00+08:00`, to],
    );
    await q('update classes set end_date = $2 where id = $1', [classId, to]);
    await q(
      `update sessions set status = 'scheduled'
        where class_id = $1 and session_date >= $2 and ($3::date is null or session_date <= $3::date)`,
      [classId, d(day), to],
    );
    await q("update enrollments set status = 'active', effective_to = $2 where class_id = $1", [
      classId,
      to,
    ]);
  };

  const batch = async () => {
    const res = await send('POST', '/api/billing-runs/preview', { billingPeriodId: fx.period });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body['tuitionTotal'] as number;
  };
  /** 整批開帳、報名試算、報名第一張、家長續課預估，照同一段起訖各算一次 */
  const everywhere = async (reading: Reading) => {
    const [row] = await q<{ from: string; to: string | null }>(
      'select effective_from::text as "from", effective_to::text as "to" from enrollments where id = $1',
      [reading.id],
    );
    const { from, to } = row!;
    const run = await batch();
    const preview = await send('POST', '/api/enrollments/proration-preview', {
      billingMode: 'period',
      feeTemplateId: fx.term,
      effectiveFrom: from,
      ...(to ? { effectiveTo: to } : {}),
      classId: reading.classId,
    });
    ctx.child = reading.studentId;
    const renewal = await send('GET', `/api/me/renewal-preview?childId=${reading.studentId}`);
    ctx.child = null;
    const first = await directEnrollWithFirstInvoice(pool!, {
      orgId: ctx.orgId,
      userId: ctx.userId,
      studentId: await student(),
      classId: reading.classId,
      scope: null,
      billingMode: 'period',
      feeTemplateId: fx.term,
      agreedAmount: null,
      adjustmentNote: null,
      effectiveFrom: from,
      effectiveTo: to,
      amount: null,
      amountNote: null,
      issuedAt: from,
      dueDate: null,
      sessionCount: null,
      notes: null,
      canSetPrice: true,
    });
    return {
      整批開帳: run,
      試算: preview.body['amount'],
      第一張: first.status === 'done' ? first.amount : first.status,
      續課預估: renewal.body['data']?.items[0]?.estimatedAmount,
    };
  };
  const all = (amount: number) => ({
    整批開帳: amount,
    試算: amount,
    第一張: amount,
    續課預估: amount,
  });

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name, proration_basis) values ('#3501 契約：按天看班', 'days')",
      [],
    );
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
    fx.period = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '一月', $3, $4)`,
      [ctx.orgId, fx.calendar, JAN.start, JAN.end],
    );
    fx.term = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id) values ($1, '期繳', 'period', 3000, $2)`,
      [ctx.orgId, fx.calendar],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of [
      'invoices',
      'enrollment_end_snapshots',
      'class_end_runs',
      'enrollments',
      'schedule_changes',
      'sessions',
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
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  it.each<[string, { start?: string; end?: string }, string, string | null, number]>([
    ['班到 1/30、整月都在 → 3,000（不是 30÷31＝2,903）', { end: '01-30' }, '01-01', null, 3000],
    ['同上，報名的結束日也寫 1/30 → 3,000', { end: '01-30' }, '01-01', '01-30', 3000],
    ['自己 1/20 結束 → 20÷30＝2,000', { end: '01-30' }, '01-01', '01-20', 2000],
    ['1/15 加入 → 16÷30＝1,600', { end: '01-30' }, '01-15', null, 1600],
    ['班 1/15 開始、那天加入 → 3,000', { start: '01-15' }, '01-15', null, 3000],
    ['班 1/15 開始、1/20 加入 → 12÷17＝2,118', { start: '01-15' }, '01-20', null, 2118],
  ])('沒收班，%s', async (_name, dates, from, to, amount) => {
    const classId = await klass({
      ...(dates.start ? { start: d(dates.start) } : {}),
      ...(dates.end ? { end: d(dates.end) } : {}),
    });
    expect(await everywhere(await read(classId, d(from), to && d(to)))).toEqual(all(amount));
  });

  it.each<[string, string | null, string[], string, number]>([
    ['原 1/30、1/15 收 → 15÷30＝1,500', '01-30', ['01-15'], '01-01', 1500],
    ['原 1/30、1/15 收、1/8 加入 → 8÷30＝800', '01-30', ['01-15'], '01-08', 800],
    ['原本沒設、1/25 收 → 25÷31＝2,419', null, ['01-25'], '01-01', 2419],
    ['原 3/31、先收到 1/25 再收到 1/15 → 15÷31＝1,452', '03-31', ['01-25', '01-15'], '01-01', 1452],
    // 沒取消課＝本來就排到那天；分母不排除這種會變 30÷31＝2,903
    ['原本沒設、補填 1/30、沒有課被取消 → 3,000', null, ['01-30'], '01-01', 3000],
  ])('收班，%s', async (_name, original, ends, from, amount) => {
    const classId = await klass(original ? { end: d(original) } : {});
    const reading = await read(classId, d(from));
    for (const day of ends) await end(classId, day);
    expect(await everywhere(reading)).toEqual(all(amount));
  });

  // 收班當下還沒報名的，自己沒有結束日：只能靠班現在的結束日擋
  it('已設定 1/15 收班、之後才報名 1/8 起：8÷30＝800，不是讀到 1/30 的 23 天 2,300', async () => {
    const classId = await klass({ end: d('01-30') });
    await end(classId, '01-15');
    expect(await everywhere(await read(classId, d('01-08')))).toEqual(all(800));
  });

  it('自己 1/20 結束、班 1/30 結束之後才開帳：一樣 2,000', async () => {
    const classId = await klass({ end: d('01-30') });
    await read(classId, FROM, d('01-20'));
    expect(await batch()).toBe(2000);
    await end(classId, '01-28');
    expect(await batch()).toBe(2000);
  });

  it('收掉又重開，停的那段不收：原 1/30 重開到 1/28＝19÷30；原本沒設＝22÷31；收兩次只扣一次', async () => {
    const a = await klass({ end: d('01-30') });
    const first = await read(a);
    await end(a, '01-15');
    await reopen(a, '01-25', d('01-28'));
    expect(await everywhere(first)).toEqual(all(1900));

    await clear();
    const b = await klass();
    const second = await read(b);
    await end(b, '01-15');
    await reopen(b, '01-25', null);
    expect(await everywhere(second)).toEqual(all(2129));

    // 先收到 1/18、再收到 1/15：停的是 1/16–1/24 這 9 天，不是 9＋6 天
    await clear();
    const c = await klass();
    const third = await read(c);
    await end(c, '01-18');
    await end(c, '01-15');
    await reopen(c, '01-25', null);
    expect(await everywhere(third)).toEqual(all(2129));
  });

  // 沒取消課＝本來就排到那天：結束日所在那期照原價；下一期從重開那天算
  it('1/30 自然結束、2/10 重開：1 月補開照原價 3,000（不是 2,903），2 月 19÷28＝2,036', async () => {
    const classId = await klass({ end: d('01-30') });
    await end(classId, '01-30');
    const reading = await read(classId);
    expect(await batch()).toBe(3000); // 重開前開、重開後才補開，同一個金額
    await reopen(classId, '02-10', d('03-31'));
    expect(await everywhere(reading)).toEqual(all(3000));

    await q('delete from invoices where org_id = $1', [ctx.orgId]);
    await q('update billing_periods set start_date = $2, end_date = $3 where id = $1', [
      fx.period,
      d('02-01'),
      d('02-28'),
    ]);
    try {
      // 重開過、這期還沒排課：先不開（#3469）；排了才收，金額照天數
      expect(await batch()).toBe(0);
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '18:00', '20:00', 'scheduled', 'unassigned')`,
        [ctx.orgId, classId, d('02-16')],
      );
      expect(await batch()).toBe(2036);
    } finally {
      await q('update billing_periods set start_date = $2, end_date = $3 where id = $1', [
        fx.period,
        JAN.start,
        JAN.end,
      ]);
    }
  });

  it('只往後延（1/30 → 3/31）：分母照現在的，1 月全收、1/15 加入＝17÷31', async () => {
    const classId = await klass({ end: d('03-31') });
    await q(
      `insert into class_end_runs (org_id, class_id, class_end_date_before, end_date, reopened_at, reopened_to)
       values ($1, $2, $3, $3, $4, $5)`,
      [ctx.orgId, classId, d('01-30'), `${d('01-10')}T10:00:00+08:00`, d('03-31')],
    );
    await read(classId);
    expect(await batch()).toBe(3000);
    await read(classId, d('01-15'));
    expect(await batch()).toBe(3000 + 1645);
  });

  it('按堂的機構、還沒排課退回按天：同一套頭尾', async () => {
    await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    try {
      const classId = await klass({ end: d('01-30') });
      await q('delete from sessions where class_id = $1', [classId]);
      expect(await everywhere(await read(classId, d('01-15')))).toEqual(all(1600));
    } finally {
      await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    }
  });

  /** 開課前先收新生（#3529）：1/20 報名、第一堂 2/10，每堂週三 */
  describe('報名早於開課：第一張算在開課那期', () => {
    const more = { feb: '', monthly: '' };
    beforeAll(async () => {
      more.feb = await one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, '二月', $3, $4)`,
        [ctx.orgId, fx.calendar, d('02-01'), d('02-28')],
      );
      more.monthly = await one(
        "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, '月繳', 'monthly', 3000)",
        [ctx.orgId],
      );
    });
    afterAll(async () => {
      await clear();
      await q('delete from billing_periods where id = $1', [more.feb]);
      await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    });
    beforeEach(() =>
      q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]),
    );

    type Mode = 'monthly' | 'period';
    const FEES = { monthly: () => more.monthly, period: () => fx.term };
    /** 開課日沒填時，1/13 停掉的那堂不算第一堂 */
    const newClass = async (start: string | null, days = ['02-10', '02-17', '02-24']) => {
      const id = await klass(start ? { start: d(start) } : {});
      await q('delete from sessions where class_id = $1', [id]);
      const rows = [
        ...(days.length ? [['01-13', 'cancelled']] : []),
        ...days.map((x) => [x, 'scheduled']),
      ];
      for (const [day, status] of rows) {
        await q(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
           values ($1, $2, $3, '18:00', '20:00', $4, 'unassigned')`,
          [ctx.orgId, id, d(day!), status],
        );
      }
      return id;
    };
    const enroll = async (
      classId: string,
      mode: Mode,
      extra: { agreedAmount?: number; adjustmentNote?: string; from?: string } = {},
    ) => {
      const done = await directEnrollWithFirstInvoice(pool!, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        studentId: await student(),
        classId,
        scope: null,
        billingMode: mode,
        feeTemplateId: FEES[mode](),
        agreedAmount: extra.agreedAmount ?? null,
        adjustmentNote: extra.adjustmentNote ?? null,
        effectiveFrom: extra.from ?? d('01-20'),
        effectiveTo: null,
        amount: null,
        amountNote: null,
        issuedAt: d('01-20'),
        dueDate: null,
        sessionCount: null,
        notes: null,
        canSetPrice: true,
      });
      if (done.status !== 'done') throw new Error(done.status);
      return done;
    };
    /** 這班開出來的學費：哪一期（月）、多少 */
    const billed = (classId: string) =>
      q<{ when: string; amount: number }>(
        `select coalesce(p.name, ii.period_month::text) as when, ii.amount::int as amount
           from invoice_items ii
           join invoices i on i.id = ii.invoice_id and i.voided_at is null
           join enrollments e on e.id = ii.enrollment_id
           left join billing_periods p on p.id = ii.billing_period_id
          where e.class_id = $1 order by 1`,
        [classId],
      );
    const FEB = { monthly: d('02-01'), period: '二月' };
    const RUNS = (mode: Mode) =>
      mode === 'period'
        ? [{ billingPeriodId: fx.period }, { billingPeriodId: more.feb }]
        : [{ periodMonth: d('01') }, { periodMonth: d('02') }];
    /** 整批開帳預覽，先一月、再二月 */
    const runs = async (mode: Mode) => {
      const totals: Array<{ students: number; amount: number }> = [];
      // 月繳還沒到那個月不能開：把時鐘撥到二月
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${d('02-15')}T04:00:00Z`) });
      try {
        for (const body of RUNS(mode)) {
          const res = await send('POST', '/api/billing-runs/preview', body);
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          totals.push({
            students: res.body['tuitionEnrollments'] as number,
            amount: res.body['tuitionTotal'] as number,
          });
        }
      } finally {
        pinToday();
      }
      return totals;
    };
    const NONE = { students: 0, amount: 0 };

    /** 每週在 `lesson` 那個星期幾上課的時段 */
    const slot = (classId: string, lesson: string, from: string, to: string | null = null) =>
      q(
        `insert into schedules (class_id, weekday, start_time, end_time, effective_from, effective_to)
         values ($1, extract(isodow from $2::date), '18:00', '20:00', $3, $4)`,
        [classId, lesson, from, to],
      );

    /** 四種「2/10 才開課」 */
    const OPENINGS = {
      '開課日填 2/10': () => newClass('02-10'),
      '開課日沒填、第一堂 2/10': () => newClass(null),
      '開課日填 1/30、第一堂 2/10': () => newClass('01-30'),
      '開課日沒填、課還沒產生、固定課表 2/10 起': async () => {
        const id = await newClass(null, []);
        // 時段 2/8 就生效，第一次輪到上課是 2/10（#3531）
        await slot(id, d('02-10'), d('02-08'));
        return id;
      },
    };
    const CASES = (['days', 'sessions'] as const).flatMap((basis) =>
      (Object.keys(OPENINGS) as Array<keyof typeof OPENINGS>).flatMap((opening) =>
        (['period', 'monthly'] as const).map((mode) => [basis, opening, mode] as const),
      ),
    );

    it.each(CASES)(
      '折算 %s、%s、%s：第一張二月 3,000，一月二月都不再開；沒開過第一張的也只有二月 3,000',
      async (basis, opening, mode) => {
        await q('update organizations set proration_basis = $2 where id = $1', [ctx.orgId, basis]);
        const classId = await OPENINGS[opening]();
        const preview = await send('POST', '/api/enrollments/proration-preview', {
          billingMode: mode,
          effectiveFrom: d('01-20'),
          classId,
          feeTemplateId: FEES[mode](),
        });
        expect(preview.body).toEqual({
          fullAmount: 3000,
          amount: 3000,
          note: null,
          periodLabel: mode === 'monthly' ? '2 月' : '二月',
          opensOn: d('02-10'),
          nextLessonOn: null,
          trialCount: 0,
        });
        await enroll(classId, mode);
        expect(await billed(classId)).toEqual([{ when: FEB[mode], amount: 3000 }]);
        await q("update enrollments set status = 'active' where class_id = $1", [classId]);
        expect(await runs(mode)).toEqual([NONE, NONE]);

        await q('delete from invoices where org_id = $1', [ctx.orgId]);
        expect(await runs(mode)).toEqual([NONE, { students: 1, amount: 3000 }]);
      },
    );

    const opening = async (...classIds: string[]) => {
      const days = await classDays(pool!, { orgId: ctx.orgId, classIds });
      return classIds.map((id) => days.get(id)?.opensOn);
    };
    it('一次查多班；第一堂取消，開課日往後移到下一堂；已開課很久的班取消後面的不變', async () => {
      const soon = await newClass('02-01');
      const old = await newClass('01-06', ['01-06', '02-10', '02-17']);
      const none = await newClass(null, []);
      expect(await opening(soon, old, none)).toEqual([d('02-10'), d('01-06'), null]);
      await q(
        "update sessions set status = 'cancelled' where class_id = any($1::uuid[]) and session_date = $2",
        [[soon, old], d('02-10')],
      );
      expect(await opening(soon, old, none)).toEqual([d('02-17'), d('01-06'), null]);
    });

    it('第一堂 1/27 調到 2/3：照原本那天歸期，開課日是 1/27', async () => {
      const classId = await newClass(null, ['02-03', '02-10']);
      await q(
        `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
         select org_id, id, 'reschedule', 'single', $2 from sessions where class_id = $1 and session_date = $3`,
        [classId, d('01-27'), d('02-03')],
      );
      expect(await opening(classId)).toEqual([d('01-27')]);
    });

    it('開課前加開一堂不算開課；第一堂停課、已經補課，仍照停掉那天', async () => {
      const extra = await newClass(null, ['01-27', '02-10']);
      await q(
        `insert into schedule_changes (org_id, session_id, change_type, operation_source)
         select org_id, id, 'creation', 'single' from sessions where class_id = $1 and session_date = $2`,
        [extra, d('01-27')],
      );
      /** `day` 那堂是 `cancelled` 那堂的補課 */
      const makeUp = async (classId: string, cancelled: string, day: string) => {
        await q(
          "update sessions set status = 'cancelled' where class_id = $1 and session_date = $2",
          [classId, d(cancelled)],
        );
        await q(
          `update sessions set makeup_for_session_id =
                    (select id from sessions where class_id = $1 and session_date = $2)
            where class_id = $1 and session_date = $3`,
          [classId, d(cancelled), d(day)],
        );
      };
      const later = await newClass(null, ['02-03', '02-10']);
      await makeUp(later, '01-13', '02-03');
      const ahead = await newClass(null, ['01-27', '02-10', '02-17']);
      await makeUp(ahead, '02-10', '01-27');
      expect(await opening(extra, later, ahead)).toEqual([d('02-10'), d('01-13'), d('02-10')]);
    });

    it('班 1/6 就開課、2/15 才報名：算在二月，14÷28＝1,500，不寫開課日', async () => {
      const classId = await newClass('01-06', ['01-06', '02-10', '02-17']);
      const preview = await send('POST', '/api/enrollments/proration-preview', {
        billingMode: 'monthly',
        effectiveFrom: d('02-15'),
        classId,
        feeTemplateId: more.monthly,
      });
      expect(preview.body).toMatchObject({ amount: 1500, periodLabel: '2 月', opensOn: null });
    });

    it('開課那期還沒建：擋下，報名與帳單都沒寫；不往後面的期挑', async () => {
      const classId = await newClass('03-10', ['03-10']);
      await one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date) values ($1, $2, '四月', $3, $4)`,
        [ctx.orgId, fx.calendar, d('04-01'), d('04-30')],
      );
      try {
        const res = await send('POST', '/api/enrollments', {
          classId,
          studentId: await student(),
          billingMode: 'period',
          feeTemplateId: fx.term,
          effectiveFrom: d('01-20'),
          firstInvoice: {},
        });
        expect(res).toEqual({
          status: 409,
          body: {
            code: 'NO_BILLING_PERIOD',
            error: '這班 3/10 開課，「單月」還沒有包含 3/10 的收費期間。請先建立，再報名',
          },
        });
        expect(await q('select id from enrollments where class_id = $1', [classId])).toEqual([]);
        expect(await q('select id from invoices where org_id = $1', [ctx.orgId])).toEqual([]);

        // 待繳費的月繳改成期繳：一樣擋，原本那張不動
        const { enrollmentId } = await enroll(classId, 'monthly');
        const change = await send('POST', `/api/enrollments/${enrollmentId}/billing/preview`, {
          billingMode: 'period',
          feeTemplateId: fx.term,
          agreedAmount: null,
          adjustmentNote: null,
          sessionCount: null,
        });
        expect(change).toEqual({
          status: 409,
          body: {
            code: 'no-billing-period',
            error: '這班 3/10 開課，「單月」還沒有包含 3/10 的收費期間。請先建立，再存一次',
          },
        });
        expect(await billed(classId)).toEqual([{ when: d('03-01'), amount: 3000 }]);
      } finally {
        await q("delete from billing_periods where org_id = $1 and name = '四月'", [ctx.orgId]);
      }
    });

    it.each(['period', 'monthly'] as const)(
      '批次報名、核准申請，%s：一樣是二月 3,000',
      async (mode) => {
        const classId = await newClass(null);
        const many = await send('POST', '/api/enrollments/batch', {
          classId,
          studentIds: [await student(), await student()],
          effectiveFrom: d('01-20'),
          billingMode: mode,
          feeTemplateId: FEES[mode](),
        });
        expect(many.status, JSON.stringify(many.body)).toBe(200);
        const requestId = await one(
          `insert into enrollment_requests (org_id, student_id, class_id, status, requested_by)
         values ($1, $2, $3, 'pending', $4)`,
          [ctx.orgId, await student(), classId, ctx.userId],
        );
        const approved = await approveEnrollmentRequest(pool!, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          requestId,
          scope: null,
          billingMode: mode,
          feeTemplateId: FEES[mode](),
          agreedAmount: null,
          adjustmentNote: null,
          effectiveFrom: d('01-20'),
          amount: null,
          amountNote: null,
          issuedAt: d('01-20'),
          dueDate: null,
          sessionCount: null,
          canSetPrice: true,
        });
        expect(approved).toMatchObject({ status: 'done', amount: 3000 });
        expect(await billed(classId)).toEqual(
          Array.from({ length: 3 }, () => ({ when: FEB[mode], amount: 3000 })),
        );
        await q('delete from enrollment_requests where org_id = $1', [ctx.orgId]);
      },
    );

    it('待繳費改計費方式：月繳換期繳、再換回來，重開的都在二月', async () => {
      const classId = await newClass(null);
      const { enrollmentId } = await enroll(classId, 'monthly');
      for (const mode of ['period', 'monthly'] as const) {
        const input = {
          orgId: ctx.orgId,
          userId: ctx.userId,
          enrollmentId,
          today: d('01-20'),
          billingMode: mode,
          feeTemplateId: FEES[mode](),
          agreedAmount: null,
          adjustmentNote: null,
          sessionCount: null,
        };
        const plan = await changeBilling(pool!, input);
        if (!plan.ok) throw new Error(JSON.stringify(plan.reason));
        const res = await changeBilling(pool!, input, plan.plan);
        expect(res).toMatchObject({ ok: true });
        expect(await billed(classId)).toEqual([{ when: FEB[mode], amount: 3000 }]);
      }
    });

    it.each(['02-10', null])(
      '免收生（開課日 %s）：0 元單開在二月，一月不再開一張 0 元',
      async (start) => {
        const classId = await newClass(start);
        await enroll(classId, 'period', { agreedAmount: 0, adjustmentNote: '員工子女' });
        expect(await billed(classId)).toEqual([{ when: '二月', amount: 0 }]);
        expect(await runs('period')).toEqual([NONE, NONE]);
      },
    );

    // #3477：退班不再由系統算該收多少，只列上了幾堂／幾天給財務看
    it('開課前就退班：一堂都沒上', async () => {
      const classId = await newClass(null);
      const { enrollmentId } = await enroll(classId, 'period');
      await q("update enrollments set status = 'active' where id = $1", [enrollmentId]);
      const done = await planSettlement(pool!, {
        orgId: ctx.orgId,
        enrollmentId,
        today: d('01-25'),
        now: '23:00',
        lastDay: d('01-25'),
      });
      if (!done.ok) throw new Error(done.reason);
      expect(done.plan.invoices.map((i) => i.usage.used)).toEqual([0]);
    });

    /** #3531：期間裡沒有任何課＝日期填錯，不是免收 */
    describe('生效迄早於開課日、或早於生效起：擋下', () => {
      let pack = '';
      beforeAll(async () => {
        pack = await one(
          "insert into fee_templates (org_id, name, billing_mode, amount, session_count) values ($1, '堂數', 'session_pack', 3000, 10)",
          [ctx.orgId],
        );
      });
      const plan = (mode: Mode | 'session_pack') => ({
        billingMode: mode,
        feeTemplateId: mode === 'session_pack' ? pack : FEES[mode](),
      });
      /** 直接報名：什麼都沒填、寫了 0 元的原因、免收生 */
      const tries = async (classId: string, mode: Mode | 'session_pack', to: string) => {
        const sessions = mode === 'session_pack' ? { sessionCount: 10 } : {};
        const out = [];
        for (const extra of [
          { firstInvoice: sessions },
          { firstInvoice: { ...sessions, amount: 0, amountNote: '沒有課' } },
          { firstInvoice: sessions, agreedAmount: 0, adjustmentNote: '員工子女' },
        ]) {
          out.push(
            await send('POST', '/api/enrollments', {
              classId,
              studentId: await student(),
              ...plan(mode),
              effectiveFrom: d('01-20'),
              effectiveTo: d(to),
              ...extra,
            }),
          );
        }
        return out;
      };
      const preview = (classId: string, mode: Mode, to: string) =>
        send('POST', '/api/enrollments/proration-preview', {
          classId,
          ...plan(mode),
          effectiveFrom: d('01-20'),
          effectiveTo: d(to),
        });
      const blocked = (error: string) => ({
        status: 400,
        body: { code: 'EFFECTIVE_TO_TOO_EARLY', error },
      });
      const NO_LESSON = blocked('生效迄 2/5 早於開課日 2/10，這段期間沒有課，請改生效迄');
      const BACKWARDS = blocked('生效迄不能早於生效起');
      const nothingWritten = async (classId: string) => {
        expect(await q('select id from enrollments where class_id = $1', [classId])).toEqual([]);
        expect(await q('select id from invoices where org_id = $1', [ctx.orgId])).toEqual([]);
      };

      it.each(['monthly', 'period', 'session_pack'] as const)(
        '%s：寫了原因、免收生也擋，什麼都沒寫',
        async (mode) => {
          const classId = await newClass('02-10');
          expect(await tries(classId, mode, '02-05')).toEqual([NO_LESSON, NO_LESSON, NO_LESSON]);
          expect(await tries(classId, mode, '01-10')).toEqual([BACKWARDS, BACKWARDS, BACKWARDS]);
          if (mode !== 'session_pack') {
            expect(await preview(classId, mode, '02-05')).toEqual(NO_LESSON);
            expect(await preview(classId, mode, '01-10')).toEqual(BACKWARDS);
          }
          await nothingWritten(classId);
        },
      );

      it('開課那期還沒建，也先說日期不對，不叫人去建期', async () => {
        const classId = await newClass('03-10', ['03-10']);
        const text = blocked('生效迄 2/5 早於開課日 3/10，這段期間沒有課，請改生效迄');
        expect((await tries(classId, 'period', '02-05'))[0]).toEqual(text);
        expect(await preview(classId, 'period', '02-05')).toEqual(text);
        await nothingWritten(classId);
      });

      it('生效迄就是開課日：收得進來，按堂 3 堂上 1 堂＝1,000', async () => {
        await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
        const classId = await newClass('02-10');
        expect((await preview(classId, 'monthly', '02-10')).body).toMatchObject({ amount: 1000 });
        expect((await tries(classId, 'monthly', '02-10'))[0]!.status).toBe(201);
        expect(await billed(classId)).toContainEqual({ when: d('02-01'), amount: 1000 });
      });

      it('班已經開課、只報一天（生效迄＝生效起）：不擋', async () => {
        const classId = await newClass('01-06', ['01-06', '01-20']);
        expect((await tries(classId, 'monthly', '01-20'))[0]!.status).toBe(201);
      });
    });

    /** #3531：班 1/6 就開課、1 月 4 堂（1/13 停課），1/28 才報名，下一堂 2/3 */
    describe('按堂、月底報名、這個月已經沒課：第一張開在下一堂課那期', () => {
      const JANUARY = ['01-06', '01-20', '01-27'];
      const LESSONS = [...JANUARY, '02-03', '02-10', '02-17', '02-24'];
      const LATE = d('01-28');
      const FEB_END = new Date(Date.UTC(Y, 2, 0)).getUTCDate();
      beforeEach(() =>
        q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]),
      );
      const endClass = (classId: string, day: string) =>
        q('update classes set end_date = $2 where id = $1', [classId, d(day)]);
      const move = async (classId: string, from: string, to: string) => {
        await q(
          `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
           select org_id, id, 'reschedule', 'single', session_date from sessions
            where class_id = $1 and session_date = $2`,
          [classId, d(from)],
        );
        await q('update sessions set session_date = $3 where class_id = $1 and session_date = $2', [
          classId,
          d(from),
          d(to),
        ]);
      };
      const preview = (classId: string, mode: Mode, extra: Record<string, unknown> = {}) =>
        send('POST', '/api/enrollments/proration-preview', {
          billingMode: mode,
          effectiveFrom: LATE,
          classId,
          feeTemplateId: FEES[mode](),
          ...extra,
        });
      const direct = async (classId: string, mode: Mode, extra: Record<string, unknown> = {}) =>
        send('POST', '/api/enrollments', {
          classId,
          studentId: await student(),
          billingMode: mode,
          feeTemplateId: FEES[mode](),
          effectiveFrom: LATE,
          firstInvoice: {},
          ...extra,
        });
      const batchOf = async (classId: string, mode: Mode) =>
        send('POST', '/api/enrollments/batch', {
          classId,
          studentIds: [await student(), await student()],
          effectiveFrom: LATE,
          billingMode: mode,
          feeTemplateId: FEES[mode](),
        });
      const copy = async (classId: string, mode: Mode) => {
        const source = await newClass('01-06', ['01-06']);
        await read(source);
        // 複製名單沒有生效日可填，一律從今天起
        vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${LATE}T04:00:00Z`) });
        try {
          return await send('POST', '/api/enrollments/copy-from-class', {
            targetClassId: classId,
            sourceClassId: source,
            statuses: ['active'],
            billingMode: mode,
            feeTemplateId: FEES[mode](),
          });
        } finally {
          pinToday();
        }
      };
      const approve = async (classId: string, mode: Mode) => {
        const requestId = await one(
          `insert into enrollment_requests (org_id, student_id, class_id, status, requested_by)
           values ($1, $2, $3, 'pending', $4)`,
          [ctx.orgId, await student(), classId, ctx.userId],
        );
        try {
          return await send('POST', `/api/parent-requests/enrollment/${requestId}/approve`, {
            billingMode: mode,
            feeTemplateId: FEES[mode](),
            effectiveFrom: LATE,
          });
        } finally {
          await q('delete from enrollment_requests where org_id = $1', [ctx.orgId]);
        }
      };
      const statuses = (classId: string) =>
        q<{ status: string }>('select status::text from enrollments where class_id = $1', [
          classId,
        ]).then((rows) => rows.map((r) => r.status));
      const nothingWritten = async (classId: string) => {
        expect(await statuses(classId)).toEqual([]);
        expect(await q('select id from invoices where org_id = $1', [ctx.orgId])).toEqual([]);
      };

      it.each(['monthly', 'period'] as const)(
        '%s：試算、直接報名、批次、複製名單、核准都是二月 3,000、待繳費；一月二月都不再開',
        async (mode) => {
          const classId = await newClass('01-06', LESSONS);
          expect((await preview(classId, mode)).body).toEqual({
            fullAmount: 3000,
            amount: 3000,
            note: null,
            periodLabel: mode === 'monthly' ? '2 月' : '二月',
            opensOn: null,
            nextLessonOn: d('02-03'),
            trialCount: 0,
          });
          const done = [
            await direct(classId, mode),
            await batchOf(classId, mode),
            await copy(classId, mode),
            await approve(classId, mode),
          ];
          expect(done.map((r) => r.status)).toEqual([201, 200, 200, 200]);
          expect(await billed(classId)).toEqual(
            Array.from({ length: 5 }, () => ({ when: FEB[mode], amount: 3000 })),
          );
          expect(new Set(await statuses(classId))).toEqual(new Set(['pending_payment']));
          await q(
            "update enrollments set status = 'withdrawal' where class_id <> $1 and org_id = $2",
            [classId, ctx.orgId],
          );
          await q("update enrollments set status = 'active' where class_id = $1", [classId]);
          expect(await runs(mode)).toEqual([NONE, NONE]);
        },
      );

      it('1/27 那堂調到 2/3：還是一月的課，第一張一月 750，不跳到二月', async () => {
        const classId = await newClass('01-06', [...JANUARY, '02-10', '02-17']);
        await move(classId, '01-27', '02-03');
        expect((await preview(classId, 'monthly')).body).toMatchObject({
          amount: 750,
          periodLabel: '1 月',
          nextLessonOn: null,
        });
        await enroll(classId, 'monthly', { from: LATE });
        expect(await billed(classId)).toEqual([{ when: d('01-01'), amount: 750 }]);
      });

      it('下一堂是 2/24 的課、調到 3/3 上：還是二月的課，第一張二月 3,000', async () => {
        const classId = await newClass('01-06', [...JANUARY, '02-24', '03-10']);
        await move(classId, '02-24', '03-03');
        expect((await preview(classId, 'monthly')).body).toMatchObject({
          amount: 3000,
          periodLabel: '2 月',
          nextLessonOn: d('03-03'),
        });
        await enroll(classId, 'monthly', { from: LATE });
        expect(await billed(classId)).toEqual([{ when: d('02-01'), amount: 3000 }]);
      });

      it('免收生：照舊只有一月一張 0 元，一月不再開一張', async () => {
        const classId = await newClass('01-06', LESSONS);
        await enroll(classId, 'period', {
          from: LATE,
          agreedAmount: 0,
          adjustmentNote: '員工子女',
        });
        expect(await billed(classId)).toEqual([{ when: '一月', amount: 0 }]);
        expect(await runs('period')).toEqual([NONE, { students: 1, amount: 0 }]);
      });

      it('期繳、下一期還沒建：擋下、說下一堂課哪天，什麼都沒寫', async () => {
        const classId = await newClass('01-06', LESSONS);
        await q('delete from billing_periods where id = $1', [more.feb]);
        try {
          const text = '下一堂課在 2/3，「單月」還沒有包含 2/3 的收費期間。請先建立，再報名';
          const blocked = { status: 409, body: { code: 'NO_BILLING_PERIOD', error: text } };
          expect(await preview(classId, 'period')).toEqual(blocked);
          expect(await direct(classId, 'period')).toEqual(blocked);
          expect(await batchOf(classId, 'period')).toEqual(blocked);
          await nothingWritten(classId);
        } finally {
          more.feb = await one(
            `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
             values ($1, $2, '二月', $3, $4)`,
            [ctx.orgId, fx.calendar, d('02-01'), d('02-28')],
          );
        }
      });

      /** 那天看「待開單」：列表與每日通知各一份 */
      const pending = async (day: string) => {
        vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${d(day)}T04:00:00Z`) });
        try {
          const res = await send('GET', '/api/billing-periods/upcoming-unbilled');
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          const digest = await fetchUpcomingPeriods(pool as never, [ctx.orgId], d(day));
          return {
            列表: (res.body['data'] as Array<{ name: string; pendingEnrollmentCount: number }>).map(
              (p) => [p.name, p.pendingEnrollmentCount],
            ),
            通知: digest
              .filter((p) => Number(p.pending_all) > 0)
              .map((p) => [p.name, Number(p.pending_all)]),
          };
        } finally {
          pinToday();
        }
      };
      const QUIET = { 列表: [], 通知: [] };

      it('期繳、繳費轉在籍：一月、二月的待開單都不算他；免收生一月還沒開過的照算', async () => {
        const classId = await newClass('01-06', LESSONS);
        const { enrollmentId } = await enroll(classId, 'period', { from: LATE });
        await q("update enrollments set status = 'active' where id = $1", [enrollmentId]);
        expect(await pending('01-29')).toEqual(QUIET);

        const free = await read(classId, LATE);
        await q('update enrollments set agreed_amount = 0 where id = $1', [free.id]);
        expect((await pending('01-29')).列表).toContainEqual(['一月', 1]);
        expect((await pending('01-29')).通知).toContainEqual(['一月', 1]);
      });

      it('期繳、下一期兩個月長、第一堂在第二個月：整期都要找，第一張開在那期 3,000', async () => {
        const classId = await newClass('01-06', [...JANUARY, '03-10', '03-17']);
        await q('update billing_periods set end_date = $2 where id = $1', [more.feb, d('03-31')]);
        try {
          expect((await preview(classId, 'period')).body).toMatchObject({
            amount: 3000,
            periodLabel: '二月',
            nextLessonOn: d('03-10'),
          });
          expect((await direct(classId, 'period')).status).toBe(201);
          expect(await billed(classId)).toEqual([{ when: '二月', amount: 3000 }]);
        } finally {
          await q('update billing_periods set end_date = $2 where id = $1', [more.feb, d('02-28')]);
        }
      });

      it('月底報名、一月還沒開過：按堂的一月不列待開單；按天的照天數收，一月要列', async () => {
        const classId = await newClass('01-06', LESSONS);
        await read(classId, LATE);
        const february = ['二月', 1];
        expect(await pending('01-29')).toEqual({ 列表: [february], 通知: [february] });
        await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
        const both = [['一月', 1], february];
        expect(await pending('01-29')).toEqual({ 列表: both, 通知: both });
      });

      it('生效迄 2/5、二月第一堂 2/10：二月沒有他的課，不列待開單；生效迄到得了 2/10 才列', async () => {
        const classId = await newClass('01-06', [...JANUARY, '02-10', '02-17', '02-24']);
        const { id } = await read(classId, LATE, d('02-05'));
        expect(await pending('01-29')).toEqual(QUIET);
        await q('update enrollments set effective_to = $2 where id = $1', [id, d('02-10')]);
        expect(await pending('01-29')).toEqual({ 列表: [['二月', 1]], 通知: [['二月', 1]] });
      });

      it('2/10 才開課、第一張已經開在二月：1/22 看待開單，一月二月都不列（#3550）', async () => {
        const classId = await newClass('02-10');
        const { enrollmentId } = await enroll(classId, 'period');
        await q("update enrollments set status = 'active' where id = $1", [enrollmentId]);
        expect(await pending('01-22')).toEqual(QUIET);
      });

      const lastLesson = (error: string) => ({
        status: 400,
        body: { code: 'NO_LESSONS_LEFT', error },
      });
      it.each(['monthly', 'period'] as const)(
        '%s、班 1/31 結束：擋，寫了原因、免收生、批次、複製、核准也擋，什麼都沒寫',
        async (mode) => {
          const classId = await newClass('01-06', JANUARY);
          await endClass(classId, '01-31');
          const blocked = lastLesson('這班 1/31 結束，1/28 以後沒有課了');
          expect(await preview(classId, mode)).toEqual(blocked);
          for (const extra of [
            {},
            { firstInvoice: { amount: 0, amountNote: '不收' } },
            { agreedAmount: 0, adjustmentNote: '員工子女' },
          ]) {
            expect(await direct(classId, mode, extra)).toEqual(blocked);
          }
          expect(await batchOf(classId, mode)).toEqual(blocked);
          expect(await approve(classId, mode)).toEqual(blocked);
          await nothingWritten(classId);
          expect(await copy(classId, mode)).toEqual(blocked);
          expect(await statuses(classId)).toEqual([]);
        },
      );

      it('生效迄 1/31：擋，請他改生效迄；生效迄到得了 2/3 就收二月', async () => {
        const classId = await newClass('01-06', LESSONS);
        const blocked = lastLesson('生效迄 1/31 以前沒有課，請改生效迄');
        const early = { effectiveTo: d('01-31') };
        expect(await preview(classId, 'monthly', early)).toEqual(blocked);
        expect(
          await direct(classId, 'monthly', {
            ...early,
            firstInvoice: { amount: 0, amountNote: '不收' },
          }),
        ).toEqual(blocked);
        await nothingWritten(classId);
        // 2 月 4 堂上 1 堂
        expect((await preview(classId, 'monthly', { effectiveTo: d('02-03') })).body).toMatchObject(
          { amount: 750, periodLabel: '2 月', nextLessonOn: d('02-03') },
        );
      });

      it.each(['monthly', 'period'] as const)(
        '%s、班沒有結束日、往後都還沒排課：0 元要寫原因，句子寫還沒排的那段',
        async (mode) => {
          const classId = await newClass('01-06', JANUARY);
          const range = `1/28 到 2/${FEB_END} 還沒有排課`;
          expect((await preview(classId, mode)).body).toMatchObject({
            amount: 0,
            note: range,
            periodLabel: mode === 'monthly' ? '1 月' : '一月',
            nextLessonOn: null,
          });
          expect(await direct(classId, mode)).toEqual({
            status: 400,
            body: {
              code: 'ZERO_AMOUNT_NOTE_REQUIRED',
              error: `${range}，算出來是 0 元，要寫原因（為什麼不收）`,
            },
          });
          expect(await batchOf(classId, mode)).toEqual({
            status: 400,
            body: {
              code: 'ZERO_AMOUNT_NOTE_REQUIRED',
              error: `${range}，算出來是 0 元，要逐筆報名寫原因`,
            },
          });
          await nothingWritten(classId);
          const done = await direct(classId, mode, { firstInvoice: { amountNote: '三月才上' } });
          expect(done.status).toBe(201);
          expect(await billed(classId)).toEqual([
            { when: mode === 'monthly' ? d('01-01') : '一月', amount: 0 },
          ]);
        },
      );

      const scheduledTo = (classId: string, day: string) =>
        q('update classes set sessions_through = $2 where id = $1', [classId, d(day)]);
      it.each([
        ['monthly', null, null],
        ['period', null, null],
        // 時段也只到 1/31：從 2/1 起才是還沒排
        ['monthly', '01-31', null],
        ['period', null, '02-15'],
        ['monthly', '01-31', '02-05'],
      ] as const)(
        '%s、班 2/28 結束、課只排到 1/27（時段到 %s）、生效迄 %s：不擋，0 元要寫原因；二月還是沒排，照天數收',
        async (mode, slotTo, to) => {
          const classId = await newClass('01-06', JANUARY);
          await endClass(classId, '02-28');
          if (slotTo) await slot(classId, d('01-06'), d('01-06'), d(slotTo));
          const until = to ? `2/${Number(to.slice(3))}` : '2/28';
          const range = `${slotTo ? '2/1' : '1/28'} 到 ${until} 還沒有排課`;
          const dates = to ? { effectiveTo: d(to) } : {};
          expect((await preview(classId, mode, dates)).body).toMatchObject({
            amount: 0,
            note: range,
            periodLabel: mode === 'monthly' ? '1 月' : '一月',
          });
          expect(await direct(classId, mode, dates)).toEqual({
            status: 400,
            body: {
              code: 'ZERO_AMOUNT_NOTE_REQUIRED',
              error: `${range}，算出來是 0 元，要寫原因（為什麼不收）`,
            },
          });
          await nothingWritten(classId);
          const noted = { ...dates, firstInvoice: { amountNote: '二月再收' } };
          expect((await direct(classId, mode, noted)).status).toBe(201);
          expect(await statuses(classId)).toEqual(['active']);
          // 3,000 × 天數 ÷ 28
          const february = to === '02-15' ? 1607 : to === '02-05' ? 536 : 3000;
          expect(await runs(mode)).toEqual([NONE, { students: 1, amount: february }]);
        },
      );

      it('課已經排到 2/28、二月真的沒課：擋；班沒有結束日就寫「沒有課」', async () => {
        const classId = await newClass('01-06', JANUARY);
        await scheduledTo(classId, `02-${FEB_END}`);
        expect((await preview(classId, 'monthly')).body).toMatchObject({
          amount: 0,
          note: `1/28 到 2/${FEB_END} 沒有課`,
        });
        await endClass(classId, '02-28');
        const blocked = lastLesson('這班 2/28 結束，1/28 以後沒有課了');
        expect(await preview(classId, 'monthly')).toEqual(blocked);
        expect(await direct(classId, 'monthly')).toEqual(blocked);
        await nothingWritten(classId);
      });

      it('最後一堂 1/27：班 2/2 結束（差 6 天）算排完、擋；2/3 結束（差 7 天）算還沒排、不擋', async () => {
        const classId = await newClass('01-06', JANUARY);
        await endClass(classId, '02-02');
        expect(await preview(classId, 'monthly')).toEqual(
          lastLesson('這班 2/2 結束，1/28 以後沒有課了'),
        );
        await endClass(classId, '02-03');
        expect((await preview(classId, 'monthly')).body).toMatchObject({
          amount: 0,
          note: '1/28 到 2/3 還沒有排課',
        });
      });

      it('課排到 1/31、生效迄 1/31：那段排完了沒有課，照舊擋', async () => {
        const classId = await newClass('01-06', JANUARY);
        await endClass(classId, '02-28');
        await scheduledTo(classId, '01-31');
        expect(await preview(classId, 'monthly', { effectiveTo: d('01-31') })).toEqual(
          lastLesson('生效迄 1/31 以前沒有課，請改生效迄'),
        );
      });

      it('待繳費改計費方式：月繳換期繳、再換回來，都在二月', async () => {
        const classId = await newClass('01-06', LESSONS);
        const { enrollmentId } = await enroll(classId, 'monthly', { from: LATE });
        for (const mode of ['period', 'monthly'] as const) {
          const input = {
            orgId: ctx.orgId,
            userId: ctx.userId,
            enrollmentId,
            today: LATE,
            billingMode: mode,
            feeTemplateId: FEES[mode](),
            agreedAmount: null,
            adjustmentNote: null,
            sessionCount: null,
          };
          const plan = await changeBilling(pool!, input);
          if (!plan.ok) throw new Error(JSON.stringify(plan.reason));
          expect(await changeBilling(pool!, input, plan.plan)).toMatchObject({ ok: true });
          expect(await billed(classId)).toEqual([{ when: FEB[mode], amount: 3000 }]);
        }
      });

      it('待繳費、班後來收到 1/31：改計費方式不擋，0 元要寫原因', async () => {
        const classId = await newClass('01-06', LESSONS);
        const { enrollmentId } = await enroll(classId, 'monthly', { from: LATE });
        await end(classId, '01-31');
        const input = {
          orgId: ctx.orgId,
          userId: ctx.userId,
          enrollmentId,
          today: LATE,
          billingMode: 'period' as const,
          feeTemplateId: FEES.period(),
          agreedAmount: null,
          adjustmentNote: null,
          sessionCount: null,
        };
        expect(await changeBilling(pool!, input)).toMatchObject({
          ok: false,
          reason: 'note-required',
        });
        const noted = { ...input, adjustmentNote: '沒上到課' };
        const plan = await changeBilling(pool!, noted);
        if (!plan.ok) throw new Error(JSON.stringify(plan.reason));
        expect(await changeBilling(pool!, noted, plan.plan)).toMatchObject({ ok: true });
        expect(await billed(classId)).toEqual([{ when: '一月', amount: 0 }]);
        expect(await statuses(classId)).toEqual(['active']);
      });

      it('報名後 1/27 那堂改到 1/30：他上得到，一月整批開帳補開 750', async () => {
        const classId = await newClass('01-06', LESSONS);
        await enroll(classId, 'monthly', { from: LATE });
        await q("update enrollments set status = 'active' where class_id = $1", [classId]);
        await move(classId, '01-27', '01-30');
        expect(await runs('monthly')).toEqual([{ students: 1, amount: 750 }, NONE]);
      });

      it('2/5 退班：一月不列成還沒開帳', async () => {
        const classId = await newClass('01-06', LESSONS);
        const { enrollmentId } = await enroll(classId, 'monthly', { from: LATE });
        await q("update enrollments set status = 'active' where id = $1", [enrollmentId]);
        const done = await planSettlement(pool!, {
          orgId: ctx.orgId,
          enrollmentId,
          today: d('02-05'),
          now: '23:00',
          lastDay: d('02-05'),
        });
        if (!done.ok) throw new Error(done.reason);
        expect(done.plan.unbilled).toEqual([]);
        expect(done.plan.invoices.map((i) => [i.usage.used, i.usage.total])).toEqual([[1, 4]]);
      });

      it('按天的機構照舊：一月 26 天讀 4 天＝462', async () => {
        await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
        const classId = await newClass('01-06', LESSONS);
        expect((await preview(classId, 'monthly')).body).toMatchObject({
          amount: 462,
          periodLabel: '1 月',
          nextLessonOn: null,
        });
      });
    });

    /** #3531：課還沒產生時，開課日是固定課表第一次輪到上課那天，不是時段生效那天 */
    describe('課還沒產生的開課日', () => {
      it.each(
        (['days', 'sessions'] as const).flatMap((basis) =>
          (['01-29', null] as const).flatMap((start) =>
            (['monthly', 'period'] as const).map((mode) => [basis, start, mode] as const),
          ),
        ),
      )(
        '折算 %s、班開始日 %s、第一次上課 2/2、%s：第一張二月 3,000；沒開過第一張的，一月也不開',
        async (basis, start, mode) => {
          await q('update organizations set proration_basis = $2 where id = $1', [
            ctx.orgId,
            basis,
          ]);
          const classId = await newClass(start, []);
          await slot(classId, d('02-02'), d('01-29'));
          expect(await opening(classId)).toEqual([d('02-02')]);
          await enroll(classId, mode, { from: d('01-29') });
          expect(await billed(classId)).toEqual([{ when: FEB[mode], amount: 3000 }]);
          await q("update enrollments set status = 'active' where class_id = $1", [classId]);
          expect(await runs(mode)).toEqual([NONE, NONE]);
          await q('delete from invoices where org_id = $1', [ctx.orgId]);
          expect(await runs(mode)).toEqual([NONE, { students: 1, amount: 3000 }]);
        },
      );

      it('時段比班開始日早生效：從班開始日起找，1/29 開始、每週上課那天第一次是 2/2', async () => {
        const classId = await newClass('01-29', []);
        await slot(classId, d('02-02'), d('01-01'));
        expect(await opening(classId)).toEqual([d('02-02')]);
        await enroll(classId, 'monthly', { from: d('01-29') });
        expect(await billed(classId)).toEqual([{ when: d('02-01'), amount: 3000 }]);
      });

      it('第一次上課晚於時段結束日、或晚於班結束日的不算；都不算就照報名開始日', async () => {
        const short = await newClass(null, []);
        await slot(short, d('02-02'), d('01-29'), d('02-01'));
        const both = await newClass(null, []);
        await slot(both, d('02-02'), d('01-29'), d('02-01'));
        await slot(both, d('02-04'), d('01-29'), d('02-04'));
        const ended = await newClass(null, []);
        await slot(ended, d('02-02'), d('01-29'));
        await q('update classes set end_date = $2 where id = $1', [ended, d('02-01')]);
        expect(await opening(short, both, ended)).toEqual([null, d('02-04'), null]);
      });

      // 「已結束」看資料庫的今天，所以用去年
      const past = (day: string) => `${LAST_YEAR}-${day}`;
      const swapSlot = async (classId: string) => {
        await q('update schedules set effective_to = $2 where class_id = $1', [
          classId,
          past('02-09'),
        ]);
        await slot(classId, past('02-10'), past('02-10'));
      };

      it('舊時段已經結束、換了新時段：開課日看新時段，補登一月的報名第一張開在二月', async () => {
        const classId = await newClass(null, []);
        await slot(classId, past('01-05'), past('01-02'));
        await swapSlot(classId);
        expect(await opening(classId)).toEqual([past('02-10')]);
        await enroll(classId, 'monthly', { from: past('01-20') });
        expect(await billed(classId)).toEqual([{ when: past('02-01'), amount: 3000 }]);
      });

      it('換時段後開課日往後移：先前開在一月的那張只列進改期名單，帳單不自動動', async () => {
        const classId = await newClass(null, []);
        await slot(classId, past('01-02'), past('01-02'));
        await enroll(classId, 'monthly', { from: past('01-02') });
        const before = await billed(classId);
        expect(before.map((b) => b.when)).toEqual([past('01-01')]);
        await swapSlot(classId);
        const moves = await periodMoves(pool!, {
          orgId: ctx.orgId,
          classIds: [classId],
          scope: null,
          today: d('01-02'),
        });
        expect(moves).toMatchObject([
          { from: { label: '1 月' }, to: { label: '2 月' }, opensOn: past('02-10') },
        ]);
        expect(await billed(classId)).toEqual(before);
      });

      it('第一堂就在 1/30：一月照舊收整月 3,000', async () => {
        await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
        const classId = await newClass('01-29', ['01-30', '02-06', '02-13']);
        await q("delete from sessions where class_id = $1 and status = 'cancelled'", [classId]);
        await enroll(classId, 'monthly', { from: d('01-29') });
        expect(await billed(classId)).toEqual([{ when: d('01-01'), amount: 3000 }]);
      });
    });

    it('開課日沒填、一堂都沒排：照現況，從報名那天算（一月 12÷31＝1,161）', async () => {
      const classId = await newClass(null, []);
      await enroll(classId, 'period');
      expect(await billed(classId)).toEqual([{ when: '一月', amount: 1161 }]);
      await q("update enrollments set status = 'active' where class_id = $1", [classId]);
      expect(await runs('period')).toEqual([NONE, { students: 1, amount: 3000 }]);
    });

    it('開課日沒填、第一堂在這期裡：分母照舊是整期，不從第一堂算起（1/15 加入＝17÷31）', async () => {
      const classId = await newClass(null, ['01-20', '01-27']);
      expect(await everywhere(await read(classId, d('01-15')))).toEqual(all(1645));
    });
  });

  describe('退班結算：天數照開帳當時的班', () => {
    const bill = async (r: Reading, amount: number, pricedAt: string | null = null) => {
      const id = await one(
        `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $3, $4)`,
        [ctx.orgId, r.studentId, FROM, ctx.userId],
      );
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id, billing_period_id, priced_at)
         values ($1, 'tuition', $2, $3, $4, $5)`,
        [id, amount, r.id, fx.period, pricedAt],
      );
      return id;
    };
    const settle = async (r: Reading, day: string) => {
      const done = await planSettlement(pool!, {
        orgId: ctx.orgId,
        enrollmentId: r.id,
        today: d(day),
        now: '23:00',
        lastDay: d(day),
      });
      if (!done.ok) return done.reason;
      return done.plan.invoices.map((i) => ({
        used: i.usage.used,
        total: i.usage.total,
        unit: i.usage.unit,
      }));
    };
    const fifteen = (total: number) => [{ used: 15, total, unit: 'day' }];

    it('原 1/30、1/15 收班當天退班：先開帳 3,000 的 30 天讀 15、收班後才開 1,500 的 15 天讀 15', async () => {
      const classId = await klass({ end: d('01-30') });
      const before = await read(classId);
      await bill(before, 3000);
      const after = await read(classId);
      await end(classId, '01-15');
      await bill(after, 1500);
      expect(await settle(before, '01-15')).toEqual(fifteen(30));
      expect(await settle(after, '01-15')).toEqual(fifteen(15));
    });

    it('先開帳、作廢後在收班後重開：天數看第一張算金額的時間，不看重開那天', async () => {
      const classId = await klass({ end: d('01-30') });
      const r = await read(classId);
      const [{ now }] = (await q<{ now: string }>('select now()::text as now')) as [
        { now: string },
      ];
      await end(classId, '01-15');
      await bill(r, 3000, now);
      expect(await settle(r, '01-15')).toEqual(fifteen(30));
    });

    it('班 1/15 開始、1/20 退班：17 天中讀 6 天', async () => {
      const r = await read(await klass({ start: d('01-15') }));
      await bill(r, 3000);
      expect(await settle(r, '01-20')).toEqual([{ used: 6, total: 17, unit: 'day' }]);
    });

    it('收掉又重開、之後才開的帳單：不再看已重開的那次收班，上到 1/31 就是整期', async () => {
      const classId = await klass();
      const r = await read(classId);
      await end(classId, '01-15');
      await reopen(classId, '01-17', null);
      await q(
        "update class_end_runs set created_at = now() - interval '2 days', reopened_at = now() - interval '1 day' where class_id = $1",
        [classId],
      );
      await q("update enrollments set created_at = now() - interval '3 days' where id = $1", [
        r.id,
      ]);
      await q('delete from enrollment_end_snapshots where enrollment_id = $1', [r.id]);
      await bill(r, 3000);
      expect(await settle(r, '01-31')).toEqual([{ used: 31, total: 31, unit: 'day' }]);
      expect(await settle(r, '01-20')).toEqual([{ used: 20, total: 31, unit: 'day' }]);
    });
  });

  it('PUT /classes/:id 不收改早的結束日（含原本沒設、現在設）；一樣的照收；往後延、清空要走恢復（#3469）', async () => {
    const classId = await klass({ end: d('01-30') });
    const put = (id: string, endDate: string | null) =>
      send('PUT', `/api/classes/${id}`, { name: '改名', endDate });
    const endOf = async (id: string) =>
      (
        await q<{ e: string | null }>('select end_date::text as e from classes where id = $1', [id])
      )[0]!.e;
    expect(await put(classId, d('01-20'))).toMatchObject({
      status: 409,
      body: { code: 'CLASS_END_REQUIRED' },
    });
    expect(await endOf(classId)).toBe(d('01-30'));
    expect((await put(classId, d('01-30'))).status).toBe(200);
    for (const next of [d('03-31'), null]) {
      expect(await put(classId, next)).toMatchObject({
        status: 409,
        body: { code: 'CLASS_REOPEN_REQUIRED' },
      });
      expect(await endOf(classId)).toBe(d('01-30'));
    }
    const open = await klass();
    expect((await put(open, d('03-31'))).status).toBe(409);
  });

  it('還沒開始的班：結束日改早、補填都照收（開班設定）；這次順便把開始日改到以後，不會繞過已開始的', async () => {
    const put = (id: string, body: object) => send('PUT', `/api/classes/${id}`, body);
    const future = await klass({ start: d('01-15'), end: d('03-31') });
    expect((await put(future, { endDate: d('02-28') })).status).toBe(200);
    expect((await put(future, { endDate: null })).status).toBe(200);
    expect((await put(future, { endDate: d('02-20') })).status).toBe(200);

    const started = await klass({ start: `${LAST_YEAR}-01-01`, end: d('03-31') });
    const sneaky = { startDate: d('01-15'), endDate: d('02-28') };
    expect((await put(started, sneaky)).status).toBe(409);
  });
});
