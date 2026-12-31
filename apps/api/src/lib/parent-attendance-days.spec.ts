import { describe, expect, it } from 'vitest';
import { modesWithDaily } from '../test-utils/card-periods';

import {
  buildAttendanceDays,
  markNoCardData,
  monthlyAbsent,
  type AttendanceDayRow,
  type DaysEnrollment,
  type DaysRecord,
  type DaysSession,
} from './parent-attendance-days';

const C1 = 'class-1';
const CAMPUS_A = 'campus-a';
const CAMPUS_B = 'campus-b';

const enrollment = (over: Partial<DaysEnrollment> = {}): DaysEnrollment => ({
  classId: C1,
  status: 'active',
  effectiveFrom: '2026-01-01',
  effectiveTo: null,
  pauses: [],
  classEnd: null,
  ...over,
});

const session = (id: string, date: string, over: Partial<DaysSession> = {}): DaysSession => ({
  sessionId: id,
  eventId: `ev-${id}`,
  classId: C1,
  date,
  startTime: '17:00',
  endTime: '18:30',
  status: 'scheduled',
  className: '國三數學',
  campusId: CAMPUS_A,
  campusName: '文山',
  teacherName: '王老師',
  classroomName: 'A 教室',
  ...over,
});

const record = (
  id: string,
  eventId: string,
  date: string,
  over: Partial<DaysRecord> = {},
): DaysRecord => ({
  id,
  eventId,
  status: 'present',
  note: null,
  date,
  startTime: '17:00',
  endTime: '18:30',
  sessionId: null,
  sessionStatus: null,
  className: null,
  campusId: CAMPUS_A,
  campusName: '文山',
  ...over,
});

const base = {
  dateFrom: '2026-10-13',
  dateTo: '2026-10-22',
  studentId: 'kid',
  enrollments: [enrollment()],
  sessions: [] as DaysSession[],
  trialSessionIds: new Set<string>(),
  records: [] as DaysRecord[],
  leaves: [],
  modes: modesWithDaily(),
  now: { date: '2026-10-22', time: '20:00' },
};

/** 10/18 18:00 停權 */
const SUSPENDED = enrollment({
  status: 'suspended',
  pauses: [{ kind: 'suspended', from: '2026-10-18T18:00:00+08:00', to: null }],
});
const UNPAID = enrollment({
  status: 'pending_payment',
  pauses: [{ kind: 'unpaid', from: null, to: null }],
});

describe('哪些堂列、停著的怎麼寫（裁定 1；R47，#3402）', () => {
  const derivedOn = (e: DaysEnrollment, ...dates: string[]) =>
    buildAttendanceDays({
      ...base,
      dateTo: '2026-10-31',
      modes: modesWithDaily(CAMPUS_A),
      enrollments: [e],
      sessions: dates.map((d) => session(d, d)),
    }).map((r) => [r.id.slice(-2), r.derived]);

  it('在學看生效區間；退班當天還算、之後不列；作廢不列', () => {
    expect(derivedOn(enrollment({ effectiveFrom: '2026-10-21' }), '2026-10-20')).toEqual([]);
    const left = enrollment({ status: 'withdrawal', effectiveTo: '2026-10-18' });
    expect(derivedOn(left, '2026-10-18', '2026-10-19')).toEqual([['18', 'no_checkin']]);
    expect(derivedOn(enrollment({ status: 'void' }), '2026-10-20')).toEqual([]);
  });

  it('停權：之前沒到的照寫沒到，停權期間寫停權；還沒上完的不列', () => {
    expect(derivedOn(SUSPENDED, '2026-10-17', '2026-10-18', '2026-10-20', '2026-10-25')).toEqual([
      ['20', 'suspended'],
      ['18', 'suspended'],
      ['17', 'no_checkin'],
    ]);
  });

  it('待繳費：上完的寫繳費前，還沒上完的不列', () => {
    expect(derivedOn(UNPAID, '2026-10-20', '2026-10-25')).toEqual([['20', 'unpaid']]);
  });

  it('停著的不算本月缺席；行政補登有來的照紀錄', () => {
    const rows = buildAttendanceDays({
      ...base,
      modes: modesWithDaily(CAMPUS_A),
      enrollments: [SUSPENDED],
      sessions: [session('s1', '2026-10-19'), session('s2', '2026-10-20')],
      records: [record('r1', 'ev-s2', '2026-10-20')],
    });
    expect(rows).toMatchObject([
      { derived: null, status: 'present' },
      { derived: 'suspended', status: null },
    ]);
    expect(monthlyAbsent(rows, '2026-10-01', '2026-10-22', '20:00')).toBe(0);
  });
});

