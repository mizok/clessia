import { isFailingScore } from './score-threshold';
import { scorePercent } from './score-percent';

/**
 * 考試視角（#3080，擁有者 12-17）：一場考試一列的彙總。純函式，DB 由 `GET /scores/exams` 撈。
 *
 * 口徑：
 * - 平均／最高／最低：換成 100 分制（校內考 `score / total_score`，段考原始分）、1 位小數，只算 `scored`
 * - 不及格：**人數**，校內考照該場及格線、段考照 60 分（`isFailingScore`，同 `/scores/students` 的 failingCount）；
 *   段考多科時一位學生任一科不及格就算一人
 * - 已登：有任一筆成績（含缺考、補考）的不重複學生；應登由呼叫端給（校內考＝考試日在籍 ∪ 已登，段考＝該校在籍）
 */

export interface AcademyExamInput {
  readonly id: string;
  readonly name: string;
  readonly examDate: string;
  readonly totalScore: number;
  readonly passScore: number | null;
  readonly subjectName: string | null;
  readonly classes: ReadonlyArray<{ readonly classId: string; readonly className: string }>;
}

export interface SchoolExamInput {
  readonly id: string;
  readonly label: string;
  readonly examDate: string;
  readonly schoolName: string;
}

export interface ScoreInput {
  readonly examId: string;
  readonly studentId: string;
  readonly score: number | null;
  readonly status: string;
  /** 段考才用 */
  readonly subjectName?: string;
  /** 段考才用：推對象的年級 */
  readonly grade?: string | null;
}

export interface ExamAggregateRow {
  kind: 'academy' | 'school';
  examId: string;
  name: string;
  examDate: string;
  /** 校內考的第一個開課班（展開用）；段考 null */
  classId: string | null;
  /** 校內考：開課班名（多班用「、」）；段考：學校名 */
  targetLabel: string;
  /** 段考：有登分學生的年級（grade_level，依序去重），前端轉標籤；校內考空陣列 */
  grades: string[];
  subjectNames: string[];
  /** 校內考的滿分；段考 null */
  totalScore: number | null;
  /** 校內考的及格線（沒設 null，照 60%）；段考 null（照 60 分）。前端紅字與 `failCount` 同口徑（#3080 審） */
  passScore: number | null;
  recordedCount: number;
  expectedCount: number;
  avgScore: number | null;
  maxScore: number | null;
  minScore: number | null;
  failCount: number;
}

const GRADE_ORDER = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'J1', 'J2', 'J3', 'S1', 'S2', 'S3'];
const round1 = (n: number) => Math.round(n * 10) / 10;

function stats(percents: number[]) {
  if (percents.length === 0) return { avgScore: null, maxScore: null, minScore: null };
  return {
    avgScore: round1(percents.reduce((a, b) => a + b, 0) / percents.length),
    maxScore: round1(Math.max(...percents)),
    minScore: round1(Math.min(...percents)),
  };
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) map.set(key(row), [...(map.get(key(row)) ?? []), row]);
  return map;
}

