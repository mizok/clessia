import { currentSemester, previousSemester, rangeLabel } from './semester.util';

describe('固定校曆（#3063）', () => {
  it.each([
    ['2026-12-16', '2026-08-01', '2027-01-31'],
    ['2026-08-01', '2026-08-01', '2027-01-31'],
    ['2027-01-31', '2026-08-01', '2027-01-31'],
    ['2027-02-01', '2027-02-01', '2027-07-31'],
    ['2027-07-31', '2027-02-01', '2027-07-31'],
  ])('%s 的本學期是 %s～%s', (today, from, to) => {
    expect(currentSemester(today)).toEqual({ from, to });
  });

  it('上個學期：上學期中 → 同年下學期之前那個 2–7 月；下學期中 → 前一年 8 月起', () => {
    expect(previousSemester('2026-12-16')).toEqual({ from: '2026-02-01', to: '2026-07-31' });
    expect(previousSemester('2027-01-10')).toEqual({ from: '2026-02-01', to: '2026-07-31' });
    expect(previousSemester('2027-03-15')).toEqual({ from: '2026-08-01', to: '2027-01-31' });
  });

  it('標籤帶年份、不補零：跨年兩端都寫年，同一年只寫起日的年（擁有者 12-17）', () => {
    expect(rangeLabel({ from: '2026-08-01', to: '2027-01-31' })).toBe('2026/8/1–2027/1/31');
    expect(rangeLabel({ from: '2027-02-01', to: '2027-07-31' })).toBe('2027/2/1–7/31');
  });
});
