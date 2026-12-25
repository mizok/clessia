import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import invoicesRoute from './invoices';
import reportsRoute from './reports';

/**
 * `GET /api/reports/revenue` 的三條守衛（#522）。
 *
 * **這不是給 reports 補齊測試** —— 它刻意只釘三條，每條都對應一個**已經發生過或
 * 已知會發生**的改動方向：
 *
 * 1. **基準日是台北不是 UTC**（#421 動過這裡；#402 那族的 bug 只在台北凌晨那 8 小時發作）
 * 2. **分校範圍真的把別校的錢擋掉**（#209 接的分校過濾）
 * 3. **到期日當天不算逾期**（#440 抽走逾期判定時發現既有 `revenue-report.spec`
 *    對這個突變是綠的 —— 同一個缺口在這一層補上）
 *
 * 這支路由在此之前**零 spec，而它今天被改過三次**，其中兩次直接決定報表上的數字。
 *
 * ## 為什麼第 2 條斷言的是回應而不是查詢形狀
 *
 * 工單指定「斷言送出去的查詢形狀」，那個做法是為了對付「替身不套 `.in()` 所以
 * 回傳值沒有鑑別力」。**但 `reports.ts` 的分校過濾根本不在查詢裡** ——
 * 它撈完之後用 `matchesFilter()`（reports.ts:96-112）在記憶體篩。
 * 所以這裡回應**本來就有鑑別力**：替身照樣回兩校的資料，被擋掉的那筆不會出現在數字裡。
 * 斷言查詢形狀在這支反而驗不到東西（查詢裡沒有分校條件可看）。
 */

const ORG = '00000000-0000-0000-0000-0000000000aa';
const CAMPUS_MINE = '00000000-0000-0000-0000-0000000000c1';
const CAMPUS_THEIRS = '00000000-0000-0000-0000-0000000000c2';

interface InvoiceFixture {
  id: string;
  issuedAt: string;
  dueDate: string | null;
  amount: number;
  paid: number;
  campusId: string;
  campusName: string;
  /** #2493 R8：只有餐費明細（沒有班）的帳單 */
  mealOnly?: boolean;
}

function invoiceRow(f: InvoiceFixture) {
  return {
    id: f.id,
    issued_at: f.issuedAt,
    due_date: f.dueDate,
    // 帳單的學生報在 campusId 那個分校（#2493 R8：受限者的第二條判準）
    scope_student: { enrollments: [{ classes: { campus_id: f.campusId } }] },
    invoice_items: [
      f.mealOnly
        ? { amount: f.amount, enrollments: null }
        : {
            amount: f.amount,
            enrollments: {
              classes: {
                campus_id: f.campusId,
                course_id: 'course-1',
                campuses: { name: f.campusName },
                courses: { name: '數學' },
              },
            },
          },
    ],
    payment_records: f.paid > 0 ? [{ kind: 'payment', amount: f.paid }] : [],
  };
}

/**
 * 這支 handler 打兩支查詢（`payment_records` 與 `invoices`）。替身照表回資料，**不模擬任何過濾** ——
 * 分校那條是在應用層篩的，替身照實回全部才驗得到它有沒有真的擋掉。
 * 只模擬 `max_rows`：一次最多回 1000 列、`range` 切頁（#3226）；`failFrom` 起的那一頁讀取失敗。
 */
function fakeTable(rows: unknown[], failFrom = Infinity) {
  let from = 0;
  let to = Infinity;
  const builder: Record<string, unknown> = {
    range: (a: number, b: number) => ((from = a), (to = b), builder),
    then: (resolve: (value: unknown) => unknown) =>
      resolve(
        from >= failFrom
          ? { data: null, error: { message: 'boom' } }
          : { data: rows.slice(from, Math.min(to + 1, from + 1000)), error: null },
      ),
  };
  for (const op of ['select', 'eq', 'gte', 'lte', 'order']) builder[op] = () => builder;
  return builder;
}

function fakeSupabase(invoices: ReturnType<typeof invoiceRow>[], payments: unknown[] = []) {
  return {
    from: (table: string) =>
      fakeTable(table === 'invoices' ? invoices : table === 'payment_records' ? payments : []),
  };
}

