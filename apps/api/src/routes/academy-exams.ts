import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { inChunks } from '../lib/in-chunks';
import { studentInScope } from '../lib/invoice-campus-scope';
import { waitUntilFrom } from '../lib/wait-until';
import type { AppEnv } from '../index';
import { DbUuidSchema, QueryBooleanSchema } from '../lib/validation';
import {
  classifyAcademyExamTodo,
  isOnExamRoster,
  loadAcademyExamCounts,
  type ExamEnrollmentRow,
} from '../lib/academy-exam-roster';
import { CLASS_END_EMBED, loadDaySlots, ENROLLMENT_RANGE_COLUMNS } from '../lib/session-roster';
import {
  canReadOn,
  loadTeachingScope,
  loadTenure,
  tenureOn,
  type TeachingTenure,
  type TenureOnDate,
} from '../lib/teacher-scope';
import { splitScoreMutations } from '../lib/score-mutations';
import { examNotHeldError, writeExamScores } from '../lib/exam-scores-write';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { getAuth } from '../lib/get-auth';
import { loadDisplayName } from '../lib/display-name';
import { canManageAcademyExam, resolveExamClassIds } from '../lib/exam-scope';
import { logAudit } from '../utils/audit';
import {
  applyCampusFilter,
  campusFilterIds,
  getCampusScope,
  isCampusAllowed,
  type CampusScope,
} from '../lib/campus-scope';
import { fetchAllPages } from '../lib/fetch-all-pages';
import { ID_CHUNK } from '../lib/org-scope';
const AcademyExamStatusSchema = z.enum(['active', 'closed']).openapi('AcademyExamStatus');

const AcademyExamTypeSchema = z
  .enum(['quiz', 'mock_exam', 'placement_test'])
  .openapi('AcademyExamType');

const ScoreStatusSchema = z.enum(['scored', 'absent', 'makeup']).openapi('ScoreStatus');

const ErrorSchema = z
  .object({
    error: z.string(),
    code: z.string().optional(),
  })
  .openapi('AcademyExamError');

