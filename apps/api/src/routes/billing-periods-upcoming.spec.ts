import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/taipei-date', () => ({ getCurrentTaipeiDateString: () => '2026-10-04' }));

import { createMultiOrgDb, withMaxRows } from '../test-utils/multi-org-db';
import billingPeriodsApp from './billing-periods';

/**
 * `GET /api/billing-periods/upcoming-unbilled`（#1293）。
 *
 * 用 `multi-org-db`：它**真的照條件過濾**（含嵌入欄位 `invoices.org_id`、`or`、head count），
 * 守的是「14 天窗口」「只算在讀的期繳」「別 org 的明細不算開過」這幾個條件 ——
 * 替身不篩的話拿掉它們照樣綠。
 *
 * #1342：兩種計數都交給 DB（每期一支 head count）。`withMaxRows` 模擬 `max_rows = 1000`，
 * 撈列回來數的寫法超過一千筆會靜默少算（或把已開的期誤判成沒開）。
 */
type Row = Record<string, unknown>;

const OTHER_ORG = 'org-2';
/** 期 run 開出的帳單備註（`lib/billing-run-note.ts`）；只有這種單算「開帳跑過」 */
const RUN_NOTE = '〔期 x〕帳務作業';

async function get(
  tables: Record<string, Row[]>,
  opts: {
    maxRows?: number;
    campusScope?: string[] | null;
    path?: string;
    permissions?: string[];
  } = {},
) {
  const db = createMultiOrgDb(tables);
  // 記下查過哪些表（「沒有窗口內的期就不查報名與明細」要斷言的是沒查，不只是結果空）
  const queried: string[] = [];
  const base = opts.maxRows ? withMaxRows(db.client, opts.maxRows) : db.client;
  const client = new Proxy(base as { from: (table: string) => unknown }, {
    get: (target, prop) =>
      prop === 'from'
        ? (table: string) => (queried.push(table), target.from(table))
        : Reflect.get(target, prop),
  });
  const app = new Hono();
  app.use('/api/*', async (c, next) => {
    const ctx = c as unknown as { set: (k: string, v: unknown) => void };
    ctx.set('supabase', client);
    ctx.set('orgId', 'org-1');
    ctx.set('userId', 'user-1');
    ctx.set('roles', ['admin']);
    ctx.set('permissions', opts.permissions ?? ['manage_finance']);
    ctx.set('campusScope', opts.campusScope ?? null);
    // 要扣掉的人（這期已有學費、還沒開課）由契約 period-moves-3529 驗
    ctx.set('auth', { pool: { query: async () => ({ rows: [] }) } });
    await next();
  });
  app.route('/api/billing-periods', billingPeriodsApp);
  const res = await app.request(opts.path ?? '/api/billing-periods/upcoming-unbilled');
  return { res, body: (await res.json()) as { data: Array<Record<string, unknown>> }, queried };
}

// 期與報名的方案都在「學期制」—— 期 run 只收方案期制＝這期期制的報名（billing-rules 規則 1「期制」）
const period = (id: string, start: string, end: string, calendar_id = 'cal-term') => ({
  id,
  org_id: 'org-1',
  calendar_id,
  name: `期 ${id}`,
  start_date: start,
  end_date: end,
});
const enrollment = (over: Row = {}) => ({
  org_id: 'org-1',
  status: 'active',
  billing_mode: 'period',
  billable_from: '2026-09-01',
  effective_to: null,
  fee_templates: { calendar_id: 'cal-term' },
  ...over,
});

