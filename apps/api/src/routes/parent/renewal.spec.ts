import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/taipei-date', () => ({ getCurrentTaipeiDateString: () => '2026-10-04' }));

import type { ClassDays } from '../../lib/proration';
import type { PeriodSession } from '../../lib/period-sessions';
import renewalRoute, { CLASS_SELECT } from './renewal';

const CHILD = '00000000-0000-0000-0000-000000000001';
const SIBLING = '00000000-0000-0000-0000-000000000002';
const STRANGER = '00000000-0000-0000-0000-000000000009';

type Row = Record<string, unknown>;

/**
 * 替身**真的實作 `eq`**（孩子、狀態、計費模式）—— 守的是「兄弟姊妹不混進來」與「只列期繳」，
 * 替身不篩的話拿掉那幾個 eq 照樣綠（charter 1307 §一）。`gt`／`order`／`limit`／`in` 記下來不執行，
 * 期與班由 fixture 直接給。
 */
function fakeChildDb(fixture: {
  periods: Row[];
  enrollments: Row[];
  classes: Row[];
  requests?: Row[];
  /** 機構折算依據；舊案例都是按天寫的，預設 days */
  basis?: 'days' | 'sessions';
  sessions?: Row[];
  /** 讀折算依據失敗 */
  basisError?: boolean;
  /** 讀這期的堂失敗 */
  sessionsError?: boolean;
  classDays?: Record<string, ClassDays>;
  /** 讀班的起訖日失敗 */
  classDaysError?: boolean;
}) {
  const chain = (rows: Row[]) => {
    const filters: Array<[string, unknown]> = [];
    const excluded: Array<[string, unknown]> = [];
    const q: any = {
      // 嵌入的列（收班快照）另外篩，不影響報名列；跟著班結束的由契約守（class-auto-end-3476）
      eq: (column: string, value: unknown) => (
        column.includes('.') || filters.push([column, value]),
        q
      ),
      or: (expression: string) => {
        expect(expression).toContain('status.in.(active)');
        filters.push(['status', 'active']);
        return q;
      },
      gt: () => q,
      order: () => q,
      limit: () => q,
      in: () => q,
      gte: () => q,
      lte: () => q,
      neq: (column: string, value: unknown) => (excluded.push([column, value]), q),
      then: (onfulfilled: (value: unknown) => unknown) =>
        Promise.resolve({
          data: rows.filter(
            (row) =>
              filters.every(([col, val]) => row[col] === val) &&
              excluded.every(([col, val]) => row[col] !== val),
          ),
          error: null,
        }).then(onfulfilled),
    };
    return q;
  };
  return {
    from: (table: string) => ({
      select: () =>
        chain(
          table === 'enrollments'
            ? fixture.enrollments
            : table === 'renewal_requests'
              ? (fixture.requests ?? [])
              : [],
        ),
    }),
    orgRef: (table: string) => ({
      select: () =>
        chain(
          table === 'billing_periods'
            ? fixture.periods
            : table === 'classes'
              ? fixture.classes
              : [],
        ),
    }),
    // 這期的堂（#3480，SQL）：照 fixture 的課堂排出來；要付哪幾堂仍走真的 sessionCounts
    periodSessionsOf: async (
      classIds: readonly string[],
      period: { start: string; end: string },
    ) => {
      const out = new Map<string, PeriodSession[]>();
      (fixture.sessions ?? [])
        .filter((r) => classIds.includes(r['class_id'] as string))
        .filter(
          (r) =>
            (r['session_date'] as string) >= period.start &&
            (r['session_date'] as string) <= period.end,
        )
        .forEach((r, i) => {
          const off = r['status'] === 'cancelled';
          const date = (r['original_date'] as string | undefined) ?? (r['session_date'] as string);
          const actual = r['session_date'] as string;
          out.set(r['class_id'] as string, [
            ...(out.get(r['class_id'] as string) ?? []),
            {
              sessionId: `s${i}`,
              originalDate: date,
              actualDate: off ? null : actual,
              startTime: off ? null : '18:00',
              state: off ? 'cancelled' : actual === date ? 'held' : 'moved',
              cancelledAt: (r['cancelled_at'] as string | undefined) ?? null,
              takenSessionId: off ? null : `s${i}`,
              attendeeIds: null,
              classEndCancelled: false,
            },
          ]);
        });
      const sessions = new Map([...out].map(([id, rows]) => [id, { rows, openEnded: false }]));
      return { sessions, error: fixture.sessionsError ? new Error('boom') : null };
    },
    // 班的起訖（#3501，SQL）；算法在 lib/proration.spec，取哪個結束日在 contract/class-days-3501
    classDaysOf: async () => ({
      days: new Map(Object.entries(fixture.classDays ?? {})),
      error: fixture.classDaysError ? new Error('boom') : null,
    }),
    orgProrationBasis: async () => ({
      basis: fixture.basis ?? 'days',
      error: fixture.basisError ? { message: 'boom' } : null,
    }),
  };
}