describe('停之前就寫好的紀錄（#3402）', () => {
  it('停權期間的缺席、請假寫停權，不算本月缺席；還沒上完的不列；停權前的照紀錄', () => {
    const rows = buildAttendanceDays({
      ...base,
      dateTo: '2026-10-25',
      enrollments: [SUSPENDED],
      sessions: ['17', '19', '20', '24'].map((d) => session(d, `2026-10-${d}`)),
      records: [
        record('r1', 'ev-17', '2026-10-17', { status: 'absent' }),
        record('r2', 'ev-19', '2026-10-19', { status: 'absent' }),
        record('r3', 'ev-20', '2026-10-20', { status: 'on_leave' }),
        record('r4', 'ev-24', '2026-10-24', { status: 'on_leave' }),
      ],
    });
    expect(rows.map((r) => [r.sessionId, r.status, r.derived])).toEqual([
      ['20', null, 'suspended'],
      ['19', null, 'suspended'],
      ['17', 'absent', null],
    ]);
    expect(monthlyAbsent(rows, '2026-10-01', '2026-10-22', '20:00')).toBe(1);
  });
});

describe('buildAttendanceDays —— 課堂為來源、左接出勤', () => {
  it('沒點名的堂也列出來，status 是 null（不是缺席）', () => {
    const rows = buildAttendanceDays({ ...base, sessions: [session('s1', '2026-10-20')] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 's1', status: null, derived: null, teacherName: '王老師' });
  });

  // #3230：沒報名也列；在籍又試聽同一堂照在籍算
  it('試聽的堂：沒報名也列、標 trial；日到班沒紀錄是 unconfirmed（有假單也不推請假），在籍的照舊', () => {
    const input = {
      ...base,
      sessions: [session('s1', '2026-10-20')],
      trialSessionIds: new Set(['s1']),
      modes: modesWithDaily(session('s1', '2026-10-20').campusId!),
    };
    const leaves = [
      {
        window: {
          startDate: '2026-10-20',
          endDate: '2026-10-20',
          startTime: null,
          endTime: null,
          boundSessions: [],
        },
        submittedByRole: 'parent',
        reason: '感冒',
      },
    ];
    const trialOnly = buildAttendanceDays({ ...input, enrollments: [], leaves });
    expect(trialOnly).toMatchObject([
      { id: 's1', trial: true, status: null, derived: 'unconfirmed' },
    ]);
    expect(monthlyAbsent(trialOnly, '2026-10-01', '2026-10-22', '23:00')).toBe(0);
    // 整間分校沒人刷卡（#3281）也一樣是未確認，不寫「沒有刷卡資料」
    expect(markNoCardData(trialOnly, () => false)).toEqual(trialOnly);
    const perSession = buildAttendanceDays({
      ...input,
      enrollments: [],
      modes: modesWithDaily(),
    });
    expect(perSession).toMatchObject([{ trial: true, derived: null }]);
    expect(buildAttendanceDays(input)).toMatchObject([{ trial: false, derived: 'no_checkin' }]);
  });

  it('有紀錄的堂帶紀錄的狀態與備註', () => {
    const rows = buildAttendanceDays({
      ...base,
      sessions: [session('s1', '2026-10-20')],
      records: [record('r1', 'ev-s1', '2026-10-20', { status: 'absent', note: '發燒' })],
    });
    expect(rows[0]).toMatchObject({ status: 'absent', note: '發燒' });
  });

  it('停課的堂照列（家長最需要知道這堂不上了），不做任何推導', () => {
    const rows = buildAttendanceDays({
      ...base,
      sessions: [session('s1', '2026-10-20', { status: 'cancelled', eventId: null })],
      modes: modesWithDaily(CAMPUS_A),
    });
    expect(rows[0]).toMatchObject({ sessionStatus: 'cancelled', status: null, derived: null });
  });

  it('不在籍又沒紀錄的堂不列（例如退班之後）', () => {
    const rows = buildAttendanceDays({
      ...base,
      enrollments: [enrollment({ status: 'withdrawal', effectiveTo: '2026-10-17' })],
      sessions: [session('s1', '2026-10-17'), session('s2', '2026-10-20')],
    });
    expect(rows.map((r) => r.id)).toEqual(['s1']);
  });

  it('不在籍但有紀錄 → 照列（判準錯了只會多列，不會吃掉紀錄）', () => {
    const rows = buildAttendanceDays({
      ...base,
      enrollments: [enrollment({ status: 'void' })],
      sessions: [session('s1', '2026-10-20')],
      records: [record('r1', 'ev-s1', '2026-10-20')],
    });
    expect(rows.map((r) => r.status)).toEqual(['present']);
  });

  it('裁定 2：沒紀錄但有假單蓋到 → derived=leave，帶誰登記；補習班登記的不帶原因', () => {
    const leave = (role: string) => ({
      window: {
        startDate: '2026-10-20',
        endDate: '2026-10-20',
        startTime: null,
        endTime: null,
        boundSessions: [],
      },
      submittedByRole: role,
      reason: '家裡有事',
    });
    const byParent = buildAttendanceDays({
      ...base,
      sessions: [session('s1', '2026-10-20')],
      leaves: [leave('parent')],
    });
    expect(byParent[0]).toMatchObject({
      status: null,
      derived: 'leave',
      leaveSubmittedBy: 'parent',
      leaveReason: '家裡有事',
    });
    const bySchool = buildAttendanceDays({
      ...base,
      sessions: [session('s1', '2026-10-20')],
      leaves: [leave('admin')],
    });
    expect(bySchool[0]).toMatchObject({ leaveSubmittedBy: 'school', leaveReason: null });
  });

  // R8、R1（#3227）：日到班沒有紀錄＝沒到，不看卡；隨堂分校沒點名照舊不推導（§6）
  it('沒紀錄也沒請假：日到班分校 → no_checkin；隨堂分校 → 不推導', () => {
    const derivedAt = (campusId: string) =>
      buildAttendanceDays({
        ...base,
        sessions: [session('s1', '2026-10-20')],
        modes: modesWithDaily(campusId),
      })[0]!.derived;
    expect(derivedAt(CAMPUS_A)).toBe('no_checkin');
    expect(derivedAt(CAMPUS_B)).toBeNull();
  });

  it('#2863 本月缺席照堂算：點名缺席＋日到班上完沒紀錄；隨堂沒點名、還沒下課、停課、上個月都不算', () => {
    const row = (over: Partial<AttendanceDayRow>) =>
      ({
        eventDate: '2026-12-07',
        endTime: '18:00',
        sessionStatus: 'scheduled',
        status: null,
        derived: null,
        ...over,
      }) as AttendanceDayRow;
    const rows = [
      row({ status: 'absent' }),
      row({ derived: 'no_checkin' }),
      row({ derived: null }), // 隨堂沒點名
      row({ eventDate: '2026-12-08', endTime: '20:00', derived: 'no_checkin' }), // 今天還沒下課
      row({ derived: 'no_checkin', sessionStatus: 'cancelled' }),
      row({ eventDate: '2026-11-30', status: 'absent' }),
    ];
    expect(monthlyAbsent(rows, '2026-12-01', '2026-12-08', '19:00')).toBe(2);
    expect(monthlyAbsent(rows, '2026-12-01', '2026-12-08', '20:00')).toBe(3);
  });

  it('有紀錄就不推導（推導只補「沒有紀錄」）', () => {
    const rows = buildAttendanceDays({
      ...base,
      sessions: [session('s1', '2026-10-20')],
      records: [record('r1', 'ev-s1', '2026-10-20', { status: 'absent' })],
      modes: modesWithDaily(CAMPUS_A),
    });
    expect(rows[0]).toMatchObject({ status: 'absent', derived: null });
  });

  it('新到舊；同一天照開始時間', () => {
    const rows = buildAttendanceDays({
      ...base,
      sessions: [
        session('a', '2026-10-19', { startTime: '09:00' }),
        session('b', '2026-10-20', { startTime: '19:00' }),
        session('c', '2026-10-20', { startTime: '17:00' }),
      ],
    });
    expect(rows.map((r) => r.id)).toEqual(['c', 'b', 'a']);
  });
});

