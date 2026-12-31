import { describe, it, expect } from 'vitest';

import { buildAcademyExamExpectedCounts, isOnExamRoster } from './academy-exam-roster';
import { endedWithClassBefore, loadDaySlots, toDaySlots } from './session-roster';

/**
 * 分母的定義（issue #424 使用者裁定）：**考試那天在籍 ∪ 已登錄成績**。
 *
 * 期望值全部是**手數出來的人數**，不是拿 `isEnrolledOn` 再跑一次 ——
 * 用被測程式碼自己的算法算期望值，測的只是「兩份抄本一不一致」。
 */
describe('buildAcademyExamExpectedCounts', () => {
  const ACTIVE = {
    status: 'active',
    enrollment_pauses: [],
    last_day_until: null,
    enrollment_end_snapshots: null,
  };
  const exams = [{ id: 'exam-1', examDate: '2026-04-10' }];
  const examClasses = [{ exam_id: 'exam-1', class_id: 'class-1' }];
  const daySlots = toDaySlots([]);

  it('考試日還在籍就算 —— 退班日在考試之後', () => {
    const counts = buildAcademyExamExpectedCounts({
      daySlots,
      exams,
      examClasses,
      enrollments: [
        // 4/20 退班，考試是 4/10 → 他當天確實該有成績
        {
          class_id: 'class-1',
          student_id: 'stu-1',
          effective_from: '2026-01-01',
          effective_to: '2026-04-20',
          ...ACTIVE,
        },
      ],
      scores: [],
    });

    expect(counts.get('exam-1')).toBe(1);
  });

  it('停權的只算停權日之前的考試（#3310）；停權當天看當天的課（#3535）', () => {
    const lesson = (start_time: string, end_time: string) =>
      toDaySlots([{ class_id: 'class-1', session_date: '2026-04-10', start_time, end_time }]);
    const expectedWhenSuspendedOn = (date: string, slots = daySlots) =>
      buildAcademyExamExpectedCounts({
        exams,
        examClasses,
        enrollments: [
          {
            class_id: 'class-1',
            student_id: 'stu-1',
            effective_from: '2026-01-01',
            effective_to: null,
            status: 'suspended',
            enrollment_pauses: [
              { kind: 'suspended' as const, started_at: `${date}T02:00:00Z`, ended_at: null },
            ],
            last_day_until: null,
            enrollment_end_snapshots: null,
          },
        ],
        scores: [],
        daySlots: slots,
      }).get('exam-1');
    expect(expectedWhenSuspendedOn('2026-04-11')).toBe(1);
    expect(expectedWhenSuspendedOn('2026-04-09')).toBe(0);
    // 台北 10:00 停權
    expect(expectedWhenSuspendedOn('2026-04-10', lesson('19:00', '21:00'))).toBe(0);
    expect(expectedWhenSuspendedOn('2026-04-10', lesson('08:00', '09:30'))).toBe(1);
    expect(expectedWhenSuspendedOn('2026-04-10')).toBe(1);
  });

  it('停權當天只看這班的課，同一天別班的課不算（#3535）', () => {
    const lesson = (class_id: string, start_time: string, end_time: string) => ({
      class_id,
      session_date: '2026-04-10',
      start_time,
      end_time,
    });
    const expectedWith = (...lessons: ReturnType<typeof lesson>[]) =>
      buildAcademyExamExpectedCounts({
        exams,
        examClasses,
        enrollments: [
          {
            class_id: 'class-1',
            student_id: 'stu-1',
            effective_from: '2026-01-01',
            effective_to: null,
            status: 'suspended',
            // 台北 14:00 停權
            enrollment_pauses: [
              { kind: 'suspended' as const, started_at: '2026-04-10T06:00:00Z', ended_at: null },
            ],
            last_day_until: null,
            enrollment_end_snapshots: null,
          },
        ],
        scores: [],
        daySlots: toDaySlots(lessons),
      }).get('exam-1');

    // 這班只有晚上的課：別班早上有課也不算他
    expect(
      expectedWith(lesson('class-1', '19:00', '21:00'), lesson('class-2', '09:00', '11:00')),
    ).toBe(0);
    // 這班當天沒課：別班晚上有課也照算他
    expect(expectedWith(lesson('class-2', '19:00', '21:00'))).toBe(1);
  });

  it('考試日之前就退班 → 不算，即使他曾經在這個班', () => {
    const counts = buildAcademyExamExpectedCounts({
      daySlots,
      exams,
      examClasses,
      enrollments: [
        {
          class_id: 'class-1',
          student_id: 'stu-1',
          effective_from: '2026-01-01',
          effective_to: '2026-04-09',
          ...ACTIVE,
        },
      ],
      scores: [],
    });

    expect(counts.get('exam-1')).toBe(0);
  });

  it('⚠️ 考完才轉入 → 不算　（沿用「現在在籍」的話他會永久掛在分母上）', () => {
    // 這是整個裁示最重要的那一條：舊實作用查詢當下的 `status='active'`，
    // 於是六月插班的學生會出現在四月那場考試的分母裡，而他根本沒考 ——
    // 那場永遠是 12/13，補不了。補不滿的警示數字會被學會忽略。
    const counts = buildAcademyExamExpectedCounts({
      daySlots,
      exams,
      examClasses,
      enrollments: [
        {
          class_id: 'class-1',
          student_id: 'stu-late',
          effective_from: '2026-06-01',
          effective_to: null,
          ...ACTIVE,
        },
      ],
      scores: [],
    });

    expect(counts.get('exam-1')).toBe(0);
  });

  it('考試日當天結束 → 算在籍（結束當天仍在籍）', () => {
    const counts = buildAcademyExamExpectedCounts({
      daySlots,
      exams,
      examClasses,
      enrollments: [
        {
          class_id: 'class-1',
          student_id: 'stu-1',
          effective_from: '2026-01-01',
          effective_to: '2026-04-10',
          ...ACTIVE,
        },
      ],
      scores: [],
    });

    expect(counts.get('exam-1')).toBe(1);
  });

  it('考試日當天才生效 → 算在籍（生效當天就在籍）', () => {
    const counts = buildAcademyExamExpectedCounts({
      daySlots,
      exams,
      examClasses,
      enrollments: [
        {
          class_id: 'class-1',
          student_id: 'stu-1',
          effective_from: '2026-04-10',
          effective_to: null,
          ...ACTIVE,
        },
      ],
      scores: [],
    });

    expect(counts.get('exam-1')).toBe(1);
  });

  it('同一個學生在這場考試的兩個班裡 → 只算一個人', () => {
    // 數學 A 班 + 數學進階班。用報名筆數當分母的話這裡會變成 2，
    // 於是分母永遠大於實際人數、N/M 到不了滿
    const counts = buildAcademyExamExpectedCounts({
      daySlots,
      exams,
      examClasses: [
        { exam_id: 'exam-1', class_id: 'class-1' },
        { exam_id: 'exam-1', class_id: 'class-2' },
      ],
      enrollments: [
        {
          class_id: 'class-1',
          student_id: 'stu-1',
          effective_from: '2026-01-01',
          effective_to: null,
          ...ACTIVE,
        },
        {
          class_id: 'class-2',
          student_id: 'stu-1',
          effective_from: '2026-01-01',
          effective_to: null,
          ...ACTIVE,
        },
      ],
      scores: [],
    });

    expect(counts.get('exam-1')).toBe(1);
  });

  it('已登錄的一定算進分母 —— 否則退班的人考過了會讓 N > M', () => {
    const counts = buildAcademyExamExpectedCounts({
      daySlots,
      exams,
      examClasses,
      enrollments: [],
      scores: [{ exam_id: 'exam-1', student_id: 'stu-gone' }],
    });

    expect(counts.get('exam-1')).toBe(1);
  });

  it('已登錄且仍在籍 → 只算一個人（聯集不是相加）', () => {
    const counts = buildAcademyExamExpectedCounts({
      daySlots,
      exams,
      examClasses,
      enrollments: [
        {
          class_id: 'class-1',
          student_id: 'stu-1',
          effective_from: '2026-01-01',
          effective_to: null,
          ...ACTIVE,
        },
      ],
      scores: [{ exam_id: 'exam-1', student_id: 'stu-1' }],
    });

    expect(counts.get('exam-1')).toBe(1);
  });

  it('別場考試的成績不會漏進來', () => {
    const counts = buildAcademyExamExpectedCounts({
      daySlots,
      exams,
      examClasses,
      enrollments: [],
      scores: [{ exam_id: 'exam-other', student_id: 'stu-x' }],
    });

    expect(counts.get('exam-1')).toBe(0);
  });

  it('沒有綁班也沒有成績 → 0，而且鍵是存在的', () => {
    // 「沒算過」與「算出來是零」要分得開：鍵不存在才是沒算過
    const counts = buildAcademyExamExpectedCounts({
      daySlots,
      exams,
      examClasses: [],
      enrollments: [],
      scores: [],
    });

    expect(counts.has('exam-1')).toBe(true);
    expect(counts.get('exam-1')).toBe(0);
  });

  it('兩場考試日期不同 → 各自用自己的日期判斷', () => {
    // 同一個班、同一筆報名，對 4/10 那場算在籍、對 6/10 那場不算
    const counts = buildAcademyExamExpectedCounts({
      daySlots,
      exams: [
        { id: 'exam-apr', examDate: '2026-04-10' },
        { id: 'exam-jun', examDate: '2026-06-10' },
      ],
      examClasses: [
        { exam_id: 'exam-apr', class_id: 'class-1' },
        { exam_id: 'exam-jun', class_id: 'class-1' },
      ],
      enrollments: [
        {
          class_id: 'class-1',
          student_id: 'stu-1',
          effective_from: '2026-01-01',
          effective_to: '2026-05-01',
          ...ACTIVE,
        },
      ],
      scores: [],
    });

    expect(counts.get('exam-apr')).toBe(1);
    expect(counts.get('exam-jun')).toBe(0);
  });
});

