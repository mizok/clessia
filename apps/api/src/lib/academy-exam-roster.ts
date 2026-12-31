import type { Queryable } from './identity-sql';
import {
  endedWithClassBefore,
  ENROLLMENT_PAUSES_SQL,
  isListedOn,
  loadDaySlots,
  toEnrollmentRange,
  type DaySlots,
  type EndedWithClassRow,
  type EnrollmentRangeRow,
} from './session-roster';

/**
 * 補習班考試的「應登錄人數」（分母）。
 *
 * **這個數字在 2026-09-06 之前不存在** —— 畫面只有「已登錄 N」沒有分母，使用者
 * 無法判斷還差多少（Tester P2 #19）。定義由使用者裁定（issue #424）：
 *
 * > **分母 = 考試那天在籍的學生 ∪ 已經登錄成績的學生**
 *
 * 三個問題一次答完：
 *
 * | 問題 | 答案 | 為什麼 |
 * | --- | --- | --- |
 * | 分母是班級在籍人數嗎 | 是，但是**考試那天**的在籍 | 「現在在籍」會讓過去的考試分母隨人事異動漂移 |
 * | 退班的算不算 | **考試日還在籍就算** | 他當天確實該有成績；退班日之後的考試才不算他 |
 * | 中途轉入的算不算 | **不算** | 他考試那天還沒進來，永遠補不了那一筆 |
 *
 * 最後一條是這個定義最重要的理由：沿用「現在 `status='active'`」的話，考完才轉入的
 * 學生會**永久掛在分母上**，那場考試永遠差一筆而且補不了。**警示型的數字，誤報比
 * 欠準致命** —— 一個補不滿的 N/M 會訓練使用者忽略這個訊號，然後真正沒登完的那場
 * 也一起被忽略。
 *
 * 「在籍」的判斷走 `lib/session-roster.ts` 的 `isListedOn`（聯絡簿也走它；停權當天看當天的課，#3535），
 * 班結束後補課那天的考試再認補課名單（`isOnExamRoster`，#3473）。
 * 這裡不重寫日期比較 —— 考試名單原本自己寫了一次 `status='active'`，而那跟出勤用的
 * 「某天在籍」**語意本來就不同**，所以不是重複而是其中一份是錯的。
 */

export interface ExamEnrollmentRow extends EnrollmentRangeRow, EndedWithClassRow {
  readonly class_id: string;
  readonly student_id: string;
}

export interface ExamExpectedCountInput {
  readonly exams: ReadonlyArray<{ readonly id: string; readonly examDate: string }>;
  readonly examClasses: ReadonlyArray<{ readonly exam_id: string; readonly class_id: string }>;
  /** 這些班級的報名。呼叫端要先排除 `void`（見 `loadAcademyExamExpectedCounts`） */
  readonly enrollments: ReadonlyArray<ExamEnrollmentRow>;
  readonly scores: ReadonlyArray<{ readonly exam_id: string; readonly student_id: string }>;
  /** 停權當天與班結束後考試那天的課（`loadDaySlots(報名, 考試日)`） */
  readonly daySlots: DaySlots;
}

/**
 * 考試那天要不要列這筆報名 —— 應登人數、登分名單、單班成績、考試彙總、成績總覽都走這一支（#3473）：
 * - 那天報名還有效：照 `isListedOn`，**不看補課名單**（考試不一定在補課那堂考，少列的人沒有地方登分）
 * - 他跟著班結束、考試在他結束日之後：那天這班任何一堂補課的名單上有他才算
 *
 * 沒有名單的課不算全班都來，所以不能用 `isOnAttendeeList`（它遇到 null 回 true）。
 */
export function isOnExamRoster(
  row: Omit<ExamEnrollmentRow, 'class_id'>,
  classId: string,
  examDate: string,
  slots: DaySlots,
): boolean {
  if (isListedOn(toEnrollmentRange(row), classId, examDate, slots)) return true;
  return (
    endedWithClassBefore(row, examDate) &&
    (slots.get(`${classId}|${examDate}`) ?? []).some(
      (s) => s.attendeeIds?.includes(row.student_id) ?? false,
    )
  );
}