function appWith(
  invoices: ReturnType<typeof invoiceRow>[],
  campusScope: string[] | null,
  payments: unknown[] = [],
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', fakeSupabase(invoices, payments));
    set('orgId', ORG);
    set('userId', 'user-1');
    set('roles', ['admin']);
    set('campusScope', campusScope);
    await next();
  });
  app.route('/', reportsRoute as unknown as Hono);

  return app;
}

interface Figures {
  received: number;
  refunded: number;
  billed: number;
  outstanding: number;
  overdueOutstanding: number;
  waivedCount: number;
}

async function revenue(
  invoices: ReturnType<typeof invoiceRow>[],
  campusScope: string[] | null = null,
) {
  const res = await appWith(invoices, campusScope).request(
    '/revenue?dateFrom=2026-09-01&dateTo=2026-09-30',
  );
  expect(res.status).toBe(200);

  return (await res.json()) as { summary: Figures; groups: Array<Figures & { key: string }> };
}

describe('GET /api/reports/revenue —— 逾期分類的基準日是台北，不是 UTC', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * 台北 2026-09-06 01:00 = UTC 2026-09-05 17:00 —— #402 出事的那個窗。
   * 到期日 09-05 在**台北的今天（09-06）**看是「已經過了」，在 **UTC 的今天（09-05）**
   * 看是「今天到期、還沒過」。**兩種算法在這裡給出相反的答案**，而報表上的差別是
   * 「這筆錢算不算逾期未收」—— 行政據此決定要不要打電話催繳。
   */
  it('台北凌晨那個窗：昨天到期的帳單算逾期，用 UTC 算會漏掉它', async () => {
    vi.setSystemTime(new Date('2026-09-05T17:00:00Z'));

    const body = await revenue([
      invoiceRow({
        id: 'inv-1',
        issuedAt: '2026-09-01',
        dueDate: '2026-09-05',
        amount: 10000,
        paid: 0,
        campusId: CAMPUS_MINE,
        campusName: '中正分校',
      }),
    ]);

    expect(body.summary.outstanding).toBe(10000);
    expect(body.summary.overdueOutstanding).toBe(10000);

    // 對照：naive 的 UTC 算法在這一刻是 09-05，而 '2026-09-05' < '2026-09-05' 是 false
    // —— 那條路會回 0，也就是這筆錢不會出現在逾期未收裡
    expect(new Date().toISOString().slice(0, 10)).toBe('2026-09-05');
  });
});

describe('GET /api/reports/revenue —— 分校範圍要把別校的錢擋在報表外', () => {
  /**
   * 受限管理員（只管中正分校）的報表**不能包含大安分校的金額**。
   * `matchesFilter` 的範圍判準跟篩選相反：篩選是「沾到就算」，範圍是「沾到就不能看」
   * （reports.ts:105-110）—— 一張帳單只要有任何一筆明細在範圍外就整張看不到，
   * 否則跨校帳單會變成看見別校金額的側管道。
   */
  it('只管中正分校的人看不到大安分校的帳單金額', async () => {
    const body = await revenue(
      [
        invoiceRow({
          id: 'inv-mine',
          issuedAt: '2026-09-01',
          dueDate: '2026-09-30',
          amount: 10000,
          paid: 0,
          campusId: CAMPUS_MINE,
          campusName: '中正分校',
        }),
        invoiceRow({
          id: 'inv-theirs',
          issuedAt: '2026-09-01',
          dueDate: '2026-09-30',
          amount: 77000,
          paid: 0,
          campusId: CAMPUS_THEIRS,
          campusName: '大安分校',
        }),
      ],
      [CAMPUS_MINE],
    );

    // 替身照實回了兩張帳單 —— 被擋掉是應用層的事，所以這個數字有鑑別力
    expect(body.summary.billed).toBe(10000);
    expect(body.groups.map((g) => g.key)).toEqual(['中正分校']);
  });

  // #2493 R8：只有餐費（沒有班）的帳單推不出分校 —— 原本 contexts 為空就直接通過，
  // 別校學生的餐費算進受限者的營收。現在看帳單學生的報名
  it('別校學生只有餐費的帳單，受限者的報表不算進去', async () => {
    const body = await revenue(
      [
        invoiceRow({
          id: 'inv-mine',
          issuedAt: '2026-09-01',
          dueDate: '2026-09-30',
          amount: 10000,
          paid: 0,
          campusId: CAMPUS_MINE,
          campusName: '中正分校',
        }),
        invoiceRow({
          id: 'inv-theirs-meal',
          issuedAt: '2026-09-01',
          dueDate: '2026-09-30',
          amount: 3000,
          paid: 0,
          campusId: CAMPUS_THEIRS,
          campusName: '大安分校',
          mealOnly: true,
        }),
      ],
      [CAMPUS_MINE],
    );

    expect(body.summary.billed).toBe(10000);
  });

  it('不受分校限制的管理員兩校都看得到（確認上一條不是無腦擋）', async () => {
    const body = await revenue(
      [
        invoiceRow({
          id: 'inv-mine',
          issuedAt: '2026-09-01',
          dueDate: '2026-09-30',
          amount: 10000,
          paid: 0,
          campusId: CAMPUS_MINE,
          campusName: '中正分校',
        }),
        invoiceRow({
          id: 'inv-theirs',
          issuedAt: '2026-09-01',
          dueDate: '2026-09-30',
          amount: 77000,
          paid: 0,
          campusId: CAMPUS_THEIRS,
          campusName: '大安分校',
        }),
      ],
      null,
    );

    expect(body.summary.billed).toBe(87000);
  });
});

