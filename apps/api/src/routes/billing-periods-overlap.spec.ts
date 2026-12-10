import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import billingPeriodsApp from './billing-periods';

/**
 * 期制（billing-rules 規則 1）：**同期制的期不得重疊，不同期制可以**；兩端都含，迄日＝下一期起日前一天是相鄰、可以。
 *
 * 用 `multi-org-db`：它真的照 `calendar_id`／日期條件過濾 —— 拿掉 `.eq('calendar_id')` 跨期制那條會紅、
 * 拿掉日期條件相鄰那條會紅。
 */
type Row = Record<string, unknown>;

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [TERM, EXAM, OLD, OTHER, UP, DOWN] = [1, 2, 3, 4, 5, 6].map(id);

const calendars = [
  { id: TERM, org_id: 'org-1', name: '國中部學期制', is_active: true },
  { id: EXAM, org_id: 'org-1', name: '會考衝刺制', is_active: true },
  { id: OLD, org_id: 'org-1', name: '舊制', is_active: false },
  { id: OTHER, org_id: 'org-2', name: '別家', is_active: true },
];
const existing = (over: Row = {}) => ({
  id: UP,
  org_id: 'org-1',
  calendar_id: TERM,
  name: '2026 上學期',
  start_date: '2026-02-01',
  end_date: '2026-08-31',
  ...over,
});

