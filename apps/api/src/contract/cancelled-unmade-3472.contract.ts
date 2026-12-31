import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { withTx } from '../lib/pg-tx';
import { PERMISSIONS } from '../lib/permissions';
import { reopenedClassEndSessions } from '../lib/cancelled-unmade';
import { keepOverpaidInTx, overpaidQueue } from '../lib/overpaid-queue';
import { revokeRefundInTx } from '../lib/refund-revoke';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * #3472 停課沒補課：名單、退錢（只減帳單）、不退（照收＋原因）、改選、權限（後端清單 5.11～5.13）。
 * 對真的 Postgres 跑。月費 3,000、11 月 8 堂；自己建 org、測完刪掉（借一個既有 ba_user，c2）。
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

const ctx = {
  orgId: '',
  userId: '',
  campusScope: null as string[] | null,
  permissions: [...PERMISSIONS] as string[],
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

const NOV = [
  '2026-11-02',
  '2026-11-04',
  '2026-11-06',
  '2026-11-09',
  '2026-11-11',
  '2026-11-13',
  '2026-11-16',
  '2026-11-18',
];

interface ListBody {
  data: Array<{
    sessionId: string;
    enrollmentId: string;
    studentName: string;
    invoiceId: string | null;
    source: string;
    periodLabel: string;
  }>;
  money: Array<{
    invoiceId: string;
    enrollmentId: string;
    left: number;
    total: number;
    netPaid: number;
    tuition: number;
  }> | null;
  owed: Array<{ invoiceId: string; studentId: string; amount: number }> | null;
}

run('停課沒補課（#3472）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', other: '', course: '', klass: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('c3472 停課沒補課')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
    fx.other = await one("insert into campuses (org_id, name) values ($1, '分校')", [ctx.orgId]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    fx.klass = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國二數學')",
      [ctx.orgId, fx.campus, fx.course],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    const client = await pool!.connect();
    try {
      await client.query('begin');
      await client.query("set local session_replication_role = 'replica'");
      for (const sql of [
        'delete from session_waivers where org_id = $1',
        'delete from refund_actions where org_id = $1',
        'delete from payment_records where org_id = $1',
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        'delete from invoices where org_id = $1',
        'delete from schedule_changes where org_id = $1',
        'update sessions set class_end_run_id = null where org_id = $1',
        'delete from class_end_runs where org_id = $1',
        'delete from sessions where org_id = $1',
        'delete from attendance_records where org_id = $1',
        'delete from events where org_id = $1',
        'delete from enrollments where org_id = $1',
        'delete from notifications where org_id = $1',
        'delete from enrollment_requests where org_id = $1',
        'delete from students where org_id = $1',
        'delete from billing_periods where org_id = $1',
        'delete from billing_calendars where org_id = $1',
      ]) {
        await client.query(sql, [ctx.orgId]);
      }
      await client.query('commit');
    } finally {
      client.release();
    }
  };
  beforeEach(async () => {
    ctx.permissions = [...PERMISSIONS];
    ctx.campusScope = null;
    await clear();
  });
  afterAll(async () => {
    if (ctx.orgId) {
      await clear();
      for (const t of ['audit_logs', 'classes', 'courses', 'subjects', 'campuses']) {
        await q(`delete from ${t} where org_id = $1`, [ctx.orgId]);
      }
      await q('delete from organizations where id = $1', [ctx.orgId]);
    }
    await pool!.end();
  });

  /** 11 月 8 堂；`cancel` 那幾堂停課 */
  async function makeSessions(cancel: number[]) {
    const ids: string[] = [];
    for (const [i, date] of NOV.entries()) {
      ids.push(
        await one(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
           values ($1, $2, $3, '10:00', '11:00', $4, 'unassigned')`,
          [ctx.orgId, fx.klass, date, cancel.includes(i) ? 'cancelled' : 'scheduled'],
        ),
      );
    }
    return ids;
  }
  /** 一位學生一筆報名；`invoice` 給了就開 11 月學費帳單（`paid` 已繳） */
  async function student(
    name: string,
    opts: {
      mode?: string;
      fee?: number | null;
      invoice?: boolean;
      paid?: number;
      issuedAt?: string;
      status?: string;
      klass?: string;
    } = {},
  ) {
    const { mode = 'monthly', fee = 3000, invoice = true, paid = 0 } = opts;
    const st = await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
      ctx.orgId,
      name,
    ]);
    const enrollment = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, $6, $4, $5, '2026-11-01')`,
      [ctx.orgId, opts.klass ?? fx.klass, st, mode, fee, opts.status ?? 'active'],
    );
    let inv: string | null = null;
    if (invoice) {
      inv = await one(
        `insert into invoices (org_id, student_id, issued_at, due_date, created_by, created_at, campus_id)
         values ($1, $2, '2026-11-01', '2026-11-10', $3, coalesce($4::timestamptz, now()), $5)`,
        [ctx.orgId, st, ctx.userId, opts.issuedAt ?? null, fx.campus],
      );
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id, period_month)
         values ($1, 'tuition', $3, $2, '2026-11-01')`,
        [inv, enrollment, fee ?? 0],
      );
      if (paid) {
        await q(
          `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
           values ($1, $2, 'payment', $3, '2026-11-01', 'cash', $4)`,
          [ctx.orgId, inv, paid, ctx.userId],
        );
      }
    }
    return { student: st, enrollment, invoice: inv };
  }

  const list = async () => {
    const res = await app.request('/api/cancelled-unmade', {}, env);
    return { status: res.status, body: (await res.json()) as ListBody };
  };
  const decide = async (body: unknown) => {
    const res = await app.request(
      '/api/cancelled-unmade/decisions',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as { left?: number; code?: string } };
  };
  const total = async (invoice: string) =>
    (
      await q<{ total: number; net: number }>(
        `select (select coalesce(sum(amount), 0)::int from invoice_items where invoice_id = $1) as total,
                (select coalesce(sum(case when kind = 'refund' then -amount else amount end), 0)::int
                   from payment_records where invoice_id = $1) as net`,
        [invoice],
      )
    )[0]!;

  it('名單：停課沒補的才列；有補課、買堂數、免收生、別的報名不列', async () => {
    const s = await makeSessions([2, 5]);
    const made = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, makeup_for_session_id)
       values ($1, $2, '2026-11-20', '10:00', '11:00', 'scheduled', 'unassigned', $3)`,
      [ctx.orgId, fx.klass, s[5]],
    );
    expect(made).toBeTruthy();
    const a = await student('小明');
    await student('小華', { mode: 'session_pack', fee: null, invoice: false });
    await student('小美', { fee: 0 });
    const c = await student('小強', { invoice: false });

    const { status, body } = await list();
    expect(status).toBe(200);
    // 第 3 堂停課沒補：小明（有帳單）、小強（帳單還沒開）；第 6 堂有補課不列
    expect(body.data.map((r) => [r.studentName, r.sessionId, r.invoiceId]).sort()).toEqual(
      [
        ['小強', s[2], null],
        ['小明', s[2], a.invoice],
      ].sort(),
    );
    expect(body.data[0]!.periodLabel).toBe('11 月');
    expect(body.money).toEqual([
      {
        invoiceId: a.invoice,
        enrollmentId: a.enrollment,
        tuition: 3000,
        left: 3000,
        total: 3000,
        netPaid: 0,
        recharges: [],
      },
    ]);
    expect(c.invoice).toBeNull();
  });

  it('開課日：整期都在開課日以前的堂不列；同一期裡、開課日以前停掉的照列（#3529 第 5 點）', async () => {
    // 第一堂 11/2 停課沒補 → 開課日變 11/4，仍是 11 月這期：照列（d3 的反例）
    const s = await makeSessions([0]);
    // 班延期：10/28 那堂停掉、班延到 11/4 才開課，整個 10 月都在開課日以前：不列
    const oct = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, '2026-10-28', '10:00', '11:00', 'cancelled', 'unassigned')`,
      [ctx.orgId, fx.klass],
    );
    const a = await student('小明');
    // 10 月就報名、班延期前就開好 10 月學費：有帳單也不列（整期都在開課日以前，延期另外處理）
    await q("update enrollments set effective_from = '2026-10-01' where id = $1", [a.enrollment]);
    const octInv = await one(
      `insert into invoices (org_id, student_id, issued_at, due_date, created_by, campus_id)
       values ($1, $2, '2026-10-01', '2026-10-10', $3, $4)`,
      [ctx.orgId, a.student, ctx.userId, fx.campus],
    );
    await q(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, period_month)
       values ($1, 'tuition', 3000, $2, '2026-10-01')`,
      [octInv, a.enrollment],
    );
    const { body } = await list();
    expect(body.data.map((r) => [r.studentName, r.sessionId, r.periodLabel])).toEqual([
      ['小明', s[0], '11 月'],
    ]);
    expect(body.data.some((r) => r.sessionId === oct)).toBe(false);
    expect(body.data[0]!.invoiceId).toBe(a.invoice);
  });

  it('權限：只有課務的看得到名單、沒有任何金額；不能存；兩個都沒有 403', async () => {
    const s = await makeSessions([2]);
    const a = await student('小明');
    ctx.permissions = ['manage_courses'];
    const { status, body } = await list();
    expect(status).toBe(200);
    expect(body.data).toHaveLength(1);
    // 5.12：不是值為 null，是根本沒有這兩個 key
    expect(body).not.toHaveProperty('money');
    expect(body).not.toHaveProperty('owed');
    const saved = await decide({
      choice: 'keep',
      reason: '家長同意',
      rows: [{ enrollmentId: a.enrollment, sessionIds: [s[2]] }],
    });
    expect(saved.status).toBe(403);
    // 改選（拿掉不退）也是財務的事：只有課程管理的人不能撤（擁有者 12-27，#3472 定案 3）
    const undo = await app.request(
      '/api/cancelled-unmade/keeps',
      {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enrollmentId: a.enrollment, sessionIds: [s[2]], note: '選錯了' }),
      },
      env,
    );
    expect(undo.status).toBe(403);
    ctx.permissions = [];
    expect((await list()).status).toBe(403);
    ctx.permissions = ['manage_finance'];
    expect((await list()).status).toBe(200);
  });

  // scope-contract: GET /api/cancelled-unmade
  // scope-contract: POST /api/cancelled-unmade/decisions
  // scope-contract: DELETE /api/cancelled-unmade/keeps
  it('分校範圍：別校的班看不到、存不進、改不了；空範圍 0 列', async () => {
    const s = await makeSessions([2, 5]);
    const a = await student('小明', { paid: 3000 });
    const keep = (sessionIds: string[]) =>
      decide({
        choice: 'keep',
        reason: '家長同意',
        rows: [{ enrollmentId: a.enrollment, sessionIds }],
      });
    const unkeep = (sessionIds: string[]) =>
      app.request(
        '/api/cancelled-unmade/keeps',
        {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enrollmentId: a.enrollment, sessionIds, note: '選錯了' }),
        },
        env,
      );
    // 本校先存一堂不退、退一堂（還沒退的錢會列在 owed）
    expect((await keep([s[2]!])).status).toBe(201);
    expect(
      (
        await decide({
          choice: 'refund',
          reason: '停課',
          rows: [
            {
              enrollmentId: a.enrollment,
              invoiceId: a.invoice,
              sessionIds: [s[5]],
              amount: 375,
              expected: { total: 3000, netPaid: 3000 },
            },
          ],
        })
      ).status,
    ).toBe(201);
    await q('delete from session_waivers where session_id = $1 and keep_reason is not null', [
      s[2],
    ]);

    ctx.campusScope = [fx.other];
    const other = await list();
    expect(other.body.data).toHaveLength(0);
    expect(other.body.owed).toEqual([]);
    expect((await keep([s[2]!])).body.code).toBe('STALE');
    expect((await keep([s[2]!])).status).toBe(409);

    ctx.campusScope = [];
    const empty = await list();
    expect(empty.body.data).toHaveLength(0);
    expect(empty.body.owed).toEqual([]);

    ctx.campusScope = [fx.campus];
    expect((await list()).body.data).toHaveLength(1);
    expect((await list()).body.owed).toHaveLength(1);
    expect((await keep([s[2]!])).status).toBe(201);
    ctx.campusScope = [fx.other];
    expect((await unkeep([s[2]!])).status).toBe(404);
    ctx.campusScope = [fx.campus];
    expect((await unkeep([s[2]!])).status).toBe(200);
  });

  it('退錢：只減帳單（不記退款）、平均記到勾的堂；之後不在名單；多繳的列在還沒退', async () => {
    const s = await makeSessions([2, 5, 6]);
    const a = await student('小明', { paid: 3000 });
    const payments = async () =>
      (
        await q<{ id: string; kind: string; amount: number }>(
          'select id, kind, amount::int as amount from payment_records where invoice_id = $1 order by id',
          [a.invoice],
        )
      ).map((p) => `${p.id}|${p.kind}|${p.amount}`);
    const before = await payments();
    const r = await decide({
      choice: 'refund',
      reason: '颱風停課，家長要退錢',
      rows: [
        {
          enrollmentId: a.enrollment,
          invoiceId: a.invoice,
          sessionIds: [s[2], s[5], s[6]],
          amount: 1000,
          expected: { total: 3000, netPaid: 3000 },
        },
      ],
    });
    expect(r).toEqual({ status: 201, body: { left: 0, arrivalsToMark: [] } });
    expect(await total(a.invoice!)).toEqual({ total: 2000, net: 3000 });
    const ws = await q<{ amount: number; source: string; decided_by: string | null }>(
      'select amount, source::text, decided_by from session_waivers where enrollment_id = $1 order by amount desc',
      [a.enrollment],
    );
    expect(ws.map((w) => w.amount)).toEqual([334, 333, 333]);
    expect(ws.every((w) => w.source === 'class_cancel' && w.decided_by === ctx.userId)).toBe(true);
    const [act] = await q<{
      reason: string;
      amount: number;
      payment_id: string | null;
      note: string;
    }>(
      'select reason::text, amount, payment_id, note from refund_actions where enrollment_id = $1',
      [a.enrollment],
    );
    expect(act).toEqual({
      reason: 'sessions',
      amount: 0,
      payment_id: null,
      note: '颱風停課，家長要退錢',
    });
    const after = await list();
    expect(after.body.data).toHaveLength(0);
    expect(after.body.owed).toEqual([
      { invoiceId: a.invoice, studentId: a.student, studentName: '小明', amount: 1000 },
    ]);

    // 改選：用帳單的撤回（#3434），回到還沒決定
    const actionId = (
      await q<{ id: string }>('select id from refund_actions where enrollment_id = $1', [
        a.enrollment,
      ])
    )[0]!.id;
    const rv = await withTx(pool!, (db) =>
      revokeRefundInTx(db, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: a.invoice!,
        actionId,
        moneyReturned: false,
        note: '選錯',
        today: '2026-11-30',
      }),
    );
    expect(rv).toMatchObject({ status: 'done' });
    expect((await list()).body.data).toHaveLength(3);
    // 停課退錢只減帳單：撤回（錢沒給）後帳單加回原樣，收款紀錄沒有多也沒有少（討論席 12-30）
    expect(await total(a.invoice!)).toEqual({ total: 3000, net: 3000 });
    expect(await payments()).toEqual(before);
    expect((await list()).body.owed ?? []).toEqual([]);
  });

  it('待退清單選了不退，再撤回停課退錢、重選退錢：新的多繳要回到待退清單（討論席 12-30 第 4 點）', async () => {
    const s = await makeSessions([2]);
    const a = await student('小明', { paid: 3000 });
    const refund = () =>
      decide({
        choice: 'refund',
        reason: '颱風停課，家長要退錢',
        rows: [
          {
            enrollmentId: a.enrollment,
            invoiceId: a.invoice,
            sessionIds: [s[2]],
            amount: 1000,
            expected: { total: 3000, netPaid: 3000 },
          },
        ],
      });
    const queued = async () =>
      (await overpaidQueue(pool!, { orgId: ctx.orgId, campusIds: null }))
        .filter((r) => r.invoiceId === a.invoice)
        .map((r) => r.overpaid);
    expect((await refund()).status).toBe(201);
    expect(await queued()).toEqual([1000]);
    const kept = await withTx(pool!, (db) =>
      keepOverpaidInTx(db, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: a.invoice!,
        note: '家長說留著抵下期',
        expected: { total: 2000, netPaid: 3000 },
      }),
    );
    expect(kept).toMatchObject({ status: 'done' });
    expect(await queued()).toEqual([]);
    const actionId = (
      await q<{ id: string }>(
        "select id from refund_actions where enrollment_id = $1 and reason = 'sessions'",
        [a.enrollment],
      )
    )[0]!.id;
    const rv = await withTx(pool!, (db) =>
      revokeRefundInTx(db, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: a.invoice!,
        actionId,
        moneyReturned: false,
        note: '選錯',
        today: '2026-11-30',
      }),
    );
    expect(rv).toMatchObject({ status: 'done' });
    expect(await queued()).toEqual([]);
    expect((await refund()).status).toBe(201);
    // 舊的「不退」是上一次多繳的決定，不能把這次的 1000 藏起來
    expect(await queued()).toEqual([1000]);
  });

  describe('不退之後帳單又變，舊的不退不算；停課頁頂端跟待退清單同一個判準（#3617）', () => {
    // 每一步各自一筆交易：同一筆交易裡時間一樣，測不出「之後」（反方席 #3617）
    const queued = async (invoice: string) =>
      (await overpaidQueue(pool!, { orgId: ctx.orgId, campusIds: null }))
        .filter((r) => r.invoiceId === invoice)
        .map((r) => r.overpaid);
    const owed = async () =>
      (await list()).body.owed!.map((o) => ({ invoiceId: o.invoiceId, amount: o.amount }));
    const refundOne = (
      a: { enrollment: string; invoice: string | null },
      session: string,
      expected: { total: number; netPaid: number },
      amount = 1000,
    ) =>
      decide({
        choice: 'refund',
        reason: '颱風停課，家長要退錢',
        rows: [
          {
            enrollmentId: a.enrollment,
            invoiceId: a.invoice,
            sessionIds: [session],
            amount,
            expected,
          },
        ],
      });
    const keep = (invoice: string, expected: { total: number; netPaid: number }) =>
      withTx(pool!, (db) =>
        keepOverpaidInTx(db, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          invoiceId: invoice,
          note: '家長說留著抵下期',
          expected,
        }),
      );
    // 停課退的堂不能在退費視窗補收（要到停課名單改）：帳單加回走手動加明細，跟補收一樣留一筆新明細
    const addItem = async (invoice: string) =>
      (
        await app.request(
          `/api/invoices/${invoice}/items`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'adjustment', amount: 1000, note: '那堂其實有補' }),
          },
          env,
        )
      ).status;

    it('不退之後帳單沒變：待退清單與停課頁頂端都不算他，再查一次也一樣', async () => {
      const s = await makeSessions([2]);
      const a = await student('小明', { paid: 3000 });
      expect((await refundOne(a, s[2]!, { total: 3000, netPaid: 3000 })).status).toBe(201);
      expect(await queued(a.invoice!)).toEqual([1000]);
      expect(await owed()).toEqual([{ invoiceId: a.invoice, amount: 1000 }]);
      expect(await keep(a.invoice!, { total: 2000, netPaid: 3000 })).toMatchObject({
        status: 'done',
      });
      expect(await queued(a.invoice!)).toEqual([]);
      expect(await owed()).toEqual([]);
      expect(await queued(a.invoice!)).toEqual([]);
    });

    it('不退之後帳單加回、再停課退另一堂：同金額也要回到待退清單與停課頁頂端', async () => {
      const s = await makeSessions([2, 3]);
      const a = await student('小明', { paid: 3000 });
      expect((await refundOne(a, s[2]!, { total: 3000, netPaid: 3000 })).status).toBe(201);
      expect(await keep(a.invoice!, { total: 2000, netPaid: 3000 })).toMatchObject({
        status: 'done',
      });
      expect(await addItem(a.invoice!)).toBe(201);
      expect(await queued(a.invoice!)).toEqual([]);
      expect((await refundOne(a, s[3]!, { total: 3000, netPaid: 3000 })).status).toBe(201);
      expect(await queued(a.invoice!)).toEqual([1000]);
      expect(await owed()).toEqual([{ invoiceId: a.invoice, amount: 1000 }]);
    });

    it('不退之後帳單加回一筆明細、再取消同金額的餐（直接改明細金額、不留紀錄）：要再出現', async () => {
      const s = await makeSessions([2]);
      const a = await student('小明', { paid: 4000 });
      const meal = await one(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id) values ($1, 'meal', 1000, $2)`,
        [a.invoice, a.enrollment],
      );
      expect((await refundOne(a, s[2]!, { total: 4000, netPaid: 4000 })).status).toBe(201);
      expect(await keep(a.invoice!, { total: 3000, netPaid: 4000 })).toMatchObject({
        status: 'done',
      });
      expect(await addItem(a.invoice!)).toBe(201);
      expect(await queued(a.invoice!)).toEqual([]);
      // 退班取消已開帳的餐就是這樣改（withdraw-settlement.ts 的 cancelMeals）
      await q('update invoice_items set amount = amount - 1000 where id = $1', [meal]);
      expect(await queued(a.invoice!)).toEqual([1000]);
    });

    it('不退 500 之後撤回另一筆停課退錢 300、再取消同金額 300 的餐：撤回不留新列也要回到清單與頂端（#3622 突變 S2、S3）', async () => {
      const s = await makeSessions([2, 5]);
      const a = await student('小明', { paid: 3300 });
      const meal = await one(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id) values ($1, 'meal', 300, $2)`,
        [a.invoice, a.enrollment],
      );
      expect((await refundOne(a, s[2]!, { total: 3300, netPaid: 3300 }, 200)).status).toBe(201);
      expect((await refundOne(a, s[5]!, { total: 3100, netPaid: 3300 }, 300)).status).toBe(201);
      expect(await keep(a.invoice!, { total: 2800, netPaid: 3300 })).toMatchObject({
        status: 'done',
      });
      expect(await queued(a.invoice!)).toEqual([]);
      const [latest] = await q<{ id: string }>(
        // 後退的那筆（300）：只能撤回最近那筆；停課退錢的金額記在每堂的不收紀錄上
        `select id from refund_actions where enrollment_id = $1 and reason = 'sessions' order by created_at desc limit 1`,
        [a.enrollment],
      );
      expect(
        await withTx(pool!, (db) =>
          revokeRefundInTx(db, {
            orgId: ctx.orgId,
            userId: ctx.userId,
            invoiceId: a.invoice!,
            actionId: latest!.id,
            moneyReturned: false,
            note: '選錯',
            today: '2026-11-30',
          }),
        ),
      ).toMatchObject({ status: 'done' });
      // 撤回把減的 300 加回：多繳剩 200，跟記下的不同本來就會列
      expect(await queued(a.invoice!)).toEqual([200]);
      // 退班取消已開帳的餐（cancelMeals）直接改金額、不留紀錄：多繳又回到記下的 500，只剩撤回時間看得出帳單變過
      await q('update invoice_items set amount = amount - 300 where id = $1', [meal]);
      expect(await total(a.invoice!)).toEqual({ total: 2800, net: 3300 });
      expect(await queued(a.invoice!)).toEqual([500]);
      expect(await owed()).toEqual([{ invoiceId: a.invoice, amount: 500 }]);
    });

    it('不退之後同一張別人退班選全部照收（0 元的退班決定、錢沒動）：不會再跑出來白問一次', async () => {
      const s = await makeSessions([2]);
      const a = await student('小明', { paid: 3000 });
      expect((await refundOne(a, s[2]!, { total: 3000, netPaid: 3000 })).status).toBe(201);
      expect(await keep(a.invoice!, { total: 2000, netPaid: 3000 })).toMatchObject({
        status: 'done',
      });
      const other = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
         values ($1, $2, $3, 'withdrawal', 'monthly', 0, '2026-11-01')`,
        [ctx.orgId, fx.klass, a.student],
      );
      // 退班全部照收時 recordDecision 寫的那一筆
      await q(
        `insert into refund_actions (org_id, invoice_id, enrollment_id, reason, amount, note, created_by, after_withdrawal)
         values ($1, $2, $3, 'withdrawal_settle', 0, '家長說照收', $4, true)`,
        [ctx.orgId, a.invoice, other, ctx.userId],
      );
      expect(await queued(a.invoice!)).toEqual([]);
      expect(await owed()).toEqual([]);
    });
  });

  it('退錢擋：金額比堂數少、超過剩下學費、應收已繳變了、別人剛存過、帳單還沒開', async () => {
    const s = await makeSessions([2, 5]);
    const a = await student('小明');
    const c = await student('小強', { invoice: false });
    const row = (over: Record<string, unknown> = {}) => ({
      choice: 'refund',
      reason: '停課',
      rows: [
        {
          enrollmentId: a.enrollment,
          invoiceId: a.invoice,
          sessionIds: [s[2], s[5]],
          amount: 600,
          expected: { total: 3000, netPaid: 0 },
          ...over,
        },
      ],
    });
    expect((await decide(row({ amount: 1 }))).body.code).toBe('AMOUNT_TOO_SMALL');
    expect((await decide(row({ amount: 3001 }))).body.code).toBe('AMOUNT_EXCEEDS');
    const changed = await decide(row({ expected: { total: 3000, netPaid: 500 } }));
    expect(changed).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'MONEY_CHANGED' }),
    });
    const none = await decide({
      ...row(),
      rows: [{ ...row().rows[0], enrollmentId: c.enrollment }],
    });
    expect(none.body.code).toBe('NO_INVOICE');
    expect((await decide(row())).status).toBe(201);
    // 同一張單再存：已不是還沒決定
    const again = await decide(row({ expected: { total: 2400, netPaid: 0 } }));
    expect(again).toEqual({ status: 409, body: expect.objectContaining({ code: 'STALE' }) });
    // 整批全不存：前面擋掉的都沒有留下任何列
    expect(await total(a.invoice!)).toEqual({ total: 2400, net: 0 });
  });

  it('不退：金額 0＋原因，帳單不動；原因必填；改選拿掉回到還沒決定', async () => {
    const s = await makeSessions([2]);
    const a = await student('小明');
    const c = await student('小強', { invoice: false });
    const blank = await decide({
      choice: 'keep',
      reason: '  ',
      rows: [{ enrollmentId: a.enrollment, sessionIds: [s[2]] }],
    });
    expect(blank.status).toBe(400);
    const r = await decide({
      choice: 'keep',
      reason: '家長同意看錄影',
      rows: [
        { enrollmentId: a.enrollment, sessionIds: [s[2]] },
        { enrollmentId: c.enrollment, sessionIds: [s[2]] },
      ],
    });
    expect(r).toEqual({ status: 201, body: { left: 0, arrivalsToMark: [] } });
    const ws = await q<{ amount: number; keep_reason: string; invoice_id: string | null }>(
      'select amount, keep_reason, invoice_id from session_waivers where org_id = $1 order by invoice_id nulls last',
      [ctx.orgId],
    );
    expect(ws).toEqual([
      { amount: 0, keep_reason: '家長同意看錄影', invoice_id: a.invoice },
      { amount: 0, keep_reason: '家長同意看錄影', invoice_id: null },
    ]);
    expect(await total(a.invoice!)).toEqual({ total: 3000, net: 0 });

    const unkeep = (note?: string) =>
      app.request(
        '/api/cancelled-unmade/keeps',
        {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enrollmentId: a.enrollment, sessionIds: [s[2]], note }),
        },
        env,
      );
    // 撤回要寫原因（#3624）：沒寫、只有空白、超過 500 字都 400，一列都不刪
    expect((await unkeep()).status).toBe(400);
    expect((await unkeep('   ')).status).toBe(400);
    expect((await unkeep('原'.repeat(501))).status).toBe(400);
    expect(
      await q('select 1 from session_waivers where org_id = $1 and enrollment_id = $2', [
        ctx.orgId,
        a.enrollment,
      ]),
    ).toHaveLength(1);

    // 稽核寫不進去（jsonb 不收 \u0000）就整筆不刪：刪列與稽核同一筆交易
    expect((await unkeep('選錯\u0000了')).status).toBe(500);
    expect(
      await q('select keep_reason from session_waivers where org_id = $1 and enrollment_id = $2', [
        ctx.orgId,
        a.enrollment,
      ]),
    ).toEqual([{ keep_reason: '家長同意看錄影' }]);

    const undo = await unkeep('家長改要退錢');
    expect(undo.status).toBe(200);
    // 稽核：這次的原因、原本的不退原因、原本誰哪天選的（列刪了只剩這裡記得）
    const audits = await q<{
      resource_id: string;
      user_id: string;
      details: Record<string, unknown>;
    }>(
      `select resource_id, user_id, details from audit_logs
        where org_id = $1 and resource_id = $2 and action = 'cancelled_unmade_keep_undo'`,
      [ctx.orgId, a.enrollment],
    );
    expect(audits).toEqual([
      {
        resource_id: a.enrollment,
        user_id: ctx.userId,
        details: {
          sessionIds: [s[2]],
          note: '家長改要退錢',
          keepReason: '家長同意看錄影',
          decidedBy: ctx.userId,
          decidedAt: expect.any(String),
        },
      },
    ]);
    expect((await list()).body.data.map((x) => x.studentName)).toEqual(['小明']);

    // 不退 → 改選 → 退錢：新寫一列（不是原地改 0 元列），原因留在退費動作、這列 keep_reason 是 null
    const refund = await decide({
      choice: 'refund',
      reason: '家長改要退錢',
      rows: [
        {
          enrollmentId: a.enrollment,
          invoiceId: a.invoice,
          sessionIds: [s[2]],
          amount: 375,
          expected: { total: 3000, netPaid: 0 },
        },
      ],
    });
    expect(refund.status).toBe(201);
    expect(
      await q<{ amount: number; keep_reason: string | null }>(
        'select amount, keep_reason from session_waivers where enrollment_id = $1',
        [a.enrollment],
      ),
    ).toEqual([{ amount: 375, keep_reason: null }]);
  });

  it('DB：不退的原因只能在金額 0 的列、不能空白', async () => {
    const s = await makeSessions([2]);
    const a = await student('小明');
    await expect(
      q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, keep_reason)
         values ($1, $2, $3, 'class_cancel', 0, ' ')`,
        [ctx.orgId, a.enrollment, s[2]],
      ),
    ).rejects.toThrow(/session_waivers_keep_reason_check/);
  });

  it('排序：照停掉那堂的日期由舊到新，同一天照班名（5.9）', async () => {
    const s = await makeSessions([5, 2]);
    const other = await one(
      "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '國一英文')",
      [ctx.orgId, fx.campus, fx.course],
    );
    const o = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '18:00', '19:00', 'cancelled', 'unassigned')`,
      [ctx.orgId, other, NOV[5]],
    );
    await student('小明');
    await student('小華', { klass: other });
    const { body } = await list();
    expect(body.data.map((r) => r.sessionId)).toEqual([s[2], o, s[5]]);
  });

  it('少收到付清：跟收款一樣把待繳費的報名轉正式（D6）', async () => {
    const s = await makeSessions([2]);
    const a = await student('小明', { paid: 2500, status: 'pending_payment' });
    const r = await decide({
      choice: 'refund',
      reason: '停課',
      rows: [
        {
          enrollmentId: a.enrollment,
          invoiceId: a.invoice,
          sessionIds: [s[2]],
          amount: 500,
          expected: { total: 3000, netPaid: 2500 },
        },
      ],
    });
    expect(r.status).toBe(201);
    const [e] = await q<{ status: string }>('select status::text from enrollments where id = $1', [
      a.enrollment,
    ]);
    expect(e!.status).toBe('active');
  });

  it('改選不退的路不能刪到退錢的列（S4）', async () => {
    const s = await makeSessions([2]);
    const a = await student('小明');
    await decide({
      choice: 'refund',
      reason: '停課',
      rows: [
        {
          enrollmentId: a.enrollment,
          invoiceId: a.invoice,
          sessionIds: [s[2]],
          amount: 375,
          expected: { total: 3000, netPaid: 0 },
        },
      ],
    });
    const res = await app.request(
      '/api/cancelled-unmade/keeps',
      {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enrollmentId: a.enrollment, sessionIds: [s[2]], note: '選錯了' }),
      },
      env,
    );
    expect(res.status).toBe(404);
    expect(
      await q('select amount from session_waivers where enrollment_id = $1', [a.enrollment]),
    ).toEqual([{ amount: 375 }]);
  });

  describe('改過計費方式、免收、0 元單（#3697）：看涵蓋那堂的學費單，不看現在的方式', () => {
    const change = (id: string, mode: string, from: string, fee: number | null = 3000) =>
      q(
        'update enrollments set billing_mode = $2, billing_from = $3, agreed_amount = $4 where id = $1',
        [id, mode, from, fee],
      );
    /** 11 月到隔年 4 月一期的期繳單 */
    const termInvoice = async (kid: { student: string; enrollment: string }, issuedAt: string) => {
      const calendar = await one(
        'insert into billing_calendars (org_id, name) values ($1, gen_random_uuid()::text)',
        [ctx.orgId],
      );
      const period = await one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, '上學期', '2026-11-01', '2027-04-30')`,
        [ctx.orgId, calendar],
      );
      const inv = await one(
        `insert into invoices (org_id, student_id, issued_at, created_by, created_at, campus_id)
         values ($1, $2, '2026-11-01', $3, $4, $5)`,
        [ctx.orgId, kid.student, ctx.userId, issuedAt, fx.campus],
      );
      await q(
        `insert into invoice_items (invoice_id, type, amount, enrollment_id, billing_period_id)
         values ($1, 'tuition', 18000, $2, $3)`,
        [inv, kid.enrollment, period],
      );
      return { inv, period };
    };
    const rows = async () =>
      (await list()).body.data.map((r) => [r.sessionId, r.invoiceId, r.periodLabel]);

    it('月繳付過、之後改買堂數：11 月那堂照列', async () => {
      const s = await makeSessions([2]);
      const a = await student('小明');
      await change(a.enrollment, 'session_pack', '2026-12-01', null);
      expect(await rows()).toEqual([[s[2], a.invoice, '11 月']]);
    });

    it('買堂數、12/1 起改月繳：11 月那堂沒有帳單可退，不列', async () => {
      await makeSessions([2]);
      const a = await student('小明', { mode: 'session_pack', fee: null, invoice: false });
      await change(a.enrollment, 'monthly', '2026-12-01');
      expect(await rows()).toEqual([]);
    });

    it('買堂數、11/10 起改期繳：起算日以前停的不列，以後的列', async () => {
      const s = await makeSessions([2, 4]);
      const a = await student('小明', { mode: 'session_pack', fee: null, invoice: false });
      await change(a.enrollment, 'period', '2026-11-10');
      const { inv } = await termInvoice(a, '2026-11-10T00:00:00+08:00');
      expect(await rows()).toEqual([[s[4], inv, '上學期']]);
    });

    it('月繳、12/1 起改期繳：11 月那堂只列一次，掛 11 月那張', async () => {
      const s = await makeSessions([2]);
      const a = await student('小明', { issuedAt: '2026-11-01T00:00:00+08:00' });
      await change(a.enrollment, 'period', '2026-12-01');
      await termInvoice(a, '2026-11-25T00:00:00+08:00');
      expect(await rows()).toEqual([[s[2], a.invoice, '11 月']]);
    });

    it('兩張都涵蓋那堂：取先開的，只列一次', async () => {
      const s = await makeSessions([2]);
      const a = await student('小明', { issuedAt: '2026-11-05T00:00:00+08:00' });
      const { inv } = await termInvoice(a, '2026-11-01T00:00:00+08:00');
      expect(await rows()).toEqual([[s[2], inv, '上學期']]);
    });

    it('現在免收：那個月付過錢的列；只有 0 元單的不列', async () => {
      const s = await makeSessions([2]);
      const a = await student('小明');
      await change(a.enrollment, 'monthly', '2026-11-01', 0);
      await student('小華', { fee: 0 });
      expect(await rows()).toEqual([[s[2], a.invoice, '11 月']]);
    });

    it('那個月按過「不收學費」（0 元單）、現在照收：不列', async () => {
      await makeSessions([2]);
      const a = await student('小明', { fee: 0 });
      await change(a.enrollment, 'monthly', '2026-11-01');
      expect(await rows()).toEqual([]);
    });
  });

  describe('收班取消（5.13）', () => {
    const endRun = async (session: string, reopened: boolean, at = '2026-11-20T00:00:00+08:00') => {
      const run = await one(
        `insert into class_end_runs (org_id, class_id, batch_id, end_date, created_at, reopened_at)
         values ($1, $2, gen_random_uuid(), '2026-11-05', $3::timestamptz, $4::timestamptz)`,
        [ctx.orgId, fx.klass, at, reopened ? '2026-11-25T00:00:00+08:00' : null],
      );
      await q('update sessions set class_end_run_id = $2 where id = $1', [session, run]);
    };

    it('重開了、帳在收班前開好：列（source class_end）', async () => {
      const s = await makeSessions([6]);
      await student('小明', { issuedAt: '2026-11-01T00:00:00+08:00' });
      await endRun(s[6]!, true);
      const { body } = await list();
      expect(body.data.map((r) => [r.sessionId, r.source])).toEqual([[s[6], 'class_end']]);
    });
    it('還沒重開：不列（在班結束名單）', async () => {
      const s = await makeSessions([6]);
      await student('小明', { issuedAt: '2026-11-01T00:00:00+08:00' });
      await endRun(s[6]!, false);
      expect((await list()).body.data).toHaveLength(0);
    });
    it('帳在收班後才開：不列（本來就沒收這堂）', async () => {
      const s = await makeSessions([6]);
      await student('小明', { issuedAt: '2026-11-21T00:00:00+08:00' });
      await endRun(s[6]!, true);
      // 補建的課跟那次收班同一刻寫：開帳時停著沒有是照這個認的（#3743）
      await q(
        `update sessions s set created_at = r.created_at
           from class_end_runs r where s.id = $1 and r.id = s.class_end_run_id`,
        [s[6]],
      );
      expect((await list()).body.data).toHaveLength(0);
    });
    it('收班後作廢重開的帳單：照第一張開帳的時間，仍要列（#3404）', async () => {
      const s = await makeSessions([6]);
      const a = await student('小明', { issuedAt: '2026-11-21T00:00:00+08:00' });
      await q(
        "update invoice_items set priced_at = '2026-11-01T00:00:00+08:00' where invoice_id = $1",
        [a.invoice],
      );
      await endRun(s[6]!, true);
      expect((await list()).body.data.map((r) => r.sessionId)).toEqual([s[6]]);
    });
    it('還沒開帳：不列', async () => {
      const s = await makeSessions([6]);
      await student('小明', { invoice: false });
      await endRun(s[6]!, true);
      expect((await list()).body.data).toHaveLength(0);
    });
    it('已退班的：不列（只在班結束名單）', async () => {
      const s = await makeSessions([6]);
      const a = await student('小明', { issuedAt: '2026-11-01T00:00:00+08:00' });
      await q(
        "update enrollments set status = 'withdrawal', effective_to = '2026-11-30' where id = $1",
        [a.enrollment],
      );
      await endRun(s[6]!, true);
      expect((await list()).body.data).toHaveLength(0);
    });
    const waive = (enrollment: string, session: string, invoice: string | null, decided: boolean) =>
      q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id, decided_at)
         values ($1, $2, $3, 'class_end', 0, $4, case when $5 then now() end)`,
        [ctx.orgId, enrollment, session, invoice, decided],
      );
    it('收班時選過照收（有 decided_at）不列；沒有 decided_at 的列照樣列；別堂決定過這堂仍列', async () => {
      const s = await makeSessions([5, 6]);
      const a = await student('小明', { issuedAt: '2026-11-01T00:00:00+08:00' });
      await endRun(s[5]!, true);
      await endRun(s[6]!, true);
      await waive(a.enrollment, s[5]!, a.invoice, true);
      expect((await list()).body.data.map((r) => r.sessionId)).toEqual([s[6]]);
      await waive(a.enrollment, s[6]!, a.invoice, false);
      expect((await list()).body.data.map((r) => r.sessionId)).toEqual([s[6]]);
    });
    it('收班時系統寫的 0 元列佔著那堂：存退錢、不退都蓋掉它（不是永遠 409）', async () => {
      const s = await makeSessions([5, 6]);
      const a = await student('小明', { issuedAt: '2026-11-01T00:00:00+08:00', paid: 3000 });
      await endRun(s[5]!, true);
      await endRun(s[6]!, true);
      await waive(a.enrollment, s[5]!, a.invoice, false);
      await waive(a.enrollment, s[6]!, a.invoice, false);
      expect((await list()).body.data.map((r) => r.sessionId)).toEqual([s[5], s[6]]);
      const keep = await decide({
        choice: 'keep',
        reason: '家長同意看錄影',
        rows: [{ enrollmentId: a.enrollment, sessionIds: [s[5]] }],
      });
      expect(keep.status).toBe(201);
      const refund = await decide({
        choice: 'refund',
        reason: '收班後重開沒排回',
        rows: [
          {
            enrollmentId: a.enrollment,
            invoiceId: a.invoice,
            sessionIds: [s[6]],
            amount: 375,
            expected: { total: 3000, netPaid: 3000 },
          },
        ],
      });
      expect(refund).toEqual({ status: 201, body: { left: 0, arrivalsToMark: [] } });
      expect(
        await q(
          `select session_id, source::text, amount, keep_reason, decided_at is not null as decided
             from session_waivers where enrollment_id = $1 order by amount`,
          [a.enrollment],
        ),
      ).toEqual([
        {
          session_id: s[5],
          source: 'class_cancel',
          amount: 0,
          keep_reason: '家長同意看錄影',
          decided: true,
        },
        { session_id: s[6], source: 'class_cancel', amount: 375, keep_reason: null, decided: true },
      ]);
      expect((await list()).body.data).toHaveLength(0);
    });
    it('名單與存檔同一個判斷：別來源、大於 0、決定過的列各自就不列，存檔也進不去', async () => {
      const s = await makeSessions([4, 5, 6]);
      const a = await student('小明', { issuedAt: '2026-11-01T00:00:00+08:00' });
      for (const x of [4, 5, 6]) await endRun(s[x]!, true);
      const raw = (session: string, source: string, amount: number, decided: boolean) =>
        q(
          `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, decided_at)
           values ($1, $2, $3, $4::waiver_source, $5, case when $6 then now() end)`,
          [ctx.orgId, a.enrollment, session, source, amount, decided],
        );
      await raw(s[4]!, 'refund', 0, false); // 只有「來源」不成立
      await raw(s[5]!, 'class_end', 100, false); // 只有「0 元」不成立
      await raw(s[6]!, 'class_end', 0, true); // 只有「沒 decided_at」不成立
      expect((await list()).body.data).toHaveLength(0);
      const before = await q(
        'select session_id, source::text, amount from session_waivers where org_id = $1 order by session_id',
        [ctx.orgId],
      );
      const keep = await decide({
        choice: 'keep',
        reason: '家長同意',
        rows: [{ enrollmentId: a.enrollment, sessionIds: [s[4]] }],
      });
      expect(keep).toEqual({ status: 409, body: expect.objectContaining({ code: 'STALE' }) });
      const refund = await decide({
        choice: 'refund',
        reason: '停課',
        rows: [
          {
            enrollmentId: a.enrollment,
            invoiceId: a.invoice,
            sessionIds: [s[5]],
            amount: 375,
            expected: { total: 3000, netPaid: 0 },
          },
        ],
      });
      expect(refund).toEqual({ status: 409, body: expect.objectContaining({ code: 'STALE' }) });
      expect(
        await q(
          'select session_id, source::text, amount from session_waivers where org_id = $1 order by session_id',
          [ctx.orgId],
        ),
      ).toEqual(before);
      expect(await total(a.invoice!)).toEqual({ total: 3000, net: 0 });
    });
    it('補收過的（金額已歸 0）：列出來，存退錢、不退都蓋掉並清掉補收時間', async () => {
      const s = await makeSessions([5, 6]);
      const a = await student('小明', { issuedAt: '2026-11-01T00:00:00+08:00', paid: 3000 });
      await endRun(s[5]!, true);
      await endRun(s[6]!, true);
      for (const x of [5, 6]) {
        await q(
          `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id,
                                        recharged_at, recharged_by)
           values ($1, $2, $3, 'class_end', 0, $4, now(), $5)`,
          [ctx.orgId, a.enrollment, s[x], a.invoice, ctx.userId],
        );
      }
      expect((await list()).body.data.map((r) => r.sessionId)).toEqual([s[5], s[6]]);
      expect(
        (
          await decide({
            choice: 'keep',
            reason: '家長同意看錄影',
            rows: [{ enrollmentId: a.enrollment, sessionIds: [s[5]] }],
          })
        ).status,
      ).toBe(201);
      expect(
        (
          await decide({
            choice: 'refund',
            reason: '停課',
            rows: [
              {
                enrollmentId: a.enrollment,
                invoiceId: a.invoice,
                sessionIds: [s[6]],
                amount: 375,
                expected: { total: 3000, netPaid: 3000 },
              },
            ],
          })
        ).status,
      ).toBe(201);
      expect(
        await q(
          `select source::text, amount, recharged_at is null as cleared, decided_at is not null as decided
             from session_waivers where enrollment_id = $1 order by amount`,
          [a.enrollment],
        ),
      ).toEqual([
        { source: 'class_cancel', amount: 0, cleared: true, decided: true },
        { source: 'class_cancel', amount: 375, cleared: true, decided: true },
      ]);
      expect((await list()).body.data).toHaveLength(0);
    });
    it('reopenedClassEndSessions：一堂一人一列，收班前開帳不先濾（給 #3469）', async () => {
      const s = await makeSessions([5, 6]);
      const a = await student('小明', { issuedAt: '2026-11-01T00:00:00+08:00' });
      const b = await student('小華', { issuedAt: '2026-11-21T00:00:00+08:00' });
      await endRun(s[5]!, true);
      await endRun(s[6]!, false);
      await waive(a.enrollment, s[5]!, a.invoice, true);
      const rows = await reopenedClassEndSessions(pool!, { orgId: ctx.orgId });
      const pick = (e: string) => rows.find((r) => r.enrollmentId === e);
      expect(rows).toHaveLength(2);
      expect(pick(a.enrollment)).toMatchObject({
        sessionId: s[5],
        invoiceId: a.invoice,
        decided: true,
        waivedAmount: 0,
        source: 'class_end',
        invoiceIssuedBeforeClassEnd: true,
      });
      expect(pick(b.enrollment)).toMatchObject({
        sessionId: s[5],
        decided: false,
        waivedAmount: 0,
        source: null,
        invoiceIssuedBeforeClassEnd: false,
      });
    });
  });

  // scope-contract: GET /api/cancelled-unmade/decided
  // scope-contract: GET /api/cancelled-unmade/member
  describe('#3572 已經選過的、點某位的灰框', () => {
    interface Person {
      actionDates: string[];
      enrollmentId: string;
      studentName: string;
      choice: string;
      reason: string;
      decidedBy: string | null;
      decidedOn: string;
      invoiceId: string | null;
      actionId: string | null;
      amount?: number | null;
      locked: string | null;
    }
    const decided = async () => {
      const res = await app.request('/api/cancelled-unmade/decided', {}, env);
      return {
        status: res.status,
        body: (await res.json()) as { data: Array<{ sessionId: string; people: Person[] }> },
      };
    };
    const setup = async () => {
      const s = await makeSessions([2, 5]);
      const a = await student('小明', { paid: 3000 });
      const b = await student('小華');
      expect(
        (
          await decide({
            choice: 'refund',
            reason: '颱風停課，家長要退錢',
            rows: [
              {
                enrollmentId: a.enrollment,
                invoiceId: a.invoice,
                sessionIds: [s[2]],
                amount: 1000,
                expected: { total: 3000, netPaid: 3000 },
              },
            ],
          })
        ).status,
      ).toBe(201);
      expect(
        (
          await decide({
            choice: 'keep',
            reason: '家長同意看錄影',
            rows: [{ enrollmentId: b.enrollment, sessionIds: [s[5]] }],
          })
        ).status,
      ).toBe(201);
      return { s, a, b };
    };

    it('一堂一列：退錢帶撤回要的帳單與退費那筆、不退帶原因；誰、哪天選的', async () => {
      const { s, a, b } = await setup();
      // 別的入口寫的停課列（沒有 decided_at）：不算在這頁選過
      const c = await student('小強');
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id, created_by)
         values ($1, $2, $3, 'class_cancel', 0, $4, $5)`,
        [ctx.orgId, c.enrollment, s[2], c.invoice, ctx.userId],
      );
      const { status, body } = await decided();
      expect(status).toBe(200);
      expect(body.data.map((d) => d.sessionId)).toEqual([s[2], s[5]]);
      const actionId = (
        await q<{ id: string }>('select id from refund_actions where enrollment_id = $1', [
          a.enrollment,
        ])
      )[0]!.id;
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(
        new Date(),
      );
      expect(body.data[0]!.people).toEqual([
        expect.objectContaining({
          enrollmentId: a.enrollment,
          studentName: '小明',
          choice: 'refund',
          reason: '颱風停課，家長要退錢',
          decidedOn: today,
          invoiceId: a.invoice,
          actionId,
          amount: 1000,
          actionDates: [NOV[2]],
          locked: null,
        }),
      ]);
      expect(body.data[0]!.people[0]!.decidedBy).toEqual(expect.any(String));
      expect(body.data[1]!.people).toEqual([
        expect.objectContaining({
          enrollmentId: b.enrollment,
          choice: 'keep',
          reason: '家長同意看錄影',
          invoiceId: null,
          actionId: null,
          amount: null,
          actionDates: [],
          locked: null,
        }),
      ]);
    });

    it('一筆涵蓋兩堂：兩列都是這筆的總額，帶涵蓋哪幾堂（不是每堂各少收）', async () => {
      const s = await makeSessions([2, 5]);
      const a = await student('小明', { paid: 3000 });
      expect(
        (
          await decide({
            choice: 'refund',
            reason: '颱風停課，家長要退錢',
            rows: [
              {
                enrollmentId: a.enrollment,
                invoiceId: a.invoice,
                sessionIds: [s[2], s[5]],
                amount: 1001,
                expected: { total: 3000, netPaid: 3000 },
              },
            ],
          })
        ).status,
      ).toBe(201);
      const people = (await decided()).body.data.flatMap((d) => d.people);
      expect(people).toHaveLength(2);
      expect(new Set(people.map((p) => p.actionId)).size).toBe(1);
      for (const p of people) {
        expect(p).toMatchObject({ amount: 1001, actionDates: [NOV[2], NOV[5]] });
      }
    });

    it('之後收過錢：退錢那筆標出不能改（R22）', async () => {
      const { a } = await setup();
      await q(
        `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
         values ($1, $2, 'payment', 100, '2026-12-01', 'cash', $3)`,
        [ctx.orgId, a.invoice, ctx.userId],
      );
      const people = (await decided()).body.data.flatMap((d) => d.people);
      expect(people.find((p) => p.choice === 'refund')!.locked).toBe(
        '之後已經收過錢，不能撤回；要收回請用補收',
      );
      expect(people.find((p) => p.choice === 'keep')!.locked).toBeNull();
    });

    it('權限與分校：只有課務的看得到、沒有金額；別校看不到；兩個都沒有 403', async () => {
      await setup();
      ctx.permissions = ['manage_courses'];
      const courses = await decided();
      expect(courses.status).toBe(200);
      expect(courses.body.data.flatMap((d) => d.people).every((p) => !('amount' in p))).toBe(true);
      ctx.permissions = [...PERMISSIONS];
      ctx.campusScope = [fx.other];
      expect((await decided()).body.data).toEqual([]);
      ctx.campusScope = [];
      expect((await decided()).body.data).toEqual([]);
      ctx.campusScope = null;
      ctx.permissions = [];
      expect((await decided()).status).toBe(403);
    });

    it('改選後回到還沒決定、不在已經選過', async () => {
      const { s, b } = await setup();
      const undo = await app.request(
        '/api/cancelled-unmade/keeps',
        {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enrollmentId: b.enrollment, sessionIds: [s[5]], note: '選錯了' }),
        },
        env,
      );
      expect(undo.status).toBe(200);
      expect((await decided()).body.data.map((d) => d.sessionId)).toEqual([s[2]]);
      expect((await list()).body.data.map((r) => [r.studentName, r.sessionId])).toContainEqual([
        '小華',
        s[5],
      ]);
    });

    const member = async (enrollmentId: string, invoiceId: string) => {
      const res = await app.request(
        `/api/cancelled-unmade/member?enrollmentId=${enrollmentId}&invoiceId=${invoiceId}`,
        {},
        env,
      );
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    it('點某位：這期幾堂、上過、請假、缺席、停課沒補哪幾天、還沒上', async () => {
      const s = await makeSessions([2]);
      const a = await student('小明', { paid: 3000 });
      const att: Array<[number, string]> = [
        [0, 'present'],
        [1, 'on_leave'],
        [3, 'absent'],
      ];
      for (const [i, status] of att) {
        const ev = await one(
          `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
           values ($1, 'session', '國二數學', $2, '10:00', '11:00', $3)`,
          [ctx.orgId, NOV[i], fx.campus],
        );
        await q('update sessions set event_id = $1 where id = $2', [ev, s[i]]);
        await q(
          `insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, $4)`,
          [ctx.orgId, ev, a.student, status],
        );
      }
      const { status, body } = await member(a.enrollment, a.invoice!);
      expect(status).toBe(200);
      expect(body).toEqual({
        summary: {
          sessions: 8,
          attended: 1,
          onLeave: 1,
          absent: 1,
          cancelled: ['2026-11-06'],
          future: 0,
        },
        unavailable: null,
      });
      // 別人的帳單：列不出這期的堂，寫原因不報錯
      const b = await student('小華');
      expect((await member(a.enrollment, b.invoice!)).body).toEqual({
        summary: null,
        unavailable: 'no-tuition',
      });
      ctx.campusScope = [fx.other];
      expect((await member(a.enrollment, a.invoice!)).status).toBe(404);
      ctx.campusScope = [];
      expect((await member(a.enrollment, a.invoice!)).status).toBe(404);
      ctx.campusScope = null;
      ctx.permissions = [];
      expect((await member(a.enrollment, a.invoice!)).status).toBe(403);
    });
  });
});
