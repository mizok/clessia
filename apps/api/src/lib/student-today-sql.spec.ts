import { describe, expect, it } from 'vitest';

import { resolveStudentTodayMode } from './student-today-sql';

/** #2735 B：名冊今日到班的模式解析——多校範圍逐間分校用自己的模式 */
describe('resolveStudentTodayMode', () => {
  const base = { orgMode: 'daily_checkin', campusMode: null, singleCampus: null };

  it('指定單一分校：照那間的設定（沒設沿用機構預設），範圍不動', () => {
    expect(
      resolveStudentTodayMode({
        ...base,
        singleCampus: 'b',
        campusMode: 'per_session',
        campuses: [{ id: 'b', mode: 'per_session' }],
      }),
    ).toEqual({ mode: 'per_session', dailyCampusIds: null });
    expect(
      resolveStudentTodayMode({ ...base, singleCampus: 'a', campuses: [{ id: 'a', mode: null }] }),
    ).toEqual({ mode: 'daily_checkin', dailyCampusIds: null });
  });

  it('多校全是日到班：範圍不動（沒分校的班照舊跟著範圍走）', () => {
    expect(
      resolveStudentTodayMode({
        ...base,
        campuses: [
          { id: 'a', mode: null },
          { id: 'b', mode: 'daily_checkin' },
        ],
      }),
    ).toEqual({ mode: 'daily_checkin', dailyCampusIds: null });
  });

  it('多校混合：只留日到班的分校', () => {
    expect(
      resolveStudentTodayMode({
        ...base,
        campuses: [
          { id: 'a', mode: null },
          { id: 'b', mode: 'per_session' },
        ],
      }),
    ).toEqual({ mode: 'daily_checkin', dailyCampusIds: ['a'] });
  });

  it('多校全是逐堂：逐堂點名（不支援今日到班），不照機構預設當日到班', () => {
    expect(
      resolveStudentTodayMode({
        ...base,
        campuses: [
          { id: 'b', mode: 'per_session' },
          { id: 'c', mode: 'per_session' },
        ],
      }),
    ).toEqual({ mode: 'per_session', dailyCampusIds: null });
  });

  it('範圍裡一間分校都沒有：照機構預設', () => {
    expect(resolveStudentTodayMode({ ...base, campuses: [] })).toEqual({
      mode: 'daily_checkin',
      dailyCampusIds: null,
    });
  });
});
