import { describe, expect, it, vi } from 'vitest';

import {
  classifyToday,
  DAILY_ATTENDANCE_SQL,
  loadDailyAttendance,
  type TodaySession,
} from './today-attendance';

/**
 * 日到班「今天該有誰、誰到了、誰請假」（#1314 SL1）。原料走一支 pg SQL（#1595 P2 ①）；判準在 JS。
 *
 * - **到了沒看出勤紀錄**（`present`），卡只給時刻（#3227）
 * - **讀取失敗要失敗，不能當成空的**（#1928）：在籍空＝今天沒人該來、打卡空＝全部「該到沒到」、
 *   請假空＝請假的學生顯示成「該到沒到」。SQL 拋錯或結果形狀不對一律丟例外（呼叫端回 500）
 * - 範圍只吃參數：分校、班（老師）照呼叫端給的傳進去；SQL 的語意（org、停課、生效區間）由
 *   `contract/workbench-today-sql.contract.ts`、`contract/today-attendance.contract.ts` 對真 DB 驗
 */

const DATE = '2026-06-01';
const SESSIONS: TodaySession[] = [
  {
    classId: 'class-1',
    className: 'A 班',
    startTime: '16:00',
    campusId: 'campus-1',
    campusName: '總校',
    status: 'scheduled',
  },
];

const leave = (studentId: string, extra: Record<string, unknown> = {}) => ({
  student_id: studentId,
  submitted_by_role: 'parent',
  reason: '感冒',
  start_date: DATE,
  end_date: DATE,
  start_time: null,
  end_time: null,
  leave_request_sessions: [],
  ...extra,
});

const RAW = {
  enrollments: [
    {
      id: 'en-1',
      student_id: 'stu-1',
      class_id: 'class-1',
      students: { name: '小明', grade: 'J1' },
    },
    {
      id: 'en-2',
      student_id: 'stu-2',
      class_id: 'class-1',
      students: { name: '小華', grade: 'J1' },
    },
  ],
  trials: [] as unknown[],
  checkins: [{ id: 'ck-1', student_id: 'stu-1', checked_in_at: '2026-06-01T08:00:00+00:00' }],
  present: ['stu-1'],
  leaves: [leave('stu-2')],
};

const poolReturning = (result: unknown) => ({
  query: vi.fn().mockResolvedValue({ rows: [{ result }] }),
});
const NO_SCOPE = { campusIds: null, classIds: null };

