import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../../index';
import type { ChildDb } from '../../lib/child-db';
import { ENROLLABLE_CLASS_SELECT, isTrialClass } from '../../lib/catalog-class';
import { isChildAllowed, isParentRole } from '../../lib/child-scope';
import { getCurrentTaipeiDateString } from '../../lib/taipei-date';
import { DbUuidSchema } from '../../lib/validation';
import { waitUntilFrom } from '../../lib/wait-until';

/**
 * 家長端試聽申請（#1120；specs/parent/trial.md、flows/trial.md）。
 * 寫入與參考資料的形狀同 `enrollment-requests.ts`（kb/wiki/architecture/parent-data-scope.md 二之一）。
 *
 * - **一列一門課**：一次可選多門，拆成多列整批寫（`insertMany`，任一列越權整批不送）。
 * - **不扣名額、不檢查額滿**：試聽算不算名額使用者尚未裁（#1120）。
 * - **沒有取消端點**：規格寫「若需取消，請電話聯繫補習班」，由管理員代標。
 * - **選班不選課程**（擁有者 12-08）：班要是「可試聽班」（`isTrialClass`：可報名且開放試聽；家長端不看開放線上報名），
 *   寫 `class_id`＋由班推的 `course_id`。行政安排試聽時班已經定了，只剩選堂。同一門課一次只能選一個班
 *   （進行中的試聽一門課一筆，migration 的 partial unique）。
 */

const StatusSchema = z.enum(['pending', 'scheduled', 'completed', 'cancelled']);

const TrialRequestSchema = z
  .object({
    id: DbUuidSchema,
    studentId: DbUuidSchema,
    studentName: z.string().nullable(),
    courseId: DbUuidSchema,
    /** 申請的班（擁有者 12-08 起家長選班）；班被刪了是 null */
    classId: DbUuidSchema.nullable(),
    courseName: z.string().nullable(),
    status: StatusSchema,
    preferredTimes: z.string().nullable(),
    note: z.string().nullable(),
    createdAt: z.string().nullable(),
    /**
     * 安排好的試聽（12-07 提案第二段）：試聽哪一班、哪幾堂（日期排序）。還沒安排 → 班 null、堂空陣列。
     * 堂之後被取消的話 `cancelled` 是 true
     */
    className: z.string().nullable(),
    sessions: z.array(
      z.object({
        date: z.string(),
        startTime: z.string(),
        endTime: z.string(),
        cancelled: z.boolean(),
      }),
    ),
    /**
     * 課程所屬分校（#1727 Q-b）：試聽沒有取消鈕，要取消或改時間得打電話給分校。
     * 分校讀不到或沒填電話 → null，家長端寫「請打電話給補習班」不放號碼
     */
    campusName: z.string().nullable(),
    campusPhone: z.string().nullable(),
  })
  .openapi('ParentTrialRequest');

const CreateSchema = z
  .object({
    studentId: DbUuidSchema,
    classIds: z.array(DbUuidSchema).min(1).max(10),
    preferredTimes: z.string().max(200).optional(),
    note: z.string().max(500).optional(),
  })
  .openapi('CreateParentTrialRequest');

const ErrorSchema = z
  .object({ error: z.string(), code: z.string() })
  .openapi('ParentTrialRequestError');

export const SELECT =
  'id, student_id, course_id, class_id, status, preferred_times, note, created_at, trial_class:classes(name), trial_sessions(sessions(session_date, start_time, end_time, status)), students(name), courses(name, campus_id)';

/** 送出前查課程：停開檢查＋回應的分校（寫入回來的列不一定帶課程 embed） */
export const COURSE_SELECT = 'id, is_active, campus_id';

/** 進行中的試聽 —— 同門課只能一筆（migration 的 partial unique） */
const OPEN_STATUSES = ['pending', 'scheduled'];

type Embed =
  | { name?: string | null; campus_id?: string | null }
  | Array<{ name?: string | null; campus_id?: string | null }>
  | null
  | undefined;
const embedOne = (value: Embed) => (Array.isArray(value) ? value[0] : value) ?? null;
const embedName = (value: Embed) => embedOne(value)?.name ?? null;

type Campus = { name: string | null; phone: string | null };

/** 列上的課程所屬分校（名稱、電話）。走 orgRef：分校是參考資料，不是孩子的資料 */
async function campusesOf(childDb: ChildDb, rows: Record<string, unknown>[]) {
  const ids = [
    ...new Set(
      rows
        .map((row) => embedOne(row['courses'] as Embed)?.campus_id)
        .filter((id): id is string => !!id),
    ),
  ];
  if (!ids.length) return { campuses: new Map<string, Campus>(), error: null };
  const { data, error } = await childDb.orgRef('campuses').select('id, name, phone').in('id', ids);
  const campuses = new Map(
    ((data ?? []) as unknown as Array<{ id: string } & Campus>).map((c) => [c.id, c]),
  );
  return { campuses, error };
}

