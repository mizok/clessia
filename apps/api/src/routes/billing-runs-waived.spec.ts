import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { fakeBillingPool } from '../test-utils/fake-billing-pool';
import { createMultiOrgDb } from '../test-utils/multi-org-db';
import billingRunsRoute from './billing-runs';

/**
 * 報名一律開單（擁有者 12-07）：月結／期結對**談定金額明確是 0**（不是 null）的報名照開 0 元明細，
 * 帳本看得到免收生在上、原因寫在明細上。`agreed_amount` null 且方案沒金額的維持跳過。
 */

const ORG = '00000000-0000-0000-0000-0000000000aa';

const enrollment = (
  student: string,
  agreed_amount: number | null,
  adjustment_note: string | null = null,
) => ({
  id: `e-${student}`,
  org_id: ORG,
  student_id: student,
  class_id: 'class-1',
  status: 'active',
  billing_mode: 'monthly',
  effective_from: '2026-01-01',
  effective_to: null,
  agreed_amount,
  adjustment_note,
  fee_templates: null,
  classes: { campus_id: 'campus-1' },
});

async function runMonth() {
  const db = createMultiOrgDb({
    enrollments: [
      enrollment('s-free', 0, '老闆親戚，免學費'),
      enrollment('s-free-no-note', 0),
      enrollment('s-none', null),
      enrollment('s-paying', 3000),
    ],
    meal_records: [],
    invoice_items: [],
    invoices: [],
    renewal_requests: [],
    audit_logs: [],
    profiles: [],
    organizations: [{ id: ORG, invoice_due_days: 14 }],
    billing_periods: [],
  });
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
  const background: Promise<unknown>[] = [];
  const res = await app.request(
    '/',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ periodMonth: '2026-03' }),
    },
    {},
    {
      waitUntil: (p: Promise<unknown>) => background.push(p),
      passThroughOnException: () => undefined,
    } as never,
  );
  await Promise.all(background);
  expect(res.status).toBe(200);
  return db;
}

describe('POST /api/billing-runs —— 免收生（談定 0 元）', () => {
  it('談定 0 元照開 0 元明細，原因寫在明細上（沒寫原因寫「免收」）；談定 null、沒方案的不開', async () => {
    const db = await runMonth();
    const items = Object.fromEntries(
      db.rows('invoice_items').map((i) => [i['enrollment_id'], [Number(i['amount']), i['note']]]),
    );
    expect(items).toEqual({
      'e-s-free': [0, '老闆親戚，免學費'],
      'e-s-free-no-note': [0, '免收'],
      'e-s-paying': [3000, null],
    });
  });
});