const AcademyExamListItemSchema = z
  .object({
    id: DbUuidSchema,
    name: z.string(),
    examType: AcademyExamTypeSchema,
    status: AcademyExamStatusSchema,
    examDate: z.string(),
    totalScore: z.number(),
    passScore: z.number().nullable(),
    scopeNote: z.string().nullable(),
    campusId: DbUuidSchema.nullable(),
    subjectId: DbUuidSchema.nullable(),
    subjectName: z.string().nullable(),
    classCount: z.number().int(),
    /** 參加班級（班名排序）；`classCount` 就是它的長度（#1314 G1）。`courseId` 給列上連班級頁（G1b） */
    classes: z.array(
      z.object({
        id: DbUuidSchema,
        name: z.string(),
        courseId: DbUuidSchema,
        /** 老師對這班的這場考試，同詳情的 `myAccess`（管理員不帶）：列表也要寫得出「只能看」（#3545） */
        myAccess: z.enum(['edit', 'read', 'none']).optional(),
      }),
    ),
    scoreCount: z.number().int(),
    // 應登錄人數（分母）= **考試日在籍 ∪ 已登錄**。定義與理由見
    // `lib/academy-exam-roster.ts`（issue #424 使用者裁定）。
    // 綁了班卻一個在籍學生都沒有時是 0 —— 那不是「還沒算」，是真的沒有人要考。
    expectedCount: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('AcademyExamListItem');

const AcademyExamListResponseSchema = z
  .object({
    data: z.array(AcademyExamListItemSchema),
    meta: z.object({
      total: z.number().int().min(0),
      page: z.number().int().min(1),
      pageSize: z.number().int().min(1),
    }),
  })
  .openapi('AcademyExamListResponse');

const AcademyExamClassSchema = z
  .object({
    classId: DbUuidSchema,
    className: z.string(),
    campusName: z.string().nullable(),
    courseName: z.string().nullable(),
    /**
     * 老師對這班的這場考試（管理員不帶）：`edit` 現任（含班結束後 30 天，#3527）、`read` 前任而考試日在任期內、
     * `none` 不是他的班。登分頁用它決定列哪些班的學生、能不能送出（後端送出照樣擋）
     */
    myAccess: z.enum(['edit', 'read', 'none']).optional(),
  })
  .openapi('AcademyExamClass');

const AcademyExamScoreSummarySchema = z
  .object({
    averageScore: z.number().nullable(),
    highestScore: z.number().nullable(),
    lowestScore: z.number().nullable(),
    absentCount: z.number().int(),
    recordedCount: z.number().int(),
  })
  .openapi('AcademyExamScoreSummary');

const AcademyExamDetailSchema = z
  .object({
    id: DbUuidSchema,
    name: z.string(),
    examType: AcademyExamTypeSchema,
    status: AcademyExamStatusSchema,
    examDate: z.string(),
    totalScore: z.number(),
    passScore: z.number().nullable(),
    scopeNote: z.string().nullable(),
    campusId: DbUuidSchema.nullable(),
    campusName: z.string().nullable(),
    subjectId: DbUuidSchema.nullable(),
    subjectName: z.string().nullable(),
    classes: z.array(AcademyExamClassSchema),
    summary: AcademyExamScoreSummarySchema,
    createdBy: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('AcademyExamDetail');

const CreateAcademyExamSchema = z
  .object({
    name: z.string().min(1).max(200),
    examType: AcademyExamTypeSchema,
    subjectId: DbUuidSchema.nullable().optional(),
    campusId: DbUuidSchema.nullable().optional(),
    examDate: z.string().date(),
    totalScore: z.number().min(0).max(9999).optional(),
    // null = 未設，沿用「總分 × 60%」的既有退路（見 score-threshold.util.ts）
    passScore: z.number().min(0).max(9999).nullable().optional(),
    scopeNote: z.string().max(5000).nullable().optional(),
    classIds: z.array(DbUuidSchema).min(1),
  })
  .openapi('CreateAcademyExam');

const UpdateAcademyExamSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    examType: AcademyExamTypeSchema.optional(),
    subjectId: DbUuidSchema.nullable().optional(),
    campusId: DbUuidSchema.nullable().optional(),
    examDate: z.string().date().optional(),
    totalScore: z.number().min(0).max(9999).optional(),
    passScore: z.number().min(0).max(9999).nullable().optional(),
    scopeNote: z.string().max(5000).nullable().optional(),
    classIds: z.array(DbUuidSchema).min(1).optional(),
  })
  .openapi('UpdateAcademyExam');

export interface AcademyScoreListRow {
  studentId: string;
  studentName: string;
  studentGrade: string | null;
  score: number | null;
  status: 'scored' | 'absent' | 'makeup';
  notes: string | null;
  updatedAt: string | null;
  classIds: string[];
}

interface EnrollmentRowInput {
  student_id: string;
  class_id: string | null;
  students: unknown;
}

interface ScoredRowInput {
  student_id: string;
  score: number | null;
  status: 'scored' | 'absent' | 'makeup';
  notes: string | null;
  updated_at: string | null;
  students: unknown;
}

/**
 * 把「這場考試的在籍學生」與「已登錄的成績」合併成成績登錄畫面的列。
 *
 * classIds 是**陣列**：一個學生可能同時在這場考試的多個班級裡（例如數學 A 班 + 數學進階班）。
 * 取第一個命中的班級會讓「按班級篩選」漏掉跨班學生 —— 明明有成績卻找不到人。
 */
export function buildAcademyScoreRows(
  enrolledStudents: readonly EnrollmentRowInput[],
  scoredRows: readonly ScoredRowInput[],
): AcademyScoreListRow[] {
  const studentMap = new Map<string, AcademyScoreListRow>();

  for (const row of enrolledStudents) {
    const student = pickRelationFirst(row.students) as { name?: string; grade?: string } | null;
    const existing = studentMap.get(row.student_id);
    // 同一學生在多個班級各有一筆 enrollment —— classIds 要累積而不是覆蓋
    const classIds = existing ? [...existing.classIds] : [];
    if (row.class_id && !classIds.includes(row.class_id)) classIds.push(row.class_id);

    studentMap.set(row.student_id, {
      studentId: row.student_id,
      studentName: student?.name ?? existing?.studentName ?? '',
      studentGrade: student?.grade ?? existing?.studentGrade ?? null,
      score: existing?.score ?? null,
      status: existing?.status ?? 'scored',
      notes: existing?.notes ?? null,
      updatedAt: existing?.updatedAt ?? null,
      classIds,
    });
  }

  for (const row of scoredRows) {
    const student = pickRelationFirst(row.students) as { name?: string; grade?: string } | null;
    const existingRow = studentMap.get(row.student_id);
    studentMap.set(row.student_id, {
      studentId: row.student_id,
      studentName: student?.name ?? existingRow?.studentName ?? '',
      studentGrade: student?.grade ?? existingRow?.studentGrade ?? null,
      score: row.score,
      status: row.status,
      notes: row.notes,
      updatedAt: row.updated_at,
      // 成績那一輪不知道班級，沿用 enrollment 那一輪累積的結果
      classIds: existingRow?.classIds ?? [],
    });
  }

  return Array.from(studentMap.values()).sort((a, b) => {
    const aTs = a.updatedAt ? Date.parse(a.updatedAt) : Number.NaN;
    const bTs = b.updatedAt ? Date.parse(b.updatedAt) : Number.NaN;
    const aHasTs = Number.isFinite(aTs);
    const bHasTs = Number.isFinite(bTs);

    if (aHasTs && bHasTs) return bTs - aTs;
    if (aHasTs) return -1;
    if (bHasTs) return 1;
    return a.studentName.localeCompare(b.studentName, 'zh-Hant');
  });
}

const AcademyScoreSchema = z
  .object({
    studentId: DbUuidSchema,
    studentName: z.string(),
    studentGrade: z.string().nullable(),
    score: z.number().nullable(),
    status: ScoreStatusSchema,
    notes: z.string().nullable(),
    updatedAt: z.string().nullable(),
    // 一個學生可能同時在這場考試的多個班級裡（例如數學 A 班 + 數學進階班），
    // 所以是陣列而非單一 classId —— 取第一個會讓「按班級篩選」漏掉跨班的學生。
    classIds: z.array(DbUuidSchema),
  })
  .openapi('AcademyScore');

const AcademyScoreListResponseSchema = z
  .object({
    data: z.array(AcademyScoreSchema),
  })
  .openapi('AcademyScoreListResponse');

const BatchUpsertScoresSchema = z
  .object({
    scores: z
      .array(
        z.object({
          studentId: DbUuidSchema,
          score: z.number().min(0).max(9999).nullable(),
          status: ScoreStatusSchema,
          notes: z.string().max(5000).nullable().optional(),
        }),
      )
      .min(1)
      // 上限（#2232）：一張名冊（學生×科目）實務上幾百列；沒上限的話異常輸入整串進 DB
      .max(2000),
  })
  .openapi('BatchUpsertScores');

const app = new OpenAPIHono<AppEnv>();

interface ExamListRow {
  id: string;
  name: string;
  exam_type: 'quiz' | 'mock_exam' | 'placement_test';
  status: 'active' | 'closed';
  exam_date: string;
  total_score: number;
  pass_score: number | null;
  scope_note: string | null;
  campus_id: string | null;
  subject_id: string | null;
  created_at: string;
  updated_at: string;
  subjects?: { name: string | null } | Array<{ name: string | null }> | null;
  academy_exam_classes?: Array<{
    class_id: string;
    classes?:
      | { name: string | null; course_id: string }
      | Array<{ name: string | null; course_id: string }>
      | null;
  }> | null;
  academy_scores?: Array<{ count: number | null }> | null;
}

interface ExamClassRow {
  class_id: string;
  classes?:
    | {
        name: string | null;
        campuses?: { name: string | null } | Array<{ name: string | null }> | null;
        courses?: { name: string | null } | Array<{ name: string | null }> | null;
      }
    | Array<{
        name: string | null;
        campuses?: { name: string | null } | Array<{ name: string | null }> | null;
        courses?: { name: string | null } | Array<{ name: string | null }> | null;
      }>
    | null;
}

interface AcademyScoreRow {
  score: number | null;
  status: 'scored' | 'absent' | 'makeup';
}

function pickRelationFirst<T>(value: T | T[] | null | undefined): T | null {
  if (!value) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

function toNumberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return null;
}

/**
 * 及格線合不合法 —— 跟 migration 的 `academy_exams_pass_score_range` CHECK
 * 是同一條規則，**這裡先擋一次是為了給友善的錯誤訊息**，不是取代 DB constraint
 * （DB 那道才是真正的最後防線，這裡漏接的話還有它兜底）。
 *
 * `null` / `undefined` 一律合法 —— 那是「未設」，不是「設成 0」。
 */
export function isPassScoreValid(
  passScore: number | null | undefined,
  totalScore: number,
): boolean {
  if (passScore === null || passScore === undefined) return true;
  return passScore >= 0 && passScore <= totalScore;
}

/**
 * 這場考試在不在 org 裡、**也在呼叫者的分校範圍內**（#2493 W4／R5）。範圍外＝不存在（null → 404）。
 * 讀單筆、改、刪、關、開、讀寫成績都經過這裡 —— 原本只看 org，受限管理員用 id 就碰得到別校的考試。
 * 判準同列表（`applyCampusFilter('campus_id')`）：`campus_id` 為 null 的全機構考試對受限者也是範圍外。
 * `campusScope` 為 null（不受限管理員、老師）不多擋；老師另由 `examInScope` 限在任課班。
 */
async function ensureExamOwnedByOrg(
  supabase: AppEnv['Variables']['supabase'],
  examId: string,
  orgId: string,
  campusScope: CampusScope,
): Promise<{
  id: string;
  name: string;
  status: 'active' | 'closed';
  created_by: string | null;
  total_score: number;
  exam_date: string;
} | null> {
  const { data, error } = await supabase
    .from('academy_exams')
    .select('id, name, status, created_by, total_score, exam_date, campus_id')
    .eq('id', examId)
    .eq('org_id', orgId)
    .maybeSingle();

  if (error || !data) {
    return null;
  }
  const campusId = (data as { campus_id: string | null }).campus_id;
  if (campusScope !== null && !(campusId && campusScope.includes(campusId))) {
    return null;
  }

  return {
    id: data.id,
    name: data.name,
    status: data.status,
    created_by: (data as { created_by?: string | null }).created_by ?? null,
    total_score: (data as { total_score: number }).total_score,
    exam_date: (data as { exam_date: string }).exam_date,
  };
}

/**
 * 這個請求的考試範圍。**管理員不受限，老師只碰自己固定任課的班**
 * （`schedules.teacher_id`，不含代課 —— 跟聯絡簿／教務日誌共用 `lib/teacher-scope.ts`）。
 *
 * `taught` 是**現任或將任**的班 —— 寫入（建立、改、登錄成績）只看它。前任只讀、只限任期內考的
 * （#2049 R2，`tenure` + 考試日期）。管理員拿到空的但 `isAdmin` 是 true，兩者要一起看。
 */
type ExamScope = {
  isAdmin: boolean;
  taught: string[];
  tenure: TeachingTenure;
  /** 老師身分的 staff id（列表的 scope embed 用）；不是老師＝null */
  staffId: string | null;
};

async function loadExamScope(
  supabase: AppEnv['Variables']['supabase'],
  params: { orgId: string; userId: string; roles: readonly string[] },
): Promise<ExamScope | { forbidden: true }> {
  const scope = await loadTeachingScope(supabase, {
    orgId: params.orgId,
    userId: params.userId,
    roles: params.roles,
  });
  if ('forbidden' in scope) return { forbidden: true };

  const tenure: TeachingTenure = scope.teacherStaffId
    ? await loadTenure(supabase, params.orgId, scope.teacherStaffId)
    : { current: [], past: new Map() };
  return {
    isAdmin: params.roles.includes('admin'),
    taught: [...tenure.current],
    tenure,
    staffId: scope.teacherStaffId ?? null,
  };
}

/**
 * 這位老師碰不碰得到這場考試 —— **參加班級裡有沒有自己任課的班**，不看誰建的。
 * 登錄成績本來就是老師的工作，別人建的考試只要含自己的班就要看得到。
 * `read`：現任，或前任而考試日在任期內；`write`：只有現任（前任唯讀，#2049 裁定 b）。
 */
async function examInScope(
  supabase: AppEnv['Variables']['supabase'],
  examId: string,
  scope: ExamScope,
  mode: 'read' | 'write',
): Promise<boolean> {
  if (scope.isAdmin) return true;
  const classIds = await examClassIds(supabase, examId);
  if (mode === 'write') return classIds.some((classId) => scope.taught.includes(classId));
  if (scope.tenure.past.size === 0) return classIds.some((id) => scope.taught.includes(id));

  const { data } = await supabase
    .from('academy_exams')
    .select('exam_date')
    .eq('id', examId)
    .maybeSingle();
  const examDate = (data as { exam_date?: string } | null)?.exam_date ?? null;
  return classIds.some((classId) => canReadOn(scope.tenure, classId, examDate));
}

/**
 * 能不能動考試本體（改內容、標記完成、重開、刪除）。管理員不限；老師要**自己建的**（A3：別人建的只能登成績 ——
 * 一場可以跨班，刪除會 CASCADE 掉其他班的成績，而老師看不到那些班），**而且現在還教其中一班**（跟登成績同一個
 * 判準；前任、班結束 30 天後只能看，#3543）。回 null＝可以
 */
async function examManageDenied(
  supabase: AppEnv['Variables']['supabase'],
  exam: { id: string; created_by: string | null },
  scope: ExamScope,
  user: { roles: readonly string[]; userId: string },
): Promise<{ error: string; code: string } | null> {
  if (!canManageAcademyExam({ ...user, createdBy: exam.created_by })) {
    return { error: '只能修改自己建立的考試', code: 'NOT_EXAM_OWNER' };
  }
  if (!(await examInScope(supabase, exam.id, scope, 'write'))) {
    return { error: '這場考試的班你已經沒有在教，只能看', code: 'EXAM_OUT_OF_SCOPE' };
  }
  return null;
}

const ACCESS = { current: 'edit', past: 'read', none: 'none' } as const;
const accessOf = (t: TenureOnDate) => ACCESS[t];

/** 某場考試目前的參加班級 */
async function examClassIds(
  supabase: AppEnv['Variables']['supabase'],
  examId: string,
): Promise<string[]> {
  const { data } = await supabase
    .from('academy_exam_classes')
    .select('class_id')
    .eq('exam_id', examId);

  return (data ?? []).map((row: { class_id: string }) => row.class_id);
}

/** 參加班都在 org 裡、**也都在呼叫者的分校範圍內**（#2493 W4：原本只看 org，開得出掛別校班的考試） */
async function ensureClassesInOrg(
  supabase: AppEnv['Variables']['supabase'],
  orgId: string,
  classIds: readonly string[],
  campusScope: CampusScope,
): Promise<boolean> {
  if (classIds.length === 0) {
    return true;
  }

  const dedupedClassIds = Array.from(new Set(classIds));
  let query = supabase.from('classes').select('id').eq('org_id', orgId).in('id', dedupedClassIds);
  // 直接套 applyCampusFilter 會 TS2589（同 enrollments/validation.ts 的 findClassInScope）
  const campusIds = campusFilterIds(campusScope, null);
  if (campusIds) query = query.in('campus_id', [...campusIds]);
  const { data, error } = await query;

  if (error) {
    return false;
  }

  return (data ?? []).length === dedupedClassIds.length;
}

/**
 * 範圍內全部 active、考試日已經到了的考試（todo-count、todo-by-class 的候選；還沒考的登不了，不算待登錄 #3370）。撈齊，不被 max_rows（1000）截斷（#2228）
 */
async function loadActiveExams(
  supabase: AppEnv['Variables']['supabase'],
  orgId: string,
  campusScope: ReturnType<typeof getCampusScope>,
  campusId: string | undefined,
): Promise<{ exams: Array<{ id: string; examDate: string }>; error: unknown }> {
  const { rows, error } = await fetchAllPages((from, to) => {
    let query = supabase
      .from('academy_exams')
      .select('id, exam_date')
      .eq('org_id', orgId)
      .eq('status', 'active')
      .lte('exam_date', getCurrentTaipeiDateString());
    query = applyCampusFilter(query, 'campus_id', campusScope, campusId);
    return query.order('id').range(from, to);
  });
  return {
    exams: (rows as Array<{ id: string; exam_date: string }>).map((row) => ({
      id: row.id,
      examDate: row.exam_date,
    })),
    error,
  };
}

const listRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['AcademyExams'],
  summary: '取得補習班考試列表',
  request: {
    query: z.object({
      search: z.string().optional(),
      status: AcademyExamStatusSchema.optional(),
      campus_id: DbUuidSchema.optional(),
      subject_id: DbUuidSchema.optional(),
      class_id: DbUuidSchema.optional(),
      date_from: z.string().date().optional(),
      date_to: z.string().date().optional(),
      // `todo` 的語意 2026-09-06 起是「**還沒登完**」（N < M），不再是「一筆都沒有」。
      // `todoLevel` 把它切成兩級：`none` = 一筆都沒有（高），`partial` = 登到一半（低）。
      // 不合併成一級的理由：告警量會上升（現在完全看不到「登到一半」的那些），
      // 一級化會讓原本最急的那類被稀釋進去。
      todo: QueryBooleanSchema.optional(),
      todoLevel: z.enum(['none', 'partial']).optional(),
      order: z.enum(['date_asc', 'date_desc']).default('date_desc').optional(),
      page: z.coerce.number().int().min(1).default(1).optional(),
      pageSize: z.coerce.number().int().min(1).max(200).default(20).optional(),
    }),
  },
  responses: {
    200: {
      description: '考試列表',
      content: {
        'application/json': {
          schema: AcademyExamListResponseSchema,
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
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(listRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const {
    search,
    status,
    campus_id: campusId,
    subject_id: subjectId,
    class_id: classId,
    date_from: dateFrom,
    date_to: dateTo,
    todo = false,
    todoLevel,
    order = 'date_desc',
    page = 1,
    pageSize = 20,
  } = c.req.valid('query');
  const isDateAsc = order === 'date_asc';

  const scope = await loadExamScope(supabase, {
    orgId,
    userId: c.get('userId'),
    roles: c.get('roles') ?? [],
  });
  if ('forbidden' in scope) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }

  // 老師只看得到「參加班級裡有自己任課的班」的考試。沒有任何班就回空 —— 不是回全部。
  // 前任的班只看考試日在任期內的（#2049 R2）
  const teacher = scope.isAdmin ? null : scope;
  if (
    teacher &&
    (!teacher.staffId || (teacher.taught.length === 0 && teacher.tenure.past.size === 0))
  ) {
    return c.json({ data: [], meta: { total: 0, page, pageSize } }, 200);
  }

  // `class_id` 參數走 embed、在 DB 端篩（#2229）——原本先撈該班考試 id 再 `.in('id', …)`。
  // 另一個別名，跟老師的 `scope` embed 互不縮小：語意同原本「跟任課範圍取交集」
  const classEmbed = classId ? ', cls:academy_exam_classes!inner(class_id)' : '';
  /** 列表條件（候選與主查詢共用同一份，不各寫一次） */
  const applyListFilters = <
    Q extends {
      ilike(column: string, pattern: string): Q;
      eq(column: string, value: string): Q;
      gte(column: string, value: string): Q;
      lte(column: string, value: string): Q;
      in(column: string, values: string[]): Q;
    },
  >(
    q: Q,
  ): Q => {
    let next = q;
    if (search?.trim()) next = next.ilike('name', `%${search.trim()}%`);
    // 待登錄：還沒考的不算（#3370），跟 loadActiveExams 同一個條件
    if (todo) next = next.eq('status', 'active').lte('exam_date', getCurrentTaipeiDateString());
    else if (status) next = next.eq('status', status);
    next = applyCampusFilter(next, 'campus_id', getCampusScope(c), campusId);
    if (subjectId) next = next.eq('subject_id', subjectId);
    if (dateFrom) next = next.gte('exam_date', dateFrom);
    if (dateTo) next = next.lte('exam_date', dateTo);
    if (classId) next = next.eq('cls.class_id', classId);
    return next;
  };

  let query = supabase
    .from('academy_exams')
    .select(
      `
      id,
      name,
      exam_type,
      status,
      exam_date,
      total_score,
      pass_score,
      scope_note,
      campus_id,
      subject_id,
      created_at,
      updated_at,
      subjects(name),
      academy_exam_classes(class_id, classes(name, course_id)),
      academy_scores(count)${classEmbed}
    `,
      { count: 'exact' },
    )
    .eq('org_id', orgId);
  query = applyListFilters(query);
  const pageQuery = (ids: string[]) =>
    supabase
      .from('academy_exams')
      .select(
        `
        id,
        name,
        exam_type,
        status,
        exam_date,
        total_score,
        pass_score,
        scope_note,
        campus_id,
        subject_id,
        created_at,
        updated_at,
        subjects(name),
        academy_exam_classes(class_id, classes(name, course_id)),
        academy_scores(count)
      `,
      )
      .eq('org_id', orgId)
      .in('id', ids);

  // todo 模式會先為所有候選考試算一次分母，那份結果涵蓋分頁後的這一頁，
  // 不需要再算第二次
  let expectedCounts: Map<string, number> | null = null;
  const from = (page - 1) * pageSize;
  let jsPage: { ids: string[]; total: number } | null = null;

  // 候選＋JS 切頁：todo（待辦是 JS 判的，#2228）與老師（前任任期窗口是 JS 判的，#2229）。
  // 其餘（管理員、非 todo）維持 DB 分頁
  if (todo || teacher) {
    // 老師範圍放進 embed：這場考試裡**這位老師排過課的班**，在 DB 端篩，不帶任何 id 清單（#2229）。
    // 原本先撈「現任＋歷任班的歷年考試 id」再 `.in('id', …)` 塞回來 —— 隨年資累積必 414，
    // 而那支前置查詢不看 error，失敗時老師看到空列表
    const scopeEmbed = teacher
      ? ', scope:academy_exam_classes!inner(class_id, classes!inner(schedules!inner(teacher_id)))'
      : '';
    // 候選撈齊（fetchAllPages），不被 max_rows 截斷；分校範圍跟主查詢同一份 `applyListFilters`
    const candidates = await fetchAllPages((rangeFrom, rangeTo) => {
      let candidateQuery = supabase
        .from('academy_exams')
        // 分母要用每場自己的考試日算，任期窗口也是 —— `exam_date` 一起帶回來
        .select(`id, exam_date${scopeEmbed}${classEmbed}`)
        .eq('org_id', orgId);
      if (teacher) {
        candidateQuery = candidateQuery.eq('scope.classes.schedules.teacher_id', teacher.staffId!);
      }
      return applyListFilters(candidateQuery)
        .order('exam_date', { ascending: isDateAsc })
        .order('id', { ascending: isDateAsc })
        .range(rangeFrom, rangeTo);
    });
    if (candidates.error) {
      return c.json({ error: (candidates.error as Error).message, code: 'DB_ERROR' }, 500);
    }
    type CandidateRow = { id: string; exam_date: string; scope?: Array<{ class_id: string }> };
    // 任期窗口（考試日落在那一班的任期內）是跨表的日期比較，embed 表達不了 ——
    // 在這裡用既有 `canReadOn` 濾候選列，規則只有 `teacher-scope.ts` 一份
    const visible = (candidates.rows as CandidateRow[]).filter(
      (row) =>
        !teacher ||
        (row.scope ?? []).some((link) => canReadOn(teacher.tenure, link.class_id, row.exam_date)),
    );
    const candidateExams = visible.map((row) => ({ id: row.id, examDate: row.exam_date }));

    let pageSource = candidateExams.map((exam) => exam.id);
    if (todo) {
      // N（已登錄）與 M（分母）同一支 loader 撈 —— #949 前這裡另查一次 `academy_scores`，是重複的
      const examCounts = await loadAcademyExamCounts(getAuth(c).pool, orgId, candidateExams);
      const recordedByExam = examCounts.recorded;
      expectedCounts = examCounts.expected;
      pageSource = candidateExams
        .filter((exam) => {
          const level = classifyAcademyExamTodo(
            recordedByExam.get(exam.id) ?? 0,
            expectedCounts?.get(exam.id) ?? 0,
          );
          if (level === null) return false;
          return todoLevel === undefined || level === todoLevel;
        })
        .map((exam) => exam.id);
    }

    // 在這裡照候選的排序切頁，主查詢只取本頁（下面切 ID_CHUNK 一批）
    jsPage = { ids: pageSource.slice(from, from + pageSize), total: pageSource.length };
    if (jsPage.ids.length === 0) {
      return c.json({ data: [], meta: { total: jsPage.total, page, pageSize } }, 200);
    }
  }

  let fetched: ExamListRow[];
  let count: number | null = null;
  if (jsPage) {
    // 本頁 id 切 ID_CHUNK（100）一批。**「≤ pageSize 200 就有界」不成立**：200 個 uuid（~7.4KB）加上
    // 這條長 select 就 414（#2262 契約實測 URI too long）。最多 2 支，任一失敗整支回錯，不回半頁
    const batches = await Promise.all(
      Array.from({ length: Math.ceil(jsPage.ids.length / ID_CHUNK) }, (_, i) =>
        pageQuery(jsPage!.ids.slice(i * ID_CHUNK, (i + 1) * ID_CHUNK)),
      ),
    );
    const failed = batches.find((batch) => batch.error);
    if (failed?.error) {
      return c.json({ error: failed.error.message, code: 'DB_ERROR' }, 500);
    }
    fetched = batches.flatMap((batch) => (batch.data ?? []) as ExamListRow[]);
  } else {
    const result = await query
      .range(from, from + pageSize - 1)
      .order('exam_date', { ascending: isDateAsc, nullsFirst: false });
    if (result.error) {
      return c.json({ error: result.error.message, code: 'DB_ERROR' }, 500);
    }
    fetched = (result.data ?? []) as unknown as ExamListRow[];
    count = result.count;
  }
  // todo 模式照切頁時的順序排回去（同一天的考試，主查詢的排序不保證跟候選一樣）
  const pageRows = jsPage
    ? jsPage.ids.flatMap((id) => fetched.filter((row) => row.id === id))
    : fetched;
  const counts =
    expectedCounts ??
    (
      await loadAcademyExamCounts(
        getAuth(c).pool,
        orgId,
        pageRows.map((row) => ({ id: row.id, examDate: row.exam_date })),
      )
    ).expected;

  const rows = pageRows.map((row) => {
    const subject = pickRelationFirst(row.subjects);
    const classes = (row.academy_exam_classes ?? [])
      .map((link) => {
        const cls = pickRelationFirst(link.classes);
        return {
          id: link.class_id,
          name: cls?.name ?? '',
          courseId: cls?.course_id ?? '',
          ...(teacher && {
            myAccess: accessOf(tenureOn(teacher.tenure, link.class_id, row.exam_date)),
          }),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
    const scoreCount = row.academy_scores?.[0]?.count ?? 0;
    // 這一頁的每一筆都在 `counts` 裡（它是照 pageRows 或候選集算出來的），
    // 所以這個 `?? 0` 走不到 —— 留著只是為了不讓型別逼出一個 non-null 斷言
    const expectedCount = counts.get(row.id) ?? 0;

    return {
      id: row.id,
      name: row.name,
      examType: row.exam_type,
      status: row.status,
      examDate: row.exam_date,
      totalScore: row.total_score,
      passScore: row.pass_score,
      scopeNote: row.scope_note,
      campusId: row.campus_id,
      subjectId: row.subject_id,
      subjectName: subject?.name ?? null,
      classCount: classes.length,
      classes,
      scoreCount,
      expectedCount,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });

  return c.json(
    {
      data: rows,
      meta: {
        total: jsPage ? jsPage.total : (count ?? 0),
        page,
        pageSize,
      },
    },
    200,
  );
});

const todoCountRoute = createRoute({
  method: 'get',
  path: '/todo-count',
  tags: ['AcademyExams'],
  summary: '取得補習班考試待登錄數量',
  request: {
    // 跟列表同一個分校參數：考試管理頁的開場與「待登錄」分頁數要跟頂欄分校走（#2962 第 2 列）
    query: z.object({ campus_id: DbUuidSchema.optional() }),
  },
  responses: {
    200: {
      description: '成功',
      content: {
        'application/json': {
          // `count` = `none + partial`，維持既有欄位不動；兩級分開回，
          // 橫幅才能一次拿到「一筆都沒有」與「登到一半」而不用打兩次
          schema: z.object({
            count: z.number().int().min(0),
            none: z.number().int().min(0),
            partial: z.number().int().min(0),
          }),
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
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(todoCountRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');

  // **分校範圍要跟列表一致。** 橫幅原本數的是全機構，而列表套 `applyCampusFilter`
  // —— 被指派單一分校的管理員因此會看到「有 5 場尚未登錄」然後點進去只有 2 場。
  // 這跟這支工單要修的「告警數字跟落地頁對不上」是同一族，順手收掉。
  // 頂欄分校（`campus_id`，只能縮小範圍）也要跟列表一樣帶進來：只套權限範圍時，全機構管理員在
  // 景美頁看到的是全機構的「N 場還沒登成績」，清單卻只列景美（#2962，同 #2924 A21 一族）
  const { campus_id: campusId } = c.req.valid('query');
  const active = await loadActiveExams(supabase, orgId, getCampusScope(c), campusId);
  if (active.error) {
    return c.json({ error: (active.error as Error).message, code: 'DB_ERROR' }, 500);
  }
  const activeExams = active.exams;
  if (activeExams.length === 0) {
    return c.json({ count: 0, none: 0, partial: 0 }, 200);
  }

  // N（已登錄）與 M（分母）同一支 loader 撈 —— #949 前這裡另查一次 `academy_scores`，是重複的
  const { expected: expectedCounts, recorded: recordedByExam } = await loadAcademyExamCounts(
    getAuth(c).pool,
    orgId,
    activeExams,
  );

  // **跟列表的 `todo` 過濾走同一支 `classifyAcademyExamTodo`** ——
  // 判定各寫一份的話，「告警說 3 場、點進去篩出 8 場」是遲早的事
  let none = 0;
  let partial = 0;
  for (const exam of activeExams) {
    const level = classifyAcademyExamTodo(
      recordedByExam.get(exam.id) ?? 0,
      expectedCounts.get(exam.id) ?? 0,
    );
    if (level === 'none') none += 1;
    else if (level === 'partial') partial += 1;
  }

  return c.json({ count: none + partial, none, partial }, 200);
});

const todoByClassRoute = createRoute({
  method: 'get',
  path: '/todo-by-class',
  tags: ['AcademyExams'],
  summary: '每班的待登錄場數＋最早那場（成績班級視圖用，#1782）',
  request: {
    query: z.object({
      campus_id: DbUuidSchema.optional(),
    }),
  },
  responses: {
    200: {
      description: '只列有待登錄的班',
      content: {
        'application/json': {
          schema: z.object({
            data: z.array(
              z.object({
                classId: z.string(),
                count: z.number().int().min(1),
                firstExamId: z.string(),
              }),
            ),
          }),
        },
      },
    },
    403: {
      description: '權限不足',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    400: {
      description: '查詢失敗',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

/**
 * 取代班級視圖原本「每班一支 `GET /?class_id=…&todo=true&pageSize=1`」的 N+1（#1782）。
 *
 * **範圍跟列表一樣**：考試照 `applyCampusFilter` 收在分校範圍內（`campus_id` 只能縮小）；
 * 老師只看參加班級裡有自己任課班的考試，**而且只回自己任課的班** —— 列表帶 `class_id`
 * 時是跟任課範圍取交集，這裡沒有 `class_id`，等於把每一班都交集一次。
 *
 * 判準跟列表的 `todo` 同一支 `classifyAcademyExamTodo`，而且是**考試層級**的：一場考試
 * 沒登完，它的每個參加班都算一場待登錄（跟原本逐班查列表得到的數字相同）。
 */
app.openapi(todoByClassRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const { campus_id: campusId } = c.req.valid('query');

  const scope = await loadExamScope(supabase, {
    orgId,
    userId: c.get('userId'),
    roles: c.get('roles') ?? [],
  });
  if ('forbidden' in scope) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }

  const active = await loadActiveExams(supabase, orgId, getCampusScope(c), campusId);
  if (active.error) {
    return c.json({ error: (active.error as Error).message, code: 'DB_ERROR' }, 500);
  }
  if (active.exams.length === 0) {
    return c.json({ data: [] }, 200);
  }

  // 參加班跟 N／M 同一支 loader 撈（#2228）—— 原本這裡另發一支 `academy_exam_classes .in(exam_id)`，
  // 全部 active 考試的 id 塞進 URL，跟 loader 裡那支是同一份資料
  const {
    expected,
    recorded,
    classesByExam: allClassesByExam,
  } = await loadAcademyExamCounts(getAuth(c).pool, orgId, active.exams);
  const classesByExam = new Map<string, string[]>();
  for (const [examId, classIds] of allClassesByExam) {
    // 沒有任課班的老師在這裡就被濾成空 —— 回空，不是回全部
    const visible = scope.isAdmin ? classIds : classIds.filter((id) => scope.taught.includes(id));
    if (visible.length > 0) classesByExam.set(examId, visible);
  }
  // 老師：沒有自己班的考試不算
  const candidates = active.exams.filter((exam) => classesByExam.has(exam.id));

  // 由早到晚，同一天照 id —— 第一個碰到的就是該班「最早那場」（徽章連過去的登錄頁）
  const todoExams = candidates
    .filter(
      (exam) =>
        classifyAcademyExamTodo(recorded.get(exam.id) ?? 0, expected.get(exam.id) ?? 0) !== null,
    )
    .sort((a, b) => a.examDate.localeCompare(b.examDate) || a.id.localeCompare(b.id));

  const byClass = new Map<string, { classId: string; count: number; firstExamId: string }>();
  for (const exam of todoExams) {
    for (const classId of classesByExam.get(exam.id) ?? []) {
      const entry = byClass.get(classId);
      if (entry) entry.count += 1;
      else byClass.set(classId, { classId, count: 1, firstExamId: exam.id });
    }
  }

  return c.json({ data: [...byClass.values()] }, 200);
});

const getRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['AcademyExams'],
  summary: '取得補習班考試單筆',
  request: {
    params: z.object({
      id: DbUuidSchema,
    }),
  },
  responses: {
    200: {
      description: '考試明細',
      content: {
        'application/json': {
          schema: z.object({ data: AcademyExamDetailSchema }),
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
  },
});

app.openapi(getRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const { id } = c.req.valid('param');

  const scope = await loadExamScope(supabase, {
    orgId,
    userId: c.get('userId'),
    roles: c.get('roles') ?? [],
  });
  if ('forbidden' in scope) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }
  if (!(await examInScope(supabase, id, scope, 'read'))) {
    return c.json({ error: '沒有這場考試的權限', code: 'EXAM_OUT_OF_SCOPE' }, 403);
  }
  // #2493 R5：分校範圍外的考試跟不存在一樣
  if (!(await ensureExamOwnedByOrg(supabase, id, orgId, getCampusScope(c)))) {
    return c.json({ error: '找不到考試事件', code: 'NOT_FOUND' }, 404);
  }

  const { data: examRow, error: examError } = await supabase
    .from('academy_exams')
    .select(
      `
      id,
      name,
      exam_type,
      status,
      exam_date,
      total_score,
      pass_score,
      scope_note,
      campus_id,
      subject_id,
      created_by,
      created_at,
      updated_at,
      subjects(name),
      campuses(name)
    `,
    )
    .eq('id', id)
    .eq('org_id', orgId)
    .maybeSingle();

  if (examError || !examRow) {
    return c.json({ error: '找不到考試事件', code: 'NOT_FOUND' }, 404);
  }

  const [{ data: classRows, error: classError }, { data: scoreRows, error: scoreError }] =
    await Promise.all([
      supabase
        .from('academy_exam_classes')
        .select('class_id, classes(name, campuses(name), courses(name))')
        .eq('exam_id', id),
      supabase.from('academy_scores').select('score, status').eq('exam_id', id),
    ]);

  if (classError || scoreError) {
    return c.json({ error: classError?.message ?? scoreError?.message ?? '查詢失敗' }, 400);
  }

  const classes = ((classRows ?? []) as ExamClassRow[]).map((row) => {
    const classRel = pickRelationFirst(row.classes);
    return {
      classId: row.class_id,
      className: classRel?.name ?? '',
      campusName: pickRelationFirst(classRel?.campuses)?.name ?? null,
      courseName: pickRelationFirst(classRel?.courses)?.name ?? null,
      ...(scope.isAdmin
        ? {}
        : { myAccess: accessOf(tenureOn(scope.tenure, row.class_id, examRow.exam_date)) }),
    };
  });

  const typedScoreRows = (scoreRows ?? []) as AcademyScoreRow[];
  const scoreNumbers = typedScoreRows
    .map((row) => toNumberOrNull(row.score))
    .filter((value): value is number => value !== null);

  const averageScore =
    scoreNumbers.length > 0
      ? Number(
          (scoreNumbers.reduce((sum, score) => sum + score, 0) / scoreNumbers.length).toFixed(2),
        )
      : null;
  const highestScore = scoreNumbers.length > 0 ? Math.max(...scoreNumbers) : null;
  const lowestScore = scoreNumbers.length > 0 ? Math.min(...scoreNumbers) : null;
  const absentCount = typedScoreRows.filter((row) => row.status === 'absent').length;

  const subject = pickRelationFirst(examRow.subjects);
  const campus = pickRelationFirst(
    (
      examRow as unknown as {
        campuses?: { name: string | null } | Array<{ name: string | null }> | null;
      }
    ).campuses,
  );

  return c.json(
    {
      data: {
        id: examRow.id,
        name: examRow.name,
        examType: examRow.exam_type,
        status: examRow.status,
        examDate: examRow.exam_date,
        totalScore: examRow.total_score,
        passScore: examRow.pass_score,
        scopeNote: examRow.scope_note,
        campusId: examRow.campus_id,
        campusName: campus?.name ?? null,
        subjectId: examRow.subject_id,
        subjectName: subject?.name ?? null,
        classes,
        summary: {
          averageScore,
          highestScore,
          lowestScore,
          absentCount,
          recordedCount: typedScoreRows.length,
        },
        createdBy: examRow.created_by,
        createdAt: examRow.created_at,
        updatedAt: examRow.updated_at,
      },
    },
    200,
  );
});

const createRouteDef = createRoute({
  method: 'post',
  path: '/',
  tags: ['AcademyExams'],
  summary: '建立補習班考試事件',
  request: {
    body: {
      content: {
        'application/json': {
          schema: CreateAcademyExamSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: '建立成功',
      content: {
        'application/json': {
          schema: z.object({ data: z.object({ id: DbUuidSchema }) }),
        },
      },
    },
    403: {
      description: '權限不足',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    400: {
      description: '建立失敗',
      content: {
        'application/json': {
          schema: ErrorSchema,
        },
      },
    },
    500: { description: 'DB 錯誤', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

app.openapi(createRouteDef, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const body = c.req.valid('json');

  // 分校範圍在寫入路徑上也要成立（body 不在 campusRequestGuard 的視野內）
  // #2493 W4：受限者不能開全機構考試（campusId 省略／null）—— 開了自己也看不到，參加班卻在範圍內
  if (
    !isCampusAllowed(getCampusScope(c), body.campusId) ||
    (getCampusScope(c) !== null && !body.campusId)
  ) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  const scope = await loadExamScope(supabase, {
    orgId,
    userId: c.get('userId'),
    roles: c.get('roles') ?? [],
  });
  if ('forbidden' in scope) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }

  const requested = Array.from(new Set(body.classIds));
  // 老師建考試時參加班級只能是自己任課的班 —— 沒有這條，「可以建考試」就變成
  // 「可以把任何班拉進自己的考試」，而那看起來完全像正常操作
  const resolved = resolveExamClassIds({
    isAdmin: scope.isAdmin,
    current: [],
    requested,
    taught: scope.taught,
  });
  if ('error' in resolved) {
    return c.json({ error: '只能選自己任課的班', code: resolved.error }, 403);
  }
  const classIds = resolved.classIds;

  const isClassValid = await ensureClassesInOrg(supabase, orgId, classIds, getCampusScope(c));
  if (!isClassValid) {
    return c.json({ error: '包含不合法的 classIds', code: 'INVALID_CLASS_IDS' }, 400);
  }

  const totalScore = body.totalScore ?? 100;
  if (!isPassScoreValid(body.passScore, totalScore)) {
    return c.json({ error: '及格線不能超過總分，也不能是負數', code: 'INVALID_PASS_SCORE' }, 400);
  }

  const insertExam = {
    org_id: orgId,
    name: body.name.trim(),
    exam_type: body.examType,
    subject_id: body.subjectId ?? null,
    campus_id: body.campusId ?? null,
    exam_date: body.examDate,
    total_score: totalScore,
    pass_score: body.passScore ?? null,
    scope_note: body.scopeNote ?? null,
    status: 'active' as const,
    created_by: userId,
  };

  const { data: exam, error: examError } = await supabase
    .from('academy_exams')
    .insert(insertExam)
    .select('id, name')
    .single();

  if (examError || !exam) {
    return c.json({ error: examError?.message ?? '建立考試失敗', code: 'DB_ERROR' }, 500);
  }

  if (classIds.length > 0) {
    const { error: classesError } = await supabase.from('academy_exam_classes').insert(
      classIds.map((classId) => ({
        exam_id: exam.id,
        class_id: classId,
      })),
    );

    if (classesError) {
      await supabase.from('academy_exams').delete().eq('id', exam.id).eq('org_id', orgId);
      return c.json({ error: classesError.message, code: 'DB_ERROR' }, 500);
    }
  }

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'academy_exam',
      resourceId: exam.id,
      resourceName: exam.name,
      action: 'academy_exam.create',
      details: {
        examType: body.examType,
        examDate: body.examDate,
        classCount: classIds.length,
      },
    },
    waitUntilFrom(c),
  );

  return c.json({ data: { id: exam.id } }, 201);
});

const updateRouteDef = createRoute({
  method: 'put',
  path: '/{id}',
  tags: ['AcademyExams'],
  summary: '更新補習班考試事件',
  request: {
    params: z.object({ id: DbUuidSchema }),
    body: {
      content: {
        'application/json': {
          schema: UpdateAcademyExamSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: '更新成功',
      content: {
        'application/json': {
          schema: z.object({ success: z.boolean() }),
        },
      },
    },
    403: {
      description: '權限不足',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    400: {
      description: '更新失敗',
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

app.openapi(updateRouteDef, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');

  const existing = await ensureExamOwnedByOrg(supabase, id, orgId, getCampusScope(c));
  if (!existing) {
    return c.json({ error: '找不到考試事件', code: 'NOT_FOUND' }, 404);
  }

  const scope = await loadExamScope(supabase, {
    orgId,
    userId,
    roles: c.get('roles') ?? [],
  });
  if ('forbidden' in scope) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }

  const denied = await examManageDenied(supabase, existing, scope, {
    roles: c.get('roles') ?? [],
    userId,
  });
  if (denied) return c.json(denied, 403);

  if (body.classIds) {
    // 老師可以加自己任課的班，但**不能移除自己沒任課的班** ——
    // 管理員事後把別班加進來，老師把它踢掉會刪掉別班的成績
    const resolved = resolveExamClassIds({
      isAdmin: scope.isAdmin,
      current: await examClassIds(supabase, id),
      requested: body.classIds,
      taught: scope.taught,
    });
    if ('error' in resolved) {
      return c.json({ error: '參加班級超出可管理範圍', code: resolved.error }, 403);
    }

    const isClassValid = await ensureClassesInOrg(
      supabase,
      orgId,
      resolved.classIds,
      getCampusScope(c),
    );
    if (!isClassValid) {
      return c.json({ error: '包含不合法的 classIds', code: 'INVALID_CLASS_IDS' }, 400);
    }
  }

  // passScore 跟 totalScore 誰有值就用誰 —— 這個請求沒帶 totalScore 的話，
  // 及格線要對照的是資料庫裡現有的總分，不是憑空當成 100
  if (body.passScore !== undefined) {
    const totalScore = body.totalScore ?? existing.total_score;
    if (!isPassScoreValid(body.passScore, totalScore)) {
      return c.json({ error: '及格線不能超過總分，也不能是負數', code: 'INVALID_PASS_SCORE' }, 400);
    }
  }

  // PATCH 的分校是「搬家」——同樣要擋，否則受限管理員可以把考試搬出自己的範圍
  if (
    body.campusId !== undefined &&
    (!isCampusAllowed(getCampusScope(c), body.campusId) ||
      (getCampusScope(c) !== null && !body.campusId))
  ) {
    return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
  }

  // 已經有成績的考試不能改到今天以後（#3370）：不然就成了「還沒考就有成績」
  if (
    body.examDate &&
    body.examDate !== existing.exam_date &&
    body.examDate > getCurrentTaipeiDateString()
  ) {
    const { count, error: countError } = await supabase
      .from('academy_scores')
      .select('id', { count: 'exact', head: true })
      .eq('exam_id', id);
    if (countError) return c.json({ error: countError.message, code: 'DB_ERROR' }, 500);
    if ((count ?? 0) > 0) {
      return c.json(
        { error: '已經有成績，考試日期不能改到今天以後', code: 'EXAM_DATE_HAS_SCORES' },
        400,
      );
    }
  }

  const updates: Record<string, unknown> = {};
  if (body.name !== undefined) updates['name'] = body.name.trim();
  if (body.examType !== undefined) updates['exam_type'] = body.examType;
  if (body.subjectId !== undefined) updates['subject_id'] = body.subjectId;
  if (body.campusId !== undefined) updates['campus_id'] = body.campusId;
  if (body.examDate !== undefined) updates['exam_date'] = body.examDate;
  if (body.totalScore !== undefined) updates['total_score'] = body.totalScore;
  if (body.passScore !== undefined) updates['pass_score'] = body.passScore;
  if (body.scopeNote !== undefined) updates['scope_note'] = body.scopeNote;

  if (Object.keys(updates).length > 0) {
    const { error: updateError } = await supabase
      .from('academy_exams')
      .update(updates)
      .eq('id', id)
      .eq('org_id', orgId);

    if (updateError) {
      return c.json({ error: updateError.message, code: 'DB_ERROR' }, 500);
    }
  }

  if (body.classIds) {
    const dedupedClassIds = Array.from(new Set(body.classIds));

    const { error: deleteError } = await supabase
      .from('academy_exam_classes')
      .delete()
      .eq('exam_id', id);

    if (deleteError) {
      return c.json({ error: deleteError.message, code: 'DB_ERROR' }, 500);
    }

    if (dedupedClassIds.length > 0) {
      const { error: insertError } = await supabase.from('academy_exam_classes').insert(
        dedupedClassIds.map((classId) => ({
          exam_id: id,
          class_id: classId,
        })),
      );

      if (insertError) {
        return c.json({ error: insertError.message, code: 'DB_ERROR' }, 500);
      }
    }
  }

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'academy_exam',
      resourceId: id,
      resourceName: existing.name,
      action: 'academy_exam.update',
      details: {
        updatedFields: Object.keys(updates),
        classIdsReplaced: body.classIds !== undefined,
      },
    },
    waitUntilFrom(c),
  );

  return c.json({ success: true }, 200);
});

const deleteRouteDef = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['AcademyExams'],
  summary: '刪除補習班考試事件',
  request: {
    params: z.object({ id: DbUuidSchema }),
  },
  responses: {
    200: {
      description: '刪除成功',
      content: {
        'application/json': {
          schema: z.object({ success: z.boolean() }),
        },
      },
    },
    403: {
      description: '權限不足',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    400: {
      description: '不可刪除有成績的考試',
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

app.openapi(deleteRouteDef, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id } = c.req.valid('param');

  const existing = await ensureExamOwnedByOrg(supabase, id, orgId, getCampusScope(c));
  if (!existing) {
    return c.json({ error: '找不到考試事件', code: 'NOT_FOUND' }, 404);
  }

  const scope = await loadExamScope(supabase, {
    orgId,
    userId,
    roles: c.get('roles') ?? [],
  });
  if ('forbidden' in scope) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }
  const denied = await examManageDenied(supabase, existing, scope, {
    roles: c.get('roles') ?? [],
    userId,
  });
  if (denied) return c.json(denied, 403);

  const { count: scoreCount, error: scoreCountError } = await supabase
    .from('academy_scores')
    .select('id', { count: 'exact', head: true })
    .eq('exam_id', id);

  if (scoreCountError) {
    return c.json({ error: scoreCountError.message, code: 'DB_ERROR' }, 500);
  }

  if ((scoreCount ?? 0) > 0) {
    return c.json({ error: '已有成績紀錄，無法刪除', code: 'HAS_SCORES' }, 400);
  }

  const { error: deleteError } = await supabase
    .from('academy_exams')
    .delete()
    .eq('id', id)
    .eq('org_id', orgId);

  if (deleteError) {
    return c.json({ error: deleteError.message, code: 'DB_ERROR' }, 500);
  }

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'academy_exam',
      resourceId: id,
      resourceName: existing.name,
      action: 'academy_exam.delete',
      details: {
        status: existing.status,
      },
    },
    waitUntilFrom(c),
  );

  return c.json({ success: true }, 200);
});

const listScoresRoute = createRoute({
  method: 'get',
  path: '/{id}/scores',
  tags: ['AcademyExams'],
  summary: '取得考試成績列表',
  request: {
    params: z.object({ id: DbUuidSchema }),
  },
  responses: {
    200: {
      description: '成績列表',
      content: {
        'application/json': {
          schema: AcademyScoreListResponseSchema,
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

app.openapi(listScoresRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const { id } = c.req.valid('param');

  const scope = await loadExamScope(supabase, {
    orgId,
    userId: c.get('userId'),
    roles: c.get('roles') ?? [],
  });
  if ('forbidden' in scope) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }
  if (!(await examInScope(supabase, id, scope, 'read'))) {
    return c.json({ error: '沒有這場考試的權限', code: 'EXAM_OUT_OF_SCOPE' }, 403);
  }

  const exam = await ensureExamOwnedByOrg(supabase, id, orgId, getCampusScope(c));
  if (!exam) {
    return c.json({ error: '找不到考試事件', code: 'NOT_FOUND' }, 404);
  }

  const { data: examClasses, error: examClassesError } = await supabase
    .from('academy_exam_classes')
    .select('class_id')
    .eq('exam_id', id);

  if (examClassesError) {
    return c.json({ error: examClassesError.message, code: 'DB_ERROR' }, 500);
  }

  const classIds = (examClasses ?? []).map((row) => row.class_id);

  const { data: enrollmentRows, error: enrolledStudentsError } =
    classIds.length > 0
      ? await supabase
          .from('enrollments')
          .select(
            `student_id, class_id, ${ENROLLMENT_RANGE_COLUMNS}, ${CLASS_END_EMBED}, students(name, grade)`,
          )
          .eq('org_id', orgId)
          // **排除 `void`，保留 `withdrawal`**：作廢是「這筆報名不算數」，
          // 退班是「他真的來過然後走了」—— 後者在考試日還在籍就該出現在名單上
          .neq('status', 'void')
          .in('class_id', classIds)
      : { data: [], error: null };

  if (enrolledStudentsError) {
    return c.json({ error: enrolledStudentsError.message, code: 'DB_ERROR' }, 500);
  }

  // **考試日在籍，不是「現在在籍」**（issue #424 使用者裁定）。
  // 原本這裡是 `.eq('status', 'active')`，於是考完才轉入的學生會出現在名單上、
  // 永遠顯示「未登錄」而且補不了，而考試日前退班的人則會回溯消失。
  // 判斷跟應登人數共用 `isOnExamRoster`，不在這裡再寫一次日期比較。
  const candidates = (enrollmentRows ?? []) as unknown as Array<
    ExamEnrollmentRow & { students: unknown }
  >;
  const daySlots = await loadDaySlots(() => getAuth(c).pool, orgId, candidates, [exam.exam_date]);
  const enrolledStudents = candidates.filter((row) =>
    isOnExamRoster(row, row.class_id, exam.exam_date, daySlots),
  );

  const { data: scoredRows, error: scoredRowsError } = await supabase
    .from('academy_scores')
    .select('student_id, score, status, notes, updated_at, students(name, grade)')
    .eq('exam_id', id)
    .order('updated_at', { ascending: false });

  if (scoredRowsError) {
    return c.json({ error: scoredRowsError.message, code: 'DB_ERROR' }, 500);
  }

  const data = buildAcademyScoreRows(enrolledStudents, scoredRows ?? []);

  return c.json({ data }, 200);
});

const upsertScoresRoute = createRoute({
  method: 'post',
  path: '/{id}/scores',
  tags: ['AcademyExams'],
  summary: '批次登錄/更新成績',
  request: {
    params: z.object({ id: DbUuidSchema }),
    body: {
      content: {
        'application/json': {
          schema: BatchUpsertScoresSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: '登錄成功',
      content: {
        'application/json': {
          schema: z.object({
            success: z.boolean(),
            affected: z.number().int().min(0),
            // 被清空而刪掉的列數（#886）
            removed: z.number().int().min(0),
          }),
        },
      },
    },
    403: {
      description: '權限不足',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    400: {
      description: '資料錯誤',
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
    500: {
      description: '成績與操作紀錄同一個交易，任何一步失敗就整筆回滾（#1931）',
      content: { 'application/json': { schema: ErrorSchema } },
    },
  },
});

app.openapi(upsertScoresRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');

  const scope = await loadExamScope(supabase, {
    orgId,
    userId,
    roles: c.get('roles') ?? [],
  });
  if ('forbidden' in scope) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }
  if (!(await examInScope(supabase, id, scope, 'write'))) {
    return c.json({ error: '沒有這場考試的權限', code: 'EXAM_OUT_OF_SCOPE' }, 403);
  }

  const exam = await ensureExamOwnedByOrg(supabase, id, orgId, getCampusScope(c));
  if (!exam) {
    return c.json({ error: '找不到考試事件', code: 'NOT_FOUND' }, 404);
  }

  // 完成後仍可修改（#1931，照 A6 scores）：每一筆修改的舊值→新值跟成績同一個交易進操作紀錄

  const studentIds = Array.from(new Set(body.scores.map((item) => item.studentId)));

  // 老師只能登錄自己任課班的學生。這場考試可能跨班，其中有他不任課的班 ——
  // 「看得到這場考試」不等於「可以碰這場考試的每一個學生」。
  // 而且要是**這場的參加班**：任課班 A 的學生不能登進只考 B 班的考試（#3225）
  if (!scope.isAdmin) {
    const examClasses = await examClassIds(supabase, id);
    const writable = scope.taught.filter((classId) => examClasses.includes(classId));
    // 學生 id 分段送（#2232）；讀不到就回錯，不吞成「全部不在範圍」
    const { data: allowedRows, error: allowedError } = await inChunks<{ student_id: string }>(
      studentIds,
      (part) =>
        supabase
          .from('enrollments')
          .select('student_id')
          .eq('org_id', orgId)
          .in('class_id', writable)
          .in('student_id', part),
    );
    if (allowedError) {
      return c.json({ error: allowedError.message, code: 'DB_ERROR' }, 500);
    }
    const allowed = new Set(
      (allowedRows ?? []).map((row: { student_id: string }) => row.student_id),
    );
    const outOfScope = studentIds.filter((studentId) => !allowed.has(studentId));
    if (outOfScope.length > 0) {
      return c.json({ error: '包含非自己任課班的學生', code: 'STUDENT_OUT_OF_SCOPE' }, 403);
    }
  }

  // #2493 W4：受限管理員只能登錄範圍內的學生（同列表的 studentInScope 判準）——
  // 考試在範圍內，不代表 body 裡的每個 studentId 都是
  const campusScope = getCampusScope(c);
  if (scope.isAdmin && campusScope !== null) {
    const { data: scopedRows, error: scopedError } = await inChunks<{
      id: string;
      enrollments: unknown;
    }>(studentIds, (part) =>
      supabase
        .from('students')
        .select('id, enrollments(classes(campus_id))')
        .eq('org_id', orgId)
        .in('id', part),
    );
    if (scopedError) return c.json({ error: scopedError.message, code: 'DB_ERROR' }, 500);
    const inScope = new Set(
      (scopedRows ?? [])
        .filter((row) => studentInScope(row.enrollments, campusScope))
        .map((row) => row.id),
    );
    if (studentIds.some((studentId) => !inScope.has(studentId))) {
      return c.json({ error: '包含不在你分校範圍內的學生', code: 'STUDENT_OUT_OF_SCOPE' }, 403);
    }
  }

  const { data: students, error: studentsError } = await inChunks(studentIds, (part) =>
    supabase.from('students').select('id').eq('org_id', orgId).in('id', part),
  );

  if (studentsError) {
    return c.json({ error: studentsError.message, code: 'DB_ERROR' }, 500);
  }

  if ((students ?? []).length !== studentIds.length) {
    return c.json({ error: '存在不屬於此機構的 studentId', code: 'INVALID_STUDENT_IDS' }, 400);
  }

  // **清空分數的那些列要刪掉，不是把欄位設成 null**（#886）。
  // `scoreCount` 數的是列數，所以留著一列 null 的話「已登錄」不會歸零，
  // 而考試的刪除守衛（`HAS_SCORES`）也就永遠解不開。
  // 判準的陷阱（缺考／補考的 null 不是清空）住在 `splitScoreMutations` 裡。
  const { toUpsert, toDelete } = splitScoreMutations(body.scores);

  // 成績與操作紀錄要全有或全無，不退回 supabase-js 逐句寫（pg-pool-writes rule 6）
  const pool = getAuth(c).pool;
  if (!pool) return c.json({ error: '儲存失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
  const userName = await loadDisplayName(supabase, orgId, userId);

  let result;
  try {
    result = await writeExamScores(pool, {
      kind: 'academy',
      orgId,
      userId,
      userName,
      examId: id,
      examName: exam.name,
      toUpsert: toUpsert.map((item) => ({
        studentId: item.studentId,
        score: item.score,
        status: item.status,
        notes: item.notes ?? null,
      })),
      toDelete: toDelete.map((item) => ({ studentId: item.studentId })),
    });
  } catch (err) {
    console.error('[academy-exams] 寫入成績失敗，已整筆回滾', err);
    return c.json({ error: '儲存失敗，成績沒有變動', code: 'DB_ERROR' }, 500);
  }
  if (result.status === 'not-found') {
    return c.json({ error: '找不到考試事件', code: 'NOT_FOUND' }, 404);
  }
  if (result.status === 'not-held') return c.json(examNotHeldError(result.examDate), 400);

  return c.json({ success: true, affected: toUpsert.length, removed: toDelete.length }, 200);
});

const closeRoute = createRoute({
  method: 'patch',
  path: '/{id}/close',
  tags: ['AcademyExams'],
  summary: '結束考試（active -> closed）',
  request: {
    params: z.object({ id: DbUuidSchema }),
  },
  responses: {
    200: {
      description: '更新成功',
      content: {
        'application/json': {
          schema: z.object({ success: z.boolean() }),
        },
      },
    },
    403: {
      description: '權限不足',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    400: {
      description: '狀態錯誤',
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

app.openapi(closeRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id } = c.req.valid('param');

  const existing = await ensureExamOwnedByOrg(supabase, id, orgId, getCampusScope(c));
  if (!existing) {
    return c.json({ error: '找不到考試事件', code: 'NOT_FOUND' }, 404);
  }

  const scope = await loadExamScope(supabase, {
    orgId,
    userId,
    roles: c.get('roles') ?? [],
  });
  if ('forbidden' in scope) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }
  const denied = await examManageDenied(supabase, existing, scope, {
    roles: c.get('roles') ?? [],
    userId,
  });
  if (denied) return c.json(denied, 403);

  if (existing.status !== 'active') {
    return c.json({ error: '僅 active 可結束', code: 'INVALID_STATUS' }, 400);
  }

  const { error } = await supabase
    .from('academy_exams')
    .update({ status: 'closed' })
    .eq('id', id)
    .eq('org_id', orgId);

  if (error) {
    return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
  }

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'academy_exam',
      resourceId: id,
      resourceName: existing.name,
      action: 'academy_exam.close',
    },
    waitUntilFrom(c),
  );

  return c.json({ success: true }, 200);
});

const reopenRoute = createRoute({
  method: 'patch',
  path: '/{id}/reopen',
  tags: ['AcademyExams'],
  summary: '重新開啟考試（closed -> active）',
  request: {
    params: z.object({ id: DbUuidSchema }),
  },
  responses: {
    200: {
      description: '更新成功',
      content: {
        'application/json': {
          schema: z.object({ success: z.boolean() }),
        },
      },
    },
    403: {
      description: '權限不足',
      content: { 'application/json': { schema: ErrorSchema } },
    },
    400: {
      description: '狀態錯誤',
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

app.openapi(reopenRoute, async (c) => {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const { id } = c.req.valid('param');

  const existing = await ensureExamOwnedByOrg(supabase, id, orgId, getCampusScope(c));
  if (!existing) {
    return c.json({ error: '找不到考試事件', code: 'NOT_FOUND' }, 404);
  }

  const scope = await loadExamScope(supabase, {
    orgId,
    userId,
    roles: c.get('roles') ?? [],
  });
  if ('forbidden' in scope) {
    return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
  }
  const denied = await examManageDenied(supabase, existing, scope, {
    roles: c.get('roles') ?? [],
    userId,
  });
  if (denied) return c.json(denied, 403);

  if (existing.status !== 'closed') {
    return c.json({ error: '僅 closed 可重新開啟', code: 'INVALID_STATUS' }, 400);
  }

  const { error } = await supabase
    .from('academy_exams')
    .update({ status: 'active' })
    .eq('id', id)
    .eq('org_id', orgId);

  if (error) {
    return c.json({ error: error.message, code: 'DB_ERROR' }, 500);
  }

  logAudit(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'academy_exam',
      resourceId: id,
      resourceName: existing.name,
      action: 'academy_exam.reopen',
    },
    waitUntilFrom(c),
  );

  return c.json({ success: true }, 200);
});

export default app;