describe('GET /api/reports/revenue —— 到期日當天還沒逾期', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * `billing-rules.md:63` 的原話是「**過了** `due_date` 未繳清」——當天還沒過。
   *
   * **這條在 #440 補過一次，但補在 `lib/invoice-overdue.ts` 那一層。**
   * 那次的突變驗證順帶發現：既有的 `revenue-report.spec` 對「`<` 改成 `<=`」是**綠的**
   * （它沒有「到期日當天」的案例）。這裡把同一個邊界釘在**路由這一層**，
   * 因為路由決定的是「哪一天當基準日」，而那是另一個可以獨立出錯的決定。
   */
  it('到期日就是今天時，算未收但不算逾期', async () => {
    vi.setSystemTime(new Date('2026-09-05T17:00:00Z')); // 台北 09-06

    const body = await revenue([
      invoiceRow({
        id: 'inv-due-today',
        issuedAt: '2026-09-01',
        dueDate: '2026-09-06',
        amount: 5000,
        paid: 0,
        campusId: CAMPUS_MINE,
        campusName: '中正分校',
      }),
    ]);

    expect(body.summary.outstanding).toBe(5000);
    expect(body.summary.overdueOutstanding).toBe(0);
  });
});

/**
 * #898：作廢單的**應收**不算，**現金**照算。
 *
 * 作廢要求淨額歸零，所以作廢單上的收款與退款是真的發生過的現金流（收了又退），
 * 實收／退款兩欄照列、互相抵銷；但它開出來的那筆應收已經不存在了 ——
 * 算進去的話 billed 虛增、未收與逾期各多出整張。
 */
describe('GET /api/reports/revenue —— 作廢單不算應收（#898）', () => {
  it('作廢單的金額不進 billed / outstanding / overdueOutstanding', async () => {
    const live = invoiceRow({
      id: 'inv-live',
      issuedAt: '2026-09-01',
      dueDate: '2026-09-02',
      amount: 3000,
      paid: 0,
      campusId: CAMPUS_MINE,
      campusName: '中正分校',
    });
    const voided = {
      ...invoiceRow({
        id: 'inv-void',
        issuedAt: '2026-09-01',
        dueDate: '2026-09-02',
        amount: 5000,
        paid: 0,
        campusId: CAMPUS_MINE,
        campusName: '中正分校',
      }),
      voided_at: '2026-09-10T00:00:00Z',
    };

    const body = await revenue([live, voided]);

    expect(body.summary.billed).toBe(3000);
    expect(body.summary.outstanding).toBe(3000);
    expect(body.summary.overdueOutstanding).toBe(3000);
  });
});

