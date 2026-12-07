import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import feeTemplatesApp from './fee-templates';

/**
 * 期繳方案一定指一個期制、其他模式一定不指（DB 的 `fee_templates_calendar_mode_check`，這裡先回 400 講人話）。
 * 有報名在用的方案不能換期制 —— 換了等於把那些報名搬到另一組期收。
 */
type Row = Record<string, unknown>;

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [TERM, EXAM, OLD, OTHER, TPL] = [1, 2, 3, 4, 5].map(id);

const calendars = [
  { id: TERM, org_id: 'org-1', name: '學期制', is_active: true },
  { id: EXAM, org_id: 'org-1', name: '衝刺制', is_active: true },
  { id: OLD, org_id: 'org-1', name: '舊制', is_active: false },
  { id: OTHER, org_id: 'org-2', name: '別家', is_active: true },
];
const template = (over: Row = {}) => ({
  id: TPL,
  org_id: 'org-1',
  name: '期繳',
  billing_mode: 'period',
  calendar_id: TERM,
  amount: 18000,
  is_active: true,
  ...over,
});

async function call(method: 'POST' | 'PUT', path: string, body: Row, tables: Record<string, Row[]> = {}) {
  const db = createMultiOrgDb({
    billing_calendars: calendars,
    fee_templates: [template()],
    enrollments: [],
    ...tables,
  });
  const app = new Hono();
  app.use('/api/*', async (c, next) => {
    const ctx = c as unknown as { set: (k: string, v: unknown) => void };
    ctx.set('supabase', db.client);
    ctx.set('orgId', 'org-1');
    ctx.set('userId', 'user-1');
    ctx.set('campusScope', null);
    await next();
  });
  app.route('/api/fee-templates', feeTemplatesApp);
  const res = await app.request(`/api/fee-templates${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Row, rows: db.rows('fee_templates') };
}

const create = (over: Row) =>
  call('POST', '', { name: '新方案', billingMode: 'period', amount: 15000, ...over });

describe('POST /api/fee-templates：期繳必選期制', () => {
  it('期繳＋本機構啟用中的期制 → 201，回 calendarId', async () => {
    const res = await create({ calendarId: EXAM });
    expect(res.status).toBe(201);
    expect(res.body['data']).toMatchObject({ billingMode: 'period', calendarId: EXAM });
  });

  it('期繳沒選期制 → 400 CALENDAR_REQUIRED，沒寫入', async () => {
    const res = await create({});
    expect([res.status, res.body['code'], res.body['error']]).toEqual([
      400,
      'CALENDAR_REQUIRED',
      '期繳方案要選一個期制',
    ]);
    expect(res.rows).toHaveLength(1);
  });

  it('月繳帶期制 → 400 CALENDAR_NOT_ALLOWED；月繳不帶 → 201、calendarId null', async () => {
    const bad = await create({ billingMode: 'monthly', calendarId: TERM });
    expect([bad.status, bad.body['code']]).toEqual([400, 'CALENDAR_NOT_ALLOWED']);
    const ok = await create({ billingMode: 'monthly' });
    expect(ok.status).toBe(201);
    expect((ok.body['data'] as Row)['calendarId']).toBeNull();
  });

  it('別機構的期制 → 404；停用的期制 → 400', async () => {
    expect((await create({ calendarId: OTHER })).body['code']).toBe('CALENDAR_NOT_FOUND');
    expect((await create({ calendarId: OLD })).body['code']).toBe('CALENDAR_INACTIVE');
  });
});

describe('PUT /api/fee-templates/:id：換期制', () => {
  it('沒有報名在用 → 可以換', async () => {
    const res = await call('PUT', `/${TPL}`, { calendarId: EXAM });
    expect(res.status).toBe(200);
    expect(res.rows[0]!['calendar_id']).toBe(EXAM);
  });

  it('有報名在用 → 409 CALENDAR_IN_USE，期制沒變', async () => {
    const res = await call('PUT', `/${TPL}`, { calendarId: EXAM }, {
      enrollments: [{ id: 'e1', org_id: 'org-1', fee_template_id: TPL }],
    });
    expect([res.status, res.body['code']]).toEqual([409, 'CALENDAR_IN_USE']);
    expect(res.rows[0]!['calendar_id']).toBe(TERM);
  });

  it('期繳改月繳：期制跟著清掉', async () => {
    const res = await call('PUT', `/${TPL}`, { billingMode: 'monthly' });
    expect(res.status).toBe(200);
    expect(res.rows[0]).toMatchObject({ billing_mode: 'monthly', calendar_id: null });
  });

  it('月繳改期繳沒給期制 → 400 CALENDAR_REQUIRED', async () => {
    const res = await call('PUT', `/${TPL}`, { billingMode: 'period' }, {
      fee_templates: [template({ billing_mode: 'monthly', calendar_id: null })],
    });
    expect([res.status, res.body['code']]).toEqual([400, 'CALENDAR_REQUIRED']);
  });

  it('只改金額：不碰期制、不查在用', async () => {
    const res = await call('PUT', `/${TPL}`, { amount: 20000 }, {
      enrollments: [{ id: 'e1', org_id: 'org-1', fee_template_id: TPL }],
    });
    expect(res.status).toBe(200);
    expect(res.rows[0]).toMatchObject({ amount: 20000, calendar_id: TERM });
  });
});
