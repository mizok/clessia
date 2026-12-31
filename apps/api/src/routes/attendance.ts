import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { waitUntilFrom } from '../lib/wait-until';
import { resolveTeacherScope } from './attendance/teacher-scope';
import type { AppEnv } from '../index';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { assertAttendanceWindow } from '../lib/attendance-window-check';
import { noticeWaivedAttended } from '../lib/waived-attended';
import { teacherCanReadEvent } from '../lib/attendance-read-scope';
import { sessionSummarySelect, summariseSessionsWithArrived } from '../lib/session-summary';
import { annotateArrivals, checkinCoversSession } from '../lib/session-arrivals';
import { loadAttendanceModes } from '../lib/attendance-mode';
import { removeDailyCheckin, writeDailyCheckin } from '../lib/daily-checkin-write';
import { queueArrivalCancel, queueArrivalNotice } from '../lib/notify-arrival';
import { completeTakenSessions } from '../lib/session-completion';
import { resolveRecordedByRole } from '../lib/recorded-by-role';
import {
  LEAVE_WINDOW_COLUMNS,
  leaveCoversSession,
  toLeaveWindow,
} from '../lib/leave-covers-session';
import { splitReplacedRecords } from '../lib/leave-attendance';
import { buildStudentDay } from '../lib/student-day';
import { requireRoles } from '../middleware/auth';
import { isCancelledSession, toSessionRows } from '../lib/cancelled-session';
import {
  ENROLLED_STATUSES,
  ENROLLED_STATUS_OR,
  ENDED_WITH_CLASS_OR,
  ENROLLMENT_RANGE_COLUMNS,
  rosterStateOf,
  toEnrollmentRange,
  type EnrollmentRangeRow,
  type EnrollmentSpan,
  type PauseKind,
  type RosterSession,
  type SessionSlot,
} from '../lib/session-roster';
import { trialSessionsOfStudentOn, trialStudentsOfSession } from '../lib/trial-roster';
import { formatAuditSessionResourceName, logAudit } from '../utils/audit';
import {
  teacherAttendanceWriteAccess,
  type TeacherAttendanceWriteAccess,
} from '../lib/attendance-write-scope';

/** 老師寫出勤被擋時的回應。兩種原因要說得出差別：一個是「不是你的課」、一個是「這間由行政點名」 */
function teacherWriteDenied(access: Exclude<TeacherAttendanceWriteAccess, 'ok'>) {
  return access === 'not-responsible'
    ? { error: '本機構由行政人員負責點名，老師端只能查看', code: 'NOT_RESPONSIBLE' }
    : { error: '這不是你的課堂', code: 'FORBIDDEN' };
}
import { applyCampusFilter, getCampusScope } from '../lib/campus-scope';
import { resourceCampusAllowed } from '../lib/campus-write-guard';
import { outOfCampusScope } from './students/read-scope';
import {
  ATTENDANCE_SELECT,
  flattenAttendanceRow,
  toAttendanceResponse,
} from '../lib/attendance-query';
import { DbUuidSchema } from '../lib/validation';
import { hasSessionEndedByNow } from '../lib/session-end-time';
import { sliceDerivedPage } from '../lib/derived-page';
import {
  applyAttendanceTakenFilter,
  ensureAttendanceSessionEvents,
  type AttendanceSessionStatus,
} from '../lib/attendance-session-events';
import type { PostgrestSingleResponse } from '@supabase/supabase-js';
import type {
  AttendanceRecordWithEmbeds,
  AuditEventSource,
  EventForBatchWrite,
  EventForCheckin,
  EventForRoster,
  RecordEventRef,
  RosterEnrollmentRow,
  StudentDayEnrollmentRow,
} from './attendance/rows';

/** R3 A（#3229）：停課堂一律不收出勤寫入，恢復上課後才點（rules/session-status-rules.md） */
const SESSION_CANCELLED = { error: '這堂課已停課，恢復上課後才能點名', code: 'SESSION_CANCELLED' };

/** 停權、繳費前的課（擁有者 R47，#3402）：真的有來上的由行政補登，沒有缺席、請假可言。null＝清掉補登 */
function pauseRefusal(pause: PauseKind, roles: readonly string[], status: string | null) {
  const label = pause === 'suspended' ? '停權期間' : '繳費前';
  if (!roles.includes('admin')) {
    const error = `${label}的課，有來上的請行政補登`;
    return { http: 403 as const, body: { error, code: 'PAUSED_ADMIN_ONLY' } };
  }
  if (status === null || status === 'present') return null;
  const error = `${label}的課不算缺席也不算請假，只能補登「有來」`;
  return { http: 400 as const, body: { error, code: 'PAUSED_PRESENT_ONLY' } };
}

const hasStatus = <T extends { status: string | null }>(
  u: T,
): u is T & { status: NonNullable<T['status']> } => u.status !== null;

/** 一班的報名 → 這堂名單上每個人的情況（不在名單的沒有鍵） */
function rosterStatesOf(
  rows: readonly RosterEnrollmentRow[],
  session: RosterSession & { readonly date: string },
) {
  const byStudent = new Map<string, EnrollmentSpan[]>();
  for (const row of rows) {
    byStudent.set(row.student_id, [
      ...(byStudent.get(row.student_id) ?? []),
      toEnrollmentRange(row),
    ]);
  }
  const states = new Map<string, PauseKind | null>();
  for (const [id, ranges] of byStudent) {
    const state = rosterStateOf(ranges, id, session);
    if (state !== undefined) states.set(id, state);
  }
  return states;
}

const AttendanceStatusSchema = z
  .enum(['present', 'absent', 'on_leave'])
  .openapi('AttendanceStatus');

