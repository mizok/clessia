// scope-contract: GET /api/me/billing
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { previewClassEnd } from '../lib/class-end';
import { readInvoiceShareInput } from '../lib/invoice-paid-share';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * **家長繳費頁上方摘要分行**（R40，#3378），對真的本機 PostgREST＋Postgres 跑：堂數那一行的買幾堂／剩幾堂
 * 走 `childDb.sessionPackBalances` 的 SQL，替身驗不到。
 *
 * fixture：一個班（堂數制、請假不扣）＋一個班（月繳）。這個孩子在堂數班買兩包 8＋4 堂，上了三堂（到、缺、請假）
 * 另有一堂停課但已點名（不能扣，#485）→ 剩 12 − 2 = 10。同班另一位學生也有出勤，不能算進來。
 * 帳單：堂數包 6000＋教材費 1000＋本月月繳 4000，繳清 11000 → 堂數行已繳 6000、月繳行 4000。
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

const ctx = { orgId: '', userId: '', child: '', ended: '' };
const pg = () => ({
  query: pool!.query.bind(pool),
  connect: pool!.connect.bind(pool),
  end: async () => {},
});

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
      set('roles', ['parent']);
      set('permissions', []);
      set('activeRole', 'parent');
      const scope = [ctx.child, ctx.ended].filter(Boolean);
      set('studentScope', scope);
      set('childDb', createChildDb(supabase as never, scope, ctx.orgId, pg() as never));
      set('campusScope', null);
      set('auth', { pool: pg() });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

