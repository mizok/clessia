import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import mealsRoute from './meals';

/**
 * 每份便當記著算哪間分校（#3298）：頂欄選了就是那校；沒選看當天最早那堂課；看不出來要求先選。
 * 一位學生一天一份，別校已經訂了的不能改。
 */
const ORG = '00000000-0000-0000-0000-0000000000aa';
const C1 = '00000000-0000-0000-0000-0000000000c1';
const C2 = '00000000-0000-0000-0000-0000000000c2';
const S = '00000000-0000-0000-0000-000000000001';
const DATE = '2026-09-30';

const enrolled = (
  id: string,
  campus_id: string,
  start_time: string,
  session_date = DATE,
  session_status = 'scheduled',
) => ({
  id,
  org_id: ORG,
  student_id: S,
  status: 'active',
  classes: { campus_id, sessions: [{ session_date, start_time, status: session_status }] },
});
const ordered = (campus_id: string, over: Record<string, unknown> = {}) => ({
  id: 'm1',
  org_id: ORG,
  campus_id,
  student_id: S,
  meal_date: DATE,
  ordered: true,
  chargeable: true,
  unit_price: 80,
  invoice_item_id: null,
  ...over,
});

async function save(p: {
  enrollments?: Array<Record<string, unknown>>;
  meals?: Array<Record<string, unknown>>;
  campusId?: string;
  scope?: string[] | null;
  order?: boolean;
}) {
  const enrollments = p.enrollments ?? [enrolled('e1', C1, '18:00'), enrolled('e2', C2, '14:00')];
  const db = createMultiOrgDb({
    organizations: [{ id: ORG, meal_default_price: 80 }],
    students: [{ id: S, org_id: ORG, name: '甲', enrollments }],
    enrollments,
    meal_records: p.meals ?? [],
    audit_logs: [],
    profiles: [],
  });
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'u1');
    set('campusScope', p.scope ?? null);
    await next();
  });
  app.route('/', mealsRoute as unknown as Hono);
  const res = await app.request('/batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      date: DATE,
      ...(p.campusId ? { campusId: p.campusId } : {}),
      rows: [{ studentId: S, ordered: p.order ?? true, unitPrice: 95 }],
    }),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
    meals: db.rows('meal_records').map((m) => [m['campus_id'], m['unit_price']]),
  };
}

describe('POST /api/meals/batch —— 便當算哪間分校（#3298）', () => {
  it('頂欄選了分校：算那校，不看當天最早的課', async () => {
    expect((await save({ campusId: C1 })).meals).toEqual([[C1, 95]]);
  });

  it('全部分校：算當天最早那堂課的分校；別天的課不算', async () => {
    expect((await save({})).meals).toEqual([[C2, 95]]);
    const otherDay = [enrolled('e1', C1, '18:00'), enrolled('e2', C2, '14:00', '2026-09-29')];
    expect((await save({ enrollments: otherDay })).meals).toEqual([[C1, 95]]);
  });

  it('全部分校、已經訂過：保留原本的分校，不跟著課表跑掉', async () => {
    expect((await save({ meals: [ordered(C1)] })).meals).toEqual([[C1, 95]]);
  });

  it('全部分校、取消過又重訂（#3468）：不沿用取消那份的分校，重新看當天的課', async () => {
    const meals = [ordered(C1, { ordered: false })];
    expect((await save({ meals })).meals).toEqual([[C2, 95]]);
  });

  it('停掉的課不算（#3479）：早的那堂停了，重訂算還有課的那校；全停就用原本的分校', async () => {
    const meals = [ordered(C1, { ordered: false })];
    const off = enrolled('e1', C1, '15:00', DATE, 'cancelled');
    const other = (status: string) => enrolled('e2', C2, '18:00', DATE, status);
    expect((await save({ meals, enrollments: [off, other('scheduled')] })).meals).toEqual([
      [C2, 95],
    ]);
    expect((await save({ meals, enrollments: [off, other('cancelled')] })).meals).toEqual([
      [C1, 95],
    ]);
  });

  it('全部分校、取消過、當天查不到課：重訂或這次也沒訂，都用原本的分校，不擋整批（#3468）', async () => {
    for (const order of [true, false]) {
      const res = await save({
        meals: [ordered(C1, { ordered: false })],
        enrollments: [enrolled('e2', C2, '18:00', '2026-09-29')],
        order,
      });
      expect(res.status).toBe(200);
      expect(res.meals).toEqual([[C1, 95]]);
    }
  });

  it('全部分校、當天沒課：400 請先選分校，沒寫', async () => {
    const res = await save({ enrollments: [enrolled('e1', C1, '18:00', '2026-09-29')] });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'CAMPUS_REQUIRED' });
    expect(res.meals).toEqual([]);
  });

  it('別校已經訂了：不改，列在 otherCampusStudentIds（受限的人與選了分校的人都一樣）', async () => {
    for (const who of [{ campusId: C1 }, { scope: [C1] }]) {
      const res = await save({ meals: [ordered(C2)], ...who });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ updated: 0, otherCampusStudentIds: [S] });
      expect(res.meals).toEqual([[C2, 80]]);
    }
  });

  it('別校記過「不訂」：不擋，改成本校訂', async () => {
    const res = await save({ meals: [ordered(C2, { ordered: false })], campusId: C1 });
    expect(res.body).toMatchObject({ updated: 1, otherCampusStudentIds: [] });
    expect(res.meals).toEqual([[C1, 95]]);
  });

  it('在這校沒有報名：這天在這校有記錄的照樣能改；沒有記錄的 404、沒寫', async () => {
    const elsewhere = [enrolled('e2', C2, '14:00')];
    for (const who of [{ campusId: C1 }, { scope: [C1] }]) {
      const res = await save({ enrollments: elsewhere, meals: [ordered(C1)], ...who });
      expect(res.status).toBe(200);
      expect(res.meals).toEqual([[C1, 95]]);
      const none = await save({ enrollments: elsewhere, ...who });
      expect(none.status).toBe(404);
      expect(none.meals).toEqual([]);
    }
  });
});