/**
 * 每場考試的應登錄人數。回傳的 Map **只含傳進來的考試**，沒有的鍵代表沒算過，
 * 不是零 —— 呼叫端不要用 `?? 0` 把「沒算過」壓成「零個人」。
 */
export function buildAcademyExamExpectedCounts(input: ExamExpectedCountInput): Map<string, number> {
  const enrollmentsByClass = new Map<string, ExamEnrollmentRow[]>();
  for (const row of input.enrollments) {
    const list = enrollmentsByClass.get(row.class_id);
    if (list) list.push(row);
    else enrollmentsByClass.set(row.class_id, [row]);
  }

  const classesByExam = new Map<string, string[]>();
  for (const row of input.examClasses) {
    const list = classesByExam.get(row.exam_id);
    if (list) list.push(row.class_id);
    else classesByExam.set(row.exam_id, [row.class_id]);
  }

  const scoredByExam = new Map<string, Set<string>>();
  for (const row of input.scores) {
    const set = scoredByExam.get(row.exam_id);
    if (set) set.add(row.student_id);
    else scoredByExam.set(row.exam_id, new Set([row.student_id]));
  }

  const result = new Map<string, number>();

  for (const exam of input.exams) {
    // 一個學生可能同時在這場考試的多個班裡（數學 A 班 + 數學進階班），
    // 所以是「不重複的學生集合」而不是報名筆數
    const students = new Set<string>();

    for (const classId of classesByExam.get(exam.id) ?? []) {
      for (const row of enrollmentsByClass.get(classId) ?? []) {
        if (isOnExamRoster(row, classId, exam.examDate, input.daySlots)) {
          students.add(row.student_id);
        }
      }
    }

    // 已經登錄成績的一定算進分母 —— 否則「退班的人考過了」會讓 N > M
    for (const studentId of scoredByExam.get(exam.id) ?? []) {
      students.add(studentId);
    }

    result.set(exam.id, students.size);
  }

  return result;
}

export interface AcademyExamCounts {
  /** 分母 M：考試日在籍 ∪ 已登錄 */
  expected: Map<string, number>;
  /** 分子 N：已登錄筆數。`academy_scores` 有 `UNIQUE (exam_id, student_id)`，所以筆數就是人數 */
  recorded: Map<string, number>;
  /** 每場考試的參加班（todo-by-class 用，不必再查一次 `academy_exam_classes`） */
  classesByExam: Map<string, string[]>;
}

/**
 * 撈齊三份原料再交給上面的純函式，走 pg（#2228，同 #2226 的乙′）。
 *
 * 原本是三支 PostgREST `.in()`（考試×班、成績的 `exam_id`，報名的 `class_id`）：todo-count／todo
 * 把分校範圍內**全部** active 考試餵進來，一多就 414；成績與報名又沒分頁，被 max_rows（1000）截斷，
 * 考試×班與報名的錯誤還被吞掉 —— N 少算、M 變 0，待辦數字靜默錯。
 *
 * `exams` 是呼叫端已經照分校／老師範圍授權過的集合，這裡只拿它當參數，`org_id` 只是防呆、
 * **不寫分校條件**。分母口徑仍由 `buildAcademyExamExpectedCounts`＋`isOnExamRoster` 一份規則決定
 * （不在 SQL 重寫「考試日在籍」）；SQL 只回原料。三支同一輪平行發。失敗丟例外（路由回 500）。
 */
