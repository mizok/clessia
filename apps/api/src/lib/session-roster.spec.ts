import { describe, expect, it } from 'vitest';

import {
  classEndedError,
  countEnrolledOn,
  isClassEnded,
  isEnrolledOn,
  isEnrolledStatus,
  isListedWithMakeups,
  isOnDayRoster,
  isOnSessionRoster,
  isPastClassEnd,
  pauseOn,
  rosterStateOf,
  statusBeforeClassEnd,
  toEnrollmentRange,
  type EnrollmentPause,
  type EnrollmentRange,
  tallyAttendance,
} from './session-roster';

const enrollment = (classId: string, from: string, to: string | null) => ({
  classId,
  effectiveFrom: from,
  effectiveTo: to,
  pauses: [] as EnrollmentPause[],
  classEnd: null,
});

describe('statusBeforeClassEnd', () => {
  const was = (status: string, snapshot?: string) =>
    statusBeforeClassEnd({
      status,
      enrollment_end_snapshots: snapshot ? { status: snapshot } : null,
    });

  it('跟著班結束的回結束前的狀態', () => {
    expect([was('withdrawal', 'active'), was('withdrawal', 'suspended')]).toEqual([
      'active',
      'suspended',
    ]);
  });

  it('自己退班的、收班前就辦了退班的、還沒退班的（待繳費也有快照）都是 null', () => {
    expect([
      was('withdrawal'),
      was('withdrawal', 'withdrawal'),
      was('pending_payment', 'pending_payment'),
      was('active', 'active'),
    ]).toEqual([null, null, null, null]);
  });
});

/** 那天的一般課堂（沒有補課名單） */
const on = (date: string | null) => ({
  date,
  startTime: null,
  endTime: null,
  attendeeIds: null,
});

describe('countEnrolledOn', () => {
  const rows = [
    enrollment('c1', '2026-01-01', null),
    enrollment('c1', '2026-01-01', '2026-03-15'),
    enrollment('c1', '2026-04-01', null),
    enrollment('c2', '2026-01-01', null),
  ];

  it('只算這個班的', () => {
    expect(countEnrolledOn(rows, 'c2', on('2026-03-01'))).toBe(1);
  });

  it('還沒生效的不算', () => {
    // c1 的第三筆 2026-04-01 才開始
    expect(countEnrolledOn(rows, 'c1', on('2026-03-01'))).toBe(2);
    expect(countEnrolledOn(rows, 'c1', on('2026-04-02'))).toBe(2);
  });

  it('已經結束的不算，結束當天還算', () => {
    expect(countEnrolledOn(rows, 'c1', on('2026-03-15'))).toBe(2);
    expect(countEnrolledOn(rows, 'c1', on('2026-03-16'))).toBe(1);
  });

  // effective_to 是 null 代表還在讀 —— 不能當成「已經結束」
  it('沒有結束日的一直算', () => {
    expect(countEnrolledOn(rows, 'c1', on('2030-01-01'))).toBe(2);
  });

  /**
   * 沒有日期的課堂（尚未排定時間）就不套生效區間，只算這個班還在籍的人 ——
   * 原本的實作會把 `null` 丟進 `.lte('effective_from', null)`，那個查詢的結果
   * 沒有人說得準。
   */
  it('沒有日期時只依班級算，不套區間', () => {
    expect(countEnrolledOn(rows, 'c1', on(null))).toBe(3);
  });

  // #953：退班不再靠 status 排除，同一天退班又重報同一班會有兩筆涵蓋那天 —— 一個人只算一次
  it('有 studentId 時依學生去重：同日退班重報只算一人', () => {
    const rejoin = [
      {
        ...enrollment('c1', '', null),
        classId: 'c1',
        studentId: 's1',
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-02-10',
      },
      {
        ...enrollment('c1', '', null),
        classId: 'c1',
        studentId: 's1',
        effectiveFrom: '2026-02-10',
        effectiveTo: null,
      },
      {
        ...enrollment('c1', '', null),
        classId: 'c1',
        studentId: 's2',
        effectiveFrom: '2026-01-01',
        effectiveTo: null,
      },
    ];
    expect(countEnrolledOn(rejoin, 'c1', on('2026-02-10'))).toBe(2);
    expect(countEnrolledOn(rejoin, 'c1', on('2026-02-09'))).toBe(2);
  });

  it('停權的也算在籍的狀態，停不停看起訖（#3310、#3402）', () => {
    expect(isEnrolledStatus('suspended', null)).toBe(true);
  });

  /**
   * 家長端讀教務日誌（`class_logs`）的授權要靠這支函式擋過度曝光：只用
   * 「曾經在籍的班級清單」查會讓孩子看到**轉出後**的舊班日誌與**轉入前**的
   * 新班日誌——兩則都不是真的洩漏「別人的資料」，但都是他不該看到的東西，
   * 而且畫面上看起來完全正常（就是一則日誌）。
   *
   * 見 kb/wiki/architecture/parent-class-logs-read.md 第三節。
   */
  describe('轉班情境（家長端教務日誌授權要靠這條擋過度曝光）', () => {
    // 3 月中從 A 班轉到 B 班
    const transferRows = [
      enrollment('classA', '2026-01-01', '2026-03-15'),
      enrollment('classB', '2026-03-16', null),
    ];

    it('轉出後的舊班日誌看不到', () => {
      // A 班 4 月的日誌 —— 孩子已經不在 A 班了
      expect(countEnrolledOn(transferRows, 'classA', on('2026-04-01'))).toBe(0);
    });

    it('轉入前的新班日誌看不到', () => {
      // B 班 2 月的日誌 —— 孩子那時候還沒加入 B 班
      expect(countEnrolledOn(transferRows, 'classB', on('2026-02-01'))).toBe(0);
    });

    it('轉班期間內、對的班，看得到', () => {
      expect(countEnrolledOn(transferRows, 'classA', on('2026-02-01'))).toBe(1);
      expect(countEnrolledOn(transferRows, 'classB', on('2026-04-01'))).toBe(1);
    });
  });
});

