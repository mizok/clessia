import { describe, expect, it } from 'vitest';

import { loadCardDays } from './card-days';

const DAY = '2026-12-02';
const asked = [
  { campusId: 'a', date: DAY },
  { campusId: 'b', date: DAY },
];
const db = (campusId: string | null) => ({
  query: async () => ({ rows: [{ campus_id: campusId, date: DAY }] }),
});

describe('loadCardDays（#3281）', () => {
  it('同一天兩校有課：A 校有卡不代表 B 校有；不限分校的卡兩校都算', async () => {
    const onlyA = await loadCardDays(db('a'), 'org', asked);
    expect([onlyA('a', DAY), onlyA('b', DAY)]).toEqual([true, false]);
    const any = await loadCardDays(db(null), 'org', asked);
    expect([any('a', DAY), any('b', DAY), any('a', '2026-12-03')]).toEqual([true, true, false]);
  });

  it('要問卻沒有連線 → 丟錯，不當成沒有卡', async () => {
    await expect(loadCardDays(undefined, 'org', asked)).rejects.toThrow();
  });
});