describe('GET /api/billing-periods/upcoming-unbilled（#1293）', () => {
  // 12-07：mount 改成只擋寫（報名要讀期別），待開單提醒仍只給財務
  it('沒有 manage_finance → 403，不查任何表', async () => {
    const { res, queried } = await get({}, { permissions: ['manage_students'] });
    expect(res.status).toBe(403);
    expect(queried).toEqual([]);
  });

  it('14 天內開始、有期繳生、還沒開 → 列出（含距今天數與待開報名數）', async () => {
    const { res, body } = await get({
      billing_periods: [period('p1', '2026-10-15', '2027-01-31')],
      enrollments: [enrollment(), enrollment()],
      invoice_items: [],
    });
    expect(res.status).toBe(200);
    expect(body.data).toEqual([
      {
        periodId: 'p1',
        name: '期 p1',
        startDate: '2026-10-15',
        endDate: '2027-01-31',
        daysUntil: 11,
        stage: 'upcoming',
        pendingEnrollmentCount: 2,
      },
    ]);
  });

  it('跟著班結束、原本在讀的照數；停權跟著結束的、自己退班的不數（#3476）', async () => {
    const left = { status: 'withdrawal', effective_to: '2026-10-20' };
    const { body } = await get({
      billing_periods: [period('p1', '2026-10-15', '2027-01-31')],
      enrollments: [
        enrollment(),
        enrollment({ ...left, enrollment_end_snapshots: { status: 'active' } }),
        enrollment({ ...left, enrollment_end_snapshots: { status: 'suspended' } }),
        enrollment(left),
      ],
      invoice_items: [],
    });
    expect(body.data.map((d) => d['pendingEnrollmentCount'])).toEqual([2]);
  });

  // 開帳入口搬家④（計畫席 12-08）：已開始、已結束的期，開帳沒跑過就一直提醒；15 天後才開始的不列
  it('已開始、已結束還沒跑的也列（stage）；15 天後才開始的不列', async () => {
    const { body } = await get({
      billing_periods: [
        period('ended', '2026-06-01', '2026-10-03'),
        period('today', '2026-10-04', '2027-01-31'),
        period('endsToday', '2026-09-01', '2026-10-04'),
        period('edge', '2026-10-18', '2027-01-31'),
        period('far', '2026-10-19', '2027-01-31'),
      ],
      enrollments: [enrollment({ billable_from: '2026-05-01' })],
      invoice_items: [],
    });
    expect(body.data.map((d) => [d['periodId'], d['stage'], d['daysUntil']])).toEqual([
      ['ended', 'ended', -125],
      ['endsToday', 'started', -33],
      ['today', 'started', 0],
      ['edge', 'upcoming', 14],
    ]);
  });

  it('手動開的單不算跑過：只有期 run 的備註才算', async () => {
    const { body } = await get({
      billing_periods: [
        period('manual', '2026-10-10', '2027-01-31'),
        period('run', '2026-10-11', '2027-01-31'),
      ],
      enrollments: [enrollment()],
      invoice_items: [
        {
          billing_period_id: 'manual',
          invoices: { org_id: 'org-1', voided_at: null, note: '補開學費' },
        },
        { billing_period_id: 'manual', invoices: { org_id: 'org-1', voided_at: null, note: null } },
        {
          billing_period_id: 'run',
          invoices: { org_id: 'org-1', voided_at: null, note: RUN_NOTE },
        },
      ],
    });
    expect(body.data.map((d) => d['periodId'])).toEqual(['manual']);
  });

  /** #1305：提前天數是機構設定（預設 14）。設 7 天：10 天後開始的不列、5 天後的列 */
  it('窗口天數讀機構設定 billing_reminder_days', async () => {
    const { body } = await get({
      organizations: [{ id: 'org-1', billing_reminder_days: 7 }],
      billing_periods: [
        period('in', '2026-10-09', '2027-01-31'),
        period('edge', '2026-10-11', '2027-01-31'),
        period('out', '2026-10-14', '2027-01-31'),
      ],
      enrollments: [enrollment()],
      invoice_items: [],
    });
    expect(body.data.map((d) => d['periodId'])).toEqual(['in', 'edge']);
  });

  it('已經有一筆沒作廢的明細 → 不列；只有作廢的 → 照列', async () => {
    const { body } = await get({
      billing_periods: [
        period('billed', '2026-10-10', '2027-01-31'),
        period('voided', '2026-10-11', '2027-01-31'),
      ],
      enrollments: [enrollment()],
      invoice_items: [
        {
          billing_period_id: 'billed',
          invoices: { org_id: 'org-1', voided_at: null, note: RUN_NOTE },
        },
        {
          billing_period_id: 'voided',
          invoices: { org_id: 'org-1', voided_at: '2026-10-01', note: RUN_NOTE },
        },
      ],
    });
    expect(body.data.map((d) => d['periodId'])).toEqual(['voided']);
  });

  it('只數方案期制＝這期期制的報名：別期制、沒方案的期繳報名不算（期制）', async () => {
    const { body } = await get({
      billing_periods: [
        period('term', '2026-10-15', '2027-01-31'),
        period('exam', '2026-10-16', '2027-01-31', 'cal-exam'),
      ],
      enrollments: [
        enrollment(),
        enrollment(),
        enrollment({ fee_templates: { calendar_id: 'cal-exam' } }),
        enrollment({ fee_templates: null }),
      ],
      invoice_items: [],
    });
    expect(body.data.map((d) => [d['periodId'], d['pendingEnrollmentCount']])).toEqual([
      ['term', 2],
      ['exam', 1],
    ]);
  });

  it('沒有該開的（沒有在讀的期繳報名與這期重疊）→ 不列', async () => {
    const { body } = await get({
      billing_periods: [period('p1', '2026-10-15', '2027-01-31')],
      enrollments: [
        enrollment({ billing_mode: 'monthly' }),
        enrollment({ status: 'withdrawn' }),
        enrollment({ effective_to: '2026-10-10' }), // 這期開始前就結束
        enrollment({ billable_from: '2027-02-01' }), // 這期結束後才開始
      ],
      invoice_items: [],
    });
    expect(body.data).toEqual([]);
  });

  it('沒有窗口內的期 → 空陣列，不查報名與明細', async () => {
    const { body, queried } = await get({ billing_periods: [], enrollments: [enrollment()] });
    expect(body.data).toEqual([]);
    expect(queried).toContain('billing_periods');
    expect(queried.some((t) => t === 'enrollments' || t === 'invoice_items')).toBe(false);
  });

  it('明細經 invoices 篩本機構：別 org 的有效明細不算這期開過', async () => {
    const { body } = await get({
      billing_periods: [period('p1', '2026-10-15', '2027-01-31')],
      enrollments: [enrollment()],
      invoice_items: [
        {
          billing_period_id: 'p1',
          invoices: { org_id: OTHER_ORG, voided_at: null, note: RUN_NOTE },
        },
      ],
    });
    expect(body.data.map((d) => d['periodId'])).toEqual(['p1']);
  });

  it('別 org 的期繳報名不算進待開數', async () => {
    const { body } = await get({
      billing_periods: [period('p1', '2026-10-15', '2027-01-31')],
      enrollments: [enrollment(), enrollment({ org_id: OTHER_ORG })],
      invoice_items: [],
    });
    expect(body.data[0]?.['pendingEnrollmentCount']).toBe(1);
  });

  // #1342 陷阱：PostgREST 撈列只回前 1000 列、不報錯
  it('待開報名破千：數字是 1001 不是 1000', async () => {
    const { body } = await get(
      {
        billing_periods: [period('p1', '2026-10-15', '2027-01-31')],
        enrollments: Array.from({ length: 1001 }, () => enrollment()),
        invoice_items: [],
      },
      { maxRows: 1000 },
    );
    expect(body.data[0]?.['pendingEnrollmentCount']).toBe(1001);
  });

  it('明細破千：前一期 1000 筆作廢明細擠掉後一期那筆有效的 → 後一期仍判為已開', async () => {
    const { body } = await get(
      {
        billing_periods: [
          period('a', '2026-10-10', '2027-01-31'),
          period('b', '2026-10-11', '2027-01-31'),
        ],
        enrollments: [enrollment()],
        invoice_items: [
          ...Array.from({ length: 1000 }, () => ({
            billing_period_id: 'a',
            invoices: { org_id: 'org-1', voided_at: '2026-10-01', note: RUN_NOTE },
          })),
          {
            billing_period_id: 'b',
            invoices: { org_id: 'org-1', voided_at: null, note: RUN_NOTE },
          },
        ],
      },
      { maxRows: 1000 },
    );
    expect(body.data.map((d) => d['periodId'])).toEqual(['a']);
  });
});

