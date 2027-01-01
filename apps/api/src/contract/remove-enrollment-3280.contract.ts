import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { normalizeCardCode } from '../lib/checkin-cards';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * 移除報名（擁有者 2026-12-24 R18，#3280），對真的本機 PostgREST＋Postgres 跑：三種擋、帳單整張作廢或
 * 只拿明細、堂數與申請一起收、移除後機台拒刷。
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

const ctx = { orgId: '', userId: '', finance: false };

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
      // 移除本身只看 manage_students；預覽有帳單金額，另外要財務。管理員改成普通／高級後（#3705，
      // 取代 R18「沒有財務權限也能移除」）能移除的都是高級、兩個都有，這裡分開只為驗各自的門
      set(
        'permissions',
        PERMISSIONS.filter((p) => ctx.finance || p !== 'manage_finance'),
      );
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', null);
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

run('移除報名（#3280）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const past = addDaysToDateString(day, -7);
  const fx = { campus: '', course: '', math: '', art: '', student: '' };
  const CARD = 'CK1-CCCCDDDDEEEEFFFF';

  const send = (path: string, method: string, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
  const enroll = (klass: string, from = '2026-01-01', status = 'pending_payment') =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, agreed_amount, effective_from)
       values ($1, $2, $3, $4, 'monthly', 3000, $5)`,
      [ctx.orgId, klass, fx.student, status, from],
    );
  /** 一張帳單；明細 `[類型, 金額, 報名]` */
  const bill = async (items: Array<[string, number, string | null]>) => {
    const id = await one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $3, $4)`,
      [ctx.orgId, fx.student, day, ctx.userId],
    );
    for (const [type, amount, enrollment] of items) {
      await q(
        'insert into invoice_items (invoice_id, type, amount, enrollment_id) values ($1, $2, $3, $4)',
        [id, type, amount, enrollment],
      );
    }
    return id;
  };
  const pay = (invoice: string, amount: number, kind = 'payment'): Promise<unknown> =>
    q(
      `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
       values ($1, $2, $3, $4, $5, 'cash', $6)`,
      [ctx.orgId, invoice, kind, amount, day, ctx.userId],
    );
  const mark = async (klass: string, date: string, status: string) => {
    const event = await one(
      `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
       values ($1, 'session', '課', $2, '10:00', '11:00', $3)`,
      [ctx.orgId, date, fx.campus],
    );
    const session = await one(
      `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
       values ($1, $2, $3, '10:00', '11:00', 'scheduled', 'unassigned', $4)`,
      [ctx.orgId, klass, date, event],
    );
    await q(
      `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
       values ($1, $2, $3, $4, 'admin')`,
      [ctx.orgId, event, fx.student, status],
    );
    return session;
  };
  const preview = async (id: string) => {
    ctx.finance = true;
    try {
      const res = await send(`/api/enrollments/${id}/removal`, 'GET');
      return ((await res.json()) as { data: any }).data;
    } finally {
      ctx.finance = false;
    }
  };
  const remove = async (id: string, todayMeal?: 'cancel' | 'keep') => {
    const query = todayMeal ? `?todayMeal=${todayMeal}` : '';
    const res = await send(`/api/enrollments/${id}${query}`, 'DELETE');
    return {
      status: res.status,
      error: res.status === 204 ? null : ((await res.json()) as { error: string }).error,
    };
  };
  const statusOf = async (table: string, id: string) =>
    (await q<{ status: string }>(`select status::text from ${table} where id = $1`, [id]))[0]!
      .status;
  const invoiceOf = async (id: string) =>
    (
      await q<{ voided: boolean; total: number }>(
        `select i.voided_at is not null as voided,
                (select coalesce(sum(amount), 0)::int from invoice_items where invoice_id = i.id) as total
           from invoices i where i.id = $1`,
        [id],
      )
    )[0]!;
  const count = async (table: string) =>
    Number(
      (await q<{ n: string }>(`select count(*) n from ${table} where org_id = $1`, [ctx.orgId]))[0]!
        .n,
    );
  const scan = async () => {
    const res = await send('/api/daily-checkins', 'POST', {
      cardCode: CARD,
      checkinDate: day,
      campusId: fx.campus,
      source: 'scan',
    });
    return { status: res.status, code: ((await res.json()) as { code?: string }).code };
  };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3280 契約：移除報名')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.campus = await one(
      "insert into campuses (org_id, name, card_periods) values ($1, '本校', '{(2000-01-01 00:00+08,)}')",
      [ctx.orgId],
    );
    fx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.orgId, fx.campus, subject],
    );
    for (const key of ['math', 'art'] as const) {
      fx[key] = await one(
        'insert into classes (org_id, campus_id, course_id, name) values ($1, $2, $3, $4)',
        [ctx.orgId, fx.campus, fx.course, key],
      );
    }
    fx.student = await one("insert into students (org_id, name, grade) values ($1, '小明', 'J1')", [
      ctx.orgId,
    ]);
    await q('insert into checkin_cards (org_id, student_id, code) values ($1, $2, $3)', [
      ctx.orgId,
      fx.student,
      normalizeCardCode(CARD),
    ]);
    app = (await import('../index')).default as never;
  }, 120_000);

  const clear = async () => {
    for (const table of [
      'meal_records',
      'attendance_records',
      'daily_checkins',
      'payment_reports',
      'enrollment_requests',
      'trial_requests',
      'session_packs',
      'sessions',
      'events',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    // 連明細、收款一起（cascade）；先於報名，作廢的明細不能被改成沒有報名
    await q('delete from invoices where org_id = $1', [ctx.orgId]);
    await q('delete from enrollments where org_id = $1', [ctx.orgId]);
  };
  beforeEach(clear);

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
      'checkin_cards',
      'notifications',
      'audit_logs',
      'students',
      'classes',
      'courses',
      'subjects',
      'campuses',
    ]) {
      await q(`delete from ${table} where org_id = $1`, [ctx.orgId]);
    }
    await q('delete from organizations where id = $1', [ctx.orgId]);
  });

  it('只有這班：整張作廢、報名標作廢；到班卡留著；沒有別班時機台拒刷，另報一班就能刷', async () => {
    const id = await enroll(fx.math, day);
    const invoice = await bill([
      ['tuition', 3000, id],
      ['adjustment', -500, null],
    ]);
    // 早上刷過卡、當天還沒課：不擋（取代 #3211）
    expect((await scan()).status).toBe(201);

    expect(await preview(id)).toMatchObject({
      blocked: null,
      invoices: [{ id: invoice, action: 'void', amount: 2500 }],
      lastClassWithCard: true,
    });
    expect(await remove(id)).toEqual({ status: 204, error: null });
    expect(await statusOf('enrollments', id)).toBe('void');
    // 明細留著，看得到當初開了什麼
    expect(await invoiceOf(invoice)).toEqual({ voided: true, total: 2500 });
    expect(await count('daily_checkins')).toBe(1);
    expect(
      await q('select 1 from checkin_cards where org_id = $1 and revoked_at is null', [ctx.orgId]),
    ).toHaveLength(1);
    expect(await scan()).toEqual({ status: 403, code: 'CARD_BLOCKED' });

    // 同一班也能重新報
    await enroll(fx.math);
    expect((await scan()).status).toBe(201);
    expect(await remove(id)).toEqual({ status: 409, error: 'changed' });
  });

  it('同一張還有別班與餐費：只拿掉這班的明細，別班照讀', async () => {
    const id = await enroll(fx.math);
    const other = await enroll(fx.art);
    const invoice = await bill([
      ['tuition', 3000, id],
      ['tuition', 4000, other],
      ['meal', 650, null],
    ]);
    expect(await preview(id)).toMatchObject({
      blocked: null,
      invoices: [{ id: invoice, action: 'trim', amount: 3000 }],
      lastClassWithCard: false,
    });
    expect((await remove(id)).status).toBe(204);
    expect(await invoiceOf(invoice)).toEqual({ voided: false, total: 4650 });
    expect(await statusOf('enrollments', other)).toBe('pending_payment');
    expect((await scan()).status).toBe(201);
  });

  it.each([
    ['收過錢', (_id: string, invoice: string): Promise<unknown> => pay(invoice, 1000), 'paid'],
    [
      '收了又全退',
      async (_id: string, invoice: string): Promise<unknown> => {
        await pay(invoice, 1000);
        return pay(invoice, 1000, 'refund');
      },
      'paid',
    ],
    [
      '家長回報已轉帳、還沒對帳',
      (_id: string, invoice: string): Promise<unknown> =>
        q(
          'insert into payment_reports (org_id, invoice_id, student_id, reported_by) values ($1, $2, $3, $4)',
          [ctx.orgId, invoice, fx.student, ctx.userId],
        ),
      'reported',
    ],
    [
      // 班級名單照這個代碼給不給「改辦退班」：先對帳（#3488）
      '收了又全退、家長又回報轉帳還沒對帳',
      async (_id: string, invoice: string): Promise<unknown> => {
        await pay(invoice, 500);
        await pay(invoice, 500, 'refund');
        return q(
          'insert into payment_reports (org_id, invoice_id, student_id, reported_by) values ($1, $2, $3, $4)',
          [ctx.orgId, invoice, fx.student, ctx.userId],
        );
      },
      'reported',
    ],
    ['來上過課', (): Promise<unknown> => mark(fx.math, past, 'present'), 'attended'],
  ] as const)('擋：%s → 409，什麼都沒改', async (_label, arrange, code) => {
    const id = await enroll(fx.math);
    const invoice = await bill([['tuition', 3000, id]]);
    await arrange(id, invoice);
    expect(await preview(id)).toMatchObject({ blocked: { code } });
    expect(await remove(id)).toEqual({ status: 409, error: code });
    expect(await statusOf('enrollments', id)).toBe('pending_payment');
    expect(await invoiceOf(invoice)).toEqual({ voided: false, total: 3000 });
  });

  it('拿掉這班後帳單會變負數（折扣是給這班的）→ 擋', async () => {
    const id = await enroll(fx.math);
    await bill([
      ['tuition', 3000, id],
      ['meal', 100, null],
      ['adjustment', -500, null],
    ]);
    expect(await remove(id)).toEqual({ status: 409, error: 'adjustment' });
  });

  it('只看這次報名期間、這個班：以前上過、別班上過、試聽來過都不擋；缺席與請假一起清', async () => {
    const id = await enroll(fx.math, past);
    await mark(fx.math, addDaysToDateString(past, -1), 'present');
    await mark(fx.art, past, 'present');
    const tried = await mark(fx.math, past, 'present');
    const trial = await one(
      `insert into trial_requests (org_id, student_id, course_id, status, requested_by)
       values ($1, $2, $3, 'completed', $4)`,
      [ctx.orgId, fx.student, fx.course, ctx.userId],
    );
    await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
      trial,
      tried,
    ]);
    await mark(fx.math, addDaysToDateString(past, 1), 'absent');
    await mark(fx.math, addDaysToDateString(past, 2), 'on_leave');
    expect(await count('attendance_records')).toBe(5);

    expect((await remove(id)).status).toBe(204);
    expect(await count('attendance_records')).toBe(3);
    expect(
      await q("select 1 from attendance_records where org_id = $1 and status <> 'present'", [
        ctx.orgId,
      ]),
    ).toEqual([]);
  });

  it('堂數制沒收錢沒上課：連堂數一起移除；線上申請一起取消', async () => {
    const id = await enroll(fx.math);
    const invoice = await bill([['session_pack', 6000, id]]);
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, invoice_item_id)
       select $1, $2, 12, id from invoice_items where invoice_id = $3`,
      [ctx.orgId, id, invoice],
    );
    const request = await one(
      `insert into enrollment_requests (org_id, student_id, class_id, status, enrollment_id, requested_by)
       values ($1, $2, $3, 'awaiting_payment', $4, $5)`,
      [ctx.orgId, fx.student, fx.math, id, ctx.userId],
    );
    expect((await remove(id)).status).toBe(204);
    expect(await count('session_packs')).toBe(0);
    expect((await invoiceOf(invoice)).voided).toBe(true);
    expect(await statusOf('enrollment_requests', request)).toBe('cancelled');
  });

  it('移除的同時正在收款：等收款寫完再判斷 → 擋，錢與報名都在', async () => {
    const id = await enroll(fx.math);
    const invoice = await bill([['tuition', 3000, id]]);
    const cashier = await pool!.connect();
    try {
      await cashier.query('begin');
      await cashier.query('select 1 from invoices where id = $1 for update', [invoice]);
      const pending = remove(id);
      await new Promise((done) => setTimeout(done, 300));
      await cashier.query(
        `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
         values ($1, $2, 'payment', 3000, $3, 'cash', $4)`,
        [ctx.orgId, invoice, day, ctx.userId],
      );
      await cashier.query('commit');
      expect(await pending).toEqual({ status: 409, error: 'paid' });
    } finally {
      await cashier.query('rollback').catch(() => undefined);
      cashier.release();
    }
    expect(await invoiceOf(invoice)).toEqual({ voided: false, total: 3000 });
  });

  describe('之後的餐（#3494）', () => {
    const d = (n: number) => addDaysToDateString(day, n);
    const lesson = async (klass: string, date: string) => {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '10:00', '11:00', $3)`,
        [ctx.orgId, date, fx.campus],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '10:00', '11:00', 'scheduled', 'unassigned', $4)`,
        [ctx.orgId, klass, date, event],
      );
    };
    const meal = (date: string, item: string | null = null, price = 80) =>
      q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $5, $4)`,
        [ctx.orgId, fx.student, date, item, price],
      );
    const ordered = async () =>
      (
        await q<{ d: string }>(
          'select meal_date::text as d from meal_records where org_id = $1 and ordered order by 1',
          [ctx.orgId],
        )
      ).map((r) => r.d);
    const mealItem = async (invoice: string) =>
      (
        await q<{ id: string }>(
          "select id from invoice_items where invoice_id = $1 and type = 'meal'",
          [invoice],
        )
      )[0]!.id;
    const clearMeals = () => q('delete from meal_records where org_id = $1', [ctx.orgId]);

    it('單上的重現：7 天後那班有課、訂了餐 → 移除後那餐取消；以前吃過的不動', async () => {
      const e = await enroll(fx.math);
      await lesson(fx.math, d(7));
      await meal(d(-3));
      await meal(d(7));
      expect((await preview(e)).meals).toEqual([
        { date: d(7), unitPrice: 80, today: false, invoiceId: null, campusNames: [] },
      ]);
      expect(await remove(e)).toMatchObject({ status: 204 });
      expect(await ordered()).toEqual([d(-3)]);
    });

    it('那天還有別班的課就留著，別班在待繳費也一樣', async () => {
      const e = await enroll(fx.math);
      const art = await enroll(fx.art);
      for (const n of [7, 8, 9]) await lesson(fx.math, d(n));
      for (const n of [7, 8]) await lesson(fx.art, d(n));
      for (const n of [7, 8, 9]) await meal(d(n));
      const days = async () => (await preview(e)).meals.map((m: { date: string }) => m.date);
      expect(await days()).toEqual([d(9)]);
      await q("update enrollments set status = 'active' where id = $1", [art]);
      expect(await days()).toEqual([d(9)]);
      expect(await remove(e)).toMatchObject({ status: 204 });
      expect(await ordered()).toEqual([d(7), d(8)]);
    });

    it('同一天兩校都有課（#3468）：餐訂在移除那校 → 留著、預覽寫哪校還有課；訂在另一校 → 不列、不動，那天哪裡都沒課也一樣（#3764）；這校的、哪裡都沒課的照舊取消', async () => {
      const e = await enroll(fx.math);
      const campus = await one("insert into campuses (org_id, name) values ($1, '分校')", [
        ctx.orgId,
      ]);
      const far = await one(
        `insert into classes (org_id, campus_id, course_id, name)
         select org_id, $2, course_id, '別校的班' from classes where id = $1`,
        [fx.art, campus],
      );
      await enroll(far, '2026-01-01', 'active');
      for (const n of [7, 8, 9, 10]) {
        await lesson(fx.math, d(n));
        if (n < 9) await lesson(far, d(n));
        await q(
          `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
           values ($1, $2, $3, $4, 80)`,
          [ctx.orgId, n === 8 || n === 10 ? campus : fx.campus, fx.student, d(n)],
        );
      }
      expect((await preview(e)).meals).toEqual([
        { date: d(7), unitPrice: 80, today: false, invoiceId: null, campusNames: ['分校'] },
        { date: d(9), unitPrice: 80, today: false, invoiceId: null, campusNames: [] },
      ]);
      expect(await remove(e)).toMatchObject({ status: 204 });
      expect(await ordered()).toEqual([d(7), d(8), d(10)]);
    });

    it('今天有訂餐：沒選不能移除、什麼都沒動；選不取消就留著，選取消就取消', async () => {
      const e = await enroll(fx.math);
      await meal(day);
      await meal(d(1));
      expect((await preview(e)).meals).toMatchObject([{ today: true }, { today: false }]);
      expect(await remove(e)).toEqual({ status: 409, error: 'today-meal' });
      expect(await ordered()).toEqual([day, d(1)]);
      expect(await statusOf('enrollments', e)).toBe('pending_payment');
      expect(await remove(e, 'keep')).toMatchObject({ status: 204 });
      expect(await ordered()).toEqual([day]);

      const again = await enroll(fx.math);
      expect(await remove(again, 'cancel')).toMatchObject({ status: 204 });
      expect(await ordered()).toEqual([]);
    });

    it('今天這班自己有課：今天的餐照樣要選，選取消就取消、選不取消就留著', async () => {
      await lesson(fx.math, day);
      for (const [choice, after] of [
        ['cancel', []],
        ['keep', [day]],
      ] as const) {
        const e = await enroll(fx.math);
        await meal(day);
        expect((await preview(e)).meals).toMatchObject([{ date: day, today: true }]);
        expect(await remove(e)).toEqual({ status: 409, error: 'today-meal' });
        expect(await remove(e, choice)).toMatchObject({ status: 204 });
        expect(await ordered(), choice).toEqual(after);
        await clearMeals();
      }
    });

    it('同一張還有別班的 0 元學費：只拿掉這班，別班的明細留著', async () => {
      const e = await enroll(fx.math);
      const art = await enroll(fx.art, '2026-01-01', 'active');
      const id = await bill([
        ['tuition', 3000, e],
        ['tuition', 0, art],
      ]);
      expect((await preview(e)).invoices).toMatchObject([{ action: 'trim', amount: 3000 }]);
      expect(await remove(e)).toMatchObject({ status: 204 });
      expect(await invoiceOf(id)).toEqual({ voided: false, total: 0 });
      expect(
        await q('select enrollment_id from invoice_items where invoice_id = $1', [id]),
      ).toEqual([{ enrollment_id: art }]);
    });

    it('餐費單價 0 元：餐全取消就整張作廢；還有吃過的就留著', async () => {
      for (const eaten of [false, true]) {
        const e = await enroll(fx.math);
        const id = await bill([
          ['tuition', 3000, e],
          ['meal', 0, null],
        ]);
        await meal(d(7), await mealItem(id), 0);
        if (eaten) await meal(d(-3), await mealItem(id), 0);
        expect(await remove(e)).toMatchObject({ status: 204 });
        expect(await invoiceOf(id)).toEqual({ voided: !eaten, total: eaten ? 0 : 3000 });
        await clearMeals();
      }
    });

    it('只有餐費的帳單正在收款時移除：等收款寫完再判斷，收過錢的不作廢', async () => {
      const e = await enroll(fx.math);
      const id = await bill([['meal', 80, null]]);
      await meal(d(7), await mealItem(id));
      const cashier = await pool!.connect();
      try {
        await cashier.query('begin');
        await cashier.query('select 1 from invoices where id = $1 for update', [id]);
        const { rows } = await cashier.query('select pg_backend_pid() as pid');
        const pending = remove(e);
        // 等到移除真的卡在這張帳單上，才寫收款
        await vi.waitFor(
          async () =>
            expect(
              await q('select 1 from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))', [
                rows[0].pid,
              ]),
            ).not.toHaveLength(0),
          { timeout: 5000, interval: 50 },
        );
        await cashier.query(
          `insert into payment_records (org_id, invoice_id, kind, amount, paid_at, method, recorded_by)
           values ($1, $2, 'payment', 80, $3, 'cash', $4)`,
          [ctx.orgId, id, day, ctx.userId],
        );
        await cashier.query('commit');
        expect(await pending).toMatchObject({ status: 204 });
      } finally {
        await cashier.query('rollback').catch(() => undefined);
        cashier.release();
      }
      expect(await invoiceOf(id)).toEqual({ voided: false, total: 0 });
      expect(await ordered()).toEqual([]);
    });

    it('同一張有學費和餐費、餐全取消：整張作廢不留 0 元，作廢單看得到原本的金額', async () => {
      const e = await enroll(fx.math);
      const id = await bill([
        ['tuition', 3000, e],
        ['meal', 160, null],
      ]);
      for (const n of [7, 8]) await meal(d(n), await mealItem(id));
      expect((await preview(e)).invoices).toMatchObject([{ id, action: 'void', amount: 3160 }]);
      expect(await remove(e)).toMatchObject({ status: 204 });
      expect(await invoiceOf(id)).toEqual({ voided: true, total: 3160 });
      expect(await ordered()).toEqual([]);
    });

    it('同一張還有吃過的餐：拿掉學費與取消的餐，吃過的照收', async () => {
      const e = await enroll(fx.math);
      const id = await bill([
        ['tuition', 3000, e],
        ['meal', 160, null],
      ]);
      await meal(d(-3), await mealItem(id));
      await meal(d(7), await mealItem(id));
      expect((await preview(e)).invoices).toMatchObject([{ action: 'trim', amount: 3000 }]);
      expect(await remove(e)).toMatchObject({ status: 204 });
      expect(await invoiceOf(id)).toEqual({ voided: false, total: 80 });
      expect(await ordered()).toEqual([d(-3)]);
    });

    it('今天的餐是帳單上最後一筆：選取消才整張作廢，選不取消就照收', async () => {
      for (const [choice, after] of [
        ['cancel', { voided: true, total: 3080 }],
        ['keep', { voided: false, total: 80 }],
      ] as const) {
        const e = await enroll(fx.math);
        const id = await bill([
          ['tuition', 3000, e],
          ['meal', 80, null],
        ]);
        await meal(day, await mealItem(id));
        expect(await remove(e, choice)).toMatchObject({ status: 204 });
        expect(await invoiceOf(id), choice).toEqual(after);
        await clearMeals();
      }
    });

    it('扣掉餐之後會變負數（折扣還在）：擋，什麼都沒動', async () => {
      const e = await enroll(fx.math);
      const id = await bill([
        ['tuition', 3000, e],
        ['meal', 160, null],
        ['adjustment', -100, null],
      ]);
      await meal(d(-3), await mealItem(id));
      await meal(d(7), await mealItem(id));
      expect(await remove(e)).toEqual({ status: 409, error: 'adjustment' });
      expect(await invoiceOf(id)).toEqual({ voided: false, total: 3060 });
      expect(await ordered()).toEqual([d(-3), d(7)]);
    });

    it.each<[string, (id: string) => Promise<unknown>, boolean]>([
      ['沒收過錢：作廢', async () => undefined, true],
      ['收過錢：不作廢，照多繳處理', (id) => pay(id, 80), false],
      [
        '收了又退完：不作廢',
        async (id) => {
          await pay(id, 80);
          await pay(id, 80, 'refund');
        },
        false,
      ],
      [
        '家長回報已轉帳還沒對帳：不作廢',
        (id) =>
          q('insert into payment_reports (org_id, invoice_id, student_id) values ($1, $2, $3)', [
            ctx.orgId,
            id,
            fx.student,
          ]),
        false,
      ],
      [
        '家長回報已經處理完（沒收到）：作廢',
        (id) =>
          q(
            `insert into payment_reports (org_id, invoice_id, student_id, status, resolved_at)
             values ($1, $2, $3, 'dismissed', now())`,
            [ctx.orgId, id, fx.student],
          ),
        true,
      ],
    ])('餐費另外開一張、餐全取消——%s', async (_name, prepare, voided) => {
      const e = await enroll(fx.math);
      const id = await bill([['meal', 80, null]]);
      await meal(d(7), await mealItem(id));
      await prepare(id);
      expect((await preview(e)).invoices).toHaveLength(voided ? 1 : 0);
      expect(await remove(e)).toMatchObject({ status: 204 });
      expect(await invoiceOf(id)).toEqual({ voided, total: voided ? 80 : 0 });
      expect(await ordered()).toEqual([]);
    });
  });
});
