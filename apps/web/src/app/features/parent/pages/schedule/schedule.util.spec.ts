import type { ParentSession } from '@core/parent-sessions.service';
import {
  changeLabels,
  changeText,
  heroOf,
  isCancelled,
  mondayOf,
  sessionPhase,
  taipeiMinutes,
  weekDates,
} from './schedule.util';

function session(over: Partial<ParentSession> = {}): ParentSession {
  return {
    sessionId: 's1',
    date: '2026-10-08',
    startTime: '17:00:00',
    endTime: '18:30:00',
    status: 'scheduled',
    classId: 'c1',
    className: '國三數學 B 班',
    courseName: '國中數學',
    campusId: null,
    dailyCheckin: false,
    campusName: '文山旗艦校',
    usesContactBook: false,
    campusPhone: null,
    campusBusinessHours: null,
    classroomName: null,
    teacherName: '游佩珊',
    isSubstitute: false,
    originalTeacherName: null,
    examCount: 0,
    examNames: [],
    changes: [],
    attendance: null,
    ...over,
  };
}

const change = (changeType: ParentSession['changes'][number]['changeType']) => ({
  changeType,
  originalDate: null,
  originalStartTime: null,
  originalEndTime: null,
  newDate: null,
  newStartTime: null,
  newEndTime: null,
  reason: null,
});