const AttendanceRecordSchema = z
  .object({
    id: DbUuidSchema,
    orgId: DbUuidSchema,
    studentId: DbUuidSchema,
    studentName: z.string(),
    eventId: DbUuidSchema,
    eventDate: z.string(),
    startTime: z.string().nullable(),
    endTime: z.string().nullable(),
    campusName: z.string().nullable(),
    className: z.string().nullable(),
    /**
     * **課堂本身**的狀態，不是出勤狀態。`null` = 這個 event 沒有對應的課堂。
     * 停課的課堂上面可以有出勤紀錄（請假連動寫的 `on_leave` 尤其常見），
     * 消費端要據此標出「那堂課沒上」——見 `lib/attendance-query.ts` 檔頭與 #502。
     */
    sessionStatus: z.enum(['scheduled', 'completed', 'cancelled']).nullable(),
    status: AttendanceStatusSchema,
    note: z.string().nullable(),
    recordedBy: z.string().nullable(),
    recordedByRole: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('AttendanceRecord');

const AttendanceListResponseSchema = z
  .object({
    data: z.array(
      AttendanceRecordSchema.extend({
        /** 這筆所在的分校是不是呼叫者能改的。查單一學生會給別校的紀錄，那些是 false（#3279） */
        canEdit: z.boolean(),
      }),
    ),
    meta: z.object({
      total: z.number(),
      page: z.number(),
      pageSize: z.number(),
      totalPages: z.number(),
    }),
  })
  .openapi('AttendanceListResponse');

const EventSessionSummarySchema = z
  .object({
    /** 課堂本身的 id。**這才是穩定的鍵** —— eventId 可能是 null（見下） */
    sessionId: DbUuidSchema,
    /**
     * 出勤事件的 id。**停課的課堂可能沒有** —— 出勤事件是列表時才補建的，
     * 而停課的課堂刻意不補：**只查停課時整段跳過，一次讀取不該觸發寫入**
     * （#123 的原始理由，見 `lib/attendance-session-events.ts` 檔頭）。
     * 沒有 eventId 就不能點名，前端要據此關掉點名入口。
     */
    eventId: DbUuidSchema.nullable(),
    /** `scheduled` / `completed` / `cancelled` —— 停課要顯示成灰底 */
    status: z.enum(['scheduled', 'completed', 'cancelled']),
    /** 實際上這堂課的老師跟課表排定的不一致 */
    isSubstitute: z.boolean(),
    /**
     * 這個班在這一天排了幾場校內考（`academy_exams`）。0 就是沒有。
     * **刻意只回數量**，不回考試內容 —— 課表格子要的是一個記號，
     * 塞整包考試資料進列表只會把每頁的體積放大而沒人用得到。
     */
    examCount: z.number().int().nonnegative(),
    classId: DbUuidSchema,
    className: z.string(),
    /** 這個班用聯絡簿還是教務日誌 —— 老師端分入口用，`/api/classes` 是 ADMIN_ONLY 拿不到 */
    usesContactBook: z.boolean(),
    courseName: z.string().nullable(),
    teacherName: z.string().nullable(),
    campusId: DbUuidSchema.nullable(),
    campusName: z.string().nullable(),
    eventDate: z.string(),
    startTime: z.string().nullable(),
    endTime: z.string().nullable(),
    enrolledCount: z.number(),
    /** 掛在這堂的試聽生（④，計畫席 12-08）：不算在籍，也不算進出席／請假／缺席數 */
    trialCount: z.number().int().nonnegative(),
    presentCount: z.number(),
    onLeaveCount: z.number(),
    absentCount: z.number(),
    /**
     * 請假、這堂不用到的在籍生（#2962 第 15 列）：on_leave **或**假單蓋到、且沒記 present ——
     * 跟點名名單「N 人請假」同一條規則；`onLeaveCount` 只數 on_leave 紀錄
     */
    excusedCount: z.number().int().nonnegative(),
    takenAt: z.string().nullable(),
    /**
     * 這堂課所在分校實際生效的出勤模式（#1314 TS3，判準 `lib/attendance-mode.ts`）。
     * 老師端用它分「到班名單」與「點名」—— 老師打不到 `/api/campuses`，前端自己推也等於多一份判準。
     */
    attendanceMode: z.enum(['daily_checkin', 'per_session']),
    /**
     * 日到班的課：在籍學生裡當天有到班打卡的人數。隨堂的課是 null。
     * **不等於 `presentCount`**：掃碼只寫得到打卡當下已存在的 event（見 `lib/session-arrivals.ts`）。
     */
    checkedInCount: z.number().int().nonnegative().nullable(),
  })
  .openapi('EventSessionSummary');

const AttendanceSessionListResponseSchema = z
  .object({
    data: z.array(EventSessionSummarySchema),
    meta: z.object({
      total: z.number(),
      page: z.number(),
      pageSize: z.number(),
      totalPages: z.number(),
    }),
  })
  .openapi('AttendanceSessionListResponse');

const RosterStudentSchema = z
  .object({
    studentId: DbUuidSchema,
    studentName: z.string(),
    grade: z.string().nullable(),
    school: z.string().nullable(),
    recordId: DbUuidSchema.nullable(),
    status: AttendanceStatusSchema.nullable(),
    /**
     * 這個學生今天有一張蓋到這堂課的請假單。
     *
     * **跟 `status === 'on_leave'` 是兩件事**：`status` 是「紀錄上寫了什麼」，
     * 這個是「有沒有請假這件事」。請假連動只寫得到**建立請假當下已經存在的** event，
     * 而出勤事件是懶生成的 —— 先請假、之後才生成的課堂，紀錄上什麼都沒有。
     * 所以這一欄是**讀取時推導**的，不看紀錄。
     *
     * 兩欄都給，是因為「老師明確標了缺席、但這人其實有請假」也要看得出來 ——
     * 用推導的值覆蓋掉 `status` 會把那個資訊蓋掉。
     *
     * ⚠️ **不要拿這一欄去鎖住那一列**（本註解原本寫的是
     * `status === 'on_leave' || hasLeaveRequest` 全鎖，2026-09-02 裁決推翻）：
     * 矛盾態本身就滿足那個 `||`，全鎖會讓老師看到一個他動不了的問題；
     * 而這一欄是推導的，誤判一次就鎖死一格，而銷假出口目前還不存在。
     * 鎖住的條件只有 `status === 'on_leave'`，理由見
     * `attendance-roster-panel.component.ts` 的 `isLocked`。
     */
    hasLeaveRequest: z.boolean(),
    /**
     * 蓋到這堂課的請假**最遠請到哪一天**（沒有假時是 null）。
     *
     * 銷假會把「今天」從假裡拿掉，而**跨日的假會被截斷、後段一併取消**。
     * 前端要在老師按下去**之前**就能說「這一按會連帶取消到 X 日」——
     * 事前確認跟事後告知是兩件事，後者已經來不及了。
     *
     * 起日則是所有蓋到今天的假裡**最早的**開始日。
     *
     * ⚠️ **#185 當時我寫「只回結束日，回起訖等於謊稱它們是同一張」—— 那個顧慮不成立，
     * 現在補上起日。** 理由：這裡的每一張假**都涵蓋今天**，所以它們的聯集必然是
     * 連續的，而且剛好等於 `[min(start), max(end)]` —— 中間不可能有洞。
     * 而且這一組數字要回答的問題不是「這是哪一張假」，是**「按下去會影響哪個區間」**，
     * 那個區間確實就是這一組。
     *
     * 有了起日，前端的事前警告才能從「會取消到 X 日」變成
     * 「會取消 X 到 Y 的請假」—— 老師看得到自己按下去會動到什麼。
     */
    leaveStartDate: z.string().nullable(),
    leaveEndDate: z.string().nullable(),
    /**
     * 當天到班打卡的時間（`daily_checkins.checked_in_at`）；沒打卡是 null。
     * 只算得到「這堂課」的卡：打卡指名了別的分校就不算（`checkinCoversSession`）。
     * 日到班的到班名單用它（#1314 TS3）；隨堂的課也照回，到班時間本來就是事實。
     */
    checkedInAt: z.string().nullable(),
    /**
     * 那筆到班的來源（#1100 #52）：`scan` 掃碼、`manual` 人工標記；這欄出現之前的紀錄是 null
     * （不 backfill，名單上只寫時間，不猜）
     */
    checkInSource: z.enum(['scan', 'manual']).nullable(),
    /**
     * 試聽生（12-07 提案第二段 ④）：這堂是他排的試聽，不是在籍。名單標「試聽」、不算在籍人數；
     * 只有出席／缺席（不能請假，裁定 2），所以 `hasLeaveRequest` 一律 false
     */
    trial: z.boolean(),
    /** 現在停權中（#3310）：這堂在停權日之前，名單照列、標「停權中」 */
    suspended: z.boolean(),
    /** 這堂在停權期間、或在繳費前（R47，#3402）：不算應到與缺席、不扣堂，只能由行政補登「有來」 */
    pause: z.enum(['suspended', 'unpaid']).nullable(),
  })
  .openapi('RosterStudent');

const AttendanceRosterSchema = z
  .object({
    eventId: DbUuidSchema,
    takenAt: z.string().nullable(),
    /** 這堂課所在分校的出勤模式，同 `EventSessionSummary.attendanceMode` */
    attendanceMode: z.enum(['daily_checkin', 'per_session']),
    students: z.array(RosterStudentSchema),
  })
  .openapi('AttendanceRoster');

const BatchAttendanceUpdateSchema = z
  .object({
    eventId: z.string(),
    updates: z
      .array(
        z.object({
          studentId: z.string(),
          /**
           * **`on_leave` 是這裡才開放的** —— 舊版只收 present/absent，老師端沒有
           * 「標成請假」可以點，請假的學生只能被跳過，落進「沒有紀錄」這個洞
           * （P0-2：全班點完名，請假的學生完全不在到／請／缺任何一欄）。
           * 允許送 on_leave 之後，老師端才有辦法明確記下「這個人請假」而不是
           * 讓那一格永遠是 pending。
           * null＝清掉停權期間或繳費前補登錯的那筆（#3402），其他人不收
           */
          status: z.enum(['present', 'absent', 'on_leave']).nullable(),
        }),
      )
      .min(1),
  })
  .openapi('BatchAttendanceUpdate');

const UpdateAttendanceSchema = z
  .object({
    status: AttendanceStatusSchema.optional(),
    note: z.string().nullable().optional(),
  })
  .openapi('UpdateAttendance');

const CreateAttendanceSchema = z
  .object({
    studentId: DbUuidSchema,
    eventId: DbUuidSchema,
    status: AttendanceStatusSchema,
    note: z.string().nullable().optional(),
  })
  .openapi('CreateAttendance');

interface AttendanceAuditResourceNameInput {
  readonly courseName?: string | null;
  readonly className?: string | null;
  readonly eventDate?: string | null;
  readonly startTime?: string | null;
}

interface AttendanceBatchAuditUpdate {
  readonly studentId: string;
  readonly status: 'present' | 'absent' | 'on_leave' | null;
}

export function buildAttendanceAuditResourceName(
  input: AttendanceAuditResourceNameInput,
): string | null {
  return formatAuditSessionResourceName({
    courseName: input.courseName,
    className: input.className,
    sessionDate: input.eventDate,
    startTime: input.startTime,
  });
}

export function buildAttendanceAuditBatchDetails(
  updates: ReadonlyArray<AttendanceBatchAuditUpdate>,
) {
  return {
    updatedCount: updates.length,
    presentCount: updates.filter((update) => update.status === 'present').length,
    absentCount: updates.filter((update) => update.status === 'absent').length,
    // 少了這一欄，on_leave 的更新會讓 presentCount + absentCount < updatedCount
    // ——正是 P0-2 那個「1+0+1=2 但這班有 3 人」的病灶，這裡不能重演同一個坑。
    onLeaveCount: updates.filter((update) => update.status === 'on_leave').length,
  };
}

export function normalizeAttendanceSessionStatuses(
  statuses: string | undefined,
): AttendanceSessionStatus[] | null {
  if (!statuses) {
    return null;
  }

  const normalized = statuses
    .split(',')
    .map((status) => status.trim())
    .filter(
      (status): status is AttendanceSessionStatus =>
        status === 'scheduled' || status === 'completed' || status === 'cancelled',
    );

  return normalized.length > 0 ? normalized : null;
}

export function normalizeAttendanceFilterIds(filterIds: string | undefined): string[] {
  if (!filterIds) {
    return [];
  }

  return Array.from(
    new Set(
      filterIds
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  );
}

export function buildAttendanceSessionListMeta(total: number, page: number, pageSize: number) {
  return {
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  };
}

function extractAttendanceAuditContext(source: AuditEventSource | null | undefined) {
  const event = source?.['events'] ?? source;
  const sessionRows = Array.isArray(event?.sessions)
    ? event.sessions
    : event?.sessions
      ? [event.sessions]
      : [];
  const classRow = sessionRows[0]?.classes;
  const courseRow = Array.isArray(classRow?.courses) ? classRow.courses[0] : classRow?.courses;

  return {
    courseName: (courseRow?.name as string | null | undefined) ?? null,
    className: (classRow?.name as string | null | undefined) ?? null,
    eventDate: (event?.event_date as string | null | undefined) ?? null,
    startTime: (event?.start_time as string | null | undefined)?.slice(0, 5) ?? null,
  };
}

const app = new OpenAPIHono<AppEnv>();

// GET /api/attendance
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Attendance'],
    summary: '查詢出勤紀錄',
    // #1098：只開給管理員。原本老師打這支讀得到全機構的出勤紀錄（沒有任何老師範圍）；
    // 前端只有管理端儀表板在用，所以比照 `/student-day` 收掉，不另做一套老師範圍
    middleware: [requireRoles('admin')] as const,
    request: {
      query: z.object({
        campusId: DbUuidSchema.optional(),
        studentId: DbUuidSchema.optional(),
        dateFrom: z.string().date().optional(),
        dateTo: z.string().date().optional(),
        status: AttendanceStatusSchema.optional(),
        page: z.coerce.number().min(1).default(1).optional(),
        pageSize: z.coerce.number().min(1).max(100).default(20).optional(),
      }),
    },
    responses: {
      200: {
        description: '出勤紀錄列表',
        content: { 'application/json': { schema: AttendanceListResponseSchema } },
      },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const {
      campusId,
      studentId,
      dateFrom,
      dateTo,
      status,
      page = 1,
      pageSize = 20,
    } = c.req.valid('query');

    let query = supabase
      .from('attendance_records')
      .select(ATTENDANCE_SELECT, { count: 'exact' })
      .eq('org_id', orgId);

    if (studentId) query = query.eq('student_id', studentId);
    if (status) query = query.eq('status', status);
    if (dateFrom) query = query.gte('events.event_date', dateFrom);
    if (dateTo) query = query.lte('events.event_date', dateTo);
    // 查單一學生：打得開這個人就看得到他全部分校的紀錄（R17，#3279），範圍判斷跟學生頁同一支；
    // 沒帶學生＝整間分校的名單，維持只給自己分校
    const scope = getCampusScope(c);
    const wholeStudent =
      studentId !== undefined && !(await outOfCampusScope(supabase, orgId, studentId, scope));
    query = applyCampusFilter(query, 'events.campus_id', wholeStudent ? null : scope, campusId);

    const from = (page - 1) * pageSize;
    query = query.range(from, from + pageSize - 1).order('created_at', { ascending: false });

    const { data, error, count } = await query;

    if (error) {
      return c.json({ error: '讀取出勤紀錄失敗', message: error.message }, 500);
    }

    const rows = (data ?? []).map((r) => flattenAttendanceRow(r as Record<string, unknown>));

    const total = count ?? 0;
    return c.json(
      {
        data: rows.map((row) => ({
          ...toAttendanceResponse(row),
          canEdit: resourceCampusAllowed(scope, row.campus_id),
        })),
        meta: { total, page, pageSize, totalPages: Math.ceil(total / pageSize) },
      },
      200,
    );
  },
);

// POST /api/attendance
/**
 * 這位學生在不在這堂的名單上——跟名單 GET 同一條（`rosterStateOf`），不在籍再看試聽生（④）。
 * `pause`：停權或繳費前（#3402），只收行政補登的「有來」。
 * 單筆點名與人工標到班共用（#3225：單筆點名原本只驗「這堂是不是他的課」，studentId 照收）。
 * 讀失敗回 error，不能當成「不在名單」。
 */
async function onRoster(
  supabase: Parameters<typeof trialStudentsOfSession>[0],
  orgId: string,
  session:
    { id?: string | null; class_id?: string | null; attendee_ids: string[] | null } | undefined,
  studentId: string,
  eventDate: string,
  slot: SessionSlot,
): Promise<{ onRoster: boolean; pause: PauseKind | null; error: { message: string } | null }> {
  const classId = session?.class_id;
  const { data, error } = classId
    ? await supabase
        .from('enrollments')
        .select(ENROLLMENT_RANGE_COLUMNS)
        .eq('org_id', orgId)
        .eq('class_id', classId)
        .eq('student_id', studentId)
        .neq('status', 'void')
        .or(ENROLLED_STATUS_OR)
    : { data: [], error: null };
  const pause = null;
  if (error) return { onRoster: false, pause, error };
  const state = rosterStateOf(
    ((data ?? []) as unknown as EnrollmentRangeRow[]).map(toEnrollmentRange),
    studentId,
    { ...slot, date: eventDate, attendeeIds: session?.attendee_ids },
  );
  if (state === null) return { onRoster: true, pause, error: null };
  const trial = await trialStudentsOfSession(supabase, orgId, session?.id);
  if (trial.error) return { onRoster: false, pause, error: trial.error };
  if (trial.data.some((t) => t.studentId === studentId))
    return { onRoster: true, pause, error: null };
  return { onRoster: state !== undefined, pause: state ?? null, error: null };
}

app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['Attendance'],
    summary: '新增出勤紀錄',
    request: {
      body: { content: { 'application/json': { schema: CreateAttendanceSchema } } },
    },
    responses: {
      201: {
        description: '建立的出勤紀錄',
        content: { 'application/json': { schema: AttendanceRecordSchema } },
      },
      404: { description: '找不到課堂，或這個學生不在這堂課的名單上' },
      409: { description: '這堂課已停課' },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const body = c.req.valid('json');

    const roles = c.get('roles') ?? [];

    const { data: ev, error: evError } = (await supabase
      .from('events')
      .select(
        'event_date, start_time, end_time, campus_id, sessions(id, class_id, status, attendee_ids)',
      )
      .eq('id', body.eventId)
      .eq('org_id', orgId)
      .maybeSingle()) as PostgrestSingleResponse<{
      event_date: string;
      start_time: string | null;
      end_time: string | null;
      campus_id: string | null;
      sessions:
        | { id: string; class_id: string | null; status: string; attendee_ids: string[] | null }
        | Array<{
            id: string;
            class_id: string | null;
            status: string;
            attendee_ids: string[] | null;
          }>
        | null;
    } | null>;

    if (evError) return c.json({ error: '讀取課堂失敗', message: evError.message }, 500);
    if (!ev) return c.json({ error: '找不到課堂', code: 'NOT_FOUND' }, 404);

    // 分校範圍（#966）：老師的範圍在下面；受限的管理員在這裡。出勤是扣堂上游
    if (
      !resourceCampusAllowed(getCampusScope(c), (ev as { campus_id?: string | null }).campus_id)
    ) {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    // **範圍：這堂課是不是他的。** 時窗管「什麼時候還能改」，範圍管「能改誰的」，
    // 兩個都要過。清單本來就回傳 eventId，少了這一段，老師換一個值就改得動別班。
    const writeAccess = await teacherAttendanceWriteAccess(supabase, {
      orgId,
      userId,
      roles,
      eventId: body.eventId,
    });
    if (writeAccess !== 'ok') return c.json(teacherWriteDenied(writeAccess), 403);
    if (toSessionRows(ev.sessions).some(isCancelledSession)) {
      return c.json(SESSION_CANCELLED, 409);
    }

    // **範圍之二：這位學生在不在這堂的名單上**（#3225）。少了這段，老師在自己的課上換一個 studentId
    // 就能替別班、甚至別機構的學生建出勤紀錄——而出勤是扣堂上游。管理員同一條
    const roster = await onRoster(
      supabase,
      orgId,
      toSessionRows(ev.sessions)[0],
      body.studentId,
      ev.event_date,
      { startTime: ev.start_time, endTime: ev.end_time },
    );
    if (roster.error) return c.json({ error: '讀取名單失敗', message: roster.error.message }, 500);
    if (!roster.onRoster) {
      return c.json({ error: '這個學生不在這堂課的名單上', code: 'NOT_ENROLLED' }, 404);
    }
    const refused = roster.pause && pauseRefusal(roster.pause, roles, body.status);
    if (refused) return c.json(refused.body, refused.http);

    if (ev.event_date > getCurrentTaipeiDateString()) {
      return c.json({ error: '未來課堂尚未開放點名', message: undefined }, 500);
    }

    const window = await assertAttendanceWindow(supabase, {
      orgId,
      roles,
      eventDate: ev.event_date,
    });
    if (!window.ok) {
      return c.json({ error: '已超過補登期限，請聯繫管理員', message: undefined }, 500);
    }
    if (window.outOfWindowByAdmin) {
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'attendance',
          resourceId: body.eventId,
          action: 'retroactive_edit',
          details: { eventDate: ev.event_date },
        },
        waitUntilFrom(c),
      );
    }

    const { data, error } = (await supabase
      .from('attendance_records')
      .insert({
        org_id: orgId,
        student_id: body.studentId,
        event_id: body.eventId,
        status: body.status,
        note: body.note ?? null,
        recorded_by: userId,
        recorded_by_role: resolveRecordedByRole(c.get('roles') ?? []),
      })
      .select(
        '*, students(name), events(event_date, start_time, end_time, campus_id, campuses(name), sessions(classes(name, courses(name))))',
      )
      .single()) as PostgrestSingleResponse<AttendanceRecordWithEmbeds>;

    if (error || !data) {
      return c.json({ error: '新增出勤紀錄失敗', message: error?.message }, 500);
    }
    if (body.status === 'present') {
      await noticeWaivedAttended(supabase, orgId, [
        { eventId: body.eventId, studentId: body.studentId },
      ]);
    }

    const row = {
      ...data,
      student_name: data.students?.name ?? '',
      event_date: data.events?.event_date ?? '',
      start_time: data.events?.start_time ?? null,
      end_time: data.events?.end_time ?? null,
      campus_name: data.events?.campuses?.name ?? null,
      class_name: null,
    };

    const auditContext = extractAttendanceAuditContext(data);

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'attendance',
        resourceId: body.eventId,
        resourceName: buildAttendanceAuditResourceName(auditContext),
        action: 'create',
        details: {
          studentName: row.student_name,
          status: body.status,
          note: body.note ?? null,
        },
      },
      waitUntilFrom(c),
    );

    return c.json(toAttendanceResponse(row), 201);
  },
);

