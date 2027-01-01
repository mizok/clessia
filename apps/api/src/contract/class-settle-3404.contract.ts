import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAuth } from '../auth';
import { saveDecisionsInTx, undecidedSessions } from '../lib/cancelled-unmade';
import { createChildDb } from '../lib/child-db';
import { endFinishedClasses } from '../lib/class-auto-end';
import { applyClassEnd } from '../lib/class-end';
import { classSettleForm, classSettleList, settledList } from '../lib/class-settle';
import { cancelClassSettle, decideClassSettle } from '../lib/class-settle-decide';
import { classEndedKey, enqueueClassSettleNotices } from '../lib/class-settle-notice';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { runPush } from '../lib/push-run';
import { overpaidQueue } from '../lib/overpaid-queue';
import { completeRequestsOnInvoice } from '../lib/record-payment';
import { checkRevoke, rechargeActionInTx, rechargeSessionsInTx } from '../lib/refund-revoke';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN, SEED_ORG_ID } from '../test-utils/seed-borrow';

/**
 * **班結束後要處理的名單與決定（R49，#3404 的 1a、1b）**，對真的本機 PostgREST＋Postgres 跑。
 * 「今天」由呼叫端給。班每週一、三，1 月 8 堂：1/5、7、12、14、19、21、26、28；多半 1/15 提早收掉，沒上到後四堂。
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

run('班結束後要處理的名單（#3404）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', other: '', course: '' };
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
  /** 只管一間分校的行政 */
  const staffOf = async (campus: string, permission = 'manage_finance') => {
    const { user } = (await auth.api.createUser({
      body: {
        email: `c3404-${crypto.randomUUID()}@example.com`,
        name: '分校行政',
        data: { orgId: ctx.orgId },
      },
    })) as { user: { id: string } };
    users.push(user.id);
    await q("insert into user_roles (user_id, role, permissions) values ($1, 'admin', $2)", [
      user.id,
      JSON.stringify([permission]),
    ]);
    const staff = await one(
      "insert into staff (org_id, user_id, display_name, status) values ($1, $2, '分校行政', 'active')",
      [ctx.orgId, user.id],
    );
    await q('insert into staff_campuses (staff_id, campus_id) values ($1, $2)', [staff, campus]);
    return user.id;
  };

  const JAN = ['05', '07', '12', '14', '19', '21', '26', '28'].map((d) => `2026-01-${d}`);
  const GONE = JAN.slice(4);
  const END = '2026-01-15';
  const TODAY = '2026-01-20';

  const newClass = (name: string, end: string | null = '2026-06-30') =>
    one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       values ($1, $2, $3, $4, '2025-09-01', $5)`,
      [ctx.orgId, fx.campus, fx.course, name, end],
    );
  const session = async (
    klass: string,
    date: string,
    status = 'scheduled',
    of?: string,
    /** 補課名單（#3471）；不給＝全班 */
    attendees?: string[],
  ) => {
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, '18:00', '20:00', $3)`,
      [ctx.orgId, date, fx.campus],
    );
    return one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status,
                             assignment_status, event_id, makeup_for_session_id, attendee_ids)
       values ($1, $2, $3, '18:00', '20:00', $4, 'unassigned', $5, $6, $7)`,
      [ctx.orgId, klass, date, status, event, of ?? null, attendees ?? null],
    );
  };
  /** 開一班，1 月 8 堂；`cancelled` 那幾天先停課 */
  const january = async (
    name: string,
    over: { end?: string | null; cancelled?: string[] } = {},
  ) => {
    const klass = await newClass(name, over.end === undefined ? '2026-06-30' : over.end);
    const ids = new Map<string, string>();
    for (const d of JAN) {
      ids.set(d, await session(klass, d, over.cancelled?.includes(d) ? 'cancelled' : 'scheduled'));
    }
    return { klass, ids };
  };
  const enroll = async (
    klass: string,
    over: { status?: string; mode?: string; fee?: number; to?: string; changed?: string } = {},
  ) => {
    const student = await one(
      "insert into students (org_id, name, grade) values ($1, '學生', 'J2')",
      [ctx.orgId],
    );
    const id = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount,
                                effective_from, effective_to, status_changed_at)
       values ($1, $2, $3, $4, $5, $6, '2025-12-29', $7, $8)`,
      [
        ctx.orgId,
        klass,
        student,
        over.status ?? 'active',
        over.mode ?? 'monthly',
        over.fee ?? 3000,
        over.to ?? null,
        over.changed ?? null,
      ],
    );
    return { id, student };
  };
  /** 一張帳單，每個月一筆 3,000 的學費。`at` 不給＝1/1 開；'now' ＝現在（收班之後）開 */
  const bill = async (
    kid: { id: string; student: string },
    over: {
      months?: Array<string | null>;
      paid?: number;
      at?: 'now';
      priced?: string;
      campus?: string;
      amount?: number;
    } = {},
  ) => {
    const at = over.at === 'now' ? new Date().toISOString() : '2026-01-01T00:00:00+08:00';
    const inv = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, created_at)
       values ($1, $2, $3, '2026-01-01', $4)`,
      [ctx.orgId, over.campus ?? fx.campus, kid.student, at],
    );
    for (const month of over.months ?? ['2026-01-01']) {
      await q(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month, priced_at)
         values ($1, $2, 'tuition', $3, $4, $5)`,
        [inv, kid.id, over.amount ?? 3000, month, over.priced ?? null],
      );
    }
    if (over.paid) await pay(inv, over.paid);
    return inv;
  };
  const pay = (inv: string, amount: number) =>
    q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'payment', $3, '2026-01-02', 'cash', $4)`,
      [ctx.orgId, inv, amount, ctx.userId],
    );
  const endClass = (klass: string, endDate = END, today = END, deactivate = false) =>
    withTx(pool!, (db) =>
      applyClassEnd(db, {
        orgId: ctx.orgId,
        classId: klass,
        endDate,
        today,
        now: '21:00',
        deactivate,
        userId: ctx.userId,
        reason: '班級提前結束',
        batchId: crypto.randomUUID(),
        actorName: null,
      }),
    );
  /** 1/7 停課、1/13 補課排到 `kids`；`off` 上課前就請了 1/13 的假 */
  const makeupWithLeave = async (
    klass: string,
    ids: Map<string, string>,
    kids: Array<{ student: string }>,
    off: { student: string },
  ) => {
    const attendees = kids.map((k) => k.student);
    await session(klass, '2026-01-13', 'scheduled', ids.get('2026-01-07'), attendees);
    await q(
      `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by,
                                   submitted_by_role, created_at)
       values ($1, $2, '2026-01-13', '2026-01-13', $3, 'admin', '2026-01-08')`,
      [ctx.orgId, off.student, ctx.userId],
    );
  };
  const stopped = async (klass: string) =>
    (await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [klass] })).map((s) => [
      s.enrollmentId,
      s.sessionId,
    ]);
  /** 班重開（#3469 還沒進來，照它的做法直接寫）：`back` 回來的人刪快照、復原在籍 */
  const reopen = async (klass: string, back: Array<{ id: string }>) => {
    await q("update classes set end_date = '2026-06-30' where id = $1", [klass]);
    await q('update class_end_runs set reopened_at = now() where class_id = $1', [klass]);
    for (const { id } of back) {
      await q('delete from enrollment_end_snapshots where enrollment_id = $1', [id]);
      await q("update enrollments set status = 'active', effective_to = null where id = $1", [id]);
    }
  };
  const list = (classId: string, today = TODAY, campusIds: string[] | null = null) =>
    classSettleList(pool!, { orgId: ctx.orgId, campusIds, classId, today });
  const row = async (classId: string, kid: { id: string }, today = TODAY) =>
    (await list(classId, today)).find((r) => r.enrollmentId === kid.id);
  const missed = async (classId: string, kid: { id: string }, today = TODAY) =>
    (await row(classId, kid, today))?.invoices.flatMap((i) => i.missed) ?? null;
  const present = async (ids: Map<string, string>, kid: { student: string }, days: string[]) => {
    for (const d of days) {
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status)
         select $1, event_id, $2, 'present' from sessions where id = $3`,
        [ctx.orgId, kid.student, ids.get(d)],
      );
    }
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3404 契約：班結束名單')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    const client = await pool!.connect();
    try {
      await client.query('begin');
      await client.query("set local session_replication_role = 'replica'");
      await client.query(
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        [ctx.orgId],
      );
      await client.query(
        'delete from schedules where class_id in (select id from classes where org_id = $1)',
        [ctx.orgId],
      );
      await client.query(
        'delete from staff_campuses where staff_id in (select id from staff where org_id = $1)',
        [ctx.orgId],
      );
      for (const t of [
        'session_waivers',
        'refund_actions',
        'payment_records',
        'payment_reports',
        'invoices',
        'meal_records',
        'attendance_records',
        'session_packs',
        'enrollment_requests',
        'leave_requests',
        'schedule_changes',
        'sessions',
        'events',
        'enrollment_withdrawal_plans',
        'enrollment_pauses',
        'enrollment_end_snapshots',
        'class_end_runs',
        'enrollments',
        'notifications',
        'staff',
        'students',
        'classes',
        'courses',
        'subjects',
        'campuses',
        'audit_logs',
      ]) {
        await client.query(`delete from ${t} where org_id = $1`, [ctx.orgId]);
      }
      await client.query('delete from organizations where id = $1', [ctx.orgId]);
      await client.query('commit');
    } finally {
      client.release();
    }
    const authCtx = await auth.$context;
    for (const userId of users) {
      await q('delete from user_roles where user_id = $1', [userId]);
      await authCtx.internalAdapter.deleteUser(userId);
    }
  }, 120_000);

  describe('收了錢沒上到的課', () => {
    it('提早收班：繳清與沒繳都列，寫出沒上到的四堂；結束日當天還不列', async () => {
      const { klass, ids } = await january('提早收');
      const paid = await enroll(klass);
      const unpaid = await enroll(klass);
      await bill(paid, { paid: 3000 });
      await bill(unpaid);
      // 12 月上過、沒開帳：在籍的由整批開帳開，不在這裡列
      ids.set('2025-12-31', await session(klass, '2025-12-31'));
      await present(ids, unpaid, ['2025-12-31']);
      await endClass(klass);
      expect(await list(klass, END)).toEqual([]);
      expect(await missed(klass, paid)).toEqual(GONE);
      expect(await row(klass, unpaid)).toMatchObject({
        endDate: END,
        needsDecision: true,
        pending: false,
        suspended: false,
        packLeft: null,
        unbilled: [],
        invoices: [{ total: 3000, netPaid: 0, feeLeft: 3000, waived: 0, missed: GONE }],
      });
    });

    it('停用（同一天收掉）一樣進名單', async () => {
      const { klass } = await january('停用');
      const kid = await enroll(klass);
      await bill(kid, { paid: 3000 });
      await endClass(klass, END, END, true);
      expect(await missed(klass, kid)).toEqual(GONE);
    });

    it('班延到 1/5 開課、學費還掛在 12 月：提早收的寫數不出幾堂；上到原本結束日的不問', async () => {
      const early = await january('延期提早收');
      const natural = await january('延期上完', { end: '2026-01-30' });
      await q("update classes set start_date = '2026-01-05' where id = any($1)", [
        [early.klass, natural.klass],
      ]);
      const paid = await enroll(early.klass);
      const owing = await enroll(natural.klass);
      await bill(paid, { months: ['2025-12-01'], paid: 3000 });
      await bill(owing, { months: ['2025-12-01'] });
      await endClass(early.klass);
      await endFinishedClasses(pool!, '2026-01-31', [ctx.orgId]);
      expect(await row(early.klass, paid)).toMatchObject({
        needsDecision: true,
        invoices: [{ uncounted: true, missed: [] }],
      });
      expect(await row(natural.klass, owing, '2026-01-31')).toMatchObject({
        needsDecision: false,
        invoices: [{ uncounted: false, missed: [] }],
      });
    });

    it('班延到 1/5、上到原本結束日、都繳清：開課那期也收了，多收的 12 月要問；沒多收的不問', async () => {
      const { klass } = await january('延期多收', { end: '2026-02-27' });
      await session(klass, '2026-02-04');
      await q("update classes set start_date = '2026-01-05' where id = $1", [klass]);
      const paid = async (...months: string[]) => {
        const kid = await enroll(klass);
        for (const m of months) await bill(kid, { months: [m], paid: 3000 });
        return kid;
      };
      const twice = await paid('2025-12-01', '2026-01-01');
      const early = await paid('2025-11-01', '2025-12-01');
      // 1 月沒另外開：12 月那筆抵 1 月
      await paid('2025-12-01', '2026-02-01');
      await paid('2025-12-01');
      await endFinishedClasses(pool!, '2026-02-28', [ctx.orgId]);
      const rows = await list(klass, '2026-02-28');
      expect(rows.map((r) => r.enrollmentId).sort()).toEqual([twice.id, early.id].sort());
      expect(rows.find((r) => r.enrollmentId === twice.id)).toMatchObject({
        needsDecision: true,
        invoices: [{ months: ['2025-12-01'], uncounted: true }],
      });
    });

    // 取自 reviewer3 的二讀探針
    it.each(['cancelled', 'scheduled'])(
      '班延到 1/5、12 月那期還留著一堂（%s）、提早收：12 月的學費要問，停課清單不列',
      async (status) => {
        const { klass } = await january(`延期留一堂 ${status}`);
        await session(klass, '2025-12-31', status);
        await q("update classes set start_date = '2026-01-05' where id = $1", [klass]);
        const kid = await enroll(klass);
        await bill(kid, { months: ['2025-12-01'], paid: 3000 });
        await endClass(klass);
        expect(await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [klass] })).toEqual([]);
        expect(await row(klass, kid)).toMatchObject({
          needsDecision: true,
          invoices: [{ uncounted: true }],
        });
      },
    );

    it('原本就排到 1/25 結束的班：提早收只列到 1/21；上到 1/25 的不會寫成數不出幾堂', async () => {
      const upTo25 = async (name: string) => {
        const klass = await newClass(name, '2026-01-25');
        for (const d of JAN.slice(0, 6)) await session(klass, d);
        const kid = await enroll(klass);
        await bill(kid, { paid: 3000 });
        return { klass, kid };
      };
      const early = await upTo25('1/25 提早收');
      const natural = await upTo25('1/25 上完');
      // 課排到 1/25、之後本來就沒課；帳單寫 1 月，不能當成收到 1/31 而說數不出幾堂
      const last = await upTo25('1/25 前一週收');
      await q("update classes set sessions_through = '2026-01-25' where id = $1", [last.klass]);
      await endClass(early.klass);
      await endClass(last.klass, '2026-01-22', '2026-01-22');
      await endFinishedClasses(pool!, '2026-01-26', [ctx.orgId]);
      expect(await missed(early.klass, early.kid)).toEqual(['2026-01-19', '2026-01-21']);
      expect(await list(natural.klass, '2026-01-26')).toEqual([]);
      expect(await list(last.klass, '2026-01-26')).toEqual([]);
    });

    it('處理過（settled_at）、收班前自己退班的：不列', async () => {
      const { klass } = await january('處理過');
      const done = await enroll(klass);
      const left = await enroll(klass, { status: 'withdrawal', to: '2026-01-10' });
      // 已辦退班、最後一天還沒到就收班：這種才有收班快照
      const leaving = await enroll(klass, { status: 'withdrawal', to: '2026-01-26' });
      await bill(done, { paid: 3000 });
      // 沒繳的才分得出來：不擋退班的話會列成只差繳費
      await bill(left);
      await bill(leaving);
      await endClass(klass);
      await q('update enrollment_end_snapshots set settled_at = now() where enrollment_id = $1', [
        done.id,
      ]);
      expect(await list(klass)).toEqual([]);
    });

    it('預定退班的人：預定 1/26、班 1/15 收掉，沒上到的照預定前的結束日算', async () => {
      const { klass } = await january('預定退班');
      const kid = await enroll(klass, { to: '2026-01-26' });
      await bill(kid, { paid: 3000 });
      await q(
        `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, created_at)
         values ($1, $2, '2026-01-26', '搬家', '2026-01-03')`,
        [ctx.orgId, kid.id],
      );
      await endClass(klass);
      expect(await missed(klass, kid)).toEqual(GONE);
    });

    it('收班後作廢重開的帳單：照第一張開帳的時間，列得到', async () => {
      const { klass } = await january('作廢重開');
      const kid = await enroll(klass);
      await endClass(klass);
      await bill(kid, { paid: 3000, at: 'now', priced: '2026-01-01T00:00:00+08:00' });
      expect(await missed(klass, kid)).toEqual(GONE);
    });

    it('收班後才開帳：那張本來就沒收，不列；重開又再收一次也不列', async () => {
      const { klass } = await january('收班後開帳');
      const kid = await enroll(klass);
      await endClass(klass);
      await bill(kid, { paid: 1500, amount: 1500, at: 'now' });
      expect(await row(klass, kid)).toBeUndefined();
      await reopen(klass, []);
      await q("update sessions set status = 'scheduled' where class_id = $1", [klass]);
      await endClass(klass);
      expect(await row(klass, kid)).toBeUndefined();
    });

    it('一張帳單有同一班兩個月：兩個月沒上到的都列', async () => {
      const { klass } = await january('兩個月');
      await session(klass, '2026-02-02');
      const kid = await enroll(klass);
      await bill(kid, { months: ['2026-01-01', '2026-02-01'], paid: 6000 });
      await endClass(klass);
      expect(await missed(klass, kid)).toEqual([...GONE, '2026-02-02']);
    });

    it('決定過的堂不列；還沒決定的 0 元列照列；帳單頁先少收過的寫出金額', async () => {
      const { klass, ids } = await january('決定過');
      const kid = await enroll(klass);
      const inv = await bill(kid, { paid: 3000 });
      await endClass(klass);
      const zero = (date: string, decided: boolean) =>
        q(
          `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id, decided_at)
           values ($1, $2, $3, 'class_end', 0, $4, case when $5 then now() end)`,
          [ctx.orgId, kid.id, ids.get(date), inv, decided],
        );
      await zero(GONE[0]!, true);
      await zero(GONE[1]!, false);
      await q(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount, waiver_role)
         values ($1, $2, 'adjustment', -1000, 'waive')`,
        [inv, kid.id],
      );
      expect((await row(klass, kid))!.invoices).toMatchObject([
        { missed: GONE.slice(1), waived: 1000, feeLeft: 2000, total: 2000, netPaid: 3000 },
      ]);
    });

    it('免收生、學費已經全部少收的：不列', async () => {
      const { klass } = await january('免收生');
      const free = await enroll(klass, { fee: 0 });
      await bill(free, { amount: 0 });
      await endClass(klass);
      expect(await list(klass)).toEqual([]);
    });

    it('課沒排過、沒有固定課表：寫數不出幾堂；有課表涵蓋到月底的不寫', async () => {
      const klass = await newClass('沒課表', null);
      const known = await newClass('有課表', null);
      const teacher = await q<{ id: string }>(
        'select id from staff where org_id = $1 order by id limit 1',
        [SEED_ORG_ID],
      );
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, teacher_id, effective_from)
         values ($1, 5, '18:00', '20:00', $2, '2025-09-01')`,
        [known, teacher[0]!.id],
      );
      const kids = [await enroll(klass), await enroll(known)] as const;
      for (const [i, k] of [klass, known].entries()) {
        await session(k, '2026-01-07');
        await bill(kids[i]!, { paid: 3000 });
        // 1/30（五）是有課表那班 1 月最後一次上課
        await endClass(k, '2026-01-30', '2026-01-30');
      }
      expect((await row(klass, kids[0], '2026-02-02'))!.invoices).toMatchObject([
        { uncounted: true, missed: [] },
      ]);
      expect(await row(known, kids[1], '2026-02-02')).toBeUndefined();
    });

    it('手動開、沒寫哪一期的學費：提早收班以前開的列成數不出幾堂', async () => {
      const { klass } = await january('手動開');
      const kid = await enroll(klass);
      await bill(kid, { months: [null], paid: 3000 });
      await endClass(klass);
      expect((await row(klass, kid))!.invoices).toMatchObject([{ uncounted: true, missed: [] }]);
    });
  });

  describe('跟停課清單的分界', () => {
    it('同一批堂恰好一邊列：1/7 停課、1/26 先停課、班 1/15 收掉；重開後回來的與沒回來的', async () => {
      const { klass, ids } = await january('分界', { cancelled: ['2026-01-07', '2026-01-26'] });
      const back = await enroll(klass);
      const gone = await enroll(klass);
      await bill(back, { paid: 3000 });
      await bill(gone, { paid: 3000 });
      await endClass(klass);
      const dateOf = new Map([...ids].map(([d, id]) => [id, d]));
      /** 每人每堂由誰列：停＝停課清單、結＝這張 */
      const split = async (today = TODAY) => {
        const stop = await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [klass] });
        const mine = await list(klass, today);
        const of = (kid: { id: string }) =>
          Object.fromEntries(
            ['2026-01-07', ...GONE].map((d) => [
              d.slice(8),
              [
                ...stop
                  .filter((s) => s.enrollmentId === kid.id && dateOf.get(s.sessionId) === d)
                  .map(() => '停'),
                ...mine
                  .filter((r) => r.enrollmentId === kid.id)
                  .flatMap((r) => r.invoices.flatMap((i) => i.missed))
                  .filter((x) => x === d)
                  .map(() => '結'),
              ].join(''),
            ]),
          );
        return { back: of(back), gone: of(gone) };
      };
      const closed = { '07': '停', '19': '結', '21': '結', '26': '結', '28': '結' };
      expect(await split()).toEqual({ back: closed, gone: closed });

      await reopen(klass, [back]);
      const all = (who: string) => Object.fromEntries(Object.keys(closed).map((d) => [d, who]));
      // 沒回來的不算提早退班：1/7 停課沒補還是停課清單問（#3471）
      expect(await split()).toEqual({ back: all('停'), gone: closed });
    });

    it('上到結束日、之後才延長，他繳清了沒回來：結束日前停課沒補的那堂，延長前後都在停課清單（#3471）', async () => {
      const { klass, ids } = await january('上完才延長', {
        end: '2026-01-30',
        cancelled: ['2026-01-07'],
      });
      const kid = await enroll(klass);
      await bill(kid, { paid: 3000 });
      await endFinishedClasses(pool!, '2026-01-31', [ctx.orgId]);
      const who = async () => [
        ...(await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [klass] }))
          .filter((s) => s.enrollmentId === kid.id && s.sessionId === ids.get('2026-01-07'))
          .map(() => '停'),
        ...((await missed(klass, kid, '2026-02-02')) ?? []).map((d) => `結 ${d}`),
      ];
      expect(await who()).toEqual(['停']);
      await reopen(klass, []);
      expect(await who()).toEqual(['停']);
    });

    /** 調課：這堂搬到 `to`，留原本那天的異動紀錄 */
    const move = async (id: string, from: string, to: string) => {
      await q('update sessions set session_date = $2 where id = $1', [id, to]);
      await q(
        `insert into schedule_changes (org_id, session_id, operation_source, change_type,
                                       original_session_date, new_session_date, created_at)
         values ($1, $2, 'single', 'reschedule', $3, $4, '2026-01-02')`,
        [ctx.orgId, id, from, to],
      );
    };

    // 取自 reviewer3 的二讀探針
    it.each([false, true])(
      '1/28 調到 2/20、班 2/10 提早收：1 月那張的這堂沒上到，要列（2 月已開帳＝%s）',
      async (feb) => {
        const { klass, ids } = await january(`跨月調課 ${feb}`);
        await session(klass, '2026-02-04');
        await session(klass, '2026-02-18');
        const kid = await enroll(klass);
        await bill(kid, { paid: 3000 });
        if (feb) await bill(kid, { months: ['2026-02-01'], paid: 3000 });
        await move(ids.get('2026-01-28')!, '2026-01-28', '2026-02-20');
        await endClass(klass, '2026-02-10', '2026-02-10');
        expect(await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [klass] })).toEqual([]);
        expect(await missed(klass, kid, '2026-02-11')).toEqual(
          feb ? ['2026-01-28', '2026-02-18'] : ['2026-01-28'],
        );
      },
    );

    it('提早收班、沒延長，1/19 單獨復課：他已經不在那堂，照列；收班後才開的帳沒收那堂，不列', async () => {
      const { klass, ids } = await january('單獨復課');
      const before = await enroll(klass);
      const after = await enroll(klass);
      await bill(before, { paid: 3000 });
      await endClass(klass);
      await bill(after, { paid: 1500, amount: 1500, at: 'now' });
      const res = await app.request(
        '/api/sessions/batch-uncancel',
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionIds: [ids.get('2026-01-19')], dryRun: false }),
        },
        env,
      );
      expect(res.status).toBe(200);
      // 看資料庫，不看 updated：這支預設只試跑，試跑也回 1
      expect(await q('select status from sessions where id = $1', [ids.get('2026-01-19')])).toEqual(
        [{ status: 'scheduled' }],
      );
      expect(await missed(klass, before)).toEqual(GONE);
      expect(await row(klass, after)).toBeUndefined();
    });

    it('上到結束日的班，調到結束日以後的課照收：繳清、沒繳都不算沒上到', async () => {
      const { klass, ids } = await january('調到結束後', { end: '2026-01-30' });
      const paid = await enroll(klass);
      const owing = await enroll(klass);
      await bill(paid, { paid: 3000 });
      await bill(owing);
      await move(ids.get('2026-01-28')!, '2026-01-28', '2026-02-03');
      await endFinishedClasses(pool!, '2026-01-31', [ctx.orgId]);
      expect(await list(klass, '2026-02-05')).toMatchObject([
        { enrollmentId: owing.id, needsDecision: false, invoices: [{ missed: [] }] },
      ]);
    });

    it('班重開、延長，他沒回來：之後照常上的課也列、一直在名單上；回來的人不在', async () => {
      const { klass } = await january('沒回來');
      const back = await enroll(klass);
      const gone = await enroll(klass);
      await bill(back, { paid: 3000 });
      await bill(gone, { paid: 3000 });
      await endClass(klass);
      await reopen(klass, [back]);
      await q("update sessions set status = 'scheduled' where class_id = $1", [klass]);
      for (const today of [TODAY, '2026-03-01']) {
        expect((await list(klass, today)).map((r) => r.enrollmentId)).toEqual([gone.id]);
      }
      expect(await missed(klass, gone)).toEqual(GONE);
    });

    it('補課排在他結束日之後的，也算沒上到', async () => {
      const { klass, ids } = await january('補課在後', { cancelled: ['2026-01-07'] });
      const kid = await enroll(klass);
      await bill(kid, { paid: 3000 });
      await endClass(klass);
      await reopen(klass, []);
      await session(klass, '2026-01-23', 'scheduled', ids.get('2026-01-07'));
      expect(await missed(klass, kid)).toContain('2026-01-23');
    });

    it('1/7 停課、1/9 只補給一位（#3471）：沒排到的由停課清單問，排到的兩邊都不問那堂', async () => {
      const { klass, ids } = await january('補課名單', { cancelled: ['2026-01-07'] });
      const on = await enroll(klass);
      const off = await enroll(klass);
      await bill(on, { paid: 3000 });
      await bill(off, { paid: 3000 });
      await session(klass, '2026-01-09', 'scheduled', ids.get('2026-01-07'), [on.student]);
      await endClass(klass);
      const stop = await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [klass] });
      expect(stop.map((s) => [s.enrollmentId, s.sessionId])).toEqual([
        [off.id, ids.get('2026-01-07')],
      ]);
      expect([await missed(klass, on), await missed(klass, off)]).toEqual([GONE, GONE]);
    });

    it('班重開後 1/19 補在 1/22、只補給別人（#3471）：沒回來的人 1/19 照列', async () => {
      const { klass, ids } = await january('重開後補給別人');
      const back = await enroll(klass);
      const gone = await enroll(klass);
      await bill(gone, { paid: 3000 });
      await endClass(klass);
      await reopen(klass, [back]);
      await session(klass, '2026-01-22', 'scheduled', ids.get('2026-01-19'), [back.student]);
      expect(await missed(klass, gone)).toEqual(GONE);
    });
  });

  describe('停權、待繳費、堂數', () => {
    it('停權的人：1/7 停課、1/9 補給別人（#3471），那堂不是他停權沒來', async () => {
      const { klass, ids } = await january('停權補給別人', { cancelled: ['2026-01-07'] });
      const over = { status: 'suspended', changed: '2026-01-06' };
      const on = await enroll(klass, over);
      const off = await enroll(klass, over);
      await bill(on, { paid: 3000 });
      await bill(off, { paid: 3000 });
      await session(klass, '2026-01-09', 'scheduled', ids.get('2026-01-07'), [on.student]);
      await endClass(klass);
      const paused = async (kid: { id: string }) =>
        (await row(klass, kid))!.invoices.flatMap((i) => i.suspended);
      expect(await paused(on)).toEqual(['2026-01-09', '2026-01-12', '2026-01-14']);
      expect(await paused(off)).toEqual(['2026-01-12', '2026-01-14']);
    });

    it('排到補課、上課前請假、之後停權（#3471）：那堂只在停課清單，同班沒請假的照列', async () => {
      const { klass, ids } = await january('補課請假停權', { cancelled: ['2026-01-07'] });
      const over = { status: 'suspended', changed: '2026-01-10' };
      const off = await enroll(klass, over);
      const on = await enroll(klass, over);
      await bill(off, { paid: 3000 });
      await bill(on, { paid: 3000 });
      await makeupWithLeave(klass, ids, [off, on], off);
      await endClass(klass);
      const listed = async (kid: { id: string }) =>
        (await row(klass, kid))!.invoices.flatMap((i) => [...i.missed, ...i.suspended]).sort();
      expect(await listed(off)).toEqual(['2026-01-12', '2026-01-14', ...GONE]);
      expect(await listed(on)).toEqual(['2026-01-12', '2026-01-13', '2026-01-14', ...GONE]);
      expect(await stopped(klass)).toEqual([[off.id, ids.get('2026-01-07')]]);
    });

    it('補課請假、開帳時就有自己的結束日，班重開他沒回來：那堂只在停課清單', async () => {
      const { klass, ids } = await january('補課請假早退', { cancelled: ['2026-01-07'] });
      const kid = await enroll(klass, { to: '2026-01-26' });
      await bill(kid, { paid: 3000 });
      await makeupWithLeave(klass, ids, [kid], kid);
      await endClass(klass);
      await reopen(klass, []);
      // 1/28 在他自己的結束日之後，本來就沒收
      expect(await missed(klass, kid)).toEqual(['2026-01-19', '2026-01-21', '2026-01-26']);
      expect(await stopped(klass)).toEqual([[kid.id, ids.get('2026-01-07')]]);
    });

    describe('開帳時已經因停權扣掉的堂（#3455）：沒收過錢，不問', () => {
      const deduct = (inv: string, ids: Map<string, string>, days: string[]) =>
        q('update invoice_items set suspended_session_ids = $2::uuid[] where invoice_id = $1', [
          inv,
          days.map((d) => ids.get(d)),
        ]);

      it('之後收班把那幾堂也取消：只列沒扣過的；全扣過的不列，也不寫數不出幾堂；沒扣過的照列', async () => {
        const { klass, ids } = await january('扣過停權再收班');
        const some = await enroll(klass);
        const all = await enroll(klass);
        const none = await enroll(klass);
        await deduct(await bill(some, { paid: 1500, amount: 1500 }), ids, GONE.slice(0, 2));
        await deduct(await bill(all, { paid: 1500, amount: 1500 }), ids, GONE);
        await bill(none, { paid: 3000 });
        await endClass(klass);
        expect(await missed(klass, some)).toEqual(GONE.slice(2));
        expect(await row(klass, all)).toBeUndefined();
        expect(await missed(klass, none)).toEqual(GONE);
      });

      it('扣過的那堂補在他又停權之後：不列成停權沒來；沒扣過的照列', async () => {
        const { klass, ids } = await january('扣過停權又停權', { cancelled: ['2026-01-07'] });
        const over = { status: 'suspended', changed: '2026-01-08' };
        const cut = await enroll(klass, over);
        const full = await enroll(klass, over);
        await deduct(await bill(cut, { paid: 2625, amount: 2625 }), ids, ['2026-01-07']);
        await bill(full, { paid: 3000 });
        await session(klass, '2026-01-09', 'scheduled', ids.get('2026-01-07'));
        await endClass(klass);
        const paused = async (kid: { id: string }) =>
          (await row(klass, kid))!.invoices.flatMap((i) => i.suspended);
        expect(await paused(cut)).toEqual(['2026-01-12', '2026-01-14']);
        expect(await paused(full)).toEqual(['2026-01-09', '2026-01-12', '2026-01-14']);
      });
    });

    it('停權前只有補給別人的課（#3471）：不算上過，不列還沒開帳', async () => {
      const cancelled = ['2026-01-05', '2026-01-07'];
      const { klass, ids } = await january('停權前補給別人', { cancelled });
      const over = { status: 'suspended', changed: '2026-01-07' };
      const on = await enroll(klass, over);
      const off = await enroll(klass, over);
      await session(klass, '2026-01-06', 'scheduled', ids.get('2026-01-07'), [on.student]);
      await endClass(klass);
      expect((await list(klass)).map((r) => [r.enrollmentId, r.unbilled.length])).toEqual([
        [on.id, 1],
      ]);
      expect(await row(klass, off)).toBeUndefined();
    });

    it('停權到班結束：停權期間沒來的另外寫；有來的不算', async () => {
      const { klass, ids } = await january('停權');
      const kid = await enroll(klass, { status: 'suspended', changed: '2026-01-06' });
      await bill(kid, { paid: 3000 });
      await present(ids, kid, ['2026-01-12']);
      await endClass(klass);
      expect(await row(klass, kid)).toMatchObject({
        needsDecision: true,
        suspended: true,
        invoices: [{ missed: GONE, suspended: ['2026-01-07', '2026-01-14'] }],
      });
    });

    it('上到結束日的班：停權沒來的也列；停權前上過、還沒開帳的列出那個月', async () => {
      const { klass } = await january('停權到期', { end: '2026-01-30' });
      const billed = await enroll(klass, { status: 'suspended', changed: '2026-01-13' });
      const open = await enroll(klass, { status: 'suspended', changed: '2026-01-13' });
      // 1/5 前就停權，1 月一堂都沒上：沒有要開的
      const none = await enroll(klass, { status: 'suspended', changed: '2026-01-02' });
      // 在籍、還沒開帳：整批開帳會開
      const active = await enroll(klass);
      await bill(billed, { paid: 3000 });
      expect(await endFinishedClasses(pool!, '2026-01-31', [ctx.orgId])).toBe(1);
      const rows = await list(klass, '2026-01-31');
      expect(rows.map((r) => r.enrollmentId).sort()).toEqual([billed.id, open.id].sort());
      expect(rows.find((r) => r.enrollmentId === billed.id)!.invoices).toMatchObject([
        { missed: [], suspended: ['2026-01-14', ...GONE] },
      ]);
      expect(rows.find((r) => r.enrollmentId === open.id)!.unbilled).toEqual([
        { periodMonth: '2026-01-01', billingPeriodId: null, periodName: null },
      ]);
      expect([none.id, active.id].some((id) => rows.some((r) => r.enrollmentId === id))).toBe(
        false,
      );
    });

    it('待繳費：沒開帳也列；上過課、還沒開帳的寫出那個月', async () => {
      const { klass, ids } = await january('待繳費');
      const never = await enroll(klass, { status: 'pending_payment' });
      const came = await enroll(klass, { status: 'pending_payment' });
      await present(ids, came, ['2026-01-05']);
      await endClass(klass);
      expect(await row(klass, never)).toMatchObject({ pending: true, unbilled: [] });
      expect(await row(klass, came)).toMatchObject({
        pending: true,
        needsDecision: true,
        unbilled: [{ periodMonth: '2026-01-01' }],
      });
    });

    it.each(['先請假一堂', '停一堂還沒補'])(
      '買 8 堂上 7 堂（%s）：還剩 1 堂；收回後消失',
      async (via) => {
        const { klass, ids } = await january(`堂數 ${via}`, {
          end: '2026-01-30',
          cancelled: via === '停一堂還沒補' ? ['2026-01-28'] : [],
        });
        const kid = await enroll(klass, { mode: 'session_pack' });
        const pack = await one(
          `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at)
         values ($1, $2, 8, '2026-01-01')`,
          [ctx.orgId, kid.id],
        );
        await present(ids, kid, JAN.slice(0, 7));
        if (via === '先請假一堂') {
          await q(
            `insert into attendance_records (org_id, event_id, student_id, status)
           select $1, event_id, $2, 'on_leave' from sessions where id = $3`,
            [ctx.orgId, kid.student, ids.get('2026-01-28')],
          );
        }
        await endFinishedClasses(pool!, '2026-01-31', [ctx.orgId]);
        expect(await row(klass, kid, '2026-01-31')).toMatchObject({
          needsDecision: true,
          packLeft: 1,
        });
        await q('update session_packs set released_count = 1 where id = $1', [pack]);
        expect(await row(klass, kid, '2026-01-31')).toBeUndefined();
      },
    );
  });

  describe('不用決定的', () => {
    it('上到結束日：繳清的不列，沒繳的只差繳費；月底前結束不會寫成數不出幾堂', async () => {
      const { klass } = await january('到期', { end: '2026-01-28' });
      const paid = await enroll(klass);
      const owing = await enroll(klass);
      await bill(paid, { paid: 3000 });
      await bill(owing, { paid: 1000 });
      await endFinishedClasses(pool!, '2026-01-31', [ctx.orgId]);
      expect(await list(klass, '2026-01-31')).toMatchObject([
        {
          enrollmentId: owing.id,
          needsDecision: false,
          invoices: [{ total: 3000, netPaid: 1000, missed: [], uncounted: false }],
        },
      ]);
    });

    it('餐費：收班當下就列、只列明天以後的；處理過了還在，退掉或過了才消失', async () => {
      const { klass } = await january('餐費');
      const kid = await enroll(klass);
      const inv = await bill(kid, { paid: 3200 });
      const item = await one(
        "insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 200)",
        [inv],
      );
      const meals = [];
      for (const d of [END, '2026-01-19', '2026-01-21']) {
        meals.push(
          await one(
            `insert into meal_records (org_id, student_id, meal_date, campus_id, ordered, chargeable,
                                       unit_price, invoice_item_id)
             values ($1, $2, $3, $4, true, true, 100, $5)`,
            [ctx.orgId, kid.student, d, fx.campus, item],
          ),
        );
      }
      await endClass(klass);
      const dates = async (today: string) =>
        (await row(klass, kid, today))?.meals.map((m) => m.date);
      expect(await row(klass, kid, END)).toMatchObject({
        needsDecision: false,
        meals: [
          { date: '2026-01-19', amount: 100, invoiceId: inv, campusNames: [] },
          { date: '2026-01-21' },
        ],
      });
      // 結束日還沒過：名單列餐，但還開不了單人表單
      const form = (today: string) =>
        classSettleForm(pool!, {
          orgId: ctx.orgId,
          campusIds: null,
          enrollmentId: kid.id,
          today,
        });
      expect(await form(END)).toBeNull();
      expect(await form('2026-01-19')).toMatchObject({ meals: [{ date: '2026-01-21' }] });
      await q('update enrollment_end_snapshots set settled_at = now() where enrollment_id = $1', [
        kid.id,
      ]);
      expect(await row(klass, kid, '2026-01-19')).toMatchObject({
        needsDecision: false,
        invoices: [],
        meals: [{ date: '2026-01-21' }],
      });
      await q('update meal_records set ordered = false, invoice_item_id = null where id = $1', [
        meals[2],
      ]);
      expect(await dates('2026-01-19')).toBeUndefined();
    });
  });

  describe('權限與分校', () => {
    it('班在本校、帳單在分校：兩校都看得到，只看得到一邊的標另一校；都沒有的看不到', async () => {
      const { klass } = await january('跨校');
      const kid = await enroll(klass);
      await bill(kid, { paid: 3000, campus: fx.other });
      await endClass(klass);
      const flag = async (scope: string[] | null) =>
        (await list(klass, TODAY, scope)).map((r) => r.otherCampus);
      expect(await flag(null)).toEqual([false]);
      expect(await flag([fx.campus, fx.other])).toEqual([false]);
      expect(await flag([fx.campus])).toEqual([true]);
      expect(await flag([fx.other])).toEqual([true]);
      expect(await flag([])).toEqual([]);
    });

    it('只剩餐要退、餐的帳單在分校：兩校都看得到，只看得到一邊的標另一校', async () => {
      const { klass } = await january('餐在分校');
      const kid = await enroll(klass);
      const inv = await one(
        `insert into invoices (org_id, campus_id, student_id, issued_at)
         values ($1, $2, $3, '2026-01-01')`,
        [ctx.orgId, fx.other, kid.student],
      );
      const item = await one(
        "insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 100)",
        [inv],
      );
      await q(
        `insert into meal_records (org_id, student_id, meal_date, campus_id, ordered, chargeable,
                                   unit_price, invoice_item_id)
         values ($1, $2, '2026-01-21', $3, true, true, 100, $4)`,
        [ctx.orgId, kid.student, fx.campus, item],
      );
      await endClass(klass);
      const flag = async (scope: string[]) =>
        (await list(klass, TODAY, scope)).map((r) => r.otherCampus);
      expect(await flag([fx.campus, fx.other])).toEqual([false]);
      expect(await flag([fx.campus])).toEqual([true]);
      expect(await flag([fx.other])).toEqual([true]);
    });

    it('路由：財務看得到、可以只看一班；沒有財務權限 403', async () => {
      const { klass } = await january('路由');
      const kid = await enroll(klass);
      await bill(kid, { paid: 3000 });
      await endClass(klass);
      const get = () => app.request(`/api/class-settlements?classId=${klass}`, {}, env);
      const res = await get();
      expect(res.status).toBe(200);
      const { data } = (await res.json()) as { data: Array<{ enrollmentId: string }> };
      expect(data.map((r) => r.enrollmentId)).toEqual([kid.id]);
      ctx.permissions = ['manage_courses'];
      expect((await get()).status).toBe(403);
      ctx.permissions = [...PERMISSIONS];
      // scope-contract: GET /api/class-settlements
      const count = async (scope: string[] | null) => {
        ctx.campusScope = scope;
        const body = (await (await get()).json()) as { data: unknown[] };
        ctx.campusScope = null;
        return body.data.length;
      };
      expect(await count([fx.campus])).toBe(1);
      expect(await count([fx.other])).toBe(0);
      expect(await count([])).toBe(0);
    });
  });

  /** 照表單送出：`waives` 沒寫到的帳單＝照收 */
  const decide = async (
    kid: { id: string },
    waives: Record<string, number> = {},
    over: Partial<Parameters<typeof decideClassSettle>[1]> = {},
  ) => {
    const form = await formOf(kid);
    return decideClassSettle(pool!, {
      orgId: ctx.orgId,
      userId: ctx.userId,
      enrollmentId: kid.id,
      campusIds: null,
      today: TODAY,
      settledAt: form?.settledAt ?? null,
      invoices: (form?.invoices ?? []).map((i) => ({
        id: i.id,
        total: i.total,
        netPaid: i.netPaid,
        waive: waives[i.id] ?? null,
      })),
      unbilled: [],
      keepNote: '跟家長談好的',
      ...over,
    });
  };
  const formOf = (kid: { id: string }, campusIds: string[] | null = null) =>
    classSettleForm(pool!, { orgId: ctx.orgId, campusIds, enrollmentId: kid.id, today: TODAY });
  const total = async (inv: string) =>
    (
      await q<{ n: number }>(
        'select coalesce(sum(amount), 0)::int as n from invoice_items where invoice_id = $1',
        [inv],
      )
    )[0]!.n;
  const waivers = (kid: { id: string }) =>
    q<{ day: string; amount: number; decided: boolean; recharged: boolean; item: boolean }>(
      `select s.session_date::text as day, w.amount, w.decided_at is not null as decided,
              w.recharged_at is not null as recharged, w.adjustment_item_id is not null as item
         from session_waivers w join sessions s on s.id = w.session_id
        where w.enrollment_id = $1 and w.source = 'class_end' order by s.session_date`,
      [kid.id],
    );
  const actionsOf = (kid: { id: string }) =>
    q<{ id: string; reason: string; amount: number; revoked: boolean }>(
      `select id, reason::text, amount, revoked_at is not null as revoked from refund_actions
        where enrollment_id = $1 order by created_at, id`,
      [kid.id],
    );
  /** 提早收、繳清的一位 */
  const paidKid = async (name: string) => {
    const { klass, ids } = await january(name);
    const kid = await enroll(klass);
    const inv = await bill(kid, { paid: 3000 });
    await endClass(klass);
    return { klass, ids, kid, inv };
  };

  describe('決定', () => {
    it('少收 1,000：應繳 2,000、進待退清單；每堂記 250、結束日與收班快照不動、從名單消失', async () => {
      const { klass, kid, inv } = await paidKid('少收');
      expect(await decide(kid, { [inv]: 1000 })).toMatchObject({ ok: true, redo: false });
      expect(await total(inv)).toBe(2000);
      expect(await waivers(kid)).toEqual(
        GONE.map((day) => ({ day, amount: 250, decided: true, recharged: false, item: true })),
      );
      expect(await actionsOf(kid)).toMatchObject([{ reason: 'class_end_settle', amount: 0 }]);
      expect(await list(klass)).toEqual([]);
      const [e] = await q(
        `select e.effective_to::text as end, x.settled_at is not null as settled
           from enrollments e join enrollment_end_snapshots x on x.enrollment_id = e.id where e.id = $1`,
        [kid.id],
      );
      expect(e).toEqual({ end: END, settled: true });
      const queue = await overpaidQueue(pool!, { orgId: ctx.orgId, campusIds: null });
      expect(queue.find((r) => r.invoiceId === inv)?.overpaid).toBe(1000);
      const settled = (campusIds: string[] | null) =>
        settledList(pool!, { orgId: ctx.orgId, campusIds, classId: klass });
      expect(await settled(null)).toMatchObject([{ enrollmentId: kid.id, waived: 1000 }]);
      expect(await settled([fx.other])).toEqual([]);
    });

    it('照收：帳單不動，收班取消的堂記 0 元、已決定；同一張別班先前的退費照樣撤得回', async () => {
      const { klass, kid, inv } = await paidKid('照收');
      const other = await january('照收別班');
      const mate = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
         values ($1, $2, $3, 'active', 'monthly', '2025-12-29')`,
        [ctx.orgId, other.klass, kid.student],
      );
      const refund = await one(
        `insert into refund_actions (org_id, invoice_id, enrollment_id, reason, amount)
         values ($1, $2, $3, 'sessions', 0)`,
        [ctx.orgId, inv, mate],
      );
      expect((await decide(kid)).ok).toBe(true);
      expect(await total(inv)).toBe(3000);
      expect(await waivers(kid)).toEqual(
        GONE.map((day) => ({ day, amount: 0, decided: true, recharged: false, item: false })),
      );
      expect(await list(klass)).toEqual([]);
      const revoke = (actionId: string) =>
        checkRevoke(pool!, { orgId: ctx.orgId, invoiceId: inv, actionId, lock: false });
      expect(await revoke(refund)).toHaveProperty('action');
      const mine = (await actionsOf(kid))[0]!.id;
      expect(await revoke(mine)).toEqual({ block: 'class-end' });
    });

    it('金額超過剩下的學費、少於堂數、沒寫原因、應繳變了：都不寫', async () => {
      const { klass, kid, inv } = await paidKid('擋金額');
      expect(await decide(kid, { [inv]: 3001 })).toEqual({ ok: false, reason: 'amount-invalid' });
      expect(await decide(kid, { [inv]: 3 })).toEqual({ ok: false, reason: 'amount-invalid' });
      expect(await decide(kid, {}, { keepNote: ' ' })).toEqual({
        ok: false,
        reason: 'note-required',
      });
      const stale = [{ id: inv, waive: null, total: 2900, netPaid: 3000 }];
      expect(await decide(kid, {}, { invoices: stale })).toEqual({ ok: false, reason: 'stale' });
      expect(await decide(kid, {}, { invoices: [] })).toEqual({ ok: false, reason: 'stale' });
      expect(await actionsOf(kid)).toEqual([]);
      expect(await missed(klass, kid)).toEqual(GONE);
    });

    it('兩人同時按：只有一個寫得進去；班剛被重開的寫不進去', async () => {
      const { kid, inv } = await paidKid('同時');
      // 兩人看到的是同一份畫面
      const seen = {
        settledAt: null,
        invoices: [{ id: inv, waive: 1000, total: 3000, netPaid: 3000 }],
      };
      const both = await Promise.all([decide(kid, {}, seen), decide(kid, {}, seen)]);
      expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
      expect(await total(inv)).toBe(2000);
      const back = await paidKid('重開');
      const form = (await formOf(back.kid))!;
      await reopen(back.klass, [back.kid]);
      expect(
        await decide(back.kid, {}, { invoices: form.invoices.map((i) => ({ ...i, waive: null })) }),
      ).toEqual({ ok: false, reason: 'stale' });
      expect(await actionsOf(back.kid)).toEqual([]);
    });

    it('還沒過結束日不能決定', async () => {
      const { kid, inv } = await paidKid('當天');
      const r = await decide(kid, { [inv]: 1000 }, { today: END });
      expect(r).toEqual({ ok: false, reason: 'stale' });
    });

    it('停權沒來的堂只記在決定上，不記每堂', async () => {
      const { klass } = await january('停權決定');
      const kid = await enroll(klass, { status: 'suspended', changed: '2026-01-06' });
      const inv = await bill(kid, { paid: 3000 });
      await endClass(klass);
      expect(await decide(kid, { [inv]: 700 })).toMatchObject({ ok: true });
      // 停權 3 堂＋收班取消 4 堂，各 100
      expect((await waivers(kid)).map((w) => [w.day, w.amount])).toEqual(GONE.map((d) => [d, 100]));
      expect(await total(inv)).toBe(2300);
      expect(await decide(kid)).toMatchObject({ ok: true, redo: true });
      expect(await total(inv)).toBe(3000);
    });

    it('補課請假又停權的那堂（#3471）：兩張名單各決定一次，那堂只減一次', async () => {
      const { klass, ids } = await january('兩邊各決定', { cancelled: ['2026-01-07'] });
      const kid = await enroll(klass, { status: 'suspended', changed: '2026-01-12' });
      const inv = await bill(kid, { paid: 3000 });
      await makeupWithLeave(klass, ids, [kid], kid);
      await endClass(klass);
      const seventh = ids.get('2026-01-07')!;
      expect(await decide(kid, { [inv]: 1000 })).toMatchObject({ ok: true });
      expect(await total(inv)).toBe(2000);
      // 班結束那邊沒有把 1/7 算進去，所以停課清單還要問一次
      expect(await stopped(klass)).toEqual([[kid.id, seventh]]);
      await withTx(pool!, (db) =>
        saveDecisionsInTx(db, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          userName: null,
          reason: '停課沒補',
          today: TODAY,
          choice: 'refund',
          rows: [
            {
              enrollmentId: kid.id,
              invoiceId: inv,
              sessionIds: [seventh],
              amount: 300,
              expected: { total: 2000, netPaid: 3000 },
            },
          ],
        }),
      );
      expect(await total(inv)).toBe(1700);
      expect(
        await q('select amount from session_waivers where enrollment_id = $1 and session_id = $2', [
          kid.id,
          seventh,
        ]),
      ).toEqual([{ amount: 300 }]);
      expect([await stopped(klass), await list(klass)]).toEqual([[], []]);
    });

    it('少收讓同一張付清：別班待繳費的報名轉正式', async () => {
      const { klass } = await january('付清');
      const kid = await enroll(klass);
      const inv = await bill(kid, { paid: 5000 });
      const other = await january('付清別班');
      const mate = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
         values ($1, $2, $3, 'pending_payment', 'monthly', '2025-12-29')`,
        [ctx.orgId, other.klass, kid.student],
      );
      await q(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month)
         values ($1, $2, 'tuition', 3000, '2026-01-01')`,
        [inv, mate],
      );
      await endClass(klass);
      expect(await decide(kid, { [inv]: 1000 })).toMatchObject({
        ok: true,
        paidOff: [{ invoiceId: inv, activated: [{ id: mate }] }],
      });
    });

    it('待繳費、上過課沒開帳：當場開單，0 元也開；之後不再列', async () => {
      const { klass, ids } = await january('當場開');
      const kid = await enroll(klass, { status: 'pending_payment' });
      await present(ids, kid, ['2026-01-05']);
      await endClass(klass);
      expect(await decide(kid)).toEqual({ ok: false, reason: 'stale' });
      const month = { periodMonth: '2026-01-01', billingPeriodId: null };
      const r = await decide(kid, {}, { unbilled: [{ ...month, amount: 800 }] });
      expect(r).toMatchObject({ ok: true, opened: [{ amount: 800 }] });
      const [item] = await q<{ note: string; amount: number }>(
        "select note, amount::int as amount from invoice_items where enrollment_id = $1 and type = 'tuition'",
        [kid.id],
      );
      expect(item).toEqual({ note: '班結束：當場開 1 月', amount: 800 });
      expect(await list(klass)).toEqual([]);
      // 金額開錯：作廢那張，改決定時重新列出那個月
      expect((await formOf(kid))!.unbilled).toEqual([]);
      await q(
        `update invoices set voided_at = now(), voided_by = $2, void_reason = '開錯' where student_id = $1`,
        [kid.student, ctx.userId],
      );
      expect(await decide(kid, {}, { unbilled: [{ ...month, amount: 0 }] })).toMatchObject({
        ok: true,
        redo: true,
        opened: [{ amount: 0 }],
      });
    });

    it('停權的人當場開單：明細記下停權沒來的堂，改決定時不再拿那幾堂來問（#3580）', async () => {
      const { klass, ids } = await january('當場開停權');
      const kid = await enroll(klass, { status: 'suspended', changed: '2026-01-06' });
      await endClass(klass);
      const month = { periodMonth: '2026-01-01', billingPeriodId: null };
      expect(await decide(kid, {}, { unbilled: [{ ...month, amount: 400 }] })).toMatchObject({
        ok: true,
        opened: [{ amount: 400 }],
      });
      const [item] = await q<{ skipped: string[] }>(
        "select suspended_session_ids as skipped from invoice_items where enrollment_id = $1 and type = 'tuition'",
        [kid.id],
      );
      expect([...item!.skipped].sort()).toEqual(
        ['2026-01-07', '2026-01-12', '2026-01-14'].map((d) => ids.get(d)!).sort(),
      );
      expect((await formOf(kid))!.invoices.flatMap((i) => i.suspended)).toEqual([]);
    });

    it('班在本校、帳單在分校：只看得到一邊的不能送', async () => {
      const { klass } = await january('決定跨校');
      const kid = await enroll(klass);
      await bill(kid, { paid: 3000, campus: fx.other });
      await endClass(klass);
      expect(await decide(kid, {}, { campusIds: [fx.campus] })).toEqual({
        ok: false,
        reason: 'other-campus',
      });
      expect(await decide(kid, {}, { campusIds: [] })).toEqual({ ok: false, reason: 'not-listed' });
      expect((await decide(kid, {}, { campusIds: [fx.campus, fx.other] })).ok).toBe(true);
    });
  });

  describe('堂數', () => {
    /** 買 8 堂上 7 堂，8,000 元繳清 */
    const packKid = async (name: string) => {
      const { klass, ids } = await january(name);
      const kid = await enroll(klass, { mode: 'session_pack' });
      const inv = await one(
        `insert into invoices (org_id, campus_id, student_id, issued_at) values ($1, $2, $3, '2026-01-01')`,
        [ctx.orgId, fx.campus, kid.student],
      );
      const item = await one(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount) values ($1, $2, 'session_pack', 8000)`,
        [inv, kid.id],
      );
      await pay(inv, 8000);
      const pack = await one(
        `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, invoice_item_id)
         values ($1, $2, 4, '2026-01-01', $3)`,
        [ctx.orgId, kid.id, item],
      );
      await present(ids, kid, JAN.slice(0, 3));
      await endClass(klass);
      const released = async () =>
        (
          await q<{ n: number }>('select released_count as n from session_packs where id = $1', [
            pack,
          ])
        )[0]!.n;
      return { klass, kid, inv, released };
    };

    it('退：剩 1 堂收回、帳單減 1,000；改成保留就還回來', async () => {
      const { klass, kid, inv, released } = await packKid('退堂數');
      expect((await formOf(kid))!.invoices).toMatchObject([{ packLeft: 1, asked: true }]);
      expect((await decide(kid, { [inv]: 1000 })).ok).toBe(true);
      expect([await released(), await total(inv)]).toEqual([1, 7000]);
      expect(
        await q(
          `select pack_count, amount from session_waivers where enrollment_id = $1 and session_pack_id is not null`,
          [kid.id],
        ),
      ).toEqual([{ pack_count: 1, amount: 1000 }]);
      expect(await list(klass)).toEqual([]);
      const form = (await formOf(kid))!;
      expect(form).toMatchObject({
        packLeft: 1,
        invoices: [{ packLeft: 1, feeLeft: 8000, previous: { waive: 1000 } }],
      });
      expect((await decide(kid)).ok).toBe(true);
      expect([await released(), await total(inv)]).toEqual([0, 8000]);
    });

    it('保留：不動錢、堂數留著、從名單消失', async () => {
      const { klass, kid, inv, released } = await packKid('保留堂數');
      expect((await decide(kid)).ok).toBe(true);
      expect([await released(), await total(inv)]).toEqual([0, 8000]);
      expect(await list(klass)).toEqual([]);
    });
  });

  describe('改決定', () => {
    it('照收改少收：每堂紀錄接著用、舊決定標成撤回；畫面是舊的（別人先改了）擋下', async () => {
      const { kid, inv } = await paidKid('照收改少收');
      expect((await decide(kid)).ok).toBe(true);
      const old = (await formOf(kid))!;
      expect(old.invoices).toMatchObject([
        { missed: GONE, feeLeft: 3000, previous: { waive: null } },
      ]);
      expect(await decide(kid, { [inv]: 1000 })).toMatchObject({ ok: true, redo: true });
      expect(await total(inv)).toBe(2000);
      expect((await waivers(kid)).map((w) => w.amount)).toEqual([250, 250, 250, 250]);
      expect((await actionsOf(kid)).map((a) => a.revoked)).toEqual([true, false]);
      expect(await decide(kid, {}, { settledAt: old.settledAt })).toEqual({
        ok: false,
        reason: 'stale',
      });
      expect(await decide(kid, {}, { settledAt: null })).toEqual({ ok: false, reason: 'stale' });
    });

    it('少收 1,000 改 1,200：表單帶出 1,000、最多還能填 3,000；帳單合計對', async () => {
      const { kid, inv } = await paidKid('改金額');
      await decide(kid, { [inv]: 1000 });
      expect((await formOf(kid))!.invoices).toMatchObject([
        { total: 2000, feeLeft: 3000, waived: 0, previous: { waive: 1000, note: '跟家長談好的' } },
      ]);
      expect((await decide(kid, { [inv]: 1200 })).ok).toBe(true);
      expect(await total(inv)).toBe(1800);
      expect((await formOf(kid))!.invoices[0]!.previous!.waive).toBe(1200);
      expect((await waivers(kid)).every((w) => w.amount === 300 && !w.recharged)).toBe(true);
    });

    it('少收 1,000、退了錢，改照收：家長要再繳 1,000；那幾堂留著補收的記號', async () => {
      const { kid, inv } = await paidKid('改照收');
      await decide(kid, { [inv]: 1000 });
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
         values ($1, $2, 'refund', 1000, '2026-01-18', 'cash', $3)`,
        [ctx.orgId, inv, ctx.userId],
      );
      expect(await decide(kid)).toMatchObject({ ok: true, owedAgain: [{ invoiceId: inv }] });
      expect(await total(inv)).toBe(3000);
      expect(await waivers(kid)).toEqual(
        GONE.map((day) => ({ day, amount: 0, decided: true, recharged: true, item: true })),
      );
    });

    it('已經補收過一堂的，改照收只加回還沒補的', async () => {
      const { kid, inv, ids } = await paidKid('補過一堂');
      await decide(kid, { [inv]: 1000 });
      await withTx(pool!, (db) =>
        rechargeSessionsInTx(db, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          invoiceId: inv,
          enrollmentId: kid.id,
          sessionIds: [ids.get(GONE[0]!)!],
          note: '有來補',
        }),
      );
      expect(await total(inv)).toBe(2250);
      expect((await formOf(kid))!.invoices[0]!.previous!.waive).toBe(750);
      expect((await decide(kid)).ok).toBe(true);
      expect(await total(inv)).toBe(3000);
    });

    it('照收、那堂復課（紀錄已刪），再選一次照收：不重寫那堂的紀錄', async () => {
      const { kid, ids } = await paidKid('復課後照收');
      await decide(kid);
      const back = ids.get('2026-01-19');
      await q('delete from session_waivers where enrollment_id = $1 and session_id = $2', [
        kid.id,
        back,
      ]);
      await q("update sessions set status = 'scheduled' where id = $1", [back]);
      expect((await decide(kid)).ok).toBe(true);
      expect((await waivers(kid)).map((w) => w.day)).toEqual(GONE.slice(1));
    });

    it('少收、補收、那幾堂又被別的不收蓋掉：舊決定不能再整筆補收一次（#3469）', async () => {
      const { kid, ids, inv } = await paidKid('補收兩次');
      await decide(kid, { [inv]: 1000 });
      const actionId = (await actionsOf(kid))[0]!.id;
      const scope = { orgId: ctx.orgId, userId: ctx.userId, invoiceId: inv, note: '補' };
      await withTx(pool!, (db) =>
        rechargeSessionsInTx(db, {
          ...scope,
          enrollmentId: kid.id,
          sessionIds: GONE.map((d) => ids.get(d)!),
        }),
      );
      await q(
        `update session_waivers set refund_action_id = null, adjustment_item_id = null where enrollment_id = $1`,
        [kid.id],
      );
      expect(await withTx(pool!, (db) => rechargeActionInTx(db, { ...scope, actionId }))).toEqual({
        status: 'blocked',
        block: 'nothing',
      });
      expect(await total(inv)).toBe(3000);
    });

    it('補收過、班重開又再收一次：名單列得到、存得進去（#3469）', async () => {
      const { klass, kid, inv } = await paidKid('又收一次');
      await decide(kid, { [inv]: 1000 });
      await decide(kid);
      // 重開、復課時清掉決定（#3469 的做法），再收班
      await reopen(klass, [kid]);
      await q("update sessions set status = 'scheduled' where class_id = $1", [klass]);
      await q(
        'update session_waivers set decided_at = null, decided_by = null where enrollment_id = $1',
        [kid.id],
      );
      await endClass(klass);
      expect(await missed(klass, kid)).toEqual(GONE);
      expect((await formOf(kid))!.invoices[0]!.previous).toBeNull();
      expect((await decide(kid, { [inv]: 400 })).ok).toBe(true);
      expect(await total(inv)).toBe(2600);
      expect((await waivers(kid)).every((w) => w.amount === 100 && w.decided)).toBe(true);
    });
  });

  describe('一直沒繳的人', () => {
    const cancel = (kid: { id: string }, campusIds: string[] | null = null) =>
      cancelClassSettle(pool!, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        enrollmentId: kid.id,
        campusIds,
        today: TODAY,
      });

    it('取消報名：帳單作廢；上過課的擋下；不是待繳費的擋下', async () => {
      const { klass, ids } = await january('取消報名');
      const never = await enroll(klass, { status: 'pending_payment' });
      const came = await enroll(klass, { status: 'pending_payment' });
      const active = await enroll(klass);
      const inv = await bill(never);
      await bill(active);
      await present(ids, came, ['2026-01-05']);
      await endClass(klass);
      expect((await cancel(never)).ok).toBe(true);
      expect(
        await q('select voided_at is not null as voided from invoices where id = $1', [inv]),
      ).toEqual([{ voided: true }]);
      expect(await row(klass, never)).toBeUndefined();
      expect(await cancel(came)).toEqual({ ok: false, reason: 'attended' });
      expect(await cancel(active)).toEqual({ ok: false, reason: 'not-pending' });
    });

    const status = async (kid: { id: string }) =>
      (
        await q<{ s: string }>('select status::text as s from enrollments where id = $1', [kid.id])
      )[0]!.s;

    it('取消報名只收名單上的：還在上的、別校的班 404；沒到結束日、處理過、有別校帳單 409', async () => {
      const pending = { status: 'pending_payment' };
      const going = await enroll((await january('還在上')).klass, pending);
      const later = await january('下個月才收');
      const soon = await enroll(later.klass, pending);
      await endClass(later.klass, '2026-02-10');
      const ended = await january('收掉了');
      const kept = await enroll(ended.klass, pending);
      const mine = await enroll(ended.klass, pending);
      const split = await enroll(ended.klass, pending);
      await bill(kept);
      await bill(split, { campus: fx.other });
      await endClass(ended.klass);
      expect((await decide(kept)).ok).toBe(true);
      expect(await cancel(going)).toEqual({ ok: false, reason: 'not-listed' });
      expect(await cancel(mine, [fx.other])).toEqual({ ok: false, reason: 'not-listed' });
      expect(await cancel(soon)).toEqual({ ok: false, reason: 'stale' });
      expect(await cancel(kept)).toEqual({ ok: false, reason: 'stale' });
      expect(await cancel(split, [fx.campus])).toEqual({ ok: false, reason: 'other-campus' });
      for (const kid of [going, soon, kept, mine, split])
        expect(await status(kid)).toBe('pending_payment');
      expect((await cancel(mine, [fx.campus])).ok).toBe(true);
      expect(await status(mine)).toBe('void');
    });

    it('取消報名：班重開、他沒回來的照樣可以；兩人同時按只成一次', async () => {
      const { klass } = await january('重開沒回來');
      const kid = await enroll(klass, { status: 'pending_payment' });
      await bill(kid);
      await endClass(klass);
      await reopen(klass, []);
      const both = await Promise.all([cancel(kid), cancel(kid)]);
      expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
      expect(await status(kid)).toBe('void');
    });

    it('取消報名：收過錢、家長回報轉帳還沒對的擋下，什麼都沒寫', async () => {
      const { klass } = await january('擋取消');
      const paid = await enroll(klass, { status: 'pending_payment' });
      const reported = await enroll(klass, { status: 'pending_payment' });
      await bill(paid, { paid: 500 });
      const inv = await bill(reported);
      await q(
        `insert into payment_reports (org_id, invoice_id, student_id, amount, reported_by)
         values ($1, $2, $3, 3000, $4)`,
        [ctx.orgId, inv, reported.student, ctx.userId],
      );
      await endClass(klass);
      expect(await cancel(paid)).toEqual({ ok: false, reason: 'paid' });
      expect(await cancel(reported)).toEqual({ ok: false, reason: 'reported' });
      for (const kid of [paid, reported]) {
        expect(await status(kid)).toBe('pending_payment');
        expect(await row(klass, kid)).toMatchObject({ pending: true });
      }
    });

    it('照收後才繳清：申請完成，標成班已結束（不發「報名已完成」）；結束日還沒到的照發', async () => {
      const complete = async (name: string, endDate: string) => {
        const { klass } = await january(name);
        const kid = await enroll(klass);
        const inv = await bill(kid);
        await endClass(klass, endDate);
        await q("update enrollments set status = 'active' where id = $1", [kid.id]);
        await q(
          `insert into enrollment_requests (org_id, student_id, class_id, enrollment_id, status, requested_by)
           values ($1, $2, $3, $4, 'awaiting_payment', $5)`,
          [ctx.orgId, kid.student, klass, kid.id, ctx.userId],
        );
        return withTx(pool!, (db) => completeRequestsOnInvoice(db, ctx.orgId, inv));
      };
      expect(await complete('已結束', END)).toMatchObject([{ classEnded: true }]);
      expect(await complete('還沒結束', '2099-12-31')).toMatchObject([{ classEnded: false }]);
    });
  });

  // 名單讀真的今天：班 1/15 已經結束
  it('路由：讀表單、送出、改決定；應繳不同 409、金額不對 400、沒有財務權限 403', async () => {
    const { klass, kid, inv } = await paidKid('決定路由');
    const url = `/api/class-settlements/${kid.id}`;
    const post = (body: unknown, path = url) =>
      app.request(
        path,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        env,
      );
    const form = async () =>
      ((await (await app.request(url, {}, env)).json()) as { data: { settledAt: string | null } })
        .data;
    const body = { settledAt: null as string | null, note: '談好的' };
    const at = (waive: number | null, shown = 3000) => [
      { id: inv, waive, total: shown, netPaid: 3000 },
    ];
    expect((await form()).settledAt).toBeNull();
    expect((await post({ ...body, invoices: at(1000, 2999) })).status).toBe(409);
    expect((await post({ ...body, invoices: at(5000) })).status).toBe(400);
    ctx.permissions = ['manage_courses', 'manage_students'];
    expect((await post({ ...body, invoices: at(1000) })).status).toBe(403);
    expect((await post({}, `${url}/cancel`)).status).toBe(403);
    ctx.permissions = [...PERMISSIONS];
    expect((await post({ ...body, invoices: at(1000) })).status).toBe(200);
    const { settledAt } = await form();
    expect(settledAt).not.toBeNull();
    expect((await post({ ...body, settledAt, invoices: at(null, 2000) })).status).toBe(200);
    expect(await total(inv)).toBe(3000);
    expect((await post({}, `${url}/cancel`)).status).toBe(409);
    // 取消報名只要財務管理（R49）；今天有訂餐要先選
    const never = await enroll((await january('財務取消')).klass, { status: 'pending_payment' });
    const [{ class_id: ended }] = (await q('select class_id from enrollments where id = $1', [
      never.id,
    ])) as [{ class_id: string }];
    await endClass(ended);
    await q(
      `insert into meal_records (org_id, student_id, meal_date, campus_id, ordered, chargeable, unit_price)
       values ($1, $2, (now() at time zone 'Asia/Taipei')::date, $3, true, true, 100)`,
      [ctx.orgId, never.student, fx.campus],
    );
    const cancelUrl = `/api/class-settlements/${never.id}/cancel`;
    ctx.permissions = ['manage_students'];
    expect((await post({}, cancelUrl)).status).toBe(403);
    ctx.permissions = ['manage_finance'];
    const asked = await post({}, cancelUrl);
    expect([asked.status, ((await asked.json()) as { code: string }).code]).toEqual([
      409,
      'TODAY_MEAL',
    ]);
    expect((await post({ cancelTodayMeal: true }, cancelUrl)).status).toBe(200);
    ctx.permissions = [...PERMISSIONS];
    // scope-contract: POST /api/class-settlements/:enrollmentId
    // scope-contract: POST /api/class-settlements/:enrollmentId/cancel
    const blocked = await enroll((await january('別校不能送')).klass, {
      status: 'pending_payment',
    });
    const [{ class_id: blockedClass }] = (await q(
      'select class_id from enrollments where id = $1',
      [blocked.id],
    )) as [{ class_id: string }];
    await endClass(blockedClass);
    const blockedUrl = `/api/class-settlements/${blocked.id}`;
    for (const scope of [[fx.other], []]) {
      ctx.campusScope = scope;
      expect((await post({ settledAt: null, invoices: [] }, blockedUrl)).status).toBe(404);
      expect((await post({}, `${blockedUrl}/cancel`)).status).toBe(404);
    }
    ctx.campusScope = [fx.campus];
    expect((await post({ settledAt: null, invoices: [] }, blockedUrl)).status).toBe(200);
    ctx.campusScope = null;
    // scope-contract: GET /api/class-settlements/settled
    // scope-contract: GET /api/class-settlements/:enrollmentId
    const seen = async (scope: string[] | null) => {
      ctx.campusScope = scope;
      const settled = await app.request(`/api/class-settlements/settled?classId=${klass}`, {}, env);
      // 先讀完再發下一個：GET 回應被 jsonEtag clone 過，還沒讀就遇到 GC，Node 會把內容收掉（#3701）
      const { data } = (await settled.json()) as { data: unknown[] };
      const one = await app.request(url, {}, env);
      ctx.campusScope = null;
      return [data.length, one.status];
    };
    expect(await seen([fx.campus])).toEqual([1, 200]);
    expect(await seen([fx.other])).toEqual([0, 404]);
  });

  describe('隔天通知財務', () => {
    const NEXT = '2026-01-16';
    const fire = (today = NEXT) => enqueueClassSettleNotices(pool!, today, [ctx.orgId]);
    const notes = (klass: string) =>
      q<{ user_id: string; key: string; title: string; body: string }>(
        `select user_id, dedupe_key as key, payload->>'title' as title, payload->>'body' as body
           from notifications where org_id = $1 and kind = 'class_ended' and payload->>'url' = $2`,
        [ctx.orgId, `/admin/payments/class-end?classId=${klass}`],
      );
    let home = '';
    let far = '';
    beforeAll(async () => {
      home = await staffOf(fx.campus);
      far = await staffOf(fx.other);
      await staffOf(fx.campus, 'manage_courses');
    }, 60_000);
    /** 已開帳、還訂著的餐（1/21） */
    const mealLater = async ({ student }: { student: string }) => {
      const inv = await one(
        `insert into invoices (org_id, campus_id, student_id, issued_at) values ($1, $2, $3, '2026-01-01')`,
        [ctx.orgId, fx.campus, student],
      );
      const item = await one(
        "insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 100)",
        [inv],
      );
      await q(
        `insert into meal_records (org_id, student_id, meal_date, campus_id, ordered, chargeable,
                                   unit_price, invoice_item_id)
         values ($1, $2, '2026-01-21', $3, true, true, 100, $4)`,
        [ctx.orgId, student, fx.campus, item],
      );
    };

    it('有人要決定才發：只發給看得到的財務，只差繳費的不算；重跑不重複', async () => {
      const { klass, ids } = await january('通知');
      const gone = await enroll(klass);
      const split = await enroll(klass);
      await bill(gone);
      await bill(split, { campus: fx.other });
      await endClass(klass);
      // 上到結束日、只差繳費；課都上完也繳清
      const full = await january('通知只差繳費', { end: END });
      await bill(await enroll(full.klass), { amount: 3000 });
      await endFinishedClasses(pool!, NEXT, [ctx.orgId]);
      expect(ids.size).toBe(8);
      // 結束日當天還不發：名單上已經有餐要退也一樣
      await mealLater(gone);
      await fire(END);
      expect(await notes(klass)).toEqual([]);
      await fire();
      const sent = await notes(klass);
      const [{ id: run }] = (await q('select id from class_end_runs where class_id = $1', [
        klass,
      ])) as [{ id: string }];
      expect(new Map(sent.map((n) => [n.user_id, n.title]))).toEqual(
        new Map([
          [home, '通知 1/15 結束，還有 2 位的錢要處理'],
          [far, '通知 1/15 結束，還有 1 位的錢要處理'],
        ]),
      );
      expect(new Set(sent.map((n) => n.key))).toEqual(new Set([classEndedKey(run)]));
      expect(await notes(full.klass)).toEqual([]);
      await fire();
      expect(await notes(klass)).toHaveLength(2);
    });

    it('上到結束日的班，排程同一輪收班並通知；處理完或過了 7 天的不發', async () => {
      const { klass } = await january('排程通知', { end: END, cancelled: [] });
      const kid = await enroll(klass, { status: 'pending_payment' });
      await bill(kid);
      const done = await january('都處理完');
      const handled = await enroll(done.klass);
      await bill(handled);
      await endClass(done.klass);
      // 決定過的人還訂著餐：他處理時就看得到，不再通知
      await mealLater(handled);
      await q(
        'update enrollment_end_snapshots set settled_at = now() where run_id in (select id from class_end_runs where class_id = $1)',
        [done.klass],
      );
      const late = await january('太久了');
      await bill(await enroll(late.klass));
      await endClass(late.klass, '2026-01-08', '2026-01-08');
      const opts = { today: NEXT, batchSize: 10, push: null, orgIds: [ctx.orgId] };
      await runPush(pool!, { ...opts, sendOnly: true });
      expect(await notes(klass)).toEqual([]);
      await runPush(pool!, opts);
      expect((await notes(klass)).map((n) => n.user_id)).toEqual([home]);
      expect(await notes(done.klass)).toEqual([]);
      expect(await notes(late.klass)).toEqual([]);
    });

    it('收班當下收到的人不再收、沒收到的補發；重開後同一天再收會再發', async () => {
      const { klass } = await january('當天發過');
      const mine = await enroll(klass);
      const split = await enroll(klass);
      await bill(mine);
      await bill(split, { campus: fx.other });
      await endClass(klass);
      const latest = async () =>
        (
          await q<{ id: string }>(
            'select id from class_end_runs where class_id = $1 order by created_at desc limit 1',
            [klass],
          )
        )[0]!.id;
      await q(
        `insert into notifications (org_id, user_id, role, kind, dedupe_key, payload, created_at)
         values ($1, $2, 'admin', 'class_ended', $3, $4, '2026-01-15 21:00+08')`,
        [
          ctx.orgId,
          home,
          classEndedKey(await latest()),
          { title: '當天', body: '', url: `/admin/payments/class-end?classId=${klass}` },
        ],
      );
      await fire();
      expect(new Map((await notes(klass)).map((n) => [n.user_id, n.title]))).toEqual(
        new Map([
          [home, '當天'],
          [far, '當天發過 1/15 結束，還有 1 位的錢要處理'],
        ]),
      );
      await reopen(klass, [mine, split]);
      await endClass(klass);
      await fire();
      expect(await notes(klass)).toHaveLength(4);
    });

    it('先收到 1/20、再提早收到 1/15：1/16 發一則寫 1/15，1/21 不再發', async () => {
      const { klass } = await january('收兩次');
      await bill(await enroll(klass, { status: 'pending_payment' }));
      await endClass(klass, '2026-01-20', '2026-01-10');
      await endClass(klass, END, '2026-01-12');
      await fire();
      expect((await notes(klass)).map((n) => [n.user_id, n.title])).toEqual([
        [home, '收兩次 1/15 結束，還有 1 位的錢要處理'],
      ]);
      await fire('2026-01-21');
      expect(await notes(klass)).toHaveLength(1);
    });

    it('名單選了分校：班或帳單在那校的才列；有別校帳單照樣標', async () => {
      const { klass } = await january('選分校');
      const mine = await enroll(klass);
      const split = await enroll(klass);
      await bill(mine);
      await bill(split, { campus: fx.other });
      await endClass(klass);
      const at = async (campus: string) => {
        const res = await app.request(
          `/api/class-settlements?classId=${klass}&campusId=${campus}`,
          {},
          env,
        );
        expect(res.status, await res.clone().text()).toBe(200);
        const { data } = (await res.json()) as {
          data: Array<{ enrollmentId: string; otherCampus: boolean; campusIds?: unknown }>;
        };
        expect(data.every((r) => r.campusIds === undefined)).toBe(true);
        return new Map(data.map((r) => [r.enrollmentId, r.otherCampus]));
      };
      expect(await at(fx.campus)).toEqual(
        new Map([
          [mine.id, false],
          [split.id, false],
        ]),
      );
      expect(await at(fx.other)).toEqual(new Map([[split.id, false]]));
      ctx.campusScope = [fx.campus];
      expect(await at(fx.campus)).toEqual(
        new Map([
          [mine.id, false],
          [split.id, true],
        ]),
      );
      // 他管不到的分校：全站共用的檢查先擋
      const denied = await app.request(`/api/class-settlements?campusId=${fx.other}`, {}, env);
      expect(denied.status).toBe(403);
      ctx.campusScope = null;
    });
  });
});
