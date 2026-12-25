import { describe, expect, it } from 'vitest';

import {
  datesInRange,
  missingContactBookByDate,
  missingContactBookStudents,
  withClassDetails,
  type ContactBookCandidate,
  remindBlockReason,
} from './contact-book-missing';

const candidate = (studentId: string, studentName: string, classId: string, className: string) => ({
  studentId,
  studentName,
  classId,
  className,
});

/** 當日排定的課。status 不是 cancelled 就算「今天有課」 */
const session = (classId: string, status = 'scheduled') => ({ classId, status });

/** 兩個班當天都有課 —— 多數案例的預設情境 */
const bothHaveClass = [session('c1'), session('c2')];

describe('missingContactBookStudents', () => {
  it('沒寫的學生會出現在缺漏名單', () => {
    const missing = missingContactBookStudents(
      [candidate('s1', '王小明', 'c1', '國小三年級 A 班')],
      new Set(),
      bothHaveClass,
    );

    expect(missing).toHaveLength(1);
    expect(missing[0]?.studentId).toBe('s1');
    expect(missing[0]?.classes).toEqual([{ classId: 'c1', className: '國小三年級 A 班' }]);
  });

  it('寫過的學生不會出現', () => {
    expect(
      missingContactBookStudents(
        [candidate('s1', '王小明', 'c1', 'A 班')],
        new Set(['s1']),
        bothHaveClass,
      ),
    ).toEqual([]);
  });

  /**
   * **每生一列，不是每班一列。**
   *
   * `contact_book_entries` 是 `UNIQUE (student_id, entry_date)` —— 一則聯絡簿屬於學生
   * 那一天，不屬於某一班。所以同一個學生同時在兩個開了聯絡簿的班，要寫的還是**一則**；
   * 列成兩列會讓行政以為有兩件事要做，寫完一則之後還會有一列賴著不走。
   *
   * 班級是**脈絡**（要知道去哪裡找這個小孩），所以收在同一列的 classes 欄裡。
   */
  it('同一個學生跨兩個聯絡簿班級只出現一次，班級併在同一列', () => {
    const missing = missingContactBookStudents(
      [candidate('s1', '王小明', 'c1', 'A 班'), candidate('s1', '王小明', 'c2', 'B 班')],
      new Set(),
      bothHaveClass,
    );

    expect(missing).toHaveLength(1);
    expect(missing[0]?.classes).toEqual([
      { classId: 'c1', className: 'A 班' },
      { classId: 'c2', className: 'B 班' },
    ]);
  });

  it('跨兩班但寫過了 —— 一則就滿足全部，整個學生消失', () => {
    expect(
      missingContactBookStudents(
        [candidate('s1', '王小明', 'c1', 'A 班'), candidate('s1', '王小明', 'c2', 'B 班')],
        new Set(['s1']),
        bothHaveClass,
      ),
    ).toEqual([]);
  });

  it('同一個 (學生, 班級) 出現兩次不會讓班級重複', () => {
    const missing = missingContactBookStudents(
      [candidate('s1', '王小明', 'c1', 'A 班'), candidate('s1', '王小明', 'c1', 'A 班')],
      new Set(),
      bothHaveClass,
    );

    expect(missing[0]?.classes).toHaveLength(1);
  });

  // 名單是給人一個個看過去的 —— 順序不穩定的話每次重整都跳動
  it('依學生姓名排序', () => {
    const missing = missingContactBookStudents(
      [candidate('s2', '陳小華', 'c1', 'A 班'), candidate('s1', '王小明', 'c1', 'A 班')],
      new Set(),
      bothHaveClass,
    );

    expect(missing.map((row) => row.studentName)).toEqual(['王小明', '陳小華']);
  });

  it('沒有候選人就是空名單', () => {
    expect(missingContactBookStudents([], new Set(), bothHaveClass)).toEqual([]);
  });

  /**
   * **「今天該寫」綁的是「這個班今天有課」。**
   *
   * 聯絡簿跟著上課日走 —— 小孩有來才有當天那一則。不看課表的話，週末、寒暑假、
   * 或單純那天沒課，缺漏名單會是滿的，而這個端點的消費場景就是行政的當日待辦，
   * 滿名單等於整頁噪音。
   */
  it('當日沒課的班不產生缺漏', () => {
    expect(
      missingContactBookStudents([candidate('s1', '王小明', 'c1', 'A 班')], new Set(), []),
    ).toEqual([]);
  });

  // 停課那天沒有人來上課，自然也沒有那一則要寫
  it('停課不算有課', () => {
    expect(
      missingContactBookStudents([candidate('s1', '王小明', 'c1', 'A 班')], new Set(), [
        session('c1', 'cancelled'),
      ]),
    ).toEqual([]);
  });

  it('已上完的課算有課', () => {
    expect(
      missingContactBookStudents([candidate('s1', '王小明', 'c1', 'A 班')], new Set(), [
        session('c1', 'completed'),
      ]),
    ).toHaveLength(1);
  });

  // 跨兩班、只有一班今天有課 —— 還是要寫那一則，但脈絡只列有課的那班
  it('跨兩班時只列出當天有課的那一班', () => {
    const missing = missingContactBookStudents(
      [candidate('s1', '王小明', 'c1', 'A 班'), candidate('s1', '王小明', 'c2', 'B 班')],
      new Set(),
      [session('c2')],
    );

    expect(missing).toHaveLength(1);
    expect(missing[0]?.classes).toEqual([{ classId: 'c2', className: 'B 班' }]);
  });
});

