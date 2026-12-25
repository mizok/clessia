import { describe, expect, it } from 'vitest';

import { isEnrolledOn } from './session-roster';
import { cardRefusal, planWithdrawal, taipeiTimeNow } from './withdraw-enrollment';

const at = (startTime: string) => ({ startTime, eventId: `e-${startTime.slice(0, 2)}` });
const plan = (sessions: string[], finishToday = false) =>
  planWithdrawal({ today: '2026-12-01', now: '15:00', sessions: sessions.map(at), finishToday });

describe('退班生效日（#3277）', () => {
  it('不上了：還沒上過 → 昨天（跨月）；上過了 → 今天、算到最早的下一堂', () => {
    expect(plan(['19:00:00', '17:00:00'])).toEqual({
      effectiveTo: '2026-11-30',
      lastDayUntil: null,
      droppedEventIds: ['e-17', 'e-19'],
    });
    expect(plan(['19:00:00', '10:00:00', '17:00:00'])).toEqual({
      effectiveTo: '2026-12-01',
      lastDayUntil: '17:00:00',
      droppedEventIds: ['e-17', 'e-19'],
    });
  });

  it('剛好整點開始的算已經開始；沒有剩下的課、或會上完再走 → 今天，什麼都不清', () => {
    const today = { effectiveTo: '2026-12-01', lastDayUntil: null, droppedEventIds: [] };
    expect(plan(['15:00:00'])).toEqual(today);
    expect(plan([])).toEqual(today);
    expect(plan(['10:00:00', '17:00:00'], true)).toEqual(today);
  });

  it('台北時刻，午夜是 00 不是 24', () => {
    expect(taipeiTimeNow(new Date('2026-12-01T16:05:00Z'))).toBe('00:05');
    expect(taipeiTimeNow(new Date('2026-12-01T09:30:00Z'))).toBe('17:30');
  });
});

describe('最後一天算到幾點（#3277）', () => {
  const range = {
    effectiveFrom: '2026-09-01',
    effectiveTo: '2026-12-01',
    lastDayUntil: '17:00:00',
  };
  it.each([
    ['2026-12-01', '10:00', true],
    ['2026-12-01', '17:00', false],
    ['2026-12-01', '19:00:00', false],
    // 前一天整天都算；沒帶時刻＝只問那天
    ['2026-11-30', '19:00', true],
    ['2026-12-01', undefined, true],
    ['2026-12-02', '10:00', false],
  ])('%s %s → %s', (date, start, expected) => {
    expect(isEnrolledOn(range, date, start)).toBe(expected);
  });
});

describe('機台拒刷（#3277、#3280）', () => {
  const e = (
    status: string,
    effective_to: string | null = null,
    last_day_until: string | null = null,
    campusId = 'c1',
  ) => ({ status, effective_to, last_day_until, campusId });
  it.each([
    ['生效日隔天起擋', [e('withdrawal', '2026-11-30')], 'CARD_BLOCKED'],
    ['生效日當天照收', [e('withdrawal', '2026-12-01')], null],
    ['當天不上了：今天就擋', [e('withdrawal', '2026-12-01', '17:00')], 'CARD_BLOCKED'],
    ['還有別班在讀', [e('withdrawal', '2026-11-30'), e('active')], null],
    ['別班待繳費', [e('withdrawal', '2026-11-30'), e('pending_payment')], null],
    ['退班、別班停權', [e('withdrawal', '2026-11-30'), e('suspended')], 'CARD_BLOCKED'],
    ['只有停權', [e('suspended')], 'CARD_BLOCKED'],
    ['停權、別班在讀', [e('suspended'), e('active')], null],
    ['停權、別班待繳費', [e('suspended'), e('pending_payment')], null],
    [
      '這間停權、別的分校還在讀：這間仍擋',
      [e('suspended'), e('active', null, null, 'c2')],
      'CARD_BLOCKED',
    ],
    ['別班已經到期', [e('withdrawal', '2026-11-30'), e('active', '2026-11-01')], 'CARD_BLOCKED'],
    ['別班作廢不算', [e('withdrawal', '2026-11-30'), e('void')], 'CARD_BLOCKED'],
    [
      '這間退了、別的分校還在讀：這間仍擋',
      [e('withdrawal', '2026-11-30'), e('active', null, null, 'c2')],
      'CARD_BLOCKED',
    ],
    ['報名被移除', [e('void')], 'NOT_ENROLLED'],
    ['讀到期滿', [e('active', '2026-11-01')], 'NOT_ENROLLED'],
    ['從來沒報名', [], 'NOT_ENROLLED'],
    ['移除後又報了別班（待繳費）', [e('void'), e('pending_payment')], null],
    ['只在別的分校讀', [e('void'), e('active', null, null, 'c2')], null],
  ])('%s', (_, rows, expected) => {
    expect(cardRefusal(rows, '2026-12-01', ['c1'])).toBe(expected);
  });

  it('不限分校的掃碼站：任一間在讀就收', () => {
    const rows = [e('withdrawal', '2026-11-30'), e('active', null, null, 'c2')];
    expect(cardRefusal(rows, '2026-12-01', null)).toBeNull();
  });
});