describe('loadDailyAttendance', () => {
  it('應到、到了、請假各自讀到', async () => {
    const res = await loadDailyAttendance(poolReturning(RAW), 'org-1', DATE, SESSIONS, NO_SCOPE);
    expect(res.expected.map((s) => s.studentId).sort()).toEqual(['stu-1', 'stu-2']);
    expect(res.expected[0]).toMatchObject({
      campusName: '總校',
      firstSession: { startTime: '16:00', className: 'A 班' },
    });
    expect(res.arrived).toEqual([
      { studentId: 'stu-1', checkedInAt: '2026-06-01T08:00:00+00:00', checkinId: 'ck-1' },
    ]);
    expect(res.onLeave.map((l) => l.studentId)).toEqual(['stu-2']);
  });

  it.each([
    [false, true],
    [true, false],
  ])('同一人兩筆報名、只有一間分校還要用卡：哪筆在前面都標（#3492）', async (first, second) => {
    const [ming] = RAW.enrollments;
    const raw = {
      ...RAW,
      enrollments: [
        { ...ming, needs_card: first },
        { ...ming, id: 'en-9', needs_card: second },
      ],
    };
    const res = await loadDailyAttendance(poolReturning(raw), 'org-1', DATE, SESSIONS, NO_SCOPE);
    expect(res.expected.map((e) => e.needsCard)).toEqual([true]);
  });

  it('還沒有卡的標出來；試聽那筆不影響、只試聽的不標（#3492）', async () => {
    const [ming, hua] = RAW.enrollments;
    const trial = (student_id: string) => ({
      student_id,
      class_id: 'class-1',
      start_time: '16:00',
      students: { name: student_id, grade: 'J1' },
    });
    const raw = {
      ...RAW,
      enrollments: [
        { ...ming, needs_card: true },
        { ...hua, needs_card: false },
      ],
      trials: [trial('stu-1'), trial('stu-3')],
    };
    const res = await loadDailyAttendance(poolReturning(raw), 'org-1', DATE, SESSIONS, NO_SCOPE);
    expect(Object.fromEntries(res.expected.map((e) => [e.studentId, e.needsCard]))).toEqual({
      'stu-1': true,
      'stu-2': false,
      'stu-3': false,
    });
  });

  it('請了假卻刷卡：仍算請假，帶幾點到班；沒刷卡是 null（#3256）', async () => {
    const raw = { ...RAW, present: [], leaves: [leave('stu-1'), leave('stu-2')] };
    const res = await loadDailyAttendance(poolReturning(raw), 'org-1', DATE, SESSIONS, NO_SCOPE);
    expect(res.arrived).toEqual([]);
    expect(res.onLeave.map((l) => [l.studentId, l.checkedInAt])).toEqual([
      ['stu-1', '2026-06-01T08:00:00+00:00'],
      ['stu-2', null],
    ]);
  });

  it.each([
    ['早到晚', ['16:00', '19:00']],
    ['晚到早', ['19:00', '16:00']],
  ])(
    '同一班一天兩堂（傳入順序%s）：第一堂是早的那堂，它開始了沒到就是 missing（#3332）',
    async (_label, times) => {
      const res = await loadDailyAttendance(
        poolReturning({ ...RAW, present: [], leaves: [] }),
        'org-1',
        DATE,
        times.map((startTime) => ({ ...SESSIONS[0]!, startTime })),
        NO_SCOPE,
      );
      expect(res.expected[0]!.firstSession?.startTime).toBe('16:00');
      const at = classifyToday(res, DATE, new Date(`${DATE}T17:00:00+08:00`));
      expect(at.get('stu-1')?.state).toBe('missing');
    },
  );

  // #3230：試聽生列進應到；課開始了沒人確認 → 未確認，不是該到沒到。試聽不能請假
  it('試聽生標 trial、沒到是 unconfirmed；同時有報名的照在籍算；試聽生的假單不算', async () => {
    const trial = (id: string) => ({
      student_id: id,
      class_id: 'class-1',
      start_time: '16:00',
      students: { name: id, grade: null },
    });
    const raw = {
      ...RAW,
      trials: [trial('stu-t'), trial('stu-1')],
      present: [],
      leaves: [leave('stu-t')],
    };
    const res = await loadDailyAttendance(poolReturning(raw), 'org-1', DATE, SESSIONS, NO_SCOPE);
    expect(Object.fromEntries(res.expected.map((s) => [s.studentId, s.trial]))).toEqual({
      'stu-1': false,
      'stu-2': false,
      'stu-t': true,
    });
    expect(res.onLeave).toEqual([]);
    const at = (time: string) => classifyToday(res, DATE, new Date(`${DATE}T${time}:00+08:00`));
    expect(at('15:00').get('stu-t')?.state).toBe('not_yet');
    expect(at('18:00').get('stu-t')?.state).toBe('unconfirmed');
    expect(at('18:00').get('stu-1')?.state).toBe('missing');
  });

  it('有卡但不在應到名單上的人（報名已刪、今天沒課）不列進「到了」（#3211）', async () => {
    const raw = {
      ...RAW,
      checkins: [
        ...RAW.checkins,
        { id: 'ck-x', student_id: 'stu-x', checked_in_at: '2026-06-01T07:00:00+00:00' },
      ],
      present: ['stu-1', 'stu-x'],
    };
    const res = await loadDailyAttendance(poolReturning(raw), 'org-1', DATE, SESSIONS, NO_SCOPE);
    expect(res.arrived.map((a) => a.studentId)).toEqual(['stu-1']);
  });

  // R1：紀錄是事實、卡是到班時刻。人改成缺席（沒有出席紀錄）就不算到，即使有卡
  it('有卡但沒有一堂記出席（被改成缺席）→ 不列進「到了」（#3227）', async () => {
    const raw = { ...RAW, present: [] };
    const res = await loadDailyAttendance(poolReturning(raw), 'org-1', DATE, SESSIONS, NO_SCOPE);
    expect(res.arrived).toEqual([]);
    const statuses = classifyToday(res, DATE, new Date(`${DATE}T18:00:00+08:00`));
    expect(statuses.get('stu-1')).toMatchObject({ state: 'missing', arrivedAt: null });
  });

  it('沒有卡、紀錄寫出席（人工記的）→ 到了，時刻與卡號是 null（#3227）', async () => {
    const raw = { ...RAW, checkins: [] };
    const res = await loadDailyAttendance(poolReturning(raw), 'org-1', DATE, SESSIONS, NO_SCOPE);
    expect(res.arrived).toEqual([{ studentId: 'stu-1', checkedInAt: null, checkinId: null }]);
    expect(classifyToday(res, DATE).get('stu-1')).toMatchObject({
      state: 'arrived',
      arrivedAt: null,
    });
  });

  // 一人一校一天一筆（12-06）：時刻取蓋得到他今天某一堂的卡（同 checkinCoversSession），一人一列取最早
  it.each([
    ['別校的卡 → 不拿它的時刻', [{ id: 'ck-a', campus_id: 'campus-9' }], null],
    ['這一校的卡 → 拿它的時刻', [{ id: 'ck-b', campus_id: 'campus-1' }], 'ck-b'],
    ['不限分校的卡（NULL）→ 拿它的時刻', [{ id: 'ck-n', campus_id: null }], 'ck-n'],
    [
      '別校一張＋這一校一張 → 拿這一校那張',
      [
        { id: 'ck-a', campus_id: 'campus-9' },
        { id: 'ck-b', campus_id: 'campus-1' },
      ],
      'ck-b',
    ],
  ])('%s', async (_label, cards, expected) => {
    const raw = {
      ...RAW,
      checkins: cards.map((card) => ({
        ...card,
        student_id: 'stu-1',
        checked_in_at: '2026-06-01T08:00:00+00:00',
      })),
    };
    const res = await loadDailyAttendance(poolReturning(raw), 'org-1', DATE, SESSIONS, NO_SCOPE);
    expect(res.arrived.map((a) => a.checkinId)).toEqual([expected]);
  });

  // 審核席 T2：兩張都蓋得到 → 一人一列，取 SQL 排在前面（最早）那張
  it('兩張都蓋得到（不限分校＋本校）→ 一人一列，取最早那張', async () => {
    const raw = {
      ...RAW,
      checkins: [
        { id: 'ck-n', campus_id: null, checked_in_at: '2026-06-01T08:00:00+00:00' },
        { id: 'ck-b', campus_id: 'campus-1', checked_in_at: '2026-06-01T09:00:00+00:00' },
      ].map((card) => ({ ...card, student_id: 'stu-1' })),
    };
    const res = await loadDailyAttendance(poolReturning(raw), 'org-1', DATE, SESSIONS, NO_SCOPE);
    expect(res.arrived).toEqual([
      { studentId: 'stu-1', checkedInAt: '2026-06-01T08:00:00+00:00', checkinId: 'ck-n' },
    ]);
  });

  it('SQL 依打卡時間排序、帶分校', () => {
    expect(DAILY_ATTENDANCE_SQL).toContain("'campus_id', dc.campus_id");
    expect(DAILY_ATTENDANCE_SQL).toContain('order by dc.checked_in_at, dc.id');
  });

  it('一支 SQL：org、日期、分校、班照呼叫端給的傳（null＝不篩，空陣列照樣傳 → 零筆）', async () => {
    const pool = poolReturning(RAW);
    await loadDailyAttendance(pool, 'org-1', DATE, SESSIONS, {
      campusIds: ['campus-1'],
      classIds: [],
    });
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query).toHaveBeenCalledWith(DAILY_ATTENDANCE_SQL, [
      'org-1',
      DATE,
      ['campus-1'],
      [],
    ]);
    const unscoped = poolReturning(RAW);
    await loadDailyAttendance(unscoped, 'org-1', DATE, SESSIONS, NO_SCOPE);
    expect(unscoped.query.mock.calls[0]![1]).toEqual(['org-1', DATE, null, null]);
  });

  it('今天的課全部停課 → 沒人該到，不查 DB', async () => {
    const pool = poolReturning(RAW);
    const res = await loadDailyAttendance(
      pool,
      'org-1',
      DATE,
      [{ ...SESSIONS[0]!, status: 'cancelled' }],
      NO_SCOPE,
    );
    expect(res).toEqual({ expected: [], arrived: [], onLeave: [] });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('請假：名單外的人不列；綁定堂次的假看綁的那堂是不是今天', async () => {
    const res = await loadDailyAttendance(
      poolReturning({
        ...RAW,
        leaves: [
          leave('stu-other'),
          leave('stu-1', {
            leave_request_sessions: [
              { session_id: 's-x', sessions: { session_date: '2026-06-02' } },
            ],
          }),
          leave('stu-2', {
            leave_request_sessions: [{ session_id: 's-y', sessions: { session_date: DATE } }],
          }),
        ],
      }),
      'org-1',
      DATE,
      SESSIONS,
      NO_SCOPE,
    );
    expect(res.onLeave.map((l) => l.studentId)).toEqual(['stu-2']);
  });

  it('SQL 拋錯 → 丟例外，不是當成空的', async () => {
    const pool = { query: vi.fn().mockRejectedValue(new Error('boom')) };
    await expect(loadDailyAttendance(pool, 'org-1', DATE, SESSIONS, NO_SCOPE)).rejects.toThrow();
  });

  it.each([
    ['沒有列', undefined],
    ['在籍不是陣列', { ...RAW, enrollments: null }],
    ['打卡不是陣列', { ...RAW, checkins: null }],
    ['出席紀錄不是陣列', { ...RAW, present: null }],
    ['請假不是陣列', { ...RAW, leaves: null }],
  ])('結果形狀不對（%s）→ 丟例外', async (_label, result) => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: result ? [{ result }] : [] }) };
    await expect(loadDailyAttendance(pool, 'org-1', DATE, SESSIONS, NO_SCOPE)).rejects.toThrow();
  });
});