function toResponse(row: Record<string, unknown>, campuses: Map<string, Campus>) {
  const campusId = embedOne(row['courses'] as Embed)?.campus_id;
  const campus = campusId ? campuses.get(campusId) : undefined;
  return {
    id: row['id'] as string,
    studentId: row['student_id'] as string,
    studentName: embedName(row['students'] as Embed),
    courseId: row['course_id'] as string,
    classId: (row['class_id'] as string | null) ?? null,
    courseName: embedName(row['courses'] as Embed),
    status: row['status'] as z.infer<typeof StatusSchema>,
    preferredTimes: (row['preferred_times'] as string | null) ?? null,
    note: (row['note'] as string | null) ?? null,
    createdAt: (row['created_at'] as string | null) ?? null,
    className: embedName(row['trial_class'] as Embed),
    sessions: ((row['trial_sessions'] as Array<{ sessions: unknown }> | null | undefined) ?? [])
      .map((ts) => (Array.isArray(ts.sessions) ? ts.sessions[0] : ts.sessions) as Row | null)
      .filter((x): x is Row => !!x)
      .map((x) => ({
        date: x['session_date'] as string,
        startTime: hhmm(x['start_time']) ?? '',
        endTime: hhmm(x['end_time']) ?? '',
        cancelled: x['status'] === 'cancelled',
      }))
      .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime)),
    campusName: campus?.name ?? null,
    campusPhone: campus?.phone?.trim() || null,
  };
}

type Row = Record<string, unknown>;

/** DB 的 time 是 `HH:MM:SS`，回 `HH:MM` */
const hhmm = (t: unknown) => (typeof t === 'string' ? t.slice(0, 5) : null);

const notParent = { error: '不是家長身分', code: 'NOT_PARENT' } as const;
const duplicate = { error: '這門課已經有一筆試聽在處理中', code: 'DUPLICATE_REQUEST' } as const;

const app = new OpenAPIHono<AppEnv>();

// GET /api/me/trial-requests
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Parent'],
    summary: '家長：我的孩子的試聽申請',
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': { schema: z.object({ data: z.array(TrialRequestSchema) }) },
        },
      },
      403: { description: '不是家長', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    if (!isParentRole(c.get('roles'))) return c.json(notParent, 403);

    const { data, error } = await c
      .get('childDb')
      .from('trial_requests', 'student_id')
      .select(SELECT);
    if (error) return c.json({ error: '讀取試聽申請失敗', code: 'FETCH_FAILED' }, 500);
    const raw = (data ?? []) as unknown as Record<string, unknown>[];
    const { campuses, error: campusError } = await campusesOf(c.get('childDb'), raw);
    if (campusError) return c.json({ error: '讀取試聽申請失敗', code: 'FETCH_FAILED' }, 500);

    // 最新在上（規格）。ponytail: 記憶體排序，理由同 enrollment-requests
    const rows = raw
      .map((row) => toResponse(row, campuses))
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
    return c.json({ data: rows }, 200);
  },
);

