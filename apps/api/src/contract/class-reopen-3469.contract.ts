// scope-contract: GET /api/classes/:id/reopen-preview
// scope-contract: POST /api/classes/:id/reopen
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { endFinishedClasses } from '../lib/class-auto-end';
import { classSettleForm } from '../lib/class-settle';
import { decideClassSettle } from '../lib/class-settle-decide';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { BORROW_SEED_ADMIN, SEED_PARENT_USER } from '../test-utils/seed-borrow';

/**
 * **班結束後恢復、延長（#3469 第 2 張）**，對真的本機 PostgREST＋Postgres 跑。
 * 設計：issue #3469 第二版（issuecomment-8224771702）與補條（issuecomment-8231711841）。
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
  /** 讀課堂時欄位含這段字的那次回資料庫錯誤 */
  failSelect: null as string | null,
};

/** 只弄壞 `ctx.failSelect` 指的那次讀課堂，其餘照打真的 DB */
function withFault<T extends object>(client: T): T {
  const failed: unknown = new Proxy(() => undefined, {
    get: (_t, key) =>
      key === 'then'
        ? (ok: (v: unknown) => unknown) =>
            Promise.resolve({ data: null, error: { message: '模擬失敗' } }).then(ok)
        : () => failed,
  });
  const from = (client as { from: (table: string) => Record<string, unknown> }).from.bind(client);
  return Object.assign(client, {
    from: (table: string) => {
      const query = from(table);
      if (table !== 'sessions' || !ctx.failSelect) return query;
      const part = ctx.failSelect;
      const real = (query['select'] as (...args: unknown[]) => unknown).bind(query);
      query['select'] = (...args: unknown[]) =>
        String(args[0]).includes(part) ? failed : real(...args);
      return query;
    },
  });
}

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const supabase = withFault(
        createServiceClientFromEnv({
          SUPABASE_URL: URL!,
          SUPABASE_SECRET_KEY: KEY!,
        } as never),
      );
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

/** 台北那天中午按下去：路由、按天算錢（`reopened_at`）都看這個時間，所以實作要從程式帶現在，不能寫資料庫的 now() */
const on = (day: string) => vi.setSystemTime(new Date(`${day}T04:00:00Z`));