// 報名一律開單（12-07）：0 元單（有明細、應繳 0）算「免收」張數、不進營收；沒有明細的空帳單是壞資料，不算免收
describe('GET /api/reports/revenue —— 免收張數只數有明細的 0 元單', () => {
  it('0 元單算 1 張免收；空帳單（沒有明細）不算；都不進 billed', async () => {
    const row = (id: string, amount: number) =>
      invoiceRow({
        id,
        issuedAt: '2026-09-01',
        dueDate: '2026-09-15',
        amount,
        paid: 0,
        campusId: CAMPUS_MINE,
        campusName: '中正分校',
      });
    const empty = { ...row('inv-empty', 0), invoice_items: [] };

    const body = await revenue([row('inv-paying', 3000), row('inv-free', 0), empty]);

    expect(body.summary.waivedCount).toBe(1);
    expect(body.summary.billed).toBe(3000);
  });
});

/**
 * #1100 #40：CSV 公式注入的跳脫在 `lib/csv`，營收明細也走它 —— 收款備註是行政打的字，
 * 開頭是 = 的值 Excel 會當公式執行。這條守「營收 CSV 真的經過那層跳脫」。
 */
describe('GET /api/reports/revenue.csv —— 備註的公式注入被跳脫（#1100 #40）', () => {
  it('備註開頭是 = → 前面補單引號；金額照原樣', async () => {
    const payment = {
      kind: 'payment',
      amount: 1200,
      paid_at: '2026-09-05',
      note: '=HYPERLINK("http://x")',
      invoices: invoiceRow({
        id: 'inv-1',
        issuedAt: '2026-09-01',
        dueDate: '2026-09-30',
        amount: 1200,
        paid: 1200,
        campusId: CAMPUS_MINE,
        campusName: '中正分校',
      }),
    };
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', {
        from: (t: string) => fakeTable(t === 'payment_records' ? [payment] : []),
      });
      set('orgId', ORG);
      set('userId', 'user-1');
      set('roles', ['admin']);
      set('campusScope', null);
      await next();
    });
    app.route('/', reportsRoute as unknown as Hono);

    const res = await app.request('/revenue.csv?dateFrom=2026-09-01&dateTo=2026-09-30');
    expect(res.status).toBe(200);
    const [, row] = (await res.text()).replace(/^﻿/, '').split('\r\n');
    expect(row).toBe(`2026-09-05,中正分校,數學,1200,實收,"'=HYPERLINK(""http://x"")"`);
  });
});

describe('GET /api/reports/revenue —— csvColumns 就是 CSV 的表頭', () => {
  it('前端確認浮層列的欄位跟實際匯出的 CSV 表頭一字不差', async () => {
    const app = appWith([], null);
    const json = (await (
      await app.request('/revenue?dateFrom=2026-09-01&dateTo=2026-09-30')
    ).json()) as { csvColumns: string[] };
    const csv = await (
      await app.request('/revenue.csv?dateFrom=2026-09-01&dateTo=2026-09-30')
    ).text();
    const [header] = csv.replace(/^\uFEFF/, '').split('\r\n');

    expect(json.csvColumns).toContain('備註');
    expect(header).toBe(json.csvColumns.join(','));
  });
});

/**
 * #3218：同一間分校、同一個月，報表的已開帳要等於帳單頁的「開出」。
 * 報表曾經另寫一份分校判準，選了分校就漏掉沒有班的帳單（雜項、餐費）。
 */