export function buildExamAggregates(input: {
  academyExams: readonly AcademyExamInput[];
  academyScores: readonly ScoreInput[];
  /** 校內考應登（`buildAcademyExamExpectedCounts`） */
  academyExpected: ReadonlyMap<string, number>;
  schoolExams: readonly SchoolExamInput[];
  schoolScores: readonly ScoreInput[];
  /** 段考應登（該校在籍、範圍內的學生數） */
  schoolExpected: ReadonlyMap<string, number>;
}): ExamAggregateRow[] {
  const academyByExam = groupBy(input.academyScores, (s) => s.examId);
  const schoolByExam = groupBy(input.schoolScores, (s) => s.examId);

  const academy = input.academyExams.map((exam): ExamAggregateRow => {
    const scores = academyByExam.get(exam.id) ?? [];
    const scored = scores.filter((s) => s.status === 'scored' && s.score !== null);
    const percents = scored.flatMap((s) => {
      const p = scorePercent(Number(s.score), exam.totalScore);
      return p === null ? [] : [p];
    });
    const failing = new Set(
      scored.filter((s) => isFailingScore(Number(s.score), exam)).map((s) => s.studentId),
    );
    const recorded = new Set(scores.map((s) => s.studentId)).size;
    return {
      kind: 'academy',
      examId: exam.id,
      name: exam.name,
      examDate: exam.examDate,
      classId: exam.classes[0]?.classId ?? null,
      targetLabel: exam.classes.map((c) => c.className).join('、'),
      grades: [],
      subjectNames: exam.subjectName ? [exam.subjectName] : [],
      totalScore: exam.totalScore,
      passScore: exam.passScore,
      recordedCount: recorded,
      expectedCount: Math.max(input.academyExpected.get(exam.id) ?? 0, recorded),
      ...stats(percents),
      failCount: failing.size,
    };
  });

  const school = input.schoolExams.map((exam): ExamAggregateRow => {
    const scores = schoolByExam.get(exam.id) ?? [];
    const scored = scores.filter((s) => s.status === 'scored' && s.score !== null);
    const failing = new Set(
      scored.filter((s) => isFailingScore(Number(s.score))).map((s) => s.studentId),
    );
    const recorded = new Set(scores.map((s) => s.studentId)).size;
    const grades = [...new Set(scores.flatMap((s) => (s.grade ? [s.grade] : [])))].sort(
      (a, b) => GRADE_ORDER.indexOf(a) - GRADE_ORDER.indexOf(b),
    );
    return {
      kind: 'school',
      examId: exam.id,
      name: exam.label,
      examDate: exam.examDate,
      classId: null,
      targetLabel: exam.schoolName,
      grades,
      subjectNames: [...new Set(scores.flatMap((s) => (s.subjectName ? [s.subjectName] : [])))],
      totalScore: null,
      passScore: null,
      recordedCount: recorded,
      expectedCount: Math.max(input.schoolExpected.get(exam.id) ?? 0, recorded),
      ...stats(scored.map((s) => Number(s.score))),
      failCount: failing.size,
    };
  });

  // 日期新到舊；同日校內考在前、再依 id（只為穩定）
  return [...academy, ...school].sort(
    (a, b) =>
      b.examDate.localeCompare(a.examDate) ||
      a.kind.localeCompare(b.kind) ||
      a.examId.localeCompare(b.examId),
  );
}

export interface SchoolClassSummary {
  classId: string;
  className: string;
  subjectId: string;
  averageScore: number | null;
  recordedCount: number;
  failCount: number;
}

/**
 * 段考的各班比較（#3080）：每位有成績的學生歸到他考試那天在籍的每個班（一人多班就每班都算），
 * 班 × 科一列。平均只算 `scored`（原始分、2 位小數同 bySubject）；人數＝該科有任一筆成績的人；
 * 不及格照 60 分。依班名（zh-Hant）再依科目 id 排序。
 */
export function buildSchoolClassSummary(
  scores: ReadonlyArray<{
    readonly studentId: string;
    readonly subjectId: string;
    readonly score: number | null;
    readonly status: string;
  }>,
  classesByStudent: ReadonlyMap<
    string,
    ReadonlyArray<{ readonly classId: string; readonly className: string }>
  >,
): SchoolClassSummary[] {
  const cells = new Map<
    string,
    {
      classId: string;
      className: string;
      subjectId: string;
      values: number[];
      students: Set<string>;
      failing: Set<string>;
    }
  >();
  for (const s of scores) {
    for (const cls of classesByStudent.get(s.studentId) ?? []) {
      const key = `${cls.classId}:${s.subjectId}`;
      const cell = cells.get(key) ?? {
        ...cls,
        subjectId: s.subjectId,
        values: [],
        students: new Set<string>(),
        failing: new Set<string>(),
      };
      cell.students.add(s.studentId);
      if (s.status === 'scored' && s.score !== null) {
        cell.values.push(Number(s.score));
        if (isFailingScore(Number(s.score))) cell.failing.add(s.studentId);
      }
      cells.set(key, cell);
    }
  }
  return [...cells.values()]
    .map((c) => ({
      classId: c.classId,
      className: c.className,
      subjectId: c.subjectId,
      averageScore: c.values.length
        ? Number((c.values.reduce((a, b) => a + b, 0) / c.values.length).toFixed(2))
        : null,
      recordedCount: c.students.size,
      failCount: c.failing.size,
    }))
    .sort(
      (a, b) =>
        a.className.localeCompare(b.className, 'zh-Hant') || a.subjectId.localeCompare(b.subjectId),
    );
}
