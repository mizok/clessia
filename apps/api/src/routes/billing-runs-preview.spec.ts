import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeBillingPool } from '../test-utils/fake-billing-pool';
import { createMultiOrgDb } from '../test-utils/multi-org-db';
import billingRunsRoute from './billing-runs';

/**
 * 開帳預覽（POST /api/billing-runs/preview）：按之前先看會開多少錢給誰，**一筆都不寫**。
 * 跟真的開帳走同一支 planRun，所以這裡對照的是「預覽說的 ＝ 按下去會開的」。
 */

const ORG = '00000000-0000-0000-0000-0000000000aa';
const PERIOD = '00000000-0000-0000-0000-0000000000f1';

const CALENDAR = '00000000-0000-0000-0000-0000000000ca';
const enrollment = (
  id: string,
  student: string,
  billing_mode: 'monthly' | 'period',
  calendar_id: string | null = billing_mode === 'period' ? CALENDAR : null,
) => ({
  id,
  org_id: ORG,
  student_id: student,
  class_id: 'class-1',
  status: 'active',
  billing_mode,
  billable_from: '2026-01-01',
  effective_to: null,
  agreed_amount: 3000,
  fee_templates: { amount: 3000, calendar_id },
  classes: { campus_id: 'campus-1' },
});
const meal = (id: string, student: string, date: string, stamped: string | null = null) => ({
  id,
  org_id: ORG,
  campus_id: 'campus-1',
  student_id: student,
  meal_date: date,
  ordered: true,
  chargeable: true,
  unit_price: 65,
  invoice_item_id: stamped,
});

const P_EDGE_OK = '00000000-0000-0000-0000-0000000000f2';
const P_EDGE_LATE = '00000000-0000-0000-0000-0000000000f3';
const PERIOD_BASE = {
  org_id: ORG,
  calendar_id: CALENDAR,
  end_date: '2027-12-31',
};

function seed() {
  return createMultiOrgDb({
    enrollments: [
      enrollment('e1', 's-new', 'monthly'),
      enrollment('e2', 's-billed', 'monthly'),
      enrollment('e3', 's-paused', 'period'),
      enrollment('e4', 's-new', 'period'),
      // 期制（#2854）：別的期制的期繳報名不歸這期開
      enrollment('e5', 's-other-cal', 'period', '00000000-0000-0000-0000-0000000000cb'),
    ],
    meal_records: [
      meal('m1', 's-new', '2026-03-02'),
      meal('m2', 's-new', '2026-03-03'),
      // 只有餐費的學生也會開一張
      meal('m3', 's-meal', '2026-03-03'),
      // 別的月份不算
      meal('m4', 's-meal', '2026-04-01'),
      // 已蓋章＝已開過
      meal('m5', 's-billed', '2026-03-02', 'item-old'),
    ],
    invoice_items: [
      {
        id: 'ii-1',
        invoice_id: 'inv-1',
        type: 'tuition',
        enrollment_id: 'e2',
        period_month: '2026-03-01',
      },
    ],
    invoices: [
      {
        id: 'inv-1',
        campus_id: 'campus-1',
        org_id: ORG,
        student_id: 's-billed',
        note: '2026-03 帳務作業',
        voided_at: null,
      },
      // 手動開的不算「這個月開過」
      { id: 'inv-2', org_id: ORG, student_id: 's-billed', note: '補繳講義', voided_at: null },
      // 作廢的不算
      { id: 'inv-3', org_id: ORG, student_id: 's-new', note: '2026-03 帳務作業', voided_at: 'x' },
    ],
    renewal_requests: [{ id: 'rr', org_id: ORG, student_id: 's-paused', status: 'pending' }],
    students: [],
    audit_logs: [],
    organizations: [{ id: ORG, invoice_due_days: 14 }],
    billing_periods: [
      {
        id: PERIOD,
        org_id: ORG,
        calendar_id: CALENDAR,
        start_date: '2026-02-01',
        end_date: '2026-07-31',
        name: '春',
      },
      // 開帳窗（#第六張）：今天設 2026-12-08 時，45 天內的期最晚是 2027-01-22 開始
      { ...PERIOD_BASE, id: P_EDGE_OK, start_date: '2027-01-22', name: '邊界內' },
      { ...PERIOD_BASE, id: P_EDGE_LATE, start_date: '2027-01-23', name: '邊界外' },
    ],
  });
}

async function preview(
  db: ReturnType<typeof seed>,
  body: Record<string, unknown>,
  path = '/preview',
) {
  const pool = fakeBillingPool({ rows: (t) => db.rows(t), client: db.client as never });
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'u1');
    set('campusScope', null);
    set('auth', { pool });
    await next();
  });
  app.route('/', billingRunsRoute as unknown as Hono);
  const background: Promise<unknown>[] = [];
  const res = await app.request(
    path,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    {},
    {
      waitUntil: (p: Promise<unknown>) => background.push(p),
      passThroughOnException: () => undefined,
    } as never,
  );
  await Promise.all(background);
  return { res, body: (await res.json()) as Record<string, unknown>, pool };
}

