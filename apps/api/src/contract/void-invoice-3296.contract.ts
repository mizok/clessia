import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';
import { addDaysToDateString } from '../lib/taipei-date';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';
import { STUDENT_CAMPUS_SQL } from '../test-utils/student-campus-sql';

/**
 * 作廢帳單（#898）＋待繳費的報名當下二選一（擁有者 2026-12-24 R20，#3296），對真的本機 PostgREST＋Postgres 跑：
 * 沒選不能作廢、重開一張帶著內容／堂數／餐費／家長回報、0 元直接正式、他不報了走移除、一半失敗整筆退回。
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

const ctx = { orgId: '', userId: '', permissions: [...PERMISSIONS] as string[] };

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

run('作廢帳單（#898、#3296）', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = { ENVIRONMENT: 'contract', WEB_URL: 'http://localhost:4200', ALLOWED_ORIGINS: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  const past = addDaysToDateString(day, -7);
  const fx = { campus: '', course: '', math: '', art: '', student: '' };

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
  const voidIt = async (id: string, pending?: object, reason = '開錯金額') => {
    const res = await send(`/api/invoices/${id}/void`, 'POST', { reason, pending });
    const body = (await res.json()) as { code?: string; data?: any; reopened?: any };
    return { status: res.status, code: body.code, data: body.data, reopened: body.reopened };
  };
  const preview = async (id: string) =>
    ((await (await send(`/api/invoices/${id}/void-preview`, 'GET')).json()) as { data: any }).data;
  const itemsOf = (invoice: string) =>
    q<{ id: string; type: string; amount: number; enrollment_id: string | null; note: string }>(
      `select id, type::text, amount::int as amount, enrollment_id, note from invoice_items
        where invoice_id = $1 order by amount desc`,
      [invoice],
    );
  const invoiceCount = async () =>
    (await q('select 1 from invoices where org_id = $1', [ctx.orgId])).length;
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
  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#3296 契約：作廢帳單')", []);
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
  beforeEach(async () => {
    ctx.permissions = [...PERMISSIONS];
    await clear();
  });

  afterAll(async () => {
    if (!ctx.orgId) return;
    await clear();
    for (const table of [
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

  it('收過錢沒退乾淨、退多了、已作廢、堂數已正式：都擋，帳單沒動', async () => {
    const e = await enroll(fx.math, '2026-01-01', 'active');
    const paid = await bill([['tuition', 3000, e]]);
    await pay(paid, 1000);
    expect(await voidIt(paid)).toMatchObject({ status: 409, code: 'NET_PAID_NONZERO' });
    const over = await bill([['tuition', 3000, e]]);
    await pay(over, 500, 'refund');
    expect(await voidIt(over)).toMatchObject({ status: 409, code: 'NET_PAID_NONZERO' });
    const pack = await bill([['session_pack', 4000, e]]);
    await q(
      `insert into session_packs (org_id, enrollment_id, purchased_count, invoice_item_id)
       values ($1, $2, 8, $3)`,
      [ctx.orgId, e, (await itemsOf(pack))[0]!.id],
    );
    expect(await voidIt(pack)).toMatchObject({ status: 409, code: 'HAS_SESSION_PACK' });
    for (const id of [paid, over, pack]) expect((await invoiceOf(id)).voided).toBe(false);

    const ok = await bill([['tuition', 3000, e]]);
    expect(await voidIt(ok, undefined, '   ')).toMatchObject({ status: 400 });
    expect(await voidIt(ok, undefined, '  開錯月  ')).toMatchObject({
      status: 200,
      reopened: null,
      data: { status: 'void', voidReason: '開錯月', voidedBy: ctx.userId, total: 3000 },
    });
    expect(await voidIt(ok)).toMatchObject({ status: 409, code: 'ALREADY_VOIDED' });
    expect(await statusOf('enrollments', e)).toBe('active');
  });

  it('正式學生的帳單照舊：直接作廢、餐費回到未結算；多帶選擇會擋', async () => {
    const e = await enroll(fx.math, '2026-01-01', 'active');
    const id = await bill([
      ['tuition', 3000, e],
      ['meal', 800, null],
    ]);
    const mealItem = (await itemsOf(id)).find((i) => i.type === 'meal')!.id;
    const meal = await one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80, $4)`,
      [ctx.orgId, fx.student, day, mealItem],
    );
    expect(await preview(id)).toMatchObject({ pending: [] });
    expect(await voidIt(id, { kind: 'reopen' })).toMatchObject({
      status: 409,
      code: 'CHOICE_STALE',
    });
    expect(await voidIt(id)).toMatchObject({ status: 200, reopened: null });
    expect(await q('select invoice_item_id from meal_records where id = $1', [meal])).toEqual([
      { invoice_item_id: null },
    ]);
  });

  it('待繳費：沒選不能作廢；手上還有別張帳單的不用選', async () => {
    const e = await enroll(fx.math);
    const first = await bill([['tuition', 3000, e]]);
    expect(await preview(first)).toEqual({
      pending: [{ id: e, className: 'math', studentName: '小明' }],
      removalBlocked: null,
      withdrawFirst: null,
      remaining: null,
      remainingIfTodayCancelled: null,
      lastClassWithCard: false,
      waived: 0,
      suspendedDeducted: [],
      meals: [],
    });
    expect(await voidIt(first)).toMatchObject({ status: 409, code: 'CHOICE_REQUIRED' });
    expect((await invoiceOf(first)).voided).toBe(false);

    const second = await bill([['tuition', 3000, e]]);
    expect(await preview(first)).toMatchObject({ pending: [] });
    expect(await voidIt(first)).toMatchObject({ status: 200, reopened: null });
    // 只剩這一張了，又要選
    expect(await voidIt(second)).toMatchObject({ status: 409, code: 'CHOICE_REQUIRED' });
  });

  it('重開：同單別班、餐費、堂數、家長回報一起帶過去；改過的金額生效，舊的作廢', async () => {
    const math = await enroll(fx.math);
    const art = await enroll(fx.art, '2026-01-01', 'active');
    const old = await bill([
      ['session_pack', 4000, math],
      ['tuition', 3000, art],
      ['meal', 800, null],
      ['adjustment', -500, null],
    ]);
    await q("update invoices set due_date = $2, note = '分兩次繳' where id = $1", [old, past]);
    const [packItem, artItem, mealItem] = await itemsOf(old);
    await q("update invoice_items set note = '按 8/12 堂' where id = any($1)", [
      [packItem!.id, artItem!.id],
    ]);
    const pack = await one(
      `insert into session_packs (org_id, enrollment_id, purchased_count, invoice_item_id)
       values ($1, $2, 8, $3)`,
      [ctx.orgId, math, packItem!.id],
    );
    const meal = await one(
      `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
       values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80, $4)`,
      [ctx.orgId, fx.student, day, mealItem!.id],
    );
    // 原單的分校跟報名的班不同校：新單照原單，不重算（#3298）
    const other = await one("insert into campuses (org_id, name) values ($1, '原單的分校')", [
      ctx.orgId,
    ]);
    await q('update invoices set campus_id = $2 where id = $1', [old, other]);
    const report = await one(
      `insert into payment_reports (org_id, invoice_id, student_id, last5) values ($1, $2, $3, '12345')`,
      [ctx.orgId, old, fx.student],
    );

    const res = await voidIt(old, {
      kind: 'reopen',
      amounts: [{ itemId: packItem!.id, amount: 3500 }],
    });
    expect(res).toMatchObject({
      status: 200,
      data: { id: old, status: 'void' },
      reopened: { status: 'unpaid', total: 6800, note: '分兩次繳', issuedAt: day },
    });
    expect(await q('select campus_id from invoices where id = $1', [res.reopened.id])).toEqual([
      { campus_id: other },
    ]);
    // 原本逾期就還是逾期
    expect(res.reopened.dueDate).toBe(past);
    const fresh = await itemsOf(res.reopened.id);
    expect(fresh.map((i) => [i.type, i.amount, i.enrollment_id, i.note])).toEqual([
      ['session_pack', 3500, math, '開錯金額'],
      ['tuition', 3000, art, '按 8/12 堂'],
      ['meal', 800, null, null],
      ['adjustment', -500, null, null],
    ]);
    expect(await q('select invoice_item_id from session_packs where id = $1', [pack])).toEqual([
      { invoice_item_id: fresh[0]!.id },
    ]);
    expect(await q('select invoice_item_id from meal_records where id = $1', [meal])).toEqual([
      { invoice_item_id: fresh[2]!.id },
    ]);
    expect(await q('select invoice_id from payment_reports where id = $1', [report])).toEqual([
      { invoice_id: res.reopened.id },
    ]);
    // 舊的那張金額不動，報名還在等收款
    expect(await invoiceOf(old)).toEqual({ voided: true, total: 7300 });
    expect(await statusOf('enrollments', math)).toBe('pending_payment');
    // 新的那張收到定金就正式
    const paid = await send(`/api/invoices/${res.reopened.id}/payments`, 'POST', {
      amount: 1000,
      method: 'cash',
    });
    expect(paid.status).toBe(201);
    expect(await statusOf('enrollments', math)).toBe('active');
  });

  it('期限還沒到就沿用；重開成 0 元：報名直接正式、線上申請完成，兩件都留稽核；不是 0 元的還在等繳費', async () => {
    const e = await enroll(fx.math);
    const request = await one(
      `insert into enrollment_requests (org_id, student_id, class_id, status, enrollment_id, requested_by)
       values ($1, $2, $3, 'awaiting_payment', $4, $5)`,
      [ctx.orgId, fx.student, fx.math, e, ctx.userId],
    );
    const old = await bill([['tuition', 3000, e]]);
    const due = addDaysToDateString(day, 3);
    await q('update invoices set due_date = $2 where id = $1', [old, due]);
    const { reopened } = await voidIt(old, { kind: 'reopen' });
    expect(await statusOf('enrollment_requests', request)).toBe('awaiting_payment');
    const [item] = await itemsOf(reopened.id);
    const res = await voidIt(reopened.id, {
      kind: 'reopen',
      amounts: [{ itemId: item!.id, amount: 0 }],
    });
    expect(res.reopened).toMatchObject({ total: 0, dueDate: due });
    expect(await statusOf('enrollments', e)).toBe('active');
    expect(await statusOf('enrollment_requests', request)).toBe('completed');
    await vi.waitFor(async () =>
      expect(
        await q(
          `select resource_type, action::text from audit_logs
            where org_id = $1 and resource_id = any($2) order by resource_type`,
          [ctx.orgId, [e, request]],
        ),
      ).toEqual([
        { resource_type: 'enrollment', action: 'update' },
        { resource_type: 'enrollment_request', action: 'complete' },
      ]),
    );
  });

  it('重開時改期限：用新的那天，今天可以；原本沒有期限的照樣沒有', async () => {
    for (const dueDate of [day, addDaysToDateString(day, 10)]) {
      const e = await enroll(fx.math);
      const old = await bill([['tuition', 3000, e]]);
      await q('update invoices set due_date = $2 where id = $1', [old, past]);
      const res = await voidIt(old, { kind: 'reopen', dueDate });
      expect(res).toMatchObject({ status: 200, reopened: { dueDate } });
      await q("update enrollments set status = 'void' where id = $1", [e]);
    }
    const e = await enroll(fx.math);
    const old = await bill([['tuition', 3000, e]]);
    await q('update invoices set due_date = null where id = $1', [old]);
    const res = await voidIt(old, { kind: 'reopen' });
    expect(res).toMatchObject({ status: 200, reopened: { dueDate: null } });
  });

  it('期限改成今天以前、或不是日期：400，整筆不動；照送原本的過期日可以', async () => {
    const e = await enroll(fx.math);
    const old = await bill([['tuition', 3000, e]]);
    await q('update invoices set due_date = $2 where id = $1', [old, past]);
    expect(
      await voidIt(old, { kind: 'reopen', dueDate: addDaysToDateString(day, -1) }),
    ).toMatchObject({ status: 400, code: 'BAD_DUE_DATE' });
    expect(await voidIt(old, { kind: 'reopen', dueDate: '2026-02-30' })).toMatchObject({
      status: 400,
    });
    expect(await invoiceOf(old)).toEqual({ voided: false, total: 3000 });
    expect(await voidIt(old, { kind: 'reopen', dueDate: past })).toMatchObject({
      status: 200,
      reopened: { dueDate: past },
    });
  });

  it('重開的金額不對（合計負數、不是這張的明細）：整筆不動', async () => {
    const e = await enroll(fx.math);
    const old = await bill([
      ['tuition', 3000, e],
      ['adjustment', -500, null],
    ]);
    const [item] = await itemsOf(old);
    for (const amounts of [
      [{ itemId: item!.id, amount: 400 }],
      [{ itemId: fx.student, amount: 100 }],
    ]) {
      expect(await voidIt(old, { kind: 'reopen', amounts })).toMatchObject({
        status: 400,
        code: 'BAD_AMOUNTS',
      });
    }
    expect((await invoiceOf(old)).voided).toBe(false);
    expect(await invoiceCount()).toBe(1);
  });

  it('他不報了：只有這班就整張作廢，原因寫在帳單與報名；沒有學生管理權限 403', async () => {
    const e = await enroll(fx.math);
    const id = await bill([['tuition', 3000, e]]);
    ctx.permissions = PERMISSIONS.filter((p) => p !== 'manage_students');
    expect(await voidIt(id, { kind: 'remove' })).toMatchObject({ status: 403 });
    expect(await statusOf('enrollments', e)).toBe('pending_payment');
    ctx.permissions = [...PERMISSIONS];
    expect(await voidIt(id, { kind: 'remove' }, '家長說不報了')).toMatchObject({
      status: 200,
      reopened: null,
      data: { status: 'void', voidReason: '家長說不報了' },
    });
    expect(
      await q('select status::text, status_reason from enrollments where id = $1', [e]),
    ).toEqual([{ status: 'void', status_reason: '家長說不報了' }]);
  });

  it('他不報了、同單還有別班：只拿掉這班，帳單留著照收', async () => {
    const math = await enroll(fx.math);
    const art = await enroll(fx.art, '2026-01-01', 'active');
    const id = await bill([
      ['tuition', 3000, math],
      ['tuition', 1200, art],
    ]);
    expect(await preview(id)).toMatchObject({ remaining: 1200 });
    expect(await voidIt(id, { kind: 'remove' })).toMatchObject({
      status: 200,
      data: { status: 'unpaid', total: 1200 },
    });
    expect(await statusOf('enrollments', math)).toBe('void');
    expect(await statusOf('enrollments', art)).toBe('active');
  });

  it('兩班都待繳費，其中一班上過課不能移除：前一班也不能只做一半', async () => {
    const math = await enroll(fx.math);
    const art = await enroll(fx.art);
    const id = await bill([
      ['tuition', 3000, math],
      ['tuition', 1200, art],
    ]);
    await mark(fx.math, past, 'present');
    expect((await preview(id)).removalBlocked).toContain('上過課');
    // 要先辦退班的是上過課的那班，不是排第一的 art（#3488）
    expect((await preview(id)).withdrawFirst).toEqual({
      id: math,
      className: 'math',
      studentName: '小明',
      reason: 'attended',
    });
    expect(await voidIt(id, { kind: 'remove' })).toMatchObject({
      status: 409,
      code: 'REMOVAL_BLOCKED',
    });
    // art 排在 math 前面先移除，之後 math 被擋 → 要一起退回
    expect(await statusOf('enrollments', art)).toBe('pending_payment');
    expect(await invoiceOf(id)).toEqual({ voided: false, total: 4200 });
  });

  it('收過又全退的：先辦退班；家長回報還沒對帳的先對帳，不給退班；只上過試聽的照舊移除（#3488）', async () => {
    const math = await enroll(fx.math);
    const id = await bill([['tuition', 3000, math]]);
    const session = await mark(fx.math, past, 'present');
    const trial = await one(
      `insert into trial_requests (org_id, student_id, course_id, class_id, status, requested_by)
       values ($1, $2, $3, $4, 'completed', $5)`,
      [ctx.orgId, fx.student, fx.course, fx.math, ctx.userId],
    );
    await q('insert into trial_sessions (trial_request_id, session_id) values ($1, $2)', [
      trial,
      session,
    ]);
    expect(await preview(id)).toMatchObject({ removalBlocked: null, withdrawFirst: null });

    await pay(id, 500);
    await pay(id, 500, 'refund');
    expect((await preview(id)).withdrawFirst).toMatchObject({ id: math, reason: 'paid' });

    await q('delete from trial_requests where id = $1', [trial]);
    await q('delete from payment_records where invoice_id = $1', [id]);
    await q(
      `insert into payment_reports (org_id, invoice_id, student_id, last5) values ($1, $2, $3, '12345')`,
      [ctx.orgId, id, fx.student],
    );
    const reported = await preview(id);
    expect(reported.withdrawFirst).toBeNull();
    expect(reported.removalBlocked).toContain('家長回報已轉帳');
  });

  it('收過又全退、家長又回報轉帳還沒對帳：先對帳，不給退班；對完帳才改辦退班（#3488）', async () => {
    const math = await enroll(fx.math);
    const id = await bill([['tuition', 3000, math]]);
    await pay(id, 500);
    await pay(id, 500, 'refund');
    const report = await one(
      `insert into payment_reports (org_id, invoice_id, student_id, last5) values ($1, $2, $3, '12345')`,
      [ctx.orgId, id, fx.student],
    );
    const waiting = await preview(id);
    expect(waiting.withdrawFirst).toBeNull();
    expect(waiting.removalBlocked).toContain('家長回報已轉帳');
    await q('delete from payment_reports where id = $1', [report]);
    expect((await preview(id)).withdrawFirst).toMatchObject({ id: math, reason: 'paid' });
  });

  /** 別人的交易先做 `sql` 但還沒寫完，這時按作廢；要等對方寫完再判斷 */
  const voidDuring = async (sql: string, values: unknown[], id: string) => {
    const other = await pool!.connect();
    try {
      await other.query('begin');
      await other.query(sql, values);
      const pending = voidIt(id);
      await new Promise((done) => setTimeout(done, 300));
      await other.query('commit');
      return await pending;
    } finally {
      await other.query('rollback').catch(() => undefined);
      other.release();
    }
  };

  it('別人正在作廢同一張：等他做完，回「已作廢」不是系統錯誤', async () => {
    const e = await enroll(fx.math, '2026-01-01', 'active');
    const id = await bill([['tuition', 3000, e]]);
    const res = await voidDuring(
      `update invoices set voided_at = now(), voided_by = $2, void_reason = '別人先作廢' where id = $1`,
      [id, ctx.userId],
      id,
    );
    expect(res).toMatchObject({ status: 409, code: 'ALREADY_VOIDED' });
  });

  it('同一位的另一張正在作廢：等他做完再數，這是最後一張就要選', async () => {
    const e = await enroll(fx.math);
    const first = await bill([['tuition', 3000, e]]);
    const second = await bill([['tuition', 3000, e]]);
    const res = await voidDuring(
      `with lock as materialized (select id from enrollments where id = $3 for update)
       update invoices set voided_at = now(), voided_by = $2, void_reason = '重複開帳'
        where id = $1 and exists (select 1 from lock)`,
      [first, ctx.userId, e],
      second,
    );
    expect(res).toMatchObject({ status: 409, code: 'CHOICE_REQUIRED' });
    expect((await invoiceOf(second)).voided).toBe(false);
  });

  it('同一張同時按兩次重開：只多開一張', async () => {
    const e = await enroll(fx.math);
    const id = await bill([['tuition', 3000, e]]);
    const res = await Promise.all([voidIt(id, { kind: 'reopen' }), voidIt(id, { kind: 'reopen' })]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await invoiceCount()).toBe(2);
  });

  it('他不報了、兩班一起：只有這兩班有課的餐全取消、今天的要選；帳單變 0 元就整張作廢（#3494）', async () => {
    const later = addDaysToDateString(day, 7);
    const math = await enroll(fx.math);
    const art = await enroll(fx.art);
    const id = await bill([
      ['tuition', 3000, math],
      ['tuition', 2000, art],
      ['meal', 160, null],
    ]);
    const mealItem = (await itemsOf(id)).find((i) => i.type === 'meal')!.id;
    for (const klass of [fx.math, fx.art]) {
      const event = await one(
        `insert into events (org_id, event_type, title, event_date, start_time, end_time, campus_id)
         values ($1, 'session', '課', $2, '10:00', '11:00', $3)`,
        [ctx.orgId, later, fx.campus],
      );
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status, event_id)
         values ($1, $2, $3, '10:00', '11:00', 'scheduled', 'unassigned', $4)`,
        [ctx.orgId, klass, later, event],
      );
    }
    for (const date of [day, later]) {
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, 80, $4)`,
        [ctx.orgId, fx.student, date, mealItem],
      );
    }
    // 今天的還沒選，先當成留著：剩一餐 80
    expect(await preview(id)).toMatchObject({
      remaining: 80,
      remainingIfTodayCancelled: null,
      meals: [
        { date: day, today: true },
        { date: later, today: false },
      ],
    });
    expect(await voidIt(id, { kind: 'remove' })).toMatchObject({
      status: 409,
      code: 'REMOVAL_BLOCKED',
    });
    expect((await invoiceOf(id)).voided).toBe(false);
    expect(await statusOf('enrollments', math)).toBe('pending_payment');

    expect(await voidIt(id, { kind: 'remove', todayMeal: 'cancel' })).toMatchObject({
      status: 200,
      data: { status: 'void' },
    });
    expect(
      await q('select 1 from meal_records where org_id = $1 and ordered', [ctx.orgId]),
    ).toEqual([]);
  });

  it('他不報了、只離開這校的班（#3764）：別校的餐不列、不動，那天哪裡都沒課也一樣', async () => {
    const campus = await one("insert into campuses (org_id, name) values ($1, '只有餐的分校')", [
      ctx.orgId,
    ]);
    const id = await bill([['tuition', 3000, await enroll(fx.math)]]);
    const at = (n: number) => addDaysToDateString(day, n);
    for (const [n, where] of [
      [7, campus],
      [8, fx.campus],
    ] as const) {
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price)
         values ($1, $2, $3, $4, 80)`,
        [ctx.orgId, where, fx.student, at(n)],
      );
    }
    expect((await preview(id)) as unknown).toMatchObject({ meals: [{ date: at(8) }] });
    expect(await voidIt(id, { kind: 'remove' })).toMatchObject({ status: 200 });
    expect(
      await q('select meal_date::text as d from meal_records where org_id = $1 and ordered', [
        ctx.orgId,
      ]),
    ).toEqual([{ d: at(7) }]);
  });

  it('他不報了、一次離開兩校的班（#3468）：兩校的餐都看；那天只在另一校有課的留著、照收，哪裡都沒課的取消', async () => {
    const campus = await one("insert into campuses (org_id, name) values ($1, '分校')", [
      ctx.orgId,
    ]);
    const farClass = (name: string) =>
      one(
        `insert into classes (org_id, campus_id, course_id, name)
         select org_id, $2, course_id, $3 from classes where id = $1`,
        [fx.math, campus, name],
      );
    const far = await farClass('分校要離開的班');
    const farStay = await farClass('分校留著的班');
    const math = await enroll(fx.math);
    const farE = await enroll(far);
    await enroll(fx.art, '2026-01-01', 'active');
    await enroll(farStay, '2026-01-01', 'active');
    const id = await bill([
      ['tuition', 3000, math],
      ['tuition', 2000, farE],
      ['meal', 160, null],
    ]);
    const mealItem = (await itemsOf(id)).find((i) => i.type === 'meal')!.id;
    // [幾天後, 餐在哪校, 那天留著的班]：前兩份那校沒課、另一校還有課；中間兩份那校還有課；後兩份哪裡都沒課
    const plan: Array<[number, string, string | null]> = [
      [7, campus, fx.art],
      [8, fx.campus, farStay],
      [9, campus, farStay],
      [10, fx.campus, fx.art],
      [11, campus, null],
      [12, fx.campus, null],
    ];
    for (const [n, where, klass] of plan) {
      const date = addDaysToDateString(day, n);
      if (klass)
        await q(
          `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
           values ($1, $2, $3, '10:00', '11:00', 'scheduled', 'unassigned')`,
          [ctx.orgId, klass, date],
        );
      // 7、11 天後的已經開進這張：留著的照收，取消的扣掉
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
         values ($1, $2, $3, $4, 80, $5)`,
        [ctx.orgId, where, fx.student, date, n === 7 || n === 11 ? mealItem : null],
      );
    }
    const at = (n: number) => addDaysToDateString(day, n);
    expect(await preview(id)).toMatchObject({
      remaining: 80,
      meals: [
        { date: at(7), campusNames: ['本校'] },
        { date: at(8), campusNames: ['分校'] },
        { date: at(11), campusNames: [] },
        { date: at(12), campusNames: [] },
      ],
    });
    expect(await voidIt(id, { kind: 'remove' })).toMatchObject({ status: 200 });
    expect(await invoiceOf(id)).toMatchObject({ voided: false, total: 80 });
    expect(
      (
        await q<{ d: string }>(
          'select meal_date::text as d from meal_records where org_id = $1 and ordered order by 1',
          [ctx.orgId],
        )
      ).map((r) => r.d),
    ).toEqual([at(7), at(8), at(9), at(10)]);
  });

  it.each<[string, Array<[string, number]>, string[], number | null, number | null]>([
    ['之後的餐全取消：整張作廢', [['meal', 80]], ['later'], null, null],
    ['別班的 0 元學費還在：不是整張作廢', [['tuition', 0]], [], 0, 0],
    [
      '今天的餐＋折扣：取消就整張作廢，不是剩負的',
      [
        ['meal', 80],
        ['adjustment', -50],
      ],
      ['today'],
      30,
      null,
    ],
    [
      '今天的餐＋加收：取消就整張作廢',
      [
        ['meal', 80],
        ['adjustment', 50],
      ],
      ['today'],
      130,
      null,
    ],
    ['今天的餐不在這張：取消也不扣這張', [['misc', 200]], ['today-elsewhere'], 200, 200],
    ['餐費單價 0 元、全取消：整張作廢', [['meal', 0]], ['later-free'], null, null],
  ])('他不報了，預覽還剩多少——%s（#3494）', async (_n, items, meals, keep, cancel) => {
    const math = await enroll(fx.math);
    const art = await enroll(fx.art, '2026-01-01', 'active');
    const id = await bill([
      ['tuition', 3000, math],
      ...items.map(([type, amount]): [string, number, string | null] => [
        type,
        amount,
        type === 'tuition' ? art : null,
      ]),
    ]);
    const mealItem = (await itemsOf(id)).find((i) => i.type === 'meal')?.id ?? null;
    for (const m of meals) {
      await q(
        `insert into meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
         values ($1, ${STUDENT_CAMPUS_SQL}, $2, $3, $4, $5)`,
        [
          ctx.orgId,
          fx.student,
          m.startsWith('today') ? day : addDaysToDateString(day, 7),
          m.endsWith('free') ? 0 : 80,
          mealItem,
        ],
      );
    }
    expect(await preview(id)).toMatchObject({
      remaining: keep,
      remainingIfTodayCancelled: cancel,
    });
    // 真的做一次，跟預覽對得上
    const todayMeal = meals.some((m) => m.startsWith('today')) ? { todayMeal: 'cancel' } : {};
    expect(await voidIt(id, { kind: 'remove', ...todayMeal })).toMatchObject({ status: 200 });
    const after = await invoiceOf(id);
    expect(after.voided ? null : after.total).toBe(cancel);
  });
});