run('班結束後恢復、延長（#3469 第 2 張）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const fx = { campus: '', other: '', course: '', foreign: '', parentUser: '' };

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

  // ── 造資料 ──────────────────────────────────────────────
  /** 每週一、三的課 */
  const JAN = ['05', '07', '12', '14', '19', '21', '26', '28'].map((d) => `2026-01-${d}`);
  const FEB = ['02', '04', '09', '11', '16', '18', '23', '25'].map((d) => `2026-02-${d}`);

  const klass = (name: string, end: string | null, extra: { next?: string } = {}) =>
    one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date, next_class_id)
       values ($1, $2, $3, $4, '2025-09-01', $5, $6)`,
      [ctx.orgId, fx.campus, fx.course, name, end, extra.next ?? null],
    );
  const session = async (
    classId: string,
    day: string,
    o: { teacher?: string; attendees?: string[]; makeupFor?: string } = {},
  ) => {
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, '18:00', '20:00', $3)`,
      [ctx.orgId, day, fx.campus],
    );
    return one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status,
                             assignment_status, event_id, teacher_id, attendee_ids, makeup_for_session_id)
       values ($1, $2, $3, '18:00', '20:00', 'scheduled', $4, $5, $6, $7, $8)`,
      [
        ctx.orgId,
        classId,
        day,
        o.teacher ? 'assigned' : 'unassigned',
        event,
        o.teacher ?? null,
        o.attendees ?? null,
        o.makeupFor ?? null,
      ],
    );
  };
  const enroll = async (
    classId: string,
    o: { status?: string; to?: string | null; student?: string; name?: string } = {},
  ) => {
    const student =
      o.student ??
      (await one("insert into students (org_id, name, grade) values ($1, $2, 'J2')", [
        ctx.orgId,
        o.name ?? '小明',
      ]));
    const id = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount,
                                effective_from, effective_to)
       values ($1, $2, $3, $4, 'monthly', 3000, '2025-12-29', $5)`,
      [ctx.orgId, classId, student, o.status ?? 'active', o.to ?? null],
    );
    return { id, student };
  };
  /** 一月學費 3,000 已繳清 */
  const paid = async (kid: { id: string; student: string }) => {
    const inv = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, created_at)
       values ($1, $2, $3, '2026-01-01', '2026-01-01T00:00:00+08:00')`,
      [ctx.orgId, fx.campus, kid.student],
    );
    await q(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month)
       values ($1, $2, 'tuition', 3000, '2026-01-01')`,
      [inv, kid.id],
    );
    await q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'payment', 3000, '2026-01-02', 'cash', $3)`,
      [ctx.orgId, inv, ctx.userId],
    );
    return inv;
  };
  const parentOf = async (student: string) => {
    const parent = await one(
      `insert into parents (org_id, user_id, name, status) values ($1, $2, '家長', 'active')
       on conflict (org_id, user_id) do update set status = 'active'`,
      [ctx.orgId, fx.parentUser],
    );
    await q('insert into parent_student_relations (parent_id, student_id) values ($1, $2)', [
      parent,
      student,
    ]);
  };

  /** 在 `today` 那天把班收到 `endDate`（走真的路由） */
  const end = async (classId: string, today: string, endDate: string) => {
    on(today);
    const res = await send('POST', `/api/classes/${classId}/end`, { endDate });
    expect(res.status).toBe(200);
  };

  // ── 看結果 ──────────────────────────────────────────────
  const preview = async (classId: string, endDate: string | null) => {
    const res = await send(
      'GET',
      `/api/classes/${classId}/reopen-preview${endDate ? `?endDate=${endDate}` : ''}`,
    );
    expect(res.status).toBe(200);
    return res.body['data'] as {
      students: {
        enrollmentId: string;
        selectable: boolean;
        selected: boolean;
        note: string | null;
        waived: number | boolean | null;
      }[];
      sessions: {
        sessionId: string;
        date: string;
        unscheduled: boolean;
        blocked: string | null;
        listed: boolean;
      }[];
    };
  };
  const rowOf = async (classId: string, endDate: string | null, id: string) =>
    (await preview(classId, endDate)).students.find((s) => s.enrollmentId === id);
  const reopen = (
    classId: string,
    endDate: string | null,
    kids: string[],
    o: { sessionIds?: string[]; notifyParents?: boolean } = {},
  ) =>
    send('POST', `/api/classes/${classId}/reopen`, {
      endDate,
      enrollmentIds: kids,
      sessionIds: o.sessionIds ?? [],
      notifyParents: o.notifyParents ?? false,
    });
  const mustReopen = async (...args: Parameters<typeof reopen>) => {
    const res = await reopen(...args);
    expect(res).toMatchObject({ status: 200 });
  };
  const kidOf = async (id: string) =>
    (
      await q<{ status: string; to: string | null }>(
        'select status::text as status, effective_to::text as to from enrollments where id = $1',
        [id],
      )
    )[0]!;
  const snapshots = (id: string) =>
    q('select 1 from enrollment_end_snapshots where enrollment_id = $1', [id]);
  /** 這班還沒停的課 */
  const live = async (classId: string) =>
    (
      await q<{ d: string }>(
        `select session_date::text as d from sessions
          where class_id = $1 and status = 'scheduled' order by session_date`,
        [classId],
      )
    ).map((r) => r.d);
  /** 能排回的課：日期 → id */
  const backable = async (classId: string, endDate: string | null) =>
    (await preview(classId, endDate)).sessions.filter((s) => s.blocked === null);
  /** 整批開帳開出這個月這筆報名的學費；沒開是 undefined */
  const billed = async (id: string, month: string) => {
    const res = await send('POST', '/api/billing-runs', { periodMonth: month });
    expect(res.status).toBeLessThan(300);
    return (
      await q<{ amount: number }>(
        `select ii.amount::int as amount from invoice_items ii join invoices i on i.id = ii.invoice_id
          where ii.enrollment_id = $1 and ii.period_month = $2 and i.voided_at is null`,
        [id, `${month}-01`],
      )
    )[0]?.amount;
  };
  const notes = async () =>
    (
      await q<{ text: string }>(
        `select concat(payload->>'title', ' ', payload->>'body') as text from notifications
          where org_id = $1 and user_id = $2 and kind = 'schedule_change' order by created_at`,
        [ctx.orgId, fx.parentUser],
      )
    ).map((r) => r.text);
  /** 班、報名、課、收班紀錄整包：比「什麼都沒寫」用 */
  const everything = (classId: string) =>
    q(
      `select (select row_to_json(c) from classes c where c.id = $1) as cls,
              (select json_agg(e order by e.id) from enrollments e where e.class_id = $1) as kids,
              (select json_agg(s order by s.id) from sessions s where s.class_id = $1) as lessons,
              (select json_agg(r order by r.id) from class_end_runs r where r.class_id = $1) as runs,
              (select count(*)::int from enrollment_end_snapshots x
                 join enrollments e on e.id = x.enrollment_id where e.class_id = $1) as snaps`,
      [classId],
    );
  /** 1、2 月排好課、原本上到 6/30 的班，1/15 收掉（1/19 起停掉）。`kid`＝在籍 */
  const closed = async (name: string) => {
    const id = await klass(name, '2026-06-30');
    for (const day of [...JAN, ...FEB]) await session(id, day);
    const kid = await enroll(id);
    await end(id, '2026-01-15', '2026-01-15');
    return { id, kid };
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    on('2026-01-15');
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    const [parent] = await q<{ user_id: string }>(
      `select user_id from user_roles where role = 'parent' and ${SEED_PARENT_USER} limit 1`,
    );
    fx.parentUser = parent!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name, proration_basis) values ('#3469 契約：恢復與延長', 'days')",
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
    app = (await import('../index')).default as never;
  }, 120_000);

  afterEach(async () => {
    ctx.permissions = [...PERMISSIONS];
    ctx.campusScope = null;
    ctx.failSelect = null;
    // 家長是借 seed 的帳號：每則自己的通知自己清，不影響下一則數幾則
    await q('delete from notifications where org_id = $1', [ctx.orgId]);
    await q('update students set user_id = null where org_id = $1', [ctx.orgId]);
    await q(
      'delete from parent_student_relations where parent_id in (select id from parents where org_id = $1)',
      [ctx.orgId],
    );
  });

  afterAll(async () => {
    vi.useRealTimers();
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
        'parents',
        'students',
        'staff',
        'fee_templates',
        'billing_periods',
        'billing_calendars',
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

  // ── 誰能勾 ──────────────────────────────────────────────
  describe('名單', () => {
    it.each([
      ['2026-01-15', true],
      ['2026-01-16', false],
    ])('1/15 結束，%s 恢復：先勾好＝%s，都勾得到', async (today, selected) => {
      const { id, kid } = await closed(`當天隔天 ${today}`);
      on(today);
      expect(await rowOf(id, '2026-02-28', kid.id)).toMatchObject({ selectable: true, selected });
    });

    it('收班前退過錢的勾得到；收班後退過的勾不到、硬送 409；少收沒退的勾得到', async () => {
      const id = await klass('退費三種', '2026-06-30');
      for (const day of JAN) await session(id, day);
      const [before, after, waived] = [await enroll(id), await enroll(id), await enroll(id)];
      const inv = {
        before: await paid(before),
        after: await paid(after),
        waived: await paid(waived),
      };
      const refund = (kid: { id: string }, invoiceId: string) =>
        one(
          `insert into refund_actions (org_id, invoice_id, enrollment_id, reason, amount, created_by, payment_id)
           values ($1, $2, $3, 'sessions', 375, $4,
                   (select id from payment_records where invoice_id = $2 limit 1))`,
          [ctx.orgId, invoiceId, kid.id, ctx.userId],
        );
      await refund(before, inv.before);
      await end(id, '2026-01-15', '2026-01-15');
      const action = await refund(after, inv.after);
      on('2026-01-16');
      await decide(waived.id, 1000);

      expect(await rowOf(id, '2026-02-28', before.id)).toMatchObject({ selectable: true });
      expect(await rowOf(id, '2026-02-28', waived.id)).toMatchObject({
        selectable: true,
        waived: 1000,
      });
      expect(await rowOf(id, '2026-02-28', after.id)).toMatchObject({
        selectable: false,
        note: '學費已經退給他了。',
      });
      const was = await everything(id);
      expect((await reopen(id, '2026-02-28', [after.id])).status).toBe(409);
      expect(await everything(id)).toEqual(was);

      // 沒有財務權限：看得到少收過，看不到多少
      ctx.permissions = ['manage_courses'];
      expect((await rowOf(id, '2026-02-28', waived.id))!.waived).toBe(true);
      // 撤回之後又勾得到
      await q('update refund_actions set revoked_at = now(), money_returned = true where id = $1', [
        action,
      ]);
      expect(await rowOf(id, '2026-02-28', after.id)).toMatchObject({ selectable: true });
    });

    it('已經重新報名這班的舊報名：列出、不能勾，硬送 409（不是 500）', async () => {
      const { id, kid } = await closed('重新報名');
      on('2026-01-16');
      await endFinishedClasses(pool!, '2026-01-16', [ctx.orgId]);
      await enroll(id, { student: kid.student });
      expect(await rowOf(id, '2026-02-28', kid.id)).toMatchObject({
        selectable: false,
        note: '他已經在班上了。',
      });
      expect((await reopen(id, '2026-02-28', [kid.id])).status).toBe(409);
    });

    it('已報下一期：還沒到結束日也不先勾；勾了照樣回得來', async () => {
      const next = await klass('下一期', null);
      const id = await klass('這一期', '2026-06-30', { next });
      for (const day of JAN) await session(id, day);
      const kid = await enroll(id);
      await enroll(next, { student: kid.student });
      await end(id, '2026-01-10', '2026-01-15');
      expect(await rowOf(id, '2026-02-28', kid.id)).toMatchObject({
        selectable: true,
        selected: false,
        note: '他已經報名下一期了。',
      });
      await mustReopen(id, '2026-02-28', [kid.id]);
      expect(await kidOf(kid.id)).toEqual({ status: 'active', to: '2026-02-28' });
    });

    it('原本那天已過、已取消、收班前就退班的：不能勾', async () => {
      const id = await klass('不能勾', '2026-06-30');
      for (const day of JAN) await session(id, day);
      const early = await enroll(id, { to: '2026-01-20' });
      const gone = await enroll(id, { status: 'void' });
      const left = await enroll(id, { status: 'withdrawal', to: '2026-01-08' });
      await end(id, '2026-01-15', '2026-01-15');
      on('2026-01-25');
      const { students } = await preview(id, '2026-02-28');
      const of = (k: { id: string }) => students.find((s) => s.enrollmentId === k.id);
      expect(of(early)).toMatchObject({
        selectable: false,
        note: '他原本就只到 1/20，那天已經過了。',
      });
      expect(of(gone)?.selectable).not.toBe(true);
      expect(of(left)?.selectable).not.toBe(true);
    });
  });

  // ── 狀態與結束日 ────────────────────────────────────────
  describe('勾了之後', () => {
    it('退班的回到收班前的狀態，結束日跟班；快照刪掉', async () => {
      const { id, kid } = await closed('回來');
      await endFinishedClasses(pool!, '2026-01-16', [ctx.orgId]);
      on('2026-01-25');
      await mustReopen(id, '2026-02-28', [kid.id]);
      expect(await kidOf(kid.id)).toEqual({ status: 'active', to: '2026-02-28' });
      expect(await snapshots(kid.id)).toEqual([]);
    });

    it('設了未來結束日之後才停權：延長仍是停權，2 月不開他的學費', async () => {
      const id = await klass('停權', '2026-06-30');
      for (const day of [...JAN, ...FEB]) await session(id, day);
      const kid = await enroll(id);
      await end(id, '2026-01-15', '2026-01-30');
      on('2026-01-20');
      await q(
        "insert into enrollment_pauses (org_id, enrollment_id, kind, started_at) values ($1, $2, 'suspended', '2026-01-20T00:00:00+08:00')",
        [ctx.orgId, kid.id],
      );
      await q(
        "update enrollments set status = 'suspended', status_changed_at = '2026-01-20' where id = $1",
        [kid.id],
      );
      on('2026-01-25');
      const back = (await backable(id, '2026-02-28')).map((s) => s.sessionId);
      await mustReopen(id, '2026-02-28', [kid.id], { sessionIds: back });
      expect(await kidOf(kid.id)).toEqual({ status: 'suspended', to: '2026-02-28' });
      expect(await billed(kid.id, '2026-02')).toBeUndefined();
    });

    it('設了未來結束日之後才繳費轉正式：延長仍是在籍，不變回待繳費', async () => {
      const id = await klass('轉正式', '2026-06-30');
      for (const day of JAN) await session(id, day);
      const kid = await enroll(id, { status: 'pending_payment' });
      await end(id, '2026-01-15', '2026-01-30');
      await q("update enrollments set status = 'active' where id = $1", [kid.id]);
      on('2026-01-25');
      await mustReopen(id, '2026-02-28', [kid.id]);
      expect((await kidOf(kid.id)).status).toBe('active');
    });

    it('待繳費：勾了仍待繳費、結束日跟班；沒勾的留在舊的那天、狀態不變', async () => {
      const id = await klass('待繳費', '2026-06-30');
      for (const day of JAN) await session(id, day);
      const [come, stay] = [
        await enroll(id, { status: 'pending_payment' }),
        await enroll(id, { status: 'pending_payment' }),
      ];
      await end(id, '2026-01-15', '2026-01-15');
      on('2026-01-25');
      await mustReopen(id, '2026-02-28', [come.id]);
      expect(await kidOf(come.id)).toEqual({ status: 'pending_payment', to: '2026-02-28' });
      expect(await kidOf(stay.id)).toEqual({ status: 'pending_payment', to: '2026-01-15' });
      expect(await snapshots(stay.id)).toHaveLength(1);
    });

    it.each([
      ['2026-02-28', '2026-02-20', [{ last_day: '2026-02-20', reason: '搬家' }]],
      ['2026-02-10', '2026-02-10', []],
    ])('預定 2/20 退班，延到 %s：上到 %s', async (to, lastDay, plans) => {
      const id = await klass(`預定退班 ${to}`, '2026-06-30');
      for (const day of [...JAN, ...FEB]) await session(id, day);
      const kid = await enroll(id, { to: '2026-02-20' });
      await q(
        `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, prior_effective_to)
         values ($1, $2, '2026-02-20', '搬家', null)`,
        [ctx.orgId, kid.id],
      );
      await end(id, '2026-01-15', '2026-01-15');
      on('2026-01-25');
      await mustReopen(id, to, [kid.id]);
      expect(await kidOf(kid.id)).toEqual({ status: 'active', to: lastDay });
      expect(
        await q(
          `select last_day::text as last_day, reason from enrollment_withdrawal_plans
            where enrollment_id = $1 and ended_at is null`,
          [kid.id],
        ),
      ).toEqual(plans);
    });
  });

  // ── 沒勾的人、到期排程 ──────────────────────────────────
  describe('沒勾回來的', () => {
    it('先收到 1/25、再收到 1/15、延到 3/31：沒勾的由排程改退班；勾回來又填 1/15 的不動', async () => {
      const id = await klass('收兩次', '2026-06-30');
      for (const day of JAN) await session(id, day);
      const [stay, come] = [await enroll(id), await enroll(id)];
      await end(id, '2026-01-10', '2026-01-25');
      await end(id, '2026-01-10', '2026-01-15');
      on('2026-01-12');
      await mustReopen(id, '2026-03-31', [come.id]);
      expect(
        await q('select reopened_to::text as t from class_end_runs where class_id = $1', [id]),
      ).toEqual([{ t: '2026-03-31' }, { t: '2026-03-31' }]);
      await q("update enrollments set effective_to = '2026-01-15' where id = $1", [come.id]);
      await endFinishedClasses(pool!, '2026-01-16', [ctx.orgId]);
      expect((await kidOf(stay.id)).status).toBe('withdrawal');
      expect((await kidOf(come.id)).status).toBe('active');
    });

    it.each([null, '2026-01-31'])(
      '沒收過班、直接從 1/31 延長、沒勾他（自己的結束日 %s）：1/31 過了改退班，之後能重新報名',
      async (to) => {
        const id = await klass(`直接延長 ${to}`, '2026-01-31');
        for (const day of JAN) await session(id, day);
        const kid = await enroll(id, { to });
        on('2026-01-20');
        await mustReopen(id, '2026-02-28', []);
        expect(await kidOf(kid.id)).toEqual({ status: 'active', to: '2026-01-31' });
        expect(
          await q(
            `select class_end_date_before::text as before, reopened_to::text as t
               from class_end_runs where class_id = $1`,
            [id],
          ),
        ).toEqual([{ before: '2026-01-31', t: '2026-02-28' }]);
        await endFinishedClasses(pool!, '2026-02-01', [ctx.orgId]);
        expect((await kidOf(kid.id)).status).toBe('withdrawal');
        await enroll(id, { student: kid.student });
      },
    );

    it.each(['恢復', '排程'])('跟到期排程同時跑，%s 先拿到鎖：他都回得來', async (first) => {
      const { id, kid } = await closed(`同時 ${first}`);
      on('2026-01-16');
      const back = () => reopen(id, '2026-02-28', [kid.id]);
      const job = () => endFinishedClasses(pool!, '2026-01-16', [ctx.orgId]);
      const [a, b] = first === '恢復' ? [back(), job()] : [job(), back()];
      const res = (await Promise.all([a, b])).find((x) => typeof x === 'object');
      expect(res).toMatchObject({ status: 200 });
      expect(await kidOf(kid.id)).toEqual({ status: 'active', to: '2026-02-28' });
    });
  });

  // ── 排回課 ──────────────────────────────────────────────
  describe('固定時段的結束日', () => {
    /** 週幾與起訖，照開始日排 */
    const slots = async (classId: string, rows: [weekday: number, from: string, to: string][]) => {
      for (const [weekday, from, to] of rows) {
        await q(
          `insert into schedules (class_id, weekday, start_time, end_time, effective_from, effective_to)
           values ($1, $2, '18:00', '20:00', $3, $4)`,
          [classId, weekday, from, to],
        );
      }
    };
    const slotsOf = async (classId: string) =>
      (
        await q<{ line: string }>(
          `select concat_ws(' ', weekday, effective_from, effective_to) as line from schedules
            where class_id = $1 order by effective_from`,
          [classId],
        )
      ).map((r) => r.line);

    it.each([
      ['週一改週三', 3],
      ['只換老師，星期與時間沒變', 1],
    ])('2/1 起%s、收到 1/31 再恢復到 3/31：舊段仍到 1/31', async (name, weekday) => {
      const id = await klass(`換時段 ${name}`, '2026-03-31');
      await slots(id, [
        [1, '2026-01-01', '2026-01-31'],
        [weekday, '2026-02-01', '2026-03-31'],
      ]);
      const kid = await enroll(id);
      await end(id, '2026-01-20', '2026-01-31');
      on('2026-02-02');
      await mustReopen(id, '2026-03-31', [kid.id]);
      expect(await slotsOf(id)).toEqual([
        '1 2026-01-01 2026-01-31',
        `${weekday} 2026-02-01 2026-03-31`,
      ]);
    });

    it('週三是 1/15 才加開的、直接延到 2/28：兩段同時有效，都延', async () => {
      const id = await klass('加開一天', '2026-01-31');
      await slots(id, [
        [1, '2026-01-01', '2026-01-31'],
        [3, '2026-01-15', '2026-01-31'],
      ]);
      const kid = await enroll(id);
      on('2026-01-20');
      await mustReopen(id, '2026-02-28', [kid.id]);
      expect(await slotsOf(id)).toEqual(['1 2026-01-01 2026-02-28', '3 2026-01-15 2026-02-28']);
    });

    it('3/1 起改時段、收到 1/15 再恢復到 2/28：新段在新結束日之後才開始，原封不動', async () => {
      const id = await klass('新段還沒開始', '2026-03-31');
      await slots(id, [
        [1, '2026-01-01', '2026-02-28'],
        [3, '2026-03-01', '2026-03-31'],
      ]);
      const kid = await enroll(id);
      await end(id, '2026-01-15', '2026-01-15');
      on('2026-02-01');
      await mustReopen(id, '2026-02-28', [kid.id]);
      expect(await slotsOf(id)).toEqual(['1 2026-01-01 2026-02-28', '3 2026-03-01 2026-03-31']);
    });
  });

  describe('排回課', () => {
    it('8 堂只排回 7 堂：沒選的仍停課', async () => {
      const { id, kid } = await closed('逐日選');
      on('2026-02-01');
      const list = await backable(id, '2026-02-28');
      expect(list.map((s) => s.date)).toEqual(FEB);
      const pick = list.filter((s) => s.date !== '2026-02-18').map((s) => s.sessionId);
      await mustReopen(id, '2026-02-28', [kid.id], { sessionIds: pick });
      expect((await live(id)).filter((d) => d >= '2026-02-01')).toEqual(
        FEB.filter((d) => d !== '2026-02-18'),
      );
    });

    it.each([
      ['補出勤', 'events!event_id(id, campus_id)', null, '[uncancel-attendance]'],
      ['已點名的狀態', 'attendance_taken_at', undefined, '[classes/reopen]'],
      ['都沒有', null, undefined, null],
    ])(
      '今天稍晚的課排回後，%s失敗：班照樣恢復，回沒補到幾位、記 log',
      async (name, part, failed, log) => {
        const { id, kid } = await closed(`排回後${name}失敗`);
        on('2026-02-02');
        const [today] = await backable(id, '2026-02-28');
        expect(today!.date).toBe('2026-02-02');
        const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        ctx.failSelect = part;
        const res = await reopen(id, '2026-02-28', [kid.id], { sessionIds: [today!.sessionId] });
        const lines = logged.mock.calls.map((args) => String(args[0]));
        logged.mockRestore();
        expect(res.status).toBe(200);
        expect(res.body['data'].attendanceBackfillFailed).toBe(failed);
        if (log) expect(lines.some((l) => l.startsWith(log))).toBe(true);
        else expect(lines).toEqual([]);
        expect(await live(id)).toContain('2026-02-02');
      },
    );

    it('今天已經開始的、同班已另有課的、已有補課的：列出原因、不能排回，硬送 409', async () => {
      const { id, kid } = await closed('排不回');
      const at = async (day: string) =>
        (
          await q<{ id: string }>(
            'select id from sessions where class_id = $1 and session_date = $2',
            [id, day],
          )
        )[0]!.id;
      await session(id, '2026-02-07', { makeupFor: await at('2026-02-04') });
      vi.setSystemTime(new Date('2026-02-02T11:00:00Z')); // 19:00，18:00 的課開始了
      const { sessions } = await preview(id, '2026-02-28');
      const of = (day: string) => sessions.find((s) => s.date === day);
      expect(of('2026-02-02')?.blocked ?? '不列').toBeTruthy();
      expect(of('2026-02-04')?.blocked).toBeTruthy();
      expect(of('2026-02-09')?.blocked).toBeNull();
      const was = await everything(id);
      const res = await reopen(id, '2026-02-28', [kid.id], {
        sessionIds: [await at('2026-02-04')],
      });
      expect(res.status).toBe(409);
      expect(await everything(id)).toEqual(was);
    });

    it('同班撞課、老師撞課：不能排回並寫原因；老師已封存：排回來但沒有老師', async () => {
      const teacher = (user: string, name: string) =>
        one(
          "insert into staff (org_id, user_id, display_name, status) values ($1, $2, $3, 'active')",
          [ctx.orgId, user, name],
        );
      const [busy, gone] = [await teacher(ctx.userId, '王'), await teacher(fx.parentUser, '李')];
      const id = await klass('撞課', '2026-06-30');
      await session(id, '2026-02-02');
      await session(id, '2026-02-04', { teacher: busy });
      const archived = await session(id, '2026-02-09', { teacher: gone });
      const kid = await enroll(id);
      await end(id, '2026-01-15', '2026-01-15');
      // 收班之後才排的：同班 19:00 一堂、老師到別班代 2/4
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, '2026-02-02', '19:00', '21:00', 'scheduled', 'unassigned')`,
        [ctx.orgId, id],
      );
      await session(await klass('別班', null), '2026-02-04', { teacher: busy });
      await q("update staff set status = 'archived' where id = $1", [gone]);
      on('2026-01-20');
      const { sessions } = await preview(id, '2026-02-28');
      expect(sessions.map((s) => [s.date, s.blocked])).toEqual([
        ['2026-02-02', '這班那個時間已經有課'],
        ['2026-02-04', '老師那個時間有別的課'],
        ['2026-02-09', null],
      ]);
      await mustReopen(id, '2026-02-28', [kid.id], { sessionIds: [archived] });
      expect(
        await q(
          'select status, teacher_id, assignment_status::text as a from sessions where id = $1',
          [archived],
        ),
      ).toEqual([{ status: 'scheduled', teacher_id: null, a: 'unassigned' }]);
    });

    it('收班取消的餐、跟著取消的申請：列出來、不自動恢復；堂數制寫剩幾堂', async () => {
      const id = await klass('餐與申請', '2026-06-30');
      for (const day of JAN) await session(id, day);
      const kid = await enroll(id, { name: '小華' });
      await q(
        'insert into session_packs (org_id, enrollment_id, purchased_count) values ($1, $2, 3)',
        [ctx.orgId, kid.id],
      );
      const meal = await one(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
         values ($1, $2, $3, '2026-01-21', 80)`,
        [ctx.orgId, fx.campus, kid.student],
      );
      await q(
        `insert into enrollment_requests (org_id, student_id, class_id, status, enrollment_id, requested_by)
         values ($1, $2, $3, 'awaiting_payment', $4, $5)`,
        [ctx.orgId, kid.student, id, kid.id, ctx.userId],
      );
      await end(id, '2026-01-15', '2026-01-15');
      on('2026-01-16');
      expect(await preview(id, '2026-02-28')).toMatchObject({
        cancelledRequests: ['小華'],
        cancelledMeals: [{ name: '小華', dates: ['2026-01-21'] }],
        students: [{ packLeft: 3 }],
      });
      await mustReopen(id, '2026-02-28', [kid.id]);
      expect(await q('select ordered from meal_records where id = $1', [meal])).toEqual([
        { ordered: false },
      ]);
    });

    it('收班留下的 0 元紀錄：排回的那堂清掉，沒排回的留著', async () => {
      const id = await klass('清紀錄', '2026-06-30');
      for (const day of JAN) await session(id, day);
      const kid = await enroll(id);
      await paid(kid);
      await end(id, '2026-01-15', '2026-01-15');
      on('2026-01-16');
      await decide(kid.id, null);
      const back = (await backable(id, '2026-02-28')).filter((s) => s.date !== '2026-01-28');
      await mustReopen(id, '2026-02-28', [kid.id], { sessionIds: back.map((s) => s.sessionId) });
      expect(
        await q(
          `select s.session_date::text as d from session_waivers w join sessions s on s.id = w.session_id
            where w.enrollment_id = $1`,
          [kid.id],
        ),
      ).toEqual([{ d: '2026-01-28' }]);
    });
  });

  // ── 開帳 ────────────────────────────────────────────────
  describe('開帳', () => {
    it.each([
      ['沒排課', false],
      ['沒排課有固定課表', true],
    ])(
      '延長過、2 月一堂都沒排（%s）：先不開、預覽說是哪班；排了再開一次開得到',
      async (name, slot) => {
        const id = await klass(name, '2026-01-31');
        // 固定課表推算得出 2 月的課，但還沒真的排：一樣先不開
        if (slot) {
          await q(
            `insert into schedules (class_id, weekday, start_time, end_time, effective_from)
           values ($1, 1, '18:00', '20:00', '2025-09-01'), ($1, 3, '18:00', '20:00', '2025-09-01')`,
            [id],
          );
        }
        for (const day of JAN) await session(id, day);
        const kid = await enroll(id);
        on('2026-01-25');
        await mustReopen(id, '2026-02-28', [kid.id]);
        on('2026-02-01');
        const plan = await send('POST', '/api/billing-runs/preview', { periodMonth: '2026-02' });
        // `unscheduledClasses`（#3501）是另一件事，這裡另開一個欄位
        expect(plan.body['heldForSchedule']).toContainEqual({
          classId: id,
          className: name,
          enrollments: 1,
        });
        expect(await billed(kid.id, '2026-02')).toBeUndefined();
        for (const day of FEB) await session(id, day);
        expect(await billed(kid.id, '2026-02')).toBe(3000);
      },
    );

    // 只有整期都在延長前結束日之後的才先不開；本來就該收的月份，課沒排也照開
    const held = async (classId: string, body: Record<string, unknown>) => {
      const plan = await send('POST', '/api/billing-runs/preview', body);
      expect(plan.status).toBe(200);
      return (plan.body['heldForSchedule'] as { classId: string }[]).some(
        (r) => r.classId === classId,
      );
    };

    it.each([
      ['已經開課', '2025-09-01'],
      ['還沒開課', '2026-03-01'],
    ])(
      '%s、4/30 延到 5/31，開帳時當月都還沒排課：3、4 月照開，5 月先不開，排了才開',
      async (name, start) => {
        const id = await klass(`延長前的月份 ${name}`, '2026-04-30');
        const kid = await enroll(id, { to: '2026-04-30' });
        await q('update classes set start_date = $2 where id = $1', [id, start]);
        await q('update enrollments set effective_from = $2 where id = $1', [kid.id, start]);
        on('2026-01-25');
        await mustReopen(id, '2026-05-31', [kid.id]);
        for (const month of ['2026-03', '2026-04']) {
          on(`${month}-01`);
          expect(await held(id, { periodMonth: month })).toBe(false);
          expect(await billed(kid.id, month)).toBe(3000);
          // 開完帳才排那個月的課；一直沒排的話第一堂變成 5 月，算班延期（#3529），是另一條
          await session(id, `${month}-04`);
        }
        on('2026-05-01');
        expect(await held(id, { periodMonth: '2026-05' })).toBe(true);
        expect(await billed(kid.id, '2026-05')).toBeUndefined();
        await session(id, '2026-05-06');
        expect(await billed(kid.id, '2026-05')).toBe(3000);
      },
    );

    it('連延兩次 4/30 → 5/31 → 6/30，課都還沒排：4 月照開，5、6 月都先不開', async () => {
      const id = await klass('連延兩次', '2026-04-30');
      const kid = await enroll(id);
      on('2026-01-25');
      await mustReopen(id, '2026-05-31', [kid.id]);
      await mustReopen(id, '2026-06-30', [kid.id]);
      on('2026-04-01');
      expect(await billed(kid.id, '2026-04')).toBe(3000);
      for (const month of ['2026-05', '2026-06']) {
        on(`${month}-01`);
        expect(await held(id, { periodMonth: month })).toBe(true);
        expect(await billed(kid.id, month)).toBeUndefined();
      }
    });

    it('結束日剛好是 5/1、延到 5/31，課還沒排：5 月本來就要收，照開', async () => {
      const id = await klass('結束在 1 號', '2026-05-01');
      const kid = await enroll(id);
      on('2026-01-25');
      await mustReopen(id, '2026-05-31', [kid.id]);
      on('2026-05-01');
      expect(await billed(kid.id, '2026-05')).toBe(3000);
    });

    it('班到 6/30、提前收到 1/15、恢復到 2/28，2 月沒排課：看當時收到哪天（1/15），先不開', async () => {
      const id = await klass('提前收過', '2026-06-30');
      const kid = await enroll(id);
      await end(id, '2026-01-15', '2026-01-15');
      on('2026-01-25');
      await mustReopen(id, '2026-02-28', [kid.id]);
      on('2026-02-01');
      expect(await held(id, { periodMonth: '2026-02' })).toBe(true);
      expect(await billed(kid.id, '2026-02')).toBeUndefined();
    });

    it('沒設結束日、1/15 停用、結束日又被清掉，3/10 恢復，3 月沒排課：看 1/15 收的那筆，先不開', async () => {
      const id = await klass('停用後清掉結束日', null);
      const kid = await enroll(id);
      on('2026-01-15');
      const ended = await send('POST', `/api/classes/${id}/end`, { deactivate: true });
      expect(ended.status).toBe(200);
      // 路由已經清不掉了（要走恢復），直接改資料庫：開帳那句不能只看班現在的結束日
      await q('update classes set end_date = null where id = $1', [id]);
      on('2026-03-10');
      await mustReopen(id, null, [kid.id]);
      expect(await held(id, { periodMonth: '2026-03' })).toBe(true);
      expect(await billed(kid.id, '2026-03')).toBeUndefined();
    });

    /** 收班時會被取消、恢復時沒排回的 */
    const MAR = ['2026-03-04', '2026-03-11', '2026-03-18', '2026-03-25'];

    it('3/2 收、3/10 恢復，3 月的課都沒排回：中間真的停過，3 月先不開，排了才開（扣掉 7 天）', async () => {
      const id = await klass('當月停過', '2026-06-30');
      for (const day of MAR) await session(id, day);
      const kid = await enroll(id);
      await end(id, '2026-03-02', '2026-03-02');
      on('2026-03-10');
      await mustReopen(id, '2026-06-30', [kid.id]);
      expect(await held(id, { periodMonth: '2026-03' })).toBe(true);
      expect(await billed(kid.id, '2026-03')).toBeUndefined();
      await session(id, '2026-03-12');
      expect(await held(id, { periodMonth: '2026-03' })).toBe(false);
      // 3/3–3/9 停的 7 天不收：3000 × 24 ÷ 31
      expect(await billed(kid.id, '2026-03')).toBe(2323);
    });

    it('3/2 收、4/10 才恢復，課都沒排回：3 月只上到 3/2、不用等排課，照開；4 月先不開', async () => {
      const id = await klass('隔月才恢復', '2026-06-30');
      for (const day of MAR) await session(id, day);
      const kid = await enroll(id);
      await end(id, '2026-03-02', '2026-03-02');
      on('2026-04-10');
      await mustReopen(id, '2026-06-30', [kid.id]);
      expect(await held(id, { periodMonth: '2026-03' })).toBe(false);
      // 3/1、3/2 兩天：3000 × 2 ÷ 31
      expect(await billed(kid.id, '2026-03')).toBe(194);
      expect(await held(id, { periodMonth: '2026-04' })).toBe(true);
      expect(await billed(kid.id, '2026-04')).toBeUndefined();
    });

    it('6/30 的班先設成 1/31 結束、1/20 又延到 2/28（沒真的停過），2 月沒排課：看 1/31，先不開', async () => {
      const id = await klass('還沒結束就反悔', '2026-06-30');
      const kid = await enroll(id);
      await end(id, '2026-01-10', '2026-01-31');
      on('2026-01-20');
      await mustReopen(id, '2026-02-28', [kid.id]);
      on('2026-02-01');
      expect(await held(id, { periodMonth: '2026-02' })).toBe(true);
      expect(await billed(kid.id, '2026-02')).toBeUndefined();
    });

    // 整個月都在停，本來就沒有學費；列進等排課會一直掛著
    it.each(['days', 'sessions'])(
      '原定 4/30、3/2 收、5/5 才恢復到 5/31，課都沒排回：4 月整月停著，不開學費、也不列等排課（%s）',
      async (basis) => {
        await q('update organizations set proration_basis = $2 where id = $1', [ctx.orgId, basis]);
        try {
          const id = await klass(`過了原定那天才恢復 ${basis}`, '2026-04-30');
          for (const day of MAR) await session(id, day);
          const kid = await enroll(id);
          await end(id, '2026-03-02', '2026-03-02');
          on('2026-05-05');
          await mustReopen(id, '2026-05-31', [kid.id]);
          expect(await held(id, { periodMonth: '2026-04' })).toBe(false);
          expect(await billed(kid.id, '2026-04')).toBeUndefined();
        } finally {
          await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
        }
      },
    );

    // 這期不是「沒課」，照開；預覽行與補收提醒在提醒那張，#3469
    it.each([
      ['按天', 'days', 2323], // 扣 3/3–3/9：3000 × 24 ÷ 31
      ['按堂', 'sessions', 600], // 5 堂算 1 堂：3000 × 1 ÷ 5
    ])('3/1 上過一堂、3/2 收、3/10 恢復、其他沒排回，%s：照開', async (name, basis, amount) => {
      const id = await klass(`上過一堂 ${name}`, '2026-06-30');
      for (const day of ['2026-03-01', ...MAR]) await session(id, day);
      const kid = await enroll(id);
      await end(id, '2026-03-02', '2026-03-02');
      on('2026-03-10');
      await mustReopen(id, '2026-06-30', [kid.id]);
      await q('update organizations set proration_basis = $2 where id = $1', [ctx.orgId, basis]);
      try {
        expect(await held(id, { periodMonth: '2026-03' })).toBe(false);
        expect(await billed(kid.id, '2026-03')).toBe(amount);
      } finally {
        await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
      }
    });

    it('期繳、4/30 延到 6/30，課都還沒排：含 4 月的那期照開，整期在 5/1 之後的先不開', async () => {
      const id = await klass('期繳延長', '2026-04-30');
      const calendar = await one('insert into billing_calendars (org_id, name) values ($1, $2)', [
        ctx.orgId,
        '期',
      ]);
      const term = await one(
        `insert into fee_templates (org_id, calendar_id, name, billing_mode, amount)
         values ($1, $2, '期', 'period', 6000)`,
        [ctx.orgId, calendar],
      );
      const period = (name: string, from: string, to: string) =>
        one(
          `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
           values ($1, $2, $3, $4, $5)`,
          [ctx.orgId, calendar, name, from, to],
        );
      const across = await period('三四五月', '2026-03-01', '2026-05-04');
      const after = await period('五六月', '2026-05-05', '2026-06-30');
      const kid = await enroll(id);
      await q(
        `update enrollments set billing_mode = 'period', fee_template_id = $2, agreed_amount = null
          where id = $1`,
        [kid.id, term],
      );
      on('2026-01-25');
      await mustReopen(id, '2026-06-30', [kid.id]);
      const opened = async (billingPeriodId: string) => {
        const res = await send('POST', '/api/billing-runs', { billingPeriodId });
        expect(res.status).toBeLessThan(300);
        return (
          await q<{ amount: number }>(
            `select amount::int as amount from invoice_items
              where enrollment_id = $1 and billing_period_id = $2`,
            [kid.id, billingPeriodId],
          )
        ).map((r) => r.amount);
      };
      on('2026-03-01');
      expect(await held(id, { billingPeriodId: across })).toBe(false);
      expect(await opened(across)).toEqual([6000]);
      on('2026-05-05');
      expect(await held(id, { billingPeriodId: after })).toBe(true);
      expect(await opened(after)).toEqual([]);
    });

    it('按天：1/15 收、1/25 恢復，1 月收 22÷31＝2,129', async () => {
      const id = await klass('一月', null);
      for (const day of JAN) await session(id, day);
      const kid = await enroll(id);
      await end(id, '2026-01-15', '2026-01-15');
      on('2026-01-25');
      const back = (await backable(id, null)).map((s) => s.sessionId);
      await mustReopen(id, null, [kid.id], { sessionIds: back });
      expect(await billed(kid.id, '2026-01')).toBe(2129);
    });

    it('按天：1/30 自然結束、2/10 恢復，2 月收 19÷28＝2,036', async () => {
      const id = await klass('二月', '2026-01-30');
      for (const day of JAN) await session(id, day);
      const kid = await enroll(id);
      await endFinishedClasses(pool!, '2026-01-31', [ctx.orgId]);
      on('2026-02-10');
      await mustReopen(id, '2026-02-28', [kid.id]);
      for (const day of FEB.filter((d) => d > '2026-02-10')) await session(id, day);
      expect(await billed(kid.id, '2026-02')).toBe(2036);
    });
  });

  // ── 通知 ────────────────────────────────────────────────
  describe('通知家長', () => {
    it('排回停掉的課：送「不通知」也照發一則（R46），寫繼續上到 2/28、也寫恢復上課；沒勾回來的沒有', async () => {
      const id = await klass('通知恢復', '2026-06-30');
      for (const day of [...JAN, ...FEB]) await session(id, day);
      const [come, stay] = [await enroll(id, { name: '小華' }), await enroll(id, { name: '小美' })];
      await end(id, '2026-01-15', '2026-01-15');
      await parentOf(come.student);
      await parentOf(stay.student);
      on('2026-02-01');
      const back = (await backable(id, '2026-02-28')).map((s) => s.sessionId);
      await mustReopen(id, '2026-02-28', [come.id], { sessionIds: back, notifyParents: false });
      const all = (await notes()).join('\n');
      expect(all).toContain('繼續上到 2/28');
      expect(all).toContain('小華 通知恢復繼續上到 2/28，2/2 起恢復上課，哪幾天請看課表');
      expect(all).not.toContain('小美');
    });

    it.each([
      [false, 0],
      [true, 1],
    ])('只延日期、notifyParents＝%s：%i 則', async (notifyParents, count) => {
      const id = await klass(`只延 ${notifyParents}`, '2026-01-31');
      const kid = await enroll(id);
      await parentOf(kid.student);
      on('2026-01-20');
      await mustReopen(id, '2026-02-28', [kid.id], { notifyParents });
      expect(await notes()).toHaveLength(count);
    });

    it.each([
      ['全部排回、5 堂', 5, '小華 五堂繼續上到 2/28，2/2、2/4、2/9、2/11、2/16 恢復上課'],
      // 2/2 沒排回：從排回的最早那天寫起，不逐日列
      ['有一堂沒排回', 4, '小華 四堂繼續上到 2/28，2/4 起恢復上課，哪幾天請看課表'],
    ])('5 堂以內：%s', async (_, count, body) => {
      const id = await klass(count === 5 ? '五堂' : '四堂', '2026-06-30');
      for (const day of FEB.slice(0, 5)) await session(id, day);
      const kid = await enroll(id, { name: '小華' });
      await end(id, '2026-01-15', '2026-01-15');
      await parentOf(kid.student);
      on('2026-01-20');
      const back = (await backable(id, '2026-02-28')).map((s) => s.sessionId).slice(-count);
      await mustReopen(id, '2026-02-28', [kid.id], { sessionIds: back });
      expect(await notes()).toEqual([`${count === 5 ? '五堂' : '四堂'}繼續上到 2/28 ${body}`]);
    });

    it('停掉的跟補建的混著排回：從最早那天寫起（含補建的），不寫堂數', async () => {
      const id = await klass('混著', '2026-06-30');
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, effective_from, effective_to)
         values ($1, 1, '18:00', '20:00', '2025-09-01', '2026-06-30')`,
        [id],
      );
      const kid = await enroll(id, { name: '小華' });
      for (const day of ['2026-01-12', '2026-01-19']) await session(id, day);
      await end(id, '2026-01-15', '2026-01-15');
      await parentOf(kid.student);
      on('2026-01-16');
      const list = await backable(id, '2026-02-02');
      expect(list.map((s) => [s.date, s.unscheduled])).toEqual([
        ['2026-01-19', false],
        ['2026-01-26', true],
      ]);
      await mustReopen(id, '2026-02-02', [kid.id], { sessionIds: list.map((s) => s.sessionId) });
      expect((await notes()).join()).toContain(
        '小華 混著繼續上到 2/2，1/19 起恢復上課，哪幾天請看課表',
      );
    });

    it.each([
      ['帳號啟用', true, 1],
      ['帳號停用', false, 0],
    ])('學生本人（%s）：%s → %i 則，內文不寫名字，通知人數一起算', async (_, active, count) => {
      const id = await klass(`學生本人 ${count}`, '2026-06-30');
      await session(id, '2026-02-02');
      const kid = await enroll(id, { name: '小華' });
      await end(id, '2026-01-15', '2026-01-15');
      await q('update students set user_id = $2, account_active = $3 where id = $1', [
        kid.student,
        fx.parentUser,
        active,
      ]);
      on('2026-01-20');
      const back = (await backable(id, '2026-02-28')).map((s) => s.sessionId);
      await mustReopen(id, '2026-02-28', [kid.id], { sessionIds: back });
      const got = await q(
        `select payload->>'body' as body from notifications
          where org_id = $1 and role = 'student' and dedupe_key like '%reopen%'`,
        [ctx.orgId],
      );
      expect(got).toEqual(count ? [{ body: '學生本人 1繼續上到 2/28，2/2 恢復上課' }] : []);
      expect(
        await q(
          `select x.notified_count as n from schedule_changes x join sessions s on s.id = x.session_id
            where s.class_id = $1 and x.change_type = 'uncancel'`,
          [id],
        ),
      ).toEqual([{ n: count }]);
    });

    it('只排回收班時補建的課：一則「繼續上到」，沒有「恢復上課」', async () => {
      const id = await klass('補建', '2026-06-30');
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, effective_from, effective_to)
         values ($1, 1, '18:00', '20:00', '2025-09-01', '2026-06-30')`,
        [id],
      );
      const kid = await enroll(id);
      for (const day of ['2026-01-05', '2026-01-12']) await session(id, day);
      await end(id, '2026-01-15', '2026-01-15');
      await parentOf(kid.student);
      on('2026-01-16');
      const list = await backable(id, '2026-02-28');
      expect(list.length).toBeGreaterThan(0);
      expect(list.every((s) => s.unscheduled)).toBe(true);
      await mustReopen(id, '2026-02-28', [kid.id], { sessionIds: list.map((s) => s.sessionId) });
      const got = await notes();
      expect(got).toHaveLength(1);
      expect(got[0]).toContain('繼續上到 2/28');
      expect(got[0]).not.toContain('恢復上課');
      // 沒有課務異動紀錄，之後改固定時段換得掉；時段跟著班延
      expect(
        await q(
          `select (select count(*)::int from schedule_changes x join sessions s on s.id = x.session_id
                    where s.class_id = $1 and s.class_end_run_id is null and s.session_date >= '2026-01-16') as changes,
                  (select effective_to::text from schedules where class_id = $1) as slot`,
          [id],
        ),
      ).toEqual([{ changes: 0, slot: '2026-02-28' }]);
    });

    it('排回有名單的補課：名單上沒勾回來的收到，勾到但不在名單上的沒收到', async () => {
      const id = await klass('補課名單', '2026-06-30');
      const [listed, picked] = [
        await enroll(id, { name: '名單上' }),
        await enroll(id, { name: '不在名單' }),
      ];
      const slot = await session(id, '2026-02-07', { attendees: [listed.student] });
      await end(id, '2026-01-15', '2026-01-15');
      await parentOf(listed.student);
      await parentOf(picked.student);
      on('2026-02-01');
      await mustReopen(id, '2026-02-28', [picked.id], { sessionIds: [slot] });
      const about = (await notes()).filter((n) => n.includes('2/7'));
      expect(about.join()).toContain('名單上');
      expect(about.join()).not.toContain('不在名單');
    });

    it('沒有人勾、送「不通知」：排回有名單的補課照樣通知名單上的；沒名單的不發', async () => {
      const id = await klass('只有名單', '2026-06-30');
      const listed = await enroll(id, { name: '名單上' });
      const slot = await session(id, '2026-02-07', { attendees: [listed.student] });
      const plain = await session(id, '2026-02-09');
      await end(id, '2026-01-15', '2026-01-15');
      await parentOf(listed.student);
      on('2026-02-01');
      expect((await backable(id, '2026-02-28')).map((s) => [s.sessionId, s.listed])).toEqual([
        [slot, true],
        [plain, false],
      ]);
      await mustReopen(id, '2026-02-28', [], { sessionIds: [slot, plain], notifyParents: false });
      const got = await notes();
      expect(got).toHaveLength(1);
      expect(got[0]).toContain('2/7');
    });

    it('沒有人勾、只延日期：送「要通知」也沒有人收到', async () => {
      const id = await klass('沒人勾', '2026-01-31');
      await parentOf((await enroll(id)).student);
      on('2026-01-20');
      await mustReopen(id, '2026-02-28', [], { notifyParents: true });
      expect(await notes()).toEqual([]);
    });

    it('預定 2/10 退班、班從 2/20 延到 2/28：他的日期沒變，不發', async () => {
      const id = await klass('沒變', '2026-02-20');
      const kid = await enroll(id, { to: '2026-02-10' });
      await parentOf(kid.student);
      on('2026-01-20');
      await mustReopen(id, '2026-02-28', [kid.id], { notifyParents: true });
      expect(await notes()).toEqual([]);
    });

    it.each([
      ['有課排回：只列 2/10 以前的', ['02', '04', '09', '11', '16'], '，2/2、2/4、2/9 恢復上課'],
      ['他那天以前沒有課排回：不寫恢復上課', ['23'], ''],
    ])('預定 2/10 退班、班恢復到 2/28，寫上到 2/10；%s', async (_, days, back) => {
      const id = await klass(`到十號 ${days.length}`, '2026-06-30');
      for (const d of days) await session(id, `2026-02-${d}`);
      const kid = await enroll(id, { name: '小明', to: '2026-02-10' });
      await end(id, '2026-01-15', '2026-01-15');
      await parentOf(kid.student);
      on('2026-01-20');
      const all = (await backable(id, '2026-02-28')).map((s) => s.sessionId);
      await mustReopen(id, '2026-02-28', [kid.id], { sessionIds: all });
      const title = `到十號 ${days.length}繼續上到 2/10`;
      expect(await notes()).toEqual([`${title} 小明 ${title}${back}`]);
    });

    it('兄弟同班、日期不同：同一則裡一人一句', async () => {
      const id = await klass('兄弟', '2026-06-30');
      for (const day of ['2026-02-09', '2026-02-16']) await session(id, day);
      const older = await enroll(id, { name: '甲', to: '2026-02-10' });
      const younger = await enroll(id, { name: '乙' });
      await end(id, '2026-01-15', '2026-01-15');
      for (const k of [older, younger]) await parentOf(k.student);
      on('2026-01-20');
      const all = (await backable(id, '2026-02-28')).map((s) => s.sessionId);
      await mustReopen(id, '2026-02-28', [older.id, younger.id], { sessionIds: all });
      const got = await notes();
      expect(got).toHaveLength(1);
      expect(got[0]).toContain('兄弟上課日期有變動 ');
      expect(got[0]).toContain('甲 兄弟繼續上到 2/10，2/9 恢復上課');
      expect(got[0]).toContain('乙 兄弟繼續上到 2/28，2/9、2/16 恢復上課');
    });
  });

  // ── 擋下來的 ────────────────────────────────────────────
  describe('編輯班級改晚、清空結束日（舊路）', () => {
    const put = (id: string, body: object) => send('PUT', `/api/classes/${id}`, body);
    /** 還沒開課的班：3/1 開課、上到 4/30，一段週一的時段到 4/30 */
    const upcoming = async (name: string) => {
      const id = await klass(name, '2026-04-30');
      await q("update classes set start_date = '2026-03-01' where id = $1", [id]);
      await q(
        `insert into schedules (class_id, weekday, start_time, end_time, effective_from, effective_to)
         values ($1, 1, '18:00', '20:00', '2026-03-01', '2026-04-30')`,
        [id],
      );
      return id;
    };
    const datesOf = (id: string) =>
      q(
        `select c.end_date::text as class_end,
                (select s.effective_to::text from schedules s where s.class_id = c.id) as slot_end
           from classes c where c.id = $1`,
        [id],
      );

    it('課程停用、還沒開課沒人報名：清空結束日擋下、日期沒動；改晚可以', async () => {
      const id = await upcoming('課程停用的空班');
      on('2026-01-20');
      const was = await datesOf(id);
      await q('update courses set is_active = false where id = $1', [fx.course]);
      try {
        expect(await put(id, { endDate: null })).toMatchObject({
          status: 400,
          body: { code: 'END_DATE_REQUIRED' },
        });
        expect(await datesOf(id)).toEqual(was);
        expect((await put(id, { endDate: '2026-05-31' })).status).toBe(200);
        expect(await datesOf(id)).toEqual([{ class_end: '2026-05-31', slot_end: '2026-05-31' }]);
      } finally {
        await q('update courses set is_active = true where id = $1', [fx.course]);
      }
    });

    it.each([['2026-05-31'], [null]])(
      '已開課的改到 %s：409，班名、日期、報名都沒動',
      async (endDate) => {
        const id = await klass(`開課了 ${endDate}`, '2026-01-30');
        await enroll(id, { to: '2026-01-30' });
        on('2026-01-20');
        const was = await everything(id);
        expect(await put(id, { name: '改名', endDate })).toMatchObject({
          status: 409,
          body: { code: 'CLASS_REOPEN_REQUIRED' },
        });
        expect(await everything(id)).toEqual(was);
      },
    );

    it.each(['active', 'pending_payment', 'suspended'])(
      '還沒開課、有人報名（%s）：409，寫有人報名',
      async (status) => {
        const id = await upcoming(`有人 ${status}`);
        await enroll(id, { status, to: '2026-04-30' });
        on('2026-01-20');
        const was = await everything(id);
        expect(await put(id, { name: '改名', endDate: '2026-05-31' })).toMatchObject({
          status: 409,
          body: {
            code: 'CLASS_REOPEN_REQUIRED',
            error: '這班已經有人報名，改結束日要先確認誰跟著延',
          },
        });
        expect(await everything(id)).toEqual(was);
      },
    );

    it.each([['2026-05-31'], [null]])(
      '還沒開課、沒人報名（含已取消、自己退班的）：直接改到 %s，時段一起延',
      async (endDate) => {
        const id = await upcoming(`沒人 ${endDate}`);
        await enroll(id, { status: 'void' });
        await enroll(id, { status: 'withdrawal', to: '2026-01-10' });
        on('2026-01-20');
        expect((await put(id, { name: `沒人改名 ${endDate}`, endDate })).status).toBe(200);
        expect(await datesOf(id)).toEqual([{ class_end: endDate, slot_end: endDate }]);
      },
    );

    it.each(['2026-05-31', null])(
      '改到 %s 時別的欄位沒存成（名稱跟別班重複）：結束日已經改了，改好名稱再存一次就過、記得是誰改的',
      async (endDate) => {
        const id = await upcoming(`沒存成 ${endDate}`);
        await upcoming(`撞名 ${endDate}`);
        on('2026-01-20');
        const failed = await put(id, { name: `撞名 ${endDate}`, endDate });
        expect(failed.status).toBeGreaterThanOrEqual(400);
        expect((await put(id, { name: `改好 ${endDate}`, endDate })).status).toBe(200);
        expect(await datesOf(id)).toEqual([{ class_end: endDate, slot_end: endDate }]);
        expect(await q('select name, updated_by from classes where id = $1', [id])).toEqual([
          { name: `改好 ${endDate}`, updated_by: ctx.userId },
        ]);
      },
    );

    it('還沒開課就收過班的：退班的人留著快照、沒人的有收班紀錄，都 409', async () => {
      const withKid = await upcoming('收過有人');
      await enroll(withKid);
      const empty = await upcoming('收過沒人');
      for (const id of [withKid, empty]) await end(id, '2026-01-20', '2026-03-31');
      await q("update enrollments set status = 'withdrawal' where class_id = $1", [withKid]);
      for (const id of [withKid, empty])
        expect((await put(id, { endDate: '2026-04-30' })).status).toBe(409);
      expect((await put(withKid, { endDate: '2026-04-30' })).body['error']).toContain('有人報名');
      // 只看還沒恢復的收班紀錄：恢復過、還是沒人的，之後直接改
      await mustReopen(empty, '2026-04-30', []);
      expect((await put(empty, { endDate: '2026-05-31' })).status).toBe(200);
    });

    it.each(['2026-05-31', null])(
      '只恢復到一半的（5/15），再改到 %s：後面還有收班取消的課，409；視窗列得出來',
      async (to) => {
        const id = await upcoming(`一半 ${to}`);
        await q("update classes set end_date = '2026-05-31' where id = $1", [id]);
        for (const day of ['2026-05-04', '2026-05-18', '2026-05-25']) await session(id, day);
        await end(id, '2026-01-20', '2026-04-30');
        const half = (await backable(id, '2026-05-15')).map((s) => s.sessionId);
        await mustReopen(id, '2026-05-15', [], { sessionIds: half });
        // 還沒碰到那幾堂的可以直接改
        expect((await put(id, { endDate: '2026-05-16' })).status).toBe(200);
        expect(await put(id, { endDate: to })).toMatchObject({
          status: 409,
          body: { code: 'CLASS_REOPEN_REQUIRED' },
        });
        expect((await backable(id, to)).map((s) => s.date)).toEqual(
          expect.arrayContaining(['2026-05-18', '2026-05-25']),
        );
      },
    );

    it('停用的班：改晚、送 isActive:true 都 409，還是停用', async () => {
      const id = await upcoming('停用的');
      on('2026-01-20');
      await q('update classes set is_active = false where id = $1', [id]);
      for (const body of [{ endDate: '2026-05-31' }, { isActive: true }])
        expect(await put(id, body)).toMatchObject({
          status: 409,
          body: { code: 'CLASS_REOPEN_REQUIRED' },
        });
      expect(await q('select is_active from classes where id = $1', [id])).toEqual([
        { is_active: false },
      ]);
    });

    it('剛好有人報進來：等他做完，409，日期沒變', async () => {
      const id = await upcoming('同時報名');
      on('2026-01-20');
      const other = await pool!.connect();
      try {
        await other.query('begin');
        await other.query('select 1 from classes where id = $1 for update', [id]);
        const saving = put(id, { endDate: '2026-05-31' });
        await new Promise((r) => setTimeout(r, 500));
        const kid = await one(
          "insert into students (org_id, name, grade) values ($1, '小明', 'J2')",
          [ctx.orgId],
        );
        await other.query(
          `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount,
                                    effective_from, effective_to)
           values ($1, $2, $3, 'active', 'monthly', 3000, '2026-03-01', '2026-04-30')`,
          [ctx.orgId, id, kid],
        );
        await other.query('commit');
        expect(await saving).toMatchObject({
          status: 409,
          body: { code: 'CLASS_REOPEN_REQUIRED' },
        });
      } finally {
        other.release();
      }
      expect(await datesOf(id)).toEqual([{ class_end: '2026-04-30', slot_end: '2026-04-30' }]);
    });

    it.each([
      ['2026-05-31', '只改日期上到 5/31（原本 4/30）'],
      [null, '不設日期不設結束日（原本 4/30）'],
    ])('還沒開課的走恢復改到 %s：預覽是 upcoming、先勾好；通知不寫「繼續」', async (to, title) => {
      const id = await upcoming(to ? '只改日期' : '不設日期');
      const kid = await enroll(id, { to: '2026-04-30', name: '小華' });
      await parentOf(kid.student);
      on('2026-01-20');
      expect(await preview(id, to)).toMatchObject({
        stage: 'upcoming',
        students: [{ selected: true }],
      });
      await mustReopen(id, to, [kid.id], { notifyParents: true });
      expect(await notes()).toEqual([`${title} 小華 ${title}`]);
      expect((await kidOf(kid.id)).to).toBe(to);
      expect(await datesOf(id)).toEqual([{ class_end: to, slot_end: to }]);
    });

    it('還沒開課、他的日期沒變、只有課排回：不寫「原本」', async () => {
      const id = await upcoming('排回沒變');
      await session(id, '2026-04-13');
      const kid = await enroll(id, { to: '2026-04-15', name: '小華' });
      await end(id, '2026-01-20', '2026-04-10');
      await mustReopen(id, '2026-04-30', [kid.id], { notifyParents: false });
      await parentOf(kid.student);
      const back = (await backable(id, '2026-05-31')).map((s) => s.sessionId);
      await mustReopen(id, '2026-05-31', [kid.id], { sessionIds: back });
      expect(await notes()).toEqual(['排回沒變上到 4/15 小華 排回沒變上到 4/15，4/13 恢復上課']);
    });

    it('預覽的狀態：停用、過了結束日是 ended；還在上（含最後一天）是 running', async () => {
      const id = await klass('狀態', '2026-01-30');
      const stage = async () =>
        ((await preview(id, '2026-05-31')) as unknown as { stage: string }).stage;
      on('2026-01-30');
      expect(await stage()).toBe('running');
      on('2026-01-31');
      expect(await stage()).toBe('ended');
      on('2026-01-20');
      await q('update classes set is_active = false where id = $1', [id]);
      expect(await stage()).toBe('ended');
    });
  });

  describe('擋下來', () => {
    it('沒有 manage_courses 403；別校的班進不去；別機構的班 404；都沒寫', async () => {
      const { id, kid } = await closed('權限');
      on('2026-01-16');
      const was = await everything(id);
      ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_courses');
      expect((await reopen(id, '2026-02-28', [kid.id])).status).toBe(403);
      ctx.permissions = ['manage_courses'];
      for (const scope of [[fx.other], []]) {
        ctx.campusScope = scope;
        expect([403, 404]).toContain((await reopen(id, '2026-02-28', [kid.id])).status);
        expect([403, 404]).toContain(
          (await send('GET', `/api/classes/${id}/reopen-preview?endDate=2026-02-28`)).status,
        );
      }
      ctx.campusScope = null;
      const mine = ctx.orgId;
      ctx.orgId = crypto.randomUUID();
      try {
        expect((await reopen(id, '2026-02-28', [kid.id])).status).toBe(404);
      } finally {
        ctx.orgId = mine;
      }
      expect(await everything(id)).toEqual(was);
    });

    it('新結束日不比現在的晚、早於今天：擋；課程停用、班已經結束：COURSE_INACTIVE', async () => {
      const { id, kid } = await closed('日期');
      on('2026-01-20');
      expect((await reopen(id, '2026-01-15', [kid.id])).status).toBe(400);
      expect((await reopen(id, '2026-01-18', [kid.id])).status).toBe(400);
      await q('update courses set is_active = false where id = $1', [fx.course]);
      try {
        expect(await reopen(id, '2026-02-28', [kid.id])).toMatchObject({
          status: 409,
          body: { code: 'COURSE_INACTIVE' },
        });
      } finally {
        await q('update courses set is_active = true where id = $1', [fx.course]);
      }
    });

    it('兩邊反著順序拿同兩堂：恢復上課照 id 順序等，不會互等', async () => {
      const { id } = await closed('鎖順序');
      const ids = (
        await q<{ id: string }>(
          "select id from sessions where class_id = $1 and status = 'cancelled' order by id limit 2",
          [id],
        )
      ).map((r) => r.id);
      await q("update classes set end_date = '2026-06-30' where id = $1", [id]);
      on('2026-01-16');
      const other = await pool!.connect();
      try {
        await other.query('begin');
        await other.query('select 1 from sessions where id = $1 for share', [ids[0]]);
        const pending = send('PATCH', '/api/sessions/batch-uncancel', {
          sessionIds: [...ids].reverse(),
          dryRun: false,
        });
        await new Promise((r) => setTimeout(r, 500));
        await other.query('select 1 from sessions where id = $1 for share', [ids[1]]);
        await other.query('commit');
        expect((await pending).status).toBe(200);
      } finally {
        await other.query('rollback');
        other.release();
      }
    });

    it('還是互等：409「有人正在處理」，不是 500；課沒變', async () => {
      const { id, kid } = await closed('互等');
      on('2026-01-16');
      const was = await everything(id);
      const real = pool!.connect.bind(pool);
      const spy = vi.spyOn(pool!, 'connect').mockImplementation((async (cb?: unknown) => {
        // `pool.query` 內部也走 connect（帶 callback），照原本的
        if (cb) return (real as (f: unknown) => unknown)(cb);
        const client = await real();
        const query = client.query.bind(client);
        client.query = (async (sql: unknown, ...rest: unknown[]) => {
          if (/update public\.sessions/i.test(String(sql))) {
            throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
          }
          return (query as (...a: unknown[]) => unknown)(sql, ...rest);
        }) as never;
        const release = client.release.bind(client);
        client.release = ((e?: Error) => {
          client.query = query as never;
          client.release = release;
          release(e);
        }) as never;
        return client;
      }) as never);
      try {
        const back = (
          await q<{ id: string }>(
            "select id from sessions where class_id = $1 and session_date = '2026-01-19'",
            [id],
          )
        )[0]!.id;
        for (const res of [
          await reopen(id, '2026-02-28', [kid.id], { sessionIds: [back] }),
          await send('PATCH', '/api/sessions/batch-uncancel', {
            sessionIds: [back],
            dryRun: false,
          }),
        ]) {
          expect(res).toMatchObject({
            status: 409,
            body: { error: '有人正在處理這幾堂課，請稍後再試' },
          });
        }
      } finally {
        spy.mockRestore();
      }
      expect(await everything(id)).toEqual(was);
    });
  });

  /** 財務在班結束名單決定：`waive` 少收多少，null＝照收 */
  async function decide(enrollmentId: string, waive: number | null) {
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const target = { orgId: ctx.orgId, enrollmentId, campusIds: null, today };
    const form = (await classSettleForm(pool!, target))!;
    expect(
      await decideClassSettle(pool!, {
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
      }),
    ).toMatchObject({ ok: true });
  }
});
