import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

// 假時鐘離真實日期遠：「改回真實今天」的突變才會紅
vi.mock('../lib/taipei-date', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/taipei-date')>()),
  getCurrentTaipeiDateString: () => '2027-03-15',
}));

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import invoicesRoute from './invoices';

/**
 * 選分校是顯示篩選、不是授權（#2691）：跨校帳單在它沾到的每一校都列、總額各算一次；
 * 授權仍是「受限者整張都不沾別校才給」。列表與彙總走同一個判準，兩支都驗。
 *
 * `multi-org-db` 不解析 select，帳單列直接帶 `INVOICE_SCOPE_EMBED` 的 alias 欄位。
 */

const ORG = '00000000-0000-0000-0000-00000000000a';
const OTHER_ORG = '00000000-0000-0000-0000-00000000000b';
const CA = '00000000-0000-0000-0000-0000000000ca';
const CB = '00000000-0000-0000-0000-0000000000cb';
const CC = '00000000-0000-0000-0000-0000000000cc';
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

const YESTERDAY = '2027-03-14';

const campusOfClass = (campus: string | null) =>
  campus ? { classes: { campus_id: campus } } : null;

/** 學生在 A、B、C 三校都有報名；明細只給班的分校（null＝餐費） */
function invoice(
  n: number,
  itemCampuses: Array<string | null>,
  over: Record<string, unknown> = {},
) {
  return {
    id: id(n),
    org_id: ORG,
    student_id: id(100),
    issued_at: '2027-03-01',
    due_date: YESTERDAY,
    voided_at: null,
    invoice_items: itemCampuses.map(() => ({ amount: '1000' })),
    payment_records: [] as Array<{ kind: string; amount: string }>,
    scope_student: { enrollments: [CA, CB, CC].map(campusOfClass) },
    scope_items: itemCampuses.map((campus) => ({ enrollments: campusOfClass(campus) })),
    ...over,
  };
}

async function call(
  path: 'list' | 'summary',
  invoices: Array<Record<string, unknown>>,
  opts: { scope?: string[] | null; campusId?: string } = {},
) {
  const db = createMultiOrgDb({ invoices });
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'admin-a');
    set('roles', ['admin']);
    set('permissions', ['*']);
    set('campusScope', opts.scope ?? null);
    await next();
  });
  app.route('/', invoicesRoute as unknown as Hono);
  const q = opts.campusId ? `campusId=${opts.campusId}` : '';
  const res = await app.request(path === 'list' ? `/?${q}` : `/summary?${q}`);
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, any>;
}

/** 列表回來的帳單 id 編號（n） */
async function listed(invoices: Array<Record<string, unknown>>, opts = {}) {
  const body = await call('list', invoices, opts);
  return (body['data'] as Array<{ id: string }>).map((i) => Number(i.id.slice(-12))).sort();
}
const overdueCount = async (invoices: Array<Record<string, unknown>>, opts = {}) =>
  ((await call('summary', invoices, opts))['overdue'] as { count: number }).count;