async function call(
  method: 'POST' | 'PUT',
  path: string,
  body: Row,
  periods: Row[] = [existing()],
  /** `'unreadable'`＝讀不到這家機構（單筆查詢回 error） */
  allowCrossCalendarOverlap: boolean | 'unreadable' = true,
) {
  const db = createMultiOrgDb({
    organizations: [
      ...(allowCrossCalendarOverlap === 'unreadable'
        ? []
        : [{ id: 'org-1', allow_cross_calendar_overlap: allowCrossCalendarOverlap }]),
      { id: 'org-2', allow_cross_calendar_overlap: false },
    ],
    billing_calendars: calendars,
    // 跨期制的 400 訊息要期制名：假 DB 不做 embed，列上直接帶 billing_calendars(name)
    billing_periods: periods.map((p) => ({
      billing_calendars: { name: calendars.find((c) => c.id === p['calendar_id'])?.name ?? null },
      ...p,
    })),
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
  app.route('/api/billing-periods', billingPeriodsApp);
  const res = await app.request(`/api/billing-periods${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Row, rows: db.rows('billing_periods') };
}

const create = (over: Row, periods?: Row[], allowCross: boolean | 'unreadable' = true) =>
  call(
    'POST',
    '',
    {
      calendarId: TERM,
      name: '新的一期',
      startDate: '2026-09-01',
      endDate: '2027-01-31',
      ...over,
    },
    periods,
    allowCross,
  );

describe('POST /api/billing-periods：同期制不得重疊', () => {
  it('同期制、日期重疊 → 409 OVERLAP，訊息說撞到哪一期（名字＋日期），沒有寫入', async () => {
    const res = await create({ startDate: '2026-08-15' });
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe('OVERLAP');
    expect(res.body['error']).toBe(
      '跟同一期制的「2026 上學期」（2026-02-01 ～ 2026-08-31）重疊。同一期制裡的期不能重疊',
    );
    expect(res.rows).toHaveLength(1);
  });

  it('相鄰（迄日＝下一期起日前一天）→ 可以建', async () => {
    const res = await create({ startDate: '2026-09-01' });
    expect(res.status).toBe(201);
    expect(res.body['data']).toMatchObject({ calendarId: TERM, startDate: '2026-09-01' });
  });

  it('起日＝別期迄日（同一天）→ 算重疊', async () => {
    expect((await create({ startDate: '2026-08-31' })).status).toBe(409);
  });

  it('迄日＝別期起日（同一天）→ 算重疊；迄日是別期起日前一天 → 相鄰、可以', async () => {
    const touch = await create({ startDate: '2026-01-01', endDate: '2026-02-01' });
    expect([touch.status, touch.body['code']]).toEqual([409, 'OVERLAP']);
    expect((await create({ startDate: '2026-01-01', endDate: '2026-01-31' })).status).toBe(201);
  });

  it('不同期制、日期重疊 → 可以建（跨期制互不影響）', async () => {
    const res = await create({ calendarId: EXAM, startDate: '2026-03-01' });
    expect(res.status).toBe(201);
    expect(res.rows).toHaveLength(2);
  });

  it('別機構同期制 id 的期不算（重疊只看自己機構）', async () => {
    const res = await create({ startDate: '2026-03-01' }, [existing({ org_id: 'org-2' })]);
    expect(res.status).toBe(201);
  });

  it('期制是別機構的 → 404；停用的期制 → 400，都沒有寫入', async () => {
    const foreign = await create({ calendarId: OTHER });
    expect([foreign.status, foreign.body['code']]).toEqual([404, 'CALENDAR_NOT_FOUND']);
    const inactive = await create({ calendarId: OLD });
    expect([inactive.status, inactive.body['code']]).toEqual([400, 'CALENDAR_INACTIVE']);
    expect(inactive.rows).toHaveLength(1);
  });

  it('沒給期制 → 400（期一定屬於一個期制）', async () => {
    const res = await call('POST', '', {
      name: 'x',
      startDate: '2027-02-01',
      endDate: '2027-03-01',
    });
    expect(res.status).toBe(400);
  });
});

describe('PUT /api/billing-periods/:id：改日期撞到同期制的期', () => {
  const two = [
    existing(),
    existing({
      id: DOWN,
      name: '2026 下學期',
      start_date: '2026-09-01',
      end_date: '2027-01-31',
    }),
  ];

  it('把迄日往後推到下一期裡 → 409，說撞到「2026 下學期」，日期沒變', async () => {
    const res = await call('PUT', `/${UP}`, { endDate: '2026-09-15' }, two);
    expect(res.status).toBe(409);
    expect(res.body['error']).toContain('「2026 下學期」（2026-09-01 ～ 2027-01-31）');
    expect(res.rows.find((r) => r['id'] === UP)!['end_date']).toBe('2026-08-31');
  });

  it('只改自己的日期、不碰別期 → 可以（不跟自己比）', async () => {
    const res = await call('PUT', `/${UP}`, { startDate: '2026-01-15' }, two);
    expect(res.status).toBe(200);
  });

  it('只改名 → 不檢查重疊（就算資料裡已經有重疊的期）', async () => {
    const overlapping = [
      existing(),
      existing({ id: 'p-x', name: '重疊的', start_date: '2026-05-01' }),
    ];
    const res = await call('PUT', `/${UP}`, { name: '改名' }, overlapping);
    expect(res.status).toBe(200);
  });
});

/**
 * 易用性第 2 線④（擁有者 12-10）：不同期制的期重疊預設不允許 —— 機構設定
 * `allow_cross_calendar_overlap` 關（預設）時建期／改日期撞到別期制的期回 400，講人話＋去哪裡開；
 * 開著照舊可以。既有已重疊的期不動（只改名不檢查）。
 */
describe('不同期制的期重疊：跟機構開關走', () => {
  it('開關關著（預設）：建期撞到別期制的期 → 400 CROSS_CALENDAR_OVERLAP，說撞到哪個期制哪一期、去哪裡開，沒有寫入', async () => {
    const res = await create({ calendarId: EXAM, startDate: '2026-03-01' }, undefined, false);
    expect([res.status, res.body['code']]).toEqual([400, 'CROSS_CALENDAR_OVERLAP']);
    expect(res.body['error']).toBe(
      '跟「國中部學期制」的「2026 上學期」（2026-02-01 ～ 2026-08-31）重疊。不同期制的期預設不能重疊；真的要重疊，請到「系統設定 › 繳費」打開「允許不同期制的期重疊」',
    );
    expect(res.rows).toHaveLength(1);
  });

  // 讀不到開關不能當成「關著」去擋（也不能當開著放行）：500，一筆不寫
  it('讀機構開關失敗 → 500 DB_ERROR，沒有寫入', async () => {
    const res = await create(
      { calendarId: EXAM, startDate: '2026-03-01' },
      undefined,
      'unreadable',
    );
    expect([res.status, res.body['code']]).toEqual([500, 'DB_ERROR']);
    expect(res.rows).toHaveLength(1);
  });

  it('開關關著：不重疊照常建；相鄰（隔天開始）也可以', async () => {
    const res = await create({ calendarId: EXAM, startDate: '2026-09-01' }, undefined, false);
    expect(res.status).toBe(201);
  });

  it('開關開著：建期跟別期制重疊 → 可以（同期制仍 409）', async () => {
    const ok = await create({ calendarId: EXAM, startDate: '2026-03-01' }, undefined, true);
    expect(ok.status).toBe(201);
    const same = await create({ startDate: '2026-03-01' }, undefined, true);
    expect([same.status, same.body['code']]).toEqual([409, 'OVERLAP']);
  });

  it('開關關著：改日期撞到別期制的期 → 400、日期沒變；只改名不檢查（既有重疊不動）', async () => {
    const both = [
      existing(),
      existing({
        id: DOWN,
        calendar_id: EXAM,
        name: '衝刺期',
        start_date: '2026-09-01',
        end_date: '2026-12-31',
      }),
    ];
    const moved = await call('PUT', `/${UP}`, { endDate: '2026-09-15' }, both, false);
    expect([moved.status, moved.body['code']]).toEqual([400, 'CROSS_CALENDAR_OVERLAP']);
    expect(moved.rows.find((r) => r['id'] === UP)!['end_date']).toBe('2026-08-31');

    const already = [existing(), existing({ id: DOWN, calendar_id: EXAM, name: '衝刺期' })];
    const renamed = await call('PUT', `/${UP}`, { name: '改名' }, already, false);
    expect(renamed.status).toBe(200);
  });

  it('別機構的期不算（別家的開關、別家的期都不影響）', async () => {
    const res = await create(
      { calendarId: EXAM, startDate: '2026-03-01' },
      [existing({ org_id: 'org-2' })],
      false,
    );
    expect(res.status).toBe(201);
  });
});