describe('datesInRange', () => {
  it('includes both ends', () => {
    expect(datesInRange('2026-04-06', '2026-04-08')).toEqual([
      '2026-04-06',
      '2026-04-07',
      '2026-04-08',
    ]);
  });

  it('crosses a month boundary', () => {
    expect(datesInRange('2026-04-29', '2026-05-01')).toEqual([
      '2026-04-29',
      '2026-04-30',
      '2026-05-01',
    ]);
  });

  it('returns nothing when the range is backwards', () => {
    expect(datesInRange('2026-04-08', '2026-04-06')).toEqual([]);
  });
});

describe('missingContactBookByDate', () => {
  const candidates: ContactBookCandidate[] = [
    { studentId: 'stu-1', studentName: '王小明', classId: 'class-1', className: '數學 A' },
    { studentId: 'stu-2', studentName: '李小華', classId: 'class-1', className: '數學 A' },
  ];

  it('counts per day and keeps the days with nothing pending', () => {
    const days = missingContactBookByDate(
      candidates,
      new Map([['2026-04-07', new Set(['stu-1'])]]),
      new Map([
        ['2026-04-06', [{ classId: 'class-1', status: 'scheduled' }]],
        ['2026-04-07', [{ classId: 'class-1', status: 'scheduled' }]],
        // 04-08 沒課 —— 沒課的日子不該有待辦
      ]),
      ['2026-04-06', '2026-04-07', '2026-04-08'],
    );

    expect(days).toEqual([
      { date: '2026-04-06', missingCount: 2 },
      // stu-1 那天寫了
      { date: '2026-04-07', missingCount: 1 },
      { date: '2026-04-08', missingCount: 0 },
    ]);
  });

  it('does not let one day\u2019s entries clear another day', () => {
    const days = missingContactBookByDate(
      candidates,
      new Map([['2026-04-06', new Set(['stu-1', 'stu-2'])]]),
      new Map([
        ['2026-04-06', [{ classId: 'class-1', status: 'scheduled' }]],
        ['2026-04-07', [{ classId: 'class-1', status: 'scheduled' }]],
      ]),
      ['2026-04-06', '2026-04-07'],
    );

    expect(days).toEqual([
      { date: '2026-04-06', missingCount: 0 },
      { date: '2026-04-07', missingCount: 2 },
    ]);
  });
});

/**
 * #2080-2（A6「游佩珊 老師 · 還差 4 則／17」）：每班帶**上課老師**與**這天該寫的人數**。
 * 上課老師＝那天這班沒停課那幾堂的 `sessions.teacher_id`（代課就是代課老師，同 `/remind`；計畫席 11-02
 * 裁定，標題寫「上課老師」不寫「帶班老師」—— 系統沒有班級層級的帶班老師）。人數＝範圍內在這班的候選
 * （該寫的；已寫的也算在分母裡）
 */
