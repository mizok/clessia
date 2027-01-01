import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { saveDecisionsInTx, undecidedSessions } from '../lib/cancelled-unmade';
import { createChildDb } from '../lib/child-db';
import { endFinishedClasses } from '../lib/class-auto-end';
import { applyClassEnd } from '../lib/class-end';
import { reopenClass } from '../lib/class-reopen';
import { classSettleList } from '../lib/class-settle';
import { enqueueClassSettleNotices } from '../lib/class-settle-notice';
import { planSettlement, readEnrollment, readUnbilled } from '../lib/withdraw-settlement';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { packsLeft } from '../lib/session-pack-sql';
import {
  COVERS_SESSION_SQL,
  ENROLLED_ON_SESSION_SQL,
  ENROLLMENT_RANGE_COLUMNS,
  isOnSessionRoster,
  LEFT_WITH_CLASS_SQL,
  leftWithClass,
  toEnrollmentRange,
  type EnrollmentRangeRow,
} from '../lib/session-roster';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { CLASS_END_CASES, endAfterClose } from '../test-utils/class-end-cases';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **#3471 第 3 張 3a：班結束之後的課，名單、堂數、錢、通知都認「勾了誰」**，對真的本機 DB 跑。
 * 範圍與定案：https://github.com/mizok/clessia/issues/3471#issuecomment-8253358732
 *
 * 班每週二，1 月 4 堂：1/6、13、20、27，1/30 結束；1/27 那堂調到 2/3，名單直接寫進 `attendee_ids`。
 * 班結束走真的收班程式；班重開照 #3693 的做法直接寫（它還沒進 main）。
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

const ctx = { orgId: '', admin: '' };
const client = () =>
  createServiceClientFromEnv({ SUPABASE_URL: URL!, SUPABASE_SECRET_KEY: KEY! } as never);

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const supabase = client();
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      const authPool = {
        query: pool!.query.bind(pool),
        connect: pool!.connect.bind(pool),
        end: async () => undefined,
      };
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.admin);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase, null, ctx.orgId, authPool as never));
      set('campusScope', null);
      set('auth', { pool: authPool });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const END = '2026-01-30';
const MADE = '2026-02-03';
const JAN = ['2026-01-06', '2026-01-13', '2026-01-20', '2026-01-27'];