describe('GET /api/reports/revenue —— 選分校時跟帳單頁同一個數字（#3218）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-20T04:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  const base = { issuedAt: '2026-09-01', dueDate: '2026-09-30', paid: 0 };
  const mine = { ...base, campusId: CAMPUS_MINE, campusName: '中正分校' };
  const theirs = { ...base, campusId: CAMPUS_THEIRS, campusName: '大安分校' };
  const enrolledAt = (...campuses: [string, string][]) => ({
    enrollments: campuses.map(([campus_id, name]) => ({
      classes: { campus_id, campuses: { name } },
    })),
  });
  const MINE: [string, string] = [CAMPUS_MINE, '中正分校'];
  const THEIRS: [string, string] = [CAMPUS_THEIRS, '大安分校'];
  const rows = [
    invoiceRow({ ...mine, id: 'tuition', amount: 3000 }),
    {
      ...invoiceRow({ ...mine, id: 'misc', amount: 500, mealOnly: true }),
      scope_student: enrolledAt(MINE),
    },
    {
      ...invoiceRow({ ...theirs, id: 'misc-theirs', amount: 70, mealOnly: true }),
      scope_student: enrolledAt(THEIRS),
    },
    {
      ...invoiceRow({ ...mine, id: 'misc-both', amount: 11, mealOnly: true }),
      scope_student: enrolledAt(MINE, THEIRS),
    },
    {
      ...invoiceRow({ ...mine, id: 'misc-none', amount: 2, mealOnly: true }),
      scope_student: enrolledAt(),
    },
  ];

  async function report(query: string) {
    const res = await appWith(rows, null).request(
      `/revenue?dateFrom=2026-09-01&dateTo=2026-09-30${query}`,
    );
    return (await res.json()) as { summary: Figures; groups: Array<Figures & { key: string }> };
  }

  /** 帳單頁色面「9 月開出」：同一批列餵給 /api/invoices/summary（別名欄位照它的 select 補上） */
  async function paymentsPageBilled(campusId: string) {
    const invoices = rows.map((r) => ({ ...r, scope_items: r.invoice_items }));
    const page: Record<string, unknown> = {
      then: (resolve: (v: unknown) => unknown) => resolve({ data: invoices, error: null }),
    };
    for (const op of ['select', 'eq', 'order', 'range']) page[op] = () => page;
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', { from: () => page });
      set('orgId', ORG);
      set('campusScope', null);
      await next();
    });
    app.route('/', invoicesRoute as unknown as Hono);
    const res = await app.request(`/summary?campusId=${campusId}`);
    return ((await res.json()) as { month: { billed: number } }).month.billed;
  }

  it('雜項帳單算進學生報名的分校；兩頁同一個數字', async () => {
    expect((await report(`&campusId=${CAMPUS_MINE}`)).summary.billed).toBe(3511);
    expect(await paymentsPageBilled(CAMPUS_MINE)).toBe(3511);
    expect((await report(`&campusId=${CAMPUS_THEIRS}`)).summary.billed).toBe(81);
    expect(await paymentsPageBilled(CAMPUS_THEIRS)).toBe(81);
  });

  it('依分校分組：雜項進學生的分校、兩校都報名進（跨分校）、沒報名進（未分類）；小計加得回總計', async () => {
    const { summary, groups } = await report('&groupBy=campus');
    expect(Object.fromEntries(groups.map((g) => [g.key, g.billed]))).toEqual({
      中正分校: 3500,
      大安分校: 70,
      '（跨分校）': 11,
      '（未分類）': 2,
    });
    expect(summary.billed).toBe(3583);
  });

  it('依課程分組與篩課程：雜項推不出課程，進（未分類）、不算進任何課程', async () => {
    const { groups } = await report('&groupBy=course');
    expect(Object.fromEntries(groups.map((g) => [g.key, g.billed]))).toEqual({
      數學: 3000,
      '（未分類）': 583,
    });
  });

  // 學生報在 A 校、明細是 B 校的班：判準要看明細的班，只看學生的報名會放行別校的金額
  describe('學生在本校有報名、明細是別校的班', () => {
    const crossed = {
      ...invoiceRow({ ...theirs, id: 'crossed', amount: 77000, paid: 40000 }),
      scope_student: enrolledAt(MINE),
    };
    const own = invoiceRow({ ...mine, id: 'own', amount: 3000, paid: 1000 });
    const paid = [
      { kind: 'payment', amount: 40000, paid_at: '2026-09-05', note: null, invoices: crossed },
      { kind: 'payment', amount: 1000, paid_at: '2026-09-05', note: null, invoices: own },
    ];
    const summaryOf = async (scope: string[] | null, query = '') => {
      const res = await appWith([crossed, own], scope, paid).request(
        `/revenue?dateFrom=2026-09-01&dateTo=2026-09-30${query}`,
      );
      return ((await res.json()) as { summary: Figures }).summary;
    };

    it('只管本校的人：開帳、收款、未收都不算這張；CSV 也沒有它的收款', async () => {
      expect(await summaryOf([CAMPUS_MINE])).toMatchObject({
        billed: 3000,
        received: 1000,
        outstanding: 2000,
      });
      const csv = await (
        await appWith([], [CAMPUS_MINE], paid).request(
          '/revenue.csv?dateFrom=2026-09-01&dateTo=2026-09-30',
        )
      ).text();
      expect(csv).toContain('1000');
      expect(csv).not.toContain('40000');
      // 對照：不受限的人兩張都算，上面不是無腦擋
      expect(await summaryOf(null)).toMatchObject({ billed: 80000, received: 41000 });
    });

    it('選本校：只在別校有明細的帳單不列；選別校才列', async () => {
      expect(await summaryOf(null, `&campusId=${CAMPUS_MINE}`)).toMatchObject({
        billed: 3000,
        received: 1000,
      });
      expect(await summaryOf(null, `&campusId=${CAMPUS_THEIRS}`)).toMatchObject({
        billed: 77000,
        received: 40000,
      });
    });
  });

  it('CSV：雜項帳單的分校寫學生報名的分校，課程是（未分類），跟畫面的分組一致', async () => {
    const misc = rows.find((r) => r.id === 'misc');
    const csv = await (
      await appWith([], null, [
        { kind: 'payment', amount: 500, paid_at: '2026-09-05', note: null, invoices: misc },
      ]).request('/revenue.csv?dateFrom=2026-09-01&dateTo=2026-09-30')
    ).text();
    const [, line] = csv.replace(/^\uFEFF/, '').split('\r\n');
    expect(line).toBe('2026-09-05,中正分校,（未分類）,500,實收,');
  });

  it('選課程：只列沾到該課程的帳單，別的課程與雜項不列', async () => {
    const MATH = '00000000-0000-0000-0000-0000000000d1';
    const tuitionOf = (id: string, amount: number, courseId: string) => {
      const row = invoiceRow({ ...mine, id, amount });
      row.invoice_items[0]!.enrollments!.classes.course_id = courseId;
      return row;
    };
    const list = [
      tuitionOf('math', 3000, MATH),
      tuitionOf('english', 700, '00000000-0000-0000-0000-0000000000d2'),
      invoiceRow({ ...mine, id: 'misc', amount: 50, mealOnly: true }),
    ];
    const res = await appWith(list, null).request(
      `/revenue?dateFrom=2026-09-01&dateTo=2026-09-30&courseId=${MATH}`,
    );
    expect(((await res.json()) as { summary: Figures }).summary.billed).toBe(3000);
  });
});

