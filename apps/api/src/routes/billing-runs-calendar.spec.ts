import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { fakeBillingPool } from '../test-utils/fake-billing-pool';
import { createMultiOrgDb } from '../test-utils/multi-org-db';
import billingRunsRoute from './billing-runs';

/**
 * 期制（billing-rules 規則 1）：期 run 只撈**方案的期制＝這期的期制**、日期重疊的期繳報名。
 * 兩個期制的期日期重疊時，各期 run 只收自己期制的報名 —— 同一筆報名不會被兩期收（擁有者 12-07）。
 */

const ORG = '00000000-0000-0000-0000-0000000000aa';
const TERM_PERIOD = '00000000-0000-0000-0000-0000000000f1';
const EXAM_PERIOD = '00000000-0000-0000-0000-0000000000f2';

const enrollment = (id: string, student: string, calendarId: string | null) => ({
  id,
  org_id: ORG,
  student_id: student,
  class_id: 'class-1',
  status: 'active',
  billing_mode: 'period',
  effective_from: '2026-01-01',
  effective_to: null,
  agreed_amount: 3000,
  fee_templates: calendarId === null ? null : { amount: 3000, calendar_id: calendarId },
  classes: { campus_id: 'campus-1' },
});

function seed() {
  return createMultiOrgDb({
    enrollments: [
      enrollment('e1-term', 's1', 'cal-term'),
      enrollment('e2-term', 's2', 'cal-term'),
      enrollment('e3-exam', 's3', 'cal-exam'),
      // 期繳卻沒有方案：不屬於任何期制，哪一期都不收
      enrollment('e4-none', 's4', null),
    ],
    meal_records: [],
    invoice_items: [],
    invoices: [],
    renewal_requests: [],
    audit_logs: [],
    profiles: [],
    organizations: [{ id: ORG, invoice_due_days: 14 }],
    // 兩期日期重疊，但在不同期制
    billing_periods: [
      {
        id: TERM_PERIOD,
        org_id: ORG,
        calendar_id: 'cal-term',
        start_date: '2026-02-01',
        end_date: '2026-07-31',
        name: '學期',
      },
      {
        id: EXAM_PERIOD,
        org_id: ORG,
        calendar_id: 'cal-exam',
        start_date: '2026-03-01',
        end_date: '2026-05-31',
        name: '衝刺',
      },
    ],
  });
}

async function run(db: ReturnType<typeof seed>, billingPeriodId: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'u1');
    set('campusScope', null);
    set('auth', { pool: fakeBillingPool({ rows: (t) => db.rows(t), client: db.client as never }) });
    await next();
  });
  app.route('/', billingRunsRoute as unknown as Hono);
  const res = await app.request(
    '/',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ billingPeriodId }),
    },
    {},
    { waitUntil: () => undefined, passThroughOnException: () => undefined } as never,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { invoicesCreated: number; tuitionItems: number };
}

const tuition = (db: ReturnType<typeof seed>) =>
  db
    .rows('invoice_items')
    .filter((row) => row['type'] === 'tuition')
    .map((row) => [row['enrollment_id'], row['billing_period_id']]);

describe('POST /api/billing-runs 期 run —— 只撈這期期制的報名（期制）', () => {
  it('學期制的期：只收學期制方案的報名；衝刺制與沒方案的不收', async () => {
    const db = seed();
    const body = await run(db, TERM_PERIOD);
    expect(body.tuitionItems).toBe(2);
    expect(tuition(db)).toEqual([
      ['e1-term', TERM_PERIOD],
      ['e2-term', TERM_PERIOD],
    ]);
  });

  it('衝刺制的期（日期跟學期重疊）：只收衝刺制的那一筆', async () => {
    const db = seed();
    await run(db, EXAM_PERIOD);
    expect(tuition(db)).toEqual([['e3-exam', EXAM_PERIOD]]);
  });

  it('兩期都跑：每筆報名只被自己期制的期收一次；重跑不重開（冪等照舊）', async () => {
    const db = seed();
    await run(db, TERM_PERIOD);
    await run(db, EXAM_PERIOD);
    const again = await run(db, TERM_PERIOD);
    expect(again.invoicesCreated).toBe(0);
    expect(tuition(db).map(([e]) => e)).toEqual(['e1-term', 'e2-term', 'e3-exam']);
  });
});
