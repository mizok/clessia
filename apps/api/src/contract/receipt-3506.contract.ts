import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { applyClassEnd } from '../lib/class-end';
import { confirmPeriodMoves } from '../lib/period-moves';
import { withTx } from '../lib/pg-tx';
import { receiptInfo } from '../lib/receipt';
import { builtinRefundTerms, refundTermsForInvoice } from '../lib/refund-terms';
import { planSettlement, withdrawWithSettlement } from '../lib/withdraw-settlement';
import { scheduleWithdrawal } from '../lib/withdrawal-schedule';

/**
 * #3506：收據要載明的抬頭（立案名稱、班址、立案證號）與每筆明細的修業期間。
 * 對真的 Postgres 跑；自己建 org、測完刪掉。
 */
const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB ? describe : describe.skip;
const pool = DB ? new Pool({ connectionString: DB }) : null;

run('收據的抬頭與修業期間（#3506）', () => {
  const ctx = { org: '', campus: '', bare: '', course: '', student: '', calendar: '' };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;

  const klass = (start: string | null = null, end: string | null = null) =>
    one(
      `insert into classes (org_id, campus_id, course_id, name, start_date, end_date)
       values ($1, $2, $3, $4, $5, $6)`,
      [ctx.org, ctx.campus, ctx.course, `班 ${crypto.randomUUID()}`, start, end],
    );
  const enroll = (
    classId: string,
    from: string,
    over: { mode?: string; to?: string; status?: string } = {},
  ) =>
    one(
      `insert into enrollments (org_id, class_id, student_id, status, billing_mode, effective_from, effective_to, created_at)
       values ($1, $2, $3, $6::enrollment_status, $4, $5, $7, '2026-01-01')`,
      [
        ctx.org,
        classId,
        ctx.student,
        over.mode ?? 'monthly',
        from,
        over.status ?? 'active',
        over.to ?? null,
      ],
    );
  const invoice = (campus = ctx.campus) =>
    one(
      `insert into invoices (org_id, campus_id, student_id, issued_at, created_at)
       values ($1, $2, $3, '2026-10-01', '2026-10-01')`,
      [ctx.org, campus, ctx.student],
    );
  const item = (
    inv: string,
    type: string,
    over: { enrollment?: string; month?: string; period?: string; amount?: number } = {},
  ) =>
    one(
      `insert into invoice_items (invoice_id, type, amount, enrollment_id, period_month, billing_period_id)
       values ($1, $2::invoice_item_type, $3, $4, $5, $6)`,
      [
        inv,
        type,
        over.amount ?? 1000,
        over.enrollment ?? null,
        over.month ?? null,
        over.period ?? null,
      ],
    );
  const read = (invoiceId: string, orgId = ctx.org) => receiptInfo(pool!, { orgId, invoiceId });

  beforeAll(async () => {
    ctx.org = await one("insert into organizations (name) values ('c3506 收據')", []);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [ctx.org]);
    ctx.campus = await one(
      `insert into campuses (org_id, name, address, phone, legal_name, license_no)
       values ($1, '本校', '示範路 1 號', '02-0000-0000', '私立示範短期補習班', '示範字第 0001 號')`,
      [ctx.org],
    );
    ctx.bare = await one(
      "insert into campuses (org_id, name, address) values ($1, '什麼都沒填', '  ')",
      [ctx.org],
    );
    ctx.course = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '數學', $3)",
      [ctx.org, ctx.campus, subject],
    );
    ctx.student = await one(
      "insert into students (org_id, name, grade) values ($1, '小明', 'J2')",
      [ctx.org],
    );
    ctx.calendar = await one("insert into billing_calendars (org_id, name) values ($1, '期制')", [
      ctx.org,
    ]);
  }, 60_000);

  afterAll(async () => {
    const client = await pool!.connect();
    try {
      await client.query('begin');
      // 作廢單的明細有觸發器擋刪（同 refunds-3434.contract）
      await client.query("set local session_replication_role = 'replica'");
      for (const sql of [
        'delete from refund_terms_versions where org_id = $1',
        'delete from refund_actions where org_id = $1',
        'delete from payment_records where org_id = $1',
        'delete from session_packs where org_id = $1',
        'delete from session_waivers where org_id = $1',
        'delete from enrollment_withdrawal_plans where org_id = $1',
        'delete from enrollment_end_snapshots where org_id = $1',
        'delete from sessions where org_id = $1',
        'delete from invoice_items where invoice_id in (select id from invoices where org_id = $1)',
        'delete from invoices where org_id = $1',
        'delete from class_end_runs where org_id = $1',
        'delete from enrollments where org_id = $1',
        'delete from billing_periods where org_id = $1',
        'delete from billing_calendars where org_id = $1',
        'delete from classes where org_id = $1',
        'delete from courses where org_id = $1',
        'delete from students where org_id = $1',
        'delete from campuses where org_id = $1',
        'delete from subjects where org_id = $1',
        'delete from invoice_no_counters where org_id = $1',
        'delete from receipt_counters where org_id = $1',
        'delete from organizations where id = $1',
      ]) {
        await client.query(sql, [ctx.org]);
      }
      await client.query('commit');
    } finally {
      client.release();
      await pool!.end();
    }
  });

  it('抬頭：帳單那間分校的立案名稱、名址電話、立案證號', async () => {
    expect((await read(await invoice()))!.header).toEqual({
      name: '私立示範短期補習班',
      campusName: '本校',
      address: '示範路 1 號',
      phone: '02-0000-0000',
      licenseNo: '示範字第 0001 號',
      legalNameMissing: false,
    });
  });

  it('都沒填：名稱退回機構名稱並標出來，其餘是 null，照樣讀得到', async () => {
    expect((await read(await invoice(ctx.bare)))!.header).toEqual({
      name: 'c3506 收據',
      campusName: '什麼都沒填',
      address: null,
      phone: null,
      licenseNo: null,
      legalNameMissing: true,
    });
  });

  it('月繳：讀整月；插班從報名日起；班月中才開課從班開始日；預定讀到哪天就到哪天', async () => {
    const inv = await invoice();
    const whole = await item(inv, 'tuition', {
      enrollment: await enroll(await klass(), '2026-09-01'),
      month: '2026-10-01',
    });
    const joined = await item(inv, 'tuition', {
      enrollment: await enroll(await klass(), '2026-10-05'),
      month: '2026-10-01',
    });
    const opens = await item(inv, 'tuition', {
      enrollment: await enroll(await klass('2026-10-12'), '2026-09-01'),
      month: '2026-10-01',
    });
    const leaves = await item(inv, 'tuition', {
      enrollment: await enroll(await klass(), '2026-09-01', { to: '2026-10-20' }),
      month: '2026-10-01',
    });
    const got = new Map((await read(inv))!.periods.map((p) => [p.itemId, [p.from, p.to]]));
    expect(got.get(whole)).toEqual(['2026-10-01', '2026-10-31']);
    expect(got.get(joined)).toEqual(['2026-10-05', '2026-10-31']);
    expect(got.get(opens)).toEqual(['2026-10-12', '2026-10-31']);
    expect(got.get(leaves)).toEqual(['2026-10-01', '2026-10-20']);
  });

  it('期繳：期的起訖；班先結束只到班結束日；開完帳才收班的照開立當時', async () => {
    const period = await one(
      `insert into billing_periods (org_id, calendar_id, name, start_date, end_date)
       values ($1, $2, '10–12 月', '2026-10-01', '2026-12-31')`,
      [ctx.org, ctx.calendar],
    );
    const inv = await invoice();
    const mode = { mode: 'period' };
    const whole = await item(inv, 'tuition', {
      enrollment: await enroll(await klass(), '2026-10-01', mode),
      period,
    });
    const short = await item(inv, 'tuition', {
      enrollment: await enroll(await klass(null, '2026-11-30'), '2026-10-01', mode),
      period,
    });
    const closed = await klass(null, '2026-11-15');
    await q(
      `insert into class_end_runs (org_id, class_id, class_end_date_before, end_date, created_at)
       values ($1, $2, '2026-12-20', '2026-11-15', '2026-11-10')`,
      [ctx.org, closed],
    );
    const later = await item(inv, 'tuition', {
      enrollment: await enroll(closed, '2026-10-01', mode),
      period,
    });
    const got = new Map((await read(inv))!.periods.map((p) => [p.itemId, [p.from, p.to]]));
    expect(got.get(whole)).toEqual(['2026-10-01', '2026-12-31']);
    expect(got.get(short)).toEqual(['2026-10-01', '2026-11-30']);
    expect(got.get(later)).toEqual(['2026-10-01', '2026-12-20']);
  });

  describe('開好帳之後才變的，補印照開立當時', () => {
    /** 每週一堂：10/6 起到 12/29 */
    const withSessions = async (start: string | null = null) => {
      const classId = await klass(start);
      await q(
        `insert into sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
         select $1, $2, d::date, '18:00', '20:00', 'scheduled', 'unassigned'
           from generate_series(greatest('2026-10-06', $3::date), '2026-12-29', interval '7 days') d`,
        [ctx.org, classId, start],
      );
      return classId;
    };
    const span = async (inv: string, itemId: string) => {
      const p = (await read(inv))!.periods.find((x) => x.itemId === itemId)!;
      return [p.from, p.to];
    };
    const base = (enrollmentId: string, today: string) => ({
      orgId: ctx.org,
      enrollmentId,
      today,
      now: '23:00',
      userId: null as unknown as string,
      reason: '搬家',
      cancelMeals: [],
    });
    /** 走真的退班結算：這班的帳單全部照收，還沒開帳的當場開 */
    const settle = async (enrollmentId: string, today: string) => {
      const planned = await planSettlement(pool!, base(enrollmentId, today));
      if (!planned.ok) throw new Error(planned.reason);
      const done = await withdrawWithSettlement(pool!, {
        ...base(enrollmentId, today),
        lastDay: planned.plan.lastDay,
        invoices: planned.plan.invoices.map((i) => ({
          id: i.id,
          waive: null,
          total: i.amount + i.othersAmount,
          netPaid: i.netPaid,
        })),
        unbilled: planned.plan.unbilled.map((u) => ({
          periodMonth: u.periodMonth,
          billingPeriodId: u.billingPeriodId,
          amount: 500,
        })),
        keepNote: '照收',
      });
      if (!done.ok) throw new Error(done.reason);
      return done;
    };

    it('當場退班：整月的還是整月；沒寫哪一期的還是沒有結束日', async () => {
      const enrollment = await enroll(await withSessions(), '2026-10-01');
      const inv = await invoice();
      const month = await item(inv, 'tuition', { enrollment, month: '2026-10-01' });
      const manual = await item(inv, 'tuition', { enrollment });
      expect(await span(inv, month)).toEqual(['2026-10-01', '2026-10-31']);
      await settle(enrollment, '2026-10-15');
      const [row] = await q<{ to: string }>(
        'select effective_to::text as to from enrollments where id = $1',
        [enrollment],
      );
      expect(row!.to < '2026-10-31').toBe(true);
      expect(await span(inv, month)).toEqual(['2026-10-01', '2026-10-31']);
      expect(await span(inv, manual)).toEqual(['2026-10-01', null]);
    });

    it('先預定、那天過了再結算：預定之前開的照原本的結束日，預定期間開的到預定那天', async () => {
      const enrollment = await enroll(await withSessions(), '2026-10-01', { to: '2026-10-28' });
      const before = await invoice();
      const early = await item(before, 'tuition', { enrollment, month: '2026-10-01' });
      const scheduled = await scheduleWithdrawal(pool!, {
        ...base(enrollment, '2026-10-10'),
        lastDay: '2026-10-20',
      });
      expect(scheduled.ok).toBe(true);
      await q(
        "update enrollment_withdrawal_plans set created_at = '2026-10-10' where enrollment_id = $1",
        [enrollment],
      );
      const during = await invoice();
      const late = await item(during, 'tuition', { enrollment, month: '2026-10-01' });
      await q("update invoices set created_at = '2026-10-12' where id = $1", [during]);
      const all = async () => [await span(before, early), await span(during, late)];
      const want = [
        ['2026-10-01', '2026-10-28'],
        ['2026-10-01', '2026-10-20'],
      ];
      expect(await all()).toEqual(want);
      await settle(enrollment, '2026-10-21');
      expect(await all()).toEqual(want);
    });

    it('報名自己填了結束日、之後班提早收掉（跟著班結束也記成退班）：照報名原本的結束日', async () => {
      const classId = await withSessions();
      const enrollment = await enroll(classId, '2026-10-01', { to: '2026-10-28' });
      const inv = await invoice();
      const id = await item(inv, 'tuition', { enrollment, month: '2026-10-01' });
      const ended = await withTx(pool!, (db) =>
        applyClassEnd(db, {
          orgId: ctx.org,
          classId,
          userId: null as unknown as string,
          // 收到的那天已經到了才會記成退班
          today: '2026-10-15',
          now: '12:00:00',
          endDate: '2026-10-15',
          deactivate: false,
          reason: '人數不足',
          batchId: crypto.randomUUID(),
          actorName: null,
        }),
      );
      if (typeof ended === 'string') throw new Error(ended);
      expect(
        await q(
          `select e.status::text as status, e.effective_to::text as to, x.effective_to::text as was
             from enrollments e join enrollment_end_snapshots x on x.enrollment_id = e.id
            where e.id = $1`,
          [enrollment],
        ),
      ).toEqual([{ status: 'withdrawal', to: '2026-10-15', was: '2026-10-28' }]);
      expect(await span(inv, id)).toEqual(['2026-10-01', '2026-10-28']);
    });

    it('退班當場補開的那張：到最後上課日', async () => {
      const enrollment = await enroll(await withSessions(), '2026-10-01');
      const { opened, lastDay } = await settle(enrollment, '2026-10-15');
      expect(opened).toHaveLength(1);
      const { periods } = (await read(opened[0]!.id))!;
      expect(periods.map((p) => [p.from, p.to])).toEqual([['2026-10-01', lastDay]]);
      expect(lastDay < '2026-10-31').toBe(true);
    });

    it('補開那張的開帳時間就是退班當天：靠「退班：」前綴認出來，一樣到最後上課日', async () => {
      const enrollment = await enroll(await withSessions(), '2026-10-01');
      const { opened, lastDay } = await settle(enrollment, '2026-10-15');
      expect(opened).toHaveLength(1);
      const inv = opened[0]!.id;
      const at = '2026-10-15T04:00:00Z';
      await q('update invoices set created_at = $2 where id = $1', [inv, at]);
      await q('update invoice_items set priced_at = $2 where invoice_id = $1', [inv, at]);
      const { periods } = (await read(inv))!;
      expect(periods.map((p) => [p.from, p.to])).toEqual([['2026-10-01', lastDay]]);
      expect(lastDay < '2026-10-31').toBe(true);
    });

    it('班延到那期之後：還沒改期印帳單上那期，不印顛倒的；改期之後印新那期', async () => {
      const enrollment = await enroll(await withSessions('2026-11-03'), '2026-10-01');
      const inv = await invoice();
      const id = await item(inv, 'tuition', { enrollment, month: '2026-10-01' });
      expect(await span(inv, id)).toEqual(['2026-10-01', '2026-10-31']);
      const moved = await confirmPeriodMoves(pool!, {
        orgId: ctx.org,
        userId: null as unknown as string,
        userName: null,
        scope: null,
        today: '2026-10-05',
        items: [{ itemId: id, billingPeriodId: null, periodMonth: '2026-11-01' }],
      });
      expect(moved).toBe(1);
      expect(await span(inv, id)).toEqual(['2026-11-03', '2026-11-30']);
    });
  });

  it('手動開、沒寫哪一期：用報名起訖，沒有結束日是 null；沒有報名但有寫月份：那個月', async () => {
    const inv = await invoice();
    const open = await item(inv, 'tuition', {
      enrollment: await enroll(await klass(), '2026-10-05'),
    });
    const bounded = await item(inv, 'tuition', {
      enrollment: await enroll(await klass(null, '2026-12-18'), '2026-10-06'),
    });
    // 班在報名之前就結束：沒有期可以退回，不寫訖日，不印顛倒的
    const backwards = await item(inv, 'tuition', {
      enrollment: await enroll(await klass(null, '2026-10-01'), '2026-10-06'),
    });
    const loose = await item(inv, 'tuition', { month: '2026-11-01' });
    const got = new Map((await read(inv))!.periods.map((p) => [p.itemId, [p.from, p.to]]));
    expect(got.get(open)).toEqual(['2026-10-05', null]);
    expect(got.get(bounded)).toEqual(['2026-10-06', '2026-12-18']);
    expect(got.get(backwards)).toEqual(['2026-10-06', null]);
    expect(got.get(loose)).toEqual(['2026-11-01', '2026-11-30']);
  });

  it('堂數包：購買日到到期日，沒有到期日是 null', async () => {
    const enrollment = await enroll(await klass(), '2026-10-01', { mode: 'session_pack' });
    const inv = await invoice();
    const pack = async (bought: string, expires: string | null) => {
      const id = await item(inv, 'session_pack', { enrollment });
      await q(
        `insert into session_packs (org_id, enrollment_id, purchased_count, purchased_at, expires_at, invoice_item_id)
         values ($1, $2, 10, $3, $4, $5)`,
        [ctx.org, enrollment, bought, expires, id],
      );
      return id;
    };
    const a = await pack('2026-10-01', '2027-03-31');
    const b = await pack('2026-10-15', null);
    const got = new Map((await read(inv))!.periods.map((p) => [p.itemId, [p.from, p.to]]));
    expect(got.get(a)).toEqual(['2026-10-01', '2027-03-31']);
    expect(got.get(b)).toEqual(['2026-10-15', null]);
  });

  it('只有餐費、雜項、調整：沒有修業期間；同一筆報名別張帳單的學費不會混進來', async () => {
    const enrollment = await enroll(await klass(), '2026-10-01');
    const other = await invoice();
    await item(other, 'tuition', { enrollment, month: '2026-11-01' });
    const inv = await invoice();
    const mine = await item(inv, 'tuition', { enrollment, month: '2026-10-01' });
    await item(inv, 'meal', { month: '2026-10-01' });
    await item(inv, 'misc');
    await item(inv, 'adjustment', { amount: -100 });
    expect((await read(inv))!.periods.map((p) => p.itemId)).toEqual([mine]);

    const meals = await invoice();
    await item(meals, 'meal', { month: '2026-10-01' });
    expect((await read(meals))!.periods).toEqual([]);
  });

  describe('退費規定印收款當時那版', () => {
    const BUILTIN = builtinRefundTerms('2026-10-01');
    const version = (terms: string | null, at: string) =>
      q('insert into refund_terms_versions (org_id, terms, created_at) values ($1, $2, $3)', [
        ctx.org,
        terms,
        at,
      ]);
    /** `at` 是登打的時間（台北） */
    const pay = (inv: string, paidAt: string, at: string, kind = 'payment', amount = 100) =>
      q(
        `insert into payment_records (org_id, invoice_id, kind, amount, method, paid_at, created_at)
         values ($1, $2, $3::payment_kind, $6, 'cash', $4, $5)`,
        [ctx.org, inv, kind, paidAt, at, amount],
      );
    /** 把這張最後一筆退費記成「收錯了」；`revoked`＝這個退費動作後來撤回、錢已經給了 */
    const markMistake = (inv: string, revoked = false) =>
      q(
        `insert into refund_actions
           (org_id, invoice_id, reason, payment_id, amount, note, revoked_at, money_returned)
         select $1, $2, 'mistake', id, 100, '收錯', case when $3 then now() end,
                case when $3 then true end
           from payment_records where invoice_id = $2 and kind = 'refund'
          order by created_at desc limit 1`,
        [ctx.org, inv, revoked],
      );
    const paid = async (paidAt: string, at: string) => {
      const inv = await invoice();
      await pay(inv, paidAt, at);
      return inv;
    };
    const terms = async (inv: string) => (await read(inv))!.refundTerms;
    afterEach(() => q('delete from refund_terms_versions where org_id = $1', [ctx.org]));

    it('從沒填過、清成空白：都印標準文字', async () => {
      const before = await paid('2026-10-03', '2026-10-03T10:00:00+08:00');
      expect(await terms(before)).toEqual({ text: BUILTIN, paidAt: '2026-10-03' });
      expect(BUILTIN).toContain('所在縣市的規定對學生更有利的，照縣市規定');

      await version('舊規定', '2026-10-01T09:00:00+08:00');
      await version(null, '2026-10-02T09:00:00+08:00');
      expect((await terms(before)).text).toBe(BUILTIN);
    });

    it('收款之後才改：補印印舊的，新收的印新的', async () => {
      await version('舊規定', '2026-10-01T09:00:00+08:00');
      await version('新規定', '2026-12-01T09:00:00+08:00');
      expect((await terms(await paid('2026-10-03', '2026-10-03T10:00:00+08:00'))).text).toBe(
        '舊規定',
      );
      expect((await terms(await paid('2026-12-03', '2026-12-03T10:00:00+08:00'))).text).toBe(
        '新規定',
      );
    });

    it('同一天：先收款後改印舊的，先改後收款印新的', async () => {
      await version('舊規定', '2026-10-01T09:00:00+08:00');
      await version('新規定', '2026-10-03T14:00:00+08:00');
      expect((await terms(await paid('2026-10-03', '2026-10-03T10:00:00+08:00'))).text).toBe(
        '舊規定',
      );
      expect((await terms(await paid('2026-10-03', '2026-10-03T15:00:00+08:00'))).text).toBe(
        '新規定',
      );
    });

    it('改完才補登改之前的收款：看收款日，印舊的（收款日算到台北的半夜）', async () => {
      await version('舊規定', '2026-10-01T09:00:00+08:00');
      await version('新規定', '2026-10-04T00:00:00+08:00');
      expect((await terms(await paid('2026-10-03', '2026-10-10T10:00:00+08:00'))).text).toBe(
        '舊規定',
      );
      expect((await terms(await paid('2026-10-04', '2026-10-10T10:00:00+08:00'))).text).toBe(
        '新規定',
      );
    });

    it('分兩次繳、中間改規定：印第一筆收款那版；退費那筆不算', async () => {
      await version('舊規定', '2026-10-01T09:00:00+08:00');
      await version('新規定', '2026-12-01T09:00:00+08:00');
      const inv = await invoice();
      await pay(inv, '2027-01-05', '2027-01-05T10:00:00+08:00');
      await pay(inv, '2026-10-20', '2026-10-20T10:00:00+08:00');
      expect(await terms(inv)).toEqual({ text: '舊規定', paidAt: '2026-10-20' });

      const refunded = await invoice();
      await pay(refunded, '2026-10-20', '2026-10-20T10:00:00+08:00', 'refund');
      await pay(refunded, '2026-12-05', '2026-12-05T10:00:00+08:00');
      expect(await terms(refunded)).toEqual({ text: '新規定', paidAt: '2026-12-05' });
    });

    describe('退光之後（討論席 12-31：最近一輪的第一筆）', () => {
      beforeEach(async () => {
        await version('舊規定', '2026-10-01T09:00:00+08:00');
        await version('新規定', '2026-12-01T09:00:00+08:00');
      });
      const OLD = { text: '舊規定', paidAt: '2026-10-03' };
      const NEW = { text: '新規定', paidAt: '2027-01-05' };
      /** 10/3 收 100、10/20 退 `amount` */
      const refunded = async (amount = 100) => {
        const inv = await paid('2026-10-03', '2026-10-03T10:00:00+08:00');
        await pay(inv, '2026-10-20', '2026-10-20T10:00:00+08:00', 'refund', amount);
        return inv;
      };
      const again = (inv: string) => pay(inv, '2027-01-05', '2027-01-05T10:00:00+08:00');

      it('退光再收：印再收那筆的；這一輪再分次繳也不換', async () => {
        const inv = await refunded();
        await again(inv);
        expect(await terms(inv)).toEqual(NEW);
        await version('更新的規定', '2027-02-01T09:00:00+08:00');
        await pay(inv, '2027-02-05', '2027-02-05T10:00:00+08:00');
        expect(await terms(inv)).toEqual(NEW);
      });

      it('退光、還沒再收：印上一輪的', async () => {
        expect(await terms(await refunded())).toEqual(OLD);
      });

      it('只退一部分再收：不換輪', async () => {
        const inv = await refunded(99);
        await again(inv);
        expect(await terms(inv)).toEqual(OLD);
      });

      it('收錯了退掉、再收：印真正收的那筆的；只有收錯的那筆時照它收的時候印', async () => {
        const inv = await refunded();
        await markMistake(inv);
        expect(await terms(inv)).toEqual(OLD);
        await again(inv);
        expect(await terms(inv)).toEqual(NEW);
      });

      it('退光之後又收錯、退掉：收錯那輪不算，印前一輪；那次「收錯了」撤回就算', async () => {
        const wrong = async (revoked: boolean) => {
          const inv = await refunded();
          await again(inv);
          await pay(inv, '2027-01-06', '2027-01-06T10:00:00+08:00', 'refund');
          await markMistake(inv, revoked);
          return terms(inv);
        };
        expect(await wrong(false)).toEqual(OLD);
        expect(await wrong(true)).toEqual(NEW);
      });

      it('真的收了、又多收 200 以收錯退掉：這輪照算；之後因退班退光也照算', async () => {
        const inv = await refunded();
        await pay(inv, '2027-01-05', '2027-01-05T10:00:00+08:00', 'payment', 1000);
        await pay(inv, '2027-01-06', '2027-01-06T10:00:00+08:00', 'payment', 200);
        await pay(inv, '2027-01-07', '2027-01-07T10:00:00+08:00', 'refund', 200);
        await markMistake(inv);
        expect(await terms(inv)).toEqual(NEW);
        await pay(inv, '2027-01-20', '2027-01-20T10:00:00+08:00', 'refund', 1000);
        expect(await terms(inv)).toEqual(NEW);
      });

      it('同一天收、退、再收：照登打的先後；隔天才補登也一樣', async () => {
        await version('當天改的', '2027-01-05T12:00:00+08:00');
        const day = async (times: [string, string, string]) => {
          const inv = await invoice();
          await pay(inv, '2027-01-05', times[0]);
          await pay(inv, '2027-01-05', times[1], 'refund');
          await pay(inv, '2027-01-05', times[2]);
          return (await terms(inv)).text;
        };
        expect(
          await day([
            '2027-01-05T10:00:00+08:00',
            '2027-01-05T11:00:00+08:00',
            '2027-01-05T13:00:00+08:00',
          ]),
        ).toBe('當天改的');
        // 三筆都補登：那一刻都是 1/5 結束，靠登打先後才分得出兩輪（第一輪之後又退光）
        const late = await invoice();
        await pay(late, '2026-10-03', '2027-01-07T10:00:00+08:00');
        await pay(late, '2027-01-05', '2027-01-07T10:01:00+08:00', 'refund');
        await pay(late, '2027-01-05', '2027-01-07T10:02:00+08:00');
        expect(await terms(late)).toEqual({ text: '當天改的', paidAt: '2027-01-05' });
      });

      it('退費與收款同一時刻：收款先算，不當成退光再收', async () => {
        for (const order of [
          ['refund', 'payment'],
          ['payment', 'refund'],
        ]) {
          const inv = await paid('2026-10-03', '2026-10-03T10:00:00+08:00');
          for (const kind of order) await pay(inv, '2027-01-05', '2027-01-05T10:00:00+08:00', kind);
          expect(await terms(inv)).toEqual(OLD);
        }
      });
    });

    it('標準文字加一筆新日期：以前的收款仍印舊的標準文字', async () => {
      const list = [
        { from: '2021-01-05', text: '標準一' },
        { from: '2026-12-01', text: '標準二' },
      ];
      const at = (inv: string) =>
        refundTermsForInvoice(pool!, { orgId: ctx.org, invoiceId: inv }, list);
      expect((await at(await paid('2026-11-30', '2026-12-05T10:00:00+08:00'))).text).toBe('標準一');
      expect((await at(await paid('2026-12-01', '2026-12-01T00:30:00+08:00'))).text).toBe('標準二');
    });
  });

  it('作廢的、別間機構的：讀不到', async () => {
    const inv = await invoice();
    expect(await read(inv, crypto.randomUUID())).toBeNull();
    await q("update invoices set voided_at = now(), void_reason = '契約' where id = $1", [inv]);
    expect(await read(inv)).toBeNull();
  });
});