describe('補課名單（#3471）', () => {
  const D = '2027-01-16';
  const range = (over = {}) => ({ ...enrollment('c1', '2026-09-01', null), ...over });
  const at = (attendeeIds: string[] | null, over = {}) => ({
    date: D,
    startTime: '19:00',
    endTime: '21:00',
    attendeeIds,
    ...over,
  });
  const stopped = (kind: 'suspended' | 'unpaid') =>
    range({ pauses: [{ kind, from: null, to: null }] });

  it('有名單：只有名單上的人；空的名單是沒人來，不是全班都來', () => {
    expect(isOnSessionRoster(range(), 'hua', at(['hua']))).toBe(true);
    expect(isOnSessionRoster(range(), 'ming', at(['hua']))).toBe(false);
    expect(isOnSessionRoster(range(), 'hua', at([]))).toBe(false);
    expect(isOnSessionRoster(range(), 'ming', at(null))).toBe(true);
    // 呼叫端沒帶學生 id：當作不在名單上，不放行
    expect(isOnSessionRoster(range(), undefined, at(['hua']))).toBe(false);
  });

  it('在名單上，那堂也要在籍、沒停', () => {
    const on = (over: object, session = {}) =>
      isOnSessionRoster(range(over), 'hua', at(['hua'], session));
    expect(on({ effectiveTo: '2027-01-15' })).toBe(false);
    expect(on({ effectiveFrom: '2027-01-17' })).toBe(false);
    expect(isOnSessionRoster(stopped('suspended'), 'hua', at(['hua']))).toBe(false);
    expect(isOnSessionRoster(stopped('unpaid'), 'hua', at(['hua']))).toBe(false);
    // 退班當天「不上了」：那個時刻之後的補課沒有他
    const leaving = { effectiveTo: D, lastDayUntil: '18:00' };
    expect(on(leaving, { startTime: '17:00' })).toBe(true);
    expect(on(leaving, { startTime: '18:00' })).toBe(false);
  });

  it('點名名單三態：停權中也要在補課名單上才列', () => {
    const state = (r: EnrollmentRange, attendeeIds: string[] | null) =>
      rosterStateOf([r], 'hua', at(attendeeIds));
    expect(state(stopped('suspended'), ['hua'])).toBe('suspended');
    expect(state(stopped('suspended'), ['ming'])).toBeUndefined();
    expect(state(stopped('suspended'), null)).toBe('suspended');
    expect(state(range(), ['hua'])).toBeNull();
    expect(state(range(), ['ming'])).toBeUndefined();
    expect(state(range(), [])).toBeUndefined();
  });

  it('人數用對到的人算，不是名單長度', () => {
    const rows = ['hua', 'ming'].map((studentId) => ({ ...range(), studentId }));
    expect(countEnrolledOn(rows, 'c1', at(['hua', 'deleted']))).toBe(1);
    expect(countEnrolledOn(rows, 'c1', at([]))).toBe(0);
    expect(countEnrolledOn(rows, 'c1', at(null))).toBe(2);
  });

  it('只看那天的：任何一堂有他就算；那天沒課的照報名日期', () => {
    const day = (lists: Array<string[] | null>) => isOnDayRoster(range(), 'ming', D, lists);
    expect(day([['hua']])).toBe(false);
    expect(day([['hua'], null])).toBe(true);
    expect(day([['hua'], ['ming']])).toBe(true);
    expect(day([])).toBe(true);
    expect(isOnDayRoster(range({ effectiveTo: '2027-01-15' }), 'ming', D, [null])).toBe(false);
  });
});

