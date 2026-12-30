import { describe, expect, it, vi } from 'vitest';
import { cardPeriodsOf } from '../test-utils/card-periods';

import {
  attendanceModes,
  loadAttendanceModes,
  parseCardPeriods,
  resolveScopeMode,
} from './attendance-mode';

function fakeDb(rows: { campuses?: unknown[]; error?: boolean }) {
  const calls: Array<{ table: string; op: string; column?: string; value?: unknown }> = [];
  const result = (data: unknown) =>
    rows.error ? { data: null, error: { message: 'boom' } } : { data, error: null };
  const client = {
    from(table: string) {
      calls.push({ table, op: 'from' });
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => {
          calls.push({ table, op: 'eq', column, value });
          return query;
        },
        in: (column: string, value: unknown) => {
          calls.push({ table, op: 'in', column, value });
          return query;
        },
        then: (f: (v: unknown) => unknown) => Promise.resolve(result(rows.campuses ?? [])).then(f),
      };
      return query;
    },
  };
  return { client: client as never, calls };
}

/** 點名方式**只有分校一層**（擁有者 2026-12-05 裁定）。讀不到分校＝沒有刷卡的依據，當隨堂點名 */
describe('loadAttendanceModes', () => {
  const rows = [
    { id: 'a', card_periods: cardPeriodsOf('daily_checkin') },
    { id: 'b', card_periods: cardPeriodsOf('per_session') },
  ];

  it('逐間分校各自生效；不在清單裡的分校與 null 是隨堂點名', async () => {
    const { client, calls } = fakeDb({ campuses: rows });
    const { modes } = await loadAttendanceModes(client, 'org-1', ['a', 'b']);
    // 給了清單就只讀那幾間；帶 org 條件，別 org 的分校 id 借不到它的設定（c1）
    expect(calls).toContainEqual({ table: 'campuses', op: 'in', column: 'id', value: ['a', 'b'] });
    expect(calls).toContainEqual({ table: 'campuses', op: 'eq', column: 'org_id', value: 'org-1' });
    expect(calls.some((c) => c.table === 'organizations')).toBe(false);
    expect(['a', 'b', 'z', null].map((id) => modes!.now(id))).toEqual([
      'daily_checkin',
      'per_session',
      'per_session',
      'per_session',
    ]);
  });

  it('沒給分校清單：讀整個機構的分校（帶 org 條件、不限 id）', async () => {
    const { client, calls } = fakeDb({ campuses: rows });
    expect((await loadAttendanceModes(client, 'org-1')).modes!.now('a')).toBe('daily_checkin');
    expect(calls).toContainEqual({ table: 'campuses', op: 'eq', column: 'org_id', value: 'org-1' });
    expect(calls.some((c) => c.op === 'in')).toBe(false);
  });

  it('空清單：不查表', async () => {
    const { client, calls } = fakeDb({});
    expect((await loadAttendanceModes(client, 'org-1', [])).modes!.now('a')).toBe('per_session');
    expect(calls).toEqual([]);
  });

  it('讀失敗：回 error，不猜', async () => {
    const { client } = fakeDb({ error: true });
    expect(await loadAttendanceModes(client, 'org-1', ['a'])).toEqual({
      modes: null,
      error: { message: 'boom' },
    });
  });
});

/** #2735 B：一次只回一個 mode 的端點（作業台、名冊今日到班）——多校逐間分校用自己的模式 */
describe('resolveScopeMode', () => {
  const base = { campusMode: null, singleCampus: null };

  it('指定單一分校：照那間的設定，範圍不動', () => {
    expect(
      resolveScopeMode({ singleCampus: 'b', campusMode: 'per_session', campuses: [] }),
    ).toEqual({ mode: 'per_session', dailyCampusIds: null });
    expect(
      resolveScopeMode({ singleCampus: 'a', campusMode: 'daily_checkin', campuses: [] }),
    ).toEqual({ mode: 'daily_checkin', dailyCampusIds: null });
  });

  it('多校全是日到班：範圍不動', () => {
    expect(
      resolveScopeMode({
        ...base,
        campuses: [
          { id: 'a', mode: 'daily_checkin' },
          { id: 'b', mode: 'daily_checkin' },
        ],
      }),
    ).toEqual({ mode: 'daily_checkin', dailyCampusIds: null });
  });

  it('多校混合：只留日到班的分校', () => {
    expect(
      resolveScopeMode({
        ...base,
        campuses: [
          { id: 'a', mode: 'daily_checkin' },
          { id: 'b', mode: 'per_session' },
        ],
      }),
    ).toEqual({ mode: 'daily_checkin', dailyCampusIds: ['a'] });
  });

  it('多校全是隨堂：隨堂點名', () => {
    expect(
      resolveScopeMode({
        ...base,
        campuses: [
          { id: 'b', mode: 'per_session' },
          { id: 'c', mode: 'per_session' },
        ],
      }),
    ).toEqual({ mode: 'per_session', dailyCampusIds: null });
  });

  it('範圍裡一間分校都沒有：隨堂點名（沒有日到班的依據，不再看機構）', () => {
    expect(resolveScopeMode({ ...base, campuses: [] })).toEqual({
      mode: 'per_session',
      dailyCampusIds: null,
    });
  });
});