/** 班 1/30 結束、2/3 補課考試（#3473）。期望值照單上定案的規則手寫 */
describe('班結束後補課那天的考試：認補課名單（#3473）', () => {
  const ENDED = {
    student_id: 'an',
    status: 'withdrawal',
    effective_from: '2026-01-01',
    effective_to: '2026-01-30' as string | null,
    last_day_until: null,
    enrollment_pauses: [],
    enrollment_end_snapshots: {
      status: 'active',
      effective_to: null as string | null,
      class_end_runs: { class_end_date_before: '2026-01-30' as string | null },
    },
  };
  const makeups = (...lists: Array<string[] | null>) =>
    toDaySlots(
      lists.map((attendee_ids) => ({
        class_id: 'a',
        session_date: '2026-02-03',
        start_time: '19:00',
        end_time: '21:00',
        attendee_ids,
      })),
    );
  const listed = (row: typeof ENDED, slots = makeups(['an'])) =>
    isOnExamRoster(row, 'a', '2026-02-03', slots);

  it('名單上有他才算；沒有名單（null）、名單是空的、那天沒課都不算', () => {
    expect(listed(ENDED)).toBe(true);
    expect(listed(ENDED, makeups(['hua']))).toBe(false);
    expect(listed(ENDED, makeups(null))).toBe(false);
    expect(listed(ENDED, makeups([]))).toBe(false);
    expect(listed(ENDED, makeups())).toBe(false);
    // 有名單的那堂沒有他，旁邊一堂沒有名單：不能因為沒有名單就算
    expect(listed(ENDED, makeups(['hua'], null))).toBe(false);
  });

  it('同一天兩堂補課，任何一堂有他就算；別班的名單不算', () => {
    expect(listed(ENDED, makeups(['hua'], ['an']))).toBe(true);
    expect(isOnExamRoster(ENDED, 'b', '2026-02-03', makeups(['an']))).toBe(false);
  });

  it('那天報名還有效的不看名單', () => {
    const active = {
      ...ENDED,
      status: 'active',
      effective_to: null,
      enrollment_end_snapshots: null,
    };
    expect(isOnExamRoster(active, 'a', '2026-02-03', makeups(['hua']))).toBe(true);
  });

  it('自己退班的（沒有收班快照）、收班前就停權或退班的，不算跟著班結束', () => {
    const snap = ENDED.enrollment_end_snapshots;
    expect(endedWithClassBefore({ ...ENDED, enrollment_end_snapshots: null }, '2026-02-03')).toBe(
      false,
    );
    for (const status of ['suspended', 'withdrawal', 'pending_payment']) {
      expect(
        endedWithClassBefore(
          { ...ENDED, enrollment_end_snapshots: { ...snap, status } },
          '2026-02-03',
        ),
        status,
      ).toBe(false);
    }
  });

  it.each([
    ['結束日沒填', null, '2026-01-30', '2026-02-03', true],
    ['結束日跟班同一天', '2026-01-30', '2026-01-30', '2026-02-03', true],
    ['結束日比班早、也比那天早', '2026-01-20', '2026-01-30', '2026-01-25', false],
    // 提早收班：原本 3/31 結束、他原本 2/28 到期，2/3 本來還在
    ['提早收班，那天本來還沒到期', '2026-02-28', '2026-03-31', '2026-02-03', true],
    ['提早收班，那天本來就到期了', '2026-02-28', '2026-03-31', '2026-03-05', false],
    ['班原本沒有結束日，他早就排定離開', '2026-01-20', null, '2026-01-25', false],
  ])('原本就排定離開的不算：%s', (_, own, classEnd, date, expected) => {
    const effective_to = own !== null && own < '2026-01-30' ? own : '2026-01-30';
    expect(
      endedWithClassBefore(
        {
          status: 'withdrawal',
          effective_to,
          enrollment_end_snapshots: {
            status: 'active',
            effective_to: own,
            class_end_runs: { class_end_date_before: classEnd },
          },
        },
        date,
      ),
    ).toBe(expected);
  });

  it('只有用得到才查課：考試在結束日以前就不取連線', async () => {
    let asked: unknown[] = [];
    const db = {
      query: async (_: string, values: unknown[]) => {
        asked = values;
        return { rows: [] };
      },
    };
    const rows = [{ ...ENDED, class_id: 'a' }];
    const never = () => {
      throw new Error('不該取連線');
    };
    expect((await loadDaySlots(never, 'org', rows, ['2026-01-30'])).size).toBe(0);
    await loadDaySlots(() => db as never, 'org', rows, ['2026-01-30', '2026-02-03']);
    expect(asked).toEqual(['org', ['a'], ['2026-02-03']]);
  });
});