// PATCH /api/attendance/batch
app.openapi(
  createRoute({
    method: 'patch',
    path: '/batch',
    tags: ['Attendance'],
    summary: '批次儲存點名結果（原子性，同步更新 attendance_taken_at）',
    request: {
      body: { content: { 'application/json': { schema: BatchAttendanceUpdateSchema } } },
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              updated: z.number(),
              takenAt: z.string(),
              /** 這次才記成有來、但那堂已經不收的人（#3475）；只給行政，沒有金額 */
              waivedNames: z.array(z.string()).optional(),
            }),
          },
        },
      },
      400: { description: '參數錯誤' },
      403: { description: '無權限' },
      409: { description: '這堂課已停課' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { eventId, updates } = c.req.valid('json');

    const { data: ev } = (await supabase
      .from('events')
      .select(
        'id, attendance_taken_at, event_date, start_time, end_time, campus_id, sessions(id, status, class_id, attendee_ids, classes(name, courses(name)))',
      )
      .eq('id', eventId)
      .eq('org_id', orgId)
      .single()) as PostgrestSingleResponse<EventForBatchWrite>;

    if (!ev) return c.json({ error: '找不到課堂或無權限' }, 403);

    // 分校範圍（#966）：老師的範圍在下面；受限的管理員在這裡
    if (
      !resourceCampusAllowed(getCampusScope(c), (ev as { campus_id?: string | null }).campus_id)
    ) {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    const roles = c.get('roles') ?? [];

    // **範圍：這堂課是不是他的。** 時窗管「什麼時候還能改」，範圍管「能改誰的」，
    // 兩個都要過。清單本來就回傳 eventId，少了這一段，老師換一個值就改得動別班。
    const writeAccess = await teacherAttendanceWriteAccess(supabase, {
      orgId,
      userId,
      roles,
      eventId: eventId,
    });
    if (writeAccess !== 'ok') return c.json(teacherWriteDenied(writeAccess), 403);
    if (toSessionRows(ev.sessions).some(isCancelledSession)) {
      return c.json(SESSION_CANCELLED, 409);
    }

    const classId = ev.sessions?.[0]?.class_id;
    const eventDate = ev.event_date;

    if (eventDate > getCurrentTaipeiDateString()) {
      return c.json({ error: '未來課堂尚未開放點名' }, 400);
    }

    const window = await assertAttendanceWindow(supabase, {
      orgId,
      roles,
      eventDate: eventDate,
    });
    if (!window.ok) {
      return c.json({ error: '已超過補登期限，請聯繫管理員' }, 403);
    }
    if (window.outOfWindowByAdmin) {
      logAudit(
        supabase,
        {
          orgId,
          userId,
          resourceType: 'attendance',
          resourceId: eventId,
          action: 'retroactive_edit',
          details: { eventDate: eventDate },
        },
        waitUntilFrom(c),
      );
    }

    const rosterSession = {
      date: eventDate,
      startTime: ev.start_time,
      endTime: ev.end_time,
      attendeeIds: ev.sessions?.[0]?.attendee_ids,
    };
    const { data: validEnrollments } = await supabase
      .from('enrollments')
      .select(`student_id, ${ENROLLMENT_RANGE_COLUMNS}`)
      .eq('class_id', classId)
      // 跟名單 GET 同一個前提（`rosterStateOf`）：退班靠 effective_to 收尾。退班沒有結束日＝資料不一致，fail-closed 不放
      .neq('status', 'void')
      .lte('effective_from', eventDate)
      .or(
        `and(status.neq.withdrawal,effective_to.is.null),effective_to.gte.${eventDate},${ENDED_WITH_CLASS_OR}`,
      );

    const states = rosterStatesOf(
      (validEnrollments ?? []) as unknown as RosterEnrollmentRow[],
      rosterSession,
    );
    const validIds = new Set([...states].filter(([, pause]) => !pause).map(([id]) => id));
    // 試聽生（④）：名單上有、可以點出席／缺席；不能請假（裁定 2），也不在下面補寫請假的範圍
    const trialResult = await trialStudentsOfSession(supabase, orgId, ev.sessions?.[0]?.id);
    if (trialResult.error) {
      return c.json({ error: '讀取名單失敗', message: trialResult.error.message }, 500);
    }
    const trialIds = new Set(
      trialResult.data.map((t) => t.studentId).filter((id) => !validIds.has(id)),
    );
    const pauseOf = (id: string) => (trialIds.has(id) ? null : states.get(id));
    for (const u of updates) {
      const pause = pauseOf(u.studentId);
      const refused = pause && pauseRefusal(pause, roles, u.status);
      if (refused) return c.json(refused.body, refused.http);
      if (u.status === null && !pause) {
        return c.json({ error: '只有停權或繳費前的課能清掉紀錄', code: 'STATUS_REQUIRED' }, 400);
      }
    }
    const invalidIds = updates.filter(
      (u) => !states.has(u.studentId) && !trialIds.has(u.studentId),
    );
    if (invalidIds.length > 0) {
      return c.json({ error: '部分學生不在此課堂修課名單中' }, 400);
    }
    if (updates.some((u) => trialIds.has(u.studentId) && u.status === 'on_leave')) {
      return c.json({ error: '試聽生不能標請假，請標出席或缺席', code: 'TRIAL_NO_LEAVE' }, 400);
    }

    /**
     * 未被標記、但有生效請假蓋到這堂課的學生 —— **後端補寫 `on_leave`，不是前端算好再送**。
     *
     * P0-2：全班點完名，請假的學生完全不在到／請／缺任何一欄，因為請假連動只寫得到
     * 「建立請假當下已經存在」的 event（懶生成的出勤事件常常還沒生出來），紀錄從此
     * 缺席。裁決是補起這個縫，而不是在前端加一顆「標成請假」硬要老師表態——
     * 判定邏輯留在後端（跟 roster GET 用同一支 `leaveCoversSession`），前端只送
     * 它明確標記過的那些人，這裡補上其餘有請假覆蓋的人。
     *
     * 已知取捨：這樣做之後，「請假的學生其實來了」在點名畫面上**沒有覆寫入口**
     * （`attendance-roster-panel.component.ts` 的 `isLocked` 原本只鎖紀錄，是為了
     * 讓連動有縫時那一列還能標；縫補起來之後鎖是真的鎖住了）。這是刻意的：
     * 學生請假卻出現是例外，例外走既有的銷假流程，比讓每一堂課的點名畫面都多一個
     * 覆寫入口便宜。如果之後真的踩到（老師回報「他來了改不了」），那是回頭談的
     * 正當理由，不是這裡漏想。
     */
    const markedIds = new Set(updates.map((u) => u.studentId));
    const unmarkedIds = [...validIds].filter((id) => !markedIds.has(id));

    let inferredLeaveRecords: Array<{
      org_id: string;
      event_id: string;
      student_id: string;
      status: 'on_leave';
      recorded_by: string;
      recorded_by_role: 'system';
    }> = [];

    if (unmarkedIds.length > 0) {
      const { data: leaves } = await supabase
        .from('leave_requests')
        .select(`student_id, ${LEAVE_WINDOW_COLUMNS}`)
        .eq('org_id', orgId)
        .in('student_id', unmarkedIds)
        .lte('start_date', eventDate)
        .gte('end_date', eventDate);

      const sessionWindow = {
        // 綁定堂次的假只認這一堂（#1114）
        sessionId: toSessionRows(ev.sessions)[0]?.id ?? null,
        date: eventDate,
        startTime: ev.start_time ?? null,
        endTime: ev.end_time ?? null,
      };

      const coveredStudentIds = new Set<string>();
      for (const leave of (leaves ?? []) as Array<Record<string, unknown>>) {
        const studentId = leave['student_id'] as string;
        if (coveredStudentIds.has(studentId)) continue; // 一個學生只要有一張蓋到就夠了
        const covers = leaveCoversSession(toLeaveWindow(leave), sessionWindow);
        if (covers) coveredStudentIds.add(studentId);
      }

      inferredLeaveRecords = [...coveredStudentIds].map((studentId) => ({
        org_id: orgId,
        event_id: eventId,
        student_id: studentId,
        status: 'on_leave' as const,
        recorded_by: userId,
        recorded_by_role: 'system' as const,
      }));
    }

    // 補寫會蓋掉刷卡寫的出席時，記住原值（#3228）；其餘照舊一次寫完
    const inferred = await splitReplacedRecords(supabase, orgId, inferredLeaveRecords, 'system');
    if (inferred.error) {
      return c.json({ error: '儲存出勤失敗', message: inferred.error.message }, 500);
    }
    if (inferred.replacing.length > 0) {
      const { error } = await supabase
        .from('attendance_records')
        .upsert(inferred.replacing, { onConflict: 'event_id,student_id' });
      if (error) return c.json({ error: '儲存出勤失敗', message: error.message }, 500);
    }

    // 停權、繳費前按錯「有來」的：清掉紀錄，那堂就不算、不扣堂（#3402）
    const cleared = updates.filter((u) => u.status === null).map((u) => u.studentId);
    if (cleared.length > 0) {
      const { error } = await supabase
        .from('attendance_records')
        .delete()
        .eq('org_id', orgId)
        .eq('event_id', eventId)
        .in('student_id', cleared);
      if (error) return c.json({ error: '儲存出勤失敗', message: error.message }, 500);
    }

    const records = [
      ...updates.filter(hasStatus).map((u) => ({
        org_id: orgId,
        event_id: eventId,
        student_id: u.studentId,
        status: u.status,
        recorded_by: userId,
        recorded_by_role: resolveRecordedByRole(c.get('roles') ?? []),
      })),
      ...inferred.plain,
    ];

    // 寫之前先看誰本來就是出席：重存一次點名不算「變成」出席（#3475）
    const presentIds = updates.filter((u) => u.status === 'present').map((u) => u.studentId);
    const { data: already, error: alreadyError } =
      presentIds.length > 0
        ? await supabase
            .from('attendance_records')
            .select('student_id')
            .eq('org_id', orgId)
            .eq('event_id', eventId)
            .eq('status', 'present')
        : { data: [], error: null };
    if (alreadyError) {
      return c.json({ error: '儲存出勤失敗', message: alreadyError.message }, 500);
    }
    const alreadyIds = new Set((already ?? []).map((r) => r.student_id as string));

    const { error: upsertError } = await supabase
      .from('attendance_records')
      .upsert(records, { onConflict: 'event_id,student_id' });

    if (upsertError) {
      return c.json({ error: '儲存出勤失敗', message: upsertError.message }, 500);
    }

    const waived = await noticeWaivedAttended(
      supabase,
      orgId,
      presentIds
        .filter((studentId) => !alreadyIds.has(studentId))
        .map((studentId) => ({ eventId, studentId })),
    );

    const takenAt = ev.attendance_taken_at ?? new Date().toISOString();

    if (!ev.attendance_taken_at) {
      await supabase
        .from('events')
        .update({ attendance_taken_at: takenAt })
        .eq('id', eventId)
        .eq('org_id', orgId);
    }

    // #2546：點名提交過的堂 → completed（只動 scheduled、日到班分校不動，見 completeTakenSessions）。
    // 每次提交都收斂而不只「第一次」：taken_at 寫了但這步失敗時，下一次提交會補上
    const scheduledIds = toSessionRows(ev.sessions)
      .filter((s) => s.status === 'scheduled')
      .map((s) => s.id);
    if (scheduledIds.length > 0) {
      const done = await completeTakenSessions(supabase, orgId, scheduledIds);
      if (done.error) console.error('[attendance/batch] 課堂狀態收斂失敗：', done.error.message);
    }

    const auditContext = extractAttendanceAuditContext(ev);

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'attendance',
        resourceId: eventId,
        resourceName: buildAttendanceAuditResourceName(auditContext),
        action: 'batch_update_attendance',
        // 教師明確標記的算一組，後端依請假單補寫的另外記一個數字 ——
        // 兩者混在一起會讓稽核看不出「這堂課有幾個人是系統推的，不是他標的」
        details: {
          ...buildAttendanceAuditBatchDetails(updates),
          inferredLeaveCount: inferredLeaveRecords.length,
        },
      },
      waitUntilFrom(c),
    );

    // `records.length` 不是 `updates.length` —— 補寫的請假紀錄也是真的寫進去的筆數，
    // 少算等於告訴老師「存了 2 筆」但資料庫其實動了 3 筆。
    return c.json(
      {
        updated: records.length + inferred.replacing.length,
        takenAt,
        // 收不收不是老師處理的，只給行政看（#3475）
        ...(roles.includes('admin') &&
          waived.length > 0 && { waivedNames: [...new Set(waived.map((w) => w.studentName))] }),
      },
      200,
    );
  },
);