// POST /api/me/trial-requests
app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['Parent'],
    summary: '家長：送出試聽申請（可多門課，一門一筆）',
    request: { body: { content: { 'application/json': { schema: CreateSchema } } } },
    responses: {
      201: {
        description: '已送出',
        content: {
          'application/json': { schema: z.object({ data: z.array(TrialRequestSchema) }) },
        },
      },
      403: {
        description: '不是家長、或不是自己的孩子',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      400: {
        description: 'SAME_COURSE：同一門課選了兩個班',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      404: { description: '班級不存在', content: { 'application/json': { schema: ErrorSchema } } },
      409: {
        description: 'CLASS_NOT_OPEN／ALREADY_ENROLLED／DUPLICATE_REQUEST',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    if (!isParentRole(c.get('roles'))) return c.json(notParent, 403);
    const body = c.req.valid('json');
    const childDb = c.get('childDb');
    const classIds = [...new Set(body.classIds)];

    if (!isChildAllowed(c.get('studentScope'), body.studentId)) {
      return c.json({ error: '不是你的孩子', code: 'NOT_YOUR_CHILD' }, 403);
    }

    const classes = await childDb
      .orgRef('classes')
      .select(ENROLLABLE_CLASS_SELECT)
      .in('id', classIds);
    if (classes.error) return c.json({ error: '讀取班級失敗', code: 'SERVER_ERROR' }, 500);
    const classRows = (classes.data ?? []) as unknown as Row[];
    if (classRows.length !== classIds.length) {
      return c.json({ error: '班級不存在', code: 'CLASS_NOT_FOUND' }, 404);
    }
    const today = getCurrentTaipeiDateString();
    if (classRows.some((row) => !isTrialClass(row, today, false))) {
      return c.json({ error: '有班目前不開放試聽', code: 'CLASS_NOT_OPEN' }, 409);
    }
    const courseOf = new Map(
      classRows.map((row) => [row['id'] as string, row['course_id'] as string]),
    );
    const courseIds = [...new Set(courseOf.values())];
    if (courseIds.length !== classIds.length) {
      return c.json({ error: '同一門課選一個班試聽就好', code: 'SAME_COURSE' }, 400);
    }

    const [courses, enrolled, open] = await Promise.all([
      childDb.orgRef('courses').select(COURSE_SELECT).in('id', courseIds),
      // 規格「排除孩子已報名的課程」：在籍、待繳費、停權（#3641）的班所屬的課
      childDb
        .from('enrollments', 'student_id')
        .select('classes(course_id)')
        .eq('student_id', body.studentId)
        .in('status', ['active', 'pending_payment', 'suspended']),
      childDb
        .from('trial_requests', 'student_id')
        .select('id', { count: 'exact', head: true })
        .eq('student_id', body.studentId)
        .in('course_id', courseIds)
        .in('status', OPEN_STATUSES),
    ]);
    if (courses.error || enrolled.error || open.error) {
      return c.json({ error: '讀取課程狀態失敗', code: 'SERVER_ERROR' }, 500);
    }
    // 分校用（課程在不在、停不停用已經由「可試聽班」判過）
    const found = (courses.data ?? []) as unknown as Array<{
      id: string;
      is_active: boolean;
      campus_id: string | null;
    }>;

    const enrolledCourseIds = new Set(
      (
        (enrolled.data ?? []) as unknown as Array<{
          classes: { course_id?: string } | Array<{ course_id?: string }> | null;
        }>
      )
        .map((row) => (Array.isArray(row.classes) ? row.classes[0] : row.classes)?.course_id)
        .filter((id): id is string => !!id),
    );
    if (courseIds.some((id) => enrolledCourseIds.has(id))) {
      return c.json({ error: '孩子已經在上其中一門課', code: 'ALREADY_ENROLLED' }, 409);
    }
    if ((open.count ?? 0) > 0) return c.json(duplicate, 409);

    const { data, error, outOfScope } = await childDb
      .from('trial_requests', 'student_id')
      .insertMany(
        classIds.map((classId) => ({
          student_id: body.studentId,
          class_id: classId,
          course_id: courseOf.get(classId)!,
          status: 'pending',
          preferred_times: body.preferredTimes ?? null,
          note: body.note ?? null,
          requested_by: c.get('userId'),
        })),
        SELECT,
      );
    if (outOfScope) return c.json({ error: '不是你的孩子', code: 'NOT_YOUR_CHILD' }, 403);
    if (error || !data) {
      // 並發送出：檢查都過了，partial unique index 擋下第二批
      if ((error as { code?: string } | null)?.code === '23505') return c.json(duplicate, 409);
      return c.json({ error: '送出試聽申請失敗', code: 'SERVER_ERROR' }, 500);
    }

    // #1731：通知分校管理員，同一次送出（多門課）合成一則（計畫席 10-19 Q7 (b)）。背景跑、失敗不擋
    const rows = data as Record<string, unknown>[];
    const job = childDb.notifyRequests(
      'trial',
      rows.map((r) => r['id'] as string),
    );
    const wu = waitUntilFrom(c);
    if (wu) wu(job);
    else await job;

    // 分校讀不到不擋送出（已經寫進去了）：這次回應少電話，列表重抓會有
    // 寫入回來的列不一定帶課程 embed：分校用剛剛查過的課程補上
    const campusOf = new Map(found.map((course) => [course.id, course.campus_id]));
    const withCourse = rows.map((row) => ({
      ...row,
      courses: {
        ...(embedOne(row['courses'] as Embed) ?? {}),
        campus_id: campusOf.get(row['course_id'] as string) ?? null,
      },
    }));
    const { campuses } = await campusesOf(childDb, withCourse);
    return c.json({ data: withCourse.map((row) => toResponse(row, campuses)) }, 201);
  },
);

export default app;
