// scope-contract: POST /api/parent-requests/trial/:id/schedule
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { withTx } from '../lib/pg-tx';
import { commitRefundInTx } from '../lib/refunds';
import { MealsChangedError } from '../lib/session-meals';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { scheduleTrial, unscheduleTrial, trialItemNote } from '../lib/trial-schedule';
import { voidInvoice } from '../lib/void-invoice';
import { BORROW_SEED_ADMIN } from '../test-utils/seed-borrow';

/**
 * 安排試聽對真 DB（12-07 提案第二段、計畫席 12-08）：一個交易掛班、勾堂、開試聽單；
 * 班要屬於申請的課程、堂要屬於那個班（今天以後、沒取消）；改安排作廢舊單開新單；
 * 取消／退回待處理作廢試聽單；收過錢就停。不符的一律什麼都沒寫。
 *
 * 自己建 org；管理員**借 seed 既有的使用者**（只建 staff 列，c2），跑完刪掉。
 */

const DB = process.env['DATABASE_URL'];
if (!DB && process.env['CONTRACT_REQUIRED']) {
  throw new Error('[contract] CONTRACT_REQUIRED 但沒有 DATABASE_URL');
}
const run = DB ? describe : describe.skip;

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

run('安排試聽對真 DB', () => {
  const pool = new Pool({ connectionString: DB });
  const today = getCurrentTaipeiDateString();
  let orgId = '';
  let userId = '';
  let campus = '';
  let course = '';
  let otherCourse = '';
  let klass = '';
  let otherClass = '';
  /** 別的機構（c1：拿本機構的申請 id 從這裡進來，要跟不存在一樣） */
  let strangerOrg = '';
  /** 這班今天以後的三堂（d+1、d+3、d+5）、昨天那堂、取消的那堂 */
  const se: Record<string, string> = {};

  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, params)).rows;
  const one = async (sql: string, params: unknown[]) =>
    (await q<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id;

  const session = (classId: string, date: string, status = 'scheduled') =>
    one(
      `INSERT INTO sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
       VALUES ($1, $2, $3, '17:00', '19:00', $4, 'unassigned')`,
      [orgId, classId, date, status],
    );

  let n = 0;
  /** 一位新學生的一筆待處理試聽（同學生同課只能一筆進行中） */
  const request = async () => {
    const student = await one(`INSERT INTO students (org_id, name, grade) VALUES ($1, $2, 'J1')`, [
      orgId,
      `試聽生${++n}`,
    ]);
    return one(
      `INSERT INTO trial_requests (org_id, student_id, course_id, requested_by, status)
       VALUES ($1, $2, $3, $4, 'pending')`,
      [orgId, student, course, userId],
    );
  };

  const input = (requestId: string, extra: Record<string, unknown> = {}) => ({
    orgId,
    userId,
    requestId,
    scope: null,
    classId: klass,
    sessionIds: [se['d1']!, se['d3']!],
    fee: 0,
    today,
    ...extra,
  });

  /** 這筆申請現在的樣子（狀態、班、單、哪幾堂） */
  const stateOf = async (requestId: string) => {
    const [r] = await q<{ status: string; class_id: string | null; invoice_id: string | null }>(
      'SELECT status::text, class_id, invoice_id FROM trial_requests WHERE id = $1',
      [requestId],
    );
    const sessions = (
      await q<{ session_id: string }>(
        'SELECT session_id FROM trial_sessions WHERE trial_request_id = $1 ORDER BY session_id',
        [requestId],
      )
    ).map((x) => x.session_id);
    return { ...r!, sessions };
  };
  const invoiceCount = async () =>
    Number(
      (await q<{ n: string }>('SELECT count(*) n FROM invoices WHERE org_id = $1', [orgId]))[0]!.n,
    );

  beforeAll(async () => {
    orgId = await one(`INSERT INTO organizations (name, invoice_due_days) VALUES ($1, 7)`, [
      `c-trial-schedule-${Date.now()}`,
    ]);
    [{ user_id: userId }] = await q<{ user_id: string }>(BORROW_SEED_ADMIN);
    await q(
      `INSERT INTO staff (org_id, user_id, status, display_name) VALUES ($1, $2, 'active', '測試管理員')`,
      [orgId, userId],
    );
    campus = await one(`INSERT INTO campuses (org_id, name) VALUES ($1, '分校')`, [orgId]);
    const subject = await one(`INSERT INTO subjects (org_id, name) VALUES ($1, '數學')`, [orgId]);
    course = await one(
      `INSERT INTO courses (org_id, campus_id, name, subject_id) VALUES ($1, $2, '國一數學', $3)`,
      [orgId, campus, subject],
    );
    otherCourse = await one(
      `INSERT INTO courses (org_id, campus_id, name, subject_id) VALUES ($1, $2, '國一英文', $3)`,
      [orgId, campus, subject],
    );
    klass = await one(
      `INSERT INTO classes (org_id, campus_id, course_id, name) VALUES ($1, $2, $3, '國一數學 A 班')`,
      [orgId, campus, course],
    );
    otherClass = await one(
      `INSERT INTO classes (org_id, campus_id, course_id, name) VALUES ($1, $2, $3, '國一英文 A 班')`,
      [orgId, campus, otherCourse],
    );
    se['d1'] = await session(klass, addDays(today, 1));
    se['d3'] = await session(klass, addDays(today, 3));
    se['d5'] = await session(klass, addDays(today, 5));
    se['past'] = await session(klass, addDays(today, -1));
    se['cancelled'] = await session(klass, addDays(today, 2), 'cancelled');
    se['other'] = await session(otherClass, addDays(today, 1));
    strangerOrg = await one(`INSERT INTO organizations (name) VALUES ($1)`, [
      `c-trial-schedule-stranger-${Date.now()}`,
    ]);
  }, 60_000);

  afterAll(async () => {
    if (orgId) {
      // 作廢過的帳單不准刪明細（guard 觸發器）：清場關掉觸發器，同 enrollment-first-invoice 契約
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        await db.query('SET LOCAL session_replication_role = replica');
        await db.query(
          'DELETE FROM trial_sessions WHERE trial_request_id IN (SELECT id FROM trial_requests WHERE org_id = $1)',
          [orgId],
        );
        await db.query(
          'DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE org_id = $1)',
          [orgId],
        );
        for (const t of [
          'payment_records',
          'meal_records',
          'trial_requests',
          'invoices',
          'enrollments',
          'sessions',
          'classes',
          'courses',
          'subjects',
          'students',
          'staff',
          'campuses',
        ]) {
          await db.query(`DELETE FROM ${t} WHERE org_id = $1`, [orgId]);
        }
        await db.query('DELETE FROM organizations WHERE id = ANY($1)', [
          [orgId, strangerOrg].filter(Boolean),
        ]);
        await db.query('COMMIT');
      } catch (err) {
        await db.query('ROLLBACK');
        throw err;
      } finally {
        db.release();
      }
    }
    await pool.end();
  });

  it('安排：一張試聽單一筆 trial 明細（金額、備註「試聽 N 堂 · 班名 · 日期」）、兩堂、申請轉已排定', async () => {
    const req = await request();
    const r = await scheduleTrial(
      pool,
      input(req, { sessionIds: [se['d3']!, se['d1']!], fee: 300 }),
    );
    expect(r).toMatchObject({
      status: 'done',
      className: '國一數學 A 班',
      amount: 300,
      dueDate: addDays(today, 7),
      voidedInvoiceId: null,
    });
    if (r.status !== 'done') throw new Error(r.status);
    // 堂照日期排
    expect(r.sessions.map((s) => s.date)).toEqual([addDays(today, 1), addDays(today, 3)]);
    expect(r.sessions[0]).toMatchObject({ startTime: '17:00', endTime: '19:00' });

    expect(await stateOf(req)).toEqual({
      status: 'scheduled',
      class_id: klass,
      invoice_id: r.invoiceId,
      sessions: [se['d1']!, se['d3']!].sort(),
    });
    const [inv] = await q<{ student_id: string; issued_at: string; voided_at: string | null }>(
      'SELECT student_id, issued_at::text, voided_at FROM invoices WHERE id = $1',
      [r.invoiceId],
    );
    expect(inv).toMatchObject({ issued_at: today, voided_at: null });
    const items = await q<{
      type: string;
      amount: string;
      note: string;
      enrollment_id: string | null;
    }>(
      'SELECT type::text, amount::text, note, enrollment_id FROM invoice_items WHERE invoice_id = $1',
      [r.invoiceId],
    );
    expect(items).toEqual([
      {
        type: 'trial',
        amount: '300',
        note: trialItemNote('國一數學 A 班', [addDays(today, 1), addDays(today, 3)]),
        enrollment_id: null,
      },
    ]);
  });

  it('備註的日期是 M/D（不補零）', () => {
    expect(trialItemNote('國一數學 A 班', ['2026-12-09', '2026-12-11'])).toBe(
      '試聽 2 堂 · 國一數學 A 班 · 12/9、12/11',
    );
  });

  it.each([
    ['班不屬於申請的課程', { classId: 'other' }, 'class-mismatch'],
    ['堂不屬於這個班', { sessionIds: ['other'] }, 'session-mismatch'],
    ['堂已取消', { sessionIds: ['d1', 'cancelled'] }, 'session-mismatch'],
    ['堂已經過了', { sessionIds: ['past'] }, 'session-mismatch'],
  ] as const)('%s → %s，什麼都沒寫', async (_label, bad, expected) => {
    const req = await request();
    const before = await invoiceCount();
    const extra =
      'classId' in bad
        ? { classId: otherClass }
        : { sessionIds: bad.sessionIds.map((k) => se[k]!) };
    expect(await scheduleTrial(pool, input(req, extra))).toEqual({ status: expected });
    expect(await stateOf(req)).toEqual({
      status: 'pending',
      class_id: null,
      invoice_id: null,
      sessions: [],
    });
    expect(await invoiceCount()).toBe(before);
  });

  // 分校範圍看課程的分校（同 PATCH，#2493）：受限別校、空範圍跟不存在一樣，什麼都沒寫；受限本校照常
  // #2880 二讀 T13（c1）：別的機構拿這筆申請 id 走安排、取消、退回 —— 一律 not-found，
  // 本機構的試聽堂、試聽單、申請都不動（作廢與刪試聽堂都帶 org，不只靠鎖申請那一道）
  it('別的機構拿申請 id：安排、取消、退回都 not-found，試聽堂與試聽單原封不動', async () => {
    const req = await request();
    expect((await scheduleTrial(pool, input(req))).status).toBe('done');
    const before = await stateOf(req);
    expect(before.sessions).toHaveLength(2);

    expect(await scheduleTrial(pool, { ...input(req), orgId: strangerOrg })).toEqual({
      status: 'not-found',
    });
    for (const status of ['cancelled', 'pending'] as const) {
      expect(
        await unscheduleTrial(pool, {
          orgId: strangerOrg,
          userId,
          requestId: req,
          scope: null,
          status,
        }),
      ).toEqual({ status: 'not-found' });
    }
    expect(await stateOf(req)).toEqual(before);
    const [inv] = await q<{ voided_at: string | null }>(
      'SELECT voided_at FROM invoices WHERE id = $1',
      [before.invoice_id],
    );
    expect(inv!.voided_at).toBeNull();
  });

  // #2880 二讀 T12：同一堂送兩次照一堂算（不是 session-mismatch）
  it('重複的堂 id 去重：照兩堂安排', async () => {
    const req = await request();
    const out = await scheduleTrial(pool, {
      ...input(req),
      sessionIds: [se['d1']!, se['d1']!, se['d3']!],
    });
    expect(out.status).toBe('done');
    expect((await stateOf(req)).sessions).toHaveLength(2);
  });

  it('範圍：別校、空範圍 not-found 沒寫；本校可以安排、取消', async () => {
    const req = await request();
    const elsewhere = '00000000-0000-0000-0000-00000000dead';
    const before = await invoiceCount();
    for (const scope of [[elsewhere], []]) {
      expect(await scheduleTrial(pool, { ...input(req), scope })).toEqual({
        status: 'not-found',
      });
      expect(
        await unscheduleTrial(pool, { orgId, userId, requestId: req, scope, status: 'cancelled' }),
      ).toEqual({ status: 'not-found' });
    }
    expect((await stateOf(req)).status).toBe('pending');
    expect(await invoiceCount()).toBe(before);

    expect((await scheduleTrial(pool, { ...input(req), scope: [campus] })).status).toBe('done');
    expect(
      (
        await unscheduleTrial(pool, {
          orgId,
          userId,
          requestId: req,
          scope: [campus],
          status: 'cancelled',
        })
      ).status,
    ).toBe('done');
  });

  it('已完成、已取消不能再安排', async () => {
    const req = await request();
    for (const status of ['completed', 'cancelled']) {
      await q('UPDATE trial_requests SET status = $2 WHERE id = $1', [req, status]);
      expect(await scheduleTrial(pool, input(req))).toEqual({ status: 'not-schedulable' });
    }
  });

  it('改安排：作廢舊單（試聽取消）、換堂、開新單', async () => {
    const req = await request();
    const first = await scheduleTrial(pool, input(req));
    if (first.status !== 'done') throw new Error(first.status);
    const second = await scheduleTrial(pool, input(req, { sessionIds: [se['d5']!] }));
    if (second.status !== 'done') throw new Error(second.status);
    expect(second.voidedInvoiceId).toBe(first.invoiceId);
    expect(await stateOf(req)).toEqual({
      status: 'scheduled',
      class_id: klass,
      invoice_id: second.invoiceId,
      sessions: [se['d5']!],
    });
    const [old] = await q<{ void_reason: string | null; voided_by: string | null }>(
      'SELECT void_reason, voided_by FROM invoices WHERE id = $1',
      [first.invoiceId],
    );
    expect(old).toEqual({ void_reason: '試聽取消', voided_by: userId });
  });

  it.each(['pending', 'cancelled'] as const)('%s：作廢試聽單、清掉試聽的堂', async (status) => {
    const req = await request();
    const s = await scheduleTrial(pool, input(req));
    if (s.status !== 'done') throw new Error(s.status);
    expect(
      await unscheduleTrial(pool, { orgId, userId, requestId: req, scope: null, status }),
    ).toEqual({
      status: 'done',
      previousStatus: 'scheduled',
      voidedInvoiceId: s.invoiceId,
      enrolled: false,
      meals: { cancellable: [], billed: [], restorable: [] },
    });
    expect(await stateOf(req)).toEqual(
      status === 'pending'
        ? // 退回待處理留著班（擁有者 12-08：班是申請時選的）
          { status, class_id: klass, invoice_id: null, sessions: [] }
        : // 取消留著班與作廢的單當紀錄
          { status, class_id: klass, invoice_id: s.invoiceId, sessions: [] },
    );
    const [inv] = await q<{ void_reason: string | null }>(
      'SELECT void_reason FROM invoices WHERE id = $1',
      [s.invoiceId],
    );
    expect(inv!.void_reason).toBe('試聽取消');
  });

  it('沒安排過的取消：不作廢任何單', async () => {
    const req = await request();
    expect(
      await unscheduleTrial(pool, {
        orgId,
        userId,
        requestId: req,
        scope: null,
        status: 'cancelled',
      }),
    ).toEqual({
      status: 'done',
      previousStatus: 'pending',
      voidedInvoiceId: null,
      enrolled: false,
      meals: { cancellable: [], billed: [], restorable: [] },
    });
  });

  describe('試聽拿掉，那天的便當要問（#3765）', () => {
    const NONE = { cancellable: [], billed: [], restorable: [] };
    const studentOf = async (req: string) =>
      (
        await q<{ student_id: string }>('SELECT student_id FROM trial_requests WHERE id = $1', [
          req,
        ])
      )[0]!.student_id;
    const meal = (student: string, n: number, where = campus, itemId: string | null = null) =>
      one(
        `INSERT INTO meal_records (org_id, campus_id, student_id, meal_date, unit_price, invoice_item_id)
         VALUES ($1, $2, $3, $4, 80, $5)`,
        [orgId, where, student, addDays(today, n), itemId],
      );
    const mealOf = async (id: string) =>
      (
        await q('SELECT ordered, cancelled_batch_id AS batch FROM meal_records WHERE id = $1', [id])
      )[0];
    const drop = (requestId: string, extra: Partial<Parameters<typeof unscheduleTrial>[1]> = {}) =>
      unscheduleTrial(pool, {
        orgId,
        userId,
        requestId,
        scope: null,
        status: 'cancelled',
        ...extra,
      });
    /** 排好 d1、d3 兩堂 */
    const arranged = async () => {
      const req = await request();
      const s = await scheduleTrial(pool, input(req));
      if (s.status !== 'done') throw new Error(s.status);
      return { req, student: await studentOf(req), invoiceId: s.invoiceId };
    };
    const choose = (cancel: string[], keep: string[] = []) => ({
      cancel,
      keep,
      restore: [],
      drop: [],
    });

    it.each(['pending', 'cancelled'] as const)(
      '%s：列出那幾天訂的；預覽什麼都不寫；選取消的取消、選照留的不動',
      async (status) => {
        const { req, student, invoiceId } = await arranged();
        const [first, second] = [await meal(student, 1), await meal(student, 3)];
        const untouched = await meal(student, 4);
        const before = await stateOf(req);
        const row = { studentId: student, classId: klass, trialOnly: true, campusName: '分校' };
        const listed = {
          ...NONE,
          cancellable: [
            { ...row, mealId: first, date: addDays(today, 1) },
            { ...row, mealId: second, date: addDays(today, 3) },
          ],
        };
        expect(await drop(req, { status, preview: true })).toMatchObject({
          status: 'done',
          meals: listed,
        });
        expect(await stateOf(req)).toEqual(before);
        expect(
          await q('SELECT voided_at FROM invoices WHERE id = $1 AND voided_at IS NULL', [
            invoiceId,
          ]),
        ).toHaveLength(1);

        const batchId = crypto.randomUUID();
        expect(
          await drop(req, { status, batchId, mealChoice: choose([first], [second]) }),
        ).toMatchObject({ status: 'done', meals: listed });
        expect((await stateOf(req)).sessions).toEqual([]);
        expect(await mealOf(first)).toEqual({ ordered: false, batch: batchId });
        expect(await mealOf(second)).toEqual({ ordered: true, batch: null });
        expect(await mealOf(untouched)).toEqual({ ordered: true, batch: null });
      },
    );

    it('有便當沒選、或選的跟現在的不一樣：整筆不動', async () => {
      const { req, student } = await arranged();
      const id = await meal(student, 1);
      const before = await stateOf(req);
      for (const mealChoice of [undefined, choose([]), choose([id, crypto.randomUUID()])]) {
        await expect(drop(req, { mealChoice })).rejects.toBeInstanceOf(MealsChangedError);
      }
      expect(await stateOf(req)).toEqual(before);
      expect(await mealOf(id)).toEqual({ ordered: true, batch: null });
    });

    it('改試聽日期：原本那天問要不要取消；新的那天只問之前因為沒課取消的，沒訂過的、兩天都有的不問', async () => {
      const { req, student } = await arranged();
      const [old, same] = [await meal(student, 1), await meal(student, 3)];
      const back = await meal(student, 5);
      await q('UPDATE meal_records SET ordered = false, cancelled_batch_id = $2 WHERE id = $1', [
        back,
        crypto.randomUUID(),
      ]);
      const move = input(req, { sessionIds: [se['d3']!, se['d5']!] });
      const before = await stateOf(req);
      const invoices = await invoiceCount();
      const listed = {
        cancellable: [{ mealId: old, date: addDays(today, 1) }],
        billed: [],
        restorable: [{ mealId: back, date: addDays(today, 5) }],
      };
      expect(await scheduleTrial(pool, { ...move, preview: true })).toMatchObject({
        status: 'done',
        meals: listed,
      });
      await expect(scheduleTrial(pool, move)).rejects.toBeInstanceOf(MealsChangedError);
      expect(await stateOf(req)).toEqual(before);
      expect(await invoiceCount()).toBe(invoices);

      const batchId = crypto.randomUUID();
      expect(
        await scheduleTrial(pool, {
          ...move,
          batchId,
          mealChoice: { cancel: [old], keep: [], restore: [back], drop: [] },
        }),
      ).toMatchObject({ status: 'done', meals: listed });
      expect((await stateOf(req)).sessions).toEqual([se['d3']!, se['d5']!].sort());
      expect(await mealOf(old)).toEqual({ ordered: false, batch: batchId });
      expect(await mealOf(same)).toEqual({ ordered: true, batch: null });
      expect(await mealOf(back)).toEqual({ ordered: true, batch: null });
    });

    it('同班別人的便當不列，硬塞進來整筆不動；分校管不到的人預覽也跟不存在一樣', async () => {
      const { req, student } = await arranged();
      const mine = await meal(student, 1);
      const mate = (await arranged()).student;
      const enrolled = await studentOf(await request());
      await q(
        `INSERT INTO enrollments (org_id, student_id, class_id, status, billing_mode, agreed_amount, effective_from)
         VALUES ($1, $2, $3, 'active', 'monthly', 3000, $4)`,
        [orgId, enrolled, klass, addDays(today, -30)],
      );
      const others = [await meal(mate, 1), await meal(enrolled, 1)];
      const out = await drop(req, { preview: true });
      if (out.status !== 'done') throw new Error(out.status);
      expect(out.meals.cancellable.map((m) => m.mealId)).toEqual([mine]);

      const before = await stateOf(req);
      for (const other of others) {
        for (const mealChoice of [choose([other]), choose([mine, other])]) {
          await expect(drop(req, { mealChoice })).rejects.toBeInstanceOf(MealsChangedError);
        }
        expect(await mealOf(other)).toEqual({ ordered: true, batch: null });
      }
      expect(await stateOf(req)).toEqual(before);
      for (const extra of [{ preview: true }, { mealChoice: choose([mine]) }]) {
        expect(await drop(req, { ...extra, scope: [] })).toEqual({ status: 'not-found' });
      }
      expect(await mealOf(mine)).toEqual({ ordered: true, batch: null });
    });

    it('退回待處理再排回同一天：之前取消的問要不要訂回', async () => {
      const { req, student } = await arranged();
      const id = await meal(student, 1);
      await drop(req, { status: 'pending', mealChoice: choose([id]) });
      expect(await mealOf(id)).toMatchObject({ ordered: false });
      expect(await scheduleTrial(pool, { ...input(req), preview: true })).toMatchObject({
        meals: { cancellable: [], billed: [], restorable: [{ mealId: id, trialOnly: true }] },
      });
      const mealChoice = { cancel: [], keep: [], restore: [id], drop: [] };
      expect((await scheduleTrial(pool, { ...input(req), mealChoice })).status).toBe('done');
      expect(await mealOf(id)).toEqual({ ordered: true, batch: null });
    });

    it('同一天只換時間：便當不問，之前選過不要的也不再問', async () => {
      const { req, student } = await arranged();
      await meal(student, 1);
      const cancelled = await meal(student, 3);
      await q('UPDATE meal_records SET ordered = false, cancelled_batch_id = $2 WHERE id = $1', [
        cancelled,
        crypto.randomUUID(),
      ]);
      const later = async (k: number) =>
        one(
          `INSERT INTO sessions (org_id, class_id, session_date, start_time, end_time, status, assignment_status)
           VALUES ($1, $2, $3, '19:30', '21:00', 'scheduled', 'unassigned')`,
          [orgId, klass, addDays(today, k)],
        );
      expect(
        await scheduleTrial(pool, input(req, { sessionIds: [await later(1), await later(3)] })),
      ).toMatchObject({ status: 'done', meals: NONE });
    });

    it('不列：訂在別校的、那天在這校還有別的課的、試聽那堂早就停課的；已經開進帳單的只列名字', async () => {
      const { req, student } = await arranged();
      const far = await one(`INSERT INTO campuses (org_id, name) VALUES ($1, $2)`, [
        orgId,
        `別校${n}`,
      ]);
      await meal(student, 1, far);
      await meal(student, 3);
      await q(
        `INSERT INTO enrollments (org_id, student_id, class_id, status, billing_mode, agreed_amount, effective_from)
         VALUES ($1, $2, $3, 'active', 'monthly', 3000, $4)`,
        [orgId, student, otherClass, addDays(today, -30)],
      );
      await session(otherClass, addDays(today, 3));
      expect(await drop(req, { preview: true })).toMatchObject({ meals: NONE });
      expect((await drop(req)).status).toBe('done');

      const stopped = await session(klass, addDays(today, 6));
      const again = await request();
      await scheduleTrial(pool, input(again, { sessionIds: [stopped, se['d5']!] }));
      await q(`UPDATE sessions SET status = 'cancelled' WHERE id = $1`, [stopped]);
      const other = await studentOf(again);
      await meal(other, 6);
      const inv = await one(
        'INSERT INTO invoices (org_id, campus_id, student_id) VALUES ($1, $2, $3)',
        [orgId, campus, other],
      );
      const item = await one(
        `INSERT INTO invoice_items (invoice_id, type, amount) VALUES ($1, 'meal', 80)`,
        [inv],
      );
      const billed = await meal(other, 5, campus, item);
      const out = await drop(again);
      expect(out).toMatchObject({ meals: { ...NONE, billed: [{ mealId: billed }] } });
      expect(await mealOf(billed)).toEqual({ ordered: true, batch: null });
    });
  });

  /** 這筆申請的學生報名 `classId`；日期是今天起算第幾天 */
  const enroll = async (
    requestId: string,
    status: string,
    from: number,
    to: number | null,
    classId = klass,
  ) => {
    await q(
      `INSERT INTO enrollments (org_id, student_id, class_id, status, billing_mode, effective_from, effective_to)
       SELECT org_id, student_id, $2::uuid, $3::enrollment_status, 'monthly', $4::date, $5::date FROM trial_requests WHERE id = $1`,
      [requestId, classId, status, addDays(today, from), to === null ? null : addDays(today, to)],
    );
  };

  // #3641：勾的是 d+1、d+3；只要有一堂在他的上課期間內就擋
  it.each([
    ['在籍', 'active', -5, null],
    ['待繳費', 'pending_payment', -5, null],
    ['停權', 'suspended', -5, null],
    ['第二堂當天才開始', 'active', 3, null],
    ['第一堂當天是最後一天', 'active', -5, 1],
  ] as const)('他已經在這班（%s）：擋，什麼都沒寫', async (_label, status, from, to) => {
    const req = await request();
    await enroll(req, status, from, to);
    const [before, invoices] = [await stateOf(req), await invoiceCount()];
    expect(await scheduleTrial(pool, input(req))).toEqual({ status: 'already-in-class' });
    expect(await stateOf(req)).toEqual(before);
    expect(await invoiceCount()).toBe(invoices);
  });

  it('已經排好、後來報名了：改安排到同一班也擋，原本的試聽與試聽單都留著', async () => {
    const req = await request();
    expect((await scheduleTrial(pool, input(req))).status).toBe('done');
    await enroll(req, 'active', -5, null);
    const before = await stateOf(req);
    expect(await scheduleTrial(pool, input(req, { sessionIds: [se['d5']!] }))).toEqual({
      status: 'already-in-class',
    });
    expect(await stateOf(req)).toEqual(before);
  });

  it.each([
    ['試聽都在開始上課以前', 'active', 4, null, false],
    ['試聽都在最後上課日以後', 'active', -5, 0, false],
    ['已退班', 'withdrawal', -5, null, false],
    ['報的是別班', 'active', -5, null, true],
  ] as const)('%s：照樣可以排', async (_label, status, from, to, other) => {
    const req = await request();
    await enroll(req, status, from, to, other ? otherClass : klass);
    expect((await scheduleTrial(pool, input(req))).status).toBe('done');
  });

  // 計畫席 12-08：收過任何一筆錢（含之後退掉、淨額 0）就是財務的事
  it('試聽單收過錢（即使退回淨額 0）：改安排、取消都 paid，什麼都沒動', async () => {
    const req = await request();
    const s = await scheduleTrial(pool, input(req, { fee: 300 }));
    if (s.status !== 'done') throw new Error(s.status);
    for (const kind of ['payment', 'refund']) {
      await q(
        `INSERT INTO payment_records (org_id, invoice_id, kind, amount, method) VALUES ($1, $2, $3, 300, 'cash')`,
        [orgId, s.invoiceId, kind],
      );
    }
    const before = await stateOf(req);
    expect(await scheduleTrial(pool, input(req, { sessionIds: [se['d5']!] }))).toEqual({
      status: 'paid',
    });
    expect(
      await unscheduleTrial(pool, {
        orgId,
        userId,
        requestId: req,
        scope: null,
        status: 'cancelled',
      }),
    ).toEqual({ status: 'paid' });
    expect(await stateOf(req)).toEqual(before);
    const [inv] = await q<{ voided_at: string | null }>(
      'SELECT voided_at FROM invoices WHERE id = $1',
      [s.invoiceId],
    );
    expect(inv!.voided_at).toBeNull();
  });

  // 現況（2304 01-01 請實測）：照畫面說的先退款，還是取消不了；帳單也作廢了一樣
  it('收過錢的試聽：用帳單的退費全額退掉、再作廢帳單，取消試聽還是 paid', async () => {
    const req = await request();
    const s = await scheduleTrial(pool, input(req, { fee: 300 }));
    if (s.status !== 'done') throw new Error(s.status);
    await q(
      `INSERT INTO payment_records (org_id, invoice_id, kind, amount, method) VALUES ($1, $2, 'payment', 300, 'cash')`,
      [orgId, s.invoiceId],
    );
    const cancel = () =>
      unscheduleTrial(pool, { orgId, userId, requestId: req, scope: null, status: 'cancelled' });
    expect(await cancel()).toEqual({ status: 'paid' });

    const refund = await withTx(pool, (db) =>
      commitRefundInTx(db, {
        orgId,
        userId,
        invoiceId: s.invoiceId,
        request: { reason: 'mistake' },
        method: 'cash',
        paidAt: today,
        note: '不來試聽了',
        today,
        now: new Date(),
        expected: { total: 300, netPaid: 300 },
      }),
    );
    expect(refund).toMatchObject({ status: 'done', plan: { refund: 300 } });
    expect(await cancel()).toEqual({ status: 'paid' });

    expect(
      await voidInvoice(pool, {
        orgId,
        userId,
        invoiceId: s.invoiceId,
        reason: '不來試聽了',
        today,
        choice: null,
      }),
    ).toMatchObject({ status: 'done' });
    expect(await cancel()).toEqual({ status: 'paid' });
    expect(await stateOf(req)).toMatchObject({ status: 'scheduled' });
  });
});