run('家長繳費頁上方摘要分行（R40，#3378）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { pack: '', monthly: '', otherPack: '', other: '', campus: '', subject: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3378 契約：繳費頁摘要')", []);
    const campus = await one("insert into campuses (org_id, name) values ($1, '分校')", [
      ctx.orgId,
    ]);
    fx.campus = campus;
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.subject = subject;
    const klass = async (name: string) => {
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, campus, name, subject],
      );
      return one(
        `insert into classes (org_id, campus_id, course_id, name, leave_deducts_session)
         values ($1, $2, $3, $4, false)`,
        [ctx.orgId, campus, course, name],
      );
    };
    const packClass = await klass('國二數學班');
    const monthlyClass = await klass('國二英文班');
    const student = (name: string) =>
      one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [ctx.orgId, name]);
    ctx.child = await student('孩子');
    const other = await student('同班同學');
    fx.other = other;
    const enroll = (classId: string, studentId: string, mode: string, from: string) =>
      one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
         values ($1, $2, $3, 'active', $4, $5)`,
        [ctx.orgId, classId, studentId, mode, from],
      );
    fx.pack = await enroll(packClass, ctx.child, 'session_pack', '2026-01-01');
    fx.monthly = await enroll(monthlyClass, ctx.child, 'monthly', '2026-01-02');
    fx.otherPack = await enroll(packClass, other, 'session_pack', '2026-01-01');
    for (const [enrollment, count, released] of [
      [fx.pack, 8, 0],
      [fx.pack, 4, 3],
      [fx.otherPack, 30, 0],
    ] as const) {
      await q(
        'insert into session_packs (org_id, enrollment_id, purchased_count, released_count) values ($1, $2, $3, $4)',
        [ctx.orgId, enrollment, count, released],
      );
    }
    // 四堂：三堂照常、一堂停課；每堂一個 event
    const sessions: string[] = [];
    for (const [i, status] of ['completed', 'completed', 'completed', 'cancelled'].entries()) {
      const date = `2026-03-0${i + 1}`;
      const event = await one(
        `insert into events (org_id, event_type, title, event_date) values ($1, 'session', '課', $2)`,
        [ctx.orgId, date],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '18:00', '19:00', $4, 'unassigned', $5)`,
        [ctx.orgId, packClass, date, status, event],
      );
      sessions.push(event);
    }
    const mark = (event: string, studentId: string, status: string) =>
      q(
        `insert into attendance_records (org_id, event_id, student_id, status)
         values ($1, $2, $3, $4::attendance_status)`,
        [ctx.orgId, event, studentId, status],
      );
    await mark(sessions[0]!, ctx.child, 'present');
    await mark(sessions[1]!, ctx.child, 'absent');
    await mark(sessions[2]!, ctx.child, 'on_leave');
    await mark(sessions[3]!, ctx.child, 'present'); // 停課前就點好的名：不扣
    for (const event of sessions) await mark(event, other, 'present');

    const invoice = await one(
      `insert into invoices (org_id, campus_id, student_id) values ($1, ${STUDENT_CAMPUS_SQL}, $2)`,
      [ctx.orgId, ctx.child],
    );
    await q(
      `insert into invoice_items (invoice_id, type, enrollment_id, amount, period_month) values
         ($1, 'session_pack', $2, 6000, null),
         ($1, 'misc', $2, 1000, null),
         ($1, 'tuition', $3, 4000,
          date_trunc('month', (now() at time zone 'Asia/Taipei'))::date)`,
      [invoice, fx.pack, fx.monthly],
    );
    await q(
      `insert into payment_records (org_id, invoice_id, kind, amount, method)
       values ($1, $2, 'payment', 11000, 'cash')`,
      [ctx.orgId, invoice],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    for (const sql of [
      'delete from session_waivers where org_id = $1',
      'delete from refund_actions where org_id = $1',
      'delete from schedule_changes where org_id = $1',
      'delete from meal_records where org_id = $1',
      'delete from payment_records where org_id = $1',
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      'delete from invoices where org_id = $1',
      'delete from attendance_records where org_id = $1',
      'delete from sessions where org_id = $1',
      'delete from events where org_id = $1',
      'delete from session_packs where org_id = $1',
      'delete from enrollments where org_id = $1',
      'delete from students where org_id = $1',
      'delete from classes where org_id = $1',
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 120_000);

  it('堂數行：買 8＋4、收回 3（#3300）、到缺各扣一、請假不扣、停課不扣、同學的不算 → 剩 7；已繳只算堂數包；月繳行本月 4000', async () => {
    const res = await app.request(`/api/me/billing?childId=${ctx.child}`, {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { meta: { lines: Array<Record<string, unknown>> } };
    expect(body.meta.lines).toEqual([
      expect.objectContaining({
        enrollmentId: fx.pack,
        className: '國二數學班',
        mode: 'session_pack',
        purchased: 12,
        remaining: 7,
        paid: 6000,
      }),
      expect.objectContaining({ enrollmentId: fx.monthly, mode: 'monthly', paid: 4000 }),
    ]);
  });

  it('停權的班照列、標停權中，堂數與已繳照算（#3495）', async () => {
    await q("update enrollments set status = 'suspended' where id = $1", [fx.pack]);
    try {
      const res = await app.request(`/api/me/billing?childId=${ctx.child}`, {}, env);
      const body = (await res.json()) as { meta: { lines: Array<Record<string, unknown>> } };
      expect(body.meta.lines).toEqual([
        expect.objectContaining({
          enrollmentId: fx.pack,
          suspended: true,
          purchased: 12,
          remaining: 7,
          paid: 6000,
        }),
        expect.objectContaining({ enrollmentId: fx.monthly, suspended: false }),
      ]);
    } finally {
      await q("update enrollments set status = 'active' where id = $1", [fx.pack]);
    }
  });

  it('sessionPackBalances 綁回這個孩子：傳別人孩子的報名 id 拿不到', async () => {
    const supabase = createServiceClientFromEnv({
      SUPABASE_URL: URL!,
      SUPABASE_SECRET_KEY: KEY!,
    } as never);
    const childDb = createChildDb(supabase as never, [ctx.child], ctx.orgId, pg() as never);
    const result = await childDb.sessionPackBalances(ctx.child, [
      { id: fx.otherPack, classId: 'ignored' },
    ]);
    expect(result.error).toBeNull();
    expect(result.rows.size).toBe(0);
  });

  describe('各項已繳：家長頁與提早結束班級的預覽同一份算法（#3754）', () => {
    /** 這個月起 n 個月後的 1 號 */
    const monthStart = (n: number) => {
      const now = new Date(Date.now() + 8 * 3600_000);
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + n, 1))
        .toISOString()
        .slice(0, 10);
    };
    const nextDay = (d: string, n: number) =>
      new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
    const THIS = monthStart(0);
    const NEXT = monthStart(1);
    let klass = '';
    let kid = '';
    let enrollment = '';
    let invoice = '';
    const ids: string[] = [];

    /** 同一張：這班兩個月學費各 3,000、教材 1,000，繳 7,000 */
    beforeEach(async () => {
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, fx.campus, `同一張 ${crypto.randomUUID()}`, fx.subject],
      );
      klass = await one(
        "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '兩個月的班')",
        [ctx.orgId, fx.campus, course],
      );
      kid = await one("insert into students (org_id, name, grade) values ($1, '孩子三', 'J2')", [
        ctx.orgId,
      ]);
      ctx.ended = kid;
      enrollment = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
         values ($1, $2, $3, 'active', 'monthly', $4)`,
        [ctx.orgId, klass, kid, monthStart(-1)],
      );
      invoice = await one(
        'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
        [ctx.orgId, fx.campus, kid],
      );
      ids.length = 0;
      for (const [type, amount, month] of [
        ['tuition', 3000, THIS],
        ['tuition', 3000, NEXT],
        ['misc', 1000, null],
      ] as const) {
        ids.push(
          await one(
            'insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month) values ($1, $2, $3, $4, $5)',
            [invoice, enrollment, type, amount, month],
          ),
        );
      }
      await pay('payment', 7000);
    });
    const pay = (kind: string, amount: number) =>
      q(
        `insert into payment_records (org_id, invoice_id, kind, amount, method) values ($1, $2, $3, $4, 'cash')`,
        [ctx.orgId, invoice, kind, amount],
      );
    const action = (reason: string, itemId: string | null) =>
      one(
        `insert into refund_actions (org_id, invoice_id, enrollment_id, reason, amount, invoice_item_id)
         values ($1, $2, $3, $4, 0, $5)`,
        [ctx.orgId, invoice, enrollment, reason, itemId],
      );
    const minus = (amount: number, role: string | null, actionId: string) =>
      one(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount, waiver_role, refund_action_id)
         values ($1, $2, 'adjustment', $3, $4, $5)`,
        [invoice, enrollment, -amount, role, actionId],
      );
    /** 少收這個月的一堂；那堂後來調到下個月 */
    const waiveMoved = async (amount: number) => {
      const session = await one(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned')`,
        [ctx.orgId, klass, nextDay(NEXT, 4)],
      );
      await q(
        `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
         values ($1, $2, 'reschedule', 'single', $3)`,
        [ctx.orgId, session, nextDay(THIS, 4)],
      );
      const act = await action('sessions', null);
      const line = await minus(amount, 'waive', act);
      await q(
        `insert into session_waivers (org_id, enrollment_id, session_id, source, amount, invoice_id, adjustment_item_id, refund_action_id)
         values ($1, $2, $3, 'refund', $4, $5, $6, $7)`,
        [ctx.orgId, enrollment, session, amount, invoice, line, act],
      );
    };
    const parentPaid = async () => {
      const res = await app.request(`/api/me/billing?childId=${kid}`, {}, env);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { meta: { lines: Array<{ paid: number }> } };
      return body.meta.lines.map((l) => l.paid);
    };
    /** 這個月 1 號就結束：這個月與下個月都算「結束日之後」 */
    const previewPaid = async () => {
      const p = await previewClassEnd(pool!, {
        orgId: ctx.orgId,
        classId: klass,
        endDate: THIS,
        today: THIS,
        now: '00:00:00',
        deactivate: false,
      });
      if (typeof p === 'string') throw new Error(p);
      return p.paidAfter.map((x) => x.paid);
    };

    it('教材退過、這個月一堂少收 750（那堂調到下個月）：這個月 2,250、下個月 3,000，兩邊一樣', async () => {
      await minus(1000, null, await action('item', ids[2]!));
      await waiveMoved(750);
      const [thisMonth] = await parentPaid();
      const preview = await previewPaid();
      expect(thisMonth).toBe(2250);
      expect(preview).toEqual([2250, 3000]);
      expect(thisMonth).toBe(preview[0]);
      // 錢退給家長之後還是一樣
      await pay('refund', 1750);
      expect([await parentPaid(), await previewPaid()]).toEqual([[2250], [2250, 3000]]);
    });

    it('先少收又加回來、又重複繳：兩邊都是該繳的 3,000', async () => {
      const act = await action('class_end_settle', null);
      await minus(750, 'waive', act);
      await minus(-750, 'recharge', act);
      expect([await parentPaid(), await previewPaid()]).toEqual([[3000], [3000, 3000]]);
      await pay('payment', 7000);
      expect([await parentPaid(), await previewPaid()]).toEqual([[3000], [3000, 3000]]);
    });

    it('退過 1,000 又撤回、錢已經給了：當成只繳 6,000，照比例', async () => {
      await pay('refund', 1000);
      expect([await parentPaid(), await previewPaid()]).toEqual([[2571], [2571, 2571]]);
    });

    it('一筆餐費包到結束日之前的餐：預覽只算之後那幾天的', async () => {
      const mealItem = await one(
        "insert into invoice_items (invoice_id, type, amount, period_month) values ($1, 'meal', 160, $2)",
        [invoice, THIS],
      );
      await pay('payment', 160);
      for (const date of [THIS, nextDay(THIS, 4)]) {
        await q(
          `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
           values ($1, $2, $3, $4, 80, $5)`,
          [ctx.orgId, fx.campus, kid, date, mealItem],
        );
      }
      expect((await previewPaid()).sort()).toEqual([3000, 3000, 80].sort());
    });

    it('整張少收到 0 元：家長頁寫 0，預覽照開、不列', async () => {
      await minus(6000, 'waive', await action('class_end_settle', null));
      await minus(1000, null, await action('item', ids[2]!));
      expect([await parentPaid(), await previewPaid()]).toEqual([[0], []]);
    });

    it('別人的孩子讀不到：不在範圍的回錯，拿自己的孩子配別人的帳單拿不到', async () => {
      const supabase = createServiceClientFromEnv({
        SUPABASE_URL: URL!,
        SUPABASE_SECRET_KEY: KEY!,
      } as never);
      const childDb = createChildDb(supabase as never, [ctx.child], ctx.orgId, pg() as never);
      const outside = await childDb.paidByItem(kid, [invoice]);
      expect(String(outside.error)).toContain('範圍');
      expect(outside.rows.size).toBe(0);
      expect(await childDb.paidByItem(ctx.child, [invoice])).toEqual({
        rows: new Map(),
        error: null,
      });
      // 同一張，範圍內的家長拿得到（上面的空不是因為查不到）
      const own = createChildDb(supabase as never, [kid], ctx.orgId, pg() as never);
      expect((await own.paidByItem(kid, [invoice])).rows.get(ids[0]!)).toBe(3000);
    });

    it('別的機構、作廢的帳單不回', async () => {
      const read = (orgId: string) =>
        readInvoiceShareInput(pool!, { orgId, invoiceIds: [invoice] });
      expect(await read(crypto.randomUUID())).toEqual([]);
      expect(await read(ctx.orgId)).toHaveLength(1);
      // 有收款的不能作廢，作廢後收款也不能刪：先拿掉
      await q('delete from payment_records where invoice_id = $1', [invoice]);
      await q("update invoices set voided_at = now(), void_reason = '開錯了' where id = $1", [
        invoice,
      ]);
      expect(await read(ctx.orgId)).toEqual([]);
      // 作廢的帳單刪不掉（觸發器擋），共用的收尾會卡住：這張自己收
      const db = await pool!.connect();
      try {
        await db.query('BEGIN');
        await db.query('SET LOCAL session_replication_role = replica');
        await db.query('delete from invoice_items where invoice_id = $1', [invoice]);
        await db.query('delete from invoices where id = $1', [invoice]);
        await db.query('COMMIT');
      } finally {
        await db.query('ROLLBACK').catch(() => undefined);
        db.release();
      }
    });
  });

  describe('班結束後的剩堂（#3404）', () => {
    /** 台北今天前後 n 天 */
    const day = (n: number) =>
      new Date(Date.now() + 8 * 3600_000 + n * 86_400_000).toISOString().slice(0, 10);
    const END = day(-10);

    /** 一個已結束的班＋這個孩子買 8 堂的報名；`was`＝收班前的狀態，null＝自己退班（沒有快照） */
    const endedClass = async (
      name: string,
      over: {
        was?: string | null;
        settled?: boolean;
        released?: number;
        purchased?: number;
        status?: string;
        mode?: string;
        attended?: number;
        /** 預定退班：open＝到期了、財務還沒算錢；done＝算完了 */
        plan?: 'open' | 'done';
      } = {},
    ) => {
      const { was = 'active', settled = false, released = 0, purchased = 8 } = over;
      const course = await one(
        'insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, $3, $4)',
        [ctx.orgId, fx.campus, `${name} ${ctx.ended}`, fx.subject],
      );
      const klass = await one(
        `insert into classes (org_id, campus_id, course_id, name, end_date) values ($1, $2, $3, $4, $5)`,
        [ctx.orgId, fx.campus, course, name, END],
      );
      const enrollment = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from, effective_to)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [
          ctx.orgId,
          klass,
          ctx.ended,
          over.status ?? 'withdrawal',
          over.mode ?? 'session_pack',
          day(-60),
          END,
        ],
      );
      if (purchased) {
        await q(
          'insert into session_packs (org_id, enrollment_id, purchased_count, released_count) values ($1, $2, $3, $4)',
          [ctx.orgId, enrollment, purchased, released],
        );
      }
      if (over.plan) {
        await q(
          `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, ended_at)
           values ($1, $2, $3, '搬家', case when $4 = 'done' then now() end)`,
          [ctx.orgId, enrollment, END, over.plan],
        );
      }
      if (was) {
        const endRun = await one(
          `insert into class_end_runs (org_id, class_id, class_end_date_before, end_date) values ($1, $2, $3, $3)`,
          [ctx.orgId, klass, END],
        );
        await q(
          `insert into enrollment_end_snapshots (org_id, enrollment_id, run_id, status, settled_at)
           values ($1, $2, $3, $4, case when $5 then now() end)`,
          [ctx.orgId, enrollment, endRun, was, settled],
        );
      }
      for (let i = 0; i < (over.attended ?? 0); i++) {
        const event = await one(
          `insert into events (org_id, event_type, title, event_date) values ($1, 'session', '課', $2)`,
          [ctx.orgId, day(-30 + i)],
        );
        await q(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
           values ($1, $2, $3, '18:00', '19:00', 'completed', 'unassigned', $4)`,
          [ctx.orgId, klass, day(-30 + i), event],
        );
        await q(
          `insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'present')`,
          [ctx.orgId, event, ctx.ended],
        );
      }
      return { klass, enrollment };
    };
    const lines = async (childId: string) => {
      const res = await app.request(`/api/me/billing?childId=${childId}`, {}, env);
      expect(res.status).toBe(200);
      return ((await res.json()) as { meta: { lines: Array<Record<string, unknown>> } }).meta.lines;
    };

    beforeEach(async () => {
      ctx.ended = await one(
        "insert into students (org_id, name, grade) values ($1, '孩子二', 'J2')",
        [ctx.orgId],
      );
    });

    /** 一張帳單：明細（類型、金額、少收／補收）＋收款、退款 */
    const bill = async (
      enrollment: string,
      items: ReadonlyArray<readonly [type: string, amount: number, role?: string]>,
      paid: number,
      refund = 0,
    ) => {
      const invoice = await one(
        'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
        [ctx.orgId, fx.campus, ctx.ended],
      );
      for (const [type, amount, role] of items) {
        await q(
          'insert into invoice_items (invoice_id, type, enrollment_id, amount, waiver_role) values ($1, $2, $3, $4, $5)',
          [invoice, type, enrollment, amount, role ?? null],
        );
      }
      for (const [kind, amount] of [
        ['payment', paid],
        ['refund', refund],
      ] as const) {
        if (!amount) continue;
        await q(
          `insert into payment_records (org_id, invoice_id, kind, amount, method) values ($1, $2, $3, $4, 'cash')`,
          [ctx.orgId, invoice, kind, amount],
        );
      }
    };

    it('還沒決定、保留的照列並分得開；剩 0、超上、月繳、還沒繳錢的不列', async () => {
      const open = await endedClass('A 班', { attended: 7 });
      const kept = await endedClass('B 班', { settled: true, attended: 1 });
      const suspended = await endedClass('C 班', { was: 'suspended' });
      await endedClass('D 班', { settled: true, attended: 7, released: 1 });
      await endedClass('E 班', { purchased: 1, attended: 2 });
      await endedClass('F 班', { purchased: 2, attended: 2 });
      await endedClass('G 班', { mode: 'monthly', purchased: 0 });
      await endedClass('H 班', { status: 'pending_payment', was: 'pending_payment' });
      const result = await lines(ctx.ended);
      expect(result).toEqual([
        expect.objectContaining({
          enrollmentId: open.enrollment,
          mode: 'session_pack',
          ended: 'class',
          kept: false,
          reenrolled: false,
          purchased: 8,
          released: 0,
          remaining: 1,
          makeups: [],
        }),
        expect.objectContaining({
          enrollmentId: kept.enrollment,
          ended: 'class',
          kept: true,
          remaining: 7,
        }),
        expect.objectContaining({
          enrollmentId: suspended.enrollment,
          ended: 'class',
          kept: false,
          suspended: false,
          remaining: 8,
        }),
      ]);
    });

    it('過了午夜、快照還沒寫的（還是在籍）當成還沒決定', async () => {
      await endedClass('甲班', { status: 'active', was: null });
      expect(await lines(ctx.ended)).toEqual([
        expect.objectContaining({ ended: 'class', kept: false, remaining: 8 }),
      ]);
    });

    it('自己退班：錢還沒算完的不列，算完還有剩才列、剩的都退掉就不列', async () => {
      const now = await endedClass('甲班', { was: null });
      const planned = await endedClass('乙班', { was: null, plan: 'done' });
      await endedClass('丙班', { was: null, plan: 'open' });
      await endedClass('丁班', { was: null, plan: 'done', attended: 5, released: 3 });
      const result = await lines(ctx.ended);
      expect(result).toHaveLength(2);
      for (const { enrollment } of [now, planned]) {
        expect(result).toContainEqual(
          expect.objectContaining({ enrollmentId: enrollment, ended: 'withdrawn', kept: true }),
        );
      }
    });

    it('預定退班最後一天剛過、排程還沒跑（還是在籍、預定還開著）：財務還沒算錢，不列', async () => {
      await endedClass('甲班', { status: 'active', was: null, plan: 'open' });
      expect(await lines(ctx.ended)).toEqual([]);
    });

    it('收班快照記的是退班：算自己退班，不說這個班的課結束', async () => {
      await endedClass('甲班', { was: 'withdrawal' });
      expect(await lines(ctx.ended)).toEqual([
        expect.objectContaining({ ended: 'withdrawn', kept: true }),
      ]);
    });

    it('停權到班結束的，也給那個班的分校電話；在別間分校還有課時不會給成別間的', async () => {
      await q("update campuses set phone = '02-1111-1111' where id = $1", [fx.campus]);
      await endedClass('甲班', { was: 'suspended' });
      const other = await one(
        "insert into campuses (org_id, name, phone) values ($1, '別間分校', '02-2222-2222')",
        [ctx.orgId],
      );
      const course = await one(
        "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '別間的課', $3)",
        [ctx.orgId, other, fx.subject],
      );
      const klass = await one(
        "insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, '別間的班')",
        [ctx.orgId, other, course],
      );
      await q(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
         values ($1, $2, $3, 'active', 'monthly', $4)`,
        [ctx.orgId, klass, ctx.ended, day(-60)],
      );
      expect(await lines(ctx.ended)).toEqual([
        expect.objectContaining({ ended: null, contacts: [] }),
        expect.objectContaining({
          ended: 'class',
          contacts: [expect.objectContaining({ campusName: '分校', phone: '02-1111-1111' })],
        }),
      ]);
    });

    it('買 8、上 4、退 3：退了 3、剩 1，已繳扣掉退款是 3,750', async () => {
      const { enrollment } = await endedClass('甲班', { attended: 4, released: 3, settled: true });
      await bill(
        enrollment,
        [
          ['session_pack', 6000],
          ['adjustment', -2250, 'waive'],
        ],
        6000,
        2250,
      );
      expect(await lines(ctx.ended)).toEqual([
        expect.objectContaining({
          purchased: 8,
          released: 3,
          remaining: 1,
          paid: 3750,
          refunded: true,
        }),
      ]);
    });

    it('先少收 750 再改成保留：已繳 6,000', async () => {
      const { enrollment } = await endedClass('甲班', { attended: 7, settled: true });
      await bill(
        enrollment,
        [
          ['session_pack', 6000],
          ['adjustment', -750, 'waive'],
          ['adjustment', 750, 'recharge'],
        ],
        6000,
      );
      expect(await lines(ctx.ended)).toEqual([
        expect.objectContaining({ kept: true, paid: 6000, refunded: false }),
      ]);
    });

    it('一包退、一包留：只剩留的那包', async () => {
      const { enrollment } = await endedClass('甲班', { purchased: 8, released: 8, settled: true });
      await q(
        'insert into session_packs (org_id, enrollment_id, purchased_count) values ($1, $2, 4)',
        [ctx.orgId, enrollment],
      );
      expect(await lines(ctx.ended)).toEqual([
        expect.objectContaining({ purchased: 12, released: 8, remaining: 4, kept: true }),
      ]);
    });

    it('重新報名同一班：兩行都在，結束的排後面、標已重新報名', async () => {
      const { klass, enrollment } = await endedClass('甲班', { attended: 7 });
      // 班延後了，他重新報名
      await q('update classes set end_date = null where id = $1', [klass]);
      const again = await one(
        `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from)
         values ($1, $2, $3, 'active', 'session_pack', $4)`,
        [ctx.orgId, klass, ctx.ended, day(-1)],
      );
      await q(
        'insert into session_packs (org_id, enrollment_id, purchased_count) values ($1, $2, 8)',
        [ctx.orgId, again],
      );
      // 新期間裡指定他來的課是新的那筆的，不能掛到舊的那行
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, attendee_ids)
         values ($1, $2, $3, '18:00', '19:00', 'scheduled', 'unassigned', $4)`,
        [ctx.orgId, klass, day(3), [ctx.ended]],
      );
      expect(await lines(ctx.ended)).toEqual([
        expect.objectContaining({ enrollmentId: again, ended: null, reenrolled: false }),
        expect.objectContaining({
          enrollmentId: enrollment,
          ended: 'class',
          reenrolled: true,
          remaining: 1,
          makeups: [],
        }),
      ]);
    });

    it('還要來上的補課：只認有勾他、沒停、還沒上、沒請假的，早的在前', async () => {
      const { klass } = await endedClass('甲班', { attended: 7 });
      const makeup = async (n: number, who: string[] | null, status = 'scheduled') => {
        const event = await one(
          `insert into events (org_id, event_type, title, event_date) values ($1, 'session', '課', $2)`,
          [ctx.orgId, day(n)],
        );
        await q(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, attendee_ids, event_id)
           values ($1, $2, $3, '18:00', '19:00', $4, 'unassigned', $5, $6)`,
          [ctx.orgId, klass, day(n), status, who, event],
        );
        return event;
      };
      await makeup(-2, [ctx.ended], 'completed');
      await makeup(1, [ctx.ended], 'cancelled');
      await makeup(2, [fx.other]);
      await makeup(3, null);
      const leave = await makeup(5, [ctx.ended]);
      await q(
        `insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'on_leave')`,
        [ctx.orgId, leave, ctx.ended],
      );
      expect(await lines(ctx.ended)).toEqual([expect.objectContaining({ makeups: [] })]);
      await makeup(6, [ctx.ended]);
      await makeup(4, [fx.other, ctx.ended]);
      expect(await lines(ctx.ended)).toEqual([
        expect.objectContaining({ remaining: 1, makeups: [day(4), day(6)] }),
      ]);
    });

    it('剩 1 堂、補課來上完：用完了，不列', async () => {
      await endedClass('甲班', { attended: 8 });
      expect(await lines(ctx.ended)).toEqual([]);
    });

    it('只看得到自己的孩子：別人的孩子 403，自己另一個孩子那頁也不會混進來', async () => {
      const mine = await endedClass('甲班', { attended: 7 });
      const res = await app.request(`/api/me/billing?childId=${fx.other}`, {}, env);
      expect(res.status).toBe(403);
      expect((await lines(ctx.child)).map((l) => l['enrollmentId'])).not.toContain(mine.enrollment);
    });
  });
});