describe('POST /api/billing-runs/preview', () => {
  // 帳務頁色面「預計約」跟頂欄分校走：指名別的分校＝那間沒有要開的
  it('?campusId= 縮小範圍：指名沒有報名的分校 → 0 張', async () => {
    const db = seed();
    const other = '00000000-0000-0000-0000-0000000000c2';
    const { res, body } = await preview(
      db,
      { periodMonth: '2026-03' },
      `/preview?campusId=${other}`,
    );
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ students: 0, tuitionTotal: 0, mealTotal: 0 });
  });

  it('月：學費＋餐費的張數與合計、已開過的人與這個月開過的張數', async () => {
    const db = seed();
    const { res, body } = await preview(db, { periodMonth: '2026-03' });
    expect(res.status).toBe(200);
    expect(body).toEqual({
      students: 2, // s-new（學費＋餐費）、s-meal（只有餐費）
      invoices: 2,
      tuitionEnrollments: 1,
      tuitionTotal: 3000,
      mealRecords: 3,
      mealTotal: 195,
      alreadyBilledStudents: 1, // s-billed
      invoicesAlreadyOpened: 1, // 手動的、作廢的不算
      endingClasses: [], // 替身的班沒有結束日（R26）
      suspendedUncounted: [],
      unscheduledClasses: [],
      periodMoves: [],
      heldForSchedule: [],
      skipped: [],
    });
  });

  it('一筆都不寫', async () => {
    const db = seed();
    const { pool } = await preview(db, { periodMonth: '2026-03' });
    expect(db.rows('invoices')).toHaveLength(3);
    expect(db.rows('meal_records').filter((m) => m['invoice_item_id'])).toHaveLength(1);
    expect(pool.statements.some((s) => /insert|update|delete|BEGIN/i.test(s))).toBe(false);
  });

  it('期：續課異動處理中的略過並列出，不算進張數與金額；沒有餐費；別的期制的報名不算', async () => {
    const { body } = await preview(seed(), { billingPeriodId: PERIOD });
    expect(body).toMatchObject({
      students: 1,
      tuitionEnrollments: 1,
      mealRecords: 0,
      mealTotal: 0,
      invoicesAlreadyOpened: 0,
      skipped: [{ studentId: 's-paused', studentName: null, reason: 'RENEWAL_PENDING' }],
    });
  });

  // ④（計畫席 12-08）：期也數「開帳開過幾張」—— 期 run 的單備註「〔期名〕帳務作業」
  // 「開過 N 張」要反查明細掛這期，替身不做反向 embed —— 張數由契約 billing-run-preview-sql 釘
  it('期 run 開出的單備註「〔期名〕帳務作業」；開完再預覽沒有要開的', async () => {
    const db = seed();
    const { body: r } = await preview(db, { billingPeriodId: PERIOD }, '/');
    expect(r['invoicesCreated']).toBe(1);
    expect(db.rows('invoices').at(-1)?.['note']).toBe('〔春〕帳務作業');
    const { body: after } = await preview(db, { billingPeriodId: PERIOD });
    expect(after).toMatchObject({ students: 0 });
  });

  it('期不存在 → 404', async () => {
    const { res } = await preview(seed(), {
      billingPeriodId: '00000000-0000-0000-0000-0000000000f9',
    });
    expect(res.status).toBe(404);
  });

  it('預覽說的＝按下去開的：張數與合計金額對得上（月）', async () => {
    const db = seed();
    const { body: p } = await preview(db, { periodMonth: '2026-03' });
    const { body: r } = await preview(db, { periodMonth: '2026-03' }, '/');
    expect(r['invoicesCreated']).toBe(p['students']);
    expect(r['totalAmount']).toBe(Number(p['tuitionTotal']) + Number(p['mealTotal']));
    // 開完再預覽：沒有要開的，開過的張數變多
    const { body: after } = await preview(db, { periodMonth: '2026-03' });
    expect(after).toMatchObject({
      students: 0,
      tuitionTotal: 0,
      mealTotal: 0,
      invoicesAlreadyOpened: 3,
    });
  });

  // 開帳窗：月最多到下個月、期開始日 45 天內。預覽與真的開帳走同一支 planRun，兩個入口各釘一次
  describe('開帳窗（月最多到下個月、期 45 天內）', () => {
    afterEach(() => vi.useRealTimers());
    const at = (iso: string) => vi.useFakeTimers({ toFake: ['Date'], now: new Date(iso) });

    it.each(['/preview', '/'])('%s：月超過下個月 → 400「還沒到可以開帳的月份」', async (path) => {
      at('2026-12-08T04:00:00Z');
      const { res, body } = await preview(seed(), { periodMonth: '2027-02' }, path);
      expect(res.status).toBe(400);
      expect(body['error']).toBe('還沒到可以開帳的月份');
      expect(body['code']).toBe('TOO_EARLY');
    });

    it.each(['/preview', '/'])('%s：月份只收 YYYY-MM，其他 400 指出欄位（#3366）', async (path) => {
      at('2026-12-08T04:00:00Z');
      for (const periodMonth of ['2026-12-01', '2026-13', '2026-00', '2026-1', '十二月']) {
        const { res, body } = await preview(seed(), { periodMonth }, path);
        expect(res.status, periodMonth).toBe(400);
        expect(JSON.stringify(body), periodMonth).toContain('periodMonth');
      }
    });

    it.each(['/preview', '/'])('%s：下個月（跨年）與本月不擋', async (path) => {
      at('2026-12-08T04:00:00Z');
      for (const periodMonth of ['2027-01', '2026-12']) {
        const { res } = await preview(seed(), { periodMonth }, path);
        expect(res.status).toBe(200);
      }
    });

    it.each(['/preview', '/'])('%s：期開始日第 46 天 → 400；第 45 天不擋', async (path) => {
      at('2026-12-08T04:00:00Z');
      const late = await preview(seed(), { billingPeriodId: P_EDGE_LATE }, path);
      expect(late.res.status).toBe(400);
      expect(late.body['code']).toBe('TOO_EARLY');
      expect(late.body['error']).toBe('這一期還沒到可以開帳的時候（開始日前 45 天內才能開）');
      const ok = await preview(seed(), { billingPeriodId: P_EDGE_OK }, path);
      expect(ok.res.status).toBe(200);
    });
  });
});