/** 審核席 #1818 二讀存活的突變（L6、L9、L16、L20 與 event 一對多），一條一條釘住 */
describe('審核席補強', () => {
  const coveringLeave = (role = 'parent') => ({
    window: {
      startDate: '2026-10-20',
      endDate: '2026-10-20',
      startTime: null,
      endTime: null,
      boundSessions: [],
    },
    submittedByRole: role,
    reason: '看醫生',
  });

  it('L6：在籍要比對班級 —— A 班已退班、B 班在籍，A 班退班後的堂不列', () => {
    const rows = buildAttendanceDays({
      ...base,
      enrollments: [
        enrollment({ classId: 'class-a', status: 'withdrawal', effectiveTo: '2026-10-15' }),
        enrollment({ classId: 'class-b' }),
      ],
      sessions: [
        session('a-after', '2026-10-20', { classId: 'class-a' }),
        session('b', '2026-10-20', { classId: 'class-b' }),
      ],
    });
    expect(rows.map((r) => r.id)).toEqual(['b']);
  });

  it('L9：有紀錄但不是請假（出席）→ 不帶假單來源與原因', () => {
    const rows = buildAttendanceDays({
      ...base,
      sessions: [session('s1', '2026-10-20')],
      records: [record('r1', 'ev-s1', '2026-10-20', { status: 'present' })],
      leaves: [coveringLeave()],
    });
    expect(rows[0]).toMatchObject({ status: 'present', leaveSubmittedBy: null, leaveReason: null });
  });

  it('L16：併回的列有 sessionId 時用它當 id（跟課堂列同一種鍵）', () => {
    const rows = buildAttendanceDays({
      ...base,
      records: [record('r1', 'ev-x', '2026-10-20', { sessionId: 'sess-x' })],
    });
    expect(rows[0]!.id).toBe('sess-x');
  });

  it('L20：併回的請假紀錄也找假單，帶出請假來源與原因', () => {
    const rows = buildAttendanceDays({
      ...base,
      records: [record('r1', 'ev-x', '2026-10-20', { status: 'on_leave', sessionId: null })],
      leaves: [coveringLeave()],
    });
    expect(rows[0]).toMatchObject({ leaveSubmittedBy: 'parent', leaveReason: '看醫生' });
  });

  it('兩堂掛同一個 event（event_id 沒有唯一約束）→ 那筆紀錄只出現一次', () => {
    const rows = buildAttendanceDays({
      ...base,
      sessions: [
        session('s1', '2026-10-20', { eventId: 'ev-shared' }),
        session('s2', '2026-10-20', { eventId: 'ev-shared', startTime: '19:00' }),
      ],
      records: [record('r1', 'ev-shared', '2026-10-20', { status: 'absent' })],
    });
    expect(rows.filter((r) => r.status === 'absent')).toHaveLength(1);
  });
});

