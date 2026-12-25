import { describe, expect, it } from 'vitest';

import {
  clearedAttendanceDetails,
  isAttendanceTaken,
  isSessionHeld,
  type SessionAttendance,
} from './session-move-attendance';

/** 判斷式在這裡；清出勤、請假重算、刷卡回補對真 DB 驗：`contract/session-move-attendance-3238.contract.ts` */

const att = (takenAt: string | null, ...statuses: Array<'present' | 'absent' | 'on_leave'>) =>
  ({
    takenAt,
    records: statuses.map((status, i) => ({
      student_id: `st${i}`,
      status,
      recorded_by: null,
      recorded_by_role: 'system',
    })),
  }) satisfies SessionAttendance;

describe('isAttendanceTaken：點過名的定義（#3238）', () => {
  it.each([
    ['老師點過、全班請假', att('2026-12-24T10:00:00Z', 'on_leave'), true],
    ['沒點名但刷卡寫了出席', att(null, 'present'), true],
    ['有缺席', att(null, 'absent'), true],
    ['只有請假紀錄', att(null, 'on_leave', 'on_leave'), false],
    ['什麼都沒有', att(null), false],
  ])('%s', (_name, attendance, expected) => {
    expect(isAttendanceTaken(attendance)).toBe(expected);
  });
});

describe('isSessionHeld：已上完且點過名', () => {
  const session = (status: string) => ({
    id: 's1',
    sessionDate: '2026-12-24',
    startTime: '18:00:00',
    endTime: '19:00:00',
    status,
  });
  const during = new Date('2026-12-24T18:30:00+08:00');
  const after = new Date('2026-12-24T19:00:00+08:00');

  it.each([
    ['點過名、上完了', 'scheduled', att(null, 'present'), after, true],
    ['點過名、還沒下課', 'completed', att('x', 'present'), during, false],
    ['上完了、沒點名', 'scheduled', att(null, 'on_leave'), after, false],
    ['completed 就是點過名，不看有沒有紀錄', 'completed', att(null), after, true],
  ])('%s', (_name, status, attendance, now, expected) => {
    expect(isSessionHeld(session(status), attendance, now)).toBe(expected);
  });
});

it('稽核只列有東西可清的堂', () => {
  const byId: Record<string, SessionAttendance> = {
    a: att(null, 'present'),
    b: att(null),
    c: att('2026-12-24T10:00:00Z'),
  };
  expect(
    clearedAttendanceDetails(['a', 'b', 'c'], (id) => byId[id]!).map((d) => d.sessionId),
  ).toEqual(['a', 'c']);
});
