import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { saveDecisionsInTx, undecidedSessions } from '../lib/cancelled-unmade';
import { createChildDb } from '../lib/child-db';
import { applyClassEnd } from '../lib/class-end';
import { classSettleForm } from '../lib/class-settle';
import { decideClassSettle } from '../lib/class-settle-decide';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { rechargeSessionsInTx } from '../lib/refund-revoke';
import { commitRefundInTx } from '../lib/refunds';
import { splitSchedule } from '../lib/schedule-split';
import { writeSessionBatch } from '../lib/session-batch-write';
import { clearClassEndKeepsInTx } from '../lib/session-waivers';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **收班取消的課恢復上課時，收班留下的 0 元紀錄要拿掉（#3469 第 1 張）**，對真的本機 PostgREST＋Postgres 跑。
 * 班每週一、三，1/15 提早收掉，1/19、21、26、28 沒上到；月費 3,000 已繳清。這裡都看 1/19 那堂。
 * 整班重開（#3469 第 2 張）還沒做，`reopen` 照它的做法直接寫。
 * 後半（第 1b 張）：班沒收，1/19 一般停課選「不退」之後又恢復上課。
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

run('恢復上課時清掉收班留下的 0 元紀錄（#3469）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', course: '' };
  const JAN = ['05', '07', '12', '14', '19', '21', '26', '28'].map((d) => `2026-01-${d}`);
  const TODAY = '2026-01-20';

  interface Fixture {
    readonly klass: string;
    readonly kid: string;
    readonly inv: string;
    /** 1/19 那堂 */
    readonly lost: string;
  }

  /** 一班、一位繳清的學生，1/15 收掉。`slot`＝只排到 1/14、有固定課表（每週一）：1/19、1/26 由收班補建 */
  const ended = async (name: string, slot = false) => {
    const f = await january(name, slot);
    await withTx(pool!, (db) =>
      applyClassEnd(db, {
        orgId: ctx.orgId,
        classId: f.klass,
        endDate: '2026-01-15',
        today: '2026-01-15',
        now: '21:00',
        deactivate: false,
        userId: ctx.userId,
        reason: '班級提前結束',
        batchId: crypto.randomUUID(),
        actorName: null,
      }),
    );
    return { ...f, lost: await lostOf(f.klass) };
  };
  const lostOf = async (klass: string) =>
    (
      await q<{ id: string }>(
        "select id from sessions where class_id = $1 and session_date = '2026-01-19'",
        [klass],
      )
    )[0]!.id;
  /** 班沒收、1/19 一般停課 */
  const stopped = async (name: string, slot = false) => {
    const f = await january(name, slot, true);
    const g = { ...f, lost: await lostOf(f.klass) };
    await cancel(g);
    return g;
  };
  /** 一班、一位繳清的學生。`slot`＝有固定課表（每週一），預設只排到 1/14；`full`＝排到月底 */
  const january = async (name: string, slot: boolean, full = false) => {
    const klass = await one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       values ($1, $2, $3, $4, '2025-09-01', '2026-06-30')`,
      [ctx.orgId, fx.campus, fx.course, name],
    );
    const slotId = slot
      ? await one(
          `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
           values ($1, 1, '18:00', '20:00', '2025-09-01')`,
          [klass],
        )
      : null;
    const mondays = ['2026-01-05', '2026-01-12', ...(full ? ['2026-01-19', '2026-01-26'] : [])];
    for (const day of slot ? mondays : JAN) {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '18:00', '20:00', $3)`,
        [ctx.orgId, day, fx.campus],
      );
      await one(
        `insert into sessions (org_id, class_id, schedule_id, session_date, start_time, end_time, status,
                               assignment_status, event_id)
         values ($1, $2, $3, $4, '18:00', '20:00', 'scheduled', 'unassigned', $5)`,
        [ctx.orgId, klass, slotId, day, event],
      );
    }
    return { klass, slot: slotId, ...(await enroll(klass)) };
  };
  /** 一位學生報名這班、一月學費 3,000 已繳清 */
  const enroll = async (klass: string) => {
    const student = await one(
      "insert into students (org_id, name, grade) values ($1, '學生', 'J2')",
      [ctx.orgId],
    );
    const kid = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, 'active', 'monthly', 3000, '2025-12-29')`,
      [ctx.orgId, klass, student],
    );
    const inv = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, created_at)
       values ($1, $2, $3, '2026-01-01', '2026-01-01T00:00:00+08:00')`,
      [ctx.orgId, fx.campus, student],
    );
    await q(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month)
       values ($1, $2, 'tuition', 3000, '2026-01-01')`,
      [inv, kid],
    );
    await q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'payment', 3000, '2026-01-02', 'cash', $3)`,
      [ctx.orgId, inv, ctx.userId],
    );
    return { kid, inv };
  };
  /** 財務在班結束名單決定：`waive` 少收多少，null＝照收 */
  const decide = async (f: Fixture, waive: number | null) => {
    const target = { orgId: ctx.orgId, enrollmentId: f.kid, campusIds: null, today: TODAY };
    const form = (await classSettleForm(pool!, target))!;
    const done = await decideClassSettle(pool!, {
      ...target,
      userId: ctx.userId,
      settledAt: form.settledAt,
      keepNote: '說好的',
      unbilled: [],
      invoices: form.invoices.map((i) => ({
        id: i.id,
        waive,
        total: i.total,
        netPaid: i.netPaid,
      })),
    });
    expect(done).toMatchObject({ ok: true });
  };
  const reopen = async (f: Fixture) => {
    await q("update classes set end_date = '2026-06-30' where id = $1", [f.klass]);
    await q('update class_end_runs set reopened_at = now() where class_id = $1', [f.klass]);
    await q('delete from enrollment_end_snapshots where enrollment_id = $1', [f.kid]);
    await q("update enrollments set status = 'active', effective_to = null where id = $1", [f.kid]);
  };
  const recharge = (f: Fixture) =>
    withTx(pool!, (db) =>
      rechargeSessionsInTx(db, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: f.inv,
        enrollmentId: f.kid,
        sessionIds: [f.lost],
        note: '補收',
      }),
    );
  type Route = '課表' | '班級頁';
  const uncancel = async (f: Fixture, route: Route = '課表') => {
    const res = await app.request(
      route === '課表'
        ? '/api/sessions/batch-uncancel'
        : `/api/classes/${f.klass}/sessions/batch-uncancel`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionIds: [f.lost], dryRun: false }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(await statusOf(f)).toBe('scheduled');
  };
  const statusOf = async (f: Fixture) =>
    (await q<{ status: string }>('select status from sessions where id = $1', [f.lost]))[0]!.status;
  /** 1/19 那堂的不收紀錄；沒有就是 undefined */
  const rowOf = async (f: Fixture) =>
    (
      await q<{ source: string; amount: number; decided: boolean; recharged: boolean }>(
        `select source::text as source, amount, decided_at is not null or decided_by is not null as decided,
                recharged_at is not null as recharged
           from session_waivers where enrollment_id = $1 and session_id = $2`,
        [f.kid, f.lost],
      )
    )[0];
  const money = async (f: Fixture) =>
    (
      await q<{ total: number; netPaid: number }>(
        `select (select sum(amount)::int from invoice_items where invoice_id = $1) as total,
                (select sum(case kind when 'refund' then -amount else amount end)::int
                   from payment_records where invoice_id = $1) as "netPaid"`,
        [f.inv],
      )
    )[0]!;
  /** 1/19 那堂從帳單退 200 */
  const refund = async (f: Fixture) =>
    withTx(pool!, async (db) =>
      commitRefundInTx(db, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        invoiceId: f.inv,
        request: { reason: 'sessions', enrollmentId: f.kid, sessionIds: [f.lost], amount: 200 },
        method: 'cash',
        paidAt: TODAY,
        note: '老師臨時有事',
        today: TODAY,
        now: new Date(`${TODAY}T12:00:00+08:00`),
        expected: await money(f),
      }),
    );
  /** 少收後多繳的先退掉：還有多繳時不能再退別的 */
  const returnOverpaid = async (f: Fixture) => {
    const { total, netPaid } = await money(f);
    await q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'refund', $3, '2026-01-18', 'cash', $4)`,
      [ctx.orgId, f.inv, netPaid - total, ctx.userId],
    );
  };
  /** 一般停課 1/19 那堂（最近一筆停課不是收班那批） */
  const cancel = async (f: Fixture) => {
    await q("update sessions set status = 'cancelled' where id = $1", [f.lost]);
    await q(
      `insert into schedule_changes (org_id, session_id, operation_source, change_type, reason)
       values ($1, $2, 'single', 'cancellation', '颱風')`,
      [ctx.orgId, f.lost],
    );
  };
  const asked = async (f: Fixture) =>
    (await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [f.klass] })).filter(
      (s) => s.sessionId === f.lost,
    );
  const audits = (f: Fixture, action = 'class_end_keep_undo') =>
    q<{ user_id: string; details: Record<string, unknown> }>(
      `select user_id, details from audit_logs
        where org_id = $1 and action = $3 and resource_id = $2`,
      [ctx.orgId, f.kid, action],
    );
  /** 停課清單的決定：`amount`＝退多少（只減帳單），沒給＝不退 */
  const settle = (f: Fixture, amount?: number) =>
    withTx(pool!, async (db) => {
      const row = { enrollmentId: f.kid, sessionIds: [f.lost] };
      const base = {
        orgId: ctx.orgId,
        userId: ctx.userId,
        userName: null,
        reason: '說好照收',
        today: TODAY,
      };
      return amount === undefined
        ? saveDecisionsInTx(db, { ...base, choice: 'keep', rows: [row] })
        : saveDecisionsInTx(db, {
            ...base,
            choice: 'refund',
            rows: [{ ...row, invoiceId: f.inv, amount, expected: await money(f) }],
          });
    });
  /** 恢復上課改了課、還沒存完的時候做 `act`：要等它做完才往下 */
  const whileUncancelling = async <T>(f: Fixture, act: () => Promise<T>) => {
    const client = await pool!.connect();
    try {
      await client.query('begin');
      await client.query("update sessions set status = 'scheduled' where id = $1", [f.lost]);
      let settled = false;
      const pending = act().then(
        (value) => ({ value, error: null }),
        (error: unknown) => ({ value: null, error }),
      );
      void pending.then(() => (settled = true));
      await new Promise((r) => setTimeout(r, 500));
      expect(settled).toBe(false);
      await client.query('commit');
      return await pending;
    } finally {
      await client.query('rollback');
      client.release();
    }
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3469 契約：恢復上課')", []);
    fx.campus = await one("insert into campuses (org_id, name) values ($1, '本校')", [ctx.orgId]);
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

  it.each<Route>(['課表', '班級頁'])(
    '照收 → %s恢復上課：紀錄刪掉、留操作紀錄，那堂能退；別堂的不動',
    async (route) => {
      const f = await ended(`照收 ${route}`);
      await decide(f, null);
      expect(await rowOf(f)).toMatchObject({ amount: 0, decided: true, recharged: false });
      await reopen(f);
      await uncancel(f, route);
      expect(await rowOf(f)).toBeUndefined();
      expect(await audits(f)).toMatchObject([
        {
          user_id: ctx.userId,
          details: {
            sessionIds: [f.lost],
            keepReason: '說好的',
            decidedBy: ctx.userId,
            recharged: false,
          },
        },
      ]);
      const [left] = await q(
        'select count(*)::int as n from session_waivers where enrollment_id = $1',
        [f.kid],
      );
      expect(left).toEqual({ n: 3 });
      expect(await refund(f)).toMatchObject({ status: 'done' });
      expect(await money(f)).toEqual({ total: 2800, netPaid: 2800 });
      expect(await rowOf(f)).toMatchObject({ source: 'refund', amount: 200 });
    },
  );

  it('少收 1,000 → 補收那堂 250 → 恢復上課：紀錄留著、決定清空，再退 200 帳單合計對', async () => {
    const f = await ended('少收後補收');
    await decide(f, 1000);
    await recharge(f);
    // 還停著：補收＝決定照收，不清
    expect(await rowOf(f)).toMatchObject({ amount: 0, decided: true, recharged: true });
    expect(await money(f)).toMatchObject({ total: 2250 });
    await reopen(f);
    await uncancel(f);
    expect(await rowOf(f)).toMatchObject({ amount: 0, decided: false, recharged: true });
    expect(await audits(f)).toMatchObject([{ details: { recharged: true } }]);
    await returnOverpaid(f);
    expect(await refund(f)).toMatchObject({ status: 'done' });
    expect(await money(f)).toEqual({ total: 2050, netPaid: 2050 });
  });

  it('少收中（250 還沒補收）→ 恢復上課：紀錄與帳單都不動', async () => {
    const f = await ended('少收中');
    await decide(f, 1000);
    await reopen(f);
    await uncancel(f);
    expect(await rowOf(f)).toMatchObject({ amount: 250, decided: true, recharged: false });
    expect(await money(f)).toMatchObject({ total: 2000 });
    expect(await audits(f)).toEqual([]);
  });

  it('補收過 → 恢復上課 → 又一般停課：停課清單列得到，決定存得進去', async () => {
    const f = await ended('又停課');
    await decide(f, 1000);
    await recharge(f);
    await reopen(f);
    await uncancel(f);
    expect(await asked(f)).toEqual([]);
    await cancel(f);
    expect(await asked(f)).toMatchObject([{ enrollmentId: f.kid, source: 'cancel' }]);
    await withTx(pool!, (db) =>
      saveDecisionsInTx(db, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        userName: null,
        reason: '不退',
        today: TODAY,
        choice: 'keep',
        rows: [{ enrollmentId: f.kid, sessionIds: [f.lost] }],
      }),
    );
    expect(await rowOf(f)).toMatchObject({ source: 'class_cancel', amount: 0, decided: true });
    expect(await asked(f)).toEqual([]);
  });

  it('收班時補建的課，照收 → 恢復上課 → 改固定時段：那堂換得掉', async () => {
    const f = await ended('改時段', true);
    await decide(f, null);
    await reopen(f);
    await uncancel(f, '班級頁');
    const done = await splitSchedule(pool!, {
      orgId: ctx.orgId,
      classId: f.klass,
      scheduleId: f.slot!,
      scope: null,
      fromDate: '2026-01-16',
      weekday: 2,
      startTime: '18:00',
      endTime: '20:00',
      teacherId: null,
      classroomId: null,
      createdBy: ctx.userId,
      dryRun: true,
    });
    // 1/26 沒恢復，還是停課，留著
    expect(done).toMatchObject({
      status: 'done',
      removedCount: 1,
      kept: [{ sessionDate: '2026-01-26' }],
    });
  });

  it('寫到一半失敗：那堂還停著，紀錄也沒被刪', async () => {
    const f = await ended('寫入失敗');
    await decide(f, null);
    await expect(
      writeSessionBatch(pool!, ctx.orgId, {
        updates: [{ ids: [f.lost], set: { status: 'scheduled' } }],
        uncancelledBy: { userId: ctx.userId, userName: null },
        changes: [{ org_id: crypto.randomUUID(), session_id: f.lost }],
      }),
    ).rejects.toThrow('org_id');
    expect(await statusOf(f)).toBe('cancelled');
    expect(await rowOf(f)).toMatchObject({ amount: 0, decided: true });
    expect(await audits(f)).toEqual([]);
  });

  it('少收 → 恢復上課 → 才補收：那堂能退；沒退、又停課的停課清單列得到', async () => {
    for (const next of ['退', '停課']) {
      const f = await ended(`先恢復才補收 ${next}`);
      await decide(f, 1000);
      await reopen(f);
      await uncancel(f);
      expect(await recharge(f)).toMatchObject({ status: 'done', amount: 250 });
      expect(await rowOf(f)).toMatchObject({ amount: 0, decided: false, recharged: true });
      if (next === '退') {
        await returnOverpaid(f);
        expect(await refund(f)).toMatchObject({ status: 'done' });
        expect(await money(f)).toEqual({ total: 2050, netPaid: 2050 });
      } else {
        await cancel(f);
        expect(await asked(f)).toMatchObject([{ enrollmentId: f.kid }]);
      }
    }
  });

  it('恢復上課還沒存完就按補收：補收等它做完，決定一樣清掉', async () => {
    const f = await ended('同時');
    await decide(f, 1000);
    await reopen(f);
    const client = await pool!.connect();
    try {
      await client.query('begin');
      await client.query("update sessions set status = 'scheduled' where id = $1", [f.lost]);
      await clearClassEndKeepsInTx(client, {
        orgId: ctx.orgId,
        sessionIds: [f.lost],
        userId: ctx.userId,
        userName: null,
      });
      let settled = false;
      const pending = recharge(f).finally(() => (settled = true));
      await new Promise((r) => setTimeout(r, 500));
      expect(settled).toBe(false);
      await client.query('commit');
      expect(await pending).toMatchObject({ status: 'done' });
    } finally {
      await client.query('rollback');
      client.release();
    }
    expect(await rowOf(f)).toMatchObject({ amount: 0, decided: false, recharged: true });
  });

  it.each<Route>(['課表', '班級頁'])(
    '一般停課選不退 → %s恢復上課：全班那堂的不退都刪掉、留操作紀錄，那堂能退；別堂的不動',
    async (route) => {
      const f = await stopped(`不退 ${route}`);
      const other = { ...f, ...(await enroll(f.klass)) };
      const [next] = await q<{ id: string }>(
        "select id from sessions where class_id = $1 and session_date = '2026-01-21'",
        [f.klass],
      );
      const later = { ...f, lost: next!.id };
      await cancel(later);
      for (const x of [f, other, later]) await settle(x);
      expect(await rowOf(f)).toMatchObject({ source: 'class_cancel', amount: 0, decided: true });
      await uncancel(f, route);
      expect(await rowOf(f)).toBeUndefined();
      expect(await rowOf(other)).toBeUndefined();
      expect(await rowOf(later)).toMatchObject({ source: 'class_cancel', decided: true });
      expect(await audits(f, 'cancelled_unmade_keep_undo')).toMatchObject([
        {
          user_id: ctx.userId,
          details: { sessionIds: [f.lost], keepReason: '說好照收', note: '那堂恢復上課' },
        },
      ]);
      expect(await refund(f)).toMatchObject({ status: 'done' });
      expect(await money(f)).toEqual({ total: 2800, netPaid: 2800 });
    },
  );

  it.each([undefined, 200])(
    '不退 → 恢復上課 → 又停課：停課清單再問一次，選得進去（退 %s）',
    async (amount) => {
      const f = await stopped(`不退又停課 ${amount}`);
      await settle(f);
      expect(await asked(f)).toEqual([]);
      await uncancel(f);
      await cancel(f);
      expect(await asked(f)).toMatchObject([{ enrollmentId: f.kid }]);
      await settle(f, amount);
      expect(await rowOf(f)).toMatchObject({ source: 'class_cancel', amount: amount ?? 0 });
      expect(await money(f)).toMatchObject({ total: 3000 - (amount ?? 0) });
    },
  );

  it('不退 → 恢復上課 → 改固定時段：停過課所以還是留著，但原因沒有「有人不收」', async () => {
    const f = await stopped('不退改時段', true);
    await settle(f);
    await uncancel(f);
    const done = await splitSchedule(pool!, {
      orgId: ctx.orgId,
      classId: f.klass,
      scheduleId: f.slot!,
      scope: null,
      fromDate: '2026-01-16',
      weekday: 2,
      startTime: '18:00',
      endTime: '20:00',
      teacherId: null,
      classroomId: null,
      createdBy: ctx.userId,
      dryRun: true,
    });
    expect(done).toMatchObject({
      status: 'done',
      kept: [{ sessionDate: '2026-01-19', reasons: ['schedule_change'] }],
    });
  });

  it('停課退過 200 → 恢復上課：紀錄與帳單都不動', async () => {
    const f = await stopped('停課退過');
    await settle(f, 200);
    await uncancel(f);
    expect(await rowOf(f)).toMatchObject({ source: 'class_cancel', amount: 200, decided: true });
    expect(await money(f)).toMatchObject({ total: 2800 });
    expect(await audits(f, 'cancelled_unmade_keep_undo')).toEqual([]);
  });

  it('恢復上課還沒存完就選不退：等它做完，說資料變了、什麼都沒寫', async () => {
    const f = await stopped('同時選不退');
    const { error } = await whileUncancelling(f, () => settle(f));
    expect(error).toMatchObject({ detail: { code: 'STALE' } });
    expect(await rowOf(f)).toBeUndefined();
  });

  it('單堂恢復上課還沒存完就在班結束名單選照收：等它做完，那堂不留紀錄、其他三堂照記', async () => {
    const f = await ended('同時照收');
    const { error } = await whileUncancelling(f, () => decide(f, null));
    expect(error).toBeNull();
    expect(await rowOf(f)).toBeUndefined();
    expect(
      await q('select count(*)::int as n from session_waivers where enrollment_id = $1', [f.kid]),
    ).toEqual([{ n: 3 }]);
  });
});