/** 設計稿 §6 的兩條不變式 —— 用日期窗重建列表的陷阱就是「窗外的資料整筆消失」 */
describe('不變式', () => {
  const sessions = [
    session('s1', '2026-10-13'),
    session('s2', '2026-10-20', { eventId: 'ev-s2' }),
    session('s3', '2026-10-22'),
    // 窗外的課堂（呼叫端多撈了）
    session('out', '2026-10-25'),
  ];
  const records = [
    record('r1', 'ev-s2', '2026-10-20'),
    // 非課堂事件
    record('r2', 'ev-mock', '2026-10-21', { sessionId: null, sessionStatus: null }),
    // 課堂查詢收不到（班不在報名清單裡）但有紀錄
    record('r3', 'ev-other', '2026-10-15', { sessionId: 'other', sessionStatus: 'completed' }),
    // 窗外的紀錄
    record('r4', 'ev-old', '2026-10-01'),
  ];
  const rows = buildAttendanceDays({ ...base, sessions, records });

  it('每一列都落在窗內', () => {
    expect(rows.every((r) => r.eventDate >= base.dateFrom && r.eventDate <= base.dateTo)).toBe(
      true,
    );
  });

  it('窗內每筆出勤紀錄恰好出現一次（課堂收到的、非課堂的、課堂收不到的都在）', () => {
    const inWindow = records.filter((r) => r.date >= base.dateFrom && r.date <= base.dateTo);
    for (const r of inWindow) {
      const hits = rows.filter((row) => row.eventId === r.eventId && row.status === r.status);
      expect(hits, r.id).toHaveLength(1);
    }
  });

  it('列的 id 不重複（前端拿它當 track key）', () => {
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  });
});