describe('withClassDetails（#2080-2）', () => {
  const cand = (studentId: string, classId: string) => ({
    studentId,
    studentName: studentId,
    classId,
    className: `班${classId}`,
  });
  const candidates = [
    cand('a', 'k1'),
    cand('b', 'k1'),
    cand('c', 'k1'),
    cand('a', 'k2'),
    cand('d', 'k2'),
  ];
  const sessions = [
    { classId: 'k1', status: 'scheduled', teacherId: 't-yu' },
    { classId: 'k1', status: 'completed', teacherId: 't-lin' }, // 同一天兩堂、兩位老師
    { classId: 'k1', status: 'scheduled', teacherId: 't-yu' }, // 同一位不重複
    { classId: 'k2', status: 'cancelled', teacherId: 't-chen' }, // 停課那堂的老師不算
    { classId: 'k2', status: 'scheduled', teacherId: null }, // 還沒排老師
  ];
  const names = new Map([
    ['t-yu', '游佩珊'],
    ['t-lin', '林老師'],
    ['t-chen', '陳老師'],
  ]);

  it('每班帶上課老師（去重、排序、不含停課那堂）與這天該寫的人數', () => {
    const missing = [
      {
        studentId: 'a',
        studentName: 'a',
        classes: [
          { classId: 'k1', className: '班k1' },
          { classId: 'k2', className: '班k2' },
        ],
      },
    ];
    const [row] = withClassDetails(missing, candidates, sessions, names);
    expect(row!.classes).toEqual([
      { classId: 'k1', className: '班k1', teacherNames: ['林老師', '游佩珊'], studentCount: 3 },
      { classId: 'k2', className: '班k2', teacherNames: [], studentCount: 2 },
    ]);
  });

  it('對不到姓名的老師（不在本 org 的 staff）不列', () => {
    const missing = [
      { studentId: 'b', studentName: 'b', classes: [{ classId: 'k1', className: '班k1' }] },
    ];
    const [row] = withClassDetails(missing, candidates, sessions, new Map([['t-lin', '林老師']]));
    expect(row!.classes[0]!.teacherNames).toEqual(['林老師']);
  });
});

describe('remindBlockReason（#3309 G3-3）', () => {
  const base = {
    usesContactBook: true,
    sessions: [{ status: 'scheduled', endTime: '18:00:00' }],
    date: '2026-12-25',
    today: '2026-12-25',
    nowTime: '19:00:00',
  };

  it('上完了、用聯絡簿 → null（往下算缺誰）', () => {
    expect(remindBlockReason(base)).toBeNull();
    expect(remindBlockReason({ ...base, date: '2026-12-24', nowTime: '08:00:00' })).toBeNull();
  });

  it('不用聯絡簿最先擋', () => {
    expect(remindBlockReason({ ...base, usesContactBook: false, sessions: [] })).toBe(
      'NO_CONTACT_BOOK',
    );
  });

  it('沒有堂、或全部停課 → NO_SESSION', () => {
    expect(remindBlockReason({ ...base, sessions: [] })).toBe('NO_SESSION');
    expect(
      remindBlockReason({ ...base, sessions: [{ status: 'cancelled', endTime: '18:00:00' }] }),
    ).toBe('NO_SESSION');
  });

  it('今天最晚一堂還沒下課、沒有下課時間、或未來的日子 → NOT_FINISHED', () => {
    expect(remindBlockReason({ ...base, nowTime: '17:59:59' })).toBe('NOT_FINISHED');
    expect(
      remindBlockReason({
        ...base,
        sessions: [
          { status: 'completed', endTime: '12:00:00' },
          { status: 'scheduled', endTime: '20:00:00' },
        ],
      }),
    ).toBe('NOT_FINISHED');
    expect(remindBlockReason({ ...base, sessions: [{ status: 'scheduled', endTime: null }] })).toBe(
      'NOT_FINISHED',
    );
    expect(remindBlockReason({ ...base, date: '2026-12-26', nowTime: '23:00:00' })).toBe(
      'NOT_FINISHED',
    );
  });

  it('停課那堂的下課時間不算：別堂上完就可以提醒', () => {
    expect(
      remindBlockReason({
        ...base,
        sessions: [
          { status: 'scheduled', endTime: '18:00:00' },
          { status: 'cancelled', endTime: '21:00:00' },
        ],
      }),
    ).toBeNull();
  });
});