export async function loadAcademyExamCounts(
  db: Queryable,
  orgId: string,
  exams: ReadonlyArray<{ id: string; examDate: string }>,
): Promise<AcademyExamCounts> {
  if (exams.length === 0) {
    return { expected: new Map(), recorded: new Map(), classesByExam: new Map() };
  }

  const params = [orgId, exams.map((exam) => exam.id)];
  const [links, scores, enrollments] = await Promise.all([
    db.query(
      `select aec.exam_id, aec.class_id
         from public.academy_exam_classes aec
         join public.academy_exams ae on ae.id = aec.exam_id
        where ae.org_id = $1::uuid and aec.exam_id = any($2::uuid[])`,
      params,
    ),
    db.query(
      `select s.exam_id, s.student_id
         from public.academy_scores s
         join public.academy_exams ae on ae.id = s.exam_id
        where ae.org_id = $1::uuid and s.exam_id = any($2::uuid[])`,
      params,
    ),
    db.query(
      // **排除 `void`，保留 `withdrawal`**：作廢的報名是「這筆不算數」，
      // 退班的是「他真的來過然後走了」——後者在考試日還在籍就該算進分母。
      // 待繳費的也在這個班上，由日期區間決定；考試那天停權中的不算（#3310、#3402、#3535，`isListedOn`）。
      // 日期轉 text：pg 預設把 date 解成 JS Date，`isListedOn` 比的是 'YYYY-MM-DD' 字串
      `select e.class_id, e.student_id,
              e.effective_from::text as effective_from, e.effective_to::text as effective_to,
              e.status, null as last_day_until, ${ENROLLMENT_PAUSES_SQL} as enrollment_pauses,
              (select json_build_object('status', x.status, 'effective_to', x.effective_to,
                        'class_end_runs', json_build_object('class_end_date_before', r.class_end_date_before))
                 from public.enrollment_end_snapshots x
                 join public.class_end_runs r on r.id = x.run_id
                where x.enrollment_id = e.id) as enrollment_end_snapshots
         from public.enrollments e
        where e.org_id = $1::uuid and e.status <> 'void'
          and e.class_id in (
            select aec.class_id from public.academy_exam_classes aec where aec.exam_id = any($2::uuid[]))`,
      params,
    ),
  ]);

  const examClasses = links.rows as Array<{ exam_id: string; class_id: string }>;
  const scoreRows = scores.rows as Array<{ exam_id: string; student_id: string }>;
  const enrollmentRows = enrollments.rows as ExamEnrollmentRow[];
  const recorded = new Map<string, number>();
  for (const row of scoreRows) recorded.set(row.exam_id, (recorded.get(row.exam_id) ?? 0) + 1);
  const classesByExam = new Map<string, string[]>();
  for (const row of examClasses) {
    classesByExam.set(row.exam_id, [...(classesByExam.get(row.exam_id) ?? []), row.class_id]);
  }

  return {
    expected: buildAcademyExamExpectedCounts({
      exams,
      examClasses,
      enrollments: enrollmentRows,
      scores: scoreRows,
      daySlots: await loadDaySlots(
        () => db,
        orgId,
        enrollmentRows,
        exams.map((exam) => exam.examDate),
      ),
    }),
    recorded,
    classesByExam,
  };
}

export type AcademyExamTodoLevel = 'none' | 'partial';

/**
 * 這場考試「還沒登完」嗎，是哪一級。回 `null` = 不是待辦。
 *
 * | 情況 | 回傳 | 意思 |
 * | --- | --- | --- |
 * | 分母是 0 | `null` | 沒有人要考。**舊實作會把它算成待辦，而那是一個永遠清不掉的告警** |
 * | `N === 0` | `'none'` | 一筆都沒有（高） |
 * | `0 < N < M` | `'partial'` | 登到一半（低） |
 * | `N >= M` | `null` | 登完了 |
 *
 * 兩級不合併的理由（issue #424 使用者裁定）：告警量會上升（現在完全看不到
 * 「登到一半」的那些），一級化會讓原本最急的那類被稀釋進去。
 *
 * **列表的 `todo` 過濾與橫幅的 `todo-count` 共用這一支** —— 判定各寫一份的話，
 * 「告警說 3 場、點進去篩出 8 場」就是遲早的事，而那正是這個工單要修的東西。
 * 缺考／補考算「已登錄」（`academy_scores` 不濾 status），所以 N 到得了 M。
 */
export function classifyAcademyExamTodo(
  recorded: number,
  expected: number,
): AcademyExamTodoLevel | null {
  if (expected === 0) return null;
  if (recorded === 0) return 'none';
  if (recorded < expected) return 'partial';
  return null;
}
