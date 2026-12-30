import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { undecidedSessions } from '../lib/cancelled-unmade';
import { createChildDb } from '../lib/child-db';
import { endFinishedClasses } from '../lib/class-auto-end';
import { applyClassEnd } from '../lib/class-end';
import { classSettleList } from '../lib/class-settle';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **班結束後要處理的名單（R49，#3404 的 1a：只讀）**，對真的本機 PostgREST＋Postgres 跑。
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
      for (const t of [
        'session_waivers',
        'refund_actions',
        'payment_records',
        'invoices',
        'meal_records',
        'attendance_records',
        'session_packs',
        'schedule_changes',
        'sessions',
        'events',
        'enrollment_withdrawal_plans',
        'enrollment_pauses',
        'enrollment_end_snapshots',
        'class_end_runs',
        'enrollments',
        'notifications',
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
      const teacher = await q<{ id: string }>('select id from staff limit 1');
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
      expect(await split()).toEqual({ back: all('停'), gone: all('結') });
    });

    it('上到結束日、之後才延長，他繳清了沒回來：結束日前停課沒補的那堂，延長前後都恰好一邊列', async () => {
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
      expect(await who()).toEqual(['結 2026-01-07']);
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
        `/api/classes/${klass}/sessions/batch-uncancel`,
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
});