describe('schedule.util', () => {
  describe('停課後恢復上課：以最後一筆為準（#2735）', () => {
    const today = '2026-10-08';
    const uncancelled = session({ changes: [change('cancellation'), change('uncancel')] });
    const recancelled = session({
      changes: [change('cancellation'), change('uncancel'), change('cancellation')],
    });

    it('停課又恢復上課 → 不算停課；再停一次 → 停課', () => {
      expect(isCancelled(uncancelled)).toBe(false);
      expect(isCancelled(recancelled)).toBe(true);
      expect(isCancelled(session({ status: 'cancelled' }))).toBe(true);
      expect(isCancelled(session())).toBe(false);
    });

    it('sessionPhase：恢復上課的堂照時間走，不是 off', () => {
      expect(sessionPhase(uncancelled, today, 17 * 60)).not.toBe('off');
      expect(sessionPhase(recancelled, today, 17 * 60)).toBe('off');
    });

    it('changeLabels：恢復上課的堂沒有「停課」', () => {
      expect(changeLabels(uncancelled)).toEqual([]);
      expect(changeLabels(recancelled)).toEqual(['停課']);
    });

    it('changeText：改時間寫從幾點改到幾點，補課寫「本堂為補課」', () => {
      const tc = { ...change('time_change'), originalStartTime: '17:00', newStartTime: '18:00' };
      expect(changeText(tc, session())).toBe('上課時間從 17:00 改到 18:00');
      expect(changeText(change('time_change'), session())).toBe('本堂上課時間有調整');
      // 只有一端有時間：不能畫出「從 17:00 改到 」
      const onlyFrom = { ...change('time_change'), originalStartTime: '17:00' };
      const onlyTo = { ...change('time_change'), newStartTime: '18:00' };
      expect(changeText(onlyFrom, session())).toBe('本堂上課時間有調整');
      expect(changeText(onlyTo, session())).toBe('本堂上課時間有調整');
      expect(changeText(change('makeup'), session())).toBe('本堂為補課');
    });

    // #2866：改時間、補課的堂卡片上也要有標籤，字跟詳情同
    it('changeLabels：改時間、補課有標籤', () => {
      expect(changeLabels(session({ changes: [change('time_change')] }))).toEqual(['改時間']);
      expect(changeLabels(session({ changes: [change('makeup')] }))).toEqual(['補課']);
    });

    it('changeText：補課有原日期寫「補 M/D 那堂」', () => {
      expect(changeText({ ...change('makeup'), originalDate: '2026-12-03' }, session())).toBe(
        '補 12/3 那堂',
      );
    });

    // #2924 P5：行政加開的那堂，卡片標「加開」、詳情寫「本堂為加開的課」（原因另一行，由模板的 c.reason 出）
    it('加開：chip「加開」排第一、詳情「本堂為加開的課」', () => {
      const added = session({ changes: [change('creation'), change('substitute')] });
      expect(changeLabels(added)).toEqual(['加開', '代課']);
      expect(changeText(change('creation'), added)).toBe('本堂為加開的課');
    });

    it('changeText：恢復上課寫「本堂照常上課」', () => {
      expect(changeText(change('uncancel'), uncancelled)).toBe('本堂照常上課');
    });
  });

  it('mondayOf：週日算上一個週一、週一就是自己', () => {
    expect(mondayOf('2026-10-11')).toBe('2026-10-05'); // 週日
    expect(mondayOf('2026-10-05')).toBe('2026-10-05'); // 週一
    expect(mondayOf('2026-10-08')).toBe('2026-10-05');
    expect(weekDates('2026-10-05')).toHaveLength(7);
    expect(weekDates('2026-10-05')[6]).toBe('2026-10-11');
  });

  it('taipeiMinutes：UTC 09:30 ＝ 台北 17:30', () => {
    expect(taipeiMinutes(Date.parse('2026-10-08T09:30:00Z'))).toBe(17 * 60 + 30);
  });

  describe('sessionPhase', () => {
    const today = '2026-10-08';
    it('停課（status 或異動）一律 off，不管幾點', () => {
      expect(sessionPhase(session({ status: 'cancelled' }), today, 600)).toBe('off');
      expect(
        sessionPhase(
          session({
            changes: [
              {
                changeType: 'cancellation',
                originalDate: null,
                originalStartTime: null,
                originalEndTime: null,
                newDate: null,
                newStartTime: null,
                newEndTime: null,
                reason: null,
              },
            ],
          }),
          today,
          600,
        ),
      ).toBe('off');
    });
    it('今天：開始前 future、上課中 live、下課（含剛好下課那分）past', () => {
      expect(sessionPhase(session(), today, 16 * 60 + 59)).toBe('future');
      expect(sessionPhase(session(), today, 17 * 60)).toBe('live');
      expect(sessionPhase(session(), today, 18 * 60 + 29)).toBe('live');
      expect(sessionPhase(session(), today, 18 * 60 + 30)).toBe('past');
    });
    it('別天：昨天 past、明天 future', () => {
      expect(sessionPhase(session({ date: '2026-10-07' }), today, 600)).toBe('past');
      expect(sessionPhase(session({ date: '2026-10-09' }), today, 1200)).toBe('future');
    });
  });

  describe('heroOf', () => {
    it('上課中優先；沒有就找下一堂（停課的不算）；都沒有 none', () => {
      const live = session({ sessionId: 'live' });
      const later = session({ sessionId: 'later', date: '2026-10-09' });
      const off = session({
        sessionId: 'off',
        date: '2026-10-08',
        startTime: '19:00:00',
        status: 'cancelled',
      });
      expect(heroOf([later, live], '2026-10-08', 17 * 60 + 10)).toMatchObject({
        kind: 'live',
        session: { sessionId: 'live' },
      });
      expect(heroOf([later, off], '2026-10-08', 12 * 60)).toMatchObject({
        kind: 'next',
        session: { sessionId: 'later' },
      });
      expect(heroOf([off], '2026-10-08', 12 * 60)).toEqual({ kind: 'none' });
    });
  });

  it('changeLabels：代課旗標與 substitute 異動只留一個；停課 status 也有標', () => {
    expect(changeLabels(session({ isSubstitute: true }))).toEqual(['代課']);
    expect(changeLabels(session({ status: 'cancelled' }))).toEqual(['停課']);
    expect(changeLabels(session())).toEqual([]);
  });

  it('changeText：改期寫從哪天幾點到哪天幾點', () => {
    const s = session();
    expect(
      changeText(
        {
          changeType: 'reschedule',
          originalDate: '2026-10-07',
          originalStartTime: '19:00:00',
          originalEndTime: '20:30:00',
          newDate: '2026-10-08',
          newStartTime: '19:00:00',
          newEndTime: '20:30:00',
          reason: null,
        },
        s,
      ),
    ).toBe('從 10/7 19:00 改到 10/8 19:00');
  });
});