describe('停著的時間（R47，#3402）', () => {
  const at = (date: string, time: string) => `${date}T${time}:00+08:00`;
  const range = (...pauses: EnrollmentPause[]) => ({
    ...enrollment('c1', '2026-01-01', null),
    pauses,
  });
  /** 3/10 14:00 停權、3/20 14:00 恢復 */
  const suspended = range({
    kind: 'suspended',
    from: at('2026-03-10', '14:00'),
    to: at('2026-03-20', '14:00'),
  });
  const morning = { startTime: '10:00', endTime: '12:00' };
  const evening = { startTime: '19:00', endTime: '21:00' };
  /** 停權、恢復那一刻正在上 */
  const during = { startTime: '13:00', endTime: '15:00' };

  it.each([
    ['停權當天，早上上完的照算', '2026-03-10', morning, null],
    ['停權當天，還沒下課的算停', '2026-03-10', during, 'suspended'],
    ['停權當天，晚上算停', '2026-03-10', evening, 'suspended'],
    ['中間整天', '2026-03-15', morning, 'suspended'],
    ['恢復當天，早上上完的仍停', '2026-03-20', morning, 'suspended'],
    ['恢復當天，還沒下課的開始算', '2026-03-20', during, null],
    ['恢復當天，晚上開始算', '2026-03-20', evening, null],
    ['沒有下課時間的算到那天結束', '2026-03-10', { startTime: null, endTime: null }, 'suspended'],
    ['只問停權那天', '2026-03-10', undefined, 'suspended'],
    ['只問恢復那天', '2026-03-20', undefined, null],
  ] as const)('%s', (_name, date, slot, expected) => {
    expect(pauseOn(suspended, date, slot)).toBe(expected);
    expect(isEnrolledOn(suspended, date, slot)).toBe(expected === null);
  });

  it('繳費前：從報名開始到繳費那一刻；只問那天的照算在班（考試、聯絡簿）', () => {
    const paid = range({ kind: 'unpaid', from: null, to: at('2026-03-10', '14:00') });
    expect(pauseOn(paid, '2026-02-01', evening)).toBe('unpaid');
    expect(pauseOn(paid, '2026-03-10', morning)).toBe('unpaid');
    expect(pauseOn(paid, '2026-03-10', evening)).toBeNull();
    expect(isEnrolledOn(paid, '2026-02-01')).toBe(true);
  });

  it('還沒繳費的沒有起訖可記，整段都是繳費前；沒停過的是空的', () => {
    const row = (status: string) =>
      toEnrollmentRange({
        status,
        effective_from: '2026-01-01',
        effective_to: null,
        last_day_until: null,
        enrollment_pauses: [],
        enrollment_end_snapshots: null,
        own_class: null,
        enrollment_withdrawal_plans: [],
      });
    expect(pauseOn(row('pending_payment'), '2099-01-01', evening)).toBe('unpaid');
    expect(row('active').pauses).toEqual([]);
  });

  it('名單三態：正常、停著、不在名單；兩筆報名有一筆沒停就是正常', () => {
    const on = (date: string) => ({ ...evening, date, attendeeIds: null });
    const later = { ...range(), effectiveFrom: '2026-03-15' };
    expect(rosterStateOf([suspended], 's1', on('2026-03-09'))).toBeNull();
    expect(rosterStateOf([suspended], 's1', on('2026-03-12'))).toBe('suspended');
    expect(rosterStateOf([suspended], 's1', on('2025-12-31'))).toBeUndefined();
    expect(rosterStateOf([suspended, later], 's1', on('2026-03-12'))).toBe('suspended');
    expect(rosterStateOf([suspended, later], 's1', on('2026-03-16'))).toBeNull();
  });
});