/** #3226：區間內超過 1000 筆不能靜默少算；讀到一半失敗不能回半套數字 */
describe('GET /api/reports —— 超過 1000 筆與讀取失敗（#3226）', () => {
  const N = 2300;
  const one = invoiceRow({
    id: 'inv',
    issuedAt: '2026-09-01',
    dueDate: null,
    amount: 10,
    paid: 0,
    campusId: CAMPUS_MINE,
    campusName: '中正分校',
  });
  const payment = { kind: 'payment', amount: 7, paid_at: '2026-09-05', note: null, invoices: one };

  const get = (path: string, fail: { invoices?: number; payment_records?: number } = {}) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', {
        from: (t: 'invoices' | 'payment_records') =>
          fakeTable(Array(N).fill(t === 'invoices' ? one : payment), fail[t]),
      });
      set('orgId', ORG);
      set('campusScope', null);
      await next();
    });
    app.route('/', reportsRoute as unknown as Hono);
    return app.request(`${path}?dateFrom=2026-09-01&dateTo=2026-09-30`);
  };

  it('2300 張帳單、2300 筆收款：彙總與 CSV 一筆不漏', async () => {
    const { summary } = (await (await get('/revenue')).json()) as { summary: Figures };
    expect(summary).toMatchObject({ billed: 23000, received: 16100 });
    const lines = (await (await get('/revenue.csv')).text()).trim().split('\r\n');
    // 標題＋N 筆＋最後一列註明（R34，#3371）
    expect(lines).toHaveLength(N + 2);
    expect(lines.at(-1)).toBe('時間為台灣時間');
  });

  it.each([
    ['帳單第 3 頁', '/revenue', { invoices: 2000 }],
    ['收款第 1 頁', '/revenue', { payment_records: 0 }],
    ['CSV 收款第 2 頁', '/revenue.csv', { payment_records: 1000 }],
  ])('%s 讀取失敗 → 500，不回數字', async (_label, path, fail) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await get(path, fail);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: '讀取營收資料失敗，請稍後再試',
      code: 'DB_ERROR',
    });
    vi.restoreAllMocks();
  });
});