describe('刷卡時間段（#3492、#3493）', () => {
  const modes = (text: string) => attendanceModes(new Map([['c', parseCardPeriods(text)]]));
  const on = (date: string, endTime: string | null) => ({ date, endTime });

  it.each<[string, string, string[]]>([
    // 台北 3/1 18:00＝UTC 10:00；資料庫回 UTC 或台北的寫法都要認得
    ['改成隨堂', '{("1999-12-31 16:00:00+00","2026-03-01 10:00:00+00"]}', ['刷', '刷', '隨']],
    ['改成刷卡', '{("2026-03-01 18:00:00+08",)}', ['隨', '隨', '刷']],
  ])('%s：下課早於、等於、晚於切換那刻', (_n, text, want) => {
    const got = ['17:59:00', '18:00:00', '18:01:00'].map((t) =>
      modes(text).ofSession('c', on('2026-03-01', t)) === 'daily_checkin' ? '刷' : '隨',
    );
    expect(got).toEqual(want);
  });

  it('有一段認不得就丟錯，不會悄悄少一段', () => {
    const good = '("2026-03-01 00:00:00+08","2026-04-01 00:00:00+08"]';
    expect(parseCardPeriods(`{${good}}`)).toHaveLength(1);
    expect(parseCardPeriods('{}')).toEqual([]);
    for (const bad of ['["2026-05-01 00:00:00+08",)', '(,"2026-05-01 00:00:00+08"]', '(,)']) {
      expect(() => parseCardPeriods(`{${good},${bad}}`), bad).toThrow('看不懂的刷卡時間段');
      expect(() => parseCardPeriods(`{${bad}}`), bad).toThrow('看不懂的刷卡時間段');
    }
    expect(() => parseCardPeriods('')).toThrow('看不懂的刷卡時間段');
  });

  it('沒寫下課時間當作當天 24:00', () => {
    // 切換可以在任何一刻，23:59 之後也算得對
    const m = modes('{("2026-03-01 23:59:30+08",)}');
    expect(m.ofSession('c', on('2026-03-01', null))).toBe('daily_checkin');
    expect(m.ofSession('c', on('2026-02-28', null))).toBe('per_session');
  });

  it('刷卡 → 隨堂 → 刷卡：中間那段是隨堂，前後都是刷卡', () => {
    const m = modes(
      '{("1999-12-31 16:00:00+00","2026-03-01 04:05:06.789012+00"],("2026-05-31 16:00:00+00",)}',
    );
    const days = ['2026-02-01', '2026-04-01', '2026-06-01'];
    expect(days.map((d) => m.ofSession('c', on(d, '18:00:00')))).toEqual([
      'daily_checkin',
      'per_session',
      'daily_checkin',
    ]);
  });

  it('現在與要不要發卡：約好之後改刷卡的先發卡；約好改隨堂的到期前照發', () => {
    vi.useFakeTimers({ now: new Date('2026-12-15T04:00:00Z') });
    try {
      const of = (text: string) => [modes(text).now('c'), modes(text).usesCards('c')];
      expect(of('{}')).toEqual(['per_session', false]);
      expect(of('{("2026-12-31 16:00:00+00",)}')).toEqual(['per_session', true]);
      expect(of('{("1999-12-31 16:00:00+00","2026-12-31 16:00:00+00"]}')).toEqual([
        'daily_checkin',
        true,
      ]);
      expect(of('{("1999-12-31 16:00:00+00","2026-12-01 16:00:00+00"]}')).toEqual([
        'per_session',
        false,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('讀不到的分校當隨堂；看不懂的內容要報錯，不能當成隨堂', () => {
    expect(modes('{}').ofSession('別間', on('2026-03-01', '18:00:00'))).toBe('per_session');
    expect(modes('{}').usesCards(null)).toBe(false);
    expect(() => parseCardPeriods('{[壞掉]}')).toThrow('看不懂');
  });
});