describe('tallyAttendance', () => {
  it('依 event 分組計數', () => {
    const tally = tallyAttendance([
      { eventId: 'e1', status: 'present' },
      { eventId: 'e1', status: 'present' },
      { eventId: 'e1', status: 'absent' },
      { eventId: 'e2', status: 'on_leave' },
    ]);

    expect(tally.get('e1')).toEqual({ presentCount: 2, onLeaveCount: 0, absentCount: 1 });
    expect(tally.get('e2')).toEqual({ presentCount: 0, onLeaveCount: 1, absentCount: 0 });
  });

  // 沒有出勤記錄的 event 不會出現在 map 裡 —— 呼叫端要自己給零值
  it('沒有記錄的 event 不在結果裡', () => {
    expect(tallyAttendance([]).get('e1')).toBeUndefined();
  });

  // 狀態只有三種（present / absent / on_leave）。未知值不該被算進任何一欄
  it('未知狀態不計入任何一欄', () => {
    const tally = tallyAttendance([{ eventId: 'e1', status: 'late' }]);

    expect(tally.get('e1')).toEqual({ presentCount: 0, onLeaveCount: 0, absentCount: 0 });
  });
});

describe('isClassEnded／classEndedError（#3367）', () => {
  it('結束日過了才算；結束當天、沒有結束日都還可以', () => {
    expect(isClassEnded('2027-02-10', '2027-02-11')).toBe(true);
    expect(isClassEnded('2027-02-10', '2027-02-10')).toBe(false);
    expect(isClassEnded(null, '2027-02-11')).toBe(false);
  });

  it('訊息寫出哪天結束', () => {
    expect(classEndedError('2027-02-10', '2027-02-11')).toEqual({
      error: '這班 2/10 已結束',
      code: 'CLASS_ENDED',
    });
  });

  it('還沒結束的班：開始日最晚到結束當天，超過講的是開始日（#3392）', () => {
    expect(isPastClassEnd('2027-02-10', '2027-02-10', '2027-02-01')).toBe(false);
    expect(isPastClassEnd('2027-02-10', '2027-02-11', '2027-02-01')).toBe(true);
    expect(isPastClassEnd(null, '2027-02-11', '2027-02-01')).toBe(false);
    // 開始日往前補也救不了已結束的班
    expect(isPastClassEnd('2027-02-10', '2027-02-01', '2027-02-11')).toBe(true);
    expect(classEndedError('2027-02-10', '2027-02-10')).toEqual({
      error: '這班 2/10 結束，開始日不能晚於 2/10',
      code: 'ENROLLMENT_AFTER_CLASS_END',
    });
  });
});

describe('isListedWithMakeups —— 聯絡簿那天算不算他（#3471、#3535）', () => {
  const D = '2027-01-16';
  const span = (pausedAt: string | null) => ({
    effectiveFrom: '2027-01-01',
    effectiveTo: null,
    lastDayUntil: null,
    pauses: pausedAt ? [{ kind: 'suspended' as const, from: pausedAt, to: null }] : [],
    classEnd: null,
  });
  const ask = (pausedAt: string | null, lessons: Array<[string, string[] | null]>) =>
    isListedWithMakeups(
      span(pausedAt),
      'ming',
      'c',
      D,
      new Map([
        [
          `c|${D}`,
          lessons.map(([endTime, attendeeIds]) => ({ startTime: null, endTime, attendeeIds })),
        ],
      ]),
      lessons.map(([, ids]) => ids),
    );

  it('那天只有別人的補課不算；有平常課、有排他、或那天沒課都算', () => {
    expect(ask(null, [['10:00', ['hua']]])).toBe(false);
    expect(
      ask(null, [
        ['10:00', ['hua']],
        ['20:00', null],
      ]),
    ).toBe(true);
    expect(ask(null, [['10:00', ['ming']]])).toBe(true);
    expect(ask(null, [])).toBe(true);
  });

  it('中午停權：早上那堂是別人的補課不算上過，是他的才算', () => {
    const noon = `${D}T12:00:00+08:00`;
    expect(
      ask(noon, [
        ['10:00', ['hua']],
        ['20:00', null],
      ]),
    ).toBe(false);
    expect(
      ask(noon, [
        ['10:00', ['ming']],
        ['20:00', null],
      ]),
    ).toBe(true);
  });
});