run('#3471 班結束之後的課認名單', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (text: string, values: unknown[]) =>
    (await q<{ id: string }>(`${text} returning id`, values))[0]!.id;
  const fx = { course: '' };
  const post = async (path: string, body: unknown) => {
    const res = await app.request(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  interface Kid {
    readonly id: string;
    readonly student: string;
  }
  const newStudent = (name: string) =>
    one("insert into students (org_id, name, grade) values ($1, $2, 'J1')", [ctx.orgId, name]);
  const enroll = async (
    klass: string,
    over: {
      to?: string | null;
      mode?: string;
      student?: string;
      from?: string;
      status?: string;
    } = {},
  ): Promise<Kid> => {
    const student = over.student ?? (await newStudent('學生'));
    const id = await one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount,
                                effective_from, effective_to)
       values ($1, $2, $3, $4, $5, 2000, $6, $7)`,
      [
        ctx.orgId,
        klass,
        student,
        over.status ?? 'active',
        over.mode ?? 'monthly',
        over.from ?? '2026-01-01',
        over.to ?? null,
      ],
    );
    return { id, student };
  };
  const session = async (klass: string, date: string, list: string[] | null = null, hour = 18) => {
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       select $1, 'session', '課', $2, $4::time, $5::time, campus_id from classes where id = $3`,
      [ctx.orgId, date, klass, `${hour}:00`, `${hour + 1}:00`],
    );
    return one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status,
                             assignment_status, event_id, attendee_ids)
       values ($1, $2, $3, $6, $7, 'scheduled', 'unassigned', $4, $5)`,
      [ctx.orgId, klass, date, event, list, `${hour}:00`, `${hour + 1}:00`],
    );
  };
  const move = async (id: string, from: string, to: string, list: string[] | null) => {
    await q('update sessions set session_date = $2, attendee_ids = $3 where id = $1', [
      id,
      to,
      list,
    ]);
    await q(
      `insert into schedule_changes (org_id, session_id, change_type, operation_source, original_session_date)
       values ($1, $2, 'reschedule', 'single', $3)`,
      [ctx.orgId, id, from],
    );
  };
  const newClass = async (end: string | null = END) => {
    const name = crypto.randomUUID().slice(0, 8);
    const campus = await one('insert into campuses (org_id, name) values ($1, $2)', [
      ctx.orgId,
      name,
    ]);
    const klass = await one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       values ($1, $2, $3, $4, '2026-01-01', $5)`,
      [ctx.orgId, campus, fx.course, name, end],
    );
    return { campus, klass };
  };
  /** 一班一個分校、1 月四堂 */
  const january = async () => {
    const c = await newClass();
    const ids: string[] = [];
    for (const d of JAN) ids.push(await session(c.klass, d));
    return { ...c, ids, last: ids[3]! };
  };
  const bill = async (kid: Kid, month = '2026-01-01', amount = 2000) => {
    const inv = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, created_at)
       select $1, c.campus_id, $2, '2026-01-02', '2026-01-02T00:00:00+08:00'
         from enrollments e join classes c on c.id = e.class_id where e.id = $3`,
      [ctx.orgId, kid.student, kid.id],
    );
    await q(
      `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month)
       values ($1, $2, 'tuition', $3, $4)`,
      [inv, kid.id, amount, month],
    );
    await q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, 'payment', $3, '2026-01-02', 'cash', $4)`,
      [ctx.orgId, inv, amount, ctx.admin],
    );
    return inv;
  };
  const autoEnd = () => endFinishedClasses(pool!, '2026-01-31', [ctx.orgId]);
  /** 提早收班：在 `endDate` 那天收 */
  const endEarly = (klass: string, endDate: string) =>
    withTx(pool!, (db) =>
      applyClassEnd(db, {
        orgId: ctx.orgId,
        classId: klass,
        endDate,
        today: endDate,
        now: '21:00',
        deactivate: false,
        userId: ctx.admin,
        reason: '班級提前結束',
        batchId: crypto.randomUUID(),
        actorName: null,
      }),
    );
  /** 班恢復到 `end`，沒有人勾回來（快照留著） */
  const extend = async (klass: string, end = '2026-02-28') => {
    await q('update classes set end_date = $2 where id = $1', [klass, end]);
    await q('update class_end_runs set reopened_at = now() where class_id = $1', [klass]);
  };
  const mark = (id: string, kid: Kid, status: string) =>
    q(
      `insert into attendance_records (org_id, event_id, student_id, status)
       select $1, event_id, $2, $3 from sessions where id = $4`,
      [ctx.orgId, kid.student, status, id],
    );
  /** 這堂的名單上有誰（報名 id）：SQL 版與 JS 版（報名走 PostgREST）要一樣 */
  const rosterOf = async (id: string) => {
    const [s] = await q<{ class_id: string; date: string; list: string[] | null }>(
      'select class_id, session_date::text as date, attendee_ids as list from sessions where id = $1',
      [id],
    );
    const bySql = await q<{ id: string }>(
      `select e.id from enrollments e join sessions s on s.id = $1 and s.class_id = e.class_id
        where ${ENROLLED_ON_SESSION_SQL}`,
      [id],
    );
    const { data, error } = await client()
      .from('enrollments')
      .select(`id, student_id, ${ENROLLMENT_RANGE_COLUMNS}`)
      .eq('class_id', s!.class_id);
    expect(error).toBeNull();
    const slot = { date: s!.date, startTime: '18:00', endTime: '20:00', attendeeIds: s!.list };
    const byJs = (
      data as unknown as Array<EnrollmentRangeRow & { id: string; student_id: string }>
    ).filter((e) => isOnSessionRoster(toEnrollmentRange(e), e.student_id, slot));
    const sql = bySql.map((r) => r.id).sort();
    expect(byJs.map((r) => r.id).sort(), 'JS 版跟 SQL 版不一樣').toEqual(sql);
    return sql;
  };
  /** 停課沒補課那張名單（這班、這人） */
  const unmade = async (klass: string, kid: Kid) =>
    (await undecidedSessions(pool!, { orgId: ctx.orgId, classIds: [klass] }))
      .filter((s) => s.enrollmentId === kid.id)
      .map((s) => s.sessionId);
  /** 班結束後處理的名單（這班、這人） */
  const settle = async (klass: string, kid: Kid, today: string) =>
    (
      await classSettleList(pool!, { orgId: ctx.orgId, campusIds: null, classId: klass, today })
    ).find((r) => r.enrollmentId === kid.id);
  const missed = async (klass: string, kid: Kid, today: string) =>
    (await settle(klass, kid, today))?.invoices.flatMap((i) => i.missed) ?? [];

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.admin = admin!.user_id;
    ctx.orgId = await one(
      "insert into organizations (name) values ('#3471 契約：班結束後的名單')",
      [],
    );
    const campus = await one("insert into campuses (org_id, name) values ($1, '課程校')", [
      ctx.orgId,
    ]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, campus, subject],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    const db = await pool!.connect();
    try {
      await db.query('begin');
      await db.query("set local session_replication_role = 'replica'");
      await db.query(
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        [ctx.orgId],
      );
      for (const t of [
        'session_waivers',
        'refund_actions',
        'payment_records',
        'invoices',
        'meal_records',
        'daily_checkins',
        'checkin_cards',
        'attendance_records',
        'session_packs',
        'leave_requests',
        'schedule_changes',
        'sessions',
        'events',
        'enrollment_withdrawal_plans',
        'enrollment_end_snapshots',
        'enrollment_pauses',
        'class_end_runs',
        'enrollments',
        'fee_templates',
        'billing_periods',
        'billing_calendars',
        'notifications',
        'students',
        'classes',
        'courses',
        'subjects',
        'staff',
        'campuses',
        'audit_logs',
      ]) {
        await db.query(`delete from ${t} where org_id = $1`, [ctx.orgId]);
      }
      await db.query('delete from organizations where id = $1', [ctx.orgId]);
      await db.query('commit');
    } finally {
      db.release();
    }
  }, 120_000);

  describe('他是不是跟著班結束：JS 與 SQL 同一組例子', () => {
    describe.each(['已改成退班', '班重開、沒勾回來，仍在籍', '班還沒結束就先排好'] as const)(
      '%s',
      (kind) => {
        it.each(CLASS_END_CASES)('$name', async ({ own, classBefore, date, counts }) => {
          const planned = kind === '班還沒結束就先排好';
          const { klass } = await newClass(planned ? classBefore : END);
          const to = planned ? own : endAfterClose(own);
          const kid = await enroll(klass, {
            to,
            status: kind === '已改成退班' ? 'withdrawal' : 'active',
          });
          if (!planned) {
            const runId = await one(
              `insert into class_end_runs (org_id, class_id, end_date, class_end_date_before, batch_id)
               values ($1, $2, $3, $4, gen_random_uuid())`,
              [ctx.orgId, klass, END, classBefore],
            );
            await q(
              `insert into enrollment_end_snapshots (org_id, run_id, enrollment_id, status, effective_to)
               values ($1, $2, $3, 'active', $4)`,
              [ctx.orgId, runId, kid.id, own],
            );
          }
          expect(await rosterOf(await session(klass, date, [kid.student]))).toEqual(
            counts ? [kid.id] : [],
          );
          // 名單沒有他的、沒有名單的課（全班都來）：結束日之後都不算
          expect(await rosterOf(await session(klass, date, [], 10))).toEqual([]);
          if (to !== null && to < date)
            expect(await rosterOf(await session(klass, date, null, 14))).toEqual([]);
        });
      },
    );

    it('停權、還沒繳費、有還沒到的預定退班：都不算', async () => {
      const { klass } = await newClass();
      const suspended = await enroll(klass, { to: END, status: 'suspended' });
      const pending = await enroll(klass, { to: END, status: 'pending_payment' });
      const leaving = await enroll(klass, { to: END });
      const stays = await enroll(klass, { to: END });
      await q(
        `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason)
         values ($1, $2, $3, '搬家')`,
        [ctx.orgId, leaving.id, END],
      );
      const all = [suspended, pending, leaving, stays].map((k) => k.student);
      expect(await rosterOf(await session(klass, MADE, all))).toEqual([stays.id]);
    });
  });

  it('1/20 就排好 2/3：填到 1/30 的人當下就在名單上，班結束後也在；沒勾的都不在', async () => {
    const { klass, last } = await january();
    const picked = await enroll(klass, { to: END });
    await enroll(klass, { to: END });
    await move(last, '2026-01-27', MADE, [picked.student]);
    expect(await rosterOf(last)).toEqual([picked.id]);
    await autoEnd();
    expect(await rosterOf(last)).toEqual([picked.id]);
    await extend(klass);
    expect(await rosterOf(last)).toEqual([picked.id]);
  });

  it('小華先被勾進 1/25、後來改成 1/20 到期：不在名單、不算缺席、不扣堂；同學照舊', async () => {
    const { klass } = await newClass();
    const hua = await enroll(klass, { to: '2026-01-20', mode: 'session_pack' });
    const mate = await enroll(klass, { to: END, mode: 'session_pack' });
    for (const k of [hua, mate]) {
      await q(
        `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at)
         values ($1, $2, 8, '2026-01-01')`,
        [ctx.orgId, k.id],
      );
    }
    const makeup = await session(klass, '2026-01-25', [hua.student, mate.student]);
    // 日到班：沒刷卡、沒有紀錄的堂由系統補成缺席去扣
    await q(
      `update campuses set card_periods = '{(,)}' where id = (select campus_id from classes where id = $1)`,
      [klass],
    );
    await q(
      `insert into daily_checkins (org_id, campus_id, student_id, checkin_date, source)
       select $1, campus_id, $2, '2026-01-25', 'scan' from classes where id = $3`,
      [ctx.orgId, await newStudent('有刷卡的別人'), klass],
    );
    await autoEnd();
    expect(await rosterOf(makeup)).toEqual([mate.id]);
    const left = await packsLeft(pool!, {
      orgId: ctx.orgId,
      enrollmentIds: [hua.id, mate.id],
      today: '2026-02-10',
    });
    expect([left.get(hua.id), left.get(mate.id)]).toEqual([8, 7]);
  });

  it('同一班又重新報名：2/3 只算新的那筆', async () => {
    const { klass, last } = await january();
    const old = await enroll(klass, { to: END });
    await move(last, '2026-01-27', MADE, [old.student]);
    await autoEnd();
    await extend(klass);
    const again = await enroll(klass, { student: old.student, from: '2026-02-01' });
    const rows = await q<{ id: string }>(
      `select e.id from enrollments e join sessions s on s.id = $1 and s.class_id = e.class_id
        where ${COVERS_SESSION_SQL}`,
      [last],
    );
    expect(rows.map((r) => r.id)).toEqual([again.id]);
  });

  it('同一班又重新報名、兩筆都買堂數：1/27 調到 2/3 那堂還是扣舊的，一堂不扣兩次', async () => {
    const { klass, ids, last } = await january();
    const old = await enroll(klass, { to: END });
    await move(last, '2026-01-27', MADE, [old.student]);
    await autoEnd();
    await extend(klass);
    const again = await enroll(klass, { student: old.student, from: '2026-02-01' });
    for (const [kid, bought] of [
      [old, '2026-01-01'],
      [again, '2026-02-01'],
    ] as const)
      await q(
        `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at)
         values ($1, $2, 10, $3)`,
        [ctx.orgId, kid.id, bought],
      );
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       select $1, event_id, $2, 'present', 'admin' from sessions where id = any($3::uuid[])`,
      [ctx.orgId, old.student, ids],
    );
    const left = await packsLeft(pool!, {
      orgId: ctx.orgId,
      enrollmentIds: [old.id, again.id],
      today: '2026-02-05',
    });
    expect([left.get(old.id), left.get(again.id)]).toEqual([6, 10]);
  });

  it('1/31 退班、2/3 重報還沒繳費、當天點有來：只扣新的那筆一堂，舊的不扣', async () => {
    const { klass } = await newClass('2026-02-28');
    const day = await session(klass, MADE);
    const old = await enroll(klass, { to: '2026-01-31', status: 'withdrawal' });
    const again = await enroll(klass, {
      student: old.student,
      from: MADE,
      status: 'pending_payment',
    });
    for (const kid of [old, again])
      await q(
        `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at)
         values ($1, $2, 10, '2026-01-01')`,
        [ctx.orgId, kid.id],
      );
    await mark(day, old, 'present');
    const left = await packsLeft(pool!, {
      orgId: ctx.orgId,
      enrollmentIds: [old.id, again.id],
      today: '2026-02-05',
    });
    expect([left.get(old.id), left.get(again.id)]).toEqual([10, 9]);
  });

  describe('同一班退掉又重報，一堂只算一筆（定案 issuecomment-8254121023、8254195734）', () => {
    const FEB = '2026-02-10';
    /** 1 月四堂＋2/10 一堂；舊的跟著班 1/30 結束，班恢復到 2/28，2/1 重新報名 */
    const rejoined = async (was: string, now: string, own = false, pausedFrom?: string) => {
      const c = await january();
      // 課都排完了才按堂算
      await q("update classes set sessions_through = '2026-02-28' where id = $1", [c.klass]);
      const feb = await session(c.klass, FEB);
      const old = await enroll(
        c.klass,
        own ? { to: '2026-01-20', mode: was } : { to: END, mode: was },
      );
      if (pausedFrom) {
        await q("update enrollments set status = 'suspended' where id = $1", [old.id]);
        await q('update enrollment_pauses set started_at = $2 where enrollment_id = $1', [
          old.id,
          `${pausedFrom}T00:00:00+08:00`,
        ]);
      }
      if (own) await q("update enrollments set status = 'withdrawal' where id = $1", [old.id]);
      await autoEnd();
      await q(
        "update enrollment_end_snapshots set created_at = '2026-01-31' where enrollment_id = $1",
        [old.id],
      );
      await extend(c.klass);
      const again = await enroll(c.klass, { student: old.student, from: '2026-02-01', mode: now });
      const calendar = await one('insert into billing_calendars (org_id, name) values ($1, $2)', [
        ctx.orgId,
        c.klass,
      ]);
      const period = await one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, $3, '2026-01-01', '2026-06-30')`,
        [ctx.orgId, calendar, c.klass],
      );
      const template = await one(
        `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
         values ($1, $2, 'period', 2000, $3)`,
        [ctx.orgId, c.klass, calendar],
      );
      await q(
        "update enrollments set fee_template_id = $2 where class_id = $1 and billing_mode = 'period'",
        [c.klass, template],
      );
      /** 這班整批開帳：幾筆、共多少 */
      const billed = async (run: Record<string, string> = { billingPeriodId: period }) => {
        const res = await post(`/api/billing-runs/preview?campusId=${c.campus}`, run);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return [res.body['tuitionEnrollments'], res.body['tuitionTotal']];
      };
      return { ...c, feb, old, again, billed };
    };
    const buy = async (kid: Kid, count = 10, released = 0) => {
      const inv = await one(
        `insert into invoices (org_id, campus_id, student_id, issued_at)
         select $1, c.campus_id, e.student_id, '2026-01-02' from enrollments e join classes c on c.id = e.class_id
          where e.id = $2`,
        [ctx.orgId, kid.id],
      );
      const item = await one(
        "insert into invoice_items (invoice_id, enrollment_id, type, amount) values ($1, $2, 'session_pack', 5000)",
        [inv, kid.id],
      );
      await q(
        `insert into session_packs (org_id, enrollment_id, purchased_count, released_count, purchased_at, invoice_item_id)
         values ($1, $2, $3, $4, '2026-01-01', $5)`,
        [ctx.orgId, kid.id, count, released, item],
      );
      return inv;
    };
    const came = async (kid: Kid, ids: readonly string[]) => {
      for (const id of ids) await mark(id, kid, 'present');
    };
    const left = async (...kids: Kid[]) => {
      const m = await packsLeft(pool!, {
        orgId: ctx.orgId,
        enrollmentIds: kids.map((k) => k.id),
        today: '2026-02-20',
      });
      return kids.map((k) => m.get(k.id));
    };

    it.each([
      ['1/27 調到 2/3，有勾他', true],
      ['1/27 調到 2/3，沒有名單', false],
    ])('期繳→期繳，%s：舊 4 堂 1,600＋新 1 堂 400，剛好全額', async (_, listed) => {
      const w = await rejoined('period', 'period');
      await move(w.last, '2026-01-27', MADE, listed ? [w.old.student] : null);
      expect(await w.billed()).toEqual([2, 2000]);
    });

    it.each([true, false])(
      '期繳→期繳，2/8 調到 2/10（有名單：%s）：算新的，合計還是全額',
      async (listed) => {
        const w = await rejoined('period', 'period');
        await move(w.feb, '2026-02-08', FEB, listed ? [w.old.student] : null);
        expect(await w.billed()).toEqual([2, 2000]);
      },
    );

    it('1/27 停課、2/3 補全班：重新報名了上得到，舊的收、新的不收', async () => {
      const w = await rejoined('period', 'period');
      await q("update sessions set status = 'cancelled' where id = $1", [w.last]);
      const makeup = await session(w.klass, MADE);
      await q('update sessions set makeup_for_session_id = $2 where id = $1', [makeup, w.last]);
      expect(await w.billed()).toEqual([2, 2000]);
    });

    it.each([
      ['停權到班結束', false, 3],
      ['停權中自己 1/20 退班', true, 2],
    ] as const)(
      '%s、2/1 重報，1/27 調到 2/3 有來上：退班試算兩筆合起來只算一次（#3580）',
      async (_, own, oldUsed) => {
        const w = await rejoined('period', 'period', own, '2026-01-14');
        await move(w.last, '2026-01-27', MADE, own ? null : [w.old.student]);
        await came(w.old, [w.ids[0]!, w.ids[1]!, w.last, w.feb]);
        // 2/3 來過，最後上課日只能選到那天以後；舊的照樣只數到自己的結束日
        const usage = async (kid: Kid, lastDay: string) => {
          const input = { orgId: ctx.orgId, enrollmentId: kid.id, today: FEB, now: '23:59' };
          const enrollment = (await readEnrollment(pool!, ctx.orgId, kid.id))!;
          const { unbilled } = await readUnbilled(pool!, input, enrollment, lastDay, null);
          return unbilled.map((u) => [u.usage.used, u.usage.suspended, u.usage.total]);
        };
        // 來了四堂（1/6、1/13、2/3、2/10），兩筆加起來就是四堂；停權沒來的只有 1/20
        expect([await usage(w.old, own ? '2026-01-20' : FEB), await usage(w.again, FEB)]).toEqual([
          [[oldUsed, 1, 5]],
          [[4 - oldUsed, 0, 5]],
        ]);
      },
    );

    describe('已經開過帳才退班：試算上了幾堂（#3580）', () => {
      const usage = async (kid: Kid, lastDay: string, today = FEB) => {
        const res = await planSettlement(pool!, {
          orgId: ctx.orgId,
          enrollmentId: kid.id,
          lastDay,
          today,
          now: '23:59',
        });
        if (!res.ok) throw new Error(res.reason);
        return res.plan.invoices.map((i) => [i.usage.used, i.usage.total]);
      };

      /** 1/25 班延到 2/28、沒勾他：還在籍，照原本的 1/30 結束 */
      const notExtended = async () => {
        const { klass, last } = await january();
        const kid = await enroll(klass, { to: END });
        await bill(kid);
        const extended = await reopenClass(pool!, {
          orgId: ctx.orgId,
          classId: klass,
          endDate: '2026-02-28',
          today: '2026-01-25',
          now: '12:00:00',
          enrollmentIds: [],
          sessionIds: [],
          userId: ctx.admin,
          userName: null,
          at: new Date('2026-01-25T12:00:00+08:00'),
        });
        expect(typeof extended, String(extended)).toBe('object');
        return { klass, last, kid };
      };

      it('班延長沒勾他、1/27 調到 2/3 名單有他，1/30 退班：四堂都算', async () => {
        const { last, kid } = await notExtended();
        await move(last, '2026-01-27', MADE, [kid.student]);
        expect(await usage(kid, END, END)).toEqual([[4, 4]]);
      });

      it('重報的那筆期繳開過帳：1/27 調到 2/3 有來上，算舊的，新的只算 2/10', async () => {
        const w = await rejoined('period', 'period');
        const inv = await bill(w.again);
        await q(
          `update invoice_items set period_month = null,
                  billing_period_id = (select id from billing_periods where org_id = $2 and name = $3)
            where invoice_id = $1`,
          [inv, ctx.orgId, w.klass],
        );
        await move(w.last, '2026-01-27', MADE, null);
        await came(w.old, [w.last, w.feb]);
        expect(await usage(w.again, FEB)).toEqual([[1, 1]]);
      });

      it('班延長沒勾他、1/31 加一堂名單有他，上課前先請假：那堂不算上過', async () => {
        const { klass, kid } = await notExtended();
        await session(klass, '2026-01-31', [kid.student]);
        await q(
          `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by,
                                       submitted_by_role, created_at)
           values ($1, $2, '2026-01-31', '2026-01-31', $3, 'admin', '2026-01-28')`,
          [ctx.orgId, kid.student, ctx.admin],
        );
        expect(await usage(kid, END, END)).toEqual([[4, 5]]);
      });
    });

    it('期繳→買堂數：舊的收 4 堂，新包不扣；買堂數→月繳：扣舊包，1 月不另收', async () => {
      const a = await rejoined('period', 'session_pack');
      await move(a.last, '2026-01-27', MADE, [a.old.student]);
      await buy(a.again);
      await came(a.old, a.ids);
      expect([await a.billed(), await left(a.again)]).toEqual([[1, 1600], [10]]);

      const b = await rejoined('session_pack', 'monthly');
      await move(b.last, '2026-01-27', MADE, [b.old.student]);
      await buy(b.old);
      await came(b.old, b.ids);
      expect([await left(b.old), await b.billed({ periodMonth: '2026-01' })]).toEqual([
        [6],
        [0, 0],
      ]);
    });

    it('買堂數→買堂數：1/27 停課、2/3 補也扣舊的；2/8 調到 2/10 扣新的', async () => {
      const w = await rejoined('session_pack', 'session_pack');
      await buy(w.old);
      await buy(w.again);
      await q("update sessions set status = 'cancelled' where id = $1", [w.last]);
      const makeup = await session(w.klass, MADE, [w.old.student]);
      await q('update sessions set makeup_for_session_id = $2 where id = $1', [makeup, w.last]);
      await move(w.feb, '2026-02-08', FEB, [w.old.student]);
      await came(w.old, [...w.ids.slice(0, 3), makeup]);
      expect(await left(w.old, w.again)).toEqual([6, 10]);
      await came(w.old, [w.feb]);
      expect(await left(w.old, w.again)).toEqual([6, 9]);
    });

    interface Decision {
      readonly pack?: number;
      readonly waive: boolean;
      readonly at: string;
      readonly revoked?: string;
    }
    const waive = (at: string, revoked?: string, pack = 0): Decision => ({
      pack,
      waive: true,
      at,
      revoked,
    });
    const keep = (at: string, revoked?: string, pack = 0): Decision => ({
      pack,
      waive: false,
      at,
      revoked,
    });
    /** 1 月上 3 堂，1/27 調到 2/10 也來了。`packs`＝舊的每包 [買幾堂, 最後收回幾堂] */
    it.each<[string, number[][], Decision[], number[], pending?: boolean]>([
      ['少收 → 上課：扣新的', [[10, 7]], [waive('2026-02-01')], [0, 9]],
      ['少收 → 上課，新的還沒繳費：一樣扣新的', [[10, 7]], [waive('2026-02-01')], [0, 9], true],
      [
        '少收 → 上課 → 改照收：還是新的',
        [[10, 0]],
        [waive('2026-02-01', '2026-02-15'), keep('2026-02-15')],
        [7, 9],
      ],
      ['照收 → 上課：扣舊的', [[10, 0]], [keep('2026-02-01')], [6, 10]],
      [
        '照收 → 上課 → 改少收：還是舊的',
        [[10, 6]],
        [keep('2026-02-01', '2026-02-15'), waive('2026-02-15')],
        [0, 10],
      ],
      [
        '照收 → 改少收 → 上課：扣新的',
        [[10, 7]],
        [keep('2026-02-01', '2026-02-05'), waive('2026-02-05')],
        [0, 9],
      ],
      ['上課 → 少收：扣舊的', [[10, 6]], [waive('2026-02-11')], [0, 10]],
      [
        '少收 → 改照收 → 上課：扣舊的',
        [[10, 0]],
        [waive('2026-02-01', '2026-02-05'), keep('2026-02-05')],
        [6, 10],
      ],
      [
        '兩包兩張，一張少收、一張照收 → 上課：扣舊的，落在照收那包',
        [
          [5, 2],
          [5, 0],
        ],
        [waive('2026-02-01'), keep('2026-02-01', undefined, 1)],
        [4, 10],
      ],
      [
        '先買的已用完、後買的少收 → 上課：扣新的，舊的不變負數',
        [
          [3, 0],
          [5, 5],
        ],
        [waive('2026-02-01', undefined, 1)],
        [0, 9],
      ],
    ])('舊包的例外，%s', async (_, packs, decisions, expected, pending) => {
      const w = await rejoined('session_pack', 'session_pack');
      if (pending)
        await q("update enrollments set status = 'pending_payment' where id = $1", [w.again.id]);
      await q("update sessions set start_time = '15:00', end_time = '16:00' where id = $1", [
        w.feb,
      ]);
      await move(w.last, '2026-01-27', FEB, [w.old.student]);
      const invoices: string[] = [];
      for (const [count, released] of packs) invoices.push(await buy(w.old, count, released));
      await buy(w.again);
      for (const d of decisions) {
        const invoice = invoices[d.pack ?? 0]!;
        const action = await one(
          `insert into refund_actions (org_id, invoice_id, enrollment_id, reason, amount, created_at, revoked_at,
                                       money_returned)
           values ($1, $2, $3, 'class_end_settle', 0, $4, $5::timestamptz, case when $5::timestamptz is not null then false end)`,
          [ctx.orgId, invoice, w.old.id, d.at, d.revoked ?? null],
        );
        if (d.waive)
          await q(
            `insert into invoice_items (invoice_id, enrollment_id, type, amount, waiver_role, refund_action_id)
             values ($1, $2, 'adjustment', -100, 'waive', $3)`,
            [invoice, w.old.id, action],
          );
      }
      await came(w.old, w.ids);
      expect(await left(w.old, w.again)).toEqual(expected);
    });

    it('新的還沒繳費，2/8 調到 2/10、名單有他、點有來：扣新的，不扣舊的', async () => {
      const w = await rejoined('session_pack', 'session_pack');
      await q("update enrollments set status = 'pending_payment' where id = $1", [w.again.id]);
      await buy(w.old);
      await buy(w.again);
      await move(w.feb, '2026-02-08', FEB, [w.old.student]);
      await came(w.old, [w.feb]);
      expect(await left(w.old, w.again)).toEqual([10, 9]);
    });

    it('新的還沒繳費，2/8 調到 2/10、名單有他、上課前請假：是新的平常課，照扣新的一堂', async () => {
      const w = await rejoined('session_pack', 'session_pack');
      await q("update enrollments set status = 'pending_payment' where id = $1", [w.again.id]);
      await q('update classes set leave_deducts_session = true where id = $1', [w.klass]);
      await buy(w.old);
      await buy(w.again);
      await move(w.feb, '2026-02-08', FEB, [w.old.student]);
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by,
                                     submitted_by_role, created_at)
         values ($1, $2, $3, $3, $4, 'admin', '2026-02-01')`,
        [ctx.orgId, w.old.student, FEB, ctx.admin],
      );
      await mark(w.feb, w.old, 'on_leave');
      expect(await left(w.old, w.again)).toEqual([10, 9]);
    });

    /** 班原定 1/30 結束、1/15 提早收、後來恢復到 2/28；他沒回來。`first`＝1/15 以前那堂 */
    const cutShort = async (how: '調課' | '停課補全班') => {
      const c = await january();
      const first = c.ids.filter((_, i) => JAN[i]! <= '2026-01-15').at(-1)!;
      const day = JAN.filter((d) => d <= '2026-01-15').at(-1)!;
      const old = await enroll(c.klass, { to: END });
      await bill(old);
      await endEarly(c.klass, '2026-01-15');
      await extend(c.klass);
      if (how === '調課') await move(first, day, MADE, null);
      else {
        await q("update sessions set status = 'cancelled' where id = $1", [first]);
        const makeup = await session(c.klass, MADE);
        await q('update sessions set makeup_for_session_id = $2 where id = $1', [makeup, first]);
      }
      const lists = async () => ({
        settle: (await missed(c.klass, old, '2026-02-20')).filter((date) => date === MADE).length,
        cancelled: (await unmade(c.klass, old)).filter((id) => id === first).length,
      });
      return { ...c, old, lists };
    };

    it.each(['調課', '停課補全班'] as const)(
      '提早收的班恢復後，1 月那堂%s到 2/3、沒有名單：重新報名的上得到，兩張都不列；沒重新報名的還在班結束名單',
      async (how) => {
        const back = await cutShort(how);
        await enroll(back.klass, { student: back.old.student, from: '2026-02-01' });
        expect(await back.lists()).toEqual({ settle: 0, cancelled: 0 });

        const gone = await cutShort(how);
        expect(await gone.lists()).toEqual({ settle: 1, cancelled: 0 });
      },
    );

    it('上課前請假：1/27 調到 2/3 只在停課沒補課列一次、掛舊的；2/8 調到 2/10 是新的平常課，不問', async () => {
      const w = await rejoined('monthly', 'monthly');
      await bill(w.old);
      await bill(w.again, '2026-02-01');
      await move(w.last, '2026-01-27', MADE, [w.old.student]);
      await move(w.feb, '2026-02-08', FEB, [w.old.student]);
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by,
                                     submitted_by_role, created_at)
         values ($1, $2, $3, $4, $5, 'admin', '2026-02-01')`,
        [ctx.orgId, w.old.student, MADE, FEB, ctx.admin],
      );
      expect([await unmade(w.klass, w.old), await unmade(w.klass, w.again)]).toEqual([
        [w.last],
        [],
      ]);
      expect(await missed(w.klass, w.old, '2026-02-20')).toEqual([]);
    });

    it('自己 1/20 退班、2/1 重報，1/27 調到 2/3：月繳不另收、期繳收、買堂數扣新的', async () => {
      const m = await rejoined('monthly', 'monthly', true);
      await move(m.last, '2026-01-27', MADE, null);
      expect(await m.billed({ periodMonth: '2026-01' })).toEqual([0, 0]);
      expect(await m.billed({ periodMonth: '2026-02' })).toEqual([1, 2000]);

      const p = await rejoined('period', 'period', true);
      await move(p.last, '2026-01-27', MADE, null);
      expect(await p.billed()).toEqual([1, 800]);

      const s = await rejoined('session_pack', 'session_pack', true);
      await move(s.last, '2026-01-27', MADE, null);
      await buy(s.old);
      await buy(s.again);
      await came(s.old, s.ids);
      expect(await left(s.old, s.again)).toEqual([7, 9]);
    });

    it('自己 1/20 退班、2/1 重報，1/13 調到 2/3：舊的還沒走時的課也不搶，期繳收、買堂數扣新的', async () => {
      const p = await rejoined('period', 'period', true);
      await move(p.ids[1]!, '2026-01-13', MADE, null);
      expect(await p.billed()).toEqual([1, 800]);

      const s = await rejoined('session_pack', 'session_pack', true);
      await move(s.ids[1]!, '2026-01-13', MADE, null);
      await buy(s.old);
      await buy(s.again);
      await came(s.old, s.ids.slice(0, 3));
      expect(await left(s.old, s.again)).toEqual([8, 9]);
    });
  });

  it('刷卡：今天的補課有勾他就收、寫成出席；沒勾的、補課停掉的照擋', async () => {
    const today = getCurrentTaipeiDateString();
    const end = addDaysToDateString(today, -3);
    const { campus, klass } = await newClass(end);
    const picked = await enroll(klass, { to: end });
    const other = await enroll(klass, { to: end });
    const makeup = await session(klass, today, [picked.student]);
    // 上完才刷不算來過那堂：排成整天的，幾點跑都一樣
    await q("update sessions set start_time = '00:00', end_time = '23:59' where id = $1", [makeup]);
    await q(
      `update events set start_time = '00:00', end_time = '23:59'
        where id = (select event_id from sessions where id = $1)`,
      [makeup],
    );
    await endFinishedClasses(pool!, today, [ctx.orgId]);
    const elsewhere = await newClass();
    const swipe = async (kid: Kid, at = campus) => {
      const cardCode = `CK1-${crypto.randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`;
      await q(
        `update checkin_cards set revoked_at = now() where student_id = $1 and revoked_at is null`,
        [kid.student],
      );
      await q('insert into checkin_cards (org_id, student_id, code) values ($1, $2, $3)', [
        ctx.orgId,
        kid.student,
        cardCode,
      ]);
      return post('/api/daily-checkins', {
        cardCode,
        checkinDate: today,
        campusId: at,
        source: 'scan',
      });
    };
    expect(await swipe(other)).toMatchObject({ status: 403, body: { code: 'CARD_BLOCKED' } });
    await q("update sessions set status = 'cancelled' where id = $1", [makeup]);
    expect(await swipe(picked)).toMatchObject({ status: 403, body: { code: 'CARD_BLOCKED' } });
    await q("update sessions set status = 'scheduled' where id = $1", [makeup]);
    expect(await swipe(picked, elsewhere.campus), '在別的分校刷').toMatchObject({
      status: 403,
      body: { code: 'CARD_BLOCKED' },
    });
    expect((await swipe(picked)).status).toBeLessThan(300);
    expect(
      await q(
        `select ar.student_id, ar.status::text as status from attendance_records ar
           join sessions s on s.event_id = ar.event_id where s.id = $1`,
        [makeup],
      ),
    ).toEqual([{ student_id: picked.student, status: 'present' }]);
  });

  describe('錢', () => {
    it('1/27 調到 2/3：勾到的不問；沒勾的、上課前先請假的只在停課沒補課那張名單', async () => {
      const { klass, last } = await january();
      const [came, out, off] = [
        await enroll(klass, { to: END }),
        await enroll(klass, { to: END }),
        await enroll(klass, { to: END }),
      ];
      for (const k of [came, out, off]) await bill(k);
      await move(last, '2026-01-27', MADE, [came.student, off.student]);
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by,
                                     submitted_by_role, created_at)
         values ($1, $2, $3, $3, $4, 'admin', '2026-02-01')`,
        [ctx.orgId, off.student, MADE, ctx.admin],
      );
      await autoEnd();
      const lists = async (kid: Kid) => [
        await unmade(klass, kid),
        await missed(klass, kid, '2026-02-10'),
      ];
      expect(await lists(came)).toEqual([[], []]);
      expect(await lists(out)).toEqual([[last], []]);
      expect(await lists(off)).toEqual([[last], []]);
      // 班恢復、這三位沒勾回來：一樣
      await extend(klass);
      expect(await lists(came)).toEqual([[], []]);
      expect(await lists(out)).toEqual([[last], []]);
      expect(await lists(off)).toEqual([[last], []]);
    });

    describe('班恢復到 2/28、小明沒回來（反方席 issuecomment-8254049331）', () => {
      const lists = async (klass: string, kid: Kid) => [
        await unmade(klass, kid),
        await missed(klass, kid, '2026-02-10'),
      ];

      it('1/27 調到 2/3、沒有名單：只在班結束後的名單；調在 1/29 的他上得到，兩張都不問', async () => {
        const { klass, last } = await january();
        const ming = await enroll(klass, { to: END });
        await bill(ming);
        await autoEnd();
        await extend(klass);
        await move(last, '2026-01-27', MADE, null);
        expect(await lists(klass, ming)).toEqual([[], [MADE]]);
        await q("update sessions set session_date = '2026-01-29' where id = $1", [last]);
        expect(await lists(klass, ming)).toEqual([[], []]);
      });

      it('1/13 停課、2/3 補：沒勾他在停課沒補課；改成全班都來，換到班結束後的名單', async () => {
        const { klass, ids } = await january();
        const [ming, mate] = [await enroll(klass, { to: END }), await enroll(klass)];
        await bill(ming);
        await q("update sessions set status = 'cancelled' where id = $1", [ids[1]]);
        await autoEnd();
        await extend(klass);
        const makeup = await session(klass, MADE, [mate.student]);
        await q('update sessions set makeup_for_session_id = $2 where id = $1', [makeup, ids[1]]);
        expect(await lists(klass, ming)).toEqual([[ids[1]], []]);
        await q('update sessions set attendee_ids = null where id = $1', [makeup]);
        expect(await lists(klass, ming)).toEqual([[], [MADE]]);
      });

      it('1/13 停課沒補：在停課沒補課存退 500 成功，之後不再問', async () => {
        const { klass, ids } = await january();
        const ming = await enroll(klass, { to: END });
        const invoiceId = await bill(ming);
        await q("update sessions set status = 'cancelled' where id = $1", [ids[1]]);
        await autoEnd();
        await extend(klass);
        const saved = await withTx(pool!, (db) =>
          saveDecisionsInTx(db, {
            orgId: ctx.orgId,
            userId: ctx.admin,
            userName: null,
            reason: '停課沒補',
            today: '2026-02-10',
            choice: 'refund',
            rows: [
              {
                enrollmentId: ming.id,
                invoiceId,
                sessionIds: [ids[1]!],
                amount: 500,
                expected: { total: 2000, netPaid: 2000 },
              },
            ],
          }),
        );
        expect(saved.left).toBe(0);
        const [total] = await q<{ n: number }>(
          'select sum(amount)::int as n from invoice_items where invoice_id = $1',
          [invoiceId],
        );
        expect(total!.n).toBe(1500);
        expect(await lists(klass, ming)).toEqual([[], []]);
      });

      it('停權到班結束、財務處理過：1/6 停課沒補那堂還在停課沒補課；點名名單不因此多他', async () => {
        const { klass, ids, last } = await january();
        const ming = await enroll(klass, { to: END, status: 'suspended' });
        await bill(ming);
        await q("update sessions set status = 'cancelled' where id = $1", [ids[0]]);
        await autoEnd();
        await q('update enrollment_end_snapshots set settled_at = now() where enrollment_id = $1', [
          ming.id,
        ]);
        expect(await lists(klass, ming)).toEqual([[ids[0]], []]);
        await extend(klass);
        expect(await lists(klass, ming)).toEqual([[ids[0]], []]);
        await move(last, '2026-01-27', MADE, [ming.student]);
        expect(await rosterOf(last)).toEqual([]);
      });
    });

    it('提早收班後單獨恢復 1/27：勾到的不問，沒勾的只在班結束後的名單', async () => {
      const { klass, last } = await january();
      const [came, out] = [await enroll(klass), await enroll(klass)];
      for (const k of [came, out]) await bill(k);
      await endEarly(klass, '2026-01-15');
      await q("update sessions set status = 'scheduled', attendee_ids = $2 where id = $1", [
        last,
        [came.student],
      ]);
      // 1/20 那堂沒恢復，兩位都要問；1/27 只問沒勾的
      expect(await missed(klass, came, '2026-02-10')).toEqual(['2026-01-20']);
      expect(await missed(klass, out, '2026-02-10')).toEqual(['2026-01-20', '2026-01-27']);
      expect([await unmade(klass, came), await unmade(klass, out)]).toEqual([[], []]);
    });

    it('班恢復後才開 1 月的帳：勾到的 2/3 有收（四堂 2,000），2/6 起的課不收', async () => {
      const { campus, klass, last } = await january();
      const kid = await enroll(klass, { to: END });
      await move(last, '2026-01-27', MADE, [kid.student]);
      await autoEnd();
      await extend(klass);
      await session(klass, '2026-02-06');
      const preview = async (periodMonth: string) => {
        const r = await post(`/api/billing-runs/preview?campusId=${campus}`, { periodMonth });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        return [r.body['tuitionEnrollments'], r.body['tuitionTotal']];
      };
      expect(await preview('2026-01')).toEqual([1, 2000]);
      expect(await preview('2026-02')).toEqual([0, 0]);
    });

    it('勾到的人 2/3 訂了餐、已經開帳：不列成要退；沒勾的要退', async () => {
      const { campus, klass, last } = await january();
      const [came, out] = [await enroll(klass, { to: END }), await enroll(klass, { to: END })];
      for (const k of [came, out]) {
        const inv = await one(
          "insert into invoices (org_id, campus_id, student_id, issued_at) values ($1, $2, $3, '2026-01-02')",
          [ctx.orgId, campus, k.student],
        );
        const item = await one(
          "insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 80)",
          [inv],
        );
        await q(
          `insert into meal_records (org_id, student_id, meal_date, campus_id, ordered, chargeable,
                                     unit_price, invoice_item_id)
           values ($1, $2, $3, $4, true, true, 80, $5)`,
          [ctx.orgId, k.student, MADE, campus, item],
        );
      }
      await move(last, '2026-01-27', MADE, [came.student]);
      await autoEnd();
      const mealsOf = async (kid: Kid) =>
        (await settle(klass, kid, '2026-01-31'))?.meals.map((m) => m.date) ?? [];
      expect(await mealsOf(came)).toEqual([]);
      expect(await mealsOf(out)).toEqual([MADE]);
    });

    it('班期內調課、名單有他：上課前請假照班級設定扣，點成缺席也扣，不是補課請假', async () => {
      const { klass, ids } = await january();
      const [off, absent] = [
        await enroll(klass, { to: END, mode: 'session_pack' }),
        await enroll(klass, { to: END, mode: 'session_pack' }),
      ];
      await q('update classes set leave_deducts_session = true where id = $1', [klass]);
      await move(ids[1]!, '2026-01-13', '2026-01-25', [off.student, absent.student]);
      for (const k of [off, absent]) {
        await q(
          `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at)
           values ($1, $2, 8, '2026-01-01')`,
          [ctx.orgId, k.id],
        );
        await q(
          `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by,
                                       submitted_by_role, created_at)
           values ($1, $2, '2026-01-25', '2026-01-25', $3, 'admin', '2026-01-20')`,
          [ctx.orgId, k.student, ctx.admin],
        );
      }
      await mark(ids[1]!, off, 'on_leave');
      await mark(ids[1]!, absent, 'absent');
      await autoEnd();
      const left = await packsLeft(pool!, {
        orgId: ctx.orgId,
        enrollmentIds: [off.id, absent.id],
        today: '2026-02-10',
      });
      expect([left.get(off.id), left.get(absent.id)]).toEqual([7, 7]);
    });

    it('開帳時預定 1/20 走、後來取消：那張只算到 1/20 的兩堂，調到 1/25 那堂不算進去', async () => {
      const { klass, ids } = await january();
      const kid = await enroll(klass, { to: END });
      await q(
        `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, created_at, ended_at)
         values ($1, $2, '2026-01-20', '搬家', '2026-01-01', '2026-01-10')`,
        [ctx.orgId, kid.id],
      );
      await move(ids[1]!, '2026-01-13', '2026-01-25', [kid.student]);
      await bill(kid);
      const planned = await planSettlement(pool!, {
        orgId: ctx.orgId,
        enrollmentId: kid.id,
        lastDay: '2026-01-20',
        today: '2026-01-20',
        now: '23:59',
      });
      expect(planned.ok && planned.plan.invoices.map((i) => i.usage)).toEqual([
        { used: 2, total: 2, unit: 'session', suspended: 0, handled: 0 },
      ]);
    });

    it('補課上課前請假，堂數制不扣；沒請假、點成缺席的照扣', async () => {
      const { klass, last } = await january();
      const [off, absent] = [
        await enroll(klass, { to: END, mode: 'session_pack' }),
        await enroll(klass, { to: END, mode: 'session_pack' }),
      ];
      await q('update classes set leave_deducts_session = true where id = $1', [klass]);
      for (const k of [off, absent]) {
        await q(
          `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at)
           values ($1, $2, 8, '2026-01-01')`,
          [ctx.orgId, k.id],
        );
      }
      await move(last, '2026-01-27', MADE, [off.student, absent.student]);
      await q(
        `insert into leave_requests (org_id, student_id, start_date, end_date, submitted_by,
                                     submitted_by_role, created_at)
         values ($1, $2, $3, $3, $4, 'admin', '2026-02-01')`,
        [ctx.orgId, off.student, MADE, ctx.admin],
      );
      await mark(last, off, 'on_leave');
      await mark(last, absent, 'absent');
      await autoEnd();
      const left = await packsLeft(pool!, {
        orgId: ctx.orgId,
        enrollmentIds: [off.id, absent.id],
        today: '2026-02-10',
      });
      expect([left.get(off.id), left.get(absent.id)]).toEqual([8, 7]);
    });
  });

  describe('最後一堂補課上完的隔天，財務才看到、才通知', () => {
    const keys = (klass: string) =>
      q<{ key: string }>(
        `select distinct dedupe_key as key from notifications
          where org_id = $1 and kind = 'class_ended' and payload->>'url' like '%' || $2`,
        [ctx.orgId, klass],
      );
    const fire = (today: string) => enqueueClassSettleNotices(pool!, today, [ctx.orgId]);
    /** 提早收在 1/15、有人要決定，再加一堂 `date` 的補課 */
    const withMakeup = async (date: string) => {
      const { klass } = await january();
      const kid = await enroll(klass);
      await bill(kid);
      await endEarly(klass, '2026-01-15');
      return { klass, kid, makeup: await session(klass, date, [kid.student]) };
    };
    beforeAll(async () => {
      // 收件人：借來的管理員在這個機構要有一列人員資料
      await q(
        "insert into staff (org_id, user_id, display_name, status) values ($1, $2, '財務', 'active')",
        [ctx.orgId, ctx.admin],
      ).catch(() => undefined);
    });

    it('補課排在結束 10 天後（1/25）：1/25 以前不列也不發，1/26 才有', async () => {
      const { klass, kid } = await withMakeup('2026-01-25');
      for (const today of ['2026-01-16', '2026-01-25']) {
        expect(await missed(klass, kid, today), today).toEqual([]);
        await fire(today);
        expect(await keys(klass), today).toEqual([]);
      }
      expect(await missed(klass, kid, '2026-01-26')).not.toEqual([]);
      await fire('2026-01-26');
      expect((await keys(klass)).map((k) => k.key)).toEqual([
        expect.stringMatching(/^class_ended:.+:2026-01-25$/),
      ]);
    });

    it('補課還沒上完、之後另有一餐要退：先列那一餐，堂數與通知等上完；補課那天的餐留著', async () => {
      const { campus, klass, last } = await january();
      const kid = await enroll(klass, { to: END, mode: 'session_pack' });
      await q(
        `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at)
         values ($1, $2, 10, '2026-01-01')`,
        [ctx.orgId, kid.id],
      );
      const inv = await one(
        "insert into invoices (org_id, campus_id, student_id, issued_at) values ($1, $2, $3, '2026-01-02')",
        [ctx.orgId, campus, kid.student],
      );
      const item = await one(
        "insert into invoice_items (invoice_id, type, amount) values ($1, 'meal', 160)",
        [inv],
      );
      for (const day of [MADE, '2026-02-10'])
        await q(
          `insert into meal_records (org_id, student_id, meal_date, campus_id, ordered, chargeable,
                                     unit_price, invoice_item_id)
           values ($1, $2, $3, $4, true, true, 80, $5)`,
          [ctx.orgId, kid.student, day, campus, item],
        );
      await move(last, '2026-01-27', MADE, [kid.student]);
      await autoEnd();
      const seen = async (today: string) => {
        const row = await settle(klass, kid, today);
        await fire(today);
        return [row?.meals.map((m) => m.date), row?.packLeft !== null, (await keys(klass)).length];
      };
      expect(await seen('2026-02-01')).toEqual([['2026-02-10'], false, 0]);
      expect(await seen('2026-02-04')).toEqual([['2026-02-10'], true, 1]);
    });

    it('隔天已經通知過，之後才排補課（1/25）：上完要再通知一次', async () => {
      const { klass } = await january();
      const kid = await enroll(klass);
      await bill(kid);
      await endEarly(klass, '2026-01-15');
      await fire('2026-01-16');
      expect(await keys(klass)).toHaveLength(1);
      await session(klass, '2026-01-25', [kid.student]);
      await fire('2026-01-25');
      expect(await keys(klass)).toHaveLength(1);
      await fire('2026-01-26');
      expect(await keys(klass)).toHaveLength(2);
    });

    it('補課（1/25）前一天取消：結束日早就過了 7 天，照發', async () => {
      const { klass, makeup } = await withMakeup('2026-01-25');
      await fire('2026-01-24');
      expect(await keys(klass)).toEqual([]);
      await q("update sessions set status = 'cancelled' where id = $1", [makeup]);
      await fire('2026-01-24');
      expect(await keys(klass)).toHaveLength(1);
    });
  });

  it('跟著班結束（算錢用）：JS 版與 SQL 版對上面建過的每一筆報名都一樣', async () => {
    const sql = await q<{ id: string; yes: boolean }>(
      `select e.id, ${LEFT_WITH_CLASS_SQL} as yes from enrollments e where e.org_id = $1`,
      [ctx.orgId],
    );
    const { data, error } = await client()
      .from('enrollments')
      .select(`id, ${ENROLLMENT_RANGE_COLUMNS}`)
      .eq('org_id', ctx.orgId);
    expect(error).toBeNull();
    const js = (data as unknown as Array<EnrollmentRangeRow & { id: string }>).filter((e) =>
      leftWithClass(toEnrollmentRange(e)),
    );
    const yes = sql.filter((r) => r.yes).map((r) => r.id);
    expect(js.map((e) => e.id).sort()).toEqual(yes.sort());
    expect(yes.length).toBeGreaterThan(10);
    expect(sql.length - yes.length).toBeGreaterThan(10);
  });
});
