import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { endFinishedClasses } from '../lib/class-auto-end';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **家長續課頁：結束的舊班列到什麼時候（#3528）、沒有下一班的不列（#3470）**，
 * 對真的本機 PostgREST＋Postgres 跑。規則見 specs/parent/renewal.md。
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

const ctx: { orgId: string; userId: string; role: string; children: string[] | null } = {
  orgId: '',
  userId: '',
  role: 'parent',
  children: null,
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
      set('roles', [ctx.role]);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', ctx.role);
      set('studentScope', ctx.children);
      set('childDb', createChildDb(supabase as never, ctx.children, ctx.orgId, pool as never));
      set('campusScope', null);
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

interface Item {
  enrollmentId: string;
  currentClassName: string;
  nextClassName: string;
  upgraded: boolean;
  estimatedAmount: number | null;
  period: { name: string; startDate: string; endDate: string };
  billed: boolean;
  pendingPayment: boolean;
}
interface Preview {
  items: Item[];
  pendingRequest: { id: string; className: string } | null;
}

run('家長續課頁：舊班與下一班（#3528、#3470）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const today = getCurrentTaipeiDateString();
  const day = (n: number) => addDaysToDateString(today, n);
  const fx = { campus: '', subject: '', course: '', otherCourse: '' };
  /** 學期制：上一期到昨天、下期 10 天後起；再下一期接著。衝刺制：下期 3 天後起 */
  const term = { calendar: '', next: '', fee: '' };
  const sprint = { calendar: '', next: '', fee: '' };
  /** 這期 5 天前就開始了 */
  const running = { calendar: '', now: '', fee: '' };
  /** 2 天後寒假、10 天後春季 */
  const winter = { calendar: '', fee: '' };
  let monthlyFee = '';
  let seq = 0;

  const newClass = (
    name: string,
    o: {
      start?: string | null;
      end?: string | null;
      next?: string;
      course?: string;
      fee?: string | null;
      active?: boolean;
    } = {},
  ) =>
    one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date, next_class_id,
                            default_fee_template_id, is_active)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        ctx.orgId,
        fx.campus,
        o.course ?? fx.course,
        `${name}#${++seq}`, // 同課程不能同名；讀回來時去掉
        o.start === undefined ? day(-150) : o.start,
        o.end ?? null,
        o.next ?? null,
        o.fee === undefined ? term.fee : o.fee,
        o.active ?? true,
      ],
    );
  const newKid = () =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
      ctx.orgId,
      `學生 ${++seq}`,
    ]);
  const enroll = (
    kid: string,
    klass: string,
    o: { status?: string; from?: string; to?: string | null; fee?: string | null } = {},
  ) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, fee_template_id,
                                effective_from, effective_to)
       values ($1, $2, $3, $4, 'period', $5, $6, $7)`,
      [
        ctx.orgId,
        klass,
        kid,
        o.status ?? 'active',
        o.fee === undefined ? term.fee : o.fee,
        o.from ?? day(-150),
        o.to ?? null,
      ],
    );
  /** 開這筆報名某一期的學費單 */
  const bill = async (kid: string, enrollment: string, period: string, type = 'tuition') => {
    const invoice = await one(
      'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
      [ctx.orgId, fx.campus, kid],
    );
    await one(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, billing_period_id)
       values ($1, $2, $4, 6000, $3)`,
      [invoice, enrollment, period, type],
    );
    return invoice;
  };
  const voidInvoice = (id: string) =>
    q("update invoices set voided_at = now(), voided_by = $2, void_reason = '契約' where id = $1", [
      id,
      ctx.userId,
    ]);
  const call = async (path: string, body?: object) => {
    const res = await app.request(
      path,
      body && {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const preview = async (kid: string) => {
    ctx.children = [kid];
    const res = await call(`/api/me/renewal-preview?childId=${kid}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return JSON.parse(JSON.stringify(res.body['data']).replace(/#\d+/g, '')) as Preview;
  };
  const rows = async (kid: string) =>
    (await preview(kid)).items
      .map((i) => (i.upgraded ? `${i.currentClassName}→${i.nextClassName}` : i.nextClassName))
      .sort();
  const ask = async (kid: string, enrollmentId: string) => {
    ctx.children = [kid];
    return call('/api/me/renewal-requests', {
      childId: kid,
      enrollmentId,
      kind: 'stop',
      detail: '契約',
    });
  };
  /** A 班昨天結束、下一班 B；排程已經收過 */
  const ended = async (next: Parameters<typeof newClass>[1] = {}, fee = term.fee) => {
    const b = await newClass('B', { start: day(10), end: day(100), ...next });
    const a = await newClass('A', { end: day(-1), next: b });
    const kid = await newKid();
    const old = await enroll(kid, a, { fee });
    await endFinishedClasses(pool!, today, [ctx.orgId]);
    return { a, b, kid, old };
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.role = 'parent';
    ctx.orgId = await one("insert into organizations (name) values ('#3528 契約：續課頁')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [ctx.orgId]);
    const course = (name: string) =>
      one('insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)', [
        ctx.orgId,
        fx.campus,
        name,
        fx.subject,
      ]);
    fx.course = await course('國二數學');
    fx.otherCourse = await course('作文');
    const period = (calendar: string, name: string, from: number, to: number) =>
      one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, calendar, name, day(from), day(to)],
      );
    for (const [cal, name] of [
      [term, '學期'],
      [sprint, '衝刺'],
      [running, '長期'],
      [winter, '四期'],
    ] as const) {
      cal.calendar = await one('insert into billing_calendars (org_id, name) values ($1, $2)', [
        ctx.orgId,
        name,
      ]);
      cal.fee = await one(
        `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
         values ($1, $2, 'period', 6000, $3)`,
        [ctx.orgId, `${name}方案`, cal.calendar],
      );
    }
    await period(term.calendar, '學期上', -150, -1);
    term.next = await period(term.calendar, '學期下', 10, 100);
    await period(term.calendar, '學期再下', 101, 200);
    sprint.next = await period(sprint.calendar, '衝刺一', 3, 40);
    running.now = await period(running.calendar, '長期一', -5, 60);
    await period(running.calendar, '長期二', 61, 120);
    await period(winter.calendar, '寒假期', 2, 9);
    await period(winter.calendar, '春季期', 10, 100);
    monthlyFee = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount)
       values ($1, '月繳方案', 'monthly', 3000)`,
      [ctx.orgId],
    );
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    app = (await import('../index')).default as never;
  }, 120_000);

  beforeEach(() => {
    ctx.children = null;
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    // 作廢單的明細有觸發器擋著不給刪，只在這一句關掉
    await withTx(pool!, async (db) => {
      await db.query('set local session_replication_role = replica');
      await db.query(
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        [ctx.orgId],
      );
    });
    await q('update classes set next_class_id = null where org_id = $1', [ctx.orgId]);
    await q('delete from schedules where class_id in (select id from classes where org_id = $1)', [
      ctx.orgId,
    ]);
    for (const table of [
      'renewal_requests',
      'notifications',
      'invoices',
      'sessions',
      'enrollment_end_snapshots',
      'class_end_runs',
      'enrollments',
      'students',
      'classes',
      'fee_templates',
      'billing_periods',
      'billing_calendars',
      'courses',
      'subjects',
      'campuses',
      'audit_logs',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  it('兩期之間、還沒報下一班：列「A→B」，用 B 的參考價', async () => {
    const { kid } = await ended();
    expect((await preview(kid)).items).toMatchObject([
      {
        currentClassName: 'A',
        nextClassName: 'B',
        upgraded: true,
        estimatedAmount: 6000,
        billed: false,
        period: { name: '學期下' },
      },
    ]);
  });

  it('報了 B 還沒繳：只列 B、寫已開帳單與待繳費、不給預估；不能對它申請異動', async () => {
    const { b, kid } = await ended();
    const mine = await enroll(kid, b, { status: 'pending_payment', from: day(10) });
    await bill(kid, mine, term.next);
    const { items } = await preview(kid);
    expect(items).toMatchObject([
      {
        enrollmentId: mine,
        nextClassName: 'B',
        upgraded: false,
        billed: true,
        pendingPayment: true,
        estimatedAmount: null,
      },
    ]);
    expect((await ask(kid, mine)).status).toBe(404);
  });

  it('B 已繳：只列 B、不再給預估；帳單作廢就變回預估', async () => {
    const { b, kid } = await ended();
    const mine = await enroll(kid, b, { from: day(10) });
    const invoice = await bill(kid, mine, term.next);
    expect((await preview(kid)).items).toMatchObject([
      { enrollmentId: mine, billed: true, pendingPayment: false, estimatedAmount: null },
    ]);
    await voidInvoice(invoice);
    expect((await preview(kid)).items).toMatchObject([
      { enrollmentId: mine, billed: false, estimatedAmount: 6000 },
    ]);
  });

  it('只有學費明細才算開單：同一期的別種明細不算', async () => {
    const kid = await newKid();
    const mine = await enroll(kid, await newClass('學期班'));
    await bill(kid, mine, term.next, 'misc');
    expect((await preview(kid)).items).toMatchObject([{ billed: false, estimatedAmount: 6000 }]);
  });

  it('單純待繳費（沒有舊班）：下期已開單才列', async () => {
    const kid = await newKid();
    const mine = await enroll(kid, await newClass('學期班'), { status: 'pending_payment' });
    expect(await rows(kid)).toEqual([]);
    await bill(kid, mine, term.next);
    expect((await preview(kid)).items).toMatchObject([{ billed: true, pendingPayment: true }]);
  });

  it('B 比 A 還早報、現在還在籍：也算報了，A 不列', async () => {
    const { b, kid } = await ended();
    await enroll(kid, b, { from: day(-10) });
    await q(
      "update enrollments set created_at = now() - interval '1 year' where class_id = $1 and student_id = $2",
      [b, kid],
    );
    expect(await rows(kid)).toEqual(['B']);
  });

  it('A、B 不同課程：晚報的 C 跟哪一門同課程都算換班，沒寫結束日的也算', async () => {
    for (const course of [fx.course, fx.otherCourse]) {
      const { kid } = await ended({ course: fx.otherCourse });
      await enroll(kid, await newClass('C', { start: day(10), course }), { from: day(10) });
      expect(await rows(kid)).toEqual(['C']);
    }
  });

  it('沒掛方案的期繳報名：不列（整批開帳不收），也不出錯', async () => {
    const kid = await newKid();
    await enroll(kid, await newClass('學期班'), { fee: null });
    expect(await rows(kid)).toEqual([]);
  });

  it('今天剛開始的期不是下期', async () => {
    const calendar = await one('insert into billing_calendars (org_id, name) values ($1, $2)', [
      ctx.orgId,
      '今天起',
    ]);
    const fee = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
       values ($1, '今天起方案', 'period', 6000, $2)`,
      [ctx.orgId, calendar],
    );
    await q(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '這期', $3, $4), ($1, $2, '下一期', $5, $6)`,
      [ctx.orgId, calendar, today, day(30), day(31), day(60)],
    );
    const kid = await newKid();
    await enroll(kid, await newClass('今天起的班'), { fee });
    expect((await preview(kid)).items).toMatchObject([{ period: { name: '下一期' } }]);
  });

  it.each(['void', 'withdrawal'])('報過 B 又取消（%s）：A 不回來', async (status) => {
    const { b, kid } = await ended();
    await enroll(kid, b, { status, from: day(10), to: day(10) });
    expect(await rows(kid)).toEqual([]);
  });

  it('複製名單報進 B（開始日＝今天，帳單開在現在這期）：待繳費、已繳都只列 B，下期照常試算', async () => {
    for (const status of ['pending_payment', 'active']) {
      const { b, kid } = await ended({ start: day(10), fee: running.fee });
      const mine = await enroll(kid, b, { status, from: today, fee: running.fee });
      await bill(kid, mine, running.now);
      expect((await preview(kid)).items, status).toMatchObject([
        {
          enrollmentId: mine,
          upgraded: false,
          billed: true,
          pendingPayment: status === 'pending_payment',
          period: { name: '長期一' },
        },
      ]);
    }
  });

  it('報進 B 待繳費、首張被作廢還沒重開：B 照列試算，不是空白頁', async () => {
    const { b, kid } = await ended();
    const mine = await enroll(kid, b, { status: 'pending_payment', from: today });
    const invoice = await bill(kid, mine, term.next);
    await voidInvoice(invoice);
    expect((await preview(kid)).items).toMatchObject([
      { enrollmentId: mine, billed: false, pendingPayment: true, estimatedAmount: 6000 },
    ]);
  });

  it('同課程的 C 比 A 晚報、又比 A 晚結束＝換班，A 不列；早就在上的、跟 A 同天結束的、別門課都不算', async () => {
    const c = await newClass('C', { start: day(10), end: day(100) });
    const copied = await ended();
    await enroll(copied.kid, c, { status: 'pending_payment', from: today });
    expect(await rows(copied.kid)).toEqual(['C']);

    const both = await ended();
    await enroll(both.kid, c, { from: day(-30) });
    await q(
      "update enrollments set created_at = now() - interval '1 year' where class_id = $1 and student_id = $2",
      [c, both.kid],
    );
    expect(await rows(both.kid)).toEqual(['A→B', 'C']);

    const same = await ended();
    await enroll(same.kid, await newClass('同天結束', { end: day(-1) }));
    expect(await rows(same.kid)).toEqual(['A→B']);

    const essay = await newClass('作文', { start: day(10), course: fx.otherCourse });
    const other = await ended();
    await enroll(other.kid, essay, { from: day(10) });
    expect(await rows(other.kid)).toEqual(['A→B', '作文']);
  });

  it('去年退掉 B、今年 A→B：照列', async () => {
    const { b, kid } = await ended();
    const last = await enroll(kid, b, { status: 'withdrawal', from: day(-400), to: day(-380) });
    await q("update enrollments set created_at = now() - interval '400 days' where id = $1", [
      last,
    ]);
    expect(await rows(kid)).toEqual(['A→B']);
  });

  it('自己的結束日：比班早的不列；跟班同一天的照列', async () => {
    const b = await newClass('B', { start: day(10), end: day(100) });
    const a = await newClass('A', { end: day(-1), next: b });
    const [early, same] = [await newKid(), await newKid()];
    await enroll(early, a, { to: day(-5) });
    await enroll(same, a, { to: day(-1) });
    const seen = async () => [await rows(early), await rows(same)];
    expect(await seen()).toEqual([[], ['A→B']]);
    await endFinishedClasses(pool!, today, [ctx.orgId]);
    expect(await seen()).toEqual([[], ['A→B']]);
  });

  it('B 早就開課（常態班）：當作沒填開始日，兩期之間照列', async () => {
    expect(await rows((await ended({ start: day(-100) })).kid)).toEqual(['A→B']);
  });

  it('同期制有寒假期：寫 B 開始日所在的那期，不寫寒假', async () => {
    const { kid } = await ended({ start: day(20), fee: winter.fee }, winter.fee);
    expect((await preview(kid)).items).toMatchObject([
      { upgraded: true, period: { name: '春季期' } },
    ]);
  });

  it('B 的開始日：前一天還列，當天起不列', async () => {
    expect(await rows((await ended({ start: day(1) })).kid)).toEqual(['A→B']);
    expect(await rows((await ended({ start: today })).kid)).toEqual([]);
  });

  it('B 沒填開始日：看 A 結束後同期制第一期；那期已經開始就不列', async () => {
    expect(await rows((await ended({ start: null })).kid)).toEqual(['A→B']);
    // A 在「學期上」開始前就結束：之後的第一期早就開始了
    const b = await newClass('B', { start: null });
    const a = await newClass('A', { start: day(-300), end: day(-160), next: b });
    const kid = await newKid();
    await enroll(kid, a, { from: day(-300) });
    expect(await rows(kid)).toEqual([]);
  });

  it('開課日看第一堂沒取消的課，跟開始日取晚的；沒產生課看固定課表', async () => {
    const lesson = (klass: string, n: number, status = 'scheduled') =>
      q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '18:00', '19:00', $4, 'unassigned')`,
        [ctx.orgId, klass, day(n), status],
      );
    /** 第 n 天起生效、每週上課那天跟第 `lesson` 天同一個星期幾 */
    const slot = (klass: string, n: number, lesson = n) =>
      q(
        `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
         values ($1, extract(isodow from $3::date), '18:00', '19:00', $2)`,
        [klass, day(n), day(lesson)],
      );
    const at = async (start: string | null, setup: (b: string) => Promise<unknown>) => {
      const { b, kid } = await ended({ start });
      await setup(b);
      return rows(kid);
    };
    // 開始日到了、第一堂是明天 → 還列；第一堂是今天 → 不列
    expect(await at(today, (b) => lesson(b, 1))).toEqual(['A→B']);
    expect(await at(null, (b) => lesson(b, 0))).toEqual([]);
    // 今天那堂取消了，看下一堂
    expect(
      await at(null, async (b) => {
        await lesson(b, 0, 'cancelled');
        await lesson(b, 1);
      }),
    ).toEqual(['A→B']);
    // 沒產生課：看固定課表第一次輪到上課那天（#3531）
    expect(await at(null, (b) => slot(b, 0))).toEqual([]);
    expect(await at(null, (b) => slot(b, 1))).toEqual(['A→B']);
    // 時段今天生效、第一次上課在 3 天後 → 還列
    expect(await at(null, (b) => slot(b, 0, 3))).toEqual(['A→B']);
  });

  it('B 在已經開始的期中途才開：寫 B 開始日所在的那期，不跳到再下一期', async () => {
    const b = await newClass('B', { start: day(20), end: day(100), fee: running.fee });
    const a = await newClass('A', { end: day(-10), next: b });
    const kid = await newKid();
    await enroll(kid, a, { fee: running.fee });
    expect((await preview(kid)).items).toMatchObject([
      { upgraded: true, estimatedAmount: 6000, period: { name: '長期一' } },
    ]);
  });

  it('B 開在兩期之間的空檔：寫之後第一期，不寫已經過完的', async () => {
    const b = await newClass('B', { start: day(5), end: day(100) });
    const a = await newClass('A', { start: day(-300), end: day(-160), next: b });
    const kid = await newKid();
    await enroll(kid, a, { from: day(-300) });
    expect((await preview(kid)).items).toMatchObject([
      { upgraded: true, period: { name: '學期下' } },
    ]);
  });

  it('沒有可用的下一班就不列（#3470）：沒設、停用、下期前就結束；下一班的課程停用照列', async () => {
    const alone = async (next?: string) => {
      const a = await newClass('A', { end: day(5), ...(next ? { next } : {}) });
      const kid = await newKid();
      await enroll(kid, a);
      return rows(kid);
    };
    expect(await alone()).toEqual([]);
    expect(await alone(await newClass('B', { start: day(10), active: false }))).toEqual([]);
    expect(await alone(await newClass('B', { start: day(6), end: day(9) }))).toEqual([]);
    const closed = await one(
      `insert into courses (org_id, campus_id, name, subject_id, is_active)
       values ($1, $2, '停招的課', $3, false)`,
      [ctx.orgId, fx.campus, fx.subject],
    );
    expect(await alone(await newClass('B', { start: day(10), course: closed }))).toEqual(['A→B']);
  });

  it('A 上到下期中間、又報了 B：兩列都在，A 還有那段要收', async () => {
    const b = await newClass('B', { start: day(51), end: day(100) });
    const a = await newClass('A', { end: day(50), next: b });
    const kid = await newKid();
    await enroll(kid, a, { to: day(50) });
    await enroll(kid, b, { from: day(51) });
    expect(await rows(kid)).toEqual(['A', 'B']);
  });

  it('兩個期制交錯：每列用自己方案的期', async () => {
    const kid = await newKid();
    await enroll(kid, await newClass('學期班'));
    await enroll(kid, await newClass('衝刺班'), { fee: sprint.fee });
    const { items } = await preview(kid);
    expect(new Map(items.map((i) => [i.nextClassName, i.period.name]))).toEqual(
      new Map([
        ['學期班', '學期下'],
        ['衝刺班', '衝刺一'],
      ]),
    );
    // 還沒開課的班：衝刺一（3 天後起）也涵蓋那天，但要用自己學期制的那期
    const later = await newKid();
    await enroll(later, await newClass('衝刺班'), { fee: sprint.fee });
    await enroll(later, await newClass('新班', { start: day(20) }), { from: day(20) });
    expect((await preview(later)).items.find((i) => i.nextClassName === '新班')?.period.name).toBe(
      '學期下',
    );
  });

  it('按堂計價、同一個孩子兩個期制：各用自己那期的堂數折算', async () => {
    const lessons = (klass: string, days: number[]) =>
      q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         select $1, $2, d, '18:00', '19:00', 'scheduled', 'unassigned' from unnest($3::date[]) d`,
        [ctx.orgId, klass, days.map(day)],
      );
    const kid = await newKid();
    // 班到最後一堂那天結束：後面沒有「還沒排的課」，堂數才數得出來
    const long = await newClass('學期班', { end: day(45) });
    const short = await newClass('衝刺班', { end: day(30) });
    // 學期下（10～100 天後）4 堂讀 2 堂；衝刺一（3～40 天後）4 堂讀 3 堂
    await lessons(long, [12, 20, 30, 45]);
    await lessons(short, [5, 10, 15, 30]);
    await enroll(kid, long, { to: day(25) });
    await enroll(kid, short, { fee: sprint.fee, to: day(20) });
    await q("update organizations set proration_basis = 'sessions' where id = $1", [ctx.orgId]);
    try {
      const { items } = await preview(kid);
      expect(new Map(items.map((i) => [i.nextClassName, i.estimatedAmount]))).toEqual(
        new Map([
          ['學期班', 3000],
          ['衝刺班', 4500],
        ]),
      );
    } finally {
      await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    }
  });

  it('班收掉後又延後結束日、沒把他勾回來：不列，也不能送異動申請', async () => {
    const { a, kid, old } = await ended();
    expect(await rows(kid)).toEqual(['A→B']);
    await q('update classes set end_date = $2 where id = $1', [a, day(5)]);
    expect(await rows(kid)).toEqual([]);
    expect((await ask(kid, old)).status).toBe(404);
  });

  it('B 的參考價是月繳、別的期制、或已停用：待確認', async () => {
    const retired = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id, is_active)
       values ($1, '停用方案', 'period', 6000, $2, false)`,
      [ctx.orgId, term.calendar],
    );
    for (const fee of [monthlyFee, sprint.fee, retired]) {
      expect((await preview((await ended({ fee })).kid)).items).toMatchObject([
        { upgraded: true, estimatedAmount: null },
      ]);
    }
  });

  it('清單是空的，處理中的申請還看得到班名、撤得回；收起的舊班不能再送', async () => {
    const { b, kid, old } = await ended();
    const sent = await ask(kid, old);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    await enroll(kid, b, { status: 'void', from: day(10), to: day(10) });
    expect(await preview(kid)).toMatchObject({
      items: [],
      pendingRequest: { id: sent.body['id'], className: 'A' },
    });
    expect((await call(`/api/me/renewal-requests/${sent.body['id']}/withdraw`, {})).status).toBe(
      200,
    );
    expect((await preview(kid)).pendingRequest).toBeNull();
    expect((await ask(kid, old)).status).toBe(404);
  });
});