// PATCH /api/attendance/:id
app.openapi(
  createRoute({
    method: 'patch',
    path: '/{id}',
    tags: ['Attendance'],
    summary: '修改出勤狀態',
    request: {
      params: z.object({ id: z.string() }),
      body: { content: { 'application/json': { schema: UpdateAttendanceSchema } } },
    },
    responses: {
      200: {
        description: '更新後的出勤紀錄',
        content: { 'application/json': { schema: AttendanceRecordSchema } },
      },
      404: { description: '找不到這筆出勤紀錄' },
      409: { description: '這堂課已停課' },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    const roles = c.get('roles') ?? [];

    const { data: existing, error: existingError } = (await supabase
      .from('attendance_records')
      .select('event_id, student_id, status, events(event_date, campus_id, sessions(status))')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle()) as PostgrestSingleResponse<RecordEventRef | null>;

    if (existingError) {
      return c.json({ error: '讀取出勤紀錄失敗', message: existingError.message }, 500);
    }
    if (!existing) return c.json({ error: '找不到出勤紀錄', code: 'NOT_FOUND' }, 404);

    // 分校範圍（#966）：分校跟著這筆紀錄的課堂（`events.campus_id`）
    const existingEvent = (existing as { events?: unknown }).events;
    const existingCampusId = (
      (Array.isArray(existingEvent) ? existingEvent[0] : existingEvent) as
        { campus_id?: string | null } | null | undefined
    )?.campus_id;
    if (!resourceCampusAllowed(getCampusScope(c), existingCampusId)) {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    // **範圍：這堂課是不是他的。** 時窗管「什麼時候還能改」，範圍管「能改誰的」，
    // 兩個都要過。清單本來就回傳 eventId，少了這一段，老師換一個值就改得動別班。
    const writeAccess = await teacherAttendanceWriteAccess(supabase, {
      orgId,
      userId,
      roles,
      eventId: existing.event_id,
    });
    if (writeAccess !== 'ok') return c.json(teacherWriteDenied(writeAccess), 403);
    if (toSessionRows(existing.events?.sessions).some(isCancelledSession)) {
      return c.json(SESSION_CANCELLED, 409);
    }

    const existingEventDate = existing.events?.event_date;
    if (existingEventDate && existingEventDate > getCurrentTaipeiDateString()) {
      return c.json({ error: '未來課堂尚未開放點名', message: undefined }, 500);
    }

    if (existingEventDate) {
      const window = await assertAttendanceWindow(supabase, {
        orgId,
        roles,
        eventDate: existingEventDate,
      });
      if (!window.ok) {
        return c.json({ error: '已超過補登期限，請聯繫管理員', message: undefined }, 500);
      }
      if (window.outOfWindowByAdmin) {
        logAudit(
          supabase,
          {
            orgId,
            userId,
            resourceType: 'attendance',
            resourceId: id,
            action: 'retroactive_edit',
            details: { eventDate: existingEventDate },
          },
          waitUntilFrom(c),
        );
      }
    }

    const updates: Record<string, unknown> = {
      recorded_by: userId,
      recorded_by_role: resolveRecordedByRole(c.get('roles') ?? []),
    };
    if (body.status !== undefined) updates['status'] = body.status;
    if (body.note !== undefined) updates['note'] = body.note;

    const { data, error } = (await supabase
      .from('attendance_records')
      .update(updates)
      .eq('id', id)
      .eq('org_id', orgId)
      .select(
        '*, students(name), events(event_date, start_time, end_time, campus_id, campuses(name), sessions(classes(name, courses(name))))',
      )
      .single()) as PostgrestSingleResponse<AttendanceRecordWithEmbeds>;

    if (error || !data) {
      return c.json({ error: '更新出勤紀錄失敗', message: error?.message }, 500);
    }
    if (body.status === 'present' && existing.status !== 'present') {
      await noticeWaivedAttended(supabase, orgId, [
        { eventId: existing.event_id, studentId: existing.student_id },
      ]);
    }

    const row = {
      ...data,
      student_name: data.students?.name ?? '',
      event_date: data.events?.event_date ?? '',
      start_time: data.events?.start_time ?? null,
      end_time: data.events?.end_time ?? null,
      campus_name: data.events?.campuses?.name ?? null,
      class_name: null,
    };

    const auditContext = extractAttendanceAuditContext(data);

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'attendance',
        resourceId: row.event_id,
        resourceName: buildAttendanceAuditResourceName(auditContext),
        action: 'update',
        details: {
          studentName: row.student_name,
          status: row.status,
          note: row.note,
        },
      },
      waitUntilFrom(c),
    );

    return c.json(toAttendanceResponse(row), 200);
  },
);

/**
 * `endedOnly` 撈候選集合時的上限（見下方 route 的說明）。單一 org、一段查詢
 * 區間下，這個數字留了遠超「未點名課堂」卡片實際量級（近 7 天、一天數十堂）
 * 的餘裕。**真的頂到這個上限時，該做的是把呼叫端的日期區間縮小，不是調高它**
 * ——調高只會把同一個問題往後推，縮小區間才是治本。
 */
const ENDED_ONLY_CANDIDATE_LIMIT = 1000;

// GET /api/attendance/sessions
app.openapi(
  createRoute({
    method: 'get',
    path: '/sessions',
    tags: ['Attendance'],
    summary: '取得課堂出勤摘要列表（by 日期）',
    request: {
      query: z.object({
        date: z.string().date().optional(),
        dateFrom: z.string().date().optional(),
        dateTo: z.string().date().optional(),
        campusId: DbUuidSchema.optional(),
        courseIds: z.string().optional(),
        classIds: z.string().optional(),
        statuses: z.string().optional(),
        /**
         * 有沒有點名過。**跟 `statuses` 不是同一件事** —— 後者是課堂狀態
         *（scheduled / completed / cancelled），這個是「出勤點了沒」。
         *
         * `false` 是儀表板「未點名課堂」那張卡要的：搭 `pageSize=1` 取 `meta.total`，
         * 數字由伺服器算。**在此之前前端是撈前 100 筆自己數**，一天 15 堂的補習班
         * 回看 7 天就 105 堂 —— 破 100 之後悄悄少算，而且錯得沒有徵兆。
         */
        attendanceTaken: z
          .enum(['true', 'false'])
          .optional()
          .transform((value) => (value === undefined ? undefined : value === 'true')),
        /**
         * 只回「已經上完」的課堂——`hasSessionEndedByNow()` 的語意搬到這裡，
         * 是儀表板「未點名課堂」卡片原本被迫拆成兩段查的補齊（`dateFrom=7天前 ~
         * dateTo=今天` + `attendanceTaken=false` + `endedOnly=true` 一次查完，
         * 不必再讓前端對 `workbench/today` 的明細逐筆濾）。
         *
         * 配這個參數時**不走 DB 分頁**——「上完了沒」是推導值，DB 濾不掉，
         * 跟 `invoices.ts` 的 `overdue`/`status` 同一個形狀：撈候選集合、
         * 應用層過濾、`sliceDerivedPage` 切頁。候選集合有 `.limit()` 上限，
         * 見下方實作。
         */
        endedOnly: z
          .enum(['true'])
          .optional()
          .transform((value) => value === 'true'),
        // 只有管理員說了算：老師一律被蓋成自己（見 attendance/teacher-scope.ts）
        teacherId: DbUuidSchema.optional(),
        page: z.coerce.number().min(1).default(1).optional(),
        pageSize: z.coerce.number().min(1).max(100).default(20).optional(),
      }),
    },
    responses: {
      200: {
        description: '課堂出勤摘要',
        content: { 'application/json': { schema: AttendanceSessionListResponseSchema } },
      },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const {
      date,
      dateFrom,
      dateTo,
      campusId,
      courseIds,
      classIds,
      statuses,
      attendanceTaken,
      endedOnly,
      teacherId,
      page = 1,
      pageSize = 20,
    } = c.req.valid('query');

    const dateFromValue = date ?? dateFrom;
    const dateToValue = date ?? dateTo;

    const roles = c.get('roles') ?? [];

    // 管理員不受老師範圍限制，所以不必查 staff —— 這支 route 每次請求都會跑
    let ownStaffId: string | null = null;
    if (!roles.includes('admin')) {
      const { data: ownStaff } = await supabase
        .from('staff')
        .select('id')
        .eq('user_id', c.get('userId'))
        .eq('org_id', orgId)
        .maybeSingle();
      ownStaffId = (ownStaff?.id as string | undefined) ?? null;
    }

    const scope = resolveTeacherScope({ roles, requested: teacherId, ownStaffId });
    if ('forbidden' in scope) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }

    const courseIdList = normalizeAttendanceFilterIds(courseIds);
    const classIdList = normalizeAttendanceFilterIds(classIds);
    const statusList = normalizeAttendanceSessionStatuses(statuses) ?? ['scheduled', 'completed'];
    const fromIndex = (page - 1) * pageSize;
    const toIndex = fromIndex + pageSize - 1;

    // **停課的課堂不補建出勤事件。** 出勤事件是「這堂課要點名」的載體，而停課的課
    // 不會發生 —— **只查停課時整段跳過，一次讀取不該觸發寫入**（#123 的原始理由）。
    // 代價是這些課堂的 `eventId` 是 null，回應 schema 明著標成 nullable。
    const ensureStatusList = statusList.filter((status) => status !== 'cancelled');
    if (ensureStatusList.length > 0) {
      const ensureEventsResult = await ensureAttendanceSessionEvents({
        supabase,
        orgId,
        campusScope: getCampusScope(c),
        campusId,
        courseIdList,
        classIdList,
        statusList: ensureStatusList,
        dateFromValue,
        dateToValue,
      });
      if (ensureEventsResult.error) {
        return c.json({ error: '補齊課堂事件失敗', message: ensureEventsResult.error }, 500);
      }
    }

    let sessionsQuery = supabase
      .from('sessions')
      // 「有沒有點名」的條件下在 embed 的欄位上，**必須配 inner join**，
      // 否則它會靜靜地什麼都不篩（實測見 lib/session-summary.ts 的表）
      .select(sessionSummarySelect({ requireEvent: attendanceTaken !== undefined }), {
        count: 'exact',
      })
      .eq('org_id', orgId)
      .order('session_date', { ascending: true })
      .order('start_time', { ascending: true });

    // `endedOnly` 是推導條件（「上完了沒」DB 濾不掉），跟 invoices.ts 的
    // `overdue`/`status` 同一個形狀：不走 DB `.range()`，改撈一個候選集合、
    // 應用層過濾、`sliceDerivedPage` 切頁。候選集合設一個上限而不是無界撈——
    // 這支端點的呼叫情境是「單一 org、一段查詢區間」，`ENDED_ONLY_CANDIDATE_LIMIT`
    // 留了遠超實際量級的餘裕；真的頂到上限時該做的是縮小查詢區間，不是調高上限。
    //
    // 「沒點名」只列隨堂點名的課（看這堂的下課時刻，#3493）—— 刷卡的課沒有點名這個動作。那也是推導值，
    // 所以 `attendanceTaken=false` 跟 `endedOnly` 走同一條：撈候選、應用層過濾再切頁
    const untakenOnly = attendanceTaken === false;
    const derived = endedOnly || untakenOnly;
    sessionsQuery = derived
      ? sessionsQuery.limit(ENDED_ONLY_CANDIDATE_LIMIT)
      : sessionsQuery.range(fromIndex, toIndex);

    if (dateFromValue) {
      sessionsQuery = sessionsQuery.gte('session_date', dateFromValue);
      sessionsQuery = sessionsQuery.lte('session_date', dateToValue ?? dateFromValue);
    }

    sessionsQuery = applyCampusFilter(
      sessionsQuery,
      'classes.campus_id',
      getCampusScope(c),
      campusId,
    );
    if (courseIdList.length > 0) {
      sessionsQuery = sessionsQuery.in('classes.course_id', courseIdList);
    }
    if (classIdList.length > 0) {
      sessionsQuery = sessionsQuery.in('class_id', classIdList);
    }
    if (scope.teacherId) sessionsQuery = sessionsQuery.eq('teacher_id', scope.teacherId);
    sessionsQuery = sessionsQuery.in('status', statusList);

    sessionsQuery = applyAttendanceTakenFilter(sessionsQuery, attendanceTaken);

    const { data: sessions, error: sessionsError, count } = await sessionsQuery;
    if (sessionsError)
      return c.json({ error: '查詢課堂失敗', message: sessionsError.message }, 500);

    // 摘要的計數走 pg（#2227）；沒有池就回 500，不退回會 414／截斷的 `.in()` 寫法
    const pool = c.get('auth')?.pool;
    if (!pool) return c.json({ error: '查詢課堂失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    const annotated = await annotateArrivals(
      supabase,
      orgId,
      await summariseSessionsWithArrived(pool, orgId, sessions),
    );
    if (annotated.error)
      return c.json({ error: '讀取出勤模式失敗', message: annotated.error.message }, 500);
    const results = annotated.data;

    if (derived) {
      const matched = results.filter(
        (session) =>
          (!untakenOnly || session.attendanceMode === 'per_session') &&
          (!endedOnly ||
            hasSessionEndedByNow({
              date: session.eventDate,
              startTime: session.startTime,
              endTime: session.endTime,
            })),
      );
      const { rows, total } = sliceDerivedPage(matched, page, pageSize);
      return c.json(
        { data: rows, meta: buildAttendanceSessionListMeta(total, page, pageSize) },
        200,
      );
    }

    return c.json(
      {
        data: results,
        meta: buildAttendanceSessionListMeta(count ?? 0, page, pageSize),
      },
      200,
    );
  },
);

// GET /api/attendance/student-day —— 某個學生某一天的課（#964 接到電話請假的送出前預覽）
//
// **只是預覽。** 真正把課堂標成請假的是 `POST /api/leaves` 的請假連動（保留類，只呼叫不改）；
// 前端送出後用 `GET /api/attendance?studentId=` 顯示實際寫入的結果。組裝規則在
// `lib/student-day.ts`（在籍沿用 `isEnrolledOn`、請假覆蓋沿用 `leaveCoversSession`）。
//
// 只給 admin：這是行政接電話的流程。查詢兩輪 —— 先撈他在讀的班，其餘四支只依賴班級 id，
// 同一輪發出去（#948：線上每一輪都是一段 Worker↔DB 往返）。
const STUDENT_DAY_UPCOMING_LIMIT = 20;

app.openapi(
  createRoute({
    method: 'get',
    path: '/student-day',
    tags: ['Attendance'],
    summary: '某學生某一天的課、點名狀態與既有請假（請假前預覽）',
    middleware: [requireRoles('admin')] as const,
    request: {
      query: z.object({
        studentId: DbUuidSchema,
        date: z.string().date(),
        /** 連試聽的堂一起列（櫃台代刷用，#3230）；請假預覽不帶 —— 試聽不能請假 */
        withTrial: z.enum(['true']).optional(),
      }),
    },
    responses: {
      200: {
        description: '成功',
        content: {
          'application/json': {
            schema: z.object({
              data: z.object({
                date: z.string(),
                sessions: z.array(
                  z.object({
                    sessionId: z.string(),
                    eventId: z.string().nullable(),
                    startTime: z.string().nullable(),
                    endTime: z.string().nullable(),
                    className: z.string(),
                    campusId: z.string().nullable(),
                    /** 跨校學生才有（#3279） */
                    campusName: z.string().nullable(),
                    cancelled: z.boolean(),
                    attendance: z.string().nullable(),
                    existingLeave: z
                      .object({ startDate: z.string(), endDate: z.string() })
                      .nullable(),
                  }),
                ),
                nextSession: z
                  .object({
                    date: z.string(),
                    startTime: z.string().nullable(),
                    className: z.string(),
                  })
                  .nullable(),
              }),
            }),
          },
        },
      },
      403: {
        description: '權限不足',
        content: { 'application/json': { schema: z.object({ error: z.string() }) } },
      },
      500: {
        description: '查詢失敗',
        content: { 'application/json': { schema: z.object({ error: z.string() }) } },
      },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { studentId, date, withTrial } = c.req.valid('query');

    // 看單一學生（R17，#3279）：打得開這個人就給他全部分校的課；整個人都不在範圍內照舊是空的
    const scope = getCampusScope(c);
    const [{ data: enrollmentRows, error: enrollmentError }, hidden] = await Promise.all([
      supabase
        .from('enrollments')
        .select(
          `class_id, ${ENROLLMENT_RANGE_COLUMNS}, classes!inner(name, campus_id, campuses(name))`,
        )
        .eq('org_id', orgId)
        .eq('student_id', studentId)
        .in('status', ENROLLED_STATUSES)
        .or(ENROLLED_STATUS_OR),
      outOfCampusScope(supabase, orgId, studentId, scope),
    ]);
    if (enrollmentError) return c.json({ error: enrollmentError.message }, 500);

    const rows = hidden ? [] : ((enrollmentRows ?? []) as unknown as StudentDayEnrollmentRow[]);
    // 在兩間以上分校上課、或有呼叫者管不到的分校：每堂標校名
    const crossCampus =
      new Set(rows.map((row) => row['classes']?.campus_id)).size > 1 ||
      rows.some((row) => !resourceCampusAllowed(scope, row['classes']?.campus_id));
    const enrollments = rows.map((row) => ({
      classId: row['class_id'] as string,
      className: (row['classes']?.name as string | undefined) ?? '',
      campusId: (row['classes']?.campus_id as string | undefined) ?? null,
      campusName: crossCampus ? (row['classes']?.campuses?.name ?? null) : null,
      ...toEnrollmentRange(row as unknown as EnrollmentRangeRow),
    }));
    const trials = withTrial
      ? await trialSessionsOfStudentOn(supabase, orgId, studentId, date)
      : { data: [], error: null };
    if (trials.error) return c.json({ error: trials.error.message }, 500);
    const trialSessions = trials.data.filter((s) => resourceCampusAllowed(scope, s.campusId));
    if (enrollments.length === 0 && trialSessions.length === 0) {
      return c.json({ data: { date, sessions: [], nextSession: null } }, 200);
    }

    const classIds = [...new Set(enrollments.map((e) => e.classId))];

    const [sessionsResult, recordsResult, leavesResult, upcomingResult] = await Promise.all([
      supabase
        .from('sessions')
        .select('id, event_id, class_id, start_time, end_time, status, attendee_ids')
        .eq('org_id', orgId)
        .in('class_id', classIds)
        .eq('session_date', date),
      supabase
        .from('attendance_records')
        .select('event_id, status, events!inner(event_date)')
        .eq('org_id', orgId)
        .eq('student_id', studentId)
        .eq('events.event_date', date),
      supabase
        .from('leave_requests')
        .select(LEAVE_WINDOW_COLUMNS)
        .eq('org_id', orgId)
        .eq('student_id', studentId)
        .lte('start_date', date)
        .gte('end_date', date),
      supabase
        .from('sessions')
        .select('class_id, session_date, start_time, end_time, status, attendee_ids')
        .eq('org_id', orgId)
        .in('class_id', classIds)
        .gt('session_date', date)
        .order('session_date', { ascending: true })
        .order('start_time', { ascending: true })
        .limit(STUDENT_DAY_UPCOMING_LIMIT),
    ]);
    const failed = [sessionsResult, recordsResult, leavesResult, upcomingResult].find(
      (r) => r.error,
    );
    if (failed?.error) return c.json({ error: failed.error.message }, 500);

    const sessions = ((sessionsResult.data ?? []) as Array<Record<string, unknown>>).map((row) => ({
      sessionId: row['id'] as string,
      eventId: (row['event_id'] as string | null) ?? null,
      classId: row['class_id'] as string,
      startTime: (row['start_time'] as string | null) ?? null,
      endTime: (row['end_time'] as string | null) ?? null,
      status: row['status'] as string,
      attendeeIds: row['attendee_ids'] as string[] | null,
    }));

    const day = buildStudentDay({
      studentId,
      date,
      enrollments,
      sessions,
      trialSessions,
      records: ((recordsResult.data ?? []) as Array<Record<string, unknown>>).map((row) => ({
        eventId: row['event_id'] as string,
        status: row['status'] as string,
      })),
      leaves: ((leavesResult.data ?? []) as Array<Record<string, unknown>>).map(toLeaveWindow),
      upcoming: ((upcomingResult.data ?? []) as Array<Record<string, unknown>>).map((row) => ({
        classId: row['class_id'] as string,
        date: row['session_date'] as string,
        startTime: (row['start_time'] as string | null) ?? null,
        endTime: (row['end_time'] as string | null) ?? null,
        status: row['status'] as string,
        attendeeIds: row['attendee_ids'] as string[] | null,
      })),
    });

    return c.json({ data: day }, 200);
  },
);

// GET /api/attendance/roster/:eventId
app.openapi(
  createRoute({
    method: 'get',
    path: '/roster/{eventId}',
    tags: ['Attendance'],
    summary: '取得課堂點名名單（懶建立，不寫 DB）',
    request: {
      params: z.object({ eventId: z.string() }),
    },
    responses: {
      200: {
        description: '課堂點名名單',
        content: { 'application/json': { schema: AttendanceRosterSchema } },
      },
      404: { description: '找不到資源' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { eventId } = c.req.valid('param');

    const { data: ev, error: evError } = (await supabase
      .from('events')
      .select(
        'id, event_date, start_time, end_time, attendance_taken_at, campus_id, sessions(id, class_id, attendee_ids)',
      )
      .eq('id', eventId)
      .eq('org_id', orgId)
      .single()) as PostgrestSingleResponse<EventForRoster>;

    if (evError || !ev) return c.json({ error: '找不到課堂' }, 404);

    // 分校範圍（#1314 TS3，#1800 同族）：原本只守 org 與老師歸屬，受限分校的管理員拿得到
    // 範圍外課堂的名單。讀取回 404、body 跟不存在一字不差 —— 不洩漏「別校有這堂課」
    const eventCampusId = (ev as { campus_id?: string | null }).campus_id ?? null;
    if (!resourceCampusAllowed(getCampusScope(c), eventCampusId)) {
      return c.json({ error: '找不到課堂' }, 404);
    }

    // #1081：老師只能讀自己（任課或代課）課堂的名單。別 org 的 id 在上面已是 404，不洩漏存在與否
    if (
      !(await teacherCanReadEvent(supabase, {
        orgId,
        userId: c.get('userId'),
        roles: c.get('roles') ?? [],
        eventId,
      }))
    ) {
      return c.json({ error: '這不是你的課堂', code: 'FORBIDDEN' }, 403);
    }

    const classId = ev.sessions?.[0]?.class_id;
    const eventDate = ev.event_date;

    // 在籍判定走 `isEnrolledOn`（#950）—— 跟課堂列表的在籍人數同一份規則，不在 SQL 裡
    // 另寫一份。撈這個班 active＋withdrawal 的報名（量級是一個班），在記憶體裡依課堂日期過濾（#953：
    // 退班不再靠 status 排除，上個月的課在這個月退班後名單不變）。
    // ⚠️ 點名寫入的驗證（PUT 那支）、到班掃碼、請假連動都是同一個前提（#3217）。
    const { data: classEnrollments } = await supabase
      .from('enrollments')
      .select(
        `student_id, ${ENROLLMENT_RANGE_COLUMNS}, students(name, grade, schools(id, name, short_name))`,
      )
      .eq('class_id', classId)
      .neq('status', 'void')
      .or(ENROLLED_STATUS_OR);
    const rosterRows = (classEnrollments ?? []) as unknown as RosterEnrollmentRow[];
    // 停權、繳費前的照列、標出來（#3402）；補課只列名單上的（#3471）
    const states = rosterStatesOf(rosterRows, {
      date: eventDate,
      startTime: ev.start_time,
      endTime: ev.end_time,
      attendeeIds: ev.sessions?.[0]?.attendee_ids,
    });

    // 試聽生（④）：掛在這堂的試聽；已經在籍的照在籍算，不重複
    const trialResult = await trialStudentsOfSession(
      supabase,
      orgId,
      toSessionRows(ev.sessions)[0]?.id,
    );
    if (trialResult.error) {
      return c.json({ error: '讀取名單失敗', message: trialResult.error.message }, 500);
    }
    // 停著的時候來試聽這堂的，照試聽
    const trialIds = new Set(trialResult.data.map((t) => t.studentId));
    // 同一天退班又重報同一班會有兩筆涵蓋這一天 —— 名單一人一列
    const enrollments = [
      ...new Map(
        rosterRows
          .filter(({ student_id: id }) => {
            const state = states.get(id);
            return state === null || (state !== undefined && !trialIds.has(id));
          })
          .map((row) => [row.student_id, row]),
      ).values(),
    ];
    const enrolledIds = new Set(enrollments.map((e) => e.student_id));
    const trialStudents = trialResult.data.filter((t) => !enrolledIds.has(t.studentId));

    const rosterIds = [
      ...enrollments.map((e) => e.student_id),
      ...trialStudents.map((t) => t.studentId),
    ];
    const [
      { data: records, error: recordsError },
      { data: checkinRows, error: checkinError },
      modeResult,
    ] = await Promise.all([
      supabase
        .from('attendance_records')
        .select('id, student_id, status')
        .eq('event_id', eventId)
        .eq('org_id', orgId),
      rosterIds.length === 0
        ? Promise.resolve({ data: [] as Array<Record<string, unknown>>, error: null })
        : supabase
            .from('daily_checkins')
            .select('student_id, checked_in_at, campus_id, source')
            .eq('org_id', orgId)
            .eq('checkin_date', eventDate)
            .in('student_id', rosterIds),
      loadAttendanceModes(supabase, orgId, eventCampusId ? [eventCampusId] : []),
    ]);
    if (modeResult.error) {
      return c.json({ error: '讀取出勤模式失敗', message: modeResult.error.message }, 500);
    }
    // 讀失敗不能退回空清單：名單會變成「全部還沒到／還沒點」—— 看起來正常、其實是錯的
    if (recordsError || checkinError) {
      return c.json(
        { error: '讀取名單失敗', message: (recordsError ?? checkinError)?.message },
        500,
      );
    }
    // 一人一校一天一筆（12-06）：同一天可能有好幾張卡，蓋得到這堂的取最早那張
    const checkedInAtByStudent = new Map<
      string,
      { at: string; source: 'scan' | 'manual' | null }
    >();
    for (const row of ((checkinRows ?? []) as Array<Record<string, unknown>>)
      .filter((row) =>
        checkinCoversSession((row['campus_id'] as string | null) ?? null, eventCampusId),
      )
      .sort((a, b) => String(a['checked_in_at']).localeCompare(String(b['checked_in_at'])))) {
      const studentId = row['student_id'] as string;
      if (checkedInAtByStudent.has(studentId)) continue;
      checkedInAtByStudent.set(studentId, {
        at: row['checked_in_at'] as string,
        source: (row['source'] as 'scan' | 'manual' | null | undefined) ?? null,
      });
    }

    const recordMap = new Map(
      ((records ?? []) as Array<{ id: string; student_id: string; status: string }>).map((r) => [
        r.student_id,
        { id: r.id, status: r.status },
      ]),
    );

    // 這一天蓋到這堂課的請假單。**推導不查紀錄** —— 理由見 RosterStudentSchema
    // 的 `hasLeaveRequest`：請假連動寫不到「請假之後才生成」的 event。
    const { data: leaves } =
      enrolledIds.size === 0
        ? { data: [] as Array<Record<string, unknown>> }
        : await supabase
            .from('leave_requests')
            .select(`student_id, ${LEAVE_WINDOW_COLUMNS}`)
            .eq('org_id', orgId)
            .in('student_id', [...enrolledIds])
            .lte('start_date', eventDate)
            .gte('end_date', eventDate);

    const sessionWindow = {
      sessionId: toSessionRows(ev.sessions)[0]?.id ?? null,
      date: eventDate,
      startTime: ev.start_time ?? null,
      endTime: ev.end_time ?? null,
    };
    // 每個學生記「被影響的區間」—— 同一天可能被兩張假蓋到，銷假會把兩張都動到，
    // 所以警告要涵蓋最早的起日到最晚的迄日。
    // **每一張都涵蓋今天，所以聯集必然連續**，這一組數字是精確的不是包絡。
    const leaveStartByStudent = new Map<string, string>();
    const leaveEndByStudent = new Map<string, string>();
    for (const row of (leaves ?? []) as Array<Record<string, unknown>>) {
      const leaveWindow = toLeaveWindow(row);
      if (!leaveCoversSession(leaveWindow, sessionWindow)) continue;

      const studentKey = row['student_id'] as string;
      const startDate = row['start_date'] as string;
      const endDate = row['end_date'] as string;

      const existingStart = leaveStartByStudent.get(studentKey);
      if (!existingStart || startDate < existingStart) {
        leaveStartByStudent.set(studentKey, startDate);
      }

      const existingEnd = leaveEndByStudent.get(studentKey);
      if (!existingEnd || endDate > existingEnd) leaveEndByStudent.set(studentKey, endDate);
    }

    const students = (enrollments ?? []).map((e) => {
      const rec = recordMap.get(e.student_id);
      const pause = states.get(e.student_id) ?? null;
      return {
        studentId: e.student_id,
        studentName: e.students?.name ?? '',
        grade: e.students?.grade ?? null,
        school: e.students?.schools?.short_name ?? e.students?.schools?.name ?? null,
        recordId: rec?.id ?? null,
        status: rec?.status ?? null,
        hasLeaveRequest: !pause && leaveEndByStudent.has(e.student_id),
        leaveStartDate: leaveStartByStudent.get(e.student_id) ?? null,
        leaveEndDate: leaveEndByStudent.get(e.student_id) ?? null,
        checkedInAt: checkedInAtByStudent.get(e.student_id)?.at ?? null,
        checkInSource: checkedInAtByStudent.get(e.student_id)?.source ?? null,
        trial: false,
        suspended: !pause && e.status === 'suspended',
        pause,
      };
    });
    for (const t of trialStudents) {
      const rec = recordMap.get(t.studentId);
      students.push({
        studentId: t.studentId,
        studentName: t.name,
        grade: t.grade,
        school: t.school,
        recordId: rec?.id ?? null,
        status: rec?.status ?? null,
        hasLeaveRequest: false,
        leaveStartDate: null,
        leaveEndDate: null,
        checkedInAt: checkedInAtByStudent.get(t.studentId)?.at ?? null,
        checkInSource: checkedInAtByStudent.get(t.studentId)?.source ?? null,
        trial: true,
        suspended: false,
        pause: null,
      });
    }

    return c.json(
      {
        eventId,
        takenAt: ev.attendance_taken_at ?? null,
        attendanceMode: modeResult.modes.ofSession(eventCampusId, {
          date: eventDate,
          endTime: ev.end_time ?? null,
        }),
        students,
      },
      200,
    );
  },
);

// POST /api/attendance/roster/:eventId/check-in —— 日到班的「他到了」（#1314 TS3）
//
// 日到班的課沒有逐堂點名：學生到了卻沒掃碼（忘了帶卡），老師在到班名單上替他記一筆到班。
// **寫的是到班打卡，不是點名** —— 跟機台同一支 `writeDailyCheckin`，所以當天他有報名的課
// 一樣被推算成出席，跟掃了卡沒有兩樣。`/api/daily-checkins` 不開給老師：那支能替任何學生、
// 任何日期打卡，這裡的範圍由課堂收斂。
//
// 擋的順序：歸屬與點名責任（跟點名同一支）→ 課堂存在／分校範圍 → 當天 → 日到班 → 在籍。
const ArrivalCheckinResponseSchema = z
  .object({
    checkedInAt: z.string(),
    /** 他今天已經打過卡了（例如老師開名單之後才掃到）—— 不是錯誤，`checkedInAt` 是第一次那筆 */
    alreadyCheckedIn: z.boolean(),
    /** 留下的那筆的來源（#1100 #52）：自己剛標的是 manual；已經有人掃過就是那一筆的（可能是 scan、或舊資料 null） */
    checkInSource: z.enum(['scan', 'manual']).nullable(),
  })
  .openapi('ArrivalCheckinResponse');

app.openapi(
  createRoute({
    method: 'post',
    path: '/roster/{eventId}/check-in',
    tags: ['Attendance'],
    summary: '到班名單「他到了」（日到班，老師限自己的課、限當天）',
    request: {
      params: z.object({ eventId: DbUuidSchema }),
      body: { content: { 'application/json': { schema: z.object({ studentId: DbUuidSchema }) } } },
    },
    responses: {
      201: {
        description: '已記到班',
        content: { 'application/json': { schema: ArrivalCheckinResponseSchema } },
      },
      403: { description: '不是你的課、行政負責點名、或不是當天' },
      404: { description: '找不到課堂，或這個學生不在這堂課的名單上' },
      409: { description: '這堂課已停課，或分校是隨堂點名' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const roles = c.get('roles') ?? [];
    const { eventId } = c.req.valid('param');
    const { studentId } = c.req.valid('json');

    // 歸屬（任課或代課）＋點名責任：行政負責時老師只能看名單（計畫席 10-22 裁定 1）
    const writeAccess = await teacherAttendanceWriteAccess(supabase, {
      orgId,
      userId,
      roles,
      eventId,
    });
    if (writeAccess !== 'ok') return c.json(teacherWriteDenied(writeAccess), 403);

    const { data: ev } = (await supabase
      .from('events')
      .select(
        'id, event_date, start_time, end_time, campus_id, sessions(id, class_id, status, attendee_ids)',
      )
      .eq('id', eventId)
      .eq('org_id', orgId)
      .single()) as PostgrestSingleResponse<EventForCheckin>;
    if (!ev) return c.json({ error: '找不到課堂' }, 404);

    const eventCampusId = (ev as { campus_id?: string | null }).campus_id ?? null;
    if (!resourceCampusAllowed(getCampusScope(c), eventCampusId)) {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    if (toSessionRows(ev.sessions).some(isCancelledSession)) {
      return c.json(SESSION_CANCELLED, 409);
    }

    // 依據是「他人就在我面前」，那只有當天成立（同銷假），管理員也一樣 —— 事後補登走行政打卡（#3237）
    const eventDate = (ev as { event_date: string }).event_date;
    if (eventDate !== getCurrentTaipeiDateString()) {
      return c.json({ error: '只能記當天的到班', code: 'NOT_TODAY' }, 403);
    }

    const modeResult = await loadAttendanceModes(
      supabase,
      orgId,
      eventCampusId ? [eventCampusId] : [],
    );
    if (modeResult.error) {
      return c.json({ error: '讀取出勤模式失敗', message: modeResult.error.message }, 500);
    }
    // 隨堂的課記到班也不會變成出席 —— 老師會以為記了出席。那裡該用點名
    const mode = modeResult.modes.ofSession(eventCampusId, {
      date: eventDate,
      endTime: ev.end_time ?? null,
    });
    if (mode !== 'daily_checkin') {
      return c.json({ error: '這堂課的分校是隨堂點名，請用點名', code: 'NOT_DAILY_CHECKIN' }, 409);
    }

    // 在籍：跟名單同一條（試聽生也算）—— 名單上沒有的人，這裡也記不了；停權、繳費前的由行政在點名補登（#3402）
    const roster = await onRoster(
      supabase,
      orgId,
      toSessionRows(ev.sessions)[0],
      studentId,
      eventDate,
      { startTime: ev.start_time, endTime: ev.end_time },
    );
    // 讀失敗不是「不在籍」—— 回 404 會讓老師以為這個學生不在這班
    if (roster.error) return c.json({ error: '讀取名單失敗', message: roster.error.message }, 500);
    if (!roster.onRoster || roster.pause) {
      return c.json({ error: '這個學生不在這堂課的名單上', code: 'NOT_ENROLLED' }, 404);
    }

    // 他今天在別校掃過卡也照寫：一人一校一天一筆（12-06），這裡寫的是這一校的那筆
    const written = await writeDailyCheckin(supabase, {
      orgId,
      userId,
      studentId,
      campusId: eventCampusId ?? undefined,
      checkinDate: eventDate,
      campusScope: getCampusScope(c),
      modes: modeResult.modes,
      // 老師在名單上按「他到了」：一律人工標記（#1100 #52），不收前端參數
      source: 'manual',
      hereForSessionId: toSessionRows<{ id?: string }>(ev.sessions as never)[0]?.id,
    });
    if (written.error) {
      return c.json({ error: '記錄到班失敗', message: written.error.message }, 500);
    }
    // 到班通知（#3276）：等過老師的 10 秒復原、卡還在才發
    if (!written.alreadyCheckedIn && !written.upgradedFromManual) {
      queueArrivalNotice(c, {
        id: written.checkin['id'] as string,
        studentId,
        campusId: eventCampusId ?? null,
        checkinDate: eventDate,
      });
    }

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'attendance',
        resourceId: written.checkin['id'] as string,
        resourceName: null,
        action: 'checkin',
        details: {
          studentId,
          checkinDate: eventDate,
          eventId,
          via: 'roster',
          alreadyCheckedIn: written.alreadyCheckedIn,
          attendanceRecordsCreated: written.eventIds.length,
        },
      },
      waitUntilFrom(c),
    );

    return c.json(
      {
        checkedInAt: written.checkin['checked_in_at'] as string,
        alreadyCheckedIn: written.alreadyCheckedIn,
        checkInSource: (written.checkin['source'] as 'scan' | 'manual' | null | undefined) ?? null,
      },
      201,
    );
  },
);

// DELETE /api/attendance/roster/:eventId/check-in/:studentId —— 「他到了」按錯了，復原（#2651 N-14、#2626）
//
// 只撤**這個學生當天、人工標記、而且是我標的**那一筆：掃碼的、行政標的、別的老師標的都不是這裡能撤的
// （那些要更正找行政，走 `DELETE /api/daily-checkins/:id`）。不限「幾秒內」：當天＋自己標的已經把範圍收住，
// 誤觸後過一分鐘才發現也要撤得掉；秒數是畫面的事（計畫席 12-02 裁）。
// 擋的順序跟「他到了」同一條：歸屬與點名責任 → 課堂存在／分校範圍 → 當天 → 日到班。
app.openapi(
  createRoute({
    method: 'delete',
    path: '/roster/{eventId}/check-in/{studentId}',
    tags: ['Attendance'],
    summary: '復原到班名單的「他到了」（限自己當天標的人工到班）',
    request: { params: z.object({ eventId: DbUuidSchema, studentId: DbUuidSchema }) },
    responses: {
      200: {
        description: '已復原',
        content: {
          'application/json': {
            schema: z.object({ attendanceRecordsRemoved: z.number().int().nonnegative() }),
          },
        },
      },
      403: { description: '不是你的課、行政負責點名、不是當天、或這筆不是你標的' },
      404: { description: '找不到課堂，或他今天沒有到班紀錄' },
      409: { description: '這堂課的分校是隨堂點名' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const roles = c.get('roles') ?? [];
    const { eventId, studentId } = c.req.valid('param');

    const writeAccess = await teacherAttendanceWriteAccess(supabase, {
      orgId,
      userId,
      roles,
      eventId,
    });
    if (writeAccess !== 'ok') return c.json(teacherWriteDenied(writeAccess), 403);

    const { data: ev } = (await supabase
      .from('events')
      .select('id, event_date, end_time, campus_id')
      .eq('id', eventId)
      .eq('org_id', orgId)
      .single()) as PostgrestSingleResponse<{
      event_date: string;
      end_time: string | null;
      campus_id: string | null;
    }>;
    if (!ev) return c.json({ error: '找不到課堂' }, 404);

    const eventCampusId = ev.campus_id ?? null;
    if (!resourceCampusAllowed(getCampusScope(c), eventCampusId)) {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }
    const eventDate = ev.event_date;
    if (eventDate !== getCurrentTaipeiDateString()) {
      return c.json({ error: '只能復原當天的到班', code: 'NOT_TODAY' }, 403);
    }

    const modeResult = await loadAttendanceModes(
      supabase,
      orgId,
      eventCampusId ? [eventCampusId] : [],
    );
    if (modeResult.error) {
      return c.json({ error: '讀取出勤模式失敗', message: modeResult.error.message }, 500);
    }
    const mode = modeResult.modes.ofSession(eventCampusId, {
      date: eventDate,
      endTime: ev.end_time ?? null,
    });
    if (mode !== 'daily_checkin') {
      return c.json({ error: '這堂課的分校是隨堂點名，請用點名', code: 'NOT_DAILY_CHECKIN' }, 409);
    }

    const foundQuery = supabase
      .from('daily_checkins')
      .select('id, campus_id, source, checked_in_by')
      .eq('org_id', orgId)
      .eq('student_id', studentId)
      .eq('checkin_date', eventDate);
    // 「他到了」寫的是這堂分校那筆（一人一校一天一筆，12-06）；別校的卡不是這裡撤的
    const { data: found, error: findError } = await (
      eventCampusId ? foundQuery.eq('campus_id', eventCampusId) : foundQuery.is('campus_id', null)
    ).maybeSingle();
    if (findError) {
      return c.json({ error: '讀取到班紀錄失敗', message: findError.message }, 500);
    }
    const checkin = found as {
      id: string;
      campus_id: string | null;
      source: string | null;
      checked_in_by: string | null;
    } | null;
    if (!checkin) return c.json({ error: '他今天沒有到班紀錄', code: 'NOT_FOUND' }, 404);
    // 掃碼的、別人標的：這裡撤不了 —— 老師以為自己按錯，其實是別人記的，撤掉就是改了別人的紀錄
    if (checkin.source !== 'manual' || checkin.checked_in_by !== userId) {
      return c.json({ error: '這筆到班不是你標的，要更正請找行政', code: 'NOT_YOURS' }, 403);
    }

    const { attendanceRecordsRemoved } = await removeDailyCheckin(supabase, {
      orgId,
      id: checkin.id,
      studentId,
      checkinDate: eventDate,
      campusId: checkin.campus_id,
    });
    queueArrivalCancel(c, { studentId, checkinDate: eventDate, campusId: checkin.campus_id });

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'attendance',
        resourceId: checkin.id,
        resourceName: null,
        action: 'checkin_undo',
        details: {
          studentId,
          checkinDate: eventDate,
          eventId,
          via: 'roster',
          attendanceRecordsRemoved,
        },
      },
      waitUntilFrom(c),
    );

    return c.json({ attendanceRecordsRemoved }, 200);
  },
);

export default app;