function appWith(roles: string[], scope: string[], db: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('roles', roles);
    set('studentScope', scope);
    set('childDb', db);
    set('orgId', 'org-1');
    await next();
  });
  app.route('/', renewalRoute as unknown as Hono);
  return app;
}

const PERIOD = { name: '2027 上學期', start_date: '2027-02-01', end_date: '2027-07-31' };

const enrollment = (id: string, classId: string, over: Row = {}) => ({
  id,
  student_id: CHILD,
  status: 'active',
  billing_mode: 'period',
  class_id: classId,
  billable_from: '2026-09-01',
  effective_to: null,
  agreed_amount: null,
  fee_templates: { amount: 18100 },
  ...over,
});

const slot = (
  weekday: number,
  effectiveTo: string | null = null,
  effectiveFrom = '2026-09-01',
) => ({
  weekday,
  start_time: '19:00:00',
  end_time: '21:00:00',
  effective_from: effectiveFrom,
  effective_to: effectiveTo,
});

const CLASSES = [
  {
    id: 'stay',
    name: '國二數學 A',
    end_date: null,
    courses: { name: '國二數學' },
    schedules: [slot(3), slot(1, '2026-12-31')],
    next_class: null,
  },
  {
    id: 'up',
    name: '國二英文',
    end_date: '2027-01-20',
    courses: { name: '英文' },
    schedules: [slot(2)],
    next_class: {
      id: 'up-next',
      org_id: 'org-1',
      name: '國三英文',
      schedules: [slot(5)],
      fee_template: { amount: 24000, is_active: true },
    },
  },
  {
    id: 'up-no-fee',
    name: '國二理化',
    end_date: '2027-01-20',
    courses: { name: '理化' },
    schedules: [],
    next_class: { id: 'n2', org_id: 'org-1', name: '國三理化', schedules: [], fee_template: null },
  },
];

const request = (db: unknown, childId = CHILD, roles = ['parent'], scope = [CHILD, SIBLING]) =>
  appWith(roles, scope, db).request(`/?childId=${childId}`);

