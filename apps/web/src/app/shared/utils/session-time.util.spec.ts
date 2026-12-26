import { hasSessionEnded, hasSessionStarted, type SessionTimeLike } from './session-time.util';

function session(overrides: Partial<SessionTimeLike> = {}): SessionTimeLike {
  return { date: '2026-08-30', startTime: '09:00', endTime: '11:00', ...overrides };
}

/** 2026-08-30 中午 */
const NOON = new Date('2026-08-30T12:00:00');

describe('hasSessionEnded', () => {
  it('今天早上上完的課算結束', () => {
    expect(hasSessionEnded(session(), NOON)).toBe(true);
  });

  // 這是這個函式存在的理由：晚上的課從一早就被標成「漏點名」是誤報
  it('今天晚上還沒上的課不算結束', () => {
    expect(hasSessionEnded(session({ startTime: '19:00', endTime: '21:00' }), NOON)).toBe(false);
  });

  it('剛好結束在此刻算結束', () => {
    expect(hasSessionEnded(session({ startTime: '10:00', endTime: '12:00' }), NOON)).toBe(true);
  });

  it('昨天的課算結束', () => {
    expect(hasSessionEnded(session({ date: '2026-08-29', endTime: '21:00' }), NOON)).toBe(true);
  });

  it('明天的課不算結束', () => {
    expect(hasSessionEnded(session({ date: '2026-08-31', endTime: '09:00' }), NOON)).toBe(false);
  });

  describe('沒有結束時間', () => {
    // 無從判斷今天那堂上完了沒 —— 寧可漏標也不要誤標，假警示會讓人不再相信這個標記
    it('今天的課在當天內不算結束', () => {
      expect(hasSessionEnded(session({ endTime: null }), NOON)).toBe(false);
    });

    it('今天的課在當天結束前都不算結束', () => {
      const almostMidnight = new Date('2026-08-30T23:59:00');

      expect(hasSessionEnded(session({ endTime: null }), almostMidnight)).toBe(false);
    });

    // 但這一天過完之後就一定上完了 —— 永遠回 false 會讓沒填時間的課永遠不被追
    it('隔天就算結束', () => {
      const nextDay = new Date('2026-08-31T00:00:00');

      expect(hasSessionEnded(session({ endTime: null }), nextDay)).toBe(true);
    });

    it('startTime 也沒有時同樣按整天算', () => {
      expect(hasSessionEnded(session({ startTime: null, endTime: null }), NOON)).toBe(false);
    });
  });

  describe('跨午夜的課', () => {
    // endTime < startTime 表示結束在隔天，不然 23:00-01:00 的課會被當成「早上一點就結束了」
    it('23:00–01:00 的課在當天午夜前不算結束', () => {
      const beforeMidnight = new Date('2026-08-30T23:30:00');

      expect(
        hasSessionEnded(session({ startTime: '23:00', endTime: '01:00' }), beforeMidnight),
      ).toBe(false);
    });

    it('23:00–01:00 的課在隔天凌晨兩點算結束', () => {
      const nextMorning = new Date('2026-08-31T02:00:00');

      expect(hasSessionEnded(session({ startTime: '23:00', endTime: '01:00' }), nextMorning)).toBe(
        true,
      );
    });
  });

  // 兩個 domain 的欄位名不同（EventSessionSummary.eventDate / Session.sessionDate），
  // 所以這個函式吃的是最小結構介面，呼叫端各自適配
  it('只吃 date/startTime/endTime，不綁任何一個 domain 型別', () => {
    const fromAttendance = { date: '2026-08-30', startTime: '09:00', endTime: '11:00' };
    const fromSessions = { date: '2026-08-30', startTime: '09:00', endTime: '11:00' };

    expect(hasSessionEnded(fromAttendance, NOON)).toBe(hasSessionEnded(fromSessions, NOON));
  });
});

describe('hasSessionStarted', () => {
  const NOW = new Date(2026, 7, 31, 12, 0); // 本地 2026-08-31 中午

  it('今天稍早開始的課算已開始', () => {
    expect(
      hasSessionStarted({ date: '2026-08-31', startTime: '09:00', endTime: '11:00' }, NOW),
    ).toBe(true);
  });

  it('今天稍晚才開始的課還沒開始', () => {
    expect(
      hasSessionStarted({ date: '2026-08-31', startTime: '19:00', endTime: '21:00' }, NOW),
    ).toBe(false);
  });

  it('明天的課還沒開始', () => {
    expect(
      hasSessionStarted({ date: '2026-09-01', startTime: '09:00', endTime: '11:00' }, NOW),
    ).toBe(false);
  });

  // 這一條是刻意的保守方向，不要因為「呼叫端型別保證有值」就拿掉 ——
  // 型別是唯一一種會被別人的改動悄悄放寬的防線
  it('沒有開始時間就當成還沒開始 —— 寧可漏標也不要誤標', () => {
    expect(hasSessionStarted({ date: '2026-08-30', startTime: null, endTime: null }, NOW)).toBe(
      false,
    );
  });

  it('跟 teacher dashboard 那支同名概念的 null 行為相反，那是兩個函式不是重複', () => {
    // teacher 的 hasStarted：!startTime → true（「算不算進行中」寧可算進去）
    // 這一支：!startTime → false（「該做卻沒做」寧可漏標）
    expect(hasSessionStarted({ date: '2026-08-30', startTime: null, endTime: null }, NOW)).toBe(
      false,
    );
  });
});