/**
 * #1314 DB-campus PR-a：受限的管理員只看自己範圍。原本兩支計數都不看分校 ——
 * A 校主任看到全機構的待開數，而 B 校開過單之後，A 校還沒開的待辦會跟著消失。
 */
describe('upcoming-unbilled 的分校範圍', () => {
  const inCampus = (campus: string) => ({ classes: { campus_id: campus } });
  const tables = (billedCampus: string | null) => ({
    billing_periods: [period('p1', '2026-10-15', '2027-01-31')],
    enrollments: [enrollment(inCampus('A')), enrollment(inCampus('A')), enrollment(inCampus('B'))],
    invoice_items: billedCampus
      ? [
          {
            id: 'it-1',
            billing_period_id: 'p1',
            invoices: { org_id: 'org-1', voided_at: null, note: RUN_NOTE },
            enrollments: inCampus(billedCampus),
          },
        ]
      : [],
  });

  it('受限 A：只數 A 的期繳生', async () => {
    const { body } = await get(tables(null), { campusScope: ['A'] });
    expect(body.data.map((d) => d['pendingEnrollmentCount'])).toEqual([2]);
  });

  it('受限 A：B 校開過單，A 的待辦還在', async () => {
    const { body } = await get(tables('B'), { campusScope: ['A'] });
    expect(body.data.map((d) => d['pendingEnrollmentCount'])).toEqual([2]);
  });

  it('受限 A：A 校開過單就不再列', async () => {
    const { body } = await get(tables('A'), { campusScope: ['A'] });
    expect(body.data).toEqual([]);
  });

  it('不受限：照舊看全機構（任一校開過就算開過）', async () => {
    expect((await get(tables(null))).body.data.map((d) => d['pendingEnrollmentCount'])).toEqual([
      3,
    ]);
    expect((await get(tables('B'))).body.data).toEqual([]);
  });

  // 一個分校都沒被指派＝fail-closed（campusFilterIds 的空清單）
  it('受限但沒有任何分校：沒有待辦', async () => {
    const { body } = await get(tables(null), { campusScope: [] });
    expect(body.data).toEqual([]);
  });

  // 列表的 overlappingEnrollmentCount 跟待開單共用同一個計數，範圍也要一樣
  it('收費期間列表的 overlappingEnrollmentCount：受限只數範圍內，不受限照舊', async () => {
    const list = { path: '/api/billing-periods' };
    const counts = async (campusScope: string[] | null) =>
      (await get(tables(null), { ...list, campusScope })).body.data.map(
        (d) => d['overlappingEnrollmentCount'],
      );
    expect(await counts(['A'])).toEqual([2]);
    expect(await counts(null)).toEqual([3]);
    expect(await counts([])).toEqual([0]);
  });
});

describe('upcoming-unbilled 的 campusId（#1314 DB-campus）', () => {
  const UA = '00000000-0000-0000-0000-0000000000ca';
  const UB = '00000000-0000-0000-0000-0000000000cb';
  const tables = {
    billing_periods: [period('p1', '2026-10-15', '2027-01-31')],
    enrollments: [
      enrollment({ classes: { campus_id: UA } }),
      enrollment({ classes: { campus_id: UA } }),
      enrollment({ classes: { campus_id: UB } }),
    ],
    invoice_items: [],
  };
  const pending = async (query: string, campusScope: string[] | null) =>
    (
      await get(tables, { path: `/api/billing-periods/upcoming-unbilled${query}`, campusScope })
    ).body.data.map((d) => d['pendingEnrollmentCount']);

  it('不受限選 A：只數 A；不帶照舊全部', async () => {
    expect(await pending(`?campusId=${UA}`, null)).toEqual([2]);
    expect(await pending('', null)).toEqual([3]);
  });

  it('受限 A 指定 B：交集是空的', async () => {
    expect(await pending(`?campusId=${UB}`, [UA])).toEqual([]);
  });
});
