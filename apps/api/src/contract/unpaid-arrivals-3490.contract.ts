// scope-contract: POST /api/invoices/payments/arrivals-preview
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { applyClassEnd } from '../lib/class-end';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * 還沒繳費就刷卡來上課（擁有者 2026-12-26，#3490），對真的本機 PostgREST＋Postgres 跑，全走路由。
 * 日子都相對今天：報名從 9 天前開始，每天 09:00–10:00 一堂，都上完了。數的是出勤紀錄、起訖與回應碼。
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
  permissions: [...PERMISSIONS] as string[],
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

type Session = { sessionId: string; date: string };
type Arrivals = {
  className: string;
  toConfirm: Session[];
  present: Session[];
  absent: Session[];
  unmarked: Session[];
};

run('繳費前刷卡來上課（#3490）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  /** n 天前 */
  const ago = (n: number) => addDaysToDateString(today, -n);
  const fx = { campus: '', other: '', course: '', klass: '', student: '', mate: '' };

  const send = async (path: string, body: unknown, method = 'POST') => {
    const res = await app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as any };
  };

  const newClass = (name: string) =>
    one(`insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)`, [
      ctx.orgId,
      fx.campus,
      fx.course,
      name,
    ]);
  /** `event: false`＝還沒有人看過課表，出勤事件還沒補建 */
  const session = async (
    date: string,
    {
      klass = fx.klass,
      start = '09:00',
      end = '10:00',
      status = 'scheduled',
      event = true,
      attendees = null as string[] | null,
    } = {},
  ) => {
    const eventId = event
      ? await one(
          `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
           values ($1, 'session', '課', $2, $3, $4, $5)`,
          [ctx.orgId, date, start, end, fx.campus],
        )
      : null;
    return one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id, attendee_ids)
       values ($1, $2, $3, $4, $5, $6, 'unassigned', $7, $8)`,
      [ctx.orgId, klass, date, start, end, status, eventId, attendees],
    );
  };
  const card = (
    date: string,
    { student = fx.student, campus = fx.campus as string | null, at = '08:55' } = {},
  ) =>
    q(
      `insert into daily_checkins (org_id, student_id, campus_id, checkin_date, checked_in_at, source, checked_in_by)
       values ($1, $2, $3, $4::date, ($4 || ' ' || $5)::timestamp at time zone 'Asia/Taipei', 'scan', $6)`,
      [ctx.orgId, student, campus, date, at, ctx.userId],
    );
  const enroll = (klass = fx.klass, from = ago(9)) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'pending_payment', 'monthly', 3000, $4)`,
      [ctx.orgId, klass, fx.student, from],
    );
  const bill = async (enrollments: string[], amount = 3000, due = today) => {
    const id = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $4, $5)`,
      [ctx.orgId, fx.student, today, due, ctx.userId],
    );
    for (const e of enrollments)
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id, period_month)
         values ($1, 'tuition', $2, $3, date_trunc('month', $4::date))`,
        [id, amount, e, ago(1)],
      );
    return id;
  };
  const mark = (sessionId: string, status: string, student = fx.student) =>
    q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       select org_id, event_id, $2, $3::attendance_status, 'admin' from sessions where id = $1`,
      [sessionId, student, status],
    );

  const preview = async (body: object): Promise<Arrivals[]> => {
    const r = await send('/api/invoices/payments/arrivals-preview', body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data;
  };
  const previewPay = (invoiceIds: string[], paidAt = today, amount = 3000) =>
    preview({ kind: 'payment', invoiceIds, amount, paidAt });
  const dates = (list: Session[] | undefined) => (list ?? []).map((s) => s.date);
  const ids = (list: Session[]) => list.map((s) => s.sessionId);
  /** 照畫面上看到的送：預設全勾 */
  const seen = (data: Arrivals[], ticked?: string[]) => {
    const toConfirm = data.flatMap((a) => ids(a.toConfirm));
    return {
      toConfirm,
      present: data.flatMap((a) => ids(a.present)),
      ticked: ticked ?? toConfirm,
    };
  };
  const pay = (invoice: string, arrivals: object | undefined, paidAt = today, amount = 3000) =>
    send(`/api/invoices/${invoice}/payments`, { amount, method: 'cash', paidAt, arrivals });
  /** 他的出勤：`日期 狀態 誰寫的` */
  const records = async (student = fx.student) =>
    (
      await q<{ line: string }>(
        `select s.session_date::text || ' ' || ar.status || ' ' || ar.recorded_by_role as line
           from attendance_records ar join sessions s on s.event_id = ar.event_id
          where ar.org_id = $1 and ar.student_id = $2 order by s.session_date, s.start_time`,
        [ctx.orgId, student],
      )
    ).map((r) => r.line);
  const count = async (table: string) =>
    (
      await q<{ n: number }>(`select count(*)::int as n from ${table} where org_id = $1`, [
        ctx.orgId,
      ])
    )[0]!.n;
  const statusOf = async (id: string) =>
    (await q<{ status: string }>('select status::text from enrollments where id = $1', [id]))[0]!
      .status;
  /** 繳費前、停權各停到哪一刻（台北） */
  const pauses = (id: string) =>
    q<{ kind: string; until: string }>(
      `select kind::text, to_char(ended_at at time zone 'Asia/Taipei', 'YYYY-MM-DD HH24:MI') as until
         from enrollment_pauses where enrollment_id = $1 order by kind, ended_at`,
      [id],
    );
  const cardFrom = (since: string | null) =>
    q('update campuses set card_periods = $2::tstzmultirange where id = $1', [
      fx.campus,
      since ? `{("${since} 00:00+08",)}` : '{}',
    ]);

  const wipe = async (orgRow: boolean) => {
    const db = await pool!.connect();
    try {
      await db.query('BEGIN');
      await db.query('SET LOCAL session_replication_role = replica');
      for (const sql of [
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        'delete from leave_request_sessions where leave_request_id in (select id from leave_requests where org_id = $1)',
        ...[
          'leave_requests',
          'attendance_records',
          'daily_checkins',
          'enrollment_end_snapshots',
          'class_end_runs',
          'session_packs',
          'refund_actions',
          'session_waivers',
          'payment_records',
          'invoices',
          'enrollment_pauses',
          'enrollments',
          'sessions',
          'events',
          'classes',
          'audit_logs',
          ...(orgRow
            ? [
                'receipt_counters',
                'invoice_no_counters',
                'courses',
                'subjects',
                'students',
                'campuses',
              ]
            : []),
        ].map((t) => `delete from ${t} where org_id = $1`),
        ...(orgRow ? ['delete from organizations where id = $1'] : []),
      ])
        await db.query(sql, [ctx.orgId]);
      await db.query('COMMIT');
    } finally {
      db.release();
    }
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name, attendance_responsible, attendance_retroactive_days) values ('#3490 契約', 'teacher', 1)",
      [],
    );
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.other = await one("insert into campuses (org_id, name) values ($1, '別校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    for (const [key, name] of [
      ['student', '小華'],
      ['mate', '小美'],
    ] as const)
      fx[key] = await one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [
        ctx.orgId,
        name,
      ]);
    app = (await import('../index')).default as never;
  }, 120_000);
  afterAll(async () => {
    if (ctx.orgId) await wipe(true);
  }, 120_000);
  beforeEach(async () => {
    await wipe(false);
    await cardFrom('2000-01-01');
    fx.klass = await newClass('數學A');
  });

  it('列出有刷卡的兩堂；全勾就寫兩筆有來、沒來的那堂是繳費前', async () => {
    await session(ago(7), { event: false });
    await session(ago(5));
    await session(ago(2));
    await card(ago(7));
    await card(ago(2));
    const e = await enroll();
    const invoice = await bill([e]);

    const data = await previewPay([invoice]);
    expect(data).toHaveLength(1);
    expect(dates(data[0]!.toConfirm)).toEqual([ago(7), ago(2)]);
    expect([data[0]!.present, data[0]!.absent, data[0]!.unmarked]).toEqual([[], [], []]);
    expect(await records(), '預覽不寫').toEqual([]);

    expect((await pay(invoice, seen(data))).status).toBe(201);
    expect(await statusOf(e)).toBe('active');
    expect(await records()).toEqual([`${ago(7)} present admin`, `${ago(2)} present admin`]);
    const by = await q<{ recorded_by: string }>(
      'select distinct recorded_by from attendance_records where org_id = $1',
      [ctx.orgId],
    );
    expect(by).toEqual([{ recorded_by: ctx.userId }]);
    // 當天登記：繳費前停在登記那一刻，不是整天
    expect((await pauses(e)).map((p) => p.until.slice(0, 10))).toEqual([today]);
  });

  it('取消勾的那堂不寫', async () => {
    const first = await session(ago(7));
    const second = await session(ago(2));
    await card(ago(7));
    await card(ago(2));
    const invoice = await bill([await enroll()]);
    const data = await previewPay([invoice]);
    expect(seen(data).toConfirm).toEqual([first, second]);
    expect((await pay(invoice, seen(data, [second]))).status).toBe(201);
    expect(await records()).toEqual([`${ago(2)} present admin`]);
  });

  it('堂數制：勾幾堂扣幾堂；補登以前收的錢，隔天起沒刷卡的也扣', async () => {
    const e = await enroll();
    await q("update enrollments set billing_mode = 'session_pack' where id = $1", [e]);
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at) values ($1, $2, 10, $3)`,
      [ctx.orgId, e, ago(9)],
    );
    const deducted = async () => {
      const res = await app.request(`/api/session-packs?enrollmentId=${e}`, {}, env);
      return ((await res.json()) as any).summary.deducted;
    };
    const first = await session(ago(7));
    await session(ago(6));
    await card(ago(7));
    await card(ago(6));
    // 收款日 5 天前；隔天沒刷卡（別人有刷）
    await session(ago(4));
    await card(ago(4), { student: fx.mate });
    const invoice = await bill([e]);
    const list = seen(await previewPay([invoice], ago(5)), [first]);
    expect(await deducted()).toBe(0);
    expect((await pay(invoice, list, ago(5))).status).toBe(201);
    expect(await deducted()).toBe(2);
  });

  it('沒帶清單的收款照舊：轉正式、出勤一筆都不寫、起訖不動', async () => {
    await session(ago(5));
    await card(ago(5));
    const e = await enroll();
    const invoice = await bill([e]);
    expect((await pay(invoice, undefined, ago(7))).status).toBe(201);
    expect(await records()).toEqual([]);
    expect((await pauses(e)).map((p) => p.until.slice(0, 10))).toEqual([today]);
  });

  it('不列的：沒刷卡、只刷別校、下課才刷、請假、停課、已有紀錄、報名前、補課名單沒他', async () => {
    await session(ago(8));
    await session(ago(7));
    await card(ago(7), { campus: fx.other });
    await session(ago(6));
    await card(ago(6), { at: '10:00' });
    await session(ago(5));
    await card(ago(5));
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by, submitted_by_role)
       values ($1, $2, $3, $3, $4, 'admin')`,
      [ctx.orgId, fx.student, ago(5), ctx.userId],
    );
    await session(ago(4), { status: 'cancelled' });
    await card(ago(4));
    await mark(await session(ago(3)), 'present');
    await card(ago(3));
    await session(ago(2), { attendees: [fx.mate] });
    await card(ago(2));
    await session(ago(9));
    await card(ago(9));
    const invoice = await bill([await enroll(fx.klass, ago(8))]);
    expect(await previewPay([invoice])).toEqual([]);
  });

  it('補登 5 天前收的錢：當天以前有刷的要勾、隔天起有刷的自動算、沒刷的算缺席；繳費前停到收款日結束', async () => {
    for (const n of [7, 5, 4, 3, 2]) await session(ago(n));
    // 收款日當天兩堂，只刷到晚的那一堂
    const late = await session(ago(5), { start: '18:00', end: '19:00' });
    await card(ago(5), { at: '17:50' });
    await card(ago(4));
    // 3 天前別人有刷、他沒有；2 天前整間都沒人刷
    await card(ago(3), { student: fx.mate });
    const e = await enroll();
    const invoice = await bill([e]);

    const [a] = await previewPay([invoice], ago(5));
    expect(ids(a!.toConfirm)).toEqual([late]);
    expect(dates(a!.present)).toEqual([ago(4)]);
    expect(dates(a!.absent), '整間沒人刷的那天不算缺席').toEqual([ago(3)]);

    expect((await pay(invoice, seen([a!]), ago(5))).status).toBe(201);
    expect(await records()).toEqual([`${ago(5)} present admin`, `${ago(4)} present system`]);
    expect(await pauses(e)).toEqual([{ kind: 'unpaid', until: `${ago(4)} 00:00` }]);
  });

  it('收款日填得比開始日早：不擋，開始日起照一般規則', async () => {
    await session(ago(4));
    await card(ago(4), { student: fx.mate });
    const e = await enroll(fx.klass, ago(4));
    const invoice = await bill([e]);
    const [a] = await previewPay([invoice], ago(8));
    expect(dates(a!.absent)).toEqual([ago(4)]);
    expect((await pay(invoice, seen([a!]), ago(8))).status).toBe(201);
    expect(await statusOf(e)).toBe('active');
  });

  it('期間換過點名方式：每堂照當時的；隨堂點名還沒點的只提醒，老師剛補了點名收款照過', async () => {
    await cardFrom(ago(3));
    const roll = await session(ago(5));
    await session(ago(2));
    await card(ago(5));
    await card(ago(2));
    const invoice = await bill([await enroll()]);
    const [a] = await previewPay([invoice], ago(7));
    expect(ids(a!.unmarked)).toEqual([roll]);
    expect(dates(a!.present)).toEqual([ago(2)]);
    expect(a!.toConfirm).toEqual([]);
    await mark(roll, 'absent');
    expect((await pay(invoice, seen([a!]), ago(7))).status).toBe(201);
    expect(await records()).toEqual([`${ago(5)} absent admin`, `${ago(2)} present system`]);
  });

  it('看清單之後有人補登、停課、又刷卡：409，收款、出勤、狀態都沒動', async () => {
    const kept = await session(ago(7));
    const changed = await session(ago(3));
    await card(ago(7));
    await card(ago(3));
    const e = await enroll();
    const invoice = await bill([e]);
    const list = seen(await previewPay([invoice]));
    expect(list.toConfirm).toEqual([kept, changed]);

    const refused = async (why: string) => {
      const r = await pay(invoice, list);
      expect([r.status, r.body.code], why).toEqual([409, 'ARRIVALS_STALE']);
      expect(await count('payment_records'), why).toBe(0);
      expect(await statusOf(e), why).toBe('pending_payment');
    };
    await mark(changed, 'absent');
    await refused('有人先補登');
    await q('delete from attendance_records where org_id = $1', [ctx.orgId]);
    await q("update sessions set status = 'cancelled' where id = $1", [changed]);
    await refused('停課');
    await q("update sessions set status = 'scheduled' where id = $1", [changed]);
    await session(ago(1));
    await card(ago(1));
    await refused('又多一堂');
    expect(await records()).toEqual([]);
  });

  it('自動算有來的那份也比：看清單之後他又刷了一天，409，什麼都沒寫；重看再收才算', async () => {
    await session(ago(3));
    await session(ago(2));
    await card(ago(3));
    const invoice = await bill([await enroll()]);
    const before = await previewPay([invoice], ago(5));
    expect([dates(before[0]!.toConfirm), dates(before[0]!.present)]).toEqual([[], [ago(3)]]);
    await card(ago(2));
    const r = await pay(invoice, seen(before), ago(5));
    expect([r.status, r.body.code]).toEqual([409, 'ARRIVALS_STALE']);
    expect([await count('payment_records'), await records()]).toEqual([0, []]);
    expect((await pay(invoice, seen(await previewPay([invoice], ago(5))), ago(5))).status).toBe(
      201,
    );
    expect(await records()).toEqual([`${ago(3)} present system`, `${ago(2)} present system`]);
  });

  it('同時有人補登同一堂：等他寫完，收款整筆退回', async () => {
    const s = await session(ago(3));
    await card(ago(3));
    const invoice = await bill([await enroll()]);
    const list = seen(await previewPay([invoice]));
    const other = await pool!.connect();
    try {
      await other.query('BEGIN');
      await other.query(
        `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
         select org_id, event_id, $2, 'absent', 'teacher' from sessions where id = $1`,
        [s, fx.student],
      );
      const paying = pay(invoice, list);
      // 等到收款真的卡在那筆出勤上，再讓補登提交
      for (let i = 0; ; i++) {
        const [w] = await q<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
            where wait_event_type = 'Lock' and query like '%insert into public.attendance_records%'`,
        );
        if (w!.n > 0) break;
        if (i > 200) throw new Error('收款沒有等補登');
        await new Promise((r) => setTimeout(r, 25));
      }
      await other.query('COMMIT');
      const r = await paying;
      expect([r.status, r.body.code]).toEqual([409, 'ARRIVALS_STALE']);
    } finally {
      other.release();
    }
    expect(await count('payment_records')).toBe(0);
    expect(await records()).toEqual([`${ago(3)} absent teacher`]);
  });

  it('勾了清單上沒有的堂：400，什麼都沒寫', async () => {
    await session(ago(3));
    await card(ago(3));
    const stranger = await session(ago(2));
    const invoice = await bill([await enroll()]);
    const list = seen(await previewPay([invoice]));
    expect((await pay(invoice, { ...list, ticked: [stranger] })).status).toBe(400);
    // 連「看到的」也一起造假：跟伺服器算的不同
    const faked = await pay(invoice, {
      ...list,
      toConfirm: [...list.toConfirm, stranger],
      ticked: [stranger],
    });
    expect([faked.status, faked.body.code]).toEqual([409, 'ARRIVALS_STALE']);
    expect(await count('payment_records')).toBe(0);
    expect(await records()).toEqual([]);
  });

  it('一次收兩張：錢只夠第一張，第二班不列也不寫；夠了兩班都列', async () => {
    const second = await newClass('英文B');
    await session(ago(3));
    await session(ago(3), { klass: second, start: '13:00', end: '14:00' });
    await card(ago(3));
    const a = await enroll();
    const b = await enroll(second);
    const early = await bill([a], 3000, ago(20));
    const later = await bill([b], 3000, ago(10));

    const names = (data: Arrivals[]) => data.map((x) => x.className);
    expect(names(await previewPay([early, later], today, 6000))).toEqual(['數學A', '英文B']);
    const short = await previewPay([early, later], today, 3000);
    expect(names(short)).toEqual(['數學A']);

    const r = await send('/api/invoices/payments/batch', {
      invoiceIds: [early, later],
      amount: 3000,
      method: 'cash',
      arrivals: seen(short),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect([await statusOf(a), await statusOf(b)]).toEqual(['active', 'pending_payment']);
    expect(await records()).toEqual([`${ago(3)} present admin`]);

    // 清單過期：整批退回
    const rest = await previewPay([later], today, 3000);
    await q('delete from daily_checkins where org_id = $1', [ctx.orgId]);
    const stale = await send('/api/invoices/payments/batch', {
      invoiceIds: [later],
      amount: 3000,
      method: 'cash',
      arrivals: seen(rest),
    });
    expect([stale.status, stale.body.code]).toEqual([409, 'ARRIVALS_STALE']);
    expect(await statusOf(b)).toBe('pending_payment');
  });

  it('一張帳單兩班都轉正式：兩班都列、都寫', async () => {
    const second = await newClass('英文B');
    await session(ago(3));
    await session(ago(3), { klass: second, start: '13:00', end: '14:00' });
    await card(ago(3));
    const invoice = await bill([await enroll(), await enroll(second)]);
    const data = await previewPay([invoice]);
    expect(data).toHaveLength(2);
    expect((await pay(invoice, seen(data))).status).toBe(201);
    expect(await records()).toHaveLength(2);
  });

  it('核對家長轉帳的收款：同一支，回報結掉、勾的照寫', async () => {
    await session(ago(3));
    await card(ago(3));
    const invoice = await bill([await enroll()]);
    const paymentReportId = await one(
      `insert into payment_reports (org_id, invoice_id, student_id, reported_by) values ($1, $2, $3, $4)`,
      [ctx.orgId, invoice, fx.student, ctx.userId],
    );
    try {
      const r = await send(`/api/invoices/${invoice}/payments`, {
        amount: 3000,
        method: 'transfer',
        paymentReportId,
        arrivals: seen(await previewPay([invoice])),
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(await records()).toEqual([`${ago(3)} present admin`]);
      const [row] = await q<{ status: string }>(
        'select status::text from payment_reports where id = $1',
        [paymentReportId],
      );
      expect(row!.status).toBe('confirmed');
    } finally {
      await q('delete from payment_reports where org_id = $1', [ctx.orgId]);
    }
  });

  it('以前停權過：停權那段的起訖不動，那段的堂不列', async () => {
    await session(ago(6));
    await session(ago(3));
    await card(ago(6));
    await card(ago(3));
    const e = await enroll();
    await q(
      `insert into enrollment_pauses (org_id, enrollment_id, kind, started_at, ended_at, reason)
       values ($1, $2, 'suspended', ($3 || ' 00:00+08')::timestamptz, ($4 || ' 00:00+08')::timestamptz, '出國')`,
      [ctx.orgId, e, ago(7), ago(5)],
    );
    const invoice = await bill([e]);
    const [a] = await previewPay([invoice], ago(2));
    expect(dates(a!.toConfirm)).toEqual([ago(3)]);
    expect((await pay(invoice, seen([a!]), ago(2))).status).toBe(201);
    expect(await pauses(e)).toEqual([
      { kind: 'suspended', until: `${ago(5)} 00:00` },
      { kind: 'unpaid', until: `${ago(1)} 00:00` },
    ]);
  });

  it('超過補登期限的：勾的那堂留「逾期補登」，自動算的不留', async () => {
    const s = await session(ago(6));
    const auto = await session(ago(4));
    await card(ago(6));
    await card(ago(4));
    const invoice = await bill([await enroll()]);
    const list = await previewPay([invoice], ago(5));
    expect((await pay(invoice, seen(list), ago(5))).status).toBe(201);
    await expect
      .poll(
        () =>
          q(
            `select a.user_id, a.details->>'eventDate' as date from audit_logs a
              where a.org_id = $1 and a.action = 'retroactive_edit' and a.resource_type = 'attendance'
                and a.resource_id = (select event_id::text from sessions where id = $2)`,
            [ctx.orgId, s],
          ),
        { timeout: 5000 },
      )
      .toEqual([{ user_id: ctx.userId, date: ago(6) }]);
    // 只數這則自己的堂：稽核是回應之後才寫，前一則的可能清場後才到
    expect(
      await q(
        `select 1 from audit_logs where action = 'retroactive_edit'
            and resource_id = (select event_id::text from sessions where id = $1)`,
        [auto],
      ),
    ).toEqual([]);
  });

  it('作廢重開：改成 0 元才列，帶清單就寫；清單過期什麼都沒動', async () => {
    await session(ago(3));
    await card(ago(3));
    const e = await enroll();
    const invoice = await bill([e]);
    const [item] = await q<{ id: string }>('select id from invoice_items where invoice_id = $1', [
      invoice,
    ]);
    const amounts = [{ itemId: item!.id, amount: 0 }];
    expect(await preview({ kind: 'reopen', invoiceId: invoice })).toEqual([]);
    const list = seen(await preview({ kind: 'reopen', invoiceId: invoice, amounts }));
    expect(list.toConfirm).toHaveLength(1);

    const reopen = (arrivals: object) =>
      send(`/api/invoices/${invoice}/void`, {
        reason: '全免',
        pending: { kind: 'reopen', amounts, arrivals },
      });
    const stale = await reopen({ toConfirm: [], present: [], ticked: [] });
    expect([stale.status, stale.body.code]).toEqual([409, 'ARRIVALS_STALE']);
    expect(await count('invoices')).toBe(1);
    expect(await statusOf(e)).toBe('pending_payment');

    expect((await reopen(list)).status).toBe(200);
    expect(await statusOf(e)).toBe('active');
    expect(await records()).toEqual([`${ago(3)} present admin`]);
  });

  it('分校範圍：只管別校、範圍是空的看不到也收不了（404）；沒有財務管理 403', async () => {
    await session(ago(3));
    await card(ago(3));
    const invoice = await bill([await enroll()]);
    const list = seen(await previewPay([invoice]));
    const ask = () =>
      send('/api/invoices/payments/arrivals-preview', {
        kind: 'payment',
        invoiceIds: [invoice],
        amount: 3000,
      });
    try {
      for (const scope of [[fx.other], []]) {
        ctx.campusScope = scope;
        expect((await ask()).status).toBe(404);
        const reopen = { kind: 'reopen', invoiceId: invoice };
        expect((await send('/api/invoices/payments/arrivals-preview', reopen)).status).toBe(404);
        expect((await pay(invoice, list)).status).toBe(404);
      }
      ctx.campusScope = [fx.campus];
      expect((await ask()).body.data).toHaveLength(1);
      ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_finance');
      expect((await ask()).status).toBe(403);
    } finally {
      ctx.campusScope = null;
      ctx.permissions = [...PERMISSIONS];
    }
    expect(await records()).toEqual([]);
  });

  describe('不是收款也會轉正式：只提醒是哪幾堂，出勤一筆都不寫', () => {
    let e = '';
    beforeEach(async () => {
      await session(ago(3));
      await card(ago(3));
      // 沒刷卡的不用提醒
      await session(ago(2));
      e = await enroll();
    });
    const reminded = async (list: Arrivals[] | null | undefined) => {
      expect((list ?? []).map((a) => [a.className, dates(a.toConfirm)])).toEqual([
        ['數學A', [ago(3)]],
      ]);
      expect(await statusOf(e)).toBe('active');
      expect(await records()).toEqual([]);
    };

    it('退費視窗把沒繳的少收到 0 元', async () => {
      const invoice = await bill([e]);
      const r = await send(`/api/invoices/${invoice}/refunds`, {
        reason: 'sessions',
        enrollmentId: e,
        amount: 3000,
        method: 'cash',
        note: '全免',
        expected: { total: 3000, netPaid: 0 },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      await reminded(r.body.arrivalsToMark);
    });

    it('一班退班少收，讓同一張的另一班付清：提醒的是另一班', async () => {
      const english = await newClass('英文B');
      // 最後上課日之後還有一堂，才有得少收
      await session(ago(1), { klass: english });
      const leaving = await enroll(english);
      const invoice = await bill([leaving, e]);
      // 直接改狀態：這班先轉正式，數學還在等繳費
      await q("update enrollments set status = 'active' where id = $1", [leaving]);
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, method, recorded_by)
         values ($1, $2, 'payment', 5000, 'cash', $3)`,
        [ctx.orgId, invoice, ctx.userId],
      );
      const quote = await app.request(
        `/api/enrollments/${leaving}/withdrawal?lastDay=${ago(3)}`,
        {},
        env,
      );
      const { data } = (await quote.json()) as any;
      const r = await send(`/api/enrollments/${leaving}/withdrawal`, {
        lastDay: ago(3),
        reason: '不上了',
        keepNote: '家長要求',
        unbilled: data.unbilled.map((u: any) => ({
          periodMonth: u.periodMonth,
          billingPeriodId: u.billingPeriodId,
          amount: 0,
        })),
        invoices: [{ id: invoice, waive: 1000, total: 6000, netPaid: 5000 }],
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      await reminded(r.body.data.arrivalsToMark);
    });

    it('班級結束名單上少收，讓同一張的另一班付清：提醒的是另一班', async () => {
      const english = await newClass('英文B');
      const leaving = await enroll(english);
      const invoice = await bill([leaving, e]);
      await q("update enrollments set status = 'active' where id = $1", [leaving]);
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, method, recorded_by)
         values ($1, $2, 'payment', 5000, 'cash', $3)`,
        [ctx.orgId, invoice, ctx.userId],
      );
      // 收班取消掉的那堂，才有得少收
      await session(ago(1), { klass: english });
      await withTx(pool!, (db) =>
        applyClassEnd(db, {
          orgId: ctx.orgId,
          classId: english,
          endDate: ago(4),
          today: ago(4),
          now: '21:00',
          deactivate: false,
          userId: ctx.userId,
          reason: '班級提前結束',
          batchId: crypto.randomUUID(),
          actorName: null,
        }),
      );
      const r = await send(`/api/class-settlements/${leaving}`, {
        settledAt: null,
        invoices: [{ id: invoice, waive: 1000, total: 6000, netPaid: 5000 }],
        unbilled: [],
        note: '沒上到',
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      await reminded(r.body.arrivalsToMark);
    });

    it('改計費方式，新帳單是 0 元', async () => {
      await bill([e]);
      const template = await one(
        `insert into fee_templates (org_id, name, billing_mode, amount) values ($1, '公益', 'monthly', 0)`,
        [ctx.orgId],
      );
      try {
        const draft = {
          billingMode: 'monthly',
          feeTemplateId: template,
          agreedAmount: null,
          adjustmentNote: '老師小孩',
          sessionCount: null,
        };
        const seenPlan = await send(`/api/enrollments/${e}/billing/preview`, draft);
        expect(seenPlan.status, JSON.stringify(seenPlan.body)).toBe(200);
        const { reissue, from } = seenPlan.body.data;
        const r = await send(
          `/api/enrollments/${e}/billing`,
          { ...draft, expected: { reissue, from } },
          'PUT',
        );
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        await reminded(r.body.arrivalsToMark);
      } finally {
        await q('update enrollments set fee_template_id = null where org_id = $1', [ctx.orgId]);
        await q('delete from fee_templates where org_id = $1', [ctx.orgId]);
      }
    });

    it('停課沒補的堂少收，讓帳單付清', async () => {
      const invoice = await bill([e]);
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, method, recorded_by)
         values ($1, $2, 'payment', 2500, 'cash', $3)`,
        [ctx.orgId, invoice, ctx.userId],
      );
      const off = await session(ago(1), { status: 'cancelled' });
      const r = await send('/api/cancelled-unmade/decisions', {
        choice: 'refund',
        reason: '停課',
        rows: [
          {
            enrollmentId: e,
            invoiceId: invoice,
            sessionIds: [off],
            amount: 500,
            expected: { total: 3000, netPaid: 2500 },
          },
        ],
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      await reminded(r.body.arrivalsToMark);
    });
  });
});