describe('選分校＝顯示篩選（#2691）', () => {
  const cross = invoice(1, [CA, CB]);

  it('A＋B 跨校逾期單：選 A、選 B 都列；選 C（沒沾到）不列', async () => {
    expect(await listed([cross], { campusId: CA })).toEqual([1]);
    expect(await listed([cross], { campusId: CB })).toEqual([1]);
    expect(await listed([cross], { campusId: CC })).toEqual([]);
    expect(await overdueCount([cross], { campusId: CA })).toBe(1);
    expect(await overdueCount([cross], { campusId: CB })).toBe(1);
    expect(await overdueCount([cross], { campusId: CC })).toBe(0);
  });

  it('各校加總可以大於全部：跨校單在兩校各算一次，不選校只算一次', async () => {
    const a = invoice(2, [CA]);
    expect(await overdueCount([cross, a], { campusId: CA })).toBe(2);
    expect(await overdueCount([cross, a], { campusId: CB })).toBe(1);
    expect(await overdueCount([cross, a])).toBe(2);
  });

  it('單校單只在自己那一校列', async () => {
    const onlyA = invoice(3, [CA]);
    expect(await listed([onlyA], { campusId: CA })).toEqual([3]);
    expect(await listed([onlyA], { campusId: CB })).toEqual([]);
  });

  it('純餐費單（沒有班的明細）：學生有報名的每一校都列', async () => {
    const meal = invoice(4, [null]);
    expect(await listed([meal], { campusId: CA })).toEqual([4]);
    expect(await listed([meal], { campusId: CC })).toEqual([4]);
    const noEnroll = invoice(5, [null], { scope_student: { enrollments: [campusOfClass(CA)] } });
    expect(await listed([noEnroll], { campusId: CB })).toEqual([]);
  });

  it('跨校單＋餐費明細：仍依有班的明細判', async () => {
    expect(await listed([invoice(6, [CA, CB, null])], { campusId: CC })).toEqual([]);
    expect(await listed([invoice(6, [CA, CB, null])], { campusId: CA })).toEqual([6]);
  });

  it('別 org 的單不進', async () => {
    expect(await listed([invoice(7, [CA, CB], { org_id: OTHER_ORG })], { campusId: CA })).toEqual(
      [],
    );
  });

  it('彙總沒有 crossCampusOverdue 了', async () => {
    expect(await call('summary', [cross], { campusId: CA })).not.toHaveProperty(
      'crossCampusOverdue',
    );
  });
});

describe('受限者防線：授權判準不因選校放寬（#2691）', () => {
  const cross = invoice(1, [CA, CB]);

  it('受限 [A] 看 A＋B 跨校單：不給（選 A、不選都一樣），列表與彙總都沒有', async () => {
    expect(await listed([cross], { scope: [CA], campusId: CA })).toEqual([]);
    expect(await listed([cross], { scope: [CA] })).toEqual([]);
    expect(await overdueCount([cross], { scope: [CA], campusId: CA })).toBe(0);
  });

  it('受限 [A,B] 選 A：給（整張都在他的範圍內）', async () => {
    expect(await listed([cross], { scope: [CA, CB], campusId: CA })).toEqual([1]);
    expect(await overdueCount([cross], { scope: [CA, CB], campusId: CA })).toBe(1);
  });

  it('不受限選 A、選 B：兩邊都給', async () => {
    expect(await listed([cross], { scope: null, campusId: CA })).toEqual([1]);
    expect(await listed([cross], { scope: null, campusId: CB })).toEqual([1]);
  });

  it('純餐費單：受限者所選那一校有報名才給', async () => {
    const meal = invoice(4, [null]);
    expect(await listed([meal], { scope: [CA], campusId: CA })).toEqual([4]);
    const noA = invoice(5, [null], { scope_student: { enrollments: [campusOfClass(CB)] } });
    expect(await listed([noA], { scope: [CA] })).toEqual([]);
  });
});

describe('跨校帳單的 campusCount（#2735 D12）', () => {
  const countOf = async (inv: Record<string, unknown>, campusId?: string) =>
    ((await call('list', [inv], { campusId }))['data'] as Array<{ campusCount: number | null }>)[0]
      ?.campusCount;

  it('帶分校：明細有班的校數（去重、餐費不算）；兩校以上＝跨校', async () => {
    expect(await countOf(invoice(1, [CA, CB]), CA)).toBe(2);
    expect(await countOf(invoice(1, [CA, CB]), CB)).toBe(2);
    expect(await countOf(invoice(2, [CA, CA]), CA)).toBe(1);
    expect(await countOf(invoice(3, [CA, CB, null]), CA)).toBe(2);
    expect(await countOf(invoice(4, [null]), CA)).toBe(0);
  });

  it('不帶分校（沒撈明細的分校）：null，不是 0', async () => {
    expect(await countOf(invoice(1, [CA, CB]))).toBeNull();
  });
});
