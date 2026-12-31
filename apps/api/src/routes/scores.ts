import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppEnv } from '../index';
import {
  canReadOn,
  loadTeachingScope,
  loadTenure,
  taughtClassIds,
  taughtStudentIds,
  type TeachingTenure,
} from '../lib/teacher-scope';
import {
  applyCampusFilter,
  campusFilterIds,
  getCampusScope,
  type CampusScope,
} from '../lib/campus-scope';
import { buildScoresOverview, type OverviewEnrollment } from '../lib/scores-overview';
import { addDaysToDateString, getCurrentTaipeiDateString } from '../lib/taipei-date';
import { CLASS_END_EMBED, loadDaySlots, ENROLLMENT_RANGE_COLUMNS } from '../lib/session-roster';
import { classWriteScope, studentWriteScope } from '../lib/campus-write-guard';
import { DbUuidSchema } from '../lib/validation';
import { TAIPEI_TIME_NOTE, toCsv } from '../lib/csv';
import { getAuth } from '../lib/get-auth';
import { isFailingScore } from '../lib/score-threshold';
import { scorePercent } from '../lib/score-percent';
import {
  buildAcademyExamExpectedCounts,
  isOnExamRoster,
  type ExamEnrollmentRow,
} from '../lib/academy-exam-roster';
import { buildExamAggregates } from '../lib/exam-aggregates';
import {
  ACADEMY_SCORE_SELECT,
  SCHOOL_SCORE_SELECT,
  mapAcademyScoreRow,
  mapSchoolScoreRow,
} from '../lib/score-query';

const ScoreTypeSchema = z.enum(['academy', 'school']).openapi('ScoreType');
const ScoreStatusSchema = z.enum(['scored', 'absent', 'makeup']).openapi('ScoreStatus');

const ErrorSchema = z
  .object({
    error: z.string(),
    code: z.string().optional(),
  })
  .openapi('ScoresError');

const ScoreRecordSchema = z
  .object({
    id: z.string(),
    type: ScoreTypeSchema,
    examName: z.string(),
    examDate: z.string(),
    studentId: z.string(),
    studentName: z.string(),
    subjectName: z.string().nullable(),
    score: z.number().nullable(),
    totalScore: z.number().nullable(),
    status: ScoreStatusSchema,
    examId: z.string(),
    /**
     * 這場（校內考）所有 `scored` 成績的平均，1 位小數（#1314 G10）。母體＝整場考試的應考者，
     * 不依分校縮（只露平均與名次、不露個人；計畫席 10-10 記可否決）。段考、或他自己沒分數 → null
     */
    classAvg: z.number().nullable(),
    /** 名次：1＋分數高於他的人數（同分同名次） */
    rank: z.number().int().nullable(),
    /** 這場 scored 的人數 */
    classSize: z.number().int().nullable(),
  })
  .openapi('ScoreRecord');

const ScoreListResponseSchema = z
  .object({
    data: z.array(ScoreRecordSchema),
    meta: z.object({
      total: z.number().int().min(0),
      page: z.number().int().min(1),
      pageSize: z.number().int().min(1),
    }),
  })
  .openapi('ScoreListResponse');

const StudentSubjectSummarySchema = z
  .object({
    subjectName: z.string(),
    // 補習班小考各場總分不同（見 academy_exams.total_score），平均掉不同滿分的
    // 分數在數學上沒有意義（60/60 跟 60/100 平均起來的「60」是同一個數字，
    // 意義卻天差地遠）。改回「總得分/總滿分」讓消費端自己決定要不要換算成比例，
    // 也保留了原始分數感（見窗口裁決 2026-09-05）。
    academySum: z.number().nullable(),
    academyTotalSum: z.number().nullable(),
    // school_exams 沒有總分欄位（段考慣例上都是 100 分制，但 schema 沒有記錄這個
    // 假設），維持既有的平均 —— 跟及格線 migration 同一個範圍裁決：沒有總分資料
    // 就不做總分換算，是獨立的產品題。
    schoolAvg: z.number().nullable(),
    totalRecords: z.number().int(),
  })
  .openapi('StudentSubjectSummary');

const StudentSummaryResponseSchema = z
  .object({
    data: z.object({
      studentId: DbUuidSchema,
      studentName: z.string(),
      subjects: z.array(StudentSubjectSummarySchema),
      /** 最近一場有分數的校內考，帶班平均與名次（#1314 SD4）。沒有 → null */
      latestAcademy: z
        .object({
          examId: z.string(),
          examName: z.string(),
          examDate: z.string(),
          score: z.number(),
          totalScore: z.number().nullable(),
          classAvg: z.number().nullable(),
          rank: z.number().int().nullable(),
          classSize: z.number().int().nullable(),
        })
        .nullable(),
    }),
  })
  .openapi('StudentSummaryResponse');

const ClassExamScoreSchema = z
  .object({
    studentId: DbUuidSchema,
    studentName: z.string(),
    score: z.number().nullable(),
    /** `pending`＝還沒登錄（#1280；原本沒有成績列的也回 `scored`，「待登錄」篩不出來） */
    status: z.enum(['scored', 'absent', 'makeup', 'pending']),
    notes: z.string().nullable(),
  })
  .openapi('ClassExamScore');

const ClassExamStatsResponseSchema = z
  .object({
    data: z.object({
      examId: DbUuidSchema,
      examName: z.string(),
      className: z.string(),
      summary: z.object({
        averageScore: z.number().nullable(),
        highestScore: z.number().nullable(),
        lowestScore: z.number().nullable(),
        absentCount: z.number().int(),
        recordedCount: z.number().int(),
        /**
         * 應登錄人數（#1280）＝考試那天在籍 ∪ 已登錄 —— 跟考試列表的分母同一個定義
         * （`lib/academy-exam-roster.ts`，issue #424），兩邊的 N/M 對得上
         */
        expectedCount: z.number().int(),
      }),
      scores: z.array(ClassExamScoreSchema),
    }),
  })
  .openapi('ClassExamStatsResponse');

interface ScoreRecord {
  id: string;
  examId: string;
  type: 'academy' | 'school';
  examName: string;
  examDate: string;
  studentId: string;
  studentName: string;
  subjectName: string | null;
  score: number | null;
  totalScore: number | null;
  status: 'scored' | 'absent' | 'makeup';
}

const app = new OpenAPIHono<AppEnv>();

function averageOrNull(values: number[]): number | null {
  if (values.length === 0) return null;
  const avg = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Number(avg.toFixed(2));
}

/** 總得分／總滿分 —— 不做除法，讓消費端自己決定要不要換算成比例。 */
export function sumPairsOrNull(
  pairs: ReadonlyArray<{ score: number; totalScore: number }>,
): { sum: number; totalSum: number } | null {
  if (pairs.length === 0) return null;
  const total = pairs.reduce(
    (acc, pair) => ({ sum: acc.sum + pair.score, totalSum: acc.totalSum + pair.totalScore }),
    { sum: 0, totalSum: 0 },
  );
  // 分數是 numeric（可帶小數），浮點相加會冒出 100.66999999999999 —— 跟 averageOrNull 一樣收到兩位
  return { sum: Number(total.sum.toFixed(2)), totalSum: total.totalSum };
}

const listRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Scores'],
  summary: '統一成績查詢',
  request: {
    query: z.object({
      studentId: DbUuidSchema.optional(),
      type: ScoreTypeSchema.optional(),
      subjectId: DbUuidSchema.optional(),
      /** 開課班（#1115）：校內考要掛在這班、而且學生在這班；段考照學生是不是這班的人 */
      classId: DbUuidSchema.optional(),
      /** 課程（#1115）：展開成它的所有開課班，語意同 classId */
      courseId: DbUuidSchema.optional(),
      dateFrom: z.string().date().optional(),
      dateTo: z.string().date().optional(),
      search: z.string().optional(),
      page: z.coerce.number().int().min(1).default(1).optional(),
      pageSize: z.coerce.number().int().min(1).max(200).default(20).optional(),
    }),
  },
  responses: {
    200: {
      description: '成績列表',
      content: {
        'application/json': {
          schema: ScoreListResponseSchema,
        },
      },
    },
    403: {
      description: '權限不足',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    400: {
      description: '查詢失敗',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    500: {
      description: '讀取失敗（範圍查詢不吞錯，#1928）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

/**
 * 老師讀得到的成績：自己固定任課班的學生，**而且校內考只限任課班的考試**。回 `null` 代表不受限（管理員）。
 *
 * 只縮學生不夠：他的學生也上別人的班，那些班的校內考不是他看得到的東西（計畫席 10-30，
 * 契約 `scores-teacher-exam-scope` 守）。讀成績的四支端點（列表、聚合、匯出、摘要）都從這裡拿範圍，
 * 不各寫一套。學校段考是學生層級、不屬於任何班，不在 `classIds` 的管轄內。
 *
 * **回的是班 id 不是考試 id**：考試是任課班歷年全部，塞進 GET URL 會 414（約 200 個 uuid）；
 * 班數小得多。查詢用 `TAUGHT_EXAM_EMBED` 依班篩。
 *
 * 空陣列跟 `null` 是**不同的意思**：空陣列＝這位老師沒有任何班，該回空結果；
 * `null`＝不必縮限。混在一起的話「沒有班的老師」會看到全校成績。
 */
async function readableScope(
  supabase: AppEnv['Variables']['supabase'],
  params: { orgId: string; userId: string; roles: readonly string[] },
): Promise<{ studentIds: string[]; classIds: string[] } | null | 'forbidden'> {
  if (params.roles.includes('admin')) return null;

  const scope = await loadTeachingScope(supabase, params);
  if ('forbidden' in scope || !scope.teacherStaffId) return 'forbidden';

  const [studentIds, classIds] = await Promise.all([
    taughtStudentIds(supabase, params.orgId, scope.teacherStaffId),
    taughtClassIds(supabase, params.orgId, scope.teacherStaffId),
  ]);
  return { studentIds, classIds };
}

/**
 * 依班篩校內考用的 embed（另取別名，不動 `ACADEMY_SCORE_SELECT` 裡顯示用的班名）。
 * 搭 `.in(TAUGHT_CLASS_FILTER, 班 id)`：考試掛在任一任課班上就留下。
 */
const TAUGHT_EXAM_EMBED =
  'taught_exam:academy_exams!inner ( taught_class:academy_exam_classes!inner ( class_id ) )';
const TAUGHT_CLASS_FILTER = 'taught_exam.taught_class.class_id';

/** PostgREST 的 max_rows（1000）會靜默截斷 —— 範圍解析用的清單要分頁撈齊，少一頁就少一批學生 */
/**
 * 校內考每場的 `scored` 成績（#1314 G10）—— 算班平均與名次用。只查指定的幾場（列表本頁／摘要最近一場），
 * 分頁撈齊（一場上千人才會用到第二頁）。
 */
async function academyExamScores(
  supabase: SupabaseClient,
  orgId: string,
  examIds: string[],
): Promise<Map<string, number[]>> {
  const byExam = new Map<string, number[]>();
  if (examIds.length === 0) return byExam;
  const rows = await fetchAllRows<{ exam_id: string; score: number | null }>((from, to) =>
    supabase
      .from('academy_scores')
      .select('exam_id, score, academy_exams!inner(org_id)')
      .in('exam_id', examIds)
      .eq('status', 'scored')
      .eq('academy_exams.org_id', orgId)
      .order('id')
      .range(from, to),
  );
  for (const row of rows) {
    if (row.score === null) continue;
    byExam.set(row.exam_id, [...(byExam.get(row.exam_id) ?? []), Number(row.score)]);
  }
  return byExam;
}

const NO_STANDING = { classAvg: null, rank: null, classSize: null };

/** 他在這場的位置：平均（1 位小數）、名次（1＋分數比他高的人數）、人數。他沒分數 → 全 null */
export function examStanding(
  scores: readonly number[] | undefined,
  mine: number | null,
): { classAvg: number | null; rank: number | null; classSize: number | null } {
  if (!scores || scores.length === 0 || mine === null) return NO_STANDING;
  const avg = scores.reduce((sum, s) => sum + s, 0) / scores.length;
  return {
    classAvg: Math.round(avg * 10) / 10,
    rank: 1 + scores.filter((s) => s > Number(mine)).length,
    classSize: scores.length,
  };
}

async function fetchAllRows<T>(
  page: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const PAGE = 1000;
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE) return rows;
  }
}

/**
 * list 用：同 fetchAllRows，但把錯誤收成 `{ error }`（list 既有的錯誤處理是看 error 欄位）。
 *
 * **頂層一定要有穩定排序鍵**（reviewer 二讀）：呼叫端的 `.order(..., { referencedTable })` 排的是
 * **內嵌資源**，頂層列的順序不保證 —— 用 range 跨頁撈時，兩頁之間順序一變就會重複或漏列。
 * 這裡統一補 `order('id')`；最後的顯示順序本來就在 JS 照 examDate 排，DB 的順序只為了分頁穩定。
 */
function fetchAllOrError(
  make: () => {
    order: (column: 'id') => {
      range: (
        from: number,
        to: number,
      ) => PromiseLike<{ data: any[] | null; error: { message: string } | null }>;
    };
  },
): Promise<{ data: any[] | null; error: { message: string } | null }> {
  return fetchAllRows<any>((from, to) => make().order('id').range(from, to)).then(
    (data) => ({ data, error: null }),
    (error: Error) => ({ data: null, error: { message: error.message } }),
  );
}

/**
 * **匯出用**的成績範圍（#1115）：可讀學生 id ＝ 老師範圍 ∩ 分校範圍。`null` = 不限。
 * 分校：學生**任何一筆報名**的班級在範圍內就算（同 `studentWriteScope`、`GET /api/leaves`、#816）。
 *
 * 只給 `POST /scores/export` 用：它走 pg pool，id 清單是 SQL 參數（`= ANY($2::uuid[])`）、不進 URL。
 * 走 PostgREST 的讀取（GET /scores、/scores/students）**不要**用這支 —— 清單進 GET URL 會 414，
 * 改用 `resolveScoreFilter`（範圍條件放進 embed，#1928）。
 */
async function resolveScoreScope(
  supabase: AppEnv['Variables']['supabase'],
  params: {
    orgId: string;
    userId: string;
    roles: readonly string[];
    campusScope: CampusScope;
  },
): Promise<
  | 'forbidden'
  | {
      studentIds: string[] | null;
      /** 老師的任課班（校內考依班篩，見 `readableScope`）；管理員 null */
      academyClassIds: string[] | null;
    }
> {
  const readable = await readableScope(supabase, params);
  if (readable === 'forbidden') return 'forbidden';

  let studentIds: string[] | null = readable?.studentIds ?? null;
  if (params.campusScope !== null) {
    const campusIds = [...params.campusScope];
    const rows = await fetchAllRows<{ student_id: string }>((from, to) =>
      supabase
        .from('enrollments')
        .select('student_id, classes!inner(campus_id)')
        .eq('org_id', params.orgId)
        .in('classes.campus_id', campusIds)
        .order('id')
        .range(from, to),
    );
    const allowed = new Set(rows.map((r) => r.student_id));
    studentIds = studentIds === null ? [...allowed] : studentIds.filter((id) => allowed.has(id));
  }

  return { studentIds, academyClassIds: readable?.classIds ?? null };
}

/**
 * #1928：**讀成績的範圍在 DB 端篩**（GET /scores、/scores/students）。同 `resolveScoreScope` 的判準
 * （老師範圍 ∩ 分校範圍 ∩ 班級／課程篩選），但**不撈範圍內學生 id 清單**：清單進 GET URL，
 * 一個分校兩三百位學生就 414；這裡只帶分校 id、班 id 這種小清單，條件放進 embed 的 `!inner`。
 * 匯出走 pg pool（id 是 SQL 參數、不進 URL），照舊用 `resolveScoreScope`。
 *
 * - `campusIds`：學生**任一筆報名**的班在這些分校（#1115）
 * - `taughtClassIds`：老師現任或將任的班 —— 學生在其中任一班（任何報名狀態，同 `taughtStudentIds`）；
 *   校內考另外只限掛在這些班上的（`TAUGHT_EXAM_EMBED`）。管理員 null
 * - `classIds`：班級／課程篩選（老師帶別人的班 id 會先被濾掉）—— 學生在其中任一班，校內考掛在其中任一班
 *
 * 任一個是空陣列＝範圍內什麼都沒有（`scopeIsEmpty`），呼叫端回空結果 —— 「沒有」不是通行證。
 */
interface ScoreScopeFilter {
  campusIds: string[] | null;
  taughtClassIds: string[] | null;
  classIds: string[] | null;
}

async function resolveScoreFilter(
  supabase: AppEnv['Variables']['supabase'],
  params: {
    orgId: string;
    userId: string;
    roles: readonly string[];
    campusScope: CampusScope;
    classId?: string;
    courseId?: string;
  },
): Promise<'forbidden' | ScoreScopeFilter> {
  let taught: string[] | null = null;
  if (!params.roles.includes('admin')) {
    const scope = await loadTeachingScope(supabase, params);
    if ('forbidden' in scope || !scope.teacherStaffId) return 'forbidden';
    taught = await taughtClassIds(supabase, params.orgId, scope.teacherStaffId);
  }

  let classIds: string[] | null = null;
  if (params.classId || params.courseId) {
    if (params.courseId) {
      const courseClasses = await fetchAllRows<{ id: string }>((from, to) =>
        supabase
          .from('classes')
          .select('id')
          .eq('org_id', params.orgId)
          .eq('course_id', params.courseId as string)
          .order('id')
          .range(from, to),
      );
      classIds = courseClasses.map((r) => r.id);
      if (params.classId) classIds = classIds.filter((id) => id === params.classId);
    } else {
      classIds = [params.classId as string];
    }
    // 老師帶別人的班 id：那班不在範圍內
    if (taught) classIds = classIds.filter((id) => taught.includes(id));
  }

  return {
    campusIds: params.campusScope === null ? null : [...params.campusScope],
    taughtClassIds: taught,
    classIds,
  };
}

const scopeIsEmpty = (f: ScoreScopeFilter) =>
  [f.campusIds, f.taughtClassIds, f.classIds].some((ids) => ids !== null && ids.length === 0);

/**
 * 範圍要的 embed（另取別名，跟顯示用的 `students ( name )` 分開）：同一張 students 各接一條
 * `!inner`，三個條件各自成立（學生在 C1 有報名、**且**在老師的某班有報名，不必是同一筆）。
 */
function scopeSelect(f: ScoreScopeFilter, kind: 'academy' | 'school'): string {
  const parts: string[] = [];
  if (f.campusIds)
    parts.push('scope_campus:students!inner ( enrollments!inner ( classes!inner ( campus_id ) ) )');
  if (f.taughtClassIds)
    parts.push('scope_taught:students!inner ( enrollments!inner ( class_id ) )');
  if (f.classIds) parts.push('scope_class:students!inner ( enrollments!inner ( class_id ) )');
  if (kind === 'academy') {
    if (f.taughtClassIds) parts.push(TAUGHT_EXAM_EMBED);
    if (f.classIds)
      parts.push(
        'class_exam:academy_exams!inner ( class_link:academy_exam_classes!inner ( class_id ) )',
      );
  }
  return parts.map((p) => `, ${p}`).join('');
}

function applyScope<Q extends { in: (column: string, values: readonly string[]) => Q }>(
  query: Q,
  f: ScoreScopeFilter,
  kind: 'academy' | 'school',
): Q {
  let next = query;
  if (f.campusIds) next = next.in('scope_campus.enrollments.classes.campus_id', f.campusIds);
  if (f.taughtClassIds) next = next.in('scope_taught.enrollments.class_id', f.taughtClassIds);
  if (f.classIds) next = next.in('scope_class.enrollments.class_id', f.classIds);
  if (kind === 'academy') {
    if (f.taughtClassIds) next = next.in(TAUGHT_CLASS_FILTER, f.taughtClassIds);
    if (f.classIds) next = next.in('class_exam.class_link.class_id', f.classIds);
  }
  return next;
}

app.openapi(listRoute, async (c) => {
  const orgId = c.get('orgId');
  const supabase = c.get('supabase');
  const {
    studentId,
    type,
    subjectId,
    classId,
    courseId,
    dateFrom,
    dateTo,
    search,
    page = 1,
    pageSize = 20,
  } = c.req.valid('query');

  const searchKeyword = search?.trim() ? `%${search.trim()}%` : null;
  const offset = (page - 1) * pageSize;

  // 老師範圍 ∩ 分校範圍 ∩ 班級／課程篩選（#1115），條件在 DB 端（#1928）
  const scope = await resolveScoreFilter(supabase, {
    orgId,
    userId: c.get('userId'),
    roles: c.get('roles') ?? [],
    campusScope: getCampusScope(c),
    classId,
    courseId,
  });
  if (scope === 'forbidden') {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }
  // 範圍內沒有任何學生（沒有班的老師、沒被指派分校的管理員、空的班）：回空結果而不是不縮限
  if (scopeIsEmpty(scope)) {
    return c.json({ data: [], meta: { total: 0, page, pageSize } }, 200);
  }

  try {
    const results: ScoreRecord[] = [];

    // Fetch academy scores (unless type is explicitly 'school')
    // 篩了班但那些班沒掛任何校內考 → `class_exam` 的 !inner 讓校內考這半自然是空的（段考照學生篩，照常查）
    if (!type || type === 'academy') {
      const buildAcademyQuery = () =>
        supabase
          .from('academy_scores')
          .select(
            `${ACADEMY_SCORE_SELECT}, students!inner ( name )${scopeSelect(scope, 'academy')}`,
          )
          .eq('academy_exams.org_id', orgId);

      const applyAcademyFilters = (query: ReturnType<typeof buildAcademyQuery>) => {
        let next = applyScope(query, scope, 'academy');
        if (studentId) {
          next = next.eq('student_id', studentId);
        }
        if (subjectId) {
          next = next.eq('academy_exams.subject_id', subjectId);
        }
        if (dateFrom) {
          next = next.gte('academy_exams.exam_date', dateFrom);
        }
        if (dateTo) {
          next = next.lte('academy_exams.exam_date', dateTo);
        }
        return next;
      };

      const academyRowMap = new Map<string, any>();
      let academyError: { message: string } | null = null;

      if (searchKeyword) {
        // 搜學生名或考試名（#1928）：直接在 embed 上 ilike，不先撈命中的 id 清單再 `.in()` 回去
        const order = { referencedTable: 'academy_exams', ascending: false } as const;
        const queryResults = await Promise.all(
          [
            () =>
              applyAcademyFilters(buildAcademyQuery())
                .ilike('students.name', searchKeyword)
                .order('exam_date', order),
            () =>
              applyAcademyFilters(buildAcademyQuery())
                .ilike('academy_exams.name', searchKeyword)
                .order('exam_date', order),
          ].map(fetchAllOrError),
        );
        for (const result of queryResults) {
          if (result.error) {
            academyError = { message: result.error.message };
            break;
          }
          for (const row of result.data ?? []) {
            academyRowMap.set(row.id, row);
          }
        }
      } else {
        const { data, error } = await fetchAllOrError(() =>
          applyAcademyFilters(buildAcademyQuery()).order('exam_date', {
            referencedTable: 'academy_exams',
            ascending: false,
          }),
        );
        if (error) {
          academyError = { message: error.message };
        } else {
          for (const row of data ?? []) {
            academyRowMap.set(row.id, row);
          }
        }
      }

      const academyRows = Array.from(academyRowMap.values());

      // 不吞錯（#1928 裁定）：校內考這半讀失敗就整支 500，不能少一半照回 200
      if (academyError) {
        console.error('Academy scores query error:', academyError);
        return c.json({ error: '讀取成績失敗，請稍後再試', code: 'DB_ERROR' }, 500);
      } else {
        for (const row of academyRows ?? []) {
          const student = row.students as any;
          results.push({
            ...mapAcademyScoreRow(row),
            studentId: row.student_id,
            studentName: student.name,
          });
        }
      }
    }

    // Fetch school scores (unless type is explicitly 'academy')
    if (!type || type === 'school') {
      const buildSchoolQuery = () =>
        supabase
          .from('school_scores')
          .select(`${SCHOOL_SCORE_SELECT}, students!inner ( name )${scopeSelect(scope, 'school')}`)
          .eq('school_exams.org_id', orgId);

      const applySchoolFilters = (query: ReturnType<typeof buildSchoolQuery>) => {
        let next = applyScope(query, scope, 'school');
        if (studentId) {
          next = next.eq('student_id', studentId);
        }
        if (subjectId) {
          next = next.eq('subject_id', subjectId);
        }
        return next;
      };

      const schoolRowMap = new Map<string, any>();
      let schoolError: { message: string } | null = null;

      if (searchKeyword) {
        // 同校內考：在 embed 上 ilike（#1928）
        const order = { referencedTable: 'school_exams', ascending: false } as const;
        const queryResults = await Promise.all(
          [
            () =>
              applySchoolFilters(buildSchoolQuery())
                .ilike('students.name', searchKeyword)
                .order('created_at', order),
            () =>
              applySchoolFilters(buildSchoolQuery())
                .ilike('school_exams.label', searchKeyword)
                .order('created_at', order),
          ].map(fetchAllOrError),
        );
        for (const result of queryResults) {
          if (result.error) {
            schoolError = { message: result.error.message };
            break;
          }
          for (const row of result.data ?? []) {
            schoolRowMap.set(row.id, row);
          }
        }
      } else {
        const { data, error } = await fetchAllOrError(() =>
          applySchoolFilters(buildSchoolQuery()).order('created_at', {
            referencedTable: 'school_exams',
            ascending: false,
          }),
        );
        if (error) {
          schoolError = { message: error.message };
        } else {
          for (const row of data ?? []) {
            schoolRowMap.set(row.id, row);
          }
        }
      }

      const schoolRows = Array.from(schoolRowMap.values());

      if (schoolError) {
        console.error('School scores query error:', schoolError);
        return c.json({ error: '讀取成績失敗，請稍後再試', code: 'DB_ERROR' }, 500);
      } else {
        for (const row of schoolRows ?? []) {
          const student = row.students as any;
          results.push({
            ...mapSchoolScoreRow(row),
            studentId: row.student_id,
            studentName: student.name,
          });
        }
      }
    }

    // Sort combined results by examDate descending
    // 日期篩選照回應的 examDate 再做一次（#1253）：段考的查詢沒有日期條件，而段考沒填考試日期時
    // examDate 退回建立日，DB 層篩 school_exams.exam_date 會漏掉那些（同 #1167 家長端）
    const inRange = results.filter(
      (r) => (!dateFrom || r.examDate >= dateFrom) && (!dateTo || r.examDate <= dateTo),
    );
    inRange.sort((a, b) => (b.examDate > a.examDate ? 1 : b.examDate < a.examDate ? -1 : 0));

    // 兩個來源合併後在記憶體分頁 —— 所以上面每支查詢都分頁撈齊（#1253：max_rows 1000 會靜默截斷）
    // ponytail: 全撈；全機構上萬筆時改成 DB 端合併分頁（view＋range）
    const total = inRange.length;
    const paginated = inRange.slice(offset, offset + pageSize);

    // 班平均與名次（#1314 G10）：分頁切完才查，只查本頁出現的校內考
    const scoresByExam = await academyExamScores(supabase, orgId, [
      ...new Set(paginated.filter((r) => r.type === 'academy').map((r) => r.examId)),
    ]);
    const withStanding = paginated.map((record) => ({
      ...record,
      ...(record.type === 'academy' && record.status === 'scored'
        ? examStanding(scoresByExam.get(record.examId), record.score)
        : NO_STANDING),
    }));

    return c.json(
      {
        data: withStanding,
        meta: {
          total,
          page,
          pageSize,
        },
      },
      200,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '查詢失敗';
    console.error('Scores query error:', error);
    return c.json({ error: message, code: 'DB_ERROR' }, 500);
  }
});

// ============================================================
// POST /api/scores/export —— 成績匯出 CSV（#1100 #40，A6 grades-student 的匯出面板）
// ============================================================
//
// **匯出就是把資料帶出系統，範圍錯了等於外洩**（保留類）。範圍＝`resolveScoreScope`
// （老師範圍 ∩ 分校範圍，跟列表同一個判準）∩ 頂欄分校（`campusFilterIds`，撐不大範圍）∩
// `studentIds`（面板的「照目前的篩選」）。指名的分校、或指名的學生**全部**都不在他能看的範圍 → 403
// `OUT_OF_SCOPE`（#3302：回空檔的話看不出是沒權限）；只有部分在範圍外就取交集。
// 老師的校內考另外只限掛在任課班上的考試（`$4`＝任課班 id，同列表的 `academyClassIds`）；段考不受它管。
//
// **成績本身走 pg pool 的一條 SQL**（計畫席 10-23）：學生最多 3000 位，走 PostgREST 的話 id 進 GET URL
// （本機實測成績的長 select ＋200 個 uuid 就 414），切批又會撞 Workers 每請求 50 個 subrequest。
// SQL 用 `= ANY($2::uuid[])` 當參數、一次往返。pool 不在就 500 —— 不給 REST 退路，
// 直接失敗比給一份不完整的檔案好。超過上限明確回 413，不截斷。
// 欄位語意對照 `mapAcademyScoreRow`／`mapSchoolScoreRow`：段考沒填考試日退回建立日（UTC 日期，同 split('T')）。

/** 一次匯出的列數上限 */
const SCORE_EXPORT_ROW_LIMIT = 20000;

const EXPORT_STATUS_LABELS: Record<string, string> = {
  scored: '正常',
  absent: '缺考',
  makeup: '補考',
};

/**
 * 開課班／課程：那場校內考掛的班裡、這個學生有報名的那班（報名不分狀態，同篩選；跨班考試取班名排前面的）。
 * 段考跟班無關 → NULL。`$2` 是 NULL ＝不限學生（不受限的管理員按「全部學生」）
 */
export const SCORE_EXPORT_SQL = `
SELECT * FROM (
  SELECT st.name AS student_name, k.class_name, e.name AS exam_name, k.course_name,
         e.exam_date::text AS exam_date, s.score::float8 AS score, s.status::text AS status
    FROM academy_scores s
    JOIN academy_exams e ON e.id = s.exam_id AND e.org_id = $1
    JOIN students st ON st.id = s.student_id
    LEFT JOIN LATERAL (
      SELECT c.name AS class_name, co.name AS course_name
        FROM academy_exam_classes aec
        JOIN classes c ON c.id = aec.class_id AND c.org_id = $1
        LEFT JOIN courses co ON co.id = c.course_id
       WHERE aec.exam_id = s.exam_id
         AND EXISTS (SELECT 1 FROM enrollments en
                      WHERE en.class_id = c.id AND en.student_id = s.student_id AND en.org_id = $1)
       ORDER BY c.name LIMIT 1
    ) k ON true
   WHERE ($2::uuid[] IS NULL OR s.student_id = ANY($2::uuid[]))
     AND ($4::uuid[] IS NULL OR EXISTS (SELECT 1 FROM academy_exam_classes x
                                         WHERE x.exam_id = s.exam_id AND x.class_id = ANY($4::uuid[])))
  UNION ALL
  SELECT st.name, NULL, se.label, NULL,
         COALESCE(se.exam_date, (se.created_at AT TIME ZONE 'UTC')::date)::text,
         ss.score::float8, ss.status::text
    FROM school_scores ss
    JOIN school_exams se ON se.id = ss.school_exam_id AND se.org_id = $1
    JOIN students st ON st.id = ss.student_id
   WHERE ($2::uuid[] IS NULL OR ss.student_id = ANY($2::uuid[]))
) t
ORDER BY exam_date DESC, student_name
LIMIT $3
`;

const exportRoute = createRoute({
  method: 'post',
  path: '/export',
  tags: ['Scores'],
  summary: '成績匯出 CSV',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            /** 面板「照目前的篩選」的學生；不帶＝全部學生（仍受範圍限制） */
            studentIds: z.array(DbUuidSchema).max(3000).optional(),
            /** 頂欄分校；只能縮小範圍 */
            campusId: DbUuidSchema.optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: 'CSV', content: { 'text/csv': { schema: z.string() } } },
    400: { description: '參數錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    403: { description: '權限不足', content: { 'application/json': { schema: ErrorSchema } } },
    413: { description: '筆數超過上限', content: { 'application/json': { schema: ErrorSchema } } },
    500: { description: '匯出失敗', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(exportRoute, async (c) => {
  const orgId = c.get('orgId');
  const supabase = c.get('supabase');
  const body = c.req.valid('json');

  const headers = ['學生姓名', '開課班', '考試名稱', '課程', '日期', '分數', '狀態'];
  const csvResponse = (rows: ReadonlyArray<ReadonlyArray<string | number | null>>) =>
    c.body(toCsv(headers, [...rows, [TAIPEI_TIME_NOTE]]), 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="scores-${getCurrentTaipeiDateString()}.csv"`,
    });

  const own = getCampusScope(c);
  const who = { orgId, userId: c.get('userId'), roles: c.get('roles') ?? [] };
  const outOfScope = () => c.json({ error: '不在你管理的分校', code: 'OUT_OF_SCOPE' }, 403);

  try {
    if (own && body.campusId && !own.includes(body.campusId)) return outOfScope();

    const scope = await resolveScoreScope(supabase, {
      ...who,
      campusScope: campusFilterIds(own, body.campusId),
    });
    if (scope === 'forbidden') return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);

    let readable = scope.studentIds;
    if (body.studentIds) {
      const asked = new Set(body.studentIds);
      readable = readable === null ? [...asked] : readable.filter((id) => asked.has(id));
    }
    if (readable !== null && readable.length === 0) {
      // 指名的學生一個都不剩：是沒權限，還是只是不在頂欄選的那個分校？拿掉頂欄分校再看一次
      if (body.studentIds?.length) {
        const all = body.campusId
          ? await resolveScoreScope(supabase, { ...who, campusScope: own })
          : scope;
        const managed = all === 'forbidden' ? [] : all.studentIds;
        if (managed && !body.studentIds.some((id) => managed.includes(id))) return outOfScope();
      }
      // 範圍內本來就沒有學生 → 只有標頭的檔案（「沒有」不是通行證，不能退成不限）
      return csvResponse([]);
    }

    const pool = getAuth(c).pool;
    if (!pool) return c.json({ error: '匯出失敗，請稍後再試', code: 'DB_POOL_UNAVAILABLE' }, 500);

    const { rows } = await pool.query<{
      student_name: string;
      class_name: string | null;
      exam_name: string;
      course_name: string | null;
      exam_date: string;
      score: number | null;
      status: string;
    }>(SCORE_EXPORT_SQL, [orgId, readable, SCORE_EXPORT_ROW_LIMIT + 1, scope.academyClassIds]);
    if (rows.length > SCORE_EXPORT_ROW_LIMIT) {
      return c.json(
        {
          error: `筆數超過 ${SCORE_EXPORT_ROW_LIMIT} 筆，請先篩選再匯出`,
          code: 'TOO_MANY_ROWS',
        },
        413,
      );
    }
    return csvResponse(
      rows.map((r) => [
        r.student_name,
        r.class_name,
        r.exam_name,
        r.course_name,
        r.exam_date,
        r.status === 'scored' ? r.score : null,
        EXPORT_STATUS_LABELS[r.status] ?? r.status,
      ]),
    );
  } catch (error) {
    // 範圍解析或 SQL 任一段失敗就整份失敗 —— 不回一份少了一半的檔案
    console.error('Scores export error:', error);
    return c.json({ error: '匯出失敗，請稍後再試', code: 'DB_ERROR' }, 500);
  }
});

// ============================================================
// GET /api/scores/students —— 每生聚合（#1115）
// ============================================================
//
// 成績頁「依學生分組」用：同一組篩選下，每個學生一列。計算口徑跟 `/student/{id}/summary`
// 一致 —— 校內考是總得分／總滿分（不平均不同滿分的分數，窗口 2026-09-05），段考是平均。
//
// **必帶 classId／courseId／studentId 其一**（計畫席 10-04 裁）：聚合要撈齊符合條件的每一列，
// 而 PostgREST 的 max_rows（1000）會**靜默截斷** —— 數字錯了也看不出來。範圍縮到一個班的量級，
// 再加一道：實際筆數比撈回來的多就 400 `TOO_MANY_ROWS`，寧可叫人縮小條件也不回錯的數字。
const StudentAggregateSchema = z
  .object({
    studentId: DbUuidSchema,
    studentName: z.string(),
    academySum: z.number().nullable(),
    academyTotalSum: z.number().nullable(),
    schoolAvg: z.number().nullable(),
    scoredCount: z.number().int(),
    absentCount: z.number().int(),
    makeupCount: z.number().int(),
    latestExamDate: z.string().nullable(),
    /** grade_level enum（P1…S3）；`sort=grade` 依它排 */
    grade: z.string().nullable(),
    /** 最近一場有分數的校內考（#1314 G8）。段考沒有總分，不算 */
    latest: z
      .object({
        score: z.number(),
        totalScore: z.number(),
        examName: z.string(),
        examDate: z.string(),
        failing: z.boolean(),
      })
      .nullable(),
    /**
     * 最近一場有分數的考試，校內考＋段考都算（#3063，學生視角「最近一次」）。
     * 段考沒有總分 → `totalScore` null、`failing` 照 60 分判
     */
    latestAny: z
      .object({
        type: z.enum(['academy', 'school']),
        score: z.number(),
        totalScore: z.number().nullable(),
        examName: z.string(),
        examDate: z.string(),
        failing: z.boolean(),
      })
      .nullable(),
    /** 最近一場減上一場（校內考），換算 100 分制的差；少於兩場 null */
    deltaVsPrev: z.number().nullable(),
    /** 近 30 天（台北日，依考試日）缺考次數，校內考＋段考。`absentCount` 是查詢範圍內全部 */
    recentAbsentCount: z.number().int(),
    /**
     * 查詢範圍內不及格的場數，校內考＋段考（#3063）：校內考照各場及格線，段考照 60 分 ——
     * 跟 `latestAny.failing` 同一把尺，列上紅字的那場一定算在裡面
     */
    failingCount: z.number().int(),
  })
  .openapi('ScoreStudentAggregate');

const GRADE_ORDER = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'J1', 'J2', 'J3', 'S1', 'S2', 'S3'];
/** 年級序（grade_level enum 的順序）；沒有年級的排最後 */
const gradeRank = (grade: string | null) => {
  const i = grade === null ? -1 : GRADE_ORDER.indexOf(grade);
  return i === -1 ? GRADE_ORDER.length : i;
};

const studentAggregatesRoute = createRoute({
  method: 'get',
  path: '/students',
  tags: ['Scores'],
  summary: '每生成績聚合（必帶 classId／courseId／studentId 其一，或 scope=all）',
  request: {
    query: z.object({
      /**
       * 全部學生（#1314 G8）：可見範圍同 `/students` 列表（分校範圍 ∩ `campusId`；老師只看任課學生）。
       * 只准搭 `campusId`、期間（`dateFrom`／`dateTo`，#2079(c)）、科目（`subjectId`，#3063）與分頁
       */
      scope: z.enum(['all']).optional(),
      /** 排序：預設依姓名；`grade`＝年級（P1→S3）再依姓名（#1314 G8，A6 依年級分章） */
      sort: z.enum(['name', 'grade']).optional(),
      /** 只在 `scope=all` 時可帶；與受限範圍取交集 */
      campusId: DbUuidSchema.optional(),
      type: ScoreTypeSchema.optional(),
      subjectId: DbUuidSchema.optional(),
      classId: DbUuidSchema.optional(),
      courseId: DbUuidSchema.optional(),
      studentId: DbUuidSchema.optional(),
      dateFrom: z.string().date().optional(),
      dateTo: z.string().date().optional(),
      /** 學生姓名 */
      search: z.string().optional(),
      page: z.coerce.number().int().min(1).default(1).optional(),
      pageSize: z.coerce.number().int().min(1).max(200).default(50).optional(),
    }),
  },
  responses: {
    200: {
      description: '每生一列',
      content: {
        'application/json': {
          schema: z.object({
            data: z.array(StudentAggregateSchema),
            meta: z.object({
              total: z.number().int().min(0),
              page: z.number().int().min(1),
              pageSize: z.number().int().min(1),
              /**
               * 每個年級（grade_level，沒有年級的鍵是 `none`）在查詢範圍內有幾場考試（校內考＋段考，
               * 去重後的場次）；學生視角年級標題「本期 M 場考試」用（#3063）。不受 `search`、分頁影響
               */
              examCountByGrade: z.record(z.string(), z.number().int()),
            }),
          }),
        },
      },
    },
    400: {
      description: '沒帶範圍、或筆數超過上限',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    403: { description: '權限不足', content: { 'application/json': { schema: ErrorSchema } } },
    500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(studentAggregatesRoute, async (c) => {
  const orgId = c.get('orgId');
  const supabase = c.get('supabase');
  const q = c.req.valid('query');
  const page = q.page ?? 1;
  const pageSize = q.pageSize ?? 50;

  const all = q.scope === 'all';
  if (all) {
    const extra = (['classId', 'courseId', 'studentId', 'type', 'search'] as const).filter(
      (key) => q[key] !== undefined,
    );
    if (extra.length > 0) {
      return c.json(
        {
          error: `scope=all 只能搭配 campusId、期間、科目與分頁（多了 ${extra.join('、')}）`,
          code: 'SCOPE_ALL_PARAMS',
        },
        400,
      );
    }
  } else if (q.campusId) {
    return c.json({ error: 'campusId 只能搭配 scope=all', code: 'SCOPE_ALL_PARAMS' }, 400);
  } else if (!q.classId && !q.courseId && !q.studentId) {
    return c.json({ error: '請先選開課班、課程或學生', code: 'SCOPE_REQUIRED' }, 400);
  }

  // 條件在 DB 端（#1928），同 GET /scores
  const scope = await resolveScoreFilter(supabase, {
    orgId,
    userId: c.get('userId'),
    roles: c.get('roles') ?? [],
    // 同 `/students` 列表：受限範圍 ∩ 指名的分校（沒指名＝原範圍，行為不變）
    campusScope: campusFilterIds(getCampusScope(c), q.campusId),
    classId: q.classId,
    courseId: q.courseId,
  });
  if (scope === 'forbidden') {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }
  const empty = { data: [], meta: { total: 0, page, pageSize, examCountByGrade: {} } };
  if (scopeIsEmpty(scope)) return c.json(empty, 200);

  const wantAcademy = !q.type || q.type === 'academy';
  const wantSchool = !q.type || q.type === 'school';

  // scope=all：全機構的成績必破 max_rows，改成分頁撈齊；其餘照舊一次撈、超量回 TOO_MANY_ROWS
  // ponytail: 範圍內成績全撈再聚合，O(範圍內成績數) 每次請求；量大時升級成 DB 側聚合（RPC）
  const run = (
    build: () => any,
  ): PromiseLike<{ data: any[] | null; count: number | null; error: any }> =>
    all
      ? fetchAllRows<any>((from, to) => build().order('id').range(from, to)).then(
          (data) => ({ data, count: data.length, error: null }),
          (error: Error) => ({ data: null, count: 0, error }),
        )
      : build();

  const academyPromise = wantAcademy
    ? run(() => {
        let query = supabase
          .from('academy_scores')
          .select(
            `${ACADEMY_SCORE_SELECT}, students!inner ( name, grade )${scopeSelect(scope, 'academy')}`,
            { count: 'exact' },
          )
          .eq('academy_exams.org_id', orgId);
        query = applyScope(query, scope, 'academy');
        if (q.studentId) query = query.eq('student_id', q.studentId);
        if (q.subjectId) query = query.eq('academy_exams.subject_id', q.subjectId);
        if (q.dateFrom) query = query.gte('academy_exams.exam_date', q.dateFrom);
        if (q.dateTo) query = query.lte('academy_exams.exam_date', q.dateTo);
        return query;
      })
    : Promise.resolve({ data: [], count: 0, error: null });
  const schoolPromise = wantSchool
    ? run(() => {
        let query = supabase
          .from('school_scores')
          .select(
            `${SCHOOL_SCORE_SELECT}, students!inner ( name, grade )${scopeSelect(scope, 'school')}`,
            { count: 'exact' },
          )
          .eq('school_exams.org_id', orgId);
        query = applyScope(query, scope, 'school');
        if (q.studentId) query = query.eq('student_id', q.studentId);
        if (q.subjectId) query = query.eq('subject_id', q.subjectId);
        return query;
      })
    : Promise.resolve({ data: [], count: 0, error: null });

  const [academyResult, schoolResult] = await Promise.all([academyPromise, schoolPromise]);
  if (academyResult.error || schoolResult.error) {
    return c.json(
      {
        error: (academyResult.error ?? schoolResult.error)?.message ?? '查詢失敗',
        code: 'DB_ERROR',
      },
      500,
    );
  }
  const academyRows = (academyResult.data ?? []) as any[];
  const schoolRows = (schoolResult.data ?? []) as any[];
  if (
    (academyResult.count ?? 0) > academyRows.length ||
    (schoolResult.count ?? 0) > schoolRows.length
  ) {
    return c.json(
      {
        error: '符合條件的成績太多，請縮小範圍（例如選單一開課班或日期區間）',
        code: 'TOO_MANY_ROWS',
      },
      400,
    );
  }

  // 段考的日期照回應的 examDate 篩（沒填考試日期時退回建立日，同 #1167）
  const inRange = (date: string) =>
    (!q.dateFrom || date >= q.dateFrom) && (!q.dateTo || date <= q.dateTo);
  const keyword = q.search?.trim().toLowerCase() ?? '';

  const today = getCurrentTaipeiDateString();
  const recentFrom = addDaysToDateString(today, -30);
  interface Academy {
    id: string;
    score: number;
    totalScore: number;
    passScore: number | null;
    examName: string;
    examDate: string;
  }
  interface Acc {
    studentName: string;
    grade: string | null;
    academyScored: Academy[];
    /** 校內考＋段考有分數的每一場，給 latestAny */
    anyScored: Array<
      Omit<Academy, 'totalScore'> & { type: 'academy' | 'school'; totalScore: number | null }
    >;
    recentAbsentCount: number;
    failingCount: number;
    academyPairs: Array<{ score: number; totalScore: number }>;
    schoolScores: number[];
    scoredCount: number;
    absentCount: number;
    makeupCount: number;
    latestExamDate: string | null;
  }
  const byStudent = new Map<string, Acc>();
  const add = (row: any, record: ReturnType<typeof mapAcademyScoreRow>) => {
    const acc = byStudent.get(row.student_id) ?? {
      studentName: (row.students?.name as string) ?? '',
      grade: (row.students?.grade as string | null) ?? null,
      academyScored: [],
      anyScored: [],
      recentAbsentCount: 0,
      failingCount: 0,
      academyPairs: [],
      schoolScores: [],
      scoredCount: 0,
      absentCount: 0,
      makeupCount: 0,
      latestExamDate: null,
    };
    if (record.status === 'scored') acc.scoredCount += 1;
    if (record.status === 'absent') acc.absentCount += 1;
    if (record.status === 'absent' && record.examDate >= recentFrom && record.examDate <= today) {
      acc.recentAbsentCount += 1;
    }
    if (record.status === 'makeup') acc.makeupCount += 1;
    if (record.status === 'scored' && record.score !== null) {
      const any = {
        type: record.type,
        id: record.id,
        score: Number(record.score),
        totalScore: record.totalScore ?? null,
        passScore: record.passScore ?? null,
        examName: record.examName,
        examDate: record.examDate,
      };
      acc.anyScored.push(any);
      if (isFailingScore(any.score, any)) acc.failingCount += 1;
      if (record.type === 'academy' && record.totalScore !== null) {
        acc.academyPairs.push({ score: Number(record.score), totalScore: record.totalScore });
        const scored = {
          id: record.id,
          score: Number(record.score),
          totalScore: record.totalScore,
          passScore: record.passScore ?? null,
          examName: record.examName,
          examDate: record.examDate,
        };
        acc.academyScored.push(scored);
      }
      if (record.type === 'school') acc.schoolScores.push(Number(record.score));
    }
    if (record.examDate && (!acc.latestExamDate || record.examDate > acc.latestExamDate)) {
      acc.latestExamDate = record.examDate;
    }
    byStudent.set(row.student_id, acc);
    const gradeKey = acc.grade ?? 'none';
    const exams = examsByGrade.get(gradeKey) ?? new Set<string>();
    exams.add(`${record.type}:${record.examId}`);
    examsByGrade.set(gradeKey, exams);
  };
  /** 年級 → 範圍內的考試（`type:examId` 去重），給 meta.examCountByGrade */
  const examsByGrade = new Map<string, Set<string>>();
  for (const row of academyRows) add(row, mapAcademyScoreRow(row));
  for (const row of schoolRows) {
    const record = mapSchoolScoreRow(row);
    if (inRange(record.examDate)) add(row, record);
  }

  const rows = [...byStudent]
    .filter(([, acc]) => !keyword || acc.studentName.toLowerCase().includes(keyword))
    .map(([studentId, acc]) => {
      const pairs = sumPairsOrNull(acc.academyPairs);
      // 考試日新到舊、同日 id 大者先（只為穩定）
      const newestFirst = (
        a: { examDate: string; id: string },
        b: { examDate: string; id: string },
      ) => (a.examDate === b.examDate ? (a.id < b.id ? 1 : -1) : a.examDate < b.examDate ? 1 : -1);
      const [latest, prev] = [...acc.academyScored].sort(newestFirst);
      const [any] = [...acc.anyScored].sort(newestFirst);
      // 總分 ≤ 0 的那場算不出得分率 → delta 為 null（`scorePercent`）
      const latestPct = latest ? scorePercent(latest.score, latest.totalScore) : null;
      const prevPct = prev ? scorePercent(prev.score, prev.totalScore) : null;
      return {
        studentId,
        studentName: acc.studentName,
        academySum: pairs?.sum ?? null,
        academyTotalSum: pairs?.totalSum ?? null,
        schoolAvg: averageOrNull(acc.schoolScores),
        scoredCount: acc.scoredCount,
        absentCount: acc.absentCount,
        makeupCount: acc.makeupCount,
        latestExamDate: acc.latestExamDate,
        grade: acc.grade,
        latest: latest
          ? {
              score: latest.score,
              totalScore: latest.totalScore,
              examName: latest.examName,
              examDate: latest.examDate,
              failing: isFailingScore(latest.score, latest),
            }
          : null,
        latestAny: any
          ? {
              type: any.type,
              score: any.score,
              totalScore: any.totalScore,
              examName: any.examName,
              examDate: any.examDate,
              failing: isFailingScore(any.score, any),
            }
          : null,
        deltaVsPrev: latestPct !== null && prevPct !== null ? latestPct - prevPct : null,
        recentAbsentCount: acc.recentAbsentCount,
        failingCount: acc.failingCount,
      };
    })
    .sort(
      (a, b) =>
        (q.sort === 'grade' ? gradeRank(a.grade) - gradeRank(b.grade) : 0) ||
        a.studentName.localeCompare(b.studentName, 'zh-Hant'),
    );

  return c.json(
    {
      data: rows.slice((page - 1) * pageSize, page * pageSize),
      meta: {
        total: rows.length,
        page,
        pageSize,
        examCountByGrade: Object.fromEntries(
          [...examsByGrade].map(([grade, exams]) => [grade, exams.size]),
        ),
      },
    },
    200,
  );
});

const studentSummaryRoute = createRoute({
  method: 'get',
  path: '/student/{studentId}/summary',
  tags: ['Scores'],
  summary: '取得學生成績摘要（各科平均）',
  request: {
    params: z.object({
      studentId: DbUuidSchema,
    }),
    /**
     * 期間（#3063，學生視角展開的每科平均）：帶了任一端，各科平均就只算這段期間的考試
     * （校內考與段考都依考試日，段考算期間內全部場次）；不帶＝原本的「最近段考之後」口徑
     */
    query: z.object({
      dateFrom: z.string().date().optional(),
      dateTo: z.string().date().optional(),
    }),
  },
  responses: {
    200: {
      description: '摘要資料',
      content: {
        'application/json': {
          schema: StudentSummaryResponseSchema,
        },
      },
    },
    403: {
      description: '權限不足',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    400: {
      description: '查詢失敗',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    404: {
      description: '找不到學生',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(studentSummaryRoute, async (c) => {
  const orgId = c.get('orgId');
  const supabase = c.get('supabase');
  const { studentId } = c.req.valid('param');
  const { dateFrom, dateTo } = c.req.valid('query');
  const ranged = dateFrom !== undefined || dateTo !== undefined;
  const inRange = (date: string | null) =>
    date !== null && (!dateFrom || date >= dateFrom) && (!dateTo || date <= dateTo);

  const readable = await readableScope(supabase, {
    orgId,
    userId: c.get('userId'),
    roles: c.get('roles') ?? [],
  });
  if (readable === 'forbidden') {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }
  if (readable !== null && !readable.studentIds.includes(studentId)) {
    return c.json({ error: '這位學生不在你的任課班級', code: 'STUDENT_OUT_OF_SCOPE' }, 403);
  }
  // 分校範圍（#1250）：學生任一筆報名在範圍內就算，同 list（#1115）。不在本 org 的交給下面的 404
  if ((await studentWriteScope(supabase, orgId, getCampusScope(c), studentId)) === 'out-of-scope') {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  const { data: student, error: studentError } = await supabase
    .from('students')
    .select('id, name, school_id')
    .eq('id', studentId)
    .eq('org_id', orgId)
    .maybeSingle();

  if (studentError) {
    return c.json({ error: studentError.message, code: 'DB_ERROR' }, 500);
  }
  if (!student) {
    return c.json({ error: '找不到學生', code: 'NOT_FOUND' }, 404);
  }

  const studentSchoolId = (student as { school_id: string | null }).school_id ?? null;

  const [academyResult, schoolResult] = await Promise.all([
    (() => {
      const select =
        'score, status, exam_id, academy_exams!inner(subject_id, org_id, exam_date, total_score, name, subjects(name))';
      const query = supabase
        .from('academy_scores')
        .select(readable ? `${select}, ${TAUGHT_EXAM_EMBED}` : select)
        .eq('student_id', studentId)
        .eq('academy_exams.org_id', orgId);
      // 老師只算任課班的校內考（readableScope，依班篩）
      return readable ? query.in(TAUGHT_CLASS_FILTER, readable.classIds) : query;
    })(),
    (() => {
      let query = supabase
        .from('school_scores')
        .select(
          'score, status, subject_id, subjects(name), school_exams!inner(org_id, exam_date, academic_year, semester, exam_type, school_id)',
        )
        .eq('student_id', studentId)
        .eq('school_exams.org_id', orgId);
      if (studentSchoolId) {
        query = query.eq('school_exams.school_id', studentSchoolId);
      }
      return query;
    })(),
  ]);

  if (academyResult.error || schoolResult.error) {
    return c.json(
      {
        error: academyResult.error?.message ?? schoolResult.error?.message ?? 'DB_ERROR',
        code: 'DB_ERROR',
      },
      500,
    );
  }

  const summaryMap = new Map<
    string,
    {
      subjectName: string;
      academyScores: Array<{ score: number; totalScore: number }>;
      schoolScores: number[];
      totalRecords: number;
    }
  >();

  const schoolRows = (schoolResult.data ?? []).map((rawRow) => {
    const row = rawRow as any;
    const exam = Array.isArray(row.school_exams) ? row.school_exams[0] : row.school_exams;
    const subject = Array.isArray(row.subjects) ? row.subjects[0] : row.subjects;

    return {
      subjectName: subject?.name ?? `科目-${row.subject_id ?? 'unknown'}`,
      score: row.score as number | null,
      status: row.status as string,
      examDate: (exam?.exam_date ?? null) as string | null,
      academicYear: exam?.academic_year as number,
      semester: exam?.semester as number,
    };
  });

  const latestSchoolExamKey = schoolRows.reduce<string | null>((best, r) => {
    const key = `${r.academicYear}-${r.semester}-${r.examDate ?? ''}`;
    if (!best) return key;
    return key > best ? key : best;
  }, null);

  // 補習班成績以「最近段考之後」為範圍；若學生從未參加過段考則取全部
  const cycleStartDate = schoolRows.reduce<string | null>((best, r) => {
    if (!r.examDate) return best;
    if (!best || r.examDate > best) return r.examDate;
    return best;
  }, null);

  for (const row of schoolRows) {
    if (ranged && !inRange(row.examDate)) continue;
    if (!summaryMap.has(row.subjectName)) {
      summaryMap.set(row.subjectName, {
        subjectName: row.subjectName,
        academyScores: [],
        schoolScores: [],
        totalRecords: 0,
      });
    }
    const bucket = summaryMap.get(row.subjectName)!;
    bucket.totalRecords += 1;
    const key = `${row.academicYear}-${row.semester}-${row.examDate ?? ''}`;
    if (
      (ranged || key === latestSchoolExamKey) &&
      row.status !== 'absent' &&
      typeof row.score === 'number' &&
      Number.isFinite(row.score)
    ) {
      bucket.schoolScores.push(row.score);
    }
  }

  for (const rawRow of academyResult.data ?? []) {
    const row = rawRow as any;
    const exam = Array.isArray(row.academy_exams) ? row.academy_exams[0] : row.academy_exams;
    const subject = exam?.subjects;
    const subjectName =
      (Array.isArray(subject) ? subject[0]?.name : subject?.name) ??
      `科目-${exam?.subject_id ?? 'unknown'}`;
    const examDate = exam?.exam_date as string | null;
    // 帶了期間：只算期間內；沒帶：只取最近段考之後的成績，無段考紀錄則全部計入
    if (ranged ? !inRange(examDate) : cycleStartDate && (!examDate || examDate <= cycleStartDate)) {
      continue;
    }
    if (!summaryMap.has(subjectName)) {
      summaryMap.set(subjectName, {
        subjectName,
        academyScores: [],
        schoolScores: [],
        totalRecords: 0,
      });
    }
    const bucket = summaryMap.get(subjectName)!;
    bucket.totalRecords += 1;
    // total_score 理論上一定有（academy_exams.total_score 是 NOT NULL），
    // 防禦性檢查是為了不讓一筆型別異常的資料把整個 totalSum 弄成 NaN
    const examTotalScore = typeof exam?.total_score === 'number' ? exam.total_score : null;
    if (
      row.status !== 'absent' &&
      typeof row.score === 'number' &&
      Number.isFinite(row.score) &&
      examTotalScore !== null
    ) {
      bucket.academyScores.push({ score: row.score, totalScore: examTotalScore });
    }
  }

  const subjects = Array.from(summaryMap.values())
    .map((item) => {
      const academySummary = sumPairsOrNull(item.academyScores);
      return {
        subjectName: item.subjectName,
        academySum: academySummary?.sum ?? null,
        academyTotalSum: academySummary?.totalSum ?? null,
        schoolAvg: averageOrNull(item.schoolScores),
        totalRecords: item.totalRecords,
      };
    })
    .sort((a, b) => a.subjectName.localeCompare(b.subjectName, 'zh-Hant'));

  // 最近一場有分數的校內考（#1314 SD4「最近 82 分（班平均 76）」）
  const latestRow = ((academyResult.data ?? []) as any[])
    .filter((row) => row.status === 'scored' && row.score !== null)
    .sort((a, b) =>
      (b.academy_exams.exam_date ?? '').localeCompare(a.academy_exams.exam_date ?? ''),
    )[0];
  let latestAcademy = null;
  if (latestRow) {
    const scoresByExam = await academyExamScores(supabase, orgId, [latestRow.exam_id]);
    latestAcademy = {
      examId: latestRow.exam_id as string,
      examName: latestRow.academy_exams.name as string,
      examDate: latestRow.academy_exams.exam_date as string,
      score: Number(latestRow.score),
      totalScore: (latestRow.academy_exams.total_score as number | null) ?? null,
      ...examStanding(scoresByExam.get(latestRow.exam_id), Number(latestRow.score)),
    };
  }

  return c.json(
    {
      data: {
        studentId: student.id,
        studentName: student.name,
        subjects,
        latestAcademy,
      },
    },
    200,
  );
});

const classExamStatsRoute = createRoute({
  method: 'get',
  path: '/class/{classId}/exam/{examId}',
  tags: ['Scores'],
  summary: '取得班級某場補習班考試統計',
  request: {
    params: z.object({
      classId: DbUuidSchema,
      examId: DbUuidSchema,
    }),
  },
  responses: {
    200: {
      description: '班級考試統計',
      content: {
        'application/json': {
          schema: ClassExamStatsResponseSchema,
        },
      },
    },
    403: {
      description: '權限不足',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    400: {
      description: '查詢失敗',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    404: {
      description: '找不到資料',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(classExamStatsRoute, async (c) => {
  const orgId = c.get('orgId');
  const supabase = c.get('supabase');
  const { classId, examId } = c.req.valid('param');

  const roles = c.get('roles') ?? [];
  const outOfScope = { error: '這個班不在你的任課範圍', code: 'CLASS_OUT_OF_SCOPE' } as const;
  /** 前任（#2049 R2）：要等讀到考試日期才知道在不在任期內 */
  let formerTenure: TeachingTenure | null = null;
  if (!roles.includes('admin')) {
    const scope = await loadTeachingScope(supabase, {
      orgId,
      userId: c.get('userId'),
      roles,
    });
    if ('forbidden' in scope || !scope.teacherStaffId) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }
    const tenure = await loadTenure(supabase, orgId, scope.teacherStaffId);
    if (!tenure.current.includes(classId)) {
      if (!tenure.past.has(classId)) return c.json(outOfScope, 403);
      formerTenure = tenure;
    }
  }
  // 分校範圍（#1250）。不在本 org 的交給下面的 404
  if ((await classWriteScope(supabase, orgId, getCampusScope(c), classId)) === 'out-of-scope') {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  const [{ data: classRow, error: classError }, { data: examClassRow, error: examClassError }] =
    await Promise.all([
      supabase
        .from('classes')
        .select('id, name')
        .eq('id', classId)
        .eq('org_id', orgId)
        .maybeSingle(),
      supabase
        .from('academy_exam_classes')
        .select('exam_id, academy_exams!inner(id, name, org_id, exam_date)')
        .eq('class_id', classId)
        .eq('exam_id', examId)
        .eq('academy_exams.org_id', orgId)
        .maybeSingle(),
    ]);

  if (classError || examClassError) {
    return c.json(
      { error: classError?.message ?? examClassError?.message ?? 'DB_ERROR', code: 'DB_ERROR' },
      500,
    );
  }
  if (!classRow) {
    return c.json({ error: '找不到班級', code: 'NOT_FOUND' }, 404);
  }
  if (!examClassRow) {
    return c.json({ error: '找不到該班級關聯考試', code: 'NOT_FOUND' }, 404);
  }

  const exam = Array.isArray(examClassRow.academy_exams)
    ? examClassRow.academy_exams[0]
    : examClassRow.academy_exams;
  if (!exam) {
    return c.json({ error: '找不到考試事件', code: 'NOT_FOUND' }, 404);
  }
  if (formerTenure && !canReadOn(formerTenure, classId, exam.exam_date ?? null)) {
    return c.json(outOfScope, 403);
  }

  // 名單＝**考試那天**在籍 ∪ 已登錄（#1280，跟考試列表的分母同一個定義，issue #424）。
  // 原本用「現在 status='active'」：考完才轉入的會永遠掛在名單上，考試日在籍、後來退班的卻消失。
  // 排除 void、保留 withdrawal —— 同 loadAcademyExamCounts
  const { data: enrollmentRows, error: enrollmentsError } = await supabase
    .from('enrollments')
    .select<string, Omit<ExamEnrollmentRow, 'class_id'> & { students: { name: string } | null }>(
      `student_id, ${ENROLLMENT_RANGE_COLUMNS}, ${CLASS_END_EMBED}, students(name)`,
    )
    .eq('org_id', orgId)
    .eq('class_id', classId)
    .neq('status', 'void');

  if (enrollmentsError) {
    return c.json({ error: enrollmentsError.message, code: 'DB_ERROR' }, 500);
  }
  const enrollments = enrollmentRows ?? [];

  const studentIds = Array.from(new Set(enrollments.map((row) => row.student_id)));
  const examDate = (exam as { exam_date?: string | null }).exam_date ?? null;
  const { data: scoreRows, error: scoreError } =
    studentIds.length > 0
      ? await supabase
          .from('academy_scores')
          .select('student_id, score, status, notes')
          .eq('exam_id', examId)
          .in('student_id', studentIds)
      : { data: [], error: null };

  if (scoreError) {
    return c.json({ error: scoreError.message, code: 'DB_ERROR' }, 500);
  }

  const scoreMap = new Map<
    string,
    { score: number | null; status: 'scored' | 'absent' | 'makeup'; notes: string | null }
  >();
  for (const row of scoreRows ?? []) {
    scoreMap.set(row.student_id, {
      score: row.score,
      status: row.status as 'scored' | 'absent' | 'makeup',
      notes: row.notes,
    });
  }

  // 一個學生在這班可能有多筆報名（退了又回來）—— 依學生去重
  const roster = new Map<string, string>();
  const daySlots = await loadDaySlots(
    () => getAuth(c).pool,
    orgId,
    enrollments.map((row) => ({ ...row, class_id: classId })),
    examDate === null ? [] : [examDate],
  );
  for (const row of enrollments) {
    const onExamDay = examDate === null || isOnExamRoster(row, classId, examDate, daySlots);
    if (!onExamDay && !scoreMap.has(row.student_id)) continue;
    roster.set(row.student_id, row.students?.name ?? '');
  }

  const scores = [...roster].map(([studentId, studentName]) => {
    const matched = scoreMap.get(studentId);
    return {
      studentId,
      studentName,
      score: matched?.score ?? null,
      status: matched?.status ?? ('pending' as const),
      notes: matched?.notes ?? null,
    };
  });

  const recordedRows = Array.from(scoreMap.values());
  const scoredValues = recordedRows
    .filter(
      (row) =>
        row.status === 'scored' && typeof row.score === 'number' && Number.isFinite(row.score),
    )
    .map((row) => row.score as number);

  const summary = {
    averageScore: averageOrNull(scoredValues),
    highestScore: scoredValues.length > 0 ? Math.max(...scoredValues) : null,
    lowestScore: scoredValues.length > 0 ? Math.min(...scoredValues) : null,
    absentCount: recordedRows.filter((row) => row.status === 'absent').length,
    recordedCount: recordedRows.length,
    expectedCount: roster.size,
  };

  return c.json(
    {
      data: {
        examId,
        examName: exam.name,
        className: classRow.name,
        summary,
        scores,
      },
    },
    200,
  );
});

// ============================================================
// GET /api/scores/overview —— 成績總覽（#1314 G5）
//
// 考試集合＝近 N 天（台北日）的校內考，分校篩選同考試列表（`applyCampusFilter` 在 campus_id）。
// 聚合在 `lib/scores-overview.ts`。只給 admin —— 總覽是管理端頁，老師沒有這一頁。
// ponytail: 窗內考試×人數全撈（分頁撈齊）。
// 成績與報名**不帶考試 id／班 id 清單**（#1928）：原本 `.in('exam_id', 窗內全部考試)`、`.in('class_id', …)`，
// 一個月兩百多場就 414、整頁 500。改成把「窗＋分校」同一組條件下在 embed 的 `!inner` 上，在 DB 端篩。
// ============================================================

const ExamRowSchema = z.object({
  examId: z.string(),
  examName: z.string(),
  examDate: z.string(),
  totalScore: z.number(),
  /** 該場自己的尺度 */
  avgScore: z.number().nullable(),
  failCount: z.number().int(),
  absentCount: z.number().int(),
});

const ExamAggregateRowSchema = z
  .object({
    kind: ScoreTypeSchema,
    examId: z.string(),
    name: z.string(),
    examDate: z.string(),
    /** 校內考的第一個開課班（展開用 `/scores/class/{classId}/exam/{examId}`）；段考 null */
    classId: z.string().nullable(),
    /** 校內考：開課班名（多班「、」）；段考：學校名 */
    targetLabel: z.string(),
    /** 段考：有登分學生的年級（grade_level，依序去重），標籤由前端轉；校內考空陣列 */
    grades: z.array(z.string()),
    subjectNames: z.array(z.string()),
    /** 校內考滿分；段考 null */
    totalScore: z.number().nullable(),
    passScore: z.number().nullable(),
    recordedCount: z.number().int(),
    expectedCount: z.number().int(),
    /** 100 分制、1 位小數，只算 scored */
    avgScore: z.number().nullable(),
    maxScore: z.number().nullable(),
    minScore: z.number().nullable(),
    /** 不及格人數（校內考照該場及格線、段考 60；段考任一科不及格算一人） */
    failCount: z.number().int(),
  })
  .openapi('ExamAggregateRow');

const EXAMS_PAGE_SIZE = 20;

const examAggregatesRoute = createRoute({
  method: 'get',
  path: '/exams',
  tags: ['Scores'],
  summary: '考試視角（#3080）：一段期間內每場考試的彙總，校內考＋段考合併、依日期新到舊',
  request: {
    query: z.object({
      dateFrom: z.string().date(),
      dateTo: z.string().date(),
      campusId: DbUuidSchema.optional(),
      kind: ScoreTypeSchema.optional(),
      subjectId: DbUuidSchema.optional(),
      /** 考試名稱關鍵字 */
      search: z.string().trim().min(1).optional(),
      page: z.coerce.number().int().min(1).default(1).optional(),
    }),
  },
  responses: {
    200: {
      description: '一場一列',
      content: {
        'application/json': {
          schema: z.object({
            data: z.array(ExamAggregateRowSchema),
            meta: z.object({
              total: z.number().int(),
              page: z.number().int(),
              pageSize: z.number().int(),
              /** 同篩選下有人不及格的場數（色面句用），不受分頁影響 */
              failingExamCount: z.number().int(),
            }),
          }),
        },
      },
    },
    403: { description: '權限不足', content: { 'application/json': { schema: ErrorSchema } } },
    500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(examAggregatesRoute, async (c) => {
  if (!(c.get('roles') ?? []).includes('admin')) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const q = c.req.valid('query');
  const page = q.page ?? 1;
  const campusIds = campusFilterIds(getCampusScope(c), q.campusId);
  const empty = {
    data: [],
    meta: { total: 0, page, pageSize: EXAMS_PAGE_SIZE, failingExamCount: 0 },
  };
  if (campusIds !== null && campusIds.length === 0) return c.json(empty, 200);
  const like = q.search ? `%${q.search.replace(/[%_\\]/g, '\\$&')}%` : null;

  /** 校內考的條件（考試、成績、報名共用，`prefix` 是考試在該查詢裡的路徑；同 /overview 的 inWindow） */
  const academyWhere = <Q>(query: Q, prefix: string): Q => {
    let next = (query as unknown as ExamFilterable)
      .eq(`${prefix}org_id`, orgId)
      .gte(`${prefix}exam_date`, q.dateFrom)
      .lte(`${prefix}exam_date`, q.dateTo);
    if (campusIds) next = next.in(`${prefix}campus_id`, [...campusIds]);
    if (q.subjectId) next = next.eq(`${prefix}subject_id`, q.subjectId);
    if (like) next = next.ilike(`${prefix}name`, like);
    return next as unknown as Q;
  };

  try {
    const wantAcademy = q.kind !== 'school';
    const wantSchool = q.kind !== 'academy';
    // ponytail: 期間內的考試與成績全撈再聚合（O(期間內成績數)）；量大時升級成 DB 側聚合（RPC）
    const [examRows, academyScoreRows, enrollments, schoolExamRows] = await Promise.all([
      wantAcademy
        ? fetchAllRows<Record<string, any>>((from, to) =>
            academyWhere(
              supabase
                .from('academy_exams')
                .select(
                  'id, name, exam_date, total_score, pass_score, subjects(name), academy_exam_classes(class_id, classes(name))',
                ),
              '',
            )
              .order('id')
              .range(from, to),
          )
        : [],
      wantAcademy
        ? fetchAllRows<Record<string, any>>((from, to) =>
            academyWhere(
              supabase
                .from('academy_scores')
                .select('exam_id, student_id, score, status, academy_exams!inner(org_id)'),
              'academy_exams.',
            )
              .order('id')
              .range(from, to),
          )
        : [],
      // 應登＝考試日在籍 ∪ 已登（academy-exam-roster）；排除作廢、保留退班，同 /overview
      wantAcademy
        ? fetchAllRows<ExamEnrollmentRow>((from, to) =>
            academyWhere(
              supabase
                .from('enrollments')
                .select<string, ExamEnrollmentRow>(
                  `class_id, student_id, ${ENROLLMENT_RANGE_COLUMNS}, ${CLASS_END_EMBED}, classes!inner(academy_exam_classes!inner(academy_exams!inner(org_id)))`,
                )
                .eq('org_id', orgId)
                .neq('status', 'void'),
              'classes.academy_exam_classes.academy_exams.',
            )
              .order('id')
              .range(from, to),
          )
        : [],
      // 段考：沒填考試日期的退回建立日（同 mapSchoolScoreRow），所以日期在 JS 篩
      wantSchool
        ? fetchAllRows<Record<string, any>>((from, to) => {
            let query = supabase
              .from('school_exams')
              .select('id, label, exam_date, created_at, school_id, schools(name)')
              .eq('org_id', orgId)
              .or(`exam_date.is.null,and(exam_date.gte.${q.dateFrom},exam_date.lte.${q.dateTo})`);
            if (like) query = query.ilike('label', like);
            return query.order('id').range(from, to);
          })
        : [],
    ]);

    const academyExams = examRows.map((r) => ({
      id: r['id'] as string,
      name: r['name'] as string,
      examDate: r['exam_date'] as string,
      totalScore: Number(r['total_score']),
      passScore: r['pass_score'] == null ? null : Number(r['pass_score']),
      subjectName: (r['subjects']?.name as string | undefined) ?? null,
      classes: ((r['academy_exam_classes'] ?? []) as any[]).map((l) => ({
        classId: l.class_id as string,
        className: (l.classes?.name as string) ?? '',
      })),
    }));
    const academyScores = academyScoreRows.map((s) => ({
      examId: s['exam_id'] as string,
      studentId: s['student_id'] as string,
      score: s['score'] == null ? null : Number(s['score']),
      status: s['status'] as string,
    }));
    const academyExpected = buildAcademyExamExpectedCounts({
      exams: academyExams.map((e) => ({ id: e.id, examDate: e.examDate })),
      examClasses: academyExams.flatMap((e) =>
        e.classes.map((cl) => ({ exam_id: e.id, class_id: cl.classId })),
      ),
      enrollments,
      scores: academyScores.map((s) => ({ exam_id: s.examId, student_id: s.studentId })),
      daySlots: await loadDaySlots(
        () => getAuth(c).pool,
        orgId,
        enrollments,
        academyExams.map((e) => e.examDate),
      ),
    });

    const schoolExamsAll = schoolExamRows
      .map((r) => ({
        id: r['id'] as string,
        label: r['label'] as string,
        examDate: (r['exam_date'] as string | null) ?? String(r['created_at']).split('T')[0]!,
        schoolId: r['school_id'] as string,
        schoolName: (pickOne(r['schools'])?.name as string | undefined) ?? '',
      }))
      .filter((e) => e.examDate >= q.dateFrom && e.examDate <= q.dateTo);
    const schoolExamIds = schoolExamsAll.map((e) => e.id);
    const schoolIds = [...new Set(schoolExamsAll.map((e) => e.schoolId))];
    const scopeEmbed = campusIds
      ? ', scope_campus:students!inner(enrollments!inner(classes!inner(campus_id)))'
      : '';
    // ponytail: 段考 id／學校 id 清單進 URL（一學期幾十場），上百場要改成 embed 條件
    const [schoolScoreRows, schoolStudents] =
      schoolExamIds.length === 0
        ? [[], []]
        : await Promise.all([
            fetchAllRows<Record<string, any>>((from, to) => {
              let query = supabase
                .from('school_scores')
                .select(
                  `school_exam_id, student_id, subject_id, score, status, subjects(name), students!inner(grade)${scopeEmbed}`,
                )
                .in('school_exam_id', schoolExamIds);
              if (q.subjectId) query = query.eq('subject_id', q.subjectId);
              if (campusIds)
                query = query.in('scope_campus.enrollments.classes.campus_id', [...campusIds]);
              return query.order('id').range(from, to);
            }),
            // 段考應登＝該校在籍、範圍內的學生（同 GET /school-exams/{id}/students 的母體）
            fetchAllRows<Record<string, any>>((from, to) => {
              let query = supabase
                .from('students')
                .select(
                  `id, school_id${campusIds ? ', scope_campus:enrollments!inner(classes!inner(campus_id))' : ''}`,
                )
                .eq('org_id', orgId)
                .eq('is_active', true)
                .in('school_id', schoolIds);
              if (campusIds) query = query.in('scope_campus.classes.campus_id', [...campusIds]);
              return query.order('id').range(from, to);
            }),
          ]);
    const studentsBySchool = new Map<string, number>();
    for (const s of schoolStudents) {
      const key = s['school_id'] as string;
      studentsBySchool.set(key, (studentsBySchool.get(key) ?? 0) + 1);
    }
    const schoolScores = schoolScoreRows.map((s) => ({
      examId: s['school_exam_id'] as string,
      studentId: s['student_id'] as string,
      score: s['score'] == null ? null : Number(s['score']),
      status: s['status'] as string,
      subjectName: (pickOne(s['subjects'])?.name as string | undefined) ?? '',
      grade: (pickOne(s['students'])?.grade as string | null | undefined) ?? null,
    }));
    // 範圍內沒有成績、也沒有該校在籍學生的段考不列（別分校的事）；篩科目時只列有那科成績的
    const examsWithScores = new Set(schoolScores.map((s) => s.examId));
    const schoolExams = schoolExamsAll.filter(
      (e) => examsWithScores.has(e.id) || (!q.subjectId && studentsBySchool.has(e.schoolId)),
    );

    const rows = buildExamAggregates({
      academyExams,
      academyScores,
      academyExpected,
      schoolExams,
      schoolScores,
      schoolExpected: new Map(
        schoolExams.map((e) => [e.id, studentsBySchool.get(e.schoolId) ?? 0]),
      ),
    });
    return c.json(
      {
        data: rows.slice((page - 1) * EXAMS_PAGE_SIZE, page * EXAMS_PAGE_SIZE),
        meta: {
          total: rows.length,
          page,
          pageSize: EXAMS_PAGE_SIZE,
          failingExamCount: rows.filter((r) => r.failCount > 0).length,
        },
      },
      200,
    );
  } catch (error) {
    return c.json({ error: (error as Error).message, code: 'DB_ERROR' }, 500);
  }
});

/** 考試視角的 builder 方法（同 WindowFilterable，多 ilike） */
interface ExamFilterable {
  eq(column: string, value: string): ExamFilterable;
  gte(column: string, value: string): ExamFilterable;
  lte(column: string, value: string): ExamFilterable;
  in(column: string, values: string[]): ExamFilterable;
  ilike(column: string, pattern: string): ExamFilterable;
}

/** PostgREST 的一對一 embed 有時回陣列 */
const pickOne = <T>(value: T | T[] | null | undefined): T | null =>
  Array.isArray(value) ? (value[0] ?? null) : (value ?? null);

const overviewRoute = createRoute({
  method: 'get',
  path: '/overview',
  tags: ['Scores'],
  summary: '成績總覽（近 N 天校內考的摘要、不及格學生、班平均最低、最近考試）',
  request: {
    query: z.object({
      days: z.coerce.number().int().min(1).max(365).default(30).optional(),
      campusId: DbUuidSchema.optional(),
    }),
  },
  responses: {
    200: {
      description: '成功',
      content: {
        'application/json': {
          schema: z
            .object({
              windowDays: z.number().int(),
              exams: z.object({
                count: z.number().int(),
                pendingCount: z.number().int(),
                /** 100 分制 */
                avgScore: z.number().nullable(),
              }),
              failingStudents: z.array(
                z.object({
                  studentId: z.string(),
                  name: z.string(),
                  /** grade_level enum（P1…S3）；標籤由前端轉 */
                  grade: z.string().nullable(),
                  className: z.string().nullable(),
                  examName: z.string(),
                  examDate: z.string(),
                  score: z.number(),
                  totalScore: z.number(),
                }),
              ),
              failingTotal: z.number().int(),
              lowestClasses: z.array(
                ExamRowSchema.extend({
                  classId: z.string(),
                  className: z.string(),
                  /** 連班級頁用（#2079 (a)） */
                  courseId: z.string(),
                }),
              ),
              totalClasses: z.number().int(),
              recentExams: z.array(
                ExamRowSchema.extend({
                  className: z.string(),
                  missingCount: z.number().int(),
                }),
              ),
            })
            .openapi('ScoresOverview'),
        },
      },
    },
    403: { description: '權限不足', content: { 'application/json': { schema: ErrorSchema } } },
    500: { description: '查詢失敗', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

/**
 * `inWindow` 要用到的 builder 方法（PostgREST 的 filter builder 都回自己）。
 * 不拿它當泛型約束：對 supabase 的 builder 型別做 `Q extends …<Q>` 會 TS2589（展開太深）
 */
interface WindowFilterable {
  eq(column: string, value: string): WindowFilterable;
  gte(column: string, value: string): WindowFilterable;
  lte(column: string, value: string): WindowFilterable;
  in(column: string, values: string[]): WindowFilterable;
}

app.openapi(overviewRoute, async (c) => {
  if (!(c.get('roles') ?? []).includes('admin')) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const { days = 30, campusId } = c.req.valid('query');
  const today = getCurrentTaipeiDateString();

  const windowFrom = addDaysToDateString(today, -days);
  /**
   * 「窗內、範圍內的校內考」—— 考試本身、成績、報名三支**共用這一份條件**，`prefix` 是考試在該查詢裡的路徑。
   * 成績與報名要靠這份條件落在 embed 上，不能先撈考試 id 再 `.in()` 回去（#1928）
   */
  const inWindow = <Q>(query: Q, prefix: string): Q =>
    applyCampusFilter(
      (query as unknown as WindowFilterable)
        .eq(`${prefix}org_id`, orgId)
        .gte(`${prefix}exam_date`, windowFrom)
        .lte(`${prefix}exam_date`, today),
      `${prefix}campus_id`,
      getCampusScope(c),
      campusId,
    ) as unknown as Q;

  try {
    const examSelect: string =
      'id, name, exam_date, total_score, pass_score, academy_exam_classes(class_id, classes(name, course_id))';
    const examRows = await fetchAllRows<Record<string, any>>((from, to) =>
      inWindow(supabase.from('academy_exams').select(examSelect), '').order('id').range(from, to),
    );
    const exams = examRows.map((r) => ({
      id: r['id'] as string,
      name: r['name'] as string,
      examDate: r['exam_date'] as string,
      totalScore: Number(r['total_score']),
      passScore: r['pass_score'] == null ? null : Number(r['pass_score']),
      classes: ((r['academy_exam_classes'] ?? []) as any[]).map((l) => ({
        classId: l.class_id as string,
        className: (l.classes?.name as string) ?? '',
        courseId: (l.classes?.course_id as string) ?? '',
      })),
    }));
    // 窗內沒有考試：成績、報名都不用撈（條件一樣，撈了也是空的）
    const [scoreRows, enrollments] =
      exams.length === 0
        ? [[], []]
        : await Promise.all([
            fetchAllRows<Record<string, any>>((from, to) =>
              inWindow(
                supabase
                  .from('academy_scores')
                  .select(
                    'id, exam_id, student_id, score, status, students(name, grade), academy_exams!inner(org_id)',
                  ),
                'academy_exams.',
              )
                .order('id')
                .range(from, to),
            ),
            // 掛著窗內考試的班的報名：班 → 考試×班 → 考試 三層 `!inner`，有任一場符合這筆報名就留下
            // （PostgREST 對一對多的 inner embed 只篩父列、不複製）
            fetchAllRows<OverviewEnrollment>((from, to) =>
              inWindow(
                supabase
                  .from('enrollments')
                  .select<string, OverviewEnrollment>(
                    `id, class_id, student_id, ${ENROLLMENT_RANGE_COLUMNS}, ${CLASS_END_EMBED}, classes!inner(academy_exam_classes!inner(academy_exams!inner(org_id)))`,
                  )
                  .eq('org_id', orgId)
                  // 同 academy-exam-roster：排除作廢、保留退班
                  .neq('status', 'void'),
                'classes.academy_exam_classes.academy_exams.',
              )
                .order('id')
                .range(from, to),
            ),
          ]);
    return c.json(
      buildScoresOverview({
        windowDays: days,
        exams,
        // postgrest 的 numeric 回來是字串
        scores: scoreRows.map((s) => ({
          examId: s['exam_id'] as string,
          studentId: s['student_id'] as string,
          studentName: (s['students']?.name as string) ?? '',
          grade: (s['students']?.grade as string | null) ?? null,
          score: s['score'] == null ? null : Number(s['score']),
          status: s['status'] as string,
        })),
        enrollments,
        daySlots: await loadDaySlots(
          () => getAuth(c).pool,
          orgId,
          enrollments,
          exams.map((e) => e.examDate),
        ),
      }),
      200,
    );
  } catch (error) {
    return c.json({ error: (error as Error).message, code: 'DB_ERROR' }, 500);
  }
});

export default app;
