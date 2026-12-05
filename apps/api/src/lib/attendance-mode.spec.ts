import { describe, expect, it } from 'vitest';

import {
  pickAttendanceMode,
  resolveAttendanceMode,
  resolveAttendanceModes,
  resolveScopeMode,
} from './attendance-mode';

/**
 * 點名方式**只有分校一層**（擁有者 2026-12-05 裁定）：分校值直接生效，沒有機構 fallback。
 * 讀不到分校＝沒有日到班的依據，當隨堂點名（不自動寫出席）。
 */
describe('pickAttendanceMode', () => {
  it('分校值直接生效', () => {
    expect(pickAttendanceMode('per_session')).toBe('per_session');
    expect(pickAttendanceMode('daily_checkin')).toBe('daily_checkin');
  });

  it('讀不到分校：當隨堂點名', () => {
    expect(pickAttendanceMode(null)).toBe('per_session');
    expect(pickAttendanceMode(undefined)).toBe('per_session');
  });
});

function fakeDb(rows: { campus?: unknown; campuses?: unknown[]; error?: boolean }) {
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
        maybeSingle: () => Promise.resolve(result(rows.campus ?? null)),
        then: (f: (v: unknown) => unknown) => Promise.resolve(result(rows.campuses ?? [])).then(f),
      };
      return query;
    },
  };
  return { client: client as never, calls };
}

describe('resolveAttendanceMode', () => {
  it('帶分校：用分校的值，不讀機構', async () => {
    const { client, calls } = fakeDb({ campus: { attendance_mode: 'per_session' } });
    expect(await resolveAttendanceMode(client, 'org-1', 'campus-1')).toEqual({
      mode: 'per_session',
      error: null,
    });
    expect(calls.some((c) => c.table === 'organizations')).toBe(false);
  });

  // 別 org 的分校 id 不能借到它的設定（c1）
  it('分校查詢帶 org 條件；別 org 的分校查不到＝隨堂點名', async () => {
    const { client, calls } = fakeDb({ campus: null });
    expect((await resolveAttendanceMode(client, 'org-1', 'campus-x')).mode).toBe('per_session');
    expect(calls).toContainEqual({ table: 'campuses', op: 'eq', column: 'org_id', value: 'org-1' });
  });

  it('不帶分校：不查任何表，隨堂點名', async () => {
    const { client, calls } = fakeDb({});
    expect(await resolveAttendanceMode(client, 'org-1', null)).toEqual({
      mode: 'per_session',
      error: null,
    });
    expect(calls).toEqual([]);
  });

  it('讀分校失敗：回 error，不猜模式', async () => {
    const { client } = fakeDb({ error: true });
    const result = await resolveAttendanceMode(client, 'org-1', 'campus-1');
    expect(result.mode).toBeNull();
    expect(result.error).toEqual({ message: 'boom' });
  });
});

describe('resolveAttendanceModes', () => {
  it('逐間分校各自生效；不在清單裡的分校與 null 是隨堂點名', async () => {
    const { client } = fakeDb({
      campuses: [
        { id: 'a', attendance_mode: 'daily_checkin' },
        { id: 'b', attendance_mode: 'per_session' },
      ],
    });
    const { client: c2, calls } = fakeDb({ campuses: [] });
    await resolveAttendanceModes(c2, 'org-1', ['a', 'b']);
    // 給了清單就只讀那幾間（帶 org 條件）
    expect(calls).toContainEqual({ table: 'campuses', op: 'in', column: 'id', value: ['a', 'b'] });
    expect(calls).toContainEqual({ table: 'campuses', op: 'eq', column: 'org_id', value: 'org-1' });
    const r = await resolveAttendanceModes(client, 'org-1', ['a', 'b']);
    expect(r.modeOf!('a')).toBe('daily_checkin');
    expect(r.modeOf!('b')).toBe('per_session');
    expect(r.modeOf!('z')).toBe('per_session');
    expect(r.modeOf!(null)).toBe('per_session');
  });

  it('沒給分校清單：讀整個機構的分校（帶 org 條件、不限 id）', async () => {
    const { client, calls } = fakeDb({ campuses: [{ id: 'a', attendance_mode: 'daily_checkin' }] });
    const r = await resolveAttendanceModes(client, 'org-1');
    expect(r.modeOf!('a')).toBe('daily_checkin');
    expect(calls).toContainEqual({ table: 'campuses', op: 'eq', column: 'org_id', value: 'org-1' });
    expect(calls.some((c) => c.op === 'in')).toBe(false);
  });

  it('空清單：不查表', async () => {
    const { client, calls } = fakeDb({});
    expect((await resolveAttendanceModes(client, 'org-1', [])).modeOf!('a')).toBe('per_session');
    expect(calls).toEqual([]);
  });

  it('讀失敗：回 error', async () => {
    const { client } = fakeDb({ error: true });
    expect((await resolveAttendanceModes(client, 'org-1', ['a'])).error).toEqual({
      message: 'boom',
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