describe('GET /api/me/renewal-preview（#1121）', () => {
  it('不是家長 → 403 NOT_PARENT；別人的孩子 → 403 CHILD_OUT_OF_SCOPE', async () => {
    const db = fakeChildDb({ periods: [], enrollments: [], classes: [] });
    const notParent = await request(db, CHILD, ['admin']);
    expect(notParent.status).toBe(403);
    expect(((await notParent.json()) as { code: string }).code).toBe('NOT_PARENT');
    const stranger = await request(db, STRANGER);
    expect(stranger.status).toBe(403);
    expect(((await stranger.json()) as { code: string }).code).toBe('CHILD_OUT_OF_SCOPE');
  });

  it('沒有下一期 → nextPeriod null、items 空', async () => {
    const res = await request(fakeChildDb({ periods: [], enrollments: [], classes: [] }));
    expect(await res.json()).toEqual({
      data: { nextPeriod: null, items: [], hasMonthlyEnrollments: false, pendingRequest: null },
    });
  });

  it('沿用原班：跟期 run 同一條 —— 議定價優先、整期在讀就是全額；只列下期仍在讀的', async () => {
    const res = await request(
      fakeChildDb({
        periods: [PERIOD],
        enrollments: [
          enrollment('e-agreed', 'stay', { agreed_amount: 15000 }),
          // 下期開始前就結束的報名不列
          enrollment('e-ended', 'stay', { effective_to: '2027-01-31' }),
        ],
        classes: CLASSES,
      }),
    );
    const body = (await res.json()) as { data: { nextPeriod: unknown; items: Row[] } };
    expect(body.data.nextPeriod).toEqual({
      name: '2027 上學期',
      startDate: '2027-02-01',
      endDate: '2027-07-31',
    });
    expect(body.data.items).toEqual([
      {
        enrollmentId: 'e-agreed',
        courseName: '國二數學',
        currentClassName: '國二數學 A',
        nextClassName: '國二數學 A',
        upgraded: false,
        // 12/31 就失效的時段不列
        schedules: [{ weekday: 3, startTime: '19:00', endTime: '21:00' }],
        teacherNames: [],
        estimatedAmount: 15000,
        estimateSource: 'enrollment',
      },
    ]);
  });

  it('時段要跟下期有交集（#1100 #22）：下期中途才生效的新段要列、下期結束後才生效的不列', async () => {
    const res = await request(
      fakeChildDb({
        periods: [PERIOD],
        enrollments: [enrollment('e-agreed', 'stay', { agreed_amount: 15000 })],
        classes: [
          {
            ...CLASSES[0],
            // 週二 3/1 起（下期中）、週四 8/1 起（下期 7/31 結束後）
            schedules: [slot(2, null, '2027-03-01'), slot(4, null, '2027-08-01')],
          },
        ],
      }),
    );
    const body = (await res.json()) as { data: { items: Row[] } };
    expect(body.data.items[0]['schedules']).toEqual([
      { weekday: 2, startTime: '19:00', endTime: '21:00' },
    ]);
  });

  it('期中才結束的報名照天數比例（同 prorateByDays）', async () => {
    const res = await request(
      fakeChildDb({
        periods: [PERIOD],
        enrollments: [enrollment('e-half', 'stay', { effective_to: '2027-04-30' })],
        classes: CLASSES,
      }),
    );
    const item = ((await res.json()) as { data: { items: Row[] } }).data.items[0];
    expect(item['estimateSource']).toBe('enrollment');
    expect(item['estimatedAmount']).toBeGreaterThan(0);
    expect(item['estimatedAmount']).toBeLessThan(18100);
  });

  // #2961：機構按堂折算時，預估跟期 run 同一套（下期 10 堂、4/30 前上 4 堂）
  it('按堂折算：期中才結束 → 停課留在分母 18,100 × 4 ÷ 11；下期還沒排課 → 退回按天', async () => {
    const dates = [
      '02-04',
      '02-18',
      '03-04',
      '04-15',
      '05-06',
      '05-20',
      '06-03',
      '06-17',
      '07-01',
      '07-15',
    ];
    const half = [enrollment('e-half', 'stay', { effective_to: '2027-04-30' })];
    const amountOf = async (sessions: Row[]) => {
      const res = await request(
        fakeChildDb({
          periods: [PERIOD],
          enrollments: half,
          classes: CLASSES,
          basis: 'sessions',
          sessions,
        }),
      );
      return ((await res.json()) as { data: { items: Row[] } }).data.items[0]?.['estimatedAmount'];
    };
    // 3/11 停課留在分母（#3480）：11 堂；讀到 4/30 是期中走，停課預設不收（定案⑩）→ 付 4 堂
    // 18,100 × 4 ÷ 11 ＝ 6,582（以前停課不進分母＝10 堂中 4 堂＝7,240）
    const sessions = [
      ...dates.map((d) => ({ class_id: 'stay', session_date: `2027-${d}`, status: 'scheduled' })),
      { class_id: 'stay', session_date: '2027-03-11', status: 'cancelled' },
    ];
    expect(await amountOf(sessions)).toBe(6582);
    // 2/1–4/30 共 89 天，整期 181 天：18,100 × 89 ÷ 181 ＝ 8,900
    expect(await amountOf([])).toBe(8900);
  });

  // #3501：按天的頭尾看班的起訖日
  it('按天：班的起訖日帶進折算；讀不到 → 500，不出預估', async () => {
    const fixture = {
      periods: [PERIOD],
      enrollments: [enrollment('e-half', 'stay', { effective_to: '2027-04-30' })],
      classes: CLASSES,
      classDays: {
        stay: {
          start: null,
          end: '2027-04-30',
          originalEnd: '2027-04-30',
          closed: [],
          opensOn: null,
        },
      },
    };
    const ok = await request(fakeChildDb(fixture));
    // 班本來就只到 4/30，讀到那天就是全額（不看班＝8,900）
    expect(((await ok.json()) as { data: { items: Row[] } }).data.items[0]['estimatedAmount']).toBe(
      18100,
    );
    const bad = await request(fakeChildDb({ ...fixture, classDaysError: true }));
    expect(bad.status).toBe(500);
  });

  // 讀不到折算依據不能照按天（或按堂）硬算一個數字給家長
  it('讀折算依據失敗 → 500 FETCH_RENEWAL_FAILED，不出預估', async () => {
    const res = await request(
      fakeChildDb({
        periods: [PERIOD],
        enrollments: [enrollment('e-half', 'stay', { effective_to: '2027-04-30' })],
        classes: CLASSES,
        basisError: true,
      }),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: 'FETCH_RENEWAL_FAILED' });
  });

  // 報名那一刻用報名建立的時間、班結束日用班上的（#3500 二讀補測）
  it('按堂：先報名、開始上之前才停的那堂照收；讀到班結束、最後一堂調到結束後照收', async () => {
    const estimate = async (enrollments: Row[], classes: Row[], sessions: Row[]) => {
      const res = await request(
        fakeChildDb({ periods: [PERIOD], enrollments, classes, basis: 'sessions', sessions }),
      );
      return ((await res.json()) as { data: { items: Row[] } }).data.items[0]?.['estimatedAmount'];
    };
    // 1/15 起上、10/1 就報名；3/4 那堂 11/1 停（報名之後）→ 整期都在，照收全額
    const early = [
      enrollment('e-pre', 'stay', {
        billable_from: '2027-01-15',
        created_at: '2026-10-01T00:00:00Z',
      }),
    ];
    const stopped = [
      { class_id: 'stay', session_date: '2027-02-04', status: 'scheduled' },
      {
        class_id: 'stay',
        session_date: '2027-03-04',
        status: 'cancelled',
        cancelled_at: '2026-11-01T00:00:00Z',
      },
    ];
    expect(await estimate(early, CLASSES, stopped)).toBe(18100);
    // 改過計費方式、新方式 3/1 才起算（#3373）→ 2/4 那堂不收，2 堂中 1 堂
    const switched = [
      enrollment('e-switch', 'stay', {
        effective_from: '2026-09-01',
        billable_from: '2027-03-01',
        created_at: '2026-08-01T00:00:00Z',
      }),
    ];
    expect(await estimate(switched, CLASSES, stopped)).toBe(9050);
    // 班 5/20 結束、報名也到 5/20；5/13 那堂調到 5/27 → 讀到班結束的照原本那天收，全額
    const ending = CLASSES.map((c) => (c.id === 'stay' ? { ...c, end_date: '2027-05-20' } : c));
    const toEnd = [
      enrollment('e-end', 'stay', {
        effective_to: '2027-05-20',
        created_at: '2026-08-01T00:00:00Z',
      }),
    ];
    const moved = [
      { class_id: 'stay', session_date: '2027-05-06', status: 'scheduled' },
      {
        class_id: 'stay',
        session_date: '2027-05-27',
        original_date: '2027-05-13',
        status: 'scheduled',
      },
    ];
    expect(await estimate(toEnd, ending, moved)).toBe(18100);
  });

  it('按堂時讀這期的堂失敗 → 500，不出預估（不退回按天）', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await request(
      fakeChildDb({
        periods: [PERIOD],
        enrollments: [enrollment('e-half', 'stay', { effective_to: '2027-04-30' })],
        classes: CLASSES,
        basis: 'sessions',
        sessionsError: true,
      }),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: 'FETCH_RENEWAL_FAILED' });
  });

  it('有設下一班、但原班下期還在上 → 不升班，照原班與這筆報名的價格', async () => {
    const res = await request(
      fakeChildDb({
        periods: [PERIOD],
        enrollments: [enrollment('e-cont', 'continuing')],
        classes: [
          {
            id: 'continuing',
            name: '國二國文',
            end_date: '2027-12-31',
            courses: { name: '國文' },
            schedules: [slot(4)],
            next_class: {
              id: 'x',
              org_id: 'org-1',
              name: '國三國文',
              schedules: [],
              fee_template: { amount: 30000, is_active: true },
            },
          },
        ],
      }),
    );
    const item = ((await res.json()) as { data: { items: Row[] } }).data.items[0];
    expect(item).toMatchObject({
      nextClassName: '國二國文',
      upgraded: false,
      estimatedAmount: 18100,
      estimateSource: 'enrollment',
    });
  });

  it('原班在下期前結束、有下一班 → 升班，用新班的預設參考價；新班沒設參考價 → null', async () => {
    const res = await request(
      fakeChildDb({
        periods: [PERIOD],
        enrollments: [enrollment('e-up', 'up'), enrollment('e-nofee', 'up-no-fee')],
        classes: CLASSES,
      }),
    );
    const items = ((await res.json()) as { data: { items: Row[] } }).data.items;
    expect(items[0]).toMatchObject({
      nextClassName: '國三英文',
      upgraded: true,
      schedules: [{ weekday: 5, startTime: '19:00', endTime: '21:00' }],
      estimatedAmount: 24000,
      estimateSource: 'next_class_default',
    });
    expect(items[1]).toMatchObject({
      nextClassName: '國三理化',
      upgraded: true,
      estimatedAmount: null,
      estimateSource: null,
    });
  });

  it('下一班是別的機構的班 → 當作沒有下一班（不把別機構的班名、時段、參考價給家長）', async () => {
    const res = await request(
      fakeChildDb({
        periods: [PERIOD],
        enrollments: [enrollment('e-x', 'cross')],
        classes: [
          {
            id: 'cross',
            name: '國二數學 B',
            end_date: '2027-01-20',
            courses: { name: '數學' },
            schedules: [slot(3)],
            next_class: {
              id: 'other-org-class',
              org_id: 'org-2',
              name: '別家的國三數學',
              schedules: [slot(6)],
              fee_template: { amount: 99999, is_active: true },
            },
          },
        ],
      }),
    );
    const item = ((await res.json()) as { data: { items: Row[] } }).data.items[0];
    expect(item).toMatchObject({ nextClassName: '國二數學 B', upgraded: false });
    expect(JSON.stringify(item)).not.toContain('別家');
  });

  it('只列這個孩子、在讀、期繳的報名（兄弟姊妹、月繳、已結束的報名都不出現）', async () => {
    const res = await request(
      fakeChildDb({
        periods: [PERIOD],
        enrollments: [
          enrollment('mine', 'stay'),
          enrollment('sibling', 'stay', { student_id: SIBLING }),
          enrollment('monthly', 'stay', { billing_mode: 'monthly' }),
          enrollment('withdrawn', 'stay', { status: 'withdrawn' }),
        ],
        classes: CLASSES,
      }),
    );
    const items = ((await res.json()) as { data: { items: Row[] } }).data.items;
    expect(items.map((i) => i['enrollmentId'])).toEqual(['mine']);
    // allowlist：沒有議定價、範本、備註這些內部欄位
    expect(Object.keys(items[0]).sort()).toEqual([
      'courseName',
      'currentClassName',
      'enrollmentId',
      'estimateSource',
      'estimatedAmount',
      'nextClassName',
      'schedules',
      'teacherNames',
      'upgraded',
    ]);
  });

  // ── 計畫席 10-22：家長端續課頁要的兩欄 ─────────────────────────────────────
  const teacher = (name: string, orgId = 'org-1') => ({ display_name: name, org_id: orgId });

  // 替身不解析 select 字串：拿掉老師嵌入替身照樣回 fixture 的 teacher，要直接攔字串（第二審核席 #1838）
  it('select 在本班與下一班的時段都嵌了老師（display_name、org_id）', () => {
    const embed = /schedules\([^)]*teacher:staff!teacher_id\(display_name, org_id\)\)/g;
    expect(CLASS_SELECT.match(embed)).toHaveLength(2);
    const next = CLASS_SELECT.slice(CLASS_SELECT.indexOf('next_class:'));
    expect(next).toMatch(embed);
  });

  it('teacherNames：下期仍有效時段的老師，去重；別機構的 staff、已失效時段的老師不回', async () => {
    const res = await request(
      fakeChildDb({
        periods: [PERIOD],
        enrollments: [enrollment('e1', 't')],
        classes: [
          {
            id: 't',
            name: '國二數學 A',
            end_date: null,
            courses: { name: '數學' },
            schedules: [
              { ...slot(1), teacher: teacher('游佩珊') },
              { ...slot(3), teacher: [teacher('游佩珊')] },
              { ...slot(4), teacher: teacher('別家老師', 'org-2') },
              { ...slot(5, '2026-12-31'), teacher: teacher('已離開的老師') },
              { ...slot(6), teacher: null },
            ],
            next_class: null,
          },
        ],
      }),
    );
    const item = ((await res.json()) as { data: { items: Row[] } }).data.items[0]!;
    expect(item['teacherNames']).toEqual(['游佩珊']);
    expect(JSON.stringify(item)).not.toContain('org-');
  });

  it('teacherNames：升班時是新班的老師', async () => {
    const res = await request(
      fakeChildDb({
        periods: [PERIOD],
        enrollments: [enrollment('e-up', 'up2')],
        classes: [
          {
            id: 'up2',
            name: '國二英文',
            end_date: '2027-01-20',
            courses: { name: '英文' },
            schedules: [{ ...slot(2), teacher: teacher('舊班老師') }],
            next_class: {
              id: 'n',
              org_id: 'org-1',
              name: '國三英文',
              schedules: [{ ...slot(5), teacher: teacher('江承睿') }],
              fee_template: null,
            },
          },
        ],
      }),
    );
    const item = ((await res.json()) as { data: { items: Row[] } }).data.items[0]!;
    expect(item['teacherNames']).toEqual(['江承睿']);
  });

  it('hasMonthlyEnrollments：這個孩子有在讀的月繳才 true（兄弟姊妹、已退的不算）；沒有下一期也回', async () => {
    const run = async (enrollments: Row[], periods: Row[] = [PERIOD]) =>
      (
        (await (await request(fakeChildDb({ periods, enrollments, classes: CLASSES }))).json()) as {
          data: { hasMonthlyEnrollments: boolean };
        }
      ).data.hasMonthlyEnrollments;

    expect(await run([enrollment('m', 'stay', { billing_mode: 'monthly' })])).toBe(true);
    expect(await run([enrollment('m', 'stay', { billing_mode: 'monthly' })], [])).toBe(true);
    expect(
      await run([enrollment('m', 'stay', { billing_mode: 'monthly', student_id: SIBLING })]),
    ).toBe(false);
    expect(
      await run([enrollment('m', 'stay', { billing_mode: 'monthly', status: 'withdrawn' })]),
    ).toBe(false);
    expect(await run([enrollment('p', 'stay')])).toBe(false);
  });

  it('月繳那支讀失敗 → 500（不當成沒有月繳）', async () => {
    const db = fakeChildDb({ periods: [PERIOD], enrollments: [], classes: CLASSES });
    const from = db.from;
    db.from = (table: string) => ({
      select: (cols?: string) =>
        cols === 'id'
          ? {
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    limit: () => Promise.resolve({ data: null, error: { message: 'x' } }),
                  }),
                }),
              }),
            }
          : from(table).select(),
    });
    const res = await request(db);
    expect(res.status).toBe(500);
  });

  it('#1122：這個孩子有處理中的續課異動 → pendingRequest；撤回的、兄弟姊妹的不算', async () => {
    const req = (student_id: string, status: string) => ({
      id: `r-${student_id}-${status}`,
      student_id,
      status,
      enrollment_id: 'e1',
      kind: 'stop',
      detail: '下期不續',
      note: null,
      created_at: '2026-11-13T02:00:00Z',
    });
    const res = await request(
      fakeChildDb({
        periods: [],
        enrollments: [],
        classes: [],
        requests: [req(CHILD, 'withdrawn'), req(SIBLING, 'pending'), req(CHILD, 'pending')],
      }),
    );
    const body = (await res.json()) as { data: { pendingRequest: unknown } };
    expect(body.data.pendingRequest).toEqual({
      id: `r-${CHILD}-pending`,
      enrollmentId: 'e1',
      kind: 'stop',
      detail: '下期不續',
      note: null,
      status: 'pending',
      createdAt: '2026-11-13T02:00:00Z',
    });
  });
});
