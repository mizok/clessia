import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { CANDIDATES_SQL, LOOKBACK_DAYS } from '../lib/application-reminders';
import { createChildDb } from '../lib/child-db';
import { endFinishedClasses } from '../lib/class-auto-end';
import { applyClassEnd } from '../lib/class-end';
import { PERMISSIONS } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { runPush } from '../lib/push-run';
import { attendanceStatusesViaSql } from '../lib/session-pack-sql';
import { ENROLLED_ON_SESSION_SQL } from '../lib/session-roster';
import { invoiceSessions } from '../lib/session-waivers';
import { fetchUpcomingPeriods } from '../lib/staff-digests';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * **正常上到結束日的班，隔天學生自動算結束（R29，#3476）**，對真的本機 PostgREST＋Postgres 跑。
 * 「今天」由呼叫端給，所以用固定日期：班上到 2026-01-30，排程在 1/31 跑。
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
  role: 'admin',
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

run('正常上到結束日自動結束（#3476）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const END = '2026-01-30';
  const NEXT = '2026-01-31';
  const fx = { campus: '', course: '' };

  const newClass = (name: string, end: string | null = END) =>
    one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       values ($1, $2, $3, $4, '2025-09-01', $5)`,
      [ctx.orgId, fx.campus, fx.course, name, end],
    );
  const enroll = async (
    klass: string,
    status: string,
    over: { to?: string; changed?: string; from?: string } = {},
  ) => {
    const kid = await one("insert into students (org_id, name, grade) values ($1, '學生', 'J2')", [
      ctx.orgId,
    ]);
    return one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount,
                                effective_from, effective_to, status_changed_at)
       values ($1, $2, $3, $4, 'monthly', 3000, $5, $6, $7)`,
      [
        ctx.orgId,
        klass,
        kid,
        status,
        over.from ?? '2025-09-01',
        over.to ?? null,
        over.changed ?? null,
      ],
    );
  };
  /** 狀態、結束日、狀態日期、快照（原狀態、原結束日） */
  const state = async (id: string) =>
    (
      await q<Record<string, string | null>>(
        `select e.status, e.effective_to::text as "to", e.status_changed_at::text as changed,
                x.status as was, x.effective_to::text as was_to
           from enrollments e left join enrollment_end_snapshots x on x.enrollment_id = e.id
          where e.id = $1`,
        [id],
      )
    )[0]!;
  const runsOf = (klass: string) =>
    q<Record<string, unknown>>(
      `select batch_id, class_end_date_before::text as before, end_date::text as "end"
         from class_end_runs where class_id = $1 order by created_at`,
      [klass],
    );
  const auto = (today = NEXT) => endFinishedClasses(pool!, today, [ctx.orgId]);
  const early = (klass: string, today: string, endDate: string) =>
    withTx(pool!, (db) =>
      applyClassEnd(db, {
        orgId: ctx.orgId,
        classId: klass,
        endDate,
        today,
        now: '12:00',
        deactivate: false,
        userId: ctx.userId,
        reason: '班級提前結束',
        batchId: crypto.randomUUID(),
        actorName: null,
      }),
    );

  const patch = async (id: string, body: object, status = 200) => {
    const res = await app.request(
      `/api/enrollments/${id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
    expect(res.status, await res.clone().text()).toBe(status);
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3476 契約：自動結束')", []);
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
    await q(
      'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
      [ctx.orgId],
    );
    for (const table of [
      'renewal_requests',
      'enrollment_requests',
      'trial_requests',
      'notifications',
      'payment_records',
      'invoices',
      'meal_records',
      'attendance_records',
      'daily_checkins',
      'sessions',
      'events',
      'enrollment_withdrawal_plans',
      'enrollment_end_snapshots',
      'class_end_runs',
      'enrollments',
      'fee_templates',
      'billing_periods',
      'billing_calendars',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
      'audit_logs',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  }, 120_000);

  it('結束日當天不動；隔天在籍、停權改退班，待繳費只收結束日，都留快照；跑兩次一樣', async () => {
    const klass = await newClass('一般班');
    const active = await enroll(klass, 'active');
    const suspended = await enroll(klass, 'suspended', { changed: '2026-01-10' });
    const pending = await enroll(klass, 'pending_payment');
    const left = await enroll(klass, 'withdrawal', { to: '2025-12-01', changed: '2025-12-02' });
    const gone = await enroll(klass, 'void');

    await auto(END);
    expect(await state(active)).toMatchObject({ status: 'active', to: null, was: null });
    expect(await runsOf(klass)).toEqual([]);

    const check = async () => {
      expect(await state(active)).toEqual({
        status: 'withdrawal',
        to: END,
        changed: NEXT,
        was: 'active',
        was_to: null,
      });
      expect(await state(suspended)).toMatchObject({
        status: 'withdrawal',
        to: END,
        was: 'suspended',
      });
      expect(await state(pending)).toMatchObject({
        status: 'pending_payment',
        to: END,
        was: 'pending_payment',
      });
      expect(await state(left)).toMatchObject({ to: '2025-12-01', was: null });
      expect(await state(gone)).toMatchObject({ status: 'void', to: null, was: null });
      // 原本就排到那天：原本的結束日＝結束日
      expect(await runsOf(klass)).toEqual([{ batch_id: null, before: END, end: END }]);
    };
    await auto();
    await check();
    expect(await auto()).toBe(0);
    await check();

    // 待繳費的之後才繳清、變回在籍 → 下一輪改退班，快照狀態跟著變在籍，不多一筆收班紀錄
    await q("update enrollments set status = 'active' where id = $1", [pending]);
    await auto('2026-02-02');
    expect(await state(pending)).toMatchObject({ status: 'withdrawal', to: END, was: 'active' });
    expect(await runsOf(klass)).toHaveLength(1);
  });

  it.each([
    ['1/10 停權', END, '2026-01-10', '2026-01-20'],
    ['同一天停權又結束', END, END, null],
    ['停到跨月', '2026-02-27', '2026-01-10', '2026-02-20'],
  ])(
    '停權的寫班的結束日（%s）：停權前上完的照算，之後的不算、先請的假不扣堂，退費清單照列',
    async (_name, end, stopped, leaveDay) => {
      const klass = await newClass(`停權 ${_name}`, end);
      const id = await enroll(klass, 'suspended', { changed: stopped });
      // 觸發器只有日期可記，改成下午 3 點
      await q('update enrollment_pauses set started_at = $2 where enrollment_id = $1', [
        id,
        `${stopped}T15:00:00+08:00`,
      ]);
      const [{ student_id: kid }] = (await q<{ student_id: string }>(
        'select student_id from enrollments where id = $1',
        [id],
      )) as [{ student_id: string }];
      const lesson = async (date: string, start: string, finish: string) => {
        const event = await one(
          `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
           values ($1, 'session', '課', $2, $3, $4, $5)`,
          [ctx.orgId, date, start, finish, fx.campus],
        );
        const session = await one(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
           values ($1, $2, $3, $4, $5, 'completed', 'unassigned', $6)`,
          [ctx.orgId, klass, date, start, finish, event],
        );
        return { event, session };
      };
      const morning = await lesson(stopped, '10:00', '12:00');
      const evening = await lesson(stopped, '19:00', '21:00');
      const off = leaveDay ? await lesson(leaveDay, '19:00', '21:00') : null;
      if (off) {
        await q(
          `insert into attendance_records (org_id, event_id, student_id, status) values ($1, $2, $3, 'on_leave')`,
          [ctx.orgId, off.event, kid],
        );
      }
      const counted = async () =>
        (
          await q<{ id: string }>(
            `select s.id from sessions s join enrollments e on e.class_id = s.class_id
              where e.id = $1 and ${ENROLLED_ON_SESSION_SQL}`,
            [id],
          )
        ).map((r) => r.id);
      const charged = () =>
        attendanceStatusesViaSql(pool!, {
          orgId: ctx.orgId,
          classId: klass,
          studentId: kid,
          enrollmentId: id,
          since: null,
        });
      expect(await counted()).toEqual([morning.session]);
      expect(await charged()).toEqual([]);

      await auto(addDaysToDateString(end, 1));
      expect(await state(id)).toMatchObject({ status: 'withdrawal', to: end, was: 'suspended' });
      expect(await counted()).toEqual([morning.session]);
      expect(await charged()).toEqual([]);
      expect(
        await q('select kind, ended_at from enrollment_pauses where enrollment_id = $1', [id]),
      ).toEqual([{ kind: 'suspended', ended_at: null }]);

      const last = off ?? evening;
      const inv = await one(
        'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
        [ctx.orgId, fx.campus, kid],
      );
      await q(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month)
         values ($1, $2, 'tuition', 3000, $3)`,
        [inv, id, `${(leaveDay ?? stopped).slice(0, 7)}-01`],
      );
      const listed = await invoiceSessions(pool!, {
        orgId: ctx.orgId,
        invoiceId: inv,
        enrollmentId: id,
        now: new Date('2026-03-01T00:00:00Z'),
      });
      expect(Array.isArray(listed) && listed.map((s) => s.id)).toContain(last.session);
    },
  );

  it.each(['提前結束', '排程到期'] as const)(
    '下午才停權，早上沒來的那堂照扣，班結束後也一樣；晚上那堂不扣（日到班，%s）',
    async (via) => {
      const daily = await one(
        "insert into campuses (org_id, name, card_periods) values ($1, $2, '{(2000-01-01 00:00+08,)}')",
        [ctx.orgId, `日到班校 ${via}`],
      );
      const klass = await newClass(`日到班 ${via}`, via === '提前結束' ? '2026-06-30' : END);
      await q('update classes set campus_id = $2 where id = $1', [klass, daily]);
      const id = await enroll(klass, 'suspended', { changed: '2026-01-10' });
      await q(
        "update enrollment_pauses set started_at = '2026-01-10T14:00:00+08:00' where enrollment_id = $1",
        [id],
      );
      const [{ student_id: kid }] = (await q<{ student_id: string }>(
        'select student_id from enrollments where id = $1',
        [id],
      )) as [{ student_id: string }];
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         values ($1, $2, '2026-01-10', '10:00', '12:00', 'completed', 'unassigned'),
                ($1, $2, '2026-01-10', '19:00', '21:00', 'completed', 'unassigned')`,
        [ctx.orgId, klass],
      );
      // 那天分校有人刷卡，沒紀錄的才算沒來
      const other = await one(
        "insert into students (org_id, name, grade) values ($1, '別人', 'J2')",
        [ctx.orgId],
      );
      await q(
        `insert into daily_checkins (org_id, student_id, checkin_date, campus_id, source)
         values ($1, $2, '2026-01-10', $3, 'scan')`,
        [ctx.orgId, other, daily],
      );
      const charged = () =>
        attendanceStatusesViaSql(pool!, {
          orgId: ctx.orgId,
          classId: klass,
          studentId: kid,
          enrollmentId: id,
          since: null,
        });
      expect(await charged()).toEqual(['absent']);
      if (via === '提前結束') await early(klass, '2026-01-17', '2026-01-17');
      else await auto();
      expect(await state(id)).toMatchObject({
        status: 'withdrawal',
        to: via === '提前結束' ? '2026-01-17' : END,
      });
      expect(await charged()).toEqual(['absent']);
    },
  );

  it('等繳費的申請：隔天真的改成退班的才取消；待繳費只收結束日的不動（#3477，同收班走 closeEnrollments）', async () => {
    const klass = await newClass('申請到期班');
    const active = await enroll(klass, 'active');
    const pending = await enroll(klass, 'pending_payment');
    const req = (enrollment: string) =>
      one(
        `insert into enrollment_requests (org_id, student_id, class_id, status, enrollment_id, requested_by)
         select org_id, student_id, class_id, 'awaiting_payment', id, $2 from enrollments where id = $1`,
        [enrollment, ctx.userId],
      );
    const a = await req(active);
    const p = await req(pending);
    const statuses = async () =>
      (
        await q<{ status: string }>(
          'select status::text from enrollment_requests where id = any($1) order by id = $2 desc',
          [[a, p], a],
        )
      ).map((r) => r.status);
    await auto(END);
    expect(await statuses()).toEqual(['awaiting_payment', 'awaiting_payment']);
    await auto();
    expect(await state(active)).toMatchObject({ status: 'withdrawal', to: END });
    expect(await state(pending)).toMatchObject({ status: 'pending_payment', to: END });
    expect(await statuses()).toEqual(['cancelled', 'awaiting_payment']);
  });

  it('自己先結束的：班還在上不動，班結束後跟全班一起改、日期留自己的；預定退班的一直不碰；晚於班結束日的收到班結束日', async () => {
    const klass = await newClass('各種結束日');
    const planned = await enroll(klass, 'active', { to: '2026-01-20' });
    await q(
      `insert into enrollment_withdrawal_plans (org_id, enrollment_id, last_day, reason, created_by)
       values ($1, $2, '2026-01-20', '搬家', $3)`,
      [ctx.orgId, planned, ctx.userId],
    );
    const own = await enroll(klass, 'active', { to: '2026-01-20' });
    const same = await enroll(klass, 'active', { to: END });
    const later = await enroll(klass, 'active', { to: '2026-03-31' });
    // 最後那天算到幾點：日子沒改的留著，改了的清掉
    await q("update enrollments set last_day_until = '15:00' where id = any($1)", [[own, later]]);
    await auto('2026-01-21');
    expect(await state(own)).toMatchObject({ status: 'active', was: null });
    expect(await runsOf(klass)).toEqual([]);

    await auto();
    expect(
      await q(
        `select id, to_char(last_day_until, 'HH24:MI') as until from enrollments
          where id = any($1) order by effective_to`,
        [[own, later]],
      ),
    ).toEqual([
      { id: own, until: '15:00' },
      { id: later, until: null },
    ]);
    expect(await state(planned)).toMatchObject({ status: 'active', to: '2026-01-20', was: null });
    expect(await state(own)).toMatchObject({
      status: 'withdrawal',
      to: '2026-01-20',
      was: 'active',
      was_to: '2026-01-20',
    });
    expect(await state(same)).toMatchObject({ status: 'withdrawal', to: END, was_to: END });
    expect(await state(later)).toMatchObject({
      status: 'withdrawal',
      to: END,
      was_to: '2026-03-31',
    });
  });

  it('提早收班時結束日還在未來：那天過了改退班，沿用那次收班；停權時收、之後復學的快照記在籍', async () => {
    const klass = await newClass('提早收班', '2026-06-30');
    const kept = await enroll(klass, 'active');
    const back = await enroll(klass, 'suspended', { changed: '2026-01-05' });
    await early(klass, '2026-01-10', END);
    await q(
      "update enrollments set status = 'active', status_changed_at = '2026-01-15' where id = $1",
      [back],
    );
    await auto();
    expect(await state(kept)).toMatchObject({ status: 'withdrawal', to: END, was: 'active' });
    expect(await state(back)).toMatchObject({ status: 'withdrawal', to: END, was: 'active' });
    expect(await runsOf(klass)).toEqual([
      { batch_id: expect.any(String), before: '2026-06-30', end: END },
    ]);
  });

  it('重開時沒勾回來的（班延到 3/31、他留在 1/30、有快照）：改退班，原本的結束日不變；新的人不動', async () => {
    const klass = await newClass('重開班', '2026-06-30');
    const stays = await enroll(klass, 'active');
    await early(klass, '2026-01-10', END);
    await q("update classes set end_date = '2026-03-31' where id = $1", [klass]);
    await q(
      "update class_end_runs set reopened_at = now(), reopened_to = '2026-03-31' where class_id = $1",
      [klass],
    );
    const fresh = await enroll(klass, 'active');
    await auto();
    expect(await state(stays)).toMatchObject({ status: 'withdrawal', to: END, was_to: null });
    expect(await state(fresh)).toMatchObject({ status: 'active', to: null, was: null });
    expect(await runsOf(klass)).toHaveLength(1); // 不多寫一次收班

    // 延後的那天也到了：原本那次已經重開，另記一次
    await auto('2026-04-01');
    expect(await state(fresh)).toMatchObject({ status: 'withdrawal', to: '2026-03-31' });
    expect(await runsOf(klass)).toHaveLength(2);
  });

  it('重開後快照已刪的（勾回來）：自己的結束日跟收班同一天、或是 2/15 → 班還在上，不動', async () => {
    const klass = await newClass('勾回來班', '2026-06-30');
    const same = await enroll(klass, 'active');
    const other = await enroll(klass, 'active');
    await early(klass, '2026-01-10', END);
    await q("update classes set end_date = '2026-03-31' where id = $1", [klass]);
    // 勾回來時由重開（#3469）刪快照、還原結束日
    await q('delete from enrollment_end_snapshots where enrollment_id = any($1)', [[same, other]]);
    await q('update enrollments set effective_to = $2 where id = $1', [same, END]);
    await q("update enrollments set effective_to = '2026-02-15' where id = $1", [other]);
    await auto('2026-02-16');
    expect(await state(same)).toMatchObject({ status: 'active', to: END, was: null });
    expect(await state(other)).toMatchObject({ status: 'active', to: '2026-02-15', was: null });
    expect(await runsOf(klass)).toHaveLength(1);
  });

  it('改報名不收結束日（#3559）：帶了 400、什麼都不改；只改備註照收，快照留著、到期照改退班', async () => {
    const klass = await newClass('不收結束日班', '2026-06-30');
    const kid = await enroll(klass, 'active');
    await early(klass, '2026-01-10', END);
    await q("update classes set end_date = '2026-03-31' where id = $1", [klass]);
    for (const effectiveTo of ['2026-02-15', '2020-01-01', null]) {
      await patch(kid, { effectiveTo, notes: '不該寫進去' }, 400);
    }
    const notes = async () => (await q('select notes from enrollments where id = $1', [kid]))[0];
    expect(await notes()).toEqual({ notes: null });
    expect(await state(kid)).toMatchObject({ to: END, was: 'active' });
    await patch(kid, { notes: '聊過了' });
    expect(await notes()).toEqual({ notes: '聊過了' });
    expect(await state(kid)).toMatchObject({ to: END, was: 'active' });
    await auto('2026-02-16');
    expect(await state(kid)).toMatchObject({ status: 'withdrawal', to: END });
  });

  it('提早收兩次的（先 1/25、再 1/15），重開到 3/31 沒勾回來：下次排程改退班', async () => {
    const klass = await newClass('收兩次班', '2026-06-30');
    const stays = await enroll(klass, 'active');
    await early(klass, '2026-01-10', '2026-01-25');
    await early(klass, '2026-01-12', '2026-01-15');
    await q("update classes set end_date = '2026-03-31' where id = $1", [klass]);
    await auto('2026-01-16');
    expect(await state(stays)).toMatchObject({
      status: 'withdrawal',
      to: '2026-01-15',
      was: 'active',
    });
    expect(await runsOf(klass)).toHaveLength(2);
  });

  it('不取消結束日之後的課與餐、不發通知；從通知排程進來，每分鐘那條（只送出）不做', async () => {
    const klass = await newClass('有補課的班');
    const e = await enroll(klass, 'active');
    const [{ student_id: kid }] = (await q<{ student_id: string }>(
      'select student_id from enrollments where id = $1',
      [e],
    )) as [{ student_id: string }];
    const session = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, '2026-02-03', '18:00', '19:00', 'scheduled', 'unassigned')`,
      [ctx.orgId, klass],
    );
    const meal = await one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
       values ($1, $2, $3, '2026-02-03', 80)`,
      [ctx.orgId, fx.campus, kid],
    );
    const opts = { today: NEXT, batchSize: 10, push: null, orgIds: [ctx.orgId] };
    await runPush(pool!, { ...opts, sendOnly: true });
    expect(await state(e)).toMatchObject({ status: 'active' });
    await runPush(pool!, opts);
    expect(await state(e)).toMatchObject({ status: 'withdrawal', to: END });
    expect(await q('select status from sessions where id = $1', [session])).toEqual([
      { status: 'scheduled' },
    ]);
    expect(await q('select ordered from meal_records where id = $1', [meal])).toEqual([
      { ordered: true },
    ]);
    expect(await q('select kind from notifications where org_id = $1', [ctx.orgId])).toEqual([]);
  });

  it('一班失敗，另一班照常處理；失敗那班整筆退回', async () => {
    const bad = await newClass('壞掉的班');
    const good = await newClass('正常的班');
    const badE = await enroll(bad, 'active');
    const goodE = await enroll(good, 'active');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // 寫報名那句（最後一步）遇到壞掉的班就丟錯
    const flaky = {
      query: pool!.query.bind(pool),
      connect: async () => {
        const db = await pool!.connect();
        return {
          query: async (sql: string, values?: unknown[]) => {
            if (
              sql.includes('update public.enrollments') &&
              JSON.stringify(values).includes(badE)
            ) {
              throw new Error('壞了');
            }
            return db.query(sql, values as never);
          },
          release: (err?: Error) => db.release(err),
        };
      },
    } as unknown as Pool;
    try {
      expect(await endFinishedClasses(flaky, NEXT, [ctx.orgId])).toBe(1);
      expect(log).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
    expect(await state(goodE)).toMatchObject({ status: 'withdrawal' });
    expect(await state(badE)).toMatchObject({ status: 'active', to: null, was: null });
    expect(await runsOf(bad)).toEqual([]);
    await auto(); // 下一輪補上
    expect(await state(badE)).toMatchObject({ status: 'withdrawal' });
  });

  it('並行：等鎖的時候班被延到 3/31 → 重查後不動', async () => {
    const klass = await newClass('剛延長的班');
    const e = await enroll(klass, 'active');
    const other = await pool!.connect();
    try {
      await other.query('BEGIN');
      await other.query("update classes set end_date = '2026-03-31' where id = $1", [klass]);
      const pending = auto();
      // 等到排程真的卡在這列班級的鎖上，才讓另一邊提交
      for (let i = 0; i < 100; i++) {
        const [w] = await q<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and query like '%from public.classes%for update%'`,
        );
        if (w!.n > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await other.query('COMMIT');
      expect(await pending).toBe(0);
    } finally {
      other.release();
    }
    expect(await state(e)).toMatchObject({ status: 'active', to: null, was: null });
  });

  it('報名列表：跟著班結束的標出來，自己退班的不標（寫「到期結束」還是「辦理退班」靠它）', async () => {
    const klass = await newClass('列表班');
    const withClass = await enroll(klass, 'active');
    const self = await enroll(klass, 'withdrawal', { to: '2026-01-10', changed: '2026-01-10' });
    await auto();
    const res = await app.request(`/api/enrollments?classId=${klass}&pageSize=50`, {}, env);
    expect(res.status, await res.clone().text()).toBe(200);
    const { data } = (await res.json()) as {
      data: Array<{ id: string; statusBeforeClassEnd: string | null }>;
    };
    expect(Object.fromEntries(data.map((r) => [r.id, r.statusBeforeClassEnd]))).toEqual({
      [withClass]: 'active',
      [self]: null,
    });
  });

  it('退費視窗：跟著班結束的寫班結束；自己退班的、收班前就辦退班的寫已退班', async () => {
    const klass = await newClass('退費班');
    const withClass = await enroll(klass, 'active');
    const self = await enroll(klass, 'withdrawal', { to: '2026-01-10', changed: '2026-01-10' });
    await auto();
    const before = await enroll(klass, 'withdrawal', { to: END, changed: '2026-01-05' });
    await q(
      `insert into enrollment_end_snapshots (org_id, enrollment_id, run_id, status, effective_to)
       select $1, $2, id, 'withdrawal', '2026-02-10' from class_end_runs where class_id = $3`,
      [ctx.orgId, before, klass],
    );
    const ended = async (e: string) => {
      const invoice = await one(
        `insert into invoices (org_id, campus_id, student_id)
         select org_id, $2, student_id from enrollments where id = $1`,
        [e, fx.campus],
      );
      await q(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount, period_month)
         values ($1, $2, 'tuition', 3000, '2026-01-01')`,
        [invoice, e],
      );
      const res = await app.request(`/api/invoices/${invoice}/refund-options`, {}, env);
      expect(res.status, await res.clone().text()).toBe(200);
      const body = (await res.json()) as { ended?: string; data?: { ended: string } };
      return body.data?.ended ?? body.ended;
    };
    expect(await ended(withClass)).toBe('class_ended');
    expect(await ended(self)).toBe('withdrawn');
    expect(await ended(before)).toBe('withdrawn');
  });

  it('待開單提醒：班結束後那期還沒開，跟著班結束的照算；自己退班的、停權跟著結束的不算', async () => {
    const cal = await one("insert into billing_calendars (org_id, name) values ($1, '學期制')", [
      ctx.orgId,
    ]);
    const tpl = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
       values ($1, '期繳', 'period', 15000, $2)`,
      [ctx.orgId, cal],
    );
    await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '冬季', '2026-01-01', '2026-03-31')`,
      [ctx.orgId, cal],
    );
    const klass = await newClass('期繳班');
    const ids = [
      await enroll(klass, 'active'),
      await enroll(klass, 'suspended', { changed: '2026-01-10' }),
      await enroll(klass, 'withdrawal', { to: '2026-01-10', changed: '2026-01-10' }),
    ];
    await q(
      "update enrollments set billing_mode = 'period', fee_template_id = $2 where id = any($1)",
      [ids, tpl],
    );
    const counts = async () => {
      const db = await pool!.connect();
      try {
        const [p] = await fetchUpcomingPeriods(db, [ctx.orgId], NEXT);
        const res = await app.request('/api/billing-periods', {}, env);
        const { data } = (await res.json()) as {
          data: Array<{ name: string; overlappingEnrollmentCount: number }>;
        };
        return [
          p!.pending_all,
          p!.pending_campus_ids.length,
          data.find((d) => d.name === '冬季')!.overlappingEnrollmentCount,
        ];
      } finally {
        db.release();
      }
    };
    expect(await counts()).toEqual([1, 1, 1]);
    await auto();
    expect(await counts()).toEqual([1, 1, 1]);
  });

  // 方案 0 元、沒談定金額的人，開帳不會開（`billing-run.ts`）→ 提醒也不能算他，不然關不掉（#3613）
  describe('待開單提醒：方案 0 元、沒談定金額的不算', () => {
    const setup = async () => {
      // 別則留下的期與報名不進這次的數
      await q("update enrollments set status = 'void' where org_id = $1", [ctx.orgId]);
      await q('delete from billing_periods where org_id = $1', [ctx.orgId]);
      const cal = await one('insert into billing_calendars (org_id, name) values ($1, $2)', [
        ctx.orgId,
        `公益 ${crypto.randomUUID()}`,
      ]);
      const plan = (name: string, amount: number) =>
        one(
          `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
           values ($1, $2, 'period', $3, $4)`,
          [ctx.orgId, `${name} ${cal}`, amount, cal],
        );
      const zero = await plan('公益班', 0);
      const normal = await plan('一般', 15000);
      const period = await one(
        `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
         values ($1, $2, '冬季', '2026-01-01', '2026-03-31')`,
        [ctx.orgId, cal],
      );
      const klass = await newClass(`公益班 ${cal}`);
      const kid = async (plan: string, agreed: number | null) => {
        const id = await enroll(klass, 'active');
        await q(
          "update enrollments set billing_mode = 'period', fee_template_id = $2, agreed_amount = $3 where id = $1",
          [id, plan, agreed],
        );
        return id;
      };
      return { zero, normal, period, kid };
    };
    /** 列表的人數、每日通知的人數（全分校、逐分校）；0＝不列、不通知 */
    const pending = async () => {
      const res = await app.request('/api/billing-periods/upcoming-unbilled', {}, env);
      expect(res.status, await res.clone().text()).toBe(200);
      const { data } = (await res.json()) as { data: Array<{ pendingEnrollmentCount: number }> };
      const db = await pool!.connect();
      try {
        const [p] = await fetchUpcomingPeriods(db, [ctx.orgId], NEXT);
        return [data[0]?.pendingEnrollmentCount ?? 0, p!.pending_all, p!.pending_campus_ids.length];
      } finally {
        db.release();
      }
    };

    it('只有這種人：不列、不通知；另有一般生只算一般生；免收生（談定 0）、談定 500 的照算。班結束前後一樣', async () => {
      const { zero, kid } = await setup();
      await kid(zero, null);
      await kid(zero, null);
      expect(await pending()).toEqual([0, 0, 0]);
      await auto();
      expect(await pending()).toEqual([0, 0, 0]);

      const more = await setup();
      await more.kid(more.zero, null);
      await more.kid(more.normal, null);
      await more.kid(more.normal, 0);
      await more.kid(more.zero, 500);
      // 方案本來就 0 元、又談定 0：也是免收生，要開 0 元單（#3631 二讀）
      await more.kid(more.zero, 0);
      expect(await pending()).toEqual([4, 4, 4]);
      await auto();
      expect(await pending()).toEqual([4, 4, 4]);
    });

    it('跟著班結束、報名時已經開過這期學費的：開帳不會再開，提醒也不算', async () => {
      const { normal, period, kid } = await setup();
      const id = await kid(normal, null);
      const [e] = await q<{ student_id: string }>(
        'select student_id from enrollments where id = $1',
        [id],
      );
      const invoice = await one(
        'insert into invoices (org_id, student_id, campus_id) values ($1, $2, $3)',
        [ctx.orgId, e!.student_id, fx.campus],
      );
      await q(
        `insert into invoice_items (invoice_id, enrollment_id, type, amount, billing_period_id)
         values ($1, $2, 'tuition', 15000, $3)`,
        [invoice, id, period],
      );
      expect(await pending()).toEqual([0, 0, 0]);
      await auto();
      expect(await pending()).toEqual([0, 0, 0]);
    });
  });

  /** 1 月開帳會開多少（預覽，整個機構） */
  const january = async () => {
    const res = await app.request(
      '/api/billing-runs/preview',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ periodMonth: '2026-01' }),
      },
      env,
    );
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { tuitionTotal: number }).tuitionTotal;
  };
  const beforeAndAfter = async (basis: 'sessions' | 'days', scheduled: boolean) => {
    await q('update organizations set proration_basis = $2 where id = $1', [ctx.orgId, basis]);
    // 別則留下的報名不進這次開帳
    await q("update enrollments set status = 'void' where org_id = $1", [ctx.orgId]);
    const klass = await newClass(`開帳班 ${basis} ${scheduled}`);
    if (scheduled) {
      for (const d of ['2026-01-02', '2026-01-09', '2026-01-16', '2026-01-23', '2026-01-30']) {
        await q(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
           values ($1, $2, $3, '18:00', '19:00', 'completed', 'unassigned')`,
          [ctx.orgId, klass, d],
        );
      }
    }
    await enroll(klass, 'active');
    const before = await january();
    await auto();
    return [before, await january()];
  };

  it('開帳金額：排程前後一樣，照原價 3,000（按堂）', async () => {
    expect(await beforeAndAfter('sessions', true)).toEqual([3000, 3000]);
  });

  it('開帳金額：排程前後一樣，照原價 3,000（按天）', async () => {
    expect(await beforeAndAfter('days', true)).toEqual([3000, 3000]);
  });
  it('開帳金額：排程前後一樣，照原價 3,000（按堂、沒排課也沒課表，退回照天數）', async () => {
    expect(await beforeAndAfter('sessions', false)).toEqual([3000, 3000]);
  });

  it('開帳金額：自己 1/20 就結束的，改退班之後補開也撈得到、金額一樣（按天）', async () => {
    await q("update organizations set proration_basis = 'days' where id = $1", [ctx.orgId]);
    await q("update enrollments set status = 'void' where org_id = $1", [ctx.orgId]);
    const klass = await newClass('自己先結束');
    await enroll(klass, 'active', { to: '2026-01-20' });
    // 金額多少由 #3511 的契約守，這裡只看前後相同
    const before = await january();
    expect(before).toBeGreaterThan(0);
    await auto();
    expect(await january()).toBe(before);
  });

  it('收班紀錄：提早收到同一天的沿用那筆；那次收班已經重開過的，另補一筆', async () => {
    const own = { to: '2026-01-20' };
    const kept = await newClass('沿用收班紀錄', '2026-06-30');
    await enroll(kept, 'active');
    const keptOwn = await enroll(kept, 'active', own);
    await early(kept, '2026-01-10', END);
    await auto();
    expect(await state(keptOwn)).toMatchObject({ status: 'withdrawal', was: 'active' });
    expect(await runsOf(kept)).toHaveLength(1);

    const reopened = await newClass('重開過的收班紀錄', '2026-06-30');
    await enroll(reopened, 'active');
    await enroll(reopened, 'active', own);
    await early(reopened, '2026-01-10', END);
    await q(
      "update class_end_runs set reopened_at = now(), reopened_to = '2026-06-30' where class_id = $1",
      [reopened],
    );
    await auto();
    expect(await runsOf(reopened)).toMatchObject([
      { before: '2026-06-30', end: END },
      { batch_id: null, before: END, end: END },
    ]);
  });

  it('只處理指定的機構', async () => {
    const klass = await newClass('別的機構跑時不動');
    const e = await enroll(klass, 'active');
    expect(await endFinishedClasses(pool!, NEXT, [crypto.randomUUID()])).toBe(0);
    expect(await state(e)).toMatchObject({ status: 'active', was: null });
  });

  // ── 隔天不該變樣的畫面（二讀 12-27）：這些路由自己看今天，日期照真的今天算 ──
  const now = getCurrentTaipeiDateString();
  const day = (n: number) => addDaysToDateString(now, n);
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
  const studentOf = async (id: string) =>
    (await q<{ id: string }>('select student_id as id from enrollments where id = $1', [id]))[0]!
      .id;

  it('從舊班複製名單：昨天結束的班，排程前後各狀態帶到的人一樣；自己退班的不混進來', async () => {
    const klass = await newClass('複製來源', day(-1));
    const kids = {
      active: await enroll(klass, 'active'),
      pending: await enroll(klass, 'pending_payment'),
      suspended: await enroll(klass, 'suspended', { changed: day(-10) }),
      left: await enroll(klass, 'withdrawal', { to: day(-20), changed: day(-20) }),
    };
    const names = new Map<string, string>();
    for (const [name, id] of Object.entries(kids)) names.set(await studentOf(id), name);
    const fee = await one(
      "insert into fee_templates (org_id, name, billing_mode, amount) values ($1, '月繳', 'monthly', 3000)",
      [ctx.orgId],
    );
    const copy = async (statuses: string[]) => {
      const target = await newClass(`複製目標 ${crypto.randomUUID()}`, day(90));
      const res = await call('/api/enrollments/copy-from-class', {
        sourceClassId: klass,
        targetClassId: target,
        statuses,
        billingMode: 'monthly',
        feeTemplateId: fee,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const rows = await q<{ id: string }>(
        'select student_id as id from enrollments where class_id = $1',
        [target],
      );
      return rows.map((x) => names.get(x.id)).sort();
    };
    const all = async () => [
      await copy(['active', 'pending_payment']),
      await copy(['suspended']),
      await copy(['withdrawal']),
    ];
    const before = await all();
    expect(before).toEqual([['active', 'pending'], ['suspended'], ['left']]);
    await auto(now);
    expect(await state(kids.active)).toMatchObject({ status: 'withdrawal' });
    expect(await all()).toEqual(before);
  });

  it('家長續課頁：兩期之間，排程前後看到的一樣、異動申請照送；自己提早結束的、停權的前後都不列', async () => {
    const cal = await one("insert into billing_calendars (org_id, name) values ($1, '續課')", [
      ctx.orgId,
    ]);
    await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '下期', $3, $4)`,
      [ctx.orgId, cal, day(10), day(100)],
    );
    // 沒掛期制的方案整批開帳不收，續課頁也不列（#3528）
    const fee = await one(
      `insert into fee_templates (org_id, name, billing_mode, amount, calendar_id)
       values ($1, '續課方案', 'period', 6000, $2)`,
      [ctx.orgId, cal],
    );
    const byPeriod = (klass: string) =>
      q(
        "update enrollments set billing_mode = 'period', fee_template_id = $2 where class_id = $1",
        [klass, fee],
      );
    const next = await newClass('下一班', day(100));
    const klass = await newClass('這一班', day(-1));
    await q('update classes set next_class_id = $2 where id = $1', [klass, next]);
    const stays = await enroll(klass, 'active');
    const early = await enroll(klass, 'active', { to: day(-5) });
    const paused = await enroll(klass, 'suspended', { changed: day(-10) });
    await byPeriod(klass);

    const seen = async (id: string) => {
      const childId = await studentOf(id);
      ctx.role = 'parent';
      ctx.children = [childId];
      try {
        const page = await call(`/api/me/renewal-preview?childId=${childId}`);
        expect(page.status, JSON.stringify(page.body)).toBe(200);
        const sent = await call('/api/me/renewal-requests', {
          childId,
          enrollmentId: id,
          kind: 'stop',
          detail: '契約',
        });
        await q('delete from renewal_requests where student_id = $1', [childId]);
        return { items: (page.body['data'] as { items: unknown[] }).items, sent: sent.status };
      } finally {
        ctx.role = 'admin';
        ctx.children = null;
      }
    };
    const before = [await seen(stays), await seen(early), await seen(paused)];
    expect(before[0]).toMatchObject({
      items: [{ currentClassName: '這一班', nextClassName: '下一班', upgraded: true }],
      sent: 201,
    });
    expect(before[1]).toMatchObject({ items: [] });
    expect(before[2]).toEqual({ items: [], sent: 404 });
    await auto(now);
    expect(await state(stays)).toMatchObject({ status: 'withdrawal' });
    expect(await state(paused)).toMatchObject({ status: 'withdrawal', was: 'suspended' });
    expect([await seen(stays), await seen(early), await seen(paused)]).toEqual(before);

    // 沒有下一班的：班收掉以後不會續原班（#3470）
    const alone = await newClass('沒有下一班', day(-1));
    const last = await enroll(alone, 'active');
    await byPeriod(alone);
    await auto(now);
    expect((await seen(last)).items).toEqual([]);
  });

  it('聯絡簿還沒寫：最後一堂沒寫的，排程後照樣在名單、每日人數與提醒裡', async () => {
    const klass = await newClass('聯絡簿班', day(-1));
    await q('update classes set uses_contact_book = true where id = $1', [klass]);
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '18:00', '19:00', 'completed', 'unassigned')`,
      [ctx.orgId, klass, day(-1)],
    );
    const stays = await enroll(klass, 'active');
    await enroll(klass, 'withdrawal', { to: day(-20), changed: day(-20) });
    const look = async () => {
      const list = await call(`/api/contact-book/missing?date=${day(-1)}`);
      const days = await call(
        `/api/contact-book/missing/summary?dateFrom=${day(-1)}&dateTo=${day(-1)}`,
      );
      // 這堂沒有老師：名單有人回 NO_TEACHER，沒人才回 NOTHING_MISSING
      const remind = await call('/api/contact-book/remind', {
        classId: klass,
        date: day(-1),
      });
      return [
        (list.body['data'] as { studentId: string }[]).map((r) => r.studentId),
        (days.body['data'] as { missingCount: number }[]).map((d) => d.missingCount),
        remind.body['code'],
      ];
    };
    const before = await look();
    expect(before).toEqual([[await studentOf(stays)], [1], 'NO_TEACHER']);
    await auto(now);
    expect(await look()).toEqual(before);
  });

  it('帳單頁「還沒開單」：從沒開過單的，排程前後都在；開過的、自己退班的、停權跟著結束的不在', async () => {
    const klass = await newClass('還沒開單班', day(-1));
    const never = await enroll(klass, 'active');
    const billed = await enroll(klass, 'active');
    const suspended = await enroll(klass, 'suspended', { changed: day(-10) });
    await enroll(klass, 'withdrawal', { to: day(-20), changed: day(-20) });
    const inv = await one(
      'insert into invoices (org_id, campus_id, student_id) values ($1, $2, $3)',
      [ctx.orgId, fx.campus, await studentOf(billed)],
    );
    await one(
      "insert into invoice_items (invoice_id, enrollment_id, type, amount) values ($1, $2, 'tuition', 3000)",
      [inv, billed],
    );
    const look = async () => {
      const res = await call(
        `/api/enrollments?classId=${klass}&hasInvoice=false&status=active&includeEnded=true`,
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return [
        (res.body['data'] as { id: string }[]).map((r) => r.id),
        (res.body['meta'] as { total: number }).total,
      ];
    };
    const before = await look();
    expect(before).toEqual([[never], 1]);
    await auto(now);
    expect(await state(suspended)).toMatchObject({ status: 'withdrawal', was: 'suspended' });
    expect(await look()).toEqual(before);
    // 沒說要含的照舊只給在籍
    const plain = await call(`/api/enrollments?classId=${klass}&hasInvoice=false&status=active`);
    expect(plain.body['data']).toEqual([]);
    // 只篩退班：結束前的狀態照樣帶著（報名進出靠它寫「到期結束」）
    const left = await call(`/api/enrollments?classId=${klass}&status=withdrawal`);
    const was = new Map(
      (left.body['data'] as { id: string; statusBeforeClassEnd: string | null }[]).map((r) => [
        r.id,
        r.statusBeforeClassEnd,
      ]),
    );
    expect([was.get(never), was.get(suspended)]).toEqual(['active', 'suspended']);
  });

  it('開帳後「沒設計費方式」的檢查：排程前後都報', async () => {
    const klass = await newClass('沒設計費班', day(-1));
    const kids = [await enroll(klass, 'active'), await enroll(klass, 'suspended')];
    await q('update enrollments set billing_mode = null where class_id = $1', [klass]);
    const look = async () => {
      const res = await call('/api/billing-runs/anomalies');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const found = res.body['enrollmentsWithoutBillingMode'] as { id: string }[];
      return kids.map((id) => found.some((f) => f.id === id));
    };
    expect(await look()).toEqual([true, false]);
    await auto(now);
    expect(await look()).toEqual([true, false]);
  });

  it('訂餐：隔天補改最後一天的餐，候選名單照舊，不選分校也存得進去', async () => {
    const klass = await newClass('訂餐班', day(-1));
    await q(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '18:00', '19:00', 'completed', 'unassigned')`,
      [ctx.orgId, klass, day(-1)],
    );
    const kid = await studentOf(await enroll(klass, 'active'));
    const suspended = await studentOf(await enroll(klass, 'suspended', { changed: day(-10) }));
    const look = async () => {
      const list = await call(`/api/meals?date=${day(-1)}`);
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      const saved = await call('/api/meals/batch', {
        date: day(-1),
        rows: [{ studentId: kid, ordered: true, unitPrice: 80 }],
      });
      await q('delete from meal_records where student_id = $1', [kid]);
      const ids = (list.body['data'] as { studentId: string }[]).map((r) => r.studentId);
      return [ids.includes(kid), ids.includes(suspended), saved.status, saved.body['code']];
    };
    const before = await look();
    expect(before).toEqual([true, false, 200, undefined]);
    await auto(now);
    expect(await look()).toEqual(before);
  });

  it('家長帳單頁：分校電話排程前後一樣；自己退班的沒有', async () => {
    await q("update campuses set phone = '02-2345-6789' where id = $1", [fx.campus]);
    const klass = await newClass('電話班', day(-1));
    const kids = [
      await studentOf(await enroll(klass, 'active')),
      await studentOf(await enroll(klass, 'withdrawal', { to: day(-20), changed: day(-20) })),
    ];
    const look = async () => {
      ctx.role = 'parent';
      ctx.children = kids;
      try {
        const out: unknown[] = [];
        for (const childId of kids) {
          const res = await call(`/api/me/billing?childId=${childId}`);
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          const { contacts } = res.body['meta'] as { contacts: { phone: string }[] };
          out.push(contacts.map((x) => x.phone));
        }
        return out;
      } finally {
        ctx.role = 'admin';
        ctx.children = null;
      }
    };
    const before = await look();
    expect(before).toEqual([['02-2345-6789'], []]);
    await auto(now);
    expect(await look()).toEqual(before);
  });

  it('試聽後沒報名的提醒：報了名、班已經結束的不提醒；報了又自己退班的照舊提醒', async () => {
    await q(
      'update organizations set application_review_days = 0, trial_followup_days = 2 where id = $1',
      [ctx.orgId],
    );
    const klass = await newClass('試聽後報名班', day(-1));
    const stays = await enroll(klass, 'active');
    const left = await enroll(klass, 'withdrawal', { to: day(-5), changed: day(-5) });
    const session = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       values ($1, $2, $3, '18:00', '19:00', 'completed', 'unassigned')`,
      [ctx.orgId, klass, day(-10)],
    );
    const trials: string[] = [];
    for (const e of [stays, left]) {
      const trial = await one(
        `insert into trial_requests (org_id, student_id, course_id, class_id, requested_by, status)
         values ($1, $2, $3, $4, $5, 'completed')`,
        [ctx.orgId, await studentOf(e), fx.course, klass, ctx.userId],
      );
      await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
        trial,
        session,
      ]);
      trials.push(trial);
    }
    const look = async () => {
      const { rows } = await pool!.query<{ dedupe_key: string }>(CANDIDATES_SQL, [
        now,
        [ctx.orgId],
        LOOKBACK_DAYS,
      ]);
      return trials.map((t) => rows.some((r) => r.dedupe_key.endsWith(t)));
    };
    const before = await look();
    expect(before).toEqual([false, true]);
    await auto(now);
    expect(await look()).toEqual(before);
  });
});
