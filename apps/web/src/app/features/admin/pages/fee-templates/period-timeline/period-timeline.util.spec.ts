import { periodTimeline, shortDate } from './period-timeline.util';

const cal = (id: string, name: string) => ({ id, name });
const p = (id: string, calendarId: string, name: string, startDate: string, endDate: string) => ({
  id,
  calendarId,
  name,
  startDate,
  endDate,
});

describe('periodTimeline（收費期間時間軸，易用性第 2 線②）', () => {
  const term = cal('t', '學期制');
  const rush = cal('r', '會考衝刺制');

  it('沒有期就不畫', () => {
    expect(periodTimeline([term], [], '2026-12-10')).toBeNull();
  });

  it('軸從第一期那個月 1 日到最後一期的隔月 1 日；色塊含頭含尾、刻度每月一格（首格與一月另標年）', () => {
    // 2026-09-01 ～ 2027-01-01：122 天
    const l = periodTimeline(
      [term],
      [p('a', 't', '上學期', '2026-09-01', '2026-12-31')],
      '2026-12-10',
    )!;
    expect(l.ticks.map((t) => [t.year, t.label])).toEqual([
      ['2026', '9 月'],
      [null, '10 月'],
      [null, '11 月'],
      [null, '12 月'],
    ]);
    const bar = l.lanes[0]!.bars[0]!;
    expect(bar.left).toBe(0);
    expect(bar.width).toBeCloseTo(100);
    expect(l.today).toBeCloseTo((100 * 100) / 122); // 9/1 起第 100 天
  });

  it('每個期制一條軌（照傳入順序），軌內照開始日排', () => {
    const l = periodTimeline(
      [term, rush],
      [
        p('b', 't', '下學期', '2027-02-01', '2027-07-31'),
        p('a', 't', '上學期', '2026-09-01', '2027-01-31'),
        p('c', 'r', '衝刺期', '2027-03-01', '2027-05-31'),
      ],
      '2026-12-10',
    )!;
    expect(l.lanes.map((x) => [x.calendar.name, x.bars.map((b) => b.period.name)])).toEqual([
      ['學期制', ['上學期', '下學期']],
      ['會考衝刺制', ['衝刺期']],
    ]);
    expect([l.ticks.at(4)?.year, l.ticks.at(4)?.label]).toEqual(['2027', '1 月']);
  });

  it('不同期制的重疊講出撞到哪段；同期制相鄰不算、不在範圍的今天是 null', () => {
    const l = periodTimeline(
      [term, rush],
      [
        p('a', 't', '上學期', '2026-09-01', '2027-01-31'),
        p('b', 't', '下學期', '2027-02-01', '2027-07-31'),
        p('c', 'r', '衝刺期', '2027-01-15', '2027-03-31'),
      ],
      '2028-01-01',
    )!;
    expect(l.overlaps).toEqual([
      {
        a: { calendar: '學期制', period: '上學期' },
        b: { calendar: '會考衝刺制', period: '衝刺期' },
        start: '2027-01-15',
        end: '2027-01-31',
      },
      {
        a: { calendar: '學期制', period: '下學期' },
        b: { calendar: '會考衝刺制', period: '衝刺期' },
        start: '2027-02-01',
        end: '2027-03-31',
      },
    ]);
    expect(l.today).toBeNull();
  });

  // 端點也算：1/31 結束的期跟 1/31 開始的別期制的期撞一天
  it('只撞一天（一邊的迄日＝另一邊的起日）也是重疊', () => {
    const l = periodTimeline(
      [term, rush],
      [
        p('a', 't', '上學期', '2026-09-01', '2027-01-31'),
        p('c', 'r', '衝刺期', '2027-01-31', '2027-03-31'),
      ],
      '2028-01-01',
    )!;
    expect(l.overlaps).toEqual([
      {
        a: { calendar: '學期制', period: '上學期' },
        b: { calendar: '會考衝刺制', period: '衝刺期' },
        start: '2027-01-31',
        end: '2027-01-31',
      },
    ]);
  });

  it('不在傳入期制裡的期不畫', () => {
    expect(
      periodTimeline([term], [p('x', 'other', '別的', '2026-09-01', '2026-09-30')], '2026-09-10'),
    ).toBeNull();
  });

  it('shortDate：2027-03-01 → 3/1', () => {
    expect(shortDate('2027-03-01')).toBe('3/1');
  });
});
